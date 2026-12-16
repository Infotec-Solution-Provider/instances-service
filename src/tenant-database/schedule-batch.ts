import { createHash, createHmac, randomUUID } from "node:crypto";
import { reservationRuntimeEnabled, reservationStorageAvailable, queueStorage } from "../telephony-runtime/queue-reservation-store";
import { crmSchedulePhones, insertManualSchedule } from "./schedule-create";
import { readScheduleBatchCalendar } from "./schedule-batch-calendar";
import { civilText, civilTime, minute } from "./schedule-window-rules";
import { TenantDatabaseError } from "./error";
import type { TenantTransaction } from "./transaction";

export const scheduleBatchOperation = "crm.schedule.batchCreate";
const receiptTable = "crm_schedule_batch_receipts";
export const scheduleBatchPublicTable = "crm_schedule_batch_public_items";
const calendarTables = ["clientes", "operadores", "campanhas", "campanhas_clientes", "parametros", "feriados", "horarios", "uf"];
const publicTables = ["campanhasxoperadores", "ddd_operadores", "estados_operadores",
	"excecoes_cidade", "excecoes_estado", "excecoes", "excecoes_segmentos"];

type Row = Record<string, unknown>;
type Destination = { kind: "current" | "public" } | { kind: "operator"; operatorId: number };
type Actor = { actorId: number; sectorId: number | null };
type Selection = { customerIds: number[]; scheduledAt: string; destination: Destination };
export type ScheduleBatchCommand = Actor & (
	{ action: "options" } | { action: "receipt"; operationId: string } |
	(Selection & ({ action: "preview" } | { action: "confirm"; operationId: string; version: string }))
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
		keys(input, []);
		return { ...actor, action };
	}
	const operationId = input["operationId"];
	if (action === "receipt") {
		keys(input, ["operationId"]);
		if (!validOperation(operationId)) return fail("INVALID");
		return { ...actor, action, operationId };
	}
	if (action !== "preview" && action !== "confirm") return fail("INVALID");
	keys(input, ["customerIds", "scheduledAt", "destination", ...(action === "confirm" ? ["operationId", "version"] : [])]);
	const { customerIds, scheduledAt, version } = input;
	if (!Array.isArray(customerIds) || !customerIds.length || customerIds.length > 50 ||
		!customerIds.every(isId) || new Set(customerIds).size !== customerIds.length ||
		typeof scheduledAt !== "string" || !scheduledAt.includes("T") || !Number.isFinite(civilTime(scheduledAt)))
		return fail("INVALID");
	const { kind, operatorId } = object(input["destination"]);
	keys(object(input["destination"]), kind === "operator" ? ["kind", "operatorId"] : ["kind"]);
	let destination: Destination;
	if (kind === "current" || kind === "public") destination = { kind };
	else if (kind === "operator" && isId(operatorId)) destination = { kind, operatorId };
	else return fail("INVALID");
	const selected = { ...actor, customerIds: [...customerIds].sort((a, b) => a - b), scheduledAt, destination };
	if (action === "preview") return { ...selected, action };
	if (!validOperation(operationId) || typeof version !== "string" || !/^[a-f0-9]{64}$/.test(version))
		return fail("INVALID");
	return { ...selected, action, operationId, version };
}

function validOperation(value: unknown): value is string {
	return typeof value === "string" && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
}

export function scheduleBatchTables(command: ScheduleBatchCommand) {
	return command.action === "receipt" ? ["operadores", receiptTable] : [...calendarTables, receiptTable, scheduleBatchPublicTable];
}

const marks = (values: readonly unknown[]) => values.map(() => "?").join(",");
const label = (value: unknown, fallback: string) => String(value ?? "").trim() || fallback;
const effectiveOperator = (destination: Destination, customer: Row | undefined) =>
	destination.kind === "public" ? 0 : destination.kind === "operator" ? destination.operatorId : Number(customer?.["OPERADOR"]);

