import { geoFields, queueLocalTime } from "../geo/customer-time-zone";
import type { TenantTransaction } from "../tenant-database/transaction";
import { TenantDatabaseError } from "../tenant-database/error";
import { fail, integer } from "./contract";
import { compileDelphiQueueOrder } from "./delphi-queue-order";
import { executeQueueStatement, type DelphiQueueFile, type QueueSqlParam, type QueueSqlStatement } from "./queue-sql-trace";
import { lockQueueSchedule } from "./queue-reservation-store";
import { temporaryScheduleTable, temporaryQueueEligible, temporaryScheduleBlocked } from "../tenant-database/schedule-temporary";
import { scheduleBatchPublicTable } from "../tenant-database/schedule-batch";
import { coverageEnabled } from "../tenant-database/coverage-config";
import { coverageBlocked, coveragePublicCandidate, coverageQueueEligible } from "../tenant-database/coverage-hooks";

type DelphiQueueStage = "q7" | "q-1" | "q0" | "q1" | "q2";
export type DelphiQueueBranch = DelphiQueueStage | "redial";
type Sql = { sql: string; params: QueueSqlParam[] };

export class DelphiQueueSelectionError extends TenantDatabaseError {
  constructor(code: string, public readonly statements: QueueSqlStatement[]) {
    super(code);
  }
}

export interface DelphiQueueCandidate extends Record<string, unknown> {
  CODIGO: number;
  CLIENTE: number;
  CAMPANHA: number;
  CONCLUIDO: "SIM" | "NAO";
  OPERADOR: number | null;
  OPERADOR_LIGACAO: number | null;
  RESULTADO: number | null;
  DT_AGENDAMENTO: string | null;
  DATA_HORA_LIG: string | null;
  AGENDA: number | null;
  CIDADE: string | null;
  ESTADO: string | null;
  FONE1: string | null;
  FONE2: string | null;
  FONE3: string | null;
  DELPHI_DESC_FONE1: string | null;
  DELPHI_DESC_FONE2: string | null;
  DELPHI_DESC_FONE3: string | null;
}

export interface DelphiQueueSelection {
  candidate: {
    branch: DelphiQueueBranch;
    row: DelphiQueueCandidate;
    blockedStates: readonly string[];
  } | null;
  statements: QueueSqlStatement[];
}

interface QueueOptions {
  finishedId?: number;
  excludedIds?: readonly number[];
}

interface QueueConfig {
  referenceAt: string;
  order: string;
  representative: boolean;
  representativeDays: number;
  localTime: string | null;
  hasStatePriority: boolean;
  hasPublicAgendaPause: boolean;
  hasBatchPublic: boolean;
  temporaryTable: ReturnType<typeof temporaryScheduleTable> | null;
  hasCoverage: boolean;
}

interface AcquiredCandidate {
  branch: DelphiQueueBranch | "agenda";
  row: DelphiQueueCandidate;
  blockedStates: readonly string[];
  originalConcluded: "NAO" | "SIM";
  originalOperatorCall: number | null;
}

// Integer schedule IDs leave this range free to encode a NULL original call operator.
const nullOperatorOffset = 2147483648;

const phases: readonly DelphiQueueStage[] = ["q7", "q-1", "q0", "q1", "q2"];
type QueuePass = { stage: DelphiQueueStage; batchPublicFallback?: true };
function queuePasses(config: QueueConfig): QueuePass[] {
  const passes: QueuePass[] = phases.map(stage => ({ stage }));
  // Delphi q2 takes the second public candidate. A batch can leave a single normal item ready.
  if (config.hasBatchPublic || config.temporaryTable || config.hasCoverage) passes.push({ stage: "q2", batchPublicFallback: true });
  return passes;
}
const rereadFiles: Partial<Record<DelphiQueueBranch, DelphiQueueFile>> = {
  "q-1": "q1_3.txt",
  q0: "q1_4.txt",
  q1: "q1_1.txt",
  q2: "q1_2.txt",
  redial: "q1_1.txt",
};

