import { TenantDatabaseError } from "./error";
import type { TenantTransaction } from "./transaction";

export const erpPurchasesOperation = "crm.erp-purchases.import";
export const erpPurchasesTables = [
	"clientes",
	"operadores",
	"compras",
	"itens_compra",
	"crm_erp_purchase_sources",
];
const maxGroups = 45;

type InputItem = {
	product: string;
	description: string;
	quantity: string;
	unit: string;
	unitValue: string;
	discount: string;
};
type Group = {
	note: string;
	customerErp?: string;
	date?: string;
	amount?: string;
	payment?: string;
	operatorErp?: string;
	type?: string;
	situation?: string;
	items: InputItem[];
};
type Command = { actorId: number; groups: Group[] };
type Status = "inserted" | "updated" | "unchanged" | "invalid";
type Result = { note: string; status: Status; reason?: string };
type Header = {
	customerErp: string;
	date: string;
	amount: number;
	payment: string | null;
	operatorErp: string;
	type: string;
	situation: string | null;
	invoiced: string;
};
type Item = {
	product: string;
	description: string;
	quantity: number;
	unit: string;
	unitValue: number;
	discount: number;
};
type PurchaseRow = {
	id: number;
	note: string;
	customerId: number;
	date: string | null;
	amount: number | null;
	payment: string | null;
	operatorId: number | null;
	type: string | null;
	situation: string | null;
	invoiced: string | null;
};
type SourceRow = { purchaseId: number; customerId: number; note: string };
type QuantityColumn = {
	dataType: string;
	columnType: string;
	precision: number | null;
	scale: number | null;
};
type SqlValue = string | number | null;

const groupFields = [
	"note",
	"customerErp",
	"date",
	"amount",
	"payment",
	"operatorErp",
	"type",
	"situation",
	"items",
];
const itemFields = [
	"product",
	"description",
	"quantity",
	"unit",
	"unitValue",
	"discount",
];
const identifier = /^[A-Za-z0-9_.\/-]+$/;
const safeText = (text: string, max: number) =>
	text.length <= max && !/[\x00-\x1f\x7f]/.test(text);
const record = (input: unknown): input is Record<string, unknown> =>
	!!input && typeof input === "object" && !Array.isArray(input);
const fields = (input: Record<string, unknown>, expected: string[]) =>
	Object.keys(input).every((key) => expected.includes(key));
const isId = (id: unknown): id is number =>
	typeof id === "number" &&
	Number.isInteger(id) &&
	id > 0 &&
	id <= 2147483647;

export function parseErpPurchases(value: unknown): Command {
	const invalid = (): never => {
		throw new TenantDatabaseError("TENANT_TRANSACTION_INVALID_REQUEST");
	};
	if (
		!record(value) ||
		!fields(value, ["operation", "payload"]) ||
		value["operation"] !== erpPurchasesOperation
	)
		return invalid();
	const payload = value["payload"];
	if (
		!record(payload) ||
		!fields(payload, ["actorId", "groups"]) ||
		!isId(payload["actorId"])
	)
		return invalid();
	const groups = payload["groups"];
	if (
		!Array.isArray(groups) ||
		groups.length < 1 ||
		groups.length > maxGroups
	)
		return invalid();
	const seen = new Set<string>();
	for (const group of groups) {
		if (
			!record(group) ||
			!fields(group, groupFields) ||
			typeof group["note"] !== "string" ||
			group["note"].length > 60 ||
			seen.has(group["note"].toUpperCase()) ||
			!Array.isArray(group["items"]) ||
			groupFields
				.slice(1, -1)
				.some(
					(key) =>
						group[key] != null && typeof group[key] !== "string",
				)
		)
			return invalid();
		seen.add(group["note"].toUpperCase());
		if (
			group["items"].some(
				(item) =>
					!record(item) ||
					!fields(item, itemFields) ||
					itemFields.some((key) => typeof item[key] !== "string"),
			)
		)
			return invalid();
	}
	return { actorId: payload["actorId"], groups: groups as Group[] };
}

