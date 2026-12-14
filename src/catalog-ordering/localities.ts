import { createHash } from "node:crypto";
import type { TenantDatabase } from "../tenant-database/tenant-database";
import type { TenantTransaction } from "../tenant-database/transaction";
import { TenantDatabaseError } from "../tenant-database/error";
import GeoCacheService from "../services/geo-cache.service";
import { compileOrder, orderTerms, parseOrder, localityOrderMarker } from "./ordering";

const tables = ["parametros", "crm_municipalities", "crm_locality_priorities"];
const maxPriorities = 10000;
type Policy = {
	CODIGO: number;
	ORDERBY: string | null;
	SEQUENCIADEORDENACAO: string | null;
	ORDENACAO_APENAS_CIDADE: string | null;
};
type Rank = { scope: string; locality: string; priority: number };
type Action = "read" | "prepare" | "save" | "review" | "activate";

function fail(code = "TENANT_ORDERING_INVALID"): never {
	throw new TenantDatabaseError(code);
}

const fingerprint = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function settings(policy: Policy) {
	const cityMode = policy.ORDENACAO_APENAS_CIDADE === "S" ? "S" : "N";
	const active = policy.ORDERBY?.startsWith(localityOrderMarker) ?? false;
	try {
		const criteria = parseOrder(policy.SEQUENCIADEORDENACAO?.split(","));
		if (compileOrder(criteria, cityMode, active) === policy.ORDERBY) {
			return { criteria, cityMode, active } as const;
		}
	} catch {
		// Existing opaque configurations must be saved through the criteria editor.
	}
	return { criteria: null, cityMode, active } as const;
}

async function readPolicy(tx: TenantTransaction) {
	const rows = await tx.execute<Policy[]>(
		"SELECT CODIGO,ORDERBY,SEQUENCIADEORDENACAO,ORDENACAO_APENAS_CIDADE FROM parametros ORDER BY CODIGO LIMIT 2 FOR UPDATE",
	);
	if (rows.length !== 1) return fail("TENANT_ORDERING_POLICY_UNAVAILABLE");
	return rows[0]!;
}

async function snapshot(tx: TenantTransaction, policy: Policy) {
	const [catalog] = await tx.execute<{ prepared: number }[]>(
		"SELECT EXISTS(SELECT 1 FROM crm_municipalities) AS prepared",
	);
	const ranks = await tx.execute<Rank[]>(
		"SELECT scope,locality,priority FROM crm_locality_priorities ORDER BY scope,priority,locality LIMIT 30001",
	);
	if (ranks.length > 30000) return fail("TENANT_ORDERING_TOO_LARGE");
	const { active, cityMode, criteria } = settings(policy);
	return {
		available: true,
		prepared: Number(catalog?.prepared) === 1,
		active,
		cityMode,
		managed: Boolean(criteria),
		revision: fingerprint([policy, ranks]),
		ranks,
	};
}

async function review(tx: TenantTransaction, policy: Policy) {
	const { criteria, cityMode } = settings(policy);
	if (!criteria) return fail("TENANT_LOCALITY_ORDER_UNMANAGED");

	const previous = orderTerms(criteria, cityMode);
	const next = orderTerms(criteria, cityMode, true);
	const differences = previous.flatMap((term, index) =>
		term === next[index] ? [] : [`NOT ((${term.slice(0, -4)}) <=> (${next[index]!.slice(0, -4)}))`],
	);
	const changed = differences.length ? await tx.execute<{ id: number; state: string | null; city: string | null }[]>(
		`SELECT DISTINCT c_.CODIGO AS id,c_.ESTADO AS state,c_.CIDADE AS city
		FROM clientes c_ JOIN campanhas_clientes cc ON cc.CLIENTE=c_.CODIGO
		WHERE c_.ATIVO='SIM' AND cc.DT_AGENDAMENTO IS NOT NULL
		  AND (cc.CONCLUIDO='NAO' OR cc.CONCLUIDO IS NULL)
		  AND (${differences.join(" OR ")}) ORDER BY c_.CODIGO LIMIT 21`,
	) : [];

	const unmapped = await tx.execute<{ city: string; state: string }[]>(
		`SELECT DISTINCT c.NOME AS city,c.UF AS state FROM cidades c
		 WHERE (c.ORDEM IS NOT NULL OR c.ORDEMCIDADE IS NOT NULL)
		 AND (SELECT COUNT(*) FROM crm_municipalities m
		      WHERE m.uf=CONVERT(UPPER(TRIM(c.UF)) USING utf8mb4) COLLATE utf8mb4_unicode_ci
		        AND m.name=CONVERT(TRIM(c.NOME) USING utf8mb4) COLLATE utf8mb4_unicode_ci)<>1
		 ORDER BY c.UF,c.NOME LIMIT 21`,
	);
	return { changed, unmapped, revision: fingerprint([changed, unmapped]) };
}

