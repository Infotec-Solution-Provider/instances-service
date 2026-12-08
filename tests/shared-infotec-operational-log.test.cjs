const assert = require("node:assert/strict");
const { createHmac, randomBytes, randomUUID } = require("node:crypto");
const { spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { mkdtempSync, realpathSync, rmSync, writeFileSync, existsSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const express = require("express");
const mysql = require("mysql2/promise");
const catalog = "g27_infotec_catalog_" + process.pid;
if (process.env.RUN_SHARED_INFOTEC_G27_MYSQL === "true")
  process.env.INSTANCES_DATABASE_URL = "mysql://root@127.0.0.1:3306/" + catalog;
const {
  withSharedInfotecPolicyStore, sharedInfotecKey,
} = require("../dist/services/shared-infotec-operational-log.service");
const {
  createOperationalLogRetentionRouter, dispatchOperationalLogRetention, operationalLogRetentionPath,
} = require("../dist/controllers/operational-log-retention.controller");

const variables = ["ADMIN_ENVIRONMENT", "CRM_OPERATIONAL_LOG_SHARED_INFOTEC_DIRECTORY",
  "CRM_OPERATIONAL_LOG_ALLOW_SHARED_INFOTEC_HOMOLOG", "INSTANCES_DATABASE_URL", "ADMIN_REVISION_KEY"];
function fixture(work) {
  const saved = Object.fromEntries(variables.map(key => [key, process.env[key]]));
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "infotec-g27-")));
  for (const kind of ["archive", "transport"])
    writeFileSync(join(directory, kind + ".key"), randomBytes(32).toString("base64url"), { mode: 0o600, flag: "wx" });
  process.env.CRM_OPERATIONAL_LOG_SHARED_INFOTEC_DIRECTORY = directory;
  process.env.CRM_OPERATIONAL_LOG_ALLOW_SHARED_INFOTEC_HOMOLOG = "true";
  process.env.ADMIN_ENVIRONMENT = "homolog";
  return Promise.resolve().then(() => work(directory)).finally(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(directory, { recursive: true });
  });
}

test("shared store commits reversible policy and receipt together, and serializes changes", () => fixture(async () => {
  const actor = { id: 7, login: "fixture" };
  await withSharedInfotecPolicyStore(true, async store => {
    store.writePolicy({ timeZone: "America/Sao_Paulo", operators: [actor] });
  }, true);
  let release;
  let locked;
  const held = new Promise(resolve => { release = resolve; });
  const entered = new Promise(resolve => { locked = resolve; });
  const writing = withSharedInfotecPolicyStore(true, async store => {
    store.writePolicy({ timeZone: "America/Sao_Paulo", operators: [] });
    locked();
    await held;
    store.writeReceipt("homolog", "fixture", { request_hash: "fixture", result_json: "{}" });
  });
  await entered;
  process.env.ADMIN_ENVIRONMENT = "production";
  const attempted = withSharedInfotecPolicyStore(true, async store => store.readPolicy().operators);
  try {
    assert.equal(await Promise.race([attempted, delay(75, "locked")]), "locked");
    assert.equal(await withSharedInfotecPolicyStore(false, async store => store.readPolicy().generation), 1);
  } finally {
    release();
    await writing;
  }
  assert.equal(await attempted, "[]");
  await withSharedInfotecPolicyStore(false, async store => {
    assert.equal(store.readPolicy().generation, 2);
    assert.equal(store.readReceipt("homolog", "fixture").request_hash, "fixture");
    assert.equal(store.readReceipt("production", "fixture"), undefined);
  });
  await assert.rejects(withSharedInfotecPolicyStore(true, async store => {
    store.writePolicy({ timeZone: "America/Sao_Paulo", operators: [actor] });
    throw new Error("rollback");
  }), /rollback/);
  assert.equal(await withSharedInfotecPolicyStore(false, async store => store.readPolicy().operators), "[]");
}));

test("dedicated transport conceals unsigned and proxied requests, authenticates and refuses replay", () => fixture(async () => {
  let calls = 0;
  const now = 1796587200000;
  const app = express();
  app.use(express.json());
  app.use(createOperationalLogRetentionRouter(async (_database, tenant, body, current) => {
    calls += 1;
    assert.equal(tenant, "infotec");
    assert.equal(body.actorId, 7);
    assert.equal(current, now);
    return { canArchive: true };
  }, () => now));
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port + operationalLogRetentionPath;
  const body = JSON.stringify({ operation: "crm.operational-log.retention", action: "access", actorId: 7 });
  const request = headers => fetch(url, { method: "POST", body, headers: { "content-type": "application/json", ...headers } });
  const nonce = randomUUID();
  const key = sharedInfotecKey("transport");
  const headers = { "x-tenant-timestamp": String(now), "x-tenant-nonce": nonce, "x-tenant-signature":
    createHmac("sha256", key).update([now, nonce, operationalLogRetentionPath, body].join("\n")).digest("hex") };
  try {
    assert.equal((await request({})).status, 404);
    assert.equal((await request({ ...headers, "x-forwarded-for": "198.51.100.77" })).status, 404);
    assert.equal((await request({ ...headers, "x-tenant-signature": "0".repeat(64) })).status, 404);
    const accepted = await request(headers);
    assert.deepEqual(await accepted.json(), { data: { canArchive: true } });
    assert.equal((await request(headers)).status, 409);
    assert.equal(calls, 1);
  } finally { server.close(); await once(server, "close"); }
}));

