import { TenantDatabaseError } from "./error";
import { guardRepurchase, parseRepurchase, type RepurchaseConfirmation } from "./repurchase";
import type { TenantTransaction } from "./transaction";
import { requireHolidaySchedulingAllowed } from "./schedule-holiday";
import { requireScheduleWindow } from "./schedule-window";

export const scheduleCreateOperation = "crm.schedule.create";
export const scheduleCreateTables = ["clientes", "operadores", "campanhas", "campanhas_clientes"];

interface ScheduleCreate {
	repurchase?: RepurchaseConfirmation;
	actorId: number;
	customerId: number;
	operatorId: number;
	campaignId: number;
	scheduledAt: string;
}

function fail(code: string): never {
	throw new TenantDatabaseError(`TENANT_SCHEDULE_CREATE_${code}`);
}

function isId(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2147483647;
}

export function parseScheduleCreate(value: unknown): ScheduleCreate {
	if (!value || typeof value !== "object" || Array.isArray(value)) return fail("INVALID");
	const { operation, actorId, customerId, operatorId, campaignId, scheduledAt, repurchase, ...extra } = value as Record<string, unknown>;
	if (operation !== scheduleCreateOperation || Object.keys(extra).length ||
		!isId(actorId) || !isId(customerId) || !isId(operatorId) || !isId(campaignId) ||
		typeof scheduledAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(scheduledAt) ||
		scheduledAt < "1000-01-01T00:00:00") return fail("INVALID");
	const date = new Date(`${scheduledAt}Z`);
	if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== scheduledAt)
		return fail("INVALID");
	const confirmation = parseRepurchase(repurchase);
	return { actorId, customerId, operatorId, campaignId, scheduledAt, ...(confirmation ? { repurchase: confirmation } : {}) };
}

type Row = Record<string, unknown>;

function phone(value: unknown, area: unknown): string {
	const number = String(value ?? "").trim();
	const prefix = String(area ?? "").trim();
	if (/^[0-9]{10,12}$/.test(number)) return number;
	return /^[0-9]{8,9}$/.test(number) && /^[1-9][0-9]$/.test(prefix) ? prefix + number : "";
}

export async function createSchedule(tx: TenantTransaction, input: ScheduleCreate) {
	const nunes = tx.tenant === "nunes";
	const sectorColumn = nunes ? ",SETOR" : "";
	const operators = await tx.execute<Row[]>(
		`SELECT CODIGO,ATIVO,NIVEL${sectorColumn} FROM operadores WHERE CODIGO IN (?,?) ORDER BY CODIGO FOR UPDATE`,
		[input.actorId, input.operatorId],
	);
	const actor = operators.find(row => Number(row["CODIGO"]) === input.actorId);
	const sector = Number(actor?.["SETOR"]);
	if (actor?.["ATIVO"] !== "SIM" || actor["NIVEL"] !== "ADMIN" ||
		(nunes && (!Number.isInteger(sector) || sector < 1))) return fail("FORBIDDEN");
	const sectorRestricted = nunes && sector !== 3;
	const operator = operators.find(row => Number(row["CODIGO"]) === input.operatorId);
	if (operator?.["ATIVO"] !== "SIM" || (sectorRestricted && Number(operator["SETOR"]) !== sector))
		return fail("OPERATOR");

	// Serialize creates for the same customer and perform the pending check with a current read.
	const [customer] = await tx.execute<Row[]>(
		`SELECT ATIVO,AREA1,AREA2,AREA3,FONE1,FONE2,FONE3,DESC_FONE1,DESC_FONE2,DESC_FONE3${sectorColumn}
		 FROM clientes WHERE CODIGO=? FOR UPDATE`, [input.customerId],
	);
	if (!customer || (sectorRestricted && Number(customer["SETOR"]) !== sector)) return fail("FORBIDDEN");
	if (customer["ATIVO"] !== "SIM") return fail("INACTIVE");
	const pending = await tx.execute<Row[]>(
		"SELECT CODIGO FROM campanhas_clientes WHERE CLIENTE=? AND CONCLUIDO='NAO' LIMIT 1 FOR UPDATE",
		[input.customerId],
	);
	if (pending.length) return fail("PENDING");
	const campaign = await tx.execute<Row[]>(
		"SELECT CODIGO FROM campanhas WHERE CODIGO=? LOCK IN SHARE MODE", [input.campaignId],
	);
	if (!campaign.length) return fail("CAMPAIGN");
	await requireHolidaySchedulingAllowed(tx, input.scheduledAt);
	await requireScheduleWindow(tx, input);
	await guardRepurchase(tx, { ...input, source: "CREATE" });

	return insertManualSchedule(tx, input, customer);
}

export function crmSchedulePhones(customer: Row) {
	return [1, 2, 3].map(slot => phone(customer[`FONE${slot}`], customer[`AREA${slot}`]));
}

const manualScheduleInsert = `INSERT INTO campanhas_clientes
	 (CLIENTE,CAMPANHA,OPERADOR,DT_AGENDAMENTO,CONCLUIDO,AGENDA,ORDEM,OPERADOR_LIGACAO,MANUAL,
	  FONE1,FONE2,FONE3,DESC_FONE1,DESC_FONE2,DESC_FONE3,DATA_HORA_LIG,DATA_HORA_FIM,DT_RESULTADO) VALUES `;
const manualScheduleRow = "(?,?,?,?,'NAO',0,0,0,'S',?,?,?,?,?,?,NULL,NULL,NULL)";
type ManualSchedule = Omit<ScheduleCreate, "actorId">;

function manualScheduleValues(input: ManualSchedule, customer: Row) {
	const phones = crmSchedulePhones(customer);
	const descriptions = phones.map((number, index) => number ? customer[`DESC_FONE${index + 1}`] ?? null : null);
	return [input.customerId, input.campaignId, input.operatorId, input.scheduledAt.replace("T", " "), ...phones, ...descriptions];
}

export async function insertManualSchedule(
	tx: TenantTransaction, input: ManualSchedule, customer: Row,
) {
	const created = await tx.execute<{ affectedRows: number; insertId: number }>(
		manualScheduleInsert + manualScheduleRow, manualScheduleValues(input, customer),
	);
	if (created.affectedRows !== 1 || !isId(created.insertId)) return fail("WRITE");
	return { scheduleId: created.insertId };
}

/** The batch writer has already locked these customers and verified they have no pending schedules. */
export async function insertManualScheduleBatch(tx: TenantTransaction, entries: { input: ManualSchedule; customer: Row }[]) {
	const created = await tx.execute<{ affectedRows: number }>(
		manualScheduleInsert + entries.map(() => manualScheduleRow).join(","),
		entries.flatMap(({ input, customer }) => manualScheduleValues(input, customer)),
	);
	if (created.affectedRows !== entries.length) return fail("WRITE");
	const ids = entries.map(({ input }) => input.customerId);
	// Read the actual keys so the receipt doesn't depend on the server's auto-increment step.
	const rows = await tx.execute<{ customerId: number; scheduleId: number }[]>(
		`SELECT CLIENTE AS customerId,CODIGO AS scheduleId FROM campanhas_clientes
		 WHERE CLIENTE IN (${ids.map(() => "?").join(",")}) AND CONCLUIDO='NAO'
		 ORDER BY CLIENTE LIMIT ${ids.length + 1} FOR UPDATE`, ids,
	);
	if (rows.length !== ids.length || rows.some((row, index) => row.customerId !== ids[index] || !isId(row.scheduleId)))
		return fail("WRITE");
	return rows;
}
