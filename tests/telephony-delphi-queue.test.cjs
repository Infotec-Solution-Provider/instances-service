const test = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes } = require("node:crypto");
const { withCoverage, coverageFixture } = require("./coverage-fixture.cjs");
const {
  coverageBlocked, preserveCoveredPortfolio, reconcileCoverage, completeCoverage, supersedeCoverage,
} = require("../dist/tenant-database/coverage-hooks");
const mysql = require("mysql2/promise");
const { compileDelphiQueueOrder } = require("../dist/telephony-runtime/delphi-queue-order");
const { compileOrder } = require("../dist/catalog-ordering/ordering");
const {
  selectDelphiQueueCandidate, acquireDelphiQueueCandidate, acquirePersonalSchedule,
  loadDelphiQueueSchedule, delphiCandidatePhones, DelphiQueueSelectionError,
} = require("../dist/telephony-runtime/delphi-queue");

test("aceita a ordenação conhecida do Delphi e da web e recusa configuração ausente ou opaca", () => {
  assert.equal(compileDelphiQueueOrder(" cc.Agenda, c.prioridade ", "", "N"), "cc.Agenda,c.prioridade,cc.CODIGO ASC");
  const web = compileOrder(["DATAAGENDAMENTO", "PRIORIDADECAMPANHA"], "N");
  assert.equal(compileDelphiQueueOrder(web, "DATAAGENDAMENTO,PRIORIDADECAMPANHA", "N"), web);
  assert.throws(() => compileDelphiQueueOrder("", "", "N"), { code: "TENANT_TELEPHONY_QUEUE_ORDER_MISSING" });
  for (const stored of ["cc.ordem, (SELECT senha FROM operadores)", "cc.ordem,", "cc.ordem,cc.ordem"]) {
    assert.throws(() => compileDelphiQueueOrder(stored, "", "N"), { code: "TENANT_TELEPHONY_QUEUE_ORDER_INVALID" });
  }
});

test("as opções de discagem vêm somente das três posições gravadas no agendamento", () => {
  const row = {
    FONE1: "555-001", FONE2: "(51) 3333-4444", FONE3: "51999999999",
    DELPHI_DESC_FONE1: "Inválido", DELPHI_DESC_FONE2: "Escritório", DELPHI_DESC_FONE3: null,
    CLIENTE_FONE1: "1122334455", FONE4: "1133334444", TELEFONE_LIGADO: "1155554444",
  };
  assert.deepEqual(delphiCandidatePhones(row), [
    { slot: 2, number: "5133334444", label: "Escritório" },
    { slot: 3, number: "51999999999", label: "" },
  ]);
});

test("a trilha de seleção mantém os mesmos binds na ordem da execução", async () => {
  const referenceAt = "2026-12-10 09:00:00";
  const executed = [];
  const candidate = { CODIGO: 41, CAMPANHA: 9, ESTADO: "RS" };
  const tx = {
    tenant: "fixture",
    execute: async (sql, params) => {
      executed.push({ sql, params: [...params] });
      if (sql.includes("settings.ORDERBY")) return [{ referenceAt, ORDERBY: "cc.ordem", hasStatePriority: 1 }];
      if (sql.includes("FROM prioridade_campanha")) return [{ ESTADO: "RS" }];
      return [candidate];
    },
  };
  const result = await selectDelphiQueueCandidate(tx, 7, { finishedId: 17, excludedIds: [18, 19] });
  assert.equal(result.candidate.row, candidate);
  assert.deepEqual(result.candidate.blockedStates, ["RS"]);
  assert.deepEqual(result.statements.map(item => item.purpose), ["ordering", "candidate", "candidate"]);
  assert.deepEqual(result.statements.map(item => item.delphiFile), [undefined, "q7.txt", undefined]);
  assert.deepEqual(result.statements.map(item => item.params), [[7], [18, 19, 17, 7], [9, referenceAt, referenceAt]]);
  assert.deepEqual(result.statements.map(({ sql, params }) => ({ sql, params })), executed);
  const current = await loadDelphiQueueSchedule(tx, 7, 41);
  assert.deepEqual(current.statements, [{ ...executed.at(-1), purpose: "details", params: [41, 7] }]);
  for (const [branch, filename] of Object.entries({
    "q-1": "q1_3.txt", q0: "q1_4.txt", q1: "q1_1.txt", q2: "q1_2.txt", redial: "q1_1.txt", q7: undefined,
  })) {
    const confirmed = await loadDelphiQueueSchedule(tx, 7, 41, branch);
    assert.deepEqual(confirmed.statements, [{
      ...current.statements[0], ...(filename ? { delphiFile: filename } : {}),
    }]);
    assert.deepEqual(executed.at(-1), { sql: current.statements[0].sql, params: [41, 7] });
  }
});

