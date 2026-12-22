const { randomUUID } = require("node:crypto");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

async function withCoverage(tenant, task) {
	const previous = process.env.SCHEDULE_TRANSFER_ENABLED_INSTANCES;
	process.env.SCHEDULE_TRANSFER_ENABLED_INSTANCES = tenant;
	try {
		await task();
	} finally {
		if (previous === undefined) delete process.env.SCHEDULE_TRANSFER_ENABLED_INSTANCES;
		else process.env.SCHEDULE_TRANSFER_ENABLED_INSTANCES = previous;
	}
}

// Only used within the disposable databases created by the queue and finish tests.
async function coverageFixture(connection) {
	const ddl = readFileSync(join(__dirname, "../docs/sql/20261218-schedule-coverages.sql"), "utf8");
	for (const statement of ddl
		.replace(/^--.*$/gm, "")
		.split(";")
		.filter((x) => x.trim()))
		await connection.query(statement);
	return async (id, rule, source = 8) => {
		const [header] = await connection.execute(
			`INSERT INTO crm_schedule_coverages
			 (operation_id,actor_id,actor_name,source_id,source_name,created_at,rule,settings_revision,strategy,include_rescheduled)
			 VALUES (?,9,'Admin',?,'Origem',NOW(),?,1,'balance',0)`,
			[randomUUID(), source, rule],
		);
		await connection.execute(
			`INSERT INTO crm_schedule_coverage_items
			 (coverage_id,schedule_id,active_schedule_id,customer_id,customer_name,campaign_id,campaign_name,destination_id,destination_name,scheduled_at)
			 SELECT ?,CODIGO,CODIGO,CLIENTE,'Cliente',CAMPANHA,'Campanha',OPERADOR,'Destino',DT_AGENDAMENTO
			 FROM campanhas_clientes WHERE CODIGO=?`,
			[header.insertId, id],
		);
		return header.insertId;
	};
}

module.exports = { withCoverage, coverageFixture };
