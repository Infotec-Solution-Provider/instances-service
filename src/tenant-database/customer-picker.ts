import type { TenantTransaction } from "./transaction";
import { civilTime } from "./schedule-window-rules";

export function pickerCatalogs(filters: CustomerFilters) {
	const catalogs: string[] = [];
	if (filters.segment) catalogs.push("segmentos");
	if (filters.group) catalogs.push("grupos");
	if (filters.origin) catalogs.push("origens_sgr");
	if (filters.unit) catalogs.push("unidades");
	if (filters.media) catalogs.push("midias");
	if (filters.contactName || filters.contactRole || filters.contactRoleId)
		catalogs.push("contatos");
	if (filters.contactRole) catalogs.push("cargos");
	return catalogs;
}

export function customerPickerTables(filters: CustomerFilters) {
	return ["clientes", "operadores", "campanhas", ...pickerCatalogs(filters)];
}
const date = (text: string) =>
	text.length === 10 && Number.isFinite(civilTime(text + " 00:00:00"));
const marks = (ids: readonly unknown[]) => ids.map(() => "?").join(",");
const presenceFields = [
	"hasDocument",
	"hasErpCode",
	"hasPhone",
	"hasEmail",
	"hasCampaign",
] as const;
const lookupFields = [
	"contactRole",
	"owner",
	"unit",
	"segment",
	"group",
	"origin",
	"media",
	"campaign",
] as const;
const selectionFields = [
	...lookupFields.map((field) => `${field}Id` as const),
	"state",
	"assignment",
] as const;
const textFields = [
	...presenceFields,
	...lookupFields,
	"search",
	"name",
	"tradeName",
	"document",
	"stateRegistration",
	"crmCode",
	"erpCode",
	"ddd",
	"phone",
	"email",
	"contactName",
	"street",
	"neighborhood",
	"zipCode",
	"city",
	"personType",
	"status",
	"registeredFrom",
	"registeredTo",
] as const;
const customerFields = [...textFields, ...selectionFields, "cityExact"];
type SelectionField = (typeof selectionFields)[number];
type Municipality = { state: string; city: string };
export type CustomerFilters = Partial<
	Record<(typeof textFields)[number], string> &
		Record<SelectionField, string | string[]> & {
			cityExact: string | Municipality[];
		}
>;
const asList = (value: string | string[]) =>
	Array.isArray(value) ? value : [value];
const validText = (value: unknown): value is string =>
	typeof value === "string" &&
	value.length > 0 &&
	value.length <= 120 &&
	value === value.trim();
const validState = (value: unknown): value is string =>
	typeof value === "string" && /^[a-z]{2}$/i.test(value);

function parseSelection(
	key: SelectionField,
	raw: unknown,
	invalid: () => never,
) {
	const items = Array.isArray(raw) ? raw : [raw];
	const limit = key === "state" ? 27 : key === "assignment" ? 3 : 1000;
	if (!items.length || items.length > limit) return invalid();
	const choices = new Set<string>();
	for (const item of items) {
		if (!validText(item)) return invalid();
		let value = item;
		if (key === "state") {
			if (!validState(item)) return invalid();
			value = item.toUpperCase();
		} else if (key === "assignment") {
			if (!["operator", "representative", "none"].includes(item))
				return invalid();
		} else if (!/^[1-9]\d{0,9}$/.test(item) || Number(item) > 2147483647)
			return invalid();
		if (choices.has(value)) return invalid();
		choices.add(value);
	}
	const values = [...choices];
	return Array.isArray(raw) ? values : values[0]!;
}

function parseCities(
	raw: unknown,
	selected: CustomerFilters["state"],
	invalid: () => never,
) {
	if (validText(raw)) return raw;
	if (!selected || !Array.isArray(raw) || !raw.length || raw.length > 1000)
		return invalid();
	const states = new Set(asList(selected));
	const seen = new Set<string>();
	const cities: Municipality[] = [];
	for (const item of raw) {
		if (
			!item ||
			typeof item !== "object" ||
			Array.isArray(item) ||
			Object.keys(item).length !== 2 ||
			!Object.hasOwn(item, "state") ||
			!Object.hasOwn(item, "city") ||
			!validState(item.state) ||
			!validText(item.city)
		)
			return invalid();
		const state = item.state.toUpperCase();
		const city = item.city;
		const key =
			state + city.normalize("NFD").replace(/\p{M}/gu, "").toUpperCase();
		if (!states.has(state) || seen.has(key)) return invalid();
		seen.add(key);
		cities.push({ state, city });
	}
	return cities;
}

