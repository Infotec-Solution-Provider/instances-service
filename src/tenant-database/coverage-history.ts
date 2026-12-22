import { fail, marks, type Action, type HistoryScope, type Rule } from "./coverage-command";
import { busySchedules, ts, type Context } from "./coverage-store";
import { scheduleIsBusy } from "./schedule-temporary";

export interface Header {
	id: number;
	sourceId: number;
	sourceName: string;
	actorName: string;
	at: string;
	rule: Rule;
	revision: number;
	returnAt: string | null;
	changedAt: string | null;
	changedBy: string | null;
	includeRescheduled: number;
	total: number;
	pending: number;
}
type Item = {
	id: number;
	customerId: number;
	currentCustomerName: string | null;
	removed: number;
	programmed: number;
	customerName: string;
	campaignId: number;
	campaignName: string;
	destinationName: string;
	destinationId: number;
	scheduledAt: string;
	currentScheduledAt: string | null;
	currentOperatorName: string | null;
	currentId: number | null;
	currentCustomer: number | null;
	currentCampaign: number | null;
	currentOperator: number | null;
	status: string;
	reason: string | null;
	returnedAt: string | null;
	returnedBy: string | null;
	pending: string | null;
	OPERADOR_LIGACAO: number | null;
	startedAt: string | null;
	finishedAt: string | null;
	campaignPresent: number | null;
	retryAt: string | null;
};
// Include reservations even if the dialer temporarily marked the row as concluded.
export const scheduledJoin = "LEFT JOIN campanhas_clientes a ON a.CODIGO=x.active_schedule_id";
const scheduled = `c.return_at IS NOT NULL AND x.status='active'
 AND x.customer_id=a.CLIENTE AND x.campaign_id=a.CAMPANHA AND x.destination_id=a.OPERADOR
 AND (c.include_rescheduled=1 OR x.scheduled_at=a.DT_AGENDAMENTO)`;
const columns = `c.id,c.source_id AS sourceId,c.source_name AS sourceName,c.actor_name AS actorName,
 CAST(c.created_at AS CHAR) AS at,c.rule,c.revision,CAST(c.return_at AS CHAR) AS returnAt,
 CAST(c.changed_at AS CHAR) AS changedAt,c.changed_by AS changedBy,c.include_rescheduled AS includeRescheduled,
 (SELECT COUNT(*) FROM crm_schedule_coverage_items x WHERE x.coverage_id=c.id) AS total,
 (SELECT COUNT(*) FROM crm_schedule_coverage_items x WHERE x.coverage_id=c.id AND x.active_schedule_id IS NOT NULL) AS pending`;
// Sector-scoped administrators must be allowed to see all customers in a transfer.
const scope = `NOT EXISTS (SELECT 1 FROM crm_schedule_coverage_items private_item LEFT JOIN clientes cl ON cl.CODIGO=private_item.customer_id
 WHERE private_item.coverage_id=c.id AND (cl.SETOR IS NULL OR cl.SETOR<>?))`;
const summary = (row: Header, destinations: string[], scheduledIds: number[]) => ({
	...row,
	total: Number(row.total),
	pending: Number(row.pending),
	scheduledCount: scheduledIds.length,
	scheduledIds,
	includeRescheduled: Number(row.includeRescheduled) === 1,
	destinations,
});

export async function headers(ctx: Context, ids: number[], writing: boolean) {
	const rows = await ctx.tx.execute<Header[]>(
		`SELECT ${columns} FROM crm_schedule_coverages c
 WHERE c.id IN (${marks(ids)}) ${ctx.sector ? "AND " + scope : ""} ORDER BY c.id${writing ? " FOR UPDATE" : ""}`,
		ctx.sector ? [...ids, ctx.sector] : ids,
	);
	return new Map(rows.map((r) => [r.id, r]));
}

