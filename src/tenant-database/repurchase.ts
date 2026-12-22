import { randomUUID } from "node:crypto";
import { TenantDatabaseError } from "./error";
import { civilTime } from "./schedule-window-rules";
import type { TenantTransaction } from "./transaction";

export type Policy = "BLOCK" | "REQUEST" | "ALLOW";
export interface RepurchaseConfirmation { confirmed: true; reason?: string }
type Row = Record<string, unknown>;
export type RepurchaseSource = "EDIT" | "PHONE" | "WHATSAPP" | "CREATE" | "BATCH" | "CAMPAIGN";
interface Target {
	customerId: number;
	operatorId: number;
	campaignId: number;
	scheduleId?: number | undefined;
}
interface Input extends Target {
	source: RepurchaseSource;
	operationId?: string | undefined;
	actorId: number;
	scheduledAt: string;
	repurchase?: RepurchaseConfirmation | undefined;
	payload?: Row | undefined;
	preview?: boolean;
}
export function repurchaseError(code: string): never {
	throw new TenantDatabaseError("TENANT_REPURCHASE_" + code);
}
export function parseReason(reason: unknown) {
	if (reason === undefined || reason === null) return null;
	if (typeof reason !== "string" || reason.length > 500) return repurchaseError("INVALID");
	return reason.trim() || null;
}
export function parseRepurchase(value: unknown): RepurchaseConfirmation | undefined {
	if (value === undefined) return undefined;
	if (!value || typeof value !== "object" || Array.isArray(value)) return repurchaseError("INVALID");
	const { confirmed, reason, ...extra } = value as Row;
	if (confirmed !== true || Object.keys(extra).length) return repurchaseError("INVALID");
	const text = parseReason(reason);
	return { confirmed: true, ...(text ? { reason: text } : {}) };
}

export function repurchaseEnabled(tenant: string) {
	return process.env["ADMIN_ENVIRONMENT"] === "homolog" && ["infotec", "suprimaxxi"].includes(tenant);
}

export function validPolicy(policy: unknown): policy is Policy {
	return policy === "BLOCK" || policy === "ALLOW" || policy === "REQUEST";
}

// Existing tenants and isolated installations may not have received the additive migration yet.
export async function readPolicy(tx: TenantTransaction): Promise<Policy | null> {
	if (!repurchaseEnabled(tx.tenant)) return null;
	const tables = await tx.execute<Row[]>(
		"SELECT TABLE_NAME,ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('crm_repurchase_requests','crm_repurchase_settings')",
	);
	if (!tables.length) return null;
	if (tables.length !== 2 || tables.some(row => row["ENGINE"] !== "InnoDB")) return repurchaseError("UNAVAILABLE");
	const [config] = await tx.execute<Row[]>("SELECT policy FROM crm_repurchase_settings WHERE id=1 LOCK IN SHARE MODE");
	if (!validPolicy(config?.["policy"])) return repurchaseError("UNAVAILABLE");
	return config["policy"];
}

export async function currentActor(tx: TenantTransaction, id: number) {
	if (!Number.isSafeInteger(id) || id < 1) return repurchaseError("INVALID");
	const [actor] = await tx.execute<Row[]>(
		`SELECT NIVEL,${tx.tenant === "nunes" ? "SETOR" : "NULL AS SETOR"}
		 FROM operadores WHERE CODIGO=? AND ATIVO='SIM' LOCK IN SHARE MODE`, [id]);
	if (!actor || !["ATIVO","AMBOS","RECEP","ADMIN"].includes(String(actor["NIVEL"]))) return repurchaseError("FORBIDDEN");
	const restricted = tx.tenant === "nunes" && Number(actor["SETOR"]) !== 3;
	if (restricted && !(Number(actor["SETOR"]) > 0)) return repurchaseError("FORBIDDEN");
	return { admin: actor["NIVEL"] === "ADMIN", sector: restricted ? Number(actor["SETOR"]) : null };
}

