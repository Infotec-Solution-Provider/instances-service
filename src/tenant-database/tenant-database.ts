import { deactivationOperation } from "./user-deactivation-contract";
import { TenantAdmission } from "./admission";
import { TenantDatabaseConfig, tenantDatabaseConfig } from "./config";
import {
	DestinationResolver,
	PoolFactory,
	TenantDestination,
	TransactionDiagnostic,
} from "./contracts";
import { deadline } from "./deadline";
import { TenantDatabaseError } from "./error";
import { createTenantMysqlPool } from "./mysql-pool";
import { physicalServer, TenantPoolRegistry } from "./pool-registry";
import { runTenantTransaction, TenantTransaction } from "./transaction";
import { scheduleBatchOperation } from "./schedule-batch";
import { coverageEnabled, coverageOperation, coverageExpiryOperation } from "./coverage-config";
import { noActionConfirmOperation, noActionOperation } from "./no-action-inactivation";
import { scheduleCreateOperation } from "./schedule-create";
import { batchWindowOperation, scheduleWindowOperation, whatsappScheduleOperation } from "./schedule-window";
import { operationalLogOperation, operationalLogTables } from "./operational-log-retention";
import { erpPurchasesOperation } from "./erp-purchases-import";
import { administrationActionsOperation } from "./administration-actions";
import { operatorFiltersOperation } from "./operator-filters";
import { operatorEmailProfileOperation } from "./operator-email-profile";
import { emailTemplateOperation } from "./email-template";

export class TenantDatabase {
	private readonly admission: TenantAdmission;
	private readonly pools: TenantPoolRegistry;
	private readonly inFlight = new Set<Promise<unknown>>();
	private readonly resolving = new Map<
		string,
		Promise<TenantDestination | null>
	>();
	private readonly outcomes = { committed: 0, notCommitted: 0, unknown: 0 };
	private closed = false;
	constructor(
		private readonly resolve: DestinationResolver,
		private readonly config: TenantDatabaseConfig = tenantDatabaseConfig(),
		factory: PoolFactory = createTenantMysqlPool,
		private readonly diagnostic: (
			event: TransactionDiagnostic,
		) => void = () => {},
	) {
		this.admission = new TenantAdmission(config);
		this.pools = new TenantPoolRegistry(config, factory);
	}

	private destination(tenant: string): Promise<TenantDestination | null> {
		const existing = this.resolving.get(tenant);
		if (existing) return existing;
		if (this.resolving.size >= this.config.pendingGlobal)
			throw new TenantDatabaseError("TENANT_DESTINATION_BUSY");
		const lookup = Promise.resolve().then(() => this.resolve(tenant));
		this.resolving.set(tenant, lookup);
		void lookup.then(
			() => this.resolving.delete(tenant),
			() => this.resolving.delete(tenant),
		);
		return lookup;
	}

