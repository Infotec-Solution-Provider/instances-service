import { AdministrationFault, checkSchema } from "./administration-snapshot";
import type { TenantTransaction } from "./transaction";

export const BLOCK_TABLES = [
	"clientes",
	"campanhas_clientes",
	"campanhas",
	"cliente_bloqueado",
];
export const BLOCK_APPROVE_TABLES = ["motivo_desativacao_cliente"];

const approvalReason = "Bloqueio aprovado na fila administrativa.";

type Decision = "approve" | "reject";
type Request = {
	id: number;
	scheduleId: number;
	blocked: string;
	createdAt: string;
};
type Schedule = {
	id: number;
	customerId: number;
	campaignId: number | null;
	result: number | null;
	completed: string | null;
};
type Customer = { id: number; name: string; active: string | null };
type Campaign = { id: number; name: string | null };

const slots = (ids: number[]) => ids.map(() => "?").join(",");
const sortedIds = (ids: number[]) => [...new Set(ids)].sort((a, b) => a - b);

export async function readBlockDecision(
	tx: TenantTransaction,
	ids: number[],
	decision: Decision,
	sector: number | null,
	lock: boolean,
) {
	await checkSchema(tx.execute, {
		cliente_bloqueado: [
			"CODIGO",
			"CODIGO_CAMPANHA_CLIENTE",
			"BLOQUEADO",
			"DATA_HORA_CRIACAO",
		],
		campanhas_clientes: [
			"CODIGO",
			"CLIENTE",
			"CAMPANHA",
			"RESULTADO",
			"CONCLUIDO",
		],
		clientes: [
			"CODIGO",
			"RAZAO",
			"ATIVO",
			...(sector === null ? [] : ["SETOR"]),
		],
		campanhas: ["CODIGO", "NOME"],
		...(decision === "approve"
			? {
					motivo_desativacao_cliente: [
						"OPERADOR",
						"CLIENTE",
						"DATAHORA",
						"MOTIVO",
					],
				}
			: {}),
	});
	const selection = await tx.execute<
		{ id: number; scheduleId: number; customerId: number }[]
	>(
		`SELECT b.CODIGO AS id,s.CODIGO AS scheduleId,s.CLIENTE AS customerId FROM cliente_bloqueado b
		INNER JOIN campanhas_clientes s ON s.CODIGO=b.CODIGO_CAMPANHA_CLIENTE
		WHERE b.CODIGO IN (${slots(ids)}) AND b.BLOQUEADO='N' ORDER BY b.CODIGO`,
		ids,
	);
	if (selection.length !== ids.length)
		throw new AdministrationFault("SELECTION_CHANGED");

	// Finalização telefônica também grava em cliente_bloqueado depois de bloquear cliente e agenda.
	const suffix = lock ? " FOR UPDATE" : "";
	const customerIds = sortedIds(selection.map((item) => item.customerId));
	const customers = await tx.execute<Customer[]>(
		`SELECT CODIGO AS id,RAZAO AS name,ATIVO AS active FROM clientes
		WHERE CODIGO IN (${slots(customerIds)})${sector === null ? "" : " AND SETOR=?"} ORDER BY CODIGO${suffix}`,
		sector === null ? customerIds : [...customerIds, sector],
	);
	if (customers.length !== customerIds.length)
		throw new AdministrationFault("SELECTION_CHANGED");
	const scheduleIds = sortedIds(selection.map((item) => item.scheduleId));
	const schedules = await tx.execute<Schedule[]>(
		`SELECT CODIGO AS id,CLIENTE AS customerId,CAMPANHA AS campaignId,RESULTADO AS result,CONCLUIDO AS completed
		FROM campanhas_clientes WHERE CODIGO IN (${slots(scheduleIds)}) ORDER BY CODIGO${suffix}`,
		scheduleIds,
	);
	if (schedules.length !== scheduleIds.length)
		throw new AdministrationFault("SELECTION_CHANGED");
	const requests = await tx.execute<Request[]>(
		`SELECT CODIGO AS id,CODIGO_CAMPANHA_CLIENTE AS scheduleId,BLOQUEADO AS blocked,CAST(DATA_HORA_CRIACAO AS CHAR) AS createdAt
		FROM cliente_bloqueado WHERE CODIGO IN (${slots(ids)}) AND BLOQUEADO='N' ORDER BY CODIGO${suffix}`,
		ids,
	);
	if (requests.length !== ids.length)
		throw new AdministrationFault("SELECTION_CHANGED");
	const byCustomer = new Map(
		customers.map((customer) => [customer.id, customer]),
	);
	const bySchedule = new Map(
		schedules.map((schedule) => [schedule.id, schedule]),
	);
	const bySelection = new Map(selection.map((item) => [item.id, item]));
	const campaignIds = sortedIds(
		schedules.flatMap((schedule) =>
			schedule.campaignId === null ? [] : [schedule.campaignId],
		),
	);
	const campaigns = campaignIds.length
		? await tx.execute<Campaign[]>(
				`SELECT CODIGO AS id,NOME AS name FROM campanhas WHERE CODIGO IN (${slots(campaignIds)}) ORDER BY CODIGO`,
				campaignIds,
			)
		: [];
	const byCampaign = new Map(
		campaigns.map((campaign) => [campaign.id, campaign]),
	);
	const items = requests.map((request) => {
		const expected = bySelection.get(request.id);
		const schedule = bySchedule.get(request.scheduleId);
		if (
			!expected ||
			expected.scheduleId !== request.scheduleId ||
			schedule?.customerId !== expected.customerId
		)
			throw new AdministrationFault("SELECTION_CHANGED");
		return {
			...request,
			customerId: schedule.customerId,
			customerName: byCustomer.get(schedule.customerId)!.name,
			campaignId: schedule.campaignId,
			campaignName:
				byCampaign.get(schedule.campaignId ?? 0)?.name ?? null,
			result: schedule.result,
		};
	});
	let blockedReason: string | null = null;
	if (decision === "approve") {
		if (
			customers.some(
				(customer) =>
					customer.active !== "SIM" && customer.active !== "NAO",
			)
		)
			blockedReason =
				"A aprovação exige que todos os clientes tenham uma situação cadastral definida.";
		else if (schedules.some((schedule) => schedule.completed !== "SIM"))
			blockedReason =
				"A aprovação exige que os atendimentos de origem estejam concluídos.";
	}
	return {
		items,
		decision,
		executionAvailable: blockedReason === null,
		blockedReason,
		effects: {
			changes: customers.map((customer) => ({
				customerId: customer.id,
				customerName: customer.name,
				beforeActive: customer.active ?? "",
				afterActive:
					decision === "approve" && customer.active === "SIM"
						? "NAO"
						: (customer.active ?? ""),
			})),
		},
	};
}

