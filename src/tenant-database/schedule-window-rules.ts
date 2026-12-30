/** Dates are civil CRM timestamps. UTC arithmetic only avoids machine timezone conversion. */
export const minute = 60_000;
export const day = 1440 * minute;
export const slotDuration = 15 * minute;
export const searchDays = 42;
export const lastCivilSecond = Date.UTC(9999, 11, 31, 23, 59, 59);

export type WindowReason = "PAST" | "CUSTOMER_HOURS" | "OPERATOR_HOURS" | "OCCUPIED" |
	"DAILY_LIMIT" | "HOLIDAY" | "WEEKEND" | "DAY_LIMIT" | "MISSING_TIME_ZONE" | "MISSING_SHIFT";

export interface WindowResult {
	fallbackCount?: number;
	enabled: boolean;
	allowed: boolean;
	reason: WindowReason | null;
	offsetHours: number | null;
	customerAt: string | null;
	nextAt: string | null;
	nextCustomerAt: string | null;
}

export type BatchWindowResult = Pick<WindowResult, "enabled" | "allowed" | "reason" | "nextAt" | "fallbackCount"> & { offsets: number[] };
export const disabledBatchWindow: BatchWindowResult = {
	enabled: false, allowed: true, reason: null, nextAt: null, offsets: [],
};

export const disabledWindow: WindowResult = {
	enabled: false, allowed: true, reason: null, offsetHours: null,
	customerAt: null, nextAt: null, nextCustomerAt: null,
};

export interface Shift {
	start: number;
	end: number;
}

interface Calendar {
	now: number;
	requested: number;
	offsetHours: number | null;
	batch?: { offsets: number[]; count: number };
	shifts: Shift[];
	holidays: ReadonlySet<string>;
	saturday: boolean;
	sunday: boolean;
	dailyLimit: number;
	individualDaily?: { limit: number; counts: ReadonlyMap<number, number> };
	maxDays: number;
	appointments: number[];
	allowSharedStart?: boolean;
}

export function civilText(at: number): string {
	return new Date(at).toISOString().slice(0, 19);
}

export function civilTime(input: unknown): number {
	if (typeof input !== "string" || !/^[1-9]\d{3}-\d\d-\d\d[T ]\d\d:\d\d:\d\d$/.test(input))
		return NaN;
	const text = input.replace(" ", "T");
	const value = Date.parse(text + "Z");
	return Number.isFinite(value) && civilText(value) === text ? value : NaN;
}

export function enabledShifts(row: Record<string, unknown> | undefined): Shift[] {
	const shifts: Shift[] = [];
	function parse(value: unknown) {
		const text = String(value);
		return /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d$/.test(text)
			? Date.parse("1970-01-01T" + text + "Z") : NaN;
	}
	for (let i = 1; i <= 3; i++) {
		if (row?.[`HORARIO_${i}`] !== "SIM") continue;
		const start = parse(row[`ENTRADA_${i}`]);
		const end = parse(row[`SAIDA_${i}`]);
		if (!Number.isFinite(start) || !Number.isFinite(end) || start === end) continue;
		if (start < end) shifts.push({ start, end });
		else shifts.push({ start, end: day }, { start: 0, end });
	}
	return shifts;
}

function fits(at: number, shifts: Shift[]) {
	const time = ((at % day) + day) % day;
	return shifts.some(({ start, end }) => time >= start && time < end);
}

