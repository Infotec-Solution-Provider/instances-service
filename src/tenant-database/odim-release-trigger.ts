import { createHash } from "node:crypto";
import { AdministrationFault, hash, type Row } from "./administration-snapshot";
import type { TenantTransaction } from "./transaction";

const reviewedTrigger = {
	name: "tg_campanhas_clientes_alt",
	timing: "BEFORE",
	sqlMode: "NO_AUTO_VALUE_ON_ZERO",
	sha256: "2e672e7d25be90a421a9963cc42e14965dc4b0e1c9dc7b523ce7601540ee11fe",
};
const unknownTrigger = "Há rotinas automáticas nesta empresa que precisam de validação.";
const incompatibleSchedule = "A seleção contém agendas que o CRM legado alteraria além da desfidelização.";
const slots = (ids: readonly number[]) => ids.map(() => "?").join(",");

async function snapshotSchedules(tx: TenantTransaction, ids: number[], columns: string[], lock = false) {
	const projection = columns.map((column) => `HEX(CAST(\`${column}\` AS BINARY)) AS \`${column}\``).join(",");
	return tx.execute<Row[]>(
		`SELECT ${projection}, OPERADOR <=> 0 AS publicOperator,
			(OPERADOR_LIGACAO <=> 0) AND NOT (AGENDA <=> -1) AND
			(DATA_HORA_LIG <=> CASE WHEN COALESCE(DATA_HORA_LIG,0)=0
				OR COALESCE(DATA_HORA_FIM,0)<COALESCE(DATA_HORA_LIG,0)
				THEN DATA_HORA_FIM ELSE DATA_HORA_LIG END) AS invariantFields
		FROM campanhas_clientes WHERE CODIGO IN (${slots(ids)}) ORDER BY CODIGO${lock ? " FOR UPDATE" : ""}`,
		ids,
	);
}

function unchangedPart(rows: Row[]) {
	return rows.map(({ publicOperator: _public, invariantFields: _invariant, ...fields }) => fields);
}

export async function reviewOdimReleaseTrigger(tx: TenantTransaction, ids: number[], lock: boolean) {
	if (!ids.length) return { blockedReason: null, snapshotHash: null };
	const triggers = await tx.execute<{ name: string; timing: string; sqlMode: string; bodyHex: string }[]>(
		`SELECT TRIGGER_NAME AS name, ACTION_TIMING AS timing, SQL_MODE AS sqlMode, HEX(ACTION_STATEMENT) AS bodyHex
		FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE='campanhas_clientes'
		AND EVENT_MANIPULATION='UPDATE' LIMIT 2`,
	);
	const [trigger] = triggers;
	if (
		triggers.length !== 1 || !trigger || trigger.name !== reviewedTrigger.name ||
		trigger.timing !== reviewedTrigger.timing || trigger.sqlMode !== reviewedTrigger.sqlMode ||
		typeof trigger.bodyHex !== "string" || !/^(?:[0-9a-f]{2})+$/i.test(trigger.bodyHex) ||
		createHash("sha256").update(Buffer.from(trigger.bodyHex, "hex")).digest("hex") !== reviewedTrigger.sha256
	) return { blockedReason: unknownTrigger, snapshotHash: null };

	// The trigger reads one unordered policy row. On apply, both the transaction
	// snapshot and the lock-protected current row must exclude legacy auditing.
	const policySql = "SELECT CODIGO AS id, COALESCE(GRAVARLOG,'N')='S' AS auditEnabled FROM parametros ORDER BY CODIGO LIMIT 2";
	type Policy = { id: number; auditEnabled: number | string };
	const current = await tx.execute<Policy[]>(policySql + (lock ? " FOR UPDATE" : ""));
	const snapshot = lock ? await tx.execute<Policy[]>(policySql) : current;
	if (current.length !== 1 || snapshot.length !== 1 || current[0]?.id !== snapshot[0]?.id ||
		String(current[0]?.auditEnabled) !== "0" || String(snapshot[0]?.auditEnabled) !== "0") {
		return { blockedReason: "O log automático do CRM precisa ser analisado antes de desfidelizar esta seleção.", snapshotHash: null };
	}
	const metadata = await tx.execute<{ name: string }[]>(
		`SELECT COLUMN_NAME AS name FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE()
		AND TABLE_NAME='campanhas_clientes' AND COLUMN_NAME<>'OPERADOR' ORDER BY ORDINAL_POSITION LIMIT 201`,
	);
	const columns = metadata.map(({ name }) => name);
	if (!columns.includes("CODIGO") || columns.length > 200 ||
		columns.some((name) => !/^[a-z_][a-z0-9_]{0,63}$/i.test(name) ||
			["publicoperator", "invariantfields"].includes(name.toLowerCase()))) {
		return { blockedReason: unknownTrigger, snapshotHash: null };
	}
	const rows = await snapshotSchedules(tx, ids, columns, lock);
	if (rows.length !== ids.length || rows.some((row) => String(row["invariantFields"]) !== "1"))
		return { blockedReason: incompatibleSchedule, snapshotHash: null };
	const snapshotHash = hash(unchangedPart(rows));
	return {
		blockedReason: null,
		snapshotHash,
		async confirmUnchanged() {
			const updated = await snapshotSchedules(tx, ids, columns, true);
			if (updated.some((row) => String(row["publicOperator"]) !== "1") ||
				hash(unchangedPart(updated)) !== snapshotHash) {
				throw new AdministrationFault("ACTION_WRITE_FAILED");
			}
		},
	};
}
