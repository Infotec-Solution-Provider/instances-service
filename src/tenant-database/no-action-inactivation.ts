import { createHash, createHmac } from "node:crypto";
import { customerPickerTables, parsePicker, queryCustomers } from "./customer-picker";
import { TenantDatabaseError } from "./error";
import type { TenantTransaction } from "./transaction";

export const noActionOperation = "crm.administration.no-action";
export const noActionConfirmOperation = "crm.administration.no-action.confirm";
const receiptTable = "crm_no_action_inactivations";
const candidateTables = ["operadores", "clientes", "campanhas_clientes", "resultados"];
const activityTables = ["telephony_calls", "telephony_operator_state"];
const mutationTables = ["clientes", "motivo_desativacao_cliente", receiptTable];
const maxSchedules = 10_000;
const pageSize = 25;

type Filters = { customerId?: number; customerIds?: number[]; erp?: string; name?: string; from?: string; to?: string };
type Actor = { actorId: number; sectorId: number | null };
type Command = Actor & (
	| { action: "customers"; filters: Filters; picker: ReturnType<typeof parsePicker> }
	| { action: "search"; filters: Filters; after: number }
	| { action: "preview"; filters: Filters; customerIds: number[] }
	| { action: "confirm"; customerIds: number[]; operationId: string; version: string; reason: string }
	| { action: "receipt"; operationId: string }
);
type Candidate = {
	id: number;
	name: string;
	erp: string | null;
	campaignId: number | null;
	scheduleId: number;
	operatorId: number;
	operatorName: string;
	resultId: number;
	resultName: string;
	scheduledAt: string | null;
	resultAt: string | null;
};
type Schedule = {
	id: number;
	customerId: number;
	concluded: string | null;
	campaignId: number | null;
	operatorId: number | null;
	scheduledAt: string | null;
	startedAt: string | null;
	endedAt: string | null;
};
type ReceiptRow = { request_hash: string; reason: string; customer_ids: string; created_at: string };

function fail(code: string): never {
	throw new TenantDatabaseError("TENANT_NO_ACTION_" + code);
}

function record(value: unknown, keys?: string[]): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return fail("INVALID");
	const body = value as Record<string, unknown>;
	if (keys && Object.keys(body).some(key => !keys.includes(key))) return fail("INVALID");
	return body;
}

function id(value: unknown, minimum = 1): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < minimum || value > 2147483647)
		return fail("INVALID");
	return value;
}

function optionalText(value: unknown, limit: number): string {
	if (value === undefined) return "";
	if (typeof value !== "string" || value.length > limit || /[\u0000-\u001f]/.test(value))
		return fail("INVALID");
	return value.trim();
}

function date(value: unknown): string {
	const text = optionalText(value, 10);
	if (!text) return text;
	const time = Date.parse(text + "T00:00:00Z");
	if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || text < "1000-01-01" ||
		!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== text)
		return fail("INVALID");
	return text;
}

function parseFilters(value: unknown): Filters {
	const body = record(value, ["customerId", "customerIds", "erp", "name", "from", "to"]);
	const customerId = body["customerId"] === undefined ? undefined : id(body["customerId"]);
	const customerIds = body["customerIds"] === undefined ? undefined : ids(body["customerIds"], 1000);
	if (customerId !== undefined && customerIds) return fail("INVALID");
	const erp = optionalText(body["erp"], 100), name = optionalText(body["name"], 255);
	const from = date(body["from"]), to = date(body["to"]);
	if (from && to && from > to) return fail("INVALID");
	return { ...(customerId === undefined ? {} : { customerId }), ...(customerIds && { customerIds }), erp, name, from, to };
}

