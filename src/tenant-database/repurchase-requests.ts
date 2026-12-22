import type { TenantTransaction } from "./transaction";
import { currentActor, guardRepurchase, originalSchedule, parseReason, parseRepurchase, readPolicy, repurchaseError, validPolicy } from "./repurchase";
import { requireHolidaySchedulingAllowed } from "./schedule-holiday";
import { parseWindowCommand, requireScheduleWindow, whatsappScheduleOperation, writeWhatsappSchedule } from "./schedule-window";
import { reconcileCoverage } from "./coverage-hooks";
import { recordTemporaryScheduleChange } from "./schedule-temporary";
import { coverageBlocked } from "./coverage-hooks";
import { requireOperatorScheduleLimit } from "./operator-schedule-limit";
import { civilTime } from "./schedule-window-rules";

type Row = Record<string, unknown>;
type Tx = TenantTransaction;
type Actor = Awaited<ReturnType<typeof currentActor>>;
export const repurchaseOperation = "crm.repurchase";
export const repurchaseTables = ["clientes", "campanhas_clientes", "operadores", "campanhas", "parametros"];
const statuses = ["ALL", "PENDING", "APPROVED", "REJECTED", "EXPIRED"];
const iso = (value: unknown) => typeof value === "string" ? value.replace(" ", "T") : null;
function positive(value: unknown): number {
	if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 4294967295)
		return repurchaseError("INVALID");
	return value;
}
function scoped(actor: Actor, actorId: number) {
	if (!actor.admin) return { sql: "r.requester_id=?", params: [actorId] };
	return actor.sector === null ? { sql: "1=1", params: [] } : {
		sql: "c.SETOR=? AND a.SETOR=? AND (r.operator_id=0 OR o.SETOR=?)",
		params: [actor.sector, actor.sector, actor.sector],
	};
}
const joins = `FROM crm_repurchase_requests r
 LEFT JOIN clientes c ON c.CODIGO=r.customer_id
 LEFT JOIN operadores a ON a.CODIGO=r.requester_id
 LEFT JOIN operadores o ON o.CODIGO=r.operator_id`;
const pending = "r.status='PENDING' AND r.scheduled_at>@inpulse_crm_transfer_at";
const statusSql = "CASE WHEN r.status='PENDING' AND r.scheduled_at<=@inpulse_crm_transfer_at THEN 'EXPIRED' ELSE r.status END";
async function summary(tx: Tx, actor: Actor, actorId: number) {
	const scope = scoped(actor, actorId);
	const [totals] = await tx.execute<Row[]>(
		`SELECT COUNT(*) AS total,MAX(r.id) AS latest ${joins} WHERE ${pending} AND ${scope.sql}`, scope.params);
	const [latest] = await tx.execute<Row[]>(
		`SELECT r.id,r.status,CAST(r.decided_at AS CHAR) AS decidedAt,c.RAZAO AS customerName
		 FROM crm_repurchase_requests r LEFT JOIN clientes c ON c.CODIGO=r.customer_id
		 WHERE r.requester_id=? AND r.decider_id<>r.requester_id AND r.status IN ('APPROVED','REJECTED')
		 ORDER BY r.decided_at DESC,r.id DESC LIMIT 1`, [actorId]);
	return {
		pendingCount: Number(totals?.["total"] ?? 0), latestPendingId: Number(totals?.["latest"] ?? 0),
		latestDecision: latest ? { ...latest, decidedAt: iso(latest["decidedAt"]), customerName: latest["customerName"] ?? "Cliente" } : null,
	};
}

