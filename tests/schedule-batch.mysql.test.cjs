const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const mysql = require("mysql2/promise");
const isolatedMysqlPorts = require("./isolated-mysql-ports.cjs");
const { coverageFixture, withCoverage } = require("./coverage-fixture.cjs");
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
  const hundred = Array.from({ length: 100 }, (_, position) => position + 1);
  assert.deepEqual(parseScheduleBatchCommand({ ...base, customerIds: hundred }).customerIds, hundred);
  const { customerIds, destination, ...when } = base;
  assert.deepEqual(parseScheduleBatchCommand({ ...when, scheduleIds: hundred }).scheduleIds, hundred);
  for (const changes of [{ customerIds: [10, 10] }, { customerIds: [...hundred, 101] }, { scheduleIds: [1] },
    { scheduledAt: "2027-02-30T10:00:00" }, { destination: { kind: "operator", operatorId: 0 } }, { tenant: "other" }]) {
    assert.throws(() => parseScheduleBatchCommand({ ...base, ...changes }), { code: "TENANT_SCHEDULE_BATCH_INVALID" });
  }
});

test("regular rescheduling accepts optional destination and priority only for the intended operation", () => {
  const base = { ...pilot, action: "preview", scheduledAt: "2027-01-02T10:00:00" };
  const move = { ...base, scheduleIds: [1] };
  assert.deepEqual(parseScheduleBatchCommand(move).destination, { kind: "current" });
  assert.equal(parseScheduleBatchCommand(move).priority, undefined);
  for (const destination of [{ kind: "current" }, { kind: "public" }, { kind: "operator", operatorId: 2 }]) {
    const command = parseScheduleBatchCommand({ ...move, destination, priority: "supervisor" });
    assert.deepEqual(command.destination, destination);
    assert.equal(command.priority, "supervisor");
  }
  assert.equal(parseScheduleBatchCommand({ ...move, priority: "normal" }).priority, "normal");
  const explicit = { destination: { kind: "current" }, priority: "normal" };
  for (const invalid of [
    { ...move, priority: -250 }, { ...move, priority: null }, { ...move, priority: "urgent" },
    { ...move, destination: { kind: "operator", operatorId: 0 } },
    { ...move, destination: { kind: "public", operatorId: 2 } },
    { ...base, ...explicit, customerIds: [10] }, { ...move, ...explicit, resolveReview: true },
    { ...move, ...explicit, temporary: { expiresOn: "2027-01-02", priority: "supervisor" } },
  ]) assert.throws(() => parseScheduleBatchCommand(invalid), { code: "TENANT_SCHEDULE_BATCH_INVALID" });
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
        return db.transaction("nunes", scheduleBatchOperation, scheduleBatchTables(input, "nunes"), tx => runScheduleBatch(tx, input, secret));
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
      await admin.query("UPDATE clientes SET ESTADO=NULL,CIDADE=NULL WHERE CODIGO=11");
      const fallback = (await preview([11])).items[0];
      assert.equal(fallback.fallbackCount, 1);
      assert.equal(fallback.localAt, nextDay + "T10:00:00");
      assert.equal(fallback.reason, null);
      await admin.query("UPDATE clientes SET ESTADO='AM',CIDADE='Manaus' WHERE CODIGO=11");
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

      const move = { scheduleIds: result.items.map(item => item.scheduleId), scheduledAt: nextDay + "T12:00:00" };
      const [firstId, secondId] = move.scheduleIds;
      await admin.query(`CREATE TABLE campanhas_clientes_validade (codigo_campanhaclientes INT PRIMARY KEY, FLG_PROCESSADO CHAR(1)) ENGINE=InnoDB;
        INSERT INTO campanhas_clientes_validade VALUES (${secondId},'N')`);
      assert.deepEqual((await send({ ...move, action: "preview" })).items.map(item => item.reason), [null, "SCHEDULE_VALIDITY"]);
      await admin.query("DELETE FROM campanhas_clientes_validade");
      assert.deepEqual((await send({ ...move, action: "preview", activeScheduleIds: [firstId] })).items.map(item => item.reason),
        ["SCHEDULE_BUSY", null]);
      const review = await send({ ...move, action: "preview" });
      assert.deepEqual(review.items.map(item => [item.scheduleId, item.reason]), [[firstId, null], [secondId, null]]);
      const update = { ...move, action: "confirm", version: review.version, operationId: review.operationId };
      await admin.query("UPDATE campanhas_clientes SET DATA_HORA_LIG=? WHERE CODIGO=?", [nextDay + " 09:00:00", secondId]);
      await assert.rejects(send(update), { code: "TENANT_SCHEDULE_BATCH_CHANGED" });
      await admin.query("UPDATE campanhas_clientes SET DATA_HORA_LIG=NULL WHERE CODIGO=?", [secondId]);
      await admin.query(`ALTER TABLE campanhas_clientes ADD UNIQUE fixture_campaign_slot (CAMPANHA,DT_AGENDAMENTO);
        INSERT INTO campanhas_clientes (CLIENTE,CAMPANHA,CONCLUIDO,DT_AGENDAMENTO) VALUES (15,5,'SIM','${nextDay} 12:00:00')`);
      await assert.rejects(send(update), { code: "TENANT_DUPLICATE_KEY" });
      const [unchanged] = await admin.query(
        "SELECT CAST(DT_AGENDAMENTO AS CHAR) AS due FROM campanhas_clientes WHERE CODIGO IN (?,?)", move.scheduleIds,
      );
      assert.deepEqual(unchanged.map(item => item.due), [nextDay + " 10:00:00", nextDay + " 10:00:00"]);
      await admin.query("DELETE FROM campanhas_clientes WHERE CLIENTE=15; ALTER TABLE campanhas_clientes DROP INDEX fixture_campaign_slot");
      const moved = await send(update);
      assert.deepEqual(moved.items, result.items);
      assert.deepEqual(await send({ ...update, activeScheduleIds: [firstId] }), moved);
      assert.deepEqual(await send({ action: "receipt", operationId: update.operationId }), moved);
      const [updated] = await admin.query(
        "SELECT CLIENTE,CAMPANHA,OPERADOR,AGENDA,CAST(DT_AGENDAMENTO AS CHAR) AS due FROM campanhas_clientes WHERE CODIGO IN (?,?) ORDER BY CLIENTE",
        move.scheduleIds,
      );
      assert.deepEqual(updated, saved.map(item => ({ ...item, due: nextDay + " 12:00:00" })));

      await admin.query("UPDATE parametros SET LIMITE_AGENDAMENTO_DIA=10");
      assert.equal((await preview([14], { scheduledAt: move.scheduledAt })).items[0].reason, null);
      assert.equal((await preview([14], { scheduledAt: nextDay + "T12:01:00" })).items[0].reason, "OCCUPIED");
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
      const publicMove = { scheduleIds: [publicResult.items[0].scheduleId], scheduledAt: nextDay + "T10:30:00" };
      const publicReview = await send({ ...publicMove, action: "preview" }, global);
      assert.equal(publicReview.items[0].reason, null);
      const publicMoved = await send({
        ...publicMove, action: "confirm", version: publicReview.version, operationId: publicReview.operationId,
      }, global);
      assert.deepEqual(publicMoved.items, publicResult.items);
      assert.equal((await queueAt(nextDay + " 10:00:00", 3)).candidate, null);
      await admin.query("UPDATE campanhas SET PAUSAR_AG_PUBLICA='SIM' WHERE CODIGO=4");
      assert.equal((await queueAt(nextDay + " 10:30:00", 3)).candidate, null);
      assert.equal(await queueAt(nextDay + " 10:30:00", 3, true), null);
      await admin.query("UPDATE campanhas SET PAUSAR_AG_PUBLICA='NAO' WHERE CODIGO=4");
      const claimed = await queueAt(nextDay + " 10:30:00", 3, true);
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

      const page = Array.from({ length: 100 }, (_, index) => index + 100);
      await admin.query("UPDATE parametros SET BLOQ_LIMITE_AGENDAMENTO_DIA='N'");
      await admin.query(`INSERT INTO clientes (CODIGO,ATIVO,OPERADOR,COD_CAMPANHA,RAZAO,ESTADO,SETOR,AREA1,FONE1)
        VALUES ${page.map(id => `(${id},'SIM',2,4,'Cliente ${id}','SP',2,11,'912345678')`).join(",")}`);
      const pageDate = { scheduledAt: nextDay + "T14:00:00" };
      const pageSaved = await send(confirmPayload(await preview(page, pageDate), pageDate));
      assert.deepEqual(pageSaved.items.map(item => item.customerId), page);
      const pageMove = { scheduleIds: pageSaved.items.map(item => item.scheduleId), scheduledAt: nextDay + "T15:00:00" };
      const pageReview = await send({ ...pageMove, action: "preview" });
      assert.equal(pageReview.items.filter(item => !item.reason).length, 100);
      const pageMoved = await send({ ...pageMove, action: "confirm", version: pageReview.version, operationId: pageReview.operationId });
      assert.deepEqual(pageMoved.items, pageSaved.items);

      // A reassignment or priority change can keep the date, even without temporary scheduling.
      const single = { scheduleIds: [firstId], scheduledAt: move.scheduledAt };
      const assign = { ...single, destination: { kind: "operator", operatorId: 3 } };
      const prepare = async change => {
        const { items, version, operationId } = await send({ ...change, action: "preview" }, global);
        assert.deepEqual(items.map(item => item.reason), change.scheduleIds.map(() => null));
        return { ...change, action: "confirm", version, operationId };
      };
      const readSchedule = async () => (await admin.execute(
        "SELECT OPERADOR,AGENDA,ORDEM,CAST(DT_AGENDAMENTO AS CHAR) AS due FROM campanhas_clientes WHERE CODIGO=?", [firstId],
      ))[0][0];
      await admin.execute("UPDATE campanhas_clientes SET AGENDA=-240,ORDEM=9 WHERE CODIGO=?", [firstId]);
      await assert.rejects(send({ ...assign, action: "preview" }, { ...pilot, actorId: 2 }),
        { code: "TENANT_SCHEDULE_BATCH_FORBIDDEN" });
      assert.equal((await send({ ...assign, action: "preview" })).items[0].reason, "OPERATOR");
      assert.equal((await send({ ...single, ...publicDestination, action: "preview" })).items[0].reason, "PUBLIC_UNAVAILABLE");
      const reassign = await prepare(assign);
      await admin.query("UPDATE operadores SET ATIVO='NAO' WHERE CODIGO=3");
      await assert.rejects(send(reassign, global), { code: "TENANT_SCHEDULE_BATCH_CHANGED" });
      await admin.query("UPDATE operadores SET ATIVO='SIM' WHERE CODIGO=3");
      await send(reassign, global);
      const reassigned = { OPERADOR: 3, AGENDA: -240, ORDEM: 9, due: nextDay + " 12:00:00" };
      assert.deepEqual(await readSchedule(), reassigned);
      assert.equal((await admin.query("SELECT OPERADOR FROM clientes WHERE CODIGO=10"))[0][0].OPERADOR, 2);

      const supervisor = await prepare({ ...single, priority: "supervisor" });
      await assert.rejects(send({ ...supervisor, priority: "normal" }, global), { code: "TENANT_SCHEDULE_BATCH_CHANGED" });
      assert.deepEqual(await readSchedule(), reassigned);
      const promoted = await send(supervisor, global);
      assert.deepEqual(await send(supervisor, global), promoted);
      await assert.rejects(send({ ...supervisor, priority: "normal" }, global), { code: "TENANT_SCHEDULE_BATCH_OPERATION_CONFLICT" });
      assert.deepEqual(await readSchedule(), { ...reassigned, AGENDA: -250, ORDEM: 0 });
      assert.equal((await send({ ...assign, action: "preview", priority: "supervisor" }, global)).items[0].reason, "SAME_DATE");

      const toPublic = await prepare({ ...single, ...publicDestination, priority: "normal" });
      await send(toPublic, global);
      assert.deepEqual(await readSchedule(), { ...reassigned, OPERADOR: 0, AGENDA: 1, ORDEM: 0 });
      const keepPublic = await prepare({ ...single, ...publicDestination, scheduledAt: nextDay + "T13:00:00" });
      const published = await send(keepPublic, global);
      assert.deepEqual(await send(keepPublic, global), published);
      assert.deepEqual(await readSchedule(), { OPERADOR: 0, AGENDA: 1, ORDEM: 0, due: nextDay + " 13:00:00" });
      assert.equal((await admin.execute(
        "SELECT 1 FROM crm_schedule_batch_public_items WHERE schedule_id=? AND customer_id=10", [firstId],
      ))[0].length, 1);

      const mixed = await prepare({ ...move, scheduledAt: nextDay + "T16:00:00",
        destination: { kind: "operator", operatorId: 3 }, priority: "supervisor" });
      assert.deepEqual((await send(mixed, global)).items, result.items);
      const [assigned] = await admin.execute(
        "SELECT OPERADOR,AGENDA,ORDEM,CAST(DT_AGENDAMENTO AS CHAR) AS due FROM campanhas_clientes WHERE CODIGO IN (?,?)",
        move.scheduleIds,
      );
      assert.deepEqual(assigned, move.scheduleIds.map(() => ({ ...reassigned, AGENDA: -250, ORDEM: 0, due: nextDay + " 16:00:00" })));
      // Priority alone consumes no new slot, even for a shared release time.
      const sameSlot = await prepare({ scheduleIds: move.scheduleIds, scheduledAt: mixed.scheduledAt, priority: "normal" });
      await send(sameSlot, global);
      assert.equal((await readSchedule()).AGENDA, 1);
      const shared = { scheduleIds: [pageMove.scheduleIds[0]], scheduledAt: mixed.scheduledAt,
        destination: mixed.destination, priority: "normal" };
      assert.equal((await send({ ...shared, action: "preview", scheduledAt: nextDay + "T15:59:00" }, global)).items[0].reason, "OCCUPIED");
      assert.equal((await send(await prepare(shared), global)).items[0].scheduleId, pageMove.scheduleIds[0]);

      const transfer = await coverageFixture(admin);
      await withCoverage("nunes", async () => {
        const coverageId = await transfer(firstId, "preserve");
        const status = async () => (await admin.execute(
          "SELECT status FROM crm_schedule_coverage_items WHERE coverage_id=?", [coverageId],
        ))[0][0].status;
        await send(await prepare({ ...assign, scheduledAt: mixed.scheduledAt, priority: "supervisor" }), global);
        assert.equal(await status(), "active");
        await send(await prepare({ ...single, scheduledAt: mixed.scheduledAt, destination: { kind: "operator", operatorId: 2 } }), global);
        assert.equal(await status(), "moved");
      });
    } finally {
      await db.close();
      await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
      await admin.end();
    }
  });
}