export async function applyBlockDecision(
	tx: TenantTransaction,
	review: Awaited<ReturnType<typeof readBlockDecision>>,
	decision: Decision,
	actorId: number,
) {
	if (review.decision !== decision || review.blockedReason)
		throw new AdministrationFault("ACTION_UNAVAILABLE");
	const inactivateIds = review.effects.changes
		.filter(
			(change) =>
				change.beforeActive === "SIM" && change.afterActive === "NAO",
		)
		.map((change) => change.customerId);
	if (inactivateIds.length) {
		const updated = await tx.execute<{ affectedRows: number }>(
			`UPDATE clientes SET ATIVO='NAO' WHERE CODIGO IN (${slots(inactivateIds)}) AND ATIVO='SIM'`,
			inactivateIds,
		);
		if (updated.affectedRows !== inactivateIds.length)
			throw new AdministrationFault("SELECTION_CHANGED");
		// These clients are already locked by the preview recheck. A separate range
		// lock on the legacy reason table would lock unrelated client records.
		const missingReasons = await tx.execute<{ id: number }[]>(
			`SELECT c.CODIGO AS id FROM clientes c LEFT JOIN motivo_desativacao_cliente prior ON prior.CLIENTE=c.CODIGO
			WHERE c.CODIGO IN (${slots(inactivateIds)}) AND prior.CLIENTE IS NULL ORDER BY c.CODIGO`,
			inactivateIds,
		);
		if (missingReasons.length) {
			const reasonRows = await tx.execute<{ affectedRows: number }>(
				`INSERT INTO motivo_desativacao_cliente (OPERADOR,CLIENTE,DATAHORA,MOTIVO) VALUES ${missingReasons.map(() => "(?,?,@inpulse_crm_transfer_at,?)").join(",")}`,
				missingReasons.flatMap(({ id }) => [
					actorId,
					id,
					approvalReason,
				]),
			);
			if (reasonRows.affectedRows !== missingReasons.length)
				throw new AdministrationFault("ACTION_WRITE_FAILED");
		}
	}
	const ids = review.items.map((item) => item.id);
	const result = await tx.execute<{ affectedRows: number }>(
		`UPDATE cliente_bloqueado SET BLOQUEADO='S',DATA_HORA_CRIACAO=DATA_HORA_CRIACAO
		WHERE CODIGO IN (${slots(ids)}) AND BLOQUEADO='N'`,
		ids,
	);
	if (result.affectedRows !== ids.length)
		throw new AdministrationFault("SELECTION_CHANGED");
	return result.affectedRows;
}
