import type { TenantDatabase } from "../tenant-database/tenant-database";
import type { TenantTransaction } from "../tenant-database/transaction";
import { TenantDatabaseError } from "../tenant-database/error";

type Value = string | number | null;
type Values = Record<string, Value>;
type Assignment = {
  kind: "create" | "operator" | "sip" | "shift";
  operatorId?: number;
  changes: Values;
  expected?: Values;
  deactivating?: boolean;
};
type Operator = { CODIGO: number; HORARIO: number | null; ASTERISK_RAMAL: string | null };
const bad = () => new TenantDatabaseError("TENANT_TRANSACTION_INVALID_REQUEST");
const changed = () => new TenantDatabaseError("TENANT_EXTENSION_ASSIGNMENT_CHANGED");
const validId = (id: unknown) => typeof id === "number" && Number.isSafeInteger(id) && id > 0 && id <= 2147483647;
const sipFields = new Set(["RAMAL_SIP", "IP_SERVIDOR_SIP", "LOGIN_SIP", "SENHA_SIP", "USRID_SIP", "CODECS_SIP", "CFG_CONFIG_SIP"]);
const quote = (key: string) => `\`${key}\``;

function values(input: unknown): Values {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw bad();
  const entries = Object.entries(input);
  if (!entries.length || entries.length > 200 || entries.some(([key, value]) =>
    !/^[A-Z][A-Z0-9_]{0,63}$/.test(key) || (value !== null && typeof value !== "number" && typeof value !== "string") ||
    (typeof value === "string" && value.length > 16384) || (typeof value === "number" && !Number.isSafeInteger(value)))) throw bad();
  return Object.fromEntries(entries);
}

export function parseExtensionAssignment(input: unknown): Assignment {
  const body = input as Assignment & { operation: string };
  if (!body || body.operation !== "telephony.extension.assign" ||
      Object.keys(body).some(key => !["operation", "kind", "operatorId", "changes", "expected", "deactivating"].includes(key)) ||
      !["create", "operator", "sip", "shift"].includes(body.kind) ||
      (body.kind !== "create" && !validId(body.operatorId)) ||
      (body.deactivating !== undefined && typeof body.deactivating !== "boolean")) throw bad();
  const changes = values(body.changes);
  const expected = body.expected === undefined ? undefined : values(body.expected);
  if (body.kind === "shift") {
    if (Object.keys(changes).length !== 1 || !Object.hasOwn(changes, "HORARIO") ||
        (changes["HORARIO"] !== null && !validId(changes["HORARIO"])) ||
        !expected || Object.keys(expected).length !== 1 || !Object.hasOwn(expected, "HORARIO")) throw bad();
  } else if (body.kind === "sip") {
    if (expected || !Object.keys(changes).length ||
        Object.keys(changes).some(key => !sipFields.has(key))) throw bad();
  } else {
    if (Object.hasOwn(changes, "CODIGO") ||
        (!Object.hasOwn(changes, "ASTERISK_RAMAL") && !Object.hasOwn(changes, "HORARIO")) ||
        (body.kind === "create" && expected)) throw bad();
    if (Object.hasOwn(changes, "HORARIO") && changes["HORARIO"] !== null &&
        changes["HORARIO"] !== 0 && !validId(changes["HORARIO"])) throw bad();
  }
  const key = body.kind === "sip" ? "RAMAL_SIP" : "ASTERISK_RAMAL";
  if (Object.hasOwn(changes, key)) {
    const ramal = changes[key];
    if (ramal !== null && (typeof ramal !== "string" || !/^[A-Za-z0-9_.+*-]{0,32}$/.test(ramal.trim()))) throw bad();
    changes[key] = typeof ramal === "string" ? ramal.trim() : null;
  }
  return {
    kind: body.kind, changes,
    ...(body.operatorId === undefined ? {} : { operatorId: body.operatorId }),
    ...(expected === undefined ? {} : { expected }),
    ...(body.deactivating === undefined ? {} : { deactivating: body.deactivating }),
  };
}

