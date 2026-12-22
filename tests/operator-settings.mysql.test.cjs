const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const test = require("node:test");
const mysql = require("mysql2/promise");
const { TenantDatabase } = require("../dist/tenant-database/tenant-database");
const { operatorFiltersOperation, operatorFiltersTables, parseOperatorFiltersCommand, runOperatorFilters } =
  require("../dist/tenant-database/operator-filters");
const { requireOperatorScheduleLimit } = require("../dist/tenant-database/operator-schedule-limit");
const { operatorEmailProfileOperation, operatorEmailProfileTables, parseOperatorEmailProfileCommand, writeOperatorEmailProfile } =
  require("../dist/tenant-database/operator-email-profile");

for (const port of [13555, 13480]) {
  test(`operator settings honor the tenant's schema and schedule cap on MySQL ${port}`, {
    skip: process.env.RUN_OPERATOR_SETTINGS_MYSQL !== "1",
  }, async () => {
    const database = `operator_fixture_${randomUUID().replaceAll("-", "")}`;
    const address = { host: "127.0.0.1", port, user: "root", password: "" };
    const admin = await mysql.createConnection({ ...address, multipleStatements: true });
    const pool = new TenantDatabase(async tenant => ({ ...address, tenant, database }));
    const filters = (body, tenant = "fixture") => pool.transaction(tenant, operatorFiltersOperation, operatorFiltersTables,
      tx => runOperatorFilters(tx, parseOperatorFiltersCommand({ operation: operatorFiltersOperation, actorId: 1, operatorId: 5, ...body })));
    const limit = (operator, schedule) => pool.transaction("fixture", "crm.operator.limit.test", ["operadores", "campanhas_clientes"],
      tx => requireOperatorScheduleLimit(tx, operator, "2026-12-23 10:00:00", schedule));
    const profile = (changes, expected) => {
      const command = parseOperatorEmailProfileCommand({
        operation: operatorEmailProfileOperation, actorId: 1, operatorId: 5, changes, expected,
      });
      return pool.transaction("fixture", operatorEmailProfileOperation, operatorEmailProfileTables(command),
        tx => writeOperatorEmailProfile(tx, command));
    };
    try {
      await admin.query(`CREATE DATABASE \`${database}\`; USE \`${database}\`;
        CREATE TABLE operadores (CODIGO INT PRIMARY KEY, NIVEL VARCHAR(8), ATIVO CHAR(3), limite_diario_agendamento INT,
          ASSINATURA_EMAIL VARCHAR(255)) ENGINE=InnoDB;
        INSERT INTO operadores VALUES (1,'ADMIN','SIM',NULL,NULL),(5,'ATIVO','SIM',1,NULL),(105,'ATIVO','SIM',NULL,NULL);
        CREATE TABLE ddd_operadores (OPERADOR INT, DDD INT, KEY(OPERADOR)) ENGINE=InnoDB;
        CREATE TABLE estados_operadores (OPERADOR VARCHAR(2), ESTADO VARCHAR(2), KEY(OPERADOR)) ENGINE=InnoDB;
        INSERT INTO ddd_operadores VALUES (5,54),(6,55);
        INSERT INTO estados_operadores VALUES ('5','RS');
        CREATE TABLE config_mail (CODIGO INT PRIMARY KEY) ENGINE=InnoDB;
        INSERT INTO config_mail VALUES (2),(3);
        CREATE TABLE config_mail_operador (CODIGO INT AUTO_INCREMENT PRIMARY KEY,CODIGOOPERADORES INT,CODIGOCONFIGEMAIL INT,
          KEY(CODIGOOPERADORES)) ENGINE=InnoDB;
        INSERT INTO config_mail_operador (CODIGOOPERADORES,CODIGOCONFIGEMAIL) VALUES (5,2),(6,2);
        CREATE TABLE campanhas_clientes(CODIGO INT PRIMARY KEY, OPERADOR INT, DT_AGENDAMENTO DATETIME,
          CONCLUIDO CHAR(3),KEY(OPERADOR,DT_AGENDAMENTO)) ENGINE=InnoDB;
        INSERT INTO campanhas_clientes VALUES (24,5,'2026-12-23 09:00:00','SIM'),(25,5,'2026-12-24 09:00:00','SIM');`);
      const before = await filters({});
      assert.deepEqual(before.ddd, [54]);
      assert.deepEqual(before.states, ["RS"]);
      const changed = await filters({ changes: { ddd: [55, 51], states: ["SC"] }, version: before.version });
      assert.deepEqual(changed.ddd, [51, 55]);
      assert.deepEqual(changed.states, ["SC"]);
      assert.deepEqual(await filters({}), changed);
      await assert.rejects(filters({ changes: { ddd: [] }, version: before.version }), { code: "TENANT_OPERATOR_FILTERS_CHANGED" });
      await assert.rejects(filters({ changes: { ddd: [] }, version: changed.version }, "other"), { code: "TENANT_OPERATOR_FILTERS_CHANGED" });
      assert.deepEqual((await filters({ operatorId: 105 })).available, { ddd: true, states: false });
      await assert.rejects(filters({ actorId: 5 }), { code: "TENANT_OPERATOR_FILTERS_FORBIDDEN" });
      const [other] = await admin.query("SELECT DDD FROM ddd_operadores WHERE OPERADOR=6");
      assert.deepEqual(other, [{ DDD: 55 }]);

      await assert.rejects(limit(5), { code: "TENANT_SCHEDULE_WINDOW_BLOCKED" });
      await limit(5, 24);
      await limit(105);

      await assert.rejects(profile({ signature: "Inválida", typeIds: [99] }, { signature: null, typeIds: [2] }),
        { code: "TENANT_OPERATOR_EMAIL_PROFILE_INVALID" });
      assert.deepEqual(await profile({ signature: "Suporte", typeIds: [3] }, { signature: null, typeIds: [2] }),
        { signature: "Suporte", typeIds: [3] });
      assert.deepEqual((await admin.query("SELECT CODIGOOPERADORES AS owner,CODIGOCONFIGEMAIL AS type FROM config_mail_operador ORDER BY CODIGOOPERADORES"))[0],
        [{ owner: 5, type: 3 }, { owner: 6, type: 2 }]);
    } finally {
      await pool.close();
      await admin.query(`DROP DATABASE \`${database}\``);
      await admin.end();
    }
  });
}
