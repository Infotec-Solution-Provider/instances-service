const { test } = require("node:test");
const assert = require("node:assert/strict");
const { operationalLogDestinationAllowed } = require("../dist/services/operational-log-policy.service");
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

test("supervisor is stored as active ADMIN and every write rechecks the role", async () => {
	for (const actor of [
		{ active: "NAO", role: "ADMIN", login: "adm" },
		{ active: "SIM", role: "AMBOS", login: "adm" },
		{ active: "SIM", role: "SUPERVISOR", login: "adm" },
	]) {
		const tx = { ...admin, async execute() { return [actor]; } };
		await assert.rejects(runOperationalLogCommand(tx, command("access"), grant, key, now),
			{ code: "TENANT_OPERATIONAL_LOG_FORBIDDEN" });
		await assert.rejects(runOperationalLogCommand(tx, command("restore", {
			operationId: "938adc3a-ded4-4dc6-899a-562beb92ed88",
		}), grant, key, now), { code: "TENANT_OPERATIONAL_LOG_FORBIDDEN" });
	}
});

test("the Infotec shared database is an explicit exception for one exact homolog destination", () => {
	const homolog = { ADMIN_ENVIRONMENT: "homolog" };
	const optedIn = { ...homolog, CRM_OPERATIONAL_LOG_ALLOW_SHARED_INFOTEC_HOMOLOG: "true" };
	const shared = { host: "127.0.0.1", port: 3306, database: "crm-sgr-infotec-prod" };
	assert.equal(operationalLogDestinationAllowed("infotec", shared, homolog), false);
	assert.equal(operationalLogDestinationAllowed("infotec", shared, { ...optedIn, CRM_OPERATIONAL_LOG_ALLOW_SHARED_INFOTEC_HOMOLOG: "false" }), false);
	assert.equal(operationalLogDestinationAllowed("infotec", shared, optedIn), true);
	assert.equal(operationalLogDestinationAllowed("suprimaxxi", shared, optedIn), false);
	assert.equal(operationalLogDestinationAllowed("Infotec", shared, optedIn), false);
	assert.equal(operationalLogDestinationAllowed("infotec", shared, { CRM_OPERATIONAL_LOG_ALLOW_SHARED_INFOTEC_HOMOLOG: "true" }), false);
	for (const destination of [
		{ ...shared, database: "crm-sgr-another-prod" },
		{ ...shared, host: "localhost" },
		{ ...shared, port: 3307 },
	]) assert.equal(operationalLogDestinationAllowed("infotec", destination, optedIn), false);
	assert.equal(operationalLogDestinationAllowed("suprimaxxi", { ...shared, database: "homolog-crm-suprimaxxi" }, homolog), true);
	assert.equal(operationalLogDestinationAllowed("infotec", shared, { ADMIN_ENVIRONMENT: "production" }), true);
});
