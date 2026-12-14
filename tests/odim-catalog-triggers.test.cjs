const test = require("node:test");
const assert = require("node:assert/strict");
const { requireReviewedOrderingTriggers } = require("../dist/catalog-ordering/reviewed-triggers");

const campaignAudit = {
	name: "tg_campanhas_alt",
	tableName: "campanhas",
	fingerprint: "65373634343534313037623339343833393334313734393439623133613763316161356162366561",
};
const parameterRule = {
	name: "tg_utilizaregua",
	tableName: "parametros",
	fingerprint: "33363664343261326339623736653732383432623130353738343036623839356364656435323564",
};
const configured = { GRAVARLOG: "N", UTILIZA_REGUA: "S", IMPORTAR_OPERADOR_COMPRA: "S" };

function transaction(triggers, policy = configured, tenant = "odim") {
	return {
		tenant,
		execute: async (sql) => sql.includes("information_schema.TRIGGERS") ? triggers : [policy],
	};
}

test("Odim allows only the reviewed trigger revisions under an inert policy", async () => {
	await requireReviewedOrderingTriggers(transaction([campaignAudit, parameterRule]), ["campanhas", "parametros"]);
	for (const tx of [
		transaction([{ ...campaignAudit, fingerprint: "changed" }]),
		transaction([campaignAudit], { ...configured, GRAVARLOG: "S" }),
		transaction([parameterRule], { ...configured, IMPORTAR_OPERADOR_COMPRA: "N" }),
		transaction([campaignAudit], configured, "another-tenant"),
	]) {
		await assert.rejects(requireReviewedOrderingTriggers(tx, ["campanhas", "parametros"]), {
			code: "TENANT_TRANSACTION_UNREVIEWED_TRIGGERS",
		});
	}
});