export function dueDate(last: string, days: number, today: string) {
	if (!Number.isSafeInteger(days) || days <= 0 || !/^\d{4}-\d{2}-\d{2}$/.test(last) || last < "1000-01-01" || last > today) return null;
	const from = new Date(last + "T00:00:00Z");
	if (!Number.isFinite(from.getTime()) || from.toISOString().slice(0,10) !== last) return null;
	from.setUTCDate(from.getUTCDate() + days);
	return Number.isFinite(from.getTime()) && from.getUTCFullYear() <= 9999 ? from.toISOString().slice(0,10) : null;
}

type Outside = { last: string; days: number; due: string; now: string };
async function outsideDates(tx: TenantTransaction, ids: number[], scheduledAt: string) {
	if (!Number.isFinite(civilTime(scheduledAt))) return repurchaseError("INVALID");
	const outside = new Map<number, Outside>();
	if (!ids.length) return outside;
	const rows = await tx.execute<Row[]>(
		`SELECT CODIGO,CAST(DATA_ULT_COMPRA AS CHAR) AS purchase,PERIODO_RECOMPRA,
		 CAST(@inpulse_crm_transfer_at AS CHAR) AS crmNow FROM clientes
		 WHERE CODIGO IN (${ids.map(() => "?").join(",")}) ORDER BY CODIGO LOCK IN SHARE MODE`, ids);
	if (rows.length !== ids.length) return repurchaseError("CONFLICT");
	for (const row of rows) {
		const now = String(row["crmNow"]), last = String(row["purchase"]).slice(0,10), days = Number(row["PERIODO_RECOMPRA"]);
		if (!Number.isFinite(civilTime(now))) return repurchaseError("UNAVAILABLE");
		const due = dueDate(last, days, now.slice(0,10));
		if (due && scheduledAt.slice(0,10) > due) outside.set(Number(row["CODIGO"]), { last, days, due, now });
	}
	return outside;
}

export async function originalSchedule(tx: TenantTransaction, scheduleId: number) {
	const [row] = await tx.execute<Row[]>(
		`SELECT CLIENTE,CAMPANHA,OPERADOR,CONCLUIDO,CAST(DT_AGENDAMENTO AS CHAR) AS scheduledAt,
		 CAST(DT_RESULTADO AS CHAR) AS resultAt,RESULTADO,ORDEM,OPERADOR_LIGACAO,CAST(DATA_HORA_LIG AS CHAR) AS calledAt,
		 TELEFONE_LIGADO,CAST(DATA_HORA_FIM AS CHAR) AS endedAt,AGENDA,FIDELIZA,MANUAL
		 FROM campanhas_clientes WHERE CODIGO=? FOR UPDATE`, [scheduleId]);
	if (!row) return repurchaseError("CONFLICT");
	return row;
}

const insert = `INSERT INTO crm_repurchase_requests
	(source,operation_key,requester_id,customer_id,campaign_id,operator_id,schedule_id,last_purchase,
	period_days,due_date,scheduled_at,requested_at,reason,status,decider_id,decided_at,details) VALUES `;
function fields(input: Input, date: Outside, admin: boolean, details: Row) {
	return [input.source, input.source + ":" + (input.operationId ?? randomUUID()), input.actorId, input.customerId,
		input.campaignId, input.operatorId, input.scheduleId ?? null, date.last, date.days, date.due, input.scheduledAt.replace("T"," "),
		date.now, input.repurchase?.reason ?? null, admin ? "APPROVED" : "PENDING", admin ? input.actorId : null,
		admin ? date.now : null, JSON.stringify(details)];
}
const marks = "(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)";
export async function guardGeneratedRepurchase(tx: TenantTransaction, actorId: number, campaignId: number,
	params: readonly unknown[], firstId: number | undefined, count: number, repurchase?: RepurchaseConfirmation) {
	const policy = await readPolicy(tx);
	if (!policy || policy === "ALLOW") return;
	const [campaign, scheduledAt, operator] = params;
	if (campaign !== campaignId || typeof scheduledAt !== "string" || !firstId || count < 1 || count > 2000)
		return repurchaseError("INVALID");
	const rows = await tx.execute<Row[]>(
		`SELECT CODIGO,CLIENTE,OPERADOR,CAST(DT_AGENDAMENTO AS CHAR) AS scheduledAt
		 FROM campanhas_clientes WHERE CAMPANHA=? AND CODIGO>=? ORDER BY CODIGO LIMIT 2001 FOR UPDATE`,
		[campaignId, firstId]);
	if (rows.length !== count || rows.some(row => row["scheduledAt"] !== scheduledAt || Number(row["OPERADOR"]) !== operator))
		return repurchaseError("CONFLICT");
	await guardBatch(tx,"CAMPAIGN",actorId,scheduledAt,rows.map(row => ({
		customerId: Number(row["CLIENTE"]), operatorId: Number(operator), campaignId, scheduleId: Number(row["CODIGO"]),
	})),true,repurchase);
}

