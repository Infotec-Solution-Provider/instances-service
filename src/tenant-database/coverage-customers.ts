import type { Action } from "./coverage-command";
import { queryCustomers } from "./customer-picker";
import { historyScope, scheduledJoin } from "./coverage-history";
import { appointmentScope, type Context } from "./coverage-store";

const source = (ctx: Context, input: Action<"customers">) => {
	if (input.context === "list") {
		const { clauses, values } = appointmentScope(ctx, input);
		return {
			id: "cli.CODIGO",
			from: "FROM campanhas_clientes cc JOIN clientes cli ON cli.CODIGO=cc.CLIENTE",
			clauses,
			values,
		};
	}
	const { clauses, values, itemClauses, itemValues } = historyScope(
		ctx,
		input,
	);
	return {
		id: "x.customer_id",
		from: `FROM crm_schedule_coverages c JOIN crm_schedule_coverage_items x ON x.coverage_id=c.id
		 ${input.scheduled ? scheduledJoin : ""} LEFT JOIN clientes cli ON cli.CODIGO=x.customer_id`,
		clauses: [...clauses, ...itemClauses],
		values: [...values, ...itemValues],
	};
};

export function customers(ctx: Context, input: Action<"customers">) {
	return queryCustomers(
		ctx.tx,
		input,
		source(ctx, input),
		input.context === "history",
	);
}
