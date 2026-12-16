const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const mysql = require("mysql2/promise");
const isolatedMysqlPorts = require("./isolated-mysql-ports.cjs");
const { TenantDatabase } = require("../dist/tenant-database/tenant-database");
const { tenantDatabaseConfig } = require("../dist/tenant-database/config");
const { createTenantMysqlPool } = require("../dist/tenant-database/mysql-pool");
const { createSchedule, scheduleCreateOperation, scheduleCreateTables } = require("../dist/tenant-database/schedule-create");
const { scheduleBatchOperation, parseScheduleBatchCommand, runScheduleBatch, scheduleBatchTables } =
  require("../dist/tenant-database/schedule-batch");
const { acquireDelphiQueueCandidate, selectDelphiQueueCandidate } = require("../dist/telephony-runtime/delphi-queue");

const setup = `
  CREATE TABLE operadores (CODIGO INT PRIMARY KEY,NOME VARCHAR(60),ATIVO CHAR(3), NIVEL VARCHAR(8),
    SETOR INT,HORARIO INT,LIGA_REPRESENTANTE CHAR(1)) ENGINE=InnoDB;
  INSERT INTO operadores VALUES (1,'Admin','SIM','ADMIN',2,1,'N'),(2,'Operador','SIM','ATIVO',2,1,'N'),
    (3,'Outro setor','SIM','ATIVO',3,1,'N'),(9,'Admin Geral','SIM','ADMIN',3,1,'N');
  CREATE TABLE horarios (CODIGO INT PRIMARY KEY,HORARIO_1 CHAR(3),ENTRADA_1 TIME,SAIDA_1 TIME) ENGINE=InnoDB;
  INSERT INTO horarios VALUES (1,'SIM','08:00:00','18:00:00');
  CREATE TABLE parametros (CODIGO INT PRIMARY KEY,AGENDA_SABADO CHAR(3),AGENDA_DOMINGO CHAR(3),AGENDA_FERIADO CHAR(3),
    DIAS_LIMITE_AGENDAMENTO INT,BLOQ_LIMITE_AGENDAMENTO_DIA CHAR(3),LIMITE_AGENDAMENTO_DIA INT,
    ORDERBY VARCHAR(80),SEQUENCIADEORDENACAO VARCHAR(80),ORDENACAO_APENAS_CIDADE CHAR(1),FUSO_HORARIO CHAR(1)) ENGINE=InnoDB;
  INSERT INTO parametros VALUES (1,'SIM','SIM','NAO',40,'S',2,'cc.Agenda',NULL,'N','N');
  CREATE TABLE feriados (DATA DATE PRIMARY KEY) ENGINE=InnoDB;
  CREATE TABLE uf (UF CHAR(2) PRIMARY KEY,FUSOHORARIO INT) ENGINE=InnoDB;
  INSERT INTO uf VALUES ('SP',0),('AM',-1);
  CREATE TABLE campanhas (CODIGO INT PRIMARY KEY,NOME VARCHAR(60),PAUSADA CHAR(3),PAUSAR_AG_PUBLICA CHAR(3),DATA_INI DATETIME) ENGINE=InnoDB;
  INSERT INTO campanhas VALUES (4,'Campanha 4','NAO','NAO','2020-01-01'),(5,'Campanha 5','NAO','NAO','2020-01-01');
  CREATE TABLE clientes (CODIGO INT PRIMARY KEY,ATIVO CHAR(3),OPERADOR INT,COD_CAMPANHA INT,RAZAO VARCHAR(50),
    FANTASIA VARCHAR(50),ESTADO CHAR(2),CIDADE VARCHAR(50),COD_ERP VARCHAR(20),SEGMENTO INT,SETOR INT,
    AREA1 INT,AREA2 INT,AREA3 INT,FONE1 VARCHAR(12),FONE2 VARCHAR(12),FONE3 VARCHAR(12),
    DESC_FONE1 VARCHAR(30),DESC_FONE2 VARCHAR(30),DESC_FONE3 VARCHAR(30)) ENGINE=InnoDB;
  INSERT INTO clientes (CODIGO,ATIVO,OPERADOR,COD_CAMPANHA,RAZAO,ESTADO,SETOR,AREA1,FONE1) VALUES
    (10,'SIM',2,4,'Cliente 10','SP',2,11,'912345678'),(11,'SIM',2,5,'Cliente 11','AM',2,92,'912345678'),
    (12,'SIM',2,4,'Cliente 12','SP',2,11,'912345678'),(13,'SIM',3,4,'Cliente sigiloso','SP',3,11,'912345678'),
    (14,'SIM',2,4,'Cliente 14','SP',2,11,'912345678'),(15,'SIM',2,4,'Cliente 15','AM',2,92,'912345678');
  CREATE TABLE campanhas_clientes (CODIGO INT AUTO_INCREMENT PRIMARY KEY,CLIENTE INT,CAMPANHA INT,
    OPERADOR INT,DT_AGENDAMENTO DATETIME,CONCLUIDO CHAR(3),AGENDA INT,ORDEM INT,OPERADOR_LIGACAO INT,RESULTADO INT,
    MANUAL CHAR(1),FONE1 VARCHAR(12),FONE2 VARCHAR(12),FONE3 VARCHAR(12),DESC_FONE1 VARCHAR(30),
    DESC_FONE2 VARCHAR(30),DESC_FONE3 VARCHAR(30),DATA_HORA_LIG DATETIME,DATA_HORA_FIM DATETIME,DT_RESULTADO DATE,
    INDEX por_cliente (CLIENTE),INDEX agenda_operador (OPERADOR,DT_AGENDAMENTO)) ENGINE=InnoDB;
  INSERT INTO campanhas_clientes (CLIENTE,CONCLUIDO) VALUES (12,'NAO');
  CREATE TABLE campanhasxoperadores (CAMPANHA INT,OPERADOR INT,PRIMARY KEY(CAMPANHA,OPERADOR)) ENGINE=InnoDB;
  CREATE TABLE ddd_operadores (OPERADOR INT,DDD INT) ENGINE=InnoDB;
  CREATE TABLE estados_operadores (OPERADOR INT,ESTADO CHAR(2)) ENGINE=InnoDB;
  CREATE TABLE excecoes_cidade (CIDADE VARCHAR(50)) ENGINE=InnoDB;
  CREATE TABLE excecoes_estado (ESTADO CHAR(2)) ENGINE=InnoDB;
  CREATE TABLE excecoes (COD_ERP VARCHAR(20)) ENGINE=InnoDB;
  CREATE TABLE excecoes_segmentos (SEGMENTO INT) ENGINE=InnoDB;
`;
const migration = fs.readFileSync(path.join(__dirname, "../docs/sql/20261216-crm-schedule-batch-receipts.sql"), "utf8");
const pilot = { operation: scheduleBatchOperation, actorId: 1, sectorId: 2 };
const secret = "test-only-batch-signing-key-with-over-32-bytes";

