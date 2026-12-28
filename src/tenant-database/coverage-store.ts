import { queueStorage, reservationStorageAvailable } from "../telephony-runtime/queue-reservation-store";
import { temporaryOpenCalls, temporaryScheduleTable } from "./schedule-temporary";
import { coverageTables, automaticAvailable } from "./coverage-config";
import { fail, marks, type Action, type AppointmentScope, type Command, type Rule } from "./coverage-command";
import type { TenantTransaction as Tx } from "./transaction";

export interface Context {
	tx: Tx;
	actorId: number | null;
	actorName: string;
	sector: number | null;
	now: string;
}
export interface Settings {
	rule: Rule;
	revision: number;
}
export interface Appointment {
	id: number;
	customerId: number;
	customerName: string;
	tradeName: string | null;
	city: string | null;
	state: string | null;
	phone: string | null;
	ownerId: number | null;
	ownerName: string | null;
	campaignId: number;
	campaignName: string;
	scheduledAt: string;
	late: number;
}
export type Row = Record<string, unknown>;
export const lock = " LOCK IN SHARE MODE";
export const ts = "@inpulse_crm_transfer_at";
export const appointmentColumns = `cc.CODIGO AS id,cli.CODIGO AS customerId,COALESCE(NULLIF(CONVERT(TRIM(cli.RAZAO) USING utf8mb4),''),NULLIF(CONVERT(TRIM(cli.FANTASIA) USING utf8mb4),''),'Nome indisponível') AS customerName,
 cli.FANTASIA AS tradeName,cli.CIDADE AS city,cli.ESTADO AS state,
 CASE WHEN TRIM(cli.FONE1) REGEXP '^[0-9]{8,9}$' AND cli.AREA1 BETWEEN 11 AND 99
  THEN CONCAT('(',cli.AREA1,') ',LEFT(TRIM(cli.FONE1),LENGTH(TRIM(cli.FONE1))-4),'-',RIGHT(TRIM(cli.FONE1),4))
  WHEN TRIM(cli.FONE1) REGEXP '^[0-9]{10,11}$'
  THEN CONCAT('(',LEFT(TRIM(cli.FONE1),2),') ',SUBSTRING(TRIM(cli.FONE1),3,LENGTH(TRIM(cli.FONE1))-6),'-',RIGHT(TRIM(cli.FONE1),4))
  ELSE NULLIF(TRIM(cli.FONE1),'') END AS phone,
 cli.OPERADOR AS ownerId,CASE WHEN cli.OPERADOR=-2 THEN 'Representante' WHEN COALESCE(cli.OPERADOR,0)<=0 THEN NULL
  ELSE COALESCE(NULLIF(CONVERT(TRIM(owner.NOME) USING utf8mb4),''),'Nome indisponível') END AS ownerName,
 cc.CAMPANHA AS campaignId,COALESCE(NULLIF(CONVERT(TRIM(ca.NOME) USING utf8mb4),''),IF(COALESCE(cc.CAMPANHA,0)=0,'Sem campanha','Nome indisponível')) AS campaignName,
 CAST(cc.DT_AGENDAMENTO AS CHAR) AS scheduledAt,cc.DT_AGENDAMENTO < ${ts} AS late`;
export const appointmentFrom = `FROM campanhas_clientes cc JOIN clientes cli ON cli.CODIGO=cc.CLIENTE
 LEFT JOIN operadores owner ON owner.CODIGO=cli.OPERADOR LEFT JOIN campanhas ca ON ca.CODIGO=cc.CAMPANHA`;

