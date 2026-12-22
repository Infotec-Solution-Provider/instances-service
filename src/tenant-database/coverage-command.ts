import { parsePicker, type CustomerFilters } from "./customer-picker";
import { coverageOperation } from "./coverage-config";
import { TenantDatabaseError } from "./error";
import { civilTime } from "./schedule-window-rules";

export type Rule = "preserve" | "company";
type Actor = { actorId: number; sectorId: number | null };
type Period = { from?: string; to?: string; page: number };
export type AppointmentScope = Period & {
	sourceId: number;
	campaignId?: number;
	lateOnly?: boolean;
	customerIds?: number[];
};
export type HistoryScope = Period & {
	operatorId?: number;
	customer?: string;
	scheduled?: boolean;
	customerIds?: number[];
};
export type { CustomerFilters } from "./customer-picker";
type Lookup = { action: "customers"; filters: CustomerFilters } & (
	| ({ context: "list" } & Omit<AppointmentScope, "customerIds">)
	| ({ context: "history" } & Omit<HistoryScope, "customer" | "customerIds">)
);
type Selection = {
	sourceId: number;
	operatorIds: number[];
	items: {
		id: number;
		destinationId?: number;
		expectedCustomerId?: number;
	}[];
	strategy: "equal" | "balance" | "public";
	returnAt: string | null;
	includeRescheduled: boolean;
	activeScheduleIds?: number[];
};
export type Transfer = Selection &
	(
		| { action: "preview" }
		| { action: "confirm"; operationId: string; version: string }
	);
export type Command = Actor &
	(
		| { action: "options" }
		| (AppointmentScope & { action: "list" })
		| Lookup
		| Transfer
		| { action: "receipt"; operationId: string }
		| (HistoryScope & { action: "history" })
		| { action: "detail"; transferId: number }
		| {
				action: "return";
				transferId: number;
				scheduleIds: number[];
				operationId: string;
				activeScheduleIds?: number[];
		  }
		| {
				action: "adjust";
				transfers: {
					id: number;
					revision: number;
					scheduledIds?: number[];
				}[];
				operationId: string;
				returnAt: string | null;
		  }
		| { action: "settings"; rule: Rule; revision: number }
	);
export type Action<K extends Command["action"]> = Extract<
	Command,
	{ action: K }
>;
export function fail(
	code:
		| "INVALID"
		| "CHANGED"
		| "DISABLED"
		| "FORBIDDEN"
		| "NOT_FOUND"
		| "UNAVAILABLE"
		| "OPERATION_CONFLICT",
): never {
	throw new TenantDatabaseError("TENANT_SCHEDULE_TRANSFER_" + code);
}
export const marks = (ids: readonly unknown[]) => ids.map(() => "?").join(",");
const id = (x: unknown): x is number =>
	typeof x === "number" &&
	Number.isSafeInteger(x) &&
	x > 0 &&
	x <= 2147483647;
const ids = (x: unknown, allowEmpty = false, maximum = 100): x is number[] =>
	Array.isArray(x) &&
	(allowEmpty || x.length > 0) &&
	x.length <= maximum &&
	x.every(id) &&
	new Set(x).size === x.length;
const text = (x: unknown, regex: RegExp) =>
	typeof x === "string" && regex.test(x);
const date = (x: unknown) =>
	typeof x === "string" &&
	x.length === 10 &&
	Number.isFinite(civilTime(x + " 00:00:00"));
const timestamp = (x: unknown) =>
	x === null ||
	(typeof x === "string" && x[10] === " " && Number.isFinite(civilTime(x)));
const operationId = (x: unknown) =>
	text(x, /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i);
type Row = Record<string, unknown>;
function record(v: unknown): Row {
	if (!v || typeof v !== "object" || Array.isArray(v)) return fail("INVALID");
	return v as Row;
}
const hasOnly = (r: Row, fields: readonly string[]) =>
	Object.keys(r).every((k) => fields.includes(k));
function validRows(value: unknown, adjust: boolean, operators: number[] = []) {
	if (!Array.isArray(value) || !ids(value.map((x) => record(x)["id"])))
		return false;
	return value.every((x) => {
		const r = record(x),
			d = r["destinationId"];
		return adjust
			? hasOnly(r, ["id", "revision", "scheduledIds"]) &&
					id(r["revision"]) &&
					(r["scheduledIds"] === undefined || ids(r["scheduledIds"]))
			: hasOnly(r, ["id", "destinationId", "expectedCustomerId"]) &&
					(r["expectedCustomerId"] === undefined ||
						id(r["expectedCustomerId"])) &&
					(d === undefined ||
						d === 0 ||
						(id(d) && operators.includes(d)));
	});
}

