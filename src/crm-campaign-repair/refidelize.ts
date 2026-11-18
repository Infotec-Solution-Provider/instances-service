import type { TenantTransaction } from "../tenant-database/transaction";

type Pending = {
	id: number;
	operator: number | null;
	flag: string | null;
	agenda: number | null;
	type: string | null;
};
type Reassign = {
	kind: "reassign";
	scheduleId: number;
	fromOperator: number;
	toOperator: number;
	fromFlag: string | null;
	toFlag: string | null;
};
type Lost = { kind: "lost"; scheduleId: number; resultDate: string };
export type FidelityChange = Reassign | Lost;

// Single-customer branch of the December 2023 Delphi procedure.
export async function planRefidelization(
	tx: TenantTransaction,
	customerId: number,
	unit: number | null,
	limit: number,
) {
	const changes: FidelityChange[] = [];
	const issues: string[] = [];
	const policy = await tx.execute<{ fixed: string | null }[]>(
		"SELECT CARTEIRA_FIXA_OPERADOR AS fixed FROM parametros ORDER BY CODIGO LIMIT 2 FOR UPDATE",
	);
	if (policy.length !== 1) return { changes, issues: ["INVALID_POLICY"] };
	if (policy[0]?.fixed === "S")
		return { changes, issues: ["FIXED_PORTFOLIO"] };
	const pending = await tx.execute<Pending[]>(
		`SELECT cc.CODIGO AS id,cc.OPERADOR AS operator,cc.FIDELIZA AS flag,cc.AGENDA AS agenda,c.TIPO AS type FROM campanhas_clientes cc LEFT JOIN campanhas c ON c.CODIGO=cc.CAMPANHA WHERE cc.CLIENTE=? AND cc.CONCLUIDO='NAO' ORDER BY cc.CODIGO LIMIT ${limit + 1} FOR UPDATE`,
		[customerId],
	);
	if (pending.length > limit)
		return { changes, issues: ["TOO_MANY_SCHEDULES"] };
	if (!pending.length) return { changes, issues };
	const latest = (
		await tx.execute<{ source: number | null; remaining: number | null }[]>(
			"SELECT cc_codigo AS source,qtde_fidelizar AS remaining FROM fidelizacoes WHERE cliente=? ORDER BY codigo DESC LIMIT 1 FOR UPDATE",
			[customerId],
		)
	)[0];
	if (latest?.source && (latest.remaining ?? 0) > 0) {
		const zone = (
			await tx.execute<{ converted: string | null }[]>(
				"SELECT CONVERT_TZ(UTC_TIMESTAMP(),'+00:00',@@GLOBAL.time_zone) AS converted",
			)
		)[0];
		if (!zone?.converted)
			return { changes, issues: ["INVALID_CRM_TIME_ZONE"] };
		const source = (
			await tx.execute<
				{
					operator: number;
					active: string | null;
					unit: number | null;
				}[]
			>(
				`SELECT cc.OPERADOR_LIGACAO AS operator,o.ATIVO AS active,c.UNIDADE AS unit
			FROM campanhas_clientes cc JOIN campanhas c ON c.CODIGO=cc.CAMPANHA
			LEFT JOIN operadores o ON o.CODIGO=cc.OPERADOR_LIGACAO
			WHERE cc.CODIGO=? AND cc.CLIENTE=? AND cc.OPERADOR_LIGACAO>0
				AND NOT EXISTS (SELECT 1 FROM transferencia_clientes_itens i
					JOIN transferencia_clientes t ON t.CODIGO=i.CODIGO
					WHERE i.CLIENTE=? AND (cc.DATA_HORA_LIG IS NULL OR
						CONVERT_TZ(t.DATA_HORA,'+00:00',@@GLOBAL.time_zone)>=cc.DATA_HORA_LIG))
			FOR UPDATE`,
				[latest.source, customerId, customerId],
			)
		)[0];
		if (source) {
			const sameUnit = source.unit !== null && source.unit === unit;
			// Delphi's unordered LIMIT 1 cannot choose a reliable owner on a mixed portfolio.
			if (
				!sameUnit &&
				new Set(pending.map((row) => row.operator)).size > 1 &&
				pending.some((row) => row.operator === source.operator)
			)
				return { changes, issues: ["AMBIGUOUS_PORTFOLIO"] };
			if (sameUnit || pending[0]?.operator === source.operator) {
				for (const row of pending) {
					if (
						row.operator === null ||
						row.operator === -2 ||
						row.agenda === null ||
						[-250, -260, -270, -240].includes(row.agenda) ||
						(row.flag === "S" && row.operator !== 0) ||
						row.type === null ||
						row.type === "ATIVOS"
					)
						continue;
					if (
						source.active !== "SIM" &&
						source.operator !== row.operator
					)
						continue;
					changes.push({
						kind: "reassign",
						scheduleId: row.id,
						fromOperator: row.operator,
						toOperator:
							source.active === "SIM" ? source.operator : 0,
						fromFlag: row.flag,
						toFlag: source.active === "SIM" ? "S" : row.flag,
					});
				}
			}
		}
	}
	const lost = await tx.execute<{ id: number; resultDate: string }[]>(
		`SELECT CODIGO AS id,DATE(DATA_HORA_LIG) AS resultDate FROM campanhas_clientes WHERE CLIENTE=? AND CONCLUIDO='SIM' AND RESULTADO=0 AND DATA_HORA_LIG IS NOT NULL AND YEAR(DATA_HORA_LIG)>0 AND MONTH(DATA_HORA_LIG)>0 AND DAY(DATA_HORA_LIG)>0 ORDER BY CODIGO LIMIT ${limit + 1} FOR UPDATE`,
		[customerId],
	);
	if (changes.length + lost.length > limit)
		return { changes: [], issues: ["TOO_MANY_SCHEDULES"] };
	if (
		lost.length &&
		!(
			await tx.execute<unknown[]>(
				"SELECT CODIGO FROM resultados WHERE CODIGO=-10 FOR UPDATE",
			)
		).length
	)
		return { changes, issues: ["MISSING_LOST_RESULT"] };
	changes.push(
		...lost.map((row) => ({
			kind: "lost" as const,
			scheduleId: row.id,
			resultDate: row.resultDate,
		})),
	);
	return { changes, issues };
}