async function list(tx: Tx, actor: Actor, actorId: number, command: Row) {
	const status = String(command["status"] ?? "PENDING");
	const page = positive(command["page"] ?? 1), limit = positive(command["limit"] ?? 30);
	if (!statuses.includes(status) || limit > 100 || page > 100000) return repurchaseError("INVALID");
	const scope = scoped(actor, actorId);
	const filter = status === "ALL" ? "" : status === "PENDING" ? " AND " + pending : " AND " + statusSql + "=?";
	const where = ` WHERE ${scope.sql}${filter}`;
	const args: unknown[] = [...scope.params];
	if (filter.endsWith("=?")) args.push(status);
	const [count] = await tx.execute<Row[]>(`SELECT COUNT(*) AS total ${joins}${where}`, args);
	const rows = await tx.execute<Row[]>(
		`SELECT r.id,r.source,r.customer_id AS customerId,c.RAZAO AS customerName,
		 r.operator_id AS operatorId,o.NOME AS operatorName,r.requester_id AS requesterId,
		 a.NOME AS requesterName,d.NOME AS deciderName,
		 CAST(r.requested_at AS CHAR) AS requestedAt,CAST(r.scheduled_at AS CHAR) AS scheduledAt,
		 CAST(r.due_date AS CHAR) AS dueDate,CAST(r.last_purchase AS CHAR) AS lastPurchase,r.period_days AS periodDays,
		 r.reason,r.decision_reason AS decisionReason,CAST(r.decided_at AS CHAR) AS decidedAt,${statusSql} AS status
		 ${joins} LEFT JOIN operadores d ON d.CODIGO=r.decider_id${where}
		 ORDER BY ${status === "PENDING" ? "r.scheduled_at ASC," : ""}r.id DESC LIMIT ${limit} OFFSET ${(page-1)*limit}`, args);
	return { total: Number(count?.["total"] ?? 0), items: rows.map(row => ({
		...row, requestedAt: iso(row["requestedAt"]), scheduledAt: iso(row["scheduledAt"]), decidedAt: iso(row["decidedAt"]),
		customerName: row["customerName"] ?? `Cliente #${row["customerId"]}`,
		operatorName: row["operatorName"] ?? (row["operatorId"] === 0 ? "Agenda pública" : `Operador #${row["operatorId"]}`),
		requesterName: row["requesterName"] ?? `Usuário #${row["requesterId"]}`,
	})) };
}

function chatTarget(data: unknown) {
	if (!data || typeof data !== "object" || Array.isArray(data)) return repurchaseError("INVALID");
	const target = parseWindowCommand({ ...data, operation: whatsappScheduleOperation });
	if (!("expectedCompleted" in target)) return repurchaseError("INVALID");
	return target;
}

async function chat(tx: Tx, command: Row, actorId: number, preview: boolean) {
	const target = chatTarget(command["target"]);
	const chatId = positive(command["chatId"]);
	if (actorId !== target.operatorId && !(await currentActor(tx, actorId)).admin) return repurchaseError("FORBIDDEN");
	const original = await originalSchedule(tx, target.scheduleId);
	if (Number(original["CLIENTE"]) !== target.customerId ||
		original["CONCLUIDO"] !== (target.expectedCompleted ? "SIM" : "NAO") ||
		( original["OPERADOR"] === null ? null : Number(original["OPERADOR"]) ) !== target.expectedOperatorId ||
		iso(original["scheduledAt"]) !== target.expectedScheduledAt) return repurchaseError("CONFLICT");
	const automatic = command["automatic"] === true;
	const result = await guardRepurchase(tx, {
		source: "WHATSAPP", operationId: String(chatId), actorId, ...target, campaignId: Number(original["CAMPANHA"]),
		payload: { target, automatic }, repurchase: parseRepurchase(command["repurchase"]), preview,
	});
	if (preview || result.pending) {
		if (!automatic) {
			await requireHolidaySchedulingAllowed(tx, target.scheduledAt);
			await requireScheduleWindow(tx, target);
		}
		return { enabled: true, ...result };
	}
	const written = await writeWhatsappSchedule(tx, target, { automatic });
	return { enabled: true, pending: false, ...written };
}

