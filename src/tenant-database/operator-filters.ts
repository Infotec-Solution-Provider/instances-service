import { createHash } from "node:crypto";
import { TenantDatabaseError } from "./error";
import type { TenantTransaction } from "./transaction";

export const operatorFiltersOperation = "crm.user.operationalFilters";
export const operatorFiltersTables = ["operadores"] as const;

const axes = {
	ddd: { table: "ddd_operadores", column: "DDD" },
	states: { table: "estados_operadores", column: "ESTADO" },
} as const;
const states = new Set("AC AL AP AM BA CE DF ES GO MA MT MS MG PA PB PR PE PI RJ RN RS RO RR SC SP SE TO".split(" "));
const maxStored = 500;
type Axis = keyof typeof axes;
type FilterValue = string | number;
type Filters = { ddd: number[]; states: string[] };
type Snapshot = Filters & { available: Record<Axis, boolean> };
type Command = { actorId: number; operatorId: number; changes?: Partial<Filters>; version?: string };
type Shape = { name: string; column: string; type: string; width: number | null };

function fail(reason: string): never {
	throw new TenantDatabaseError("TENANT_OPERATOR_FILTERS_" + reason);
}

function positiveId(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2147483647;
}

function validDdd(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 10 && value <= 99;
}

function validState(value: unknown): value is string {
	return typeof value === "string" && states.has(value);
}

export function parseOperatorFiltersCommand(input: unknown): Command {
	if (!input || Array.isArray(input) || typeof input !== "object") return fail("INVALID");
	const { operation, actorId, operatorId, changes, version, ...extra } = input as Record<string, unknown>;
	if (operation !== operatorFiltersOperation || Object.keys(extra).length || !positiveId(actorId) || !positiveId(operatorId)) return fail("INVALID");
	if (changes === undefined && version === undefined) return { actorId, operatorId };
	if (!changes || Array.isArray(changes) || typeof changes !== "object" || typeof version !== "string" ||
		!/^[a-f0-9]{64}$/.test(version)) return fail("INVALID");
	const { ddd, states: ufs, ...other } = changes as Record<string, unknown>;
	if (Object.keys(other).length || (ddd === undefined && ufs === undefined) ||
		(ddd !== undefined && (!Array.isArray(ddd) || ddd.length > 90 || !ddd.every(validDdd) || new Set(ddd).size !== ddd.length)) ||
		(ufs !== undefined && (!Array.isArray(ufs) || ufs.length > states.size || !ufs.every(validState) || new Set(ufs).size !== ufs.length)))
		return fail("INVALID");
	return { actorId, operatorId, version, changes: { ...(ddd ? { ddd } : {}), ...(ufs ? { states: ufs } : {}) } };
}

function filterVersion(tenant: string, operatorId: number, snapshot: Snapshot) {
	return createHash("sha256").update(JSON.stringify([tenant, operatorId, snapshot])).digest("hex");
}

function capability(shape: Shape[], axis: Axis, operatorId: number) {
	const { table, column } = axes[axis];
	const owner = shape.find(row => row.name === table && row.column === "OPERADOR");
	const field = shape.find(row => row.name === table && row.column === column);
	if (!owner || !field || (axis === "ddd" ? field.type !== "int" : !["char", "varchar"].includes(field.type) || Number(field.width) < 2)) return null;
	if (owner.type === "int") return operatorId;
	if (["char", "varchar"].includes(owner.type) && String(operatorId).length <= Number(owner.width)) return String(operatorId);
	return null;
}

async function readValues(tx: TenantTransaction, axis: Axis, owner: string | number) {
	const { table, column } = axes[axis];
	const rows = await tx.execute<{ value: FilterValue }[]>(
		`SELECT ${column} AS value FROM ${table} WHERE OPERADOR=? AND ${column} IS NOT NULL${axis === "states" ? " AND ESTADO<>''" : ""} LIMIT ${maxStored + 1} FOR UPDATE`,
		[owner],
	);
	if (rows.length > maxStored) return fail("UNAVAILABLE");
	return rows.map(row => row.value);
}

