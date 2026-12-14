const assert = require("node:assert/strict");
const { createHash, createHmac, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { createServer } = require("node:http");
const test = require("node:test");
const express = require("express");
const mysql = require("mysql2/promise");
const { executeScheduleAction } = require("../dist/crm-schedule/actions");
const { createOdimScheduleActionsRouter, scheduleActionsPath } = require("../dist/controllers/odim-schedule-actions.controller");
const { TenantDatabase } = require("../dist/tenant-database/tenant-database");
const { tenantDatabaseConfig } = require("../dist/tenant-database/config");

test("authorizes only the direct signed schedule writer", async () => {
  const app = express(), key = "b".repeat(64);
  app.use(createOdimScheduleActionsRouter(async ({ actorId }) => {
    assert.equal(actorId, 7);
    return { scheduleId: 1 };
  }, () => key));
  const server = createServer(app).listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const url = `http://127.0.0.1:${server.address().port}${scheduleActionsPath}`;
    const body = JSON.stringify({ actorId: 7 });
    const headers = { "Content-Type": "application/json" };
    assert.equal((await fetch(url, { method: "POST", body, headers })).status, 401);
    const timestamp = String(Date.now()), nonce = randomUUID();
    Object.assign(headers, {
      "x-tenant-timestamp": timestamp, "x-tenant-nonce": nonce,
      "x-tenant-signature": createHmac("sha256", key).update(`${timestamp}\n${nonce}\n${scheduleActionsPath}\n${body}`).digest("hex"),
    });
    assert.equal((await fetch(url, { method: "POST", body, headers: { ...headers, "x-forwarded-for": "127.0.0.1" } })).status, 403);
    assert.deepEqual(await (await fetch(url, { method: "POST", body, headers })).json(), { data: { scheduleId: 1 } });
    assert.deepEqual(await (await fetch(url, { method: "POST", body, headers })).json(),
      { code: "TENANT_SCHEDULE_REPLAY", outcome: "UNKNOWN" });
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

function version(id, date, changed = {}) {
  const snapshot = {
    CLIENTE: "1", CAMPANHA: "3", DT_RESULTADO: null, DT_AGENDAMENTO: date,
    RESULTADO: "0", CONCLUIDO: "NAO", ORDEM: "0", OPERADOR: "0", OPERADOR_LIGACAO: "0",
    DATA_HORA_LIG: null, TELEFONE_LIGADO: "", DATA_HORA_FIM: null, AGENDA: "1",
    FIDELIZA: null, MANUAL: "S", ...changed,
  };
  return createHash("sha256").update(JSON.stringify([id, snapshot])).digest("hex");
}

const port = Number(process.env.ODIM_SCHEDULE_TEST_MYSQL_PORT);
test("ODIM schedules preserve audited trigger effects and roll back unsuccessful commands", { skip: !port }, async () => {
  // Load the reviewed CRM fixture only for the opt-in local database test.
  const fixtureFile = process.env.ODIM_SCHEDULE_TRIGGERS_FILE;
  assert.ok(fixtureFile, "Set ODIM_SCHEDULE_TRIGGERS_FILE to a private copy of the reviewed fixture");
  const raw = require("node:fs").readFileSync(fixtureFile);
  assert.equal(require("node:crypto").createHash("sha256").update(raw).digest("hex"),
    "5de329865ffc07df6d3a304978c2d3b16c3437f547d01c9dbab37ac48c65d53f", "The private fixture differs from the reviewed version");
  const triggers = JSON.parse(raw.toString("utf8"));
  const fixture = `odim_schedule_${process.pid}_${Date.now()}`;
  assert.match(fixture, /^odim_schedule_[0-9_]+$/);
  const options = { host: "127.0.0.1", port, user: "root", password: "" };
  const admin = await mysql.createConnection(options);
  let sql;
  let db;
  try {
    await admin.query(`CREATE DATABASE ${fixture} CHARACTER SET latin1`);
    sql = await mysql.createConnection({ ...options, database: fixture, charset: "latin1_swedish_ci" });
    for (const ddl of [
      "CREATE TABLE operadores (CODIGO INT PRIMARY KEY,LOGIN VARCHAR(20),ATIVO VARCHAR(3),NIVEL VARCHAR(10)) ENGINE=InnoDB",
      "CREATE TABLE clientes (CODIGO INT PRIMARY KEY,ATIVO VARCHAR(3),OPERADOR_LOGIN VARCHAR(20),AREA1 VARCHAR(2),AREA2 VARCHAR(2),AREA3 VARCHAR(2),FONE1 VARCHAR(12),FONE2 VARCHAR(12),FONE3 VARCHAR(12),DESC_FONE1 VARCHAR(30),DESC_FONE2 VARCHAR(30),DESC_FONE3 VARCHAR(30)) ENGINE=InnoDB",
      "CREATE TABLE campanhas (CODIGO INT PRIMARY KEY) ENGINE=InnoDB",
      "CREATE TABLE feriados (CODIGO INT PRIMARY KEY,DATA DATE,KEY (DATA)) ENGINE=InnoDB",
      "CREATE TABLE parametros (CODIGO INT PRIMARY KEY,AGENDA_FERIADO ENUM('SIM','NAO'),GRAVARLOG CHAR(1)) ENGINE=InnoDB",
      "CREATE TABLE propostas (CODIGO INT PRIMARY KEY,LIGACAO INT,KEY (LIGACAO)) ENGINE=InnoDB",
      "CREATE TABLE _log (CODIGO INT PRIMARY KEY,TABELA VARCHAR(50),OPERACAO VARCHAR(50),DATA_HORA DATETIME,OPERADOR INT,CODIGO_PK INT) ENGINE=InnoDB",
      "CREATE TABLE _logdetalhe (CODIGOLOG INT,CAMPO VARCHAR(50),OLD_VALOR VARCHAR(50),NEW_VALOR VARCHAR(50)) ENGINE=InnoDB",
      "CREATE TABLE campanhas_clientes (CODIGO INT AUTO_INCREMENT PRIMARY KEY,CLIENTE INT,CAMPANHA INT,DT_RESULTADO DATE,DT_AGENDAMENTO DATETIME,RESULTADO INT,CONCLUIDO ENUM('SIM','NAO'),ORDEM INT,OPERADOR INT,OPERADOR_LIGACAO INT,DATA_HORA_LIG DATETIME,TELEFONE_LIGADO VARCHAR(12),DATA_HORA_FIM DATETIME,AGENDA INT,FIDELIZA CHAR(1),MANUAL CHAR(1),FONE1 VARCHAR(12),FONE2 VARCHAR(12),FONE3 VARCHAR(12),DESC_FONE1 VARCHAR(30),DESC_FONE2 VARCHAR(30),DESC_FONE3 VARCHAR(30),KEY (CLIENTE)) ENGINE=InnoDB",
      "CREATE TABLE campanhas_clientes_log (CODIGO INT NOT NULL,DATA_HORA TIMESTAMP,OPERADOR INT,CAMPO VARCHAR(255),OLD_VALOR VARCHAR(255),NEW_VALOR VARCHAR(255),MODULO VARCHAR(255),CODIGOLOG INT AUTO_INCREMENT PRIMARY KEY,OPERACAO VARCHAR(20)) ENGINE=InnoDB",
      "CREATE TABLE campanhas_clientes_validade (codigo_campanhaclientes INT PRIMARY KEY,data_validade DATE NOT NULL) ENGINE=InnoDB",
      "CREATE TABLE telephony_schedule_edits (operation_id CHAR(36) PRIMARY KEY,request_hash CHAR(64) NOT NULL,schedule_id INT NOT NULL,actor_id INT NOT NULL,before_json TEXT NOT NULL,after_json TEXT NOT NULL,created_at DATETIME NOT NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8",
      "INSERT INTO operadores VALUES(7,'admin','SIM','ADMIN'),(8,'vendas','SIM','OPERADOR'),(9,'inativo','NAO','OPERADOR')",
      "INSERT INTO clientes VALUES (1,'SIM','admin','51',NULL,NULL,'999999999',NULL,NULL,'Loja',NULL,NULL),(2,'SIM','vendas','51',NULL,NULL,'999999999',NULL,NULL,NULL,NULL,NULL),(3,'SIM',NULL,'51',NULL,NULL,'999999999',NULL,NULL,NULL,NULL,NULL),(4,'SIM',NULL,'51',NULL,NULL,'999999999',NULL,NULL,NULL,NULL,NULL)",
      "INSERT INTO campanhas VALUES (3)",
      "INSERT INTO feriados VALUES (1,'2097-01-04')",
      "INSERT INTO parametros VALUES (1,'NAO','N')",
      "INSERT INTO campanhas_clientes VALUES (10,1,3,NULL,'2097-01-01 10:00:00',0,'NAO',0,0,0,NULL,'',NULL,1,NULL,'S','51999999999','','','Loja',NULL,NULL),(11,4,3,NULL,'2097-01-01 10:00:00',0,'NAO',0,0,0,NULL,'',NULL,1,NULL,'S','','','',NULL,NULL,NULL)",
      "INSERT INTO campanhas_clientes_validade VALUES(11,'2097-05-01')",
    ]) await sql.query(ddl);
    for (const trigger of triggers) {
      await sql.query("SET SESSION sql_mode=?", [trigger.SQL_MODE]);
      assert.match(trigger.TRIGGER_NAME, /^tg_campanhas_clientes(?:_[a-z]+)?$/);
      await sql.query(`CREATE TRIGGER ${trigger.TRIGGER_NAME} ${trigger.ACTION_TIMING} ${trigger.EVENT_MANIPULATION} ON campanhas_clientes FOR EACH ROW ${trigger.ACTION_STATEMENT}`);
    }
    db = new TenantDatabase(async tenant => ({ ...options, tenant, database: fixture, charset: "latin1_swedish_ci" }),
      { ...tenantDatabaseConfig({}), transactionMs: 30000 });
    const run = body => executeScheduleAction(db, body);
    const create = { action: "CREATE", operationId: randomUUID(), actorId: 7,
      customerId: 2, operatorId: 8, campaignId: 3, scheduledAt: "2097-01-02T10:00:00" };
    const edit = { action: "RESCHEDULE", operationId: randomUUID(), actorId: 7,
      scheduleId: 10, version: version(10, "2097-01-01 10:00:00"), scheduledAt: "2097-01-03T10:00:00" };
    await assert.rejects(run({ ...create, actorId: 8 }), { code: "TENANT_SCHEDULE_FORBIDDEN" });
    await assert.rejects(run({ ...create, scheduledAt: "2097-01-04T10:00:00" }), { code: "TENANT_SCHEDULE_HOLIDAY_BLOCKED" });
    await assert.rejects(run({ ...create, operatorId: 9 }), { code: "TENANT_SCHEDULE_OPERATOR" });
    await assert.rejects(run({ ...create, customerId: 1 }), { code: "TENANT_SCHEDULE_PENDING" });
    await assert.rejects(run({ ...edit, version: "a".repeat(64) }), { code: "TENANT_SCHEDULE_CHANGED" });
    await assert.rejects(run({ ...edit, operatorId: 8 }), { code: "TENANT_SCHEDULE_INVALID" });

    const { scheduleId } = await run(create);
    assert.deepEqual(await run(create), { scheduleId, replayed: true });
    const [[created]] = await sql.query("SELECT CLIENTE,OPERADOR,FONE1,ORDEM FROM campanhas_clientes WHERE CODIGO=?", [scheduleId]);
    assert.deepEqual(Object.values(created), [2, 8, "51999999999", 0]);
    const [[createLog]] = await sql.query("SELECT OPERADOR,OPERACAO,NEW_VALOR FROM campanhas_clientes_log WHERE CODIGO=?", [scheduleId]);
    assert.deepEqual(Object.values(createLog), [8, "INSERCAO", "2097-01-02 10:00:00"]);
    await assert.rejects(run({ ...edit, scheduleId, version: version(scheduleId, "2097-01-02 10:00:00",
      { CLIENTE: "2", OPERADOR: "8", AGENDA: "0" }) }), { code: "TENANT_SCHEDULE_UNSAFE_TO_EDIT" });
    await assert.rejects(run({ ...edit, scheduleId: 11, version: version(11, "2097-01-01 10:00:00",
      { CLIENTE: "4" }) }), { code: "TENANT_SCHEDULE_UNSAFE_TO_EDIT" });
    await sql.query("UPDATE parametros SET GRAVARLOG='S'");
    await assert.rejects(run(edit), { code: "TENANT_SCHEDULE_UNSAFE_TO_EDIT" });
    await sql.query("UPDATE parametros SET GRAVARLOG='N'");
    assert.deepEqual(await run(edit), { scheduleId: 10 });
    assert.deepEqual(await run(edit), { scheduleId: 10, replayed: true });
    const [[editLog]] = await sql.query("SELECT OPERADOR,OPERACAO,OLD_VALOR,NEW_VALOR FROM campanhas_clientes_log WHERE CODIGO=10");
    assert.deepEqual(Object.values(editLog), [0, "EDICAO", "2097-01-01 10:00:00", "2097-01-03 10:00:00"]);
    await assert.rejects(run({ ...edit, scheduledAt: "2097-01-05T10:00:00" }),
      { code: "TENANT_SCHEDULE_OPERATION_REUSED" });

    // A failed receipt must undo the appointment and the AFTER INSERT trigger log.
    await sql.query("ALTER TABLE telephony_schedule_edits MODIFY request_hash CHAR(4) NOT NULL");
    await assert.rejects(run({ ...create, operationId: randomUUID(), customerId: 3 }),
      { code: "TENANT_TRANSACTION_QUERY_FAILED", outcome: "NOT_COMMITTED" });
    await assert.rejects(run({ ...edit, operationId: randomUUID(), version: version(10, "2097-01-03 10:00:00"),
      scheduledAt: "2097-01-05T10:00:00" }), { code: "TENANT_TRANSACTION_QUERY_FAILED", outcome: "NOT_COMMITTED" });
    const [[counts]] = await sql.query("SELECT (SELECT COUNT(*) FROM campanhas_clientes WHERE CLIENTE=3) AS schedule, (SELECT COUNT(*) FROM campanhas_clientes_log WHERE OPERACAO='INSERCAO') AS log");
    assert.deepEqual(Object.values(counts), [0, 1]);
    const [[rolledBackEdit]] = await sql.query("SELECT (SELECT CAST(DT_AGENDAMENTO AS CHAR) FROM campanhas_clientes WHERE CODIGO=10) AS date,(SELECT COUNT(*) FROM campanhas_clientes_log WHERE CODIGO=10) AS logs");
    assert.deepEqual(Object.values(rolledBackEdit), ["2097-01-03 10:00:00", 1]);
    await sql.query("ALTER TABLE telephony_schedule_edits MODIFY request_hash CHAR(64) NOT NULL");
    const unassigned = await run({ ...create, operationId: randomUUID(), customerId: 3, operatorId: 0 });
    const [[unassignedLog]] = await sql.query("SELECT OPERADOR FROM campanhas_clientes_log WHERE CODIGO=?", [unassigned.scheduleId]);
    assert.equal(unassignedLog.OPERADOR, 0);
    assert.deepEqual(await run({ ...edit, operationId: randomUUID(), scheduleId: unassigned.scheduleId,
      version: version(unassigned.scheduleId, "2097-01-02 10:00:00", { CLIENTE: "3", AGENDA: "0" }) }),
      { scheduleId: unassigned.scheduleId });
    await sql.query("DROP TRIGGER tg_campanhas_clientes_new");
    await assert.rejects(run({ ...create, operationId: randomUUID(), customerId: 3 }),
      { code: "TENANT_SCHEDULE_UNREVIEWED_TRIGGERS" });
  } finally {
    await db?.close();
    await sql?.end();
    await admin.query(`DROP DATABASE IF EXISTS ${fixture}`);
    await admin.end();
  }
});
