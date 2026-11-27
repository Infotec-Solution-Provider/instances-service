/** Keep byte-for-byte identical in instances, marketing and customers. Never execute stored SQL. */
export const orderExpressions = {
	TIPODEAGENDAMENTO: "cc.AGENDA ASC",
	PRIORIDADECAMPANHA: "c.PRIORIDADE ASC",
	DATAAGENDAMENTO:
		"IF(cc.DT_AGENDAMENTO='2011-11-08 13:55:31',DATE_ADD(NOW(),INTERVAL 1 YEAR),cc.DT_AGENDAMENTO) ASC",
	CIDADES:
		"IFNULL((SELECT MAX(ct.ORDEM) FROM cidades ct WHERE ct.NOME=c_.CIDADE AND ct.UF=c_.ESTADO),999999999) ASC",
	ESTADOS:
		"COALESCE((SELECT MAX(IF(u.ORDEM>0,u.ORDEM,NULL)) FROM uf u WHERE u.UF=c_.ESTADO),9999999) ASC",
	SEGMENTOS:
		"COALESCE((SELECT MAX(IF(s.ordem>0,s.ordem,NULL)) FROM segmentos s WHERE s.CODIGO=c_.SEGMENTO),999999999) ASC",
	POTENCIAL: "c_.POTENCIAL DESC",
	CADASTRO: "cc.ORDEM ASC",
} as const;
export type OrderCriterion = keyof typeof orderExpressions;
export function parseOrder(input: unknown): OrderCriterion[] {
	if (
		!Array.isArray(input) ||
		!input.length ||
		input.length > 8 ||
		input.some(
			(item) =>
				typeof item !== "string" ||
				!Object.hasOwn(orderExpressions, item),
		) ||
		new Set(input).size !== input.length
	)
		throw new Error("INVALID_ORDER_CRITERIA");
	return input as OrderCriterion[];
}
const customerUf = "CONVERT(UPPER(TRIM(c_.ESTADO)) USING utf8mb4) COLLATE utf8mb4_unicode_ci";
const customerCity = "CONVERT(TRIM(c_.CIDADE) USING utf8mb4) COLLATE utf8mb4_unicode_ci";
const addressMatch = `m.uf=${customerUf} AND m.name=${customerCity}`;
const municipality = `COALESCE((SELECT m.id FROM crm_municipalities m WHERE m.id=c_.COD_MUNICIPIO_IBGE AND ${addressMatch}),(SELECT IF(COUNT(*)=1,MIN(m.id),NULL) FROM crm_municipalities m WHERE ${addressMatch}))`;
const cityRank = (scope: string) =>
	`COALESCE((SELECT p.priority FROM crm_locality_priorities p WHERE p.scope=${scope} AND p.locality=CAST(${municipality} AS CHAR CHARACTER SET ascii)),999999999) ASC`;
const localityExpressions = {
	CIDADES: cityRank("CONVERT(UPPER(TRIM(c_.ESTADO)) USING ascii)"),
	ESTADOS: "COALESCE((SELECT p.priority FROM crm_locality_priorities p WHERE p.scope='states' AND p.locality=CONVERT(UPPER(TRIM(c_.ESTADO)) USING ascii)),9999999) ASC",
} as const;
export const localityOrderMarker = "/* crm-localities:v1 */ ";
export function orderTerms(
	input: OrderCriterion[],
	cityMode: "S" | "N" = "N",
	localities = false,
) {
	let geographic = false;
	const expressions: string[] = [];
	for (const key of input) {
		if (
			cityMode === "S" &&
			!geographic &&
			(key === "CIDADES" || key === "ESTADOS")
		) {
			expressions.push(
				localities ? cityRank("'national'") :
					"COALESCE((SELECT MAX(ct.ORDEMCIDADE) FROM cidades ct WHERE ct.NOME=c_.CIDADE AND ct.UF=c_.ESTADO),999999999) ASC",
			);
			geographic = true;
		}
		expressions.push(localities && (key === "CIDADES" || key === "ESTADOS") ?
			localityExpressions[key] : orderExpressions[key]);
	}
	return expressions;
}
export function compileOrder(
	input: OrderCriterion[],
	cityMode: "S" | "N" = "N",
	localities = false,
) {
	const order = [...orderTerms(input, cityMode, localities), "cc.CODIGO ASC"].join(",");
	return localities ? localityOrderMarker + order : order;
}
