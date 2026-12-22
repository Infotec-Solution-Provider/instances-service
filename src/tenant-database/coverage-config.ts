export const coverageOperation = "crm.schedule.transfer";
export const coverageExpiryOperation = "crm.schedule.transferExpire";
export const coverageTables = [
	"crm_schedule_coverages",
	"crm_schedule_coverage_items",
	"crm_schedule_coverage_settings",
	"crm_schedule_coverage_receipts",
	"crm_schedule_coverage_events",
];
export const coverageDomainTables = [
	...coverageTables,
	"campanhas_clientes",
	"operadores",
	"clientes",
	"campanhas",
];
// The optional schedule must only be offered after this process has completed a worker
// cycle successfully. A stalled or unhealthy worker must not accept new promises.
const lastCycle = new Map<string, number>();
export function recordCoverageCycle(tenant: string, now = Date.now()) {
	lastCycle.set(tenant, now);
}
export function automaticAvailable(tenant: string, now = Date.now()) {
	const tick = lastCycle.get(tenant);
	return tick !== undefined && now >= tick && now - tick < 90000;
}
export function coverageTenants() {
	return [
		...new Set(
			(process.env["SCHEDULE_TRANSFER_ENABLED_INSTANCES"] ?? "")
				.split(",")
				.map((name) => name.trim())
				.filter((name) => /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,190}$/.test(name)),
		),
	];
}
export function coverageEnabled(tenant: string) {
	return coverageTenants().includes(tenant);
}
export function acceptsCoverageWrites(tenant: string) {
	return (
		coverageEnabled(tenant) &&
		!(process.env["SCHEDULE_TRANSFER_PAUSED_INSTANCES"] ?? "").split(",").some((v) => v.trim() === tenant)
	);
}
