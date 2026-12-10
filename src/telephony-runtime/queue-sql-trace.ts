import type { TenantTransaction } from "../tenant-database/transaction";

export type QueueSqlParam = string | number | boolean | null;
export type DelphiQueueFile = `q${-1 | 0 | 1 | 2 | 7}.txt` | `q1_${1 | 2 | 3 | 4}.txt`;

export interface QueueSqlStatement {
	purpose: "ordering" | "candidate" | "details";
	sql: string;
	params: QueueSqlParam[];
	delphiFile?: DelphiQueueFile;
	reservesSchedule?: true;
	matchedSchedules?: 0 | 1;
}

/** Record only SQL selected for the queue consultation, with the binds it actually used. */
export async function executeQueueStatement<T = unknown>(
	tx: TenantTransaction,
	trace: QueueSqlStatement[],
	purpose: QueueSqlStatement["purpose"],
	sql: string,
	params: QueueSqlParam[],
	delphiFile?: DelphiQueueFile,
): Promise<T> {
	const bindings = [...params];
	const result = await tx.execute<T>(sql, bindings);
	trace.push({ purpose, sql, params: bindings, ...(delphiFile ? { delphiFile } : {}) });
	return result;
}
