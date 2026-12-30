import {
	civilText, civilTime, day, enabledShifts, evaluateScheduleWindow, lastCivilSecond, slotDuration, type WindowReason,
} from "./schedule-window-rules";
import { TenantDatabaseError } from "./error";
import type { TenantTransaction } from "./transaction";
import { operatorScheduleCounts, operatorScheduleLimits } from "./operator-schedule-limit";

type Row = Record<string, unknown>;
const enabled = (value: unknown) => value === "S" || value === "SIM";

export async function readScheduleBatchCalendar(
	tx: TenantTransaction, scheduledAt: string, operatorIds: number[], writing: boolean,
) {
	const requested = civilTime(scheduledAt);
	const date = Math.floor(requested / day) * day;
	const lock = writing ? " LOCK IN SHARE MODE" : "";
	const [settings] = await tx.execute<Row[]>(
		`SELECT AGENDA_SABADO,AGENDA_DOMINGO,AGENDA_FERIADO,DIAS_LIMITE_AGENDAMENTO,
		 BLOQ_LIMITE_AGENDAMENTO_DIA,LIMITE_AGENDAMENTO_DIA,CAST(@inpulse_crm_transfer_at AS CHAR) AS crmNow
		 FROM parametros ORDER BY CODIGO LIMIT 1${lock}`,
	);
	const now = civilTime(settings?.["crmNow"]);
	if (!settings || !Number.isFinite(now)) throw new TenantDatabaseError("TENANT_SCHEDULE_BATCH_UNAVAILABLE");
	const holidays = enabled(settings["AGENDA_FERIADO"]) ? [] : await tx.execute<{ date: string }[]>(
		`SELECT CAST(DATA AS CHAR) AS date FROM feriados WHERE DATA BETWEEN ? AND ?${lock}`,
		[civilText(date - day).slice(0, 10), civilText(Math.min(date + day, lastCivilSecond)).slice(0, 10)],
	);
	const appointments = new Map<number, { id: number; at: number }[]>();
	if (operatorIds.length) {
		const rows = await tx.execute<{ id: number; operatorId: number; at: string }[]>(
			`SELECT CODIGO AS id,OPERADOR AS operatorId,CAST(DT_AGENDAMENTO AS CHAR) AS at FROM campanhas_clientes
			 WHERE OPERADOR IN (${operatorIds.map(() => "?").join(",")}) AND (CONCLUIDO='NAO' OR CONCLUIDO IS NULL)
			 AND DT_AGENDAMENTO>=? AND DT_AGENDAMENTO<=? LIMIT 30001${lock}`,
			[...operatorIds, civilText(date - slotDuration).replace("T", " "),
				civilText(Math.min(date + day + slotDuration, lastCivilSecond)).replace("T", " ")],
		);
		if (rows.length > 30000) throw new TenantDatabaseError("TENANT_SCHEDULE_BATCH_UNAVAILABLE");
		for (const row of rows) {
			const at = civilTime(row.at);
			if (!Number.isFinite(at)) throw new TenantDatabaseError("TENANT_SCHEDULE_BATCH_UNAVAILABLE");
			const operator = Number(row.operatorId);
			const values = appointments.get(operator) ?? [];
			values.push({ id: Number(row.id), at });
			appointments.set(operator, values);
		}
	}
	const allowedDays = {
		saturday: enabled(settings["AGENDA_SABADO"]), sunday: enabled(settings["AGENDA_DOMINGO"]),
		maxDays: Number(settings["DIAS_LIMITE_AGENDAMENTO"]) || 0,
		holidays: new Set(holidays.map(row => row.date)),
	};
	const limit = enabled(settings["BLOQ_LIMITE_AGENDAMENTO_DIA"]) ? Number(settings["LIMITE_AGENDAMENTO_DIA"]) || 0 : 0;
	const limits = await operatorScheduleLimits(tx, operatorIds, writing);
	const individualCounts = await operatorScheduleCounts(tx, [...limits.keys()], date, date + day, writing);
	const countByOperator = new Map<number, number>();
	return {
		evaluate(shift: Row | undefined, operatorId: number | null, offsetHours: number | null, scheduleId?: number,
			keepsOperator = false): WindowReason | null {
			const count = operatorId === null ? 0 : countByOperator.get(operatorId) ?? 0;
			const current = operatorId === null ? [] : appointments.get(operatorId) ?? [];
			const alreadyCounted = keepsOperator && current.some(item => item.id === scheduleId && item.at >= date && item.at < date + day);
			const individualLimit = operatorId === null ? undefined : limits.get(operatorId);
			const dateKey = date / day;
			const individualCount = operatorId === null ? 0 : individualCounts.get(operatorId)?.get(dateKey) ?? 0;
			const result = evaluateScheduleWindow({
				now, requested, offsetHours, ...allowedDays, shifts: enabledShifts(shift),
				appointments: current.filter(item => item.id !== scheduleId).map(item => item.at),
				allowSharedStart: true,
				dailyLimit: operatorId === null ? 0 : limit,
				...(individualLimit ? { individualDaily: { limit: individualLimit,
					counts: new Map([[dateKey, Math.max(0, individualCount - Number(alreadyCounted))]]) } } : {}),
				batch: { offsets: offsetHours === null ? [] : [offsetHours], count: count + 1 },
			}, false);
			if (result.allowed && operatorId !== null && !alreadyCounted) countByOperator.set(operatorId, count + 1);
			return result.reason;
		},
	};
}
