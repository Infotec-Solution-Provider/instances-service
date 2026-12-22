import {
	AdministrationFault,
	checkSchema,
	hash,
} from "./administration-snapshot";
import {
	BLOCK_APPROVE_TABLES,
	BLOCK_TABLES,
	applyBlockDecision,
	readBlockDecision,
} from "./administration-blocks";
import {
	RELEASE_TABLES,
	applyRelease,
	readRelease,
} from "./administration-release";
import { TenantDatabaseError } from "./error";
import type { TenantTransaction } from "./transaction";
import {
	customerPickerTables,
	parsePicker,
	queryCustomers,
} from "./customer-picker";

export const administrationActionsOperation = "crm.administration.actions";
const auditTable = "crm_administration_actions";
const uuid =
	/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const validId = (value: unknown): value is number =>
	typeof value === "number" &&
	Number.isInteger(value) &&
	value > 0 &&
	value <= 2147483647;

type Selection =
	| { kind: "release"; ids: number[] }
	| { kind: "block"; ids: number[]; decision: "approve" | "reject" };
type Actor = { actorId: number };
type CustomerSearch = {
	action: "customers";
	kind: Selection["kind"];
	picker: ReturnType<typeof parsePicker>;
	operatorId?: number;
	campaignId?: number;
};
type Command = Actor &
	(
		| CustomerSearch
		| { action: "receipt"; kind: Selection["kind"]; operationId: string }
		| (Selection &
				(
					| { action: "preview" }
					| { action: "apply"; operationId: string; version: string }
				))
	);

export function parseAdministrationAction(value: unknown): Command {
	const invalid = (): never => {
		throw new TenantDatabaseError("TENANT_TRANSACTION_INVALID_REQUEST");
	};
	if (!value || typeof value !== "object" || Array.isArray(value))
		return invalid();
	const body = value as Record<string, unknown>;
	const { action, kind, actorId, operationId, decision, version } = body;
	if (
		body["operation"] !== administrationActionsOperation ||
		!validId(actorId) ||
		(kind !== "release" && kind !== "block") ||
		(action !== "preview" &&
			action !== "apply" &&
			action !== "receipt" &&
			action !== "customers")
	)
		return invalid();
	const selectionKey = kind === "block" ? "requestIds" : "customerIds";
	const allowed = ["operation", "action", "kind", "actorId"];
	if (action === "customers") {
		allowed.push("criteria", "page", "campaignId");
		if (kind === "release") allowed.push("operatorId");
		const { operatorId, campaignId, criteria, page } = body;
		if (
			Object.keys(body).some((key) => !allowed.includes(key)) ||
			(operatorId !== undefined && !validId(operatorId)) ||
			(campaignId !== undefined && !validId(campaignId))
		)
			return invalid();
		return {
			actorId,
			kind,
			action,
			picker: parsePicker({ criteria, page }, invalid),
			...(operatorId !== undefined ? { operatorId } : {}),
			...(campaignId !== undefined ? { campaignId } : {}),
		};
	}
	if (action !== "receipt") {
		allowed.push(selectionKey);
		if (kind === "block") allowed.push("decision");
	}
	if (action !== "preview") allowed.push("operationId");
	if (action === "apply") allowed.push("version");
	if (Object.keys(body).some((key) => !allowed.includes(key)))
		return invalid();
	if (action === "receipt") {
		if (typeof operationId !== "string" || !uuid.test(operationId))
			return invalid();
		return { actorId, kind, action, operationId };
	}
	const selection = body[selectionKey];
	if (
		!Array.isArray(selection) ||
		!selection.length ||
		selection.length > 100 ||
		!selection.every(validId) ||
		new Set(selection).size !== selection.length
	)
		return invalid();
	const ids = [...selection].sort((a, b) => a - b);
	let commandSelection: Selection = { kind: "release", ids };
	if (kind === "block") {
		if (decision !== "approve" && decision !== "reject") return invalid();
		commandSelection = { kind, ids, decision };
	}
	if (action === "preview") return { ...commandSelection, actorId, action };
	if (
		typeof operationId !== "string" ||
		!uuid.test(operationId) ||
		typeof version !== "string" ||
		!/^[a-f0-9]{64}$/.test(version)
	)
		return invalid();
	return { ...commandSelection, actorId, action, operationId, version };
}

export function administrationActionTables(command: Command) {
	if (command.action === "customers") {
		const tables = customerPickerTables(command.picker.filters);
		if (
			command.kind === "block" ||
			command.operatorId ||
			command.campaignId
		)
			tables.push("campanhas_clientes");
		if (command.kind === "block") tables.push("cliente_bloqueado");
		if (command.operatorId) tables.push("fidelizacoes");
		return tables;
	}
	if (command.action === "receipt") return ["operadores", auditTable];
	const tables =
		command.kind === "release"
			? RELEASE_TABLES
			: command.decision === "approve"
				? [...BLOCK_TABLES, ...BLOCK_APPROVE_TABLES]
				: BLOCK_TABLES;
	return command.action === "apply"
		? ["operadores", auditTable, ...tables]
		: ["operadores", ...tables];
}

