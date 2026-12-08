import { TenantDatabaseError } from "./error";
import type { TenantTransaction } from "./transaction";

const modeChanged = () =>
	new TenantDatabaseError("TENANT_TELEPHONY_BLOCK_MODE_CHANGED");

export async function applyFinalizationBlockRequest(
	tx: TenantTransaction,
	scheduleId: number,
	expectedApproval?: boolean,
) {
	const [column] = await tx.execute<unknown[]>(
		"SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='parametros' AND COLUMN_NAME='HABILITAR_CLIENTES_BLOQUEADOS'",
	);
	if (!column && expectedApproval === undefined) return;

	// The caller holds the schedule lock and has just written its final result.
	const [result] = await tx.execute<{ actionCode: number | null }[]>(
		`SELECT r.COD_ACAO AS actionCode FROM campanhas_clientes cc
		JOIN resultados r ON r.CODIGO=cc.RESULTADO
		WHERE cc.CODIGO=? AND cc.CONCLUIDO='SIM' LOCK IN SHARE MODE`,
		[scheduleId],
	);
	if (Number(result?.actionCode) !== 6) {
		if (expectedApproval !== undefined) throw modeChanged();
		return;
	}

	// Serialize eligible request writers through the CRM parameter row before
	// checking for an existing request, including the case of an empty queue.
	const [policy] = column
		? await tx.execute<{ approval: string | number | null }[]>(
				"SELECT HABILITAR_CLIENTES_BLOQUEADOS AS approval FROM parametros ORDER BY CODIGO LIMIT 1 FOR UPDATE",
			)
		: [];
	const approvalRequired = ["S", "SIM", "1"].includes(
		String(policy?.approval),
	);
	if (expectedApproval !== undefined && expectedApproval !== approvalRequired)
		throw modeChanged();
	if (!approvalRequired) return;

	const [pending] = await tx.execute<unknown[]>(
		"SELECT CODIGO FROM cliente_bloqueado WHERE CODIGO_CAMPANHA_CLIENTE=? AND BLOQUEADO='N' LIMIT 1 FOR UPDATE",
		[scheduleId],
	);
	const [queue] = await tx.execute<{ engine: string }[]>(
		"SELECT ENGINE AS engine FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='cliente_bloqueado'",
	);
	if (queue?.engine !== "InnoDB")
		throw new TenantDatabaseError("TENANT_TRANSACTION_REQUIRES_INNODB");
	if (pending) return;

	const triggers = await tx.execute<unknown[]>(
		"SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE='cliente_bloqueado' LIMIT 1",
	);
	if (triggers.length)
		throw new TenantDatabaseError("TENANT_TRANSACTION_UNREVIEWED_TRIGGERS");

	const insertion = await tx.execute<{ affectedRows: number }>(
		"INSERT INTO cliente_bloqueado (CODIGO_CAMPANHA_CLIENTE,BLOQUEADO) VALUES (?,'N')",
		[scheduleId],
	);
	if (insertion.affectedRows !== 1)
		throw new TenantDatabaseError("TENANT_TRANSACTION_AFFECTED_ROWS");
}