async function publicAvailable(tx: TenantTransaction, restricted: boolean) {
	if (restricted || !await reservationRuntimeEnabled(tx) || !await reservationStorageAvailable(tx)) return false;
	const tables = await tx.execute<Row[]>(
		`SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()
		 AND ENGINE='InnoDB' AND TABLE_NAME IN (${marks(publicTables)})`, publicTables,
	);
	return tables.length === publicTables.length;
}

async function readPublicOperators(tx: TenantTransaction, ids: number[], scheduledAt: string, lock: string) {
	const rows = await tx.execute<Row[]>(
		`SELECT c.CODIGO AS customerId, h.*
		 FROM clientes c JOIN campanhasxoperadores m ON m.CAMPANHA=c.COD_CAMPANHA
		 JOIN operadores o ON o.CODIGO=m.OPERADOR
		 JOIN horarios h ON h.CODIGO=o.HORARIO
		 JOIN campanhas ca ON ca.CODIGO=c.COD_CAMPANHA
		 WHERE c.CODIGO IN (${marks(ids)}) AND c.OPERADOR <> -2
		   AND DATE(ca.DATA_INI)<=DATE(?)
		   AND o.ATIVO='SIM' AND o.NIVEL IN ('ATIVO','AMBOS','ADMIN')
		   AND NOT EXISTS (SELECT 1 FROM excecoes_cidade e WHERE e.CIDADE=c.CIDADE${lock})
		   AND NOT EXISTS (SELECT 1 FROM excecoes_estado e WHERE e.ESTADO=c.ESTADO${lock})
		   AND NOT EXISTS (SELECT 1 FROM excecoes e WHERE e.COD_ERP=c.COD_ERP${lock})
		   AND NOT EXISTS (SELECT 1 FROM excecoes_segmentos e WHERE e.SEGMENTO=c.SEGMENTO${lock})
		   AND (NOT EXISTS (SELECT 1 FROM ddd_operadores d WHERE d.OPERADOR=o.CODIGO AND d.DDD IS NOT NULL${lock})
		     OR EXISTS (SELECT 1 FROM ddd_operadores d WHERE d.OPERADOR=o.CODIGO
		       AND d.DDD=CASE WHEN LENGTH(TRIM(c.FONE1))>=10 THEN LEFT(TRIM(c.FONE1),2) ELSE c.AREA1 END${lock}))
		   AND (NOT EXISTS (SELECT 1 FROM estados_operadores s WHERE s.OPERADOR=o.CODIGO AND s.ESTADO<>''${lock})
		     OR c.ESTADO='' OR EXISTS (SELECT 1 FROM estados_operadores s WHERE s.OPERADOR=o.CODIGO AND s.ESTADO=c.ESTADO${lock}))
		 ORDER BY c.CODIGO,o.CODIGO LIMIT 10001${lock}`,
		[...ids, scheduledAt.replace("T", " ")],
	);
	if (rows.length > 10000) return fail("UNAVAILABLE");
	const result = new Map<number, Row[]>();
	for (const row of rows) {
		const id = Number(row["customerId"]);
		const shifts = result.get(id) ?? [];
		shifts.push(row);
		result.set(id, shifts);
	}
	return result;
}

