import type { TenantDatabase } from "../tenant-database/tenant-database";
import type { TenantTransaction } from "../tenant-database/transaction";
import { TenantDatabaseError } from "../tenant-database/error";

type Holiday = { CODIGO: number; DATA: string | null; DESCRICAO: string | null };
type HolidayFields = Partial<Omit<Holiday, "CODIGO">>;
type HolidayMigrationDate = string | { date: string; name?: string | null };
type Destination = NonNullable<Parameters<TenantDatabase["transaction"]>[4]>;
const maxRows = 20_000;
const maxCode = 2_147_483_647;
const closureDescription = "Dia de fechamento";

function fail(code = "TENANT_ORDERING_INVALID"): never {
	throw new TenantDatabaseError(code);
}

export function isHolidayDate(value: unknown): value is string {
	if (typeof value !== "string" || !/^[1-9]\d{3}-\d{2}-\d{2}$/.test(value)) return false;
	const date = new Date(value + "T00:00:00.000Z");
	return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function isValidHolidayName(name: string): boolean {
	return name.length > 0 && name.length <= 60 && !/[^\u0020-\u007e\u00a0-\u00ff]/.test(name);
}

function object(input: unknown, allowed: string[]): Record<string, unknown> {
	if (!input || typeof input !== "object" || Array.isArray(input) ||
		Object.keys(input).some(key => !allowed.includes(key))) return fail();
	return input as Record<string, unknown>;
}

function fields(input: unknown, complete: boolean, original = false): HolidayFields {
	const value = object(input, ["DATA", "DESCRICAO"]);
	if (complete ? Object.keys(value).length !== 2 : !Object.keys(value).length) return fail();
	const parsed: HolidayFields = {};
	if (Object.hasOwn(value, "DATA")) {
		const date = value["DATA"];
		if (original && (date === null || (typeof date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(date)))) parsed.DATA = date;
		else if (isHolidayDate(date)) parsed.DATA = date;
		else return fail();
	}
	if (Object.hasOwn(value, "DESCRICAO")) {
		const description = value["DESCRICAO"];
		if (original && description === null) parsed.DESCRICAO = null;
		else {
			if (typeof description !== "string") return fail();
			const text = original ? description : description.trim();
			if (original ? text.length > 60 : !isValidHolidayName(text)) return fail();
			parsed.DESCRICAO = text;
		}
	}
	return parsed;
}

async function readRows(tx: TenantTransaction, locking: boolean): Promise<Holiday[]> {
	const suffix = locking ? " FOR UPDATE" : "";
	const rows = await tx.execute<Holiday[]>(
		"SELECT CODIGO, CAST(DATA AS CHAR) AS DATA, DESCRICAO FROM feriados ORDER BY CODIGO LIMIT " + (maxRows + 1) + suffix,
	);
	if (rows.length > maxRows) return fail("TENANT_ORDERING_TOO_LARGE");
	return rows;
}

function nextCode(lastCode: number | undefined): number {
	const id = Math.max(0, lastCode ?? 0) + 1;
	if (!Number.isInteger(id) || id > maxCode) return fail("TENANT_HOLIDAY_CODE_EXHAUSTED");
	return id;
}

async function insertRows(tx: TenantTransaction, rows: Holiday[]): Promise<void> {
	if (!rows.length) return;
	for (let start = 0; start < rows.length; start += 500) {
		const chunk = rows.slice(start, start + 500);
		await tx.execute("INSERT INTO feriados (CODIGO,DATA,DESCRICAO) VALUES " + chunk.map(() => "(?,?,?)").join(","),
			chunk.flatMap(row => [row.CODIGO, row.DATA, row.DESCRICAO]));
	}
}

async function ensureNoCascade(tx: TenantTransaction): Promise<void> {
	const references = await tx.execute<unknown[]>(
		"SELECT CONSTRAINT_NAME FROM information_schema.REFERENTIAL_CONSTRAINTS " +
		"WHERE UNIQUE_CONSTRAINT_SCHEMA=DATABASE() AND REFERENCED_TABLE_NAME='feriados' AND DELETE_RULE IN ('CASCADE','SET NULL','SET DEFAULT') LIMIT 1",
	);
	if (references.length) fail("TENANT_HOLIDAY_IN_USE");
}

export async function writeHoliday(database: Pick<TenantDatabase, "transaction">, tenant: string, input: unknown) {
	if (process.env["G02_MIGRATING_INSTANCES"]?.split(",").some(value => value.trim() === tenant))
		return fail("TENANT_HOLIDAY_MIGRATING");
	if (!process.env["G02_ENABLED_INSTANCES"]?.split(",").some(value => value.trim() === tenant))
		return fail("TENANT_HOLIDAY_NOT_ENABLED");

	const body = object(input, ["action", "id", "fields", "expected"]);
	const action = body["action"];
	if (action !== "holiday-create" && action !== "holiday-patch" && action !== "holiday-delete") return fail();
	const creating = action === "holiday-create", deleting = action === "holiday-delete";
	const id = body["id"];
	if (creating ? Object.hasOwn(body, "id") || Object.hasOwn(body, "expected") :
		typeof id !== "number" || !Number.isInteger(id) || id < -2_147_483_648 || id > maxCode) return fail();
	if (deleting && Object.hasOwn(body, "fields")) return fail();
	const changes = deleting ? {} : fields(body["fields"], creating);
	const expected = creating ? {} : fields(body["expected"], true, true);

	return database.transaction(tenant, "crm.catalog-ordering.holiday.write", ["feriados"], async tx => {
		// A locking scan covers pending inserts as well as the legacy MAX(CODIGO) allocation.
		const rows = await readRows(tx, true);
		const current = rows.find(row => row.CODIGO === id);
		if (!creating) {
			if (!current) return fail("TENANT_HOLIDAY_NOT_FOUND");
			if (current.DATA !== expected.DATA || current.DESCRICAO !== expected.DESCRICAO)
				return fail("TENANT_ORDERING_CHANGED");
		}
		if (deleting && current) {
			await ensureNoCascade(tx);
			await tx.execute("DELETE FROM feriados WHERE CODIGO=?", [current.CODIGO]);
			return { CODIGO: current.CODIGO };
		}
		if (changes.DATA !== undefined && current?.DATA !== changes.DATA && rows.some(row => row.DATA === changes.DATA))
			return fail("TENANT_HOLIDAY_DATE_OCCUPIED");
		if (creating) {
			if (rows.length >= maxRows) return fail("TENANT_ORDERING_TOO_LARGE");
			const created = { CODIGO: nextCode(rows.at(-1)?.CODIGO), DATA: changes.DATA!, DESCRICAO: changes.DESCRICAO! };
			await insertRows(tx, [created]);
			return created;
		}
		if (!current) return fail("TENANT_HOLIDAY_NOT_FOUND");
		if (changes.DATA !== undefined && changes.DESCRICAO !== undefined)
			await tx.execute("UPDATE feriados SET DATA=?, DESCRICAO=? WHERE CODIGO=?", [changes.DATA, changes.DESCRICAO, current.CODIGO]);
		else if (changes.DATA !== undefined)
			await tx.execute("UPDATE feriados SET DATA=? WHERE CODIGO=?", [changes.DATA, current.CODIGO]);
		else
			await tx.execute("UPDATE feriados SET DESCRICAO=? WHERE CODIGO=?", [changes.DESCRICAO, current.CODIGO]);
		return { ...current, ...changes };
	});
}

/** Import a frozen snapshot after the operator verifies the physical database mapping. */
export async function migrateHolidayDates(
	database: Pick<TenantDatabase, "transaction">, tenant: string, destination: Destination,
	dates: readonly HolidayMigrationDate[], apply: boolean,
) {
	const requested = new Map<string, string | null>();
	for (const entry of dates) {
		const date = typeof entry === "string" ? entry : entry?.date;
		const rawName = typeof entry === "string" ? null : entry?.name;
		if (!isHolidayDate(date) || (rawName != null && typeof rawName !== "string")) return fail();
		const name = rawName?.trim() || null;
		if (name && !isValidHolidayName(name)) return fail("TENANT_HOLIDAY_NAME_UNSUPPORTED");
		// For duplicate dates, keep the first specific name in manifest order.
		if (!requested.get(date)) requested.set(date, name === closureDescription ? null : name);
		if (requested.size > maxRows) return fail("TENANT_ORDERING_TOO_LARGE");
	}
	return database.transaction(tenant, "crm.catalog-ordering.holiday.import", ["feriados"], async tx => {
		const columns = await tx.execute<{ COLUMN_NAME: string; DATA_TYPE: string; CHARACTER_MAXIMUM_LENGTH: number | null; COLUMN_KEY: string; EXTRA: string }[]>(
			"SELECT COLUMN_NAME, DATA_TYPE, CHARACTER_MAXIMUM_LENGTH, COLUMN_KEY, EXTRA FROM information_schema.COLUMNS " +
			"WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='feriados'",
		);
		const code = columns.find(column => column.COLUMN_NAME === "CODIGO");
		const name = columns.find(column => column.COLUMN_NAME === "DESCRICAO");
		const nameLength = Number(name?.CHARACTER_MAXIMUM_LENGTH);
		if (code?.DATA_TYPE !== "int" || code.COLUMN_KEY !== "PRI" || code.EXTRA.includes("auto_increment") ||
			columns.filter(column => column.COLUMN_KEY === "PRI").length !== 1 ||
			name?.DATA_TYPE !== "varchar" || !Number.isInteger(nameLength) || nameLength < closureDescription.length ||
			!columns.some(column => column.COLUMN_NAME === "DATA" && column.DATA_TYPE === "date"))
			return fail("TENANT_ORDERING_SCHEMA_UNAVAILABLE");

		const rows = await readRows(tx, apply);
		const byDate = new Map(rows.map(row => [row.DATA, row.CODIGO]));
		const missing: Holiday[] = [];
		let last = rows.at(-1)?.CODIGO;
		const receipt = [...requested.keys()].sort().map(date => {
			const existing = byDate.get(date);
			if (existing !== undefined) return { date, code: existing, status: "existing" };
			const description = requested.get(date) ?? closureDescription;
			if (description.length > nameLength) return fail("TENANT_ORDERING_SCHEMA_UNAVAILABLE");
			last = nextCode(last);
			missing.push({ CODIGO: last, DATA: date, DESCRICAO: description });
			return { date, code: last, status: apply ? "inserted" : "pending" };
		});
		if (rows.length + missing.length > maxRows) return fail("TENANT_ORDERING_TOO_LARGE");
		let persisted = rows;
		if (apply) {
			await insertRows(tx, missing);
			persisted = await readRows(tx, true);
			const expected = [...rows, ...missing];
			const byCode = new Map(persisted.map(row => [row.CODIGO, row]));
			if (persisted.length !== expected.length || expected.some(row => {
				const confirmed = byCode.get(row.CODIGO);
				return confirmed?.DATA !== row.DATA || confirmed?.DESCRICAO !== row.DESCRICAO;
			})) return fail("TENANT_HOLIDAY_VERIFY_FAILED");
		}
		const calendarNames = new Map<string, string | null>();
		for (const row of persisted) {
			if (!isHolidayDate(row.DATA) || calendarNames.get(row.DATA)) continue;
			const name = row.DESCRICAO?.trim() ?? "";
			calendarNames.set(row.DATA, name !== closureDescription && isValidHolidayName(name) ? name : null);
		}
		return { receipt, calendar: [...calendarNames.keys()].sort(), calendarNames };
	}, destination);
}
