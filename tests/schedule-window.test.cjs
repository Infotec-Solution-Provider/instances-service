const { test } = require("node:test");
const assert = require("node:assert/strict");
const { createHmac, randomUUID } = require("node:crypto");
const { once } = require("node:events");
const express = require("express");
const { createTenantTransactionsRouter } = require("../dist/controllers/tenant-transactions.controller");
const {
	civilTime: time, enabledShifts, evaluateScheduleWindow, minute,
} = require("../dist/tenant-database/schedule-window-rules");
const {
	parseWindowCommand, parseBatchWindowCommand, scheduleWindowEnabled, withWindowTables, windowTables,
	previewScheduleWindow, previewBatchWindow, requireGeneratedBatchWindow, requirePersistedScheduleWindow, writeWhatsappSchedule,
} = require("../dist/tenant-database/schedule-window");
const { createSchedule } = require("../dist/tenant-database/schedule-create");
const { finishV2Tables } = require("../dist/telephony-finish-v2/finish");

const preview = {
	operation: "crm.schedule.window", actorId: 5, operatorId: 5, customerId: 7,
	scheduledAt: "2026-12-15T09:00:00",
};
const whatsapp = {
	operation: "crm.schedule.whatsapp", operatorId: 5, customerId: 7, scheduleId: 11,
	scheduledAt: "2026-12-15T10:00:00", expectedCompleted: false,
	expectedOperatorId: 5, expectedScheduledAt: "2026-12-14T10:00:00",
};
const batch = {
	operation: "crm.schedule.batchWindow", actorId: 1, operatorId: 5, customerIds: [7, 8, 9],
	scheduledAt: "2026-12-15T10:00:00",
};
const hours = {
	HORARIO_1: "SIM", ENTRADA_1: "09:00:00", SAIDA_1: "12:00:00",
	HORARIO_2: "SIM", ENTRADA_2: "13:00:00", SAIDA_2: "18:00:00",
	HORARIO_3: "NAO", ENTRADA_3: "18:00:00", SAIDA_3: "20:00:00",
};
function probe(requested, changes = {}) {
	return evaluateScheduleWindow({
		requested: time(requested), now: time("2026-12-15T08:45:00"),
		shifts: enabledShifts(hours), offsetHours: -1,
		appointments: [], holidays: new Set(), dailyLimit: 0, maxDays: 0,
		saturday: false, sunday: false, ...changes,
	});
}

test("a dedicated window skips busy time, including off-grid slots, in both civil clocks", () => {
	const appointments = ["10:00", "10:15"].map(value => time("2026-12-15T" + value + ":00"));
	assert.deepEqual(probe(preview.scheduledAt, { appointments }), {
		enabled: true, allowed: false, reason: "CUSTOMER_HOURS", offsetHours: -1,
		customerAt: "2026-12-15T08:00:00", nextAt: "2026-12-15T10:30:00",
		nextCustomerAt: "2026-12-15T09:30:00",
	});
	const busy = { appointments: [time("2026-12-15T10:07:00")] };
	assert.equal(probe("2026-12-15T10:00:00", busy).reason, "OCCUPIED");
	assert.equal(probe("2026-12-15T10:07:00", busy).nextAt, "2026-12-15T10:22:00");
	assert.equal(probe("2026-12-15T10:22:00", busy).allowed, true);
	assert.equal(probe("2026-12-15T12:00:00").nextAt, "2026-12-15T14:00:00");
	assert.equal(probe("2026-12-15T14:00:00").allowed, true);
	assert.equal(probe("2026-12-15T18:00:00").reason, "OPERATOR_HOURS");
	assert.equal(probe("2026-12-15T19:00:00", { shifts: enabledShifts({ ...hours, HORARIO_3: "SIM" }) }).allowed, true);
});

