import { recordTemporaryScheduleChange } from "./schedule-temporary";
import { reconcileCoverage } from "./coverage-hooks";
import { geoFields, geoOffsetSql } from "../geo/customer-time-zone";
import { requireHolidaySchedulingAllowed } from "./schedule-holiday";
import { TenantDatabaseError } from "./error";
import { queueStorage, reservationStorageAvailable } from "../telephony-runtime/queue-reservation-store";
import {
	civilText, civilTime, day, disabledBatchWindow, disabledWindow, enabledShifts,
	evaluateScheduleWindow, lastCivilSecond, searchDays, slotDuration, type BatchWindowResult, type WindowResult,
} from "./schedule-window-rules";
import type { TenantTransaction } from "./transaction";
import { operatorScheduleCounts, operatorScheduleLimits, requireOperatorScheduleLimit } from "./operator-schedule-limit";

export const scheduleWindowOperation = "crm.schedule.window";
export const batchWindowOperation = "crm.schedule.batchWindow";
const batchLimit = 2000;
export const whatsappScheduleOperation = "crm.schedule.whatsapp";
export const windowTables = [
	"clientes", "operadores", "campanhas_clientes", "horarios", "parametros", "feriados",
] as const;

export function scheduleWindowEnabled(instance: string) {
	return process.env["ADMIN_ENVIRONMENT"] === "homolog" &&
		(instance === "infotec" || instance === "suprimaxxi") &&
		(process.env["SCHEDULE_WINDOW_ENABLED_INSTANCES"] ?? "").split(",").some(item => item.trim() === instance);
}

export function withWindowTables(instance: string, tables: readonly string[], check: boolean) {
	return check && scheduleWindowEnabled(instance)
		? [...new Set([...tables, ...windowTables])]
		: tables;
}

interface Appointment {
	customerId: number;
	operatorId: number;
	scheduledAt: string;
	scheduleId?: number;
}

interface Preview extends Appointment {
	actorId: number;
}

interface Batch {
	operatorId: number;
	scheduledAt: string;
	customerIds: number[];
}

interface WhatsappSchedule extends Appointment {
	scheduleId: number;
	expectedCompleted: boolean;
	expectedOperatorId: number | null;
	expectedScheduledAt: string | null;
}

type Row = Record<string, unknown>;
function validId(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2147483647;
}
function validCivil(value: unknown): value is string {
	return typeof value === "string" && value.includes("T") && Number.isFinite(civilTime(value));
}
function enabled(value: unknown) {
	return value === "SIM" || value === "S";
}
function invalid(): never {
	throw new TenantDatabaseError("TENANT_TRANSACTION_INVALID_REQUEST");
}
function fail(code: "FORBIDDEN" | "BLOCKED" | "CHANGED" | "DISABLED" | "UNAVAILABLE"): never {
	throw new TenantDatabaseError(`TENANT_SCHEDULE_WINDOW_${code}`);
}
function validCustomers(ids: unknown): ids is number[] {
	return Array.isArray(ids) && ids.length >= 1 && ids.length <= batchLimit
		&& ids.every(validId) && new Set(ids).size === ids.length;
}
export async function customerOffsetSql(tx: TenantTransaction) {
	const [schema] = await tx.execute<Row[]>(`SELECT ${geoFields}`);
	return geoOffsetSql("cli", schema ?? {});
}

export function parseBatchWindowCommand(value: unknown): Batch & { actorId: number } {
	if (!value || Array.isArray(value) || typeof value !== "object") return invalid();
	const { operation, actorId, operatorId, scheduledAt, customerIds, ...extra } = value as Row;
	if (operation !== batchWindowOperation || Object.keys(extra).length || !validId(actorId) ||
		!validId(operatorId) || !validCivil(scheduledAt) || !validCustomers(customerIds)) return invalid();
	return { actorId, operatorId, scheduledAt, customerIds };
}

