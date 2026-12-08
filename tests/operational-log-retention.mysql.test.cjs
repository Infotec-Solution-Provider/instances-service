const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const { randomUUID } = require("node:crypto");
const mysql = require("mysql2/promise");
const { TenantDatabase } = require("../dist/tenant-database/tenant-database");
const {
	archiveTable, operationalLogOperation, operationalLogTables, parseOperationalLogCommand,
	purgeExpiredOperationalLogPayloads, runOperationalLogCommand,
} = require("../dist/tenant-database/operational-log-retention");
const migration = readFileSync(join(__dirname, "../migrations/20261201-operational-log-retention.sql"), "utf8");
const policyMigration = readFileSync(join(__dirname, "../migrations/20261207-operational-log-access-policy.sql"), "utf8");
const fixtureKey = Buffer.alloc(32, 37);
const now = new Date("2026-12-01T12:00:00Z");
const period = { from: "2026-05-01", to: "2026-05-31" };

for (const port of (process.env.OPERATIONAL_LOG_TEST_PORTS ?? "").split(",").filter(Boolean).map(Number)) {
	test("transactional operational log retention on isolated MySQL " + port, async () => {
		assert.ok([14255, 14280].includes(port));
		const database = "operational_log_retention_" + process.pid + "_" + port;
		const config = { host: "127.0.0.1", port, user: "root", password: "", dateStrings: true };
		const setup = await mysql.createConnection(config);
		await setup.query("CREATE DATABASE `" + database + "` CHARACTER SET latin1");
		const db = new TenantDatabase(async tenant => ({ ...config, database, tenant }));
		const grant = { timeZone: "America/Sao_Paulo", operatorLogin: "admin" };
		const run = (action, values = {}, access = grant) => db.transaction("fixture", operationalLogOperation, operationalLogTables,
			tx => runOperationalLogCommand(tx, parseOperationalLogCommand({ operation: operationalLogOperation, actorId: 7, action, ...values }), access, fixtureKey, now));
		try {
			await setup.query("USE `" + database + "`");
			for (const sql of [
				"CREATE TABLE operadores(CODIGO INT PRIMARY KEY, LOGIN VARCHAR(30), ATIVO VARCHAR(3), NIVEL VARCHAR(12)) ENGINE=InnoDB",
				"CREATE TABLE _log(CODIGO INT PRIMARY KEY AUTO_INCREMENT, TABELA CHAR(20) NOT NULL, OPERACAO VARCHAR(30) NOT NULL, DATA_HORA DATETIME NOT NULL, OPERADOR INT, CODIGO_PK INT) ENGINE=InnoDB",
				"CREATE TABLE _logdetalhe(CODIGO INT PRIMARY KEY AUTO_INCREMENT, CODIGOLOG INT NOT NULL, CAMPO VARCHAR(30) NOT NULL, OLD_VALOR TEXT, NEW_VALOR TEXT, INDEX(CODIGOLOG), FOREIGN KEY(CODIGOLOG) REFERENCES _log(CODIGO)) ENGINE=InnoDB",
				"CREATE TABLE _logmovimento(CODIGO INT PRIMARY KEY AUTO_INCREMENT, OPERADOR INT, DATA_HORA DATETIME NOT NULL, INICIO DATE NOT NULL, FIM DATE NOT NULL, IP VARCHAR(20) NOT NULL, QUANTIDADE INT) ENGINE=InnoDB",
			]) await setup.query(sql);
			for (const sql of migration.replace(/^--.*$/gm, "").split(";").filter(sql => sql.trim())) await setup.query(sql);
			await setup.query("INSERT INTO operadores VALUES (7,'admin','SIM','ADMIN'),(8,'operator','SIM','ATIVO')");
			await setup.query("INSERT INTO _log VALUES (1,'CLIENTES','UPDATE','2026-05-01 00:00:00',7,1),(2,'UNIDADES','UPDATE','2026-05-31 23:59:59',NULL,NULL),(3,'CLIENTES','UPDATE','2026-06-05 00:00:00',7,3)");
			await setup.query("INSERT INTO _logdetalhe VALUES (1,1,'NOME',NULL,UNHEX('4A6FE36F')),(2,2,'NOME',UNHEX('00E7'),'')");
			await assert.rejects(run("history", { actorId: 8 }), { code: "TENANT_OPERATIONAL_LOG_FORBIDDEN" });
			await assert.rejects(run("preview", period, null), { code: "TENANT_OPERATIONAL_LOG_FORBIDDEN" });
			const previous = await run("preview", period);
			assert.equal(previous.count, 2);
			await setup.query("UPDATE _logdetalhe SET NEW_VALOR='alterado' WHERE CODIGO=1");
			await assert.rejects(run("confirm", { ...period, operationId: previous.operationId, version: previous.version, ip: "2001:db8::1" }), { code: "TENANT_OPERATIONAL_LOG_CHANGED" });
			const [beforeHeaders] = await setup.query("SELECT * FROM _log ORDER BY CODIGO");
			const [beforeDetails] = await setup.query("SELECT CODIGO, CODIGOLOG, HEX(CAMPO) fieldHex, HEX(OLD_VALOR) oldHex, HEX(NEW_VALOR) newHex FROM _logdetalhe ORDER BY CODIGO");
			const ready = await run("preview", period);
			const command = { ...period, operationId: ready.operationId, version: ready.version, ip: "2001:db8::1234" };

			await setup.query("CREATE TRIGGER log_archive_test BEFORE INSERT ON _logmovimento FOR EACH ROW SET NEW.QUANTIDADE=99");
			await assert.rejects(run("confirm", command), { code: "TENANT_OPERATIONAL_LOG_SCHEMA" });
			await setup.query("DROP TRIGGER log_archive_test");
			await setup.query("ALTER TABLE " + archiveTable + " MODIFY archive_payload VARBINARY(32) NULL");
			await assert.rejects(run("confirm", command), { code: "TENANT_TRANSACTION_QUERY_FAILED" });
			const [rollbackHeaders] = await setup.query("SELECT * FROM _log ORDER BY CODIGO");
			const [rollbackAudit] = await setup.query("SELECT CODIGO FROM _logmovimento");
			assert.deepEqual(rollbackHeaders, beforeHeaders);
			assert.deepEqual(rollbackAudit, []);
			await setup.query("ALTER TABLE " + archiveTable + " MODIFY archive_payload MEDIUMBLOB NULL");
			const archived = await run("confirm", command);
			assert.deepEqual(await run("confirm", command), archived);
			assert.deepEqual(await run("receipt", { operationId: ready.operationId }), archived);
			assert.equal(archived.quantity, 2);
			assert.equal(archived.recoverable, true);
			const [archiveRows] = await setup.query("SELECT archive_payload FROM " + archiveTable);
			assert.equal(archiveRows.length, 1);
			assert.ok(Buffer.isBuffer(archiveRows[0].archive_payload));
			assert.ok(!archiveRows[0].archive_payload.includes(Buffer.from("CLIENTES")));
			const [retained] = await setup.query("SELECT CODIGO FROM _log");
			assert.deepEqual(retained, [{ CODIGO: 3 }]);
			const [movements] = await setup.query("SELECT IP, QUANTIDADE FROM _logmovimento");
			assert.deepEqual(movements, [{ IP: "2001:db8::1234", QUANTIDADE: 2 }]);
			assert.equal((await run("history", {}, null)).data[0].operationId, ready.operationId);

			await assert.rejects(run("restore", { operationId: ready.operationId }, null), { code: "TENANT_OPERATIONAL_LOG_FORBIDDEN" });
			const tampered = Buffer.from(archiveRows[0].archive_payload);
			tampered[tampered.length - 1] ^= 1;
			await setup.execute("UPDATE " + archiveTable + " SET archive_payload=?", [tampered]);
			await assert.rejects(run("restore", { operationId: ready.operationId }), { code: "TENANT_OPERATIONAL_LOG_ARCHIVE" });
			await setup.execute("UPDATE " + archiveTable + " SET archive_payload=?", [archiveRows[0].archive_payload]);
			await setup.query("INSERT INTO _log VALUES (1,'CLIENTES','UPDATE','2026-08-01 00:00:00',7,1)");
			await assert.rejects(run("restore", { operationId: ready.operationId }), { code: "TENANT_OPERATIONAL_LOG_RESTORE_CONFLICT" });
			await setup.query("DELETE FROM _log WHERE CODIGO=1");
			const restored = await run("restore", { operationId: ready.operationId });
			assert.ok(restored.restoredAt);
			assert.equal(restored.restoredBy, 7);
			assert.deepEqual(await run("restore", { operationId: ready.operationId }), restored);
			const [afterHeaders] = await setup.query("SELECT * FROM _log ORDER BY CODIGO");
			const [afterDetails] = await setup.query("SELECT CODIGO, CODIGOLOG, HEX(CAMPO) fieldHex, HEX(OLD_VALOR) oldHex, HEX(NEW_VALOR) newHex FROM _logdetalhe ORDER BY CODIGO");
			assert.deepEqual(afterHeaders, beforeHeaders);
			assert.deepEqual(afterDetails, beforeDetails);
			await setup.query("UPDATE " + archiveTable + " SET expires_at_utc='2001-01-01 00:00:00'");
			assert.equal(await db.transaction("fixture", "crm.operational-log.purge", [archiveTable], purgeExpiredOperationalLogPayloads), 1);
			const [[expired]] = await setup.query("SELECT archive_payload FROM " + archiveTable);
			assert.equal(expired.archive_payload, null);
			assert.equal((await run("history", {}, null)).data.length, 1);
		} finally {
			await db.close();
			await setup.query("DROP DATABASE `" + database + "`");
			await setup.end();
		}
	});
}

