const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const mysql = require("mysql2/promise");
const { TenantDatabase } = require("../dist/tenant-database/tenant-database");
const {
	erpPurchasesOperation,
	erpPurchasesTables,
	importErpPurchases,
	parseErpPurchases,
} = require("../dist/tenant-database/erp-purchases-import");

const item = {
	product: "PO-001",
	description: "Peça de conexão",
	quantity: "2,000",
	unit: "UN",
	unitValue: "7,00",
	discount: "1,00",
};
const header = {
	note: "NF-010",
	customerErp: "010",
	date: "2026-12-03",
	amount: "13,00",
	payment: "",
	operatorErp: "25",
	type: "NF",
	situation: "F",
};
const body = (groups, actorId = 1) => ({
	operation: erpPurchasesOperation,
	payload: { actorId, groups },
});

test("validates ERP transaction shape and rejects ambiguous request keys", () => {
	const group = { ...header, items: [item] };
	assert.deepEqual(parseErpPurchases(body([group])), {
		actorId: 1,
		groups: [group],
	});
	for (const request of [
		body([group], 0),
		body([{ ...group, sql: "SELECT 1" }]),
		body([group, { ...group, note: "nf-010" }]),
		body([
			group,
			{ ...group, note: "NF-011", items: [{ ...item, quantity: 2 }] },
		]),
	]) {
		assert.throws(() => parseErpPurchases(request), {
			code: "TENANT_TRANSACTION_INVALID_REQUEST",
		});
	}
});