export function parseWindowCommand(value: unknown): Preview | WhatsappSchedule {
	if (!value || Array.isArray(value) || typeof value !== "object") return invalid();
	const { operation, customerId, operatorId, scheduledAt, scheduleId, ...other } = value as Row;
	if (!validId(customerId) || (!validId(operatorId) && operatorId !== 0) ||
		!validCivil(scheduledAt) || (scheduleId !== undefined && !validId(scheduleId))) return invalid();
	if (operation === scheduleWindowOperation) {
		const { actorId, ...extra } = other;
		if (Object.keys(extra).length || !validId(actorId)) return invalid();
		return { actorId, customerId, operatorId, scheduledAt, ...(scheduleId ? { scheduleId } : {}) };
	}
	if (operation === whatsappScheduleOperation) {
		const { expectedCompleted, expectedOperatorId, expectedScheduledAt, ...extra } = other;
		if (Object.keys(extra).length || !scheduleId || operatorId === 0 ||
			(expectedOperatorId !== null && expectedOperatorId !== 0 && !validId(expectedOperatorId)) ||
			(expectedScheduledAt !== null && !validCivil(expectedScheduledAt)) ||
			typeof expectedCompleted !== "boolean") return invalid();
		return { customerId, operatorId, scheduledAt, scheduleId, expectedCompleted, expectedOperatorId, expectedScheduledAt };
	}
	return invalid();
}

export async function previewScheduleWindow(tx: TenantTransaction, input: Preview): Promise<WindowResult> {
	if (!scheduleWindowEnabled(tx.tenant)) return disabledWindow;
	const [actor] = await tx.execute<Row[]>(
		"SELECT NIVEL FROM operadores WHERE CODIGO=? AND ATIVO='SIM'", [input.actorId],
	);
	if (!actor) return fail("FORBIDDEN");
	const admin = actor["NIVEL"] === "ADMIN";
	if (input.scheduleId) {
		const [source] = await tx.execute<Row[]>(
			"SELECT OPERADOR,OPERADOR_LIGACAO,CONCLUIDO FROM campanhas_clientes WHERE CODIGO=? AND CLIENTE=?",
			[input.scheduleId, input.customerId],
		);
		if (!source) return fail("FORBIDDEN");
		if (!admin && source["CONCLUIDO"] === "SIM") {
			// A Delphi reservation marks its row concluded. Call history alone is not custody.
			if (Number(source["OPERADOR_LIGACAO"]) !== input.actorId || !await reservationStorageAvailable(tx))
				return fail("FORBIDDEN");
			const { reservations } = queueStorage(tx.tenant);
			const [claim] = await tx.execute<Row[]>(
				`SELECT schedule_id FROM ${reservations} WHERE schedule_id=? AND operator_id=?`,
				[input.scheduleId, input.actorId],
			);
			if (!claim) return fail("FORBIDDEN");
		} else if (!admin && Number(source["OPERADOR"]) !== input.actorId) return fail("FORBIDDEN");
	}
	if (!admin && input.operatorId !== input.actorId) {
		if (!input.scheduleId || !input.operatorId) return fail("FORBIDDEN");
		const [delegate] = await tx.execute<Row[]>(
			`SELECT CODIGO FROM operadores WHERE CODIGO=? AND ATIVO='SIM'
			 AND (NIVEL<>'ADMIN' OR EXISTS (SELECT 1 FROM parametros WHERE AGENDAMENTO_SUPERVISOR='S'))`,
			[input.operatorId],
		);
		if (!delegate) return fail("FORBIDDEN");
	}
	return readWindow(tx, input, false);
}

async function readWindow(tx: TenantTransaction, input: Appointment, writing: boolean): Promise<WindowResult> {
	const lock = writing ? " LOCK IN SHARE MODE" : "";
	const [customer] = await tx.execute<Row[]>(
		`SELECT ${await customerOffsetSql(tx)} AS geoOffset FROM clientes cli
		 WHERE cli.CODIGO=? AND cli.ATIVO='SIM'${lock}`,
		[input.customerId],
	);
	if (!customer) return fail("FORBIDDEN");
	const offset = customer["geoOffset"];
	const result = await readCalendar(tx, input, writing, Number(offset ?? 0));
	return offset === null ? { ...result, fallbackCount: 1 } : result;
}

