import {
	AdministrationFault,
	checkSchema,
	readSnapshot,
} from "./administration-snapshot";
import type { Row } from "./administration-snapshot";
import type { TenantTransaction } from "./transaction";

export const RELEASE_TABLES = [
	"clientes",
	"campanhas_clientes",
	"fidelizacoes",
] as const;
// Rediscagens e agendas reservadas pelo motor CRM têm fluxos próprios.
const protectedAgendaTypes = new Set(["-100", "-240", "-250", "-260", "-270"]);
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
		0,
		0,
		lock,
	);
	if (
		sector !== null &&
		snapshot.customers.some(
			(customer) => Number(customer["SETOR"]) !== sector,
		)
	)
		throw new AdministrationFault("SELECTION_CHANGED");

	await checkSchema(tx.execute, { campanhas_clientes: ["AGENDA"] });
	const agendaById = new Map(
		(
			await tx.execute<{ id: number; agenda: string | null }[]>(
				`SELECT CODIGO AS id,CAST(AGENDA AS CHAR) AS agenda FROM campanhas_clientes WHERE CLIENTE IN (${slots(customerIds)}) AND CONCLUIDO='NAO' ORDER BY CODIGO LIMIT 501${lock ? " FOR UPDATE" : ""}`,
				customerIds,
			)
		).map((row) => [Number(row.id), row.agenda]),
	);
	if (
		agendaById.size !== snapshot.schedules.length ||
		snapshot.schedules.some((row) => !agendaById.has(Number(row["CODIGO"])))
	)
		throw new AdministrationFault("SELECTION_CHANGED");

	const latestByCustomer = new Map<string, Row>();
	for (const row of snapshot.loyalties)
		latestByCustomer.set(String(row["CLIENTE"]), row);
	const loyalties = [...latestByCustomer.values()].filter(
		(row) => Number(row["QTDE_FIDELIZAR"]) > 0,
	);
	const schedules = snapshot.schedules.filter(
		(row) =>
			row["FIDELIZA"] === "S" &&
			Number(row["OPERADOR"]) > 0 &&
			!protectedAgendaTypes.has(
				String(agendaById.get(Number(row["CODIGO"]))),
			),
	);
	const ongoing = snapshot.schedules.some((row) => {
		const start = validDate(row["DATA_HORA_LIG"]);
		const end = validDate(row["DATA_HORA_FIM"]);
		return start !== null && (end === null || start > end);
	});
	const blockedReason = ongoing
		? "Há um atendimento telefônico em andamento na seleção. Aguarde a conclusão e refaça a prévia."
		: loyalties.length || schedules.length
			? null
			: "Nenhuma fidelização ou agenda fidelizada selecionada precisa ser liberada.";
	return {
		mode: "release" as const,
		customerIds,
		snapshot,
		agendaTypes: [...agendaById],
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
		const result = await tx.execute<{ affectedRows: number }>(
			`UPDATE campanhas_clientes SET OPERADOR=0,FIDELIZA=NULL WHERE CODIGO IN (${slots(schedules)}) AND CONCLUIDO='NAO' AND OPERADOR>0 AND FIDELIZA='S'`,
			schedules.map((row) => Number(row["CODIGO"])),
		);
		if (result.affectedRows !== schedules.length)
			throw new AdministrationFault("SELECTION_CHANGED");
	}
	if (loyalties.length) {
		const result = await tx.execute<{ affectedRows: number }>(
			`UPDATE fidelizacoes SET QTDE_FIDELIZAR=0 WHERE CODIGO IN (${slots(loyalties)}) AND QTDE_FIDELIZAR>0`,
			loyalties.map((row) => Number(row["CODIGO"])),
		);
		if (result.affectedRows !== loyalties.length)
			throw new AdministrationFault("SELECTION_CHANGED");
	}
	return new Set([...loyalties, ...schedules].map((row) => row["CLIENTE"]))
		.size;
}