// This suite uses only temporary schemas on explicitly selected loopback ports.
for (const port of require("./isolated-mysql-ports.cjs")(
	"CRM_ERP_PURCHASES_MYSQL_PORTS",
	[13328],
)) {
	test(
		`ERP purchases on isolated MySQL ${port}`,
		{ skip: process.env.RUN_CRM_ERP_PURCHASES_MYSQL !== "true" },
		async () => {
			const name = `erp_purchases_${process.pid}_${Date.now()}`;
			const options = {
				host: "127.0.0.1",
				port,
				user: "root",
				password: "",
			};
			const admin = await mysql.createConnection(options);
			const tenants = new TenantDatabase(async (tenant) =>
				tenant === "fixture"
					? { ...options, tenant, database: name }
					: null,
			);
			const run = (groups, actorId) =>
				tenants.transaction(
					"fixture",
					erpPurchasesOperation,
					erpPurchasesTables,
					(tx) =>
						importErpPurchases(
							tx,
							parseErpPurchases(body(groups, actorId)),
						),
				);
			let created = false;
			try {
				await admin.query(
					`CREATE DATABASE \`${name}\` CHARACTER SET latin1 COLLATE latin1_swedish_ci`,
				);
				created = true;
				await admin.query(`USE \`${name}\``);
				await admin.query(
					"CREATE TABLE operadores (CODIGO INT PRIMARY KEY, CODIGO_ERP VARCHAR(255), ATIVO VARCHAR(3), NIVEL VARCHAR(10)) ENGINE=InnoDB",
				);
				await admin.query(
					"CREATE TABLE clientes (CODIGO INT PRIMARY KEY,COD_ERP VARCHAR(20) UNIQUE,DATA_ULT_COMPRA DATE) ENGINE=InnoDB",
				);
				await admin.query(
					"CREATE TABLE compras (CODIGO INT PRIMARY KEY AUTO_INCREMENT,CLIENTE INT,DATA DATE,VALOR DOUBLE,DESCRICAO VARCHAR(60) UNIQUE,FORMA_PGTO VARCHAR(255),OPERADOR INT,FATURADO CHAR(1),TIPO CHAR(10),SITUACAO CHAR(1)) ENGINE=InnoDB",
				);
				await admin.query(
					"CREATE TABLE itens_compra (CODIGO INT PRIMARY KEY AUTO_INCREMENT,NOTA INT,CODPROD VARCHAR(15),DESCRICAO VARCHAR(100),QDT INT,UN_MEDIDA VARCHAR(15),VALOR_UN DOUBLE,DESCONTO DOUBLE,UNIQUE(NOTA,CODPROD)) ENGINE=InnoDB",
				);
				const sourceSql = fs
					.readFileSync(
						require.resolve(
							"../docs/sql/20261207-crm-erp-purchase-sources.sql",
						),
						"utf8",
					)
					.replace(/^\uFEFF/, "");
				await admin.query(sourceSql);
				await admin.query(
					"INSERT INTO operadores VALUES (1,'25','SIM','ADMIN'),(2,'20','SIM','SUPERVISOR')",
				);
				await admin.query(
					"INSERT INTO clientes VALUES (10,'010','2020-01-01'),(20,'020',NULL)",
				);
				await admin.query(
					"INSERT INTO compras (CLIENTE,DATA,VALOR,DESCRICAO,FATURADO,TIPO,SITUACAO) VALUES (10,'2020-01-01',1,'NF-001','S','NF','F')",
				);
				await assert.rejects(run([{ ...header, items: [item] }], 2), {
					code: "TENANT_IMPORT_FORBIDDEN",
				});

				const mixed = await run([
					{ ...header, items: [item, { ...item }] },
					{ ...header, note: "NF-001", items: [item] },
					{
						...header,
						note: "NF-011",
						items: [{ ...item, quantity: "2,001" }],
					},
					{
						...header,
						note: "NF-012",
						items: [item, { ...item, quantity: "3" }],
					},
					{
						...header,
						note: "NF-013",
						customerErp: "999",
						items: [item],
					},
					{ note: "NF-099", items: [item] },
				]);
				assert.deepEqual(mixed.results, [
					{ note: "NF-010", status: "inserted" },
					{
						note: "NF-001",
						status: "invalid",
						reason: "NOTA_CONFLITA_COM_HISTORICO",
					},
					{
						note: "NF-011",
						status: "invalid",
						reason: "QUANTIDADE_INCOMPATIVEL",
					},
					{
						note: "NF-012",
						status: "invalid",
						reason: "PRODUTO_REPETIDO_COM_DIVERGENCIA",
					},
					{
						note: "NF-013",
						status: "invalid",
						reason: "CLIENTE_ERP_NAO_ENCONTRADO",
					},
					{
						note: "NF-099",
						status: "invalid",
						reason: "NOTA_ERP_NAO_ENCONTRADA",
					},
				]);
				assert.equal(
					(await run([{ ...header, items: [item] }])).results[0]
						.status,
					"unchanged",
				);
				assert.equal(
					(
						await run([
							{
								...header,
								note: "NF-014",
								amount: "0",
								date: "2026-11-06",
								items: [],
							},
						])
					).results[0].status,
					"inserted",
				);
				assert.equal(
					(
						await run([
							{ ...header, customerErp: "020", items: [item] },
						])
					).results[0].reason,
					"NOTA_DE_OUTRO_CLIENTE",
				);
				const changed = await run([
					{
						...header,
						amount: "16,00",
						items: [{ ...item, quantity: "3,000" }],
					},
					{ note: "NF-014", items: [item] },
				]);
				assert.deepEqual(
					changed.results.map((result) => result.status),
					["updated", "updated"],
				);
				const [[actual]] = await admin.query(
					"SELECT p.CODIGO,p.CLIENTE,p.VALOR,p.OPERADOR,p.FORMA_PGTO,DATE_FORMAT(c.DATA_ULT_COMPRA,'%Y-%m-%d') AS ult,i.QDT,i.DESCRICAO FROM compras p JOIN clientes c ON c.CODIGO=p.CLIENTE JOIN itens_compra i ON i.NOTA=p.CODIGO WHERE p.DESCRICAO='NF-010'",
				);
				assert.deepEqual(
					{ ...actual, CODIGO: undefined },
					{
						CODIGO: undefined,
						CLIENTE: 10,
						VALOR: 16,
						OPERADOR: 1,
						FORMA_PGTO: null,
						ult: "2026-12-03",
						QDT: 3,
						DESCRICAO: item.description,
					},
				);
				const [[manual]] = await admin.query(
					"SELECT VALOR FROM compras WHERE DESCRICAO='NF-001'",
				);
				assert.equal(manual.VALOR, 1);
				const [[count]] = await admin.query(
					"SELECT COUNT(*) AS n FROM crm_erp_purchase_sources",
				);
				assert.equal(count.n, 2);

				await admin.query(
					"ALTER TABLE itens_compra MODIFY QDT DECIMAL(12,3)",
				);
				const fractional = [
					{
						...header,
						note: "NF-011",
						items: [{ ...item, quantity: "2,001" }],
					},
				];
				assert.equal(
					(await run(fractional)).results[0].status,
					"inserted",
				);
				assert.equal(
					(await run(fractional)).results[0].status,
					"unchanged",
				);
			} finally {
				await tenants.close();
				if (created) await admin.query(`DROP DATABASE \`${name}\``);
				await admin.end();
			}
		},
	);
}
