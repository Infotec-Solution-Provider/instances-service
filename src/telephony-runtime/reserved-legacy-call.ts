import { createHash } from "node:crypto";
import type { TenantTransaction } from "../tenant-database/transaction";
import { fail, integer, text, uuid } from "./contract";
import {
  lockQueueActor, lockQueueReservation, lockQueueSchedule, lockReservedSchedule, queueStorage,
  reservationRuntimeEnabled, reservedScheduleMatches,
} from "./queue-reservation-store";

type LegacyAction = "legacyStart" | "legacyStatus" | "legacyEnd";
type Row = Record<string, unknown>;

// Reserve and the automatic call use the same user operation ID. Keep the call receipt in its own namespace.
function startReceipt(callId: string) {
  const hex = createHash("sha256").update("telephony.legacyStart\n" + callId).digest("hex").slice(0, 32);
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

export async function executeReservedLegacyCall(tx: TenantTransaction, actor: number, action: LegacyAction, input: Row) {
  const reserveId = uuid(input["reservationId"]), scheduleId = integer(input["scheduleId"])!;
  const { reservations, operations } = queueStorage(tx.tenant);
  await lockQueueActor(tx, actor);
  if (action !== "legacyStatus" && await reservationRuntimeEnabled(tx)) return fail("INVALID_STATE");
  const claim = await lockQueueReservation(tx, actor, scheduleId, reserveId);
  if (!claim) return fail("RESERVATION_CHANGED");
  const callId = action === "legacyStatus" ? claim.call_id : uuid(input["callId"]);
  let created = false;
  if (action === "legacyStart") {
    const schedule = await lockReservedSchedule(tx, claim);
    const number = text(input["number"], 12), dialedNumber = text(input["dialedNumber"], 32);
    if (!/^\d{10,12}$/.test(number) || !/^\+?[0-9*#]{1,32}$/.test(dialedNumber) ||
        ![1, 2, 3].some(slot => String(schedule["FONE" + slot] ?? "").replace(/\D/g, "") === number)) return fail("INVALID_REQUEST");
    if (input["requireAvailable"] === true && callId !== reserveId) return fail("SCHEDULE_UNAVAILABLE");
    const key = startReceipt(callId!);
    const hash = createHash("sha256").update(JSON.stringify([actor, scheduleId, reserveId, number, dialedNumber])).digest("hex");
    const [saved] = await tx.execute<Row[]>(`SELECT actor_id,request_hash FROM ${operations} WHERE operation_id=? FOR UPDATE`, [key]);
    if (saved) {
      if (Number(saved["actor_id"]) !== actor || saved["request_hash"] !== hash || claim.call_id !== callId) return fail("OPERATION_REUSED");
    } else {
      if (claim.call_id && !["failed", "ended"].includes(String(claim.legacy_state))) return fail("CALL_ACTIVE");
      await tx.execute("UPDATE campanhas_clientes SET DATA_HORA_LIG=@inpulse_crm_transfer_at,DATA_HORA_FIM=NULL,TELEFONE_LIGADO=? WHERE CODIGO=?", [number, scheduleId]);
      await tx.execute(`UPDATE ${reservations} SET call_id=?,legacy_state='dialing',legacy_error=NULL WHERE reservation_id=?`, [callId, reserveId]);
      await tx.execute(`INSERT INTO ${operations} (operation_id,actor_id,request_hash,result_json,created_at) VALUES (?,?,?,'{}',UTC_TIMESTAMP())`, [key, actor, hash]);
      created = true;
    }
  } else if (action === "legacyEnd") {
    if (claim.call_id !== callId) return fail("RESERVATION_CHANGED");
    const state = input["state"];
    if (state !== "failed" && state !== "ended" && state !== "answered") return fail("INVALID_REQUEST");
    if (claim.legacy_state !== "ended" && claim.legacy_state !== "failed") {
      const reason = text(input["errorReason"], 255, true);
      if (state !== "answered") {
        const schedule = await lockQueueSchedule(tx, scheduleId);
        if (reservedScheduleMatches(claim, schedule ?? undefined))
          await tx.execute("UPDATE campanhas_clientes SET DATA_HORA_FIM=GREATEST(DATA_HORA_LIG,@inpulse_crm_transfer_at) WHERE CODIGO=?", [scheduleId]);
      }
      await tx.execute(`UPDATE ${reservations} SET legacy_state=?,legacy_error=? WHERE reservation_id=?`, [state, reason || null, reserveId]);
    }
  }
  const [status] = await tx.execute<Row[]>(`SELECT r.call_id AS callId,r.schedule_id AS scheduleId,COALESCE(r.legacy_state,'idle') AS state,
    IF(r.call_id IS NULL,NULL,DATE_FORMAT(TIMESTAMPADD(SECOND,TIMESTAMPDIFF(SECOND,@inpulse_crm_transfer_at,@inpulse_crm_utc_at),cc.DATA_HORA_LIG),'%Y-%m-%dT%H:%i:%sZ')) AS startedAt,
    IF(r.legacy_state IN ('ended','failed'),DATE_FORMAT(TIMESTAMPADD(SECOND,TIMESTAMPDIFF(SECOND,@inpulse_crm_transfer_at,@inpulse_crm_utc_at),cc.DATA_HORA_FIM),'%Y-%m-%dT%H:%i:%sZ'),NULL) AS endedAt,
    cc.TELEFONE_LIGADO AS dialedPhone,r.legacy_error AS errorReason FROM ${reservations} r LEFT JOIN campanhas_clientes cc ON cc.CODIGO=r.schedule_id WHERE r.reservation_id=? AND r.operator_id=?`, [reserveId, actor]);
  if (!status) return fail("RESERVATION_CHANGED");
  return action === "legacyStart" ? { ...status, created, dialedNumber: input["dialedNumber"] } : status;
}