export function parseNoActionCommand(value: unknown): Command {
	const body = record(value);
	if (body["operation"] !== noActionOperation) return fail("INVALID");
	const base = ["operation", "action", "actorId", "sectorId"];
	const actor = { actorId: id(body["actorId"]), sectorId: body["sectorId"] === null ? null : id(body["sectorId"]) };
	if (body["action"] === "customers") {
		record(body, [...base, "filters", "criteria", "page"]);
		const filters = parseFilters(body["filters"]);
		if (filters.customerId || filters.customerIds) return fail("INVALID");
		const picker = parsePicker({ criteria: body["criteria"], page: body["page"] }, () => fail("INVALID"));
		return { ...actor, action: "customers", filters, picker };
	}
	if (body["action"] === "search") {
		record(body, [...base, "filters", "after"]);
		return { ...actor, action: "search", filters: parseFilters(body["filters"]), after: id(body["after"], 0) };
	}
	if (body["action"] === "receipt" || body["action"] === "confirm") {
		const operationId = body["operationId"];
		if (typeof operationId !== "string" ||
			!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(operationId))
			return fail("INVALID");
		if (body["action"] === "receipt") {
			record(body, [...base, "operationId"]);
			return { ...actor, action: "receipt", operationId };
		}
		record(body, [...base, "customerIds", "operationId", "version", "reason"]);
		const reason = optionalText(body["reason"], 500).normalize("NFC");
		if (!reason || /[^\u0020-\u007e\u00a0-\u00ff]/.test(reason) ||
			typeof body["version"] !== "string" || !/^[a-f0-9]{64}$/.test(body["version"]))
			return fail("INVALID");
		return { ...actor, action: "confirm", operationId, reason, version: body["version"], customerIds: ids(body["customerIds"]) };
	}
	if (body["action"] !== "preview") return fail("INVALID");
	record(body, [...base, "customerIds", "filters"]);
	return { ...actor, action: "preview", customerIds: ids(body["customerIds"]), filters: parseFilters(body["filters"]) };
}

function ids(value: unknown, limit = 100): number[] {
	if (!Array.isArray(value) || !value.length || value.length > limit || new Set(value).size !== value.length)
		return fail("INVALID");
	return value.map(item => id(item)).sort((left, right) => left - right);
}

export function noActionTables(command: Command): string[] {
	switch (command.action) {
		case "customers": return [...new Set([...candidateTables, ...customerPickerTables(command.picker.filters)])];
		case "search": return [...candidateTables, "campanhas"];
		case "receipt": return ["operadores", receiptTable];
		case "preview": return [...candidateTables, "campanhas", ...activityTables];
		case "confirm": return [...new Set([...candidateTables, ...activityTables, ...mutationTables])];
	}
}

const marks = (values: readonly unknown[]) => values.map(() => "?").join(",");
const lock = (write: boolean) => write ? " FOR UPDATE" : "";

async function authorize(tx: TenantTransaction, command: Command) {
	const nunes = tx.tenant === "nunes";
	const [actor] = await tx.execute<{ active: string; role: string; sectorId: number | null }[]>(
		"SELECT ATIVO AS active, NIVEL AS role, " + (nunes ? "SETOR" : "NULL") +
		" AS sectorId FROM operadores WHERE CODIGO=?" + lock(command.action === "confirm"), [command.actorId],
	);
	if (actor?.active !== "SIM" || actor.role !== "ADMIN" ||
		(nunes && (command.sectorId === null || Number(actor.sectorId) !== command.sectorId)))
		return fail("FORBIDDEN");
	return nunes && command.sectorId !== 3 ? command.sectorId : null;
}

type Selection = { customerIds: number[]; latestScheduleIds: number[]; write: boolean } | { after: number };