export function parsePicker(
	{ criteria, page }: { criteria: unknown; page: unknown },
	invalid: () => never,
) {
	if (
		typeof page !== "number" ||
		!Number.isSafeInteger(page) ||
		page < 1 ||
		page > 1000000 ||
		!criteria ||
		typeof criteria !== "object" ||
		Array.isArray(criteria)
	)
		return invalid();
	const input = criteria as Record<string, unknown>;
	if (
		Object.keys(input).some(
			(key) => !customerFields.some((field) => field === key),
		)
	)
		return invalid();
	const parsed: CustomerFilters = {};
	for (const key of textFields) {
		const raw = input[key];
		if (raw === undefined) continue;
		if (!validText(raw)) return invalid();
		const term = raw;
		if (
			((key === "document" || key === "phone") &&
				(!/^[\d\s()+./-]+$/.test(term) || !/\d/.test(term))) ||
			(key === "crmCode" && !/^\d{1,10}$/.test(term)) ||
			(key === "ddd" && !/^\d{1,2}$/.test(term)) ||
			(key === "stateRegistration" && !/[a-z0-9]/i.test(term)) ||
			(key === "zipCode" &&
				!/^\d{1,8}$/.test(term.replace(/[ .-]/g, ""))) ||
			(presenceFields.some((field) => field === key) &&
				!["yes", "no"].includes(term)) ||
			(key === "personType" && !["F", "J"].includes(term)) ||
			(key === "status" && !["SIM", "NAO"].includes(term)) ||
			((key === "registeredFrom" || key === "registeredTo") &&
				!date(term))
		)
			return invalid();
		parsed[key] = term;
	}
	for (const key of selectionFields) {
		if (input[key] !== undefined)
			parsed[key] = parseSelection(key, input[key], invalid);
	}
	if (input["cityExact"] !== undefined)
		parsed.cityExact = parseCities(
			input["cityExact"],
			parsed.state,
			invalid,
		);
	for (const field of lookupFields)
		if (parsed[field] && parsed[`${field}Id`]) return invalid();
	const assignments = parsed.assignment && asList(parsed.assignment);
	if (
		(parsed.cityExact && parsed.city) ||
		(parsed.hasDocument === "no" && parsed.document) ||
		(parsed.hasErpCode === "no" && parsed.erpCode) ||
		(parsed.hasPhone === "no" && (parsed.phone || parsed.ddd)) ||
		(parsed.hasEmail === "no" && parsed.email) ||
		(parsed.hasCampaign === "no" &&
			(parsed.campaign || parsed.campaignId)) ||
		(parsed.ownerId && assignments && !assignments.includes("operator")) ||
		(parsed.owner && assignments?.length === 1 && assignments[0] === "none")
	)
		return invalid();
	if (
		parsed.registeredFrom &&
		parsed.registeredTo &&
		parsed.registeredFrom > parsed.registeredTo
	)
		return invalid();
	return { filters: parsed, page };
}

type Candidate = {
	id: number;
	name: string | null;
	tradeName: string | null;
	city: string | null;
	state: string | null;
	document: string | null;
	phone: string | null;
	email: string | null;
	ownerName: string | null;
	campaignName: string | null;
	erpCode: string | null;
	status: string | null;
	removed: number;
	historicalName: string | null;
};

const pageSize = 25;
const clean = (column: string) =>
	`NULLIF(CONVERT(TRIM(${column}) USING utf8mb4),'')`;
const owner = `CASE WHEN cli.OPERADOR=-2 THEN 'Representante' WHEN cli.OPERADOR>0 THEN ${clean("owner.NOME")} END`;
// The tenant may run MySQL 5.5. Normalize the punctuation accepted by the
// dialog without requiring REGEXP_REPLACE or a function installed on the CRM.
const normalized = (column: string) =>
	[" ", "(", ")", ".", "-", "/", "+"].reduce(
		(value, char) => `REPLACE(${value},'${char}','')`,
		column,
	);
