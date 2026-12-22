const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { readFile } = require("node:fs/promises");
const { join } = require("node:path");
const test = require("node:test");
const mysql = require("mysql2/promise");
const { TenantDatabase } = require("../dist/tenant-database/tenant-database");
const {
	noActionConfirmOperation, noActionOperation, noActionTables, parseNoActionCommand, runNoAction,
} = require("../dist/tenant-database/no-action-inactivation");

const key = "fixture-only-g24-key-012345678901234";
const envelope = { operation: noActionOperation, actorId: 1, sectorId: null };
const parse = (action, fields) => parseNoActionCommand({ ...envelope, action, ...fields });
const matches = code => ({ code: "TENANT_NO_ACTION_" + code });

test("G24: filtro de até mil clientes independente do limite de cem marcações", () => {
	const all = Array.from({ length: 1000 }, (_, i) => i + 1);
	const search = filters => parse("search", { filters, after: 0 });
	assert.deepEqual(search({ customerIds: all }).filters.customerIds, all);
	assert.deepEqual(search({ customerIds: [7, 2] }).filters.customerIds, [2, 7]);
	assert.equal(search({ customerId: 2 }).filters.customerId, 2);
	for (const customerIds of [[], ["1"], [0], [1, 1], [...all, 1001]]) {
		assert.throws(() => search({ customerIds }), matches("INVALID"));
	}
	assert.throws(() => search({ customerId: 2, customerIds: [2] }), matches("INVALID"));
	assert.throws(() => parse("preview", { filters: {}, customerIds: all.slice(0, 101) }), matches("INVALID"));
	assert.equal(parse("preview", { filters: { customerIds: all }, customerIds: all.slice(0, 100) }).customerIds.length, 100);
});

test("G24: seletor avançado respeita os filtros externos e valida combinações", () => {
	const lookup = extras => parse("customers", { filters: { erp: "007" }, criteria: { search: "Alfa" }, page: 1, ...extras });
	const command = lookup({});
	assert.equal(command.picker.filters.search, "Alfa");
	assert.equal(command.filters.erp, "007");
	assert(noActionTables(command).includes("campanhas"));
	assert(!noActionTables(command).includes("segmentos"));
	assert(noActionTables(lookup({ criteria: { segment: "Varejo" } })).includes("segmentos"));
	const optional = ["contatos", "cargos", "midias", "unidades"];
	assert.deepEqual(noActionTables(command).filter(table => optional.includes(table)), []);
	const byContact = noActionTables(lookup({ criteria: { contactName: "Luz" } }));
	assert(byContact.includes("contatos") && !byContact.includes("cargos"));
	const combined = noActionTables(lookup({ criteria: { contactRole: "Compras", unit: "Sul", media: "Jornal" } }));
	assert(optional.every(table => combined.includes(table)));
	assert.throws(() => lookup({ page: 0 }), matches("INVALID"));
	assert.throws(() => lookup({ filters: { customerIds: [2] } }), matches("INVALID"));
	assert.throws(() => lookup({ criteria: { sql: "SELECT 1" } }), matches("INVALID"));
});

test("G24: seletor verifica acesso e combina setor, último atendimento, período e critérios", async () => {
	const command = parse("customers", {
		sectorId: 2, page: 1, filters: { erp: "007", from: "2026-11-01", to: "2026-11-30" },
		criteria: { city: "Sapiranga" },
	});
	const tx = (role, sectorId) => ({
		tenant: "nunes",
		async execute(sql, values) {
			if (sql.startsWith("SELECT ATIVO AS active")) return [{ active: "SIM", role, sectorId }];
			assert.match(sql, /SELECT COUNT\(\*\).*MAX\(last_cc.CODIGO\).*last_cc.CONCLUIDO='SIM'/);
			assert.match(sql, /cli.ATIVO='SIM'.*r.COD_ACAO IS NULL.*cli.SETOR = \?.*cli.COD_ERP = \?/);
			assert.match(sql, /cc.DT_AGENDAMENTO >= \?.*cc.DT_AGENDAMENTO <= \?.*cli.CIDADE/);
			assert.deepEqual(values, [0, 2, "007", "2026-11-01", "2026-11-30 23:59:59", "Sapiranga"]);
			return [{ n: 0 }];
		},
	});
	await assert.rejects(runNoAction(tx("ATIVO", 2), command, key), matches("FORBIDDEN"));
	await assert.rejects(runNoAction(tx("ADMIN", 3), command, key), matches("FORBIDDEN"));
	assert.deepEqual(await runNoAction(tx("ADMIN", 2), command, key), { items: [], total: 0, pageSize: 25 });
});