// O seletor e a lista aplicam o período ao último atendimento já escolhido.
function candidateSource(sector: number | null, filters: Filters, selection: Selection) {
	const params: (number | string)[] = [];
	const conditions = ["cli.ATIVO='SIM'", "r.COD_ACAO IS NULL"];
	const selected = "customerIds" in selection;
	let latest = "cc.CODIGO=(SELECT MAX(last_cc.CODIGO) FROM campanhas_clientes last_cc WHERE last_cc.CLIENTE=cli.CODIGO AND last_cc.CONCLUIDO='SIM')";
	if (selected) {
		latest = "(cc.CODIGO IN (" + marks(selection.latestScheduleIds) + ") AND cc.CLIENTE=cli.CODIGO)";
		params.push(...selection.latestScheduleIds);
		conditions.push("cli.CODIGO IN (" + marks(selection.customerIds) + ")");
		params.push(...selection.customerIds);
	} else {
		conditions.push("cli.CODIGO>?");
		params.push(selection.after);
	}
	if (filters.customerIds) {
		conditions.push("cli.CODIGO IN (" + marks(filters.customerIds) + ")");
		params.push(...filters.customerIds);
	}
	for (const [field, compare, value] of [
		["cli.SETOR", "=", sector],
		["cli.CODIGO", "=", filters.customerId],
		["cli.COD_ERP", "=", filters.erp],
		["cli.RAZAO", "LIKE", filters.name && "%" + filters.name.replace(/[!%_]/g, char => "!" + char) + "%"],
		["cc.DT_AGENDAMENTO", ">=", filters.from],
		["cc.DT_AGENDAMENTO", "<=", filters.to && filters.to + " 23:59:59"],
	] as const) {
		if (!value) continue;
		conditions.push(field + " " + compare + " ?" + (compare === "LIKE" ? " ESCAPE '!'" : ""));
		params.push(value);
	}
	return {
		id: "cli.CODIGO",
		from: "FROM clientes cli JOIN campanhas_clientes cc ON " + latest +
			" JOIN resultados r ON r.CODIGO=cc.RESULTADO JOIN operadores op ON op.CODIGO=cc.OPERADOR",
		clauses: conditions,
		values: params,
	};
}

function candidates(tx: TenantTransaction, sector: number | null, filters: Filters, selection: Selection) {
	const selected = "customerIds" in selection;
	if (selected && !selection.latestScheduleIds.length) return Promise.resolve([]);
	const { from, clauses, values } = candidateSource(sector, filters, selection);
	return tx.execute<Candidate[]>(
		"SELECT cli.CODIGO AS id, cli.RAZAO AS name, CAST(cli.COD_ERP AS CHAR) AS erp, cli.COD_CAMPANHA AS campaignId, " +
		"cc.CODIGO AS scheduleId, cc.OPERADOR AS operatorId, op.NOME AS operatorName, r.CODIGO AS resultId, r.NOME AS resultName, " +
		"CAST(cc.DT_AGENDAMENTO AS CHAR) AS scheduledAt, CAST(cc.DT_RESULTADO AS CHAR) AS resultAt " +
		from + " WHERE " + clauses.join(" AND ") + " ORDER BY cli.CODIGO" +
		(selected ? lock(selection.write) : " LIMIT " + (pageSize + 1)), values,
	);
}

// Nomes de exibição não participam da versão da prévia nem do bloqueio de gravação.
async function withCampaignNames<T extends Candidate>(tx: TenantTransaction, items: T[]) {
	const ids = [...new Set(items.flatMap(item => item.campaignId ? [item.campaignId] : []))];
	const campaigns = ids.length ? await tx.execute<{ id: number; name: string | null }[]>(
		"SELECT CODIGO AS id, NOME AS name FROM campanhas WHERE CODIGO IN (" + marks(ids) + ")", ids,
	) : [];
	const names = new Map(campaigns.map(row => [row.id, row.name]));
	return items.map(item => ({ ...item, campaignName: item.campaignId ? names.get(item.campaignId) ?? null : null }));
}

async function writeBlocker(tx: TenantTransaction): Promise<string | null> {
	const tables = await tx.execute<{ name: string; engine: string }[]>(
		"SELECT TABLE_NAME AS name, ENGINE AS engine FROM information_schema.TABLES " +
		"WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (?,?)", mutationTables.slice(1),
	);
	if (tables.length !== 2 || tables.some(table => table.engine !== "InnoDB")) return "SCHEMA";
	const triggers = await tx.execute<unknown[]>(
		"SELECT 1 FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() " +
		"AND EVENT_OBJECT_TABLE IN (?,?,?) LIMIT 1", mutationTables,
	);
	return triggers.length ? "TRIGGERS" : null;
}

