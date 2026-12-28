import {
	queueDestination, queueStorage, reservationStorageAvailable, reservationTable,
} from "../telephony-runtime/queue-reservation-store";
import { TenantDatabaseError } from "./error";
import type { TenantTransaction } from "./transaction";

export const temporaryScheduleTenants = ["suprimaxxi", "infotec"] as const;
export function temporaryScheduleTable(tenant: string) {
	return queueStorage(tenant).sharedHomolog ? "homolog_p03_crm_schedule_temporary" : "crm_schedule_temporary";
}
type TemporaryScheduleTable = ReturnType<typeof temporaryScheduleTable>;
export const temporaryExpiryBatchSize = 8;
export const temporaryExpiryOperation = "crm.schedule.temporaryExpire";

type Row = Record<string, unknown>;
type Snapshot = {
	client: number; campaign: number; agenda: number | null; order: number | null;
	operator: number | null; scheduledAt: string | null;
};
const numberOrNull = (value: unknown) => value == null ? null : Number(value);

export function temporaryScheduleDestination(tenant: string) {
	if (process.env["ADMIN_ENVIRONMENT"] !== "homolog" || (tenant !== "suprimaxxi" && tenant !== "infotec"))
		return undefined;
	if (tenant === "infotec" || process.env["CRM_LOCAL_QUEUE_TENANTS"] !== undefined)
		return queueDestination(tenant);
	return { host: "127.0.0.1", port: 3306, database: "homolog-crm-suprimaxxi" };
}

export function temporaryScheduleEnabled(tenant: string) {
	return Boolean(temporaryScheduleDestination(tenant)) &&
		(process.env["SCHEDULE_TEMPORARY_ENABLED_INSTANCES"] ?? "").split(",").some(value => value.trim() === tenant);
}

export function scheduleIsBusy(row: Row) {
	const started = String(row["startedAt"] ?? "");
	const finished = String(row["finishedAt"] ?? "");
	return Number(row["OPERADOR_LIGACAO"] ?? 0) !== 0 ||
		(started >= "1000-01-01" && finished < started);
}

function snapshot(row: Row): Snapshot {
	return {
		client: Number(row["CLIENTE"]), campaign: Number(row["CAMPANHA"]),
		agenda: numberOrNull(row["AGENDA"]), order: numberOrNull(row["ORDEM"]),
		operator: numberOrNull(row["OPERADOR"]), scheduledAt: row["scheduledAt"] as string | null,
	};
}

export async function readTemporarySchedules(tx: TenantTransaction, ids: number[], lock: "" | " FOR UPDATE") {
	const rows = await tx.execute<Row[]>(
		`SELECT CODIGO,CLIENTE,CAMPANHA,AGENDA,ORDEM,OPERADOR,CONCLUIDO,RESULTADO,OPERADOR_LIGACAO,FONE1,
		 CAST(DT_AGENDAMENTO AS CHAR) AS scheduledAt,CAST(DT_RESULTADO AS CHAR) AS resultAt,
		 CAST(DATA_HORA_LIG AS CHAR) AS startedAt,CAST(DATA_HORA_FIM AS CHAR) AS finishedAt
		 FROM campanhas_clientes WHERE CODIGO IN (${ids.map(() => "?").join(",")}) ORDER BY CODIGO${lock}`, ids,
	);
	return new Map(rows.map(row => [Number(row["CODIGO"]), row]));
}

export async function checkTemporaryWrites(tx: TenantTransaction) {
	const [trigger] = await tx.execute<Row[]>(
		`SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE()
		 AND ((EVENT_OBJECT_TABLE='campanhas_clientes' AND EVENT_MANIPULATION='UPDATE')
	 OR EVENT_OBJECT_TABLE=?) LIMIT 1`, [temporaryScheduleTable(tx.tenant)],
	);
	if (trigger) throw new TenantDatabaseError("TENANT_SCHEDULE_BATCH_UNAVAILABLE");
}

