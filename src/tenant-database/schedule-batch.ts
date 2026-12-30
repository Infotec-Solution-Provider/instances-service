import { customerOffsetSql } from "./schedule-window";
import { reconcileCoverage, supersedeCoverage } from "./coverage-hooks";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { reservationRuntimeEnabled, reservationStorageAvailable, queueStorage } from "../telephony-runtime/queue-reservation-store";
import { crmSchedulePhones, insertManualScheduleBatch } from "./schedule-create";
import { readScheduleBatchCalendar } from "./schedule-batch-calendar";
import { civilText, civilTime, minute } from "./schedule-window-rules";
import { temporaryScheduleTable, temporaryScheduleEnabled, temporaryScheduleDestination,
	captureTemporarySchedules, closeTemporarySchedule, readTemporaryReviews,
	scheduleIsBusy, readTemporarySchedules, checkTemporaryWrites, temporaryOpenCalls, readTemporaryOutcomes,
	activeLegacyScheduleIds, temporaryReservationTables } from "./schedule-temporary";
import { TenantDatabaseError } from "./error";
import { guardBatch, parseRepurchase, type RepurchaseConfirmation } from "./repurchase";
import type { TenantTransaction } from "./transaction";

export const scheduleBatchOperation = "crm.schedule.batchCreate";
const receiptTable = "crm_schedule_batch_receipts";
export const scheduleBatchPublicTable = "crm_schedule_batch_public_items";
const calendarTables = ["clientes", "operadores", "campanhas", "campanhas_clientes", "parametros", "feriados", "horarios"];
const publicTables = ["campanhasxoperadores", "ddd_operadores", "estados_operadores",
	"excecoes_cidade", "excecoes_estado", "excecoes", "excecoes_segmentos"];

type Row = Record<string, unknown>;
type Destination = { kind: "current" | "public" } | { kind: "operator"; operatorId: number };
type Priority = "normal" | "supervisor";
const agendaValue = (priority: Priority) => priority === "supervisor" ? -250 : 1;
type Actor = { actorId: number; sectorId: number | null };
type Selection = { scheduledAt: string; destination: Destination } & (
	{ customerIds: number[] } |
	{ scheduleIds: number[]; activeScheduleIds: number[]; temporary: { expiresOn: string; priority: Priority } } |
	{ scheduleIds: number[]; activeScheduleIds: number[]; resolveReview: true } |
	{ scheduleIds: number[]; activeScheduleIds: number[]; reschedule: true; priority?: Priority }
);
export type ScheduleBatchCommand = Actor & (
	{ action: "options"; includeTemporary?: true } | { action: "receipt"; operationId: string } | { action: "review"; after: number } |
	(Selection & ({ action: "preview" } | { action: "confirm"; operationId: string; version: string; repurchase?: RepurchaseConfirmation }))
);
type SelectionCommand = Extract<ScheduleBatchCommand, { action: "preview" | "confirm" }>;

function fail(code: string): never {
	throw new TenantDatabaseError(`TENANT_SCHEDULE_BATCH_${code}`);
}

function isId(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2147483647;
}

function object(value: unknown): Row {
	if (!value || typeof value !== "object" || Array.isArray(value)) return fail("INVALID");
	return value as Row;
}

function keys(value: Row, allowed: string[]) {
	if (Object.keys(value).some(key => !allowed.includes(key))) fail("INVALID");
}

export function scheduleBatchEnabled(instance: string) {
	return process.env["ADMIN_ENVIRONMENT"] === "homolog" &&
		["infotec", "suprimaxxi"].includes(instance) &&
		["SCHEDULE_WINDOW_ENABLED_INSTANCES", "SCHEDULE_BATCH_ENABLED_INSTANCES"].every(key =>
			(process.env[key] ?? "").split(",").some(value => value.trim() === instance),
		);
}