async function currentSector(
	tx: TenantTransaction,
	actorId: number,
	lock: boolean,
) {
	const restricted = tx.tenant === "nunes";
	await checkSchema(tx.execute, {
		operadores: [
			"CODIGO",
			"ATIVO",
			"NIVEL",
			...(restricted ? ["SETOR"] : []),
		],
	});
	const [actor] = await tx.execute<
		{ ATIVO: string; NIVEL: string; SETOR?: number }[]
	>(
		`SELECT ATIVO,NIVEL${restricted ? ",SETOR" : ""} FROM operadores WHERE CODIGO=?${lock ? " FOR UPDATE" : ""}`,
		[actorId],
	);
	if (!actor || actor.ATIVO !== "SIM" || actor.NIVEL !== "ADMIN")
		throw new AdministrationFault("FORBIDDEN");
	if (!restricted) return null;
	const sector = Number(actor.SETOR);
	if (!validId(sector)) throw new AdministrationFault("FORBIDDEN");
	return sector === 3 ? null : sector;
}

async function auditAvailable(tx: TenantTransaction) {
	const columns = await tx.execute<{ name: string; engine: string }[]>(
		"SELECT TABLE_NAME AS name, ENGINE AS engine FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?",
		[auditTable],
	);
	if (columns[0]?.engine !== "InnoDB") return false;
	await checkSchema(tx.execute, {
		[auditTable]: [
			"operation_id",
			"request_hash",
			"actor_id",
			"sector_id",
			"operation_kind",
			"decision",
			"affected",
			"review_json",
			"created_at",
		],
	});
	const keys = await tx.execute<{ name: string; prefix: number | null }[]>(
		"SELECT COLUMN_NAME AS name, SUB_PART AS prefix FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND INDEX_NAME='PRIMARY' LIMIT 2",
		[auditTable],
	);
	return (
		keys.length === 1 &&
		keys[0]?.name === "operation_id" &&
		keys[0]?.prefix === null
	);
}

async function checkWriteTriggers(
	tx: TenantTransaction,
	tables: readonly string[],
) {
	const triggers = await tx.execute<unknown[]>(
		`SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE IN (${tables.map(() => "?").join(",")}) LIMIT 1`,
		tables,
	);
	return triggers.length === 0;
}

type Receipt = {
	actor_id: number;
	sector_id: number | null;
	operation_kind: Selection["kind"];
	request_hash: string;
	affected: number;
};

async function readReceipt(
	tx: TenantTransaction,
	operationId: string,
	lock = false,
) {
	const [receipt] = await tx.execute<Receipt[]>(
		`SELECT actor_id,sector_id,operation_kind,request_hash,affected FROM ${auditTable} WHERE operation_id=?${lock ? " FOR UPDATE" : ""}`,
		[operationId],
	);
	return receipt;
}

function searchCustomers(
	tx: TenantTransaction,
	command: CustomerSearch,
	sector: number | null,
) {
	const clauses = ["cli.CODIGO>0"],
		values: number[] = [];
	if (sector !== null) {
		clauses.push("cli.SETOR=?");
		values.push(sector);
	}
	let from = "FROM clientes cli";
	if (command.kind === "block") {
		from =
			"FROM cliente_bloqueado b JOIN campanhas_clientes cc ON cc.CODIGO=b.CODIGO_CAMPANHA_CLIENTE JOIN clientes cli ON cli.CODIGO=cc.CLIENTE";
		clauses.push("b.BLOQUEADO='N'");
		if (command.campaignId) {
			clauses.push("cc.CAMPANHA=?");
			values.push(command.campaignId);
		}
	} else {
		if (command.operatorId) {
			clauses.push(
				"(cli.OPERADOR=? OR EXISTS (SELECT 1 FROM campanhas_clientes cc WHERE cc.CLIENTE=cli.CODIGO AND cc.OPERADOR=? AND cc.CONCLUIDO='NAO') OR EXISTS (SELECT 1 FROM fidelizacoes f WHERE f.CLIENTE=cli.CODIGO AND f.OPERADOR_CRIACAO=?))",
			);
			values.push(
				command.operatorId,
				command.operatorId,
				command.operatorId,
			);
		}
		if (command.campaignId) {
			clauses.push(
				"(cli.COD_CAMPANHA=? OR EXISTS (SELECT 1 FROM campanhas_clientes cc WHERE cc.CLIENTE=cli.CODIGO AND cc.CAMPANHA=? AND cc.CONCLUIDO='NAO'))",
			);
			values.push(command.campaignId, command.campaignId);
		}
	}
	return queryCustomers(tx, command.picker, {
		id: "cli.CODIGO",
		from,
		clauses,
		values,
	});
}

