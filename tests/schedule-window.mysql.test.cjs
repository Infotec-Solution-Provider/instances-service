const test = require("node:test");
const assert = require("node:assert/strict");
const mysql = require("mysql2/promise");
const { randomUUID, createHmac } = require("node:crypto");
const { once } = require("node:events");
const express = require("express");
const { createTenantTransactionsRouter } = require("../dist/controllers/tenant-transactions.controller");
const isolatedMysqlPorts = require("./isolated-mysql-ports.cjs");
const { TenantDatabase } = require("../dist/tenant-database/tenant-database");
const { tenantDatabaseConfig } = require("../dist/tenant-database/config");
const { createTenantMysqlPool } = require("../dist/tenant-database/mysql-pool");
const { scheduleCreateOperation, createSchedule, scheduleCreateTables } = require("../dist/tenant-database/schedule-create");
const {
	scheduleWindowOperation, whatsappScheduleOperation, withWindowTables, windowTables,
	previewScheduleWindow, requirePersistedScheduleWindow, writeWhatsappSchedule,
} = require("../dist/tenant-database/schedule-window");

for (const port of isolatedMysqlPorts("SCHEDULE_WINDOW_MYSQL_PORTS", [14355, 14380])) {
	test(`MySQL ${port}: schedule preview, transactional validation, collision, rollback and WhatsApp`, {
		skip: process.env.RUN_SCHEDULE_WINDOW_MYSQL !== "1",
	}, async t => {
		for (const [key, value] of Object.entries({
			ADMIN_ENVIRONMENT: "homolog", SCHEDULE_WINDOW_ENABLED_INSTANCES: "suprimaxxi", G02_ENABLED_INSTANCES: "suprimaxxi",
		})) {
			const previous = process.env[key];
			process.env[key] = value;
			t.after(() => { if (previous == null) delete process.env[key]; else process.env[key] = previous; });
		}
		const tenant = "suprimaxxi";
		const database = `schedule_window_${process.pid}_${port}_${Date.now()}`;
		const address = { host: "127.0.0.1", port, user: "root", password: "" };
		const admin = await mysql.createConnection({ ...address, multipleStatements: true });
		const db = new TenantDatabase(async tenant => ({ ...address, tenant, database }),
			tenantDatabaseConfig({}), createTenantMysqlPool);
		try {
			await admin.query(`CREATE DATABASE \`${database}\`; USE \`${database}\`;
				CREATE TABLE operadores (CODIGO INT PRIMARY KEY, ATIVO CHAR(3), NIVEL VARCHAR(8), HORARIO INT) ENGINE=InnoDB;
				INSERT INTO operadores VALUES (1,'SIM','ADMIN',1),(2,'SIM','ATIVO',1),(3,'SIM','ATIVO',2);
				CREATE TABLE clientes (CODIGO INT PRIMARY KEY, ATIVO CHAR(3), ESTADO VARCHAR(2), CIDADE VARCHAR(60), COD_MUNICIPIO_IBGE INT, AREA1 INT, AREA2 INT, AREA3 INT,
					FONE1 VARCHAR(12), FONE2 VARCHAR(12), FONE3 VARCHAR(12), DESC_FONE1 VARCHAR(30),
					DESC_FONE2 VARCHAR(30), DESC_FONE3 VARCHAR(30)) ENGINE=InnoDB;
				INSERT INTO clientes(CODIGO,ATIVO,ESTADO) VALUES (10,'SIM','AM'),(11,'SIM','AM'),(12,'SIM',NULL);
				CREATE TABLE campanhas (CODIGO INT PRIMARY KEY) ENGINE=InnoDB;
				INSERT INTO campanhas VALUES (4);
				CREATE TABLE campanhas_clientes (CODIGO INT AUTO_INCREMENT PRIMARY KEY, CLIENTE INT, CAMPANHA INT,
					OPERADOR INT, DT_AGENDAMENTO DATETIME, CONCLUIDO CHAR(3), AGENDA INT, ORDEM INT, OPERADOR_LIGACAO INT,
					MANUAL CHAR(1), FIDELIZA CHAR(1), FONE1 VARCHAR(12), FONE2 VARCHAR(12), FONE3 VARCHAR(12),
					DESC_FONE1 VARCHAR(30), DESC_FONE2 VARCHAR(30), DESC_FONE3 VARCHAR(30), DATA_HORA_LIG DATETIME,
					DATA_HORA_FIM DATETIME, DT_RESULTADO DATE, INDEX schedule_customer (CLIENTE),
					INDEX schedule_time (OPERADOR,DT_AGENDAMENTO)) ENGINE=InnoDB;
				CREATE TABLE horarios (CODIGO INT PRIMARY KEY,HORARIO_1 CHAR(3), ENTRADA_1 TIME, SAIDA_1 TIME,
					HORARIO_2 CHAR(3),ENTRADA_2 TIME, SAIDA_2 TIME) ENGINE=InnoDB;
				INSERT INTO horarios VALUES (1,'SIM','09:00:00','12:00:00','SIM','13:00:00','18:00:00');
				CREATE TABLE parametros (CODIGO INT PRIMARY KEY, AGENDA_SABADO CHAR(3), AGENDA_DOMINGO CHAR(3),
					AGENDA_FERIADO CHAR(3),DIAS_LIMITE_AGENDAMENTO INT,BLOQ_LIMITE_AGENDAMENTO_DIA CHAR(1),
					LIMITE_AGENDAMENTO_DIA INT, AGENDAMENTO_SUPERVISOR CHAR(1)) ENGINE=InnoDB;
				INSERT INTO parametros VALUES (1,'SIM','SIM','NAO',14,'S',4,'N');
				CREATE TABLE feriados (CODIGO INT PRIMARY KEY, DATA DATE) ENGINE=InnoDB;
				INSERT INTO feriados VALUES (1,DATE_ADD(CURDATE(),INTERVAL 2 DAY));`);
			const [[dates]] = await admin.query(`SELECT CAST(DATE_ADD(CURDATE(), INTERVAL 1 DAY) AS CHAR) AS tomorrow,
				CAST(DATE_ADD(CURDATE(), INTERVAL 2 DAY) AS CHAR) AS holiday`);
			const input = {
				actorId: 1, customerId: 10, operatorId: 2, campaignId: 4, scheduledAt: dates.tomorrow + "T10:00:00",
			};
			const preview = changes => db.transaction(tenant, scheduleWindowOperation, windowTables,
				tx => previewScheduleWindow(tx, { ...input, ...changes }));
			const create = changes => db.transaction(tenant, scheduleCreateOperation, withWindowTables(tenant, scheduleCreateTables, true),
				tx => createSchedule(tx, { ...input, ...changes }));
			const withoutLocation = await preview({ customerId: 12 });
			assert.equal(withoutLocation.allowed, true);
			assert.equal(withoutLocation.offsetHours, 0);
			assert.equal(withoutLocation.fallbackCount, 1);
			await admin.query(`CREATE TABLE crm_municipalities (id INT PRIMARY KEY, uf CHAR(2), name VARCHAR(120)) ENGINE=InnoDB;
				INSERT INTO crm_municipalities VALUES (1301407,'AM','Eirunepé'),(2605459,'PE','Fernando de Noronha'),
					(1,'RS','Bom Jesus'),(2,'PI','Bom Jesus')`);
			for (const [uf, city, code, offset, count] of [
				['AM',' eirunepe ',null,-2,0], ['am','Manaus',null,-1,0], ['PE','Fernando de Noronha',null,1,0],
				['PE','Recife',null,0,0], ['AC',null,null,-2,0], ['SP',null,null,0,0],
				[null,null,1301407,-2,0], [null,'Fernando de Noronha',null,1,0], ['AM',null,1301407,-2,0],
				['ZZ','Eirunepe',null,-2,0], [null,'Bom Jesus',null,0,1], ['ZZ',null,null,0,1], [null,null,null,0,1],
			]) {
				await admin.query("UPDATE clientes SET ESTADO=?,CIDADE=?,COD_MUNICIPIO_IBGE=? WHERE CODIGO=12", [uf,city,code]);
				const result = await preview({ customerId: 12 });
				assert.equal(result.offsetHours, offset, String(city ?? code ?? uf));
				assert.equal(result.fallbackCount ?? 0, count);
			}
			assert.equal((await preview({ operatorId: 3 })).reason, "MISSING_SHIFT");
			assert.equal((await preview({ scheduledAt: dates.holiday + "T10:00:00" })).reason, "HOLIDAY");
			assert.equal((await preview({ scheduledAt: dates.tomorrow + "T09:30:00" })).nextAt, input.scheduledAt);
			assert.equal((await preview({})).allowed, true);
			await assert.rejects(create({ scheduledAt: dates.tomorrow + "T09:30:00" }), { code: "TENANT_SCHEDULE_WINDOW_BLOCKED" });
			const [{ scheduleId }, other] = await Promise.all([create({}), create({ customerId: 11 })]);
			const customerId = 10;
			assert.notEqual(scheduleId, other.scheduleId);
			await assert.rejects(create({}), { code: "TENANT_SCHEDULE_CREATE_PENDING" });
			assert.equal((await preview({ customerId, scheduleId })).allowed, true);
			assert.equal((await preview({ customerId: 12 })).allowed, true);
			assert.equal((await preview({ customerId: 12, scheduledAt: dates.tomorrow + "T10:01:00" })).nextAt,
				dates.tomorrow + "T10:15:00");
			await assert.rejects(db.transaction(tenant, "telephony.schedule.edit", windowTables, async tx => {
				await tx.execute("UPDATE campanhas_clientes SET DT_AGENDAMENTO=? WHERE CODIGO=?", [dates.tomorrow + " 13:15:00", scheduleId]);
				await requirePersistedScheduleWindow(tx, scheduleId);
			}), { code: "TENANT_SCHEDULE_WINDOW_BLOCKED" });
			const [[saved]] = await admin.query("SELECT CAST(DT_AGENDAMENTO AS CHAR) AS at FROM campanhas_clientes WHERE CODIGO=?", [scheduleId]);
			assert.equal(saved.at, dates.tomorrow + " 10:00:00");
			const whatsapp = (expectedCompleted, scheduledAt, expected = {}) => db.transaction(tenant, whatsappScheduleOperation, windowTables,
				tx => writeWhatsappSchedule(tx, { customerId, operatorId: 2, scheduleId, scheduledAt, expectedCompleted,
					expectedOperatorId: 2, expectedScheduledAt: input.scheduledAt, ...expected }));
			await assert.rejects(whatsapp(false, dates.tomorrow + "T13:30:00"), { code: "TENANT_SCHEDULE_WINDOW_BLOCKED" });
			const changed = { code: "TENANT_SCHEDULE_WINDOW_CHANGED" };
			const targets = [dates.tomorrow + "T14:00:00", dates.tomorrow + "T14:30:00"];
			const competing = await Promise.allSettled(targets.map(at => whatsapp(false, at)));
			const updated = competing.findIndex(r => r.status === "fulfilled");
			assert.equal(competing[updated]?.value?.scheduleId, scheduleId);
			assert.equal(competing[1 - updated].reason?.code, changed.code);
			await admin.query("UPDATE campanhas_clientes SET OPERADOR=NULL, DT_AGENDAMENTO=NULL WHERE CODIGO=?", [scheduleId]);
			const blank = { expectedOperatorId: null, expectedScheduledAt: null };
			await assert.rejects(whatsapp(false, targets[0], { ...blank, expectedOperatorId: 0 }), changed);
			await assert.rejects(whatsapp(false, targets[0], { ...blank, expectedScheduledAt: targets[updated] }), changed);
			assert.equal((await whatsapp(false, targets[0], blank)).scheduleId, scheduleId);
			await admin.query("UPDATE campanhas_clientes SET CONCLUIDO='SIM' WHERE CODIGO=?", [scheduleId]);
			const completed = () => whatsapp(true, dates.tomorrow + "T14:15:00", { expectedScheduledAt: targets[0] });
			assert.ok((await completed()).scheduleId > scheduleId);
			await assert.rejects(completed(), changed);
			// The campaign fixture starts with one pending call, as before shared starts were allowed.
			await admin.query("UPDATE campanhas_clientes SET CONCLUIDO='SIM' WHERE CODIGO=?", [other.scheduleId]);
			await t.test("signed campaign generation rechecks audiences, occupancy, holidays and cap before commit", async () => {
				await checkCampaign(admin, db, tenant, dates.tomorrow);
			});
		} finally {
			await db.close();
			await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
			await admin.end();
		}
	});
}