test("a cobertura consulta apenas as empresas habilitadas e mantém os parâmetros da seleção e da reserva", async () => {
  await withCoverage("enabled", async () => {
    const disabled = { tenant: "disabled", execute: async () => assert.fail("Empresa sem migração") };
    assert.equal(await preserveCoveredPortfolio(disabled, 41), false);
    assert.equal(await coverageBlocked(disabled, 41), false);
    await reconcileCoverage(disabled, [41]);
    await completeCoverage(disabled, [41]);
    await supersedeCoverage(disabled, [41]);
    for (const tenant of ["disabled", "enabled"]) {
      const statements = [];
      const tx = { tenant, execute: async (sql, params) => {
        assert.equal(sql.match(/\?/g)?.length ?? 0, params.length);
        if (sql.includes("settings.ORDERBY")) return [{ referenceAt: "2026-12-18 09:00:00", ORDERBY: "cc.ordem" }];
        return sql.startsWith("UPDATE") ? { affectedRows: 0 } : [];
      } };
      await acquireDelphiQueueCandidate(tx, 7, statements, { excludedIds: [22] });
      const claims = statements.filter(item => item.reservesSchedule);
      assert.equal(claims.length, tenant === "enabled" ? 5 : 4);
      for (const { sql, delphiFile } of claims) {
        assert.equal(sql.includes("crm_schedule_coverage_items"), tenant === "enabled");
        assert.equal(sql.includes("ci.active_schedule_id=current_schedule.CODIGO"), tenant === "enabled");
        assert.equal(sql.includes("cov.source_id=?"), tenant === "enabled" && ["q0.txt", "q2.txt"].includes(delphiFile));
      }
    }
  });
});

