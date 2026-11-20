import { createHash } from "node:crypto";
import { TenantDatabaseError } from "./error";
import type { TenantTransaction } from "./transaction";

export const manualAttendanceTables = [
	"crm_manual_attendance_operations",
	"crm_manual_attendance_results",
	"operadores",
	"clientes",
	"campanhas",
	"resultados",
	"campanhas_clientes",
	"historico_cli",
];

export async function readManualAttendance(
	tx: TenantTransaction,
	value: unknown,
) {
	const fail = (): never => {
		throw new TenantDatabaseError("TENANT_MANUAL_ATTENDANCE_FORBIDDEN");
	};
	if (!value || typeof value !== "object" || Array.isArray(value))
		return fail();
	const input = value as Record<string, unknown>;
	if (
		Object.keys(input).some(
			(k) =>
				![
					"operation",
					"action",
					"actorId",
					"customerId",
					"operationId",
				].includes(k),
		) ||
		input["operation"] !== "crm.attendance.manual.read" ||
		!["options", "receipt"].includes(String(input["action"]))
	)
		return fail();
	if (
		![input["actorId"], input["customerId"]].every(
			(n) =>
				typeof n === "number" &&
				Number.isSafeInteger(n) &&
				n > 0 &&
				n <= 2147483647,
		)
	)
		return fail();
	if (
		input["action"] === "receipt" &&
		(typeof input["operationId"] !== "string" ||
			!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
				input["operationId"],
			))
	)
		return fail();
	if (input["action"] === "options" && input["operationId"] !== undefined)
		return fail();
	const actor = (
		await tx.execute<Record<string, unknown>[]>(
			`SELECT ATIVO,NIVEL,${tx.tenant === "nunes" ? "SETOR" : "NULL AS SETOR"} FROM operadores WHERE CODIGO=?`,
			[input["actorId"]],
		)
	)[0];
	if (!actor || actor["ATIVO"] !== "SIM" || actor["NIVEL"] !== "ADMIN")
		return fail();
	const customer = (
		await tx.execute<Record<string, unknown>[]>(
			`SELECT CODIGO,${tx.tenant === "nunes" ? "SETOR" : "NULL AS SETOR"} FROM clientes WHERE CODIGO=?`,
			[input["customerId"]],
		)
	)[0];
	if (
		!customer ||
		(tx.tenant === "nunes" &&
			(Number(actor["SETOR"]) < 1 ||
				(Number(actor["SETOR"]) !== 3 &&
					Number(actor["SETOR"]) !== Number(customer["SETOR"]))))
	)
		return fail();
	if (input["action"] === "receipt") {
		const rows = await tx.execute<{ result_json: string }[]>(
			"SELECT result_json FROM crm_manual_attendance_operations WHERE operation_id=? AND actor_id=? AND customer_id=? LIMIT 1",
			[
				String(input["operationId"]).toLowerCase(),
				input["actorId"],
				input["customerId"],
			],
		);
		return rows[0]
			? { status: "applied", receipt: JSON.parse(rows[0].result_json) }
			: { status: "not_confirmed" };
	}
	const campaigns = await tx.execute<unknown[]>(
		"SELECT CODIGO AS id,NOME AS name FROM campanhas WHERE CODIGO>0 ORDER BY NOME LIMIT 1000",
	);
	const results = await tx.execute<unknown[]>(
		"SELECT r.CODIGO AS id,r.NOME AS name FROM resultados r INNER JOIN crm_manual_attendance_results a ON a.result_id=r.CODIGO WHERE r.CODIGO>0 AND r.UTILIZAR_AGENDA='SIM' AND (r.TIPO IN ('ATIVO','AMBOS') OR r.TIPO IS NULL) ORDER BY r.NOME LIMIT 1000",
	);
	return { campaigns, results };
}