async function snapshot(
	tx: TenantTransaction, actor: Actor, sector: number | null, customerIds: number[], secret: string,
	filters: Filters, write: boolean,
) {
	const parameters = marks(customerIds);
	if (write) {
		await tx.execute("SELECT CODIGO FROM clientes WHERE CODIGO IN (" + parameters + ") ORDER BY CODIGO FOR UPDATE", customerIds);
	}
	const [index] = await tx.execute<{ name: string }[]>(
		"SELECT INDEX_NAME AS name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() " +
		"AND TABLE_NAME='campanhas_clientes' AND COLUMN_NAME='CLIENTE' AND SEQ_IN_INDEX=1 " +
		"AND INDEX_TYPE='BTREE' ORDER BY NON_UNIQUE,INDEX_NAME LIMIT 1",
	);
	if (!index || !/^[a-zA-Z0-9_$]+$/.test(index.name)) return fail("INDEX");
	// REPEATABLE READ and the CLIENTE index protect each selected range from new or finalized schedules.
	const schedules = await tx.execute<Schedule[]>(
		"SELECT CODIGO AS id, CLIENTE AS customerId, CONCLUIDO AS concluded, CAMPANHA AS campaignId, OPERADOR AS operatorId, " +
		"CAST(DT_AGENDAMENTO AS CHAR) AS scheduledAt, CAST(DATA_HORA_LIG AS CHAR) AS startedAt, " +
		"CAST(DATA_HORA_FIM AS CHAR) AS endedAt FROM campanhas_clientes FORCE INDEX (`" + index.name + "`) " +
		"WHERE CLIENTE IN (" + parameters + ") ORDER BY CLIENTE,CODIGO LIMIT " + (maxSchedules + 1) + lock(write), customerIds,
	);
	if (schedules.length > maxSchedules) return fail("TOO_MANY_SCHEDULES");
	const latest = new Map<number, number>();
	const active = new Set<number>();
	const pending: Schedule[] = [];
	for (const schedule of schedules) {
		if (schedule.concluded === "SIM") {
			latest.set(schedule.customerId, schedule.id);
		} else if (schedule.concluded === "NAO" || schedule.concluded === null) {
			pending.push(schedule);
			if (schedule.startedAt && schedule.startedAt >= "1970-01-01" &&
				(!schedule.endedAt || schedule.startedAt > schedule.endedAt)) active.add(schedule.customerId);
		}
	}
	const items = await candidates(tx, sector, filters, { customerIds, latestScheduleIds: [...latest.values()], write });
	if (items.length !== customerIds.length) return fail("CHANGED");
	for (const [table, column, condition] of [
		["telephony_calls", "schedule_id", "activity.ended_at IS NULL AND activity.state<>'observation_lost'"],
		["telephony_operator_state", "pending_schedule_id", "activity.state='pending' AND cc.CONCLUIDO='NAO'"],
	] as const) {
		const rows = await tx.execute<{ customerId: number }[]>(
			"SELECT DISTINCT cc.CLIENTE AS customerId FROM " + table + " activity " +
			"JOIN campanhas_clientes cc ON cc.CODIGO=activity." + column + " WHERE cc.CLIENTE IN (" + parameters + ") " +
			"AND " + condition + lock(write), customerIds,
		);
		for (const row of rows) active.add(row.customerId);
	}
	const pendingCounts = new Map<number, number>();
	for (const schedule of pending) pendingCounts.set(schedule.customerId, (pendingCounts.get(schedule.customerId) ?? 0) + 1);
	const version = createHmac("sha256", secret)
		.update(JSON.stringify([noActionOperation, tx.tenant, actor.actorId, actor.sectorId, items, pending]))
		.digest("hex");
	return {
		items: items.map(item => ({ ...item, pendingCount: pendingCounts.get(item.id) ?? 0, inProgress: active.has(item.id) })),
		version,
		active: active.size > 0,
	};
}