const schema = [
  `CREATE TABLE parametros (CODIGO INT PRIMARY KEY, ORDERBY TEXT, SEQUENCIADEORDENACAO VARCHAR(200),
    ORDENACAO_APENAS_CIDADE CHAR(1), FUSO_HORARIO CHAR(1)) ENGINE=InnoDB`,
  `CREATE TABLE operadores (CODIGO INT PRIMARY KEY, NOME VARCHAR(40), HORARIO INT,
    LIGA_REPRESENTANTE CHAR(3), LIGA_REPRESENTANTE_DIAS INT) ENGINE=InnoDB`,
  `CREATE TABLE campanhas (CODIGO INT PRIMARY KEY, NOME VARCHAR(40), PAUSADA CHAR(3), DATA_INI DATETIME) ENGINE=InnoDB`,
  `CREATE TABLE clientes (CODIGO INT PRIMARY KEY, RAZAO VARCHAR(40), FANTASIA VARCHAR(40), ATIVO CHAR(3),
    CIDADE VARCHAR(30), ESTADO CHAR(2), OPERADOR INT, COD_ERP VARCHAR(12), SEGMENTO INT, DATA_ULT_COMPRA DATETIME,
    DESC_FONE1 VARCHAR(20), DESC_FONE2 VARCHAR(20), DESC_FONE3 VARCHAR(20)) ENGINE=InnoDB`,
  `CREATE TABLE campanhas_clientes (CODIGO INT PRIMARY KEY, CLIENTE INT, CAMPANHA INT, OPERADOR INT,
    OPERADOR_LIGACAO INT, CONCLUIDO CHAR(3), RESULTADO INT, DT_AGENDAMENTO DATETIME, DATA_HORA_LIG DATETIME,
    AGENDA INT, ORDEM INT, FONE1 VARCHAR(20), FONE2 VARCHAR(20), FONE3 VARCHAR(20),
    DESC_FONE1 VARCHAR(20), DESC_FONE2 VARCHAR(20), DESC_FONE3 VARCHAR(20)) ENGINE=InnoDB`,
  "CREATE TABLE campanhasxoperadores (CAMPANHA INT, OPERADOR INT) ENGINE=InnoDB",
  "CREATE TABLE ddd_operadores (OPERADOR INT, DDD INT) ENGINE=InnoDB",
  "CREATE TABLE estados_operadores (OPERADOR INT, ESTADO CHAR(2)) ENGINE=InnoDB",
  "CREATE TABLE horarios (CODIGO INT, ENTRADA_1 TIME, SAIDA_1 TIME) ENGINE=InnoDB",
  "CREATE TABLE uf (UF CHAR(2), FUSOHORARIO INT) ENGINE=InnoDB",
  "CREATE TABLE excecoes_cidade (CIDADE VARCHAR(30)) ENGINE=InnoDB",
  "CREATE TABLE excecoes_estado (ESTADO CHAR(2)) ENGINE=InnoDB",
  "CREATE TABLE excecoes (COD_ERP VARCHAR(12)) ENGINE=InnoDB",
  "CREATE TABLE excecoes_segmentos (SEGMENTO INT) ENGINE=InnoDB",
  "CREATE TABLE prioridade_campanha (COD_CAMPANHA INT, ESTADO CHAR(2), ATIVO CHAR(3), HORAINI TIME, HORAFIM TIME) ENGINE=InnoDB",
];

async function seed(connection) {
  for (const statement of schema) await connection.query(statement);
  await connection.query("INSERT INTO parametros VALUES (1,'cc.ordem',NULL,'N','N')");
  await connection.query("INSERT INTO operadores VALUES (7,'Operador atual',1,'NAO',10),(8,'Outro operador',1,'NAO',0)");
  await connection.query(`INSERT INTO campanhas VALUES
    (1,'Ativa','NAO',NOW()-INTERVAL 2 DAY), (2,'Pausada','SIM',NOW()-INTERVAL 2 DAY),
    (3,'Futura','NAO',NOW()+INTERVAL 2 DAY), (4,'Sem vínculo','NAO',NOW()-INTERVAL 2 DAY)`);
  await connection.query(`INSERT INTO clientes VALUES
    (1,'RAZAO','FANTASIA','SIM','Porto Alegre','RS',7,'A',1,NOW()-INTERVAL 30 DAY,'Recepção',NULL,NULL),
    (2,'REP',NULL,'SIM','Porto Alegre','RS',-2,'B',1,NOW()-INTERVAL 30 DAY,NULL,NULL,NULL),
    (3,'OUTRA UF',NULL,'SIM','São Paulo','SP',8,'C',1,NOW()-INTERVAL 30 DAY,NULL,NULL,NULL),
    (4,'SEM UF',NULL,'SIM','',NULL,7,'D',1,NOW()-INTERVAL 30 DAY,NULL,NULL,NULL),
    (5,'INATIVO',NULL,'NAO','Porto Alegre','RS',7,'E',1,NOW()-INTERVAL 30 DAY,NULL,NULL,NULL)`);
  await connection.query("INSERT INTO campanhasxoperadores VALUES (1,7),(2,7),(3,7)");
  await connection.query("INSERT INTO ddd_operadores VALUES (7,51)");
  await connection.query("INSERT INTO estados_operadores VALUES (7,'RS')");
  await connection.query("INSERT INTO horarios VALUES (1,'00:00:00','23:59:59')");
  await connection.query("INSERT INTO uf VALUES ('RS',0)");
}