export function delphiSelectionFile(branch: DelphiQueueBranch): DelphiQueueFile {
  return `${branch === "redial" ? "q1" : branch}.txt`;
}
const priorities = "-200,-102,-250,-240,-245,-260,-270,-280";
const crmClock = "COALESCE(@inpulse_crm_transfer_at, NOW())";
const queueJoins = `FROM campanhas_clientes cc
JOIN clientes c_ ON c_.CODIGO = cc.CLIENTE
JOIN campanhas c ON c.CODIGO = cc.CAMPANHA`;
const rowProjection = `SELECT cc.*, c.NOME AS CAMPANHA_NOME,
  assigned.NOME AS OPERADOR_NOME, calling.NOME AS OPERADOR_LIGACAO_NOME,
  c_.RAZAO AS CLIENTE_RAZAO, c_.FANTASIA AS CLIENTE_FANTASIA, c_.CIDADE AS CIDADE, c_.ESTADO AS ESTADO,
  COALESCE(cc.DESC_FONE1, c_.DESC_FONE1) AS DELPHI_DESC_FONE1,
  COALESCE(cc.DESC_FONE2, c_.DESC_FONE2) AS DELPHI_DESC_FONE2,
  COALESCE(cc.DESC_FONE3, c_.DESC_FONE3) AS DELPHI_DESC_FONE3
${queueJoins}
LEFT JOIN operadores assigned ON assigned.CODIGO = cc.OPERADOR
LEFT JOIN operadores calling ON calling.CODIGO = cc.OPERADOR_LIGACAO`;
const claimProjection = `SELECT cc.CODIGO,cc.CLIENTE,cc.CAMPANHA,cc.OPERADOR,cc.OPERADOR_LIGACAO,
  cc.RESULTADO,cc.DT_AGENDAMENTO,cc.AGENDA,cc.ORDEM,cc.FONE1,cc.FONE2,cc.FONE3
${queueJoins}`;

const noExclusions = `NOT EXISTS (SELECT 1 FROM excecoes_cidade ec WHERE ec.CIDADE = c_.CIDADE)
  AND NOT EXISTS (SELECT 1 FROM excecoes_estado ee WHERE ee.ESTADO = c_.ESTADO)
  AND NOT EXISTS (SELECT 1 FROM excecoes e WHERE e.COD_ERP = c_.COD_ERP)
  AND NOT EXISTS (SELECT 1 FROM excecoes_segmentos es WHERE es.SEGMENTO = c_.SEGMENTO)`;
const member = "EXISTS (SELECT 1 FROM campanhasxoperadores membership WHERE membership.CAMPANHA = cc.CAMPANHA AND membership.OPERADOR = ?)";
const operatorGeography = `(
  NOT EXISTS (SELECT 1 FROM ddd_operadores d WHERE d.OPERADOR = ? AND d.DDD IS NOT NULL)
  OR EXISTS (SELECT 1 FROM ddd_operadores d WHERE d.OPERADOR = ? AND d.DDD = LEFT(cc.FONE1, 2))
) AND (
  NOT EXISTS (SELECT 1 FROM estados_operadores s WHERE s.OPERADOR = ? AND s.ESTADO <> '')
  OR c_.ESTADO = ''
  OR EXISTS (SELECT 1 FROM estados_operadores s WHERE s.OPERADOR = ? AND s.ESTADO = c_.ESTADO)
)`;
function stateHours(localTime: string) {
  return `EXISTS (
    SELECT 1 FROM operadores actor
    JOIN horarios turno ON turno.CODIGO = actor.HORARIO
    WHERE actor.CODIGO = ? AND ${localTime} BETWEEN turno.ENTRADA_1 AND turno.SAIDA_1
  )`;
}