const digits = (value: string) => value.replace(/\D/g, "");
function phoneMatch(
	phone: string | undefined,
	ddd: string | undefined,
	values: unknown[],
) {
	const number = phone ? digits(phone).replace(/^55(?=\d{10,11}$)/, "") : "";
	const conditions = [1, 2, 3].map((index) => {
		const local = normalized("cli.FONE" + index);
		const national = `CASE WHEN LENGTH(${local}) IN (8,9) AND cli.AREA${index} BETWEEN 11 AND 99 THEN CONCAT(cli.AREA${index},${local})
		  WHEN LENGTH(${local}) IN (12,13) AND LEFT(${local},2)='55' THEN SUBSTRING(${local},3) ELSE ${local} END`;
		const terms: string[] = [];
		if (ddd) {
			terms.push(
				`LENGTH(${national}) IN (10,11) AND LEFT(${national},2)=?`,
			);
			values.push(ddd);
		}
		if (number) {
			terms.push(`LOCATE(?,${national})>0`);
			values.push(number);
		}
		return "(" + terms.join(" AND ") + ")";
	});
	return "(" + conditions.join(" OR ") + ")";
}

function criteria(filters: CustomerFilters, history: boolean, id: string) {
	const where: string[] = [],
		values: unknown[] = [],
		having: string[] = [],
		havingValues: unknown[] = [],
		joins: string[] = [];
	const contains = (column: string) =>
		`LOCATE(?,CONVERT(${column} USING utf8mb4))>0`;
	const text = (column: string, value?: string, join?: string) => {
		if (!value) return;
		if (join) joins.push(join);
		where.push(contains(column));
		values.push(value);
	};
	const oneOf = (column: string, options: (string | number)[]) => {
		values.push(...options);
		return options.length === 1
			? column + "=?"
			: `${column} IN (${marks(options)})`;
	};
	const exact = (column: string, value?: string | number) => {
		if (value !== undefined) where.push(oneOf(column, [value]));
	};
	// Matching an old name selects the customer identity. All its authorized
	// appointments still count, including transfers after a subsequent rename.
	const byName = (term: string, quick: boolean) => {
		const terms = [contains("cli.RAZAO")],
			params: unknown[] = [term];
		if (history) {
			terms.push(contains("x.customer_name"));
			params.push(term);
		}
		if (quick) {
			terms.push(
				contains("cli.FANTASIA"),
				contains("cli.COD_ERP"),
				contains(`CAST(${id} AS CHAR)`),
			);
			params.push(term, term, term);
			if (/^[\d\s()+./-]+$/.test(term) && digits(term)) {
				terms.push(contains(normalized("cli.CPF_CNPJ")));
				params.push(digits(term));
				terms.push(phoneMatch(term, undefined, params));
			}
		}
		const expression = "(" + terms.join(" OR ") + ")";
		if (history) {
			having.push(`MAX(${expression})=1`);
			havingValues.push(...params);
		} else {
			where.push(expression);
			values.push(...params);
		}
	};
	if (filters.name) byName(filters.name, false);
	if (filters.search) byName(filters.search, true);
	text("cli.FANTASIA", filters.tradeName);
	if (filters.document)
		text(normalized("cli.CPF_CNPJ"), digits(filters.document));
	if (filters.stateRegistration)
		text(
			normalized("cli.IE_RG"),
			filters.stateRegistration.replace(/[ ()./+-]/g, ""),
		);
	if (filters.crmCode) exact(id, Number(filters.crmCode));
	exact("cli.COD_ERP", filters.erpCode);
	if (filters.phone || filters.ddd)
		where.push(phoneMatch(filters.phone, filters.ddd, values));
	if (filters.email) {
		where.push(`(${contains("cli.EMAIL")} OR ${contains("cli.EMAIL2")})`);
		values.push(filters.email, filters.email);
	}
	// Both conditions must refer to the same contact. A direct join would
	// multiply the appointment or request count for a customer with many contacts.
	if (filters.contactName || filters.contactRole || filters.contactRoleId) {
		const contact = ["ct.CLIENTE=cli.CODIGO"];
		if (filters.contactName) {
			contact.push(contains("ct.NOME"));
			values.push(filters.contactName);
		}
		if (filters.contactRole) {
			contact.push(contains("job.DESCRICAO"));
			values.push(filters.contactRole);
		}
		if (filters.contactRoleId)
			contact.push(
				oneOf("ct.CARGO", asList(filters.contactRoleId).map(Number)),
			);
		const job = filters.contactRole
			? "JOIN cargos job ON job.CODIGO=ct.CARGO"
			: "";
		where.push(
			`EXISTS (SELECT 1 FROM contatos ct ${job} WHERE ${contact.join(" AND ")})`,
		);
	}
	text("cli.END_RUA", filters.street);
	text("cli.BAIRRO", filters.neighborhood);
	if (filters.zipCode) {
		where.push(`LOCATE(?,${normalized("cli.CEP")})=1`);
		values.push(digits(filters.zipCode));
	}
	text("cli.CIDADE", filters.city);
	const cityColumn =
		"CONVERT(TRIM(cli.CIDADE) USING utf8mb4) COLLATE utf8mb4_unicode_ci";
	if (Array.isArray(filters.cityExact)) {
		// Group by state to keep homonyms distinct and bound the SQL to 27 branches.
		const groups = new Map<string, string[]>();
		for (const { state, city } of filters.cityExact) {
			const cities = groups.get(state);
			if (cities) cities.push(city);
			else groups.set(state, [city]);
		}
		const conditions = [...groups].map(([state, cities]) => {
			values.push(state);
			return `(cli.ESTADO=? AND ${oneOf(cityColumn, cities)})`;
		});
		where.push("(" + conditions.join(" OR ") + ")");
	} else {
		exact(cityColumn, filters.cityExact);
		if (filters.state)
			where.push(oneOf("cli.ESTADO", asList(filters.state)));
	}
	if (filters.personType)
		exact("cli.PESSOA", filters.personType === "F" ? "FIS" : "JUR");
	exact("cli.ATIVO", filters.status);
	// A deleted customer can still match a historical name, but cannot
	// be counted as a current registration with missing contact details.
	if (
		history &&
		(filters.assignment || presenceFields.some((key) => filters[key]))
	)
		where.push("cli.CODIGO IS NOT NULL");
	const presence = (choice: string | undefined, expression: string) => {
		if (choice)
			where.push(
				`COALESCE((${expression}),0)=${choice === "yes" ? 1 : 0}`,
			);
	};
	presence(filters.hasDocument, "cli.CPF_CNPJ REGEXP '[0-9]'");
	presence(filters.hasErpCode, "TRIM(cli.COD_ERP)<>''");
	presence(
		filters.hasPhone,
		"cli.FONE1 REGEXP '[0-9]' OR cli.FONE2 REGEXP '[0-9]' OR cli.FONE3 REGEXP '[0-9]'",
	);
	presence(filters.hasEmail, "TRIM(cli.EMAIL)<>'' OR TRIM(cli.EMAIL2)<>''");
	presence(filters.hasCampaign, "cli.COD_CAMPANHA>0");
	if (filters.assignment) {
		const choices = asList(filters.assignment);
		const conditions = [];
		if (choices.includes("operator")) conditions.push("cli.OPERADOR>0");
		if (choices.includes("representative"))
			conditions.push("cli.OPERADOR=-2");
		if (choices.includes("none"))
			conditions.push("COALESCE(cli.OPERADOR,0)=0");
		where.push("(" + conditions.join(" OR ") + ")");
	}
	if (filters.registeredFrom) {
		where.push("cli.DATACAD>=?");
		values.push(filters.registeredFrom);
	}
	if (filters.registeredTo) {
		where.push("cli.DATACAD<=?");
		values.push(filters.registeredTo + " 23:59:59");
	}
	// Option IDs refer to the current customer, independently of any
	// appointment, request or campaign selected in the parent operation.
	for (const [field, column] of [
		["ownerId", "cli.OPERADOR"],
		["unitId", "cli.COD_UNIDADE"],
		["segmentId", "cli.SEGMENTO"],
		["groupId", "cli.GRUPO"],
		["originId", "cli.ORIGEM"],
		["mediaId", "cli.COD_MIDIA"],
		["campaignId", "cli.COD_CAMPANHA"],
	] as const) {
		const selected = filters[field];
		if (selected) where.push(oneOf(column, asList(selected).map(Number)));
	}
	text(
		owner,
		filters.owner,
		"LEFT JOIN operadores owner ON owner.CODIGO=cli.OPERADOR",
	);
	text(
		"seg.NOME",
		filters.segment,
		"JOIN segmentos seg ON seg.CODIGO=cli.SEGMENTO",
	);
	text(
		"grp.DESCRICAO",
		filters.group,
		"JOIN grupos grp ON grp.CODIGO=cli.GRUPO",
	);
	text(
		"orig.DESCRICAO",
		filters.origin,
		"JOIN origens_sgr orig ON orig.CODIGO=cli.ORIGEM",
	);
	text(
		"ca.NOME",
		filters.campaign,
		"JOIN campanhas ca ON ca.CODIGO=cli.COD_CAMPANHA",
	);
	text(
		"unit.DESCRICAO",
		filters.unit,
		"JOIN unidades unit ON unit.CODIGO=cli.COD_UNIDADE",
	);
	text(
		"media.NOME",
		filters.media,
		"JOIN midias media ON media.CODIGO=cli.COD_MIDIA",
	);
	return { where, values, having, havingValues, joins };
}

