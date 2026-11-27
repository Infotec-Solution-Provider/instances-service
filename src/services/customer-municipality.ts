import type { TenantTransaction } from "../tenant-database/transaction";

export async function synchronizeCustomerMunicipality(tx: TenantTransaction, customerId: number) {
	const [schema] = await tx.execute<{ ready: number }[]>(
		`SELECT EXISTS(SELECT 1 FROM information_schema.COLUMNS
			WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='clientes' AND COLUMN_NAME='COD_MUNICIPIO_IBGE')
			AND EXISTS(SELECT 1 FROM information_schema.TABLES
			WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='crm_municipalities' AND ENGINE='InnoDB') AS ready`,
	);
	if (Number(schema?.ready) === 1) {
		await tx.execute(
			`UPDATE clientes c SET c.COD_MUNICIPIO_IBGE=(SELECT IF(COUNT(*)=1,MIN(m.id),NULL)
			 FROM crm_municipalities m
			 WHERE m.uf=CONVERT(UPPER(TRIM(c.ESTADO)) USING utf8mb4) COLLATE utf8mb4_unicode_ci
			   AND m.name=CONVERT(TRIM(c.CIDADE) USING utf8mb4) COLLATE utf8mb4_unicode_ci)
			 WHERE c.CODIGO=?`,
			[customerId],
		);
	}
}
