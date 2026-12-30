import { fail, marks, type Transfer } from "./coverage-command";
import {
	appointmentColumns,
	appointmentFrom,
	busySchedules,
	otherValidity,
	lock,
	type Appointment,
	type Context,
	type Row,
} from "./coverage-store";
import { scheduleIsBusy } from "./schedule-temporary";
import { publicAvailable, readPublicOperators } from "./schedule-batch";
import { operatorScheduleCountsForDays, operatorScheduleLimits } from "./operator-schedule-limit";
import { customerOffsetSql } from "./schedule-window";
import {
	civilTime,
	civilText,
	day,
	slotDuration,
	enabledShifts,
	evaluateScheduleWindow,
	type WindowReason,
} from "./schedule-window-rules";

const labels: Record<WindowReason, string> = {
	PAST: "Horário vencido",
	CUSTOMER_HOURS: "Fora do horário local do cliente",
	OPERATOR_HOURS: "Fora do turno",
	OCCUPIED: "Conflito de horário",
	DAILY_LIMIT: "Limite diário atingido",
	HOLIDAY: "Feriado",
	WEEKEND: "Dia sem expediente",
	DAY_LIMIT: "Fora do período permitido",
	MISSING_TIME_ZONE: "Localidade sem fuso definido",
	MISSING_SHIFT: "Operador sem turno disponível",
};
type Candidate = Appointment & {
	operator: number;
	customerActive: string;
	pending: string;
	paused: string;
	publicPaused: string;
	scheduledPhone: string;
	offsetHours: number | null;
	sector?: number;
	OPERADOR_LIGACAO: number;
	startedAt: string;
	finishedAt: string;
};
export type Snapshot = {
	id: number;
	customerId: number;
	campaignId: number;
	scheduledAt: string;
	destinationId: number | null;
	reason: string | null;
};
export interface Assignment extends Omit<Appointment, "late"> {
	late: boolean;
	destinationId: number | null;
	destinationName: string | null;
	reason: string | null;
}
interface Load {
	day: string;
	operatorId: number;
	operatorName: string;
	before: number;
	added: number;
}
const yes = (v: unknown) => v === "SIM" || v === "S";
const operatorName = (op: Row) => String(op["operatorName"] ?? "").trim() || "Nome indisponível";
const dayText = (at: number) => civilText(at).slice(0, 10);

