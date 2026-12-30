import { TenantDatabaseError } from "./error";
import { civilText, day, lastCivilSecond } from "./schedule-window-rules";
import type { TenantTransaction } from "./transaction";

const marks = (ids: number[]) => ids.map(() => "?").join(",");

export async function operatorScheduleLimits(tx: TenantTransaction, ids: number[], writing: boolean) {
  const limits = new Map<number, number>();
  if (!ids.length) return limits;
  const columns = await tx.execute<unknown[]>(
    `SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
     AND TABLE_NAME='operadores' AND COLUMN_NAME='LIMITE_DIARIO_AGENDAMENTO' LIMIT 1`,
  );
  if (!columns.length) return limits;
  const rows = await tx.execute<{ id: number; max: number | null }[]>(
    `SELECT CODIGO AS id,LIMITE_DIARIO_AGENDAMENTO AS max FROM operadores WHERE CODIGO IN (${marks(ids)}) ORDER BY CODIGO${writing ? " FOR UPDATE" : ""}`, ids,
  );
  for (const row of rows) {
    const limit = Number(row.max);
    if (Number.isSafeInteger(limit) && limit > 0) limits.set(Number(row.id), limit);
  }
  return limits;
}

/** The Delphi cap counts all appointments of the responsible operator on the CRM civil date. */
export async function operatorScheduleCounts(
  tx: TenantTransaction, ids: number[], from: number, until: number, writing: boolean, exclude: number[] = [],
) {
  return countsInRanges(tx, ids, [{ from, until }], writing, exclude);
}

/** A transfer can include old and future dates. Avoid locking all days in between. */
export async function operatorScheduleCountsForDays(
  tx: TenantTransaction, ids: number[], dates: string[], writing: boolean,
) {
  const ranges = dates.map(date => {
    const from = Date.parse(date + "T00:00:00Z");
    return { from, until: from + day };
  });
  return countsInRanges(tx, ids, ranges, writing, []);
}

async function countsInRanges(
  tx: TenantTransaction, ids: number[], ranges: { from: number; until: number }[], writing: boolean, exclude: number[],
) {
  const counts = new Map<number, Map<number, number>>();
  if (!ids.length || !ranges.length) return counts;
  const dates = ranges.map(() => "(DT_AGENDAMENTO>=? AND DT_AGENDAMENTO<=?)").join(" OR ");
  const bounds = ranges.flatMap(({ from, until }) => [
    civilText(from).replace("T", " "),
    civilText(Math.min(until - 1000, lastCivilSecond)).replace("T", " ") + ".999999",
  ]);
  const rows = await tx.execute<{ id: number; date: string; amount: number }[]>(
    `SELECT OPERADOR AS id, DATE_FORMAT(DT_AGENDAMENTO,'%Y-%m-%d') AS date, COUNT(*) AS amount
     FROM campanhas_clientes WHERE OPERADOR IN (${marks(ids)}) AND (${dates})
     ${exclude.length ? `AND CODIGO NOT IN (${marks(exclude)})` : ""}
     GROUP BY OPERADOR, DATE_FORMAT(DT_AGENDAMENTO,'%Y-%m-%d')${writing ? " LOCK IN SHARE MODE" : ""}`,
    [...ids, ...bounds, ...exclude],
  );
  for (const row of rows) {
    const id = Number(row.id);
    const dates = counts.get(id) ?? new Map<number, number>();
    dates.set(Date.parse(row.date + "T00:00:00Z") / day, Number(row.amount));
    counts.set(id, dates);
  }
  return counts;
}

export async function requireOperatorScheduleLimit(tx: TenantTransaction, operatorId: number, scheduledAt: string, scheduleId?: number) {
  if (operatorId <= 0) return;
  const limit = (await operatorScheduleLimits(tx, [operatorId], true)).get(operatorId);
  if (!limit) return;
  const date = Date.parse(scheduledAt.slice(0, 10) + "T00:00:00Z");
  if (!Number.isFinite(date)) throw new TenantDatabaseError("TENANT_SCHEDULE_WINDOW_UNAVAILABLE");
  const counts = await operatorScheduleCounts(tx, [operatorId], date, date + day, true, scheduleId ? [scheduleId] : []);
  if ((counts.get(operatorId)?.get(date / day) ?? 0) >= limit) throw new TenantDatabaseError("TENANT_SCHEDULE_WINDOW_BLOCKED");
}
