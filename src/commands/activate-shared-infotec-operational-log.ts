import "dotenv/config";
import { createConnection, type Connection } from "mysql2/promise";
import {
	operationalLogOperatorId, operationalLogTimeZone, readSharedInfotecPolicy, samePolicyDestination, type AllowedOperator,
} from "../services/operational-log-policy.service";
import {
	sharedInfotecConfigured, sharedInfotecDestination, sharedInfotecEnabled, sharedInfotecKey,
	sharedInfotecStateExists, withSharedInfotecPolicyStore,
} from "../services/shared-infotec-operational-log.service";
import { prisma } from "../services/prisma.service";
import ServersService from "../services/servers.service";
import { archiveTable, checkOperationalLogTableRelationships, operationalLogTables } from "../tenant-database/operational-log-retention";

const tenant = "infotec";
const dateIndex = "crm_operational_log_date";
const incompatible = () => new Error("O layout do log da Infotec precisa ser conferido antes de ativar o G27.");
type Index = { tableName: string; name: string; columnName: string; sequence: number; kind: string; nonUnique: number; prefix: number | null };
type Column = { name: string; type: string; width: number | null; nullable: "YES" | "NO"; charset: string | null; collation: string | null; defaultValue: string | null; extra: string; comment: string };

const mainTables = operationalLogTables.filter(table => table !== archiveTable);
const createArchive = `CREATE TABLE IF NOT EXISTS crm_operational_log_archives (
	operation_id CHAR(36) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	actor_id INT NOT NULL,
	request_hash CHAR(64) CHARACTER SET ascii COLLATE ascii_bin NOT NULL,
	movement_id INT NOT NULL,
	archived_at_utc DATETIME NOT NULL,
	expires_at_utc DATETIME NOT NULL,
	archive_payload MEDIUMBLOB NULL,
	restored_at_utc DATETIME NULL,
	restored_by INT NULL,
	PRIMARY KEY (operation_id),
	UNIQUE KEY crm_operational_log_movement (movement_id),
	INDEX crm_operational_log_expiry (expires_at_utc)
) ENGINE=InnoDB`;
const archiveLayout: [string, string, number | null, Column["nullable"]][] = [
	["operation_id", "char", 36, "NO"], ["actor_id", "int", null, "NO"], ["request_hash", "char", 64, "NO"],
	["movement_id", "int", null, "NO"], ["archived_at_utc", "datetime", null, "NO"], ["expires_at_utc", "datetime", null, "NO"],
	["archive_payload", "mediumblob", null, "YES"], ["restored_at_utc", "datetime", null, "YES"], ["restored_by", "int", null, "YES"],
];

const query = (connection: Connection) => async <T>(sql: string, values: readonly unknown[] = []) => {
	const [rows] = await connection.query({ sql, timeout: 90_000 }, [...values]);
	return rows as T;
};

function safeIdentifier(value: string | null): value is string {
	return value !== null && /^[a-z0-9_]+$/i.test(value);
}