function validateReceipt(
	receipt: Receipt,
	command: Exclude<Command, { action: "preview" | "customers" }>,
	sector: number | null,
) {
	if (
		Number(receipt.actor_id) !== command.actorId ||
		receipt.sector_id !== sector ||
		receipt.operation_kind !== command.kind ||
		(command.action === "apply" && receipt.request_hash !== hash(command))
	)
		throw new AdministrationFault("OPERATION_CONFLICT");
}

export async function runAdministrationAction(
	tx: TenantTransaction,
	command: Command,
) {
	try {
		const applying = command.action === "apply";
		const sector = await currentSector(tx, command.actorId, applying);
		if (command.action === "customers")
			return searchCustomers(tx, command, sector);

		if (command.action !== "preview") {
			const receipt = await readReceipt(tx, command.operationId);
			if (receipt && receipt.affected > 0) {
				validateReceipt(receipt, command, sector);
				return {
					operationId: command.operationId,
					status: "applied",
					affected: Number(receipt.affected),
				};
			}
			if (command.action === "receipt")
				return {
					operationId: command.operationId,
					status: "unconfirmed",
				};
		}

		const writeTables =
			command.kind === "release"
				? [auditTable, "campanhas_clientes", "fidelizacoes"]
				: command.decision === "approve"
					? [
							auditTable,
							"cliente_bloqueado",
							"clientes",
							...BLOCK_APPROVE_TABLES,
						]
					: [auditTable, "cliente_bloqueado"];
		const infrastructureBlocked = !(await auditAvailable(tx))
			? "O registro de operações ainda não está habilitado nesta empresa."
			: !(await checkWriteTriggers(tx, writeTables))
				? "Há rotinas automáticas nestas tabelas que precisam de validação."
				: null;
		if (command.action === "apply") {
			if (infrastructureBlocked)
				throw new AdministrationFault("ACTION_UNAVAILABLE");
			// Reserve the UUID before locking CRM rows. A locking SELECT of a
			// missing UUID holds a gap that can deadlock distinct operations.
			await tx.execute(
				`INSERT INTO ${auditTable} (operation_id,request_hash,actor_id,sector_id,operation_kind,decision,affected,review_json,created_at)
				 VALUES (?,?,?,?,?,?,0,'',UTC_TIMESTAMP()) ON DUPLICATE KEY UPDATE operation_id=operation_id`,
				[
					command.operationId,
					hash(command),
					command.actorId,
					sector,
					command.kind,
					command.kind === "block" ? command.decision : null,
				],
			);
			const receipt = await readReceipt(tx, command.operationId, true);
			if (!receipt) throw new AdministrationFault("ACTION_WRITE_FAILED");
			validateReceipt(receipt, command, sector);
			if (receipt.affected > 0)
				return {
					operationId: command.operationId,
					status: "applied",
					affected: Number(receipt.affected),
				};
		}

		const review =
			command.kind === "release"
				? {
						kind: command.kind,
						value: await readRelease(
							tx,
							command.ids,
							sector,
							applying,
						),
					}
				: {
						kind: command.kind,
						decision: command.decision,
						value: await readBlockDecision(
							tx,
							command.ids,
							command.decision,
							sector,
							applying,
						),
					};
		const version = hash([
			"crm-administration-actions-v1",
			tx.tenant,
			command.actorId,
			sector,
			command.ids,
			review,
		]);
		const blockedReason =
			review.value.blockedReason ?? infrastructureBlocked;

		if (command.action === "preview") {
			return {
				...review.value,
				version,
				executionAvailable: !blockedReason,
				blockedReason,
			};
		}
		if (command.version !== version)
			throw new AdministrationFault("SELECTION_CHANGED");
		if (blockedReason) throw new AdministrationFault("ACTION_UNAVAILABLE");
		const affected =
			review.kind === "release"
				? await applyRelease(tx, review.value)
				: await applyBlockDecision(
						tx,
						review.value,
						review.decision,
						command.actorId,
					);
		const result = await tx.execute<{ affectedRows: number }>(
			`UPDATE ${auditTable} SET affected=?,review_json=? WHERE operation_id=? AND affected=0`,
			[affected, JSON.stringify(review.value), command.operationId],
		);
		if (affected < 1 || result.affectedRows !== 1)
			throw new AdministrationFault("ACTION_WRITE_FAILED");
		return {
			operationId: command.operationId,
			status: "applied",
			affected,
		};
	} catch (error) {
		if (error instanceof AdministrationFault)
			throw new TenantDatabaseError(
				`TENANT_ADMINISTRATION_${error.code}`,
			);
		throw error;
	}
}