const configurationSql = (table: ReturnType<typeof temporaryScheduleTable>) => `SELECT DATE_FORMAT(${crmClock}, '%Y-%m-%d %H:%i:%s') AS referenceAt,
  settings.ORDERBY, settings.SEQUENCIADEORDENACAO, settings.ORDENACAO_APENAS_CIDADE,
  settings.FUSO_HORARIO, actor.LIGA_REPRESENTANTE, ${geoFields},
  EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'operadores' AND COLUMN_NAME = 'LIGA_REPRESENTANTE_DIAS') AS hasRepresentativeDays,
  EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'campanhas' AND COLUMN_NAME = 'PAUSAR_AG_PUBLICA') AS hasPublicAgendaPause,
  EXISTS (SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'prioridade_campanha') AS hasStatePriority,
  EXISTS (SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = '${scheduleBatchPublicTable}' AND ENGINE='InnoDB') AS hasBatchPublic,
  EXISTS (SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = '${table}') AS hasTemporary
FROM operadores actor
LEFT JOIN (SELECT ORDERBY, SEQUENCIADEORDENACAO, ORDENACAO_APENAS_CIDADE, FUSO_HORARIO
  FROM parametros ORDER BY CODIGO LIMIT 1) settings ON 1=1
WHERE actor.CODIGO = ? LIMIT 1`;

function string(value: unknown): string {
  return typeof value === "string" ? value : Buffer.isBuffer(value) ? value.toString("utf8") : "";
}

function campaignConditions(config: QueueConfig, phase: DelphiQueueStage, alias: string) {
  const conditions: string[] = [];
  if (phase === "q1" || phase === "q2") conditions.push(`${alias}.PAUSADA = 'NAO'`);
  if (config.hasPublicAgendaPause && (phase === "q0" || phase === "q2")) {
    conditions.push(`COALESCE(${alias}.PAUSAR_AG_PUBLICA, 'NAO') NOT IN ('SIM', 'S')`);
  }
  return conditions;
}

function candidateQuery(
  actorId: number, config: QueueConfig, phase: DelphiQueueStage, exclusions: readonly number[],
  projection = rowProjection, batchPublicFallback = false,
): Sql {
  const conditions = ["c_.ATIVO = 'SIM'"];
  const params: QueueSqlParam[] = [];
  function where(condition: string, ...values: QueueSqlParam[]) {
    conditions.push(condition);
    params.push(...values);
  }
  if (exclusions.length) where(`cc.CODIGO NOT IN (${exclusions.map(() => "?").join(",")})`, ...exclusions);
  if (phase === "q7") {
    where("cc.CONCLUIDO = 'SIM' AND (cc.RESULTADO = 0 OR cc.RESULTADO IS NULL)");
    // Every stored DATETIME apart from NULL, including historical zero dates, matches Delphi's >= 0.
    where("cc.DATA_HORA_LIG IS NOT NULL AND cc.OPERADOR_LIGACAO = ?", actorId);
  } else {
    where("cc.CONCLUIDO = 'NAO' AND cc.DT_AGENDAMENTO <= ? AND LENGTH(cc.FONE1) >= 10", config.referenceAt);
    where("COALESCE(cc.OPERADOR_LIGACAO, 0) = 0");
    where(noExclusions);
    if (config.temporaryTable) where(temporaryQueueEligible(config.temporaryTable, "cc"));
    const shared = phase === "q0" || phase === "q2";
    if (config.hasCoverage) where(coverageQueueEligible("cc", shared), ...(shared ? [actorId] : []));
    if (shared) {
      // Delphi's OR with NULL followed by OPERADOR <> -2 accepts only literal 0.
      where("cc.OPERADOR = 0 AND c_.OPERADOR <> -2");
      where("DATE(c.DATA_INI) <= DATE(?)", config.referenceAt);
      where(member, actorId);
      where(operatorGeography, actorId, actorId, actorId, actorId);
      if (batchPublicFallback) {
        const candidates: string[] = [];
        if (config.hasCoverage) candidates.push(coveragePublicCandidate);
        if (config.hasBatchPublic) candidates.push(`EXISTS (SELECT 1 FROM ${scheduleBatchPublicTable} bi
          WHERE bi.schedule_id=cc.CODIGO AND bi.customer_id=cc.CLIENTE)`);
        if (config.temporaryTable) candidates.push(`EXISTS (SELECT 1 FROM ${config.temporaryTable} t
          WHERE t.schedule_id=cc.CODIGO AND t.status='active' AND t.expires_on>=DATE(${crmClock}))`);
        where(`(${candidates.join(" OR ")})`);
      }
    } else if (config.representative) {
      // q1's preliminary SELECT can only add the same membership predicate
      // already required by its top representative. The winner stays the same.
      if (config.representativeDays > 0) {
        where(`(cc.OPERADOR = ? OR (cc.OPERADOR = -2 AND ${member}
          AND c_.DATA_ULT_COMPRA < DATE_SUB(?, INTERVAL ? DAY)))`,
          actorId, actorId, config.referenceAt, config.representativeDays);
      } else {
        where(`(cc.OPERADOR = ? OR (cc.OPERADOR = -2 AND ${member})) AND c_.OPERADOR <> -2`, actorId, actorId);
      }
    } else {
      where("cc.OPERADOR = ?", actorId);
    }
    if (phase === "q-1" || phase === "q0") where(`cc.AGENDA IN (${priorities})`);
    conditions.push(...campaignConditions(config, phase, "c"));
    if (config.localTime) where(stateHours(config.localTime), actorId, config.referenceAt);
  }
  const order = phase === "q7" ? "cc.CODIGO DESC" : config.order;
  return {
    sql: `${projection}
WHERE ${conditions.join("\n  AND ")}
ORDER BY ${order}
${phase === "q2" && !batchPublicFallback ? "LIMIT 1 OFFSET 1" : "LIMIT 1"}`,
    params,
  };
}

