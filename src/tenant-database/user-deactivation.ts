import { createHash } from "node:crypto";
import { reconcileCoverage } from "./coverage-hooks";
import { compileDelphiQueueOrder } from "../telephony-runtime/delphi-queue-order";
import { releaseUnstartedQueueReservation } from "../telephony-runtime/queue-reservations";
import { queueStorage, reservedScheduleMatches, type QueueReservation } from "../telephony-runtime/queue-reservation-store";
import {
  deactivationError as fail, deactivationLimit, receiptTable, reviewTable,
  type DeactivationCommand, type Decision,
} from "./user-deactivation-contract";
import type { TenantTransaction } from "./transaction";

export const deactivationTables = ["operadores", "clientes", "campanhas", "campanhas_clientes",
  "campanhasxoperadores", "fidelizacoes", "historico_cli", "parametros", receiptTable, reviewTable];

type Actor = { CODIGO: number; ATIVO: string; NIVEL: string; SETOR?: number };
type Customer = { id: number; name: string; erp: string | null; active: boolean };
type Schedule = {
  CODIGO: number; CLIENTE: number; CAMPANHA: number; OPERADOR: number;
  OPERADOR_LIGACAO: number | null; CONCLUIDO: string | null; RESULTADO: number | null; customerExists: "0" | "1";
  scheduledAt: string | null; campaign: string | null; historyStarted: string | null; historyEnded: string | null;
  FIDELIZA: string | null; AGENDA: number | null;
};
type Receipt = { operationId: string; operatorId: number; loyaltyCount: number;
  decisions: Decision[]; pendingReview: number; erpCustomers: Customer[] };
type StoredCase = {
  operation_id: string; operator_id: number; actor_id: number; request_hash: string;
  erp_confirmed_at: string | null; receipt: string;
};
type ReviewItem = {
  schedule_id: number; customer_id: number; campaign_id: number;
  resolved_at: string | null; destination: number | null;
};
type Context = { tx: TenantTransaction; operatorId: number; actorId: number; active: boolean; reservations?: string; runtime: boolean };

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const marks = (values: readonly unknown[]) => values.map(() => "?").join(",");
const lock = (write: boolean) => write ? " FOR UPDATE" : "";
const scheduleProjection = `cc.CODIGO,cc.CLIENTE,cc.CAMPANHA,cc.OPERADOR,cc.OPERADOR_LIGACAO,cc.CONCLUIDO,
  cc.RESULTADO,cc.FIDELIZA,cc.AGENDA,CAST(c_.CODIGO IS NOT NULL AS CHAR) AS customerExists,CAST(cc.DT_AGENDAMENTO AS CHAR) AS scheduledAt,c.NOME AS campaign,
  CAST(cc.DATA_HORA_LIG AS CHAR) AS historyStarted, CAST(cc.DATA_HORA_FIM AS CHAR) AS historyEnded`;
const scheduleLabel = (row: Schedule) => ({
  id: row.CODIGO, customerId: row.CLIENTE, campaignId: row.CAMPANHA,
  campaign: row.campaign, scheduledAt: row.scheduledAt,
});