export interface ManualAttendance {
	operation: "crm.attendance.manual";
	operationId: string;
	actorId: number;
	customerId: number;
	campaignId: number;
	resultId: number;
	phone: string;
	observation: string;
}

export function parseManualAttendance(value: unknown): ManualAttendance {
	const invalid = (): never => {
		throw new TenantDatabaseError("TENANT_TRANSACTION_INVALID_REQUEST");
	};
	if (!value || typeof value !== "object" || Array.isArray(value))
		return invalid();
	const v = value as Record<string, unknown>;
	const keys = [
		"operation",
		"operationId",
		"actorId",
		"customerId",
		"campaignId",
		"resultId",
		"phone",
		"observation",
	];
	if (
		Object.keys(v).some((key) => !keys.includes(key)) ||
		v["operation"] !== "crm.attendance.manual"
	)
		return invalid();
	for (const key of ["actorId", "customerId", "campaignId", "resultId"]) {
		if (
			typeof v[key] !== "number" ||
			!Number.isSafeInteger(v[key]) ||
			Number(v[key]) < 1 ||
			Number(v[key]) > 2147483647
		)
			return invalid();
	}
	if (
		typeof v["operationId"] !== "string" ||
		!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
			v["operationId"],
		)
	)
		return invalid();
	if (
		typeof v["phone"] !== "string" ||
		!v["phone"].trim() ||
		v["phone"].trim().length > 12 ||
		typeof v["observation"] !== "string" ||
		!v["observation"].trim() ||
		v["observation"].length > 10000
	)
		return invalid();
	return {
		...v,
		operationId: v["operationId"].toLowerCase(),
		phone: v["phone"].trim(),
		observation: v["observation"].trim(),
	} as unknown as ManualAttendance;
}

