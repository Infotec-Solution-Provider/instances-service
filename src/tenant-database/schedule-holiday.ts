import { TenantDatabaseError } from "./error";
import type { TenantTransaction } from "./transaction";

export const holidayBlockedCode = "TENANT_SCHEDULE_HOLIDAY_BLOCKED";

export function scheduleHolidayEnabled(instance: string): boolean {
	return (process.env["G02_ENABLED_INSTANCES"] ?? "").split(",").some(
		value => value.trim() === instance,
	);
}

export function scheduleHolidayTables(
	instance: string,
	tables: readonly string[],
	scheduledAt: string | undefined,
): readonly string[] {
	return scheduledAt && scheduleHolidayEnabled(instance)
		? [...new Set([...tables, "parametros", "feriados"])]
		: tables;
}

export async function requireHolidaySchedulingAllowed(
	tx: TenantTransaction,
	scheduledAt: string,
): Promise<void> {
	if (!scheduleHolidayEnabled(tx.tenant)) return;
	const day = scheduledAt.slice(0, 10);
	const date = new Date(day + "T00:00:00Z");
	if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== day)
		throw new TenantDatabaseError("TENANT_TRANSACTION_INVALID_REQUEST");

	const [settings] = await tx.execute<{ AGENDA_FERIADO: string | null }[]>(
		"SELECT AGENDA_FERIADO FROM parametros ORDER BY CODIGO LIMIT 1 LOCK IN SHARE MODE",
	);
	if (settings?.AGENDA_FERIADO !== "NAO") return;
	// A current read in REPEATABLE READ holds the row or gap until the appointment commits.
	const holidays = await tx.execute<{ CODIGO: number }[]>(
		"SELECT CODIGO FROM feriados WHERE DATA=? LIMIT 1 LOCK IN SHARE MODE",
		[day],
	);
	if (holidays.length) throw new TenantDatabaseError(holidayBlockedCode);
}
