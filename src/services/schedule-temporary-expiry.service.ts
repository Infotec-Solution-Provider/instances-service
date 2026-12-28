import { Logger } from "@in.pulse-crm/utils";
import { getTenantDatabase } from "./tenant-database.service";
import {
	expireTemporarySchedules, temporaryExpiryBatchSize, temporaryExpiryOperation,
	temporaryScheduleDestination, temporaryScheduleTenants,
} from "../tenant-database/schedule-temporary";

function startForTenant(tenant: string, target: NonNullable<ReturnType<typeof temporaryScheduleDestination>>) {
	const tick = async () => {
		try {
			for (let batch = 0; batch < 8; batch++) {
				const { counts, scanned } = await getTenantDatabase().transaction(tenant, temporaryExpiryOperation,
					["campanhas_clientes", "campanhas", "operadores"],
					expireTemporarySchedules, target);
				if (Object.keys(counts).length) Logger.info(`Validades de agendamento ${JSON.stringify({ tenant, ...counts })}`);
				if (scanned < temporaryExpiryBatchSize) break;
			}
		} catch (error) {
			Logger.error(`Falha ao processar validades de agendamento: ${tenant}`, error instanceof Error ? error : undefined);
		} finally {
			setTimeout(() => void tick(), 60_000).unref();
		}
	};
	void tick();
}

export function startTemporaryScheduleExpiry() {
	for (const tenant of temporaryScheduleTenants) {
		const target = temporaryScheduleDestination(tenant);
		// Existing validities must finish even when new temporary rescheduling is disabled.
		if (target) startForTenant(tenant, target);
	}
}