export async function captureTemporarySchedules(
	tx: TenantTransaction, targets: { schedule: Row; operatorId: number }[], operationId: string, actorId: number,
	expiresOn: string, scheduledAt: string, agenda: number,
) {
	const values = targets.flatMap(({ schedule, operatorId }) => {
		const original = snapshot(schedule);
		const applied: Snapshot = {
			...original, operator: operatorId, agenda, order: 0, scheduledAt: scheduledAt.replace("T", " "),
		};
		return [schedule["CODIGO"], operationId, actorId, expiresOn, expiresOn, JSON.stringify(original), JSON.stringify(applied)];
	});
	await tx.execute(
		`INSERT INTO ${temporaryScheduleTable(tx.tenant)}
		 (schedule_id,operation_id,actor_id,expires_on,next_check_at,original_state,applied_state,created_at,status)
		 VALUES ${targets.map(() => "(?,?,?,?,DATE_ADD(?, INTERVAL 1 DAY),?,?,@inpulse_crm_utc_at,'active')").join(",")}`,
		values,
	);
}

export async function closeTemporarySchedule(tx: TenantTransaction, scheduleId: number, actorId: number) {
	const result = await tx.execute<{ affectedRows: number }>(
		`UPDATE ${temporaryScheduleTable(tx.tenant)} SET status='resolved',resolved_by=?,processed_at=@inpulse_crm_utc_at
		 WHERE schedule_id=? AND status='review'`, [actorId, scheduleId],
	);
	if (result.affectedRows !== 1) throw new TenantDatabaseError("TENANT_SCHEDULE_BATCH_CHANGED");
}

export async function readTemporaryReviews(tx: TenantTransaction, after: number) {
	const rows = await tx.execute<{ scheduleId: number; customerName: string; reason: string }[]>(
		`SELECT t.schedule_id AS scheduleId,c.RAZAO AS customerName,t.reason
	 FROM ${temporaryScheduleTable(tx.tenant)} t JOIN campanhas_clientes cc ON cc.CODIGO=t.schedule_id
		 JOIN clientes c ON c.CODIGO=cc.CLIENTE
		 WHERE t.status='review' AND t.schedule_id>? ORDER BY t.schedule_id LIMIT 51`, [after],
	);
	return { items: rows.slice(0, 50), next: rows.length > 50 ? rows[49]!.scheduleId : null };
}

export async function recordTemporaryScheduleChange(
	tx: TenantTransaction, ids: number[], result: "closed" | "changed",
) {
	if (!ids.length || !temporaryScheduleDestination(tx.tenant)) return;
	const tableName = temporaryScheduleTable(tx.tenant);
	const [table] = await tx.execute<{ ENGINE: string }[]>(
		"SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?",
		[tableName],
	);
	if (!table) return;
	if (table.ENGINE !== "InnoDB") throw new TenantDatabaseError("TENANT_TRANSACTION_REQUIRES_INNODB");
	await tx.execute(
		`UPDATE ${tableName} SET status=?,reason=?,processed_at=UTC_TIMESTAMP()
		 WHERE schedule_id IN (${ids.map(() => "?").join(",")}) AND status IN ('active','review')`,
		[result, result === "closed" ? "SCHEDULE_CLOSED" : "SCHEDULE_CHANGED", ...ids],
	);
}

export async function readTemporaryOutcomes(tx: TenantTransaction, operationId: string) {
	const tableName = temporaryScheduleTable(tx.tenant);
	const [table] = await tx.execute<Row[]>(
		"SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?", [tableName],
	);
	if (!table) return [];
	return tx.execute<{ scheduleId: number; status: string; reason: string | null; expiresOn: string }[]>(
		`SELECT schedule_id AS scheduleId,status,reason,CAST(expires_on AS CHAR) AS expiresOn
	 FROM ${tableName} WHERE operation_id=? ORDER BY schedule_id`, [operationId],
	);
}

export async function temporaryOpenCalls(tx: TenantTransaction, ids: number[], lock: string) {
	const [table] = await tx.execute<Row[]>(
		"SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='telephony_calls'",
	);
	if (!table) return [];
	const rows = await tx.execute<{ id: number }[]>(
		`SELECT schedule_id AS id FROM telephony_calls WHERE schedule_id IN (${ids.map(() => "?").join(",")})
		 AND ended_at IS NULL AND state NOT IN ('ended','failed','rejected','transferred')
		 ${lock}`, ids,
	);
	return rows.map(row => Number(row.id));
}