test("batch contract rejects repeated or oversized IDs, injected keys and invalid dates", () => {
  const base = { ...pilot, action: "preview", customerIds: [11, 10], scheduledAt: "2027-01-02T10:00:00", destination: { kind: "current" } };
  assert.deepEqual(parseScheduleBatchCommand(base).customerIds, [10, 11]);
  for (const changes of [{ customerIds: [10, 10] }, { customerIds: Array.from({ length: 51 }, (_, position) => position + 1) },
    { scheduledAt: "2027-02-30T10:00:00" }, { destination: { kind: "operator", operatorId: 0 } }, { tenant: "other" }]) {
    assert.throws(() => parseScheduleBatchCommand({ ...base, ...changes }), { code: "TENANT_SCHEDULE_BATCH_INVALID" });
  }
});

for (const port of isolatedMysqlPorts("SCHEDULE_BATCH_MYSQL_PORTS", [14355, 14380])) {
  test(`MySQL ${port}: preview, receipt, queue, public eligibility and transactional conflicts`, {
    skip: process.env.RUN_SCHEDULE_BATCH_MYSQL !== "1",
  }, async () => {
    const connection = { host: "127.0.0.1", port, user: "root", password: "" };
    const database = `schedule_batch_${process.pid}_${Date.now()}`;
    const admin = await mysql.createConnection({ ...connection, multipleStatements: true });
    const db = new TenantDatabase(async tenant => ({ ...connection, database, tenant }),
      tenantDatabaseConfig({}), createTenantMysqlPool);
    try {
      await admin.query(`CREATE DATABASE \`${database}\`; USE \`${database}\`; ${setup} ${migration}`);
      const [[{ nextDay }]] = await admin.query("SELECT DATE_FORMAT(DATE_ADD(CURDATE(),INTERVAL 2 DAY),'%Y-%m-%d') AS nextDay");
      const scheduledAt = nextDay + "T10:00:00";
      const selection = { scheduledAt, destination: { kind: "current" } };
      const send = (payload, auth = pilot) => {
        const input = parseScheduleBatchCommand({ ...auth, ...payload });
        return db.transaction("nunes", scheduleBatchOperation, scheduleBatchTables(input), tx => runScheduleBatch(tx, input, secret));
      };
      const preview = (customerIds, changes = {}, auth = pilot) =>
        send({ ...selection, action: "preview", customerIds, ...changes }, auth);
      const confirmPayload = ({ version, operationId, items }, changes = {}) => ({
        ...selection, action: "confirm", version, operationId, customerIds: items.filter(item => !item.reason).map(item => item.customerId), ...changes,
      });

      const initial = await preview([12, 10, 11, 13, 14]);
      assert.deepEqual(initial.items.map(item => item.reason), [null, null, "PENDING", "FORBIDDEN", "DAILY_LIMIT"]);
      assert.equal(initial.items[1].localAt, nextDay + "T09:00:00");
      assert.equal(initial.items[3].name, "Cliente #13");
      assert.equal(initial.items[1].campaign, "Campanha 5");
      assert.equal((await preview([11], { scheduledAt: nextDay + "T08:00:00" })).items[0].reason, "CUSTOMER_HOURS");
      await admin.query("INSERT INTO feriados VALUES (?)", [nextDay]);
      assert.equal((await preview([10])).items[0].reason, "HOLIDAY");
      await admin.query("DELETE FROM feriados");
      await admin.query("UPDATE campanhas SET PAUSADA='SIM' WHERE CODIGO=5");
      assert.equal((await preview([11])).items[0].reason, "CAMPAIGN_PAUSED");
      await assert.rejects(send(confirmPayload(initial)), { code: "TENANT_SCHEDULE_BATCH_CHANGED" });
      assert.equal((await admin.query("SELECT * FROM crm_schedule_batch_receipts"))[0].length, 0);
      assert.equal((await admin.query("SELECT * FROM campanhas_clientes WHERE CLIENTE IN (10,11)"))[0].length, 0);
      await admin.query("UPDATE campanhas SET PAUSADA='NAO' WHERE CODIGO=5");

      const request = confirmPayload(await preview([10, 11, 12]));
      await admin.query(`
        ALTER TABLE campanhas_clientes ADD UNIQUE fixture_unique_phone (OPERADOR,FONE1);
        INSERT INTO campanhas_clientes (CLIENTE,CONCLUIDO,OPERADOR,FONE1) VALUES (15,'SIM',2,'92912345678')
      `);
      await assert.rejects(send(request), { code: "TENANT_DUPLICATE_KEY" });
      assert.equal((await admin.query("SELECT * FROM campanhas_clientes WHERE CLIENTE IN (10,11)"))[0].length, 0);
      assert.equal((await admin.query("SELECT * FROM crm_schedule_batch_receipts"))[0].length, 0);
      await admin.query("DELETE FROM campanhas_clientes WHERE CLIENTE=15; ALTER TABLE campanhas_clientes DROP INDEX fixture_unique_phone");
      const result = await send(request);
      assert.deepEqual(result.items.map(item => item.customerId), [10, 11]);
      assert.deepEqual(await send(request), result);
      assert.deepEqual(await send({ action: "receipt", operationId: request.operationId }), result);
      await assert.rejects(send({ ...request, scheduledAt: nextDay + "T11:00:00" }), { code: "TENANT_SCHEDULE_BATCH_OPERATION_CONFLICT" });
      await assert.rejects(send({ action: "receipt", operationId: request.operationId }, { ...pilot, actorId: 9, sectorId: 3 }),
        { code: "TENANT_SCHEDULE_BATCH_FORBIDDEN" });
      const [saved] = await admin.query("SELECT CLIENTE,CAMPANHA,OPERADOR,AGENDA,CAST(DT_AGENDAMENTO AS CHAR) AS due FROM campanhas_clientes WHERE CLIENTE IN (10,11) ORDER BY CLIENTE");
      assert.deepEqual(saved, [
        { CLIENTE: 10, CAMPANHA: 4, OPERADOR: 2, AGENDA: 0, due: nextDay + " 10:00:00" },
        { CLIENTE: 11, CAMPANHA: 5, OPERADOR: 2, AGENDA: 0, due: nextDay + " 10:00:00" },
      ]);
      const queueAt = (referenceAt, operator, claim = false) => db.transaction("nunes", "telephony.queue", ["campanhas_clientes"], tx => {
        const clocked = {
          ...tx,
          execute: (sql, params) => sql.includes("AS referenceAt") ?
            tx.execute(sql.replace("COALESCE(@inpulse_crm_transfer_at, NOW())", "CAST(? AS DATETIME)"), [referenceAt, ...params]) :
            tx.execute(sql, params),
        };
        return claim ? acquireDelphiQueueCandidate(clocked, operator, []) : selectDelphiQueueCandidate(clocked, operator);
      });
      assert.equal((await queueAt(nextDay + " 09:59:59", 2)).candidate, null);
      assert.equal(Number((await queueAt(nextDay + " 10:00:00", 2)).candidate.row.CODIGO), result.items[0].scheduleId);

      await admin.query("UPDATE parametros SET LIMITE_AGENDAMENTO_DIA=10");
      assert.equal((await preview([14])).items[0].reason, "OCCUPIED");
      assert.equal((await preview([14], { destination: { kind: "operator", operatorId: 3 } })).items[0].reason, "OPERATOR");
      const global = { ...pilot, actorId: 9, sectorId: 3 };
      const publicDestination = { destination: { kind: "public" } };
      assert.equal((await preview([14], publicDestination, global)).items[0].reason, "PUBLIC_UNAVAILABLE");
      await admin.query(`
        CREATE TABLE telephony_runtime_policy (id INT PRIMARY KEY, enabled TINYINT) ENGINE=InnoDB;
        INSERT INTO telephony_runtime_policy VALUES (1,1);
        CREATE TABLE telephony_queue_reservations (schedule_id INT PRIMARY KEY) ENGINE=InnoDB;
      `);
      assert.equal((await send({ action: "options" }, global)).publicAvailable, true);
      assert.equal((await send({ action: "options" })).publicAvailable, false);
      assert.equal((await preview([14], publicDestination, global)).items[0].reason, "NO_PUBLIC_OPERATOR");
      await admin.query("INSERT INTO campanhasxoperadores VALUES (4,3); UPDATE campanhas SET PAUSAR_AG_PUBLICA='SIM' WHERE CODIGO=4");
      assert.equal((await preview([14], publicDestination, global)).items[0].reason, "PUBLIC_PAUSED");
      await admin.query("UPDATE campanhas SET PAUSAR_AG_PUBLICA='NAO' WHERE CODIGO=4");
      const publicPreview = await preview([14], publicDestination, global);
      assert.equal(publicPreview.items[0].reason, null);
      const publicResult = await send(confirmPayload(publicPreview, publicDestination), global);
      assert.equal(Number((await queueAt(nextDay + " 10:00:00", 3)).candidate.row.CODIGO), publicResult.items[0].scheduleId);
      await admin.query("UPDATE campanhas SET PAUSAR_AG_PUBLICA='SIM' WHERE CODIGO=4");
      assert.equal((await queueAt(nextDay + " 10:00:00", 3)).candidate, null);
      assert.equal(await queueAt(nextDay + " 10:00:00", 3, true), null);
      await admin.query("UPDATE campanhas SET PAUSAR_AG_PUBLICA='NAO' WHERE CODIGO=4");
      const claimed = await queueAt(nextDay + " 10:00:00", 3, true);
      assert.equal(claimed.branch, "q2");
      assert.equal(Number(claimed.row.CODIGO), publicResult.items[0].scheduleId);

      const later = { scheduledAt: nextDay + "T11:00:00" };
      const race = confirmPayload(await preview([15], later), later);
      const attempts = await Promise.allSettled([
        send(race),
        db.transaction("nunes", scheduleCreateOperation, scheduleCreateTables, tx =>
          createSchedule(tx, { actorId: 1, customerId: 15, campaignId: 4, operatorId: 2, ...later })),
      ]);
      assert.equal(attempts.filter(attempt => attempt.status === "fulfilled").length, 1);
      assert.equal((await admin.query("SELECT * FROM campanhas_clientes WHERE CLIENTE=15 AND CONCLUIDO='NAO'"))[0].length, 1);
    } finally {
      await db.close();
      await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
      await admin.end();
    }
  });
}
