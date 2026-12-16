import { createHash, randomUUID } from "node:crypto";
import { TenantDatabaseError } from "../tenant-database/error";
import type { TenantDatabase } from "../tenant-database/tenant-database";
import type { TenantTransaction } from "../tenant-database/transaction";
import { fail, integer, uuid, type RuntimeCommand } from "./contract";
import {
	DelphiQueueSelectionError, acquireDelphiQueueCandidate, acquirePersonalSchedule, loadDelphiQueueSchedule, selectDelphiQueueCandidate,
} from "./delphi-queue";
import { executeQueueStatement, type QueueSqlStatement } from "./queue-sql-trace";
import { executeReservedLegacyCall } from "./reserved-legacy-call";
import {
	deleteQueueReservation, ensureQueueCallFinished, lockQueueActor, lockQueueReservation, lockQueueSchedule,
	lockReservedSchedule, queueDestination, queueStorage, readQueueReservation, requireQueueStorage,
	reservationRuntimeEnabled, reservedScheduleMatches, type QueueReservation,
} from "./queue-reservation-store";

type Row = Record<string, any>;
type OperatorLock = (tx: TenantTransaction, actorId: number) => Promise<Row>;
export const queueActions = [
	"preview", "currentReservation", "reserve", "release", "legacyStart", "legacyStatus", "legacyEnd",
] as const;

const candidateTables = ["operadores", "clientes", "campanhas_clientes", "campanhas", "parametros"];
const claimTables = [...candidateTables, "historico_cli"];
const empty = (templates: QueueSqlStatement[] = []) => ({ schedule: null, templates });

function blocked(templates: QueueSqlStatement[], blockedCode: string) {
	return { ...empty(templates), blockedCode };
}

class QueueTimeRestricted extends TenantDatabaseError {
	constructor(readonly templates: QueueSqlStatement[]) {
		super("TENANT_TELEPHONY_QUEUE_TIME_RESTRICTED");
	}
}

function orderBlocked(error: unknown) {
	if (!(error instanceof DelphiQueueSelectionError) ||
		!["TENANT_TELEPHONY_QUEUE_ORDER_MISSING", "TENANT_TELEPHONY_QUEUE_ORDER_INVALID"].includes(error.code))
		throw error;
	return blocked(error.statements, error.code);
}

function only(input: Record<string, unknown>, names: string[]) {
	if (Object.keys(input).some(name => !names.includes(name))) return fail("INVALID_REQUEST");
}

async function findCurrent(
	tx: TenantTransaction, actorId: number, claim: QueueReservation | null,
	templates: QueueSqlStatement[] = [],
) {
	if (!claim) return empty(templates);
	const result = await loadDelphiQueueSchedule(tx, actorId, claim.schedule_id);
	templates.push(...result.statements);
	if (!result.row || !reservedScheduleMatches(claim, result.row)) return empty(templates);
	return {
		schedule: result.row,
		reservationId: claim.reservation_id,
		branch: claim.branch,
		resumed: true,
		templates,
	};
}

async function withDesktopGate<T>(tx: TenantTransaction, action: () => Promise<T>): Promise<T> {
	const [table] = await tx.execute<{ ENGINE: string }[]>(
		"SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='bloqueia_operador'",
	);
	if (table) {
		if (table.ENGINE !== "InnoDB") return fail("QUEUE_UNAVAILABLE");
		const rows = await tx.execute<{ BLOQUEADO: number }[]>(
			"SELECT BLOQUEADO FROM bloqueia_operador ORDER BY BLOQUEADO LIMIT 2 FOR UPDATE",
		);
		if (rows.length) {
			if (rows.length !== 1 || Number(rows[0]?.BLOQUEADO) !== 0) return fail("QUEUE_BUSY");
			return action();
		}
	}
	// With no desktop gate row, serialize Web acquisitions without locking parameters
	// ahead of the customer. Finalization locks the customer before reading parameters.
	const { operations } = queueStorage(tx.tenant);
	const gate = "p03-queue-reservation-gate";
	const inserted = await tx.execute<{ affectedRows: number }>(
		`INSERT INTO ${operations} (operation_id,actor_id,request_hash,result_json,created_at)
		 VALUES (?,0,'','{}',UTC_TIMESTAMP())`, [gate],
	);
	if (inserted.affectedRows !== 1) return fail("QUEUE_BUSY");
	const value = await action();
	const removed = await tx.execute<{ affectedRows: number }>(
		`DELETE FROM ${operations} WHERE operation_id=? AND actor_id=0`, [gate],
	);
	if (removed.affectedRows !== 1) return fail("QUEUE_BUSY");
	return value;
}

