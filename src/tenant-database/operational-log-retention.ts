import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { TenantDatabaseError } from "./error";
import type { TenantTransaction } from "./transaction";

export const operationalLogOperation = "crm.operational-log.retention";
export const archiveTable = "crm_operational_log_archives";
export const operationalLogTables = ["operadores", "_log", "_logdetalhe", "_logmovimento", archiveTable];
const eventLimit = 1000;
const detailLimit = 5000;
const byteLimit = 384 * 1024;
const operationalDays = 180;
const day = 86_400_000;
const dateIndex = "crm_operational_log_date";
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const expiryFormat = "DATE_FORMAT(expires_at_utc, '%Y-%m-%dT%H:%i:%sZ')";
const restoreFormat = "DATE_FORMAT(restored_at_utc, '%Y-%m-%dT%H:%i:%sZ')";

type Period = { from: string; to: string };
type Actor = { actorId: number };
type Command = Actor & (
	| { action: "access" }
	| { action: "history"; before?: number }
	| ({ action: "preview" } & Period)
	| ({ action: "confirm"; operationId: string; version: string; ip: string } & Period)
	| { action: "receipt"; operationId: string }
	| { action: "restore"; operationId: string }
);
export type OperationalLogGrant = {
	timeZone: string;
	operatorLogin: string;
};
type EventRow = {
	id: number;
	tableHex: string;
	operationHex: string;
	at: string;
	operator: number | null;
	recordId: number | null;
};
type DetailRow = {
	id: number;
	eventId: number;
	fieldHex: string;
	oldHex: string | null;
	newHex: string | null;
};
type Archive = { events: EventRow[]; details: DetailRow[] };
type WriteResult = { affectedRows: number; insertId?: number };
type Receipt = {
	id: string;
	actor: number;
	from: string;
	to: string;
	quantity: number;
	archivedAt: string;
	expiresAt: string;
	restoredAt: string | null;
	restoredBy: number | null;
	recoverable: boolean;
};
type ReceiptRow = Omit<Receipt, "recoverable"> & { requestHash: string; recoverable: number };
type Index = { name: string; column: string; sequence: number; indexType: string; nonUnique: number };

function reject(reason: string): never {
	throw new TenantDatabaseError("TENANT_OPERATIONAL_LOG_" + reason);
}

function dateNumber(value: unknown): number {
	if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value < "1000-01-01") return NaN;
	const time = Date.parse(value + "T00:00:00Z");
	return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value ? time : NaN;
}

function isoDate(time: number): string {
	return new Date(time).toISOString().slice(0, 10);
}

function parsePeriod(from: unknown, to: unknown): Period {
	const first = dateNumber(from), last = dateNumber(to);
	if (!Number.isFinite(first) || !Number.isFinite(last) || first > last || last - first >= 31 * day)
		return reject("INVALID");
	return { from: String(from), to: String(to) };
}

function identifier(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 2147483647;
}

export function parseOperationalLogCommand(value: unknown): Command {
	if (!value || typeof value !== "object" || Array.isArray(value)) return reject("INVALID");
	const body = value as Record<string, unknown>;
	if (body["operation"] !== operationalLogOperation || !identifier(body["actorId"])) return reject("INVALID");
	const actor = { actorId: body["actorId"] };
	const action = body["action"];
	const extra: Record<string, string[]> = {
		access: [], history: ["before"], preview: ["from", "to"],
		confirm: ["from", "to", "operationId", "version", "ip"], receipt: ["operationId"], restore: ["operationId"],
	};
	if (typeof action !== "string" || !Object.hasOwn(extra, action) ||
		Object.keys(body).some(key => !["operation", "action", "actorId", ...extra[action]!].includes(key)))
		return reject("INVALID");
	if (action === "access") return { ...actor, action };
	if (action === "history") {
		const before = body["before"];
		if (before !== undefined && !identifier(before)) return reject("INVALID");
		return { ...actor, action, ...(before === undefined ? {} : { before }) };
	}
	if (action === "preview") return { ...actor, action, ...parsePeriod(body["from"], body["to"]) };
	const operationId = body["operationId"];
	if (typeof operationId !== "string" || !uuidPattern.test(operationId)) return reject("INVALID");
	if (action === "receipt" || action === "restore") return { ...actor, action, operationId };
	const version = body["version"], ip = body["ip"];
	if (typeof version !== "string" || !/^[a-f0-9]{64}$/.test(version) || typeof ip !== "string" || !isIP(ip))
		return reject("INVALID");
	return { ...actor, action: "confirm", operationId, version, ip, ...parsePeriod(body["from"], body["to"]) };
}

