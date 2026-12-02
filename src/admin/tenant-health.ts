import { createConnection } from "mysql2";
import { setTimeout } from "node:timers";
import { prisma } from "../services/prisma.service";

type ActiveDatabase = { host: string; port: number; username: string; password: string; database: string };
type TenantDestination = { name: string; server: ActiveDatabase | null };
type DatabaseCheck = {
  status: "ok" | "failed" | "unknown" | "not_configured";
  checkedAt: string;
  reason?: "probe_capacity" | "database_catalog_unavailable" | "database_unreachable" | "database_not_configured";
};

const maxConcurrentProbes = 6;
const catalogTimeoutMs = 1800;
const connectionTimeoutMs = 2500;
let activeProbes = 0;

function lookupDatabase(tenant: string): Promise<TenantDestination | null> {
  return prisma.instance.findUnique({
    where: { name: tenant },
    select: { name: true, server: { select: { host: true, port: true, username: true, password: true, database: true } } },
  });
}

function queryDatabase(target: ActiveDatabase): Promise<void> {
  return new Promise((resolve, reject) => {
    const connection = createConnection({
      host: target.host,
      port: target.port,
      user: target.username,
      password: target.password,
      database: target.database,
      charset: "latin1_swedish_ci",
      connectTimeout: connectionTimeoutMs,
    });
    let finished = false;
    const finish = (error?: unknown) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      connection.destroy();
      if (error) reject(error);
      else resolve();
    };
    const timer = setTimeout(() => finish(new Error("Database healthcheck timed out")), connectionTimeoutMs);
    connection.on("error", finish);
    connection.query("SELECT 1", error => finish(error));
  });
}

export async function checkTenantDatabase(
  tenant: string,
  load: typeof lookupDatabase = lookupDatabase,
  probe: typeof queryDatabase = queryDatabase,
): Promise<{ database: DatabaseCheck }> {
  const result = (status: DatabaseCheck["status"], reason?: DatabaseCheck["reason"]) =>
    ({ database: { status, checkedAt: new Date().toISOString(), ...(reason ? { reason } : {}) } });
  if (activeProbes >= maxConcurrentProbes) return result("unknown", "probe_capacity");
  activeProbes++;

  let catalogTimer: NodeJS.Timeout | undefined;
  const catalog = Promise.resolve().then(() => load(tenant)).catch(() => undefined);
  const destination = await Promise.race([
    catalog,
    new Promise<undefined>(resolve => {
      catalogTimer = setTimeout(() => resolve(undefined), catalogTimeoutMs);
    }),
  ]);
  clearTimeout(catalogTimer);
  if (destination === undefined) {
    void catalog.finally(() => { activeProbes--; });
    return result("unknown", "database_catalog_unavailable");
  }
  try {
    if (!destination?.server || destination.name !== tenant) return result("not_configured", "database_not_configured");
    await probe(destination.server);
    return result("ok");
  } catch {
    return result("failed", "database_unreachable");
  } finally {
    activeProbes--;
  }
}