export async function requireFinishReceipt(tx: TenantTransaction, actorId: number, operationId: string, id: number) {
	const tables = await tx.execute<{ TABLE_NAME: string }[]>(
		"SELECT TABLE_NAME FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('telephony_finish_operations','telephony_schedule_finishes')",
	);
	for (const name of ["telephony_finish_operations", "telephony_schedule_finishes"]) {
		if (!tables.some(table => table.TABLE_NAME === name)) continue;
		const rows = await tx.execute<unknown[]>(
			`SELECT 1 FROM ${name} WHERE operation_id=? AND actor_id=? AND schedule_id=? LIMIT 1`,
			[operationId, actorId, id],
		);
		if (rows.length) return;
	}
	return fail("SCHEDULE_UNAVAILABLE");
}

function safeText(value: unknown, limit: number, fallback: string) {
	const text = String(value ?? "").trim();
	return text && [...text].length <= limit ? text : fallback;
}

async function openAttempt(
	tx: TenantTransaction, actor: Row, schedule: Row, branch: QueueReservation["branch"], templates: QueueSqlStatement[],
) {
	if (branch === "q7") {
		const read = `SELECT CODIGO FROM historico_cli WHERE CC_CODIGO=? AND CLIENTE=?
		 AND ATIVO_RECEP='ATIVO' AND COALESCE(RESULTADO,0)=0
		 AND OPERADOR IN (?,?) ORDER BY CODIGO DESC LIMIT 1 FOR UPDATE`;
		const [existing] = await executeQueueStatement<{ CODIGO: number }[]>(
			tx, templates, "details", read, [schedule["CODIGO"], schedule["CLIENTE"], actor["LOGIN"], actor["NOME"]],
		);
		if (existing) return { historyId: existing.CODIGO, created: 0 };
	}
	const sql = `INSERT INTO historico_cli
	 (CAMPANHA,ATIVO_RECEP,OPERADOR,DATAHORA_INICIO,DATAHORA_FIM,RESULTADO,TELEFONE,OBSERVACAO,CLIENTE,CC_CODIGO)
	 VALUES (?,'ATIVO',?,COALESCE(?,@inpulse_crm_transfer_at),NULL,0,NULL,'',?,?)`;
	const result = await executeQueueStatement<{ insertId: number; affectedRows: number }>(tx, templates, "details", sql, [
		safeText(schedule["CAMPANHA_NOME"], 30, String(schedule["CAMPANHA"])),
		safeText(actor["LOGIN"] || actor["NOME"], 35, String(actor["CODIGO"])),
		branch === "q7" && schedule["DATA_HORA_LIG"] && !String(schedule["DATA_HORA_LIG"]).startsWith("0000")
			? schedule["DATA_HORA_LIG"] : null,
		schedule["CLIENTE"], schedule["CODIGO"],
	]);
	if (result.affectedRows !== 1) return fail("RESERVATION_CHANGED");
	return { historyId: integer(result.insertId)!, created: 1 };
}

async function legacyMutationReview(tx: TenantTransaction) {
	const triggers = await tx.execute<unknown[]>(
		"SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() "
		+ "AND EVENT_OBJECT_TABLE IN ('campanhas_clientes','historico_cli') LIMIT 1",
	);
	if (triggers.length) return fail("UNREVIEWED_TRIGGERS");
}

