const test = require("node:test");
const assert = require("node:assert/strict");
const { TenantDatabase } = require("../dist/tenant-database/tenant-database");
const { queueDestination, queueStorage } = require("../dist/telephony-runtime/queue-reservation-store");
const { runQueueAction } = require("../dist/telephony-runtime/queue-reservations");

const profile = {
	NODE_ENV: "development",
	ADMIN_ENVIRONMENT: "homolog",
	CRM_LOCAL_SERVICE: "instances-service",
	LISTEN_PORT: "8000",
	INSTANCES_DATABASE_URL: "mysql://127.0.0.1:3307/homolog_local_instances?connection_limit=5",
	CRM_LOCAL_QUEUE_TENANTS: "infotec,fixture",
};
const invalid = { code: "TENANT_DESTINATION_INVALID", outcome: "NOT_COMMITTED" };

test.beforeEach(t => {
	const previous = { ...process.env };
	Object.assign(process.env, profile);
	t.after(() => {
		for (const key of Object.keys(profile)) {
			if (previous[key] === undefined) delete process.env[key];
			else process.env[key] = previous[key];
		}
	});
});

test("a cópia local muda o destino sem mudar as tabelas de reserva", () => {
	delete process.env.CRM_LOCAL_QUEUE_TENANTS;
	const original = queueDestination("infotec");
	const storage = queueStorage("infotec");
	assert.equal(storage.reservations, "homolog_p03_telephony_queue_reservations");
	assert.equal(queueDestination("fixture"), undefined);
	process.env.CRM_LOCAL_QUEUE_TENANTS = profile.CRM_LOCAL_QUEUE_TENANTS;
	assert.deepEqual(queueDestination("infotec"), { host: "127.0.0.1", port: 3306, database: "local_infotec" });
	assert.notEqual(original.database, queueDestination("infotec").database);
	assert.deepEqual(queueStorage("infotec"), storage);
	assert.equal(queueDestination("fixture").database, "local_fixture");
	assert.equal(queueStorage("fixture").reservations, "telephony_queue_reservations");
	delete process.env.CRM_LOCAL_QUEUE_TENANTS;
	process.env.ADMIN_ENVIRONMENT = "production";
	assert.equal(queueDestination("infotec"), undefined);
	assert.equal(queueStorage("infotec").reservations, "telephony_queue_reservations");
});

test("uma configuração local incompleta ou uma empresa fora da lista bloqueia a fila", () => {
	assert.throws(() => queueDestination("other"), invalid);
	for (const override of [
		{ NODE_ENV: "production" }, { ADMIN_ENVIRONMENT: "production" },
		{ CRM_LOCAL_SERVICE: "other" }, { LISTEN_PORT: "7100" },
		{ INSTANCES_DATABASE_URL: "invalid" }, { INSTANCES_DATABASE_URL: "mysql://127.0.0.1:3307/other" },
		{ INSTANCES_DATABASE_URL: "mysql://example.invalid:3307/homolog_local_instances" },
		{ CRM_LOCAL_QUEUE_TENANTS: "" }, { CRM_LOCAL_QUEUE_TENANTS: "fixture,../other" },
	]) {
		Object.assign(process.env, profile, override);
		assert.throws(() => queueDestination("fixture"), invalid);
	}
});

test("reserva e prévia recusam um catálogo divergente antes de abrir conexão", async () => {
	let pools = 0;
	const db = new TenantDatabase(async tenant => ({
		tenant, host: "127.0.0.1", port: 3306, database: "local_fixture", user: "test", password: "",
	}), undefined, () => { pools++; throw Error("unexpected pool"); });
	try {
		for (const action of ["currentReservation", "preview", "reserve"]) {
			await assert.rejects(runQueueAction(db, "infotec", { action, actorId: 7, input: {} }), invalid);
		}
		assert.equal(pools, 0);
	} finally {
		await db.close();
	}
});
