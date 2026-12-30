const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const test = require("node:test");
const mysql = require("mysql2/promise");
const isolatedMysqlPorts = require("./isolated-mysql-ports.cjs");
const { coverageFixture, withCoverage } = require("./coverage-fixture.cjs");
const { TenantDatabase } = require("../dist/tenant-database/tenant-database");
const { tenantDatabaseConfig } = require("../dist/tenant-database/config");
const { createTenantMysqlPool } = require("../dist/tenant-database/mysql-pool");
const {
	coverageOperation,
	coverageExpiryOperation,
	coverageDomainTables,
	recordCoverageCycle,
} = require("../dist/tenant-database/coverage-config");
const { parseCoverage } = require("../dist/tenant-database/coverage-command");
const { runCoverage } = require("../dist/tenant-database/coverage");
const { expireCoverages } = require("../dist/tenant-database/coverage-return");

const { setup, seed } = require("./schedule-coverage-seed.cjs");
const { lookupScenarios } = require("./coverage-lookup.cjs");
const { calendarScenarios } = require("./coverage-calendar.cjs");

for (const port of isolatedMysqlPorts("SCHEDULE_COVERAGE_MYSQL_PORTS", [14355, 14380])) {
	test(
		`MySQL ${port}: appointment coverage, distribution, audit and returns`,
		{
			skip: process.env.RUN_SCHEDULE_COVERAGE_MYSQL !== "1",
		},
		() =>
			withCoverage("fixture,nunes", async () => {
				const config = { host: "127.0.0.1", port, user: "root", password: "" };
				const database = "coverage_" + randomUUID().replaceAll("-", "");
				const admin = await mysql.createConnection({ ...config, multipleStatements: true });
				const db = new TenantDatabase(
					async (tenant) => ({ ...config, database, tenant }),
					tenantDatabaseConfig({}),
					createTenantMysqlPool,
				);
				let created = false;
				try {
					await admin.query("CREATE DATABASE " + database);
					created = true;
					await admin.query("USE " + database);
					await exerciseCoverage(admin, db);
				} finally {
					await db.close();
					try {
						if (created) await admin.query("DROP DATABASE " + database);
					} finally {
						await admin.end();
					}
				}
			}),
	);
}

