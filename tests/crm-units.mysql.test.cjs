const { test } = require("node:test");
const assert = require("node:assert/strict");
const mysql = require("mysql2/promise");
const { TenantDatabase } = require("../dist/tenant-database/tenant-database");
const { tenantDatabaseConfig } = require("../dist/tenant-database/config");
const { CrmUnitsService } = require("../dist/crm-units/service");
const fs = require("node:fs");
const path = require("node:path");

async function checkInactivityWarning(admin, run, names) {
	for (const name of Object.values(names)) {
		await admin.query(`USE \`${name}\``);
		await admin.query("ALTER TABLE operadores ADD NIVEL VARCHAR(10) DEFAULT 'ATIVO'");
		await admin.query("UPDATE operadores SET NIVEL='ADMIN' WHERE CODIGO IN (1,3)");
		await admin.query(
			`CREATE TABLE campanhas_clientes_inativos (
				CODIGO INT AUTO_INCREMENT PRIMARY KEY, UNIDADE INT NOT NULL, DIAS INT NOT NULL,
				UNIQUE KEY UNQ_UNIDADE (UNIDADE),
				CONSTRAINT unit_fk FOREIGN KEY (UNIDADE) REFERENCES unidades(CODIGO)
			) ENGINE=InnoDB`,
		);
	}
	await admin.query(`USE \`${names.alpha}\``);
	const read = (tenant = "alpha", actorId = 1) => run(tenant, "inactivity-warning", { id: 1, actorId });
	const save = (expectedDays, days, actorId = 1) => run("alpha", "set-inactivity-warning", {
		id: 1, actorId, expectedDays, days,
	});
	const before = await run("alpha", "detail", { id: 1 });
	assert.deepEqual(await read(), { unitId: 1, days: null, canEdit: true });
	await assert.rejects(read("alpha", 2), { code: "TENANT_ORDERING_FORBIDDEN" });
	await assert.rejects(save(null, 15, 3), { code: "TENANT_ORDERING_FORBIDDEN" });
	await assert.rejects(run("alpha", "inactivity-warning", { id: 99, actorId: 1 }),
		{ code: "TENANT_ORDERING_UNIT_UNAVAILABLE" });

	// Concurrent creates must serialize even when neither request has seen a row.
	const results = await Promise.allSettled([save(null, 15), save(null, 21)]);
	assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
	assert.equal(results.find(r => r.status === "rejected").reason.code, "TENANT_ORDERING_CHANGED");
	const first = (await read()).days;
	assert([15, 21].includes(first));
	assert.equal((await read("beta")).days, null);
	assert.deepEqual(await save(first, 15), { unitId: 1, days: 15, canEdit: true });
	const [rows] = await admin.query(
		`SELECT c.DIAS, u.INATIVOS_RECENTES FROM unidades u
		 INNER JOIN campanhas_clientes_inativos c ON c.UNIDADE=u.CODIGO WHERE u.CODIGO=1`,
	);
	assert.deepEqual(rows, [{ DIAS: 15, INATIVOS_RECENTES: 90 }]);
	assert.deepEqual(await run("alpha", "detail", { id: 1 }), before);
	await admin.query("UPDATE campanhas_clientes_inativos SET DIAS=-1 WHERE UNIDADE=1");
	await assert.rejects(save(15, 20), { code: "TENANT_ORDERING_CHANGED" });
	assert.equal((await read()).days, -1);
	assert.equal((await save(-1, 20)).days, 20);

	await admin.query(`CREATE TRIGGER unreviewed BEFORE UPDATE ON campanhas_clientes_inativos
		FOR EACH ROW SET NEW.DIAS=99`);
	assert.deepEqual(await read(), { unitId: 1, days: 20, canEdit: false });
	await assert.rejects(save(20, 30), { code: "TENANT_ORDERING_SCHEMA_UNAVAILABLE" });
	await admin.query("DROP TRIGGER unreviewed");
	await admin.query("ALTER TABLE campanhas_clientes_inativos DROP FOREIGN KEY unit_fk");
	await admin.query("ALTER TABLE campanhas_clientes_inativos DROP INDEX UNQ_UNIDADE");
	assert.equal((await read()).canEdit, false);
	await admin.query("INSERT INTO campanhas_clientes_inativos(UNIDADE,DIAS) VALUES(1,19)");
	await assert.rejects(read(), { code: "TENANT_ORDERING_SCHEMA_UNAVAILABLE" });
	await admin.query("ALTER TABLE campanhas_clientes_inativos ENGINE=MyISAM");
	await assert.rejects(save(20, 30), { code: "TENANT_TRANSACTION_REQUIRES_INNODB" });
	await admin.query("DROP TABLE campanhas_clientes_inativos");
	await assert.rejects(read(), { code: "TENANT_TRANSACTION_ABORTED" });
	assert.deepEqual(await run("alpha", "detail", { id: 1 }), before);
}