async function add(connection, id, overrides = {}) {
  const row = {
    client: 1, campaign: 1, assigned: 7, calling: 0, status: "NAO", result: null, started: null,
    agenda: 1, order: id, phone: "5133334444", ...overrides,
  };
  await connection.execute(
    `INSERT INTO campanhas_clientes
      (CODIGO,CLIENTE,CAMPANHA,OPERADOR,OPERADOR_LIGACAO,CONCLUIDO,RESULTADO,DT_AGENDAMENTO,DATA_HORA_LIG,AGENDA,ORDEM,FONE1)
    VALUES (?,?,?,?,?,?,?,NOW()-INTERVAL 1 DAY,?,?,?,?)`,
    [id, row.client, row.campaign, row.assigned, row.calling, row.status, row.result, row.started, row.agenda, row.order, row.phone],
  );
}

async function checkCoverageQueue(connection, tx) {
  const transfer = await coverageFixture(connection);
  await connection.beginTransaction();
  try {
    await connection.query("SET @inpulse_crm_transfer_at=NOW()");
    await connection.query("INSERT INTO campanhasxoperadores VALUES (1,8)");
    await add(connection, 91, { assigned: 0 });
    const id = await transfer(91, "preserve");
    const pick = async actor => (await selectDelphiQueueCandidate(tx, actor)).candidate?.row.CODIGO;
    // A single non-priority public call, with neither of the Monitoria tables.
    assert.equal(await pick(7), 91);
    assert.equal(await pick(8), undefined);
    assert.equal(await acquireDelphiQueueCandidate(tx, 8, []), null);
    await connection.execute("UPDATE crm_schedule_coverages SET return_at=@inpulse_crm_transfer_at WHERE id=?", [id]);
    assert.equal(await pick(7), undefined);
    assert.equal(await acquireDelphiQueueCandidate(tx, 7, []), null);
    await connection.query("UPDATE campanhas_clientes SET DT_AGENDAMENTO=DT_AGENDAMENTO+INTERVAL 1 HOUR WHERE CODIGO=91");
    await reconcileCoverage(tx, [91]);
    assert.equal(await pick(7), 91);
    await connection.execute("UPDATE crm_schedule_coverages SET include_rescheduled=1 WHERE id=?", [id]);
    assert.equal(await pick(7), undefined);
    await connection.execute("UPDATE crm_schedule_coverages SET return_at=NULL WHERE id=?", [id]);
    const acquired = await acquireDelphiQueueCandidate(tx, 7, []);
    assert.equal(acquired.row.CODIGO, 91);
    assert.equal(acquired.row.OPERADOR, 0);
    assert.equal(acquired.row.OPERADOR_LIGACAO, 7);

    await add(connection, 92);
    const personal = await transfer(92, "preserve");
    await connection.execute("UPDATE crm_schedule_coverages SET return_at=@inpulse_crm_transfer_at WHERE id=?", [personal]);
    await assert.rejects(acquirePersonalSchedule(tx, 7, 92, []), { code: "TENANT_TELEPHONY_SCHEDULE_UNAVAILABLE" });
    // A later assignment to the same operator cannot revive an old return.
    await connection.query("UPDATE campanhas_clientes SET OPERADOR=8 WHERE CODIGO=92");
    await reconcileCoverage(tx, [92]);
    await connection.query("UPDATE campanhas_clientes SET OPERADOR=7 WHERE CODIGO=92");
    assert.equal((await connection.query("SELECT status FROM crm_schedule_coverage_items WHERE schedule_id=92"))[0][0].status, "moved");
    await transfer(92, "company");
    await supersedeCoverage(tx, [92]);
    await transfer(92, "preserve");
    // A legacy finish can leave the same schedule number pending for the next contact.
    await completeCoverage(tx, [92]);
    const [rows] = await connection.query("SELECT status,active_schedule_id FROM crm_schedule_coverage_items WHERE schedule_id=92 ORDER BY coverage_id");
    assert.deepEqual(rows.map(row => row.status), ["moved", "moved", "completed"]);
    assert.ok(rows.every(row => row.active_schedule_id === null));
  } finally {
    await connection.rollback();
    await connection.query("SET @inpulse_crm_transfer_at=NULL");
  }
}