const {
  expireTemporarySchedules, temporaryExpiryOperation, temporaryScheduleDestination, temporaryScheduleEnabled,
} = require("../dist/tenant-database/schedule-temporary");
const temporaryMigration = fs.readFileSync(path.join(__dirname, "../docs/sql/20261216-crm-schedule-temporary.sql"), "utf8");

test("temporary batch rejects expiry before the scheduled day and invalid priority", () => {
  const input = { ...pilot, action: "preview", scheduleIds: [1], scheduledAt: "2027-01-02T10:00:00",
    destination: { kind: "operator", operatorId: 3 }, temporary: { expiresOn: "2027-01-02", priority: "supervisor" } };
  assert.deepEqual(parseScheduleBatchCommand(input).temporary, input.temporary);
  for (const temporary of [{ expiresOn: "2027-01-01", priority: "normal" },
    { expiresOn: "2027-01-02", priority: "urgent" }, { expiresOn: "2027-01-2", priority: "normal" }]) {
    assert.throws(() => parseScheduleBatchCommand({ ...input, temporary }), { code: "TENANT_SCHEDULE_BATCH_INVALID" });
  }
});

function setTemporaryTestEnvironment(t, values) {
  const before = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  const apply = env => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  apply(values);
  t.after(() => apply(before));
}