export async function guardRepurchase(tx: TenantTransaction, input: Input): Promise<{ pending: boolean; requestId?: number }> {
	const policy = await readPolicy(tx);
	if (!policy || policy === "ALLOW") return { pending: false };
	const outside = (await outsideDates(tx, [input.customerId], input.scheduledAt)).get(input.customerId);
	if (!outside) return { pending: false };
	if (policy === "BLOCK") return repurchaseError("BLOCKED");
	const { admin } = await currentActor(tx, input.actorId);
	if (!admin && input.scheduledAt.replace("T"," ") <= outside.now) return repurchaseError("EXPIRED");
	if (!input.repurchase?.confirmed) return repurchaseError(admin ? "CONFIRM" : "REQUEST");
	if (!admin && (input.source === "CREATE" || !input.scheduleId)) return repurchaseError("FORBIDDEN");
	let original: Row | undefined;
	if (!admin && input.scheduleId) {
		original = await originalSchedule(tx, input.scheduleId);
		if (Number(original["CLIENTE"]) !== input.customerId || Number(original["CAMPANHA"]) !== input.campaignId)
			return repurchaseError("CONFLICT");
		if (input.source === "EDIT" && (Number(original["OPERADOR"]) !== input.actorId || original["CONCLUIDO"] !== "NAO"))
			return repurchaseError("FORBIDDEN");
		const open = await tx.execute<Row[]>(
			`SELECT id FROM crm_repurchase_requests WHERE customer_id=? AND status='PENDING'
			 AND scheduled_at>@inpulse_crm_transfer_at AND schedule_id=? LIMIT 1 FOR UPDATE`, [input.customerId, input.scheduleId]);
		if (open.length) return repurchaseError("PENDING");
	}
	if (input.preview) return { pending: !admin };
	const reply = await tx.execute<{ insertId: number }>(insert + marks, fields(input, outside, admin, { original, payload: input.payload }));
	if (!Number(reply.insertId)) return repurchaseError("CONFLICT");
	return { pending: !admin, requestId: reply.insertId };
}

// One read per batch. Supervisor confirmations are part of the existing atomic write.
export async function guardBatch(tx: TenantTransaction, source: "BATCH" | "CAMPAIGN", actorId: number,
	scheduledAt: string, targets: Target[], writing: boolean, repurchase?: RepurchaseConfirmation) {
	const policy = await readPolicy(tx);
	const blocked = new Set<number>();
	if (!policy || policy === "ALLOW" || !targets.length) return blocked;
	const outside = await outsideDates(tx, [...new Set(targets.map(t => t.customerId))], scheduledAt);
	if (!outside.size) return blocked;
	if (policy === "BLOCK") {
		if (writing) return repurchaseError("BLOCKED");
		return new Set(outside.keys());
	}
	if (!writing) return blocked;
	if (!(await currentActor(tx, actorId)).admin) return repurchaseError("FORBIDDEN");
	if (!repurchase?.confirmed) return repurchaseError("CONFIRM");
	const entries = targets.flatMap(t => {
		const date = outside.get(t.customerId);
		return date ? [fields({ ...t, actorId, source, scheduledAt, repurchase }, date, true, {})] : [];
	});
	for (let i = 0; i < entries.length; i += 250) {
		const chunk = entries.slice(i,i+250);
		await tx.execute(insert + chunk.map(() => marks).join(","), chunk.flat());
	}
	return blocked;
}