function decimal(input: string, scale: number): number | null {
	const value = input.trim();
	if (!/^\d{1,12}(?:[.,]\d{1,3})?$/.test(value)) return null;
	const [whole, fraction = ""] = value.split(/[,.]/);
	if (fraction.replace(/0+$/, "").length > scale) return null;
	return Number(fraction ? `${whole}.${fraction}` : whole);
}

function readHeader(group: Group): Header | null {
	const customerErp = group.customerErp?.trim() ?? "";
	const date = group.date?.trim() ?? "";
	const amount = decimal(group.amount ?? "", 2);
	const payment = group.payment?.trim() ?? "";
	const operatorErp = group.operatorErp?.trim() ?? "";
	const type = group.type?.trim().toUpperCase() || "NF";
	const situation = group.situation?.trim().toUpperCase() || null;
	const dateValue = new Date(date);
	if (
		!identifier.test(customerErp) ||
		customerErp.length > 20 ||
		/^0+$/.test(customerErp) ||
		!/^[1-9]\d{3}-\d{2}-\d{2}$/.test(date) ||
		!Number.isFinite(+dateValue) ||
		dateValue.toISOString().slice(0, 10) !== date ||
		amount === null ||
		!safeText(payment, 255) ||
		(operatorErp &&
			(!identifier.test(operatorErp) || operatorErp.length > 255)) ||
		!/^[A-Z0-9]{1,10}$/.test(type) ||
		(situation !== null && !["F", "C"].includes(situation))
	)
		return null;
	return {
		customerErp,
		date,
		amount,
		payment: payment || null,
		operatorErp,
		type,
		situation,
		invoiced:
			type === "NF" || type === "VD" || situation === "F" ? "S" : "N",
	};
}

function quantityFits(quantity: number, column: QuantityColumn): boolean {
	const integerMax: Record<string, number> = {
		tinyint: 127,
		smallint: 32767,
		mediumint: 8388607,
		int: 2147483647,
		bigint: Number.MAX_SAFE_INTEGER,
	};
	const max = integerMax[column.dataType];
	if (max) {
		return (
			Number.isInteger(quantity) &&
			quantity <=
				(column.columnType.includes("unsigned") &&
				column.dataType !== "bigint"
					? max * 2 + 1
					: max)
		);
	}
	if (column.dataType === "decimal" || column.scale !== null) {
		const scale = Number(column.scale);
		return (
			quantity < 10 ** (Number(column.precision) - scale) &&
			quantity === Number(quantity.toFixed(Math.min(scale, 3)))
		);
	}
	return (
		column.dataType === "double" ||
		(column.dataType === "float" &&
			Number(Math.fround(quantity).toPrecision(7)) === quantity)
	);
}

function readItems(
	inputs: InputItem[],
	quantityColumn: QuantityColumn,
): Map<string, Item> | string {
	const items = new Map<string, Item>();
	for (const input of inputs) {
		const product = input.product.trim();
		const description = input.description.trim();
		const unit = input.unit.trim();
		const quantity = decimal(input.quantity, 3);
		const unitValue = decimal(input.unitValue, 2);
		const discount = decimal(input.discount, 2);
		if (
			!identifier.test(product) ||
			product.length > 15 ||
			!description ||
			!safeText(description, 100) ||
			!safeText(unit, 15) ||
			quantity === null ||
			quantity <= 0 ||
			unitValue === null ||
			discount === null
		)
			return "ITEM_INVALIDO";
		if (!quantityFits(quantity, quantityColumn))
			return "QUANTIDADE_INCOMPATIVEL";
		const item = {
			product,
			description,
			unit,
			quantity,
			unitValue,
			discount,
		};
		const key = product.toUpperCase();
		const previous = items.get(key);
		if (previous && JSON.stringify(previous) !== JSON.stringify(item))
			return "PRODUTO_REPETIDO_COM_DIVERGENCIA";
		items.set(key, item);
	}
	return items;
}

