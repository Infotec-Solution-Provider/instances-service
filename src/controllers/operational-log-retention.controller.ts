import { createHmac, timingSafeEqual } from "node:crypto";
import { Router } from "express";
import { operationalLogArchiveKey, withOperationalLogPolicy } from "../services/operational-log-policy.service";
import { sharedInfotecConfigured, sharedInfotecKey } from "../services/shared-infotec-operational-log.service";
import { getTenantDatabase } from "../services/tenant-database.service";
import { TenantDatabaseError } from "../tenant-database/error";
import type { TenantDatabase } from "../tenant-database/tenant-database";
import { archiveTable, operationalLogOperation, operationalLogTables, parseOperationalLogCommand, runOperationalLogCommand } from "../tenant-database/operational-log-retention";

export const operationalLogRetentionPath = "/api/instances/infotec/operational-log-retention";

export function dispatchOperationalLogRetention(
	database: () => Pick<TenantDatabase, "transaction">, tenant: string, body: unknown, current: number,
) {
	const command = parseOperationalLogCommand(body);
	const write = command.action === "confirm" || command.action === "restore";
	const access = command.action === "access";
	const history = command.action === "history";
	const archiveKey = operationalLogArchiveKey(tenant);
	return withOperationalLogPolicy(tenant, command.actorId, write, (destination, grant) => {
		if (!destination || (!access && !history && (!grant || !archiveKey))) {
			if (access) return Promise.resolve({ available: false, canArchive: false, canRestore: false, oldestProtected: null });
			throw new TenantDatabaseError("TENANT_OPERATIONAL_LOG_FORBIDDEN");
		}
		const tables = access ? operationalLogTables.slice(0, 1)
			: history ? ["operadores", "_logmovimento", archiveTable] : operationalLogTables;
		return database().transaction(tenant, operationalLogOperation, tables,
			tx => runOperationalLogCommand(tx, command, grant, archiveKey, new Date(current)), destination);
	});
}

export function operationalLogErrorStatus(code: string) {
	if (!code.startsWith("TENANT_OPERATIONAL_LOG_")) return 503;
	const suffix = code.slice("TENANT_OPERATIONAL_LOG_".length);
	return ({ INVALID: 400, FORBIDDEN: 403, NOT_FOUND: 404, EXPIRED: 410,
		SCHEMA: 503, NOT_CONFIGURED: 503, BUSY: 429 } as Record<string, number>)[suffix] ?? 409;
}

export function createOperationalLogRetentionRouter(
	dispatch = dispatchOperationalLogRetention, now = Date.now,
) {
	const router = Router();
	const nonces = new Map<string, number>();
	const windowMs = 60_000;
	router.post(operationalLogRetentionPath, async (req, res) => {
		res.set("Cache-Control", "no-store");
		const reject = (status: number, code: string, outcome = "NOT_COMMITTED") => res.status(status).json({ code, outcome });
		const concealed = () => reject(404, "TENANT_OPERATIONAL_LOG_FORBIDDEN");
		if (!["127.0.0.1", "::ffff:127.0.0.1", "::1"].includes(req.socket.remoteAddress ?? "") ||
			["forwarded", "x-forwarded-for", "x-forwarded-host", "x-forwarded-proto", "x-real-ip", "via"]
				.some(header => req.headers[header] !== undefined)) return concealed();
		const timestamp = req.get("x-tenant-timestamp") ?? "";
		const nonce = req.get("x-tenant-nonce") ?? "";
		const signature = req.get("x-tenant-signature") ?? "";
		const current = now();
		if (!/^\d{13}$/.test(timestamp) || Math.abs(current - Number(timestamp)) > windowMs ||
			!/^[a-f0-9-]{36}$/i.test(nonce) || !/^[a-f0-9]{64}$/i.test(signature))
			return concealed();
		const key = sharedInfotecConfigured("infotec") && sharedInfotecKey("transport");
		if (!key) return concealed();
		const body = JSON.stringify(req.body);
		if (!body || Buffer.byteLength(body) > 131072) return concealed();
		const expected = createHmac("sha256", key).update(`${timestamp}\n${nonce}\n${req.path}\n${body}`).digest();
		if (!timingSafeEqual(expected, Buffer.from(signature, "hex")))
			return concealed();
		for (const [used, until] of nonces) if (until < current) nonces.delete(used);
		if (nonces.has(nonce)) return reject(409, "TENANT_TRANSACTION_REPLAY", "UNKNOWN");
		if (nonces.size >= 10_000) return reject(429, "TENANT_TRANSACTION_BUSY");
		nonces.set(nonce, Number(timestamp) + windowMs);
		try {
			return res.json({ data: await dispatch(getTenantDatabase, "infotec", req.body, current) });
		} catch (error) {
			const safe = error instanceof TenantDatabaseError ? error :
				new TenantDatabaseError("TENANT_TRANSACTION_FAILED", "UNKNOWN");
			return reject(operationalLogErrorStatus(safe.code), safe.code, safe.outcome);
		}
	});
	return router;
}
