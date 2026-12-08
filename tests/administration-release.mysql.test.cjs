const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const mysql = require("mysql2/promise");
const { TenantDatabase } = require("../dist/tenant-database/tenant-database");
const {
	administrationActionsOperation,
	administrationActionTables,
	parseAdministrationAction,
	runAdministrationAction,
} = require("../dist/tenant-database/administration-actions");

test(
	"G22 previsualizes and executes against an isolated CRM; versions, sector, audit and history are enforced",
	{
		skip: process.env.RUN_TENANT_MYSQL_TESTS !== "true",
	},
	async (t) => {
		const [port] = require("./isolated-mysql-ports.cjs")(
			"TENANT_MYSQL_PORTS",
			[13318],
		);
		const server = { host: "127.0.0.1", port, user: "root", password: "" };
		const admin = await mysql.createConnection({
			...server,
			multipleStatements: true,
		});
		const database = `g22_fixture_${process.pid}_${Date.now()}`;
		const db = new TenantDatabase(async (tenant) => ({
			...server,
			tenant,
			database,
		}));
		t.after(async () => {
			await db.close();
			await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
			await admin.end();
		});
		await admin.query(`CREATE DATABASE \`${database}\` DEFAULT CHARACTER SET utf8mb4; USE \`${database}\`;
		CREATE TABLE operadores (CODIGO INT PRIMARY KEY,NOME VARCHAR(80),ATIVO CHAR(3),NIVEL VARCHAR(15),SETOR INT) ENGINE=InnoDB;
		CREATE TABLE clientes (CODIGO INT PRIMARY KEY,RAZAO VARCHAR(80),OPERADOR INT,COD_CAMPANHA INT,SETOR INT) ENGINE=InnoDB;
		CREATE TABLE campanhas_clientes (
			CODIGO INT PRIMARY KEY,CLIENTE INT,CAMPANHA INT,OPERADOR INT,CONCLUIDO CHAR(3),FIDELIZA CHAR(1),
			DT_AGENDAMENTO DATETIME,DATA_HORA_LIG DATETIME,DATA_HORA_FIM DATETIME,AGENDA INT,INDEX (CLIENTE)
		) ENGINE=InnoDB;
		CREATE TABLE fidelizacoes (
			CODIGO INT PRIMARY KEY,CLIENTE INT,OPERADOR_CRIACAO INT,CC_CODIGO INT,QTDE_FIDELIZAR INT,INDEX (CLIENTE)
		) ENGINE=InnoDB;
		INSERT INTO operadores VALUES (0,'Agenda publica','NAO','ATIVO',1),(7,'Admin','SIM','ADMIN',1),(8,'Operator','SIM','ATIVO',1),(9,'Admin 2','SIM','ADMIN',1);
		INSERT INTO clientes VALUES
			(11,'Cliente A',8,50,1),(12,'Cliente B',8,51,2),(13,'Cliente C',8,50,1),
			(14,'Sem fidelização',8,50,1),(15,'Sem agenda pendente',8,50,1),(16,'Saldo zerado',8,50,1);
		INSERT INTO campanhas_clientes VALUES
			(101,11,50,8,'NAO','S','2026-12-10',NULL,NULL,0),
			(102,11,51,8,'NAO',NULL,'2026-12-10',NULL,NULL,0),
			(103,11,50,8,'SIM','S','2026-12-01','2026-12-01 12:00:00','2026-12-01 12:10:00',0),
			(104,11,51,8,'NAO','S','2026-12-10',NULL,NULL,-100),
			(105,13,50,8,'NAO','S','2026-12-10',NULL,NULL,0),
			(106,11,51,-2,'NAO','N','2026-11-30',NULL,NULL,-260),
			(107,11,50,0,'NAO','S','2026-12-10',NULL,NULL,0),
			(108,13,51,NULL,'NAO',NULL,'2026-12-10',NULL,NULL,0),
			(109,14,50,8,'NAO','S','2026-12-10',NULL,NULL,0),
			(110,15,50,8,'SIM','S','2026-11-30','2026-11-30 12:00:00','2026-11-30 12:10:00',0),
			(111,16,50,8,'NAO','N','2026-12-10',NULL,NULL,0);
		INSERT INTO fidelizacoes VALUES
			(1,11,8,103,3),(2,11,8,103,2),(3,13,8,105,4),(4,15,8,110,2),(5,16,8,111,0);
	`);
		const run = (action, args, actorId = 7) => {
			const command = parseAdministrationAction({
				operation: administrationActionsOperation,
				actorId,
				kind: "release",
				action,
				...args,
			});
			return db.transaction(
				"nunes",
				administrationActionsOperation,
				administrationActionTables(command),
				(tx) => runAdministrationAction(tx, command),
			);
		};

		const unavailable = await run("preview", { customerIds: [11] });
		assert.equal(unavailable.executionAvailable, false);
		assert.match(unavailable.blockedReason, /registro de operações/);
		await admin.query(
			readFileSync(
				join(__dirname, "../docs/sql/crm-administration-actions.sql"),
				"utf8",
			),
		);
		await assert.rejects(run("preview", { customerIds: [12] }), {
			code: "TENANT_ADMINISTRATION_SELECTION_CHANGED",
		});
		await assert.rejects(run("preview", { customerIds: [11] }, 8), {
			code: "TENANT_ADMINISTRATION_FORBIDDEN",
		});

		for (const [customerId, reason] of [
			[14, /sem registro de fidelização/],
			[15, /sem agenda pendente/],
		]) {
			const customerIds = [11, customerId];
			const ineligible = await run("preview", { customerIds });
			assert.equal(ineligible.executionAvailable, false);
			assert.match(ineligible.blockedReason, reason);
			await assert.rejects(
				run("apply", {
					customerIds,
					operationId: randomUUID(),
					version: ineligible.version,
				}),
				{ code: "TENANT_ADMINISTRATION_ACTION_UNAVAILABLE" },
			);
		}

		const review = await run("preview", { customerIds: [11, 13] });
		assert.equal(review.executionAvailable, true);
		assert.deepEqual(
			review.effects.schedules.map((row) => row.CODIGO),
			["101", "102", "104", "105", "106", "108"],
		);
		assert.deepEqual(
			review.effects.loyalties.map((row) => row.CODIGO),
			["2", "3"],
		);
		const apply = {
			operationId: randomUUID(),
			version: review.version,
			customerIds: [13, 11],
		};
		await admin.query(
			"UPDATE campanhas_clientes SET DATA_HORA_LIG='2026-12-07 10:00:00' WHERE CODIGO=102",
		);
		const ongoing = await run("preview", { customerIds: [11, 13] });
		assert.equal(ongoing.executionAvailable, false);
		assert.match(ongoing.blockedReason, /andamento/);
		await assert.rejects(run("apply", apply), {
			code: "TENANT_ADMINISTRATION_SELECTION_CHANGED",
		});
		await assert.rejects(
			run("apply", { ...apply, version: ongoing.version }),
			{ code: "TENANT_ADMINISTRATION_ACTION_UNAVAILABLE" },
		);
		await admin.query(
			"UPDATE campanhas_clientes SET DATA_HORA_LIG=NULL WHERE CODIGO=102",
		);

		// A write failure after changing the agendas and counters must roll back the full operation.
		await admin.query(
			"ALTER TABLE crm_administration_actions MODIFY review_json VARCHAR(1) NOT NULL",
		);
		await assert.rejects(run("apply", apply), {
			code: "TENANT_TRANSACTION_QUERY_FAILED",
		});
		const [unchanged] = await admin.query(
			"SELECT QTDE_FIDELIZAR FROM fidelizacoes ORDER BY CODIGO",
		);
		assert.deepEqual(
			unchanged.map((row) => row.QTDE_FIDELIZAR),
			[3, 2, 4, 2, 0],
		);
		const [unchangedSchedules] = await admin.query(
			"SELECT CODIGO,OPERADOR FROM campanhas_clientes WHERE CODIGO IN (101,102,104,105,106,108) ORDER BY CODIGO",
		);
		assert.deepEqual(
			unchangedSchedules.map((row) => Object.values(row)),
			[
				[101, 8],
				[102, 8],
				[104, 8],
				[105, 8],
				[106, -2],
				[108, null],
			],
		);
		assert.deepEqual(
			await run("receipt", { operationId: apply.operationId }),
			{ operationId: apply.operationId, status: "unconfirmed" },
		);
		await admin.query(
			"ALTER TABLE crm_administration_actions MODIFY review_json MEDIUMTEXT NOT NULL",
		);

		const receipt = {
			operationId: apply.operationId,
			status: "applied",
			affected: 2,
		};
		assert.deepEqual(await run("apply", apply), receipt);
		assert.deepEqual(
			await run("apply", { ...apply, customerIds: [11, 13] }),
			receipt,
		);
		assert.deepEqual(
			await run("receipt", { operationId: apply.operationId }),
			receipt,
		);
		await assert.rejects(
			run("receipt", { operationId: apply.operationId }, 9),
			{ code: "TENANT_ADMINISTRATION_OPERATION_CONFLICT" },
		);
		const [agendas] = await admin.query(
			"SELECT CODIGO,OPERADOR,FIDELIZA FROM campanhas_clientes ORDER BY CODIGO",
		);
		assert.deepEqual(
			agendas.map((row) => Object.values(row)),
			[
				[101, 0, "S"],
				[102, 0, null],
				[103, 8, "S"],
				[104, 0, "S"],
				[105, 0, "S"],
				[106, 0, "N"],
				[107, 0, "S"],
				[108, 0, null],
				[109, 8, "S"],
				[110, 8, "S"],
				[111, 8, "N"],
			],
		);
		const [counters] = await admin.query(
			"SELECT QTDE_FIDELIZAR FROM fidelizacoes ORDER BY CODIGO",
		);
		assert.deepEqual(
			counters.map((row) => row.QTDE_FIDELIZAR),
			[3, 0, 0, 2, 0],
		);
		const [customers] = await admin.query(
			"SELECT OPERADOR,COD_CAMPANHA FROM clientes ORDER BY CODIGO",
		);
		assert.deepEqual(
			customers.map((row) => Object.values(row)),
			[
				[8, 50],
				[8, 51],
				[8, 50],
				[8, 50],
				[8, 50],
				[8, 50],
			],
		);
		const [audit] = await admin.query(
			"SELECT actor_id,sector_id,operation_kind,affected FROM crm_administration_actions",
		);
		assert.deepEqual(audit, [
			{
				actor_id: 7,
				sector_id: 1,
				operation_kind: "release",
				affected: 2,
			},
		]);
		const repeat = await run("preview", { customerIds: [11] });
		assert.equal(repeat.executionAvailable, false);
		assert.match(repeat.blockedReason, /já está zerado/);
		assert.deepEqual(repeat.effects, { loyalties: [], schedules: [] });

		const customerIds = [16];
		const individual = await run("preview", { customerIds });
		assert.equal(individual.executionAvailable, true);
		assert.deepEqual(individual.effects.loyalties, []);
		assert.deepEqual(
			individual.effects.schedules.map((row) => row.CODIGO),
			["111"],
		);
		const individualOperation = randomUUID();
		assert.deepEqual(
			await run("apply", {
				customerIds,
				operationId: individualOperation,
				version: individual.version,
			}),
			{
				operationId: individualOperation,
				status: "applied",
				affected: 1,
			},
		);
		const [individualSchedule] = await admin.query(
			"SELECT OPERADOR,FIDELIZA FROM campanhas_clientes WHERE CODIGO=111",
		);
		assert.deepEqual(individualSchedule, [{ OPERADOR: 0, FIDELIZA: "N" }]);
	},
);
