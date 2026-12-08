import { Prisma } from "@prisma/client";
import {
  operationalLogDestinationAllowed, operationalLogOperatorId, operationalLogPolicyClient, operationalLogTimeZone, readOperationalLogPolicy,
  readSharedInfotecPolicy, samePolicyDestination, type AllowedOperator, type OperationalLogPolicy,
} from "../services/operational-log-policy.service";
import { sharedInfotecConfigured, sharedInfotecDestination, sharedInfotecEnabled, withSharedInfotecPolicyStore } from "../services/shared-infotec-operational-log.service";
import { getTenantDatabase } from "../services/tenant-database.service";
import { archiveTable } from "../tenant-database/operational-log-retention";
import ServersService from "../services/servers.service";
import { AdminProtocolError, requireRevision, type AdminCommand, type AdminMutationResult, type AdminSetting } from "./admin-protocol";
import { prismaQuery } from "./instance-settings";
import { decodeAdminReceipt, diff, encodeAdminReceipt, readReceipt, requireTransactional, snapshot, tenant, writeReceipt } from "./settings-utils";

export const operationalLogSource = "operational-log";
const settingKey = "CRM_OPERATIONAL_LOG_ALLOWED_USER_IDS";
type OperatorOption = AllowedOperator & { name: string | null };

function idsFromChange(command: AdminCommand): number[] {
  const [change] = command.changes ?? [];
  if (command.changes?.length !== 1 || change?.key !== settingKey)
    throw new AdminProtocolError(400, "Informe os usuários permitidos no log operacional.");
  if (change.action === "reset" || change.action === "remove") return [];
  const ids = change.value;
  if (!Array.isArray(ids) || !ids.every(operationalLogOperatorId) || new Set(ids).size !== ids.length)
    throw new AdminProtocolError(400, "Selecione usuários válidos, sem repetições.");
  return ids.slice().sort((first, second) => first - second);
}

async function readCrmOptions(name: string, policy: OperationalLogPolicy | null) {
  const server = await ServersService.get(name);
  if (!server || server.instanceName !== name) return null;
  const { host, port, database } = server;
  const destination = { host, port, database };
  if (!operationalLogDestinationAllowed(name, destination) ||
      (sharedInfotecConfigured(name) && !samePolicyDestination(sharedInfotecDestination, destination)) ||
      (policy && !samePolicyDestination(policy, destination))) return null;
  const operators = await getTenantDatabase().transaction(
    name, "admin.operational-log", ["operadores", archiveTable],
    tx => tx.execute<OperatorOption[]>(
      "SELECT CODIGO AS id,LOGIN AS login,NOME AS name FROM operadores WHERE ATIVO='SIM' AND NIVEL='ADMIN' AND LOGIN<>'' ORDER BY NOME,CODIGO",
    ), destination,
  );
  return {
    destination,
    operators: operators.filter(operator => operationalLogOperatorId(operator.id) &&
      typeof operator.login === "string" && operator.login.trim() && operator.login.length <= 255),
  };
}

type CrmOptions = Awaited<ReturnType<typeof readCrmOptions>>;

function view(command: AdminCommand, policy: OperationalLogPolicy | null, crm: CrmOptions) {
  const allowed = policy?.operators ?? [];
  const known = new Map(allowed.map(operator => [operator.id, operator.login]));
  const operators = crm?.operators ?? [];
  const options = operators
    .filter(operator => !known.has(operator.id) || known.get(operator.id) === operator.login)
    .map(operator => ({ value: operator.id, label: `${operator.name?.trim() || operator.login} · #${operator.id}` }));
  const field: AdminSetting = {
    key: settingKey,
    label: "Usuários autorizados no log operacional",
    category: "Histórico de alterações",
    description: "Supervisores ativos do tenant que podem arquivar, excluir e recuperar registros do log.",
    type: "multi-select", defaultValue: [], options, canReset: true, applyMode: "dynamic",
  };
  return snapshot(command, {
    [settingKey]: allowed.map(operator => operator.id),
    policy,
    destination: crm?.destination ?? null,
    eligible: operators.map(({ id, login }) => ({ id, login })).sort((first, second) => first.id - second.id),
  }, [field], {
    state: "applied",
    ...(crm ? {} : { message: "Usuários do CRM indisponíveis. É possível revogar os acessos já cadastrados." }),
  });
}

function changePolicy(command: AdminCommand, ids: number[], policy: OperationalLogPolicy | null, crm: CrmOptions) {
  const before = view(command, policy, crm);
  requireRevision(command.revision, before.revision);
  const existingUsers = new Map(policy?.operators.map(operator => [operator.id, operator]));
  const availableUsers = new Map(crm?.operators.map(operator => [operator.id, operator]));
  const operators = ids.map(id => {
    const existing = existingUsers.get(id);
    if (existing) return existing;
    const operator = availableUsers.get(id);
    if (!operator) throw new AdminProtocolError(400, "Selecione apenas supervisores ativos deste tenant.");
    return { id: operator.id, login: operator.login };
  });
  let updated = policy ? { ...policy, operators } : null;
  if (!updated && operators.length && crm) {
    updated = {
      ...crm.destination, operators,
      timeZone: operationalLogTimeZone(process.env["CRM_OPERATIONAL_LOG_TIME_ZONE"] || "America/Sao_Paulo"),
    };
  }
  return { before, updated };
}

