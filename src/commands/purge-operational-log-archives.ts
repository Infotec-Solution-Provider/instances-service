import "dotenv/config";
import { closeOperationalLogPolicyClient, withOperationalLogPolicy } from "../services/operational-log-policy.service";
import { prisma } from "../services/prisma.service";
import { closeTenantDatabase, getTenantDatabase } from "../services/tenant-database.service";
import { archiveTable, purgeExpiredOperationalLogPayloads } from "../tenant-database/operational-log-retention";

async function purge(tenant: string) {
	if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,190}$/.test(tenant))
		throw new Error("Informe exatamente um tenant configurado.");
	let cleared = 0;
	for (let batch = 0; batch < 100; batch++) {
		const count = await withOperationalLogPolicy(tenant, null, true, async policy => {
			if (!policy) throw new Error("O tenant não tem uma política de arquivo disponível para este destino.");
			return getTenantDatabase().transaction(
				tenant, "crm.operational-log.purge", [archiveTable], purgeExpiredOperationalLogPayloads, policy,
			);
		});
		cleared += count;
		if (count < 100) return { tenant, cleared, mayHaveMore: false };
	}
	return { tenant, cleared, mayHaveMore: true };
}

const args = process.argv.slice(2);
void purge(args.length === 1 ? args[0]! : "").then(result => {
	console.log(JSON.stringify(result));
}).catch(() => {
	console.error("Falha ao limpar cópias de arquivo vencidas.");
	process.exitCode = 1;
}).finally(async () => {
	await Promise.all([closeTenantDatabase(), closeOperationalLogPolicyClient(), prisma.$disconnect()]);
});
