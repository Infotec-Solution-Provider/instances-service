import { Logger } from "@in.pulse-crm/utils";
import {
	recordCoverageCycle,
	coverageTenants,
	coverageDomainTables,
	coverageExpiryOperation,
} from "../tenant-database/coverage-config";
import { expireCoverages } from "../tenant-database/coverage-return";
import { getTenantDatabase } from "./tenant-database.service";

export function startCoverageExpiry() {
	for (const tenant of coverageTenants()) {
		const tick = async () => {
			try {
				for (let batch = 0; batch < 10; batch++) {
					const { scanned, returned } = await getTenantDatabase().transaction(
						tenant,
						coverageExpiryOperation,
						coverageDomainTables,
						expireCoverages,
					);
					recordCoverageCycle(tenant);
					if (!scanned) break;
					Logger.info(
						"Devolução automática de agendamentos " +
							JSON.stringify({ tenant, scanned, returned }),
					);
				}
			} catch (error) {
				Logger.error(
					"Falha ao devolver agendamentos da empresa " + tenant,
					error instanceof Error ? error : undefined,
				);
			} finally {
				setTimeout(() => void tick(), 15000).unref();
			}
		};
		void tick();
	}
}
