import type { TenantDatabase } from "../tenant-database/tenant-database";
import { TenantDatabaseError } from "../tenant-database/error";

const modes = ["legacy", "apply-nine", "disabled"] as const;
type Mode = (typeof modes)[number];
const maxRevision = 4_294_967_295;
const tables = ["crm_phone_digit_rules", "crm_phone_digit_rule_audit"];

const fail = (code: string): never => {
	throw new TenantDatabaseError(code);
};

function isMode(value: unknown): value is Mode {
	return modes.some((mode) => value === mode);
}

export async function setPhoneDigitRule(
	database: Pick<TenantDatabase, "transaction">,
	tenant: string,
	input: unknown,
) {
	const allowed = ["action", "ddd", "mode", "expectedRevision", "actorId"];
	if (
		!input ||
		typeof input !== "object" ||
		Array.isArray(input) ||
		Object.keys(input).some((key) => !allowed.includes(key))
	)
		return fail("TENANT_ORDERING_INVALID");
	const { action, ddd, mode, expectedRevision, actorId } = input as Record<string, unknown>;
	if (
		action !== "phone-digit-rule-set" ||
		typeof ddd !== "string" || !/^[1-9][0-9]$/.test(ddd) ||
		!isMode(mode) ||
		typeof expectedRevision !== "number" || !Number.isInteger(expectedRevision) ||
		expectedRevision < 0 || expectedRevision > maxRevision ||
		typeof actorId !== "number" || !Number.isInteger(actorId) ||
		actorId < 1 || actorId > 2_147_483_647
	)
		return fail("TENANT_ORDERING_INVALID");

	return database.transaction(tenant, "crm.phone-digit-rule.set", tables, async (tx) => {
		const primaryKeys = await tx.execute<{ table_name: string; column_name: string }[]>(
			"SELECT TABLE_NAME AS table_name,COLUMN_NAME AS column_name FROM information_schema.KEY_COLUMN_USAGE WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (?,?) AND CONSTRAINT_NAME='PRIMARY' ORDER BY TABLE_NAME,ORDINAL_POSITION",
			tables,
		);
		if (
			primaryKeys.filter((row) => row.table_name === tables[0]).map((row) => row.column_name).join() !== "ddd" ||
			primaryKeys.filter((row) => row.table_name === tables[1]).map((row) => row.column_name).join() !== "ddd,revision"
		)
			return fail("TENANT_ORDERING_SCHEMA_UNAVAILABLE");
		const triggers = await tx.execute<unknown[]>(
			"SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE IN (?,?) LIMIT 1",
			tables,
		);
		if (triggers.length) return fail("TENANT_TRANSACTION_UNREVIEWED_TRIGGERS");

		// Read without a gap lock. The primary key arbitrates concurrent first inserts,
		// and the UPDATE checks the revision again against the current row.
		const [current] = await tx.execute<{ mode: unknown; revision: number }[]>(
			"SELECT mode,revision FROM crm_phone_digit_rules WHERE ddd=?",
			[ddd],
		);
		const beforeMode = current ? current.mode : "legacy";
		const beforeRevision = current ? current.revision : 0;
		if (!isMode(beforeMode) || !Number.isInteger(beforeRevision) ||
			beforeRevision < (current ? 1 : 0) || beforeRevision > maxRevision)
			return fail("TENANT_ORDERING_SCHEMA_UNAVAILABLE");
		if (beforeRevision !== expectedRevision) return fail("TENANT_ORDERING_CHANGED");
		if (beforeMode === mode) return { ddd, mode, revision: beforeRevision };
		if (beforeRevision === maxRevision) return fail("TENANT_ORDERING_OVERFLOW");

		const revision = beforeRevision + 1;
		try {
			const result = current
				? await tx.execute<{ affectedRows: number }>(
					"UPDATE crm_phone_digit_rules SET mode=?,revision=? WHERE ddd=? AND revision=?",
					[mode, revision, ddd, beforeRevision],
				)
				: await tx.execute<{ affectedRows: number }>(
					"INSERT INTO crm_phone_digit_rules (ddd,mode,revision) VALUES (?,?,?)",
					[ddd, mode, revision],
				);
			if (result.affectedRows !== 1) return fail("TENANT_ORDERING_CHANGED");
		} catch (error) {
			if (!current && error instanceof TenantDatabaseError && error.code === "TENANT_DUPLICATE_KEY")
				return fail("TENANT_ORDERING_CHANGED");
			throw error;
		}

		const audit = await tx.execute<{ affectedRows: number }>(
			"INSERT INTO crm_phone_digit_rule_audit (ddd,revision,before_mode,after_mode,actor_id,changed_at) VALUES (?,?,?,?,?,UTC_TIMESTAMP())",
			[ddd, revision, beforeMode, mode, actorId],
		);
		if (audit.affectedRows !== 1) return fail("TENANT_TRANSACTION_AFFECTED_ROWS");
		return { ddd, mode, revision };
	});
}
