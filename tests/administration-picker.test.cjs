const test = require("node:test");
const assert = require("node:assert/strict");
const {
	administrationActionsOperation: operation,
	administrationActionTables,
	parseAdministrationAction,
	runAdministrationAction,
} = require("../dist/tenant-database/administration-actions");

const parse = (options = {}) =>
	parseAdministrationAction({
		operation,
		actorId: 9,
		action: "customers",
		kind: "release",
		page: 1,
		criteria: {},
		...options,
	});

test("administração: o seletor não aceita permissões ou critérios fornecidos fora do contrato", () => {
	for (const input of [
		{ actorId: 0 },
		{ sectorId: 3 },
		{ page: 0 },
		{ criteria: { admin: true } },
		{ campaignId: -1 },
		{ kind: "block", operatorId: 4 },
		{ customerIds: [3] },
		{ decision: "approve" },
	])
		assert.throws(() => parse(input), {
			code: "TENANT_TRANSACTION_INVALID_REQUEST",
		});
});

test("administração: valida CEP, vínculo e filtros de ausência em todos os contextos", () => {
	const valid = {
		zipCode: "01.234-567",
		assignment: "representative",
		hasPhone: "no",
	};
	assert.deepEqual(parse({ criteria: valid }).picker.filters, valid);
	for (const criteria of [
		{ stateRegistration: "./-" },
		{ zipCode: "123456789" },
		{ zipCode: "12B" },
		{ zipCode: "---" },
		{ assignment: "all" },
		{ hasEmail: true },
		{ hasCampaign: "maybe" },
		{ hasPhone: "no", ddd: "11" },
		{ hasPhone: "no", phone: "9999" },
		{ hasEmail: "no", email: "@example" },
		{ assignment: "none", owner: "Silva" },
		{ hasCampaign: "no", campaign: "Varejo" },
		{ hasErpCode: "no", erpCode: "007" },
		{ hasDocument: "no", document: "111" },
	])
		assert.throws(() => parse({ criteria }), {
			code: "TENANT_TRANSACTION_INVALID_REQUEST",
		});
});

test("administração: aceita só códigos de opções válidas e sem o filtro por texto equivalente", () => {
	const invalid = (criteria) =>
		assert.throws(() => parse({ criteria }), {
			code: "TENANT_TRANSACTION_INVALID_REQUEST",
		});
	for (const field of [
		"contactRole",
		"owner",
		"unit",
		"segment",
		"group",
		"origin",
		"media",
		"campaign",
	]) {
		const id = field + "Id";
		for (const value of ["1", "2147483647"])
			assert.equal(
				parse({ criteria: { [id]: value } }).picker.filters[id],
				value,
			);
		for (const value of [
			"",
			"0",
			"-2",
			"01",
			" 1",
			"1.0",
			"1e3",
			"2147483648",
			1,
			null,
		])
			invalid({ [id]: value });
		invalid({ [id]: "3", [field]: "Ativo" });
	}
	invalid({ city: "São", cityExact: "São Paulo" });
	invalid({ cityExact: " " });
	invalid({ hasCampaign: "no", campaignId: "1" });
	invalid({ assignment: "none", ownerId: "1" });
	invalid({ assignment: "representative", ownerId: "1" });
});