async function assertSchema(tx: TenantTransaction): Promise<QuantityColumn> {
	const keys = await tx.execute<
		{
			tableName: string;
			indexName: string;
			columns: string;
			partial: number;
		}[]
	>(
		"SELECT TABLE_NAME AS tableName,INDEX_NAME AS indexName,GROUP_CONCAT(UPPER(COLUMN_NAME) ORDER BY SEQ_IN_INDEX) AS columns,MAX(SUB_PART IS NOT NULL) AS partial FROM information_schema.STATISTICS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('compras','itens_compra','crm_erp_purchase_sources') AND NON_UNIQUE=0 GROUP BY TABLE_NAME,INDEX_NAME",
	);
	const includes = (table: string, columns: string) =>
		keys.some(
			(key) =>
				key.tableName === table &&
				key.columns === columns &&
				Number(key.partial) === 0,
		);
	const itemIndexSupported = keys
		.filter((key) => key.tableName === "itens_compra")
		.every(
			(key) => key.columns === "CODIGO" || key.columns === "NOTA,CODPROD",
		);
	const columns = await tx.execute<QuantityColumn[]>(
		"SELECT DATA_TYPE AS dataType,COLUMN_TYPE AS columnType,NUMERIC_PRECISION AS `precision`,NUMERIC_SCALE AS scale FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='itens_compra' AND COLUMN_NAME='QDT'",
	);
	const triggers = await tx.execute<unknown[]>(
		"SELECT 1 FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE IN ('compras','itens_compra','clientes','crm_erp_purchase_sources') LIMIT 1",
	);
	const quantity = columns[0];
	if (
		!includes("compras", "DESCRICAO") ||
		!includes("itens_compra", "NOTA,CODPROD") ||
		!includes("crm_erp_purchase_sources", "PURCHASE_ID") ||
		!includes("crm_erp_purchase_sources", "NOTE") ||
		!itemIndexSupported ||
		triggers.length ||
		!quantity ||
		![
			"tinyint",
			"smallint",
			"mediumint",
			"int",
			"bigint",
			"decimal",
			"double",
			"float",
		].includes(quantity.dataType)
	) {
		throw new TenantDatabaseError("TENANT_ERP_PURCHASE_SCHEMA_UNSUPPORTED");
	}
	return quantity;
}

/** Return the original supplied key beside each match, including a potential collation-equivalent conflict. */
async function lookup<T extends { inputKey: string }>(
	tx: TenantTransaction,
	keys: string[],
	select: string,
	join: string,
): Promise<Map<string, T[]>> {
	const result = new Map<string, T[]>();
	if (!keys.length) return result;
	const input = keys
		.map((_, i) => (i === 0 ? "SELECT ? AS inputKey" : "SELECT ?"))
		.join(" UNION ALL ");
	const rows = await tx.execute<T[]>(
		`SELECT incoming.inputKey,${select} FROM (${input}) incoming STRAIGHT_JOIN ${join} ORDER BY incoming.inputKey FOR UPDATE`,
		keys,
	);
	for (const row of rows) {
		const matches = result.get(row.inputKey);
		if (matches) matches.push(row);
		else result.set(row.inputKey, [row]);
	}
	return result;
}

const purchaseColumns =
	"p.CODIGO AS id,p.DESCRICAO AS note,p.CLIENTE AS customerId,CAST(p.DATA AS CHAR) AS date,p.VALOR AS amount,p.FORMA_PGTO AS payment,p.OPERADOR AS operatorId,p.TIPO AS type,p.SITUACAO AS situation,p.FATURADO AS invoiced";
const placeholders = (values: readonly unknown[]) =>
	values.map(() => "?").join(",");
type PurchaseWrite = Omit<PurchaseRow, "id">;
const purchaseValues = (row: PurchaseWrite): SqlValue[] => [
	row.note,
	row.customerId,
	row.date,
	row.amount,
	row.payment,
	row.operatorId,
	row.type,
	row.situation,
	row.invoiced,
];

async function writeRows(
	tx: TenantTransaction,
	statement: string,
	params: SqlValue[],
	count: number,
): Promise<void> {
	const result = await tx.execute<{ affectedRows: number }>(
		statement,
		params,
	);
	if (result.affectedRows !== count)
		throw new TenantDatabaseError("TENANT_TRANSACTION_AFFECTED_ROWS");
}