async function migrationPlan(read: ReturnType<typeof query>) {
	const list = operationalLogTables.map(() => "?").join(",");
	const tables = await read<{ name: string; engine: string }[]>(
		`SELECT TABLE_NAME AS name, ENGINE AS engine FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (${list})`,
		operationalLogTables,
	);
	if (!mainTables.every(table => tables.some(row => row.name === table && row.engine === "InnoDB"))) throw incompatible();
	const archive = tables.find(row => row.name === archiveTable);
	if (archive && archive.engine !== "InnoDB") throw incompatible();
	await read("SELECT CODIGO, TABELA, OPERACAO, DATA_HORA, OPERADOR, CODIGO_PK FROM _log LIMIT 0");
	await read("SELECT CODIGO, CODIGOLOG, CAMPO, OLD_VALOR, NEW_VALOR FROM _logdetalhe LIMIT 0");
	await read("SELECT CODIGO, OPERADOR, DATA_HORA, INICIO, FIM, IP, QUANTIDADE FROM _logmovimento LIMIT 0");
	await read("SELECT CODIGO, LOGIN, NOME, ATIVO, NIVEL FROM operadores LIMIT 0");
	await checkOperationalLogTableRelationships({ execute: read });
	const indices = await read<Index[]>(
		`SELECT TABLE_NAME AS tableName, INDEX_NAME AS name, COLUMN_NAME AS columnName, SEQ_IN_INDEX AS sequence,
		INDEX_TYPE AS kind, NON_UNIQUE AS nonUnique, SUB_PART AS prefix
		FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (${list}) ORDER BY SEQ_IN_INDEX`,
		operationalLogTables,
	);
	const index = (table: string, name: string, columns: string[], unique: boolean) => {
		const matching = indices.filter(row => row.tableName === table && row.name === name);
		return matching.length === columns.length && matching.every((row, i) =>
			row.columnName === columns[i] && row.sequence === i + 1 && row.kind === "BTREE" && row.prefix === null &&
			row.nonUnique === (unique ? 0 : 1));
	};
	if (!["_log", "_logdetalhe", "_logmovimento", "operadores"].every(table => index(table, "PRIMARY", ["CODIGO"], true)) ||
		!indices.some(row => row.tableName === "_logdetalhe" && row.columnName === "CODIGOLOG" && row.sequence === 1 &&
			row.kind === "BTREE" && row.prefix === null && /^[A-Za-z0-9_$]+$/.test(row.name))) throw incompatible();
	const hasDate = indices.some(row => row.tableName === "_log" && row.name === dateIndex);
	if (hasDate && !index("_log", dateIndex, ["DATA_HORA", "CODIGO"], false)) throw incompatible();

	const columns = await read<Column[]>(
		"SELECT COLUMN_NAME AS name, DATA_TYPE AS type, CHARACTER_MAXIMUM_LENGTH AS width, IS_NULLABLE AS nullable, " +
		"CHARACTER_SET_NAME AS charset, COLLATION_NAME AS collation, COLUMN_DEFAULT AS defaultValue, EXTRA AS extra, COLUMN_COMMENT AS comment " +
		"FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND " +
		"((TABLE_NAME='_logmovimento' AND COLUMN_NAME='IP') OR TABLE_NAME=?)", [archiveTable],
	);
	const ip = columns.find(column => column.name === "IP");
	if (!ip || ip.type !== "varchar" || !Number.isInteger(ip.width) || !ip.width ||
		!safeIdentifier(ip.charset) || !safeIdentifier(ip.collation) || ip.extra || (ip.width < 45 && (ip.defaultValue !== null || ip.comment)))
		throw incompatible();
	if (archive && (!archiveLayout.every(([name, type, width, nullable]) => columns.some(column => column.name === name &&
		column.type === type && (width === null || column.width === width) && column.nullable === nullable && !column.extra &&
		(width === null || (column.charset === "ascii" && column.collation === "ascii_bin")))) ||
		columns.length !== archiveLayout.length + 1 || !index(archiveTable, "PRIMARY", ["operation_id"], true) ||
		!index(archiveTable, "crm_operational_log_movement", ["movement_id"], true) ||
		!index(archiveTable, "crm_operational_log_expiry", ["expires_at_utc"], false))) throw incompatible();

	const statements: Array<[string, string]> = [];
	if (!hasDate) statements.push(["indice-data", "ALTER TABLE `_log` ADD INDEX `crm_operational_log_date` (`DATA_HORA`,`CODIGO`), ALGORITHM=INPLACE, LOCK=NONE"]);
	if (ip.width < 45) statements.push(["ip-completo", `ALTER TABLE \`_logmovimento\` MODIFY COLUMN \`IP\` VARCHAR(45) CHARACTER SET ${ip.charset} COLLATE ${ip.collation} ${ip.nullable === "YES" ? "NULL DEFAULT NULL" : "NOT NULL"}, ALGORITHM=INPLACE, LOCK=NONE`]);
	if (!archive) statements.push(["tabela-arquivos", createArchive]);
	return { statements, archive: !!archive };
}

