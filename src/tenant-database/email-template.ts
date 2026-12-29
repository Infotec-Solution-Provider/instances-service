import { createHash } from "node:crypto";
import { TenantDatabaseError } from "./error";
import type { TenantTransaction } from "./transaction";

export const emailTemplateOperation = "crm.email.template";
const locations = ["INDIVIDUAL", "CALL", "WHATSAPP", "CAMPAIGN"];
const profiles = ["ADMIN", "ATIVO", "RECEP", "AMBOS"];
const partSize = 524_288;
const linkedLimit = 500;
const alwaysLocked = ["operadores", "config_mail", "config_mail_operador", "crm_email_templates"];
type Changes = {
	description?: string;
	subject: string;
	html?: string;
	cc?: string[];
	bcc?: string[];
	editable?: boolean;
	active?: boolean;
	locations?: string[];
	userIds?: number[];
	blockedIds?: number[];
	sectorIds?: number[];
	profiles?: string[];
	editorIds?: number[];
	attachments?: string;
};
type Command = { actorId: number; id?: number; expected?: string; changes: Changes };
type Actor = { CODIGO: number; ATIVO: string | null; NIVEL: string | null };
type Model = {
	id: number;
	description: string | null;
	subject: string | null;
	html: string | null;
	cc: string | null;
	bcc: string | null;
	editable: string | null;
};
type Extension = { revision: number; editorIds: string };
type Receipt = { affectedRows: number; insertId?: number };

function fail(reason: "INVALID" | "FORBIDDEN" | "NOT_FOUND" | "CHANGED" | "UNAVAILABLE"): never {
	throw new TenantDatabaseError("TENANT_EMAIL_TEMPLATE_" + reason);
}

function positiveId(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= 2147483647;
}

function record(input: unknown, allowed: string[]) {
	if (!input || typeof input !== "object" || Array.isArray(input) ||
		Object.keys(input).some(key => !allowed.includes(key))) return fail("INVALID");
	return input as Record<string, unknown>;
}

function ids(input: unknown): input is number[] {
	return Array.isArray(input) && input.length <= linkedLimit &&
		input.every(positiveId) && new Set(input).size === input.length;
}

function choices(input: unknown, allowed: string[]) {
	return Array.isArray(input) && input.length <= allowed.length &&
		input.every(value => allowed.includes(value)) && new Set(input).size === input.length;
}

// The desktop client uses Windows-1252. The tenant stores these fields in MySQL latin1.
function legacyString(value: unknown, length: number, multiline = false): value is string {
	return typeof value === "string" && value.length <= length && value.trim().length > 0 &&
		!/[^\u0020-\u007e\u00a0-\u00ff\t\r\n€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]/u.test(value) &&
		(multiline || !/[\t\r\n]/.test(value));
}

function copies(input: unknown) {
	return Array.isArray(input) && input.length <= 50 &&
		input.every(value => legacyString(value, 60) && /^[^,;\s@]+@[^,;\s@]+$/.test(value)) &&
		input.join(",").length <= 60;
}

export function parseEmailTemplateCommand(input: unknown): Command {
	const { operation, actorId, id, expected, changes } = record(input, ["operation", "actorId", "id", "expected", "changes"]);
	const value = record(changes, ["description", "subject", "html", "cc", "bcc", "editable", "active", "locations",
		"userIds", "blockedIds", "sectorIds", "profiles", "editorIds", "attachments"]);
	const { description, subject, html, cc, bcc, editable, active, locations: places, profiles: roles, attachments } = value;
	if (operation !== emailTemplateOperation || !positiveId(actorId) ||
		!legacyString(subject, 60) || (description !== undefined && !legacyString(description, 50)) ||
		(html !== undefined && !legacyString(html, 65_535, true)) ||
		(cc !== undefined && !copies(cc)) || (bcc !== undefined && !copies(bcc)) ||
		(editable !== undefined && typeof editable !== "boolean") || (active !== undefined && typeof active !== "boolean") ||
		(places !== undefined && !choices(places, locations)) || (roles !== undefined && !choices(roles, profiles)) ||
		["userIds", "blockedIds", "sectorIds", "editorIds"].some(key => value[key] !== undefined && !ids(value[key])) ||
		(attachments !== undefined && (typeof attachments !== "string" || attachments.length > 8_000_000 ||
			/[^A-Za-z0-9+/=.]/.test(attachments)))) return fail("INVALID");
	if (id === undefined) {
		if (expected !== undefined || description === undefined || html === undefined) return fail("INVALID");
		return { actorId, changes: value as Changes };
	}
	if (!positiveId(id) || typeof expected !== "string" || !/^[a-f0-9]{64}$/.test(expected)) return fail("INVALID");
	return { actorId, id, expected, changes: value as Changes };
}

export function emailTemplateTables({ changes }: Command): string[] {
	return [...alwaysLocked, ...(changes.sectorIds?.length ? ["w_setores"] : []),
		...(changes.attachments !== undefined ? ["crm_email_template_attachments"] : [])];
}

const marks = (values: readonly unknown[]) => values.map(() => "?").join(",");

