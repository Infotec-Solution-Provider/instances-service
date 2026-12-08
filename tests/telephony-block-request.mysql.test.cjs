const assert = require("node:assert/strict");
const { createHmac, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { createServer } = require("node:http");
const test = require("node:test");
const express = require("express");
const mysql = require("mysql2/promise");
const { TenantDatabase } = require("../dist/tenant-database/tenant-database");
const {
	createTenantTransactionsRouter,
} = require("../dist/controllers/tenant-transactions.controller");

const secret = "isolated-finalization-v1-transaction-key";
const endpoint = "/api/instances/fixture/transactions";
const finishTables = [
	"campanhas_clientes",
	"historico_cli",
	"telephony_schedule_finishes",
	"resultados",
	"operadores",
];

function finishBatch(scheduleId, resultId, approval) {
	const operationId = randomUUID();
	return {
		operation: "telephony.schedule.finish",
		scheduleId,
		...(approval === undefined ? {} : { blockApprovalRequired: approval }),
		tables: finishTables,
		statements: [
			{
				sql: "UPDATE campanhas_clientes SET RESULTADO=?,CONCLUIDO='SIM' WHERE CODIGO=? AND CONCLUIDO='NAO'",
				params: [resultId, scheduleId],
				expectAffectedRows: 1,
			},
			{
				sql: "INSERT INTO historico_cli (CC_CODIGO,RESULTADO) VALUES (?,?)",
				params: [scheduleId, resultId],
				expectAffectedRows: 1,
			},
			{
				sql: "INSERT INTO telephony_schedule_finishes (operation_id,schedule_id) VALUES (?,?)",
				params: [operationId, scheduleId],
				expectAffectedRows: 1,
			},
		],
	};
}

test(
	"G23 V1 finalization queues a blocking request in the same signed CRM transaction",
	{ skip: process.env.RUN_TENANT_MYSQL_TESTS !== "true" },
	async (t) => {
		const [port] = require("./isolated-mysql-ports.cjs")(
			"TENANT_MYSQL_PORTS",
			[13318],
		);
		const connection = {
			host: "127.0.0.1",
			port,
			user: "root",
			password: "",
		};
		const admin = await mysql.createConnection({
			...connection,
			multipleStatements: true,
		});
		const database = `g23_v1_finish_fixture_${process.pid}_${Date.now()}`;
		const tenant = new TenantDatabase(async (instance) => ({
			...connection,
			tenant: instance,
			database,
		}));
		t.after(async () => {
			await tenant.close();
			await admin.query(`DROP DATABASE IF EXISTS ${database}`);
			await admin.end();
		});
		await admin.query(`
			CREATE DATABASE ${database};
			USE ${database};
			CREATE TABLE operadores (CODIGO INT PRIMARY KEY) ENGINE=InnoDB;
			CREATE TABLE clientes (CODIGO INT PRIMARY KEY,ATIVO CHAR(3)) ENGINE=InnoDB;
			CREATE TABLE parametros (CODIGO INT PRIMARY KEY) ENGINE=InnoDB;
			CREATE TABLE campanhas_clientes (
				CODIGO INT PRIMARY KEY, CLIENTE INT, RESULTADO INT, CONCLUIDO CHAR(3)
			) ENGINE=InnoDB;
			CREATE TABLE resultados (CODIGO INT PRIMARY KEY,COD_ACAO INT) ENGINE=InnoDB;
			CREATE TABLE historico_cli (
				CODIGO INT AUTO_INCREMENT PRIMARY KEY,CC_CODIGO INT,RESULTADO INT
			) ENGINE=InnoDB;
			CREATE TABLE telephony_schedule_finishes (
				operation_id CHAR(36) PRIMARY KEY,schedule_id INT
			) ENGINE=InnoDB;
			CREATE TABLE cliente_bloqueado (
				CODIGO INT AUTO_INCREMENT PRIMARY KEY,CODIGO_CAMPANHA_CLIENTE INT,
				BLOQUEADO CHAR(1), INDEX (CODIGO_CAMPANHA_CLIENTE)
			) ENGINE=InnoDB;
			INSERT INTO clientes VALUES (17,'SIM');
			INSERT INTO parametros VALUES (1);
			INSERT INTO resultados VALUES (60,6), (6,0);
		`);
		for (let id = 41; id <= 53; id++)
			await admin.execute(
				"INSERT INTO campanhas_clientes VALUES (?,17,0,'NAO')",
				[id],
			);

		const app = express();
		app.use(express.json());
		app.use(
			createTenantTransactionsRouter(
				() => tenant,
				() => secret,
			),
		);
		const server = createServer(app);
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		t.after(
			() =>
				new Promise((resolve) => {
					server.close(resolve);
					server.closeAllConnections();
				}),
		);
		const url = `http://127.0.0.1:${server.address().port}${endpoint}`;
		const post = async (input) => {
			const body = JSON.stringify(input);
			const nonce = randomUUID();
			const timestamp = String(Date.now());
			const signature = createHmac("sha256", secret)
				.update(`${timestamp}\n${nonce}\n${endpoint}\n${body}`)
				.digest("hex");
			const response = await fetch(url, {
				method: "POST",
				body,
				headers: {
					"content-type": "application/json",
					"x-tenant-timestamp": timestamp,
					"x-tenant-nonce": nonce,
					"x-tenant-signature": signature,
				},
			});
			return { status: response.status, body: await response.json() };
		};
		const count = async (sql, id) => {
			const [[row]] = await admin.execute(sql, [id]);
			return row.total;
		};
		const pending = (id) =>
			count(
				"SELECT COUNT(*) AS total FROM cliente_bloqueado WHERE CODIGO_CAMPANHA_CLIENTE=? AND BLOQUEADO='N'",
				id,
			);
		const ok = {
			status: 200,
			body: {
				data: Array.from({ length: 3 }, () => ({ affectedRows: 1 })),
			},
		};
		const modeChanged = {
			status: 409,
			body: {
				code: "TENANT_TELEPHONY_BLOCK_MODE_CHANGED",
				outcome: "NOT_COMMITTED",
			},
		};
		const assertNotFinished = async (id) => {
			const [[row]] = await admin.execute(
				"SELECT RESULTADO,CONCLUIDO FROM campanhas_clientes WHERE CODIGO=?",
				[id],
			);
			assert.deepEqual(row, { RESULTADO: 0, CONCLUIDO: "NAO" });
			assert.equal(
				await count(
					"SELECT COUNT(*) AS total FROM historico_cli WHERE CC_CODIGO=?",
					id,
				),
				0,
			);
			assert.equal(
				await count(
					"SELECT COUNT(*) AS total FROM telephony_schedule_finishes WHERE schedule_id=?",
					id,
				),
				0,
			);
		};

		assert.deepEqual(await post(finishBatch(41, 60)), ok);
		assert.equal(await pending(41), 0);
		assert.deepEqual(await post(finishBatch(42, 60, false)), ok);
		assert.equal(await pending(42), 0);

		await admin.query(
			"ALTER TABLE parametros ADD HABILITAR_CLIENTES_BLOQUEADOS CHAR(1) NOT NULL DEFAULT 'N'",
		);
		assert.deepEqual(await post(finishBatch(43, 60, true)), modeChanged);
		await assertNotFinished(43);
		assert.deepEqual(await post(finishBatch(44, 60, false)), ok);
		assert.equal(await pending(44), 0);

		await admin.query(
			"UPDATE parametros SET HABILITAR_CLIENTES_BLOQUEADOS='S'",
		);
		assert.deepEqual(await post(finishBatch(45, 60, false)), modeChanged);
		await assertNotFinished(45);
		assert.deepEqual(await post(finishBatch(46, 6, false)), modeChanged);
		await assertNotFinished(46);
		assert.deepEqual(await post(finishBatch(46, 6)), ok);
		assert.equal(await pending(46), 0);
		assert.deepEqual(await post(finishBatch(46, 60, "true")), {
			status: 400,
			body: {
				code: "TENANT_TRANSACTION_INVALID_REQUEST",
				outcome: "NOT_COMMITTED",
			},
		});
		assert.deepEqual(
			await post({
				...finishBatch(46, 60, true),
				operation: "telephony.schedule.edit",
			}),
			{
				status: 400,
				body: {
					code: "TENANT_TRANSACTION_INVALID_REQUEST",
					outcome: "NOT_COMMITTED",
				},
			},
		);

		const submitted = finishBatch(47, 60, true);
		assert.deepEqual(await post(submitted), ok);
		assert.deepEqual(await post(submitted), {
			status: 409,
			body: {
				code: "TENANT_TRANSACTION_AFFECTED_ROWS",
				outcome: "NOT_COMMITTED",
			},
		});
		assert.equal(await pending(47), 1);
		assert.equal(
			await count(
				"SELECT COUNT(*) AS total FROM historico_cli WHERE CC_CODIGO=?",
				47,
			),
			1,
		);
		assert.equal(
			await count(
				"SELECT COUNT(*) AS total FROM telephony_schedule_finishes WHERE schedule_id=?",
				47,
			),
			1,
		);

		await admin.execute(
			"INSERT INTO cliente_bloqueado (CODIGO_CAMPANHA_CLIENTE,BLOQUEADO) VALUES (?,'N')",
			[48],
		);
		assert.deepEqual(await post(finishBatch(48, 60)), ok);
		assert.equal(await pending(48), 1);
		assert.deepEqual(
			await Promise.all([
				post(finishBatch(49, 60)),
				post(finishBatch(50, 60, true)),
			]),
			[ok, ok],
		);
		assert.equal(await pending(49), 1);
		assert.equal(await pending(50), 1);

		await admin.query(`
			CREATE TRIGGER unexpected_block_write AFTER INSERT ON cliente_bloqueado FOR EACH ROW
			UPDATE clientes SET ATIVO='NAO' WHERE CODIGO=17
		`);
		assert.deepEqual(await post(finishBatch(51, 60, true)), {
			status: 503,
			body: {
				code: "TENANT_TRANSACTION_UNREVIEWED_TRIGGERS",
				outcome: "NOT_COMMITTED",
			},
		});
		await assertNotFinished(51);
		assert.equal(await pending(51), 0);

		await admin.query(
			"DROP TRIGGER unexpected_block_write; DROP TABLE cliente_bloqueado",
		);
		assert.deepEqual(await post(finishBatch(52, 60, true)), {
			status: 503,
			body: {
				code: "TENANT_TRANSACTION_QUERY_FAILED",
				outcome: "NOT_COMMITTED",
			},
		});
		await assertNotFinished(52);
		await admin.query(
			"UPDATE parametros SET HABILITAR_CLIENTES_BLOQUEADOS='N'",
		);
		assert.deepEqual(await post(finishBatch(53, 60, false)), ok);
		const [[customer]] = await admin.query(
			"SELECT ATIVO FROM clientes WHERE CODIGO=17",
		);
		assert.deepEqual(customer, { ATIVO: "SIM" });
	},
);
