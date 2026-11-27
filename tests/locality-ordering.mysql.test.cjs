const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const mysql = require("mysql2/promise");
const { TenantDatabase } = require("../dist/tenant-database/tenant-database");
const { tenantDatabaseConfig } = require("../dist/tenant-database/config");
const { LocalityOrderingService } = require("../dist/catalog-ordering/localities");
const { CatalogOrderingService } = require("../dist/catalog-ordering/service");
const { compileOrder } = require("../dist/catalog-ordering/ordering");
const { associateDddCities } = require("../dist/catalog-ordering/ddd-coverage");
const { synchronizeCustomerMunicipality } = require("../dist/services/customer-municipality");

const catalog = [
	{ id: 4209102, uf: "SC", name: "Joinville" },
	{ id: 4214805, uf: "SC", name: "Rio do Sul" },
	{ id: 4202909, uf: "SC", name: "Brusque" },
	{ id: 4106902, uf: "PR", name: "Curitiba" },
	{ id: 4209409, uf: "SC", name: "São José" },
	{ id: 4100001, uf: "PR", name: "São José" },
];

for (const port of require("./isolated-mysql-ports.cjs")("LOCALITY_MYSQL_PORTS", [13378, 13379])) {
	test(`localities preserve legacy ranking and activate in isolated MySQL ${port}`,
		{ skip: process.env.RUN_LOCALITY_MYSQL !== "true" }, async () => {
			const database = `crm_localities_fixture_${process.pid}`;
			const connection = { host: "127.0.0.1", port, user: "root", password: "locality-fixture-pw" };
			const admin = await mysql.createConnection(connection);
			const db = new TenantDatabase(async tenant => tenant === "qa" ? { ...connection, database, tenant } : null,
				{ ...tenantDatabaseConfig({}), transactionMs: 10000 });
			const service = new LocalityOrderingService(db, async () => catalog);
			const action = (name, body = {}) => service.execute("qa", { action: `localities-${name}`, ...body });
			const criteria = ["ESTADOS", "CIDADES"];
			const oldOrder = compileOrder(criteria, "N");

			try {
				await admin.query(`CREATE DATABASE \`${database}\` DEFAULT CHARACTER SET latin1`);
				await admin.query(`USE \`${database}\``);
				for (const ddl of [
					"CREATE TABLE parametros(CODIGO INT PRIMARY KEY,ORDERBY TEXT,SEQUENCIADEORDENACAO VARCHAR(255),ORDENACAO_APENAS_CIDADE CHAR(1)) ENGINE=InnoDB",
					"CREATE TABLE uf(UF CHAR(2) PRIMARY KEY,NOME VARCHAR(35),ORDEM INT) ENGINE=InnoDB",
					"CREATE TABLE cidades(CODIGO INT PRIMARY KEY,NOME VARCHAR(60),UF VARCHAR(50),ORDEM INT,ORDEMCIDADE INT) ENGINE=InnoDB",
					"CREATE TABLE clientes(CODIGO INT PRIMARY KEY,CIDADE VARCHAR(60),ESTADO CHAR(2),ATIVO CHAR(3)) ENGINE=InnoDB",
					"CREATE TABLE campanhas_clientes(CODIGO INT PRIMARY KEY,CLIENTE INT,CONCLUIDO CHAR(3),DT_AGENDAMENTO DATETIME) ENGINE=InnoDB",
					"CREATE TABLE fone_areas(CODIGO VARCHAR(2) PRIMARY KEY) ENGINE=InnoDB",
					"INSERT INTO fone_areas VALUES ('47')",
					"INSERT INTO uf VALUES ('SC','Santa Catarina',7),('PR','Paraná',8)",
					"INSERT INTO cidades VALUES (1,'Joinville','SC',1,3),(2,'Rio do Sul','SC',3,2),(3,'Curitiba','PR',1,1),(4,'São José','SC',NULL,NULL),(5,'Joinville','SC',1,3)",
					"INSERT INTO clientes VALUES(1,'Rio do Sul','SC','SIM'),(2,'Joinville','SC','SIM'),(3,'Curitiba','PR','SIM'),(4,'Brusque','SC','SIM'),(5,'SAO JOSE','PR','SIM')",
					"INSERT INTO campanhas_clientes SELECT CODIGO,CODIGO,'NAO',NOW() FROM clientes",
				]) await admin.query(ddl);
				await admin.execute("INSERT INTO parametros VALUES(1,?,?,?)", [oldOrder, criteria.join(","), "N"]);
				assert.deepEqual(await action("read"), { available: false, active: false });

				const ddl = readFileSync("docs/sql/20261127-crm-locality-priorities.sql", "utf8")
					.replace(/^--.*$/gm, "").split(";").map(statement => statement.trim()).filter(Boolean);
				for (const statement of ddl) await admin.query(statement);
				const start = await action("read");
				assert.equal(start.prepared, false);
				const prepared = await action("prepare", { revision: start.revision });
				assert.deepEqual(prepared.ranks.filter(row => row.scope === "SC").map(row => [row.locality,row.priority]),
					[["4209102",1],["4214805",3]]);
				assert.equal(prepared.active, false);
				await assert.rejects(action("prepare", { revision: start.revision }), { code: "TENANT_ORDERING_CHANGED" });

				const runOrder = async order => {
					const [rows] = await admin.query(`SELECT cc.CODIGO AS id FROM campanhas_clientes cc JOIN clientes c_ ON c_.CODIGO=cc.CLIENTE ORDER BY ${order}`);
					return rows.map(row => row.id);
				};
				const reviewed = await action("review", { revision: prepared.revision });
				assert.deepEqual(reviewed.review.changed, []);
				assert.deepEqual(reviewed.review.unmapped, []);
				const activate = { revision: reviewed.revision, reviewRevision: reviewed.review.revision, acceptDifferences: false };
				await assert.rejects(action("activate", { ...activate, reviewRevision: "0".repeat(64) }), { code: "TENANT_ORDERING_CHANGED" });
				await admin.query("INSERT INTO cidades VALUES (6,'Cadastro regional','SC',2,NULL)");
				await admin.query("UPDATE clientes SET CIDADE='Cadastro regional' WHERE CODIGO=4");
				await assert.rejects(action("activate", activate), { code: "TENANT_ORDERING_CHANGED" });
				const withDifferences = await action("review", { revision: prepared.revision });
				assert.deepEqual(withDifferences.review.changed, [{ id: 4, state: "SC", city: "Cadastro regional" }]);
				assert.deepEqual(withDifferences.review.unmapped, [{ state: "SC", city: "Cadastro regional" }]);
				await assert.rejects(action("activate", { ...activate, reviewRevision: withDifferences.review.revision }),
					{ code: "TENANT_LOCALITY_REVIEW_REQUIRED" });
				await admin.query("DELETE FROM cidades WHERE CODIGO=6");
				await admin.query("UPDATE clientes SET CIDADE='Brusque' WHERE CODIGO=4");
				const active = await action("activate", activate);
				assert.equal(active.active, true);
				assert.deepEqual(await runOrder(compileOrder(criteria, "N", true)), await runOrder(oldOrder));

				const edited = await action("save", { revision: active.revision, scope: "SC", ids: ["4202909","4214805"] });
				assert.deepEqual(await runOrder(compileOrder(criteria, "N", true)), [4,1,2,3,5]);
				await assert.rejects(action("save", { revision: edited.revision, scope: "SC", ids: ["4106902"] }), { code: "TENANT_ORDERING_INVALID" });
				const refreshed = await action("prepare", { revision: edited.revision });
				assert.deepEqual(refreshed.ranks, edited.ranks);

				const [policies] = await admin.query("SELECT * FROM parametros");
				await new CatalogOrderingService(db).execute("qa", { action: "criteria", criteria, cityMode: "S", expected: policies[0] });
				const currentOrder = compileOrder(criteria, "S", true);
				const [[saved]] = await admin.query("SELECT ORDERBY FROM parametros");
				assert.equal(saved.ORDERBY, currentOrder);
				assert.deepEqual(await runOrder(currentOrder), [3,1,2,4,5]);

				await db.transaction("qa", "crm.catalog-ordering.test", ["clientes"], tx => synchronizeCustomerMunicipality(tx, 5));
				const [[customer]] = await admin.query("SELECT COD_MUNICIPIO_IBGE FROM clientes WHERE CODIGO=5");
				assert.equal(customer.COD_MUNICIPIO_IBGE, 4100001);
				const backfill = async (...args) => JSON.parse((await promisify(execFile)(
					process.execPath, ["scripts/backfill-crm-municipalities.cjs", "--database", database, ...args],
					{ env: { ...process.env, CRM_LOCALITY_DATABASE_URL: `mysql://root:${connection.password}@127.0.0.1:${port}/${database}` } },
				)).stdout);
				assert.equal((await backfill()).identified, 5);
				assert.equal((await backfill("--apply")).updated, 4);
				assert.equal((await backfill("--apply")).updated, 0);

				const link = { action: "phone-area-associate", useIbge: true, ddd: "47", uf: "SC", actorId: 3,
					links: [{ cityId: 4202909, expectedName: "Brusque", providerCity: "Brusque" }] };
				assert.deepEqual(await associateDddCities(db, "qa", link), { added: 1, existing: 0 });
				assert.deepEqual(await associateDddCities(db, "qa", link), { added: 0, existing: 1 });
			} finally {
				await db.close();
				await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
				await admin.end();
			}
		});
}
