const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { parseCoverage } = require("../dist/tenant-database/coverage-command");
const {
	automaticAvailable,
	recordCoverageCycle,
	coverageEnabled,
	acceptsCoverageWrites,
	coverageOperation,
} = require("../dist/tenant-database/coverage-config");

const actor = { actorId: 1, sectorId: null, operation: coverageOperation };
const preview = {
	...actor,
	action: "preview",
	sourceId: 3,
	items: [{ id: 4 }, { id: 5, destinationId: 0 }],
	operatorIds: [8, 9],
	strategy: "equal",
	returnAt: "2028-02-29 12:30:00",
	includeRescheduled: true,
};
const confirm = { ...preview, action: "confirm", operationId: randomUUID(), version: "a".repeat(64) };
const invalid = (cmd) =>
	assert.throws(() => parseCoverage(cmd), { code: "TENANT_SCHEDULE_TRANSFER_INVALID" });

test("coverage commands require exact identities, unique appointments, authorized targets and valid civil dates", () => {
	assert.deepEqual(parseCoverage(confirm), confirm);
	for (const override of [
		{ actorId: null },
		{ sectorId: 0 },
		{ sourceId: 0 },
		{ actorName: "someone" },
		{ tenant: "other" },
		{ items: [] },
		{ items: [{ id: 5 }, { id: 5 }] },
		{ items: [{ id: 1, customerId: 33 }] },
		{ items: [{ id: 1, destinationId: 22 }] },
		{ operatorIds: [3] },
		{ operatorIds: [8, 8] },
		{ operatorIds: [] },
		{ activeScheduleIds: [6] },
		{ items: Array.from({ length: 101 }, (_, i) => ({ id: i + 1 })) },
		{ strategy: "public" },
		{ returnAt: "2027-02-29 12:30:00" },
		{ returnAt: "2028-02-29 25:10:00" },
		{ returnAt: "2028-02-29T12:30:00Z" },
		{ includeRescheduled: "true" },
		{ operationId: "not-a-receipt" },
		{ version: "" },
		{ action: "list" },
	])
		invalid({ ...confirm, ...override });
	const publicOnly = { ...preview, strategy: "public", operatorIds: [] };
	assert.deepEqual(parseCoverage(publicOnly), publicOnly);
	invalid({ ...publicOnly, items: [{ id: 1, destinationId: 9 }] });
	for (const action of [preview, confirm]) {
		const guarded = {
			...action,
			items: [{ id: 4, expectedCustomerId: 13, destinationId: 8 }, { id: 5 }],
		};
		assert.deepEqual(parseCoverage(guarded), guarded);
		for (const expectedCustomerId of [0, -1, 1.2, "12", null, 2147483648])
			invalid({ ...action, items: [{ id: 4, expectedCustomerId }] });
		invalid({ ...action, items: [{ id: 4, expectedCustomerId: 13, customerId: 13 }] });
	}
});

test("history adjustment and manual return validate item identities independently", () => {
	const op = { ...actor, operationId: randomUUID() };
	const update = {
		...op,
		action: "adjust",
		transfers: [
			{ id: 30, revision: 1 },
			{ id: 20, revision: 4 },
		],
		returnAt: null,
	};
	assert.deepEqual(parseCoverage(update), update);
	const guarded = { ...update, transfers: [{ id: 30, revision: 1, scheduledIds: [9, 15] }] };
	assert.deepEqual(parseCoverage(guarded), guarded);
	for (const scheduledIds of [[], [1, 1], ["9"], [0], Array.from({ length: 101 }, (_, i) => i + 1)])
		invalid({ ...update, transfers: [{ id: 30, revision: 1, scheduledIds }] });
	invalid({
		...update,
		transfers: [
			{ id: 30, revision: 1 },
			{ id: 30, revision: 2 },
		],
	});
	invalid({ ...update, transfers: [{ id: 30, revision: 0 }] });
	invalid({ ...actor, action: "history", page: 1, from: "2026-05-13", to: "2026-05-11" });
	invalid({ ...actor, action: "list", sourceId: 3, page: -1 });
	invalid({ ...op, action: "return", transferId: 9, scheduleIds: [1, 1] });
	invalid({ ...op, action: "return", transferId: 9, scheduleIds: [1], activeScheduleIds: [4] });
	invalid({ ...actor, action: "settings", rule: "preserve", revision: 0 });
});

