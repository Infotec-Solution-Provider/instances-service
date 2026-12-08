const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { mkdir, writeFile, rm } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const test = require("node:test");
const mysql = require("mysql2/promise");
const { TenantDatabase } = require("../dist/tenant-database/tenant-database");
const { writeHoliday } = require("../dist/catalog-ordering/holidays");
const launch = promisify(execFile);

for (const port of require("./isolated-mysql-ports.cjs")("TENANT_MYSQL_PORTS", [13318, 13355])) {
	test("G02 migration, canonical CRUD and reverse projection in fixture " + port,
		{ skip: process.env.RUN_TENANT_MYSQL_TESTS !== "true" }, async () => {
			const host = "127.0.0.1";
			const name = "g02_fixture_" + process.pid + "_" + port;
			const schemas = { alpha: name + "_a", beta: name + "_b", registry: name + "_registry", whatsapp: name + "_wa" };
			const resolver = async tenant => schemas[tenant] && ({
				host, port, database: schemas[tenant], user: "root", password: "", tenant,
			});
			const admin = await mysql.createConnection({ host, port, user: "root" });
			const tenantDb = new TenantDatabase(resolver);
			const oldEnabled = process.env.G02_ENABLED_INSTANCES;
			const temp = join(tmpdir(), name);
			const manifest = join(temp, "migration.json");
			const url = schema => "mysql://root@" + host + ":" + port + "/" + schema;
			const identity = schema => ({ host, port, database: schema });
			async function cli(mode) {
				const { stdout } = await launch(process.execPath,
					[join(__dirname, "../scripts/migrate-g02-holidays.cjs"), mode, manifest],
					{ env: { ...process.env, G02_MIGRATING_INSTANCES: "alpha", G02_ENABLED_INSTANCES: "",
						INSTANCES_DATABASE_URL: url(schemas.registry), G02_TEST_WHATSAPP_URL: url(schemas.whatsapp) } });
				return JSON.parse(stdout.trim());
			}
			const holiday = (DATA, DESCRICAO = "Feriado São João") => ({ DATA, DESCRICAO });
			try {
				await mkdir(temp);
				for (const schema of Object.values(schemas)) await admin.query("CREATE DATABASE " + schema);
				for (const schema of [schemas.alpha, schemas.beta]) await admin.query(
					"CREATE TABLE " + schema + ".feriados (CODIGO INT PRIMARY KEY, DATA DATE NULL, DESCRICAO VARCHAR(60) NULL) ENGINE=InnoDB DEFAULT CHARSET=latin1",
				);
				await admin.query("CREATE TABLE " + schemas.registry + ".clients_servers (instance_name VARCHAR(191) PRIMARY KEY, host VARCHAR(191), port INT, username VARCHAR(191), password VARCHAR(191), \x60database\x60 VARCHAR(191)) ENGINE=InnoDB");
				for (const tenant of ["alpha", "beta"]) await admin.query(
					"INSERT INTO " + schemas.registry + ".clients_servers VALUES (?,?,?,'root','',?)", [tenant, host, port, schemas[tenant]],
				);
				const sourceTable = schemas.whatsapp + ".chat_auto_finish_closed_dates";
				await admin.query("CREATE TABLE " + sourceTable + " (instance VARCHAR(191), date DATE, PRIMARY KEY (instance,date)) ENGINE=InnoDB DEFAULT CHARSET=latin1");
				await admin.query("INSERT INTO " + sourceTable + " VALUES ('alpha','2027-01-01'),('alpha','2027-11-20'),('beta','2027-12-02')");
				const runtimeTable = schemas.whatsapp + ".wpp_runtime_chat_auto_finish_closed_dates";
				await admin.query("CREATE TABLE " + runtimeTable + " LIKE " + sourceTable);
				await admin.query("ALTER TABLE " + runtimeTable + " ADD COLUMN `name` VARCHAR(60) NULL");
				await admin.query("INSERT INTO " + runtimeTable + " VALUES " +
					"('alpha','2027-01-01','Nome alternativo'),('alpha','2027-11-20','Consciência Negra')," +
					"('alpha','2027-12-24',NULL),('beta','2027-12-02','Outra empresa')");
				await admin.query("INSERT INTO " + schemas.alpha + ".feriados VALUES (1,'2027-01-01','Ano Novo'),(2,'2027-01-01','Histórico'),(3,NULL,NULL)");
				const manifestData = {
					environment: "homolog", instancesDatabase: identity(schemas.registry),
					tenants: [{ instance: "alpha", destination: identity(schemas.alpha), rollbackSource: 0,
						sources: ["central", "runtime"].map(kind => ({ kind, database: identity(schemas.whatsapp), urlEnv: "G02_TEST_WHATSAPP_URL" })) }],
				};
				await writeFile(manifest, JSON.stringify(manifestData));
				assert.deepEqual((await cli("--check")).receipt.map(row => row.status), ["existing", "pending", "pending"]);
				const applied = await cli("--apply");
				assert.equal(applied.crmDates, 3);
				assert.deepEqual(applied.receipt.map(row => row.status), ["existing", "inserted", "inserted"]);
				const [afterImport] = await admin.query("SELECT CODIGO,DESCRICAO FROM " + schemas.alpha + ".feriados ORDER BY CODIGO");
				assert.deepEqual(afterImport.map(row => [row.CODIGO, row.DESCRICAO]), [
					[1, "Ano Novo"], [2, "Histórico"], [3, null], [4, "Consciência Negra"], [5, "Dia de fechamento"],
				]);
				assert.deepEqual((await cli("--apply")).receipt.map(row => row.status), ["existing", "existing", "existing"]);

				process.env.G02_ENABLED_INSTANCES = "alpha,beta";
				const create = fields => writeHoliday(tenantDb, "alpha", { action: "holiday-create", fields });
				await assert.rejects(create(holiday("2027-01-01")), { code: "TENANT_HOLIDAY_DATE_OCCUPIED" });
				const change = { action: "holiday-patch", id: 3, expected: { DATA: null, DESCRICAO: null }, fields: holiday("2027-06-24") };
				assert.deepEqual(await writeHoliday(tenantDb, "alpha", change), { CODIGO: 3, ...change.fields });
				await assert.rejects(writeHoliday(tenantDb, "alpha", change), { code: "TENANT_ORDERING_CHANGED" });
				const concurrent = await Promise.allSettled([create(holiday("2028-06-24")), create(holiday("2028-06-24"))]);
				assert.equal(concurrent.filter(result => result.status === "fulfilled").length, 1);
				assert.equal((await writeHoliday(tenantDb, "beta", { action: "holiday-create", fields: holiday("2027-01-01") })).CODIGO, 1);
				await writeHoliday(tenantDb, "alpha", { action: "holiday-delete", id: 2, expected: holiday("2027-01-01", "Histórico") });
				await writeHoliday(tenantDb, "alpha", { action: "holiday-delete", id: 4, expected: holiday("2027-11-20", "Consciência Negra") });
				assert.equal((await cli("--restore-legacy")).projected, 4);
				const [days] = await admin.query("SELECT instance,CAST(date AS CHAR) AS day FROM " + sourceTable + " ORDER BY instance,date");
				assert.deepEqual(days.map(row => [row.instance, row.day]),
					[["alpha", "2027-01-01"], ["alpha", "2027-06-24"], ["alpha", "2027-12-24"],
						["alpha", "2028-06-24"], ["beta", "2027-12-02"]]);

				await writeHoliday(tenantDb, "alpha", {
					action: "holiday-patch", id: 1, expected: holiday("2027-01-01", "Ano Novo"),
					fields: { DESCRICAO: "Ano Novo revisado" },
				});
				await admin.query("UPDATE " + runtimeTable + " SET `name`='Véspera anterior' WHERE instance='alpha' AND date='2027-12-24'");
				manifestData.tenants[0].rollbackSource = 1;
				await writeFile(manifest, JSON.stringify(manifestData));
				assert.equal((await cli("--restore-legacy")).projected, 4);
				const [namedDays] = await admin.query("SELECT instance,CAST(date AS CHAR) AS day,`name` FROM " + runtimeTable + " ORDER BY instance,date");
				assert.deepEqual(namedDays.map(row => [row.instance, row.day, row.name]), [
					["alpha", "2027-01-01", "Ano Novo revisado"], ["alpha", "2027-06-24", "Feriado São João"],
					["alpha", "2027-12-24", "Véspera anterior"], ["alpha", "2028-06-24", "Feriado São João"],
					["beta", "2027-12-02", "Outra empresa"],
				]);
			} finally {
				if (oldEnabled === undefined) delete process.env.G02_ENABLED_INSTANCES;
				else process.env.G02_ENABLED_INSTANCES = oldEnabled;
				await tenantDb.close();
				for (const schema of Object.values(schemas)) await admin.query("DROP DATABASE IF EXISTS " + schema);
				await admin.end();
				await rm(manifest, { force: true });
				await require("node:fs/promises").rmdir(temp).catch(error => { if (error.code !== "ENOENT") throw error; });
			}
		});
}