export function parseScheduleBatchCommand(value: unknown): ScheduleBatchCommand {
	const { operation, actorId, sectorId, action, ...input } = object(value);
	if (operation !== scheduleBatchOperation || !isId(actorId) || (sectorId !== null && !isId(sectorId)))
		return fail("INVALID");
	const actor = { actorId, sectorId };
	if (action === "options") {
		keys(input, ["includeTemporary"]);
		if ("includeTemporary" in input && input["includeTemporary"] !== true) return fail("INVALID");
		return { ...actor, action, ...(input["includeTemporary"] === true ? { includeTemporary: true } : {}) };
	}
	const operationId = input["operationId"];
	if (action === "receipt") {
		keys(input, ["operationId"]);
		if (!validOperation(operationId)) return fail("INVALID");
		return { ...actor, action, operationId };
	}
	if (action === "review") {
		keys(input, ["after"]);
		const after = input["after"];
		if (after !== 0 && !isId(after)) return fail("INVALID");
		return { ...actor, action, after };
	}
	if (action !== "preview" && action !== "confirm") return fail("INVALID");
	const rescheduling = "scheduleIds" in input;
	const regular = rescheduling && !("temporary" in input) && !("resolveReview" in input);
	keys(input, [rescheduling ? "scheduleIds" : "customerIds", "scheduledAt", "destination",
		...(regular ? ["priority"] : []),
		...(rescheduling ? ["activeScheduleIds", "temporary", "resolveReview"] : []),
		...(action === "confirm" ? ["operationId", "version", "repurchase"] : [])]);
	const { scheduledAt, version } = input;
	const ids = input[rescheduling ? "scheduleIds" : "customerIds"];
	if (!Array.isArray(ids) || !ids.length || ((!rescheduling || regular) && ids.length > 100) ||
		!ids.every(isId) || new Set(ids).size !== ids.length ||
		typeof scheduledAt !== "string" || !scheduledAt.includes("T") || !Number.isFinite(civilTime(scheduledAt)))
		return fail("INVALID");
	const destination: Destination = regular && !("destination" in input) ? { kind: "current" } : parseDestination(input["destination"]);
	const base = { ...actor, scheduledAt, destination };
	const sorted = [...ids].sort((a, b) => a - b);
	let selected: Actor & Selection;
	if (rescheduling) {
		const active = input["activeScheduleIds"] ?? [];
		const selectedIds = new Set(ids);
		if (!Array.isArray(active) || active.length > ids.length || !active.every(id => selectedIds.has(id)))
			return fail("INVALID");
		if (regular) {
			const priority = input["priority"];
			if (priority !== undefined && priority !== "normal" && priority !== "supervisor") return fail("INVALID");
			selected = { ...base, scheduleIds: sorted, activeScheduleIds: active, reschedule: true,
				...(priority ? { priority } : {}) };
		} else if (input["resolveReview"] === true && !("temporary" in input) && ids.length === 1) {
			selected = { ...base, scheduleIds: sorted, activeScheduleIds: active, resolveReview: true };
		} else {
			if ("resolveReview" in input) return fail("INVALID");
			const validity = object(input["temporary"]);
			keys(validity, ["expiresOn", "priority"]);
			const { expiresOn, priority } = validity;
			if (typeof expiresOn !== "string" || !Number.isFinite(civilTime(expiresOn + "T00:00:00")) ||
				expiresOn < scheduledAt.slice(0, 10) || expiresOn === "9999-12-31" || (priority !== "normal" && priority !== "supervisor"))
				return fail("INVALID");
			selected = { ...base, scheduleIds: sorted, activeScheduleIds: active, temporary: { expiresOn, priority } };
		}
	} else selected = { ...base, customerIds: sorted };
	if (action === "preview") return { ...selected, action };
	if (!validOperation(operationId) || typeof version !== "string" || !/^[a-f0-9]{64}$/.test(version))
		return fail("INVALID");
	const repurchase = parseRepurchase(input["repurchase"]);
	return { ...selected, action, operationId, version, ...(repurchase ? { repurchase } : {}) };
}

function parseDestination(value: unknown): Destination {
	const input = object(value);
	const { kind, operatorId } = input;
	keys(input, kind === "operator" ? ["kind", "operatorId"] : ["kind"]);
	if (kind === "current" || kind === "public") return { kind };
	if (kind === "operator" && isId(operatorId)) return { kind, operatorId };
	return fail("INVALID");
}

function validOperation(value: unknown): value is string {
	return typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
}

export function scheduleBatchTables(command: ScheduleBatchCommand, tenant: string) {
	if (command.action === "receipt") return ["operadores", receiptTable];
	if (command.action === "review") return ["operadores", temporaryScheduleTable(tenant), "campanhas_clientes", "clientes"];
	if ("scheduleIds" in command && !("reschedule" in command))
		return [...calendarTables, receiptTable, scheduleBatchPublicTable, temporaryScheduleTable(tenant)];
	return [...calendarTables, receiptTable, scheduleBatchPublicTable];
}

const marks = (values: readonly unknown[]) => values.map(() => "?").join(",");
const label = (value: unknown, fallback: string) => String(value ?? "").trim() || fallback;
const effectiveOperator = (destination: Destination, customer: Row | undefined) =>
	destination.kind === "public" ? 0 : destination.kind === "operator" ? destination.operatorId : Number(customer?.["OPERADOR"]);

