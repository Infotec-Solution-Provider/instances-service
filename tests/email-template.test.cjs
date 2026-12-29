const assert = require("node:assert/strict");
const { createHash, createHmac, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const test = require("node:test");
const express = require("express");
const { createTenantTransactionsRouter } = require("../dist/controllers/tenant-transactions.controller");
const { tenantDatabaseConfig } = require("../dist/tenant-database/config");
const { TenantDatabase } = require("../dist/tenant-database/tenant-database");
const {
	emailTemplateOperation: operation, parseEmailTemplateCommand, emailTemplateTables, writeEmailTemplate,
} = require("../dist/tenant-database/email-template");

const original = {
	id: 33, description: "Cotação", subject: "Confirmação", html: "<p>Olá, {CONTATO_MAIL}!</p>",
	cc: null, bcc: "financeiro@example.com", editable: "S",
};
const version = revision => createHash("sha256").update(JSON.stringify([
	33, "Cotação", "Confirmação", "<p>Olá, {CONTATO_MAIL}!</p>", "", "financeiro@example.com", true, revision, [3, 11],
])).digest("hex");
const edit = { operation, actorId: 1, id: 33, expected: version(2), changes: { subject: "Confirmação de pedido" } };
const create = { operation, actorId: 1, changes: {
	description: "Cotação", subject: "Negociação", html: "<b>Preço € – {CONTATO_MAIL}</b>",
	userIds: [2, 3], blockedIds: [4], sectorIds: [5], profiles: ["ATIVO", "AMBOS"], editorIds: [6],
	locations: ["WHATSAPP", "CALL"], cc: ["a@a.com", "b@b.com"], bcc: ["c@c.com"], editable: true, active: false,
} };

function fixture(t, options = {}) {
	const writes = [], controls = [], events = [], locked = [];
	const config = tenantDatabaseConfig({});
	const connection = {
		release() {}, destroy() {}, async control(sql) { controls.push(sql); },
		async execute(sql, params) {
			assert.equal((sql.match(/\?/g) ?? []).length, params.length);
			if (sql.startsWith("SELECT 1 FROM")) return [];
			if (sql.includes("information_schema.TABLES")) {
				locked.push(...params);
				return params.map(name => ({ name, engine: name === options.nonTransactional ? "MyISAM" : "InnoDB" }));
			}
			if (sql.includes("information_schema.TRIGGERS")) return options.trigger ? [{}] : [];
			if (sql.startsWith("SELECT CODIGO,ATIVO")) {
				return params.filter(id => id !== options.missingUser).map(CODIGO => ({
					CODIGO, ATIVO: options.inactive ? "NAO" : "SIM", NIVEL: options.role ?? "ADMIN",
				}));
			}
			if (sql.includes("FROM w_setores")) return options.missingSector ? [] : params.map(CODIGO => ({ CODIGO }));
			if (sql.startsWith("SELECT CODIGO FROM config_mail WHERE CODIGO>0")) return Array(options.catalogSize ?? 0);
			if (sql.startsWith("SELECT 1 AS orphan")) return options.orphan ? [{}] : [];
			if (sql.includes("FROM config_mail WHERE")) return options.missing ? [] : [options.original ?? original];
			if (sql.includes("FROM crm_email_templates WHERE")) return options.legacy ? [] : [
				{ revision: options.revision ?? 2, editorIds: options.editors ?? "[1]" },
			];
			if (sql.startsWith("SELECT CODIGOOPERADORES")) return (options.direct ?? [11, 3, 11]).map(userId => ({ userId }));
			if (/^(INSERT|UPDATE|DELETE) /.test(sql)) {
				writes.push({ sql, params });
				if (sql.includes("INSERT INTO crm_email_template_attachments") && params[1] === options.failPart)
					throw new Error("private data");
				if (sql.startsWith("INSERT INTO config_mail_operador")) return { affectedRows: params.length / 2 };
				if (sql.startsWith("DELETE FROM config_mail_operador")) return { affectedRows: params.length - 1 };
				return { affectedRows: sql.includes(options.missAck ?? "<never>") ? 0 : 1, insertId: 33 };
			}
			assert.fail(sql);
		},
	};
	const db = new TenantDatabase(
		async tenant => ({ tenant, host: "local", port: 3306, user: "test", database: tenant, password: "" }),
		config, () => ({ acquire: async () => connection, end: async () => {} }), event => events.push(event),
	);
	t.after(() => db.close());
	async function send(input) {
		const command = parseEmailTemplateCommand(input);
		return db.transaction("fixture", operation, emailTemplateTables(command), tx => writeEmailTemplate(tx, command));
	}
	return { writes, controls, events, locked, db, send };
}

test("rejects extra SQL, mismatched create/update, unsupported fields, overflows, unsafe headers and invalid lists", () => {
	const invalid = [
		{ ...edit, sql: "SELECT 1" }, { ...edit, actorId: 0 }, { ...edit, expected: undefined },
		{ ...edit, expected: "no" }, { ...edit, id: null }, { ...create, expected: version(2) },
		{ ...create, changes: { subject: "a", html: "b" } }, { ...create, changes: { subject: "a", description: "b" } },
	];
	for (const input of invalid) assert.throws(() => parseEmailTemplateCommand(input), /EMAIL_TEMPLATE_INVALID/);
	for (const change of [
		{ subject: "" }, { subject: "X\nBcc: test" }, { subject: "x".repeat(61) }, { description: "x".repeat(51) },
		{ html: "" }, { html: "😀" }, { html: "á".repeat(65536) }, { html: null }, { attachments: "bad\"data" },
		{ cc: ["a@a.com,b@b.com"] }, { bcc: ["X".repeat(55) + "@c.com"] }, { active: 1 }, { editable: "S" },
		{ sectorIds: [0] }, { userIds: [2, 2] }, { blockedIds: ["1"] }, { editorIds: [2147483648] },
		{ locations: ["POST"] }, { profiles: ["EXTERNO"] }, { actorId: 77 }, { userIds: Array(501).fill(2) },
	]) assert.throws(() => parseEmailTemplateCommand({ ...create, changes: { ...create.changes, ...change } }), /INVALID/);
});

test("creates only the shared fields and explicit grants, while keeping inheritance, blocks and delegation on the web", async t => {
	const f = fixture(t);
	assert.deepEqual(await f.send(create), { id: 33 });
	assert.deepEqual(f.locked, ["operadores", "config_mail", "config_mail_operador", "crm_email_templates", "w_setores"]);
	assert.ok(f.controls.includes("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ"));
	assert.equal(f.controls.at(-1), "COMMIT");
	assert.equal(f.writes.length, 3);
	assert.deepEqual(f.writes[0].params, ["Cotação", "Negociação", create.changes.html, "a@a.com,b@b.com", "c@c.com", "S"]);
	assert.deepEqual(f.writes[1].params, [2, 33, 3, 33]);
	assert.deepEqual(f.writes[2].params, [33, false, '["WHATSAPP","CALL"]', "[4]", "[5]", '["ATIVO","AMBOS"]', "[6]", 0]);
});

test("edits a Delphi model without rewriting the HTML or previous links and enables all four legacy locations", async t => {
	const f = fixture(t, { legacy: true });
	await f.send({ ...edit, expected: version(0) });
	assert.equal(f.writes[0].sql, "UPDATE config_mail SET ASSUNTO=? WHERE CODIGO=?");
	assert.equal(f.writes.length, 2);
	assert.deepEqual(f.writes[1].params, [33, true, '["INDIVIDUAL","CALL","WHATSAPP","CAMPAIGN"]', "[]", "[]", "[]", "[]", 0]);
});

test("modifies only the links added or revoked and clears presentation settings when requested", async t => {
	const f = fixture(t);
	await f.send({ ...edit, changes: { ...edit.changes, userIds: [3, 4], active: false, editable: false, locations: [], bcc: [], attachments: "" } });
	assert.deepEqual(f.writes[0].params, [edit.changes.subject, "", "N", 33]);
	assert.deepEqual(f.writes[1].params, [4, 33]);
	assert.deepEqual(f.writes[2].params, [33, 11]);
	assert.deepEqual(f.writes[3].params, [false, "[]", null, null, null, null, 0, 33, 2]);
	assert.deepEqual(f.writes[4], { sql: "DELETE FROM crm_email_template_attachments WHERE template_id=?", params: [33] });
});

test("delegated editor can change subject and body only, without resetting access, locations or attachment parts", async t => {
	const f = fixture(t, { role: "RECEP" });
	await f.send({ ...edit, changes: { subject: "Oferta", html: "<b>Olá!</b>" } });
	assert.deepEqual(f.writes[0].params, ["Oferta", "<b>Olá!</b>", 33]);
	assert.deepEqual(f.writes[1].params, [null, null, null, null, null, null, null, 33, 2]);
	assert.equal(f.writes.length, 2);
	for (const input of [create, ...[{ editorIds: [1] }, { attachments: "" }, { active: true }, { description: "alterar" },
		{ userIds: [] }, { cc: [] }, { bcc: [] }, { editable: false }].map(change => ({ ...edit, changes: { ...edit.changes, ...change } }))])
		await assert.rejects(f.send(input), /FORBIDDEN/);
	assert.equal(f.writes.length, 2);
});

test("rechecks actor, references, template, legacy content and grants, web revision and transactional tables before writing", async t => {
	for (const [options, input, error] of [
		[{ inactive: true }, edit, /FORBIDDEN/], [{ role: "EXTERNO" }, edit, /FORBIDDEN/],
		[{ role: "ATIVO", editors: "[]" }, edit, /FORBIDDEN/], [{ role: "ATIVO", legacy: true }, edit, /FORBIDDEN/],
		[{ role: "AMBOS", editors: "invalid" }, edit, /UNAVAILABLE/], [{ missingUser: 6 }, create, /INVALID/],
		[{ missingSector: true }, create, /INVALID/], [{ missing: true }, edit, /NOT_FOUND/],
		[{ original: { ...original, html: "Alterado em outra sessão" } }, edit, /CHANGED/],
		[{ original: { ...original, editable: "N" } }, edit, /CHANGED/],
		[{ direct: [3] }, edit, /CHANGED/], [{ revision: 3 }, edit, /CHANGED/],
		[{ nonTransactional: "config_mail" }, edit, /INNODB/], [{ trigger: true }, create, /UNAVAILABLE/],
		[{ catalogSize: 500 }, create, /UNAVAILABLE/],
	]) {
		const f = fixture(t, options);
		await assert.rejects(f.send(input), error);
		assert.deepEqual(f.writes, []);
		assert.equal(f.controls.at(-1), "ROLLBACK");
	}
});

test("signed HTTP accepts the encrypted 4 MB case, isolates the larger budget and rejects replay or tampering", async t => {
	const f = fixture(t);
	const key = "test-only-tenant-key-with-more-than-32-bytes";
	const app = express();
	app.use(express.json({ limit: "20mb" }), createTenantTransactionsRouter(() => f.db, () => key));
	const server = app.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => server.close());
	const path = "/api/instances/fixture/transactions";
	const url = "http://127.0.0.1:" + server.address().port + path;
	const encrypted = "abc.def." + "Z".repeat(7_120_000);
	const body = JSON.stringify({ ...create, changes: { ...create.changes, attachments: encrypted } });
	const timestamp = String(Date.now()), nonce = randomUUID();
	const signature = createHmac("sha256", key).update([timestamp, nonce, path, body].join("\n")).digest("hex");
	const post = payload => fetch(url, { method: "POST", body: payload, headers: {
		"Content-Type": "application/json", "x-tenant-timestamp": timestamp, "x-tenant-nonce": nonce, "x-tenant-signature": signature,
	} });
	assert.equal((await post(JSON.stringify(edit))).status, 401);
	assert.equal((await post(JSON.stringify({ operation: "crm.user.emailProfile", large: "a".repeat(132000) }))).status, 413);
	const response = await post(body);
	assert.equal(response.status, 200);
	assert.deepEqual(await response.json(), { data: { id: 33 } });
	const parts = f.writes.filter(w => w.sql.startsWith("INSERT INTO crm_email_template_attachments"));
	assert.equal(parts.length, 14);
	assert.equal(f.writes[2].params.at(-1), parts.length);
	assert.ok(parts.every(({ params }, index) => params[0] === 33 && params[1] === index && params[2].length <= 524288));
	assert.equal(parts.map(({ params }) => params[2]).join(""), encrypted);
	assert.equal((await post(body)).status, 409);
	assert.equal(f.events.length, 1);
	assert.equal(f.events[0].outcome, "COMMITTED");
	assert.doesNotMatch(JSON.stringify(f.events), /abc.def|<b>|Cotação/);
	await assert.rejects(f.db.transaction("fixture", "other", ["operadores"], tx => tx.execute("SELECT ?", [encrypted])), /BYTE_LIMIT/);
});

test("a failed chunk or changed revision rolls back the entire template including its direct links", async t => {
	const f = fixture(t, { failPart: 1 });
	await assert.rejects(f.send({ ...create, changes: { ...create.changes, attachments: "z".repeat(600000) } }), /QUERY_FAILED/);
	assert.equal(f.controls.at(-1), "ROLLBACK");
	assert.doesNotMatch(JSON.stringify(f.events), /private|zzzz/);
	const stale = fixture(t, { missAck: "UPDATE crm_email_templates" });
	await assert.rejects(stale.send(edit), /CHANGED/);
	assert.equal(stale.controls.at(-1), "ROLLBACK");
	const orphan = fixture(t, { orphan: true });
	await assert.rejects(orphan.send(create), /UNAVAILABLE/);
	assert.equal(orphan.writes.length, 1);
	assert.equal(orphan.controls.at(-1), "ROLLBACK");
});