function clock(now: Date, timeZone: string) {
	try {
		const parts = new Intl.DateTimeFormat("en-CA", {
			timeZone, year: "numeric", month: "2-digit", day: "2-digit",
			hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
		}).formatToParts(now);
		const civil = Object.fromEntries(parts.map(part => [part.type, part.value]));
		const today = `${civil["year"]}-${civil["month"]}-${civil["day"]}`;
		return {
			oldestProtected: isoDate(dateNumber(today) - (operationalDays - 1) * day),
			civilNow: `${today} ${civil["hour"]}:${civil["minute"]}:${civil["second"]}`,
		};
	} catch {
		return reject("NOT_CONFIGURED");
	}
}

async function activeAdmin(tx: TenantTransaction, actorId: number, write: boolean) {
	const [actor] = await tx.execute<{ active: string; role: string; login: string }[]>(
		"SELECT ATIVO AS active, NIVEL AS role, LOGIN AS login FROM operadores WHERE CODIGO=?" + (write ? " FOR UPDATE" : ""), [actorId],
	);
	if (actor?.active !== "SIM" || actor.role !== "ADMIN") return reject("FORBIDDEN");
	return actor;
}

export async function checkOperationalLogTableRelationships(tx: Pick<TenantTransaction, "execute">) {
	const writtenTables = operationalLogTables.slice(1);
	const marks = writtenTables.map(() => "?").join(",");
	const triggers = await tx.execute<unknown[]>(
		`SELECT 1 FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE IN (${marks}) LIMIT 1`,
		writtenTables,
	);
	if (triggers.length) return reject("SCHEMA");
	const references = await tx.execute<{ local: number; tableName: string; columnName: string; target: string; targetColumn: string }[]>(
		`SELECT (TABLE_SCHEMA=DATABASE()) AS local, TABLE_NAME AS tableName, COLUMN_NAME AS columnName,
		 REFERENCED_TABLE_NAME AS target, REFERENCED_COLUMN_NAME AS targetColumn
		 FROM information_schema.KEY_COLUMN_USAGE
		 WHERE REFERENCED_TABLE_SCHEMA=DATABASE() AND REFERENCED_TABLE_NAME IN (${marks})`,
		writtenTables,
	);
	if (references.some(row =>
		Number(row.local) !== 1 || row.tableName !== "_logdetalhe" || row.columnName !== "CODIGOLOG" ||
		row.target !== "_log" || row.targetColumn !== "CODIGO")) return reject("SCHEMA");
}

async function writeLayout(tx: TenantTransaction) {
	await checkOperationalLogTableRelationships(tx);
	const [ipColumn] = await tx.execute<{ width: number }[]>(
		"SELECT CHARACTER_MAXIMUM_LENGTH AS width FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='_logmovimento' AND COLUMN_NAME='IP'",
	);
	if (!ipColumn || Number(ipColumn.width) < 45) return reject("SCHEMA");
}

async function indices(tx: TenantTransaction) {
	const rows = await tx.execute<(Index & { tableName: string })[]>(
		"SELECT TABLE_NAME AS tableName, INDEX_NAME AS name, COLUMN_NAME AS `column`, SEQ_IN_INDEX AS sequence, " +
		"INDEX_TYPE AS indexType, NON_UNIQUE AS nonUnique FROM information_schema.STATISTICS " +
		"WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('_log','_logdetalhe') ORDER BY INDEX_NAME, SEQ_IN_INDEX",
	);
	const dated = rows.some(row => row.tableName === "_log" && row.name === dateIndex &&
		row.column === "DATA_HORA" && Number(row.sequence) === 1 && row.indexType === "BTREE");
	const details = rows.find(row => row.tableName === "_logdetalhe" && row.column === "CODIGOLOG" &&
		Number(row.sequence) === 1 && row.indexType === "BTREE");
	const primary = ["_log", "_logdetalhe"].every(table => {
		const entries = rows.filter(row => row.tableName === table && row.name === "PRIMARY");
		return entries.length === 1 && entries[0]?.column === "CODIGO";
	});
	if (!dated || !details || !primary || !/^[A-Za-z0-9_$]+$/.test(details.name)) return reject("SCHEMA");
	return details.name;
}

function checkedAffected(result: WriteResult, expected: number) {
	if (result.affectedRows !== expected) return reject("CHANGED");
}