export async function temporaryReservationTables(tx: TenantTransaction) {
	const storage = queueStorage(tx.tenant);
	if (!storage.sharedHomolog)
		return await reservationStorageAvailable(tx) ? [storage.reservations] : [];

	// The schedule rows are shared with consumers that use the regular queue.
	const names = [storage.reservations, reservationTable];
	const tables = await tx.execute<{ name: string; engine: string }[]>(
		`SELECT TABLE_NAME AS name, ENGINE AS engine FROM information_schema.TABLES
		 WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN (?,?)`, names,
	);
	if (tables.some(table => table.engine !== "InnoDB"))
		throw new TenantDatabaseError("TENANT_TRANSACTION_REQUIRES_INNODB");
	return names.filter(name => tables.some(table => table.name === name));
}

export async function activeLegacyScheduleIds(tx: TenantTransaction, ids: number[], lock: string) {
	const [table] = await tx.execute<{ ENGINE: string }[]>(
		`SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE()
		 AND TABLE_NAME='campanhas_clientes_validade'`,
	);
	if (!table) return [];
	if (table.ENGINE !== "InnoDB") throw new TenantDatabaseError("TENANT_SCHEDULE_BATCH_UNAVAILABLE");
	const rows = await tx.execute<{ id: number }[]>(
		`SELECT codigo_campanhaclientes AS id FROM campanhas_clientes_validade
		 WHERE codigo_campanhaclientes IN (${ids.map(() => "?").join(",")})
		 AND COALESCE(FLG_PROCESSADO,'N') <> 'S'${lock}`, ids,
	);
	return rows.map(row => Number(row.id));
}

type ExpiryRow = { schedule_id: number; operation_id: string; status: string; original_state: string; applied_state: string };

