import type { TenantTransaction } from "../tenant-database/transaction";
import { guardRepurchase, type RepurchaseConfirmation } from "../tenant-database/repurchase";
import { requireHolidaySchedulingAllowed } from "../tenant-database/schedule-holiday";
import { requireScheduleWindow } from "../tenant-database/schedule-window";
import { FinishV2Error, successorDate } from "../telephony-finish-v2/contract";
import { successorOwner, validateSchedule } from "../telephony-finish-v2/finish";
import { fail } from "./contract";
import { delphiCandidatePhones, type DelphiQueueCandidate } from "./delphi-queue";
import { queueAttemptPhone, queueRedialOrder, queueSuccessorPhones, type QueueReservation } from "./queue-reservation-store";

type Row = Record<string, any>;
const enabled = (value: unknown) => ["SIM", "S", "1"].includes(String(value));
const terminalStates = ["ended", "failed", "rejected", "cancelled", "transferred"];

export const legacyFinishHistorySql =
	"INSERT INTO historico_cli (CAMPANHA,ATIVO_RECEP,OPERADOR,DATAHORA_INICIO,DATAHORA_FIM,RESULTADO,TELEFONE,OBSERVACAO,CLIENTE,CC_CODIGO) VALUES (?,'ATIVO',?,?,?,?,?,?,?,?)";
export const legacyFinishReceiptSql =
	"INSERT INTO telephony_schedule_finishes (operation_id,request_hash,schedule_id,actor_id,created_at) VALUES (?,?,?,?,UTC_TIMESTAMP())";
const snapshotNumbers = ["CLIENTE", "CAMPANHA", "OPERADOR", "RESULTADO", "OPERADOR_LIGACAO", "AGENDA", "ORDEM"];
const snapshotText = ["CONCLUIDO", "TELEFONE_LIGADO", "FONE1", "FONE2", "FONE3"];
const snapshotDates = ["DT_AGENDAMENTO", "DT_RESULTADO", "DATA_HORA_LIG", "DATA_HORA_FIM"];
export const reservedLegacyFinishUpdate =
	"UPDATE campanhas_clientes SET RESULTADO=?,DT_RESULTADO=?,CONCLUIDO=?,OPERADOR_LIGACAO=?,DATA_HORA_LIG=?,DATA_HORA_FIM=?,TELEFONE_LIGADO=?,AGENDA=? WHERE CODIGO=? AND "
	+ [
		...snapshotNumbers.map(column => `\`${column}\` <=> ?`),
		...snapshotText.map(column => `CAST(CONVERT(\`${column}\` USING utf8mb4) AS BINARY) <=> CAST(CONVERT(? USING utf8mb4) AS BINARY)`),
		...snapshotDates.map(column => `CAST(\`${column}\` AS CHAR) <=> ?`),
		"EXISTS (SELECT 1 FROM resultados r WHERE r.CODIGO=? AND r.COD_ACAO <=> ? AND r.PROPOSTA <=> ? AND r.CANCELAPROPOSTA <=> ? AND r.PESQUISA_SATISFACAO <=> ?)",
		"EXISTS (SELECT 1 FROM operadores op WHERE op.CODIGO=? AND op.ATIVO='SIM')",
		"NOT EXISTS (SELECT 1 FROM telephony_schedule_finishes receipt WHERE receipt.operation_id=?)",
	].join(" AND ");

export type ReservedLegacyFinish = {
	id: string;
	actorId: number;
	nextAt?: string;
	redialPhone?: string;
	delegateId?: number;
};

export async function reservedFinishClock(tx: TenantTransaction, claim: QueueReservation) {
	if (claim.call_id && !claim.legacy_state) {
		const [call] = await tx.execute<Row[]>(
			"SELECT state FROM telephony_calls WHERE id=? AND operator_id=? AND schedule_id=? FOR UPDATE",
			[claim.call_id, claim.operator_id, claim.schedule_id],
		);
		if (!call || !terminalStates.includes(String(call["state"]))) return fail("CALL_ACTIVE");
	}
	const [clock] = await tx.execute<{ finished: string; call_started: string | null; history_started: string | null }[]>(
		`SELECT CAST(@inpulse_crm_transfer_at AS CHAR) AS finished,
		   CAST(cc.DATA_HORA_LIG AS CHAR) AS call_started,CAST(h.DATAHORA_INICIO AS CHAR) AS history_started
		 FROM campanhas_clientes cc JOIN historico_cli h ON h.CODIGO=? AND h.CC_CODIGO=cc.CODIGO
		 WHERE cc.CODIGO=?`, [claim.history_id, claim.schedule_id],
	);
	if (!clock?.finished) return fail("RESERVATION_CHANGED");
	const started = [clock.call_started, clock.history_started, clock.finished]
		.find(value => typeof value === "string" && value >= "1000-01-01" && value <= clock.finished);
	if (!started) return fail("RESERVATION_CHANGED");
	return { started: String(started), finished: String(clock.finished) };
}

