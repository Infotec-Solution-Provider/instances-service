const assert = require("node:assert/strict");
const test = require("node:test");
const { setTimeout: pause } = require("node:timers/promises");
const mysql = require("mysql2/promise");
const isolatedMysqlPorts = require("./isolated-mysql-ports.cjs");
const { tenantDatabaseConfig } = require("../dist/tenant-database/config");
const { createTenantMysqlPool } = require("../dist/tenant-database/mysql-pool");
const { TenantDatabase } = require("../dist/tenant-database/tenant-database");
const {
  holidayBlockedCode, requireHolidaySchedulingAllowed, scheduleHolidayTables,
} = require("../dist/tenant-database/schedule-holiday");

for (const port of isolatedMysqlPorts("SCHEDULE_HOLIDAY_MYSQL_PORTS", [14355, 14380])) {
  test(`MySQL ${port}: holiday guard serializes calendar changes with appointment writes`, {
    skip: process.env.RUN_SCHEDULE_HOLIDAY_MYSQL !== "1",
  }, async (t) => {
    const saved = process.env.G02_ENABLED_INSTANCES;
    process.env.G02_ENABLED_INSTANCES = "calendar-fixture";
    t.after(() => {
      if (saved === undefined) delete process.env.G02_ENABLED_INSTANCES;
      else process.env.G02_ENABLED_INSTANCES = saved;
    });
    const database = `schedule_holiday_${process.pid}_${port}`;
    const address = { host: "127.0.0.1", port, user: "root", password: "" };
    const admin = await mysql.createConnection({ ...address, multipleStatements: true });
    const db = new TenantDatabase(async tenant => ({ ...address, tenant, database }),
      tenantDatabaseConfig({}), createTenantMysqlPool);
    const day = "2026-12-25";
    const at = day + " 09:30:00";
    const create = async (tenant, afterGuard = async () => {}) => db.transaction(
      tenant, "telephony.schedule.edit", scheduleHolidayTables(tenant, ["campanhas_clientes"], at),
      async tx => {
        await requireHolidaySchedulingAllowed(tx, at);
        await afterGuard();
        return tx.execute("INSERT INTO campanhas_clientes (DT_AGENDAMENTO) VALUES (?)", [at]);
      },
    );

    let calendar, calendarWrite, resumeAppointment;
    try {
      await admin.query(`CREATE DATABASE \`${database}\`; USE \`${database}\`;
        CREATE TABLE parametros (CODIGO INT PRIMARY KEY, AGENDA_FERIADO VARCHAR(3)) ENGINE=InnoDB;
        CREATE TABLE feriados (CODIGO INT PRIMARY KEY, DATA DATE) ENGINE=InnoDB;
        CREATE TABLE campanhas_clientes (CODIGO INT AUTO_INCREMENT PRIMARY KEY, DT_AGENDAMENTO DATETIME) ENGINE=InnoDB;
        INSERT INTO parametros VALUES (1,'NAO'),(2,'SIM');`);
      calendar = await mysql.createConnection({ ...address, database });
      let guardComplete;
      const checked = new Promise(resolve => { guardComplete = resolve; });
      const paused = new Promise(resolve => { resumeAppointment = resolve; });
      const appointment = create("calendar-fixture", async () => {
        guardComplete();
        await paused;
      });
      await Promise.race([checked, appointment]);
      calendarWrite = calendar.execute("INSERT INTO feriados VALUES (1,?)", [day]);
      assert.equal(await Promise.race([calendarWrite.then(() => "inserted"), pause(100, "waiting")]), "waiting");
      resumeAppointment();
      await Promise.all([appointment, calendarWrite]);

      await assert.rejects(create("calendar-fixture"), { code: holidayBlockedCode, outcome: "NOT_COMMITTED" });
      assert.equal((await admin.query("SELECT COUNT(*) AS total FROM campanhas_clientes"))[0][0].total, 1);
      await create("another-tenant");
      await admin.query("UPDATE parametros SET AGENDA_FERIADO=NULL WHERE CODIGO=1");
      await create("calendar-fixture");
      await admin.query("UPDATE parametros SET AGENDA_FERIADO='SIM' WHERE CODIGO=1");
      await create("calendar-fixture");
      assert.equal((await admin.query("SELECT COUNT(*) AS total FROM campanhas_clientes"))[0][0].total, 4);
    } finally {
      resumeAppointment?.();
      await calendarWrite?.catch(() => {});
      await calendar?.end();
      await db.close();
      await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
      await admin.end();
    }
  });
}