async function readQueueConfig(
  tx: TenantTransaction,
  actorId: number,
  statements: QueueSqlStatement[],
): Promise<QueueConfig | null> {
  const table = temporaryScheduleTable(tx.tenant);
  const [row] = await executeQueueStatement<Record<string, unknown>[]>(tx, statements, "ordering", configurationSql(table), [actorId]);
  if (!row) return null;
  const referenceAt = string(row["referenceAt"]);
  if (!referenceAt) return fail("QUEUE_CONFIGURATION_UNAVAILABLE");
  let order: string;
  try {
    order = compileDelphiQueueOrder(
      string(row["ORDERBY"]), string(row["SEQUENCIADEORDENACAO"]), string(row["ORDENACAO_APENAS_CIDADE"]),
    ).replace(/\bnow\(\)/gi, crmClock);
  } catch (error) {
    if (error instanceof TenantDatabaseError) throw new DelphiQueueSelectionError(error.code, statements);
    throw error;
  }
  const representative = string(row["LIGA_REPRESENTANTE"]) === "SIM";
  const representativeDays = representative && Number(row["hasRepresentativeDays"]) === 1
    ? Number((await executeQueueStatement<Array<{ days: number }>>(
        tx, statements, "ordering", "SELECT LIGA_REPRESENTANTE_DIAS AS days FROM operadores WHERE CODIGO = ? LIMIT 1", [actorId],
      ))[0]?.days ?? 0)
    : 0;
  return {
    referenceAt, order, representative, representativeDays,
    localTime: string(row["FUSO_HORARIO"]) === "S" ? queueLocalTime("?", row) : null,
    hasStatePriority: Number(row["hasStatePriority"]) === 1,
    hasPublicAgendaPause: Number(row["hasPublicAgendaPause"]) === 1,
    hasBatchPublic: Number(row["hasBatchPublic"]) === 1,
    temporaryTable: Number(row["hasTemporary"]) === 1 ? table : null,
    hasCoverage: coverageEnabled(tx.tenant),
  };
}

function excludedSchedules(options: QueueOptions) {
  const ids = [...(options.excludedIds ?? []), ...(options.finishedId === undefined ? [] : [options.finishedId])];
  return [...new Set(ids.map(id => integer(id)!))];
}

async function blockedStates(
  tx: TenantTransaction, statements: QueueSqlStatement[],
  config: Pick<QueueConfig, "hasStatePriority" | "referenceAt">, row: DelphiQueueCandidate,
) {
  if (!config.hasStatePriority) return [];
  const activeStates = (await executeQueueStatement<Array<{ ESTADO: unknown }>>(
    tx, statements, "candidate",
    `SELECT DISTINCT ESTADO FROM prioridade_campanha
      WHERE COD_CAMPANHA = ? AND ATIVO = 'SIM' AND HORAINI <= TIME(?) AND HORAFIM >= TIME(?)
      ORDER BY ESTADO LIMIT 50`, [row.CAMPANHA, config.referenceAt, config.referenceAt],
  )).map(state => string(state.ESTADO).trim().toUpperCase());
  return activeStates.includes(string(row.ESTADO).trim().toUpperCase()) ? activeStates : [];
}