async function checkDatabase(port) {
  const name = "test_delphi_queue_" + randomBytes(6).toString("hex");
  const connection = await mysql.createConnection({
    host: "127.0.0.1", port, user: "root", password: process.env.DELPHI_QUEUE_MYSQL_PASSWORD || "",
    dateStrings: true, connectTimeout: 5000,
  });
  let created = false;
  try {
    await connection.query(`CREATE DATABASE \`${name}\` CHARACTER SET latin1`);
    created = true;
    await connection.query(`USE \`${name}\``);
    await seed(connection);
    const tx = { tenant: "fixture", execute: async (sql, params) => (await connection.execute(sql, params))[0] };
    await withCoverage(tx.tenant, () => checkCoverageQueue(connection, tx));

    await add(connection, 10, { status: "SIM", calling: 7, started: "2026-01-01 10:00:00" });
    await add(connection, 11, { status: "SIM", calling: 8, started: "2026-01-01 10:00:00" });
    await add(connection, 12, { status: "SIM", calling: 7, result: 1, started: "2026-01-01 10:00:00" });
    await add(connection, 20, { agenda: -245, campaign: 2 });
    await add(connection, 29, { agenda: -200, campaign: 3, assigned: 0 });
    await add(connection, 30, { agenda: -250, campaign: 2, assigned: 0 });
    await add(connection, 31, { agenda: -250, assigned: null });
    await add(connection, 32, { agenda: -250, assigned: 0, phone: "1133334444" });
    await add(connection, 33, { agenda: -250, assigned: 0, client: 3 });
    await add(connection, 34, { agenda: -250, assigned: 0, campaign: 4 });
    await add(connection, 40);
    await add(connection, 41, { agenda: -100 });
    await add(connection, 50, { assigned: 0 });
    await add(connection, 51, { assigned: 0 });
    await add(connection, 52, { assigned: 0, client: 5 });
    await add(connection, 53, { assigned: 7, calling: 8 });
    await connection.query("UPDATE campanhas_clientes SET ORDEM=1 WHERE CODIGO IN (29,31,32,33,34,52,53)");

    const expected = [["q7", 10], ["q-1", 20], ["q0", 30], ["q1", 40], ["redial", 41], ["q2", 51]];
    const candidateFiles = ["q7.txt", "q-1.txt", "q0.txt", "q1.txt", "q2.txt"];
    const excludedIds = [];
    for (const [branch, id] of expected) {
      const result = await selectDelphiQueueCandidate(tx, 7, { excludedIds });
      assert.equal(result.candidate?.branch, branch);
      assert.equal(Number(result.candidate?.row.CODIGO), id);
      assert(result.statements.every(statement => /^SELECT /.test(statement.sql)));
      const selectedFile = branch === "redial" ? "q1.txt" : `${branch}.txt`;
      assert.deepEqual(result.statements.flatMap(item => item.delphiFile ?? []),
        candidateFiles.slice(0, candidateFiles.indexOf(selectedFile) + 1));
      assert(!result.statements.some(statement => statement.sql.includes("5133334444")));
      excludedIds.push(id);
    }
    const empty = await selectDelphiQueueCandidate(tx, 7, { excludedIds });
    assert.equal(empty.candidate, null);
    assert.deepEqual(empty.statements.flatMap(item => item.delphiFile ?? []), candidateFiles);
    assert.equal((await loadDelphiQueueSchedule(tx, 7, 10)).row.CODIGO, 10);
    assert.equal((await loadDelphiQueueSchedule(tx, 7, 11)).row, null);

    await add(connection, 60, { assigned: -2, client: 2, agenda: -200, order: 0 });
    await connection.query("UPDATE operadores SET LIGA_REPRESENTANTE='SIM' WHERE CODIGO=7");
    await connection.query("DROP TABLE uf");
    await connection.query("UPDATE parametros SET FUSO_HORARIO='S'");
    await connection.query("INSERT INTO prioridade_campanha VALUES (1,'RS','SIM','00:00:00','23:59:59')");
    const rep = await selectDelphiQueueCandidate(tx, 7, { finishedId: 10 });
    assert.equal(rep.candidate?.row.CODIGO, 60);
    assert.deepEqual(rep.candidate?.blockedStates, ["RS"]);
    assert.deepEqual(rep.statements[1].params, [7]);
    assert.match(rep.statements[1].sql, /LIGA_REPRESENTANTE_DIAS AS days/);
    assert.deepEqual(delphiCandidatePhones(rep.candidate.row), [{ slot: 1, number: "5133334444", label: "" }]);
    await connection.query("UPDATE prioridade_campanha SET ESTADO='SP'");
    assert.deepEqual((await selectDelphiQueueCandidate(tx, 7, { finishedId: 10 })).candidate?.blockedStates, []);
    await connection.query("UPDATE operadores SET LIGA_REPRESENTANTE_DIAS=90 WHERE CODIGO=7");
    assert.equal((await selectDelphiQueueCandidate(tx, 7, { finishedId: 10 })).candidate?.row.CODIGO, 20);
    await connection.query("SET @inpulse_crm_transfer_at = NOW() - INTERVAL 2 DAY");
    assert.equal((await selectDelphiQueueCandidate(tx, 7, { finishedId: 10 })).candidate, null);
    await connection.query("SET @inpulse_crm_transfer_at = NULL");
    // 09:30 Brasília is 08:30 in Manaus but 07:30 in Eirunepé.
    await connection.query("SET @inpulse_crm_transfer_at = TIMESTAMP(CURDATE(), '09:30:00')");
    await connection.query("UPDATE horarios SET ENTRADA_1='08:00:00',SAIDA_1='18:00:00'");
    await connection.query("ALTER TABLE clientes ADD COD_MUNICIPIO_IBGE INT");
    await connection.query("CREATE TABLE crm_municipalities(id INT PRIMARY KEY, name VARCHAR(70), uf CHAR(2)) ENGINE=InnoDB");
    await connection.query("INSERT INTO crm_municipalities VALUES(1301407,'Eirunepe','AM')");
    const pick = async () => (await selectDelphiQueueCandidate(tx, 7, { finishedId: 10 })).candidate;
    await connection.query("UPDATE clientes SET ESTADO='AM',CIDADE='Manaus' WHERE CODIGO=1");
    assert.equal((await pick())?.row.CODIGO, 20);
    await connection.query("UPDATE clientes SET ESTADO=NULL,CIDADE=NULL,COD_MUNICIPIO_IBGE=1301407 WHERE CODIGO=1");
    assert.notEqual((await pick())?.row.CODIGO, 20);
    await connection.query("UPDATE clientes SET COD_MUNICIPIO_IBGE=NULL WHERE CODIGO=1");
    assert.equal((await pick())?.row.CODIGO, 20);
    await connection.query("UPDATE parametros SET ORDERBY=NULL");
    await assert.rejects(selectDelphiQueueCandidate(tx, 7), error => {
      assert(error instanceof DelphiQueueSelectionError);
      assert.equal(error.code, "TENANT_TELEPHONY_QUEUE_ORDER_MISSING");
      assert.deepEqual(error.statements.map(statement => statement.purpose), ["ordering"]);
      assert.deepEqual(error.statements[0].params, [7]);
      assert.equal(error.statements[0].delphiFile, undefined);
      return true;
    });
  } finally {
    if (created) await connection.query(`DROP DATABASE \`${name}\``);
    await connection.end();
  }
}

const ports = (process.env.DELPHI_QUEUE_MYSQL_PORTS || "").split(",").map(Number).filter(port => port > 0);
if (!ports.length) test("seleção Delphi executada no MySQL", { skip: "Configure DELPHI_QUEUE_MYSQL_PORTS com instâncias descartáveis locais." }, () => {});
for (const port of ports) test(`seleção Delphi executada no MySQL local :${port}`, () => checkDatabase(port));
