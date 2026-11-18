import { createHmac, timingSafeEqual } from "node:crypto";
import { Router } from "express";
import { getTenantDatabase } from "../services/tenant-database.service";
import { TenantDatabaseError } from "../tenant-database/error";
import { assignExtension, parseExtensionAssignment } from "../telephony-runtime/extension-assignment";
import { extensionAssignmentKey } from "../telephony-runtime/extension-assignment-key";

const conflicts = new Set(["TENANT_EXTENSION_ASSIGNMENT_CHANGED", "TENANT_EXTENSION_SHIFT_UNAVAILABLE", "TENANT_EXTENSION_PENDING_AGENDA"]);

export function createExtensionAssignmentRouter(database = getTenantDatabase, signingKey = extensionAssignmentKey) {
  const router = Router();
  const nonces = new Map<string, number>();
  router.post("/api/instances/:instance/extension-assignment", async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    const reply = (status: number, code: string, outcome = "NOT_COMMITTED") => res.status(status).json({ code, outcome });
    const key = signingKey();
    if (!key || Buffer.byteLength(key) < 32) return reply(503, "TENANT_EXTENSION_NOT_CONFIGURED");
    const timestamp = req.get("x-tenant-timestamp") || "";
    const nonce = req.get("x-tenant-nonce") || "";
    const signature = req.get("x-tenant-signature") || "";
    const tenant = req.params["instance"] ?? "";
    const now = Date.now();
    if (!/^\d{13}$/.test(timestamp) || Math.abs(now - Number(timestamp)) > 60000 ||
        !/^[a-f0-9-]{36}$/i.test(nonce) || !/^[a-f0-9]{64}$/i.test(signature) ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,190}$/.test(tenant) || Object.keys(req.query).length)
      return reply(401, "TENANT_EXTENSION_UNAUTHORIZED");
    const body = JSON.stringify(req.body);
    if (!body || Buffer.byteLength(body) > 65536) return reply(413, "TENANT_EXTENSION_TOO_LARGE");
    const expected = createHmac("sha256", key).update(`${timestamp}\n${nonce}\n${req.path}\n${body}`).digest();
    if (!timingSafeEqual(expected, Buffer.from(signature, "hex"))) return reply(401, "TENANT_EXTENSION_UNAUTHORIZED");
    for (const [seen, expires] of nonces) if (expires < now) nonces.delete(seen);
    if (nonces.has(nonce)) return reply(409, "TENANT_EXTENSION_REPLAY", "UNKNOWN");
    if (nonces.size >= 10000) return reply(429, "TENANT_EXTENSION_BUSY");
    nonces.set(nonce, Number(timestamp) + 60000);
    try {
      const command = parseExtensionAssignment(req.body);
      return res.json({ data: await assignExtension(database(), tenant, command) });
    } catch (error) {
      const safe = error instanceof TenantDatabaseError ? error : new TenantDatabaseError("TENANT_EXTENSION_UNAVAILABLE", "UNKNOWN");
      return reply(safe.code === "TENANT_TRANSACTION_INVALID_REQUEST" ? 400 : conflicts.has(safe.code) ? 409 : 503, safe.code, safe.outcome);
    }
  });
  return router;
}