async function calendar(ctx: Context, scheduledDays: string[], operators: Map<number, Row>, writing: boolean) {
	const now = civilTime(ctx.now),
		today = ctx.now.slice(0, 10),
		suffix = writing ? lock : "";
	// Overdue work contributes to today's load, but the individual cap follows
	// the actual CRM date, which does not change when a call is transferred.
	const days = [...new Set(scheduledDays.map((date) => (date < today ? today : date)))];
	const from = civilTime((days[0] ?? today) + " 00:00:00"),
		until = civilTime((days.at(-1) ?? today) + " 00:00:00") + day;
	const [parameters] = await ctx.tx.execute<
		Row[]
	>(`SELECT AGENDA_SABADO,AGENDA_DOMINGO,AGENDA_FERIADO,BLOQ_LIMITE_AGENDAMENTO_DIA,LIMITE_AGENDAMENTO_DIA
 FROM parametros ORDER BY CODIGO LIMIT 1${suffix}`);
	if (!parameters) return fail("UNAVAILABLE");
	const limit = yes(parameters["BLOQ_LIMITE_AGENDAMENTO_DIA"])
		? Number(parameters["LIMITE_AGENDAMENTO_DIA"])
		: 0;
	const holidays = new Set<string>();
	if (!yes(parameters["AGENDA_FERIADO"])) {
		for (const row of await ctx.tx.execute<{ date: string }[]>(
			`SELECT CAST(DATA AS CHAR) AS date FROM feriados
   WHERE DATA BETWEEN ? AND ?${suffix}`,
			[dayText(from - day), dayText(until)],
		))
			holidays.add(row.date);
	}
	const appointments = new Map<number, number[]>(),
		loads = new Map<string, Load>();
	for (const [id, op] of operators) {
		appointments.set(id, []);
		for (const date of days)
			loads.set(id + "/" + date, {
				day: date,
				operatorId: id,
				operatorName: operatorName(op),
				before: 0,
				added: 0,
			});
	}
	const ids = [...operators.keys()];
	const limits = await operatorScheduleLimits(ctx.tx, ids, writing);
	const counts = await operatorScheduleCountsForDays(ctx.tx, [...limits.keys()], scheduledDays, writing);
	for (const id of limits.keys()) if (!counts.has(id)) counts.set(id, new Map());
	if (ids.length && days.length) {
		const rows = await ctx.tx.execute<{ id: number; at: string }[]>(
			`SELECT OPERADOR AS id,CAST(DT_AGENDAMENTO AS CHAR) AS at
   FROM campanhas_clientes WHERE OPERADOR IN (${marks(ids)}) AND (CONCLUIDO='NAO' OR CONCLUIDO IS NULL)
   AND DT_AGENDAMENTO BETWEEN ? AND ? LIMIT 30001${suffix}`,
			[
				...ids,
				civilText(from - slotDuration).replace("T", " "),
				civilText(until + slotDuration).replace("T", " "),
			],
		);
		if (rows.length > 30000) return fail("UNAVAILABLE");
		for (const row of rows) {
			const at = civilTime(row.at);
			if (!Number.isFinite(at)) continue;
			appointments.get(Number(row.id))?.push(at);
			const load = loads.get(row.id + "/" + dayText(at));
			if (load) load.before++;
		}
		if (days.includes(today)) {
			const past = await ctx.tx.execute<{ id: number; n: number }[]>(
				`SELECT OPERADOR AS id,COUNT(*) AS n FROM campanhas_clientes
    WHERE OPERADOR IN (${marks(ids)}) AND CONCLUIDO='NAO' AND DT_AGENDAMENTO<? GROUP BY OPERADOR${suffix}`,
				[...ids, today],
			);
			for (const row of past) loads.get(row.id + "/" + today)!.before += Number(row.n);
		}
	}
	const additions = new Map<number, number>();
	return {
		loads: [...loads.values()],
		cost(id: number, date: string, strategy: Transfer["strategy"]) {
			const row = loads.get(id + "/" + date)!;
			return strategy === "equal" ? (additions.get(id) ?? 0) : row.added + row.before;
		},
		allocate(id: number, date: string, when: number) {
			loads.get(id + "/" + date)!.added++;
			additions.set(id, (additions.get(id) ?? 0) + 1);
			const daily = counts.get(id);
			const dateKey = Math.floor(when / day);
			if (daily) daily.set(dateKey, (daily.get(dateKey) ?? 0) + 1);
			if (when > now) appointments.get(id)!.push(when);
		},
		reason(row: Row, when: number, offset: number | null, id?: number): string | null {
			const date = dayText(Math.max(when, now));
			const load = id ? loads.get(id + "/" + date) : undefined;
			if (load && limit > 0 && load.before + load.added >= limit) return labels.DAILY_LIMIT;
			if (id) {
				const individual = limits.get(id);
				if (individual && (counts.get(id)?.get(Math.floor(when / day)) ?? 0) >= individual)
					return labels.DAILY_LIMIT;
			}
			const shifts = enabledShifts(row);
			if (!shifts.length) return labels.MISSING_SHIFT;
			// A late commitment consumes one place today, but no new time slot.
			if (when <= now) return null;
			const current = id ? (appointments.get(id) ?? []) : [];
			const result = evaluateScheduleWindow(
				{
					now,
					requested: when,
					offsetHours: offset ?? 0,
					shifts,
					holidays,
					saturday: yes(parameters["AGENDA_SABADO"]),
					sunday: yes(parameters["AGENDA_DOMINGO"]),
					dailyLimit: 0,
					maxDays: 0,
					allowSharedStart: true,
					appointments: current.filter((t) => Math.abs(t - when) < slotDuration),
				},
				false,
			);
			return result.reason ? labels[result.reason] : null;
		},
	};
}

