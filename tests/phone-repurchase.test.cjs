const test = require("node:test");
const assert = require("node:assert/strict");
const { prepareLegacyRepurchase } = require("../dist/telephony-finish-v2/legacy-repurchase");
const { finishTelephonyV2 } = require("../dist/telephony-finish-v2/finish");
const { parseFinishCommand } = require("../dist/telephony-finish-v2/contract");
const { reservedLegacyFinishUpdate, createReservedLegacySuccessor } = require("../dist/telephony-runtime/reserved-queue-finish");

const operationId = "ba5d12ab-ea78-40d5-b3c6-bd005a74b302";
const today = "2026-03-30 14:30:00", pendingDate = "2026-04-01 10:00:00";
const original = { CODIGO: 7, CLIENTE: 3, CAMPANHA: 4, OPERADOR: 5, CONCLUIDO: "NAO", AGENDA: 0,
	FONE1: "11912345678", ORDEM: 20, crm_now: today };
const repurchase = { confirmed: true, reason: "Viagem" };

function fixture(t, policy = "REQUEST", role = "ATIVO") {
	const old = process.env.ADMIN_ENVIRONMENT;
	process.env.ADMIN_ENVIRONMENT = "homolog";
	t.after(() => { if (old === undefined) delete process.env.ADMIN_ENVIRONMENT; else process.env.ADMIN_ENVIRONMENT = old; });
	const writes = [];
	const tx = {
		tenant: "infotec", writes,
		async execute(sql, params) {
			if (sql.startsWith("SELECT cc.*, CAST(@")) return [original];
			if (sql.startsWith("SELECT cc.CODIGO FROM campanhas_clientes cc INNER JOIN")) {
				assert.deepEqual(params, [7, "NAO"]);
				assert.match(sql, /FOR UPDATE$/);
				return [{ CODIGO: 7 }];
			}
			if (sql.includes("information_schema.TABLES") && sql.includes("crm_repurchase_settings"))
				return [{ ENGINE: "InnoDB" }, { ENGINE: "InnoDB" }];
			if (sql.includes("FROM crm_repurchase_settings")) return [{ policy }];
			if (sql.includes("FROM operadores")) return [{ CODIGO: 5, NIVEL: role, SETOR: 1, ATIVO: "SIM", NOME: "Ana", LOGIN: "ana" }];
			if (sql.includes("FROM clientes")) return [{ CODIGO: 3, ATIVO: "SIM", purchase: "2026-03-01", DATA_ULT_COMPRA: "2026-03-01",
				PERIODO_RECOMPRA: 30, OPERADOR: 5, crmNow: today }];
			if (sql.includes("FROM telephony_finish_policy")) return [{ enabled: 1, sale_enabled: 1,
				exclusive_writer: 1, preflight_revision: "a".repeat(64) }];
			if (sql.includes("FROM telephony_operator_state")) return [{ state: "available" }];
			if (sql.includes("FROM resultados")) return [{ CODIGO: 9, COD_ACAO: 12, EVENDA: "SIM" }];
			if (sql.includes("FROM campanhas WHERE")) return [{ CODIGO: 4, NOME: "Clientes" }];
			if (sql.includes("FROM parametros")) return [{ BLOQUEAR_AGENDAMENTO_FORA_PERIODO_RECOMPRA: "S" }];
			if (sql.startsWith("SELECT DATE_FORMAT(@inpulse_crm_transfer_at")) return [{ crmNow: today }];
			if (sql.startsWith("SELECT *,CAST(DT_AGENDAMENTO") || sql.includes("FROM campanhas_clientes WHERE CODIGO=?")) return [original];
			if (/^(INSERT|UPDATE)/.test(sql)) {
				writes.push({ sql, params });
				return { affectedRows: 1, insertId: writes.length };
			}
			if (sql.startsWith("SELECT ")) return [];
			throw new Error(sql);
		},
	};
	return tx;
}

const edit = confirmation => ({
	operation: "telephony.schedule.edit", repurchase: confirmation,
	statements: [
		{ sql: "UPDATE campanhas_clientes cc INNER JOIN clientes c ON c.CODIGO=cc.CLIENTE SET cc.DT_AGENDAMENTO=? WHERE cc.CODIGO=? AND cc.CONCLUIDO=?",
			params: [pendingDate, 7, "NAO"] },
		{ sql: "INSERT INTO telephony_schedule_edits", params: [operationId, "hash", 7, 5, JSON.stringify(original), "{}"] },
	],
});

test("personal edits keep their original date in the receipt until a supervisor approves", async t => {
	const tx = fixture(t);
	await assert.rejects(prepareLegacyRepurchase(tx, edit(), false), { code: "TENANT_REPURCHASE_REQUEST" });
	assert.equal(tx.writes.length, 0);
	const batch = edit(repurchase);
	const request = await prepareLegacyRepurchase(tx, batch, false);
	assert.equal(request, 1);
	assert.equal(tx.writes.length, 1);
	assert.deepEqual(JSON.parse(batch.statements[1].params[5]), { ...original, repurchaseRequestId: 1 });
	assert.deepEqual(tx.writes[0].params.slice(12, 14), ["Viagem", "PENDING"]);
});