async function readCustomers(tx: TenantTransaction, ids: number[], sectorColumn: string, lock: string) {
	const rows = await tx.execute<Row[]>(
		`SELECT CODIGO,ATIVO,OPERADOR,COD_CAMPANHA,RAZAO,ESTADO,
		 AREA1,AREA2,AREA3,FONE1,FONE2,FONE3,DESC_FONE1,DESC_FONE2,DESC_FONE3${sectorColumn}
		 FROM clientes WHERE CODIGO IN (${marks(ids)}) ORDER BY CODIGO${lock}`, ids,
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
	const { action, destination, customerIds, scheduledAt } = input;
	const writing = action === "confirm";
	const sharedLock = writing ? " LOCK IN SHARE MODE" : "";
	const sectorColumn = nunes ? ",SETOR" : "";
	const first = await readCustomers(tx, customerIds, sectorColumn, "");
	const targetOperators = [...new Set(customerIds.map(id => effectiveOperator(destination, first.get(id))).filter(isId))];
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
	const customers = writing ? await readCustomers(tx, customerIds, sectorColumn, " FOR UPDATE") : first;
	const campaignIds = [...new Set([...customers.values()].map(row => Number(row["COD_CAMPANHA"])).filter(isId))];
	const campaigns = campaignIds.length ? await tx.execute<Row[]>(
		`SELECT ca.CODIGO,ca.NOME,ca.PAUSADA,ca.PAUSAR_AG_PUBLICA FROM campanhas ca
		 WHERE ca.CODIGO IN (${marks(campaignIds)}) ORDER BY ca.CODIGO${sharedLock}`, campaignIds,
	) : [];
	const campaignById = new Map(campaigns.map(row => [Number(row["CODIGO"]), row]));
	const occupied = await tx.execute<{ customerId: number }[]>(
		`SELECT CLIENTE AS customerId FROM campanhas_clientes
		 WHERE CLIENTE IN (${marks(customerIds)}) AND CONCLUIDO='NAO' LIMIT 10001${sharedLock}`, customerIds,
	);
	if (occupied.length > 10000) return fail("UNAVAILABLE");
	const pending = new Set(occupied.map(row => Number(row.customerId)));
	if (await reservationStorageAvailable(tx)) {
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
	const zones = await tx.execute<Row[]>(
		`SELECT UF,FUSOHORARIO FROM uf ORDER BY UF LIMIT 301${sharedLock}`,
	);
	if (zones.length > 300) return fail("UNAVAILABLE");
	const offsetByState = new Map(zones.map(row => [label(row["UF"], "").toUpperCase(), row["FUSOHORARIO"]]));
	const canUsePublic = destination.kind === "public" && await publicAvailable(tx, restricted);
	const publicOperators = canUsePublic ? await readPublicOperators(tx, customerIds, scheduledAt, sharedLock) : new Map<number, Row[]>();
	const calendar = await readScheduleBatchCalendar(tx, scheduledAt, targetOperators, writing);
	const rows = customerIds.map(customerId => {
		const customer = customers.get(customerId);
		const visible = customer && (!restricted || Number(customer["SETOR"]) === input.sectorId);
		const name = visible ? label(customer["RAZAO"], `Cliente #${customerId}`) : `Cliente #${customerId}`;
		const campaignId = visible ? Number(customer["COD_CAMPANHA"]) : 0;
		const campaign = campaignById.get(campaignId);
		const operatorId = visible ? effectiveOperator(destination, customer) : NaN;
		const operator = operators.get(operatorId);
		const operatorAllowed = operator?.["ATIVO"] === "SIM" && (!restricted || Number(operator["SETOR"]) === input.sectorId);
		const zone = offsetByState.get(label(customer?.["ESTADO"], "").toUpperCase());
		const offset = visible && /^-?\d{1,2}$/.test(String(zone)) && Math.abs(Number(zone)) <= 23 ? Number(zone) : null;
		const localTime = civilTime(scheduledAt) + (offset ?? 0) * 60 * minute;
		const localAt = offset === null || !civilText(localTime).match(/^\d{4}-/) ? null : civilText(localTime);
		const phones = visible ? crmSchedulePhones(customer) : [];
		let reason: string | null = null;
		if (!visible) reason = "FORBIDDEN";
		else if (customer["ATIVO"] !== "SIM") reason = "INACTIVE";
		else if (pending.has(customerId)) reason = "PENDING";
		else if (!campaign) reason = "CAMPAIGN";
		else if (campaign["PAUSADA"] !== "NAO") reason = "CAMPAIGN_PAUSED";
		else if (!phones[0]) reason = "NO_PHONE";
		else if (localAt === null) reason = "MISSING_TIME_ZONE";
		else if (destination.kind === "public") {
			if (!canUsePublic) reason = "PUBLIC_UNAVAILABLE";
			else if (campaign["PAUSAR_AG_PUBLICA"] === "SIM" || campaign["PAUSAR_AG_PUBLICA"] === "S") reason = "PUBLIC_PAUSED";
			else {
				const windows = (publicOperators.get(customerId) ?? []).map(shift => calendar.evaluate(shift, null, offset));
				reason = windows.includes(null) ? null : windows.find(value => value !== "MISSING_SHIFT") ?? "NO_PUBLIC_OPERATOR";
			}
		} else if (!operatorAllowed) reason = "OPERATOR";
		else reason = calendar.evaluate(shiftByOperator.get(operatorId), operatorId, offset);
		return {
			item: { customerId, name, campaign: campaign ? label(campaign["NOME"], `Campanha #${campaignId}`) : null,
				destination: destination.kind === "public" ? "Agenda pública" :
					operatorAllowed ? label(operator["NOME"], `Operador #${operatorId}`) : null,
				localAt, reason },
			campaignId, operatorId, customer,
		};
	});
	return { rows } as const;
}

export async function runScheduleBatch(tx: TenantTransaction, input: ScheduleBatchCommand, key: string) {
	const nunes = tx.tenant === "nunes";
	const restricted = nunes && input.sectorId !== 3;
	const [actor] = await tx.execute<Row[]>(
		`SELECT ATIVO,NIVEL${nunes ? ",SETOR" : ""} FROM operadores WHERE CODIGO=?`, [input.actorId],
	);
	authorize(actor, input, nunes);
	if (input.action === "options") return { enabled: true, publicAvailable: await publicAvailable(tx, restricted) };
	if (input.action === "receipt") return receipt(input.operationId, await readReceipt(tx, input, input.operationId));
	const writing = input.action === "confirm";
	const requestHash = writing ? createHash("sha256").update(JSON.stringify(input)).digest("hex") : null;
	if (writing) {
		const stored = await readReceipt(tx, input, input.operationId);
		if (stored) return receipt(input.operationId, stored, requestHash!);
	}
	const reviewResult = await review(tx, input, nunes, restricted, requestHash);
	if ("saved" in reviewResult) return reviewResult.saved;
	const { rows } = reviewResult;
	const eligible = rows.filter(row => row.item.reason === null);
	const operationId = writing ? input.operationId : randomUUID();
	const version = createHmac("sha256", key).update(JSON.stringify([
		scheduleBatchOperation, tx.tenant, input.actorId, input.sectorId, operationId, input.scheduledAt, input.destination,
		eligible.map(row => [row.item, row.campaignId, row.operatorId, row.customer]),
	])).digest("hex");
	if (!writing) return { items: rows.map(row => row.item), operationId, version: eligible.length ? version : null };
	if (eligible.length !== rows.length || input.version !== version) return fail("CHANGED");
	const triggers = await tx.execute<Row[]>(
		`SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE()
		 AND EVENT_OBJECT_TABLE IN ('campanhas_clientes', ?, ?) AND EVENT_MANIPULATION='INSERT' LIMIT 1`,
		[receiptTable, scheduleBatchPublicTable],
	);
	if (triggers.length) return fail("UNAVAILABLE");
	const items = [];
	for (const row of eligible) {
		const { customerId } = row.item;
		const { scheduleId } = await insertManualSchedule(tx,
			{ customerId, campaignId: row.campaignId, operatorId: row.operatorId, scheduledAt: input.scheduledAt }, row.customer!,
		);
		items.push({ customerId, scheduleId });
	}
	if (input.destination.kind === "public") {
		await tx.execute(
			`INSERT INTO ${scheduleBatchPublicTable} (schedule_id,customer_id,operation_id)
			 VALUES ${items.map(() => "(?,?,?)").join(",")}`,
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