async function snapshot(tx: TenantTransaction, period: Period, locked: boolean): Promise<Archive> {
	const detailIndex = await indices(tx);
	const lock = locked ? " FOR UPDATE" : "";
	const events = await tx.execute<EventRow[]>(
		"SELECT CODIGO AS id, HEX(TABELA) AS tableHex, HEX(OPERACAO) AS operationHex, CAST(DATA_HORA AS CHAR) AS at, " +
		"OPERADOR AS operator, CODIGO_PK AS recordId FROM _log FORCE INDEX (" + dateIndex + ") " +
		"WHERE DATA_HORA>=? AND DATA_HORA<? ORDER BY DATA_HORA,CODIGO LIMIT " + (eventLimit + 1) + lock,
		[period.from, isoDate(dateNumber(period.to) + day)],
	);
	if (events.length > eventLimit) return reject("LIMIT");
	if (events.length === 0) return { events, details: [] };
	const ids = events.map(event => event.id);
	const inList = ids.map(() => "?").join(",");
	const selection = " FROM _logdetalhe FORCE INDEX (`" + detailIndex + "`) WHERE CODIGOLOG IN (" + inList + ")" +
		" ORDER BY CODIGOLOG,CODIGO LIMIT " + (detailLimit + 1) + lock;
	const sizes = await tx.execute<{ bytes: number }[]>(
		"SELECT OCTET_LENGTH(CAMPO)+COALESCE(OCTET_LENGTH(OLD_VALOR),0)+COALESCE(OCTET_LENGTH(NEW_VALOR),0) AS bytes" + selection,
		ids,
	);
	if (sizes.length > detailLimit || sizes.reduce((total, row) => total + Number(row.bytes) * 2 + 100, 0) > byteLimit)
		return reject("LIMIT");
	const details = await tx.execute<DetailRow[]>(
		"SELECT CODIGO AS id, CODIGOLOG AS eventId, HEX(CAMPO) AS fieldHex, HEX(OLD_VALOR) AS oldHex, HEX(NEW_VALOR) AS newHex" + selection,
		ids,
	);
	if (details.length !== sizes.length) return reject("CHANGED");
	return { events, details };
}

function archiveBody(value: Archive) {
	const body = Buffer.from(JSON.stringify(value), "utf8");
	if (body.length > byteLimit) return reject("LIMIT");
	return body;
}

function versionFor(key: Buffer, tenant: string, command: Actor & Period, id: string, body: Buffer) {
	return createHmac("sha256", key)
		.update(JSON.stringify([operationalLogOperation, tenant, command.actorId, command.from, command.to, id]))
		.update(body).digest("hex");
}

function seal(key: Buffer, tenant: string, id: string, body: Buffer) {
	const iv = randomBytes(12);
	const cipher = createCipheriv("aes-256-gcm", key, iv);
	cipher.setAAD(Buffer.from(JSON.stringify([tenant, id])));
	const encrypted = Buffer.concat([cipher.update(body), cipher.final()]);
	return Buffer.concat([Buffer.from([1]), iv, cipher.getAuthTag(), encrypted]);
}

function open(key: Buffer, tenant: string, id: string, value: Buffer): Archive {
	try {
		if (value[0] !== 1 || value.length < 30 || value.length > byteLimit + 29) return reject("ARCHIVE");
		const cipher = createDecipheriv("aes-256-gcm", key, value.subarray(1, 13));
		cipher.setAAD(Buffer.from(JSON.stringify([tenant, id])));
		cipher.setAuthTag(value.subarray(13, 29));
		const body = Buffer.concat([cipher.update(value.subarray(29)), cipher.final()]);
		return JSON.parse(body.toString("utf8")) as Archive;
	} catch {
		return reject("ARCHIVE");
	}
}

function receiptData(row: ReceiptRow): Receipt {
	const { requestHash: _requestHash, recoverable, ...receipt } = row;
	return { ...receipt, recoverable: Number(recoverable) === 1 };
}

async function receipt(tx: TenantTransaction, id: string, lock: boolean) {
	const [row] = await tx.execute<ReceiptRow[]>(
		"SELECT a.operation_id AS id, a.actor_id AS actor, a.request_hash AS requestHash, " +
		"CAST(m.INICIO AS CHAR) AS `from`, CAST(m.FIM AS CHAR) AS `to`, m.QUANTIDADE AS quantity, " +
		"DATE_FORMAT(a.archived_at_utc,'%Y-%m-%dT%H:%i:%sZ') AS archivedAt," + expiryFormat + " AS expiresAt," +
		restoreFormat + " AS restoredAt,a.restored_by AS restoredBy," +
		"(a.archive_payload IS NOT NULL AND a.expires_at_utc>UTC_TIMESTAMP() AND a.restored_at_utc IS NULL) AS recoverable " +
		"FROM " + archiveTable + " a JOIN _logmovimento m ON m.CODIGO=a.movement_id WHERE a.operation_id=?" +
		(lock ? " FOR UPDATE" : ""), [id],
	);
	return row;
}