export async function createReservedLegacySuccessor(
	tx: TenantTransaction, input: ReservedLegacyFinish, original: Row, resultId: number, crmNow: string,
	operationId: string, repurchase?: RepurchaseConfirmation,
) {
	const [result] = await tx.execute<Row[]>(
		"SELECT * FROM resultados WHERE CODIGO=? FOR UPDATE", [resultId],
	);
	if (!result) return fail("RESERVATION_CHANGED");
	const action = result["COD_ACAO"] == null ? 10 : Number(result["COD_ACAO"]);
	let next: string | null;
	try {
		next = successorDate(action, input.nextAt, crmNow);
	} catch (error) {
		if (error instanceof FinishV2Error) return fail(error.status === 409 ? "RESERVATION_CHANGED" : "INVALID_REQUEST");
		throw error;
	}
	const redial = action === 1;
	const delegate = action === 8;
	if (Boolean(input.delegateId) !== delegate || (input.redialPhone && !redial)) return fail("INVALID_REQUEST");
	if (!next) return null;
	const [customer] = await tx.execute<Row[]>("SELECT * FROM clientes WHERE CODIGO=? FOR UPDATE", [original["CLIENTE"]]);
	const parameters = await tx.execute<Row[]>("SELECT * FROM parametros ORDER BY CODIGO LIMIT 2 FOR UPDATE");
	const params = parameters[0];
	if (!customer || !params || parameters.length !== 1) return fail("RESERVATION_CHANGED");
	if (input.nextAt) await requireHolidaySchedulingAllowed(tx, next);
	const redialNumber = input.redialPhone ?? queueAttemptPhone(original);
	if (redial && (!redialNumber || (input.redialPhone &&
		!delphiCandidatePhones(original as DelphiQueueCandidate).some(phone => phone.number === redialNumber))))
		return fail("INVALID_REQUEST");
	let owner: { id: number; loyal: boolean };
	if (redial) owner = { id: input.actorId, loyal: true };
	else if (input.delegateId) {
		const [target] = await tx.execute<Row[]>("SELECT ATIVO,NIVEL FROM operadores WHERE CODIGO=? FOR UPDATE", [input.delegateId]);
		if (!target || target["ATIVO"] !== "SIM" || input.delegateId === input.actorId ||
			!["ATIVO", "AMBOS", "ADMIN"].includes(String(target["NIVEL"])) ||
			(target["NIVEL"] === "ADMIN" && !enabled(params["AGENDAMENTO_SUPERVISOR"])))
			return fail("RESERVATION_CHANGED");
		owner = { id: input.delegateId, loyal: true };
	} else {
		owner = await successorOwner(tx, customer, original, result, params, input.actorId);
	}
	if (owner.id > 0 && owner.id !== input.actorId && !delegate) {
		const [target] = await tx.execute<Row[]>("SELECT ATIVO FROM operadores WHERE CODIGO=? FOR UPDATE", [owner.id]);
		if (target?.["ATIVO"] !== "SIM") return fail("RESERVATION_CHANGED");
	}
	if (input.nextAt) await requireScheduleWindow(tx, {
		customerId: Number(original["CLIENTE"]), operatorId: owner.id, scheduledAt: next,
	});
	try {
		await validateSchedule(tx, params, customer, result, next, crmNow, owner.id, action);
	} catch (error) {
		if (error instanceof FinishV2Error) return fail("INVALID_REQUEST");
		throw error;
	}
	const priority = enabled(result["PRIORIDADE"]);
	const phones = redial ? [redialNumber, "", ""] :
		await queueSuccessorPhones(tx, Number(original["CLIENTE"]), queueAttemptPhone(original));
	const order = redial
		? await queueRedialOrder(tx, enabled(params["EXIGIR_FASE_CONTATO"]) && enabled(params["EXIBIR_FASE_CONTATO"])) : 0;
	const agenda = delegate ? -240 : priority ? -200 : redial ? -100 : 0;
	const loyalty = owner.loyal ? "S" : null;
	const decision = await guardRepurchase(tx, {
		source: "PHONE", actorId: input.actorId, operatorId: owner.id, scheduleId: Number(original["CODIGO"]),
		customerId: Number(original["CLIENTE"]), campaignId: Number(original["CAMPANHA"]), scheduledAt: next,
		operationId, ...(repurchase ? { repurchase } : {}),
		payload: {
			automatic: !input.nextAt,
			FONE1: phones[0], FONE2: phones[1], FONE3: phones[2], ORDEM: order, AGENDA: agenda, FIDELIZA: loyalty,
			DESC_FONE1: null, DESC_FONE2: null, DESC_FONE3: null,
		},
	});
	if (decision.pending) {
		if (!decision.requestId) return fail("RESERVATION_CHANGED");
		return { repurchaseRequestId: decision.requestId };
	}
	const successor = await tx.execute<{ affectedRows: number; insertId: number }>(
		`INSERT INTO campanhas_clientes
		 (CLIENTE,CAMPANHA,DT_AGENDAMENTO,CONCLUIDO,FONE1,FONE2,FONE3,DESC_FONE1,DESC_FONE2,DESC_FONE3,
		  ORDEM,OPERADOR,OPERADOR_LIGACAO,AGENDA,FIDELIZA,DATA_HORA_LIG,DATA_HORA_FIM,DT_RESULTADO)
		 VALUES (?,?,?,'NAO',?,?,?,?,?,?,?,?,0,?,?,NULL,NULL,NULL)`,
		[original["CLIENTE"], original["CAMPANHA"], next,
			...phones, null, null, null, order,
			owner.id, agenda, loyalty],
	);
	if (successor.affectedRows !== 1 || successor.insertId < 1) return fail("RESERVATION_CHANGED");
	return successor.insertId;
}
