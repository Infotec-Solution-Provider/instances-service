import { createHash } from "node:crypto";
import { reconcileCoverage } from "../tenant-database/coverage-hooks";
import { TenantDatabaseError } from "../tenant-database/error";
import type { TenantTransaction } from "../tenant-database/transaction";
import {
	classifyCampaignUpdate,
	classifyMissingCampaign,
	type LegacyCampaignType,
} from "./classification";
import {
	applyRefidelization,
	planRefidelization,
	type FidelityChange,
} from "./refidelize";

export const repairOperation = "crm.campaign.repair";
type Routine = "include" | "update" | "refidelize";
type Command = {
	operation: typeof repairOperation;
	routine: Routine;
	customerId: number;
	actorId: number;
	revision?: string;
};
type Campaign = { id: number; name: string; unit: number; type: string };
type Change = {
	scheduleId: number | null;
	from: Campaign | null;
	to: Campaign;
};
type Periods = { recent: number | null; old: number | null };
type Customer = {
	id: number;
	name: string;
	operator: number | null;
	unit: number | null;
	origin: number | null;
	days: string | number | null;
	purchase: string | null;
	phone: string | null;
	sector: number | null;
};
type Pending = { id: number; campaign: number | null };
const maxChanges = 25;

export function parseRepair(value: unknown): Command {
	const validId = (id: unknown) =>
		typeof id === "number" &&
		Number.isInteger(id) &&
		id > 0 &&
		id <= 2147483647;
	if (!value || typeof value !== "object" || Array.isArray(value))
		throw new TenantDatabaseError("TENANT_TRANSACTION_INVALID_REQUEST");
	const input = value as Record<string, unknown>;
	if (
		Object.keys(input).some(
			(key) =>
				![
					"operation",
					"routine",
					"customerId",
					"actorId",
					"revision",
				].includes(key),
		) ||
		input["operation"] !== repairOperation ||
		!["include", "update", "refidelize"].includes(
			String(input["routine"]),
		) ||
		typeof input["routine"] !== "string" ||
		!validId(input["customerId"]) ||
		!validId(input["actorId"]) ||
		(input["revision"] !== undefined &&
			(typeof input["revision"] !== "string" ||
				!/^[0-9a-f]{64}$/.test(input["revision"])))
	)
		throw new TenantDatabaseError("TENANT_TRANSACTION_INVALID_REQUEST");
	return input as Command;
}

export function repairTables(routine: Routine): string[] {
	const common = [
		"operadores",
		"clientes",
		"parametros",
		"campanhas_clientes",
		"campanhas_clientes_log",
		"campanhas",
	];
	if (routine === "refidelize")
		return [
			...common,
			"resultados",
			"telephony_calls",
			"fidelizacoes",
			"transferencia_clientes",
			"transferencia_clientes_itens",
		];
	return [
		...common,
		...(routine === "include"
			? ["resultados", "fones_campanha_cli"]
			: ["unidades", "telephony_calls"]),
	];
}