async function markInterruptedAttempts(tx: TenantTransaction, candidate: Row, templates: QueueSqlStatement[]) {
	const pending = "SELECT CODIGO FROM campanhas_clientes WHERE CLIENTE=? AND CODIGO<>? AND CONCLUIDO='NAO' LIMIT 1";
	const args = [candidate["CLIENTE"], candidate["CODIGO"]];
	if (!(await executeQueueStatement<unknown[]>(tx, templates, "details", pending, args)).length) return;
	const sql = `UPDATE campanhas_clientes AS older
	 LEFT JOIN ${queueStorage(tx.tenant).reservations} AS active_claim ON active_claim.schedule_id=older.CODIGO
	 SET older.DT_RESULTADO=DATE(older.DATA_HORA_LIG),older.RESULTADO=-10
	 WHERE older.CLIENTE=? AND older.CODIGO<>? AND older.CONCLUIDO='SIM' AND older.RESULTADO=0
	   AND older.DATA_HORA_LIG>='1000-01-01' AND older.DATA_HORA_FIM>=older.DATA_HORA_LIG
	   AND older.DATA_HORA_FIM<=@inpulse_crm_transfer_at AND active_claim.schedule_id IS NULL`;
	await executeQueueStatement(tx, templates, "details", sql, args);
}

async function clearStaleClaim(tx: TenantTransaction, claim: QueueReservation, templates: QueueSqlStatement[]) {
	ensureQueueCallFinished(claim);
	const row = await lockQueueSchedule(tx, claim.schedule_id, true);
	if (claim.created_history && !claim.call_id && claim.branch !== "q7") {
		const sql = "DELETE FROM historico_cli WHERE CODIGO=? AND CC_CODIGO=? AND RESULTADO=0 AND DATAHORA_FIM IS NULL";
		await executeQueueStatement(tx, templates, "details", sql, [claim.history_id, claim.schedule_id]);
	} else {
		const sql = `UPDATE historico_cli SET DATAHORA_FIM=COALESCE(DATAHORA_FIM,?),RESULTADO=?
		 WHERE CODIGO=? AND CC_CODIGO=? AND COALESCE(RESULTADO,0)=0`;
		const end = row?.["DATA_HORA_FIM"];
		const result = Number(row?.["RESULTADO"]);
		await executeQueueStatement(tx, templates, "details", sql, [typeof end === "string" && end >= "1000-01-01" ? end : null,
			result || -10, claim.history_id, claim.schedule_id]);
	}
	await deleteQueueReservation(tx, claim);
}

function operationSignature(kind: string, input: number | string | null) {
	return createHash("sha256").update(JSON.stringify([kind, input])).digest("hex");
}

async function readOperation(tx: TenantTransaction, id: string, actorId: number, hash: string) {
	const { operations } = queueStorage(tx.tenant);
	const [row] = await tx.execute<Row[]>(
		`SELECT actor_id,request_hash,result_json FROM ${operations} WHERE operation_id=? FOR UPDATE`, [id],
	);
	if (!row) return undefined;
	if (Number(row["actor_id"]) !== actorId || row["request_hash"] !== hash) return fail("OPERATION_REUSED");
	return JSON.parse(row["result_json"]) as { reservationId?: string | null; released?: boolean };
}

async function writeOperation(tx: TenantTransaction, id: string, actorId: number, hash: string, result: unknown) {
	const { operations } = queueStorage(tx.tenant);
	await tx.execute(`INSERT INTO ${operations}
	  (operation_id,actor_id,request_hash,result_json,created_at) VALUES (?,?,?,?,UTC_TIMESTAMP())`,
		[id, actorId, hash, JSON.stringify(result)],
	);
}