test("CRM calls may share an exact start, without bypassing nearby appointments or daily limits", () => {
	const start = "2026-12-15T10:15:00";
	const at = time(start);
	const shared = { allowSharedStart: true, appointments: [at, at] };
	const result = probe(start, shared);
	assert.equal(result.allowed, true);
	assert.equal(result.nextAt, null);
	assert.equal(probe(start, { ...shared, dailyLimit: 2 }).reason, "DAILY_LIMIT");
	assert.equal(probe(start, { ...shared, dailyLimit: 3 }).allowed, true);
	assert.equal(probe(start, { ...shared, dailyLimit: 3, batch: { offsets: [0], count: 2 } }).reason, "DAILY_LIMIT");
	assert.equal(probe(start, { ...shared, allowSharedStart: false }).reason, "OCCUPIED");
	for (const direction of [-1, 1]) {
		for (const delta of [1000, 15 * minute - 1000, 15 * minute]) {
			const appointments = [at, at + direction * delta, at];
			assert.equal(probe(start, { ...shared, appointments }).reason, delta < 15 * minute ? "OCCUPIED" : null);
		}
	}
	assert.equal(probe("2026-12-15T10:10:00", shared).nextAt, start);
	assert.equal(probe("2026-12-15T10:16:00", shared).nextAt, "2026-12-15T10:30:00");
	// Skipping equal starts on one probe must not permanently discard them for later probes.
	assert.equal(probe(start, { ...shared, appointments: [at, at + minute] }).nextAt, "2026-12-15T10:31:00");
});

test("a missing UF or shift never implies a zero offset or an always-open office", () => {
	assert.equal(probe(preview.scheduledAt, { offsetHours: 0 }).allowed, true);
	const unknown = probe(preview.scheduledAt, { offsetHours: null });
	assert.equal(unknown.reason, "MISSING_TIME_ZONE");
	assert.equal(unknown.customerAt, null);
	assert.equal(unknown.nextAt, null);
	assert.equal(probe(preview.scheduledAt, { shifts: [] }).reason, "MISSING_SHIFT");
	assert.equal(probe(preview.scheduledAt, { offsetHours: 12 }).nextAt, null);
	assert.deepEqual(enabledShifts({ ...hours, HORARIO_2: "NAO" }), [{ start: 9 * 60 * minute, end: 12 * 60 * minute }]);
});

test("handles overnight shifts and checks the customer holiday even when the CRM date differs", () => {
	const shifts = enabledShifts({ HORARIO_1: "SIM", ENTRADA_1: "21:00:00", SAIDA_1: "03:00:00" });
	const result = probe("2026-12-16T00:30:00", { shifts, holidays: new Set(["2026-12-15"]) });
	assert.equal(result.customerAt, "2026-12-15T23:30:00");
	assert.equal(result.reason, "HOLIDAY");
	assert.equal(result.nextAt, "2026-12-16T01:00:00");
	assert.equal(probe("2026-12-15T23:45:00", { shifts, offsetHours: 1,
		appointments: [time("2026-12-15T23:51:00")] }).nextAt, "2026-12-16T00:06:00");
	assert.equal(probe("2026-12-16T00:00:00", { shifts, offsetHours: 0, allowSharedStart: true,
		appointments: [time("2026-12-15T23:51:00")] }).nextAt, "2026-12-16T00:06:00");
});

test("respects weekends, holidays, past times, horizons and the configured daily cap", () => {
	assert.equal(probe("2026-12-14T11:00:00").reason, "PAST");
	assert.equal(probe("2026-12-15T10:00:00", { now: time("2026-12-15T10:00:00") }).nextAt, "2026-12-15T10:01:00");
	assert.equal(probe("2026-12-19T11:00:00", { holidays: new Set(["2026-12-21"]) }).nextAt, "2026-12-22T10:00:00");
	assert.equal(probe("2026-12-19T11:00:00", { saturday: true }).allowed, true);
	assert.equal(probe("2026-12-20T11:00:00", { sunday: true }).allowed, true);
	const full = { appointments: [time("2026-12-15T14:00:00")], dailyLimit: 1 };
	assert.equal(probe("2026-12-15T11:00:00", full).reason, "DAILY_LIMIT");
	assert.equal(probe("2026-12-15T11:00:00", full).nextAt, "2026-12-16T10:00:00");
	assert.equal(probe("2026-12-15T11:00:00", { ...full, maxDays: 1 }).nextAt, null);
	assert.equal(probe("2026-12-17T11:00:00", { maxDays: 1 }).reason, "DAY_LIMIT");
	assert.equal(probe("9999-12-31T23:59:00", { offsetHours: 1 }).reason, "DAY_LIMIT");
	assert.equal(probe("9999-12-31T23:59:00", { offsetHours: 1 }).customerAt, null);
});

