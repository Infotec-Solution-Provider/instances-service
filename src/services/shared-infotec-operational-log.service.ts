import { closeSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, normalize } from "node:path";
import { setTimeout } from "node:timers/promises";
import { TenantDatabaseError } from "../tenant-database/error";
import type { AllowedOperator } from "./operational-log-policy.service";

export const sharedInfotecDestination = { host: "127.0.0.1", port: 3306, database: "crm-sgr-infotec-prod" };
const stateFile = "policy.sqlite";
const defaultDirectory = () => join(homedir(), ".config", "inpulse-g27");
const notConfigured = () => new TenantDatabaseError("TENANT_OPERATIONAL_LOG_NOT_CONFIGURED");

interface Statement {
	get(...values: Array<string | number>): unknown;
	run(...values: Array<string | number>): unknown;
}
interface Database {
	exec(sql: string): void;
	prepare(sql: string): Statement;
	close(): void;
}
type SharedPolicyRow = { generation: number; timeZone: string; operators: string };
type StoredReceipt = { request_hash: string; result_json: string };
type SharedPolicyWrite = { timeZone: string; operators: AllowedOperator[] };

export function sharedInfotecConfigured(tenant: string, env = process.env) {
	return tenant === "infotec" &&
		(!!env["CRM_OPERATIONAL_LOG_SHARED_INFOTEC_DIRECTORY"] || hasDefaultDirectory());
}

export function sharedInfotecEnabled(env = process.env) {
	if (env["ADMIN_ENVIRONMENT"] === "production") return true;
	if (env["ADMIN_ENVIRONMENT"] !== "homolog") return false;
	const flag = env["CRM_OPERATIONAL_LOG_ALLOW_SHARED_INFOTEC_HOMOLOG"];
	return flag === "true" || (flag === undefined && !env["CRM_OPERATIONAL_LOG_SHARED_INFOTEC_DIRECTORY"] && hasDefaultDirectory());
}

function securePath(path: string, directory = false) {
	const stat = lstatSync(path);
	const uid = process.getuid?.();
	if ((directory ? !stat.isDirectory() : !stat.isFile()) ||
		(uid !== undefined && (stat.uid !== uid || (stat.mode & 0o777) !== (directory ? 0o700 : 0o600)))) {
		throw notConfigured();
	}
}

function hasDefaultDirectory() {
	try { securePath(defaultDirectory(), true); return true; }
	catch { return false; }
}

function sharedDirectory() {
	const raw = process.env["CRM_OPERATIONAL_LOG_SHARED_INFOTEC_DIRECTORY"] || defaultDirectory();
	if (!isAbsolute(raw) || !sharedInfotecEnabled()) throw notConfigured();
	const directory = normalize(raw);
	securePath(directory, true);
	if (realpathSync(directory) !== directory) throw notConfigured();
	return directory;
}

export function sharedInfotecKey(kind: "archive" | "transport"): string | null {
	try {
		const path = join(sharedDirectory(), kind + ".key");
		securePath(path);
		const encoded = readFileSync(path, "utf8").trim();
		if (!/^[A-Za-z0-9_-]{43}$/.test(encoded)) return null;
		return Buffer.from(encoded, "base64url").toString("base64url") === encoded ? encoded : null;
	} catch { return null; }
}

export function sharedInfotecStateExists() {
	const directory = process.env["CRM_OPERATIONAL_LOG_SHARED_INFOTEC_DIRECTORY"] || defaultDirectory();
	try { securePath(directory, true); }
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
	try {
		const path = join(sharedDirectory(), stateFile);
		securePath(path);
		if (lstatSync(path).size === 0) return false;
		const db = openState(true);
		try { return !!db.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name='policy'").get(); }
		finally { db.close(); }
	}
	catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw error;
	}
}

function openState(readOnly: boolean, initialize = false): Database {
	const path = join(sharedDirectory(), stateFile);
	if (initialize) {
		try { closeSync(openSync(path, "wx", 0o600)); }
		catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
	}
	securePath(path);
	const { DatabaseSync } = require("node:sqlite") as { DatabaseSync: new (path: string, options: { readOnly: boolean }) => Database };
	return new DatabaseSync(path, { readOnly });
}

export class SharedInfotecPolicyStore {
	constructor(private db: Database) {}

	readPolicy(): SharedPolicyRow | undefined {
		return this.db.prepare("SELECT generation, time_zone AS timeZone, operators FROM policy WHERE id=1").get() as SharedPolicyRow | undefined;
	}

	writePolicy(policy: SharedPolicyWrite) {
		const operators = JSON.stringify(policy.operators);
		this.db.prepare("INSERT INTO policy (id,generation,time_zone,operators,initial_operators,initialized_at) VALUES (1,1,?,?,?,datetime('now')) " +
			"ON CONFLICT(id) DO UPDATE SET generation=generation+1,operators=excluded.operators")
			.run(policy.timeZone, operators, operators);
	}

	readReceipt(environment: string, operationId: string) {
		return this.db.prepare("SELECT request_hash,result_json FROM administrative_receipts WHERE environment=? AND operation_id=?")
			.get(environment, operationId) as StoredReceipt | undefined;
	}

	writeReceipt(environment: string, operationId: string, receipt: StoredReceipt) {
		this.db.prepare("INSERT INTO administrative_receipts (environment,operation_id,request_hash,result_json,created_at) VALUES (?,?,?,?,datetime('now'))")
			.run(environment, operationId, receipt.request_hash, receipt.result_json);
	}
}

function busy(error: unknown) {
	const code = (error as { errcode?: number } | null)?.errcode;
	return code === 5 || code === 6;
}

export async function withSharedInfotecPolicyStore<T>(
	write: boolean,
	work: (store: SharedInfotecPolicyStore) => Promise<T>,
	initialize = false,
) {
	const db = openState(!write, initialize);
	try {
		if (initialize) db.exec("PRAGMA journal_mode=WAL");
		if (!write) return await work(new SharedInfotecPolicyStore(db));
		const until = Date.now() + 8_000;
		for (;;) {
			try { db.exec("BEGIN IMMEDIATE"); break; }
			catch (error) {
				if (!busy(error)) throw error;
				if (Date.now() >= until) throw new TenantDatabaseError("TENANT_OPERATIONAL_LOG_BUSY");
				await setTimeout(50);
			}
		}
		if (initialize) db.exec(`CREATE TABLE IF NOT EXISTS policy (
			id INTEGER PRIMARY KEY CHECK(id=1), generation INTEGER NOT NULL,
			time_zone TEXT NOT NULL, operators TEXT NOT NULL,
			initial_operators TEXT NOT NULL, initialized_at TEXT NOT NULL
		); CREATE TABLE IF NOT EXISTS administrative_receipts (
			environment TEXT NOT NULL, operation_id TEXT NOT NULL, request_hash TEXT NOT NULL,
			result_json TEXT NOT NULL, created_at TEXT NOT NULL,
			PRIMARY KEY(environment,operation_id)
		)`);
		const result = await work(new SharedInfotecPolicyStore(db));
		db.exec("COMMIT");
		return result;
	} finally {
		// Closing an open transaction rolls it back, including after a failed callback or COMMIT.
		db.close();
	}
}
