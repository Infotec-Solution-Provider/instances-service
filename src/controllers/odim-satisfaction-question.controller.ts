import { createHmac, timingSafeEqual } from "node:crypto";
import { Router, json } from "express";
import { readOdimCatalogKey } from "../catalog-ordering/odim-key";
import { getTenantDatabase } from "../services/tenant-database.service";
import { TenantDatabaseError } from "../tenant-database/error";
import { OdimSatisfactionQuestions } from "../tenant-database/satisfaction-question";
import { requireInternalTransport } from "../utils/internal-transport";

const path = "/api/instances/odim/satisfaction-questions";
const signatureWindowMs = 60_000;
const statusByCode: Record<string, number> = {
	TENANT_SATISFACTION_INVALID: 400,
	TENANT_SATISFACTION_FORBIDDEN: 403,
	TENANT_SATISFACTION_DUPLICATE: 409,
	TENANT_SATISFACTION_LIMIT: 409,
	TENANT_TRANSACTION_AFFECTED_ROWS: 409,
};

export function createOdimSatisfactionQuestionRouter(
	service: Pick<OdimSatisfactionQuestions, "create"> = new OdimSatisfactionQuestions(getTenantDatabase()),
	readKey = readOdimCatalogKey,
	now = Date.now,
) {
	const router = Router();
	const nonces = new Map<string, number>();
	router.post(path, requireInternalTransport, json({ limit: "16kb" }), async (req, res) => {
		res.setHeader("Cache-Control", "no-store");
		const reject = (status: number, code: string, outcome = "NOT_COMMITTED") =>
			res.status(status).json({ code, outcome });
		const key = readKey();
		if (!key) return reject(503, "TENANT_SATISFACTION_NOT_CONFIGURED");
		const timestamp = req.get("x-tenant-timestamp") ?? "";
		const nonce = req.get("x-tenant-nonce") ?? "";
		const signature = req.get("x-tenant-signature") ?? "";
		const current = now();
		if (req.originalUrl !== path ||
			!/^\d{13}$/.test(timestamp) || Math.abs(current - Number(timestamp)) > signatureWindowMs ||
			!/^[a-f0-9-]{36}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(signature)) {
			return reject(401, "TENANT_SATISFACTION_UNAUTHORIZED");
		}
		const expected = createHmac("sha256", key)
			.update(`${timestamp}\n${nonce}\n${path}\n${JSON.stringify(req.body)}`).digest();
		if (!timingSafeEqual(expected, Buffer.from(signature, "hex")))
			return reject(401, "TENANT_SATISFACTION_UNAUTHORIZED");
		for (const [used, until] of nonces) if (until < current) nonces.delete(used);
		if (nonces.has(nonce)) return reject(409, "TENANT_SATISFACTION_REPLAY", "UNKNOWN");
		if (nonces.size >= 10_000) return reject(429, "TENANT_SATISFACTION_BUSY");
		nonces.set(nonce, Number(timestamp) + signatureWindowMs);
		try {
			return res.json({ data: await service.create(req.body) });
		} catch (error) {
			const safe = error instanceof TenantDatabaseError
				? error : new TenantDatabaseError("TENANT_SATISFACTION_FAILED", "UNKNOWN");
			return reject(statusByCode[safe.code] ?? 503, safe.code, safe.outcome);
		}
	});
	return router;
}
