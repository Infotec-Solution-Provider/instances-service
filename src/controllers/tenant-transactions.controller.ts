import { parseRepurchase, type RepurchaseConfirmation, guardGeneratedRepurchase } from "../tenant-database/repurchase";
import { repurchaseOperation, repurchaseTables, runRepurchase } from "../tenant-database/repurchase-requests";
import { prepareLegacyRepurchase } from "../telephony-finish-v2/legacy-repurchase";
import { deactivationTables, runDeactivation } from "../tenant-database/user-deactivation";
import { deactivationOperation, parseDeactivation } from "../tenant-database/user-deactivation-contract";
import { operatorFiltersOperation, operatorFiltersTables, parseOperatorFiltersCommand, runOperatorFilters } from "../tenant-database/operator-filters";
import {
	operatorEmailProfileOperation, operatorEmailProfileTables, parseOperatorEmailProfileCommand, writeOperatorEmailProfile,
} from "../tenant-database/operator-email-profile";
import {
	emailTemplateOperation, emailTemplateTables, parseEmailTemplateCommand, writeEmailTemplate,
} from "../tenant-database/email-template";
import { createManualAttendance, manualAttendanceTables, parseManualAttendance, readManualAttendance } from "../tenant-database/manual-attendance";
import { correctScheduleResult, parseResultCorrection, resultCorrectionTables } from "../tenant-database/result-correction";
import { recordTemporaryScheduleChange, temporaryScheduleDestination, temporaryScheduleEnabled } from "../tenant-database/schedule-temporary";
import { parseScheduleBatchCommand, runScheduleBatch, scheduleBatchEnabled, scheduleBatchOperation, scheduleBatchTables } from "../tenant-database/schedule-batch";
import { coverageEnabled, coverageOperation, coverageDomainTables } from "../tenant-database/coverage-config";
import { completeCoverage, reconcileCoverage } from "../tenant-database/coverage-hooks";
import { parseCoverage } from "../tenant-database/coverage-command";
import { pickerCatalogs } from "../tenant-database/customer-picker";
import { runCoverage } from "../tenant-database/coverage";
import { createSchedule, parseScheduleCreate, scheduleCreateOperation, scheduleCreateTables } from "../tenant-database/schedule-create";
import { holidayBlockedCode, requireHolidaySchedulingAllowed, scheduleHolidayEnabled, scheduleHolidayTables } from "../tenant-database/schedule-holiday";
import {
	batchWindowOperation, lockScheduleOperator, parseBatchWindowCommand, previewBatchWindow, requireGeneratedBatchWindow,
	parseWindowCommand, previewScheduleWindow, requirePersistedScheduleWindow, scheduleWindowEnabled,
	scheduleWindowOperation, whatsappScheduleOperation, windowTables, withWindowTables, writeWhatsappSchedule,
} from "../tenant-database/schedule-window";
import { disabledBatchWindow, disabledWindow } from "../tenant-database/schedule-window-rules";
import { operationalLogOperation } from "../tenant-database/operational-log-retention";
import { dispatchOperationalLogRetention, operationalLogErrorStatus } from "./operational-log-retention.controller";
import { sharedInfotecConfigured } from "../services/shared-infotec-operational-log.service";
import { createHmac, timingSafeEqual } from "node:crypto";
import { Router } from "express";
import { getTenantDatabase } from "../services/tenant-database.service";
import { TenantDatabaseError } from "../tenant-database/error";
import { erpPurchasesOperation, erpPurchasesTables, importErpPurchases, parseErpPurchases } from "../tenant-database/erp-purchases-import";
import { applyFinalizationBlockRequest } from "../tenant-database/telephony-block-request";
import {
	noActionConfirmOperation,
	noActionOperation,
	noActionTables,
	parseNoActionCommand,
	runNoAction,
} from "../tenant-database/no-action-inactivation";
import { parseRepair, repairOperation, repairTables, runCampaignRepair } from "../crm-campaign-repair/service";
import { parseRuntimeCommand, uuid as runtimeUuid } from "../telephony-runtime/contract";
import { runRuntime, afterTelephonyFinish, lockTelephonyOperator } from "../telephony-runtime/runtime";
import {
	closeQueueHistory, deleteQueueReservation, ensureQueueCallFinished, lockQueueActor, lockQueueReservation,
	lockReservedSchedule, queueAttemptPhone, queueDestination, requireQueueStorage, reservationRuntimeEnabled,
	type QueueReservation,
} from "../telephony-runtime/queue-reservation-store";
import {
	createReservedLegacySuccessor, legacyFinishHistorySql, legacyFinishReceiptSql, reservedFinishClock,
	reservedLegacyFinishUpdate, type ReservedLegacyFinish,
} from "../telephony-runtime/reserved-queue-finish";
import { isLegacyRecordingCall, lockLegacyRecordingCall, linkLegacyRecordingHistory, type LegacyRecordingCall } from "../telephony-runtime/legacy-recording-link";
import { parsePauseEligibility, operatorPauseEligibility } from "../telephony-runtime/operator-pause";
import { civil, parseFinishV2, FinishV2Error } from "../telephony-finish-v2/contract";
import { finishTelephonyV2, finishV2Tables } from "../telephony-finish-v2/finish";
import type { TenantDatabase } from "../tenant-database/tenant-database";
import { synchronizeCustomerPhones } from "../services/customer-phone-sync";
import { synchronizeCustomerMunicipality } from "../services/customer-municipality";
import {
	customerAuditFields,
	customerAuditTables,
	prepareCustomerAudit,
	readCustomerAuditValues,
	writeCustomerAudit,
	type CustomerAuditRequest,
} from "../services/customer-change-audit";
import { validateSatisfactionEffects } from "../services/satisfaction-effect";
import {
	parseImportReceipt,
	findImportReceipt,
	writeImportReceipt,
	type CustomerImportReceipt,
} from "../services/customer-import-receipt";
import {
	proposalBatch,
	finishProposalStatements,
	lockProposalScope,
	type ProposalScope,
} from "../crm-proposals/commands";
import { proposalTables, eventSql, deleteSql } from "../crm-proposals/sql";
import {
	parseTransfer,
	transferCustomers,
	transferTables,
} from "../tenant-database/administration-transfer";
import {
	administrationActionTables,
	administrationActionsOperation,
	parseAdministrationAction,
	runAdministrationAction,
} from "../tenant-database/administration-actions";

const reviewedHomologCrmDatabases = new Map([
	["homolog", "homolog-crm"],
	["suprimaxxi", "homolog-crm-suprimaxxi"],
	["infotec", "crm-sgr-infotec-prod"],
]);

function reviewedHomologCrmDatabase(instance: string) {
	if (instance === "infotec" && process.env["ADMIN_ENVIRONMENT"] !== "homolog") return undefined;
	return reviewedHomologCrmDatabases.get(instance);
}

const allowedTables = new Set([
	"campanhas_clientes",
	"telephony_schedule_edits",
	"clientes",
	"operadores",
	"campanhas_clientes_validade",
]);
const requiredTables = [
	"campanhas_clientes",
	"telephony_schedule_edits",
	"clientes",
	"operadores",
];
const generationTables = [
	"campanhas",
	"campanhas_clientes",
	"clientes",
	"operadores",
	"excecoes",
	"excecoes_cidade",
	"excecoes_estado",
	"excecoes_segmentos",
];
const finishTables = [
	"campanhas_clientes",
	"historico_cli",
	"telephony_schedule_finishes",
	"resultados",
	"operadores",
];
const surveyTables = [
	"pesquisa_satisfacao",
	"pesquisa_satisfacao_avaliacao",
	"telephony_satisfaction_submissions",
];
const windowMs = 60_000;
interface Statement {
	sql: string;
	params: (string | number | boolean | null)[];
	expectAffectedRows: number;
}
interface Batch {
	operation: string;
	generationActorId?: number;
	repurchase?: RepurchaseConfirmation;
	campaignId?: number;
	scheduleId?: number;
	blockApprovalRequired?: boolean;
	proposalScope?: ProposalScope;
	recordingCall?: LegacyRecordingCall;
	reservation?: ReservedLegacyFinish;
	customerId?: number;
	customerAudit?: CustomerAuditRequest;
	syncPhones?: boolean;
	importReceipt?: CustomerImportReceipt;
	questionId?: number;
	surveyQuestions?: { id: number; description: string }[];
	tables: string[];
	statements: Statement[];
}