async function reserve(
	tx: TenantTransaction, actorId: number, actor: Row, input: Record<string, unknown>, state: Row | null,
) {
	only(input, ["operationId", "finishedId", "scheduleId"]);
	const operationId = uuid(input["operationId"]);
	const finishedId = integer(input["finishedId"], true);
	const scheduleId = integer(input["scheduleId"], true);
	if (finishedId && scheduleId) return fail("INVALID_REQUEST");
	const hash = scheduleId ? operationSignature("reserve-personal", scheduleId) : operationSignature("reserve", finishedId);
	const receipt = await readOperation(tx, operationId, actorId, hash);
	const current = await lockQueueReservation(tx, actorId);
	if (receipt) {
		// A retry cannot take a new row after the original claim was finished or released.
		return current?.reservation_id === receipt.reservationId ? findCurrent(tx, actorId, current) : empty();
	}
	if (finishedId) await requireFinishReceipt(tx, actorId, operationId, finishedId);
	if (state?.["active_call_id"]) return fail("CALL_ACTIVE");
	const templates: QueueSqlStatement[] = [];
	if (current) {
		if (state && !["available", "pending"].includes(String(state["state"]))) return fail("PAUSED");
		const view = await findCurrent(tx, actorId, current, templates);
		if (view.schedule) {
			if (scheduleId && Number(view.schedule.CODIGO) !== scheduleId) return fail("RESERVATION_CHANGED");
			await writeOperation(tx, operationId, actorId, hash, { reservationId: current.reservation_id });
			return view;
		}
		ensureQueueCallFinished(current);
	}
	if (state && state["state"] !== "available") return fail("PAUSED");
	return withDesktopGate(tx, async () => {
		const excludedIds: number[] = current ? [current.schedule_id] : [];
		let candidate;
		try {
			candidate = scheduleId
				? await acquirePersonalSchedule(tx, actorId, scheduleId, templates)
				: await acquireDelphiQueueCandidate(tx, actorId, templates, { ...(finishedId ? { finishedId } : {}), excludedIds });
		} catch (error) {
			return orderBlocked(error);
		}
		if (candidate?.blockedStates.length) throw new QueueTimeRestricted(templates);
		if (current) await clearStaleClaim(tx, current, templates);
		if (!candidate) {
			await writeOperation(tx, operationId, actorId, hash, { reservationId: null });
			return empty(templates);
		}
		const { branch, row } = candidate;
		const id = integer(Number(row.CODIGO))!;
		const reservationId = finishedId ? operationId : randomUUID();
		const { historyId, created } = await openAttempt(tx, actor, row, branch, templates);
		const insert = `INSERT INTO ${queueStorage(tx.tenant).reservations}
		 (schedule_id,operator_id,reservation_id,history_id,created_history,original_owner,original_concluded,
		  original_operator_call,original_result,branch,reserved_at)
		 VALUES (?,?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP())`;
		await executeQueueStatement(tx, templates, "details", insert, [id, actorId, reservationId, historyId, created, row.OPERADOR,
			candidate.originalConcluded, candidate.originalOperatorCall, row.RESULTADO, branch]);
		if (!scheduleId) await markInterruptedAttempts(tx, row, templates);
		await writeOperation(tx, operationId, actorId, hash, { reservationId });
		return { schedule: row, reservationId, branch, resumed: branch === "q7", templates };
	});
}

async function release(tx: TenantTransaction, actorId: number, input: Record<string, unknown>, state: Row | null) {
	only(input, ["operationId", "reservationId"]);
	const operationId = uuid(input["operationId"]), reservationId = uuid(input["reservationId"]);
	const hash = operationSignature("release", reservationId);
	const receipt = await readOperation(tx, operationId, actorId, hash);
	if (receipt) return receipt;
	const claim = await lockQueueReservation(tx, actorId, undefined, reservationId);
	if (!claim) return fail("RESERVATION_CHANGED");
	if (state?.["active_call_id"]) return fail("CALL_ACTIVE");
	await releaseUnstartedQueueReservation(tx, claim);
	const receiptBody = { released: true };
	await writeOperation(tx, operationId, actorId, hash, receiptBody);
	return receiptBody;
}