export async function createManualAttendance(
	tx: TenantTransaction,
	input: ManualAttendance,
) {
	const fail = (code: string): never => {
		throw new TenantDatabaseError(code);
	};
	const actor = (
		await tx.execute<Record<string, unknown>[]>(
			`SELECT CODIGO,LOGIN,NOME,ATIVO,NIVEL,${tx.tenant === "nunes" ? "SETOR" : "NULL AS SETOR"} FROM operadores WHERE CODIGO=? FOR UPDATE`,
			[input.actorId],
		)
	)[0];
	if (!actor || actor["ATIVO"] !== "SIM" || actor["NIVEL"] !== "ADMIN")
		return fail("TENANT_MANUAL_ATTENDANCE_FORBIDDEN");
	const hash = createHash("sha256")
		.update(
			JSON.stringify([
				input.actorId,
				input.customerId,
				input.campaignId,
				input.resultId,
				input.phone,
				input.observation,
			]),
		)
		.digest("hex");
	const existing = (
		await tx.execute<Record<string, unknown>[]>(
			"SELECT actor_id,customer_id,request_hash,result_json FROM crm_manual_attendance_operations WHERE operation_id=? FOR UPDATE",
			[input.operationId],
		)
	)[0];
	if (existing) {
		if (
			Number(existing["actor_id"]) !== input.actorId ||
			Number(existing["customer_id"]) !== input.customerId ||
			existing["request_hash"] !== hash
		)
			return fail("TENANT_MANUAL_ATTENDANCE_CONFLICT");
		return JSON.parse(String(existing["result_json"]));
	}
	const triggers = await tx.execute<unknown[]>(
		"SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE IN ('campanhas_clientes','historico_cli','crm_manual_attendance_operations') LIMIT 1",
	);
	if (triggers.length)
		return fail("TENANT_MANUAL_ATTENDANCE_UNREVIEWED_TRIGGERS");
	const customer = (
		await tx.execute<Record<string, unknown>[]>(
			`SELECT CODIGO,${tx.tenant === "nunes" ? "SETOR" : "NULL AS SETOR"} FROM clientes WHERE CODIGO=? FOR UPDATE`,
			[input.customerId],
		)
	)[0];
	if (!customer) return fail("TENANT_MANUAL_ATTENDANCE_CONFLICT");
	if (
		tx.tenant === "nunes" &&
		(Number(actor["SETOR"]) < 1 ||
			(Number(actor["SETOR"]) !== 3 &&
				Number(actor["SETOR"]) !== Number(customer["SETOR"])))
	)
		return fail("TENANT_MANUAL_ATTENDANCE_FORBIDDEN");
	const campaign = (
		await tx.execute<Record<string, unknown>[]>(
			"SELECT CODIGO,NOME FROM campanhas WHERE CODIGO=? FOR UPDATE",
			[input.campaignId],
		)
	)[0];
	const result = (
		await tx.execute<unknown[]>(
			"SELECT r.CODIGO FROM resultados r INNER JOIN crm_manual_attendance_results allowed ON allowed.result_id=r.CODIGO WHERE r.CODIGO=? AND r.UTILIZAR_AGENDA='SIM' AND (r.TIPO IN ('ATIVO','AMBOS') OR r.TIPO IS NULL) FOR UPDATE",
			[input.resultId],
		)
	)[0];
	if (!campaign || !result) return fail("TENANT_MANUAL_ATTENDANCE_CONFLICT");
	const created = await tx.execute<{
		affectedRows: number;
		insertId: number;
	}>(
		"INSERT INTO campanhas_clientes (CLIENTE,CAMPANHA,CONCLUIDO,OPERADOR,OPERADOR_LIGACAO,FONE1,TELEFONE_LIGADO,AGENDA,RESULTADO,DT_RESULTADO,DT_AGENDAMENTO,DATA_HORA_LIG,DATA_HORA_FIM) VALUES (?,?,'SIM',?,?,?,?,0,?,DATE(@inpulse_crm_transfer_at),@inpulse_crm_transfer_at,@inpulse_crm_transfer_at,@inpulse_crm_transfer_at)",
		[
			input.customerId,
			input.campaignId,
			input.actorId,
			input.actorId,
			input.phone,
			input.phone,
			input.resultId,
		],
	);
	if (created.affectedRows !== 1 || !created.insertId)
		return fail("TENANT_MANUAL_ATTENDANCE_CONFLICT");
	const campaignName = String(campaign["NOME"] || input.campaignId);
	const operatorName = String(
		actor["LOGIN"] || actor["NOME"] || input.actorId,
	);
	const history = await tx.execute<{
		affectedRows: number;
		insertId: number;
	}>(
		"INSERT INTO historico_cli (CAMPANHA,ATIVO_RECEP,OPERADOR,DATAHORA_INICIO,DATAHORA_FIM,RESULTADO,TELEFONE,OBSERVACAO,CLIENTE,CC_CODIGO) VALUES (?,'ATIVO',?,@inpulse_crm_transfer_at,@inpulse_crm_transfer_at,?,?,?,?,?)",
		[
			campaignName.length <= 30 ? campaignName : String(input.campaignId),
			operatorName.length <= 35 ? operatorName : String(input.actorId),
			input.resultId,
			input.phone,
			input.observation,
			input.customerId,
			created.insertId,
		],
	);
	if (history.affectedRows !== 1 || !history.insertId)
		return fail("TENANT_MANUAL_ATTENDANCE_CONFLICT");
	const receipt = {
		operationId: input.operationId,
		customerId: input.customerId,
		scheduleId: created.insertId,
		historyId: history.insertId,
	};
	await tx.execute(
		"INSERT INTO crm_manual_attendance_operations (operation_id,actor_id,customer_id,request_hash,schedule_id,history_id,result_json,created_at) VALUES (?,?,?,?,?,?,?,@inpulse_crm_transfer_at)",
		[
			input.operationId,
			input.actorId,
			input.customerId,
			hash,
			created.insertId,
			history.insertId,
			JSON.stringify(receipt),
		],
	);
	return receipt;
}