test("administração: aceita listas só nas opções, normaliza UFs e vincula cada cidade à sua UF", () => {
	const city = { state: "sp", city: "São Paulo" };
	const choices = {
		assignment: ["operator", "none"],
		ownerId: ["2", "3"],
		state: ["SP", "rs"],
		cityExact: [city, { state: "RS", city: "São Paulo" }],
	};
	assert.deepEqual(parse({ criteria: choices }).picker.filters, {
		...choices,
		state: ["SP", "RS"],
		cityExact: [{ ...city, state: "SP" }, choices.cityExact[1]],
	});
	for (const criteria of [
		{ name: ["Nome"] },
		{ hasEmail: ["yes"] },
		{ state: [] },
		{ state: ["sp", "SP"] },
		{ state: ["RJ", "S"] },
		{
			state: Array.from(
				{ length: 28 },
				(_, i) =>
					(i < 26 ? "A" : "B") + String.fromCharCode(65 + (i % 26)),
			),
		},
		{ state: "SP", cityExact: [] },
		{ state: "SP", cityExact: ["São Paulo"] },
		{ state: "SP", cityExact: [null] },
		{ state: "SP", cityExact: [{ ...city, city: " " }] },
		{ state: "SP", cityExact: [{ ...city, city: "C".repeat(121) }] },
		{ state: "SP", cityExact: [{ ...city, id: 7 }] },
		{ state: "SP", cityExact: [city, { state: "SP", city: "SAO PAULO" }] },
		{
			state: "SP",
			cityExact: Array.from({ length: 1001 }, (_, i) => ({
				state: "sp",
				city: String(i),
			})),
		},
		{ state: ["SC", "RS"], cityExact: [city] },
		{ cityExact: [city] },
		{ city: "São", state: "SP", cityExact: [city] },
		{ campaignId: ["2", "3"], hasCampaign: "no" },
		{ assignment: [] },
		{ assignment: ["operator", "operator"] },
		{ assignment: ["operator", "other"] },
		{ owner: "Ana", assignment: ["none"] },
		{ ownerId: ["1", "2"], assignment: ["none", "representative"] },
	])
		assert.throws(() => parse({ criteria }), {
			code: "TENANT_TRANSACTION_INVALID_REQUEST",
		});
});

test("administração: limites e tipos das listas de códigos por campo", () => {
	const ids = Array.from({ length: 1000 }, (_, i) => String(i + 1));
	for (const key of [
		"ownerId",
		"unitId",
		"groupId",
		"segmentId",
		"contactRoleId",
		"originId",
		"mediaId",
		"campaignId",
	]) {
		assert.deepEqual(
			parse({ criteria: { [key]: ids } }).picker.filters[key],
			ids,
		);
		for (const values of [
			[],
			["1", "1"],
			[1],
			[["1"]],
			[null],
			["0"],
			["1.0"],
			["2147483648"],
			[...ids, "1001"],
		])
			assert.throws(() => parse({ criteria: { [key]: values } }), {
				code: "TENANT_TRANSACTION_INVALID_REQUEST",
			});
		assert.throws(
			() =>
				parse({
					criteria: { [key]: ["1"], [key.slice(0, -2)]: "Nome" },
				}),
			{ code: "TENANT_TRANSACTION_INVALID_REQUEST" },
		);
	}
});

test("administração: só exige os catálogos envolvidos na pesquisa", () => {
	assert.deepEqual(administrationActionTables(parse()), [
		"clientes",
		"operadores",
		"campanhas",
	]);
	const tables = administrationActionTables(
		parse({ kind: "block", criteria: { group: "Centro" } }),
	);
	assert(tables.includes("cliente_bloqueado") && tables.includes("grupos"));
	assert(
		!tables.includes("segmentos") &&
			!tables.includes("origens_sgr") &&
			!tables.includes("fidelizacoes"),
	);
	assert(
		administrationActionTables(parse({ operatorId: 2 })).includes(
			"fidelizacoes",
		),
	);
});

function transaction(role = "ADMIN", active = "SIM") {
	const queries = [];
	return {
		tenant: "nunes",
		queries,
		async execute(sql, values) {
			if (sql.includes("information_schema.COLUMNS"))
				return ["CODIGO", "ATIVO", "NIVEL", "SETOR"].map(
					(column_name) => ({
						table_name: "operadores",
						column_name,
						data_type: ["CODIGO", "SETOR"].includes(column_name)
							? "int"
							: "varchar",
					}),
				);
			if (sql.startsWith("SELECT ATIVO,NIVEL,SETOR")) {
				assert.deepEqual(values, [9]);
				return [{ ATIVO: active, NIVEL: role, SETOR: 2 }];
			}
			assert.match(sql, /^SELECT COUNT/);
			queries.push({ sql, values });
			return [{ n: 0 }];
		},
	};
}

test("administração: permissão atual é obrigatória mesmo para abrir o seletor", async () => {
	for (const tx of [transaction("OPERADOR"), transaction("ADMIN", "NAO")]) {
		await assert.rejects(runAdministrationAction(tx, parse()), {
			code: "TENANT_ADMINISTRATION_FORBIDDEN",
		});
		assert.equal(tx.queries.length, 0);
	}
});