// All predicates on a transfer item share the same x alias. Two different
// destinations or customers in one transfer cannot satisfy each other's filters.
export function historyScope({ sector }: Context, filter: HistoryScope) {
	const clauses: string[] = [],
		values: unknown[] = [],
		itemClauses: string[] = [],
		itemValues: unknown[] = [];
	if (sector) {
		clauses.push(scope);
		values.push(sector);
	}
	if (filter.from) {
		clauses.push("c.created_at>=?");
		values.push(filter.from);
	}
	if (filter.to) {
		clauses.push("c.created_at<=?");
		values.push(filter.to + " 23:59:59");
	}
	if (filter.operatorId) {
		itemClauses.push("(c.source_id=? OR x.destination_id=?)");
		itemValues.push(filter.operatorId, filter.operatorId);
	}
	if (filter.customerIds) {
		itemClauses.push(`x.customer_id IN (${marks(filter.customerIds)})`);
		itemValues.push(...filter.customerIds);
	}
	if (filter.customer?.trim()) {
		itemClauses.push(`(LOCATE(?,x.customer_name)>0 OR EXISTS (SELECT 1 FROM clientes cl
		 WHERE cl.CODIGO=x.customer_id AND LOCATE(?,CONVERT(cl.RAZAO USING utf8mb4))>0))`);
		itemValues.push(filter.customer.trim(), filter.customer.trim());
	}
	if (filter.scheduled) itemClauses.push(scheduled);
	return { clauses, values, itemClauses, itemValues };
}

export async function history(ctx: Context, filter: Action<"history">) {
	const { tx } = ctx;
	const { clauses, values, itemClauses, itemValues } = historyScope(ctx, filter);
	const match = itemClauses.length ? itemClauses.join(" AND ") : "1";
	if (itemClauses.length) {
		clauses.push(`EXISTS (SELECT 1 FROM crm_schedule_coverage_items x ${filter.scheduled ? scheduledJoin : ""}
		 WHERE x.coverage_id=c.id AND ${match})`);
		values.push(...itemValues);
	}
	const from = "FROM crm_schedule_coverages c" + (clauses.length ? " WHERE " + clauses.join(" AND ") : "");
	const [count] = await tx.execute<{ n: number }[]>(`SELECT COUNT(*) AS n ${from}`, values);
	const rows = await tx.execute<Header[]>(
		`SELECT ${columns} ${from} ORDER BY c.id DESC LIMIT 25 OFFSET ${(filter.page - 1) * 25}`,
		values,
	);
	const ids = rows.map((r) => r.id);
	// Fetch one bounded page in bulk. Never truncate the set with GROUP_CONCAT.
	const details = ids.length
		? await tx.execute<
				{ id: number; name: string; scheduleId: number; programmed: number; matches: number }[]
			>(
				`SELECT x.coverage_id AS id,x.destination_name AS name,x.schedule_id AS scheduleId,
		 (${scheduled}) AS programmed,(${match}) AS matches
		 FROM crm_schedule_coverage_items x JOIN crm_schedule_coverages c ON x.coverage_id=c.id ${scheduledJoin}
		 WHERE x.coverage_id IN (${marks(ids)}) ORDER BY x.coverage_id,x.schedule_id`,
				[...itemValues, ...ids],
			)
		: [];
	return {
		items: rows.map((row) => {
			const records = details.filter((x) => x.id === row.id);
			const programmed = records.filter((x) => Number(x.programmed) === 1);
			return {
				...summary(
					row,
					[...new Set(records.map((x) => x.name))].sort(),
					programmed.map((x) => x.scheduleId),
				),
				matchingScheduledIds: programmed
					.filter((x) => Number(x.matches) === 1)
					.map((x) => x.scheduleId),
			};
		}),
		total: Number(count?.n ?? 0),
	};
}

