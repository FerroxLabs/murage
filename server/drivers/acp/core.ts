import { loginFileThere, pinEngineAccount } from "../../engine-account-env.ts";
import { ENGINE_SIGNIN_TABLE } from "../../engine-signin-recipe.ts";
import { discoverAcpModels } from "./custom-model-catalog.ts";
import { addAdvertisedModels, mergeModelCatalog } from "../../model-catalog-refresh.ts";
import { FUIGO_MODEL_STOP } from "../../../shared/plain-engine-error.ts";
import { clearCompaction, markCompacted, pendingCompaction } from "../compaction-marks.ts";
import { plainMentions, notOwnersEngineLine, notOwnersTurn, readsMentions, outsideWords, turnMentions } from "../outsider-turn.ts";
import { atProcessExit } from "../../process-exit.ts";
import { coverage, requestUsage, tokenCount, type CacheUsage } from "../../../shared/prompt-cache-usage.ts";
import { transaction } from "../../database.ts";
import { recordActivity, savedChoiceSentSince, folderTrustKeyDigest, type FolderTrustActivityDestination, type FolderTrustActivityKind, type FolderTrustActivityReason } from "../../folder-trust-activity.ts";
import { automaticFolderChoice, automaticRejectReason, commandsFollowLevel, levelLoadsFolderCommands, ownerUnpickedAsk, explicitFolderConsent, folderTrustOwnerNow, liveFolderTrustAuthority, rejectFolderConfiguration } from "./fuigo-trust-reply.ts";
import { armKeptWipeGuard, askExecWipe, deliverWipeGuardTerminal, keepWipeGuard, wipeGuardTurnEnvironment } from '../murage-exec-wipe.ts';
import type { KeptGuard } from '../../wipe-guard/guard-file.ts';
import { guardEngineRelease } from '../../decision/provider-release.ts';
import { trustCaptureExit, trustCaptureNotice, trustCaptureOn, trustCaptureProcess, trustCaptureSeed } from '../../decision/trust-capture.ts';
import { noLimitsPowerRetry, SEATBELT_LAUNCH_ATTEMPTS, takeNoLimitsPowerFallbackNotice } from "../../host-power.ts";
import { deliverNative, type NativeAskSlot } from '../native-ask.ts';
import { recordPostureAck } from '../posture-tap.ts';
import { RequestTransport } from '../request-transport.ts';
import { PostureBarrier, POSTURE_CONTINUATION } from "../posture-barrier.ts";
import { withRequestDelivery } from "../request-delivery.ts";
import { approvalDecision } from "../../approval-decision.ts";
import { canonicalJson, driverAskRecord, matchesDriverAsk, toolIdentity, toolIdentityWire, type DriverAskRecord, type IdentityCtx } from "../../../shared/tool-identity.ts";
import { type CanonSet } from "../../hook-canon.ts";
import { checkAllHookCanon, ownHookCanon, releaseHookCanon, prepareHookCanon, noteHookRepairFailure, HOOK_CHECK_DENIED } from "../../hook-safety.ts";
import { ToolTripwire, HermesCorrelation, type HermesTraceContext } from "./tool-tripwire.ts";
import { HERMES_VERSION_PIN } from "../../../shared/tool-identity.ts";
import { HelperReadEvidence } from '../helper-read-evidence.ts';
import { complete_flag } from '../../turn-settle.ts';
import { NotModelRequest } from "../../../shared/engine-transport.ts";
import { registerBusyloopPayloadSite, fluxRouteFor, registerBusyloopRequestSite } from "../../../shared/flux-route.ts";
import { acpRefusal, explicitFluxWait, refusalResetAt, fuigoBusyClock, fuigoBusyDeadline, fuigoBusyFailure, fuigoBusyStatus, fuigoNoticeCostsNothing } from "../flux-busyloop-readers.ts";
import { isTerminal, type Decision } from "../../../shared/flux-busyloop.ts";
import { NOT_ON_PLAN_LINE } from "../../../shared/flux-refusal-copy.ts";
import { assertNativeIngressAdmission } from "../engine-input.ts";
import { CliMountRelay, mountedTurn, prepareCliMounts, relayHeld, relayHoldReleased, type RelayHoldWait } from "../cli-mount-relay.ts";
import { chatMcpChildEnv } from "../chat-mcp-client.ts";
import { freshMcpMountAdmission, assertConsumingMountAdmission } from "../mcp-mounts.ts";
import { refuseEngineOwnTurn } from "../../consuming-turn-response.ts";
import { LEDGER_REFUSAL_LINE, refusalLineFor } from "../../ledger-refusal.ts";
import { fenceRefusalDiagnosis } from "../../memory/send-fence.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { recordOutsideInstallChange } from "../../outside-wire.ts";
import { openAcpSession } from "./open-session.ts";
import { acpTurnSteering } from "./steer.ts";
import type { AcpLaunchMcpServer } from "./copilot-mcp-config.ts";
import { offeredModels } from "./config-options.ts";
import { applySessionEffort, EFFORT_HALT, type EffortBound, type EffortMiss, type EffortTouch, type EffortTouchStore } from "./session-effort.ts";
import { Replacement, promptWriteResult } from "./replacement.ts";
import { startupCatalogPath, readStartupModelCatalog, writeStartupModelCatalog } from "../../startup-model-catalog.ts";
import { SessionModelControls, type AcpModelSelection } from "./session-model-controls.ts";
import { markBudgetReached } from "../../voice/voice-routes.ts";
import { fluxKey } from "../../flux-config.ts";
import { botFolderOrThrow, programFolderOrThrow } from "../../bot-folder.ts";
import { openCodeToolLimitStore, readToolLimit, reduceCatalog, nativeCount, nativeExtras, applyCatalogRestrictions, effectivePermission, openCodeToolId, requiredControls, type ToolMount, type Restriction, type LimitRecord, type Reduction } from "./opencode-tool-budget.ts";
import { newerOpenCodeChat } from "../../opencode-destination-key.ts";
import { ownerLocaleText } from "../../channels/reply-text.ts";
import { OpenCodeQuiet, parseOpenCodeFailure } from "./opencode-quiet.ts";
import { FuigoResumeTurn, FuigoPolicyError, FUIGO_SESSION_POLICY_CONFLICT_LINE } from "./fuigo-policy.ts";
import { fluxDestination, fluxDestinationUnknownRefusal, FLUX_DESTINATION_ALIAS_REFUSAL, FLUX_DESTINATION_UNKNOWN_REFUSAL } from "../../flux-destination.ts";
import type { DestinationContext, DestinationAnswer } from "../../opencode-destination.ts";
class DestinationRefusal extends Error {}
/** C02 (MAIN-RULING :20808): the folder-trust authority moved between a turn's setup and its engine start. No engine
 *  exists yet, so the send sets the turn up once more by itself (sendTurnCaptured) instead of asking the owner to resend. */
export class FolderSettingsChangedBeforeStart extends Error {
  readonly code = "folder_settings_changed";
  constructor() { super("Folder settings changed. Send your message again."); }
}
import { cliSig, engineLaunchFile, knownCliVersion, noteVersionProbe, rememberCliVersion, versionProbeAllowed } from "../isolation-cache.ts";
import { classifyFluxRefusal as classifyCloudFluxRefusal, classifyFluxRefusalFromRpcError, reportFluxRefusal } from "../../cloud-home/flux-credit-refusal.ts";
import { cloudEngineHome, cloudTurnBot, cloudTurnEnvironment } from "../../cloud-home/turn-process.ts";
import { cloudEngineSignedInSomewhere } from "../../cloud-home/signin-status.ts";
import { ENGINE_COMPACTED_RECOVERY, renderDriverReplay, textForNativeSession } from "../../turn-context.ts";
import { refusalHttpStatus, fluxHourlyResetsAt, fluxRefusalCode, fluxRefusalFields, fluxRefusalFieldsKeeping, fluxRefusalFinal, type FluxRefusalCode } from "../../flux-refusal.ts";
import { anyMountHoldsStandIn, anyMountIncomplete, clearMountsIncomplete, connectorMountRefOfEnv } from "../turn-credentials.ts";
import { acpMcpGateLine, acpMcpGateWorthLogging, acpMcpServerDetail, type AcpMcpGateFacts, type AcpMcpServerDetail } from "../mcp-readiness.ts";
import { MCP_REQUIRED_WAIT_MS, ROUTINE_MCP_RETRY_MS, mcpBoundStartingWaitMs, mcpReconnectWaitMs, mcpRecoveryMs, mcpWaitChipTitle, ownerServersDownNotice, toolsMayBeLoadingNotice, toolsStillLoadingNotice, toolsUnavailableNotice, unavailableLabels } from "../mcp-readiness.ts";
import { boundedEnvMs } from "../env-ms.ts";
import { FUIGO_TOOL_SURFACE, NEUTRAL_TOOL_SURFACE, recallLine, renderMurageTurn } from "../../murage-tool-surface.ts";
// Generic ACP (Agent Client Protocol) driver core — one JSON-RPC-2.0-over-
// stdio session runtime that every ACP CLI harness (Grok Build, Gemini CLI,
// …) rides. Modeled on t3code's AcpSessionRuntime + per-agent AcpSupport
// split: the protocol mechanics live here, the per-harness quirks (spawn
// argv, auth method, model catalog, sign-in check) live in a small support
// object. Adding a harness = write server/drivers/acp/<name>.ts.
//
// ACP has no `turn/completed` notification: the `session/prompt` RPC *result*
// is the completion signal (it carries stopReason + usage). Permission
// requests arrive as server→client `session/request_permission` and surface
// as canonical request.opened events, answered fail-closed (nothing approved
// unless the agent explicitly offered an `allow`-kind option — option ORDER
// is never a security contract). session/load REPLAYS history as ordinary
// session/update notifications, so updates are double-gated: nothing emits
// before the prompt is sent, and `_meta.isReplay` updates are dropped.
import { applyProviderRoute, FUIGO_ALLOW_UPSTREAM_ENV, grokResumeBinding, validateProviderTurnRoute } from "../../provider-routing.ts";
import { isQuestionTool } from "../../auto-approve.ts";
import { FLUX_HEADER_REFUSAL, fluxHeaderRefusal, fluxTurnDecision, logFluxMemoryHeaders } from "../../flux-memory-headers.ts";
import { fuigoMemoryAliasFor, fuigoMemoryAllowOnce, fuigoRoutedSessionId, memoryNameMayBeDeclared } from "./fuigo-memory-permission.ts";
import { ApprovalDeliveryError, approvalWriteReason, deliverApproval, writeAcpResponse, type ApprovalDeliveryFailure, type ApprovalDeliveryResult, type ApprovalWriteCallback } from "./approval-delivery.ts";
import {
  fromElicitationForm,
  fromElicitationUrl,
  fromFuigo,
  toElicitationContent,
  toFuigoAnswers,
  type QuestionAnswer,
  type QuestionSpec,
} from "../../question-normalize.ts";
import { QUESTION_TIMEOUT_MS } from "../../../shared/questions.ts";
import { CURSOR_ASK_QUESTION, GROK_ASK_USER_QUESTION, reservedQuestionText, type AcpQuestionMethod } from "./question-methods.ts";
import {
  folderTrustChosen,
  folderTrustChosenName,
  folderTrustProcessName,
  FOLDER_TRUST_STORED_NO_NAME,
  folderTrustDeclinedName,
  folderTrustPassedName,
  folderTrustDecision,
  folderTrustQuestion,
  folderTrustQuestionV2,
  folderTrustSummaryV2,
  folderTrustLateName,
  folderTrustWithheldName,
  folderTrustLevelHeldName,
  type FolderTrustDecision,
} from "../../../shared/folder-trust.ts";
import { hostStoppedActivityName } from "../../../shared/host-stop.ts";
import { resolveToolIdentity, resolveToolLabel, toolFailureText } from "../../../shared/tool-activity.ts";
import { stepKind } from "../../step-facts.ts";
import { type FuigoOmissions, notRunStep } from "../../../shared/message-visibility.ts";
import { normalizeAgentPlan } from "../../../shared/agent-plan.ts";
import { approvalSummary } from "../../../shared/approval-summary.ts";
import { acpPhoneAskLine } from "../phone-tool-schemas.ts";
import { boundedToolInput, commandText } from "../../approval-text.ts";
import { commandArguments, commandPartsUnread } from "../../../shared/exact-command.ts";
import { extractMcpImages, screenSurfaceTool } from "../../mcp-tool-images.ts";
import { managedDeskQualifies } from "../../managed-workspace-trust.ts";
import { engineExitReason } from "../../../shared/engine-exit-reason.ts";
import { fuigoHomeFromEnv, canonicalFolder, folderHasGit, folderTrustKindNames, isUnrecordableTrustRoot, scanFolderTrustSources } from "../../folder-trust.ts";
import { folderTrustFileStamp } from "../../folder-trust-stamp.ts";
import { answerFromTrustFs } from "../../trust-fs.ts";
import { fillForgottenTrustHome, isolatedFuigoConfigurationHome, cloudRenderFuigoSeed, cloudUnroutedFuigoHome, seedFuigoHome } from "../../folder-trust-seed.ts";
import { fillFolderLineForEngine } from "../../capabilities-primer.ts";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, sep as pathSep } from "node:path";
import { readMcpCatalog, retireCloudMcpCatalog, registerCloudMcpCatalog, mcpMarkerReady, MCP_LISTED_FILE_ENV } from "../../mcp-listed.ts";
import { wakeAwareTimeout } from "../../sleep-clock.ts";
import { humanWaitOpen } from "../../harness/human-wait.ts";
import { stripVTControlCharacters } from "node:util";

import { DATA_DIR, deleteEnvNames, PROVIDER_CREDENTIAL_ENV, stripRoutingEnv, WORKSPACE_CREDENTIAL_ENV } from "../../config.ts";
import { cachedHostContext, decodeInjectId, localTurnModel, modelUnavailable, ofRemovedLocalServer } from "../local-inject.ts";
import { LOCAL_SERVER_KIND_LABELS } from "../../../shared/local-models.ts";
import { openCodeEmptyTurnUpdate } from "../../../shared/engine-install.ts";
import { localTimeoutLine } from "../../../shared/engine-close-copy.ts";
import { createFuigoFailureObservations, failureKind, fuigoRetryCause } from "./failure-diagnostics.ts";
import { withCliMemoryLearning } from "../cli-memory-learning.ts";
import { composeClose, fencedOf, fencedSubmit, isMemoryRefusal, refusalFor, releaseNativeAnswer, type CloseResult, type FencedRefusal, type RefusalOwner } from "../engine-input.ts";
import { emitEngineWire } from "../engine-wire.ts";
import { FUIGO_SIGN_IN_SENTENCES, fuigoSignInOf } from "../../../shared/fuigo-sign-in.ts";
import { fuigoSignInFor } from "../../fuigo-sign-in-model.ts";
import { ensureFuigoAgentId, fuigoChildHome, fuigoOwnerHome } from "./fuigo-agent-id.ts";
import { fuigoOwnerExtensions, fuigoTurnHomeContent, isFuigoNoLimitsScope, populateFuigoAutomaticTurnHome, populateFuigoNoLimitsTurnHome } from "./fuigo-no-limits.ts";
import { DIAGNOSTIC_RPC_METHODS, parseRuntimeErrorDiagnostic } from "../../../shared/error-diagnostic.ts";
import { enginePathFromEnv, noteEnginePath } from "../../outside-scan.ts";
import { CLI_CALLER_DEADLINE_MS, cliContainment, cliJobExtraPids, describeSpawnFailure, engineJob, engineProcessPid, engineWrapsHostPower, execCli, HOST_POWER_CODE, hostPowerMessage, hostPowerRefused, killCliTree, spawnCli } from "../../procs.ts";
import { cachedCliVersion } from "../../cli-version-cache.ts";
import { runningAppVersion } from "../../memory/app-version.ts";
import { claudeExecutableIdentity } from "../claude-guards.ts";
import { ProviderStopUnconfirmedError, stopBudget, TurnTeardowns, ChildTeardown, combine, type TeardownWait } from "../child-teardown.ts";
import {
  createLifecycleRecorder,
  lifecycleVersion,
  errnoCategory,
  type LifecycleFields,
  type LifecycleStopReason,
} from "../lifecycle-diagnostic.ts";

/** Fuigo 1.0.42 upstream facts precede legacy fields and flattened text.
 * Only recognised codes, states and valid numeric statuses cross this boundary. */
function acpUpstream(data: unknown): { state?: unknown; http_status?: unknown; code?: unknown } | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return;
  const upstream = (data as { upstream?: unknown }).upstream;
  return upstream && typeof upstream === "object" && !Array.isArray(upstream) ? upstream : undefined;
}
function acpLegacyData(data: unknown, depth = 0): unknown {
  if (!data || typeof data !== "object" || Array.isArray(data)) return data;
  const { upstream: _upstream, ...legacy } = data as Record<string, unknown>;
  // The raw RPC error repeats data under refusal.data. Invalid typed fields
  // must not re-enter through the legacy recursive text scanner.
  for (const key of ["data", "error"]) {
    if (key in legacy) legacy[key] = depth < 4 ? acpLegacyData(legacy[key], depth + 1) : undefined;
  }
  return legacy;
}
function acpRefusalCode(data: unknown, ...text: unknown[]): FluxRefusalCode | undefined {
  const state = acpUpstream(data)?.state;
  if (typeof state === "string" && ["free_cap_reached", "credit_exhausted", "credit_unresolved", "hold", "hourly_burn_limit"].includes(state)) return state as FluxRefusalCode;
  return fluxRefusalCode(acpLegacyData(data), ...text.map(value => acpLegacyData(value)));
}
function acpExplicitHttpStatus(data: unknown): number | undefined {
  const legacy = data && typeof data === "object" && !Array.isArray(data) ? (data as { http_status?: unknown }).http_status : undefined;
  for (const status of [acpUpstream(data)?.http_status, legacy]) {
    if (typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599) return status;
  }
  return undefined;
}
function acpRateLimitStatus(data: unknown, rpcCode: unknown): number | undefined {
  // Fuigo 1.0.41 deliberately omits data.http_status on rate-limit errors.
  if (rpcCode === -32003 || acpEngineErrorKind(data) === "rate_limited") return 429;
  return undefined;
}
function acpRefusalHttpStatus(data: unknown, rpcCode?: unknown, ...text: unknown[]): number | undefined {
  return acpExplicitHttpStatus(data)
    ?? refusalHttpStatus(acpLegacyData(data), ...text.map(value => acpLegacyData(value)))
    ?? acpRateLimitStatus(data, rpcCode);
}

/** error.data without the HTTP response headers a later Fuigo adds (q1026-acperrdata): the turn's error readers scan every key,
 *  and a header is not a refusal code. */
export function acpKnownErrorData(data: unknown): unknown {
  if (!data || typeof data !== "object" || Array.isArray(data) || !("response_headers" in data)) return data;
  const { response_headers: headers, ...known } = data as Record<string, unknown>;
  // One header is read: on a 410, Flux names an ended model only there when its body carries no code.
  const retired = acpExplicitHttpStatus(data) === 410 && !!headers && typeof headers === "object"
    && Object.entries(headers).some(([name, value]) => name.toLowerCase() === "x-flux-error" && value === "model_retired");
  return retired ? { ...known, upstream: { ...acpUpstream(data), http_status: 410, code: "model_retired" } } : known;
}
/** Lifecycle facts of a JSON-RPC error: validated numbers only, and a method
 * only when the response matched a pending request (R1-T8). */
function reasoningOnlyData(data: unknown): boolean {
  // Legacy string-only compatibility. Fuigo 1.0.18 object kinds are never inferred from prose.
  return typeof data === "string" && data.trim().toLowerCase() === "empty response from model (reasoning_only)";
}
function lifecycleRejection(error: unknown, rpcId: unknown, method?: string): LifecycleFields {
  const fields: LifecycleFields = {};
  if (typeof rpcId === "number" && Number.isSafeInteger(rpcId) && rpcId >= 0) fields.rpcId = rpcId;
  if (method !== undefined) fields.method = method;
  const { code, data } = (error && typeof error === "object" ? error : {}) as { code?: unknown; data?: unknown };
  if (typeof code === "number" && Number.isSafeInteger(code)) fields.rpcCode = code;
  const status = acpExplicitHttpStatus(data) ?? acpRateLimitStatus(data, code);
  if (typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599) fields.httpStatus = status;
  const terminalKind=(data&&typeof data==="object"&&!Array.isArray(data)?failureKind((data as {error_kind?:unknown}).error_kind):undefined) ?? (reasoningOnlyData(data)?"empty_response":undefined);
  if(terminalKind)fields.terminalKind=terminalKind;
  return fields;
}
/** 1.0.18 (smoothness S10): the line a failed session/prompt leaves in Murage's own log, on every run with or without a
 * turn trace. A failed turn's facts were only in the thread's own data, gone with its data folder. Named facts only: the
 * error's name, its numeric code, the HTTP status, the typed engine kind and a typed Flux refusal. Never the message or the
 * data text, because a provider's own prose (account, team and billing wording) must not reach server.log (ERRORS-NAME,
 * server/index.test.ts "persists structured provider 402 credit guidance ... without raw secrets"). */
export function acpFailedPromptLine(threadId: string, turnId: string, error: unknown): string {
  const failure = (error && typeof error === "object" ? error : {}) as { name?: unknown; message?: unknown; data?: unknown };
  const facts = lifecycleRejection(error, undefined);
  const name = error instanceof Error && typeof failure.name === "string" && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(failure.name) ? failure.name : undefined;
  const refusal = acpRefusalCode(failure.data, failure.message);
  return `acp turn failed thread=${threadId} turn=${turnId} method=session/prompt code=${facts.rpcCode ?? "none"}${facts.httpStatus ? ` http=${facts.httpStatus}` : ""}${facts.terminalKind ? ` kind=${facts.terminalKind}` : ""}${refusal ? ` refusal=${refusal}` : ""}${name ? ` error=${name}` : ""}`;
}
/** Project matched diagnostic facts; never spread an engine-owned object. */
export function acpErrorDiagnostic(base:{eventId:string;turnId:string},processGeneration:string,error?:unknown){
  const candidate=(error&&typeof error==="object"?error:{}) as {acpRpcId?:unknown;acpMethod?:unknown;fuigoObservedKind?:unknown};
  const method=typeof candidate.acpMethod==="string"&&(DIAGNOSTIC_RPC_METHODS as readonly string[]).includes(candidate.acpMethod)?candidate.acpMethod:undefined;
  const facts=lifecycleRejection(error,candidate.acpRpcId,method);
  return parseRuntimeErrorDiagnostic({version:1,diagnosticId:base.eventId,turnId:base.turnId,processGeneration,
    rpcId:facts.rpcId,method:facts.method,rpcCode:facts.rpcCode,httpStatus:facts.httpStatus,terminalKind:facts.terminalKind,observedKind:failureKind(candidate.fuigoObservedKind)});
}
import { classifyProviderError, isFluxRouterRejection, ENGINE_ERROR_KIND_PREFIX, ERROR_MESSAGE_MAX } from "../../../shared/provider-error.ts";
import { redactSecretsInText, redactEngineDiagnosticCredentials, redactToolErrorText } from "../../redact.ts";
import { withProviderSaid } from "../../provider-said.ts";

import { toolFilePaths } from "../../own-workspace-approval.ts";
import type { ExecEnv, McpMountRecord } from "../../../shared/mount-identity.ts";
import { chatAccountEnv, type AccountRoot, envValueOf, fuigoMcpOutputBytes, execEnvHanded, execEnvNow, handedEngineEnv, type HandedEnv } from "../../engine-env.ts";
import { stepCalled, stepReturned } from "../../step-detail.ts";
import { acpStepCall } from "../../step-detail-fields.ts";
import { shellDialectOf } from "../../shell/pwsh.ts";

/** Built-in ACP tool kinds that name what they do. None of them is a call
 * into the computer MCP server, which reaches the engine as an MCP tool. */
const ACP_BUILTIN_KINDS = new Set(["read", "edit", "delete", "move", "search", "execute", "think", "fetch", "switch_mode"]);
const COMPUTER_TOOL = /^(?:mcp__)?computer(?:__|$)/;
/** DESIGN-JOURNEY-1024 W1 (MAIN R1 names): optional route mounts. Their readiness never refuses an ACP reply (contract 2397 side B). */
// ASTRA d961956a02 (late High): only names a user mount can never take (RESERVED_MOUNTS, shared/mount-identity.ts) are optional, so a
// name here is always the turn's own built-in. ACP mounts no "murage-browser"; a mount of that name is a user's and gates like any other.
const OPTIONAL_ROUTE_MOUNTS: ReadonlySet<string> = new Set(["browser", "computer"]);

/** Whether an ACP permission ask is the host computer's own control tool.
 * With the host computer attached, only these keep the local-computer
 * treatment (no remembered grants, the computer card); a shell command or
 * another MCP tool on the same turn is judged like any other ask, so a stop
 * line card keeps its scoped choices. A call that names no tool at all
 * stays a computer action: a name this cannot read is never widened. */
export function acpAskControlsComputer(toolCall: unknown): boolean {
  if (!toolCall || typeof toolCall !== "object" || Array.isArray(toolCall)) return true;
  const call = toolCall as { kind?: unknown; title?: unknown; rawInput?: unknown; _meta?: unknown };
  const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
  const meta = call._meta && typeof call._meta === "object" ? (call._meta as Record<string, unknown>)["fuigo/tool"] : undefined;
  const identity = meta && typeof meta === "object" && !Array.isArray(meta) ? meta as Record<string, unknown> : undefined;
  const input = call.rawInput && typeof call.rawInput === "object" && !Array.isArray(call.rawInput) ? call.rawInput as Record<string, unknown> : undefined;
  const names = [
    identity?.namespace === "mcp" ? text(identity.name) : "",
    text(input?.tool_name),
    text(call.title),
  ].filter(Boolean);
  if (names.some(name => COMPUTER_TOOL.test(name))) return true;
  // Another MCP tool the engine named, through its dispatcher or directly.
  if (identity?.namespace === "mcp" && text(identity.name)) return false;
  if (identity?.name === "use_tool" && text(input?.tool_name)) return false;
  // One of the engine's own tools.
  if (identity?.namespace === "fuigo_build" && identity.name !== "use_tool" && text(identity.name)) return false;
  if (ACP_BUILTIN_KINDS.has(text(call.kind))) return false;
  // An MCP-shaped name for another server ("browser__open"), from the
  // engine's structured input only: a model-written title can make an ask a
  // computer action (above), never clear one.
  return !/^[\w.-]+__[\w.-]+$/.test(text(input?.tool_name));
}

/** The identity an ACP engine stamped on a permission ask
 * (`_meta["fuigo/tool"]`), as request.opened carries it. No `fuigo/tool` key
 * at all is no stamp: the ask is judged by its kind and title, as an
 * unstamped engine's is. The key PRESENT with anything this cannot read
 * (null, a string, a list, a wrong version, a blank or missing name) is an
 * identity it cannot prove, never "no stamp": it is passed on empty, which
 * every reader holds as unproven (no grant, the stop line stops) rather than
 * judging the ask by its model-written title (Astra r3). */
export function acpStampedIdentity(toolCall: unknown): { namespace: string; name: string; kind?: string } | undefined {
  const call = toolCall && typeof toolCall === "object" && !Array.isArray(toolCall) ? toolCall as { _meta?: unknown } : undefined;
  const meta = call?._meta;
  if (!meta || typeof meta !== "object" || Array.isArray(meta) || !("fuigo/tool" in meta)) return undefined;
  const stamp = (meta as Record<string, unknown>)["fuigo/tool"];
  const body = stamp && typeof stamp === "object" && !Array.isArray(stamp) ? stamp as Record<string, unknown> : undefined;
  const text = (value: unknown) => typeof value === "string" && value.trim() ? value : undefined;
  const namespace = text(body?.namespace);
  const name = text(body?.name);
  if (body?.version === 1 && namespace && name) {
    return { namespace, name, ...(typeof body.kind === "string" ? { kind: body.kind } : {}) };
  }
  return { namespace: "", name: "" };
}

/** NOLIMITS v1 (Astra r1 2-6): one call as the server's outside rules judge it, on the engine's own protocol fields. */
export interface AcpOutsideCall {
  origin: "engine";
  title?: string;
  input?: unknown;
  toolKind?: string;
  toolIdentity?: { namespace: string; name: string; kind?: string };
  /** the title is the qualified tool a wrapper call names in its arguments (`tool_name`), not the engine's own title */
  wrapped?: boolean;
  /** 1.0.19 4.5: the paths the call's `locations` name (every one: cause22 C1, no count cap) */
  paths?: string[];
  /** 1.0.19 A3: the call's toolCallId, so its mark and its ask carry the same key */
  callKey?: string;
  /** askcardpay3: the same toolCallId, the engine call id the exemption is keyed by */
  callId?: string;
}
/** The server's ACP lane hooks (index.ts wires them, as setClaudeLaneHooks for Claude). `judge` reads one call and marks
 *  the running turn when it is outside (`register`: an update that changed the call, or one with no start, so the server
 *  also registers what it brings in, as at a start); `mark` marks the running turn. Unset (driver tests, no server):
 *  nothing is judged. */
export interface AcpOutsideHooks {
  judge(threadId: string, call: AcpOutsideCall, register: boolean): void;
  mark(threadId: string, source: "outside tool" | "helper", site?: string, lifecycle?: boolean): void;
  /** NL-WIN-1018 D3c: whether the turn is already marked. Absent (driver tests): unknown, which a frame that needs a clean turn reads as marked. */
  marked?(threadId: string): boolean;
}
/** What kind of look at files an ACP call is: by the engine's stamped tool or its title, and its kind. */
const acpStepKind = (call: { title?: unknown; kind?: unknown; rawInput?: unknown; _meta?: unknown }) => {
  const stamp = acpStampedIdentity(call);
  return stepKind({ name: stamp?.name ?? call.title, namespace: stamp?.namespace, kind: call.kind, input: call.rawInput });
};
let acpOutsideHooks: AcpOutsideHooks | null = null;
export function setAcpOutsideHooks(hooks: AcpOutsideHooks | null): void { acpOutsideHooks = hooks; }
/** The turns (their hooks) already told that one engine line was fitted: once per turn. */
const fittedNoticed = new WeakSet<object>();

/** Astra r1 (4): a call's protocol fields, never its chip. The title is the qualified tool a wrapper names (MCP namespace
 *  kept) or else the engine's raw title; the input is rawInput; the stamp is the one item.started carries (`fuigo/tool`),
 *  only when it is readable. */
export function acpOutsideCall(fields: { title?: unknown; rawInput?: unknown; kind?: unknown; _meta?: unknown; locations?: unknown }, callKey?: string): AcpOutsideCall {
  const title = resolveToolIdentity(fields.title, fields.rawInput);
  const stamp = acpStampedIdentity(fields);
  const input = fields.rawInput && typeof fields.rawInput === "object" && !Array.isArray(fields.rawInput) ? fields.rawInput as Record<string, unknown> : undefined;
  const inner = input?.tool_name ?? input?.toolName;
  // cause22 C1 (design3 section 2): every location the call names is judged, each on a budget of its own (outside-wire
  // TextBudget.alone()); no count cap and no overflow mark, so a call is never marked or spanned for how many paths it names
  const paths: string[] = [];
  if (Array.isArray(fields.locations)) for (const l of fields.locations) {
    const p = l && typeof l === "object" ? (l as { path?: unknown }).path : undefined;
    if (typeof p === "string" && p !== "") paths.push(p);
  }
  return {
    origin: "engine",
    ...(paths.length ? { paths } : {}),
    ...(callKey ? { callKey, callId: callKey } : {}),
    ...(title ? { title } : {}),
    ...(typeof inner === "string" && inner.trim() ? { wrapped: true } : {}),
    ...(fields.rawInput !== undefined ? { input: fields.rawInput } : {}),
    ...(typeof fields.kind === "string" && fields.kind ? { toolKind: fields.kind } : {}),
    ...(stamp && stamp.namespace && stamp.name ? { toolIdentity: stamp } : {}),
  };
}

/** Astra r1 (6): the vendor notifications that are not tools (MCP readiness and progress, the model list, interjection
 *  echoes, queue changes), on every engine whether or not its support reads them. Every other method that is not
 *  session/update marks the running turn. The command list rides session/update; folder trust, ask and elicit are
 *  engine requests (handleServerRequest), not notifications. */
const ACP_NON_TOOL_NOTIFICATIONS: ReadonlySet<string> = new Set([
  "_fuigo/mcp_initialized", "_fuigo/mcp/init_progress", "_x.ai/mcp_initialized", "_x.ai/mcp/init_progress",
  "_fuigo/models/update", "_x.ai/models/update",
  "_fuigo/session/interjection", "fuigo/session/interjection", "_x.ai/session/interjection",
  "_fuigo/queue/changed", "fuigo/queue/changed", "_x.ai/queue/changed",
]);
/** NL-WIN-1018 D3: Fuigo 1.0.40 tells the client its MCP server list as soon as it authenticates, before `session/new` (observed
 *  on a real frame, 2026-11-09: method `_fuigo/mcp/servers_updated`, params keys `mcpServers` only). It is config, not a tool. It is
 *  exempt ONLY while its params are exactly `{ mcpServers: [] }`; any other key or value (a `sessionUpdate`, `toolCallId`, `content`,
 *  `rawInput`, `kind`, `_meta`, a non-empty list) marks as every unknown vendor notification does. */
export const ACP_CONFIG_NOTIFICATIONS: ReadonlySet<string> = new Set(["_fuigo/mcp/servers_updated", "_fuigo/mcp/server_status", "_fuigo/sessions/changed", "_fuigo/session/prompt_complete"]);
/** NL-WIN-1018 D3b: `_fuigo/mcp/server_status` (real frame, fuigo 1.0.40: keys name, reason, sessionId, source, status, tools) is Fuigo
 *  reporting the connection of an MCP server MURAGE MOUNTED. Exempt only when every one of these holds, else it marks as before:
 *  name is a server this turn mounted; status is a closed non-failure value; reason is absent, null or a lower-case code word (prose
 *  has spaces and marks); source is a lower-case code word; sessionId is a short plain string; tools is at most 256 entries, each a
 *  plain tool name or an object with a plain `name` (the mounted server's own listing, Murage's own); no other key. */
const MCP_STATUS_VALUES: ReadonlySet<string> = new Set(["connecting", "connected", "starting", "ready"]);
/** q1024-fuigooutside: Fuigo 1.0.49 stamps its own bookkeeping `_meta` on every frame (real frames: `{ promptId: null, originPromptId: null }`,
 *  plus `eventId` and `agentTimestampMs` on the session rail, `totalTokens` on chunks). These are ids, counts and times the engine
 *  generates, never text: a `_meta` holding only these keys with these value types is the engine's own envelope. Any other key
 *  (`fuigo/tool`, a string where a number belongs, an id that is not a plain id) is not, and the frame is judged as before. */
const ENGINE_META_ID_KEYS: ReadonlySet<string> = new Set(["promptId", "originPromptId"]);
const ENGINE_META_NUMBER_KEYS: ReadonlySet<string> = new Set(["agentTimestampMs", "totalTokens"]);
export function engineMetaIsPlain(meta: unknown): boolean {
  if (meta === undefined) return true;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return false;
  for (const [key, value] of Object.entries(meta as Record<string, unknown>)) {
    if (key === "isReplay") { if (typeof value !== "boolean") return false; continue; }
    if (ENGINE_META_ID_KEYS.has(key)) { if (!(value === null || (typeof value === "string" && PLAIN_ID.test(value)))) return false; continue; }
    if (key === "eventId") { if (!(typeof value === "string" && PLAIN_ID.test(value))) return false; continue; }
    if (ENGINE_META_NUMBER_KEYS.has(key)) { if (!(typeof value === "number" && Number.isFinite(value))) return false; continue; }
    return false;
  }
  return true;
}
/** D3e: the pinned enums (fuigo 1.0.40 real frame: status ready, reason initialized, source local). Any other value marks. */
const MCP_REASON_VALUES: ReadonlySet<string> = new Set(["initialized"]);
const MCP_SOURCE_VALUES: ReadonlySet<string> = new Set(["local"]);
export const MCP_STATUS_PINNED = { status: [...MCP_STATUS_VALUES], reason: [...MCP_REASON_VALUES], source: [...MCP_SOURCE_VALUES] };
const MCP_PLAIN_NAME = /^[A-Za-z0-9_.:-]{1,64}$/;
const MCP_STATUS_KEYS: ReadonlySet<string> = new Set(["name", "reason", "sessionId", "source", "status", "tools"]);
/** The first condition a server_status frame fails, as a fixed enum word, or null when it is lifecycle metadata. */
export function mcpServerStatusReject(params: Record<string, unknown>, mounted: ReadonlySet<string>, ownSessionId: string | null | undefined): string | null {
  if (!Object.keys(params).every((key) => MCP_STATUS_KEYS.has(key) || key === "_meta")) return "keys";
  if (!engineMetaIsPlain(params._meta)) return "meta";
  const { name, reason, sessionId, source, status, tools } = params;
  // name: a string under 128 characters with no control character; nothing from the frame is copied into model context
  if (!(typeof name === "string" && name.length > 0 && name.length < 128 && !/[\u0000-\u001f\u007f-\u009f]/.test(name))) return "name";
  // a frame naming tools is trusted only for Murage's own mounts; a frame with no tool list is lifecycle metadata
  if (Array.isArray(tools) && tools.length > 0 && !(typeof name === "string" && mounted.has(name))) return "tools-not-own";
  if (typeof status !== "string" || !MCP_STATUS_VALUES.has(status)) return "status";
  if (!(typeof reason === "string" && MCP_REASON_VALUES.has(reason))) return "reason";
  if (!(typeof source === "string" && MCP_SOURCE_VALUES.has(source))) return "source";
  // the turn's own session only (a frame with no sessionId, or another one, marks)
  if (typeof sessionId !== "string") return "session-missing";
  if (!ownSessionId) return "session-unbound";
  if (sessionId !== ownSessionId) return "session-mismatch";
  if (tools !== undefined && tools !== null) {
    if (!Array.isArray(tools)) return "tools";
    for (const tool of tools) {
      // a plain name, or an object holding NOTHING but a plain `name`: no description or other text passes
      const toolName = typeof tool === "string" ? tool : tool && typeof tool === "object" && !Array.isArray(tool) && Object.keys(tool).length === 1 ? (tool as { name?: unknown }).name : undefined;
      if (typeof toolName !== "string" || !MCP_PLAIN_NAME.test(toolName)) return "tools";
    }
  }
  return null;
}
function mcpServerStatusIsConfig(params: Record<string, unknown>, mounted: ReadonlySet<string>, ownSessionId: string | null | undefined): boolean {
  return mcpServerStatusReject(params, mounted, ownSessionId) === null;
}
/** NL-WIN-1018 D3b diagnostic: why a server_status frame was NOT exempt, value-free: booleans, a count, and enum-looking words only
 *  (a word that is not a plain lower-case code word logs as `other`; names and tool names never log). */
export function mcpServerStatusWhy(params: unknown, mounted: readonly string[], ownSessionId?: string | null): string {
  if (!params || typeof params !== "object" || Array.isArray(params)) return "params=notobject";
  const p = params as Record<string, unknown>;
  const word = (value: unknown): string => value === undefined ? "absent" : value === null ? "null" : typeof value === "string" && (MCP_STATUS_VALUES.has(value) || MCP_REASON_VALUES.has(value) || MCP_SOURCE_VALUES.has(value)) ? value : typeof value === "string" ? "other" : `type:${typeof value}`;
  const tools = p.tools;
  const kinds = Array.isArray(tools) ? [...new Set(tools.map((tool) => (typeof tool === "string" ? "str" : tool && typeof tool === "object" ? "obj" : "x")))].join("+") : "";
  const toolNames = Array.isArray(tools) ? tools.filter((tool) => { const n = typeof tool === "string" ? tool : (tool as { name?: unknown } | null)?.name; return typeof n === "string" && MCP_PLAIN_NAME.test(n); }).length : 0;
  const extra = Object.keys(p).filter((key) => !MCP_STATUS_KEYS.has(key) && key !== "_meta" && /^[A-Za-z_]{1,32}$/.test(key)).sort().join(",") || "none";
  return `nameMounted=${typeof p.name === "string" && mounted.includes(p.name) ? 1 : 0} namePlain=${typeof p.name === "string" && MCP_PLAIN_NAME.test(p.name) ? 1 : 0} status=${word(p.status)} reason=${word(p.reason)} source=${word(p.source)} sessionIdPlain=${typeof p.sessionId === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(p.sessionId) ? 1 : 0} tools=${Array.isArray(tools) ? `${tools.length}/${toolNames}plain/${kinds || "empty"}` : word(tools)} reject=${mcpServerStatusReject(p, new Set(mounted), ownSessionId)} extraKeys=${extra} toolKeys=${[...new Set(Array.isArray(tools) ? tools.flatMap((tool) => (tool && typeof tool === "object" && !Array.isArray(tool) ? Object.keys(tool) : [])) : [])].filter((key) => /^[A-Za-z_]{1,32}$/.test(key)).sort().slice(0, 16).join(",") || "none"}`;
}
/** NL-WIN-1018 D3c (MurageMain ruling): `_fuigo/sessions/changed` (keys removed, upserted) is exempt only when no entry carries text another
 *  session wrote: each entry is a plain id, or names THIS turn's own session, or has no title, summary or other text field and only plain
 *  scalar values. Any other key, entry shape or a list over 256 entries marks. */
/** D3c: the only entry fields another session's entry may carry unmarked (ids, times, flags, counts: no text). Any other field marks. */

const PLAIN_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
/** D3c: one session entry, field by field. Every entry (own session or not) has only these fields with these value types; an entry that
 *  names the own session may also carry its own title and summary as plain strings. Conflicting identity fields mark. */
const SESSION_ID_FIELDS = ["sessionId", "session_id", "id"] as const;
const SESSION_BOOL_FIELDS: ReadonlySet<string> = new Set(["running", "active", "archived", "pinned"]);
const SESSION_TIME_FIELDS: ReadonlySet<string> = new Set(["updatedAt", "updated_at", "createdAt", "created_at"]);
const SESSION_COUNT_FIELDS: ReadonlySet<string> = new Set(["count", "turns", "messageCount"]);
const SESSION_OWN_TEXT_FIELDS: ReadonlySet<string> = new Set(["title", "summary"]);
/** D3g (MurageMain ruling): the fields seen on the real fuigo 1.0.40 sessions/changed entry, each pinned to its type. cwd must be this connection's
 *  own folder; title only for the own session (SESSION_OWN_TEXT_FIELDS); activity a single status word. */
const SESSION_PINNED_FIELDS: ReadonlySet<string> = new Set(["activity", "cwd", "isWorktree", "lastChangeUnixMs", "modelId", "origin", "resident", "yolo"]);
const NO_CONTROL = /^[^\u0000-\u001f\u007f-\u009f]*$/;
function samePath(a: string, b: string): boolean {
  // backslashes are separators only for a Windows path (a drive or UNC spelling, or a Windows host); on POSIX they are name characters
  const winLike = (p: string) => /^[A-Za-z]:[\\/]/.test(p) || /^\\\\/.test(p);
  const windows = process.platform === "win32" || winLike(a) || winLike(b);
  const norm = (p: string) => (windows ? p.replace(/\\/g, "/") : p).replace(/\/+/g, "/").replace(/\/$/, "");
  const x = norm(a), y = norm(b);
  const fold = windows;
  return fold ? x.toLowerCase() === y.toLowerCase() : x === y;
}
function pinnedFieldIsPlain(field: string, value: unknown, ownCwd: string | null | undefined): boolean {
  switch (field) {
    case "cwd": return typeof value === "string" && !!ownCwd && NO_CONTROL.test(value) && samePath(value, ownCwd);
    case "isWorktree": case "resident": case "yolo": return typeof value === "boolean";
    case "lastChangeUnixMs": return typeof value === "number" && Number.isFinite(value);
    case "modelId": return typeof value === "string" && NO_CONTROL.test(value);
    // real frame: origin is `{ "kind": "local" }`; a plain string is also accepted. Any other key or value marks.
    // No length bound on these values (MAIN-RULING cause22-no-transport-caps: a size never marks or stops a turn).
    case "origin": return (typeof value === "string" && NO_CONTROL.test(value))
      || (!!value && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 1 && typeof (value as { kind?: unknown }).kind === "string" && /^[A-Za-z0-9_.:-]{1,32}$/.test((value as { kind: string }).kind));
    case "activity": return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,64}$/.test(value);
    default: return false;
  }
}
function sessionEntryIsPlain(fields: Record<string, unknown>, ownSessionId: string | null | undefined, ownCwd?: string | null): boolean {
  const names = Object.keys(fields);
  if (names.length === 0) return false;
  const ids = SESSION_ID_FIELDS.filter((name) => fields[name] !== undefined).map((name) => fields[name]);
  if (ids.length === 0 || !ids.every((id) => typeof id === "string" && PLAIN_ID.test(id as string)) || new Set(ids).size !== 1) return false;
  const own = !!ownSessionId && ids[0] === ownSessionId;
  for (const [field, value] of Object.entries(fields)) {
    if ((SESSION_ID_FIELDS as readonly string[]).includes(field)) continue;
    if (SESSION_BOOL_FIELDS.has(field)) { if (typeof value !== "boolean") return false; continue; }
    if (SESSION_TIME_FIELDS.has(field)) { if (!(typeof value === "number" || (typeof value === "string" && /^[0-9T:.+Z-]{1,40}$/.test(value)))) return false; continue; }
    if (SESSION_COUNT_FIELDS.has(field)) { if (typeof value !== "number") return false; continue; }
    if (SESSION_PINNED_FIELDS.has(field)) { if (!pinnedFieldIsPlain(field, value, ownCwd)) return false; continue; }
    // title: null (real frame) or a string, for the own session only; another session's title, null included, marks
    if (own && field === "title" && value === null) continue;
    if (own && SESSION_OWN_TEXT_FIELDS.has(field)) { if (typeof value !== "string") return false; continue; }
    return false;
  }
  return true;
}
function sessionsChangedIsConfig(params: Record<string, unknown>, ownSessionId: string | null | undefined, ownCwd?: string | null): boolean {
  const keys = Object.keys(params);
  if (keys.length === 0 || !keys.every((key) => key === "upserted" || key === "removed" || key === "_meta")) return false;
  // _meta: the engine's own bookkeeping only (engineMetaIsPlain)
  if (!engineMetaIsPlain(params._meta)) return false;
  for (const key of keys.filter((k) => k !== "_meta")) {
    const list = params[key];
    if (!Array.isArray(list)) return false;
    for (const entry of list) {
      if (typeof entry === "string") { if (!PLAIN_ID.test(entry)) return false; continue; }
      // `removed` holds plain id strings only; an object there marks
      if (key === "removed") return false;
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return false;
      if (!sessionEntryIsPlain(entry as Record<string, unknown>, ownSessionId, ownCwd)) return false;
    }
  }
  return true;
}
/** NL-WIN-1018 D3e (MurageMain ruling): a helper-rail frame of THIS turn's own session that is the REQUEST side of a tool call (the model's own
 *  output: `tool_call` and its argument deltas, carrying a tool_call_id) does not mark. Result-side keys (content, rawOutput, output, result,
 *  error, status), a subagent id, another session, a sessionUpdate naming a result, output, response or error, or any key outside this set mark. */
const REQUEST_SIDE_KEYS: ReadonlySet<string> = new Set(["sessionUpdate", "tool_call_id", "tool_index", "name", "kind", "arguments_delta", "arguments", "delta", "index"]);
const REQUEST_SIDE_UPDATES: ReadonlySet<string> = new Set(["tool_call", "tool_call_delta", "tool_call_delta_chunk", "tool_call_arguments_delta", "arguments_delta"]);
/** The envelope of a helper-rail frame: sessionId, update and a `_meta` holding only the engine's own bookkeeping (engineMetaIsPlain). */
function helperEnvelopeIsPlain(envelope: unknown): boolean {
  if (!envelope || typeof envelope !== "object" || Array.isArray(envelope)) return false;
  if (!Object.keys(envelope).every((key) => key === "sessionId" || key === "update" || key === "_meta")) return false;
  return engineMetaIsPlain((envelope as { _meta?: unknown })._meta);
}
export function helperRailRequestFrame(sid: unknown, update: unknown, envelope: unknown, ownSessionId: string | null | undefined): boolean {
  if (typeof sid !== "string" || !ownSessionId || sid !== ownSessionId) return false;
  if (!helperEnvelopeIsPlain(envelope)) return false;
  if (!update || typeof update !== "object" || Array.isArray(update)) return false;
  const u = update as Record<string, unknown>;
  if (!Object.keys(u).every((key) => REQUEST_SIDE_KEYS.has(key))) return false;
  if (typeof u.sessionUpdate !== "string" || !REQUEST_SIDE_UPDATES.has(u.sessionUpdate)) return false;
  // the start frame carries tool_call_id (and name); an argument continuation carries only tool_index (real fuigo 1.0.40). One of the two is required.
  if (u.tool_call_id !== undefined && (typeof u.tool_call_id !== "string" || u.tool_call_id.length < 1 || u.tool_call_id.length > 128 || !/^[^\u0000-\u001f\u007f-\u009f]+$/.test(u.tool_call_id))) return false;
  if (u.tool_call_id === undefined && !(typeof u.tool_index === "number" && Number.isSafeInteger(u.tool_index) && u.tool_index >= 0)) return false;
  // tool_call_delta_chunk (real fuigo 1.0.40): a START frame is exactly name, sessionUpdate, tool_call_id and tool_index; a CONTINUATION
  // carries arguments_delta and tool_index (tool_call_id optional). Any other combination marks.
  if (u.sessionUpdate === "tool_call_delta_chunk") {
    const have = Object.keys(u).sort().join(",");
    // q1024-fuigooutside: fuigo 1.0.49's start frame also carries an empty first argument fragment (only "" passes; D3h keeps a start with text marking)
    const start = have === "name,sessionUpdate,tool_call_id,tool_index" || (have === "arguments_delta,name,sessionUpdate,tool_call_id,tool_index" && u.arguments_delta === "");
    const continuation = u.arguments_delta !== undefined && u.tool_index !== undefined && Object.keys(u).every((key) => key === "arguments_delta" || key === "sessionUpdate" || key === "tool_index" || key === "tool_call_id");
    if (!start && !continuation) return false;
  }
  for (const key of ["name", "kind"]) if (u[key] !== undefined && !(typeof u[key] === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(u[key] as string))) return false;
  for (const key of ["arguments_delta", "delta", "arguments"]) if (u[key] !== undefined && typeof u[key] !== "string") return false;
  for (const key of ["tool_index", "index"]) if (u[key] !== undefined && !(typeof u[key] === "number" && Number.isSafeInteger(u[key]) && (u[key] as number) >= 0)) return false;
  return true;
}
/** q1024-fuigooutside: the engine's own session-state frames on the helper rail (real fuigo 1.0.49 frames, rig captures of
 *  q1024-forgetfuigo). Each is the engine telling the client about its own state, never a helper, a tool or text another party
 *  wrote, so it does not mark when every key is listed for its kind and every value has the listed shape. A non-empty hook, plugin
 *  or task list (project config or work), a config notice that is not one of the engine's fixed lines, another session, a
 *  non-plain envelope or any extra key marks as every other helper-rail frame does. */
const ENGINE_CONFIG_NOTICES: ReadonlySet<string> = new Set(["Folder trust is on. Reopen this session to use it."]);
const PLAIN_WORD = /^[A-Za-z0-9_.:-]{1,64}$/;
const ENGINE_STATE_FRAMES: Readonly<Record<string, Readonly<Record<string, (value: unknown) => boolean>>>> = {
  config_notice: { message: (v) => typeof v === "string" && ENGINE_CONFIG_NOTICES.has(v) },
  hooks_changed: { hooks: (v) => Array.isArray(v) && v.length === 0, project_trusted: (v) => typeof v === "boolean" },
  plugins_changed: { plugins: (v) => Array.isArray(v) && v.length === 0 },
  background_tasks: { tasks: (v) => Array.isArray(v) && v.length === 0 },
  model_changed: { model_id: (v) => typeof v === "string" && PLAIN_WORD.test(v), route: (v) => typeof v === "string" && /^[A-Za-z0-9 _.:-]{1,64}$/.test(v) },
  turn_started: { prompt_id: (v) => typeof v === "string" && PLAIN_ID.test(v), origin_prompt_id: (v) => v === null || (typeof v === "string" && PLAIN_ID.test(v)) },
  pending_interaction: { tool_call_id: (v) => typeof v === "string" && PLAIN_ID.test(v), kind: (v) => v === "permission" },
  interaction_resolved: { tool_call_id: (v) => typeof v === "string" && PLAIN_ID.test(v) },
};
export function helperRailEngineStateFrame(sid: unknown, update: unknown, envelope: unknown, ownSessionId: string | null | undefined): boolean {
  if (typeof sid !== "string" || !ownSessionId || sid !== ownSessionId) return false;
  if (!helperEnvelopeIsPlain(envelope)) return false;
  if (!update || typeof update !== "object" || Array.isArray(update)) return false;
  const u = update as Record<string, unknown>;
  const shape = typeof u.sessionUpdate === "string" && Object.hasOwn(ENGINE_STATE_FRAMES, u.sessionUpdate) ? ENGINE_STATE_FRAMES[u.sessionUpdate] : undefined;
  if (!shape) return false;
  return Object.entries(u).every(([key, value]) => key === "sessionUpdate" || (Object.hasOwn(shape, key) && shape[key]!(value)));
}
/** NL-WIN-1018 D3e: the held server_status decisions (ids the frames named while the driver's session id was unbound). Any number are
 *  held (no count cap, MAIN-RULING cause22-no-transport-caps); once the id binds, only the same id is clean; a frame that is not itself lifecycle metadata arriving while a decision is held
 *  and the id is still unbound is fail-closed (the caller marks). */
export function pendingStatusAction(held: readonly string[], bound: string | null): "wait" | "clean" | "mark" {
  if (held.length === 0) return "clean";
  if (!bound) return "wait";
  return held.every((sid) => sid === bound) ? "clean" : "mark";
}
export function frameMarksWhileHeld(method: unknown): boolean {
  return typeof method !== "string" || !(ACP_NON_TOOL_NOTIFICATIONS.has(method) || ACP_CONFIG_NOTIFICATIONS.has(method));
}
/** NL-WIN-1018 D3c diagnostic: why a sessions/changed frame was NOT exempt, value-free: list sizes, whether the driver's id is bound, the
 *  union of entry FIELD NAMES (names only, never values) and the first entry field or shape that failed. */
export function sessionsChangedWhy(params: unknown, ownSessionId: string | null | undefined, ownCwd?: string | null): string {
  if (!params || typeof params !== "object" || Array.isArray(params)) return "params=notobject";
  const p = params as Record<string, unknown>;
  const safe = (name: string) => (/^[A-Za-z_]{1,32}$/.test(name) ? name : "other");
  const lists = ["upserted", "removed"].map((key) => (Array.isArray(p[key]) ? (p[key] as unknown[]).length : -1));
  const names = new Set<string>();
  let bad = "none";
  for (const key of ["upserted", "removed"]) {
    const list = p[key];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (typeof entry === "string") { names.add("(string)"); if (!PLAIN_ID.test(entry) && bad === "none") bad = "id-not-plain"; continue; }
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) { if (bad === "none") bad = "entry-type"; continue; }
      const fields = entry as Record<string, unknown>;
      for (const name of Object.keys(fields)) {
        names.add(safe(name));
        const known = (SESSION_ID_FIELDS as readonly string[]).includes(name) || SESSION_BOOL_FIELDS.has(name) || SESSION_TIME_FIELDS.has(name) || SESSION_COUNT_FIELDS.has(name) || SESSION_OWN_TEXT_FIELDS.has(name) || SESSION_PINNED_FIELDS.has(name);
        if (!known && bad === "none") bad = `field:${safe(name)}`;
      }
      if (bad === "none" && !sessionEntryIsPlain(fields, ownSessionId, ownCwd)) bad = "entry-values";
    }
  }
  const extra = Object.keys(p).filter((key) => key !== "upserted" && key !== "removed" && key !== "_meta").map(safe).sort().join(",") || "none";
  return `upserted=${lists[0]} removed=${lists[1]} ownBound=${ownSessionId ? 1 : 0} entryFields=${[...names].sort().slice(0, 24).join(",") || "none"} firstBad=${bad} extraKeys=${extra}`;
}
export function acpConfigNotification(method: unknown, params: unknown, mountedServers: readonly string[] = [], ownSessionId?: string | null, ownCwd?: string | null): boolean {
  if (typeof method !== "string" || !ACP_CONFIG_NOTIFICATIONS.has(method)) return false;
  if (!params || typeof params !== "object" || Array.isArray(params)) return false;
  if (method === "_fuigo/sessions/changed") return sessionsChangedIsConfig(params as Record<string, unknown>, ownSessionId, ownCwd);
  if (method === "_fuigo/mcp/server_status") return mcpServerStatusIsConfig(params as Record<string, unknown>, new Set(mountedServers), ownSessionId);
  if (method === "_fuigo/session/prompt_complete") return promptCompleteIsConfig(params as Record<string, unknown>, ownSessionId);
  const keys = Object.keys(params as Record<string, unknown>);
  const list = (params as { mcpServers?: unknown }).mcpServers;
  // q1024-fuigooutside: Fuigo 1.0.49 adds its bookkeeping `_meta`; nothing else may ride with the empty list
  return keys.includes("mcpServers") && keys.every((key) => key === "mcpServers" || key === "_meta") && engineMetaIsPlain((params as { _meta?: unknown })._meta)
    && Array.isArray(list) && list.length === 0;
}
/** q1024-fuigooutside: `_fuigo/session/prompt_complete` (real fuigo 1.0.49 frame: keys _meta, agentResult, promptId, sessionId, stopReason) is the
 *  engine's own end-of-prompt receipt. Exempt only for this turn's own session, plain ids, a code-word stop reason and `agentResult: null`;
 *  an agent result (text another agent wrote) or any other key marks. */
function promptCompleteIsConfig(params: Record<string, unknown>, ownSessionId: string | null | undefined): boolean {
  const allowed = new Set(["_meta", "agentResult", "promptId", "sessionId", "stopReason"]);
  if (!Object.keys(params).every((key) => allowed.has(key)) || !engineMetaIsPlain(params._meta)) return false;
  if (typeof params.sessionId !== "string" || !ownSessionId || params.sessionId !== ownSessionId) return false;
  if (params.promptId !== undefined && !(typeof params.promptId === "string" && PLAIN_ID.test(params.promptId))) return false;
  if (params.stopReason !== undefined && !(typeof params.stopReason === "string" && /^[a-z_]{1,32}$/.test(params.stopReason))) return false;
  return params.agentResult === undefined || params.agentResult === null;
}
/** Astra r1 (6): the helper-rail updates that are not a helper or a tool (Fuigo and Grok Build's retry, response and turn
 *  boundaries). A subagent_* frame, a tool frame or any other kind on the helper rail marks `helper`. */
const ACP_HELPER_RAIL_NON_TOOL: ReadonlySet<string> = new Set(["retry_state", "response_completed", "turn_completed"]);

/** design-1022-grokwarm r2 B3 (ii): the CLOSED list of frames that may carry `_meta.promptId: null` and still not act
 *  (session status, never work). Everything else with a null id, an unknown kind, and every request counts as acting.
 *  `session/update` kinds are keyed by `sessionUpdate`; Fuigo's session-notification rail by its `sessionUpdate` or `kind`;
 *  the engine's own MCP-status and models notifications by method (the driver's configured names). */
export const PSCOPE_STATUS_KINDS: { readonly sessionUpdate: ReadonlySet<string>; readonly notificationKind: ReadonlySet<string> } = {
  // config_option_update is status only as the echo of Murage's own model/config set (MAIN-RULING D5 n4:24026, classifyPromptScope)
  sessionUpdate: new Set(["available_commands_update", "current_mode_update"]),
  notificationKind: new Set(["mcp_status", "models_updated"]),
};
const MODEL_CHANGE_METHODS: ReadonlySet<string> = new Set(["session/update", "_fuigo/session_notification", "_fuigo/session/update", "_x.ai/session_notification"]);
const PSCOPE_NOTIFICATION_METHODS = new Set(["_fuigo/session_notification", "fuigo/session_notification", "_x.ai/session_notification"]);
/** MAIN-RULING P15 REOPENED (n4:23776): the notifications the real Fuigo engine sends after a turn with no promptId (null or
 *  absent). Exact methods only: a prompt-scoped process reads them and does not retire for them; anything else without a
 *  promptId is still stale. */
const PSCOPE_ENGINE_IDLE_METHODS: ReadonlySet<string> = new Set(["_fuigo/queue/changed", "_fuigo/sessions/changed", "_fuigo/session_notification"]);
/** The session_notification kinds the real 1.0.51 engine sent with promptId null (frametap, q1026-acpwarm r45); any other kind
 *  (a subagent, a tool-call chunk, an unknown one) is not idle. background_tasks only with nothing running. */
const PSCOPE_ENGINE_IDLE_KINDS: ReadonlySet<string> = new Set(["config_notice", "hooks_changed", "plugins_changed", "session_summary_generated", "response_completed", "model_changed", "background_tasks"]);
const nothingRunning = (value: unknown): boolean => value === null || typeof value !== "object"
  || Object.values(value).every(v => !(Array.isArray(v) && v.length > 0) && !(typeof v === "number" && v > 0) && !(v !== null && typeof v === "object" && !Array.isArray(v) && !nothingRunning(v)));
export function pscopeEngineIdle(msg: any, current: ReadonlySet<string> = new Set()): boolean {
  if (msg?.id !== undefined || !PSCOPE_ENGINE_IDLE_METHODS.has(msg?.method) || carriesWork(msg)) return false;
  const meta = msg.params?._meta;
  const unscoped = meta === undefined || meta === null || (typeof meta === "object" && (meta.promptId === undefined || meta.promptId === null) && (meta.originPromptId === undefined || meta.originPromptId === null));
  if (!unscoped) return false;
  if (msg.method === "_fuigo/queue/changed") {
    // the engine's queue of this dispatch's own prompt (queued, running, drained); a prompt that is not this dispatch's is work
    const running = msg.params?.runningPromptId, entries = msg.params?.entries;
    return (running === undefined || running === null || (typeof running === "string" && current.has(running)))
      && (entries === undefined || (Array.isArray(entries) && entries.every((e: any) => typeof e?.id === "string" && current.has(e.id))));
  }
  if (msg.method === "_fuigo/session_notification") {
    const u = msg.params?.update;
    const kind = u?.sessionUpdate ?? u?.kind;
    // OPUS :24380 / ASTRA :24324 High 2: a hook or plugin list is idle only when absent or EMPTY (the helper-rail rule,
    // ENGINE_STATE_FRAMES); newly loaded project hooks or plugins are not the engine's idle state
    const emptyList = (key: "hooks" | "plugins") => u?.[key] === undefined || ENGINE_STATE_FRAMES[`${key}_changed`][key](u[key]);
    return typeof kind === "string" && PSCOPE_ENGINE_IDLE_KINDS.has(kind) && (kind !== "background_tasks" || nothingRunning(u))
      && (kind !== "hooks_changed" || emptyList("hooks")) && (kind !== "plugins_changed" || emptyList("plugins"));
  }
  return true;
}
/** design-1022-grokwarm r2 B1: the engine's initialize answer advertises prompt scope (Fuigo 1.0.48 A5). Never the driver name or a version. */
export function promptScopeAdvertised(initResult: unknown): boolean {
  return (initResult as { agentCapabilities?: { _meta?: Record<string, unknown> } } | null | undefined)?.agentCapabilities?._meta?.["fuigo/promptScope"] === 1;
}
/** MAIN-RULING P15 FLOOR (n4:22545): a kept Fuigo engine needs 1.0.51. 1.0.51 advertises no capability 1.0.50 lacks (their real
 *  initialize answers differ only in `_meta.agentVersion`), so the floor reads that version: below 1.0.51, missing or not
 *  plain x.y.z means not kept, and the turn runs cold as it does today. */
export function keptFuigoFloorMet(initResult: unknown): boolean {
  const version = (initResult as { _meta?: Record<string, unknown> } | null | undefined)?._meta?.agentVersion;
  const parts = typeof version === "string" && /^\d+\.\d+\.\d+$/.test(version) ? version.split(".").map(Number) : null;
  if (!parts) return false;
  const floor = [1, 0, 51];
  for (let i = 0; i < 3; i++) if (parts[i] !== floor[i]) return parts[i] > floor[i];
  return true;
}
export type PromptScopeVerdict = "current" | "status" | "stale";
/** design-1022-grokwarm r2 B3: classify one agent-to-client frame of a prompt-scoped process against the prompt ids this
 *  dispatch minted. (i) CURRENT: its promptId, or the originPromptId of an internal turn, is one of ours. (ii) STATUS: an
 *  explicit null on a kind in PSCOPE_STATUS_KINDS (or the engine's MCP-status / models method). (iii) STALE: anything else,
 *  a missing key included. Responses to Murage's own requests are not frames of the agent's work and are never classified. */
/** MAIN-RULING P15 D5 D6 (n4:24026): the two promptless frames that are status only after a check against this process.
 *  serverStatus: a `_fuigo/mcp/server_status` the config predicate (mcpServerStatusIsConfig) passes for a server in the session's
 *  config. configEcho: a config_option_update that echoes a set Murage itself sent to this process (session/set_config_option, or
 *  session/set_model for option `model`, the Fuigo row's own model pin). */
export type PromptScopeStatusChecks = { serverStatus?: (params: unknown) => boolean; configEcho?: (update: unknown) => boolean };
export function classifyPromptScope(msg: any, current: ReadonlySet<string>, statusMethods: ReadonlySet<string> = new Set(), checks: PromptScopeStatusChecks = {}): PromptScopeVerdict {
  const meta = msg?.params?._meta;
  const has = meta !== null && typeof meta === "object" && Object.prototype.hasOwnProperty.call(meta, "promptId");
  const promptId = has ? meta.promptId : undefined;
  const origin = meta !== null && typeof meta === "object" ? meta.originPromptId : undefined;
  const update = msg?.params?.update;
  // MAIN-RULING n4:24407 term (3): an echo that matches a pending set consumes it whatever promptId it carries
  const echoed = msg?.id === undefined && msg?.method === "session/update" && update?.sessionUpdate === "config_option_update" && checks.configEcho?.(update) === true;
  if ((typeof promptId === "string" && current.has(promptId)) || (typeof origin === "string" && current.has(origin))) return "current";
  // a status frame never carries work (ASTRA on 12860ac7bd: a tool call riding a status kind is stale)
  if (has && promptId === null && msg?.id === undefined && typeof msg?.method === "string" && !carriesWork(msg)) {
    if (statusMethods.has(msg.method)) return "status";
    if (msg.method === "_fuigo/mcp/server_status") return checks.serverStatus?.(msg.params) === true ? "status" : "stale";
    if (msg.method === "session/update" && update?.sessionUpdate === "config_option_update") return echoed ? "status" : "stale";
    if (msg.method === "session/update" && PSCOPE_STATUS_KINDS.sessionUpdate.has(update?.sessionUpdate)) return "status";
    if (PSCOPE_NOTIFICATION_METHODS.has(msg.method)) {
      const kind = update?.sessionUpdate ?? update?.kind ?? msg.params?.kind;
      if (PSCOPE_STATUS_KINDS.notificationKind.has(kind)) return "status";
    }
  }
  return "stale";
}

/** An engine that stamps its tools under a key of its own. Grok Build, the
 * code Fuigo is built from, stamps `_meta["x.ai/tool"]` with the namespace
 * `grok_build` where Fuigo stamps `_meta["fuigo/tool"]` with `fuigo_build`
 * (the same CanonicalToolMeta, read in both 1.0.x binaries). */
export interface AcpToolStamp {
  /** the `_meta` key this engine stamps its identity under */
  key: string;
  /** its own namespaces, said as the Fuigo namespaces every reader knows */
  namespaces: Readonly<Record<string, string>>;
}

/** One `_meta` object, restamped in place under `fuigo/tool`, so every reader
 * (acpStampedIdentity, the grant gate, the proposal turn) judges this
 * engine's stamp exactly as it judges Fuigo's. The engine's own key wins over
 * any `fuigo/tool` beside it. A stamp that is not an object is passed on as it
 * came, which every reader holds as unproven; only the engine's own
 * namespaces are renamed, so anything else stays as unproven as it was. */
function restampMeta(meta: unknown, stamp: AcpToolStamp): void {
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return;
  const body = meta as Record<string, unknown>;
  if (!Object.hasOwn(body, stamp.key)) return;
  const own = body[stamp.key];
  delete body[stamp.key];
  if (!own || typeof own !== "object" || Array.isArray(own)) { body["fuigo/tool"] = own; return; }
  const copy = { ...(own as Record<string, unknown>) };
  if (typeof copy.namespace === "string" && Object.hasOwn(stamp.namespaces, copy.namespace)) copy.namespace = stamp.namespaces[copy.namespace];
  body["fuigo/tool"] = copy;
}

/** Restamp the two places an ACP frame carries a tool identity: a permission
 * ask's `params.toolCall._meta` and a session update's `params.update._meta`. */
export function acpRestampFrame(msg: unknown, stamp: AcpToolStamp | undefined): void {
  if (!stamp || !msg || typeof msg !== "object") return;
  const params = (msg as { params?: unknown }).params;
  if (!params || typeof params !== "object") return;
  const { toolCall, update } = params as { toolCall?: { _meta?: unknown }; update?: { _meta?: unknown } };
  if (toolCall && typeof toolCall === "object") restampMeta(toolCall._meta, stamp);
  if (update && typeof update === "object") restampMeta(update._meta, stamp);
}

/** The files an ACP permission request names, for the own-workspace check.
 *
 * A bot's writes inside its OWN managed folders no longer ask, but only
 * the Claude driver reported the paths, so every ACP engine — including the
 * bundled Fuigo the Chief of Staff runs on — still raised all three cards and
 * still stalled an unattended routine. This is the same fact, read off the
 * ACP wire.
 *
 * Two sources, and BOTH must be readable or this answers undefined:
 *   - `locations`, the protocol's own "files this call touches";
 *   - `rawInput`, the engine's structured tool input, via the same reader the
 *     Claude driver uses.
 * The union is returned, never one in preference to the other, so a call that
 * names an innocent path in one place and an escaping path in the other is
 * judged on both. `undefined` means "a shape this cannot read", and every
 * caller treats that as "ask" — never as "allow". */
/** The shell form an ACP engine's commands are checked under (Rule 74d): the platform's own, like Codex's. */
const acpShellForm: readonly string[] = process.platform === "win32" ? ["powershell.exe", "-NoProfile", "-Command"] : [process.env.SHELL || "/bin/sh", "-c"];
/** 1.0.4 F1: the dialect that form runs command text in; the gates read every ACP engine's command in it. */
const acpCommandShell = shellDialectOf(acpShellForm);

const isPlainInput = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

/** Rules 2, 55: the first source of an ACP call that is present but malformed, by name: a `rawInput` that is not an object, or
 *  `locations` that are not a list of `{path: string}`. Such a call is unread as a whole, never read on its other source. */
export function acpMalformedSource(toolCall: { locations?: unknown; rawInput?: unknown }): string | undefined {
  if (toolCall.rawInput !== undefined && !isPlainInput(toolCall.rawInput)) return "rawInput";
  const { locations } = toolCall;
  if (locations !== undefined) {
    if (!Array.isArray(locations)) return "locations";
    for (const entry of locations) {
      if (!isPlainInput(entry) || typeof entry.path !== "string" || !entry.path) return "locations";
    }
  }
  return undefined;
}

/** ISSUE-PERMS-1010 B: a call stamped codex/apply_patch and filed as an edit, with the patch's destinations
 *  (parseApplyPatch, the Codex driver's one reader) appended to `locations`. Any other call comes back as it was. */
export function acpApplyPatchCall(toolCall: any, kind: string): { toolCall: any; unread: boolean } {
  const stamp = acpStampedIdentity(toolCall);
  if (kind !== "edit" || stamp?.namespace !== "codex" || stamp.name !== "apply_patch") return { toolCall, unread: false };
  const raw = isPlainInput(toolCall.rawInput) ? toolCall.rawInput : undefined;
  const parsed = parseApplyPatch(raw?.patch);
  if (!parsed || (toolCall.locations !== undefined && !Array.isArray(toolCall.locations))) return { toolCall, unread: true };
  const locations = [...(toolCall.locations ?? []), ...parsed.destinations.map((path) => ({ path }))];
  return { toolCall: { ...toolCall, locations }, unread: false };
}

export function acpToolFilePaths(toolCall: { locations?: unknown; rawInput?: unknown }): string[] | undefined {
  const paths: string[] = [];
  const { locations } = toolCall;
  if (locations !== undefined) {
    // Present but not a non-empty array of `{path: string}` is a shape this
    // does not understand, and the entry it could not read is precisely the
    // one that would escape.
    if (!Array.isArray(locations) || locations.length === 0) return undefined;
    for (const entry of locations) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined;
      const path = (entry as { path?: unknown }).path;
      if (typeof path !== "string" || !path) return undefined;
      paths.push(path);
    }
  }
  if (toolCall.rawInput !== undefined) {
    const fromInput = toolFilePaths(toolCall.rawInput);
    // `toolFilePaths` answers undefined both for "names no path" and for "a
    // path key it could not read". Only the second is dangerous, and it is
    // the one where a path key is actually present.
    if (fromInput === undefined) {
      const input = toolCall.rawInput;
      const named = Boolean(input) && typeof input === "object" && !Array.isArray(input)
        && ["file_path", "filePath", "notebook_path", "notebookPath", "path"].some(key => key in (input as Record<string, unknown>));
      if (named) return undefined;
    } else paths.push(...fromInput);
  }
  return paths.length ? paths : undefined;
}

/** The HTTP status a Fuigo retry notice names: a numeric status field, or the status the engine writes at the start of its reason
 *  ("API error (status 402 ...)", "429 Too Many Requests: ..."). Never the JSON-RPC code. Read only to hand the Cloud home's classifier. */
function retryNoticeStatus(notice: unknown): number | undefined {
  if (!notice || typeof notice !== "object") return undefined;
  const evidence = refusalHttpStatus(notice);
  if (evidence !== undefined) return evidence;
  const record = notice as Record<string, unknown>;
  for (const key of ["http_status", "httpStatus", "status", "status_code"]) {
    const value = record[key];
    if (typeof value === "number" && value >= 400 && value <= 599) return value;
    if (typeof value === "string" && /^[45]\d{2}$/.test(value)) return Number(value);
  }
  for (const key of ["reason", "error", "message", "detail"]) {
    const value = record[key];
    const match = typeof value === "string" ? /(?:^|\b(?:status|HTTP)\s)([45]\d{2})\b/.exec(value.slice(0, 400)) : null;
    if (match) return Number(match[1]);
  }
  return undefined;
}
/** On a Cloud home, the line Cloud's classifier gives for a Fuigo retry notice (a 402, 401 or 403 from the router); null off a home, and for every
 *  429 (free cap, hourly, hold, busy), which 1.0.19's gateway cards keep. */
export function cloudRetryNoticeRefusal(notice: unknown, options: { owned: boolean; fromRouter: boolean }): ReturnType<typeof classifyCloudFluxRefusal> {
  if (process.env.MURAGE_CLOUD_ROLE !== "home") return null;
  return classifyCloudFluxRefusal({ status: retryNoticeStatus(notice), body: notice, headers: retryNoticeHeaders(notice) }, options);
}
/** The response headers a retry notice carries, when it carries any: a headers record, or the Flux hold header written into its text. */
function retryNoticeHeaders(notice: unknown): Record<string, string> | undefined {
  if (!notice || typeof notice !== "object") return undefined;
  const record = notice as Record<string, unknown>;
  const given = record.headers ?? record.response_headers;
  if (given && typeof given === "object") return given as Record<string, string>;
  for (const key of ["reason", "error", "message", "detail"]) {
    const value = record[key];
    const match = typeof value === "string" ? /x-flux-hold-reason["']?\s*[:=]\s*["']?([A-Za-z0-9_-]{1,64})/i.exec(value.slice(0, 2000)) : null;
    if (match) return { "x-flux-hold-reason": match[1]! };
  }
  return undefined;
}

/** Some ACP providers wrap actionable billing failures in "Internal error".
 * Classify only the observed shape; never copy nested provider data or URLs
 * into the transcript, where they may contain credentials or request text. */
export function acpRpcErrorMessage(error: { message?: unknown; data?: unknown }, owned = false): string {
  const info = classifyProviderError(error);
  if (process.env.MURAGE_CLOUD_ROLE === "home") {
    // Model-credits refusals on a Cloud home are worded by us from the raw answer; the router's own text never reaches the customer.
    const refusal = classifyFluxRefusalFromRpcError(error, { fromRouter: isFluxRouterRejection(error), owned });
    if (refusal) { reportFluxRefusal(refusal); return refusal.message; }
  }
  return acpRpcErrorMessageUnclassified(error, info);
}

/** True when `acpRpcErrorMessage` worded this error from a Cloud credits refusal (its message is then final customer copy). */
export function acpIsFluxRefusal(error: { message?: unknown; data?: unknown }, owned = false): boolean {
  if (process.env.MURAGE_CLOUD_ROLE !== "home") return false;
  return classifyFluxRefusalFromRpcError(error, { fromRouter: isFluxRouterRejection(error), owned }) !== null;
}

function acpRpcErrorMessageUnclassified(error: { message?: unknown; data?: unknown }, info: ReturnType<typeof classifyProviderError>): string {
  if (info?.kind === "payment") return "Your AI service said payment or account access is needed. Check billing and access with your AI service, then try again.";
  // A ceiling the account reached, not a balance it spent. Saying "add
  // credits" here would be advice the provider itself contradicts.
  if (info?.kind === "spend-cap") {
    return info.provider === "flux-router"
      ? "Your Flux Router account has reached its monthly spending limit. Adding credit will not lift it; ask Flux Router to raise it, or pick another AI."
      : "This account has reached its monthly spending limit with your AI service. Adding credit will not lift it: ask them to raise it, or pick another AI.";
  }
  if (info?.kind === "credits") {
    if (info.provider === "flux-router") {
      return "Flux Router is out of credits. Add credits in Flux Router, then try again, or pick another AI in Settings.";
    }
    return "Your AI service says the account is out of credit. Add credit with your AI service, then try again, or pick another AI.";
  }
  if (reasoningOnlyData(error.data)) return "The model returned reasoning without a visible answer. No reply was produced.";
  // "Request failed." is the generic line the error card already recognises.
  return typeof error.message === "string" && error.message ? error.message : "Request failed.";
}

/** C0/C1 controls, zero-width characters and bidi overrides: none belongs in one line of error text. */
// eslint-disable-next-line no-control-regex -- matching them is the point
const INVISIBLE_CONTROLS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]+/g;
/** Locators that can carry a credential. A scheme is not what makes one
 * dangerous: engines write `host/path?api_key=…` and `user:pass@host` as
 * readily as an https:// URL, and the transcript must hold neither.
 *
 * Each form is deliberately narrow, because "a dot and a slash" describes a
 * source path at least as often as a host and replacing real diagnostic prose
 * with "[link removed]" makes an error less useful: `src/core.ts:93/foo`, a
 * `retry:2@worker` pair and a sentence ending in `config.json?` all survive.
 *
 * Each entry is the rule and what replaces its match. The rules run on
 * REDACTED text (see `acpEngineErrorText`) whose masks have been made into
 * single tokens, so a `?key=«redacted 8 chars»` is one `\S+` to them, and
 * their input is bounded only by ENGINE_FRAME_MAX_BYTES (32 MiB). So each
 * has to be linear in that input, and each is clocked on its own, on every
 * hostile shape, in acp.test.ts — no rule here is called linear on the
 * strength of how it reads. Round 10 called four of them linear "as
 * written" and two were not: the user:pass@ rule's token class was wider
 * than its lookbehind, so a run of `%`, `~` or `+` was a start position at
 * every character (2.2 s of CPU at 64 KiB, measured, and 40 s at 256 KiB);
 * the host?query rule retried `\S*=` from every `?` after a path (1.9 s at
 * 64 KiB of `host.com/?????…`) and, with only that fixed by ending the path
 * at the first `?`, still scanned to the end of the word from every `/` or
 * `?` a dotted host followed (967 ms at 64 KiB and 3.0 s at 128 KiB of
 * `ab.cd/ab.cd/…`; 1.8 s at 128 KiB of `?ab.cd/?ab.cd/…`).
 * Four of the five are now in the sparse-start form redact.ts uses: a match
 * may begin only where a run of the rule's own characters begins (the
 * user:pass@ rule also at the first `~`, `%` or `+` after an `@host`, for
 * the authority that directly follows another — its comment says why that
 * is still one candidate per run); a lookahead there decides once per run
 * whether anything in it can match; and a lazy group walks to the position
 * the round-10 rule matched at, which is re-emitted in front of the marker.
 * The test that each removes exactly the spans its round-10 form removed is
 * in acp.test.ts. */
/** An IP-literal authority: a dotted IPv4 quad or a bracketed IPv6. Neither
 * ends in an alphabetic TLD, so the dotted-host rules below cannot see one —
 * and a self-hosted engine (Ollama, vLLM, LM Studio on a LAN address) is
 * addressed exactly this way, which makes it where a credential in an
 * authority actually shows up. */
const IP_HOST = String.raw`(?:\d{1,3}(?:\.\d{1,3}){3}|\[[0-9a-f:]{2,45}\])`;
/** What may follow a `user:pass@`: a dotted or IP-literal host, with or
 * without a port and a path, or any host with a path. */
const AUTHORITY_HOST = String.raw`(?:(?:[a-z0-9-]+\.)+[a-z]{2,24}(?::\d{1,5})?(?:[/?]\S*)?|${IP_HOST}(?::\d{1,5})?(?:[/?]\S*)?|[a-z0-9-]+(?::\d{1,5})?[/?]\S*)`;
export const LOCATORS: readonly (readonly [RegExp, string])[] = [
  // scheme://… — as `\b[a-z][a-z0-9+.-]*:\/\/\S+`, which is what this rule
  // matches, but that form is quadratic: on `a.a.a.a…` every other position
  // is a `\b`, and from each the engine walks the dotted run to its end
  // looking for `://` and backtracks over it. Round 9 measured it at 4.3 s
  // for 128 KiB and 312 s for 1 MiB. This form may start only where a run of
  // scheme characters begins; the lookahead asks once per run whether it is
  // followed by `://` and something; and the lazy group walks to the first
  // `\b`+letter in the run — exactly where the original started — and is
  // put back in front of the marker. The test that round 9's rule and this
  // one remove the same spans is in acp.test.ts.
  [/(?<![a-z0-9+.-])(?=[a-z0-9+.-]*:\/\/\S)([a-z0-9+.-]*?)\b(?:[a-z][a-z0-9+.-]*:\/\/\S+)/gi, "$1[link removed]"],
  // user:pass@ authority, before a dotted or IP-literal host, or before any
  // host with a path. An IP literal needs no path: nothing else is shaped
  // like a dotted quad, so `retry:2@worker` and `attempt:3@10` still survive.
  //
  // As round 10 wrote it: `(?<![\w.@-])[\w.~%+-]+:[^\s:@/\\]+@HOST`. The
  // token class holds `~`, `%` and `+` and the lookbehind does not, so in a
  // run of them every character was a start and each start rescanned the
  // run to its end. This form starts only where a run of token characters
  // begins, asks once whether the run ends in `:pass@HOST`, and walks — the
  // lazy group, under the round-10 lookbehind — to the first character
  // round 10 could start at, which is the run's start unless an `@`
  // precedes it (`x@~u:p@h.io` starts at `u`, as before). Widening the
  // lookbehind alone would have left that shape unmasked.
  //
  // Round 11 started ONLY there, and that was not round 10 either. A match
  // ends where its host does, and a host with no path ends in a letter or a
  // digit, so when a second authority follows the first with one token
  // character between them — `u:p@h.io~v:q@k.io`, `u:p@10.0.0.1+v:q@k.io`,
  // `u:p@h.io:81%v:q@k.io/path` — the scan resumes inside the run `h.io~v`,
  // whose start the first match consumed, and the start round 10 took at
  // `v` (after a `~`) was never tried: the second password reached the card.
  // The second alternative of the start is that position — after a `~`, `%`
  // or `+` from which a walk back over host and token characters (`[\w.:\[\]-]`
  // is what a pathless host and the rest of its run are spelled in) reaches
  // an `@`: the first such character after an `@host`. Any position round 10
  // could start at can be added here without changing a match, because the
  // lazy group is empty there and what follows it is round 10's own body;
  // what the walk-back buys is the clock. It cannot cross a `~`, `%` or `+`,
  // so each of them is walked over by one candidate at most, at most one
  // candidate per run reaches an `@`, and only that one pays for the
  // lookahead. Equivalence (0 diffs over 147 787 shapes, adjacent
  // authorities behind every printable separator among them) and the clock
  // are both in acp.test.ts.
  [new RegExp(
    String.raw`(?:(?<![\w.~%+-])|(?<=@[\w.:\[\]-]*[~%+]))(?=[\w.~%+-]*:[^\s:@/\\]+@${AUTHORITY_HOST})([\w.~%+-]*?)(?<![\w.@-])[\w.~%+-]+:[^\s:@/\\]+@${AUTHORITY_HOST}`,
    "gi",
  ), "$1[link removed]"],
  // sub.domain.tld[:port]/path — three or more labels name a host, not a file.
  // As written: its `\S*` is last, so nothing is retried behind it, and a
  // start inside a dotted run is refused by the lookbehind.
  [/(?<![\w.@-])(?:[a-z0-9-]+\.){2,}[a-z]{2,24}(?::\d{1,5})?[/?]\S*/gi, "[link removed]"],
  // host[:port][/path]?key=value — a query that names a value can carry one.
  //
  // As round 10 wrote it: `(?<![\w.@-])HOST(?:\/\S*)?\?\S*=\S*`, which
  // retried `\S*=` from every `?` the path held, and — the path ended at
  // the first `?` — still scanned to the end of the word from every `/` a
  // dotted host followed. A match here always runs to the end of the word,
  // so a word holds at most one, at the FIRST position round 10 matched at:
  // the first dotted host (with its port) that a `/` or `?` follows. If the
  // query after that one has no `=`, no later one in the word has either,
  // because the first `?` after a later start is the same `?` or one after
  // it. So: start at a word, find that host in a lookahead (its lazy walk
  // costs each start at most its own host; the lookahead is atomic, so a
  // failed query is not retried from the next host), re-emit the prefix and
  // host, and ask the query question once.
  [/(?<!\S)(?=(\S*?)(?<![\w.@-])((?:[a-z0-9-]+\.)+[a-z]{2,24}(?::\d{1,5})?)(?=[/?]))\1\2(?:\/[^\s?]*)?\?[^\s=]*=\S*/gi, "$1[link removed]"],
  // The same query, on a host the rule above cannot recognise: an IP literal
  // or a single dotless label (`localhost:11434/api/chat?key=…`). The query
  // is what makes it dangerous, so a bare address with no query still reads.
  //
  // The host half is anchored as tightly as every other rule here: a dotless
  // label only names a host when it carries a port or a path, because
  // `mode?retry=true` is how an engine writes about its own settings and
  // blanking that prose is the cost this file keeps paying. A credential in a
  // query on a bare label (`localhost?key=…`) is still masked by
  // `redactSecretsInText`'s query-position rule, which does not need a host.
  //
  // Same construction as the rule above, for the same reason (`ab/?ab/?…`
  // was a start at every `ab`, each scanning to the end of the word). The
  // three host alternatives spell out what round 10's nesting allowed after
  // each: an IP literal with or without a port before `/` or `?`; a label,
  // with or without a port, before `/`; a label with a port before `?`.
  [new RegExp(
    String.raw`(?<!\S)(?=(\S*?)(?<![\w.@-])(${IP_HOST}(?::\d{1,5})?(?=[/?])|[a-z0-9-]{2,}(?::\d{1,5})?(?=\/)|[a-z0-9-]{2,}:\d{1,5}(?=\?)))\1\2(?:\/[^\s?]*)?\?[^\s=]*=\S*`,
    "gi",
  ), "$1[link removed]"],
];
/** Where a JSON object or array (a provider response body) starts, truncated or not. */
const JSON_START = /[{[]\s*["{[]/;

/** How `acpEngineErrorText` treats the two shapes its callers disagree
 * about. The defaults are what an engine's own error message needs; the
 * engine-exit path, which quotes a crash's stderr, asks for the others. */
type EngineTextOptions = {
  /** `cut` (default) ends the text where a JSON body starts: an `error.data`
   * message that runs into a provider response must not spill it onto the
   * card. `keep` is what the exit path asks for — see `acpEngineExitStderrText`. */
  json?: "cut" | "keep";
  /** Which end of a text longer than the display budget survives. `head`
   * (default) is how a sentence is read: an engine's error message says what
   * it has to say first. `tail` is how a crash log is read: the fatal line is
   * the LAST one, and everything above it is the run-up. */
  keep?: "head" | "tail";
};

/** What the sanitiser puts in a locator's place, and the mask
 * `redactSecretsInText` leaves behind: neither says anything about the
 * failure on its own. */
const SUBSTITUTIONS = /\[link removed\]|«redacted \d+ chars»/g;
/** The mask `redactSecretsInText` leaves, and the same mask with its spaces
 * turned to hyphens for the locator pass, so a masked value inside a
 * locator (`?key=«redacted 8 chars»`) is one token to `\S+` and the whole
 * locator goes, rather than "[link removed] 8 chars»". */
const MASK = /«redacted (\d+) chars»/g;
const MASK_TOKEN = /«redacted-(\d+)-chars»/g;

/** Whether a sanitised line still tells the reader something. Everything can
 * be consumed on the way through — 300 full stops are cut to the length cap
 * and then stripped as trailing punctuation, a message that is only a link
 * becomes only the marker — and a card showing "…" or "[link removed]" says
 * less than the JSON-RPC message it replaced. Punctuation and whitespace
 * around the markers do not count; letters, digits and symbols (an engine
 * that answers in emoji is still answering) do. */
function carriesInformation(text: string): boolean {
  return /[^\s\p{P}]/u.test(text.replace(SUBSTITUTIONS, " "));
}

/** Cut at a UTF-16 index without splitting a surrogate pair: half a pair
 * renders as a replacement glyph, so an unbroken astral token is cut before
 * the character rather than through it. `keep` says which end is kept: the
 * first `limit` units, or the last. */
function cutCodePoints(text: string, limit: number, keep: "head" | "tail" = "head"): string {
  if (text.length <= limit) return text;
  if (keep === "head") {
    const lead = text.charCodeAt(limit - 1);
    return text.slice(0, lead >= 0xd800 && lead <= 0xdbff ? limit - 1 : limit);
  }
  const start = text.length - limit;
  const trail = text.charCodeAt(start);
  return text.slice(trail >= 0xdc00 && trail <= 0xdfff ? start + 1 : start);
}

/** Fuigo (1.0.30+) refuses session/load while another process holds the session: JSON-RPC -32603 (generic, so
 * not keyed on) with data.error_kind "session_unavailable". Callers apply this to the Fuigo provider only; the
 * text form is the narrow fallback for the message Fuigo shows. */
function sessionOpenElsewhere(error: unknown): boolean {
  const e = (error && typeof error === "object" ? error : {}) as { message?: unknown; data?: unknown };
  const data = e.data && typeof e.data === "object" ? (e.data as { error_kind?: unknown; message?: unknown }) : {};
  if (data.error_kind === "session_unavailable") return true;
  return [e.message, data.message].some((text) => typeof text === "string" && /open in another Fuigo (window|process)/i.test(text));
}
/** How long the lock retry backs off when the first load after the old child's exit still finds the session held. */
const SESSION_LOCK_BACKOFF_MS = 3_000;
/** Whether a session/load rejection is a refusal to surface rather than a
 * missing session to replace. `classifyError` is the engine's own reading of
 * a sign-in failure; -32602 is JSON-RPC invalid params, except OpenCode's
 * ACPSessionNotFoundError, which is invalid params carrying only the
 * rejected session id. */
function loadRefusal(error: unknown, cursor: string, classify?: (error: unknown) => string | undefined): boolean {
  const kind = classify?.(error);
  if (kind === "invalid_credentials" || kind === "inactive_subscription") return true;
  const { code, data } = (error && typeof error === "object" ? error : {}) as { code?: unknown; data?: unknown };
  if (code !== -32602) return false;
  const missingSession = data !== null && typeof data === "object" && !Array.isArray(data)
    && Object.keys(data).length === 1 && (data as { sessionId?: unknown }).sessionId === cursor;
  return !missingSession && !namesMissingSession(error) && namesParam(error);
}

/** A -32602 whose own words point at a model or setting (not the cursor): a refusal to show, not a session to replace. */
function namesParam(error: unknown): boolean {
  const { message, data } = (error && typeof error === "object" ? error : {}) as { message?: unknown; data?: unknown };
  const detail = data && typeof data === "object" && !Array.isArray(data) ? (data as { message?: unknown; details?: unknown; detail?: unknown }) : {};
  const text = [message, detail.message, detail.details, detail.detail, typeof data === "string" ? data : ""].filter((part): part is string => typeof part === "string").join(" ").slice(0, 2_000);
  return /\b(model|mode|config|option|setting|provider|api key|effort)\b/i.test(text);
}

/** A -32602 whose own words say the SESSION is what is missing (not a model or config param): an engine's other spelling of a gone session. */
function namesMissingSession(error: unknown): boolean {
  const { message, data } = (error && typeof error === "object" ? error : {}) as { message?: unknown; data?: unknown };
  const detail = data && typeof data === "object" && !Array.isArray(data) ? (data as { message?: unknown; details?: unknown; detail?: unknown }) : {};
  const text = [message, detail.message, detail.details, detail.detail, typeof data === "string" ? data : ""].filter((part): part is string => typeof part === "string").join(" ").slice(0, 2_000);
  return /\b(session|conversation|thread)\b/i.test(text) && /(not found|no such|unknown|missing|does not exist|doesn't exist|no longer|expired|could not (?:find|be found)|cannot (?:find|be found)|not exist)/i.test(text);
}

/** The engine's own explanation of a failed request: Fuigo 1.0.18 sends
 * `error.data` as `{ message, error_kind }`, Fuigo <=1.0.17 as a plain string,
 * OpenCode as `{ details }` and some vendors as `{ error: { message } }`.
 * Made safe for one line of transcript text: terminal escapes and controls,
 * any JSON body, links and credential-shaped values are removed, whitespace
 * collapses and the length is capped. Any other shape yields nothing.
 *
 * ORDER IS THE SAFETY ARGUMENT, and it is the shipped 0.1.53's: redact the
 * WHOLE text first, cut afterwards. Nothing here — no character, token, line
 * or boundary cut, and no window in front of this function — runs on
 * unredacted text. That is the only rule under which every redaction rule
 * still matches, and it is not a matter of keeping the head or cutting on
 * whitespace: PEM_BLOCK is anchored at BOTH ends, so a cut that keeps
 * `-----BEGIN PRIVATE KEY-----` and drops `-----END PRIVATE KEY-----` leaves
 * a rule that no longer matches and a key that reaches the card, whichever
 * end was kept and wherever the cut landed. Rounds 7, 8 and 9 each shipped a
 * cut that was safe for the rule in front of it and unsafe for that one.
 *
 * What makes "no cut" affordable is that every regex on this path is linear
 * in its input: the locator rules above, and `redactSecretsInText`'s rules,
 * three of which were rewritten for it (server/redact.ts). The input is an
 * engine's error text off a frame bounded only by ENGINE_FRAME_MAX_BYTES
 * (32 MiB), sanitised synchronously on the server's single event loop, and
 * measured (CPU time, the clock in acp.test.ts) at 1-16 ms for 64 KiB,
 * 2-10 ms for 128 KiB and 9-75 ms for 1 MiB of each shape that makes a
 * backtracking engine rescan — dotted, hyphenated, `eyJ-` and header-only
 * runs and a mix of them. Round 8's unbounded pipeline took 4.3 s and 312 s
 * on the first of those at 128 KiB and 1 MiB.
 *
 * The cuts that remain both run on redacted text. The JSON cut ends the text
 * at an ASCII brace or bracket; the display cut lands on a word boundary or,
 * failing one, on a code-point boundary (`cutCodePoints`), so no surrogate
 * pair is split. The display cut cannot leave nothing where the engine wrote
 * something: when the end it keeps is only punctuation (a progress bar of
 * `#` before a crash), the floor below cuts that run instead and keeps the
 * text that carries the information, from the same end. The JSON cut can —
 * a message that is only a JSON body yields nothing — and that is the
 * point of it. */
export function acpEngineErrorText(data: unknown, options: EngineTextOptions = {}): string | undefined {
  // Named text fields only, never a response body or config dump (upstream
  // c61d7c86).
  const record = data && typeof data === "object" && !Array.isArray(data)
    ? data as { message?: unknown; details?: unknown; error?: { message?: unknown } }
    : undefined;
  const raw = typeof data === "string"
    ? data
    : typeof record?.message === "string" ? record.message
      : typeof record?.details === "string" ? record.details
        : record?.error && typeof record.error === "object" ? record.error.message : undefined;
  if (typeof raw !== "string") return undefined;
  const keep = options.keep ?? "head";
  return fitEngineText(maskedEngineText(raw, options.json), keep);
}

/** A masked line inside the card's length, kept from the asked end. */
function fitEngineText(text: string, keep: "head" | "tail"): string | undefined {
  if (!carriesInformation(text)) return undefined;
  if (text.length <= ERROR_MESSAGE_MAX) return text;
  // One character of the budget belongs to the ellipsis. Prefer a word
  // boundary inside it, so the visible message ends (or begins) on a word
  // rather than wherever the transcript's own cut happened to land. Half a
  // budget is the most either end will give up looking for one.
  const limit = ERROR_MESSAGE_MAX - 1;
  if (keep === "tail") {
    const line = `…${cutTail(text, limit).replace(/^[\s.,;:!?\-–—]+/, "")}`;
    if (carriesInformation(line)) return line;
    // The floor. The kept end was only punctuation — a progress bar of `#`,
    // `.` or `-` is ordinary stderr before a crash — and the reason is in
    // front of it. Cut the run instead, and keep the tail of what is left,
    // which ends on a character that says something by construction; a
    // second ellipsis marks the run that was cut.
    const body = text.slice(0, informativeEnd(text));
    return body.length <= limit ? `${body}…` : `…${cutTail(body, limit - 1).replace(/^[\s.,;:!?\-–—]+/, "")}…`;
  }
  const line = `${cutHead(text, limit).replace(/[\s.,;:!?\-–—]+$/, "")}…`;
  if (carriesInformation(line)) return line;
  const body = text.slice(informativeStart(text));
  return body.length <= limit ? `…${body}` : `…${cutHead(body, limit - 1).replace(/[\s.,;:!?\-–—]+$/, "")}…`;
}

/** An engine's raw text as one masked line, before any display cut. */
function maskedEngineText(raw: string, json: EngineTextOptions["json"]): string {
  let text = redactSecretsInText(stripVTControlCharacters(raw).replace(INVISIBLE_CONTROLS, " "));
  const cut = json === "keep" ? -1 : text.search(JSON_START);
  if (cut >= 0) text = text.slice(0, cut);
  text = text.replace(MASK, "«redacted-$1-chars»");
  for (const [locator, replacement] of LOCATORS) text = text.replace(locator, replacement);
  // The trailing-punctuation trim is found from the run's own start (the
  // lookbehind), as `informativeEnd` finds its run: anchored at `$` alone,
  // `[…]+$` was tried from every character of a run that did not reach the
  // end and walked to the end of the run each time — 1.9 s of CPU for 64 KiB
  // of `:` before one word (round 12, measured), on the error-data path
  // whose input is the engine frame.
  return text.replace(MASK_TOKEN, "«redacted $1 chars»").replace(/\s+/g, " ").replace(/(?<![\s:;,\-–—])[\s:;,\-–—]+$/, "").trim();
}

/** The last `limit` characters of `text`, from a word boundary inside the
 * second half of them when there is one. */
function cutTail(text: string, limit: number): string {
  const start = text.length - limit;
  const boundary = text.indexOf(" ", start - 1);
  return boundary >= 0 && boundary < text.length - limit / 2 ? text.slice(boundary + 1) : cutCodePoints(text, limit, "tail");
}

/** The first `limit` characters of `text`, to a word boundary inside the
 * second half of them when there is one. */
function cutHead(text: string, limit: number): string {
  const boundary = text[limit] === " " ? limit : text.lastIndexOf(" ", limit);
  return boundary > limit / 2 ? text.slice(0, boundary) : cutCodePoints(text, limit);
}

/** Where the information in `text` ends: the index past its last character
 * that is not whitespace, punctuation or part of a sanitiser marker — the
 * same notion `carriesInformation` uses. The trailing run is found from its
 * own start only (the lookbehind), so a long run of punctuation that is not
 * at the end is scanned once, not from every character in it. */
function informativeEnd(text: string): number {
  const blanked = text.replace(SUBSTITUTIONS, (marker) => " ".repeat(marker.length));
  const tail = /(?<![\s\p{P}])[\s\p{P}]+$/u.exec(blanked);
  return tail ? tail.index : blanked.length;
}

/** Where the information in `text` begins: the index of its first character
 * that is not whitespace, punctuation or part of a sanitiser marker. */
function informativeStart(text: string): number {
  const blanked = text.replace(SUBSTITUTIONS, (marker) => " ".repeat(marker.length));
  return /^[\s\p{P}]+/u.exec(blanked)?.[0].length ?? 0;
}

/** The reason quoted on the `closed (exit code N) before it finished its reply` line:
 * the failed engine's bounded stderr capture, prepared before redaction
 * by `acpEngineStderrCapture`, sanitised as the
 * engine's `error.data` and JSON-RPC `error.message` are, and quoted from
 * its END, because the last lines of a crash are the ones worth quoting.
 *
 * No window is taken in front of the sanitiser, for the reason
 * `acpEngineErrorText` gives: rounds 6-9 took the last 2 KiB of the ring on
 * a line boundary first, and a private key longer than that lost its
 * `-----BEGIN` line, stopped matching PEM_BLOCK, and reached the card.
 *
 * The driver passes its bounded capture through `acpEngineStderrCapture`
 * first. It retains the stream's beginning so a PEM header cannot scroll
 * out before redaction, closes an unfinished PEM only for masking, and
 * explicitly marks any omitted suffix. No headerless raw ring is passed here.
 *
 * The text is stripped of terminal escapes ONCE, inside `acpEngineErrorText`.
 * Rounds 6-10 stripped it here as well, and `stripVTControlCharacters` is
 * not idempotent: a lone ESC that the first pass leaves is consumed together
 * with the character after it by the second, when that character is one of
 * `[\dA-PR-TZcf-nq-uy=><~]` — which covers `t`, `s`, `A`, `g`, `h` and `n`
 * — so `ESC ESC[0mtoken=…` reached redaction as `oken=…`, a name no rule
 * knows, and the value was printed. Redaction depends on the strip being a
 * strip and not a cut; one pass is one.
 *
 * The JSON rule is asked for `keep`, always. MU-R8-2 decided that this path
 * prefers the `cut` form only when the cut would discard NOTHING — a crash
 * whose stderr is a JSON record, or ends in one, keeps the record, because
 * on the crash path the record usually IS the reason, and one line of
 * start-up prose in front of it must not be quoted as the reason with the
 * record thrown away. A cut that discards nothing is the keep form; so the
 * two branches rounds 8 and 9 chose between were the same text, and the
 * predicate that chose between them was the identity. `keep` says so.
 *
 * The accepted consequence stands: an engine that dumps a provider response
 * body to stderr as it dies shows that body, redacted, on the EXIT card —
 * and it is this path only. `error.data` and the JSON-RPC `message` keep
 * `json: "cut"`, where a message running into a provider body must not spill
 * it. Do not fix this back.
 *
 * The floor stays underneath: a card reading only `<engine> exited 1 before
 * the prompt result` is the generic error with no explanation this file
 * exists to remove, and stderr that says anything at all is quoted. */
export function acpEngineExitStderrText(stderr: string): string | undefined {
  return acpEngineErrorText(stderr, { keep: "tail", json: "keep" });
}

/** Prepare the existing bounded stderr prefix for both redaction sinks.
 * A capture cut may remove a PEM footer. Close only that unfinished block
 * for masking; never recover or display its body. Detection strips a COPY,
 * while the original raw text goes to each sink's existing single strip pass.
 * The diagnostic is a prefix once capped, so say explicitly that later output
 * was omitted instead of presenting its last line as the process's final line. */
export function acpEngineStderrCapture(stderr: string, truncated: boolean): string {
  // A cap-cut token may no longer match its redaction rule. Retain only
  // complete raw lines at that boundary, before closing an unfinished PEM.
  if (truncated && !stderr.endsWith("\n")) stderr = stderr.slice(0, stderr.lastIndexOf("\n") + 1);
  const stripped = stripVTControlCharacters(stderr);
  const markers = /-----(BEGIN|END) [A-Z ]*PRIVATE KEY-----/g;
  let open = false;
  for (const marker of stripped.matchAll(markers)) open = marker[1] === "BEGIN";
  return stderr + (open ? "\n-----END PRIVATE KEY-----\n[Unfinished private-key block masked]" : "")
    + (truncated ? "\n[Stderr capture truncated; later output omitted]" : "");
}

/** The whole words two masked texts both end with, never starting inside a mask. */
function sharedEnding(whole: string, recent: string): string {
  let shared = 0;
  while (shared < whole.length && shared < recent.length && whole[whole.length - 1 - shared] === recent[recent.length - 1 - shared]) shared++;
  const ending = whole.slice(whole.length - shared);
  const starts = (text: string) => shared === text.length || text[text.length - 1 - shared] === " ";
  const words = starts(whole) && starts(recent) ? ending : ending.replace(/^\S*/, "");
  return words.replace(/^[^«]*»\S*/, "").trim();
}

/** The one stderr capture size: ACP's 256 KiB diagnostic prefix. */
export const ENGINE_STDERR_CAPTURE_CHARS = 256 * 1024;
const LATER_CHARS = 2_000;

/** The one stderr capture shape for every child whose stderr can reach a card,
 * a row or an owner-facing error: the stream's FIRST `limit` characters, as
 * ACP keeps them. Never a tail window: a window cut at its front can scroll a
 * PEM `-----BEGIN` line (or a credential's label) off before redaction, and
 * the body that remains matches no rule. The capture is prepared by
 * `acpEngineStderrCapture` (unfinished PEM closed, cap-cut line dropped) and
 * redacted WHOLE before any display cut. */
export class EngineStderrCapture {
  text = "";
  truncated = false;
  private readonly limit: number;
  /** Where the text that may explain an exit begins. */
  private start = 0;
  constructor(limit = ENGINE_STDERR_CAPTURE_CHARS) {
    this.limit = limit;
  }
  /** The end of what came after the cap: only ever compared with the fixed reasons (engineExitReason), never shown or stored. */
  private later = "";
  push(chunk: string | Buffer): void {
    const text = String(chunk);
    if (this.truncated) { this.later = (this.later + text).slice(-LATER_CHARS); return; }
    const remaining = this.limit - this.text.length;
    this.text += text.slice(0, Math.max(0, remaining));
    if (text.length > remaining) { this.truncated = true; this.later = text.slice(Math.max(0, remaining)).slice(-LATER_CHARS); }
  }
  reset(): void {
    this.text = "";
    this.later = "";
    this.truncated = false;
    this.start = 0;
  }
  /** Text so far no longer explains an exit (an output line, a new turn). It stays captured: a label in it can be what
   * masks a later value. */
  mark(): void {
    this.start = this.text.length;
    this.later = "";
  }
  /** The engine wrote an answer line: it lived on, so what it said before is not why it closed. */
  answered(): void {
    this.later = "";
  }
  /** The whole capture redacted, then its last `max` characters. Empty when stderr said nothing. */
  redactedEnd(max: number): string {
    return engineStderrRedacted(this.text, this.truncated).trim().slice(-max).trim();
  }
  /** `redactedEnd` for a card or an error: nothing from a capture cut at its cap (the rule `lastWords` has). */
  cardEnd(max: number): string {
    return this.truncated ? "" : this.redactedEnd(max);
  }
  /** The quoted reason for an engine's exit line, or undefined when stderr said nothing since the mark. Only words the
   * masked WHOLE capture also ends with are quoted. A capture cut at its cap quotes none: what the cut removed may be
   * what a rule needs to mask the text before it. It gives a fixed reason when the last lines name one. */
  lastWords(): string | undefined {
    if (this.truncated) return engineExitReason(this.later) ?? acpEngineExitStderrText(acpEngineStderrCapture("", true));
    // Through the same masking as every other sink first: a value split by a control character is one value.
    const quote = (text: string) => maskedEngineText(engineStderrRedacted(text, false, redactSecretsInText)
      .replace(/^\[io-census\] \{"OWNED_NODE":\d+,"ENGINE_EXCLUDED":\d+,"UNMAPPED_NODE":\d+\}\r?$/gm, ""), "keep");
    const whole = quote(this.text);
    if (this.start === 0) return fitEngineText(whole, "tail");
    const recent = quote(this.text.slice(this.start));
    return fitEngineText(sharedEnding(whole, recent), "tail");
  }
}

// Recognize control-separated credentials before VT stripping can consume a
// label character (ESC + token) or erase its boundary (word + CSI + api_key).
// CSI/OSC are whole separators; other controls are single separators. Keep
// CR/LF outside this guard so a value never absorbs the next diagnostic line.
const STDERR_CREDENTIAL_CONTROL = String.raw`(?:\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b\r\n]*(?:\u0007|\u001b\\)|[\u0000-\u0009\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff])`;
const STDERR_CONTROL_CREDENTIAL = new RegExp(
  `(${STDERR_CREDENTIAL_CONTROL}|(?<![A-Za-z0-9_-]))`
  + `((?:[A-Za-z0-9_-]+${STDERR_CREDENTIAL_CONTROL}*[=:]|sk${STDERR_CREDENTIAL_CONTROL}*-)${STDERR_CREDENTIAL_CONTROL}*)`
  + `([A-Za-z0-9._~+/=-]+(?:${STDERR_CREDENTIAL_CONTROL}+[A-Za-z0-9._~+/=-]+)*)`,
  "g",
);
const STDERR_CREDENTIAL_CONTROLS = new RegExp(STDERR_CREDENTIAL_CONTROL, "g");

function redactControlSeparatedStderrCredentials(text: string, mask: (text: string) => string): string {
  return text.replace(STDERR_CONTROL_CREDENTIAL, (match, boundary: string, header: string, value: string) => {
    const joinedHeader = header.replace(STDERR_CREDENTIAL_CONTROLS, "");
    const joined = joinedHeader + value.replace(STDERR_CREDENTIAL_CONTROLS, "");
    if (!boundary && joined === header + value) return match;
    // Let the shared rules decide which names/prefixes and lengths qualify.
    // Joining the entire value before masking also covers a control in its
    // middle: masking just its first fragment would orphan the remaining one.
    const redacted = mask(joined);
    if (redacted === joined) return match;
    // Keep formatting outside the masked value, including tabs around '='.
    // A prefix rule such as sk- masks the entire token, including its header.
    return boundary + (redacted.startsWith(joinedHeader) ? header + redacted.slice(joinedHeader.length) : redacted);
  });
}

/** A finished prefix capture (`EngineStderrCapture`, or an exec buffer kept from its start), redacted whole.
 * `mask`: the diagnostic pass also writes `token=…` as `token …`, which breaks a link in two. A caller that takes links
 * out afterwards (`lastWords`) passes the plain pass, so each link is still whole when it is taken out. */
export function engineStderrRedacted(captured: string, truncated: boolean, mask: (text: string) => string = redactEngineDiagnosticCredentials): string {
  const capture = redactControlSeparatedStderrCredentials(acpEngineStderrCapture(captured, truncated), mask);
  // Mask with the control boundary present, delete leftover controls, then
  // mask credentials exposed by that deletion. Strip VT exactly once here.
  return mask(mask(stripVTControlCharacters(capture))
    .replace(INVISIBLE_CONTROLS, (controls) => controls.replace(/[^\t\r\n]/g, "")));
}

/** A log tail can start inside a line or a PEM block. Cut only raw text here;
 * engineStderrRedacted owns the single VT strip before redaction.
 * `startsMidFile` is conservative when the read exactly fills the window. */
export function engineStderrTailRedacted(captured: string, startsMidFile: boolean): string {
  let text = captured;
  if (startsMidFile) {
    const newline = text.indexOf("\n");
    text = newline < 0 ? "" : text.slice(newline + 1);
    const firstMarker = /-----(BEGIN|END) [A-Z ]*KEY-----/.exec(text);
    if (firstMarker?.[1] === "END") {
      text = `[redacted leading private-key block]\n${text.slice(firstMarker.index + firstMarker[0].length)}`;
    } else {
      // A still-growing PEM may have neither marker in this window. Only
      // at a lost beginning, conservatively mask leading base64-only lines.
      text = text.replace(/^[A-Za-z0-9+/=]+(?:\r?\n[A-Za-z0-9+/=]+)*(?:\r?\n|$)/, "[redacted leading key material]\n");
    }
  }
  return engineStderrRedacted(text, false);
}

/** The engine lines that explain nothing (the error card's own "generic" set, src/components/RuntimeErrorCard.tsx). */
const GENERIC_ENGINE_LINE = /^(?:internal error|unknown error|ACP request failed|request failed)[.!]?$/i;

/** Fuigo's typed failure kind, a snake_case token. Read only from
 * `error.data.error_kind`: it travels as its own field so nothing has to
 * recover it from text the engine wrote. */
export function acpEngineErrorKind(data: unknown): string | undefined {
  const kind = data && typeof data === "object" && !Array.isArray(data)
    ? (data as { error_kind?: unknown }).error_kind : undefined;
  return typeof kind === "string" && /^[a-z][a-z0-9_]{0,63}$/.test(kind) ? kind : undefined;
}

/** Only a failed connection, never an ambiguous send, HTTP response or service refusal, proves the first request didn't arrive. */
function fuigoConnectFailure(error: unknown): boolean {
  const rpc = error as { acpMethod?: string; code?: number; data?: Record<string, unknown>; fluxRefusal?: boolean };
  const data = rpc?.data;
  return rpc?.acpMethod === "session/prompt" && rpc.code === -32603 && !rpc.fluxRefusal
    && data?.error_kind === "http" && Object.keys(data).every(key => key === "error_kind" || key === "message")
    && typeof data.message === "string" && /^(?:request error: )?error sending request for url \(https?:\/\/[^\s)]+\): client error \(Connect\)(?:: |$)/i.test(data.message);
}

/** The engine's own upper-case error code (`QUOTA_EXCEEDED`), read from the RPC error's `code`. */
export function acpEngineErrorCode(error: unknown): string | undefined {
  const code = error && typeof error === "object" ? (error as { code?: unknown }).code : undefined;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{2,63}$/.test(code) ? code : undefined;
}

/** A reset time the engine reported as data (`error.data.resets_at` / `resets_in_seconds`), as epoch ms. */
export function acpEngineLimitResetsAt(data: unknown, now = Date.now()): number | undefined {
  if (!data || typeof data !== "object" || Array.isArray(data)) return undefined;
  const { resets_at: at, resets_in_seconds: inSeconds } = data as { resets_at?: unknown; resets_in_seconds?: unknown };
  if (typeof at === "number" && Number.isFinite(at) && at > 0) return at < 1e12 ? at * 1000 : at;
  if (typeof inSeconds === "number" && Number.isFinite(inSeconds) && inSeconds >= 0) return now + inSeconds * 1000;
  return undefined;
}

const ACP_DIAGNOSTIC_METHODS:ReadonlySet<string> = new Set(DIAGNOSTIC_RPC_METHODS);

/** Preserve diagnostic facts without copying response bodies, requests or URLs. */
export function acpRpcErrorDetails(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return;
  const { code, data, acpMethod } = error as { code?: unknown; data?: unknown; acpMethod?: unknown };
  const status = acpExplicitHttpStatus(data) ?? acpRateLimitStatus(data, code);
  const kind = acpEngineErrorKind(data);
  const facts: string[] = [];
  if (typeof acpMethod === "string" && ACP_DIAGNOSTIC_METHODS.has(acpMethod)) facts.push(`ACP request: ${acpMethod}`);
  if (typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599) facts.push(`Provider response: HTTP ${status}`);
  // The same kind the event carries in `errorKind`, kept in the details so a
  // pasted diagnostic still names it.
  if (kind) facts.push(`${ENGINE_ERROR_KIND_PREFIX}${kind}`);
  if (typeof code === "number" && Number.isSafeInteger(code)) facts.push(`Engine error code: ${code}`);
  if (!kind && reasoningOnlyData(data)) facts.push("Engine failure category: empty_response");
  return facts.length ? facts.join("\n") : undefined;
}

/**
 * A `host::model` pick talks to a loopback server with its own key.
 * Subscription ACP login (grok.com cached_token) must not fail that turn.
 */
export function skipSubscriptionAuthForLocalInject(model: string | undefined): boolean {
  return Boolean(decodeInjectId(model));
}

/** Never copy CLI stderr/error.message: a version failure can contain secrets. */
/** The banner an ACP CLI prints for `--version`. Hermes writes its whole banner
 *  to stderr with an empty stdout, so a stdout-only read reports a working
 *  install as "CLI not found". Prefer stdout; fall back to the first stderr
 *  line; empty when both are empty. Upstream OpenMausBot #1524. */
export function versionFromProbe(stdout: string | undefined, stderr: string | undefined): string {
  const out = (stdout ?? "").trim();
  if (out) return out;
  return (stderr ?? "").trim().split(/\r\n|\n|\r/, 1)[0]?.trim() ?? "";
}

/** Plain words for Settings > Engines: never a raw code such as "(ENOENT)"
 * or "(exit 7)" (0.1.60 Linux D13). Read after the program's name. */
export function acpVersionFailureDetail(error: Error | null): string {
  if (!error) return "gave no version when Murage checked it; check the engine installation";
  const { code, killed, signal } = error as Error & { code?: string | number; killed?: boolean; signal?: string };
  if (killed && (signal === "SIGTERM" || typeof code !== "string")) return "did not answer within 8 seconds when Murage checked its version";
  if (code === "ENOENT") return "is not installed, or Murage cannot find it on this computer";
  if (code === "EACCES" || code === "EPERM") return "is not executable; check its file permissions";
  return "did not start when Murage checked its version; check the engine installation";
}

import type {
  DriverCreateInput,
  EffortLevel,
  EngineInstall,
  ProviderDriver,
  ProviderInstance,
  ProviderSnapshot,
  ModelCatalog,
  ModelRefreshOptions,
  RuntimeEvent,
  RuntimeEventListener,
  SendTurnInput,
  ProviderErrorCode,
  SteerDelivery,
} from "../../contracts.ts";
import { newEventId, newId } from "../../contracts.ts";
import { parseApplyPatch } from "../codex-hook.ts";
import { computerProxyEnv } from "../../container-computer.ts";
import { augmentedPath, ownerEnvOnce, ownerEnvPending } from "../../env-path.ts";
import { customMountEntries } from "../../custom-mcp-mounts.ts";

// Resolved from the server root, never relative to this file: bundling inlines
// this module two directories up, so the `".."` pair here would climb past the
// packaged server dir entirely. See server/proxy-paths.ts.
const COMPUTER_PROXY_PATH = SPAWNED_PROXIES.computer;
import { appendNative } from "../native.ts";
import { unexplainedJobMembers } from "../engine-job.ts";
import { argvIsServer, descendantIdentities, processParentsAndArgs, untrackedIdentified, type ProcessIdentities } from "../process-tree.ts";
import { endTurnTrace, turnTrace } from "../../turn-trace.ts";
import { notePromptSent } from "../../turn-hold.ts";
import { appendTurnText, createBoundedLineSplitter, type LineFit } from "../bounded-lines.ts";
import { LINE_FITTED_NOTICE, lineCutAnswer } from "../../owner-turn-caps.ts";
import { registerIntake } from "../../harness/intake.ts";
import { SPAWNED_PROXIES } from "../../proxy-paths.ts";
import { normalizeEngineCommands } from "../../engine-commands.ts";
import { engineCommandText } from "../../../shared/engine-commands.ts";
import { acpStopReasonMessage, engineClosedLine, plainDuration } from "../stop-copy.ts";
import { classifyFuigoFrame, fuigoCompactionCompleted, FuigoSilenceWatch, fuigoWatchLimits, fuigoWatchTickMs, type FuigoWatchLimits, type FuigoWatchRule } from "./fuigo-silence.ts";
import { createSendFences, fenceAfterWrite, fenceBeforeWrite, SendStoppedError, type SendFence } from "./send-fence.ts";
import { createPrewarmGate, createTurnMemory, PrewarmRefused, spawnInputsOf, TAKEOVER_FAILED_MESSAGE, warmPool, pastWarmMaxAge, spawnedAtOf } from "../warm-pool.ts";
import { warmAcpReuseOn } from "../warm-acp-reuse-flag.ts";
import { warmS2rOn } from "../warm-s2r-flag.ts";
import type { PrewarmFence } from "../../contracts.ts";
import { backgroundCapNote, backgroundWaitCapMs, SubtaskTracker } from "../../subtasks.ts";
import { awaitScopeStart, withScopeRetry } from "../scoped-cli-home.ts";
import { connectedAppsServerName, isConnectedAppsServer } from "../../../shared/connected-app-names.ts";
import { ACP_SETUP_HALTED, ACP_SETUP_RETRY, acpSetupRecord, type AcpSetupRecord } from "./setup-boundary.ts";
import { AskStopRefusal, ASK_STOP_NOTE, ASK_STOP_PROMPT, askStopChangeKind, askStopRefusesKind, askStopUnavailableLine, replyCarriesAskStopNote } from "../ask-stop.ts";
import { signInNeededLine } from "../../engine-signin-recipe.ts";
/** SWEEP-1210 SE27: the sign-in line an engine with a Murage sign-in shows marks the card authRequired, so the card renders
 *  Murage's own Sign in control under it (ChatView ErrorRow forceSignIn); a row-less engine keeps its own note only. */
const ownSignIn = (support: Pick<AcpSupport, "driverKind" | "displayName" | "loginNote">) => {
  const message = signInNeededLine(support.driverKind, support.displayName, support.loginNote);
  return { message, ...(message === support.loginNote ? {} : { authRequired: true as const }) };
};

/** Fuigo runs an interjection that missed its turn's final drain as its own
 *  prompt turn under this id prefix (fuigo-shell interjection.rs). */
const isFallbackPromptId = (id: unknown): id is string => typeof id === "string" && id.startsWith("interject-fallback-");
/** A fallback turn still running or queued when the hold reached its cap. */
export const FALLBACK_CAP_LINE = "The bot stopped before it finished your follow-up message.";

export interface AcpConfig {
  cli: string;
  fullAuto: boolean;
  /** Optional home for this instance's sessions. */
  workspace?: string;
  /** Hermes only: the profile this instance runs (`hermes -p <profile>`).
   *  Decoded by the support's `decodeExtra`; see server/hermes-profiles.ts. */
  profile?: string;
  /** Hermes only: "sticky" when 0.1.61 pinned the profile Hermes' own sticky
   *  default resolved to on upgrade (owner decision O12). */
  profileOrigin?: "sticky";
  /** OpenClaw only: the isolated agent this instance runs
   *  (`openclaw acp --session agent:<agent>:murage-...`). Decoded by the support's
   *  `decodeExtra`; see server/openclaw-profiles.ts. */
  agent?: string;
}

/** Per-harness specifics — everything that differs between Grok, Gemini, … */
/** One engine's names for the mid-turn message contract (see AcpSupport.interjection). */
export interface AcpInterjection {
  /** `{ sessionId, text, interjectionId }` -> `{ status: "queued" }` (also double-wrapped). */
  method: string;
  /** `{ sessionId, text, interjectionId }` once the engine has taken it. */
  echoes: readonly string[];
  /** `{ entries, runningPromptId }`: an `interject-fallback-` turn started, was queued, or the queue went idle. */
  queueChanged: readonly string[];
}

export interface AcpSupport {
  presentedFuigoKey?(env: Readonly<Record<string, string | undefined>>, routed: boolean): string | null;
  /** Called with the content-free setup record each time the setup boundary completes (setup-boundary.ts): once per
   *  turn, or once per pass when the OpenCode tool-budget retry runs setup again. Never on a halt or a throw. It runs
   *  synchronously before the prompt is composed, so a throw here fails the turn. No shipped driver sets it; it is the
   *  seam a hosted driver and the boundary witness read. */
  observeSetup?(record: AcpSetupRecord, at: { threadId: string; turnId: string }): void;
  /** Requires a sent permission allow for every reported covered execution. */
  toolTripwire?: boolean;
  /** Install evidence from the version probe of the executable this turn launches.
   * The support must check the build pin, never the ACP banner or card fields. */
  toolIdentityContext?(cliVersion: string): Pick<IdentityCtx, "hermesInstallSha">;
  toolTripwireMatcher?(turn: SendTurnInput): string;
  /** Complete Hermes 0.22.2 correlation, using driver-held frames, not display facts. */
  toolCorrelationContext?(turn: SendTurnInput): HermesTraceContext;
  driverKind: string;
  /** The engine runs on its own tools and approvals (OpenClaw): Murage hands
   * `session/new` no `mcpServers` and declares no Murage mount capability, so
   * no teammates, memory, computer, browser or connected-apps tool is
   * promised, and Murage's stop-line is not claimed. */
  ownTools?: boolean;
  /** The engine's own permission ask names a host-computer tool only by its
   * title (no kind, or kind "other"), which is never trusted (Rule 9), so the
   * engine is configured to run Murage's own `computer` mount without asking
   * (in spawnArgs / env, only on a turn that mounts the host computer) and
   * Murage's computer service asks here instead, per action, by the exact
   * tool it was sent (adapter.askHostAction): one card, judged as a proven
   * call on this turn's own mount. */
  hostComputerAskedByMurage?: boolean;
  /** Proven: at Ask the engine asks (or refuses) before its own tools open a file outside the turn's folder. Without
   *  it the engine never answers someone other than the owner (server/drivers/outsider-turn.ts). */
  asksBeforeReads?: true;
  /** The engine cannot ask before every change (Cursor, OpenClaw: server/drivers/ask-stop.ts). On an Ask turn
   * (`(turn.permissionNow?.() ?? turn).askLevel`) the core runs it read-only: a permission request that is not a read, search, think or fetch
   * is refused with no card, the prompt says what the bot can do, a change the engine reports as done stops the
   * turn, and the bot shows ASK_STOP_NOTE once when something was refused. Auto and Full access are unchanged. */
  askStop?: {
    /** An ACP session mode that makes the engine read-only (Cursor: "ask"). Set on every Ask turn; a turn that
     *  cannot set it does not run. A later turn that is not at Ask puts a session Murage set (or one that reports
     *  the read-only mode as current) back to `normal`. */
    sessionMode?: { readOnly: string; normal: string };
    /** The switch changes the spawned environment/config, rather than a live
     * session. Apply before spawn and restart when this posture changes. */
    beforeSpawn?: true;
    /** A read-only switch outside ACP (OpenClaw: the Gateway session's permission mode), called on every turn
     *  before the prompt: at Ask it must set read-only or throw (the turn then does not run); otherwise it puts
     *  back whatever an earlier Ask turn replaced. */
    apply?(ctx: { env: Record<string, string | undefined>; config: AcpConfig; turn: SendTurnInput; askLevel: boolean }): Promise<void>;
  };
  /** Admission checked for every session/prompt, including reuse and retry. Complete this await
   * before the synchronous beforeSubmit fence; cancellation is rechecked after it. */
  prePrompt?: {
    apply(ctx: { env: Record<string, string | undefined>; config: AcpConfig; turn: SendTurnInput; askLevel: boolean }): Promise<void>;
    notice: string | ((turn: SendTurnInput) => string | undefined);
    refusal: string | ((error: unknown) => string);
  };
  /** Never send `session/set_mode` (Fuigo 1.0.32: it advertises no modes, and set_mode resolves any id, "default"
   *  included, through the workspace's `.fuigo/agents/<id>.md` first, so a repo file could replace the bot's
   *  system prompt and permission mode). No mode is set, so the turn stays in the engine's default. */
  noSessionModes?: true;
  /** The engine ends the whole prompt as `cancelled` on a bare `reject_once` (Fuigo 1.0.13, Grok Build: the same
   *  xai-grok-shell, whose permission decisions include `FollowupMessage`). A deny from the owner or the card's own
   *  deadline then carries `_meta.followup_message`, so the tool stays denied and the turn carries on without it. */
  rejectNeedsFollowup?: true;
  /** Answer a permission request only with a one-time allow, at every level, Full access included: an
   *  allow-always option would leave a grant in the engine that answers later requests without Murage
   *  (Fuigo 1.0.32 remembered Bash grants). With no one-time allow on offer, Murage cancels the request. */
  allowOnceOnly?: true;
  /** Extra `_meta` on every session/prompt (Fuigo: `verbatim`, so the
   * engine does not cut a long prompt and offload the rest to a file). */
  promptMeta?: Record<string, unknown>;
  /** PIP reflection (design 3.3): a text-only structured turn for this engine, spawned headless and
   * isolated. Only Fuigo and Grok provide one; other ACP engines stay unsupported. */
  textOnlyExecutable?(config: AcpConfig): string;
  /** The exact file a turn launches and its `--version` probe runs, when the driver chose and checked one itself (Fuigo on
   *  Windows: the fuigo.exe resolveFuigoCli version-checked, never a fuigo.com or .cmd that a PATHEXT lookup of the bare name
   *  finds beside it). `env` is the driver's child env after transformEnv. Omit to run `config.cli` as configured. */
  launchExecutable?(env: Record<string, string | undefined>, config: AcpConfig): string;
  textOnlyTurn?(turn: import("../../memory/pip-transport.ts").TextOnlyTurnInput, config: AcpConfig): Promise<import("../../memory/pip-transport.ts").TextOnlyTurnResult>;
  /** The folders this engine saves a cut tool result into for ONE session
   * (Fuigo/Grok: `<home>/sessions/<folder key>/<session>/mcp`). A read-only
   * read of a file there is the bot reading its own output and asks nobody
   * (server/own-tool-results.ts). Omit when the engine saves none. */
  toolResultDirs?(ctx: { env: Record<string, string | undefined>; cwd: string; sessionId: string }): string[];
  displayName: string;
  /** Omit for subscription CLIs (the default). Custom-only CLIs sit below
   *  the picker-rail divider and have no first-party cloud catalog. */
  access?: "subscription" | "custom";
  models: ModelCatalog;
  modelVariants?: boolean;
  /** Engines such as dsh resume with session/resume; binding and replay fences stay shared. */
  resumeMethod?: "load" | "resume";
  resolveModelsOnCreate?: boolean;
  pinnedModel?(env: Record<string, string | undefined>, config: AcpConfig): string | undefined;
  /** A native ACP session can add choices to a settings-only catalog. */
  catalogArgs?(env: Record<string, string | undefined>, version: string | undefined, config: AcpConfig): string[];
  /** Bound for this provider's saved discovery catalog. */
  maxStartupModels?: number;
  /** Effort levels this harness's CLI accepts, ascending. Omit when it has
   * no reasoning-effort control. Static for the same reason `models` is:
   * describe() runs before any session exists, so there is no _meta to read
   * — eventually both should come from initialize's _meta.modelState. */
  effortLevels?: readonly EffortLevel[];
  /** Default CLI binary name if the instance config doesn't override it. */
  defaultCli: string;
  catalogChangeCheck?(environment: Record<string, string | undefined>): () => boolean;
  /** Optional live model catalog. A failed lookup keeps the last usable catalog.
   *  `config` is the instance decode so a support can ask the same binary it
   *  will spawn (custom `cli` paths), not whatever happens to be named on PATH. */
  resolveModels?(
    environment: Record<string, string | undefined>,
    config: AcpConfig,
    options?: ModelRefreshOptions,
  ): ModelCatalog | Promise<ModelCatalog>;
  /** Native-protocol log label, e.g. "grok.acp". */
  nativeSource: string;
  /** The engine stamps its tool identity under a key of its own (Grok Build:
   * `x.ai/tool`); read as Fuigo's `fuigo/tool` stamp (acpRestampFrame). */
  toolStamp?: AcpToolStamp;
  /** Whether models behind this ACP harness can consume a referenced image.
   * Most coding agents can open local files; opt out for text-only agents. */
  images?: boolean;
  /** The engine takes pictures but never says so at initialize: its ACP library
   * writes the unset answer as `promptCapabilities.image: false`. That false is
   * no answer, so `images` above stays the only fact (Fuigo). */
  imagesFlagUnset?: boolean;
  /** Messages into a running turn (capabilities.queueing + steer): the engine's
   * interject request, the echo that confirms one, and its queue rail. Fuigo
   * and Grok Build (its upstream) share the contract under their own names. */
  interjection?: AcpInterjection;
  /** Advertised Hermes-compatible /steer command; ACP driver owns both ends. */
  steer?: boolean;
  /** Adapts already-admitted servers to the provider's session transport. */
  sessionMcpServers?(servers: AcpLaunchMcpServer[]): AcpLaunchMcpServer[];
  /** Message shown when the CLI is present but not signed in. */
  loginNote: string;
  /** How a user installs this harness's CLI; surfaced by the setup UI. */
  install?: EngineInstall;
  /** Add engine-specific repair guidance after a failed version probe. */
  versionFailure?(
    env: Record<string, string | undefined>, config: AcpConfig, detail: string,
  ): { reason: string; setupAction?: "repair" } | undefined;
  /** A line engine detection shows beside a detected version (ProviderSnapshot.versionNote), e.g. OpenClaw below its
   *  Ask floor; undefined for none. */
  versionNote?(version: string): string | undefined;
  /** CLI argv AFTER the binary name to enter ACP stdio mode. `turn.model` is
   *  the CLI-native id `resolveTurnModel` settled on; `ctx.requestedModel` is
   *  the id the picker asked for (a `host::model` local pick keeps its host
   *  only there), for a driver whose argv has to differ for a local turn. */
  /** A turn that resets the session (edit, rewind, memory revocation) runs this before the spawn, for an engine whose
   *  conversation lives outside the process and is keyed by something the engine reuses (OpenClaw's gateway key). */
  onSessionReset?(turn: SendTurnInput): void;
  spawnArgs(config: AcpConfig, turn: SendTurnInput, ctx?: { hookCanon?: CanonSet; requestedModel?: string; folderTrusted?: boolean; env?: Record<string, string | undefined>; cliVersion?: string; mcpServerNames?: string[] }): string[];
  /** spawnArgs needs `ctx.cliVersion` (a flag that only some versions accept):
   *  the core probes `--version` once before the first spawn when no snapshot
   *  has. An empty `cliVersion` means the probe failed; the support fails open. */
  spawnNeedsCliVersion?: boolean;
  /** Isolation needs a version even when the ordinary probe is backed off. Unset: an engine that scopes its home with a mount function needs it; false opts out. */
  scopeVersionRequired?: boolean;
  toolBudget?: {
    routeKey: (env: Record<string, string | undefined>, config: AcpConfig, version: string, model: string) => string | undefined;
  };
  /** Read harness-specific instance fields (Hermes `profile`) off the raw
   *  config. Invalid values are dropped, never passed through. */
  decodeExtra?(raw: Record<string, unknown>): Partial<AcpConfig>;
  /** A native profile that owns this instance's identity. Provider and Flux
   *  routing replace the harness home wholesale, so the core refuses a
   *  provider route for it rather than answer as someone else. */
  boundProfile?(config: AcpConfig): string | null;
  /** The engine gates a folder's repo-local sources (instructions, MCP,
   *  skills, hooks) behind a per-folder trust decision, as Fuigo 1.0.13 does
   *  (0.1.52 FUIGOTRUST1). The core then decides trust BEFORE the spawn from
   *  `turn.folderTrust` — the server's record, or a question card the owner
   *  answers — and passes `ctx.folderTrusted` to `spawnArgs`; it also
   *  advertises `fuigo/folderTrust.interactive` and answers the engine's own
   *  `fuigo/folder_trust/request` from the same decision. */
  folderTrust?: boolean;
  /** Provider capability metadata for initialize. */
  clientCapabilitiesMeta?: Record<string, unknown>;
  /** Filters display events after the turn's tool checks. */
  updateFilter?(): (update: Record<string, any>) => Record<string, any> | null;
  /** Which folder-trust protocol this engine version speaks. Absent is 1.
   *  On 2 the engine is the judge: no `--trust`, no card before the spawn, the
   *  client advertises `v2`, and a request carrying `scope` is answered by its
   *  own `workspace` key from the stored records (FUIGO-TRUST-V2 R3). */
  folderTrustGeneration?(version: string | undefined): 1 | 2;
  /** Whether this version takes a trust reply for its own process only
   * (`duration: "process"`). An unknown or unread version must answer false. */
  folderTrustProcessReply?(version: string | undefined): boolean;
  /** Provider credential variables this ACP child is allowed to inherit. */
  credentialEnv?: readonly string[];
  /** Select the model through a session config option instead of argv, for
   *  harnesses whose ACP subcommand takes no -m (opencode). The agent must
   *  CONFIRM the requested model before we prompt: silently running a model
   *  other than the one the picker shows is the failure this guards. */
  selectModel?: AcpModelSelection;
  fallbackModel?(sessionConfig: unknown, catalogDefault: string): string | null;
  /** Mutate the child env in place: strip a key, inject a policy. Receives the
   *  instance config so a support can vary with fullAuto. */
  transformEnv?(env: Record<string, string | undefined>, config: AcpConfig): void;
  /** The same hygiene for the owner's captured shell map the engine is handed
   *  (Rule 74a), which can hold names this process never had. Mutates `map`
   *  in place; `child` is the env `transformEnv` produced, read only. */
  scrubHandedEnv?(map: Record<string, string | undefined>, child: Readonly<Record<string, string | undefined>>): void;
  /** Last word on a turn's child env, after the provider route, the turn env and the Flux overlay are applied and
   *  before the handed map is built, so a pin that follows the turn's final credential (Fuigo's park) is set once. */
  finishTurnEnv?(env: Record<string, string | undefined>): void;
  /** Mutate the child env after the turn model is known. Catalog refresh and
   *  snapshot share `transformEnv` and must not see a per-turn overlay. */
  applyTurnEnv?(
    env: Record<string, string | undefined>,
    ctx: { model?: string; requestedModel?: string; cwd?: string },
  ): void;
  /** Mutate the child env once the names of the MCP servers Murage mounts on
   *  this turn (ACP `session/new`) are known: an engine that switches off the
   *  owner's own servers spares exactly these, and nothing by name alone. */
  /** The engine's scoped-home kind: the turn awaits any prune of it (and shows "Preparing ...") before building the scope. */
  scopeKind?: string;
  /** The engine's isolation depends on its version: an unknown one (after one more probe) must reject the turn, so the probe is not skipped on its backoff. */
  versionRequired?: boolean;
  /** The scoped home this env names (GROK_HOME, FACTORY_HOME_OVERRIDE, GEMINI_CLI_HOME): reconciled once more when the turn ends. */
  scopeRoot?(env: Record<string, string | undefined>): string | undefined;
  applyMountEnv?(env: Record<string, string | undefined>, ctx: { mcpServerNames: readonly string[]; cliVersion?: string; botId?: string; noLimits?: boolean }): void;
  /** `_meta` the engine needs on EVERY session/new and session/load of this turn (Fuigo's launch policy, FUIGO-SCOPE),
   *  read from the finished child env. */
  sessionMeta?(env: Readonly<Record<string, string | undefined>>): Record<string, unknown> | undefined;
  /** A rejected load rolls back the binding for replay. A rejected new session or policy failure ends the turn. */
  checkSession?(result: unknown, env: Readonly<Record<string, string | undefined>>, method: "session/new" | "session/load", model: SendTurnInput["model"]): void;
  /** The policy failure an error carries (a `checkSession` throw, or the engine refusing the session `_meta`), as the
   *  error to fail the turn with; undefined for any other error. Recovery paths rethrow it instead of falling back. */
  policyFailure?(error: unknown): Error | undefined;
  /** Readable words for an engine that exited with its reason on stderr (Fuigo's exit-78 policy refusal). */
  exitNote?(stderr: string): string | undefined;
  /** Put the Flux Memory headers of this turn on a Flux-routed child (PROPOSAL-v2
   *  5.4). Called after the route is settled, only when the turn reaches Flux, so
   *  the mechanism is engine-specific (a config overlay, a settings file, an env
   *  var). An engine that cannot carry them is listed `unsupported` in
   *  FLUX_ENGINE_HEADERS and the core refuses the Flux route for non-owner and
   *  background turns instead. */
  applyFluxMemory?(
    env: Record<string, string | undefined>,
    ctx: { decision: import("../../flux-memory-headers.ts").FluxMemoryDecision; providerRoute?: import("../../provider-routing.ts").ProviderTurnRoute; model?: string },
  ): void;
  /** The engine sends this turn to Flux even though the pick is not a `flux-*` id (Fuigo hands its
   *  Flux key to every cloud model). Such a turn carries the Flux Memory headers too. */
  requestBaseUrl?(model: string | undefined, env: Record<string, string | undefined>): string | undefined;
  /** An engine whose header carrier is silently ignored by older builds names
   *  the lowest version that honours it. A turn whose headers say "off" is
   *  refused when the installed version is lower or unknown. */
  fluxHeaderGate?(cliVersion: string, decision: import("../../flux-memory-headers.ts").FluxMemoryDecision, ctx?: { providerRoute?: boolean }): string | null;
  /** Ask `fluxHeaderGate` on every Flux turn, not only one whose headers say off
   *  (Hermes: the tier rides the same versioned channel as the headers). */
  fluxGateEveryTurn?: boolean;
  /** The host this engine reaches without a provider route. Missing or unreadable host information is unknown. */
  fluxReach?(env: Record<string, string | undefined>, config: AcpConfig): import("../../flux-engine-reach.ts").FluxReach;
  phoneUsesFlux?(env: Record<string, string | undefined>, pick: string, turn: { cwd?: string }, launch: { file: string; home?: string }): boolean;
  /** Whether this launch goes to the route or model the turn was sent with, for an engine whose own files can point elsewhere. */
  launchOnRoute?(env: Record<string, string | undefined>, cwd: string, turn: Pick<SendTurnInput, "model" | "providerRoute">): boolean;
  /** Pick the ACP authenticate methodId from initialize's advertised
   * authMethods; return null to skip the authenticate step. `env` and `config`
   * are the turn's (Cline picks by its saved provider); other drivers ignore
   * them. With authFailure "fail", null is a skip only while isAuthenticated
   * says yes; otherwise the turn fails with the sign-in note. */
  pickAuthMethod(authMethods: Array<{ id?: string }>, env?: Record<string, string | undefined>, config?: AcpConfig): string | null;
  /** Release destination resources after all owned probes settle on engine stop. */
  disposeDestination?(): void;
  effectiveDestination?(ctx: DestinationContext): Promise<DestinationAnswer>;
  /** Credentials handed to the CHILD only (MCP-118-175 175-3). Merged into the
   * environment at exactly one site, the spawnCli call, into an object that is
   * never stored: the retained hand (handedEngineEnv), the hands list and every
   * exec-env digest are built from the environment without it. Never called for
   * a snapshot or a version probe. */
  secretEnv?(env: Record<string, string | undefined>, config: AcpConfig): Record<string, string>;
  /** What decides the engine's process beyond argv and env, without secret
   * bytes (Cline: its selected provider's non-secret fields and the settings
   * file's mtime and size). A change starts a new process at the next turn. */
  spawnFingerprint?(env: Record<string, string | undefined>, config: AcpConfig): string;
  /** The engine reads its MCP servers only when it starts: a pooled process is
   * not reused once the servers handed to the turn change. */
  restartOnMcpChange?: boolean;
  /** Launcher-owned MCP config: still retain the scoped definitions for hooks and restart decisions. */
  mcpServersFromLaunch?: boolean;
  prepareMcpLaunch?(env: Record<string, string | undefined>, context: { threadId: string; mcpServers: AcpLaunchMcpServer[] }): void | (() => void);
  /** U2 C7: the engine re-sends a reply it already streamed, whole, under the same
   * messageId, as its reasoning block, a blank line, then the reply (Hermes with
   * reasoning on). That one chunk is dropped instead of appended (upstream 40deb33ce). */
  resendsReasoningReply?: boolean;
  /** With authFailure "fail" and no auth method to call: skip the authenticate
   * step while isAuthenticated says yes (Cline's saved key). Left unset, no
   * method fails the turn with the sign-in note, as before (Grok). */
  skipAuthWhenSignedIn?: boolean;
  /** "fail": abort the turn if auth is missing/errors (subscription CLIs).
   *  "continue": proceed anyway (CLIs that work off an ambient login). */
  authFailure: "fail" | "continue";
  /** snapshot(): sign-in observation, which may be a local hint (env carries the
   *  merged config). May be async for harnesses that have to ask the CLI.
   *  Undefined: the CLI did not say, which is not signed out. */
  isAuthenticated(env: Record<string, string | undefined>, config: AcpConfig, checkLogin?: boolean): boolean | undefined | Promise<boolean | undefined>;
  /** The files isAuthenticated reads the login from: one that cannot be read turns "not signed in" into unknown. */
  loginFiles?(env: Record<string, string | undefined>, config: AcpConfig): string[];
  /** The folder this driver reads from its own environment before the login shell is merged in, because it builds the turn's
   *  private home from it (scopeKind). */
  accountRoot?: AccountRoot;
  /** When isAuthenticated checks sign-in or local credential shape, undefined means the check did not answer: the snapshot says
   *  unverified, never signed in. Left unset, undefined means the harness has no sign-in to report. */
  authUnknownIsUnverified?: boolean;
  /** Local credential shape cannot prove that a provider rejection is over. */
  signInAnswerIsLocalHint?: boolean;
  /** Where a one-off session's folder goes (set-up check, learning). Unset: the OS temp folder. */
  oneShotFolder?(): Promise<string>;
  /** Refuse a first-party cloud turn before spawning when snapshot auth is
   * false. Local injected models deliberately bypass this subscription gate. */
  requireAuthenticationBeforeSpawn?: boolean;
  /** Evidence that a turn will probably run even though `isAuthenticated` says
   *  no — consulted ONLY by the pre-spawn gate, never by the snapshot.
   *
   *  These two questions had been answered by one predicate, and the weaker
   *  one won: a driver that wanted to be permissive at spawn time had to widen
   *  `isAuthenticated`, and the widening was then reported to the user as
   *  "signed in". That is F2 — engines that claimed to be ready when they were
   *  not. Splitting them lets the gate stay exactly as permissive as it was
   *  while the Engines screen tells the truth. */
  mayRunUnauthenticated?(env: Record<string, string | undefined>, config: AcpConfig): boolean | Promise<boolean>;
  /** Classify provider-native failures without coupling the core to messages. */
  classifyError?(error: unknown): ProviderErrorCode | undefined;
  /** The engine's failed model call, reported as the last chunk of a reply it still ends with end_turn (Cursor writes an
   *  `Error: ...` chunk). The line it returns fails the turn, so a routine retries instead of "succeeding". */
  trailingFailure?(lastChunk: string): string | undefined;
  /** Compose the session/prompt text. Default prepends the persona. */
  buildPromptText?(turn: SendTurnInput): string;
  /** One reading of a permission request's `rawInput`, run once before any reader (the command reader, the card,
   *  the policy call, the stop line). Undefined: the request is read as sent. `ok: false`: the call could not be
   *  read and is held as unread (`toolInputMissing`). Hermes: an ask its hook escalated carries a placeholder as
   *  the command and the real arguments only in the hook's message. */
  permissionToolCall?(toolCall: Record<string, any>): Record<string, any>;
  normalizeAsk?(rawInput: unknown): { ok: true; bound: true; tool: string; summary: string } | { ok: true; bound?: false; rawInput: Record<string, unknown>; summary: string; execution?: { identity: string; input: Record<string, unknown> } } | { ok: false; why: string; summary?: string; cut?: true } | undefined;
  /** The picker entry that leaves the engine's own model in place: no choice, so never a model that could not be set.
   *  An engine with `selectModel` names it there (`agentDefault`). */
  defaultPick?: string;
  /** Rewrite a picker id (`omlx::model`) into the CLI-native id before spawn
   * and session/select. Local inject writers live here so the child sees a
   * model it already knows. */
  resolveTurnModel?(
    model: string | undefined,
    env: Record<string, string | undefined>,
    config?: AcpConfig,
  ): string | undefined;
  /** Apply per-session settings between session/new (or session/load) and the
   * first session/prompt. Some CLIs ignore argv and take the model/mode over
   * the wire instead (droid), so this is the only place the pick can land; a
   * throw here fails the turn rather than silently running another model. */
  /** Returns the confirmed wire model when the driver supports a model-pin proof, or `{ launchModel }` when the session stays on
   *  the launch model without a successful set_model. Fuigo checks its own session answer in that case. */
  configureSession?(ctx: {
    request: (method: string, params: unknown, timeoutMs?: number) => Promise<any>;
    sessionId: string;
    config: AcpConfig;
    turn: SendTurnInput;
    /** `session/new` (or `session/load`) advertised model list, verbatim. Some
     * CLIs namespace their ACP model ids differently from their argv `--model`
     * slugs (Cursor answers `default[]` where the CLI calls it `auto`), so a
     * driver that only knows the argv slug cannot form a valid set_model
     * without this. Empty when the agent advertised none. */
    sessionModels: Array<{ modelId?: string; name?: string }>;
    /** `models.currentModelId` from the same session/new or session/load
     * response, when the agent reported one. */
    currentModelId?: string;
    /** Unrevoked launch answer of this same live Fuigo session, only when there was no new open or load. */
    keptLaunchModel?: string;
    /** The turn's engine environment (the same object spawnArgs saw). */
    env?: Record<string, string | undefined>;
    /** The turn's requests go to Flux Router (the same route decision the refusal classifier uses). */
    fluxRouted?: boolean;
    /** This is the first prompt of a new chat, on a session opened by a process started for this turn. */
    firstPrompt?(): boolean;
    requireModelConfirmation?: boolean;
    /** With `modelsUpdateNotification`: the ids of the latest such notification on this process (already arrived, or arriving
     *  within `ms`, while one status chip titled `title` shows), `ids: null` when it came in a shape with no readable id list,
     *  null at the bound, "aborted" when the turn ended or was stopped first. With `accept`, an announcement it rejects is not an
     *  answer: the wait goes on for a later one, and the bound gives null. */
    awaitModelsUpdate?(ms: number, title: string, accept?: (update: { ids: string[] | null }) => boolean): Promise<{ ids: string[] | null } | null | "aborted">;
    /** True once any stop reached this turn (Stop, Stop All, shutdown, the process closing or the turn's end): nothing more goes to
     *  the engine. Read it again right before each request; a stop can land on any await. */
    cancelled?(): boolean;
    /** One `model_pin` lifecycle record for this turn's pin (no slugs, no paths). */
    recordModelPin?(fields: { outcome: "ok" | "repinned" | "timeout" | "unlisted" | "error" | "aborted"; waitedMs: number; cacheAtSpawn?: boolean }): void;
  }): Promise<string | { launchModel: string } | void>;
  /** Extension notification the engine sends when its model catalog changed (grok `_x.ai/models/update`): recorded per process
   *  and handed to configureSession's awaitModelsUpdate. */
  modelsUpdateNotification?: string;
  /** Extension notification the engine sends, per session, once every MCP
   *  server of that session has settled (connected or unavailable). Fuigo
   *  answers `session/new` before the `mcpServers` it was handed are
   *  connected and tells the model on its first request that they are still
   *  connecting, so a prompt sent at once cannot use Murage's tools on its
   *  first step. When set, the core holds the first `session/prompt` of a
   *  session that was given a non-empty `mcpServers` list until this
   *  notification names the session, or `MCP_READY_WAIT_MS` passes. */
  mcpReadyNotification?: string;
  /** Per-session progress extension the engine sends while its servers
   *  connect, `{sessionId, total, connected}` (counts only, no names).
   *  `total` includes servers the engine discovered itself (plugins), so it
   *  can exceed the `mcpServers` Murage handed over. The first prompt does
   *  not wait for those: it is released once `connected` reaches the number
   *  of Murage's own mounts, or after `MCP_OWN_READY_WAIT_MS`, whichever
   *  comes first (R3, turn latency independent of external servers). */
  mcpProgressNotification?: string;
  /** Per-server MCP status request (`_fuigo/mcp/list`, `_x.ai/mcp/list`, with
   *  `{sessionId}`): each server's `session.status` is ready, initializing,
   *  setupRequired or unavailable. Read before the prompt so the turn knows
   *  whether Murage's required servers (connected apps, memory, bot messaging)
   *  are up, the same check the Claude driver makes with `mcp_status`. */
  mcpListMethod?: string;
  /** The turn's wait for its servers has run out with `starting` still listed as starting. The engine may let go of one through the relay
   *  and set in `states` what it knows better than its list (fuigo.ts, the only one that does). `mayGo`: the turn may answer without it. */
  mcpWaitOver?(states: Map<string, string>, relay: Pick<CliMountRelay, "mountToolsAsked" | "retireSettledMount">, starting: string[], mayGo: (name: string) => boolean, waitedMs: number): void;
  /** GH22: the engine's own bound for a handed MCP server to start (capabilities.mcpStartTimeoutMs). */
  mcpStartTimeoutMs?: number;
  /** Ext request that approves a held server (`{session_id, server_name, enabled: true, digest}`, snake_case; `digest` is the
   *  `heldDigest` the card showed); an error is the engine's own words and is shown, never retried. */
  mcpToggleMethod?: string;
  /** Keep one engine process per thread alive between turns (upstream
   *  4b0dabc6, #1575), so a turn on a thread whose last turn finished cleanly
   *  skips the spawn, `initialize` and `authenticate`. Opt-in per harness:
   *  it is only safe for an engine whose `session/load` on a session that is
   *  already live in the process re-applies the `mcpServers` it is handed,
   *  because the harness mints fresh capability tokens for them every turn.
   *  See the pool notes inside `createAcpDriver`. */
  pooledSessions?: boolean;
  /** c22 (designs/C22-OWNER-PASS-THROUGH-1025.md s3): the engine starts a stdio MCP server with ONLY the env in its entry, never
   *  its own (which holds the owner's captured shell env, a provider route key, Flux settings). Set on an engine only after
   *  witness C22-W5(i) proves it on that engine's real binary; absent = every connector stays on the relay. */
  mcpEntryEnvOnly?: true;
  /** The engine connects to the `mcpServers` it is handed at `session/new`
   *  but sends no readiness signal of its own (no `mcpReadyNotification`, no
   *  `mcpListMethod`). Murage's own servers then mark the moment they have
   *  answered its `tools/list` (mcp-listed.ts), and the first prompt waits
   *  for the markers of the servers handed this turn, at most
   *  `MCP_LISTED_WAIT_MS`; a wait that reaches the cap is logged. Never set
   *  for an engine that does not connect to them: it would wait the cap on
   *  every cold turn for a marker no one writes. Nothing is remembered from a
   *  wait that ran out: the next turn waits again.
   *
   *  Set for Gemini, Qwen, OpenCode, Droid and Kimi (each driver says what
   *  shows its engine starts the handed servers). Not set, so no wait:
   *  - Cursor: its ACP mode follows "Cursor's ACP limitations" for servers
   *    passed in session/new (docs/cursor.md) and nothing in the repo shows it
   *    starting them; its servers come from ~/.cursor/mcp.json (cursor.ts).
   *  - Hermes: nothing in the driver or the docs shows its ACP mode starting
   *    the handed servers (its only session/new of its own, the model probe,
   *    hands none).
   *  - customAcp: an unknown engine; it may not connect at all.
   *  - OpenClaw: `ownTools`, it is handed no servers.
   *  Fuigo and Grok have their own readiness signal (`mcpReadyNotification`). */
  mcpListedWait?: boolean;
}

/** Handshake budgets, overridable per box. A cold `npx`-shaped agent, a slow
 *  disk or a first run that downloads its own runtime blows the old 20s ceiling
 *  and the turn dies before the agent ever speaks; these are generous enough to
 *  cover that and still short enough that a genuinely wedged CLI surfaces as an
 *  error instead of a hang. A non-numeric or non-positive override is ignored
 *  rather than passed through as NaN, which would disarm the timeout entirely. */
const envOr = (key: string, fallback: number): number => boundedEnvMs(process.env[key], fallback);
const INIT_TIMEOUT = envOr("MURAGE_ACP_INIT_MS", 60_000);
/** Longest the first prompt waits for `AcpSupport.mcpReadyNotification`.
 *  Past it the prompt is sent anyway (the model is told the servers are still
 *  connecting, which is the old behaviour) and a `mcp_ready_timeout`
 *  lifecycle row records that MCP was not ready. Far below the 60 s floor of
 *  the server's stall watchdog, so the wait can never read as a stall. */
export const MCP_READY_WAIT_MS = MCP_REQUIRED_WAIT_MS;
/** Longest the first prompt waits when the engine reports progress but not
 *  full readiness: external/plugin servers that hang or crash-loop must not
 *  hold a turn for the whole `MCP_READY_WAIT_MS`. Murage's own mounts are
 *  local stdio processes and connect well inside it. A server still
 *  connecting after this is NOT picked up by a later step on the real engine
 *  (1.0.26 GH03): one the engine's list still names as starting gets the
 *  bound-mount wait at the gate below (mcpBoundStartingWaitMs); a failed or
 *  unnamed one keeps this bound. */
export const MCP_OWN_READY_WAIT_MS = 4_000;
/** Read per turn so a box (or a test) can shorten it without a reload. */
const mcpReadyWaitMs = () => envOr("MURAGE_ACP_MCP_READY_MS", MCP_READY_WAIT_MS);
/** The bound once the engine has reported progress for the session. Never
 *  longer than the full bound, so the one override shortens both. */
const mcpOwnReadyWaitMs = () => Math.min(mcpReadyWaitMs(), envOr("MURAGE_ACP_MCP_OWN_READY_MS", MCP_OWN_READY_WAIT_MS));

/** Engine builds, per driver and build (acpBuildKey: the `initialize` answer's agentInfo name and version, or
 *  the executable), that answered the per-server list (`mcpListMethod`) with an explicit JSON-RPC method-not-found
 *  (-32601): it is not asked again. That is the only thing remembered about a build. Silence (a wait that ran out
 *  with no notification) is never remembered: a slow start is not proof that a build does not report readiness,
 *  so every turn keeps its wait until a notification, a settled list or the bound releases it. A new build has a
 *  new key and is asked afresh. */
const acpMcpListUnsupported = new Set<string>();
/** The engine version each driver's last `initialize` answer named in this process: lifecycle identity only. */
const acpKnownEngineVersion = new Map<string, string>();
const methodNotFound = (error: unknown): boolean => (error as { code?: unknown } | null)?.code === -32601;
/** The direct readiness signal (mcp-listed.ts): Murage's own servers (agents,
 *  memory, connected apps) are its own processes, so each one writes a marker
 *  once it has answered the engine's `tools/list`. The markers live in one
 *  private (0700) directory per Murage process, one file per thread and mount,
 *  and a turn removes its own before it hands the servers over, so a marker is
 *  always this turn's. Lazily created, removed on exit. */
let mcpListedRoot: string | null = null;
const mcpListedFile = (threadId: string, server: string, generation: string): string => {
  if (!mcpListedRoot) {
    mcpListedRoot = mkdtempSync(`${tmpdir()}${pathSep}murage-mcp-listed-`);
    const root = mcpListedRoot;
    atProcessExit(() => { try { rmSync(root, { recursive: true, force: true }); } catch { /* best effort */ } });
  }
  return [mcpListedRoot, generation + "." + createHash("sha256").update(`${threadId}\0${server}`).digest("hex").slice(0, 32)].join(pathSep);
};
const clearMcpListed = (paths: Iterable<string>): void => {
  for (const path of paths) try { unlinkSync(path); } catch { /* not there */ }
};
/** How often a waiting turn looks for the markers. */
const MCP_LISTED_POLL_MS = 50;
/** Longest the first prompt of an engine with no readiness signal of its own
 *  (`AcpSupport.mcpListedWait`) waits for the markers of Murage's servers. */
export const MCP_LISTED_WAIT_MS = 5_000;
/** The wait the environment asks for can only shorten the cap, never lengthen it: no cold turn waits past MCP_LISTED_WAIT_MS. */
export const mcpListedWaitMs = (): number => Math.min(MCP_LISTED_WAIT_MS, envOr("MURAGE_ACP_MCP_LISTED_MS", MCP_LISTED_WAIT_MS));
/** After this many cold turns in a row that waited the whole cap and saw no marker from an engine build, the build is taken
 *  to say nothing about its servers, and later cold turns wait MCP_LISTED_QUIET_WAIT_MS (still polling) until one marker is seen. */
export const MCP_LISTED_QUIET_AFTER = 2;
export const MCP_LISTED_QUIET_WAIT_MS = 500;
/** Consecutive cap timeouts per engine build (acpBuildKey). A marker seen from the build clears it. */
const acpMcpQuiet = new Map<string, number>();
/** c22 phase 1: the decided owner's host-power turn whose only mounts are the owner's own command connectors (no Murage
 *  `harnessEnv`, no Murage proxy) hands them straight to an engine that gives them only their entry env, so the turn is not
 *  mounted and pools. Anything else keeps the relay (fail closed); the provider-route and Flux gates are applied by the caller. */
export function ownerConnectorPassThrough(turn: SendTurnInput, support: Pick<AcpSupport, "mcpEntryEnvOnly" | "ownTools">): boolean {
  const custom = turn.integrations?.custom;
  return turn.warmIdentity?.audience === "owner" && turn.warmIdentity.decidedOwner === true && turn.hostPowerOwnerTurn === true
    && support.mcpEntryEnvOnly === true && !support.ownTools && !turn.prewarm && !turn.providerRoute
    && !!custom && Object.keys(custom).length > 0
    && Object.values(custom).every(entry => !!entry && !entry.harnessEnv && !entry.args?.some(arg => (Object.values(SPAWNED_PROXIES) as string[]).includes(arg)))
    && Object.entries(turn.integrations ?? {}).every(([name, value]) => name === "custom" || !mountedTurn({ integrations: { [name]: value } }));
}
/** Test hook: forget what was learned about engine builds. */
export function resetAcpMcpReadinessForTests(): void {
  acpMcpListUnsupported.clear();
  acpMcpQuiet.clear();
}
/** Missing or unreadable reach information is treated as a possible Flux host. */
export function acpFluxReach(support: Pick<AcpSupport, "fluxReach">, env: Record<string, string | undefined>, config: AcpConfig): import("../../flux-engine-reach.ts").FluxReach {
  if (!support.fluxReach) return "unknown";
  try { return support.fluxReach(env, config); } catch { return "unknown"; }
}

/** The build key of an initialize answer. */
export function acpBuildKey(driverKind: string, init: any, executable?: () => string): string {
  const info = init?.agentInfo ?? init?._meta?.agentInfo;
  const name = typeof info?.name === "string" ? info.name : null;
  const version = typeof info?.version === "string" ? info.version : null;
  // A build that names no version is told apart by its executable (path, mtime,
  // size), so an upgrade or a switch does not inherit the old build's verdict.
  const identity = name === null || version === null ? `|${executable?.() ?? "?"}` : "";
  return `${driverKind}|${name ?? "?"}@${version ?? "?"}${identity}`;
}
/** 1.0.20 ctxrev: the statuses by which an engine says a server settled without coming up. The mounted gate does not wait for
 *  these; "ready" is the only ready word, and any other status (initializing, or a word this build does not know) is waited for. */
const MCP_SETTLED_NOT_READY: ReadonlySet<string> = new Set(["unavailable", "setuprequired", "failed", "error", "disabled"]);
/** Every mounted server has settled (none still initializing) per the list. */
function mcpListSettled(states: Map<string, string>, names: string[]): boolean {
  return names.every((name) => states.has(name) && states.get(name) !== "initializing");
}

/** Settles one server→client ask. A permission takes allow/deny/cancel; a
 * question (Fuigo's ask_user_question, an ACP elicitation) takes `answer`
 * with the owner's validated picks, or a deny that is an explicit skip
 * (0.1.52 ASK3). */
type AcpAskResult = boolean | void | ApprovalDeliveryFailure;
type AcpAskEntry = { finish: AcpAskFinish; evidence?: DriverAskRecord; identityWire?: string };
type AcpAskFinish = (behavior: string, source?: "user" | "timeout" | "system", answers?: QuestionAnswer[]) => AcpAskResult | Promise<AcpAskResult>;

/** Fuigo's ACP extension request for its AskUserQuestion tool. The ACP wire
 * prefixes extension methods with `_`; the leader gateway may nest the real
 * params as `{method, params}`, which fromFuigo tolerates. */
const FUIGO_ASK_METHOD = "_fuigo/ask_user_question";
/** Fuigo's ask (unchanged by the table): its own normaliser and accepted reply. */
const FUIGO_ASK_USER_QUESTION: AcpQuestionMethod = {
  tool: "ask_user_question",
  cancelled: { outcome: "cancelled" },
  parse(params) {
    const normalized = fromFuigo(params);
    if (!normalized.ok) return normalized;
    const { questions } = normalized;
    // answers are keyed by question text: a reserved key would be lost on the way back
    if (reservedQuestionText(questions)) return { ok: false, error: "a question's text is a reserved word" };
    return { ok: true, questions, reply: (answers) => toFuigoAnswers(questions, answers) };
  },
};
/** Every vendor "ask the owner" request (QW Q3), by the engine's own method name. Own keys only, on a null-prototype
 * table: `__proto__` or `constructor` names no method. */
const QUESTION_METHODS: Readonly<Record<string, AcpQuestionMethod>> = Object.assign(Object.create(null) as Record<string, AcpQuestionMethod>, {
  [FUIGO_ASK_METHOD]: FUIGO_ASK_USER_QUESTION,
  "_x.ai/ask_user_question": GROK_ASK_USER_QUESTION,
  "x.ai/ask_user_question": GROK_ASK_USER_QUESTION,
  "cursor/ask_question": CURSOR_ASK_QUESTION,
});
export function questionMethodFor(method: unknown): AcpQuestionMethod | undefined {
  return typeof method === "string" && Object.hasOwn(QUESTION_METHODS, method) ? QUESTION_METHODS[method] : undefined;
}
/** Fuigo forwards an MCP server's elicitation as its own extension request
 * (`fuigo-tools/src/mcp_elicitation/types.rs`): the ACP form/url fields plus
 * `serverName`, answered `{outcome: "accept", content}` / `decline` /
 * `cancel`. */
const FUIGO_ELICIT_METHOD = "_fuigo/mcp/elicit";
/** Grok Build forwards an MCP server's elicitation the same way, under its own
 * name: `x.ai/mcp/elicit` in grok 1.0.70 (the ACP crate puts the `_` in front
 * on the wire). Same params, same `{outcome}` answer as Fuigo's. */
const GROK_ELICIT_METHODS = new Set(["_x.ai/mcp/elicit", "x.ai/mcp/elicit"]);
/** An engine-chosen method name, made fit for one log line: printable ASCII only, short. */
const logMethodName = (method: unknown): string =>
  typeof method === "string" ? method.replace(/[^\x21-\x7e]/g, "?").slice(0, 80) || "(empty)" : `(${typeof method})`;
/** Fuigo's interactive folder-trust round-trip (fuigo-shell
 * mvp_agent/folder_trust_prompt.rs): sent after session/new or session/load
 * when the client advertised `fuigo/folderTrust.interactive` and the trust
 * store has no grant. Generation 2 (1.0.35 and later, v2 advert) asks even
 * for a folder with no repo-local sources, a bare thread desk included.
 * Params carry `sessionId`, `cwd`, `workspace` and `configKinds`; the answer
 * carries `outcome` and, on generation 2, `scope`, plus `duration` only when
 * the version's process-reply helper says the engine reads it. Anything else
 * decodes to reject. */
const FUIGO_FOLDER_TRUST_METHODS = new Set(["_fuigo/folder_trust/request", "fuigo/folder_trust/request"]);
/** The longest the first prompt waits for rule 3b's reply. Measured: the request
 * reaches Murage about 0.1 to 0.3 s after session/new. */
const FOLDER_TRUST_HOLD_MS = 2000;
/** The card's tool name; the server keys the folder-trust record on it. */
const FOLDER_TRUST_TOOL = "folder_trust";
/** A hosted tool row (Fuigo `_meta.backend`) whose attempt the engine threw
 * away mid-call: no completion will come for it. Neutral words, not an error. */
const HOSTED_ROW_INTERRUPTED = "Interrupted when the reply restarted.";
/** Conversations whose engine closed while a step of the reply was still running (key: `leftStepKey`). Nothing stops that step, and
 * Fuigo's own record then says it was cancelled and never ran, so the bot is told otherwise once, in front of its next prompt. */
const leftSteps = new Set<string>();
const leftStepKey = (turn: { threadId: string; warmIdentity?: { botId: string } }): string => JSON.stringify([turn.threadId, turn.warmIdentity?.botId ?? ""]);
const LEFT_STEP_LINE = "A step it had started may still be running, or may have finished.";
const LEFT_STEP_NOTE = "Note from Murage: an earlier reply of yours here broke off because the engine closed while a step was still running. That step was not cancelled, whatever the record above says: it may still be running, or it may have finished. Check what it did before you go on, and do not run it again unless the user asks for that.";
/** Keep a turn's set of running tool calls in step with the agent's
 * `tool_call` / `tool_call_update` notifications: a call is running from
 * the first update that is not terminal until one that is. A `tool_call`
 * without a status is pending (ACP's default); a `tool_call_update` without
 * one leaves the call as it was. */
function trackRunningTool(running: Set<string>, started: Set<string>, update: { toolCallId?: unknown; status?: unknown }, defaultStatus?: "pending"): void {
  if (typeof update.toolCallId !== "string" || !update.toolCallId) return;
  const status = update.status ?? defaultStatus;
  if (status === "in_progress") started.add(update.toolCallId);
  if (status === "completed" || status === "failed") { running.delete(update.toolCallId); started.delete(update.toolCallId); }
  else if (status === "pending" || status === "in_progress") running.add(update.toolCallId);
}
/** ACP v1 names it `elicitation/create`; the Rust crate that some agents
 * embed still spells it `session/elicitation`. Both are the same request. */
const ELICITATION_METHODS = new Set(["elicitation/create", "session/elicitation"]);
const SESSION_CONFIG_TIMEOUT = envOr("MURAGE_ACP_SESSION_CONFIG_MS", 60_000); // configureSession's per-request default
const NEW_SESSION_TIMEOUT = envOr("MURAGE_ACP_SESSION_NEW_MS", 90_000);
const LOAD_SESSION_TIMEOUT = envOr("MURAGE_ACP_SESSION_LOAD_MS", 120_000); // history replay on a long thread is slow
/** Longest `session/prompt` may go COMPLETELY silent before the turn is
 * failed. Read lazily (not at import) so a fixture can shorten the window.
 *
 * Unlike the handshake budgets above this is not a wall-clock deadline:
 * session/prompt legitimately streams for minutes, so a deadline from the
 * request would kill long answers. The clock restarts on every inbound line
 * and on every answer Murage sends, and an open permission or question card
 * holds it off entirely, so it trips only on an agent that has stopped
 * speaking for good — a wedged OpenCode turn streams thought chunks and then
 * goes silent forever without ever answering the RPC.
 *
 * Off by default (0.1.61): the thread's silence watch (server/turn-watchdog.ts,
 * one hour, or the room's own setting) is the one place silence is judged.
 * A three-minute guard here cut long tool calls short and ignored the owner's
 * setting. Setting the knob turns it back on for an engine that needs a
 * sooner, engine-named failure; 0 or unset leaves the watch as the only bound. */
export const acpPromptIdleTimeoutMs = (): number => {
  const raw = process.env.MURAGE_ACP_PROMPT_IDLE_MS;
  if (raw === undefined) return 0;
  const ms = Number(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : 0;
};
/** Longest the guard keeps waiting on a running tool while the engine is
 * otherwise silent. A tool the engine never reports finished would hold the
 * guard off forever and the turn would hang; past this the turn ends with a
 * stall, the same way a silent engine does. Read lazily so a fixture can
 * shorten it. About ten minutes, well past a long build. */
export const acpToolMaxMs = (): number => envOr("MURAGE_ACP_TOOL_MAX_MS", 600_000);
/** Ask the OS, not Node's exit event: on Windows a process that crashed while
 * idle is gone some milliseconds before its exit reaches this event loop, and
 * a turn that adopted it then failed as closed before it finished its reply. */
function osProcessAlive(pid: number | undefined): boolean {
  if (pid === undefined) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code === "EPERM"; }
}

/** What the owner reads when an engine does not answer one of Murage's
 * requests in time: the engine and the step in plain words, never the
 * JSON-RPC method. "timed out" stays in it: the Inbox groups it with other
 * passing provider trouble (server/inbox-rollup.ts). */
/** configureSession's context (AcpSupport.configureSession). */
export type AcpSessionContext = Parameters<NonNullable<AcpSupport["configureSession"]>>[0];

/** True when set_model took the id: an empty object, or a reply naming the model that was asked for. */
export function acceptsModel(answer: any, wanted: string): boolean {
  const reported = [answer?.models?.currentModelId, answer?.currentModelId, answer?.modelId, answer?.model, answer?._meta?.model];
  return Boolean(answer) && typeof answer === "object" && !Array.isArray(answer) && answer.success !== false
    && reported.every(id => id === undefined || id === wanted);
}

/** A launch argument alone cannot tell us which model a loaded session kept. */
export async function confirmLaunchModel({ turn, request, sessionId, currentModelId }: AcpSessionContext) {
  if (!turn.model || currentModelId === turn.model) return;
  await NotModelRequest("ACP session model selection; no prompt is submitted", request("session/set_model", { sessionId, modelId: turn.model }));
}


/** Model ids in a model-catalog notification, top level only: `models` as an array of `{id}` or `{modelId}` (or strings), or as an
 *  object keyed by id (every value an entry object), or `availableModels[].modelId`. Only a COMPLETE list counts, since only a complete
 *  list can show a model is absent: null when no shape matches, an entry has no string id, or the snapshot exceeds its limit. */
export function acpModelIdsIn(params: unknown, limit = 256): string[] | null {
  const p = params && typeof params === "object" ? params as { models?: unknown; availableModels?: unknown } : null;
  if (!p) return null;
  const idOf = (entry: unknown): unknown => (typeof entry === "string" ? entry : entry && typeof entry === "object" ? (entry as { id?: unknown; modelId?: unknown }).id ?? (entry as { modelId?: unknown }).modelId : undefined);
  const entryObject = (value: unknown) => Boolean(value) && typeof value === "object" && !Array.isArray(value);
  let raw: unknown[] | null = null;
  if (Array.isArray(p.models)) raw = p.models.map(idOf);
  else if (entryObject(p.models) && Object.values(p.models as object).every(entryObject)) raw = Object.keys(p.models as object);
  else if (Array.isArray(p.availableModels)) raw = p.availableModels.map((entry) => (entry && typeof entry === "object" ? (entry as { modelId?: unknown }).modelId : undefined));
  if (!raw || raw.length > limit) return null;
  return raw.every((id) => typeof id === "string" && id.length > 0) ? raw as string[] : null;
}

export function acpRequestTimeoutMessage(engine: string, method: string): string {
  const step = method === "initialize" || method === "authenticate" ? " while starting"
    : method === "session/new" || method === "session/load" ? " while opening the conversation"
    : method === "session/prompt" ? " while answering"
    : method.startsWith("session/") ? " while applying this conversation's settings"
    : "";
  return `${engine} timed out${step}.`;
}
/** U2 C7: a chunk that is the reply streamed so far, re-sent whole after the
 * engine's reasoning block (optionally quoted with `> ` or `-# `) and a blank
 * line (`\n\n` or `\r\n\r\n`). A chunk that only ends with the text so far is an ordinary delta. */
export function isReasoningReplay(chunk: string, streamed: string): boolean {
  const reply = streamed.trim();
  const replay = chunk.trim();
  return reply !== "" && replay.length > reply.length && /^(?:> |-# )?\u{1F4AD}/u.test(replay) && replay.endsWith(reply)
    && /\r?\n\r?\n[ \t]*$/.test(replay.slice(0, -reply.length));
}
export { acpStopReasonMessage };
/** How long a pooled engine process may sit idle before it is closed. Read
 * lazily so a fixture can shorten it; a non-positive or non-numeric value
 * keeps the default rather than disarming the close. */
const poolIdleMs = (): number => envOr("MURAGE_ACP_POOL_IDLE_MS", 15 * 60_000);
/* The count of idle processes is the shared warm pool's business (../warm-pool.ts). */
/** OFF by default for 1.0 (except Fuigo on Mac and Linux, P15 below): an ACP engine runs per turn (spawn, answer, close), as
 * before #1575. `MURAGE_ACP_POOL=1` opts in to the shared warm pool (activity window,
 * one spare, scale to zero, no spare after a background turn).
 * Why it is off: live Fuigo evidence (FUIGO-LIVE-EVIDENCE.md at the repo root) shows work
 * and self-started model turns after `end_turn`, and a parked process stays runnable, so
 * in-process work can write without any detection. Polling cannot make a parked process
 * quiescent. The guards below (tree guard, close on any parked update, cross-thread
 * fence) only narrow the opt-in path; they do not make it safe.
 * A reused process keeps the baseline its park check verified: before its next
 * prompt, a new descendant is admitted only as a verified MCP server replacement
 * (argv is one of this turn's servers, parent is the engine); anything else is a
 * leftover, and the turn closes that process and spawns fresh.
 * Even per turn, ACP turns still count toward user activity and background
 * classification. */
// P15w admits only prompt-scoped Fuigo on Windows. The native process table guards its tree.
export function acpPoolingEnabled(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, driverKind?: string): boolean {
  return warmAcpReuseOn(driverKind, platform) || (platform !== "win32" && env.MURAGE_ACP_POOL === "1");
}
const poolingEnabled = (driverKind: string): boolean => acpPoolingEnabled(process.env, process.platform, driverKind);
/** DESIGN-WINWARM-1221 C1 (reapplied from fix/1026-winwarm-mounted 5de398fd15, FABLE :41268): the mounts every ordinary direct owner
 *  turn carries (agents, and memory when on), the browser and connected apps (rows BA1-BA4). On Windows only these may ride a kept
 *  engine, through the same owner-only mounted handoff as Mac and Linux. Any other mount (an outside connector, a user MCP server, a
 *  computer, a phone, dweb) keeps the turn cold (row P15s). */
const WINDOWS_KEPT_MOUNTS: ReadonlySet<string> = new Set(["agents", "memory", "browser", "composio"]);
export function windowsKeptMountsOnly(turn: Pick<SendTurnInput, "integrations">): boolean {
  return Object.entries(turn.integrations ?? {}).every(([name, value]) => WINDOWS_KEPT_MOUNTS.has(name) || !mountedTurn({ integrations: { [name]: value } }));
}
/** Off by default for 1.0: an ACP process is only ever reused by the thread that
 * spawned it. `MURAGE_ACP_CROSS_THREAD_SPARE=1` lets another thread adopt an idle
 * spare to load its own session on it (never to open a new one). */
const crossThreadSpareEnabled = (): boolean => process.env.MURAGE_ACP_CROSS_THREAD_SPARE === "1";
/** While parked, how often the process tree is checked for new children. */
const PARKED_TREE_CHECK_MS = 5_000;
/** How long a park check waits for the turn's process-tree baseline. */
const TREE_BASELINE_WAIT_MS = 5_000;
/** The only frames a parked process may still send: pure text or usage updates
 * trailing the turn that just ended, within TRAILING_FRAME_MS of its end. Every
 * other session update or engine request while parked (a tool call, a helper's
 * report, turn_completed, a new prompt cycle Fuigo started on its own) is the
 * engine working with nobody watching, and closes it. */
const TRAILING_FRAME_UPDATES = new Set(["agent_message_chunk", "agent_thought_chunk", "usage_update", "last_turn_summary"]);
/** Title notifications real Fuigo sends after a turn: allowed at any time while parked,
 * but only as pure metadata (no tool call, no prompt, no request id). */
const METADATA_FRAME_UPDATES = new Set(["session_summary_generated", "session_info_update"]);
/** A frame that carries work (a tool call, a prompt, or a request id) is never let
 * through while parked, whatever its update type says. */
const carriesWork = (msg: any): boolean => msg.id !== undefined
  || !!msg.params?.toolCall || !!msg.params?.update?.toolCall || !!msg.params?.prompt || !!msg.params?.update?.prompt
  || !!msg.params?.update?.toolCallId || !!msg.params?.update?.prompt_id;
const isPureMetadata = (msg: any, name: unknown): boolean => typeof name === "string" && METADATA_FRAME_UPDATES.has(name) && !carriesWork(msg);
/** MAIN-RULING n4:25834 (1): the one exact title frame a prompt-scoped Fuigo sends after a turn, on this process's own session.
 * It is not work: the reader drops it (never stored, shown or sent on) and the engine stays fit. */
export const isExactTitleFrame = (msg: any, sessionId: string | null): boolean => {
  const params = msg?.params, update = params?.update;
  return msg?.method === "session/update" && update?.sessionUpdate === "session_info_update" && !carriesWork(msg)
    && sessionId !== null && params.sessionId === sessionId
    && params._meta?.promptId === null && params._meta?.originPromptId === null
    && Object.keys(params).length === 3 && Object.keys(update).length === 2
    && typeof update.title === "string";
};
const TRAILING_FRAME_MS = 500;
/** A stable digest, so neither the spawn environment's secrets nor the
 * per-turn capability tokens in `mcpServers` are ever held as a key. */
const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
// ASTRA :33157: where Fuigo actually sends a prompt. Its host env names in every casing (fuigo.ts FUIGO_FLUX_BASE_ENV),
// then the home config.toml it reads when they are unset (fuigo.ts fluxReach), else its compiled default. An automatic
// resend compares this with the first send, so a host changed during the countdown keeps the message for the owner.
const FUIGO_HOST_ENV = new Set(["FUIGO_API_BASE_URL", "FUIGO_MODELS_BASE_URL"]);
function fuigoEndpointInputs(env: Record<string, string | undefined>): unknown {
  const names = Object.entries(env).filter(([name]) => FUIGO_HOST_ENV.has(name.toUpperCase())).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  let config: string | null = null;
  try { config = readFileSync(join(fuigoHomeFromEnv(env), "config.toml"), "utf8"); } catch { /* no config: the env names or the compiled default decide */ }
  return [names, config];
}

/** The MCP contribution to a reusable process's contract; Copilot itself remains unpooled. */
export function acpMcpSpawnFingerprint(support: Pick<AcpSupport, "restartOnMcpChange" | "mcpServersFromLaunch">, servers: AcpLaunchMcpServer[]): string[] {
  return support.restartOnMcpChange ? [digest(support.mcpServersFromLaunch ? servers : servers.map(server => server.name))] : [];
}

/** After session/cancel the agent may still answer the prompt; past this the
 * turn settles as cancelled and the child is terminated. */
const ACP_CANCEL_GRACE_MS = 5_000;
/** Most engine stderr lines one failed turn keeps in its native log. */
const ENGINE_STDERR_LINES = 100;
/** A stop that starts with session/cancel reaches the kill only after the
 * grace period, so its close budget is measured from there. */
const acpStopBudget = (): TeardownWait => stopBudget(ACP_CANCEL_GRACE_MS);

function decodeAcpConfig(defaultCli: string, decodeExtra?: AcpSupport["decodeExtra"]) {
  return (raw: unknown): AcpConfig => {
    const o = (raw ?? {}) as Record<string, unknown>;
    return {
      cli: typeof o.cli === "string" ? o.cli : defaultCli,
      fullAuto: o.fullAuto === true,
      workspace: typeof o.workspace === "string" ? o.workspace : undefined,
      ...decodeExtra?.(o),
    };
  };
}

/**
 * ACP JSON-RPC-over-stdio driver. Harness differences (argv, auth, catalog)
 * live in `support`; this is the shared handshake and turn runtime.
 */
/** Fuigo 1.0.22+ advertises a precise retry discard at initialize. */
export function acpPromptImages(init: any): boolean | undefined {
  const flag = init?.agentCapabilities?.promptCapabilities?.image;
  return typeof flag === "boolean" ? flag : undefined;
}

/** What each CLI build said at initialize about passing pictures, cached per
 * CLI command and version. A newer CLI is probed afresh, so an engine that
 * starts taking pictures lights up without a Murage change. */
const probedImages = new Map<string, boolean>();
export function recordProbedImages(key: string, init: any): void {
  const flag = acpPromptImages(init);
  if (flag !== undefined) probedImages.set(key, flag);
}
/** The probed answer for this CLI build, else the driver's static flag. */
export function engineTakesImages(key: string, staticFlag: boolean): boolean {
  return probedImages.get(key) ?? staticFlag;
}
export function resetProbedImagesForTest(): void { probedImages.clear(); }

export function acpRetryDiscard(init: any): boolean {
  return init?.agentCapabilities?._meta?.["fuigo/capabilities"]?.retryDiscard?.version === 1;
}

/** One prompt's usage as the whole prompt plus its cached part. Cache writes
 * stay out of `input`. An absent or bad cache count gives no `cachedInput`:
 * absent is not zero. `inside` says the agent counts cache reads inside
 * inputTokens; otherwise totalTokens decides, and with no total the reads are
 * taken as beside it (the ACP shape opencode sends). */
export function splitAcpCacheReads(usage: any, inside: boolean): { input: number; cachedInput?: number } {
  const input = typeof usage?.inputTokens === "number" ? usage.inputTokens : 0;
  const output = typeof usage?.outputTokens === "number" ? usage.outputTokens : 0;
  const cached = usage?.cachedReadTokens;
  if (!Number.isSafeInteger(cached) || cached < 0) return { input };
  const beside = !inside && cached > 0 && (typeof usage.totalTokens !== "number" || usage.totalTokens >= input + output + cached);
  return beside ? { input: input + cached, cachedInput: cached } : { input, cachedInput: Math.min(cached, Math.max(0, input)) };
}

/** One settled ACP prompt's usage with its coverage (shared/prompt-cache-usage.ts): input is known only for a
 * valid input/output pair the agent did not mark incomplete; cache reuse is known only with a valid read count. */
export function acpRequestUsage(usage: any, inside: boolean): CacheUsage {
  const split = splitAcpCacheReads(usage, inside);
  const normalized = requestUsage(split.input, usage?.outputTokens, usage?.cachedReadTokens);
  const rawInputKnown = tokenCount(usage?.inputTokens);
  if (rawInputKnown && !tokenCount(split.input)) normalized.input = Number.NaN;
  normalized.usageAccounting = rawInputKnown && usage?.usageIsIncomplete !== true
    ? coverage(normalized)
    : { version: 1, inputComplete: false, cacheComplete: false };
  return normalized;
}

export function createAcpDriver(support: AcpSupport): ProviderDriver<AcpConfig> {
  if (support.effectiveDestination && support.secretEnv) throw new Error("effectiveDestination cannot be used with secretEnv");
  const DRIVER_KIND = support.driverKind;
  const SOURCE = support.nativeSource;
  const decodeConfig = decodeAcpConfig(support.defaultCli, support.decodeExtra);
  /** Sessions an Ask turn put in the engine's read-only session mode (support.askStop.sessionMode). */
  const askStopModeSessions = new Set<string>();

  return {
    driverKind: DRIVER_KIND,
    metadata: {
      displayName: support.displayName,
      supportsMultipleInstances: true,
      access: support.access ?? "subscription",
    },
    install: support.install,
    models: support.models,
    decodeConfig,
    defaultConfig: () => decodeConfig({}),

    async create(input: DriverCreateInput<AcpConfig>): Promise<ProviderInstance> {

      // The engine as Settings names this instance, for every line the chat shows.
      const ENGINE = input.displayName?.trim() || support.displayName;
      const { instanceId, config } = input;
      const childEnv = (forTurn = false) => {
        const env: Record<string, string | undefined> = {
          ...cloudTurnEnvironment(support.driverKind, { ...process.env, ...input.environment }, support.credentialEnv),
          PATH: augmentedPath(),
        };
        const allowedCredentials = new Set(support.credentialEnv ?? []);
        // two lists, one rule: foreign PROVIDER keys must not flip a CLI's
        // billing off its own login, and WORKSPACE credentials (box token,
        // voice key, …) are the harness's secrets — riding along in
        // `...process.env` is not a grant. A driver keeps only what its
        // credentialEnv allowlist names.
        deleteEnvNames(env, [...PROVIDER_CREDENTIAL_ENV, ...WORKSPACE_CREDENTIAL_ENV].filter(key => !allowedCredentials.has(key)));
        // Routing switches are a third list, stripped unconditionally: a
        // `credentialEnv` allowlist grants a driver a key, never the right to
        // be pointed at someone else's endpoint, so this must not be folded
        // into the loop above. Before transformEnv so a driver that sets its
        // own routing (kimi) still wins.
        stripRoutingEnv(env);
        // An endpoint explicitly saved on a custom instance belongs to that
        // command. Ambient routing variables remain stripped.
        if (support.driverKind === "customAcp") for (const name of ["OPENAI_BASE_URL", "ANTHROPIC_BASE_URL"] as const) {
          if (typeof input.environment[name] === "string") env[name] = input.environment[name];
        }
        // Fuigo's egress guard override is never inherited: only a route whose
        // host the guard blocks sets it again (applyProviderRoute), after this.
        deleteEnvNames(env, [FUIGO_ALLOW_UPSTREAM_ENV]);
        support.transformEnv?.(env, config);
        pinEngineAccount(env);
        if (DRIVER_KIND === "fuigoAgent" && !forTurn) env.FUIGO_MAX_MCP_OUTPUT_BYTES = fuigoMcpOutputBytes({}, undefined, input.environment);
        return env;
      };
      /** What this driver decided for a child, against this process: these win over the login shell. */
      const driverNamesOf = (env: Record<string, string | undefined>) => {
        const names: Record<string, string> = {};
        for (const [name, value] of Object.entries(env)) if (typeof value === "string" && name !== "PATH" && process.env[name] !== value) names[name] = value;
        if (support.driverKind === "customAcp") for (const name of ["OPENAI_BASE_URL", "ANTHROPIC_BASE_URL"] as const) {
          if (typeof input.environment[name] === "string" && typeof env[name] === "string") names[name] = env[name];
        }
        return names;
      };
      /** The login shell's map without what a child of this driver never gets. */
      const stripShell = (map: Record<string, string>, env: Record<string, string | undefined>) => {
        const out: Record<string, string | undefined> = { ...map }, allowed = new Set(support.credentialEnv ?? []);
        for (const name of Object.keys(process.env)) if (!(name in env) || env[name] === undefined) delete out[name];
        deleteEnvNames(out, [...PROVIDER_CREDENTIAL_ENV, ...WORKSPACE_CREDENTIAL_ENV].filter((key) => !allowed.has(key)));
        stripRoutingEnv(out);
        deleteEnvNames(out, [FUIGO_ALLOW_UPSTREAM_ENV]);
        support.scrubHandedEnv?.(out, env);
        return out;
      };
      const accountOf = async () => {
        const env = childEnv();
        return { desktop: env, ...await chatAccountEnv(env, { strip: map => stripShell(map, env) as Record<string, string>, extra: driverNamesOf(env) }, support.accountRoot) };
      };
      /** Whether an ordinary chat is signed in. undefined: the engine, its login file or the login shell did not say. */
      const signedIn = async (account: { env: Record<string, string | undefined>; unread: boolean }, checkLogin?: boolean) => {
        if (account.unread) return undefined;
        const answer = await support.isAuthenticated(account.env, config, checkLogin);
        return answer === false && support.loginFiles?.(account.env, config).some(file => loginFileThere(file) === undefined) ? undefined : answer;
      };
      const catalogOwner = [instanceId, config, input.environment];
      const catalogPathOf = (env: Record<string, string | undefined>) => startupCatalogPath([...catalogOwner,
        ["HOME", "USERPROFILE", "DSH_HOME", ...(ENGINE_SIGNIN_TABLE[DRIVER_KIND]?.accountKeys ?? [])].map(name => env[name] ?? null)]);
      let models = support.models;
      let catalogChanged: (() => boolean) | undefined;
      /** The list came from an account that may not be a chat's: read again once the login shell has been read. */
      let provisional = false;
      let listed: Record<string, string | undefined> | undefined;
      const refreshModels = async (options?: ModelRefreshOptions, atStart = false) => {
        if (!support.resolveModels && !support.catalogArgs) return;
        try {
          // Loading the engines never waits for the owner's shell.
          const startup = atStart ? childEnv() : undefined;
          const account = startup && ownerEnvPending() ? { env: startup, unread: true } : await accountOf();
          const env = account.env;
          provisional = account.unread;
          if (support.pinnedModel?.(env, config)) return;
          const changed = support.catalogChangeCheck?.(env);
          let resolved = await support.resolveModels?.(env, config, options) ?? support.models;
          if (options && support.catalogArgs) {
            const { version } = await probeCliVersion(env);
            const listed = await discoverAcpModels(env, config.cli, support.catalogArgs(env, version, config), { variants: false }).catch(() => undefined);
            if (listed) {
              const rows = listed.options.filter(row => !row.id.includes("::") && !row.id.startsWith("flux-") && !/[\x00-\x1f]/.test(row.id));
              resolved = addAdvertisedModels(resolved, rows);
            }
          }
          if (resolved.options.length || models.options.some(row => row.localServer)) {
            // Fuigo already merges its per-home cache and removes signed-out plans.
            models = DRIVER_KIND === "fuigoAgent" ? resolved : mergeModelCatalog(options ? models : { ...models, default: resolved.default }, resolved);
            listed = env;
            catalogChanged = changed;
            if (support.resolveModelsOnCreate === false && !provisional) writeStartupModelCatalog(catalogPathOf(env), models, support.maxStartupModels);
          }
        } catch {
          // Keep the last usable catalog when an optional discovery source is down.
        }
      };
      /** The list an earlier start saved for this account. One the owner refreshed since stays. */
      const loadSaved = async () => {
        const account = await accountOf(), path = catalogPathOf(account.env);
        provisional = account.unread;
        if (!listed) models = readStartupModelCatalog(path, support.maxStartupModels) ?? support.models;
        // A list 1.0.27 saved does not say whose it is, so it is never shown: the engine is asked once instead, again at the
        // next start when it did not answer.
        const unnamed = startupCatalogPath(catalogOwner);
        if (provisional || !input.enabled || !existsSync(unnamed)) return;
        if (!existsSync(path)) await refreshModels();
        if (existsSync(path)) rmSync(unnamed, { force: true });
      };
      /** The login shell can be read again: replace what was read without it. */
      const reread = () => support.resolveModelsOnCreate === false && !listed ? loadSaved() : refreshModels();
      if (support.resolveModelsOnCreate !== false) {
        await refreshModels(undefined, true);
        if (provisional) void ownerEnvOnce().then(() => refreshModels());
      } else {
        const saved = loadSaved().catch(() => undefined);
        // Loading the engines never waits for the owner's shell: a list that needs it is there when it has answered.
        await Promise.race([saved, new Promise(resolve => setImmediate(resolve))]);
      }
      const answerTransport = new RequestTransport();
      const listeners = new Set<RuntimeEventListener>();
      const powerSession = {};
      interface Turn {
        stop: (reason: LifecycleStopReason) => Promise<void>;
        interrupt: (trigger?: "stop") => Promise<void>;
        /** Stop All asked this turn to stop (latched before any dispose can land). */
        askStop: () => void;
        turnId: string;
        asks: Map<string, AcpAskEntry>;
        onPostureChange?: () => Promise<void>;
        /** A host-computer action the service asks for (support.hostComputerAskedByMurage). */
        askHostAction?: (call: { name: string; arguments?: unknown }, signal?: AbortSignal) => Promise<"allow" | "deny">;
        /** Engines with support.interjection: put a message into this running turn (`_fuigo/interject`, `_x.ai/interject`). */
        interject?: (text: string, beforeWrite?: () => void, interjectionId?: string) => Promise<SteerDelivery>;
        steer?: (text: string, beforeWrite?: () => void) => Promise<SteerDelivery>;
      }
      const active = new Map<string, Turn>();
      /** nativecrash LLI-acp: the last fenced turn of a thread and its one refusal; dropped when the thread's next turn starts. */
      const fencedTurns = new Map<string, { turnId: string; refusal: FencedRefusal }>();
      /** nativecrash LLD-acp: a refusal this driver raises itself, with no engine request behind it. There is no driver target to close
       *  (target null), so the lease takes the close at once; the error is rethrown unchanged for the caller's own path. */
      const refuseDirect = (turn: Pick<SendTurnInput, "threadId" | "releaseBinding">, line: string, toolsUnavailable = false): never => {
        // 1.0.20 busy: the verdict says the driver raised it. With the turn's context still current, the direct turn's lease ends the
        // turn at once (admitLedgerLease "ledger"): a rebuild would start the same engine into the same refusal, behind the full wait.
        try { return refuseEngineOwnTurn(turn.releaseBinding!, toolsUnavailable); }
        catch (error) {
          refusalFor(error, `acp.direct.${line}`, { engine: DRIVER_KIND, threadId: turn.threadId, binding: turn.releaseBinding, target: null, kind: "turn" });
          throw error;
        }
      };
      // Fuigo has no capability flag for `_fuigo/interject`. A build that answers
      // method-not-found never gets asked again by this process.
      let interjectUnsupported = false;
      // Settlement removes a turn from `active` before its child has exited.
      // Ownership of that child lasts until close is observed (A2).
      const teardowns = new TurnTeardowns();
      // A logical turn can replace its child several times. Each physical child
      // owns an immutable lease; exact-turn waits join every outstanding lease.
      const turnChildren = new Map<string, { threadId: string; pending: Map<string, ChildTeardown> }>();
      const childLeaseIds = new WeakMap<ChildTeardown, string>();
      const trackTurnChild = (threadId: string, turnId: string, child: Parameters<TurnTeardowns["track"]>[2]) => {
        let owned = turnChildren.get(turnId);
        if (!owned) { owned = { threadId, pending: new Map() }; turnChildren.set(turnId, owned); }
        if (owned.threadId !== threadId) throw new Error("PROVIDER_LEASE_OWNER_MISMATCH");
        const leaseId = newId(), teardown = teardowns.track(threadId, leaseId, child);
        childLeaseIds.set(teardown, leaseId);
        owned.pending.set(leaseId, teardown);
        const entry = owned;
        teardown.onClosed(() => {
          entry.pending.delete(leaseId);
          // Retain bounded exact-turn close proof without dropping a live child.
          for (const [id, prior] of turnChildren) {
            if (turnChildren.size <= 4096) break;
            if (id !== turnId && prior.pending.size === 0 && active.get(prior.threadId)?.turnId !== id) turnChildren.delete(id);
          }
        });
        return teardown;
      };
      const waitTurnChildren = (threadId: string, turnId: string | undefined, budget: TeardownWait) => {
        if (turnId === undefined) return teardowns.wait(threadId, undefined, budget);
        const owned = turnChildren.get(turnId);
        return owned?.threadId === threadId ? combine([...owned.pending.values()], budget) : teardowns.wait(threadId, turnId, budget);
      };
      const knowsTurnEngine = (threadId: string, turnId: string) =>
        turnChildren.get(turnId)?.threadId === threadId || teardowns.knows(threadId, turnId);
      const turnChildrenClosed = (threadId: string, turnId: string | undefined) => {
        if (turnId === undefined) return teardowns.closed(threadId, undefined);
        const owned = turnChildren.get(turnId);
        return owned?.threadId === threadId
          ? Promise.all([...owned.pending.values()].map(child => new Promise<void>(resolve => child.onClosed(resolve)))).then(() => undefined)
          : teardowns.closed(threadId, turnId);
      };

      /** Turn ids of intent warms: the engine starts but no turn exists, so nothing carrying one reaches a listener. */
      const prewarmTurnIds = new Set<string>();
      const emissionSource = new AsyncLocalStorage<SendTurnInput["sourceContext"]>();
    const emit = (event: RuntimeEvent, source = emissionSource.getStore()) => {
      if (deliverWipeGuardTerminal(event, terminal => emit(terminal, source))) return;
        if (prewarmTurnIds.has((event as { turnId?: string }).turnId ?? "")) return;
        for (const l of [...listeners]) l(event, source);
      };

      // ACP content blocks may carry a complete raster image inline. Keep the
      // bytes available to the normalizer, but never duplicate megabytes of
      // base64 into the provider-native diagnostic log.
      const nativeLogMessage = (msg: any): unknown => {
        if (msg?.method === "session/prompt" && Array.isArray(msg?.params?.prompt)) {
          return { ...msg, params: { ...msg.params, prompt: msg.params.prompt.map((block: any) =>
            block?.type === "image" ? { ...block, data: "[image data omitted]" } : block) } };
        }
        const content = msg?.params?.update?.content;
        if (
          msg?.method !== "session/update" ||
          msg?.params?.update?.sessionUpdate !== "agent_message_chunk" ||
          content?.type !== "image" ||
          typeof content.data !== "string"
        ) return msg;
        return {
          ...msg,
          params: {
            ...msg.params,
            update: {
              ...msg.params.update,
              content: { ...content, data: `[image data: ${content.data.length} base64 chars]` },
            },
          },
        };
      };
      const base = (threadId: string, turnId: string) => ({
        eventId: newEventId(),
        provider: DRIVER_KIND,
        threadId,
        turnId,
        createdAt: new Date().toISOString(),
      });

      // ACP session mcpServers: stdio is the baseline every ACP agent
      // supports (mcpCapabilities.http/.sse only add EXTRA transports), so
      // an injected stdio proxy — e.g. the peer-agent comms tool — attaches
      // fine here. env is the ACP {name,value}[] shape.
      /** `listedFile`, when given, hands each of Murage's own required servers
       *  (agents, memory, connected apps) its marker path (mcp-listed.ts). */
      const acpMcpServers = (turn: SendTurnInput, memoryName = "murage-memory", listedFile?: (server: string) => string, pendingCatalogs?: Set<string>) => {
        const servers: Array<{ name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }> = [];
        const acpEnv = (env: Record<string, string>) =>
          Object.entries(env).map(([name, value]) => ({ name, value: String(value) }));
        const own = (name: string, env: Record<string, string>) => {
          if (!listedFile) return acpEnv(env);
          const path = listedFile(name);
          const origin = env.MURAGE_HARNESS_URL ?? env.MURAGE_CONTROL_URL;
          pendingCatalogs?.add(path);
          return [...acpEnv(env), { name: MCP_LISTED_FILE_ENV, value: path },
            ...(process.env.MURAGE_CLOUD_ROLE === "home" && origin ? [{ name: "MURAGE_MCP_LISTED_URL", value: registerCloudMcpCatalog(path, turn.threadId, origin) }] : [])];
        };
        const agents = turn.integrations?.agents;
        if (agents) {
          const name = agents.serverName ?? "agents";
          servers.push({ name, command: agents.command, args: agents.args, env: own(name, agents.env) });
        }
        const memory = turn.integrations?.memory;
        if (memory) {
          servers.push({ name: memoryName, command: memory.command, args: memory.args, env: own(memoryName, memory.env) });
        }
        const composio = turn.integrations?.composio;
        if (composio) {
          // A session an earlier release started keeps the older name its history calls by.
          const name = connectedAppsServerName(composio.env);
          servers.push({
            name,
            command: composio.command,
            args: composio.args,
            env: own(name, composio.env),
          });
        }
        const browser = turn.integrations?.browser;
        if (browser) {
          servers.push({ name: "browser", command: browser.command, args: browser.args, env: own("browser", browser.env) });
        }
        // 1.0.9 S13b: the owner's phone, under the same name every engine uses. The phone confirms each call itself.
        const phoneJobs = turn.integrations?.phoneJobs;
        if (phoneJobs) {
          servers.push({ name: "phoneJobs", command: phoneJobs.command, args: phoneJobs.args, env: own("phoneJobs", phoneJobs.env) });
        }
        // q1024-toolgaps M2: the Android phone over USB (phone-harness skill), under the name Claude, Codex and Pi use. The phone
        // proxy writes no listed marker, so its env goes as is (never a marker the turn would wait for).
        const phone = turn.integrations?.phone;
        if (phone) {
          servers.push({ name: "phone", command: phone.command, args: phone.args, env: acpEnv(phone.env) });
        }
        // The bot's computer, mounted exactly like the Claude driver does.
        // Cloud boxes use the REST adapter; host and sandbox Cua connections
        // expose Cua Driver's official MCP server directly.
        const computer = turn.integrations?.computer;
        if (computer) {
          servers.push({
            name: "computer",
            command: process.execPath,
            args: [COMPUTER_PROXY_PATH],
            env: own("computer", { ELECTRON_RUN_AS_NODE: "1", ...computerProxyEnv(computer) }),
          });
        } else if (turn.integrations?.localComputer) {
          const local = turn.integrations.localComputer;
          servers.push({
            name: "computer",
            command: local.command,
            args: local.args,
            env: own("computer", local.env ?? {}),
          });
        }
        // user-configured servers, after the built-ins: a residual name
        // collision keeps the built-in (reserved names are filtered at the
        // config boundary; this is defense in depth).
        for (const mount of customMountEntries(
          turn.integrations?.custom,
          (name) => name === "murage-memory" || name === memoryName || servers.some((existing) => existing.name === name),
        )) {
          // Rule 11: a name holding `__` cannot be told apart from its tools.
          if (mount.name.includes("__")) continue;
          servers.push({ name: mount.name, command: mount.command, args: mount.args, env: mount.args.includes(SPAWNED_PROXIES.remoteMcp) ? own(mount.name, mount.env) : acpEnv(mount.env) });
        }
        return servers;
      };

      /** Rule 54: one record per server handed at session/new. */
      const acpMountRecords = (turn: SendTurnInput, servers: ReadonlyArray<{ name: string }>, memoryName: string): McpMountRecord[] => {
        const own = new Map<string, string>();
        if (turn.integrations?.agents) own.set(turn.integrations.agents.serverName ?? "agents", "own:agents");
        if (turn.integrations?.memory) own.set(memoryName, "own:memory");
        if (turn.integrations?.composio) own.set(connectedAppsServerName(turn.integrations.composio.env), "own:connector");
        if (turn.integrations?.browser) own.set("browser", "own:browser");
        if (turn.integrations?.phoneJobs) own.set("phoneJobs", "own:phoneJobs");
        if (turn.integrations?.phone) own.set("phone", "own:phone");
        if (turn.integrations?.computer || turn.integrations?.localComputer) own.set("computer", "own:computer");
        const records: McpMountRecord[] = [];
        for (const server of servers) {
          if (server.name.includes("__")) continue;
          const mountId = own.get(server.name);
          records.push(mountId
            ? { engineName: server.name, mountId, provenance: "own" }
            : { engineName: server.name, mountId: `custom:${server.name}`, provenance: "custom" });
        }
        return records;
      };

      // ── Engine process pool (upstream 4b0dabc6, #1575) ─────────────────
      //
      // A harness with `pooledSessions` keeps the process that served a
      // thread's last turn alive, idle, for the next one, so that turn skips
      // the spawn, `initialize` and `authenticate`. Every child — pooled or
      // not — is wrapped in an `AcpProcess` whose stdout/stderr/exit
      // listeners live as long as the process; the running turn plugs its
      // handlers in as `hooks`, and between turns nothing is brokered.
      //
      // What makes reuse safe (checked in `launch`, all or nothing):
      //  - the spawn contract is unchanged: binary, full argv (model, effort,
      //    permission mode and the `--trust` folder decision all ride argv),
      //    cwd, a digest of the exact child environment and, for an engine
      //    that gates folders, the turn's whole folder-trust record;
      //  - the turn resumes exactly the native session the process holds
      //    (`resumeCursor === sessionId`) and the harness did not ask for a
      //    reset (`sessionReset`, #1562): an edit, a branch switch, a memory
      //    refresh or any rebuilt context therefore never reaches a process
      //    that remembers the abandoned branch;
      //  - the turn is not provider-routed (a routed turn's per-turn home is
      //    removed when its child closes), the harness is not Grok (its
      //    resume binding waits on the previous child's close), the instance
      //    does not bypass permissions, and the turn holds no computer or
      //    browser (see `launch`: work an engine leaves running after
      //    `end_turn` must not outlive those claims);
      //  - nothing retired the thread since: `interruptTurn` and
      //    `resetSession` bump its epoch and close any idle process.
      //
      // The capability tokens the harness puts in `mcpServers` change every
      // turn, so a reused process gets them through `session/load` on its live
      // session, which re-applies the servers (Fuigo: `load_session` on a
      // resident session sends `UpdateMcpServers`); a load it refuses falls
      // back to a fresh process in the same turn.
      //
      // KNOWN LIMIT of the opt-in pool (MURAGE_ACP_POOL=1; per-turn is the default,
      // see `poolingEnabled`): Astra P1 #3, the per-prompt process-tree rebase can absorb a
      // background child that survived into an MCP re-establish. Not fixed.
      //
      // Only a turn that ends cleanly (`end_turn` with something to show)
      // parks its process. A failure, a cancel, an interrupt or a crash
      // closes it exactly as before. An idle process closes
      // after `MURAGE_ACP_POOL_IDLE_MS`, on `interruptTurn` (every Stop, bot
      // delete, stall watchdog and settings change goes through it),
      // `resetSession`, a contract change, a request it sends while idle,
      // its own exit, `stopAll` and `dispose`; and the longest-idle one closes
      // when more than `MURAGE_ACP_POOL_MAX` sit idle.
      interface AcpProcessHooks {
        /** `beforeHandoff`: the frame's first byte arrived while another dispatch (or none, parked) owned the process. */
        line(msg: any, rawChars: number, beforeHandoff: boolean): void;
        stderr(text: string): void;
        notice(text: string): void;
        error(error: Error): void;
        close(code: number | null, signal: NodeJS.Signals | null): void;
      }
      interface AcpProcess {
        steerSession?: string;
        /** DESIGN-WINWARM-1221 C2: the relay whose shims this parked engine kept (the owner's next mounted turn adopts them). */
        keptRelay?: CliMountRelay;
        hookCanon?: CanonSet;
        readonly child: ReturnType<typeof spawnCli>;
        /** This child's stderr for its whole life, parked time included: what a crash card quotes. */
        readonly stderr: EngineStderrCapture;
        /** The home captured from this child's launch environment, even if a later turn takes the process. */
        readonly captureHome: string | null;
        /** unique per process; keys its close observation */
        readonly key: string;
        /** spawn-contract digest; null when this process may never be pooled */
        readonly contractKey: string | null;
        /** the engine home it was started on (scope kind and bot): a login split on that scope drains it */
        readonly scope: { kind: string; bot: string | null } | null;
        /** `initialize`'s answer, paid once per process */
        initResult: any;
        /** the native session live in this process, once a turn parked it */
        sessionId: string | null;
        /** digest of the `mcpServers` that session was established with */
        sessionKey: string | null;
        sessionConfigResult?: any;
        /** MAIN-RULING D5 (n4:24026): the config sets Murage wrote to this process, not yet echoed (session/set_config_option, and
         *  session/set_model as option `model`: the Fuigo row pins its model with set_model, fuigo.ts configureSession) */
        readonly configSent: Array<{ configId: unknown; value: unknown; rpcId: unknown }>;
        /** MAIN-RULING D6 (n4:24026): the MCP server names of the config its session was opened with */
        configServers: readonly string[];
        /** sessions the engine reported MCP-ready, recorded from the first
         *  byte of stdout, so a notification that beats its response is kept */
        readonly mcpReadySessions: Set<string>;
        /** latest `{total, connected}` the engine reported per session */
        readonly mcpProgress: Map<string, { total: number; connected: number }>;
        /** the latest `modelsUpdateNotification` this process sent (ids null: no readable id list) */
        modelsUpdate?: { ids: string[] | null };
        /** Fuigo's launch pick is part of the spawn contract and may be listed before session setup finishes. */
        catalogPick?: {
          id: string;
          listed: boolean;
          phoneFluxFile?: string;
          modelChange?: { sessionId: string; modelId: string };
          confirmation?: { sessionId: string; wireModel: string; reuse: "pin" | "launch" | false };
        };
        loadingSession?: { id: string; switches: number };
        /** availableModels of the last session answer on this process: a pooled turn that reuses the session gets no new
         *  answer, and the list this process already gave still counts (H99 SAFE SEQUENCE (2), "since this process started") */
        sessionModels?: Array<{ modelId?: string; name?: string }>;
        /** the engine build this process runs (acpBuildKey), once a turn waited on it: its
         *  list answer (method-not-found or not) is remembered under it */
        mcpBuildKey?: string;
        /** Who this process serves right now: one mutable record, rebound atomically
         *  when a turn (of any thread) adopts it. `sessionId` is the native session the
         *  owner established on it (null while it is being established); `hooks` are the
         *  running turn's handlers, null while idle. Every inbound frame is checked
         *  against it before anything logs, normalizes or brokers it. */
        owner: { threadId: string; sessionId: string | null; hooks: AcpProcessHooks | null };
        /** sessions this process served for an earlier owner: their frames are foreign */
        readonly retiredSessions: Set<string>;
        /** true once a second thread adopted it: a frame naming no session is then ambiguous */
        transferred: boolean;
        /** the process tree as the running turn's prompt went out, as identities
         *  (pid plus start time; null: none taken) */
        turnBaseline: Promise<ProcessIdentities | null> | null;
        /** the settle-time process-tree check of a parked process */
        parkCheck: Promise<void> | null;
        /** bumped on every park; an async park check answers for its own generation only */
        parkGen: number;
        /** the park generation whose settle check succeeded: only that one may be adopted */
        parkVerified: number;
        /** when it last parked (its turn's end), for the trailing-frame grace */
        parkedAt: number;
        /** why a check that answered after a turn adopted it found it unfit to keep:
         *  that turn's settle closes it instead of parking it */
        unfit: string | null;
        /** what decided the automatic folder answer this process runs under (`trustBasis`); null: it took none */
        trustBasis: string | null;
        /** the wipe guard its environment names, kept for its life (murage-exec-wipe.ts keepWipeGuard); undefined: started without one */
        wipeGuard?: KeptGuard | null;
        /** MAIN-RULING n4:21286 (2): the browser-claim release receipt of the mounted turn that parked it; no turn adopts it while
         *  pending, and false or a rejection closes it */
        browserRelease: Promise<boolean> | null;
        /** the parked process-tree sweep */
        treeTimer: ReturnType<typeof setInterval> | null;
        /** engine requests not yet answered: a process with one open never moves */
        readonly openRequests: Set<string>;
        /** helper (subagent) sessions the engine announced, by child id, with their parent */
        readonly childSessions: Map<string, string>;
        idleTimer: ReturnType<typeof setTimeout> | null;
        closing: boolean;
        dead: boolean;
        /** the close observation `stopAll`/`dispose`/`interruptTurn` wait on
         *  once no turn owns the process */
        poolTeardown: ChildTeardown | null;
        catalogPaths: Set<string>;
        catalogLifetime: ChildTeardown;
      }
      /** Idle processes, by thread. A process owned by a running turn is
       *  never in here. */
      /** ACP-EFFORT W7: the touch record for callers that pass no durable store (group-room member turns): one per driver instance, so it is
       *  empty after a restart, and empty reads as touched. */
      const processEffortTouch: EffortTouchStore = (() => {
        const states = new Map<string, EffortTouch>();
        return { get: id => states.get(id), set: (id, state) => { states.delete(id); states.set(id, state); while (states.size > 512) states.delete(states.keys().next().value!); return true; } };
      })();
      const pool = new Map<string, AcpProcess>();
      /** Close observations of processes no turn owns any more. */
      const poolTeardowns = new TurnTeardowns();
      const mountRelays = new Map<CliMountRelay, { threadId: string; turnId: string }>();
      const ownedMountRelays = (threadId?: string, turnId?: string) =>
        [...mountRelays].filter(([, owner]) => (threadId === undefined || owner.threadId === threadId)
          && (turnId === undefined || owner.turnId === turnId)).map(([relay]) => relay);
      const waitMountRelays = async (threadId?: string, turnId?: string): Promise<boolean> => {
        const results = await Promise.all(ownedMountRelays(threadId, turnId).map(relay => relay.finish()));
        return results.every(Boolean);
      };
      /** Bumped by interruptTurn/resetSession: a turn that started under an
       *  older epoch never parks its process. */
      const threadEpochs = new Map<string, number>();
      /** Fuigo keeps the whole conversation, so the system stack (persona, rules,
       *  skills, tool how-to) that rides the first message of a session is
       *  already in it. Per `thread + native session`, the hash of the stack
       *  that session last accepted; an unchanged stack is not sent again. */
      const systemDelivered = new Map<string, string>();
      // The stored keys a thread has already been told said no (T2): one chip per
      // key per thread, in memory only. A restart may say it once more.

      const epochOf = (threadId: string) => threadEpochs.get(threadId) ?? 0;
      const pendingCatalogSetups = new Map<string, Set<() => void>>();
      const pendingRelayWaits = new Map<string, AbortController>();
      const destinationProbes = new Map<string, { controller: AbortController; settled: Promise<DestinationAnswer>; fence: SendFence }>();
      const retireThread = (threadId: string) => {
        threadEpochs.set(threadId, epochOf(threadId) + 1);
        destinationProbes.get(threadId)?.controller.abort();
        pendingRelayWaits.get(threadId)?.abort();
        for (const retire of pendingCatalogSetups.get(threadId) ?? []) retire();
      };
      const waitDestination = async (threadId: string) => {
        const probe = destinationProbes.get(threadId);
        if (!probe) return;
        let timer: ReturnType<typeof setTimeout>;
        try {
          await Promise.race([probe.settled, new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new ProviderStopUnconfirmedError(DRIVER_KIND, { closeConfirmed: false, reason: "timeout" })), acpStopBudget().maxMs);
          })]);
        } finally { clearTimeout(timer!); }
      };
      let processSeq = 0;
      // Pending timers span replacements, and a pooled process spans turns.
      let nextRpcId = 1;
      let disposed = false;
      /** STOP-FENCE: one fence per send from sendTurn entry (send-fence.ts). Stop All retires every thread with a pending fence. */
      const fences = createSendFences({ epochOf, disposed: () => disposed,
        owner: (threadId) => {
          const turnActive = active.get(threadId);
          if (turnActive) return { kind: prewarmTurnIds.has(turnActive.turnId) ? "prewarm" : "send" };
          const probe = destinationProbes.get(threadId);
          return probe ? { kind: probe.fence.kind } : null;
        } });
      /** O3: cancel the pending prewarm on a thread and abort the destination probe IT owns (never a real send's). No epoch move, no gate release. */
      const cancelPrewarm = (threadId: string): boolean => {
        const killed = fences.cancelPrewarm(threadId);
        if (killed) { const probe = destinationProbes.get(threadId); if (probe && probe.fence.kind === "prewarm") probe.controller.abort(); }
        return killed;
      };

      const writeTo = (threadId: string, proc: AcpProcess, obj: unknown, done?: ApprovalWriteCallback, requestUrl?: string, binding?: SendTurnInput["releaseBinding"], beforeWrite?: () => void, release?: <T>(wire: string, write: () => T) => T) => {
        const out = obj as { id?: unknown; method?: unknown; result?: unknown; error?: unknown; params?: any } | null;
        // MAIN-RULING D5 (n4:24026): the engine's config_option_update is status only as the echo of a set Murage sent HERE
        const set = out?.method === "session/set_config_option" ? { configId: out.params?.configId, value: out.params?.value, rpcId: out.id }
          : out?.method === "session/set_model" ? { configId: "model", value: out.params?.modelId, rpcId: out.id } : null;
        if (set) { proc.configSent.push(set); if (proc.configSent.length > 8) proc.configSent.shift(); }
        registerBusyloopRequestSite(fluxRouteFor(requestUrl), writeAcpResponse(proc.child.stdin, obj, (error, accepted) => {
          if (!error) {
            if (out && out.id !== undefined && out.method === undefined && (out.result !== undefined || out.error !== undefined)) {
              proc.openRequests.delete(String(out.id));
            }
            appendNative(threadId, { dir: "out", source: SOURCE, msg: nativeLogMessage(obj) });
          } else if (!done) console.warn(`acp write thread=${threadId} error=${approvalWriteReason(error)}`);
          done?.(error, accepted);
        }, requestUrl, binding ?? null, beforeWrite, release));
      };

      /** MAIN-RULING P15 D5 D6 (n4:24026) for a prompt-scoped process: a server_status is status only for a server in `servers` (its
       *  session's config) while mcpServerStatusIsConfig holds; a config_option_update only as the echo of a set Murage wrote to this
       *  process with the same option and value (each set answers one echo). Anything else is stale. */
      const pscopeStatusChecks = (proc: AcpProcess, servers: readonly string[], ownSessionId: string | null): PromptScopeStatusChecks => ({
        serverStatus: (params) => typeof (params as { name?: unknown } | null)?.name === "string" && servers.includes((params as { name: string }).name)
          && acpConfigNotification("_fuigo/mcp/server_status", params, [...servers], ownSessionId),
        configEcho: (update) => {
          const options = (update as { configOptions?: unknown } | null)?.configOptions;
          if (!Array.isArray(options)) return false;
          const at = proc.configSent.findIndex(set => options.some((option: any) => option?.id === set.configId && option?.currentValue === set.value));
          if (at < 0) return false;
          proc.configSent.splice(at, 1);
          return true;
        },
      });

      /** Remove this exact process from the driver pool, under whatever thread it is
       *  parked. True if it was there. */
      const unpool = (proc: AcpProcess): boolean => {
        let found = false;
        for (const [key, parked] of [...pool]) if (parked === proc) { pool.delete(key); found = true; }
        return found;
      };

      /** The ownership fence: a frame is the current owner's only when it names the
       *  owner's session (or, while that is still being established, any session but one
       *  this process served before). A foreign notification is dropped and a foreign
       *  request refused with an error, both logged without their content. A request
       *  that names no session on a process that has served another owner is ambiguous,
       *  and refused the same way. Engine MCP-readiness reports are bookkeeping per
       *  session id and pass. True when the frame may go on. */
      const fenceFrame = (proc: AcpProcess, msg: any): boolean => {
        if (!msg || typeof msg !== "object" || typeof msg.method !== "string") return true; // a response: matched by id
        if (msg.id === undefined && (msg.method === support.mcpReadyNotification || msg.method === support.mcpProgressNotification)) return true;
        const named = msg.params?.sessionId;
        // a helper's own session speaks for the session that started it
        const sid = typeof named === "string" && named ? proc.childSessions.get(named) ?? named : null;
        const owned = proc.owner.sessionId;
        // A process that has served more than one owner admits only frames that name
        // the current owner's (pinned) session: a sessionless one, or one naming any
        // other session, is ambiguous and refused.
        const foreign = proc.transferred
          ? !sid || !owned || sid !== owned
          : sid
            ? (owned ? sid !== owned : proc.retiredSessions.has(sid))
            : msg.id !== undefined && proc.retiredSessions.size > 0;
        // A helper announcement keeps its real owner, even an earlier one: a late
        // helper of a retired session stays mapped to that session, never adopted.
        const announced = msg.params?.update?.child_session_id;
        if (sid && typeof announced === "string" && announced && announced !== sid && !proc.childSessions.has(announced)) {
          proc.childSessions.set(announced, sid);
        }
        if (!foreign) {
          if (msg.id !== undefined) proc.openRequests.add(String(msg.id));
          return true;
        }
        const threadId = proc.owner.threadId;
        appendNative(threadId, { dir: "in", source: SOURCE, msg: { acpForeignFrame: { method: msg.method, request: msg.id !== undefined } } });
        console.info(`acp foreign frame dropped thread=${threadId} method=${msg.method} request=${msg.id !== undefined}`);
        if (msg.id !== undefined) {
          writeTo(threadId, proc, { jsonrpc: "2.0", id: msg.id, error: { code: -32002, message: "that session is not active on this connection" } });
        }
        return false;
      };

      /** Close a process nobody may use again. `keepHooks` leaves the running
       *  turn's handlers attached, so the turn still observes the exit it
       *  asked for (its stop path); otherwise the process is detached first. */
      /** The hook detach of a close, run once by a fenced settle (nativecrash ORD-ACP): hooks null, the pool teardown tracked, the stop recorded. */
      const detachFenced = (threadId: string, proc: AcpProcess) => {
        proc.owner.hooks = null;
        proc.poolTeardown ??= poolTeardowns.track(threadId, proc.key, proc.child);
        proc.poolTeardown.markStopRequested();
      };
      const closeProcess = (
        threadId: string,
        proc: AcpProcess,
        why: string,
        options: { keepHooks?: boolean; observer?: Parameters<typeof killCliTree>[1] } = {},
      ) => {
        if (proc.idleTimer) clearTimeout(proc.idleTimer);
        proc.idleTimer = null;
        stopTreeSweep(proc);
        unpool(proc);
        warmPool.release(proc);
        proc.keptRelay?.closeKept(); proc.keptRelay = undefined;
        if (!options.keepHooks) detachFenced(threadId, proc);
        proc.poolTeardown?.markStopRequested();
        proc.catalogLifetime.markStopRequested();
        const first = !proc.closing;
        proc.closing = true;
        // Only a process that could have been pooled logs its close: every other
        // harness keeps exactly the native log it had.
        if (first && proc.contractKey !== null) {
          appendNative(threadId, { dir: "out", source: SOURCE, msg: { acpPool: "close", reason: why } });
          console.info(`acp close thread=${threadId} reason=${why}`);
        }
        // A turn's own stop may repeat, as it always could (an interrupt
        // before the session existed, then its settle); a pool close does not.
        if (first || options.keepHooks) killCliTree(proc.child, options.observer);
      };

      /** Wrap a freshly spawned child. Its listeners outlive any one turn. */
      const openProcess = (threadId: string, child: ReturnType<typeof spawnCli>, contractKey: string | null, scope: { kind: string; bot: string | null } | null, captureHome: string | null): AcpProcess => {
        const proc: AcpProcess = {
          child,
          stderr: new EngineStderrCapture(),
          captureHome,
          key: `acp-process-${++processSeq}`,
          contractKey,
          scope,
          initResult: null,
          sessionId: null,
          sessionKey: null,
          configSent: [],
          configServers: [],
          mcpReadySessions: new Set(),
          mcpProgress: new Map(),
          owner: { threadId, sessionId: null, hooks: null },
          retiredSessions: new Set(),
          transferred: false,
          turnBaseline: null,
          parkCheck: null,
          parkGen: 0,
          parkVerified: -1,
          unfit: null,
          trustBasis: null,
          browserRelease: null,
          parkedAt: 0,
          treeTimer: null,
          openRequests: new Set(),
          childSessions: new Map(),
          idleTimer: null,
          closing: false,
          dead: false,
          poolTeardown: null,
          catalogPaths: new Set(),
          catalogLifetime: new ChildTeardown(child),
        };
        proc.catalogLifetime.onClosed(() => {
          for (const path of proc.catalogPaths) retireCloudMcpCatalog(path);
          clearMcpListed(proc.catalogPaths);
          proc.catalogPaths.clear();
          proc.wipeGuard?.drop();
        });
        // Line framing (A4): the splitter decodes UTF-8 only for complete
        // lines, so multibyte characters that straddle two reads stay intact.
        // No frame size limit (MAIN-RULING cause22-no-transport-caps). One per
        // process, so a line cut across two turns is not lost.
        // design-1022-grokwarm r2 B3 (r3.4 (3c)(i)): a frame's owner is fixed by its FIRST byte. The dispatch that owned the
        // process when a chunk arrived owns every frame that starts in that chunk; the frame the splitter still holds keeps
        // the owner its first byte arrived under. Keyed by the dispatch's line handler (null while parked).
        let frameOwner: AcpProcessHooks["line"] | null = null;
        let chunkOwner: AcpProcessHooks["line"] | null = null;
        /** The owner the next delivered frame's first byte arrived under; the frame after it starts under the current chunk's owner. */
        const nextFrame = (): AcpProcessHooks["line"] | null => { const startedUnder = frameOwner; frameOwner = chunkOwner; return startedUnder; };
        const onStdoutLine = (line: string, startedUnder: AcpProcessHooks["line"] | null) => {
          if (!line.trim()) return;
          const hooks = proc.owner.hooks;
          if (!hooks) { idleLine(proc.owner.threadId, proc, line); return; }
          let msg: any;
          try { msg = registerBusyloopPayloadSite("read", JSON.parse(line)); } catch { return; }
          if (msg && typeof msg === "object") hooks.line(msg, line.length, startedUnder !== hooks.line);
        };
        const lines = createBoundedLineSplitter({
          onLine: (line) => onStdoutLine(line, nextFrame()),
          // 1.0.21 group B (cause22-eng-design3-fable/DESIGN.md B): a line past the string limit, fitted. R1 a request to us
          // (fs/*, terminal/*, session/request_permission) is never run or shown on cut text: its exact id gets the -32000
          // line. R2 anything else goes to the same handler (session/prompt resolves with the engine's own stopReason), then
          // the running turn is marked and the owner told once. A mark, never a stop.
          onFit: (line: string, fit: LineFit) => {
            const startedUnder = nextFrame();
            let msg: any;
            try { msg = registerBusyloopPayloadSite("read", JSON.parse(line)); } catch { msg = null; }
            if (msg && typeof msg === "object" && !Array.isArray(msg) && msg.method !== undefined && msg.id !== undefined && msg.id !== null) {
              const answer = lineCutAnswer({ id: msg.id, call: true, limit: fit.limit, bytes: fit.units });
              if (answer) writeTo(proc.owner.threadId, proc, registerBusyloopPayloadSite("read", JSON.parse(answer)));
              return;
            }
            onStdoutLine(line, startedUnder);
            const hooks = proc.owner.hooks;
            if (!hooks) return;
            try { acpOutsideHooks?.mark(proc.owner.threadId, "outside tool", "acp-line-fitted"); } catch { /* the server's mark failed: it fails closed on its side */ }
            if (!fittedNoticed.has(hooks)) { fittedNoticed.add(hooks); hooks.notice(LINE_FITTED_NOTICE); }
          },
        });
        child.stdout.on("data", (chunk: Buffer) => {
          chunkOwner = proc.owner.hooks?.line ?? null;
          if (lines.bufferedBytes === 0) frameOwner = chunkOwner;
          try { lines.push(chunk); } finally {
            if (lines.bufferedBytes === 0) frameOwner = null;
            chunkOwner = null;
          }
        });
        registerIntake(proc.owner.threadId, child.stdout, child);
        // No size limit on a stderr line and no count limit on notices (MAIN-RULING cause22-no-transport-caps).
        const notices = createBoundedLineSplitter({
          onLine: (line) => {
            if (!proc.owner.hooks || proc.closing || proc.dead || !line.startsWith("Fuigo: ")) return;
            // Fuigo's one-time user notices are single lines starting exactly "Fuigo: "
            // (its log output never does). Redact the complete line before the display limit,
            // which keeps a whole memory-move notice including its folder paths.
            proc.owner.hooks.notice(redactSecretsInText(stripVTControlCharacters(line)).trim().slice(0, 1200));
          },
        });
        child.stderr.on("data", (chunk: Buffer) => {
          proc.stderr.push(chunk);
          proc.owner.hooks?.stderr(String(chunk));
          if (SOURCE === "fuigo.acp") notices.push(chunk);
        });
        // Exit or error: this exact process leaves the driver pool and the shared warm
        // pool, whichever thread it serves now.
        child.on("error", (error) => {
          proc.dead = true;
          if ([...pool.values()].includes(proc)) closeProcess(proc.owner.threadId, proc, "error");
          warmPool.release(proc);
          proc.owner.hooks?.error(error);
        });
        child.on("close", (code, signal) => {
          proc.dead = true;
          // C2 close duty (W8): an engine that dies while parked takes its kept listener and shim sockets with it
          proc.keptRelay?.closeKept(); proc.keptRelay = undefined;
          trustCaptureExit(proc.sessionId ?? proc.owner.sessionId, code, signal);
          notices.close();
          if (proc.idleTimer) clearTimeout(proc.idleTimer);
          proc.idleTimer = null;
          stopTreeSweep(proc);
          if (unpool(proc)) appendNative(proc.owner.threadId, { dir: "in", source: SOURCE, msg: { acpPool: "exited", code, signal } });
          warmPool.release(proc);
          proc.owner.hooks?.close(code, signal);
        });
        return proc;
      };

      /** Output of a process no turn owns. Notifications are only recorded;
       *  a request means the engine is acting with nobody to answer it, so it
       *  is answered (never left blocking) and the process is retired. */
      const idleLine = (threadId: string, proc: AcpProcess, line: string) => {
        if (!line.trim()) return;
        let msg: any;
        try {
          msg = registerBusyloopPayloadSite("read", JSON.parse(line));
        } catch {
          return;
        }
        recordModelChange(proc, msg);
        const scopedParked = warmAcpReuseOn(support.driverKind) && promptScopeAdvertised(proc.initResult) && keptFuigoFloorMet(proc.initResult);
        const idleParams = msg?.params;
        const idleUpdate = idleParams?.update?.sessionUpdate;
        const idleMeta = idleParams?._meta;
        const titleUpdate = idleUpdate === "session_info_update";
        // MAIN-RULING n4:25834: retain the receipt for the parked frame without retaining its title.
        const discardTitle = scopedParked && isExactTitleFrame(msg, proc.sessionId);
        const idleLogged = discardTitle ? { method: msg.method, params: { update: { sessionUpdate: idleUpdate } } } : nativeLogMessage(msg);
        appendNative(threadId, { dir: "in", source: SOURCE, msg: idleLogged }, idleLogged === msg ? { rawChars: line.length } : undefined);
        if (discardTitle) return;
        if (msg.id !== undefined && msg.method) {
          // answered (never left blocking), never handed to a handler
          writeTo(threadId, proc, msg.method === "session/request_permission"
            ? { jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "cancelled" } } }
            : FUIGO_FOLDER_TRUST_METHODS.has(msg.method)
            ? { jsonrpc: "2.0", id: msg.id, result: { outcome: "reject" } }
            : { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "no turn is running" } });
          closeProcess(threadId, proc, `post-turn-activity frame=${String(msg.method).slice(0, 64)}`);
          return;
        }
        // The turn is over: any session update now (a tool call, a helper's report,
        // turn_completed, a new prompt cycle) is the engine acting with nobody
        // watching, after its folder lease is gone. It is closed at once, its whole
        // tree, and never adopted. Only pure text/usage trailing the turn's end by
        // under TRAILING_FRAME_MS is let through.
        // P15 REOPENED (n4:23776): a parked prompt-scoped Fuigo's own idle notifications and status echoes (promptId null) may
        // arrive after it parked; they are read and ignored like the in-turn ones. Anything carrying work still closes it below.
        const parkedStatusMethods = new Set([support.mcpReadyNotification, support.mcpProgressNotification, support.modelsUpdateNotification].filter((m): m is string => typeof m === "string"));
        const engineIdle = scopedParked && (pscopeEngineIdle(msg) || classifyPromptScope(msg, new Set(), parkedStatusMethods, pscopeStatusChecks(proc, proc.configServers, proc.sessionId)) === "status");
        // ...and on such an engine any other frame without a promptId closes it, whatever it carries (ASTRA r46: an unlisted
        // method with a metadata-shaped update must not pass as trailing metadata)
        const promptless = !(idleMeta !== null && typeof idleMeta === "object" && (typeof idleMeta.promptId === "string" || typeof idleMeta.originPromptId === "string"));
        if (scopedParked && (titleUpdate || (msg.method && promptless && !engineIdle))) {
          closeProcess(threadId, proc, `post-turn-activity frame=${String(msg.method).slice(0, 64)}`);
          return;
        }
        const isUpdate = msg.method === "session/update" || typeof idleUpdate === "string";
        if (msg.method && isUpdate && !engineIdle) {
          const trailing = (typeof idleUpdate === "string" && TRAILING_FRAME_UPDATES.has(idleUpdate) && Date.now() - proc.parkedAt < TRAILING_FRAME_MS && !carriesWork(msg))
            || isPureMetadata(msg, typeof idleUpdate === "string" ? idleUpdate : msg.method);
          if (!trailing) {
            const frame = String(typeof idleUpdate === "string" ? idleUpdate : msg.method).slice(0, 64);
            closeProcess(threadId, proc, `post-turn-activity frame=${frame}`);
            return;
          }
        }
        // ...and anything else on a kept prompt-scoped engine still closes it, a notification with no update included (an
        // unlisted method, a queue naming another prompt): MAIN-RULING n4:23776 "anything else without a promptId still closes it"
        if (scopedParked && msg.method && !isUpdate && !engineIdle) {
          closeProcess(threadId, proc, `post-turn-activity frame=${String(msg.method).slice(0, 64)}`);
          return;
        }
        if (support.mcpReadyNotification && msg.method === support.mcpReadyNotification) {
          const readyId = msg.params?.sessionId;
          if (typeof readyId === "string" && readyId) proc.mcpReadySessions.add(readyId);
        }
        if (support.mcpProgressNotification && msg.method === support.mcpProgressNotification) recordMcpProgress(proc, msg.params);
        if (support.modelsUpdateNotification && msg.method === support.modelsUpdateNotification) recordModelsUpdate(proc, msg.params);
      };

      /** Fuigo's own word that a session's model changed. Idle changes also invalidate a kept pin. */
      const recordModelChange = (proc: AcpProcess, msg: any) => {
        const pick = proc.catalogPick, update = msg?.params?.update;
        const automatic = update?.sessionUpdate === "model_auto_switched";
        if (msg.id !== undefined || (!automatic && update?.sessionUpdate !== "model_changed") || !MODEL_CHANGE_METHODS.has(msg.method)
          || msg.params._meta?.isReplay === true || typeof msg.params.sessionId !== "string") return;
        const { sessionId } = msg.params;
        // another session's change never hides the one of the session in use
        const loading = proc.loadingSession;
        const ownedSession = loading?.id ?? proc.owner.sessionId;
        if (ownedSession && sessionId !== ownedSession) return;
        if (automatic) {
          if (!pick) return DRIVER_KIND === "fuigoAgent" ? "switched" : undefined;
          delete pick.confirmation;
          if (!loading) return "switched";
          // A load notice can beat the load reply. An exact set_model can still restore the pick.
          loading.switches++;
          return;
        }
        if (!pick || typeof update.model_id !== "string") return;
        if (update.model_id === pick.id && fuigoSignInOf(pick.id)) return;
        pick.modelChange = { sessionId, modelId: update.model_id };
        // Fuigo 1.0.51 publishes the picker id here, while set_model answers with the wire id.
        const confirmation = pick.confirmation;
        if (confirmation && sessionId === confirmation.sessionId && update.model_id !== pick.id && update.model_id !== confirmation.wireModel) {
          delete pick.confirmation;
          return "changed";
        }
      };

      const recordModelsUpdate = (proc: AcpProcess, params: unknown) => {
        const pick = proc.catalogPick;
        if (pick) {
          // Fuigo needs proof of one listed pick and retains only that fact.
          if (!pick.listed) pick.listed = acpModelIdsIn(params, Infinity)?.includes(pick.id) === true;
        } else {
          proc.modelsUpdate = { ids: acpModelIdsIn(params) };
        }
      };

      /** Keep the engine's latest connect counts for a session. */
      const recordMcpProgress = (proc: AcpProcess, params: any) => {
        const id = params?.sessionId;
        const total = Number(params?.total), connected = Number(params?.connected);
        if (typeof id !== "string" || !id || !Number.isFinite(total) || !Number.isFinite(connected)) return;
        proc.mcpProgress.set(id, { total, connected });
      };

      const stopTreeSweep = (proc: AcpProcess) => {
        if (proc.treeTimer) clearInterval(proc.treeTimer);
        proc.treeTimer = null;
      };
      /** Still parked and untouched: nobody adopted or closed it meanwhile. */
      const stillParked = (proc: AcpProcess) => !proc.closing && !proc.dead && proc.owner.hooks === null && [...pool.values()].includes(proc);
      /** Windows: whether the engine's job holds a process this engine-tree listing did not reach (a tool's child whose parent
       *  exited). Members the listing reached are judged by it: baseline ones are the engine's own, new ones are fresh. The
       *  launcher's own children (its console host) have the live launcher as parent, which no tool's child can have. Null when
       *  the job or a member's parent cannot be read. */
      const jobOutsideTree = async (proc: AcpProcess, tree: { fresh: ProcessIdentities; alive: ProcessIdentities }): Promise<boolean | null> => {
        const extra = cliJobExtraPids(proc.child);
        if (!extra) return null;
        const unreached = extra.filter((pid) => !tree.alive.has(pid) && !tree.fresh.has(pid));
        if (!unreached.length) return false;
        const seen = await processParentsAndArgs(unreached).catch(() => null);
        if (!seen) return null;
        const outside = unreached.filter((pid) => seen.has(pid) && seen.get(pid)!.ppid !== proc.child.pid).length;
        if (outside) console.log(`acp job-outside-tree thread=${proc.owner.threadId} members=${extra.length + 2} outside=${outside}`);
        return outside > 0;
      };
      /** The process-tree guard of a parked process. A child beyond the turn's
       *  baseline (a shell a tool left running) closes it and its whole tree; a
       *  probe that cannot answer means it is not proven idle, and it closes too. */
      const guardParkedTree = (threadId: string, proc: AcpProcess) => {
        const pid = engineProcessPid(proc.child); // host PID of the engine, behind the job launcher or Linux cage
        const pending = proc.turnBaseline;
        const gen = proc.parkGen;
        if (!pid || !pending) { closeProcess(threadId, proc, "process probe has no baseline"); return; }
        const check = (async () => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const baseline = await Promise.race([
            pending,
            new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), TREE_BASELINE_WAIT_MS); }),
          ]).finally(() => clearTimeout(timer));
          const verdict = async (): Promise<string | null> => {
            if (!baseline) return "process probe has no baseline";
            const tree = await untrackedIdentified(pid, baseline);
            if (!tree) return "process probe unavailable";
            if (process.platform === "win32") {
              const outside = await jobOutsideTree(proc, tree);
              if (outside === null) return "process probe unavailable";
              if (outside) return "post-turn-descendant";
            }
            return tree.fresh.size ? "post-turn-descendant" : null;
          };
          const first = await verdict().catch(() => "process probe failed");
          // a later park of the same process owns its own check; this answer is stale
          if (proc.parkGen !== gen) return;
          if (!stillParked(proc)) {
            // Adopted before the answer came (a send right after the settle): the
            // turn runs, and its settle closes the process rather than keep it.
            if (first && !proc.closing && !proc.dead) proc.unfit = first;
            return;
          }
          if (first) { closeProcess(proc.owner.threadId, proc, first); return; }
          proc.parkVerified = gen;
          stopTreeSweep(proc);
          proc.treeTimer = setInterval(() => {
            void verdict().catch(() => "process probe failed").then((why) => {
              if (why && stillParked(proc)) closeProcess(proc.owner.threadId, proc, why);
            });
          }, PARKED_TREE_CHECK_MS);
          proc.treeTimer.unref?.();
        })().catch(() => { if (stillParked(proc)) closeProcess(proc.owner.threadId, proc, "process probe failed"); })
          .finally(() => { if (proc.parkCheck === check) proc.parkCheck = null; });
        proc.parkCheck = check;
      };

      /** A reused process's tree against the baseline its park check verified.
       *  A new pid is admitted only as a verified MCP server replacement: its
       *  parent is the engine, and its argv is exactly one of the servers this
       *  turn hands over (command plus args). Anything else is a leftover (a
       *  child that started after the park check). A probe that cannot answer
       *  admits nothing and reports why. The returned baseline holds only
       *  identities (pid plus start time) this listing confirmed alive, plus the
       *  admitted replacements: an exited MCP server's pid is dropped, so a
       *  process that later gets that pid is never exempt. */
      const reconcileReusedTree = async (proc: AcpProcess, servers: ReadonlyArray<{ name: string; command: string; args: string[] }>,
        retainedShims?: ReadonlyMap<string, number>): Promise<{ baseline: ProcessIdentities; leftover: string | null }> => {
        const pid = engineProcessPid(proc.child); // a replacement MCP child's parent is the engine's host PID, including under bwrap
        const verified = proc.turnBaseline ? await proc.turnBaseline.catch(() => null) : null;
        if (!pid || !verified) return { baseline: new Map(), leftover: "process probe has no baseline" };
        const tree = await untrackedIdentified(pid, verified).catch(() => null);
        if (!tree) return { baseline: new Map(), leftover: "process probe unavailable" };
        const baseline: ProcessIdentities = new Map(tree.alive);
        // Windows, last: every member of the engine's job must be one of the processes proven here, wherever it hangs
        const provenJob = async (leftover: string | null) => {
          const extra = leftover ? [] : await unexplainedJobMembers(proc.child, new Set(baseline.keys()));
          return { baseline, leftover: leftover ?? (!extra ? "process probe unavailable" : extra.length ? "pre-prompt-leftover" : null) };
        };
        if (!tree.fresh.size && !retainedShims) return provenJob(null);
        const seen = await processParentsAndArgs(new Set([...tree.fresh.keys(), ...(retainedShims?.values() ?? [])])).catch(() => null);
        if (!seen) return { baseline: new Map(), leftover: "process probe unavailable" };
        // argvIsServer: on Windows the native list gives the argv array, so every argument must match whole (unreadable argv
        // matches nothing); ps gives only the joined line, so there argv that differ only in how spaces split them compare equal.
        // The other checks (parent is the engine, started after the park check as this same process) still apply.
        let leftover: string | null = null;
        if (retainedShims) for (const server of servers) {
          const shim = retainedShims.get(server.name);
          const entry = shim === undefined ? undefined : seen.get(shim);
          if (!entry || !entry.start || baseline.get(shim!) !== entry.start || entry.ppid !== pid || !argvIsServer(entry, [server])) {
            leftover = "pre-prompt-leftover";
          }
        }
        for (const [child, start] of tree.fresh) {
          const entry = seen.get(child);
          if (!entry) continue; // the OS confirmed it exited since the listing
          // the same process the listing saw (a known start that still matches)
          const same = start !== "" && entry.start === start;
          if (same && entry.ppid === pid && argvIsServer(entry, servers)) baseline.set(child, start);
          else leftover = "pre-prompt-leftover";
        }
        return provenJob(leftover);
      };

      /** Hand a still-healthy process back to the pool for this thread. */
      const parkProcess = (threadId: string, proc: AcpProcess, sessionId: string, hold: boolean, bot: string | undefined, ownerActivityOnly: boolean) => {
        // the next intent warm resumes this conversation
        lastTurns.patch(threadId, { resumeCursor: sessionId, sessionReset: false });
        proc.owner.hooks = null;
        proc.parkedAt = Date.now();
        proc.parkGen += 1;
        proc.sessionId = sessionId;
        proc.owner.sessionId = sessionId;
        proc.poolTeardown ??= poolTeardowns.track(threadId, proc.key, proc.child);
        const previous = pool.get(threadId);
        if (previous && previous !== proc) closeProcess(threadId, previous, "replaced");
        pool.set(threadId, proc);
        // The shared warm pool keeps at most one idle spare for this engine
        // kind (and none past the activity window or after a background turn).
        void warmPool.markIdle(proc, {
          // design-1022-grokwarm r2 P / C7: the member names the bot whose owner turn it served (`scope` stays the login home)
          engine: "acp", threadId, pid: () => proc.child.pid, spawnedAt: spawnedAtOf(proc.child), ...(proc.scope ? { scope: proc.scope } : {}), ...(bot ? { bot } : {}),
          background: !hold && backgroundThreads.has(threadId), hold, ownerActivityOnly,
          // adopted by a turn (or replaced): not idle, whatever the shared pool holds
          busy: () => pool.get(threadId) !== proc || proc.owner.hooks !== null,
          close: (reason) => closeProcess(threadId, proc, reason),
          confirmClosed: () => poolTeardowns.wait(threadId, proc.key, acpStopBudget()).then(result => ({ confirmed: result.closeConfirmed })),
        });
        if (proc.idleTimer) clearTimeout(proc.idleTimer);
        proc.idleTimer = setTimeout(() => closeProcess(threadId, proc, "idle"), poolIdleMs());
        proc.idleTimer.unref?.();
        appendNative(threadId, { dir: "out", source: SOURCE, msg: { acpPool: "park" } });
        // An intent warm sends no prompt: its tree as it parks is its baseline.
        if (hold || !proc.turnBaseline) proc.turnBaseline = engineProcessPid(proc.child) ? descendantIdentities(engineProcessPid(proc.child)!).catch(() => null) : Promise.resolve(null);
        guardParkedTree(threadId, proc);
      };

      /** > 0 while Murage removes a deleted conversation from the engine's files (holdIdle): nothing is parked or warmed. */
      let idleHeld = 0;
      /** Close the idle process of one thread (none is fine). */
      const closeIdle = (threadId: string, why: string) => {
        const idle = pool.get(threadId);
        if (idle) closeProcess(threadId, idle, why);
      };

      const backgroundThreads = new Set<string>();
      /** The spawn inputs of each thread's last user turn, memory only (never written to
       * disk): what an intent warm starts the next engine from. */
      const lastTurns = createTurnMemory<SendTurnInput>();
      const prewarming = createPrewarmGate();
      /** The process each in-flight prewarm owns right now (read live from the turn, so a
       *  replacement is followed), for a takeover to end through its owned process tree. */
      const prewarmChildren = new Map<string, { child: () => ReturnType<typeof spawnCli> | null; fence: SendFence }>();
      const threadCatalogs = new Map<string, ToolMount>();
      const budgetStore = support.toolBudget ? openCodeToolLimitStore(DATA_DIR) : null;
      const emitCapturedSource = emit;
      const sendTurnFenced = async (turn: SendTurnInput, fence: SendFence, sentAt: number, holdWait: RelayHoldWait): Promise<{ turnId: string }> => {
        const source = turn.prewarm ? undefined : turn.sourceContext;
        const emit = (event: RuntimeEvent) => emitCapturedSource(event, source);
        assertNativeIngressAdmission(turn, support.driverKind);
        // c22: an owner connector-only turn starts out mounted (relay-hold wait kept, never prewarmed) and leaves the relay
        // only once the provider and Flux gates below have passed
        let mounted = mountedTurn(turn);
        const ownerPassCandidate = mounted && ownerConnectorPassThrough(turn, support);
        assertConsumingMountAdmission(turn, "server");
        if (mounted && turn.prewarm) throw new Error("MOUNTED_PREWARM_REFUSED");
        if (mounted) {
          // Completion can precede the previous relay's confirmed teardown.
          // Retain quarantine while that bounded confirmation is in flight.
          const cancellation = new AbortController();
          pendingRelayWaits.set(turn.threadId, cancellation);
          let stopped!: () => void;
          const cancelled = new Promise<void>(resolve => { stopped = resolve; });
          cancellation.signal.addEventListener("abort", stopped, { once: true });
          try {
            const released = relayHoldReleased(turn, CLI_CALLER_DEADLINE_MS, cancellation.signal, holdWait);
            if (released) await Promise.race([released, cancelled]);
            fence.check("mount-relay-stop");
            assertConsumingMountAdmission(turn, "server");
          } finally {
            cancellation.signal.removeEventListener("abort", stopped);
            cancellation.abort();
            pendingRelayWaits.delete(turn.threadId);
          }
        }
        let boundMounted = mounted;
        // Validate capacity before probes or an engine process can be started (an engine with its own tool rail cannot take a mount).
        // No count of MCP servers refuses the turn (MAIN-RULING cause22-no-transport-caps).
        if (mounted && support.ownTools) refuseDirect(turn, "3105");
        turn = { ...turn, cwd: programFolderOrThrow(turn) };
        const { threadId } = turn;
        const scopedFuigoRequested = warmAcpReuseOn(support.driverKind) && (process.platform !== "win32" || !mounted || windowsKeptMountsOnly(turn));
        const wasActive = scopedFuigoRequested && warmPool.activityFor(threadId).active;
        /** P15 (SEAN-RULED n4:20686): the decided owner's own mounted turn on a prompt-scoped Fuigo may hand its process to the same
         *  owner's next turn. Each turn starts fresh backing children and admission. Ordinary mounts may keep the engine's shim
         *  connections after C3 verifies the new catalog. The relay refuses every call whose origin is not one of this
         *  dispatch's prompts (Fuigo A7). Any other mounted turn keeps the single-use retire below. Read live: c22 may unmount.
         *  MAIN-RULING n4:20700 (1)(2): both flags (warm.acpReuse via scopedFuigoRequested, and warm.s2r); the Fuigo floor is 1.0.51
         *  (MAIN-RULING n4:22545): promptScope advertised + the reported version (pscopeEligible): an older or unknown Fuigo spawns. */
        const mountedReuseRefusal = () =>
          !boundMounted ? "mount-not-bound"
          : !scopedFuigoRequested ? "scoped-fuigo-disabled"
          : !warmS2rOn() ? "warm-s2r-disabled"
          : turn.warmIdentity?.audience !== "owner" || turn.warmIdentity.decidedOwner !== true || turn.hostPowerOwnerTurn !== true ? "owner-required"
          : turn.prewarm ? "mounted-prewarm"
          : turn.providerRoute ? "provider-route"
          : null;
        const mountedReuse = () => mountedReuseRefusal() === null;
        let preparedMounts: ReturnType<typeof prepareCliMounts> | undefined;
        if (!turn.prewarm) {
          if (turn.background) backgroundThreads.add(threadId); else backgroundThreads.delete(threadId);
          if (!turn.background) { warmPool.noteTurn(turn.warmIdentity, threadId); warmPool.sent(threadId);
            if (mounted) lastTurns.forget(threadId); else lastTurns.remember(threadId, spawnInputsOf(turn)); }
          // An intent warm is still starting this thread's engine: take it over, never fail as busy.
          if (prewarming.has(threadId) && !(await prewarming.wait(threadId))) {
            fence.check("takeover"); // G1
            // cancel it, wait for its slot, end the process it owns if it will not go: all
            // within one hard bound, after which this send fails clearly (never "already running")
            const freed = await prewarming.takeOver(threadId, {
              stop: () => cancelPrewarm(threadId) || active.get(threadId)?.stop("unspecified"), // O3
              child: () => prewarmChildren.get(threadId)?.child(),
              slotBusy: () => active.has(threadId),
            });
            // c16: a prewarm holding no slot never started its engine, and its fence is killed, so it spawns nothing (G8):
            // release its gate entry (P-FENCE 2) and send on this turn's own engine. One that holds a slot still fails clearly.
            if (!freed && active.has(threadId)) {
              console.warn(`acp prewarm takeover thread=${threadId} failed=true reason=prewarm did not stop within bound`);
              throw new Error(TAKEOVER_FAILED_MESSAGE);
            }
            if (!freed) prewarming.abandon(threadId);
          }
        }
        // Murage's Full access still stops before deleting outside its
        // folder, paying and messaging someone new (server/stop-line.ts). That
        // holds only if the engine asks, so under it a fullAuto instance runs
        // this turn as a normal one (argv, session mode, permission replies)
        // and Murage answers every ask that is not one of the three at once. A project turn at "Ask before every change" (design r4 5.4)
        // runs as a normal one too, so each change is an ask.
        const turnConfig: AcpConfig = (turn.stopLine || turn.routeAsks || turn.askEveryChange === true) && config.fullAuto ? { ...config, fullAuto: false } : config;
        // The Ask hard stop (ask-stop.ts): this engine cannot ask before every change, so at Ask it runs read-only.
        // Not proven to ask before it opens a file outside the conversation's folder: it never answers someone else.
        if (support.asksBeforeReads !== true && notOwnersTurn(turn)) throw new AskStopRefusal(notOwnersEngineLine(support.displayName, turn.botName));
        /** outsider-turn.ts: a line added to a running turn is whole somebody's own words. */
        const addedWords = (words: string): string => readsMentions(support.driverKind) && outsideWords(turn) ? plainMentions(words) : words;
        const askStop = () => support.askStop !== undefined && (turn.permissionNow?.() ?? turn).askLevel === true;
        /** Something was refused at Ask (an ask with no card, a failed change, a change that ran): the note is due. */
        let askStopRefused = false;
        /** The whole reply this turn, to tell whether it already carries the note. */
        let askStopReply = "";
        /** Each tool call's kind, kept from its opening tool_call (an update need not repeat it). */
        const askStopKinds = new Map<string, string>();
        // The thread epoch this send starts under, captured BEFORE any await (the version probes below included): a Stop,
        // reset or dispose that lands during one of them moves it, and the send aborts instead of capturing the new epoch.
        const startEpoch = fence.startEpoch;
        /** An await that precedes the spawn: the fence is re-checked after it (a stop during it ends the turn, nothing spawns). */
        const fenced = async <T,>(work: () => Promise<T>): Promise<T> => {
          const value = await work();
          fence.check("fenced");
          return value;
        };
        if (support.driverKind === "grokAgent" || support.driverKind === "fuigoAgent") {
          // Fuigo 1.0.30 lets one process hold a session (session_writer.lock), so its
          // next turn must also wait for the previous child to exit before session/load.
          const closed = await teardowns.wait(threadId, undefined, acpStopBudget());
          // A Stop or dispose during the wait ends the turn here: nothing spawns.
          fence.check("teardown-wait");
          if (!closed.closeConfirmed) throw new ProviderStopUnconfirmedError(DRIVER_KIND, closed);
          if (active.has(threadId) || destinationProbes.has(threadId)) throw new Error("a turn is already running on this thread");
        }
        const controlsHost = turn.integrations?.localComputer?.scope === "local-computer";
        if (controlsHost && turnConfig.fullAuto) {
          throw new Error("local computer control requires interactive provider approvals");
        }
        const turnId = fence.turnId;
        if (turn.prewarm) prewarmTurnIds.add(turnId);
        /** The warm is over: waiting sends may go. The turn id stays silenced until the final
         * event of the warm has been dropped (`forgetPrewarm`). */
        const endPrewarm = () => { if (turn.prewarm) { if (prewarmChildren.get(threadId)?.fence === fence) prewarmChildren.delete(threadId); prewarming.end(threadId, fence.gate); } };
        const forgetPrewarm = () => { if (turn.prewarm) prewarmTurnIds.delete(turnId); };
        const cwd = botFolderOrThrow(turn);
        fence.check("env"); // G11
        const env = childEnv(true);
        // Both the instance and the captured shell can name settings before Murage pins a private home and policy.
        const ownerSettings = (map: NodeJS.ProcessEnv) => envValueOf(map, "FUIGO_HOME") !== undefined || envValueOf(map, "FUIGO_POLICY_PATH") !== undefined;
        let phoneDefault = !!support.phoneUsesFlux && !!turn.integrations?.phoneJobs && !turn.providerRoute
          && config.cli === support.defaultCli && !ownerSettings(env);
        // The launcher scopes this turn's state by bot and refuses a non-probe turn without one.
        cloudTurnBot(env, turn.warmIdentity?.botId);
        // Rule 74a..d: set at the spawn, once the env is final
        let handedEnv: HandedEnv | undefined;
        const localPick = !turn.providerRoute && support.resolveTurnModel ? localTurnModel(turn.model) : null;
        const missing = !turn.providerRoute && support.resolveTurnModel && !localPick && ofRemovedLocalServer(turn.model);
        const authRefused = Boolean(
          support.requireAuthenticationBeforeSpawn
          && !turn.providerRoute
          && !skipSubscriptionAuthForLocalInject(turn.model)
          && !(await support.isAuthenticated(env, config))
          && (await signedIn(await accountOf())) === false
          && !(await support.mayRunUnauthenticated?.(env, config)));
        fence.check("auth"); // G2: one gate for the refusal and for the route/model/turn-env hooks below
        if (authRefused || missing) {
          fence.release(); // a completion listener may send again from the emits below
          teardowns.launchedNothing(threadId, turnId);
          emit({ ...base(threadId, turnId), type: "turn.started" });
          emit({ ...base(threadId, turnId), type: "runtime.error", ...(missing ? modelUnavailable(turn.model!) : { ...ownSignIn(support), setup: true }) });
          emit({ ...base(threadId, turnId), type: "turn.completed", ok: false, stopReason: missing ? "failed" : "auth_required", cost: null });
          endPrewarm(); forgetPrewarm();
          return { turnId };
        }
        const commandCursor = turn.engineCommand && !turn.sessionReset && typeof turn.resumeCursor === "string" ? turn.resumeCursor : null;
        class CommandNeedsSession extends Error {}
        if (turn.providerRoute) validateProviderTurnRoute(support.driverKind, turn.providerRoute);
        const providerBinding = turn.providerRoute ? applyProviderRoute(support.driverKind, env, turn.providerRoute, { threadId, memoryTools: Boolean(turn.integrations?.memory), nativeProfile: support.boundProfile?.(config) ?? null }) : null;
        // A plain subscription turn on a Cloud home has no provider route: skip the route receipts (refused there).
        let homeReleased = false;
        let releaseIsolatedHome: (() => void) | undefined;
        let privateHome: string | undefined, privateHomeIdentity: string | undefined;
        const releaseHome = () => { if (homeReleased) return; homeReleased = true; providerBinding?.cleanup(); releaseIsolatedHome?.(); };
        fence.own(releaseHome);
        const grokBinding = support.driverKind === "grokAgent" && (providerBinding || process.env.MURAGE_CLOUD_ROLE !== "home") ? grokResumeBinding(threadId, providerBinding?.identity ?? null, turn.resumeCursor) : null;
        let replayed = false;
        const replayTurn = (preamble: string) => {
          const history = (turn.transcript ?? []).filter(row => row.id !== turn.ownerMessageId || !turn.ownerMessageId);
          replayed = history.length > 0;
          return { ...turn, text: [preamble, "", renderDriverReplay(history, turn.replayMetadata), "", "[Latest message:]", turn.text].join("\n") };
        };
        const replayGrokTurn = (reason: string) => {
          // The room's full authorized history is already in turn.text.
          if (turn.roomMember) return turn;
          if (!turn.transcript) throw new Error(`${reason}. Reload the conversation before continuing.`);
          return replayTurn("[The provider session binding changed. Continue from this authorised conversation history:]");
        };
        let promptTurn = grokBinding?.replay ? replayGrokTurn("Grok provider binding changed") : turn;
        const fuigoResume = DRIVER_KIND === "fuigoAgent" ? new FuigoResumeTurn(turn.fuigoResume) : undefined;
        const injected = DRIVER_KIND === "fuigoAgent" && localPick;
        const localServer = injected && injected.host;
        const resolvedModel = providerBinding?.model ?? support.pinnedModel?.(env, config) ?? support.resolveTurnModel?.(turn.model, env, config);
        const explicitPick = support.resolveTurnModel && turn.model && turn.model !== (support.selectModel?.agentDefault ?? support.defaultPick) ? turn.model : undefined;
        let selectingModel = false;
        if (!providerBinding) support.applyTurnEnv?.(env, { model: resolvedModel, requestedModel: turn.model, cwd });
        // Flux Memory headers: decided per thread audience, applied only when the
        // turn actually reaches Flux (a Flux connection, or a flux-* pick with a key).
        let requestUrl = turn.providerRoute?.baseUrl ?? support.requestBaseUrl?.(turn.model, env) ?? env.OPENAI_BASE_URL ?? env.ANTHROPIC_BASE_URL;
        let fluxRoutedTurn = fluxRouteFor(requestUrl).routed;
        const effectiveMemory = support.effectiveDestination ? fluxTurnDecision(turn) : undefined;
        let effectiveAnswer: DestinationAnswer | undefined;
        let effectiveHeaders = false;
        let fluxHeadersApplied = false;
        if (effectiveMemory) {
          forgetStaleCliVersion(env);
          if (!lastCliVersion) await fenced(() => probeCliVersionForTurn(env));
        }
        if (!support.effectiveDestination && fluxRoutedTurn) {
          // the memory decision plus the turn's usage tags: every ACP engine renders decision.headers into its own overlay
          const fluxMemory = fluxTurnDecision(turn);
          const headerRefusal = fluxHeaderRefusal(support.driverKind, fluxMemory) ?? (!support.applyFluxMemory ? FLUX_HEADER_REFUSAL : null);
          if (headerRefusal) throw new Error(headerRefusal);
          if (support.fluxHeaderGate) {
            forgetStaleCliVersion(env);
            if (!lastCliVersion) await fenced(() => probeCliVersionForTurn(env));
            const gated = support.fluxHeaderGate(lastCliVersion, fluxMemory, { providerRoute: Boolean(turn.providerRoute) });
            if (gated) throw new Error(gated);
          }
          support.applyFluxMemory?.(env, { decision: fluxMemory, providerRoute: turn.providerRoute, model: turn.model });
          fluxHeadersApplied = true;
          logFluxMemoryHeaders(support.driverKind, fluxMemory);
        }
        // U05 (1.0.4, GrokBuild H1): without a provider route the turn reaches Flux when the engine's real host is Flux
        // Router (an env override, its own config, or its compiled default: Fuigo's IS Flux), whatever the pick is
        // called. An unknown host counts as Flux. The reach is computed for EVERY turn, the owner's included: Flux
        // captures a proxied request unless told off (explicit-only capture), so every such turn carries the headers on
        // an engine that can carry them, and is refused on one that cannot (fail closed).
        else if (!support.effectiveDestination && !turn.providerRoute) {
          const fluxMemory = fluxTurnDecision(turn);
          const reach = acpFluxReach(support, env, config);
          if (reach === "flux") {
            const headerRefusal = fluxHeaderRefusal(support.driverKind, fluxMemory) ?? (!support.applyFluxMemory ? FLUX_HEADER_REFUSAL : null);
            if (headerRefusal) throw new Error(headerRefusal);
            if (support.fluxHeaderGate) {
              forgetStaleCliVersion(env);
              if (!lastCliVersion) await fenced(() => probeCliVersionForTurn(env));
              const gated = support.fluxHeaderGate(lastCliVersion, fluxMemory, { providerRoute: false });
              if (gated) throw new Error(gated);
            }
            support.applyFluxMemory?.(env, { decision: fluxMemory, providerRoute: undefined, model: turn.model });
            fluxHeadersApplied = true;
            logFluxMemoryHeaders(support.driverKind, fluxMemory);
          }
        }
        if (support.spawnNeedsCliVersion) forgetStaleCliVersion(env);
        if (support.spawnNeedsCliVersion && !lastCliVersion) await fenced(() => probeCliVersionForTurn(env));
        // An engine that scopes its home needs the version to decide: a failed or backed-off probe is tried once more now,
        // and a version still unknown rejects the turn (the engine's scope function) instead of starting unscoped.
        if (support.spawnNeedsCliVersion && (support.versionRequired || (support.scopeVersionRequired ?? Boolean(support.scopeKind && support.applyMountEnv))) && !lastCliVersion) await fenced(() => probeCliVersion(env));
        // Fuigo's folder-trust generation (FUIGO-TRUST-V2): known here, before the
        // gate, the spawn and the primer's folder line all read it.
        const trustGeneration = support.folderTrust ? support.folderTrustGeneration?.(lastCliVersion) ?? 1 : 1;
        let cliTurn =
          resolvedModel !== undefined && resolvedModel !== turn.model
            ? { ...turn, model: resolvedModel }
            : { ...turn };
        const memoryAliasFresh = Boolean(support.driverKind === "fuigoAgent" && turn.integrations?.memory && !providerBinding &&
          (turn.memoryAliasReset === true || await fenced(() => memoryNameMayBeDeclared(cwd, env))));
        const ownedMemoryAlias = support.driverKind === "fuigoAgent" && turn.integrations?.memory && !providerBinding
          ? fuigoMemoryAliasFor(threadId, { fresh: memoryAliasFresh }) : null;
        // MAIN-RULING :24081: a kept name is checked once more after the engine loaded its config (openSession). A declaration
        // found then ends the silent allow for this process (the owner card answers) and the next turn gets a new name.
        let memoryAliasSilent = ownedMemoryAlias !== null;
        // An engine whose turns wait for MCP readiness gets the direct signal from
        // Murage's own servers too (mcp-listed.ts): this turn's markers, cleared
        // before the servers are handed over, so any marker found is this turn's.
        // Until attachment, this turn owns every registration, including setup failures.
        // An earlier setup of this thread that never attached loses its registrations (its stop or takeover is the fence's job, not an epoch move here).
        for (const retire of [...(pendingCatalogSetups.get(threadId) ?? [])]) retire();
        const catalogSetupEpoch = epochOf(threadId);
        const pendingCatalogs = new Set<string>();
        const untrackPendingCatalogs = () => {
          const setups = pendingCatalogSetups.get(threadId);
          setups?.delete(retirePendingCatalogs);
          if (setups?.size === 0) pendingCatalogSetups.delete(threadId);
        };
        const trackPendingCatalogs = () => {
          let setups = pendingCatalogSetups.get(threadId);
          if (!setups) pendingCatalogSetups.set(threadId, setups = new Set());
          setups.add(retirePendingCatalogs);
        };
        const retirePendingCatalogs = () => {
          for (const path of pendingCatalogs) retireCloudMcpCatalog(path);
          clearMcpListed(pendingCatalogs);
          pendingCatalogs.clear();
          untrackPendingCatalogs();
        };
        trackPendingCatalogs();
        let catalogSetupHandedBack = false;
        try {
        /** Calls Murage itself answered "no" to, with a card or without one. */
        const refusedCalls = new Set<string>();
        /** A failed change warrants the Ask note but cannot establish whether the call ran. */
        const noteAskStopTool = (u: { toolCallId?: unknown; kind?: unknown; status?: unknown }): boolean => {
          const id = typeof u.toolCallId === "string" ? u.toolCallId : undefined;
          if (id && typeof u.kind === "string") askStopKinds.set(id, u.kind);
          const kind = typeof u.kind === "string" ? u.kind : id ? askStopKinds.get(id) : undefined;
          if (!askStopChangeKind(kind)) return false;
          if (u.status === "failed") return askStopRefused = true;
          if (u.status === "completed" && !state.settled && !state.cancelRequested) {
            askStopRefused = true;
            console.warn(`${ENGINE} ask stop: a ${kind} ran on an Ask turn; stopping the turn`);
            appendNative(threadId, { dir: "in", source: SOURCE, msg: { askStop: "ran", kind } });
            interrupt();
          }
          return false;
        };
        // c22 s3: pass through only with no provider route (candidate) and no Flux env on the engine: none applied, and an engine
        // whose host is known not to be Flux ("unknown" gets Flux env below); fail closed, any doubt keeps the relay
        let ownerPass = ownerPassCandidate && !fluxHeadersApplied && !effectiveMemory && acpFluxReach(support, env, config) === "elsewhere";
        if (ownerPass) mounted = boundMounted = false;
        /** A pass-through connector gets the relay's allowlisted child env (chatMcpChildEnv), never the engine's. */
        const passEnv = (servers: Array<{ name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }>) => !ownerPass ? servers
          : servers.map(server => ({ ...server, env: Object.entries(chatMcpChildEnv(Object.fromEntries(server.env.map(entry => [entry.name, entry.value])))).map(([name, value]) => ({ name, value })) }));
        let processGeneration = randomUUID();
        let mcpServers = support.ownTools ? [] : passEnv(acpMcpServers(turn, ownedMemoryAlias ?? "murage-memory",
          support.mcpReadyNotification || support.mcpListedWait || support.toolBudget ? (server) => mcpListedFile(threadId, server, processGeneration) : undefined, pendingCatalogs));
        // The CLI receives only relay shims. Catalog and connector identity
        // still belong to the actual admitted upstream specifications.
        let catalogServers = mcpServers;
        let nativeMcpServers: typeof mcpServers = mcpServers;
        if (mounted) preparedMounts = prepareCliMounts(turn, Object.fromEntries(mcpServers.map(server => [server.name, {
          command: server.command, args: server.args, env: Object.fromEntries(server.env.map(entry => [entry.name, entry.value])),
        }])));
        const requiredMountNames = new Set([turn.integrations?.agents?.serverName ?? "agents", ownedMemoryAlias ?? "murage-memory", connectedAppsServerName(turn.integrations?.composio?.env ?? {})]);
        // DESIGN-JOURNEY-1024 W1 (contract 2397 side B): THE gate set. An optional browser/computer mount (unless a required alias) never
        // gates a reply; every other mount does, until the relay lets it go. A gate mount is proven only BY NAME: its own listed marker
        // (every Murage proxy writes one, mcp-listed.ts) or the engine's per-server list. The engine's anonymous connect count still
        // covers EVERY mount (it names no server, so it cannot leave the browser out: W1g, fail closed).
        const optionalRouteMount = (name: string) => OPTIONAL_ROUTE_MOUNTS.has(name) && !requiredMountNames.has(name);
        // c22 s3 step 5: only relayed mounts gate readiness; a pass-through turn's mounts are all the owner's connectors (D2)
        const gateNames = () => ownerPass ? [] : mcpServers.map(server => server.name).filter(name => !optionalRouteMount(name) && !mountRelay?.mountUnavailable(name));
        let mcpListedPaths = mcpServers.filter(server => requiredMountNames.has(server.name)).flatMap((server) => server.env.filter((entry) => entry.name === MCP_LISTED_FILE_ENV).map((entry) => entry.value));
        // The relay deliberately hides backend marker env from its shims.
        // Keep diagnostic identity with the original turn-owned marker path.
        const listedNames = (servers: typeof mcpServers) => new Map(servers.flatMap(server => server.env
          .filter(entry => entry.name === MCP_LISTED_FILE_ENV).map(entry => [entry.value, server.name] as const)));
        let mcpListedNames = listedNames(mcpServers);
        /** Every gate mount proven by its own marker (W1m/W1u): the turn is ready, whatever an optional mount beside them is doing. */
        const gateListed = () => {
          const names = gateNames();
          // Connected apps file their marker while they may hold only a stand-in list, so beside a non-required gate mount their marker
          // is no proof (fail closed); only in the all-required set base already accepted it in (self-review Medium).
          return names.length > 0 && names.every(name => [...mcpListedNames].some(([path, owner]) => owner === name && mcpMarkerReady(path)))
            && (names.every(name => requiredMountNames.has(name)) || !names.some(name => isConnectedAppsServer(name)));
        };
        clearMcpListed(mcpServers.flatMap(server => server.env.filter(entry => entry.name === MCP_LISTED_FILE_ENV).map(entry => entry.value)));
        const mcpLaunch: { release?: () => void } = {};
        let mountRelay: CliMountRelay | undefined;
        let adoptedShims = false;
        // After the turn's own mounts are known (and before the spawn contract is taken).
        if (support.scopeKind) {
          const preparingId = `preparing-${turnId}`;
          let preparing = false;
          try {
            await awaitScopeStart(support.scopeKind, () => { preparing = true; emit({ ...base(threadId, turnId), type: "item.started", itemId: preparingId, itemType: "tool", origin: "murage", title: `Preparing ${support.displayName}...` }); }, support.displayName);
          } finally {
            if (preparing) emit({ ...base(threadId, turnId), type: "item.completed", itemId: preparingId, itemType: "tool", ok: true });
          }
        }
        // Fails closed: contention is retried within a bound, and a scope that still cannot be established rejects the turn here,
        // before any spawn (never a start in the owner's own engine home, never the shared probe scope for a bot).
        if (support.applyMountEnv) await withScopeRetry(() => { fence.check("scope"); return support.applyMountEnv!(env, { mcpServerNames: mcpServers.map((server) => server.name), cliVersion: lastCliVersion || undefined, botId: turn.warmIdentity?.botId, noLimits: (turn.permissionNow?.() ?? turn).noLimits === true }); }, support.displayName).catch((error: unknown) => { throw error instanceof Error && error.cause instanceof SendStoppedError ? error.cause : error; });
        const toolSurface = support.driverKind === "fuigoAgent" || support.driverKind === "grokAgent" ? FUIGO_TOOL_SURFACE : NEUTRAL_TOOL_SURFACE;
        const mounts = { servers: mcpServers.map(server => server.name), agents: mcpServers.find(server => turn.integrations?.agents && server.command === turn.integrations.agents.command && server.args === turn.integrations.agents.args)?.name,
          memory: mcpServers.find(server => turn.integrations?.memory && server.command === turn.integrations.memory.command && server.args === turn.integrations.memory.args)?.name,
          phone: mcpServers.find(server => turn.integrations?.phone && server.command === turn.integrations.phone.command && server.args === turn.integrations.phone.args)?.name,
          browser: mcpServers.find(server => turn.integrations?.browser && server.command === turn.integrations.browser.command && server.args === turn.integrations.browser.args)?.name };
        turn = renderMurageTurn(turn, toolSurface, mounts, ownedMemoryAlias ? "murage-memory" : undefined);
        // H240: a delegated dispatch needs its admitted agents mount until the prompt is written. The relay marks a dead child
        // unavailable and leaves the turn running, so the gate and the last check before the prompt both ask.
        const delegatedAgents = turn.requiresAgentsMount ? mounts.agents : undefined;
        const delegatedAgentsUnavailable = () => delegatedAgents !== undefined && mountRelay?.mountUnavailable(delegatedAgents) === true;
        promptTurn = renderMurageTurn(promptTurn, toolSurface, mounts, ownedMemoryAlias ? "murage-memory" : undefined);
        // Generation 2: the engine decides during the turn, so the primer's folder
        // line claims neither way (R8). A replay is rebuilt from `turn`, so both carry it.
        if (trustGeneration === 2) {
          if (turn.system) turn = { ...turn, system: fillFolderLineForEngine(turn.system) };
          if (promptTurn.system) promptTurn = { ...promptTurn, system: fillFolderLineForEngine(promptTurn.system) };
        }
        const initialPromptTurn = promptTurn;

        // A pooled candidate is unavailable until its park check has succeeded: wait
        // for every pending settle check (bounded by TREE_BASELINE_WAIT_MS plus one
        // probe) BEFORE any handler is attached. A failed or stale check leaves it
        // unverified, so adoption rejects and closes it.
        if (poolingEnabled(support.driverKind)) {
          const pendingChecks = [...pool.values()].map((p) => p.parkCheck).filter((c): c is Promise<void> => c !== null);
          if (pendingChecks.length) {
            await Promise.all(pendingChecks);
            if (active.has(threadId) || destinationProbes.has(threadId)) throw new Error("a turn is already running on this thread");
          }
        }

        // R1-T8: one bounded, allowlisted lifecycle trace per child generation.
        // meetgreet 1.0.19: the identity fields were null on every event. The app's version is the build's; the engine's is
        // the last `initialize` answer this driver had in this process (no probe per turn), updated when this one answers.
        const lifecycle = createLifecycleRecorder({ threadId, driver: DRIVER_KIND, instanceId, turnId,
          appVersion: lifecycleVersion(runningAppVersion()), engineVersion: acpKnownEngineVersion.get(DRIVER_KIND) ?? null });
        const noteEngineVersion = (init: any) => {
          const version = lifecycleVersion((init?.agentInfo ?? init?._meta?.agentInfo)?.version);
          if (!version) return;
          acpKnownEngineVersion.set(DRIVER_KIND, version);
          lifecycle.setEngineVersion(version);
        };
        // The child is spawned by `launch()` below — synchronously for most
        // turns, and only after the owner has answered a folder-trust card
        // when the folder needs one (FUIGOTRUST1). Until then there is no
        // process: stop/settle are no-ops on the child and the turn's
        // teardown has nothing to wait for.
        let child: ReturnType<typeof spawnCli> | null = null;
        let hookCanon: CanonSet | undefined;
        let hookRevoked = false;
        const inspectHermesHook = () => {
          if (!support.toolTripwire) return true;
          const deliveryReady = checkAllHookCanon("V-H2", hookCanon);
          if (!deliveryReady) { hookRevoked = true; noteHookRepairFailure(ENGINE); }
          return deliveryReady && !hookRevoked;
        };
        const stopHookRepair = () => {
          if (state.settled) return;
          emit({ ...base(threadId, turnId), type: "runtime.error", message: HOOK_CHECK_DENIED });
          const cancelProcess = proc;
          if (sessionId) NotModelRequest("ACP cancellation RPC interrupts an existing session.", send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } }, error => { if (error) acpFenced(error, "acp.cancel.hookrepair", cancelProcess, { method: "session/cancel" }); }));
          settle(false, "hook-repair-failed");
        };
        let teardown: ReturnType<TurnTeardowns["track"]> | null = null;
        let spawned = false;
        // The process this turn is using (see the pool notes above), whether
        // it adopted it from the pool (`reused`), and the thread epoch it
        // started under. `poolable` and `contractKey` are settled in launch().
        let proc: AcpProcess | null = null;
        let fuigoPromptPin: NonNullable<AcpProcess["catalogPick"]>["confirmation"];
        let keptFuigoPin = false;
        let reused = false;
        /** design-1022-grokwarm r2 B3/B4b (`warm.acpReuse` ON and the process advertises prompt scope): the prompt ids this
         *  dispatch minted, and whether its turn ended quiet (its turn_completed said `background: 0` and no work rooted in
         *  it followed). Off: nothing below runs and the turn is exactly as before the flag. */
        const pscope = { on: false, ids: new Set<string>(), quiet: null as boolean | null };
        // MAIN-RULING warm-grok-vs-fuigo (2026-11-22T10:00Z): B1 eligibility is the Fuigo row only; the Grok row never reuses a process
        const pscopeEligible = (p: { initResult: unknown } | null) => scopedFuigoRequested && p !== null && promptScopeAdvertised(p.initResult) && keptFuigoFloorMet(p.initResult);
        /** One fresh prompt id per session/prompt write (A1), recorded for this dispatch. Once classification is on for this
         *  dispatch (decided at adoption or at its first prompt) every prompt carries an id, whatever the flag reads later. */
        const promptMetaOf = (): { _meta?: Record<string, unknown> } => {
          if (!pscope.on && !pscopeEligible(proc)) return support.promptMeta ? { _meta: support.promptMeta } : {};
          const promptId = randomUUID();
          pscope.on = true; pscope.ids.add(promptId); pscope.quiet = null;
          return { _meta: { ...(support.promptMeta ?? {}), promptId } };
        };
        let poolable = false;
        let contractKey: string | null = null;
        const budgetModel = cliTurn.model ?? turn.model ?? support.models.default;
        const budgetKey = support.toolBudget?.routeKey(env, config, lastCliVersion, budgetModel);
        let budgetRecord: LimitRecord | undefined = budgetKey ? await budgetStore!.get(budgetKey) : undefined;
        if (disposed || epochOf(threadId) !== catalogSetupEpoch) throw new Error("the turn was stopped before it started");
        const budgetBase: Record<string, unknown> = support.toolBudget ? registerBusyloopPayloadSite("read", JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}")) : {};
        let installedRestrictions: Restriction[] = [];
        let budgetDecision: Extract<Reduction, { kind: "ok" }> | undefined;
        let firstConnection = DRIVER_KIND === "fuigoAgent" && turn.usageFeature === "routine" && !turn.prewarm && !turn.engineCommand;
        let promptWrites = 0, recoveryUsed = false, prepromptDone = false;
        /** row 4: the compaction serial the written prompt carried (settle clears the mark on an ok end only) */
        let recoveryCarried: string | undefined;
        let stackCompacted = false;
        let engineWriteOccurred = false, modelOutput = false, earlyTool = false;
        let publishReplayOnWrite: (() => void) | undefined;
        /** ACP-EFFORT r9: a replacement session opened for this turn (never the cursor until its prompt is written), and whether this turn opened any session by session/new. */
        let replacement: Replacement | undefined;
        let sessionOpenedNew = false;
        /** The attempt id the last submission fence returned (1.0.19 D5): the write it released reports on this id. */
        let promptAttempt: number | void;
        const catalogSnapshot = (cached = false): ToolMount[] => catalogServers.map(server => {
          const envMap = Object.fromEntries(server.env.map(entry => [entry.name, entry.value]));
          const role: ToolMount["role"] = server.name === (turn.integrations?.agents?.serverName ?? "agents") && turn.integrations?.agents ? "agents"
            : server.name === (ownedMemoryAlias ?? "murage-memory") && turn.integrations?.memory ? "memory"
            : isConnectedAppsServer(server.name) ? "connected" : server.name === "browser" ? "browser" : server.name === "computer" ? "computer" : server.name === "phoneJobs" ? "phoneJobs" : server.name === "phone" && turn.integrations?.phone ? "phone" : "custom";
          const key = digest([threadId, server.name, server.command, server.args, server.env.filter(entry => !entry.name.startsWith("MURAGE_MCP_LISTED_") && !entry.name.endsWith("_TOKEN"))]);
          if (cached && threadCatalogs.has(key)) return structuredClone(threadCatalogs.get(key)!);
          const marker = envMap[MCP_LISTED_FILE_ENV] ? readMcpCatalog(envMap[MCP_LISTED_FILE_ENV]) : undefined;
          const mount: ToolMount = { name: server.name, role, resources: marker?.resources ?? "unknown",
            ...(marker?.complete ? { tools: marker.tools } : {}),
            ...(role === "agents" ? { required: envMap.MURAGE_PROJECT_ROLE === "proposal" ? ["project_propose"] : requiredControls(envMap.MURAGE_TOOLS_HIDDEN) } : {}) };
          if (marker?.complete) { threadCatalogs.set(key, structuredClone(mount)); if (threadCatalogs.size > 2048) threadCatalogs.delete(threadCatalogs.keys().next().value!); }
          return mount;
        });
        const applyBudget = (decision: Extract<Reduction, { kind: "ok" }>) => {
          // The overlay is built from the configuration as it stood before the turn's Flux memory headers: they go on again before
          // it is installed, and a throw here ends the turn with nothing started on it.
          const next = { ...env, OPENCODE_CONFIG_CONTENT: JSON.stringify(decision.overlay) };
          if (effectiveHeaders) support.applyFluxMemory!(next, { decision: effectiveMemory!, providerRoute: turn.providerRoute, model: cliTurn.model });
          env.OPENCODE_CONFIG_CONTENT = next.OPENCODE_CONFIG_CONTENT;
          installedRestrictions = decision.restrictions; budgetDecision = decision;
        };
        const budgetLog = (stage: "spawn" | "pre-prompt" | "recovery", outcome: string, mounts: ToolMount[] = catalogSnapshot(), reason?: "unknown-catalog") => {
          appendNative(threadId, { dir: "lifecycle", source: "murage.opencode-budget", msg: { type: "opencode_tool_budget", stage, outcome, ...(reason ? { reason } : {}),
            limit: budgetRecord?.limit, native: nativeCount(budgetModel, mounts, nativeExtras(env)), margin: budgetRecord?.margin,
            kept: budgetDecision?.kept.length, hidden: budgetDecision ? Object.values(budgetDecision.hidden).reduce((n, names) => n + names.length, 0) : undefined,
            unknownDropped: budgetDecision?.unknown.length, promptOrdinal: promptWrites, processGeneration } });
        };
        const budgetFailure = (kind: "noRoom" | "catalogUnknown" | "catalogChanged") => new Error(kind === "noRoom"
          ? `This AI accepts at most ${budgetRecord?.limit} tools, which is not enough for ${ENGINE} to work in Murage. Choose another model.`
          : kind === "catalogUnknown" ? "Murage could not confirm this AI's tool list or the maximum number of tools it accepts. Your message was not sent."
          : "The tool list changed while Murage was preparing this turn. Murage could not fit it within this AI's limit.");
        const decideBudget = () => {
          const mounts = catalogSnapshot(), record = budgetRecord!;
          const budget = record.limit - nativeCount(budgetModel, mounts, nativeExtras(env)) - record.margin;
          const decision = reduceCatalog(mounts, budget, budgetBase);
          if (decision.kind !== "ok") return { decision, fits: false };
          const overlay = registerBusyloopPayloadSite("read", JSON.parse(env.OPENCODE_CONFIG_CONTENT ?? "{}"));
          const permission = overlay.permission ?? {};
          const required = mounts.flatMap(m => (m.required ?? []).map(name => openCodeToolId(m.name, name)));
          const visible = new Set(mounts.flatMap(m => (m.tools ?? []).map(name => openCodeToolId(m.name, name))).filter(id => effectivePermission(permission, id) !== "deny"));
          const unknownDenied = mounts.filter(m => !m.tools).every(m => installedRestrictions.some(([key, action]) => key === `${openCodeToolId(m.name, "")}*` && action === "deny")
            && !installedRestrictions.some(([key, action]) => action === "ask" && key.startsWith(openCodeToolId(m.name, ""))));
          return { decision, fits: visible.size <= budget && required.every(id => visible.has(id)) && unknownDenied };
        };
        if (budgetRecord) {
          const cached = catalogSnapshot(true);
          if (cached.filter(m => m.role === "agents").every(m => m.tools)) {
            const decision = reduceCatalog(cached, budgetRecord.limit - nativeCount(budgetModel, cached, nativeExtras(env)) - budgetRecord.margin, budgetBase);
            if (decision.kind === "ok") { applyBudget(decision); budgetLog("spawn", "applied", cached); }
          }
          // A base configuration which cannot fit must never reach a child.
          applyCatalogRestrictions(budgetBase, []);
        }
        const rotateCatalogGeneration = () => {
          retirePendingCatalogs();
          trackPendingCatalogs();
          processGeneration = randomUUID();
          mcpServers = support.ownTools ? [] : passEnv(acpMcpServers(turn, ownedMemoryAlias ?? "murage-memory", server => mcpListedFile(threadId, server, processGeneration), pendingCatalogs));
          catalogServers = mcpServers;
          mcpListedPaths = mcpServers.filter(server => requiredMountNames.has(server.name)).flatMap(server => server.env.filter(entry => entry.name === MCP_LISTED_FILE_ENV).map(entry => entry.value));
          mcpListedNames = listedNames(mcpServers);
          clearMcpListed(mcpServers.flatMap(server => server.env.filter(entry => entry.name === MCP_LISTED_FILE_ENV).map(entry => entry.value)));
          if (mounted) preparedMounts = prepareCliMounts(turn, Object.fromEntries(mcpServers.map(server => [server.name, {
            command: server.command, args: server.args, env: Object.fromEntries(server.env.map(entry => [entry.name, entry.value])),
          }])));
        };
        /** c22 s3 fallback: a check after the connector left the relay failed (late Flux host, a pool term): the turn keeps the relay. */
        const keepRelay = () => { if (!ownerPass) return; ownerPass = false; mounted = boundMounted = true; rotateCatalogGeneration(); };
        // `producedItem`: the turn emitted something a person can see (a reply,
        // an image, a tool result). An end_turn without one is a lost turn.
        const state = { settled: false, finished: false, failed: false, /** the process ended by itself, and the chat has a line that says so */ engineEnded: false, promptSent: false, cancelRequested: false, stopRequested: false, /** Stop All reached this turn: latched apart from `disposed`, so a dispose landing after it cannot turn the asked Stop into an engine closing */ stopAsked: false, /** a Flux refusal that sending again cannot fix, seen in the engine's own retry notice: the retry was cancelled (1.0.18 f) */ fluxRefusal: undefined as { decision?: Decision; code?: FluxRefusalCode; text: string; httpStatus?: number; /** the hourly gate's reset, from its notice's retry_after only */ resetsAt?: number; /** Flux's explicit wait (explicitFluxWait) */ waitSeconds?: number; notice?: unknown } | undefined, /** engine retries already allowed for a Flux hold (one, after its Retry-After) */ fluxHoldRetries: 0, text: "", /** the messageId of the last streamed text chunk (C7) */ textMessageId: null as string | null, /** the text streamed so far under textMessageId only (C7): a replay re-sends one message, not the turn */ messageText: "", producedItem: false, toolsUnavailable: [] as string[], mcpReadiness: undefined as "unknown" | undefined,
          /** Who denied the newest permission ask this turn delivered (cleared by a delivered allow). An engine that then
           *  ends the prompt `cancelled` without Murage asking it to stopped because of that deny, not a Stop. */
          deniedBy: undefined as "user" | "timeout" | "system" | undefined };
        // Existing 256 KiB diagnostic cap, preserving the start before any
        // redaction. Never keep a second raw tail that can lose a PEM header.
        let stderrDiagnostic = "", stderrDiagnosticTruncated = false;
        const STDERR_DIAGNOSTIC_CHARS = ENGINE_STDERR_CAPTURE_CHARS;
        const asks = new Map<string, AcpAskEntry>();
        /** Cards that wait on nobody's turn (Fuigo 1.0.47 held-server approval): they sit in `asks` so they can be answered and
         *  retired with the turn, but never count as "the owner is deciding" for the stall, cap and pause checks. */
        const ambientAsks = new Set<string>();
        const asksOpen = () => asks.size - ambientAsks.size;
        // Keep answered native IDs until this turn ends. Forgetting one on delivery
        // lets a broken peer turn the same answered operation into a fresh card.
        const nativeApprovals = new Map<unknown, { paramsKey: string; requestId: string; toolCallId?: string; answered?: true }>();
        // Keyed by toolCallId + params: one tool call may carry several different
        // asks (OpenCode: external_directory, then bash/edit); only a repeat of
        // the same ask under the same call is a replay.
        const answeredApprovalCalls = new Set<string>();
        const pendingApprovalCalls = new Map<string, unknown>();
        const approvalDeliveryStop = new AbortController();
        // Tool calls the agent started and has not yet reported finished. A
        // tool such as `sleep` or a quiet build sends nothing while it runs,
        // so the prompt's silence guard waits for these as it does for asks.
        const runningTools = new Set<string>();
        /** Those the engine said are under way. One it only announced, or that waits for the owner's answer, has not started. */
        const startedTools = new Set<string>();
        // FUIGO-NO-SILENT-HANG (fuigo-silence.ts): a Fuigo turn's silence watch, from the prompt write to settle, and the
        // engine requests Murage has not answered yet (Murage-side work: the watch waits for the answer).
        let fuigoWatch: FuigoSilenceWatch | null = null;
        let fuigoWatchTimer: ReturnType<typeof setInterval> | null = null;
        const engineRequestsOpen = new Set<string>();
        const stopFuigoWatch = () => {
          if (fuigoWatchTimer) clearInterval(fuigoWatchTimer);
          fuigoWatchTimer = null;
          fuigoWatch = null;
        };
        // A tool_call_update need not repeat the call's title, and whether an
        // image in its output is a deliverable or one of Murage's own screen
        // frames turns on the tool's name. Kept from the opening tool_call and
        // dropped when the terminal update consumes it. Two names, because the
        // chip's is a display string and retention cannot be decided on it.
        const toolNames = new Map<string, { label: string; identity?: string }>();
        // Every call that got its row in this turn. toolNames forgets a call at its end, so it cannot tell a call that was never
        // announced from one whose end comes again; a second row for that end would read as a second step.
        const toolRows = new Set<string>();
        // NOLIMITS v1 (Astra r1 2): each call's merged classification fields (kind, raw title, rawInput, stamp), so an
        // update is judged again on the whole call. Kept past completion (bounded), so a repeated final update is no orphan.
        type CallFacts = { kind?: unknown; title?: unknown; rawInput?: unknown; _meta?: unknown; locations?: unknown };
        const callFacts = new Map<string, CallFacts>();
        const toolAllows = new ToolTripwire();
        const installIdentity = support.toolIdentityContext?.(lastCliVersion);
        let hermes: HermesCorrelation | null = null;
        const pinHermes = (version: unknown) => {
          // Unknown/mismatched builds keep the existing permission path. The
          // correlation reader must never turn that path's allow into a reject.
          hermes = (turn.permissionNow?.() ?? turn).noLimits !== true && support.toolCorrelationContext && version === "0.22.2" &&
            installIdentity?.hermesInstallSha === HERMES_VERSION_PIN["0.22.2"]
            ? new HermesCorrelation({
              ...support.toolCorrelationContext(turn),
              computer_servers: mcpServers.filter(server => server.name === "computer").length,
            }) : null;
          if (hermes) hermes.version = version;
        };
        const toolMatcher = support.toolTripwireMatcher ? new RegExp(`^(?:${support.toolTripwireMatcher(turn)})$`) : null;
        let toolIncident = false;
        const tripTool = () => {
          if ((turn.permissionNow?.() ?? turn).noLimits === true) return;
          if (!support.toolTripwire || toolIncident || state.settled) return;
          toolIncident = true;
          emit({ ...base(threadId, turnId), type: "runtime.error", message: "Hermes ran a tool without Murage’s check, so Murage stopped this turn." });
          const cancelProcess = proc;
          if (sessionId) NotModelRequest("ACP cancellation RPC interrupts an existing session.", send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } }, error => { if (error) acpFenced(error, "acp.cancel.tripwire", cancelProcess, { method: "session/cancel" }); }));
          settle(false, "gate_incident");
        };
        const checkTool = (u: any, facts: CallFacts, reportedSession: unknown) => {
          if ((turn.permissionNow?.() ?? turn).noLimits === true || hermes || !support.toolTripwire || !["in_progress", "completed", "failed"].includes(u.status)) return true;
          const raw = facts.rawInput && typeof facts.rawInput === "object" ? facts.rawInput as Record<string, unknown> : undefined;
          const hasIdentity = facts.title !== undefined || Boolean(raw && ("tool_name" in raw || "toolName" in raw));
          const identity = resolveToolIdentity(facts.title, facts.rawInput) ??
            (!hasIdentity ? toolNames.get(u.toolCallId)?.identity : undefined);
          if (identity && toolMatcher && !toolMatcher.test(identity)) return true;
          if (!toolIncident && typeof reportedSession === "string" && reportedSession === sessionId && toolAllows.accepts(u.toolCallId, identity, facts.rawInput, reportedSession)) return true;
          tripTool();
          return false;
        };
        // 1.0.19 A3: the calls whose ask already registered them, so their later tool_call is not registered again
        const askRegistered = new Set<string>();
        const rememberCall = (id: string, facts: CallFacts) => {
          callFacts.delete(id);
          callFacts.set(id, facts);
        };
        // Astra r1 (5): this turn asked for a session/load, so frames before its prompt are that session's history; its
        // origin is the server's to prove (the M7 (a) start record), not this driver's
        let loadIssued = false;
        // the load/resume reply (answer or error) came back: replay is over, so later frames are live even before the prompt
        let loadAnswered = false;
        const judgeAcpCall = (fields: CallFacts | undefined, register = false, callKey?: string) => {
          const hooks = acpOutsideHooks;
          if (!hooks) return;
          try { hooks.judge(threadId, acpOutsideCall(fields ?? {}, callKey), register); } catch {
            try { hooks.mark(threadId, "outside tool", "acp-judge-failed"); } catch { /* the server's mark failed: it fails closed on its side */ }
          }
        };
        /** A live tool frame's merged call, and whether the judge records it (null: an update that adds nothing to judge). */
        const readToolFrame = (u: any): { facts: CallFacts; register: boolean | null; id?: string; judged?: true } => {
          const id = typeof u.toolCallId === "string" ? u.toolCallId : undefined;
          if (u.sessionUpdate === "tool_call") {
            // 1.0.19 A5: the one judge of this call (the server does not judge its chip again): it registers at the
            // start, unless its ask already did
            // Astra r1 H2: a start after its ask merges onto the ask's facts and registers again whenever it changed the
            // call (a richer start names paths the ask did not); only a start that adds nothing is not registered twice
            // (merged only onto its own ask: facts kept from an earlier call that reused the id never carry over)
            const askedFirst = id !== undefined && askRegistered.has(id);
            const prior = id !== undefined && (askedFirst || support.toolTripwire) ? callFacts.get(id) : undefined;
            const present: CallFacts = {
              ...(u.kind !== undefined ? { kind: u.kind } : {}), ...(u.title !== undefined ? { title: u.title } : {}),
              ...(u.rawInput !== undefined ? { rawInput: u.rawInput } : {}), ...(u._meta !== undefined ? { _meta: u._meta } : {}),
              ...(u.locations !== undefined ? { locations: u.locations } : {}),
            };
            const facts: CallFacts = { ...(prior ?? {}), ...present };
            const changed = prior === undefined || JSON.stringify(prior) !== JSON.stringify(facts);
            if (id !== undefined) { askRegistered.delete(id); rememberCall(id, facts); }
            return { facts, register: !askedFirst || changed, id };
          }
          const prior = id !== undefined ? callFacts.get(id) : undefined;
          const meta = u._meta && typeof u._meta === "object" && "fuigo/tool" in u._meta ? u._meta : undefined;
          const brings = typeof u.kind === "string" || typeof u.title === "string" || u.rawInput !== undefined || meta !== undefined || u.locations !== undefined;
          const facts: CallFacts = {
            ...(prior ?? {}),
            ...(u.locations !== undefined ? { locations: u.locations } : {}),
            ...(typeof u.kind === "string" ? { kind: u.kind } : {}),
            ...(typeof u.title === "string" ? { title: u.title } : {}),
            ...(u.rawInput !== undefined ? { rawInput: u.rawInput } : {}),
            ...(meta !== undefined ? { _meta: meta } : {}),
          };
          if (id !== undefined) rememberCall(id, facts);
          return { facts, register: !prior || brings ? true : null, id };
        };
        /** ACPASKORDER-1028: the tool frames judged on receipt. The frame's row still waits its turn in the stream queue, but a
         *  permission request is answered outside that queue, so what came before it on the wire must already have been judged. */
        const judgedOnReceipt = new WeakMap<object, ReturnType<typeof readToolFrame>>();
        const judgeOnReceipt = (msg: any) => {
          const u = msg.params?.update;
          if (msg.method !== "session/update" || !u || typeof u !== "object" || (u.sessionUpdate !== "tool_call" && u.sessionUpdate !== "tool_call_update")) return;
          // the same frames the queue would judge: live ones of a running prompt
          if (!state.promptSent || msg.params._meta?.isReplay === true || state.settled || state.cancelRequested || (state.stopRequested && stopWasAsked())) return;
          // Hermes ends a permission with an update that is no call: only its own record can tell, in the queue
          if (hermes && (turn.permissionNow?.() ?? turn).noLimits !== true && u.sessionUpdate === "tool_call_update" && !callFacts.has(u.toolCallId)) return;
          const seen = readToolFrame(u);
          if (seen.register !== null) judgeAcpCall(seen.facts, seen.register, seen.id);
          judgedOnReceipt.set(u, { ...seen, judged: true });
        };
        const markAcpTurn = (source: "outside tool" | "helper", site?: string, params?: unknown, lifecycle = false) => {
          const hooks = acpOutsideHooks;
          if (!hooks) return;
          // NL-WIN-1018 D1: the param KEY names of a frame that marks (sorted, at most 16, plain names only; never a value)
          if (params && typeof params === "object" && !Array.isArray(params)) {
            const keys = Object.keys(params as Record<string, unknown>).filter((key) => /^[A-Za-z_]{1,32}$/.test(key)).sort().slice(0, 16);
            console.info(`acp mark-shape thread=${threadId} engine=${DRIVER_KIND} site=${site ?? "unlabelled"} keys=${keys.join(",")}`);
          }
          try { hooks.mark(threadId, source, site, lifecycle); } catch { /* the server's mark failed: it fails closed on its side */ }
        };
        let sessionId: string | null = null;
        const modelControls = new SessionModelControls({
          selection: support.selectModel, variants: support.modelVariants === true, displayName: ENGINE,
          model: () => cliTurn.model, reportedModel: () => cliTurn.model,
          state: () => proc?.sessionConfigResult, store: result => { if (proc) proc.sessionConfigResult = result; },
          report: () => {},
        });
        // NL-WIN-1018 D3e (MurageMain ruling): a server_status frame can arrive while session/new is still in flight (no session id bound
        // yet). If every other condition holds for the id the frame names, the decision waits for the bound id: the same id passes, any
        // other id marks at the next frame or request after the session binds. Nothing else about the frame is kept.
        const pendingStatus: string[] = [];
        const flushPendingStatus = (incoming?: unknown, isRequest = false) => {
          if (pendingStatus.length === 0) return;
          // a server request, or any frame that is not lifecycle metadata, while a decision is held and the id is still unbound: fail closed
          if (!sessionId && (isRequest || (incoming !== undefined && frameMarksWhileHeld(incoming)))) {
            pendingStatus.length = 0;
            if (!state.settled) markAcpTurn("outside tool", "acp-notify:_fuigo/mcp/server_status:unbound-with-activity");
            return;
          }
          const action = pendingStatusAction(pendingStatus, sessionId);
          if (action === "wait") return;
          pendingStatus.length = 0;
          if (action === "mark" && !state.settled) markAcpTurn("outside tool", "acp-notify:_fuigo/mcp/server_status:foreign-session");
        };
        // Interjections sent to this turn that the engine has not echoed yet.
        const interjectionsPending = new Set<string>();
        // Echo waiters of interjections still deciding delivery (P2), and ids
        // that got neither a response nor an echo in time. Those are
        // uncertain, never resent: a later echo confirms one (steer.confirmed).
        const interjectionEchoes = new Map<string, () => void>();
        const interjectionsUncertain = new Set<string>();
        // An interjection Fuigo accepted can miss the turn's final drain and run
        // as its own `interject-fallback-` turn after the prompt result. Murage
        // keeps its turn open through that turn so the reply lands in it.
        const fallback = {
          accepted: false,
          holding: false,
          running: null as string | null,
          /** a queued `interject-fallback-` prompt not yet running */
          queued: false,
          /** helpers already open when the first steer was accepted; anything opened
           * after that belongs to the follow-up. Any wake still owed after an accepted
           * steer counts as unfinished follow-up work (a wake can't be attributed). */
          helpersAtAccept: null as Set<string> | null,
          grace: undefined as ReturnType<typeof setTimeout> | undefined,
          cap: undefined as ReturnType<typeof setTimeout> | undefined,
          /** Set while holding: a stop brings the hold's end forward to its own bound. */
          onStop: undefined as (() => void) | undefined,
        };
        const markAccepted = () => {
          if (!fallback.helpersAtAccept) fallback.helpersAtAccept = new Set(helpers.open);
          fallback.accepted = true;
        };
        let promptStartedAt: number | null = null;
        // Sessions the engine has reported MCP-ready live on the process
        // (`proc.mcpReadySessions`), recorded from the first byte of its
        // stdout, so a notification that arrives BEFORE the session/new
        // response is kept, not lost.
        let wakeMcpList: (() => void) | undefined;
        let releaseMcpWait: (() => void) | null = null;
        // Rule 3b's first prompt hold (r7 addendum 3): one wait, armed before the
        // launch can see a request. Released by the reply, the bound, Stop or settle.
        let trustHold: Promise<void> | null = null;
        let releaseTrustHold: (() => void) | null = null;
        let trustHoldBound: ReturnType<typeof setTimeout> | null = null;
        // A generation 2 card the owner has open before the first prompt holds
        // that prompt until it is answered, skipped, stopped or settled, so an
        // attended card never closes just because the turn ran on and finished.
        // No timer: the owner's answer, or the turn ending, releases it.
        const cardHolds = new Map<string, { held: Promise<void>; release: () => void }>();
        const pendingFolderChoices = new Map<string, { sources: string[]; slot: NativeAskSlot }>();
        const releaseCardHold = (requestId: string) => { const hold = cardHolds.get(requestId); if (!hold) return; cardHolds.delete(requestId); hold.release(); };
        const releaseCardHolds = () => { for (const requestId of [...cardHolds.keys()]) releaseCardHold(requestId); };
        /** configureSession's wait for `modelsUpdateNotification` (awaitModelsUpdate): woken by the notification, the turn's end or a stop. */
        let releaseModelsWait: (() => void) | null = null;
        const failureObservations = createFuigoFailureObservations();
        const quiet = DRIVER_KIND === "opencodeGo" ? new OpenCodeQuiet((category, quietMs) => {
          if (!state.settled && !state.cancelRequested && !state.stopRequested) emit({ ...base(threadId, turnId), type: "turn.diagnostic", category, quietMs });
        }) : undefined;
        let interruptTimer: ReturnType<typeof setTimeout> | null = null;
        const rpcPending = new Map<
          number,
          {
            method: string;
            resolve: (v: any) => void;
            reject: (e: Error) => void;
            timer: ReturnType<typeof setTimeout> | null;
            /** live idle deadline, read for clearing; see `armIdle` */
            readonly idleTimer: ReturnType<typeof setTimeout> | null;
            /** restart this request's idle deadline (no-op without one) */
            armIdle: () => void;
          }
        >();
        // The folder-trust decision this turn runs under: the server's record
        // for the folder, or the owner's answer to the card raised below. It
        // also answers the engine's own request should one still arrive.
        const launchTrustAuthority = liveFolderTrustAuthority(turn);
        const automaticConfiguration = support.folderTrust === true && ((turn.permissionNow?.() ?? turn).noLimits === true
          || launchTrustAuthority?.level === "unlimited" || turn.folderTrustAuthorityNow !== undefined && !launchTrustAuthority
          || Boolean(turn.folderTrust?.noCardPickKeys?.length));
        // The folder file calls this launch's trust checks make, answered once off the serving thread (1.0.24 S03): the turn's real folder,
        // and whether each key the engine is expected to ask about is unrecordable. A key outside that set (another spelling, a main checkout
        // the engine collapsed onto) is resolved off the serving thread when the engine asks about it (handleFolderTrustV2, 1.0.25 S7); a key
        // nothing resolved answers as unrecordable (fail closed: withheld), never with a live file call.
        const launchRealCwd = await answerFromTrustFs(new Map(), () => canonicalFolder(cwd));
        const launchUnrecordable = await answerFromTrustFs(new Map(), () => new Map([...new Set([turn.folderTrust?.key, launchRealCwd, cwd])]
          .filter((path): path is string => typeof path === "string").map(path => [path, isUnrecordableTrustRoot(path)] as const)));
        const unrecordableNow = (path: string) => launchUnrecordable.get(path) ?? true;
        // what a card for each such key says, the same way: whether it is a repository, and the saved noes inside and above it (each one's
        // unrecordable check is a realpath). The turn's saved noes are a frozen snapshot, so the answer holds for the whole launch.
        const cardFacts = (path: string) => ({ repository: folderHasGit(path), inside: turn.folderTrust?.snapshot?.declines(path) ?? [], above: turn.folderTrust?.snapshot?.declines(path, true) ?? [] });
        const launchCardFacts = await answerFromTrustFs(new Map(), () => new Map([...launchUnrecordable.keys()].map(path => [path, cardFacts(path)] as const)));
        const folderFilesNow = async () => support.folderTrust && turn.folderTrust?.sources.length ? digest(await folderTrustFileStamp(turn.folderTrust.folder, turn.folderTrust.sources)) : null;
        const launchFolderFiles = await folderFilesNow();
        const launchSourceRevision = turn.folderTrust?.sourceNow?.().revision;
        const launchStoreRevision = turn.folderTrust?.sourceNow?.().storeRevision;
        const launchTrustPermission = (turn.permissionNow?.() ?? turn).noLimits;
        const queryAutomaticChoice = (key: unknown, scope: unknown, configKinds?: unknown) => automaticFolderChoice({
          turn, gate: turn.folderTrust, key, scope, configKinds, realCwd: launchRealCwd, unrecordable: unrecordableNow,
          processReply: support.folderTrustProcessReply?.(lastCliVersion) === true,
          live: !state.settled && !state.cancelRequested && !state.stopRequested && fence.live(), launchAuthority: launchTrustAuthority,
        });
        const queryUnpickedChoice = (key: unknown, scope: unknown, configKinds?: unknown) => automaticFolderChoice({
          turn, gate: turn.folderTrust, key, scope, configKinds, realCwd: launchRealCwd, unrecordable: unrecordableNow, unpicked: true,
          processReply: support.folderTrustProcessReply?.(lastCliVersion) === true,
          live: !state.settled && !state.cancelRequested && !state.stopRequested && fence.live(), launchAuthority: launchTrustAuthority,
        });
        const queryOwnerUnpickedAsk = (key: unknown, scope: unknown, configKinds?: unknown) => ownerUnpickedAsk({
          turn, gate: turn.folderTrust, key, scope, configKinds, realCwd: launchRealCwd, unrecordable: unrecordableNow,
          processReply: support.folderTrustProcessReply?.(lastCliVersion) === true,
          live: !state.settled && !state.cancelRequested && !state.stopRequested && fence.live(), launchAuthority: launchTrustAuthority,
        });
        // Recovery of a previously unreadable index cannot upgrade a rejected
        // launch halfway through its first turn. The next process decides again.
        const launchConfigurationMayTrust = queryAutomaticChoice(turn.folderTrust?.key, "configAndCommands").outcome === "trust";
        const automaticChoice = (key: unknown, scope: unknown, configKinds?: unknown) => launchConfigurationMayTrust ? queryAutomaticChoice(key, scope, configKinds) : rejectFolderConfiguration();
        /** What the owner can move in Murage: the permission level and the folder authority (it carries the saved-folder store). */
        const ownerSettingsLive = () => {
          const current = liveFolderTrustAuthority(turn);
          return (turn.permissionNow?.() ?? turn).noLimits === launchTrustPermission
            && current?.generation === launchTrustAuthority?.generation && current?.revision === launchTrustAuthority?.revision
            && current?.owner === launchTrustAuthority?.owner;
        };
        const trustEpochLive = () => {
          // A launch that could not trust anything (the upstream index was still being prepared, or a stored no)
          // granted nothing, so the index becoming readable mid-turn cannot change what it sent: only a launch that
          // may trust is cut short by a source change.
          return ownerSettingsLive() && (!launchConfigurationMayTrust || turn.folderTrust?.sourceNow?.().revision === launchSourceRevision);
        };
        /** What an automatic folder answer rests on beyond the process contract (folder and its files, saved choices, arguments), read now; null when
         *  any of it cannot be read. The per-message authority
         *  generation (and the revision that carries it) is left out: it names the message, and no answer depends on it. */
        const trustBasis = (): string | null => {
          const gate = turn.folderTrust, authority = liveFolderTrustAuthority(turn), source = gate?.sourceNow?.();
          if (!gate?.snapshot || !authority || !source?.readable) return null;
          return digest([authority.level ?? null, authority.owner, authority.ownerDirect ?? null, source]);
        };
        const checkTrustEpoch = () => {
          if (automaticConfiguration && !trustEpochLive()) throw new Error("Folder settings changed. Send your message again.");
        };
        let folderTrusted: FolderTrustDecision | "skipped" | null = automaticConfiguration ? "reject" : turn.folderTrust?.decision ?? null;
        // A private home cannot use Fuigo's own sign-ins (shared/fuigo-sign-in.ts): said at once, before an engine starts.
        const refusePrivateHomeSignIn = (sourceHome: string) => {
          const signIn = fuigoSignInFor(resolvedModel, sourceHome);
          if (signIn) throw new Error(FUIGO_SIGN_IN_SENTENCES[signIn]);
        };
        // Every automatic process is isolated from prior grants, including the picked positive.
        if (automaticConfiguration && !providerBinding && process.env.MURAGE_CLOUD_ROLE !== "home") {
          const sourceHome = await answerFromTrustFs(new Map(), () => fuigoHomeFromEnv(env)); // the canonical HOME: off the serving thread (1.0.24 S03)
          refusePrivateHomeSignIn(sourceHome);
          const isolated = isolatedFuigoConfigurationHome({ sourceHome });
          releaseIsolatedHome = isolated.release;
          if (launchTrustPermission === true) populateFuigoNoLimitsTurnHome(sourceHome, isolated.home);
          else populateFuigoAutomaticTurnHome(sourceHome, isolated.home);
          env.FUIGO_HOME = privateHome = isolated.home;
          // the owner's own extensions are linked into a No limits home, so what they hold counts too
          privateHomeIdentity = digest([sourceHome, fuigoTurnHomeContent(isolated.home), launchTrustPermission === true ? await fuigoOwnerExtensions(sourceHome) : null]);
          // The engine reads the owner's own login file; an owner who already names one keeps it (C01).
          if (isolated.login && !env.FUIGO_AUTH_PATH) env.FUIGO_AUTH_PATH = isolated.login;
          // Rebuild Murage's selected local-model entry in this private home.
          // The private home holds filtered configuration and excludes the saved trust file.
          if (support.resolveTurnModel?.(turn.model, env, config) !== resolvedModel)
            throw new Error("Engine settings changed. Send your message again.");
        }
        // H261 D5 B2: the owner forgot this folder's Trust. Their own Fuigo may still hold a trusting line for it, which Murage never edits,
        // so the engine starts on a private home holding the owner's home minus the trust file (and the login, read in place): it asks, and
        // the undecided-folder rules answer. A home that cannot be made fails the launch; it never falls back to the owner's home (B5).
        const forgottenTrustHome = support.folderTrust === true && turn.folderTrust?.forgotten === true && !automaticConfiguration && !providerBinding
          && process.env.MURAGE_CLOUD_ROLE !== "home" && turn.folderTrust.upstreamDeclined !== true;
        if (forgottenTrustHome) {
          const sourceHome = await answerFromTrustFs(new Map(), () => fuigoHomeFromEnv(env)); // off the serving thread (1.0.24 S03)
          refusePrivateHomeSignIn(sourceHome);
          const isolated = isolatedFuigoConfigurationHome({ sourceHome });
          releaseIsolatedHome = isolated.release;
          try { fillForgottenTrustHome(sourceHome, isolated.home); } catch (error) { isolated.release(); releaseIsolatedHome = undefined; throw error; }
          env.FUIGO_HOME = isolated.home;
          if (isolated.login && !env.FUIGO_AUTH_PATH) env.FUIGO_AUTH_PATH = isolated.login;
        }
        const folderSources = () => turn.folderTrust?.sources ?? [];
        // The user's own Fuigo install already trusts the folder (its
        // trusted_folders.toml, FUIGOTRUST2): the engine runs trusted from
        // its store whatever Murage recorded, so there is nothing to ask
        // and nothing was withheld. `--trust` is still passed only on
        // Murage's own decision: the engine's store needs no rewriting.
        // Generation 2 reads no Fuigo store on this path: the engine says for itself.
        const upstreamTrusted = trustGeneration === 1 && support.folderTrust === true && turn.folderTrust?.upstreamTrusted === true;
        const legacyWithheldAfterRequest = upstreamTrusted || turn.folderTrust?.upstreamReadable === false;
        // Whether every Murage decline reached this turn's Fuigo home (R4). Only a
        // fresh home whose seed was written can set it, so a missing value fails
        // closed to the card (R3 rule 3).
        let declinesSeeded = false;
        // The stored key S5a names, set only when the written seed holds a decline for exactly this folder.
        let seededDeclineChipKey: string | null = null;
        // R4, R5: seeds go in before the spawn, and only into a home made for this turn.
        // A decision that is not a stored record is a policy grant (a managed desk, Full access).
        const savedSeedGate = support.folderTrust ? turn.folderTrust : undefined;
        // Automatic choices have no seed representation. Keep the saved input byte-equal.
        const seedGate = automaticConfiguration ? undefined : savedSeedGate;
        if (automaticConfiguration) appendNative(threadId, { dir: "out", source: SOURCE, msg: {
          acpPool: "folder-config-seed", reason: seedGate === undefined ? "seed-suppressed" : "seed-present", outcome: folderTrusted === "trust" ? "trust" : "reject",
        } });
        const folderPolicyGrant = seedGate?.decision === "trust" && seedGate.fromRecord !== true && !(trustGeneration === 2 && seedGate.managedDesk);
        const freshFuigoHome = providerBinding?.freshFuigoHome ?? cloudUnroutedFuigoHome(support.driverKind, Boolean(providerBinding));
        // A Cloud seed lands when the launcher starts the engine, so its lines wait for the engine's first answer.
        let cloudSeedPending = false;
        let cloudPolicySeeded = false;
        // a home made for this turn alone: a grant written there dies with the process
        const freshHomeThisTurn = Boolean(freshFuigoHome && (freshFuigoHome.cloud || env.FUIGO_HOME === freshFuigoHome.path));
        // The saved projection, also at No limits where automatic choices skip the seed (the checker's cases run at unlimited).
        if (trustGeneration === 2 && savedSeedGate?.snapshot) trustCaptureSeed(threadId, turnId, savedSeedGate.seedComplete !== false && savedSeedGate.snapshot.seedComplete !== false, savedSeedGate.snapshot.rejectCount);
        if (trustGeneration === 1) {
          if (folderPolicyGrant) { fence.check("policy-applied"); turn.onFolderPolicyApplied?.(); } // G13a
        } else if (seedGate && seedGate.seedComplete !== false && seedGate.snapshot?.seedComplete !== false && freshFuigoHome && (freshFuigoHome.cloud || env.FUIGO_HOME === freshFuigoHome.path)) {
          fence.check("seed"); // G4
          const seed = await seedFuigoHome(freshFuigoHome, {
            // Below Full access a saved Trust is not seeded: the engine asks and Rule 3 applies the level rule (MAIN :19488). Declines always go in.
            trustKeys: levelLoadsFolderCommands(launchTrustAuthority) ? seedGate.snapshot?.seed.trustKeys ?? seedGate.trustKeys ?? [] : [],
            rejects: seedGate.snapshot?.seed.rejects ?? seedGate.rejects ?? [],
            realCwd: launchRealCwd,
            policyGrant: folderPolicyGrant,
            cloudHome: freshFuigoHome.cloud ? cloudEngineHome(support.driverKind) : null,
          });
          checkTrustEpoch();
          declinesSeeded = seed.declinesSeeded;
          seededDeclineChipKey = seed.chipKey;
          if (freshFuigoHome.cloud) {
            cloudRenderFuigoSeed(env, seed);
            cloudSeedPending = true;
            cloudPolicySeeded = seed.policySeeded;
          } else if (seed.policySeeded) { fence.check("policy-applied"); turn.onFolderPolicyApplied?.(); } // G13b
        }

        const send = (obj: unknown, done?: ApprovalWriteCallback, beforeWrite?: () => void, steerWrite = false) => {
          // Stop fences late replies before they can consult the turn's revoked
          // release binding. Complete waiting writers without releasing bytes.
          if (turnHalted()) {
            done?.(Object.assign(new Error("Engine input is closed"), { code: "ERR_STREAM_DESTROYED" }), false);
            return;
          }
          // Answering a server→client request (a permission decision, a file
          // read) hands the agent back the thing it was blocked on, so its
          // silence up to here was ours, not its: restart every idle deadline.
          const message = obj as { id?: unknown; method?: unknown; result?: unknown; error?: unknown };
          let submissionRefused = false;
          if (steerWrite) firstConnection = false;
          if (message.method === "session/prompt" && localPick && !localPick.current()) {
            if (!steerWrite && turn.attemptNotWritten) turn.attemptNotWritten(promptAttempt);
            else if (!engineWriteOccurred) turn.notWritten?.();
            done?.(new Error(modelUnavailable(localPick.model).message), false);
            return;
          }
          if (message.method === "session/prompt" && !steerWrite) {
            checkTrustEpoch();
            if (fuigoPromptPin && (fuigoPromptPin !== proc?.catalogPick?.confirmation || (keptFuigoPin && proc?.unfit))) {
              if (turn.attemptNotWritten) turn.attemptNotWritten(promptAttempt);
              else if (!engineWriteOccurred) turn.notWritten?.();
              done?.(new Error(`${ENGINE} changed model before the prompt`), false);
              return;
            }
            promptWrites++;
            engineWriteOccurred = true;
            turn.attemptWritten?.(promptAttempt);
            // Keep the RPC's failure receipt while observing prompt acceptance.
            // A refused final fence never gets a native response to end that RPC.
            const requestDone = done;
            done = (error, accepted) => {
              if (!error && accepted) {
                publishReplayOnWrite?.();
                turn.onEngineWrite?.();
              }
              // The refused prompt write is classified here, by the prompt's own path, and claims before the submission settle. A lease R of
              // this dispatch generation is joined (kind turn, memory-refused); with none, this claim is the first R, kind submission.
              const R = submissionRefused && error ? acpFenced(error, "acp.prompt", proc, { method: "session/prompt", kind: "submission" }) : undefined;
              if (submissionRefused && !state.settled) { if (R) void turnRef.settleFenced(); else settle(false, "submission_refused"); }
              replacement?.finish(promptWriteResult(error, accepted));
              requestDone?.(error, accepted);
            };
          }
          const nativeAnswer = message.id !== undefined && (message.result !== undefined || message.error !== undefined);
          if (nativeAnswer) {
            for (const pending of rpcPending.values()) pending.armIdle();
            // the same for the Fuigo watch: an answer is progress, and Murage's own work on the request is over
            engineRequestsOpen.delete(String(message.id));
            fuigoWatch?.progress();
          }
          fenceBeforeWrite(fence, state, obj, settleHalted);
          const promptFrame = (obj as { method?: string }).method === "session/prompt";
          const release = promptFrame ? <T>(wire: string, write: () => T): T => {
            try {
              if (steerWrite) return emitEngineWire(beforeWrite, wire, write, () => {
                if (turnHalted()) throw new Error("ACP_TURN_STOPPED");
                checkTrustEpoch();
                if (!beforeWrite) throw new Error("MEMORY_CONTEXT_REVOKED");
                beforeWrite();
              });
              return fencedSubmit(turn, write, wire, () => {
                if (turnHalted()) throw new Error("ACP_TURN_STOPPED");
                checkTrustEpoch();
                fenceBeforeWrite(fence, state, obj, settleHalted);
              });
            } catch (error) { if (!steerWrite) submissionRefused = true; throw error; }
          } : beforeWrite && nativeAnswer ? <T>(wire: string, write: () => T): T =>
            releaseNativeAnswer(turn.releaseBinding ?? null, "acp:approval", wire, () => {
              beforeWrite();
              return write();
            }) : undefined;
          let written: unknown;
          if (proc) written = writeTo(threadId, proc, obj, done, requestUrl, turn.releaseBinding, beforeWrite, release);
          else registerBusyloopRequestSite(fluxRouteFor(requestUrl), writeAcpResponse(child?.stdin, obj, (error, accepted) => {
            if (!error) appendNative(threadId, { dir: "out", source: SOURCE, msg: nativeLogMessage(obj) });
            else if (!done) console.warn(`acp write thread=${threadId} error=${approvalWriteReason(error)}`);
            done?.(error, accepted);
          }, requestUrl, turn.releaseBinding ?? null, beforeWrite, release));
          fenceAfterWrite(state, obj);
          return written;
        };
        /** `timeoutMs` is a hard deadline measured from the request. `idleMs`
         *  is for `session/prompt` alone — the one call that legitimately
         *  streams for minutes, so a wall-clock deadline would false-positive
         *  on a long answer. It restarts on every inbound line and on every
         *  answer we send, so it trips only on total silence; `idleMessage`
         *  becomes the rejection. */
        const request = (
          method: string,
          params: unknown,
          timeoutMs?: number,
          idleMs?: number,
          idleMessage?: string,
          toolStallMessage?: string,
          receive?: (result: any) => void,
          beforeWrite?: () => void,
          steerWrite = false,
        ) =>
          new Promise<any>((resolveRpc, rejectRpc) => {
            if (method === "session/load" || method === "session/resume") { loadIssued = true; loadAnswered = false; }
            // MURAGE_TURN_TRACE: time every engine round trip; a no-op when off.
            const rpcTrace = turnTrace(threadId);
            const rpcDone = rpcTrace.enabled ? rpcTrace.span(`rpc.${method}`) : null;
            const resolve = (value: any) => {
              if (method === "session/load" || method === "session/resume") loadAnswered = true;
              receive?.(value);
              // Trust capture (inert unless switched on): the `process` line is written only once the engine has ANSWERED.
              if ((method === "session/new" || method === "session/load") && trustCaptureOn()) {
                const sid = method === "session/new" ? value?.sessionId : (params as { sessionId?: unknown })?.sessionId;
                if (typeof sid === "string" && proc) trustCaptureProcess({ sessionId: sid, enginePid: engineProcessPid(proc.child), instanceId, threadId, turnId, prewarm: turn.prewarm === true, reused, cwd, method,
                  // Observed facts (design s3 E1): the folder-trust key only as its digest (as the :4767 observation), the destination as :4829.
                  key: createHash("sha256").update(turn.folderTrust?.key ?? "").digest("hex"), home: proc.captureHome,
                  destination: freshFuigoHome?.cloud ? "cloud-home" : freshFuigoHome ? "per-turn-local-home" : "own-local-home",
                  providerRouted: Boolean(providerBinding), managedDesk: Boolean(turn.folderTrust?.managedDesk) });
              }
              if (hermes) {
                if (method === "session/set_mode") hermes.mode = (params as { modeId?: unknown })?.modeId;
                else if ((method === "session/new" || method === "session/load") && value?.modes) hermes.mode = value.modes.currentModeId;
              }
              rpcDone?.("ok"); resolveRpc(value);
            };
            const reject = (error?: unknown) => {
              if (method === "session/load" || method === "session/resume") loadAnswered = true;
              // a log fault never holds the rejection back; a stop the owner asked for is not a failed turn
              try { if (method === "session/prompt" && !state.settled && !stopWasAsked()) console.warn(acpFailedPromptLine(threadId, turnId, error)); } catch { /* the rejection stands */ }
              rpcDone?.(error instanceof Error && /timed out|did not respond/i.test(error.message) ? "timeout" : "error");
              rejectRpc(error);
            };
            if (!proc) return reject(new Error(`${ENGINE} was not running.`));
            const id = nextRpcId++;
            let timer: ReturnType<typeof setTimeout> | null = null;
            if (timeoutMs) {
              timer = setTimeout(() => {
                rpcPending.delete(id);
                reject(new Error(acpRequestTimeoutMessage(ENGINE, method)));
              }, timeoutMs);
              timer.unref?.();
            }
            let idleTimer: ReturnType<typeof setTimeout> | null = null;
            // Silence spent waiting on a running tool; traffic resets it.
            let toolWaitedMs = 0;
            const armIdle = (waiting = false) => {
              if (!(idleMs && idleMs > 0)) return;
              if (!waiting) toolWaitedMs = 0;
              if (idleTimer) clearTimeout(idleTimer);
              idleTimer = setTimeout(() => {
                // Waiting on a person is not an unresponsive agent: an open
                // permission or question card holds the engine, so restart
                // instead of failing the turn under someone's cursor. The
                // same for a tool the agent is running: a quiet build or
                // `sleep` sends nothing until it ends.
                if (asksOpen() || humanWaitOpen(threadId) || runningTools.size) {
                  // An open card waits on a person for as long as it takes; a
                  // tool is bounded, so a tool never reported finished ends
                  // the turn instead of holding it forever.
                  if (!asksOpen() && !humanWaitOpen(threadId)) toolWaitedMs += idleMs;
                  else toolWaitedMs = 0;
                  if (asksOpen() || humanWaitOpen(threadId) || toolWaitedMs < acpToolMaxMs()) { armIdle(true); return; }
                }
                rpcPending.delete(id);
                const toolCapped = !asksOpen() && runningTools.size > 0;
                const error = new Error((toolCapped ? toolStallMessage : undefined) ?? idleMessage ?? `${method} stopped responding`);
                Object.assign(error, { acpPromptStall: true });
                reject(error);
              }, idleMs);
              idleTimer.unref?.();
            };
            armIdle();
            rpcPending.set(id, {
              method,
              resolve,
              reject,
              timer,
              get idleTimer() { return idleTimer; },
              armIdle,
            });
            lifecycle.record("rpc_requested", { rpcId: id, method });
            registerBusyloopRequestSite(fluxRouteFor(requestUrl), send({ jsonrpc: "2.0", id, method, params }, error => {
              if (!error) return;
              if (timer) clearTimeout(timer);
              if (idleTimer) clearTimeout(idleTimer);
              rpcPending.delete(id);
              // The prompt's own refusal is classified by its caller (it settles first); every other rpc claims here, before it rejects.
              if (method !== "session/prompt") acpFenced(error, "acp.rpc", proc, { method });
              reject(error);
            }, method === "session/prompt" && !steerWrite ? turn.beforeSubmit : beforeWrite, steerWrite));
          });

        /** Any stop reached this turn. Stop All and shutdown call `stop` without `cancelRequested`, which also decides whether a
         *  session/cancel went out and whether the process parks, so `stopRequested` is the wider latch for "send the engine nothing more". */
        const turnHalted = () => state.settled || state.cancelRequested || state.stopRequested || disposed || Boolean(proc?.closing) || Boolean(proc?.dead) || (!state.promptSent && !fence.live());
        const externalHalt = () => state.settled || state.cancelRequested || state.stopRequested || disposed || epochOf(threadId) !== catalogSetupEpoch;
        /** A stop someone asked for, as opposed to the engine going away. An interrupt (`cancelRequested`) always is, and so is Stop All, before
         *  and after the prompt. `dispose` (quit, restart, an engine retired) alone never is: that turn reads as the engine closing, before and
         *  after its prompt, so the turn is retried and whoever waits on it hears.
         *  THE one predicate: every site that ends a started turn as cancelled or as an engine failure (the prompt's result, its
         *  rejection, an oversized frame, the child's error and close, `settleHalted`) asks this, never `cancelRequested` or `disposed`
         *  on its own; so does the reader, which drops late output only after an asked Stop (a dispose alone still reads the reply). */
        const stopWasAsked = () => state.cancelRequested || state.stopAsked || (state.stopRequested && !disposed) || (!state.promptSent && fence.retired());
        /** 1.0.20 ctxrev: the mounted gate is waiting on a mount not yet proven ready. A Stop then (and the engine closing because of it) does
         *  not end the turn as cancelled: the gate wakes within one bounded read and settles it itself, by its refusal when the mount is still
         *  unproven, so the ledger decides between that refusal row and a confirmed Stop (JOINT RULING STOP-VS-REFUSAL). */
        let mcpGateDeciding = false;
        /** The end of a turn `turnHalted` caught before its prompt: nothing was written, and it ends at once, read as `stopWasAsked` reads it. */
        const settleHalted = () => {
          if (state.settled) return;
          // A refusal already sealed by the harness still owns this terminal. Teardown must never recheck the revoked permission to send.
          if (handedBack && !state.promptSent && turn.beforePrepare) {
            try { turn.beforePrepare("teardown"); } catch { settle(false, "submission_refused"); return; }
          }
          // The mounted gate is deciding (an oversized frame or the child's error after a Stop): it settles the turn itself, by its refusal
          // when the mount is still unproven, as it does for the child's close.
          if (stopWasAsked() || !disposed) { if (!mcpGateDeciding) settle(true, "cancelled"); return; }
          emit({ ...base(threadId, turnId), type: "runtime.error", message: engineClosedLine(ENGINE, null) });
          settle(false, "exit_before_result");
        };
        // Requesting termination is not closure; the teardown observes close.
        const stop = (reason: LifecycleStopReason) => {
          state.stopRequested = true;
          mountRelay?.retire();
          if (mountRelay) void mountRelay.finish();
          quiet?.stop();
          releaseModelsWait?.();
          lifecycle.record("stop_requested", {
            reason,
            pid: child?.pid ?? null,
            settled: state.settled,
            cancelRequested: state.cancelRequested,
            promptSent: state.promptSent,
            ...(child && process.platform === "win32" ? { containment: cliContainment(child) } : {}),
          });
          // Withdraw pending asks locally; the stop fence drops their replies.
          approvalDeliveryStop.abort();
          const retiringAsks = [...asks.values()].map(({ finish }) => finish("cancel", "system"));
          fallback.onStop?.();
          teardown?.markStopRequested();
          // A process a turn stops is never pooled again; its hooks stay so
          // this turn still observes the exit it asked for.
          if (proc) closeProcess(threadId, proc, reason, { keepHooks: true, observer: lifecycle.observeStopRoute });
          else if (child) killCliTree(child, lifecycle.observeStopRoute);
          return Promise.allSettled(retiringAsks).then(() => {});
        };

        // A peer may never acknowledge a native write. Retire its card within
        // a fixed budget and close that uncertain process before it can pool.
        const nativeAskRetirement = { timeoutMs: 1000, onTimeout: () => {
          if (proc) proc.unfit = 'native-ask-timeout';
          stop('turn_failure');
        } };

        // MURAGE_TURN_TRACE: tool round trips and permission waits (no-ops when off).
        const traceSpans = new Map<string, (outcome?: string) => void>();
        const traceOpen = (phase: string, key: unknown) => {
          const t = turnTrace(threadId);
          if (t.enabled && typeof key === "string") traceSpans.set(`${phase}:${key}`, t.span(phase));
        };
        const traceClose = (phase: string, key: unknown, outcome: unknown) => {
          const done = typeof key === "string" ? traceSpans.get(`${phase}:${key}`) : undefined;
          if (!done) return;
          traceSpans.delete(`${phase}:${key}`);
          done(String(outcome));
        };
        const traceToolOpen = (id: unknown) => traceOpen("tool.roundtrip", id);
        const traceToolClose = (id: unknown, status: unknown) => traceClose("tool.roundtrip", id, status);

        /** Streamed text and reasoning since the last committed item, tagged
         * for an exact retry discard (Fuigo retryDiscard). `epoch` counts
         * response boundaries and discards. `done` marks a segment whose
         * response has completed (response_completed): no discard can reach it. */
        type StreamSeg = { kind: "text" | "reasoning"; epoch: number; startMs: number | undefined; text: string; done?: boolean;
          /** The call id of a hosted tool row of the same, still open response
           * that came after this text: when the text is committed it closes an
           * item here, saved before that row (`beforeItemId`). */
          cut?: string; itemId?: string };
        const streamSegs: StreamSeg[] = [];
        let streamEpoch = 0;
        let retryDiscard = false;
        /** Hosted (backend) tool rows still running, by call id, with the
         * streamStartMs of the attempt that started them and the response
         * epoch they started in. A discard of that attempt closes them as
         * interrupted; they are never dropped. The epoch is what a discard
         * without streamStartMs matches, so an attempt that streamed only a
         * row (no text to identify it) is still reached. */
        const hostedRows = new Map<string, { startMs: number; epoch: number }>();
        const interruptedRows = new Set<string>();
        /** The next text chunk follows a deferred tool row and starts a new
         * item. Its completion must retain the same stream identity. */
        let liveBreak = false;
        let lastReplyChunk = "";
        let textItemId = randomUUID();
        const dropTextSegs = () => { for (let i = streamSegs.length - 1; i >= 0; i--) if (streamSegs[i].kind === "text") streamSegs.splice(i, 1); };

        /** Emit buffered assistant text as its own item, then clear it. Text a
         * hosted tool row interrupted (`cut`) closes one item per part. */
        const flushAssistantText = () => {
          const text = state.text;
          state.text = "";
          liveBreak = false;
          const texts = streamSegs.filter(seg => seg.kind === "text");
          dropTextSegs();
          if (!text.trim()) return;
          const parts: Array<{ text: string; before?: string; itemId: string }> = [];
          if (texts.some(seg => seg.cut) && texts.map(seg => seg.text).join("") === text) {
            let part = "", itemId = texts[0]!.itemId!;
            for (const seg of texts) {
              if (!part) itemId = seg.itemId!;
              part += seg.text;
              if (seg.cut) { parts.push({ text: part, before: seg.cut, itemId }); part = ""; }
            }
            parts.push({ text: part, itemId });
          } else parts.push({ text, itemId: textItemId });
          textItemId = randomUUID();
          // Committing a text item clears both renderer streams, so the reasoning
          // shown before it is retired too: a later discard must never bring it back.
          for (let i = streamSegs.length - 1; i >= 0; i--) if (streamSegs[i].kind === "reasoning") streamSegs.splice(i, 1);
          state.producedItem = true; modelOutput = true;
          // A part a hosted row cut is saved before that row, so the transcript
          // reads text, row, text in the order it streamed.
          for (const part of parts) if (part.text.trim()) {
            const event = base(threadId, turnId);
            // Deltas, retry resets and the committed snapshot share one item.
            // A hosted-tool boundary starts the next item before its first delta.
            emit({ ...event, type: "item.completed", itemId: part.itemId, itemType: "assistant_text", origin: "engine", text: part.text, ...(part.before ? { beforeItemId: part.before } : {}) });
          }
        };
        /** Fuigo retryDiscard: text is provisional until its response
         * completes. A tool row the same open response streams (a hosted tool:
         * web_search, x_search, code_interpreter) does not commit it, because a
         * discard of that attempt must still be able to take it back; the row
         * shows at once and the text is committed when the response completes,
         * saved before the row. Only a hosted row (`_meta.backend`) tagged with
         * its streamStartMs defers; a client-executed row commits the text first,
         * as it always did. Returns true when the text was kept provisional. */
        const deferAtToolRow = (startMs: unknown, backend: boolean, callId: unknown) => {
          if (!retryDiscard || !backend || typeof startMs !== "number" || typeof callId !== "string") return false;
          const texts = streamSegs.filter(seg => seg.kind === "text");
          const last = texts[texts.length - 1];
          if (!last || last.done || last.startMs !== startMs || !state.text.trim()) return false;
          // a second row right after the first: the text still reads before the first
          if (last.cut) return true;
          last.cut = callId;
          liveBreak = true;
          return true;
        };

        // OpenCode --print-logs can echo opaque credentials in provider errors.
        // Both native sinks share this allowlist; pattern redaction is not a
        // privacy boundary for arbitrary upstream text or structured fields.
        const capturedEngineStderr = () => {
          const captured = acpEngineStderrCapture(stderrDiagnostic, stderrDiagnosticTruncated);
          if (DRIVER_KIND !== "opencodeGo") return captured;
          if (!sessionId) return "";
          const categories = new Set(captured.split(/\r?\n/).map(line => parseOpenCodeFailure(line, sessionId!)).filter(category => category !== undefined));
          return [...categories].map(category => JSON.stringify({ type: "opencode_failure", category })).join("\n");
        };

        /** A failed turn keeps the engine's last stderr lines in the thread's
         * native log as one bounded, redacted record for support; otherwise
         * the ring is gone with the process. */
        const persistEngineStderr = (stopReason: string | null) => {
          const captured = capturedEngineStderr();
          let lines = redactSecretsInText(stripVTControlCharacters(captured)).split(/\r?\n/);
          // eslint-disable-next-line no-control-regex -- matching them is the point
          lines = lines.map((line) => line.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").trimEnd()).filter(Boolean);
          if (!lines.length) return;
          const kept = lines.slice(-ENGINE_STDERR_LINES);
          // OpenCode's captured text is already reduced to {"type":"opencode_failure","category"} lines (capturedEngineStderr), so the
          // category is a closed enum value, never engine text: it is the one thing the allowlist adds to the counts
          const categories = DRIVER_KIND !== "opencodeGo" ? [] : [...new Set(captured.split(/\r?\n/).map((line) => { try { return (registerBusyloopPayloadSite("read", JSON.parse(line)) as { category?: unknown }).category; } catch { return undefined; } })
            .filter((category): category is string => category === "authentication" || category === "rate_limit" || category === "unavailable" || category === "tool_count"))];
          // NOLIMITS 1.0.18 sink allowlist (MurageMain ruling 11-06): engine stderr is free text (it can quote a file or a
          // command), so the native trace keeps that the engine wrote it and how much, never the lines
          appendNative(threadId, {
            dir: "in",
            source: SOURCE,
            msg: { engineStderr: { stopReason, lineCount: kept.length, truncated: stderrDiagnosticTruncated || kept.length < lines.length, ...(categories.length ? { categories } : {}) } },
          });
        };

        // Sub agents the engine runs for this turn (Fuigo: SubagentSpawned,
        // SubagentProgress and SubagentFinished on `_fuigo/session_notification`).
        // The prompt result is not the end of the turn while any still runs:
        // the turn is held open so their asks take the normal approval path.
        const helperReads = new HelperReadEvidence();
        const helpers = { tracker: new SubtaskTracker(), open: new Set<string>(), holding: false, wakePending: false, cap: undefined as ReturnType<typeof setTimeout> | undefined };
        const emitSubtask = (subtask: ReturnType<SubtaskTracker["end"]>) => {
          if (subtask) emit({ ...base(threadId, turnId), type: "turn.subtask", subtask, subtasks: helpers.tracker.snapshot() });
        };
        let fuigoOmissions: FuigoOmissions | undefined;
        let settledUsage: CacheUsage | undefined;
        let settledCharge: number | undefined;
        let settledBusy: Extract<RuntimeEvent, { type: "turn.completed" }>["fuigoBusy"];
        let noticeBusy: ReturnType<typeof fuigoBusyDeadline>;
        let terminalBusyNotice: { attempt: number; status: boolean | undefined } | undefined;
        let resultClock: ReturnType<typeof fuigoBusyClock> | undefined;
        // Physical close can precede a held native receipt. Stop owns both,
        // including another Stop while settlement is already in progress.
        /** nativecrash G3: the turn's one refusal join (M1). `settleFenced` is the composite's first part: this turn's one settle. The terminal
         * follows the fence kind (model r4 0.5, P1/P5): kind turn is memory-refused; kind submission (the prompt write's own first claim,
         * no lease R) keeps submission_refused. */
        const turnRef: RefusalOwner & { settleFenced: () => Promise<unknown> } = { teardowns: [], settleFenced: () => { settle(false, turnRef.fenced?.kind === "submission" ? "submission_refused" : "memory-refused"); return settlement; } };
        /** Claims + registers a fenced refusal (M3); the CAS winner runs the ONE close, whose composite starts with this turn's settle (M2). */
        const acpFenced = (error: unknown, site: string, target: AcpProcess | null | undefined, extra: { requestId?: string | number | null; method?: string | null; kind?: "turn" | "submission" } = {}): FencedRefusal | undefined => {
          const R = refusalFor(error, site, { engine: DRIVER_KIND, threadId, binding: turn.releaseBinding, owner: turnRef, target, kind: "turn", ...extra });
          if (R?.closer === "driver") turnRef.teardowns?.push(R.close(composeClose(turnRef, async (): Promise<CloseResult> => {
            const [turnDone, poolDone, mountsClosed] = await Promise.all([
              waitTurnChildren(threadId, turnId, acpStopBudget()), poolTeardowns.wait(threadId, undefined, acpStopBudget()), waitMountRelays(threadId, turnId),
            ]);
            const done = turnDone.closeConfirmed ? poolDone : turnDone;
            return done.closeConfirmed && mountsClosed ? { confirmed: true }
              : { confirmed: false, reason: !done.closeConfirmed && done.reason === "timeout" ? "timeout" : "stop-failed" };
          })));
          return R;
        };
        let finishSettlement!: () => void;
        const settlement = new Promise<void>(resolve => { finishSettlement = resolve; });
        let engineCloseFailure: { message: string; nothingSent?: true } | undefined;
        const settle = (
          ok: boolean,
          stopReason: string | null,
          cause: LifecycleStopReason = ok ? "turn_complete" : "turn_failure",
          terminalSite?: "end_turn" | "settle_held",
        ) => {
          if (state.settled) return settlement;
          const fencedHere = turnRef.fenced ?? fencedOf(turn);
          // A refusal before the prompt writer can leave the close unclaimed. The lease still needs a confirmed close.
          if (fencedHere?.lease) fencedHere.noClaim();
          if (fencedHere && !turnRef.fenced) turnRef.fenced = fencedHere;
          if (turnRef.fenced) fencedTurns.set(threadId, { turnId, refusal: turnRef.fenced });
          const interrupted = state.cancelRequested || state.stopRequested || fallback.accepted || interjectionsPending.size > 0 || interjectionsUncertain.size > 0;
          const readsComplete = terminalSite !== undefined && complete_flag('acp', { site: terminalSite, cancel_requested: state.cancelRequested || state.stopRequested, interj_accepted: fallback.accepted, interj_pending: interjectionsPending.size, interj_uncertain: interjectionsUncertain.size }, new Set(['acp-helpers']));
          const helperRow = terminalSite === 'settle_held' ? helperReads.terminal('acp-helpers', terminalSite, interrupted) : undefined;
          if (!interrupted) {
            const withheld = [...new Set([...pendingFolderChoices.values()].filter(value => !value.slot.closed && !value.slot.writing).flatMap(value => value.sources))];
            if (withheld.length) noteFolderTrust(folderTrustWithheldName(withheld));
          }
          state.settled = true;
          mountRelay?.promptSettled();
          // a Stop or cancel settles ok as "cancelled": the carrying turn never completed, so the mark stays
          if (ok && !interrupted && stopReason !== "cancelled" && !turnRef.fenced && recoveryCarried !== undefined) clearCompaction(threadId, recoveryCarried);
          replacement?.finish(promptWrites > 0 ? "uncertain" : "none");
          retirePendingCatalogs();
          if (!child) releaseHookCanon(hookCanon);
          quiet?.stop();
          if (!child) mcpLaunch.release?.();
          stopFuigoWatch();
          releaseTrustHold?.();
          releaseCardHolds();
          approvalDeliveryStop.abort();
          endTurnTrace(threadId, ok ? (stopReason ?? "ok") : "failed");
          state.finished = ok && stopReason === null;
          state.failed = !ok;
          lifecycle.record("turn_settled", {
            reason: cause,
            settled: true,
            cancelRequested: state.cancelRequested,
            promptSent: state.promptSent,
          });
          if (!ok) { persistEngineStderr(stopReason); providerBinding?.keepLogs(turnId); }
          if (helpers.cap) clearTimeout(helpers.cap);
          if (fallback.grace) clearTimeout(fallback.grace);
          if (fallback.cap) clearTimeout(fallback.cap);
          const closeHelpers = state.cancelRequested && stopReason === "cancelled" && helpers.tracker.openCount() > 0;
          if (!closeHelpers) for (const subtask of helpers.tracker.endAll(false)) emitSubtask(subtask);
          if (interruptTimer) clearTimeout(interruptTimer);
          releaseMcpWait?.();
          releaseModelsWait?.();
          // Replacement children share the turn home until settlement and the last physical close.
          if (!child) teardowns.launchedNothing(threadId, turnId);
          const pending = turnChildren.get(turnId)?.pending;
          // a reused process runs on the home of the message that started it: this message's own was never used
          if (!pending?.size || reused) releaseHome();
          else if (providerBinding || releaseIsolatedHome) {
            const engine = proc;
            let parked = false;
            for (const lease of pending.values()) lease.onClosed(() => {
              parked ||= lease.handedToPool;
              if (pending.size) return;
              // a parked engine still runs on this home, whichever child closed last: it goes when that engine does
              if (parked && engine) engine.catalogLifetime.onClosed(releaseHome);
              else releaseHome();
            });
          }
          // Native ask retirement writes and commits asynchronously. In particular,
          // a late folder-trust reject marks the process unfit for reuse. Wait
          // for those receipts before parking it or emitting turn.completed.
          const retiringAsks = [...asks.values()].map(({ finish }) => finish("cancel", "system"));
          for (const p of rpcPending.values()) {
            if (p.timer) clearTimeout(p.timer);
            if (p.idleTimer) clearTimeout(p.idleTimer);
            p.reject(new Error("turn settled"));
          }
          rpcPending.clear();
          const finishTurn = (helperCloseConfirmed = false) => {
            if (closeHelpers) for (const subtask of helpers.tracker.endAll(helperCloseConfirmed ? "stopped" : false)) emitSubtask(subtask);
            active.delete(threadId);
            endPrewarm();
            // Only a clean finish parks the process (see the pool notes). It is
            // parked BEFORE the final events, so a listener that starts the next
            // turn at once finds it, and so the turn's teardown is already
            // released when the harness asks for it.
            // An interjection still unechoed may yet run as its own fallback turn
            // on this process; parking it would leak that turn into the next one.
            // An uncertain one may still arrive, so that process is never reused either.
            // design-1022-grokwarm r2 B4b: a prompt-scoped dispatch parks only when its turn ended quiet (an adopted turn that wrote
            // no prompt, an intent warm, has no turn of its own to judge; any stale frame it saw already marked the process unfit)
            let park = proc !== null && poolable && ok && stopReason === null && !state.cancelRequested && proc.unfit === null
              && (!scopedFuigoRequested || pscopeEligible(proc))
              && (!pscope.on || pscope.ids.size === 0 || pscope.quiet === true)
              && interjectionsPending.size === 0 && interjectionsUncertain.size === 0
              && fallback.running === null && !fallback.queued
              && sessionId !== null && !proc.dead && !proc.closing
              && proc.child.exitCode === null && proc.child.signalCode === null
              && !disposed && epochOf(threadId) === startEpoch;
            // MAIN-RULING n4:21286 (2) / :20700 (4)(a): a mounted engine that served the browser releases the claim here, before the
            // park; no hook (or one that throws) = no park, and the park waits on the release receipt below
            let browserReleased: Promise<boolean> | undefined;
            if (park && mounted && turn.integrations?.browser) {
              try { browserReleased = turn.releaseBrowserClaim?.(); } catch { browserReleased = undefined; }
              if (!browserReleased) {
                park = false;
                console.info(`acp close thread=${threadId} reason=browser-release-missing`);
                appendNative(threadId, { dir: "out", source: SOURCE, msg: { acpPool: "close", reason: "browser-release-missing" } });
              }
            }
            if (proc && proc.unfit && !proc.closing) {
              console.info(`acp close thread=${threadId} reason=${proc.unfit}`);
              appendNative(threadId, { dir: "out", source: SOURCE, msg: { acpPool: "close", reason: proc.unfit } });
            }
            // P15 / MAIN-RULING n4:20700 (2) 'no settle receipt = no park': a mounted engine is parked at once (so the pool owns it and
            // every Stop All, reset, interrupt and holdIdle closes it as usual); its relay joins the bot hold in this same step
            // (finish -> settle), no mounted turn takes it while that hold stands (relayHeld at adoption), and an unconfirmed stop
            // closes it (below), also when the sweep has already ended the hold.
            const closeOnUnsettled = park && mounted && !!mountRelay;
            if (park) {
              teardown?.detach();
              // MAIN-RULING warm-active-only: a non-owner turn's engine never names the bot, so it never takes that bot's one slot
              parkProcess(threadId, proc!, sessionId!, turn.prewarm === true,
                turn.warmIdentity?.audience === "non-owner" ? undefined : turn.warmIdentity?.botId, pscopeEligible(proc));
              if (browserReleased) {
                const parked = proc!, receipt = browserReleased;
                parked.browserRelease = receipt;
                const unconfirmed = () => { if (parked.browserRelease === receipt) closeProcess(threadId, parked, "browser-release-unconfirmed"); };
                void receipt.then(released => { if (released !== true) unconfirmed(); else if (parked.browserRelease === receipt) parked.browserRelease = null; }, unconfirmed);
              }
            } else if (mounted && proc && ok && !proc.closing) {
              // WARM W1 F8 [R3.4-G3]: no in-band barrier orders an ACP agent's own late session/update and request_permission
              // writes, and its frames carry no prompt-scoped id, so a mounted process is retired before any handoff (R3 reason);
              // the next turn starts cold and session/load keeps the conversation.
              console.info(`acp close thread=${threadId} reason=native-no-barrier`);
              appendNative(threadId, { dir: "out", source: SOURCE, msg: { acpPool: "close", reason: "native-no-barrier" } });
            }
            flushAssistantText();
            if ((ok || state.promptSent) && !state.cancelRequested) mountRelay?.reportUnavailable(() => base(threadId, turnId), emit);
            // The Ask hard stop's one note, when something was refused and the reply does not already say it.
            if (askStopRefused && !replyCarriesAskStopNote(askStopReply)) {
              const itemId = `ask-stop-${turnId}`;
              emit({ ...base(threadId, turnId), type: "item.started", itemId, itemType: "tool", origin: "murage", title: ASK_STOP_NOTE, toolKind: "notice" });
              emit({ ...base(threadId, turnId), type: "item.completed", itemId, itemType: "tool", ok: true });
            }
            // The chat offers Try again on the last row, after the supplemental notices.
            if (engineCloseFailure) emit({ ...base(threadId, turnId), type: "runtime.error", ...engineCloseFailure });
            // The engine ended the prompt itself right after a deny (no Stop, no host interrupt): say whose deny it was.
            const deniedBy = ok && stopReason === "cancelled" && !state.cancelRequested ? state.deniedBy : undefined;
            emit({ ...base(threadId, turnId), type: "turn.completed", ok, stopReason, cost: null, ...(!ok && !stopWasAsked() && settledBusy && turn.fuigoBusyContext ? { fuigoBusy: settledBusy } : {}), ...(fuigoOmissions ? { fuigoOmissions } : {}), ...(readsComplete ? { readsComplete: true as const } : {}), ...(helperRow ? { helperRow } : {}), ...(deniedBy ? { deniedBy } : {}), ...(settledUsage ? { usage: settledUsage } : {}), ...(settledCharge !== undefined ? { charge: settledCharge } : {}), ...(state.toolsUnavailable.length ? { toolsUnavailable: state.toolsUnavailable } : {}), ...(state.mcpReadiness ? { mcpReadiness: state.mcpReadiness } : {}) });
            // The durable completion precedes physical mount teardown.
            if (park) mountRelay?.handOff();
            // DESIGN-WINWARM-1221 C2: the owner's parked engine keeps its shims (their ticket and socket live as long as the engine), so
            // the next turn's session/load sees the same specs and the engine restarts nothing; this turn's backing children still end.
            const keep = closeOnUnsettled && mountedReuse() && pscopeEligible(proc) && proc!.unfit === null && !mountRelay!.hasUnavailableMounts();
            let settled: Promise<boolean> | undefined;
            if (keep) {
              const parked = proc!;
              parked.keptRelay = mountRelay;
              settled = mountRelay!.keep(() => closeProcess(threadId, parked, "kept-shim-activity"));
            } else {
              mountRelay?.retire();
              settled = mountRelay?.finish();
            }
            if (closeOnUnsettled && settled) {
              const parked = proc!;
              void settled.then(confirmed => { if (!confirmed) closeProcess(threadId, parked, "relay-unsettled"); }, () => closeProcess(threadId, parked, "relay-unsettled"));
            }
            if (!park && !closeHelpers) stop(cause); // the agent process does not exit on its own
            if (turnRef.fenced && proc) detachFenced(threadId, proc);
            forgetPrewarm();
            finishSettlement();
          };
          const finish = () => {
            if (!closeHelpers) { finishTurn(); return; }
            // A parent cancel receipt can precede its helpers' process exit.
            void stop(cause);
            void waitTurnChildren(threadId, turnId, acpStopBudget()).then(
              result => finishTurn(result.closeConfirmed), () => finishTurn(),
            );
          };
          if (retiringAsks.length) void Promise.allSettled(retiringAsks).then(finish);
          else finish();
          return settlement;
        };

        // A question for the owner (a vendor ask in QUESTION_METHODS: Fuigo's
        // `_fuigo/ask_user_question`, Grok Build's `x.ai/ask_user_question`,
        // Cursor's `cursor/ask_question`; an ACP `elicitation/create` form or
        // URL) → canonical request.opened with `questions`. Never auto-answered
        // in any mode; a skip, the 30-minute timeout or the turn ending sends
        // the engine its own honest no-answer (the vendor's `cancelled`,
        // elicitation `decline`/`cancel`). A request whose shape the entry
        // cannot read fails closed: one line, and the vendor is told nobody answered.
        const handleQuestionRequest = (msg: any, kind: AcpQuestionMethod | "elicitation" | "fuigo-elicit") => {
          const requestProcess = proc;
          const params = msg.params ?? {};
          const vendor = typeof kind === "object" ? kind : null;
          const urlMode = !vendor && params.mode === "url";
          const normalized =
            vendor
              ? vendor.parse(params)
              : urlMode
                ? fromElicitationUrl(params.message, params.url)
                : fromElicitationForm(params.message, params.requestedSchema);
          // the elicitation reply vocabularies: ACP elicitation, Fuigo's MCP bridge
          const reply = (action: "accept" | "decline" | "cancel", content?: unknown) =>
            kind === "fuigo-elicit"
              ? { outcome: action, ...(content !== undefined ? { content } : {}) }
              : { action, ...(content !== undefined ? { content } : {}) };
          const cancelled = vendor ? vendor.cancelled : reply("cancel");
          if (!normalized.ok) {
            emit({
              ...base(threadId, turnId),
              type: "runtime.error",
              message: `${ENGINE} asked a question Murage could not show (${normalized.error}); it was told nobody answered`,
            });
            return NotModelRequest("ACP initialization, session configuration, cancellation, filesystem or permission response; no session/prompt is submitted", send({ jsonrpc: "2.0", id: msg.id, result: cancelled }, error => { if (error) acpFenced(error, "acp.reply.control.a", requestProcess, { requestId: msg.id, method: msg.method }); }));
          }
          flushAssistantText();
          const questions: QuestionSpec[] = normalized.questions;
          const vendorAnswer = "reply" in normalized ? (normalized.reply as (answers: readonly QuestionAnswer[]) => unknown) : undefined;
          const requestId = newId();
          const slot: NativeAskSlot = { closed: false };
          const finish: AcpAskFinish = (behavior, source = "user", answers) => {
            const picks = behavior === "answer" && answers?.length ? answers : null;
            // a vendor reply that maps to no answer is its cancelled reply, never a guessed one
            const vendorReply = vendor && picks ? vendorAnswer?.(picks) : null;
            const answered = vendor ? (vendorReply === null || vendorReply === undefined ? null : picks) : picks;
            let result: unknown;
            if (answered) {
              result =
                vendor
                  ? vendorReply
                  : urlMode
                    ? reply("accept")
                    : reply("accept", toElicitationContent(params.requestedSchema, questions, answered));
            } else if (!vendor && source === "user") {
              result = reply("decline");
            } else {
              result = cancelled;
            }
            return deliverNative(slot, source === 'user' ? 'answer' : 'retire', JSON.stringify({behavior,result}),
              () => new Promise<boolean>((resolve, reject) => registerBusyloopRequestSite(fluxRouteFor(requestUrl), send({ jsonrpc: '2.0', id: msg.id, result }, error => isMemoryRefusal(error) ? reject(error) : resolve(!error)))),
              () => !!child && child.stdin.writable && !child.stdin.destroyed, accepted => {
                asks.delete(requestId); fallbackChanged(); traceClose('permission.wait',requestId,behavior); timer?.clear();
                answerTransport.confirm(threadId, requestId, Promise.resolve(accepted));
                emit({ ...base(threadId, turnId), type: 'request.resolved', requestId,
                  behavior: accepted && answered ? 'answer' : 'deny', source: source === 'system' ? 'system' : accepted ? source : 'unavailable' });
              }, () => true, nativeAskRetirement, error => { acpFenced(error, "acp.question", requestProcess, { requestId: msg.id, method: msg.method }); });
          };
          // awake time (1.0.10 C3): a sleep with the card open does not count toward its deadline
          const timer = turn.unattendedAskNote ? wakeAwareTimeout(() => finish("deny", "timeout"), QUESTION_TIMEOUT_MS) : undefined;
          traceOpen("permission.wait", requestId);
          asks.set(requestId, { finish });
          emit({
            ...base(threadId, turnId),
            type: "request.opened",
            requestId,
            requestType: "question",
            tool: vendor ? vendor.tool : "elicitation",
            summary: questions[0]!.question.slice(0, 300),
            // the first question's labels keep voice and older clients working
            choices: questions[0]!.options.map((option) => option.label),
            questions,
          });
        };

        // A folder-trust notice in the conversation: an activity chip under the
        // "untrusted folder:" / "trusted folder:" convention (shared/folder-
        // trust.ts), rendered as a neutral notice that stays visible with Tool
        // calls off. ok:true — the turn is fine, the folder's files were
        // simply left out (or apply next time).
        let noticeSeq = 0;
        let prePromptNoticeShown = false;
        const publishFolderTrustNotice = (name: string, noticeIdentity?: string) => {
          const itemId = `folder-trust-${turnId}-${++noticeSeq}`;
          emit({ ...base(threadId, turnId), type: "item.started", itemId, itemType: "tool", origin: "murage", title: name, ...(noticeIdentity ? { folderTrustNoticeIdentity: noticeIdentity } : {}), });
          emit({ ...base(threadId, turnId), type: "item.completed", itemId, itemType: "tool", ok: true });
          trustCaptureNotice(threadId, turnId, name);
        };
        const choiceDecidedAt = (askedKey: unknown): number | null => {
          for (const key of [askedKey, turn.folderTrust?.key]) {
            const at = typeof key === "string" ? turn.folderTrust?.snapshot?.lookup?.(key).decidedAt : undefined;
            if (at) return at;
          }
          return null;
        };
        const noteFolderTrust = (name: string, noticeIdentity?: string, observation?: { kind: FolderTrustActivityKind; keyDigest: string; revision: string; instanceId?: string; generation?: 1 | 2; destination?: FolderTrustActivityDestination; reason?: FolderTrustActivityReason; turnId?: string; processId?: string; requestId?: string; choiceKey?: unknown }) => {
          if (turn.prewarm || turnHalted()) return;
          // Runtime listeners are synchronous. The activity append joins this
          // transaction; a failed append rolls back the unique insertion too.
          if (noticeIdentity) transaction(db => { if (recordActivity(threadId, "configuration-withheld", "notice", /^[0-9a-f]{64}$/.test(noticeIdentity) ? noticeIdentity : folderTrustKeyDigest(noticeIdentity), "configuration-withheld", "saved-decline", db)) publishFolderTrustNotice(name, noticeIdentity); });
          else {
            // The owner's own Trust is told once, in the first reply after the press; every later reply only keeps its record.
            const decidedAt = observation && folderTrustChosen(name) ? choiceDecidedAt(observation.choiceKey) : null;
            const told = observation !== undefined && decidedAt !== null && savedChoiceSentSince(observation.keyDigest, decidedAt);
            if (observation) recordActivity(threadId, observation.kind, observation.revision.slice(0, 128), observation.keyDigest, observation.kind, observation.reason ?? "none", undefined, { instanceId: observation.instanceId, generation: observation.generation, destination: observation.destination });
            if (!told) publishFolderTrustNotice(name); // one capture line per line in the chat: a line not shown writes none
          }
        };

        // Folder trust is permission, even though the protocol encodes it as
        // a question. Resolve the live gate before creating its prompt hold.
        const askFolderTrust = (
          sources: string[],
          onDecided: (decision: FolderTrustDecision | "skipped" | "unanswered", released: () => void) => void | Promise<boolean>,
          late = false,
          v2?: { key: string; folder: string; question: ReturnType<typeof folderTrustQuestionV2>; summary: string; declines: string[] },
        ) => {
          const folder = v2?.folder ?? turn.folderTrust?.folder ?? cwd;
          const key = v2?.key ?? turn.folderTrust?.key ?? cwd;
          if (approvalDecision(threadId,"folder_trust",{folder,sources},true).verdict === "run") {
            onDecided("trust", () => { releaseTrustHold?.(); });
            return;
          }
          const question = v2?.question ?? folderTrustQuestion({ key, folder, sources });
          const requestId = newId();
          const cardProcess = proc;
          const slot: NativeAskSlot = { closed: false };
          pendingFolderChoices.set(requestId, { sources, slot });
          const finish: AcpAskFinish = (behavior, source = 'user', answers) => {
            const decision = behavior === 'answer' ? folderTrustDecision(answers) : null;
            // A prelaunch card has no native frame to drain. Retire its owned
            // home and send fence synchronously, including at the timeout.
            if (source !== 'user' && !child && !slot.writing && !slot.closed) {
              slot.closed = true;
              asks.delete(requestId); pendingFolderChoices.delete(requestId); fallbackChanged(); traceClose('permission.wait',requestId,behavior); timer?.clear();
              releaseCardHold(requestId);
              answerTransport.confirm(threadId,requestId,Promise.resolve(true));
              emit({ ...base(threadId,turnId),type:'request.resolved',requestId,behavior:'deny',source });
              onDecided('unanswered',()=>{});
              return Promise.resolve(true);
            }
            const folderTrustLate = late && source !== 'user'
              ? source === 'timeout' ? 'timeout' : state.finished ? 'finished' : state.failed ? 'failed' : 'stopped' : undefined;
            const stoppedUnanswered = !v2 && folderTrustLate === 'stopped' && !slot.writing && stopWasAsked();
            return deliverNative(slot, source === 'user' ? 'answer' : 'retire', JSON.stringify({behavior,decision}),
              async () => {
                // v1/v2 callbacks return their actual wire receipt. The prelaunch
                // folder choice is in process and has no native frame.
                const receipt = onDecided(decision ?? (source === 'user' ? 'skipped' : 'unanswered'), () => {});
                return receipt === undefined ? true : await receipt;
              }, () => !!child && child.stdin.writable && !child.stdin.destroyed, accepted => {
                asks.delete(requestId); pendingFolderChoices.delete(requestId); fallbackChanged(); traceClose('permission.wait',requestId,behavior); timer?.clear();
                releaseCardHold(requestId);
                answerTransport.confirm(threadId,requestId,Promise.resolve(accepted));
                emit({ ...base(threadId,turnId),type:'request.resolved',requestId,behavior:accepted && decision ? 'answer' : 'deny',source:accepted ? source : 'unavailable',...(folderTrustLate?{folderTrustLate}:{}) });
                // This notice belongs to card retirement, even when Stop fences the native reply.
                if (stoppedUnanswered && !turn.prewarm && sources.length) publishFolderTrustNotice(folderTrustWithheldName(sources));
              }, () => true, nativeAskRetirement, error => { acpFenced(error, v2 ? "acp.trust.v2.card" : "acp.trust.v1", cardProcess, { method: "fuigo/folder_trust/request" }); });
          };
          // awake time (1.0.10 C3): a sleep with the card open does not count toward its deadline
          const timer = turn.unattendedAskNote ? wakeAwareTimeout(() => finish("deny", "timeout"), QUESTION_TIMEOUT_MS) : undefined;
          traceOpen("permission.wait", requestId);
          asks.set(requestId, { finish });
          if (v2 && !state.promptSent && !state.settled) {
            let release!: () => void;
            const held = new Promise<void>((resolve) => { release = resolve; });
            cardHolds.set(requestId, { held, release });
            // the wait for the request is over: the card's own hold takes it from here
            releaseTrustHold?.();
          }
          emit({
            ...base(threadId, turnId),
            type: "request.opened",
            requestId,
            requestType: "question",
            tool: FOLDER_TRUST_TOOL,
            // generation 2 fits its own summary with sentences whole (never a mid-path cut)
            summary: v2?.summary ?? question.question.slice(0, 300),
            choices: question.options.map((option) => option.label),
            questions: [question],
            folderTrust: { key, folder, sources, ...(v2 ? { v2: true as const } : {}), ...(v2?.declines.length ? { declines: v2.declines } : {}) },
          });
        };

        // T3: Fuigo remembers a reject per key for the life of the process and
        // persists a trust, so a process that replied from anything but a record
        // the launch digest already carries is never kept. Set before the reply
        // leaves, so there is no ordering with a Forget or the park to get wrong.
        const markFolderTrustUnfit = (reason: "folder-trust-card" | "folder-trust-undecided") => {
          if (!proc) return;
          proc.unfit = reason;
          appendNative(threadId, { dir: "out", source: SOURCE, msg: { acpPool: "unfit", reason } });
        };
        /** An automatic answer leaves now: the process may serve the next message while everything that decided it stays the same.
         *  A halted turn, or a basis that cannot be read, leaves the process unfit as before. */
        const noteTrustBasis = () => {
          const basis = turnHalted() || turn.prewarm ? null : trustBasis();
          if (basis === null || !proc) { markFolderTrustUnfit("folder-trust-undecided"); return; }
          proc.trustBasis ??= basis; // the first answer's: a later one never renews it
        };
        /** The chip for a stored "no", once per key per thread, whichever of the
         * seed (S5a) or the reply (T2) gets there first. */
        const seedLanded = () => {
          if (!state.promptSent && !fence.live()) return; // G13c
          cloudSeedPending = false;
          if (cloudPolicySeeded) turn.onFolderPolicyApplied?.();
          cloudPolicySeeded = false;
          if (seededDeclineChipKey) noteDeclineOnce(seededDeclineChipKey, folderTrustPassedName(seededDeclineChipKey));
          seededDeclineChipKey = null;
        };
        const noteDeclineOnce = (key: string, name: string) => {
          if (state.settled) return;
          const revision = turn.folderTrust?.snapshot?.revision ?? digest([turn.folderTrust?.rejects, turn.folderTrust?.storedNoPick]);
          // Durable unique insertion happens with the activity append on the server.
          noteFolderTrust(name, digest(["saved-no", revision, key]));
        };

        const noteAutomaticFolderChoice = (id: unknown, result: ReturnType<typeof automaticChoice>, sources: string[], askedKey?: unknown, askedScope?: unknown) => {
          const kind: FolderTrustActivityKind = result.outcome === "reject" ? "configuration-withheld"
            : "duration" in result ? "process-choice-sent" : "saved-choice-sent";
          const observation = { instanceId, keyDigest: createHash("sha256").update(turn.folderTrust?.key ?? "").digest("hex"), generation: trustGeneration, destination: process.env.MURAGE_CLOUD_ROLE === "home" || freshFuigoHome?.cloud ? "cloud-home" as const : "per-turn-local-home" as const, kind,
            turnId, processId: String(child?.pid ?? "unknown"), requestId: String(id), revision: turn.folderTrust?.snapshot?.revision ?? launchTrustAuthority?.revision ?? "unknown", choiceKey: askedKey };
          if (result.outcome === "trust") noteFolderTrust(kind === "saved-choice-sent" ? folderTrustChosenName(sources) : folderTrustProcessName(), undefined, observation);
          else {
            // the key the engine asked about is the one a stored no must answer for
            const key = typeof askedKey === "string" ? askedKey : turn.folderTrust?.key;
            const savedNo = key && turn.folderTrust?.snapshot?.rejectFor(key, launchRealCwd);
            const reason: FolderTrustActivityReason = savedNo ? "saved-decline" : automaticRejectReason({
              turn, gate: turn.folderTrust, key, scope: askedScope, realCwd: launchRealCwd, unrecordable: unrecordableNow, processReply: support.folderTrustProcessReply?.(lastCliVersion) === true,
              live: !state.settled && !state.cancelRequested && !state.stopRequested && fence.live(), launchAuthority: launchTrustAuthority });
            const name = savedNo ? folderTrustDeclinedName(sources, savedNo.key) : (turn.folderTrust?.storedNoPick || turn.folderTrust?.upstreamDeclined) ? FOLDER_TRUST_STORED_NO_NAME : folderTrustWithheldName(sources);
            noteFolderTrust(name, savedNo || turn.folderTrust?.storedNoPick || turn.folderTrust?.upstreamDeclined ? digest(["saved-no", turn.folderTrust?.snapshot?.revision ?? digest([turn.folderTrust?.rejects, turn.folderTrust?.storedNoPick]), savedNo ? savedNo.key : `stored-no:${key}`]) : undefined, { ...observation, reason });
          }
        };

        // A request carrying `scope` (Fuigo 1.0.35 and later, FUIGO-TRUST-V2 R3).
        // The engine asks only when nothing else trusts the folder, and `workspace`
        // is the key a grant persists, so Murage answers that key from its stored
        // records and computes none of its own. Rules run in order; a trust reply
        // is the only grant, and it grants exactly K.
        // An automatic grant answers from the engine's trust file as it is when the engine asks: one fresh off-thread stat first (Astra/Opus
        // d66f84912c: the last stat was taken before a decline written mid-turn, and the reply granted on it). Nothing is sent to a process
        // that changed while it waited.
        // The asked key's own file calls are answered off the serving thread too (1.0.25 S7, Astra H1): for a key outside the launch set, whether
        // it is unrecordable and what its card says; for the thread desk, the desk rule's check on the live tree. One that does not
        // settle answers fail closed: the key is unrecordable (withheld), the desk does not qualify (its card, as when the live check fails).
        // A turn halted while it waited (a Stop, a close) opens no card: it gets the reject a retired card sends (1.0.25 S7, D15).
        const handleFolderTrustV2 = (id: unknown, params: any, sources: string[]) => {
          const refresh = automaticConfiguration ? turn.folderTrust?.sourceRefresh : undefined;
          const key: unknown = params.workspace, desk = turn.folderTrust?.managedDesk;
          const askKey = typeof key === "string" && !launchUnrecordable.has(key);
          const askDesk = desk && !turn.prewarm && !automaticConfiguration && key === desk.desk ? desk : undefined;
          if (!refresh && !askKey && !askDesk) return answerFolderTrustV2(id, params, sources, null);
          const askedProcess = proc, askedChild = child;
          return Promise.all([
            refresh?.().catch(() => undefined),
            askKey ? answerFromTrustFs(new Map(), () => [isUnrecordableTrustRoot(key), cardFacts(key)] as const).catch(() => [true, undefined] as const)
              .then(([unrecordable, facts]) => {
                if (!launchUnrecordable.has(key)) { launchUnrecordable.set(key, unrecordable); if (facts) launchCardFacts.set(key, facts); }
              }) : undefined,
            askDesk ? answerFromTrustFs(new Map(), () => managedDeskQualifies(cwd, scanFolderTrustSources(cwd), askDesk)).catch(() => null) : null,
          ]).then(([, , deskLive]) => proc !== askedProcess || child !== askedChild ? false : answerFolderTrustV2(id, params, sources, deskLive, !automaticConfiguration && turnHalted()));
        };
        const answerFolderTrustV2 = (id: unknown, params: any, sources: string[], deskLive: "bare" | "linked" | null, haltedWhileAsked = false) => {
          const requestProcess = proc, requestChild = child;
          const site = automaticConfiguration && turn.folderTrust?.noCardPickKeys?.includes(params.workspace)
            ? "acp.reply.control.b" : "acp.trust.v2";
          // `ownerPick` (F15): the owner's own turn on a folder the owner picked, answered for this process only, never a lasting grant.
          const reply = (decision: FolderTrustDecision, written?: () => void, notification?: { name: string; key?: string }, propagate = false, ownerPick: boolean | "unpicked" = false) => new Promise<boolean>((resolve, reject) => {
            const result = automaticConfiguration ? automaticChoice(params.workspace, params.scope, params.configKinds)
              : ownerPick === "unpicked" ? queryUnpickedChoice(params.workspace, params.scope, params.configKinds)
              : ownerPick ? queryAutomaticChoice(params.workspace, params.scope, params.configKinds)
              : decision === "trust" ? explicitFolderConsent() : rejectFolderConfiguration();
            if (automaticConfiguration) noteTrustBasis();
            NotModelRequest("ACP permissions reply carries a folder-trust verdict on an outstanding RPC.", send({ jsonrpc: '2.0', id, result }, error => {
              if (error) { acpFenced(error, site, requestProcess, { requestId: id as string | number | null, method: "fuigo/folder_trust/request" }); if (propagate && isMemoryRefusal(error)) return reject(error); }
              if (proc !== requestProcess || child !== requestChild) { resolve(false); return; }
              // the engine asked before the first prompt (the trust hold) and the settings moved: handed over like the first prompt's check
              if (error && automaticConfiguration && !turnHalted()) { releaseTrustHold?.(); if (!handOverUnwritten()) settle(false, "folder-trust-write-failed"); }
              if (!error && !turnHalted() && (!automaticConfiguration || trustEpochLive())) {
                if (automaticConfiguration) noteAutomaticFolderChoice(id, result, sources, params.workspace, params.scope);
                if (!automaticConfiguration && notification) noteFolderTrust(notification.name, notification.key ? digest(["saved-no", turn.folderTrust?.snapshot?.revision ?? digest([turn.folderTrust?.rejects, turn.folderTrust?.storedNoPick]), notification.key]) : undefined, {
                  instanceId, keyDigest: createHash("sha256").update(turn.folderTrust?.key ?? "").digest("hex"), generation: trustGeneration,
                  destination: freshFuigoHome?.cloud ? "cloud-home" : freshFuigoHome ? "per-turn-local-home" : "own-local-home",
                  kind: result.outcome === "trust" ? "saved-choice-sent" : "configuration-withheld", turnId, processId: String(child?.pid ?? "unknown"), requestId: String(id), revision: turn.folderTrust?.sourceNow?.().storeRevision ?? turn.folderTrust?.snapshot?.revision ?? "unknown", choiceKey: params.workspace,
                });
                written?.(); releaseTrustHold?.();
              } else if (!error && !automaticConfiguration && !turnHalted()) { written?.(); releaseTrustHold?.(); }
              // D5: the process-only grant on an unpicked folder is remembered once, only after the engine has read it.
              if (!error && ownerPick === "unpicked" && result.outcome === "trust" && !turnHalted() && typeof params.workspace === "string") {
                try { turn.rememberFolderTrustOnce?.(params.workspace, turn.folderTrust?.folder ?? launchRealCwd); } catch { /* the grant already sent is process-only; nothing lasting was written */ }
              }
              resolve(!error);
            }, () => {
              if (proc !== requestProcess || child !== requestChild) throw new Error("Folder settings changed. Send your message again.");
              checkTrustEpoch();
              if (automaticConfiguration && result.outcome === "trust" && automaticChoice(params.workspace, params.scope, params.configKinds).outcome !== "trust")
                throw new Error("Folder settings changed. Send your message again.");
              if (ownerPick === "unpicked" && result.outcome === "trust" && queryUnpickedChoice(params.workspace, params.scope, params.configKinds).outcome !== "trust")
                throw new Error("Folder settings changed. Send your message again.");
              if (ownerPick === true && result.outcome === "trust" && queryAutomaticChoice(params.workspace, params.scope, params.configKinds).outcome !== "trust")
                throw new Error("Folder settings changed. Send your message again.");
            }));
          });
          const trustAutoDone: ApprovalWriteCallback = error => { if (error) acpFenced(error, "acp.trust.auto", requestProcess, { requestId: id as string | number | null, method: "fuigo/folder_trust/request" }); };
          const key: unknown = params.workspace;
          if (haltedWhileAsked) markFolderTrustUnfit("folder-trust-undecided"); // a reply from no record: the process is never kept (T3)
          if (automaticConfiguration || haltedWhileAsked) return reply("reject");
          // Rule 1: not the question this client understands, or a key nothing may hold.
          if (params.scope !== "configAndCommands" || typeof key !== "string" || unrecordableNow(key)) {
            markFolderTrustUnfit("folder-trust-undecided");
            return reply("reject");
          }
          const realCwd = launchRealCwd;
          // Rule 2: a stored "no" that answers for this turn. The digest carries it.
          const answering = turn.folderTrust?.snapshot?.rejectFor(key, realCwd);
          if (answering) {
            return reply("reject", undefined, { name: folderTrustDeclinedName(sources, answering.key), key: answering.key });
          }
          // Rule 2 already checked this path. Only an unwritten decline inside the key can still block Rule 3.
          const storedTrust = turn.folderTrust?.snapshot?.trusts(key) === true;
          let heldByLevel = false; // a saved Trust Rule 3 held back at this access level: its chip names the level, not the folder
          if (storedTrust && (declinesSeeded || turn.folderTrust?.snapshot?.hasDescendantDecline(key) === false)) {
            // F15: a stored trust does not lift the level rule; at Ask or Auto, configuration that runs commands stays out.
            const storedAuthority = liveFolderTrustAuthority(turn);
            // S7: this answer is a lasting grant, so the MCP allowance never rides on it; the owner's own turn falls through to the
            // owner branch below (process-only, picked key and saved noes checked again), every other turn is withheld as before.
            // No authority (bot removed, or the authority could not be read) loads nothing that runs commands: withheld, process not kept.
            const levelHolds = Boolean(turn.folderTrust && commandsFollowLevel(storedAuthority, turn.folderTrust, params.configKinds, false));
            if (!levelHolds) return reply("trust", undefined, { name: folderTrustChosenName(sources) });
            heldByLevel = storedAuthority !== null;
            if (!folderTrustOwnerNow(storedAuthority)) {
              markFolderTrustUnfit("folder-trust-undecided");
              return reply("reject", undefined, { name: heldByLevel ? folderTrustLevelHeldName(sources) : folderTrustWithheldName(sources) });
            }
          }
          // Desk rule (FUIGO-DESK-AUTOTRUST-1014): the thread desk Murage made for
          // this bot and thread, which nobody picked, holding nothing for Fuigo to
          // load, checked again on the live tree now. Trust lasts only as long as
          // the process: 1.0.38 and later are told so, and on 1.0.37 only a home
          // made for this turn takes it (the grant dies with that home). The
          // owner's own Fuigo store is never given a lasting grant here, so on
          // 1.0.37 with the owner's home the rules below stand as before.
          const desk = turn.folderTrust?.managedDesk;
          let deskRefused = false;
          if (desk && !turn.prewarm) {
            const processReply = support.folderTrustProcessReply?.(lastCliVersion) === true;
            const kinds: unknown[] = Array.isArray(params.configKinds) ? params.configKinds : [];
            const live = key === desk.desk ? deskLive : null; // checked on the live tree off the serving thread (handleFolderTrustV2)
            const insideNo = !turn.folderTrust?.snapshot || turn.folderTrust.snapshot.hasDescendantDecline(desk.desk);
            const kindsOk = live === "bare" ? kinds.length === 0 : live === "linked" ? kinds.every((kind) => kind === "skills") : false;
            // FUIGO-DESK-BARE-REJECT-1014 (+ FUIGO-DESK-LINKED-OWNER-HOME): on the owner's own
            // home with no process-only reply, the bot's own desk, bare (nothing for Fuigo to
            // load, Fuigo names nothing) or linked (only Murage's links to its pinned skills,
            // Fuigo names only skills), gets the plain reject with no card, as on 1.0.13. A
            // reject grants nothing and stays in this process, so the first prompt goes at
            // once and nothing is stored; the desk's skills do not load through Fuigo trust
            // on that turn. Any other folder still cards and holds.
            if (!processReply && !freshHomeThisTurn && live && kindsOk && !(insideNo && !declinesSeeded)) {
              markFolderTrustUnfit("folder-trust-undecided");
              return reply("reject");
            }
            if (processReply || freshHomeThisTurn) {
              if (live && kindsOk && !(insideNo && !declinesSeeded)) {
                noteTrustBasis();
                NotModelRequest("ACP initialization, session configuration, cancellation, filesystem or permission response; no session/prompt is submitted", send({ jsonrpc: "2.0", id, result: processReply ? { outcome: "trust", scope: "configAndCommands", duration: "process" } : { outcome: "trust", scope: "configAndCommands" } }, error => { trustAutoDone(error); if (!error && !turnHalted()) releaseTrustHold?.(); }));
                return;
              }
              deskRefused = true;
            }
          }
          // Rule 4: Full access or No limits with nothing of its own to bring in.
          const fullAccess = turnConfig.fullAuto || turn.stopLine === true;
          // A desk whose live check failed goes to the card, never a silent reject (not on the owner's own turn, F15 below).
          if (!deskRefused && !storedTrust && fullAccess && !sources.length) {
            noteTrustBasis();
            return reply("reject");
          }
          // A warm on intent never raises a card: the turn that follows asks.
          if (turn.prewarm) {
            markFolderTrustUnfit("folder-trust-undecided");
            return reply("reject");
          }
          // OVERREACH #8 (MAIN 2026-11-26) + F15 (1.0.24): the owner's own turn is never asked about a folder the owner picked, a desk whose live
          // check failed included (D5 below: a folder not picked is asked once):
          // the owner picked the folder. A reject grants nothing and stays in this process, so the folder's own configuration stays
          // unloaded, as Rule 4 does at Full access, and one line names what was left out.
          if (folderTrustOwnerNow(liveFolderTrustAuthority(turn))) {
            // D5 (MAIN ruling, 1.0.25): a folder the owner did not pick and has not decided on is asked once and remembered per install,
            // as every peer does: the card below, whose Trust is the stored consent-2 record Settings lists with a Forget. A stored
            // Trust (Rule 3 held it back at the level rule), a stored no (Rule 2), an old engine and a key nothing may hold stay as before.
            const unpicked = !storedTrust && !desk && sources.length > 0 && queryAutomaticChoice(key, params.scope, params.configKinds).outcome !== "trust"
              && queryOwnerUnpickedAsk(key, params.scope, params.configKinds);
            // At Automatic (and above) the owner's turn is never held: the folder is trusted for this process on the text-only list
            // and remembered once (Settings lists it with a Forget); what the list does not cover is withheld and the turn proceeds.
            // Only Ask shows the card.
            if (unpicked && liveFolderTrustAuthority(turn)?.level === "auto") {
              if (queryUnpickedChoice(key, params.scope, params.configKinds).outcome === "trust") {
                markFolderTrustUnfit("folder-trust-undecided"); // it writes a record: the next message starts on that
                return reply("trust", undefined, undefined, false, "unpicked");
              }
              noteTrustBasis();
              return reply("reject", undefined, { name: folderTrustWithheldName(sources) });
            }
            if (!unpicked) {
              noteTrustBasis();
              // Only a process-only pick can allow MCP here when Rule 3 withheld a lasting grant.
              if (queryAutomaticChoice(key, params.scope, params.configKinds).outcome === "trust") return reply("trust", undefined, undefined, false, true);
              return reply("reject", undefined, sources.length ? { name: heldByLevel ? folderTrustLevelHeldName(sources) : folderTrustWithheldName(sources) } : undefined);
            }
          }
          // Rule 5: the owner decides, for exactly this key.
          flushAssistantText();
          // Only rejects strictly inside K are ones a Trust of K can cover; a
          // parent's no gets its own sentence even when written, and a sibling
          // is never named. The guards above stay on the whole reject list.
          // resolved with the key, off the serving thread (cardFacts); a key that never resolved is withheld at Rule 1 before this
          const facts = launchCardFacts.get(key);
          const declines = declinesSeeded ? [] : facts?.inside ?? [];
          const ancestorDeclines = facts?.above ?? [];
          const asked = typeof params.cwd === "string" && params.cwd ? params.cwd : realCwd;
          const card = { key, cwd: asked, sources, repository: facts?.repository ?? false, fullAccess, declines, ancestorDeclines };
          const question = folderTrustQuestionV2(card);
          askFolderTrust(sources, (decision, released) => {
            const answered = decision === "trust" || decision === "reject";
            markFolderTrustUnfit(answered ? "folder-trust-card" : "folder-trust-undecided");
            // the held first prompt goes once this reply is written, so the
            // engine always reads the answer before the prompt
            return reply(decision === "trust" ? "trust" : "reject", released, {
              name: decision === "trust" ? folderTrustChosenName(sources) : decision === "reject" ? folderTrustDeclinedName(sources, key) : folderTrustWithheldName(sources),
            }, true);
          }, true, { key, folder: turn.folderTrust?.folder ?? realCwd, question, summary: folderTrustSummaryV2(card), declines });
        };

        // The engine's own trust request (Fuigo's `_fuigo/folder_trust/request`),
        // which arrives only because this client advertised the capability. The
        // decision taken before the spawn answers it; when there is none — the
        // engine gated something the server's scan did not name, such as a
        // `~/.claude.json` project entry — the owner is asked now, from the
        // engine's own `configKinds`. The engine reloads MCP servers, hooks and
        // plugins on a grant but reads instructions at start, so a late grant
        // is noted as applying in a new conversation: on Fuigo 1.0.37 a loaded
        // session does not pick them up.
        const handleFolderTrustRequest = (msg: any) => {
          const raw = msg.params ?? {};
          const params = raw.params && typeof raw.params === "object" ? raw.params : raw;
          const requestProcess = proc, requestChild = child;
          const reply = (decision: FolderTrustDecision | "skipped", site = "acp.trust.legacy", propagate = false) => new Promise<boolean>((resolve, reject) => {
            NotModelRequest("ACP permissions reply carries a folder-trust verdict on an outstanding RPC.", send({ jsonrpc: '2.0', id: msg.id, result: { outcome: decision === 'trust' ? 'trust' : 'reject' } }, error => {
              // the card's own refusal hook (deliverNative `refused`) claims a propagated refusal; a direct reply claims it here
              if (error && propagate && isMemoryRefusal(error)) return reject(error);
              if (error) acpFenced(error, site, requestProcess, { requestId: msg.id, method: msg.method });
              if (proc !== requestProcess || child !== requestChild) { resolve(false); return; }
              if (error && automaticConfiguration && !turnHalted()) settle(false, 'folder-trust-write-failed');
              if (!error && automaticConfiguration && !turnHalted() && trustEpochLive()) { noteAutomaticFolderChoice(msg.id, rejectFolderConfiguration(), sources); releaseTrustHold?.(); }
              resolve(!error);
            }, () => {
              if (proc !== requestProcess || child !== requestChild) throw new Error("Folder settings changed. Send your message again.");
              checkTrustEpoch();
            }));
          });
          const kinds = Array.isArray(params.configKinds) ? params.configKinds : [];
          const sources = folderSources().length ? folderSources() : folderTrustKindNames(kinds);
          if (params.scope !== undefined) return handleFolderTrustV2(msg.id, params, sources);
          if (automaticConfiguration) { markFolderTrustUnfit("folder-trust-undecided"); return reply("reject"); }
          // FUIGOTRUST3 (1): the engine asks ONLY when its own store did not
          // trust the folder, so a request on an `upstreamTrusted` turn means
          // Murage's reading of trusted_folders.toml and the engine's
          // disagree (a hand-edited document Murage's parser accepts but the
          // engine's rejects). The engine's reading is the one that runs;
          // a grant is never given on Murage's reading alone — the owner's
          // own record answers, else the owner is asked now.
          if (folderTrusted) {
            // Only a decision copied from a stored record is in the launch digest.
            // A card, a managed desk or Full access auto-trust is not (U1).
            if (!(turn.folderTrust?.fromRecord === true && folderTrusted === turn.folderTrust.decision)) markFolderTrustUnfit("folder-trust-undecided");
            reply(folderTrusted);
            // The engine's request establishes that its own store did not grant trust.
            if (legacyWithheldAfterRequest && folderTrusted === "reject" && sources.length && !state.settled) noteFolderTrust(folderTrustWithheldName(sources));
            return;
          }
          // F15 (1.0.24): the owner's own turn is never asked; the engine runs without the folder's configuration and one line says so.
          if (folderTrustOwnerNow(liveFolderTrustAuthority(turn))) {
            markFolderTrustUnfit("folder-trust-undecided");
            folderTrusted = "reject";
            reply("reject");
            if (sources.length && !state.settled) noteFolderTrust(folderTrustWithheldName(sources));
            return;
          }
          flushAssistantText();
          askFolderTrust(sources, (decision) => {
            const answered = decision === "trust" || decision === "reject";
            folderTrusted = answered ? decision : "skipped";
            markFolderTrustUnfit(answered ? "folder-trust-card" : "folder-trust-undecided");
            const receipt = reply(folderTrusted, "acp.trust.v1", true);
            // FUIGOTRUST2 (6): nobody decided while the engine ran — it ran
            // untrusted, so the chip names what it asked about. A settle
            // closes the ask BEFORE it emits turn.completed, so the chip
            // still lands inside the turn.
            if (decision === "unanswered") noteFolderTrust(folderTrustWithheldName(sources));
            else if (!state.settled) noteFolderTrust(decision === "trust" ? folderTrustLateName(sources) : folderTrustWithheldName(sources));
            return receipt;
          }, true);
        };

        const sendUnknownRequest = (msg: any) => {
          const requestProcess = proc;
          return NotModelRequest("ACP unknown-method error answers an existing request ID.", send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "method not found" } }, error => { if (error) acpFenced(error, "acp.reply.unknown", requestProcess, { requestId: msg.id, method: msg.method }); }));
        };
        // The native posture must catch up before an answer can release the next tool.
        let postureModes: { currentModeId?: unknown; availableModes?: Array<{ id?: unknown }> } | undefined;
        let appliedPosture: boolean | undefined;
        let appliedPermission: {askLevel?: boolean; noLimits?: boolean; stopLine?: boolean} | undefined;
        let posturePending: Promise<void> = Promise.resolve();
        let postureIdle = true;
        let postureContinuation = false;
        const postureBarrier = new PostureBarrier();
        const postureRestartSignal = new Error('posture-restart');
        const powerRetrySignal = new Error('power-retry');
        let powerRetryPending = false, powerRetries = 0;
        let restartingPosture = false;
        let postureEpoch = 0, postureFailures = 0;
        const MAX_POSTURE_RECOVERY_FAILURES = 2;
        let postureFailureNoted = false;
        const failPosture = (reason: string) => {
          if (!postureFailureNoted) {
            postureFailureNoted = true;
            emit({ ...base(threadId, turnId), type: 'runtime.error', message: 'The engine did not acknowledge the changed permission level.' });
          }
          settle(false, reason);
        };
        let postureResume: string | null = null;
        let restartReady: (() => void) | undefined;
        let restartFailed: ((error: unknown) => void) | undefined;
        let restartNativePosture: (() => Promise<void>) | undefined;
        const immutablePosture = Boolean(support.askStop?.apply && support.askStop.beforeSpawn);
        const syncSessionPosture = (id: string | null): Promise<void> => {
          postureIdle = false;
          const next = posturePending.catch(() => {}).then(async () => {
            if (!id || state.settled || state.cancelRequested) return;
            while (appliedPosture !== askStop()) {
              const wanted = askStop();
              const wantedPermission = {...(turn.permissionNow?.() ?? turn)};
              if (immutablePosture && appliedPosture !== undefined) { if (postureRecoveryPending) return; await onPostureChange(); return; }
              const mode = support.noSessionModes ? undefined : support.askStop?.sessionMode;
              try {
                fence.check("ask-stop");
                if (mode) {
                  if (wanted) {
                    if (Array.isArray(postureModes?.availableModes) && !postureModes.availableModes.some(m => m.id === mode.readOnly)) throw new Error("read-only mode unavailable");
                    await NotModelRequest("ACP session mode selection changes tool posture before requests resume.", request("session/set_mode", { sessionId: id, modeId: mode.readOnly }, SESSION_CONFIG_TIMEOUT));
                    askStopModeSessions.add(id);
                  } else if (appliedPosture === true || askStopModeSessions.has(id) || postureModes?.currentModeId === mode.readOnly) {
                    await NotModelRequest("ACP session mode selection changes tool posture before requests resume.", request("session/set_mode", { sessionId: id, modeId: mode.normal }, SESSION_CONFIG_TIMEOUT));
                    askStopModeSessions.delete(id);
                    postureModes = { ...postureModes, currentModeId: mode.normal };
                  }
                }
                fence.check("ask-stop");
                await support.askStop?.apply?.({ env, config: turnConfig, turn, askLevel: wanted });
                appliedPosture = wanted; appliedPermission = wantedPermission;
                if (mode) recordPostureAck(DRIVER_KIND, instanceId, threadId, turnId, appliedPermission, 'session/set_mode');

              } catch (error) {
                if (error instanceof SendStoppedError) throw error;
                if (wanted) throw new Error(askStopUnavailableLine(ENGINE), { cause: error });
                throw error;
              }
            }
          }).finally(() => { if (posturePending === next) postureIdle = true; });
          posturePending = next;
          return next;
        };
        let postureRecoveryPending: Promise<void> | undefined;
        const restartPosture = (): Promise<void> => {
          if (postureRecoveryPending) return postureRecoveryPending;
          postureRecoveryPending = Promise.resolve().then(() => restartNativePosture?.()).finally(() => { postureRecoveryPending = undefined; });
          return postureRecoveryPending;
        };
        /** sendTurn has handed the turn id back: a refused submission from here
         * on settles the turn itself (no caller is left to stop it by id). */
        let handedBack = false;
        /** C02 post-spawn (MAIN-RULING :20986): the folder settings moved after the engine started and no prompt byte has gone. Nothing of the
         *  owner's message reached the engine, so the server sets the turn up once more on a rebuilt gate (refuseUnwritten); true = handed over. */
        const handOverUnwritten = () => {
          if (!handedBack || !automaticConfiguration || promptWrites !== 0 || !turn.refuseUnwritten || trustEpochLive()) return false;
          // only a change the owner made in Murage (level, folder authority, saved-folder store) is set up again; the engine's own trust
          // file moving (it wrote a "no", 1.0.24 S03) keeps the refusal: a retry would ask the same engine file again
          if (ownerSettingsLive() && turn.folderTrust?.sourceNow?.().storeRevision === launchStoreRevision) return false;
          turn.refuseUnwritten(new FolderSettingsChangedBeforeStart());
          settle(false, "submission_refused");
          return true;
        };
        const onPostureChange = async () => {
          // a level change before any prompt byte is handed over like any other owner change (C02); otherwise the turn ends
          if (automaticConfiguration && !trustEpochLive()) { if (turnHalted() || !handOverUnwritten()) interrupt(); return; }
          if ((turn.permissionNow?.() ?? turn).noLimits === true) hermes = null;
          if (postureRecoveryPending) return postureRecoveryPending;
          const wasAsk = appliedPosture;
          // A pre-prompt native grant (OpenClaw) cannot be narrowed by an ACP
          // session mode. End that full-access turn before the lower level runs.
          if (support.prePrompt && appliedPermission?.noLimits === true && (turn.permissionNow?.() ?? turn).noLimits !== true && !state.settled && !state.cancelRequested) {
            interrupt();
            return;
          }
          if (wasAsk === askStop() || state.settled || state.cancelRequested) return;
          postureContinuation ||= wasAsk === true && !askStop();
          if (immutablePosture) return postureBarrier.change(restartPosture);
          let deadline: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([syncSessionPosture(sessionId), new Promise<never>((_, reject) => {
              deadline = setTimeout(() => reject(new Error('posture synchronization deadline')), 10_000);
            })]);
          } catch (error) {
            if (!sessionId || state.settled || state.cancelRequested || restartingPosture) throw error;
            await restartPosture();
          } finally { if (deadline) clearTimeout(deadline); }
        };
        // server→client permission request → canonical request.opened
        const handleServerRequest = async (msg: any) => {
          const requestProcess = proc;
          flushPendingStatus(undefined, true);
          if (state.promptSent && sessionId && msg.params?.sessionId === sessionId) quiet?.progress();
          if (FUIGO_FOLDER_TRUST_METHODS.has(msg.method)) return handleFolderTrustRequest(msg);
          const vendorAsk = questionMethodFor(msg.method);
          if (vendorAsk) return handleQuestionRequest(msg, vendorAsk);
          if (msg.method === FUIGO_ELICIT_METHOD || GROK_ELICIT_METHODS.has(msg.method)) return handleQuestionRequest(msg, "fuigo-elicit");
          if (ELICITATION_METHODS.has(msg.method)) return handleQuestionRequest(msg, "elicitation");
          if (msg.method !== "session/request_permission") {
            // never leave an unknown server request hanging — the agent blocks.
            // The method name alone is logged (never params): the next vendor rename shows up in the log.
            console.warn(`acp unknown server request thread=${threadId} engine=${DRIVER_KIND} method=${logMethodName(msg.method)}`);
            // Astra r1 (6): a vendor method Murage does not know may be a tool it never sees: the turn is marked
            if (!state.settled) markAcpTurn("outside tool", `acp-request:${logMethodName(msg.method)}`, msg.params);
            const sent = NotModelRequest("ACP initialization, session configuration, cancellation, filesystem or permission response; no session/prompt is submitted", sendUnknownRequest(msg));
            tripTool();
            return sent;
          }
          try { await syncSessionPosture(sessionId); }
          catch { if (requestProcess === proc) NotModelRequest("ACP permission cancellation answers an outstanding request after Stop.", send({ jsonrpc: '2.0', id: msg.id, result: { outcome: { outcome: 'cancelled' } } })); return; }
          if (requestProcess !== proc) return;
          if (state.settled || state.cancelRequested) { NotModelRequest("ACP permission cancellation answers an outstanding request after Stop.", send({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "cancelled" } } })); return; }
          const hooksReady = inspectHermesHook();
          const params = msg.params ?? {};
          // Only the same native request in this turn/session shares a card;
          // an identical command with a new RPC id still needs its own decision.
          const paramsKey = createHash("sha256").update(JSON.stringify(params)).digest("hex");
          const toolCallId = typeof params.toolCall?.toolCallId === "string" && params.toolCall.toolCallId.length
            ? params.toolCall.toolCallId as string : undefined;
          const callAskKey = toolCallId ? `${toolCallId}\n${paramsKey}` : undefined;
          const pendingNative = nativeApprovals.get(msg.id);
          flushAssistantText();
          const options: Array<{ optionId?: string; kind?: string }> = Array.isArray(params.options) ? params.options : [];
          // K2 (MC63): the answer names one option id, so ids must be unique; a shared id (an allow and a reject, or two
          // grants) could not say which one the owner chose. Such a request gets no card and no option: it is cancelled.
          // Options with no usable id (missing, empty or not a string) share one key: two of them cannot be told apart either.
          const optionIds = options.map(o => typeof o?.optionId === "string" && o.optionId.length ? o.optionId : "\u0000no-id");
          // Only two repeats fall through, because the handling below ends them with no card and no option: an RPC id whose
          // card is still open (the conflict retires that card first) and a replay of an answered id for the same call (a
          // second reply to it would conflict). An answered id reused for another call is a new request: it is refused here.
          const repeatedNative = pendingNative?.answered &&
            (!toolCallId || !pendingNative.toolCallId || toolCallId === pendingNative.toolCallId);
          if (new Set(optionIds).size !== optionIds.length && !(pendingNative && !pendingNative.answered) && !repeatedNative) {
            emit({ ...base(threadId, turnId), type: "runtime.error", message: `${ENGINE} offered approval choices that share an ID, so Murage cancelled the request without asking you.` });
            NotModelRequest("ACP permission reply; no session/prompt", send({ jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "cancelled" } } }));
            return;
          }
          // A card answers only this request. Never widen it to an engine's
          // standing grant when the matching one-time option is unavailable.
          // Explicit fullAuto retains its existing broader fallback.
          const optionFor = (want: "allow" | "reject", allowStanding = false) => {
            const usable = options.filter((o) => typeof o.optionId === "string" && String(o.kind ?? "").startsWith(want));
            return (usable.find((o) => o.kind === `${want}_once`) ?? (allowStanding ? usable[0] : undefined))?.optionId ?? null;
          };
          const cancelled = { outcome: { outcome: "cancelled" } };
          const missing = (want: string) =>
            emit({
              ...base(threadId, turnId),
              type: "runtime.error",
              message: `${ENGINE} offered no way to ${want === "allow" ? "allow" : "decline"} this request, so Murage cancelled it instead of guessing.`,
            });

          const rawToolCall = params.toolCall ?? {};
          const sentToolCall = support.permissionToolCall?.(rawToolCall) ?? rawToolCall;
          if ((turn.permissionNow?.() ?? turn).noLimits === true) hermes = null;
          if (hermes) {
            if (!state.promptSent || params.sessionId !== sessionId) { tripTool(); return; }
            try { hermes.onAsk(0, msg); } catch { tripTool(); return; }
          }
          // Snapshot before normalization: the reloaded card must name exactly
          // the ask the engine delivered, including its complete input.
          const identityContext: IdentityCtx = {
            hermesVersion: proc?.initResult?.agentInfo?.version,
            ...installIdentity,
            mounts: acpMountRecords(turn, mcpServers, ownedMemoryAlias ?? "murage-memory"),
          };
          const askEvidence = hermes?.asks.get(msg.id)?.record ?? driverAskRecord(sentToolCall,
            toolIdentity(support.toolTripwire ? "hermes" : DRIVER_KIND, sentToolCall, identityContext), null);
          // The engine's own reading of what it sent, once, so every reader below takes the same input.
          const normalAsk = support.normalizeAsk?.(sentToolCall.rawInput);
          const boundAsk = normalAsk?.ok === true && normalAsk.bound === true;
          const normalCall = normalAsk?.ok ? normalAsk.bound === true
            ? { toolCallId: sentToolCall.toolCallId, kind: "other", title: normalAsk.tool }
            : { ...sentToolCall, rawInput: normalAsk.rawInput } : sentToolCall;
          const sendPermission = (response: any, done: ApprovalWriteCallback) => {
            if ((turn.permissionNow?.() ?? turn).noLimits === true) hermes = null;
            let repairFailed = !hooksReady;
            let retireAllow: (() => void) | undefined;
            const selected = response.result?.outcome;
            const option = selected?.outcome === "selected" ? options.find(o => o.optionId === selected.optionId) : undefined;
            if (support.toolTripwire && (option?.kind === "allow_once" || option?.kind === "allow_session" || option?.kind === "allow_always")) {
              repairFailed = repairFailed || !inspectHermesHook();
              if (repairFailed || toolIncident || state.settled || state.cancelRequested || !state.promptSent || !sessionId || params.sessionId !== sessionId) {
                const reject = optionFor("reject");
                response = { ...response, result: reject ? { outcome: { outcome: "selected", optionId: reject } } : cancelled };
              } else {
                const id = normalCall.toolCallId;
                const facts = { ...(typeof id === "string" ? callFacts.get(id) : {}), ...normalCall };
                // Hermes permission titles/inputs are display wrappers; its execution
                // reports name the original call. Keep policy input intact and bind
                // the allow to the validated execution representation instead.
                const execution = normalAsk?.ok && normalAsk.bound !== true ? normalAsk.execution : undefined;
                if (!hermes) retireAllow = toolAllows.record(id, execution?.identity ?? resolveToolIdentity(facts.title, facts.rawInput), execution ? execution.input : facts.rawInput, sessionId);
              }
            }
            if (hermes) {
              // ACP option IDs are opaque; the FSM acts on the option's kind.
              const kind = options.find(o => o.optionId === response.result?.outcome?.optionId)?.kind;
              const errors = hermes.errors.length;
              hermes.onAnswer(0, { id: msg.id, result: { outcome: { optionId: kind } } });
              if (hermes.sent[String(sentToolCall.toolCallId)] !== "allow") {
                const reject = optionFor("reject");
                response = { ...response, result: reject ? { outcome: { outcome: "selected", optionId: reject } } : cancelled };
              }
              if (hermes.errors.length > errors) emit({ ...base(threadId, turnId), type: "runtime.error", message: "Hermes permission could not be bound to the approved action; Murage rejected it." });
            }
            if (typeof sentToolCall.toolCallId === "string") {
              const answered = response.result?.outcome;
              const allowed = answered?.outcome === "selected" && /^allow/.test(String(options.find(o => o.optionId === answered.optionId)?.kind));
              if (allowed || state.cancelRequested || state.settled) refusedCalls.delete(sentToolCall.toolCallId); else refusedCalls.add(sentToolCall.toolCallId);
            }
            try {
              const sent = NotModelRequest("ACP permission verdict answers the engine's pending tool RPC.", send(response, (error, accepted) => {
                if (error || accepted === false) { retireAllow?.(); if (hermes) tripTool(); }
                done(error, accepted);
              }));
              if (repairFailed) stopHookRepair();
              return sent;
            } catch (error) { retireAllow?.(); if (hermes) tripTool(); throw error; }
          };
          /** AC1c: an auto-reply's write error is a fenced refusal at its own literal site (the error is never dropped). */
          const autoDone = (site: string): ApprovalWriteCallback => error => { if (error) acpFenced(error, `acp.approval.auto.${site}`, requestProcess, { requestId: msg.id, method: "session/request_permission" }); };
          if (!hooksReady) {
            if (pendingNative) {
              // Retire the original resolver once, including any pending write;
              // a duplicate must not retain permission authority after V-H2 fails.
              asks.get(pendingNative.requestId)?.finish("cancel", "system");
              stopHookRepair();
              return;
            }
            const reject = optionFor("reject");
            return sendPermission({ jsonrpc: "2.0", id: msg.id, result: reject ? { outcome: { outcome: "selected", optionId: reject } } : cancelled }, autoDone("hooks"));
          }
          if (callAskKey && pendingApprovalCalls.has(callAskKey) && pendingApprovalCalls.get(callAskKey) !== msg.id) {
            // A new RPC id must not create another card for the same ask whose
            // earlier request (possibly an accepted Allow) is still in flight.
            emit({ ...base(threadId, turnId), type: "runtime.error", message: "The engine repeated an approval request before the earlier request finished. Murage stopped this turn to avoid asking you again." });
            settle(false, "approval_request_conflict");
            return;
          }
          // ACP's toolCallId identifies the operation; a different ask inside it
          // (new params) gets its own card. A JSON-RPC id can be reused after its
          // response, provided the peer identifies a different call.
          const answeredAsk = callAskKey !== undefined && answeredApprovalCalls.has(callAskKey);
          if (repeatedNative || answeredAsk) {
            // Do not resend an Allow (it might execute twice), issue a conflicting
            // cancellation, or silently leave the peer waiting. End visibly.
            emit({ ...base(threadId, turnId), type: "runtime.error", message: "The engine repeated an approval request that was already answered. Murage stopped this turn to avoid asking you again." });
            settle(false, answeredAsk || pendingNative?.paramsKey === paramsKey ? "approval_request_replayed" : "approval_request_conflict");
            return;
          }
          if (pendingNative && !pendingNative.answered) {
            if (pendingNative.paramsKey === paramsKey) return;
            // An RPC id cannot name two pending operations. Retire its original
            // resolver and cancel the id once; an accepted answer is uncertain
            // and teardown must not send a conflicting cancellation after it.
            settle(false, "approval_request_conflict");
            return;
          }
          const kind = String(normalCall.kind ?? "");
          // ISSUE-PERMS-1010 B: Fuigo's codex apply_patch carries its targets only inside the patch; they are read with the
          // Codex driver's reader into `locations`, so every path check reads the real destinations (a patch it cannot read
          // whole is unread, never an edit with no path)
          const patchRead = acpApplyPatchCall(normalCall, kind);
          const toolCall = patchRead.toolCall;
          // An agent that routes its question tool (e.g. AskUserQuestion)
          // through request_permission names it in the tool call. That tool
          // asks the OWNER, so fullAuto must not select "allow" for it — that
          // would answer the question with nothing — and the harness receives
          // the tool's own name so its policy recognizes it too.
          const title = String(toolCall.title ?? "");
          const questionTool = isQuestionTool(title) ? bareQuestionToolName(title) : isQuestionTool(kind) ? bareQuestionToolName(kind) : undefined;
          // NOLIMITS v1 (Astra r1 3): every ask is judged on its full normalized call BEFORE any answer (the memory
          // pre-allow, the Ask stop, Full access or a card) and before the card's context, its item seen or not. A question
          // tool asks the owner and runs nothing.
          // 1.0.19 A3: judged on the whole call (its tool_call facts merged with the ask's), marked with the call's key, and
          // registered when no tool_call registered it or the ask changed it
          // 1.0.19 relay 5: the ask itself is judged only (marks, no registration), as base did. What it brings in is
          // registered once the call is ALLOWED (registerOnAllow, right before the allow goes out): a denied ask never runs,
          // so it leaves no registry entry, span or session write to taint a later clean turn of this bot or another
          let registerOnAllow: (() => void) | undefined;
          if (!questionTool) {
            const askId = typeof toolCall.toolCallId === "string" ? toolCall.toolCallId : undefined;
            const prior = askId !== undefined ? callFacts.get(askId) : undefined;
            const present: CallFacts = {
              ...(toolCall.kind !== undefined ? { kind: toolCall.kind } : {}), ...(toolCall.title !== undefined ? { title: toolCall.title } : {}),
              ...(toolCall.rawInput !== undefined ? { rawInput: toolCall.rawInput } : {}), ...(toolCall._meta !== undefined ? { _meta: toolCall._meta } : {}),
              ...(toolCall.locations !== undefined ? { locations: toolCall.locations } : {}),
            };
            const merged: CallFacts = { ...(prior ?? {}), ...present };
            const changed = prior !== undefined && JSON.stringify(prior) !== JSON.stringify(merged);
            const register = askId === undefined || prior === undefined || changed;
            if (askId !== undefined) rememberCall(askId, merged);
            if (!recordOutsideInstallChange(threadId, { ...acpOutsideCall(merged, askId), origin: "engine" }, cwd, { acpRaw: true })) {
              return NotModelRequest("ACP initialization, session configuration, cancellation, filesystem or permission response; no session/prompt is submitted", sendPermission({ jsonrpc: "2.0", id: msg.id, result: cancelled }, autoDone("outside")));
            }
            judgeAcpCall(merged, false, askId);
            if (register) {
              let done = false;
              registerOnAllow = () => {
                if (done) return;
                done = true;
                if (askId !== undefined) askRegistered.add(askId);
                judgeAcpCall(merged, true, askId);
              };
            }
          }
          if ((turn.permissionNow?.() ?? turn).noLimits !== true && ownedMemoryAlias && memoryAliasSilent && !turnConfig.fullAuto && !questionTool && state.promptSent &&
            sessionId && params.sessionId === sessionId && !state.settled && !state.cancelRequested &&
            Array.from(rpcPending.values()).some(pending => pending.method === "session/prompt")) {
            const allow = fuigoMemoryAllowOnce(toolCall, options, ownedMemoryAlias);
            if (allow) {
              registerOnAllow?.();
              return NotModelRequest("ACP initialization, session configuration, cancellation, filesystem or permission response; no session/prompt is submitted", sendPermission({ jsonrpc: "2.0", id: msg.id,
                result: { outcome: { outcome: "selected", optionId: allow } } }, autoDone("memory")));
            }
          }
          // The Ask hard stop: anything that is not a read, search, think or fetch is refused here, with no card.
          if (!boundAsk && askStop() && !questionTool && askStopRefusesKind(toolCall.kind)) {
            askStopRefused = true;
            const reject = optionFor("reject");
            appendNative(threadId, { dir: "out", source: SOURCE, msg: { askStop: "refused", kind: kind || null } });
            return NotModelRequest("ACP initialization, session configuration, cancellation, filesystem or permission response; no session/prompt is submitted", sendPermission({ jsonrpc: "2.0", id: msg.id, result: reject ? { outcome: { outcome: "selected", optionId: reject } } : cancelled }, autoDone("askstop")));
          }
          if (!boundAsk && turnConfig.fullAuto && !questionTool && (turn.permissionNow?.()??turn).noLimits!==true) {
            const allow = optionFor("allow", !support.allowOnceOnly);
            if (!allow) missing("allow");
            else registerOnAllow?.();
            return NotModelRequest("ACP initialization, session configuration, cancellation, filesystem or permission response; no session/prompt is submitted", sendPermission({
              jsonrpc: "2.0",
              id: msg.id,
              result: allow ? { outcome: { outcome: "selected", optionId: allow } } : cancelled,
            }, autoDone("allow")));
          }
          const tool = questionTool ?? (kind === "execute" ? "shell" : kind === "edit" ? "edit" : kind || "tool");
          // The headline is the real target: the command (an argv array is
          // joined with shell quoting) or, for a file edit, delete or move,
          // the paths the engine names. The tool's title is model-composed
          // text, so it only stands in when there is no structured target.
          // ACPARGSAPART-1028: arguments sent beside the command end the line; parts that are not text are shown as sent, below
          const program = commandText(toolCall.rawInput?.command), args = commandArguments(toolCall.rawInput);
          const commandLine = program && args ? `${program} ${args.text}` : program;
          const editPaths = !commandLine && (kind === "edit" || kind === "delete" || kind === "move") ? acpToolFilePaths(toolCall) : undefined;
          // BOT-CALLS-1020 3f: a phone call card shows the number, goal, details, limits, when, resolved language and revision. Never in
          // front of a command or file target: those always show the real action.
          const headline = (!commandLine && !editPaths ? acpPhoneAskLine(toolCall, turn.releaseBinding?.identity) : null) ?? normalAsk?.summary ?? commandLine ?? (editPaths ? editPaths.join(", ") : String(toolCall.title ?? tool));
          const summary = approvalSummary(headline);
          // The model's title is only a label when the engine named the real
          // target (paths); keep it, marked as the model's, so a move's
          // destination named only in the title is not lost.
          const titleText = typeof toolCall.title === "string" && toolCall.title.trim() ? toolCall.title : undefined;
          const titleCommand = kind === "execute" && !commandLine && !normalAsk && titleText && (toolCall.rawInput === undefined || (isPlainInput(toolCall.rawInput) && !Object.hasOwn(toolCall.rawInput, "command")))
            ? titleText : undefined;
          const reason = editPaths && titleText && titleText !== summary ? approvalSummary(titleText) : undefined;
          // A tool with no command and no paths (fetch, other, MCP): its arguments.
          const toolInput = (!commandLine && !editPaths) || (commandLine && commandPartsUnread(toolCall.rawInput)) ? boundedToolInput(toolCall.rawInput) : undefined;
          const computerAsk = controlsHost && acpAskControlsComputer(toolCall);
          const requestId = newId();
          let nativeReleaseInput:unknown;
          let delivery: { behavior: string; promise: Promise<AcpAskResult>; stop: AbortController; uncertain: boolean; superseded: boolean } | undefined;
          let expired = false;
          const clearAsk = (answered = false) => {
            asks.delete(requestId);
            if (callAskKey && pendingApprovalCalls.get(callAskKey) === msg.id) pendingApprovalCalls.delete(callAskKey);
            if (answered) {
              nativeApprovals.set(msg.id, { paramsKey, requestId, toolCallId, answered: true });
              if (callAskKey) answeredApprovalCalls.add(callAskKey);
            } else nativeApprovals.delete(msg.id);
            fallbackChanged();
          };
          const finish: AcpAskFinish = (behavior, source = "user") => {
            if (!asks.has(requestId)) return false;
            if (boundAsk && behavior === "allow" && source !== "user") return false;
            // Teardown withdraws the card, never claims the owner's answer landed.
            if (state.settled || behavior === "cancel") {
              // A pending ask still needs ACP's cancellation reply. An in-flight
              // answer is uncertain: never write a second response to that RPC.
              const canCancel = !delivery?.uncertain && nativeApprovals.get(msg.id)?.requestId === requestId;
              clearAsk(); // retire this exact pending id before the context-free teardown frame
              if (canCancel) {
                const frame = { jsonrpc: "2.0", id: msg.id, result: cancelled };
                if (proc) writeTo(threadId, proc, frame);
                else NotModelRequest("ACP permission cancellation answers an outstanding request after Stop.", writeAcpResponse(child?.stdin, frame, () => {}));
              }
              traceClose("permission.wait", requestId, "engine_stopped");
              // An engine that ended by itself has its own line; a card nobody answered adds none (it would also stand after the row Try again needs last).
              if (delivery || (state.failed && !state.engineEnded)) {
                const itemId = `approval-undelivered-${requestId}`;
                emit({ ...base(threadId, turnId), type: "item.started", itemId, itemType: "tool", origin: "murage", toolKind: "notice", title: "The engine stopped before approval delivery could be confirmed." });
                emit({ ...base(threadId, turnId), type: "item.completed", itemId, itemType: "tool", ok: false });
              }
              // The engine may still execute an accepted line. A system denial
              // would falsely record that the operation was prevented.
              if (!delivery?.uncertain) emit({ ...base(threadId, turnId), type: "request.resolved", requestId, behavior: "deny", source: "system" });
              return { ok: false, reason: "engine_stopped", terminal: true };
            }
            if (behavior === "allow" && expired) return { ok: false, reason: "approval_expired", terminal: false };
            if (delivery) {
              if (behavior !== "deny" || delivery.behavior !== "allow") {
                return delivery.behavior === behavior ? delivery.promise : { ok: false, reason: "delivery_pending", terminal: false };
              }
              const pending = delivery;
              if (source === "timeout") {
                expired = true;
                // Let an outstanding write report its result, but never retry after expiry.
                if (pending.uncertain) return pending.promise.then<AcpAskResult>(() => {
                  if (!asks.has(requestId)) return false;
                  if (pending.uncertain) {
                    settle(false, "approval_delivery_failed");
                    return { ok: false, reason: "engine_stopped", terminal: true };
                  }
                  return finish("deny", "timeout");
                });
              }
              if (pending.uncertain) {
                // The Allow may already be at the engine. A second RPC answer cannot undo it.
                settle(false, "approval_delivery_failed");
                return { ok: false, reason: "engine_stopped", terminal: true };
              }
              pending.superseded = true;
              pending.stop.abort();
              return pending.promise.then(() => finish("deny", source));
            }
            if(behavior==='allow'&&(turn.permissionNow?.()??turn).noLimits===true&&!answerTransport.guardRelease(threadId,requestId,()=>guardEngineRelease({threadId,turnId,requestId,providerInstanceId:instanceId},nativeReleaseInput)))return false;
            if ((turn.permissionNow?.() ?? turn).noLimits === true) hermes = null;
            if (behavior === "allow" && hermes?.asks.get(msg.id)?.classification.type === "unproven") {
              behavior = "deny"; source = "system";
              emit({ ...base(threadId, turnId), type: "runtime.error", message: "Hermes permission could not be bound to the approved action; Murage rejected it." });
            }
            const want = behavior === "allow" ? "allow" : "reject";
            const optionId = optionFor(want);
            if (!optionId) missing(want);
            // relay 5: registered before the allow goes out, so the call never runs unregistered
            if (optionId && behavior === "allow") registerOnAllow?.();
            const response = {
              jsonrpc: "2.0",
              id: msg.id,
              result: optionId ? {
                outcome: { outcome: "selected", optionId },
                // Fuigo 1.0.13 and Grok Build treat a bare reject_once as turn
                // cancellation (support.rejectNeedsFollowup). Their response-level
                // feedback extension keeps the tool denied while allowing a safe
                // explanation in this same native turn.
                ...(support.rejectNeedsFollowup && !turnConfig.fullAuto && !questionTool &&
                  behavior === "deny" && source === "user" &&
                  options.some(option => option.optionId === optionId && option.kind === "reject_once")
                  ? { _meta: { followup_message: "The user denied this operation. Do not retry it, bypass the denial, or perform an equivalent action through another tool. Keep the operation unexecuted and explain the limitation and any safe alternatives without taking further action." } }
                  : {}),
              } : cancelled,
            };
            const alive = () => !state.settled && !turnRef.fenced && !state.cancelRequested && !!child &&
              child.exitCode === null && child.signalCode === null && !proc?.dead && !proc?.closing &&
              child.stdin.writable && !child.stdin.destroyed && !child.stdin.writableEnded;
            const current = { behavior, promise: Promise.resolve<AcpAskResult>(false), stop: new AbortController(), uncertain: false, superseded: false };
            const stopped = () => current.stop.abort();
            approvalDeliveryStop.signal.addEventListener("abort", stopped, { once: true });
            if (approvalDeliveryStop.signal.aborted) stopped();
            const acceptResult = (result: ApprovalDeliveryResult): AcpAskResult => {
              if (!result.ok) {
                if (current.superseded || (expired && behavior === "allow" && !current.uncertain)) {
                  return { ok: false, reason: expired ? "approval_expired" : "approval_cancelled", terminal: false };
                }
                if (result.reason === "delivery_pending") return result;
                console.warn(`acp approval delivery thread=${threadId} request=${requestId} error=${result.reason}`);
                if (result.terminal || source !== "user") {
                  settle(false, "approval_delivery_failed");
                  return { ...result, terminal: true };
                }
                return result;
              }
              // The write callback clears the ask even if Stop raced with delivery.
              if (state.settled || state.cancelRequested || approvalDeliveryStop.signal.aborted) {
                return { ok: false, reason: "engine_stopped", terminal: true };
              }
              traceClose("permission.wait", requestId, behavior);
              state.deniedBy = optionId && behavior === "allow" ? undefined : optionId ? source : "system";
              emit({
                ...base(threadId, turnId),
                type: "request.resolved",
                requestId,
                behavior: optionId && behavior === "allow" ? "allow" : "deny",
                source: optionId ? source : "system",
                approvalScope: computerAsk ? "local-computer" : undefined,
              });
              return Boolean(optionId);
            };
            const releaseDelivery = () => {
              approvalDeliveryStop.signal.removeEventListener("abort", stopped);
              if (delivery === current) {
                delivery = undefined;
              }
            };
            delivery = current;
            let confirm!: (accepted: boolean) => void;
            answerTransport.confirm(threadId, requestId, new Promise(resolve => { confirm = resolve; }));
            current.promise = deliverApproval(done => {
              if(behavior==='allow'&&(turn.permissionNow?.()??turn).noLimits===true&&!answerTransport.guardRelease(threadId,requestId,()=>guardEngineRelease({threadId,turnId,requestId,providerInstanceId:instanceId},nativeReleaseInput))){done(new Error('protected-release-held'),false);return;}
              current.uncertain = true;
              NotModelRequest("ACP initialization, session configuration, cancellation, filesystem or permission response; no session/prompt is submitted", sendPermission(response, (error, accepted = true) => {
                if (error) acpFenced(error, "acp.permission.answer", requestProcess, { requestId, method: "session/request_permission" });
                confirm(!error);
                current.uncertain = !!error && accepted;
                if (!error) clearAsk(true);
                else if (expired && behavior === "allow") current.stop.abort();
                done(error, accepted);
              }));
            }, alive, current.stop.signal, result => {
              acceptResult(result);
              releaseDelivery();
            }).then(acceptResult).finally(() => {
              // A timed out write still owns this RPC until its callback or teardown.
              if (!current.uncertain || current.stop.signal.aborted) releaseDelivery();
            });
            return current.promise;
          };
          // The card waits for the owner on every turn, direct chat and routine alike (Sean 10-29, H4): it closes
          // only on an answer, on Stop, or when the turn or engine ends. There is no deny deadline.
          traceOpen("permission.wait", requestId);
          // Existing policy readers keep the exact engine stamp, including invalid spelling.
          // The canonical protocol record remains private, and reloads compare this frozen projection too.
          const reportedIdentity = acpStampedIdentity(toolCall) ?? toolIdentityWire(askEvidence.identity);
          asks.set(requestId, { finish, evidence: askEvidence, identityWire: canonicalJson(reportedIdentity) });
          nativeApprovals.set(msg.id, { paramsKey, requestId, toolCallId });
          if (callAskKey) pendingApprovalCalls.set(callAskKey, msg.id);
          // F12 (Rule 74): every permission request reports the map this engine was handed; a command's after the check of the
          // generation its card opens in (Rule 74d), made now and never at spawn
          const f12 = handedEnv;
          if (!f12) openCard();
          else if (kind === "execute") void execEnvNow(threadId, acpShellForm, f12, cwd).then(openCard, () => openCard(undefined));
          else openCard(execEnvHanded(f12, cwd, acpShellForm));
          function openCard(execEnv?: ExecEnv) {
          if (!asks.has(requestId)) return;
          const opened:Extract<RuntimeEvent,{type:'request.opened'}>={
            ...base(threadId, turnId),
            type: "request.opened",
            executionCwd: cwd,
            ...(execEnv ? { execEnv } : {}),
            // 1.0.19 A3: the call's key, so its own first mark is read without it (index.ts outsideContextFields)
            ...(typeof toolCall.toolCallId === "string" ? { callKey: toolCall.toolCallId, callId: toolCall.toolCallId } : {}),
            requestId,
            requestType: "permission",
            tool: boundAsk && normalAsk?.ok && normalAsk.bound ? normalAsk.tool : tool,
            summary,
            ...(reason ? { reason } : {}),
            ...(toolInput ? { toolInput } : {}),
            approvalScope: computerAsk ? "local-computer" : undefined,
            ...(questionTool ? { questionTool: true as const } : {}),
            // The engine's structured kind and stamped identity (the Chief's
            // proposal turn allows its one tool by these, never by a title).
            ...(kind ? { toolKind: kind } : {}),
            // A stamp this cannot read (null included) is an identity it
            // cannot prove, never "no stamp": the ask is then judged
            // unproven (no grant, the stop line stops), not by its title.
            toolIdentity: reportedIdentity,
            identityFrame: askEvidence.frame,
            // The mounts this turn handed the engine: a stamped MCP identity
            // is proven against these names and nothing else.
            // Records, not bare names (Rule 54): the servers handed at
            // session/new, no external records.
            mcpMounts: acpMountRecords(turn, mcpServers, ownedMemoryAlias ?? "murage-memory"),
            toolEngine: "acp" as const,
            // X3 P-FUIGO: the driver and its probed version (the judge checks the contract floor)
            shellDriver: { kind: support.driverKind, version: lastCliVersion || null },
            ...(acpCommandShell ? { commandShell: acpCommandShell } : {}),
            // F5: no kind on the wire means nothing to resolve the call by;
            // the title is never a name.
            // Retaining a title for safety readers does not fill the command missing on the wire.
            ...(!questionTool && titleCommand ? { toolInputMissing: "command" } : {}),
            ...(!questionTool && !kind ? { toolInputMissing: "kind" } : patchRead.unread ? { toolInputMissing: "patch" } : {}),
            // Rules 2, 55: a source that is present but malformed (a rawInput that is not an object, locations that are not a list) makes
            // the whole call unread; it is never dropped or replaced with an empty input.
            ...(() => { const bad = !questionTool && kind ? acpMalformedSource(toolCall) : undefined; return bad ? { toolInputMissing: bad } : {}; })(),
            // An ask the engine's reader could not read (Hermes: a hook message it does not recognise) is unread.
            ...(normalAsk && !normalAsk.ok && !questionTool ? { toolInputMissing: normalAsk.why } : {}),
            ...(boundAsk ? { toolInputMissing: "hermes-bound" } : {}),
            // Protocol truncation is distinct from the display cap (RULING-R3 R2).
            ...(normalAsk && !normalAsk.ok && normalAsk.cut === true ? { toolInputTruncated: true } : {}),
            // Structured, off the wire — never parsed back out of `summary`,
            // which is composed from what the model wrote.
            ...(() => { const filePaths = acpToolFilePaths(toolCall); return filePaths ? { filePaths } : {}; })(),
            // This session's own saved-result folders, from the home this
            // driver started and the session the engine named: never from
            // the request, and only for the session this turn owns.
            ...(() => {
              if (!support.toolResultDirs || !sessionId || params.sessionId !== sessionId) return {};
              let dirs: string[] = [];
              try { dirs = support.toolResultDirs({ env, cwd, sessionId }); } catch { dirs = []; }
              return dirs.length ? { toolResultDirs: dirs } : {};
            })(),
            // The engine's own call, for the stop line: a command, a delete
            // with the places it names, or a tool by its title and arguments.
            ...(questionTool || !kind ? {} : { toolCall: {
              name: kind === "execute" ? "shell" : kind === "delete" ? "delete" : kind,
              input: kind === "delete" || kind === "edit" || kind === "read" || kind === "move"
                ? { ...(isPlainInput(toolCall.rawInput) ? toolCall.rawInput : {}), ...(toolCall.locations !== undefined ? { locations: toolCall.locations } : {}) }
                : titleCommand
                  // Preserve the whole fallback command for deny and wipe readers; summary is display only.
                  ? { ...(toolCall.rawInput ?? {}), command: titleCommand }
                  : toolCall.rawInput,
            } }),
          };
          nativeReleaseInput=opened.toolCall?.input;emit(opened);
          }
        };

        /** Settle a held turn once its helpers are done (and the reply they
         * woke the engine for, if it said one would follow). */
        const settleHeld = () => {
          if (!helpers.holding || state.settled || helpers.open.size > 0 || helpers.wakePending) return;
          flushAssistantText();
          settleClean('settle_held');
        };
        const fallbackGraceMs = (): number => envOr("MURAGE_FUIGO_FALLBACK_GRACE_MS", 2_000);
        const fallbackCapMs = (): number => envOr("MURAGE_FUIGO_FALLBACK_CAP_MS", 10 * 60_000);
        const noteFallback = (event: string, extra: Record<string, unknown> = {}) =>
          appendNative(threadId, { dir: "in", source: SOURCE, msg: { fuigoInterjection: event, ...extra } });
        /** Nothing of ours is left: no steer still deciding its delivery, no
         *  fallback turn running or queued, and no helper open or wake pending
         *  (the same gate a turn held for its helpers uses). */
        const fallbackQuiet = () => interjectionsPending.size === 0 && fallback.running === null && !fallback.queued
          && helpers.open.size === 0 && !helpers.wakePending && asksOpen() === 0 && !humanWaitOpen(threadId);
        /** Any change to what the held turn waits on, a card closing among them. The grace restarts
         *  from it, and the turn settles only once it has fully elapsed quiet. */
        const fallbackChanged = () => {
          if (fallback.grace) { clearTimeout(fallback.grace); fallback.grace = undefined; }
          // A stop closes the turn's cards; that close is never the quiet that finishes a turn cleanly. Stop and the engine's close end it.
          const graceCanRun = () => !state.settled && !state.cancelRequested && !state.stopRequested && fallback.holding && fallbackQuiet();
          if (!graceCanRun()) return;
          fallback.grace = setTimeout(() => {
            fallback.grace = undefined;
            if (!graceCanRun()) return;
            flushAssistantText();
            // Astra r6: a fallback going quiet after a Flux refusal cancelled the engine's retry ends as that refusal.
            if (state.fluxRefusal) { finishFluxRefusal(); return; }
            settle(true, null);
          }, fallbackGraceMs());
          fallback.grace.unref?.();
        };
        /** A clean finish. Once an interjection was accepted it waits for any
         *  `interject-fallback-` turn Fuigo runs for it, bounded by the cap. */
        const settleClean = (terminalSite: "end_turn" | "settle_held" = "end_turn") => {
          if (state.settled) return;
          // A helper or fallback hold that ends after a Flux refusal cancelled the engine's retry is that refusal, not a clean end.
          if (state.fluxRefusal && !state.cancelRequested && !state.stopRequested) { finishFluxRefusal(); return; }
          if (!support.interjection || (!fallback.accepted && interjectionsPending.size === 0)) {
            settle(true, null, "turn_complete", terminalSite);
            return;
          }
          if (!fallback.holding) {
            fallback.holding = true;
            const fallbackCapFired = () => {
              if (state.settled) return;
              // A stop outranks the cap: no cap line, and the turn ends as its stop does even if the engine's close never comes.
              if (state.cancelRequested || state.stopRequested) { settleHalted(); return; }
              // An open card is never ended by a cap: wait the cap again.
              if (asksOpen() || humanWaitOpen(threadId)) { fallback.cap = setTimeout(fallbackCapFired, fallbackCapMs()); fallback.cap.unref?.(); return; }
              noteFallback("fallback_cap", { capMs: fallbackCapMs(), running: fallback.running, queued: fallback.queued });
              flushAssistantText();
              // The cap firing is never a clean end: a fallback still running or
              // queued, or a helper or wake still open, means the follow-up the
              // owner steered in did not finish.
              emit({ ...base(threadId, turnId), type: "runtime.error", message: FALLBACK_CAP_LINE });
              settle(false, "interject_fallback_cap");
            };
            fallback.cap = setTimeout(fallbackCapFired, fallbackCapMs());
            fallback.cap.unref?.();
            // The cap can be minutes away and an engine may never close: a stop waits the cancel grace at most.
            fallback.onStop = () => {
              fallback.onStop = undefined;
              clearTimeout(fallback.cap);
              fallback.cap = setTimeout(fallbackCapFired, Math.min(fallbackCapMs(), ACP_CANCEL_GRACE_MS));
              fallback.cap.unref?.();
            };
            if (state.cancelRequested || state.stopRequested) fallback.onStop();
          }
          fallbackChanged();
        };
        /** `_fuigo/queue/changed`: a fallback turn started, was queued, or the queue went idle. */
        const handleQueueChanged = (params: any) => {
          if (!params || typeof params !== "object") return;
          if (typeof params.sessionId === "string" && sessionId && params.sessionId !== sessionId) return;
          if (state.settled || (!fallback.accepted && interjectionsPending.size === 0)) return;
          const running = typeof params.runningPromptId === "string" ? params.runningPromptId : null;
          const entries: unknown[] = Array.isArray(params.entries) ? params.entries : [];
          fallback.queued = entries.some((entry) => isFallbackPromptId((entry as { id?: unknown } | null)?.id));
          if (isFallbackPromptId(running)) fallback.running = running;
          fallbackChanged();
        };
        /** `turn_completed` of the fallback turn this Murage turn is holding for. */
        const handleFallbackCompleted = (promptId: unknown) => {
          if (state.settled || fallback.running === null) return;
          if (typeof promptId === "string" && promptId !== fallback.running) return;
          fallback.running = null;
          fallbackChanged();
        };
        const endHeldAtCap = () => {
          if (!helpers.holding || state.settled || state.cancelRequested || state.stopRequested) return;
          // An open card is never ended by a cap: wait the cap again.
          if (asksOpen() || humanWaitOpen(threadId)) { helpers.cap = setTimeout(endHeldAtCap, backgroundWaitCapMs()); helpers.cap.unref?.(); return; }
          // An accepted follow-up still running, queued or unconfirmed did not
          // finish: the helper cap ending it is a failure, never a clean end.
          const followUpHelper = fallback.helpersAtAccept !== null
            && ([...helpers.open].some((id) => !fallback.helpersAtAccept!.has(id)) || helpers.wakePending);
          if (fallback.running !== null || fallback.queued || interjectionsPending.size > 0 || followUpHelper) {
            noteFallback("background_cap_with_fallback", { running: fallback.running, queued: fallback.queued });
            flushAssistantText();
            emit({ ...base(threadId, turnId), type: "runtime.error", message: FALLBACK_CAP_LINE });
            settle(false, "interject_fallback_cap");
            return;
          }
          const note = backgroundCapNote(backgroundWaitCapMs());
          // The engine's own text goes out first as its own item; the note is Murage's and is its own item with its own origin, never folded into the engine's text.
          flushAssistantText();
          emit({ ...base(threadId, turnId), type: "content.delta", streamKind: "assistant_text", delta: note });
          emit({ ...base(threadId, turnId), type: "item.completed", itemType: "assistant_text", origin: "murage", text: note });
          state.producedItem = true; modelOutput = true;
          settle(true, "background_wait_cap");
        };
        const holdForHelpers = () => {
          helpers.holding = true;
          helpers.cap = setTimeout(endHeldAtCap, backgroundWaitCapMs());
          helpers.cap.unref?.();
        };
        /** Fuigo 1.0.21 (no retryDiscard capability): every retry_state
         * "retrying" voids all buffered text. */
        const resetForRetry = () => {
          state.text = "";
          dropTextSegs();
          providerBinding?.keepLogs(turnId);
          emit({ ...base(threadId, turnId), type: "content.reset", itemId: textItemId, streamKind: "assistant_text" });
        };
        /** Fuigo 1.0.22 (retryDiscard): the engine says exactly when it threw
         * an attempt away (`discardEmitted`), and tags that attempt's chunks
         * with `streamStartMs`. Only that attempt's text and reasoning go;
         * earlier responses stay. Tool rows are never touched. */
        const discardForRetry = (u: any) => {
          const start = typeof u.streamStartMs === "number" ? u.streamStartMs : undefined;
          const doomed = (seg: StreamSeg) => start !== undefined ? seg.startMs === start : seg.epoch === streamEpoch;
          const dropped = new Set<"text" | "reasoning">();
          /** streamStartMs of the attempts this discard reached */
          const attempts = new Set<number>(start !== undefined ? [start] : []);
          for (let i = streamSegs.length - 1; i >= 0; i--) if (doomed(streamSegs[i])) {
            dropped.add(streamSegs[i].kind);
            if (typeof streamSegs[i].startMs === "number") attempts.add(streamSegs[i].startMs!);
            streamSegs.splice(i, 1);
          }
          // A hosted row the discarded attempt left running gets no completion:
          // it ends as interrupted, never a spinner; the resend runs its own.
          // Without streamStartMs on the retry, the attempt is the open
          // response (the same epoch rule the text segments use), or one whose
          // text this discard dropped.
          for (const [id, row] of hostedRows) {
            if (!attempts.has(row.startMs) && (start !== undefined || row.epoch !== streamEpoch)) continue;
            hostedRows.delete(id);
            interruptedRows.add(id);
            runningTools.delete(id); startedTools.delete(id);
            traceToolClose(id, "interrupted");
            toolNames.delete(id);
            state.producedItem = true; modelOutput = true;
            emit({ ...base(threadId, turnId), type: "item.completed", itemType: "tool", itemId: id, ok: false, detail: HOSTED_ROW_INTERRUPTED });
          }
          if (!streamSegs.some(seg => seg.kind === "text" && seg.cut)) liveBreak = false;
          // the discard is itself a boundary for the no-streamStartMs rule
          streamEpoch++;
          providerBinding?.keepLogs(turnId);
          const remaining = (kind: "text" | "reasoning") => streamSegs.filter(seg => seg.kind === kind).map(seg => seg.text).join("");
          if (dropped.has("text") || start === undefined) {
            state.text = remaining("text");
            emit({ ...base(threadId, turnId), type: "content.reset", itemId: textItemId, streamKind: "assistant_text" });
            if (state.text) emit({ ...base(threadId, turnId), type: "content.delta", itemId: textItemId, streamKind: "assistant_text", delta: state.text });
          }
          if (dropped.has("reasoning")) {
            const text = remaining("reasoning");
            emit({ ...base(threadId, turnId), type: "content.reset", streamKind: "reasoning_text" });
            if (text) emit({ ...base(threadId, turnId), type: "content.delta", streamKind: "reasoning_text", delta: text });
          }
        };
        /** Engine attempts already counted for a Flux hold (one per attempt across both notice rails). */
        const fluxHoldAttempts = new Set<number>();
        /** The one ending of a turn whose engine retry was cancelled for a Flux refusal (onRetryState): from the prompt's
         *  return, a helper or fallback hold reaching settleClean, or the cancel deadline. Idempotent: settle() runs once. */
        const finishFluxRefusal = (busy?: NonNullable<ReturnType<typeof fuigoBusyFailure>>) => {
          if (state.settled || !state.fluxRefusal || state.cancelRequested || state.stopRequested) return;
          const eventBase = base(threadId, turnId);
          if (state.fluxRefusal.decision?.reason === "planLocked") {
            emit({ ...eventBase, type: "runtime.error", message: NOT_ON_PLAN_LINE, gatewayCode: "premium_locked",
              fluxDecision: state.fluxRefusal.decision, httpStatus: state.fluxRefusal.httpStatus });
            settle(false, "rpc_error");
            return;
          }
          // A Cloud home words 402, 401 and 403 refusals itself (cloud-home/flux-credit-refusal.ts), here as on the RPC-error path: its line,
          // no gateway fields, no Fuigo-is-busy card. A 429 (free cap, hourly, hold, busy) is never claimed by it and falls through to the card below.
          const cloudRefusal = cloudRetryNoticeRefusal(state.fluxRefusal.notice, { owned: support.driverKind === "fuigoAgent", fromRouter: fluxRoutedTurn });
          if (cloudRefusal) {
            reportFluxRefusal(cloudRefusal);
            emit({ ...eventBase, type: "runtime.error", message: cloudRefusal.message, diagnostic: acpErrorDiagnostic(eventBase, lifecycle.generation) });
            settle(false, "rpc_error");
            return;
          }
          if (busy) settledBusy = { ...busy, status: 503, errorEventId: eventBase.eventId };
          emit({
            ...eventBase,
            type: "runtime.error",
            message: acpEngineErrorText(state.fluxRefusal.text) ?? `${ENGINE} could not finish this turn.`,
            gatewayCode: state.fluxRefusal.code,
            fluxDecision: state.fluxRefusal.decision,
            httpStatus: state.fluxRefusal.httpStatus,
            ...(state.fluxRefusal.resetsAt !== undefined ? { gatewayResetsAt: state.fluxRefusal.resetsAt } : {}),
            ...(state.fluxRefusal.waitSeconds !== undefined && turn.fuigoBusyContext ? { fluxWaitSeconds: state.fluxRefusal.waitSeconds } : {}),
            diagnostic: acpErrorDiagnostic(eventBase, lifecycle.generation),
          });
          settle(false, "rpc_error");
        };
        const onRetryState = (u: any) => {
          const terminal = u.type === "exhausted" || u.type === "failed";
          if (u.type !== "retrying" && !terminal) return;
          if (!terminal && DRIVER_KIND === "fuigoAgent") console.info("Fuigo retry: " + fuigoRetryCause(u.reason));
          if (turn.fuigoBusyContext && DRIVER_KIND === "fuigoAgent" && fluxRoutedTurn && promptWrites === 1 && state.promptSent && noticeBusy !== null) {
            const decision = acpRefusal(registerBusyloopPayloadSite("classify", u));
            const hint = fuigoBusyDeadline(u);
            const status = terminal ? fuigoBusyStatus(u) : undefined;
            const conflict = terminal && (!Number.isSafeInteger(u.attempt) || u.attempt < 1 || status === false
              || terminalBusyNotice && (u.attempt !== terminalBusyNotice.attempt || terminalBusyNotice.status !== status));
            if (terminal && !conflict) terminalBusyNotice = { attempt: u.attempt, status };
            if (hint === null || conflict || isTerminal(decision) || decision?.reason === "hold" || fluxRefusalCode(u) || !fuigoNoticeCostsNothing(u)) noticeBusy = null;
            else if (hint) noticeBusy = noticeBusy ? {
              dueAtMs: Math.max(noticeBusy.dueAtMs, hint.dueAtMs), monotonicDueMs: Math.max(noticeBusy.monotonicDueMs, hint.monotonicDueMs),
            } : hint;
          }
          if (state.fluxRefusal || state.cancelRequested || state.stopRequested) return;
          // 1.0.18 (f): a Masterclass customer's Fuigo sent one free_cap_reached 429 fourteen times in four minutes; the engine's
          // own retries (FUIGO_MAX_RETRIES) resent a refusal that no resend can fix. A Flux code in the retry notice cancels the
          // retry before it goes out: a spent allowance or credit is sent once, a hold gets one retry after its Retry-After.
          // A plain busy 429 with no code keeps the engine's own quiet retries.
          // Astra r4/r6: read only on a turn that reaches Flux (the same test as the Flux Memory headers): a saved connection
          // that is not Flux, or a local model, keeps the engine's retries whatever words its notice holds.
          const decision = fluxRoutedTurn && !state.cancelRequested && !state.fluxRefusal && sessionId ? acpRefusal(registerBusyloopPayloadSite("classify", u)) : undefined;
          // A 503 is Flux being away: a final code it carries is not final.
          const code = fluxRoutedTurn && !state.cancelRequested && !state.fluxRefusal && sessionId && acpRefusalHttpStatus(u) !== 503 ? acpRefusalCode(u) : undefined;
          // Astra r4: Fuigo sends one retry notice on both rails (session/update and its own notification), so a hold is
          // counted once per engine attempt, not once per notice. A notice with no attempt number counts on its own.
          const freshHold = (decision?.action === "RETRY_ONCE" || code === "hold") && (typeof u.attempt !== "number" || !fluxHoldAttempts.has(u.attempt));
          if (freshHold && typeof u.attempt === "number") fluxHoldAttempts.add(u.attempt);
          const retryOnceSpent = freshHold && ++state.fluxHoldRetries > 1;
          if ((decision && (isTerminal(decision) || terminal || retryOnceSpent)) || (code && (terminal || fluxRefusalFinal(code) || retryOnceSpent))) {
            const resetsAt = refusalResetAt(decision, u) ?? (code === "hourly_burn_limit" ? fluxHourlyResetsAt(Date.now(), u.reason, u.error, u.message, u.detail) : undefined);
            state.fluxRefusal = { code, decision, httpStatus: acpRefusalHttpStatus(u), text: typeof u.reason === "string" ? u.reason.slice(0, 2000) : "", ...(resetsAt !== undefined ? { resetsAt } : {}), waitSeconds: explicitFluxWait(u), notice: u };
            // Exhausted/failed notices precede the prompt response; keep their
            // typed facts without cancelling a turn the engine already ended.
            if (terminal) return;
            const cancelProcess = proc;
            NotModelRequest("ACP initialization, session configuration, cancellation, filesystem or permission response; no session/prompt is submitted", send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId } }, error => { if (error) acpFenced(error, "acp.cancel.flux", cancelProcess, { method: "session/cancel" }); }));
            // A claimed turn is already settled by its owner: no cancel deadline is armed for it.
            if (turnRef.fenced) return;
            // Astra r4: an engine that never answers the cancel still ends this turn as the refusal, once.
            const deadline = setTimeout(() => finishFluxRefusal(), ACP_CANCEL_GRACE_MS);
            deadline.unref?.();
            return;
          }
          if (terminal) return;
          if (!retryDiscard) resetForRetry();
          else if (u.discardEmitted === true) discardForRetry(u);
        };
        /** Separate assistant text by response (Fuigo retryDiscard): a chunk of
         * a new response (another streamStartMs) closes the previous response's
         * text as its own item, but only once that response completed, so text
         * of an attempt that may still be discarded is never committed. Chunks
         * without streamStartMs (no retryDiscard) never split. */
        const splitAtNewResponse = (startMs: unknown) => {
          if (!retryDiscard || typeof startMs !== "number") return;
          const texts = streamSegs.filter(seg => seg.kind === "text");
          const last = texts[texts.length - 1];
          if (!last || last.startMs === startMs || !texts.every(seg => seg.done && typeof seg.startMs === "number")) return;
          flushAssistantText();
        };
        const recordSeg = (kind: "text" | "reasoning", delta: string, startMs: unknown) => {
          if (!retryDiscard) return;
          const tag = typeof startMs === "number" ? startMs : undefined;
          const last = streamSegs[streamSegs.length - 1];
          if (last && last.kind === kind && last.epoch === streamEpoch && last.startMs === tag && !last.cut) last.text = appendTurnText(last.text, delta);
          else streamSegs.push({ kind, epoch: streamEpoch, startMs: tag, text: delta, ...(kind === "text" ? { itemId: textItemId } : {}) });
        };
        const handleHelperUpdate = (sid: unknown, u: any, replay: boolean, envelope?: unknown) => {
          // NOLIMITS v1 (Astra r1 6): a helper (subagent_*), a tool frame or any other kind on the helper rail is work
          // Murage never judges item by item: it marks the turn `helper`. A loaded session's history is the server's to
          // prove (r1 5); the same frame before the prompt of a turn that loaded nothing marks too.
          // NL-WIN-1018 D3c (MurageMain ruling): Fuigo's `session_summary` frame for THIS turn's own session, with no other key, while the
          // turn is still clean, summarises clean content only. Any other session, key or an already marked turn marks as before.
          const cleanSummary = !!u && typeof u === "object" && (u.sessionUpdate === "session_summary" || u.sessionUpdate === "session_summary_generated") && typeof sid === "string" && sid === sessionId
            && Object.keys(u).every((key) => key === "sessionUpdate" || key === "session_summary") && typeof u.session_summary === "string" && acpOutsideHooks?.marked?.(threadId) === false
            && helperEnvelopeIsPlain(envelope);
          // q1024-fuigooutside: the engine's own session-state frames (config notice, hooks, plugins, tasks, model, interaction ids) are not work
          const engineState = helperRailEngineStateFrame(sid, u, envelope, sessionId);
          if (!state.settled && u && typeof u === "object" && !ACP_HELPER_RAIL_NON_TOOL.has(u.sessionUpdate) && !cleanSummary && !engineState && !helperRailRequestFrame(sid, u, envelope, sessionId)
            && ((!replay && state.promptSent) || !loadIssued)) {
            const lifecycle = ['subagent_spawned', 'subagent_progress', 'subagent_finished'].includes(u.sessionUpdate);
            markAcpTurn("helper", "acp-helper-rail", u, lifecycle);
            if (!lifecycle) helperReads.read();
          }
          if (u && typeof u === "object" && !ACP_HELPER_RAIL_NON_TOOL.has(u.sessionUpdate) && !cleanSummary && !engineState && !helperRailRequestFrame(sid, u, envelope, sessionId) && !(loadIssued && (!state.promptSent || replay))) tripTool();
          if (replay || !state.promptSent || state.settled || !u || typeof u !== "object") return;
          if (typeof sid === "string" && sessionId && sid !== sessionId) return;
          const id = typeof u.subagent_id === "string" ? u.subagent_id : null;
          switch (u.sessionUpdate) {
            case "subagent_spawned":
              helperReads.spawn(id);
              if (!id) return;
              emitSubtask(helpers.tracker.start(id, u.description));
              if (helpers.tracker.isOpen(id)) helpers.open.add(id);
              fallbackChanged();
              break;
            case "subagent_progress":
              helperReads.progress(id, u.tool_call_count);
              if (!id) return;
              const tools = Array.isArray(u.tools_used) ? u.tools_used.filter((name: unknown) => typeof name === "string").join(", ") : undefined;
              emitSubtask(helpers.tracker.progress(id, { toolCount: u.tool_call_count, activity: tools }));
              break;
            case "subagent_finished":
              helperReads.finish(id, u.status === 'completed');
              if (!id) return;
              helpers.open.delete(id);
              emitSubtask(helpers.tracker.end(id, u.status === "stopped" || u.status === "cancelled" ? "stopped" : u.status === "completed"));
              if (u.will_wake === true) helpers.wakePending = true;
              settleHeld();
              fallbackChanged();
              break;
            case "retry_state":
              // The engine is resending its request after a mid-stream failure
              // and will stream the answer again from the start. Whatever text
              // arrived since the last committed item (tool call) is void; tool
              // rows already emitted stay, they ran.
              onRetryState(u);
              break;
            case "config_notice":
              // Fuigo 1.0.40 answers reopenNotice with one English line after a
              // folder-trust grant. Every grant is Murage's own reply, and that
              // reply already left a localized chip naming the sources
              // ("trusted folder:" / "trust chosen:"), so this line is not shown
              // a second time.
              break;
            case "response_completed":
              // a response boundary: a later discard without streamStartMs
              // never reaches back past it, and its text may now be closed
              for (const seg of streamSegs) seg.done = true;
              streamEpoch++;
              // text a hosted row cut is final now: save it at once, before its row
              if (streamSegs.some(seg => seg.kind === "text" && seg.cut)) flushAssistantText();
              break;
            case "turn_completed":
              // A fallback turn (an interjection that missed the final drain)
              // reports its end here too; it is not the woken reply.
              // Fuigo names the turn in snake_case (`prompt_id`) on this rail.
              const completedId = typeof u.prompt_id === "string" ? u.prompt_id : u.promptId;
              if (fallback.running !== null && (typeof completedId !== "string" || completedId === fallback.running)) {
                handleFallbackCompleted(completedId);
                break;
              }
              // a fallback whose start this turn never saw is not the woken reply either
              if (isFallbackPromptId(completedId)) break;
              // the reply the engine woke itself for has ended (a fallback can wake one too)
              if (helpers.holding || fallback.holding) { helpers.wakePending = false; settleHeld(); fallbackChanged(); }
              break;
          }
        };

        const filterUpdate = support.updateFilter?.();
        const pscopeStatusMethods = new Set([support.mcpReadyNotification, support.mcpProgressNotification, support.modelsUpdateNotification].filter((m): m is string => typeof m === "string"));
        /** design-1022-grokwarm r2 B3 + B4b, at the frame's first byte: true when the frame was consumed (it never acts). */
        const pscopeIntercepted = (msg: any, beforeHandoff = false): boolean => {
          // session/load history replay is the conversation, not work (a notification only: a request always acts)
          if (!beforeHandoff && !reused && msg.id === undefined && msg.params?._meta?.isReplay === true) return false;
          // B3 first byte: a frame that began before this dispatch owned the process is stale whatever it carries
          const verdict = beforeHandoff ? "stale" : classifyPromptScope(msg, pscope.ids, pscopeStatusMethods, proc ? pscopeStatusChecks(proc, mounts.servers, sessionId) : {});
          if (verdict === "status") return false;
          if (verdict === "current") {
            const u = msg.params?.update;
            const completedId = u?.sessionUpdate === "turn_completed" ? (typeof u.prompt_id === "string" ? u.prompt_id : u.promptId) : undefined;
            // A8: the dispatch's own turn_completed says how much work it left live; missing or non-zero is not quiet
            // P15 REOPENED (n4:23776): the real Fuigo 1.0.50/1.0.51 engine says `background` in the frame's _meta, not in the update
            if (typeof completedId === "string" && pscope.ids.has(completedId)) pscope.quiet = (u.background !== undefined ? u.background : msg.params?._meta?.background) === 0;
            // an internal turn rooted in this dispatch acting after its turn_completed: not quiet either
            else if (pscope.quiet === true && !pscope.ids.has(msg.params?._meta?.promptId)) pscope.quiet = false;
            return false;
          }
          // P15 REOPENED (n4:23776): the engine's own idle notification is not the next turn's work: no retire, dropped on a reused process
          if (pscopeEngineIdle(msg, pscope.ids)) {
            // A split idle change belongs to the session, never to the new answer.
            if (beforeHandoff && proc) recordModelChange(proc, msg);
            if (!beforeHandoff && reused && support.interjection?.queueChanged.includes(msg.method)) fuigoWatch?.queueChanged(msg.params, sessionId);
            return reused;
          }
          // the same title frame (n4:25834) reaching this dispatch after its own prompt: dropped, the process stays fit
          if (!beforeHandoff && isExactTitleFrame(msg, sessionId)) return true;
          const isRequest = msg.id !== undefined;
          const meta = msg.params?._meta;
          // begun before the handoff: provably not this dispatch's work, so logged only (no denied row), like another id
          const unscoped = !beforeHandoff && !(meta && typeof meta === "object" && typeof meta.promptId === "string");
          if (proc && !proc.closing && proc.unfit === null) proc.unfit = "frame-stale-prompt";
          console.info(`acp frame-stale-prompt thread=${threadId} engine=${DRIVER_KIND} generation=${reused ? "reused" : "first"} kind=${isRequest ? "request" : "update"} method=${logMethodName(msg.method)} id=${beforeHandoff ? "before-handoff" : unscoped ? "missing" : "other"}`);
          appendNative(threadId, { dir: "out", source: SOURCE, msg: { acpPool: "frame-stale-prompt", method: logMethodName(msg.method), generation: reused ? "reused" : "first" } });
          // (2a) generation 1, before any handoff: handled as today on this cold process, which is never handed off (unfit)
          if (!reused) return false;
          if (isRequest) {
            NotModelRequest("ACP reply that cancels or denies a stale engine request on a reused process; no session/prompt is submitted", send(msg.method === "session/request_permission"
              ? { jsonrpc: "2.0", id: msg.id, result: { outcome: { outcome: "cancelled" } } }
              : { jsonrpc: "2.0", id: msg.id, error: { code: -32800, message: "request cancelled" } }));
            // A request this turn cannot tell from its own (no id, or null) is denied, and the owner sees it did not run
            // (the denied-tool row an owner Deny leaves); one carrying another dispatch's id is not the owner's work: log only.
            if (unscoped && !state.settled && !state.cancelRequested) {
              const itemId = `pscope-denied-${turnId}-${++noticeSeq}`;
              const title = typeof msg.params?.toolCall?.title === "string" ? msg.params.toolCall.title.slice(0, 200) : logMethodName(msg.method);
              emit({ ...base(threadId, turnId), type: "item.started", itemId, itemType: "tool", origin: "murage", title, toolKind: "notice" });
              emit({ ...base(threadId, turnId), type: "item.completed", itemId, itemType: "tool", ok: false });
            }
          }
          return true;
        };
        const handleNotification = async (msg: any) => {
          flushPendingStatus(msg.method);
          failureObservations.observe(msg, {
            source: SOURCE, sessionId, promptStartedAt,
            pendingPrompts: [...rpcPending.values()].filter(p => p.method === "session/prompt").length,
            promptSent: state.promptSent, settled: state.settled, cancelRequested: state.cancelRequested,
          });
          if (support.mcpReadyNotification && msg.method === support.mcpReadyNotification) {
            const readyId = msg.params?.sessionId;
            if (typeof readyId === "string" && readyId) {
              proc?.mcpReadySessions.add(readyId);
              if (readyId === sessionId) { wakeMcpList?.(); releaseMcpWait?.(); }
            }
            return;
          }
          if (support.mcpProgressNotification && msg.method === support.mcpProgressNotification) {
            if (proc) recordMcpProgress(proc, msg.params);
            if (msg.params?.sessionId === sessionId) releaseMcpWait?.();
            return;
          }
          if (support.modelsUpdateNotification && msg.method === support.modelsUpdateNotification) {
            if (proc) recordModelsUpdate(proc, msg.params);
            releaseModelsWait?.();
            return;
          }
          // Vendor side-channels (e.g. grok's `_x.ai/*`) are teed to the
          // native log but never normalized: the prompt result is the settle.
          // Fuigo and Grok Build (its upstream) send the same sub agent updates
          // The engine's echo of an interjection. Murage already recorded the
          // steered message when the owner sent it, so the echo only retires
          // the pending id; it never becomes a second user message.
          if (support.interjection?.echoes.includes(msg.method)) {
            const echoed = msg.params?.interjectionId;
            if (typeof echoed !== "string") return;
            // The echo only retires the id. It is sent when the steer is queued,
            // possibly mid-response, and that attempt can still fail and be
            // discarded, so it never commits text: the reply is split by
            // response instead (splitAtNewResponse).
            if (interjectionsUncertain.delete(echoed)) {
              // Reported uncertain (never queued again): Fuigo did take it.
              noteFallback("late_echo_confirmed", { interjectionId: echoed });
              if (!state.settled) {
                markAccepted();
                emit({ ...base(threadId, turnId), type: "steer.confirmed", interjectionId: echoed });
                fallbackChanged();
              }
              return;
            }
            if (interjectionsPending.delete(echoed)) markAccepted();
            interjectionEchoes.get(echoed)?.();
            // a newly accepted steer restarts the grace
            fallbackChanged();
            return;
          }
          if (support.interjection?.queueChanged.includes(msg.method)) {
            handleQueueChanged(msg.params);
            return;
          }
          // `_fuigo/session/update` is the replay carrier; its isReplay copies
          // are dropped like any other.
          if (msg.method === "_fuigo/session_notification" || msg.method === "_fuigo/session/update" || msg.method === "_x.ai/session_notification") {
            handleHelperUpdate(msg.params?.sessionId, msg.params?.update, msg.params?._meta?.isReplay === true, msg.params);
            return;
          }
          if (msg.method !== "session/update") {
            // NOLIMITS v1 (Astra r1 6): a vendor notification off the closed non-tool list may be a tool Murage never sees
            // NL-WIN-1018 D3b (Astra r5 High): only Murage's OWN mounts (agents, memory, browser) are trusted for a status frame, never a user-configured server
            const ownMountNames = [mounts.agents, mounts.memory, mounts.browser].filter((name): name is string => typeof name === "string");
            if (msg.method === "_fuigo/mcp/server_status" && !state.settled && !sessionId && typeof msg.params?.sessionId === "string"
              && acpConfigNotification(msg.method, msg.params, ownMountNames, msg.params.sessionId)) { pendingStatus.push(msg.params.sessionId); return; }
            if (msg.method === "_fuigo/sessions/changed" && !state.settled && !acpConfigNotification(msg.method, msg.params, ownMountNames, sessionId, cwd)) console.info(`acp config-reject thread=${threadId} method=_fuigo/sessions/changed ${sessionsChangedWhy(msg.params, sessionId, cwd)}`);
            if (msg.method === "_fuigo/mcp/server_status" && !state.settled && !acpConfigNotification(msg.method, msg.params, ownMountNames, sessionId)) console.info(`acp config-reject thread=${threadId} method=_fuigo/mcp/server_status ${mcpServerStatusWhy(msg.params, ownMountNames, sessionId)}`);
            if (!state.settled && !ACP_NON_TOOL_NOTIFICATIONS.has(String(msg.method)) && !acpConfigNotification(msg.method, msg.params, ownMountNames, sessionId, cwd)) { markAcpTurn("outside tool", `acp-notify:${logMethodName(msg.method)}`, msg.params); tripTool(); }
            return;
          }
          if (state.settled || state.cancelRequested || (state.stopRequested && stopWasAsked()) || (support.toolBudget && recoveryUsed && externalHalt())) return;
          const p = msg.params ?? {};
          const history = loadIssued && (!state.promptSent || p._meta?.isReplay === true);
          const updateKind = p.update?.sessionUpdate;
          // The engine changed its own mode (upstream eb0e20179): track it. A read-only turn whose engine left read-only refuses.
          // A mode update after the load reply is live even before the prompt (Astra df807d92d0): set_mode has already answered by then.
          if (updateKind === "current_mode_update" && p._meta?.isReplay !== true && !(loadIssued && !loadAnswered) && sessionId && p.sessionId === sessionId && typeof p.update?.currentModeId === "string") {
            postureModes = { ...postureModes, currentModeId: p.update.currentModeId };
            const readOnly = support.noSessionModes ? undefined : support.askStop?.sessionMode?.readOnly;
            if (readOnly && askStop() && askStopModeSessions.has(sessionId) && p.update.currentModeId !== readOnly) failPosture("acp-mode-changed");
          }
          const toolFrame = updateKind === "tool_call" || updateKind === "tool_call_update";
          if (toolFrame && !history && p.sessionId === sessionId) {
            const notificationProcess = proc;
            if (postureBarrier.changing) {
              if (p.update?.status === 'completed' || p.update?.status === 'failed') postureBarrier.boundary();
              return;
            }
            // A legacy retry may arrive while posture synchronization yields.
            // Commit text before its client tool row at ingress, before that
            // retry can discard the later, uncommitted part of the response.
            if (updateKind === "tool_call" && !retryDiscard && state.promptSent && !state.settled && !state.cancelRequested) flushAssistantText();
            // Keep already-acknowledged tool frames in wire order with text,
            // response boundaries and retry discards. Yield only when the
            // permission posture actually needs synchronization.
            try { if (!postureIdle || appliedPosture !== askStop()) await syncSessionPosture(sessionId); }
            catch { interrupt(); return; }
            if (notificationProcess !== proc || state.settled || state.cancelRequested) return;
          }
          if (!history && ((toolFrame && (!state.promptSent || p._meta?.isReplay === true)) ||
            (!toolFrame && !["agent_message_chunk", "agent_thought_chunk", "plan", "retry_state", "available_commands_update"].includes(updateKind) && p.update && Object.prototype.hasOwnProperty.call(p.update, "toolCallId")))) {
            tripTool();
            if (support.toolTripwire) return;
          }
          if (p.update?.sessionUpdate === "config_option_update" && p.sessionId === sessionId && p._meta?.isReplay !== true) {
            modelControls.receive(p.update);
            return;
          }
          // The engine's own "/" commands. Fuigo and Grok Build send the list
          // right after session/new, BEFORE the prompt, so this is read ahead
          // of the prompt gate below that drops every other pre-prompt
          // update. It is the current list, not history, so a session/load
          // replay's copy counts too. Only this turn's session speaks for it.
          if (p.update?.sessionUpdate === "available_commands_update") {
            if (typeof p.sessionId !== "string" || !sessionId || p.sessionId === sessionId) {
              if (support.steer && proc && p._meta?.isReplay !== true && p.sessionId === sessionId) {
                proc.steerSession = Array.isArray(p.update.availableCommands) && p.update.availableCommands.some((command: { name?: unknown }) => command?.name === "steer") ? sessionId! : undefined;
              }
              emit({ ...base(threadId, turnId), type: "engine.commands", commands: normalizeEngineCommands(p.update.availableCommands) });
            }
            return;
          }
          if (!state.promptSent || p._meta?.isReplay === true) {
            // NOLIMITS v1 (Astra r1 5): a tool frame before the prompt, or a replay copy, on a turn that loaded no session
            // is no history Murage can place: it marks. A loaded session's history is proven or marked by the server
            // (beginOutsideTurn: a resumed session with no v1 start record marks `earlier session`).
            const kind = p.update?.sessionUpdate;
            if (!state.settled && !loadIssued && (kind === "tool_call" || kind === "tool_call_update")) { earlyTool = true; markAcpTurn("outside tool", "acp-preprompt-tool", p); }
            return;
          }
          const u = p.update ?? {};
          if (p.sessionId === sessionId && u.sessionUpdate === "agent_message_chunk" && typeof u.content?.text === "string" && steering?.swallow(u.content.text)) return;
          if (["agent_message_chunk", "agent_thought_chunk", "plan", "tool_call", "tool_call_update"].includes(u.sessionUpdate)) modelOutput = true;
          if ((turn.permissionNow?.() ?? turn).noLimits === true) hermes = null;
          if (hermes && toolFrame) {
            if (state.settled) return;
            if (p.sessionId !== sessionId) { tripTool(); return; }
            try {
              if (u.sessionUpdate === "tool_call") hermes.onStart(0, u);
              else {
                hermes.onUpdate(0, u);
                // A permission completion is bookkeeping, never an execution chip.
                if (hermes.isPermissionCompletion(u.toolCallId)) return;
              }
            } catch { tripTool(); return; }
          }
          if (p.sessionId === sessionId && ["agent_message_chunk", "agent_thought_chunk", "tool_call", "tool_call_update"].includes(u.sessionUpdate)) quiet?.progress();
          turnTrace(threadId).once("first.update", { kind: String(u.sessionUpdate) });
          const displayUpdate = p.sessionId === sessionId ? filterUpdate?.(u) : undefined;
          switch (u.sessionUpdate) {
            case "agent_message_chunk": {
              if (displayUpdate === null) break;
              turnTrace(threadId).once("ttft");
              const content = displayUpdate?.content ?? u.content;
              const delta = content?.text;
              if (content?.type === "image" && typeof content.data === "string" && content.data) {
                flushAssistantText();
                state.producedItem = true; modelOutput = true;
                emit({
                  ...base(threadId, turnId),
                  type: "item.completed",
                  itemType: "assistant_image",
                  data: content.data,
                  alt: "Generated image",
                });
              } else if (typeof delta === "string" && delta) {
                const messageId = typeof u.messageId === "string" ? u.messageId : null;
                if (messageId === null || messageId !== state.textMessageId) state.messageText = "";
                if (support.resendsReasoningReply && messageId !== null && messageId === state.textMessageId
                    && isReasoningReplay(delta, state.messageText)) break;
                state.textMessageId = messageId;
                if (support.resendsReasoningReply) state.messageText = appendTurnText(state.messageText, delta);
                const startMs = p._meta?.streamStartMs ?? u._meta?.streamStartMs;
                splitAtNewResponse(startMs);
                if (liveBreak) { liveBreak = false; textItemId = randomUUID(); }
                state.text = appendTurnText(state.text, delta, () => {
                  try { acpOutsideHooks?.mark(threadId, "outside tool", "acp-reply-text-cut"); } catch { /* the server's mark failed: it fails closed on its side */ }
                });
                if (askStop() && askStopReply.length < 65_536) askStopReply += delta;
                lastReplyChunk = delta;
                recordSeg("text", delta, startMs);
                emit({ ...base(threadId, turnId), type: "content.delta", itemId: textItemId, streamKind: "assistant_text", delta });
              }
              break;
            }
            case "retry_state":
              onRetryState(u);
              break;
            case "agent_thought_chunk": {
              const delta = u.content?.text;
              // The fallback status line Fuigo sends after a retry_state is
              // not reasoning and never part of a discard: with retryDiscard it
              // is kept out of the reasoning stream (and the segments); 1.0.21
              // keeps showing it as before.
              if (retryDiscard && (p._meta?.["fuigo/retryStatus"] !== undefined || u._meta?.["fuigo/retryStatus"] !== undefined)) break;
              if (typeof delta === "string" && delta) {
                const startMs = p._meta?.streamStartMs ?? u._meta?.streamStartMs;
                splitAtNewResponse(startMs);
                recordSeg("reasoning", delta, startMs);
                emit({ ...base(threadId, turnId), type: "content.delta", streamKind: "reasoning_text", delta });
              }
              break;
            }
            case "plan": {
              // The protocol's structured to-do list. Every update carries the
              // whole list, so it is forwarded whole and never joins the answer.
              const entries = normalizeAgentPlan(u.entries);
              if (entries) emit({ ...base(threadId, turnId), type: "plan.updated", entries });
              break;
            }
            case "tool_call": {
              traceToolOpen(u.toolCallId);
              if (askStop()) noteAskStopTool(u);
              {
                const startMs = p._meta?.streamStartMs ?? u._meta?.streamStartMs;
                const backend = p._meta?.backend === true || u._meta?.backend === true;
                if (!deferAtToolRow(startMs, backend, u.toolCallId)) flushAssistantText();
                if (retryDiscard && backend && typeof startMs === "number" && typeof u.toolCallId === "string"
                  && u.status !== "completed" && u.status !== "failed") hostedRows.set(u.toolCallId, { startMs, epoch: streamEpoch });
              }
              trackRunningTool(runningTools, startedTools, u, "pending");
              // Engines that route every call through a wrapper ("use a tool")
              // put the real tool in the arguments. Name that, not the wrapper.
              const label = resolveToolLabel(u.title, u.rawInput);
              // `resolveToolLabel` shows a shell command in place of the tool
              // for any call that carries one, so its name cannot be used to
              // decide whether this tool is one of Murage's screen surfaces.
              // Keep the tool the engine actually named alongside it.
              const identity = resolveToolIdentity(u.title, u.rawInput);
              if (typeof u.toolCallId === "string") { toolNames.set(u.toolCallId, { label: label.name, identity }); toolRows.add(u.toolCallId); }
              // NOLIMITS v1 (Astra r1 2, 4): the call is judged on its protocol fields (raw title or the wrapped tool's
              // qualified name, rawInput, kind, stamp) before its chip, and those fields are kept for its updates
              {
                const call = judgedOnReceipt.get(u) ?? readToolFrame(u);
                if (!checkTool(u, call.facts, p.sessionId)) return;
                if (!call.judged) judgeAcpCall(call.facts, call.register === true, call.id);
              }
              if (displayUpdate === null) break;
              stepCalled({ threadId, turnId, itemId: u.toolCallId }, acpStepCall(u._meta?.["fuigo/tool"], u.rawInput));
              const kind = acpStepKind(u);
              emit({
                ...base(threadId, turnId),
                type: "item.started",
                itemType: "tool",
                origin: "engine",
                itemId: u.toolCallId,
                ...(kind ? { stepKind: kind } : {}),
                title: label.name,
                summary: label.summary,
                input: u.rawInput,
                toolKind: typeof u.kind === "string" ? u.kind : undefined,
                // Only the engine's own stamp is an identity; the proposal turn
                // treats any identity without its namespace as an unasked tool (R9-4).
                // The guard reads an unstamped execute kind as a shell call.
                ...(() => {
                  const stamp = u._meta?.["fuigo/tool"];
                  return stamp?.version === 1 && typeof stamp.namespace === "string" && typeof stamp.name === "string"
                    ? { toolIdentity: { namespace: stamp.namespace, name: stamp.name, ...(typeof stamp.kind === "string" ? { kind: stamp.kind } : {}) } }
                    : {};
                })(),
              });
              break;
            }
            case "tool_call_update": {
              // NOLIMITS v1 (Astra r1 2): an update that brings a kind, title, input or stamp is judged again on the merged
              // call; an update with no tool_call before it is judged as its own item
              {
                const call = judgedOnReceipt.get(u) ?? readToolFrame(u);
                if (!checkTool(u, call.facts, p.sessionId)) return;
                if (!call.judged && call.register !== null) judgeAcpCall(call.facts, true, call.id);
              }
              // a row a discard already closed as interrupted stays closed
              if (typeof u.toolCallId === "string" && interruptedRows.has(u.toolCallId)) break;
              const failedAtAsk = askStop() && noteAskStopTool(u);
              if (u.status === "completed" || u.status === "failed") hostedRows.delete(u.toolCallId);
              trackRunningTool(runningTools, startedTools, u);
              if (displayUpdate === null) {
                if (u.status === "completed" || u.status === "failed") toolNames.delete(u.toolCallId);
                break;
              }
              if (u.status === "completed" || u.status === "failed") {
                traceToolClose(u.toolCallId, u.status);
                // The reason a tool failed arrives with the result. It used to
                // go only into the model's context; the person who has to act
                // on it never saw it.
                const detail = u.status === "failed" ? redactSecretsInText(toolFailureText(u, redactToolErrorText) ?? "") || undefined : undefined;
                const cut = notRunStep(u, u.locations?.length ? u.locations : callFacts.get(u.toolCallId)?.locations);
                // cut off before the engine announced it: the step still needs its row
                if (cut.notRun && !toolRows.has(u.toolCallId)) { toolRows.add(u.toolCallId); emit({ ...base(threadId, turnId), type: "item.started", itemType: "tool", origin: "engine", itemId: u.toolCallId, title: resolveToolLabel(u.title, u.rawInput).name }); }
                state.producedItem = true; modelOutput = true;
                stepReturned({ threadId, turnId, itemId: u.toolCallId }, u.rawOutput ?? u.content);
                const saidNo = refusedCalls.delete(u.toolCallId);
                emit({
                  ...base(threadId, turnId),
                  type: "item.completed",
                  itemType: "tool",
                  itemId: u.toolCallId,
                  ok: u.status !== "failed",
                  result: u.rawOutput ?? u.content,
                  detail,
                  // some engines say what a call is only in an update after the start
                  ...((kind) => kind ? { stepKind: kind } : {})(acpStepKind(callFacts.get(u.toolCallId) ?? u)),
                  ...(saidNo ? { refused: "murage" as const, ...(u.status === "failed" ? { denied: true as const } : {}) }
                    : failedAtAsk ? { refused: "unknown" as const } : {}),
                  ...(u.status === "failed" ? cut : {}),
                });
                // Only the chip was ever read out of this update. An image in
                // the tool's output had no route at all: not the message, not
                // Files. ACP wraps each output part as {type:"content",…}, and
                // engines that pass the raw MCP result put it in `rawOutput`.
                const called = typeof u.toolCallId === "string" ? toolNames.get(u.toolCallId) : undefined;
                if (typeof u.toolCallId === "string") toolNames.delete(u.toolCallId);
                const facts = callFacts.get(u.toolCallId);
                const identity = resolveToolIdentity(facts?.title, facts?.rawInput);
                // A wrapper title alone says nothing about whether the result is a private frame.
                if (!called || !identity || /^use[ _-]*tool$/i.test(identity) || (called.identity && screenSurfaceTool(called.identity))) break;
                for (const image of extractMcpImages(u.content ?? u.rawOutput, identity)) {
                  emit({ ...base(threadId, turnId), type: "item.completed", itemType: "assistant_image", data: image.data, alt: called?.label });
                }
              }
              break;
            }
          }
        };

        /** FUIGO-NO-SILENT-HANG: a rule fired. The turn ends here with Fuigo's line, settle stops the engine, and the
         *  prompt's own rejection ("turn settled") is skipped by its catch. A stop already asked for wins. */
        const fireFuigoWatch = (rule: FuigoWatchRule, limits: FuigoWatchLimits) => {
          stopFuigoWatch();
          if (state.settled || turnHalted()) return;
          const answered = state.text.length > 0 || state.producedItem;
          const message = rule === "compact"
            ? `${ENGINE} was compacting the conversation for ${plainDuration(limits.compactMs)} without finishing. Try again in a moment.`
            : rule === "tool"
              ? `${ENGINE} had a tool running for ${plainDuration(limits.toolMs)} without a word, so the turn was stopped.`
              : answered
                ? `${ENGINE} went silent for ${plainDuration(limits.silentMs)}, so the turn was stopped. Try again in a moment.`
                : localServer ? localTimeoutLine(LOCAL_SERVER_KIND_LABELS[localServer.kind])
                : `${ENGINE} did not start answering within ${plainDuration(limits.silentMs)}. Flux Router may be out of reach. Try again in a moment.`;
          appendNative(threadId, { dir: "in", source: SOURCE, msg: { fuigoSilenceWatch: rule } });
          flushAssistantText();
          const eventBase = base(threadId, turnId);
          emit({ ...eventBase, type: "runtime.error", message, diagnostic: acpErrorDiagnostic(eventBase, lifecycle.generation) });
          settle(false, "no_first_response");
        };
        /** Armed once, at the prompt write; runs in every phase until settle, a fallback turn held after the prompt
         *  result included. A stop pauses it (the stop ends the turn); settle clears it. */
        const startFuigoWatch = () => {
          stopFuigoWatch();
          const limits = fuigoWatchLimits();
          const watch = new FuigoSilenceWatch(limits);
          fuigoWatch = watch;
          const timer = setInterval(() => {
            if (state.settled || fuigoWatch !== watch) { clearInterval(timer); return; }
            if (turnHalted()) return;
            const rule = watch.check({
              paused: asksOpen() > 0 || humanWaitOpen(threadId) || engineRequestsOpen.size > 0,
              toolsRunning: runningTools.size > 0,
            });
            if (rule) fireFuigoWatch(rule, limits);
          }, fuigoWatchTickMs(limits));
          timer.unref?.();
          fuigoWatchTimer = timer;
        };

        // Tool updates may await a native posture acknowledgement. Keep the
        // following text, retry boundaries and prompt result behind that work,
        // so a retry cannot discard text that preceded a tool still being read.
        // Configuration RPC replies and readiness signals remain independent:
        // the posture acknowledgement itself needs those replies to arrive.
        let streamNotifications: Promise<void> = Promise.resolve();
        const handleStdoutLine = (target: AcpProcess, msg: any, rawChars: number, beforeHandoff: boolean) => {
          // Reject a previous dispatch's work before the session fence or the Fuigo watcher can record it as current.
          if (reused && pscope.on && beforeHandoff && typeof msg.method === "string" && pscopeIntercepted(msg, true)) return;
          if (!fenceFrame(target, msg)) return;
          // Any engine work, request or native retry rules out resending, even if its output is later discarded.
          if (state.promptSent && msg.method) firstConnection = false;
          const intercepted = msg.method && pscope.on && pscopeIntercepted(msg);
          // A pre-prompt model_changed still invalidates the session pin, as does a promptless idle change.
          if (intercepted && typeof msg.params?._meta?.promptId === "string" &&
            (state.promptSent || msg.params.update?.sessionUpdate !== "model_changed")) return;
          target.stderr.answered();
          const change = recordModelChange(target, msg);
          if (change === "switched" || (change === "changed" && state.promptSent && !(pscope.on && pscopeEngineIdle(msg, pscope.ids)))) {
            const stopForSwitch = () => {
              if (target !== proc || turnHalted()) return;
              flushAssistantText();
              const eventBase = base(threadId, turnId);
              const model = turn.providerRoute?.model || turn.model || cliTurn.model;
              const message = model ? FUIGO_MODEL_STOP + redactSecretsInText(model.replace(/[\r\n]+/g, " ")) + "." : "Choose a model";
              emit({ ...eventBase, type: "runtime.error", message, diagnostic: acpErrorDiagnostic(eventBase, lifecycle.generation) });
              settle(false, "model_auto_switched");
            };
            // Drain earlier chunks in wire order, but stop an opening fallback before its reply can start a prompt.
            if (state.promptSent) streamNotifications = streamNotifications.then(stopForSwitch);
            else stopForSwitch();
            return;
          }
          const logged = nativeLogMessage(msg);
          appendNative(threadId, { dir: "in", source: SOURCE, msg: logged }, logged === msg ? { rawChars } : undefined);
          if (intercepted) return;
          // after the native log, which keeps the frame as the engine sent it
          acpRestampFrame(msg, support.toolStamp);
          // q1024-memtruth row 4: marked on disk (compaction-marks.ts); the next prompt carries the recovery line until a turn carrying it ends ok
          // q1026-rulesfresh: the stack rode a message the compaction may have summarized away, so the next turn sends it again
          if (fuigoCompactionCompleted(msg, sessionId)) { markCompacted(threadId); stackCompacted = true; systemDelivered.delete(`${threadId}\0${sessionId}`); }
          // Any inbound line proves the child is alive and making progress, so
          // every idle deadline restarts. Only total silence trips one.
          for (const pending of rpcPending.values()) pending.armIdle();
          if (fuigoWatch) {
            if (msg.id !== undefined && msg.method) engineRequestsOpen.add(String(msg.id));
            else if (msg.id === undefined && typeof msg.method === "string") {
              if (support.interjection?.queueChanged.includes(msg.method)) fuigoWatch.queueChanged(msg.params, sessionId);
              else fuigoWatch.frame(classifyFuigoFrame(msg, sessionId));
            }
          }
          // MAIN-RULING D5 (n4:24026), self-review r47 H1: the echo of a set this turn made before its prompt (classification not on
          // yet) still answers that set, so no unread set is left to vouch for a later promptless update
          if (!pscope.on && proc && msg.id === undefined && msg.method === "session/update" && msg.params?.update?.sessionUpdate === "config_option_update") pscopeStatusChecks(proc, mounts.servers, sessionId).configEcho?.(msg.params.update);
          if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
            // MAIN-RULING n4:24407 term (2): a set the engine refused vouches for nothing
            if (msg.error !== undefined && proc) { const refused = proc.configSent.findIndex(set => set.rpcId === msg.id); if (refused >= 0) proc.configSent.splice(refused, 1); }
            const pend = rpcPending.get(msg.id);
            if (!pend && msg.error) {
              // No pending request matches: never attach a method to it.
              lifecycle.record("rpc_rejected", lifecycleRejection(msg.error, msg.id));
            }
            if (pend) {
              if (pend.method === "session/prompt" && turn.fuigoBusyContext && DRIVER_KIND === "fuigoAgent") resultClock = fuigoBusyClock();
              if (pend.timer) clearTimeout(pend.timer);
              if (pend.idleTimer) clearTimeout(pend.idleTimer);
              const finishResponse = () => {
              // Earlier diagnostic notifications still belong to this prompt
              // while its wire-ordered notification queue is being drained.
              rpcPending.delete(msg.id);
              if (pend.timer) clearTimeout(pend.timer);
              if (pend.idleTimer) clearTimeout(pend.idleTimer);
              if (msg.error) {
                const observedKind=pend.method==="session/prompt"&&!state.settled&&!state.cancelRequested?failureObservations.kind():undefined;
                lifecycle.record("rpc_rejected", {...lifecycleRejection(msg.error, msg.id, pend.method),...(observedKind?{observedKind}:{})});
                // Fuigo's 401/403 is Flux's only when this turn really went to Flux (a Fuigo pick can route elsewhere).
                const ownedByFlux = support.displayName === "Fuigo" && fluxRoutedTurn;
                const error = new Error(acpRpcErrorMessage(msg.error, ownedByFlux));
                Object.assign(error, { code: msg.error.code, data: msg.error.data, refusal: msg.error, acpMethod: pend.method, acpRpcId:msg.id });
                if (acpIsFluxRefusal(msg.error, ownedByFlux)) Object.assign(error, { fluxRefusal: true });
                if (pend.method === "session/prompt" && !state.settled && !state.cancelRequested) {
                  Object.assign(error, { fuigoFailureObservation: failureObservations.details(),fuigoObservedKind:observedKind });
                }
                if (pend.method === "session/prompt") void streamNotifications.then(() => pend.reject(error));
                else pend.reject(error);
              } else {
                if (pend.method === "session/prompt") void streamNotifications.then(() => pend.resolve(msg.result));
                else pend.resolve(msg.result);
              }
              };
              // Complete the text stream before its terminal prompt response.
              // A load/new response likewise must not turn replay frames into
              // live output by advancing the session ahead of queued history.
              if (["session/prompt", "session/load", "session/new"].includes(pend.method)) {
                // The process fence runs before this turn's async queue. Stage
                // the new owner on the wire so a following frame from the same
                // stdout write reaches that queue. openAcpSession retains the
                // prior owner and rolls it back if the session check refuses.
                if (pend.method === "session/new" && !msg.error && typeof msg.result?.sessionId === "string" && proc) {
                  proc.owner.sessionId = msg.result.sessionId;
                }
                // Responses are barriers too: later notifications must observe
                // their binding/model state only after earlier replay has run.
                streamNotifications = streamNotifications.then(finishResponse);
              } else finishResponse();
            }
          } else if (msg.id !== undefined && msg.method) {
            // nativecrash ACD: a fenced refusal that escapes every request handler is claimed here (the turn's one refusal, or a join);
            // anything else keeps today's path (rethrown unchanged).
            handleServerRequest(msg).catch(error => { if (!acpFenced(error, "acp.dispatch", proc, { requestId: msg.id, method: msg.method })) throw error; });
          } else if (msg.method) {
            // Observe diagnostics at receipt, while the originating prompt is
            // still pending, even when its stream update has to wait.
            failureObservations.observe(msg, {
              source: SOURCE, sessionId, promptStartedAt,
              pendingPrompts: [...rpcPending.values()].filter(p => p.method === "session/prompt").length,
              promptSent: state.promptSent, settled: state.settled, cancelRequested: state.cancelRequested,
            });
            const update = msg.params?.update?.sessionUpdate;
            const sessionControl = update === "config_option_update" || update === "available_commands_update";
            const control = msg.method === support.mcpReadyNotification || msg.method === support.mcpProgressNotification
              || msg.method === support.modelsUpdateNotification || sessionControl;
            const stream = !control && ["session/update", "_fuigo/session_notification", "_fuigo/session/update", "_x.ai/session_notification"].includes(msg.method);
            // Session controls must observe a preceding new/load response's
            // binding and model snapshot, even when both share a stdout read.
            // Readiness signals and configuration RPC replies stay independent
            // so a queued tool's posture acknowledgement can still complete.
            if (stream || sessionControl) {
              const notificationProcess = proc;
              const history = loadIssued && (!state.promptSent || msg.params?._meta?.isReplay === true);
              judgeOnReceipt(msg);
              // A terminal tool frame releases a posture restart even when an
              // earlier queued frame is waiting for that restart to finish.
              if (!history && postureBarrier.changing && msg.params?.sessionId === sessionId && (update === "tool_call" || update === "tool_call_update")) {
                if (msg.params.update.status === "completed" || msg.params.update.status === "failed") postureBarrier.boundary();
                return;
              }
              streamNotifications = streamNotifications.then(async () => {
                if (notificationProcess === proc) await handleNotification(msg);
              }).catch(() => { interrupt(); });
            } else void handleNotification(msg);
          }
        };

        /** All Murage-authored engine notices share the same provenance and settlement guard. */
        const emitNotice = (title: string, itemId = `engine-notice-${turnId}-${++noticeSeq}`) => {
          if (state.settled || state.cancelRequested) return;
          emit({ ...base(threadId, turnId), type: "item.started", itemId, itemType: "tool", origin: "murage", title, toolKind: "notice" });
          emit({ ...base(threadId, turnId), type: "item.completed", itemId, itemType: "tool", ok: true });
        };

        /** Plug this turn into a process: its output, its stderr and its
         * exit are this turn's until the turn settles and parks or stops it. */
        const attachHooks = (target: AcpProcess) => {
        // Transfer synchronously before hooks can settle or close the process.
        for (const path of pendingCatalogs) target.catalogPaths.add(path);
        pendingCatalogs.clear();
        untrackPendingCatalogs();
        // Only what the process writes from here on may explain this turn's exit.
        target.stderr.mark();
        target.owner.hooks = {
        line: (msg, rawChars, beforeHandoff) => handleStdoutLine(target, msg, rawChars, beforeHandoff),
        notice: emitNotice,
        stderr: (text) => {
          if (!state.settled && !state.cancelRequested && !state.stopRequested) quiet?.feed(text);
          else quiet?.stop();
          const remaining = STDERR_DIAGNOSTIC_CHARS - stderrDiagnostic.length;
          stderrDiagnostic += text.slice(0, Math.max(0, remaining));
          if (text.length > remaining) stderrDiagnosticTruncated = true;
        },
        error: (e) => {
          if (restartingPosture && restartFailed) { restartFailed(e); return; }
          if (!spawned) lifecycle.record("spawn_failed", { errno: errnoCategory(e) });
          if (stopWasAsked()) { settleHalted(); return; } // G14: a reset or Stop before the prompt, or an asked Stop after it, ends the turn as the stopped receipt, never spawn_error
          emit({ ...base(threadId, turnId), type: "runtime.error", ...describeSpawnFailure(e, config.cli), ...(promptWrites === 0 ? { nothingSent: true as const } : {}) });
          // S4 power: a launch the block could not cover wrote no prompt (turn-attribution.ts notWritten).
          if ((e as NodeJS.ErrnoException).code === HOST_POWER_CODE) if (!engineWriteOccurred) turn.notWritten?.();
          settle(false, "spawn_error");
        },
        close: (code, signal) => {
          if (restartingPosture && restartFailed) {
            const error = new Error('posture replacement closed');
            for (const pending of rpcPending.values()) { if(pending.timer) clearTimeout(pending.timer); if(pending.idleTimer) clearTimeout(pending.idleTimer); pending.reject(postureRestartSignal); }
            rpcPending.clear(); restartFailed(error); return;
          }
          // Redact before splitting records, so a credential crossing a chunk
          // boundary is not exposed. A capped partial final line is omitted.
          const captured = capturedEngineStderr();
          const diagnostic = redactSecretsInText(stripVTControlCharacters(captured));
          // the sink allowlist writes no stderr text: one record with its size
          if (diagnostic.length) appendNative(threadId, { dir: "in", source: `${SOURCE}.stderr`, msg: { type: "engine_stderr", turnId, processGeneration: lifecycle.generation, chars: diagnostic.length } });
          if (stderrDiagnosticTruncated) appendNative(threadId, { dir: "in", source: `${SOURCE}.stderr`, msg: { type: "engine_stderr_truncated", turnId, limitChars: STDERR_DIAGNOSTIC_CHARS } });
          // Observed before settle() clears pending RPC state. A close with no
          // earlier stop_requested is unsolicited; its initiator stays unknown.
          lifecycle.record("closed", {
            code,
            signal,
            pid: target.child.pid ?? null,
            pendingMethods: [...rpcPending.values()].map((pending) => pending.method),
            pendingCount: rpcPending.size,
            settled: state.settled,
            cancelRequested: state.cancelRequested,
            promptSent: state.promptSent,
          });
          if (!state.settled) {
            if (stopWasAsked()) {
              if (!mcpGateDeciding) settle(true, "cancelled");
              stderrDiagnostic = "";
              return;
            }
            // A fallback hold ends here unfinished: the engine-exit failure below.
            if (helpers.holding && !fallback.holding && !fallback.accepted && interjectionsPending.size === 0) {
              flushAssistantText();
              // Astra r6: a held helper turn whose engine retry was cancelled for a Flux refusal ends as that refusal.
              if (state.fluxRefusal && !state.cancelRequested && !state.stopRequested) { finishFluxRefusal(); stderrDiagnostic = ""; return; }
              settle(true, null);
              stderrDiagnostic = "";
              return;
            }
            // Engine stderr is engine-controlled text like `error.data` and
            // the JSON-RPC `error.message`, and it lands in the same two
            // places: the card and messages.db. So it is sanitised by the
            // same function — controls and bidi out, credential-bearing
            // locators and secrets removed, one line, inside the
            // transcript's own length — and quoted from its END, which is
            // where a crash's fatal line is.
            // S4 power (design sections 2 and 8): bwrap or sandbox-exec refused before the engine ran; nothing was delivered.
            if (hostPowerRefused(target.child)) {
              if (!state.promptSent && powerRetries < SEATBELT_LAUNCH_ATTEMPTS && (turn.permissionNow?.() ?? turn).noLimits === true && noLimitsPowerRetry(powerSession, target.child.pid)) {
                powerRetryPending = true;
                for (const pending of rpcPending.values()) {
                  if (pending.timer) clearTimeout(pending.timer);
                  if (pending.idleTimer) clearTimeout(pending.idleTimer);
                  pending.reject(powerRetrySignal);
                }
                rpcPending.clear();
                return;
              }
              emit({ ...base(threadId, turnId), type: "runtime.error", message: hostPowerMessage() });
              if (!engineWriteOccurred) turn.notWritten?.();
              settle(false, "exit_before_result");
              stderrDiagnostic = "";
              return;
            }
            // OpenCode quotes only its closed categories, never its stderr.
            const detail = DRIVER_KIND === "opencodeGo" ? acpEngineExitStderrText(captured) : target.stderr.lastWords();
            const closed = support.exitNote?.(captured) ?? engineClosedLine(ENGINE, code, undefined, detail || undefined, promptWrites > 0);
            const leftStep = startedTools.size > 0;
            if (leftStep) leftSteps.add(leftStepKey(turn));
            state.engineEnded = true;
            engineCloseFailure = {
              message: leftStep ? `${closed}${/[.!?]$/.test(closed) ? "" : "."} ${LEFT_STEP_LINE}` : closed,
              ...(promptWrites === 0 ? { nothingSent: true as const } : {}),
            };
            settle(false, "exit_before_result");
          }
          stderrDiagnostic = "";
        },
        };
        };

        const interrupt = (trigger?: "stop") => {
          if (state.settled) return settlement;
          state.cancelRequested = true;
          mountRelay?.retire();
          if (mountRelay) void mountRelay.finish();
          quiet?.stop();
          // A turn still waiting for MCP readiness has sent no prompt: the
          // waiter wakes and settles it as cancelled at once.
          releaseMcpWait?.();
          releaseTrustHold?.();
          releaseCardHolds();
          releaseModelsWait?.();
          // Check for a prior refusal without running the prompt fence against the generation this interrupt is closing.
          if (handedBack && !state.promptSent && turn.beforePrepare) {
            try { turn.beforePrepare("teardown"); } catch { return settle(false, "submission_refused"); }
          }
          if (!child) {
            // Nothing spawned yet: the turn is waiting on its folder-trust
            // card. Stop settles it as cancelled at once (the card is closed
            // by settle as a system non-answer); there is no process to wait for.
            lifecycle.record("stop_requested", { reason: "user_cancel", pid: null, settled: false, cancelRequested: true, promptSent: false });
            return settle(true, "cancelled", "user_cancel");
          }
          if (sessionId) {
            lifecycle.record("stop_requested", {
              reason: "unspecified",
              pid: child.pid ?? null,
              settled: false,
              cancelRequested: true,
              promptSent: state.promptSent,
            });
            // Cancellation is fixed teardown control, not a consuming release
            // from the stopped turn (whose binding may already be revoked).
            const params = DRIVER_KIND === "fuigoAgent" && trigger === "stop" ? { sessionId, _meta: { cancelTrigger: "stop" } } : { sessionId };
            if (proc) NotModelRequest("ACP cancellation control", writeTo(threadId, proc, { jsonrpc: "2.0", method: "session/cancel", params }));
            if (helpers.holding || fallback.holding) return settle(true, "cancelled", "user_cancel");
          } else stop("unspecified");
          // U24 design R4: the cancel grace is armed once, on the first Stop. A repeat re-sends session/cancel (above) and
          // leaves the timer, so the kill goes out ACP_CANCEL_GRACE_MS after the first Stop whatever follows.
          if (interruptTimer) return settlement;
          interruptTimer = setTimeout(() => settle(true, "cancelled", "cancel_timeout"), ACP_CANCEL_GRACE_MS);
          interruptTimer.unref?.();
          return settlement;
        };
        /** configureSession's bounded wait for the engine's model catalog announcement (AcpSupport.modelsUpdateNotification). One
         *  status chip shows only while it waits; one that already arrived on this process answers at once. */
        const awaitModelsUpdate = (ms: number, title: string, accept: (update: { ids: string[] | null }) => boolean = () => true): Promise<{ ids: string[] | null } | null | "aborted"> => {
          const latest = () => (proc?.modelsUpdate ? { ids: proc.modelsUpdate.ids ? [...proc.modelsUpdate.ids] : null } : null);
          const arrived = () => {
            const got = latest();
            if (got && accept(got)) return got;
            const pick = proc?.catalogPick;
            const earlier = pick?.listed ? { ids: [pick.id] } : null;
            return earlier && accept(earlier) ? earlier : null;
          };
          // A stop or the turn's end outranks an announcement already recorded: nothing is pinned again after either.
          if (turnHalted()) return Promise.resolve("aborted");
          const now = arrived();
          if (now) return Promise.resolve(now);
          return new Promise((resolve) => {
            const itemId = `models-wait-${turnId}`;
            const finish = (outcome: { ids: string[] | null } | null | "aborted") => {
              if (releaseModelsWait !== release) return;
              releaseModelsWait = null;
              clearTimeout(timer);
              emit({ ...base(threadId, turnId), type: "item.completed", itemId, itemType: "tool", ok: outcome !== null && outcome !== "aborted" });
              // A listener of that event may have stopped the turn.
              resolve(turnHalted() ? "aborted" : outcome);
            };
            const release = () => {
              if (turnHalted()) return finish("aborted");
              const got = arrived();
              if (got) finish(got);
            };
            releaseModelsWait = release;
            const timer = setTimeout(() => finish(null), ms);
            timer.unref?.();
            // After the hook and the timer: a listener of this event may stop the turn, and a stop reaches the wait through the hook.
            emit({ ...base(threadId, turnId), type: "item.started", itemId, itemType: "tool", origin: "murage", title });
            release();
          });
        };
        const awaitMcpReady = (id: string, ownMounts: number, needsAllSettled: boolean, boundMs: number | undefined,
          listed: () => "ready" | "timeout" | null, proof: "list" | "markers" | "any") =>
          new Promise<"ready" | "own_ready" | "timeout" | "aborted">((resolve) => {
            const ready = proc?.mcpReadySessions ?? new Set<string>();
            // Murage's own mounts are up when the engine's connected count
            // reaches them. The count is not per server, so an external
            // server that connects first can satisfy it early; the cost of
            // that is the old behaviour (the model is told a server is still
            // connecting), never a hang.
            // A connector turn (Composio mounted) never takes this early release:
            // the progress count has no server names, so another mount or a
            // plugin connecting first would release the turn before Composio
            // listed its tools. The engine's all-settled notification and the
            // bridge's own marker (named, below) are the signals that cover
            // Composio; the wait is bounded by the full bound, with no retry.
            const ownUp = () => !needsAllSettled && (proc?.mcpProgress.get(id)?.connected ?? 0) >= ownMounts;
            // The direct signal (mcp-listed.ts): every one of Murage's own servers
            // has answered the engine's tools/list, by name, so it holds for a
            // connector turn too. When those are all the mounts, all have settled.
            const ownListed = () => mcpListedPaths.length > 0 && mcpListedPaths.every((path) => mcpMarkerReady(path));
            if (state.settled || state.cancelRequested) return resolve("aborted");
            // A notification, anonymous count or backend marker can precede registration in the session's tool list.
            const outcomeNow = () => {
              const result = listed();
              if (proof === "list" && result === "ready" && !ready.has(id) && ownUp()) return "own_ready";
              if (result || proof === "list") return result;
              if (proof === "markers") return gateListed() ? "ready" : null;
              return ready.has(id) || gateListed() ? "ready" : ownListed() || ownUp() ? "own_ready" : null;
            };
            let timer: ReturnType<typeof setTimeout> | undefined;
            let listedPoll: ReturnType<typeof setInterval> | undefined;
            const finish = (outcome: "ready" | "own_ready" | "timeout" | "aborted") => {
              if (releaseMcpWait !== release) return;
              releaseMcpWait = null;
              clearTimeout(timer);
              clearInterval(listedPoll);
              resolve(outcome);
            };
            // Called on every readiness/progress notification and on abort.
            const startedWaiting = Date.now();
            let short = false;
            const release = () => {
              const now = outcomeNow();
              if (now) return finish(now);
              if (state.settled || state.cancelRequested) return finish("aborted");
              // First progress report after a full-length arm: tighten.
              if (!needsAllSettled && !short && proc?.mcpProgress.has(id)) {
                short = true;
                clearTimeout(timer);
                timer = setTimeout(() => finish("timeout"), Math.max(0, Math.min(boundMs ?? Infinity, mcpOwnReadyWaitMs()) - (Date.now() - startedWaiting)));
                timer.unref?.();
              }
            };
            releaseMcpWait = release;
            // With no progress report the engine may be a build that sends
            // none, so the full bound applies; once it reports, the short one.
            const arm = () => {
              short = !needsAllSettled && !!proc?.mcpProgress.has(id);
              const ms = boundMs !== undefined ? Math.min(boundMs, short ? mcpOwnReadyWaitMs() : mcpReadyWaitMs()) : short ? mcpOwnReadyWaitMs() : mcpReadyWaitMs();
              timer = setTimeout(() => finish("timeout"), ms);
              timer.unref?.();
            };
            const now = outcomeNow();
            if (now) return finish(now);
            arm();
            if (proof !== "list" && (mcpListedPaths.length || gateNames().length)) {
              listedPoll = setInterval(() => { if (ownListed() || gateListed()) release(); }, MCP_LISTED_POLL_MS);
              listedPoll.unref?.();
            }
          });

        const steering = support.steer ? acpTurnSteering({
          running: () => !turnHalted() && state.promptSent && !!sessionId && proc?.steerSession === sessionId,
          send: (text, beforeWrite) => registerBusyloopRequestSite(fluxRouteFor(requestUrl), request("session/prompt", { sessionId, prompt: [{ type: "text", text }], ...(pscope.on ? promptMetaOf() : {}) }, undefined, acpPromptIdleTimeoutMs(), undefined, undefined, undefined, beforeWrite, true)),
        }) : undefined;
        const interjectAckMs = (): number => envOr("MURAGE_FUIGO_INTERJECT_ACK_MS", 15_000);
        const interject = async (text: string, beforeWrite?: () => void, givenId?: string): Promise<SteerDelivery> => {
          text = addedWords(text);
          if (interjectUnsupported || turnHalted()) return "rejected";
          if (!beforeWrite) return "rejected";
          // A line sent while the engine is still starting (turn.started is out, the prompt is not yet) waits for the prompt, bounded,
          // as the Claude path waits for its init (steerBusyDesk, STEER_READY_WAIT_MS 8 s, which closes the fence first): rejecting here queued it behind the whole turn (18 s on 1.0.23).
          if (!state.promptSent || !sessionId) {
            const readyBy = Date.now() + envOr("MURAGE_FUIGO_INTERJECT_READY_MS", 7_500);
            while ((!state.promptSent || !sessionId) && !turnHalted() && Date.now() < readyBy) await new Promise<void>((resolve) => { const t = setTimeout(resolve, 20); t.unref?.(); });
            if (interjectUnsupported || turnHalted() || !state.promptSent || !sessionId) return "rejected";
          }
          // The steer's submission fence (the same full-session check every
          // adapter write runs): no await separates it from the
          // `_fuigo/interject` write below. A refusal writes nothing and the
          // caller runs the line as its own turn.
          try { beforeWrite?.(); } catch (error) {
            if ((error as { code?: string })?.code === "MEMORY_CONTEXT_REVOKED") throw error;
            return "rejected";
          }
          const interjectionId = givenId && givenId.length > 0 ? givenId : newId();
          interjectionsPending.add(interjectionId);
          // Delivered once EITHER the response says queued OR Fuigo echoes the
          // id, whichever comes first, within one 15 s budget (P2).
          const ackMs = interjectAckMs();
          let timer: ReturnType<typeof setTimeout> | undefined;
          const echoed = new Promise<{ kind: "echo" }>((resolve) => {
            interjectionEchoes.set(interjectionId, () => resolve({ kind: "echo" }));
          });
          const deadline = new Promise<{ kind: "timeout" }>((resolve) => {
            timer = setTimeout(() => resolve({ kind: "timeout" }), ackMs);
            timer.unref?.();
          });
          const response = NotModelRequest("ACP interjection control", request(support.interjection!.method, { sessionId, text, interjectionId }, ackMs, undefined, undefined, undefined, undefined, beforeWrite)).then(
            (res: any) => ({ kind: "response" as const, res }),
            (error: unknown) => ({ kind: "error" as const, error }),
          );
          // Every resolution changes what a held turn waits on; an acceptance
          // restarts its grace.
          const accepted = (): SteerDelivery => {
            interjectionsPending.delete(interjectionId);
            markAccepted();
            fallbackChanged();
            return "delivered";
          };
          const rejected = (): SteerDelivery => {
            interjectionsPending.delete(interjectionId);
            fallbackChanged();
            return "rejected";
          };
          try {
            const first = await Promise.race([echoed, response, deadline]);
            if (first.kind === "echo") return accepted();
            if (first.kind === "response") {
              // Fuigo 1.0.21 double-wraps extension results ({result:{status}}); accept the flat shape too.
              return (first.res?.result?.status ?? first.res?.status) === "queued" ? accepted() : rejected();
            }
            if (first.kind === "error") {
              const e = first.error as { code?: unknown; message?: unknown; acpRpcId?: unknown };
              if (e?.code === -32601 || /method not found/i.test(String(e?.message ?? ""))) {
                interjectUnsupported = true;
                return rejected();
              }
              // A JSON-RPC error is Fuigo's own answer: not taken.
              if (e?.acpRpcId !== undefined) return rejected();
              // A lost or timed-out request is uncertain: the echo still decides.
              const late = await Promise.race([echoed, deadline]);
              if (late.kind === "echo") return accepted();
            }
            // Neither within the budget: uncertain. Fuigo may still take it, so
            // the caller must not queue a copy; a late echo confirms it.
            interjectionsPending.delete(interjectionId);
            interjectionsUncertain.add(interjectionId);
            noteFallback("ack_timeout", { interjectionId, ackMs });
            fallbackChanged();
            return "uncertain";
          } finally {
            if (timer) clearTimeout(timer);
            interjectionEchoes.delete(interjectionId);
          }
        };

        let started = false;
        // Rule 74a..d: the engine is handed the finished F12 map as its explicit env: the owner's captured toolchain environment, the
        // same credential, routing and guard strips this driver applies to its own, the driver's names, the pins last. A command's
        // environment is checked when its card opens, once per (generation, shell, cwd, map), and every permission request reports it.
        // The engine file is the one the version probe above ran (probeCliVersionForTurn, on this env: Murage's own PATH, or
        // the PATH a driver set itself, the bundled engine's folder first), so lastCliVersion, which feeds spawnArgs,
        // fluxHeaderGate and applyMountEnv, describes the process that runs. The handed map's PATH (the owner's captured
        // shell PATH) stays the child's own and could find another, older build first (1.0.3 gate; isolation-cache.ts
        // engineLaunchFile).
        fence.check("finishTurnEnv"); // G10
        support.finishTurnEnv?.(env);
        const launchPath = { PATH: env.PATH };
        // The file the version probe above ran (support.launchExecutable on this same driver env), fixed before the handed map
        // replaces env.
        const launchTarget = launchCliFor(env);
        const phoneHome = releaseIsolatedHome ? env.FUIGO_HOME : undefined;
        const phoneUsesFlux = (map: NodeJS.ProcessEnv, pick: string, file: string) =>
          phoneDefault && support.phoneUsesFlux?.(map, pick, turn, { file, home: phoneHome });
        let samePlanContext = true;
        {
          const driverNames = driverNamesOf(env);
          if (DRIVER_KIND === "fuigoAgent") {
            if (cliTurn.model) driverNames.FUIGO_DEFAULT_MODEL = cliTurn.model;
            // Merge with the captured shell below, before extras can overwrite a larger owner limit.
            deleteEnvNames(driverNames, ["FUIGO_MAX_MCP_OUTPUT_BYTES"]);
          }
          // a PATH the driver set itself (the bundled engine's folder first, a browser mount's own) is the driver's name, kept
          if (typeof env.PATH === "string" && env.PATH !== augmentedPath()) driverNames.PATH = env.PATH;
          const handed = await handedEngineEnv({
            cwd,
            strip: (map) => {
              if (phoneDefault && ownerSettings(map)) phoneDefault = false;
              const out = stripShell(map, env);
              if (DRIVER_KIND === "fuigoAgent") {
                deleteEnvNames(out, ["FUIGO_MAX_MCP_OUTPUT_BYTES"]);
                out.FUIGO_MAX_MCP_OUTPUT_BYTES = fuigoMcpOutputBytes({
                  cwd, model: turn.providerRoute ? null : cliTurn.model,
                  contextWindow: turn.providerRoute ? turn.providerRoute.contextWindow
                    : injected && localServer ? cachedHostContext(localServer, injected.model)?.contextWindow
                    : models.options.find(row => row.id === turn.model)?.contextWindow,
                }, map, input.environment);
              }
              const kept: Record<string, string> = {};
              for (const [name, value] of Object.entries(out)) if (typeof value === "string") kept[name] = value;
              return kept;
            },
            extra: driverNames,
          }, env); // a Cloud home hands the pins on top of this turn's cloudTurnEnvironment map (its bot marker included)
          // A short plan reply cannot prove account identity across different launch settings.
          if (DRIVER_KIND === "fuigoAgent" && !turn.providerRoute && fuigoSignInOf(resolvedModel)) {
            const now = (await accountOf()).env, list = listed ?? now;
            for (const name of new Set([...Object.keys(env), ...Object.keys(handed.env), ...Object.keys(list)])) {
              if (!/^(HOME|USERPROFILE|FUIGO_HOME|FUIGO_.*_PATH)$/.test(process.platform === "win32" ? name.toUpperCase() : name)) continue;
              const value = envValueOf(env, name);
              if (value !== envValueOf(handed.env, name) || envValueOf(list, name) !== envValueOf(now, name) || (value && !isAbsolute(value))) samePlanContext = false;
            }
          }
          handed.env = await fenced(() => wipeGuardTurnEnvironment({
            turn, turnId, env: handed.env, signal: approvalDeliveryStop.signal,
            isLive: () => !state.settled && !state.cancelRequested && !state.stopRequested && fence.live(),
            subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
            askWipe: (request, signal) => askExecWipe({
              provider: DRIVER_KIND,
              emit, register: (id, finish) => { asks.set(id, { finish }); },
              remove: id => { asks.delete(id); },
              confirm: id => { answerTransport.confirm(threadId, id, Promise.resolve(true)); },
              canAllow: (id, input) => answerTransport.guardRelease(threadId, id,
                () => guardEngineRelease({ threadId, turnId, requestId: id, providerInstanceId: instanceId }, input)),
            }, threadId, turnId, () => !externalHalt(), request, signal),
          })) as Record<string, string>;
          for (const name of Object.keys(env)) delete env[name];
          Object.assign(env, handed.env);
          handedEnv = handed;
        }
        // The owner's terminal can supply a model host absent from Murage's
        // initial map. Judge the environment the child will actually receive.
        const finalFluxReach = !support.effectiveDestination && !turn.providerRoute ? acpFluxReach(support, env, config) : "elsewhere";
        // An unconfigured Flux integration must not disable bring-your-own
        // ACP commands. A known Flux host still needs the header carrier;
        // with a Murage Flux key, an unknown custom destination does too.
        const customWithoutFlux = support.driverKind === "customAcp" && finalFluxReach === "unknown" && !fluxKey();
        if (!support.effectiveDestination && !turn.providerRoute && finalFluxReach !== "elsewhere" && !customWithoutFlux) {
          // c22: the env the engine will get makes the host Flux after the connector left the relay: back on the relay, never Flux env beside it
          keepRelay();
          const fluxMemory = fluxTurnDecision(turn);
          const refusal = fluxHeaderRefusal(support.driverKind, fluxMemory) ?? (!support.applyFluxMemory ? FLUX_HEADER_REFUSAL : null);
          if (refusal) throw new Error(refusal);
          if (support.fluxHeaderGate) {
            forgetStaleCliVersion(env);
            if (!lastCliVersion) await fenced(() => probeCliVersionForTurn(env));
            const gated = support.fluxHeaderGate(lastCliVersion, fluxMemory, { providerRoute: false });
            if (gated) throw new Error(gated);
          }
          if (!fluxHeadersApplied) support.applyFluxMemory?.(env, { decision: fluxMemory, providerRoute: undefined, model: turn.model });
          Object.assign(handedEnv.env, env);
        }
        if (support.effectiveDestination && effectiveMemory) {
          fence.check("destination");
          if (destinationProbes.has(threadId)) throw new Error("a turn is already running on this thread");
          const controller = new AbortController();
          const settled = support.effectiveDestination({ env, cwd, cli: engineLaunchFile(launchTarget, launchPath),
            signal: controller.signal, model: resolvedModel ?? turn.model, cliVersion: lastCliVersion,
            memoryOff: true });
          destinationProbes.set(threadId, { controller, settled, fence });
          try { effectiveAnswer = await settled; }
          finally { if (destinationProbes.get(threadId)?.fence === fence) destinationProbes.delete(threadId); }
          fence.check("destination-done");
          const result = fluxDestination(effectiveAnswer, "flux");
          if ("urls" in effectiveAnswer && !turn.providerRoute) {
            // The probe lists provider defaults before model overrides. Keep
            // the most specific URL for both policy and the eventual prompt.
            requestUrl = effectiveAnswer.urls.filter((url): url is string => typeof url === "string" && url !== "").at(-1) ?? requestUrl;
          }
          fluxRoutedTurn = fluxRouteFor(requestUrl).routed;
          if (result === "refuse-alias") throw new DestinationRefusal(FLUX_DESTINATION_ALIAS_REFUSAL);
          if (result === "refuse-unknown") throw new DestinationRefusal(fluxDestinationUnknownRefusal(effectiveAnswer.failureVersion));
          if (!cliTurn.model && effectiveAnswer.model && !turn.resumeCursor) cliTurn = { ...cliTurn, model: effectiveAnswer.model };
          if (result === "connector") {
            const refusal = fluxHeaderRefusal(support.driverKind, effectiveMemory)
              ?? (!support.applyFluxMemory ? FLUX_HEADER_REFUSAL : null)
              ?? support.fluxHeaderGate?.(lastCliVersion, effectiveMemory, { providerRoute: Boolean(turn.providerRoute) });
            if (refusal) throw new Error(refusal);
            support.applyFluxMemory?.(env, { decision: effectiveMemory, providerRoute: turn.providerRoute, model: cliTurn.model });
            Object.assign(handedEnv!.env, env);
            effectiveHeaders = true;
            logFluxMemoryHeaders(support.driverKind, effectiveMemory);
          }
        }
        turn.onPaidBy?.((support.launchOnRoute ? support.launchOnRoute(env, cwd, turn)
          : providerBinding || effectiveHeaders || finalFluxReach === "flux" || skipSubscriptionAuthForLocalInject(turn.model)) ? "given" : "unknown");
        // FUIGO-SCOPE: every session/new and session/load of this turn carries the engine's session `_meta` (read from
        // the finished env), and every answer is checked before anything is prompted.
        const sessionParams = <T extends object>(params: T): T => {
          const requested = (params as { mcpServers?: typeof mcpServers }).mcpServers;
          if (boundMounted && requested) params = { ...params, mcpServers: requested.filter(server => !mountRelay?.mountUnavailable(server.name)).map(server => {
            const native = nativeMcpServers.find(entry => entry.name === server.name);
            if (!native) return refuseDirect(turn, "6364");
            return native;
          }) };
          if (support.mcpServersFromLaunch) params = { ...params, mcpServers: [] };
          const sessionServers = (params as { mcpServers?: typeof mcpServers }).mcpServers;
          if (support.sessionMcpServers && sessionServers) params = { ...params, mcpServers: support.sessionMcpServers(sessionServers) };
          // An explicit model requires a live catalog. Auto can use the checked launch default during an outage.
          const meta = DRIVER_KIND === "fuigoAgent" && cliTurn.model && cliTurn.model !== "flux-auto"
            ? { ...support.sessionMeta?.(env), modelId: cliTurn.model }
            : support.sessionMeta?.(env);
          return meta ? { ...params, _meta: { ...((params as { _meta?: Record<string, unknown> })._meta ?? {}), ...meta } } : params;
        };
        let sessionSetupRetried = false;
        /** A successful open binds its ID before the next stdout frame; policy failures roll it back. */
        const openSession = (method: "session/new" | "session/load", params: object, timeoutMs: number, strict = false): Promise<any> => {
          if (method === "session/new" && commandCursor !== null) throw new CommandNeedsSession();
          // A7 applies even on single-use engines. Scope is known after initialize, before we hand over the mounts.
          if (mountRelay && (pscope.on || pscopeEligible(proc))) mountRelay.scopeCalls(
            (_promptId, origin) => !state.settled && typeof origin === "string" && pscope.ids.has(origin),
            () => { if (proc && !proc.closing && proc.unfit === null) proc.unfit = "mount-stale-prompt"; });
          sessionOpenedNew = method === "session/new" ? true : method === "session/load" ? false : sessionOpenedNew;
          if (proc && DRIVER_KIND === "fuigoAgent") proc.loadingSession = method === "session/load" ? { id: (params as { sessionId: string }).sessionId, switches: 0 } : undefined;
          const open = () => openAcpSession({
            method, params, sessionId: () => sessionId, bind: id => { sessionId = id; },
            owner: proc?.owner,
            request: receive => NotModelRequest("ACP initialization, session configuration, cancellation, filesystem or permission response; no session/prompt is submitted", request(method === "session/load" && support.resumeMethod === "resume" ? "session/resume" : method, sessionParams(params), timeoutMs, undefined, undefined, undefined, receive)),
            receive: result => modelControls.receive(result, true),
            check: async result => {
              if (result || strict) support.checkSession?.(result || {}, env, method, cliTurn.model);
              if (memoryAliasSilent && !memoryAliasFresh && await memoryNameMayBeDeclared(cwd, env)) {
                memoryAliasSilent = false;
                try { fuigoMemoryAliasFor(threadId, { fresh: true }); } catch { /* the silent allow is already off; the next turn's first check rotates */ }
              }
              if (method === "session/load" && effectiveAnswer && !turn.model) {
                const destination = fluxDestination(effectiveAnswer.forModel?.((Array.isArray(result?.configOptions) ? result.configOptions : []).find((option: any) => option?.id === (support.selectModel?.configId ?? "model"))?.currentValue ?? result?.models?.currentModelId, true) ?? { unknown: "session model" }, "flux");
                if (destination === "refuse-alias") throw new DestinationRefusal(FLUX_DESTINATION_ALIAS_REFUSAL);
                if (destination === "refuse-unknown" || (destination === "connector" && !effectiveHeaders)) throw new DestinationRefusal(FLUX_DESTINATION_UNKNOWN_REFUSAL);
              }
            },
            policyFailure: error => fuigoResume ? fuigoResume.wrap(error, method) : support.policyFailure?.(error),
          });
          const opened = open();
          if (!turn.retrySessionSetup || method !== "session/new") return opened;
          return opened.catch((error: unknown) => {
            const rpc = error as { acpMethod?: unknown; code?: unknown; data?: unknown; fluxRefusal?: unknown } | null;
            if (sessionSetupRetried || rpc?.acpMethod !== method
              || rpc.code !== -32000 || rpc.data !== undefined || rpc.fluxRefusal || state.fluxRefusal
              || sessionId !== null || turnHalted() || promptWrites !== 0 || engineWriteOccurred || modelOutput || state.producedItem
              || !turn.beforePrepare) throw error;
            const message = error instanceof Error ? error.message : "";
            if (support.classifyError?.(error) || acpRefusal(registerBusyloopPayloadSite("classify", undefined), rpc.code, message)) throw error;
            turn.beforePrepare();
            sessionSetupRetried = true;
            return open();
          });
        };
        const rethrowPolicyFailure = (error: unknown): void => {
          if (error instanceof DestinationRefusal) throw error;
          const failure = support.policyFailure?.(error);
          if (failure) throw failure;
        };
        /** support.hostComputerAskedByMurage: the engine runs Murage's `computer`
         *  mount unasked, so the host-computer route asks here before each call
         *  reaches the computer, with the tool's exact name and arguments. The
         *  card is the one a stamped MCP call on this turn's own mount gets;
         *  a deny or the turn ending (asks are cancelled) stops it; like every card it waits for the owner. */
        const askHostAction = async (call: { name: string; arguments?: unknown }, signal?: AbortSignal): Promise<"allow" | "deny"> => {
          try { await syncSessionPosture(sessionId); } catch { return "deny"; }
          return new Promise((resolveAsk) => {
          if (signal?.aborted || state.settled || state.cancelRequested || !controlsHost || !/^[A-Za-z0-9_.-]{1,128}$/.test(call.name)) return resolveAsk("deny");
          const requestId = newId();
          const finish: AcpAskFinish = (behavior, source = "user") => {
            if(behavior==='allow'&&(turn.permissionNow?.()??turn).noLimits===true&&!answerTransport.guardRelease(threadId,requestId,()=>guardEngineRelease({threadId,turnId,requestId,providerInstanceId:instanceId},call.arguments??{})))return false;
            if (!asks.delete(requestId)) return false;
            fallbackChanged();
            traceClose("permission.wait", requestId, behavior);
            signal?.removeEventListener("abort", withdrawn);
            const allow = behavior === "allow";
            // In-process host-action receipt: resolveAsk hands the decision to its waiting mount.
            answerTransport.confirm(threadId, requestId, Promise.resolve(true));
            resolveAsk(allow ? "allow" : "deny");
            emit({ ...base(threadId, turnId), type: "request.resolved", requestId, behavior: allow ? "allow" : "deny", source: allow || behavior === "deny" ? source : "system", approvalScope: "local-computer" });
            return true;
          };
          // the engine withdrew the call (its proxy request closed): the card closes, nothing runs
          const withdrawn = () => { finish("cancel", "system"); };
          signal?.addEventListener("abort", withdrawn, { once: true });
          traceOpen("permission.wait", requestId);
          asks.set(requestId, { finish });
          const tool = `mcp__computer__${call.name}`;
          const input = call.arguments ?? {};
          const toolInput = boundedToolInput(input);
          emit({
            ...base(threadId, turnId),
            type: "request.opened",
            requestId,
            requestType: "permission",
            tool,
            summary: approvalSummary(call.name),
            ...(toolInput ? { toolInput } : {}),
            approvalScope: "local-computer",
            // Murage's own service names the call: the tool it was sent, on the mount it serves
            toolIdentity: { namespace: "mcp", name: `computer__${call.name}` },
            mcpMounts: acpMountRecords(turn, mcpServers, ownedMemoryAlias ?? "murage-memory"),
            toolEngine: "acp" as const,
            toolCall: { name: tool, input },
          });
        });
        };
        const start = () => {
          if (started) return;
          started = true;
          fence.handOff();
          fencedTurns.delete(threadId);
          active.set(threadId, { stop, interrupt, askStop: () => { state.stopAsked = true; }, turnId, asks, onPostureChange, ...(support.hostComputerAskedByMurage && controlsHost ? { askHostAction } : {}), ...(support.interjection ? { interject } : {}), ...(steering ? { steer: (words: string, beforeWrite?: () => void) => steering.steer(addedWords(words), beforeWrite) } : {}) });
          emit({ ...base(threadId, turnId), type: "turn.started" });
        };

        /** Spawn the engine under the folder-trust decision and run the
         * handshake. A synchronous spawn failure throws to the caller, as it
         * always did for a turn that needs no card. */
        const launch = (trusted: boolean) => {
        if (automaticConfiguration && !trustEpochLive()) throw new FolderSettingsChangedBeforeStart();
        const startupTrust = trusted && !automaticConfiguration;
        fence.check("launch"); // L0
        if (turn.sessionReset === true) support.onSessionReset?.(turn);
        // The pool terms (see the pool notes below), taken before the launch sees mcpServers.
        const integrations = turn.integrations;
        // MAIN-RULING n4:22545: name the first refused term without logging turn data.
        // Browser reuse still requires a mounted prompt-scoped turn and the release hook (n4:21286 (5)).
        const poolRefusal =
          turn.verifyFluxAuto ? "fresh-flux-route"
          // kept only for the owner's turn under a readable authority; its automatic answers carry their basis (trustBasis)
          : automaticConfiguration && !folderTrustOwnerNow(launchTrustAuthority) ? "automatic-configuration"
          // H261 D5 B4: a private home made for this turn can never be taken again (MAIN-RULING warm-active-only)
          : forgottenTrustHome ? "forgotten-trust-home"
          : idleHeld !== 0 ? "idle-held"
          : !poolingEnabled(support.driverKind) ? (process.env.MURAGE_ACP_POOL === "1" ? "pool-platform-disabled" : "pool-disabled")
          : process.platform === "win32" && !scopedFuigoRequested ? "windows-mounted"
          : support.pooledSessions !== true ? "driver-pool-disabled"
          : providerBinding ? "provider-binding"
          : support.driverKind === "grokAgent" ? "grok-resume"
          : fuigoResume && fuigoResume.preflight() !== "load" ? "resume-not-load"
          : turnConfig.fullAuto ? "full-auto"
          : integrations?.computer || integrations?.localComputer ? "computer-mounted"
          : integrations?.browser ? mountedReuseRefusal() ?? (turn.releaseBrowserClaim === undefined ? "browser-release-hook-missing" : null)
          : null;
        // c22 s3: a connector passes through only to a turn that pools; any pool term that fails keeps the relay
        if (poolRefusal !== null) keepRelay();
        // An engine that reads its tools from its launch file starts once the relay stands: the file then names the relay's servers.
        const startsOnRelay = boundMounted && support.mcpServersFromLaunch === true;
        if (!startsOnRelay) mcpLaunch.release = support.prepareMcpLaunch?.(env, { threadId, mcpServers }) || undefined;
        const launchContext: NonNullable<Parameters<AcpSupport["spawnArgs"]>[2]> = { requestedModel: turn.model, folderTrusted: startupTrust, env, cliVersion: lastCliVersion, mcpServerNames: mcpServers.map(server => server.name) };
        const nativePermission = turn.permissionNow?.() ?? turn;
        cliTurn = { ...cliTurn, askLevel: nativePermission.askLevel, routeAsks: nativePermission.routeAsks,
          stopLine: nativePermission.stopLine, noLimits: nativePermission.noLimits };
        let argv = startsOnRelay ? [] : support.spawnArgs(turnConfig, cliTurn, launchContext);
        hookCanon = launchContext.hookCanon;
        if (hookCanon) ownHookCanon(hookCanon, { engine: ENGINE, revoke: () => { hookRevoked = true; }, stop: stopHookRepair });
        // The spawn contract (see the pool notes): everything that decides
        // which process a turn gets. The model, effort, permission mode and
        // `--trust` all ride argv; the environment is the child's exact env,
        // held only as a digest.
        // Never pooled: a provider-routed turn (its home is removed when its
        // child closes), Grok (its resume binding waits on that close), a
        // bypass-permissions instance, and a turn holding a computer or a
        // browser. An engine can leave background work running after
        // `end_turn` (Fuigo's background tasks and subagents); while the
        // process is idle, every permission request it sends is refused and
        // the process closed, but a bypass-permissions engine sends none, and
        // the computer and browser claims are released when the turn ends.
        // `!mounted`: WARM W1 F8 retire-before-handoff; the `warm.s2r` flag never lifts it (ACP reuse is design-1022-grokwarm's, C1-C6)
        const mountedRefusal = mounted ? mountedReuseRefusal() : null;
        const reuseRefusal = poolRefusal ?? mountedRefusal;
        poolable = reuseRefusal === null;
        if (support.driverKind === "fuigoAgent" && reuseRefusal !== null) console.info(`acp pool-refused reason=${reuseRefusal}`);
        // The folder-trust record is in it too, whole: the engine caches its
        // trust verdict per workspace for the life of the process (Fuigo
        // `agent/folder_trust.rs`), so a change Murage can see (the owner's
        // decision, the sources the scan found, a grant added to or revoked
        // from the user's own trusted_folders.toml) must reach a new process.
        // S4 power (design sections 2 and 7): Fuigo is not under the block on Mac and Linux (it does not nest with a command
        // sandbox there); every other ACP engine is, and Windows covers them all. A spawn under the block puts the constant in the digest.
        const hostPowerOptions = { posixHostPower: support.driverKind !== "fuigoAgent",
          noLimits: (turn.permissionNow?.() ?? turn).noLimits === true, powerSession, ownerTurn: turn.hostPowerOwnerTurn === true };
        // A private launch home has a new path for every message: what it holds decides the process, not where it is.
        // So has the wipe guard's file: adoption arms the kept one for this message. PATH says whether the process has a guard at all.
        const contractEnv = () => ({ ...env, ...(privateHomeIdentity !== undefined && env.FUIGO_HOME === privateHome ? { FUIGO_HOME: privateHomeIdentity } : {}),
          MURAGE_WIPE_GUARD: undefined });
        const computeProcessContract = () => poolable
          ? digest([config.cli, launchTarget, argv, cwd, contractEnv(), support.folderTrust ? folderTrustPoolIdentity(turn.folderTrust) : null, launchFolderFiles, { noLimits: hostPowerOptions.noLimits },
            ...(trustGeneration === 2 ? [{ folderTrustGeneration: 2 }] : []),
            ...(engineWrapsHostPower(hostPowerOptions) ? [{ hostPower: 1 }] : []),
            ...(support.spawnFingerprint ? [support.spawnFingerprint(env, config)] : []),
            ...acpMcpSpawnFingerprint(support, mcpServers),
            // c22 s3 step 2: an owner pass-through process is taken only by the same owner with the same connector set
            ...(ownerPass ? [{ ownerPass: turn.warmIdentity, servers: mcpServers }] : []),
            // P15: a mounted process is taken only by the same owner with the same mount set (names and launches; never the
            // per-turn tokens, nor the per-turn memory alias, which every turn mints afresh)
            ...(mounted ? [{ mountedOwner: turn.warmIdentity, mounts: mcpServers.map(server => [server.name === ownedMemoryAlias ? "murage-memory" : server.name, server.command, server.args]) }] : [])])
          : null;
        contractKey = computeProcessContract();
        // `sessionReset` outranks the cursor (contracts.ts, #1562): the
        // rebuilt history is already in the prompt, and resuming the old
        // native session under it would hand the engine both branches.
        const resumeId = turn.sessionReset !== true && typeof turn.resumeCursor === "string" ? turn.resumeCursor : null;

        // Each spawn gets its own argv: the cold spawn at launch uses the argv computed above (nothing between that and the spawn changes env or
        // mcpServers), and every other spawn (budget replace, rotated catalogs, whatever process the turn started on) recomputes it.
        const spawnFresh = (recompute: boolean) => {
          // H261 D5 B4b: every physical start, the first from launch and every replacement, reads the Forget again. A gate built before
          // the Forget (a warm-on-intent, a replacement inside a running turn) is refused; a gate built with `forgotten` runs privately.
          if (support.folderTrust === true && turn.folderTrust && turn.folderTrust.forgotten !== true && turn.folderTrust.forgottenNow?.() === true)
            throw new FolderSettingsChangedBeforeStart();
          if (recompute) argv = support.spawnArgs(turnConfig, cliTurn, { requestedModel: turn.model, folderTrusted: startupTrust, env, cliVersion: lastCliVersion, mcpServerNames: mcpServers.map(server => server.name) });
          contractKey = computeProcessContract();
          if (turn.prewarm) turn.launchFence?.(resumeId);
          spawned = false;
          lifecycle.record("spawn_requested");
          const { spawnedChild, captureHome, phoneFluxFile } = (() => {
            try {
              const launchCli = engineLaunchFile(launchTarget, launchPath);
              // 175-3: the one merge site of a driver's spawn-only secrets. The
              // object is built here and handed to the child; nothing keeps it.
              const spawnEnv = support.secretEnv ? { ...env, ...support.secretEnv(env, config) } : env;
              if (turn.verifyFluxAuto && (turn.providerRoute || cliTurn.model !== "flux-auto" || !turn.verifyFluxAuto(spawnEnv, cwd)))
                throw new Error("Fuigo is not ready to use Flux. Your message was not sent.");
              // Keep the tap's spelling of the inherited home for its snapshot join.
              const captureHome = DRIVER_KIND === "fuigoAgent" && trustCaptureOn()
                ? freshFuigoHome?.path ?? (envValueOf(spawnEnv, "FUIGO_HOME")
                  || join(envValueOf(spawnEnv, process.platform === "win32" ? "USERPROFILE" : "HOME") || homedir(), ".fuigo"))
                : null;
              const phoneFluxFile = cliTurn.model && phoneUsesFlux(spawnEnv, cliTurn.model, launchCli) ? launchCli : undefined;
              if (DRIVER_KIND === "fuigoAgent") {
                const home = fuigoChildHome(spawnEnv, cwd), made = providerBinding || releaseIsolatedHome || isFuigoNoLimitsScope(home);
                ensureFuigoAgentId(home, made ? fuigoOwnerHome(input.environment, cwd) : undefined);
              }
              fence.check("spawn"); // G8: argv and env are locals, nothing between this check and spawnCli
              const spawnedChild = spawnCli(launchCli, argv, {
                cwd,
                env: spawnEnv,
                stdio: ["pipe", "pipe", "pipe"],
              }, engineJob(hostPowerOptions), undefined, { threadId, processStarting: turn.processStarting });
              return { spawnedChild, captureHome, phoneFluxFile };
            } catch (error) {
              lifecycle.record("spawn_failed", { errno: errnoCategory(error) });
              throw error;
            }
          })();
          child = spawnedChild;
          if (hostPowerOptions.noLimits) {
            const title = takeNoLimitsPowerFallbackNotice(powerSession);
            if (title) {
              const itemId = `power-fallback-${turnId}`;
              emit({ ...base(threadId, turnId), type: "item.started", itemId, itemType: "tool", origin: "murage", toolKind: "notice", title });
              emit({ ...base(threadId, turnId), type: "item.completed", itemId, itemType: "tool", ok: true });
            }
          }
          spawnedChild.once("spawn", () => {
            spawned = true;
            lifecycle.record("spawned", { pid: spawnedChild.pid ?? null });
          });
          teardown = trackTurnChild(threadId, turnId, spawnedChild);
          const release = mcpLaunch.release;
          teardown.onClosed(() => release?.());
          proc = openProcess(threadId, spawnedChild, contractKey, support.scopeKind ? { kind: support.scopeKind, bot: turn.warmIdentity?.botId ?? null } : null, captureHome);
          if (DRIVER_KIND === "fuigoAgent" && cliTurn.model) proc.catalogPick = { id: cliTurn.model, listed: false, phoneFluxFile };
          proc.hookCanon = hookCanon;
          if (poolable && env.MURAGE_WIPE_GUARD) proc.wipeGuard = keepWipeGuard(threadId, turnId) ?? null;
          const childCanon = hookCanon;
          spawnedChild.once("exit", () => releaseHookCanon(childCanon));
          reused = false;
          attachHooks(proc);
        };

        // Adopt the thread's idle process only when nothing that matters
        // changed and the turn continues exactly the session it holds; any
        // other idle process is closed, never reused.
        const idle = pool.get(threadId);
        // The ACP spare serves any thread: with none of its own, this thread takes a
        // compatible idle process (same spawn contract) another thread parked, and loads
        // its own session on it. An incompatible spare is closed, and a fresh one spawned.
        let crossThread = false;
        let donor: AcpProcess | null = null;
        // Only with MURAGE_ACP_CROSS_THREAD_SPARE=1, and only to load this thread's own
        // session (a new session always gets a fresh process). Otherwise another
        // thread's spare is left to the shared pool's one-spare limit, never adopted.
        if (!idle && poolable && !scopedFuigoRequested && crossThreadSpareEnabled() && resumeId !== null) {
          for (const [otherThread, other] of [...pool]) {
            if (otherThread === threadId) continue;
            // its previous session must be settled: no turn running on it, no engine request open
            const settledOwner = other.owner.hooks === null && other.openRequests.size === 0;
            if (!settledOwner) continue; // never moved: this turn spawns fresh
            const compatible = !donor && !other.dead && !other.closing && other.contractKey === contractKey
              && other.parkVerified === other.parkGen && other.unfit === null
              && !pastWarmMaxAge(spawnedAtOf(other.child))
              && other.child.exitCode === null && other.child.signalCode === null && osProcessAlive(other.child.pid);
            if (compatible) { donor = other; pool.delete(otherThread); crossThread = true; }
            else closeProcess(otherThread, other, other.contractKey !== contractKey ? "contract_changed"
              : pastWarmMaxAge(spawnedAtOf(other.child)) ? "max-age" : "replaced");
          }
        }
        if (idle || donor) {
          const taken = (idle ?? donor)!;
          if (idle) pool.delete(threadId);
          // Leaves the shared pool now, not when its turn settles: a pooled engine
          // that is running a turn must never be evicted as an idle spare.
          warmPool.release(taken);
          if (taken.idleTimer) clearTimeout(taken.idleTimer);
          taken.idleTimer = null;
          stopTreeSweep(taken);
          // older than the warm max age: recycled here, at a turn boundary
          const aged = !crossThread && pastWarmMaxAge(spawnedAtOf(taken.child));
          // The bridge filed that the engine was handed only the stand-in tool list
          // and engines like this one list once: start a fresh mount (same session, resumed).
          const mountRefs = mcpServers.flatMap((server) => {
            const ref = isConnectedAppsServer(server.name) ? connectorMountRefOfEnv(Object.fromEntries(server.env.map((entry) => [entry.name, entry.value])), threadId) : null;
            return ref ? [ref] : [];
          });
          const mountStale = !crossThread && anyMountIncomplete(mountRefs);
          const armKeptGuard = (kept: KeptGuard | null) => { try { armKeptWipeGuard(kept, threadId, turnId, env.MURAGE_WIPE_GUARD); return true; } catch { return false; } };
          if (mountStale && !turn.prewarm) clearMountsIncomplete(mountRefs);
          // H261 D5 B4b at adoption too: a gate built before a Forget never takes a process that loaded the forgotten folder's grant
          const staleForgotten = support.folderTrust === true && turn.folderTrust?.forgotten !== true && turn.folderTrust?.forgottenNow?.() === true;
          // an automatic folder answer never outlives what it was based on
          const trustMoved = taken.trustBasis !== null && taken.trustBasis !== trustBasis();
          const adopt = staleForgotten || trustMoved || taken.browserRelease !== null ? false : crossThread
            ? true
            : !mountStale && poolable && !taken.dead && !taken.closing && taken.contractKey === contractKey
              && taken.parkVerified === taken.parkGen && taken.unfit === null
              && taken.child.exitCode === null && taken.child.signalCode === null && osProcessAlive(taken.child.pid)
              && (!scopedFuigoRequested || (pscopeEligible(taken) && wasActive && turn.warmIdentity?.audience !== "non-owner"))
              // P15 / MAIN-RULING n4:20700 (2) 'no settle receipt = no park': a mounted turn never takes a process while any earlier
              // relay of this bot has an unconfirmed stop (its mount children may still run); it starts its own engine
              && !(boundMounted && relayHeld(turn))
              && turn.sessionReset !== true && resumeId !== null && resumeId === taken.sessionId && !aged;
          // A guard that cannot be put where the kept process looks: this message starts its own process, as a first one does.
          const guarded = adopt && (taken.wipeGuard === undefined || armKeptGuard(taken.wipeGuard));
          if (adopt && guarded) {
            const idle = taken;
            // C3: a turn that mounts nothing cannot adopt the kept shims; they close now, as at park before C2
            if (!boundMounted) { idle.keptRelay?.closeKept(); idle.keptRelay = undefined; }
            proc = idle;
            child = idle.child;
            spawned = true;
            reused = true;
            // design-1022-grokwarm r2 B3 (2b): from adoption on, no frame of this process acts unless it is this dispatch's
            if (pscopeEligible(idle)) pscope.on = true;
            // NOLIMITS 1.0.18 (Astra acct5 r1 H2): the adopted process was started with this env (the pool key holds its
            // digest), so its PATH is noted for this thread as a spawn's is
            noteEnginePath(threadId, enginePathFromEnv(env));
            // Ownership moves from the pool to this turn: its close is now
            // the turn's to observe (and a reset while it runs does not wait
            // on a process the turn is still using).
            idle.poolTeardown?.detach();
            poolTeardowns.handedBack(idle.key);
            idle.poolTeardown = null;
            teardown = trackTurnChild(threadId, turnId, idle.child);
            // Rebind ownership in one step: from here every frame is checked against
            // this thread, and the previous owner's session is foreign.
            // A moved process is pinned to the session it will load before session/load
            // goes out, and from now on refuses every frame that does not name it.
            if (crossThread && idle.sessionId) idle.retiredSessions.add(idle.sessionId);
            if (crossThread) idle.transferred = true;
            if (hookCanon !== idle.hookCanon) releaseHookCanon(hookCanon);
            hookCanon = idle.hookCanon;
            if (hookCanon) ownHookCanon(hookCanon, { engine: ENGINE, revoke: () => { hookRevoked = true; }, stop: stopHookRepair });
            idle.owner = { threadId, sessionId: crossThread ? resumeId : idle.sessionId, hooks: null };
            if (!idle.keptRelay) attachHooks(idle);
            appendNative(threadId, { dir: "out", source: SOURCE, msg: { acpPool: "reuse", ...(crossThread ? { crossThread: true } : {}) } });
          } else {
            closeProcess(threadId, taken, turn.sessionReset === true ? "session_reset"
              : taken.contractKey !== contractKey ? "contract_changed" : trustMoved ? "folder-trust-changed" : !guarded && adopt ? "guard-not-armed" : aged ? "max-age" : mountStale ? "mount_incomplete" : "session_changed");
          }
        }
        // Rule 3b's primary route: the reply goes out before the first prompt, so
        // a process-only grant lands in that prompt. Only a new process asks, and
        // Fuigo does not ask at all for a folder its own store already answers.
        const armTrustHold = () => {
          const holdKey = turn.folderTrust?.key;
          const gate = turn.folderTrust;
          if (trustHold || reused || turn.prewarm || !holdKey || !gate) return;
          const arm = () => {
            trustHold = new Promise<void>((resolve) => {
              const release = () => {
                if (releaseTrustHold === release) {
                  if (trustHoldBound) clearTimeout(trustHoldBound);
                  releaseTrustHold = null; trustHoldBound = null;
                }
                resolve();
              };
              releaseTrustHold = release;
            });
          };
          if (automaticConfiguration) { if (automaticChoice(holdKey, "configAndCommands").outcome === "trust") arm(); return; }
          // Fuigo does not ask for a folder its own store answers, and a stored
          // no-pick is answered without a card.
          if (gate.upstreamTrusted || gate.storedNoPick) return;
          const unseededRejects = (!gate.snapshot || gate.snapshot.rejectCount > 0) && !declinesSeeded;
          // Match Rule 3's reply guard so a decline elsewhere never delays the first prompt.
          if (gate.snapshot?.trusts(holdKey) === true && (declinesSeeded || gate.snapshot.hasDescendantDecline(holdKey) === false)
            && !(support.folderTrustProcessReply?.(lastCliVersion) === true && gate.noCardPickKeys?.includes(holdKey) === true)) return;
          const processReply = support.folderTrustProcessReply?.(lastCliVersion) === true;
          const deskGate = gate.managedDesk;
          // The desk rule's reply lands before the first prompt, as rule 3b's does.
          // Armed only when the desk rule will answer with no card; every other
          // desk turn falls through to the attended card hold below.
          if (trustGeneration === 2 && deskGate && deskGate.desk === holdKey && (processReply || freshHomeThisTurn)
            && !(!declinesSeeded && (!gate.snapshot || gate.snapshot.hasDescendantDecline(holdKey)))) {
            arm();
            return;
          }
          // Rule 3b, when no desk rule can come first.
          const deskMayRefuse = Boolean(deskGate) && (processReply || freshHomeThisTurn);
          if (!deskMayRefuse && gate.noCardPickKeys?.includes(holdKey) === true && !unseededRejects) {
            // the primary route replies before the first prompt; 1.0.37 replies reject with no card
            if (processReply) arm();
            return;
          }
          {
            // Rule 5's card hold (decl ruling C). Fuigo asks about 0.1 to 0.3 s
            // after session/new, which is usually after the first prompt has
            // gone, so an attended card would open on a running turn and close
            // when it finished. When nothing Murage knows answers this folder,
            // the first prompt waits up to FOLDER_TRUST_HOLD_MS for the request;
            // a card opened in that wait then holds it until it is answered,
            // skipped or stopped. No request in that time: the prompt goes, and
            // a later request takes the late path as before. Generation 2,
            // attended turns only. A recorded decision does not skip it: rule 5
            // can still card on it, and a reply with no card ends the wait at once.
            if (trustGeneration !== 2 || turn.unattendedAskNote) return;
            // Rule 2 answers a stored "no" with no card.
            if (gate.snapshot?.rejectFor(holdKey, launchRealCwd)) return;
            arm();
          }
        };
        if (!proc && !startsOnRelay) { spawnFresh(false); if (automaticConfiguration && turn.prewarm) markFolderTrustUnfit("folder-trust-undecided"); armTrustHold(); }
        if (turn.prewarm) prewarmChildren.set(threadId, { child: () => child, fence });
        start();
        turnTrace(threadId).mark("engine.acquire", { cold: !reused, pooling: poolingEnabled(support.driverKind), poolable, reason: reuseRefusal ?? undefined });
        const logMountedDispatch = () => console.info(`acp dispatch thread=${threadId} process=${reused ? "reused reason=unchanged" : (poolable ? "spawned reason=mounted-cold" : "spawned reason=mounted-single-use")}`);
        if (mounted && !proc?.keptRelay) logMountedDispatch();

        let reloadCursor = resumeId;
        const replaceForBudget = async (decision: Extract<Reduction, { kind: "ok" }>) => {
          if (externalHalt()) { settleHalted(); return false; }
          reloadCursor = sessionId ?? reloadCursor;
          const old = proc, oldTeardown = teardown;
          const retiringRelay = mountRelay;
          if (old) old.owner.hooks = null;
          retiringRelay?.retire();
          const relayStopped = retiringRelay?.finish();
          if (old) {
            oldTeardown?.markStopRequested();
            closeProcess(threadId, old, "tool_limit");
            const closed = await oldTeardown?.wait(stopBudget(0));
            if (externalHalt()) { settleHalted(); return false; }
            if (closed && !closed.closeConfirmed) throw new ProviderStopUnconfirmedError(DRIVER_KIND, closed);
          }
          if (relayStopped && !(await relayStopped)) throw new ProviderStopUnconfirmedError(DRIVER_KIND, { closeConfirmed: false, reason: "stop-failed" });
          if (externalHalt()) { settleHalted(); return false; }
          if (retiringRelay) {
            mountRelay = undefined;
            turn = { ...turn, mountAdmission: freshMcpMountAdmission(turn.mountAdmission!, turn.releaseBinding!) };
          }
          proc = null; sessionId = null; state.promptSent = false;
          // Rotation allocates the successor's admitted mounts once. An extra
          // allocation leaves unowned ingresses which seal the retained turn
          // when that admission is disposed on the next budget replacement.
          rotateCatalogGeneration(); applyBudget(decision);
          if (externalHalt()) { settleHalted(); return false; }
          spawnFresh(true); armTrustHold(); return true;
        };

        restartNativePosture = async () => {
          if (restartingPosture || state.settled || state.cancelRequested) return;
          postureEpoch++; postureFailures = 0;
          const stopped = () => state.settled || state.cancelRequested || state.stopRequested || disposed;
          while (!stopped()) {
            restartingPosture = true;
            let deadline: ReturnType<typeof setTimeout> | undefined, expired = false;
            const ready = new Promise<void>((resolve,reject) => { restartReady=resolve; restartFailed=reject; });
            void ready.catch(() => {});
            const attempt = async () => {
              postureResume = sessionId ?? postureResume;
              const old = proc;
              if (sessionId) NotModelRequest("ACP cancellation RPC interrupts an existing session.", send({jsonrpc:'2.0',method:'session/cancel',params:{sessionId}}, error => { if (error) acpFenced(error, "acp.cancel.posture", old, { method: "session/cancel" }); }));
              // A refused cancel claimed the turn: end here, before the old process is closed again and a continuation relaunches.
              if (turnRef.fenced) throw new Error('posture restart stopped');
              for (const { finish } of [...asks.values()]) await finish('cancel','system');
              for (const pending of rpcPending.values()) {
                if (pending.timer) clearTimeout(pending.timer);
                if (pending.idleTimer) clearTimeout(pending.idleTimer);
                pending.reject(postureRestartSignal);
              }
              rpcPending.clear();
              if (old) {
                old.owner.hooks=null; closeProcess(threadId,old,'permission-level-change');
                const closed=await waitTurnChildren(threadId,turnId,acpStopBudget());
                if (!closed.closeConfirmed) throw new Error('posture process closure unconfirmed');
              }
              if (expired || stopped()) throw new Error('posture restart stopped');
              teardown?.detach(); proc=null; child=null; sessionId=null; reused=false;
              state.promptSent=false; runningTools.clear(); startedTools.clear(); loadIssued=false; loadAnswered=false;
              appliedPosture=undefined; posturePending=Promise.resolve(); postureIdle=true; postureContinuation=false;
              const wanted=askStop(), wantedPermission={...(turn.permissionNow?.() ?? turn)};
              await support.askStop?.apply?.({env,config:turnConfig,turn,askLevel:wanted});
              if (expired || stopped()) throw new Error('posture restart stopped');
              appliedPosture=wanted; appliedPermission=wantedPermission; promptTurn={...promptTurn,text:POSTURE_CONTINUATION}; replayed = false;
              launch(trusted);
              await ready;
            };
            try {
              await Promise.race([attempt(),new Promise<never>((_,reject)=>{
                deadline=setTimeout(()=>{expired=true;const error=new Error('posture recovery deadline');restartFailed?.(error);reject(error);},10_000);
              })]);
              postureFailures=0;
              if (appliedPosture !== askStop()) { postureEpoch++; continue; }
              const noticeId=`posture-continued-${turnId}-${postureEpoch}`;
              emit({...base(threadId,turnId),type:'item.started',itemId:noticeId,itemType:'tool',origin:'murage',toolKind:'notice',title:'Continued at the new level'});
              emit({...base(threadId,turnId),type:'item.completed',itemId:noticeId,itemType:'tool',ok:true});
              return;
            } catch(error) {
              restartFailed?.(error); restartReady=undefined; restartFailed=undefined;
              postureFailures++;
              if (stopped()) throw error;
              if (postureFailures >= MAX_POSTURE_RECOVERY_FAILURES) { failPosture('posture-recovery-exhausted'); throw error; }
              // The next attempt closes any half-started replacement before launching.
            } finally { if(deadline) clearTimeout(deadline); restartingPosture=false; }
          }
        };
        /** The content-free setup boundary of this turn (design r3 D1.2/A2): initialize, authenticate, session/new or
         *  session/load, the model pin, MCP readiness and the pre-prompt process baseline. It writes no prompt bytes and
         *  returns ids, enums and server names only; every early end is ACP_SETUP_HALTED (the turn is already settled or
         *  stopped, exactly as the inline returns it replaces). Prompt composition consumes the record. */
        // ACP-EFFORT: the boundary sets the effort state and the prompt composition (afterSetup, outside the boundary) reads and resets it,
        // so it lives here; each boundary run starts it afresh.
        const kept = proc?.keptRelay;
        const keptDeadline = kept ? sentAt + Math.min(mcpReadyWaitMs(), mcpRecoveryMs()) : undefined;
        let reconnect: { until: number; published: string | null } | undefined;
        const keptWaitLeft = () => keptDeadline === undefined ? undefined : Math.max(0, keptDeadline - Date.now());
        const respawn = () => {
          rotateCatalogGeneration();
          // The old engine's exit must not release the new engine's hook protection.
          if (hookCanon) {
            hookCanon = prepareHookCanon(hookCanon.files, "V-H1", ENGINE);
            ownHookCanon(hookCanon, { engine: ENGINE, revoke: () => { hookRevoked = true; }, stop: stopHookRepair });
          }
          spawnFresh(true);
          armTrustHold();
        };
        const readRelayServers = () => {
          nativeMcpServers = Object.entries(mountRelay!.servers).map(([name, value]) => {
            const spec = value as { command: string; args: string[]; env: Record<string, string> };
            return { name, command: spec.command, args: spec.args, env: Object.entries(spec.env).map(([name, value]) => ({ name, value })) };
          });
        };
        const attachMountRelay = () => {
          mountRelay!.attach(child!, error => {
            if (state.settled) return;
            if (error === undefined) console.warn("[memory] ledger refusal cause=acp-mount-relay-denied");
            emit({ ...base(threadId, turnId), type: "runtime.error", message: error === undefined ? LEDGER_REFUSAL_LINE : "The mounted tool connection stopped." });
            settle(false, error === undefined ? "memory-refused" : "error");
          });
          awaitReload();
        };
        // Fuigo reloads its servers while it starts: a closed connection is waited for, from here until the prompt goes out.
        let lastLook: (() => Promise<typeof ACP_SETUP_HALTED | typeof ACP_SETUP_RETRY | undefined>) | undefined;
        let lastLooking = false; // that look waits for its own end
        let lostBefore: string[] = []; // the groups an engine this turn replaced had lost
        const awaitReload = () => { if (DRIVER_KIND === "fuigoAgent") mountRelay?.awaitSuccessors(mcpReconnectWaitMs()); };
        const replaceKept = async (reason = "kept-shims-changed"): Promise<typeof ACP_SETUP_HALTED | typeof ACP_SETUP_RETRY> => {
          closeProcess(threadId, proc!, reason);
          teardown?.detach();
          proc = null;
          child = null;
          sessionId = null;
          adoptedShims = false;
          pscope.on = false;
          await mountRelay!.listenCold();
          if (externalHalt()) { settleHalted(); return ACP_SETUP_HALTED; }
          respawn();
          attachMountRelay();
          return ACP_SETUP_RETRY;
        };
        let preparePrompt: () => Promise<void> = async () => {};
        let effortBound: EffortBound | undefined;
        let effortFallback: { wanted: string; miss: EffortMiss } | undefined;
        const effortStore = turn.effortTouch ?? processEffortTouch;
        let openEffortFresh: () => Promise<void> = async () => {};
        const acpSetupBoundary = async (afterSetup: (setup: { record: AcpSetupRecord; requireCommandSession: () => void }) => Promise<typeof ACP_SETUP_RETRY | undefined>): Promise<typeof ACP_SETUP_HALTED | typeof ACP_SETUP_RETRY | undefined> => {
          const setupEntryTurn = promptTurn;
          publishReplayOnWrite = undefined;
          const sessionKey = digest(support.toolBudget ? mcpServers : mcpServers.map(server => ({ ...server, env: server.env.filter(entry => !entry.name.startsWith("MURAGE_MCP_LISTED_")) })));
          // Whether this turn (re-)established MCP servers and so must wait
          // for the engine to report them ready before prompting.
          let mcpEstablished = true;
          let sessionResult: any = null;
          let init: any;
          /** The engine already reported this turn's MCP servers ready. */
          let mcpReadyWaited = false;
          /** How the last MCP-ready wait ended. */
          let mcpOutcome: "ready" | "own_ready" | "timeout" | "aborted" | null = null;
          /** What the ready wait has cost this turn, for the gate line. */
          let mcpWaitedMs = 0;
          /** The engine's own facts on each server, kept with the statuses they came with. */
          const listDetails = new WeakMap<Map<string, string>, Map<string, AcpMcpServerDetail>>();
          /** The last list the engine answered this turn: a read that times out afterwards learns nothing, so it never erases
           *  what that list said (1.0.20 ctxrev: a negative list followed by silence is still negative). */
          let lastListed: Map<string, string> | null = null;
          const ownerTurn = turn.warmIdentity?.audience === "owner" && turn.warmIdentity.decidedOwner === true;
          // Keep the names requested for this session even if the relay subsequently retires every one.
          const sessionTools = DRIVER_KIND === "fuigoAgent" && boundMounted && support.mcpReadyNotification && support.mcpListMethod
            ? mcpServers.map(server => server.name).filter(name => requiredMountNames.has(name)) : [];
          /** Fuigo 1.0.47: servers the engine holds for the owner's approval. A held server is an owner decision, never a
           *  readiness failure: it is left out of the readiness checks and shown as one "<server> changed" card. */
          const heldAsked = new Set<string>();
          const heldWord = (text: string, max: number) => text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);
          const askHeldApproval = (name: string, reason: string | undefined, digest: string | undefined) => {
            const dedupe = `${name}\0${digest ?? ""}`;
            if (heldAsked.has(dedupe) || state.settled || state.cancelRequested || !support.mcpToggleMethod) return;
            heldAsked.add(dedupe);
            const shown = heldWord(redactSecretsInText(name), 64) || "server";
            const requestId = newId();
            const engine = proc, session = sessionId;
            const replaced = () => proc !== engine || sessionId !== session;
            const toggle = support.mcpToggleMethod;
            const question = { id: "q1", header: "MCP server", question: `${shown} changed`, multiSelect: false, allowOther: false,
              options: [{ label: "Approve", ...(reason ? { description: heldWord(redactSecretsInText(reason), 200) } : {}) }] };
            const finish: AcpAskFinish = async (behavior, source = "user", answers) => {
              if (!asks.has(requestId)) return false;
              asks.delete(requestId); ambientAsks.delete(requestId); fallbackChanged(); traceClose("permission.wait", requestId, behavior);
              // a card the turn retired (posture restart, stop) may be asked again; an approved server is no longer held
              if (behavior !== "answer") heldAsked.delete(dedupe);
              const approved = behavior === "answer" && source === "user" && !!answers?.some(answer => answer.selected.includes("Approve"));
              let ok = false, changedAgain = false;
              if (approved && session && !replaced()) {
                try {
                  // `digest` binds the approval to the definition this card showed (MAIN 11-21 10:32Z): the engine refuses it
                  // when the server changed again since, so the owner never approves a setup they did not see.
                  await NotModelRequest("ACP initialization, session configuration, cancellation, filesystem or permission response; no session/prompt is submitted",
                    request(toggle, { session_id: session, server_name: name, enabled: true, ...(digest ? { digest } : {}) }, 5_000));
                  ok = true;
                } catch (error) {
                  // The engine's own words (a corrupt approvals store names its file and the reset command): shown once, never retried.
                  const message = error instanceof Error ? error.message : String(error);
                  changedAgain = /changed again since it was shown/i.test(message);
                  const said = heldWord(redactSecretsInText(message), 400);
                  if (!replaced()) emitNotice(said || `${shown}: the approval could not be saved`);
                }
              }
              if (approved && replaced()) {
                answerTransport.confirm(threadId, requestId, Promise.resolve(false));
                emit({ ...base(threadId, turnId), type: "request.resolved", requestId, behavior: "deny", source: "system", settlement: "superseded" });
                return false;
              }
              answerTransport.confirm(threadId, requestId, Promise.resolve(behavior !== "answer" || ok));
              emit({ ...base(threadId, turnId), type: "request.resolved", requestId, behavior: ok ? "answer" : "deny", source });
              // Changed again: nothing was approved. Read the list again so the card shows the definition the engine holds now
              // (a new digest is a new card; the same one is never re-asked, so this cannot loop).
              // The refused digest is forgotten too: an owner who reverts to it later in this turn is asked again.
              if (changedAgain) heldAsked.delete(dedupe);
              if (changedAgain && !state.settled && !state.cancelRequested) void readStates().catch(() => undefined);
              return true;
            };
            traceOpen("permission.wait", requestId);
            asks.set(requestId, { finish }); ambientAsks.add(requestId);
            emit({ ...base(threadId, turnId), type: "request.opened", requestId, requestType: "question", tool: "mcp_approval", ambient: true,
              summary: `${shown} changed: Approve`, choices: ["Approve"], questions: [question] });
          };
          /** Each server's status from the engine's list (`mcpListMethod`), or
           *  null when it has none or did not answer. */
          const readStates = async (timeoutMs = 3_000): Promise<Map<string, string> | null> => {
            if (!support.mcpListMethod || !sessionId) return null;
            timeoutMs = Math.min(timeoutMs, keptWaitLeft() ?? Infinity, (reconnect?.until ?? Infinity) - Date.now());
            if (timeoutMs <= 0) return null;
            const engine = proc, session = sessionId;
            const buildKey = proc?.mcpBuildKey;
            if (buildKey && acpMcpListUnsupported.has(buildKey)) return null;
            try {
              const answer = await NotModelRequest("ACP initialization, session configuration, cancellation, filesystem or permission response; no session/prompt is submitted", request(support.mcpListMethod, { sessionId }, timeoutMs));
              if (proc !== engine || sessionId !== session) return null;
              // Fuigo double-wraps ext results ({result: {...}}); take either shape.
              const body = Array.isArray(answer?.servers) ? answer : answer?.result;
              if (!Array.isArray(body?.servers)) return null;
              const states = new Map<string, string>();
              const details = new Map<string, AcpMcpServerDetail>();
              // Every group's connection is closed and the engine itself has given them all up: nothing to wait for, a fresh engine is tried.
              if (!lastLooking && ownerTurn && sessionTools.length && sessionTools.every(name => mountRelay?.reconnecting(name)
                && body.servers.some((entry: any) => entry?.name === name && MCP_SETTLED_NOT_READY.has(entry.session?.status)))) mountRelay!.giveUpLost();
              for (const entry of body.servers) {
                if (entry && typeof entry.name === "string" && entry.held === true) {
                  // A held Murage mount is not an owner card: it has no session here, so it reads as absent and the
                  // readiness gate refuses the turn (fail closed). Only a server of the owner's own gets the card.
                  if (!mcpServers.some(server => server.name === entry.name)) askHeldApproval(entry.name, typeof entry.heldReason === "string" ? entry.heldReason : undefined, typeof entry.heldDigest === "string" ? entry.heldDigest : undefined);
                  continue;
                }
                if (typeof entry?.name !== "string" || !entry.session || typeof entry.session !== "object") continue;
                // A disabled or blocked server is listed with a session and no status.
                const again = mountRelay?.reconnecting(entry.name) === true; // whatever the engine says of the connection it closed
                const detail = again ? { ...acpMcpServerDetail(entry.session), reason: "starting" } : acpMcpServerDetail(entry.session);
                details.set(entry.name, detail);
                const status = again ? "initializing" : entry.session.status;
                if (typeof status === "string") states.set(entry.name,
                  status === "ready" && sessionTools.includes(entry.name) && !detail.tools ? "initializing" : status);
              }
              listDetails.set(states, details);
              lastListed = states;
              return states;
            } catch (error) {
              if (buildKey && methodNotFound(error)) acpMcpListUnsupported.add(buildKey);
              return null;
            }
          };
          /** The one recovery deadline of this turn (mcp-readiness.ts
           *  MCP_TURN_RECOVERY_MS): the ready wait and the reconnect share it. */
          let mcpDeadline: number | null = reconnect?.until ?? keptDeadline ?? null;
          const waitMcpReady = async (): Promise<boolean> => {
            mcpReadyWaited = true;
            mcpDeadline ??= Date.now() + mcpRecoveryMs();
            const waitStartedAt = Date.now();
            const mcpDone = turnTrace(threadId).span("mcp.ready.wait", { servers: mcpServers.length });
            const id = sessionId!;
            // DESIGN-JOURNEY-1024 W1 (contract 2397 side B): the ready wait never waits on an optional browser/computer mount, so one
            // still starting never runs the wait out into a refusal; the turn runs without it. Memory, agents and apps are still waited on.
            const activeNames = gateNames;
            const buildKey = acpBuildKey(DRIVER_KIND, init ?? proc?.initResult, () => claudeExecutableIdentity(config.cli, env));
            if (proc) proc.mcpBuildKey = buildKey;
            // Each server's status first: when the list already shows every
            // server settled there is nothing to wait for.
            lastListed = null;
            const first = await readStates();
            const proof = !sessionTools.length ? "any" : acpMcpListUnsupported.has(buildKey) ? "markers" : "list";
            const listOnly = proof === "list";
            const listOutcome = (states: Map<string, string> | null): "ready" | "timeout" | null => {
              if (proof === "markers") return gateListed() ? "ready" : null;
              if (listOnly && sessionTools.some(name => mountRelay?.mountUnavailable(name) || MCP_SETTLED_NOT_READY.has(states?.get(name) ?? ""))) return "timeout";
              if (listOnly && !sessionTools.every(name => states?.get(name) === "ready")) return null;
              const names = activeNames();
              return !names.length || states && mcpListSettled(states, names) ? "ready" : null;
            };
            let listed = listOutcome(first);
            let outcome: "ready" | "own_ready" | "timeout" | "aborted";
            if (listed) outcome = listed;
            else {
              // While waiting for the notification, keep reading the list: a
              // build that never sends one is released as soon as it settles.
              let polling = listOnly || !!first;
              const poll = (async () => {
                while (polling && !state.settled && !state.cancelRequested && keptWaitLeft() !== 0) {
                  // A settlement between polls should trigger a fresh list before the short wait expires.
                  await new Promise<void>(resolve => {
                    const timer = setTimeout(resolve, 500);
                    if (listOnly) wakeMcpList = () => { clearTimeout(timer); resolve(); };
                  });
                  wakeMcpList = undefined;
                  if (!polling) return;
                  const next = await readStates();
                  if (!polling) return;
                  listed = listOutcome(next);
                  if (listed) { releaseMcpWait?.(); return; }
                }
              })();
              // Never shortened on silence alone: only a notification, a settled list, the direct
              // signal from Murage's own servers (mcp-listed.ts) or the bound ends the wait.
              // W1g (Astra pass 2 H1, fail closed): the engine's connect count has no server names, so it is compared with EVERY mount;
              // a count that left the optional browser out would let the browser's own connect stand in for a required mount.
              outcome = await awaitMcpReady(id, mcpServers.length, mcpServers.some(server => isConnectedAppsServer(server.name)),
                listOnly ? Math.max(0, mcpDeadline - Date.now()) : keptWaitLeft(), () => listed, proof);
              polling = false;
              wakeMcpList?.();
              void poll;
            }
            mcpOutcome = outcome;
            mcpWaitedMs += Date.now() - waitStartedAt;
            mcpDone(outcome);
            if (state.settled) return false;
            if (state.cancelRequested) { settle(true, "cancelled"); return false; }
            lifecycle.record(outcome === "ready" ? "mcp_ready" : outcome === "own_ready" ? "mcp_ready_own" : "mcp_ready_timeout");
            return true;
          };
          /** Close a process this turn rejected and spawn a fresh one.
           *  Nothing bound to the rejected process survives: its session id,
           *  load answer, init result and MCP wait, so the replacement starts
           *  exactly as a cold turn does (a load that answers nothing then
           *  opens a new session). */
          /** ASTRA n4:21028: a mounted turn's relay was made for the rejected engine (its shims, sockets and cli). It is stopped as
           *  replaceForBudget stops it; once its stop is confirmed the turn takes a fresh admission, the replacement is spawned and
           *  setup starts again with its own relay (retryOnFreshRelay). */
          let relayStopping: Promise<boolean> | undefined;
          lastLook = undefined; lastLooking = false;
          const replaceProcess = (live: AcpProcess, reason: string) => {
            if (sessionTools.length && mcpDeadline !== null) reconnect ??= { until: mcpDeadline, published: null };
            teardown?.markStopRequested();
            closeProcess(threadId, live, reason);
            proc = null;
            pscope.on = false; // the next engine's own start is not this dispatch's work, as on a first one
            if (boundMounted && mountRelay) {
              const retiring = mountRelay;
              retiring.retire();
              relayStopping = retiring.finish();
              mountRelay = undefined;
            } else respawn();
            sessionId = null;
            sessionResult = null;
            init = undefined;
            mcpEstablished = true;
            mcpReadyWaited = false;
            mcpOutcome = null;
          };
          const retryOnFreshRelay = async (): Promise<typeof ACP_SETUP_HALTED | typeof ACP_SETUP_RETRY | undefined> => {
            const stopping = relayStopping;
            relayStopping = undefined;
            if (!stopping) return undefined;
            const stopped = await stopping;
            if (externalHalt()) { settleHalted(); return ACP_SETUP_HALTED; }
            if (state.settled) return ACP_SETUP_HALTED;
            if (!stopped) throw new ProviderStopUnconfirmedError(DRIVER_KIND, { closeConfirmed: false, reason: "stop-failed" });
            turn = { ...turn, mountAdmission: freshMcpMountAdmission(turn.mountAdmission!, turn.releaseBinding!) };
            respawn();
            return ACP_SETUP_RETRY;
          };
          if (reused) {
            // The process and its native session are live. The harness put
            // fresh capability tokens in `mcpServers`, so unless they are
            // byte-identical to the ones the session holds, re-establish it
            // over the wire: Fuigo's session/load on a resident session
            // re-applies the servers (restarting only the changed ones) and,
            // with `noReplay`, skips re-sending a transcript this driver
            // would drop anyway. A load that fails or answers nothing gets a
            // fresh process instead, in this same turn.
            init = proc!.initResult;
            pinHermes(init?.agentInfo?.version);
            noteEngineVersion(init);
            retryDiscard = acpRetryDiscard(init);
            // A mounted turn never takes this shortcut: each turn has its own relay (fresh ticket and socket), which only
            // session/load hands the engine, and the key below digests the admitted specs, not the relay's. The per-turn memory
            // name used to change the key every turn; the per-chat name (H104 (1), MAIN-RULING TRAIN 2 REDS :24898) does not.
            if (!crossThread && !boundMounted && proc!.sessionKey === sessionKey) {
              mcpEstablished = false;
              sessionId = resumeId; flushPendingStatus();
            } else {
              const live = proc!;
              live.sessionKey = null;
              if (live.sessionId) { live.mcpReadySessions.delete(live.sessionId); live.mcpProgress.delete(live.sessionId); }
              if (resumeId) { live.mcpReadySessions.delete(resumeId); live.mcpProgress.delete(resumeId); }
              try {
                if (resumeId === null) {
                  // another thread's spare, and this thread has no native session yet
                  sessionResult = await openSession("session/new", { cwd, mcpServers }, NEW_SESSION_TIMEOUT);
                  sessionId = typeof sessionResult?.sessionId === "string" ? sessionResult.sessionId : null; flushPendingStatus();
                  if (!sessionId) throw new Error("session/new answered no session");
                } else {
                  sessionResult = await openSession("session/load", { sessionId: resumeId, cwd, mcpServers, _meta: { noReplay: true } }, LOAD_SESSION_TIMEOUT);
                  if (!sessionResult) throw new Error("session/load answered no session");
                  sessionId = resumeId; flushPendingStatus();
                }
                live.sessionKey = sessionKey; live.configServers = mounts.servers;
              } catch (error) {
                if (state.settled) return ACP_SETUP_HALTED;
                if (state.cancelRequested) { settle(true, "cancelled"); return ACP_SETUP_HALTED; }
                if (adoptedShims && mountRelay?.adoptionLost) return replaceKept();
                // a fresh process would open its session under the same policy: fail the turn with the reason
                rethrowPolicyFailure(error);
                if (adoptedShims) return replaceKept();
                appendNative(threadId, { dir: "out", source: SOURCE, msg: { acpPool: "reestablish_failed" } });
                // The pooled process belongs to no one now: its close is
                // observed by the pool, and this turn owns the replacement.
                replaceProcess(live, "reestablish_failed");
                const retry = await retryOnFreshRelay();
                if (retry) return retry;
              }
            }
          }
          // A reused process keeps the baseline its park check verified. A
          // descendant that appeared since is admitted only as a verified MCP
          // server replacement; anything else (a child that started after the
          // park check, before the parked sweep saw it) is a leftover: the
          // process is closed and this turn spawns fresh. One listing, taken
          // once any reconnected servers report ready, so their replacements
          // are already running when it is read. Servers that did not report
          // ready in time leave the reused tree unproven: it is closed and the
          // turn spawns fresh (a fresh process that times out goes on as before).
          if (reused && poolable) {
            const live = proc!;
            if (adoptedShims && mountRelay?.adoptionLost) return replaceKept();
            if (support.mcpReadyNotification && mcpServers.length && sessionId && mcpEstablished && !(await waitMcpReady())) return ACP_SETUP_HALTED;
            const tree = mcpOutcome === "timeout"
              ? { baseline: new Map() as ProcessIdentities, leftover: "mcp-ready-timeout" }
              : await reconcileReusedTree(live, boundMounted ? nativeMcpServers : mcpServers,
                process.platform === "win32" && adoptedShims ? mountRelay!.shimReport().shims : undefined)
                .catch(() => ({ baseline: new Map() as ProcessIdentities, leftover: "process probe failed" }));
            const folderFilesMoved = await folderFilesNow() !== launchFolderFiles;
            if (state.settled) return ACP_SETUP_HALTED;
            if (state.cancelRequested) { settle(true, "cancelled"); return ACP_SETUP_HALTED; }
            if (adoptedShims && mountRelay?.adoptionLost) return replaceKept();
            // read again after every wait of the handover: the answer this process runs under must still stand
            if (!tree.leftover && (folderFilesMoved || live.trustBasis !== null && live.trustBasis !== trustBasis())) tree.leftover = "folder-trust-changed";
            if (tree.leftover) {
              appendNative(threadId, { dir: "out", source: SOURCE, msg: { acpPool: tree.leftover === "mcp-ready-timeout" ? "mcp_ready_timeout" : tree.leftover === "folder-trust-changed" ? "folder_trust_changed" : "pre_prompt_leftover" } });
              if (adoptedShims) return replaceKept(tree.leftover);
              replaceProcess(live, tree.leftover);
              const retry = await retryOnFreshRelay();
              if (retry) return retry;
            } else {
              live.turnBaseline = Promise.resolve(tree.baseline);
            }
          }
          if (!reused) {
          init = await NotModelRequest("ACP initialization, session configuration, cancellation, filesystem or permission response; no session/prompt is submitted", request(
            "initialize",
            {
              protocolVersion: 1,
              // form and URL elicitation are advertised because both become
              // question cards (ASK3); a URL is shown, never fetched. An engine
              // that gates folders is told this client can ask the owner
              // (FUIGOTRUST1), so it never has to decide "untrusted" alone.
              // reopenNotice (Fuigo 1.0.40, generation 2 only): after a grant
              // mid-session the engine sends one `config_notice`; an older
              // Fuigo ignores the field. Murage's own chip stays the owner's
              // message (see the config_notice case in handleHelperUpdate).
              clientCapabilities: {
                fs: { readTextFile: false, writeTextFile: false },
                elicitation: { form: {}, url: {} },
                ...(support.folderTrust || support.clientCapabilitiesMeta ? { _meta: {
                  ...support.clientCapabilitiesMeta,
                  ...(support.folderTrust ? { "fuigo/folderTrust": trustGeneration === 2 ? { interactive: true, v2: true, reopenNotice: true } : { interactive: true } } : {}),
                } } : {}),
              },
            },
            INIT_TIMEOUT,
          ));
          if (externalHalt()) { settleHalted(); return ACP_SETUP_HALTED; }
          proc!.initResult = init;
          pinHermes(init?.agentInfo?.version);
          noteEngineVersion(init);
          seedLanded();
          if (!support.imagesFlagUnset) recordProbedImages(imagesKey(), init);
          retryDiscard = acpRetryDiscard(init);
          const methods: Array<{ id?: string }> = Array.isArray(init?.authMethods) ? init.authMethods : [];
          const methodId = support.pickAuthMethod(methods, env, config);
          if (!(support.driverKind === "grokAgent" && providerBinding) && !skipSubscriptionAuthForLocalInject(turn.model)) {
            if (methodId) {
              try {
                await NotModelRequest("ACP initialization, session configuration, cancellation, filesystem or permission response; no session/prompt is submitted", request("authenticate", { methodId }, INIT_TIMEOUT));
              } catch {
                if (support.authFailure === "fail") throw new Error(signInNeededLine(support.driverKind, support.displayName, support.loginNote));
                // else: proceed on an ambient login
              }
            } else if (support.authFailure === "fail" && !(support.skipAuthWhenSignedIn && await support.isAuthenticated(env, config))) {
              // 175-4: no method to call is a skip while the engine is signed in
              // (a saved key), and the sign-in note when nothing is usable.
              throw new Error(signInNeededLine(support.driverKind, support.displayName, support.loginNote));
            }
          }

          const cursor = postureResume ?? (grokBinding ? grokBinding.cursor : reloadCursor);
          const announceFreshSession = (reason?: "data-root-moved" | "data-root-copied") => {
            if (commandCursor !== null) throw new CommandNeedsSession();
            if (reason) {
              if (fuigoResume) fuigoResume.renewed = true;
              console.warn(`fuigo-session-renewed reason=${reason} thread=${threadId}`);
            }
            const noticeId = `cursor-recovered-${turnId}`;
            emit({ ...base(threadId, turnId), type: "item.started", itemId: noticeId, itemType: "tool", origin: "murage", title: "Picked up this conversation in a fresh session", toolKind: "notice" });
            emit({ ...base(threadId, turnId), type: "item.completed", itemId: noticeId, itemType: "tool", ok: true });
          };
          const copyAction = cursor ? fuigoResume?.preflight() : undefined;
          if (copyAction === "refuse") throw new FuigoPolicyError(FUIGO_SESSION_POLICY_CONFLICT_LINE);
          if (copyAction === "fresh") announceFreshSession("data-root-copied");
          if (cursor && copyAction !== "fresh") {
            try {
              try {
                sessionResult = await openSession("session/load", { sessionId: cursor, cwd, mcpServers, _meta: { noReplay: true } }, LOAD_SESSION_TIMEOUT);
              } catch (firstError) {
                // Fuigo 1.0.30: a session is open in one process only. A load that lands while the
                // previous child still holds it is not a lost session: wait for that child's
                // teardown and load once more before any fresh-session fallback.
                if (support.driverKind !== "fuigoAgent" || !sessionOpenElsewhere(firstError)) throw firstError;
                // Only an earlier child can hold the lock: never wait on this turn's own live child.
                const [earlierTurns, earlierPooled] = await Promise.all([
                  teardowns.waitOthers(threadId, teardown ? childLeaseIds.get(teardown)! : turnId, acpStopBudget()),
                  poolTeardowns.waitOthers(threadId, proc?.key ?? "", acpStopBudget()),
                ]);
                const earlier = earlierTurns.closeConfirmed ? earlierPooled : earlierTurns;
                if (state.settled || disposed) return ACP_SETUP_HALTED;
                if (state.cancelRequested || epochOf(threadId) !== startEpoch) { settle(true, "cancelled"); return ACP_SETUP_HALTED; }
                if (!earlier.closeConfirmed) throw firstError;
                // Fuigo can free the lock a moment after the process exits (about 2 s seen): load once after
                // the teardown, and once more after a short backoff if it still answers session_unavailable.
                for (let attempt = 0; ; attempt++) {
                  try {
                    sessionResult = await openSession("session/load", { sessionId: cursor, cwd, mcpServers, _meta: { noReplay: true } }, LOAD_SESSION_TIMEOUT);
                    break;
                  } catch (retryError) {
                    if (attempt >= 1 || !sessionOpenElsewhere(retryError)) throw retryError;
                    await new Promise((resolve) => setTimeout(resolve, SESSION_LOCK_BACKOFF_MS));
                    if (state.settled || disposed) return ACP_SETUP_HALTED;
                    if (state.cancelRequested || epochOf(threadId) !== startEpoch) { settle(true, "cancelled"); return ACP_SETUP_HALTED; }
                  }
                }
              }
              // An agent is allowed to ANSWER session/load with null when the
              // session is gone. Taking the cursor on that answer pinned
              // sessionId to a dead id, skipped the session/new below, and
              // prompted a session the agent had already forgotten.
              if (externalHalt()) { settleHalted(); return ACP_SETUP_HALTED; }
              if (sessionResult) { sessionId = cursor; flushPendingStatus(); }
            } catch (error) {
              if (externalHalt()) { settleHalted(); return ACP_SETUP_HALTED; }
              if (error instanceof FuigoPolicyError && error.rootMoved) {
                announceFreshSession("data-root-moved");
              } else {
                // A policy failure is not a missing session either: a fresh session would fail the same way.
                rethrowPolicyFailure(error);
                // A refusal is not a missing session (upstream c61d7c86,
                // #1705). Starting fresh on a sign-in refusal or on invalid
                // params (a bad model or config) silently dropped the
                // conversation and hid the reason; fail the turn with the
                // engine's own explanation instead. OpenCode reports a
                // session it no longer has as invalid params whose data is
                // exactly the rejected id, and that one IS a missing session.
                if (loadRefusal(error, cursor, support.classifyError)) throw error;
                if ((support.driverKind === "fuigoAgent" && sessionOpenElsewhere(error)) || namesMissingSession(error) || (error as { code?: unknown })?.code === -32602) {
                  // An opaque -32602 on a stored cursor (it names no model or setting): the engine no longer
                  // holds it. Recover in THIS turn, with one plain line for the owner; the engine's words stay in the log.
                  console.warn(`${ENGINE} refused a stored conversation cursor (${acpEngineErrorText((error as { data?: unknown })?.data) ?? acpEngineErrorText(String((error as { message?: unknown })?.message ?? "")) ?? "invalid params"}); starting a new session and replaying`);
                  announceFreshSession();
                }
              }
              /* session gone, load unsupported, or too slow — start fresh */
            }
          }
          if (externalHalt()) { settleHalted(); return ACP_SETUP_HALTED; }
          if (!sessionId) {
            if (grokBinding && cursor) {
              promptTurn = replayGrokTurn("Grok session could not be restored");
            } else if (!replayed && cursor && turn.transcript?.length) {
              // The new session has no history. Sending only the latest
              // message made the bot forget the whole thread; replay the
              // transcript the harness sent, which it has already passed
              // through the memory replay filter (upstream c61d7c86).
              promptTurn = replayTurn("[Your previous session could not be restored. Continue from this conversation history:]");
            }
            // H104: a routed chat's emptied home opens its session under the chat's one id, so the provider keeps one conversation.
            const pinnedSessionId = freshHomeThisTurn && freshFuigoHome && !freshFuigoHome.cloud ? fuigoRoutedSessionId(freshFuigoHome.path) : undefined;
            sessionResult = await openSession("session/new", { cwd, mcpServers, ...(pinnedSessionId ? { _meta: { sessionId: pinnedSessionId } } : {}) }, NEW_SESSION_TIMEOUT);
            sessionId = typeof sessionResult?.sessionId === "string" ? sessionResult.sessionId : null; flushPendingStatus();
            if (!sessionId) throw new Error(`${ENGINE} did not open a conversation.`);
          }
          proc!.sessionKey = sessionKey; proc!.configServers = mounts.servers;
          }
          if (!sessionId) throw new Error(`${ENGINE} did not open a conversation.`);
          if (fuigoResume?.needsReplay(sessionId) && !replayed && turn.transcript?.length) {
            promptTurn = replayTurn("[Your previous session could not be restored. Continue from this conversation history:]");
          }
          // the owner's session is now known: only its frames are this turn's
          proc!.owner.sessionId = sessionId;
          proc!.retiredSessions.delete(sessionId);
          let selectedModel: string | null = null;
          // Set only once the model pin (selectModel, configureSession) succeeded: a failed, refused or timed-out pin reports
          // no model at all, never the session/new snapshot, the initialize default or the wanted slug.
          let pinConfirmed = false;
          let sessionStarted = reconnect?.published === sessionId;
          const requireCommandSession = () => {
            if (commandCursor !== null && (sessionId !== commandCursor || promptTurn !== initialPromptTurn || fuigoResume?.needsReplay(sessionId))) {
              throw new CommandNeedsSession();
            }
          };
          const replacedWithReplay = () => Boolean(turn.resumeCursor && !turn.engineCommand
            && (replayed || turn.roomResumeText !== undefined));
          const phoneReceiver = () => {
            if (!turn.integrations?.phoneJobs || !support.phoneUsesFlux) return {};
            const pick = proc?.catalogPick;
            // A warm child retains its launch settings even when the files have since changed.
            const flux = pinConfirmed && pick?.phoneFluxFile && pick.id === turn.model && selectedModel === pick.id
              && fuigoPromptPin && fuigoPromptPin.sessionId === sessionId && fuigoPromptPin.wireModel === pick.id && pick.confirmation === fuigoPromptPin
              // A cold refusal can leave the launch model in use. A load can retain a previous model.
              && ((!turn.resumeCursor && fuigoPromptPin.reuse === "pin") || sessionResult?.models?.currentModelId === pick.id)
              && phoneUsesFlux(env, pick.id, pick.phoneFluxFile);
            return { nativeProvider: flux ? "flux" as const : "unknown" as const };
          };
          const emitSessionStarted = (wroteReplay = false) => {
            if (replacement?.active) return; // ACP-EFFORT P2: a replacement session is published only when its prompt is written
            if (commandCursor !== null && sessionId !== commandCursor) return;
            if (sessionStarted || state.settled || (!state.promptSent && !fence.live())) return; // M2
            if (sessionId && !turn.engineCommand) grokBinding?.record(sessionId);
            sessionStarted = true;
            emit({
              ...base(threadId, turnId),
              type: "session.started",
              ...phoneReceiver(),
              ...(fuigoResume?.renewed ? { replayPending: true } : {}),
              ...(wroteReplay ? { replacedWithReplay: true } : {}),
              sessionId,
              model: pinConfirmed ? (selectedModel ?? init?._meta?.modelState?.currentModelId ?? cliTurn.model ?? null) : null,
            });
          };

          // ACP-EFFORT P6: runs only on a prompt verified written to the replacement session. It does not read the sessionStarted latch,
          // because a late fallback opens its session after the first one was already published.
          const publishReplacement = () => {
            if (sessionId) grokBinding?.record(sessionId);
            sessionStarted = true;
            emit({
              ...base(threadId, turnId),
              type: "session.started",
              ...phoneReceiver(),
              ...(replacedWithReplay() ? { replacedWithReplay: true } : {}),
              sessionId,
              model: pinConfirmed ? (selectedModel ?? init?._meta?.modelState?.currentModelId ?? cliTurn.model ?? null) : null,
            });
          };
          replacement = new Replacement({
            restore: (previousId) => { sessionId = previousId; if (proc) { proc.owner.sessionId = previousId; proc.retiredSessions.delete(previousId); } },
            retire: (id) => { proc?.retiredSessions.add(id); },
            publish: publishReplacement,
            notWritten: () => { if (turn.attemptNotWritten) turn.attemptNotWritten(promptAttempt); else turn.notWritten?.(); },
            record: () => {},
          });
          const currentSessionId = (): string => sessionId!;
          preparePrompt = async () => {};
          effortBound = undefined;
          effortFallback = undefined;
          let effortFreshOpened = false;
          const effortCall = (method: string, params: unknown, timeout: number, receive?: (result: any) => void) =>
            NotModelRequest("ACP initialization, session configuration, cancellation, filesystem or permission response; no session/prompt is submitted", request(method, params, timeout, undefined, undefined, undefined, receive));
          /** One fresh session per turn, never carrying an effort: the owner's reply runs on it at the engine default. */
          openEffortFresh = async () => {
            if (effortFreshOpened) throw new Error("one fresh per turn");
            effortFreshOpened = true;
            const previousId = sessionId!;
            if (!replayed && turn.transcript?.length) promptTurn = { ...promptTurn, text: replayTurn("[Your previous session could not be restored. Continue from this conversation history:]").text };
            sessionResult = await openSession("session/new", { cwd, mcpServers }, NEW_SESSION_TIMEOUT);
            sessionId = typeof sessionResult?.sessionId === "string" ? sessionResult.sessionId : null;
            if (!sessionId) { sessionId = previousId; if (proc) proc.owner.sessionId = previousId; throw new Error(`${ENGINE} did not open a conversation.`); }
            proc!.owner.sessionId = sessionId;
            proc!.retiredSessions.delete(sessionId);
            replacement!.open(previousId, sessionId);
            if (support.selectModel) {
              selectingModel = true;
              selectedModel = await modelControls.select(effortCall, sessionId, INIT_TIMEOUT);
              selectingModel = false;
            }
          };
          requireCommandSession();
          if (adoptedShims && mountRelay?.adoptionLost) return replaceKept();
          try {
            if (support.selectModel) {
              const offered = offeredModels(proc?.sessionConfigResult, support.selectModel.configId);
              if (support.fallbackModel && (!cliTurn.model || !offered.includes(cliTurn.model))) {
                const fallback = support.fallbackModel(proc?.sessionConfigResult, models.default);
                if (fallback) {
                  const previous = cliTurn.model;
                  cliTurn.model = fallback;
                  cliTurn.variant = undefined;
                  if (previous && previous !== fallback) {
                    const itemId = `model-fallback-${turnId}`;
                    emit({ ...base(threadId, turnId), type: "item.started", itemId, itemType: "tool", origin: "murage", toolKind: "notice", title: `${ENGINE} no longer offers ${previous}. Using ${fallback}.` });
                    emit({ ...base(threadId, turnId), type: "item.completed", itemId, itemType: "tool", ok: true });
                  }
                }
              }
              selectingModel = true;
              selectedModel = await modelControls.select(
                (method, params, timeout, receive) => NotModelRequest("ACP initialization, session configuration, cancellation, filesystem or permission response; no session/prompt is submitted", request(method, params, timeout, undefined, undefined, undefined, receive)),
                sessionId, INIT_TIMEOUT);
              selectingModel = false;
            }

            // L6: a prewarm sends no prompt, so it sends no effort request, opens no fresh session and writes no key; the real turn runs the A-steps.
            if (turn.prewarm) {
              /* nothing */
            } else if (support.modelVariants) {
              const result = await applySessionEffort({
                choice: cliTurn.variant === undefined ? { kind: "decides" } : { kind: "explicit", value: cliTurn.variant },
                sessionId: () => sessionId!,
                openedNew: () => sessionOpenedNew,
                option: () => modelControls.variantOption(),
                set: async (configId, value) => {
                  let answer: unknown;
                  await effortCall("session/set_config_option", { sessionId, configId, value }, INIT_TIMEOUT, response => { answer = response; modelControls.receive(response); });
                  return answer;
                },
                openFresh: openEffortFresh,
                touch: effortStore,
                halted: turnHalted,
                record: () => {},
              });
              if (result.outcome === "set") effortBound = result.bound;
              if (result.outcome === "fallback") effortFallback = { wanted: result.wanted, miss: result.miss };
            } else if (cliTurn.variant !== undefined) {
              const option = modelControls.variant(cliTurn.variant);
              if (option.currentValue !== cliTurn.variant) throw new Error(`${ENGINE} did not confirm thinking ${cliTurn.variant}`);
            }
            preparePrompt = async () => {
              const sessionId = currentSessionId();
            selectingModel = true;
            pinConfirmed = !explicitPick || selectedModel !== null;
            if (localPick && !localPick.current()) throw new Error(modelUnavailable(localPick.model).message);
            if (support.configureSession) {
              if (Array.isArray(sessionResult?.models?.availableModels) && proc) proc.sessionModels = sessionResult.models.availableModels;
              const pick = proc?.catalogPick;
              const pin = pick?.confirmation;
              let changeAtReply = pick?.modelChange;
              const loading = proc?.loadingSession;
              const loadModel = sessionResult?.models?.currentModelId;
              const requireModelConfirmation = Boolean(loading && (loading.switches
                || (loadModel && loadModel !== cliTurn.model) || (changeAtReply?.sessionId === sessionId && changeAtReply.modelId !== cliTurn.model)));
              const kept = !requireModelConfirmation && reused && !crossThread && sessionResult === null && !turn.engineCommand &&
                pick?.id === cliTurn.model && pin?.reuse && pin.sessionId === sessionId ? pin : undefined;
              let switchesAtReply = 0;
              // A room member's turn carries no history row that could prove a new chat.
              const firstPrompt = () => !reused && sessionOpenedNew && promptWrites === 0 && !turn.resumeCursor && !turn.roomMember
                && !turn.transcript?.some(row => row.role === "user" && (!turn.ownerMessageId || row.id !== turn.ownerMessageId));
              let acceptedModel: string | undefined = sessionResult?.models?.currentModelId;
              const configured = kept?.reuse === "pin" ? kept.wireModel : await support.configureSession({
                keptLaunchModel: kept?.wireModel,
                request: (method, params, timeoutMs) =>
                  NotModelRequest("ACP initialization, session configuration, cancellation, filesystem or permission response; no session/prompt is submitted",
                    request(method, params, timeoutMs ?? SESSION_CONFIG_TIMEOUT, undefined, undefined, undefined,
                      method === "session/set_model" ? answer => {
                        if (pick) changeAtReply = pick.modelChange;
                        if (loading) switchesAtReply = loading.switches;
                        const wanted = (params as { modelId?: string }).modelId;
                        // Legacy ACP acknowledges an exact set_model with an empty result object.
                        acceptedModel = wanted && acceptsModel(answer, wanted) ? wanted : undefined;
                      } : undefined)),
                sessionId,
                config: turnConfig,
                turn: cliTurn,
                sessionModels: Array.isArray(sessionResult?.models?.availableModels)
                  ? sessionResult.models.availableModels
                  : proc?.sessionModels ?? [],
                ...(typeof sessionResult?.models?.currentModelId === "string"
                  ? { currentModelId: sessionResult.models.currentModelId }
                  : {}),
                env,
                fluxRouted: fluxRoutedTurn,
                firstPrompt,
                requireModelConfirmation,
                ...(support.modelsUpdateNotification ? { awaitModelsUpdate } : {}),
                cancelled: turnHalted,
                recordModelPin: (fields) => lifecycle.record("model_pin", { method: "session/set_model", ...fields }),
              });
              const launchModel = typeof configured === "object" ? configured.launchModel : undefined;
              const wireModel = typeof configured === "object" ? configured.launchModel : configured;
              if (loading?.switches && (loading.switches !== switchesAtReply || typeof configured !== "string"))
                throw new Error(`${ENGINE} changed model before the prompt`);
              if (proc) delete proc.loadingSession;
              // A cold refusal leaves the original answer in force only if no intervening change revoked it.
              keptFuigoPin = kept !== undefined && (kept.reuse === "pin" || launchModel !== undefined);
              fuigoPromptPin = keptFuigoPin ? kept : undefined;
              if (pick && !keptFuigoPin) {
                if (typeof wireModel === "string" && cliTurn.model === pick.id) {
                  const plan = fuigoSignInOf(pick.id);
                  if (plan && wireModel !== pick.id && !samePlanContext) throw new Error("Fuigo could not confirm the same sign-in. The message was not sent.");
                  // A bare id in model_changed is a different picker entry, even when set_model returned that id.
                  fuigoPromptPin = { sessionId, wireModel: plan ? pick.id : wireModel,
                    reuse: plan || turn.engineCommand ? false : launchModel === undefined ? "pin" : "launch" };
                  const change = pick.modelChange;
                  // No set_model reply replaced an earlier change when the launch model stays in use, so any change counts,
                  // and on a new process also one that came before the session's own id was known.
                  if (change && (launchModel !== undefined || change !== changeAtReply) && (firstPrompt() || change.sessionId === sessionId) && change.modelId !== pick.id && change.modelId !== fuigoPromptPin.wireModel) delete pick.confirmation;
                  else pick.confirmation = fuigoPromptPin;
                } else delete pick.confirmation;
              }
              if (cliTurn.model && (DRIVER_KIND === "fuigoAgent" ? wireModel : (launchModel ?? acceptedModel) === cliTurn.model)) {
                selectedModel = cliTurn.model;
                pinConfirmed = true;
              }
            }
            if (explicitPick && (!pinConfirmed || !resolvedModel || selectedModel !== resolvedModel || (localPick && !localPick.current()))) {
              throw new Error(modelUnavailable(localPick?.model ?? explicitPick).message);
            }
            selectingModel = false;
            postureModes = sessionResult?.modes;
            await syncSessionPosture(sessionId);
            };
            await preparePrompt();
          } catch (error) {
            // session.started is the only place the resume cursor is recorded,
            // so a rejected setting must not orphan a session we just created.
            // A replacement that was never prompted gives the cursor back first (ACP-EFFORT P4).
            if (error === EFFORT_HALT) { replacement?.finish("none"); if (state.settled) return ACP_SETUP_HALTED; settleHalted(); return ACP_SETUP_HALTED; }
            replacement?.finish("none");
            if (!(error instanceof CommandNeedsSession)) emitSessionStarted();
            throw error;
          }
          requireCommandSession();
          if (adoptedShims && mountRelay?.adoptionLost) return replaceKept();
          if (sessionOpenedNew && replacedWithReplay()) publishReplayOnWrite = () => emitSessionStarted(true);
          else emitSessionStarted();
          if (postureEpoch > 0) recordPostureAck(DRIVER_KIND, instanceId, threadId, turnId, appliedPermission ?? turn, 'replacement-session');
          // A stop while the session was being set up (a model pin can wait for the engine's catalog) ends the turn here:
          // nothing is prompted after it.
          if (state.settled) return ACP_SETUP_HALTED;
          if (turnHalted()) { settleHalted(); return ACP_SETUP_HALTED; }
          // Fuigo: the servers in `mcpServers` start connecting at
          // session/new; prompting before they settle hands the model a
          // "currently connecting, do not use" reminder on its first step.
          // A reused session whose servers did not change was not
          // re-established, and the engine sends nothing for it.
          // A reused process already waited, before its tree check.
          if (support.mcpReadyNotification && mcpServers.length && sessionId && mcpEstablished && !mcpReadyWaited) {
            if (!(await waitMcpReady())) return ACP_SETUP_HALTED;
          }
          // An engine that connects to the servers it is handed but says nothing
          // about them (mcpListedWait): Murage's own servers say it instead, by
          // their markers. Only the servers handed this turn are waited for, at
          // most MCP_LISTED_WAIT_MS, and a wait that ran out is logged and
          // forgotten (the next cold turn waits again).
          else if (!support.mcpReadyNotification && support.mcpListedWait && mcpListedPaths.length && sessionId && mcpEstablished && !mcpReadyWaited) {
            mcpReadyWaited = true;
            const quietKey = acpBuildKey(DRIVER_KIND, init ?? proc?.initResult, () => claudeExecutableIdentity(config.cli, env));
            const capMs = (acpMcpQuiet.get(quietKey) ?? 0) >= MCP_LISTED_QUIET_AFTER ? Math.min(mcpListedWaitMs(), MCP_LISTED_QUIET_WAIT_MS) : mcpListedWaitMs();
            const mcpDone = turnTrace(threadId).span("mcp.listed.wait", { servers: mcpListedPaths.length });
            const startedAt = Date.now();
            const missing = () => mcpListedPaths.filter(path => !mountRelay?.mountUnavailable(mcpListedNames.get(path)!) && !mcpMarkerReady(path));
            while (missing().length && Date.now() - startedAt < capMs && !state.settled && !state.cancelRequested) {
              await new Promise((resolve) => setTimeout(resolve, MCP_LISTED_POLL_MS));
            }
            if (state.settled) return ACP_SETUP_HALTED;
            if (state.cancelRequested) { settle(true, "cancelled"); return ACP_SETUP_HALTED; }
            const left = missing();
            // a marker from any of this turn's servers means the build does announce its servers: the quiet count starts over
            if (left.length < mcpListedPaths.length) acpMcpQuiet.delete(quietKey);
            else if (left.length) {
              const quiet = (acpMcpQuiet.get(quietKey) ?? 0) >= MCP_LISTED_QUIET_AFTER;
              acpMcpQuiet.set(quietKey, (acpMcpQuiet.get(quietKey) ?? 0) + 1);
              // a quiet build that answers late is heard: the first marker that shows up (within the cap, after the turn went ahead) ends the quiet
              if (quiet) {
                const heard = setInterval(() => { if (mcpListedPaths.some((path) => mcpMarkerReady(path))) { acpMcpQuiet.delete(quietKey); clearInterval(heard); } }, 250);
                heard.unref?.();
                setTimeout(() => clearInterval(heard), mcpListedWaitMs()).unref?.();
              }
            }
            mcpOutcome = left.length ? "timeout" : gateListed() ? "ready" : "own_ready";
            mcpDone(mcpOutcome);
            lifecycle.record(mcpOutcome === "ready" ? "mcp_ready" : mcpOutcome === "own_ready" ? "mcp_ready_own" : "mcp_ready_timeout");
            if (left.length) {
              const names = left.map(path => mcpListedNames.get(path) ?? "server");
              console.warn(`[acp] ${DRIVER_KIND} thread=${threadId}: Murage's MCP servers not listed by the engine after the ${capMs} ms cap (${names.join(", ")}); ${boundMounted ? "refusing this turn" : "prompting now"}`);
            }
          }
          // Intent warm: the engine is up with its session established and its MCP
          // servers ready. Settle parks it (held for one window); no prompt is sent.
          const activeMount = (server: { name: string }) => !mountRelay?.mountUnavailable(server.name);
          // design-1022-grokwarm r2 C3: a wait that ran out refuses here only when the engine cannot name its servers;
          // one that answers the per-server list is judged below, by its REQUIRED servers alone. rel/1023 (winfu boundListDecides): a warm-up never
          // waits on that list, so a warm-up whose ready wait ran out is still refused here, as in H and in winfu.
          // 1.0.24 winfirst (MAIN: owner turns pass; memory not ready = answer without memory, never write past the fence): a decided
          // owner turn lets go of an unproven memory mount like any other required mount (retired: its ingress and connection close, the
          // bot is told). Every other audience keeps Murage memory required even once the relay dropped it, and is refused without it.
          const retryStartup = turn.usageFeature === "routine" && !turn.prewarm && !kept && !stopWasAsked();
          const markerProven = (name: string) => mcpListedPaths.some(path => mcpListedNames.get(path) === name && mcpMarkerReady(path));
          if (boundMounted && !(!turn.prewarm && support.mcpListMethod && sessionId) &&
            (delegatedAgentsUnavailable() || mcpOutcome === "timeout" && mcpServers.some(server => activeMount(server) && !optionalRouteMount(server.name)))) {
            // 1.0.24 acpready (Astra tip audit 01a40ecea3 High 2; MAIN: owner turns are never refused for tool readiness, start with what is
            // ready): an engine with no per-server list (Gemini, OpenCode, Droid, Kimi, Qwen) has only the markers as proof, and the owner
            // fallback below sits in the list branch it never reaches. A decided owner turn retires here each required mount still live with
            // no marker (ingress and connection closed, the bot told) and runs with what is ready; a slow optional server connects in the
            // background, as in the list branch. A name dropMount refuses stays and the turn still refuses (fail closed). A warm-up, a
            // Stop and every other audience keep the refusal.
            const ownerTakesReady = !turn.prewarm && !!mountRelay && ownerTurn && !state.cancelRequested && !stopWasAsked();
            const unprovenRequired = () => mcpServers.filter(server => activeMount(server) && requiredMountNames.has(server.name) && !markerProven(server.name)).map(server => server.name);
            if (retryStartup) {
              if (unprovenRequired().length) {
                await new Promise(resolve => setTimeout(resolve, ROUTINE_MCP_RETRY_MS));
                if (state.settled) return ACP_SETUP_HALTED;
              }
              if (!unprovenRequired().length) mcpOutcome = gateListed() ? "ready" : "own_ready";
            }
            if (ownerTakesReady && !stopWasAsked()) for (const name of unprovenRequired()) mountRelay!.retireSettledMount(name, "unknown");
            if (!ownerTakesReady || unprovenRequired().length || delegatedAgentsUnavailable()) {
              state.mcpReadiness = "unknown";
              if (turn.releaseBinding) refuseDirect(turn, "7292");
              throw new Error("MEMORY_CONTEXT_REVOKED");
            }
          }
          if (turn.prewarm) {
            console.info(`acp prewarm thread=${threadId} engine=${DRIVER_KIND}`);
            settle(true, null, "turn_complete");
            return ACP_SETUP_HALTED;
          }
          // Murage's required servers, one by one (the readiness signal above
          // covers all servers at once, with no names): what is still not ready
          // when the wait ends refuses the turn, or, for the decided owner, is
          // let go and the bot is told plainly what is missing.
          let requiredMissing: string[] | null = null;
          /** Required servers the engine's list did not name: their readiness is unknown. */
          let absentRequired: string[] = [];
          let browserLoading = false;
          // (ownerTurn, above: only the decided owner lets go of an unproven memory mount.)
          const heldMemory = (name: string) => name === "murage-memory" || name === ownedMemoryAlias;
          const requiredNames = mcpServers.filter(server => activeMount(server) || heldMemory(server.name)).map(server => server.name).filter(name => requiredMountNames.has(name));
          // Fuigo 1.0.47: a held server is read from the list even when no mount of Murage's is being checked. Its card is
          // ambient (no turn waits on it), so the read runs beside the prompt: awaiting it would put one more round trip
          // between session start and prompt submission on every turn, with nothing to gate on its answer.
          // 1.0.26 GH03 (MAIN-RULING n4:23770/:23801): an added server (not Murage-required, not an optional browser/computer route) that
          // the first-prompt wait above left behind is judged by the list below: one the engine still names as starting is waited for.
          const addedNames = mcpServers.filter(server => activeMount(server) && !requiredMountNames.has(server.name) && !optionalRouteMount(server.name)).map(server => server.name);
          const addedMayWait = mcpReadyWaited && mcpOutcome !== "ready" && addedNames.length > 0;
          if (support.mcpToggleMethod && support.mcpListMethod && sessionId && !(requiredNames.length || boundMounted || addedMayWait)) void readStates().catch(() => undefined);
          if (support.mcpListMethod && sessionId && (requiredNames.length || boundMounted || addedMayWait)) {
            // Connected apps count as ready only once the engine holds the real tool list: the bridge files a
            // marker while it holds only a stand-in, and the engine's own status says "ready" either way.
            const composioRefs = catalogServers.flatMap((server) => {
              const ref = isConnectedAppsServer(server.name) ? connectorMountRefOfEnv(Object.fromEntries(server.env.map((entry) => [entry.name, entry.value])), threadId) : null;
              return ref ? [ref] : [];
            });
            const holdsStandIn = (name: string) => isConnectedAppsServer(name) && composioRefs.length > 0 && anyMountHoldsStandIn(composioRefs);
            const statusNotReady = (states: Map<string, string>) => requiredNames.filter(name => states.has(name) && states.get(name) !== "ready");
            // design-1022-grokwarm r2 C3: only Murage's REQUIRED servers (agents, memory, connected apps) can refuse or hold
            // a turn, bound or not; a slow non-required server connects in the background and never refuses it.
            // 1.0.23 winfirst: read live. A required mount the relay retires during the wait (its child exited on a cold first turn) is
            // no longer one this turn can have: before, the list taken before the wait still named it and refused the owner's first turn.
            // Murage memory is never let go for any audience but the decided owner, whatever its name (the relay itself may drop a plain
            // "murage-memory" whose child exited): without it that turn refuses.
            // (1.0.24, Astra de2de9f7cc High: only the decided owner's turn reads the relay live; every other audience keeps the list taken
            // before the wait, so a required mount that died during it still refuses that turn, as on base.)
            // (Someone else's turn goes on without a group, never the memory, whose next connection is waited for and never comes.)
            const waitedFor = new Set<string>();
            const checkedNames = () => requiredNames.filter(name => !(ownerTurn || waitedFor.has(name)) || !mountRelay?.mountUnavailable(name));
            const notReady = (states: Map<string, string>) => checkedNames().filter(name => states.has(name) && (states.get(name) !== "ready" || holdsStandIn(name) || !!mountRelay?.mountUnavailable(name)));
            // (1.0.23 winfirst: a kept memory mount the relay already let go is not ready, whatever the engine's last list said.)
            // A required server the list does not name at all is unknown, not ready.
            const absentFrom = (states: Map<string, string>) => checkedNames().filter(name => !states.has(name));
            const gateStartedAt = Date.now();
            // Everything the wait learned, one line per turn, as the Claude gate logs it: fixed words, counts and server names only.
            // Every group promised to this turn that the relay let go, or that is still awaited: never "ready".
            const letGo = () => mcpServers.filter(server => !activeMount(server) || mountRelay?.reconnecting(server.name)).map(server => server.name);
            let named: string[] = []; // those the last gate line named
            const logGate = (states: Map<string, string> | null, missing: string[]) => {
              named = letGo();
              const buildKey = proc?.mcpBuildKey;
              const gate: AcpMcpGateFacts = {
                threadId, engine: DRIVER_KIND, waitedMs: mcpWaitedMs + Date.now() - gateStartedAt, waitOutcome: mcpOutcome,
                required: requiredNames, mounted: mcpServers.map(server => server.name),
                missing: [...new Set([...missing, ...letGo()])],
                standIn: requiredNames.filter(holdsStandIn), states, details: states ? listDetails.get(states) ?? null : null,
                ...(states ? {} : { unchecked: buildKey && acpMcpListUnsupported.has(buildKey) ? "unsupported" as const : "no-answer" as const }),
              };
              if (!acpMcpGateWorthLogging(gate)) return;
              const line = acpMcpGateLine(gate);
              console.info(line);
              appendNative(threadId, { dir: "out", source: SOURCE, msg: { mcpGate: line } });
            };
            // A mounted turn's gate never decides on silence after the engine answered once: the last list it gave stands.
            let states = (await readStates()) ?? (boundMounted ? lastListed : null);
            if (state.settled) return ACP_SETUP_HALTED;
            const coldSession = !reused && !kept && !reconnect;
            const reportedStarting = (now: Map<string, string> | null, name: string) => !!now && listDetails.get(now)?.get(name)?.reason === "starting";
            // A session-wide notice can precede registration. If every required mount is still starting, keep the startup window.
            const wholeLoss = (): boolean => {
              if (!(ownerTurn && sessionTools.length && coldSession && !turn.prewarm && !turnHalted()
              && proc && mcpDeadline !== null && Date.now() < mcpDeadline && !acpMcpListUnsupported.has(proc.mcpBuildKey ?? "")
              && sessionTools.some(name => mountRelay?.mountUnavailable(name) || !reportedStarting(states, name))
              && sessionTools.every(name => mountRelay?.mountUnavailable(name) || proc?.mcpReadySessions.has(sessionId!) && states?.get(name) !== "ready"))) return false;
              reconnect = { until: mcpDeadline, published: sessionStarted ? sessionId : null };
              if (sessionStarted) reloadCursor = sessionId;
              logGate(states, notReady(states ?? new Map())); // the reply goes on with a fresh engine: say what this one lost
              lostBefore = letGo();
              replaceProcess(proc, "mcp_ready_timeout");
              return true;
            };
            if (wholeLoss()) return await retryOnFreshRelay() ?? ACP_SETUP_HALTED;
            // 1.0.21 selfheal-r2: an OPTIONAL bound mount (the browser, the computer, the phone...) the engine reports settled without
            // coming up (a browser that cannot start) is retired for this turn: the relay closes its ingress for good and the bot is told
            // (reportUnavailable). Left unproven it refused every turn as a memory refusal, for as long as that mount failed. A Murage-required
            // mount, one the list does not name, one still starting and a silent engine are not retired: they still refuse (fail closed).
            const retireSettledOptional = (now: Map<string, string> | null) => {
              if (!boundMounted || !now || !mountRelay) return;
              for (const server of mcpServers.filter(activeMount)) {
                const status = now.get(server.name) ?? "";
                if (!requiredMountNames.has(server.name) && MCP_SETTLED_NOT_READY.has(status)) mountRelay.retireSettledMount(server.name, status);
              }
            };
            retireSettledOptional(states);
            // 1.0.20 ctxrev: on a busy computer the engine still lists a mounted server as starting (or not yet at all) at the
            // first read. Read the engine's own list again inside the turn's window before deciding; a bound mount is never
            // reconnected and nothing is written meanwhile. A read that goes unanswered keeps the last list and the wait goes
            // on; a server the engine reports failed is not waited for; no read runs past the window. What is still not ready
            // when the wait ends is refused below, also when a Stop ended the wait: the ledger then decides between the
            // refusal row and the confirmed Stop (JOINT RULING STOP-VS-REFUSAL), never this driver.
            const boundUnproven = (now: Map<string, string>) => boundMounted && checkedNames().length > 0 && (notReady(now).length > 0 || absentFrom(now).length > 0);
            const boundStarting = (now: Map<string, string>) => absentFrom(now).length > 0 || notReady(now).some(name => !MCP_SETTLED_NOT_READY.has(now.get(name)!));
            // 1.0.26 GH03: the same rule for an added server the list names as starting (named, not ready, not settled). One the list does
            // not name, or reports failed, is not waited for here (it had the first-prompt bound). It never refuses the turn: past the bound
            // the turn starts with what is ready (only boundUnproven refuses below).
            const addedStarting = (now: Map<string, string>) => addedMayWait ? addedNames.filter(name => now.has(name) && now.get(name) !== "ready" && !MCP_SETTLED_NOT_READY.has(now.get(name)!)) : [];
            let coldStartExpired = false;
            const tellGone = (names: string[]) => {
              state.toolsUnavailable = unavailableLabels(names.map(name => heldMemory(name) ? "murage-memory" : isConnectedAppsServer(name) ? "murage_connectors" : "agents"));
              if (!stopWasAsked()) mountRelay?.reportUnavailable(() => base(threadId, turnId), emit, state.toolsUnavailable);
            };
            // A tool group the engine is reloading, an optional one too: waited for inside the first window only, until it is connected and lists.
            const relisting = () => mcpServers.filter(server => activeMount(server) && !requiredMountNames.has(server.name) && mountRelay?.reloaded(server.name)
              && states?.has(server.name) && states.get(server.name) !== "ready" && !MCP_SETTLED_NOT_READY.has(states.get(server.name)!)).map(server => server.name);
            let relistUntil = Infinity;
            const reconnecting = () => {
              const closed = mcpServers.map(server => server.name).filter(name => mountRelay?.reconnecting(name));
              for (const name of closed) if (!heldMemory(name)) waitedFor.add(name);
              return closed.length > 0 || Date.now() < relistUntil && relisting().length > 0;
            };
            const giveUpLost = () => {
              const lost = mcpServers.filter(server => mountRelay?.reconnecting(server.name)).map(server => server.name);
              mountRelay?.giveUpLost();
              if (states && !boundUnproven(states) && !stopWasAsked()) for (const name of relisting()) if (mountRelay!.retireSettledMount(name, states.get(name)!)) states.set(name, "unavailable");
              for (const name of lost) if (mountRelay?.mountUnavailable(name)) states?.set(name, "unavailable");
            };
            if (states && (boundUnproven(states) || addedStarting(states).length > 0 || reconnecting())) {
              mcpDeadline ??= Date.now() + mcpRecoveryMs();
              // 1.0.22 winfu: the turn's own window first, as before. Past it the wait goes on only while every unproven mount is
              // one the engine itself lists as starting (named, not settled), up to the bound-starting wait measured from the
              // turn's first readiness check: a cold computer needs that long to bring the mounts up, and refusing at the first
              // window ended the owner's turn with "Murage couldn't start this reply" moments before the mounts answered. A mount
              // the list does not name, or one it reports failed, keeps the first window for the whole turn (unknown or failed, not starting).
              const firstUntil = Math.min(Date.now() + mcpReconnectWaitMs(), mcpDeadline);
              relistUntil = firstUntil;
              const startingUntil = reconnect?.until ?? keptDeadline ?? Math.max(firstUntil, mcpDeadline - mcpRecoveryMs() + mcpBoundStartingWaitMs());
              // (GH03: the same "every unproven mount is starting" test covers added servers: one failed or unnamed beside a starting one
              // keeps the first window.)
              const addedSettledOrAbsent = (now: Map<string, string>) => addedMayWait && addedNames.some(name => !now.has(name) || MCP_SETTLED_NOT_READY.has(now.get(name)!));
              const until = (now: Map<string, string>) => absentFrom(now).length === 0 && notReady(now).every(name => !MCP_SETTLED_NOT_READY.has(now.get(name)!)) && !addedSettledOrAbsent(now) ? startingUntil : firstUntil;
              mcpGateDeciding = true;
              // GH03: the owner sees the wait for an added server: the existing wait chip, its own words (claude.ts onSlow).
              const chipWaiting = addedStarting(states);
              const chipId = chipWaiting.length ? `mcp-wait-${turnId}` : null;
              if (chipId) emit({ ...base(threadId, turnId), type: "item.started", itemType: "tool", origin: "murage", itemId: chipId, title: mcpWaitChipTitle(unavailableLabels(chipWaiting)) });
              while (((boundUnproven(states) && boundStarting(states)) || addedStarting(states).length > 0 || reconnecting()) && !state.settled && !stopWasAsked()) {
                if (reconnecting() && Date.now() >= firstUntil) giveUpLost();
                const pause = Math.max(reconnecting() ? 50 : 0, until(states) - Date.now());
                if (pause <= 0) break;
                await new Promise(resolve => setTimeout(resolve, Math.min(250, pause)));
                const left = Math.max(reconnecting() ? 50 : 0, until(states) - Date.now());
                if (left <= 0 || state.settled || stopWasAsked()) break;
                const next = await readStates(Math.min(3_000, left));
                if (next) { states = next; retireSettledOptional(states); }
                else if (proc?.mcpBuildKey && acpMcpListUnsupported.has(proc.mcpBuildKey)) break; // no list to read: nothing more to learn
              }
              // Give a late required mount one last list request before retirement. Never reopen a closed route.
              if (retryStartup && boundUnproven(states) && !state.settled && !stopWasAsked()) {
                await new Promise(resolve => setTimeout(resolve, ROUTINE_MCP_RETRY_MS));
                if (!state.settled && !stopWasAsked()) states = await readStates() ?? states;
              }
              coldStartExpired = coldSession && startingUntil > firstUntil && until(states) === startingUntil && Date.now() >= startingUntil;
              // 1.0.27: only at the wait's own end, and no wait is added (AcpSupport.mcpWaitOver).
              if (mountRelay && !state.settled && !stopWasAsked() && Date.now() >= until(states)) {
                support.mcpWaitOver?.(states, mountRelay, mcpServers.filter(activeMount).map(server => server.name)
                  .filter(name => states!.has(name) && states!.get(name) !== "ready" && !MCP_SETTLED_NOT_READY.has(states!.get(name)!)),
                  name => ownerTurn || !requiredMountNames.has(name), mcpWaitedMs + Date.now() - gateStartedAt);
              }
              if (chipId) emit({ ...base(threadId, turnId), type: "item.completed", itemType: "tool", itemId: chipId, ok: addedStarting(states).length === 0 });
              if (state.settled) { mcpGateDeciding = false; return ACP_SETUP_HALTED; }
            }
            giveUpLost();
            if (state.settled) return ACP_SETUP_HALTED;
            if (DRIVER_KIND === "fuigoAgent" && sessionTools.every(name => mountRelay?.mountUnavailable(name)) && wholeLoss()) {
              mcpGateDeciding = false; // this check is over: a Stop while the fresh engine starts ends the turn at once
              return await retryOnFreshRelay() ?? ACP_SETUP_HALTED;
            }
            // Some native builds announce readiness but do not implement
            // mcp/list. A positive all-mounted notification or every named
            // tools/list receipt is still proof. A partial/error list always
            // wins over that aggregate signal; silence never supplies proof.
            // 1.0.23/1.0.24 winfirst (MAIN: an owner turn during setup gets what is ready, never an early refusal): past the bounded wait, a
            // decided owner turn retires each required mount that is still not proven (failed, still starting, or not named), memory included,
            // and runs; the bot is told (reportUnavailable). A retired mount's ingress and connection are closed, so nothing reaches it past the
            // fence. dropMount decides which names may go; a name it refuses stays and the turn still refuses (fail closed). Every other
            // audience keeps the refusal. An engine that never answered the list leaves each mount's own ready marker as the only proof: an
            // owner turn retires a required mount without one and is then judged by the markers of what is left (silence still proves nothing).
            // Partial service can name a missing mount. An empty set must never become proof by retiring the last required mount.
            const markersOnly = !states && acpMcpListUnsupported.has(proc?.mcpBuildKey ?? "");
            const missingTools = sessionTools.filter(name => mountRelay?.mountUnavailable(name) || holdsStandIn(name)
              || (markersOnly ? !markerProven(name) : states?.get(name) !== "ready"));
            const noTools = missingTools.length > 0 && (reconnect !== undefined || missingTools.length === sessionTools.length)
              && (ownerTurn || !missingTools.every(name => waitedFor.has(name) && mountRelay?.mountUnavailable(name)));
            if (missingTools.length && states) {
              mcpOutcome = "timeout";
              absentRequired = absentFrom(states);
            }
            // An expired cold start can answer after retirement. A settled empty inventory still cannot prove readiness.
            const ownerTakesReady = !!mountRelay && ownerTurn && !state.cancelRequested && !stopWasAsked()
              && (!noTools || coldStartExpired && missingTools.every(name => reportedStarting(states, name)));
            // (A marker a mount wrote before the relay let it go proves nothing here: silentOwner is a decided owner turn, so checkedNames()
            // never holds a mount the relay let go, memory included; ASTRA/FABLE ce3846560b High.)
            if (ownerTakesReady && states && boundUnproven(states)) {
              for (const name of new Set([...notReady(states), ...absentFrom(states)])) mountRelay!.retireSettledMount(name, states.get(name) ?? "unknown");
            }
            const silentOwner = ownerTakesReady && !states && mcpOutcome !== "ready";
            if (silentOwner) for (const name of checkedNames().filter(name => !markerProven(name))) mountRelay!.retireSettledMount(name, "unknown");
            // (1.0.24 winfirst, Astra 4c3a3f46f3 High: the ready waits skip a mount the relay let go, :7318 "no active mount" and the marker
            // wait, so "ready" is reached with a held memory mount dead; that turn still refuses.)
            // The owner fallback may retire the agents mount, but a delegation still needs it.
            const refusalDue = boundMounted && (noTools && !ownerTakesReady || delegatedAgentsUnavailable() || checkedNames().length > 0 && (states ? boundUnproven(states)
              : silentOwner ? !checkedNames().every(markerProven) : mcpOutcome !== "ready" || checkedNames().some(name => !!mountRelay?.mountUnavailable(name))));
            mcpGateDeciding = false;
            if (state.cancelRequested && !refusalDue) { settle(true, "cancelled"); return ACP_SETUP_HALTED; }
            if (refusalDue) {
              // Keep the native readiness facts on the terminal receipt even
              // when the consuming gate refuses before any prompt is sent.
              if (!states || absentFrom(states).length) state.mcpReadiness = "unknown";
              if (noTools) {
                tellGone(missingTools);
              } else if (states) state.toolsUnavailable = unavailableLabels(statusNotReady(states));
              // 1.0.22 winfu: the refused gate says what it saw (server names and fixed status words only), like the gate that passes;
              // before, a refused turn left only "ledger refusal cause=checking:not-built" in server.log.
              logGate(states, noTools ? missingTools : states ? [...new Set([...notReady(states), ...absentFrom(states)])] : []);
              if (turn.releaseBinding) refuseDirect(turn, "7352", missingTools.length > 0);
              throw new Error("MEMORY_CONTEXT_REVOKED");
            }
            if (states) {
              // 1.0.26 L3 (KILLLIST-1025 A8, MAIN-RULING n4:13396): no per-thread backoff and no reconnect here. Past the refusal above
              // a mounted turn has nothing required still not ready (the decided owner retired it, every other audience was refused), and
              // only a mounted turn names a required server, so a reconnect at this point never had a server to reconnect.
              browserLoading = DRIVER_KIND === "fuigoAgent" && optionalRouteMount("browser") && mcpServers.some(server => server.name === "browser")
                && !mountRelay?.mountUnavailable("browser") && states.get("browser") === "initializing";
              const absent = absentFrom(states);
              if (absent.length) absentRequired = absent;
              // A server that is ready but still on the stand-in list is not "unavailable": its tools work (a call
              // waits for the real list), so the bot is not told they are missing.
              const unavailable = statusNotReady(states);
              requiredMissing = unavailable.length || !absent.length ? unavailableLabels(unavailable) : null;
              if (requiredMissing?.length) state.toolsUnavailable = requiredMissing;
              logGate(states, unavailable);
            } else logGate(null, []);
            const back = lostBefore.filter(name => !letGo().includes(name));
            if (back.length) console.info(`acp mcp recovered thread=${threadId} engine=${DRIVER_KIND} by=fresh-engine groups=${back.join(",")}`);
            lostBefore = [];
            /** The engine's own list once more, right before the prompt: the folder's yes or a card can have reloaded the servers since. */
            if (DRIVER_KIND === "fuigoAgent") lastLook = async () => {
              const until = Date.now() + mcpReconnectWaitMs();
              lastLooking = true;
              // A group the check above saw ready and the engine no longer lists so is being reloaded, also before its close is heard here.
              const ready = new Set([...states ?? []].filter(([, status]) => status === "ready").map(([name]) => name));
              const again = () => mcpServers.map(server => server.name).filter(name => ready.has(name) && !mountRelay?.mountUnavailable(name) && states?.has(name) && states.get(name) !== "ready");
              const open = () => mcpServers.some(server => mountRelay?.reconnecting(server.name)) || again().length > 0;
              for (;;) {
                states = (await readStates()) ?? states;
                if (!open() || Date.now() >= until || state.settled || state.cancelRequested) break;
                await new Promise(resolve => setTimeout(resolve, 50));
              }
              if (state.settled || state.cancelRequested) return;
              mountRelay?.giveUpLost();
              // Every group the owner's reply needs is gone, one of them since the check above: one fresh engine, with a start of its own, before anything is sent without them.
              if (ownerTurn && sessionTools.some(name => !named.includes(name)) && sessionTools.every(name => mountRelay?.mountUnavailable(name) || again().includes(name))) {
                mcpDeadline = Date.now() + mcpRecoveryMs();
                if (wholeLoss()) return await retryOnFreshRelay() ?? ACP_SETUP_HALTED;
                logGate(states, sessionTools);
                tellGone(sessionTools);
                if (turn.releaseBinding) refuseDirect(turn, "7352", true);
                throw new Error("MEMORY_CONTEXT_REVOKED");
              }
              for (const name of again()) if (!mountRelay!.retireSettledMount(name, states!.get(name)!)) throw new Error("MEMORY_CONTEXT_REVOKED");
              if (letGo().some(name => !named.includes(name))) logGate(states, []);
            };
          }
          if (state.settled) return ACP_SETUP_HALTED;
          awaitReload();
          // The process tree before the prompt goes out (MCP servers included): a
          // child beyond it once the turn settles is the turn's leftover work.
          // A fresh process takes its listing now; a reused one already holds
          // its verified baseline (plus verified MCP replacements) from the
          // check above. The listing must FINISH before the prompt is written:
          // one read after it can already hold the turn's own leftover child
          // and count it as baseline.
          if (proc && poolable && !reused) {
            proc.turnBaseline = engineProcessPid(proc.child) ? descendantIdentities(engineProcessPid(proc.child)!).catch(() => null) : Promise.resolve(null);
            await proc.turnBaseline;
            if (state.settled) return ACP_SETUP_HALTED;
            if (state.cancelRequested) { settle(true, "cancelled"); return ACP_SETUP_HALTED; }
          }
          const record = acpSetupRecord({ nativeSessionId: sessionId, reused, promptRewritten: promptTurn !== setupEntryTurn,
            modelPinConfirmed: pinConfirmed, failedServers: requiredMissing, absentServers: absentRequired, mcpOutcome, browserLoading });
          support.observeSetup?.(record, { threadId, turnId });
          return afterSetup({ record, requireCommandSession });
        };
        (async () => {
          // under a held write lock no check or fence below could write its record: the session is set up once the turn is accepted
          if (turn.whenAccepted) await turn.whenAccepted();
          if (state.settled) return;
          while (!externalHalt()) {
          try {
            if (boundMounted && !mountRelay) {
              if (reused && !(mountedReuse() && pscopeEligible(proc))) {
                if (turn.releaseBinding) refuseDirect(turn, "6797");
                throw new Error("MEMORY_CONTEXT_REVOKED");
              }
              holdWait.signal = approvalDeliveryStop.signal;
              mountRelay = await CliMountRelay.create(turn, preparedMounts!, {}, null, undefined, ownedRelay => {
                mountRelays.set(ownedRelay, { threadId, turnId });
                void ownedRelay.stopped.then(() => mountRelays.delete(ownedRelay));
              }, holdWait);
              if (mountedReuse()) mountRelay.rememberHandshake();
              if (state.settled || state.cancelRequested) { mountRelay.retire(); await mountRelay.finish(); return; }
              if (reused && kept) {
                const taken = proc!;
                // A silent replay leaves the rest of the send's readiness window for the cold engine to connect.
                const replayUntil = Math.min(keptDeadline!, sentAt + mcpOwnReadyWaitMs());
                adoptedShims = await mountRelay.adopt(kept, replayUntil, approvalDeliveryStop.signal, () => {
                  closeProcess(threadId, taken, "kept-shims-changed");
                  for (const pending of rpcPending.values()) {
                    if (pending.timer) clearTimeout(pending.timer);
                    if (pending.idleTimer) clearTimeout(pending.idleTimer);
                    pending.reject(new Error("KEPT_SHIMS_CHANGED"));
                  }
                  rpcPending.clear();
                });
                if (externalHalt()) { settleHalted(); return; }
                if (!adoptedShims || proc!.dead || proc!.closing) {
                  if (await replaceKept() === ACP_SETUP_HALTED) return;
                } else {
                  proc!.keptRelay = undefined;
                  attachHooks(proc!);
                  attachMountRelay();
                }
              } else {
                if (startsOnRelay && !proc) {
                  readRelayServers();
                  mcpLaunch.release = support.prepareMcpLaunch?.(env, { threadId, mcpServers: nativeMcpServers }) || undefined;
                  try { spawnFresh(true); } catch (error) { if (!child) mcpLaunch.release?.(); throw error; }
                }
                attachMountRelay();
              }
            }
            if (boundMounted && mountRelay) readRelayServers();
            // Catalog metadata is not a reconnect reason for engines that do
            // not consume budgets. A retained unchanged MCP process keeps its
            // existing readiness; budgeted turns always verify fresh paths.
            // Prompt composition runs as the boundary's own last job (no await between session.started and the prompt
            // write, exactly as when the setup was inline); RETRY is the budget rebuild's `continue`.
            const afterSetup = async (setup: { record: AcpSetupRecord; requireCommandSession: () => void }): Promise<typeof ACP_SETUP_RETRY | undefined> => {
            const { failedServers: requiredMissing, absentServers: absentRequired, mcpOutcome } = setup.record;
            const { requireCommandSession } = setup;
            const trustHeld = !!trustHold;
            if (trustHold) {
              // The bound runs from here, not from the launch: the request comes
              // after session/new, and a slow start must not use up the wait. The
              // timer only ends the wait; this path decides what happens next.
              if (releaseTrustHold) { const release = releaseTrustHold; trustHoldBound = setTimeout(release, FOLDER_TRUST_HOLD_MS); }
              await trustHold;
              trustHold = null;
              if (state.settled) return;
              if (state.cancelRequested) { settle(true, "cancelled"); return; }
            }
            const held = trustHeld || cardHolds.size > 0;
            // An open generation 2 card holds the first prompt until it closes.
            if (cardHolds.size) {
              while (cardHolds.size) await cardHolds.values().next().value!.held;
              if (state.settled) return;
              if (state.cancelRequested) { settle(true, "cancelled"); return; }
            }
            if (lastLook && (held || mcpServers.some(server => mountRelay?.reconnecting(server.name) || mountRelay?.reloaded(server.name)))) {
              const look = await lastLook();
              if (look) return look === ACP_SETUP_RETRY ? look : undefined;
            }
            mountRelay?.stopAwaiting(true);
            if (state.settled) return;
            if (state.cancelRequested) { settle(true, "cancelled"); return; }
            if (support.toolBudget && budgetRecord) {
              const { decision, fits } = decideBudget();
              if (decision.kind !== "ok") { budgetLog("pre-prompt", "no-room", undefined, decision.kind === "catalogUnknown" ? "unknown-catalog" : undefined); throw budgetFailure(decision.kind); }
              if (!fits) {
                if (prepromptDone || recoveryUsed) { budgetLog("pre-prompt", "catalog-changed"); throw budgetFailure("catalogChanged"); }
                prepromptDone = true;
                if (!await replaceForBudget(decision)) return;
                return ACP_SETUP_RETRY;
              }
              // Current names update disclosure without changing the installed permissions.
              const current = catalogSnapshot(), overlay = registerBusyloopPayloadSite("read", JSON.parse(env.OPENCODE_CONFIG_CONTENT!));
              const permission = overlay.permission ?? {};
              budgetDecision = { ...decision, restrictions: installedRestrictions, overlay,
                kept: current.flatMap(m => (m.tools ?? []).map(n => openCodeToolId(m.name, n))).filter(id => effectivePermission(permission, id) !== "deny"),
                hidden: Object.fromEntries(current.filter(m => m.tools).map(m => [m.name, m.tools!.filter(n => effectivePermission(permission, openCodeToolId(m.name, n)) === "deny")])),
                unknown: current.filter(m => !m.tools).map(m => m.name) };
            }
            // A command turn is the command alone. Fuigo and Grok Build
            // recognise "/name" only when it opens the FIRST text block
            // (fuigo-shell slash_authority::parse_slash_prefix), so the
            // persona that every other turn carries in front of the message
            // would turn the command into chat. Nothing is lost: the persona
            // rides in front of an ordinary turn that needs it, including the next one.
            // Fuigo only: send the system stack once per native session and
            // again only when it changes. Any engine command (/compact can
            // summarise the stack away) forgets the session's record, and so
            // does a session this turn opened by session/new: H104 reopens a
            // routed chat's emptied home under the same id (:32051).
            const stackKey = DRIVER_KIND === "fuigoAgent" && sessionId ? `${threadId}\0${sessionId}` : null;
            if (stackKey && (turn.engineCommand || sessionOpenedNew)) systemDelivered.delete(stackKey);
            const stackHash = stackKey && !turn.engineCommand && promptTurn.system
              ? createHash("sha256").update(promptTurn.system).digest("hex") : null;
            const stackAlreadySent = stackKey !== null && stackHash !== null && systemDelivered.get(stackKey) === stackHash;
            // Connected apps mounted and the engine did not report every server
            // settled within the wait: the bot is told, in the same words the
            // Claude driver uses, so it reports a missing tool instead of guessing.
            // With a per-server answer the notice names exactly what is missing;
            // without one it can only say connected apps may still be loading.
            const requiredMcpNames = mcpServers.map(server => server.name).filter(name => requiredMountNames.has(name));
            // The two kinds of finding are reported independently: servers the
            // engine said failed, and servers it did not report at all (or that
            // timed out with no per-server answer). A turn with both carries both
            // sentences and the unknown-readiness flag.
            const failedNotice = requiredMissing?.length ? toolsUnavailableNotice(requiredMissing) : null;
            const looseNotice = absentRequired.length ? toolsMayBeLoadingNotice(unavailableLabels(absentRequired))
              : requiredMissing === null && mcpOutcome === "timeout" && requiredMcpNames.length ? toolsMayBeLoadingNotice(unavailableLabels(requiredMcpNames)) : null;
            const down = mountRelay?.ownerServersDown() ?? [];
            const loadingNotice = turn.engineCommand ? null : [failedNotice, looseNotice, down.length ? ownerServersDownNotice(down) : null].filter(Boolean).join("\n\n") || null;
            if (!turn.engineCommand && (absentRequired.length || (requiredMissing === null && mcpOutcome === "timeout" && requiredMcpNames.length))) state.mcpReadiness = "unknown";
            requireCommandSession();
            // The exact load can still be replaced by the late effort fallback below.
            const restored = !sessionOpenedNew && promptTurn.text === turn.text ? sessionId : null;
            const roomBody = textForNativeSession(turn, restored);
            const incrementalRoom = roomBody !== turn.text;
            const compactionCarried = turn.engineCommand ? undefined : pendingCompaction(threadId);
            const formatInput = (body: SendTurnInput, stackDelivered: boolean) => {
              const asked = askStop() && !turn.engineCommand ? `${ASK_STOP_PROMPT}\n\n${body.text}` : body.text;
              const browserNotice = setup.record.browserLoading && !turn.engineCommand ? toolsStillLoadingNotice(["browser"]) : null;
              const noticed = [loadingNotice, browserNotice, asked].filter(part => part !== null).join("\n\n");
              const text = compactionCarried !== undefined ? `${recallLine(ENGINE_COMPACTED_RECOVERY, toolSurface, mounts)}\n\n${noticed}` : noticed;
              const input = { ...body, text, ...(stackDelivered ? { system: undefined } : {}) };
              return turn.engineCommand ? engineCommandText(turn.engineCommand)
                : support.buildPromptText ? support.buildPromptText(input)
                : input.system ? `${input.system}\n\n${text}` : text;
            };
            let text = formatInput(incrementalRoom ? { ...promptTurn, text: roomBody } : promptTurn, stackAlreadySent);
            let budgetPrefix = "";
            if (support.toolBudget && budgetRecord && budgetDecision && (budgetDecision.unknown.length > 0 || Object.values(budgetDecision.hidden).some(names => names.length > 0))) {
              if (externalHalt()) { settleHalted(); return; }
              let shown = 0, remaining = 0;
              const omissions = Object.entries(budgetDecision.hidden).map(([server, names]) => {
                const picked = names.slice(0, Math.max(0, 40 - shown)); shown += picked.length; remaining += names.length - picked.length;
                return picked.length ? `${JSON.stringify(server)}: ${picked.map(name => JSON.stringify(name)).join(", ")}` : "";
              }).filter(Boolean);
              omissions.push(...budgetDecision.unknown.map(server => `all tools from ${JSON.stringify(server)}; count unknown`));
              if (remaining) omissions.push(`and ${remaining} more`);
              const explanation = `Murage left out some tools because this provider accepts at most ${budgetRecord.limit} tools. ${omissions.join("; ")}. If the task needs one of them, say so in your reply.`;
              budgetPrefix = `${explanation}\n\n`;
              emitNotice(`Some tools were left out this turn: this AI accepts at most ${budgetRecord.limit} tools.`, `tool-limit-${turnId}`);
              budgetLog(recoveryUsed ? "recovery" : "pre-prompt", "applied");
            }
            if (recoveryUsed) budgetPrefix = `Murage is sending the previous message again after the provider rejected the tool count. The engine already stored that message. ${budgetPrefix}`;
            text = budgetPrefix + text;
            // Every wait above checks a user's Stop; this one also covers Stop All and shutdown, with no await left before the write.
            if (state.settled) return;
            if (turnHalted()) { settleHalted(); return; }
            if (support.prePrompt) {
              fence.check("pre-prompt");
              try {
                await support.prePrompt.apply({ env, config: turnConfig, turn, askLevel: askStop() });
              } catch (error) {
                if (state.settled) return;
                if (turnHalted()) { settleHalted(); return; }
                const { refusal } = support.prePrompt;
                emitNotice(typeof refusal === "function" ? refusal(error) : refusal);
                settle(false, "submission_refused");
                return;
              }
              if (state.settled) return;
              if (turnHalted()) { settleHalted(); return; }
              if (!prePromptNoticeShown) {
                const notice = typeof support.prePrompt.notice === "function" ? support.prePrompt.notice(turn) : support.prePrompt.notice;
                if (notice) emitNotice(notice);
                prePromptNoticeShown = true;
              }
            }
            if (support.modelVariants && !modelControls.confirms(cliTurn.model)) throw new Error(`${ENGINE} changed model before the prompt`);
            if (effortBound) {
              const now = modelControls.variantOption();
              if (sessionId !== effortBound.sessionId || now?.configId !== effortBound.configId || now.currentValue !== effortBound.value) {
                // W5 lateChange: the confirmed level moved after the confirmation. Run on one fresh session at the engine default.
                effortFallback = { wanted: effortBound.value, miss: "lateChange" };
                effortBound = undefined;
                if (turnHalted()) { settleHalted(); return; }
                const alreadyReplayed = replayed;
                await openEffortFresh();
                effortStore.set(sessionId!, "clean");
                // the prompt text was built for the session that moved: the fresh one gets the conversation first (the same replay as the pin-time fresh)
                if (!alreadyReplayed && replayed && !turn.engineCommand) {
                  text = promptTurn.text.slice(0, promptTurn.text.length - turn.text.length) + text;
                } else if (incrementalRoom) {
                  text = budgetPrefix + formatInput(promptTurn, false);
                }
                await preparePrompt();
                if (state.settled) return;
                if (turnHalted()) { settleHalted(); return; }
              }
            } else if (!support.modelVariants && cliTurn.variant !== undefined && modelControls.variant(cliTurn.variant).currentValue !== cliTurn.variant) throw new Error(`${ENGINE} changed thinking before the prompt`);
            if (effortFallback) {
              // One plain line per turn; the saved choice is kept and tried again on the next message (r9 4.3).
              emitNotice(`${ENGINE} could not confirm effort ${effortFallback.wanted}, so this reply used the engine's default. Your choice is saved and will be tried again on your next message.`, `effort-fallback-${turnId}`);
              effortFallback = undefined;
            }
            // Astra f4dea54ca8: a read-only turn handles every engine frame already received (a queued current_mode_update) before
            // the prompt, so an engine that left read-only is seen first. The set_mode reply resolves outside this queue.
            const modeReadOnly = support.noSessionModes ? undefined : support.askStop?.sessionMode?.readOnly;
            if (modeReadOnly && askStop() && sessionId && askStopModeSessions.has(sessionId)) {
              // a frame read while the queue drains extends it (Astra d484de9e77): wait until the tail stops moving; no await follows
              for (let tail = streamNotifications; ; tail = streamNotifications) { await tail.catch(() => {}); if (tail === streamNotifications) break; }
              if (state.settled) return;
              if (turnHalted()) { settleHalted(); return; }
            }
            // The submission fence (SendTurnInput.beforeSubmit), for every
            // ACP engine: no await separates it from the session/prompt write
            // below. A refusal prevents this write, but any prior release or
            // confirmed submission still counts. Before handback the harness
            // stops this turn by id; afterward it settles failed here. Only
            // verified unwritten dispatches may rebuild automatically.
            // C02 post-spawn (MAIN-RULING :20986): the folder settings moved after the engine started and no prompt byte has gone. Nothing of
            // the owner's message reached the engine, so the server sets the turn up once more on a rebuilt gate (refuseUnwritten). Nothing
            // awaits between here and the write, and the write's own check (checkTrustEpoch) still refuses whatever this does not hand over.
            // H240 (ASTRA :26383): the agents mount can drop during the folder-trust and card waits above, after the gate saw it live.
            if (delegatedAgentsUnavailable()) {
              state.mcpReadiness = "unknown";
              if (turn.releaseBinding) refuseDirect(turn, "8646");
              throw new Error("MEMORY_CONTEXT_REVOKED");
            }
            if (adoptedShims && mountRelay?.adoptionLost) {
              return await replaceKept() === ACP_SETUP_RETRY ? ACP_SETUP_RETRY : undefined;
            }
            if (handOverUnwritten()) return;
            try {
              if (turn.fuigoBusyContext) {
                const childEnv = handedEnv?.env ?? env;
                const key = support.presentedFuigoKey?.(childEnv, providerBinding !== null);
                const surviving = nativeMcpServers.filter(server => !mountRelay?.mountUnavailable(server.name))
                  .map(server => server.name === ownedMemoryAlias ? "murage-memory" : server.name).sort();
                turn.fuigoBusyContext(DRIVER_KIND === "fuigoAgent" && fluxRoutedTurn && requestUrl && key && !effortFallback
                  ? digest([requestUrl, resolvedModel, cliTurn.model, cliTurn.variant, cwd, surviving, fuigoEndpointInputs(childEnv)])
                  : undefined, key ? digest(key) : undefined, mountRelay?.hasUnavailableMounts() === true);
              }
              promptAttempt = turn.beforeSubmit?.();
            } catch (refusal) {
              if (!handedBack) throw refusal;
              settle(false, "submission_refused");
              return;
            }
            // The fence is the harness's own code and can stop this turn. Nothing is written after a stop, and what the fence recorded
            // for this write is withdrawn.
            if (turnHalted()) { if (turn.attemptNotWritten) turn.attemptNotWritten(promptAttempt); else if (!engineWriteOccurred) turn.notWritten?.(); settleHalted(); return; }
            if ((turn.permissionNow?.() ?? turn).noLimits === true) hermes = null;
            if (hermes && hermes.onPrompt() === "refuse") {
              turn.notWritten?.();
              emit({ ...base(threadId, turnId), type: "runtime.error", message: "Hermes bot turns require the default approval mode. The prompt was not sent." });
              settle(false, "hermes-turn-refused");
              return;
            }
            if (readsMentions(support.driverKind)) text = turnMentions(turn, text);
            const leftStep = !turn.engineCommand && leftSteps.has(leftStepKey(turn));
            if (leftStep) text = `${LEFT_STEP_NOTE}\n\n${text}`;
            mountRelay?.promptStarted();
            const promptIdleMs = acpPromptIdleTimeoutMs();
            // H1-SENDLOCK: after beforeSubmit and the halt check above (Stop keeps its order), a learning turn's session/prompt frame is
            // written inside turn.fencedWrite (engine-input.ts fencedSubmit), so the gate's check and the frame reaching stdin hold one
            // write lock. request() writes the frame synchronously before it returns; the answer is awaited outside the lock. A refusal
            // writes nothing and settles the turn refused, the same as a beforeSubmit refusal.
            let prompted: Promise<any>;
            const issued: { frame?: Promise<any> } = {};
            const sendPrompt = () => request(
              "session/prompt",
              registerBusyloopRequestSite(fluxRouteFor(requestUrl), {
                sessionId,
                prompt: [{ type: "text", text }, ...(turn.images ?? []).map(image => ({ type: "image", ...image }))],
                ...promptMetaOf(),
              }),
              undefined,
              promptIdleMs,
              // Shown in the chat: the engine as Settings names it, and a
              // plain duration. Never the knob's name or the driver's kind.
              `${ENGINE} went silent for ${plainDuration(promptIdleMs)} with no tool running, so the turn was stopped.`,
              `${ENGINE} had a tool running for ${plainDuration(acpToolMaxMs())} without a word, so the turn was stopped.`,
            );
            try { prompted = issued.frame = sendPrompt(); } catch (refusal) {
              // a COMMIT that failed after the frame left: its answer is not read, and its rejection is not left unhandled
              void issued.frame?.catch(() => undefined);
              if (!handedBack) throw refusal;
              settle(false, "submission_refused");
              return;
            }
            // The writer flipped promptSent with the prompt bytes; what used to precede the write follows it in the same tick (no inbound line between).
            if (state.promptSent) {
              if (leftStep) leftSteps.delete(leftStepKey(turn));
              if (mounted && kept) logMountedDispatch();
              if (compactionCarried !== undefined) recoveryCarried = compactionCarried;
              if (sessionId) quiet?.start(sessionId);
              turnTrace(threadId).once("prompt.sent");
              restartReady?.(); restartReady = undefined; restartFailed = undefined;
              promptStartedAt = Date.now();
              if (DRIVER_KIND === "fuigoAgent") startFuigoWatch();
            }

            // The prompt is written: the memory worker's hold for this turn ends (turn-hold.ts).
            notePromptSent(threadId);
            // Rule 3b cannot run for this folder: Fuigo's own store says no, so it does not ask.
            if (turn.folderTrust?.storedNoPick && trustGeneration === 2 && !turn.prewarm && folderSources().length) {
              noteDeclineOnce(`stored-no:${turn.folderTrust.key}`, FOLDER_TRUST_STORED_NO_NAME);
            }
            let result;
            try {
              result = await prompted;
            } catch (error) {
              const canRetry = () => firstConnection && promptWrites === 1 && !turnHalted() && !stopWasAsked()
                && !state.fluxRefusal && !modelOutput && !earlyTool && !state.producedItem && !asksOpen()
                && !mountRelay?.hasUnavailableMounts() && !delegatedAgentsUnavailable();
              if (!canRetry() || !fuigoConnectFailure(error)) throw error;
              await new Promise(resolve => setTimeout(resolve, 500));
              if (!canRetry()) throw error;
              if (turn.beforeRound?.() === "forget") throw error;
              promptAttempt = turn.beforeSubmit?.();
              result = await sendPrompt();
            }
            const steersOut = steering?.promptAnswered();
            if (steersOut && !turnHalted()) { flushAssistantText(); await steersOut; }
            await posturePending;
            if (postureContinuation && !state.settled && !state.cancelRequested) {
              postureContinuation = false;
              turn.beforeSubmit?.();
              result = await registerBusyloopRequestSite(fluxRouteFor(requestUrl), request("session/prompt", { sessionId, prompt: [{ type: "text", text: POSTURE_CONTINUATION }], ...(pscope.on ? promptMetaOf() : {}) }, undefined, promptIdleMs));
            }
                        if (support.toolBudget && recoveryUsed && externalHalt()) { settleHalted(); return; }
            const resultDecision = fluxRoutedTurn ? acpRefusal(registerBusyloopPayloadSite("classify", result)) : undefined;
            const busyFailure = DRIVER_KIND === "fuigoAgent" && fluxRoutedTurn && resultClock && promptWrites === 1
              && !steersOut && !recoveryUsed && !turn.prewarm && !turn.engineCommand && !stopWasAsked()
              && !mountRelay?.hasUnavailableMounts()
              && !modelOutput && !state.producedItem && !state.text && !helpers.open.size && !runningTools.size && !asksOpen()
              ? fuigoBusyFailure(result, resultClock, noticeBusy, terminalBusyNotice?.status === true ? state.fluxRefusal?.notice : undefined) : undefined;
            if (isTerminal(resultDecision)) {
              const code = acpRefusalCode(result);
              const legacy = fluxRefusalFields(code, Date.now(), result?.error, result?.message, result?._meta, result);
              state.fluxRefusal = {decision:resultDecision, code, text:typeof result?.message === "string" ? result.message : "Refused", httpStatus:acpRefusalHttpStatus(result), resetsAt:refusalResetAt(resultDecision, result) ?? legacy.gatewayResetsAt, waitSeconds:explicitFluxWait(result)};
            }
            if (stackKey && stackHash && !stackAlreadySent && !stackCompacted) {
              systemDelivered.delete(stackKey);
              systemDelivered.set(stackKey, stackHash);
              if (systemDelivered.size > 2000) systemDelivered.delete(systemDelivered.keys().next().value!);
            }
            // opencode 1.18.18 reports usage at the result root; grok and
            // gemini put it under _meta. Read both rather than lose the count.
            // The root is ACP per-prompt usage. Fuigo's nested usage is the
            // whole prompt; its sibling fields describe only the last call.
            const promptUsage = result?.usage ?? (DRIVER_KIND === "fuigoAgent" ? result?._meta?.usage : undefined);
            // `input` is the whole prompt and `cachedInput` names its cached
            // part, as in the Claude driver and the store. Fuigo's nested
            // usage counts cache reads inside inputTokens. Root ACP usage
            // differs by agent: opencode 1.18.25 keeps only the uncached share
            // in inputTokens and puts cache reads beside it (upstream #1993),
            // so totalTokens tells the two shapes apart.
            const promptSplit = promptUsage ? acpRequestUsage(promptUsage, DRIVER_KIND === "fuigoAgent" && !result?.usage) : null;
            if (promptSplit && Number.isSafeInteger(promptUsage.inputTokens) && promptUsage.inputTokens >= 0
              && Number.isSafeInteger(promptUsage.outputTokens) && promptUsage.outputTokens >= 0) {
              settledUsage = promptSplit;
              if (DRIVER_KIND === "fuigoAgent" && !promptUsage.costIsPartial && !promptUsage.usageIsIncomplete
                && Number.isFinite(promptUsage.costUsdTicks) && promptUsage.costUsdTicks >= 0) settledCharge = promptUsage.costUsdTicks / 1e10;
            }
            // Fuigo 1.0.47+: with no whole-prompt `usage`, the unprefixed `_meta` counts are the last call's LAST attempt;
            // its billed* fields sum every resend of that call, so the turn's tally never drops a retried attempt.
            const fuigoBilled = !promptUsage && DRIVER_KIND === "fuigoAgent" && (typeof result?._meta?.billedInputTokens === "number" || typeof result?._meta?.billedOutputTokens === "number")
              ? { inputTokens: result._meta.billedInputTokens ?? result._meta.inputTokens, outputTokens: result._meta.billedOutputTokens ?? result._meta.outputTokens } : undefined;
            const usage = promptUsage ?? fuigoBilled ?? result?._meta ?? {};
            if (typeof usage.inputTokens === "number" || typeof usage.outputTokens === "number") {
              const split: { input: number; cachedInput?: number } = usage === promptUsage && promptSplit ? promptSplit : { input: usage.inputTokens ?? 0 };
              emit({
                ...base(threadId, turnId),
                type: "thread.token-usage.updated",
                input: split.input,
                output: usage.outputTokens ?? 0,
                ...(split.cachedInput !== undefined ? { cachedInput: split.cachedInput } : {}),
                ...(promptSplit?.usageAccounting ? { usageAccounting: promptSplit.usageAccounting } : {}),
              });
            }
            const leftOut = result?._meta?.leftOut;
            if (DRIVER_KIND === "fuigoAgent" && (Array.isArray(leftOut) || leftOut === "unansweredMessage")) {
              const reasons = Array.isArray(leftOut) ? leftOut : [leftOut];
              fuigoOmissions = {};
              if (reasons.includes("questionImages")) fuigoOmissions.questionImagesLeftOut = true;
              if (reasons.includes("history")) fuigoOmissions.historyLeftOut = true;
              if (reasons.includes("unansweredMessage")) fuigoOmissions.unansweredMessageLeftOut = true;
            }
            const reason = result?.stopReason;
            // The engine's retry of a Flux refusal was cancelled above (onRetryState): the turn is that refusal, with its code.
            if (state.fluxRefusal && !state.cancelRequested && !state.stopRequested) {
              const notice = state.fluxRefusal.notice as { type?: string } | undefined;
              finishFluxRefusal(state.fluxRefusal.decision?.reason === "busy" && (notice?.type === "exhausted" || notice?.type === "failed") ? busyFailure : undefined);
              return;
            }
            if (!turn.engineCommand && !state.cancelRequested && !state.settled) fuigoResume?.delivered(sessionId!, reason);
            // Flushed here, not in settle, so the check below sees a reply
            // that was still buffered as streamed text.
            if (reason === "end_turn") flushAssistantText();
            if (reason === "end_turn" && !state.cancelRequested && (helpers.open.size > 0 || helpers.wakePending)) holdForHelpers();
            // A Stop the engine answers with end_turn (OpenCode does) and
            // nothing to show is the stop it was asked for, never a lost turn
            // (upstream 4463ba7be): the guard below would put a red "finished
            // without a reply" card with Retry on a turn the person ended.
            else if (reason === "end_turn" && stopWasAsked() && !state.producedItem) settle(true, "cancelled");
            else if (reason === "end_turn" && !state.producedItem && DRIVER_KIND === "fuigoAgent" && turn.engineCommand?.name === "compact" && stackCompacted) {
              // For /compact the completed compaction itself is the requested result.
              const itemId = `compact-${turnId}`;
              emit({ ...base(threadId, turnId), type: "item.started", itemType: "tool", origin: "engine", itemId, title: "compact" });
              emit({ ...base(threadId, turnId), type: "item.completed", itemType: "tool", itemId, ok: true });
              settleClean();
            }
            else if (reason === "end_turn" && !state.producedItem) {
              // `end_turn` with nothing to show for it (no reply, no image,
              // no tool result) is a lost turn, not a success. A provider can
              // cut a reasoning-only stream and still answer end_turn, and
              // ok:true ended the thread quietly with the person's message
              // unanswered: no error card, no Inbox item, no team incident.
              // Report it as a failure so those paths see it (upstream
              // b679798f, #1623).
              const eventBase=base(threadId,turnId);
              const update = DRIVER_KIND === "opencodeGo" && openCodeEmptyTurnUpdate(lastCliVersion);
              emit({
                ...eventBase,
                type: "runtime.error",
                ...(update ? { errorKind: "opencode_update" } : {}),
                message: update || (DRIVER_KIND === "opencodeGo" && sessionId && newerOpenCodeChat(env, resumeId ?? sessionId, lastCliVersion))
                  ? ownerLocaleText("engineClose.updateOpenCode")
                  : `${support.displayName} finished without a reply, an image or a tool result, so nothing came back.`,
                diagnostic:acpErrorDiagnostic(eventBase,lifecycle.generation),
              });
              settle(false, update ? "update_required" : "empty_turn");
            }
            else if (reason === "end_turn" && support.trailingFailure?.(lastReplyChunk)) {
              const eventBase=base(threadId,turnId);
              emit({
                ...eventBase,
                type: "runtime.error",
                message: support.trailingFailure(lastReplyChunk)!,
                diagnostic:acpErrorDiagnostic(eventBase,lifecycle.generation),
              });
              settle(false, "model_error");
            }
            else if (reason === "end_turn") settleClean();
            else if (reason === "cancelled") settle(true, "cancelled");
            // An interrupt already sent session/cancel. An engine that ends
            // the cancelled request under its own stop reason stopped because
            // it was asked to, exactly as the rejection and close paths treat
            // it: a cancellation, never an error card.
            //
            // Deliberately broad: `cancelRequested` is set by every
            // interrupter — a user's Stop, a room deadline, the stall watchdog
            // (server/index.ts ~2507) and a provider-settings change (~512) —
            // and recorded as `unspecified`. An interrupted turn is a cancellation
            // whoever interrupted it; calling one of them an engine failure
            // would be the false-failure bug this guard exists to remove.
            else if (stopWasAsked()) settle(true, "cancelled");
            else {
              const errorMessage = typeof result?.error === "string" && result.error
                ? result.error
                : typeof result?.message === "string" && result.message
                  ? result.message
                  : acpStopReasonMessage(ENGINE, reason);
              const eventBase=base(threadId,turnId);
              if (busyFailure) settledBusy = { ...busyFailure, status: 503, errorEventId: eventBase.eventId };
              emit({
                ...eventBase,
                type: "runtime.error",
                message: errorMessage,
                // Keep the body-bearing ACP fields as separate retry-time sources.
                // The bounded body parser intentionally does not traverse root message or _meta.
                ...fluxRefusalFields(acpRefusalCode(result), Date.now(), result?.error, result?.message, result?._meta, result),
                ...(resultDecision ? {fluxDecision:resultDecision} : {}),
                ...(explicitFluxWait(result) !== undefined && turn.fuigoBusyContext ? {fluxWaitSeconds:explicitFluxWait(result)} : {}),
                httpStatus: acpRefusalHttpStatus(result),
                diagnostic:acpErrorDiagnostic(eventBase,lifecycle.generation),
              });
              settle(false, reason ?? "failed");
            }
            };
            const setup = await acpSetupBoundary(afterSetup);
            // A HALTED setup falls out of the try to the loop's own `return`, exactly as the inline returns did.
            if (setup === ACP_SETUP_RETRY) continue;
          } catch (e) {
            if (adoptedShims && mountRelay?.adoptionLost && !externalHalt()) {
              if (await replaceKept() === ACP_SETUP_RETRY) continue;
              return;
            }
            if (e instanceof CommandNeedsSession) { settle(false, "command_needs_session"); return; }
            // A broken startup pipe may precede procs' close classification.
            if (!state.promptSent && powerRetries < SEATBELT_LAUNCH_ATTEMPTS && (turn.permissionNow?.() ?? turn).noLimits === true && child && (child.stdin.destroyed || child.exitCode !== null)) {
              await teardown?.wait(acpStopBudget());
            }
            if ((e === powerRetrySignal || powerRetryPending) && powerRetries < SEATBELT_LAUNCH_ATTEMPTS) {
              try {
                powerRetries++;
                const closed = await teardown?.wait(acpStopBudget());
                if (externalHalt()) { settleHalted(); return; }
                if (closed && !closed.closeConfirmed) {
                  emit({ ...base(threadId, turnId), type: "runtime.error", message: `${ENGINE} could not stop its refused startup. Try again or switch engine.` });
                  powerRetryPending = false; settle(false, "exit_before_result"); return;
                }
                if (proc) proc.owner.hooks = null;
                teardown?.detach(); proc = null; child = null; sessionId = null; reused = false;
                powerRetryPending = false;
                mcpLaunch.release = undefined;
                hookCanon = undefined;
                // The refused child retired its hook authority and launch mounts.
                // Rebuild both before the replacement, just as a cold launch does.
                mcpLaunch.release = support.prepareMcpLaunch?.(env, { threadId, mcpServers: boundMounted ? nativeMcpServers : mcpServers }) || undefined;
                const retryContext: NonNullable<Parameters<AcpSupport["spawnArgs"]>[2]> = { requestedModel: turn.model, folderTrusted: startupTrust, env, cliVersion: lastCliVersion, mcpServerNames: mcpServers.map(server => server.name) };
                argv = support.spawnArgs(turnConfig, cliTurn, retryContext);
                hookCanon = retryContext.hookCanon;
                if (hookCanon) ownHookCanon(hookCanon, { engine: ENGINE, revoke: () => { hookRevoked = true; }, stop: stopHookRepair });
                spawnFresh(false);
                continue;
              } catch (replacementError) {
                // Replacement setup runs after the original startup failed. Route
                // its failure through the normal turn error/cleanup path too.
                powerRetryPending = false;
                e = replacementError;
              }
            }
            if (e === postureRestartSignal) return;
            if (restartingPosture && restartFailed) { restartFailed(e); return; }
            const limit = support.toolBudget ? readToolLimit(e) : undefined;
            if (limit !== undefined) {
              let persisting = true;
              try {
                budgetRecord = budgetKey ? await budgetStore!.learn(budgetKey, limit, budgetModel)
                  : { limit: Math.min(budgetRecord?.limit ?? limit, limit), margin: budgetRecord?.margin ?? 4, learnedAt: budgetRecord?.learnedAt ?? Date.now(), updatedAt: Date.now(), model: budgetModel, engine: "opencode" };
                persisting = false; budgetLog("recovery", "learned");
                // Second rejection and no-reduction increments use the same serialized boundary.
                if (promptWrites === 2 || recoveryUsed) {
                  persisting = true;
                  budgetRecord = budgetKey ? await budgetStore!.increaseMargin(budgetKey) : { ...budgetRecord, margin: Math.min(64, budgetRecord.margin + 8) };
                  persisting = false;
                  if (externalHalt()) { settleHalted(); return; }
                  budgetLog("recovery", "refused-again");
                } else {
                  if (externalHalt()) { settleHalted(); return; }
                  if (promptWrites === 1 && state.promptSent && !modelOutput && !state.text && !state.messageText && !toolNames.size && !state.producedItem && !turn.prewarm && !turn.engineCommand) {
                    const { decision, fits } = decideBudget();
                    if (decision.kind !== "ok") { budgetLog("recovery", "no-room", undefined, decision.kind === "catalogUnknown" ? "unknown-catalog" : undefined); e = budgetFailure(decision.kind); }
                    else if (fits || JSON.stringify(decision.restrictions) === JSON.stringify(installedRestrictions)) {
                      persisting = true;
                  budgetRecord = budgetKey ? await budgetStore!.increaseMargin(budgetKey) : { ...budgetRecord, margin: Math.min(64, budgetRecord.margin + 8) };
                      if (externalHalt()) { settleHalted(); return; }
                      budgetLog("recovery", "refused-again");
                    } else {
                      recoveryUsed = true;
                      if (!await replaceForBudget(decision)) return;
                      continue;
                    }
                  } else budgetLog("recovery", "fenced");
                }
              } catch (failure) {
                if (persisting) budgetLog("recovery", "persistence-failed");
                else e = failure;
                if (externalHalt()) { settleHalted(); return; }
              }
            }
            if (!state.settled) {
              if ((e as { code?: string })?.code === "MEMORY_CONTEXT_REVOKED" || (e as Error)?.message === "MEMORY_CONTEXT_REVOKED") {
                // The submission boundary itself refused this turn before any prompt of this pass went out: a refusal that wrote nothing ends as
                // submission_refused, and the server tells its one row. Anything the boundary did not refuse keeps the ledger line.
                if (handedBack && !state.promptSent && turn.beforePrepare) {
                  let boundaryRefused = false;
                  try { turn.beforePrepare(); } catch { boundaryRefused = true; }
                  if (boundaryRefused) { settle(false, "submission_refused"); return; }
                }
                console.warn(`[memory] ledger refusal cause=${fenceRefusalDiagnosis(e).refused} site=acp-prompt`);
                emit({ ...base(threadId, turnId), type: "runtime.error", message: refusalLineFor((e as { fence?: import("../../memory/lineage-types.ts").LineageVerdict }).fence) });
                settle(false, "memory-refused");
                return;
              }
              if (stopWasAsked() || (disposed && !state.promptSent)) { settleHalted(); return; }
              const message = e instanceof Error ? e.message : String(e);
              const code = support.classifyError?.(e);
              // A Cloud credits refusal is final customer copy (acpRpcErrorMessage): no generic card, no engine text over it, no desktop Flux path.
              const fluxRefusal = (e as { fluxRefusal?: unknown })?.fluxRefusal === true;
              const flux = fluxRoutedTurn;
              const eventBase=base(threadId,turnId);
              const rpc = e as { code?: unknown; acpMethod?: unknown; data?: unknown; refusal?: { message?: unknown } };
              // q1026-acperrdata: ignore response headers except an explicit 410 retirement: a header name in
              // them (x-flux-hold-reason) must not turn a plain rejection into a Flux card. The Cloud home's classifier keeps the raw error.
              const rpcData = acpKnownErrorData(rpc?.data);
              if (rpc?.acpMethod === "session/prompt" && acpUpstream(rpcData)?.code === "cloud_home_call_too_large") {
                emit({ ...eventBase, type: "runtime.error", engineCode: "cloud_home_call_too_large",
                  message: ownerLocaleText("runtimeError.stepTooLarge"), diagnostic: acpErrorDiagnostic(eventBase, lifecycle.generation, e),
                  ...(modelOutput || earlyTool || state.producedItem ? { workSeen: true as const } : {}) });
                settle(false, "rpc_error");
                return;
              }
              const rpcRefusal = rpc?.refusal && { ...rpc.refusal, data: acpKnownErrorData((rpc.refusal as { data?: unknown }).data) };
              const decision = flux ? acpRefusal(registerBusyloopPayloadSite("classify", rpcData), rpc?.code, message) ?? state.fluxRefusal?.decision : undefined;
              const planDecision = decision?.reason === "planLocked" ? decision
                : flux && typeof rpc.refusal?.message === "string" && rpc.refusal.message !== message
                  ? acpRefusal(registerBusyloopPayloadSite("classify", rpcData), rpc?.code, rpc.refusal.message) : undefined;
              if (planDecision?.reason === "planLocked") {
                emit({ ...eventBase, type: "runtime.error", message: NOT_ON_PLAN_LINE, gatewayCode: "premium_locked", fluxDecision: planDecision,
                  httpStatus: acpRefusalHttpStatus(rpcData, rpc?.code, message, rpcRefusal) ?? state.fluxRefusal?.httpStatus });
                settle(false, "rpc_error");
                return;
              }
              const providerError = fluxRefusal ? undefined : classifyProviderError({ data: rpcData, fluxDecision: decision }, flux ? "acp" : false);
              const budgetKey = turn.providerRoute?.apiKey ?? fluxKey();
              if (!fluxRefusal && providerError?.fluxBudget && budgetKey) markBudgetReached({ via: "flux", label: "Flux", baseUrl: requestUrl!, key: budgetKey, model: "" });
              // Authentication setup is a user action, not a retry. The
              // classifier is preferred; loginNote remains a compatibility
              // fallback for existing ACP supports.
              const qwenLogin = DRIVER_KIND === "qwenAgent" && !flux && !turn.providerRoute && !skipSubscriptionAuthForLocalInject(turn.model)
                && rpc?.acpMethod === "session/new" && rpc.code === -32000 && message === "Authentication required";
              const needsAuth = qwenLogin || code === "invalid_credentials" || code === "inactive_subscription"
                || message === support.loginNote || message === signInNeededLine(support.driverKind, support.displayName, support.loginNote);
              // An RPC rejection shows the engine's own explanation (its
              // `error.data`) when it sent one; fixed credit copy still wins.
              // Classification above keeps reading the JSON-RPC message.
              const engineText = !fluxRefusal && providerError?.kind !== "credits" && providerError?.kind !== "payment" && providerError?.kind !== "spend-cap" && !reasoningOnlyData(rpcData) && typeof rpc?.acpMethod === "string"
                ? acpEngineErrorText(rpc.data) : undefined;
              // The kind travels structurally. The card reads this field, not
              // the error text, so an engine cannot claim a kind in prose.
              const selectionFailed = explicitPick && promptWrites === 0 && !fluxRefusal && !needsAuth && (selectingModel || (localPick && !localPick.current()));
              const reportedKind = fluxRefusal ? undefined : acpEngineErrorKind(rpcData);
              const modelCode = (rpcData as { code?: unknown } | undefined)?.code;
              const modelRefusal = DRIVER_KIND === "fuigoAgent" && rpc?.acpMethod === "session/prompt" && !fluxRefusal && !needsAuth
                && (modelCode === "model_unavailable" || modelCode === "model_list_unavailable") ? modelCode : undefined;
              const refusedPick = modelRefusal && (turn.providerRoute?.model ?? turn.model);
              // A prompt refusal can name the pick, but only Murage can attest that nothing was sent.
              const errorKind = modelRefusal ?? (reportedKind === "model_unavailable" ? undefined : reportedKind);
              const legacyCode = acpRefusalCode(rpcData, message, rpcRefusal);
              const legacyFields = legacyCode ? fluxRefusalFieldsKeeping(legacyCode, Date.now(), state.fluxRefusal, message, rpcData)
                : state.fluxRefusal ? { gatewayCode: state.fluxRefusal.code, gatewayResetsAt: state.fluxRefusal.resetsAt } : {};
              const resetsAt = refusalResetAt(decision, rpcData) ?? legacyFields.gatewayResetsAt;
              // The JSON-RPC `error.message` is engine-controlled text too —
              // `acpRpcErrorMessage` returns it verbatim — and it reaches the
              // card and messages.db by the same route as `error.data`. So it
              // is sanitised by the same function: controls, embedded JSON
              // bodies, credential-bearing locators and secrets out, one line,
              // inside the transcript's own length. Classification above still
              // reads the raw message, and a line that sanitises to nothing is
              // the generic failure text rather than the raw one.
              // meetgreet 1.0.19: a rejection that explains nothing ("Internal error", "Request failed.", or no message at all)
              // and carries no typed kind for the card to explain is still a reason the owner can act on: the engine's
              // service failed. One plain line naming the engine and the next step, never the bare JSON-RPC word.
              const engineLine = DRIVER_KIND === "fuigoAgent" && turn.usageFeature === "routine" && !decision && fuigoConnectFailure(e)
                ? "Fuigo couldn't connect to the model. Check your connection and try again."
                : refusedPick ? acpEngineErrorText(modelCode === "model_list_unavailable"
                  ? `Fuigo could not check whether "${refusedPick}" is available. Try again.`
                  : `Fuigo could not use "${refusedPick}". Choose another model or try again later.`)
                : fluxRefusal ? message : engineText ?? acpEngineErrorText(message);
              // A hosted refusal that already names the model, or a Flux decision with its own card, keeps its own words.
              const unavailable = selectionFailed && (localPick || (!decision && !engineLine?.includes(explicitPick)))
                ? modelUnavailable(localPick?.model ?? explicitPick) : undefined;
              const unexplained = !fluxRefusal && !errorKind && (engineLine === undefined || GENERIC_ENGINE_LINE.test(engineLine.trim()));
              emit({
                ...eventBase,
                type: "runtime.error",
                message: unavailable
                  ? [unavailable.message, engineLine !== unavailable.message && engineLine].filter(Boolean).join("\n")
                  : qwenLogin ? ownSignIn(support).message : unexplained ? `${ENGINE}'s service returned an error. Try again, or switch engine.` : engineLine ?? `${ENGINE} could not finish this turn.`,
                ...(errorKind ? { errorKind } : {}),
                ...(acpEngineErrorCode(e) ? { engineCode: acpEngineErrorCode(e) } : {}),
                // Read from the raw error and its data, before the text above is sanitised (Flux's code sits in error.state,
                // Cloud refusal copy retains ownership of its fields; desktop refusals retain typed terminal facts.
                ...(fluxRefusal ? {} : {
                  ...legacyFields,
                  ...(decision ? { fluxDecision: decision } : {}),
                  ...(resetsAt !== undefined ? { gatewayResetsAt: resetsAt } : {}),
                  httpStatus: acpRefusalHttpStatus(rpcData, rpc?.code, message, rpcRefusal) ?? state.fluxRefusal?.httpStatus,
                  ...(acpEngineLimitResetsAt(rpcData) !== undefined ? { limitResetsAt: acpEngineLimitResetsAt(rpcData) } : {}),
                  ...((explicitFluxWait(rpcData) ?? state.fluxRefusal?.waitSeconds) !== undefined && turn.fuigoBusyContext ? { fluxWaitSeconds: explicitFluxWait(rpcData) ?? state.fluxRefusal?.waitSeconds } : {}),
                }),
                ...(modelOutput || earlyTool || state.producedItem ? { workSeen: true as const } : {}),
                ...(selectionFailed ? { errorKind: "model_unavailable" } : {}),
                ...(promptWrites === 0 ? { nothingSent: true as const } : {}),
                diagnostic:acpErrorDiagnostic(eventBase,lifecycle.generation,e),
                details: [acpRpcErrorDetails(e), e instanceof Error
                  ? (e as Error & { fuigoFailureObservation?: string }).fuigoFailureObservation : undefined]
                  .filter(Boolean).join("\n") || undefined,
                // What the provider itself said travels on the structured info, cleaned (server/provider-said.ts), for every
                // kind: the card shows it under "What <service> said" while its headline stays the reviewed copy.
                ...(providerError ? { providerError: withProviderSaid(providerError, e) } : {}),
                ...(needsAuth && !isTerminal(decision) ? { setup: true, ...(ownSignIn(support).authRequired && (qwenLogin || message === ownSignIn(support).message) ? { authRequired: true } : {}) } : {}),
              });
              settle(false, needsAuth ? "auth_required" : "rpc_error");
            }
          }
          return;
          }
        })();
        };

        // Folder trust, decided before the engine starts (FUIGOTRUST1). The
        // engine reads the folder's instructions and skills when it builds its
        // session, so a decision made after the spawn would only reach the
        // NEXT turn; asking first makes this turn honour the answer. A folder
        // with nothing to gate, or with a remembered decision, never sees a
        // card. "Don't trust" (or a skip) runs the turn untrusted with a chip
        // naming what was left out; no answer in time ends the turn as a
        // stopped turn (STOP2), never a hang and never a guess.
        const gate = turn.folderTrust;
        // Generation 2: never a card before the spawn and never `--trust`. The engine
        // asks during the turn and the request is answered there (R1).
        // F15 (1.0.24): the owner's own turn is never asked before the spawn; it starts without the folder's configuration, and the
        // engine's own request that follows is answered from this same reject (one withheld line, below).
        const ownerUnasked = !turn.prewarm && folderTrustOwnerNow(liveFolderTrustAuthority(turn));
        const needsCard = Boolean((turn.permissionNow?.() ?? turn).noLimits !== true && !ownerUnasked && trustGeneration === 1 && support.folderTrust && gate && !gate.decision && gate.sources.length && !upstreamTrusted);
        if (ownerUnasked && trustGeneration === 1 && support.folderTrust && gate && !gate.decision && gate.sources.length && !upstreamTrusted && !automaticConfiguration && folderTrusted === null) folderTrusted = "reject";
        // A warm on intent never raises a card: with no decision recorded there is nothing to warm.
        // Nor does a warm start an engine while Murage removes a deleted conversation from the engine's files (holdIdle); no await separates this from the launch.
        if (turn.prewarm && (needsCard || idleHeld > 0)) { endPrewarm(); forgetPrewarm(); return { turnId }; }
        if (immutablePosture) {
          await support.askStop!.apply!({ env, config: turnConfig, turn, askLevel: askStop() });
          appliedPosture = askStop();
        }
        if (!needsCard) {
          try {
            launch(trustGeneration === 1 && !automaticConfiguration && folderTrusted === "trust");
          } catch (error) {
            if (!child) releaseHookCanon(hookCanon);
            releaseHome();
            if (!child) mcpLaunch.release?.();
            throw error;
          }
          if (!automaticConfiguration && trustGeneration === 1 && support.folderTrust && folderTrusted === "reject" && gate?.sources.length && !legacyWithheldAfterRequest) noteFolderTrust(folderTrustWithheldName(gate.sources));
          if (!cloudSeedPending || reused) seedLanded();
          handedBack = true;
          catalogSetupHandedBack = true;
          return { turnId };
        }
        fence.check("card"); // G5
        start();
        askFolderTrust(gate!.sources, (decision) => {
          if (state.settled) return;
          if (decision === "unanswered") {
            noteFolderTrust(hostStoppedActivityName(`nobody decided whether to trust ${gate!.folder} in time; send the message again to be asked`));
            settle(true, "cancelled", "cancel_timeout");
            return;
          }
          folderTrusted = decision;
          try {
            launch(decision === "trust");
          } catch (error) {
            if (turnHalted()) { settleHalted(); return; }
            emit({ ...base(threadId, turnId), type: "runtime.error", ...describeSpawnFailure(error as NodeJS.ErrnoException, config.cli) });
            settle(false, "spawn_error");
            return;
          }
          if (decision !== "trust") noteFolderTrust(folderTrustWithheldName(gate!.sources));
        });
        handedBack = true;
        catalogSetupHandedBack = true;
        return { turnId };
        } finally {
          if (!catalogSetupHandedBack) retirePendingCatalogs();
        }
      };

      /** A send stopped before it started ends as a stopped turn: the pair `settle(true, "cancelled")` emits, returning the turn id. A prewarm emits nothing. */
      const stoppedReceipt = (turn: SendTurnInput, fence: SendFence) => {
        const { threadId } = turn;
        const turnId = fence.turnId;
        fence.end();
        if (turn.prewarm) { if (prewarmChildren.get(threadId)?.fence === fence) prewarmChildren.delete(threadId); prewarming.end(threadId, fence.gate); prewarmTurnIds.delete(turnId); return { turnId }; }
        // No child was ever spawned, so its close is proven here, before the completion: the listener asks for this exact turn's close at once.
        teardowns.launchedNothing(threadId, turnId);
        emit({ ...base(threadId, turnId), type: "turn.started" });
        emit({ ...base(threadId, turnId), type: "turn.completed", ok: true, stopReason: "cancelled", cost: null });
        return { turnId };
      };
      const sendTurn = (turn: SendTurnInput): Promise<{ turnId: string }> => emissionSource.run(turn.prewarm ? undefined : turn.sourceContext, () => sendTurnCaptured(turn));
    const sendTurnCaptured = async (turn: SendTurnInput): Promise<{ turnId: string }> => {
        // FIRST statement: nothing before this can be missed by Stop All, and a second send on the thread is refused at entry.
        let fence = fences.begin(turn.threadId, newId(), turn.prewarm ? "prewarm" : "send", turn.prewarm ? prewarming.token(turn.threadId) : undefined);
        const sentAt = Date.now();
        const holdWait: RelayHoldWait = {};
        try {
          try {
            return await sendTurnFenced(turn, fence, sentAt, holdWait);
          } catch (error) {
            // C02: the folder changed before the engine started. Once, the turn sets up again: the trust authority, permission
            // and source revision are read afresh, but the saved choices in turn.folderTrust (decision, snapshot) were taken by the
            // server. While the saved-folder store is the one that snapshot holds the retry reuses them; a moved store (the owner
            // saved a choice in the window) retries only on the gate the server's own builder rebuilds (folderTrustRebuild,
            // MAIN-RULING :20903). No builder, no rebuilt gate, or a second change in the window is reported as before.
            if (!(error instanceof FolderSettingsChangedBeforeStart) || turn.prewarm || turn.retried || fence.handedOff || !fence.live()) throw error;
            const gate = turn.folderTrust;
            const gateCurrent = !gate?.snapshot || gate.sourceNow?.().storeRevision === gate.snapshot.revision;
            // This is the turn's one automatic retry: a later change before the first prompt is reported, never handed back for another.
            let retry: SendTurnInput = { ...turn, refuseUnwritten: undefined };
            if (!gateCurrent) {
              const rebuilt = await turn.folderTrustRebuild?.();
              if (!rebuilt?.folderTrust || !fence.live()) throw error;
              retry = { ...retry, folderTrust: rebuilt.folderTrust, onFolderPolicyApplied: rebuilt.onFolderPolicyApplied };
            }
            fence.end();
            fence = fences.begin(turn.threadId, newId(), "send");
            return await sendTurnFenced(retry, fence, sentAt, holdWait);
          }
        } catch (error) {
          // A stop someone asked for before the turn started ends it as a stopped turn. Dispose is not one: it rethrows (engine closing).
          if (!fence.handedOff && (fence.retired() || error instanceof PrewarmRefused)) return stoppedReceipt(turn, fence);
          throw error;
        } finally {
          fence.end();
        }
      };

      /** Intent warm: start this thread's engine the way its next turn would (the last real
       * turn's cwd, env, MCP config, settings and contract) with its session established,
       * and park it in the pool, held for one window. A no-op without remembered inputs,
       * for an engine that is never pooled, when an idle process or a turn already holds
       * the thread, or when the folder still needs a trust decision. */
      const prewarm = async (threadId: string, opts?: { fence?: PrewarmFence }): Promise<boolean> => {
        const mem = lastTurns.get(threadId);
        if (idleHeld > 0 || !mem || support.pooledSessions !== true || !poolingEnabled(support.driverKind) || support.driverKind === "grokAgent") return false;
        if (warmAcpReuseOn(support.driverKind) && !warmPool.activityFor(threadId).active) return false;
        if (active.has(threadId) || pool.has(threadId)) return false;
        const gateToken = prewarming.begin(threadId);
        if (!gateToken) return false;
        try {
          await sendTurn({ ...mem, prewarm: true, background: false, sessionReset: false, ...(opts?.fence ? { launchFence: opts.fence } : {}) });
        } catch {
          prewarming.end(threadId, gateToken);
          return false;
        }
        if (!active.has(threadId)) prewarming.end(threadId, gateToken);
        if (!prewarming.current(threadId, gateToken)) return false;
        await prewarming.wait(threadId);
        const parked = pool.get(threadId);
        return Boolean(parked && !parked.closing);
      };

      /** Every child this instance spawned — turn-owned or pooled — closed. */
      const waitAllClosed = async () => {
        // An immediate stop (engine switch, shutdown): no cancel grace, but on Windows the taskkill route's own cap (U24).
        const budget = stopBudget(0);
        const [turns, pooled] = await Promise.all([teardowns.waitAll(budget), poolTeardowns.waitAll(budget)]);
        if (!(await waitMountRelays())) return { closeConfirmed: false as const, reason: "stop-failed" as const };
        return turns.closeConfirmed ? pooled : turns;
      };

      const stopAllOwned = async (why: "stop_all" | "dispose") => {
        // Attach to every probe before starting child cleanup. A failed probe
        // must neither skip the other owners nor report before they settle.
        const waits: Promise<unknown>[] = [...destinationProbes.keys()].map(waitDestination);
        waits.push((async () => {
          // Keep listeners until the bounded native receipts have retired, too:
          // a closed child alone does not settle a backpressured answer.
          await Promise.all([...active.values()].map(({ stop }) => stop("driver_dispose")));
          for (const threadId of [...pool.keys()]) closeIdle(threadId, why);
          const result = await waitAllClosed();
          if (!result.closeConfirmed) throw new ProviderStopUnconfirmedError(DRIVER_KIND, result);
        })());
        const results = await Promise.allSettled(waits);
        support.disposeDestination?.();
        for (const result of results) if (result.status === "rejected") throw result.reason;
      };

      let lastCliVersion = "";
      /** The file this instance launches and probes (support.launchExecutable), on the driver's env. */
      const launchCliFor = (env: Record<string, string | undefined>): string => support.launchExecutable?.(env, config) ?? config.cli;
      // The CLI file (path, mtime, size) the version above was read from: an update
      // that replaces it is re-probed on the next turn, and nothing else re-probes.
      let lastCliSigSeen = "";
      const forgetStaleCliVersion = (env: Record<string, string | undefined>) => {
        if (lastCliVersion && cliSig(launchCliFor(env), env) !== lastCliSigSeen) lastCliVersion = "";
      };
      const imagesKey = () => `${support.driverKind}|${config.cli}|${lastCliVersion}`;
      const probeCliVersion = async (env: Record<string, string | undefined>) => {
        const cli = launchCliFor(env);
        const sig = cliSig(cli, env);
        const raw = await cachedCliVersion(cli, env as NodeJS.ProcessEnv, execCli);
        const probe = { error: raw.error, version: versionFromProbe(raw.stdout, raw.stderr) };
        const ok = !probe.error && Boolean(probe.version);
        noteVersionProbe(`${support.driverKind}|${config.cli}`, sig, ok);
        if (ok) { lastCliVersion = probe.version; lastCliSigSeen = sig; rememberCliVersion(`${support.driverKind}|${config.cli}`, sig, probe.version); }
        return probe;
      };
      /** The turn path: a CLI whose `--version` keeps failing is re-probed on a
       *  bounded backoff (isolation-cache.ts), so it does not add the probe's
       *  timeout to every turn. The version stays unknown meanwhile (fail open). */
      const probeCliVersionForTurn = async (env: Record<string, string | undefined>) => {
        const sig = cliSig(launchCliFor(env), env);
        const known = knownCliVersion(`${support.driverKind}|${config.cli}`, sig);
        if (known) { lastCliVersion = known; lastCliSigSeen = sig; return; }
        if (!versionProbeAllowed(`${support.driverKind}|${config.cli}`, sig)) return;
        await probeCliVersion(env);
      };
      const snapshot = async (options?: { checkLogin?: boolean }): Promise<ProviderSnapshot> => {
        const env = childEnv();
        const probe = await probeCliVersion(env);
        if (probe.error || !probe.version) {
          const detail = acpVersionFailureDetail(probe.error);
          const failure = probe.error as (NodeJS.ErrnoException & { killed?: boolean }) | null;
          const repair = failure?.code !== "ENOENT" && !failure?.killed;
          return { state: "unavailable", ...(support.versionFailure?.(env, config, detail)
            ?? { reason: `\`${config.cli}\` ${detail}`, ...(repair ? { setupAction: "repair" as const } : {}) }) };
        }
        lastCliVersion = probe.version;
        lastCliSigSeen = cliSig(launchCliFor(env), env);
        const versionNote = support.versionNote?.(probe.version);
        // On a Cloud home the sign-ins are root-only per-bot stores this server cannot read, so the engine's own
        // check reads "not signed in" even when bots are signed in. The launcher's reading can only raise it;
        // off a home it reads undefined and the desktop keeps the engine's own reading. On a home the launcher's answer is the
        // authoritative one, so the "local hint" flag is not added when it says signed in.
        const signedInOnHome = (await cloudEngineSignedInSomewhere(support.driverKind)) === true;
        const account = await accountOf();
        if (provisional && !account.unread) void reread().catch(() => undefined);
        let authenticated = signedInOnHome ? true : await signedIn(account, options?.checkLogin);
        // A Fuigo turn on a private home (no limits) is filled from the desktop's folder, an ordinary one runs in the shell's.
        // When only one of them is signed in, neither answer holds for both.
        if (DRIVER_KIND === "fuigoAgent" && !signedInOnHome && authenticated !== await support.isAuthenticated(account.desktop, config)) authenticated = undefined;
        // The desktop Grok login accepts only a grok.com subscription. A session or a home-wide answer proves no payer.
        const subscription = support.driverKind === "grokAgent" && !signedInOnHome && authenticated === true;
        return { state: "available", version: probe.version, ...(subscription ? { billing: "subscription" as const } : {}), ...(support.signInAnswerIsLocalHint && !signedInOnHome ? { signInAnswerIsLocalHint: true as const } : {}), ...(authenticated === undefined ? (support.authUnknownIsUnverified || support.loginFiles || account.unread ? { authUnverified: true as const } : {}) : { authenticated }), ...(versionNote ? { versionNote } : {}), ...(signedInOnHome ? { setUpOnHome: true } : {}) };
      };

      return withRequestDelivery(withCliMemoryLearning({
        instanceId,
        driverKind: DRIVER_KIND,
        displayName: input.displayName,
        enabled: input.enabled,
        get models() {
          const pin = support.pinnedModel?.(childEnv(), config);
          return pin ? { default: pin, options: [{ id: pin, label: pin }] } : models;
        },
        deferredCatalog: support.resolveModelsOnCreate === false || !!support.catalogArgs,
        catalogChanged: support.catalogChangeCheck ? () => catalogChanged?.() ?? false : undefined,
        refreshModels: support.resolveModels || support.catalogArgs ? (options = {}) => refreshModels(options) : undefined,
        accountEnvironment: async () => (await accountOf()).env,
        snapshot,
        adapter: {
          provider: DRIVER_KIND,
          mcpToolSurface: support.driverKind === "fuigoAgent" || support.driverKind === "grokAgent" ? FUIGO_TOOL_SURFACE : NEUTRAL_TOOL_SURFACE,
          capabilities: {
            sessionModelSwitch: "unsupported",
            // DELETE-REVOKE-SCOPE (a): the turn's prompt bytes go out only in session/prompt, behind turn.beforeSubmit with no await
            // between them (sendTurn); a steer writes only after that prompt was sent (promptSent). Launch, session setup and MCP
            // connects run before and carry no memory frame.
            fencedWrites: true,
            // H1-SENDLOCK: a learning turn's session/prompt frame is written inside turn.fencedWrite (sendTurn)
            fencedLearningWrite: true,
            agentsMcp: !support.ownTools,
            memoryMcp: !support.ownTools,
            customMcp: !support.ownTools,
            ...(support.mcpStartTimeoutMs !== undefined && !support.ownTools ? { mcpStartTimeoutMs: support.mcpStartTimeoutMs } : {}),
            computerMcp: !support.ownTools,
            composioMcp: !support.ownTools,
            browserMcp: !support.ownTools,
            // q1024-toolgaps M2: the phone-harness skill mounts integrations.phone only where this is true (index.ts selectBundledSkills)
            phoneMcp: !support.ownTools,
            ...(support.ownTools ? { runsOnOwnTools: true } : {}),
            get images() { return engineTakesImages(imagesKey(), support.images !== false); },
            // The ACP session/prompt carries real image parts (see sendTurn),
            // so an engine that takes images at all is shown them.
            get imagesInline() { return engineTakesImages(imagesKey(), support.images !== false); },
            effortLevels: support.effortLevels,
            ...(support.modelVariants ? { effortMode: "model" as const } : {}),
            localComputerMcp: !config.fullAuto && !support.ownTools,
            folderTrust: support.folderTrust === true,
            get folderTrustVersion() { return support.folderTrust ? lastCliVersion || undefined : undefined; },
            get folderTrustGeneration() { return support.folderTrust ? support.folderTrustGeneration?.(lastCliVersion) ?? 1 : 1; },
            ...(support.textOnlyTurn ? { textOnlyTurn: true as const } : {}),
            ...(support.interjection || support.steer ? { queueing: true } : {}),
          },
          ...(support.textOnlyTurn ? { textOnlyExecutable: () => support.textOnlyExecutable?.(config) ?? config.cli, textOnlyTurn: (turn: import("../../memory/pip-transport.ts").TextOnlyTurnInput) => support.textOnlyTurn!(turn, config) } : {}),
          sendTurn,
          prewarm,
          // Close-confirmed stop (A2): resolve only once the child that served
          // this thread has closed; reject at the bounded deadline while the
          // process stays owned. A thread with no live child is already closed.
          // Every stop of a thread also retires its idle pooled process (a
          // Stop, a bot delete, the stall watchdog and a settings change all
          // arrive here), and the answer waits for that process's close too.
          interruptTurn: async (threadId, turnId, trigger) => {
            // nativecrash LLI-acp: the driver already owns this turn's one close, so a Stop joins it instead of closing a second time.
            // A refusal the lease won (or nobody claimed) falls through: this body is then the close the lease runs.
            const fencedTurn = fencedTurns.get(threadId);
            if (fencedTurn && fencedTurn.refusal.closer === "driver" && (!turnId || turnId === fencedTurn.turnId) && (active.get(threadId)?.turnId ?? fencedTurn.turnId) === fencedTurn.turnId) {
              const done = await fencedTurn.refusal.teardown;
              if (!done.confirmed) throw new ProviderStopUnconfirmedError(DRIVER_KIND, { closeConfirmed: false, reason: done.reason });
              return { closeConfirmed: true };
            }
            if (turnId && active.get(threadId)?.turnId !== turnId) return { closeConfirmed: false, reason: "stop-failed" };
            retireThread(threadId);
            // Child cleanup starts in this same tick. The destination probe is awaited beside the close waits under ONE budget,
            // and whatever the probe does (reject, time out) it can only add its own failure after the children are closed.
            const retiringTurn = active.get(threadId)?.interrupt(trigger);
            closeIdle(threadId, "interrupt");
            const probeWait = destinationProbes.has(threadId) ? waitDestination(threadId) : Promise.resolve();
            const [probeDone, turnDone, poolDone, retirementDone, mountsDone] = await Promise.allSettled([
              probeWait,
              waitTurnChildren(threadId, turnId, acpStopBudget()),
              poolTeardowns.wait(threadId, undefined, acpStopBudget()),
              retiringTurn,
              waitMountRelays(threadId, turnId),
            ]);
            if (retirementDone.status === "rejected") throw retirementDone.reason;
            if (turnDone.status === "rejected") throw turnDone.reason;
            if (poolDone.status === "rejected") throw poolDone.reason;
            const result = turnDone.value.closeConfirmed ? poolDone.value : turnDone.value;
            if (!result.closeConfirmed) throw new ProviderStopUnconfirmedError(DRIVER_KIND, result);
            if (mountsDone.status === "rejected" || !mountsDone.value) throw new ProviderStopUnconfirmedError(DRIVER_KIND, { closeConfirmed: false, reason: "stop-failed" });
            if (probeDone.status === "rejected") throw probeDone.reason;
            return result;
          },
          // The harness calls this whenever it rebuilds or drops a thread's
          // context outside a turn (memory refresh, relaunch): the idle
          // process must not carry the old native session into the next turn,
          // and a turn already running must not park its process afterwards.
          holdIdle: async () => {
            idleHeld++;
            let confirmed = true;
            // A prewarm already starting meets the hold at its launch, or parks and is closed on the spot: let it end first.
            for (const threadId of [...new Set([...pool.keys(), ...active.keys()])]) {
              if (prewarming.has(threadId) && !(await prewarming.wait(threadId))) confirmed = false;
            }
            const closing = [...pool.keys()];
            for (const threadId of closing) closeIdle(threadId, "deletion-hold");
            // The processes must be gone before the hold counts: a close the teardown could not confirm leaves the home alone.
            for (const threadId of closing) {
              try { if (!(await poolTeardowns.wait(threadId, undefined, acpStopBudget())).closeConfirmed) confirmed = false; } catch { confirmed = false; }
            }
            // Every teardown still outstanding counts, not only the keys still pooled: a process closed a moment ago, or one a
            // finished turn left behind, may still be writing.
            for (const outstanding of [poolTeardowns, teardowns]) {
              try { if (!(await outstanding.waitAll(acpStopBudget())).closeConfirmed) confirmed = false; } catch { confirmed = false; }
            }
            let released = false;
            return { confirmed, release: () => { if (!released) { released = true; idleHeld = Math.max(0, idleHeld - 1); } } };
          },
          resetSession: async (threadId) => {
            retireThread(threadId);
            closeIdle(threadId, "reset");
            const probeWait = destinationProbes.has(threadId) ? waitDestination(threadId) : Promise.resolve();
            const [probeDone, closedDone] = await Promise.allSettled([probeWait, poolTeardowns.wait(threadId, undefined, acpStopBudget())]);
            if (closedDone.status === "rejected") throw closedDone.reason;
            if (!closedDone.value.closeConfirmed) throw new ProviderStopUnconfirmedError(DRIVER_KIND, closedDone.value);
            if (probeDone.status === "rejected") throw probeDone.reason;
          },
          awaitTurnTeardown: async (threadId, turnId) => {
            const closed = await waitTurnChildren(threadId, turnId, acpStopBudget());
            return await waitMountRelays(threadId, turnId) ? closed : { closeConfirmed: false, reason: "stop-failed" };
          },
          awaitTurnClose: (threadId, turnId) => {
            const relays = ownedMountRelays(threadId, turnId);
            const mountsClosed = Promise.all(relays.map(relay => relay.stopped));
            // A cold relay can own children before the engine's teardown receipt exists.
            if (turnId && relays.length && !knowsTurnEngine(threadId, turnId))
              return mountsClosed.then(() => turnChildrenClosed(threadId, turnId));
            return Promise.all([turnChildrenClosed(threadId, turnId), mountsClosed]).then(() => {});
          },
          knowsTurnClose: (threadId, turnId) => knowsTurnEngine(threadId, turnId) || ownedMountRelays(threadId, turnId).length > 0,
          turnChildTracked: (threadId, turnId) => knowsTurnEngine(threadId, turnId) || ownedMountRelays(threadId, turnId).length > 0,
          askHostAction: async (threadId, call, signal) => {
            const turn = active.get(threadId);
            return turn?.askHostAction ? turn.askHostAction(call, signal) : null;
          },
          onPostureChange: async (threadId) => { await active.get(threadId)?.onPostureChange?.(); },
          respondToRequest: async (threadId, requestId, decision) => {
            const turn = active.get(threadId);
            const entry = turn?.asks.get(requestId);
            if (!entry) return "unavailable";
            const { finish, evidence } = entry;
            // The server forwards a stored frame, never a server-side binding.
            // Missing live asks (including after restart) send nothing.
            if (evidence && Object.hasOwn(decision, "identityFrame") &&
                (!decision.toolIdentity || canonicalJson(decision.toolIdentity) !== entry.identityWire || !matchesDriverAsk(evidence, decision.identityFrame))) {
              emit({ ...base(threadId, turn!.turnId), type: "runtime.error", message: "The saved approval differs from the engine request. Murage rejected it." });
              const rejected = await finish("deny", "system");
              if (rejected && typeof rejected === "object" && !rejected.ok) throw new ApprovalDeliveryError(rejected.reason, rejected.terminal);
              return rejected === false ? "unavailable" : "rejected";
            }
            if (decision.behavior === "answer") {
              // only a question ask carries the owner's picks to the engine
              if (!decision.answers?.length) return "unavailable";
              const delivered = await finish("answer", "user", decision.answers);
              return delivered === false ? "unavailable" : "answered";
            }
            const delivered = await finish(decision.behavior === "allow" ? "allow" : "deny", "user");
            if (delivered && typeof delivered === "object" && !delivered.ok) throw new ApprovalDeliveryError(delivered.reason, delivered.terminal);
            if (delivered === false) return "unavailable";
            return decision.behavior === "allow" ? "allowed-once" : "rejected";
          },
          hasSession: (threadId) => active.has(threadId),
          ...(support.interjection || support.steer ? {
            // A message into the running turn; "rejected" (the caller queues it)
            // when there is no live, unsettled turn or the engine cannot take it,
            // "uncertain" when Fuigo neither answered nor echoed it in time.
            steer: async (threadId: string, text: string, beforeWrite?: () => void, interjectionId?: string): Promise<SteerDelivery> => {
              const turn = active.get(threadId);
              return turn?.interject ? turn.interject(text, beforeWrite, interjectionId) : turn?.steer ? turn.steer(text, beforeWrite) : "rejected";
            },
          } : {}),
          stopAll: async () => {
            for (const turn of active.values()) turn.askStop();
            for (const threadId of new Set([...active.keys(), ...pool.keys(), ...fences.threads(), ...destinationProbes.keys(), ...pendingCatalogSetups.keys()])) retireThread(threadId);
            await stopAllOwned("stop_all");
          },
          onEvent: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        },
        dispose: async () => {
          disposed = true;
          for (const controller of pendingRelayWaits.values()) controller.abort();
          for (const probe of destinationProbes.values()) probe.controller.abort(); // M3: abort only, no epoch move (dispose is not a stop)
          // Dispose is not a stop (M3): release the pending catalog registrations without moving any thread's epoch.
          for (const setups of [...pendingCatalogSetups.values()]) for (const retire of [...setups]) retire();
          await stopAllOwned("dispose");
          // Same as codex: an unconfirmed close keeps listeners attached so
          // the owned child's late events are still accounted for.
          listeners.clear();
        },
      }, { oneShotFolder: support.oneShotFolder }), answerTransport);
    },
  };
}

/** The question tool's own name (the last `.` or `/` segment, minus an `mcp__server__` prefix), never the model's whole title. */
function bareQuestionToolName(raw: string): string {
  const trimmed = raw.trim().replace(/^mcp__.+__/i, "");
  return trimmed.split(/[./]/).pop() || trimmed;
}

/** Only the immutable revision and this turn’s fixed projection enter the pool key. */
function folderTrustPoolIdentity(gate: SendTurnInput["folderTrust"]): unknown {
  if (!gate?.snapshot) return gate ?? null;
  const { snapshot, ...fields } = gate;
  return { ...fields, snapshot: snapshot.fingerprint };
}