test("customers scopes, exact keys and advanced filters never broaden a query on invalid input", () => {
	const list = { ...actor, action: "list", sourceId: 3, page: 1 };
	const history = { ...actor, action: "history", operatorId: 4, page: 1, scheduled: true };
	for (const base of [list, history]) {
		const query = {
			...base,
			action: "customers",
			context: base.action,
			filters: {
				name: "Loja",
				status: "SIM",
				personType: "J",
				ddd: "11",
				phone: "+55 (11) 99999-9999",
			},
		};
		assert.deepEqual(parseCoverage(query), query);
		const selected = { ...base, customerIds: Array.from({ length: 1000 }, (_, i) => i + 1) };
		assert.deepEqual(parseCoverage(selected), selected);
		for (const customerIds of [[], ["1"], [1, 1], [1, 0], null, [...selected.customerIds, 1001]])
			invalid({ ...base, customerIds });
		for (const extra of [
			{ customerIds: [1] },
			{ customer: "Teste" },
			{ context: "other" },
			{ context: list.action === base.action ? "history" : "list" },
			{ sectorId: 0 },
			{ tenant: "other" },
			{ from: "2025-02-29" },
		])
			invalid({ ...query, ...extra });
		for (const filters of [
			null,
			undefined,
			[],
			{ name: " " },
			{ search: " padded " },
			{ city: "a".repeat(121) },
			{ purchaseStatus: "yes" },
			{ purchaseTo: "2025-01-01" },
			{ status: "ativo" },
			{ status: "SIM " },
			{ phone: "()" },
			{ ddd: "123" },
			{ personType: "JUR" },
			{ state: "SP!" },
			{ crmCode: 3 },
			{ registeredTo: "2026-04-31" },
			{ registeredFrom: "2026-04-30", registeredTo: "2026-03-01" },
		])
			invalid({ ...query, filters });
	}
	invalid({ ...history, customerIds: [3], customer: "nome" });
	invalid({ ...actor, action: "customers", context: "list", filters: {}, page: 1 });
});

test("worker liveness and write pause are isolated per tenant", () => {
	const enabled = process.env.SCHEDULE_TRANSFER_ENABLED_INSTANCES,
		paused = process.env.SCHEDULE_TRANSFER_PAUSED_INSTANCES;
	try {
		process.env.SCHEDULE_TRANSFER_ENABLED_INSTANCES = "a, b";
		process.env.SCHEDULE_TRANSFER_PAUSED_INSTANCES = "a";
		assert.ok(coverageEnabled("a"));
		assert.equal(acceptsCoverageWrites("a"), false);
		assert.equal(acceptsCoverageWrites("b"), true);
		assert.equal(coverageEnabled("c"), false);
		recordCoverageCycle("b", 500);
		assert.equal(automaticAvailable("a", 500), false);
		assert.ok(automaticAvailable("b", 501));
		assert.equal(automaticAvailable("b", 90500), false);
	} finally {
		if (enabled === undefined) delete process.env.SCHEDULE_TRANSFER_ENABLED_INSTANCES;
		else process.env.SCHEDULE_TRANSFER_ENABLED_INSTANCES = enabled;
		if (paused === undefined) delete process.env.SCHEDULE_TRANSFER_PAUSED_INSTANCES;
		else process.env.SCHEDULE_TRANSFER_PAUSED_INSTANCES = paused;
	}
});