async function readCalendar(
	tx: TenantTransaction,
	input: Omit<Appointment, "customerId">,
	writing: boolean,
	offsetHours: number | null,
	batch?: { offsets: number[]; count: number; scheduleIds: number[] },
): Promise<WindowResult> {
	const requested = civilTime(input.scheduledAt);
	if (!Number.isFinite(requested)) return invalid();
	const lock = writing ? " LOCK IN SHARE MODE" : "";
	const [shift] = input.operatorId > 0 ? await tx.execute<Row[]>(
		`SELECT h.* FROM operadores o INNER JOIN horarios h ON h.CODIGO=o.HORARIO
		 WHERE o.CODIGO=? AND o.ATIVO='SIM'${lock}`, [input.operatorId],
	) : [];
	const [settings] = await tx.execute<Row[]>(
		`SELECT AGENDA_SABADO,AGENDA_DOMINGO,AGENDA_FERIADO,DIAS_LIMITE_AGENDAMENTO,
		 BLOQ_LIMITE_AGENDAMENTO_DIA,LIMITE_AGENDAMENTO_DIA,CAST(@inpulse_crm_transfer_at AS CHAR) AS crmNow
		 FROM parametros ORDER BY CODIGO LIMIT 1${lock}`,
	);
	const now = civilTime(settings?.["crmNow"]);
	if (!settings || !Number.isFinite(now)) return fail("UNAVAILABLE");

	// Preview searches forward. A write checks just its target day, including overnight overlaps.
	const reference = Math.max(requested, now);
	const start = Math.floor(reference / day) * day;
	const end = Math.min(start + (writing ? 1 : searchDays + 1) * day, lastCivilSecond);
	const holidays = enabled(settings["AGENDA_FERIADO"]) ? [] : await tx.execute<{ date: string }[]>(
		`SELECT CAST(DATA AS CHAR) AS date FROM feriados WHERE DATA BETWEEN ? AND ?${lock}`,
		[civilText(start - day).slice(0, 10), civilText(end).slice(0, 10)],
	);
	// On a write use a current read, even if the operation has already read a snapshot.
	const exclude = batch?.scheduleIds.length ? batch.scheduleIds : [input.scheduleId ?? 0];
	const predicate = exclude.length === 1 ? "CODIGO<>?" : `CODIGO NOT IN (${exclude.map(() => "?").join(",")})`;
	const appointments = input.operatorId > 0 ? await tx.execute<{ at: string }[]>(
		`SELECT CAST(DT_AGENDAMENTO AS CHAR) AS at FROM campanhas_clientes
		 WHERE OPERADOR=? AND (CONCLUIDO='NAO' OR CONCLUIDO IS NULL)
		 AND DT_AGENDAMENTO>=? AND DT_AGENDAMENTO<=? AND ${predicate} LIMIT 30001${lock}`,
		[input.operatorId, civilText(start - slotDuration).replace("T", " "),
			civilText(Math.min(end + slotDuration, lastCivilSecond)).replace("T", " "), ...exclude],
	) : [];
	const busy = appointments.map(row => civilTime(row.at));
	if (busy.length > 30000 || busy.some(at => !Number.isFinite(at))) return fail("UNAVAILABLE");
	const limit = input.operatorId > 0
		? (await operatorScheduleLimits(tx, [input.operatorId], writing)).get(input.operatorId) : undefined;
	const individual = limit ? await operatorScheduleCounts(tx, [input.operatorId], start,
		Math.min(start + (writing ? 1 : searchDays + 1) * day, lastCivilSecond + 1000), writing, exclude) : undefined;
	return evaluateScheduleWindow({
		now, requested, offsetHours, shifts: enabledShifts(shift), ...(batch ? { batch } : {}),
		saturday: enabled(settings["AGENDA_SABADO"]), sunday: enabled(settings["AGENDA_DOMINGO"]),
		maxDays: Number(settings["DIAS_LIMITE_AGENDAMENTO"]) || 0,
		dailyLimit: enabled(settings["BLOQ_LIMITE_AGENDAMENTO_DIA"]) ? Number(settings["LIMITE_AGENDAMENTO_DIA"]) || 0 : 0,
		...(limit ? { individualDaily: { limit, counts: individual?.get(input.operatorId) ?? new Map() } } : {}),
		holidays: new Set(holidays.map(row => row.date)), appointments: busy,
		allowSharedStart: !batch, // Campaign generation keeps its own release window.
	}, !writing);
}

