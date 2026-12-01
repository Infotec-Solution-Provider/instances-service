import type { TenantTransaction } from "../tenant-database/transaction";

export interface LegacyRecordingCall {
	id: string;
	actorId: number;
}

export function isLegacyRecordingCall(value: unknown): value is LegacyRecordingCall {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	const call = value as Record<string, unknown>;
	return Object.keys(call).length === 2 && typeof call["id"] === "string"
		&& /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(call["id"])
		&& typeof call["actorId"] === "number" && Number.isInteger(call["actorId"])
		&& call["actorId"] >= 1 && call["actorId"] <= 2147483647;
}

export async function lockLegacyRecordingCall(tx: TenantTransaction, call: LegacyRecordingCall, scheduleId: number) {
	const [table] = await tx.execute<Array<{ ENGINE: string }>>(
		"SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='telephony_calls'",
	);
	if (table?.ENGINE !== "InnoDB") return false;
	const [attempt] = await tx.execute<Array<{ id: string }>>(
		`SELECT id FROM telephony_calls WHERE id=? AND operator_id=? AND schedule_id=? AND direction='outgoing'
		 AND history_id IS NULL AND answered_at IS NOT NULL AND ended_at IS NOT NULL FOR UPDATE`,
		[call.id, call.actorId, scheduleId],
	);
	if (!attempt) return false;
	const triggers = await tx.execute<unknown[]>(
		"SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE EVENT_OBJECT_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE='telephony_calls' LIMIT 1",
	);
	return triggers.length === 0;
}

export async function linkLegacyRecordingHistory(tx: TenantTransaction, call: LegacyRecordingCall, scheduleId: number, historyId: number) {
	await tx.execute(
		`UPDATE telephony_calls c INNER JOIN historico_cli h ON h.CODIGO=? AND h.CC_CODIGO=c.schedule_id AND h.CLIENTE=c.customer_id
		 SET c.history_id=h.CODIGO WHERE c.id=? AND c.operator_id=? AND c.schedule_id=? AND c.history_id IS NULL`,
		[historyId, call.id, call.actorId, scheduleId],
	);
}
