import { createHmac, timingSafeEqual } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { Router, json, type ErrorRequestHandler, type Request, type Response } from "express";
import { getTenantDatabase } from "../services/tenant-database.service";
import {
	administrationActionTables,
	administrationActionsOperation,
	parseAdministrationAction,
	runAdministrationAction,
} from "../tenant-database/administration-actions";
import { TenantDatabaseError } from "../tenant-database/error";
import type { TenantDatabase } from "../tenant-database/tenant-database";
import { requireInternalTransport } from "../utils/internal-transport";

function readSigningKey() {
	const file = resolve(homedir(), ".local/state/inpulse-crm-odim/administration-actions.key");
	try {
		const info = lstatSync(file);
		if (!info.isFile() || (info.mode & 0o777) !== 0o600 || info.size !== 64 ||
			!process.getuid || info.uid !== process.getuid()) return null;
		const key = readFileSync(file, "ascii");
		return /^[a-f0-9]{64}$/.test(key) ? key : null;
	} catch {
		return null;
	}
}

const invalidJson: ErrorRequestHandler = (error, _req, res, next) => {
	if (error?.type !== "entity.parse.failed" && error?.type !== "entity.too.large") return next(error);
	res.status(error.type === "entity.too.large" ? 413 : 400)
		.json({ code: "TENANT_TRANSACTION_INVALID_REQUEST", outcome: "NOT_COMMITTED" });
};

export function createOdimAdministrationActionsRouter(
	database: () => Pick<TenantDatabase, "transaction"> = getTenantDatabase,
	signingKey: () => string | null = readSigningKey,
	now = Date.now,
) {
	const router = Router();
	const nonces = new Map<string, number>();
	const route = "/api/instances/odim/administration-actions";
	router.post(route, requireInternalTransport, json({ limit: "16kb" }), async (req: Request, res: Response) => {
		res.setHeader("Cache-Control", "no-store");
		const reject = (status: number, code: string, outcome = "NOT_COMMITTED") =>
			res.status(status).json({ code, outcome });
		const key = signingKey();
		if (!key) return reject(503, "TENANT_TRANSACTION_NOT_CONFIGURED");
		const timestamp = req.get("x-tenant-timestamp") ?? "";
		const nonce = req.get("x-tenant-nonce") ?? "";
		const signature = req.get("x-tenant-signature") ?? "";
		const current = now();
		if (req.originalUrl !== route || !req.is("application/json") ||
			!/^\d{13}$/.test(timestamp) || Math.abs(current - Number(timestamp)) > 60_000 ||
			!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(signature)) {
			return reject(401, "TENANT_TRANSACTION_UNAUTHORIZED");
		}
		const expected = createHmac("sha256", key)
			.update(`${timestamp}\n${nonce}\n${route}\n${JSON.stringify(req.body)}`)
			.digest();
		if (!timingSafeEqual(expected, Buffer.from(signature, "hex")))
			return reject(401, "TENANT_TRANSACTION_UNAUTHORIZED");
		for (const [used, until] of nonces) if (until < current) nonces.delete(used);
		if (nonces.has(nonce)) return reject(409, "TENANT_TRANSACTION_REPLAY", "UNKNOWN");
		if (nonces.size >= 10_000) return reject(429, "TENANT_TRANSACTION_BUSY");
		nonces.set(nonce, Number(timestamp) + 60_000);
		try {
			const command = parseAdministrationAction(req.body);
			const data = await database().transaction(
				"odim",
				administrationActionsOperation,
				administrationActionTables(command, "odim"),
				(tx) => runAdministrationAction(tx, command),
			);
			return res.json({ data });
		} catch (error) {
			if (!(error instanceof TenantDatabaseError)) return reject(503, "TENANT_TRANSACTION_RESPONSE_LOST", "UNKNOWN");
			const status = error.code.endsWith("_FORBIDDEN") ? 403 :
				error.code === "TENANT_TRANSACTION_INVALID_REQUEST" ? 400 :
				error.code.startsWith("TENANT_ADMINISTRATION_") && !error.code.endsWith("_WRITE_FAILED") ? 409 : 503;
			return reject(status, error.code, error.outcome);
		}
	}, invalidJson);
	return router;
}
