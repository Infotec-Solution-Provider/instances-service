import { createHash } from "node:crypto";
import { TenantDatabaseError } from "../tenant-database/error";
import type { TenantDatabase } from "../tenant-database/tenant-database";
import type { TenantTransaction } from "../tenant-database/transaction";

export interface ScheduleActionResult { scheduleId: number; replayed?: true }
const tenant = "odim";
const tables = [
  "campanhas_clientes", "campanhas_clientes_log", "campanhas_clientes_validade", "telephony_schedule_edits",
  "clientes", "operadores", "campanhas", "feriados", "parametros", "propostas", "_log", "_logdetalhe",
];
const triggerSignatures: Record<string, string> = {
  tg_campanhas_clientes: "BEFORE INSERT 5497f7505e76c1ef2662c09d7bf5323b9aedb95d",
  tg_campanhas_clientes_alt: "BEFORE UPDATE 993da8615100b8b5e0c546b4d9d1a46569b1db68",
  tg_campanhas_clientes_delete: "BEFORE DELETE 5888142c8300baf7427e7868480c63b17b740bf3",
  tg_campanhas_clientes_new: "AFTER INSERT cabad465e906b74187cca3d6082a88dcbc17d89a",
};
const snapshotColumns = [
  "CLIENTE", "CAMPANHA", "DT_RESULTADO", "DT_AGENDAMENTO", "RESULTADO", "CONCLUIDO",
  "ORDEM", "OPERADOR", "OPERADOR_LIGACAO", "DATA_HORA_LIG", "TELEFONE_LIGADO",
  "DATA_HORA_FIM", "AGENDA", "FIDELIZA", "MANUAL",
];
const businessColumns = [...snapshotColumns, "FONE1", "FONE2", "FONE3", "DESC_FONE1", "DESC_FONE2", "DESC_FONE3"];
const snapshotSql = businessColumns.map(column => `CAST(${column} AS CHAR) AS ${column}`).join(",");
const id = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fail = (code: string): never => { throw new TenantDatabaseError(`TENANT_SCHEDULE_${code}`); };
type Snapshot = Record<string, string | null>;
type Mutation = { affectedRows: number; insertId: number };
type Create = { action: "CREATE"; operationId: string; actorId: number; scheduledAt: string; customerId: number; operatorId: number; campaignId: number };
type Reschedule = { action: "RESCHEDULE"; operationId: string; actorId: number; scheduledAt: string; scheduleId: number; version: string };

function parse(input: unknown): Create | Reschedule {
  if (!input || typeof input !== "object" || Array.isArray(input)) return fail("INVALID");
  const { action, operationId, actorId, scheduledAt, ...fields } = input as Record<string, unknown>;
  if (!id(actorId) || typeof operationId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(operationId) ||
      typeof scheduledAt !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/.test(scheduledAt) ||
      scheduledAt < "1000-01-01T00:00:00") return fail("INVALID");
  const date = new Date(scheduledAt + "Z");
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 19) !== scheduledAt) return fail("INVALID");
  const base = { operationId, actorId, scheduledAt };
  if (action === "CREATE") {
    const { customerId, operatorId, campaignId, ...extra } = fields;
    if (Object.keys(extra).length || !id(customerId) || !(operatorId === 0 || id(operatorId)) || !id(campaignId))
      return fail("INVALID");
    return { ...base, action, customerId, operatorId, campaignId };
  }
  const { scheduleId, version, ...extra } = fields;
  if (action !== "RESCHEDULE" || Object.keys(extra).length || !id(scheduleId) ||
      typeof version !== "string" || !/^[a-f0-9]{64}$/.test(version)) return fail("INVALID");
  return { ...base, action, scheduleId, version };
}

