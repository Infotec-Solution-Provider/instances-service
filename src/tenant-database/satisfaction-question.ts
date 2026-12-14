import { TenantDatabaseError } from "./error";
import type { TenantDatabase } from "./tenant-database";
import type { TenantTransaction } from "./transaction";

const operation = "crm.satisfaction.question.write";
const tables = ["operadores", "pesquisa_satisfacao"];

function invalid(): never {
	throw new TenantDatabaseError("TENANT_SATISFACTION_INVALID");
}

function parseCreate(input: unknown) {
	if (!input || typeof input !== "object" || Array.isArray(input) ||
		Object.keys(input).some((key) => !["operation", "actorId", "description"].includes(key))) {
		return invalid();
	}
	const { operation: action, actorId, description } = input as Record<string, unknown>;
	if (action !== "crm.satisfaction.question.create" ||
		typeof actorId !== "number" || !Number.isInteger(actorId) || actorId < 1 || actorId > 2147483647 ||
		typeof description !== "string" || !description.trim() || description.length > 1000 ||
		/[^\u0020-\u007e\u00a0-\u00ff]/.test(description)) {
		return invalid();
	}
	return { actorId, description: description.trim() };
}

async function requireQuestionSchema(tx: TenantTransaction) {
	const fields = await tx.execute<{
		name: string;
		kind: string;
		atMost: number | null;
		columnKey: string;
		extra: string;
		charset: string | null;
	}[]>(
		"SELECT COLUMN_NAME AS name, DATA_TYPE AS kind, CHARACTER_MAXIMUM_LENGTH AS atMost, COLUMN_KEY AS columnKey, EXTRA AS extra, CHARACTER_SET_NAME AS charset FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='pesquisa_satisfacao' AND COLUMN_NAME IN ('PESQSAT_CODIGO','PESQ_DESCRICAO')",
	);
	const index = await tx.execute<{ name: string }[]>(
		"SELECT COLUMN_NAME AS name FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='pesquisa_satisfacao' AND INDEX_NAME='PRIMARY' ORDER BY SEQ_IN_INDEX LIMIT 2",
	);
	if (index.length !== 1 || index[0]?.name !== "PESQSAT_CODIGO" ||
		!fields.some((c) => c.name === "PESQSAT_CODIGO" && c.kind === "int" && c.columnKey === "PRI" && c.extra.includes("auto_increment")) ||
		!fields.some((c) => c.name === "PESQ_DESCRICAO" && c.kind === "varchar" && Number(c.atMost) >= 1000 && c.charset === "latin1")) {
		throw new TenantDatabaseError("TENANT_SATISFACTION_SCHEMA_UNAVAILABLE");
	}
	const triggers = await tx.execute<unknown[]>(
		"SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE='pesquisa_satisfacao' LIMIT 1",
	);
	if (triggers.length) throw new TenantDatabaseError("TENANT_SATISFACTION_SCHEMA_UNAVAILABLE");
}

export class OdimSatisfactionQuestions {
	constructor(private readonly database: Pick<TenantDatabase, "transaction">) {}

	async create(input: unknown) {
		const { actorId, description } = parseCreate(input);
		return this.database.transaction("odim", operation, tables, async (tx) => {
			const [actor] = await tx.execute<{ ATIVO: string; NIVEL: string }[]>(
				"SELECT ATIVO,NIVEL FROM operadores WHERE CODIGO=? LIMIT 1 FOR UPDATE",
				[actorId],
			);
			if (!actor || actor.ATIVO !== "SIM" || actor.NIVEL !== "ADMIN")
				throw new TenantDatabaseError("TENANT_SATISFACTION_FORBIDDEN");
			await requireQuestionSchema(tx);
			// Lock the full catalog range under REPEATABLE READ, including the
			// insertion gap. Check duplicates using the catalog's own collation.
			const questions = await tx.execute<unknown[]>(
				"SELECT PESQSAT_CODIGO FROM pesquisa_satisfacao ORDER BY PESQSAT_CODIGO LIMIT 100 FOR UPDATE",
			);
			if (questions.length >= 100)
				throw new TenantDatabaseError("TENANT_SATISFACTION_LIMIT");
			const duplicate = await tx.execute<unknown[]>(
				"SELECT PESQSAT_CODIGO FROM pesquisa_satisfacao WHERE PESQ_DESCRICAO=? LIMIT 1 FOR UPDATE",
				[description],
			);
			if (duplicate.length) throw new TenantDatabaseError("TENANT_SATISFACTION_DUPLICATE");
			const result = await tx.execute<{ affectedRows: number; insertId: number }>(
				"INSERT INTO pesquisa_satisfacao (PESQ_DESCRICAO) VALUES (?)",
				[description],
			);
			if (result.affectedRows !== 1 || !Number.isInteger(result.insertId) || result.insertId < 1)
				throw new TenantDatabaseError("TENANT_TRANSACTION_AFFECTED_ROWS");
			return { id: result.insertId };
		});
	}
}