export async function applyRefidelization(
	tx: TenantTransaction,
	actor: number,
	changes: readonly FidelityChange[],
	expectOne: (result: { affectedRows: number }) => void,
) {
	for (const change of changes) {
		const id = change.scheduleId;
		if (change.kind === "reassign") {
			expectOne(
				await tx.execute<{ affectedRows: number }>(
					"UPDATE campanhas_clientes SET OPERADOR=?,FIDELIZA=? WHERE CODIGO=? AND CONCLUIDO='NAO'",
					[change.toOperator, change.toFlag, id],
				),
			);
		} else {
			expectOne(
				await tx.execute<{ affectedRows: number }>(
					"UPDATE campanhas_clientes SET DT_RESULTADO=?,RESULTADO=-10 WHERE CODIGO=? AND CONCLUIDO='SIM' AND RESULTADO=0",
					[change.resultDate, id],
				),
			);
		}
		expectOne(
			await tx.execute<{ affectedRows: number }>(
				"INSERT INTO campanhas_clientes_log (CODIGO,OPERADOR,CAMPO,OLD_VALOR,NEW_VALOR,MODULO) VALUES (?,?,?,?,?,'WEB G36')",
				change.kind === "reassign"
					? [
							id,
							actor,
							"FIDELIZA",
							`${change.fromOperator}/${change.fromFlag ?? ""}`,
							`${change.toOperator}/${change.toFlag ?? ""}`,
						]
					: [id, actor, "RESULTADO", "0", "-10"],
			),
		);
	}
}