export async function context(tx: Tx, input?: Command): Promise<Context> {
	const [clock] = await tx.execute<{ now: string }[]>(`SELECT CAST(${ts} AS CHAR) AS now`);
	if (!clock?.now) return fail("UNAVAILABLE");
	if (!input) return { tx, now: clock.now, actorId: null, actorName: "Devolução automática", sector: null };
	const scoped = tx.tenant === "nunes";
	const [actor] = await tx.execute<{ name: string; sector: number }[]>(
		`SELECT NOME AS name,${scoped ? "SETOR" : "NULL"} AS sector
 FROM operadores WHERE CODIGO=? AND ATIVO='SIM' AND NIVEL='ADMIN' LOCK IN SHARE MODE`,
		[input.actorId],
	);
	if (!actor || (scoped && (!input.sectorId || Number(actor.sector) !== input.sectorId)))
		return fail("FORBIDDEN");
	return {
		tx,
		now: clock.now,
		actorId: input.actorId,
		actorName: actor.name?.trim() || "Nome indisponível",
		sector: scoped && input.sectorId !== 3 ? input.sectorId : null,
	};
}

export async function checkWrites(tx: Tx) {
	const [trigger] = await tx.execute<unknown[]>(
		`SELECT 1 FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE()
 AND ((EVENT_OBJECT_TABLE='campanhas_clientes' AND EVENT_MANIPULATION='UPDATE')
 OR EVENT_OBJECT_TABLE IN (${marks(coverageTables)})) LIMIT 1`,
		coverageTables,
	);
	if (trigger) fail("UNAVAILABLE");
}

export async function settings(tx: Tx, writing = false) {
	const [value] = await tx.execute<Settings[]>(
		"SELECT rule,revision FROM crm_schedule_coverage_settings WHERE id=1" +
			(writing ? " FOR UPDATE" : lock),
	);
	if (!value || !["company", "preserve"].includes(value.rule)) return fail("UNAVAILABLE");
	return value;
}

export async function updateSettings(ctx: Context, input: Action<"settings">) {
	const old = await settings(ctx.tx, true);
	if (old.revision !== input.revision) return fail("CHANGED");
	if (old.rule === input.rule) return old;
	await ctx.tx.execute("UPDATE crm_schedule_coverage_settings SET revision=revision+1,rule=? WHERE id=1", [
		input.rule,
	]);
	await ctx.tx.execute(
		`INSERT INTO crm_schedule_coverage_events(actor_id,actor_name,kind,occurred_at,before_value,after_value)
 VALUES (?,?,'settings',${ts},?,?)`,
		[ctx.actorId, ctx.actorName, old.rule, input.rule],
	);
	return { rule: input.rule, revision: old.revision + 1 };
}

export async function options({ tx, sector, now }: Context) {
	const scope = sector ? " WHERE SETOR=?" : "";
	const rows = await tx.execute<{ id: number; name: string; eligible: number }[]>(
		`SELECT CODIGO AS id,
 COALESCE(NULLIF(CONVERT(TRIM(NOME) USING utf8mb4),''),'Nome indisponível') AS name,
 ATIVO='SIM' AND NIVEL IN ('ATIVO','AMBOS','ADMIN') AS eligible FROM operadores${scope} ORDER BY name,CODIGO`,
		sector ? [sector] : [],
	);
	const campaigns = await tx.execute<{ id: number; name: string }[]>(
		"SELECT CODIGO AS id,COALESCE(NULLIF(CONVERT(TRIM(NOME) USING utf8mb4),''),'Nome indisponível') AS name FROM campanhas ORDER BY name,CODIGO",
	);
	const person = ({ id, name }: { id: number; name: string }) => ({ id, name });
	return {
		sources: rows.filter((r) => r.id > 0).map(person),
		operators: rows.filter((r) => r.id > 0 && Number(r.eligible) === 1).map(person),
		campaigns,
		now,
		settings: await settings(tx),
		automaticEnabled: automaticAvailable(tx.tenant),
	};
}