async function lockActor(tx: TenantTransaction, { actorId, changes }: Command) {
	const targets = [...new Set([actorId, ...(changes.userIds ?? []), ...(changes.blockedIds ?? []), ...(changes.editorIds ?? [])])];
	const rows = await tx.execute<Actor[]>(
		"SELECT CODIGO,ATIVO,NIVEL FROM operadores WHERE CODIGO IN (" + marks(targets) + ") ORDER BY CODIGO FOR UPDATE", targets);
	const actor = rows.find(row => row.CODIGO === actorId);
	if (actor?.ATIVO !== "SIM" || !actor.NIVEL || !profiles.includes(actor.NIVEL)) return fail("FORBIDDEN");
	const admin = actor.NIVEL === "ADMIN";
	if (!admin && Object.keys(changes).some(key => key !== "subject" && key !== "html")) return fail("FORBIDDEN");
	if (rows.length !== targets.length) return fail("INVALID");
	if (changes.sectorIds?.length) {
		const sectors = await tx.execute<unknown[]>(
			"SELECT CODIGO FROM w_setores WHERE CODIGO IN (" + marks(changes.sectorIds) + ") ORDER BY CODIGO FOR UPDATE",
			changes.sectorIds);
		if (sectors.length !== changes.sectorIds.length) return fail("INVALID");
	}
	return admin;
}

async function checkWrites(tx: TenantTransaction, command: Command) {
	const tables = ["config_mail", "crm_email_templates"];
	if (command.changes.userIds !== undefined) tables.push("config_mail_operador");
	if (command.changes.attachments !== undefined) tables.push("crm_email_template_attachments");
	const triggers = await tx.execute<unknown[]>(
		"SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE IN (" +
		marks(tables) + ") LIMIT 1", tables);
	if (triggers.length) return fail("UNAVAILABLE");
}

function isEditor(extension: Extension | undefined, actorId: number) {
	if (!extension) return false;
	let editors: unknown;
	try {
		editors = JSON.parse(extension.editorIds);
	} catch {
		return fail("UNAVAILABLE");
	}
	if (!ids(editors)) return fail("UNAVAILABLE");
	return editors.includes(actorId);
}

// The desktop client can change the original fields and grants without advancing the web revision.
async function lockModel(tx: TenantTransaction, command: Command, admin: boolean) {
	const { id, actorId, expected } = command;
	if (id === undefined) {
		if (!admin) return fail("FORBIDDEN");
		// Both existing catalog readers stop at 500. Keep creation from disabling the whole catalog.
		const catalog = await tx.execute<unknown[]>(
			"SELECT CODIGO FROM config_mail WHERE CODIGO>0 ORDER BY CODIGO LIMIT 500 FOR UPDATE");
		if (catalog.length >= linkedLimit) return fail("UNAVAILABLE");
		return { revision: 0, userIds: [] as number[] };
	}
	const [model] = await tx.execute<Model[]>(
		"SELECT CODIGO AS id,DESCRICAO AS description,ASSUNTO AS subject,TEXTO AS html,COPIA AS cc,COPIAOCULTA AS bcc," +
		"ALTERAR_DADOS_EMAIL AS editable FROM config_mail WHERE CODIGO=? FOR UPDATE", [id]);
	if (!model) return fail("NOT_FOUND");
	const [extension] = await tx.execute<Extension[]>(
		"SELECT revision,editor_ids AS editorIds FROM crm_email_templates WHERE template_id=? FOR UPDATE", [id]);
	if (!admin && !isEditor(extension, actorId)) return fail("FORBIDDEN");
	const grants = await tx.execute<{ userId: number }[]>(
		"SELECT CODIGOOPERADORES AS userId FROM config_mail_operador WHERE CODIGOCONFIGEMAIL=? AND CODIGOOPERADORES>0 " +
		"ORDER BY CODIGOOPERADORES LIMIT 1001 FOR UPDATE", [id]);
	const userIds = [...new Set(grants.map(row => row.userId))].sort((a, b) => a - b);
	if (grants.length > 1000 || !ids(userIds)) return fail("UNAVAILABLE");
	const revision = extension?.revision ?? 0;
	if (extension && (!positiveId(revision) || revision === 2147483647)) return fail("UNAVAILABLE");
	const snapshot = [id, model.description ?? "", model.subject ?? "", model.html ?? "", model.cc ?? "", model.bcc ?? "",
		model.editable === "S", revision, userIds];
	if (createHash("sha256").update(JSON.stringify(snapshot)).digest("hex") !== expected) return fail("CHANGED");
	return { revision, userIds };
}