async function authorize(tx: TenantTransaction, command: DeactivationCommand, write: boolean): Promise<Context> {
  const { actorId, operatorId } = command;
  const restricted = tx.tenant === "nunes";
  const rows = await tx.execute<Actor[]>(
    `SELECT CODIGO,ATIVO,NIVEL${restricted ? ",SETOR" : ""} FROM operadores
     WHERE CODIGO IN (?,?) ORDER BY CODIGO${lock(write)}`, [actorId, operatorId],
  );
  const actor = rows.find(row => row.CODIGO === actorId);
  if (actor?.ATIVO !== "SIM" || actor.NIVEL !== "ADMIN" || (restricted && actor.SETOR !== 3))
    return fail("FORBIDDEN");
  const operator = rows.find(row => row.CODIGO === operatorId);
  if (!operator) return fail("NOT_FOUND");
  const reservationTable = queueStorage(tx.tenant).reservations;
  const required = [receiptTable, reviewTable];
  const optional = [reservationTable, "telephony_operator_state", "telephony_calls"];
  const written = ["operadores", "campanhas_clientes", "historico_cli", "fidelizacoes", ...required, reservationTable];
  const all = [...new Set([...written, ...optional, ...deactivationTables])];
  const engines = await tx.execute<{ name: string; engine: string }[]>(
    `SELECT TABLE_NAME AS name,ENGINE AS engine FROM information_schema.TABLES
     WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (${marks(all)})`, all,
  );
  const names = new Map(engines.map(row => [row.name, row.engine]));
  if (deactivationTables.some(name => names.get(name) !== "InnoDB") ||
      optional.some(name => names.has(name) && names.get(name) !== "InnoDB"))
    return fail("UNAVAILABLE");
  const triggers = await tx.execute<unknown[]>(
    `SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE()
     AND EVENT_OBJECT_TABLE IN (${marks(written)}) LIMIT 1`, written,
  );
  if (triggers.length) return fail("UNAVAILABLE");
  return { tx, actorId, operatorId, active: operator.ATIVO?.trim().toUpperCase() !== "NAO",
    ...(names.has(reservationTable) ? { reservations: reservationTable } : {}),
    runtime: names.has("telephony_operator_state") };
}

async function destinations(tx: TenantTransaction, campaigns: number[], source: number, write: boolean) {
  if (!campaigns.length) return [];
  return tx.execute<{ campaignId: number; id: number; name: string }[]>(
    `SELECT DISTINCT co.CAMPANHA AS campaignId,o.CODIGO AS id,o.NOME AS name
     FROM campanhasxoperadores co JOIN campanhas c ON c.CODIGO=co.CAMPANHA JOIN operadores o ON o.CODIGO=co.OPERADOR
     WHERE co.CAMPANHA IN (${marks(campaigns)}) AND o.CODIGO<>? AND o.ATIVO='SIM'
       AND o.NIVEL IN ('ATIVO','AMBOS','ADMIN') ORDER BY co.CAMPANHA,o.CODIGO LIMIT 16001${lock(write)}`,
    [...campaigns, source],
  );
}

function assertSize(rows: readonly unknown[]) {
  if (rows.length > deactivationLimit) fail("TOO_LARGE");
}