async function insertRows(
	tx: TenantTransaction,
	insert: string,
	rows: SqlValue[][],
): Promise<void> {
	if (!rows.length) return;
	await writeRows(
		tx,
		`${insert} VALUES ${rows.map((row) => `(${placeholders(row)})`).join(",")}`,
		rows.flat(),
		rows.length,
	);
}

function inputTable(
	columns: readonly string[],
	rows: readonly unknown[],
): string {
	return rows
		.map(
			(_, index) =>
				`SELECT ${columns.map((column) => (index === 0 ? `? AS ${column}` : "?")).join(",")}`,
		)
		.join(" UNION ALL ");
}

function samePurchase(old: PurchaseRow, next: PurchaseWrite): boolean {
	return purchaseValues(old).every(
		(value, index) => value === purchaseValues(next)[index],
	);
}

type Work = {
	group: Group;
	header: Header | null;
	items: Map<string, Item>;
	old?: PurchaseRow;
	purchase?: PurchaseWrite;
	changedItems: { item: Item; exists: boolean }[];
	result: Result;
};

export async function importErpPurchases(
	tx: TenantTransaction,
	command: Command,
): Promise<{ results: Result[] }> {
	const actors = await tx.execute<{ active: string; level: string }[]>(
		"SELECT ATIVO AS active,NIVEL AS level FROM operadores WHERE CODIGO=? FOR UPDATE",
		[command.actorId],
	);
	if (
		actors.length !== 1 ||
		actors[0]?.active !== "SIM" ||
		actors[0].level !== "ADMIN"
	) {
		throw new TenantDatabaseError("TENANT_IMPORT_FORBIDDEN");
	}
	const quantity = await assertSchema(tx);
	const results = new Map<string, Result>();
	const invalid = (note: string, reason: string) => {
		results.set(note, { note, status: "invalid", reason });
	};
	const work: Work[] = [];
	for (const group of command.groups) {
		const hasHeader = [
			group.customerErp,
			group.date,
			group.amount,
			group.type,
			group.situation,
			group.payment,
			group.operatorErp,
		].some((value) => value != null);
		const header = hasHeader ? readHeader(group) : null;
		const items = readItems(group.items, quantity);
		const reason = !identifier.test(group.note)
			? "NOTA_INVALIDA"
			: hasHeader && !header
				? "COMPRA_INVALIDA"
				: typeof items === "string"
					? items
					: !hasHeader && !items.size
						? "NOTA_SEM_DADOS"
						: null;
		if (reason || typeof items === "string") {
			invalid(group.note, reason ?? (items as string));
			continue;
		}
		work.push({
			group,
			header,
			items,
			changedItems: [],
			result: { note: group.note, status: "unchanged" },
		});
	}
	const headers = work.flatMap((entry) =>
		entry.header ? [entry.header] : [],
	);
	const clientKeys = [
		...new Set(headers.map((header) => header.customerErp)),
	];
	const operatorKeys = [
		...new Set(headers.map((header) => header.operatorErp).filter(Boolean)),
	];
	const notes = work.map((entry) => entry.group.note);
	const clients = await lookup<{ inputKey: string; id: number }>(
		tx,
		clientKeys,
		"c.CODIGO AS id",
		"clientes c ON c.COD_ERP=incoming.inputKey AND c.CODIGO>0",
	);
	const operators = await lookup<{ inputKey: string; id: number }>(
		tx,
		operatorKeys,
		"o.CODIGO AS id",
		"operadores o ON o.CODIGO_ERP=incoming.inputKey AND o.CODIGO>0",
	);
	const purchases = await lookup<PurchaseRow & { inputKey: string }>(
		tx,
		notes,
		purchaseColumns,
		"compras p ON p.DESCRICAO=incoming.inputKey",
	);
	const sources = await lookup<SourceRow & { inputKey: string }>(
		tx,
		notes,
		"s.purchase_id AS purchaseId,s.customer_id AS customerId,s.note AS note",
		"crm_erp_purchase_sources s ON s.note=incoming.inputKey",
	);

	const accepted = work.filter((entry) => {
		const {
			group: { note },
			header,
		} = entry;
		const oldRows = purchases.get(note) ?? [];
		const sourceRows = sources.get(note) ?? [];
		const old = oldRows[0];
		const source = sourceRows[0];
		if (
			oldRows.length > 1 ||
			sourceRows.length > 1 ||
			(old &&
				(!source ||
					!isId(old.id) ||
					old.note !== note ||
					source.note !== note ||
					source.purchaseId !== old.id ||
					source.customerId !== old.customerId)) ||
			(!old && source)
		) {
			invalid(note, "NOTA_CONFLITA_COM_HISTORICO");
			return false;
		}
		if (old) entry.old = old;
		if (!header) {
			if (!old) invalid(note, "NOTA_ERP_NAO_ENCONTRADA");
			return !!old;
		}
		const matchedClients = clients.get(header.customerErp) ?? [];
		const customerId = matchedClients[0]?.id;
		if (matchedClients.length !== 1 || !isId(customerId)) {
			invalid(
				note,
				matchedClients.length
					? "CLIENTE_ERP_AMBIGUO"
					: "CLIENTE_ERP_NAO_ENCONTRADO",
			);
			return false;
		}
		if (old && old.customerId !== customerId) {
			invalid(note, "NOTA_DE_OUTRO_CLIENTE");
			return false;
		}
		const matchedOperators = operators.get(header.operatorErp) ?? [];
		if (matchedOperators.length > 1) {
			invalid(note, "OPERADOR_ERP_AMBIGUO");
			return false;
		}
		if (
			header.operatorErp &&
			!/^0+$/.test(header.operatorErp) &&
			!matchedOperators.length
		) {
			entry.result.reason = "OPERADOR_ERP_NAO_ENCONTRADO";
		}
		entry.purchase = {
			note,
			customerId,
			date: header.date,
			amount: header.amount,
			payment: header.payment ?? old?.payment ?? null,
			operatorId: matchedOperators[0]?.id ?? old?.operatorId ?? null,
			type: header.type,
			situation: header.situation,
			invoiced: header.invoiced,
		};
		return true;
	});

	const existingIds = accepted.flatMap((entry) =>
		entry.old && entry.items.size ? [String(entry.old.id)] : [],
	);
	const existingItems = await lookup<Item & { inputKey: string }>(
		tx,
		existingIds,
		"i.CODPROD AS product,i.DESCRICAO AS description,i.QDT AS quantity,i.UN_MEDIDA AS unit,i.VALOR_UN AS unitValue,i.DESCONTO AS discount",
		"itens_compra i ON i.NOTA=incoming.inputKey",
	);
	const compatible = accepted.filter((entry) => {
		const stored = new Map(
			(existingItems.get(String(entry.old?.id)) ?? []).map((item) => [
				item.product.toUpperCase(),
				item,
			]),
		);
		for (const [key, item] of entry.items) {
			const before = stored.get(key);
			if (before && before.product !== item.product) {
				invalid(entry.group.note, "PRODUTO_CONFLITA_COM_HISTORICO");
				return false;
			}
			if (
				!before ||
				before.description !== item.description ||
				before.unit !== item.unit ||
				before.quantity === null ||
				Number(before.quantity) !== item.quantity ||
				before.unitValue === null ||
				Number(before.unitValue) !== item.unitValue ||
				before.discount === null ||
				Number(before.discount) !== item.discount
			)
				entry.changedItems.push({ item, exists: !!before });
		}
		return true;
	});

	const creates = compatible.filter((entry) => !entry.old);
	const updates = compatible.filter(
		(entry) =>
			entry.old &&
			entry.purchase &&
			!samePurchase(entry.old, entry.purchase),
	);
	await insertRows(
		tx,
		"INSERT INTO compras (DESCRICAO,CLIENTE,DATA,VALOR,FORMA_PGTO,OPERADOR,TIPO,SITUACAO,FATURADO)",
		creates.map((entry) => purchaseValues(entry.purchase!)),
	);
	const inserted = await lookup<PurchaseRow & { inputKey: string }>(
		tx,
		creates.map((entry) => entry.group.note),
		purchaseColumns,
		"compras p ON p.DESCRICAO=incoming.inputKey",
	);
	for (const entry of creates) {
		const rows = inserted.get(entry.group.note) ?? [];
		if (
			rows.length !== 1 ||
			!rows[0] ||
			!isId(rows[0].id) ||
			!samePurchase(rows[0], entry.purchase!)
		) {
			throw new TenantDatabaseError("TENANT_TRANSACTION_AFFECTED_ROWS");
		}
		entry.old = rows[0];
		entry.result.status = "inserted";
	}
	await insertRows(
		tx,
		"INSERT INTO crm_erp_purchase_sources (purchase_id,customer_id,note)",
		creates.map((entry) => [
			entry.old!.id,
			entry.old!.customerId,
			entry.group.note,
		]),
	);
	if (updates.length) {
		const revised = inputTable(
			[
				"id",
				"customerId",
				"purchaseDate",
				"amount",
				"payment",
				"operatorId",
				"purchaseType",
				"situation",
				"invoiced",
			],
			updates,
		);
		await writeRows(
			tx,
			`UPDATE compras p INNER JOIN (${revised}) r ON p.CODIGO=r.id AND p.CLIENTE=r.customerId SET p.DATA=r.purchaseDate,p.VALOR=r.amount,p.FORMA_PGTO=r.payment,p.OPERADOR=r.operatorId,p.TIPO=r.purchaseType,p.SITUACAO=r.situation,p.FATURADO=r.invoiced`,
			updates.flatMap((entry) => [
				entry.old!.id,
				...purchaseValues(entry.purchase!).slice(1),
			]),
			updates.length,
		);
		for (const entry of updates) entry.result.status = "updated";
	}
	const newItems: SqlValue[][] = [],
		updatedItems: SqlValue[][] = [];
	const datesByCustomer = new Map<number, string>();
	for (const entry of compatible) {
		const purchase = entry.purchase;
		for (const { item, exists } of entry.changedItems) {
			(exists ? updatedItems : newItems).push([
				String(entry.old!.id),
				item.product,
				item.description,
				item.quantity,
				item.unit,
				item.unitValue,
				item.discount,
			]);
		}
		if (entry.result.status === "unchanged" && entry.changedItems.length)
			entry.result.status = "updated";
		if (
			purchase?.invoiced === "S" &&
			purchase.situation !== "C" &&
			purchase.date &&
			purchase.date >= "1970-01-01"
		) {
			const before = datesByCustomer.get(purchase.customerId) ?? "";
			if (purchase.date > before)
				datesByCustomer.set(purchase.customerId, purchase.date);
		}
		results.set(entry.group.note, entry.result);
	}
	await insertRows(
		tx,
		"INSERT INTO itens_compra (NOTA,CODPROD,DESCRICAO,QDT,UN_MEDIDA,VALOR_UN,DESCONTO)",
		newItems,
	);
	if (updatedItems.length) {
		const revised = inputTable(
			[
				"purchaseId",
				"product",
				"itemDescription",
				"quantity",
				"unit",
				"unitValue",
				"discount",
			],
			updatedItems,
		);
		await writeRows(
			tx,
			`UPDATE itens_compra i INNER JOIN (${revised}) r ON i.NOTA=r.purchaseId AND BINARY i.CODPROD=BINARY r.product SET i.DESCRICAO=r.itemDescription,i.QDT=r.quantity,i.UN_MEDIDA=r.unit,i.VALOR_UN=r.unitValue,i.DESCONTO=r.discount`,
			updatedItems.flat(),
			updatedItems.length,
		);
	}
	if (datesByCustomer.size) {
		const entries = [...datesByCustomer];
		const dates = entries
			.map((_, i) =>
				i === 0 ? "SELECT ? AS id,? AS latest" : "SELECT ?,?",
			)
			.join(" UNION ALL ");
		await tx.execute(
			`UPDATE clientes c INNER JOIN (${dates}) imported ON imported.id=c.CODIGO SET c.DATA_ULT_COMPRA=imported.latest WHERE c.DATA_ULT_COMPRA IS NULL OR c.DATA_ULT_COMPRA<imported.latest`,
			entries.flat(),
		);
	}
	return { results: command.groups.map((group) => results.get(group.note)!) };
}
