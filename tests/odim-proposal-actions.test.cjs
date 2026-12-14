const assert = require("node:assert/strict");
const { createHash, createHmac, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { createServer } = require("node:http");
const test = require("node:test");
const express = require("express");
const mysql = require("mysql2/promise");
const { executeProposalAction } = require("../dist/crm-proposals/actions");
const { createOdimProposalActionsRouter, proposalActionsPath } = require("../dist/controllers/odim-proposal-actions.controller");
const { TenantDatabase } = require("../dist/tenant-database/tenant-database");
const { tenantDatabaseConfig } = require("../dist/tenant-database/config");

const version = (id, value, revision = 0) =>
  createHash("sha256").update(JSON.stringify(["odim", id, id + 100, value, "ATIVA", 0, revision])).digest("hex");
const input = (proposalId, values = {}) => ({
  actorId: 7, proposalId, operationId: randomUUID(), version: version(proposalId, "100.25"),
  action: "UPDATE", value: "120.75", reason: "Revisão comercial", ...values,
});

test("requires trusted loopback, a signed command, and a fresh nonce", async () => {
  const key = "a".repeat(64);
  const app = express();
  let calls = 0;
  app.use(createOdimProposalActionsRouter(async (body) => {
    assert.equal(body.actorId, 7);
    calls++;
    return { applied: true };
  }, () => key));
  const server = createServer(app).listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const url = `http://127.0.0.1:${server.address().port}${proposalActionsPath}`;
    const options = { method: "POST", body: JSON.stringify(input(1)), headers: { "Content-Type": "application/json" } };
    assert.equal((await fetch(url, options)).status, 401);
    const timestamp = String(Date.now()), nonce = randomUUID();
    Object.assign(options.headers, {
      "x-tenant-timestamp": timestamp,
      "x-tenant-nonce": nonce,
      "x-tenant-signature": createHmac("sha256", key)
        .update(`${timestamp}\n${nonce}\n${proposalActionsPath}\n${options.body}`).digest("hex"),
    });
    assert.equal((await fetch(url, { ...options, headers: { ...options.headers, "x-forwarded-for": "127.0.0.1" } })).status, 403);
    assert.equal((await fetch(url, { ...options, body: JSON.stringify(input(2)) })).status, 401);
    const valid = await fetch(url, options);
    assert.equal(valid.status, 200);
    assert.deepEqual(await valid.json(), { data: { applied: true } });
    const duplicate = await fetch(url, options);
    assert.equal(duplicate.status, 409);
    assert.deepEqual(await duplicate.json(), { code: "TENANT_PROPOSAL_REPLAY", outcome: "UNKNOWN" });
    assert.equal(calls, 1);
  } finally {
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  }
});

