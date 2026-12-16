import type { TenantTransaction } from "../tenant-database/transaction";
import { TenantDatabaseError } from "../tenant-database/error";
import { fail } from "./contract";

export const reservationTable = "telephony_queue_reservations";
const operationTable = "telephony_queue_operations";

export type QueueBranch = "q7" | "q-1" | "q0" | "q1" | "q2" | "redial" | "agenda";
type RecordRow = Record<string, any>;

export interface QueueReservation {
	schedule_id: number;
	operator_id: number;
	reservation_id: string;
	call_id: string | null;
	history_id: number;
	created_history: number;
	original_owner: number | null;
	original_concluded: "NAO" | "SIM";
	original_operator_call: number | null;
	original_result: number | null;
	branch: QueueBranch;
	legacy_state: string | null;
	legacy_error: string | null;
}

export function queueStorage(tenant: string) {
	const sharedHomolog = process.env["ADMIN_ENVIRONMENT"] === "homolog" && tenant === "infotec";
	const prefix = sharedHomolog ? "homolog_p03_" : "";
	return {
		sharedHomolog,
		reservations: prefix + reservationTable,
		operations: prefix + operationTable,
	};
}

export function queueDestination(tenant: string) {
	// A local copy retains the original table names. Pin the expected database
	// independently of the catalog so a stale mapping cannot open a remote CRM.
	const localTenants = process.env["CRM_LOCAL_QUEUE_TENANTS"]?.split(",");
	if (localTenants !== undefined) {
		const url = process.env["INSTANCES_DATABASE_URL"] ?? "";
		const catalog = URL.canParse(url) ? new URL(url) : null;
		if (
			process.env["NODE_ENV"] !== "development" ||
			process.env["ADMIN_ENVIRONMENT"] !== "homolog" ||
			process.env["CRM_LOCAL_SERVICE"] !== "instances-service" ||
			process.env["LISTEN_PORT"] !== "8000" ||
			catalog?.protocol !== "mysql:" || catalog.host !== "127.0.0.1:3307" ||
			catalog.pathname !== "/homolog_local_instances" ||
			localTenants.some(name => !/^[a-z0-9][a-z0-9_-]{0,57}$/.test(name)) ||
			!localTenants.includes(tenant)
		) throw new TenantDatabaseError("TENANT_DESTINATION_INVALID");
		return { host: "127.0.0.1", port: 3306, database: `local_${tenant}` };
	}
	return queueStorage(tenant).sharedHomolog
		? { host: "127.0.0.1", port: 3306, database: "crm-sgr-infotec-prod" }
		: undefined;
}

export function ensureQueueCallFinished(claim: QueueReservation) {
	if (claim.legacy_state === "dialing" || claim.legacy_state === "answered")
		return fail("CALL_ACTIVE");
}

export function queueAttemptPhone(row: RecordRow) {
	return [row["TELEFONE_LIGADO"], row["FONE1"], row["FONE2"], row["FONE3"]]
		.map(value => String(value ?? "").replace(/\D/g, ""))
		.find(value => /^\d{10,12}$/.test(value)) ?? "";
}

export async function queueSuccessorPhones(tx: TenantTransaction, clientId: number, phone: string) {
	const current = await tx.execute<{ FONE: string | null }[]>(
		"SELECT FONE FROM fones_campanha_cli WHERE CLIENTE=? ORDER BY CODIGO LIMIT 3 FOR UPDATE",
		[clientId],
	);
	// Delphi GetFones reads the current phone table and clears all descriptions.
	return [phone || current[0]?.FONE || "", current[1]?.FONE || "", current[2]?.FONE || ""];
}

export async function queueRedialOrder(tx: TenantTransaction, forceFirst: boolean) {
	if (forceFirst) return 0;
	const [row] = await tx.execute<{ ORDEM: number | null }[]>(
		"SELECT ORDEM FROM campanhas_clientes ORDER BY ORDEM LIMIT 1",
	);
	return Math.max(-2147483648, Number(row?.ORDEM ?? 0) - 1);
}

export async function closeQueueHistory(
	tx: TenantTransaction,
	claim: QueueReservation,
	clientId: number,
	started: string,
	finished: string,
	resultId: number,
	phone: string,
	observation: string,
) {
	const result = await tx.execute<{ affectedRows: number }>(
		`UPDATE historico_cli SET DATAHORA_INICIO=?,DATAHORA_FIM=?,RESULTADO=?,TELEFONE=?,OBSERVACAO=?
		  WHERE CODIGO=? AND CLIENTE=? AND CC_CODIGO=? AND COALESCE(RESULTADO,0)=0`,
		[started, finished, resultId, phone, observation, claim.history_id, clientId, claim.schedule_id],
	);
	if (result.affectedRows !== 1) return fail("RESERVATION_CHANGED");
	return Number(claim.history_id);
}

async function tableEngines(tx: TenantTransaction, names: string[]) {
	return tx.execute<{ TABLE_NAME: string; ENGINE: string }[]>(
		`SELECT TABLE_NAME,ENGINE FROM information_schema.TABLES
		 WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (${names.map(() => "?").join(",")})`,
		names,
	);
}

export async function reservationStorageAvailable(tx: TenantTransaction) {
	const storage = queueStorage(tx.tenant);
	return (await tableEngines(tx, [storage.reservations])).some(row => row.ENGINE === "InnoDB");
}