test("Infotec dry-run, idempotent activation, archive across environments and revocation", {
  skip: process.env.RUN_SHARED_INFOTEC_G27_MYSQL !== "true",
}, () => fixture(async directory => {
  const crm = "crm-sgr-infotec-prod";
  process.env.ADMIN_REVISION_KEY = "fictional-32-byte-revision-key-infotec";
  const setup = await mysql.createConnection({ host: "127.0.0.1", port: 3306, user: "root" });
  const { withAdminActor } = require("../dist/admin/settings-utils");
  const { operationalLogSettings } = require("../dist/admin/operational-log-settings");
  const { getTenantDatabase, closeTenantDatabase } = require("../dist/services/tenant-database.service");
  const { prisma } = require("../dist/services/prisma.service");
  const owned = [];
  const parameter = "CRM_OPERATIONAL_LOG_ALLOWED_USER_IDS";
  const cli = (...args) => {
    const result = spawnSync(process.execPath, [join(__dirname, "../dist/commands/activate-shared-infotec-operational-log.js"), ...args], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const admin = { instance: "infotec", userId: 7, role: "ADMIN", name: "Fixture" };
  const command = { tenant: "infotec", source: "operational-log", environment: "production", target: { scope: "INSTANCE" } };
  const call = overrides => withAdminActor(admin, () => operationalLogSettings({ ...command, ...overrides }));
  const run = (action, options) => dispatchOperationalLogRetention(getTenantDatabase, "infotec", {
    operation: "crm.operational-log.retention", actorId: 7, action, ...options,
  }, Date.parse("2026-12-07T12:00:00Z"));
  try {
    for (const name of [catalog, crm]) {
      await setup.query("CREATE DATABASE `" + name + "`");
      owned.push(name);
    }
    await setup.query("USE `" + catalog + "`");
    await setup.query("CREATE TABLE clients_servers (instance_name VARCHAR(100) PRIMARY KEY, host VARCHAR(255), port INT, username VARCHAR(255), password VARCHAR(255), `database` VARCHAR(64)) ENGINE=InnoDB");
    await setup.query("INSERT INTO clients_servers VALUES ('infotec','127.0.0.1',3306,'root','',?)", [crm]);
    await setup.query("USE `" + crm + "`");
    for (const sql of [
      "CREATE TABLE operadores(CODIGO INT PRIMARY KEY, LOGIN VARCHAR(30), NOME VARCHAR(30), ATIVO VARCHAR(3), NIVEL VARCHAR(12)) ENGINE=InnoDB",
      "CREATE TABLE _log(CODIGO INT PRIMARY KEY AUTO_INCREMENT, TABELA CHAR(20) NOT NULL, OPERACAO VARCHAR(30) NOT NULL, DATA_HORA DATETIME NOT NULL, OPERADOR INT, CODIGO_PK INT) ENGINE=InnoDB",
      "CREATE TABLE _logdetalhe(CODIGO INT PRIMARY KEY AUTO_INCREMENT, CODIGOLOG INT NOT NULL, CAMPO VARCHAR(30) NOT NULL, OLD_VALOR TEXT, NEW_VALOR TEXT, INDEX(CODIGOLOG), FOREIGN KEY(CODIGOLOG) REFERENCES _log(CODIGO)) ENGINE=InnoDB",
      "CREATE TABLE _logmovimento(CODIGO INT PRIMARY KEY AUTO_INCREMENT, OPERADOR INT, DATA_HORA DATETIME NOT NULL, INICIO DATE NOT NULL, FIM DATE NOT NULL, IP VARCHAR(20) NOT NULL, QUANTIDADE INT) ENGINE=InnoDB",
    ]) await setup.query(sql);
    for (const id of [7, 8, 9, 10, 11]) await setup.query("INSERT INTO operadores VALUES (?,?,?,'SIM','ADMIN')", [id, "login-" + id, "Operador " + id]);
    await setup.query("INSERT INTO _log VALUES (1,'CLIENTES','UPDATE','2026-01-01 00:00:00',7,1)");
    await setup.query("INSERT INTO _logdetalhe VALUES (1,1,'NOME','antes','depois')");
    const dry = cli();
    assert.deepEqual(dry.ddl, ["indice-data", "ip-completo", "tabela-arquivos"]);
    assert.equal(existsSync(join(directory, "policy.sqlite")), false);
    assert.equal(cli("--apply").acessoInicial, 5);
    assert.deepEqual(cli("--apply").ddl, []);
    const period = { from: "2026-01-01", to: "2026-01-01" };
    const preview = await run("preview", period);
    await run("confirm", { ...period, operationId: preview.operationId, version: preview.version, ip: "::1" });
    process.env.ADMIN_ENVIRONMENT = "production";
    await run("restore", { operationId: preview.operationId });
    const [[restored]] = await setup.query("SELECT OLD_VALOR, NEW_VALOR FROM _logdetalhe WHERE CODIGO=1");
    assert.deepEqual(restored, { OLD_VALOR: "antes", NEW_VALOR: "depois" });
    const setting = await call({ action: "getSettings" });
    assert.equal(setting.values[parameter].length, 5);
    const operationId = randomUUID();
    const result = await call({ action: "saveSettings", operationId, revision: setting.revision,
      changes: [{ key: parameter, action: "reset" }] });
    assert.deepEqual(result.changes[0].after, []);
    assert.deepEqual(await call({ action: "getReceipt", operationId }), result);
    process.env.ADMIN_ENVIRONMENT = "homolog";
    assert.deepEqual((await call({ action: "getSettings", environment: "homolog" })).values[parameter], []);
    assert.equal((await run("access")).canArchive, false);
    assert.equal(cli("--apply").acessoInicial, 0);
    assert.equal((await run("access")).canRestore, false);
    assert.equal((await run("history")).data[0].operationId, preview.operationId);
  } finally {
    await Promise.all([prisma.$disconnect(), closeTenantDatabase()]);
    for (const name of owned.reverse()) await setup.query("DROP DATABASE `" + name + "`");
    await setup.end();
  }
}));