/** Serializes writers on the responsible operator, without creating a reservation for a suggestion. */
export async function lockScheduleOperator(tx: TenantTransaction, operatorId: unknown) {
	if (!validId(operatorId)) return fail("BLOCKED");
	const [operator] = await tx.execute<Row[]>(
		"SELECT CODIGO FROM operadores WHERE CODIGO=? AND ATIVO='SIM' FOR UPDATE", [operatorId],
	);
	if (!operator) return fail("BLOCKED");
}

export async function requireScheduleWindow(tx: TenantTransaction, input: Appointment) {
	if (!scheduleWindowEnabled(tx.tenant))
		return requireOperatorScheduleLimit(tx, input.operatorId, input.scheduledAt, input.scheduleId);
	await lockScheduleOperator(tx, input.operatorId);
	if (!(await readWindow(tx, input, true)).allowed) return fail("BLOCKED");
}

/** Re-read the actual persisted customer, owner and date under the same transaction before committing. */
export async function requirePersistedScheduleWindow(tx: TenantTransaction, scheduleId: number) {
	if (!validId(scheduleId)) return invalid();
	const [row] = await tx.execute<Row[]>(
		`SELECT CLIENTE,OPERADOR,CAST(DT_AGENDAMENTO AS CHAR) AS scheduledAt
		 FROM campanhas_clientes WHERE CODIGO=? AND CONCLUIDO='NAO' FOR UPDATE`, [scheduleId],
	);
	if (!row || typeof row["scheduledAt"] !== "string") return fail("CHANGED");
	await requireScheduleWindow(tx, {
		customerId: Number(row["CLIENTE"]), operatorId: Number(row["OPERADOR"]),
		scheduledAt: row["scheduledAt"], scheduleId,
	});
}

async function readBatchWindow(tx: TenantTransaction, input: Batch, scheduleIds: number[]): Promise<BatchWindowResult> {
	const writing = scheduleIds.length > 0;
	// Campaigns may target inactive customers. Eligibility comes from the campaign predicate.
	const customers = await tx.execute<Row[]>(
		`SELECT ${await customerOffsetSql(tx)} AS geoOffset FROM clientes cli
		 WHERE cli.CODIGO IN (${input.customerIds.map(() => "?").join(",")})${writing ? " LOCK IN SHARE MODE" : ""}`,
		input.customerIds,
	);
	if (customers.length !== input.customerIds.length) return fail(writing ? "BLOCKED" : "CHANGED");
	const fallbackCount = customers.filter(row => row["geoOffset"] === null).length;
	const offsets = [...new Set(customers.map(row => Number(row["geoOffset"] ?? 0)))].sort((a, b) => a - b);
	const { allowed, reason, nextAt } = await readCalendar(tx, input, writing, offsets[0]!, {
		offsets, count: input.customerIds.length, scheduleIds,
	});
	return { enabled: true, allowed, reason, nextAt, offsets, ...(fallbackCount ? { fallbackCount } : {}) };
}

export async function previewBatchWindow(tx: TenantTransaction, input: Batch & { actorId: number }) {
	if (!scheduleWindowEnabled(tx.tenant)) return disabledBatchWindow;
	const [actor] = await tx.execute<Row[]>(
		"SELECT NIVEL FROM operadores WHERE CODIGO=? AND ATIVO='SIM'", [input.actorId],
	);
	if (actor?.["NIVEL"] !== "ADMIN") return fail("FORBIDDEN");
	return readBatchWindow(tx, input, []);
}