export async function expireTemporarySchedules(tx: TenantTransaction) {
	const tableName = temporaryScheduleTable(tx.tenant);
	const [table] = await tx.execute<Row[]>(
		"SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=? AND ENGINE='InnoDB'",
		[tableName],
	);
	if (!table) return { scanned: 0, counts: {} };
	await checkTemporaryWrites(tx);
	const counts: Record<string, number> = {};
	const entries = await tx.execute<ExpiryRow[]>(
		`SELECT schedule_id,operation_id,status,original_state,applied_state FROM ${tableName}
		 WHERE status IN ('active','review') AND expires_on<DATE(@inpulse_crm_transfer_at)
		 AND next_check_at<=@inpulse_crm_transfer_at ORDER BY next_check_at,schedule_id LIMIT ${temporaryExpiryBatchSize}`,
	);
	const reservationTables = entries.length ? await temporaryReservationTables(tx) : [];
	if (entries.length && !reservationTables.includes(queueStorage(tx.tenant).reservations))
		throw new TenantDatabaseError("TENANT_SCHEDULE_BATCH_UNAVAILABLE");
	for (const entry of entries) {
		const id = Number(entry.schedule_id);
		const original = JSON.parse(entry.original_state) as Snapshot;
		const applied = JSON.parse(entry.applied_state) as Snapshot;
		const [operator] = original.operator !== null && original.operator > 0
			? await tx.execute<Row[]>("SELECT ATIVO,NIVEL FROM operadores WHERE CODIGO=? LOCK IN SHARE MODE", [original.operator])
			: [];
		const [campaign] = await tx.execute<Row[]>(
			"SELECT PAUSADA,PAUSAR_AG_PUBLICA,DATE(DATA_INI)<=DATE(@inpulse_crm_transfer_at) AS started FROM campanhas WHERE CODIGO=? LOCK IN SHARE MODE",
			[original.campaign],
		);
		const schedule = (await readTemporarySchedules(tx, [id], " FOR UPDATE")).get(id);
		const [current] = await tx.execute<{ status: string }[]>(
			`SELECT status FROM ${tableName} WHERE schedule_id=? AND operation_id=?
			 AND next_check_at<=@inpulse_crm_transfer_at FOR UPDATE`, [id, entry.operation_id],
		);
		if (!current || current.status !== entry.status) continue;
		let reserved = false;
		for (const reservation of reservationTables) {
			const [claim] = await tx.execute<Row[]>(
				`SELECT schedule_id FROM ${reservation} WHERE schedule_id=? LOCK IN SHARE MODE`, [id],
			);
			if (claim) {
				reserved = true;
				break;
			}
		}
		let status: string = entry.status;
		let reason: string | null = null;
		if (reserved || (await temporaryOpenCalls(tx, [id], " LOCK IN SHARE MODE")).length || (schedule?.["CONCLUIDO"] === "NAO" && scheduleIsBusy(schedule))) {
			reason = "IN_PROGRESS";
		} else if (!schedule || schedule["CONCLUIDO"] !== "NAO") {
			status = "closed";
			reason = "SCHEDULE_CLOSED";
		} else if (JSON.stringify(snapshot(schedule)) !== JSON.stringify(applied) ||
			(await activeLegacyScheduleIds(tx, [id], " LOCK IN SHARE MODE")).length) {
			status = "changed";
			reason = "SCHEDULE_CHANGED";
		} else if (entry.status === "review") {
			// A previously blocked destination is now owned by the administrator's review.
			await tx.execute(
				`UPDATE ${tableName} SET next_check_at=DATE_ADD(@inpulse_crm_transfer_at,INTERVAL 10 MINUTE)
				 WHERE schedule_id=? AND operation_id=?`, [id, entry.operation_id],
			);
			continue;
		} else {
			const assigned = original.operator !== null && original.operator > 0;
			const shared = original.operator === 0 || original.operator === -2;
			const [member] = shared ? await tx.execute<Row[]>(
				"SELECT 1 FROM campanhasxoperadores m JOIN operadores o ON o.CODIGO=m.OPERADOR WHERE m.CAMPANHA=? AND o.ATIVO=\x27SIM\x27 AND o.NIVEL IN (\x27ATIVO\x27,\x27AMBOS\x27,\x27ADMIN\x27) LIMIT 1 LOCK IN SHARE MODE",
				[original.campaign],
			) : [];
			const publicAvailable = Boolean(member) && shared && Number(campaign?.["started"]) === 1 &&
				campaign?.["PAUSADA"] === "NAO" && !["S", "SIM"].includes(String(campaign["PAUSAR_AG_PUBLICA"]));
			if (!campaign || (assigned ? operator?.["ATIVO"] !== "SIM" ||
				!["ATIVO", "AMBOS", "ADMIN"].includes(String(operator?.["NIVEL"])) : original.operator !== null && !publicAvailable)) {
				status = "review";
				reason = assigned ? "ORIGINAL_OPERATOR" : "ORIGINAL_PUBLIC";
			} else {
				await tx.execute(
					"UPDATE campanhas_clientes SET AGENDA=?,ORDEM=?,OPERADOR=?,DT_AGENDAMENTO=? WHERE CODIGO=?",
					[original.agenda, original.order, original.operator, original.scheduledAt, id],
				);
				status = "restored";
			}
		}
		await tx.execute(
			`UPDATE ${tableName} SET status=?,reason=?,processed_at=@inpulse_crm_utc_at,
			 next_check_at=DATE_ADD(@inpulse_crm_transfer_at,INTERVAL ? MINUTE)
			 WHERE schedule_id=? AND operation_id=?`,
			[status, reason, status === "active" ? 1 : 10, id, entry.operation_id],
		);
		const outcome = reason === "IN_PROGRESS" ? reason : status;
		counts[outcome] = (counts[outcome] ?? 0) + 1;
	}
	return { scanned: entries.length, counts };
}

export function temporaryQueueEligible(table: TemporaryScheduleTable, alias: "cc" | "current_schedule") {
	return `NOT EXISTS (SELECT 1 FROM ${table} expired
	 WHERE expired.schedule_id=${alias}.CODIGO AND (expired.status='review' OR
	  (expired.status='active' AND expired.expires_on<DATE(COALESCE(@inpulse_crm_transfer_at,NOW())))))`;
}

export async function temporaryScheduleBlocked(tx: TenantTransaction, id: number) {
	const tableName = temporaryScheduleTable(tx.tenant);
	const [table] = await tx.execute<Row[]>(
		"SELECT 1 FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?", [tableName],
	);
	if (!table) return false;
	const [row] = await tx.execute<Row[]>(
		`SELECT 1 FROM ${tableName} WHERE schedule_id=? AND (status='review' OR
		  (status='active' AND expires_on<DATE(@inpulse_crm_transfer_at))) LIMIT 1 LOCK IN SHARE MODE`, [id],
	);
	return Boolean(row);
}