export async function releaseUnstartedQueueReservation(tx: TenantTransaction, claim: QueueReservation) {
	if (claim.call_id || claim.legacy_state) return fail("CALL_ACTIVE");
	const schedule = await lockReservedSchedule(tx, claim);
	if (claim.branch !== "q7") {
		const result = await tx.execute<{ affectedRows: number }>(
			`UPDATE campanhas_clientes SET CONCLUIDO=?,OPERADOR_LIGACAO=?
			 WHERE CODIGO=? AND CONCLUIDO='SIM' AND OPERADOR_LIGACAO=? AND OPERADOR <=> ? AND RESULTADO <=> ?`,
			[claim.original_concluded, claim.original_operator_call, schedule["CODIGO"],
				claim.operator_id, claim.original_owner, claim.original_result],
		);
		if (result.affectedRows !== 1) return fail("RESERVATION_CHANGED");
	}
	if (Number(claim.created_history) === 1) {
		const removed = await tx.execute<{ affectedRows: number }>(
			"DELETE FROM historico_cli WHERE CODIGO=? AND CC_CODIGO=? AND RESULTADO=0 AND DATAHORA_FIM IS NULL",
			[claim.history_id, claim.schedule_id],
		);
		if (removed.affectedRows !== 1) return fail("RESERVATION_CHANGED");
	}
	await deleteQueueReservation(tx, claim);
}

export async function runQueueAction(
	database: Pick<TenantDatabase, "transaction">, tenant: string, command: RuntimeCommand, lockOperator: OperatorLock,
) {
	const { input, action, actorId } = command;
	const write = action !== "preview" && action !== "currentReservation" && action !== "legacyStatus";
	const legacy = action === "legacyStart" || action === "legacyEnd" || action === "legacyStatus";
	return database.transaction(tenant, "telephony.queue", write ? claimTables : candidateTables, async tx => {
		await requireQueueStorage(tx, { write, operations: action === "reserve" || action === "release" || action === "legacyStart" || action === "legacyEnd" });
		if (write) await legacyMutationReview(tx);
		if (legacy) {
			if (action === "legacyStart" && input["requireAvailable"] === true) {
				const id = uuid(input["callId"]);
				if (id !== uuid(input["reservationId"])) return fail("INVALID_REQUEST");
				await requireFinishReceipt(tx, actorId, id, integer(input["triggerFinishedId"])!);
			}
			return executeReservedLegacyCall(tx, actorId, action, input);
		}
		const actor = await lockQueueActor(tx, actorId, write);
		const runtime = await reservationRuntimeEnabled(tx);
		const state = runtime
			? write ? await lockOperator(tx, actorId) : (await tx.execute<Row[]>(
				"SELECT state,active_call_id FROM telephony_operator_state WHERE operator_id=?", [actorId],
			))[0] ?? { state: "available" }
			: null;
		if (action === "reserve") return reserve(tx, actorId, actor, input, state);
		if (action === "release") return release(tx, actorId, input, state);
		only(input, action === "preview" ? ["finishedId"] : []);
		const current = await readQueueReservation(tx, actorId);
		if (current || action === "currentReservation") return findCurrent(tx, actorId, current);
		if (state?.["active_call_id"] || (state && state["state"] !== "available")) return empty();
		const finishedId = integer(input["finishedId"], true);
		try {
			const { candidate, statements } = await selectDelphiQueueCandidate(tx, actorId, finishedId ? { finishedId } : {});
			if (candidate?.blockedStates.length) return blocked(statements, "TENANT_TELEPHONY_QUEUE_TIME_RESTRICTED");
			return { schedule: candidate?.row ?? null, templates: statements };
		} catch (error) {
			return orderBlocked(error);
		}
	}, queueDestination(tenant)).catch(error => {
		// A successful UPDATE followed by an active state restriction must roll back first.
		if (error instanceof QueueTimeRestricted) return blocked(error.templates, error.code);
		throw error;
	});
}