test("desfidelização: setor, operador, campanha e código CRM se acumulam", async () => {
	const tx = transaction();
	const page = await runAdministrationAction(
		tx,
		parse({ operatorId: 4, campaignId: 5, criteria: { crmCode: "6" } }),
	);
	assert.equal(page.total, 0);
	assert.match(
		tx.queries[0].sql,
		/cli.SETOR=\?.*cc.OPERADOR=\?.*f.OPERADOR_CRIACAO=\?.*cc.CAMPANHA=\?/,
	);
	assert.deepEqual(tx.queries[0].values, [2, 4, 4, 4, 5, 5, 6]);
});

test("bloqueios: a consulta só inclui pedidos abertos da campanha no setor atual", async () => {
	const tx = transaction();
	await runAdministrationAction(tx, parse({ kind: "block", campaignId: 5 }));
	assert.match(
		tx.queries[0].sql,
		/FROM cliente_bloqueado b JOIN campanhas_clientes/,
	);
	assert.match(
		tx.queries[0].sql,
		/cli.SETOR=\?.*b.BLOQUEADO='N'.*cc.CAMPANHA=\?/,
	);
	assert.deepEqual(tx.queries[0].values, [2, 5]);
});

test("desfidelização: combina listas parametrizadas sem cruzar setor, cidades ou contatos", async () => {
	const tx = transaction();
	const criteria = {
		contactName: "Ana",
		contactRoleId: ["1", "2"],
		state: ["rs", "sc"],
		cityExact: [
			{ state: "RS", city: "Farroupilha" },
			{ state: "SC", city: "Florianópolis" },
			{ state: "RS", city: "Caxias do Sul" },
		],
		assignment: ["operator", "representative"],
		campaignId: ["7", "8"],
	};
	await runAdministrationAction(tx, parse({ criteria }));
	const { sql, values } = tx.queries[0];
	assert.match(
		sql,
		/cli\.SETOR=\?.*EXISTS \(SELECT 1 FROM contatos ct .*ct\.NOME.*ct\.CARGO IN \(\?,\?\)\)/s,
	);
	assert.match(
		sql,
		/cli\.ESTADO=\? AND .* IN \(\?,\?\)\) OR \(cli\.ESTADO=\? AND /,
	);
	assert.match(
		sql,
		/\(cli\.OPERADOR>0 OR cli\.OPERADOR=-2\) AND cli\.COD_CAMPANHA IN \(\?,\?\)/,
	);
	assert.deepEqual(values, [
		2,
		"Ana",
		1,
		2,
		"RS",
		"Farroupilha",
		"Caxias do Sul",
		"SC",
		"Florianópolis",
		7,
		8,
	]);
	assert.equal(sql.match(/\?/g).length, values.length);
});

test("desfidelização: códigos do cadastro e filtros da operação são independentes", async () => {
	const tx = transaction();
	const command = parse({
		operatorId: 4,
		campaignId: 5,
		criteria: {
			assignment: "operator",
			ownerId: "6",
			campaignId: "7",
			hasCampaign: "yes",
			contactName: "Ana",
			contactRoleId: "8",
			unitId: "9",
			mediaId: "10",
			segmentId: "11",
			groupId: "12",
			originId: "13",
			cityExact: "São João",
			state: "rs",
		},
	});
	assert.deepEqual(administrationActionTables(command).sort(), [
		"campanhas",
		"campanhas_clientes",
		"clientes",
		"contatos",
		"fidelizacoes",
		"operadores",
	]);
	await runAdministrationAction(tx, command);
	const { sql, values } = tx.queries[0];
	assert.match(
		sql,
		/EXISTS \(SELECT 1 FROM contatos ct .*ct.NOME.*ct.CARGO=\?\)/,
	);
	assert.match(
		sql,
		/cli.SETOR=\?.*cc.OPERADOR=\?.*cc.CAMPANHA=\?.*cli.OPERADOR=\?.*cli.COD_CAMPANHA=\?/s,
	);
	assert.deepEqual(values, [
		2,
		4,
		4,
		4,
		5,
		5,
		"Ana",
		8,
		"São João",
		"RS",
		6,
		9,
		11,
		12,
		13,
		10,
		7,
	]);
});