function receipt(operationId: string, row: ReceiptRow) {
	return {
		status: "applied",
		operationId,
		customerIds: ids(JSON.parse(row.customer_ids)),
		reason: row.reason,
		createdAt: row.created_at,
	};
}

export async function runNoAction(tx: TenantTransaction, command: Command, secret: string) {
	const sector = await authorize(tx, command);
	if (command.action === "customers")
		return queryCustomers(tx, command.picker, candidateSource(sector, command.filters, { after: 0 }));
	if (command.action === "search") {
		const rows = await candidates(tx, sector, command.filters, { after: command.after });
		const items = await withCampaignNames(tx, rows.slice(0, pageSize));
		return { items, nextAfter: rows.length > pageSize ? items.at(-1)!.id : null };
	}
	if (command.action === "preview") {
		const review = await snapshot(tx, command, sector, command.customerIds, secret, command.filters, false);
		const blocker = review.active ? "IN_PROGRESS" : await writeBlocker(tx);
		return { items: await withCampaignNames(tx, review.items), version: blocker ? null : review.version, blocker };
	}

	const write = command.action === "confirm";
	const [saved] = await tx.execute<ReceiptRow[]>(
		"SELECT request_hash,reason,customer_ids,CAST(created_at AS CHAR) AS created_at FROM " + receiptTable +
		" WHERE operation_id=? AND actor_id=? AND sector_id <=> ?" + lock(write),
		[command.operationId, command.actorId, command.sectorId],
	);
	if (command.action === "receipt")
		return saved ? receipt(command.operationId, saved) : { status: "unconfirmed", operationId: command.operationId };

	const requestHash = createHash("sha256").update(JSON.stringify(command)).digest("hex");
	if (saved) {
		if (saved.request_hash !== requestHash) return fail("OPERATION_CONFLICT");
		return receipt(command.operationId, saved);
	}
	const current = await snapshot(tx, command, sector, command.customerIds, secret, {}, true);
	if (current.active) return fail("IN_PROGRESS");
	if (current.version !== command.version) return fail("CHANGED");
	const blocker = await writeBlocker(tx);
	if (blocker) return fail(blocker);
	const updated = await tx.execute<{ affectedRows: number }>(
		"UPDATE clientes SET ATIVO='NAO' WHERE ATIVO='SIM' AND CODIGO IN (" + marks(command.customerIds) + ")", command.customerIds,
	);
	if (updated.affectedRows !== command.customerIds.length) return fail("CHANGED");
	const withoutReason = await tx.execute<{ id: number }[]>(
		"SELECT c.CODIGO AS id FROM clientes c LEFT JOIN motivo_desativacao_cliente prior ON prior.CLIENTE=c.CODIGO " +
		"WHERE c.CODIGO IN (" + marks(command.customerIds) + ") AND prior.CLIENTE IS NULL FOR UPDATE",
		command.customerIds,
	);
	if (withoutReason.length) {
		await tx.execute(
			"INSERT INTO motivo_desativacao_cliente (OPERADOR,CLIENTE,DATAHORA,MOTIVO) VALUES " +
			withoutReason.map(() => "(?,?,@inpulse_crm_transfer_at,?)").join(","),
			withoutReason.flatMap(row => [command.actorId, row.id, command.reason]),
		);
	}
	const customerIds = JSON.stringify(command.customerIds);
	await tx.execute(
		"INSERT INTO " + receiptTable + " (operation_id,request_hash,actor_id,sector_id,reason,customer_ids,created_at) " +
		"VALUES (?,?,?,?,?,?,@inpulse_crm_utc_at)",
		[command.operationId, requestHash, command.actorId, command.sectorId, command.reason, customerIds],
	);
	const [created] = await tx.execute<ReceiptRow[]>(
		"SELECT request_hash,reason,customer_ids,CAST(created_at AS CHAR) AS created_at FROM " + receiptTable + " WHERE operation_id=?",
		[command.operationId],
	);
	if (!created) return fail("SCHEMA");
	return receipt(command.operationId, created);
}