test("temporary batch pins the Infotec target and requires activation only for new changes", t => {
  setTemporaryTestEnvironment(t, {
    ADMIN_ENVIRONMENT: "homolog",
    CRM_LOCAL_QUEUE_TENANTS: undefined,
    SCHEDULE_TEMPORARY_ENABLED_INSTANCES: "suprimaxxi",
  });
  assert.deepEqual(temporaryScheduleDestination("infotec"), {
    host: "127.0.0.1", port: 3306, database: "crm-sgr-infotec-prod",
  });
  assert.equal(temporaryScheduleEnabled("infotec"), false);
  assert.equal(temporaryScheduleEnabled("suprimaxxi"), true);
  assert.equal(temporaryScheduleDestination("odim"), undefined);
  process.env.SCHEDULE_TEMPORARY_ENABLED_INSTANCES = "suprimaxxi,infotec";
  assert.equal(temporaryScheduleEnabled("infotec"), true);
  process.env.ADMIN_ENVIRONMENT = "production";
  assert.equal(temporaryScheduleEnabled("infotec"), false);
  assert.equal(temporaryScheduleDestination("suprimaxxi"), undefined);
});

for (const port of isolatedMysqlPorts("SCHEDULE_BATCH_MYSQL_PORTS", [14355, 14380])) {
  test(`MySQL ${port}: monitor uses historical forecast in preview, confirmation and audit`, {
    skip: process.env.RUN_SCHEDULE_BATCH_MYSQL !== "1",
  }, async t => {
    setTemporaryTestEnvironment(t, { ADMIN_ENVIRONMENT: "homolog", CRM_LOCAL_QUEUE_TENANTS: undefined });
    const connection = { host: "127.0.0.1", port, user: "root", password: "" };
    const database = `schedule_forecast_${process.pid}_${Date.now()}`;
    const admin = await mysql.createConnection({ ...connection, multipleStatements: true });
    const db = new TenantDatabase(async tenant => ({ ...connection, database, tenant }));
    const send = payload => {
      const input = parseScheduleBatchCommand({ ...pilot, ...payload, sectorId: null });
      return db.transaction("infotec", scheduleBatchOperation, scheduleBatchTables(input, "infotec"),
        tx => runScheduleBatch(tx, input, secret));
    };
    try {
      const repurchase = fs.readFileSync(path.join(__dirname, "../docs/sql/20261222-crm-repurchase.sql"), "utf8");
      await admin.query(`CREATE DATABASE ${database}; USE ${database}; ${setup} ${migration}
        ALTER TABLE parametros ADD BLOQUEAR_AGENDAMENTO_FORA_PERIODO_RECOMPRA CHAR(1);
        ALTER TABLE clientes ADD DATA_ULT_COMPRA DATE, ADD PERIODO_RECOMPRA INT;
        UPDATE clientes SET DATA_ULT_COMPRA=CURDATE(),PERIODO_RECOMPRA=90 WHERE CODIGO=10;
        CREATE TABLE compras(CLIENTE INT, DATA DATE, SITUACAO CHAR(1), INDEX por_cliente(CLIENTE)) ENGINE=InnoDB;
        INSERT INTO compras VALUES (10,CURDATE()-INTERVAL 5 DAY,'A'),(10,CURDATE()-INTERVAL 1 DAY,NULL),
          (10,CURDATE(),'A'),(10,CURDATE(),'A'),(10,CURDATE()-INTERVAL 100 DAY,'C');
        INSERT INTO campanhas_clientes (CODIGO, CLIENTE, CAMPANHA, OPERADOR, DT_AGENDAMENTO, CONCLUIDO, AGENDA, ORDEM, FONE1)
          VALUES (101,10,4,2,'2020-01-03 11:00:00','NAO',1,1,'11900000000'),
                 (102,11,5,2,'2020-01-03 11:00:00','NAO',1,2,'11900000000');
        ${repurchase}
        UPDATE crm_repurchase_settings SET policy='REQUEST' WHERE id=1;`);
      const [[{ today, due, later }]] = await admin.query(`SELECT CAST(CURDATE() AS CHAR) today,
        CAST(CURDATE()+INTERVAL 2 DAY AS CHAR) due,CAST(CURDATE()+INTERVAL 3 DAY AS CHAR) later`);
      const select = { scheduleIds: [101,102], scheduledAt: later + "T11:00:00" };
      const preview = changes => send({ ...select, action: "preview", ...changes });
      // The Monitor projects two and a half days, so the whole second day remains valid.
      assert.equal((await preview({scheduledAt:due+"T11:00:00"})).items[0].repurchase, undefined);
      const result = await preview();
      assert.deepEqual(result.items.map(item => item.reason), [null,null]);
      assert.deepEqual(result.items[0].repurchase, {dueDate:due,daysOverdue:1,basis:"history"});
      assert.equal(result.items[1].repurchase, undefined);
      const confirm = { ...select, action:"confirm", operationId: result.operationId, version: result.version };
      await assert.rejects(send(confirm), {code:"TENANT_REPURCHASE_CONFIRM"});
      await admin.query("UPDATE crm_repurchase_settings SET policy='BLOCK' WHERE id=1");
      const limited = await preview();
      assert.deepEqual(limited.items.map(item=>item.reason), ["REPURCHASE_BLOCKED",null]);
      assert.deepEqual(limited.items[0].repurchase, result.items[0].repurchase);
      await admin.query("UPDATE crm_repurchase_settings SET policy='REQUEST' WHERE id=1; INSERT INTO compras VALUES(10,CURDATE()-INTERVAL 3 DAY,'A')");
      const authorized = { ...confirm, repurchase:{confirmed:true} };
      await assert.rejects(send(authorized), {code:"TENANT_SCHEDULE_BATCH_CHANGED"});
      assert.equal((await admin.query("SELECT COUNT(*) n FROM crm_repurchase_requests"))[0][0].n,0);
      await admin.query("DELETE FROM compras WHERE CLIENTE=10 AND DATA=CURDATE()-INTERVAL 3 DAY");
      await send(authorized);
      const [audit] = await admin.query("SELECT CAST(last_purchase AS CHAR) lastDate, period_days daysCount, CAST(due_date AS CHAR) dueDate, status FROM crm_repurchase_requests");
      assert.deepEqual(audit,[{lastDate:today,daysCount:2,dueDate:due,status:"APPROVED"}]);
    } finally {
      await db.close();
      await admin.query(`DROP DATABASE IF EXISTS ${database}`);
      await admin.end();
    }
  });

  test(`MySQL ${port}: Infotec uses its validity table and respects other writers on the shared agenda`, {
    skip: process.env.RUN_SCHEDULE_BATCH_MYSQL !== "1",
  }, async t => {
    setTemporaryTestEnvironment(t, {
      ADMIN_ENVIRONMENT: "homolog",
      CRM_LOCAL_QUEUE_TENANTS: undefined,
      SCHEDULE_TEMPORARY_ENABLED_INSTANCES: "infotec",
    });
    const tenant = "infotec";
    const connection = { host: "127.0.0.1", port, user: "root", password: "" };
    const database = `schedule_temporary_infotec_${process.pid}_${Date.now()}`;
    const admin = await mysql.createConnection({ ...connection, multipleStatements: true });
    const db = new TenantDatabase(async slug => ({ ...connection, database, tenant: slug }),
      tenantDatabaseConfig({}), createTenantMysqlPool);
    const signed = payload => {
      const input = parseScheduleBatchCommand({ ...pilot, sectorId: null, ...payload });
      return db.transaction(tenant, scheduleBatchOperation, scheduleBatchTables(input, tenant),
        tx => runScheduleBatch(tx, input, secret));
    };
    const clock = at => ({ tenant, execute: (sql, params) =>
      admin.execute(sql.replaceAll("@inpulse_crm_transfer_at", admin.escape(at)), params).then(([rows]) => rows) });
    const expiry = at => db.transaction(tenant, temporaryExpiryOperation, ["campanhas_clientes", "campanhas", "operadores"],
      tx => expireTemporarySchedules({ ...tx, execute: (sql, params) =>
        tx.execute(sql.replaceAll("@inpulse_crm_transfer_at", admin.escape(at)), params) }));
    const options = () => signed({ action: "options", includeTemporary: true });
    try {
      await admin.query(`CREATE DATABASE ${database}; USE ${database}; ${setup} ${migration} ${temporaryMigration}`);
      await admin.query(`
        CREATE TABLE telephony_runtime_policy (id INT PRIMARY KEY, enabled TINYINT) ENGINE=InnoDB;
        INSERT INTO telephony_runtime_policy VALUES (1,1);
        CREATE TABLE homolog_p03_telephony_queue_reservations (schedule_id INT PRIMARY KEY) ENGINE=InnoDB;
        CREATE TABLE telephony_queue_reservations (schedule_id INT PRIMARY KEY) ENGINE=InnoDB;
        CREATE TABLE campanhas_clientes_validade (
          codigo_campanhaclientes INT PRIMARY KEY, FLG_PROCESSADO CHAR(1)
        ) ENGINE=InnoDB;
        INSERT INTO campanhas_clientes (CODIGO, CLIENTE, CAMPANHA, OPERADOR, DT_AGENDAMENTO, CONCLUIDO, AGENDA, ORDEM, FONE1)
        VALUES (101,10,4,2,'2020-01-03 11:00:00','NAO',-240,17,'11900000000'),
               (102,14,4,2,'2020-01-03 14:00:00','NAO',1,8,'11900000000');
        INSERT INTO telephony_queue_reservations VALUES (101);
        INSERT INTO homolog_p03_telephony_queue_reservations VALUES (102);
      `);
      assert.equal((await options()).temporaryEnabled, undefined);
      await admin.query("CREATE TABLE homolog_p03_crm_schedule_temporary LIKE crm_schedule_temporary");
      assert.equal((await options()).temporaryEnabled, true);
      const [[{ date, tomorrow }]] = await admin.query(`
        SELECT DATE_FORMAT(DATE_ADD(CURDATE(), INTERVAL 2 DAY),'%Y-%m-%d') AS date,
               DATE_FORMAT(DATE_ADD(CURDATE(), INTERVAL 3 DAY),'%Y-%m-%d') AS tomorrow
      `);
      const selection = { scheduleIds: [101,102], scheduledAt: date + "T10:00:00",
        destination: { kind: "operator", operatorId: 3 }, temporary: { expiresOn: date, priority: "normal" } };
      const preview = () => signed({ ...selection, action: "preview" });
      assert.deepEqual((await preview()).items.map(item => item.reason), ["SCHEDULE_BUSY", "SCHEDULE_BUSY"]);
      await admin.query("DELETE FROM telephony_queue_reservations; DELETE FROM homolog_p03_telephony_queue_reservations");
      const ready = await preview();
      assert.deepEqual(ready.items.map(item => item.reason), [null, null]);
      await signed({ ...selection, action: "confirm", operationId: ready.operationId, version: ready.version });
      assert.equal((await admin.query("SELECT COUNT(*) AS n FROM crm_schedule_temporary"))[0][0].n, 0);
      const during = await selectDelphiQueueCandidate(clock(date + " 11:00:00"), 3);
      assert.ok([101,102].includes(during.candidate?.row.CODIGO));
      assert.equal((await selectDelphiQueueCandidate(clock(tomorrow + " 00:01:00"), 3)).candidate, null);
      await admin.query("INSERT INTO telephony_queue_reservations VALUES (101); INSERT INTO campanhas_clientes_validade VALUES (102,'N')");
      delete process.env.SCHEDULE_TEMPORARY_ENABLED_INSTANCES;
      assert.equal((await options()).temporaryEnabled, false);
      assert.deepEqual((await expiry(tomorrow + " 00:01:00")).counts, { IN_PROGRESS: 1, changed: 1 });
      await admin.query("DELETE FROM telephony_queue_reservations WHERE schedule_id=101");
      assert.deepEqual((await expiry(tomorrow + " 00:03:00")).counts, { restored: 1 });
      const receipt = await signed({ action: "receipt", operationId: ready.operationId });
      assert.deepEqual(receipt.validity.map(({ scheduleId, status }) => [scheduleId, status]), [[101,"restored"],[102,"changed"]]);
      const [schedules] = await admin.query(`
        SELECT CODIGO, OPERADOR, AGENDA, ORDEM, CAST(DT_AGENDAMENTO AS CHAR) AS scheduledAt
        FROM campanhas_clientes WHERE CODIGO IN (101,102) ORDER BY CODIGO
      `);
      assert.deepEqual(schedules, [
        { CODIGO: 101, OPERADOR: 2, AGENDA: -240, ORDEM: 17, scheduledAt: "2020-01-03 11:00:00" },
        { CODIGO: 102, OPERADOR: 3, AGENDA: 1, ORDEM: 0, scheduledAt: date + " 10:00:00" },
      ]);
    } finally {
      await db.close();
      await admin.query(`DROP DATABASE IF EXISTS ${database}`);
      await admin.end();
    }
  });
}