	public transaction<T>(
		tenant: string,
		operation: string,
		tables: readonly string[],
		callback: (transaction: TenantTransaction) => Promise<T>,
		expectedDestination?: Pick<TenantDestination, "host" | "port" | "database">,
	): Promise<T> {
		if (this.closed)
			return Promise.reject(
				new TenantDatabaseError("TENANT_DATABASE_CLOSED"),
			);
		if (
			!tenant ||
			tenant.length > 191 ||
			!/^[a-z][a-z0-9_.-]{0,63}$/i.test(operation) ||
			!tables.length ||
			// Finish V2 can also lock current phones, holidays and shifts.
			tables.length > (operation === "telephony.schedule.finish.v2"
				? 34 + Number(tables.includes("horarios")) : 32) ||
			tables.some((table) => !/^[a-z][a-z0-9_]{0,63}$/i.test(table) &&
				!(operation === operationalLogOperation && operationalLogTables.includes(table)))
		) {
			return Promise.reject(
				new TenantDatabaseError("TENANT_TRANSACTION_INVALID_CONTEXT"),
			);
		}
		// Includes destination lookups, so a stalled registry cannot accumulate unbounded requests.
		if (
			this.inFlight.size >=
			this.config.activeGlobal + this.config.pendingGlobal
		)
			return Promise.reject(
				new TenantDatabaseError("TENANT_DATABASE_BUSY"),
			);
		// Finalization, reservations and operator edits also consult the active coverage.
		const withCoverage = tables.includes("campanhas_clientes") && coverageEnabled(tenant);
		const work = this.run(
			tenant,
			operation,
			[...new Set(withCoverage ? [...tables, "crm_schedule_coverages", "crm_schedule_coverage_items"] : tables)],
			callback,
			expectedDestination,
		);
		this.inFlight.add(work);
		void work.then(
			() => this.inFlight.delete(work),
			() => this.inFlight.delete(work),
		);
		return work;
	}
	private async run<T>(
		tenant: string,
		operation: string,
		tables: readonly string[],
		callback: (transaction: TenantTransaction) => Promise<T>,
		expectedDestination?: Pick<TenantDestination, "host" | "port" | "database">,
	): Promise<T> {
		const started = Date.now();
		let leave: (() => void) | undefined;
		let lease: Awaited<ReturnType<TenantPoolRegistry["lease"]>> | undefined;
		let outcome: TransactionDiagnostic["outcome"] = "NOT_COMMITTED",
			code = "TENANT_DATABASE_FAILED";
		try {
			const destination = await deadline(
				this.destination(tenant),
				this.config.waitMs,
				"TENANT_DESTINATION_UNAVAILABLE",
			);
			if (
				!destination ||
				destination.tenant !== tenant ||
				!destination.database ||
				!destination.host ||
				!Number.isInteger(destination.port) ||
				destination.port < 1 ||
				destination.port > 65535
			)
				throw new TenantDatabaseError("TENANT_DESTINATION_INVALID");
			if (expectedDestination && (
				destination.host !== expectedDestination.host ||
				destination.port !== expectedDestination.port ||
				destination.database !== expectedDestination.database
			)) throw new TenantDatabaseError("TENANT_DESTINATION_INVALID");
			leave = await this.admission.enter(
				tenant,
				physicalServer(destination),
			);
			lease = await deadline(
				this.pools.lease(destination),
				this.config.waitMs,
				"TENANT_POOL_UNAVAILABLE",
				(late) => late.release(),
			);
			const connection = await deadline(
				lease.pool.acquire(),
				this.config.waitMs,
				"TENANT_CONNECTION_UNAVAILABLE",
				(late) => late.destroy(),
			);
			const result = await runTenantTransaction(
				connection,
				tenant,
				tables,
				operation === emailTemplateOperation
					? { ...this.config, maxParameterBytes: this.config.emailTemplateParameterBytes }
					: this.config,
				callback,
				operation === coverageOperation ||
					operation === "crm.repurchase" ||
					operation === coverageExpiryOperation ||
					operation === scheduleBatchOperation ||
					operation === "crm.schedule.temporaryExpire" ||
					operation.startsWith("crm.catalog-ordering.") ||
					operation === operationalLogOperation ||
					operation === "crm.attendance.manual" ||
					operation === "crm.campaign.repair" ||
					operation === "crm.proposal.change" ||
                    operation === "crm.schedule.correct-result" ||
					operation === "crm.satisfaction.question.write" ||
					operation === "crm.administration.transfer" ||
					operation === administrationActionsOperation ||
					operation === deactivationOperation ||
					operation === operatorFiltersOperation ||
					operation === operatorEmailProfileOperation ||
					operation === emailTemplateOperation ||
					operation === noActionOperation ||
					operation === noActionConfirmOperation ||
					operation === "crm.customer.write" ||
					operation === erpPurchasesOperation ||
					operation === "telephony.schedule.finish" ||
					((operation === "telephony.schedule.edit" || operation === "crm.campaign.generate") && tables.includes("feriados")) ||
					operation === scheduleCreateOperation ||
					operation === batchWindowOperation ||
					operation === scheduleWindowOperation ||
					operation === whatsappScheduleOperation ||
					operation === "telephony.schedule.finish.v2" ||
					operation === "telephony.runtime",
				tables.includes("crm_schedule_coverage_items") ||
					operation === "crm.repurchase" ||
					operation === scheduleCreateOperation ||
					operation === "telephony.schedule.edit" ||
					operation === "crm.campaign.generate" ||
					operation === "crm.attendance.manual" ||
					operation === "crm.administration.transfer" ||
					operation === administrationActionsOperation ||
					operation === deactivationOperation ||
					operation === noActionConfirmOperation ||
					operation === "crm.schedule.correct-result" ||
					operation === scheduleBatchOperation ||
					operation === "crm.schedule.temporaryExpire" ||
					operation === "crm.campaign.repair" ||
					operation === "crm.customer.write" ||
					operation === batchWindowOperation ||
					operation === scheduleWindowOperation ||
					operation === whatsappScheduleOperation ||
					operation === "telephony.schedule.finish" ||
					operation === "telephony.schedule.finish.v2" ||
					operation === "telephony.runtime" ||
					operation === "telephony.queue",
				operation === "telephony.queue",
			);
			outcome = "COMMITTED";
			code = "OK";
			return result;
		} catch (error) {
			const safe =
				error instanceof TenantDatabaseError
					? error
					: new TenantDatabaseError("TENANT_DATABASE_FAILED");
			outcome = safe.outcome;
			code = safe.code;
			throw safe;
		} finally {
			lease?.release();
			leave?.();
			if (outcome === "COMMITTED") this.outcomes.committed++;
			else if (outcome === "UNKNOWN") this.outcomes.unknown++;
			else this.outcomes.notCommitted++;
			try {
				this.diagnostic({
					tenant,
					operation,
					durationMs: Date.now() - started,
					outcome,
					code,
				});
			} catch {
				/* Observability must not change a committed result. */
			}
		}
	}
	public snapshot() {
		return {
			...this.admission.snapshot(),
			...this.pools.snapshot(),
			inFlight: this.inFlight.size,
			resolving: this.resolving.size,
			...this.outcomes,
		};
	}
	public invalidate(tenant: string): Promise<void> { return this.pools.invalidate(tenant); }
	public async close(): Promise<void> {
		this.closed = true;
		this.admission.close();
		await Promise.allSettled([...this.inFlight]);
		await this.pools.close();
	}
}
