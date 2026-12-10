import type { TenantTransaction } from "../tenant-database/transaction";
import { TenantDatabaseError } from "../tenant-database/error";
import { fail, integer } from "./contract";
import { compileDelphiQueueOrder } from "./delphi-queue-order";
import { executeQueueStatement, type DelphiQueueFile, type QueueSqlParam, type QueueSqlStatement } from "./queue-sql-trace";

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
  timeZoneByState: boolean;
  hasStatePriority: boolean;
}

const phases: readonly DelphiQueueStage[] = ["q7", "q-1", "q0", "q1", "q2"];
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
const rowProjection = `SELECT cc.*, c.NOME AS CAMPANHA_NOME,
  assigned.NOME AS OPERADOR_NOME, calling.NOME AS OPERADOR_LIGACAO_NOME,
  c_.RAZAO AS CLIENTE_RAZAO, c_.FANTASIA AS CLIENTE_FANTASIA, c_.CIDADE AS CIDADE, c_.ESTADO AS ESTADO,
  COALESCE(cc.DESC_FONE1, c_.DESC_FONE1) AS DELPHI_DESC_FONE1,
  COALESCE(cc.DESC_FONE2, c_.DESC_FONE2) AS DELPHI_DESC_FONE2,
  COALESCE(cc.DESC_FONE3, c_.DESC_FONE3) AS DELPHI_DESC_FONE3
FROM campanhas_clientes cc
JOIN clientes c_ ON c_.CODIGO = cc.CLIENTE
JOIN campanhas c ON c.CODIGO = cc.CAMPANHA
LEFT JOIN operadores assigned ON assigned.CODIGO = cc.OPERADOR
LEFT JOIN operadores calling ON calling.CODIGO = cc.OPERADOR_LIGACAO`;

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
const stateHours = `(COALESCE(c_.ESTADO, '') = '' OR EXISTS (
  SELECT 1
  FROM operadores actor
  JOIN horarios turno ON turno.CODIGO = actor.HORARIO
  CROSS JOIN uf
  WHERE actor.CODIGO = ? AND uf.UF = c_.ESTADO
    AND ADDTIME(TIME(?), TIME_FORMAT(CONCAT(uf.FUSOHORARIO, ':00:00'), '%H:%i:%s'))
      BETWEEN TIME_FORMAT(turno.ENTRADA_1, '%H:%i:%s') AND TIME_FORMAT(turno.SAIDA_1, '%H:%i:%s')
))`;

const configurationSql = `SELECT DATE_FORMAT(${crmClock}, '%Y-%m-%d %H:%i:%s') AS referenceAt,
  settings.ORDERBY, settings.SEQUENCIADEORDENACAO, settings.ORDENACAO_APENAS_CIDADE,
  settings.FUSO_HORARIO, actor.LIGA_REPRESENTANTE,
  EXISTS (SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'operadores' AND COLUMN_NAME = 'LIGA_REPRESENTANTE_DIAS') AS hasRepresentativeDays,
  EXISTS (SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE()
    AND TABLE_NAME = 'prioridade_campanha') AS hasStatePriority
FROM operadores actor
LEFT JOIN (SELECT ORDERBY, SEQUENCIADEORDENACAO, ORDENACAO_APENAS_CIDADE, FUSO_HORARIO
  FROM parametros ORDER BY CODIGO LIMIT 1) settings ON 1=1
WHERE actor.CODIGO = ? LIMIT 1`;

function string(value: unknown): string {
  return typeof value === "string" ? value : Buffer.isBuffer(value) ? value.toString("utf8") : "";
}

function candidateQuery(actorId: number, config: QueueConfig, phase: DelphiQueueStage, exclusions: readonly number[]): Sql {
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
    const shared = phase === "q0" || phase === "q2";
    if (shared) {
      // Delphi's OR with NULL followed by OPERADOR <> -2 accepts only literal 0.
      where("cc.OPERADOR = 0 AND c_.OPERADOR <> -2");
      where("DATE(c.DATA_INI) <= DATE(?)", config.referenceAt);
      where(member, actorId);
      where(operatorGeography, actorId, actorId, actorId, actorId);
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
    else where("c.PAUSADA = 'NAO'");
    if (config.timeZoneByState) where(stateHours, actorId, config.referenceAt);
  }
  const order = phase === "q7" ? "cc.CODIGO DESC" : config.order;
  return {
    sql: `${rowProjection}
WHERE ${conditions.join("\n  AND ")}
ORDER BY ${order}
${phase === "q2" ? "LIMIT 1 OFFSET 1" : "LIMIT 1"}`,
    params,
  };
}

export async function selectDelphiQueueCandidate(
  tx: TenantTransaction,
  actorId: number,
  options: QueueOptions = {},
): Promise<DelphiQueueSelection> {
  integer(actorId);
  const statements: QueueSqlStatement[] = [];
  function read<T>(purpose: "ordering" | "candidate", statement: string, params: QueueSqlParam[]) {
    return executeQueueStatement<T>(tx, statements, purpose, statement, params);
  }
  const [row] = await read<Record<string, unknown>[]>("ordering", configurationSql, [actorId]);
  if (!row) return { candidate: null, statements };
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
    ? Number((await read<Array<{ days: number }>>(
        "ordering", "SELECT LIGA_REPRESENTANTE_DIAS AS days FROM operadores WHERE CODIGO = ? LIMIT 1", [actorId],
      ))[0]?.days ?? 0)
    : 0;
  const config = {
    referenceAt, order, representative, representativeDays,
    timeZoneByState: string(row["FUSO_HORARIO"]) === "S",
    hasStatePriority: Number(row["hasStatePriority"]) === 1,
  };
  const exclusions = [...new Set((options.excludedIds ?? []).map(id => integer(id)!))];
  if (options.finishedId !== undefined) exclusions.push(integer(options.finishedId)!);
  for (const stage of phases) {
    const { sql, params } = candidateQuery(actorId, config, stage, exclusions);
    const [row] = await executeQueueStatement<DelphiQueueCandidate[]>(tx, statements, "candidate", sql, params, delphiSelectionFile(stage));
    if (!row) continue;
    const branch = stage === "q1" && Number(row.AGENDA) === -100 ? "redial" : stage;
    const activeStates = config.hasStatePriority
      ? (await read<Array<{ ESTADO: unknown }>>("candidate",
          `SELECT DISTINCT ESTADO FROM prioridade_campanha
            WHERE COD_CAMPANHA = ? AND ATIVO = 'SIM' AND HORAINI <= TIME(?) AND HORAFIM >= TIME(?)
            ORDER BY ESTADO LIMIT 50`, [row.CAMPANHA, config.referenceAt, config.referenceAt],
        )).map(state => string(state.ESTADO).trim().toUpperCase())
      : [];
    const blockedStates = activeStates.includes(string(row.ESTADO).trim().toUpperCase()) ? activeStates : [];
    return { candidate: { branch, row, blockedStates }, statements };
  }
  return { candidate: null, statements };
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
