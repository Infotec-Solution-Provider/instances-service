const { test } = require("node:test");
const assert = require("node:assert/strict");
const mysql = require("mysql2/promise");
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const {
	createManualAttendance,
	parseManualAttendance,
	readManualAttendance,
} = require("../dist/tenant-database/manual-attendance");

for (const port of (process.env.MANUAL_ATTENDANCE_TEST_PORTS || "")
	.split(",")
	.filter(Boolean)
	.map(Number)) {
	test(`manual attendance on isolated MySQL ${port}`, async () => {
		assert.ok([13555, 13480].includes(port));
		const database = `manual_attendance_test_${process.pid}_${port}`;
		const connection = await mysql.createConnection({
			host: "127.0.0.1",
			port,
			user: "root",
			password: "",
		});
		await connection.query(
			`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4`,
		);
		try {
			await connection.query(`USE \`${database}\``);
			const ddl = [
				"CREATE TABLE operadores(CODIGO INT PRIMARY KEY,LOGIN VARCHAR(35),NOME VARCHAR(35),ATIVO VARCHAR(3),NIVEL VARCHAR(10)) ENGINE=InnoDB",
				"CREATE TABLE clientes(CODIGO INT PRIMARY KEY,OPERADOR INT) ENGINE=InnoDB",
				"CREATE TABLE campanhas(CODIGO INT PRIMARY KEY,NOME VARCHAR(30)) ENGINE=InnoDB",
				"CREATE TABLE resultados(CODIGO INT PRIMARY KEY,NOME VARCHAR(30),TIPO VARCHAR(8),UTILIZAR_AGENDA VARCHAR(3)) ENGINE=InnoDB",
				"CREATE TABLE campanhas_clientes(CODIGO INT AUTO_INCREMENT PRIMARY KEY,CLIENTE INT,CAMPANHA INT,CONCLUIDO VARCHAR(3),OPERADOR INT,OPERADOR_LIGACAO INT,FONE1 VARCHAR(12),TELEFONE_LIGADO VARCHAR(12),AGENDA INT,RESULTADO INT,DT_RESULTADO DATE,DT_AGENDAMENTO DATETIME,DATA_HORA_LIG DATETIME,DATA_HORA_FIM DATETIME) ENGINE=InnoDB",
				"CREATE TABLE historico_cli(CODIGO INT AUTO_INCREMENT PRIMARY KEY,CAMPANHA VARCHAR(30),ATIVO_RECEP VARCHAR(8),OPERADOR VARCHAR(35),DATAHORA_INICIO DATETIME,DATAHORA_FIM DATETIME,RESULTADO INT,TELEFONE VARCHAR(15),OBSERVACAO TEXT,CLIENTE INT,CC_CODIGO INT) ENGINE=InnoDB",
			];
			for (const sql of ddl) await connection.query(sql);
			const migration = fs.readFileSync(
				path.join(
					__dirname,
					"../docs/sql/20261119-g26-manual-attendance.sql",
				),
				"utf8",
			);
			for (const sql of migration
				.replace(/^--.*$/gm, "")
				.split(";")
				.filter((value) => value.trim()))
				await connection.query(sql);
			for (const sql of [
				"INSERT INTO operadores VALUES(7,'admin','Admin','SIM','ADMIN')",
				"INSERT INTO clientes VALUES(3,7)",
				"INSERT INTO campanhas VALUES(2,'Campanha')",
				"INSERT INTO resultados VALUES(9,'Contato','ATIVO','SIM')",
				"INSERT INTO crm_manual_attendance_results VALUES(9)",
				"INSERT INTO campanhas_clientes(CODIGO,CLIENTE,CONCLUIDO) VALUES(41,3,'NAO')",
				"SET @inpulse_crm_transfer_at='2026-11-20 10:00:00'",
			])
				await connection.query(sql);
			const tx = {
				tenant: "fixture",
				execute: async (sql, params = []) =>
					(await connection.query(sql, params))[0],
			};
			const command = parseManualAttendance({
				operation: "crm.attendance.manual",
				operationId: randomUUID(),
				actorId: 7,
				customerId: 3,
				campaignId: 2,
				resultId: 9,
				phone: "51999999999",
				observation: "Contato",
			});
			const run = async (input) => {
				await connection.beginTransaction();
				try {
					const receipt = await createManualAttendance(tx, input);
					await connection.commit();
					return receipt;
				} catch (error) {
					await connection.rollback();
					throw error;
				}
			};
			const receipt = await run(command);
			assert.deepEqual(await run(command), receipt);
			const read = {
				operation: "crm.attendance.manual.read",
				action: "receipt",
				operationId: command.operationId,
				actorId: 7,
				customerId: 3,
			};
			assert.deepEqual(await readManualAttendance(tx, read), {
				status: "applied",
				receipt,
			});
			const options = await readManualAttendance(tx, {
				operation: read.operation,
				action: "options",
				actorId: 7,
				customerId: 3,
			});
			assert.deepEqual(options.results, [{ id: 9, name: "Contato" }]);
			await assert.rejects(
				run({ ...command, observation: "Alterada" }),
				/CONFLICT/,
			);
			const [rows] = await connection.query(
				"SELECT CODIGO,CONCLUIDO FROM campanhas_clientes ORDER BY CODIGO",
			);
			assert.equal(rows.length, 2);
			assert.equal(rows[0].CONCLUIDO, "NAO");
			assert.equal(rows[1].CONCLUIDO, "SIM");
			const [history] = await connection.query(
				"SELECT CC_CODIGO,OBSERVACAO FROM historico_cli",
			);
			assert.equal(history.length, 1);
			assert.equal(history[0].CC_CODIGO, receipt.scheduleId);
			assert.equal(history[0].OBSERVACAO, "Contato");
			await assert.rejects(
				run({ ...command, operationId: randomUUID(), resultId: 10 }),
				/CONFLICT/,
			);
			const failing = {
				...tx,
				execute: async (sql, params) => {
					if (sql.startsWith("INSERT INTO historico_cli"))
						throw new Error("simulated history failure");
					return tx.execute(sql, params);
				},
			};
			await connection.beginTransaction();
			await assert.rejects(
				createManualAttendance(failing, {
					...command,
					operationId: randomUUID(),
				}),
				/simulated history failure/,
			);
			await connection.rollback();
			const [count] = await connection.query(
				"SELECT COUNT(*) AS total FROM campanhas_clientes",
			);
			assert.equal(count[0].total, 2);
			const second = await mysql.createConnection({
				host: "127.0.0.1",
				port,
				user: "root",
				password: "",
				database,
			});
			try {
				await second.query(
					"SET @inpulse_crm_transfer_at='2026-11-20 10:00:00'",
				);
				const secondTx = {
					tenant: "fixture",
					execute: async (sql, params = []) =>
						(await second.query(sql, params))[0],
				};
				const concurrent = { ...command, operationId: randomUUID() };
				const otherRun = async () => {
					await second.beginTransaction();
					try {
						const value = await createManualAttendance(
							secondTx,
							concurrent,
						);
						await second.commit();
						return value;
					} catch (error) {
						await second.rollback();
						throw error;
					}
				};
				const [first, replay] = await Promise.all([
					run(concurrent),
					otherRun(),
				]);
				assert.deepEqual(first, replay);
				const [counts] = await connection.query(
					"SELECT COUNT(*) AS total FROM historico_cli",
				);
				assert.equal(counts[0].total, 2);
			} finally {
				await second.end();
			}
		} finally {
			await connection.query(`DROP DATABASE \`${database}\``);
			await connection.end();
		}
	});
}
