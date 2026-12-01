const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const mysql = require("mysql2/promise");
const { lockLegacyRecordingCall, linkLegacyRecordingHistory } = require("../dist/telephony-runtime/legacy-recording-link");

for (const port of process.env.G33_MYSQL_FIXTURE_PORTS?.split(",").map(Number) ?? []) {
	test(`legacy finalization associates just the committed CRM history on isolated MySQL :${port}`, async () => {
		const database = `g33_legacy_link_fixture_${process.pid}_${Date.now()}`;
		const connection = await mysql.createConnection({ host: "127.0.0.1", port, user: "root", multipleStatements: true });
		const tx = { tenant: "fixture", execute: async (sql, values) => (await connection.execute(sql, values))[0] };
		const id = randomUUID();
		const other = randomUUID();
		try {
			await connection.query(`CREATE DATABASE ${database}`);
			await connection.query(`USE ${database}`);
			await connection.query(`CREATE TABLE historico_cli(CODIGO INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
				CLIENTE INT NOT NULL,CC_CODIGO INT NOT NULL) ENGINE=InnoDB;
				CREATE TABLE telephony_calls(id CHAR(36) PRIMARY KEY,operator_id INT,schedule_id INT,customer_id INT,
					direction VARCHAR(12), history_id INT, answered_at DATETIME,ended_at DATETIME) ENGINE=InnoDB;`);
			await connection.execute(`INSERT INTO telephony_calls VALUES
				(?,7,41,88,'outgoing',NULL,UTC_TIMESTAMP(),UTC_TIMESTAMP()),
				(?,7,41,88,'incoming',NULL,UTC_TIMESTAMP(),UTC_TIMESTAMP())`, [id, other]);
			const historyFor = async (call) => (await tx.execute("SELECT history_id FROM telephony_calls WHERE id=?", [call]))[0].history_id;
			await connection.beginTransaction();
			assert.equal(await lockLegacyRecordingCall(tx, { id, actorId: 8 }, 41), false);
			assert.equal(await lockLegacyRecordingCall(tx, { id, actorId: 7 }, 42), false);
			assert.equal(await lockLegacyRecordingCall(tx, { id: other, actorId: 7 }, 41), false);
			assert.equal(await lockLegacyRecordingCall(tx, { id, actorId: 7 }, 41), true);
			const unrelated = await tx.execute("INSERT INTO historico_cli (CLIENTE,CC_CODIGO) VALUES (99,41)");
			await linkLegacyRecordingHistory(tx, { id, actorId: 7 }, 41, unrelated.insertId);
			assert.equal(await historyFor(id), null);
			const aborted = await tx.execute("INSERT INTO historico_cli (CLIENTE,CC_CODIGO) VALUES (88,41)");
			await linkLegacyRecordingHistory(tx, { id, actorId: 7 }, 41, aborted.insertId);
			assert.equal(await historyFor(id), aborted.insertId);
			await connection.rollback();
			assert.equal(await historyFor(id), null);

			await connection.beginTransaction();
			assert.equal(await lockLegacyRecordingCall(tx, { id, actorId: 7 }, 41), true);
			const committed = await tx.execute("INSERT INTO historico_cli (CLIENTE,CC_CODIGO) VALUES (88,41)");
			await linkLegacyRecordingHistory(tx, { id, actorId: 7 }, 41, committed.insertId);
			await connection.commit();
			assert.equal(await historyFor(id), committed.insertId);
			assert.equal(await lockLegacyRecordingCall(tx, { id, actorId: 7 }, 41), false);
			assert.equal(await historyFor(other), null);
		} finally {
			await connection.rollback();
			await connection.query(`DROP DATABASE IF EXISTS ${database}`);
			await connection.end();
		}
	});
}
