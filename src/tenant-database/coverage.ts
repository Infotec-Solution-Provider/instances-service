import { createHash, createHmac, randomUUID } from "node:crypto";
import { fail, marks, type Command, type Action } from "./coverage-command";
import { automaticAvailable, acceptsCoverageWrites, coverageEnabled } from "./coverage-config";
import { distribute, type Snapshot } from "./coverage-distribution";
import { supersedeCoverage } from "./coverage-hooks";
import {
	context,
	settings,
	checkWrites,
	options,
	list,
	updateSettings,
	ts,
	type Context,
} from "./coverage-store";
import { history, detail, adjust, manualReturn } from "./coverage-return";
import { customers } from "./coverage-customers";
import type { TenantTransaction } from "./transaction";

type Outcome = {
	id: number;
	status: "conflict" | "transferred" | "updated" | "returned";
	reason: string | null;
};
export type Result = { operationId: string; items: Outcome[] };
type StoredPreview = { revision: number; version: string; items: Snapshot[] };
type Receipt = { kind: string; requestHash: string; result: string; fresh: number };
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

function transferHash(input: Action<"preview" | "confirm">) {
	return digest([
		input.sourceId,
		input.operatorIds,
		input.strategy,
		// Keep the original tuple for previews and receipts issued before the picker.
		input.items.map((i) =>
			i.expectedCustomerId === undefined
				? [i.id, i.destinationId ?? null]
				: [i.id, i.destinationId ?? null, i.expectedCustomerId],
		),
		input.returnAt,
		input.includeRescheduled,
	]);
}
async function receipt(ctx: Context, operationId: string) {
	const [row] = await ctx.tx.execute<(Receipt & { actorId: number; sectorId: number | null })[]>(
		`SELECT actor_id AS actorId,sector_id AS sectorId,kind,request_hash AS requestHash,result_json AS result,
 created_at>=DATE_SUB(${ts},INTERVAL 30 MINUTE) AS fresh FROM crm_schedule_coverage_receipts
 WHERE operation_id=? FOR UPDATE`,
		[operationId],
	);
	if (row && (row.actorId !== ctx.actorId || row.sectorId !== ctx.sector)) return fail("NOT_FOUND");
	return row;
}

async function save(
	ctx: Context,
	operationId: string,
	kind: string,
	hash: string,
	result: StoredPreview | Result,
) {
	await ctx.tx.execute(
		`INSERT INTO crm_schedule_coverage_receipts(operation_id,actor_id,sector_id,kind,request_hash,result_json,created_at)
 VALUES (?,?,?,?,?,?,${ts})`,
		[operationId, ctx.actorId, ctx.sector, kind, hash, JSON.stringify(result)],
	);
}

async function preview(ctx: Context, input: Action<"preview">, secret: string) {
	if (input.returnAt && input.returnAt <= ctx.now) return fail("INVALID");
	const config = await settings(ctx.tx);
	const { items, loads } = await distribute(ctx, input);
	const operationId = randomUUID(),
		hash = transferHash(input);
	// Remember exactly the assignments seen by the administrator, not a list regenerated on confirm.
	const snapshots = items.map(({ id, customerId, campaignId, scheduledAt, destinationId, reason }) => ({
		id,
		customerId,
		campaignId,
		scheduledAt,
		destinationId,
		reason,
	}));
	const version = createHmac("sha256", secret)
		.update(JSON.stringify([ctx.tx.tenant, operationId, hash, config, snapshots]))
		.digest("hex");
	await save(ctx, operationId, "preview", hash, { revision: config.revision, items: snapshots, version });
	return { operationId, version, items, loads, settings: config };
}