export async function acquirePersonalSchedule(
  tx: TenantTransaction, actorId: number, scheduleId: number, statements: QueueSqlStatement[],
): Promise<AcquiredCandidate> {
  const locked = await lockQueueSchedule(tx, scheduleId);
  if (!locked || Number(locked["OPERADOR"]) !== actorId || locked["CONCLUIDO"] !== "NAO" ||
      Number(locked["OPERADOR_LIGACAO"] ?? 0) !== 0)
    return fail("SCHEDULE_UNAVAILABLE");
  const startedAt = string(locked["DATA_HORA_LIG"]);
  if ((startedAt >= "1000-01-01" && string(locked["DATA_HORA_FIM"]) < startedAt) ||
      await temporaryScheduleBlocked(tx, scheduleId) || await coverageBlocked(tx, scheduleId))
    return fail("SCHEDULE_UNAVAILABLE");

  const [config] = await executeQueueStatement<{ referenceAt: string; timeZoneByState: number; hasStatePriority: number }[]>(
    tx, statements, "details",
    `SELECT DATE_FORMAT(${crmClock}, '%Y-%m-%d %H:%i:%s') AS referenceAt,
      COALESCE((SELECT FUSO_HORARIO FROM parametros ORDER BY CODIGO LIMIT 1) = 'S', 0) AS timeZoneByState,
      EXISTS (SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()
        AND TABLE_NAME='prioridade_campanha') AS hasStatePriority`, [],
  );
  if (!config) return fail("QUEUE_UNAVAILABLE");
  const withStateHours = Number(config.timeZoneByState) === 1;
  const campaignAllowsDial = `(c.PAUSADA = 'NAO' OR cc.AGENDA IN (${priorities}))`;
  const [row] = await executeQueueStatement<DelphiQueueCandidate[]>(
    tx, statements, "candidate",
    `${rowProjection} WHERE cc.CODIGO=? AND cc.OPERADOR=? AND c_.ATIVO='SIM'
      AND ${campaignAllowsDial} AND ${noExclusions}
      ${withStateHours ? `AND ${stateHours}` : ""} LIMIT 1`,
    [scheduleId, actorId, ...(withStateHours ? [actorId, config.referenceAt] : [])],
  );
  if (!row) return fail("SCHEDULE_UNAVAILABLE");
  if (!delphiCandidatePhones({ ...row, FONE1: locked["FONE1"], FONE2: locked["FONE2"], FONE3: locked["FONE3"] }).length)
    return fail("SCHEDULE_WITHOUT_PHONE");
  const restricted = await blockedStates(tx, statements, {
    referenceAt: config.referenceAt, hasStatePriority: Number(config.hasStatePriority) === 1,
  }, row);
  const originalOperatorCall = locked["OPERADOR_LIGACAO"] == null ? null : 0;
  if (restricted.length)
    return { branch: "agenda", row, originalConcluded: "NAO", originalOperatorCall, blockedStates: restricted };

  const { affectedRows } = await executeQueueStatement<{ affectedRows: number }>(
    tx, statements, "details",
    `UPDATE campanhas_clientes cc INNER JOIN campanhas c ON c.CODIGO=cc.CAMPANHA
      SET cc.CONCLUIDO='SIM',cc.OPERADOR_LIGACAO=?
      WHERE cc.CODIGO=? AND cc.OPERADOR=? AND cc.CONCLUIDO='NAO' AND ${campaignAllowsDial}`,
    [actorId, scheduleId, actorId],
  );
  if (affectedRows !== 1) return fail("SCHEDULE_UNAVAILABLE");
  const selected = await loadDelphiQueueSchedule(tx, actorId, scheduleId);
  statements.push(...selected.statements);
  if (!selected.row || selected.row.CONCLUIDO !== "SIM") return fail("RESERVATION_CHANGED");
  return { branch: "agenda", row: selected.row, originalConcluded: "NAO",
    originalOperatorCall, blockedStates: [] };
}