export function parseCoverage(value: unknown): Command {
	const { operation, actorId, sectorId, action, ...body } = record(value);
	if (
		operation !== coverageOperation ||
		!id(actorId) ||
		(sectorId !== null && !id(sectorId))
	)
		return fail("INVALID");
	const {
		from,
		to,
		page,
		sourceId,
		campaignId,
		lateOnly,
		operatorIds,
		strategy,
		items,
		returnAt,
		includeRescheduled,
		operationId: op,
		version,
		activeScheduleIds: busy,
		customer,
		customerIds,
		filters,
		context,
		operatorId,
		scheduled,
		transferId,
		scheduleIds,
		transfers,
		rule,
		revision,
	} = body;
	const only = (...fields: string[]) => hasOnly(body, fields);
	const period = () =>
		id(page) &&
		page <= 1000000 &&
		(from === undefined || date(from)) &&
		(to === undefined || date(to)) &&
		!(typeof from === "string" && typeof to === "string" && from > to);
	const active = (scope: number[]) =>
		busy === undefined ||
		(ids(busy, true) && busy.every((n) => scope.includes(n)));
	const listScope = () =>
		period() &&
		id(sourceId) &&
		(campaignId === undefined || id(campaignId)) &&
		(lateOnly === undefined || typeof lateOnly === "boolean");
	const historyScope = () =>
		period() &&
		(operatorId === undefined || id(operatorId)) &&
		(scheduled === undefined || typeof scheduled === "boolean");
	const listFields = [
		"from",
		"to",
		"page",
		"sourceId",
		"campaignId",
		"lateOnly",
	];
	const historyFields = ["from", "to", "page", "operatorId", "scheduled"];
	let valid = false;
	switch (action) {
		case "options":
			valid = only();
			break;
		case "list":
			valid =
				only(...listFields, "customerIds") &&
				listScope() &&
				(customerIds === undefined || ids(customerIds, false, 1000));
			break;
		case "customers":
			if (
				!(
					(context === "list" &&
						only(...listFields, "context", "filters") &&
						listScope()) ||
					(context === "history" &&
						only(...historyFields, "context", "filters") &&
						historyScope())
				)
			)
				return fail("INVALID");
			return {
				...record(value),
				...parsePicker({ criteria: filters, page }, () =>
					fail("INVALID"),
				),
			} as Command;
		case "preview":
		case "confirm":
			valid =
				only(
					"sourceId",
					"strategy",
					"operatorIds",
					"items",
					"returnAt",
					"includeRescheduled",
					"activeScheduleIds",
					...(action === "confirm" ? ["operationId", "version"] : []),
				) &&
				id(sourceId) &&
				ids(operatorIds, true) &&
				!operatorIds.includes(sourceId) &&
				(strategy === "public"
					? operatorIds.length === 0
					: (strategy === "equal" || strategy === "balance") &&
						operatorIds.length > 0) &&
				validRows(items, false, operatorIds) &&
				active((items as { id: number }[]).map((a) => a.id)) &&
				timestamp(returnAt) &&
				typeof includeRescheduled === "boolean" &&
				(action === "preview" ||
					(operationId(op) && text(version, /^[a-f0-9]{64}$/)));
			break;
		case "receipt":
			valid = only("operationId") && operationId(op);
			break;
		case "history":
			valid =
				only(...historyFields, "customer", "customerIds") &&
				historyScope() &&
				(customer === undefined ||
					(typeof customer === "string" && customer.length <= 120)) &&
				(customerIds === undefined ||
					(customer === undefined && ids(customerIds, false, 1000)));
			break;
		case "detail":
			valid = only("transferId") && id(transferId);
			break;
		case "return":
			valid =
				only(
					"operationId",
					"transferId",
					"scheduleIds",
					"activeScheduleIds",
				) &&
				operationId(op) &&
				id(transferId) &&
				ids(scheduleIds) &&
				active(scheduleIds);
			break;
		case "adjust":
			valid =
				only("operationId", "transfers", "returnAt") &&
				operationId(op) &&
				validRows(transfers, true) &&
				timestamp(returnAt);
			break;
		case "settings":
			valid =
				only("revision", "rule") &&
				id(revision) &&
				(rule === "preserve" || rule === "company");
			break;
	}
	if (!valid) return fail("INVALID");
	return value as Command;
}