async function findConflict(tx: TenantTransaction, id: number, shift: number | null, extensions: (Value | undefined)[]) {
  const present = [...new Set(extensions.flatMap(value => typeof value === "string" && value.trim() ? [value.trim()] : []))];
  if (!present.length) return null;
  const placeholders = present.map(() => "?").join(",");
  const [conflict] = await tx.execute<{ CODIGO: number; NOME: string }[]>(
    `SELECT o.CODIGO,o.NOME FROM operadores o
     LEFT JOIN operadores_config_sip s ON s.COD_OPERADOR=o.CODIGO
     WHERE o.CODIGO<>? AND COALESCE(o.HORARIO,0)=COALESCE(?,0)
     AND (BINARY TRIM(o.ASTERISK_RAMAL) IN (${placeholders}) OR BINARY TRIM(s.RAMAL_SIP) IN (${placeholders}))
     ORDER BY o.CODIGO LIMIT 1 FOR UPDATE`, [id, shift, ...present, ...present]);
  return conflict ? { operatorId: Number(conflict.CODIGO), name: conflict.NOME } : null;
}

export async function assignExtension(database: Pick<TenantDatabase, "transaction">, tenant: string, assignment: Assignment) {
  const { kind, changes, expected, deactivating } = assignment;
  const setsShift = Object.hasOwn(changes, "HORARIO");
  const tables = ["parametros", "operadores", "operadores_config_sip", ...(setsShift ? ["horarios"] : []),
    ...(deactivating ? ["campanhas_clientes"] : [])];
  return database.transaction(tenant, "telephony.extension.assign", tables, async tx => {
    const anchor = await tx.execute<unknown[]>("SELECT CODIGO FROM parametros ORDER BY CODIGO LIMIT 1 FOR UPDATE");
    if (!anchor.length) throw new TenantDatabaseError("TENANT_EXTENSION_LOCK_UNAVAILABLE");
    const triggers = await tx.execute<unknown[]>(
      "SELECT 1 FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA=DATABASE() AND EVENT_OBJECT_TABLE IN ('operadores','operadores_config_sip') LIMIT 1");
    if (triggers.length) throw new TenantDatabaseError("TENANT_TRANSACTION_UNREVIEWED_TRIGGERS");

    const id = assignment.operatorId ?? 0;
    const [operator] = kind === "create" ? [] : await tx.execute<Operator[]>(
      "SELECT CODIGO,HORARIO,ASTERISK_RAMAL FROM operadores WHERE CODIGO=? FOR UPDATE", [id]);
    if (kind !== "create" && !operator) throw changed();
    const sip = kind === "create" ? [] : await tx.execute<{ COD_CONFIG_SIP: number; RAMAL_SIP: string | null }[]>(
      "SELECT COD_CONFIG_SIP,RAMAL_SIP FROM operadores_config_sip WHERE COD_OPERADOR=? ORDER BY COD_CONFIG_SIP LIMIT 2 FOR UPDATE", [id]);
    if (sip.length > 1) throw changed();

    const defaultShift = kind === "create" && !setsShift
      ? (await tx.execute<{ COLUMN_DEFAULT: string | null }[]>(
        "SELECT COLUMN_DEFAULT FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='operadores' AND COLUMN_NAME='HORARIO'"))[0]?.COLUMN_DEFAULT
      : null;
    const shift = setsShift ? changes["HORARIO"] as number | null : operator?.HORARIO ?? (defaultShift == null ? null : Number(defaultShift));
    if (shift !== null && shift !== 0 && !validId(shift)) throw changed();
    if (kind === "shift") {
      if (operator?.HORARIO !== expected?.["HORARIO"]) throw changed();
      if (shift === operator?.HORARIO) return { CODIGO: id, HORARIO: shift };
    }
    if (setsShift && shift && !(await tx.execute<unknown[]>("SELECT CODIGO FROM horarios WHERE CODIGO=? FOR UPDATE", [shift])).length)
      throw new TenantDatabaseError("TENANT_EXTENSION_SHIFT_UNAVAILABLE");
    const ramal = Object.hasOwn(changes, "ASTERISK_RAMAL") ? changes["ASTERISK_RAMAL"] : operator?.ASTERISK_RAMAL;
    const ramalSip = kind === "sip" && Object.hasOwn(changes, "RAMAL_SIP") ? changes["RAMAL_SIP"] : sip[0]?.RAMAL_SIP;
    const assignmentChanged = kind === "create" || (setsShift && shift !== operator?.HORARIO) ||
      (kind === "operator" && ramal !== operator?.ASTERISK_RAMAL) ||
      (kind === "sip" && ramalSip !== sip[0]?.RAMAL_SIP);
    if (assignmentChanged) {
      const conflict = await findConflict(tx, id, shift, [ramal, ramalSip]);
      if (conflict) return { conflict };
    }

    const keys = Object.keys(changes), bindings = Object.values(changes);
    const columns = keys.map(quote).join(",");
    const placeholders = keys.map(() => "?").join(",");
    const setters = keys.map(key => `${quote(key)}=?`).join(",");
    if (kind === "create") {
      const [last] = await tx.execute<{ CODIGO: number }[]>("SELECT CODIGO FROM operadores ORDER BY CODIGO DESC LIMIT 1 FOR UPDATE");
      const nextId = Math.max(last?.CODIGO ?? 0, 0) + 1;
      if (!validId(nextId)) throw changed();
      const [hasDate] = await tx.execute<unknown[]>("SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='operadores' AND COLUMN_NAME='DATACAD'");
      await tx.execute(`INSERT INTO operadores(CODIGO,${columns}${hasDate && !keys.includes("DATACAD") ? ",DATACAD" : ""})
        VALUES (?,${placeholders}${hasDate && !keys.includes("DATACAD") ? ",UTC_TIMESTAMP()" : ""})`, [nextId, ...bindings]);
      return { CODIGO: nextId };
    }
    if (kind === "sip") {
      let configId = sip[0]?.COD_CONFIG_SIP;
      if (configId == null) {
        const [last] = await tx.execute<{ COD_CONFIG_SIP: number }[]>("SELECT COD_CONFIG_SIP FROM operadores_config_sip ORDER BY COD_CONFIG_SIP DESC LIMIT 1 FOR UPDATE");
        configId = Math.max(last?.COD_CONFIG_SIP ?? 0, 0) + 1;
        if (!validId(configId)) throw changed();
        await tx.execute(`INSERT INTO operadores_config_sip(COD_CONFIG_SIP,COD_OPERADOR,${columns}) VALUES (?,?,${placeholders})`, [configId, id, ...bindings]);
      } else await tx.execute(`UPDATE operadores_config_sip SET ${setters} WHERE COD_CONFIG_SIP=? AND COD_OPERADOR=?`, [...bindings, configId, id]);
      return { COD_CONFIG_SIP: configId, COD_OPERADOR: id };
    }
    // The registration form compares its edited snapshot, including the original password without exposing it.
    const compare = Object.entries(expected ?? {});
    const conditions = compare.map(([key, value]) => typeof value === "number" || (value === null && key === "HORARIO")
      ? `${quote(key)} <=> ?`
      : `BINARY CAST(${quote(key)} AS CHAR) <=> BINARY CAST(? AS CHAR)`);
    const [matched] = await tx.execute<unknown[]>(
      `SELECT CODIGO FROM operadores WHERE CODIGO=?${conditions.length ? " AND " + conditions.join(" AND ") : ""} FOR UPDATE`,
      [id, ...compare.map(([, value]) => value)]);
    if (!matched) throw changed();
    if (deactivating && (await tx.execute<unknown[]>("SELECT 1 FROM campanhas_clientes WHERE OPERADOR=? AND CONCLUIDO='NAO' LIMIT 1 FOR UPDATE", [id])).length)
      throw new TenantDatabaseError("TENANT_EXTENSION_PENDING_AGENDA");
    await tx.execute(`UPDATE operadores SET ${setters} WHERE CODIGO=?`, [...bindings, id]);
    return kind === "shift" ? { CODIGO: id, HORARIO: shift } : { CODIGO: id };
  });
}