function mutationResult(command: AdminCommand, before: ReturnType<typeof view>, saved: ReturnType<typeof view>): AdminMutationResult {
  return {
    operationId: command.operationId!, state: "COMMITTED", revision: saved.revision,
    changes: diff(command.changes!, before.values, saved.values, before.catalog), application: saved.application!,
  };
}

async function sharedSettings(command: AdminCommand, name: string) {
  if (!sharedInfotecEnabled()) throw new AdminProtocolError(503, "O log operacional compartilhado da Infotec está indisponível.");
  if (command.action === "getReceipt") {
    return withSharedInfotecPolicyStore(false, async store =>
      decodeAdminReceipt(store.readReceipt(command.environment, command.operationId!), command) ?? { found: false });
  }
  if (command.action === "getSettings") {
    const policy = await withSharedInfotecPolicyStore(false, async store => readSharedInfotecPolicy(store));
    return view(command, policy, await readCrmOptions(name, policy).catch(() => null));
  }
  if (command.action !== "saveSettings") throw new AdminProtocolError(400, "Ação inválida para o log operacional.");
  const ids = idsFromChange(command);
  try {
    return await withSharedInfotecPolicyStore(true, async store => {
      const existing = decodeAdminReceipt(store.readReceipt(command.environment, command.operationId!), command);
      if (existing) return existing;
      const policy = readSharedInfotecPolicy(store);
      const crm = await readCrmOptions(name, policy).catch(() => null);
      const { before, updated } = changePolicy(command, ids, policy, crm);
      if (updated) store.writePolicy(updated);
      const result = mutationResult(command, before, view(command, readSharedInfotecPolicy(store), crm));
      store.writeReceipt(command.environment, command.operationId!, encodeAdminReceipt(command, result));
      return result;
    });
  } catch (error) {
    if ((error as { code?: string })?.code === "TENANT_OPERATIONAL_LOG_BUSY")
      throw new AdminProtocolError(409, "Houve uma alteração simultânea. Recarregue a configuração.");
    throw error;
  }
}

export async function operationalLogSettings(command: AdminCommand): Promise<unknown> {
  const name = tenant(command);
  if (command.target && (command.target.scope !== "INSTANCE" || Object.keys(command.target).length !== 1))
    throw new AdminProtocolError(400, "O acesso ao log operacional é configurado por tenant.");
  if (sharedInfotecConfigured(name)) return sharedSettings(command, name);
  let db: ReturnType<typeof operationalLogPolicyClient>;
  try { db = operationalLogPolicyClient(); }
  catch { throw new AdminProtocolError(503, "Confira a configuração do banco de permissões do log operacional."); }
  if (!db) throw new AdminProtocolError(503, "O banco de permissões do log operacional ainda não foi configurado.");
  if (command.action === "getReceipt") return await readReceipt(prismaQuery(db), command) ?? { found: false };
  if (command.action === "getSettings") {
    const policy = await readOperationalLogPolicy(db, name);
    return view(command, policy, await readCrmOptions(name, policy).catch(() => null));
  }
  if (command.action !== "saveSettings") throw new AdminProtocolError(400, "Ação inválida para o log operacional.");
  const ids = idsFromChange(command);
  try {
    return await db.$transaction(async tx => {
      const execute = prismaQuery(tx);
      await requireTransactional(execute, ["operational_log_access_policy", "admin_operation_receipts"]);
      const existing = await readReceipt(execute, command, true);
      if (existing) return existing;
      const policy = await readOperationalLogPolicy(tx, name, "update");
      const crm = await readCrmOptions(name, policy).catch(() => null);
      const { before, updated } = changePolicy(command, ids, policy, crm);
      if (updated) {
        await tx.$executeRaw`INSERT INTO operational_log_access_policy (tenant,host,port,database_name,time_zone,allowed_operators)
          VALUES (${name},${updated.host},${updated.port},${updated.database},${updated.timeZone},${JSON.stringify(updated.operators)})
          ON DUPLICATE KEY UPDATE allowed_operators=VALUES(allowed_operators)`;
      }
      const result = mutationResult(command, before, view(command, updated, crm));
      await writeReceipt(execute, command, result);
      return result;
    }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable, maxWait: 2_000, timeout: 75_000 });
  } catch (error) {
    const failure = error as { code?: string; meta?: { code?: string } };
    if (failure.code === "P2034" || ["1205", "1213"].includes(failure.meta?.code ?? ""))
      throw new AdminProtocolError(409, "Houve uma alteração simultânea. Recarregue a configuração.");
    throw error;
  }
}