async function verifyTriggers(tx: TenantTransaction) {
  const triggers = await tx.execute<{ name: string; hash: string; timing: string; event: string; tableName: string }[]>(
    "SELECT TRIGGER_NAME AS name,CAST(SHA1(ACTION_STATEMENT) AS CHAR) AS hash,ACTION_TIMING AS timing,EVENT_MANIPULATION AS event,EVENT_OBJECT_TABLE AS tableName FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND LOWER(EVENT_OBJECT_TABLE) IN ('campanhas_clientes','campanhas_clientes_log','telephony_schedule_edits','_log','_logdetalhe')",
  );
  if (triggers.length !== Object.keys(triggerSignatures).length ||
      triggers.some(row => row.tableName.toLowerCase() !== "campanhas_clientes" ||
        triggerSignatures[row.name] !== `${row.timing} ${row.event} ${row.hash}`)) fail("UNREVIEWED_TRIGGERS");
}

async function validateTime(tx: TenantTransaction, date: string, rescheduling: boolean) {
  const settings = await tx.execute<{ holiday: string | null; log: string | null; now: string }[]>(
    "SELECT AGENDA_FERIADO AS holiday,GRAVARLOG AS log,DATE_FORMAT(NOW(),'%Y-%m-%d %H:%i:%s') AS now FROM parametros ORDER BY CODIGO LIMIT 2 LOCK IN SHARE MODE",
  );
  const rule = settings[0];
  if (settings.length !== 1 || !rule || date <= rule.now) fail("INVALID");
  if (rescheduling && rule?.log !== "N") fail("UNSAFE_TO_EDIT");
  if (rule?.holiday === "NAO") {
    const holidays = await tx.execute<unknown[]>(
      "SELECT CODIGO FROM feriados WHERE DATA=? LIMIT 1 LOCK IN SHARE MODE", [date.slice(0, 10)],
    );
    if (holidays.length) fail("HOLIDAY_BLOCKED");
  }
  return rule!.now;
}

async function loadSchedule(tx: TenantTransaction, scheduleId: number): Promise<Snapshot> {
  const [snapshot] = await tx.execute<Snapshot[]>(
    `SELECT ${snapshotSql} FROM campanhas_clientes WHERE CODIGO=? FOR UPDATE`, [scheduleId],
  );
  if (!snapshot) return fail("CHANGED");
  return snapshot;
}

async function lastLogId(tx: TenantTransaction) {
  const [previous] = await tx.execute<{ id: number | null }[]>(
    "SELECT MAX(CODIGOLOG) AS id FROM campanhas_clientes_log",
  );
  return previous?.id ?? 0;
}

function completePhone(number: string | null | undefined, area: string | null | undefined): string {
  const phone = String(number ?? "").trim();
  const prefix = String(area ?? "").trim();
  if (/^\d{10,12}$/.test(phone)) return phone;
  return /^\d{8,9}$/.test(phone) && /^[1-9]\d$/.test(prefix) ? prefix + phone : "";
}