const port = Number(process.env.ODIM_PROPOSAL_TEST_MYSQL_PORT);
test("ODIM proposals preserve CAS, scope and receipts on real MySQL", { skip: !port }, async () => {
  const fixture = `odim_proposals_${process.pid}_${Date.now()}`;
  assert.match(fixture, /^odim_proposals_[0-9_]+$/);
  const options = { host: "127.0.0.1", port, user: "root", password: "" };
  const admin = await mysql.createConnection(options);
  let sql;
  let db;
  try {
    await admin.query(`CREATE DATABASE ${fixture} CHARACTER SET latin1`);
    sql = await mysql.createConnection({ ...options, database: fixture, charset: "utf8" });
    for (const ddl of [
      "CREATE TABLE operadores (CODIGO INT PRIMARY KEY,ATIVO VARCHAR(3),NIVEL VARCHAR(10)) ENGINE=InnoDB",
      "CREATE TABLE campanhas_clientes (CODIGO INT PRIMARY KEY,CLIENTE INT NOT NULL,CAMPANHA INT) ENGINE=InnoDB",
      "CREATE TABLE propostas (CODIGO INT AUTO_INCREMENT PRIMARY KEY,LIGACAO INT,VALOR DOUBLE,SITUACAO ENUM('CANCELADA','ATIVA')) ENGINE=InnoDB",
      "CREATE TABLE propostas_compras (proposta INT,compra INT,PRIMARY KEY(proposta,compra)) ENGINE=InnoDB",
      "CREATE TABLE crm_proposal_events (operation_id VARCHAR(36) NOT NULL,request_hash CHAR(64) NOT NULL,proposal_id INT NOT NULL,schedule_id INT NOT NULL,actor_id INT NOT NULL,action VARCHAR(16) NOT NULL,old_value VARCHAR(64),new_value VARCHAR(64),old_status VARCHAR(32),new_status VARCHAR(32),reason VARCHAR(250) NOT NULL,customer_id INT NOT NULL,campaign_id INT,created_at DATETIME NOT NULL,PRIMARY KEY(operation_id,proposal_id),KEY proposal_history(proposal_id,created_at)) ENGINE=InnoDB DEFAULT CHARSET=utf8",
      "INSERT INTO operadores VALUES (7,'SIM','ADMIN'),(8,'SIM','OPERADOR'),(9,'NAO','ADMIN')",
      "INSERT INTO campanhas_clientes VALUES (101,130,4),(102,131,5),(103,132,NULL),(104,133,6),(105,134,7)",
      "INSERT INTO propostas VALUES (1,101,100.25,'ATIVA'),(2,102,100.25,'ATIVA'),(3,103,100.25,'ATIVA'),(4,104,100.25,'ATIVA'),(5,105,100.25,'ATIVA')",
      "INSERT INTO propostas_compras VALUES (4,555)",
    ]) await sql.query(ddl);
    db = new TenantDatabase(async tenant => ({ ...options, tenant, database: fixture, charset: "latin1_swedish_ci" }),
      { ...tenantDatabaseConfig({}), transactionMs: 30000 });
    const run = args => executeProposalAction(db, args);
    const command = input(1);
    await assert.rejects(run({ ...command, sql: "unexpected field" }), { code: "TENANT_PROPOSAL_INVALID" });
    for (const actorId of [8, 9]) await assert.rejects(run({ ...command, actorId }), { code: "TENANT_PROPOSAL_FORBIDDEN" });
    await assert.rejects(run(input(4)), { code: "TENANT_PROPOSAL_CHANGED" });
    assert.deepEqual(await run(input(5, { value: "100.25" })), { applied: true, unchanged: true });
    assert.deepEqual(await run(command), { applied: true });
    assert.deepEqual(await run(command), { applied: true });
    await assert.rejects(run({ ...command, value: "120.76" }), { code: "TENANT_PROPOSAL_OPERATION_REUSED" });
    await assert.rejects(run(input(2, { operationId: command.operationId })), { code: "TENANT_PROPOSAL_OPERATION_REUSED" });
    await assert.rejects(run(input(1)), { code: "TENANT_PROPOSAL_CHANGED" });
    assert.deepEqual(await run(input(2, { action: "CANCEL", value: null })), { applied: true });
    await sql.query("CREATE TABLE other_relation (proposal_id INT NOT NULL) ENGINE=InnoDB");
    const deletion = input(3, { action: "DELETE", value: null });
    await assert.rejects(run(deletion), { code: "TENANT_PROPOSAL_UNREVIEWED_REFERENCES" });
    await sql.query("DROP TABLE other_relation");
    assert.deepEqual(await run(deletion), { applied: true });
    assert.deepEqual(await run(deletion), { applied: true });
    const [events] = await sql.query("SELECT proposal_id,customer_id,campaign_id,reason,action FROM crm_proposal_events ORDER BY proposal_id");
    assert.deepEqual(events.map(e => Object.values(e)), [
      [1, 130, 4, "Revisão comercial", "UPDATE"],
      [2, 131, 5, "Revisão comercial", "CANCEL"],
      [3, 132, null, "Revisão comercial", "DELETE"],
    ]);
    const [remaining] = await sql.query("SELECT CODIGO,VALOR,SITUACAO FROM propostas WHERE CODIGO<=3 ORDER BY CODIGO");
    assert.deepEqual(remaining.map(e => Object.values(e)), [[1, 120.75, "ATIVA"], [2, 100.25, "CANCELADA"]]);
    await sql.query("ALTER TABLE crm_proposal_events MODIFY reason VARCHAR(5) NOT NULL");
    await assert.rejects(run(input(5)), { code: "TENANT_TRANSACTION_QUERY_FAILED", outcome: "NOT_COMMITTED" });
    const [[rolledBack]] = await sql.query("SELECT VALOR FROM propostas WHERE CODIGO=5");
    assert.equal(rolledBack.VALOR, 100.25);
    const [[ledger]] = await sql.query("SELECT COUNT(*) AS n FROM crm_proposal_events WHERE proposal_id=5");
    assert.equal(ledger.n, 0);
  } finally {
    await db?.close();
    await sql?.end();
    await admin.query(`DROP DATABASE IF EXISTS ${fixture}`);
    await admin.end();
  }
});
