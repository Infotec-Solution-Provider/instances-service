import { TenantDatabaseError } from "./error";
import type { TenantTransaction } from "./transaction";

export const operatorEmailProfileOperation = "crm.user.emailProfile";
const limit = 500;
type ProfileValues = { signature?: string | null; typeIds?: number[] };
type Command = { actorId: number; operatorId: number; changes: ProfileValues; expected: ProfileValues };
type ProfileError = "INVALID" | "UNAVAILABLE" | "FORBIDDEN" | "NOT_FOUND" | "CHANGED";

function fail(code: ProfileError): never {
  throw new TenantDatabaseError(`TENANT_OPERATOR_EMAIL_PROFILE_${code}`);
}

function positiveId(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
}

function object(input: unknown, fields: string[]) {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(key => !fields.includes(key)))
    return fail("INVALID");
  return input as Record<string, unknown>;
}

function values(input: unknown, historical: boolean): ProfileValues {
  const { signature, typeIds } = object(input, ["signature", "typeIds"]);
  const result: ProfileValues = {};
  if (signature !== undefined) {
    if (signature !== null && (typeof signature !== "string" || [...signature].length > 255 ||
      (!historical && /[^\u0020-\u007e\u00a0-\u00ff\r\n\t]/.test(signature)))) return fail("INVALID");
    result.signature = signature;
  }
  if (typeIds !== undefined) {
    if (!Array.isArray(typeIds) || typeIds.length > limit || !typeIds.every(positiveId) || new Set(typeIds).size !== typeIds.length)
      return fail("INVALID");
    result.typeIds = [...typeIds].sort((left, right) => left - right);
  }
  return result;
}

export function parseOperatorEmailProfileCommand(input: unknown): Command {
  const body = object(input, ["operation", "actorId", "operatorId", "changes", "expected"]);
  const { operation, actorId, operatorId } = body;
  if (operation !== operatorEmailProfileOperation || !positiveId(actorId) || !positiveId(operatorId)) return fail("INVALID");
  const changes = values(body["changes"], false), expected = values(body["expected"], true);
  const keys = Object.keys(changes);
  if (!keys.length || keys.length !== Object.keys(expected).length || keys.some(key => !Object.hasOwn(expected, key))) return fail("INVALID");
  return { actorId, operatorId, changes, expected };
}

export function operatorEmailProfileTables({ changes }: Command): string[] {
  return changes.typeIds === undefined ? ["operadores"] : ["operadores", "config_mail", "config_mail_operador"];
}

const marks = (values: number[]) => values.map(() => "?").join(",");

export async function writeOperatorEmailProfile(tx: TenantTransaction, command: Command) {
  const { actorId, operatorId, changes, expected } = command;
  const actors = await tx.execute<{ CODIGO: number; ATIVO: string | null; NIVEL: string | null }[]>(
    "SELECT CODIGO,ATIVO,NIVEL FROM operadores WHERE CODIGO IN (?,?) ORDER BY CODIGO FOR UPDATE", [actorId, operatorId]);
  const actor = actors.find(row => row.CODIGO === actorId);
  if (actor?.ATIVO !== "SIM" || actor.NIVEL !== "ADMIN") return fail("FORBIDDEN");
  if (!actors.some(row => row.CODIGO === operatorId)) return fail("NOT_FOUND");
  const touched = [...(changes.signature !== undefined ? ["operadores"] : []),
    ...(changes.typeIds !== undefined ? ["config_mail_operador"] : [])];
  const unreviewed = await tx.execute<unknown[]>(
    `SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE()
     AND EVENT_OBJECT_TABLE IN (${touched.map(() => "?").join(",")}) LIMIT 1`, touched);
  if (unreviewed.length) return fail("UNAVAILABLE");

  if (changes.signature !== undefined) {
    const [spec] = await tx.execute<{ length: number | string | null; nullable: string }[]>(
      `SELECT CHARACTER_MAXIMUM_LENGTH AS length,IS_NULLABLE AS nullable FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='operadores' AND COLUMN_NAME='ASSINATURA_EMAIL' AND DATA_TYPE IN ('char','varchar','text')`);
    if (!spec || Number(spec.length) < 1) return fail("UNAVAILABLE");
    if (changes.signature === null ? spec.nullable !== "YES" : [...changes.signature].length > Number(spec.length)) return fail("INVALID");
    const [before] = await tx.execute<{ signature: string | null }[]>(
      "SELECT ASSINATURA_EMAIL AS signature FROM operadores WHERE CODIGO=? FOR UPDATE", [operatorId]);
    if (!before || before.signature !== expected.signature) return fail("CHANGED");
  }

  if (changes.typeIds !== undefined) {
    const columns = await tx.execute<{ tableName: string; name: string; extra: string }[]>(
      `SELECT TABLE_NAME AS tableName,COLUMN_NAME AS name,EXTRA AS extra FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('config_mail','config_mail_operador')`);
    const linkColumns = columns.filter(column => column.tableName === "config_mail_operador");
    if (!columns.some(column => column.tableName === "config_mail" && column.name.toUpperCase() === "CODIGO") ||
      !linkColumns.some(column => column.name.toUpperCase() === "CODIGO" && column.extra.includes("auto_increment")) ||
      !["CODIGOOPERADORES", "CODIGOCONFIGEMAIL"].every(name => linkColumns.some(column => column.name.toUpperCase() === name)))
      return fail("UNAVAILABLE");
    const links = await tx.execute<{ id: number }[]>(
      "SELECT CODIGOCONFIGEMAIL AS id FROM config_mail_operador WHERE CODIGOOPERADORES=? ORDER BY CODIGOCONFIGEMAIL LIMIT 1001 FOR UPDATE", [operatorId]);
    if (links.length > 1000) return fail("UNAVAILABLE");
    const current = [...new Set(links.map(link => link.id).filter(positiveId))];
    if (current.length !== expected.typeIds!.length || current.some((id, index) => id !== expected.typeIds![index])) return fail("CHANGED");
    const additions = changes.typeIds.filter(id => !current.includes(id));
    const removals = current.filter(id => !changes.typeIds!.includes(id));
    if (additions.length) {
      const available = await tx.execute<{ id: number }[]>(`SELECT CODIGO AS id FROM config_mail WHERE CODIGO IN (${marks(additions)}) ORDER BY CODIGO FOR UPDATE`, additions);
      if (available.length !== additions.length) return fail("INVALID");
      await tx.execute(`INSERT INTO config_mail_operador (CODIGOOPERADORES,CODIGOCONFIGEMAIL) VALUES ${additions.map(() => "(?,?)").join(",")}`,
        additions.flatMap(id => [operatorId, id]));
    }
    if (removals.length) await tx.execute(`DELETE FROM config_mail_operador WHERE CODIGOOPERADORES=? AND CODIGOCONFIGEMAIL IN (${marks(removals)})`, [operatorId, ...removals]);
  }

  if (changes.signature !== undefined && changes.signature !== expected.signature) {
    await tx.execute("UPDATE operadores SET ASSINATURA_EMAIL=? WHERE CODIGO=?", [changes.signature, operatorId]);
  }
  return changes;
}