/** A origem e as condições SQL são exclusivas dos repositórios autorizados. */
export async function queryCustomers(
	tx: TenantTransaction,
	input: { filters: CustomerFilters; page: number },
	{
		id,
		from,
		clauses,
		values,
	}: { id: string; from: string; clauses: string[]; values: unknown[] },
	history = false,
) {
	const search = criteria(input.filters, history, id);
	const where = [...clauses, ...search.where];
	const params = [...values, ...search.values, ...search.havingValues];
	const grouped = `${from} ${search.joins.join(" ")}
	 ${where.length ? "WHERE " + where.join(" AND ") : ""} GROUP BY ${id}
	 ${search.having.length ? "HAVING " + search.having.join(" AND ") : ""}`;
	const [totalRow] = await tx.execute<{ n: number }[]>(
		`SELECT COUNT(*) AS n FROM (SELECT ${id} AS id ${grouped}) eligible`,
		params,
	);
	const total = Number(totalRow?.n ?? 0),
		offset = (input.page - 1) * pageSize;
	if (offset >= total) return { items: [], total, pageSize };
	const currentName = `COALESCE(${clean("cli.RAZAO")},${clean("cli.FANTASIA")})`;
	const name = history
		? `COALESCE(MAX(${currentName}),MIN(${clean("x.customer_name")}))`
		: `MAX(${currentName})`;
	const page = await tx.execute<{ id: number; n: number }[]>(
		`SELECT ${id} AS id,COUNT(*) AS n ${grouped}
	 ORDER BY ${name},${id} LIMIT ${pageSize} OFFSET ${offset}`,
		params,
	);
	if (!page.length) return { items: [], total, pageSize };
	const ids = page.map((x) => x.id);
	// Keep the original operation's scope on aliases. A second, unrestricted
	// history lookup could disclose names from a different sector or period.
	const projection = history ? from : "FROM clientes cli";
	const scope = history ? clauses : [];
	const email = input.filters.email
		? `CASE WHEN LOCATE(?,CONVERT(cli.EMAIL USING utf8mb4))>0 THEN ${clean("cli.EMAIL")} ELSE ${clean("cli.EMAIL2")} END`
		: input.filters.hasEmail === "yes"
			? `COALESCE(${clean("cli.EMAIL")},${clean("cli.EMAIL2")})`
			: clean("cli.EMAIL");
	const details = await tx.execute<Candidate[]>(
		`SELECT DISTINCT ${id} AS id,${currentName} AS name,cli.CODIGO IS NULL AS removed,
	  ${history ? clean("x.customer_name") : "NULL"} AS historicalName,
	  ${clean("cli.FANTASIA")} AS tradeName,${clean("cli.CPF_CNPJ")} AS document,
	  ${clean("cli.CIDADE")} AS city,${clean("cli.ESTADO")} AS state,
	  COALESCE(${[1, 2, 3]
			.map(
				(
					i,
				) => `CASE WHEN TRIM(cli.FONE${i}) REGEXP '^[0-9]{8,9}$' AND cli.AREA${i} BETWEEN 11 AND 99
	    THEN CONCAT('(',cli.AREA${i},') ',TRIM(cli.FONE${i})) ELSE NULLIF(TRIM(cli.FONE${i}),'') END`,
			)
			.join(",")}) AS phone,
	  ${email} AS email,${owner} AS ownerName,${clean("ca.NOME")} AS campaignName,
	  ${clean("cli.COD_ERP")} AS erpCode,${clean("cli.ATIVO")} AS status
	 ${projection} LEFT JOIN operadores owner ON owner.CODIGO=cli.OPERADOR LEFT JOIN campanhas ca ON ca.CODIGO=cli.COD_CAMPANHA
	 WHERE ${[...scope, `${id} IN (${marks(ids)})`].join(" AND ")} ORDER BY id,historicalName`,
		[
			...(input.filters.email ? [input.filters.email] : []),
			...(history ? values : []),
			...ids,
		],
	);
	const items = page.flatMap((key) => {
		const records = details.filter((r) => r.id === key.id);
		const customer = records[0];
		if (!customer) return [];
		const { historicalName, removed, ...fields } = customer;
		const name = customer.name ?? historicalName ?? "Nome indisponível";
		const historicalNames = records.flatMap((r) =>
			r.historicalName && r.historicalName !== name
				? [r.historicalName]
				: [],
		);
		return [
			{
				...fields,
				name,
				historicalNames,
				removed: Number(removed) === 1,
				count: Number(key.n),
			},
		];
	});
	return { items, total, pageSize };
}