export function appointmentScope({ sector }: Context, input: AppointmentScope) {
	const clauses = ["cc.OPERADOR=?", "cc.CONCLUIDO='NAO'", "cc.DT_AGENDAMENTO IS NOT NULL"];
	const values: unknown[] = [input.sourceId];
	if (sector) {
		clauses.push(
			"cli.SETOR=?",
			"EXISTS (SELECT 1 FROM operadores src WHERE src.CODIGO=cc.OPERADOR AND src.SETOR=?)",
		);
		values.push(sector, sector);
	}
	if (input.campaignId) {
		clauses.push("cc.CAMPANHA=?");
		values.push(input.campaignId);
	}
	if (input.customerIds) {
		clauses.push(`cc.CLIENTE IN (${marks(input.customerIds)})`);
		values.push(...input.customerIds);
	}
	const earlier =
		!input.lateOnly && input.from
			? {
					where: clauses.join(" AND ") + " AND cc.DT_AGENDAMENTO<? AND cc.DT_AGENDAMENTO<" + ts,
					values: [...values, input.from],
				}
			: null;
	if (input.lateOnly) clauses.push("cc.DT_AGENDAMENTO<" + ts);
	else {
		if (input.from) {
			clauses.push("cc.DT_AGENDAMENTO>=?");
			values.push(input.from);
		}
		if (input.to) {
			clauses.push("cc.DT_AGENDAMENTO<=?");
			values.push(input.to + " 23:59:59");
		}
	}
	return { clauses, values, earlier };
}

export async function list(ctx: Context, input: Action<"list">) {
	const { tx } = ctx;
	const { clauses, values, earlier } = appointmentScope(ctx, input);
	const where = appointmentFrom + " WHERE " + clauses.join(" AND ");
	let earlierLate = 0;
	if (earlier) {
		const [row] = await tx.execute<{ n: number }[]>(
			`SELECT COUNT(*) AS n ${appointmentFrom} WHERE ${earlier.where}`,
			earlier.values,
		);
		earlierLate = Number(row?.n ?? 0);
	}
	const [total] = await tx.execute<{ n: number }[]>("SELECT COUNT(*) AS n " + where, values);
	const items = await tx.execute<Appointment[]>(
		`SELECT ${appointmentColumns} ${where} ORDER BY cc.DT_AGENDAMENTO,cc.CODIGO LIMIT 50 OFFSET ${(input.page - 1) * 50}`,
		values,
	);
	return {
		items: items.map((r) => ({ ...r, late: Number(r.late) === 1 })),
		total: Number(total?.n ?? 0),
		earlierLate,
	};
}

export async function busySchedules(tx: Tx, ids: number[], writing: boolean, active: number[] = []) {
	const busy = new Set(active);
	if (!ids.length) return busy;
	const suffix = writing ? lock : "";
	if (await reservationStorageAvailable(tx)) {
		const claims = await tx.execute<{ id: number }[]>(
			`SELECT schedule_id AS id FROM ${queueStorage(tx.tenant).reservations} WHERE schedule_id IN (${marks(ids)})${suffix}`,
			ids,
		);
		for (const r of claims) busy.add(Number(r.id));
	}
	for (const id of await temporaryOpenCalls(tx, ids, suffix)) busy.add(id);
	return busy;
}

export async function otherValidity(tx: Tx, ids: number[], writing: boolean) {
	const temporary = temporaryScheduleTable(tx.tenant);
	const tables = await tx.execute<{ name: string; engine: string }[]>(
		"SELECT TABLE_NAME AS name,ENGINE AS engine FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (?,?)",
		[temporary, "campanhas_clientes_validade"],
	);
	const result = new Set<number>();
	for (const table of tables) {
		if (table.engine !== "InnoDB") return fail("UNAVAILABLE");
		const [field, filter] =
			table.name === temporary
				? ["schedule_id", "status IN ('active','review')"]
				: ["codigo_campanhaclientes", "COALESCE(FLG_PROCESSADO,'N')<>'S'"];
		const rows = await tx.execute<{ id: number }[]>(
			`SELECT ${field} AS id FROM ${table.name} WHERE ${field} IN (${marks(ids)}) AND ${filter}${writing ? lock : ""}`,
			ids,
		);
		for (const row of rows) result.add(Number(row.id));
	}
	return result;
}
