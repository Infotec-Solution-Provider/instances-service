const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");

// Only called in the isolated coverage fixture, after the legacy schema scenarios.
async function calendarScenarios(admin, send, day, schedule, confirmation) {
	await admin.query(`INSERT INTO operadores VALUES (21,'Origem','SIM','ATIVO',2,1,'N'),
		(22,'Destino','SIM','ATIVO',2,1,'N'), (23,'Alternativa','SIM','ATIVO',2,1,'N');
		INSERT INTO clientes (CODIGO,ATIVO,OPERADOR,COD_CAMPANHA,RAZAO,ESTADO,SETOR) VALUES
		(41,'SIM',21,4,'A','RS',2),(42,'SIM',21,4,'B','RS',2),(43,'SIM',22,4,'C','RS',2);
		UPDATE parametros SET BLOQ_LIMITE_AGENDAMENTO_DIA='S',LIMITE_AGENDAMENTO_DIA=10;`);
	await admin.query(
		`INSERT INTO campanhas_clientes
		(CODIGO,CLIENTE,CAMPANHA,OPERADOR,DT_AGENDAMENTO,CONCLUIDO,AGENDA,ORDEM,FONE1,FIDELIZA) VALUES ?`,
		[
			[
				[18001, 41, 21, day + " 10:00:00", "NAO", -240],
				[18002, 42, 21, day + " 10:00:00", "NAO", 1],
				[18003, 43, 22, day + " 10:00:00", "NAO", 1],
				[18004, 41, 21, day + " 10:10:00", "NAO", 1],
				[18005, 42, 21, day + " 10:15:00", "NAO", 1],
				[18006, 43, 22, day + " 09:00:00", "SIM", 1],
				[18007, 41, 21, day + " 18:00:00", "NAO", 1],
			].map(([id, customer, operator, at, done, priority]) => [
				id,
				customer,
				4,
				operator,
				at,
				done,
				priority,
				id - 18000,
				"54900000000",
				"S",
			]),
		],
	);
	const pair = {
		action: "preview",
		sourceId: 21,
		operatorIds: [22],
		strategy: "balance",
		returnAt: null,
		includeRescheduled: false,
		items: [{ id: 18001 }, { id: 18002 }],
	};
	const destinations = (view) => view.items.map((item) => item.destinationId);
	const reasons = (view) => view.items.map((item) => item.reason);
	const limit = "Limite diário atingido";
	const slots = { ...pair, items: [...pair.items, { id: 18004 }, { id: 18005 }, { id: 18007 }] };
	const before = [await schedule(18001), await schedule(18002)];
	const view = await send(slots);
	assert.deepEqual(destinations(view), [22, 22, null, 22, null]);
	assert.deepEqual(reasons(view), [null, null, "Conflito de horário", null, "Fora do turno"]);
	assert.equal(view.loads[0].before, 1);
	assert.equal(view.loads[0].added, 3);
	const saved = await send(confirmation(slots, view));
	assert.deepEqual(
		saved.items.map((row) => row.status),
		["transferred", "transferred", "conflict", "transferred", "conflict"],
	);
	assert.deepEqual(await schedule(18001), { ...before[0], OPERADOR: 22 });
	assert.deepEqual(await schedule(18002), { ...before[1], OPERADOR: 22 });
	const history = await send({ action: "history", operatorId: 21, page: 1 });
	assert.equal(history.items[0].total, 3);
	const returned = await send({
		action: "return",
		operationId: randomUUID(),
		transferId: history.items[0].id,
		scheduleIds: [18001, 18002, 18005],
	});
	assert.deepEqual(
		returned.items.map((row) => row.status),
		["returned", "returned", "returned"],
	);
	assert.deepEqual([await schedule(18001), await schedule(18002)], before);

	// The general cap counts pending calls. The personal cap also counts completed calls.
	await admin.query(`ALTER TABLE operadores ADD limite_diario_agendamento INT NULL;
		UPDATE operadores SET limite_diario_agendamento=4 WHERE CODIGO=22;
		UPDATE parametros SET LIMITE_AGENDAMENTO_DIA=2`);
	assert.deepEqual(reasons(await send(pair)), [null, limit]);
	await admin.query("UPDATE parametros SET LIMITE_AGENDAMENTO_DIA=10");
	const open = await send(pair);
	assert.deepEqual(destinations(open), [22, 22]);
	await admin.query("UPDATE parametros SET LIMITE_AGENDAMENTO_DIA=1");
	assert.deepEqual(reasons(await send(confirmation(pair, open))), [limit, limit]);
	await admin.query(`UPDATE parametros SET BLOQ_LIMITE_AGENDAMENTO_DIA='N';
		UPDATE operadores SET limite_diario_agendamento=3 WHERE CODIGO=22`);
	assert.deepEqual(reasons(await send(pair)), [null, limit]);
	const manual = {
		...pair,
		operatorIds: [22, 23],
		items: pair.items.map((item) => ({ ...item, destinationId: 22 })),
	};
	assert.deepEqual(destinations(await send(manual)), [22, null]);
	const mixed = { ...manual, items: [pair.items[0], manual.items[1]] };
	assert.deepEqual(destinations(await send(mixed)), [23, 22]);

	// The automatic preview can try another operator. Confirmation cannot silently reroute.
	const auto = { ...pair, strategy: "equal", operatorIds: [22, 23] };
	await admin.query("UPDATE operadores SET limite_diario_agendamento=2 WHERE CODIGO=22");
	assert.deepEqual(destinations(await send(auto)), [23, 23]);
	await admin.query("UPDATE operadores SET limite_diario_agendamento=1 WHERE CODIGO=23");
	assert.deepEqual(destinations(await send(auto)), [23, null]);
	await admin.query("UPDATE operadores SET limite_diario_agendamento=0 WHERE CODIGO=23");
	assert.deepEqual(destinations(await send(auto)), [23, 23]);
	await admin.query("UPDATE operadores SET limite_diario_agendamento=3 WHERE CODIGO=22");
	const available = await send(auto);
	assert.deepEqual(destinations(available), [22, 23]);
	await admin.query(
		`INSERT INTO campanhas_clientes (CODIGO,CLIENTE,CAMPANHA,OPERADOR,DT_AGENDAMENTO,CONCLUIDO)
		VALUES (18008,43,4,22,?,'SIM')`,
		[day + " 09:30:00"],
	);
	const result = await send(confirmation(auto, available));
	assert.deepEqual(reasons(result), [limit, null]);
	assert.equal((await schedule(18001)).OPERADOR, 21);
	assert.equal((await schedule(18002)).OPERADOR, 23);

	// An overdue call is part of today's load once. Its CRM date still controls the personal cap.
	await admin.query(`UPDATE parametros SET BLOQ_LIMITE_AGENDAMENTO_DIA='S',LIMITE_AGENDAMENTO_DIA=3;
		UPDATE operadores SET limite_diario_agendamento=1 WHERE CODIGO=22;
		INSERT INTO campanhas_clientes (CODIGO,CLIENTE,CAMPANHA,OPERADOR,DT_AGENDAMENTO,CONCLUIDO,FONE1) VALUES
		(18010,43,4,22,'2020-02-01 10:00:00','NAO','54900000000'),
		(18011,41,4,21,'2020-02-01 10:00:00','NAO','54900000000'),
		(18012,41,4,21,'2020-02-02 10:00:00','NAO','54900000000'),
		(18013,42,4,21,'2020-02-02 10:00:00','NAO','54900000000'),
		(18014,42,4,21,'2020-02-03 10:00:00','NAO','54900000000'),
		(18015,42,4,21,'2020-02-04 10:00:00','NAO','54900000000')`);
	const late = { ...pair, items: [18011, 18012, 18013, 18014, 18015].map((id) => ({ id })) };
	const overdue = await send(late);
	assert.deepEqual(reasons(overdue), [limit, null, limit, null, limit]);
	assert.equal(overdue.loads.length, 1);
	assert.equal(overdue.loads[0].before, 1);
	assert.equal(overdue.loads[0].added, 2);
	assert.deepEqual(reasons(await send(confirmation(late, overdue))), reasons(overdue));
}

module.exports = { calendarScenarios };