async function snapshot(context: Context, write: boolean) {
  const { tx, operatorId, reservations, runtime } = context;
  const locking = lock(write);
  const claimRows = reservations ? await tx.execute<QueueReservation[]>(
    `SELECT * FROM ${reservations} WHERE operator_id=? ORDER BY schedule_id${locking}`, [operatorId],
  ) : [];
  const [state] = runtime ? await tx.execute<{ active_call_id: string | null }[]>(
    "SELECT active_call_id FROM telephony_operator_state WHERE operator_id=?" + locking, [operatorId],
  ) : [];
  const [order] = await tx.execute<{ ORDERBY: string; SEQUENCIADEORDENACAO: string; ORDENACAO_APENAS_CIDADE: string }[]>(
    "SELECT ORDERBY,SEQUENCIADEORDENACAO,ORDENACAO_APENAS_CIDADE FROM parametros ORDER BY CODIGO LIMIT 1" + locking,
  );
  let configuredOrder = "cc.DT_AGENDAMENTO,cc.CODIGO";
  if (order?.ORDERBY) {
    try {
      configuredOrder = compileDelphiQueueOrder(order.ORDERBY, order.SEQUENCIADEORDENACAO ?? "", order.ORDENACAO_APENAS_CIDADE ?? "");
    } catch {
      // An unsupported dialing order falls back to the earliest schedule.
    }
  }
  const schedules = await tx.execute<Schedule[]>(
    `SELECT ${scheduleProjection} FROM campanhas_clientes cc
     LEFT JOIN clientes c_ ON c_.CODIGO=cc.CLIENTE LEFT JOIN campanhas c ON c.CODIGO=cc.CAMPANHA
     WHERE (cc.OPERADOR=? AND (cc.CONCLUIDO IS NULL OR cc.CONCLUIDO='NAO'))
        OR (cc.OPERADOR_LIGACAO=? AND (cc.CONCLUIDO<>'SIM' OR cc.CONCLUIDO IS NULL OR COALESCE(cc.RESULTADO,0)=0))
        ${claimRows.length ? `OR cc.CODIGO IN (${marks(claimRows)})` : ""}
        ${reservations ? `OR (cc.OPERADOR=? AND EXISTS (SELECT 1 FROM ${reservations} r WHERE r.schedule_id=cc.CODIGO))` : ""}
     ORDER BY CASE WHEN cc.AGENDA=-100 AND cc.DT_AGENDAMENTO<=@inpulse_crm_transfer_at THEN 0
       WHEN cc.AGENDA IN (-200,-102,-250,-240,-245,-260,-270,-280) THEN 1 ELSE 2 END,
       CASE WHEN cc.AGENDA=-100 AND cc.DT_AGENDAMENTO<=@inpulse_crm_transfer_at THEN cc.DT_AGENDAMENTO END DESC,
       ${configuredOrder},cc.CODIGO LIMIT ${deactivationLimit + 1}${locking}`,
    [operatorId, operatorId, ...claimRows.map(row => row.schedule_id), ...(reservations ? [operatorId] : [])],
  );
  assertSize(schedules);
  const loyalty = await tx.execute<{ CODIGO: number; CLIENTE: number; QTDE_FIDELIZAR: number }[]>(
    `SELECT f.CODIGO,f.CLIENTE,f.QTDE_FIDELIZAR FROM fidelizacoes f
      LEFT JOIN campanhas_clientes origin ON origin.CODIGO=f.CC_CODIGO AND origin.CLIENTE=f.CLIENTE
      WHERE f.QTDE_FIDELIZAR>0 AND (f.OPERADOR_CRIACAO=? OR
        (COALESCE(f.OPERADOR_CRIACAO,0)=0 AND origin.OPERADOR_LIGACAO=?))
      ORDER BY f.CODIGO LIMIT ${deactivationLimit + 1}${locking}`, [operatorId, operatorId],
  );
  assertSize(loyalty);
  const customerIds = [...new Set([...schedules.map(row => row.CLIENTE), ...loyalty.map(row => row.CLIENTE)])];
  const customerRows = await tx.execute<(Omit<Customer, "active"> & { active: number | string; owner: number })[]>(
    `SELECT CODIGO AS id,RAZAO AS name,CAST(COD_ERP AS CHAR) AS erp,ATIVO='SIM' AS active,OPERADOR AS owner
     FROM clientes WHERE OPERADOR=? ${customerIds.length ? `OR CODIGO IN (${marks(customerIds)})` : ""}
     ORDER BY CODIGO LIMIT ${deactivationLimit + 1}${locking}`, [operatorId, ...customerIds],
  );
  const customers = customerRows.map(({ id, name, erp, active }) => ({ id, name, erp, active: Number(active) === 1 }));
  const erpIds = new Set([
    ...customerRows.filter(row => row.owner === operatorId).map(row => row.id),
    ...loyalty.map(row => row.CLIENTE),
    ...schedules.filter(row => row.OPERADOR === operatorId).map(row => row.CLIENTE),
  ]);
  const claims = new Map(claimRows.map(row => [row.schedule_id, row]));
  const byId = new Map(schedules.map(row => [row.CODIGO, row]));
  const blocked = new Set<number>();
  for (const claim of claimRows) {
    const row = byId.get(claim.schedule_id);
    const legacyCallStarted = row?.historyStarted && !row.historyStarted.startsWith("0000") &&
      (!row.historyEnded || row.historyEnded < row.historyStarted);
    if (claim.call_id || claim.legacy_state || claim.branch === "q7" || legacyCallStarted || !reservedScheduleMatches(claim, row))
      blocked.add(claim.schedule_id);
  }
  for (const row of schedules) {
    if (row.OPERADOR_LIGACAO === operatorId && !claims.has(row.CODIGO)) blocked.add(row.CODIGO);
  }
  const chosen = new Map<number, Schedule>();
  const rest: Schedule[] = [];
  for (const row of schedules) {
    if (row.OPERADOR !== operatorId) continue;
    const ownClaim = claims.has(row.CODIGO);
    if (row.CONCLUIDO !== "NAO" && row.CONCLUIDO !== null && !ownClaim ||
        row.OPERADOR_LIGACAO && !ownClaim || row.customerExists === "0" || !row.scheduledAt || row.scheduledAt.startsWith("0000")) {
      rest.push(row);
      continue;
    }
    const previous = chosen.get(row.CLIENTE);
    if (previous && !ownClaim) {
      rest.push(row);
      continue;
    }
    if (previous) rest.push(previous);
    chosen.set(row.CLIENTE, row);
  }
  const next = [...chosen.values()], options = await destinations(tx, [...new Set(next.map(row => row.CAMPANHA))], operatorId, write);
  if (options.length > 16000) return fail("TOO_LARGE");
  const knownCustomers = new Set(customers.map(customer => customer.id));
  for (const id of customerIds) if (!knownCustomers.has(id)) customers.push({ id, name: "Cadastro indisponível", erp: null, active: false });
  assertSize(customers);
  const view = {
    active: context.active, customers, loyaltyCount: loyalty.length,
    next: next.map(scheduleLabel), review: rest.map(scheduleLabel),
    returning: claimRows.filter(claim => claim.original_owner !== operatorId).map(claim => claim.schedule_id),
    blocked: [...blocked], activeCall: Boolean(state?.active_call_id), options,
  };
  const version = digest([tx.tenant, operatorId, view, schedules, loyalty, claimRows, customerRows]);
  return { view: { ...view, version }, next, rest, loyalty, claimRows, erpCustomers: customers.filter(row => row.active && erpIds.has(row.id)) };
}

