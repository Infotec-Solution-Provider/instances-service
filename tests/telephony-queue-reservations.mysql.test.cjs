const test = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, createHmac } = require("node:crypto");
const { AsyncLocalStorage } = require("node:async_hooks");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const express = require("express");
const mysql = require("mysql2/promise");
const { TenantDatabase } = require("../dist/tenant-database/tenant-database");
const { tenantDatabaseConfig } = require("../dist/tenant-database/config");
const { createTenantMysqlPool } = require("../dist/tenant-database/mysql-pool");
const { createTenantTransactionsRouter } = require("../dist/controllers/tenant-transactions.controller");
const { runRuntime } = require("../dist/telephony-runtime/runtime");
const {
  legacyFinishHistorySql, legacyFinishReceiptSql, reservedLegacyFinishUpdate,
} = require("../dist/telephony-runtime/reserved-queue-finish");
const ports = require("./isolated-mysql-ports.cjs")("DELPHI_QUEUE_MYSQL_PORTS", []);

const ddl = `
CREATE TABLE parametros (CODIGO INT PRIMARY KEY, ORDERBY TEXT, SEQUENCIADEORDENACAO VARCHAR(200),
  ORDENACAO_APENAS_CIDADE CHAR(1), FUSO_HORARIO CHAR(1)) ENGINE=InnoDB;
CREATE TABLE operadores (CODIGO INT PRIMARY KEY, LOGIN VARCHAR(35), NOME VARCHAR(40), NIVEL VARCHAR(8),
  ATIVO CHAR(3), LIGA_REPRESENTANTE CHAR(3)) ENGINE=InnoDB;
CREATE TABLE campanhas (CODIGO INT PRIMARY KEY, NOME VARCHAR(40), PAUSADA CHAR(3), DATA_INI DATETIME) ENGINE=InnoDB;
CREATE TABLE clientes (CODIGO INT PRIMARY KEY, RAZAO VARCHAR(40), FANTASIA VARCHAR(40), ATIVO CHAR(3),
  CIDADE VARCHAR(30), ESTADO CHAR(2), OPERADOR INT, COD_ERP VARCHAR(12), SEGMENTO INT, DATA_ULT_COMPRA DATETIME,
  DESC_FONE1 VARCHAR(20), DESC_FONE2 VARCHAR(20), DESC_FONE3 VARCHAR(20)) ENGINE=InnoDB;
CREATE TABLE campanhas_clientes (CODIGO INT AUTO_INCREMENT PRIMARY KEY, CLIENTE INT, CAMPANHA INT, OPERADOR INT,
  OPERADOR_LIGACAO INT, CONCLUIDO CHAR(3), RESULTADO INT, DT_AGENDAMENTO DATETIME, DATA_HORA_LIG DATETIME,
  DATA_HORA_FIM DATETIME, DT_RESULTADO DATE, TELEFONE_LIGADO VARCHAR(15), FIDELIZA CHAR(1),
  AGENDA INT, ORDEM INT, FONE1 VARCHAR(20), FONE2 VARCHAR(20), FONE3 VARCHAR(20),
  DESC_FONE1 VARCHAR(20), DESC_FONE2 VARCHAR(20), DESC_FONE3 VARCHAR(20)) ENGINE=InnoDB;
CREATE TABLE historico_cli (CODIGO INT AUTO_INCREMENT PRIMARY KEY, CAMPANHA VARCHAR(30), ATIVO_RECEP VARCHAR(8),
  OPERADOR VARCHAR(35), DATAHORA_INICIO DATETIME, DATAHORA_FIM DATETIME, RESULTADO INT, TELEFONE VARCHAR(15),
  OBSERVACAO TEXT, CLIENTE INT, CC_CODIGO INT) ENGINE=InnoDB;
CREATE TABLE campanhasxoperadores (CAMPANHA INT, OPERADOR INT) ENGINE=InnoDB;
CREATE TABLE ddd_operadores (OPERADOR INT, DDD INT) ENGINE=InnoDB;
CREATE TABLE estados_operadores (OPERADOR INT, ESTADO CHAR(2)) ENGINE=InnoDB;
CREATE TABLE excecoes_cidade (CIDADE VARCHAR(30)) ENGINE=InnoDB;
CREATE TABLE excecoes_estado (ESTADO CHAR(2)) ENGINE=InnoDB;
CREATE TABLE excecoes (COD_ERP VARCHAR(12)) ENGINE=InnoDB;
CREATE TABLE excecoes_segmentos (SEGMENTO INT) ENGINE=InnoDB;
CREATE TABLE bloqueia_operador (BLOQUEADO INT PRIMARY KEY) ENGINE=InnoDB;
CREATE TABLE prioridade_campanha (COD_CAMPANHA INT, ESTADO CHAR(2), ATIVO CHAR(3), HORAINI TIME, HORAFIM TIME) ENGINE=InnoDB;
CREATE TABLE resultados (CODIGO INT PRIMARY KEY, COD_ACAO INT, PROPOSTA CHAR(3), CANCELAPROPOSTA CHAR(3), PESQUISA_SATISFACAO CHAR(1)) ENGINE=InnoDB;
CREATE TABLE fones_campanha_cli (CODIGO INT PRIMARY KEY, CLIENTE INT, FONE VARCHAR(12)) ENGINE=InnoDB;
CREATE TABLE telephony_schedule_finishes (operation_id CHAR(36) PRIMARY KEY, request_hash CHAR(64),
  schedule_id INT, actor_id INT, created_at DATETIME) ENGINE=InnoDB;
INSERT INTO parametros VALUES(1,'cc.ordem',NULL,'N','N');
INSERT INTO operadores VALUES (7,'op7','Operador 7','ATIVO','SIM','NAO'),(8,'op8','Operador 8','ATIVO','SIM','NAO');
INSERT INTO clientes (CODIGO,RAZAO,ATIVO,ESTADO,OPERADOR) VALUES (1,'Empresa A','SIM','RS',0),(2,'Empresa B','SIM','RS',0);
INSERT INTO campanhas VALUES(1,'Campanha','NAO',NOW()-INTERVAL 1 DAY);
INSERT INTO campanhasxoperadores VALUES(1,7),(1,8);
INSERT INTO resultados VALUES(1,1,NULL,NULL,NULL);
INSERT INTO campanhas_clientes (CODIGO,CLIENTE,CAMPANHA,OPERADOR,OPERADOR_LIGACAO,CONCLUIDO,DT_AGENDAMENTO,AGENDA,ORDEM,FONE1)
VALUES (41,1,1,0,0,'NAO',NOW()-INTERVAL 1 HOUR,-200,1,'(51) 3333-4444'),
       (42,1,1,0,0,'NAO',NOW()-INTERVAL 1 HOUR,-200,2,'(51) 4444-5555');
INSERT INTO campanhas_clientes (CODIGO,CLIENTE,CAMPANHA,OPERADOR,OPERADOR_LIGACAO,CONCLUIDO,RESULTADO,DATA_HORA_LIG,DATA_HORA_FIM)
VALUES (20,1,1,0,99,'SIM',0,NOW()-INTERVAL 2 HOUR,NOW()-INTERVAL 1 HOUR),
       (21,1,1,0,99,'SIM',0,NOW()-INTERVAL 1 MINUTE,NULL);
`;