async function createSchedule(tx: TenantTransaction, command: Create, date: string) {
  const { customerId, operatorId, campaignId } = command;
  const [customer] = await tx.execute<Snapshot[]>(
    "SELECT ATIVO,OPERADOR_LOGIN,AREA1,AREA2,AREA3,FONE1,FONE2,FONE3,DESC_FONE1,DESC_FONE2,DESC_FONE3 FROM clientes WHERE CODIGO=? FOR UPDATE", [customerId],
  );
  if (!customer || customer["ATIVO"] !== "SIM") return fail("INACTIVE");
  const pending = await tx.execute<unknown[]>(
    "SELECT CODIGO FROM campanhas_clientes WHERE CLIENTE=? AND CONCLUIDO='NAO' LIMIT 1 FOR UPDATE", [customerId],
  );
  if (pending.length) return fail("PENDING");
  const campaign = await tx.execute<unknown[]>(
    "SELECT CODIGO FROM campanhas WHERE CODIGO=? LOCK IN SHARE MODE", [campaignId],
  );
  if (campaign.length !== 1) return fail("CAMPAIGN");
  const operators = customer["OPERADOR_LOGIN"] ? await tx.execute<{ id: number }[]>(
    "SELECT CODIGO AS id FROM operadores WHERE LOGIN=? LIMIT 2 LOCK IN SHARE MODE", [customer["OPERADOR_LOGIN"]],
  ) : [];
  if (operators.length > 1) return fail("UNSAFE_TO_EDIT");
  const logOperator = operators[0]?.id ?? operatorId;
  const phones = [1, 2, 3].map(slot => completePhone(customer[`FONE${slot}`], customer[`AREA${slot}`]));
  const descriptions = phones.map((phone, index) => phone ? customer[`DESC_FONE${index + 1}`] ?? null : null);
  const lastLog = await lastLogId(tx);
  const result = await tx.execute<Mutation>(
    `INSERT INTO campanhas_clientes
     (CLIENTE,CAMPANHA,OPERADOR,DT_AGENDAMENTO,CONCLUIDO,AGENDA,ORDEM,OPERADOR_LIGACAO,MANUAL,FONE1,FONE2,FONE3,
      DESC_FONE1,DESC_FONE2,DESC_FONE3,DATA_HORA_LIG,DATA_HORA_FIM,DT_RESULTADO,RESULTADO,TELEFONE_LIGADO,FIDELIZA)
     VALUES (?,?,?,?,'NAO',0,0,0,'S',?,?,?,?,?,?,NULL,NULL,NULL,0,'',NULL)`,
    [customerId, campaignId, operatorId, date, ...phones, ...descriptions],
  );
  if (result.affectedRows !== 1 || !id(result.insertId)) return fail("CHANGED");
  const after = await loadSchedule(tx, result.insertId);
  if (after["CLIENTE"] !== String(customerId) || after["CAMPANHA"] !== String(campaignId) ||
      after["OPERADOR"] !== String(operatorId) || after["DT_AGENDAMENTO"] !== date ||
      after["CONCLUIDO"] !== "NAO" || after["OPERADOR_LIGACAO"] !== "0" || after["AGENDA"] !== "0" ||
      after["ORDEM"] !== "0" || after["MANUAL"] !== "S" || after["FIDELIZA"] !== null ||
      after["DATA_HORA_LIG"] !== null || after["DATA_HORA_FIM"] !== null ||
      phones.some((phone, index) => after[`FONE${index + 1}`] !== phone) ||
      descriptions.some((description, index) => after[`DESC_FONE${index + 1}`] !== description)) return fail("CHANGED");
  const log = await tx.execute<unknown[]>(
    "SELECT CODIGOLOG FROM campanhas_clientes_log FORCE INDEX(PRIMARY) WHERE CODIGOLOG>? AND CODIGO=? AND OPERADOR=? AND CAMPO='DT_AGENDAMENTO' AND OLD_VALOR IS NULL AND NEW_VALOR=? AND MODULO='TG_CAMPANHAS_CLIENTES_NEW' AND OPERACAO='INSERCAO' LIMIT 2",
    [lastLog, result.insertId, logOperator, date],
  );
  if (log.length !== 1) return fail("CHANGED");
  return { scheduleId: result.insertId, before: {}, after };
}