test("a batch requires all the civil clocks and counts every recipient against the daily limit", () => {
	const group = { offsets: [-2, -1, 0], count: 3 };
	const changes = { batch: group, dailyLimit: 3 };
	assert.equal(probe(batch.scheduledAt, changes).nextAt, "2026-12-15T11:00:00");
	assert.equal(probe("2026-12-15T11:00:00", changes).allowed, true);
	assert.equal(probe("2026-12-15T14:00:00", changes).nextAt, "2026-12-15T15:00:00");
	const occupied = { ...changes, appointments: [time("2026-12-15T11:00:00")] };
	assert.equal(probe("2026-12-15T11:00:00", occupied).reason, "DAILY_LIMIT");
	assert.equal(probe("2026-12-15T11:00:00", occupied).nextAt, "2026-12-16T11:00:00");
	assert.equal(probe("2026-12-15T11:00:00", { ...occupied, dailyLimit: 4 }).nextAt, "2026-12-15T11:15:00");
	assert.equal(probe("2026-12-15T11:00:00", { ...changes, dailyLimit: 2 }).nextAt, null);
	const shifts = enabledShifts({ HORARIO_1: "SIM", ENTRADA_1: "20:00:00", SAIDA_1: "04:00:00" });
	const midnight = { batch: { offsets: [-1, 0, 1], count: 3 }, shifts, holidays: new Set(["2026-12-16"]) };
	assert.equal(probe("2026-12-15T23:00:00", midnight).reason, "HOLIDAY");
	assert.equal(probe("2026-12-15T23:00:00", midnight).nextAt, "2026-12-17T01:00:00");
});

function activate(t) {
	for (const [key, value] of Object.entries({
		ADMIN_ENVIRONMENT: "homolog", SCHEDULE_WINDOW_ENABLED_INSTANCES: "infotec, suprimaxxi",
		G02_ENABLED_INSTANCES: "",
	})) {
		const original = process.env[key];
		process.env[key] = value;
		t.after(() => { if (original == null) delete process.env[key]; else process.env[key] = original; });
	}
}

test("activation requires homolog and the allowlisted company, with strict command shapes", t => {
	activate(t);
	assert.equal(scheduleWindowEnabled("infotec"), true);
	assert.equal(scheduleWindowEnabled("suprimaxxi"), true);
	assert.equal(scheduleWindowEnabled("third"), false);
	const tables = withWindowTables("infotec", [...finishV2Tables, "fones_campanha_cli"], true);
	assert.equal(tables.length, 35);
	assert.equal(tables.includes("uf"), false);
	assert.ok(windowTables.every(table => tables.includes(table)));
	process.env.ADMIN_ENVIRONMENT = "production";
	assert.equal(scheduleWindowEnabled("infotec"), false);
	for (const change of [{ scheduledAt: "2026-02-29T14:30:00" }, { scheduledAt: preview.scheduledAt + "Z" },
		{ actorId: "7" }, { customerId: null }, { sql: "SELECT 1" }, { expectedCompleted: true }, { tenant: "xyz" }]) {
		assert.throws(() => parseWindowCommand({ ...preview, ...change }), { code: "TENANT_TRANSACTION_INVALID_REQUEST" });
	}
	for (const change of [{ expectedCompleted: 0 }, { expectedScheduledAt: undefined }, { expectedOperatorId: undefined },
		{ expectedOperatorId: "5" }, { expectedScheduledAt: "2026-02-29T10:00:00" }]) {
		assert.throws(() => parseWindowCommand({ ...whatsapp, ...change }), { code: "TENANT_TRANSACTION_INVALID_REQUEST" });
	}
	assert.equal(parseWindowCommand({ ...whatsapp, expectedOperatorId: null, expectedScheduledAt: null }).expectedScheduledAt, null);
});