function validDestination(options: { campaignId: number; id: number }[], campaign: number, destination: number) {
  return destination === 0 || options.some(option => option.campaignId === campaign && option.id === destination);
}

async function existingCase(tx: TenantTransaction, operatorId: number, operationId?: string, write = false) {
  const [stored] = await tx.execute<StoredCase[]>(
    `SELECT operation_id,operator_id,actor_id,request_hash,CAST(erp_confirmed_at AS CHAR) AS erp_confirmed_at,receipt
     FROM ${receiptTable} WHERE operator_id=? ${operationId ? "AND operation_id=?" : ""}
     ORDER BY created_at DESC,operation_id DESC LIMIT 1${lock(write)}`,
    operationId ? [operatorId, operationId] : [operatorId],
  );
  return stored;
}

async function apply(context: Context, command: Extract<DeactivationCommand, { action: "apply" }>) {
  const { tx, operatorId, actorId } = context;
  const { operationId, decisions, version } = command;
  const requestHash = digest(command);
  const stored = await existingCase(tx, operatorId, operationId, true);
  if (stored) {
    if (stored.actor_id !== actorId || stored.request_hash !== requestHash) return fail("CHANGED");
    return JSON.parse(stored.receipt) as Receipt;
  }
  if (!context.active) return fail("CHANGED");
  const { view, next, rest, loyalty, claimRows, erpCustomers } = await snapshot(context, true);
  if (view.activeCall || view.blocked.length) return fail("CALL_PENDING");
  if (view.version !== version) return fail("CHANGED");
  const moves = new Map(decisions.map(item => [item.scheduleId, item.destination]));
  if (next.length !== moves.size || next.some(row => !moves.has(row.CODIGO) ||
    !validDestination(view.options, row.CAMPANHA, moves.get(row.CODIGO)!))) return fail("DESTINATION");
  for (const claim of claimRows) await releaseUnstartedQueueReservation(tx, claim);
  for (let start = 0; start < decisions.length; start += 500) {
    const batch = decisions.slice(start, start + 500);
    const result = await tx.execute<{ affectedRows: number }>(
      `UPDATE campanhas_clientes SET OPERADOR=CASE CODIGO ${batch.map(() => "WHEN ? THEN ?").join(" ")} END,FIDELIZA=NULL
       WHERE CODIGO IN (${marks(batch)}) AND OPERADOR=? AND (CONCLUIDO='NAO' OR CONCLUIDO IS NULL)
         AND COALESCE(OPERADOR_LIGACAO,0)=0`,
      [...batch.flatMap(item => [item.scheduleId, item.destination]), ...batch.map(item => item.scheduleId), operatorId],
    );
    if (result.affectedRows !== batch.length) return fail("CHANGED");
    await reconcileCoverage(tx, batch.map(item => item.scheduleId));
  }
  if (loyalty.length) await tx.execute(
    `UPDATE fidelizacoes SET QTDE_FIDELIZAR=0 WHERE CODIGO IN (${marks(loyalty)}) AND QTDE_FIDELIZAR>0`,
    loyalty.map(row => row.CODIGO),
  );
  const updated = await tx.execute<{ affectedRows: number }>(
    "UPDATE operadores SET ATIVO='NAO' WHERE CODIGO=? AND NOT (ATIVO <=> 'NAO')", [operatorId],
  );
  if (updated.affectedRows !== 1) return fail("CHANGED");
  const receipt: Receipt = { operationId, operatorId, loyaltyCount: loyalty.length, decisions,
    pendingReview: rest.length, erpCustomers };
  await tx.execute(
    `INSERT INTO ${receiptTable} (operation_id,request_hash,operator_id,actor_id,created_at,receipt)
     VALUES (?,?,?,?,UTC_TIMESTAMP(),?)`, [operationId, requestHash, operatorId, actorId, JSON.stringify(receipt)],
  );
  for (let start = 0; start < rest.length; start += 500) {
    const batch = rest.slice(start, start + 500);
    await tx.execute(
      `INSERT INTO ${reviewTable} (operation_id,schedule_id,customer_id,campaign_id)
       VALUES ${batch.map(() => "(?,?,?,?)").join(",")}`,
      batch.flatMap(row => [operationId, row.CODIGO, row.CLIENTE, row.CAMPANHA]),
    );
  }
  return receipt;
}