// Opt-in only: local disposable schemas, never a tenant registry or environment credentials.
for (const port of require("./isolated-mysql-ports.cjs")(
	"CRM_UNITS_MYSQL_PORTS",
	[13328, 13329],
)) {
	test(
		`CRM units on isolated MySQL ${port}`,
		{ skip: process.env.RUN_CRM_UNITS_MYSQL !== "true" },
		async () => {
			const admin = await mysql.createConnection({
				host: "127.0.0.1",
				port,
				user: "root",
			});
			const prefix = `crm_units_${process.pid}_${Date.now()}`;
			const names = { alpha: prefix + "_a", beta: prefix + "_b" },
				created = [];
			const database = new TenantDatabase(
				async (tenant) =>
					names[tenant]
						? {
								tenant,
								host: "127.0.0.1",
								port,
								user: "root",
								password: "",
								database: names[tenant],
							}
						: null,
				{ ...tenantDatabaseConfig({}), transactionMs: 10000 },
			);
			const service = new CrmUnitsService(database);
			const run = (tenant, command, body = {}) =>
				service.execute(tenant, { action: "units", command, ...body });
			const fields = {
				CODIGO: 2,
				DESCRICAO: "São José",
				INATIVOS_RECENTES: 30,
				INATIVOS_ANTIGOS: 90,
			};
			const campaign = {
				CODIGO: 11,
				NOME: "São José - PROSPE",
				TIPO: "PROSPE",
				MAX_RESPOSTA: 300,
				PAUSADA: "SIM",
			};
			try {
				for (const name of Object.values(names)) {
					assert.match(name, /^crm_units_\d+_\d+_[ab]$/);
					await admin.query(
						`CREATE DATABASE \`${name}\` CHARACTER SET latin1 COLLATE latin1_swedish_ci`,
					);
					created.push(name);
					await admin.query(`USE \`${name}\``);
					await admin.query(
						"CREATE TABLE parametros(CODIGO INT PRIMARY KEY) ENGINE=InnoDB",
					);
					await admin.query("INSERT INTO parametros VALUES(1)");
					await admin.query(
						"CREATE TABLE unidades(CODIGO INT PRIMARY KEY,DESCRICAO VARCHAR(50),INATIVOS_RECENTES INT DEFAULT 180,INATIVOS_ANTIGOS INT DEFAULT 365) ENGINE=InnoDB",
					);
					await admin.query(
						"INSERT INTO unidades VALUES(1,'Legada',90,180)",
					);
					await admin.query(
						"CREATE TABLE campanhas(CODIGO INT PRIMARY KEY,NOME VARCHAR(150) UNIQUE,DATA_INI DATETIME NULL,MAX_RESPOSTA INT,DESCRICAO TEXT,PRIORIDADE INT,SQL_CAMPANHA TEXT,GERADO_LISTA ENUM('SIM','NAO'),PAUSADA ENUM('SIM','NAO'),PAUSAR_AG_PUBLICA ENUM('SIM','NAO'),TIPO ENUM('ATIVOS','INAT_R','INAT_A','PROSPE'),UNIDADE INT,OPERADOR INT) ENGINE=InnoDB",
					);
					await admin.query(
						fs.readFileSync(
							path.join(
								__dirname,
								"../migrations/20261103-crm-campaign-policies.sql",
							),
							"utf8",
						),
					);
					await admin.query(
						"CREATE TABLE operadores(CODIGO INT PRIMARY KEY,ATIVO ENUM('SIM','NAO')) ENGINE=InnoDB",
					);
					await admin.query(
						"INSERT INTO operadores VALUES(1,'SIM'),(2,'SIM'),(3,'NAO')",
					);
					await admin.query(
						"CREATE TABLE campanhasxoperadores(CODIGO INT PRIMARY KEY DEFAULT 0,CAMPANHA INT,OPERADOR INT) ENGINE=InnoDB",
					);
				}
				await checkInactivityWarning(admin, run, names);
				await run("alpha", "create", { fields, campaigns: [campaign] });
				const detail = await run("alpha", "detail", { id: 2 });
				assert.equal(detail.campaigns.length, 1);
				assert.equal(detail.campaigns[0].PAUSADA, "SIM");
				assert.equal((await run("beta", "list")).data.length, 1);
				const { CODIGO, ...expected } = detail.campaigns[0];
				await assert.rejects(
					run("alpha", "campaign-patch", {
						id: CODIGO,
						changes: { PAUSADA: "NAO" },
						expected,
					}),
					{ code: "TENANT_ORDERING_COMPOSITION_PENDING" },
				);
				await assert.rejects(
					run("alpha", "campaign-patch", {
						id: CODIGO,
						changes: { NOME: "Público com nome próprio" },
						expected,
					}),
					{ code: "TENANT_ORDERING_LEGACY_NAME_DEPENDENCY" },
				);
				await run("alpha", "campaign-patch", {
					id: CODIGO,
					changes: { MAX_RESPOSTA: 60 },
					expected,
				});
				await assert.rejects(
					run("alpha", "campaign-patch", {
						id: CODIGO,
						changes: { NOME: "Snapshot antigo" },
						expected,
					}),
					{ code: "TENANT_ORDERING_CHANGED" },
				);
				const { CODIGO: campaignId, ...pauseSnapshot } =
					(await run("alpha", "campaign-context", { id: CODIGO })).campaign;
				for (const [before, after] of [[null, "SIM"], ["SIM", "NAO"]]) {
					const updated = await run("alpha", "campaign-patch", {
						id: campaignId,
						changes: { PAUSAR_AG_PUBLICA: after },
						expected: { ...pauseSnapshot, PAUSAR_AG_PUBLICA: before },
					});
					assert.equal(updated.PAUSAR_AG_PUBLICA, after);
					assert.equal(updated.PAUSADA, "SIM");
				}
				const concurrent = await Promise.allSettled(
					[12, 13].map((id) =>
						run("alpha", "campaign-create", {
							fields: {
								...campaign,
								CODIGO: id,
								NOME: "São José - ATIVOS",
								TIPO: "ATIVOS",
								UNIDADE: 2,
							},
						}),
					),
				);
				assert.equal(
					concurrent.filter((r) => r.status === "fulfilled").length,
					1,
				);
				assert.equal(
					(await run("alpha", "detail", { id: 2 })).campaigns.length,
					2,
				);
				// Invalid legacy names never enter a transaction's INSERT phase.
				await assert.rejects(
					run("alpha", "create", {
						fields: { ...fields, CODIGO: 3, DESCRICAO: "Rollback" },
						campaigns: [
							{
								...campaign,
								CODIGO: 20,
								NOME: "Duplicado",
								TIPO: "ATIVOS",
							},
							{
								...campaign,
								CODIGO: 21,
								NOME: "Duplicado",
								TIPO: "PROSPE",
							},
						],
					}),
				);
				assert.equal(
					(await run("alpha", "list")).data.some(
						(u) => u.CODIGO === 3,
					),
					false,
				);
				await admin.query(`USE \`${names.alpha}\``);
				const [rows] = await admin.query(
					"SELECT CODIGO FROM campanhas WHERE CODIGO IN (20,21)",
				);
				assert.equal(rows.length, 0);
				await assert.rejects(
					run("alpha", "patch", {
						id: 2,
						changes: { DESCRICAO: "Unidade renomeada" },
						expected: fields,
					}),
					{ code: "TENANT_ORDERING_LEGACY_NAME_DEPENDENCY" },
				);
				const beforePeriods = await run("alpha", "detail", { id: 2 });
				assert.equal(beforePeriods.campaigns.length, 2);
				const changes = { INATIVOS_RECENTES: 45, INATIVOS_ANTIGOS: 120 };
				assert.deepEqual(
					await run("alpha", "patch", {
						id: 2,
						changes,
						expected: fields,
					}),
					{ ...fields, ...changes },
				);
				const afterPeriods = await run("alpha", "detail", { id: 2 });
				assert.equal(afterPeriods.data.INATIVOS_RECENTES, 45);
				assert.equal(afterPeriods.data.INATIVOS_ANTIGOS, 120);
				assert.deepEqual(afterPeriods.campaigns, beforePeriods.campaigns);
				const shortUnits = await Promise.all(
					["Manual A", "Manual B"].map((DESCRICAO) =>
						run("alpha", "create", {
							fields: { DESCRICAO },
						}),
					),
				);
				assert.equal(new Set(shortUnits.map((u) => u.CODIGO)).size, 2);
				const createdUnit = await run("alpha", "detail", {
					id: shortUnits[0].CODIGO,
				});
				assert.equal(createdUnit.data.INATIVOS_RECENTES, 180);
				assert.equal(createdUnit.data.INATIVOS_ANTIGOS, 365);
				const extra = await Promise.all(
					Array.from({ length: 6 }, (_, i) =>
						run("alpha", "campaign-create", {
							operationMode: "audience-manual",
							organizationalUnitId: shortUnits[0].CODIGO,
							fields: {
								NOME: `Público livre ${i}`,
								MAX_RESPOSTA: 0,
							},
						}),
					),
				);
				assert.equal(new Set(extra.map((c) => c.CODIGO)).size, 6);
				const manual = await run("alpha", "detail", {
					id: shortUnits[0].CODIGO,
				});
				assert.equal(manual.data.manualCampaignCount, 6);
				assert.equal(manual.campaigns.length, 6);
				assert(
					manual.campaigns.every(
						(c) => c.UNIDADE === null && c.TIPO === null,
					),
				);
				const context = await run("alpha", "campaign-context", {
					id: extra[0].CODIGO,
				});
				assert.equal(context.capabilities.resume.allowed, true);
				const { CODIGO: manualId, ...manualExpected } =
					context.campaign;
				await run("alpha", "campaign-patch", {
					id: manualId,
					changes: { PAUSADA: "NAO" },
					expected: manualExpected,
				});
				assert.equal(
					(await run("alpha", "campaign-context", { id: manualId }))
						.campaign.PAUSADA,
					"NAO",
				);
				assert.equal((await run("beta", "list")).data.length, 1);
				const members = await Promise.all(
					[1, 2].map((OPERADOR) =>
						run("alpha", "member-create", {
							id: manualId,
							fields: { OPERADOR },
						}),
					),
				);
				assert.equal(new Set(members.map((m) => m.CODIGO)).size, 2);
				await assert.rejects(
					run("alpha", "member-create", {
						id: manualId,
						fields: { OPERADOR: 1 },
					}),
					{ code: "TENANT_DUPLICATE_KEY" },
				);
				await assert.rejects(
					run("alpha", "member-create", {
						id: manualId,
						fields: { OPERADOR: 3 },
					}),
					{ code: "TENANT_ORDERING_UNIT_UNAVAILABLE" },
				);
			} finally {
				await database.close();
				for (const name of created)
					await admin.query(`DROP DATABASE \`${name}\``);
				await admin.end();
			}
		},
	);
}