async function applyRequest(tx: Tx, row: Row) {
	const customerId = Number(row["customer_id"]), operatorId = Number(row["operator_id"]);
	const scheduleId = Number(row["schedule_id"]), campaignId = Number(row["campaign_id"]);
	const scheduledAt = String(row["scheduledAt"]);
	if (!Number.isFinite(civilTime(scheduledAt))) return repurchaseError("INVALID");
	const original = await originalSchedule(tx, scheduleId);
	const details = JSON.parse(String(row["details"])) as { original: Row; payload?: Row };
	const payload = details.payload ?? {};
	if (Number(original["CLIENTE"]) !== customerId || Number(original["CAMPANHA"]) !== campaignId)
		return repurchaseError("CONFLICT");
	const [valid] = await tx.execute<Row[]>(
		`SELECT c.CODIGO FROM clientes c JOIN campanhas ca ON ca.CODIGO=?
		 WHERE c.CODIGO=? AND c.ATIVO='SIM' AND ca.PAUSADA='NAO'
		 ${operatorId === 0 ? "AND COALESCE(ca.PAUSAR_AG_PUBLICA,'NAO') NOT IN ('S','SIM')" : ""}
		 LOCK IN SHARE MODE`, [campaignId, customerId]);
	if (!valid) return repurchaseError("CONFLICT");
	const triggers = await tx.execute<Row[]>(
		"SELECT 1 FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE='campanhas_clientes' LIMIT 1");
	if (triggers.length) return repurchaseError("UNAVAILABLE");
	if (operatorId > 0) {
		const [op] = await tx.execute<Row[]>("SELECT CODIGO FROM operadores WHERE CODIGO=? AND ATIVO='SIM' LOCK IN SHARE MODE", [operatorId]);
		if (!op) return repurchaseError("CONFLICT");
	}
	if (row["source"] === "WHATSAPP") {
		const target = chatTarget(payload["target"]);
		if (target.scheduleId !== scheduleId || target.customerId !== customerId || target.operatorId !== operatorId ||
			civilTime(target.scheduledAt) !== civilTime(scheduledAt)) return repurchaseError("CONFLICT");
		return (await writeWhatsappSchedule(tx, target, { automatic: payload["automatic"] === true })).scheduleId;
	}
	if (row["source"] === "EDIT") {
		if (original["CONCLUIDO"] !== "NAO" || Number(original["OPERADOR"]) !== operatorId ||
			JSON.stringify(original) !== JSON.stringify(details.original) || await coverageBlocked(tx, scheduleId))
			return repurchaseError("CONFLICT");
		await requireHolidaySchedulingAllowed(tx, scheduledAt);
		await requireScheduleWindow(tx, { customerId, operatorId, scheduledAt, scheduleId });
		const changed = await tx.execute<{ affectedRows: number }>(
			"UPDATE campanhas_clientes SET DT_AGENDAMENTO=? WHERE CODIGO=? AND CONCLUIDO='NAO' AND OPERADOR=?",
			[scheduledAt, scheduleId, operatorId]);
		if (changed.affectedRows !== 1) return repurchaseError("CONFLICT");
		await reconcileCoverage(tx,[scheduleId]);
		await recordTemporaryScheduleChange(tx,[scheduleId],"changed");
		return scheduleId;
	}
	if (row["source"] !== "PHONE" || original["CONCLUIDO"] !== "SIM") return repurchaseError("CONFLICT");
	const active = await tx.execute<Row[]>(
		"SELECT CODIGO FROM campanhas_clientes WHERE CLIENTE=? AND (CONCLUIDO='NAO' OR CONCLUIDO IS NULL) LIMIT 1 FOR UPDATE", [customerId]);
	if (active.length) return repurchaseError("CONFLICT");
	if (payload["automatic"] === true) await requireOperatorScheduleLimit(tx, operatorId, scheduledAt);
	else {
		await requireHolidaySchedulingAllowed(tx, scheduledAt);
		await requireScheduleWindow(tx, { customerId, operatorId, scheduledAt });
	}
	const created = await tx.execute<{ insertId: number; affectedRows: number }>(
		`INSERT INTO campanhas_clientes (CLIENTE,CAMPANHA,DT_AGENDAMENTO,CONCLUIDO,FONE1,FONE2,FONE3,
		 DESC_FONE1,DESC_FONE2,DESC_FONE3,ORDEM,OPERADOR,OPERADOR_LIGACAO,AGENDA,FIDELIZA,DATA_HORA_LIG,DATA_HORA_FIM,DT_RESULTADO)
		 VALUES (?,?,?,'NAO',?,?,?,?,?,?,?,?,0,?,?,NULL,NULL,NULL)`,
		[customerId,campaignId,scheduledAt,payload["FONE1"] ?? "",payload["FONE2"] ?? "",payload["FONE3"] ?? "",
		 payload["DESC_FONE1"] ?? null,payload["DESC_FONE2"] ?? null,payload["DESC_FONE3"] ?? null,
		 payload["ORDEM"] ?? 0,operatorId,payload["AGENDA"] ?? 0,payload["FIDELIZA"] ?? null]);
	if (created.affectedRows !== 1 || !created.insertId) return repurchaseError("CONFLICT");
	return created.insertId;
}