async function reviewCase(context: Context, command: Exclude<DeactivationCommand, { action: "apply" | "preview" }>) {
  const { tx, operatorId, actorId, reservations } = context;
  const write = command.action !== "review";
  const stored = await existingCase(tx, operatorId, "operationId" in command ? command.operationId : undefined, write);
  if (!stored) return command.action === "review" ? null : fail("NOT_FOUND");
  const operationId = stored.operation_id;
  const receipt = JSON.parse(stored.receipt) as Receipt;
  if (command.action === "confirmErp") {
    if (!stored.erp_confirmed_at) await tx.execute(
      `UPDATE ${receiptTable} SET erp_confirmed_at=UTC_TIMESTAMP(),erp_confirmed_by=? WHERE operation_id=?`, [actorId, operationId]);
    return { confirmed: true };
  }
  const selected = command.action === "resolve" ? command.decision.scheduleId : undefined;
  const items = await tx.execute<ReviewItem[]>(
    `SELECT schedule_id,customer_id,campaign_id,CAST(resolved_at AS CHAR) AS resolved_at,destination FROM ${reviewTable}
     WHERE operation_id=? ${selected === undefined ? "" : "AND schedule_id=?"} ORDER BY schedule_id${lock(write)}`,
    selected === undefined ? [operationId] : [operationId, selected],
  );
  const rows = items.length ? await tx.execute<Schedule[]>(
    `SELECT ${scheduleProjection} FROM campanhas_clientes cc LEFT JOIN clientes c_ ON c_.CODIGO=cc.CLIENTE LEFT JOIN campanhas c ON c.CODIGO=cc.CAMPANHA
     WHERE cc.CODIGO IN (${marks(items)}) ORDER BY cc.CODIGO${lock(write)}`, items.map(item => item.schedule_id),
  ) : [];
  const byId = new Map(rows.map(row => [row.CODIGO, row]));
  const busy = reservations && items.length ? await tx.execute<{ schedule_id: number }[]>(
    `SELECT schedule_id FROM ${reservations} WHERE schedule_id IN (${marks(items)})${lock(write)}`,
    items.map(item => item.schedule_id),
  ) : [];
  const busyIds = new Set(busy.map(row => row.schedule_id));
  const options = await destinations(tx, [...new Set(items.filter(item => !item.resolved_at).map(item => item.campaign_id))], operatorId, write);
  if (options.length > 16000) return fail("TOO_LARGE");
  const summaries = items.map(item => {
    const row = byId.get(item.schedule_id);
    const reserved = busyIds.has(item.schedule_id);
    const alreadyResolved = !row || row.OPERADOR !== operatorId || row.CLIENTE !== item.customer_id ||
      row.CAMPANHA !== item.campaign_id || !reserved && row.CONCLUIDO === "SIM" && Number(row.RESULTADO) !== 0;
    const isBlocked = !alreadyResolved && (reserved || Boolean(row.OPERADOR_LIGACAO) || row.CONCLUIDO === "SIM");
    return { id: item.schedule_id, customerId: item.customer_id, campaignId: item.campaign_id,
      campaign: row?.campaign ?? null, scheduledAt: row?.scheduledAt ?? null, resolved: !!item.resolved_at,
      destination: item.destination, alreadyResolved, blocked: isBlocked, version: digest([operationId, item, row, reserved]) };
  });
  if (command.action === "review") {
    const cases = await tx.execute<{ operationId: string; createdAt: string }[]>(
      `SELECT operation_id AS operationId,CAST(created_at AS CHAR) AS createdAt FROM ${receiptTable}
       WHERE operator_id=? ORDER BY created_at DESC,operation_id DESC`, [operatorId],
    );
    return { receipt, options, items: summaries, cases, erpConfirmed: Boolean(stored.erp_confirmed_at) };
  }
  const [item] = summaries, { destination } = command.decision;
  if (!item) return fail("NOT_FOUND");
  if (item.resolved) {
    if (item.destination === (item.alreadyResolved ? null : destination) || item.destination === destination) return { resolved: true };
    return fail("CHANGED");
  }
  if (item.version !== command.version) return fail("CHANGED");
  if (item.blocked) return fail("CALL_PENDING");
  if (!item.alreadyResolved) {
    if (!validDestination(options, item.campaignId, destination)) return fail("DESTINATION");
    const result = await tx.execute<{ affectedRows: number }>(
      `UPDATE campanhas_clientes SET OPERADOR=?,FIDELIZA=NULL WHERE CODIGO=? AND OPERADOR=?
       AND (CONCLUIDO='NAO' OR CONCLUIDO IS NULL) AND COALESCE(OPERADOR_LIGACAO,0)=0`, [destination, item.id, operatorId],
    );
    if (result.affectedRows !== 1) return fail("CHANGED");
    await reconcileCoverage(tx, [item.id]);
  }
  await tx.execute(
    `UPDATE ${reviewTable} SET actor_id=?,destination=?,resolved_at=UTC_TIMESTAMP() WHERE operation_id=? AND schedule_id=?`,
    [actorId, item.alreadyResolved ? null : destination, operationId, item.id],
  );
  return { resolved: true };
}

export async function runDeactivation(tx: TenantTransaction, command: DeactivationCommand) {
  const context = await authorize(tx, command, command.action !== "preview" && command.action !== "review");
  if (command.action === "preview") return (await snapshot(context, false)).view;
  if (command.action === "apply") return apply(context, command);
  return reviewCase(context, command);
}