// Reusable only with an already-isolated, newly-created test database.
async function exerciseCoverage(admin, db) {
	const [[{ schemaName }]] = await admin.query("SELECT DATABASE() AS schemaName");
	assert.match(schemaName, /^coverage_[a-f0-9]{32}$/);
	await admin.query(setup);
	const send = (body, actorId = 1, sectorId = null) => {
		const cmd = parseCoverage({ operation: coverageOperation, sectorId, actorId, ...body });
		return db.transaction(sectorId ? "nunes" : "fixture", coverageOperation, coverageDomainTables, (tx) =>
			runCoverage(tx, cmd, "local-coverage-fixture-key-with-at-least-32-bytes"),
		);
	};
	const expire = async () => {
		// Like the production worker, use one transaction per due transfer.
		for (let i = 0; i < 10; i++) {
			const { scanned } = await db.transaction(
				"fixture",
				coverageExpiryOperation,
				coverageDomainTables,
				(tx) => expireCoverages(tx),
			);
			if (!scanned) return;
		}
		assert.fail("worker did not drain pending transfers");
	};
	const schedule = async (id) =>
		(
			await admin.execute(
				`SELECT OPERADOR,AGENDA,ORDEM,FIDELIZA,CAST(DT_AGENDAMENTO AS CHAR) AS due
      FROM campanhas_clientes WHERE CODIGO=?`,
				[id],
			)
		)[0][0];
	const confirmation = (input, view) => ({
		...input,
		action: "confirm",
		version: view.version,
		operationId: view.operationId,
	});
	const find = (result, id) => result.items.find((item) => item.id === id);
	await coverageFixture(admin);
	const [[{ day, loadDay, tomorrow }]] =
		await admin.query(`SELECT CAST(CURDATE()+INTERVAL 2 DAY AS CHAR) AS day,
        CAST(CURDATE()+INTERVAL 3 DAY AS CHAR) AS loadDay,CAST(CURDATE()+INTERVAL 1 DAY AS CHAR) AS tomorrow`);
	await seed(admin, day, loadDay);

	await expire();
	recordCoverageCycle("fixture", Date.now() - 92000);
	assert.equal((await send({ action: "options" })).automaticEnabled, false);
	recordCoverageCycle("fixture");
	const options = await send({ action: "options" });
	assert.equal(options.settings.rule, "preserve");
	assert.equal(options.automaticEnabled, true);
	assert.ok(options.sources.some((row) => row.id === 6));
	assert.ok(!options.operators.some((row) => row.id === 6));
	await assert.rejects(send({ action: "options" }, 3), {
		code: "TENANT_SCHEDULE_TRANSFER_FORBIDDEN",
	});
	const thirdPage = await send({ action: "list", sourceId: 6, page: 3 });
	assert.equal(thirdPage.total, 101);
	assert.deepEqual(
		thirdPage.items.map((item) => item.id),
		[400],
	);
	const query = { action: "list", sourceId: 2, page: 1, from: day, to: day };
	const list = await send(query);
	assert.equal(list.earlierLate, 1);
	assert.deepEqual(
		list.items.map((item) => item.id),
		[102, 103, 107, 108, 109, 110, 111],
	);
	assert.equal(find(list, 102).ownerName, "Bruno");
	assert.equal(find(list, 102).phone, "(54) 90000-0000");
	await admin.query("UPDATE clientes SET FONE1='54900000000',OPERADOR=-2 WHERE CODIGO=10");
	const representative = find(await send(query), 102);
	assert.equal(representative.phone, "(54) 90000-0000");
	assert.equal(representative.ownerName, "Representante");
	await admin.query("UPDATE clientes SET FONE1='900000000',OPERADOR=3 WHERE CODIGO=10");
	assert.equal(find(list, 102).campaignName, "Suporte");
	// Same isolated schema, different authenticated scopes. Sector 3 has company-wide access.
	await assert.rejects(send(query, 1, 3), { code: "TENANT_SCHEDULE_TRANSFER_FORBIDDEN" });
	assert.deepEqual(
		(await send(query, 1, 2)).items.map((item) => item.id),
		[102],
	);
	assert.deepEqual((await send(query, 5, 3)).items, list.items);
	const late = await send({ ...query, lateOnly: true });
	assert.deepEqual(
		late.items.map((item) => item.id),
		[101],
	);
	assert.equal(late.items[0].late, true);

	const base = {
		action: "preview",
		sourceId: 2,
		operatorIds: [3, 4],
		strategy: "balance",
		returnAt: tomorrow + " 08:00:00",
		includeRescheduled: false,
	};
	const six = Array.from({ length: 6 }, (_, i) => ({ id: 221 + i }));
	for (const [strategy, expected] of [
		["balance", 1],
		["equal", 3],
	]) {
		const view = await send({ ...base, strategy, items: six });
		assert.deepEqual(
			view.items.map((item) => item.reason),
			Array(6).fill(null),
		);
		assert.equal(view.items.filter((item) => item.destinationId === 3).length, expected);
		assert.equal(view.items.filter((item) => item.destinationId === 4).length, 6 - expected);
	}
	const first = {
		...base,
		items: [
			{ id: 101, destinationId: 3 },
			{ id: 102, destinationId: 4 },
			{ id: 103, destinationId: 0 },
			{ id: 107, destinationId: 3 },
			{ id: 108 },
			{ id: 109 },
		],
	};
	await admin.query("INSERT INTO telephony_queue_reservations VALUES (109)");
	const view = await send(first);
	assert.ok(find(view, 109).reason);
	assert.equal(find(view, 103).destinationName, "Agenda Pública");
	const before = await schedule(101);
	assert.equal(before.OPERADOR, 2);
	// Another operator concluded one appointment while the administrator was reading the preview.
	await admin.query("UPDATE campanhas_clientes SET CONCLUIDO='SIM' WHERE CODIGO=108");
	const request = confirmation(first, view);
	const result = await send(request);
	for (const id of [101, 102, 103, 107]) assert.equal(find(result, id).status, "transferred");
	for (const id of [108, 109]) assert.equal(find(result, id).status, "conflict");
	assert.deepEqual(await send(request), result);
	assert.deepEqual(await send({ action: "receipt", operationId: request.operationId }), result);
	await assert.rejects(send({ action: "receipt", operationId: request.operationId }, 5), {
		code: "TENANT_SCHEDULE_TRANSFER_NOT_FOUND",
	});
	await assert.rejects(send({ ...request, includeRescheduled: true }), {
		code: "TENANT_SCHEDULE_TRANSFER_OPERATION_CONFLICT",
	});
	assert.deepEqual(await schedule(101), { ...before, OPERADOR: 3 });
	assert.equal((await schedule(103)).OPERADOR, 0);
	assert.equal((await schedule(109)).OPERADOR, 2);
	assert.equal((await admin.query("SELECT OPERADOR FROM clientes WHERE CODIGO=10"))[0][0].OPERADOR, 3);
	assert.deepEqual((await admin.query("SELECT OPERADOR_CRIACAO,QTDE_FIDELIZAR FROM fidelizacoes"))[0], [
		{ OPERADOR_CRIACAO: 3, QTDE_FIDELIZAR: 9 },
	]);

	const history = { action: "history", page: 1, operatorId: 2 };
	const oldHistory = await send(history, 5);
	assert.equal(oldHistory.total, 1);
	const old = oldHistory.items[0];
	assert.equal(old.actorName, "Admin");
	assert.equal(old.sourceName, "Ana");
	assert.equal(old.rule, "preserve");
	assert.equal(old.total, 4);
	const detail = (transferId) => send({ action: "detail", transferId }, 5);
	assert.equal(find(await detail(old.id), 102).destinationName, "Carla");
	const manual = {
		action: "return",
		transferId: old.id,
		scheduleIds: [103],
		operationId: randomUUID(),
	};
	const returned = await send(manual, 5);
	assert.equal(find(returned, 103).status, "returned");
	assert.deepEqual(await send(manual, 5), returned);
	assert.equal((await schedule(103)).OPERADOR, 2);
	assert.equal((await schedule(102)).OPERADOR, 4);

	const second = {
		...base,
		items: [
			{ id: 110, destinationId: 3 },
			{ id: 111, destinationId: 4 },
		],
		includeRescheduled: true,
	};
	const obsolete = confirmation(second, await send(second));
	const newRule = await send({
		action: "settings",
		revision: options.settings.revision,
		rule: "company",
	});
	assert.equal(newRule.rule, "company");
	await assert.rejects(send(obsolete), { code: "TENANT_SCHEDULE_TRANSFER_CHANGED" });
	await send(confirmation(second, await send(second)));
	const both = await send(history);
	assert.equal(both.total, 2);
	assert.equal(find(both, old.id).rule, "preserve");
	const current = both.items.find((item) => item.id !== old.id);
	assert.equal(current.rule, "company");
	const adjust = {
		action: "adjust",
		transfers: both.items.map(({ id, revision }) => ({ id, revision })),
		operationId: randomUUID(),
		returnAt: tomorrow + " 13:00:00",
	};
	const adjusted = await send(adjust, 5);
	assert.deepEqual(
		adjusted.items.map((row) => row.status),
		["updated", "updated"],
	);
	assert.deepEqual(await send(adjust, 5), adjusted);
	for (const row of both.items) {
		const { transfer } = await detail(row.id);
		assert.equal(transfer.rule, row.rule);
		assert.equal(transfer.returnAt, adjust.returnAt);
		assert.equal(transfer.includeRescheduled, row.includeRescheduled);
		assert.equal(transfer.changedBy, "Admin B");
	}

	const edited = day + " 14:30:00";
	await admin.execute("UPDATE campanhas_clientes SET DT_AGENDAMENTO=? WHERE CODIGO=110", [edited]);
	await admin.execute("UPDATE campanhas_clientes SET DT_AGENDAMENTO=? WHERE CODIGO=102", [
		day + " 09:30:00",
	]);
	await admin.query("UPDATE campanhas_clientes SET CONCLUIDO='SIM' WHERE CODIGO=107");
	await admin.query(
		"INSERT INTO telephony_queue_reservations VALUES (111); UPDATE campanhas_clientes SET CONCLUIDO='SIM',OPERADOR_LIGACAO=4 WHERE CODIGO=111",
	);
	assert.equal(find(await detail(current.id), 111).status, "busy");
	assert.equal((await detail(old.id)).transfer.scheduledCount, 2);
	await expire();
	assert.equal((await schedule(101)).OPERADOR, 3);
	// Force only the fixture deadlines. Preserve customer times and wait for a busy reservation.
	await admin.query(`UPDATE crm_schedule_coverages SET return_at=DATE_SUB(NOW(),INTERVAL 1 MINUTE);
        UPDATE crm_schedule_coverage_items SET next_check_at=DATE_SUB(NOW(),INTERVAL 1 MINUTE)`);
	await expire();
	assert.deepEqual(await schedule(101), before);
	assert.equal((await schedule(102)).OPERADOR, 4);
	assert.equal((await schedule(107)).OPERADOR, 3);
	assert.equal((await schedule(110)).OPERADOR, 2);
	assert.equal((await schedule(110)).due, edited);
	assert.equal((await schedule(111)).OPERADOR, 4);
	await admin.query(`DELETE FROM telephony_queue_reservations WHERE schedule_id=111;
        UPDATE campanhas_clientes SET CONCLUIDO='NAO',OPERADOR_LIGACAO=0 WHERE CODIGO=111;
        UPDATE crm_schedule_coverage_items SET next_check_at=DATE_SUB(NOW(),INTERVAL 1 MINUTE) WHERE schedule_id=111`);
	await expire();
	assert.equal((await schedule(111)).OPERADOR, 2);
	assert.equal(find(await detail(current.id), 111).status, "returned");
	assert.equal(find(await detail(old.id), 107).status, "completed");
	assert.equal(find(await detail(old.id), 103).returnedBy, "Admin B");
	assert.equal((await detail(old.id)).transfer.scheduledCount, 0);
	assert.equal((await send({ ...history, scheduled: true })).total, 0);

	// An explicit, valid transfer with a stale selection must not leak metadata
	// or cause the still available appointments to disappear.
	const mixed = await send({ ...base, items: [{ id: 104 }, { id: 102 }, { id: 101 }] });
	assert.equal(find(mixed, 104).customerId, 0);
	assert.ok(mixed.loads.every((load) => load.day !== day));
	assert.ok(find(mixed, 104).reason);
	assert.equal(find(mixed, 101).reason, null);
	await admin.query("UPDATE operadores SET ATIVO='NAO' WHERE CODIGO IN (3,4)");
	const alone = await send({
		...base,
		items: [{ id: 101 }],
		strategy: "public",
		operatorIds: [],
	});
	assert.ok(alone.items[0].reason);
	await admin.query("UPDATE operadores SET ATIVO='SIM' WHERE CODIGO IN (3,4)");

	// 100 overdue appointments. Nine have no usable phone. No order, time or
	// priority may change, and each success must have exactly one receipt.
	await admin.query(`UPDATE campanhas_clientes SET DT_AGENDAMENTO='2020-01-05 16:00:00',
        FONE1=IF(CODIGO<391,'54900000000',NULL) WHERE CODIGO BETWEEN 300 AND 399;
        UPDATE parametros SET BLOQ_LIMITE_AGENDAMENTO_DIA='N'`);
	const hundred = {
		...base,
		sourceId: 6,
		items: Array.from({ length: 100 }, (_, k) => ({ id: 300 + k })),
	};
	const ready = await send(hundred);
	assert.equal(ready.items.filter((i) => !i.reason).length, 91);
	assert.equal(
		ready.loads.reduce((n, l) => n + l.added, 0),
		91,
	);
	const mass = confirmation(hundred, ready);
	const saved = await send(mass);
	assert.equal(saved.items.filter((i) => i.status === "transferred").length, 91);
	assert.equal(saved.items.filter((i) => i.status === "conflict").length, 9);
	assert.equal((await schedule(399)).OPERADOR, 6);
	assert.equal((await schedule(370)).due, "2020-01-05 16:00:00");
	const batch = (await send({ action: "history", page: 1, operatorId: 6 })).items[0];
	assert.equal(batch.total, 91);
	assert.equal(batch.scheduledCount, 91);
	const cancellation = {
		action: "adjust",
		operationId: randomUUID(),
		transfers: [{ id: batch.id, revision: batch.revision }],
		returnAt: null,
	};
	assert.equal((await send(cancellation)).items[0].status, "updated");
	const staleAdjust = await send({
		...cancellation,
		operationId: randomUUID(),
		returnAt: tomorrow + " 17:00:00",
	});
	assert.equal(staleAdjust.items[0].status, "conflict");
	assert.equal((await detail(batch.id)).transfer.returnAt, null);
	assert.equal((await detail(batch.id)).transfer.pending, 91);
	const retryManual = {
		action: "return",
		transferId: batch.id,
		scheduleIds: [300],
		operationId: randomUUID(),
	};
	assert.equal((await send(retryManual)).items[0].status, "conflict");
	await admin.query("UPDATE operadores SET ATIVO='SIM' WHERE CODIGO=6");
	assert.equal((await send({ ...retryManual, operationId: randomUUID() })).items[0].status, "returned");
	assert.equal((await schedule(300)).OPERADOR, 6);

	// Simultaneous workers and a manual return must never reverse a second
	// assignment or produce more than one return event.
	const race = { ...base, items: [{ id: 101, destinationId: 3 }] };
	await send(confirmation(race, await send(race)));
	const racing = (await send(history)).items[0];
	await admin.execute(
		"UPDATE crm_schedule_coverages SET return_at=DATE_SUB(NOW(), INTERVAL 2 MINUTE) WHERE id=?",
		[racing.id],
	);
	await Promise.all([
		expire(),
		expire(),
		send(
			{
				action: "return",
				transferId: racing.id,
				scheduleIds: [101],
				operationId: randomUUID(),
			},
			5,
		),
	]);
	const [events] = await admin.execute(
		"SELECT * FROM crm_schedule_coverage_events WHERE coverage_id=? AND kind IN ('automatic','return')",
		[racing.id],
	);
	assert.equal(events.length, 1);
	assert.equal((await schedule(101)).OPERADOR, 2);
	const neverSent = confirmation(race, await send(race));
	assert.equal((await send({ action: "receipt", operationId: neverSent.operationId })).unconfirmed, true);
	await assert.rejects(send(neverSent), {
		code: "TENANT_SCHEDULE_TRANSFER_OPERATION_CONFLICT",
	});
	const missing = { ...manual, operationId: randomUUID() };
	assert.equal((await send({ action: "receipt", operationId: missing.operationId })).unconfirmed, true);
	await assert.rejects(send(missing), {
		code: "TENANT_SCHEDULE_TRANSFER_OPERATION_CONFLICT",
	});

	const rollbackView = await send(race);
	const rollbackCommand = parseCoverage({
		operation: coverageOperation,
		actorId: 1,
		sectorId: null,
		...confirmation(race, rollbackView),
	});
	await assert.rejects(
		db.transaction("fixture", coverageOperation, coverageDomainTables, async (tx) => {
			const outcome = await runCoverage(
				tx,
				rollbackCommand,
				"local-coverage-fixture-key-with-at-least-32-bytes",
			);
			assert.equal(outcome.items[0].status, "transferred");
			// Simulate a failing write immediately before COMMIT. No assignment or
			// durable receipt should escape the aborted transaction.
			await tx.execute("INSERT INTO crm_schedule_coverage_settings (id) VALUES (1)");
		}),
		{ code: "TENANT_DUPLICATE_KEY" },
	);
	assert.equal((await schedule(101)).OPERADOR, 2);
	assert.equal(
		(await send({ action: "receipt", operationId: rollbackView.operationId })).unconfirmed,
		true,
	);
	const filtered = await send({ action: "history", page: 1, customer: "Sol" });
	assert.ok(filtered.items.length >= 1);
	assert.equal((await send({ action: "history", page: 1, customer: "XXX" })).total, 0);

	// Two independent batches reproduce the supervisor's choice. Keep every
	// completed call with its actual operator, even when all dates are past.
	for (const includeRescheduled of [false, true]) {
		const start = includeRescheduled ? 600 : 500;
		const items = Array.from({ length: 100 }, (_, index) => ({ id: start + index }));
		await admin.query(
			`INSERT INTO campanhas_clientes (CODIGO,CLIENTE,CAMPANHA,OPERADOR,DT_AGENDAMENTO,CONCLUIDO,AGENDA,ORDEM,FONE1,FIDELIZA)
          VALUES ?`,
			[items.map(({ id }) => [id, 10, 4, 2, "2020-02-04 16:00:00", "NAO", 2, 10, "54900000000", "S"])],
		);
		const selection = { ...base, items, includeRescheduled, operatorIds: [3] };
		const result = await send(confirmation(selection, await send(selection)));
		assert.equal(result.items.filter((row) => row.status === "transferred").length, 100);
		const latest = (await send({ action: "history", page: 1 }, 5)).items[0];
		await admin.execute("UPDATE campanhas_clientes SET CONCLUIDO='SIM' WHERE CODIGO BETWEEN ? AND ?", [
			start,
			start + 69,
		]);
		await admin.execute(
			"UPDATE campanhas_clientes SET DT_AGENDAMENTO='2020-02-07 10:30:00' WHERE CODIGO BETWEEN ? AND ?",
			[start + 85, start + 99],
		);
		await expire();
		assert.equal((await schedule(start + 70)).OPERADOR, 3);
		await admin.execute("UPDATE crm_schedule_coverages SET return_at=NOW() WHERE id=?", [latest.id]);
		await expire();
		const outcome = await detail(latest.id);
		assert.equal(
			outcome.items.filter((row) => row.status === "returned").length,
			includeRescheduled ? 30 : 15,
		);
		assert.equal(outcome.items.filter((row) => row.status === "completed").length, 70);
		assert.equal(
			outcome.items.filter((row) => row.status === "review").length,
			includeRescheduled ? 0 : 15,
		);
		assert.equal((await schedule(start)).OPERADOR, 3);
		assert.equal((await schedule(start + 70)).OPERADOR, 2);
		assert.equal((await schedule(start + 99)).OPERADOR, includeRescheduled ? 2 : 3);
		assert.equal((await schedule(start + 99)).due, "2020-02-07 10:30:00");
	}
	await lookupScenarios(admin, send, day, tomorrow);
	await calendarScenarios(admin, send, day, schedule, confirmation);
}
module.exports = { exerciseCoverage };
