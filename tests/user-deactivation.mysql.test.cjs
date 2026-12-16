const assert = require("node:assert/strict");
const { randomUUID, createHmac } = require("node:crypto");
const express = require("express");
const { createTenantTransactionsRouter } = require("../dist/controllers/tenant-transactions.controller");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const mysql = require("mysql2/promise");
const { TenantDatabase } = require("../dist/tenant-database/tenant-database");
const { runDeactivation, deactivationTables } = require("../dist/tenant-database/user-deactivation");
const { parseDeactivation, deactivationOperation } = require("../dist/tenant-database/user-deactivation-contract");
const ports = require("./isolated-mysql-ports.cjs")("TENANT_MYSQL_PORTS", [13355, 13385]);

for (const port of ports) test(`deactivation preserves other agendas and handles reservations on MySQL port ${port}`, {
  skip: process.env.RUN_TENANT_MYSQL_TESTS !== "true",
}, async t => {
  const server = { host: "127.0.0.1", port, user: "root", password: "" };
  const admin = await mysql.createConnection({ ...server, multipleStatements: true });
  const database = "deactivation_fixture_" + process.pid + "_" + port;
  const db = new TenantDatabase(async tenant => ({ ...server, tenant, database }));
  t.after(async () => {
    await db.close();
    await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await admin.end();
  });
  await admin.query(`
    CREATE DATABASE \`${database}\` DEFAULT CHARACTER SET utf8mb4; USE \`${database}\`;
    CREATE TABLE operadores (CODIGO INT PRIMARY KEY, NOME VARCHAR(50), ATIVO CHAR(3), NIVEL VARCHAR(10)) ENGINE=InnoDB;
    CREATE TABLE clientes (CODIGO INT PRIMARY KEY, RAZAO VARCHAR(80), COD_ERP VARCHAR(20), OPERADOR INT, ATIVO CHAR(3)) ENGINE=InnoDB;
    CREATE TABLE campanhas (CODIGO INT PRIMARY KEY, NOME VARCHAR(50)) ENGINE=InnoDB;
    CREATE TABLE campanhasxoperadores (CAMPANHA INT, OPERADOR INT, PRIMARY KEY (CAMPANHA,OPERADOR)) ENGINE=InnoDB;
    CREATE TABLE campanhas_clientes (
      CODIGO INT PRIMARY KEY, CLIENTE INT, CAMPANHA INT, OPERADOR INT, OPERADOR_LIGACAO INT,
      CONCLUIDO CHAR(3), RESULTADO INT, FIDELIZA CHAR(1), AGENDA INT, DT_AGENDAMENTO DATETIME,
      DATA_HORA_FIM DATETIME, KEY (OPERADOR), KEY (OPERADOR_LIGACAO)
    ) ENGINE=InnoDB;
    CREATE TABLE historico_cli (CODIGO INT PRIMARY KEY, CC_CODIGO INT, RESULTADO INT, DATAHORA_FIM DATETIME) ENGINE=InnoDB;
    CREATE TABLE fidelizacoes (CODIGO INT PRIMARY KEY, CLIENTE INT, OPERADOR_CRIACAO INT, CC_CODIGO INT, QTDE_FIDELIZAR INT) ENGINE=InnoDB;
    CREATE TABLE parametros (CODIGO INT PRIMARY KEY, ORDERBY VARCHAR(1000), SEQUENCIADEORDENACAO VARCHAR(255), ORDENACAO_APENAS_CIDADE CHAR(1)) ENGINE=InnoDB;
    CREATE TABLE telephony_operator_state (operator_id INT PRIMARY KEY,active_call_id CHAR(36)) ENGINE=InnoDB;
    INSERT INTO operadores VALUES (1,'Admin','SIM','ADMIN'),(7,'Origem','SIM','ATIVO'),(8,'Destino','SIM','ATIVO'),(9,'Outra origem','SIM','ATIVO'),(10,'Outro','SIM','RECEP');
    INSERT INTO clientes VALUES (11,'A','00011',7,'SIM'),(12,'B','00012',7,'SIM'),(13,'C','00013',7,'SIM'),
      (14,'D','00014',7,'NAO'),(15,'E','00015',9,'SIM');
    INSERT INTO campanhas VALUES (50,'Campanha A'),(51,'Campanha B');
    INSERT INTO campanhasxoperadores VALUES (50,8),(51,8),(50,10);
    INSERT INTO campanhas_clientes VALUES
      (101,11,50,7,0,'NAO',0,'S',0,'2026-12-11',NULL),
      (102,11,50,7,7,'SIM',0,'S',0,'2026-12-12',NULL),
      (103,11,51,7,0,'NAO',0,'S',0,'2026-12-13',NULL),
      (104,11,51,9,0,'NAO',0,'S',0,'2026-12-10',NULL),
      (105,12,50,7,7,'SIM',13,'S',0,'2026-11-01','2026-11-01 09:10:00'),
      (106,13,50,7,0,'NAO',0,'S',0,'2026-12-10',NULL),
      (107,15,50,0,9,'SIM',0,NULL,0,'2026-12-12',NULL),
      (108,13,50,7,0,'NAO',0,'S',-200,'2026-12-13',NULL);
    INSERT INTO historico_cli VALUES (401,102,0,NULL),(402,105,13,'2026-11-01 09:10:00'),(403,107,0,NULL);
    INSERT INTO fidelizacoes VALUES (25,11,7,102,5),(26,14,7,NULL,1),(27,12,NULL,105,4),
      (28,11,9,102,3),(29,15,9,107,3);
    INSERT INTO parametros VALUES (1,'cc.ordem','','N');
    ALTER TABLE campanhas_clientes ADD COLUMN ORDEM INT DEFAULT 0, ADD COLUMN DATA_HORA_LIG DATETIME;
    INSERT INTO telephony_operator_state VALUES (7,NULL),(9,NULL);
  `);
  const install = file => admin.query(readFileSync(join(__dirname, "../docs/sql", file), "utf8"));
  await install("crm-user-deactivation.sql");
  await install("20261210-telephony-delphi-reservations.sql");
  await admin.query(`INSERT INTO telephony_queue_reservations
    (schedule_id,operator_id,reservation_id,history_id,original_owner,original_concluded,original_operator_call,original_result,branch,reserved_at)
    VALUES (102,7,?,401,7,'NAO',0,0,'q1',UTC_TIMESTAMP()), (107,9,?,403,0,'NAO',0,0,'q2',UTC_TIMESTAMP())`, [randomUUID(), randomUUID()]);
  const run = (action, args = {}, actorId = 1, operatorId = 7) => {
    const command = parseDeactivation({ operation: deactivationOperation, action, actorId, operatorId, ...args });
    return db.transaction("test", deactivationOperation, deactivationTables, tx => runDeactivation(tx, command));
  };

  await assert.rejects(run("preview", {}, 8), { code: "TENANT_USER_DEACTIVATION_FORBIDDEN" });
  const initial = await run("preview");
  assert.deepEqual(initial.next.map(row => row.id).sort(), [102, 108]);
  assert.deepEqual(initial.review.map(row => row.id).sort(), [101, 103, 106]);
  assert.equal(initial.loyaltyCount, 3);
  const signingKey = "local-test-key".repeat(3);
  const app = express().use(express.json(), createTenantTransactionsRouter(() => db, () => signingKey));
  const http = app.listen(0, "127.0.0.1");
  await new Promise(resolve => http.once("listening", resolve));
  t.after(() => new Promise(resolve => { http.close(resolve); http.closeAllConnections(); }));
  const path = "/api/instances/test/transactions";
  const timestamp = String(Date.now());
  const nonce = randomUUID();
  const body = JSON.stringify({ operation: deactivationOperation, action: "preview", actorId: 1, operatorId: 7 });
  const signature = createHmac("sha256", signingKey).update([timestamp, nonce, path, body].join("\n")).digest("hex");
  const url = "http://127.0.0.1:" + http.address().port + path;
  const headers = { "Content-Type": "application/json", "x-tenant-timestamp": timestamp, "x-tenant-nonce": nonce };
  assert.equal((await fetch(url, { method: "POST", body, headers })).status, 401);
  const response = await fetch(url, { method: "POST", body, headers: { ...headers, "x-tenant-signature": signature } });
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).data, initial);
  assert.equal(initial.customers.length, 4);
  assert.deepEqual(initial.options.map(option => option.id), [8]);
  const command = { operationId: randomUUID(), version: initial.version, decisions: [{ scheduleId: 102, destination: 8 }, { scheduleId: 108, destination: 0 }] };
  await admin.query("UPDATE telephony_queue_reservations SET call_id=?,legacy_state='ended' WHERE schedule_id=102", [randomUUID()]);
  await assert.rejects(run("apply", command), { code: "TENANT_USER_DEACTIVATION_CALL_PENDING" });
  await admin.query("UPDATE telephony_queue_reservations SET call_id=NULL,legacy_state=NULL WHERE schedule_id=102");
  await admin.query("UPDATE campanhas_clientes SET DATA_HORA_LIG='2026-12-12 09:00:00' WHERE CODIGO=102");
  await assert.rejects(run("apply", command), { code: "TENANT_USER_DEACTIVATION_CALL_PENDING" });
  await admin.query("UPDATE campanhas_clientes SET DATA_HORA_LIG=NULL WHERE CODIGO=102");
  await admin.query("UPDATE campanhas_clientes SET DT_AGENDAMENTO='2026-12-27' WHERE CODIGO=103");
  await assert.rejects(run("apply", command), { code: "TENANT_USER_DEACTIVATION_CHANGED" });
  assert.equal((await admin.query("SELECT ATIVO FROM operadores WHERE CODIGO=7"))[0][0].ATIVO, "SIM");
  command.version = (await run("preview")).version;

  await admin.query("UPDATE historico_cli SET RESULTADO=77 WHERE CODIGO=401");
  await assert.rejects(run("apply", command), { code: "TENANT_TELEPHONY_RESERVATION_CHANGED" });
  assert.deepEqual((await admin.query("SELECT CONCLUIDO,OPERADOR_LIGACAO FROM campanhas_clientes WHERE CODIGO=102"))[0][0],
    { CONCLUIDO: "SIM", OPERADOR_LIGACAO: 7 });
  await admin.query("UPDATE historico_cli SET RESULTADO=0 WHERE CODIGO=401");
  const [receipt, concurrentReceipt] = await Promise.all([run("apply", command), run("apply", command)]);
  assert.deepEqual(concurrentReceipt, receipt);
  assert.equal(receipt.pendingReview, 3);
  assert.equal(receipt.erpCustomers.length, 3);
  assert.deepEqual(await run("apply", command), receipt);
  assert.deepEqual((await admin.query("SELECT OPERADOR FROM campanhas_clientes ORDER BY CODIGO"))[0].map(row => row.OPERADOR), [7, 8, 7, 9, 7, 7, 0, 0]);
  assert.deepEqual((await admin.query("SELECT QTDE_FIDELIZAR FROM fidelizacoes ORDER BY CODIGO"))[0].map(row => row.QTDE_FIDELIZAR), [0, 0, 0, 3, 3]);
  assert.deepEqual((await admin.query("SELECT CODIGO FROM historico_cli ORDER BY CODIGO"))[0].map(row => row.CODIGO), [402, 403]);

  const review = await run("review");
  assert.equal(review.cases.length, 1);
  assert.equal(review.erpConfirmed, false);
  const item = review.items[0];
  await run("resolve", { operationId: receipt.operationId, version: item.version, decision: { scheduleId: item.id, destination: 8 } });
  await run("confirmErp", { operationId: receipt.operationId });
  const updated = await run("review", { operationId: receipt.operationId });
  assert.equal(updated.items[0].resolved, true);
  assert.equal(updated.erpConfirmed, true);
  assert.equal(updated.items.filter(row => !row.resolved).length, 2);
  assert.equal((await admin.query("SELECT OPERADOR FROM campanhas_clientes WHERE CODIGO=101"))[0][0].OPERADOR, 8);

  const publicPreview = await run("preview", {}, 1, 9);
  assert.deepEqual(publicPreview.returning, [107]);
  await run("apply", { operationId: randomUUID(), version: publicPreview.version,
    decisions: publicPreview.next.map(row => ({ scheduleId: row.id, destination: 0 })) }, 1, 9);
  assert.deepEqual((await admin.query("SELECT OPERADOR,OPERADOR_LIGACAO,CONCLUIDO FROM campanhas_clientes WHERE CODIGO=107"))[0][0],
    { OPERADOR: 0, OPERADOR_LIGACAO: 0, CONCLUIDO: "NAO" });
});