export class LocalityOrderingService {
	constructor(
		private readonly database: Pick<TenantDatabase, "transaction">,
		private readonly municipalities = () => GeoCacheService.getMunicipalities(),
	) {}

	async execute(tenant: string, body: Record<string, unknown>) {
		const action = String(body["action"]).replace(/^localities-/, "") as Action;
		const keys: Record<Action, string[]> = {
			read: [], prepare: ["revision"], save: ["revision", "scope", "ids"],
			review: ["revision"], activate: ["revision", "reviewRevision", "acceptDifferences"],
		};
		if (!Object.hasOwn(keys, action) || Object.keys(body).some(key => key !== "action" && !keys[action].includes(key)))
			return fail();
		if (action !== "read" && (typeof body["revision"] !== "string" || !/^[a-f0-9]{64}$/.test(body["revision"])))
			return fail();
		if (action === "activate" && (typeof body["acceptDifferences"] !== "boolean" ||
			typeof body["reviewRevision"] !== "string" || !/^[a-f0-9]{64}$/.test(body["reviewRevision"]))) return fail();

		const catalog = action === "prepare" ? await this.municipalities() : [];
		return this.database.transaction(tenant, `crm.catalog-ordering.localities-${action}`,
			action === "read" ? ["parametros"] : tables, async (tx) => {
				const policy = await readPolicy(tx);
				const schema = await tx.execute<{ ready: number }[]>(
					"SELECT (SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('crm_municipalities','crm_locality_priorities') AND ENGINE='InnoDB')=2 AND EXISTS(SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='clientes' AND COLUMN_NAME='COD_MUNICIPIO_IBGE' AND DATA_TYPE='int') AS ready",
				);
				if (Number(schema[0]?.ready) !== 1) {
					if (action === "read") return { available: false, active: settings(policy).active };
					return fail("TENANT_ORDERING_SCHEMA_UNAVAILABLE");
				}
				const before = await snapshot(tx, policy);
				if (action === "read") return before;
				if (body["revision"] !== before.revision) return fail("TENANT_ORDERING_CHANGED");
				if (action === "review") {
					if (!before.prepared || before.active) return fail();
					return { ...before, review: await review(tx, policy) };
				}

				const triggers = await tx.execute<unknown[]>(
					"SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE IN ('parametros','crm_municipalities','crm_locality_priorities') LIMIT 1",
				);
				if (triggers.length) return fail("TENANT_TRANSACTION_UNREVIEWED_TRIGGERS");

				if (action === "prepare") {
					for (let offset = 0; offset < catalog.length; offset += 400) {
						const batch = catalog.slice(offset, offset + 400);
						await tx.execute(
							`INSERT INTO crm_municipalities (id,uf,name) VALUES ${batch.map(() => "(?,?,?)").join(",")} ON DUPLICATE KEY UPDATE uf=VALUES(uf),name=VALUES(name)`,
							batch.flatMap(({ id, uf, name }) => [id, uf, name]),
						);
					}
					if (!before.prepared) await this.importLegacy(tx);
				} else if (!before.prepared) {
					return fail("TENANT_ORDERING_SCHEMA_UNAVAILABLE");
				} else if (action === "save") {
					await this.save(tx, body["scope"], body["ids"]);
				} else if (action === "activate") {
					if (before.active) return before;
					const validation = await review(tx, policy);
					if (validation.revision !== body["reviewRevision"]) return fail("TENANT_ORDERING_CHANGED");
					if ((validation.changed.length || validation.unmapped.length) && !body["acceptDifferences"])
						return fail("TENANT_LOCALITY_REVIEW_REQUIRED");
					const { criteria, cityMode } = settings(policy);
					if (!criteria) return fail("TENANT_LOCALITY_ORDER_UNMANAGED");
					const order = compileOrder(criteria, cityMode, true);
					await tx.execute("UPDATE parametros SET ORDERBY=? WHERE CODIGO=?", [order, policy.CODIGO]);
					policy.ORDERBY = order;
				}
				return snapshot(tx, policy);
			},
		);
	}