async function checkCampaign(admin, db, tenant, day) {
	await admin.query(`ALTER TABLE campanhas ADD GERADO_LISTA CHAR(3);
		INSERT INTO campanhas VALUES (5,'NAO');
		CREATE TABLE excecoes (CODIGO INT PRIMARY KEY) ENGINE=InnoDB;
		CREATE TABLE excecoes_cidade (CODIGO INT PRIMARY KEY) ENGINE=InnoDB;
		CREATE TABLE excecoes_estado (CODIGO INT PRIMARY KEY) ENGINE=InnoDB;
		CREATE TABLE excecoes_segmentos (CODIGO INT PRIMARY KEY) ENGINE=InnoDB;
		INSERT INTO clientes(CODIGO,ATIVO,ESTADO) VALUES (13,'NAO','AM'),(14,'SIM','AC'),(15,'SIM','RS');`);
	const secret = randomUUID(), app = express();
	app.use(express.json(), createTenantTransactionsRouter(() => db, () => secret));
	const server = app.listen(0, "127.0.0.1");
	await once(server, "listening");
	try {
		async function send(command) {
			const path = "/api/instances/" + tenant + "/transactions";
			const body = JSON.stringify(command), timestamp = String(Date.now()), nonce = randomUUID();
			const signature = createHmac("sha256", secret).update([timestamp, nonce, path, body].join("\n")).digest("hex");
			const response = await fetch("http://127.0.0.1:" + server.address().port + path, {
				method: "POST", body, headers: { "content-type": "application/json", "x-tenant-timestamp": timestamp,
					"x-tenant-nonce": nonce, "x-tenant-signature": signature },
			});
			return { status: response.status, body: await response.json() };
		}
		const preview = (at, actorId = 1) => send({
			operation: "crm.schedule.batchWindow", actorId, operatorId: 2, customerIds: [13, 14, 15], scheduledAt: day + "T" + at,
		});
		const generate = (at, campaignId = 5, first = 13, last = 15) => send({
			operation: "crm.campaign.generate", campaignId,
			tables: ["campanhas", "campanhas_clientes", "clientes", "operadores", "excecoes", "excecoes_cidade", "excecoes_estado", "excecoes_segmentos"],
			statements: [
				{ sql: "UPDATE campanhas SET GERADO_LISTA='SIM' WHERE CODIGO=? AND GERADO_LISTA='NAO'", params: [campaignId], expectAffectedRows: 1 },
				{ sql: "INSERT INTO campanhas_clientes (CLIENTE,CAMPANHA,DT_AGENDAMENTO,CONCLUIDO,OPERADOR) SELECT c.CODIGO,?,?,'NAO',? FROM clientes c WHERE c.CODIGO BETWEEN ? AND ? ORDER BY c.CODIGO LIMIT 2001",
					params: [campaignId, day + " " + at, 2, first, last], expectAffectedRows: last - first + 1 },
			],
		});
		const progress = async () => (await admin.query(`SELECT GERADO_LISTA,
			(SELECT COUNT(*) FROM campanhas_clientes WHERE CAMPANHA=5) AS count FROM campanhas WHERE CODIGO=5`))[0][0];
		const blocked = { status: 409, body: { code: "TENANT_SCHEDULE_WINDOW_BLOCKED", outcome: "NOT_COMMITTED" } };
		assert.equal((await preview("11:00:00", 2)).status, 403);
		assert.deepEqual((await preview("10:00:00")).body.data, {
			enabled: true, allowed: false, reason: "CUSTOMER_HOURS", offsets: [-2, -1, 0], nextAt: day + "T11:00:00",
		});
		assert.deepEqual(await generate("10:00:00"), blocked);
		assert.equal((await preview("11:00:00")).body.data.allowed, true);
		await admin.query("UPDATE clientes SET ESTADO=NULL WHERE CODIGO=14");
		const fallback = (await preview("11:00:00")).body.data;
		assert.equal(fallback.allowed, true);
		assert.equal(fallback.fallbackCount, 1);
		assert.deepEqual(fallback.offsets, [-1, 0]);
		await admin.query("UPDATE clientes SET ESTADO='AC' WHERE CODIGO=14");
		await admin.query("INSERT INTO campanhas_clientes (CLIENTE,CAMPANHA,DT_AGENDAMENTO,CONCLUIDO,OPERADOR) VALUES(12,4,?,'NAO',2)", [day + " 11:00:00"]);
		const full = (await preview("11:00:00")).body.data;
		assert.equal(full.reason, "DAILY_LIMIT");
		const afterHoliday = new Date(day + "T11:00:00Z");
		afterHoliday.setUTCDate(afterHoliday.getUTCDate() + 2);
		assert.equal(full.nextAt, afterHoliday.toISOString().slice(0, 19));
		assert.deepEqual(await generate("11:15:00"), blocked);
		await admin.query("UPDATE parametros SET LIMITE_AGENDAMENTO_DIA=6");
		assert.equal((await preview("11:00:00")).body.data.reason, "OCCUPIED");
		assert.deepEqual(await generate("11:00:00"), blocked);
		assert.deepEqual(await progress(), { GERADO_LISTA: "NAO", count: 0 });
		assert.deepEqual(await generate("11:15:00"), {
			status: 200, body: { data: [{ affectedRows: 1 }, { affectedRows: 3 }] },
		});
		assert.deepEqual(await progress(), { GERADO_LISTA: "SIM", count: 3 });

		await admin.query("INSERT INTO campanhas VALUES (6,'NAO'); UPDATE parametros SET LIMITE_AGENDAMENTO_DIA=2005");
		const fullBatch = Array.from({ length: 2000 }, (_, i) => [i + 20, "SIM", i % 2 ? "AC" : "AM"]);
		await admin.query("INSERT INTO clientes(CODIGO,ATIVO,ESTADO) VALUES ?", [fullBatch]);
		assert.deepEqual((await send({
			operation: "crm.schedule.batchWindow", actorId: 1, operatorId: 2,
			customerIds: fullBatch.map(row => row[0]), scheduledAt: day + "T15:00:00",
		})).body.data, { enabled: true, allowed: true, reason: null, nextAt: null, offsets: [-2, -1] });
		assert.deepEqual(await generate("15:00:00", 6, 20, 2019), {
			status: 200, body: { data: [{ affectedRows: 1 }, { affectedRows: 2000 }] },
		});
		assert.equal((await admin.query("SELECT COUNT(*) AS n FROM campanhas_clientes WHERE CAMPANHA=6"))[0][0].n, 2000);
	} finally {
		server.closeAllConnections();
		server.close();
	}
}