export async function requireQueueStorage(
	tx: TenantTransaction,
	{ write = false, operations = false }: { write?: boolean; operations?: boolean } = {},
) {
	const storage = queueStorage(tx.tenant);
	const names = operations ? [storage.reservations, storage.operations] : [storage.reservations];
	const valid = async () => (await tableEngines(tx, names))
		.filter(row => row.ENGINE === "InnoDB").length === names.length;
	if (!await valid()) return fail("QUEUE_UNAVAILABLE");
	await tx.execute(`SELECT 1 FROM ${storage.reservations} LIMIT 0`);
	if (operations) await tx.execute(`SELECT 1 FROM ${storage.operations} LIMIT 0`);
	if (!await valid()) return fail("QUEUE_UNAVAILABLE");
	if (write) {
		const triggers = await tx.execute<unknown[]>(
			`SELECT TRIGGER_NAME FROM information_schema.TRIGGERS
			 WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE IN (${names.map(() => "?").join(",")}) LIMIT 1`,
			names,
		);
		if (triggers.length) return fail("UNREVIEWED_TRIGGERS");
	}
	return storage;
}

export async function lockQueueActor(tx: TenantTransaction, actorId: number, lock = true) {
	const [actor] = await tx.execute<RecordRow[]>(
		`SELECT CODIGO,LOGIN,NOME,ATIVO,NIVEL FROM operadores WHERE CODIGO=?${lock ? " FOR UPDATE" : ""}`,
		[actorId],
	);
	if (!actor || actor["ATIVO"] !== "SIM" || !["ATIVO", "AMBOS", "ADMIN"].includes(String(actor["NIVEL"])))
		return fail("FORBIDDEN");
	return actor;
}

export async function reservationRuntimeEnabled(tx: TenantTransaction) {
	if (!(await tableEngines(tx, ["telephony_runtime_policy"])).length) return false;
	const [policy] = await tx.execute<{ enabled: number }[]>(
		"SELECT enabled FROM telephony_runtime_policy WHERE id=1 LOCK IN SHARE MODE",
	);
	return Number(policy?.enabled) === 1;
}

export async function readQueueReservation(
	tx: TenantTransaction,
	actorId: number,
	scheduleId?: number,
	reservationId?: string,
	lock = false,
): Promise<QueueReservation | null> {
	const { reservations } = queueStorage(tx.tenant);
	const params: Array<number | string> = [actorId];
	if (scheduleId !== undefined) params.push(scheduleId);
	if (reservationId !== undefined) params.push(reservationId);
	const [row] = await tx.execute<QueueReservation[]>(
		`SELECT * FROM ${reservations} WHERE operator_id=?${scheduleId === undefined ? "" : " AND schedule_id=?"}`
		+ (reservationId === undefined ? "" : " AND reservation_id=?") + (lock ? " FOR UPDATE" : ""),
		params,
	);
	return row ?? null;
}

export function lockQueueReservation(
	tx: TenantTransaction, actorId: number, scheduleId?: number, reservationId?: string,
) {
	return readQueueReservation(tx, actorId, scheduleId, reservationId, true);
}

const nullableNumber = (value: unknown) => value == null ? null : Number(value);

export function reservedScheduleMatches(claim: QueueReservation, row: RecordRow | undefined) {
	return !!row && Number(row["CODIGO"]) === Number(claim.schedule_id)
		&& row["CONCLUIDO"] === "SIM" && Number(row["OPERADOR_LIGACAO"]) === Number(claim.operator_id)
		&& nullableNumber(row["OPERADOR"]) === nullableNumber(claim.original_owner)
		&& nullableNumber(row["RESULTADO"]) === nullableNumber(claim.original_result);
}

export async function lockQueueSchedule(tx: TenantTransaction, scheduleId: number, includeInactive = false) {
	const [hint] = await tx.execute<{ CLIENTE: number }[]>(
		"SELECT CLIENTE FROM campanhas_clientes WHERE CODIGO=?", [scheduleId],
	);
	if (!hint) return null;
	const [customer] = await tx.execute<RecordRow[]>(
		"SELECT CODIGO,ATIVO FROM clientes WHERE CODIGO=? FOR UPDATE", [hint.CLIENTE],
	);
	const [schedule] = await tx.execute<RecordRow[]>(
		"SELECT * FROM campanhas_clientes WHERE CODIGO=? FOR UPDATE", [scheduleId],
	);
	return schedule && (includeInactive || customer?.["ATIVO"] === "SIM") && Number(schedule["CLIENTE"]) === Number(hint.CLIENTE)
		? schedule : null;
}

export async function lockReservedSchedule(tx: TenantTransaction, claim: QueueReservation) {
	const row = await lockQueueSchedule(tx, Number(claim.schedule_id));
	if (!row || !reservedScheduleMatches(claim, row)) return fail("RESERVATION_CHANGED");
	return row;
}

export async function deleteQueueReservation(tx: TenantTransaction, claim: QueueReservation) {
	const { reservations } = queueStorage(tx.tenant);
	const result = await tx.execute<{ affectedRows: number }>(
		`DELETE FROM ${reservations} WHERE schedule_id=? AND operator_id=? AND reservation_id=?`,
		[claim.schedule_id, claim.operator_id, claim.reservation_id],
	);
	if (result.affectedRows !== 1) return fail("RESERVATION_CHANGED");
}
