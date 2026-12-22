import { TenantDatabaseError } from "../tenant-database/error";
import { guardRepurchase, readPolicy, type RepurchaseConfirmation } from "../tenant-database/repurchase";
import { requireScheduleWindow } from "../tenant-database/schedule-window";
import type { TenantTransaction } from "../tenant-database/transaction";
import { reservedLegacyFinishUpdate } from "../telephony-runtime/reserved-queue-finish";

type Statement = { sql: string; params: (string | number | boolean | null)[] };
type Batch = { operation: string; statements: Statement[]; repurchase?: RepurchaseConfirmation };
type LegacySchedule = Record<string, string | number | null>;

function changed(): never {
	throw new TenantDatabaseError("TENANT_TRANSACTION_AFFECTED_ROWS");
}

/** Checks the signed legacy writes before applying them. The existing receipt supplies the actor and operation. */
export async function prepareLegacyRepurchase(tx: TenantTransaction, batch: Batch, verifyWindow: boolean) {
	const editing = batch.operation === "telephony.schedule.edit";
	if (!editing && batch.operation !== "telephony.schedule.finish") return;
	const update = batch.statements[0]!;
	const assignments = update.sql.split(/\bWHERE\b/i, 1)[0] ?? "";
	const date = /\bDT_AGENDAMENTO\s*=\s*(\?|@inpulse_crm_transfer_at)/i.exec(assignments);
	if (!date) return; // An operator-only edit or a result without a return does not create an appointment.
	const policy = await readPolicy(tx);
	if (!policy || policy === "ALLOW") return;
	const receipt = batch.statements[editing ? 1 : 2]!;
	const [operationId, , id, actor] = receipt.params;
	const scheduleId = Number(id), actorId = Number(actor);
	if (typeof operationId !== "string" || !Number.isSafeInteger(scheduleId) || scheduleId < 1 ||
		!Number.isSafeInteger(actorId) || actorId < 1) return changed();
	const [original] = await tx.execute<LegacySchedule[]>(
		"SELECT cc.*, CAST(@inpulse_crm_transfer_at AS CHAR) AS crm_now FROM campanhas_clientes cc WHERE cc.CODIGO=? FOR UPDATE",
		[scheduleId],
	);
	if (!original) return changed();
	const customerId = Number(original["CLIENTE"]), campaignId = Number(original["CAMPANHA"]);
	const operatorId = editing && /\bcc\.OPERADOR\s*=\s*\?/i.test(assignments)
		? Number(update.params[1]) : editing ? Number(original["OPERADOR"]) : actorId;
	const dateIndex = assignments.slice(0, date.index).split("?").length - 1;
	const scheduledAt = date[1] === "?" ? update.params[dateIndex] : original["crm_now"];
	if (typeof scheduledAt !== "string") return changed();
	const action = /\br\.COD_ACAO\s*<=>\s*\?/i.exec(update.sql);
	const automatic = !!action && Number(update.params[update.sql.slice(0, action.index).split("?").length - 1]) !== 2;
	const decision = await guardRepurchase(tx, {
		source: editing ? "EDIT" : "PHONE", actorId, operatorId, customerId, campaignId,
		scheduledAt, scheduleId, operationId, ...(batch.repurchase ? { repurchase: batch.repurchase } : {}),
		...(!editing ? { payload: {
			automatic,
			FONE1: original["FONE1"], FONE2: original["FONE2"], FONE3: original["FONE3"],
			DESC_FONE1: original["DESC_FONE1"], DESC_FONE2: original["DESC_FONE2"], DESC_FONE3: original["DESC_FONE3"],
			AGENDA: update.params[7], ORDEM: original["ORDEM"], FIDELIZA: original["FIDELIZA"],
		} } : {}),
	});
	if (!decision.pending) return;
	if (!decision.requestId) return changed();
	if (verifyWindow) await requireScheduleWindow(tx, { customerId, operatorId, scheduledAt, scheduleId });
	if (editing) {
		// Preserve the entire snapshot and check the original visibility, version and validity predicates without writing.
		const prefix = "UPDATE campanhas_clientes cc INNER JOIN clientes c ON c.CODIGO=cc.CLIENTE SET cc.DT_AGENDAMENTO=?";
		if (assignments.trim() !== prefix || update.params[1] !== scheduleId || typeof receipt.params[4] !== "string")
			return changed();
		const rows = await tx.execute<{ CODIGO: number }[]>(
			"SELECT cc.CODIGO FROM campanhas_clientes cc INNER JOIN clientes c ON c.CODIGO=cc.CLIENTE " +
				update.sql.slice(assignments.length) + " FOR UPDATE",
			update.params.slice(1),
		);
		if (rows.length !== 1 || Number(rows[0]?.CODIGO) !== scheduleId) return changed();
		receipt.params[5] = JSON.stringify({ ...JSON.parse(receipt.params[4]), repurchaseRequestId: decision.requestId });
	} else {
		// This legacy path normally reuses the completed row as a return. Close it like a reserved call instead.
		if (dateIndex !== 8 || update.params[3] !== actorId ||
			update.sql !== reservedLegacyFinishUpdate.replace(" WHERE CODIGO", ",DT_AGENDAMENTO=" + date[1] + " WHERE CODIGO"))
			return changed();
		if (date[1] === "?") update.params.splice(dateIndex, 1);
		if (update.params[8] !== scheduleId) return changed();
		update.sql = reservedLegacyFinishUpdate;
		update.params[2] = "SIM";
		update.params[4] = batch.statements[1]!.params[2] ?? null;
		update.params[5] = batch.statements[1]!.params[3] ?? null;
		update.params[7] = original["AGENDA"] ?? null;
	}
	return decision.requestId;
}
