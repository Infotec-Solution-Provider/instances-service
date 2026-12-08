const assert = require("node:assert/strict");
const test = require("node:test");
const mysql = require("mysql2/promise");
const isolatedMysqlPorts = require("./isolated-mysql-ports.cjs");
const { TenantDatabase } = require("../dist/tenant-database/tenant-database");
const { tenantDatabaseConfig } = require("../dist/tenant-database/config");
const { createTenantMysqlPool } = require("../dist/tenant-database/mysql-pool");
const {
  createSchedule, parseScheduleCreate, scheduleCreateOperation, scheduleCreateTables,
} = require("../dist/tenant-database/schedule-create");
const { scheduleHolidayTables } = require("../dist/tenant-database/schedule-holiday");

const payload = {
  operation: scheduleCreateOperation, actorId: 1, customerId: 10, campaignId: 4,
  operatorId: 2, scheduledAt: "2026-12-02T09:30:00",
};

test("manual schedule rejects invalid civil dates and injected fields", () => {
  for (const extra of [{ scheduledAt: "2026-02-30T09:30:00" }, { scheduledAt: `${payload.scheduledAt}Z` }, { tenant: "other" }]) {
    assert.throws(() => parseScheduleCreate({ ...payload, ...extra }), { code: "TENANT_SCHEDULE_CREATE_INVALID" });
  }
});