export async function currentItems(ctx: Context, header: Header, writing: boolean, active: number[] = []) {
	const { tx } = ctx;
	const records = await tx.execute<Item[]>(
		`SELECT x.schedule_id AS id,x.customer_id AS customerId,x.customer_name AS customerName,
  COALESCE(NULLIF(CONVERT(TRIM(cli.RAZAO) USING utf8mb4),''),NULLIF(CONVERT(TRIM(cli.FANTASIA) USING utf8mb4),'')) AS currentCustomerName,
  cli.CODIGO IS NULL AS removed, (${scheduled} AND x.active_schedule_id=a.CODIGO) AS programmed,
  x.campaign_id AS campaignId,x.campaign_name AS campaignName,x.destination_name AS destinationName,x.destination_id AS destinationId,
  CAST(x.scheduled_at AS CHAR) AS scheduledAt,CAST(a.DT_AGENDAMENTO AS CHAR) AS currentScheduledAt,
  a.CODIGO AS currentId,a.CLIENTE AS currentCustomer,a.CAMPANHA AS currentCampaign,a.OPERADOR AS currentOperator,
  CASE WHEN a.OPERADOR=0 THEN 'Agenda Pública' WHEN a.OPERADOR=-2 THEN 'Representante' WHEN a.OPERADOR IS NULL THEN NULL
   ELSE COALESCE(NULLIF(CONVERT(TRIM(o.NOME) USING utf8mb4),''),'Nome indisponível') END AS currentOperatorName,
  a.CONCLUIDO AS pending,a.OPERADOR_LIGACAO,CAST(a.DATA_HORA_LIG AS CHAR) AS startedAt,CAST(a.DATA_HORA_FIM AS CHAR) AS finishedAt,
  ca.CODIGO AS campaignPresent,CAST(x.next_check_at AS CHAR) AS retryAt,x.status,x.reason,IF(x.status='returned',CAST(x.ended_at AS CHAR),NULL) AS returnedAt,x.returned_by AS returnedBy
 FROM crm_schedule_coverage_items x JOIN crm_schedule_coverages c ON x.coverage_id=c.id
 LEFT JOIN clientes cli ON cli.CODIGO=x.customer_id LEFT JOIN campanhas_clientes a ON a.CODIGO=x.schedule_id AND a.CLIENTE=x.customer_id
 LEFT JOIN operadores o ON o.CODIGO=a.OPERADOR LEFT JOIN campanhas ca ON ca.CODIGO=a.CAMPANHA
 WHERE x.coverage_id=? ORDER BY x.schedule_id${writing ? " FOR UPDATE" : ""}`,
		[header.id],
	);
	const busy = await busySchedules(
		tx,
		records.map((r) => r.id),
		writing,
		active,
	);
	return records.map((r) => {
		let status = r.status,
			reason = r.reason;
		if (status === "active" || status === "review") {
			if (busy.has(r.id)) {
				status = "busy";
				reason = "Ligação reservada ou em atendimento.";
			} else if (
				!r.currentId ||
				r.currentOperator !== r.destinationId ||
				r.currentCampaign !== r.campaignId
			) {
				status = "moved";
				reason = "O agendamento não está mais no destino da transferência.";
			} else if (r.pending !== "NAO") {
				status = "completed";
				reason = "Atendimento já concluído.";
			} else if (scheduleIsBusy({ ...r })) {
				status = "busy";
				reason = r.retryAt
					? "Aguardando encerramento. Verifique se a ligação foi finalizada no CRM."
					: "Ligação em andamento.";
			} else if (!r.campaignPresent || !r.currentScheduledAt) {
				status = "review";
				reason = "Campanha ou horário indisponível.";
			} else if (status === "active") {
				status = r.scheduledAt === r.currentScheduledAt ? "pending" : "rescheduled";
				reason =
					status === "rescheduled" && !header.includeRescheduled
						? "Remarcação fora da devolução automática."
						: null;
			}
		}
		return { row: r, status, reason };
	});
}

export async function detail(ctx: Context, id: number) {
	const header = (await headers(ctx, [id], false)).get(id);
	if (!header) return fail("NOT_FOUND");
	const rows = await currentItems(ctx, header, false);
	const items = rows.map(({ row: r, status, reason }) => ({
		id: r.id,
		customerId: r.customerId,
		destinationId: r.destinationId,
		currentCustomerName: r.currentCustomerName,
		removed: Number(r.removed) === 1,
		customerName: r.customerName,
		campaignName: r.campaignName,
		scheduledAt: r.scheduledAt,
		currentScheduledAt: r.currentScheduledAt,
		destinationName: r.destinationName,
		currentOperatorName: r.currentOperatorName,
		status,
		reason,
		returnedAt: r.returnedAt,
		returnedBy: r.returnedBy,
	}));
	return {
		transfer: summary(
			header,
			[...new Set(items.map((i) => i.destinationName))],
			rows.filter((r) => Number(r.row.programmed) === 1).map((r) => r.row.id),
		),
		items,
	};
}