test("batch previews require an active administrator and 1 to 2000 unique positive IDs", async t => {
	activate(t);
	const full = Array.from({ length: 2000 }, (_, i) => i + 1);
	assert.equal(parseBatchWindowCommand({ ...batch, customerIds: full }).customerIds.length, 2000);
	for (const change of [{ operatorId: 0 }, { actorId: null }, { operatorId: -2 }, { customerIds: [] },
		{ customerIds: [0] }, { customerIds: [1, 1] }, { customerIds: ["7"] }, { customerIds: [...full, 2001] },
		{ scheduledAt: "2026-12-15 10:00:00" }, { sql: "SELECT 1" }]) {
		assert.throws(() => parseBatchWindowCommand({ ...batch, ...change }), { code: "TENANT_TRANSACTION_INVALID_REQUEST" });
	}
	await assert.rejects(previewBatchWindow(repository().tx, batch), { code: "TENANT_SCHEDULE_WINDOW_FORBIDDEN" });
});

test("generated batches exclude actual keys even with gaps and reject ambiguous or inconsistent rows", async t => {
	activate(t);
	const source = repository({ role: "ADMIN" });
	const scheduledAt = "2026-12-15 11:00:00";
	const rows = [4, 7, 11].map((CODIGO, index) => ({
		CODIGO, CLIENTE: batch.customerIds[index], OPERADOR: 5, CONCLUIDO: "NAO", scheduledAt,
	}));
	const tx = { tenant: "infotec", execute(sql, params) {
		if (sql.startsWith("SELECT CODIGO,CLIENTE,OPERADOR")) return rows;
		if (sql.includes("AS geoOffset FROM clientes cli")) return [-1, -2, -1].map(geoOffset => ({ geoOffset }));
		return source.tx.execute(sql, params);
	} };
	assert.deepEqual(await previewBatchWindow(tx, batch), {
		enabled: true, allowed: false, reason: "CUSTOMER_HOURS", nextAt: "2026-12-15T11:00:00", offsets: [-2, -1],
	});
	const verify = (firstId = 4, count = 3) => requireGeneratedBatchWindow(tx, 1, [1, scheduledAt, 5], firstId, count);
	await verify();
	assert.ok(source.log.some(({ sql, args }) => sql.includes("CODIGO NOT IN (?,?,?)") &&
		sql.endsWith("LOCK IN SHARE MODE") && args.slice(-3).join() === "4,7,11"));
	const blocked = { code: "TENANT_SCHEDULE_WINDOW_BLOCKED" };
	await assert.rejects(verify(5), blocked);
	await assert.rejects(verify(4, 2), blocked);
	rows[1].OPERADOR = 7;
	await assert.rejects(verify(), blocked);
	rows[1].OPERADOR = 5;
	rows[1].scheduledAt = "2026-12-15 11:01:00";
	await assert.rejects(verify(), blocked);
});