function branchForRow(stage: DelphiQueueStage, row: DelphiQueueCandidate): DelphiQueueBranch {
  return stage === "q1" && Number(row.AGENDA) === -100 ? "redial" : stage;
}

export async function selectDelphiQueueCandidate(
  tx: TenantTransaction, actorId: number, options: QueueOptions = {},
): Promise<DelphiQueueSelection> {
  integer(actorId);
  const statements: QueueSqlStatement[] = [];
  const config = await readQueueConfig(tx, actorId, statements);
  if (!config) return { candidate: null, statements };
  const exclusions = excludedSchedules(options);
  for (const { stage, batchPublicFallback } of queuePasses(config)) {
    const { sql, params } = candidateQuery(actorId, config, stage, exclusions, rowProjection, batchPublicFallback);
    const [row] = await executeQueueStatement<DelphiQueueCandidate[]>(tx, statements, "candidate", sql, params, delphiSelectionFile(stage));
    if (!row) continue;
    const branch = branchForRow(stage, row);
    return { candidate: { branch, row, blockedStates: await blockedStates(tx, statements, config, row) }, statements };
  }
  return { candidate: null, statements };
}

function sameRecoverySnapshot(current: Record<string, unknown>, candidate: DelphiQueueCandidate) {
  return (["CODIGO", "CLIENTE", "CAMPANHA", "OPERADOR", "OPERADOR_LIGACAO", "CONCLUIDO", "RESULTADO",
    "DT_AGENDAMENTO", "AGENDA", "FONE1", "FONE2", "FONE3"] as const).every(
    key => String(current[key] ?? "") === String(candidate[key] ?? ""),
  );
}