for (const port of isolatedMysqlPorts("SCHEDULE_BATCH_MYSQL_PORTS", [14355, 14380])) {
  test(`MySQL ${port}: temporary public queue, expiry, restore and review`, {
    skip: process.env.RUN_SCHEDULE_BATCH_MYSQL !== "1",
  }, async () => {
    const connection = { host: "127.0.0.1", port, user: "root", password: "" };
    const database = `schedule_temporary_${process.pid}_${Date.now()}`;
    const admin = await mysql.createConnection({ ...connection, multipleStatements: true });
    const db = new TenantDatabase(async tenant => ({ ...connection, database, tenant }), tenantDatabaseConfig({}), createTenantMysqlPool);
    const tables = ["campanhas_clientes", "campanhas", "operadores"];
    const signed = (payload) => {
      const input = parseScheduleBatchCommand({ ...pilot, sectorId: null, ...payload });
      return db.transaction("suprimaxxi", scheduleBatchOperation, scheduleBatchTables(input, "suprimaxxi"), tx => runScheduleBatch(tx, input, secret));
    };
    const clock = at => ({ tenant: "suprimaxxi", execute: (sql, params) => admin.execute(
      sql.replaceAll("@inpulse_crm_transfer_at", admin.escape(at)).replaceAll("@inpulse_crm_utc_at", admin.escape(at)), params,
    ).then(([rows]) => rows) });
    const agenda = async (id) => (await admin.execute(
      "SELECT OPERADOR,AGENDA,ORDEM,CAST(DT_AGENDAMENTO AS CHAR) AS scheduledAt FROM campanhas_clientes WHERE CODIGO=?", [id],
    ))[0][0];
    const expire = at => db.transaction("suprimaxxi", temporaryExpiryOperation, tables, tx =>
      expireTemporarySchedules({ ...tx, execute: (sql, params) => tx.execute(
        sql.replaceAll("@inpulse_crm_transfer_at", admin.escape(at)), params,
      ) }),
    ).then(result => result.counts);
    try {
      await admin.query(`CREATE DATABASE ${database}; USE ${database}; ${setup} ${migration} ${temporaryMigration}`);
      await admin.query(`
        CREATE TABLE telephony_runtime_policy (id INT PRIMARY KEY, enabled TINYINT) ENGINE=InnoDB;
        INSERT INTO telephony_runtime_policy VALUES (1,1);
        CREATE TABLE telephony_queue_reservations (schedule_id INT PRIMARY KEY) ENGINE=InnoDB;
        CREATE TABLE campanhas_clientes_validade (
          codigo_campanhaclientes INT PRIMARY KEY,FLG_PROCESSADO CHAR(1)
        ) ENGINE=InnoDB;
        INSERT INTO campanhasxoperadores VALUES (4,3),(5,3);
        INSERT INTO campanhas_clientes (CODIGO,CLIENTE,CAMPANHA,OPERADOR,DT_AGENDAMENTO,CONCLUIDO,AGENDA,ORDEM,FONE1)
          VALUES (101,10,4,2,'2020-01-03 11:00:00','NAO',-240,17,'11900000000'),
          (102,11,5,2,'2020-01-03 12:00:00','NAO',1,4,'92900000000'),
          (103,14,4,2,'2020-01-03 14:00:00','NAO',1,8,'11900000000'),
          (104,15,4,3,'2020-01-03 15:00:00','NAO',1,9,'92900000000'),
          (105,13,4,2,'2020-01-03 16:00:00','NAO',1,10,'11900000000');
        INSERT INTO campanhas_clientes_validade VALUES (105,'N');
      `);
      const [[{ date, expired }]] = await admin.query("SELECT DATE_FORMAT(DATE_ADD(CURDATE(),INTERVAL 2 DAY),'%Y-%m-%d') AS date, DATE_FORMAT(DATE_ADD(CURDATE(),INTERVAL 3 DAY),'%Y-%m-%d') AS expired");
      const selection = { scheduleIds: [101,102,103,104,105], scheduledAt: date + "T10:00:00",
        destination: { kind: "public" }, temporary: { expiresOn: date, priority: "normal" } };
      const preview = await signed({ ...selection, action: "preview" });
      assert.deepEqual(preview.items.map(item => item.reason), [null,null,null,null,"SCHEDULE_VALIDITY"]);
      assert.deepEqual(preview.items[0].original, { operator: "Operador", scheduledAt: "2020-01-03 11:00:00", agenda: -240, order: 17 });
      const request = { ...selection, action: "confirm", scheduleIds: [101,102,103,104],
        operationId: preview.operationId, version: preview.version };
      await assert.rejects(signed({ ...request, activeScheduleIds: [101] }), { code: "TENANT_SCHEDULE_BATCH_CHANGED" });
      const result = await signed(request);
      assert.deepEqual(await signed({ ...request, activeScheduleIds: [101] }), result);
      assert.deepEqual(await agenda(101), { OPERADOR: 0, AGENDA: 1, ORDEM: 0, scheduledAt: date + " 10:00:00" });
      assert.equal((await admin.execute("SELECT OPERADOR FROM clientes WHERE CODIGO=10"))[0][0].OPERADOR, 2);
      assert.deepEqual(await expire(date + " 23:59:59"), {});
      const during = await selectDelphiQueueCandidate(clock(date + " 10:00:00"), 3);
      assert.ok(during.candidate);
      await admin.query("UPDATE campanhas_clientes SET CONCLUIDO='SIM',RESULTADO=7 WHERE CODIGO=102; UPDATE campanhas_clientes SET OPERADOR=9 WHERE CODIGO=103; UPDATE operadores SET ATIVO='NAO' WHERE CODIGO=3");
      await admin.query("INSERT INTO telephony_queue_reservations VALUES (101)");
      const after = await selectDelphiQueueCandidate(clock(expired + " 00:01:00"), 3);
      assert.equal(after.candidate, null);
      assert.deepEqual(await expire(expired + " 00:01:00"), { IN_PROGRESS: 1, closed: 1, changed: 1, review: 1 });
      assert.equal((await agenda(101)).OPERADOR, 0);
      await admin.query("DELETE FROM telephony_queue_reservations WHERE schedule_id=101");
      assert.deepEqual(await expire(expired + " 00:03:00"), { restored: 1 });
      assert.deepEqual(await agenda(101), { OPERADOR: 2, AGENDA: -240, ORDEM: 17, scheduledAt: "2020-01-03 11:00:00" });
      assert.equal((await agenda(103)).OPERADOR, 9);
      const review = await signed({ action: "review", after: 0 });
      assert.deepEqual(review.items.map(item => [item.scheduleId,item.reason]), [[104,"ORIGINAL_OPERATOR"]]);
      const resolve = { action: "preview", resolveReview: true, scheduleIds: [104],
        scheduledAt: date + "T11:00:00", destination: { kind: "operator", operatorId: 2 } };
      const resolution = await signed(resolve);
      assert.equal(resolution.items[0].reason, null);
      await signed({ ...resolve, action: "confirm", operationId: resolution.operationId, version: resolution.version });
      assert.equal((await agenda(104)).OPERADOR, 2);
      assert.deepEqual((await signed({ action: "review", after: 0 })).items, []);
      await admin.query("UPDATE operadores SET ATIVO='SIM' WHERE CODIGO=3");
      await admin.query(`INSERT INTO campanhas_clientes
        (CODIGO,CLIENTE,CAMPANHA,OPERADOR,DT_AGENDAMENTO,CONCLUIDO,AGENDA,ORDEM,FONE1)
        VALUES (106,10,4,0,'2020-01-06 09:00:00','NAO',-250,6,'11900000000')`);
      const assigned = { ...selection, action: "preview", scheduleIds: [106], destination: { kind: "operator", operatorId: 3 },
        temporary: { ...selection.temporary, priority: "supervisor" } };
      const assignedPreview = await signed(assigned);
      assert.equal(assignedPreview.items[0].reason, null);
      await signed({ ...assigned, action: "confirm", operationId: assignedPreview.operationId, version: assignedPreview.version });
      assert.equal((await agenda(106)).OPERADOR, 3);
      assert.deepEqual(await expire(expired + " 00:04:00"), { restored: 1 });
      assert.deepEqual(await agenda(106), { OPERADOR: 0, AGENDA: -250, ORDEM: 6, scheduledAt: "2020-01-06 09:00:00" });
      const largeBatch = Array.from({ length: 1900 }, (_, i) => 1000 + i);
      await admin.query(`INSERT INTO campanhas_clientes
        (CODIGO,CLIENTE,CAMPANHA,OPERADOR,CONCLUIDO,AGENDA,ORDEM,FONE1) VALUES
        ${largeBatch.map(id => `(${id},10,4,2,'NAO',1,0,'11900000000')`).join(",")}`);
      const maximum = await signed({ ...selection, action: "preview", scheduleIds: largeBatch });
      assert.ok(maximum.items.every(item => item.reason === null));
      const fullBatch = await signed({ ...selection, action: "confirm", scheduleIds: largeBatch,
        operationId: maximum.operationId, version: maximum.version });
      assert.equal(fullBatch.items.length, largeBatch.length);
      assert.ok(Buffer.byteLength(JSON.stringify(fullBatch.items)) > 65535);
      const recovered = await signed({ action: "receipt", operationId: maximum.operationId });
      assert.deepEqual(recovered.items.map(item => item.scheduleId), largeBatch);
    } finally {
      await db.close();
      await admin.query(`DROP DATABASE IF EXISTS ${database}`);
      await admin.end();
    }
  });
}