function repository(options = {}) {
	const log = [];
	const tx = {
		tenant: "infotec",
		async execute(sql, args = []) {
			log.push({ sql, args });
			if (sql.includes("information_schema.TRIGGERS")) return [];
			if (sql.includes("TABLE_NAME='telephony_finish_policy'")) return [];
			if (sql.includes("information_schema.TABLES") && sql.includes("crm_repurchase_settings")) return [];
			if (sql.includes("information_schema.TABLES") && args[0] === "homolog_p03_crm_schedule_temporary") return [];
			if (sql.startsWith("SELECT NIVEL FROM operadores")) return [{ NIVEL: options.role ?? "ATIVO" }];
			if (sql.startsWith("SELECT OPERADOR,OPERADOR_LIGACAO")) return options.completed
				? [{ OPERADOR: 0, OPERADOR_LIGACAO: 5, CONCLUIDO: "SIM" }] : options.own ? [{ OPERADOR: 5, CONCLUIDO: "NAO" }] : [];
			if (sql.includes("information_schema.TABLES")) return [{ ENGINE: "InnoDB" }];
			if (sql.startsWith("SELECT schedule_id FROM homolog_p03_telephony_queue_reservations")) return options.claim ? [{ schedule_id: 11 }] : [];
			if (sql.startsWith("SELECT CODIGO FROM operadores")) return sql.includes("AGENDAMENTO_SUPERVISOR") && !options.delegate ? [] : [{ CODIGO: 5 }];
			if (sql.includes("AS geoOffset FROM clientes cli")) return options.inactive ? [] : [{ geoOffset: -1 }];
			if (sql.startsWith("SELECT h.*")) return [hours];
			if (sql.startsWith("SELECT AGENDA_SABADO")) return [{ crmNow: "2026-12-15 08:45:00" }];
			if (sql.startsWith("SELECT CAST(DATA AS CHAR)")) return [];
			if (sql.startsWith("SELECT CAST(DT_AGENDAMENTO")) return options.busyAt ? [{ at: options.busyAt }] : [];
			if (sql.includes("COLUMN_NAME='LIMITE_DIARIO_AGENDAMENTO'")) return options.individualLimit ? [{ COLUMN_NAME: "limite_diario_agendamento" }] : [];
			if (sql.startsWith("SELECT CODIGO AS id,LIMITE_DIARIO_AGENDAMENTO")) return [{ id: 5, max: options.individualLimit }];
			if (sql.startsWith("SELECT OPERADOR AS id, DATE_FORMAT")) return options.individualCounts ?? [];
			if (sql.startsWith("SELECT CLIENTE,OPERADOR,CAST")) return [{ CLIENTE: 7, OPERADOR: 5, scheduledAt: "2026-12-15 10:00:00" }];
			if (sql.startsWith("SELECT CODIGO,OPERADOR,CAMPANHA")) return [
				{ CODIGO: 11, CAMPANHA: 3, OPERADOR: options.blank ? null : 5, CONCLUIDO: options.completed ? "SIM" : "NAO",
					ORDEM: 5, scheduledAt: options.blank ? null : "2026-12-14 10:00:00" },
			];
			if (sql.startsWith("SELECT CODIGO,ATIVO,NIVEL")) return [{ CODIGO: 5, ATIVO: "SIM", NIVEL: "ADMIN" }];
			if (sql.startsWith("SELECT ATIVO,AREA1")) return [{ ATIVO: "SIM" }];
			if (sql.startsWith("SELECT CODIGO FROM campanhas_clientes WHERE CODIGO=? FOR UPDATE")) return [{ CODIGO: 11 }];
			if (sql.startsWith("SELECT CODIGO FROM campanhas_clientes WHERE CLIENTE")) return [];
			if (sql.startsWith("SELECT CODIGO FROM campanhas WHERE")) return [{ CODIGO: 3 }];
			if (sql.startsWith("UPDATE campanhas_clientes") || sql.startsWith("INSERT INTO telephony_schedule_edits")) return { affectedRows: 1 };
			if (sql.startsWith("INSERT INTO campanhas_clientes")) return { affectedRows: 1, insertId: 12 };
			throw new Error(sql);
		},
	};
	return { log, tx };
}

test("a preview checks the active customer and restricts alternate operators and schedule exclusion", async t => {
	activate(t);
	const forbidden = { code: "TENANT_SCHEDULE_WINDOW_FORBIDDEN" };
	await assert.rejects(previewScheduleWindow(repository({ inactive: true }).tx, preview), forbidden);
	const target = { ...preview, operatorId: 8 };
	await assert.rejects(previewScheduleWindow(repository().tx, target), forbidden);
	await assert.rejects(previewScheduleWindow(repository({ own: true }).tx, { ...target, scheduleId: 11 }), forbidden);
	await assert.rejects(previewScheduleWindow(repository({ delegate: true }).tx, { ...target, scheduleId: 11 }), forbidden);
	const delegate = repository({ own: true, delegate: true });
	assert.equal((await previewScheduleWindow(delegate.tx, { ...target, scheduleId: 11 })).reason, "CUSTOMER_HOURS");
	assert.ok(delegate.log.some(({ sql, args }) => sql.includes("CODIGO<>?") && args.at(-1) === 11 && args[0] === 8));
	assert.equal((await previewScheduleWindow(repository({ role: "ADMIN" }).tx, { ...target, operatorId: 0 })).reason, "MISSING_SHIFT");
	const historical = { completed: true, delegate: true };
	await assert.rejects(previewScheduleWindow(repository(historical).tx, { ...target, scheduleId: 11 }), forbidden);
	const active = repository({ ...historical, claim: true });
	assert.equal((await previewScheduleWindow(active.tx, { ...target, scheduleId: 11 })).reason, "CUSTOMER_HOURS");
});