if ((process.env.OPERATIONAL_LOG_TEST_PORTS ?? "").split(",").includes("14280")) {
	test("the Admin parameter isolates tenants, binds users and serializes revocation with CRM writes", async () => {
		const socket = { host: "127.0.0.1", port: 14280 };
		const catalog = "operational_catalog_" + process.pid;
		const crm = "homolog-crm-operational-" + process.pid;
		const policy = "access-policy-homolog";
		const crmUser = "oplog_crm_" + process.pid;
		const policyUser = "oplog_policy_" + process.pid;
		const password = "isolated-qa";
		process.env.ADMIN_ENVIRONMENT = "homolog";
		process.env.ADMIN_REVISION_KEY = "fixture-key-for-revision-384-bits";
		process.env.INSTANCES_DATABASE_URL = "mysql://root@127.0.0.1:14280/" + catalog;
		process.env.CRM_OPERATIONAL_LOG_POLICY_DATABASE_URL = "mysql://" + policyUser + ":" + password + "@127.0.0.1:14280/" + policy;
		const { operationalLogSettings } = require("../dist/admin/operational-log-settings");
		const { withAdminActor } = require("../dist/admin/settings-utils");
		const { closeOperationalLogPolicyClient, withOperationalLogPolicy } = require("../dist/services/operational-log-policy.service");
		const { closeTenantDatabase } = require("../dist/services/tenant-database.service");
		const { prisma } = require("../dist/services/prisma.service");
		const setup = await mysql.createConnection({ ...socket, user: "root", multipleStatements: true });
		const parameter = "CRM_OPERATIONAL_LOG_ALLOWED_USER_IDS";
		const admin = { instance: "infotec", userId: 2, role: "ADMIN", name: "Teste" };
		const command = { tenant: "fixture", source: "operational-log", environment: "homolog", target: { scope: "INSTANCE" } };
		const get = () => withAdminActor(admin, () => operationalLogSettings({ ...command, action: "getSettings" }));
		const saveCommand = (before, value) => ({
			...command, action: "saveSettings", operationId: randomUUID(), revision: before.revision,
			changes: [value === undefined ? { key: parameter, action: "reset" } : { key: parameter, action: "set", value }],
		});
		const submit = mutation => withAdminActor(admin, () => operationalLogSettings(mutation));
		const grant = (actor, tenant = "fixture", write = false, use = (_policy, access) => access) =>
			withOperationalLogPolicy(tenant, actor, write, async (stored, access) => use(stored, access));
		let reader;
		let release = () => {};
		const ownedSchemas = [];
		try {
			for (const schema of [catalog, crm, policy]) {
				await setup.query("CREATE DATABASE `" + schema + "`");
				ownedSchemas.push(schema);
			}
			await setup.query("USE `" + policy + "`");
			await setup.query(policyMigration);
			await setup.query("CREATE USER ?@'%' IDENTIFIED BY ?", [crmUser, password]);
			await setup.query("GRANT ALL ON `homolog-%`.* TO ?@'%'", [crmUser]);
			await setup.query("CREATE USER ?@'%' IDENTIFIED BY ?", [policyUser, password]);
			await setup.query("GRANT SELECT, INSERT, UPDATE ON `" + policy + "`.operational_log_access_policy TO ?@'%'", [policyUser]);
			await setup.query("GRANT SELECT, INSERT, UPDATE ON `" + policy + "`.admin_operation_receipts TO ?@'%'", [policyUser]);
			reader = await mysql.createConnection({ ...socket, user: crmUser, password, database: crm });
			await assert.rejects(reader.query("SELECT allowed_operators FROM `" + policy + "`.operational_log_access_policy"),
				{ code: "ER_TABLEACCESS_DENIED_ERROR" });
			await assert.rejects(reader.query("UPDATE `" + policy + "`.operational_log_access_policy SET allowed_operators=JSON_ARRAY()"),
				{ code: "ER_TABLEACCESS_DENIED_ERROR" });
			await setup.query("USE `" + catalog + "`");
			await setup.query("CREATE TABLE clients_servers (instance_name VARCHAR(100) PRIMARY KEY, host VARCHAR(255), port INT, username VARCHAR(255), password VARCHAR(255), `database` VARCHAR(64)) ENGINE=InnoDB");
			await setup.query("INSERT INTO clients_servers VALUES ('fixture',?,?,?,?,?),('other',?,?,?,?,?)",
				[socket.host, socket.port, crmUser, password, crm, socket.host, socket.port, crmUser, password, crm]);
			await setup.query("USE `" + crm + "`");
			await setup.query("CREATE TABLE operadores (CODIGO INT PRIMARY KEY, LOGIN VARCHAR(255), NOME VARCHAR(255), ATIVO VARCHAR(3), NIVEL VARCHAR(12)) ENGINE=InnoDB");
			await setup.query("CREATE TABLE " + archiveTable + " (operation_id CHAR(36) PRIMARY KEY) ENGINE=InnoDB");
			await setup.query("INSERT INTO operadores VALUES (7,'admin','Admin 7','SIM','ADMIN'),(9,'second','Admin 9','SIM','ADMIN'),(13,'former','Admin 13','NAO','ADMIN'),(20,'staff','Staff','SIM','ATIVO')");
			const empty = await get();
			assert.equal(empty.catalog[0].type, "multi-select");
			assert.deepEqual(empty.catalog[0].options.map(option => option.value), [7, 9]);
			assert.deepEqual(empty.values[parameter], []);
			assert.equal(await grant(7), null);
			for (const values of [[13], [20], [99], [7, 7], ["7"]])
				await assert.rejects(submit(saveCommand(empty, values)), { statusCode: 400 });
			const save = saveCommand(empty, [9, 7]);
			const saved = await submit(save);
			assert.deepEqual(await submit(save), saved);
			assert.deepEqual(await submit({ ...command, action: "getReceipt", operationId: save.operationId }), saved);
			assert.deepEqual(saved.changes[0].after, [7, 9]);
			assert.equal((await grant(7)).operatorLogin, "admin");
			assert.equal(await grant(7, "other"), null);
			assert.equal(await grant(20), null);

			const configured = await get();
			await assert.rejects(submit(saveCommand(empty, [9])), { statusCode: 409 });
			const proceed = new Promise(resolve => { release = resolve; });
			let onLock;
			const locked = new Promise(resolve => { onLock = resolve; });
			const operation = grant(7, "fixture", true, async (stored, access) => {
				onLock();
				await proceed;
				assert.equal(access.operatorLogin, "admin");
				assert.equal(stored.database, crm);
			});
			await Promise.race([locked, operation]);
			const revoke = submit(saveCommand(configured));
			try {
				assert.equal(await Promise.race([revoke.then(() => "updated"), new Promise(resolve => setTimeout(resolve, 75, "locked"))]), "locked");
			} finally {
				release();
				await Promise.all([operation, revoke]);
			}
			assert.equal(await grant(7), null);
			assert.equal(await grant(7, "fixture", false, stored => stored.database), crm);

			await submit(saveCommand(await get(), [7]));
			await setup.query("UPDATE operadores SET LOGIN='new-owner' WHERE CODIGO=7");
			const changedIdentity = await get();
			assert.deepEqual(changedIdentity.catalog[0].options.map(option => option.value), [9]);
			assert.deepEqual(changedIdentity.values[parameter], [7]);
			await submit(saveCommand(changedIdentity, [7, 9]));
			assert.equal((await grant(7)).operatorLogin, "admin");
			await submit(saveCommand(await get(), [9]));
			assert.deepEqual((await get()).catalog[0].options.map(option => option.value), [7, 9]);
			await setup.query("UPDATE `" + catalog + "`.clients_servers SET `database`='crm-shared-prod' WHERE instance_name='fixture'");
			const mismatched = await get();
			assert.deepEqual(mismatched.catalog[0].options, []);
			assert.deepEqual(mismatched.values[parameter], [9]);
			await assert.rejects(submit(saveCommand(mismatched, [7])), { statusCode: 400 });
			await submit(saveCommand(mismatched, []));
			assert.equal(await grant(9), null);
		} finally {
			release();
			await reader?.end();
			await Promise.all([closeOperationalLogPolicyClient(), closeTenantDatabase(), prisma.$disconnect()]);
			await setup.query("DROP USER IF EXISTS ?@'%'", [crmUser]);
			await setup.query("DROP USER IF EXISTS ?@'%'", [policyUser]);
			for (const schema of ownedSchemas.reverse()) await setup.query("DROP DATABASE `" + schema + "`");
			await setup.end();
		}
	});
}
