const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const test = require("node:test");
const mysql = require("mysql2/promise");
const { TenantDatabase } = require("../dist/tenant-database/tenant-database");
const {
	administrationActionsOperation,
	administrationActionTables,
	parseAdministrationAction,
	runAdministrationAction,
} = require("../dist/tenant-database/administration-actions");

test(
	"G23 inactivates on approval, preserves status on rejection and closes requests exactly once",
	{
		skip: process.env.RUN_TENANT_MYSQL_TESTS !== "true",
	},
	async (t) => {
		const [port] = require("./isolated-mysql-ports.cjs")(
			"TENANT_MYSQL_PORTS",
			[13318],
		);
		const server = { host: "127.0.0.1", port, user: "root", password: "" };
		const admin = await mysql.createConnection({
			...server,
			multipleStatements: true,
			timezone: "+00:00",
		});
		const database = `g23_fixture_${process.pid}_${Date.now()}`;
		const db = new TenantDatabase(async (tenant) => ({
			...server,
			tenant,
			database,
		}));
		t.after(async () => {
			await db.close();
			await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
			await admin.end();
		});
		await admin.query(`CREATE DATABASE \`${database}\` DEFAULT CHARACTER SET utf8mb4; USE \`${database}\`;
		CREATE TABLE operadores (CODIGO INT PRIMARY KEY,ATIVO CHAR(3),NIVEL VARCHAR(15),SETOR INT) ENGINE=InnoDB;
		CREATE TABLE clientes (CODIGO INT PRIMARY KEY,RAZAO VARCHAR(80),ATIVO CHAR(3),SETOR INT) ENGINE=InnoDB;
		CREATE TABLE motivo_desativacao_cliente (
			OPERADOR INT NOT NULL,CLIENTE INT NOT NULL,DATAHORA TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,MOTIVO TEXT NOT NULL
		) ENGINE=InnoDB;
		CREATE TABLE campanhas (CODIGO INT PRIMARY KEY,NOME VARCHAR(80)) ENGINE=InnoDB;
		CREATE TABLE campanhas_clientes (CODIGO INT PRIMARY KEY,CLIENTE INT,CAMPANHA INT,RESULTADO INT,CONCLUIDO CHAR(3)) ENGINE=InnoDB;
		CREATE TABLE cliente_bloqueado (
			CODIGO INT PRIMARY KEY,CODIGO_CAMPANHA_CLIENTE INT NOT NULL,BLOQUEADO ENUM('S','N') NOT NULL,
			DATA_HORA_CRIACAO TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
			FOREIGN KEY (CODIGO_CAMPANHA_CLIENTE) REFERENCES campanhas_clientes(CODIGO)
		) ENGINE=InnoDB;
		INSERT INTO operadores VALUES (7,'SIM','ADMIN',1),(8,'SIM','OPERADOR',1),(9,'SIM','ADMIN',1);
		INSERT INTO clientes VALUES (11,'Cliente A','SIM',1),(12,'Cliente B','NAO',2),(13,'Cliente C','SIM',1),(14,'Cliente D','NAO',1),(15,'Cliente E','SIM',1);
		INSERT INTO motivo_desativacao_cliente VALUES (1,15,'2024-01-15 12:30:00','Motivo anterior');
		INSERT INTO campanhas VALUES (50,'Campanha A');
		INSERT INTO campanhas_clientes VALUES (101,11,50,81,'SIM'),(102,11,50,77,'SIM'),(103,12,50,81,'SIM'),(104,13,50,81,'SIM'),(105,14,50,81,'NAO'),(106,15,50,81,'SIM');
		INSERT INTO cliente_bloqueado VALUES
			(1,101,'N','2024-01-15 12:30:00'),(2,102,'N','2024-01-15 12:30:00'),(3,103,'N','2024-01-15 12:30:00'),
			(4,104,'N','2024-01-15 12:30:00'),(5,105,'N','2024-01-15 12:30:00'),(6,101,'N','2024-01-15 12:30:00'),(7,106,'N','2024-01-15 12:30:00');
	`);
		await admin.query(
			readFileSync(
				join(__dirname, "../docs/sql/crm-administration-actions.sql"),
				"utf8",
			),
		);
		const run = (action, args, actorId = 7) => {
			const command = parseAdministrationAction({
				operation: administrationActionsOperation,
				actorId,
				kind: "block",
				action,
				...args,
			});
			return db.transaction(
				"nunes",
				administrationActionsOperation,
				administrationActionTables(command),
				(tx) => runAdministrationAction(tx, command),
			);
		};
		const preview = (requestIds, decision = "approve", actorId = 7) =>
			run("preview", { requestIds, decision }, actorId);
		const applyArgs = (review, requestIds, decision = "approve") => ({
			operationId: randomUUID(),
			version: review.version,
			requestIds,
			decision,
		});

		await admin.query(`
			ALTER TABLE operadores ADD NOME VARCHAR(80);
			ALTER TABLE clientes ADD COD_CAMPANHA INT, ADD OPERADOR INT, ADD FANTASIA VARCHAR(80), ADD CPF_CNPJ VARCHAR(20),
				ADD CIDADE VARCHAR(60), ADD ESTADO CHAR(2), ADD AREA1 INT, ADD FONE1 VARCHAR(20), ADD AREA2 INT,
				ADD FONE2 VARCHAR(20), ADD AREA3 INT, ADD FONE3 VARCHAR(20), ADD EMAIL VARCHAR(120), ADD COD_ERP VARCHAR(20),
				ADD EMAIL2 VARCHAR(120), ADD IE_RG VARCHAR(30), ADD END_RUA VARCHAR(100), ADD BAIRRO VARCHAR(60),
				ADD CEP VARCHAR(12), ADD COD_UNIDADE INT, ADD COD_MIDIA INT;
			UPDATE operadores SET NOME='Operador local' WHERE CODIGO=8;
			UPDATE clientes SET OPERADOR=8,COD_CAMPANHA=50 WHERE CODIGO=11;
		`);
		const picker = { campaignId: 50, criteria: { name: "Cliente" }, page: 1 };
		const eligible = await run("customers", picker);
		assert.equal(eligible.total, 4);
		assert.deepEqual(eligible.items.map((item) => item.id), [11, 13, 14, 15]);
		assert.equal(eligible.items[0].count, 3);
		assert.equal(eligible.items[0].ownerName, "Operador local");
		assert.equal(eligible.items[0].campaignName, "Campanha A");
		assert.equal((await run("customers", { ...picker, campaignId: 51 })).total, 0);

		// Os catálogos opcionais só existem a partir das consultas que os utilizam.
		await admin.query(`
			CREATE TABLE contatos (CODIGO INT PRIMARY KEY, CLIENTE INT, NOME VARCHAR(80), CARGO INT) ENGINE=InnoDB;
			CREATE TABLE cargos (CODIGO INT PRIMARY KEY, DESCRICAO VARCHAR(80)) ENGINE=InnoDB;
			CREATE TABLE unidades (CODIGO INT PRIMARY KEY, DESCRICAO VARCHAR(80)) ENGINE=InnoDB;
			CREATE TABLE midias (CODIGO INT PRIMARY KEY, NOME VARCHAR(80)) ENGINE=InnoDB;
			INSERT INTO cargos VALUES (1,'Compras'),(2,'Financeiro');
			INSERT INTO contatos VALUES (1,11,'Ana Luz',1),(2,11,'Ana Silva',1),(3,11,'Leo Lima',2),
				(4,12,'Ana Luz',1),(5,13,'Clara Costa',NULL);
			INSERT INTO unidades VALUES (1,'Filial Centro');
			INSERT INTO midias VALUES (2,'Jornal');
			UPDATE clientes SET IE_RG='12.345-6', END_RUA='Rua Primavera', BAIRRO='Jardim Azul',
				CEP='01.234-567', COD_UNIDADE=1, COD_MIDIA=2, COD_ERP='001', CPF_CNPJ='12345678901',
				FONE3='33334444', EMAIL2='alternativo@example.org' WHERE CODIGO=11;
			UPDATE clientes SET OPERADOR=-2, FONE2='99998888', CEP='10123456' WHERE CODIGO=13;
			UPDATE clientes SET OPERADOR=0, COD_CAMPANHA=0, EMAIL='principal@example.org' WHERE CODIGO=14;
			UPDATE clientes SET FONE1=' ', EMAIL=' ', CPF_CNPJ=' ', COD_ERP=' ' WHERE CODIGO=15;
		`);
		const filter = async (criteria, expected, campaignId = 50) => {
			const result = await run("customers", { criteria, page: 1, campaignId });
			assert.equal(result.total, expected.length, JSON.stringify(criteria));
			assert.deepEqual(result.items.map(item => item.id), expected, JSON.stringify(criteria));
			return result;
		};
		const contact = { contactName: "Ana", contactRole: "Compras" };
		const matched = await filter(contact, [11]);
		assert.equal(matched.items[0].count, 3); // Dois contatos, três pedidos. O cliente 12 pertence a outro setor.
		await filter(contact, [], 51);
		await filter({ contactName: "Ana", contactRole: "Financeiro" }, []);
		await filter({ contactRole: "Financeiro" }, [11]);
		await filter({ contactName: "Clara" }, [13]);
		// Mesmo nome de cargo, códigos diferentes e cidades com prefixo comum.
		await admin.query(`
			INSERT INTO cargos VALUES (3, 'Compras');
			INSERT INTO contatos VALUES (6,13,'Bianca Luz',3);
			UPDATE clientes SET CIDADE='  São Paulo  ',ESTADO='SP' WHERE CODIGO=11;
			UPDATE clientes SET CIDADE='São Paulo do Oeste',ESTADO='SP' WHERE CODIGO=13;
			UPDATE clientes SET CIDADE='São Paulo',ESTADO='RS' WHERE CODIGO=14;
		`);
		const selected = await filter({ contactName: "Ana", contactRoleId: "1" }, [11]);
		assert.equal(selected.items[0].count, 3);
		await filter({ contactName: "Ana", contactRoleId: "2" }, []);
		await filter({ contactRoleId: "3" }, [13]);
		await filter({ contactRole: "Compras" }, [11, 13]);
		await filter({ cityExact: "sao paulo", state: "sp" }, [11]);
		await filter({ city: "São Paulo", state: "SP" }, [11, 13]);
		await filter({ cityExact: "São Paulo", state: "RS" }, [14]);
		await filter({ state: ["rs", "SP"] }, [11, 13, 14]);
		// Não combinar o município de uma UF com a outra UF.
		const byState = {
			state: ["SP", "RS"],
			cityExact: [
				{ state: "SP", city: "São Paulo do Oeste" },
				{ state: "RS", city: "sao paulo" },
			],
		};
		await filter(byState, [13, 14]);
		await filter({ ...byState, contactRoleId: ["1", "3"] }, [13]);
		await filter({ state: "SP", cityExact: [
			{ state: "sp", city: "sao paulo" },
			{ state: "SP", city: "sao paulo do oeste" },
		] }, [11, 13]);
		const roles = await filter({ contactRoleId: ["1", "2", "3"] }, [11, 13]);
		assert.equal(roles.items[0].count, 3);
		await filter({ contactName: "Ana", contactRoleId: ["2", "3"] }, []);
		await filter({ ownerId: ["7", "8"], unitId: ["1", "2"], mediaId: ["1", "2"], campaignId: ["50", "51"] }, [11]);
		await filter({ assignment: ["operator", "representative"] }, [11, 13]);
		await filter({ assignment: ["none", "representative"] }, [13, 14, 15]);
		await filter({ assignment: ["none", "operator"], ownerId: ["7", "8"] }, [11]);
		await filter({ ownerId: "8", unitId: "1", mediaId: "2", campaignId: "50" }, [11]);
		await filter({ ownerId: "7" }, []);
		await filter({ unitId: "2" }, []);
		await filter({ mediaId: "1" }, []);
		await filter({ campaignId: "51" }, []);
		await filter({ campaignId: "50" }, [], 51);
		const address = { stateRegistration: "2345", street: "Primav", neighborhood: "Azul", unit: "Centro", media: "Jorn" };
		await filter(address, [11]);
		for (const key of Object.keys(address)) {
			await filter({ ...address, [key]: key === "stateRegistration" ? "999" : "Ausente" }, []);
		}
		await filter({ stateRegistration: "12.345-6" }, [11]);
		await filter({ zipCode: "01234" }, [11]);
		await filter({ zipCode: "01.234-567" }, [11]);
		await filter({ zipCode: "01234-568" }, []);
		await filter({ email: "alternativo" }, [11]);
		await filter({ assignment: "operator" }, [11]);
		await filter({ assignment: "representative" }, [13]);
		await filter({ assignment: "none" }, [14, 15]);
		for (const [field, present] of Object.entries({
			hasDocument: [11], hasErpCode: [11], hasCampaign: [11], hasPhone: [11, 13], hasEmail: [11, 14],
		})) {
			await filter({ [field]: "yes" }, present);
			await filter({ [field]: "no" }, [11, 13, 14, 15].filter(id => !present.includes(id)));
		}

		await assert.rejects(preview([1, 3]), {
			code: "TENANT_ADMINISTRATION_SELECTION_CHANGED",
		});
		await assert.rejects(preview([1], "approve", 8), {
			code: "TENANT_ADMINISTRATION_FORBIDDEN",
		});
		const open = await preview([5]);
		assert.equal(open.executionAvailable, false);
		assert.match(open.blockedReason, /concluídos/);
		await assert.rejects(run("apply", applyArgs(open, [5])), {
			code: "TENANT_ADMINISTRATION_ACTION_UNAVAILABLE",
		});

		const beforeChange = await preview([1, 2]);
		await admin.query(
			"UPDATE campanhas_clientes SET RESULTADO=82 WHERE CODIGO=101",
		);
		await assert.rejects(run("apply", applyArgs(beforeChange, [1, 2])), {
			code: "TENANT_ADMINISTRATION_SELECTION_CHANGED",
		});
		const current = await preview([2, 1]);
		assert.equal(current.executionAvailable, true);
		assert.equal(current.decision, "approve");
		assert.deepEqual(current.items, [
			{
				id: 1,
				scheduleId: 101,
				blocked: "N",
				createdAt: "2024-01-15 12:30:00",
				customerId: 11,
				customerName: "Cliente A",
				campaignId: 50,
				campaignName: "Campanha A",
				result: 82,
			},
			{
				id: 2,
				scheduleId: 102,
				blocked: "N",
				createdAt: "2024-01-15 12:30:00",
				customerId: 11,
				customerName: "Cliente A",
				campaignId: 50,
				campaignName: "Campanha A",
				result: 77,
			},
		]);
		assert.deepEqual(current.effects.changes, [
			{
				customerId: 11,
				customerName: "Cliente A",
				beforeActive: "SIM",
				afterActive: "NAO",
			},
		]);
		await admin.query(
			"ALTER TABLE crm_administration_actions MODIFY review_json VARCHAR(1) NOT NULL",
		);
		await assert.rejects(run("apply", applyArgs(current, [1, 2])), {
			code: "TENANT_TRANSACTION_QUERY_FAILED",
		});
		assert.deepEqual(await preview([1, 2]), current);
		const [uncommittedReasons] = await admin.query(
			"SELECT CLIENTE FROM motivo_desativacao_cliente WHERE CLIENTE=11",
		);
		assert.deepEqual(uncommittedReasons, []);
		await admin.query(
			"ALTER TABLE crm_administration_actions MODIFY review_json MEDIUMTEXT NOT NULL",
		);

		const confirmation = applyArgs(current, [1, 2]);
		const other = applyArgs(await preview([1, 2], "approve", 9), [1, 2]);

		const races = await Promise.allSettled([
			run("apply", confirmation),
			run("apply", other, 9),
		]);
		const winner = races.findIndex(
			(result) => result.status === "fulfilled",
		);
		assert.notEqual(winner, -1);
		assert.equal(races[1 - winner].status, "rejected");
		assert.equal(
			races[1 - winner].reason.code,
			"TENANT_ADMINISTRATION_SELECTION_CHANGED",
		);
		const [won, winningActor] =
			winner === 0 ? [confirmation, 7] : [other, 9];
		const receipt = {
			operationId: won.operationId,
			status: "applied",
			affected: 2,
		};
		assert.deepEqual(races[winner].value, receipt);
		assert.deepEqual(await run("apply", won, winningActor), receipt);
		await assert.rejects(preview([1, 2]), {
			code: "TENANT_ADMINISTRATION_SELECTION_CHANGED",
		});
		assert.equal((await preview([6])).executionAvailable, true);
		assert.equal((await run("customers", picker)).items[0].count, 1);
		assert.equal((await filter(contact, [11])).items[0].count, 1);

		const [queue] = await admin.query(
			"SELECT CODIGO,BLOQUEADO,CAST(DATA_HORA_CRIACAO AS CHAR) AS createdAt FROM cliente_bloqueado WHERE CODIGO IN (1,2,6) ORDER BY CODIGO",
		);
		assert.deepEqual(
			queue.map((row) => Object.values(row)),
			[
				[1, "S", "2024-01-15 12:30:00"],
				[2, "S", "2024-01-15 12:30:00"],
				[6, "N", "2024-01-15 12:30:00"],
			],
		);
		const [schedules] = await admin.query(
			"SELECT RESULTADO FROM campanhas_clientes WHERE CLIENTE=11 ORDER BY CODIGO",
		);
		assert.deepEqual(
			schedules.map((row) => row.RESULTADO),
			[82, 77],
		);
		const [customers] = await admin.query(
			"SELECT ATIVO FROM clientes WHERE CODIGO=11",
		);
		assert.deepEqual(customers, [{ ATIVO: "NAO" }]);
		const [audit] = await admin.query(
			"SELECT actor_id,decision,affected FROM crm_administration_actions",
		);
		assert.deepEqual(audit, [
			{ actor_id: winningActor, decision: "approve", affected: 2 },
		]);
		const [reasons] = await admin.query(
			"SELECT OPERADOR,CLIENTE,DATAHORA,MOTIVO FROM motivo_desativacao_cliente WHERE CLIENTE=11",
		);
		assert.deepEqual(
			reasons.map(({ OPERADOR, CLIENTE, MOTIVO }) => [
				OPERADOR,
				CLIENTE,
				MOTIVO,
			]),
			[[winningActor, 11, "Bloqueio aprovado na fila administrativa."]],
		);
		assert.ok(
			Math.abs(Date.now() - reasons[0].DATAHORA.getTime()) < 600_000,
		);

		const retry = applyArgs(await preview([6]), [6]);
		const retryReceipt = {
			operationId: retry.operationId,
			status: "applied",
			affected: 1,
		};
		assert.deepEqual(
			await Promise.all([run("apply", retry), run("apply", retry)]),
			[retryReceipt, retryReceipt],
		);
		const [retryAudits] = await admin.query(
			"SELECT COUNT(*) AS quantity FROM crm_administration_actions WHERE operation_id=?",
			[retry.operationId],
		);
		assert.equal(retryAudits[0].quantity, 1);

		const rejection = await preview([4, 5], "reject");
		assert.equal(rejection.executionAvailable, true);
		assert.deepEqual(
			rejection.effects.changes.map(({ beforeActive, afterActive }) => [
				beforeActive,
				afterActive,
			]),
			[
				["SIM", "SIM"],
				["NAO", "NAO"],
			],
		);
		assert.equal(
			(await run("apply", applyArgs(rejection, [4, 5], "reject")))
				.affected,
			2,
		);
		await assert.rejects(preview([4, 5], "reject"), {
			code: "TENANT_ADMINISTRATION_SELECTION_CHANGED",
		});
		const [rejected] = await admin.query(
			"SELECT c.ATIVO,cc.RESULTADO,b.BLOQUEADO FROM clientes c JOIN campanhas_clientes cc ON cc.CLIENTE=c.CODIGO JOIN cliente_bloqueado b ON b.CODIGO_CAMPANHA_CLIENTE=cc.CODIGO WHERE b.CODIGO IN (4,5) ORDER BY b.CODIGO",
		);
		assert.deepEqual(rejected.map(Object.values), [
			["SIM", 81, "S"],
			["NAO", 81, "S"],
		]);
		const [rejectionAudit] = await admin.query(
			"SELECT actor_id,decision,affected FROM crm_administration_actions WHERE decision='reject'",
		);
		assert.deepEqual(rejectionAudit, [
			{ actor_id: 7, decision: "reject", affected: 2 },
		]);

		const historic = applyArgs(await preview([7]), [7]);
		assert.equal((await run("apply", historic)).affected, 1);
		const [preservedReasons] = await admin.query(
			"SELECT OPERADOR,CLIENTE,CAST(DATAHORA AS CHAR) AS date,MOTIVO FROM motivo_desativacao_cliente WHERE CLIENTE<>11",
		);
		assert.deepEqual(preservedReasons.map(Object.values), [
			[1, 15, "2024-01-15 12:30:00", "Motivo anterior"],
		]);
	},
);
