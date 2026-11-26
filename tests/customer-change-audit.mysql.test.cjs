const test = require("node:test");
const assert = require("node:assert/strict");
const { createHmac, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const { setTimeout: delay } = require("node:timers/promises");
const express = require("express");
const mysql = require("mysql2/promise");
const isolatedMysqlPorts = require("./isolated-mysql-ports.cjs");
const { TenantDatabase } = require("../dist/tenant-database/tenant-database");
const { tenantDatabaseConfig } = require("../dist/tenant-database/config");
const { createTenantTransactionsRouter } = require("../dist/controllers/tenant-transactions.controller");

const enabled = process.env.RUN_CUSTOMER_AUDIT_MYSQL === "true";
const insert = (name) => ({
	operation: "crm.customer.write", customerId: 0, auditActorId: 7, syncPhones: true,
	tables: ["clientes", "parametros", "fones_campanha_cli", "motivo_desativacao_cliente", "operadores"],
	statements: [
		{
			sql: "INSERT INTO `clientes` (`RAZAO`, `AREA1`, `FONE1`, `ATIVO`, `DATACAD`) SELECT ?, ?, ?, ?, CURRENT_TIMESTAMP FROM DUAL",
			params: [name, 11, "33333333", "NAO"], expectAffectedRows: 1,
		},
		{
			sql: "INSERT INTO motivo_desativacao_cliente (OPERADOR,CLIENTE,DATAHORA,MOTIVO) SELECT ?,LAST_INSERT_ID(),CURRENT_TIMESTAMP,? FROM DUAL WHERE NOT EXISTS (SELECT 1 FROM motivo_desativacao_cliente WHERE CLIENTE=LAST_INSERT_ID()) AND EXISTS (SELECT 1 FROM operadores WHERE CODIGO=?)",
			params: [7, "Fixture", 7], expectAffectedRows: 1,
		},
	],
});

const patch = (id, fields) => ({
	operation: "crm.customer.write", customerId: id, auditActorId: 7,
	tables: ["clientes", "parametros"],
	statements: [{
		sql: `UPDATE \`clientes\` SET ${Object.keys(fields).map(key => `\`${key}\` = ?`).join(", ")} WHERE CODIGO = ?`,
		params: [...Object.values(fields), id], expectAffectedRows: 1,
	}],
});

test("CRM customer changes write atomic before and after records on isolated MySQL", { skip: !enabled, timeout: 45_000 }, async (t) => {
	const ports = isolatedMysqlPorts("CUSTOMER_AUDIT_MYSQL_PORT", []);
	assert.equal(ports.length, 1);
	const options = {
		host: "127.0.0.1", port: ports[0], user: "root",
		password: process.env.CUSTOMER_AUDIT_MYSQL_PASSWORD ?? "", dateStrings: true,
	};
	const prefix = `customer_audit_fixture_${randomUUID().replaceAll("-", "")}`;
	const names = { alpha: `${prefix}_a`, legacy: `${prefix}_b`, partial: `${prefix}_c` };
	const admin = await mysql.createConnection(options);
	const created = [];
	const tenantDb = new TenantDatabase(async (tenant) => names[tenant] ? { ...options, tenant, database: names[tenant] } : null, {
		...tenantDatabaseConfig({}), transactionMs: 10_000,
	});
	const key = "local-kept-only-customer-change-signing-0123456789";
	const app = express();
	app.use(express.json());
	app.use(createTenantTransactionsRouter(() => tenantDb, () => key));
	const server = app.listen(0, "127.0.0.1");
	t.after(async () => {
		await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
		await tenantDb.close();
		for (const name of created) await admin.query(`DROP DATABASE \`${name}\``);
		await admin.end();
	});
	await once(server, "listening");
	const send = async (body, tenant = "alpha") => {
		const path = `/api/instances/${tenant}/transactions`, timestamp = String(Date.now()), nonce = randomUUID(), encoded = JSON.stringify(body);
		const signature = createHmac("sha256", key).update(`${timestamp}\n${nonce}\n${path}\n${encoded}`).digest("hex");
		const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
			method: "POST", headers: {
				"content-type": "application/json", "x-tenant-timestamp": timestamp,
				"x-tenant-nonce": nonce, "x-tenant-signature": signature,
			}, body: encoded,
		});
		return { status: response.status, body: await response.json() };
	};
	const sql = async (statement, params = [], tenant = "alpha") => (await admin.query(statement.replaceAll("$SCHEMA", `\`${names[tenant]}\``), params))[0];
	const table = (tenant, name, ddl) => sql(`CREATE TABLE $SCHEMA.\`${name}\` ${ddl}`, [], tenant);
	const logTable = (tenant, engine = "InnoDB") => table(tenant, "_log", `(CODIGO INT NOT NULL AUTO_INCREMENT PRIMARY KEY,TABELA CHAR(20) NOT NULL,OPERACAO VARCHAR(30) NOT NULL,DATA_HORA DATETIME NOT NULL,OPERADOR INT,CODIGO_PK INT) ENGINE=${engine} AUTO_INCREMENT=500`);
	for (const [tenant, name] of Object.entries(names)) {
		await admin.query(`CREATE DATABASE \`${name}\` CHARACTER SET latin1`);
		created.push(name);
		await table(tenant, "clientes", "(CODIGO INT NOT NULL AUTO_INCREMENT PRIMARY KEY,RAZAO VARCHAR(100),FANTASIA VARCHAR(100) DEFAULT 'Fantasia padrao',EMAIL VARCHAR(100),OBS_ADMIN MEDIUMTEXT,AREA1 INT,FONE1 VARCHAR(15),ATIVO CHAR(3),DATACAD DATETIME) ENGINE=InnoDB");
		await table(tenant, "parametros", "(CODIGO INT PRIMARY KEY) ENGINE=InnoDB");
		await sql("INSERT INTO $SCHEMA.parametros VALUES (1)", [], tenant);
		await table(tenant, "operadores", "(CODIGO INT PRIMARY KEY) ENGINE=InnoDB");
		await sql("INSERT INTO $SCHEMA.operadores VALUES (7)", [], tenant);
		await table(tenant, "motivo_desativacao_cliente", "(CODIGO INT AUTO_INCREMENT PRIMARY KEY,OPERADOR INT,CLIENTE INT,DATAHORA DATETIME,MOTIVO VARCHAR(100)) ENGINE=InnoDB AUTO_INCREMENT=600");
		await table(tenant, "fones_campanha_cli", "(CODIGO INT AUTO_INCREMENT PRIMARY KEY,CLIENTE INT,FONE VARCHAR(12),UNIQUE KEY cliente_fone(CLIENTE,FONE)) ENGINE=InnoDB AUTO_INCREMENT=700");
	}
	await logTable("alpha");
	await table("alpha", "_logdetalhe", "(CODIGO INT AUTO_INCREMENT PRIMARY KEY,CODIGOLOG INT NOT NULL,CAMPO VARCHAR(30) NOT NULL,OLD_VALOR TEXT,NEW_VALOR TEXT,KEY (CODIGOLOG)) ENGINE=InnoDB");
	await logTable("partial");
	const eventCount = async () => (await sql("SELECT COUNT(*) AS n FROM $SCHEMA._log"))[0].n;
	let id;

	await t.test("creates the customer and its log after capturing phone and inactivation identities", async () => {
		const response = await send(insert("José"));
		assert.equal(response.status, 200, JSON.stringify(response.body));
		id = response.body.data[0].insertId;
		assert.equal(id, 1);
		assert.equal((await sql("SELECT CLIENTE FROM $SCHEMA.fones_campanha_cli"))[0].CLIENTE, id);
		assert.equal((await sql("SELECT CLIENTE FROM $SCHEMA.motivo_desativacao_cliente"))[0].CLIENTE, id);
		const [event] = await sql("SELECT *, ABS(TIMESTAMPDIFF(SECOND,DATA_HORA,NOW())) AS delay_s FROM $SCHEMA._log");
		assert.deepEqual([event.CODIGO, event.TABELA, event.OPERACAO, event.OPERADOR, event.CODIGO_PK], [500, "CLIENTES", "INSERT", 7, id]);
		assert.ok(event.delay_s <= 5, `CRM clock differed by ${event.delay_s} seconds`);
		const details = await sql("SELECT CODIGOLOG,CAMPO,OLD_VALOR,NEW_VALOR FROM $SCHEMA._logdetalhe ORDER BY CODIGO");
		assert.deepEqual(details.map(row => row.CAMPO), ["RAZAO", "AREA1", "FONE1", "ATIVO", "DATACAD"]);
		assert.ok(details.every(row => row.CODIGOLOG === 500 && row.OLD_VALOR === null));
		assert.equal(details[0].NEW_VALOR, "José");
		assert.equal(details[4].NEW_VALOR, (await sql("SELECT DATACAD FROM $SCHEMA.clientes WHERE CODIGO=?", [id]))[0].DATACAD);
	});

	await t.test("logs exact persisted changes and skips a repeated no-op", async () => {
		await sql("UPDATE $SCHEMA.clientes SET OBS_ADMIN='' WHERE CODIGO=?", [id]);
		const changes = { RAZAO: "jose", EMAIL: "", OBS_ADMIN: null };
		assert.equal((await send(patch(id, changes))).status, 200);
		assert.equal((await send(patch(id, changes))).status, 200);
		assert.equal(await eventCount(), 2);
		const details = await sql("SELECT CAMPO,OLD_VALOR,NEW_VALOR FROM $SCHEMA._logdetalhe WHERE CODIGOLOG=501 ORDER BY CODIGO");
		assert.deepEqual(details.map(row => [row.CAMPO, row.OLD_VALOR, row.NEW_VALOR]), [
			["RAZAO", "José", "jose"], ["EMAIL", null, ""], ["OBS_ADMIN", "", null],
		]);
	});

	await t.test("takes the previous value from the locked row after a concurrent commit", async () => {
		const blocker = await mysql.createConnection({ ...options, database: names.alpha });
		try {
			await blocker.beginTransaction();
			await blocker.execute("UPDATE clientes SET RAZAO='Externo' WHERE CODIGO=?", [id]);
			const pending = send(patch(id, { RAZAO: "Depois" }));
			assert.equal(await Promise.race([pending.then(() => "finished"), delay(100, "waiting")]), "waiting");
			await blocker.commit();
			assert.equal((await pending).status, 200);
			const [detail] = await sql("SELECT OLD_VALOR,NEW_VALOR FROM $SCHEMA._logdetalhe WHERE CODIGOLOG=502");
			assert.deepEqual([detail.OLD_VALOR, detail.NEW_VALOR], ["Externo", "Depois"]);
		} finally { await blocker.end(); }
	});

	await t.test("rolls back the client and header when a detail insert fails", async () => {
		await sql("ALTER TABLE $SCHEMA._logdetalhe ADD COLUMN fixture_guard INT NOT NULL DEFAULT 0");
		await sql("ALTER TABLE $SCHEMA._logdetalhe ALTER COLUMN fixture_guard DROP DEFAULT");
		const response = await send(patch(id, { RAZAO: "Desfazer" }));
		await sql("ALTER TABLE $SCHEMA._logdetalhe DROP COLUMN fixture_guard");
		assert.deepEqual(response, { status: 503, body: { code: "TENANT_TRANSACTION_QUERY_FAILED", outcome: "NOT_COMMITTED" } });
		assert.equal(await eventCount(), 3);
		assert.equal((await sql("SELECT RAZAO FROM $SCHEMA.clientes WHERE CODIGO=?", [id]))[0].RAZAO, "Depois");
	});

	await t.test("rejects oversized values, partial schemas, unreviewed triggers and MyISAM", async () => {
		await sql("UPDATE $SCHEMA.clientes SET OBS_ADMIN=REPEAT('x',65536) WHERE CODIGO=?", [id]);
		assert.equal((await send(patch(id, { OBS_ADMIN: "curta" }))).body.code, "TENANT_CUSTOMER_AUDIT_WRITE_FAILED");
		assert.equal((await sql("SELECT LENGTH(OBS_ADMIN) n FROM $SCHEMA.clientes WHERE CODIGO=?", [id]))[0].n, 65536);
		assert.equal((await send(insert("Parcial"), "partial")).body.code, "TENANT_CUSTOMER_AUDIT_SCHEMA_UNSUPPORTED");
		assert.equal((await sql("SELECT COUNT(*) AS n FROM $SCHEMA.clientes", [], "partial"))[0].n, 0);
		await sql("CREATE TRIGGER $SCHEMA._logdetail_trigger BEFORE INSERT ON $SCHEMA._logdetalhe FOR EACH ROW SET NEW.CAMPO=NEW.CAMPO");
		assert.equal((await send(patch(id, { RAZAO: "Bloqueado" }))).body.code, "TENANT_TRANSACTION_UNREVIEWED_TRIGGERS");
		await sql("DROP TRIGGER $SCHEMA._logdetail_trigger");
		await sql("ALTER TABLE $SCHEMA._log ENGINE=MyISAM");
		assert.equal((await send(patch(id, { RAZAO: "Bloqueado" }))).body.code, "TENANT_TRANSACTION_REQUIRES_INNODB");
		assert.equal((await sql("SELECT RAZAO FROM $SCHEMA.clientes WHERE CODIGO=?", [id]))[0].RAZAO, "Depois");
		assert.equal(await eventCount(), 3);
	});

	await t.test("preserves old callers and tenants without either audit table", async () => {
		assert.equal((await send(insert("Legado"), "legacy")).status, 200);
		const request = patch(id, { RAZAO: "Cliente antigo" });
		delete request.auditActorId;
		assert.equal((await send(request)).status, 200);
		assert.equal(await eventCount(), 3);
		const wrongId = patch(id, { RAZAO: "Opaco" });
		wrongId.statements[0].params[1] = id + 1;
		assert.equal((await send(wrongId)).status, 400);
	});
});
