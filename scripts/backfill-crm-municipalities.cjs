const mysql = require("mysql2/promise");
const { parseArgs } = require("node:util");

const { values } = parseArgs({
	options: { database: { type: "string" }, apply: { type: "boolean" } },
});
const url = process.env.CRM_LOCALITY_DATABASE_URL;
if (!url || !values.database) {
	console.error("Use CRM_LOCALITY_DATABASE_URL e --database NOME. Use --apply para gravar.");
	process.exit(1);
}

const municipalityId = `(SELECT IF(COUNT(*)=1,MIN(m.id),NULL)
	FROM crm_municipalities m
	WHERE m.uf=CONVERT(UPPER(TRIM(c.ESTADO)) USING utf8mb4) COLLATE utf8mb4_unicode_ci
	  AND m.name=CONVERT(TRIM(c.CIDADE) USING utf8mb4) COLLATE utf8mb4_unicode_ci)`;

async function run() {
	const connection = await mysql.createConnection(url);
	try {
		const [[{ currentDatabase }]] = await connection.query("SELECT DATABASE() AS currentDatabase");
		if (currentDatabase !== values.database) throw new Error("DATABASE_MISMATCH");
		const [[{ ready }]] = await connection.query("SELECT EXISTS(SELECT 1 FROM crm_municipalities) AS ready");
		if (Number(ready) !== 1) throw new Error("CATALOG_EMPTY");
		const [[{ triggers }]] = await connection.query(
			"SELECT COUNT(*) AS triggers FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE='clientes'",
		);
		if (values.apply && Number(triggers)) throw new Error("UNREVIEWED_CUSTOMER_TRIGGERS");

		const [[{ last }]] = await connection.query("SELECT MAX(CODIGO) AS last FROM clientes");
		let cursor = null;
		let identified = 0;
		let unresolved = 0;
		let updated = 0;
		for (;;) {
			const [ids] = await connection.execute(
				"SELECT CODIGO FROM clientes WHERE CODIGO BETWEEN COALESCE(?+1,-2147483648) AND ? ORDER BY CODIGO LIMIT 500",
				[cursor, last],
			);
			if (!ids.length) break;
			const first = ids[0].CODIGO;
			cursor = ids.at(-1).CODIGO;
			const [[summary]] = await connection.execute(
				`SELECT SUM(${municipalityId} IS NOT NULL) AS identified,
				        SUM(${municipalityId} IS NULL AND NULLIF(TRIM(c.CIDADE),'') IS NOT NULL) AS unresolved
				 FROM clientes c WHERE c.CODIGO BETWEEN ? AND ?`, [first, cursor],
			);
			identified += Number(summary.identified);
			unresolved += Number(summary.unresolved);
			if (values.apply) {
				const [result] = await connection.execute(
					`UPDATE clientes c SET c.COD_MUNICIPIO_IBGE=${municipalityId}
					 WHERE c.CODIGO BETWEEN ? AND ? AND NOT (c.COD_MUNICIPIO_IBGE <=> ${municipalityId})`,
					[first, cursor],
				);
				updated += result.affectedRows;
			}
		}
		console.log(JSON.stringify({ database: currentDatabase, applied: Boolean(values.apply), identified, unresolved, updated }));
	} finally {
		await connection.end();
	}
}
run().catch(error => {
	const code = error.code ?? error.message;
	console.error(/^[A-Z0-9_]+$/.test(code) ? code : "BACKFILL_FAILED");
	process.exitCode = 1;
});