async function writeModel(tx: TenantTransaction, { id, changes }: Command) {
	const { description, subject, html, cc, bcc, editable } = changes;
	if (id === undefined) {
		const inserted = await tx.execute<Receipt>(
			"INSERT INTO config_mail (DESCRICAO,ASSUNTO,TEXTO,COPIA,COPIAOCULTA,ALTERAR_DADOS_EMAIL) VALUES (?,?,?,?,?,?)",
			[description, subject, html, cc?.join(",") ?? "", bcc?.join(",") ?? "", editable ? "S" : "N"]);
		if (inserted.affectedRows !== 1 || !positiveId(inserted.insertId)) return fail("UNAVAILABLE");
		// MySQL 5.5 may reuse an id after a restart. Never inherit stale grants from an old import.
		const orphans = await tx.execute<unknown[]>(
			"SELECT 1 AS orphan FROM config_mail_operador WHERE CODIGOCONFIGEMAIL=? LIMIT 1 FOR UPDATE", [inserted.insertId]);
		if (orphans.length) return fail("UNAVAILABLE");
		return inserted.insertId;
	}
	// Omitted fields must remain byte-for-byte intact, especially legacy HTML and copy lists.
	const fields = ["ASSUNTO=?"];
	const values: unknown[] = [subject];
	function set(column: string, value: string | undefined) {
		if (value !== undefined) {
			fields.push(column + "=?");
			values.push(value);
		}
	}
	set("DESCRICAO", description);
	set("TEXTO", html);
	set("COPIA", cc?.join(","));
	set("COPIAOCULTA", bcc?.join(","));
	if (editable !== undefined) set("ALTERAR_DADOS_EMAIL", editable ? "S" : "N");
	const updated = await tx.execute<Receipt>("UPDATE config_mail SET " + fields.join(",") + " WHERE CODIGO=?", [...values, id]);
	if (updated.affectedRows !== 1) return fail("CHANGED");
	return id;
}

async function writeLinks(tx: TenantTransaction, id: number, previous: number[], next: number[]) {
	const additions = next.filter(value => !previous.includes(value));
	const removals = previous.filter(value => !next.includes(value));
	if (additions.length) {
		const result = await tx.execute<Receipt>(
			"INSERT INTO config_mail_operador (CODIGOOPERADORES,CODIGOCONFIGEMAIL) VALUES " + additions.map(() => "(?,?)").join(","),
			additions.flatMap(userId => [userId, id]));
		if (result.affectedRows !== additions.length) return fail("CHANGED");
	}
	if (removals.length) {
		const result = await tx.execute<Receipt>(
			"DELETE FROM config_mail_operador WHERE CODIGOCONFIGEMAIL=? AND CODIGOOPERADORES IN (" + marks(removals) + ")",
			[id, ...removals]);
		// Existing Delphi databases need not enforce unique operator/template pairs.
		if (result.affectedRows < removals.length) return fail("CHANGED");
	}
}

async function writeExtension(tx: TenantTransaction, id: number, revision: number, command: Command) {
	const { active, locations: places, blockedIds, sectorIds, profiles: roles, editorIds, attachments } = command.changes;
	const parts = attachments === undefined ? null : Math.ceil(attachments.length / partSize);
	if (!revision) {
		const defaults = command.id === undefined ? ["INDIVIDUAL"] : locations;
		const inserted = await tx.execute<Receipt>(
			"INSERT INTO crm_email_templates (template_id,revision,active,locations,blocked_ids,sector_ids,profiles,editor_ids,attachment_parts) " +
			"VALUES (?,1,?,?,?,?,?,?,?)",
			[id, active ?? true, JSON.stringify(places ?? defaults), JSON.stringify(blockedIds ?? []),
				JSON.stringify(sectorIds ?? []), JSON.stringify(roles ?? []), JSON.stringify(editorIds ?? []), parts ?? 0]);
		if (inserted.affectedRows !== 1) return fail("UNAVAILABLE");
	} else {
		const updated = await tx.execute<Receipt>(
			"UPDATE crm_email_templates SET revision=revision+1,active=COALESCE(?,active),locations=COALESCE(?,locations)," +
			"blocked_ids=COALESCE(?,blocked_ids),sector_ids=COALESCE(?,sector_ids),profiles=COALESCE(?,profiles)," +
			"editor_ids=COALESCE(?,editor_ids),attachment_parts=COALESCE(?,attachment_parts) WHERE template_id=? AND revision=?",
			[active ?? null, JSON.stringify(places) ?? null, JSON.stringify(blockedIds) ?? null, JSON.stringify(sectorIds) ?? null,
				JSON.stringify(roles) ?? null, JSON.stringify(editorIds) ?? null, parts, id, revision]);
		if (updated.affectedRows !== 1) return fail("CHANGED");
	}
	if (attachments === undefined) return;
	await tx.execute("DELETE FROM crm_email_template_attachments WHERE template_id=?", [id]);
	for (let offset = 0; offset < attachments.length; offset += partSize) {
		const inserted = await tx.execute<Receipt>(
			"INSERT INTO crm_email_template_attachments (template_id,part,payload) VALUES (?,?,?)",
			[id, offset / partSize, attachments.slice(offset, offset + partSize)]);
		if (inserted.affectedRows !== 1) return fail("UNAVAILABLE");
	}
}

export async function writeEmailTemplate(tx: TenantTransaction, command: Command) {
	const admin = await lockActor(tx, command);
	await checkWrites(tx, command);
	const { revision, userIds } = await lockModel(tx, command, admin);
	const id = await writeModel(tx, command);
	if (command.changes.userIds !== undefined) await writeLinks(tx, id, userIds, command.changes.userIds);
	await writeExtension(tx, id, revision, command);
	return { id };
}
