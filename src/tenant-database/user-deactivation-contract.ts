import { TenantDatabaseError } from "./error";

export const deactivationOperation = "crm.user.deactivate";
export const receiptTable = "crm_user_deactivations";
export const reviewTable = "crm_user_deactivation_reviews";
export const deactivationLimit = 4000;

export type Decision = { scheduleId: number; destination: number };
type Base = { actorId: number; operatorId: number };
export type DeactivationCommand = Base & (
  | { action: "preview" } | { action: "review"; operationId?: string }
  | { action: "apply"; operationId: string; version: string; decisions: Decision[] }
  | { action: "resolve"; operationId: string; version: string; decision: Decision }
  | { action: "confirmErp"; operationId: string }
);

export function deactivationError(reason: string): never {
  throw new TenantDatabaseError("TENANT_USER_DEACTIVATION_" + reason);
}

function id(value: unknown, min = 1): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min && value <= 2147483647;
}

function decision(value: unknown): Decision {
  const item = value as Partial<Decision> | null;
  if (!item || Object.keys(item).length !== 2 || !id(item.scheduleId) || !id(item.destination, 0))
    return deactivationError("INVALID");
  return { scheduleId: item.scheduleId, destination: item.destination };
}

export function parseDeactivation(input: Record<string, unknown>): DeactivationCommand {
  const { action, actorId, operatorId, operationId, version, decisions } = input;
  if (!id(actorId) || !id(operatorId) || typeof action !== "string" || !["preview", "review", "apply", "resolve", "confirmErp"].includes(action))
    return deactivationError("INVALID");
  const base = { actorId, operatorId };
  const keys = ["operation", "action", "actorId", "operatorId"];
  if (action !== "preview") keys.push("operationId");
  if (action === "apply" || action === "resolve") keys.push("version", action === "apply" ? "decisions" : "decision");
  if (Object.keys(input).some(key => !keys.includes(key))) return deactivationError("INVALID");
  if (action === "preview" || (action === "review" && operationId === undefined)) return { ...base, action };
  if (typeof operationId !== "string" || !/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(operationId))
    return deactivationError("INVALID");
  if (action === "confirmErp" || action === "review") return { ...base, action, operationId };
  if (typeof version !== "string" || !/^[\da-f]{64}$/.test(version)) return deactivationError("INVALID");
  if (action === "resolve") return { ...base, action, operationId, version, decision: decision(input["decision"]) };
  if (!Array.isArray(decisions) || decisions.length > deactivationLimit) return deactivationError("INVALID");
  const sorted = decisions.map(decision).sort((a, b) => a.scheduleId - b.scheduleId);
  if (new Set(sorted.map(item => item.scheduleId)).size !== sorted.length) return deactivationError("INVALID");
  return { ...base, action: "apply", operationId, version, decisions: sorted };
}