export async function publicAvailable(tx: TenantTransaction, restricted: boolean) {
	if (restricted || !await reservationRuntimeEnabled(tx) || !await reservationStorageAvailable(tx)) return false;
	const tables = await tx.execute<Row[]>(
		`SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()
		 AND ENGINE='InnoDB' AND TABLE_NAME IN (${marks(publicTables)})`, publicTables,
	);
	return tables.length === publicTables.length;
}

export async function readPublicOperators(tx: TenantTransaction, ids: number[], scheduledAt: string, lock: string, schedules = false, absentId?: number) {
	const target = schedules ? "cc.CODIGO" : "c.CODIGO";
	const source = schedules ? "campanhas_clientes cc JOIN clientes c ON c.CODIGO=cc.CLIENTE" : "clientes c";
	const campaign = schedules ? "cc.CAMPANHA" : "c.COD_CAMPANHA";
	const rows = await tx.execute<Row[]>(
		`SELECT ${target} AS customerId, h.*
		 FROM ${source} JOIN campanhasxoperadores m ON m.CAMPANHA=${campaign}
		 JOIN operadores o ON o.CODIGO=m.OPERADOR
		 JOIN horarios h ON h.CODIGO=o.HORARIO
		 JOIN campanhas ca ON ca.CODIGO=${campaign}
		 WHERE ${target} IN (${marks(ids)}) AND c.OPERADOR <> -2
		   AND DATE(ca.DATA_INI)<=DATE(${absentId ? "GREATEST(cc.DT_AGENDAMENTO,@inpulse_crm_transfer_at)" : "?"})
		   ${absentId ? "AND o.CODIGO<>?" : ""}
		   AND o.ATIVO='SIM' AND o.NIVEL IN ('ATIVO','AMBOS','ADMIN')
		   AND NOT EXISTS (SELECT 1 FROM excecoes_cidade e WHERE e.CIDADE=c.CIDADE${lock})
		   AND NOT EXISTS (SELECT 1 FROM excecoes_estado e WHERE e.ESTADO=c.ESTADO${lock})
		   AND NOT EXISTS (SELECT 1 FROM excecoes e WHERE e.COD_ERP=c.COD_ERP${lock})
		   AND NOT EXISTS (SELECT 1 FROM excecoes_segmentos e WHERE e.SEGMENTO=c.SEGMENTO${lock})
		   AND (NOT EXISTS (SELECT 1 FROM ddd_operadores d WHERE d.OPERADOR=o.CODIGO AND d.DDD IS NOT NULL${lock})
		     OR EXISTS (SELECT 1 FROM ddd_operadores d WHERE d.OPERADOR=o.CODIGO
		       AND d.DDD=${schedules ? "LEFT(cc.FONE1,2)" : "CASE WHEN LENGTH(TRIM(c.FONE1))>=10 THEN LEFT(TRIM(c.FONE1),2) ELSE c.AREA1 END"}${lock}))
		   AND (NOT EXISTS (SELECT 1 FROM estados_operadores s WHERE s.OPERADOR=o.CODIGO AND s.ESTADO<>''${lock})
		     OR c.ESTADO='' OR EXISTS (SELECT 1 FROM estados_operadores s WHERE s.OPERADOR=o.CODIGO AND s.ESTADO=c.ESTADO${lock}))
		 ORDER BY ${target},o.CODIGO${schedules ? "" : " LIMIT 10001"}${lock}`,
		[...ids, absentId ?? scheduledAt.replace("T", " ")],
	);
	if (!schedules && rows.length > 10000) return fail("UNAVAILABLE");
	const result = new Map<number, Row[]>();
	for (const row of rows) {
		const id = Number(row["customerId"]);
		const shifts = result.get(id) ?? [];
		shifts.push(row);
		result.set(id, shifts);
	}
	return result;
}

async function readCustomers(tx: TenantTransaction, ids: number[], sectorColumn: string, lock: string, offsetSql: string) {
	const rows = await tx.execute<Row[]>(
		`SELECT CODIGO,ATIVO,OPERADOR,COD_CAMPANHA,RAZAO,ESTADO,${offsetSql} AS geoOffset,
		 AREA1,AREA2,AREA3,FONE1,FONE2,FONE3,DESC_FONE1,DESC_FONE2,DESC_FONE3${sectorColumn}
		 FROM clientes cli WHERE CODIGO IN (${marks(ids)}) ORDER BY CODIGO${lock}`, ids,
	);
	return new Map(rows.map(row => [Number(row["CODIGO"]), row]));
}