export async function acquireDelphiQueueCandidate(
  tx: TenantTransaction, actorId: number, statements: QueueSqlStatement[], options: QueueOptions = {},
): Promise<AcquiredCandidate | null> {
  const config = await readQueueConfig(tx, actorId, statements);
  if (!config) return null;
  const exclusions = excludedSchedules(options);
  for (let attempt = 0; attempt < 3; attempt++) {
    const { sql, params } = candidateQuery(actorId, config, "q7", exclusions);
    const [recovery] = await executeQueueStatement<DelphiQueueCandidate[]>(tx, statements, "candidate", sql, params, "q7.txt");
    if (!recovery) break;
    const id = integer(Number(recovery.CODIGO))!;
    const locked = await lockQueueSchedule(tx, id);
    if (locked && sameRecoverySnapshot(locked, recovery)) {
      return { branch: "q7", row: recovery, originalConcluded: "SIM",
        originalOperatorCall: actorId, blockedStates: await blockedStates(tx, statements, config, recovery) };
    }
    if (attempt === 2) return fail("QUEUE_BUSY");
    exclusions.push(id);
  }
  for (const { stage, batchPublicFallback } of queuePasses(config)) {
    if (stage === "q7") continue;
    const { sql: candidate, params: selectionParams } = candidateQuery(actorId, config, stage, exclusions, claimProjection, batchPublicFallback);
    const currentCampaignConditions = campaignConditions(config, stage, "current_campaign");
    const shared = stage === "q0" || stage === "q2";
    const coverageCheck = config.hasCoverage ? `\n  AND ${coverageQueueEligible("current_schedule", shared)}` : "";
    const currentCampaignJoin = currentCampaignConditions.length
      ? `\nSTRAIGHT_JOIN campanhas AS current_campaign ON current_campaign.CODIGO = chosen.CAMPANHA
  AND ${currentCampaignConditions.join("\n  AND ")}`
      : "";
    // LIMIT materializes the chosen snapshot. Join the customer before taking the schedule lock.
    // LAST_INSERT_ID(expr) reports the chosen ID and original zero/NULL in this UPDATE's OK packet.
    const sql = `UPDATE (
${candidate}
) AS chosen
STRAIGHT_JOIN clientes AS current_customer ON current_customer.CODIGO = chosen.CLIENTE AND current_customer.ATIVO = 'SIM'${currentCampaignJoin}
STRAIGHT_JOIN campanhas_clientes AS current_schedule ON current_schedule.CODIGO = chosen.CODIGO
SET current_schedule.CONCLUIDO = 'SIM',
    current_schedule.OPERADOR_LIGACAO = IF(
      LAST_INSERT_ID(chosen.CODIGO + ${nullOperatorOffset} * (chosen.OPERADOR_LIGACAO IS NULL)) > 0,
      ?, current_schedule.OPERADOR_LIGACAO)
WHERE current_schedule.CONCLUIDO = 'NAO'${config.temporaryTable ? `\n  AND ${temporaryQueueEligible(config.temporaryTable, "current_schedule")}` : ""}${coverageCheck}
  AND current_schedule.CLIENTE = chosen.CLIENTE
  AND current_schedule.CAMPANHA = chosen.CAMPANHA
  AND current_schedule.OPERADOR <=> chosen.OPERADOR
  AND current_schedule.OPERADOR_LIGACAO <=> chosen.OPERADOR_LIGACAO
  AND current_schedule.RESULTADO <=> chosen.RESULTADO
  AND current_schedule.DT_AGENDAMENTO <=> chosen.DT_AGENDAMENTO
  AND current_schedule.AGENDA <=> chosen.AGENDA
  AND current_schedule.ORDEM <=> chosen.ORDEM
  AND BINARY current_schedule.FONE1 <=> BINARY chosen.FONE1
  AND BINARY current_schedule.FONE2 <=> BINARY chosen.FONE2
  AND BINARY current_schedule.FONE3 <=> BINARY chosen.FONE3`;
    const params = [...selectionParams, actorId, ...(config.hasCoverage && shared ? [actorId] : [])];
    const ack = await tx.execute<{ affectedRows: number; insertId: number | string }>(sql, params);
    const matched = ack.affectedRows;
    if (matched !== 0 && matched !== 1) return fail("RESERVATION_CHANGED");
    statements.push({ purpose: "candidate", sql, params, delphiFile: delphiSelectionFile(stage),
      reservesSchedule: true, matchedSchedules: matched });
    if (matched === 0) continue;
    const encoded = Number(ack.insertId);
    if (!Number.isSafeInteger(encoded) || encoded < 1 || encoded >= 2 * nullOperatorOffset)
      return fail("RESERVATION_CHANGED");
    const originallyNull = encoded >= nullOperatorOffset;
    const id = integer(originallyNull ? encoded - nullOperatorOffset : encoded)!;
    const selected = await loadDelphiQueueSchedule(tx, actorId, id, stage);
    statements.push(...selected.statements);
    const row = selected.row;
    if (!row || row.CONCLUIDO !== "SIM" || Number(row.OPERADOR_LIGACAO) !== actorId)
      return fail("RESERVATION_CHANGED");
    return { branch: branchForRow(stage, row), row, originalConcluded: "NAO",
      originalOperatorCall: originallyNull ? null : 0, blockedStates: await blockedStates(tx, statements, config, row) };
  }
  return null;
}

export async function loadDelphiQueueSchedule(
  tx: TenantTransaction, actorId: number, scheduleId: number, newlyReservedBranch?: DelphiQueueBranch,
) {
  const sql = `${rowProjection} WHERE cc.CODIGO = ? AND cc.OPERADOR_LIGACAO = ? AND c_.ATIVO = 'SIM' LIMIT 1`;
  const statements: QueueSqlStatement[] = [];
  const [row] = await executeQueueStatement<DelphiQueueCandidate[]>(
    tx, statements, "details", sql, [integer(scheduleId), integer(actorId)],
    newlyReservedBranch === undefined ? undefined : rereadFiles[newlyReservedBranch],
  );
  return { row: row ?? null, statements };
}

export function delphiCandidatePhones(row: DelphiQueueCandidate) {
  return ([1, 2, 3] as const).flatMap(slot => {
    const number = string(row[`FONE${slot}`]).replace(/\D/g, "");
    return number.length >= 10 && number.length <= 12
      ? [{ slot, number, label: string(row[`DELPHI_DESC_FONE${slot}`]) }]
      : [];
  });
}
