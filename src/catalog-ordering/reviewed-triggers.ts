import { TenantDatabaseError } from "../tenant-database/error";
import type { TenantTransaction } from "../tenant-database/transaction";

// Exact fingerprints from information_schema in the Odim CRM. Any replacement
// or additional trigger returns to the standard validation failure.
const odimTriggers = new Map([
	["parametros:tg_utilizaregua", "33363664343261326339623736653732383432623130353738343036623839356364656435323564"],
	["unidades:tg_unidades_alt", "36653537623230636537666539636539646632363334633966306137316462643734636461383539"],
	["campanhas:tg_campanhas_alt", "65373634343534313037623339343833393334313734393439623133613763316161356162366561"],
]);

function unavailable(): never {
	throw new TenantDatabaseError("TENANT_TRANSACTION_UNREVIEWED_TRIGGERS");
}

export async function requireReviewedOrderingTriggers(tx: TenantTransaction, tables: string[]): Promise<void> {
	const triggers = await tx.execute<{ name: string; tableName: string; fingerprint: string }[]>(
		`SELECT TRIGGER_NAME AS name, EVENT_OBJECT_TABLE AS tableName, HEX(SHA1(ACTION_STATEMENT)) AS fingerprint FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE IN (${tables.map(() => "?").join(",")}) LIMIT 20`,
		tables,
	);
	if (triggers.length === 0) return;
	if (tx.tenant !== "odim" || triggers.some(
		({ name, tableName, fingerprint }) => odimTriggers.get(`${tableName}:${name}`) !== fingerprint,
	)) return unavailable();

	// The callers hold the policy row through COMMIT. Under this policy the
	// three reviewed triggers have no effect beyond the requested mutation.
	const policy = await tx.execute<{ GRAVARLOG: string | null; UTILIZA_REGUA: string | null; IMPORTAR_OPERADOR_COMPRA: string | null }[]>(
		"SELECT GRAVARLOG,UTILIZA_REGUA,IMPORTAR_OPERADOR_COMPRA FROM parametros ORDER BY CODIGO LIMIT 2 FOR UPDATE",
	);
	const setting = policy[0];
	if (policy.length !== 1 || !setting) return unavailable();
	if (triggers.some(({ tableName }) => tableName !== "parametros") && setting.GRAVARLOG !== "N") return unavailable();
	if (triggers.some(({ tableName }) => tableName === "parametros") &&
		setting.UTILIZA_REGUA === "S" && setting.IMPORTAR_OPERADOR_COMPRA !== "S") return unavailable();
}