function customerBatch(batch: Record<string, unknown>): Batch {
	const invalid = (): never => {
		throw new TenantDatabaseError("TENANT_TRANSACTION_INVALID_REQUEST");
	};
	const receipt =
		batch["importReceipt"] === undefined
			? undefined
			: parseImportReceipt(batch["importReceipt"]);
	const auditActorId = batch["auditActorId"];
	if (auditActorId !== undefined && (typeof auditActorId !== "number" || !Number.isInteger(auditActorId)
		|| auditActorId < 1 || auditActorId > 2147483647 || (receipt && auditActorId !== receipt.actorId))) return invalid();
	const permitted = new Set([
		"clientes",
		"parametros",
		"motivo_desativacao_cliente",
		"operadores",
		"grupos",
		"origens_sgr",
		"midias",
		"unidades",
		"segmentos",
		"campanhas",
		"uf",
		"fones_campanha_cli",
		...(receipt ? ["crm_import_receipts"] : []),
	]);
	if (
		Object.keys(batch).some(
			(key) =>
				![
					"operation",
					"customerId",
					"auditActorId",
					"syncPhones",
					"importReceipt",
					"tables",
					"statements",
				].includes(key),
		) ||
		!Number.isInteger(batch["customerId"]) ||
		Number(batch["customerId"]) < 0 ||
		Number(batch["customerId"]) > 2147483647 ||
		!Array.isArray(batch["tables"]) ||
		batch["tables"].length > permitted.size ||
		batch["tables"].some((table) => !permitted.has(table)) ||
		!["clientes", "parametros"].every((table) =>
			(batch["tables"] as unknown[]).includes(table),
		) ||
		!Array.isArray(batch["statements"]) ||
		batch["statements"].length < 1 ||
		batch["statements"].length > 2
	)
		return invalid();
	if (
		receipt &&
		(batch["customerId"] !== 0 ||
			batch["syncPhones"] !== true ||
			(receipt.identity !== "erp" && batch["statements"].length !== 1) ||
			!["crm_import_receipts", "operadores"].every((table) =>
				(batch["tables"] as unknown[]).includes(table),
			))
	)
		return invalid();
	if (
		(batch["syncPhones"] !== undefined && batch["syncPhones"] !== true) ||
		(batch["tables"] as string[]).includes("fones_campanha_cli") !==
			(batch["syncPhones"] === true)
	)
		return invalid();
	const statements = batch["statements"].map(
		(input: unknown, index: number): Statement => {
			if (!input || typeof input !== "object" || Array.isArray(input))
				return invalid();
			const data = input as Record<string, unknown>,
				sql = data["sql"],
				params = data["params"];
			if (
				Object.keys(data).some(
					(key) =>
						!["sql", "params", "expectAffectedRows"].includes(key),
				) ||
				typeof sql !== "string" ||
				Buffer.byteLength(sql) > 65536 ||
				/;|--|\/\*|#/.test(sql) ||
				!(
					index === 0
						? Number(batch["customerId"]) === 0
							? /^INSERT INTO `?clientes`?\s*\(/i
							: /^UPDATE `?clientes`?\s/i
						: /^INSERT INTO `?motivo_desativacao_cliente`?\s*\(/i
				).test(sql) ||
				!Array.isArray(params) ||
				params.length > 200 ||
				params.some(
					(value) =>
						value !== null &&
						typeof value !== "string" &&
						typeof value !== "boolean" &&
						!(typeof value === "number" && Number.isFinite(value)),
				) ||
				(index === 0
					? data["expectAffectedRows"] !== 1
					: ![0, 1].includes(Number(data["expectAffectedRows"])))
			)
				return invalid();
			if (
				index === 1 &&
				!(batch["tables"] as unknown[]).includes(
					"motivo_desativacao_cliente",
				)
			)
				return invalid();
			return {
				sql,
				params,
				expectAffectedRows: Number(data["expectAffectedRows"]),
			};
		},
	);
	if (
		!batch["syncPhones"] &&
		(Number(batch["customerId"]) === 0 ||
			/\b(?:AREA[123]|AREAFAX|FONE[123]|FAX|DESC_FONE[123]|DESCFAX|OBS_FONE[123]|OBS_FAX)`?\s*=/i.test(
				statements[0]!.sql,
			))
	)
		return invalid();
	const customerId = Number(batch["customerId"]);
	let customerAudit: CustomerAuditRequest | undefined;
	if (auditActorId !== undefined) {
		const fields = customerAuditFields(statements[0]!.sql, statements[0]!.params, customerId);
		if (!fields) return invalid();
		customerAudit = { actorId: auditActorId, fields };
	}
	return {
		operation: "crm.customer.write",
		customerId,
		...(customerAudit ? { customerAudit } : {}),
		syncPhones: batch["syncPhones"] === true,
		...(receipt ? { importReceipt: receipt } : {}),
		tables: [...new Set(batch["tables"] as string[])],
		statements,
	};
}

function questionBatch(batch: Record<string, unknown>): Batch {
	const invalid = (): never => {
		throw new TenantDatabaseError("TENANT_TRANSACTION_INVALID_REQUEST");
	};
	if (
		Object.keys(batch).some(
			(k) =>
				!["operation", "questionId", "tables", "statements"].includes(
					k,
				),
		) ||
		!Number.isInteger(batch["questionId"]) ||
		Number(batch["questionId"]) < 0 ||
		Number(batch["questionId"]) > 2147483647 ||
		!Array.isArray(batch["tables"]) ||
		batch["tables"].length !== 2 ||
		!["pesquisa_satisfacao", "pesquisa_satisfacao_avaliacao"].every(
			(table) => (batch["tables"] as unknown[]).includes(table),
		) ||
		!Array.isArray(batch["statements"]) ||
		batch["statements"].length !== 1
	)
		return invalid();
	const statement = batch["statements"][0];
	if (
		!statement ||
		typeof statement !== "object" ||
		Object.keys(statement).some(
			(k) => !["sql", "params", "expectAffectedRows"].includes(k),
		) ||
		typeof statement.sql !== "string" ||
		statement.sql.length > 4096 ||
		/;|--|\/\*|#/.test(statement.sql) ||
		!(
			Number(batch["questionId"]) === 0
				? /^INSERT INTO pesquisa_satisfacao \(PESQ_DESCRICAO\)/
				: /^(?:UPDATE pesquisa_satisfacao SET |DELETE FROM pesquisa_satisfacao WHERE )/
		).test(statement.sql) ||
		statement.expectAffectedRows !== 1 ||
		!Array.isArray(statement.params) ||
		statement.params.length > 4 ||
		statement.params.some(
			(p: unknown) =>
				p !== null &&
				typeof p !== "string" &&
				!(typeof p === "number" && Number.isInteger(p)),
		)
	)
		return invalid();
	return {
		operation: "crm.satisfaction.question.write",
		questionId: Number(batch["questionId"]),
		tables: ["pesquisa_satisfacao", "pesquisa_satisfacao_avaliacao"],
		statements: [statement],
	};
}

function parseBatch(value: unknown): Batch {
	const invalid = (): never => {
		throw new TenantDatabaseError("TENANT_TRANSACTION_INVALID_REQUEST");
	};
	if (!value || typeof value !== "object" || Array.isArray(value))
		return invalid();
	const batch = value as Record<string, unknown>;
	if (batch["operation"] === "crm.customer.write")
		return customerBatch(batch);
	if (batch["operation"] === "crm.proposal.change")
		return proposalBatch(batch);
	if (batch["operation"] === "crm.satisfaction.question.write")
		return questionBatch(batch);
	const generation = batch["operation"] === "crm.campaign.generate";
	const finish = batch["operation"] === "telephony.schedule.finish";
	const repurchase = parseRepurchase(batch["repurchase"]);
	const reservationId = batch["reservationId"];
	let reservation: ReservedLegacyFinish | undefined;
	const reservationFields = ["reservationActorId", "reservationNextAt", "reservationRedialPhone", "reservationDelegateId"];
	if (reservationId !== undefined) {
		const actorId = batch["reservationActorId"], redialPhone = batch["reservationRedialPhone"], delegateId = batch["reservationDelegateId"];
		if (!finish || !Number.isInteger(actorId) || Number(actorId) < 1 || Number(actorId) > 2147483647 ||
			(redialPhone !== undefined && (typeof redialPhone !== "string" || !/^\d{10,12}$/.test(redialPhone))) ||
			(delegateId !== undefined && (!Number.isInteger(delegateId) || Number(delegateId) < 1 || Number(delegateId) > 2147483647)))
			return invalid();
		let nextAt: string | undefined;
		try {
			nextAt = batch["reservationNextAt"] === undefined ? undefined : civil(batch["reservationNextAt"]);
		} catch (error) {
			if (error instanceof FinishV2Error) return invalid();
			throw error;
		}
		reservation = {
			id: runtimeUuid(reservationId), actorId: Number(actorId),
			...(nextAt ? { nextAt } : {}),
			...(typeof redialPhone === "string" ? { redialPhone } : {}),
			...(delegateId !== undefined ? { delegateId: Number(delegateId) } : {}),
		};
	} else if (reservationFields.some(key => batch[key] !== undefined)) return invalid();
	const blockApprovalRequired = batch["blockApprovalRequired"];
	if (blockApprovalRequired !== undefined && (!finish || typeof blockApprovalRequired !== "boolean"))
		return invalid();
	const survey = finish && batch["surveyQuestions"] !== undefined;
	const recordingCall = batch["recordingCall"];
	if (recordingCall !== undefined && (!finish || !isLegacyRecordingCall(recordingCall) ||
		(reservation && recordingCall.actorId !== reservation.actorId))) return invalid();
	if (
		survey &&
		(!Array.isArray(batch["surveyQuestions"]) ||
			!batch["surveyQuestions"].length ||
			batch["surveyQuestions"].length > 100 ||
			batch["surveyQuestions"].some((q: unknown, i: number) => {
				if (!q || typeof q !== "object" || Array.isArray(q))
					return true;
				const value = q as Record<string, unknown>;
				return (
					Object.keys(value).some(
						(k) => !["id", "description"].includes(k),
					) ||
					!Number.isInteger(value["id"]) ||
					Number(value["id"]) < 1 ||
					Number(value["id"]) > 2147483647 ||
					typeof value["description"] !== "string" ||
					value["description"].length > 1000 ||
					(i > 0 &&
						Number(
							(batch["surveyQuestions"] as { id: number }[])[
								i - 1
							]!.id,
						) >= Number(value["id"]))
				);
			}))
	)
		return invalid();
	const permitted = generation
		? new Set(generationTables)
		: finish
			? new Set([
					...finishTables,
					...proposalTables,
					...(survey ? surveyTables : []),
				])
			: allowedTables;
	const required = generation
		? generationTables
		: finish
			? [...finishTables, ...(survey ? surveyTables : [])]
			: requiredTables;
	if (
		Object.keys(batch).some(
			(key) =>
				![
					"operation",
					"tables",
					"statements",
					...(generation ? ["campaignId", "generationActorId"] : []),
					"repurchase",
					...(finish ? ["scheduleId", "surveyQuestions", "recordingCall", "blockApprovalRequired", "reservationId", ...reservationFields] : []),
				].includes(key),
		) ||
		(generation &&
			(!Number.isInteger(batch["campaignId"]) ||
				Number(batch["campaignId"]) < 1 ||
				Number(batch["campaignId"]) > 2147483647)) ||
		(finish &&
			(!Number.isInteger(batch["scheduleId"]) ||
				Number(batch["scheduleId"]) < 1 ||
				Number(batch["scheduleId"]) > 2147483647)) ||
		(!generation &&
			!finish &&
			batch["operation"] !== "telephony.schedule.edit") ||
		!Array.isArray(batch["tables"]) ||
		batch["tables"].length > permitted.size ||
		batch["tables"].some(
			(table) => typeof table !== "string" || !permitted.has(table),
		) ||
		required.some(
			(table) => !(batch["tables"] as unknown[]).includes(table),
		) ||
		!Array.isArray(batch["statements"]) ||
		(finish
			? batch["statements"].length < (survey ? 5 : 3) ||
				batch["statements"].length > (survey ? 47 : 45)
			: batch["statements"].length !== 2)
	)
		return invalid();
	const baseCount = finish ? (survey ? 5 : 3) : 2;
	const extensions =
		finish && batch["statements"].length > baseCount
			? finishProposalStatements(
					batch["statements"].slice(baseCount),
					Number(batch["scheduleId"]),
					reservation?.actorId,
				)
			: [];
	if (
		["propostas", "propostas_compras", "crm_proposal_events"].some(
			(table) =>
				(batch["tables"] as string[]).includes(table) !==
				Boolean(extensions.length),
		)
	)
		return invalid();
	const statements = batch["statements"]
		.slice(0, baseCount)
		.map((input: unknown, index: number): Statement => {
			if (!input || typeof input !== "object" || Array.isArray(input))
				return invalid();
			const statement = input as Record<string, unknown>;
			const sql = statement["sql"],
				params = statement["params"];
			if (
				Object.keys(statement).some(
					(key) =>
						!["sql", "params", "expectAffectedRows"].includes(key),
				) ||
				typeof sql !== "string" ||
				Buffer.byteLength(sql) > 65_536 ||
				/;|--|\/\*|#/.test(sql) ||
				!(
					generation
						? index === 0
							? /^\s*UPDATE\s+`?campanhas`?\s/i
							: /^\s*INSERT\s+INTO\s+`?campanhas_clientes`?\s*\(/i
						: finish
							? index === 0
								? /^\s*UPDATE\s+`?campanhas_clientes`?\s/i
								: index === 1
									? /^\s*INSERT\s+INTO\s+`?historico_cli`?\s*\(/i
									: index === 2
										? /^\s*INSERT\s+INTO\s+`?telephony_schedule_finishes`?\s*\(/i
										: index === 3
											? /^INSERT INTO telephony_satisfaction_submissions \(/
											: /^INSERT INTO pesquisa_satisfacao_avaliacao \(/
							: index === 0
								? /^\s*UPDATE\s+`?campanhas_clientes`?\s/i
								: /^\s*INSERT\s+INTO\s+`?telephony_schedule_edits`?\s*\(/i
				).test(sql) ||
				((generation && index === 1) || (survey && index === 4)
					? !Number.isInteger(statement["expectAffectedRows"]) ||
						Number(statement["expectAffectedRows"]) < 0 ||
						Number(statement["expectAffectedRows"]) > 2000
					: statement["expectAffectedRows"] !== 1) ||
				!Array.isArray(params) ||
				params.length >
					(generation ? 500 : survey && index === 4 ? 300 : 200) ||
				params.some(
					(param) =>
						param !== null &&
						typeof param !== "string" &&
						typeof param !== "boolean" &&
						!(typeof param === "number" && Number.isFinite(param)),
				)
			)
				return invalid();
			if (
				/\bcampanhas_clientes_validade\b/i.test(sql) &&
				!(batch["tables"] as string[]).includes(
					"campanhas_clientes_validade",
				)
			)
				return invalid();
			if (
				survey &&
				index === 3 &&
				(sql !==
					"INSERT INTO telephony_satisfaction_submissions (operation_id,schedule_id,actor_id,history_id,survey_json,created_at) VALUES (?,?,?,?,?,UTC_TIMESTAMP())" ||
					params.length !== 5 ||
					params[1] !== batch["scheduleId"] ||
					params[3] !== null ||
					typeof params[0] !== "string" ||
					!Number.isInteger(params[2]) ||
					Number(params[2]) < 1 ||
					typeof params[4] !== "string")
			)
				return invalid();
			if (
				survey &&
				index === 4 &&
				(statement["expectAffectedRows"] !==
					(batch["surveyQuestions"] as unknown[]).length ||
					params.length !==
						(batch["surveyQuestions"] as unknown[]).length * 3 ||
					(batch["surveyQuestions"] as { id: number }[]).some(
						(q, i) =>
							params[i * 3] !== batch["scheduleId"] ||
							params[i * 3 + 1] !== q.id ||
							!["", "1", "2", "3", "4", "5"].includes(
								String(params[i * 3 + 2]),
							),
					))
			)
				return invalid();
			return {
				sql,
				params,
				expectAffectedRows: Number(statement["expectAffectedRows"]),
			};
		});
	if (reservation) {
		const [update, history, receipt] = statements;
		if (update?.sql !== reservedLegacyFinishUpdate || update.params.length !== 32 || update.params[2] !== "SIM" ||
			update.params[3] !== reservation.actorId || update.params[8] !== batch["scheduleId"] ||
			history?.sql !== legacyFinishHistorySql || history.params.length !== 9 ||
			history.params[4] !== update.params[0] || typeof history.params[6] !== "string" ||
			history.params[8] !== batch["scheduleId"] ||
			receipt?.sql !== legacyFinishReceiptSql || receipt.params.length !== 4 ||
			typeof receipt.params[0] !== "string" || typeof receipt.params[1] !== "string" ||
			!/^[a-f0-9]{64}$/.test(receipt.params[1]) ||
			receipt.params[2] !== batch["scheduleId"] || receipt.params[3] !== reservation.actorId ||
			update.params[25] !== history.params[4] || update.params[30] !== reservation.actorId || update.params[31] !== receipt.params[0])
			return invalid();
		runtimeUuid(receipt.params[0]);
	}
	if(survey)validateSatisfactionEffects(statements,batch["surveyQuestions"] as {id:number;description:string}[],Number(batch["scheduleId"]));
	statements.push(...extensions);
	return {
		operation: generation
			? "crm.campaign.generate"
			: finish
				? "telephony.schedule.finish"
				: "telephony.schedule.edit",
		...(generation ? { campaignId: Number(batch["campaignId"]), generationActorId: Number(batch["generationActorId"]) } : {}),
		...(repurchase ? { repurchase } : {}),
		...(finish ? { scheduleId: Number(batch["scheduleId"]) } : {}),
		...(blockApprovalRequired !== undefined ? { blockApprovalRequired } : {}),
		...(recordingCall ? { recordingCall } : {}),
		...(reservation ? { reservation } : {}),
		...(survey
			? {
					surveyQuestions: batch["surveyQuestions"] as {
						id: number;
						description: string;
					}[],
				}
			: {}),
		tables: [...new Set(batch["tables"] as string[])],
		statements,
	};
}

function explicitBatchSchedule(batch: Batch): string | undefined {
	if (batch.reservation) return batch.reservation.nextAt;
	const update = batch.statements[0];
	if (!update) return;
	let value: unknown;
	if (batch.operation === "crm.campaign.generate") {
		// The generation INSERT SELECT binds campaign, date and operator in that order.
		value = batch.statements[1]?.params[1];
	} else if (batch.operation === "telephony.schedule.edit" || batch.operation === "telephony.schedule.finish") {
		if (batch.operation === "telephony.schedule.finish") {
			// Legacy finish binds the chosen result action in the existing CAS predicate.
			const action = /\br\.COD_ACAO\s*<=>\s*\?/i.exec(update.sql);
			if (!action) return;
			const actionIndex = update.sql.slice(0, action.index).split("?").length - 1;
			if (Number(update.params[actionIndex]) !== 2) return;
		}
		const assignments = update.sql.split(/\bWHERE\b/i, 1)[0] ?? "";
		const date = /\bDT_AGENDAMENTO\s*=\s*\?/i.exec(assignments);
		if (!date && batch.operation === "telephony.schedule.edit") return;
		if (date) {
			const dateIndex = assignments.slice(0, date.index).split("?").length - 1;
			value = update.params[dateIndex];
		}
	} else return;
	if (typeof value !== "string") throw new TenantDatabaseError("TENANT_TRANSACTION_INVALID_REQUEST");
	return value;
}

/** Signed server-to-server repository commands. Never accepts a user session as authorization. */
export function createTenantTransactionsRouter(
	database: () => Pick<TenantDatabase, "transaction"> = getTenantDatabase,
	secret: () => string | undefined = () =>
		process.env["TENANT_TRANSACTION_SECRET"],
	now: () => number = Date.now,
) {
	const router = Router();
	const nonces = new Map<string, number>();
	router.post("/api/instances/:instance/transactions", async (req, res) => {
		const reject = (
			status: number,
			code: string,
			outcome = "NOT_COMMITTED",
		) => res.status(status).json({ code, outcome });
		const key = secret();
		if (!key || Buffer.byteLength(key) < 32)
			return reject(503, "TENANT_TRANSACTION_NOT_CONFIGURED");
		const timestamp = req.get("x-tenant-timestamp") ?? "";
		const nonce = req.get("x-tenant-nonce") ?? "";
		const signature = req.get("x-tenant-signature") ?? "";
		const current = now();
		if (
			!/^\d{13}$/.test(timestamp) ||
			Math.abs(current - Number(timestamp)) > windowMs ||
			!/^[a-f0-9-]{36}$/i.test(nonce) ||
			!/^[a-f0-9]{64}$/i.test(signature) ||
			!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,190}$/.test(
				req.params["instance"] ?? "",
			)
		)
			return reject(401, "TENANT_TRANSACTION_UNAUTHORIZED");
		const body = JSON.stringify(req.body);
		if (
			!body ||
			Buffer.byteLength(body) >
				(req.body?.operation === emailTemplateOperation ? 8_388_608 :
				req.body?.operation === "crm.customer.write" ||
				req.body?.surveyQuestions
					? 1_048_576
					: req.body?.operation === deactivationOperation ? 262_144 : 131_072)
		)
			return reject(413, "TENANT_TRANSACTION_TOO_LARGE");
		const expected = createHmac("sha256", key)
			.update(`${timestamp}\n${nonce}\n${req.path}\n${body}`)
			.digest();
		if (!timingSafeEqual(expected, Buffer.from(signature, "hex")))
			return reject(401, "TENANT_TRANSACTION_UNAUTHORIZED");
		for (const [used, until] of nonces)
			if (until < current) nonces.delete(used);
		if (nonces.has(nonce))
			return reject(409, "TENANT_TRANSACTION_REPLAY", "UNKNOWN");
		if (nonces.size >= 10_000)
			return reject(429, "TENANT_TRANSACTION_BUSY");
		nonces.set(nonce, Number(timestamp) + windowMs);
		try {
			if (req.body?.operation === repurchaseOperation) {
				const tenant = req.params["instance"]!;
				const writing = !["list", "summary", "settings"].includes(req.body.action);
				const tables = withWindowTables(tenant, scheduleHolidayTables(tenant, repurchaseTables, writing ? "check" : undefined), writing);
				const data = await database().transaction(tenant, repurchaseOperation, tables, tx => runRepurchase(tx, req.body));
				return res.set("Cache-Control", "no-store").json({ data });
			}
			if (req.body?.operation === operationalLogOperation) {
				const tenant = req.params["instance"]!;
				if (sharedInfotecConfigured(tenant)) return reject(403, "TENANT_OPERATIONAL_LOG_FORBIDDEN");
				return res.json({ data: await dispatchOperationalLogRetention(database, tenant, req.body, current) });
			}
			if (req.body?.operation === erpPurchasesOperation) {
				const command = parseErpPurchases(req.body);
				const data = await database().transaction(
					req.params["instance"]!, erpPurchasesOperation, erpPurchasesTables,
					(tx) => importErpPurchases(tx, command),
				);
				return res.json({ data });
			}
			if (req.body?.operation === batchWindowOperation) {
				const command = parseBatchWindowCommand(req.body);
				const instance = req.params["instance"]!;
				if (!scheduleWindowEnabled(instance)) return res.json({ data: disabledBatchWindow });
				const data = await database().transaction(instance, batchWindowOperation, windowTables,
					tx => previewBatchWindow(tx, command));
				return res.json({ data });
			}
			if (req.body?.operation === scheduleWindowOperation || req.body?.operation === whatsappScheduleOperation) {
				const command = parseWindowCommand(req.body);
				const instance = req.params["instance"]!;
				if (!scheduleWindowEnabled(instance))
					return "actorId" in command ? res.json({ data: disabledWindow })
						: reject(403, "TENANT_SCHEDULE_WINDOW_DISABLED");
				const data = "actorId" in command
					? await database().transaction(instance, scheduleWindowOperation, windowTables, tx => previewScheduleWindow(tx, command))
					: await database().transaction(instance, whatsappScheduleOperation, windowTables, tx => writeWhatsappSchedule(tx, command));
				return res.json({ data });
			}
			if (req.body?.operation === scheduleCreateOperation) {
				const command = parseScheduleCreate(req.body);
				const instance = req.params["instance"]!;
				const data = await database().transaction(
					instance, scheduleCreateOperation, withWindowTables(instance,
						scheduleHolidayTables(instance, scheduleCreateTables, command.scheduledAt), true),
					tx => createSchedule(tx, command),
				);
				return res.status(201).json({ data });
			}
			if (req.body?.operation === coverageOperation) {
				const instance = req.params["instance"]!;
				if (!coverageEnabled(instance)) return reject(403, "TENANT_SCHEDULE_TRANSFER_DISABLED");
				const command = parseCoverage(req.body);
				const tables = command.action === "preview" || command.action === "confirm"
					? [...coverageDomainTables, "horarios", "parametros", "feriados"] : coverageDomainTables;
				const catalogs = command.action === "customers" ? pickerCatalogs(command.filters) : [];
				const data = await database().transaction(instance, coverageOperation, [...tables, ...catalogs],
					tx => runCoverage(tx, command, key));
				if ("unconfirmed" in data) return reject(404, "TENANT_SCHEDULE_TRANSFER_NOT_FOUND");
				return res.json({ data });
			}
			if (req.body?.operation === scheduleBatchOperation) {
				const instance = req.params["instance"]!;
				const command = parseScheduleBatchCommand(req.body);
				const temporary = command.action === "review" || ("scheduleIds" in command && !("reschedule" in command));
				const target = temporaryScheduleDestination(instance);
				const databaseName = reviewedHomologCrmDatabase(instance);
				const expected = temporary || (target && process.env["CRM_LOCAL_QUEUE_TENANTS"] !== undefined)
					? target : databaseName ? { host: "127.0.0.1", port: 3306, database: databaseName } : undefined;
				const enabled = temporary ? Boolean(target) && (!("temporary" in command) || temporaryScheduleEnabled(instance)) :
					scheduleBatchEnabled(instance) || (command.action === "options" && command.includeTemporary === true && Boolean(target));
				const receiptOnly = command.action === "receipt" && process.env["ADMIN_ENVIRONMENT"] === "homolog";
				if (!expected || (!enabled && !receiptOnly)) {
					if (command.action === "options") return res.json({ data: { enabled: false, publicAvailable: false } });
					return reject(403, "TENANT_SCHEDULE_BATCH_DISABLED");
				}
				const data = await database().transaction(
					instance, scheduleBatchOperation, scheduleBatchTables(command, instance),
					tx => runScheduleBatch(tx, command, key, scheduleBatchEnabled(instance)),
					expected,
				);
				return res.json({ data });
			}
			if (["crm.attendance.manual", "crm.attendance.manual.read"].includes(req.body?.operation)) {
				const instance = req.params["instance"]!;
				const expectedDatabase = reviewedHomologCrmDatabase(instance);
				if (!expectedDatabase) return reject(403, "TENANT_MANUAL_ATTENDANCE_FORBIDDEN");
				const isRead = req.body?.operation === "crm.attendance.manual.read";
				const command = isRead ? null : parseManualAttendance(req.body);
				const result = await database().transaction(instance, isRead ? "crm.attendance.manual.read" : "crm.attendance.manual", manualAttendanceTables, tx => command ? createManualAttendance(tx, command) : readManualAttendance(tx, req.body), { host: "127.0.0.1", port: 3306, database: expectedDatabase });
				return res.json({ data: result });
			}
			if (req.body?.operation === noActionOperation) {
				try {
					const instance = req.params["instance"]!;
					const expectedDatabase = reviewedHomologCrmDatabase(instance);
					if (!expectedDatabase) {
						return reject(403, "TENANT_NO_ACTION_FORBIDDEN");
					}
					const command = parseNoActionCommand(req.body);
					const operation = command.action === "confirm" ? noActionConfirmOperation : noActionOperation;
					const data = await database().transaction(
						instance, operation, noActionTables(command),
						(tx) => runNoAction(tx, command, key),
						{ host: "127.0.0.1", port: 3306, database: expectedDatabase },
					);
					return res.json({ data });
				} catch (error) {
					if (!(error instanceof TenantDatabaseError) || !error.code.startsWith("TENANT_NO_ACTION_")) throw error;
					const status = error.code.endsWith("_INVALID") ? 400 : error.code.endsWith("_FORBIDDEN") ? 403 : 409;
					return reject(status, error.code, error.outcome);
				}
			}
			if (req.body?.operation === repairOperation) {
				const command = parseRepair(req.body);
				return res.json({ data: await database().transaction(
					req.params["instance"]!, repairOperation, repairTables(command.routine),
					tx => runCampaignRepair(tx, command),
				) });
			}
			if (req.body?.operation === "operator.pause.eligibility") {
				return res.json({ data: await operatorPauseEligibility(database(), req.params["instance"]!, parsePauseEligibility(req.body)) });
			}
			if (req.body?.operation === "telephony.runtime") {
				const result = await runRuntime(database(), req.params["instance"]!, parseRuntimeCommand(req.body));
				return res.json({ data: result });
			}
			if (req.body?.operation === "telephony.schedule.finish.v2") {
				try {
					const command = parseFinishV2(req.body);
					const instance = req.params["instance"]!;
					const tables = scheduleHolidayTables(instance, command.reservationId
						? [...finishV2Tables, "fones_campanha_cli"] : finishV2Tables, command.command.scheduleDate);
					const result = await database().transaction(instance, command.operation,
						withWindowTables(instance, tables, !!command.command.scheduleDate),
						async (tx) => {
							try { return await finishTelephonyV2(tx, command, { afterFinish: afterTelephonyFinish }); }
							catch(error) { if(error instanceof FinishV2Error) throw new TenantDatabaseError(`TENANT_${error.code}`); throw error; }
						}, command.reservationId ? queueDestination(instance) : undefined);
					return res.json({ data: result });
				} catch (error) {
					if (error instanceof FinishV2Error) return res.status(error.status).json({ code: `TENANT_${error.code}`, message: error.message, outcome: "NOT_COMMITTED" });
					if(error instanceof TenantDatabaseError && error.code.startsWith("TENANT_TELEPHONY_FINISH")) return res.status(error.code.endsWith("INVALID")?400:error.code.endsWith("FORBIDDEN")?403:409).json({code:error.code,message:"Releia o atendimento e a configura��o da empresa antes de finalizar.",outcome:error.outcome});
					throw error;
				}
			}
			if (req.body?.operation === "crm.schedule.correct-result") {
                const command = parseResultCorrection(req.body);
                const result = await database().transaction(req.params["instance"]!, command.operation, resultCorrectionTables, tx => correctScheduleResult(tx, command));
                return res.json({ data: result });
            }
			if (req.body?.operation === administrationActionsOperation) {
				const command = parseAdministrationAction(req.body);
				const data = await database().transaction(
					req.params["instance"]!,
					administrationActionsOperation,
					administrationActionTables(command),
					(tx) => runAdministrationAction(tx, command),
				);
				return res.json({ data });
			}
			if (req.body?.operation === "crm.administration.transfer") {
				const command = parseTransfer(req.body);
				const result = await database().transaction(
					req.params["instance"]!,
					command.operation,
					transferTables,
					(tx) => transferCustomers(tx, command),
				);
				return res.json({ data: result });
			}
			if (req.body?.operation === deactivationOperation) {
				const instance = req.params["instance"]!;
				const command = parseDeactivation(req.body);
				const data = await database().transaction(instance, deactivationOperation,
					deactivationTables, tx => runDeactivation(tx, command), queueDestination(instance));
				return res.json({ data });
			}
			if (req.body?.operation === operatorFiltersOperation) {
				const command = parseOperatorFiltersCommand(req.body);
				const data = await database().transaction(req.params["instance"]!, operatorFiltersOperation,
					operatorFiltersTables, tx => runOperatorFilters(tx, command));
				return res.set("Cache-Control", "no-store").json({ data });
			}
			if (req.body?.operation === operatorEmailProfileOperation) {
				const command = parseOperatorEmailProfileCommand(req.body);
				const data = await database().transaction(req.params["instance"]!, operatorEmailProfileOperation,
					operatorEmailProfileTables(command), tx => writeOperatorEmailProfile(tx, command));
				return res.set("Cache-Control", "no-store").json({ data });
			}
			if (req.body?.operation === emailTemplateOperation) {
				const command = parseEmailTemplateCommand(req.body);
				const data = await database().transaction(req.params["instance"]!, emailTemplateOperation,
					emailTemplateTables(command), tx => writeEmailTemplate(tx, command));
				return res.set("Cache-Control", "no-store").json({ data });
			}
			const batch = parseBatch(req.body);
			const instance = req.params["instance"]!;
			const guardWindow = scheduleWindowEnabled(instance);
			const scheduledAt = scheduleHolidayEnabled(instance) || (guardWindow && batch.operation === "telephony.schedule.finish")
				? explicitBatchSchedule(batch) : undefined;
			const verifyBatch = guardWindow && batch.operation === "crm.campaign.generate";
			const verifyWindow = guardWindow && (batch.operation === "telephony.schedule.edit" ||
				(batch.operation === "telephony.schedule.finish" && !!scheduledAt));
			const tables = scheduleHolidayTables(instance, batch.reservation
				? [...new Set([...batch.tables, "clientes", "parametros", "fones_campanha_cli"])] : batch.tables, scheduledAt);
			const result = await database().transaction(
				instance,
				batch.operation,
				withWindowTables(instance, tables, verifyWindow || verifyBatch),
				async (tx) => {
					let claim: QueueReservation | null = null;
					let reservedSchedule: Record<string, any> | null = null;
					let reservedClock: { started: string; finished: string } | undefined;
					let reservedRuntime = false;
					if (batch.reservation) await lockQueueActor(tx, batch.reservation.actorId);
					if(batch.operation === "telephony.schedule.finish") {
						const policyTable=await tx.execute<{ENGINE:string}[]>("SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME='telephony_finish_policy'");
						if(policyTable.length) {
							if(policyTable[0]?.ENGINE!=="InnoDB")throw new TenantDatabaseError("TENANT_TRANSACTION_REQUIRES_INNODB");
							const policy=await tx.execute<{enabled:number}[]>("SELECT enabled FROM telephony_finish_policy WHERE id=1 FOR UPDATE");
							if(Number(policy[0]?.enabled)===1)throw new TenantDatabaseError("TENANT_TELEPHONY_FINISH_V2_REQUIRED");
						}
					}
					// Unknown triggers can write outside the declared tables/engines. Validate under metadata locks.
					const mutated =
						batch.operation === "crm.satisfaction.question.write"
							? ["pesquisa_satisfacao"]
							: batch.operation === "crm.customer.write"
								? [
										"clientes",
										...(batch.tables.includes(
											"motivo_desativacao_cliente",
										)
											? ["motivo_desativacao_cliente"]
											: []),
									]
								: batch.operation === "crm.campaign.generate"
									? ["campanhas", "campanhas_clientes"]
									: batch.operation ===
										  "telephony.schedule.finish"
										? [
												"campanhas_clientes",
												"historico_cli",
												"telephony_schedule_finishes",
												...(batch.surveyQuestions
													? [
															"telephony_satisfaction_submissions",
															"pesquisa_satisfacao_avaliacao",
														]
													: []),
											]
										: [
												"campanhas_clientes",
												"telephony_schedule_edits",
											];
					if (
						batch.operation === "crm.customer.write" &&
						batch.syncPhones
					)
						mutated.push("fones_campanha_cli");
					if (batch.importReceipt)
						mutated.push("crm_import_receipts");
					const customerAudit = batch.customerAudit && await prepareCustomerAudit(tx, batch.customerAudit);
					if (customerAudit) mutated.push(...customerAuditTables);
					if (batch.operation === "crm.proposal.change")
						mutated.splice(
							0,
							mutated.length,
							"propostas",
							"crm_proposal_events",
						);
					else if (batch.tables.includes("propostas"))
						mutated.push("propostas", "crm_proposal_events");
					const triggers = await tx.execute<unknown[]>(
						`SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND EVENT_OBJECT_TABLE IN (${mutated.map(() => "?").join(", ")}) LIMIT 1`,
						mutated,
					);
					if (triggers.length)
						throw new TenantDatabaseError(
							"TENANT_TRANSACTION_UNREVIEWED_TRIGGERS",
						);
					// Serialize batches before evaluating progress subqueries. A repeated
					// request must see the previous batch's committed audience and links.
					if (batch.operation === "crm.campaign.generate") {
						if (verifyBatch) await lockScheduleOperator(tx, batch.statements[1]!.params[2]);
						const locked = await tx.execute<unknown[]>(
							"SELECT CODIGO FROM campanhas WHERE CODIGO=? FOR UPDATE",
							[batch.campaignId!],
						);
						if (locked.length !== 1)
							throw new TenantDatabaseError(
								"TENANT_TRANSACTION_AFFECTED_ROWS",
							);
					}
					if (batch.reservation) {
						const { actorId, id } = batch.reservation;
						const [operationId, hash, scheduleId] = batch.statements[2]!.params;
						const [saved] = await tx.execute<{ actor_id: number; schedule_id: number; request_hash: string }[]>(
							"SELECT actor_id,schedule_id,request_hash FROM telephony_schedule_finishes WHERE operation_id=? FOR UPDATE",
							[operationId],
						);
						if (saved) {
							if (Number(saved.actor_id) !== actorId || Number(saved.schedule_id) !== scheduleId || saved.request_hash !== hash)
								throw new TenantDatabaseError("TENANT_TELEPHONY_OPERATION_REUSED");
							return batch.statements.map(statement => ({ affectedRows: statement.expectAffectedRows }));
						}
						await requireQueueStorage(tx, { write: true });
						reservedRuntime = await reservationRuntimeEnabled(tx);
						if (reservedRuntime) {
							const state = await lockTelephonyOperator(tx, actorId);
							if (state["active_call_id"]) throw new TenantDatabaseError("TENANT_TELEPHONY_CALL_ACTIVE");
						}
						claim = await lockQueueReservation(tx, actorId, batch.scheduleId!, id);
						if (!claim || (batch.recordingCall && batch.recordingCall.id !== claim.call_id))
							throw new TenantDatabaseError("TENANT_TELEPHONY_RESERVATION_CHANGED");
						ensureQueueCallFinished(claim);
						reservedSchedule = await lockReservedSchedule(tx, claim);
						if (batch.statements[1]!.params[7] !== Number(reservedSchedule["CLIENTE"]))
							throw new TenantDatabaseError("TENANT_TRANSACTION_INVALID_REQUEST");
						reservedClock = await reservedFinishClock(tx, claim);
					}
					// Runtime events also lock the call before updating the schedule.
					const recordingCall = batch.recordingCall && !claim?.legacy_state &&
						await lockLegacyRecordingCall(tx, batch.recordingCall, batch.scheduleId!)
						? batch.recordingCall : undefined;
					if (batch.operation === "telephony.schedule.finish") {
						const locked = await tx.execute<unknown[]>(
							"SELECT CODIGO FROM campanhas_clientes WHERE CODIGO=? FOR UPDATE",
							[batch.scheduleId!],
						);
						if (locked.length !== 1)
							throw new TenantDatabaseError(
								"TENANT_TRANSACTION_AFFECTED_ROWS",
							);
					}
					if (scheduledAt) await requireHolidaySchedulingAllowed(tx, scheduledAt);
					if (
						batch.operation === "crm.satisfaction.question.write" ||
						batch.surveyQuestions
					) {
						// Lock the full catalog range, including gaps: empty catalogs and new questions serialize too.
						const questions = await tx.execute<
							{ PESQSAT_CODIGO: number; PESQ_DESCRICAO: string }[]
						>(
							"SELECT PESQSAT_CODIGO,PESQ_DESCRICAO FROM pesquisa_satisfacao ORDER BY PESQSAT_CODIGO LIMIT 101 FOR UPDATE",
						);
						if (
							questions.length > 100 ||
							(batch.surveyQuestions &&
								JSON.stringify(
									questions.map((q) => ({
										id: Number(q.PESQSAT_CODIGO),
										description: q.PESQ_DESCRICAO,
									})),
								) !== JSON.stringify(batch.surveyQuestions))
						)
							throw new TenantDatabaseError(
								"TENANT_TRANSACTION_AFFECTED_ROWS",
							);
						if (
							batch.operation ===
								"crm.satisfaction.question.write" &&
							batch.questionId === 0 &&
							questions.length >= 100
						)
							throw new TenantDatabaseError(
								"TENANT_TRANSACTION_AFFECTED_ROWS",
							);
						if (batch.surveyQuestions) {
							const existing = await tx.execute<unknown[]>(
								"SELECT PESQSAT_CODIGO FROM pesquisa_satisfacao_avaliacao WHERE CAMPCLI_CODIGO=? LIMIT 1 FOR UPDATE",
								[batch.scheduleId!],
							);
							if (existing.length)
								throw new TenantDatabaseError(
									"TENANT_TRANSACTION_AFFECTED_ROWS",
								);
						}
						if (
							batch.operation ===
								"crm.satisfaction.question.write" &&
							batch.questionId
						) {
							const used = await tx.execute<unknown[]>(
								"SELECT CAMPCLI_CODIGO FROM pesquisa_satisfacao_avaliacao WHERE PESQSAT_CODIGO=? LIMIT 1 FOR UPDATE",
								[batch.questionId],
							);
							if (used.length)
								throw new TenantDatabaseError(
									"TENANT_TRANSACTION_AFFECTED_ROWS",
								);
						}
					}
					// Lock proposals and purchase links in a stable order before CAS. InnoDB
					// next-key locks prevent a concurrent purchase link from bypassing the guard.
					if (batch.tables.includes("propostas")) {
						if (batch.statements.some((s) => s.sql === deleteSql)) {
							const refs = await tx.execute<
								{
									local_schema: number;
									TABLE_NAME: string;
									COLUMN_NAME: string;
									REFERENCED_COLUMN_NAME: string;
								}[]
							>(
								"SELECT TABLE_SCHEMA=DATABASE() AS local_schema,TABLE_NAME,COLUMN_NAME,REFERENCED_COLUMN_NAME FROM information_schema.KEY_COLUMN_USAGE WHERE REFERENCED_TABLE_SCHEMA=DATABASE() AND REFERENCED_TABLE_NAME='propostas'",
								[],
							);
							if (
								refs.some(
									(r) =>
										Number(r.local_schema) !== 1 ||
										r.TABLE_NAME !== "propostas_compras" ||
										r.COLUMN_NAME !== "PROPOSTA" ||
										r.REFERENCED_COLUMN_NAME !== "CODIGO",
								)
							)
								throw new TenantDatabaseError(
									"TENANT_PROPOSAL_UNREVIEWED_REFERENCES",
								);
						}
						if (batch.operation === "crm.proposal.change") {
							const event = batch.statements[1]!;
							// Telephony finish also locks the schedule before proposals. Take
							// the schedule before the receipt gap lock for scoped operations.
							const scopeMatches = !batch.proposalScope || await lockProposalScope(
								tx, batch.scheduleId!, Number(event.params[4]), batch.proposalScope,
							);
							const used = await tx.execute<unknown[]>(
								"SELECT operation_id FROM crm_proposal_events WHERE operation_id=? FOR UPDATE",
								[event.params[0]],
							);
							if (used.length)
								throw new TenantDatabaseError(
									"TENANT_TRANSACTION_AFFECTED_ROWS",
								);
							if (!scopeMatches)
								throw new TenantDatabaseError("TENANT_PROPOSAL_SCOPE_CHANGED");
						}
						const ids = batch.statements
							.filter((s) => s.sql === eventSql)
							.map((s) => Number(s.params[2]))
							.sort((a, b) => a - b);
						for (const id of ids) {
							if (
								!Number.isInteger(id) ||
								id < 1 ||
								id > 2147483647
							)
								throw new TenantDatabaseError(
									"TENANT_TRANSACTION_INVALID_REQUEST",
								);
							await tx.execute(
								"SELECT CODIGO FROM propostas WHERE CODIGO=? FOR UPDATE",
								[id],
							);
							await tx.execute(
								"SELECT PROPOSTA FROM propostas_compras WHERE PROPOSTA=? FOR UPDATE",
								[id],
							);
						}
					}
					const results: unknown[] = [];
					let customerBeforeWrite: Awaited<ReturnType<typeof readCustomerAuditValues>> | undefined;
					if (batch.operation === "crm.customer.write") {
						// All web customer writers serialize before policy/duplicate predicates.
						const policy = await tx.execute<unknown[]>(
							"SELECT CODIGO FROM parametros ORDER BY CODIGO LIMIT 2 FOR UPDATE",
						);
						if (policy.length !== 1)
							throw new TenantDatabaseError(
								"TENANT_CUSTOMER_POLICY_UNAVAILABLE",
							);
						if (batch.importReceipt) {
							const existingId = await findImportReceipt(
								tx,
								batch.importReceipt,
							);
							if (existingId !== null)
								return batch.statements.map((statement, index) => ({
									affectedRows: statement.expectAffectedRows,
									...(index === 0 ? { insertId: existingId } : {}),
								}));
						}
						if (batch.customerId) {
							if (customerAudit) {
								customerBeforeWrite = await readCustomerAuditValues(tx, customerAudit.fields, batch.customerId);
							} else {
								const rows = await tx.execute<unknown[]>(
									"SELECT CODIGO FROM clientes WHERE CODIGO=? FOR UPDATE",
									[batch.customerId],
								);
								if (rows.length !== 1)
									throw new TenantDatabaseError("TENANT_TRANSACTION_AFFECTED_ROWS");
							}
						}
					}
					let historyId: number | undefined;
					const repurchaseRequestId = !batch.reservation && await prepareLegacyRepurchase(tx, batch, verifyWindow);
					const pendingEdit = repurchaseRequestId && batch.operation === "telephony.schedule.edit";
					for (const [
						statementIndex,
						statement,
					] of batch.statements.entries()) {
						const parameters = [...statement.params];
						if (batch.surveyQuestions && statementIndex === 3) {
							if (!historyId)
								throw new TenantDatabaseError(
									"TENANT_TRANSACTION_AFFECTED_ROWS",
								);
							parameters[3] = historyId;
						}
						if (reservedClock && reservedSchedule && statementIndex === 0) {
							parameters[1] = reservedClock.finished.slice(0, 10);
							parameters[4] = reservedClock.started;
							parameters[5] = reservedClock.finished;
							parameters[6] = queueAttemptPhone(reservedSchedule);
							parameters[7] = reservedSchedule["AGENDA"] ?? null;
						}
						const result = pendingEdit && statementIndex === 0
							? { affectedRows: 1 } // Original row matched the locked read. Only the request and receipt are written.
							: claim && reservedClock && reservedSchedule && statementIndex === 1
							? { affectedRows: 1, insertId: await closeQueueHistory(tx, claim, Number(reservedSchedule["CLIENTE"]),
								reservedClock.started, reservedClock.finished, Number(parameters[4]), queueAttemptPhone(reservedSchedule),
								String(parameters[6])) }
							: await tx.execute<{ affectedRows?: number; insertId?: number }>(statement.sql, parameters);
						if (
							result?.affectedRows !==
							statement.expectAffectedRows
						)
							throw new TenantDatabaseError(
								"TENANT_TRANSACTION_AFFECTED_ROWS",
							);
						if ((claim || batch.surveyQuestions || recordingCall) && statementIndex === 1) {
							if (
								!Number.isSafeInteger(result.insertId) ||
								Number(result.insertId) < 1 ||
								Number(result.insertId) > 2147483647
							)
								throw new TenantDatabaseError(
									"TENANT_TRANSACTION_AFFECTED_ROWS",
								);
							historyId = result.insertId;
						}
						if (statementIndex === 1 && verifyBatch) {
							await requireGeneratedBatchWindow(tx, batch.campaignId!, parameters, result.insertId, result.affectedRows);
						}
						if (statementIndex === 1 && batch.operation === "crm.campaign.generate") {
							await guardGeneratedRepurchase(tx, batch.generationActorId!, batch.campaignId!, parameters,
								result.insertId, result.affectedRows, batch.repurchase);
						}
						if (statementIndex === 0 && verifyWindow && !batch.reservation && !repurchaseRequestId) {
							// The edit receipt carries the schedule id even for an operator-only update.
							const scheduleId = batch.scheduleId ?? Number(batch.statements[1]?.params[2]);
							await requirePersistedScheduleWindow(tx, scheduleId);
						}
						// Transport only acknowledgements, never driver metadata or SQL.
						results.push({
							affectedRows: result.affectedRows,
							...(statementIndex === 0 && repurchaseRequestId ? { repurchaseRequestId } : {}),
							...(batch.operation === "crm.customer.write" &&
							Number.isSafeInteger(result.insertId) &&
							Number(result.insertId) > 0
								? { insertId: result.insertId }
								: {}),
						});
					}
					if (batch.operation === "telephony.schedule.finish") {
						await applyFinalizationBlockRequest(tx, batch.scheduleId!, batch.blockApprovalRequired);
						await recordTemporaryScheduleChange(tx, [batch.scheduleId!], "closed");
						await completeCoverage(tx, [batch.scheduleId!]);
					}
					if (!pendingEdit && batch.operation === "telephony.schedule.edit" && (temporaryScheduleDestination(tx.tenant) || coverageEnabled(tx.tenant))) {
						const update = batch.statements[0]!;
						const whereId = /\bWHERE\s+cc\.CODIGO\s*=\s*\?/i.exec(update.sql);
						if (whereId) {
							const scheduleId = Number(update.params[update.sql.slice(0, whereId.index).split("?").length - 1]);
							await recordTemporaryScheduleChange(tx, [scheduleId], "changed");
							await reconcileCoverage(tx, [scheduleId]);
						}
					}
					if (claim && reservedClock && reservedSchedule && batch.reservation && historyId) {
						const successor = await createReservedLegacySuccessor(
							tx, batch.reservation, reservedSchedule, Number(batch.statements[1]!.params[4]), reservedClock.finished,
							String(batch.statements[2]!.params[0]), batch.repurchase,
						);
						const successorScheduleId = typeof successor === "number" ? successor : null;
						if (successor && typeof successor === "object") Object.assign(results[0] as object, successor);
						if (reservedRuntime) {
							await afterTelephonyFinish(tx, {
								actorId: batch.reservation.actorId, scheduleId: batch.scheduleId!,
								...(claim.call_id && !claim.legacy_state ? { callId: claim.call_id } : {}),
								successorScheduleId, finishedAt: reservedClock.finished, historyId,
							});
						}
						await deleteQueueReservation(tx, claim);
					}
					if (recordingCall && historyId) await linkLegacyRecordingHistory(tx, recordingCall, batch.scheduleId!, historyId);
					if (
						batch.operation === "crm.customer.write" &&
						batch.syncPhones
					) {
						const customerId =
							batch.customerId ||
							(results[0] as { insertId?: number }).insertId;
						await synchronizeCustomerPhones(tx, Number(customerId));
					}
					if (batch.operation === "crm.customer.write" &&
						(!batch.customerId || /`(?:CIDADE|ESTADO)`/.test(batch.statements[0]?.sql ?? ""))) {
						const customerId = batch.customerId || (results[0] as { insertId?: number }).insertId;
						await synchronizeCustomerMunicipality(tx, Number(customerId));
					}
					if (batch.importReceipt) {
						const customerId = Number(
							(results[0] as { insertId?: number } | undefined)
								?.insertId,
						);
						await writeImportReceipt(
							tx,
							batch.importReceipt,
							customerId,
						);
					}
					if (customerAudit) {
						const customerId = batch.customerId || (results[0] as { insertId?: number }).insertId;
						await writeCustomerAudit(tx, customerAudit, Number(customerId), customerBeforeWrite);
					}
					return results;
				},
				batch.reservation ? queueDestination(instance) : undefined,
			);
			return res.json({ data: result });
		} catch (error) {
			const safe =
				error instanceof TenantDatabaseError
					? error
					: new TenantDatabaseError(
							"TENANT_TRANSACTION_FAILED",
							"UNKNOWN",
						);
			if (safe.code.startsWith("TENANT_REPURCHASE_")) {
				return reject(safe.code.endsWith("_FORBIDDEN") ? 403 : safe.code.endsWith("_INVALID") ? 400 :
					safe.code.endsWith("_UNAVAILABLE") ? 503 : 409, safe.code, safe.outcome);
			}
			if (safe.code.startsWith("TENANT_TELEPHONY_") && (
				req.body?.operation === "telephony.runtime" || req.body?.reservationId
			)) {
				const status = safe.code.endsWith("_INVALID_REQUEST") ? 400
					: safe.code.endsWith("_FORBIDDEN") ? 403
					: /_(QUEUE_UNAVAILABLE|QUEUE_ORDER_MISSING|QUEUE_ORDER_INVALID|UNREVIEWED_TRIGGERS)$/.test(safe.code) ? 503 : 409;
				return reject(status, safe.code, safe.outcome);
			}
			if (safe.code.startsWith("TENANT_USER_DEACTIVATION_")) {
				const status = safe.code.endsWith("_FORBIDDEN") ? 403 : safe.code.endsWith("_NOT_FOUND") ? 404 :
					safe.code.endsWith("_INVALID") ? 400 : safe.code.endsWith("_UNAVAILABLE") ? 503 : 409;
				return reject(status, safe.code, safe.outcome);
			}
			if (/^TENANT_(OPERATOR_(FILTERS|EMAIL_PROFILE)|EMAIL_TEMPLATE)_/.test(safe.code)) {
				const status = safe.code.endsWith("_FORBIDDEN") ? 403 : safe.code.endsWith("_NOT_FOUND") ? 404 :
					safe.code.endsWith("_INVALID") ? 400 : safe.code.endsWith("_UNAVAILABLE") ? 503 : 409;
				return reject(status, safe.code, safe.outcome);
			}
			if (safe.code.startsWith("TENANT_OPERATIONAL_LOG_")) {
				return reject(operationalLogErrorStatus(safe.code), safe.code, safe.outcome);
			}
			if (safe.code.startsWith("TENANT_SCHEDULE_WINDOW_")) {
				const status = /_(FORBIDDEN|DISABLED)$/.test(safe.code) ? 403 : safe.code.endsWith("_UNAVAILABLE") ? 503 : 409;
				return reject(status, safe.code, safe.outcome);
			}
			if (safe.code.startsWith("TENANT_SCHEDULE_CREATE_")) {
				const status = safe.code.endsWith("_INVALID") ? 400
					: safe.code.endsWith("_FORBIDDEN") ? 403
					: safe.code.endsWith("_WRITE") ? 503 : 409;
				return reject(status, safe.code, safe.outcome);
			}
			if (safe.code.startsWith("TENANT_SCHEDULE_TRANSFER_")) {
				const status = safe.code.endsWith("_INVALID") ? 400
					: safe.code.endsWith("_FORBIDDEN") || safe.code.endsWith("_DISABLED") ? 403
					: safe.code.endsWith("_NOT_FOUND") ? 404
					: safe.code.endsWith("_UNAVAILABLE") ? 503 : 409;
				return reject(status, safe.code, safe.outcome);
			}
			if (safe.code.startsWith("TENANT_SCHEDULE_BATCH_")) {
				const status = safe.code.endsWith("_INVALID") ? 400
					: safe.code.endsWith("_FORBIDDEN") ? 403
					: safe.code.endsWith("_UNAVAILABLE") ? 503 : 409;
				return reject(status, safe.code, safe.outcome);
			}
			if (req.body?.operation === administrationActionsOperation && safe.code.startsWith("TENANT_ADMINISTRATION_")) {
				const status = safe.code.endsWith("_FORBIDDEN") ? 403 :
					safe.code.endsWith("_WRITE_FAILED") ? 503 : 409;
				return reject(status, safe.code, safe.outcome);
			}
			return reject(
				safe.code === "TENANT_TRANSACTION_INVALID_REQUEST"
					? 400
					: ["TENANT_IMPORT_FORBIDDEN", "TENANT_CAMPAIGN_REPAIR_FORBIDDEN", "TENANT_MANUAL_ATTENDANCE_FORBIDDEN"].includes(safe.code)
						? 403
						: safe.code === "TENANT_CAMPAIGN_REPAIR_NOT_FOUND"
							? 404
						: [
									"TENANT_TRANSACTION_AFFECTED_ROWS",
									"TENANT_PROPOSAL_SCOPE_CHANGED",
									"TENANT_IMPORT_DUPLICATE",
									"TENANT_CAMPAIGN_REPAIR_CHANGED",
									"TENANT_MANUAL_ATTENDANCE_CONFLICT",
									"TENANT_IMPORT_OPERATION_REUSED",
									"TENANT_TELEPHONY_FINISH_V2_REQUIRED",
								holidayBlockedCode,
									"TENANT_TELEPHONY_BLOCK_MODE_CHANGED",
							  ].includes(safe.code)
							? 409
							: 503,
				safe.code,
				safe.outcome,
			);
		}
	});
	return router;
}
