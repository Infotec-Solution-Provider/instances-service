import { fail, marks, type Action } from "./coverage-command";
import { context, checkWrites, ts, type Context } from "./coverage-store";
import { currentItems, headers, lockSchedules, type Header } from "./coverage-history";
import type { TenantTransaction } from "./transaction";
import type { Result } from "./coverage";
export { history, detail, adjust } from "./coverage-history";

// Take the schedule locks before the coverage header, as in the dialer and finish flows.
// Re-read the header after waiting: another worker or an administrator may have won.
async function lockForReturn(ctx: Context, transferId: number) {
	const transfer = (await headers(ctx, [transferId], false)).get(transferId);
	if (!transfer) return undefined;
	await lockSchedules(ctx, [transferId]);
	return (await headers(ctx, [transferId], true)).get(transferId);
}

type State = "returned" | "moved" | "completed" | "busy" | "review";
type Change = { id: number; status: State; reason: string | null };
async function restore(ctx: Context, header: Header, manual?: Action<"return">) {
	const { tx, sector } = ctx;
	const [origin] = await tx.execute<{ id: number }[]>(
		`SELECT CODIGO AS id FROM operadores WHERE CODIGO=?
  AND ATIVO='SIM' AND NIVEL IN ('ATIVO','AMBOS','ADMIN') ${sector ? "AND SETOR=?" : ""} LOCK IN SHARE MODE`,
		sector ? [header.sourceId, sector] : [header.sourceId],
	);
	const rows = await currentItems(ctx, header, true, manual?.activeScheduleIds);
	const changes: Change[] = [];
	for (const { row: r, status, reason } of rows) {
		if (manual && !manual.scheduleIds.includes(r.id)) continue;
		if (
			!["active", "review"].includes(r.status) ||
			(!manual && (r.status !== "active" || (r.retryAt && r.retryAt > ctx.now)))
		)
			continue;
		if (status === "busy" || status === "completed" || status === "moved") {
			changes.push({ id: r.id, status, reason });
			continue;
		}
		if (!manual && status === "rescheduled" && !header.includeRescheduled) {
			changes.push({
				id: r.id,
				status: "review",
				reason: "Horário remarcado. Confira a devolução manual.",
			});
			continue;
		}
		const issue = !origin
			? "Operador de origem indisponível."
			: !r.campaignPresent || !r.currentScheduledAt
				? "Campanha ou horário indisponível."
				: null;
		changes.push({ id: r.id, status: issue ? "review" : "returned", reason: issue });
	}
	const eligible = changes.filter((c) => c.status === "returned").map((c) => c.id);
	if (eligible.length) {
		const updated = await tx.execute<{ affectedRows: number }>(
			`UPDATE campanhas_clientes SET OPERADOR=?
   WHERE CODIGO IN (${marks(eligible)}) AND CONCLUIDO='NAO'`,
			[header.sourceId, ...eligible],
		);
		if (updated.affectedRows !== eligible.length) return fail("CHANGED");
	}
	// Batch equal outcomes to stay within the tenant statement budget even for 100 items.
	for (const group of new Set(changes.map((c) => c.status))) {
		const affected = changes.filter((c) => c.status === group);
		for (const reason of new Set(affected.map((c) => c.reason))) {
			const ids = affected.filter((c) => c.reason === reason).map((c) => c.id);
			if (group === "busy") {
				if (!manual)
					await tx.execute(
						`UPDATE crm_schedule_coverage_items SET next_check_at=DATE_ADD(${ts},INTERVAL 1 MINUTE)
     WHERE coverage_id=? AND active_schedule_id IN (${marks(ids)})`,
						[header.id, ...ids],
					);
				continue;
			}
			const closed = group !== "review";
			const changed = await tx.execute<{ affectedRows: number }>(
				`UPDATE crm_schedule_coverage_items
    SET status=?,reason=?,returned_by=?,next_check_at=NULL${closed ? ",active_schedule_id=NULL,ended_at=" + ts : ""}
    WHERE coverage_id=? AND active_schedule_id IN (${marks(ids)})`,
				[group, reason, group === "returned" ? ctx.actorName : null, header.id, ...ids],
			);
			if (closed && changed.affectedRows !== ids.length) return fail("CHANGED");
		}
	}
	if (changes.some((c) => c.status !== "busy")) {
		await tx.execute(`UPDATE crm_schedule_coverages SET revision=revision+1 WHERE id=?`, [header.id]);
		await tx.execute(
			`INSERT INTO crm_schedule_coverage_events(coverage_id,operation_id,actor_id,actor_name,kind,occurred_at,after_value)
   VALUES (?,?,?,?,?,${ts},?)`,
			[
				header.id,
				manual?.operationId ?? null,
				ctx.actorId,
				ctx.actorName,
				manual ? "return" : "automatic",
				String(eligible.length),
			],
		);
	}
	return changes;
}

export async function manualReturn(ctx: Context, input: Action<"return">): Promise<Result> {
	const header = await lockForReturn(ctx, input.transferId);
	if (!header) return fail("NOT_FOUND");
	const changed = await restore(ctx, header, input);
	return {
		operationId: input.operationId,
		items: input.scheduleIds.map((id) => {
			const row = changed.find((c) => c.id === id);
			return row?.status === "returned"
				? { id, status: "returned", reason: null }
				: {
						id,
						status: "conflict",
						reason: row?.reason ?? "Este agendamento não está mais pendente na transferência.",
					};
		}),
	};
}

// One transfer per transaction. An administrator changing a due date and the worker lock the same parent.
export async function expireCoverages(tx: TenantTransaction) {
	const ctx = await context(tx);
	await checkWrites(tx);
	const [due] = await tx.execute<{ id: number }[]>(`SELECT c.id FROM crm_schedule_coverages c
  WHERE c.return_at<=${ts} AND EXISTS (SELECT 1 FROM crm_schedule_coverage_items i
   WHERE i.coverage_id=c.id AND i.status='active' AND (i.next_check_at IS NULL OR i.next_check_at<=${ts}))
  ORDER BY c.return_at,c.id LIMIT 1`);
	if (!due) {
		await tx.execute(
			`DELETE FROM crm_schedule_coverage_receipts WHERE kind='preview' AND created_at<DATE_SUB(${ts},INTERVAL 30 MINUTE) LIMIT 200`,
		);
		return { scanned: 0, returned: 0 };
	}
	const header = await lockForReturn(ctx, due.id);
	if (!header?.returnAt || header.returnAt > ctx.now) return { scanned: 0, returned: 0 };
	const changes = await restore(ctx, header);
	return { scanned: changes.length, returned: changes.filter((c) => c.status === "returned").length };
}
