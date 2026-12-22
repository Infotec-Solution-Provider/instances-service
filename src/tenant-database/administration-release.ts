import { AdministrationFault, readSnapshot } from "./administration-snapshot";
import { reconcileCoverage } from "./coverage-hooks";
import type { Row } from "./administration-snapshot";
import type { TenantTransaction } from "./transaction";

export const RELEASE_TABLES = [
	"clientes",
	"campanhas_clientes",
	"fidelizacoes",
] as const;
const slots = (values: unknown[]) => values.map(() => "?").join(",");
const validDate = (value: Row[string] | undefined) =>
	typeof value === "string" &&
	/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(value) &&
	value >= "1000-01-01 00:00:00"
		? value
		: null;

export async function readRelease(
	tx: TenantTransaction,
	customerIds: number[],
	sector: number | null,
	lock: boolean,
) {
	const snapshot = await readSnapshot(
		tx.execute,
		tx.tenant,
		customerIds,
		null,
		null,
		lock,
	);
	if (
		sector !== null &&
		snapshot.customers.some(
			(customer) => Number(customer["SETOR"]) !== sector,
		)
	)
		throw new AdministrationFault("SELECTION_CHANGED");

	// The Delphi customer record uses the highest loyalty code per customer.
	// A batch applies that same operation independently to each selected customer.
	const latestByCustomer = new Map<string, Row>();
	for (const row of snapshot.loyalties)
		latestByCustomer.set(String(row["CLIENTE"]), row);
	const customersWithSchedules = new Set(
		snapshot.schedules.map((row) => String(row["CLIENTE"])),
	);
	const loyalties = [...latestByCustomer.values()].filter(
		(row) =>
			customersWithSchedules.has(String(row["CLIENTE"])) &&
			row["QTDE_FIDELIZAR"] !== "0",
	);
	const schedules = snapshot.schedules.filter(
		(row) =>
			latestByCustomer.has(String(row["CLIENTE"])) &&
			row["OPERADOR"] !== "0",
	);
	const ongoing = snapshot.schedules.some((row) => {
		const start = validDate(row["DATA_HORA_LIG"]);
		const end = validDate(row["DATA_HORA_FIM"]);
		return start !== null && (end === null || start > end);
	});
	let blockedReason = null;
	if (ongoing)
		blockedReason =
			"Há um atendimento telefônico em andamento na seleção. Aguarde a conclusão e refaça a prévia.";
	else if (
		snapshot.customers.some(
			(row) => !customersWithSchedules.has(String(row["CODIGO"])),
		)
	)
		blockedReason = "A seleção contém clientes sem agenda pendente.";
	else if (
		snapshot.customers.some(
			(row) => !latestByCustomer.has(String(row["CODIGO"])),
		)
	)
		blockedReason =
			"A seleção contém clientes sem registro de fidelização.";
	else if (!loyalties.length && !schedules.length)
		blockedReason =
			"O saldo de fidelização já está zerado e as agendas pendentes já estão públicas.";
	return {
		mode: "release" as const,
		customerIds,
		snapshot,
		effects: { loyalties, schedules },
		blockedReason,
	};
}

export async function applyRelease(
	tx: TenantTransaction,
	review: Awaited<ReturnType<typeof readRelease>>,
) {
	const { schedules, loyalties } = review.effects;
	if (schedules.length) {
		const scheduleIds = schedules.map((row) => Number(row["CODIGO"]));
		const result = await tx.execute<{ affectedRows: number }>(
			`UPDATE campanhas_clientes SET OPERADOR=0 WHERE CODIGO IN (${slots(schedules)}) AND CONCLUIDO='NAO' AND NOT (OPERADOR <=> 0)`,
			scheduleIds,
		);
		if (result.affectedRows !== schedules.length)
			throw new AdministrationFault("SELECTION_CHANGED");
		await reconcileCoverage(tx, scheduleIds);
	}
	if (loyalties.length) {
		const result = await tx.execute<{ affectedRows: number }>(
			`UPDATE fidelizacoes SET QTDE_FIDELIZAR=0 WHERE CODIGO IN (${slots(loyalties)}) AND NOT (QTDE_FIDELIZAR <=> 0)`,
			loyalties.map((row) => Number(row["CODIGO"])),
		);
		if (result.affectedRows !== loyalties.length)
			throw new AdministrationFault("SELECTION_CHANGED");
	}
	return new Set([...loyalties, ...schedules].map((row) => row["CLIENTE"]))
		.size;
}