export async function lockSchedules(ctx: Context, transferIds: number[]) {
	const rows = await ctx.tx.execute<{ id: number }[]>(
		`SELECT active_schedule_id AS id FROM crm_schedule_coverage_items WHERE coverage_id IN (${marks(transferIds)}) AND active_schedule_id IS NOT NULL ORDER BY active_schedule_id`,
		transferIds,
	);
	const ids = rows.map((r) => r.id);
	if (ids.length)
		await ctx.tx.execute(
			`SELECT CODIGO FROM campanhas_clientes WHERE CODIGO IN (${marks(ids)}) ORDER BY CODIGO FOR UPDATE`,
			ids,
		);
}

export async function adjust(ctx: Context, input: Action<"adjust">) {
	const { tx } = ctx;
	if (input.returnAt && input.returnAt <= ctx.now) return fail("INVALID");
	const ids = input.transfers.map((t) => t.id);
	const accessible = await headers(ctx, ids, false);
	const allowed = [...accessible.keys()];
	// Same lock order as return and finish. Re-read membership and the live
	// schedules under locks after waiting, even when the total is unchanged.
	if (allowed.length) await lockSchedules(ctx, allowed);
	const original = allowed.length ? await headers(ctx, allowed, true) : new Map<number, Header>();
	const current = [...original.keys()];
	const live = current.length
		? await tx.execute<{ id: number; scheduleId: number; programmed: number }[]>(
				`SELECT x.coverage_id AS id,x.schedule_id AS scheduleId,(${scheduled}) AS programmed
		 FROM crm_schedule_coverage_items x JOIN crm_schedule_coverages c ON x.coverage_id=c.id ${scheduledJoin}
		 WHERE x.coverage_id IN (${marks(current)}) ORDER BY x.coverage_id,x.schedule_id FOR UPDATE`,
				current,
			)
		: [];
	const scheduledIds = new Map<number, Set<number>>();
	for (const row of live) {
		if (Number(row.programmed) !== 1) continue;
		if (!scheduledIds.has(row.id)) scheduledIds.set(row.id, new Set());
		scheduledIds.get(row.id)!.add(row.scheduleId);
	}
	const items = input.transfers.map(({ id, revision, scheduledIds: expected }) => {
		const row = original.get(id);
		const actual = scheduledIds.get(id);
		const reason = !row
			? "Transferência indisponível."
			: row.revision !== revision
				? "A programação mudou. Atualize o histórico."
				: !actual?.size || !row.returnAt
					? "Sem devolução automática pendente."
					: expected && (expected.length !== actual.size || expected.some((n) => !actual.has(n)))
						? "Os agendamentos programados mudaram. Revise o lote e confirme novamente."
						: null;
		return { id, status: reason ? ("conflict" as const) : ("updated" as const), reason };
	});
	const targets = items.filter((r) => !r.reason).map((r) => r.id);
	if (targets.length) {
		const placeholders = marks(targets);
		await tx.execute(
			`INSERT INTO crm_schedule_coverage_events(coverage_id,operation_id,actor_id,actor_name,kind,occurred_at,before_value,after_value)
    SELECT id,?,?,?, ?,${ts},CAST(return_at AS CHAR),? FROM crm_schedule_coverages WHERE id IN (${placeholders})`,
			[
				input.operationId,
				ctx.actorId,
				ctx.actorName,
				input.returnAt ? "adjust" : "cancel",
				input.returnAt,
				...targets,
			],
		);
		const changed = await tx.execute<{ affectedRows: number }>(
			`UPDATE crm_schedule_coverages SET revision=revision+1,return_at=?,changed_at=${ts},changed_by=?
    WHERE id IN (${placeholders})`,
			[input.returnAt, ctx.actorName, ...targets],
		);
		if (changed.affectedRows !== targets.length) return fail("CHANGED");
		await tx.execute(
			`UPDATE crm_schedule_coverage_items SET next_check_at=NULL WHERE coverage_id IN (${placeholders}) AND status='active'`,
			targets,
		);
	}
	return { operationId: input.operationId, items };
}
