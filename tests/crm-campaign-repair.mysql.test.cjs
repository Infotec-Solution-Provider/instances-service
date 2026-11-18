const assert = require("node:assert/strict");
const test = require("node:test");
const { createHmac, randomUUID } = require("node:crypto");
const express = require("express");
const mysql = require("mysql2/promise");
const {
	TenantDatabase,
} = require("../dist/tenant-database/tenant-database.js");
const { repairOperation } = require("../dist/crm-campaign-repair/service.js");
const {
	createTenantTransactionsRouter,
} = require("../dist/controllers/tenant-transactions.controller.js");
const ports = require("./isolated-mysql-ports.cjs")(
	"G36_MYSQL_PORTS",
	[13480, 13555],
);

const schema = [
	"CREATE TABLE operadores (CODIGO INT PRIMARY KEY, ATIVO VARCHAR(3), NIVEL VARCHAR(12))",
	"CREATE TABLE clientes (CODIGO INT PRIMARY KEY, RAZAO VARCHAR(80), COD_UNIDADE INT, OPERADOR INT, ORIGEM INT, AREA1 INT, FONE1 VARCHAR(12), DATA_ULT_COMPRA DATE)",
	"CREATE TABLE parametros (CODIGO INT PRIMARY KEY, INATIVOS_RECENTES INT, INATIVOS_ANTIGOS INT, CARTEIRA_FIXA_OPERADOR CHAR(1))",
	"CREATE TABLE unidades (CODIGO INT PRIMARY KEY, INATIVOS_RECENTES INT, INATIVOS_ANTIGOS INT)",
	"CREATE TABLE campanhas (CODIGO INT PRIMARY KEY, UNIDADE INT, TIPO VARCHAR(10), NOME VARCHAR(80))",
	"CREATE TABLE resultados (CODIGO INT PRIMARY KEY, COD_ACAO INT)",
	"CREATE TABLE fones_campanha_cli (CODIGO INT PRIMARY KEY, CLIENTE INT, FONE VARCHAR(12), KEY (CLIENTE,FONE))",
	`CREATE TABLE campanhas_clientes (
    CODIGO INT AUTO_INCREMENT PRIMARY KEY, CLIENTE INT, CAMPANHA INT, OPERADOR INT,
    AGENDA INT, CONCLUIDO VARCHAR(3), OPERADOR_LIGACAO INT, FIDELIZA CHAR(1),
    DATA_HORA_LIG DATETIME, DATA_HORA_FIM DATETIME, DT_RESULTADO DATE,
    RESULTADO INT DEFAULT 0, DT_AGENDAMENTO DATETIME, FONE1 VARCHAR(12), FONE2 VARCHAR(12),
    FONE3 VARCHAR(12), ORDEM INT, KEY (CLIENTE)
  )`,
	"CREATE TABLE campanhas_clientes_log (CODIGOLOG INT AUTO_INCREMENT PRIMARY KEY, CODIGO INT, OPERADOR INT, CAMPO VARCHAR(12), OLD_VALOR VARCHAR(40), NEW_VALOR VARCHAR(40), MODULO VARCHAR(12))",
	"CREATE TABLE telephony_calls (id INT PRIMARY KEY, schedule_id INT, ended_at DATETIME, KEY (schedule_id))",
	"CREATE TABLE fidelizacoes (codigo INT PRIMARY KEY, cliente INT, cc_codigo INT, qtde_fidelizar INT, KEY (cliente))",
	"CREATE TABLE transferencia_clientes (CODIGO INT PRIMARY KEY, DATA_HORA TIMESTAMP NULL)",
	"CREATE TABLE transferencia_clientes_itens (CODIGO INT, CLIENTE INT, PRIMARY KEY (CODIGO,CLIENTE))",
];