export async function distribute(ctx: Context, input: Transfer, original?: Snapshot[]) {
	const { tx, sector, now } = ctx,
		writing = original !== undefined;
	const ids = input.items.map((item) => item.id).sort((a, b) => a - b);
	const operatorIds = [input.sourceId, ...input.operatorIds].sort((a, b) => a - b);
	const operators = await tx.execute<Row[]>(
		`SELECT o.CODIGO AS operatorId,o.NOME AS operatorName,o.ATIVO AS active,o.NIVEL AS level,h.*
 FROM operadores o LEFT JOIN horarios h ON h.CODIGO=o.HORARIO WHERE o.CODIGO IN (${marks(operatorIds)})
 ${sector ? "AND o.SETOR=?" : ""} ORDER BY o.CODIGO${writing ? " FOR UPDATE" : ""}`,
		sector ? [...operatorIds, sector] : operatorIds,
	);
	const source = operators.find((o) => Number(o["operatorId"]) === input.sourceId);
	if (!source) return fail("FORBIDDEN");
	const targets = new Map(
		operators
			.filter(
				(o) =>
					Number(o["operatorId"]) !== input.sourceId &&
					o["active"] === "SIM" &&
					["ADMIN", "AMBOS", "ATIVO"].includes(String(o["level"])),
			)
			.map((o) => [Number(o["operatorId"]), o]),
	);
	const offset = await customerOffsetSql(tx);
	const candidates = await tx.execute<Candidate[]>(
		`SELECT ${appointmentColumns},cc.OPERADOR AS operator,cli.ATIVO AS customerActive,
  cc.CONCLUIDO AS pending,ca.PAUSADA AS paused,ca.PAUSAR_AG_PUBLICA AS publicPaused,cc.FONE1 AS scheduledPhone,
  cc.OPERADOR_LIGACAO,CAST(cc.DATA_HORA_LIG AS CHAR) AS startedAt,CAST(cc.DATA_HORA_FIM AS CHAR) AS finishedAt,
  ${offset} AS offsetHours ${appointmentFrom} WHERE cc.CODIGO IN (${marks(ids)}) AND cc.OPERADOR=? ${sector ? "AND cli.SETOR=?" : ""}
  ORDER BY cc.CODIGO${writing ? " FOR UPDATE" : ""}`,
		sector ? [...ids, input.sourceId, sector] : [...ids, input.sourceId],
	);
	// A saved selection is only a precondition. Neither its customer nor its
	// destination may override the live ownership or the administrator's scope.
	const expected = new Map(input.items.map((item) => [item.id, item.expectedCustomerId]));
	const reassigned = new Set<number>();
	const data = candidates.filter((row) => {
		const customer = expected.get(row.id);
		if (customer === undefined || customer === row.customerId) return true;
		reassigned.add(row.id);
		return false;
	});
	const busy = await busySchedules(tx, ids, writing, input.activeScheduleIds);
	const other = await otherValidity(tx, ids, writing);
	const pinned = new Map(original?.map((item) => [item.id, item]));
	const manual = new Map(input.items.map((i) => [i.id, i.destinationId]));
	const isPublic = (id: number) => input.strategy === "public" || manual.get(id) === 0;
	const publicIds = data.filter((r) => isPublic(r.id)).map((r) => r.id);
	const available = publicIds.length > 0 && (await publicAvailable(tx, !!sector));
	const pool = available
		? await readPublicOperators(tx, publicIds, now, writing ? lock : "", true, input.sourceId)
		: new Map<number, Row[]>();
	const days = [
		...new Set(
			data
				.filter((r) => Number.isFinite(civilTime(r.scheduledAt)))
				.map((r) => r.scheduledAt.slice(0, 10)),
		),
	].sort();
	const cal = await calendar(ctx, days, targets, writing);
	// A stale selection should not hide the other valid rows or disclose an unauthorized customer.
	const visible = new Set(data.filter((row) => row.operator === input.sourceId).map((row) => row.id));
	const items: Assignment[] = ids
		.filter((id) => !visible.has(id))
		.map((id) => ({
			id,
			customerId: 0,
			customerName: "Agendamento indisponível",
			tradeName: null,
			city: null,
			state: null,
			phone: null,
			ownerId: null,
			ownerName: null,
			campaignId: 0,
			campaignName: "Indisponível",
			scheduledAt: "",
			late: false,
			destinationId: null,
			destinationName: null,
			reason: reassigned.has(id)
				? "O cliente do agendamento mudou. Retire o item da seleção e marque-o novamente."
				: "O agendamento não está mais disponível para esta origem.",
		}));
	// Reserve explicit choices first. A changed preview can never silently move a row to a different operator.
	data.sort(
		(a, b) =>
			Number(manual.has(b.id) && manual.get(b.id) !== undefined) -
				Number(manual.has(a.id) && manual.get(a.id) !== undefined) ||
			String(a.scheduledAt).localeCompare(String(b.scheduledAt)) ||
			a.id - b.id,
	);
	for (const row of data) {
		if (!visible.has(row.id)) continue;
		const {
			operator,
			customerActive,
			pending,
			paused,
			publicPaused,
			scheduledPhone,
			offsetHours,
			OPERADOR_LIGACAO,
			startedAt,
			finishedAt,
			...appointment
		} = row;
		const before = pinned.get(row.id),
			when = civilTime(row.scheduledAt),
			date = row.scheduledAt < now ? now.slice(0, 10) : String(row.scheduledAt).slice(0, 10);
		let reason: string | null = null,
			destinationId: number | null = null,
			destinationName: string | null = null;
		if (
			writing &&
			(!before ||
				before.reason ||
				row.customerId !== before.customerId ||
				row.campaignId !== before.campaignId ||
				row.scheduledAt !== before.scheduledAt)
		)
			reason = before?.reason ?? "O agendamento mudou desde a prévia.";
		else if (busy.has(row.id)) reason = "Ligação reservada ou em atendimento.";
		else if (operator !== input.sourceId || pending !== "NAO")
			reason = "O agendamento já foi atendido ou repassado.";
		else if (scheduleIsBusy({ OPERADOR_LIGACAO, startedAt, finishedAt }))
			reason = "Ligação em andamento.";
		else if (other.has(row.id)) reason = "Já existe um reagendamento temporário em vigor.";
		else if (!Number.isFinite(when)) reason = "Data ou hora indisponível.";
		else if (customerActive !== "SIM") reason = "Cliente inativo.";
		else if (paused !== "NAO") reason = "Campanha pausada ou indisponível.";
		else if (String(scheduledPhone ?? "").trim().length < 10)
			reason = "Telefone do agendamento indisponível.";
		else if (isPublic(row.id)) {
			if (!available || yes(publicPaused)) reason = "Agenda Pública indisponível nesta campanha.";
			else if (!(pool.get(row.id) ?? []).some((shift) => !cal.reason(shift, when, Number(offsetHours))))
				reason = "Nenhum outro operador habilitado na Agenda Pública neste horário.";
			else {
				destinationId = 0;
				destinationName = "Agenda Pública";
			}
		} else {
			const fixed = before?.destinationId ?? manual.get(row.id);
			const candidates =
				fixed !== undefined
					? [fixed]
					: [...targets.keys()].sort(
							(a, b) =>
								cal.cost(a, date, input.strategy) - cal.cost(b, date, input.strategy) ||
								a - b,
						);
			reason = "Operador indisponível.";
			for (const id of candidates) {
				const op = targets.get(id);
				if (!op) continue;
				const blocked = cal.reason(op, when, Number(offsetHours), id);
				if (!blocked) {
					reason = null;
					destinationId = id;
					destinationName = operatorName(op);
					cal.allocate(id, date, when);
					break;
				}
				if (reason !== labels.DAILY_LIMIT) reason = blocked;
			}
		}
		items.push({ ...appointment, late: Number(row.late) === 1, destinationId, destinationName, reason });
	}
	items.sort((a, b) => String(a.scheduledAt).localeCompare(String(b.scheduledAt)) || a.id - b.id);
	return { sourceName: operatorName(source), items, loads: cal.loads };
}