function authorize(actor: Row | undefined, command: Actor, nunes: boolean) {
	if (actor?.["ATIVO"] !== "SIM" || actor["NIVEL"] !== "ADMIN" ||
		(nunes && (!isId(command.sectorId) || Number(actor["SETOR"]) !== command.sectorId))) fail("FORBIDDEN");
}

type ReceiptRow = { request_hash: string; actor_id: number; sector_id: number | null; result_json: string };
async function readReceipt(tx: TenantTransaction, actor: Actor, operationId: string, lock = "") {
	const [row] = await tx.execute<ReceiptRow[]>(
		`SELECT request_hash,actor_id,sector_id,result_json FROM ${receiptTable} WHERE operation_id=?${lock}`,
		[operationId],
	);
	if (row && (Number(row.actor_id) !== actor.actorId || row.sector_id !== actor.sectorId))
		return fail("FORBIDDEN");
	return row;
}

function receipt(operationId: string, row: ReceiptRow | undefined, hash?: string) {
	if (!row) return { status: "not_confirmed", operationId } as const;
	if (hash && row.request_hash !== hash) return fail("OPERATION_CONFLICT");
	return { status: "applied", operationId, items: JSON.parse(row.result_json) as { customerId: number; scheduleId: number }[] } as const;
}

async function review(
	tx: TenantTransaction, input: SelectionCommand, nunes: boolean, restricted: boolean, requestHash: string | null,
) {
	const { action, destination, scheduledAt } = input;
	const regular = "reschedule" in input;
	const scheduleIds = "scheduleIds" in input ? input.scheduleIds : [];
	const initial = scheduleIds.length ? await readTemporarySchedules(tx, scheduleIds, "") : new Map<number, Row>();
	const customerIds = "customerIds" in input ? input.customerIds :
		[...new Set([...initial.values()].map(row => Number(row["CLIENTE"])))].sort((a, b) => a - b);
	const targetIds = "customerIds" in input ? customerIds : scheduleIds;
	const effective = (row: Row | undefined) => destination.kind === "current" && row?.["OPERADOR"] == null
		? NaN : effectiveOperator(destination, row);
	const writing = action === "confirm";
	const sharedLock = writing ? " LOCK IN SHARE MODE" : "";
	const sectorColumn = nunes ? ",SETOR" : "";
	const offsetSql = await customerOffsetSql(tx);
	const first = customerIds.length ? await readCustomers(tx, customerIds, sectorColumn, "", offsetSql) : new Map<number, Row>();
	const targetOperators = [...new Set(targetIds.map(id => effective(scheduleIds.length ? initial.get(id) : first.get(id))).filter(isId))];
	const operatorIds = [...new Set([input.actorId, ...targetOperators])].sort((a, b) => a - b);
	const operatorRows = await tx.execute<Row[]>(
		`SELECT CODIGO,NOME,ATIVO,NIVEL,HORARIO${sectorColumn} FROM operadores
		 WHERE CODIGO IN (${marks(operatorIds)}) ORDER BY CODIGO${writing ? " FOR UPDATE" : ""}`, operatorIds,
	);
	const operators = new Map(operatorRows.map(row => [Number(row["CODIGO"]), row]));
	authorize(operators.get(input.actorId), input, nunes);
	if (writing) {
		const saved = await readReceipt(tx, input, input.operationId, " FOR UPDATE");
		if (saved) return { saved: receipt(input.operationId, saved, requestHash!) } as const;
	}
	const customers = writing && customerIds.length ? await readCustomers(tx, customerIds, sectorColumn, " FOR UPDATE", offsetSql) : first;
	const schedules = writing && scheduleIds.length ? await readTemporarySchedules(tx, scheduleIds, " FOR UPDATE") : initial;
	if (regular && writing && scheduleIds.some(id =>
		schedules.get(id)?.["CLIENTE"] !== initial.get(id)?.["CLIENTE"] ||
		schedules.get(id)?.["OPERADOR"] !== initial.get(id)?.["OPERADOR"])) return fail("CHANGED");
	const campaignIds = [...new Set(scheduleIds.length ? [...schedules.values()].map(row => Number(row["CAMPANHA"])) :
		[...customers.values()].map(row => Number(row["COD_CAMPANHA"])))].filter(isId);
	const validity = new Map<number, string>();
	const reserved = new Set("activeScheduleIds" in input ? input.activeScheduleIds : []);
	const originals = new Map<number, string>();
	if (scheduleIds.length) {
		const reservations = await temporaryReservationTables(tx);
		if (!regular && (!reservations.includes(queueStorage(tx.tenant).reservations) ||
			("temporary" in input && !await reservationRuntimeEnabled(tx))))
			return fail("UNAVAILABLE");
		const ids = [...new Set([...schedules.values()].map(row => Number(row["OPERADOR"])).filter(isId))];
		if (ids.length) for (const row of await tx.execute<Row[]>(
			`SELECT CODIGO,NOME FROM operadores WHERE CODIGO IN (${marks(ids)})`, ids,
		)) originals.set(Number(row["CODIGO"]), String(row["NOME"]));
		const tableName = temporaryScheduleTable(tx.tenant);
		const [temporary] = regular ? await tx.execute<Row[]>(
			"SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?",
			[tableName],
		) : [];
		if (temporary && temporary["ENGINE"] !== "InnoDB") return fail("UNAVAILABLE");
		const rows = !regular || temporary ? await tx.execute<{ schedule_id: number; status: string }[]>(
			`SELECT schedule_id,status FROM ${tableName}
			 WHERE schedule_id IN (${marks(scheduleIds)}) AND status IN ('active','review')${sharedLock}`, scheduleIds) : [];
		for (const row of rows) validity.set(Number(row.schedule_id), row.status);
		for (const table of reservations) {
			const claims = await tx.execute<{ schedule_id: number }[]>(
				`SELECT schedule_id FROM ${table}
				 WHERE schedule_id IN (${marks(scheduleIds)})${sharedLock}`, scheduleIds);
			for (const claim of claims) reserved.add(Number(claim.schedule_id));
		}
		for (const active of await temporaryOpenCalls(tx, scheduleIds, sharedLock)) reserved.add(active);
		for (const id of await activeLegacyScheduleIds(tx, scheduleIds, sharedLock)) validity.set(id, "legacy");
	}
	const campaigns = campaignIds.length ? await tx.execute<Row[]>(
		`SELECT ca.CODIGO,ca.NOME,ca.PAUSADA,ca.PAUSAR_AG_PUBLICA FROM campanhas ca
		 WHERE ca.CODIGO IN (${marks(campaignIds)}) ORDER BY ca.CODIGO${sharedLock}`, campaignIds,
	) : [];
	const campaignById = new Map(campaigns.map(row => [Number(row["CODIGO"]), row]));
	const occupied = scheduleIds.length ? [] : await tx.execute<{ customerId: number }[]>(
		`SELECT CLIENTE AS customerId FROM campanhas_clientes
		 WHERE CLIENTE IN (${marks(customerIds)}) AND CONCLUIDO='NAO' LIMIT 10001${sharedLock}`, customerIds,
	);
	if (occupied.length > 10000) return fail("UNAVAILABLE");
	const pending = new Set(occupied.map(row => Number(row.customerId)));
	if (!scheduleIds.length && await reservationStorageAvailable(tx)) {
		const claims = await tx.execute<{ customerId: number }[]>(
			`SELECT cc.CLIENTE AS customerId FROM campanhas_clientes cc
			 JOIN ${queueStorage(tx.tenant).reservations} r ON r.schedule_id=cc.CODIGO
			 WHERE cc.CLIENTE IN (${marks(customerIds)}) LIMIT 10001${sharedLock}`, customerIds,
		);
		if (claims.length > 10000) return fail("UNAVAILABLE");
		for (const row of claims) pending.add(Number(row.customerId));
	}
	const shifts = await tx.execute<Row[]>(
		`SELECT o.CODIGO AS operatorId,h.* FROM operadores o JOIN horarios h ON h.CODIGO=o.HORARIO
		 WHERE o.CODIGO IN (${marks(operatorIds)})${sharedLock}`, operatorIds,
	);
	const shiftByOperator = new Map(shifts.map(row => [Number(row["operatorId"]), row]));
	const canUsePublic = (destination.kind === "public" || (scheduleIds.length > 0 && destination.kind === "current")) && await publicAvailable(tx, restricted);
	const publicOperators = canUsePublic ? await readPublicOperators(tx, targetIds, scheduledAt, sharedLock, Boolean(scheduleIds.length)) : new Map<number, Row[]>();
	const calendar = await readScheduleBatchCalendar(tx, scheduledAt, targetOperators, writing);
	const resolving = "resolveReview" in input;
	const rows = targetIds.map(id => {
		const schedule = schedules.get(id);
		const customerId = scheduleIds.length ? Number(schedule?.["CLIENTE"]) : id;
		const originalOperator = schedule?.["OPERADOR"] == null ? null : Number(schedule["OPERADOR"]);
		const currentValidity = validity.get(id);
		const customer = customers.get(customerId);
		const visible = customer && (!restricted || Number(customer["SETOR"]) === input.sectorId);
		const name = visible ? label(customer["RAZAO"], `Cliente #${customerId}`) : `Cliente #${customerId}`;
		const campaignId = visible ? Number(scheduleIds.length ? schedule?.["CAMPANHA"] : customer["COD_CAMPANHA"]) : 0;
		const campaign = campaignById.get(campaignId);
		const operatorId = visible ? effective(scheduleIds.length ? schedule : customer) : NaN;
		const sameSlot = regular && originalOperator === operatorId && civilTime(schedule?.["scheduledAt"]) === civilTime(scheduledAt);
		const publicDestination = operatorId === 0;
		const operator = operators.get(operatorId);
		const operatorAllowed = operator?.["ATIVO"] === "SIM" && (!scheduleIds.length || ["ATIVO","AMBOS","ADMIN"].includes(String(operator["NIVEL"]))) && (!restricted || Number(operator["SETOR"]) === input.sectorId);
		const offset = visible ? Number(customer["geoOffset"] ?? 0) : null;
		const localTime = civilTime(scheduledAt) + (offset ?? 0) * 60 * minute;
		const localAt = offset === null || !civilText(localTime).match(/^\d{4}-/) ? null : civilText(localTime);
		const phones = visible ? crmSchedulePhones(customer) : [];
		let reason: string | null = null;
		if (!visible) reason = "FORBIDDEN";
		else if (scheduleIds.length && (!schedule || schedule["CONCLUIDO"] !== "NAO" ||
			scheduleIsBusy(schedule) || reserved.has(id)))
			reason = "SCHEDULE_BUSY";
		else if (!regular && !resolving && schedule && String(schedule["scheduledAt"] ?? "").startsWith("0000-"))
			reason = "SCHEDULE_INVALID_ORIGINAL";
		else if (resolving ? currentValidity !== "review" : Boolean(currentValidity)) reason = "SCHEDULE_VALIDITY";
		else if (sameSlot && (!input.priority ||
			(schedule?.["AGENDA"] === agendaValue(input.priority) && schedule["ORDEM"] === 0))) reason = "SAME_DATE";
		else if (customer["ATIVO"] !== "SIM") reason = "INACTIVE";
		else if (pending.has(customerId)) reason = "PENDING";
		else if (!campaign) reason = "CAMPAIGN";
		else if (campaign["PAUSADA"] !== "NAO") reason = "CAMPAIGN_PAUSED";
		else if (scheduleIds.length ? String(schedule?.["FONE1"] ?? "").trim().length < 10 : !phones[0]) reason = "NO_PHONE";
		else if (localAt === null) reason = "MISSING_TIME_ZONE";
		else if (publicDestination && (destination.kind === "public" || scheduleIds.length)) {
			if (!canUsePublic) reason = "PUBLIC_UNAVAILABLE";
			else if (campaign["PAUSAR_AG_PUBLICA"] === "SIM" || campaign["PAUSAR_AG_PUBLICA"] === "S") reason = "PUBLIC_PAUSED";
			else {
				const windows = (publicOperators.get(id) ?? []).map(shift => calendar.evaluate(shift, null, offset));
				reason = windows.includes(null) ? null : windows.find(value => value !== "MISSING_SHIFT") ?? "NO_PUBLIC_OPERATOR";
			}
		} else if (!operatorAllowed) reason = "OPERATOR";
		else {
			reason = calendar.evaluate(shiftByOperator.get(operatorId), operatorId, offset, schedule ? id : undefined, regular);
			// Multiple calls released together already share a slot. Changing priority adds no appointment.
			if (sameSlot && reason === "OCCUPIED") reason = null;
		}
		return {
			item: { customerId: scheduleIds.length && !visible ? null : customerId,
				name: visible || !scheduleIds.length ? name : `Ligação #${id}`,
				...(scheduleIds.length ? { scheduleId: id, original: visible && schedule ? {
					operator: originalOperator === 0 ? "Agenda pública" : originalOperator === null ? "Sem operador" :
						label(originals.get(originalOperator), `Operador #${originalOperator}`),
					scheduledAt: schedule["scheduledAt"], agenda: schedule["AGENDA"], order: schedule["ORDEM"],
				} : null } : {}), campaign: campaign ? label(campaign["NOME"], `Campanha #${campaignId}`) : null,
				destination: publicDestination ? "Agenda pública" :
					operatorAllowed ? label(operator["NOME"], `Operador #${operatorId}`) : null,
				localAt, reason, ...(visible && customer["geoOffset"] === null ? { fallbackCount: 1 } : {}) },
			campaignId, operatorId, customer, schedule,
		};
	});
	return { rows } as const;
}

