import type { TenantTransaction } from "../tenant-database/transaction";

export type QueueSqlParam = string | number | boolean | null;

export interface QueueSqlStatement {
	purpose: "ordering" | "candidate" | "details";
	sql: string;
	params: QueueSqlParam[];
}

/** Record only SQL selected for the queue consultation, with the binds it actually used. */
export async function executeQueueStatement<T = unknown>(
	tx: TenantTransaction,
	trace: QueueSqlStatement[],
	purpose: QueueSqlStatement["purpose"],
	sql: string,
	params: QueueSqlParam[],
): Promise<T> {
	const bindings = [...params];
	const result = await tx.execute<T>(sql, bindings);
	trace.push({ purpose, sql, params: bindings });
	return result;
}
