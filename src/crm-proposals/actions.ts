import { createHash } from "node:crypto";
import type { TenantDatabase } from "../tenant-database/tenant-database";
import { TenantDatabaseError } from "../tenant-database/error";
import type { TenantTransaction } from "../tenant-database/transaction";

const tenant = "odim";
const tables = ["propostas", "propostas_compras", "crm_proposal_events", "campanhas_clientes", "operadores"];
const unsignedId = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
const sha256 = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const fail = (code: string): never => { throw new TenantDatabaseError(`TENANT_PROPOSAL_${code}`); };

export type ProposalActionResult = { applied: true; unchanged?: true };

function parse(input: unknown) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return fail("INVALID");
  const { actorId, proposalId, operationId, version, action, value, reason, ...rest } =
    input as Record<string, unknown>;
  if (Object.keys(rest).length || !unsignedId(actorId) || !unsignedId(proposalId) ||
      typeof operationId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(operationId) ||
      typeof version !== "string" || !/^[0-9a-f]{64}$/.test(version) ||
      (action !== "UPDATE" && action !== "CANCEL" && action !== "DELETE") ||
      typeof reason !== "string" || !reason.trim() || reason.length > 250 ||
      /[\u0000-\u001f\ud800-\udfff]/i.test(reason)) return fail("INVALID");
  if (action === "UPDATE"
    ? typeof value !== "string" || !/^(?:0|[1-9]\d{0,9})\.\d{2}$/.test(value) || value === "0.00"
    : value !== null) return fail("INVALID");
  return { actorId, proposalId, operationId, version, action, value: value as string | null, reason: reason.trim() };
}

async function requireReviewedSchema(tx: TenantTransaction, deleting: boolean) {
  const triggers = await tx.execute<unknown[]>(
    "SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND LOWER(EVENT_OBJECT_TABLE) IN ('propostas','crm_proposal_events') LIMIT 1",
  );
  if (triggers.length) fail("UNREVIEWED_REFERENCES");
  if (!deleting) return;
  const foreignKeys = await tx.execute<unknown[]>(
    "SELECT TABLE_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE REFERENCED_TABLE_SCHEMA=DATABASE() AND LOWER(REFERENCED_TABLE_NAME)='propostas' AND LOWER(TABLE_NAME)<>'propostas_compras' LIMIT 1",
  );
  const implicitReferences = await tx.execute<unknown[]>(
    "SELECT TABLE_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND LOWER(TABLE_NAME) NOT IN ('propostas_compras','crm_proposal_events') AND LOWER(COLUMN_NAME) IN ('proposta','proposta_id','id_proposta','cod_proposta','proposal_id') AND DATA_TYPE IN ('smallint','mediumint','int','bigint') LIMIT 1",
  );
  if (foreignKeys.length || implicitReferences.length) fail("UNREVIEWED_REFERENCES");
}

export async function executeProposalAction(
  db: Pick<TenantDatabase, "transaction">, input: unknown,
): Promise<ProposalActionResult> {
  const command = parse(input);
  const { actorId, proposalId, operationId, version, action, value, reason } = command;
  const hash = sha256([tenant, actorId, proposalId, version, action, value, reason]);
  return db.transaction(tenant, "crm.proposal.change", tables, async tx => {
    const actors = await tx.execute<unknown[]>(
      "SELECT CODIGO FROM operadores WHERE CODIGO=? AND BINARY ATIVO='SIM' AND BINARY NIVEL='ADMIN' LOCK IN SHARE MODE", [actorId],
    );
    if (actors.length !== 1) return fail("FORBIDDEN");

    const [scope] = await tx.execute<{ scheduleId: number | null }[]>(
      "SELECT LIGACAO AS scheduleId FROM propostas WHERE CODIGO=?", [proposalId],
    );
    const schedule = scope?.scheduleId == null ? undefined : (await tx.execute<{ customerId: number; campaignId: number | null }[]>(
      "SELECT CLIENTE AS customerId,CAMPANHA AS campaignId FROM campanhas_clientes WHERE CODIGO=? FOR UPDATE", [scope.scheduleId],
    ))[0];
    const [proposal] = await tx.execute<{ scheduleId: number; oldValue: string | null; status: string | null }[]>(
      "SELECT LIGACAO AS scheduleId,CAST(VALOR AS CHAR) AS oldValue,SITUACAO AS status FROM propostas WHERE CODIGO=? FOR UPDATE", [proposalId],
    );
    // The ODIM ledger has a composite primary key whose leading column is operation_id.
    // Lock its full range to prevent reusing the UUID for a different proposal concurrently.
    const receipts = await tx.execute<{ proposalId: number; hash: string; actorId: number }[]>(
      "SELECT proposal_id AS proposalId,request_hash AS hash,actor_id AS actorId FROM crm_proposal_events FORCE INDEX (PRIMARY) WHERE operation_id=? FOR UPDATE",
      [operationId],
    );
    if (receipts.length) {
      if (receipts.length !== 1 || receipts[0]?.proposalId !== proposalId ||
          receipts[0].actorId !== actorId || receipts[0].hash !== hash) return fail("OPERATION_REUSED");
      return { applied: true };
    }
    if (!proposal || !schedule || proposal.scheduleId !== scope?.scheduleId ||
        proposal.status !== "ATIVA" || !unsignedId(schedule.customerId)) return fail("CHANGED");

    const purchases = await tx.execute<unknown[]>(
      "SELECT compra FROM propostas_compras FORCE INDEX (PRIMARY) WHERE proposta=? LIMIT 1 FOR UPDATE", [proposalId],
    );
    const events = await tx.execute<unknown[]>(
      "SELECT operation_id FROM crm_proposal_events FORCE INDEX (proposal_history) WHERE proposal_id=? FOR UPDATE", [proposalId],
    );
    if (purchases.length || sha256([
      tenant, proposalId, proposal.scheduleId, proposal.oldValue, proposal.status, 0, events.length,
    ]) !== version) return fail("CHANGED");
    if (action === "UPDATE" && proposal.oldValue !== null && Number(value) === Number(proposal.oldValue))
      return { applied: true, unchanged: true };

    await requireReviewedSchema(tx, action === "DELETE");
    const mutation = await tx.execute<{ affectedRows: number }>(
      action === "UPDATE" ? "UPDATE propostas SET VALOR=? WHERE CODIGO=?" :
        action === "CANCEL" ? "UPDATE propostas SET SITUACAO='CANCELADA' WHERE CODIGO=?" :
          "DELETE FROM propostas WHERE CODIGO=?",
      action === "UPDATE" ? [value, proposalId] : [proposalId],
    );
    if (mutation.affectedRows !== 1) return fail("CHANGED");
    const receipt = await tx.execute<{ affectedRows: number }>(
      "INSERT INTO crm_proposal_events (operation_id,request_hash,proposal_id,schedule_id,actor_id,action,old_value,new_value,old_status,new_status,reason,customer_id,campaign_id,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,CONVERT(UNHEX(?) USING utf8),?,?,UTC_TIMESTAMP())",
      [operationId, hash, proposalId, proposal.scheduleId, actorId, action, proposal.oldValue,
        action === "CANCEL" ? proposal.oldValue : value, proposal.status,
        action === "DELETE" ? null : action === "CANCEL" ? "CANCELADA" : "ATIVA",
        Buffer.from(reason, "utf8").toString("hex"), schedule.customerId, schedule.campaignId],
    );
    if (receipt.affectedRows !== 1) return fail("CHANGED");
    return { applied: true };
  });
}