export async function runScheduleBatch(tx: TenantTransaction, input: ScheduleBatchCommand, key: string, creationEnabled = true) {
	const nunes = tx.tenant === "nunes";
	const restricted = nunes && input.sectorId !== 3;
	const [actor] = await tx.execute<Row[]>(
		`SELECT ATIVO,NIVEL${nunes ? ",SETOR" : ""} FROM operadores WHERE CODIGO=?`, [input.actorId],
	);
	authorize(actor, input, nunes);
	if (input.action === "options") {
		const [available] = input.includeTemporary && temporaryScheduleDestination(tx.tenant) ? await tx.execute<Row[]>(
			"SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND ENGINE='InnoDB'",
			[temporaryScheduleTable(tx.tenant)]) : [];
		const temporaryReview = Boolean(available) && await reservationStorageAvailable(tx);
		return { enabled: creationEnabled, ...(creationEnabled ? { rescheduleAvailable: true } : {}),
			publicAvailable: await publicAvailable(tx, restricted),
			...(temporaryReview ? { temporaryReview, temporaryEnabled: temporaryScheduleEnabled(tx.tenant) &&
				await reservationRuntimeEnabled(tx) } : {}) };
	}
	if (input.action === "review") return readTemporaryReviews(tx, input.after);
	if (input.action === "receipt") {
		const saved = receipt(input.operationId, await readReceipt(tx, input, input.operationId));
		if (saved.status !== "applied" || !temporaryScheduleDestination(tx.tenant)) return saved;
		const validity = await readTemporaryOutcomes(tx, input.operationId);
		return validity.length ? { ...saved, validity } : saved;
	}
	const writing = input.action === "confirm";
	const requestHash = writing ? createHash("sha256").update(JSON.stringify({ ...input, ...("activeScheduleIds" in input ? { activeScheduleIds: undefined } : {}) })).digest("hex") : null;
	if (writing) {
		const stored = await readReceipt(tx, input, input.operationId);
		if (stored) return receipt(input.operationId, stored, requestHash!);
	}
	const reviewResult = await review(tx, input, nunes, restricted, requestHash);
	if ("saved" in reviewResult) return reviewResult.saved;
	const changedCustomer = ({ item }: typeof reviewResult.rows[number]) =>
		item.reason || item.original?.scheduledAt === input.scheduledAt.replace("T", " ") ? null : item.customerId;
	const targets = reviewResult.rows.flatMap(row => {
		const customerId = changedCustomer(row);
		return customerId ? [{ customerId, operatorId: row.operatorId, campaignId: row.campaignId, scheduleId: row.item.scheduleId }] : [];
	});
	const notices = await guardBatch(tx, "BATCH", input.actorId, input.scheduledAt, targets, writing,
		input.action === "confirm" ? input.repurchase : undefined);
	// Include the warning in the signed preview. A changed deadline requires a new review.
	const rows = reviewResult.rows.map(row => {
		const customerId = changedCustomer(row);
		const notice = customerId && notices.get(customerId);
		if (!notice) return row;
		const { blocked, ...repurchase } = notice;
		return { ...row, item: { ...row.item, repurchase, reason: blocked ? "REPURCHASE_BLOCKED" : null } };
	});
	const eligible = rows.filter(row => row.item.reason === null);
	const operationId = writing ? input.operationId : randomUUID();
	const version = createHmac("sha256", key).update(JSON.stringify([
		scheduleBatchOperation, tx.tenant, input.actorId, input.sectorId, operationId, input.scheduledAt, input.destination, "temporary" in input ? input.temporary : null, "resolveReview" in input,
		...("reschedule" in input && input.priority ? [input.priority] : []),
		eligible.map(row => [row.item, row.campaignId, row.operatorId, row.customer, row.schedule]),
	])).digest("hex");
	if (!writing) return { items: rows.map(row => row.item), operationId, version: eligible.length ? version : null };
	if (eligible.length !== rows.length || input.version !== version) return fail("CHANGED");
	if ("scheduleIds" in input && !("reschedule" in input)) await checkTemporaryWrites(tx);
	const triggers = await tx.execute<Row[]>(
		`SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE()
		 AND ((EVENT_OBJECT_TABLE IN ('campanhas_clientes', ?, ?) AND EVENT_MANIPULATION='INSERT')
		  OR (EVENT_OBJECT_TABLE='campanhas_clientes' AND EVENT_MANIPULATION=?)) LIMIT 1`,
		[receiptTable, scheduleBatchPublicTable, "reschedule" in input ? "UPDATE" : "INSERT"],
	);
	if (triggers.length) return fail("UNAVAILABLE");
	const items: { customerId: number; scheduleId: number }[] = [];
	if ("reschedule" in input) {
		const assignments = ["DT_AGENDAMENTO=?"];
		const values: (string | number)[] = [input.scheduledAt.replace("T", " ")];
		if (input.priority) {
			assignments.push("AGENDA=?", "ORDEM=0");
			values.push(agendaValue(input.priority));
		}
		if (input.destination.kind !== "current") {
			assignments.push("OPERADOR=?");
			values.push(input.destination.kind === "operator" ? input.destination.operatorId : 0);
		}
		const { affectedRows } = await tx.execute<{ affectedRows: number }>(
			`UPDATE campanhas_clientes SET ${assignments.join(",")} WHERE CODIGO IN (${marks(input.scheduleIds)}) AND CONCLUIDO='NAO'`,
			[...values, ...input.scheduleIds],
		);
		if (affectedRows !== eligible.length) return fail("CHANGED");
		if (input.destination.kind !== "current") await reconcileCoverage(tx, input.scheduleIds);
		for (const row of eligible) items.push({ customerId: row.item.customerId!, scheduleId: row.item.scheduleId! });
	} else if ("scheduleIds" in input) {
		const agenda = agendaValue("temporary" in input ? input.temporary.priority : "normal");
		if ("resolveReview" in input) await closeTemporarySchedule(tx, input.scheduleIds[0]!, input.actorId);
		// Split statements to fit the transaction transport. The lot still commits as a unit.
		const rowsPerStatement = 500;
		for (let offset = 0; offset < eligible.length; offset += rowsPerStatement) {
			const part = eligible.slice(offset, offset + rowsPerStatement);
			if ("temporary" in input) {
				await captureTemporarySchedules(tx, part.map(row => ({ schedule: row.schedule!, operatorId: row.operatorId })),
					operationId, input.actorId, input.temporary.expiresOn, input.scheduledAt, agenda);
			}
			const scheduleIds = part.map(row => row.item.scheduleId!);
			await tx.execute(
				`UPDATE campanhas_clientes SET DT_AGENDAMENTO=?,AGENDA=?,ORDEM=0,
				 OPERADOR=CASE CODIGO ${part.map(() => "WHEN ? THEN ?").join(" ")} END
				 WHERE CODIGO IN (${marks(scheduleIds)})`,
				[input.scheduledAt.replace("T", " "), agenda,
					...part.flatMap(row => [row.item.scheduleId!, row.operatorId]), ...scheduleIds],
			);
			await supersedeCoverage(tx, scheduleIds);
			for (const row of part) items.push({ customerId: row.item.customerId!, scheduleId: row.item.scheduleId! });
		}
	} else {
		items.push(...await insertManualScheduleBatch(tx, eligible.map(row => ({
			input: { customerId: row.item.customerId!, campaignId: row.campaignId, operatorId: row.operatorId, scheduledAt: input.scheduledAt },
			customer: row.customer!,
		}))));
	}
	if (input.destination.kind === "public" && !("temporary" in input)) {
		const onConflict = "scheduleIds" in input ? " ON DUPLICATE KEY UPDATE schedule_id=VALUES(schedule_id)" : "";
		await tx.execute(
			`INSERT INTO ${scheduleBatchPublicTable} (schedule_id,customer_id,operation_id)
			 VALUES ${items.map(() => "(?,?,?)").join(",")}${onConflict}`,
			items.flatMap(item => [item.scheduleId, item.customerId, operationId]),
		);
	}
	await tx.execute(
		`INSERT INTO ${receiptTable} (operation_id,actor_id,sector_id,request_hash,result_json,created_at)
		 VALUES (?,?,?,?,?,@inpulse_crm_utc_at)`,
		[operationId, input.actorId, input.sectorId, requestHash, JSON.stringify(items)],
	);
	return { status: "applied", operationId, items };
}