for (const port of isolatedMysqlPorts("SCHEDULE_CREATE_MYSQL_PORTS", [14355, 14380])) {
  test(`MySQL ${port}: only one pending schedule survives concurrent creation`, {
    skip: process.env.RUN_SCHEDULE_CREATE_MYSQL !== "1",
  }, async () => {
    const name = `schedule_create_${process.pid}_${Date.now()}`;
    const connection = { host: "127.0.0.1", port, user: "root", password: "" };
    const admin = await mysql.createConnection({ ...connection, multipleStatements: true });
    const db = new TenantDatabase(async tenant => ({ ...connection, tenant, database: name }),
      tenantDatabaseConfig({}), createTenantMysqlPool);
    try {
      await admin.query(`CREATE DATABASE \`${name}\`; USE \`${name}\`;
        CREATE TABLE operadores (CODIGO INT PRIMARY KEY, ATIVO CHAR(3), NIVEL VARCHAR(8), SETOR INT) ENGINE=InnoDB;
        INSERT INTO operadores VALUES (1,'SIM','ADMIN',2),(2,'SIM','ATIVO',2),
          (3,'SIM','ADMIN',2),(4,'SIM','ATIVO',3),(5,'SIM','ATIVO',2);
        CREATE TABLE clientes (CODIGO INT PRIMARY KEY, ATIVO CHAR(3), SETOR INT, AREA1 INT, AREA2 INT, AREA3 INT,
          FONE1 VARCHAR(12), FONE2 VARCHAR(12), FONE3 VARCHAR(12),
          DESC_FONE1 VARCHAR(30), DESC_FONE2 VARCHAR(30), DESC_FONE3 VARCHAR(30)) ENGINE=InnoDB;
        INSERT INTO clientes VALUES (10,'SIM',2,11,0,0,'912345678','2134567890',NULL,'Comercial','Celular',NULL),
          (11,'SIM',3,0,0,0,NULL,NULL,NULL,NULL,NULL,NULL), (12,'NAO',2,0,0,0,NULL,NULL,NULL,NULL,NULL,NULL);
        CREATE TABLE campanhas (CODIGO INT PRIMARY KEY) ENGINE=InnoDB;
        INSERT INTO campanhas VALUES (4),(5);
        CREATE TABLE campanhas_clientes (CODIGO INT AUTO_INCREMENT PRIMARY KEY, CLIENTE INT, CAMPANHA INT,
          OPERADOR INT, DT_AGENDAMENTO DATETIME, CONCLUIDO CHAR(3), AGENDA INT, ORDEM INT, OPERADOR_LIGACAO INT,
          MANUAL CHAR(1), FONE1 VARCHAR(12), FONE2 VARCHAR(12), FONE3 VARCHAR(12),
          DESC_FONE1 VARCHAR(30), DESC_FONE2 VARCHAR(30), DESC_FONE3 VARCHAR(30), DATA_HORA_LIG DATETIME,
          DATA_HORA_FIM DATETIME, DT_RESULTADO DATE, INDEX schedule_customer (CLIENTE)) ENGINE=InnoDB;
        INSERT INTO campanhas_clientes (CLIENTE, CONCLUIDO) VALUES (10,'SIM'),(10,NULL);`);

      const save = changes => {
        const command = parseScheduleCreate({ ...payload, ...changes });
        return db.transaction("nunes", scheduleCreateOperation, scheduleHolidayTables("nunes", scheduleCreateTables, command.scheduledAt),
          tx => createSchedule(tx, command));
      };
      await assert.rejects(save({ actorId: 2 }), { code: "TENANT_SCHEDULE_CREATE_FORBIDDEN" });
      await assert.rejects(save({ customerId: 11 }), { code: "TENANT_SCHEDULE_CREATE_FORBIDDEN" });
      await assert.rejects(save({ customerId: 12 }), { code: "TENANT_SCHEDULE_CREATE_INACTIVE" });
      await assert.rejects(save({ operatorId: 4 }), { code: "TENANT_SCHEDULE_CREATE_OPERATOR" });
      await assert.rejects(save({ campaignId: 999 }), { code: "TENANT_SCHEDULE_CREATE_CAMPAIGN" });

      const saved = process.env.G02_ENABLED_INSTANCES;
      process.env.G02_ENABLED_INSTANCES = "nunes";
      try {
        await admin.query(`CREATE TABLE parametros (CODIGO INT PRIMARY KEY, AGENDA_FERIADO VARCHAR(3)) ENGINE=InnoDB;
          CREATE TABLE feriados (CODIGO INT PRIMARY KEY, DATA DATE) ENGINE=InnoDB;
          INSERT INTO parametros VALUES (1,'NAO'); INSERT INTO feriados VALUES (1,'2026-12-02');`);
        await assert.rejects(save({}), { code: "TENANT_SCHEDULE_HOLIDAY_BLOCKED" });
        assert.equal((await admin.query("SELECT COUNT(*) AS total FROM campanhas_clientes WHERE CONCLUIDO='NAO'"))[0][0].total, 0);
      } finally {
        if (saved === undefined) delete process.env.G02_ENABLED_INSTANCES;
        else process.env.G02_ENABLED_INSTANCES = saved;
      }

      const results = await Promise.allSettled([save({}), save({ actorId: 3, operatorId: 5, campaignId: 5 })]);
      const winner = results.findIndex(result => result.status === "fulfilled");
      assert.ok(winner >= 0);
      assert.equal(results[1 - winner].reason?.code, "TENANT_SCHEDULE_CREATE_PENDING");
      const [rows] = await admin.query(`SELECT CODIGO AS id, CAMPANHA AS campaign, OPERADOR AS operator,
        CAST(DT_AGENDAMENTO AS CHAR) AS scheduledAt, MANUAL AS manual, FONE1 AS firstPhone, FONE2 AS secondPhone,
        DESC_FONE1 AS description, DATA_HORA_LIG AS calledAt FROM campanhas_clientes WHERE CONCLUIDO='NAO'`);
      assert.deepEqual(rows, [{ id: results[winner].value.scheduleId, campaign: winner === 0 ? 4 : 5,
        operator: winner === 0 ? 2 : 5, scheduledAt: "2026-12-02 09:30:00", manual: "S", firstPhone: "11912345678",
        secondPhone: "2134567890", description: "Comercial", calledAt: null }]);
    } finally {
      await db.close();
      await admin.query(`DROP DATABASE IF EXISTS \`${name}\``);
      await admin.end();
    }
  });
}