test("G24: consulta busca os nomes de campanha da página em uma única leitura", async () => {
	const command = parse("search", { filters: { customerIds: [3, 4, 5] }, after: 0 });
	let reads = 0;
	const tx = {
		tenant: "alpha",
		async execute(sql, values) {
			if (sql.startsWith("SELECT ATIVO AS active")) return [{ active: "SIM", role: "ADMIN", sectorId: null }];
			if (sql.startsWith("SELECT cli.CODIGO AS id")) {
				assert.match(sql, /cli.CODIGO IN \(\?,\?,\?\)/);
				assert.deepEqual(values, [0, 3, 4, 5]);
				return [{ id: 3, campaignId: 7 }, { id: 4, campaignId: 7 }, { id: 5, campaignId: null }];
			}
			assert.match(sql, /FROM campanhas WHERE CODIGO IN \(\?\)/);
			assert.deepEqual(values, [7]);
			reads++;
			return [{ id: 7, name: "Renovações" }];
		},
	};
	const page = await runNoAction(tx, command, key);
	assert.equal(reads, 1);
	assert.deepEqual(page.items.map(item => item.campaignName), ["Renovações", "Renovações", null]);
});

test("strict input rejects duplicates, invalid dates and caller-supplied SQL", () => {
	assert.throws(() => parse("preview", { filters: {}, customerIds: [2, 2] }), matches("INVALID"));
	assert.throws(() => parse("search", { filters: { from: "2026-02-31" }, after: 0 }), matches("INVALID"));
	assert.throws(() => parse("search", { filters: { from: "2026-12-01", to: "2026-11-30" }, after: 0 }), matches("INVALID"));
	assert.throws(() => parse("search", { filters: {}, after: 0, sql: "SELECT 1" }), matches("INVALID"));
	assert.deepEqual(parse("preview", { filters: {}, customerIds: [8, 2] }).customerIds, [2, 8]);
});