async function signedCommand(server, secret, body) {
  const path = "/api/instances/fixture/transactions";
  const json = JSON.stringify(body), now = String(Date.now()), nonce = randomUUID();
  const signature = createHmac("sha256", secret).update([now, nonce, path, json].join("\n")).digest("hex");
  const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-tenant-timestamp": now, "x-tenant-nonce": nonce, "x-tenant-signature": signature },
    body: json,
  });
  return { status: response.status, body: await response.json() };
}

test("reserva Delphi requer fixture MySQL descartável", { skip: ports.length > 0 ? false : "Configure DELPHI_QUEUE_MYSQL_PORTS" }, () => {});
for (const port of ports) test(`claim, replay e finalização de reserva no MySQL :${port}`, async () => {
  const database = "test_queue_claim_" + randomUUID().replace(/-/g, "").slice(0, 16);
  const config = { host: "127.0.0.1", port, user: "root", password: "" };
  const admin = await mysql.createConnection({ ...config, multipleStatements: true, dateStrings: true });
  let db, server;
  try {
    await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4`);
    await admin.query(`USE \`${database}\``);
    await admin.query(ddl);
    await admin.query(readFileSync(join(__dirname, "../docs/sql/20261210-telephony-delphi-reservations.sql"), "utf8"));
    const traces = new AsyncLocalStorage();
    let observeSql;
    const recordedPool = (...args) => {
      const pool = createTenantMysqlPool(...args);
      return {
        end: () => pool.end(),
        acquire: async () => {
          const connection = await pool.acquire();
          return {
            ...connection,
            async execute(sql, params) {
              observeSql?.(sql);
              const result = await connection.execute(sql, params);
              traces.getStore()?.push({ sql, params: [...params] });
              return result;
            },
          };
        },
      };
    };
    db = new TenantDatabase(async tenant => ({ tenant, ...config, database }), {
      ...tenantDatabaseConfig({}), transactionMs: 10000, maxStatements: 200,
    }, recordedPool);
    const command = async (action, actorId, input = {}) => {
      const executed = [];
      const result = await traces.run(executed, () => runRuntime(db, "fixture", {
        operation: "telephony.runtime", actorId, action, input,
      }));
      if (result?.templates) {
        const sqlIncluded = new Set(result.templates.map(statement => statement.sql));
        assert.deepEqual(result.templates.map(({ sql, params }) => ({ sql, params })),
          executed.filter(statement => sqlIncluded.has(statement.sql)));
      }
      return result;
    };
    await admin.query("UPDATE parametros SET ORDERBY=NULL");
    const blocked = await command("reserve", 7, { operationId: randomUUID() });
    assert.equal(blocked.blockedCode, "TENANT_TELEPHONY_QUEUE_ORDER_MISSING");
    assert.deepEqual(blocked.templates.map(item => item.purpose), ["ordering"]);
    assert.deepEqual(blocked.templates[0].params, [7]);
    await admin.query(`INSERT INTO campanhas_clientes
      (CODIGO,CLIENTE,CAMPANHA,OPERADOR,OPERADOR_LIGACAO,CONCLUIDO,DT_AGENDAMENTO,AGENDA,ORDEM,FONE1)
      VALUES (104,2,1,7,NULL,'NAO',NOW()+INTERVAL 2 DAY,1,4,'5133334444'),
             (105,2,1,7,0,'NAO',NOW()+INTERVAL 1 DAY,1,3,'5133330000'),
             (106,2,1,7,0,'NAO',NOW()+INTERVAL 1 DAY,1,2,NULL)`);
    await assert.rejects(command("reserve", 8, { operationId: randomUUID(), scheduleId: 104 }),
      { code: "TENANT_TELEPHONY_SCHEDULE_UNAVAILABLE" });
    await assert.rejects(command("reserve", 7, { operationId: randomUUID(), scheduleId: 106 }),
      { code: "TENANT_TELEPHONY_SCHEDULE_WITHOUT_PHONE" });
    await admin.query("UPDATE campanhas_clientes SET DATA_HORA_LIG=NOW() WHERE CODIGO=105");
    await assert.rejects(command("reserve", 7, { operationId: randomUUID(), scheduleId: 105 }),
      { code: "TENANT_TELEPHONY_SCHEDULE_UNAVAILABLE" });
    await admin.query("UPDATE campanhas_clientes SET DATA_HORA_LIG=NULL WHERE CODIGO=105");
    await admin.query("UPDATE campanhas SET PAUSADA='SIM' WHERE CODIGO=1");
    await assert.rejects(command("reserve", 7, { operationId: randomUUID(), scheduleId: 104 }),
      { code: "TENANT_TELEPHONY_SCHEDULE_UNAVAILABLE" });
    await admin.query("UPDATE campanhas_clientes SET AGENDA=-280 WHERE CODIGO=104");
    const selectedId = randomUUID();
    const selected = await command("reserve", 7, { operationId: selectedId, scheduleId: 104 });
    assert.equal(selected.branch, "agenda");
    assert.equal(selected.schedule.CODIGO, 104);
    assert.equal(selected.schedule.OPERADOR_LIGACAO, 7);
    assert.equal((await command("reserve", 7, { operationId: selectedId, scheduleId: 104 })).reservationId, selected.reservationId);
    await assert.rejects(command("reserve", 7, { operationId: randomUUID(), scheduleId: 105 }),
      { code: "TENANT_TELEPHONY_RESERVATION_CHANGED" });
    assert.deepEqual((await admin.query("SELECT CODIGO,CONCLUIDO FROM campanhas_clientes WHERE CODIGO IN (41,105,106) ORDER BY CODIGO"))[0],
      [{ CODIGO: 41, CONCLUIDO: "NAO" }, { CODIGO: 105, CONCLUIDO: "NAO" }, { CODIGO: 106, CONCLUIDO: "NAO" }]);
    await command("release", 7, { operationId: randomUUID(), reservationId: selected.reservationId });
    assert.deepEqual((await admin.query("SELECT CONCLUIDO,OPERADOR_LIGACAO FROM campanhas_clientes WHERE CODIGO=104"))[0],
      [{ CONCLUIDO: "NAO", OPERADOR_LIGACAO: null }]);
    assert.equal((await command("reserve", 7, { operationId: selectedId, scheduleId: 104 })).schedule, null);
    await admin.query("DELETE FROM campanhas_clientes WHERE CODIGO BETWEEN 104 AND 106");
    await admin.query("DELETE FROM telephony_queue_operations WHERE actor_id=7");
    await admin.query("UPDATE campanhas SET PAUSADA='NAO' WHERE CODIGO=1");
    await admin.query("UPDATE parametros SET ORDERBY='cc.ordem'");
    assert.equal((await command("preview", 7)).schedule.CODIGO, 41);
    assert.equal((await command("currentReservation", 7)).schedule, null);
    const op7 = randomUUID(), op8 = randomUUID();
    await admin.query("INSERT INTO prioridade_campanha VALUES (1,'RS','SIM','00:00:00','23:59:59')");
    const restricted = await command("reserve", 7, { operationId: op7 });
    assert.equal(restricted.blockedCode, "TENANT_TELEPHONY_QUEUE_TIME_RESTRICTED");
    assert.equal(restricted.schedule, null);
    assert.deepEqual(restricted.templates.filter(statement => statement.reservesSchedule)
      .map(({ delphiFile, matchedSchedules }) => [delphiFile, matchedSchedules]), [["q-1.txt", 0], ["q0.txt", 1]]);
    assert.equal(restricted.templates.at(-1).purpose, "candidate");
    assert.match(restricted.templates.at(-1).sql, /FROM prioridade_campanha/);
    assert.deepEqual((await admin.query("SELECT CONCLUIDO,OPERADOR_LIGACAO FROM campanhas_clientes WHERE CODIGO=41"))[0],
      [{ CONCLUIDO: "NAO", OPERADOR_LIGACAO: 0 }]);
    assert.deepEqual((await admin.query(`SELECT
      (SELECT COUNT(*) FROM historico_cli) AS history,
      (SELECT COUNT(*) FROM telephony_queue_reservations) AS claims,
      (SELECT COUNT(*) FROM telephony_queue_operations) AS operations`))[0],
      [{ history: 0, claims: 0, operations: 0 }]);
    await admin.query("DELETE FROM prioridade_campanha");
    const [left, right] = await Promise.all([
      command("reserve", 7, { operationId: op7 }), command("reserve", 8, { operationId: op8 }),
    ]);
    assert.deepEqual([left.schedule.CODIGO, right.schedule.CODIGO].sort(), [41, 42]);
    assert.equal(left.schedule.OPERADOR, 0);
    assert.equal(left.schedule.OPERADOR_LIGACAO, 7);
    const reservationUpdate = left.templates.find(statement => statement.reservesSchedule && statement.matchedSchedules === 1);
    const reserveHistory = left.templates.find(statement => statement.sql.startsWith("INSERT INTO historico_cli"));
    const reserveJournal = left.templates.find(statement => statement.sql.startsWith("INSERT INTO telephony_queue_reservations"));
    assert.match(reservationUpdate.sql, /^UPDATE \(\s*SELECT cc\.CODIGO,/);
    assert.match(reservationUpdate.sql, /STRAIGHT_JOIN clientes[\s\S]+STRAIGHT_JOIN campanhas_clientes/);
    assert.equal(reservationUpdate.params.at(-1), 7);
    assert.deepEqual(reserveHistory.params, ["Campanha", "op7", null, left.schedule.CLIENTE, left.schedule.CODIGO]);
    assert.deepEqual(reserveJournal.params.slice(0, 3), [left.schedule.CODIGO, 7, left.reservationId]);
    const reread = left.templates.find(statement => statement.delphiFile === "q1_4.txt");
    assert.deepEqual(reread.params, [left.schedule.CODIGO, 7]);
    assert.deepEqual(left.templates.flatMap(statement => statement.delphiFile ?? []), ["q7.txt", "q-1.txt", "q0.txt", "q1_4.txt"]);
    assert.deepEqual(left.templates.filter(statement => statement.reservesSchedule)
      .map(({ delphiFile, matchedSchedules }) => [delphiFile, matchedSchedules]), [["q-1.txt", 0], ["q0.txt", 1]]);
    assert.equal(left.templates.filter(statement => /^SELECT cc\.\*, c\.NOME/.test(statement.sql)).length, 2);
    assert.equal(reservationUpdate.delphiFile, "q0.txt");
    assert.equal(reservationUpdate.purpose, "candidate");
    assert.equal(reserveHistory.delphiFile, undefined);
    assert.ok(left.templates.indexOf(reservationUpdate) < left.templates.indexOf(reread));
    assert.ok(left.templates.indexOf(reread) < left.templates.indexOf(reserveHistory));
    assert.equal(reread.purpose, "details");
    assert.equal((await admin.query("SELECT COUNT(*) AS total FROM telephony_queue_operations WHERE actor_id=0"))[0][0].total, 0);
    assert.equal(left.templates.some(statement => statement.sql.includes("request_hash")), false);
    const replay = await command("reserve", 7, { operationId: op7 });
    assert.equal(replay.reservationId, left.reservationId);
    assert.equal(replay.templates.some(statement => Object.hasOwn(statement, "delphiFile")), false);
    const [tabA, tabB] = await Promise.all([
      command("reserve", 7, { operationId: randomUUID() }), command("reserve", 7, { operationId: randomUUID() }),
    ]);
    assert.equal(tabA.reservationId, left.reservationId);
    assert.equal(tabB.reservationId, left.reservationId);
    assert.equal((await command("currentReservation", 7)).reservationId, left.reservationId);
    assert.deepEqual((await admin.query("SELECT CODIGO,RESULTADO FROM campanhas_clientes WHERE CODIGO IN (20,21) ORDER BY CODIGO"))[0],
      [{ CODIGO: 20, RESULTADO: -10 }, { CODIGO: 21, RESULTADO: 0 }]);
    assert.equal((await admin.query("SELECT COUNT(*) AS total FROM historico_cli"))[0][0].total, 2);
    const releaseOperation = randomUUID();
    assert.deepEqual(await command("release", 8, { operationId: releaseOperation, reservationId: right.reservationId }), { released: true });
    assert.deepEqual(await command("release", 8, { operationId: releaseOperation, reservationId: right.reservationId }), { released: true });
    assert.equal((await command("reserve", 8, { operationId: op8 })).schedule, null);
    assert.equal((await admin.query("SELECT COUNT(*) AS total FROM historico_cli"))[0][0].total, 1);

    const secret = "test-only-tenant-transaction-signature";
    const app = express();
    app.use(express.json());
    app.use(createTenantTransactionsRouter(() => db, () => secret));
    server = app.listen(0, "127.0.0.1");
    await new Promise(resolve => server.once("listening", resolve));
    const scheduleId = left.schedule.CODIGO, operationId = randomUUID();
    const signedReservation = await signedCommand(server, secret, {
      operation: "telephony.runtime", action: "currentReservation", actorId: 7, input: {},
    });
    assert.equal(signedReservation.status, 200);
    assert.equal(signedReservation.body.data.reservationId, left.reservationId);
    assert.deepEqual(signedReservation.body.data.templates.map(({ purpose, params }) => ({ purpose, params })),
      [{ purpose: "details", params: [scheduleId, 7] }]);
    assert.equal(Object.hasOwn(signedReservation.body.data.templates[0], "delphiFile"), false);
    const [history] = (await admin.query("SELECT CODIGO FROM historico_cli"))[0];
    const [[snapshot]] = await admin.execute("SELECT * FROM campanhas_clientes WHERE CODIGO=?", [scheduleId]);
    const body = {
      operation: "telephony.schedule.finish", reservationId: left.reservationId, reservationActorId: 7, scheduleId,
      tables: ["campanhas_clientes", "historico_cli", "telephony_schedule_finishes", "resultados", "operadores"],
      statements: [
        { sql: reservedLegacyFinishUpdate, params: [1, "2000-01-01", "SIM", 7, null, null, "", -200, scheduleId,
          ...["CLIENTE", "CAMPANHA", "OPERADOR", "RESULTADO", "OPERADOR_LIGACAO", "AGENDA", "ORDEM",
            "CONCLUIDO", "TELEFONE_LIGADO", "FONE1", "FONE2", "FONE3", "DT_AGENDAMENTO",
            "DT_RESULTADO", "DATA_HORA_LIG", "DATA_HORA_FIM"].map(key => snapshot[key]),
          1,1,null,null,null,7,operationId] },
        { sql: legacyFinishHistorySql, params: ["Campanha", "op7", "2000-01-01 08:00:00", "2000-01-01 08:10:00", 1, "", "Encerrada.", left.schedule.CLIENTE, scheduleId] },
        { sql: legacyFinishReceiptSql, params: [operationId, "a".repeat(64), scheduleId, 7] },
      ].map(statement => ({ ...statement, expectAffectedRows: 1 })),
    };
    const response = await signedCommand(server, secret, body);
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.deepEqual(await signedCommand(server, secret, body), response);
    assert.equal((await command("currentReservation", 7)).schedule, null);
    assert.equal((await command("reserve", 7, { operationId: op7 })).schedule, null);
    const [[closed]] = await admin.query("SELECT CODIGO,RESULTADO,YEAR(DATAHORA_FIM) AS finishedYear FROM historico_cli");
    assert.equal(closed.CODIGO, history.CODIGO);
    assert.equal(closed.RESULTADO, 1);
    assert.ok(closed.finishedYear > 2000);
    const [[successor]] = await admin.query("SELECT CONCLUIDO,OPERADOR,FONE1 FROM campanhas_clientes WHERE AGENDA=-100");
    assert.deepEqual(successor, { CONCLUIDO: "NAO", OPERADOR: 7, FONE1: String(left.schedule.FONE1).replace(/\D/g, "") });
    await assert.rejects(command("reserve", 8, { operationId, finishedId: scheduleId }), { code: "TENANT_TELEPHONY_SCHEDULE_UNAVAILABLE" });
    const automatic = await command("reserve", 7, { operationId, finishedId: scheduleId });
    assert.equal(automatic.reservationId, operationId);
    assert.notEqual(automatic.schedule.CODIGO, scheduleId);
    const automaticCall = { scheduleId: automatic.schedule.CODIGO, reservationId: automatic.reservationId, callId: operationId };
    const number = String(automatic.schedule.FONE1).replace(/\D/g, "");
    const active = await command("legacyStart", 7, { ...automaticCall, number, dialedNumber: number,
      requireAvailable: true, triggerFinishedId: scheduleId });
    assert.equal(active.state, "dialing");
    assert.equal(active.created, true);
    assert.equal((await command("legacyStart", 7, { ...automaticCall, number, dialedNumber: number,
      requireAvailable: true, triggerFinishedId: scheduleId })).created, false);
    const externalResult = 999;
    await admin.execute("UPDATE campanhas_clientes SET RESULTADO=? WHERE CODIGO=?", [externalResult, automatic.schedule.CODIGO]);
    assert.equal((await command("legacyEnd", 7, { ...automaticCall, state: "ended" })).state, "ended");
    assert.equal((await command("currentReservation", 7)).schedule, null);
    assert.equal((await command("reserve", 7, { operationId, finishedId: scheduleId })).schedule, null);
    const recovered = await command("reserve", 7, { operationId: randomUUID() });
    assert.notEqual(recovered?.schedule?.CODIGO, automatic.schedule.CODIGO);
    assert.equal((await admin.execute("SELECT RESULTADO FROM campanhas_clientes WHERE CODIGO=?", [automatic.schedule.CODIGO]))[0][0].RESULTADO, externalResult);
    assert.equal((await admin.execute("SELECT COUNT(*) AS count FROM telephony_queue_reservations WHERE reservation_id=?", [automatic.reservationId]))[0][0].count, 0);
    if (recovered.schedule) await command("release", 7, { operationId: randomUUID(), reservationId: recovered.reservationId });

    for (const file of ["20261113-telephony-runtime.sql", "20261113-telephony-web-sessions.sql"])
      await admin.query(readFileSync(join(__dirname, "../docs/sql", file), "utf8"));
    await admin.query("CREATE TABLE motivos_pausa (CODIGO INT PRIMARY KEY) ENGINE=InnoDB; UPDATE telephony_runtime_policy SET enabled=1,preflight_hash=REPEAT('a',64) WHERE id=1");
    await admin.query(`INSERT INTO campanhas_clientes
      (CLIENTE,CAMPANHA,OPERADOR,OPERADOR_LIGACAO,CONCLUIDO,DT_AGENDAMENTO,AGENDA,ORDEM,FONE1)
      VALUES(1,1,7,0,'NAO',NOW()-INTERVAL 1 HOUR,-200,-100,'51911112222')`);
    const durable = await command("reserve", 7, { operationId: randomUUID() });
    const callId = randomUUID();
    const prepare = { callId, number: durable.schedule.FONE1, scheduleId: durable.schedule.CODIGO,
      reservationId: durable.reservationId, direction: "outgoing" };
    assert.equal((await command("prepare", 7, prepare)).created, true);
    assert.equal((await command("prepare", 7, prepare)).created, false);
    await command("event", 7, { callId, type: "sent", eventId: randomUUID(), occurredAt: new Date().toISOString() });
    await admin.execute("UPDATE campanhas_clientes SET RESULTADO=? WHERE CODIGO=?", [externalResult, durable.schedule.CODIGO]);
    await command("event", 7, { callId, type: "ended", eventId: randomUUID(), occurredAt: new Date().toISOString() });
    assert.equal((await admin.execute("SELECT state FROM telephony_calls WHERE id=?", [callId]))[0][0].state, "ended");
    assert.equal((await admin.query("SELECT active_call_id FROM telephony_operator_state WHERE operator_id=7"))[0][0].active_call_id, null);
    assert.equal((await admin.execute("SELECT RESULTADO,DATA_HORA_FIM FROM campanhas_clientes WHERE CODIGO=?", [durable.schedule.CODIGO]))[0][0].DATA_HORA_FIM, null);

    // q2 reserves only its second candidate and returns the exact previously null call operator on release.
    await admin.query(`ALTER TABLE campanhas ADD PAUSAR_AG_PUBLICA CHAR(3) NULL;
      DELETE FROM telephony_queue_reservations; DELETE FROM campanhas_clientes;
      INSERT INTO campanhas_clientes
      (CODIGO,CLIENTE,CAMPANHA,OPERADOR,OPERADOR_LIGACAO,CONCLUIDO,RESULTADO,DT_AGENDAMENTO,AGENDA,ORDEM,FONE1)
      VALUES(101,1,1,0,0,'NAO',NULL,NOW()-INTERVAL 1 HOUR,-200,1,'51911112222'),
        (102,2,1,0,NULL,'NAO',77,NOW()-INTERVAL 1 HOUR,0,2,'51922223333')`);
    assert.equal((await command("preview", 7)).schedule.CODIGO, 101);
    await admin.query("UPDATE campanhas SET PAUSAR_AG_PUBLICA='SIM'");
    assert.equal((await command("preview", 7)).schedule, null);
    assert.equal((await command("reserve", 7, { operationId: randomUUID() })).schedule, null);
    await admin.query("UPDATE campanhas_clientes SET OPERADOR=7 WHERE CODIGO=101");
    assert.equal((await command("preview", 7)).schedule.CODIGO, 101);
    const assigned = await command("reserve", 7, { operationId: randomUUID() });
    assert.equal(assigned.schedule.CODIGO, 101);
    await command("release", 7, { operationId: randomUUID(), reservationId: assigned.reservationId });
    await admin.query(`UPDATE campanhas_clientes SET OPERADOR=0,AGENDA=0 WHERE CODIGO=101;
      UPDATE campanhas SET PAUSAR_AG_PUBLICA='NAO'`);
    const q2 = await command("reserve", 7, { operationId: randomUUID() });
    assert.equal(q2.branch, "q2");
    assert.equal(q2.schedule.CODIGO, 102);
    assert.deepEqual(q2.templates.filter(statement => statement.reservesSchedule)
      .map(({ delphiFile, matchedSchedules }) => [delphiFile, matchedSchedules]),
      [["q-1.txt", 0], ["q0.txt", 0], ["q1.txt", 0], ["q2.txt", 1]]);
    assert.match(q2.templates.find(statement => statement.delphiFile === "q2.txt").sql, /LIMIT 1 OFFSET 1/);
    assert.deepEqual(q2.templates.find(statement => statement.delphiFile === "q1_2.txt").params, [102, 7]);
    await command("release", 7, { operationId: randomUUID(), reservationId: q2.reservationId });
    assert.deepEqual((await admin.query("SELECT CONCLUIDO,OPERADOR,OPERADOR_LIGACAO,RESULTADO FROM campanhas_clientes WHERE CODIGO=102"))[0],
      [{ CONCLUIDO: "NAO", OPERADOR: 0, OPERADOR_LIGACAO: null, RESULTADO: 77 }]);
    await admin.query(`UPDATE campanhas SET PAUSAR_AG_PUBLICA='SIM';
      UPDATE campanhas_clientes SET CONCLUIDO='SIM',OPERADOR_LIGACAO=7,RESULTADO=0,DATA_HORA_LIG=NOW()
      WHERE CODIGO=102`);
    const q7 = await command("reserve", 7, { operationId: randomUUID() });
    assert.equal(q7.branch, "q7");
    assert.equal(q7.schedule.CODIGO, 102);
    assert.deepEqual(q7.templates.flatMap(statement => statement.delphiFile ?? []), ["q7.txt"]);
    assert.match(q7.templates.find(statement => statement.delphiFile === "q7.txt").sql, /^SELECT/);
    assert.equal(q7.templates.some(statement => statement.reservesSchedule), false);
    assert.equal((await admin.query("SELECT COUNT(*) AS total FROM telephony_queue_operations WHERE actor_id=0"))[0][0].total, 0);
    await command("release", 7, { operationId: randomUUID(), reservationId: q7.reservationId });
    await admin.query(`UPDATE campanhas_clientes SET RESULTADO=9 WHERE CODIGO=102;
      UPDATE campanhas_clientes SET OPERADOR=7,AGENDA=-100 WHERE CODIGO=101;
      INSERT INTO bloqueia_operador VALUES (0)`);
    const redial = await command("reserve", 7, { operationId: randomUUID() });
    assert.equal(redial.branch, "redial");
    assert.equal(redial.schedule.CODIGO, 101);
    assert.deepEqual(redial.templates.filter(statement => statement.reservesSchedule)
      .map(({ delphiFile, matchedSchedules }) => [delphiFile, matchedSchedules]),
      [["q-1.txt", 0], ["q0.txt", 0], ["q1.txt", 1]]);
    const rereads = redial.templates.filter(statement => statement.delphiFile === "q1_1.txt");
    assert.equal(rereads.length, 1);
    assert.deepEqual(rereads[0].params, [101, 7]);
    await command("release", 7, { operationId: randomUUID(), reservationId: redial.reservationId });

    // An independent CRM writer may take the same customer→schedule locks and reassign the due item.
    await admin.beginTransaction();
    let concurrent;
    try {
      await admin.query("SELECT CODIGO FROM clientes WHERE CODIGO=1 FOR UPDATE");
      await admin.query("UPDATE campanhas_clientes SET OPERADOR=8 WHERE CODIGO=101");
      const entersUpdate = new Promise(resolve => {
        observeSql = sql => { if (sql.startsWith("UPDATE (")) resolve(); };
      });
      concurrent = command("reserve", 7, { operationId: randomUUID() });
      await Promise.race([entersUpdate, concurrent.then(() => { throw new Error("The reservation did not execute an UPDATE"); })]);
      await admin.commit();
    } finally {
      observeSql = undefined;
      await admin.rollback();
    }
    const afterExternalWrite = await concurrent;
    assert.equal(afterExternalWrite.schedule, null);
    assert.deepEqual(afterExternalWrite.templates.filter(statement => statement.reservesSchedule)
      .map(({ delphiFile, matchedSchedules }) => [delphiFile, matchedSchedules]),
      [["q-1.txt", 0], ["q0.txt", 0], ["q1.txt", 0], ["q2.txt", 0]]);
    assert.deepEqual((await admin.query("SELECT CONCLUIDO,OPERADOR,OPERADOR_LIGACAO FROM campanhas_clientes WHERE CODIGO=101"))[0],
      [{ CONCLUIDO: "NAO", OPERADOR: 8, OPERADOR_LIGACAO: 0 }]);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    if (db) await db.close();
    await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await admin.end();
  }
});