async function writeValues(tx: TenantTransaction, axis: Axis, owner: string | number, before: FilterValue[], after: FilterValue[]) {
	const { table, column } = axes[axis];
	const removed = before.filter(value => !after.includes(value));
	const added = after.filter(value => !before.includes(value));
	if (removed.length) await tx.execute(
		`DELETE FROM ${table} WHERE OPERADOR=? AND ${column} IN (${removed.map(() => "?").join(",")})`,
		[owner, ...removed],
	);
	if (added.length) await tx.execute(
		`INSERT INTO ${table} (${column}, OPERADOR) VALUES ${added.map(() => "(?,?)").join(",")}`,
		added.flatMap(value => [value, owner]),
	);
}

export async function runOperatorFilters(tx: TenantTransaction, command: Command) {
	const { actorId, operatorId, changes, version } = command;
	const operators = await tx.execute<{ CODIGO: number; NIVEL: string; ATIVO: string }[]>(
		"SELECT CODIGO,NIVEL,ATIVO FROM operadores WHERE CODIGO IN (?,?) ORDER BY CODIGO FOR UPDATE", [actorId, operatorId],
	);
	const actor = operators.find(row => row.CODIGO === actorId);
	if (actor?.NIVEL !== "ADMIN" || actor.ATIVO !== "SIM") return fail("FORBIDDEN");
	if (!operators.some(row => row.CODIGO === operatorId)) return fail("NOT_FOUND");
	const shape = await tx.execute<Shape[]>(
		`SELECT c.TABLE_NAME AS name, UPPER(c.COLUMN_NAME) AS \`column\`, c.DATA_TYPE AS type, c.CHARACTER_MAXIMUM_LENGTH AS width
		FROM information_schema.COLUMNS c JOIN information_schema.TABLES t USING (TABLE_SCHEMA, TABLE_NAME)
		WHERE c.TABLE_SCHEMA=DATABASE() AND c.TABLE_NAME IN ('ddd_operadores','estados_operadores') AND t.ENGINE='InnoDB'`,
	);
	const dddOwner = capability(shape, "ddd", operatorId);
	const stateOwner = capability(shape, "states", operatorId);
	const ddd = dddOwner === null ? [] : await readValues(tx, "ddd", dddOwner);
	const ufs = stateOwner === null ? [] : await readValues(tx, "states", stateOwner);
	// A different legacy encoding cannot be represented faithfully by this editor.
	const available = { ddd: dddOwner !== null && ddd.every(validDdd), states: stateOwner !== null && ufs.every(validState) };
	const snapshot: Snapshot = { available, ddd: [...new Set(ddd.filter(validDdd))].sort((a, b) => a - b), states: [...new Set(ufs.filter(validState))].sort() };
	const beforeVersion = filterVersion(tx.tenant, operatorId, snapshot);
	if (!changes) return { ...snapshot, version: beforeVersion };
	if (version !== beforeVersion) return fail("CHANGED");
	if ((changes.ddd && !available.ddd) || (changes.states && !available.states)) return fail("UNAVAILABLE");
	const tables = [...(changes.ddd ? [axes.ddd.table] : []), ...(changes.states ? [axes.states.table] : [])];
	// The SELECTs above hold metadata locks. Confirm the engine again under those locks.
	const transactional = await tx.execute<{ name: string }[]>(
		`SELECT TABLE_NAME AS name FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND ENGINE='InnoDB'
		AND TABLE_NAME IN (${tables.map(() => "?").join(",")})`, tables,
	);
	if (transactional.length !== tables.length) return fail("UNAVAILABLE");
	const unreviewed = await tx.execute<unknown[]>(
		`SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE()
		AND EVENT_OBJECT_TABLE IN (${tables.map(() => "?").join(",")}) LIMIT 1`, tables,
	);
	if (unreviewed.length) return fail("UNAVAILABLE");
	if (changes.ddd && dddOwner !== null) {
		await writeValues(tx, "ddd", dddOwner, snapshot.ddd, changes.ddd);
		snapshot.ddd = [...changes.ddd].sort((a, b) => a - b);
	}
	if (changes.states && stateOwner !== null) {
		await writeValues(tx, "states", stateOwner, snapshot.states, changes.states);
		snapshot.states = [...changes.states].sort();
	}
	return { ...snapshot, version: filterVersion(tx.tenant, operatorId, snapshot) };
}