test("the individual daily limit counts completed schedules without making their time unavailable", async t => {
	activate(t);
	const { tx, log } = repository({
		role: "ADMIN", individualLimit: 2, individualCounts: [{ id: 5, date: "2026-12-15", amount: 2 }],
	});
	const time = { ...preview, scheduledAt: "2026-12-15T11:00:00" };
	const result = await previewScheduleWindow(tx, time);
	assert.equal(result.reason, "DAILY_LIMIT");
	assert.match(result.nextAt, /^2026-12-16T/);
	await assert.rejects(requirePersistedScheduleWindow(tx, 11), { code: "TENANT_SCHEDULE_WINDOW_BLOCKED" });
	assert.ok(log.some(({ sql, args }) => sql.startsWith("SELECT OPERADOR AS id, DATE_FORMAT") &&
		!sql.includes("CONCLUIDO") && args.at(-1) === 11 && sql.endsWith("LOCK IN SHARE MODE")));
});

test("individual previews, suggestions and writes accept a shared start for different customers", async t => {
	activate(t);
	const { tx } = repository({ busyAt: "2026-12-15 10:00:00" });
	const at = { ...preview, scheduledAt: whatsapp.scheduledAt };
	assert.equal((await previewScheduleWindow(tx, preview)).nextAt, at.scheduledAt);
	assert.equal((await previewScheduleWindow(tx, at)).allowed, true);
	await createSchedule(tx, { ...at, campaignId: 3 });
	await requirePersistedScheduleWindow(tx, 11);
	await writeWhatsappSchedule(tx, whatsapp);
});

test("writes check the selected operator again, excluding exactly the schedule being edited", async t => {
	activate(t);
	const state = {};
	const { log, tx } = repository(state);
	const at = { ...preview, scheduledAt: whatsapp.scheduledAt };
	assert.equal((await previewScheduleWindow(tx, at)).allowed, true);
	state.busyAt = "2026-12-15 10:05:00";
	const blocked = { code: "TENANT_SCHEDULE_WINDOW_BLOCKED", outcome: "NOT_COMMITTED" };
	await assert.rejects(createSchedule(tx, { ...at, campaignId: 3 }), blocked);
	await assert.rejects(requirePersistedScheduleWindow(tx, 11), blocked);
	await assert.rejects(writeWhatsappSchedule(tx, whatsapp), blocked);
	assert.ok(log.some(({ sql, args }) => sql.includes("CODIGO<>?") && sql.endsWith("LOCK IN SHARE MODE") && args.at(-1) === 11));
	assert.ok(!log.some(({ sql }) => /^(INSERT|UPDATE)/.test(sql)));
});

test("WhatsApp uses the existing pending row or reuses the concluded campaign once", async t => {
	activate(t);
	const pending = repository();
	assert.deepEqual(await writeWhatsappSchedule(pending.tx, whatsapp), { scheduleId: 11 });
	const writes = pending.log.filter(({ sql }) => /^(INSERT|UPDATE)/.test(sql));
	assert.equal(writes.length, 1);
	assert.ok(writes[0].sql.startsWith("UPDATE campanhas_clientes"));
	const completed = repository({ completed: true });
	await assert.rejects(writeWhatsappSchedule(completed.tx, whatsapp), { code: "TENANT_SCHEDULE_WINDOW_CHANGED" });
	assert.deepEqual(await writeWhatsappSchedule(completed.tx, { ...whatsapp, expectedCompleted: true }), { scheduleId: 12 });
	assert.ok(completed.log.at(-1).sql.startsWith("INSERT INTO campanhas_clientes"));
	assert.equal(completed.log.at(-1).args[1], 3);
});

test("WhatsApp compares both snapshot fields under lock and distinguishes a null owner from a public one", async t => {
	activate(t);
	const pending = repository(), blank = repository({ blank: true });
	const changed = { code: "TENANT_SCHEDULE_WINDOW_CHANGED" };
	for (const change of [{ expectedOperatorId: 9 }, { expectedOperatorId: null },
		{ expectedScheduledAt: null }, { expectedScheduledAt: "2026-12-15T09:15:00" }]) {
		await assert.rejects(writeWhatsappSchedule(pending.tx, { ...whatsapp, ...change }), changed);
	}
	assert.ok(pending.log.some(({ sql }) => sql.includes("CAST(DT_AGENDAMENTO AS CHAR)") && sql.endsWith("FOR UPDATE")));
	assert.ok(!pending.log.some(({ sql }) => /^(INSERT|UPDATE)/.test(sql)));
	const snapshot = { ...whatsapp, expectedScheduledAt: null, expectedOperatorId: null };
	await assert.rejects(writeWhatsappSchedule(blank.tx, { ...snapshot, expectedOperatorId: 0 }), changed);
	assert.deepEqual(await writeWhatsappSchedule(blank.tx, snapshot), { scheduleId: 11 });
});