export async function runCampaignRepair(
	tx: TenantTransaction,
	command: Command,
) {
	const { actorId, customerId, routine } = command;
	const sectorColumn = tx.tenant === "nunes" ? "SETOR" : "NULL";
	const actor = (
		await tx.execute<
			{ active: string; role: string; sector: number | null }[]
		>(
			`SELECT ATIVO AS active,NIVEL AS role,${sectorColumn} AS sector FROM operadores WHERE CODIGO=? FOR UPDATE`,
			[actorId],
		)
	)[0];
	if (actor?.active !== "SIM" || actor.role !== "ADMIN")
		throw new TenantDatabaseError("TENANT_CAMPAIGN_REPAIR_FORBIDDEN");

	const customer = (
		await tx.execute<Customer[]>(
			`SELECT CODIGO AS id,RAZAO AS name,OPERADOR AS operator,COD_UNIDADE AS unit,ORIGEM AS origin,DATA_ULT_COMPRA AS purchase,DATEDIFF(@inpulse_crm_transfer_at,DATA_ULT_COMPRA) AS days,CONCAT(AREA1,FONE1) AS phone,${sectorColumn} AS sector FROM clientes WHERE CODIGO=? FOR UPDATE`,
			[customerId],
		)
	)[0];
	if (!customer)
		throw new TenantDatabaseError("TENANT_CAMPAIGN_REPAIR_NOT_FOUND");
	if (
		tx.tenant === "nunes" &&
		(!actor.sector ||
			(actor.sector !== 3 && actor.sector !== customer.sector))
	)
		throw new TenantDatabaseError("TENANT_CAMPAIGN_REPAIR_NOT_FOUND");
	const changes: Change[] = [];
	let fidelityChanges: FidelityChange[] = [];
	const issues: string[] = [];
	const phones: string[] = [];
	let agenda = 1;
	const destination = async (unit: number, type: LegacyCampaignType) => {
		const rows = await tx.execute<Campaign[]>(
			"SELECT CODIGO AS id,NOME AS name,UNIDADE AS unit,TIPO AS type FROM campanhas WHERE UNIDADE=? AND TIPO=? ORDER BY CODIGO LIMIT 2 FOR UPDATE",
			[unit, type],
		);
		if (rows.length !== 1) {
			issues.push(
				rows.length ? "AMBIGUOUS_CAMPAIGN" : "MISSING_CAMPAIGN",
			);
			return undefined;
		}
		return rows[0];
	};
	const classify = (
		periods: Periods | undefined,
		rule: typeof classifyMissingCampaign,
	) => {
		if (customer.purchase === null) return "PROSPE";
		if (
			customer.days === null ||
			periods?.recent == null ||
			periods.old == null
		) {
			issues.push("INVALID_PERIODS");
			return undefined;
		}
		try {
			return rule(Number(customer.days), periods.recent, periods.old);
		} catch (error) {
			if (!(error instanceof RangeError)) throw error;
			issues.push("INVALID_PERIODS");
			return undefined;
		}
	};
	const unitId = customer.unit;
	if (routine === "refidelize") {
		const plan = await planRefidelization(
			tx,
			customerId,
			unitId,
			maxChanges,
		);
		fidelityChanges = plan.changes;
		issues.push(...plan.issues);
	} else if (unitId === null || unitId < 1) {
		issues.push("MISSING_UNIT");
	} else {
		const pending = await tx.execute<Pending[]>(
			`SELECT CODIGO AS id,CAMPANHA AS campaign FROM campanhas_clientes WHERE CLIENTE=? AND CONCLUIDO='NAO' ORDER BY CODIGO LIMIT ${routine === "include" ? 1 : maxChanges + 1} FOR UPDATE`,
			[customerId],
		);
		if (routine === "include") {
			if (pending.length) issues.push("ALREADY_PENDING");
			else if (
				(
					await tx.execute<unknown[]>(
						"SELECT cc.CODIGO FROM campanhas_clientes cc INNER JOIN resultados r ON r.CODIGO=cc.RESULTADO WHERE cc.CLIENTE=? AND r.COD_ACAO=6 LIMIT 1 FOR UPDATE",
						[customerId],
					)
				).length
			)
				issues.push("EXCLUDED_RESULT");
			else {
				const rows = await tx.execute<{ phone: string | null }[]>(
					"SELECT FONE AS phone FROM fones_campanha_cli WHERE CLIENTE=? ORDER BY CODIGO LIMIT 3 FOR UPDATE",
					[customerId],
				);
				phones.push(
					...(rows.length
						? rows.map((row) => row.phone ?? "")
						: [customer.phone ?? ""]),
				);
				if (!phones.some((phone) => phone.trim()))
					issues.push("NO_PHONE");
				if (phones.some((phone) => phone.length > 12))
					issues.push("INVALID_PHONE");
				const params = await tx.execute<Periods[]>(
					"SELECT INATIVOS_RECENTES AS recent,INATIVOS_ANTIGOS AS old FROM parametros ORDER BY CODIGO LIMIT 2 FOR UPDATE",
				);
				const type = classify(
					params.length === 1 ? params[0] : undefined,
					classifyMissingCampaign,
				);
				const target = type && (await destination(unitId, type));
				if (target)
					changes.push({ scheduleId: null, from: null, to: target });
				if (customer.origin === 2) agenda = -1;
				if (customer.origin === 3) agenda = -2;
			}
		} else if (pending.length > maxChanges) {
			issues.push("TOO_MANY_SCHEDULES");
		} else if (pending.length) {
			const periods = (
				await tx.execute<Periods[]>(
					"SELECT INATIVOS_RECENTES AS recent,INATIVOS_ANTIGOS AS old FROM unidades WHERE CODIGO=? FOR UPDATE",
					[unitId],
				)
			)[0];
			if (!periods) issues.push("MISSING_UNIT");
			const type = periods && classify(periods, classifyCampaignUpdate);
			const targets = new Map<number, Campaign | undefined>();
			for (const row of pending) {
				if (!type) break;
				const from = (
					await tx.execute<Campaign[]>(
						"SELECT CODIGO AS id,NOME AS name,UNIDADE AS unit,TIPO AS type FROM campanhas WHERE CODIGO=? FOR UPDATE",
						[row.campaign],
					)
				)[0];
				if (!from?.unit) {
					issues.push("MISSING_CURRENT_CAMPAIGN");
					continue;
				}
				if (!targets.has(from.unit))
					targets.set(from.unit, await destination(from.unit, type));
				const to = targets.get(from.unit);
				if (to && from.id !== to.id)
					changes.push({ scheduleId: row.id, from, to });
			}
		}
	}
	const changedSchedules = [...changes, ...fidelityChanges].flatMap(
		(change) => (change.scheduleId === null ? [] : [change.scheduleId]),
	);
	// A native call also locks the customer and schedule before inserting its call.
	if (
		changedSchedules.length &&
		(
			await tx.execute<unknown[]>(
				`SELECT id FROM telephony_calls WHERE schedule_id IN (${changedSchedules.map(() => "?").join(",")}) AND ended_at IS NULL LIMIT 1`,
				changedSchedules,
			)
		).length
	)
		issues.push("ACTIVE_CALL");
	const count = changes.length + fidelityChanges.length;
	if (
		count &&
		!issues.length &&
		(
			await tx.execute<unknown[]>(
				"SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE IN ('campanhas_clientes','campanhas_clientes_log') LIMIT 1",
			)
		).length
	)
		issues.push("UNREVIEWED_TRIGGERS");
	const revision = createHash("sha256")
		.update(
			JSON.stringify({
				tenant: tx.tenant,
				customerId,
				actorId,
				routine,
				changes,
				fidelityChanges,
				issues,
				phones,
				operator: customer.operator,
				agenda,
			}),
		)
		.digest("hex");
	const canApply = !issues.length && count > 0;
	const preview = {
		customer: { id: customer.id, name: customer.name },
		changes,
		fidelityChanges,
		issues: [...new Set(issues)],
		canApply,
		revision,
	};
	if (!command.revision) return { ...preview, applied: 0 };
	if (!canApply || command.revision !== revision)
		throw new TenantDatabaseError("TENANT_CAMPAIGN_REPAIR_CHANGED");
	const expectOne = (result: { affectedRows: number }) => {
		if (result.affectedRows !== 1)
			throw new TenantDatabaseError("TENANT_CAMPAIGN_REPAIR_CHANGED");
	};
	for (const change of changes) {
		let scheduleId = change.scheduleId;
		if (scheduleId === null) {
			const inserted = await tx.execute<{
				affectedRows: number;
				insertId: number;
			}>(
				"INSERT INTO campanhas_clientes (CLIENTE,OPERADOR,DT_AGENDAMENTO,CAMPANHA,CONCLUIDO,FONE1,FONE2,FONE3,ORDEM,AGENDA,DT_RESULTADO,DATA_HORA_LIG,DATA_HORA_FIM) VALUES (?,?,@inpulse_crm_transfer_at,?,'NAO',?,?,?,1,?,NULL,NULL,NULL)",
				[
					customerId,
					customer.operator,
					change.to.id,
					phones[0] ?? "",
					phones[1] ?? "",
					phones[2] ?? "",
					agenda,
				],
			);
			expectOne(inserted);
			scheduleId = inserted.insertId;
		} else {
			expectOne(
				await tx.execute<{ affectedRows: number }>(
					"UPDATE campanhas_clientes SET CAMPANHA=? WHERE CODIGO=? AND CLIENTE=? AND CAMPANHA=? AND CONCLUIDO='NAO'",
					[change.to.id, scheduleId, customerId, change.from!.id],
				),
			);
		}
		expectOne(
			await tx.execute<{ affectedRows: number }>(
				"INSERT INTO campanhas_clientes_log (CODIGO,OPERADOR,CAMPO,OLD_VALOR,NEW_VALOR,MODULO) VALUES (?,?,'CAMPANHA',?,?,'WEB G36')",
				[
					scheduleId,
					actorId,
					change.from ? String(change.from.id) : "",
					String(change.to.id),
				],
			),
		);
	}
	if (fidelityChanges.length)
		await applyRefidelization(tx, actorId, fidelityChanges, expectOne);
	await reconcileCoverage(tx, [
		...changes.flatMap(change => change.scheduleId === null ? [] : [change.scheduleId]),
		...fidelityChanges.filter(change => change.kind === "reassign").map(change => change.scheduleId),
	]);
	return { ...preview, applied: count };
}
