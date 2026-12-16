// Shared SQL contract in Instances and Customers. Keep both versions byte-identical.
// Reference: Observatório Nacional (Hora Legal Brasileira) and TRE-AM, September 2026.
// CRM civil time is Brasília. GEO names below match the IBGE municipality catalog.
const westAmazon = [
  "AMATURA", "ATALAIA DO NORTE", "BENJAMIN CONSTANT", "EIRUNEPE", "ENVIRA", "GUAJARA",
  "IPIXUNA", "ITAMARATI", "JUTAI", "SAO PAULO DE OLIVENCA", "TABATINGA",
];
const byState = [
  [-2, ["AC"]],
  [-1, ["AM", "MS", "MT", "RO", "RR"]],
  [0, ["AL", "AP", "BA", "CE", "DF", "ES", "GO", "MA", "MG", "PA", "PB", "PE", "PI",
    "PR", "RJ", "RN", "RS", "SC", "SE", "SP", "TO"]],
] as const;

const list = (values: readonly string[]) => values.map(value => `'${value}'`).join(",");
const normalized = (field: string) => `CONVERT(UPPER(TRIM(${field})) USING utf8mb4) COLLATE utf8mb4_unicode_ci`;

// Older CRMs have only ESTADO and CIDADE. Do not reference absent tables or columns.
export const geoFields = `EXISTS (SELECT 1 FROM information_schema.TABLES
  WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='crm_municipalities' AND ENGINE='InnoDB') AS hasGeo,
  EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
  AND TABLE_NAME='clientes' AND COLUMN_NAME='COD_MUNICIPIO_IBGE') AS hasGeoId`;

function rules(uf: string, city: string) {
  return `WHEN ${uf}='AM' AND ${city} IN (${list(westAmazon)}) THEN -2
    WHEN ${uf}='PE' AND ${city}='FERNANDO DE NORONHA' THEN 1
    ${byState.map(([offset, states]) => `WHEN ${uf} IN (${list(states)}) THEN ${offset}`).join("\n    ")}`;
}

// Null means no identifiable location. Keep it distinct from a known zero offset for previews.
export function geoOffsetSql(alias: "cli" | "c_", schema: Record<string, unknown>) {
  const uf = normalized(alias + ".ESTADO");
  const city = normalized(alias + ".CIDADE");
  const direct = `CASE ${rules(uf, city)} ELSE NULL END`;
  if (Number(schema["hasGeo"]) !== 1) return direct;
  const catalog = `CASE ${rules("g.uf", "g.name")} ELSE NULL END`;
  const noState = `COALESCE(${uf},'') NOT IN (${list(byState.flatMap(([, states]) => [...states]))})`;
  const byId = Number(schema["hasGeoId"]) === 1
    ? `(SELECT ${catalog} FROM crm_municipalities g WHERE g.id=${alias}.COD_MUNICIPIO_IBGE
        AND (${noState} OR g.uf=${uf})
        AND (COALESCE(${city},'')='' OR g.name=${city}))`
    : "NULL";
  // Consult the catalog only for incomplete addresses. A homonym cannot identify a city.
  return `COALESCE(
    CASE WHEN ${noState} OR (${uf} IN ('AM','PE') AND COALESCE(${city},'')='')
      THEN ${byId} END,
    ${direct},
    CASE WHEN COALESCE(${city},'')<>'' THEN
      (SELECT IF(COUNT(*)=1,MIN(${catalog}),NULL) FROM crm_municipalities g WHERE g.name=${city})
    END
  )`;
}

export function queueLocalTime(reference: "?" | "NOW()", schema: Record<string, unknown>) {
  return `TIME(TIMESTAMPADD(HOUR,COALESCE(${geoOffsetSql("c_", schema)},0),${reference}))`;
}