async function history(tx: TenantTransaction, before?: number) {
	const rows = await tx.execute<unknown[]>(
		"SELECT m.CODIGO AS id, m.OPERADOR AS actor, o.LOGIN AS login, CAST(m.DATA_HORA AS CHAR) AS at, " +
		"CAST(m.INICIO AS CHAR) AS `from`, CAST(m.FIM AS CHAR) AS `to`, m.IP AS ip, m.QUANTIDADE AS quantity, " +
		"a.operation_id AS operationId," + expiryFormat + " AS expiresAt," + restoreFormat + " AS restoredAt, " +
		"(a.archive_payload IS NOT NULL AND a.expires_at_utc>UTC_TIMESTAMP() AND a.restored_at_utc IS NULL) AS recoverable " +
		"FROM _logmovimento m LEFT JOIN operadores o ON o.CODIGO=m.OPERADOR LEFT JOIN " + archiveTable +
		" a ON a.movement_id=m.CODIGO" + (before === undefined ? "" : " WHERE m.CODIGO<?") +
		" ORDER BY m.CODIGO DESC LIMIT 26", before === undefined ? [] : [before],
	);
	const items = rows.slice(0, 25) as { id: number }[];
	return { data: items, next: rows.length > 25 ? items[24]?.id : null };
}

function fingerprint(command: Extract<Command, { action: "confirm" }>) {
	return createHash("sha256").update(JSON.stringify([command.from, command.to, command.version])).digest("hex");
}

async function archive(tx: TenantTransaction, command: Extract<Command, { action: "confirm" }>, civilNow: string, key: Buffer) {
	const existing = await receipt(tx, command.operationId, true);
	const requestHash = fingerprint(command);
	if (existing) {
		if (existing.actor !== command.actorId || existing.requestHash !== requestHash) return reject("CHANGED");
		return receiptData(existing);
	}
	const selected = await snapshot(tx, command, true);
	const body = archiveBody(selected);
	const version = versionFor(key, tx.tenant, command, command.operationId, body);
	if (!selected.events.length || !timingSafeEqual(Buffer.from(version, "hex"), Buffer.from(command.version, "hex")))
		return reject("CHANGED");
	const movement = await tx.execute<WriteResult>(
		"INSERT INTO _logmovimento (OPERADOR,DATA_HORA,INICIO,FIM,IP,QUANTIDADE) VALUES (?,?,?,?,?,?)",
		[command.actorId, civilNow, command.from, command.to, command.ip, selected.events.length],
	);
	if (movement.affectedRows !== 1 || !identifier(movement.insertId)) return reject("CHANGED");
	const encrypted = seal(key, tx.tenant, command.operationId, body);
	checkedAffected(await tx.execute<WriteResult>(
		"INSERT INTO " + archiveTable + " (operation_id,actor_id,request_hash,movement_id,archived_at_utc,expires_at_utc,archive_payload) " +
		"VALUES (?,?,?,?,UTC_TIMESTAMP(),DATE_ADD(UTC_TIMESTAMP(), INTERVAL 12 MONTH),?)",
		[command.operationId, command.actorId, requestHash, movement.insertId, encrypted],
	), 1);
	const ids = selected.events.map(event => event.id);
	const marks = ids.map(() => "?").join(",");
	checkedAffected(await tx.execute<WriteResult>("DELETE FROM _logdetalhe WHERE CODIGOLOG IN (" + marks + ")", ids), selected.details.length);
	checkedAffected(await tx.execute<WriteResult>("DELETE FROM _log WHERE CODIGO IN (" + marks + ")", ids), selected.events.length);
	const result = await receipt(tx, command.operationId, false);
	if (!result) return reject("CHANGED");
	return receiptData(result);
}

