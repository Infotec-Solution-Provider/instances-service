import { createHmac, timingSafeEqual } from "node:crypto";
import { json, Router } from "express";
import { readScheduleActionsKey } from "../crm-schedule/key";
import { executeScheduleAction } from "../crm-schedule/actions";
import { getTenantDatabase } from "../services/tenant-database.service";
import { TenantDatabaseError } from "../tenant-database/error";
import { requireInternalTransport } from "../utils/internal-transport";

export const scheduleActionsPath = "/api/instances/odim/schedule-actions";

export function createOdimScheduleActionsRouter(
  execute = (body: unknown) => executeScheduleAction(getTenantDatabase(), body),
  readKey = readScheduleActionsKey,
) {
  const router = Router();
  const nonces = new Map<string, number>();
  router.post(scheduleActionsPath, requireInternalTransport, json({ limit: "4kb" }), async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const reject = (status: number, code: string, outcome = "NOT_COMMITTED") =>
      res.status(status).json({ code, outcome });
    const key = readKey();
    if (!key) return reject(503, "TENANT_SCHEDULE_NOT_CONFIGURED");
    const timestamp = req.get("x-tenant-timestamp") ?? "";
    const nonce = req.get("x-tenant-nonce") ?? "";
    const signature = req.get("x-tenant-signature") ?? "";
    const now = Date.now();
    if (!/^\d{13}$/.test(timestamp) || Math.abs(now - Number(timestamp)) > 60000 ||
        !/^[a-f0-9-]{36}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(signature)) {
      return reject(401, "TENANT_SCHEDULE_UNAUTHORIZED");
    }
    const expected = createHmac("sha256", key)
      .update(`${timestamp}\n${nonce}\n${scheduleActionsPath}\n${JSON.stringify(req.body)}`)
      .digest();
    if (!timingSafeEqual(expected, Buffer.from(signature, "hex")))
      return reject(401, "TENANT_SCHEDULE_UNAUTHORIZED");

    for (const [id, expires] of nonces) if (expires < now) nonces.delete(id);
    if (nonces.has(nonce)) return reject(409, "TENANT_SCHEDULE_REPLAY", "UNKNOWN");
    if (nonces.size >= 10000) return reject(429, "TENANT_SCHEDULE_BUSY");
    nonces.set(nonce, Number(timestamp) + 60000);
    try {
      return res.json({ data: await execute(req.body) });
    } catch (error) {
      if (!(error instanceof TenantDatabaseError)) return reject(503, "TENANT_SCHEDULE_FAILED", "UNKNOWN");
      const statuses: Record<string, number> = {
        TENANT_SCHEDULE_INVALID: 400,
        TENANT_SCHEDULE_FORBIDDEN: 403,
        TENANT_SCHEDULE_CHANGED: 409,
        TENANT_SCHEDULE_OPERATION_REUSED: 409,
        TENANT_SCHEDULE_PENDING: 409,
        TENANT_SCHEDULE_INACTIVE: 409,
        TENANT_SCHEDULE_OPERATOR: 409,
        TENANT_SCHEDULE_CAMPAIGN: 409,
        TENANT_SCHEDULE_UNSAFE_TO_EDIT: 409,
        TENANT_SCHEDULE_HOLIDAY_BLOCKED: 409,
        TENANT_SCHEDULE_UNREVIEWED_TRIGGERS: 409,
      };
      return reject(statuses[error.code] ?? 503, error.code, error.outcome);
    }
  });
  return router;
}