export function evaluateScheduleWindow(calendar: Calendar, suggest = true): WindowResult {
	const { offsetHours, shifts, requested, now } = calendar;
	const offset = (offsetHours ?? 0) * 60 * minute;
	const result: WindowResult = {
		enabled: true, allowed: false, reason: null, offsetHours,
		customerAt: offsetHours === null || requested + offset > lastCivilSecond ? null : civilText(requested + offset),
		nextAt: null, nextCustomerAt: null,
	};
	if (offsetHours === null) return { ...result, reason: "MISSING_TIME_ZONE" };
	if (!shifts.length) return { ...result, reason: "MISSING_SHIFT" };

	// A batch has one release time. Each recipient consumes one place in the daily cap.
	const recipients = calendar.batch?.count ?? 1;
	const offsets = calendar.batch?.offsets.map(hours => hours * 60 * minute) ?? [offset];
	const firstOffset = Math.min(0, ...offsets);
	const lastOffset = Math.max(0, ...offsets);
	const localHours = (at: number) => offsets.every(zone => fits(at + zone, shifts));
	const until = Math.min(calendar.maxDays > 0 ? now + calendar.maxDays * day : Infinity, lastCivilSecond - lastOffset);
	const counts = new Map<number, number>();
	const appointments = [...calendar.appointments].sort((a, b) => a - b);
	for (const at of appointments) {
		const date = Math.floor(at / day);
		counts.set(date, (counts.get(date) ?? 0) + 1);
	}
	// Probes move forward. Permanently skip only appointments whose interval has ended.
	let index = 0;
	const unavailable = new Map<number, WindowReason | null>();
	function dayReason(date: number): WindowReason | null {
		if (!unavailable.has(date)) {
			const weekday = new Date(date * day).getUTCDay();
			const closed = (weekday === 6 && !calendar.saturday) || (weekday === 0 && !calendar.sunday);
			unavailable.set(date, calendar.holidays.has(civilText(date * day).slice(0, 10)) ? "HOLIDAY" :
				closed ? "WEEKEND" : null);
		}
		return unavailable.get(date)!;
	}
	function reason(at: number, knownCommonHours = false): WindowReason | null {
		if (at <= now) return "PAST";
		if (at > until) return "DAY_LIMIT";
		const date = Math.floor(at / day);
		// Offsets are smaller than one day. Only the adjacent dates can differ.
		const closed = dayReason(date) ?? dayReason(Math.floor((at + firstOffset) / day))
			?? dayReason(Math.floor((at + lastOffset) / day));
		if (closed) return closed;
		if (calendar.dailyLimit > 0 && (counts.get(date) ?? 0) + recipients > calendar.dailyLimit) return "DAILY_LIMIT";
		if (calendar.individualDaily && (calendar.individualDaily.counts.get(date) ?? 0) + recipients > calendar.individualDaily.limit)
			return "DAILY_LIMIT";
		if (!knownCommonHours && !fits(at, shifts)) return "OPERATOR_HOURS";
		// The Delphi reference uses the operator's shift as the customer's local calling window.
		if (!knownCommonHours && !localHours(at)) return "CUSTOMER_HOURS";
		while (index < appointments.length && appointments[index]! + slotDuration <= at) index++;
		// Calls released together use queue priority. A different start still needs the full interval.
		let candidate = index;
		if (calendar.allowSharedStart) {
			while (appointments[candidate] === at) candidate++;
		}
		return candidate < appointments.length && appointments[candidate]! < at + slotDuration ? "OCCUPIED" : null;
	}

	result.reason = reason(requested);
	result.allowed = result.reason === null;
	if (result.allowed || !suggest || (calendar.dailyLimit > 0 && recipients > calendar.dailyLimit) ||
		(calendar.individualDaily && recipients > calendar.individualDaily.limit)) return result;
	const first = Math.max(now, requested);
	const last = Math.min(until, first + searchDays * day);
	// The same local shifts repeat. Compute their minute intersection once, even when it is empty.
	const possible: number[] = [];
	for (let t = 0; t < day; t += minute) {
		if (fits(t, shifts) && localHours(t)) possible.push(t);
	}
	for (let start = Math.floor(first / day) * day; start <= last; start += day) {
		for (const t of possible) {
			const at = start + t;
			if (at <= first || at > last || reason(at, true)) continue;
			result.nextAt = civilText(at);
			result.nextCustomerAt = civilText(at + offset);
			return result;
		}
	}
	return result;
}