test("supervisor confirms once without leaving an edit pending", async t => {
	const tx = fixture(t, "REQUEST", "ADMIN");
	await assert.rejects(prepareLegacyRepurchase(tx, edit(), false), { code: "TENANT_REPURCHASE_CONFIRM" });
	assert.equal(await prepareLegacyRepurchase(tx, edit(repurchase), false), undefined);
	assert.deepEqual(tx.writes[0].params.slice(13, 15), ["APPROVED", 5]);
});

test("legacy automatic finish closes the original and retains compare-and-swap without writing the new date", async t => {
	const tx = fixture(t);
	const params = Array(33).fill(null);
	params[2] = "NAO"; params[3] = 5; params[7] = 1; params[8] = pendingDate; params[9] = 7; params[27] = 12;
	const update = { sql: reservedLegacyFinishUpdate.replace(" WHERE CODIGO", ",DT_AGENDAMENTO=? WHERE CODIGO"), params };
	const batch = { operation: "telephony.schedule.finish", repurchase, statements: [
		update, { sql: "INSERT INTO historico_cli", params: [null, null, today, today] },
		{ sql: "INSERT INTO telephony_schedule_finishes", params: [operationId, "hash", 7, 5] },
	] };
	assert.equal(await prepareLegacyRepurchase(tx, batch, false), 1);
	assert.equal(update.sql, reservedLegacyFinishUpdate);
	assert.equal(update.params.length, 32);
	assert.equal(update.params[2], "SIM");
	assert.equal(update.params[8], 7);
	assert.equal(JSON.parse(tx.writes[0].params.at(-1)).payload.automatic, true);
});

test("V2 sale, history and pending automatic return share a receipt without creating a new agenda row", async t => {
	const tx = fixture(t);
	const command = parseFinishCommand({ operationId, resultId: 9, observation: "Venda", repurchase,
		sale: { description: "Pedido", value: "10.00", paymentMethod: "Pix", proposalIds: [] } });
	const receipt = await finishTelephonyV2(tx, { operation: "telephony.schedule.finish.v2", actorId: 5, scheduleId: 7, command });
	assert.ok(receipt.saleId && receipt.historyId && receipt.repurchaseRequestId);
	assert.equal(receipt.successorScheduleId, null);
	assert.equal(tx.writes.some(w => /^INSERT INTO campanhas_clientes\b/.test(w.sql)), false);
	const pending = tx.writes[receipt.repurchaseRequestId - 1];
	assert.equal(pending.params[10], "2026-04-06 14:30:00");
	assert.equal(JSON.parse(pending.params.at(-1)).payload.automatic, true);
	assert.deepEqual(JSON.parse(tx.writes.find(w => w.sql.includes("telephony_finish_operations")).params[4]), receipt);
});

test("pending V2 returns keep the public owner when loyalty runs out", async t => {
	const tx = fixture(t);
	const execute = tx.execute;
	tx.execute = async (sql, params) => {
		if (sql.includes("FROM parametros")) return [{ FIDELIZACAO_ZERO: "SIM" }];
		if (sql.startsWith("SELECT QTDE_FIDELIZAR,OPERADOR_CRIACAO")) return [{ QTDE_FIDELIZAR: 0, OPERADOR_CRIACAO: 5 }];
		return execute(sql, params);
	};
	const command = parseFinishCommand({ operationId, resultId: 9, observation: "Venda", repurchase,
		sale: { description: "Pedido", value: "10.00", paymentMethod: "Pix", proposalIds: [] } });
	const receipt = await finishTelephonyV2(tx, { operation: "telephony.schedule.finish.v2", actorId: 5, scheduleId: 7, command });
	const pending = tx.writes[receipt.repurchaseRequestId - 1];
	assert.equal(pending.params[5], 0);
	assert.equal(JSON.parse(pending.params.at(-1)).payload.FIDELIZA, null);
});

test("reserved calls require a decision even for a sale with an automatic date", async t => {
	const tx = fixture(t);
	const reserved = { id: "bb4bf348-34ed-488d-a588-eccd44c87f79", actorId: 5 };
	await assert.rejects(createReservedLegacySuccessor(tx, reserved, original, 9, today, operationId), { code: "TENANT_REPURCHASE_REQUEST" });
	assert.deepEqual(await createReservedLegacySuccessor(tx, reserved, original, 9, today, operationId, repurchase), { repurchaseRequestId: 1 });
	assert.equal(tx.writes.length, 1);
	assert.equal(tx.writes[0].params[0], "PHONE");
	assert.equal(JSON.parse(tx.writes[0].params.at(-1)).payload.automatic, true);
});