async function confirm(ctx: Context, input: Action<"confirm">, original: StoredPreview): Promise<Result> {
	const { tx } = ctx;
	const config = await settings(tx);
	if (
		config.revision !== original.revision ||
		original.version !== input.version ||
		(input.returnAt && input.returnAt <= ctx.now)
	)
		return fail("CHANGED");
	const { items, sourceName } = await distribute(ctx, input, original.items);
	const accepted = items.filter((row) => row.reason === null && row.destinationId !== null);
	const { operationId } = input;
	if (accepted.length) {
		const { insertId } = await tx.execute<{ insertId: number }>(
			`INSERT INTO crm_schedule_coverages
   (operation_id,actor_id,actor_name,source_id,source_name,created_at,rule,settings_revision,strategy,return_at,include_rescheduled)
   VALUES (?,?,?,?,?,${ts},?,?,?,?,?)`,
			[
				operationId,
				ctx.actorId,
				ctx.actorName,
				input.sourceId,
				sourceName,
				config.rule,
				config.revision,
				input.strategy,
				input.returnAt,
				Number(input.includeRescheduled),
			],
		);
		if (!Number.isSafeInteger(insertId) || insertId < 1) return fail("UNAVAILABLE");
		const ids = accepted.map((row) => row.id);
		await supersedeCoverage(tx, ids);
		const changed = await tx.execute<{ affectedRows: number }>(
			`UPDATE campanhas_clientes SET OPERADOR=CASE CODIGO
   ${accepted.map(() => "WHEN ? THEN ?").join(" ")} ELSE OPERADOR END WHERE CODIGO IN (${marks(ids)})
   AND OPERADOR=? AND CONCLUIDO='NAO'`,
			[...accepted.flatMap((row) => [row.id, row.destinationId]), ...ids, input.sourceId],
		);
		if (changed.affectedRows !== ids.length) return fail("CHANGED");
		await tx.execute(
			`INSERT INTO crm_schedule_coverage_items (coverage_id,schedule_id,active_schedule_id,customer_id,customer_name,
   campaign_id,campaign_name,destination_id,destination_name,scheduled_at) VALUES ${ids.map(() => "(?,?,?,?,?,?,?,?,?,?)").join(",")}`,
			accepted.flatMap((row) => [
				insertId,
				row.id,
				row.id,
				row.customerId,
				row.customerName,
				row.campaignId,
				row.campaignName,
				row.destinationId,
				row.destinationName,
				row.scheduledAt,
			]),
		);
	}
	const byId = new Map(items.map((row) => [row.id, row]));
	return {
		operationId,
		items: original.items.map(({ id }) => {
			const row = byId.get(id);
			return row && row.reason === null
				? { id, status: "transferred", reason: null }
				: {
						id,
						status: "conflict",
						reason: row?.reason ?? "Agendamento indisponível após a prévia.",
					};
		}),
	};
}

export async function runCoverage(tx: TenantTransaction, input: Command, secret: string) {
	if (!coverageEnabled(tx.tenant)) return fail("DISABLED");
	const ctx = await context(tx, input);
	switch (input.action) {
		case "options":
			return options(ctx);
		case "list":
			return list(ctx, input);
		case "customers":
			return customers(ctx, input);
		case "history":
			return history(ctx, input);
		case "detail":
			return detail(ctx, input.transferId);
		case "receipt": {
			const row = await receipt(ctx, input.operationId);
			if (!row || row.kind === "preview" || row.kind === "unconfirmed") {
				// The response may have been lost before reaching this service. Fence off a late
				// request with the same key before letting the administrator make a fresh attempt.
				await checkWrites(tx);
				if (!row)
					await save(ctx, input.operationId, "unconfirmed", "0".repeat(64), {
						operationId: input.operationId,
						items: [],
					});
				else if (row.kind === "preview")
					await tx.execute(
						"UPDATE crm_schedule_coverage_receipts SET kind='unconfirmed',result_json='{}' WHERE operation_id=?",
						[input.operationId],
					);
				// Translate after commit. Throwing here would roll back the fence.
				return { unconfirmed: true } as const;
			}
			return JSON.parse(row.result) as Result;
		}
	}
	await checkWrites(tx);
	if (input.action === "settings") return updateSettings(ctx, input);
	if (input.action === "preview") {
		if (input.returnAt && !automaticAvailable(tx.tenant)) return fail("UNAVAILABLE");
		if (!acceptsCoverageWrites(tx.tenant)) return fail("DISABLED");
		return preview(ctx, input, secret);
	}
	const op = input.operationId;
	const hash =
		input.action === "confirm"
			? transferHash(input)
			: input.action === "return"
				? digest([input.transferId, input.scheduleIds])
				: digest([
						input.transfers.map((t) =>
							t.scheduledIds
								? [t.id, t.revision, [...t.scheduledIds].sort((a, b) => a - b)]
								: [t.id, t.revision],
						),
						input.returnAt,
					]);
	const saved = await receipt(ctx, op);
	if (
		saved &&
		(hash !== saved.requestHash ||
			(saved.kind !== input.action && !(saved.kind === "preview" && input.action === "confirm")))
	)
		return fail("OPERATION_CONFLICT");
	if (saved && saved.kind !== "preview") return JSON.parse(saved.result) as Result;
	if (input.action !== "return" && input.returnAt && !automaticAvailable(tx.tenant))
		return fail("UNAVAILABLE");
	if (input.action === "confirm") {
		if (!acceptsCoverageWrites(tx.tenant)) return fail("DISABLED");
		if (Number(saved?.fresh) !== 1 || !saved) return fail("CHANGED");
		const result = await confirm(ctx, input, JSON.parse(saved.result) as StoredPreview);
		await tx.execute(
			`UPDATE crm_schedule_coverage_receipts SET kind='confirm',result_json=?,created_at=${ts} WHERE operation_id=?`,
			[JSON.stringify(result), op],
		);
		return result;
	}
	const result = input.action === "return" ? await manualReturn(ctx, input) : await adjust(ctx, input);
	await save(ctx, op, input.action, hash, result);
	return result;
}
