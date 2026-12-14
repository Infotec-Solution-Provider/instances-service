import { Prisma, PrismaClient } from "@prisma/client";
import type { TenantDestination } from "../tenant-database/contracts";
import { TenantDatabaseError } from "../tenant-database/error";
import type { OperationalLogGrant } from "../tenant-database/operational-log-retention";
import {
	sharedInfotecConfigured, sharedInfotecDestination, sharedInfotecEnabled,
	sharedInfotecKey, withSharedInfotecPolicyStore, type SharedInfotecPolicyStore,
} from "./shared-infotec-operational-log.service";

export type PolicyDestination = Pick<TenantDestination, "host" | "port" | "database">;
export type AllowedOperator = { id: number; login: string };
export type OperationalLogPolicy = PolicyDestination & { timeZone: string; operators: AllowedOperator[] };

type PolicyRow = PolicyDestination & { timeZone: string; operators: unknown };
const notConfigured = () => new TenantDatabaseError("TENANT_OPERATIONAL_LOG_NOT_CONFIGURED");
let policyClient: PrismaClient | undefined;

export function operationalLogPolicyClient() {
	const value = process.env["CRM_OPERATIONAL_LOG_POLICY_DATABASE_URL"];
	if (!value) return null;
	const environment = process.env["ADMIN_ENVIRONMENT"];
	if (environment !== "homolog" && environment !== "production") throw notConfigured();
	try {
		const url = new URL(value);
		if (url.protocol !== "mysql:" || !url.username || !url.password ||
			!["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
			url.pathname !== `/access-policy-${environment}` || url.searchParams.has("socket")) {
			throw notConfigured();
		}
	} catch { throw notConfigured(); }
	return policyClient ??= new PrismaClient({ datasourceUrl: value });
}

export async function closeOperationalLogPolicyClient() {
	await policyClient?.$disconnect();
}

export function operationalLogOperatorId(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= 2147483647;
}

export function operationalLogDestinationAllowed(tenant: string, destination: PolicyDestination, env = process.env) {
	if (env["ADMIN_ENVIRONMENT"] === "production") return true;
	if (env["ADMIN_ENVIRONMENT"] !== "homolog") return false;
	return destination.database.startsWith("homolog-") ||
		(sharedInfotecEnabled(env) && tenant === "infotec" && samePolicyDestination(destination, sharedInfotecDestination));
}

export function samePolicyDestination(first: PolicyDestination, second: PolicyDestination) {
	return first.host === second.host && first.port === second.port && first.database === second.database;
}

export function operationalLogTimeZone(value: string) {
	try { new Intl.DateTimeFormat("pt-BR", { timeZone: value }); }
	catch { throw notConfigured(); }
	return value;
}

export async function readOperationalLogPolicy(
	db: Pick<Prisma.TransactionClient, "$queryRaw">,
	tenant: string,
	lock?: "share" | "update",
): Promise<OperationalLogPolicy | null> {
	const suffix = lock === "share" ? Prisma.sql`FOR SHARE` : lock === "update" ? Prisma.sql`FOR UPDATE` : Prisma.empty;
	const [row] = await db.$queryRaw<PolicyRow[]>`SELECT host,port,database_name AS \`database\`,time_zone AS timeZone,
		allowed_operators AS operators FROM operational_log_access_policy WHERE tenant=${tenant} ${suffix}`;
	return row ? checkedPolicy(row) : null;
}

function checkedPolicy(row: PolicyRow): OperationalLogPolicy {
	const operators = row.operators;
	if (!Array.isArray(operators) || !operators.every((value): value is AllowedOperator => {
		if (!value || typeof value !== "object") return false;
		const { id, login } = value as Partial<AllowedOperator>;
		return operationalLogOperatorId(id) && typeof login === "string" && !!login.trim() && login.length <= 255;
	}) || new Set(operators.map(operator => operator.id)).size !== operators.length) throw notConfigured();
	return { host: row.host, port: row.port, database: row.database, timeZone: operationalLogTimeZone(row.timeZone), operators };
}

export function readSharedInfotecPolicy(store: SharedInfotecPolicyStore) {
	const row = store.readPolicy();
	if (!row) return null;
	if (!Number.isSafeInteger(row.generation) || row.generation < 1) throw notConfigured();
	return { ...checkedPolicy({ ...sharedInfotecDestination, timeZone: row.timeZone, operators: JSON.parse(row.operators) }), generation: row.generation };
}

export function operationalLogArchiveKey(tenant: string): Buffer | null {
	const value = sharedInfotecConfigured(tenant)
		? sharedInfotecKey("archive") ?? "" : process.env["CRM_OPERATIONAL_LOG_ARCHIVE_KEY"] ?? "";
	if (!/^[A-Za-z0-9_-]{43}$/.test(value)) return null;
	const key = Buffer.from(value, "base64url");
	return key.length === 32 && key.toString("base64url") === value ? key : null;
}

// The shared policy lock stays held through the CRM write, so a saved revocation cannot overlap it.
export async function withOperationalLogPolicy<T>(
	tenant: string, actorId: number | null, write: boolean,
	use: (policy: OperationalLogPolicy | null, grant: OperationalLogGrant | null) => Promise<T>,
) {
	const execute = (policy: OperationalLogPolicy | null) => {
		if (!policy || !operationalLogDestinationAllowed(tenant, policy)) return use(null, null);
		const actor = policy.operators.find(operator => operator.id === actorId);
		const grant = actor ? { timeZone: policy.timeZone, operatorLogin: actor.login } : null;
		return use(policy, grant);
	};
	if (sharedInfotecConfigured(tenant)) {
		if (!sharedInfotecEnabled()) return use(null, null);
		return withSharedInfotecPolicyStore(write, store => execute(readSharedInfotecPolicy(store)));
	}
	const db = operationalLogPolicyClient();
	if (!db) return use(null, null);
	const run = async (client: Pick<Prisma.TransactionClient, "$queryRaw">) =>
		execute(await readOperationalLogPolicy(client, tenant, write ? "share" : undefined));
	return write ? db.$transaction(run, { maxWait: 2_000, timeout: 75_000 }) : run(db);
}