async function reschedule(tx: TenantTransaction, command: Reschedule, date: string, now: string) {
  const { scheduleId, version } = command;
  const before = await loadSchedule(tx, scheduleId);
  if (sha([scheduleId, Object.fromEntries(snapshotColumns.map(column => [column, before[column]]))]) !== version)
    return fail("CHANGED");
  // A reserved/assigned schedule may already be in call preparation before CRM receives a trace.
  if (before["CONCLUIDO"] !== "NAO" || before["OPERADOR"] !== "0" || before["OPERADOR_LIGACAO"] !== "0" ||
      !["0", "1"].includes(before["AGENDA"] ?? "") || before["DATA_HORA_LIG"] !== null ||
      before["DATA_HORA_FIM"] !== null || (before["TELEFONE_LIGADO"] ?? "") !== "" ||
      !before["DT_AGENDAMENTO"] || before["DT_AGENDAMENTO"] <= now) return fail("UNSAFE_TO_EDIT");
  const validity = await tx.execute<unknown[]>(
    "SELECT codigo_campanhaclientes FROM campanhas_clientes_validade WHERE codigo_campanhaclientes=? FOR UPDATE", [scheduleId],
  );
  if (validity.length) return fail("UNSAFE_TO_EDIT");
  if (date === before["DT_AGENDAMENTO"]) return fail("INVALID");
  const lastLog = await lastLogId(tx);
  const result = await tx.execute<Mutation>("UPDATE campanhas_clientes SET DT_AGENDAMENTO=? WHERE CODIGO=?", [date, scheduleId]);
  if (result.affectedRows !== 1) return fail("CHANGED");
  const after = await loadSchedule(tx, scheduleId);
  if (after["DT_AGENDAMENTO"] !== date ||
      businessColumns.some(column => column !== "DT_AGENDAMENTO" && before[column] !== after[column])) return fail("CHANGED");
  const log = await tx.execute<unknown[]>(
    "SELECT CODIGOLOG FROM campanhas_clientes_log FORCE INDEX(PRIMARY) WHERE CODIGOLOG>? AND CODIGO=? AND OPERADOR=0 AND CAMPO='DT_AGENDAMENTO' AND OLD_VALOR=? AND NEW_VALOR=? AND MODULO='TG_CAMPANHAS_CLIENTES_ALT' AND OPERACAO='EDICAO' LIMIT 2",
    [lastLog, scheduleId, before["DT_AGENDAMENTO"], date],
  );
  if (log.length !== 1) return fail("CHANGED");
  return { scheduleId, before, after };
}

export async function executeScheduleAction(db: Pick<TenantDatabase, "transaction">, input: unknown): Promise<ScheduleActionResult> {
  const command = parse(input);
  const { actorId, operationId } = command;
  const hash = sha(command);
  return db.transaction(tenant, "crm.schedule.odim.write", tables, async tx => {
    const actors = await tx.execute<{ id: number; active: string; role: string }[]>(
      "SELECT CODIGO AS id,ATIVO AS active,NIVEL AS role FROM operadores WHERE CODIGO IN (?,?) ORDER BY CODIGO LOCK IN SHARE MODE",
      [actorId, command.action === "CREATE" ? command.operatorId : actorId],
    );
    const actor = actors.find(row => row.id === actorId);
    if (actor?.active !== "SIM" || actor.role !== "ADMIN") return fail("FORBIDDEN");
    const [receipt] = await tx.execute<{ scheduleId: number; actorId: number; hash: string }[]>(
      "SELECT schedule_id AS scheduleId,actor_id AS actorId,request_hash AS hash FROM telephony_schedule_edits WHERE operation_id=? FOR UPDATE",
      [operationId],
    );
    if (receipt) {
      if (receipt.actorId !== actorId || receipt.hash !== hash) return fail("OPERATION_REUSED");
      return { scheduleId: receipt.scheduleId, replayed: true };
    }
    if (command.action === "CREATE" && command.operatorId !== 0 &&
        !actors.some(row => row.id === command.operatorId && row.active === "SIM")) return fail("OPERATOR");
    await verifyTriggers(tx);
    const date = command.scheduledAt.replace("T", " ");
    const now = await validateTime(tx, date, command.action === "RESCHEDULE");
    const change = command.action === "CREATE"
      ? await createSchedule(tx, command, date)
      : await reschedule(tx, command, date, now);
    const saved = await tx.execute<Mutation>(
      "INSERT INTO telephony_schedule_edits (operation_id,request_hash,schedule_id,actor_id,before_json,after_json,created_at) VALUES (?,?,?,?,?,?,UTC_TIMESTAMP())",
      [operationId, hash, change.scheduleId, actorId, JSON.stringify(change.before), JSON.stringify(change.after)],
    );
    if (saved.affectedRows !== 1) return fail("CHANGED");
    return { scheduleId: change.scheduleId };
  });
}