async function decide(tx: Tx, command: Row, actor: Actor, actorId: number, blocked: boolean) {
	const id = positive(command["id"]), decision = command["decision"], reason = parseReason(command["reason"]);
	if (decision !== "APPROVED" && decision !== "REJECTED") return repurchaseError("INVALID");
	const scope = scoped(actor, actorId);
	const [row] = await tx.execute<Row[]>(
		`SELECT r.*,CAST(r.scheduled_at AS CHAR) AS scheduledAt, r.scheduled_at<=@inpulse_crm_transfer_at AS expired
		 ${joins} WHERE r.id=? AND ${scope.sql} FOR UPDATE`, [id, ...scope.params]);
	if (!row) return repurchaseError("FORBIDDEN");
	if (row["status"] !== "PENDING") return repurchaseError("CONFLICT");
	if (Number(row["expired"])) return repurchaseError("EXPIRED");
	if (decision === "APPROVED" && blocked) return repurchaseError("BLOCKED");
	const applied = decision === "APPROVED" ? await applyRequest(tx,row) : null;
	const result = await tx.execute<{ affectedRows: number }>(
		`UPDATE crm_repurchase_requests SET status=?,decider_id=?,decided_at=@inpulse_crm_transfer_at,decision_reason=?,applied_id=?
		 WHERE id=? AND status='PENDING'`, [decision,actorId,reason,applied,id]);
	if (result.affectedRows !== 1) return repurchaseError("CONFLICT");
	return { id, status: decision };
}

export async function runRepurchase(tx: Tx, command: Row) {
	const actorId = positive(command["actorId"]), action = command["action"];
	const mode = await readPolicy(tx);
	if (!mode) {
		if (action === "summary" || action === "list" || action === "chatPreview")
			return { enabled: false, canManage: false, pendingCount: 0, latestPendingId: 0, latestDecision: null, total: 0, items: [] };
		return repurchaseError("UNAVAILABLE");
	}
	const actor = await currentActor(tx,actorId);
	if (action === "summary" || action === "list") {
		const info = await summary(tx,actor,actorId);
		return { enabled: true, canManage: actor.admin, mode, ...info,
			...(action === "list" ? await list(tx,actor,actorId,command) : {}) };
	}
	if (action === "chatPreview" || action === "chatWrite") return chat(tx,command,actorId,action === "chatPreview");
	if (!actor.admin) return repurchaseError("FORBIDDEN");
	if (action === "settings") {
		const value = command["mode"];
		if (!validPolicy(value)) return repurchaseError("INVALID");
		await tx.execute("UPDATE crm_repurchase_settings SET policy=?,updated_by=?,updated_at=@inpulse_crm_transfer_at WHERE id=1", [value,actorId]);
		return { mode: value };
	}
	if (action === "decision") return decide(tx,command,actor,actorId,mode === "BLOCK");
	return repurchaseError("INVALID");
}
