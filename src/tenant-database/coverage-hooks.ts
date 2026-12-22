import { coverageEnabled } from "./coverage-config";
import type { TenantTransaction } from "./transaction";

const items = "crm_schedule_coverage_items";
const coverages = "crm_schedule_coverages";
const crmNow = "COALESCE(@inpulse_crm_transfer_at,NOW())";
type ScheduleAlias = "cc" | "current_schedule";

// A queue reservation sets CONCLUIDO='SIM' and OPERADOR_LIGACAO temporarily.
// Ownership stays in OPERADOR (including 0), even during a public reservation.
const matches = (alias: ScheduleAlias) =>
	`ci.active_schedule_id=${alias}.CODIGO AND ci.customer_id=${alias}.CLIENTE
	 AND ci.campaign_id=${alias}.CAMPANHA AND ci.destination_id=${alias}.OPERADOR`;

const due = (alias: ScheduleAlias) =>
	`ci.status='active' AND cov.return_at IS NOT NULL AND cov.return_at<=${crmNow}
	 AND (cov.include_rescheduled=1 OR ci.scheduled_at=${alias}.DT_AGENDAMENTO)`;

/** The shared queue supplies one extra bind for the operator requesting a call. */
export function coverageQueueEligible(alias: ScheduleAlias, shared: boolean) {
	return `NOT EXISTS (SELECT 1 FROM ${items} ci JOIN ${coverages} cov ON cov.id=ci.coverage_id
	 WHERE ${matches(alias)} AND ((${due(alias)})${shared ? " OR cov.source_id=?" : ""}))`;
}

/** Let the last public item participate in the single-candidate pass. */
export const coveragePublicCandidate = `EXISTS (SELECT 1 FROM ${items} ci WHERE ${matches("cc")} AND ci.destination_id=0)`;

/** Called with the schedule locked, before a new personal reservation or call. */
export async function coverageBlocked(tx: TenantTransaction, scheduleId: number) {
	if (!coverageEnabled(tx.tenant)) return false;
	const [blocked] = await tx.execute<unknown[]>(
		`SELECT 1 FROM campanhas_clientes cc JOIN ${items} ci ON ${matches("cc")}
		 JOIN ${coverages} cov ON cov.id=ci.coverage_id
		 WHERE cc.CODIGO=? AND ${due("cc")} LIMIT 1 LOCK IN SHARE MODE`,
		[scheduleId],
	);
	return Boolean(blocked);
}

/** Finish only uses the policy captured for this exact, locked assignment. */
export async function preserveCoveredPortfolio(tx: TenantTransaction, scheduleId: number) {
	if (!coverageEnabled(tx.tenant)) return false;
	const [row] = await tx.execute<{ rule: string }[]>(
		`SELECT cov.rule FROM campanhas_clientes cc JOIN ${items} ci ON ${matches("cc")}
		 JOIN ${coverages} cov ON cov.id=ci.coverage_id
		 WHERE cc.CODIGO=? AND ci.status IN ('active','review') FOR UPDATE`,
		[scheduleId],
	);
	return row?.rule === "preserve";
}

// The caller already holds the schedule locks. The active key is cleared in the
// same transaction, so an A -> B -> A handoff cannot revive the old coverage.
async function closeCoverage(
	tx: TenantTransaction,
	ids: readonly number[],
	event: "finish" | "edit" | "transfer",
) {
	if (!ids.length || !coverageEnabled(tx.tenant)) return;
	const completed = event === "finish";
	const checkAssignment = event === "edit";
	await tx.execute(
		`UPDATE ${items} ci${checkAssignment ? " JOIN campanhas_clientes cc ON cc.CODIGO=ci.active_schedule_id" : ""}
		 SET ci.active_schedule_id=NULL,ci.status=?,ci.reason=?,ci.ended_at=${crmNow},ci.next_check_at=NULL
		 WHERE ci.active_schedule_id IN (${ids.map(() => "?").join(",")}) AND ci.status IN ('active','review')
		 ${checkAssignment ? `AND NOT (ci.customer_id <=> cc.CLIENTE AND ci.campaign_id <=> cc.CAMPANHA AND ci.destination_id <=> cc.OPERADOR)` : ""}`,
		[
			completed ? "completed" : "moved",
			completed ? null : "O agendamento foi repassado fora desta transferência.",
			...ids,
		],
	);
}

/** A completed contact never transfers its coverage to a successor, even if legacy finish reuses the row. */
export const completeCoverage = (tx: TenantTransaction, ids: readonly number[]) =>
	closeCoverage(tx, ids, "finish");

/** Ordinary edits keep the coverage when only the scheduled time changed. */
export const reconcileCoverage = (tx: TenantTransaction, ids: readonly number[]) =>
	closeCoverage(tx, ids, "edit");

/** A new temporary transfer owns its own return, even when keeping the same destination. */
export const supersedeCoverage = (tx: TenantTransaction, ids: readonly number[]) =>
	closeCoverage(tx, ids, "transfer");
