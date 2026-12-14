const assert = require("node:assert/strict");
const { createHash, randomBytes, randomUUID } = require("node:crypto");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const mysql = require("mysql2/promise");
const { TenantDatabase } = require("../dist/tenant-database/tenant-database");
const {
  administrationActionTables,
  administrationActionsOperation,
  parseAdministrationAction,
  runAdministrationAction,
} = require("../dist/tenant-database/administration-actions");
const { reviewOdimReleaseTrigger } = require("../dist/tenant-database/odim-release-trigger");

const port = Number(process.env.ODIM_ADMIN_ACTIONS_MYSQL_PORT);
const schema = ["actions", "block-queue"].map((name) =>
  readFileSync(path.join(__dirname, `../docs/sql/20261210-odim-crm-administration-${name}.sql`), "utf8"));
const action = (kind, selection) => ({ operation: administrationActionsOperation, actorId: 1, kind, ...selection });
const release = (id) => action("release", { customerIds: [id] });
const block = (id, decision) => action("block", { requestIds: [id], decision });

test("ODIM Admin actions on disposable MySQL 5.5 with the reviewed trigger", { skip: !port }, async (t) => {
  // Load the reviewed CRM fixture only for the opt-in local database test.
  const fixtureFile = process.env.ODIM_ADMIN_TRIGGER_FILE;
  assert.ok(fixtureFile, "Set ODIM_ADMIN_TRIGGER_FILE to a private copy of the reviewed fixture");
  const raw = require("node:fs").readFileSync(fixtureFile);
  assert.equal(require("node:crypto").createHash("sha256").update(raw).digest("hex"),
    "d76db4dd1f6cbb6f7018b4cc4b850744e804c03bf4d6e76e0b7140079c4ac61d", "The private fixture differs from the reviewed version");
  const trigger = Buffer.from(raw.toString("ascii"), "base64");
  assert.ok(Number.isInteger(port) && port > 1024 && port !== 3306 && port !== 3307);
  const hostname = "127.0.0.1";
  const schemaName = `odim_actions_${randomBytes(5).toString("hex")}`;
  const root = await mysql.createConnection({ host: hostname, port, user: "root" });
  let fixture;
  let database;
  try {
    const [server] = await root.query("SELECT VERSION() AS version");
    assert.match(server[0].version, /^5\.5\./);
    await root.query(`CREATE DATABASE \`${schemaName}\` CHARACTER SET latin1`);
    fixture = await mysql.createConnection({ host: hostname, port, user: "root", database: schemaName, charset: "latin1_swedish_ci" });
    database = new TenantDatabase(() => Promise.resolve({
      tenant: "odim", host: hostname, port, user: "root", password: "", database: schemaName, charset: "latin1_swedish_ci",
    }));
    const query = async (statement, params = []) => (await fixture.query(statement, params))[0];
    const tables = [
      "CREATE TABLE operadores(CODIGO INT PRIMARY KEY,NOME VARCHAR(40),ATIVO CHAR(3),NIVEL VARCHAR(10)) ENGINE=InnoDB",
      "CREATE TABLE clientes(CODIGO INT PRIMARY KEY,RAZAO VARCHAR(40),OPERADOR INT,COD_CAMPANHA INT,ATIVO CHAR(3),ATUALIZADOR VARCHAR(20)) ENGINE=InnoDB",
      "CREATE TABLE fidelizacoes(CODIGO INT PRIMARY KEY,CLIENTE INT,OPERADOR_CRIACAO INT,CC_CODIGO INT,QTDE_FIDELIZAR INT, KEY (CLIENTE)) ENGINE=InnoDB",
      "CREATE TABLE campanhas(CODIGO INT PRIMARY KEY,NOME VARCHAR(40)) ENGINE=InnoDB",
      "CREATE TABLE campanhas_clientes(CODIGO INT PRIMARY KEY,CLIENTE INT,CAMPANHA INT,OPERADOR INT,OPERADOR_LIGACAO INT,CONCLUIDO CHAR(3),FIDELIZA CHAR(1),DT_AGENDAMENTO DATETIME,DATA_HORA_LIG DATETIME,DATA_HORA_FIM DATETIME,DT_RESULTADO DATETIME,RESULTADO INT,AGENDA INT,FONE1 VARCHAR(20),FONE2 VARCHAR(20),FONE3 VARCHAR(20),ORDEM INT,TELEFONE_LIGADO VARCHAR(30),MANUAL CHAR(1), KEY (CLIENTE)) ENGINE=InnoDB",
      "CREATE TABLE parametros(CODIGO INT PRIMARY KEY,GRAVARLOG CHAR(1)) ENGINE=InnoDB",
      "CREATE TABLE campanhas_clientes_log(CODIGO INT,DATA_HORA DATETIME,OPERADOR INT,CAMPO VARCHAR(40),OLD_VALOR VARCHAR(80),NEW_VALOR VARCHAR(80),MODULO VARCHAR(80),OPERACAO VARCHAR(30)) ENGINE=InnoDB",
      "CREATE TABLE propostas(CODIGO INT PRIMARY KEY,LIGACAO INT) ENGINE=InnoDB",
      "CREATE TABLE _log(CODIGO INT PRIMARY KEY,TABELA VARCHAR(40),OPERACAO VARCHAR(30),DATA_HORA DATETIME,OPERADOR INT,CODIGO_PK INT) ENGINE=InnoDB",
      "CREATE TABLE _logdetalhe(CODIGOLOG INT,CAMPO VARCHAR(40),OLD_VALOR VARCHAR(80),NEW_VALOR VARCHAR(80)) ENGINE=InnoDB",
      "CREATE TABLE motivo_desativacao_cliente(OPERADOR INT,CLIENTE INT,DATAHORA DATETIME,MOTIVO VARCHAR(100)) ENGINE=InnoDB",
    ];
    for (const statement of [...tables, ...schema]) await query(statement);
    await query("INSERT INTO operadores VALUES (1,'Admin','SIM','ADMIN'),(2,'Operador','SIM','ATIVO')");
    await query("INSERT INTO campanhas VALUES (1,'Campanha')");
    await query("INSERT INTO parametros VALUES (1,'N')");
    await query("SET SESSION sql_mode='NO_AUTO_VALUE_ON_ZERO'");
    await query(`CREATE TRIGGER tg_campanhas_clientes_alt BEFORE UPDATE ON campanhas_clientes FOR EACH ROW ${trigger.toString("latin1")}`);
    const [installed] = await query("SELECT HEX(ACTION_STATEMENT) AS body FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND TRIGGER_NAME='tg_campanhas_clientes_alt'");
    assert.equal(createHash("sha256").update(Buffer.from(installed.body, "hex")).digest("hex"),
      "2e672e7d25be90a421a9963cc42e14965dc4b0e1c9dc7b523ce7601540ee11fe");
    await query("CREATE TRIGGER tg_clientes_alt BEFORE UPDATE ON clientes FOR EACH ROW SET NEW.ATUALIZADOR='ROTINA'");

    async function seed(id, { active = "SIM", agenda = 0, assigned = 8, callOwner = 0,
      start = null, end = null, done = "NAO" } = {}) {
      await query("INSERT INTO clientes VALUES (?, 'Cliente', 8, 1, ?, 'ANTIGO')", [id, active]);
      await query("INSERT INTO fidelizacoes VALUES (?, ?, 8, ?, 4)", [id, id, id]);
      await query(`INSERT INTO campanhas_clientes
        (CODIGO,CLIENTE,CAMPANHA,OPERADOR,OPERADOR_LIGACAO,CONCLUIDO,DATA_HORA_LIG,DATA_HORA_FIM,AGENDA,RESULTADO,FONE1)
        VALUES (?,?,1,?,?,?,?,?,?,70,'fixture')`, [id, id, assigned, callOwner, done, start, end, agenda]);
    }
    const run = (input) => {
      const command = parseAdministrationAction(input);
      return database.transaction("odim", administrationActionsOperation, administrationActionTables(command, "odim"),
        (tx) => runAdministrationAction(tx, command));
    };
    const preview = (selection) => run({ ...selection, action: "preview" });
    const apply = (selection, before, operationId = randomUUID()) =>
      run({ ...selection, action: "apply", operationId, version: before.version });
    const rejection = async (operation, code) => assert.rejects(operation, { code: "TENANT_ADMINISTRATION_" + code });

    await t.test("G22 updates only the two intended fields and replays the durable receipt", async () => {
      await seed(1);
      const use = release(1);
      const before = await preview(use);
      assert.equal(before.executionAvailable, true, before.blockedReason);
      const uuid = randomUUID();
      assert.deepEqual(await apply(use, before, uuid), { operationId: uuid, status: "applied", affected: 1 });
      assert.deepEqual(await apply(use, before, uuid), { operationId: uuid, status: "applied", affected: 1 });
      const [schedule] = await query("SELECT OPERADOR,OPERADOR_LIGACAO,AGENDA,DATA_HORA_LIG,FONE1 FROM campanhas_clientes WHERE CODIGO=1");
      assert.deepEqual(schedule, { OPERADOR: 0, OPERADOR_LIGACAO: 0, AGENDA: 0, DATA_HORA_LIG: null, FONE1: "fixture" });
      assert.equal((await query("SELECT QTDE_FIDELIZAR FROM fidelizacoes WHERE CODIGO=1"))[0].QTDE_FIDELIZAR, 0);
      assert.equal((await query("SELECT COUNT(*) AS total FROM _log"))[0].total, 0);
    });

    for (const [id, variation] of [
      [2, { agenda: -1 }],
      [3, { callOwner: 21 }],
      [4, { end: "2026-12-01 12:00:00" }],
    ]) {
      await t.test(`G22 blocks a selection requiring additional changes (${id})`, async () => {
        await seed(id, variation);
        const use = release(id);
        const before = await preview(use);
        assert.equal(before.executionAvailable, false);
        await rejection(apply(use, before), "ACTION_UNAVAILABLE");
        assert.equal((await query("SELECT OPERADOR FROM campanhas_clientes WHERE CODIGO=?", [id]))[0].OPERADOR, 8);
      });
    }

    await t.test("G22 locks policy and rejects a preview when legacy audit turns on", async () => {
      await seed(5);
      const use = release(5);
      const before = await preview(use);
      assert.equal(before.executionAvailable, true);
      await query("UPDATE parametros SET GRAVARLOG='S'");
      try {
        assert.match((await preview(use)).blockedReason, /log automático/);
        await rejection(apply(use, before), "SELECTION_CHANGED");
      } finally {
        await query("UPDATE parametros SET GRAVARLOG='N'");
      }
      assert.equal((await query("SELECT COUNT(*) AS total FROM _log"))[0].total, 0);
    });

    await t.test("G22 checks every non-target agenda field and rolls back on divergence", async () => {
      await seed(6);
      await assert.rejects(database.transaction("odim", administrationActionsOperation,
        ["campanhas_clientes", "parametros"], async (tx) => {
          const safe = await reviewOdimReleaseTrigger(tx, [6], true);
          assert.equal(safe.blockedReason, null);
          await tx.execute("UPDATE campanhas_clientes SET OPERADOR=0,FONE1='changed' WHERE CODIGO=6");
          await safe.confirmUnchanged();
        }), { code: "TENANT_TRANSACTION_ABORTED" });
      assert.deepEqual((await query("SELECT OPERADOR,FONE1 FROM campanhas_clientes WHERE CODIGO=6"))[0],
        { OPERADOR: 8, FONE1: "fixture" });
    });

    await t.test("G23 rejects or approves an already inactive record without executing customer triggers", async () => {
      await seed(7, { done: "SIM" });
      await seed(8, { active: "NAO", done: "SIM" });
      await query("INSERT INTO cliente_bloqueado(CODIGO,CODIGO_CAMPANHA_CLIENTE) VALUES (7,7),(8,8)");
      const requiresWrite = await preview(block(7, "approve"));
      assert.equal(requiresWrite.executionAvailable, false);
      await rejection(apply(block(7, "approve"), requiresWrite), "ACTION_UNAVAILABLE");
      for (const selection of [block(7, "reject"), block(8, "approve")]) {
        const before = await preview(selection);
        assert.equal(before.executionAvailable, true, before.blockedReason);
        await apply(selection, before);
      }
      assert.deepEqual(await query("SELECT CODIGO,ATIVO,ATUALIZADOR FROM clientes WHERE CODIGO IN (7,8) ORDER BY CODIGO"), [
        { CODIGO: 7, ATIVO: "SIM", ATUALIZADOR: "ANTIGO" },
        { CODIGO: 8, ATIVO: "NAO", ATUALIZADOR: "ANTIGO" },
      ]);
    });
    await t.test("G22 blocks an unreviewed definition with the same trigger name", async () => {
      await seed(9);
      await query("DROP TRIGGER tg_campanhas_clientes_alt");
      await query("CREATE TRIGGER tg_campanhas_clientes_alt BEFORE UPDATE ON campanhas_clientes FOR EACH ROW SET NEW.AGENDA=0");
      const review = await preview(release(9));
      assert.equal(review.executionAvailable, false);
      assert.match(review.blockedReason, /rotinas automáticas/);
    });
    assert.equal((await query("SELECT COUNT(*) AS total FROM crm_administration_actions"))[0].total, 3);
  } finally {
    await database?.close();
    await fixture?.end();
    await root.query(`DROP DATABASE IF EXISTS \`${schemaName}\``);
    await root.end();
  }
});
