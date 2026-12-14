const assert = require("node:assert/strict");
const { createHmac, randomBytes, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { test } = require("node:test");
const express = require("express");
const mysql = require("mysql2/promise");
const { createOdimSatisfactionQuestionRouter } = require("../dist/controllers/odim-satisfaction-question.controller");
const { TenantDatabase } = require("../dist/tenant-database/tenant-database");
const { OdimSatisfactionQuestions } = require("../dist/tenant-database/satisfaction-question");

const path = "/api/instances/odim/satisfaction-questions";
const key = randomBytes(32).toString("hex");
const body = { operation: "crm.satisfaction.question.create", actorId: 7, description: "Ótimo atendimento?" };

test("the Odim command requires a fresh path-bound HMAC on direct loopback", async (t) => {
  let writes = 0;
  const app = express();
  const service = { create: async (command) => {
    assert.deepEqual(command, body);
    writes++;
    return { id: 11 };
  } };
  const time = Date.now();
  app.use(createOdimSatisfactionQuestionRouter(service, () => key, () => time));
  const server = app.listen(0, "127.0.0.1");
  t.after(() => new Promise((done) => server.close(done)));
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}`;
  const signed = (targetPath, timestamp = time, nonce = randomUUID()) => {
    const signature = createHmac("sha256", key).update(
      `${timestamp}\n${nonce}\n${targetPath}\n${JSON.stringify(body)}`,
    ).digest("hex");
    return { "x-tenant-timestamp": String(timestamp), "x-tenant-nonce": nonce, "x-tenant-signature": signature };
  };
  const post = (headers = {}, target = path) => fetch(base + target, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
  assert.equal((await post()).status, 401);
  assert.equal((await post(signed("/api/instances/odim/catalog-ordering"))).status, 401);
  assert.equal((await post(signed(path, time - 60_001))).status, 401);
  assert.equal((await post({ ...signed(path), "X-Forwarded-For": "127.0.0.1" })).status, 403);
  assert.equal((await post(signed(path), path.replace("odim", "other"))).status, 404);
  const accepted = signed(path);
  const reply = await post(accepted);
  assert.equal(reply.status, 200);
  assert.deepEqual(await reply.json(), { data: { id: 11 } });
  assert.equal((await post(accepted)).status, 409);
  assert.equal(writes, 1);
});

const port = process.env.ODIM_SATISFACTION_TEST_MYSQL_PORT;
test("only safe question creation reaches the reviewed MySQL 5.5 schema", { skip: !port }, async (t) => {
  assert.equal(port, "13317");
  const connection = { host: "127.0.0.1", port: 13317, user: "root", password: "", charset: "latin1_swedish_ci" };
  const control = await mysql.createConnection({ ...connection, multipleStatements: true });
  const schema = `odim_satisfaction_${randomBytes(8).toString("hex")}`;
  const database = new TenantDatabase(async (tenant) => ({ ...connection, database: schema, tenant }));
  t.after(async () => {
    await database.close();
    await control.query(`DROP DATABASE IF EXISTS \`${schema}\``);
    await control.end();
  });
  const [version] = await control.query("SELECT VERSION() AS name");
  assert.match(version[0].name, /^5\.5\./);
  await control.query(`
    CREATE DATABASE \`${schema}\` CHARACTER SET latin1;
    USE \`${schema}\`;
    CREATE TABLE operadores (CODIGO INT PRIMARY KEY,NIVEL VARCHAR(15),ATIVO CHAR(3)) ENGINE=InnoDB;
    CREATE TABLE pesquisa_satisfacao (PESQSAT_CODIGO INT PRIMARY KEY AUTO_INCREMENT,PESQ_DESCRICAO VARCHAR(1000) NOT NULL) ENGINE=InnoDB;
    INSERT INTO operadores VALUES (7,'ADMIN','SIM'),(8,'ADMIN','SIM'),(9,'ADMIN','NAO'),(10,'ATIVO','SIM');
  `);
  const service = new OdimSatisfactionQuestions(database);
  await assert.rejects(service.create({ ...body, sql: "SELECT 1" }), { code: "TENANT_SATISFACTION_INVALID" });
  await assert.rejects(service.create({ ...body, description: "fora da faixa €" }), { code: "TENANT_SATISFACTION_INVALID" });
  await assert.rejects(service.create({ ...body, actorId: 9 }), { code: "TENANT_SATISFACTION_FORBIDDEN" });
  await assert.rejects(service.create({ ...body, actorId: 10 }), { code: "TENANT_SATISFACTION_FORBIDDEN" });
  const { id } = await service.create(body);
  const [found] = await control.query("SELECT PESQ_DESCRICAO AS description FROM pesquisa_satisfacao WHERE PESQSAT_CODIGO=?", [id]);
  assert.deepEqual(found.map((row) => row.description), [body.description]);
  await assert.rejects(service.create({ ...body, description: body.description.toLowerCase() }), { code: "TENANT_SATISFACTION_DUPLICATE" });
  const same = { ...body, description: "Pergunta concorrente" };
  const both = await Promise.allSettled([service.create(same), service.create({ ...same, actorId: 8 })]);
  assert.equal(both.filter(({ status }) => status === "fulfilled").length, 1);
  const [counts] = await control.query("SELECT COUNT(*) AS total FROM pesquisa_satisfacao WHERE PESQ_DESCRICAO=?", [same.description]);
  assert.equal(counts[0].total, 1);
  await control.query("CREATE TRIGGER synthetic_guard BEFORE INSERT ON pesquisa_satisfacao FOR EACH ROW SET @side_effect = 1");
  await assert.rejects(service.create({ ...body, description: "Bloqueada" }), { code: "TENANT_SATISFACTION_SCHEMA_UNAVAILABLE" });
  await control.query("DROP TRIGGER synthetic_guard");
  await control.query("INSERT INTO pesquisa_satisfacao(PESQ_DESCRICAO) VALUES ?", [
    Array.from({ length: 98 }, (_, i) => [`Pergunta de teste ${i}`]),
  ]);
  await assert.rejects(service.create({ ...body, description: "Pergunta 101" }), { code: "TENANT_SATISFACTION_LIMIT" });
});
