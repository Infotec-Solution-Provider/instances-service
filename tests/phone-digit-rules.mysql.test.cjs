const test = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const mysql = require("mysql2/promise");
const { CatalogOrderingService } = require("../dist/catalog-ordering/service");
const { TenantDatabase } = require("../dist/tenant-database/tenant-database");
const { tenantDatabaseConfig } = require("../dist/tenant-database/config");
const isolatedMysqlPorts = require("./isolated-mysql-ports.cjs");

function command(mode, expectedRevision, ddd = "51", actorId = 7) {
	return { action: "phone-digit-rule-set", ddd, mode, expectedRevision, actorId };
}

test("G05 rejects malformed signed input before opening a tenant transaction", async () => {
	const service = new CatalogOrderingService({ transaction: assert.fail });
	const valid = command("apply-nine", 0);
	for (const changes of [
		{ ddd: "051" }, { ddd: 51 }, { mode: "9" }, { expectedRevision: "0" },
		{ expectedRevision: -1 }, { actorId: 0 }, { actorId: 2_147_483_648 },
		{ tenant: "alternate" },
	]) {
		await assert.rejects(service.execute("alpha", { ...valid, ...changes }), {
			code: "TENANT_ORDERING_INVALID",
		});
	}
});

const enabled = process.env.RUN_PHONE_DIGIT_RULES_MYSQL === "true";
for (const port of isolatedMysqlPorts("PHONE_DIGIT_RULES_MYSQL_PORTS", [13491, 13492])) {
	test(`G05 persists one audited revision per committed change on local MySQL port ${port}`, { skip: !enabled }, async () => {
		const connector = { host: "127.0.0.1", port, user: "root", password: "" };
		const admin = await mysql.createConnection(connector);
		const name = `phone_digit_rules_${process.pid}_${Date.now()}`;
		const database = new TenantDatabase(
			async (tenant) => tenant === "alpha" ? { tenant, ...connector, database: name } : null,
			{ ...tenantDatabaseConfig({}), transactionMs: 10000, activePerTenant: 2 },
		);
		const service = new CatalogOrderingService(database);
		const set = (mode, expectedRevision, ddd, actorId) =>
			service.execute("alpha", command(mode, expectedRevision, ddd, actorId));
		const read = async (sql) => (await admin.query(sql))[0];
		let created = false;
		try {
			await admin.query(`CREATE DATABASE \`${name}\``);
			created = true;
			await admin.query(`USE \`${name}\``);
			await assert.rejects(set("apply-nine", 0), { code: "TENANT_TRANSACTION_ABORTED" });
			const migration = readFileSync(join(__dirname, "../docs/migrations/20261207-phone-digit-rules.sql"), "utf8");
			for (const statement of migration.replace(/^--.*$/gm, "").split(";").map((sql) => sql.trim()).filter(Boolean)) {
				await admin.query(statement);
			}
			assert.deepEqual(await set("legacy", 0), { ddd: "51", mode: "legacy", revision: 0 });
			assert.deepEqual(await read("SELECT ddd FROM crm_phone_digit_rules"), []);
			const race = await Promise.allSettled([set("apply-nine", 0), set("disabled", 0)]);
			const successful = race.filter((result) => result.status === "fulfilled");
			assert.equal(successful.length, 1);
			assert.equal(race.find((result) => result.status === "rejected").reason.code, "TENANT_ORDERING_CHANGED");
			const firstRule = successful[0].value;
			assert.equal(firstRule.revision, 1);
			await assert.rejects(set(firstRule.mode, 0), { code: "TENANT_ORDERING_CHANGED" });
			assert.deepEqual(await set(firstRule.mode, 1), firstRule);
			assert.deepEqual(await set("legacy", 1, "51", 8), { ddd: "51", mode: "legacy", revision: 2 });
			await assert.rejects(set("apply-nine", 0), { code: "TENANT_ORDERING_CHANGED" });
			const audits = await read("SELECT revision,before_mode,after_mode,actor_id,changed_at FROM crm_phone_digit_rule_audit WHERE ddd='51' ORDER BY revision");
			assert.deepEqual(audits.map(({ changed_at, ...audit }) => audit), [
				{ revision: 1, before_mode: "legacy", after_mode: firstRule.mode, actor_id: 7 },
				{ revision: 2, before_mode: firstRule.mode, after_mode: "legacy", actor_id: 8 },
			]);
			assert.ok(audits.every(({ changed_at }) => changed_at instanceof Date));
			const editRace = await Promise.allSettled([set("apply-nine", 2), set("disabled", 2)]);
			assert.equal(editRace.filter((result) => result.status === "fulfilled").length, 1);
			assert.equal(editRace.find((result) => result.status === "rejected").reason.code, "TENANT_ORDERING_CHANGED");
			assert.deepEqual(await read("SELECT revision FROM crm_phone_digit_rule_audit WHERE ddd='51' ORDER BY revision"), [
				{ revision: 1 }, { revision: 2 }, { revision: 3 },
			]);

			await admin.query("INSERT INTO crm_phone_digit_rule_audit VALUES ('54',1,'legacy','disabled',99,UTC_TIMESTAMP())");
			await assert.rejects(set("disabled", 0, "54"), { code: "TENANT_DUPLICATE_KEY" });
			assert.deepEqual(await read("SELECT ddd FROM crm_phone_digit_rules WHERE ddd='54'"), []);
		} finally {
			await database.close();
			if (created) await admin.query(`DROP DATABASE \`${name}\``);
			await admin.end();
		}
	});
}