async function restore(tx: TenantTransaction, command: Actor & { operationId: string }, key: Buffer) {
	const item = await receipt(tx, command.operationId, true);
	if (!item) return reject("NOT_FOUND");
	if (item.restoredAt) return receiptData(item);
	if (!item.recoverable) return reject("EXPIRED");
	const [stored] = await tx.execute<{ payload: Buffer }[]>(
		"SELECT archive_payload AS payload FROM " + archiveTable + " WHERE operation_id=?", [command.operationId],
	);
	if (!stored || !Buffer.isBuffer(stored.payload)) return reject("ARCHIVE");
	const { events, details } = open(key, tx.tenant, command.operationId, stored.payload);
	if (events.length !== item.quantity) return reject("ARCHIVE");
	const eventIds = events.map(event => event.id), detailIds = details.map(detail => detail.id);
	for (const [table, ids] of [["_log", eventIds], ["_logdetalhe", detailIds]] as const) {
		if (ids.length && (await tx.execute<unknown[]>(
			"SELECT CODIGO FROM " + table + " WHERE CODIGO IN (" + ids.map(() => "?").join(",") + ") LIMIT 1 FOR UPDATE", ids,
		)).length) return reject("RESTORE_CONFLICT");
	}
	for (let offset = 0; offset < events.length; offset += 100) {
		const rows = events.slice(offset, offset + 100);
		checkedAffected(await tx.execute<WriteResult>(
			"INSERT INTO _log (CODIGO,TABELA,OPERACAO,DATA_HORA,OPERADOR,CODIGO_PK) VALUES " +
			rows.map(() => "(?,UNHEX(?),UNHEX(?),?,?,?)").join(","),
			rows.flatMap(row => [row.id, row.tableHex, row.operationHex, row.at, row.operator, row.recordId]),
		), rows.length);
	}
	for (let offset = 0; offset < details.length; offset += 100) {
		const rows = details.slice(offset, offset + 100);
		checkedAffected(await tx.execute<WriteResult>(
			"INSERT INTO _logdetalhe (CODIGO,CODIGOLOG,CAMPO,OLD_VALOR,NEW_VALOR) VALUES " +
			rows.map(() => "(?,?,UNHEX(?),UNHEX(?),UNHEX(?))").join(","),
			rows.flatMap(row => [row.id, row.eventId, row.fieldHex, row.oldHex, row.newHex]),
		), rows.length);
	}
	checkedAffected(await tx.execute<WriteResult>(
		"UPDATE " + archiveTable + " SET restored_at_utc=UTC_TIMESTAMP(),restored_by=? WHERE operation_id=? AND restored_at_utc IS NULL",
		[command.actorId, command.operationId],
	), 1);
	const result = await receipt(tx, command.operationId, false);
	if (!result) return reject("CHANGED");
	return receiptData(result);
}

export async function runOperationalLogCommand(
	tx: TenantTransaction, command: Command, access: OperationalLogGrant | null, key: Buffer | null, now: Date,
) {
	const write = command.action === "confirm" || command.action === "restore";
	const actor = await activeAdmin(tx, command.actorId, write);
	const allow = access !== null && access.operatorLogin === actor.login && key !== null;
	if (command.action === "access") return {
		available: true, canArchive: allow, canRestore: allow,
		oldestProtected: allow ? clock(now, access.timeZone).oldestProtected : null,
	};
	if (command.action === "history") return history(tx, command.before);
	if (!access || access.operatorLogin !== actor.login || !key) return reject("FORBIDDEN");
	if (command.action === "receipt") {
		const item = await receipt(tx, command.operationId, false);
		if (!item) return reject("NOT_FOUND");
		return receiptData(item);
	}
	if (command.action === "restore") {
		await writeLayout(tx);
		return restore(tx, command, key);
	}
	const dates = clock(now, access.timeZone);
	if (command.to >= dates.oldestProtected) return reject("PROTECTED");
	await writeLayout(tx);
	if (command.action === "confirm") return archive(tx, command, dates.civilNow, key);
	const selected = await snapshot(tx, command, false);
	const operationId = randomUUID();
	return { operationId, count: selected.events.length, version: versionFor(key, tx.tenant, command, operationId, archiveBody(selected)) };
}

export async function purgeExpiredOperationalLogPayloads(tx: TenantTransaction) {
	const triggers = await tx.execute<unknown[]>(
		"SELECT 1 FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE=? LIMIT 1", [archiveTable],
	);
	if (triggers.length) return reject("SCHEMA");
	const result = await tx.execute<WriteResult>(
		"UPDATE " + archiveTable + " SET archive_payload=NULL WHERE expires_at_utc<=UTC_TIMESTAMP() AND archive_payload IS NOT NULL " +
		"ORDER BY expires_at_utc LIMIT 100",
	);
	return result.affectedRows;
}
