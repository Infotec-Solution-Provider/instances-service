/** Campaign classification rules recovered from the two distinct Delphi routines.
 * daysSincePurchase must be calculated using the tenant database's civil date.
 */
export type LegacyCampaignType = "PROSPE" | "ATIVOS" | "INAT_R" | "INAT_A";

function validInputs(days: number | null, recent: number, old: number): void {
	if (
		(days !== null && !Number.isSafeInteger(days)) ||
		!Number.isSafeInteger(recent) ||
		!Number.isSafeInteger(old) ||
		recent < 0 ||
		old <= recent
	) {
		throw new RangeError("Invalid campaign classification inputs");
	}
}

/** IncluiEmCampanhas: getStatus uses global parametros and a two-day offset. */
export function classifyMissingCampaign(
	days: number | null,
	recent: number,
	old: number,
): LegacyCampaignType {
	validInputs(days, recent, old);
	if (days === null) return "PROSPE";
	if (days < recent + 2) return "ATIVOS";
	if (days <= old + 2) return "INAT_R";
	return "INAT_A";
}

/** AtualizaCampanhas: SQL uses the customer's unit thresholds. */
export function classifyCampaignUpdate(
	days: number | null,
	recent: number,
	old: number,
): LegacyCampaignType {
	validInputs(days, recent, old);
	if (days === null) return "PROSPE";
	if (days < recent) return "ATIVOS";
	if (days < old) return "INAT_R";
	return "INAT_A";
}
