require("dotenv/config");
const { readFile } = require("node:fs/promises");
const mysql = require("mysql2/promise");
const { prisma } = require("../dist/services/prisma.service");
const { getTenantDatabase, closeTenantDatabase } = require("../dist/services/tenant-database.service");
const { isHolidayDate, migrateHolidayDates } = require("../dist/catalog-ordering/holidays");

const sourceTables = new Map([
  ["central", "chat_auto_finish_closed_dates"],
  ["runtime", "wpp_runtime_chat_auto_finish_closed_dates"],
]);
const lockList = name => new Set((process.env[name] ?? "").split(",").map(value => value.trim()));
const maxDates = 20_000;

function checkedIdentity(identity) {
  if (typeof identity?.host !== "string" || !identity.host ||
      !Number.isInteger(identity.port) || identity.port < 1 || identity.port > 65535 ||
      typeof identity.database !== "string" || !identity.database) {
    throw new Error("INVALID_DATABASE_IDENTITY");
  }
  return identity;
}

function physicalKey(identity) {
  return JSON.stringify([identity.host.toLowerCase(), identity.port, identity.database]);
}

function serverUrl(env, expected) {
  const value = process.env[env];
  if (!value) throw new Error("DATABASE_URL_REQUIRED");
  const url = URL.canParse(value) ? new URL(value) : null;
  if (url?.protocol !== "mysql:" ||
      physicalKey({ host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port || 3306),
        database: decodeURIComponent(url.pathname.slice(1)) }) !== physicalKey(expected)) {
    throw new Error("DATABASE_URL_DESTINATION_MISMATCH");
  }
  return value;
}

async function withSource(source, work) {
  const table = sourceTables.get(source.kind);
  if (!table || typeof source.urlEnv !== "string" || !/^[A-Z][A-Z0-9_]*$/.test(source.urlEnv)) {
    throw new Error("INVALID_WHATSAPP_SOURCE");
  }
  const db = checkedIdentity(source.database);
  const connection = await mysql.createConnection(serverUrl(source.urlEnv, db));
  try {
    const [rows] = await connection.execute(
      "SELECT DATABASE() AS currentDatabase, ENGINE AS engine FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME=?",
      [table],
    );
    if (rows[0]?.currentDatabase !== db.database || rows[0]?.engine !== "InnoDB") {
      throw new Error("WHATSAPP_CALENDAR_SCHEMA_UNAVAILABLE");
    }
    return await work(connection, table);
  } finally {
    await connection.end();
  }
}

async function readSourceDates(connection, table, instance) {
  const [rows] = await connection.execute(
    "SELECT CAST(date AS CHAR) AS day FROM " + table + " WHERE instance=? ORDER BY date LIMIT " + (maxDates + 1), [instance],
  );
  if (rows.length > maxDates || rows.some(row => !isHolidayDate(row.day))) throw new Error("INVALID_WHATSAPP_CALENDAR_DATES");
  return rows.map(row => row.day);
}

async function restoreLegacy(source, instance, calendar) {
  return withSource(source, async (connection, table) => {
    await connection.beginTransaction();
    try {
      await connection.execute("DELETE FROM " + table + " WHERE instance=?", [instance]);
      for (let start = 0; start < calendar.length; start += 500) {
        const batch = calendar.slice(start, start + 500);
        await connection.execute("INSERT INTO " + table + " (instance,date) VALUES " + batch.map(() => "(?,?)").join(","),
          batch.flatMap(day => [instance, day]));
      }
      const projected = await readSourceDates(connection, table, instance);
      if (JSON.stringify(projected) !== JSON.stringify(calendar)) throw new Error("LEGACY_PROJECTION_VERIFY_FAILED");
      await connection.commit();
      return { projected: projected.length };
    } catch (error) {
      await connection.rollback();
      throw error;
    }
  });
}

async function main() {
  const [mode, manifestPath, ...extra] = process.argv.slice(2);
  if (!["--check", "--apply", "--restore-legacy"].includes(mode) || !manifestPath || extra.length) {
    throw new Error("Usage: node scripts/migrate-g02-holidays.cjs --check|--apply|--restore-legacy <manifest.json>");
  }
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  if (!["homolog", "production"].includes(manifest.environment) || !Array.isArray(manifest.tenants) || !manifest.tenants.length) {
    throw new Error("INVALID_MIGRATION_MANIFEST");
  }
  serverUrl("INSTANCES_DATABASE_URL", checkedIdentity(manifest.instancesDatabase));
  const registry = await prisma.server.findMany({ select: { instanceName: true, host: true, port: true, database: true } });
  const database = getTenantDatabase();
  const fenced = lockList("G02_MIGRATING_INSTANCES");
  const enabled = lockList("G02_ENABLED_INSTANCES");
  const ready = [];
  const identified = new Set();
  for (const tenant of manifest.tenants) {
    const { instance, sources, rollbackSource } = tenant;
    if (typeof instance !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,190}$/.test(instance) || identified.has(instance) ||
        !Array.isArray(sources) || !sources.length) throw new Error("INVALID_MIGRATION_TENANT");
    identified.add(instance);
    const destination = checkedIdentity(tenant.destination);
    const aliases = registry.filter(row => physicalKey(row) === physicalKey(destination));
    if (aliases.length !== 1 || aliases[0].instanceName !== instance) throw new Error("UNEXPECTED_OR_SHARED_CRM_DESTINATION: " + instance);
    if (mode !== "--check" && !fenced.has(instance)) throw new Error("MIGRATION_FENCE_REQUIRED: " + instance);
    if (mode === "--apply" && enabled.has(instance)) throw new Error("CALENDAR_ALREADY_ENABLED: " + instance);
    if (mode === "--restore-legacy" && (!Number.isInteger(rollbackSource) || !sources[rollbackSource])) throw new Error("ROLLBACK_SOURCE_REQUIRED: " + instance);
    const dates = [];
    const connections = [];
    for (const source of sources) {
      const sourceDates = await withSource(source, (db, table) => readSourceDates(db, table, instance));
      dates.push(...sourceDates);
      connections.push({ kind: source.kind, database: source.database, dates: sourceDates.length });
    }
    const distinct = [...new Set(dates)];
    const result = await migrateHolidayDates(database, instance, destination, distinct, false);
    ready.push({ tenant, connections, distinct, result });
  }
  for (const { tenant, connections, distinct, result } of ready) {
    const { instance, destination } = tenant;
    const outcome = mode === "--apply" ? await migrateHolidayDates(database, instance, destination, distinct, true)
      : mode === "--restore-legacy" ? await restoreLegacy(tenant.sources[tenant.rollbackSource], instance, result.calendar)
        : result;
    const { calendar, ...receipt } = outcome;
    console.log(JSON.stringify({ environment: manifest.environment, mode, instance, destination, sources: connections,
      ...(calendar ? { crmDates: calendar.length } : {}), ...receipt }));
  }
}

main().catch(error => {
  const message = String(error.message);
  const safe = /^(?:[A-Z_]+(?:: [a-zA-Z0-9_-]+)?|Usage: .+)$/.test(message) ? message : error.code || "MIGRATION_ERROR";
  console.error(JSON.stringify({ code: safe, outcome: error.outcome ?? "UNCONFIRMED" }));
  process.exitCode = 1;
}).finally(async () => {
  await closeTenantDatabase();
  await prisma.$disconnect();
});