	private async importLegacy(tx: TenantTransaction) {
		await tx.execute(
			`INSERT INTO crm_locality_priorities (scope,locality,priority)
			SELECT 'states',UPPER(TRIM(u.UF)),MAX(u.ORDEM) FROM uf u
			WHERE u.ORDEM>0 AND EXISTS(SELECT 1 FROM crm_municipalities m
			 WHERE m.uf=CONVERT(UPPER(TRIM(u.UF)) USING utf8mb4) COLLATE utf8mb4_unicode_ci)
			GROUP BY UPPER(TRIM(u.UF))`,
		);
		const resolved = `(SELECT IF(COUNT(*)=1,MIN(m.id),NULL) FROM crm_municipalities m
		    WHERE m.uf=CONVERT(UPPER(TRIM(c.UF)) USING utf8mb4) COLLATE utf8mb4_unicode_ci
		      AND m.name=CONVERT(TRIM(c.NOME) USING utf8mb4) COLLATE utf8mb4_unicode_ci)`;
		for (const [scope, field] of [["UPPER(TRIM(c.UF))", "ORDEM"], ["'national'", "ORDEMCIDADE"]] as const) {
			await tx.execute(
				`INSERT INTO crm_locality_priorities (scope,locality,priority)
				SELECT ${scope},${resolved},MAX(c.${field}) FROM cidades c
				WHERE c.${field} IS NOT NULL AND ${resolved} IS NOT NULL GROUP BY 1,2`,
			);
		}
	}

	private async save(tx: TenantTransaction, scope: unknown, ids: unknown) {
		if (typeof scope !== "string" || !/^(national|states|[A-Z]{2})$/.test(scope) ||
			!Array.isArray(ids) || ids.length > maxPriorities ||
			ids.some(id => typeof id !== "string" || !(scope === "states" ? /^[A-Z]{2}$/ : /^\d{7}$/).test(id)) ||
			new Set(ids).size !== ids.length) return fail();

		const locations = await tx.execute<{ locality: string | number }[]>(
			scope === "states" ? "SELECT DISTINCT uf AS locality FROM crm_municipalities" :
				"SELECT id AS locality FROM crm_municipalities WHERE (?='national' OR uf=?)",
			scope === "states" ? [] : [scope, scope],
		);
		const allowed = new Set(locations.map(({ locality }) => String(locality)));
		if ((!allowed.size && scope !== "national") || ids.some(id => !allowed.has(id))) return fail();
		const current = await tx.execute<Rank[]>(
			"SELECT scope,locality,priority FROM crm_locality_priorities WHERE scope=? ORDER BY priority,locality",
			[scope],
		);
		if (current.length === ids.length && current.every((rank, index) => rank.locality === ids[index])) return;
		await tx.execute("DELETE FROM crm_locality_priorities WHERE scope=?", [scope]);
		for (let offset = 0; offset < ids.length; offset += 500) {
			const batch = ids.slice(offset, offset + 500);
			await tx.execute(
				`INSERT INTO crm_locality_priorities (scope,locality,priority) VALUES ${batch.map(() => "(?,?,?)").join(",")}`,
				batch.flatMap((id, index) => [scope, id, offset + index + 1]),
			);
		}
	}
}
