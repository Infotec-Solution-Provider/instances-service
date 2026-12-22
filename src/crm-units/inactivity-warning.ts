import type { TenantDatabase } from "../tenant-database/tenant-database";
import type { TenantTransaction } from "../tenant-database/transaction";
import { TenantDatabaseError } from "../tenant-database/error";

type Change = { days: number; expectedDays: number | null };
type Column = {
	name: string;
	type: string;
	nullable: string;
	extra: string;
	privileges: string;
};

const table = "campanhas_clientes_inativos";
const unavailable = () =>
	new TenantDatabaseError("TENANT_ORDERING_SCHEMA_UNAVAILABLE");

// The Delphi table is optional. Only this command requires its metadata and locks.
async function canWrite(tx: TenantTransaction, inserting: boolean) {
	const columns = await tx.execute<Column[]>(
		`SELECT UPPER(COLUMN_NAME) AS name, COLUMN_TYPE AS type, IS_NULLABLE AS nullable,
		        EXTRA AS extra, PRIVILEGES AS privileges
		   FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?`,
		[table],
	);
	const compatible = ["CODIGO", "UNIDADE", "DIAS"].every((name) =>
		columns.some(
			(c) =>
				c.name === name &&
				/^int(?:\(\d+\))?$/i.test(c.type) &&
				c.nullable === "NO" &&
				c.extra === (name === "CODIGO" ? "auto_increment" : "") &&
				(name === "CODIGO" ||
					(!inserting && name === "UNIDADE") ||
					c.privileges
						.split(",")
						.includes(inserting ? "insert" : "update")),
		),
	);
	if (!compatible || columns.length !== 3) return false;
	const keys = await tx.execute<{ name: string; columnName: string }[]>(
		`SELECT INDEX_NAME AS name, MAX(UPPER(COLUMN_NAME)) AS columnName
		   FROM information_schema.STATISTICS
		  WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND NON_UNIQUE=0
		  GROUP BY INDEX_NAME HAVING COUNT(*)=1`,
		[table],
	);
	if (
		!keys.some((k) => k.name === "PRIMARY" && k.columnName === "CODIGO") ||
		!keys.some((k) => k.columnName === "UNIDADE")
	)
		return false;
	const triggers = await tx.execute<unknown[]>(
		"SELECT 1 FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE=? LIMIT 1",
		[table],
	);
	return triggers.length === 0;
}

export function inactivityWarning(
	database: Pick<TenantDatabase, "transaction">,
	tenant: string,
	actorId: number,
	unitId: number,
	change?: Change,
) {
	return database.transaction(
		tenant,
		"crm.catalog-ordering.inactivity-warning",
		["operadores", "unidades", table],
		async (tx) => {
			const actor = await tx.execute<{ ATIVO: string; NIVEL: string }[]>(
				"SELECT ATIVO,NIVEL FROM operadores WHERE CODIGO=? LIMIT 2" +
					(change ? " LOCK IN SHARE MODE" : ""),
				[actorId],
			);
			if (
				actor.length !== 1 ||
				actor[0]?.ATIVO !== "SIM" ||
				actor[0].NIVEL !== "ADMIN"
			)
				throw new TenantDatabaseError("TENANT_ORDERING_FORBIDDEN");

			// Serialize creators on the parent row even when an alert does not exist yet.
			const lock = change ? " FOR UPDATE" : "";
			const units = await tx.execute<unknown[]>(
				"SELECT CODIGO FROM unidades WHERE CODIGO=? LIMIT 2" + lock,
				[unitId],
			);
			if (!units.length)
				throw new TenantDatabaseError(
					"TENANT_ORDERING_UNIT_UNAVAILABLE",
				);
			if (units.length !== 1) throw unavailable();
			const rows = await tx.execute<{ DIAS: number }[]>(
				"SELECT DIAS FROM campanhas_clientes_inativos WHERE UNIDADE=? LIMIT 2" +
					lock,
				[unitId],
			);
			if (
				rows.length > 1 ||
				(rows.length && !Number.isSafeInteger(rows[0]?.DIAS))
			)
				throw unavailable();
			const current = rows[0]?.DIAS ?? null;
			if (change && current !== change.expectedDays)
				throw new TenantDatabaseError("TENANT_ORDERING_CHANGED");
			const canEdit = await canWrite(tx, current === null);
			if (!change) return { unitId, days: current, canEdit };
			if (!canEdit) throw unavailable();
			if (change.days !== current) {
				const result =
					current === null
						? await tx.execute<{ affectedRows: number }>(
								"INSERT INTO campanhas_clientes_inativos (UNIDADE,DIAS) VALUES (?,?)",
								[unitId, change.days],
							)
						: await tx.execute<{ affectedRows: number }>(
								"UPDATE campanhas_clientes_inativos SET DIAS=? WHERE UNIDADE=? AND DIAS=?",
								[change.days, unitId, current],
							);
				if (result.affectedRows !== 1)
					throw new TenantDatabaseError("TENANT_ORDERING_CHANGED");
			}
			return { unitId, days: change.days, canEdit };
		},
	);
}