test("signed preview, WhatsApp and monitor edit share the same slot policy and failure contract", async t => {
	activate(t);
	const state = {};
	const { log, tx } = repository(state);
	const app = express();
	const key = randomUUID();
	app.use(express.json(), createTenantTransactionsRouter(() => ({
		async transaction(tenant, _operation, tables, callback) {
			assert.equal(tenant, "infotec");
			assert.ok(windowTables.every(table => tables.includes(table)));
			return callback(tx);
		},
	}), () => key));
	const server = app.listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => { server.closeAllConnections(); server.close(); });
	async function send(command, signed = true) {
		const timestamp = String(Date.now()), nonce = randomUUID();
		const body = JSON.stringify(command), path = "/api/instances/infotec/transactions";
		const signature = createHmac("sha256", key).update([timestamp, nonce, path, body].join("\n")).digest("hex");
		const response = await fetch("http://127.0.0.1:" + server.address().port + path, {
			method: "POST", body, headers: { "content-type": "application/json", "x-tenant-timestamp": timestamp,
				"x-tenant-nonce": nonce, "x-tenant-signature": signed ? signature : "" },
		});
		return { status: response.status, body: await response.json() };
	}
	assert.equal((await send(preview, false)).status, 401);
	assert.equal(log.length, 0);
	assert.equal((await send(preview)).body.data.nextAt, "2026-12-15T10:00:00");
	assert.equal((await send(whatsapp)).body.data.scheduleId, 11);
	state.busyAt = "2026-12-15 10:05:00";
	const blocked = { status: 409, body: { code: "TENANT_SCHEDULE_WINDOW_BLOCKED", outcome: "NOT_COMMITTED" } };
	assert.deepEqual(await send(whatsapp), blocked);
	assert.deepEqual(await send({
		operation: "telephony.schedule.edit",
		tables: ["campanhas_clientes", "telephony_schedule_edits", "clientes", "operadores"],
		statements: [
			{ sql: "UPDATE campanhas_clientes SET OPERADOR = ? WHERE CODIGO = ?", params: [5, 11], expectAffectedRows: 1 },
			{ sql: "INSERT INTO telephony_schedule_edits (operation_id, request_hash, schedule_id) VALUES (?,?,?)",
				params: ["op", "hash", 11], expectAffectedRows: 1 },
		],
	}), blocked);
	assert.ok(!log.some(({ sql }) => sql.startsWith("INSERT INTO telephony_schedule_edits")));
	assert.deepEqual(await send({
		operation: "telephony.schedule.finish", scheduleId: 11,
		tables: ["campanhas_clientes", "historico_cli", "telephony_schedule_finishes", "resultados", "operadores"],
		statements: [
			{ sql: "UPDATE campanhas_clientes SET RESULTADO=?,DT_AGENDAMENTO=? WHERE CODIGO=? AND EXISTS (SELECT 1 FROM resultados r WHERE r.CODIGO=? AND r.COD_ACAO <=> ?)",
				params: [9, "2026-12-15 10:00:00", 11, 9, 2], expectAffectedRows: 1 },
			{ sql: "INSERT INTO historico_cli (CLIENTE,CC_CODIGO) VALUES (?,?)", params: [7, 11], expectAffectedRows: 1 },
			{ sql: "INSERT INTO telephony_schedule_finishes (operation_id) VALUES (?)", params: ["fixture-op"], expectAffectedRows: 1 },
		],
	}), blocked);
	assert.ok(!log.some(({ sql }) => sql.startsWith("INSERT INTO historico_cli")));
	process.env.ADMIN_ENVIRONMENT = "production";
	assert.equal((await send(preview)).body.data.enabled, false);
	assert.equal((await send(batch)).body.data.enabled, false);
	assert.equal((await send(whatsapp)).status, 403);
});