/** Called after INSERT SELECT, with both the campaign and the receiving operator already locked. */
export async function requireGeneratedBatchWindow(
	tx: TenantTransaction,
	campaignId: number,
	params: readonly unknown[],
	firstId: number | undefined,
	count: number,
) {
	if (!scheduleWindowEnabled(tx.tenant)) return;
	const [campaign, scheduledAt, operatorId] = params;
	if (campaignId !== campaign || !validId(operatorId) || !validId(firstId) || count < 1 || count > batchLimit ||
		typeof scheduledAt !== "string" || !Number.isFinite(civilTime(scheduledAt))) return fail("BLOCKED");
	// Auto-increment values from INSERT SELECT can have gaps. Read the actual keys for this
	// campaign, starting at MySQL's first generated key, and reject any ambiguous result.
	const inserted = await tx.execute<Row[]>(
		`SELECT CODIGO,CLIENTE,OPERADOR,CONCLUIDO,CAST(DT_AGENDAMENTO AS CHAR) AS scheduledAt
		 FROM campanhas_clientes WHERE CAMPANHA=? AND CODIGO>=? ORDER BY CODIGO LIMIT 2001 FOR UPDATE`,
		[campaignId, firstId],
	);
	const scheduleIds = inserted.map(row => Number(row["CODIGO"]));
	const customerIds = inserted.map(row => Number(row["CLIENTE"]));
	if (inserted.length !== count || scheduleIds[0] !== firstId || !validCustomers(customerIds) ||
		!scheduleIds.every(validId) || inserted.some(row => Number(row["OPERADOR"]) !== operatorId ||
			row["CONCLUIDO"] !== "NAO" || row["scheduledAt"] !== scheduledAt.replace("T", " "))) return fail("BLOCKED");
	const window = await readBatchWindow(tx, { customerIds, operatorId, scheduledAt }, scheduleIds);
	if (!window.allowed) return fail("BLOCKED");
}

export async function writeWhatsappSchedule(tx: TenantTransaction, input: WhatsappSchedule, crmReturn?: { automatic: boolean }) {
	if (!crmReturn && !scheduleWindowEnabled(tx.tenant)) return fail("DISABLED");
	const triggers = await tx.execute<unknown[]>(
		"SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE='campanhas_clientes' LIMIT 1",
	);
	if (triggers.length) throw new TenantDatabaseError("TENANT_TRANSACTION_UNREVIEWED_TRIGGERS");
	const [latest] = await tx.execute<Row[]>(
		`SELECT CODIGO,OPERADOR,CAMPANHA,CONCLUIDO,FONE1,FONE2,FONE3,ORDEM,CAST(DT_AGENDAMENTO AS CHAR) AS scheduledAt
		 FROM campanhas_clientes WHERE CLIENTE=? ORDER BY CODIGO DESC LIMIT 1 FOR UPDATE`,
		[input.customerId],
	);
	if (!latest || Number(latest["CODIGO"]) !== input.scheduleId || Number(latest["OPERADOR"]) === -2 ||
		(latest["OPERADOR"] === null ? null : Number(latest["OPERADOR"])) !== input.expectedOperatorId ||
		latest["scheduledAt"] !== (input.expectedScheduledAt?.replace("T", " ") ?? null) ||
		latest["CONCLUIDO"] !== (input.expectedCompleted ? "SIM" : "NAO")) return fail("CHANGED");
	if (!crmReturn?.automatic) {
		await requireHolidaySchedulingAllowed(tx, input.scheduledAt);
		await requireScheduleWindow(tx, input);
	}
	const date = input.scheduledAt.replace("T", " ");
	if (!input.expectedCompleted) {
		const result = await tx.execute<{ affectedRows: number }>(
			"UPDATE campanhas_clientes SET OPERADOR=?,FIDELIZA='S',DT_AGENDAMENTO=? WHERE CODIGO=? AND CLIENTE=? AND CONCLUIDO='NAO'",
			[input.operatorId, date, input.scheduleId, input.customerId],
		);
		if (result.affectedRows !== 1) return fail("CHANGED");
		await reconcileCoverage(tx, [input.scheduleId]);
		await recordTemporaryScheduleChange(tx, [input.scheduleId], "changed");
		return { scheduleId: input.scheduleId };
	}
	const result = await tx.execute<{ affectedRows: number; insertId: number }>(
		`INSERT INTO campanhas_clientes (CLIENTE,CAMPANHA,AGENDA,DT_AGENDAMENTO,CONCLUIDO,
		 FONE1,FONE2,FONE3,ORDEM,FIDELIZA,OPERADOR,DATA_HORA_LIG,DATA_HORA_FIM,DT_RESULTADO)
		 VALUES (?,?,0,?,'NAO',?,?,?,?,'S',?,NULL,NULL,NULL)`,
		[input.customerId, latest["CAMPANHA"], date, latest["FONE1"], latest["FONE2"],
			latest["FONE3"], latest["ORDEM"], input.operatorId],
	);
	if (result.affectedRows !== 1 || !validId(result.insertId)) return fail("CHANGED");
	return { scheduleId: result.insertId };
}
