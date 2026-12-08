const { test } = require("node:test");
const assert = require("node:assert/strict");
const {
	operationalLogOperation, parseOperationalLogCommand, runOperationalLogCommand,
} = require("../dist/tenant-database/operational-log-retention");

const command = (action, extra = {}) => parseOperationalLogCommand({
	operation: operationalLogOperation, action, actorId: 7, ...extra,
});
const admin = {
	tenant: "fixture",
	async execute() { return [{ active: "SIM", role: "ADMIN", login: "adm" }]; },
};
const grant = { timeZone: "America/Sao_Paulo", operatorLogin: "adm" };
const key = Buffer.alloc(32, 17);
const now = new Date("2026-12-02T02:59:59.000Z");

test("accepts only exact calendar days, safe IDs and a maximum period of one month", () => {
	assert.equal(command("preview", { from: "2026-05-01", to: "2026-05-31" }).action, "preview");
	for (const extra of [
		{ from: "2026-02-31", to: "2026-03-03" },
		{ from: "2026-05-01", to: "2026-06-01" },
		{ from: "2026-05-01", to: "2026-05-31", target: "other" },
		{ from: "2026-05-02", to: "2026-05-01" },
	]) assert.throws(() => command("preview", extra), { code: "TENANT_OPERATIONAL_LOG_INVALID" });
	assert.throws(() => command("access", { actorId: "7" }), { code: "TENANT_OPERATIONAL_LOG_INVALID" });
});

test("permission follows the enabled account login and the tenant's civil day", async () => {
	const canArchive = await runOperationalLogCommand(admin, command("access"), grant, key, now);
	assert.deepEqual(canArchive, { available: true, canArchive: true, canRestore: true, oldestProtected: "2026-06-05" });
	const permission = await runOperationalLogCommand(admin, command("access"), { ...grant, operatorLogin: "someone-else" }, key, now);
	assert.equal(permission.canArchive, false);
	assert.equal(permission.canRestore, false);
	await assert.rejects(runOperationalLogCommand(admin, command("preview", { from: "2026-06-04", to: "2026-06-05" }), grant, key, now),
		{ code: "TENANT_OPERATIONAL_LOG_PROTECTED" });
	await assert.rejects(runOperationalLogCommand(admin, command("preview", { from: "2026-04-01", to: "2026-04-30" }), null, key, now),
		{ code: "TENANT_OPERATIONAL_LOG_FORBIDDEN" });
});