const enabled = process.env.RUN_G24_MYSQL_TESTS === "true";
const ports = require("./isolated-mysql-ports.cjs")("G24_MYSQL_PORTS", [13318, 13355]);
for (const port of ports) {
	test("G24: paridade, bloqueios, isolamento e rollback em MySQL local " + port, { skip: !enabled }, async t => {
		const options = { host: "127.0.0.1", port, user: "root", password: "" };
		const admin = await mysql.createConnection(options);
		const prefix = "g24_fixture_" + randomUUID().replaceAll("-", "") + "_";
		const schemas = ["alpha", "beta", "nunes"].map(tenant => prefix + tenant);
		const created = [];
		const db = new TenantDatabase(async tenant => {
			if (tenant !== "alpha" && tenant !== "beta" && tenant !== "nunes") return null;
			return { ...options, tenant, database: prefix + tenant };
		});
		t.after(async () => {
			await db.close();
			for (const schema of created) await admin.query("DROP DATABASE IF EXISTS " + schema);
			await admin.end();
		});
		const ddl = await readFile(join(__dirname, "../docs/sql/20261119-crm-no-action-inactivations.sql"), "utf8");
		for (const schema of schemas) {
			await admin.query("CREATE DATABASE " + schema + " CHARACTER SET latin1");
			created.push(schema);
			await admin.query("USE " + schema);
			for (const sql of [
				"CREATE TABLE operadores (CODIGO INT PRIMARY KEY, NOME VARCHAR(80), ATIVO CHAR(3), NIVEL VARCHAR(15), SETOR INT) ENGINE=InnoDB",
				"CREATE TABLE clientes (CODIGO INT PRIMARY KEY, RAZAO VARCHAR(80), COD_ERP VARCHAR(20), COD_CAMPANHA INT, ATIVO CHAR(3), SETOR INT) ENGINE=InnoDB",
				"CREATE TABLE campanhas (CODIGO INT PRIMARY KEY, NOME VARCHAR(80)) ENGINE=InnoDB",
				"CREATE TABLE segmentos (CODIGO INT PRIMARY KEY, NOME VARCHAR(80)) ENGINE=InnoDB",
				"CREATE TABLE grupos (CODIGO INT PRIMARY KEY, DESCRICAO VARCHAR(80)) ENGINE=InnoDB",
				"CREATE TABLE origens_sgr (CODIGO INT PRIMARY KEY, DESCRICAO VARCHAR(80)) ENGINE=InnoDB",
				"CREATE TABLE resultados (CODIGO INT PRIMARY KEY, NOME VARCHAR(80), COD_ACAO INT) ENGINE=InnoDB",
				"CREATE TABLE campanhas_clientes (CODIGO INT PRIMARY KEY, CLIENTE INT, CAMPANHA INT, OPERADOR INT, CONCLUIDO CHAR(3), RESULTADO INT, DT_AGENDAMENTO DATETIME, DT_RESULTADO DATETIME, DATA_HORA_LIG DATETIME, DATA_HORA_FIM DATETIME, INDEX por_cliente (CLIENTE)) ENGINE=InnoDB",
				"CREATE TABLE motivo_desativacao_cliente (CODIGO INT AUTO_INCREMENT PRIMARY KEY, CLIENTE INT, OPERADOR INT, DATAHORA DATETIME, MOTIVO VARCHAR(500), INDEX por_cliente (CLIENTE)) ENGINE=InnoDB",
				"CREATE TABLE telephony_calls (id INT PRIMARY KEY, schedule_id INT, ended_at DATETIME, state VARCHAR(20), INDEX por_agenda (schedule_id)) ENGINE=InnoDB",
				"CREATE TABLE telephony_operator_state (operator_id INT PRIMARY KEY, pending_schedule_id INT, state VARCHAR(20)) ENGINE=InnoDB",
				"CREATE TABLE historico_cli (CODIGO INT PRIMARY KEY, CLIENTE INT, RESULTADO INT, OBSERVACAO VARCHAR(100)) ENGINE=InnoDB",
				ddl,
				"INSERT INTO operadores VALUES (1,'Admin','SIM','ADMIN',2),(2,'Outro admin','SIM','ADMIN',3),(3,'Operador','SIM','ATIVO',2)",
				"INSERT INTO campanhas VALUES (9,'Renovações')",
				"INSERT INTO clientes VALUES (1,'Alfa 100%','007',9,'SIM',2),(2,'Beta','8',9,'SIM',3),(3,'Gama','9',9,'SIM',2),(4,'Delta','10',9,'SIM',2),(5,'Eco','11',9,'SIM',2),(6,'Foxtrot','12',9,'NAO',2),(7,'Golf','13',9,'SIM',2),(8,'Hotel','14',9,'SIM',2)",
				"ALTER TABLE clientes ADD OPERADOR INT, ADD FANTASIA VARCHAR(80), ADD CPF_CNPJ VARCHAR(20), ADD CIDADE VARCHAR(60), ADD ESTADO CHAR(2), ADD AREA1 INT, ADD FONE1 VARCHAR(20), ADD AREA2 INT, ADD FONE2 VARCHAR(20), ADD AREA3 INT, ADD FONE3 VARCHAR(20), ADD EMAIL VARCHAR(120)",
				"ALTER TABLE clientes ADD EMAIL2 VARCHAR(120), ADD CEP VARCHAR(12)",
				"UPDATE clientes SET CIDADE='Sapiranga', ESTADO='RS', OPERADOR=3 WHERE CODIGO=1",
				"UPDATE clientes SET EMAIL2='secundario@example.org', CEP='93.800-000' WHERE CODIGO IN (1,3,4,6)",
				"INSERT INTO resultados VALUES (1,'Final sem ação',NULL),(2,'Resultado zero',0),(3,'Com ação',6)",
				"INSERT INTO motivo_desativacao_cliente (CLIENTE, OPERADOR, DATAHORA, MOTIVO) VALUES (2,1,'2026-07-01','Motivo anterior')",
				"INSERT INTO historico_cli VALUES (5,1,1,'Atendimento preservado')",
				"INSERT INTO campanhas_clientes (CODIGO,CLIENTE,CAMPANHA,OPERADOR,CONCLUIDO,RESULTADO,DT_AGENDAMENTO,DT_RESULTADO) VALUES " +
					"(10,1,9,3,'SIM',3,'2026-11-09','2026-11-20'),(11,1,9,3,'SIM',1,'2026-11-10 23:59:59','2026-11-10'),(12,1,9,3,'NAO',NULL,'2026-11-30',NULL)," +
					"(20,2,9,3,'SIM',1,'2026-11-12','2026-11-12'),(21,2,9,3,NULL,NULL,'2026-11-30',NULL)," +
					"(30,3,9,3,'SIM',1,'2026-11-12','2026-11-12'),(31,3,9,3,'SIM',1,'2026-12-01','2026-11-01')," +
					"(39,4,9,3,'SIM',1,'2026-11-11','2026-11-11'),(40,4,9,3,'SIM',2,'2026-11-12','2026-11-12')," +
					"(50,5,9,3,'SIM',99,'2026-11-12','2026-11-12')," +
					"(60,6,9,3,'SIM',1,'2026-11-12','2026-11-12'),(70,7,9,99,'SIM',1,'2026-11-12','2026-11-12')",
			]) await admin.query(sql);
		}
		await admin.query("USE " + schemas[0]);
		const run = (action, fields, tenant = "alpha") => {
			const command = parse(action, fields);
			const operation = action === "confirm" ? noActionConfirmOperation : noActionOperation;
			return db.transaction(tenant, operation, noActionTables(command), tx => runNoAction(tx, command, key));
		};
		const filters = { from: "2026-11-10", to: "2026-11-30" };
		const listed = await run("search", { filters, after: 0 });
		assert.deepEqual(listed.items.map(x => [x.id, x.scheduleId]), [[1, 11], [2, 20]]);
		assert.equal(listed.items[0].campaignName, "Renovações");
		const narrowed = await run("search", { filters: { ...filters, customerIds: [1, 3, 4] }, after: 0 });
		assert.deepEqual(narrowed.items.map(x => x.id), [1]);
		const picker = { filters, page: 1, criteria: {} };
		const scoped = await run("customers", picker);
		assert.equal(scoped.total, 2);
		assert.deepEqual(scoped.items.map(item => item.id), [1, 2]);
		const byTown = await run("customers", { ...picker, criteria: { city: "Sapiranga", owner: "Operador" } });
		assert.deepEqual(byTown.items.map(x => [x.id, x.campaignName]), [[1, "Renovações"]]);
		const bySelection = await run("customers", { ...picker, criteria: { cityExact: "sapiranga", state: "RS", ownerId: "3", campaignId: "9" } });
		assert.deepEqual(bySelection.items.map(x => x.id), [1]);
		const bySeveral = await run("customers", {
			...picker, criteria: {
				state: ["RS", "SC"],
				cityExact: [{state: "RS", city: "Sapiranga"}, {state: "SC", city: "Blumenau"}],
				ownerId: ["2", "3"], campaignId: ["8", "9"],
			},
		});
		assert.deepEqual(bySeveral.items.map(x => x.id), [1]);
		assert.equal((await run("customers", { ...picker, criteria: { cityExact: "Sapiranga", state: "SC" } })).total, 0);
		// Os mesmos dados constam em um cadastro fora do período, um com ação e um inativo.
		const byAddress = await run("customers", { ...picker, criteria: { zipCode: "938", email: "secundario" } });
		assert.deepEqual(byAddress.items.map(item => item.id), [1]);
		const missingEmail = { ...picker, criteria: { hasEmail: "no" } };
		assert.deepEqual((await run("customers", missingEmail)).items.map(item => item.id), [2]);
		assert.equal((await run("customers", { ...missingEmail, sectorId: 2 }, "nunes")).total, 0);
		assert.equal((await run("customers", { ...missingEmail, filters: { ...filters, erp: "007" } })).total, 0);
		assert.equal((await run("customers", { ...picker, filters: { ...filters, erp: "007" }, criteria: { search: "Beta" } })).total, 0);
		assert.equal((await run("customers", { ...picker, sectorId: 2 }, "nunes")).total, 1);
		await assert.rejects(run("customers", { ...picker, actorId: 3 }), matches("FORBIDDEN"));
		const exact = await run("search", { filters: { erp: "007", name: "100%" }, after: 0 });
		assert.deepEqual(exact.items.map(x => x.id), [1]);
		assert.deepEqual((await run("search", { filters, after: 1 })).items.map(x => x.id), [2]);
		const restricted = await run("search", { filters, after: 0, sectorId: 2 }, "nunes");
		assert.deepEqual(restricted.items.map(x => x.id), [1]);
		await assert.rejects(run("search", { filters, after: 0, actorId: 3 }), matches("FORBIDDEN"));
		await assert.rejects(run("search", { filters, after: 0, sectorId: 3 }, "nunes"), matches("FORBIDDEN"));
		await assert.rejects(run("preview", { filters, customerIds: [5] }), matches("CHANGED"));
		await admin.query("INSERT INTO telephony_calls VALUES (1,12,NULL,'prepared')");
		let preview = await run("preview", { filters, customerIds: [1, 2] });
		assert.equal(preview.blocker, "IN_PROGRESS");
		assert.equal(preview.items[0].inProgress, true);
		await admin.query("DELETE FROM telephony_calls WHERE id=1");
		await admin.query("INSERT INTO telephony_operator_state VALUES (3,12,'pending')");
		assert.equal((await run("preview", { filters, customerIds: [1] })).blocker, "IN_PROGRESS");
		await admin.query("DELETE FROM telephony_operator_state WHERE operator_id=3");
		await admin.query("UPDATE campanhas_clientes SET DATA_HORA_LIG='2026-11-19 10:00:00' WHERE CODIGO=12");
		assert.equal((await run("preview", { filters, customerIds: [1] })).blocker, "IN_PROGRESS");
		await admin.query("UPDATE campanhas_clientes SET DATA_HORA_FIM='2026-11-19 10:05:00' WHERE CODIGO=12");
		await admin.query("CREATE TRIGGER g24_no_write BEFORE UPDATE ON clientes FOR EACH ROW SET NEW.RAZAO='Alterado'");
		preview = await run("preview", { filters, customerIds: [1, 2] });
		assert.equal(preview.blocker, "TRIGGERS");
		await admin.query("DROP TRIGGER g24_no_write");
		preview = await run("preview", { filters, customerIds: [1, 2] });
		assert.deepEqual(preview.items.map(x => x.pendingCount), [1, 1]);
		assert.equal(preview.items[0].campaignName, "Renovações");
		await admin.query("UPDATE campanhas SET NOME='Novo nome' WHERE CODIGO=9");
		const renamed = await run("preview", { filters, customerIds: [1, 2] });
		assert.equal(renamed.items[0].campaignName, "Novo nome");
		assert.equal(renamed.version, preview.version);
		assert.equal(preview.blocker, null);
		const operation = { operationId: randomUUID(), customerIds: [2, 1], version: preview.version, reason: "Sem ação" };
		await assert.rejects(run("confirm", operation, "beta"), matches("CHANGED"));
		await assert.rejects(run("confirm", { ...operation, actorId: 2 }), matches("CHANGED"));
		await admin.query("ALTER TABLE crm_no_action_inactivations ADD faltante INT NOT NULL");
		await assert.rejects(run("confirm", operation), { code: "TENANT_TRANSACTION_QUERY_FAILED" });
		assert.deepEqual((await admin.query("SELECT ATIVO FROM clientes WHERE CODIGO IN (1,2) ORDER BY CODIGO"))[0].map(x => x.ATIVO), ["SIM", "SIM"]);
		assert.equal((await admin.query("SELECT COUNT(*) AS n FROM motivo_desativacao_cliente"))[0][0].n, 1);
		await admin.query("ALTER TABLE crm_no_action_inactivations DROP faltante");
		const [schedulesBefore] = await admin.query("SELECT * FROM campanhas_clientes ORDER BY CODIGO");
		const [historyBefore] = await admin.query("SELECT * FROM historico_cli");
		assert.equal((await run("receipt", { operationId: operation.operationId })).status, "unconfirmed");
		const saved = await run("confirm", operation);
		assert.deepEqual(saved.customerIds, [1, 2]);
		assert.deepEqual(await run("confirm", operation), saved);
		assert.deepEqual(await run("receipt", { operationId: operation.operationId }), saved);
		assert.equal((await run("receipt", { operationId: operation.operationId, actorId: 2 })).status, "unconfirmed");
		await assert.rejects(run("confirm", { ...operation, reason: "Outro motivo" }), matches("OPERATION_CONFLICT"));
		assert.deepEqual((await admin.query("SELECT ATIVO FROM clientes WHERE CODIGO IN (1,2,3) ORDER BY CODIGO"))[0].map(x => x.ATIVO), ["NAO", "NAO", "SIM"]);
		assert.deepEqual((await admin.query("SELECT CLIENTE,MOTIVO FROM motivo_desativacao_cliente ORDER BY CLIENTE"))[0].map(x => [x.CLIENTE, x.MOTIVO]), [[1, "Sem ação"], [2, "Motivo anterior"]]);
		assert.deepEqual((await admin.query("SELECT * FROM campanhas_clientes ORDER BY CODIGO"))[0], schedulesBefore);
		assert.deepEqual((await admin.query("SELECT * FROM historico_cli"))[0], historyBefore);
		const [lateStart] = await admin.query(
			"UPDATE campanhas_clientes SET DATA_HORA_LIG=NOW() WHERE CODIGO=12 AND EXISTS " +
			"(SELECT 1 FROM clientes c WHERE c.CODIGO=campanhas_clientes.CLIENTE AND c.ATIVO='SIM' FOR UPDATE)",
		);
		assert.equal(lateStart.affectedRows, 0);

		const review = await run("preview", { filters: {}, customerIds: [3] });
		await admin.beginTransaction();
		await admin.query("UPDATE campanhas_clientes SET RESULTADO=3 WHERE CODIGO=31");
		const concurrent = assert.rejects(run("confirm", {
			operationId: randomUUID(), customerIds: [3], version: review.version, reason: "Sem ação",
		}), matches("CHANGED"));
		await new Promise(resolve => setTimeout(resolve, 100));
		await admin.commit();
		await concurrent;
		assert.equal((await admin.query("SELECT ATIVO FROM clientes WHERE CODIGO=3"))[0][0].ATIVO, "SIM");
	});
}