for (const port of ports)
	test(
		`G36 on MySQL ${port}`,
		{
			skip: process.env.RUN_G36_MYSQL_TESTS !== "true",
		},
		async (t) => {
			const destination = {
				host: "127.0.0.1",
				port,
				user: "root",
				password: "",
			};
			const admin = await mysql.createConnection({
				...destination,
				dateStrings: true,
			});
			const database = `g36_test_${process.pid}_${Date.now()}`;
			const db = new TenantDatabase(async (tenant) => ({
				...destination,
				tenant,
				database,
			}));
			const key = randomUUID();
			const app = express();
			app.use(express.json());
			app.use(
				createTenantTransactionsRouter(
					() => db,
					() => key,
				),
			);
			const server = app.listen(0, "127.0.0.1");
			await new Promise((resolve) => server.once("listening", resolve));
			const path = "/api/instances/test-crm/transactions";
			const run = async (routine, customerId, revision, actorId = 1) => {
				const timestamp = String(Date.now()),
					nonce = randomUUID();
				const body = JSON.stringify({
					operation: repairOperation,
					routine,
					customerId,
					revision,
					actorId,
				});
				const signature = createHmac("sha256", key)
					.update(`${timestamp}\n${nonce}\n${path}\n${body}`)
					.digest("hex");
				const response = await fetch(
					`http://127.0.0.1:${server.address().port}${path}`,
					{
						method: "POST",
						body,
						headers: {
							"Content-Type": "application/json",
							"x-tenant-timestamp": timestamp,
							"x-tenant-nonce": nonce,
							"x-tenant-signature": signature,
						},
					},
				);
				const data = await response.json();
				if (!response.ok)
					throw Object.assign(new Error(data.code), data);
				return data.data;
			};
			try {
				await admin.query(`CREATE DATABASE ${database}`);
				await admin.query(`USE ${database}`);
				for (const ddl of schema)
					await admin.query(`${ddl} ENGINE=InnoDB`);
				await admin.query(
					"INSERT INTO operadores VALUES (1,'SIM','ADMIN'),(2,'SIM','ATIVO'),(3,'SIM','ATIVO')",
				);
				await admin.query(
					"INSERT INTO parametros VALUES (1,30,90,'N')",
				);
				await admin.query(
					"INSERT INTO unidades VALUES (1,10,20),(2,30,90)",
				);
				await admin.query(
					"INSERT INTO campanhas VALUES (10,1,'PROSPE','Prospecção'),(11,1,'ATIVOS','Ativos'),(12,1,'INAT_A','Inativos'),(20,2,'PROSPE','Prospecção 2'),(22,2,'INAT_A','Inativos 2')",
				);
				await admin.query(
					"INSERT INTO resultados VALUES (0,0),(-10,0),(5,6)",
				);
				await admin.query(`INSERT INTO clientes VALUES
      (1,'Sem histórico',1,2,3,11,'12345678',NULL),
      (2,'Reclassificar',1,2,0,11,'12345678',DATE_SUB(CURRENT_DATE,INTERVAL 25 DAY)),
      (3,'Fidelizado',1,2,0,11,'12345678',NULL),
      (4,'Excluído',1,2,0,11,'12345678',NULL)`);
				await admin.query(`INSERT INTO campanhas_clientes
      (CODIGO,CLIENTE,CAMPANHA,OPERADOR,AGENDA,CONCLUIDO,OPERADOR_LIGACAO,DATA_HORA_LIG,RESULTADO) VALUES
      (101,2,20,2,1,'NAO',NULL,NULL,0),(102,3,10,2,1,'NAO',NULL,NULL,0),
      (103,3,10,3,1,'SIM',3,'2025-01-01 10:00:00',0),
      (104,4,10,2,1,'SIM',2,'2025-01-01 10:00:00',5),
      (105,3,10,2,-250,'NAO',NULL,NULL,0)`);
				await admin.query(
					"INSERT INTO fidelizacoes VALUES (1,3,103,2)",
				);

				await t.test(
					"include honors exclusion, shows a preview and prevents duplicate pending agendas",
					async () => {
						await assert.rejects(run("include", 1, undefined, 2), {
							code: "TENANT_CAMPAIGN_REPAIR_FORBIDDEN",
						});
						assert.deepEqual((await run("include", 4)).issues, [
							"EXCLUDED_RESULT",
						]);
						const preview = await run("include", 1);
						assert.equal(preview.changes[0].to.id, 10);
						const [a, b] = await Promise.allSettled([
							run("include", 1, preview.revision),
							run("include", 1, preview.revision),
						]);
						assert.equal(
							[a, b].filter(
								(result) => result.status === "fulfilled",
							).length,
							1,
						);
						const [rows] = await admin.query(
							"SELECT CAMPANHA,AGENDA,FONE1 FROM campanhas_clientes WHERE CLIENTE=1",
						);
						assert.deepEqual(rows, [
							{ CAMPANHA: 10, AGENDA: -2, FONE1: "1112345678" },
						]);
					},
				);

				await t.test(
					"update preserves destination unit and rejects an active call added after the preview",
					async () => {
						const preview = await run("update", 2);
						assert.deepEqual(preview.issues, []);
						assert.equal(preview.changes[0]?.to.id, 22);
						await admin.query(
							"INSERT INTO telephony_calls VALUES (1,101,NULL)",
						);
						await assert.rejects(
							run("update", 2, preview.revision),
							{ code: "TENANT_CAMPAIGN_REPAIR_CHANGED" },
						);
						await admin.query(
							"UPDATE telephony_calls SET ended_at=NOW() WHERE id=1",
						);
						assert.equal(
							(await run("update", 2, preview.revision)).applied,
							1,
						);
					},
				);

				await t.test(
					"refidelization respects transfers, fixed portfolios and protected agendas",
					async () => {
						await admin.query(
							"UPDATE parametros SET CARTEIRA_FIXA_OPERADOR='S'",
						);
						assert.deepEqual((await run("refidelize", 3)).issues, [
							"FIXED_PORTFOLIO",
						]);
						await admin.query(
							"UPDATE parametros SET CARTEIRA_FIXA_OPERADOR='N'",
						);
						await admin.query(
							"INSERT INTO transferencia_clientes VALUES (1,'2025-01-03 10:00:00')",
						);
						await admin.query(
							"INSERT INTO transferencia_clientes_itens VALUES (1,3)",
						);
						assert.deepEqual(
							(await run("refidelize", 3)).fidelityChanges.map(
								(change) => change.kind,
							),
							["lost"],
						);
						await admin.query(
							"DELETE FROM transferencia_clientes_itens WHERE CODIGO=1",
						);
						const preview = await run("refidelize", 3);
						assert.deepEqual(
							preview.fidelityChanges.map(
								(change) => change.kind,
							),
							["reassign", "lost"],
						);
						assert.equal(
							(await run("refidelize", 3, preview.revision))
								.applied,
							2,
						);
						const [rows] = await admin.query(
							"SELECT OPERADOR,FIDELIZA,RESULTADO,DT_RESULTADO FROM campanhas_clientes WHERE CLIENTE=3 ORDER BY CODIGO",
						);
						assert.deepEqual(rows, [
							{
								OPERADOR: 3,
								FIDELIZA: "S",
								RESULTADO: 0,
								DT_RESULTADO: null,
							},
							{
								OPERADOR: 3,
								FIDELIZA: null,
								RESULTADO: -10,
								DT_RESULTADO: "2025-01-01",
							},
							{
								OPERADOR: 2,
								FIDELIZA: null,
								RESULTADO: 0,
								DT_RESULTADO: null,
							},
						]);
						const [audit] = await admin.query(
							"SELECT OPERADOR,CAMPO FROM campanhas_clientes_log ORDER BY CODIGOLOG",
						);
						assert.deepEqual(
							audit.map((row) => row.CAMPO),
							["CAMPANHA", "CAMPANHA", "FIDELIZA", "RESULTADO"],
						);
						assert.ok(audit.every((row) => row.OPERADOR === 1));
					},
				);
			} finally {
				server.closeAllConnections();
				await new Promise((resolve) => server.close(resolve));
				await db.close();
				await admin.query(`DROP DATABASE IF EXISTS ${database}`);
				await admin.end();
			}
		},
	);