async function eligibleOperators(read: ReturnType<typeof query>) {
	const operators = await read<AllowedOperator[]>(
		"SELECT CODIGO AS id,LOGIN AS login FROM operadores WHERE ATIVO='SIM' AND NIVEL='ADMIN' ORDER BY CODIGO",
	);
	if (operators.length !== 5 || operators.some(operator => !operationalLogOperatorId(operator.id) ||
		typeof operator.login !== "string" || !operator.login.trim() || operator.login.length > 255)) {
		throw new Error("A seleção inicial depende dos cinco supervisores ativos conferidos da Infotec.");
	}
	return operators;
}

async function activate(apply: boolean) {
	if (!sharedInfotecConfigured(tenant) || !sharedInfotecEnabled()) throw new Error("Configure o modo compartilhado G27 de Instances.");
	const server = await ServersService.get(tenant);
	if (!server || server.instanceName !== tenant || !samePolicyDestination(server, sharedInfotecDestination))
		throw new Error("O catálogo não aponta a Infotec para o CRM compartilhado autorizado.");
	const connection = await createConnection({
		...sharedInfotecDestination, user: server.username, password: server.password,
		connectTimeout: 5_000, multipleStatements: false,
	});
	try {
		const read = query(connection);
		const [selected] = await read<{ active: string }[]>("SELECT DATABASE() AS active");
		if (selected?.active !== sharedInfotecDestination.database) throw new Error("A conexão aponta para outro banco.");
		await read("SET SESSION lock_wait_timeout=5");
		const plan = await migrationPlan(read);
		const present = sharedInfotecStateExists() &&
			await withSharedInfotecPolicyStore(false, async store => readSharedInfotecPolicy(store));
		const operators = present ? null : await eligibleOperators(read);
		if (!present && plan.archive &&
			(await read<unknown[]>("SELECT 1 FROM crm_operational_log_archives LIMIT 1")).length)
			throw new Error("Há arquivos existentes sem política compartilhada. Confira a continuidade da chave e da autorização.");
		if (!apply) return { tenant, estado: "simulacao", ddl: plan.statements.map(([key]) => key), acessoInicial: operators?.length ?? 0 };
		const archiveKey = sharedInfotecKey("archive");
		const transportKey = sharedInfotecKey("transport");
		if (!archiveKey || !transportKey || archiveKey === transportKey)
			throw new Error("Configure as chaves distintas de arquivo e transporte antes de ativar.");
		return await withSharedInfotecPolicyStore(true, async store => {
			const existing = readSharedInfotecPolicy(store);
			const verified = await migrationPlan(read);
			for (const [, sql] of verified.statements) await read(sql);
			if ((await migrationPlan(read)).statements.length) throw incompatible();
			if (existing) return { tenant, estado: "confirmado", ddl: verified.statements.map(([key]) => key), acessoInicial: 0 };
			const current = await eligibleOperators(read);
			if (!operators || JSON.stringify(operators) !== JSON.stringify(current)) throw new Error("A seleção inicial mudou durante a preparação.");
			store.writePolicy({ timeZone: operationalLogTimeZone(process.env["CRM_OPERATIONAL_LOG_TIME_ZONE"] || "America/Sao_Paulo"), operators: current });
			return { tenant, estado: "confirmado", ddl: verified.statements.map(([key]) => key), acessoInicial: current.length };
		}, true);
	} finally { await connection.end(); }
}

const args = process.argv.slice(2);
void Promise.resolve().then(() => {
	if (args.length > 1 || (args[0] !== undefined && args[0] !== "--apply")) throw new Error("Use somente --apply para efetivar a ativação.");
	return activate(args[0] === "--apply");
}).then(result => console.log(JSON.stringify(result))).catch(error => {
	const publicError = error instanceof Error && !("code" in error) && !("clientVersion" in error);
	console.error(publicError ? error.message : "Falha na ativação. Confira o catálogo, os privilégios e os metadados do CRM da Infotec.");
	process.exitCode = 1;
}).finally(async () => { await prisma.$disconnect(); });
