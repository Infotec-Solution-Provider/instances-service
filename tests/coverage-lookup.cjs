const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { recordCoverageCycle } = require("../dist/tenant-database/coverage-config");

// Called inside the disposable coverage database. No standing CRM records are required.
async function lookupScenarios(admin, send, day, tomorrow) {
	recordCoverageCycle("fixture");
	await admin.query("INSERT INTO operadores VALUES (12,'Afastado','SIM','ATIVO',2,1,'N')");
	await admin.query(
		"INSERT INTO campanhas_clientes (CODIGO,CLIENTE,CAMPANHA,OPERADOR,DT_AGENDAMENTO,CONCLUIDO) VALUES ?",
		[Array.from({ length: 101 }, (_, i) => [13000 + i, 10, 4, 12, day + " 10:00:00", "NAO"])],
	);
	const ask = (filters = {}, options = {}) => ({
		action: "customers",
		context: "list",
		sourceId: 12,
		filters,
		page: 1,
		...options,
	});
	const lookup = (filters, options) => send(ask(filters, options));
	const list = { action: "list", sourceId: 12, page: 1 };
	assert.equal((await lookup()).items.find((x) => x.id === 10).count, 101);
	await assert.rejects(send(ask(), 3), { code: "TENANT_SCHEDULE_TRANSFER_FORBIDDEN" });
	await assert.rejects(send(ask(), 1, 3), { code: "TENANT_SCHEDULE_TRANSFER_FORBIDDEN" });
	const advanced = {
		name: "Sol",
		tradeName: "Loja",
		document: "00123456000178",
		crmCode: "10",
		erpCode: "ERP10",
		ddd: "11",
		phone: "+55 (11) 98765-4321",
		email: "@example.test",
		city: "Cidade A",
		state: "rs",
		personType: "J",
		status: "SIM",
		registeredFrom: "2020-02-13",
		registeredTo: "2020-02-13",
		owner: "Bruno",
		campaign: "Varejo",
		group: "Lojas",
		segment: "Alimentos",
		origin: "Portal",
	};
	const {
		items: [sol],
		total,
	} = await lookup(advanced);
	assert.equal(total, 1);
	assert.equal(sol.name, "Sol Ltda");
	assert.equal(sol.ownerName, "Bruno");
	assert.equal(sol.campaignName, "Varejo");
	assert.equal(sol.document, "00.123.456/0001-78");
	assert.equal(sol.email, "sol@example.test");
	assert.equal(sol.status, "SIM");
	assert.equal(sol.erpCode, "ERP10");
	assert.deepEqual(sol.historicalNames, []);
	const selected = { ownerId: "3", campaignId: "4", segmentId: "2", groupId: "3", originId: "8", cityExact: "Cidade A", state: "RS" };
	assert.equal((await lookup(selected)).items[0].count, 101);
	const several = {
		ownerId: ["2", "3"], campaignId: ["4", "5"], segmentId: ["1", "2"],
		groupId: ["3", "7"], originId: ["6", "8"], state: ["SC", "RS"],
		cityExact: [{ state: "SC", city: "Cidade B" }, { state: "RS", city: "Cidade A" }],
	};
	assert.equal((await lookup(several)).items[0].count, 101);
	assert.equal((await lookup(several, { campaignId: 5 })).total, 0);
	for (const field of ["ownerId", "campaignId", "segmentId", "groupId", "originId"])
		assert.equal((await lookup({ ...selected, [field]: "999" })).total, 0);
	assert.equal((await lookup({ hasEmail: "yes", assignment: "operator", hasErpCode: "yes", hasCampaign: "yes", hasPhone: "yes", hasDocument: "yes" })).items[0].id, 10);
	assert.equal((await lookup({ hasPhone: "no", crmCode: "10" })).total, 0);
	for (const search of [
		"Sol",
		"Loja",
		"00.123.456/0001-78",
		"00123456000178",
		"54 90000-0000",
		"(11)98765-4321",
		"5521976540000",
		"10",
		"ERP10",
	]) {
		assert.equal((await lookup({ search })).items[0].id, 10, search);
	}
	for (const filters of [
		{ ddd: "54", phone: "987654321" },
		{ search: "%" },
		{ crmCode: "1" },
		{ erpCode: "ERP1" },
		{ owner: "Ausente" },
		{ campaign: "Suporte" },
		{ registeredTo: "2020-02-12" },
	])
		assert.equal((await lookup(filters)).total, 0);
	const many = Array.from({ length: 27 }, (_, i) => [
		12001 + i,
		"Outra loja",
		"Cidade " + i,
		"D" + i,
		i === 26 ? 3 : 2,
		i % 2 ? "SC" : "RS",
	]);
	await admin.query("INSERT INTO clientes (CODIGO,RAZAO,CIDADE,CPF_CNPJ,SETOR,ESTADO) VALUES ?", [many]);
	await admin.query(
		"INSERT INTO campanhas_clientes (CODIGO,CLIENTE,CAMPANHA,OPERADOR,DT_AGENDAMENTO,CONCLUIDO) VALUES ?",
		[many.map(([id]) => [id, id, 5, 12, day + " 17:00:00", "NAO"])],
	);
	await admin.execute(
		"INSERT INTO campanhas_clientes (CODIGO,CLIENTE,CAMPANHA,OPERADOR,DT_AGENDAMENTO,CONCLUIDO) VALUES (15000,12001,5,12,'2020-03-01','NAO')",
	);
	const homonyms = await lookup({}, { campaignId: 5, from: day, to: day });
	assert.equal(homonyms.total, 27);
	assert.equal(homonyms.items.length, 25);
	const places = {
		state: ["rs", "sc"],
		cityExact: many.map(([, , city, , , state]) => ({ state, city })),
	};
	const secondPage = await lookup(places, { campaignId: 5, page: 2 });
	assert.equal(secondPage.total, 27);
	assert.deepEqual(secondPage.items.map(x => x.id), [12026, 12027]);
	assert.equal((await send(ask(places), 1, 2)).total, 26);
	assert.deepEqual(
		(await lookup({ name: "Outra loja" }, { page: 2 })).items.map((x) => x.id),
		[12026, 12027],
	);
	assert.equal((await lookup({ city: "Cidade 26" })).items[0].id, 12027);
	assert.equal((await send(ask({ city: "Cidade 26" }), 1, 2)).total, 0);
	const exact = { ...list, from: day, to: day, customerIds: [12001, 12027] };
	const scoped = await send(exact);
	assert.deepEqual(
		scoped.items.map((x) => x.id),
		[12001, 12027],
	);
	assert.equal(scoped.earlierLate, 1);
	assert.equal((await send({ ...exact, customerIds: [12027] })).earlierLate, 0);
	assert.equal((await send({ ...exact, customerIds: [12027] }, 1, 2)).total, 0);
	assert.equal((await send({ ...exact, customerIds: [9876543] })).total, 0);
	assert.deepEqual(
		(await lookup({}, { from: day, to: day, lateOnly: true })).items.map((x) => x.id),
		[12001],
	);

	// Add scoped history without depending on the outcome of other distribution tests.
	const deadline = tomorrow + " 10:00:00";
	const create = async (items) => {
		const [row] = await admin.execute(
			`INSERT INTO crm_schedule_coverages
		  (operation_id,actor_id,actor_name,source_id,source_name,created_at,rule,settings_revision,strategy,return_at,include_rescheduled)
		  VALUES (?,1,'Admin',12,'Ausente',NOW(),'preserve',1,'equal',?,0)`,
			[randomUUID(), deadline],
		);
		await admin.query(
			`INSERT INTO crm_schedule_coverage_items
		  (coverage_id,schedule_id,active_schedule_id,customer_id,customer_name,campaign_id,campaign_name,destination_id,destination_name,scheduled_at)
		  VALUES ?`,
			[
				items.map(([id, name, operator]) => [
					row.insertId,
					id,
					id,
					id,
					name,
					5,
					"Suporte",
					operator,
					operator === 3 ? "Bruno" : "Carla",
					day + " 17:00:00",
				]),
			],
		);
		for (const [id, , operator] of items)
			await admin.execute("UPDATE campanhas_clientes SET OPERADOR=? WHERE CODIGO=?", [operator, id]);
		return row.insertId;
	};
	const mixed = await create([
		[12001, "Antes da mudança", 3],
		[12027, "Fora do setor", 4],
		[12002, "Extinta", 4],
	]);
	const safe = await create([[12003, "Interna", 3]]);
	await admin.query("DELETE FROM clientes WHERE CODIGO=12002");
	await admin.query(
		"UPDATE campanhas_clientes SET DT_AGENDAMENTO=DATE_ADD(DT_AGENDAMENTO,INTERVAL 1 HOUR) WHERE CODIGO=12001",
	);
	const history = { action: "history", operatorId: 12, page: 1 };
	const histCustomers = { action: "customers", context: "history", operatorId: 12, page: 1, filters: {} };
	const previous = await send({ ...histCustomers, filters: { name: "Antes da mudança" } });
	assert.equal(previous.total, 1);
	assert.equal(previous.items[0].name, "Outra loja");
	assert.deepEqual(previous.items[0].historicalNames, ["Antes da mudança"]);
	const regional = { ...histCustomers, filters: { ...places, name: "Antes" } };
	assert.deepEqual((await send(regional)).items.map(item => item.id), [12001]);
	assert.equal((await send(regional, 1, 2)).total, 0);
	assert.equal((await send({ ...histCustomers, filters: { name: "Extinta", assignment: ["none", "operator"] } })).total, 0);
	assert.equal(
		(await send({ ...histCustomers, filters: { search: "Outra loja", crmCode: "12001" } })).items[0].id,
		12001,
	);
	const removed = (await send({ ...histCustomers, filters: { search: "Extinta" } })).items[0];
	assert.equal(removed.name, "Extinta");
	assert.equal(removed.removed, true);
	assert.equal(removed.city, null);
	assert.equal(removed.document, null);
	assert.equal((await send({ ...histCustomers, filters: { name: "Extinta", campaignId: "5" } })).total, 0);
	assert.equal((await send({ ...histCustomers, filters: { name: "Extinta", hasPhone: "no" } })).total, 0);
	assert.equal((await send({ ...histCustomers, filters: { name: "Antes", hasPhone: "no" } })).total, 1);
	assert.equal((await send(histCustomers, 1, 2)).total, 1);
	assert.equal((await send({ ...histCustomers, filters: { name: "Antes" } }, 1, 2)).total, 0);
	assert.equal((await send({ ...history, customerIds: [12001] }, 1, 2)).total, 0);
	await assert.rejects(send({ action: "detail", transferId: mixed }, 1, 2), {
		code: "TENANT_SCHEDULE_TRANSFER_NOT_FOUND",
	});
	const allItems = await send({ action: "detail", transferId: mixed });
	assert.deepEqual(allItems.transfer.scheduledIds, [12002, 12027]);
	const renamed = allItems.items.find((x) => x.id === 12001);
	assert.equal(renamed.customerName, "Antes da mudança");
	assert.equal(renamed.currentCustomerName, "Outra loja");
	assert.equal(renamed.customerId, 12001);
	assert.equal(renamed.destinationId, 3);
	assert.equal(allItems.items.find((x) => x.id === 12002).removed, true);
	const old = { ...history, customerIds: [12001] };
	assert.equal((await send({ ...old, scheduled: true })).total, 0);
	assert.equal((await send({ ...old, operatorId: 4 })).total, 0);
	assert.equal((await send({ ...histCustomers, scheduled: true, filters: { search: "Antes" } })).total, 0);
	assert.equal((await send({ ...histCustomers, operatorId: 4, filters: { search: "Antes" } })).total, 0);
	const partial = (await send({ ...history, customerIds: [12001, 12002] })).items;
	assert.equal(partial.length, 1);
	assert.deepEqual(partial[0].scheduledIds, [12002, 12027]);
	assert.deepEqual(partial[0].matchingScheduledIds, [12002]);

	const snapshot = async () =>
		(await send(history)).items.map(({ id, revision, scheduledIds }) => ({ id, revision, scheduledIds }));
	const adjust = (transfers, returnAt) => ({
		action: "adjust",
		operationId: randomUUID(),
		transfers,
		returnAt,
	});
	const initial = await snapshot();
	// Exchange two active identities without changing the count or the parent revision.
	await admin.execute("UPDATE campanhas_clientes SET DT_AGENDAMENTO=? WHERE CODIGO=12001", [
		day + " 17:00:00",
	]);
	await admin.execute("UPDATE campanhas_clientes SET DT_AGENDAMENTO=? WHERE CODIGO=12027", [
		day + " 18:00:00",
	]);
	const stale = adjust(initial, tomorrow + " 12:00:00");
	const outcome = await send(stale);
	const state = (result, id) => result.items.find((i) => i.id === id).status;
	assert.equal(state(outcome, mixed), "conflict");
	assert.equal(state(outcome, safe), "updated");
	assert.deepEqual(await send(stale), outcome);
	assert.deepEqual(await send({ action: "receipt", operationId: stale.operationId }), outcome);
	const latest = await snapshot();
	assert.deepEqual(latest.find((i) => i.id === mixed).scheduledIds, [12001, 12002]);
	assert.equal((await send({ action: "detail", transferId: mixed })).transfer.returnAt, deadline);
	await assert.rejects(send({ ...stale, transfers: latest }), {
		code: "TENANT_SCHEDULE_TRANSFER_OPERATION_CONFLICT",
	});
	const concurrent = adjust(
		latest.filter((i) => i.id === mixed),
		tomorrow + " 13:00:00",
	);
	assert.equal(state(await send(concurrent, 5), mixed), "updated");
	const cancel = await send(adjust(latest, null));
	assert.equal(state(cancel, mixed), "conflict");
	assert.equal(state(cancel, safe), "updated");
	assert.equal(
		(await send({ action: "detail", transferId: mixed })).transfer.returnAt,
		concurrent.returnAt,
	);
	assert.equal((await send({ action: "detail", transferId: safe })).transfer.returnAt, null);
	assert.equal(
		state(
			await send(
				adjust(
					(await snapshot()).filter((i) => i.id === mixed),
					null,
				),
			),
			mixed,
		),
		"updated",
	);

	for (let id = 12004; id <= 12026; id++) await create([[id, "Outra loja", 4]]);
	await create([[12028, "Outro histórico", 4]]);
	assert.equal((await send(history)).total, 26);
	assert.equal((await send(histCustomers)).total, 28);
	assert.equal((await send({ ...history, customerIds: [12001] })).items[0].id, mixed);
	assert.equal((await send({ ...histCustomers, filters: { search: "Antes da mudança" } })).total, 1);

	// Two partial lots, ten and four appointments. The filter matches only
	// three and two respectively, but each deadline belongs to a whole lot.
	const ids = Array.from({ length: 14 }, (_, i) => 16001 + i);
	await admin.query("INSERT INTO clientes (CODIGO,RAZAO,SETOR) VALUES ?", [
		ids.map((id) => [id, "Teste de prazo", 2]),
	]);
	await admin.query(
		"INSERT INTO campanhas_clientes (CODIGO,CLIENTE,CAMPANHA,OPERADOR,DT_AGENDAMENTO,CONCLUIDO) VALUES ?",
		[ids.map((id) => [id, id, 5, 12, day + " 17:00:00", "NAO"])],
	);
	const lots = ids.map((id) => [id, "Teste de prazo", 4]);
	const first = await create(lots.slice(0, 10)),
		second = await create(lots.slice(10));
	const filtered = { ...history, scheduled: true, customerIds: [16001, 16002, 16003, 16011, 16012] };
	const reschedule = async (returnAt) => {
		const batches = await send(filtered);
		assert.equal(batches.total, 2);
		assert.deepEqual(
			batches.items.map((b) => [b.id, b.scheduledCount, b.matchingScheduledIds.length]),
			[
				[second, 4, 2],
				[first, 10, 3],
			],
		);
		const command = adjust(
			batches.items.map(({ id, revision, scheduledIds }) => ({ id, revision, scheduledIds })),
			returnAt,
		);
		const result = await send(command);
		assert.deepEqual(
			result.items.map((item) => item.status),
			["updated", "updated"],
		);
		assert.deepEqual(await send(command), result);
		for (const lot of [first, second]) {
			const { transfer, items } = await send({ action: "detail", transferId: lot });
			assert.equal(transfer.returnAt, returnAt);
			assert.ok(
				items.every(
					(x) => x.currentScheduledAt === day + " 17:00:00" && x.currentOperatorName === "Carla",
				),
			);
		}
	};
	await reschedule(tomorrow + " 17:30:00");
	await reschedule(null);
	assert.equal((await send(filtered)).total, 0);

	// A schedule identifier can survive a change of customer before the first
	// preview. Only the still-matching item may consume a slot or be moved.
	await admin.query("INSERT INTO operadores VALUES (13,'Substituto','SIM','ATIVO',2,1,'N')");
	await admin.query(`INSERT INTO campanhas_clientes
	  (CODIGO,CLIENTE,CAMPANHA,OPERADOR,DT_AGENDAMENTO,CONCLUIDO,FONE1)
	  VALUES (17001,10,4,12,'2020-02-03 09:00:00','NAO','54900000000'),
	   (17002,10,4,12,'2020-02-03 10:00:00','NAO','54900000000')`);
	const picked = (await send({ ...list, customerIds: [10], lateOnly: true })).items;
	assert.deepEqual(
		picked.map((item) => item.id),
		[17001, 17002],
	);
	const choice = {
		action: "preview",
		sourceId: 12,
		operatorIds: [13],
		strategy: "equal",
		returnAt: null,
		includeRescheduled: false,
		items: picked.map(({ id, customerId }) => ({ id, expectedCustomerId: customerId })),
	};
	await admin.query("UPDATE campanhas_clientes SET CLIENTE=11 WHERE CODIGO=17001");
	const view = await send(choice);
	const changed = view.items.find((item) => item.id === 17001);
	assert.match(changed.reason, /cliente do agendamento mudou/i);
	assert.equal(changed.customerId, 0);
	assert.equal(changed.phone, null);
	assert.equal(changed.destinationId, null);
	assert.equal(
		view.loads.reduce((n, load) => n + load.added, 0),
		1,
	);
	const request = { ...choice, action: "confirm", version: view.version, operationId: view.operationId };
	for (const firstItem of [{ id: 17001 }, { id: 17001, expectedCustomerId: 11 }]) {
		await assert.rejects(send({ ...request, items: [firstItem, choice.items[1]] }), {
			code: "TENANT_SCHEDULE_TRANSFER_OPERATION_CONFLICT",
		});
	}
	const result = await send(request);
	assert.equal(state(result, 17001), "conflict");
	assert.equal(state(result, 17002), "transferred");
	assert.deepEqual(await send(request), result);
	const [owners] = await admin.query(
		"SELECT CLIENTE,OPERADOR FROM campanhas_clientes WHERE CODIGO IN (17001,17002) ORDER BY CODIGO",
	);
	assert.deepEqual(owners, [
		{ CLIENTE: 11, OPERADOR: 12 },
		{ CLIENTE: 10, OPERADOR: 13 },
	]);
}
module.exports = { lookupScenarios };
