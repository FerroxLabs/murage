import { pinEngineAccount } from "../engine-account-env.ts";
import { addAdvertisedModels, mergeModelCatalog } from "../model-catalog-refresh.ts";
import { claudeCatalog, claudeShortName, nativeClaudePick } from "./claude-catalog.ts";
import { probeFolder } from "../probe-folder.ts";
import { claudeResultLimit, usageLimitLine } from "../usage-limit-line.ts";
import { CLAUDE_BLOCKS } from "../../shared/tool-failure-summary.ts";
import { planUsageService } from "../plan-usage.ts";
import { plainMentions, outsideWords, turnMentions } from "./outsider-turn.ts";
import { atProcessExit } from "../process-exit.ts";
import { clearCompaction, markCompacted, pendingCompaction } from "./compaction-marks.ts";
import { claudeSessionFiles, isCustomAnthropicEndpoint, shrinkSessionImages } from "./claude-session-images.ts";
import { loadShrink } from "../image-thumbnail.ts";
import { NotModelRequest } from "../../shared/engine-transport.ts";
import { ENGINE_COMPACTED_RECOVERY, renderDriverReplay, textForNativeSession } from "../turn-context.ts";
import { armKeptWipeGuard, deliverWipeGuardTerminal, keepWipeGuard, wipeGuardTurnEnvironment } from './murage-exec-wipe.ts';
import type { KeptGuard } from '../wipe-guard/guard-file.ts';
import { wipeContextFor, wipeEnvironment } from '../wipe/context.ts';
import { withHideInherit, stripNodeOptionsExceptHide } from "../../shared/win-hide-child-process.mjs";
import { CLAUDE_NATIVE_SHELL_TOOLS } from './claude-tool-names.ts';
import { HelperReadEvidence } from './helper-read-evidence.ts';
import { complete_flag } from '../turn-settle.ts';
import { authenticatedTurnWrittenScripts, registerRecoveryScriptRequest } from '../no-limits-wipe-scripts.ts';
import { Duplex } from 'node:stream';
import { markTurnOutside } from '../email/external-marks.ts';
import { CLAUDE_BUILTIN_SERVERS, CLAUDE_UNUSABLE_TOOLS } from "./claude-unusable-tools.ts";
import { registerBusyloopPayloadSite, fluxRouteFor, registerBusyloopRequestSite } from "../../shared/flux-route.ts";
import { isTerminal, type Decision } from "../../shared/flux-busyloop.ts";
import { gatewayBusyLine } from "../limit-continuation.ts";
import { permissionReplyFits, PERMISSION_REPLY_TOO_LARGE, OWNER_PERMISSION_REPLY_TOO_LARGE } from '../permission-reply.ts';
import { settleOversizePermissionReply, guardEngineRelease } from '../decision/provider-release.ts';
import { deliverNative, type NativeAskSlot } from './native-ask.ts';
import { recordPostureAck } from './posture-tap.ts';
import { RequestTransport } from './request-transport.ts';
import { withRequestDelivery } from "./request-delivery.ts";
import { ClaudeStdinGate, type StdinFrame } from "./cli-stdin.ts";
import { awaitClaudeS2Barrier } from "./claude-s2-barrier.ts";
import { claudeS2ProcessWitness } from "./claude-s2-process-witness.ts";
import { engineStrays, unexplainedJobMembers } from "./engine-job.ts";
import { warmS2rOn } from "./warm-s2r-flag.ts";
import { beginClaudeS2Pending, hasClaudeS2Pending, holdClaudeS2Input } from "./claude-s2-pending.ts";
import { cliStdinEnd } from "./cli-stdin-eof.ts";
import type { Writable } from "node:stream";

type ClaudeStdinOwner = { requestUrl?: string; child: { stdin: Writable }; stdinGate?: ClaudeStdinGate; closing?: boolean; turn?: { stopRequested?: boolean; settled: boolean } | null };
/** Route before authorizing: held frames retain their generation fence, never
 * an admission grant or a closure bound to a discarded child's stdin. */
function cliStdinWrite(s: ClaudeStdinOwner, wire: string, done?: StdinFrame["done"], release?: StdinFrame["release"]): void {
  try {
    const gate = s.stdinGate ??= new ClaudeStdinGate();
    const route = gate.route({ wire, done, release });
    if (route === "held") return;
    if (route === "blocked") throw new Error(gate.failure ?? "S2 stdin blocked");
    const validate = () => {
      if (release && "turn" in s && (s.closing || !s.turn || s.turn.stopRequested || s.turn.settled)) throw new GateStopped("asked");
      if (!s.child.stdin.writable || s.child.stdin.destroyed) throw new Error("Claude stdin is not writable");
    };
    validate();
    const write = () => { validate(); return registerBusyloopRequestSite(fluxRouteFor(s.requestUrl), s.child.stdin.write(wire, done)); };
    if (release) release(write, validate); else write();
  } catch (error) {
    if (done) done(error instanceof Error ? error : new Error(String(error)));
    else throw error;
  }
}
import { CliMountRelay, mountedTurn, relayHoldReleased, type RelayHoldWait } from "./cli-mount-relay.ts";
import { engineJsonLine, emitEngineWire } from "./engine-wire.ts";
import { assertConsumingMountAdmission, freshMcpMountAdmission } from "./mcp-mounts.ts";
import { composeClose, fencedOf, fencedRefusalRegistry, fencedSubmit, isMemoryRefusal, refusalFor, releaseNativeAnswer, type CloseResult, type ConfirmedClose, type FencedRefusal } from "./engine-input.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { recordOutsideInstallChange } from "../outside-wire.ts";
import { cliFluxBudget } from "./cli-flux-budget.ts";
import { nativeTurnModel } from "../default-engine.ts";
import { botFolderOrThrow, BotFolderUnavailableError, programFolderOrThrow } from "../bot-folder.ts";
import type { ExecEnv } from "../../shared/mount-identity.ts";
import type { PhoneAskTurn } from "../phone-calls/contracts.ts";
import { phoneAskLine } from "./phone-tool-schemas.ts";
import { claudeModelExtras } from "./claude-model-extras.ts";
import { oneShots } from "../engine-one-shots.ts";
import { engineFailure, withCliMemoryLearning, type MemorySessionRunner } from "./cli-memory-learning.ts";
import { ENGINE_CHECK_CLAUDE_MD_EXCLUDES, isEngineCheckFolder } from "../engine-reply-check.ts";
import { isMemorySendFenced } from "../memory/learning-send-fence.ts";
import { isMemorySendBusy, type LearningGate } from "../memory/learning-send.ts";
import { CLOUD_BROKER_DIR, CLOUD_RENDER_MCP, CLOUD_RENDER_SYSTEM_PROMPT, CLOUD_WORKSPACE_ROOT, cloudTurnBot, cloudTurnEnvironment, cloudTurnRender, isCloudRenderPlaceholder } from "../cloud-home/turn-process.ts";
import {meterProxyServers} from "../io-proxy-receipts.ts";
import { cloudMcpStanza, cloudRenderMcp } from "../cloud-home/engine-render.ts";
import { cloudHomeCopy } from "../cloud-home/copy.ts";
import { cloudClaudeRenewalDue } from "../cloud-home/bot-state.ts";
import { CLAUDE_TOOL_SURFACE, renderMurageTurn } from "../murage-tool-surface.ts";
import { notePromptSent } from "../turn-hold.ts";
// Claude driver — upstream ClaudeDriver skeleton over agentcal's
// drivers/claude.js runtime (stream-json both directions, prompt over
// stdin, completion from a real `result` event — verified against
// claude 2.1.211 by agentcal). Per-turn CLI process; the conversation
// continues across turns via --resume <sessionId> (the resumeCursor).
//
// Integrations become MCP servers on the CLI:
//   - connected apps (the connector bridge, connector-proxy.ts) as tools
//   - the bot's cloud computer (box.ascii.dev) via server/computer-proxy.ts
//     — screenshot/exec/open_url, the CUA-on-the-box bridge
import { boundedEnvMs } from "./env-ms.ts";
import { awaitRequiredMcp, isUnsupportedAnswer, mcpEngineConnectBoundMs, mcpFirstAnswerMs, mcpReconnectWaitMs, McpStatusSupport, mcpWaitChipTitle, parseMcpStatus, splitMcpServers, toolsMayBeLoadingNotice, toolsStillLoadingNotice, ownerServersDownNotice, toolsUnavailableNotice, unavailableLabels, type McpReadiness, type McpStatusAnswer } from "./mcp-readiness.ts";
import { applyProviderRoute, type ProviderTurnRoute } from "../provider-routing.ts";
import { claudeTextOnlyTurn, ownerClaudeSignInMark } from "./headless-text-only.ts";
import { claudeBrowserMount, claudeFluxMounts } from "./claude-browser-mount.ts";
import { execFile, execFileSync } from "node:child_process";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { writeFileSync } from "../counted-fs.ts";
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, unlinkSync } from "node:fs";
import { parseDocument as parseYamlDocument } from "yaml";
import { createConnection as createNetConnection, createServer as createNetServer } from "node:net";
import { CLAUDE_UPDATE_MESSAGE, claudeExecutableIdentity, claudeLaunchRefusal, claudeLaunchRefusalError, ClaudeUpdateRequired, ClaudeNoAnswer, ClaudeProbeMissing, claudeVersionVerdict, knownClaudeCliVersion, requireClaudeCliVersion, type ClaudeLaunchRefusal } from "./claude-guards.ts";
import { homedir, tmpdir } from "node:os";
import { isAbsolute, join, dirname, win32 } from "node:path";
import { backgroundCapNote, backgroundWaitCapMs, SubtaskTracker } from "../subtasks.ts";

import { DATA_DIR, stripCapturedProviderEnv, stripRoutingEnv, stripWorkspaceCredentialEnv } from "../config.ts";
import { CLAUDE_SETTINGS_ENV_ALLOWLIST_2_1_305 } from "./claude-settings-env-allowlist-2.1.305.ts";
import { CLAUDE_SIGNIN_ANSWERS_FILE, ClaudeSigninAnswers, type ClaudeSigninScope } from "./claude-signin-answers.ts";
import { writeFileAtomic } from "../atomic.ts";
import { augmentedPath, envGeneration, ownerEnvOnce, ownerEnvPending } from "../env-path.ts";
import { engineLaunchFile } from "./isolation-cache.ts";
import { HOOK_ASK_BOUND_MS } from "./codex-hook.ts";
import { CLAUDE_BASH_WIPE_CALLBACK, CLAUDE_BASH_WIPE_HOOK, relayClaudeBash } from './claude-bash-hook.ts';
import { stepCalled, stepReturned } from "../step-detail.ts";
import { requestPreCompactFlush } from '../memory/precompact-flush.ts';
/** PEERS pick 4: Claude Code calls this SDK host hook before it compacts the chat (auto or /compact). SDK host callbacks
 * survive disableAllHooks, so no settings file is touched. Answered `{}` after the flush's first bounded step (precompact-flush.ts). */
export const CLAUDE_PRECOMPACT_CALLBACK = 'murage-precompact-flush';
const CLAUDE_PRECOMPACT_HOOK = { PreCompact: [{ hookCallbackIds: [CLAUDE_PRECOMPACT_CALLBACK] }] };
import { humanWaitOpen } from "../harness/human-wait.ts";
import { wakeAwareTimeout } from "../sleep-clock.ts";
import { CLAUDE_ACCOUNT_ENV_KEYS, claudeAccountEnvironment, resolveClaudeConfigDir } from "../claude-accounts.ts";
import { customMountEntries } from "../custom-mcp-mounts.ts";
import { toolFilePaths } from "../own-workspace-approval.ts";
import { engineToolFields } from "./contracts.ts";
import { claudeToolResultDirs, sessionFolders } from "../own-tool-results.ts";
import { fluxKey } from "../flux-config.ts";
import { applyFluxSurface, isFluxModel } from "../flux-routing.ts";
import { claudeCustomHeadersValue, fluxPageFor, fluxMemoryDecision, fluxTurnDecision, logFluxMemoryHeaders, type FluxMemoryDecision } from "../flux-memory-headers.ts";
import { mergeFluxCatalog } from "../flux-surface.ts";
import { awaitCliTreeStopped, CLI_CALLER_DEADLINE_MS, cliTreeConfirmedStopped, cliTreeStoppedSignal, forceCliTreeStopped, brokerSocketPath, cliJobExtraPids, cliVersionReader, describeSpawnFailure, engineJob, engineProcessPid, execCli, killCliTree, spawnCli, hostPowerKeyField } from "../procs.ts";
import { cachedCliVersion } from "../cli-version-cache.ts";
import { anyMountIncomplete, bindCredentialPath, clearMountsIncomplete, connectorMountRefsOf, connectorScopeOf, createTurnCredentialStore, splitTurnSecrets, type TurnCredentialStore } from "./turn-credentials.ts";
import { descendantBaseline, untrackedDescendants, processNames, prepareWindowsParentProof } from "./process-tree.ts";
import { reuseStats, type ReuseProcess, type SpareHandle } from "./reuse-stats.ts";
import { createPrewarmGate, createTurnMemory, PrewarmRefused, spawnInputsOf, warmPool, pastWarmMaxAge, spawnedAtOf } from "./warm-pool.ts";
import type { PrewarmFence } from "../contracts.ts";
import { credentialDigest, diffWarmKey, warmKey, type WarmKey } from "./warm-key.ts";
import { applyBedrockEnv, parseClaudeSettingsJson, bedrockAwsFiles, bedrockDeleteNames, bedrockErrorRowText, bedrockFrameApplies, bedrockIsLimit, bedrockSet, classifyBedrockError, classifyBedrockName } from "../bedrock-env.ts";
import { bedrockFence, bedrockLaunch, bedrockRuntime, type BedrockLaunch } from "../bedrock-launch.ts";
import { approvalSummary } from "../../shared/approval-summary.ts";
import { draftOnlyQualifies } from "../draft-only.ts";
import { boundedToolInput } from "../approval-text.ts";

import type {
  DriverCreateInput,
  ModelCatalog,
  ProviderDriver,
  ProviderInstance,
  ProviderStopResult,
  ProviderSnapshot,
  RuntimeEvent,
  RuntimeEventListener,
  SendTurnInput,
  TurnPaidBy,
} from "../contracts.ts";
import { computerProxyEnv } from "../container-computer.ts";
import { CLAUDE_DRIVER_KIND, newEventId, newId } from "../contracts.ts";
import {
  QUESTION_NOTES,
  answersFromMessage,
  fromClaude,
  fromElicitationForm,
  fromElicitationUrl,
  toElicitationContent,
  fromMuragebox,
  toClaudeAnswers,
  toMessageText,
  validateAnswers,
  type QuestionAnswer,
  type QuestionSpec,
} from "../question-normalize.ts";
import { QUESTION_TIMEOUT_MS } from "../../shared/questions.ts";
import { extractMcpImages } from "../mcp-tool-images.ts";
import { providerCloseDeadlineMs } from "./child-teardown.ts";
import { TurnStopProofs, type TurnStopProof } from "./turn-stop-proofs.ts";
import {
  classifyError,
  computeBackoff,
  createAttemptBoundary,
  interruptibleDelay,
  isPreAcceptFailure,
  ORG_LOGIN_OFF,
  RETRY_MAX_ATTEMPTS,
  type AttemptBoundary,
} from "./retry.ts";
import {
  applyClaudeInject,
  decodeInjectId,
  mergeLocalInject,
  probeLocalInjects,
  MODEL_CONNECTION_GONE,
} from "./local-inject.ts";
import { appendNative } from "./native.ts";
import { assertFinalEngineEnv, scrubFluxFromSignInEnv } from "../cloud-home/engine-flux-guard.ts";
import { createBoundedLineSplitter } from "./bounded-lines.ts";
import { LINE_FITTED_NOTICE, OVERSIZE_FITTED_ASK_LINE } from "../owner-turn-caps.ts";
import { registerIntake } from "../harness/intake.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import { BROKER_UNAVAILABLE_NOTE, PROXY_REPORT_PID_ARG, brokerPathForArgv } from "../permission-pipe.ts";
import { normalizeEngineCommands } from "../engine-commands.ts";
import { engineCommandText } from "../../shared/engine-commands.ts";
import { REPLY_MEMORY_CHECK_FAILED } from "../../shared/memory-reply-copy.ts";
import { engineClosedLine, mountStopCause, mountStoppedDetails, mountStoppedLine } from "./stop-copy.ts";
import { createStopGate, GateStopped, type GateEntry, type Verdict } from "./stop-gate.ts";
import { EngineStderrCapture, engineStderrRedacted } from "./acp/core.ts";
import { connectedAppsServerName } from "../../shared/connected-app-names.ts";
import type { McpMountRecord } from "../../shared/mount-identity.ts";
import { OWN_BUILTINS, OWN_UNASKED, ownToolListedOnTurn, type OwnBuiltin } from "../../shared/own-servers.ts";
import { EMAIL_TOOLS_ENV } from "./email-tool-schemas.ts";
import { inProjectCheck, realDir, realPathInOrder, walkRoot } from "../../shared/in-project.ts";
import { gateHit } from "../../shared/gate-files.ts";
import { relative as relativePath } from "node:path";
import { SENSITIVE_TEXT, claudeSensitiveAskRules } from "../../shared/sensitive-paths.ts";
import { chatAccountEnv, execEnvHanded, execEnvNow, handedEngineEnv, ownedTurnNames, type HandedEnv } from "../engine-env.ts";
import { gitBashDiscovery, type GitBashFound, type GitBashMiss } from "../tool-discovery.ts";
import { ABSENT_PINS, ENV_PINS } from "../../shared/arg-vocabulary.ts";
import { ClaudeGateRecord, ClaudeOverlayStore } from "./claude-private.ts";
import { LocalSetupError } from "../local-setup-failure.ts";
import { TurnRefusal } from "./turn-refusal.ts";
import { NarrowDenials } from "../narrow-denials.ts";
import { appendDecision } from "../decision-log.ts";
import { SHAPES_SOURCE, EXEC_ENV_FILE, EXEC_KEEP, EXEC_NONCE, execDiagCount, execEnvFilePath, execKeepHead, newestShellSnapshot, snapshotPathMissing, pathMissingLine, murageExecPrefix, newExecNonce, readExecFlag, watchExecFlag, withExecKeep, withoutConnection, writeExecEnvFile, type ExecFlag } from "./murage-exec.ts";
import { noteFrontMatterFallback, observeIsolationScan } from "../health/isolation-observer.ts";
import { engineNotClosedSentence, sendRefusedNotClosedSentence } from "../direct-late-close.ts";

/** Whether `claude` has been signed in.
 *
 * Credential storage is deliberately not inspected here. Claude Code uses the
 * macOS Keychain for OAuth, a JSON file on some platforms, and may gain other
 * backends over time. Presence checks also accept stale credentials. The CLI's
 * own machine-readable auth command is the source of truth for every backend.
 */
export function claudeSignedIn(
  cli: string,
  env: NodeJS.ProcessEnv,
  run: typeof execCli = execCli,
  leadArgs: string[] = [],
): Promise<boolean> {
  return claudeAuthStatus(cli, env, run, leadArgs).then((status) => status.signedIn === true);
}

/** What `auth status --json` said, with its failures kept apart from "signed out": a CLI that
 * refused Murage's launch flags (claudeLaunchRefusal: too old, or a managed MCP policy) is not a
 * lost login, and the snapshot must offer the update rather than a sign-in. `error` is the CLI's
 * own words (stderr or the spawn error) when it gave no status at all. */
export interface ClaudeAuthStatus {
  firstParty?: true;
  signedIn?: boolean;
  /** How the login is billed, from the CLI's own `authMethod`; absent when the CLI did not say or said something new. */
  billing?: "metered" | "subscription";
  refusal?: ClaudeLaunchRefusal;
  error?: string;
  /** Tells one sign-in from the next (a one-way mark of the names the CLI gave), so a plan reading never outlives its sign-in. */
  signIn?: string;
}

/** `claude auth status --json` names the login in `authMethod` (Claude Code 2.1.312 `auth status`, read from the
 *  CLI's own source): "claude.ai" (a Pro/Max/Team sign-in) and "oauth_token" (`claude setup-token`, the same
 *  subscription) are a subscription; "api_key" (ANTHROPIC_API_KEY or a Console "/login managed key"),
 *  "api_key_helper" and "third_party" (Bedrock, Vertex, Foundry) are billed per use. "none", a missing field or a
 *  value a newer CLI adds says nothing, so the display claims neither. */
export function claudeBillingOf(authMethod: unknown): "metered" | "subscription" | undefined {
  if (authMethod === "claude.ai" || authMethod === "oauth_token") return "subscription";
  if (authMethod === "api_key" || authMethod === "api_key_helper" || authMethod === "third_party") return "metered";
  return undefined;
}

// This proof belongs to the exact login reading and never leaves the server.
const firstPartyLogins = new WeakMap<ProviderSnapshot, string>();
/** The account of a first-party login, digested ("" when the CLI named none). Undefined: not a first-party login. */
export const claudeFirstParty = (snapshot: ProviderSnapshot): string | undefined => firstPartyLogins.get(snapshot);

/** One Claude sign-in per configured engine on this computer (plan-usage-report.ts parsePlanSubject). */
export const claudePlanSubject = (instanceId: string): string => `claude:${instanceId}:owner`;

export function claudeAuthStatus(
  cli: string,
  env: NodeJS.ProcessEnv,
  run: typeof execCli = execCli,
  leadArgs: string[] = [],
): Promise<ClaudeAuthStatus> {
  return new Promise((resolve) => {
    run(cli, [...leadArgs, "auth", "status", "--json"], { timeout: 8000, maxBuffer:65536, env }, (error, stdout, stderr) => {
      try {
        const killed = (error as { killed?: boolean } | null)?.killed;
        const status: unknown = killed ? undefined : registerBusyloopPayloadSite("read", JSON.parse(stdout));
        if (typeof status === "object" && status !== null && "loggedIn" in status && typeof status.loggedIn === "boolean") {
          const signedIn = status.loggedIn;
          const { apiProvider, authMethod, email, orgId } = status as Record<string, unknown>;
          const billing = signedIn ? claudeBillingOf(authMethod) : undefined;
          const signIn = signedIn && (email || orgId) ? createHash("sha256").update(JSON.stringify([email, orgId])).digest("hex") : undefined;
          const firstParty = signedIn && apiProvider === "firstParty" && (billing === "subscription" || authMethod === "api_key");
          resolve({ signedIn, ...(firstParty ? { firstParty: true as const } : {}), ...(billing ? { billing } : {}), ...(signIn ? { signIn } : {}) });
          return;
        }
      } catch { /* no status: read the failure below */ }
      const said = `${stderr ?? ""}\n${stdout ?? ""}`;
      const refusal = claudeLaunchRefusal(said);
      if (refusal) resolve({ refusal });
      // The exec buffer keeps stderr from its start (maxBuffer); it is redacted whole before the shown cut (acp/core.ts EngineStderrCapture).
      else {
        const truncated = (error as { stderrTruncated?: boolean } | null)?.stderrTruncated === true;
        const detail = engineStderrRedacted(String(stderr ?? ""), truncated).trim().slice(-300).trim();
        resolve({ error: detail || engineStderrRedacted(error?.message ?? "", false).trim().slice(-300).trim() || "auth status printed no status" });
      }
    });
  });
}

/** Adapted from OpenMausBot1d777ff7 (Apache-2.0). Match auth text only
 * after the CLI flags an API error; ordinary model discussion stays text. */
export function claudeAuthFailure(frame: { error?: unknown; is_api_error_message?: unknown }, text: string): boolean {
  if (frame.is_api_error_message !== true && typeof frame.error !== "string") return false;
  return frame.error === "authentication_failed" || classifyError({ text }).reason === "auth";
}

/** What the owner reads when Claude reports the login's organization has plan access turned off. The way forward comes
 * first. It names Settings, not the chat card: the CLI still reports this login as signed in, so that card can clear itself. */
export const CLAUDE_ORG_LOGIN_LINE = "To carry on with Claude, sign in with another account: open Settings, then AI subscriptions, Claude accounts. Claude says this login's organization has turned off plan access.";

/** Adapted from OpenMausBot 95a94daa (#1840, Apache-2.0). A model newer
 * than the installed Claude Code: the API refuses it and the CLI relays that
 * as an api-error frame ("Claude Code 2.1.268 does not support this model;
 * version 2.1.280 or newer is required. Run 'claude update'…"). It names no
 * model, so it covers every model it happens for. Like a signed-out turn, it
 * is fixed by changing the install, not by a retry. */
export function claudeVersionTooOld(frame: { error?: unknown; is_api_error_message?: unknown }, text: string): boolean {
  if (frame.is_api_error_message !== true && typeof frame.error !== "string") return false;
  return /\bClaude Code v?\d+(?:\.\d+)+ does not support this model\b/i.test(text);
}

/** The CLI environment shared by auth probes and real turns.
 *
 * Subscription users can be billed pay-as-you-go if an inherited API key
 * leaks through, and a nested CLI must not inherit this session's identity.
 * Keeping the probe and turn environments identical prevents setup from
 * claiming an API-key login that the turn itself would deliberately remove.
 */
export function claudeEnvironment(
  model?: string | null,
  source: NodeJS.ProcessEnv = process.env,
  providerRoute?: ProviderTurnRoute,
  // Flux Memory headers for this process. A caller with no turn (a reflection,
  // a catalog probe) gets the unknown-purpose default: off/off.
  fluxMemory: FluxMemoryDecision = fluxMemoryDecision({ audience: "unknown", page: fluxPageFor(providerRoute?.model ?? model) }),
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...cloudTurnEnvironment("claudeAgent", source, process.env.MURAGE_CLOUD_ROLE === "home" ? [] : ["CLAUDE_CODE_OAUTH_TOKEN"]), PATH: augmentedPath(), NPM_CONFIG_LOGLEVEL: "error" };
  // A Murage started from a terminal running Claude Code inherits that session's own names (its id, entrypoint,
  // messaging socket and token, AI_AGENT); none of them are this turn's.
  stripClaudeSessionEnv(env);
  // Plugins loaded from this variable need no settings entry, so the isolation's per-id disable
  // cannot reach them (claudeIsolation also sets it empty at flag level, over a settings `env`).
  delete env.CLAUDE_CODE_PLUGIN_DIRS;
  // The harness process may hold workspace credentials (xai/box/voice keys,
  // env-injected at boot); none of them are this CLI's to see.
  stripWorkspaceCredentialEnv(env);
  // A leftover `ANTHROPIC_BASE_URL`/`_AUTH_TOKEN`/`_MODEL` from a provider
  // switcher in the user's shell would redirect this turn off the CLI's own
  // login without a word — and `ANTHROPIC_AUTH_TOKEN` is the same Bearer
  // identity as the API key deleted below, so that guard needs this to hold.
  // Must run before applyClaudeInject: the inject re-sets what it means to.
  stripRoutingEnv(env);
  // Claude's own auto memory stays off in every Murage process: what a bot remembers is Murage's
  // to fence, and this store is shared by every bot and person that uses this CLI login.
  env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
  // ANTHROPIC_CUSTOM_HEADERS is set AFTER the account strip and the routing
  // strip, only for a Flux route (the headers mean nothing to another host),
  // and it replaces whatever the user's shell held: those belonged to a
  // different endpoint. It is part of the spawn contract (see the warm key).
  if (providerRoute) {
    applyProviderRoute(DRIVER_KIND, env, providerRoute);
    if (providerRoute.preset === "flux") env.ANTHROPIC_CUSTOM_HEADERS = claudeCustomHeadersValue(fluxMemory.headers);
  } else if (claudeRouting(env, model).flux) {
    env.ANTHROPIC_CUSTOM_HEADERS = claudeCustomHeadersValue(fluxMemory.headers);
  }
  // Last word: nothing Flux-bearing, under any name, reaches Claude Code on a home.
  scrubFluxFromSignInEnv(DRIVER_KIND, env);
  pinEngineAccount(env);
  return env;
}

/** The CLAUDE_CODE_* names that belong to one running Claude Code session (identity, IPC, plugin loading), exact. Any
 * other CLAUDE_CODE_* name is an owner's setting (login, gateway, certificates, extra body, ...) and is kept. */
const CLAUDE_SESSION_EXACT: ReadonlySet<string> = new Set([
  "CLAUDECODE", "AI_AGENT", "CLAUDE_PID", "CLAUDE_EFFORT", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_CHILD_SESSION",
  "CLAUDE_CODE_EXECPATH", "CLAUDE_CODE_SSE_PORT", "CLAUDE_CODE_PLUGIN_DIRS",
  // a remote session's own authentication (Claude Code reads the token file and the descriptor as session credentials)
  "CLAUDE_SESSION_INGRESS_TOKEN_FILE", "CLAUDE_CODE_WEBSOCKET_AUTH_FILE_DESCRIPTOR", "CLAUDE_CODE_REMOTE_SESSION_ID",
]);
const CLAUDE_SESSION_PREFIXES: readonly string[] = ["CLAUDE_CODE_SESSION_", "CLAUDE_CODE_MESSAGING_"];

/** Remove (in place) what a running Claude Code session hands its children: CLAUDECODE, AI_AGENT, CLAUDE_PID,
 * CLAUDE_EFFORT and the session-only names above (session id, entrypoint, exec path, messaging socket and token, a remote
 * session's ingress token file, websocket auth descriptor and id, ...). Every other CLAUDE_CODE_* name stays. Names are matched upper-cased (Windows names ignore case). */
export function stripClaudeSessionEnv(map: Record<string, string | undefined>): void {
  for (const name of Object.keys(map)) {
    const upper = name.toUpperCase();
    if (CLAUDE_SESSION_EXACT.has(upper) || CLAUDE_SESSION_PREFIXES.some((prefix) => upper.startsWith(prefix))) delete map[name];
  }
}

/** Every name claudeEnvironment and the account environment decide for a turn, removed from the owner's CAPTURED shell
 * map before the turn's own names are written back (in place). The capture can hold names this process never had (a
 * Finder launch: a provider switcher's ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN exported only in the shell), and
 * the strips above ran on this process's environment only, so without this they came back after sanitizing and a
 * subscription conversation went to the shell's provider. With a named account its login names are the account's. */
export function stripClaudeOwnedEnv(map: Record<string, string | undefined>, configDir?: string, platform: NodeJS.Platform = process.platform): void {
  stripCapturedProviderEnv(map, platform);
  stripClaudeSessionEnv(map);
  delete map.CLAUDE_CODE_PLUGIN_DIRS;
  // The permission reply limit belongs to this launch, including on Windows.
  for (const name of Object.keys(map)) {
    if (name === "MAX_MCP_OUTPUT_TOKENS" || (platform === "win32" && name.toUpperCase() === "MAX_MCP_OUTPUT_TOKENS")) delete map[name];
  }
  if (!configDir?.trim()) return;
  for (const name of Object.keys(map)) {
    const upper = name.toUpperCase();
    if (upper === "CLAUDE_CONFIG_DIR" || (CLAUDE_ACCOUNT_ENV_KEYS as readonly string[]).includes(upper) || upper.startsWith("CLAUDE_CODE_OAUTH_")) delete map[name];
  }
}

/** The MCP start-up settings for a turn's CLI. Murage waits for the servers
 * itself (gateMcpServers): required ones up to MCP_REQUIRED_WAIT_MS within one
 * recovery deadline, optional ones never (one still connecting is named to the
 * bot in the prompt). So the
 * CLI's own first-prompt hold, which otherwise waits for EVERY pending server
 * up to MCP_TIMEOUT (a slow optional server held a turn for 20 s on 2.1.280),
 * is off (0, honoured from 2.1.280 on), and MCP_TIMEOUT, which ends a connect
 * and the CLI's reconnect, is the engine connect bound (mcpEngineConnectBoundMs: a
 * server still starting on a busy computer is not abandoned). A build known not to answer
 * `mcp_status` (`statusSupported` false) keeps the CLI's own hold, bounded by
 * the reconnect wait as before: that hold waits for every pending server, optional
 * ones included, so it is not widened. */
export function claudeMcpStartupEnv(statusSupported = true): Record<string, string> {
  // Permission-prompt replies pass through Claude's ordinary MCP output limiter.
  // An oversized reply becomes a persisted-file notice (a string), which the
  // permission consumer rejects before parsing the allow JSON. Keep the judged
  // input, including narrowed calls, intact for every tool and approval source.
  // 2.1.305: FJt/c in the MCP limit chunk, rs in the MCP call chunk, RA in print.
  // This positive integer exceeds every possible JS string/token count, and
  // avoids both truncation and persistence without changing permission rules.
  const output = { MAX_MCP_OUTPUT_TOKENS: String(Number.MAX_SAFE_INTEGER) };
  return statusSupported
    ? { ...output, CLAUDE_CODE_MCP_STARTUP_WAIT_MS: "0", MCP_TIMEOUT: String(mcpEngineConnectBoundMs()) }
    : { ...output, MCP_TIMEOUT: String(mcpReconnectWaitMs()) };
}

/** Per CLI build (path and version): does it answer `mcp_status`. */
const claudeMcpStatusSupport = new McpStatusSupport();
/** Test hook: forget what was learned about CLI builds. */
export function resetClaudeMcpReadinessForTests(): void {
  claudeMcpStatusSupport.clear();
}

/** How long a settle check waits for the init-time baseline probe. */
const BASELINE_WAIT_MS = 5_000;
/** How long a retired generation's mount shims get to exit before the settle check calls the kept process not idle. */
const S2_SHIM_EXIT_WAIT_MS = 1_000;
const S2_NOTHING_EXEMPT: ReadonlySet<number> = new Set();
/** Kept turns in a row with a custom server failed before the process is recycled. */
const FAILED_ON_KEPT_TURNS = 2;
/** A result's subtype or stop reason for the log: a short protocol word, never free text. */
const RESULT_WORDS = new Set(["success", "error_during_execution", "error_max_turns", "error_max_budget_usd", "error_max_structured_output_retries", "end_turn", "max_tokens", "stop_sequence", "tool_use", "refusal", "pause_turn", "cancelled", "auth_required", "update_required", "completed", "aborted_streaming", "aborted_tools", "max_turns", "prompt_too_long", "blocking_limit", "model_error", "hook_stopped"]);
const resultLabel = (value: unknown): string => typeof value === "string" ? (RESULT_WORDS.has(value) ? value : "other") : value == null ? "none" : "other";
/** The fence's error name for the close line: a code or class name, never its message. */
const refusalName = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  const name = typeof code === "string" ? code : error instanceof Error ? error.name : "unknown";
  return `error=${name.replace(/[^\w.-]/g, "_").slice(0, 48)}`;
};
/** How long a turn whose steer may be unread waits after `result` for the
 * CLI's follow-up turn. Claude Code 2.1.309 starts it within milliseconds
 * (its `init` follows the result at once); without one the turn settles. */
const STEER_FOLLOW_UP_WAIT_MS = 2_000;
/** A steer written this long before the CLI's last tool result was read at
 * that point (the CLI reads queued input before the next model call). */
const STEER_FOLD_MARGIN_MS = 1_000;
/** 7A-DF D2: orders a steer write against the turn's read points (follow-up init, tool result) without a clock. */
let steerReadSeq = 0;

/** How long a prewarmed CLI gets to confirm its startup (its first stdout frame: the answer to
 * the `initialize` control request, or `init`). Its MCP config and prompt files are removed only
 * once it has; one that has not by then is retired first, and they go with its close. */
const prewarmFileGraceMs = (): number => {
  const v = Number(process.env.MURAGE_PREWARM_FILE_GRACE_MS);
  return Number.isFinite(v) && v >= 0 && process.env.MURAGE_PREWARM_FILE_GRACE_MS !== undefined ? v : 15_000;
};

const DRIVER_KIND = CLAUDE_DRIVER_KIND;
/** Thrown inside a dispatch whose Stop landed before its process launched. */
/** Errors thrown by a turn's submission fence (SendTurnInput.beforeSubmit):
 * nothing was written, so a relaunch refused by one shows no engine error. */
const submissionRefusals = new WeakSet<object>();
/** Attempt boundaries whose prompt write began (stdin.write called): a failure after that may have sent bytes, so it is uncertain (1.0.19 D4). */
const partialWrites = new WeakSet<object>();
const promptSubmissionRefusals = new WeakMap<object,{error:unknown}>();
/** Boundaries whose in-flight prompt write then failed: the bytes may have gone out, so the failure stays uncertain (never `refused`, never replayed). */
const failedInFlightWrites = new WeakSet<object>();
/** How long a hold waits for an idle engine to exit (longer than the 5 s the close itself allows before it kills). */
const HOLD_CLOSE_MS = 9_000;
/** Resolves true when the child has exited, false when it has not within `ms`. */
const childExited = (child: { exitCode: number | null; signalCode: unknown; once(event: "close", listener: () => void): unknown; off?(event: "close", listener: () => void): unknown }, ms: number): Promise<boolean> =>
  new Promise<boolean>((resolve) => {
    if (child.exitCode !== null || child.signalCode) { resolve(true); return; }
    const done = () => { clearTimeout(timer); resolve(true); };
    const timer = setTimeout(() => { child.off?.("close", done); resolve(false); }, ms);
    timer.unref?.();
    child.once("close", done);
  });
class StoppedBeforeLaunch extends Error {
  constructor() { super("the turn was stopped before it launched"); }
}
/** A prewarm is no user send: its gate entry is keyed apart from the thread, so a thread's Stop never reaches it (a Stop All, a reset-free dispose does). */
const PREWARM_GATE_KEY = "prewarm\u0000";
/** A stopped predecessor's close, or the deadline, whichever comes first: true when the deadline came first. sendTurn awaits it only through stopGate.step. */
const closedOrPastDeadline = (closed: Promise<void>, ms: number): Promise<boolean> =>
  new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(true), ms);
    timer.unref?.();
    closed.then(() => { clearTimeout(timer); resolve(false); }, () => { clearTimeout(timer); resolve(false); });
  });

/** Point one ALREADY-STRIPPED claude env at whatever backend `model` names,
 * and report the model id the CLI itself should be asked for.
 *
 * Flux Router and a local-host inject both write the same four `ANTHROPIC_*`
 * vars, so they are mutually exclusive by construction here: Flux is tried
 * first and `applyClaudeInject` only runs when Flux declined. (`decodeInjectId`
 * returns null for a `flux-` id — local-inject.ts:73-81 — so the inject would
 * no-op anyway, but the spec asks for the exclusion to be explicit rather than
 * inherited: flux-router-spec.md §4.1.)
 *
 * Flux uses the Anthropic Messages surface, `POST /anthropic/v1/messages`
 * (spec §1.1) — Claude Code appends `/v1/messages` to `ANTHROPIC_BASE_URL`, so
 * the base carries `/anthropic`. Both `ANTHROPIC_AUTH_TOKEN` and
 * `ANTHROPIC_API_KEY` are set: the gateway accepts either header, and setting
 * both is what stops the `delete env.ANTHROPIC_API_KEY` guard below from
 * half-routing the env.
 *
 * MUST run after `stripWorkspaceCredentialEnv`: `FLUX_API_KEY` is a workspace
 * credential (config.ts:551) and is already gone from `env` by the time this
 * runs, which is exactly why the key comes from `fluxKey()` — config and
 * `process.env` — and is never read back off `env` (flux-config.ts:3-9).
 */
function claudeRouting(
  env: NodeJS.ProcessEnv,
  model: string | null | undefined,
): { model: string | null; injected: boolean; flux?: boolean } {
  if (process.env.MURAGE_CLOUD_ROLE === "home" && isFluxModel(model)) throw new Error(cloudHomeCopy.claudeFluxOnHome);
  const flux = applyFluxSurface(DRIVER_KIND, env, model, fluxKey());
  if (flux.applied) return { model: flux.model, injected: true, flux: true };
  const applied = applyClaudeInject(env, model);
  // Neither routed: the CLI runs on its own login, and an inherited API key
  // would silently bill a subscription account pay-as-you-go.
  if (!applied.injected) delete env.ANTHROPIC_API_KEY;
  return applied;
}

export interface ClaudeConfig {
  cli: string;
  /** Named native account; absence preserves the user's default CLI namespace. */
  configDir?: string;
  permissionMode: "default" | "acceptEdits" | "auto" | "bypassPermissions";
  /** How long a turn stays open for the engine's background sub agents after
   * its first result before it ends with a note. Default 30 minutes, bounded
   * to 1 minute through 2 hours. */
  backgroundTaskCapMs?: number;
  /** Available Claude built-ins. An empty list passes `--tools ""`. */
  tools?: string[];
  /** Claude tool patterns to deny after the available set is selected. */
  disallowedTools?: string[];
  /** M9: this named account runs Claude on Amazon Bedrock. The binding itself lives in the binding store (server/bedrock-bindings.ts). */
  bedrock?: true;
}

// model catalog ported from upstream packages/contracts/src/model.ts
/** M9 D2: a Bedrock instance offers the CLI tier aliases (Claude Code maps each to the region's inference-profile id), never first-party ids. */
export function bedrockModelCatalog(custom: ModelCatalog["options"] = []): ModelCatalog {
  const aliases = [{ id: "opus", label: "Opus (Bedrock)" }, { id: "sonnet", label: "Sonnet (Bedrock)" }, { id: "haiku", label: "Haiku (Bedrock)" }];
  const extras = custom.filter((o) => !/^claude-/i.test(o.id) && !aliases.some((a) => a.id === o.id));
  return { default: "sonnet", options: [...aliases, ...extras] };
}

export const STATIC_CLAUDE_MODELS: ModelCatalog = {
  default: "claude-sonnet-5-5",
  options: [
    // https://platform.claude.com/docs/en/about-claude/models/overview (2026-12-23).
    { id: "claude-fable-5-2", label: "Claude Fable 5.2", contextWindow: 1_000_000 },
    { id: "claude-fable-5-1", label: "Claude Fable 5.1", contextWindow: 1_000_000 },
    { id: "claude-fable-5", label: "Claude Fable 5", contextWindow: 1_000_000 },
    // Opus 5.6 / Sonnet 5.6 (Claude CLI 2.1.356 carries both ids). Not the default:
    // the default must be a model the CLI floor (CLAUDE_MIN_VERSION) already ships.
    { id: "claude-opus-5-6", label: "Claude Opus 5.6", contextWindow: 1_000_000 },
    { id: "claude-opus-5-5", label: "Claude Opus 5.5", contextWindow: 1_000_000 },
    { id: "claude-opus-5", label: "Claude Opus 5" },
    { id: "claude-sonnet-5-6", label: "Claude Sonnet 5.6", contextWindow: 1_000_000 },
    { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", contextWindow: 1_000_000 },
    { id: "claude-sonnet-5", label: "Claude Sonnet 5" },
    { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", contextWindow: 1_000_000 },
    { id: "claude-haiku-4-5", label: "Claude Haiku 4.5" },
  ],
};

const CLAUDE_MODEL_ID = /^[a-z0-9][a-z0-9._:/-]*$/i;

/** Discovery cannot establish the payer of a saved bare id that Claude's sign-in could also bill. Only one live gateway
 *  can place it. While nothing serves it, `unsettled` refuses such a name; every other name goes to Claude as saved. */
async function resolveClaudeTurnModel(
  model: string | null | undefined,
  env: Record<string, string | undefined>,
  unsettled: (model: string) => boolean,
): Promise<string | null | undefined> {
  const native = model && nativeClaudePick(model);
  if (native) return native;
  if (!model || isFluxModel(model) || decodeInjectId(model) || STATIC_CLAUDE_MODELS.options.some(option => option.id === model)) return model;
  const matches = (await probeLocalInjects(env)).filter(row => row.model === model);
  if (!matches.length && !unsettled(model)) return model;
  if (matches.length !== 1 || matches[0]!.offlinePin || !decodeInjectId(matches[0]!.id)) throw new Error(MODEL_CONNECTION_GONE);
  return matches[0]!.id;
}

function claudeConfigDir(env: Record<string, string | undefined>): string {
  if (env.CLAUDE_CONFIG_DIR) return env.CLAUDE_CONFIG_DIR;
  return join(env.HOME || env.USERPROFILE || homedir(), ".claude");
}

function extrasFromUnknown(value: unknown): Array<{ id: string; label: string }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (typeof item === "string") {
      return CLAUDE_MODEL_ID.test(item) ? [{ id: item, label: item }] : [];
    }
    if (!item || typeof item !== "object") return [];
    const row = item as { id?: unknown; model?: unknown; slug?: unknown; name?: unknown; displayName?: unknown; label?: unknown };
    const id = [row.id, row.model, row.slug].find((candidate): candidate is string => typeof candidate === "string");
    if (!id || !CLAUDE_MODEL_ID.test(id)) return [];
    const label = [row.name, row.displayName, row.label].find((candidate): candidate is string => typeof candidate === "string");
    return [{ id, label: label || id }];
  });
}

/** Official Anthropic model ids, e.g. claude-sonnet-5-5 (no host:: inject prefix). */
const OFFICIAL_CLAUDE_ID = /^claude-[a-z0-9.-]+$/;

/** A Claude settings file's object, BOM and all (parseClaudeSettingsJson, SP06): every reader here sees what the overlay checked. */
function parseClaudeSettingsText(text: string): unknown {
  return parseClaudeSettingsJson(text);
}

/** Extra ids from ~/.claude/settings.json. Official cloud rows stay untagged.
 *  `model` is Claude Code's last-used slug, not a catalog — listing it as
 *  Custom put a non-inject id in the picker and the turn then had no
 *  ANTHROPIC_API_KEY ("Not logged in · Please run /login"). Live injects
 *  come from mergeLocalInject. */
export function readClaudeModelCatalog(env: Record<string, string | undefined> = process.env) {
  let settings: Record<string, unknown> = {};
  try {
    settings = parseClaudeSettingsText(readFileSync(join(claudeConfigDir(env), "settings.json"), "utf8")) as Record<string, unknown>;
  } catch {
    return STATIC_CLAUDE_MODELS;
  }

  const extras = [
    ...extrasFromUnknown(settings.availableModels),
    ...extrasFromUnknown(settings.customModels),
    ...extrasFromUnknown(settings.extraModels),
  ];
  const nestedEnv = settings.env && typeof settings.env === "object" ? (settings.env as Record<string, unknown>) : {};
  const envModel = nestedEnv.ANTHROPIC_MODEL ?? env.ANTHROPIC_MODEL;
  if (typeof envModel === "string") extras.push(...extrasFromUnknown([envModel]));
  // The owner's Claude Code setup (custom option, tier models). Only the settings.json
  // env counts: a value left in the shell by a provider switcher is stripped before the
  // spawn, so a row for it would be a phantom (see "ambient ANTHROPIC_MODEL" test).
  extras.push(...claudeModelExtras(nestedEnv, CLAUDE_MODEL_ID));

  const catalog = withClaudeExtras(extras);
  // Saved aliases and future IDs remain effective even when the picker does not list them.
  if (typeof settings.model === "string" && CLAUDE_MODEL_ID.test(settings.model)) {
    catalog.default = settings.model;
  }
  return catalog;
}

function withClaudeExtras(extras: Array<{ id: string; label: string }>) {
  const options = STATIC_CLAUDE_MODELS.options.map((option) => ({ ...option }));
  const seen = new Set(options.map((option) => option.id));
  for (const extra of extras) {
    if (seen.has(extra.id)) continue;
    seen.add(extra.id);
    // An Anthropic model id (claude-*) runs on the signed-in account like the
    // static rows; only other ids are local/custom models (OpenMausBot #1990).
    options.push(OFFICIAL_CLAUDE_ID.test(extra.id) ? { id: extra.id, label: extra.label } : { id: extra.id, label: extra.label, custom: true });
  }
  return { default: STATIC_CLAUDE_MODELS.default, options };
}

// Resolved from the server root, never relative to this file: bundling inlines
// this module into an entry one directory up, so a `".."` here would climb too
// far. See server/proxy-paths.ts.
const PROXY_PATH = SPAWNED_PROXIES.computer;
const PERM_PROXY_PATH = SPAWNED_PROXIES.permission;
/** The permission proxy's argv. r3.5 B8 (e): while warm.s2r is on the proxy is asked to report its pid on the broker (third word). */
const permissionProxyArgs = (socketPath: string): string[] => [PERM_PROXY_PATH, brokerPathForArgv(socketPath), ...(warmS2rOn() ? [PROXY_REPORT_PID_ARG] : [])];
/** What Claude Code answers for a call its own permission rules refused (the result carries no other sign of it): the call did not run,
 * and neither the owner nor Murage said no. */
const CLAUDE_RULE_REFUSAL = /^(?:<tool_use_error>)?(?:Permission to (?:use|read|edit|write) .{0,2000}? has been denied\b|Claude requested permissions? to .{0,2000}?, but you haven't granted it yet|File is in a directory that is denied by your permission settings|This command requires approval\b|.{0,2000}? was blocked\. For security, Claude Code (?:may|can) only\b)/s;
/** A tool result's text, whether the CLI sent a string or content blocks. */
const toolResultText = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content.map((part) => (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "")).join("\n")
      : "";
const DWEB_PROXY_PATH = SPAWNED_PROXIES.dweb;
// in the packaged app process.execPath is the Electron binary — this env
// makes it behave as plain node for the spawned MCP proxies (harmless in dev)
const NODE_ENV_FLAG = { ELECTRON_RUN_AS_NODE: "1" };

/** Remove the private directory of a --mcp-config file this process wrote. A Cloud
 * turn's file is the launcher's (CLOUD_RENDER_MCP, inside the turn's own /tmp): there
 * is nothing on the server's disk, and the placeholder is never a path to remove. */
function removeMcpConfigDir(filePath: string): void {
  if (isCloudRenderPlaceholder(filePath) || process.env.MURAGE_CLOUD_ROLE === "home") return;
  rmSync(dirname(filePath), { recursive: true, force: true });
}

function removePrivateTempDir(filePath: string | null | undefined): boolean {
  if (!filePath) return true;
  // Cloud home: the server never created this path (it lives in the turn's namespace).
  if (process.env.MURAGE_CLOUD_ROLE === "home") return true;
  try {
    rmSync(dirname(filePath), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
    return true;
  } catch {
    return false;
  }
}

// ── permission broker (ported from agentcal drivers/claude.js) ─────────
// A headless run that hits a permission acceptEdits doesn't cover should
// neither stall silently NOR get blanket-denied — it should ask the user.
// The broker is a net server on a per-turn socket; the proxy (spawned by
// the claude CLI) forwards asks over it and waits. A permission ask waits
// for the owner until it is answered or the turn ends (Sean 10-29: cards
// wait on every engine, direct chat included). Unanswered questions
// wait up to 30 minutes and then receive an honest "nobody answered" —
// never an invented answer presented as the owner's (0.1.52 ASK2).
interface Ask {
  /** Set only by the host in-memory recovery connection. */
  recoveryScript?: true;
  id: string;
  kind: "permission" | "question";
  /** Absent when the ask did not name a tool; never replaced by a stand-in (Rule 55). */
  tool?: string;
  /** Absent when the ask carried no input object; never replaced by `{}` (Rule 55). */
  input?: Record<string, unknown>;
  at: number;
  /** question asks: what the card shows and what answers are checked against */
  questions?: QuestionSpec[];
  /** askcardpay3: the CLI's tool_use_id for this call, as the permission proxy forwards it (absent: none was sent) */
  callId?: string;
  /** The step this ask is about, for an ask that came by the wipe check's hook and so has no callId. */
  itemId?: string;
}
type AskBehavior = "allow" | "deny" | "answer";
type AskResolutionSource = "user" | "timeout" | "system" | "auto" | "unavailable";
/** Ends one MCP elicitation: what goes back to the CLI (unless `write` is
 * false: the CLI withdrew it, or the process is gone) and why. */
type ElicitEnd = (outcome: "accept" | "decline" | "cancel", source: AskResolutionSource, answers?: readonly QuestionAnswer[], write?: boolean) => void | Promise<boolean>;

/** Claude's limits on a call to the broker, set on that one server. Claude 2.1.310 ends a stdio MCP call after 30 minutes
 *  with no progress, and after 27.8 hours in all, unless the server names its own `timeout`, which raises both for that
 *  server alone. The broker sends no progress while a card waits, so without this a card dies under the owner at 30 minutes.
 *  Equal to the Codex hook's ceiling (HOOK_ASK_BOUND_MS, Sean 10-29): a transport limit, never a card deadline. */
export const CLAUDE_BROKER_TOOL_TIMEOUT_MS = HOOK_ASK_BOUND_MS;
const DUPLICATE_ASK_ID_NOTE = "Murage: duplicate ask id, so this request is skipped.";
const BROKER_RETIRE_RECEIPT_MS = 300;

/** The system-source reply for an ask that outlives the turn — used both to
 * drain in-flight `pending` asks on close() and to answer one that arrives
 * on an already-closed broker (see the `closed` branch below). */
function systemEndedReply(kind: Ask["kind"]): { behavior: AskBehavior; message: string } {
  return kind === "question"
    ? { behavior: "answer", message: "Murage: the turn is ending, so wrap up." }
    : { behavior: "deny", message: "Murage: the turn ended" };
}

/**
 * Rule 54, F4 for Claude: the records for exactly the `mcpServers` keys the
 * driver wrote into this turn's `--mcp-config` file. The connector server
 * (under either of its names) is `own:connector`, a built-in is `own:<builtin>`
 * and a custom mount is `custom:<registry name>`. Nothing else is listed: the
 * project `.mcp.json` and the owner's user config are never enumerated, because
 * the CLI starts with `--strict-mcp-config`. A key holding `__` is never
 * recorded (Rule 11); the mount site refuses it before it is written.
 */
export function claudeMountRecords(keys: readonly string[], connectorKey: string | undefined, customNames: ReadonlySet<string>): McpMountRecord[] {
  const builtinByName = new Map<string, OwnBuiltin>(
    (Object.keys(OWN_BUILTINS) as OwnBuiltin[]).filter((builtin) => builtin !== "connector").map((builtin) => [OWN_BUILTINS[builtin], builtin]),
  );
  const records: McpMountRecord[] = [];
  for (const key of keys) {
    if (key.includes("__")) continue;
    if (customNames.has(key)) records.push({ engineName: key, mountId: `custom:${key}`, provenance: "custom" });
    else if (key === connectorKey) records.push({ engineName: key, mountId: "own:connector", provenance: "own" });
    else if (builtinByName.has(key)) records.push({ engineName: key, mountId: `own:${builtinByName.get(key)}`, provenance: "own" });
  }
  return records;
}

/** Rule 51 for Claude: the exact `mcp__<server>__<tool>` names of a built-in own mount's OWN_UNASKED tools,
 * the only own tools the turn pre-allows on `--allowedTools`. A whole server (`mcp__phone`) is never named
 * there: the CLI runs every tool of a listed server unasked, so phone taps, web_search, register_artifact and
 * dweb_opencode_run would never reach the muragebox broker or the stop line. A mount with no OWN_UNASKED row
 * (phone, computer) gets none, and every one of its calls asks through the broker. */
export function claudeOwnUnaskedTools(builtin: OwnBuiltin, emailMode?: string): string[] {
  const server = OWN_BUILTINS[builtin];
  // the email tools only on a turn whose email mount listed them (dark launch: with no mode the list is the build without email)
  return OWN_UNASKED.filter((row) => row.mount === `own:${builtin}`)
    .flatMap((row) => row.tools.filter((tool) => ownToolListedOnTurn(tool, emailMode)).map((tool) => `mcp__${server}__${tool}`));
}

/** The broker's own two tools: `approve` is the `--permission-prompt-tool` and `ask_user` is the agent's
 * question card (server/permission-proxy.ts). Both are the broker itself, so they are named exactly. */
export const CLAUDE_BROKER_TOOLS = ["mcp__muragebox__approve", "mcp__muragebox__ask_user"] as const;

/** One human-readable line for an ask — what the card subtitle shows. */
function askSummary(ask: Ask, phoneTurn?: PhoneAskTurn): string {
  const input = ask.input;
  if (ask.questions?.length) return ask.questions[0]!.question.slice(0, 300);
  if (!input) return "";
  const phone = phoneAskLine(ask.tool, input as Record<string, unknown>, phoneTurn);
  if (phone) return phone;
  if (typeof input.question === "string") return input.question.slice(0, 300);
  if (typeof input.command === "string") return approvalSummary(input.command);
  if (typeof input.url === "string") return input.url.slice(0, 200);
  const text = JSON.stringify(input);
  return text === "{}" ? (ask.tool ?? "") : text.slice(0, 200);
}

/** U22: the turn's stopReason, and the reason its process is recycled, when the permission proxy lost its broker. */
export const BROKER_LOST = "permission_broker_lost";
/** What the owner reads when that happens. */
export const BROKER_LOST_MESSAGE = "Murage lost its connection to this engine's approval cards, so this turn stopped. Send your message again to carry on.";

export function permissionSocketPath(threadId: string, botId?: string) {
  // A readable prefix alone is not unique: ids that agree on their first
  // characters ("t-perm-dup-1", "t-perm-dup-2") would share a socket. POSIX
  // hides that — a new broker's listen replaces the socket FILE, so the name
  // always points at the fresh server — but Windows named pipes live in a
  // global namespace that is never unlinked, and a reused name races the
  // previous broker's async teardown. Half the tag is a digest of the FULL
  // id so distinct threads get distinct sockets.
  //
  // The bot is folded into the digest too (OpenMausBot d83f5b3b3, #1102):
  // the driver's broker table is process-wide, so two bots whose turns ever
  // shared a thread id would otherwise share one socket, and one bot's
  // approval answers could reach the other's broker. The digest keeps 128
  // bits so no two bot and thread pairs can meet on one name by chance. A
  // POSIX path that would pass the 104-byte sun_path limit under a deep
  // home moves to a short temp name inside brokerSocketPath, so the longer
  // tag never costs a bind.
  const key = botId ? `${botId}\0${threadId}` : threadId;
  const prefix = threadId.replace(/[^\w-]/g, "").slice(0, 4);
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 32);
  return brokerSocketPath(process.env.MURAGE_CLOUD_ROLE === "home" ? CLOUD_BROKER_DIR : DATA_DIR, `${prefix}${digest}`);
}

/** Paths the broker may bind, tried in order. Windows named pipes are never
 * unlinkable, and a hung CLI child from an earlier server process can hold a
 * name for minutes, so fresh suffixes let the new broker bind immediately.
 * POSIX gets a short temp fallback because macOS rejects Unix socket paths
 * longer than its small `sun_path` limit; a deep test HOME or long username
 * can otherwise make every approval silently unavailable. The proxy learns
 * the actual bound path from its argv, so either fallback is transparent. */
export function brokerSocketCandidates(threadId: string, botId?: string): string[] {
  const base = permissionSocketPath(threadId, botId);
  if (process.platform !== "win32") {
    const scope = createHash("sha256")
      .update(`${DATA_DIR}\0${process.pid}\0${botId ?? ""}\0${threadId}`)
      .digest("hex")
      .slice(0, 32);
    return process.env.MURAGE_CLOUD_ROLE === "home" ? [base] : [base, join(tmpdir(), `murage-perm-${scope}.sock`)];
  }
  return [
    base,
    `${base}-${randomBytes(3).toString("hex")}`,
    `${base}-${randomBytes(3).toString("hex")}`,
  ];
}

/** True when `path` exists and is owned by a uid other than this process (POSIX only). */
function socketNameHeldByAnotherUid(path: string): boolean {
  if (process.platform === "win32" || typeof process.getuid !== "function") return false;
  try {
    return lstatSync(path).uid !== process.getuid();
  } catch {
    return false;
  }
}

/** True when `path` is a POSIX socket some process still accepts on. A
 * refused connect means a dead socket file that may be cleared.
 * Windows pipes are never unlinked, so they are not probed (POSIX only). */
export async function socketNameHasLiveListener(path: string, timeoutMs = 1_000): Promise<boolean> {
  if (process.platform === "win32") return false;
  try {
    if (!lstatSync(path).isSocket()) return false;
  } catch {
    return false;
  }
  return await new Promise<boolean>((resolve) => {
    const probe = createNetConnection(path);
    let settled = false;
    const done = (live: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      probe.destroy();
      resolve(live);
    };
    // A listener that neither accepts nor refuses within the window is
    // treated as live: skipping a name is recoverable, stealing it is not.
    const timer = setTimeout(() => done(true), timeoutMs);
    probe.once("connect", () => done(true));
    // Only a refusal (no listener) or a vanished name proves the socket is
    // dead. Any other failure (EAGAIN on a full backlog, EACCES, EMFILE)
    // leaves the name to its owner.
    probe.once("error", (error: NodeJS.ErrnoException) => done(!(error.code === "ECONNREFUSED" || error.code === "ENOENT")));
  });
}

/** Per socket name, the tail of the binds waiting on it (see the bind loop). */
const brokerBindLocks = new Map<string, Promise<void>>();
async function acquireBrokerBindLock(path: string): Promise<() => void> {
  const prior = brokerBindLocks.get(path) ?? Promise.resolve();
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const tail = prior.then(() => held);
  brokerBindLocks.set(path, tail);
  await prior;
  return () => {
    release();
    if (brokerBindLocks.get(path) === tail) brokerBindLocks.delete(path);
  };
}

export async function createPermissionBroker(opts: {
  releaseBinding?: SendTurnInput["releaseBinding"];
  threadId?: string;
  /** Candidate bind paths, tried in order; the first that listens wins. */
  socketPaths: string[];
  onAsk: (ask: Ask) => void;
  onResolve: (resolved: Ask & { behavior: AskBehavior; source: AskResolutionSource }) => void;
  canAllow?: (requestId:string,updatedInput?:Record<string,unknown>)=>boolean;
  permissionOutputTokenLimit?: number;
  onDelivery?: (requestId: string, accepted: boolean) => void;
  isActive?: () => boolean;
  /** A question on this turn takes the 30 minute note (contracts: unattendedAskNote). */
  askNote?: () => boolean;
  /** How long that note waits. Tests only; the product value is QUESTION_TIMEOUT_MS. */
  noteMs?: number;
  /** CL1-4 (N3): the live owner of a fenced reply, read at the refusal: the turn (settled first), the session it runs on (the close
   * target) and that session's confirmed retire. null = no live turn (the refusal only registers, as a notice-time reply does). */
  refusalCtx?: (error: unknown) => { owner: { fenced?: FencedRefusal; teardowns?: Promise<unknown>[]; settleFenced?: () => Promise<unknown> }; target: object; close: (R: FencedRefusal) => ConfirmedClose } | null;
}) {
  let generationBinding = opts.releaseBinding ?? null;
  let refusalCtx = opts.refusalCtx;
  let generation = 0;
  let generationRetiring = false;
  let generationChange: Promise<void> | undefined;
  let pendingBinding: SendTurnInput["releaseBinding"] | null;
  const connections = new Set<import("node:net").Socket>();
  // r3.5 B8 (e): the pid each permission proxy reported first on its connection, with the generation the connection belongs to.
  const proxyHellos = new Map<import("node:net").Socket, { pid: number; generation: number }>();
  const noteMs = opts.noteMs ?? QUESTION_TIMEOUT_MS;
  const outOfBand = new Set<string>();
  const pending = new Map<
    string,
    {
      ask: Ask;
      gone: () => void;
      finish: (
        behavior: AskBehavior,
        message: string | undefined,
        source: AskResolutionSource,
        answers?: Record<string, string | string[]>,
        updatedInput?: Record<string, unknown>,
      ) => Promise<boolean>;
    }
  >();
  // server.close() only stops accepting NEW connections — it does not touch
  // a connection that's already open. A still-alive child's MCP proxy can
  // keep sending asks on such a connection after the turn has ended, and
  // this handler stays fully wired to it. Without this flag those asks would
  // become new `pending` entries and `request.opened` cards for a turn the
  // driver already forgot (`active.delete(threadId)` already ran), which can
  // never be answered — the "zombie card" in issue #211.
  let closed = false;
  let boundPath = opts.socketPaths[0] ?? "";
  const connectionHandler = (conn: import("node:net").Socket, recoveryScript=false) => {
    const owned = new Set<string>();
    const gone = () => { for (const id of owned) pending.get(id)?.gone(); };
    conn.on('error', gone); conn.on('close', gone);
    const connectionGeneration = generation;
    const answerBinding = generationBinding;
    connections.add(conn);
    conn.once("close", () => { connections.delete(conn); proxyHellos.delete(conn); });
    const answer = (socket: import("node:net").Socket, value: unknown) => {
      if (connectionGeneration !== generation) return false;
      const serialized = JSON.stringify(value) + "\n";
      return releaseNativeAnswer(answerBinding, "claude:broker", serialized, () => NotModelRequest("Claude broker replies on the local socket to an existing hook request.", socket.write(serialized)));
    };
    /** CL1-5: a fenced local reply (or owner answer) is a recorded refusal on the turn (joined by dispatch generation), never swallowed.
     * The proxy only resolves on an answer or a closed connection, so the refused connection closes (fail-closed deny). */
    const refusedReply = (error: unknown, site: string, close = true): boolean => {
      // N3 owner composite: with a live owner turn the claim is a DRIVER close: the turn settles first (settleFenced), then the
      // connection closes and the captured session is retired and confirmed. No live turn (settled, between turns): register only.
      const ctx = isMemoryRefusal(error) ? refusalCtx?.(error) ?? null : null;
      const R = refusalFor(error, site, { engine: DRIVER_KIND, threadId: opts.threadId ?? "", binding: answerBinding, kind: "turn", owner: ctx?.owner, target: ctx ? ctx.target : undefined });
      if (close) conn.destroy();
      if (ctx && R?.closer === "driver") {
        const connClosed: ConfirmedClose = () => new Promise<CloseResult>(resolve => {
          if (conn.closed) return resolve({ confirmed: true });
          conn.once("close", () => resolve({ confirmed: true })); conn.destroy();
        });
        const closing = R.close(composeClose(ctx.owner, connClosed, ctx.close(R)));
        ctx.owner.teardowns?.push(closing);
      }
      return R !== undefined;
    };
    // A native socket error (including a proxy exiting during Stop) is not
    // a retained-context lookup failure. The owning transport handles closure.
    conn.on("error", () => {});
    // The ask proxy runs in the engine's process tree; its asks are framed
    // by line with no size limit (MAIN-RULING cause22-no-transport-caps).
    const askLines = createBoundedLineSplitter({
      onLine: (line) => handleAskLine(line),
      // 1.0.21 group B (design3-fable B R1): an ask past the string limit is never shown on cut text: that one ask gets the
      // oversize deny on this socket by its id (the proxy resolves only on an answer); never broker-unavailable.
      onFit: (line) => {
        if (connectionGeneration !== generation) return;
        let msg: any;
        try { msg = registerBusyloopPayloadSite("read", JSON.parse(line)); } catch { return; }
        if (!msg || typeof msg !== "object" || msg.t !== "ask" || msg.id === undefined || msg.id === null) return;
        const kind = msg.kind === "question" ? "answer" : "deny";
        try { answer(conn, { t: "answer", id: String(msg.id), behavior: kind, message: OVERSIZE_FITTED_ASK_LINE }); }
        catch (error) { refusedReply(error, "claude.broker.fit"); }
      },
    });
    conn.on("data", (chunk: Buffer) => askLines.push(chunk));
    const handleAskLine = (line: string) => {
      if (connectionGeneration !== generation) return;
      let msg: any;
      try {
        msg = registerBusyloopPayloadSite("read", JSON.parse(line));
      } catch {
        return;
      }
      if (msg.t === "hello") {
        // First report only, and only on a connection of the current generation (a retired connection returned above).
        if (!proxyHellos.has(conn) && Number.isInteger(msg.pid) && msg.pid > 0) proxyHellos.set(conn, { pid: msg.pid, generation: connectionGeneration });
        return;
      }
      // LEDGER-1026 H80: the proxy withdrew one of its own asks (the engine cancelled the tool call). Its card settles as on a
      // closed connection: closed, not answered, nothing written back. Another connection's ask is never touched.
      if (msg.t === "withdraw") { const id = String(msg.id); if (owned.has(id)) pending.get(id)?.gone(); return; }
      if (msg.t !== "ask") return;
      const askId = String(msg.id ?? newId());
      const kind = msg.kind === "question" ? ("question" as const) : ("permission" as const);
      if (closed || generationRetiring) {
        // Closure is terminal and takes precedence over every active-turn
        // rule, including duplicate-id rejection. Never register a pending
        // entry or notify onAsk, but always answer an existing connection:
        // permission-proxy.ts only resolves on an explicit answer (or a
        // connection error/close), so a silent drop would hang the tool.
        try {
          answer(conn, { t: "answer", id: askId, ...systemEndedReply(kind) });
        } catch (error) { refusedReply(error, "claude.broker.1"); }
        return;
      }
      // A retained Claude process keeps its proxy connection between
      // turns. Late/background asks must still fail closed without opening
      // a card for a turn that has already settled.
      if (opts.isActive && !opts.isActive()) {
        try {
          answer(conn, { t: "answer", id: askId, ...systemEndedReply(kind) });
        } catch (error) { refusedReply(error, "claude.broker.2"); }
        return;
      }
      // `pending` is server-scoped, not per-connection: two asks with the
      // same id — a buggy/adversarial client, never a legitimate retry
      // (permission-proxy mints a fresh randomUUID per ask) — would
      // otherwise let the second `pending.set` silently overwrite the
      // first, orphaning it as an unanswerable card once the first
      // resolves and deletes the shared key. Reject before either ask
      // becomes visible to onAsk.
      if (pending.has(askId)) {
        console.warn("native broker duplicate=1");
        try {
          answer(conn, { t: "answer", id: askId, behavior: "deny", message: DUPLICATE_ASK_ID_NOTE });
        } catch (error) { refusedReply(error, "claude.broker.3"); }
        return;
      }
      const ask: Ask = { id: askId, kind, ...(recoveryScript?{recoveryScript:true as const}:{}), ...(typeof msg.tool === "string" && msg.tool ? { tool: msg.tool } : {}), ...(msg.input && typeof msg.input === "object" && !Array.isArray(msg.input) ? { input: msg.input as Record<string, unknown> } : {}), ...(kind === "permission" && typeof msg.callId === "string" && msg.callId ? { callId: msg.callId } : {}), ...(typeof msg.itemId === "string" && msg.itemId ? { itemId: msg.itemId } : {}), at: Date.now() };
      if (kind === "question") {
        // Engine-controlled input becomes a card only once it is bounded and
        // well formed. A question the owner cannot be shown is answered at
        // once with why, instead of opening a card nobody can answer.
        const normalized = ask.tool === "AskUserQuestion" ? fromClaude(ask.input) : fromMuragebox(ask.input);
        if (!normalized.ok) {
          try {
            answer(conn, { t: "answer", id: askId, behavior: "deny", message: QUESTION_NOTES.unshowable(normalized.error) });
          } catch (error) { refusedReply(error, "claude.broker.4"); }
          return;
        }
        ask.questions = normalized.questions;
      }
      const slot: NativeAskSlot = { closed: false };
      const commit = (accepted: boolean, behavior: AskBehavior, source: AskResolutionSource) => {
        pending.delete(askId); owned.delete(askId); timer?.clear();
        opts.onDelivery?.(askId, accepted);
        opts.onResolve({ ...ask, behavior: accepted ? behavior : 'deny', source: accepted ? source : 'unavailable' });
      };
      const finish = (behavior: AskBehavior, message: string | undefined, source: AskResolutionSource,
        answers?: Record<string, string | string[]>, updatedInput?: Record<string, unknown>) => {
        const frame = JSON.stringify({ t: 'answer', id: askId, behavior, message, ...(answers ? { answers } : {}), ...(updatedInput ? { updatedInput } : {}) }) + '\n';
        const receipt = deliverNative(slot, source === 'user' || source === 'auto' ? 'answer' : 'retire', frame,
          () => new Promise<boolean>((resolve, reject) => { try { releaseNativeAnswer(answerBinding, "claude:broker", frame, () => NotModelRequest("Claude broker replies on the local socket to an existing hook request.", conn.write(frame, error => resolve(!error)))); } catch (error) { if (isMemoryRefusal(error)) reject(error); else resolve(false); } }),
          () => connectionGeneration === generation && conn.writable && !conn.destroyed,
          accepted => commit(accepted, behavior, source),
          () => behavior !== 'allow' || !generationRetiring && opts.canAllow?.(askId, updatedInput) !== false,
          source === 'system' && generationRetiring
            ? { timeoutMs: BROKER_RETIRE_RECEIPT_MS, onTimeout: () => conn.destroy() } : undefined,
          error => { refusedReply(error, "claude.broker.finish", false); });
        // Failed writes on a live socket keep the ask and its original timer armed.
        void receipt.then(ok => { if (!ok && !slot.closed) opts.onDelivery?.(askId, false); });
        return receipt;
      };
      // A question left unanswered gets an honest non-answer: Claude sees a
      // deny whose note says nobody answered, never a guess in the owner's
      // name. The card stays behind as Expired with "Send as a message".
      // A permission card has no deadline: it waits for the owner.
      // Awake time (1.0.10 C3): a sleep with a question card open does not count toward its deadline.
      const timer = kind === "permission" || !opts.askNote?.() ? undefined : wakeAwareTimeout(
        () => finish("deny", QUESTION_NOTES.timeout(Math.max(1, Math.round(noteMs / 60_000))), "timeout"),
        noteMs,
      );
      owned.add(askId);
      pending.set(askId, { ask, finish, gone: () => {
        if (!slot.closed) { slot.closed = true; commit(false, 'deny', 'unavailable'); }
      } });
      opts.onAsk(ask);
    };
  };
  // Bind the first candidate that will take a listener. A broker that
  // never came up used to be silent — every approval then timed out into a
  // deny nobody could explain. Keep the turn fail-closed on total failure,
  // but leave an actionable diagnostic either way.
  let server: ReturnType<typeof createNetServer> | null = null;
  for (const [index, candidate] of opts.socketPaths.entries()) {
    // One probe-unlink-listen per name at a time in this process (U1 M4): two
    // brokers starting together for the same name could both see it absent,
    // and the second unlink would remove the first one's live socket.
    const releaseBind = await acquireBrokerBindLock(candidate);
    try {
    const attempt = createNetServer(connectionHandler);
    // A name already held by another uid is never replaced or bound over: take the next candidate.
    if (socketNameHeldByAnotherUid(candidate)) {
      console.error(`permission broker: ${candidate} is held by another user, skipped`);
      if (index === opts.socketPaths.length - 1) console.error(`permission broker unavailable on ${candidate}`);
      continue;
    }
    // A name some live broker still listens on is never unlinked: replacing
    // it would route that broker's proxy (or this one) to the wrong turn.
    // Only a dead socket left by an ended process is cleared.
    if (await socketNameHasLiveListener(candidate)) {
      console.error(`permission broker: ${candidate} has a live listener, skipped`);
      if (index === opts.socketPaths.length - 1) console.error(`permission broker unavailable on ${candidate}`);
      continue;
    }
    try {
      unlinkSync(candidate);
    } catch {}
    let outcome = await new Promise<"listening" | (Error & { code?: string })>((resolve) => {
      attempt.once("listening", () => resolve("listening"));
      // SAFETY: net 'error' events carry syscall errors; the optional
      // `code` is only read defensively below.
      attempt.once("error", (error) => resolve(error as Error & { code?: string }));
      attempt.listen(candidate);
    });
    // A fallback under the shared OS temp root must not be connectable by
    // another local account. DATA_DIR is private already, but applying the
    // same mode to every POSIX socket keeps the rule simple and fail-closed.
    if (outcome === "listening" && process.platform !== "win32") {
      try {
        chmodSync(candidate, process.env.MURAGE_CLOUD_ROLE === "home" ? 0o660 : 0o600);
      } catch (error) {
        try {
          attempt.close();
        } catch {}
        try {
          unlinkSync(candidate);
        } catch {}
        outcome = error as Error & { code?: string };
      }
    }
    if (outcome === "listening") {
      if (index > 0) {
        console.error(`permission broker: ${opts.socketPaths[0]} is still held — bound fallback ${candidate}`);
      }
      boundPath = candidate;
      server = attempt;
      attempt.on("error", (error) => {
        console.error(`permission broker error on ${candidate}: ${error.message}`);
      });
      break;
    }
    try {
      attempt.close();
    } catch {}
    if (index === opts.socketPaths.length - 1) {
      console.error(`permission broker unavailable on ${candidate}: ${outcome.message}`);
      break;
    }
    } finally {
      releaseBind();
    }
  }
  // Never hand the proxy an occupied candidate when every bind failed. That
  // could connect it to a stale (or unrelated) listener instead of this
  // broker, defeating the fail-closed boundary.
  if (!server) throw new Error("claude: permission broker could not bind a local socket");
  const drain = () => [...pending.values()].map(p => {
    const { behavior, message } = systemEndedReply(p.ask.kind);
    return p.finish(behavior, message, "system");
  });
  return {
    /** A host-hook recovery enters the ordinary broker without its socket.
     * The in-memory transport still uses pending asks and deliverNative. */
    recoverBash(input:Record<string,unknown>,signal:AbortSignal,recoveryScript=false,itemId?:string):Promise<{behavior:'allow'|'deny';updatedInput?:Record<string,unknown>}> {
      return new Promise(resolve=>{
        let done=false;
        const finish=(answer:{behavior:'allow'|'deny';updatedInput?:Record<string,unknown>})=>{
          if(done)return;done=true;signal.removeEventListener('abort',abort);resolve(answer);
          setImmediate(()=>conn.destroy());
        };
        const conn=new Duplex({read(){},write(chunk,_encoding,callback){
          try{const answer=registerBusyloopPayloadSite("read", JSON.parse(chunk.toString()));callback();finish({behavior:answer.behavior==='allow'?'allow':'deny',...(answer.updatedInput?{updatedInput:answer.updatedInput}:{})});}
          catch{callback();finish({behavior:'deny'});}
        }});
        const abort=()=>{finish({behavior:'deny'});conn.destroy();};
        signal.addEventListener('abort',abort,{once:true});
        if(signal.aborted){abort();return;}
        connectionHandler(conn as import('node:net').Socket,recoveryScript);
        conn.push(JSON.stringify({t:'ask',id:newId(),tool:'Bash',input,...(itemId?{itemId}:{})})+'\n');
      });
    },
    /** Revoke card/allow ingress now, then give only the fixed retirement
     * replies a bounded chance to obtain their actual write receipts. Never
     * advance the connection generation while its denial is still unwritten. */
    nextGeneration(binding: SendTurnInput["releaseBinding"] = undefined): Promise<void> {
      const next = binding ?? null;
      if (generationChange) {
        if (pendingBinding !== next) return Promise.reject(new Error("CLAUDE_BROKER_GENERATION_RETIRING"));
        return generationChange;
      }
      generationRetiring = true;
      pendingBinding = next;
      const receipts = drain();
      const change = (async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          if (receipts.length) await Promise.race([
            Promise.allSettled(receipts),
            new Promise<void>(resolve => { timer = setTimeout(resolve, BROKER_RETIRE_RECEIPT_MS); timer.unref?.(); }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
          generation++;
          // Terminal retirement keeps the socket until the bounded helper stop delivers EOF.
          if (binding !== undefined) { for (const conn of connections) conn.destroy(); connections.clear(); }
          // Any receipt still absent at the bound is unaccepted. Retire its
          // card once before the successor can answer an old request id.
          for (const p of [...pending.values()]) p.gone();
          generationBinding = next;
          // Retirement leaves no card ingress between turns. Only an
          // explicitly admitted successor binding reopens this broker.
          generationRetiring = binding === undefined;
        }
      })();
      generationChange = change;
      const finished = () => { if (generationChange === change) generationChange = undefined; };
      void change.then(finished, finished);
      return change;
    },
    /** r3.5 B8 (e): the one pid reported by the permission proxy on this generation's live connections; undefined when none
     * reported or two different processes did (nothing is proven then). */
    proxyPid(): number | undefined {
      const pids = new Set([...proxyHellos].filter(([conn, hello]) => hello.generation === generation && connections.has(conn) && !conn.destroyed).map(([, hello]) => hello.pid));
      return pids.size === 1 ? [...pids][0] : undefined;
    },
    /** Called after this generation's bounded helper shutdown, never to revoke authority. */
    closeRetiredConnections(): void {
      if (!generationRetiring) return;
      for (const conn of connections) conn.destroy();
      connections.clear();
    },
    /** Settle one ask. A question takes `answer` (with the owner's picks)
     * or `deny` — an explicit skip, delivered immediately. Before 0.1.52 a
     * deny on a question was refused, so closing a question card left
     * Claude waiting out the whole timeout. */
    /** Rule 69e / 63: settle a permission ask Murage decided itself (an in-project call), with
     * the call as judged or the narrowed call as `updatedInput`. */
    settle(askId: string, behavior: "allow" | "deny", message: string | undefined, source: AskResolutionSource, updatedInput?: Record<string, unknown>): boolean {
      const p = pending.get(askId);
      if (!p || p.ask.kind !== "permission" || generationRetiring && behavior === "allow") return false;
      p.finish(behavior, message, source, undefined, updatedInput);
      return true;
    },
    answer(askId: string, behavior: AskBehavior, message?: string, answers?: QuestionAnswer[], updatedInput?: Record<string, unknown>): boolean {
      const p = pending.get(askId);
      if (!p || generationRetiring) return false;
      if (p.ask.kind === "question") {
        if (behavior === "allow") return false;
        if (behavior === "deny") {
          p.finish("deny", message || QUESTION_NOTES.skipped, "user");
          return true;
        }
        const questions = p.ask.questions ?? [];
        const given = answers?.length ? answers : answersFromMessage(questions, message);
        if (!given) return false;
        const checked = validateAnswers(questions, given);
        if (!checked.ok) return false;
        if (p.ask.tool === "AskUserQuestion") {
          p.finish("answer", undefined, "user", toClaudeAnswers(questions, checked.answers));
        } else {
          p.finish("answer", toMessageText(questions, checked.answers), "user");
        }
        return true;
      }
      if (behavior === "answer") return false;
      p.finish(behavior, message, "user", undefined, behavior === "allow" ? updatedInput : undefined);
      return true;
    },
    /** Only the driver's SDK hook relay registers these ids, before connecting. */
    registerOutOfBand(askId: string): () => void {
      outOfBand.add(askId);
      return () => { outOfBand.delete(askId); };
    },
    allowFits(askId: string, updatedInput?: Record<string, unknown>): boolean {
      const input = pending.get(askId)?.ask.input;
      // The SDK control response bypasses MCP's cap, but its relay is bounded.
      const limit = outOfBand.has(askId) ? 4 * 1024 * 1024 - 1024 : opts.permissionOutputTokenLimit ?? Number.MAX_SAFE_INTEGER;
      return !input || permissionReplyFits(input, updatedInput, limit);
    },
    /** Cards this turn's engine is waiting on. */
    openAsks: () => pending.size,
    /** NOLIMITS v1 V5: the ask is still waiting (not answered, not ended by a stop or a close). */
    isPending: (askId: string): boolean => pending.has(askId),
    /** CL1-4 (N3): the driver names the live owner of a fenced reply after it has the broker (see opts.refusalCtx). */
    ownRefusals(ctx: NonNullable<typeof opts.refusalCtx>): void { refusalCtx = ctx; },
    pause() {
      drain();
    },
    close() {
      closed = true;
      outOfBand.clear();
      drain();
      try {
        server?.close();
      } catch {}
      try {
        unlinkSync(boundPath);
      } catch {}
    },
    /** Where the broker actually listens — argv for the proxy child must
     * use this, not the deterministic base, when a fallback was bound. */
    socketPath: boundPath,
  };
}

function decodeToolList(value: unknown, field: "tools" | "disallowedTools"): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`claude: ${field} must be an array of non-empty strings`);
  const decoded: string[] = [];
  const seen = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string" || !entry.trim()) {
      throw new Error(`claude: ${field} must be an array of non-empty strings`);
    }
    const normalized = entry.trim();
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    decoded.push(normalized);
  }
  return decoded;
}

function decodeConfig(raw: unknown): ClaudeConfig {
  const o = (raw ?? {}) as Record<string, unknown>;
  const mode = o.permissionMode;
  if (mode !== undefined && mode !== "default" && mode !== "acceptEdits" && mode !== "auto" && mode !== "bypassPermissions") {
    throw new Error(`claude: invalid permissionMode ${JSON.stringify(mode)}`);
  }
  const tools = decodeToolList(o.tools, "tools");
  const disallowedTools = decodeToolList(o.disallowedTools, "disallowedTools");
  if(o.configDir!==undefined&&typeof o.configDir!=="string")throw new Error("claude: configDir must be a string");
  const configDir=typeof o.configDir==="string"?o.configDir.trim():undefined;
  if(configDir)resolveClaudeConfigDir(configDir);
  const backgroundTaskCapMs = o.backgroundTaskCapMs;
  if (backgroundTaskCapMs !== undefined && (typeof backgroundTaskCapMs !== "number" || !Number.isFinite(backgroundTaskCapMs) || backgroundTaskCapMs <= 0)) {
    throw new Error("claude: backgroundTaskCapMs must be a positive number of milliseconds");
  }
  return {
    ...(typeof backgroundTaskCapMs === "number" ? { backgroundTaskCapMs } : {}),
    cli: typeof o.cli === "string" ? o.cli : "claude",
    ...(configDir?{configDir}:{}),
    permissionMode: (mode as ClaudeConfig["permissionMode"]) ?? "acceptEdits",
    ...(tools !== undefined ? { tools } : {}),
    ...(disallowedTools !== undefined ? { disallowedTools } : {}),
    ...(o.bedrock !== undefined && o.bedrock !== null && typeof o.bedrock === "object" && !Array.isArray(o.bedrock) ? { bedrock: true as const } : {}),
  };
}

function firstText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b?.type === "text" && b.text)
      .map((b) => b.text)
      .join("");
  }
  return "";
}

/** A turn's own cost from the CLI's total_cost_usd, which is not a per-turn
 * figure: it is "cumulative across turns in streaming-input sessions — each
 * result carries the running total so far" (2.1.282), and a retained process
 * runs turn after turn. So a turn costs the growth since the total its
 * process reported for the turn before — or, for a process's first turn,
 * since the total the CLI restored on --resume (see restoredCostBase). With
 * no known start (null) the turn keeps its whole figure. A total that went
 * down is not the same count, so it is taken whole too rather than booked as
 * a negative cost. Rounding to 1e-10 USD removes only the float noise of the
 * subtraction. */
export function turnCostFromRunningTotal(total: number | null, previous: number | null): number | null {
  if (total === null) return null;
  if (previous === null || total < previous) return total;
  return Number((total - previous).toFixed(10));
}

/** One running cost state, read from a `result`: total_cost_usd and, per
 * model, the [input, cache read, cache write, output] tokens of modelUsage.
 * Both count the whole session so far, including anything --resume restored. */
export interface ClaudeCostSnapshot {
  total: number;
  models: Record<string, [number, number, number, number]>;
}

export function claudeCostSnapshot(total: unknown, modelUsage: unknown): ClaudeCostSnapshot | null {
  if (typeof total !== "number" || !Number.isFinite(total)) return null;
  const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : 0);
  const models: ClaudeCostSnapshot["models"] = {};
  if (modelUsage && typeof modelUsage === "object" && !Array.isArray(modelUsage)) {
    for (const [model, raw] of Object.entries(modelUsage as Record<string, unknown>)) {
      if (!raw || typeof raw !== "object") continue;
      const u = raw as Record<string, unknown>;
      models[model] = [count(u.inputTokens), count(u.cacheReadInputTokens), count(u.cacheCreationInputTokens), count(u.outputTokens)];
    }
  }
  return { total, models };
}

/** The running total a resumed session already carried before this
 * process's first turn. On --resume the CLI (2.1.282) restores the session's
 * cost from an earlier state — not always the latest one this driver saw —
 * so that turn's total_cost_usd and modelUsage include the earlier turns.
 * The restored state is the earlier state that sits inside the new counts
 * and leaves exactly this turn's own usage: in one model (usage leaves out
 * side calls such as a Haiku title) or summed over all models (a turn split
 * between two); nothing restored is 0. When no state fits exactly — the CLI
 * saved work that never reported a result, like an interrupted turn — the
 * latest state inside the new counts stands, so that work is booked once,
 * with this turn. Either way the latest state wins, not the highest total:
 * a resume that went back to an older state leaves later, lower totals. */
export function restoredCostBase(
  earlier: readonly ClaudeCostSnapshot[],
  current: ClaudeCostSnapshot,
  usage: { input: number; cacheRead: number; cacheWrite: number; output: number },
): number {
  const turn = [usage.input, usage.cacheRead, usage.cacheWrite, usage.output];
  const nothing: ClaudeCostSnapshot = { total: 0, models: {} };
  let exact: number | null = null;
  let inside = 0;
  // oldest first: the session's states in the order they were recorded
  for (const state of [nothing, ...earlier]) {
    const within = Object.entries(state.models).every(([model, counts]) =>
      counts.every((n, i) => n <= (current.models[model]?.[i] ?? 0)));
    if (!within) continue;
    inside = state.total;
    const growth = Object.entries(current.models).map(([model, counts]) =>
      counts.map((n, i) => n - (state.models[model]?.[i] ?? 0)));
    const isTurn = (counts: number[]) => counts.every((n, i) => n === turn[i]);
    const summed = turn.map((_, i) => growth.reduce((sum, counts) => sum + counts[i]!, 0));
    if (growth.some(isTurn) || isTurn(summed)) exact = state.total;
  }
  return exact ?? inside;
}

/** Each Claude session's latest cost states, so the first turn after a
 * --resume can tell what the CLI restored — after an app restart too. Small
 * by design: a few states for the most recent sessions. */
const COST_HISTORY_FILE = join(DATA_DIR, "claude-cost-history.json");
const COST_HISTORY_SESSIONS = 100;
const COST_HISTORY_STATES = 8;

function isCostSnapshot(value: unknown): value is ClaudeCostSnapshot {
  if (!value || typeof value !== "object") return false;
  const { total, models } = value as { total?: unknown; models?: unknown };
  return typeof total === "number" && !!models && typeof models === "object" &&
    Object.values(models).every((counts) => Array.isArray(counts) && counts.length === 4 && counts.every((n) => typeof n === "number"));
}

/** Session ids come from files and from the CLI; the names every object
 * already has are never a key. */
const FORBIDDEN_COST_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function readCostHistory(): Record<string, ClaudeCostSnapshot[]> {
  const history: Record<string, ClaudeCostSnapshot[]> = Object.create(null);
  try {
    const parsed: unknown = registerBusyloopPayloadSite("read", JSON.parse(readFileSync(COST_HISTORY_FILE, "utf8")));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return history;
    for (const [id, states] of Object.entries(parsed)) {
      if (FORBIDDEN_COST_KEYS.has(id)) continue;
      history[id] = Array.isArray(states) ? states.filter(isCostSnapshot) : [];
    }
  } catch {
    return Object.create(null);
  }
  return history;
}

function recordCostState(sessionId: string, state: ClaudeCostSnapshot): void {
  if (FORBIDDEN_COST_KEYS.has(sessionId)) return;
  const history = readCostHistory();
  const states = [...(history[sessionId] ?? []), state].slice(-COST_HISTORY_STATES);
  // most recent session last, so the oldest ones are dropped first
  delete history[sessionId];
  history[sessionId] = states;
  const ids = Object.keys(history);
  for (const id of ids.slice(0, Math.max(0, ids.length - COST_HISTORY_SESSIONS))) delete history[id];
  try {
    writeFileAtomic(COST_HISTORY_FILE, JSON.stringify(history), { mode: 0o600 });
  } catch {
    // a lost state only means a later resume keeps its whole figure
  }
}

// Idle warm children are held by the shared adaptive pool (warm-pool.ts): no
// fixed count, memory-aware, least recently used evicted first, never a busy one.
/** The managed (policy) settings files Claude Code reads on this platform, each with its
 * `managed-settings.d` drop-in directory beside it. */
// Test seam only (L2W-7b managed row): the policy path is fixed system-wide and a test container cannot write it. Nothing in
// production sets this; while set, every reader of the managed path (overlay, draft facts, revision, idle-compact) sees it.
/** The `mcp` field of the Claude warm key: the stable mounts with the spawn nonce replaced by a placeholder. Exported so a witness
 * builds the key field through production's own code rather than its own copy. */
export function claudeWarmMcpPart(stableServers: Record<string, unknown>, execNonce: string | null | undefined): unknown {
  return execNonce ? registerBusyloopPayloadSite("read", JSON.parse(JSON.stringify(stableServers).split(execNonce).join("<exec-nonce>"))) : stableServers;
}
let warmKeyObserverForTests: ((key: WarmKey, parts: { mcp: unknown }) => void) | null = null;
/** Test seam: sees the exact warm key the driver builds for each turn, with the `mcp` value that went into it. Production never sets it. */
export function observeClaudeWarmKeyForTests(observer: ((key: WarmKey, parts: { mcp: unknown }) => void) | null): void { warmKeyObserverForTests = observer; }
let managedPathsForTests: string[] | null = null;
export function overrideManagedClaudeSettingsPathsForTests(paths: string[] | null): void { managedPathsForTests = paths; }
export function managedClaudeSettingsPaths(platform: NodeJS.Platform = process.platform): string[] {
  if (managedPathsForTests) return [...managedPathsForTests];
  if (platform === "darwin") return ["/Library/Application Support/ClaudeCode/managed-settings.json"];
  if (platform === "win32") return ["C:\\Program Files\\ClaudeCode\\managed-settings.json", "C:\\ProgramData\\ClaudeCode\\managed-settings.json"];
  return ["/etc/claude-code/managed-settings.json"];
}
function fileStamp(path: string): string {
  try {
    const st = statSync(path);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "-";
  }
}
function dropInStamp(dir: string): string {
  try {
    return readdirSync(dir).filter((name) => name.endsWith(".json")).sort().map((name) => `${name}=${fileStamp(join(dir, name))}`).join(",") || "-";
  } catch {
    return "-";
  }
}
const gitRootsByCwd = new Map<string, string[]>();
/** The git roots whose `.claude/settings.local.json` Claude Code resolves for `cwd`: the
 * repository root (`--show-toplevel`) and, for a linked worktree, the main checkout's root
 * (the parent of `--git-common-dir`). Cached per cwd; empty outside git or without git. */
export function claudeGitRoots(cwd: string): string[] {
  const cached = gitRootsByCwd.get(cwd);
  if (cached) return cached;
  let roots: string[] = [];
  try {
    const [top, common] = execFileSync("git", ["rev-parse", "--show-toplevel", "--git-common-dir"], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000, windowsHide: true }).split(/\r?\n/).map((line) => line.trim());
    // git prints forward slashes and long names on Windows, so each root is its real path, resolved in order
    // (shared/in-project.ts), and one that does not resolve is dropped, never kept as written
    if (top) {
      const real = realDir(top);
      if (real) roots.push(real);
    }
    if (common) {
      const commonDir = realPathInOrder(common, cwd);
      const main = "cannot" in commonDir ? null : realDir(dirname(commonDir.real));
      if (main && /[\\/]\.git$|^\.git$/.test(common) && !roots.includes(main)) roots.push(main);
    }
  } catch {
    roots = [];
  }
  gitRootsByCwd.set(cwd, roots);
  return roots;
}
/** mtime+size (never contents) of every settings file the CLI loads once per process: the
 * global config dir's, the project's `<cwd>/.claude/settings.json` and `settings.local.json`,
 * the local file at the repository root and the main checkout's root (as Claude Code resolves
 * it from a subdirectory or a worktree), and the managed policy files. A change to any (hooks,
 * MCP servers, permissions, effort) ends reuse. */
export function claudeSettingsRevision(env: NodeJS.ProcessEnv, cwd: string, managed: string[] = managedClaudeSettingsPaths()): string {
  const dir = env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const project = join(cwd, ".claude");
  const local = [...new Set([project, ...claudeGitRoots(cwd).map((root) => join(root, ".claude"))])];
  return [
    ...["settings.json", "settings.local.json"].map((name) => fileStamp(join(dir, name))),
    fileStamp(join(project, "settings.json")),
    ...local.map((path) => fileStamp(join(path, "settings.local.json"))),
    ...managed.flatMap((path) => [fileStamp(path), dropInStamp(join(dirname(path), "managed-settings.d"))]),
  ].join("|");
}

/** The version of the isolation contract below. A Claude session made under an older contract (or
 * before there was one) may carry the owner's personal setup in its recorded prompt, which
 * `--resume` restores whatever flags the new process gets, so it is never resumed: the harness
 * starts a fresh engine session and replays the conversation (session.started carries this number,
 * the store keeps it beside the cursor, and index.ts compares it). Bump it whenever
 * claudeIsolation changes what a session may contain. 2: the personal main agent (`agent`) and
 * account-synced skills are off too (a resumed session restores its recorded main agent). */
export const CLAUDE_ISOLATION_CONTRACT = 2;

/** Bounds on reading the owner's personal folders, so a huge or looping tree cannot stall a spawn. */
const PERSONAL_SCAN_DEPTH = 8;
const PERSONAL_SCAN_FILES = 2000;
/** Front matter longer than this is not read (the CLI's agents and skills keep theirs short). */
const FRONT_MATTER_BYTES = 64 * 1024;

/** The CLI's own agents (2.1.281 and 2.1.295 binaries, `agentType:"..."`, and the agent list a
 * session prints). A personal agent file that names one of these is never denied by name: an
 * `Agent(Explore)` rule would switch the built-in off for the bot too. */
export const CLAUDE_BUILT_IN_AGENTS: ReadonlySet<string> = new Set([
  "claude", "claude-code-guide", "comment-thread-analyst", "Explore", "general-purpose", "Plan", "statusline-setup",
]);

const scanWarned = new Set<string>();
/** Process-lifetime notices: once per folder/reason, or per file for all front-matter failures.
 * A partial list still switches most of the owner's setup off; refusing would cost their chat. */
function scanWarn(key: string, message: string, level: "warn" | "info" = "warn"): void {
  if (scanWarned.has(key)) return;
  scanWarned.add(key);
  console[level](`claude isolation: ${message}`);
}

/** Markdown files under `dir`, as paths relative to it ("sub/name.md"), recursively. Bounded (depth,
 * count); reaching a bound is logged and the files found so far are used. */
function personalMarkdown(dir: string, depth = 0, prefix = "", out: string[] = []): string[] {
  if (depth > PERSONAL_SCAN_DEPTH) { scanWarn(`${dir}:depth`, `${dir} is nested deeper than ${PERSONAL_SCAN_DEPTH} folders; deeper files are not switched off`); return out; }
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { return out; }
  for (const name of names) {
    if (out.length >= PERSONAL_SCAN_FILES) { scanWarn(`${dir}:count`, `more than ${PERSONAL_SCAN_FILES} files under ${dir}; the rest are not switched off`); return out; }
    const path = join(dir, name);
    let stats: ReturnType<typeof statSync>;
    try { stats = statSync(path); } catch { continue; }
    if (stats.isDirectory()) personalMarkdown(path, depth + 1, `${prefix}${name}/`, out);
    else if (stats.isFile() && name.toLowerCase().endsWith(".md")) out.push(`${prefix}${name}`);
  }
  return out;
}

/** A Markdown file's front-matter `name`, read with a YAML parser as the CLI reads it (comments,
 * quoting, escapes and block scalars included). Undefined when the file has no front matter, no
 * string name, or front matter past FRONT_MATTER_BYTES or that does not parse (logged). */
export function declaredName(path: string): string | undefined {
  let head: string;
  try {
    const fd = openSync(path, "r");
    try {
      const buffer = Buffer.alloc(FRONT_MATTER_BYTES + 8);
      head = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString("utf8");
    } finally { closeSync(fd); }
  } catch { noteFrontMatterFallback("unreadable"); return undefined; }
  head = head.replace(/^\uFEFF/, "");
  if (!/^---[ \t]*\r?\n/.test(head)) { noteFrontMatterFallback("no-front-matter"); return undefined; }
  const close = /\r?\n---[ \t]*(?:\r?\n|$)/.exec(head.slice(3));
  if (!close) {
    if (head.length > FRONT_MATTER_BYTES) scanWarn(`${path}:front-matter`, `${path}: front matter longer than ${FRONT_MATTER_BYTES} bytes; switched off by file name only`, "info");
    noteFrontMatterFallback(head.length > FRONT_MATTER_BYTES ? "too-large" : "parse-error");
    return undefined;
  }
  try {
    const doc = parseYamlDocument(head.slice(3, 3 + close.index));
    if (doc.errors.length) throw doc.errors[0];
    const data: unknown = doc.toJS({ maxAliasCount: 50 });
    const name = data && typeof data === "object" ? (data as { name?: unknown }).name : undefined;
    if (typeof name === "string" && name.trim()) return name.trim();
    noteFrontMatterFallback("missing-name");
    return undefined;
  } catch {
    noteFrontMatterFallback("parse-error");
    scanWarn(`${path}:front-matter`, `${path}: front matter does not parse; switched off by file name only`, "info");
    return undefined;
  }
}

/** A name that fits `Agent(<name>)` without changing the rule: no parentheses, line breaks or
 * control characters. */
const ruleSafe = (name: string): boolean => !/[()\u0000-\u001f\u007f]/.test(name);

/** A folder under `<config dir>/skills/` that holds `.claude-plugin/plugin.json` is auto-loaded by
 * the CLI as the plugin `<manifest name>@skills-dir`, with no enabledPlugins entry (rig, 2.1.280
 * and 2.1.295: the id uses the manifest's `name`, not the folder's). Returns that name (the folder
 * name when the manifest names none), or null when the folder is not a plugin. */
function skillsDirPluginName(folder: string, folderName: string): string | null {
  let raw: string;
  try { raw = readFileSync(join(folder, ".claude-plugin", "plugin.json"), "utf8"); } catch { return null; }
  try {
    const name = (registerBusyloopPayloadSite("read", JSON.parse(raw)) as { name?: unknown } | null)?.name;
    return typeof name === "string" && name.trim() ? name.trim() : folderName;
  } catch { return folderName; }
}

/** Folder names of the owner's account-synced skills (claude.ai skills the CLI keeps under
 * `<config dir>/skills/synced`), at any depth up to the scan bound: a folder holding a SKILL.md is
 * a skill, the CLI's own bookkeeping folders (`.trash`, `.staging`, `.bucket-*`) are not. Each is
 * returned with its declared name too. */
function syncedSkillNames(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 3) return;
    let names: string[] = [];
    try { names = readdirSync(dir); } catch { return; }
    for (const name of names) {
      if (name.startsWith(".")) continue;
      if (out.length >= PERSONAL_SCAN_FILES) { scanWarn(`${root}:count`, `more than ${PERSONAL_SCAN_FILES} synced skills under ${root}; the rest are not switched off`); return; }
      const path = join(dir, name);
      try { if (!statSync(path).isDirectory()) continue; } catch { continue; }
      const skill = join(path, "SKILL.md");
      let isSkill = false;
      try { isSkill = statSync(skill).isFile(); } catch { /* a container folder */ }
      if (isSkill) {
        out.push(name);
        const declared = declaredName(skill);
        if (declared) out.push(declared);
      } else walk(path, depth + 1);
    }
  };
  walk(root, 0);
  return out;
}

/** The flag-settings overlay that keeps the owner's personal Claude Code setup out of every CLI
 * Murage spawns, while the CLI loads its default setting sources (user, project, local) exactly as
 * the owner's own Claude Code does. Login, apiKeyHelper and its env, gateways, provider model
 * mappings and project-over-user precedence are therefore the CLI's own, and nothing secret is
 * copied anywhere: the overlay carries only switches.
 *
 * - `disableAllHooks` (hooks and statusLine);
 * - every plugin id named in a personal or local settings file mapped to `false` (read at spawn
 *   time, so the process-reuse key changes when the owner's plugins do);
 * - `env.CLAUDE_CODE_PLUGIN_DIRS = ""`: plugins loaded from that variable need no settings entry,
 *   so it is also removed from the inherited environment (claudeEnvironment) and this empty
 *   value outranks one set in a settings file's `env`;
 * - `enabledPlugins["<name>@skills-dir"] = false` for each personal skill folder that is a plugin
 *   (`<config dir>/skills/<folder>/.claude-plugin/plugin.json`): the CLI auto-loads it with no
 *   enabledPlugins entry, so its skills and agents would otherwise reach the request;
 * - `claudeMdExcludes` for the personal `CLAUDE.md` and `rules/`;
 * - `outputStyle: "default"`, so a personal output style never rewrites the main prompt;
 * - `agent: ""`, so a personal main-thread agent (`"agent": "x"` in the owner's settings) is not
 *   selected: the bot runs the CLI's default main agent (rig, 2.1.281 and 2.1.295: the agent's
 *   prompt is in the request without the key and absent with it);
 * - `skillOverrides` turning "off" each personal skill (`<config dir>/skills/<name>`, by folder
 *   and declared name), each account-synced skill (`<config dir>/skills/synced/**`, by the name
 *   the CLI gives it, `anthropic-skills:<name>`) and each personal command
 *   (`<config dir>/commands/**.md`, named as the CLI names it: `sub/name.md` is `sub:name`);
 * - `permissions.deny` with `Agent(<name>)` for each personal subagent (`<config dir>/agents/**.md`,
 *   by the `name` its YAML front matter declares, or its file name when it declares none): the
 *   agent's description leaves the prompt and a call to it is refused by the CLI.
 *
 * Accepted limits (MurageMain, 2026-10-10; the threat is the owner's own setup reaching the owner's
 * own bots, a behaviour problem, so a partial list never refuses the turn):
 * - Project-scope plugins (enabled in the workspace's own committed `.claude/settings.json`) are
 *   the bot workspace's own and stay on; only personal and local enablement is switched off.
 * - skillOverrides works by name, so a workspace skill or command with the same name as a personal
 *   one is switched off too. A rare collision, accepted over leaking the personal one.
 * - A personal agent file named like a built-in agent (CLAUDE_BUILT_IN_AGENTS) is not denied, so
 *   the built-in stays usable; its description can still reach the prompt (rig: present with and
 *   without the overlay).
 * - Synced skills that arrive in the middle of a session are not in that session's overlay; the
 *   next spawn lists them. Murage never writes the owner's settings and never sets
 *   syncClaudeAiSkills (setting it false moves the owner's synced skills to trash).
 * - Folders past the scan bounds, and front matter that does not parse, are logged and the files
 *   found so far are used.
 * - Managed settings outrank flag settings by design: an organisation's policy (managed plugins,
 *   managed hooks, managed-mcp.json) wins over this overlay. Murage does not fight the policy; a
 *   conflict it can see (managed-mcp.json refusing --strict-mcp-config) is reported to the owner
 *   as CLAUDE_MANAGED_MCP_CONFLICT (claudeLaunchRefusal).
 *
 * Rig evidence (Hetzner stub API, CLI 2.1.280, 2.1.281 and 2.1.295, each case with and without the flags so
 * the baseline proves the marker loads; logs in /root/mb-0161-hz/m102-rig4/logs, rig6 and rig7):
 * user plugin with hooks and a skill, plugins enabled only in personal or project-local
 * settings.local.json, a user hook, a user MCP server, `~/.claude/CLAUDE.md` and `rules/*.md`, a
 * personal skill, a top-level and a nested personal command, a personal output style, a personal
 * agent (description absent and its invocation answered "denied by permission rule
 * 'Agent(uagent)' from flagSettings"), an agent whose YAML name carries a comment, a personal main
 * agent selected by `agent`, and CLAUDE_CODE_PLUGIN_DIRS inherited or set in user settings env: all
 * present in the baseline and absent with the flags, the overlay passed inline or as a file.
 * Unchanged by the flags: apiKeyHelper reading a settings-only env var, ANTHROPIC_DEFAULT_SONNET_MODEL,
 * custom headers, a project gateway winning over the user's, a stored claude.ai OAuth login, and
 * `auth status` with these flags. */
export function claudeIsolationSettings(env: NodeJS.ProcessEnv, cwd: string, platform: NodeJS.Platform = process.platform, overlayEnv: Readonly<Record<string, string>> = {}): Record<string, unknown> {
  const personal = [...new Set([env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), join(homedir(), ".claude")])];
  const files = [
    ...personal.flatMap((dir) => [join(dir, "settings.json"), join(dir, "settings.local.json")]),
    ...[...new Set([cwd, ...claudeGitRoots(cwd)])].map((root) => join(root, ".claude", "settings.local.json")),
  ];
  const plugins = new Set<string>();
  for (const file of files) {
    try {
      const enabled = (parseClaudeSettingsText(readFileSync(file, "utf8")) as { enabledPlugins?: unknown } | null)?.enabledPlugins;
      if (enabled && typeof enabled === "object" && !Array.isArray(enabled)) for (const id of Object.keys(enabled)) plugins.add(id);
    } catch { /* absent or unreadable: nothing of the owner's to switch off */ }
  }
  const skills = new Set<string>();
  const agents = new Set<string>();
  for (const dir of personal) {
    let names: string[] = [];
    try { names = readdirSync(join(dir, "skills")); } catch { names = []; }
    for (const name of names) {
      if (name === "synced" || name.startsWith(".")) continue;
      skills.add(name);
      const skillsDirPlugin = skillsDirPluginName(join(dir, "skills", name), name);
      if (skillsDirPlugin) plugins.add(`${skillsDirPlugin}@skills-dir`);
      const declared = declaredName(join(dir, "skills", name, "SKILL.md"));
      if (declared) skills.add(declared);
    }
    for (const name of syncedSkillNames(join(dir, "skills", "synced"))) skills.add(`anthropic-skills:${name}`);
    for (const file of personalMarkdown(join(dir, "commands"))) skills.add(file.slice(0, -3).split("/").join(":"));
    for (const file of personalMarkdown(join(dir, "agents"))) {
      const name = declaredName(join(dir, "agents", file)) ?? file.slice(0, -3).split("/").pop()!;
      if (CLAUDE_BUILT_IN_AGENTS.has(name)) { scanWarn(`${dir}/agents/${file}:builtin`, `${join(dir, "agents", file)} is named like the built-in agent '${name}'; not denied, so the built-in stays available`); continue; }
      if (!ruleSafe(name)) { scanWarn(`${dir}/agents/${file}:rule`, `${join(dir, "agents", file)}: agent name cannot be written as a permission rule; not denied`); continue; }
      agents.add(name);
    }
  }
  const excludes = personal.flatMap((dir) => [join(dir, "CLAUDE.md"), join(dir, "rules", "**")]);
  // The set-up check runs in a folder outside home (ENGINE-CHECK-FOLDER-1018). Belt and braces: Claude Code reads CLAUDE.md,
  // CLAUDE.local.md, AGENTS.md and .claude/AGENTS.md from the folder and every ancestor, so nothing above it may reach the check.
  if (isEngineCheckFolder(cwd, { platform })) excludes.push(...ENGINE_CHECK_CLAUDE_MD_EXCLUDES);
  // the CLI matches these as globs; on Windows give the forward-slash spelling too
  const claudeMdExcludes = [...new Set(platform === "win32" ? excludes.flatMap((p) => [p, p.replace(/\\/g, "/"), p.replace(/\//g, "\\")]) : excludes)];
  return {
    disableAllHooks: true,
    enabledPlugins: Object.fromEntries([...plugins].sort().map((id) => [id, false])),
    // WIN-NOBASH-DESIGN-r2 3.4 / D1: the hand restated over every settings `env` (claudeOverlayEnv)
    env: { ...overlayEnv, CLAUDE_CODE_PLUGIN_DIRS: "" },
    claudeMdExcludes,
    outputStyle: "default",
    agent: "",
    ...(skills.size ? { skillOverrides: Object.fromEntries([...skills].sort().map((name) => [name, "off"])) } : {}),
    // Rule 69a/c: the BARE ask rules put every file and command call in front of
    // Murage's broker before any allowance, and the sensitive projection stays
    // behind them as the second line. No `hooks` key is written (disableAllHooks).
    permissions: {
      ask: [...CLAUDE_BARE_ASK_TOOLS, ...(platform === "win32" ? ["PowerShell"] : []), ...claudeSensitiveAskRules()],
      ...(agents.size ? { deny: [...agents].sort().map((name) => `Agent(${name})`) } : {}),
    },
  };
}

/** Rule 74b: the shell the wrapper runs and CLAUDE_CODE_SHELL names (a bash or zsh that exists), from the HANDED environment.
 * On Windows it is Git Bash, the bash.exe Claude Code itself would run its Bash tool through (server/tool-discovery.ts).
 * Murage's wrapper needs Git Bash; without it Claude runs on its PowerShell tool (powershell-inherit, claudeShellMode). */
export async function claudeShellDiscovery(
  platform: NodeJS.Platform,
  handed: Readonly<Record<string, string>>,
  generation: number,
  deps: { exists?: (path: string) => boolean; gitBash?: (handed: Readonly<Record<string, string>>, generation: number) => Promise<string | null | GitBashFound>; launchCheck?: (shell: string) => Promise<ClaudeExecLaunchResult> } = {},
): Promise<GitBashFound> {
  if (platform === "win32") {
    const raw = await (deps.gitBash ?? gitBashDiscovery)(handed, generation);
    const found: GitBashFound = raw === null || typeof raw === "string" ? (raw ? { bash: raw } : { bash: null, reason: "no-git-bash" }) : raw.bash ? { bash: raw.bash } : { bash: null, reason: raw.reason ?? "no-git-bash" };
    // 1.0.5: a found Git Bash is used only when the wrapper actually starts a server on this machine. Every built-in MCP
    // server is started through it, so a wrapper that cannot run (no cygpath, a WSL bash override, a blocked script, an
    // unreadable environment file) left every built-in "Connection closed" with no reason shown. The turn then runs on
    // the CLI's PowerShell tool (powershell-inherit), the mode a Windows machine with no Git Bash already uses.
    if (found.bash && deps.launchCheck) {
      // r2: a thrown error's message is never logged (it can carry handed text); the line names a fixed reason only
      const check = await deps.launchCheck(found.bash).catch((): ClaudeExecLaunchResult => ({ ok: false, detail: "reason=check-error" }));
      if (!check.ok) return { bash: null, reason: "wrapper-failed", detail: check.detail };
    }
    return found;
  }
  const exists = deps.exists ?? existsSync;
  for (const path of ["/bin/bash", "/usr/bin/bash", "/bin/zsh"]) if (exists(path)) return { bash: path };
  return { bash: null };
}

export type ClaudeExecLaunchResult = { ok: true } | { ok: false; detail: string };

const EXEC_LAUNCH_MARKER = "murage-exec-launch-ok";
const EXEC_LAUNCH_TIMEOUT_MS = 20_000;
const EXEC_LAUNCH_CACHE_MAX = 16;
const execLaunchPassed = new Map<string, number>();
/** r2 (Astra): a file's identity for the pass cache (size, mtime, inode), so a shell, wrapper or cygpath replaced at the same
 * path is checked again; a file that cannot be read counts as its own identity ("-"). */
const fileIdentity = (path: string): string => { try { const st = statSync(path); return `${st.size}:${st.mtimeMs}:${st.ino}`; } catch { return "-"; } };
/** r2 (Grok High): the exit status as a fixed token; anything else from the child is never logged. */
const exitToken = (code: number | string | null): string => (code === null ? "null" : /^[A-Za-z0-9_-]{1,40}$/.test(String(code)) ? String(code) : "other");
/** POSIX single-quoting, as Claude Code quotes a stdio server's command line for the shell prefix. */
const posixQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

/** X3 r4.5 B5: a MURAGE_EXEC_* name (any case: Windows names ignore it). */
export const isExecName = (name: string): boolean => name.toUpperCase().startsWith("MURAGE_EXEC_");

/** X3 r2 section 2: threads whose wrapper wrote a flag (on the floor from then on), and the refusal memory keyed (CLI
 * version, shell) -> shape hashes. A spawn whose (version, shell) has a remembered refusal starts PROVEN=0. */
const execFloored = new Set<string>();
const execRefusalMemory = new Map<string, Set<string>>();
const execFlagWatches = new Map<string, () => void>();
const execMemoryKey = (cli: string | null, shell: string): string => `${cli ?? "unknown"}\u0000${shell}`;
/** C2 widened: a map holding one of these puts the thread on the floor (bash imports BASH_FUNC_*; SHELLOPTS, BASHOPTS). */
const execFloorName = (name: string): boolean => /^BASH_FUNC_/.test(name) || name === "SHELLOPTS" || name === "BASHOPTS";

// An unreviewed builder starts on the same conservative path as a previously refused one.
const checkedBuilders = new Set((/^# Checked 2\.1 patches: ([0-9 ]+)$/m.exec(SHAPES_SOURCE)?.[1] ?? "").split(" ").map(patch => "2.1." + patch));
/** X3: PROVEN at a murage-exec spawn. 1 only when the thread has no flag, (CLI version, shell) has no remembered refusal,
 * no managed settings file declares hooks (r4.5 B6: read at EVERY spawn; with managed hooks the thread starts on the
 * floor), the shell is bash, and the map holds no C2 name. */
export function claudeExecSpawnProven(input: { threadId: string; cli: string | null; shell: string; map: Readonly<Record<string, string>>; cwd: string; envs: readonly NodeJS.ProcessEnv[]; managedPaths?: readonly string[]; noLimits?: boolean }): { proven: boolean; reason: string | null } {
  if (input.noLimits) return { proven: false, reason: "no-limits" };
  if (execFloored.has(input.threadId) || readExecFlag(execEnvFilePath(input.threadId))) { execFloored.add(input.threadId); return { proven: false, reason: "thread-flag" }; }
  if ((execRefusalMemory.get(execMemoryKey(input.cli, input.shell))?.size ?? 0) > 0) return { proven: false, reason: "memory" };
  if (claudeDraftOnlyFacts(input.envs, input.cwd, input.managedPaths).managedHooks) return { proven: false, reason: "managed-hooks" };
  if (!/^bash(\.exe)?$/i.test(win32.basename(input.shell))) return { proven: false, reason: "shell" };
  if (Object.keys(input.map).some(execFloorName)) return { proven: false, reason: "map" };
  if (!input.cli || !checkedBuilders.has(input.cli)) return { proven: false, reason: "builder" };
  return { proven: true, reason: null };
}

/** X3 r2 section 2: on the thread's FIRST flag, at once (not at turn end): the thread goes on the floor, the refusal is
 * remembered for (CLI version, shell), and `rewrite` writes the env file again with PROVEN=0. */
export function armClaudeExecFlag(threadId: string, envFile: string, cli: string | null, shell: string, rewrite: () => void): void {
  execFlagWatches.get(threadId)?.();
  const stop = watchExecFlag(envFile, (flag: ExecFlag) => {
    const first = !execFloored.has(threadId);
    execFloored.add(threadId);
    const key = execMemoryKey(cli, shell);
    const hashes = execRefusalMemory.get(key) ?? new Set<string>();
    hashes.add(flag.shape);
    execRefusalMemory.set(key, hashes);
    if (!first) return;
    try { rewrite(); } catch { /* the next spawn starts PROVEN=0 from the flag */ }
    console.info(`claude exec floor thread=${threadId} reason=${flag.reason} shape=${flag.shape}`);
  });
  execFlagWatches.set(threadId, stop);
}

/** Test seam: forget every X3 floor, memory entry and flag watch. */
export function resetClaudeExecStateForTests(): void {
  for (const stop of execFlagWatches.values()) stop();
  execFlagWatches.clear();
  execFloored.clear();
  execRefusalMemory.clear();
}

/** The pre-flight for a found shell (1.0.5): starts `node -e <print a marker>` (Murage's own runtime, as every built-in MCP
 * server is started) through the installed murage-exec wrapper exactly as Claude Code starts a stdio server: `<shell>
 * <wrapper> '<command line>'` with an MCP stanza's env (the turn's environment file, ELECTRON_RUN_AS_NODE kept by
 * MURAGE_EXEC_KEEP, and on Windows the shell's own folder first on PATH, claudeShellServers). It passes only when the marker
 * comes back on stdout with exit 0; otherwise `detail` carries the exit status and a fixed reason only (r2: never the child's
 * stderr). r2 (Grok High): the pre-flight runs with the pinned environment the engine run gets: NODE_OPTIONS stripped to the hide preload on Windows in every
 * spelling (claude.ts writes "" into the hand before the turn's environment file) and every absence pin (ABSENT_PINS: BASH_ENV,
 * ENV, ...) removed in every spelling, so a handed loader value runs nothing inside the pre-flight. A pass is kept per
 * generation, shell, cwd, PATH and the identity of the shell, the wrapper and (Windows) cygpath; a failure is checked again on
 * the next turn. The wrapper itself changes to `cwd` (as for every server), so a
 * directory it cannot enter fails here with the wrapper's own status. */
export async function claudeExecLaunchCheck(
  shell: string,
  handed: Readonly<Record<string, string>>,
  cwd: string,
  generation: number,
  opts: { platform?: NodeJS.Platform; runtime?: string; timeoutMs?: number } = {},
): Promise<ClaudeExecLaunchResult> {
  const platform = opts.platform ?? process.platform;
  const pathName = Object.keys(handed).find((name) => (platform === "win32" ? name.toUpperCase() === "PATH" : name === "PATH"));
  const handPath = pathName !== undefined ? handed[pathName]! : "";
  const wrapper = murageExecPrefix(platform);
  const identity = [fileIdentity(shell), fileIdentity(wrapper), platform === "win32" ? fileIdentity(win32.join(win32.dirname(shell), "cygpath.exe")) : ""];
  const key = [generation, shell, cwd, handPath, ...identity].join("\u0000");
  if (execLaunchPassed.get(key) === generation) return { ok: true };
  const turnEnv: Record<string, string> = {};
  for (const [name, value] of Object.entries(handed)) {
    // r4.5 B5 (Grok r4 Low 8): no MURAGE_EXEC_* name of the hand is copied (KEEP, NONCE, PROVEN, CWD, SHELL, any other)
    if (typeof value !== "string" || name === "CLAUDE_CODE_SHELL_PREFIX" || name === "CLAUDE_CODE_SHELL" || isExecName(name)) continue;
    turnEnv[name] = value;
  }
  // r2 (Grok High): the same pins as the engine run, before anything is written or started
  for (const name of ABSENT_PINS) deleteEnvName(turnEnv, name, platform);
  const hideOptions = stripNodeOptionsExceptHide(withHideInherit({ env: turnEnv }).env.NODE_OPTIONS, platform);
  for (const name of Object.keys(turnEnv)) if (name.toUpperCase() === "NODE_OPTIONS") delete turnEnv[name];
  turnEnv.NODE_OPTIONS = hideOptions;
  const envFile = writeExecEnvFile(`launch-check\u0000${key}`, turnEnv, cwd, shell);
  // r4.5 B1/B2: the pre-flight is an MCP-class call of its own: its own nonce in the env, its own marker on KEEP
  const launchNonce = newExecNonce();
  const env: Record<string, string> = { ...turnEnv, [EXEC_ENV_FILE]: envFile, ELECTRON_RUN_AS_NODE: "1", [EXEC_NONCE]: launchNonce, [EXEC_KEEP]: `${execKeepHead(launchNonce)}ELECTRON_RUN_AS_NODE` };
  if (platform === "win32") {
    const bashDir = win32.dirname(shell);
    for (const name of Object.keys(env)) if (name.toUpperCase() === "PATH") delete env[name];
    env.PATH = [bashDir, ...handPath.split(";").filter((entry) => entry && entry.toLowerCase() !== bashDir.toLowerCase())].join(";");
  }
  const command = `${posixQuote(opts.runtime ?? process.execPath)} -e ${posixQuote(`process.stdout.write(${JSON.stringify(EXEC_LAUNCH_MARKER)})`)}`;
  try {
    const result = await new Promise<{ code: number | string | null; stdout: string; stderr: string }>((resolve) => {
      execFile(shell, [wrapper, command], withHideInherit({ env, timeout: opts.timeoutMs ?? EXEC_LAUNCH_TIMEOUT_MS, windowsHide: true, maxBuffer: 64 * 1024 }), (error, stdout, stderr) => {
        const code = error ? ((error as NodeJS.ErrnoException & { code?: number | string }).code ?? (error.killed ? "timeout" : 1)) : 0;
        resolve({ code: code ?? null, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
      });
    });
    if (result.code === 0 && result.stdout.includes(EXEC_LAUNCH_MARKER)) {
      if (execLaunchPassed.size >= EXEC_LAUNCH_CACHE_MAX) execLaunchPassed.clear();
      execLaunchPassed.set(key, generation);
      return { ok: true };
    }
    return { ok: false, detail: `exit=${exitToken(result.code)} reason=${result.code === 0 ? "no-marker" : "wrapper-exit"}` };
  } finally {
    try { rmSync(envFile, { force: true }); } catch { /* best effort */ }
  }
}

/** Test seam: forget every passed pre-flight. */
export function resetClaudeExecLaunchCheckForTests(): void { execLaunchPassed.clear(); }

/** claudeShellDiscovery's shell alone. */
export async function claudeExecShell(
  platform: NodeJS.Platform,
  handed: Readonly<Record<string, string>>,
  generation: number,
  deps: Parameters<typeof claudeShellDiscovery>[3] = {},
): Promise<string | null> {
  return (await claudeShellDiscovery(platform, handed, generation, deps)).bash;
}

/** WIN-NOBASH-DESIGN-r2 section 1: the one shell a Claude turn's commands run on, each mode enforcing its tools.
 * - `murage-exec`: bash found (POSIX, and Windows with Git Bash): every Bash command through the wrapper; on Windows the
 *   PowerShell tool is switched off and denied, so no unwrapped shell sits beside the wrapped one.
 * - `powershell-inherit`: Windows with no Git Bash (or an override the wrapper cannot run): the CLI's own PowerShell tool with
 *   the curated hand as its environment, the Bash tool denied. */
export type ClaudeShellMode =
  | { kind: "murage-exec"; shell: string }
  | { kind: "powershell-inherit"; reason: GitBashMiss };

/** The mode for a discovery; null where the turn is refused (POSIX with no bash or zsh, claudeShellRefusal). */
export function claudeShellMode(platform: NodeJS.Platform, found: GitBashFound | string | null): ClaudeShellMode | null {
  const shell = typeof found === "string" ? found : found?.bash ?? null;
  if (shell) return { kind: "murage-exec", shell };
  if (platform !== "win32") return null;
  return { kind: "powershell-inherit", reason: (typeof found === "object" && found?.reason) || "no-git-bash" };
}

/** The line a Claude turn on macOS or Linux is refused with when none of /bin/bash, /usr/bin/bash or /bin/zsh exists (Q6). */
export const CLAUDE_POSIX_SHELL_MISSING = "Claude's turn was not started: Murage's command wrapper needs bash or zsh, and none of /bin/bash, /usr/bin/bash or /bin/zsh was found. Install bash (for example `sudo apt install bash`) and send the message again.";

/** The one refusal state for a Claude turn whose shell cannot be set up: POSIX with no bash or zsh. Windows never refuses
 * here: with no Git Bash the turn runs on the CLI's PowerShell tool (powershell-inherit). */
export function claudeShellRefusal(platform: NodeJS.Platform, shell: string | null): TurnRefusal | null {
  if (platform === "win32" || shell !== null) return null;
  return refusalOf(CLAUDE_POSIX_SHELL_MISSING);
}

function refusalOf(cause: string): TurnRefusal {
  const refusal = new TurnRefusal();
  refusal.refuse(cause);
  return refusal;
}

/** The F12 shell form of a PowerShell tool command (the CLI's own `-NoProfile`; no Murage PowerShell is spawned for it). */
export const CLAUDE_POWERSHELL_FORM: readonly string[] = ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command"];

/** The version-keyed tables below are read ONLY through claudeTableFor. Claude Code updates itself daily, so a version no table
 * names (2.1.308, or one never probed) must use the newest version a table does name, never an empty or missing one. Versions
 * compare as numbers (2.1.1000 is newer than 2.1.305). */
function claudeVersionParts(version: string): number[] {
  return version.split(".").map((part) => Number.parseInt(part, 10) || 0);
}
export function claudeNewestKey(table: Readonly<Record<string, unknown>>): string {
  const keys = Object.keys(table);
  if (!keys.length) throw new Error("a version-keyed Claude table has no entries");
  return keys.reduce((best, key) => {
    const a = claudeVersionParts(key), b = claudeVersionParts(best);
    for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0) ? key : best;
    return best;
  });
}
export function claudeTableFor<T>(table: Readonly<Record<string, T>>, cli?: string | null): T {
  return (cli != null && Object.prototype.hasOwnProperty.call(table, cli) ? table[cli] : table[claudeNewestKey(table)]) as T;
}

/** What the CLI and its PowerShell children add to the hand on the inherit path, per CLI version (WIN-NOBASH-DESIGN-r2 3.2 (a)
 * and (b)). 2.1.305: measured live on the Vultr "Windows, no Git" box (real-engine-gate evidence 20261021-135620-win-nogit),
 * plus CLAUDE_EFFORT, which that run did not pass an effort to: the bundle's child-environment builder (`P8e`, beside CLAUDE_PID)
 * adds it whenever the turn has an effort level, and Murage passes `--effort` when the turn names one. CLAUDE_CODE_SSE_PORT is
 * only read by 2.1.305 (IDE auto-connect, terminal detection), never added. A new name this does not list fails that gate. */
const CLAUDE_INHERIT_ADDS_2_1_305: readonly string[] = ["AI_AGENT", "CLAUDECODE", "CLAUDE_CODE_CHILD_SESSION", "CLAUDE_CODE_ENTRYPOINT", "CLAUDE_CODE_MESSAGING_SOCKET", "CLAUDE_CODE_MESSAGING_TOKEN", "CLAUDE_CODE_SESSION_ATTENDED", "CLAUDE_CODE_SESSION_ID", "CLAUDE_EFFORT", "CLAUDE_PID", "COREPACK_ENABLE_AUTO_PIN", "NO_COLOR", "NoDefaultCurrentDirectoryInExePath", "PSExecutionPolicyPreference", "PYTHONIOENCODING"];
/** 2.1.307: the child-environment builder (P8e/iXe), the start-up env settings and the PowerShell defaults are the same as 2.1.305. */
export const CLAUDE_INHERIT_ADDS: Readonly<Record<string, readonly string[]>> = {
  "2.1.305": CLAUDE_INHERIT_ADDS_2_1_305,
  "2.1.307": CLAUDE_INHERIT_ADDS_2_1_305,
};
/** The absence pins an empty settings value cannot clear (GNU getopt and git count an empty value as set). */
export const CLAUDE_UNENFORCEABLE_ABSENT: readonly string[] = ["POSIXLY_CORRECT", "GIT_SSH"];

/** The tool each mode runs commands on. */
const modeTool = (mode: ClaudeShellMode): "Bash" | "PowerShell" => (mode.kind === "murage-exec" ? CLAUDE_NATIVE_SHELL_TOOLS.bash : CLAUDE_NATIVE_SHELL_TOOLS.powershell);

export interface ClaudeShellSetup {
  /** The hand with the mode's names written (and the other mode's removed). */
  env: Record<string, string>;
  /** argv with the mode's tool appended to `--disallowedTools` (the owner's entries kept, `--tools` untouched). */
  args: string[];
  /** The fields the dispatch line carries. */
  dispatch: string;
  /** Lines for the app log. */
  logs: string[];
}

/** Writes one name, on Windows removing every other spelling of it first (names there ignore case). */
function setEnvName(env: Record<string, string>, name: string, value: string, platform: NodeJS.Platform): void {
  if (platform === "win32") for (const key of Object.keys(env)) if (key !== name && key.toUpperCase() === name) delete env[key];
  env[name] = value;
}
function deleteEnvName(env: Record<string, string>, name: string, platform: NodeJS.Platform): void {
  for (const key of Object.keys(env)) if (key === name || (platform === "win32" && key.toUpperCase() === name)) delete env[key];
}

/** Section 1, pure: the hand, argv and dispatch fields of a mode. `prefix` is the wrapper's path (murageExecPrefix()). */
export function claudeShellSetup(platform: NodeJS.Platform, mode: ClaudeShellMode, handed: Readonly<Record<string, string>>, args: readonly string[], prefix: string, owner: { tools?: readonly string[]; disallowedTools?: readonly string[] } = {}): ClaudeShellSetup {
  const env: Record<string, string> = { ...handed };
  const logs: string[] = [];
  const deny: string[] = [];
  const fields: string[] = [];
  if (mode.kind === "murage-exec") {
    setEnvName(env, "CLAUDE_CODE_SHELL_PREFIX", prefix, platform);
    setEnvName(env, "CLAUDE_CODE_SHELL", mode.shell, platform);
    setEnvName(env, EXEC_ENV_FILE, "", platform);
    fields.push(`shell=murage-exec:${mode.shell}`);
    if (platform === "win32") {
      setEnvName(env, "CLAUDE_CODE_GIT_BASH_PATH", mode.shell, platform);
      // the 1.0.3 pin is not bypassable by an owner CLAUDE_CODE_USE_POWERSHELL_TOOL=1 (stripClaudeSessionEnv keeps it)
      const owned = Object.entries(handed).find(([name]) => name.toUpperCase() === "CLAUDE_CODE_USE_POWERSHELL_TOOL")?.[1];
      // Astra #7: the line names the override, never the owner's value
      if (owned !== undefined && owned !== "0") logs.push("claude powershell-tool=off reason=bash-wrapped");
      setEnvName(env, "CLAUDE_CODE_USE_POWERSHELL_TOOL", "0", platform);
      deny.push("PowerShell");
      fields.push("powershell-tool=off");
    }
  } else {
    for (const name of ["CLAUDE_CODE_SHELL_PREFIX", "CLAUDE_CODE_SHELL", EXEC_ENV_FILE, "CLAUDE_CODE_GIT_BASH_PATH"]) deleteEnvName(env, name, platform);
    setEnvName(env, "CLAUDE_CODE_USE_POWERSHELL_TOOL", "1", platform);
    setEnvName(env, "CLAUDE_CODE_DISABLE_WINDOWS_SHELL_LAUNCHER", "1", platform);
    deny.push("Bash");
    fields.push(`shell=powershell-inherit reason=${mode.reason}`);
  }
  const out = [...args];
  if (deny.length) {
    const at = out.indexOf("--disallowedTools");
    if (at >= 0 && at + 1 < out.length) out[at + 1] = [...new Set([...out[at + 1]!.split(",").filter(Boolean), ...deny])].join(",");
    else out.push("--disallowedTools", deny.join(","));
  }
  // the owner's lists are respected, never rewritten: a list that leaves the mode's tool off runs with no command tool
  const tool = modeTool(mode);
  if ((owner.tools !== undefined && !owner.tools.includes(tool)) || owner.disallowedTools?.includes(tool)) fields.push("command-tool=none reason=owner-tools");
  return { env, args: out, dispatch: fields.join(" "), logs };
}

/** The stdio server stanzas a mode writes: the wrapper keeps their env by MURAGE_EXEC_KEEP; on the inherit path the CLI spawns
 * them itself, with no keep list.
 *
 * Windows (1.0.3.1): the CLI starts each stdio server as `<prefix> "<command>"` through cross-spawn, which reads the
 * wrapper's `#!/bin/bash` line and looks `bash` up on the PATH of that server's environment. A stock Git for Windows
 * install puts only `Git\cmd` on PATH, so the lookup failed ("'bash' is not recognized"), every stdio server failed,
 * and the first approval ended the CLI with "mcp__muragebox__approve ... not found". So each stdio stanza gets a PATH
 * with the found bash's own folder first (that exact bash, never another one such as WSL's System32\bash.exe). The
 * CLI reads the upper-case name. It is added after the keep list is made, so the wrapper does not carry it: the server
 * still runs on the turn's own PATH. A stanza that brings its own PATH keeps it, with the folder in front. */
export function claudeShellServers(mode: ClaudeShellMode | null, servers: Record<string, unknown>, platform: NodeJS.Platform = process.platform, handed: Readonly<Record<string, string>> = {}, nonce: string = ""): Record<string, unknown> {
  if (mode?.kind !== "murage-exec") return servers;
  // r4.5 B2: every stdio stanza carries mcp:<the spawn's nonce>:<names>
  const kept = withExecKeep(servers, nonce);
  if (platform !== "win32") return kept;
  const bashDir = win32.dirname(mode.shell);
  const handPath = Object.entries(handed).find(([name]) => name.toUpperCase() === "PATH")?.[1] ?? "";
  const front = (rest: string) => [bashDir, ...rest.split(";").filter((entry) => entry && entry.toLowerCase() !== bashDir.toLowerCase())].join(";");
  const out: Record<string, unknown> = {};
  for (const [name, server] of Object.entries(kept)) {
    const stanza = server as { command?: unknown; env?: unknown } | null;
    if (!stanza || typeof stanza !== "object" || typeof stanza.command !== "string") {
      out[name] = server;
      continue;
    }
    const env: Record<string, string> = { ...((stanza.env && typeof stanza.env === "object" ? stanza.env : {}) as Record<string, string>) };
    const own = Object.keys(env).find((key) => key.toUpperCase() === "PATH");
    const ownValue = own !== undefined ? env[own]! : undefined;
    if (own !== undefined) delete env[own];
    env.PATH = front(ownValue ?? handPath);
    // an own PATH stays in the keep list, under the name the wrapper now sees
    // r4.5 B2 (Grok r4 Low 10): only the names part is renamed; the `mcp:<nonce>:` head stays whole
    const head = execKeepHead(nonce);
    const keep = env[EXEC_KEEP];
    if (own !== undefined && own !== "PATH" && typeof keep === "string" && keep.startsWith(head)) env[EXEC_KEEP] = head + keep.slice(head.length).split(",").map((key) => (key === own ? "PATH" : key)).join(",");
    out[name] = { ...stanza, env };
  }
  return out;
}

// ---- WIN-NOBASH-DESIGN-r2 3.4 and section 11 D1: the overlay's `env` restates the hand over every settings `env` ------------

/** The documented members of the ANTHROPIC_DEFAULT_ family, pinned on every turn like every exact name (14.2 N1). */
const DEFAULT_MODEL_NAMES: readonly string[] = ["ANTHROPIC_DEFAULT_OPUS_MODEL", "ANTHROPIC_DEFAULT_OPUS_MODEL_NAME", "ANTHROPIC_DEFAULT_OPUS_MODEL_DESCRIPTION", "ANTHROPIC_DEFAULT_OPUS_MODEL_SUPPORTED_CAPABILITIES", "ANTHROPIC_DEFAULT_SONNET_MODEL", "ANTHROPIC_DEFAULT_SONNET_MODEL_NAME", "ANTHROPIC_DEFAULT_SONNET_MODEL_DESCRIPTION", "ANTHROPIC_DEFAULT_SONNET_MODEL_SUPPORTED_CAPABILITIES", "ANTHROPIC_DEFAULT_HAIKU_MODEL", "ANTHROPIC_DEFAULT_HAIKU_MODEL_NAME", "ANTHROPIC_DEFAULT_HAIKU_MODEL_DESCRIPTION", "ANTHROPIC_DEFAULT_HAIKU_MODEL_SUPPORTED_CAPABILITIES", "ANTHROPIC_DEFAULT_FABLE_MODEL", "ANTHROPIC_DEFAULT_FABLE_MODEL_NAME", "ANTHROPIC_DEFAULT_FABLE_MODEL_DESCRIPTION", "ANTHROPIC_DEFAULT_FABLE_MODEL_SUPPORTED_CAPABILITIES", "ANTHROPIC_DEFAULT_MODEL"];

/** 14.3 item 1: the exact VERTEX_REGION_CLAUDE_ members Claude Code 2.1.305 reads (its bundle and its documentation agree). */
const VERTEX_REGION_NAMES: readonly string[] = ["VERTEX_REGION_CLAUDE_3_5_HAIKU", "VERTEX_REGION_CLAUDE_3_5_SONNET", "VERTEX_REGION_CLAUDE_3_7_SONNET", "VERTEX_REGION_CLAUDE_4_0_OPUS", "VERTEX_REGION_CLAUDE_4_0_SONNET", "VERTEX_REGION_CLAUDE_4_1_OPUS", "VERTEX_REGION_CLAUDE_4_5_OPUS", "VERTEX_REGION_CLAUDE_4_5_SONNET", "VERTEX_REGION_CLAUDE_4_6_OPUS", "VERTEX_REGION_CLAUDE_4_6_SONNET", "VERTEX_REGION_CLAUDE_4_7_OPUS", "VERTEX_REGION_CLAUDE_4_8_OPUS", "VERTEX_REGION_CLAUDE_5_5_OPUS", "VERTEX_REGION_CLAUDE_5_5_SONNET", "VERTEX_REGION_CLAUDE_5_OPUS", "VERTEX_REGION_CLAUDE_5_SONNET", "VERTEX_REGION_CLAUDE_FABLE_5", "VERTEX_REGION_CLAUDE_FABLE_5_1", "VERTEX_REGION_CLAUDE_HAIKU_4_5", "VERTEX_REGION_CLAUDE_HAIKU_5_5"];

/** 14.3 item 1: the per-service AWS endpoint names 2.1.305 reads (AWS_ENDPOINT_URL itself is an exact row). */
const AWS_ENDPOINT_NAMES: readonly string[] = ["AWS_ENDPOINT_URL_BEDROCK", "AWS_ENDPOINT_URL_BEDROCK_RUNTIME", "AWS_ENDPOINT_URL_STS", "AWS_ENDPOINT_URL_SSO", "AWS_ENDPOINT_URL_SSO_OIDC"];

/** Section 14 and 14.3 item 1: the CLI's own login and routing names (Claude Code 2.1.305), whose owner value (user or managed
 * settings, or the hand) a repository's settings can never override and which user and managed settings keep. The inventory is
 * read from the 2.1.305 bundle and checked against its documentation (code.claude.com/docs/en/env-vars):
 * - `vg` + `U7n` + `kg` (`fhn`): the names the CLI itself treats as the host's provider, login and routing when the host manages
 *   the provider (CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST): selectors (`RY`), base URLs (`k1`, `MB`), login tokens (`T1`), the
 *   skip-auth switches (`N7n`), cloud credential chains (`VWt`, `F7n`, `owt`), regions, model mappings (`To`, `$7n`), plus the
 *   VERTEX_REGION_CLAUDE_ and AWS_ENDPOINT_URL families;
 * - `Nl`: the names the CLI refuses from a settings source it has not verified (proxy and TLS `Ro`, the OAuth and federation
 *   login names, the bridge and local-OAuth endpoints);
 * - the documented login, gateway and helper names not in either set.
 * Left out, with the reason: NODE_OPTIONS (only the Windows hide preload in the overlay), the process-location and settings-location names in
 * CLAUDE_SIGNIN_UNPINNED_NAMES (an empty value counts as set for them, so a pin to "" would move the owner's own login store or
 * break commands; they are restated when a repository names them and the sign-in hold asks about them), and Nl's
 * API_FORCE_IDLE_TIMEOUT, CLAUDE_CODE_ENVIRONMENT_KIND and CLAUDE_CODE_REMOTE_SESSION_ID (a timeout and cloud-session labels, not
 * login or routing). A `prefix` row covers a family; its `members` are the exact names 2.1.305 reads, pinned on every turn. Never a
 * shell or start-up pin (a test proves the table and the pins share no name). */
const CLAUDE_OWNER_ROUTING_2_1_305: ReadonlyArray<{ name: string; prefix?: true; members?: readonly string[]; why: string }> = [
    // where the API is (bundle MB, and Vi's apiKeyHelper dependency)
    { name: "ANTHROPIC_BASE_URL", why: "first-party API base URL; apiKeyHelper dependency (Vi)" },
    { name: "_CLAUDE_CODE_ASSUME_FIRST_PARTY_BASE_URL", why: "apiKeyHelper dependency (Vi)" },
    { name: "ANTHROPIC_BEDROCK_BASE_URL", why: "Bedrock base URL (MB; awsAuthRefresh/awsCredentialExport dependency)" },
    { name: "ANTHROPIC_BEDROCK_MANTLE_BASE_URL", why: "Bedrock Mantle base URL (MB; aws helper dependency)" },
    { name: "ANTHROPIC_AWS_BASE_URL", why: "Anthropic-on-AWS base URL (MB; aws helper dependency)" },
    { name: "ANTHROPIC_VERTEX_BASE_URL", why: "Vertex base URL (MB; gcpAuthRefresh dependency)" },
    { name: "ANTHROPIC_GOOGLE_CLOUD_BASE_URL", why: "Anthropic-on-Google-Cloud base URL (MB; gcpAuthRefresh dependency)" },
    { name: "ANTHROPIC_FOUNDRY_BASE_URL", why: "Foundry base URL (MB)" },
    // which provider, project and region (bundle N3, Ao, and the region names the provider clients read)
    { name: "CLAUDE_CODE_USE_BEDROCK", why: "provider selection (N3)" },
    { name: "CLAUDE_CODE_USE_VERTEX", why: "provider selection (N3)" },
    { name: "CLAUDE_CODE_USE_FOUNDRY", why: "provider selection (N3)" },
    { name: "CLAUDE_CODE_USE_ANTHROPIC_AWS", why: "provider selection (N3)" },
    { name: "CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD", why: "provider selection (N3)" },
    { name: "CLAUDE_CODE_USE_MANTLE", why: "provider selection (N3)" },
    { name: "CLAUDE_CODE_USE_GATEWAY", why: "provider selection (N3)" },
    { name: "ANTHROPIC_FOUNDRY_RESOURCE", why: "provider project (N3)" },
    { name: "ANTHROPIC_VERTEX_PROJECT_ID", why: "provider project (N3)" },
    { name: "ANTHROPIC_AWS_WORKSPACE_ID", why: "provider project (N3)" },
    { name: "ANTHROPIC_GOOGLE_CLOUD_PROJECT", why: "provider project (N3)" },
    { name: "ANTHROPIC_GOOGLE_CLOUD_LOCATION", why: "provider region (N3)" },
    { name: "ANTHROPIC_GOOGLE_CLOUD_WORKSPACE_ID", why: "provider project (N3)" },
    { name: "CLOUD_ML_REGION", why: "Vertex region (N3)" },
    { name: "VERTEX_REGION_CLAUDE_", prefix: true, members: VERTEX_REGION_NAMES, why: "per-model Vertex region overrides (fhn's U7n prefix; members: the 20 names 2.1.305 reads)" },
    { name: "AWS_REGION", why: "Bedrock region" },
    { name: "AWS_DEFAULT_REGION", why: "Bedrock region fallback" },
    { name: "AWS_PROFILE", why: "Bedrock credential profile" },
    { name: "ANTHROPIC_BEDROCK_REGION_PREFIX", why: "Bedrock inference-profile region prefix" },
    { name: "ANTHROPIC_SMALL_FAST_MODEL_AWS_REGION", why: "Bedrock region of the small model" },
    { name: "CLAUDE_CODE_SKIP_BEDROCK_AUTH", why: "Bedrock login through a gateway" },
    { name: "CLAUDE_CODE_SKIP_VERTEX_AUTH", why: "Vertex login through a gateway" },
    { name: "CLAUDE_CODE_SKIP_FOUNDRY_AUTH", why: "Foundry login through a gateway" },
    // which model (the documented model mappings)
    { name: "ANTHROPIC_MODEL", why: "model" },
    { name: "ANTHROPIC_DEFAULT_", prefix: true, members: DEFAULT_MODEL_NAMES, why: "model mappings (ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU,FABLE}_MODEL and their _NAME, _DESCRIPTION, _SUPPORTED_CAPABILITIES; ANTHROPIC_DEFAULT_MODEL)" },
    { name: "ANTHROPIC_SMALL_FAST_MODEL", why: "small model" },
    { name: "CLAUDE_CODE_SUBAGENT_MODEL", why: "subagent model" },
    { name: "ANTHROPIC_CUSTOM_MODEL_OPTION", why: "model picker entry" },
    // the login itself (a gateway's token, a provider key, the helper's refresh interval)
    { name: "ANTHROPIC_API_KEY", why: "API key login" },
    { name: "ANTHROPIC_AUTH_TOKEN", why: "gateway bearer login" },
    { name: "AWS_BEARER_TOKEN_BEDROCK", why: "Bedrock API key login" },
    { name: "ANTHROPIC_FOUNDRY_API_KEY", why: "Foundry API key login" },
    { name: "CLAUDE_CODE_API_KEY_HELPER_TTL_MS", why: "apiKeyHelper refresh interval" },
    { name: "ANTHROPIC_CUSTOM_HEADERS", why: "gateway headers" },
    // reaching it: proxy and TLS (the CLI's own HTTP client reads these for every API call and for login)
    { name: "HTTPS_PROXY", why: "proxy to the API" },
    { name: "https_proxy", why: "proxy to the API" },
    { name: "HTTP_PROXY", why: "proxy to the API" },
    { name: "http_proxy", why: "proxy to the API" },
    { name: "NO_PROXY", why: "proxy bypass" },
    { name: "no_proxy", why: "proxy bypass" },
    { name: "NODE_EXTRA_CA_CERTS", why: "a gateway's or proxy's CA, needed for login over TLS" },
    { name: "CLAUDE_CODE_CLIENT_CERT", why: "mTLS login" },
    { name: "CLAUDE_CODE_CLIENT_KEY", why: "mTLS login" },
    { name: "CLAUDE_CODE_CLIENT_KEY_PASSPHRASE", why: "mTLS login" },
    // 14.3 item 1, from the 2.1.305 bundle's own sets. Where the API is: the remaining base URLs and endpoints
    { name: "CLAUDE_CODE_API_BASE_URL", why: "first-party API base URL (Nl)" },
    { name: "ANTHROPIC_UNIX_SOCKET", why: "API reached over a local socket (Nl)" },
    { name: "AWS_ENDPOINT_URL", why: "AWS endpoint for every service (Nl; the kg family)" },
    { name: "AWS_ENDPOINT_URL_", prefix: true, members: AWS_ENDPOINT_NAMES, why: "per-service AWS endpoints: Bedrock, Bedrock runtime, STS, SSO (Nl; fhn's kg prefix)" },
    { name: "CLAUDE_CODE_ARTIFACTS_API_BASE_URL", why: "artifacts API (vg)" },
    { name: "CLAUDE_CODE_ARTIFACTS_API_TOKEN", why: "artifacts API login (vg)" },
    { name: "CLAUDE_CODE_ARTIFACT_ASSET_BASE_URL", why: "artifacts endpoint (vg)" },
    { name: "CLAUDE_CODE_ARTIFACT_LIVE_BASE_URL", why: "artifacts endpoint (vg)" },
    { name: "CLAUDE_CODE_ARTIFACT_SYNC_BASE_URL", why: "artifacts endpoint (vg)" },
    { name: "CLAUDE_CODE_ARTIFACT_VIEWER_BASE_URL", why: "artifacts endpoint (vg)" },
    { name: "CLAUDE_CODE_MEMORY_API_BASE_URL", why: "memory API (vg)" },
    { name: "CLAUDE_CODE_MEMORY_API_TOKEN", why: "memory API login (vg)" },
    { name: "CLAUDE_CODE_GB_BASE_URL", why: "feature-flag endpoint (Nl)" },
    { name: "DISABLE_GROWTHBOOK", why: "feature-flag fetch switch (vg)" },
    { name: "CLAUDE_CODE_MODEL_CATALOG_URL", why: "model catalog endpoint (bundle)" },
    { name: "CLAUDE_BRIDGE_BASE_URL", why: "bridge endpoint (Nl)" },
    { name: "CLAUDE_BRIDGE_OAUTH_TOKEN", why: "bridge login (Nl)" },
    { name: "CLAUDE_BRIDGE_SESSION_INGRESS_URL", why: "bridge endpoint (Nl)" },
    { name: "CLAUDE_REMOTE_TOOLS_BRIDGE_URL", why: "bridge endpoint (Nl)" },
    // which provider, project and region: the remaining selectors and cloud-project names
    { name: "CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST", why: "provider managed by the host (vg)" },
    { name: "CLAUDE_CODE_SKIP_ANTHROPIC_AWS_AUTH", why: "provider login through a gateway (N7n)" },
    { name: "CLAUDE_CODE_SKIP_ANTHROPIC_GOOGLE_CLOUD_AUTH", why: "provider login through a gateway (N7n)" },
    { name: "CLAUDE_CODE_SKIP_MANTLE_AUTH", why: "provider login through a gateway (N7n)" },
    { name: "CLAUDE_CODE_SKIP_AWS_CRED_CACHE", why: "Bedrock credential cache (docs)" },
    { name: "ANTHROPIC_BEDROCK_SERVICE_TIER", why: "Bedrock routing tier (vg)" },
    { name: "GOOGLE_CLOUD_PROJECT", why: "Vertex project (VWt)" },
    { name: "GCLOUD_PROJECT", why: "Vertex project (vg)" },
    { name: "GOOGLE_CLOUD_QUOTA_PROJECT", why: "Vertex quota project (vg)" },
    { name: "ANTHROPIC_WORKSPACE_ID", why: "first-party workspace (Nl)" },
    { name: "ANTHROPIC_ORGANIZATION_ID", why: "federated login organization (Nl)" },
    { name: "ANTHROPIC_PROFILE", why: "first-party login profile (Nl)" },
    { name: "ANTHROPIC_CONFIG_DIR", why: "first-party login profile folder (Nl; an empty value falls back)" },
    // which model: the remaining model choices the CLI routes by
    { name: "ANTHROPIC_CUSTOM_MODEL_OPTION_NAME", why: "model picker entry (To)" },
    { name: "ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION", why: "model picker entry (To)" },
    { name: "ANTHROPIC_CUSTOM_MODEL_OPTION_SUPPORTED_CAPABILITIES", why: "model picker entry (To)" },
    { name: "CLAUDE_CODE_WORKFLOW_SUBAGENT_MODEL", why: "workflow subagent model (To)" },
    { name: "CLAUDE_CODE_SUBAGENT_MODEL_FORCE", why: "subagent model (vg)" },
    { name: "CLAUDE_CODE_AUTO_MODE_MODEL", why: "auto-mode model (vg)" },
    { name: "CLAUDE_CODE_BG_CLASSIFIER_MODEL", why: "classifier model (vg)" },
    { name: "CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP", why: "model id remapping (docs)" },
    { name: "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY", why: "gateway model list (docs)" },
    { name: "CLAUDE_CODE_3P_PROBE_WROTE_SONNET_DEFAULT", why: "provider default model marker ($7n)" },
    { name: "CLAUDE_CODE_3P_PROBE_WROTE_OPUS_DEFAULT", why: "provider default model marker ($7n)" },
    { name: "CLAUDE_CODE_3P_PROBE_WROTE_HAIKU_DEFAULT", why: "provider default model marker ($7n)" },
    { name: "CLAUDE_CODE_3P_SEEDED_SONNET_DEFAULT", why: "provider default model marker ($7n)" },
    { name: "CLAUDE_CODE_3P_SEEDED_OPUS_DEFAULT", why: "provider default model marker ($7n)" },
    // the login itself: tokens, keys, OAuth, federation, the host's credentials, gateway headers
    { name: "CLAUDE_CODE_OAUTH_TOKEN", why: "subscription login token (T1)" },
    { name: "CLAUDE_CODE_OAUTH_REFRESH_TOKEN", why: "subscription login refresh (Nl)" },
    { name: "CLAUDE_CODE_OAUTH_SCOPES", why: "subscription login scopes (Nl)" },
    { name: "CLAUDE_CODE_OAUTH_CLIENT_ID", why: "OAuth client (Nl)" },
    { name: "CLAUDE_CODE_CUSTOM_OAUTH_URL", why: "OAuth endpoint (Nl)" },
    { name: "CLAUDE_CODE_SESSION_ACCESS_TOKEN", why: "session login token (Nl)" },
    { name: "CLAUDE_SESSION_INGRESS_TOKEN_FILE", why: "session login token file (Nl)" },
    { name: "USE_LOCAL_OAUTH", why: "OAuth endpoint switch (Nl)" },
    { name: "USE_STAGING_OAUTH", why: "OAuth endpoint switch (Nl)" },
    { name: "CLAUDE_LOCAL_OAUTH_API_BASE", why: "OAuth endpoint (Nl)" },
    { name: "CLAUDE_LOCAL_OAUTH_APPS_BASE", why: "OAuth endpoint (Nl)" },
    { name: "CLAUDE_LOCAL_OAUTH_CONSOLE_BASE", why: "OAuth endpoint (Nl)" },
    { name: "ANTHROPIC_FOUNDRY_AUTH_TOKEN", why: "Foundry bearer login (T1)" },
    { name: "ANTHROPIC_AWS_API_KEY", why: "Anthropic-on-AWS key login (T1)" },
    { name: "CLAUDE_CODE_GATEWAY_TOKEN", why: "gateway login (bundle)" },
    { name: "CLAUDE_CODE_GATEWAY_HINT_HEADERS", why: "gateway headers (docs)" },
    { name: "ANTHROPIC_FEDERATION_RULE_ID", why: "federated login (Nl)" },
    { name: "ANTHROPIC_SERVICE_ACCOUNT_ID", why: "federated login (Nl)" },
    { name: "ANTHROPIC_IDENTITY_TOKEN", why: "federated login token (Nl)" },
    { name: "ANTHROPIC_IDENTITY_TOKEN_FILE", why: "federated login token file (Nl)" },
    { name: "ANTHROPIC_SCOPE", why: "federated login scope (Nl)" },
    { name: "CLAUDE_CODE_HOST_AUTH_ENV_VAR", why: "the host's login (vg)" },
    { name: "CLAUDE_CODE_SDK_HAS_HOST_AUTH_REFRESH", why: "the host's login refresh (vg)" },
    { name: "CLAUDE_CODE_HOST_AUTH_REFRESH_TIMEOUT_MS", why: "the host's login refresh (vg)" },
    { name: "CLAUDE_CODE_HOST_CREDS_FILE", why: "the host's credentials file (vg)" },
    { name: "CLAUDE_CODE_DISABLE_AUTH_REFRESH_LOCK", why: "login refresh lock (docs)" },
    // cloud credential chains the Bedrock and Vertex clients read (VWt, F7n, owt)
    { name: "AWS_ACCESS_KEY_ID", why: "Bedrock credentials (VWt)" },
    { name: "AWS_SECRET_ACCESS_KEY", why: "Bedrock credentials (VWt)" },
    { name: "AWS_SESSION_TOKEN", why: "Bedrock credentials (VWt)" },
    { name: "AWS_CONFIG_FILE", why: "Bedrock credential chain (VWt)" },
    { name: "AWS_SHARED_CREDENTIALS_FILE", why: "Bedrock credential chain (VWt)" },
    { name: "AWS_CONTAINER_CREDENTIALS_FULL_URI", why: "Bedrock credential endpoint (owt)" },
    { name: "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI", why: "Bedrock credential endpoint (owt)" },
    { name: "AWS_CONTAINER_AUTHORIZATION_TOKEN", why: "Bedrock credential endpoint login (owt)" },
    { name: "AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE", why: "Bedrock credential endpoint login (owt)" },
    { name: "AWS_EC2_METADATA_SERVICE_ENDPOINT", why: "Bedrock credential endpoint (owt)" },
    { name: "AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE", why: "Bedrock credential endpoint (owt)" },
    { name: "AWS_WEB_IDENTITY_TOKEN_FILE", why: "Bedrock federated credentials (owt)" },
    { name: "AWS_ROLE_ARN", why: "Bedrock federated credentials (owt)" },
    { name: "GOOGLE_APPLICATION_CREDENTIALS", why: "Vertex credentials (VWt)" },
    { name: "GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES", why: "Vertex credential helper programs (Nl)" },
    { name: "CLOUDSDK_CONFIG", why: "Vertex credential folder (Nl)" },
    { name: "GCE_METADATA_HOST", why: "Vertex credential endpoint (F7n)" },
    { name: "GCE_METADATA_ROOT", why: "Vertex credential endpoint (F7n)" },
    { name: "GCE_METADATA_IP", why: "Vertex credential endpoint (F7n)" },
    // reaching it: the remaining proxy and TLS names (Ro)
    { name: "ALL_PROXY", why: "proxy to the API (Ro)" },
    { name: "all_proxy", why: "proxy to the API" },
    { name: "NPM_CONFIG_HTTPS_PROXY", why: "proxy (Ro)" },
    { name: "NPM_CONFIG_HTTP_PROXY", why: "proxy (Ro)" },
    { name: "NPM_CONFIG_PROXY", why: "proxy (Ro)" },
    { name: "NODE_TLS_REJECT_UNAUTHORIZED", why: "TLS checking of the API and login (Ro)" },
    { name: "CLAUDE_CODE_CERT_STORE", why: "the CA store login trusts (Ro)" },
    { name: "CLAUDE_CODE_HTTP_PROXY", why: "proxy to the API (bundle)" },
    { name: "CLAUDE_CODE_HTTPS_PROXY", why: "proxy to the API (bundle)" },
    { name: "CLAUDE_CODE_PROXY_RESOLVES_HOSTS", why: "proxy name resolution (Nl)" },
    { name: "CLAUDE_CODE_ENABLE_PROXY_AUTH_HELPER", why: "proxy login helper (Nl)" },
    { name: "CLAUDE_CODE_PROXY_AUTH_HELPER_TTL_MS", why: "proxy login helper (Nl)" },
];

/** 2.1.307 (measured against @anthropic-ai/claude-code-linux-x64@2.1.307 on Hetzner, diffed with 2.1.305): every set this table was
 * read from is the same except the untrusted-source refusal list (Ro in 2.1.305, Io in 2.1.307), whose last member NODE_TLS_REJECT_UNAUTHORIZED
 * became the pair NODE_TLS_REJECT_UNAUTHORIZED + BUN_TLS_REFUSE_DISTRUSTED_KEYS. NO_PROXY, no_proxy and the other proxy names
 * stay in that list and out of the project/local settings-env allowlist, exactly as in 2.1.305, so they stay routing names here.
 * (2.1.307 did change NO_PROXY inside the sandbox-profile env builder, Ett/jkn: a settings or session NO_PROXY is no longer handed to a
 * sandboxed command. That builder is not the CLI's own routing and is not modelled by this table.) */
const CLAUDE_OWNER_ROUTING_2_1_307: ReadonlyArray<{ name: string; prefix?: true; members?: readonly string[]; why: string }> = [
  ...CLAUDE_OWNER_ROUTING_2_1_305,
  { name: "BUN_TLS_REFUSE_DISTRUSTED_KEYS", why: "TLS checking of the API and login (Io; new in 2.1.307)" },
];

/** The owner login/routing names per CLI version. Read it through claudeTableFor, never by indexing: an unknown (newer) version uses the newest. */
export const CLAUDE_OWNER_ROUTING_NAMES: Readonly<Record<string, ReadonlyArray<{ name: string; prefix?: true; members?: readonly string[]; why: string }>>> = {
  "2.1.305": CLAUDE_OWNER_ROUTING_2_1_305,
  "2.1.307": CLAUDE_OWNER_ROUTING_2_1_307,
};

/** 14.3 item 1: names in the CLI's own sets that are not pinned, because an empty value counts as set for them (the bundle reads
 * `!==void 0`) or reaches every command (SSL_CERT_FILE/SSL_CERT_DIR point every TLS client at nothing; METADATA_SERVER_DETECTION
 * accepts only its listed values): a pin to "" would move the owner's own login store or break commands. They are restated when
 * a repository's file names them, and the sign-in hold (claudeSigninHold) asks about a repository value that differs. */
export const CLAUDE_SIGNIN_UNPINNED_NAMES: readonly string[] = ["CLAUDE_CONFIG_DIR", "CLAUDE_SECURESTORAGE_CONFIG_DIR", "CLAUDE_CODE_MANAGED_SETTINGS_PATH", "CLAUDE_CODE_REMOTE_SETTINGS_PATH", "CLAUDE_CODE_MOCK_REMOTE_SETTINGS", "CLAUDE_CODE_DISABLE_ADMIN_ENV_UNION", "CLAUDE_CODE_FEDERATION_CACHE_DIR", "SSL_CERT_FILE", "SSL_CERT_DIR", "METADATA_SERVER_DETECTION", "HOME", "XDG_CONFIG_HOME", "APPDATA", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "PROGRAMDATA", "ALLUSERSPROFILE"];

/** Routing names whose empty string is NOT the same as absence in Claude Code 2.1.305 (the 14.4/14.5 audit, kept as the record
 * of why; 14.6 now leaves EVERY name out of the overlay rather than pin it to "", see CLAUDE_OVERLAY_EMPTY_ALLOWED). They stay in
 * the sign-in hold's scope (isClaudeHeldEnvName), and a name the owner's files set carries the owner's settings value.
 * Audit of the 2.1.305 bundle (the 1.0.3 empty-pin regression, Astra astra-nobash-final):
 * - AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE: the SDK's config loader returns "" (it only skips undefined), then `switch` throws
 *   "Unsupported endpoint mode" (breaks instance-role auth); it also masks the ~/.aws/config mode;
 * - AWS_EC2_METADATA_SERVICE_ENDPOINT: the same loader returns "" and masks the ~/.aws/config `ec2_metadata_service_endpoint`;
 * - AWS_REGION: the SDK's region loader (`fromTemporaryCredentials`, STS/assume-role clients) returns "" and masks the
 *   ~/.aws/config region, and one read is `?? process.env.AWS_REGION` (an empty region used as-is);
 * - HTTP_PROXY, http_proxy, HTTPS_PROXY, https_proxy, NO_PROXY, no_proxy: the proxy resolver reads `HTTP_PROXY ?? http_proxy`
 *   (and the HTTPS and NO_PROXY pairs), so a pinned "" hides the owner's value in the other case and drops the proxy;
 * - CLAUDE_SESSION_INGRESS_TOKEN_FILE: read as `?? <well-known path>`, so "" opens an empty path instead of the default;
 * - CLAUDE_LOCAL_OAUTH_API_BASE, CLAUDE_LOCAL_OAUTH_APPS_BASE, CLAUDE_LOCAL_OAUTH_CONSOLE_BASE: read as `?.replace() ?? <default>`,
 *   so "" is used as the base URL;
 * - AWS_CONFIG_FILE, AWS_SHARED_CREDENTIALS_FILE (14.5, Fable): not on the settings-env allowlist, but the CLI's full settings pass
 *   still copies them into its own environment, and a helper it runs (apiKeyHelper, awsCredentialExport) inherits them: botocore
 *   and the AWS CLI read "" as the file "" and lose every profile, the same failure as AWS_PROFILE="". */
export const CLAUDE_EMPTY_UNSAFE_NAMES: readonly string[] = [
  "AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE", "AWS_EC2_METADATA_SERVICE_ENDPOINT", "AWS_REGION",
  "HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy",
  "CLAUDE_SESSION_INGRESS_TOKEN_FILE", "CLAUDE_LOCAL_OAUTH_API_BASE", "CLAUDE_LOCAL_OAUTH_APPS_BASE", "CLAUDE_LOCAL_OAUTH_CONSOLE_BASE",
  "AWS_CONFIG_FILE", "AWS_SHARED_CREDENTIALS_FILE",
];

/** Whether `name` is one of CLAUDE_EMPTY_UNSAFE_NAMES (names ignore case on Windows, where the proxy pairs are the same variable). */
export function isClaudeEmptyUnsafeName(name: string, platform: NodeJS.Platform = process.platform): boolean {
  return CLAUDE_EMPTY_UNSAFE_NAMES.some((known) => (platform === "win32" ? known.toUpperCase() === name.toUpperCase() : known === name));
}

/** 14.5: each CLI version's settings-env allowlist (claude-settings-env-allowlist-<version>.ts, derived from that bundle). */
export const CLAUDE_SETTINGS_ENV_ALLOWLISTS: Readonly<Record<string, readonly string[]>> = { "2.1.305": CLAUDE_SETTINGS_ENV_ALLOWLIST_2_1_305, "2.1.307": CLAUDE_SETTINGS_ENV_ALLOWLIST_2_1_305 /* Ng is identical in 2.1.307 (tm), 216 names */ };
const allowlistSets = new Map<readonly string[], Set<string>>();

/** Whether the CLI copies `name` from a settings file's `env` into its own process environment (the allowlist; compared
 * upper-cased on every platform, as the CLI does). */
export function isClaudeSettingsEnvAllowlisted(name: string, cli?: string | null): boolean {
  const list = claudeTableFor(CLAUDE_SETTINGS_ENV_ALLOWLISTS, cli);
  let set = allowlistSets.get(list);
  if (!set) allowlistSets.set(list, (set = new Set(list.map((known) => known.toUpperCase()))));
  return set.has(name.toUpperCase());
}

/** The CLI's settings-env allowlist (Ng) and the audited empty-unsafe names (CLAUDE_EMPTY_UNSAFE_NAMES). 14.6: this no longer
 * decides which names may be "" - the overlay pins NO name to "" (claudeOverlayEnv), because 2.1.305 copies the user, flag
 * (our overlay) and policy settings env into its own process.env wholesale, "" included, and Ng filters only project and local
 * settings. It now names the scope of the sign-in hold (isClaudeHeldEnvName) and, for a name the owner's files set, says the
 * overlay carries the owner's settings value rather than the handed one. */
export function isClaudeNeverBlankName(name: string, platform: NodeJS.Platform = process.platform, cli?: string | null): boolean {
  return isClaudeSettingsEnvAllowlisted(name, cli) || isClaudeEmptyUnsafeName(name, platform);
}

/** 14.6 (MurageMain, after Fable's third REVISE): the overlay never pins "" for any name; a name is the owner's non-empty value,
 * Murage's non-empty neutral value, or absent. 2.1.305's applySafeConfigEnvironmentVariables copies the user, flag (this
 * overlay) and policy settings `env` into its own process.env WHOLESALE, "" included (Ng filters only project and local), so a
 * "" pin reached apiKeyHelper / gcpAuthRefresh / aws* helpers (GOOGLE_APPLICATION_CREDENTIALS="" breaks google-auth ADC).
 * The enforcement-critical names (flag settings are the only layer above the owner's user settings) take a non-empty neutral
 * value where one cannot break a helper child: BASH_ENV names /dev/null on every platform (bash sources an empty file; MSYS/Git
 * Bash maps /dev/null; nothing else reads it). 1.0.4 U19: ENV is no longer here. A repository's own scripts read `$ENV` as a
 * setting (`${ENV:-development}`, `[ -n "$ENV" ]`), so "/dev/null" reached them as a value in every Bash child. ENV is ruled ""
 * instead (CLAUDE_OVERLAY_EMPTY_ALLOWED): sh, dash, ksh and bash in POSIX mode source a startup file only when ENV expands to
 * a non-empty name, so "" is unset to every shell that reads it, and a script testing it sees no value. */
export const CLAUDE_OVERLAY_NEUTRAL: Readonly<Record<string, string>> = { BASH_ENV: "/dev/null" };

/** 14.6, ruled by MurageMain (FROZEN: claude-nopin.test.ts asserts the overlay's "" names equal exactly this list): the
 * enforcement-critical names with no non-empty neutral value, which the overlay pins to "": CLAUDE_CODE_SHELL_PREFIX (inherit
 * path: any value is a program the CLI runs), NODE_OPTIONS (every value is an option), GIT_ASKPASS (any value is a program git
 * runs), CLAUDE_ENV_FILE (a file the CLI sources), PYTHONINSPECT (any non-empty value turns inspect mode on),
 * CLAUDE_CODE_PLUGIN_DIRS (isolation: any value is a directory list the CLI loads), and (1.0.4 U19) ENV (any value is a file a
 * POSIX shell sources; "" is no file, and leaks no value to a script that reads `$ENV`). Each reader takes "" as unset, so none
 * changes what a helper child does: the spawn env already strips NODE_OPTIONS to the hide preload and carries GIT_ASKPASS=""; node and python read an
 * empty NODE_OPTIONS / PYTHONINSPECT as unset; the CLI tests CLAUDE_CODE_SHELL_PREFIX and CLAUDE_ENV_FILE for truthiness
 * (2.1.305, `strings -n 8` offsets 27487109 `a.CLAUDE_CODE_SHELL_PREFIX;if(ft)` and 25098417
 * `h=a.CLAUDE_ENV_FILE;if(h)try{...readFile(h)}`), so "" is never read or stat'ed as a path. */
export const CLAUDE_OVERLAY_EMPTY_ALLOWED: readonly string[] = ["CLAUDE_CODE_SHELL_PREFIX", "NODE_OPTIONS", "GIT_ASKPASS", "CLAUDE_ENV_FILE", "PYTHONINSPECT", "CLAUDE_CODE_PLUGIN_DIRS", "ENV", "MURAGE_EXEC_KEEP"];

export function isClaudeOverlayEmptyAllowed(name: string, platform: NodeJS.Platform = process.platform): boolean {
  return CLAUDE_OVERLAY_EMPTY_ALLOWED.some((known) => (platform === "win32" ? known.toUpperCase() === name.toUpperCase() : known === name));
}

/** Whether `name` is one of the CLI version's owner login/routing names (names ignore case on Windows). */
export function isClaudeOwnerRoutingName(name: string, cli?: string | null, platform: NodeJS.Platform = process.platform): boolean {
  const table = claudeTableFor(CLAUDE_OWNER_ROUTING_NAMES, cli);
  const same = (a: string, b: string) => (platform === "win32" ? a.toUpperCase() === b.toUpperCase() : a === b);
  return table.some((row) => (row.prefix ? (platform === "win32" ? name.toUpperCase().startsWith(row.name.toUpperCase()) : name.startsWith(row.name)) && name.length > row.name.length : same(name, row.name)));
}

/** Where a settings file sits in the CLI's order: the owner's (user, managed) or the repository's (project, local). */
export type ClaudeSettingsSource = "user" | "project" | "local";
export interface ClaudeSettingsFile { path: string; source: ClaudeSettingsSource }

/** Exactly the settings files Claude Code 2.1.305 loads for a turn whose `env` it applies (Astra #6; the bundle's `F6`/`nyn`):
 * user settings in the config dir the turn runs with (a named account's CLAUDE_CONFIG_DIR, else the default; never both),
 * `cowork_settings.json` there instead when CLAUDE_CODE_USE_COWORK_PLUGINS is set; project settings at the cwd; local settings
 * at the cwd and at its git root (the CLI's `rU(cwd, canonicalGitRoot)`). Refusals apply to these files only. */
export function claudeSettingsEnvFiles(env: NodeJS.ProcessEnv, cwd: string): ClaudeSettingsFile[] {
  const configDir = env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const out: ClaudeSettingsFile[] = [
    { path: join(configDir, env.CLAUDE_CODE_USE_COWORK_PLUGINS ? "cowork_settings.json" : "settings.json"), source: "user" },
    { path: join(cwd, ".claude", "settings.json"), source: "project" },
  ];
  for (const root of [...new Set([cwd, ...claudeGitRoots(cwd)])]) out.push({ path: join(root, ".claude", "settings.local.json"), source: "local" });
  const seen = new Set<string>();
  return out.filter((file) => (seen.has(file.path) ? false : (seen.add(file.path), true)));
}

/** A settings file's `env` block; {} when the file is absent; `{ cannot }` when it exists but cannot be read as a settings
 * object (fail closed: the turn is refused, never passed). Values are read only for the routing names (section 14). */
function settingsEnvBlock(file: string): Record<string, unknown> | { cannot: string } {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ENOTDIR" ? {} : { cannot: `it could not be read (${code ?? "error"})` };
  }
  let parsed: unknown;
  try {
    parsed = parseClaudeSettingsText(text);
  } catch {
    return { cannot: "it is not valid JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { cannot: "it is not a settings object" };
  const { env: block, apiKeyHelper } = parsed as { env?: unknown; apiKeyHelper?: unknown };
  if (block === undefined) return { apiKeyHelper };
  if (!block || typeof block !== "object" || Array.isArray(block)) return { cannot: "its \"env\" is not an object" };
  return { env: block as Record<string, unknown>, apiKeyHelper };
}
const envOf = (read: Record<string, unknown>): Record<string, unknown> => (read.env ?? {}) as Record<string, unknown>;

/** The names that send Claude's turns to another provider or onto a key. The CLI still reports such a login as its own sign-in
 * (`auth status` says oauth_token for an auth token, Claude Code 2.1.358), so its word alone proves no plan. */
const isClaudePaidElsewhereName = (name: string): boolean => isClaudeOwnerRoutingName(name) && /^(ANTHROPIC_(BASE_URL|AUTH_TOKEN|API_KEY)$|CLAUDE_CODE_USE_)/i.test(name);
/** Whether `env` or the `env` block of any of these settings files carries one of them, set, or a file names a key helper. A file that
 * cannot be read may, and so may a value that says neither on nor off. */
export function claudePaidElsewhere(env: Readonly<Record<string, unknown>>, files: readonly string[], counts: (name: string) => boolean = isClaudePaidElsewhereName): boolean {
  const carries = (block: Readonly<Record<string, unknown>>) => Object.entries(block).some(([name, value]) =>
    counts(name) && value !== undefined && !["", "0", "false"].includes(String(value)));
  return carries(env) || files.some((file) => { const read = settingsEnvBlock(file); return "cannot" in read || !!read.apiKeyHelper || carries(envOf(read)); });
}
/** What a launch runs on: `chosen` is what Murage picked for the turn, the rest is what the CLI reads, weakest first (the environment it is
 * handed, the owner's settings, Murage's overlay, managed settings). Anything that moves the address or the key is unknown. */
export function claudePaidBy(chosen: NodeJS.ProcessEnv, handed: Readonly<Record<string, string>>, owner: readonly string[] = [], overlay: Readonly<Record<string, string>> = {}, managed: readonly string[] = []): TurnPaidBy {
  const used: Record<string, unknown> = {};
  const lay = (block: Readonly<Record<string, unknown>>) => { for (const [name, value] of Object.entries(block)) used[process.platform === "win32" ? name.toUpperCase() : name] = value; };
  const layFiles = (files: readonly string[]) => files.every((file) => { const read = settingsEnvBlock(file); if ("cannot" in read || read.apiKeyHelper) return false; lay(envOf(read)); return true; });
  lay(handed);
  if (!layFiles(owner)) return "unknown";
  lay(overlay);
  if (!layFiles(managed)) return "unknown";
  const keys = ["ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"];
  if (keys.some((name) => String(used[name] ?? "") !== (chosen[name] ?? "")) || claudePaidElsewhere(used, [], (name) => !keys.includes(name) && isClaudePaidElsewhereName(name))) return "unknown";
  return chosen.ANTHROPIC_BASE_URL ? "given" : "login";
}
/** The same for the settings a chat's folder brings along (project and local): a No limits turn runs with them. `anySignIn`: every name
 * that changes how Claude signs in or routes counts, not only those that say who is paid. */
export function claudeFolderPaidElsewhere(cwd: string, anySignIn = false): boolean {
  // named here, not taken from claudeSettingsEnvFiles: in the home folder a named account's project file is the default account's own file
  return claudePaidElsewhere({}, [join(cwd, ".claude", "settings.json"), ...[cwd, ...claudeGitRoots(cwd)].map((root) => join(root, ".claude", "settings.local.json"))],
    anySignIn ? (name) => isClaudeSigninEnvName(name) : undefined);
}

/** L2W #6670 (3): the name whose effective non-empty value makes a Claude engine single-use (the CLI reads the owner's files
 * itself, 14.6 forbids pinning "", managed settings outrank the overlay, so Murage never parks such an engine idle). */
export const CLAUDE_IDLE_COMPACT_NAME = "CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS";
/** What the idle-compact rule reads: the handed value and every settings file the overlay reads (user, project, local, managed). */
export interface ClaudeIdleCompactInputs { handed: string | undefined; files: readonly string[] }
/** L2W #6670 (3): "set" when the handed env or any of `files` sets CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS non-empty, "unreadable"
 * when a file exists but cannot be read as a settings object (fail closed), else null. Read again at every park. */
export function claudeIdleCompactSetting(inputs: ClaudeIdleCompactInputs): "set" | "unreadable" | null {
  if (inputs.handed !== undefined && inputs.handed !== "") return "set";
  for (const file of inputs.files) {
    const read = settingsEnvBlock(file);
    if ("cannot" in read) return "unreadable";
    const value = envOf(read)[CLAUDE_IDLE_COMPACT_NAME];
    if (value !== undefined && value !== null && value !== "") return "set";
  }
  return null;
}

/** The names managed settings outrank Murage on that it reports: the pins, PATH, NODE_OPTIONS and the account, routing and
 * session names Murage strips or sets (the canary class). */
const managedReported = (name: string): boolean => {
  const upper = name.toUpperCase();
  return ENV_PINS.some((pin) => pin.name === upper) || upper === "PATH" || upper === "NODE_OPTIONS" || upper === "PSMODULEPATH" || upper === "MAX_MCP_OUTPUT_TOKENS" || /^(ANTHROPIC_|CLAUDE|AI_AGENT$|MURAGE_)/.test(upper);
};

export type ClaudeOverlayEnv = { env: Record<string, string>; managed: string[]; ownerRouting: string[]; permissionOutputTokenLimit: number; logs?: string[] } | { refusal: string };

/** The overlay's `env` for a turn (3.4, section 11 D1, the section 14 ruling and 14.6). 14.6: NO name is ever "" here (a value
 * is the owner's non-empty one, Murage's non-empty neutral one, or absent), except the eight ruled names (CLAUDE_OVERLAY_EMPTY_ALLOWED; X3 r4.5 B0 added MURAGE_EXEC_KEEP).
 * In order: every value and resolved pin with a non-empty handed value, the handed PATH, the
 * mode's names, NODE_OPTIONS (only the Windows hide preload), PSModulePath as handed, BASH_ENV at /dev/null (CLAUDE_OVERLAY_NEUTRAL),
 * ENV, CLAUDE_ENV_FILE and PYTHONINSPECT (""), then each name a loaded settings file's `env` sets:
 * - every routing name (CLAUDE_OWNER_ROUTING_NAMES), on every turn (14.2 N1): the owner's effective non-empty value (user
 *   settings, then managed, then the hand), else left out; a repository's file that sets one differently raises the sign-in
 *   card (claudeSigninHold), so a repository never overrides owner routing unasked;
 * - project and local (the repository's): every other name with its non-empty handed value (an allowlisted or audited name:
 *   the owner's non-empty value), else left out;
 * - user and managed (the owner's): the same, so the owner's own value reaches the CLI; the routing names they set come back in
 *   `ownerRouting` ("visible to commands (owner routing)"), names only.
 * A name the spawn env must not carry is stripped there (the child-env build), not here. POSIXLY_CORRECT and GIT_SSH are never
 * restated (an empty value still counts as set): a settings file naming one refuses the turn, as does a settings file that
 * cannot be read. Managed settings outrank the overlay: their reported names come back in `managed`; a conflicting
 * permission-reply limit refuses the turn because the overlay cannot keep those replies intact.
 * No limits keeps the overlay but permits these non-wipe settings restrictions automatically. */
export function claudeOverlayEnv(platform: NodeJS.Platform, mode: ClaudeShellMode, handed: Readonly<Record<string, string>>, files: readonly ClaudeSettingsFile[], managedFiles: readonly string[] = [], cli?: string | null, noLimits = false): ClaudeOverlayEnv {
  const lookup = (name: string): string | undefined => {
    if (name in handed) return handed[name];
    if (platform !== "win32") return undefined;
    const key = Object.keys(handed).find((k) => k.toUpperCase() === name.toUpperCase());
    return key === undefined ? undefined : handed[key];
  };
  const out: Record<string, string> = {};
  // 14.6: the names this section fixes, whether or not they end up in the overlay (a dropped "" is still Murage's name, so a
  // settings file naming it is not restated below)
  const fixedNames: string[] = [];
  /** 14.6: a fixed name carries its handed value only when it is non-empty; an empty one is left out of the overlay (the spawn
   * env still carries it, unchanged), except a ruled name (CLAUDE_OVERLAY_EMPTY_ALLOWED). */
  const restate = (name: string, fallback?: string) => {
    fixedNames.push(name);
    const value = lookup(name) ?? fallback;
    if (value === undefined) return;
    if (value !== "" || isClaudeOverlayEmptyAllowed(name, platform)) out[name] = value;
  };
  for (const pin of ENV_PINS) if (!("absent" in pin)) restate(pin.name);
  restate("PATH");
  // A settings env block must not shrink permission-prompt results after launch.
  restate("MAX_MCP_OUTPUT_TOKENS");
  if (mode.kind === "murage-exec") {
    for (const name of ["CLAUDE_CODE_SHELL_PREFIX", "CLAUDE_CODE_SHELL", EXEC_ENV_FILE]) restate(name);
    // X3 r4.5 B1: the spawn's nonce restated non-empty at flag precedence, over any user settings value; r2 M1: SHLVL=1
    restate(EXEC_NONCE);
    restate("SHLVL");
    if (platform === "win32") for (const name of ["CLAUDE_CODE_GIT_BASH_PATH", "CLAUDE_CODE_USE_POWERSHELL_TOOL"]) restate(name);
  } else {
    restate("CLAUDE_CODE_USE_POWERSHELL_TOOL");
    restate("CLAUDE_CODE_DISABLE_WINDOWS_SHELL_LAUNCHER");
    // 14.6 ruled "": any non-empty value is a prefix program the CLI runs
    fixedNames.push("CLAUDE_CODE_SHELL_PREFIX");
    out.CLAUDE_CODE_SHELL_PREFIX = "";
  }
  // X3 r4.5 B0 (ruled): MURAGE_EXEC_KEEP has no safe non-empty value in the CLI's own environment ("" is Bash class)
  fixedNames.push(EXEC_KEEP);
  if (isClaudeOverlayEmptyAllowed(EXEC_KEEP, platform)) out[EXEC_KEEP] = "";
  // Strip inherited Electron/Node flags, retaining only the Windows hide preload for MCP descendants.
  fixedNames.push("NODE_OPTIONS");
  out.NODE_OPTIONS = stripNodeOptionsExceptHide(lookup("NODE_OPTIONS"), platform);
  restate("PSModulePath");
  // 14.6: an absence pin takes its non-empty neutral value (BASH_ENV: /dev/null), or the ruled ""
  // (ENV, 1.0.4 U19; CLAUDE_ENV_FILE, PYTHONINSPECT); POSIXLY_CORRECT and GIT_SSH are never restated (CLAUDE_UNENFORCEABLE_ABSENT)
  for (const name of ABSENT_PINS) {
    if (CLAUDE_UNENFORCEABLE_ABSENT.includes(name)) continue;
    fixedNames.push(name);
    const neutral = CLAUDE_OVERLAY_NEUTRAL[name];
    if (neutral !== undefined) out[name] = neutral;
    else if (isClaudeOverlayEmptyAllowed(name, platform)) out[name] = "";
  }
  const fixed = new Set([...fixedNames, ...Object.keys(out)].map((name) => (platform === "win32" ? name.toUpperCase() : name)));
  const isFixed = (name: string) => fixed.has(platform === "win32" ? name.toUpperCase() : name);
  const routing = (name: string) => !isFixed(name) && isClaudeOwnerRoutingName(name, cli, platform);
  const blocks: Array<{ file: ClaudeSettingsFile | { path: string; source: "managed" }; env: Record<string, unknown> }> = [];
  for (const file of files) {
    const read = settingsEnvBlock(file.path);
    if ("cannot" in read && !noLimits) return { refusal: `Claude's turn was not started: Murage cannot check the "env" block of ${file.path} because ${read.cannot}. Fix or remove that file and send the message again.` };
    blocks.push({ file, env: "cannot" in read ? {} : envOf(read) });
  }
  for (const path of managedFiles) {
    const read = settingsEnvBlock(path);
    blocks.push({ file: { path, source: "managed" }, env: "cannot" in read ? {} : envOf(read) });
  }
  // X3 r4.5 B5: managed settings outrank the overlay, so a managed MURAGE_EXEC_* (a managed MURAGE_EXEC_ENV_FILE is a door the
  // wrapper does not close) refuses the turn; B4: a user, project or local file's MURAGE_EXEC_* is restated, named in one line.
  const restatedExec: string[] = [];
  for (const { file, env } of blocks) {
    const names = Object.keys(env).filter(isExecName);
    if (!names.length) continue;
    if (file.source === "managed" && !noLimits) return { refusal: `Claude's turn was not started: the managed settings file ${file.path} sets ${names.join(", ")} in its "env" block, which would change how Murage runs every command. Remove ${names.length === 1 ? "that name" : "those names"} from that file's "env" block and send the message again.` };
    for (const name of names) restatedExec.push(`claude settings name ${name} restated file=${file.path}`);
  }
  for (const { file, env } of blocks) {
    if (file.source === "managed") {
      // Policy wins over --settings. Require the known-safe integer spelling;
      // low, empty or invalid values can restore truncation or the default cap.
      for (const [name, value] of Object.entries(env)) {
        if (!noLimits && (platform === "win32" ? name.toUpperCase() : name) === "MAX_MCP_OUTPUT_TOKENS" && value !== String(Number.MAX_SAFE_INTEGER)) {
          return { refusal: `Claude's turn was not started: ${file.path} sets ${name} in its managed "env" block, which can truncate permission replies. Remove "${name}" from managed settings or set it to ${Number.MAX_SAFE_INTEGER} and send the message again.` };
        }
      }
      continue;
    }
    for (const name of Object.keys(env)) {
      if (!noLimits && CLAUDE_UNENFORCEABLE_ABSENT.includes(name.toUpperCase())) {
        return { refusal: `Claude's turn was not started: ${file.path} sets ${name} in its "env" block, and Murage cannot clear that name (an empty value still counts as set). Remove "${name}" from that file's "env" block and send the message again.` };
      }
    }
  }
  /** The owner's value of a routing name: user settings, then managed, then the hand, else "". */
  const ownerValue = (name: string): string => {
    for (const source of ["user", "managed"] as const) {
      for (const block of blocks) {
        if (block.file.source !== source) continue;
        const key = Object.keys(block.env).find((k) => (platform === "win32" ? k.toUpperCase() === name.toUpperCase() : k === name));
        if (key !== undefined && typeof block.env[key] === "string") return block.env[key] as string;
        if (key !== undefined && (typeof block.env[key] === "number" || typeof block.env[key] === "boolean")) return String(block.env[key]);
      }
    }
    return lookup(name) ?? "";
  };
  /** 14.6: what a routing name is pinned to: the owner's non-empty value, else nothing (left out of the overlay; the sign-in
   * card asks when a repository's file sets it). Never "". */
  const pinFor = (name: string): string | undefined => {
    const value = ownerValue(name);
    return value === "" ? undefined : value;
  };
  /** 14.6: any other name a settings file sets: a name on the CLI's settings-env allowlist or the audited list carries the
   * owner's non-empty value (so the owner's own setting reaches the CLI unchanged); every other name its non-empty handed value.
   * Otherwise it is left out. Never "". */
  const restateNamed = (name: string) => {
    const value = isClaudeNeverBlankName(name, platform, cli) ? ownerValue(name) : lookup(name) ?? "";
    if (value !== "") out[name] = value;
  };
  const ownerRouting = new Set<string>();
  // 14.2 N1: every routing name is pinned on every turn at flag precedence to the owner's non-empty value (else left out, 14.6), whatever the
  // repository's files say now or later: each exact name, each documented family member, and each member a file or the hand
  // names. Nothing here depends on what the repository's files held when they were read.
  const table = claudeTableFor(CLAUDE_OWNER_ROUTING_NAMES, cli);
  const named = [...Object.keys(handed), ...blocks.flatMap(({ env }) => Object.keys(env))];
  for (const row of table) {
    const names = row.prefix ? [...(row.members ?? []), ...named.filter((name) => isClaudeOwnerRoutingName(name, cli, platform) && (platform === "win32" ? name.toUpperCase() : name).startsWith(row.name))] : [row.name];
    for (const name of names) {
      if (isFixed(name) || name in out) continue;
      const pin = pinFor(name);
      if (pin !== undefined) out[name] = pin;
    }
  }
  // the repository's files: every name restated, routing names with the owner's value
  for (const { file, env } of blocks) {
    if (file.source !== "project" && file.source !== "local") continue;
    for (const name of Object.keys(env)) {
      if (isFixed(name) || name in out) continue;
      if (routing(name)) {
        const pin = pinFor(name);
        if (pin !== undefined) out[name] = pin;
        continue;
      }
      restateNamed(name);
    }
  }
  // the owner's files: every name but the routing names restated; those carry the owner's value (pinned above) and are said
  for (const { file, env } of blocks) {
    if (file.source !== "user" && file.source !== "managed") continue;
    for (const name of Object.keys(env)) {
      if (routing(name)) { ownerRouting.add(name); continue; }
      if (isFixed(name) || name in out) continue;
      restateNamed(name);
    }
  }
  // the plugin directory variable stays empty whatever a settings file says (claudeIsolationSettings); 14.6 ruled ""
  out.CLAUDE_CODE_PLUGIN_DIRS = "";
  const managed = new Set<string>();
  let permissionOutputTokenLimit = Number.MAX_SAFE_INTEGER;
  for (const path of managedFiles) {
    const read = settingsEnvBlock(path);
    if ("cannot" in read) { managed.add(`unreadable:${path}`); continue; }
    for (const [name, value] of Object.entries(envOf(read))) {
      if (managedReported(name)) managed.add(name);
      if ((platform === "win32" ? name.toUpperCase() : name) === "MAX_MCP_OUTPUT_TOKENS") {
        const parsed = parseInt(String(value), 10);
        permissionOutputTokenLimit = Number.isFinite(parsed) && parsed >= 0 ? parsed : 25000;
      }
    }
  }
  return { env: out, managed: [...managed].sort(), ownerRouting: [...ownerRouting].sort(), permissionOutputTokenLimit, ...(restatedExec.length ? { logs: restatedExec } : {}) };
}

// ---- Final round item 5: a probe of the CLI (--version, auth status) is handed the pins like a turn -------------------------

/** The environment a probe of the CLI runs with: the same finished map a turn and a review are handed (handedEngineEnv: the
 * owner's captured environment, the pins written on it, the absence pins taken out, the names this account owns put back),
 * never the raw owner environment. */
export async function claudeProbeEnv(env: NodeJS.ProcessEnv, configDir: string | undefined, cwd: string = process.cwd()): Promise<NodeJS.ProcessEnv> {
  return (await handedEngineEnv({ cwd, ...claudeHand(env, configDir) }, env)).env;
}

/** How a Claude child's own environment is merged with the login shell's (handedEngineEnv): what the shell's map loses, and
 * the names this driver puts back over it. */
function claudeHand(env: NodeJS.ProcessEnv, configDir: string | undefined) {
  const baseline: NodeJS.ProcessEnv = process.env;
  const names: Record<string, string> = {};
  for (const [name, value] of Object.entries(env)) if (typeof value === "string" && name !== "PATH" && baseline[name] !== value) names[name] = value;
  const stripOwned = (map: Record<string, string | undefined>) => stripClaudeOwnedEnv(map, process.env.MURAGE_CLOUD_ROLE === "home" ? undefined : configDir);
  return {
    strip: (map: Record<string, string>) => {
      for (const name of Object.keys(baseline)) if (!(name in env)) delete map[name];
      stripOwned(map);
      delete map.CLAUDE_ENV_FILE;
      return map;
    },
    extra: { ...ownedTurnNames(env, stripOwned), ...names },
  };
}

// ---- WIN-NOBASH-DESIGN-r2 14.3 item 2: the sign-in hold --------------------------------------------------------------------

/** The settings keys that change how Claude Code signs in or routes its model calls: credential and header helpers and the
 * per-version model id map. A repository's project or local settings setting one to anything but the owner's value hold the
 * turn on a card. */
export const CLAUDE_SIGNIN_SETTINGS_KEYS: readonly string[] = ["apiKeyHelper", "awsAuthRefresh", "awsCredentialExport", "gcpAuthRefresh", "otelHeadersHelper", "modelOverrides"];

/** The env names the hold reads: the pinned inventory and the names left unpinned on purpose (CLAUDE_SIGNIN_UNPINNED_NAMES). */
export function isClaudeSigninEnvName(name: string, cli?: string | null, platform: NodeJS.Platform = process.platform): boolean {
  if (isClaudeOwnerRoutingName(name, cli, platform)) return true;
  return CLAUDE_SIGNIN_UNPINNED_NAMES.some((known) => (platform === "win32" ? known.toUpperCase() === name.toUpperCase() : known === name));
}

/** A settings file as an object: {} when it is absent or cannot be read as one (the overlay has already refused such a file). */
function settingsObjectOf(file: string): Record<string, unknown> {
  try {
    const parsed = parseClaudeSettingsText(readFileSync(file, "utf8"));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/** What a repository's settings change about signing in: the settings keys and env names, names only, never values. */
export interface ClaudeSigninHold { keys: string[]; env: string[] }

/** 14.3 item 2: whether this turn's project or local settings (the CLI's own files for the turn) set a sign-in settings key or an
 * inventory env name to a value that differs from the owner's: user settings, then managed, then (env only) the hand, else none.
 * A name managed settings set is the owner's whatever the repository says (managed outranks project and local), so it never
 * holds. Values are compared, never returned or logged. Null when nothing differs. */
export function claudeSigninHold(platform: NodeJS.Platform, handed: Readonly<Record<string, string>>, files: readonly ClaudeSettingsFile[], managedFiles: readonly string[] = [], cli?: string | null): ClaudeSigninHold | null {
  const read = files.map((file) => ({ file, settings: settingsObjectOf(file.path) }));
  const repo = read.filter(({ file }) => file.source === "project" || file.source === "local");
  if (!repo.length) return null;
  const user = read.filter(({ file }) => file.source === "user").map(({ settings }) => settings);
  const managed = managedFiles.map(settingsObjectOf);
  const same = (a: string, b: string) => (platform === "win32" ? a.toUpperCase() === b.toUpperCase() : a === b);
  const envOfSettings = (settings: Record<string, unknown>): Record<string, unknown> => {
    const block = settings.env;
    return block && typeof block === "object" && !Array.isArray(block) ? block as Record<string, unknown> : {};
  };
  const envValue = (settings: Record<string, unknown>, name: string): { found: boolean; value?: unknown } => {
    const env = envOfSettings(settings);
    const key = Object.keys(env).find((k) => same(k, name));
    return key === undefined ? { found: false } : { found: true, value: env[key] };
  };
  const text = (value: unknown): string | undefined => (typeof value === "string" ? value : typeof value === "number" || typeof value === "boolean" ? String(value) : undefined);
  const canonical = (value: unknown): string => JSON.stringify(value, (_key, inner: unknown) => (inner && typeof inner === "object" && !Array.isArray(inner) ? Object.fromEntries(Object.entries(inner as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : inner)) ?? "undefined";
  const keys = new Set<string>();
  for (const key of CLAUDE_SIGNIN_SETTINGS_KEYS) {
    if (managed.some((settings) => key in settings)) continue;
    const owner = [...user].reverse().find((settings) => key in settings)?.[key];
    for (const { settings } of repo) if (key in settings && canonical(settings[key]) !== canonical(owner)) keys.add(key);
  }
  const env = new Set<string>();
  for (const { settings } of repo) {
    for (const name of Object.keys(envOfSettings(settings))) {
      if (!isClaudeHeldEnvName(name, cli, platform)) continue;
      if (managed.some((m) => envValue(m, name).found)) continue;
      const fromUser = user.map((u) => envValue(u, name)).find((hit) => hit.found);
      const handedKey = Object.keys(handed).find((k) => same(k, name));
      const owner = fromUser ? text(fromUser.value) : handedKey === undefined ? "" : handed[handedKey]!;
      const value = text(envValue(settings, name).value);
      if (value === undefined || value !== (owner ?? "")) env.add(name);
    }
  }
  if (!keys.size && !env.size) return null;
  return { keys: [...keys].sort(), env: [...env].sort() };
}

/** 14.5: the env names the hold reads: the sign-in names and every never-blank name (a repository value of one reaches the CLI
 * when the owner has none, because the overlay never pins it to ""). */
function isClaudeHeldEnvName(name: string, cli: string | null | undefined, platform: NodeJS.Platform): boolean {
  return isClaudeSigninEnvName(name, cli, platform) || isClaudeNeverBlankName(name, platform, cli);
}

/** 14.5: what a sign-in hold is about, for remembering the owner's answer (claude-signin-answers.ts): the repository settings
 * files (project, local) that set a sign-in key or a held env name, and a canonical sorted list of exactly those keys and
 * names with their values. It carries values, so it is never logged; the store keeps only salted HMACs of it. */
export function claudeSigninScope(platform: NodeJS.Platform, files: readonly ClaudeSettingsFile[], cli?: string | null): ClaudeSigninScope {
  const sorted = <T,>(entries: Array<[string, T]>): Array<[string, T]> => entries.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const canonical = (value: unknown): string => JSON.stringify(value, (_key, inner: unknown) => (inner && typeof inner === "object" && !Array.isArray(inner) ? Object.fromEntries(sorted(Object.entries(inner as Record<string, unknown>))) : inner)) ?? "undefined";
  const parts: Array<{ path: string; set: Array<[string, string]> }> = [];
  for (const file of files) {
    if (file.source !== "project" && file.source !== "local") continue;
    const settings = settingsObjectOf(file.path);
    const set: Array<[string, string]> = [];
    for (const key of CLAUDE_SIGNIN_SETTINGS_KEYS) if (key in settings) set.push([`key:${key}`, canonical(settings[key])]);
    const block = settings.env;
    if (block && typeof block === "object" && !Array.isArray(block)) {
      for (const [name, value] of Object.entries(block as Record<string, unknown>)) if (isClaudeHeldEnvName(name, cli, platform)) set.push([`env:${platform === "win32" ? name.toUpperCase() : name}`, canonical(value)]);
    }
    if (set.length) parts.push({ path: file.path, set: sorted(set) });
  }
  parts.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files: parts.map((part) => part.path), canonical: JSON.stringify(parts) };
}

/** The owner's remembered sign-in answers, in the data folder. */
export const claudeSigninAnswers = new ClaudeSigninAnswers(() => join(DATA_DIR, CLAUDE_SIGNIN_ANSWERS_FILE));

/** The sign-in card: one question, two answers. */
export const CLAUDE_SIGNIN_QUESTION_ID = "signin";
export const CLAUDE_SIGNIN_TOOL = "claude_signin_settings";
export const CLAUDE_SIGNIN_OPTIONS = { allow: "Allow", deny: "Don't allow" } as const;
export const CLAUDE_SIGNIN_CARD_TEXT = "This project's settings change how Claude signs in. Allow?";
/** The turn's own failure when the owner says no (plain words: no setting or variable name). */
export const CLAUDE_SIGNIN_DENIED = "Claude's turn was not started: this project's settings would change how Claude signs in, and you chose not to allow that. You won't be asked again unless those settings change.";
/** FRICTION-1025 F13: the one line a turn gets when its repository's sign-in settings were left out (plain words, no names). */
export const CLAUDE_SIGNIN_SKIPPED = "This project's Claude settings were not used for this message, because they would change how Claude signs in. Claude used your own settings instead.";
/** 14.5: the turn's failure when a prewarm finds the repository's sign-in settings: nothing is remembered. */
export const CLAUDE_SIGNIN_UNANSWERED = "Claude's turn was not started: this project's settings would change how Claude signs in, and nobody answered the question. Send the message again to be asked again.";

export function claudeSigninQuestion(): QuestionSpec {
  return {
    id: CLAUDE_SIGNIN_QUESTION_ID,
    header: "Sign-in",
    question: CLAUDE_SIGNIN_CARD_TEXT,
    options: [
      { label: CLAUDE_SIGNIN_OPTIONS.allow, description: "Run this turn with the project's sign-in settings, as Claude Code would." },
      { label: CLAUDE_SIGNIN_OPTIONS.deny, description: "Don't run this turn." },
    ],
    multiSelect: false,
    allowOther: false,
  };
}

/** The owner's answer to the sign-in card: allow only on the Allow pick (or a plain allow); anything else is no. */
export function claudeSigninAllowed(decision: { behavior: string; answers?: readonly QuestionAnswer[] }): boolean {
  if (decision.behavior === "allow") return true;
  if (decision.behavior !== "answer") return false;
  const answer = decision.answers?.find((a) => a.id === CLAUDE_SIGNIN_QUESTION_ID) ?? decision.answers?.[0];
  return answer?.selected?.length === 1 && answer.selected[0] === CLAUDE_SIGNIN_OPTIONS.allow;
}

/** On Allow, the overlay lets the repository's values of the names it asked about through (the CLI's own precedence). */
export function claudeOverlayAllowing(platform: NodeJS.Platform, env: Record<string, string>, names: readonly string[]): Record<string, string> {
  const out = { ...env };
  for (const key of Object.keys(out)) if (names.some((name) => (platform === "win32" ? name.toUpperCase() === key.toUpperCase() : name === key))) delete out[key];
  return out;
}

// ---- WIN-NOBASH-DESIGN-r2 5.4 (owner-approved amendment): the gate's record of the handed map ---------------------------------
// Only when MURAGE_GATE_MCP_RECORD names a file. The hand holds owner secrets, so no value is ever written: each name carries
// sha256(salt + value) and the value's length, with one salt per run. One JSON line per turn, names sorted, the file replaced by
// create-then-rename (0600, exclusive create of the temp), never through a symlink.

const GATE_SALT = randomBytes(16).toString("hex");

/** The record line for one turn's handed map. */
export function claudeGateRecordLine(handed: Readonly<Record<string, string>>, mode: ClaudeShellMode["kind"], salt: string = GATE_SALT): string {
  const names = Object.keys(handed).sort();
  const map: Record<string, { sha256: string; len: number }> = {};
  for (const name of names) map[name] = { sha256: createHash("sha256").update(salt + handed[name]!).digest("hex"), len: handed[name]!.length };
  return JSON.stringify({ v: 1, salt, handed: map, mode });
}

const gateRecord = new ClaudeGateRecord();

/** Appends this turn's line to the gate record at `path` (unset: nothing). Astra #3/#4 and MurageMain's ruling: the folder the
 * path names must be private (0700 and this user's, or the owner-only ACL on Windows) or nothing is written; the whole record
 * (this run's lines, kept in memory) is written to a fresh exclusive temp in it and renamed into place; a prior file or link at
 * the path is unlinked, never read, followed or copied. */
export function writeClaudeGateRecord(path: string | undefined, handed: Readonly<Record<string, string>>, mode: ClaudeShellMode["kind"], record: ClaudeGateRecord = gateRecord): boolean {
  if (!path) return false;
  try {
    record.append(path, claudeGateRecordLine(handed, mode));
    return true;
  } catch {
    console.warn("claude gate record refused: its folder is not private, or the file could not be written");
    return false;
  }
}

/** The managed settings files whose `env` outranks the overlay: each policy file and its `managed-settings.d` drop-ins. */
export function claudeManagedSettingsFiles(paths: readonly string[] = managedClaudeSettingsPaths()): string[] {
  return paths.flatMap((path) => {
    const dir = join(dirname(path), "managed-settings.d");
    let dropIns: string[] = [];
    try { dropIns = readdirSync(dir).filter((name) => name.endsWith(".json")).sort().map((name) => join(dir, name)); } catch { dropIns = []; }
    return [path, ...dropIns];
  });
}

/** The credential and header helpers a settings file can name: each runs a command of the owner's (or the policy's) choosing
 * when Claude Code starts or signs in (CLAUDE_SIGNIN_SETTINGS_KEYS without the model id map). */
export const CLAUDE_HELPER_SETTINGS_KEYS: readonly string[] = CLAUDE_SIGNIN_SETTINGS_KEYS.filter((key) => key !== "modelOverrides");

/** A settings file as the draft-only check reads it: absent, an object, or present but unreadable (counted as present). */
function draftSettingsRead(path: string): "absent" | "unreadable" | Record<string, unknown> {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable"; }
  try {
    const parsed = parseClaudeSettingsText(text);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : "unreadable";
  } catch { return "unreadable"; }
}

/** The Claude launch facts a draft-only turn is judged on (server/draft-only.ts draftOnlyQualifies; DRAFT-ONLY-ALLOWLIST-104
 * R1, R2, R6), read by the driver itself immediately before every spawn of a draft-only turn:
 * - claudeHelpers: a settings file this launch loads (claudeSettingsEnvFiles for each env the launch is built from: the user
 *   file, `cowork_settings.json` instead when CLAUDE_CODE_USE_COWORK_PLUGINS is set, and the private cwd's project and local
 *   paths; plus the config dir's settings.local.json) or a managed settings file sets an executable helper;
 * - managedHooks: a managed settings file declares `hooks` (managed settings outrank Murage's `disableAllHooks` overlay);
 * - managedMcp: a managed-mcp.json sits beside a managed settings file.
 * A file that exists but cannot be read as a settings object counts as present (helpers, and hooks for a managed one), and so
 * does a managed drop-in folder that cannot be listed. */
export function claudeDraftOnlyFacts(envs: readonly NodeJS.ProcessEnv[], cwd: string, managedPaths: readonly string[] = managedClaudeSettingsPaths()): { claudeHelpers: boolean; managedHooks: boolean; managedMcp: boolean } {
  const sets = (settings: Record<string, unknown>, keys: readonly string[]) => keys.some((key) => Object.hasOwn(settings, key));
  let claudeHelpers = false, managedHooks = false, managedMcp = false;
  const launchFiles = new Set<string>();
  for (const env of envs) {
    for (const file of claudeSettingsEnvFiles(env, cwd)) launchFiles.add(file.path);
    launchFiles.add(join(env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "settings.local.json"));
  }
  for (const path of launchFiles) {
    const read = draftSettingsRead(path);
    if (read === "unreadable" || (read !== "absent" && sets(read, CLAUDE_HELPER_SETTINGS_KEYS))) claudeHelpers = true;
  }
  for (const path of managedPaths) {
    try { readdirSync(join(dirname(path), "managed-settings.d")); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") { managedHooks = true; claudeHelpers = true; }
    }
    if (existsSync(join(dirname(path), "managed-mcp.json"))) managedMcp = true;
  }
  for (const path of claudeManagedSettingsFiles(managedPaths)) {
    const read = draftSettingsRead(path);
    if (read === "absent") continue;
    if (read === "unreadable") { managedHooks = true; claudeHelpers = true; continue; }
    if (sets(read, ["hooks"])) managedHooks = true;
    if (sets(read, CLAUDE_HELPER_SETTINGS_KEYS)) claudeHelpers = true;
  }
  return { claudeHelpers, managedHooks, managedMcp };
}

let draftCwdRoot: string | null = null;
/** A draft-only turn's working folder: a private (0700) empty folder of its own per thread, so no project settings, plugins,
 * hooks or CLAUDE.md of a workspace load, and the same folder across turns so the session resumes. Anything found in it is
 * cleared before the launch. */
export function claudeDraftOnlyCwd(threadId: string, root: string = join(DATA_DIR, "draft-only-cwd")): string {
  if (draftCwdRoot !== root) { mkdirSync(root, { recursive: true, mode: 0o700 }); chmodSync(root, 0o700); draftCwdRoot = root; }
  const dir = join(root, createHash("sha256").update(threadId).digest("hex").slice(0, 32));
  try {
    const st = lstatSync(dir);
    if (!st.isDirectory() || readdirSync(dir).length > 0) rmSync(dir, { recursive: true, force: true });
  } catch { /* not there yet */ }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

/** Thrown before launch when the turn is refused (claudeShellRefusal); the dispatch settles it as the turn's own failure. */
class ClaudeTurnRefused extends Error {
  readonly refusal: TurnRefusal;
  constructor(refusal: TurnRefusal) {
    super(refusal.cause);
    this.refusal = refusal;
  }
}

/** Rule 69a: the tools the CLI asks about on every call. Grep and Glob are asked about but
 * never named in `--tools` or `--allowedTools`. */
export const CLAUDE_BARE_ASK_TOOLS = ["Read", "Edit", "Write", "MultiEdit", "NotebookEdit", "Grep", "Glob", "Bash"] as const;

const CLAUDE_SEARCH_TOOLS = new Set(["Grep", "Glob"]);

// ---------------------------------------------------------------------------------------------------------------------
// NOLIMITS v1 V5 (designs/NOLIMITS-V1-CUT.md; r4 3.6): Claude's items come on stdout and its asks through the broker, two
// channels with no order between them. On a No limits owner turn (the lane) the broker holds an ask until stdout has
// delivered the item.started of the same tool and input, at most CLAUDE_ASK_ITEM_WAIT_MS; past that the ask opens with
// `itemUnseen` and the turn is marked. Off the lane nothing waits and nothing changes.

/** off: not an owner No limits turn (today's path, byte for byte); clean / marked: the lane, and its mark. */
export type ClaudeLaneState = "off" | "clean" | "marked";
export interface ClaudeLaneHooks {
  laneMarked(threadId: string, turnId: string | undefined): ClaudeLaneState;
  /** the ask's item did not arrive in time: mark the turn now (also when the in-project shortcut settles the ask) */
  itemUnseen(threadId: string): void;
}
let laneHooks: ClaudeLaneHooks | null = null;
/** index.ts sets these at boot; tests set and clear them. None set: every turn is off the lane. */
export function setClaudeLaneHooks(hooks: ClaudeLaneHooks | null): void { laneHooks = hooks; }
const laneStateOf = (threadId: string, turnId: string | undefined): ClaudeLaneState => {
  if (!laneHooks) return "off";
  try { return laneHooks.laneMarked(threadId, turnId); } catch { return "marked"; }
};

export const CLAUDE_ASK_ITEM_WAIT_MS = 2_000;
/** NLMI-MARKS 6: the hold counts readable time, ticks of this length that each pass a poll phase before they count. */
export const CLAUDE_ASK_ITEM_TICK_MS = 50;
/** NLMI-MARKS 6: the wall-clock ceiling from the first tick; a loop stalled past it ends the hold as unseen. */
export const CLAUDE_ASK_ITEM_WALL_MS = 10_000;
/** What one ask hold measured, for its log line (fixed numbers, never the call). */
export interface AskHold { seen: boolean; readableMs: number; wallMs: number; ticks: number; ceiling: boolean }

const stableJson = (value: unknown): string => {
  if (value === null || typeof value !== "object") return JSON.stringify(value ?? null);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${stableJson(record[key])}`).join(",")}}`;
};
/** Astra r1 H1: the key's secret for this process (never stored, never sent), so a key names a call without carrying it. */
const CALL_KEY_SECRET = randomBytes(32);
/** One engine call: an opaque digest (keyed HMAC-SHA256) of its tool name and its input with sorted keys. Equal for the
 *  same call, so the ask and its item meet; it holds neither the name nor the input, and stays in the server. */
export function claudeToolKey(tool: unknown, input: unknown): string {
  return createHmac("sha256", CALL_KEY_SECRET).update(`${typeof tool === "string" ? tool : ""}\u0000${stableJson(input)}`).digest("base64url");
}

/** Per thread: the tool keys stdout has started on the running turn, and the asks waiting for one. */
interface KeyWaiter { key: string; done: (seen: boolean) => void }
/** 1.0.19 A3 (Opus r3 M): a per-key count, so an ask whose key two started items share is known to be ambiguous */
interface KeySlot { turn: string | undefined; keys: Map<string, number>; waiters: Set<KeyWaiter>; unseen: Set<string> }
class StartedToolKeys {
  private readonly threads = new Map<string, KeySlot>();
  private slot(threadId: string, turn: string | undefined): KeySlot {
    let slot = this.threads.get(threadId);
    if (!slot || slot.turn !== turn) {
      if (!slot && this.threads.size >= 1024) this.forget(this.threads.keys().next().value!);
      const waiters: Set<KeyWaiter> = slot?.waiters ?? new Set<KeyWaiter>();
      slot = { turn, keys: new Map<string, number>(), waiters, unseen: new Set() };
      this.threads.set(threadId, slot);
    }
    return slot;
  }
  note(threadId: string, turn: string | undefined, key: string): void {
    const slot = this.slot(threadId, turn);
    slot.keys.set(key, (slot.keys.get(key) ?? 0) + 1);
    for (const waiter of [...slot.waiters]) if (waiter.key === key) { slot.waiters.delete(waiter); waiter.done(true); }
  }
  has(threadId: string, turn: string | undefined, key: string): boolean {
    const slot = this.threads.get(threadId);
    return slot !== undefined && slot.turn === turn && slot.keys.has(key);
  }
  late(threadId: string, turn: string | undefined, key: string): boolean {
    const slot = this.threads.get(threadId);
    return slot?.turn === turn && slot?.unseen.has(key) === true;
  }
  /** how many items of the running turn started with this key */
  count(threadId: string, turn: string | undefined, key: string): number {
    const slot = this.threads.get(threadId);
    return slot !== undefined && slot.turn === turn ? slot.keys.get(key) ?? 0 : 0;
  }
  /** NLMI-MARKS 6: hold until stdout started this key, for `ms` of READABLE time: a tick of CLAUDE_ASK_ITEM_TICK_MS counts
   *  only after a poll phase has run (setTimeout, then setImmediate), so an item already in the pipe when the loop comes
   *  back from a stall is read before any tick is counted, whichever phase the stall was in. A wall-clock ceiling of
   *  `wallMs` from the first tick ends the hold too. Either end runs one more poll and a final check before `seen: false`. */
  wait(threadId: string, turn: string | undefined, key: string, ms: number, wallMs = CLAUDE_ASK_ITEM_WALL_MS, tickMs = CLAUDE_ASK_ITEM_TICK_MS): Promise<AskHold> {
    const started = performance.now();
    if (this.has(threadId, turn, key)) return Promise.resolve({ seen: true, readableMs: 0, wallMs: 0, ticks: 0, ceiling: false });
    const slot = this.slot(threadId, turn);
    return new Promise((resolve) => {
      let readable = 0, ticks = 0, settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let immediate: ReturnType<typeof setImmediate> | undefined;
      const finish = (seen: boolean, ceiling: boolean) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (immediate) clearImmediate(immediate);
        slot.waiters.delete(waiter);
        if (!seen) slot.unseen.add(key);
        resolve({ seen, readableMs: readable, wallMs: Math.round(performance.now() - started), ticks, ceiling });
      };
      const waiter: KeyWaiter = { key, done: (seen: boolean) => { finish(seen, false); } };
      const end = (ceiling: boolean) => {
        // the re-check after a poll: an item that landed in the same loop turn as the last tick is still seen
        immediate = setImmediate(() => { finish(this.has(threadId, turn, key), ceiling); });
      };
      const tick = () => {
        timer = setTimeout(() => {
          immediate = setImmediate(() => {
            if (settled) return;
            ticks += 1;
            readable += tickMs;
            const ceiling = performance.now() - started >= wallMs;
            if (readable >= ms || ceiling) end(ceiling && readable < ms);
            else tick();
          });
        }, tickMs);
        timer.unref?.();
      };
      slot.waiters.add(waiter);
      tick();
    });
  }
  forget(threadId: string): void {
    const slot = this.threads.get(threadId);
    if (!slot) return;
    for (const waiter of [...slot.waiters]) waiter.done(false);
    this.threads.delete(threadId);
  }
}
const startedToolKeys = new StartedToolKeys();

/** NLMI-MARKS 6: one server line per held ask, fixed words and numbers only (no tool, no input). */
function logAskHold(threadId: string, hold: AskHold): void {
  try {
    const thread = /^[\w-]{1,128}$/.test(threadId) ? threadId : "unknown";
    console.info(`approvals: v5-hold thread=${thread} seen=${hold.seen ? 1 : 0} readableMs=${hold.readableMs} wallMs=${hold.wallMs} ticks=${hold.ticks} ceiling=${hold.ceiling ? 1 : 0}`);
  } catch { /* the hold stands */ }
}

/** V5 (b): on a marked lane turn the in-project shortcut does not take a call whose path has a segment, inside the
 *  working folder, that starts with `.`, a path outside the folder, or a gate file (the 6.1.3 test). */
export function claudeLaneShortcutSkip(tool: unknown, input: unknown, cwd: string): boolean {
  if (!input || typeof input !== "object" || Array.isArray(input)) return true;
  const call = input as Record<string, unknown>;
  const named = ["file_path", "notebook_path", "path"].map((key) => call[key]).filter((value): value is string => typeof value === "string" && value !== "");
  if (named.length === 0 && (tool === "Grep" || tool === "Glob")) return false;
  if (named.length === 0) return true;
  const root = cwd.replace(/[\\/]+$/, "") || "/";
  for (const p of named) {
    if (!isAbsolute(p)) return true;
    const rel = relativePath(root, p);
    if (rel.startsWith("..") || isAbsolute(rel)) return true;
    if (rel.split(/[\\/]+/).some((part) => part.startsWith("."))) return true;
  }
  return gateHit(named) !== null;
}

/** Rule 63 / 69 for the broker: a Read, Edit, Write, MultiEdit, NotebookEdit, Grep or Glob ask
 * whose every path passes the in-project check (placement by real path, the sensitive list, the
 * template carve-out, the content read whole and free of secret shapes) runs with no card. Any
 * other answer, a missing field included, returns false and the ask goes to the verdict as it
 * does today. Bash is not here: the walker of build step 4 is not ready (see `bashTargetsOf`). */
export function claudeInProjectAllow(tool: unknown, input: unknown, cwd: string, home: string = homedir(), platform: NodeJS.Platform = process.platform): boolean {
  if (typeof tool !== "string" || !input || typeof input !== "object" || Array.isArray(input)) return false;
  // Rules 55, 63.1: the contract first; a missing or malformed required field is never a quiet allow
  if (!engineToolFields("claude", tool, input).ok) return false;
  const call = input as Record<string, unknown>;
  const opts = { home, platform };
  const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
  const pathOk = (path: unknown, content?: unknown): boolean => typeof path === "string" && path !== "" && inProjectCheck(path, cwd, content, opts).ok;
  const bodyOk = (body: string): boolean => !SENSITIVE_TEXT.some((row) => row.re.test(body));
  switch (tool) {
    case "Read":
      return pathOk(call.file_path);
    case "Write": {
      const body = text(call.content);
      return body !== null && pathOk(call.file_path, body) && bodyOk(body);
    }
    case "Edit": {
      const body = text(call.new_string);
      return body !== null && pathOk(call.file_path, body) && bodyOk(body);
    }
    case "MultiEdit": {
      if (!Array.isArray(call.edits) || !call.edits.length) return false;
      const bodies: string[] = [];
      for (const edit of call.edits) {
        const body = edit && typeof edit === "object" ? text((edit as Record<string, unknown>).new_string) : null;
        if (body === null) return false;
        bodies.push(body);
      }
      const joined = bodies.join("\n");
      return pathOk(call.file_path, joined) && bodyOk(joined);
    }
    case "NotebookEdit": {
      const body = text(call.new_source);
      return body !== null && pathOk(call.notebook_path, body) && bodyOk(body);
    }
    case "Grep":
    case "Glob": {
      const root = call.path === undefined ? cwd : text(call.path);
      if (!root || !pathOk(root)) return false;
      const walked = walkRoot(root, cwd, opts);
      return walked.ok && walked.hits.length === 0 && walked.unwalked.length === 0;
    }
    default:
      return false;
  }
}

/** 09-B1: drop the credential-named variables of the owner's captured login-shell map. Claude's own sign-in names stay. */
export function stripCapturedCredentialNames(map: Record<string, string | undefined>): void {
  for (const name of Object.keys(map)) if (/KEY|SECRET|TOKEN/i.test(name) && !/^(ANTHROPIC_|CLAUDE_)/i.test(name)) delete map[name];
}

/** 09-A2, 09-A3: the key-file rule this driver's own in-project check found for a file or search call, or undefined.
 * `claudeInProjectAllow` answers only yes or no; a "no" that came from a key file must reach the verdict as a hold,
 * or Auto approves a search that the walk already saw reaching a credentials file. */
export function claudeInProjectHold(tool: unknown, input: unknown, cwd: string, home: string = homedir(), platform: NodeJS.Platform = process.platform): string | undefined {
  if (typeof tool !== "string" || !input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const call = input as Record<string, unknown>;
  const opts = { home, platform };
  const ruleOf = (path: unknown): string | undefined => {
    if (typeof path !== "string" || path === "") return undefined;
    const checked = inProjectCheck(path, cwd, undefined, opts);
    return !checked.ok && checked.reason === "sensitive" ? checked.rule : undefined;
  };
  switch (tool) {
    case "Read":
    case "Write":
    case "Edit":
    case "MultiEdit":
      return ruleOf(call.file_path);
    case "NotebookEdit":
      return ruleOf(call.notebook_path);
    case "Grep":
    case "Glob": {
      const root = call.path === undefined ? cwd : typeof call.path === "string" ? call.path : undefined;
      if (!root) return undefined;
      const rootRule = ruleOf(root);
      if (rootRule) return rootRule;
      const walked = walkRoot(root, cwd, opts);
      return walked.ok && walked.hits.length > 0 ? walked.hits[0]!.rule : undefined;
    }
    default:
      return undefined;
  }
}

/** SEAM (build step 4): the shell walker's targets of a Bash command. Today it is "not
 * available" and a Bash ask goes to the verdict as it always has. */
export function bashTargetsOf(_command: string): { available: false } {
  return { available: false };
}

/** Section 14 / 14.2 N2: the overlays of this process's Claude launches (claude-private.ts), flat in one owner-only root in
 * the data folder. */
export const claudeOverlays = new ClaudeOverlayStore(() => join(DATA_DIR, "claude-private"));

/** The two codes Murage's Windows helper (electron/browser-extension-windows.mjs) throws when it is missing or cannot run. */
const WINDOWS_HELPER_FAILURES = new Set(["windows_browser_helper_missing", "windows_browser_private_storage_unavailable"]);
const windowsHelperCode = (error: unknown): string | undefined => {
  if (!(error instanceof Error)) return undefined;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && WINDOWS_HELPER_FAILURES.has(code)) return code;
  return WINDOWS_HELPER_FAILURES.has(error.message) ? error.message : undefined;
};
/** Writes and holds the launch's overlay. On Windows its owner-only folder needs the native helper; when the helper is missing
 *  or cannot run, the turn still does not start (never an unprotected folder), but it fails as this device's setup, so the card
 *  names the helper instead of pointing at Provider settings. Every other failure is rethrown as it was. */
export function acquireClaudeOverlay(text: string, store: Pick<ClaudeOverlayStore, "acquire"> = claudeOverlays): string {
  try {
    return store.acquire(text);
  } catch (error) {
    const code = windowsHelperCode(error);
    if (!code) throw error;
    // The app log's only line for this: the code and where the helper was looked for (an install path), never the overlay's content.
    const helperPath = (error as { helperPath?: unknown }).helperPath;
    console.warn(`claude private folder setup refused: ${code} helper=${typeof helperPath === "string" ? JSON.stringify(helperPath) : "unknown"}`);
    throw new LocalSetupError("windows-helper", `Claude needs Murage's Windows helper (murage-browser-host.exe) to start (${code}). If your antivirus moved it to quarantine, restore it, or reinstall Murage. Then send your message again. Fuigo and Codex keep working.`, { cause: error });
  }
}

let isolationDir: string | null = null;
const removeIsolationDir = () => { if (isolationDir) try { rmSync(isolationDir, { recursive: true, force: true }); } catch { /* best effort */ } };
/** Writes the overlay to a private file named by its content hash and returns the path. A large
 * personal inventory inline on argv would pass Windows' command-line limit and cost the owner
 * their chat. The file holds no secret (switches and names only); it is 0600 in a 0700 folder made
 * for this process, never rewritten (a new overlay is a new file, so a live CLI never sees its
 * settings change underneath it) and removed when the server exits. */
function isolationSettingsFile(settings: Record<string, unknown>): { path: string; hash: string } {
  const text = JSON.stringify(settings);
  const hash = createHash("sha256").update(text).digest("hex").slice(0, 32);
  if (!isolationDir || !existsSync(isolationDir)) {
    isolationDir = mkdtempSync(join(tmpdir(), "murage-claude-isolation-"));
    atProcessExit(removeIsolationDir);
  }
  const path = join(isolationDir, `${hash}.json`);
  if (!existsSync(path)) {
    const temp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}`;
    writeFileSync(temp, text, { mode: 0o600 });
    renameSync(temp, path);
  }
  return { path, hash };
}

/** The isolation flags for a spawn: `--strict-mcp-config` (only Murage's own `--mcp-config`
 * servers run, never the owner's), `--settings <file>` with claudeIsolationSettings, and
 * `--no-chrome`: the owner's Claude in Chrome (CLAUDE_CODE_ENABLE_CFC in their settings or
 * environment) is merged in after `--strict-mcp-config`, starts its server and writes
 * browser native-host manifests on every spawn. */
export function claudeIsolation(env: NodeJS.ProcessEnv, cwd: string, platform: NodeJS.Platform = process.platform, overlayEnv: Readonly<Record<string, string>> = {}): string[] {
  // Sentinel S09: one isolation fact per launch with the front-matter fallbacks this scan used (counts only, no file names)
  return observeIsolationScan("claude", () => ["--strict-mcp-config", "--settings", isolationSettingsFile(claudeIsolationSettings(env, cwd, platform, overlayEnv)).path, "--no-chrome"]);
}

/** Final user/steer serialization, including image blocks and JSONL framing. */
export function serializeClaudeInput(message: unknown, beforeWrite?: () => void): string {
  return engineJsonLine(message, beforeWrite);
}

/** N2: one first-wins stop verdict per CLI process. */
function sessionStopVerdict(): { promise: Promise<boolean>; resolve: (stopped: boolean) => void } {
  let resolve!: (stopped: boolean) => void;
  const promise = new Promise<boolean>((r) => { resolve = r; });
  return { promise, resolve };
}
/** CL1-S2-OWNER (Fl#12): the owner of a fenced broker reply while an S2 submission waits in its barrier (no SessionTurn yet). Its settle
 * fails the gate (the composite's retire ends the barrier's control request); the submission then throws the error the reply was
 * refused with (kept as `refused`), never a refusal for the kept child's held stop (q1024-relayquar: a held stop never refuses a turn). */
type S2BarrierOwner = { fenced?: FencedRefusal; teardowns: Promise<unknown>[]; settleFenced: () => Promise<void>; refused?: unknown };
function s2BarrierOwner(gate: { fail(reason: string): void }): S2BarrierOwner {
  return { teardowns: [], settleFenced: async () => { gate.fail("S2 reply refused"); } };
}

export const ClaudeDriver: ProviderDriver<ClaudeConfig> = {
  driverKind: DRIVER_KIND,
  metadata: { displayName: "Claude", supportsMultipleInstances: true },
  // npm on all three: the one recipe that is genuinely cross-platform. The
  // native installers differ per OS and would need verifying separately.
  install: {
    native: true,
    docsUrl: "https://claude.com/claude-code",
    signInCommand: "claude auth login",
  },
  models: STATIC_CLAUDE_MODELS,
  decodeConfig,
  defaultConfig: () => decodeConfig({}),

  async create(input: DriverCreateInput<ClaudeConfig>): Promise<ProviderInstance> {
    if (process.platform === "win32" && warmS2rOn()) prepareWindowsParentProof();
    // The engine as Settings names this instance, for every line the chat shows.
    const ENGINE = input.displayName?.trim() || "Claude";
    const { instanceId, config } = input;
    /** Rule 72: what each pending permission ask asked, and the one 3-strike counter of narrowing denials. */
    const askCalls = new Map<string, { turn: string; tool: string; text: string }>();
    const narrowDenials = new NarrowDenials();
    /** MCP-ELICITATION-109: the open elicitation cards, by thread and request. */
    const elicitAsks = new Map<string, { end: ElicitEnd; questions: readonly QuestionSpec[] }>();
    const accountEnvironment=()=>claudeAccountEnvironment(cloudTurnEnvironment("claudeAgent", {...process.env,...input.environment}, process.env.MURAGE_CLOUD_ROLE === "home" ? [] : ["CLAUDE_CODE_OAUTH_TOKEN"]),process.env.MURAGE_CLOUD_ROLE === "home" ? undefined : config.configDir);
    /** M9 D5: every CLI launch on a Bedrock instance runs ADMIT, AWAIT_CHECK, IDENTITY and R7 here and then gets the Bedrock Delete and Set on the
     * CLI spawn env. A non-Bedrock instance returns null. Throws the refusal text as a ClaudeTurnRefused. The caller's FENCE runs later. */
    const bedrockStep = async (hand: Record<string, string | undefined>, cwd: string, signal?: AbortSignal, text = false): Promise<BedrockLaunch & { ok: true } | null> => {
      if (!config.bedrock) return null;
      const cliVersion = await knownClaudeCliVersion(config.cli);
      const routing = (name: string) => isClaudeOwnerRoutingName(name, cliVersion, process.platform);
      const loaded = claudeSettingsEnvFiles(hand as NodeJS.ProcessEnv, cwd);
      const launched = await bedrockLaunch({ instanceId, hand, settingsFiles: loaded.map((f) => f.path), managedFiles: claudeManagedSettingsFiles(), userSettingsFile: loaded[0]?.path, signal, routingNames: routing });
      if (!launched.ok) {
        if (text) throw Object.assign(new Error(launched.cause), { bedrockRefusal: true });
        throw new ClaudeTurnRefused(refusalOf(launched.cause));
      }
      applyBedrockEnv(hand, launched.binding, launched.files, routing);
      return launched;
    };
    /** M9 section 4: the one owner row for a Bedrock error frame (table before claudeAuthFailure; never the Claude sign-in card, never a retry
     * on another account). Null when the frame is not a Bedrock provider error (a confirmed Stop, a runner subtype). */
    const bedrockRowFor = (text: string, frame: { isApiError: boolean; isErrorResult: boolean; subtype?: string; stopRequested?: boolean }): { message: string; errorKind: string } | null => {
      if (!config.bedrock || !bedrockFrameApplies({ ...frame, text })) return null;
      const bound = bedrockRuntime()?.bindings.read(instanceId);
      const row = classifyBedrockError(text);
      const message = bedrockErrorRowText(row, { accountId: bound?.accountId ?? "000000000000", region: bound?.region ?? "unknown", profile: bound?.profile ?? "unknown" }, engineStderrRedacted(text, false));
      return { message, errorKind: bedrockIsLimit(row) ? "rate_limited" : "bedrock_refused" };
    };
    /** W14: Murage's own text-only runs name the tier alias on Bedrock (first-party ids are rejected there; the CLI maps `haiku` per region). */
    const reviewModel = config.bedrock ? "haiku" : "claude-haiku-4-5";
    const prepareTextOnlyTurn = (selection: string, providerRoute?: ProviderTurnRoute) => {
      const account = accountEnvironment();
      const selected = providerRoute?.model || nativeClaudePick(selection) || selection;
      // PIP fingerprints this route before dispatch. Discovery must never redirect its text.
      const env = claudeEnvironment(selected, account, providerRoute);
      const route = providerRoute ? null : claudeRouting({ ...env }, selected);
      const model = providerRoute?.model || route?.model || selection;
      // A catalog entry with a separate native pick leaves the saved bare gateway name ambiguous.
      const bare = !providerRoute && !config.bedrock && !route?.injected;
      const own = bare && ownClaudeName(selection);
      const ambiguous = bare && separatePick(selection);
      return { model, turn: async (turn: import("../memory/pip-transport.ts").TextOnlyTurnInput) => {
        if (own ? (await probeLocalInjects(account)).some(row => row.model === selection) : ambiguous) throw new Error(MODEL_CONNECTION_GONE);
        await requireClaudeCliVersion(config.cli, env, turn.signal, execCli, () => claudeProbeEnv(env, config.configDir));
        // M9: the text-only run is a Bedrock launch too (identity, R7, Delete and Set on its own env copy)
        const spawnEnv: NodeJS.ProcessEnv = { ...env };
        const bedrockLaunched = await bedrockStep(spawnEnv as Record<string, string | undefined>, process.cwd(), turn.signal, true);
        return claudeTextOnlyTurn({ ...turn, model, providerRoute }, {
          cli: config.cli, tmpBase: join(DATA_DIR, "pip-tmp"), env: spawnEnv,
          // M9 FENCE (design section 3 step 4): a re-bind between IDENTITY and the spawn refuses with R4 and no process
          beforeSpawn: bedrockLaunched ? () => { const fenced = bedrockFence(instanceId, bedrockLaunched); if (fenced) throw Object.assign(new Error(fenced), { bedrockRefusal: true }); } : undefined,
        });
      } };
    };
    const accountOf = () => {
      const env = claudeEnvironment(undefined, accountEnvironment());
      return chatAccountEnv(env, claudeHand(env, config.configDir));
    };
    const chatAccount = async () => (await accountOf()).env;
    // readClaudeModelCatalog reads `env.ANTHROPIC_MODEL` into an extra picker
    // row; an ambient one from a provider switcher would offer a phantom model
    // the spawned CLI is never pointed at.
    let models = config.bedrock ? bedrockModelCatalog() : STATIC_CLAUDE_MODELS;
    /** The list came from an account that may not be a chat's: read again once the login shell has been read. */
    let provisional = false;
    /** The person's own names: Claude's short names and the model their Claude settings name. */
    const ownClaudeName = (model: string) => claudeShortName(model)
      || (model === models.default && OFFICIAL_CLAUDE_ID.test(model) && !STATIC_CLAUDE_MODELS.options.some(option => option.id === model));
    const separatePick = (model: string) => models.options.some(row => row.id === model && row.selectionId && row.selectionId !== model);
    const unsettledPayer = (model: string) => !ownClaudeName(model) && (OFFICIAL_CLAUDE_ID.test(model) || separatePick(model));
    const refreshModels = async (initial = false) => {
      try {
        // Loading the engines never waits for the owner's shell.
        const env = initial ? accountEnvironment() : undefined;
        const account = env && ownerEnvPending() ? { env, unread: true } : await accountOf();
        const catalogEnv: Record<string, string | undefined> = { ...account.env };
        stripRoutingEnv(catalogEnv);
        provisional = account.unread;
        // Local rows only after a Local models test proved /v1/messages (spec E3).
        let resolved = await mergeLocalInject(readClaudeModelCatalog(catalogEnv), catalogEnv, fetch, { driver: DRIVER_KIND });
        // Flux rows are gated on claudeAgent having an implemented surface AND
        // a configured key; the key is read from config/process.env, never
        // from catalogEnv.
        if (config.bedrock) models = bedrockModelCatalog(resolved.options);
        else if (resolved.options.length) {
          // A new sign-in choice must remain distinguishable from a legacy gateway slug after restart.
          for (const row of resolved.options) {
            if (!row.custom && !STATIC_CLAUDE_MODELS.options.some(option => option.id === row.id) && nativeClaudePick(`claude@${row.id}`)) {
              row.selectionId = `claude@${row.id}`;
            }
          }
          if (!initial && !account.unread) {
            const prepare = async () => {
              const env = claudeEnvironment(undefined, accountEnvironment());
              const isolation = process.env.MURAGE_CLOUD_ROLE === "home" ? ["--strict-mcp-config"]
                : ["--no-session-persistence", "--setting-sources", "", ...claudeIsolation(env, probeFolder())];
              return { env: await claudeProbeEnv(env, config.configDir, probeFolder()), isolation };
            };
            const listed = await claudeCatalog(config.cli, prepare);
            resolved = addAdvertisedModels(resolved, listed);
          }
          models = mergeFluxCatalog(initial ? resolved : mergeModelCatalog(models, resolved), DRIVER_KIND);
        }
      } catch {
        // Keep the last usable catalog when settings.json is unreadable.
      }
    };
    accountEnvironment(); // a named account whose folder is not available fails the load here, not at its first turn
    await refreshModels(true);
    if (provisional) void ownerEnvOnce().then(() => refreshModels());
    const answerTransport = new RequestTransport();
    const listeners = new Set<RuntimeEventListener>();
    // one active turn per thread; a second send while busy is a caller bug
    interface ActiveTurn {
      stop: () => void;
      turnId: string;
      broker?: Awaited<ReturnType<typeof createPermissionBroker>>;
      /** Murage asked this turn to stop (interruptTurn/resetSession/stopAll). */
      stopRequested: () => boolean;
      /** Resolves when the turn is over here: its child closed (or a retry
       * backoff was cancelled) and the thread is free for the next send. */
      closed: Promise<void>;
      close: () => void;
    }
    const active = new Map<string, ActiveTurn>();
    const activeTurn = (turnId: string, broker: ActiveTurn["broker"], stop: () => void, stopRequested: () => boolean): ActiveTurn => {
      let close = () => {};
      const closed = new Promise<void>((resolve) => { close = resolve; });
      return { stop, turnId, broker, stopRequested, closed, close };
    };
    /** The thread's turn is over: forget it and release anyone waiting behind its Stop. */
    const forgetActive = (threadId: string) => {
      const entry = active.get(threadId);
      if (!entry) return;
      active.delete(threadId);
      entry.close();
    };

    // One live CLI process per thread, kept across turns. Under
    // --input-format stream-json the CLI settles a turn with `result` while
    // stdin stays open, takes the next user message on the same stdin as a
    // new turn, and folds a message that arrives MID-turn into the running
    // one before its next model call (verified against 2.1.221 — that fold
    // is what "steer" is). So a session is spawned once, reused while its
    // spawn contract (args, MCP config, cwd, model) is unchanged, closed
    // after SESSION_IDLE_MS of quiet, and resumed by --resume when needed.
    /** One user turn on a session. `sawStreamDelta` is UI de-dup state only
     * and resets after each completed assistant block. `boundary` is the
     * monotonic accepted/output record that the retry guard reads (A1, U-17). */
    interface SessionTurn {
      /** The turn's ONE fenced refusal (RefusalOwner), claimed by the first site that classifies it. */
      fenced?: FencedRefusal;
      /** H129 (7): every turn has its list, so refusalFor joins the turn refusal's teardown and the driver's closes join it (no-void-refusal). */
      teardowns: Promise<unknown>[];
      /** N5: settles THIS captured turn as memory-refused (once; P1: a later `result` or exit finds it settled). Never a lookup. */
      settleFenced?: () => Promise<void>;
      /** Set by the prompt's actual native write acknowledgement, per turn. */
      promptSent?: boolean;
      permissionNow?: SendTurnInput["permissionNow"];
      /** This turn's own project posture: a retained process and its broker outlive the turn that started them. */
      askEveryChange?: SendTurnInput["askEveryChange"];
      projectFolderGrant?: SendTurnInput["projectFolderGrant"];
      releaseBinding?: SendTurnInput["releaseBinding"];
      sourceContext?: SendTurnInput["sourceContext"];
      turnId: string;
      settled: boolean;
      sawStreamDelta: boolean;
      /** The streamed text of the block the CLI has not completed yet: saved when the process ends before its reply. */
      openText?: string;
      /** Set once this turn's prompt is written: what its first token is timed against. */
      timing?: { dispatchAt: number; process: ReuseProcess; sealed: boolean; resumed: boolean; background: boolean; gateMs: number; writtenMs: number; reported?: boolean };
      authFailed?: boolean;
      /** M9: this turn ended on a Bedrock owner row (section 4); it never reaches claudeAuthFailure */
      bedrockFailed?: boolean;
      fluxDecision?: Decision;
      /** the CLI is too old for the model (claudeVersionTooOld) */
      updateRequired?: boolean;
      boundary: AttemptBoundary;
      /** this turn's own user-message write; null until it is attempted */
      submission: Promise<boolean> | null;
      /** Set when Murage stopped this turn (interruptTurn, resetSession,
       * stopAll). Its process exit is then a cancellation, not a crash. */
      stopRequested?: boolean;
      /** One of Claude Code's own "/" commands. A local one (/context,
       * /cost) answers only in `result.result`, with no assistant message,
       * so that text is shown when the turn produced none of its own. */
      engineCommand?: boolean;
      answered?: boolean;
      unattendedAskNote?: boolean;
      /** The engine's background sub agents for this turn (see handleLine). */
      bg?: BackgroundState;
      helperReads?: HelperReadEvidence;
      steerEverWaited?: true;
      bgEverHeld?: true;
      /** 1.0.21 group B: the owner was told once this turn that one engine line was fitted (cut to the string limit). */
      lineFitNoticed?: true;
      /** A continuation of an EARLIER turn (a background task's notice, then
       * the model's follow-up) is playing out on this process. Its frames
       * belong to that turn and are dropped until its own result closes it. */
      lateContinuation?: boolean;
      /** A notice for a task this turn does not own arrived: the process
       * carried earlier work into this turn, so it is not kept after it. */
      foreignNotice?: boolean;
      /** Required MCP servers (connected apps, memory, bot messaging) that were
       * still not connected when this turn's prompt was written, by plain name.
       * Reported on turn.completed so a routine run does not read "Completed". */
      toolsUnavailable?: string[];
      /** "unknown": the CLI could not say whether they were up (see GateOutcome). */
      mcpReadiness?: "unknown";
      /** When each steer the CLI may not have read yet was written. The CLI
       * reads queued input only after a tool result, before its next model
       * call; a tool result drops the steers written well before it. Input
       * that arrives during the final answer is run as a turn of its own
       * right after `result` (steerFollowUp): every message queued by then is
       * joined into that one follow-up turn (probed on 2.1.309). */
      unreadSteers?: Array<{ at: number; seq: number; id?: string }>;
      /** 7A-DF D2: sequence stamp of the latest follow-up `init` or tool result (a counter, not a clock: a steer and a read can share a millisecond). A steer written after it (and still stamped at settle) may be unread. */
      lastReadSeq?: number;
      /** A result arrived while a steer may still be unread: the turn waits
       * briefly for the CLI's own follow-up turn, whose frames are this one's. */
      steerFollowUp?: { timer: ReturnType<typeof setTimeout>; finish: () => void; usage: { input: number; output: number; cachedInput: number }; total: number | null };
      /** token totals of results that did not settle the turn (steer follow-ups) */
      carriedUsage?: { input: number; output: number; cachedInput: number };
      /** the CLI's running cost total from the last result that did not settle the turn */
      carriedTotal?: number | null;
    }
    interface BackgroundState {
      tracker: SubtaskTracker;
      background: Set<string>;
      /** ids of agent tasks the engine still runs in the background */
      open: Set<string>;
      /** a result arrived while `open` was not empty: the turn is held */
      waiting: boolean;
      cap?: ReturnType<typeof setTimeout>;
      /** token totals of results that did not settle the turn */
      usage: { input: number; output: number; cachedInput: number };
    }
    interface Session {
      /** The words written to this engine are not the owner's (outsider-turn.ts); follow-ups carry no turn of their own. */
      outsideWords: boolean;
      requestUrl: string | undefined;
      /** L2W #6670 (3): this engine's idle-compact inputs, read again before it is ever parked idle (armIdle). */
      idleCompact?: ClaudeIdleCompactInputs;
      child: ReturnType<typeof spawnCli>;
      stdinGate?: ClaudeStdinGate;
      relay?: CliMountRelay;
      s2Eligible?: boolean;
      s2ReplacementAdmitted?: boolean;
      used: boolean;
      broker?: Awaited<ReturnType<typeof createPermissionBroker>>;
      mcpConfigPath: string | null;
      systemPromptPath: string | null;
      /** the spawn contract — a different one means a fresh process */
      warm: WarmKey;
      /** The guard this process's environment names: armed again for every turn it serves, dropped when it ends. null: that guard
       * had already ended when the process started. */
      wipeGuard?: KeptGuard | null;
      /** This process's own credential file (0600, own 0700 dir). Written at
       * each turn's start, emptied at its settle, unlinked on recycle/exit. */
      cred: TurnCredentialStore | null;
      /** Descendants the engine started on its own (MCP servers): an async
       * probe started while the CLI's `init` message is handled, limited to
       * processes that had started by that moment; anything beyond them at
       * settle is background work. undefined until init; resolves null when
       * the probe failed or timed out (the settle check then recycles). */
      childBaseline?: Promise<Set<number> | null>;
      /** `init` has been handled (and the baseline probe started). */
      initHandled?: boolean;
      /** The CLI has written its first stdout frame: it is up and has read its start files. */
      startConfirmed?: boolean;
      /** A prewarm's startup bound; cancelled on confirmation and on close. */
      startupTimer?: ReturnType<typeof setTimeout> | null;
      /** Steers that arrived before `init` was handled; written once it is. */
      queuedSteers?: Array<{ turn: SessionTurn; text: string; beforeWrite?: () => void; interjectionId?: string; resolve: (written: boolean) => void }>;
      /** Which turn started each background task the CLI reported, so a frame
       * about a task is only ever attached to the turn that owns it. */
      taskOwner?: Map<string, string>;
      /** The settle-time process-tree probe; a next dispatch waits for it. */
      settleCheck?: Promise<void> | null;
      /** the CLI's session id from `init`, what --resume takes later */
      sessionId: string | null;
      /** the running turn, or null between turns */
      turn: SessionTurn | null;
      idleTimer: ReturnType<typeof setTimeout> | null;
      closing: boolean;
      /** the process's stderr, kept from its start and redacted whole before any cut */
      stderr: EngineStderrCapture;
      /** The CLI's running total that the next turn's cost is measured from
       * (see turnCostFromRunningTotal): what --resume restored until the
       * first turn settles, then the last settled turn's total_cost_usd.
       * undefined until the first result; null when the start is unknown. */
      costTotal: number | null | undefined;
      finishClose?: () => Promise<void>;
      /** N2: this process's ONE stop verdict (first call wins): true once its tree is confirmed gone, false when it is quarantined
       * unconfirmed. A false verdict never flips; a later confirmation is the refusal's `late` (watchLateStop). */
      closedResult: Promise<boolean>;
      closedIs: (stopped: boolean) => void;
      /** N5: the launch's settle, bound to a CAPTURED turn (set at launch; every turn of this process gets its settleFenced from it). */
      settleTurnFenced?: (turn: SessionTurn) => Promise<void>;
      /** CL1-S2-OWNER (Fl#12): the S2 submission in its barrier (kept.turn is null until the release) owns a fenced broker reply. */
      s2Owner?: S2BarrierOwner;
      /** Started on intent and not yet taken by a turn. */
      spare?: SpareHandle;
      /** Custom servers seen failed on this kept process, with the kept turns in a row. */
      failedOnKept?: Map<string, number>;
      /** Why this process ends at its next settle, when the turn itself is fine. */
      recycleAtSettle?: string;
      /** A confirmation already proved this process tree stopped: finishClose
       * must not run another one that could disagree and quarantine it again. */
      stopProven?: boolean;
      /** Quarantine this process (tree not confirmed stopped) and settle its
       * open turn, so the turn is never left busy behind it. */
      quarantine?: () => void;
      /** Claude Code's "/" commands. `init` names them (`slash_commands`,
       * and `terminal_slash_commands` for the ones bound to a terminal
       * screen); the `initialize` control response describes them. Either
       * can arrive first, so both are kept and the list is re-reported when
       * it changes. */
      commands?: {
        requestId: string;
        names?: unknown[];
        terminalOnly?: string[];
        details?: Map<string, { description?: unknown; argumentHint?: unknown }>;
        reported?: string;
      };
      /** Our own control requests (`mcp_status`, `mcp_reconnect`) waiting for
       * the CLI's control_response, by request id. */
      control?: Map<string, (response: any) => void>;
      /** MCP elicitations the CLI asked US (control_request `elicitation`) that
       * wait for the owner's card, by the CLI's request id. Each ends exactly
       * once: answered, declined, cancelled, or withdrawn by the CLI. */
      elicitations?: Map<string, ElicitEnd>;
      bashHooks?: Map<string, AbortController>;
      /** Calls that got a "no" (an ask, the wipe check), by tool_use id, until their result arrives. */
      refusedCalls?: Set<string>;
      /** The CLI build this process runs (claudeExecutableIdentity): what
       * `mcp_status` support is remembered under. */
      cliIdentity?: string;
      /** Spawned with the CLI's own first-prompt hold off (claudeMcpStartupEnv):
       * a process of a build later learned not to answer `mcp_status` has no
       * hold at all, so it is replaced, not kept. */
      startupHoldOff?: boolean;
    }
    const sessions = new Map<string, Session>();
    const unownedRelays = new Map<string, Set<CliMountRelay>>();
    const retainUnstoppedRelay = (threadId: string, pending: CliMountRelay) => {
      const held = unownedRelays.get(threadId) ?? new Set<CliMountRelay>();
      held.add(pending);
      unownedRelays.set(threadId, held);
      // The relay's bot hold can lift before its descendants are proven gone.
      void pending.stopped.then(() => {
        held.delete(pending);
        if (!held.size) unownedRelays.delete(threadId);
      });
    };
    // q1024-memtruth row 4: threads whose CLI compacted its context (compact_boundary) are marked on disk (compaction-marks.ts); the next
    // prompt is told to recover details through lookup, and the mark goes only when the turn that carried it settles ok with no newer one
    /** row 4: the compaction mark each turn's prompt carried, by turn id (settle reads it once the prompt was written) */
    const recoveryCarried = new Map<string, string>();
    // Proof belongs to the exact provider turn. Resolved entries
    // retain a small result, never a current-thread lookup or a live child.
    // `child`: the proof watches a child of this turn (turnChildTracked); a
    // setup Stop with no session reached none.
    // A proof refused for room leaves its turn unknown, held as a child (TurnStopProofs).
    type ClaudeTurnProof = TurnStopProof & { promise: Promise<ProviderStopResult>; confirmed?: true };
    const stopProofs = new TurnStopProofs<ClaudeTurnProof>();
    /** A first launch's setup, by turn, until its dispatch ends (MAIN Q1=B, 11-17). `ended` is true only
     * when the dispatch ended on the Stop before anything launched; `mcp` once an MCP relay of the turn
     * was starting (or a warm-up launched), which a setup Stop cannot prove closed. */
    const setupEnds = new Map<string, { mcp: boolean; ended: Promise<boolean>; end: (nothingLaunched: boolean) => void }>();
    const launchRelays = new Map<string, CliMountRelay>();
    /** A Stop that reached a setup with no child of any kind confirms once that setup ended StoppedBeforeLaunch
     * (MAIN Q1=B). Anything else, or no end within the caller deadline, stays unconfirmed. */
    const setupStopResult = (threadId: string, turnId: string): Promise<ProviderStopResult> => {
      const setup = setupEnds.get(turnId);
      const unconfirmed: ProviderStopResult = { closeConfirmed: false, reason: "stop-failed" };
      if (!setup || prewarming.has(threadId)) return Promise.resolve(unconfirmed); // an intent warm may be starting a child
      let timer: ReturnType<typeof setTimeout> | undefined;
      return Promise.race([
        setup.ended.then((nothing): ProviderStopResult => nothing && !setup.mcp ? { closeConfirmed: true } : unconfirmed),
        new Promise<ProviderStopResult>(resolve => { timer = setTimeout(() => resolve(unconfirmed), CLI_CALLER_DEADLINE_MS); timer.unref?.(); }),
      ]).finally(() => clearTimeout(timer));
    };
    const rememberStopProof = (threadId: string, turnId: string, targets: readonly Session[], setupPending: boolean) => {
      if (stopProofs.has(turnId)) return;
      if (!stopProofs.admit(threadId, turnId)) return; // missing proof remains unconfirmed, never a grant
      const relay = launchRelays.get(turnId);
      const setupResult = setupPending && !relay ? setupStopResult(threadId, turnId) : undefined;
      const setup = setupResult && !prewarming.has(threadId) ? setupEnds.get(turnId) : undefined;
      const closes = targets.map(target => target.relay ? target.relay.stopped : cliTreeStoppedSignal(target.child));
      if (relay) closes.push(relay.stopped);
      const closed = closes.length ? Promise.all(closes).then(() => {})
        : setup ? setup.ended.then(nothing => {
          if (nothing && !setup.mcp) return;
          return new Promise<void>(() => {});
        }) : new Promise<void>(() => {});
      const proof: ClaudeTurnProof = { threadId, pending: true, child: closes.length > 0 || setup?.mcp === true, closed, promise: Promise.resolve<ProviderStopResult>({ closeConfirmed: false, reason: "stop-failed" }) };
      stopProofs.set(turnId, proof);
      if (setup || relay) void closed.then(() => { proof.confirmed = true; });
      const wait = targets.map(async target => {
        try {
          return target.relay ? await target.relay.finish(target.child)
            : await awaitCliTreeStopped(target.child, undefined, CLI_CALLER_DEADLINE_MS);
        } catch { return false; }
      });
      if (relay) wait.push(relay.finish());
      proof.promise = (setupResult ?? Promise.all(wait)
        .then((results): ProviderStopResult => results.every(Boolean) ? { closeConfirmed: true } : { closeConfirmed: false, reason: "timeout" }))
      .then(result => {
        proof.pending = false;
        proof.promise = Promise.resolve(result);
        return result;
      });
    };
    const exactStopResult = async (proof: ClaudeTurnProof): Promise<ProviderStopResult> => {
      const result = await proof.promise;
      return proof.confirmed ? { closeConfirmed: true } : result;
    };
    /** A completed turn releases its exact lease. A proven idle retained
     * process is detached from that turn; a retiring process must really close.
     * Install before publishing completion so synchronous durable listeners
     * can capture both the bounded result and its later confirmation. */
    const rememberCompletionProof = (threadId: string, turnId: string, session: Session,
      settleCheck: Promise<unknown> | null | undefined, retirement?: () => Promise<void>) => {
      if (stopProofs.has(turnId)) return;
      if (!stopProofs.admit(threadId, turnId)) return;
      // The microtask starts only after the completion's synchronous listeners.
      const result = Promise.resolve().then(async (): Promise<ProviderStopResult> => {
        try {
          await retirement?.();
          await settleCheck;
          if (!session.closing && session.child.exitCode === null && session.child.signalCode === null)
            return { closeConfirmed: true }; // the settled generation is detached, not the retained child
          const stopped = session.relay ? await session.relay.finish(session.child)
            : await awaitCliTreeStopped(session.child, undefined, CLI_CALLER_DEADLINE_MS);
          return stopped ? { closeConfirmed: true } : { closeConfirmed: false, reason: "timeout" };
        } catch { return { closeConfirmed: false, reason: "stop-failed" }; }
      });
      const closed = result.then(async value => {
        if (!value.closeConfirmed)
          await (session.relay ? session.relay.stopped : cliTreeStoppedSignal(session.child));
      });
      const proof: ClaudeTurnProof = { threadId, pending: true, child: true, promise: result, closed };
      stopProofs.set(turnId, proof);
      void result.then(() => { proof.pending = false; });
    };
    /** Sessions that were closed or replaced and whose process is not yet
     * CONFIRMED stopped, with the thread each belongs to. `sessions` forgets a
     * session the moment a replacement takes its slot; this registry does not,
     * so Stop, reset and dispose still reach a predecessor whose shutdown is
     * pending or failed, and can report that it could not be stopped. */
    const retiring = new Map<Session, string>();
    /** The same registry indexed by thread, so per-thread lookups on release do
     * not scan every retiring session. Only retire/unretire touch either. */
    const retiringByThread = new Map<string, Set<Session>>();
    const retire = (session: Session, threadId: string) => {
      const before = retiring.get(session);
      if (before !== undefined && before !== threadId) retiringByThread.get(before)?.delete(session);
      retiring.set(session, threadId);
      let set = retiringByThread.get(threadId);
      if (!set) retiringByThread.set(threadId, set = new Set());
      set.add(session);
    };
    const unretire = (session: Session) => {
      const owner = retiring.get(session);
      if (owner === undefined) return;
      retiring.delete(session);
      const set = retiringByThread.get(owner);
      set?.delete(session);
      if (set && set.size === 0) retiringByThread.delete(owner);
    };
    /** Threads whose reset could not confirm the old process tree stopped. The
     * slot stays held: the next turn waits briefly for the confirmation and
     * otherwise fails retryably, never running beside a live old tree. */
    const resetBlocked = new Map<string, Session>();
    /** A reset in progress on a thread: installed synchronously, before the
     * reset's first await, and held until it finishes. A send or prewarm waits
     * for it and rechecks ownership right before it launches or writes, so
     * nothing starts beside the tree being reset. */
    const resetBarriers = new Map<string, Promise<void>>();
    /** Quarantine is about the PROCESS tree; the turn is a separate matter. A
     * turn always settles, even when its old tree is not confirmed stopped; a
     * quarantined thread then refuses a new launch until a later confirmation
     * succeeds, and the person gets the retryable CLAUDE_SESSION_NOT_STOPPED. */
    const NOT_STOPPED_MESSAGE = "CLAUDE_SESSION_NOT_STOPPED: the earlier Claude process for this thread could not be confirmed stopped yet; retry shortly";
    const configuredIdleMinimum = Number(process.env.MURAGE_CLAUDE_SESSION_IDLE_MIN_MS);
    const sessionIdleMinimum = Number.isFinite(configuredIdleMinimum) && configuredIdleMinimum > 0
      ? configuredIdleMinimum
      : 10_000;
    const SESSION_IDLE_MS = Math.max(sessionIdleMinimum, boundedEnvMs(process.env.MURAGE_CLAUDE_SESSION_IDLE_MS, 15 * 60_000));
    /** How long a reset lets the old CLI exit on stdin EOF before killing its tree. */
    const CLAUDE_RESET_GRACE_MS = 1_500;
    /** How long a reset waits for the killed tree's confirmation before going on without it. */
    const CLAUDE_RESET_KILL_WAIT_MS = 2_000;
    /** How long a turn on a reset-blocked thread waits for the old tree's confirmation. */
    const CLAUDE_RESET_BLOCK_WAIT_MS = 3_000;
    /** How long a launch that finds the thread quarantined waits for it to
     * clear (revalidating ownership after) before the retryable refusal. */
    const CLAUDE_LAUNCH_CLEAR_WAIT_MS = 3_000;

    const backgroundCapMs = backgroundWaitCapMs(config.backgroundTaskCapMs);
    const backgroundOf = (t: SessionTurn): BackgroundState =>
      (t.bg ??= { tracker: new SubtaskTracker(), background: new Set(), open: new Set(), waiting: false, usage: { input: 0, output: 0, cachedInput: 0 } });
    /** Only sub agents hold a turn open. A background shell command (a dev
     * server) can run for hours and raises no asks of its own. */
    const isAgentTask = (taskType: unknown, subagentType: unknown) =>
      (typeof taskType === "string" && taskType.endsWith("_agent")) || typeof subagentType === "string";

    /** A replaced engine and all it started are gone: true only on proof. One without a relay first gets the moment its closed stdin gives it. */
    const engineGone = async (session: Session): Promise<boolean> => {
      if (session.relay) return session.relay.finish(session.child);
      await childExited(session.child, 5_000);
      return awaitCliTreeStopped(session.child, undefined, CLI_CALLER_DEADLINE_MS);
    };
    const stopSession = (session: Session) => {
      warmPool.release(session);
      session.relay?.retire();
      killCliTree(session.child);
      const confirmed = session.relay ? session.relay.finish(session.child) : awaitCliTreeStopped(session.child, undefined, CLI_CALLER_DEADLINE_MS);
      void confirmed.then((stopped) => {
        if (stopped) void session.finishClose?.();
        // Termination failed and the root's close may never arrive: do not rely
        // on the child's close handler to settle the turn.
        else { session.quarantine?.(); watchLateStop(session); }
      });
    };
    /** `detail` goes on the log line only (fixed words): the route of a reset, the name of a refusal. */
    const closeSession = (threadId: string, why: string, detail?: string) => {
      const s = sessions.get(threadId);
      if (!s || s.closing) return;
      s.closing = true;
      reuseStats.closed(why);
      s.spare?.lost(why === "idle" || why === "activity window" || why === "prewarm unused" ? "no-send" : why);
      endElicitations(s, "system");
      warmPool.release(s);
      retire(s, threadId);
      if (s.idleTimer) clearTimeout(s.idleTimer);
      s.idleTimer = null;
      if (s.startupTimer) clearTimeout(s.startupTimer);
      s.startupTimer = null;
      // Broker ownership belongs to this session. Detach and close it now,
      // before a replacement can bind the same per-thread socket; the old
      // child's later close event must never unlink a new broker.
      const broker = s.broker;
      s.broker = undefined;
      broker?.close();
      // the process is going away: its credential file goes with it
      if (s.relay) { s.relay.retire(); void s.relay.finish(s.child); }
      else s.cred?.dispose();
      appendNative(threadId, { dir: "out", source: "claude.session", msg: { close: why } });
      // The reason a warm process was not kept, where diagnostics can see it.
      console.info(`claude close thread=${threadId} reason=${why}${detail ? ` ${detail}` : ""}`);
      // stdin EOF is the CLI's exit signal; give it a moment, then insist
      try {
        cliStdinEnd(s);
      } catch {}
      const kill = setTimeout(() => {
        stopSession(s);
      }, 5_000);
      kill.unref?.();
    };
    /** Kill and confirm every retiring session (of one thread, or all); the
     * number that could NOT be confirmed stopped stay registered. */
    const stopRetiring = async (threadId?: string): Promise<number> => {
      const targets = threadId === undefined ? [...retiring.keys()] : [...(retiringByThread.get(threadId) ?? [])];
      const confirmed = await Promise.all(targets.map(async (session) => {
        killCliTree(session.child);
        const stopped = await awaitCliTreeStopped(session.child, undefined, CLI_CALLER_DEADLINE_MS);
        if (stopped && !session.relay) {
          session.closedIs(true);
          unretire(session);
          void session.finishClose?.();
        } else watchLateStop(session);
        return stopped;
      }));
      return confirmed.filter((stopped) => !stopped).length;
    };
    /** N1 (nativecrash r4): retire the CAPTURED session now and confirm it gone. Joins a close already in flight (closeSession is a no-op
     * on a closing session) but never waits out its 5 s stdin-EOF grace: the tree is killed and confirmed here, as stopRetiring does. */
    const retireSession = async (s: Session, threadId: string, why: string, detail?: string): Promise<CloseResult> => {
      if (sessions.get(threadId) === s) closeSession(threadId, why, detail);
      killCliTree(s.child);
      const stopped = await (s.relay ? s.relay.finish(s.child) : awaitCliTreeStopped(s.child, undefined, CLI_CALLER_DEADLINE_MS));
      if (stopped) { s.closedIs(true); unretire(s); void s.finishClose?.(); } else { s.quarantine?.(); s.closedIs(false); void watchLateStop(s, threadId); }
      return await s.closedResult ? { confirmed: true } : { confirmed: false, reason: "timeout" };
    };
    /** The refusal's close part: retire the captured session; an unconfirmed stop stays unconfirmed and its later proof is R.late (lifts the lease's thread block). */
    const retireClose = (R: FencedRefusal, s: Session, threadId: string, why: string, detail?: string): ConfirmedClose => async () => {
      const result = await retireSession(s, threadId, why, detail);
      if (!result.confirmed) void watchLateStop(s, threadId).then(() => R.confirmedLate());
      return result;
    };
    /** CLSUB: a fenced refusal at a prompt-submission site is ONE record (kind submission); the driver-claimed close retires the CAPTURED
     * session and confirms it gone (no lookup, no 5 s EOF grace). target null = no process of this submission to retire (the lease closes it). */
    const refuseSubmission = async (error: unknown, site: string, threadId: string, turn: { releaseBinding?: unknown }, target: Session | null): Promise<boolean> => {
      const R = refusalFor(error, site, { engine: DRIVER_KIND, threadId, binding: turn.releaseBinding as never, kind: "submission", target: target ?? null });
      if (R?.closer === "driver" && target) { await R.close(composeClose(null, retireClose(R, target, threadId, "submission refused", refusalName(error)))); return true; }
      return false;
    };
    /** The thread has no older process left unconfirmed: lift the quarantine,
     * or hand it to the next predecessor still retiring. */
    const refreshBlocked = (threadId: string, gone: Session) => {
      if (resetBlocked.get(threadId) !== gone) return;
      let next: Session | undefined;
      for (const s of retiringByThread.get(threadId) ?? []) if (s !== gone) { next = s; break; }
      if (next) resetBlocked.set(threadId, next); else resetBlocked.delete(threadId);
    };
    /** A quarantined session is released whenever its stop is finally confirmed,
     * however late (past any caller deadline or the pending-attempt cache): the
     * durable success signal IS the proof, so the slot is freed and the quarantine
     * lifted with no second confirmation that could disagree, and no manual Retry. */
    const lateStopWatch = new WeakMap<Session, Promise<void>>();
    const watchLateStop = (session: Session, ownerThread?: string): Promise<void> => {
      const existing = lateStopWatch.get(session);
      if (existing) return existing; // ONE subscription per session, however many attempts fail
      const release = async (delayMs: number): Promise<void> => {
        const threadId = retiring.get(session) ?? ownerThread;
        if (threadId === undefined) return;
        try { await releaseResetSlot(threadId, session, true); }
        catch {
          // Only a real timer with backoff may retry, never the microtask queue.
          if (delayMs > 4_000) return;
          const timer = setTimeout(() => { void release(delayMs * 2); }, delayMs);
          timer.unref?.();
        }
      };
      const watch = (session.relay ? session.relay.stopped : cliTreeStoppedSignal(session.child)).then(() => release(250));
      lateStopWatch.set(session, watch);
      return watch;
    };
    /** The old tree is confirmed gone: free the thread's slot. */
    const releaseResetSlot = async (threadId: string, session: Session, proven = false) => {
      if (proven) session.stopProven = true;
      unretire(session);
      refreshBlocked(threadId, session);
      if (sessions.get(threadId) === session) sessions.delete(threadId);
      await session.finishClose?.();
    };
    /** Confirm (killing outright) EVERY process of the thread that is retiring
     * or quarantined, not just the current one: the 1.0.1 guarantee that a
     * thread never launches beside an older tree. Returns those that could not
     * be confirmed within the cap; the thread then stays quarantined.
     * MAIN :30807: `admit` (a successor's launch fence, never a Stop or reset) clears a relay session once its engine tree is
     * confirmed: its still-held connector stays in the bot hold (cli-mount-relay.ts #skipHeldMount), and the session stays
     * retiring, so Stop and reset still require the whole tree. */
    const confirmThreadStopped = async (threadId: string, capMs: number, extra?: Session, admit = false): Promise<Session[]> => {
      const targets = new Set<Session>();
      for (const s of retiringByThread.get(threadId) ?? []) targets.add(s);
      const blocked = resetBlocked.get(threadId);
      if (blocked) targets.add(blocked);
      if (extra) targets.add(extra);
      const left: Session[] = [];
      const engineGone = new Set<Session>();
      await Promise.all([...targets].map(async (target) => {
        const relayStopped = target.relay ? target.relay.finish(target.child) : forceCliTreeStopped(target.child);
        const stoppedP = admit && target.relay
          ? awaitCliTreeStopped(target.child, undefined, capMs).then((engine) => { if (!engine) return relayStopped; engineGone.add(target); return true; })
          : relayStopped;
        // The slot is freed the moment the stop is confirmed (even after the
        // cap); finishing the old session's close is awaited only briefly, so a
        // slow close can never turn a confirmed stop into "unconfirmed".
        // A confirmation after the cap still frees the slot (durable signal).
        const released = watchLateStop(target, threadId);
        let timer: NodeJS.Timeout | undefined;
        const ok = await Promise.race([stoppedP, new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), capMs); })]).finally(() => clearTimeout(timer));
        if (ok && !engineGone.has(target)) {
          let settleTimer: NodeJS.Timeout | undefined;
          await Promise.race([released, new Promise<void>((resolve) => { settleTimer = setTimeout(resolve, 500); })]).finally(() => clearTimeout(settleTimer));
        }
        if (!ok) left.push(target);
      }));
      // A target whose stop was confirmed after its own cap (while another was
      // still pending) was already released from proof: it must not be
      // re-registered, so drop proven targets before failing or quarantining.
      const stillLeft = left.filter((s) => !s.stopProven && !engineGone.has(s) && (s.relay || !cliTreeConfirmedStopped(s.child)));
      if (stillLeft.length) { retire(stillLeft[0], threadId); resetBlocked.set(threadId, stillLeft[0]); }
      return stillLeft;
    };
    /** A reset left this thread blocked: wait for the old trees' confirmation
     * (killing them again outright), retrying with a fresh attempt while the
     * budget lasts, else say so retryably. */
    const awaitResetUnblocked = async (threadId: string, budgetMs = CLAUDE_RESET_BLOCK_WAIT_MS) => {
      const deadline = Date.now() + budgetMs;
      for (;;) {
        if (!resetBlocked.has(threadId)) return true as const;
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw new Error(NOT_STOPPED_MESSAGE);
        const left = await confirmThreadStopped(threadId, remaining, undefined, true);
        if (!left.length) { resetBlocked.delete(threadId); return true as const; }
        if (deadline - Date.now() <= 0) throw new Error(NOT_STOPPED_MESSAGE);
        await new Promise<void>((resolve) => { const t = setTimeout(resolve, Math.min(250, Math.max(0, deadline - Date.now()))); t.unref?.(); });
      }
    };
    /** MAIN-RULING :30838: a send that retired this thread's kept relay CLI and could not confirm it goes on to launch only through
     * the launch admission (admit=true: the engine tree confirmed, a held connector left to the relay hold). Still unconfirmed after
     * the bound, the send is refused with the retryable NOT_STOPPED for every audience and the thread stays quarantined. A Stop ends
     * the wait at once. */
    const admitAfterRetire = async (threadId: string, session: Session, ctl: { stopped: Promise<void>; entry: GateEntry }) => {
      retire(session, threadId);
      if (!resetBlocked.has(threadId)) resetBlocked.set(threadId, session);
      const cleared = awaitResetUnblocked(threadId, CLAUDE_LAUNCH_CLEAR_WAIT_MS);
      cleared.catch(() => {});
      // Only the reset wait resolves true (positive engine proof); a Stop or a timeout never admits this idle replacement past a late
      // whole-relay verdict.
      const proven = await stopGate.step(ctl.entry, Promise.race([cleared, ctl.stopped]));
      if (proven === true && session.s2Eligible && !session.turn) session.s2ReplacementAdmitted = true;
    };
    const requireRetiredStopped = async (threadId?: string) => {
      const failed = await stopRetiring(threadId);
      // Stop, stopAll and dispose only, never a send: W3 (no "not sent"), not the CLAUDE_SESSION_NOT_STOPPED send refusal.
      if (failed) throw new Error(engineNotClosedSentence(ENGINE));
    };
    /** > 0 while Murage removes a deleted conversation from the engine's files: no idle process is kept or warmed (holdIdle). */
    let idleHeld = 0;
    const armIdle = (threadId: string, hold = false) => {
      const s = sessions.get(threadId);
      if (!s || s.turn || s.closing || s.child.exitCode !== null || !!s.child.signalCode) return;
      if (idleHeld > 0) { closeSession(threadId, "deletion-hold"); return; }
      // L2W #6670 (3): an engine whose owner settings turn on idle compaction is single-use; the files are read again here
      // (a settings edit during the turn counts), and an unreadable file counts as set.
      if (s.idleCompact && claudeIdleCompactSetting(s.idleCompact) !== null) {
        closeSession(threadId, "idle-compact-setting");
        return;
      }
      if (s.idleTimer) clearTimeout(s.idleTimer);
      s.idleTimer = setTimeout(() => {
        if (sessions.get(threadId) === s) closeSession(threadId, "idle");
      }, SESSION_IDLE_MS);
      s.idleTimer.unref?.();
      warmPool.release(s);
      void warmPool.markIdle(s, {
        engine: "claude",
        threadId,
        pid: () => s.child.pid,
        spawnedAt: spawnedAtOf(s.child),
        // A hold is the owner's intent, whatever the thread's last turn was: only a
        // settled turn (sendTurn keeps this set current) can be background work.
        background: !hold && backgroundThreads.has(threadId),
        hold,
        confirmClosed: () => retireSession(s, threadId, "stop"),
        close: (reason) => {
          if (sessions.get(threadId) === s) closeSession(threadId, reason);
        },
      });
    };
    /** Writes one user message. With a boundary, the turn's submission state
     * follows the write: in-flight once bytes are handed over, then written or
     * refused when the write reports. A refused write never delivered the
     * trailing newline, so the CLI cannot have read the message whole.
     *
     * `images` makes `content` an array of Anthropic content blocks instead of
     * a bare string — the shape the CLI already reads on this exact stdin path
     * (it counts, compacts and re-sends `{type:"image",source:{type:"base64",
     * media_type,data}}` blocks off a user message's content array). Text
     * first, pictures after, so a prompt that says "the image below" still
     * reads in order. No images means the bare string, byte-for-byte as before:
     * a turn with no attachment must not change shape. */
    const writeUser = (s: Session, threadId: string, text: string, boundary?: AttemptBoundary, images?: SendTurnInput["images"], beforeWrite?: () => void, input?: SendTurnInput,
      submit: (frame: StdinFrame) => void = frame => cliStdinWrite(s, frame.wire, frame.done, frame.release)): Promise<boolean> => {
      if (input) s.outsideWords = outsideWords(input);
      text = input ? turnMentions(input, text) : s.outsideWords ? plainMentions(text) : text;
      const content = images?.length
        ? [
            { type: "text", text },
            ...images.map((image) => ({ type: "image", source: { type: "base64", media_type: image.mimeType, data: image.data } })),
          ]
        : text;
      const promptMsg = { type: "user", message: { role: "user", content } };
      return new Promise((resolve) => {
        try {
          const wire = serializeClaudeInput(promptMsg, beforeWrite);
          let releaseAttempt: number | void;
          let promptReleased=false;
          let promptTurn:SessionTurn|null|undefined;
          const done = (error?: Error | null) => {
            if (error) {
              if (promptReleased) {
                if (boundary && !partialWrites.has(boundary)) input?.attemptNotWritten?.(releaseAttempt);
                else input?.attemptUncertain?.(releaseAttempt);
              }
              if (boundary) failedInFlightWrites.add(boundary);
              return resolve(false);
            }
            boundary?.markWritten();
            if(input){
              input.attemptWritten?.(releaseAttempt);
              if(promptTurn&&s.turn===promptTurn){promptTurn.promptSent=true;if(s.initHandled)flushQueuedSteers(s,threadId);}
            }
            // The engine has the prompt: the memory worker's hold for this turn ends (turn-hold.ts).
            notePromptSent(threadId);
            // The native log is a debugging transcript a person reads and
            // attaches to a bug report. Ten megabytes of base64 per image
            // would bury it and copy the picture somewhere nobody expects it,
            // so the log keeps the shape and drops the bytes.
            appendNative(threadId, { dir: "out", source: "claude.sdk.message", msg: images?.length ? { ...promptMsg, message: { role: "user", content: [{ type: "text", text }, ...images.map((image) => ({ type: "image", source: { type: "base64", media_type: image.mimeType, data: `<${image.data.length} base64 chars elided>` } }))] } } : promptMsg });
            resolve(true);
          };
          const release: StdinFrame["release"] = (write, validate) => {
            if(promptReleased)throw new Error('Claude prompt already released');
            validate();
            promptTurn=s.turn;
            // Commit the send-store release before opening the final byte-fence
            // transaction. A nested savepoint would roll back on a crash after IO.
            if(input){
              try { releaseAttempt=input.beforeSubmit?.();promptReleased=true; }
              catch(error){
                if(boundary)promptSubmissionRefusals.set(boundary,{error});
                if(typeof error==='object'&&error!==null)submissionRefusals.add(error);
                throw error;
              }
            }
            const emit = () => {
              promptReleased=true;
              boundary?.markInFlight(); if (boundary) partialWrites.add(boundary); return write();
            };
            const check=()=>{validate();if(!input)beforeWrite?.();};
            return input ? fencedSubmit(input, emit, wire, check) : emitEngineWire(beforeWrite, wire, emit, check);
          };
          submit({ wire, done, release });
        } catch {
          boundary?.markRefused();
          resolve(false);
        }
      });
    };

    /** A message accepted while a turn waits for a steer's follow-up joins
     * that follow-up: the wait starts over, so its `init` is not missed. */
    const extendSteerHold = (t: SessionTurn) => {
      const held = t.steerFollowUp;
      if (!held) return;
      clearTimeout(held.timer);
      held.timer = setTimeout(held.finish, STEER_FOLLOW_UP_WAIT_MS);
      held.timer.unref?.();
    };

    /** Writes the steers that waited for `init`, each only if its turn is
     * still the live, unstopped one: a Stop or close in between writes nothing. */
    const flushQueuedSteers = (s: Session, threadId: string, written = true) => {
      if(written&&(!s.initHandled||!s.turn?.promptSent))return;
      const queued = s.queuedSteers;
      s.queuedSteers = undefined;
      for (const item of queued ?? []) {
        const live = written && s.turn === item.turn && !item.turn.settled && !item.turn.stopRequested && !s.closing && s.child.exitCode === null && !s.child.signalCode;
        if (!live || !steerFenceHolds(item.beforeWrite, threadId, item.turn, "claude.stdin.warm")) item.resolve(false);
        else {
          (item.turn.unreadSteers ??= []).push({ at: Date.now(), seq: ++steerReadSeq, id: item.interjectionId });
          extendSteerHold(item.turn);
          void writeUser(s, threadId, item.text, undefined, undefined, item.beforeWrite).then(item.resolve);
        }
      }
    };
    /** One control request to the CLI, answered by its control_response (the
     * `response` object: subtype, request_id, response or error), or null when
     * the bound passes, stdin is gone or the process is closing. */
    const controlRequest = (s: Session, threadId: string, request: Record<string, unknown>, timeoutMs: number, ownedId?: string): Promise<any | null> =>
      new Promise((resolve) => {
        if (s.closing || s.child.exitCode !== null || !!s.child.signalCode) return resolve(null);
        const id = ownedId ?? `murage-ctl-${newId()}`;
        const waiters = (s.control ??= new Map());
        const done = (response: any | null) => {
          clearTimeout(timer);
          waiters.delete(id);
          resolve(response);
        };
        const timer = setTimeout(() => done(null), timeoutMs);
        timer.unref?.();
        waiters.set(id, done);
        const message = { type: "control_request", request_id: id, request };
        try {
          cliStdinWrite(s, JSON.stringify(message) + "\n");
          appendNative(threadId, { dir: "out", source: "claude.sdk.message", msg: message });
        } catch {
          done(null);
        }
      });



    /** A new process connects every server again; a kept one holds a failure for good.
     * After FAILED_ON_KEPT_TURNS kept turns in a row with a custom server still failed,
     * the process ends when this turn settles, and the next turn starts that server fresh. */
    const noteFailedOnKept = (s: Session, optional: string[], notConnected: Array<{ name: string; state: string }>) => {
      const counts = (s.failedOnKept ??= new Map());
      for (const name of optional) {
        const state = notConnected.find((entry) => entry.name === name)?.state;
        if (state === "failed") counts.set(name, (counts.get(name) ?? 0) + 1);
        else if (state === undefined) counts.delete(name);
      }
      s.recycleAtSettle = [...counts.values()].some((turns) => turns >= FAILED_ON_KEPT_TURNS) ? "server failed on reuse" : undefined;
    };
    /** Before a turn's prompt is written: wait (bounded) until the CLI reports
     * the turn's required MCP servers connected, reconnect the failed ones
     * (together, under one deadline), and return the plain names of those
     * still missing and what the turn knows. Claude Code connects servers in
     * the background and sends a prompt without the ones still pending (see
     * mcp-readiness.ts). A chip shows the wait once it is long enough to
     * notice: `chipTurn` gives the turn to show it on (a kept process starts
     * its turn then), or null where there is none. */
    /** `loading`: optional servers still connecting when the gate ended. The turn is not held for them; the bot is told once. */
    interface GateOutcome { approvalsRecovered?: boolean; approvalsMissing?: boolean; missing: string[]; readiness: McpReadiness; required: string[]; loading: string[] }
    const gateMcpServers = async (s: Session, threadId: string, servers: string[], chipTurn: () => string | null, stopped: () => boolean, kept = false): Promise<GateOutcome> => {
      const plan = splitMcpServers(servers);
      const requiredLabels = unavailableLabels(plan.required);
      if (!plan.required.length && !plan.optional.length) return { missing: [], readiness: "ready", required: requiredLabels, loading: [] };
      const identity = s.cliIdentity ?? "";
      let chipId: string | null = null;
      let chipTurnId: string | null = null;
      const outcome = await awaitRequiredMcp(plan, {
        status: async (ms): Promise<McpStatusAnswer> => {
          // A build known not to answer is not asked: it costs nothing per turn.
          if (claudeMcpStatusSupport.get(identity) === "unsupported") return "unsupported";
          const answer = await controlRequest(s, threadId, { subtype: "mcp_status" }, ms);
          if (answer?.subtype === "success") {
            // An answer that names none of the mounted servers cannot say
            // whether they are up: the same as no per-server status at all.
            const states = parseMcpStatus(answer.response);
            return states && servers.some((name) => states.has(name)) ? states : "unsupported";
          }
          if (answer?.subtype === "error" && isUnsupportedAnswer(answer.error)) return "unsupported";
          return null;
        },
        // The CLI answers a reconnect when it ends, and ends it at its own
        // MCP_TIMEOUT; ours ends at the turn's recovery deadline.
        reconnect: async (name, ms) => { await controlRequest(s, threadId, { subtype: "mcp_reconnect", serverName: name }, ms); },
        stopped: () => stopped() || s.closing || s.child.exitCode !== null || !!s.child.signalCode,
        onSlow: (waitingFor) => {
          if (chipId) return;
          chipTurnId = chipTurn();
          if (!chipTurnId) return;
          chipId = `mcp-wait-${chipTurnId}`;
          emit({ ...base(threadId, chipTurnId), type: "item.started", itemType: "tool", origin: "murage", itemId: chipId, title: mcpWaitChipTitle(unavailableLabels(waitingFor)) });
        },
      }, { firstAnswerMs: mcpFirstAnswerMs(), routine: s.relay?.turn.usageFeature === "routine" });
      if (kept && !outcome.stopped && !outcome.unchecked) noteFailedOnKept(s, plan.optional, outcome.notConnected);
      if (!outcome.stopped) {
        claudeMcpStatusSupport.observe(identity, !outcome.unchecked ? "answered" : outcome.uncheckedReason === "unsupported" ? "unsupported" : "no-answer");
      }
      if (chipId && chipTurnId) emit({ ...base(threadId, chipTurnId), type: "item.completed", itemType: "tool", itemId: chipId, ok: outcome.missing.length === 0 });
      if (outcome.waitedMs >= 1_000 || outcome.missing.length || outcome.reconnected.length || outcome.unchecked || outcome.notConnected.length) {
        // every server not connected, with its state, so a failed one is named in the log (1.0.3.1)
        const line = `claude mcp gate thread=${threadId} waitedMs=${outcome.waitedMs} readiness=${outcome.readiness} reconnected=${outcome.reconnected.join(",") || "none"} missing=${outcome.missing.join(",") || "none"} notConnected=${outcome.notConnected.map(({ name, state }) => `${name}:${state}`).join(",") || "none"}${outcome.unchecked ? ` unchecked=${outcome.uncheckedReason}` : ""}`;
        console.info(line);
        appendNative(threadId, { dir: "out", source: "claude.session", msg: { mcpGate: line } });
      }
      if (outcome.stopped) return { missing: [], readiness: "ready", required: requiredLabels, loading: [] };
      const loading = outcome.notConnected.filter(({ name, state }) => state === "pending" && plan.optional.includes(name)).map(({ name }) => name);
      return { approvalsRecovered: outcome.approvalsRecovered, approvalsMissing: outcome.missing.includes("muragebox"), missing: unavailableLabels(outcome.missing), readiness: outcome.readiness, required: requiredLabels, loading };
    };
    /** The prompt with the plain notice in front when required tools are missing. */
    const withToolsNotice = (text: string, gate: GateOutcome, engineCommand: boolean, relay?: CliMountRelay): string => {
      if (engineCommand) return text;
      if (gate.approvalsRecovered) text = `[Murage: The approvals connection is ready. Permission rules are unchanged.]\n\n${text}`;
      const down = relay?.ownerServersDown() ?? [];
      const known = down.length ? `${ownerServersDownNotice(down)}\n\n${text}` : text;
      const loading = gate.loading.filter(name => !down.some(server => server.name === name));
      const body = loading.length ? `${toolsStillLoadingNotice(loading)}\n\n${known}` : known;
      if (gate.missing.length) return `${toolsUnavailableNotice(gate.missing)}\n\n${body}`;
      // The CLI could not say: the bot hears its tools may still be loading.
      if (gate.readiness === "unknown" && gate.required.length) return `${toolsMayBeLoadingNotice(gate.required)}\n\n${body}`;
      return body;
    };

    /** The prompt reached the engine. A retry of the same turn counts once (reuse-stats.ts). */
    const noteSubmitted = (threadId: string, t: SessionTurn, turn: SendTurnInput, process: ReuseProcess, spawnReason: string | null, dispatchAt: number, gateMs: number) => {
      turn.onEngineWrite?.();
      const sealed = turn.sealed === true;
      const background = turn.background === true;
      reuseStats.submitted({ engine: DRIVER_KIND, threadId, turnId: t.turnId, background, sealed, process, spawnReason });
      // a kept process is its session; a new one continues only from a cursor
      const resumed = process !== "spawned" || (!turn.sessionReset && typeof turn.resumeCursor === "string");
      if (!turn.engineCommand) t.timing = { dispatchAt, process, sealed, resumed, background, gateMs, writtenMs: Date.now() - dispatchAt };
    };
    const noteRefused = (threadId: string, turnId: string, turn: SendTurnInput, reason: string) => {
      reuseStats.refused({ engine: DRIVER_KIND, threadId, turnId, background: turn.background === true, sealed: turn.sealed === true, reason });
    };
    /** The first assistant text of a real turn. No content, only how long it took. */
    const noteFirstToken = (threadId: string, t: SessionTurn | null | undefined) => {
      const timing = t?.timing;
      if (!timing || timing.reported) return;
      timing.reported = true;
      const firstTokenMs = Date.now() - timing.dispatchAt;
      console.info(`claude first-token thread=${threadId} process=${timing.process} sealed=${timing.sealed} resumed=${timing.resumed} dispatchMs=${timing.writtenMs} gateMs=${timing.gateMs} firstTokenMs=${firstTokenMs}`);
      if (!timing.background) reuseStats.firstToken(timing.process, firstTokenMs);
    };
    /** A steer's fence (steer's `beforeWrite`), run right before its write. */
    const steerFenceHolds = (beforeWrite: (() => void) | undefined, threadId: string, turn: SessionTurn | null | undefined, site: string): boolean => {
      try { beforeWrite?.(); return true; } catch (error) {
        // CLW / CL7 (M16): the ONE swallow site hands a fenced refusal on. A refused LEASE joins the turn's own record (the turn's close
        // owns it); a quote-only refusal leaves the ledger valid, so the STEER alone is recorded (submission kind, nothing retired).
        if (isMemoryRefusal(error)) {
          const turnR = turn?.releaseBinding ? fencedRefusalRegistry.byGeneration((turn.releaseBinding as { identity?: { dispatchGeneration?: string | number } }).identity?.dispatchGeneration) : undefined;
          if (turnR) refusalFor(error, site, { engine: DRIVER_KIND, threadId, binding: turn!.releaseBinding, kind: "turn", target: undefined });
          else { const R = refusalFor(error, site, { engine: DRIVER_KIND, threadId, kind: "submission", target: turn ?? {} }); if (R?.closer === "driver") { const closing = R.close(async () => ({ confirmed: true })); turn?.teardowns.push(closing); } }
        }
        return false;
      }
    };

    /** Turn ids that belong to an intent warm: the engine is up but no turn exists, so
     * nothing carrying one of these ids reaches a listener. The init frame's
     * `session.started` is held and replayed on the first real turn that adopts the engine. */
    const prewarmTurns = new Set<string>();
    const heldStarted = new Map<string, RuntimeEvent>();
    const emissionSource = new AsyncLocalStorage<SendTurnInput["sourceContext"]>();
    const emit = (event: RuntimeEvent, source = emissionSource.getStore()) => {
      if (deliverWipeGuardTerminal(event, terminal => emit(terminal, source))) return;
      if (prewarmTurns.has((event as { turnId?: string }).turnId ?? "")) {
        if (event.type === "session.started") heldStarted.set(event.threadId, event);
        return;
      }
      for (const l of [...listeners]) l(event, source);
    };
    const base = (threadId: string, turnId: string) => ({
      eventId: newEventId(),
      provider: DRIVER_KIND,
      threadId,
      turnId,
      createdAt: new Date().toISOString(),
    });
    // STOP-NONACP-DISPOSE (design r3 + r3.1): one stop gate. An asked Stop (interruptTurn, stopAll, resetSession) ends a turn as the stopped
    // pair, a dispose nobody asked for ends it as the engine closing, and the precedence lives in the entry's finish only.
    const stopGate = createStopGate({ engineName: ENGINE, emit: (event, source) => emit(event as unknown as RuntimeEvent, source as SendTurnInput["sourceContext"]), base });
    /** The gate entry of each turn in flight, by turn id: how settle (the live close path) reaches the entry that finishes the turn. */
    const turnEntries = new Map<string, GateEntry>();
    /** A turn's one ending, through its entry (a mark that reached the turn decides what it says). */
    const endTurn = (turnId: string, v: Verdict) => {
      const entry = turnEntries.get(turnId);
      if (!entry) return;
      entry.finish(v);
      turnEntries.delete(turnId);
    };
    /** Write one control_response to the CLI, if it can still read it. `receipt` hears whether the write itself succeeded. */
    const writeControlResponse = (s: Session, threadId: string, response: Record<string, unknown>, binding: SendTurnInput["releaseBinding"] | null, site: string, receipt?: (delivered: boolean) => void): boolean => {
      if (s.child.exitCode !== null || !!s.child.signalCode) { receipt?.(false); return false; }
      const message = { type: "control_response", response };
      try {
        const serialized = JSON.stringify(message) + "\n";
        // a write refused at once is thrown here, so the refusal below is claimed before its receipt
        let writing = true, refused: Error | undefined;
        const done = receipt && ((error?: Error | null) => { if (error && writing) refused = error; else receipt(!error); });
        cliStdinWrite(s, serialized, done, write => releaseNativeAnswer(binding, "claude:elicitation", serialized, write));
        writing = false;
        if (refused) throw refused;
        appendNative(threadId, { dir: "out", source: "claude.sdk.message", msg: message });
        return true;
      } catch (error) {
        // CL6a-d: a fenced reply is a refusal on the live turn: ONE record, the turn's child is retired and confirmed gone (the CLI
        // waits on this reply with no bound of its own), never a bare `return false`.
        const owner = s.turn && !s.turn.settled ? s.turn : null;
        const R = owner ? refusalFor(error, site, { engine: DRIVER_KIND, threadId, binding, owner, kind: "turn", target: s }) : undefined;
        if (R?.closer === "driver") { const closing = R.close(composeClose(owner, retireClose(R, s, threadId, "control reply refused"))); owner?.teardowns.push(closing); }
        receipt?.(false);
        return false;
      }
    };
    /** MCP elicitation (MCP-ELICITATION-109): the CLI forwards a tool server's
     * `elicitation/create` as control_request `elicitation` and waits for our
     * control_response with no bound of its own. It becomes the SAME question
     * card ACP and Codex raise (fromElicitationForm / fromElicitationUrl): a
     * question, so the harness never answers it for the owner at any level.
     * The owner's answer is `accept` (+ typed content for a form), a skip is
     * `decline`; the question timeout, Stop, the turn ending and the process
     * closing are `cancel`. A withdrawal by the CLI closes the card silently. */
    const openElicitation = (s: Session, threadId: string, cliRequestId: string, request: Record<string, any>) => {
      const turn = s.turn;
      const binding = turn?.releaseBinding ?? null;
      const cancelNow = () => writeControlResponse(s, threadId, { subtype: "success", request_id: cliRequestId, response: { action: "cancel" } }, binding, "claude.control.a");
      if (!turn || turn.settled || turn.stopRequested || s.closing || prewarmTurns.has(turn.turnId)) return void cancelNow();
      const turnId = turn.turnId;
      const elicitations = (s.elicitations ??= new Map());
      if (elicitations.has(cliRequestId)) return;
      const urlMode = request.mode === "url";
      const normalized = urlMode ? fromElicitationUrl(request.message, request.url) : fromElicitationForm(request.message, request.requested_schema);
      // Murage's own name for the mount leads the card; the server's display_name and title are its own words, never the label
      const label = typeof request.mcp_server_name === "string" && request.mcp_server_name.trim() ? request.mcp_server_name.trim().slice(0, 80) : undefined;
      if (!normalized.ok) {
        emit({ ...base(threadId, turnId), type: "runtime.error", message: `${label ?? "A tool server"} asked a question Murage could not show (${normalized.error}); it was told nobody answered` });
        return void cancelNow();
      }
      const questions: QuestionSpec[] = normalized.questions;
      const requestId = newId();
      const key = `${threadId}\u0000${requestId}`;
      const end: ElicitEnd = (outcome, source, answers, write = true) => {
        if (elicitations.get(cliRequestId) !== end) return;
        elicitations.delete(cliRequestId);
        elicitAsks.delete(key);
        timer?.clear();
        const answered = outcome === "accept" && answers?.length ? answers : null;
        const action = answered ? "accept" : outcome === "accept" ? "decline" : outcome;
        // the card is discharged unconditionally (nativecrash r4 item 5, F11 d): a refused or blocked write means the CLI never
        // saw the answer, so the card closes as a deny, never stays open and never reports an answer that was not delivered
        const response = {
          subtype: "success",
          request_id: cliRequestId,
          response: action === "accept" && !urlMode ? { action, content: toElicitationContent(request.requested_schema, questions, answered!) } : { action },
        };
        // The owner's own answer has arrived when its write to the CLI succeeded, as for the broker's asks: the receipt first, then the card closes.
        if (source === "user") return new Promise<boolean>((resolve) => {
          writeControlResponse(s, threadId, response, binding, "claude.control.b", (delivered) => {
            answerTransport.confirm(threadId, requestId, Promise.resolve(delivered));
            emit({ ...base(threadId, turnId), type: "request.resolved", requestId, behavior: answered && delivered ? "answer" : "deny", source: delivered ? source : "unavailable" });
            resolve(delivered);
          });
        });
        const delivered = !write || writeControlResponse(s, threadId, response, binding, "claude.control.b");
        emit({ ...base(threadId, turnId), type: "request.resolved", requestId, behavior: answered && delivered ? "answer" : "deny", source });
      };
      // awake time (1.0.10 C3)
      const timer = turn.unattendedAskNote ? wakeAwareTimeout(() => end("cancel", "timeout"), QUESTION_TIMEOUT_MS) : undefined;
      elicitations.set(cliRequestId, end);
      elicitAsks.set(key, { end, questions });
      const first = questions[0]!.question;
      emit({
        ...base(threadId, turnId),
        type: "request.opened",
        requestId,
        requestType: "question",
        tool: "elicitation",
        summary: (label ? `${label}: ${first}` : first).slice(0, 300),
        // the first question's labels keep voice and older clients working
        choices: questions[0]!.options.map((option) => option.label),
        questions,
      });
    };
    /** Every open elicitation on this process ends now: `cancel` to the CLI
     * while it can still read it, and each card closes. */
    const endElicitations = (s: Session, source: AskResolutionSource) => {
      for (const end of [...(s.elicitations?.values() ?? [])]) end("cancel", source);
      for (const hook of s.bashHooks?.values() ?? []) hook.abort();
    };
    // retry bookkeeping lives PER THREAD, not per sendTurn call: a relaunch
    // is a fresh sendTurn, and the attempt cap must survive across launches
    /** `ended`: the process of the last try, only while the turn pauses before the next one. */
    const retryState = new Map<string, { attempt: number; cancelled: boolean; ended?: Session }>();
    /** SR04: saved sessions whose --resume died before init (the session file is gone). Never resumed again: sendTurn starts a new
     * session that carries the stored transcript, as Codex, ACP and Muse do, and that session's cursor replaces this one. */
    const lostCursors = new Set<string>();
    const withoutLostCursor = (turn: SendTurnInput): SendTurnInput => {
      if (turn.sessionReset || typeof turn.resumeCursor !== "string" || !lostCursors.has(turn.resumeCursor)) return turn;
      const text = !turn.engineCommand && turn.transcript?.length
        ? ["[Your previous session could not be restored. Continue from this conversation history:]", "",
          renderDriverReplay(turn.transcript, turn.replayMetadata), "", "[Latest message:]", turn.text].join("\n")
        : turn.text;
      return { ...turn, text, resumeCursor: undefined };
    };

    /** `relaunch` is the retry path's own: a transient pre-accept exit
     * relaunches the CLI for the SAME turn, so the relaunch keeps the id the
     * caller was given. The harness binds the run, its folder writer lease,
     * its internal capability generation and a channel routine's delivery to
     * that id, and `turn.retrying` already carries it; a fresh id on the
     * relaunch made the eventual turn.completed a stranger's — the run was
     * never released and the bot stayed busy until restart. */
    const backgroundThreads = new Set<string>();
    /** The spawn inputs of each thread's last user turn, memory only (never written to
     * disk): what an intent warm starts the next engine from. The text, images and
     * command are dropped; the resume cursor is refreshed when a turn settles. */
    const lastTurns = createTurnMemory<SendTurnInput>();
    const prewarming = createPrewarmGate();
    /** STOP-NONACP-DISPOSE: every user send enters the stop gate before its first await (stopGate.enter), so an asked Stop (interruptTurn,
     * stopAll, resetSession: stopGate.ask) and dispose (stopGate.close) reach it wherever it waits. Every await on the dispatch path is
     * stopGate.step; the ending is the entry's finish (asked: the stopped pair, closing: the engine-closed line), never an inline emit. */
    const sendTurn = (turn: SendTurnInput, relaunch?: { turnId: string }): Promise<{ turnId: string }> => emissionSource.run(turn.prewarm ? undefined : turn.sourceContext, () => sendTurnCaptured(withoutLostCursor(turn), relaunch));
    const sendTurnCaptured = async (turn: SendTurnInput, relaunch?: { turnId: string }) => {

      if (turn.prewarm && mountedTurn(turn, !turn.draftOnly)) throw new Error("MOUNTED_PREWARM_REFUSED");
      assertConsumingMountAdmission(turn, "server", !turn.draftOnly);
      if (process.platform === "win32" && warmS2rOn()) prepareWindowsParentProof();
      turn = { ...turn, model: nativeTurnModel({ driverKind: "claudeAgent", models }, turn.model) };
      // a draft-only turn runs in its own empty private folder (claudeDraftOnlyCwd below) and never in the bot's folder, so it needs none
      if (!turn.draftOnly) turn = { ...turn, cwd: programFolderOrThrow(turn) };
      const { threadId } = turn;
      if (turn.background) backgroundThreads.add(threadId); else backgroundThreads.delete(threadId);
      if (!turn.background && !relaunch) {
        warmPool.noteTurn(turn.warmIdentity, threadId); warmPool.sent(threadId);
        lastTurns.remember(threadId, spawnInputsOf(turn));
      }
      const turnId = relaunch?.turnId ?? newId();
      // A relaunch continues its logical turn under the entry the first launch made (the retry path keeps it in turnEntries).
      const e = relaunch ? turnEntries.get(turnId) : stopGate.enter(turn.prewarm ? `${PREWARM_GATE_KEY}${threadId}` : threadId, { turnId, announceStart: !turn.prewarm, source: turn.prewarm ? undefined : turn.sourceContext });
      if (!e) return { turnId };
      if (!relaunch) turnEntries.set(turnId, e);
      if (turn.prewarm && !relaunch) prewarmTurns.add(turnId);
      if (!relaunch) {
        let end = (_nothingLaunched: boolean) => {};
        const ended = new Promise<boolean>(resolve => { end = resolve; });
        setupEnds.set(turnId, { mcp: false, ended, end });
      }
      /** A failure after the launch that the caller must still see (a refused submission): it rides out of the gate wrapper. */
      const late: { has: boolean; error?: unknown } = { has: false };
      const body = async (): Promise<{ turnId: string; spawnCwd?: string }> => {
        // An intent warm is still starting this thread's engine: take it over, never fail as busy.
        if (!relaunch && prewarming.has(threadId)) {
          const warming = active.get(threadId);
          const warmSetup = warming && setupEnds.get(warming.turnId);
          try {
            // P-FENCE 3: claim it when ready, bounded only against a hang (from the prewarm's own start); past that it is hung:
            // detach it and run cold now (P-FENCE 2), never wait for its close or fail because of it.
            if (!(await stopGate.step(e, prewarming.claim(threadId)))) detachPrewarm(threadId);
          } finally {
            // A warm-up's possible child survives its setup unwind; missing evidence stays strict.
            const setup = setupEnds.get(turnId);
            if (setup && warmSetup?.mcp !== false) setup.mcp = true;
          }
        }
        const running = active.get(threadId);
        // A relaunch runs under its own logical turn's stop handle (U06), which
        // the retry path left in place so Stop stays reachable during setup.
        if (running && !(relaunch && running.turnId === relaunch.turnId)) {
          // busy: a rejection with no mark (under a mark the gate wrapper turns it into the stopped pair or the closing ending)
          if (!running.stopRequested()) throw new Error("a turn is already running on this thread");
          // A Stop is "requested, not observed": interruptTurn returns as soon
          // as the kill is sent, the harness reads the thread idle, and the
          // person's next message can arrive while the stopped child is still
          // closing — the real CLI tears down its MCP children and flushes
          // first, and Windows ends it through an asynchronous taskkill. That
          // turn is not "already running": wait for its close, bounded by the
          // same deadline the harness gives a stopped child, then proceed.
          const pastDeadline = await stopGate.step(e, closedOrPastDeadline(running.closed, providerCloseDeadlineMs()));
          // Past the deadline the old process is not confirmed stopped: that is
          // the quarantine path, not a dead end. Quarantine settles the stopped
          // turn (freeing the thread); the dispatch below then waits, bounded,
          // for the confirmation before it launches anything.
          if (pastDeadline && active.get(threadId) === running) sessions.get(threadId)?.quarantine?.();
          if (pastDeadline && active.has(threadId)) throw new Error(sendRefusedNotClosedSentence(ENGINE));
          if (active.has(threadId)) throw new Error("a turn is already running on this thread");
        }
        // Reserve the thread BEFORE the first await on the dispatch path (model
        // lookup, settle check, broker bind), so a Stop that lands during setup
        // has an entry to reach and a rival dispatch is refused or waits for it.
        // A relaunch already holds its own entry (the retry path's handle).
        let reservation: ActiveTurn | null = null;
        let stoppedBeforeLaunch = false;
        let wake = () => {};
        const stopped = new Promise<void>((resolve) => { wake = resolve; });
        if (!relaunch) {
          reservation = activeTurn(turnId, undefined, () => { stoppedBeforeLaunch = true; wake(); }, () => stoppedBeforeLaunch);
          active.set(threadId, reservation);
          // a Stop or a dispose that landed in the waits above, before this reservation existed: it reaches the reservation now
          if (stopGate.why(e) !== null) { stoppedBeforeLaunch = true; wake(); }
        }
        try {
          const ctl: { turnId: string; reservation: ActiveTurn | null; stopped: Promise<void>; isStopped: () => boolean; entry: GateEntry; spawnCwd?: string } = { turnId, reservation, stopped, isStopped: () => stoppedBeforeLaunch, entry: e };
          const started = await dispatchTurn(turn, relaunch, ctl);
          return ctl.spawnCwd ? { ...started, spawnCwd: ctl.spawnCwd } : started;
        } catch (error) {
          // a live turn's ending belongs to its close path (settle): nothing here releases or ends it
          if (e.live && error instanceof GateStopped) throw error;
          // The Stop ended this setup before anything launched (no spawn made the entry live): the setup Stop's proof.
          if (!relaunch && !e.live && (error instanceof StoppedBeforeLaunch || error instanceof GateStopped)) setupEnds.get(turnId)?.end(true);
          const verdictKind = error instanceof StoppedBeforeLaunch || error instanceof GateStopped
            || (!turn.prewarm && (error instanceof ClaudeProbeMissing || error instanceof ClaudeNoAnswer || error instanceof ClaudeUpdateRequired || error instanceof ClaudeTurnRefused));
          if (verdictKind) {
            if (active.get(threadId)?.turnId === turnId) forgetActive(threadId);
            retryState.delete(threadId);
          } else if (reservation && active.get(threadId) === reservation) {
            // Any other failure before launch releases the reservation it made.
            forgetActive(threadId);
          }
          if (e.live && !relaunch) { late.has = true; late.error = error; return { turnId }; }
          throw error;
        }
      };
      /** The turn's own verdicts before launch, as Verdicts: the entry's finish applies the precedence (a Stop or a dispose that reached the turn
       * wins over a version card, a refusal or a plain cancel that arrives after the mark). */
      const classify = (error: unknown): Verdict | null => {
        if (error instanceof StoppedBeforeLaunch) {
          // The user's Stop reached this turn during setup: nothing launched.
          if (!relaunch) e.markStarted();
          if (warmPool.consumeColdWake(threadId)) {
            // the warm engine was released while idle: say so instead of waiting silently
            console.info(`claude wake thread=${threadId} cold=true`);
            emit({ ...base(threadId, turnId), type: "item.started", itemType: "tool", origin: "murage", itemId: `wake-${turnId}`, title: "Waking up: starting a fresh engine after a quiet spell" });
            emit({ ...base(threadId, turnId), type: "item.completed", itemType: "tool", itemId: `wake-${turnId}`, ok: true });
          }
          return { ok: true, stopReason: "cancelled" };
        }
        if (turn.prewarm) return null;
        // Cloud's final-boundary Flux refusal (assertFinalEngineEnv above) is customer copy: the first launch and the relaunch both end the turn once with it.
        if (error instanceof Error && error.message === cloudHomeCopy.signInEnginesNoFlux) return { ok: false, stopReason: "refused", error: { message: error.message } };
        if (error instanceof ClaudeProbeMissing) return { ok: false, stopReason: "spawn_error", error: error.message };
        if (error instanceof ClaudeNoAnswer) return { ok: false, stopReason: "no_answer", error: error.message };
        // A Claude Code older than the qualified minimum: the same update offer a refused model gets.
        if (error instanceof ClaudeUpdateRequired) return { ok: false, stopReason: "update_required", error: { message: error.message, setup: true, claudeUpdate: true } };
        // A turn refused before launch (macOS or Linux with no bash or zsh for the wrapper, or a settings file whose "env" Murage
        // cannot restate): the refusal is the turn's own failure, said in its cause, and no process is started. Windows with no
        // Git Bash is not refused: Claude runs on its PowerShell tool (powershell-inherit).
        if (error instanceof ClaudeTurnRefused) return { ok: false, stopReason: "refused", error: { message: error.refusal.cause ?? error.message, setup: true } };
        return null;
      };
      try {
        if (relaunch) {
          // the relaunch has no gate wrapper of its own: the entry is the first launch's, and its failures end it here
          try {
            return await body();
          } catch (error) {
            if (e.done) return { turnId };
            if (e.live && error instanceof GateStopped) return { turnId };
            const v: Verdict | null = error instanceof GateStopped ? { ok: false, stopReason: "refused" } : classify(error);
            if (v) { e.finish(v); return { turnId }; }
            if (stopGate.why(e) !== null) { e.finish({ ok: false, stopReason: "refused" }); return { turnId }; }
            throw error;
          }
        }
        const out = await stopGate.run(e, async () => {
          try { return await body(); }
          finally {
            // The gate never launched this turn, and every setup await has now unwound.
            if (e.asked && !e.live) {
              rememberStopProof(threadId, turnId, [], true);
              setupEnds.get(turnId)?.end(!prewarming.has(threadId) && !sessions.has(threadId) && !retiringByThread.has(threadId)
                && (!active.has(threadId) || active.get(threadId)?.turnId === turnId));
            }
          }
        }, classify);
        if (late.has) throw late.error;
        return out as { turnId: string };
      } finally {
        if (!relaunch) { setupEnds.get(turnId)?.end(false); setupEnds.delete(turnId); }
        if (!relaunch && (e.done || !e.live)) {
          turnEntries.delete(turnId);
          if (turn.prewarm && !e.live) prewarmTurns.delete(turnId);
        }
      }
    };

    const dispatchTurn = async (
      turn: SendTurnInput,
      relaunch: { turnId: string } | undefined,
      ctl: { turnId: string; reservation: ActiveTurn | null; stopped: Promise<void>; isStopped: () => boolean; entry: GateEntry; spawnCwd?: string },
      holdWait: RelayHoldWait = { signal: ctl.entry.signal },
    ): Promise<{ turnId: string; spawnCwd?: string }> => {
      const { threadId } = turn;
      const e = ctl.entry;
      // A draft-only turn (server/draft-only.ts) keeps only Murage's connected-app relay and no extra folders, whatever reached
      // the driver (the registry decorator has already cut it down; this holds for a relaunch and a prewarm too).
      if (turn.draftOnly) turn = { ...turn, integrations: turn.integrations?.composio ? { composio: turn.integrations.composio } : undefined, addDirs: undefined };
      if (turn.prewarm) prewarmTurns.add(ctl.turnId);
      const controlsHost = turn.integrations?.localComputer?.scope === "local-computer";
      // Murage's Full access stops before deleting outside its folder, paying
      // and messaging someone new (server/stop-line.ts). That only holds if
      // the CLI asks, so a bypass instance runs this turn in acceptEdits with
      // the broker: Murage answers everything else at once. File edits stay
      // the CLI's own (acceptEdits), which is fine: an edit is not a delete.
      // Rule 69b: the CLI never runs in bypassPermissions. It is acceptEdits plus the broker on every
      // turn; the speed No limits promises comes from the verdict answering at once.
      // A project at "Ask before every change" (contracts.ts askEveryChange) asks for every edit too: acceptEdits would run them unasked.
      // So does a turn whose project folder the project grant answers (contracts.ts projectFolderGrant): acceptEdits would never ask it.
      const permissionMode = turn.askEveryChange || turn.projectFolderGrant ? "default" : config.permissionMode === "bypassPermissions" ? "acceptEdits" : config.permissionMode;
      const turnId = ctl.turnId;
      // A command turn is the command alone: Claude Code runs "/name args"
      // sent as the prompt in stream-json mode (the Agent SDK's documented
      // way to run one), and reads it only when "/" opens the message.
      const retryAbort = new AbortController();
      const retry = retryState.get(threadId) ?? { attempt: 0, cancelled: false };
      // Only a genuinely new user turn starts un-cancelled. A relaunch keeps
      // a Stop that landed while it was being scheduled or set up (U06).
      if (!relaunch) retry.cancelled = false;
      retryState.set(threadId, retry);
      // a retry relaunches the whole CLI; the backoff is scaled down in tests
      // so a fake's transient failures don't stall real seconds
      const retryScale = Number(process.env.FAKE_CLAUDE_RETRY_SCALE ?? "1");
      const sessionId = !turn.sessionReset && typeof turn.resumeCursor === "string" ? turn.resumeCursor : null;
      const commandCursor = turn.engineCommand ? sessionId : null;
      const newSessionId = sessionId ? null : newId();

      const args = [
        "-p",
        "--output-format", "stream-json",
        "--input-format", "stream-json",
        "--verbose", // required by stream-json output
        // token-level streaming: content_block_delta events between the
        // whole-message frames, so the bubble grows as the model writes
        "--include-partial-messages",
        "--permission-mode", permissionMode === "auto" ? "acceptEdits" : permissionMode,
      ];
      // Folders the server granted this bot, for reads without an ask. Never
      // in Ask mode ("default"): there the CLI keeps asking for what it asked
      // before. Only an absolute, existing directory is passed, canonicalized.
      if (!turn.draftOnly && (permissionMode === "acceptEdits" || permissionMode === "auto")) {
        const granted = new Set<string>();
        for (const dir of turn.addDirs ?? []) {
          if (typeof dir !== "string" || !isAbsolute(dir)) continue;
          try {
            if (!statSync(dir).isDirectory()) continue;
            const real = realpathSync(dir);
            // A Cloud turn reaches only its workspaces; the launcher refuses any other --add-dir.
            if (process.env.MURAGE_CLOUD_ROLE !== "home" || real.startsWith(`${CLOUD_WORKSPACE_ROOT}/`)) granted.add(real);
          } catch { /* a folder that is gone is not granted */ }
        }
        for (const dir of granted) args.push("--add-dir", dir);
      }
      // A draft-only turn has no built-in tool at all (the text-only argv of headless-text-only.ts and the proposal path).
      // Saved native permission lists cannot deny or hide tools at No limits.
      // Keep the same effective lists for argv and shell dispatch diagnostics.
      const nativeTools: Pick<ClaudeConfig, "tools" | "disallowedTools"> = (turn.permissionNow?.() ?? turn).noLimits === true ? {} : config;
      if (turn.draftOnly) args.push("--tools", "");
      else if (nativeTools.tools !== undefined) args.push("--tools", nativeTools.tools.filter((tool) => !CLAUDE_SEARCH_TOOLS.has(tool)).join(","));
      const disallowedTools = [...new Set([
        ...(nativeTools.disallowedTools ?? []),
        // An explicit list, a draft, another audience and No limits keep
        // their own tool policy. nativeTools is config only with No limits off.
        ...(nativeTools === config && nativeTools.tools === undefined && !turn.draftOnly && turn.warmIdentity?.audience !== "non-owner" ? CLAUDE_UNUSABLE_TOOLS : []),
        // These native tools address provider sessions, not Murage's roster.
        ...(turn.integrations?.agents ? ["ListAgents", "SendMessage", "WebFetch"] : []),
        // Search switched off (app-wide or this bot): a settings switch, so it holds at No limits too. The argv is in the warm key, so a change restarts a warm engine.
        ...(turn.nativeDeny ?? []),
        // The CLI's own computer use and Chrome servers answer "Unknown tool" here: never listed, at any level.
        ...CLAUDE_BUILTIN_SERVERS.filter((name) => !Object.hasOwn(turn.integrations?.custom ?? {}, name)).map((name) => `mcp__${name}`),
      ])];
      if (disallowedTools.length) args.push("--disallowedTools", disallowedTools.join(","));
      const turnEnvironment: NodeJS.ProcessEnv = accountEnvironment();
      // Every await on the dispatch path (model lookup, settle check, broker
      // bind) lets a second dispatch on this thread in, or a Stop. The thread
      // is held by this dispatch's reserved `active` entry, so re-check after
      // each await: the entry must still be ours (a rival must never reach the
      // busy-recycle, killing this turn's process, or spawn a second one),
      // and a Stop that reached it means nothing may launch.
      const assertSoleDispatch = () => {
        const raced = active.get(threadId);
        if (ctl.reservation) {
          if (raced !== ctl.reservation) throw new Error("a turn is already running on this thread");
        } else if (raced && !(relaunch && raced.turnId === relaunch.turnId) && !raced.stopRequested()) {
          throw new Error("a turn is already running on this thread");
        }
        if (relaunch ? retry.cancelled : ctl.isStopped()) throw new StoppedBeforeLaunch();
      };
      /** This dispatch takes the thread's entry over from its reservation. */
      const claimActive = (entry: ActiveTurn) => {
        const previous = active.get(threadId);
        active.set(threadId, entry);
        if (previous && previous === ctl.reservation) previous.close();
      };
      const turnModel = turn.providerRoute ? turn.providerRoute.model : config.bedrock ? turn.model : await stopGate.step(e, resolveClaudeTurnModel(turn.model, turnEnvironment, unsettledPayer));
      assertSoleDispatch();
      // Sonnet 5.5 is qualified from 2.1.292; an older CLI is refused before anything
      // is written or launched (claude-guards.ts CLAUDE_MIN_VERSION). Held per executable identity;
      // a Stop during the probe ends the wait and assertSoleDispatch reports it.
      const probeStop = new AbortController();
      void ctl.stopped.then(() => probeStop.abort());
      const probeBase = claudeEnvironment(undefined, turnEnvironment);
      await stopGate.step(e, requireClaudeCliVersion(config.cli, probeBase, probeStop.signal, execCli, () => claudeProbeEnv(probeBase, config.configDir)));
      assertSoleDispatch();
      // argv and the process-reuse key below must come from the SAME routing
      // decision the spawn env gets from `claudeEnvironment`. A throwaway copy
      // is enough — only `.model` is read — but it has to go through
      // `claudeRouting`, not `applyClaudeInject`: for a Flux id the inject
      // returns `{ injected: false }` and argv would then carry no `--model`
      // at all while the env said `flux-auto`, and `argsKey` would match a live
      // natively-routed process and hand it the Flux turn.
      const injected = turn.providerRoute ? { model: turn.providerRoute.model, injected: true } : claudeRouting({ ...turnEnvironment }, turnModel);
      if (injected.model) args.push("--model", injected.model);
      if (turn.effort) args.push("--effort", turn.effort);

      // A room prompt can contain section context, skills, memory, playbooks,
      // and browser/agent instructions. Passing that text directly on argv
      // exceeds Windows' CreateProcess command-line limit and surfaces as
      // `spawn ENAMETOOLONG`. Claude accepts the same prompt from a file, so
      // keep both the text and its potentially sensitive contents off argv.
      let systemPromptPath: string | null = null;

      // integrations → MCP servers; pre-allow their tools (a headless
      // acceptEdits run silently denies anything unlisted)
      const mcpServers: Record<string, unknown> = {};
      const allowed: string[] = [];
      let connectorKey: string | undefined;
      const customMountNames = new Set<string>();
      if (turn.integrations?.composio) {
        // Mounted under its plain name: the model reads the server name in every tool id.
        // A session an earlier release started keeps the older name its history calls by.
        const connectedApps = connectedAppsServerName(turn.integrations.composio.env);
        connectorKey = connectedApps;
        mcpServers[connectedApps] = { ...turn.integrations.composio };
        // Connected apps are where a bot pays, deletes mail and messages
        // people. Under the stop line their calls reach Murage's broker so
        // those three can wait for the owner; every other call is answered
        // at once. Below Full (routeAsks) the same holds: the stop line
        // reads every ask whatever the mode, so a send or a payment from an
        // Ask or Auto bot raises its card instead of being pre-approved.
        // A draft-only turn has no broker to ask (below): its connected-app calls go straight to the relay, which admits only
        // verified reads, discovery and status for a draft-only bot (bot-access.ts assertDraftOnlyCall).
        if (turn.draftOnly || (!turn.stopLine && !turn.routeAsks)) allowed.push(`mcp__${connectedApps}`);
      }
      if (turn.integrations?.computer) {
        mcpServers.computer = {
          command: process.execPath,
          args: [PROXY_PATH],
          env: { ...NODE_ENV_FLAG, ...computerProxyEnv(turn.integrations.computer) },
        };
        // own:computer has no OWN_UNASKED row: every computer call asks through the broker (Rule 51)
        allowed.push(...claudeOwnUnaskedTools("computer"));
      } else if (turn.integrations?.localComputer) {
        const local = turn.integrations.localComputer;
        mcpServers.computer = {
          command: local.command,
          args: local.args,
          env: local.env,
        };
        // Host or isolated VM, the computer is never pre-allowed as a whole server: only its
        // OWN_UNASKED tools (none today), so every call reaches Murage's permission broker.
        allowed.push(...claudeOwnUnaskedTools("computer"));
      }
      // peer-agent comms (list_bots/ask_bot) — the harness builds the whole
      // spawn contract (command/args/env incl. the boot token) in
      // agentsIntegration(); pre-allowing matters doubly here, or the CLI's
      // own ListAgents look-alike shadows it and "@Bot" asks go nowhere.
      // Only the OWN_UNASKED tools are named: web_search, register_artifact,
      // publish_site and the other always-ask tools reach the broker.
      if (turn.integrations?.agents) {
        mcpServers.agents = { ...turn.integrations.agents };
        allowed.push(...claudeOwnUnaskedTools("agents", turn.integrations.agents.env?.[EMAIL_TOOLS_ENV]));
      }
      if (turn.integrations?.memory) {
        if (Object.hasOwn(turn.integrations.custom ?? {}, "murage-memory")) throw new Error("MEMORY_MCP_NAME_COLLISION");
        mcpServers["murage-memory"] = { ...turn.integrations.memory };
        allowed.push(...claudeOwnUnaskedTools("memory"));
      }
      // The phone and the browser are mounted just below, under these names.
      const originalTurn = turn;
      turn = renderMurageTurn(turn, CLAUDE_TOOL_SURFACE, { agents: mcpServers.agents ? "agents" : undefined, memory: mcpServers["murage-memory"] ? "murage-memory" : undefined,
        phone: turn.integrations?.phone ? "phone" : undefined, browser: turn.integrations?.browser ? "browser" : undefined });
      // A missing --resume exits before init. Keep turn.text intact for withoutLostCursor on relaunch.
      let turnPrompt = turn.engineCommand ? engineCommandText(turn.engineCommand) : textForNativeSession(turn, sessionId);
      if (turn.integrations?.phone) {
        mcpServers.phone = { ...turn.integrations.phone };
        allowed.push(...claudeOwnUnaskedTools("phone"));
      }
      // 1.0.9: the owner's phone (calendar, reminders, ...). Mounted only when the harness passed it for a turn holding a live phone authority;
      // every tool of it is pre-allowed (OWN_UNASKED): the live authority, the grant and the phone's own card are the gate, so no desktop card or approval push.
      if (turn.integrations?.phoneJobs) {
        mcpServers.phoneJobs = { ...turn.integrations.phoneJobs };
        allowed.push(...claudeOwnUnaskedTools("phoneJobs"));
      }
      if (turn.integrations?.browser) {
        mcpServers.browser = claudeBrowserMount(turn);
        allowed.push(...claudeOwnUnaskedTools("browser"));
      }
      // dweb network daemon (status / repo / opencode model access) via
      // server/drivers/dweb-proxy.ts — points at the configured dweb instance
      if (turn.integrations?.dweb) {
        mcpServers.dweb = {
          command: process.execPath,
          args: [DWEB_PROXY_PATH],
          env: {
            ...NODE_ENV_FLAG,
            DWEB_URL: turn.integrations.dweb.url,
          },
        };
        allowed.push(...claudeOwnUnaskedTools("dweb"));
      }
      // user-configured servers mount like any integration but are NOT
      // pre-allowed: acceptEdits silently denies unlisted tools, which
      // routes every custom tool call through the muragebox permission broker
      // into an Allow/Deny card. Reserved names were filtered upstream;
      // skip any residual collision instead of clobbering a built-in.
      for (const mount of customMountEntries(turn.integrations?.custom, (name) => Object.hasOwn(mcpServers, name))) {
        // Rule 11: a name holding `__` cannot be told apart from its tools, so it is not mounted.
        if (mount.name.includes("__")) continue;
        customMountNames.add(mount.name);
        mcpServers[mount.name] = { command: mount.command, args: mount.args, env: mount.env };
      }
      // permission broker: anything acceptEdits would silently deny becomes
      // an Allow/Deny card in chat, and the agent gets ask_user. It runs on
      // every turn (Rule 69b): the CLI never runs in bypassPermissions.
      let broker: Awaited<ReturnType<typeof createPermissionBroker>> | undefined;
      let socketPath: string | null = null;
      // A draft-only turn has no tool that asks, so no broker and no --permission-prompt-tool.
      if (!turn.draftOnly) {
        socketPath = permissionSocketPath(threadId, turn.warmIdentity?.botId);
        args.push("--permission-prompt-tool", "mcp__muragebox__approve");
        // Windows: the pipe in its forward-slash spelling, which survives Git Bash's
        // reading of the murage-exec command line (permission-pipe.ts).
        mcpServers.muragebox = { command: process.execPath, args: permissionProxyArgs(socketPath), env: { ...NODE_ENV_FLAG }, timeout: CLAUDE_BROKER_TOOL_TIMEOUT_MS };
        allowed.push(...CLAUDE_BROKER_TOOLS);
      }
      // The MCP config carries credentials — a Composio consumer key in a
      // header, the box token in the computer proxy's env, the comms token in
      // the agents proxy's env. On argv every one of those is world-readable
      // through `ps` for the life of the turn, to any local process. The CLI
      // accepts a FILE for this flag, so the secrets go in a 0600 file that
      // is removed when the turn settles.
      // Cloud home: only the launcher's own MCP proxies can be rendered (CLOUD-ENGINES-DESIGN.md
      // 2.3); an owner's stdio command is offered there as a remote server instead.
      if (process.env.MURAGE_CLOUD_ROLE === "home") {
        for (const name of Object.keys(mcpServers)) {
          if (cloudMcpStanza(mcpServers[name])) continue;
          delete mcpServers[name];
          for (let index = allowed.length - 1; index >= 0; index--) {
            if (allowed[index] === `mcp__${name}` || allowed[index]!.startsWith(`mcp__${name}__`)) allowed.splice(index, 1);
          }
        }
      }
      let mcpConfigPath: string | null = null;
      // row 4: the compaction mark this turn's prompt carries. Kept after the mcpServers..mcpConfigPath statements, which
      // claude-mount-configuration.ts lifts out with only {turn, threadId} in scope (recoveryCarried and turnId are driver locals).
      const compactionCarried = turn.engineCommand ? undefined : pendingCompaction(threadId);
      if (compactionCarried !== undefined) { recoveryCarried.set(turnId, compactionCarried); turnPrompt = `${ENGINE_COMPACTED_RECOVERY}\n\n${turnPrompt}`; }
      if (Object.keys(mcpServers).length) {
        mcpConfigPath = process.env.MURAGE_CLOUD_ROLE === "home" ? CLOUD_RENDER_MCP : join(mkdtempSync(join(tmpdir(), "murage-mcp-")), "mcp.json");
        args.push("--mcp-config", mcpConfigPath);
        args.push("--allowedTools", allowed.filter((tool) => !CLAUDE_SEARCH_TOOLS.has(tool)).join(","));
      }

      // Flux Memory headers are decided per thread audience and are part of the
      // spawn contract: a change of audience, purpose or memory choice differs
      // in the warm key below and forces a respawn. The usage tags (bot, feature, conversation) ride the same header value.
      const fluxMemory = fluxTurnDecision(turn);
      const env = claudeEnvironment(turnModel, turnEnvironment, turn.providerRoute, fluxMemory);
      const requestUrl = env.ANTHROPIC_BASE_URL;
      /** The turn runs on the Claude sign-in itself: no other address, key, connection or Bedrock, and not on a Cloud home. */
      const ownPlan = !turn.providerRoute && !requestUrl && !config.bedrock && !env.ANTHROPIC_API_KEY && !env.ANTHROPIC_AUTH_TOKEN && process.env.MURAGE_CLOUD_ROLE !== "home";
      const planSignIn = planUsageService.claudeSignInRev(claudePlanSubject(instanceId));
      const budgetRoute = fluxRouteFor(requestUrl).routed ? { key: turn.providerRoute?.apiKey ?? env.ANTHROPIC_AUTH_TOKEN ?? env.ANTHROPIC_API_KEY ?? "", baseUrl: requestUrl! } : null;
      // MCP start-up is Murage's to wait for (gateMcpServers, before the prompt):
      // the CLI's own first-prompt hold is off, and a connect or reconnect ends
      // at the reconnect bound, so neither can hold a turn past the budgets in
      // mcp-readiness.ts (claudeMcpStartupEnv).
      const cliIdentity = claudeExecutableIdentity(config.cli, env);
      // The CLI this turn spawns is the file requireClaudeCliVersion probed and cliIdentity signs, both on Murage's own PATH
      // (claudeEnvironment); env becomes the handed map below, whose PATH is the owner's captured shell PATH and can find
      // another, older claude first (1.0.3 gate). That PATH stays the child's own; only the engine file is pinned
      // (isolation-cache.ts engineLaunchFile).
      const launchPath = { PATH: env.PATH };
      // S04 (designs/1024-designcalls/DESIGN-warmmcp.md): mounted reuse is the warm.s2r flag (default ON, Windows too since P14w), never a
      // per-build list. Proof is per turn: cliIdentity unchanged, the S2 barrier, and the relay's own ticket check (R1).
      const s2Qualified = warmS2rOn();
      assertSoleDispatch();
      Object.assign(env, claudeMcpStartupEnv(claudeMcpStatusSupport.get(cliIdentity) !== "unsupported"));
      // The launcher scopes this turn's state by bot and refuses a non-probe turn without one.
      cloudTurnBot(env, turn.warmIdentity?.botId);
      const cwd = turn.draftOnly ? claudeDraftOnlyCwd(threadId) : botFolderOrThrow(turn);
      // X3 P-SPAWN (A:20): the exact value handed to spawn, handedEngineEnv and the exec env file
      ctl.spawnCwd = cwd;
      // The owner's own Claude setup stays out of the bot's turns (claudeIsolation); with no Murage
      // server mounted the strict flag still needs an (empty) config to mean "none". The isolation
      // settings file is named by its content hash and its path stays in the key's argv, so a change
      // to the owner's plugins, skills or agents ends reuse.
      // (A Cloud home renders its own settings and managed policy through the launcher, which refuses inline --mcp-config and --settings.)
      if (process.env.MURAGE_CLOUD_ROLE !== "home") {
        if (!mcpConfigPath) args.push("--mcp-config", '{"mcpServers":{}}');
      }
      const isolationEnv: NodeJS.ProcessEnv = { ...env };
      // Rule 74a..b / 69f: the CLI is handed the finished F12 map as its explicit env, and every Bash
      // command runs through murage-exec as `env -i <that map> <shell> -c "$1"` from the turn's cwd.
      const baseline: NodeJS.ProcessEnv = process.env;
      const claudeNames: Record<string, string> = {};
      for (const [name, value] of Object.entries(env)) if (typeof value === "string" && name !== "PATH" && baseline[name] !== value) claudeNames[name] = value;
      // The captured map loses every name this turn's settings own, and gets this turn's values of them back.
      const stripOwned = (map: Record<string, string | undefined>) => stripClaudeOwnedEnv(map, process.env.MURAGE_CLOUD_ROLE === "home" ? undefined : config.configDir);
      const handed = await stopGate.step(e, handedEngineEnv({
        cwd,
        strip: (map) => {
          for (const name of Object.keys(baseline)) if (!(name in env)) delete map[name];
          stripOwned(map);
          delete map.CLAUDE_ENV_FILE;
          // 09-B1: the owner's login-shell capture carries every credential they export. A Bash command in the turn
          // (`env`, `printenv`) would print them to the model, so none rides in: Claude's own sign-in names stay, and
          // every value this turn's driver set on purpose returns through `extra` below.
          stripCapturedCredentialNames(map);
          return map;
        },
        extra: { ...ownedTurnNames(env, stripOwned), ...claudeNames, CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: "1" },
      }, env)); // a Cloud home hands the pins on top of this turn's cloudTurnEnvironment map
      // WIN-NOBASH-DESIGN-r2 section 1: the shell is found from the handed map (no pin names it, so writing the mode's names
      // after the pins undoes none); each mode enforces its tools
      const discoveryGeneration = envGeneration();
      const discovered = await stopGate.step(e, claudeShellDiscovery(process.platform, handed.env, discoveryGeneration,
        process.platform === "win32" ? { launchCheck: (shell) => claudeExecLaunchCheck(shell, handed.env, cwd, discoveryGeneration) } : {}));
      if (discovered.reason === "wrapper-failed") console.info(`claude shell=powershell-inherit reason=wrapper-failed thread=${threadId} ${discovered.detail ?? ""}`.trim());
      const shellRefusal = claudeShellRefusal(process.platform, discovered.bash);
      if (shellRefusal) throw new ClaudeTurnRefused(shellRefusal);
      const shellMode = claudeShellMode(process.platform, discovered)!;
      const shellNoLimits = (turn.permissionNow?.() ?? turn).noLimits === true;
      // X3 r4.5 B5: no MURAGE_EXEC_* name of the hand reaches the CLI (KEEP, NONCE, PROVEN, CWD, SHELL and any other); Murage
      // sets only MURAGE_EXEC_ENV_FILE and MURAGE_EXEC_NONCE below.
      for (const name of Object.keys(handed.env)) if (isExecName(name)) delete handed.env[name];
      const execShell = shellMode.kind === "murage-exec" ? shellMode.shell : null;
      const shellSetup = claudeShellSetup(process.platform, shellMode, handed.env, args, execShell ? murageExecPrefix(process.platform, shellNoLimits) : "", nativeTools);
      args.splice(0, args.length, ...shellSetup.args);
      handed.env = shellSetup.env;
      // A draft-only turn: no claude.ai account connectors either.
      if (turn.draftOnly) setEnvName(handed.env, "ENABLE_CLAUDEAI_MCP_SERVERS", "false", process.platform);
      // Keep the hand and settings overlay aligned: only the hide preload survives on Windows.
      if (process.env.MURAGE_CLOUD_ROLE !== "home") setEnvName(handed.env, "NODE_OPTIONS", stripNodeOptionsExceptHide(withHideInherit({ env: handed.env }).env.NODE_OPTIONS), process.platform);
      for (const line of shellSetup.logs) console.info(line);
      assertSoleDispatch();
      const shellForm = execShell ? [execShell, "-c"] : [...CLAUDE_POWERSHELL_FORM];
      handed.env = await stopGate.step(e, wipeGuardTurnEnvironment({
        turn, turnId, env: handed.env, signal: e.signal, posixShell: !!execShell,
        isLive: () => !e.done && !e.signal.aborted,
        subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
        askWipe: async (request, signal) => {
          const live = sessions.get(threadId);
          if (live?.turn?.turnId !== turnId || !live.broker) return 'deny';
          const answer = await live.broker.recoverBash({ command: request.cardCommand, cwd: request.cwd }, signal, false);
          return answer.behavior === 'allow' && !answer.updatedInput ? 'allow' : 'deny';
        },
      })) as Record<string, string>;
      const childEnv = withoutConnection(Object.fromEntries(Object.entries(handed.env).filter(([name]) => name !== "CLAUDE_CODE_SHELL_PREFIX" && name !== "CLAUDE_CODE_SHELL" && !isExecName(name))), !!execShell && !!env.ANTHROPIC_BASE_URL);
      const childHanded: HandedEnv = { ...handed, env: childEnv };
      // X3 r4.5 B1: this spawn's nonce, held in memory; it goes into the CLI's spawn env and the overlay (and the mcp-config
      // markers), never into the turn's environment file.
      const execNonce = execShell ? newExecNonce() : "";
      if (execShell) {
        // X3 r2 section 2 / r4.5 B6: PROVEN for this spawn (thread flag, refusal memory, managed hooks read at every spawn,
        // shell, C2), and the immediate PROVEN=0 rewrite on the thread's first flag
        let execCli: string | null;
        try {
          execCli = await stopGate.step(e, knownClaudeCliVersion(config.cli));
        } catch (error) {
          removePrivateTempDir(mcpConfigPath);
          throw error;
        }
        const spawnProven = claudeExecSpawnProven({ threadId, cli: execCli, shell: execShell, map: childEnv, cwd, envs: [isolationEnv, handed.env], noLimits: shellNoLimits });
        if (spawnProven.reason) console.info(`claude exec floor thread=${threadId} reason=${spawnProven.reason}`);
        const envFile = writeExecEnvFile(threadId, childEnv, cwd, execShell, spawnProven.proven);
        handed.env[EXEC_ENV_FILE] = envFile;
        // r4.5 A5: the engine check's counter, value-free (a mismatch alone changes neither PROVEN nor the memory)
        const keepMismatch = execDiagCount(envFile);
        if (keepMismatch) console.info(`claude exec diag thread=${threadId} keep-mismatch-recent=${keepMismatch}`);
        // r4.5 A5: per leg, value-free: how many of the CLI snapshot's `export PATH` entries the bot PATH lacks
        const snapshot = newestShellSnapshot(isolationEnv.CLAUDE_CONFIG_DIR || handed.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"));
        const pathMissing = snapshot === null ? null : snapshotPathMissing(snapshot, Object.entries(childEnv).find(([name]) => name.toUpperCase() === "PATH")?.[1] ?? "", process.platform);
        const pathMissingNote = pathMissingLine(threadId, pathMissing);
        if (pathMissingNote) console.info(pathMissingNote);
        armClaudeExecFlag(threadId, envFile, execCli, execShell, () => { writeExecEnvFile(threadId, childEnv, cwd, execShell, false); });
        setEnvName(handed.env, EXEC_NONCE, execNonce, process.platform);
        // r2 M1 (Grok 2): SHLVL=1 in the CLI process, so its `-c` prefix shell with a socket stdin reads no ~/.bashrc; its own
        // assignment, restated by the overlay (SHLVL is not an ABSENT_PINS name). The turn's map never holds it.
        setEnvName(handed.env, "SHLVL", "1", process.platform);
      }
      // M9 section 3 steps 1-5 (L1 of the r2 review): ADMIT, AWAIT_CHECK, IDENTITY and R7 run here, after the exec env file above (so the
      // commands the bot runs keep the owner's AWS names) and before the overlay and the sign-in hold; the Delete and Set go on the CLI env only.
      const bedrockLaunched = await stopGate.step(e, bedrockStep(handed.env, cwd, e.signal));
      // 3.4 / section 11 D1: the isolation overlay (`--settings`, which outranks user, project and local settings) restates the
      // hand over every name a loaded settings file's `env` sets; a file that cannot be read, or a name an empty value cannot
      // clear, refuses the turn. Managed settings outrank the overlay: what they redefine is named, not fought.
      // Section 14: the overlay holds restated values, so it lives in this process's private folder (claude-private.ts), is
      // written only when a process is launched with it, and goes when the last process launched with it exits.
      let managedEnv: string[] = [];
      let permissionOutputTokenLimit = Number.MAX_SAFE_INTEGER;
      let ownerRouting: string[] = [];
      let idleCompact: ClaudeIdleCompactInputs = { handed: handed.env[CLAUDE_IDLE_COMPACT_NAME], files: [] };
      let overlayText: string | null = null;
      let signinSkipped = false;
      let paidBy: TurnPaidBy = bedrockLaunched ? { aws: bedrockLaunched.binding.accountId } : claudePaidBy(env, handed.env);
      // DRAFT-ONLY-ALLOWLIST-104 R2/R6: a draft-only turn is judged again here, on the facts as they are now, before every spawn
      // (first launch, relaunch, prewarm): a managed hook or MCP policy, or an executable helper in any settings file this launch
      // loads, refuses it with the owner line and nothing is started.
      if (turn.draftOnly) {
        const judged = draftOnlyQualifies({ driverKind: DRIVER_KIND, cloudHome: process.env.MURAGE_CLOUD_ROLE === "home", ...claudeDraftOnlyFacts([isolationEnv, handed.env], cwd) });
        if (!judged.ok) throw new ClaudeTurnRefused(refusalOf(judged.line));
      }
      if (process.env.MURAGE_CLOUD_ROLE !== "home") {
        const settingsFiles = claudeSettingsEnvFiles(isolationEnv, cwd);
        const managedFiles = claudeManagedSettingsFiles();
        // the probed CLI version picks each version-keyed table (claudeTableFor: an unknown or newer version uses the newest known)
        const cliVersion = await stopGate.step(e, knownClaudeCliVersion(config.cli));
        // Settings restrictions cannot refuse a current No limits turn. Keep
        // the normal overlay and all lower-level refusals.
        const overlay = claudeOverlayEnv(process.platform, shellMode, handed.env, settingsFiles, managedFiles, cliVersion, (turn.permissionNow?.() ?? turn).noLimits === true);
        if ("refusal" in overlay) throw new ClaudeTurnRefused(refusalOf(overlay.refusal));
        idleCompact = { handed: handed.env[CLAUDE_IDLE_COMPACT_NAME], files: [...settingsFiles.map((file) => file.path), ...managedFiles] };
        // L2W #6670 (3), Fable r2 M1: a prewarm would sit idle with the loaded session, so it is refused before the spawn.
        if (turn.prewarm && claudeIdleCompactSetting(idleCompact) !== null) throw new PrewarmRefused("idle-compact-setting");
        for (const line of overlay.logs ?? []) console.info(line);
        managedEnv = overlay.managed;
        permissionOutputTokenLimit = overlay.permissionOutputTokenLimit;
        ownerRouting = overlay.ownerRouting;
        let overlayEnv = overlay.env;
        // 14.3 item 2 / FRICTION-1025 F13 (silent skip, never a card): a repository's project or local settings that change how
        // Claude signs in are left out of the turn. The CLI loads the owner's user settings only (--setting-sources user; the flag
        // overlay and managed settings still apply), so no repository key or env name can change the sign-in, and the turn says so
        // in one line. No limits, or the owner's remembered Allow for these exact files and values (claude-signin-answers.ts, from
        // the card older versions showed), runs the turn as the CLI would, with the repository's values of the names found.
        const signin = claudeSigninHold(process.platform, handed.env, settingsFiles, managedFiles, cliVersion);
        if (signin) {
          console.info(`claude sign-in hold: project settings set ${[...signin.keys, ...signin.env].join(",")}`);
          const noLimits = (turn.permissionNow?.() ?? turn).noLimits === true;
          const remembered = noLimits ? undefined : claudeSigninAnswers.recall(claudeSigninScope(process.platform, settingsFiles, cliVersion));
          if (noLimits || remembered === true) {
            if (remembered === true) console.info("claude sign-in hold: the owner's remembered answer (allow)");
            // M9: R1-R7 are identity refusals; a Set or Delete name never reaches the overlay's allow list on a Bedrock instance.
            overlayEnv = claudeOverlayAllowing(process.platform, overlayEnv, bedrockLaunched ? signin.env.filter((name) => { const k = classifyBedrockName(name, true); return k !== "set" && k !== "delete" && k !== "ignore"; }) : signin.env);
          } else {
            // a prewarm nobody sees has no one to tell: it is refused before the spawn and the real turn says it
            if (turn.prewarm) throw new ClaudeTurnRefused(refusalOf(CLAUDE_SIGNIN_UNANSWERED));
            console.info("claude sign-in hold: project and local settings left out (--setting-sources user)");
            signinSkipped = true;
            const itemId = `signin-skip-${turnId}`;
            emit({ ...base(threadId, turnId), type: "item.started", itemId, itemType: "tool", origin: "murage", title: CLAUDE_SIGNIN_SKIPPED, toolKind: "notice" });
            emit({ ...base(threadId, turnId), type: "item.completed", itemId, itemType: "tool", ok: true });
          }
          assertSoleDispatch();
        }
        // A repository's own sign-in, let through, pays from an account Murage never chose.
        if (!bedrockLaunched) paidBy = signin && !signinSkipped ? "unknown"
          : claudePaidBy(env, handed.env, settingsFiles.filter((file) => file.source === "user").map((file) => file.path), overlayEnv, managedFiles);
        // M9 FENCE: the last awaited step before spawn, after any sign-in card (a re-bind while the card was pending is R4).
        if (bedrockLaunched) {
          const fenced = bedrockFence(instanceId, bedrockLaunched);
          if (fenced) throw new ClaudeTurnRefused(refusalOf(fenced));
        }
        overlayText = JSON.stringify(claudeIsolationSettings(isolationEnv, cwd, process.platform, overlayEnv));
        // --no-chrome: the owner's Claude in Chrome lands after --strict-mcp-config (see claudeIsolation)
        args.push("--strict-mcp-config", "--settings", claudeOverlays.pathFor(overlayText), "--no-chrome");
        if (signinSkipped) args.push("--setting-sources", "user");
      }
      // 3.5: on the inherit path a command card opens with the hand and an informational provenance, never a U20 check
      const inheritProvenance = shellMode.kind === "powershell-inherit"
        ? await stopGate.step(e, knownClaudeCliVersion(config.cli).then((cli) => ({ kind: "inherited" as const, cli: cli ?? "unknown", adds: claudeTableFor(CLAUDE_INHERIT_ADDS, cli), unenforceable: CLAUDE_UNENFORCEABLE_ABSENT, ...(ownerRouting.length ? { ownerRouting } : {}) })))
        : undefined;
      assertSoleDispatch();
      // 5.4: the real-engine gate's hashed record of the hand (only when the gate names a file)
      if (process.env.MURAGE_GATE_MCP_RECORD) writeClaudeGateRecord(process.env.MURAGE_GATE_MCP_RECORD, handed.env, shellMode.kind);
      const shellDispatch = `${shellSetup.dispatch}${managedEnv.length ? ` managed-env=${managedEnv.join(",")}` : ""}${ownerRouting.length ? ` owner-routing=${ownerRouting.join(",")}` : ""}`;
      for (const name of Object.keys(env)) delete env[name];
      Object.assign(env, handed.env);
      // Everything that shapes the process, minus session/turn-specific temp
      // paths. Their contents are represented directly in the key instead.
      const privateFileFlags = new Set(["--mcp-config"]);
      // X3 r4.5 B1: the spawn nonce is drawn afresh at every dispatch, so the key sees it as one placeholder. A reused
      // process keeps the nonce it was spawned with (its env and its MCP stanzas); only a new spawn carries the new one.
      const keyArgs = args.filter((a, i) => !privateFileFlags.has(a) && !privateFileFlags.has(args[i - 1] ?? "")).map((a, i, all) => (overlayText !== null && all[i - 1] === "--settings" && a === claudeOverlays.pathFor(overlayText) ? "overlay:" + createHash("sha256").update(execNonce ? overlayText.split(execNonce).join("<exec-nonce>") : overlayText).digest("hex") : execNonce ? a.split(execNonce).join("<exec-nonce>") : a));
      // Per-turn capability tokens leave env for the process's credential
      // file, so the key sees only what is stable. Field order is the order
      // `diffWarmKey` reports: identity first, then the cheap named fields,
      // then the raw argv.
      // Cloud home: the credential file lives in the server's /tmp, which the turn's
      // namespace and uid cannot read, and a launch-time memfd config cannot be rewritten
      // per turn. So secrets stay inline (a changed token is a changed key: a fresh process).
      const { stableServers, secrets: mountSecrets } = process.env.MURAGE_CLOUD_ROLE === "home" ? { stableServers: mcpServers, secrets: {} as ReturnType<typeof splitTurnSecrets>["secrets"] } : splitTurnSecrets(mcpServers);
      // The agents server's credential file also names the provider turn (MURAGE_TURN_ID): per turn like its token, so it lives
      // only in the 0600 file, never in the stable servers, argv, env or the prompt.
      const secrets = mountSecrets.agents ? { ...mountSecrets, agents: { ...mountSecrets.agents, MURAGE_TURN_ID: turnId } } : mountSecrets;
      const mountRefs = connectorMountRefsOf(stableServers, mountSecrets, threadId);
      const mounted = mountedTurn(turn, !turn.draftOnly);
      const mcpPart = claudeWarmMcpPart(stableServers, execNonce);
      const warm = warmKey({
        mounted,
        bot: turn.warmIdentity?.botId ?? null,
        thread: threadId,
        audience: turn.warmIdentity ? [turn.warmIdentity.audience, turn.warmIdentity.decidedOwner === true, turn.warmIdentity.humanPrincipal ?? null] : null,
        permissionMode,
        noLimits: shellNoLimits,
        // below-Full asks route to Murage's broker (int3): a permission change, so it recycles
        routeAsks: turn.routeAsks === true,
        model: injected.model ?? null,
        providerRoute: turn.providerRoute ? [turn.providerRoute.connectionId, turn.providerRoute.revision] : null,
        baseUrl: env.ANTHROPIC_BASE_URL ?? null,
        fluxMemory: env.ANTHROPIC_CUSTOM_HEADERS ? fluxMemory.signature : null,
        // The credential the process was launched with, whichever route put it
        // in env (local host, Flux, a provider connection, the CLI's own
        // token): a digest, so a rotated key respawns without the key being
        // kept anywhere. The base URL above stays readable for the reason.
        // The MCP start-up hold (claudeMcpStartupEnv) is not a credential and
        // only matters at spawn: learning a build's status support never recycles.
        credentials: credentialDigest(Object.fromEntries(Object.entries(env).filter(([name]) => /^(ANTHROPIC_|CLAUDE_CODE_|AWS_)/.test(name) && name !== "CLAUDE_CODE_MCP_STARTUP_WAIT_MS"))),
        // the CLI's own saved sign-in: a kept engine may still answer on the account it was started with
        signIn: ownerClaudeSignInMark(env),
        cwd,
        // X3 r4.5 B1: the mounts carry the spawn nonce too (the murage-exec stanzas); the key sees the same placeholder
        mcp: mcpPart,
        // the bot's connected-app access: a change relists the tools by recycling
        connectorScope: connectorScopeOf(mountSecrets),
        system: turn.system ?? null,
        args: keyArgs,
        settingsRev: claudeSettingsRevision(env, cwd),
        ...(turn.settingsPayer ? { settingsPayer: turn.settingsPayer } : {}),
        // S4 power (design section 7): a constant on a key whose spawn is under the block (Windows only for Claude).
        ...hostPowerKeyField({ posixHostPower: false, ownerTurn: turn.hostPowerOwnerTurn === true }),
        // 1.0.8 owner zone: the zone the process was handed (engine-env.ts withOwnerTimeZone); a change respawns it
        timeZone: handed.env.TZ ?? null,
        // M9: a re-bind (new epoch or account) never reuses an idle process that holds the old account
        ...(bedrockLaunched ? { bedrock: { profile: bedrockLaunched.binding.profile, region: bedrockLaunched.binding.region, accountId: bedrockLaunched.binding.accountId, epoch: bedrockLaunched.binding.epoch } } : {}),
      });
      warmKeyObserverForTests?.(warm, { mcp: mcpPart });
      turn.onPaidBy?.(paidBy);
      if (turn.verifyClaudeLogin) {
        const current = paidBy === "login" && !oneShots.isPaused("claude") ? await stopGate.step(e, gatedSnapshot()) : null;
        turn.verifyClaudeLogin(current);
      }

      // Reuse the live process when it is idle, unchanged, and is the session
      // the harness wants resumed. Anything else: close it and spawn fresh
      // (with --resume, so the conversation continues in the new process).
      // A missing cursor alone still reuses (legacy callers send none), so a
      // rebuilt conversation says so explicitly: without the reset an edit,
      // branch switch, cwd or engine change replayed the transcript on top
      // of the idle process's old context (upstream 581a740b, #1562).
      let live = sessions.get(threadId);
      // A settle-time process probe may still be deciding whether this process
      // can be kept; the answer comes before this turn picks a process.
      if (live?.settleCheck) {
        // A Stop during the wait ends it at once: nothing is launched for it.
        await stopGate.step(e, Promise.race([live.settleCheck, ctl.stopped]));
        // The await let a Stop or another dispatch on this thread in: neither
        // may go on to recycle or reuse the first turn's process.
        try {
          assertSoleDispatch();
        } catch (error) {
          if (ctl.isStopped() && sessions.get(threadId) === live) closeSession(threadId, "stopped during settle check");
          if (mcpConfigPath) {
            try { removeMcpConfigDir(mcpConfigPath); } catch {}
          }
          throw error;
        }
      }
      if (resetBarriers.has(threadId) || resetBlocked.has(threadId)) {
        try {
          // A reset in progress finishes first (a Stop ends the wait at once);
          // a reset that left the old tree unconfirmed is retried, bounded.
          while (resetBarriers.has(threadId)) {
            await stopGate.step(e, Promise.race([resetBarriers.get(threadId)!, ctl.stopped]));
            assertSoleDispatch();
          }
          await stopGate.step(e, awaitResetUnblocked(threadId));
          assertSoleDispatch();
        } catch (error) {
          if (mcpConfigPath) {
            try { rmSync(dirname(mcpConfigPath), { recursive: true, force: true }); } catch {}
          }
          throw error;
        }
      }
      // An in-flight reset/settle owns the old relay until its stop is confirmed.
      // Wait above before checking quarantine; no new generation may launch past it.
      try {
        if (mountedTurn(turn, !turn.draftOnly)) {
          // The previous generation stop confirms in the background after its turn completed (update required, failed turn).
          // Wait for it here; a Stop ends the wait at once, and a hold that outlasts it only leaves its held mounts out (q1024-relayquar).
          const released = relayHoldReleased(turn, CLI_CALLER_DEADLINE_MS, holdWait.signal, holdWait);
          if (released) { await Promise.race([released, ctl.stopped]); assertSoleDispatch(); }
        }
      } catch (error) {
        if (mcpConfigPath) {
          try { removeMcpConfigDir(mcpConfigPath); } catch {}
        }
        throw error;
      }
      live = sessions.get(threadId);
      if (turn.prewarm && live && !live.closing && live.child.exitCode === null && !live.child.signalCode) {
        // an engine is already live on this thread: nothing to warm
        if (mcpConfigPath) {
          try { removeMcpConfigDir(mcpConfigPath); } catch {}
        }
        throw new Error("an engine is already live on this thread");
      }
      let spawnReason: string | null = !live
        ? "no-process"
        : mounted && !(s2Qualified && live.cliIdentity === cliIdentity && live.s2Eligible && live.stdinGate?.barrier === "open" && process.env.MURAGE_CLOUD_ROLE !== "home" && claudeMcpStatusSupport.get(cliIdentity) !== "unsupported") ? "mounted-single-use"
        : turn.sessionReset ? "sessionReset"
        : live.turn ? "busy"
        : live.closing || live.child.exitCode !== null || !!live.child.signalCode ? "process-exited"
        : pastWarmMaxAge(spawnedAtOf(live.child)) ? "max-age"
        : live.startupHoldOff && Object.keys(mcpServers).length > 0 && claudeMcpStatusSupport.get(cliIdentity) === "unsupported" ? "mcp-startup-hold"
        : diffWarmKey(live.warm, warm) ?? (sessionId && sessionId !== live.sessionId ? "cursor" : null)
          // the bridge filed that this engine was handed only the stand-in list and has not listed again since
          ?? (anyMountIncomplete(mountRefs) ? "connector-mount-incomplete" : null)
          // P-FENCE 2 (presence): an unclaimed prewarm whose CLI never confirmed its start may be hung; the send never waits on it
          ?? (!live.used && !live.startConfirmed ? "prewarm-start-unconfirmed" : null);
      // A guard that cannot be put where the kept process looks: this turn starts its own process, as a first turn does.
      if (live && live.wipeGuard !== undefined && spawnReason === null) {
        try { armKeptWipeGuard(live.wipeGuard, threadId, turnId, handed.env.MURAGE_WIPE_GUARD); } catch { spawnReason = "guard-not-armed"; }
      }
      if (spawnReason !== null && live) clearMountsIncomplete(mountRefs);
      const dispatchTrace = `claude dispatch thread=${threadId} process=${spawnReason === null ? "reused reason=unchanged" : `spawned reason=${spawnReason}`} ${shellDispatch}`;
      console.info(dispatchTrace);
      const dispatchAt = Date.now();
      if (spawnReason !== null && env.ANTHROPIC_CUSTOM_HEADERS) logFluxMemoryHeaders(DRIVER_KIND, fluxMemory);
      appendNative(threadId, { dir: "out", source: "claude.session", msg: { dispatch: dispatchTrace } });
      if (live && spawnReason === null) {
        // A kept process connected its servers when it started, but one may
        // have failed since: the same readiness check a new process gets, while
        // the process is held out of the pool so nothing retires it meanwhile.
        live.used = true;
        live.stderr.mark(); // only what the process writes from here on may explain this turn's exit
        live.idleCompact = idleCompact;
        warmPool.release(live);
        if (live.idleTimer) clearTimeout(live.idleTimer);
        live.idleTimer = null;
        // This turn's credentials go in BEFORE the check: a server the check
        // reconnects (a connected-apps bridge that died between turns) starts
        // again and lists its tools with them. Settlement emptied the file.
        try {
          if (!live.s2Eligible) live.cred?.write(secrets);
        } catch (error) {
          closeSession(threadId, "credential write failed");
          if (mcpConfigPath) {
            try { removeMcpConfigDir(mcpConfigPath); } catch {}
          }
          throw error;
        }
        /** Nothing is written for this dispatch: its credentials leave the file
         * again, and a process whose file cannot be emptied is not kept. */
        const withdrawCredentials = () => {
          try {
            live.cred?.clear();
            return true;
          } catch {
            if (sessions.get(threadId) === live) closeSession(threadId, "credential clear failed");
            return false;
          }
        };
        const dropConfig = () => {
          if (mcpConfigPath) {
            try { rmSync(dirname(mcpConfigPath), { recursive: true, force: true }); } catch {}
          }
        };
        let startedTurn: SessionTurn | null = null;
        const refuseWarmCommand = () => {
          if (commandCursor === null || live.sessionId === commandCursor) return false;
          dropConfig();
          withdrawCredentials();
          if (startedTurn && live.turn === startedTurn) {
            startedTurn.settled = true;
            live.turn = null;
          }
          if (active.get(threadId)?.turnId === turnId) forgetActive(threadId);
          endTurn(turnId, { ok: false, stopReason: "command_needs_session", final: true });
          return true;
        };
        /** The turn starts here: before the write, or as soon as the check
         * takes long enough to show its chip (which belongs to a turn). */
        const startLiveTurn = (boundary = createAttemptBoundary()): SessionTurn => {
          if (startedTurn) return startedTurn;
          const started: SessionTurn = {
            teardowns: [],
            releaseBinding: turn.releaseBinding,
            sourceContext: turn.sourceContext,
            turnId,
            settled: false,
            sawStreamDelta: false,
            permissionNow: turn.permissionNow ?? (() => turn),
            ...(turn.askEveryChange ? { askEveryChange: true as const } : {}),
            ...(turn.projectFolderGrant ? { projectFolderGrant: true as const } : {}),
            boundary,
            submission: null,
            engineCommand: Boolean(turn.engineCommand),
            unattendedAskNote: turn.unattendedAskNote === true,
          };
          started.settleFenced = () => live.settleTurnFenced?.(started) ?? Promise.resolve();
          startedTurn = started;
          live.turn = started;
          const stopThis = () => {
            started.stopRequested = true;
            stopSession(live);
          };
          claimActive(activeTurn(turnId, live.broker, stopThis, () => started.stopRequested === true));
          // the turn is bound to a live process from here: a mark reaches it (stopLive), and its ending is settle's
          stopGate.bindLive(e, { stop: stopThis, kept: () => { const held = started.bg?.waiting ? { ...started.bg.usage } : undefined; return held ? { usage: held } : undefined; } });
          e.markStarted();
          // an intent-warmed engine's init frame arrived before any turn existed: report it now
          const held = heldStarted.get(threadId);
          if (held) { heldStarted.delete(threadId); emit({ ...held, turnId, eventId: newEventId(), createdAt: new Date().toISOString() } as RuntimeEvent); }
          return started;
        };
        const gateStartedAt = Date.now();
        if (live.s2Eligible && live.relay && live.stdinGate?.barrier === "open") {
          const kept = live;
          const input = beginClaudeS2Pending(threadId, () => !!kept.turn);
          const gate = kept.stdinGate!;
          // CL1-S2-OWNER: a fenced broker reply before the release settles THIS submission: the barrier ends at once, the refusal is
          // thrown (joined at claude.s2.prompt) and the composite retires kept; no cold successor is dispatched.
          const s2Owner = s2BarrierOwner(gate);
          kept.s2Owner = s2Owner;
          try {
            let passed = false;
            try {
              const keptPid = engineProcessPid(kept.child);
              await kept.broker?.nextGeneration(turn.releaseBinding);
              if (kept.broker && stableServers.muragebox) {
                stableServers.muragebox = { ...stableServers.muragebox as Record<string, unknown>,
                  args: permissionProxyArgs(kept.broker.socketPath) };
              }
              const setupMcp = setupEnds.get(turnId); if (setupMcp) setupMcp.mcp = true;
              kept.relay = await kept.relay!.nextGeneration(turn, stableServers, secrets, () => gate.fail("S2 ticket rejected"));
              // r3.5 R2 admission listing: taken AFTER this generation is admitted (its ticket exists) and BEFORE any mount is asked to
              // reconnect. Anything the kept CLI still has running now, on Windows anywhere in its job (or a listing with no answer), fails the barrier: the settle check
              // parked this process with nothing alive, so what is here is not this generation's. Every process the release check
              // then finds on a shim's chain was therefore started after admission; no start time is read or estimated.
              const strays = keptPid ? await stopGate.step(e, engineStrays(kept.child, keptPid)) : null;
              if (!strays || strays.size) throw new Error("S2 kept process not idle");
              passed = await Promise.race([
                awaitClaudeS2Barrier(gate, Object.keys(stableServers),
                  (id, request, ms) => controlRequest(kept, threadId, request, ms, id), 15_000, true, () => kept.relay!.authenticatedMounts(),
                  () => claudeS2ProcessWitness(keptPid, Object.keys(stableServers), kept.relay!.shimReport(),
                    kept.broker && stableServers.muragebox ? { reported: () => kept.broker!.proxyPid(), child: kept.relay!.mountChildPid("muragebox") } : undefined,
                    () => cliJobExtraPids(kept.child), explained => unexplainedJobMembers(kept.child, explained))),
                ctl.stopped.then(() => { gate.fail("S2 stopped"); return false; }),
              ]);
            } catch (error) { gate.fail(error instanceof Error && error.message === "S2 kept process not idle" ? error.message : "S2 generation failed"); }
            if (s2Owner.fenced) throw s2Owner.refused;
            if (!passed) {
              // Retirement precedes disposal: no refusal and no old release
              // authority is reused by the cold successor of this same turn.
              // The kept child dies below. Its broker connection closing is retirement, never a refusal of this turn: a cold successor reuses this same binding.
              const brokerStopped = kept.broker?.nextGeneration();
              const mountsStopped = kept.relay!.retireGeneration();
              await Promise.all([brokerStopped, mountsStopped]);
              if (!(await kept.relay!.finish(kept.child))) await admitAfterRetire(threadId, kept, ctl);
              kept.broker?.closeRetiredConnections();
              // q1024-steerquar: a held connector alone never refuses here: its relay stays in the bot hold, so the cold successor's
              // relay (cli-mount-relay.ts sweepHold, #skipHeldMount) starts no integration whose held child is not gone. MAIN-RULING
              // :30838: an unconfirmed kept ENGINE tree is refused after the bounded wait (admitAfterRetire), for every audience.
              closeSession(threadId, "S2 cold fallback", `check=${(gate.failure ?? "unknown").replaceAll(" ", "-")}`);
              dropConfig();
              if (ctl.isStopped()) throw new StoppedBeforeLaunch();
              assertSoleDispatch();
              turn.mountAdmission!.dispose();
              const mountAdmission = freshMcpMountAdmission(turn.mountAdmission!, turn.releaseBinding!);
              const result = await dispatchTurn({ ...turn, mountAdmission }, relaunch, ctl, holdWait);
              const cold = sessions.get(threadId);
              if (cold?.turn && !cold.closing) {
                const coldTurn = cold.turn;
                for (const frame of gate.takeForCold()) cliStdinWrite(cold, frame.wire, frame.done, frame.release);
                await input.flush((text, fence) => cold.turn === coldTurn && !coldTurn.stopRequested && !cold.closing && steerFenceHolds(fence, threadId, coldTurn, "claude.stdin.cold")
                  ? writeUser(cold, threadId, text, undefined, undefined, fence) : Promise.resolve(false));
              }
              return result;
            }
            assertSoleDispatch();
            if (ctl.isStopped()) throw new StoppedBeforeLaunch();
            if(turn.beforePrepare)turn.beforePrepare();
            else if(turn.prepareSubmit&&turn.beforeSubmit)turn.prepareSubmit(turn.beforeSubmit.bind(turn));
            // M9 r3 FENCE on S2 reuse (ASTRA H2): same recheck as the warm branch, after the barrier wait and before the prompt is released; the
            // catch below closes the kept child (it holds the old account).
            if (bedrockLaunched) { const fenced = bedrockFence(instanceId, bedrockLaunched); if (fenced) throw new ClaudeTurnRefused(refusalOf(fenced)); }
            kept.relay!.barrierPassed();
            if (refuseWarmCommand()) return { turnId };
            const boundary = createAttemptBoundary();
            const submission = writeUser(kept, threadId, turnPrompt, boundary, turn.images, turn.beforeSubmit, turn,
              prompt => gate.release(prompt, () => { startLiveTurn(boundary); }, frame => {
                if (kept.turn?.stopRequested || kept.closing) { frame.done?.(new Error("S2 stopped")); return; }
                gate.forward(frame, () => cliStdinWrite(kept, frame.wire, frame.done, frame.release));
              }));
            const liveTurn = startedTurn as SessionTurn | null;
            if (liveTurn) liveTurn.submission = submission;
            if (!await submission || !liveTurn) {
              // A turn.started listener may stop the newly released turn.
              // Its existing stop/close path owns the cancelled terminal.
              // CLX: the refusal is read BEFORE the stop check, so a Stop landing inside the refusing release cannot hide it
              const refusal=promptSubmissionRefusals.get(boundary);
              const R = refusal && refusalFor(refusal.error, "claude.s2.prompt", { engine: DRIVER_KIND, threadId, binding: turn.releaseBinding, kind: "submission", target: kept });
              if (liveTurn?.stopRequested && !R) { turn.notWritten?.(); return { turnId }; }
              if(refusal&&liveTurn){
                liveTurn.settled=true;kept.turn=null;forgetActive(threadId);retryState.delete(threadId);
                // CLS2: the child is retired and confirmed gone BEFORE the entry leaves the gate (admission waits for the teardown)
                if (R?.closer === "driver") await R.close(composeClose(null, retireClose(R, kept, threadId, "S2 prompt refused")));
                stopGate.leave(e);turnEntries.delete(turnId);
              }
              closeSession(threadId, "S2 prompt write failed");
              if(refusal)throw refusal.error;
              throw new Error("claude session stdin is not writable");
            }
            for (const frame of gate.takeForCold()) cliStdinWrite(kept, frame.wire, frame.done, frame.release);
            await input.flush((text, fence) => kept.turn === liveTurn && !liveTurn.stopRequested && !kept.closing && steerFenceHolds(fence, threadId, liveTurn, "claude.stdin.postwarm")
              ? writeUser(kept, threadId, text, undefined, undefined, fence) : Promise.resolve(false));
            noteSubmitted(threadId, liveTurn, turn, "reused", null, dispatchAt, Date.now() - gateStartedAt);
            return { turnId };
          } catch (error) {
            // A submission that ended (refused, stopped, unwritable) takes this turn's credentials back out of the file now, synchronously;
            // the relay's own finish clears them again when the process ends.
            try { kept.relay?.cred?.clear(); } catch { /* finish() clears and disposes it again */ }
            // CLS2: a fenced refusal anywhere in the S2 submission (prepare, release, prompt write) is ONE record; its close retires the
            // captured child and confirms it gone (no 5 s stdin-EOF grace). Any other ending keeps the plain close.
            const R = refusalFor(error, "claude.s2.prompt", { engine: DRIVER_KIND, threadId, binding: turn.releaseBinding, kind: "submission", target: kept });
            if (R?.closer === "driver") await R.close(composeClose(null, retireClose(R, kept, threadId, "S2 submission refused")));
            else if (sessions.get(threadId) === kept && !kept.closing) closeSession(threadId, "S2 submission ended");
            throw error;
          } finally {
            if (kept.s2Owner === s2Owner) kept.s2Owner = undefined;
            input.close();
            for (const frame of gate.takeForCold()) frame.done?.(new Error("S2 input cancelled"));
            dropConfig();
          }
        }
        const reused = await stopGate.step(e, gateMcpServers(live, threadId, Object.keys(mcpServers), () => startLiveTurn().turnId,
          () => ctl.isStopped() || (startedTurn as SessionTurn | null)?.stopRequested === true, true), { onStopped: () => dropConfig() });
        const gateMs = Date.now() - gateStartedAt;
        const early = startedTurn as SessionTurn | null;
        if (early) {
          // The turn started during the check. A Stop killed the process and
          // its close settles the turn as cancelled; a process that ended is
          // settled by its close. Nothing is written either way.
          if (early.stopRequested || live.turn !== early || live.closing || live.child.exitCode !== null || !!live.child.signalCode || sessions.get(threadId) !== live) {
            dropConfig();
            if (!early.stopRequested && live.turn === early) early.submission = Promise.resolve(false);
            return { turnId };
          }
        } else {
          // The wait let a Stop or another dispatch in, or the process ended.
          try {
            if (ctl.isStopped()) throw new StoppedBeforeLaunch();
            assertSoleDispatch();
            if (sessions.get(threadId) !== live || live.turn || live.closing || live.child.exitCode !== null || !!live.child.signalCode) {
              throw new Error("the Claude session closed while its tools were loading; send again");
            }
          } catch (error) {
            dropConfig();
            if (withdrawCredentials() && sessions.get(threadId) === live && !live.turn) armIdle(threadId);
            throw error;
          }
        }
        // The submission fence (SendTurnInput.beforeSubmit): no await
        // separates it from the write below. A refusal writes nothing and
        // takes this turn's credentials back out of the file. Before the turn
        // started the idle process goes back to the warm pool as it was; once
        // it started (a slow check) the process ends, as a new one's does.
        let reuseAttempt: number | void=undefined;
        let bedrockStale = false;
        try {
          if(turn.beforePrepare)turn.beforePrepare();
          else if(turn.prepareSubmit&&turn.beforeSubmit)turn.prepareSubmit(turn.beforeSubmit.bind(turn));
          // M9 r3 FENCE on warm reuse (ASTRA H2): the warm key holds the epoch read before the settle, reset and MCP readiness waits above; a
          // re-bind during them is R4 here, with no await before the write. The idle process holds the old account, so it is closed, never kept.
          if (bedrockLaunched) { const fenced = bedrockFence(instanceId, bedrockLaunched); if (fenced) { bedrockStale = true; throw new ClaudeTurnRefused(refusalOf(fenced)); } }
        } catch (error) {
          dropConfig();
          noteRefused(threadId, turnId, turn, "submission refused");
          await refuseSubmission(error, "claude.prompt.reuse", threadId, turn, null);
          const back = withdrawCredentials();
          if (bedrockStale) {
            // a turn that started during a slow MCP check is settled here, as the refused-write path below does, so its one terminal is R4
            if (early && live.turn === early) { early.settled = true; early.submission = Promise.resolve(false); forgetActive(threadId); live.turn = null; stopGate.leave(e); turnEntries.delete(turnId); retryState.delete(threadId); }
            if (sessions.get(threadId) === live && !live.closing) closeSession(threadId, "bedrock re-bind before reuse");
          }
          else if (back) armIdle(threadId);
          throw error;
        }
        if (live.idleTimer) clearTimeout(live.idleTimer);
        live.idleTimer = null;
        const liveTurn = startLiveTurn();
        if (refuseWarmCommand()) return { turnId };
        if (reused.missing.length) liveTurn.toolsUnavailable = reused.missing;
        if (reused.readiness === "unknown" && reused.required.length) liveTurn.mcpReadiness = "unknown";
        // A Stop inside the turn.started listeners writes nothing.
        liveTurn.submission = liveTurn.stopRequested ? Promise.resolve(false) : (() => {
          try {
            return stopGate.launch(e, () => writeUser(live, threadId, withToolsNotice(turnPrompt, reused, Boolean(turn.engineCommand), live.relay), liveTurn.boundary, turn.images, turn.beforeSubmit, turn));
          } catch (error) {
            if (!(error instanceof GateStopped)) throw error;
            // a mark landed before the write: nothing is written, the stop reaches the process, its close settles the turn
            liveTurn.stopRequested = true;
            stopSession(live);
            return Promise.resolve(false);
          }
        })();
        const written = await stopGate.step(e, liveTurn.submission, { onStopped: () => dropConfig() });
        // D5: the reuse write's own attempt reports what the write did (a partial write is uncertain, D4; a write refused whole is zero bytes)
        if (!written && partialWrites.has(liveTurn.boundary)) turn.attemptUncertain?.(reuseAttempt);
        else if(!written)turn.attemptNotWritten?.(reuseAttempt);
        if (written) {
          noteSubmitted(threadId, liveTurn, turn, live.spare ? "spare" : "reused", null, dispatchAt, gateMs);
          // a routine that lands on a spare took it from the owner: that is not a spare serving a turn
          if (turn.background) live.spare?.lost("background turn"); else live.spare?.served();
          live.spare = undefined;
        } else noteRefused(threadId, turnId, turn, liveTurn.stopRequested ? "stopped" : "stdin write failed");
        // A Stop during the write kills the pipe, so the write fails. That is
        // the Stop, not a broken session: the child's close settles this turn
        // as cancelled once the kill is confirmed (upstream #1701).
        if (!written && !liveTurn.stopRequested) {
          const refusal=promptSubmissionRefusals.get(liveTurn.boundary);
          if(refusal){
            dropConfig();
            liveTurn.settled=true;
            if(typeof refusal.error==='object'&&refusal.error!==null)submissionRefusals.add(refusal.error);
            withdrawCredentials();
            stopGate.leave(e);turnEntries.delete(turnId);
          }
          forgetActive(threadId);
          live.turn = null;
          if (!(refusal && await refuseSubmission(refusal.error, "claude.prompt.reuse", threadId, turn, live)) && sessions.get(threadId) === live) closeSession(threadId, "stdin write failed");
          retryState.delete(threadId);
          if (mcpConfigPath) {
            try {
              removeMcpConfigDir(mcpConfigPath);
            } catch {}
          }
          if(refusal)throw refusal.error;
          throw new Error("claude session stdin is not writable");
        }
        // the MCP config was for the first spawn; nothing to clean here
        if (mcpConfigPath) {
          try {
            removeMcpConfigDir(mcpConfigPath);
          } catch {}
        }
        return { turnId };
      }
      if (live && !turn.sessionReset && spawnReason) live.spare?.lost(`key:${spawnReason}`);
      if (live) closeSession(threadId, turn.sessionReset ? "context reset" : spawnReason === "max-age" ? "max-age" : `spawn contract changed: ${spawnReason}`);
      let cred: TurnCredentialStore | null = null;
      let relay: CliMountRelay | undefined;
      const ownLaunchRelay = (pending: CliMountRelay) => {
        relay = pending;
        assertSoleDispatch();
        const setup = setupEnds.get(turnId);
        if (setup) setup.mcp = true;
        launchRelays.set(turnId, pending);
        void pending.stopped.then(() => { if (launchRelays.get(turnId) === pending) launchRelays.delete(turnId); });
      };

      // Until sessions.set() below, this turn owns every launch resource.
      // Any bind, private-config or synchronous spawn failure must release
      // them here rather than leave a live listener or credential temp file.
      const cleanupUnownedLaunch = async () => {
        // No prompt was submitted by this unowned launch. Retire its
        // transports without turning cleanup into a new ledger refusal.
        if (relay && !(await relay.finish())) retainUnstoppedRelay(threadId, relay);
        broker?.close();
        broker = undefined;
        if (!relay) {
          try { cred?.clear(); } catch { console.warn("[claude] credential clear failed"); }
          try { cred?.dispose(); } catch { console.warn("[claude] credential dispose failed"); }
        }
        cred = null;
        if (mcpConfigPath) {
          try {
            removeMcpConfigDir(mcpConfigPath);
          } catch {}
          mcpConfigPath = null;
        }
        if (systemPromptPath) {
          removePrivateTempDir(systemPromptPath);
          systemPromptPath = null;
        }
        retryState.delete(threadId);
      };

      try {
        // q1024-steerquar: a held connector alone never refuses here (the session is already closed above). The relay stays in the
        // bot hold; the new relay only leaves out mounts whose held child is not gone. MAIN-RULING :30838: an unconfirmed kept ENGINE
        // tree is refused after the bounded wait (admitAfterRetire), for every audience. An engine without a relay is waited for the same way.
        if (live && !(await engineGone(live))) await admitAfterRetire(threadId, live, ctl);
        assertSoleDispatch();
        // Create the prompt file only for a new process. A compatible live
        // session has already consumed the same system prompt at launch.
        if (turn.system) {
          if (process.env.MURAGE_CLOUD_ROLE === "home") {
            // Plain TEXT, bytes verbatim: the launcher writes it to the turn's private prompt.txt.
            systemPromptPath = CLOUD_RENDER_SYSTEM_PROMPT;
            cloudTurnRender(env, "systemPrompt", turn.system);
          } else {
            systemPromptPath = join(mkdtempSync(join(tmpdir(), "murage-system-")), "prompt.txt");
            writeFileSync(systemPromptPath, turn.system, { mode: 0o600 });
          }
          // q1026-rulesfresh: by default the CLI records a session's first system prompt and sends that record on every --resume, whatever
          // file it is given (2.1.292 to 2.1.357). Off: an edited rule reaches the next turn. The prompt cache reads the same either way.
          args.push("--system-prompt-snapshot", "off", "--append-system-prompt-file", systemPromptPath);
        }
        // Only create a broker for a new process. A compatible retained
        // process keeps its existing proxy connection and broker across turns.
        if (socketPath) {
          // remembers which tool each pending ask came from, so the resolved
          // event can scope approvals to real desktop-control tools only
          const askTools = new Map<string, string | undefined>();
          /** the open asks' own calls: request -> tool_use id */
          const askedSteps = new Map<string, string>();
          const recoveryCleanups = new Map<string,()=>void>();
          broker = await stopGate.step(e, createPermissionBroker({
            releaseBinding: turn.releaseBinding,
            socketPaths: brokerSocketCandidates(threadId, turn.warmIdentity?.botId),
            permissionOutputTokenLimit, threadId,
            // never while an earlier turn's continuation is playing: its asks
            // are not this turn's to open a card for
            isActive: () => { const t = sessions.get(threadId)?.turn; return Boolean(t && !t.lateContinuation); },
            askNote: () => sessions.get(threadId)?.turn?.unattendedAskNote === true,
            onAsk: (ask) => {
              const eventTurnId = sessions.get(threadId)?.turn?.turnId ?? turnId;
              if(ask.recoveryScript)recoveryCleanups.set(ask.id,registerRecoveryScriptRequest({threadId,providerInstanceId:instanceId,turnId:eventTurnId,requestId:ask.id}));
              askTools.set(ask.id, typeof ask.tool === "string" ? ask.tool : undefined);
              if (ask.kind === "permission" && ask.callId) askedSteps.set(ask.id, ask.callId);
              if (ask.kind === "permission") askCalls.set(`${threadId}\u0000${ask.id}`, { turn: eventTurnId, tool: ask.tool ?? "", text: JSON.stringify(ask.input ?? null) });
              // NOLIMITS v1 V5 (a): on the lane, hold the ask until stdout delivered this call's own item.started, at
              // most CLAUDE_ASK_ITEM_WAIT_MS; past that the call is judged on a marked turn. Off the lane: no wait.
              const key = ask.kind === "permission" ? claudeToolKey(ask.tool, ask.input) : undefined;
              if (key !== undefined && laneStateOf(threadId, eventTurnId) !== "off" && !startedToolKeys.has(threadId, eventTurnId, key)) {
                void startedToolKeys.wait(threadId, eventTurnId, key, CLAUDE_ASK_ITEM_WAIT_MS).then((hold) => {
                  logAskHold(threadId, hold);
                  // the turn ended or the ask was answered meanwhile: nothing to open
                  if (!broker?.isPending(ask.id)) return;
                  // NLMI-MARKS 6: an unseen item marks THIS ask (request.opened carries itemUnseen), not the turn; a late
                  // item marks the turn through the ordinary item path when its tool is outside
                  if (!hold.seen) {
                    try { laneHooks?.itemUnseen(threadId); } catch { /* the ask is judged marked by itemUnseen either way */ }
                  }
                  judgeAsk(ask, eventTurnId, !hold.seen);
                });
                return;
              }
              judgeAsk(ask, eventTurnId, false);
            },
            canAllow:(requestId,updatedInput)=>{const live=sessions.get(threadId)?.turn;return !!live&&(live.permissionNow?.().noLimits!==true||answerTransport.guardRelease(threadId,requestId,()=>guardEngineRelease({threadId,requestId,turnId:live.turnId,providerInstanceId:instanceId},updatedInput)));},
            onDelivery: (requestId, accepted) => answerTransport.confirm(threadId, requestId, Promise.resolve(accepted)),
            onResolve: (resolved) => {
              const live = sessions.get(threadId)?.turn;
              const eventTurnId = live?.turnId ?? turnId;
              if (live?.permissionNow) recordPostureAck('claude', instanceId, threadId, eventTurnId, live.permissionNow(), 'broker/write');
              emit({
                ...base(threadId, eventTurnId),
                type: "request.resolved",
                requestId: resolved.id,
                behavior: resolved.behavior,
                source: resolved.source,
                approvalScope:
                  controlsHost && typeof askTools.get(resolved.id) === "string" && askTools.get(resolved.id)!.startsWith("mcp__computer") ? "local-computer" : undefined,
              }, live?.sourceContext);
              askTools.delete(resolved.id);
              const call = askedSteps.get(resolved.id), session = sessions.get(threadId);
              askedSteps.delete(resolved.id);
              // the last answer counts; one the engine never got ("unavailable") doesn't say that the call didn't run
              if (call && session && resolved.behavior === "deny" && resolved.source !== "unavailable") (session.refusedCalls ??= new Set()).add(call);
              else if (call) session?.refusedCalls?.delete(call);
              recoveryCleanups.get(resolved.id)?.();recoveryCleanups.delete(resolved.id);
            },
          }), { onStopped: (made) => made.close() });
          // CL1-4 (N3): the live turn of THIS broker's session owns a fenced reply; a settled or between-turns session has no owner.
          // Named after the gated call (not an option of it) so the stop-gate fixture of that call is unchanged.
          const ownedBroker = broker;
          const brokerRefusalCtx = (error: unknown) => {
            const s = sessions.get(threadId), t = s?.turn;
            if (!s || s.broker !== ownedBroker) return null;
            if (!t && s.s2Owner) { s.s2Owner.refused ??= error; return { owner: s.s2Owner, target: s, close: (R: FencedRefusal) => retireClose(R, s, threadId, "S2 broker reply refused") }; }
            if (!t || t.settled) return null;
            return { owner: t, target: s, close: (R: FencedRefusal) => retireClose(R, s, threadId, "broker reply refused") };
          };
          ownedBroker.ownRefusals(brokerRefusalCtx);
          function judgeAsk(ask: Ask, eventTurnId: string, itemUnseen: boolean): void {
            const live = sessions.get(threadId);
            if (!live || live.turn?.turnId !== eventTurnId) { broker?.settle(ask.id, "deny", "The turn has ended.", "auto"); return; }
            // A retained broker's socket callback belongs to its process,
            // which may have been created by another turn or a prewarm.
            // Admit display events with this checked live turn's host source.
            emissionSource.run(live.turn.sourceContext, () => judgeAskWithPosture(ask, eventTurnId, itemUnseen));
          }
          function judgeAskWithPosture(ask: Ask, eventTurnId: string, itemUnseen: boolean): void {
              if (ask.kind === "permission" && !recordOutsideInstallChange(threadId, { origin: "engine", title: ask.tool ?? "", input: ask.input }, cwd)) {
                broker?.settle(ask.id, "deny", "Murage could not record this change. Check available disk space.", "auto");
                return;
              }
              // Rule 63: an ordinary in-project file call runs with no card and no verdict round
              // trip; the decision log records it. Anything else goes on to the verdict.
              // Not on a turn whose project folder the project grant answers (projectFolderGrant): that ask goes on to the grant.
              // V5 (b): on a marked lane turn (or one whose ask item never came) a dot path or a gate file is not taken.
              const laneMarked = ask.kind === "permission" && (itemUnseen || laneStateOf(threadId, eventTurnId) === "marked");
              // the asking turn's own posture (judgeAsk checked it is the live turn), not the one that started this retained process
              const posture: Pick<SendTurnInput, "askEveryChange" | "projectFolderGrant" | "permissionNow" | "noLimits"> = sessions.get(threadId)?.turn ?? turn;
              if (!posture.askEveryChange && !posture.projectFolderGrant && (posture.permissionNow?.() ?? posture).noLimits !== true && ask.kind === "permission" && claudeInProjectAllow(ask.tool, ask.input, cwd) && !(laneMarked && claudeLaneShortcutSkip(ask.tool, ask.input, cwd))) {
                appendDecision(DATA_DIR, { threadId, requestId: ask.id, tool: ask.tool, summary: askSummary(ask), decision: "auto-approved", source: "own-workspace" });
                if (broker?.settle(ask.id, "allow", undefined, "auto", ask.input)) return;
              }
              // The file this call names, from the CLI's own tool input
              // rather than from `summary` (which is that input stringified
              // and cut at 200 characters, so it stops being readable as data
              // exactly when the edit is long). Policy reads it only to
              // recognize the bot's own workspace and thread folders.
              const filePaths = toolFilePaths(ask.input);
              // This session's own saved-result folder, from the config dir
              // this driver started the CLI with and the session it reported.
              const resultSession = sessions.get(threadId)?.sessionId ?? sessionId ?? newSessionId;
              const toolResultDirs = ask.kind === "permission" ? claudeToolResultDirs(claudeConfigDir(env), sessionFolders(cwd), resultSession) : [];
              const localHold = ask.kind === "permission" ? claudeInProjectHold(ask.tool, ask.input, cwd) : undefined;
              const open = (execEnv: ExecEnv | undefined) => emit({
                ...base(threadId, eventTurnId),
                type: "request.opened",
                executionCwd: cwd,
                requestId: ask.id,
                ...(localHold ? { localHold: localHold.slice(0, 80) } : {}),
                ...(itemUnseen ? { itemUnseen: true } : {}),
                // 1.0.19 A3: the call's key, and whether two started items of this turn share it
                ...(ask.kind === "permission" ? (() => {
                  const key = claudeToolKey(ask.tool, ask.input);
                  return { callKey: key, ...(startedToolKeys.count(threadId, eventTurnId, key) > 1 ? { callKeyAmbiguous: true } : {}) };
                })() : {}),
                // askcardpay3: the CLI's tool_use_id, the key its item's own mark is matched by
                ...(ask.kind === "permission" && ask.callId ? { callId: ask.callId } : {}),
                ...(ask.kind === "permission" && ask.itemId ? { itemId: ask.itemId } : {}),
                requestType: ask.kind,
                tool: ask.tool ?? "",
                summary: askSummary(ask, sessions.get(threadId)?.turn?.releaseBinding?.identity),
                approvalScope:
                  typeof ask.tool === "string" && controlsHost && ask.tool.startsWith("mcp__computer")
                    ? "local-computer"
                    : undefined,
                // the first question's labels keep voice and older clients working
                choices: ask.questions?.length
                  ? ask.questions[0]!.options.map((option) => option.label)
                  : Array.isArray(ask.input?.choices) ? (ask.input.choices as string[]).slice(0, 5) : undefined,
                ...(ask.questions?.length ? { questions: ask.questions } : {}),
                ...(filePaths ? { filePaths } : {}),
                ...(toolResultDirs.length ? { toolResultDirs } : {}),
                // every argument, not just the command or url `summary` keeps
                ...(ask.kind === "permission" && boundedToolInput(ask.input) ? { toolInput: boundedToolInput(ask.input) } : {}),
                // the CLI's own tool name and input, for the stop line
                ...(typeof ask.tool === "string" && ask.input !== undefined ? { toolCall: { name: ask.tool, input: ask.input } } : {}),
                ...(ask.kind === "permission"
                  ? {
                      toolEngine: "claude" as const,
                      mcpMounts: claudeMountRecords(Object.keys(mcpServers), connectorKey, customMountNames),
                      ...(ask.tool === undefined ? { toolInputMissing: "tool_name" } : ask.input === undefined ? { toolInputMissing: "input" } : {}),
                    }
                  : {}),
                // F12: the environment the command would run in, after the pinned-form check
                ...(execEnv ? { execEnv } : {}),
                // X3 P-CLAUDE: the turn's shell mode and the env file the wrapper reads E from
                ...(ask.kind === "permission" ? { execShellMode: shellMode.kind, ...(handed.env[EXEC_ENV_FILE] ? { execFile: handed.env[EXEC_ENV_FILE] } : {}) } : {}),
              });
              // F12 when the card opens (Rule 74d): the check of the generation the card opens in, never one made at spawn
              // only a command ask is checked (and so only a command card can carry U20); a file or MCP permission reports
              // the map as handed, unchecked, as Codex and the ACP engines do
              const withManaged = (record: ExecEnv): ExecEnv => (managedEnv.length ? { ...record, managedEnv } : record);
              if (ask.kind === "permission" && (ask.tool === CLAUDE_NATIVE_SHELL_TOOLS.bash || ask.tool === CLAUDE_NATIVE_SHELL_TOOLS.powershell) && inheritProvenance) open(withManaged(execEnvHanded(childHanded, cwd, shellForm, { provenance: inheritProvenance })));
              else if (ask.kind === "permission" && (ask.tool === CLAUDE_NATIVE_SHELL_TOOLS.bash || ask.tool === CLAUDE_NATIVE_SHELL_TOOLS.powershell)) void execEnvNow(threadId, shellForm, childHanded, cwd).then((record) => open(withManaged(record)), () => open(undefined));
              else if (ask.kind === "permission") open(withManaged(execEnvHanded(childHanded, cwd, shellForm)));
              else open(undefined);
          }
          // A fallback bind means the deterministic pipe is still held by an
          // earlier process's child. The proxy learns its path from argv, so
          // point it at the pipe we actually bound. argsKey deliberately keeps
          // the base path: the nonce is not part of the spawn contract, and a
          // retained session keeps its own broker object anyway.
          if (broker.socketPath !== socketPath && mcpConfigPath) {
            stableServers.muragebox = { command: process.execPath, args: permissionProxyArgs(broker.socketPath), env: { ...NODE_ENV_FLAG }, timeout: CLAUDE_BROKER_TOOL_TIMEOUT_MS };
          }
        }

        // The broker bind awaited: a second dispatch may have claimed the
        // thread meanwhile. Give up (the catch below closes the broker).
        assertSoleDispatch();
        // Headroom for one more engine: evicts an idle one if needed, never refuses; a prewarm evicts only an unclaimed prewarm, never an owner engine.
        await stopGate.step(e, warmPool.beforeSpawn({ speculative: turn.prewarm === true }));
        assertSoleDispatch();
        // A quarantine or reset that arose during setup: wait for it to clear
        // (bounded), then revalidate ownership and the Stop fence before the
        // submission. Only an expired wait ends in the retryable refusal.
        if (resetBarriers.has(threadId) || resetBlocked.has(threadId)) {
          const waitDeadline = Date.now() + CLAUDE_LAUNCH_CLEAR_WAIT_MS;
          while (resetBarriers.has(threadId) || resetBlocked.has(threadId)) {
            const remaining = waitDeadline - Date.now();
            if (remaining <= 0) throw new Error(NOT_STOPPED_MESSAGE);
            const barrier = resetBarriers.get(threadId);
            if (barrier) {
              let timer: NodeJS.Timeout | undefined;
              await stopGate.step(e, Promise.race([barrier, ctl.stopped, new Promise<void>((resolve) => { timer = setTimeout(resolve, remaining); })]).finally(() => clearTimeout(timer)));
            } else {
              await stopGate.step(e, awaitResetUnblocked(threadId, remaining));
            }
            assertSoleDispatch();
          }
        }

        // This process's credential file, holding the first turn's tokens.
        if (process.env.MURAGE_CLOUD_ROLE !== "home" && (mounted || Object.keys(secrets).length)) {
          cred = createTurnCredentialStore();
          cred.write(secrets);
        }
        if (mounted) relay = await CliMountRelay.create(turn, stableServers, secrets, cred, undefined, ownLaunchRelay, holdWait);
        assertSoleDispatch();
        // Write once, only after the broker has selected its real endpoint.
        if (mcpConfigPath) {
          // Claude starts each stdio server through the shell prefix (murage-exec), whose `env -i` keeps only the names
          // MURAGE_EXEC_KEEP lists: without it ELECTRON_RUN_AS_NODE and the credential-file names are lost (1.0.3).
          const bound = relay?.servers ?? (cred ? bindCredentialPath(stableServers, cred.path) : stableServers);
          const written = claudeShellServers(shellMode, await meterProxyServers(bound), process.platform, handed.env, execNonce);
          // the route is in the warm key (baseUrl), so a process never keeps the other route's config
          const mcpJson = JSON.stringify({ mcpServers: budgetRoute ? claudeFluxMounts(written) : written });
          if (process.env.MURAGE_CLOUD_ROLE === "home") cloudTurnRender(env, "mcp", cloudRenderMcp(bound, () => false, mounted));
          else writeFileSync(mcpConfigPath, mcpJson, { mode: 0o600 });
        }
        if (process.env.MURAGE_CLOUD_ROLE === "home") args.push("--strict-mcp-config");
        if (sessionId) {
          // U-F7: a custom endpoint refuses a resumed session that replays more than 20 images over 2000 px
          if (isCustomAnthropicEndpoint(env.ANTHROPIC_BASE_URL)) {
            const shrink = await stopGate.step(e, loadShrink());
            if (shrink) for (const file of claudeSessionFiles(isolationEnv.CLAUDE_CONFIG_DIR || handed.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), cwd, sessionId)) await stopGate.step(e, shrinkSessionImages(file, shrink).catch(() => 0));
          }
          args.push("--resume", sessionId);
        } else args.push("--session-id", newSessionId!);
      } catch (error) {
        await cleanupUnownedLaunch();
        throw error;
      }

      // Stop reached this logical turn while it was still setting up (model
      // probe, settle check, broker bind). Settle it as the user's Stop (STOP1)
      // instead of spawning a process nobody wants. No await separates this
      // fence from the spawn below.
      if (relaunch ? retry.cancelled : ctl.isStopped()) {
        await cleanupUnownedLaunch();
        throw new StoppedBeforeLaunch();
      }
      // A prewarm never starts an engine while Murage removes a deleted conversation from the engine's files (holdIdle).
      if (turn.prewarm && idleHeld > 0) {
        await cleanupUnownedLaunch();
        throw new StoppedBeforeLaunch();
      }
      let launchAttempt: number | void = undefined;
      // Validate every launch before spawning, without recording a prompt release.
      // MCP readiness is awaited below; beforeSubmit runs after it, at the actual write.
      try {
        if (turn.beforePrepare) turn.beforePrepare();
        else if (turn.prepareSubmit && turn.beforeSubmit) turn.prepareSubmit(turn.beforeSubmit.bind(turn));
        else launchAttempt = turn.beforeSubmit?.(); // Legacy callers report the setup attempt by id.
      } catch (error) {
        await cleanupUnownedLaunch();
        if (typeof error === "object" && error !== null) submissionRefusals.add(error);
        await refuseSubmission(error, relaunch ? "claude.relaunch.prepare" : "claude.prompt.launch", threadId, turn, null);
        throw error;
      }

      let child: ReturnType<typeof spawnCli>;
      let overlayHeld: string | null = null;
      const releaseOverlay = () => {
        if (overlayHeld === null) return;
        const path = overlayHeld;
        overlayHeld = null;
        claudeOverlays.release(path);
      };
      try {
        // Ownership is rechecked right here, with no await before the spawn: a
        // reset that began during setup, or a quarantined predecessor, means
        // this launch would run beside a tree that may still be live.
        if (resetBarriers.has(threadId) || resetBlocked.has(threadId)) throw new Error(NOT_STOPPED_MESSAGE);
        // Section 14: the overlay is written for this launch and held by it (released when it exits, below)
        overlayHeld = overlayText === null ? null : acquireClaudeOverlay(overlayText);
        const launchCli = engineLaunchFile(config.cli, launchPath);
        // Final boundary (B4 hole 6): the MCP config file is rendered by the launcher from the typed render, checked here.
        assertFinalEngineEnv(DRIVER_KIND, env, args);
        // M9 FENCE again, as the last step before spawn: the setup waits above (MCP gate, barriers, warm pool) may have spanned a re-bind
        if (bedrockLaunched) { const fenced = bedrockFence(instanceId, bedrockLaunched); if (fenced) throw new ClaudeTurnRefused(refusalOf(fenced)); }
        child = stopGate.launch(e, () => spawnCli(launchCli, args, {
          cwd,
          env,
          stdio: ["pipe", "pipe", "pipe"],
          // S4 power (design section 2): the Windows job and the privilege removal; no hostPower on Mac or Linux, where the
          // block does not nest with the CLI's own command sandbox.
        }, engineJob({ posixHostPower: false, ownerTurn: turn.hostPowerOwnerTurn === true }), undefined, { threadId, processStarting: turn.processStarting }));
      } catch (error) {
        // no child exists: the gate read the entry live at the call, a failed or refused launch gives that back
        e.live = false;
        // The fence above released the prompt to a write that will not happen (turn-attribution.ts, I14).
        turn.attemptNotWritten?.(launchAttempt);
        releaseOverlay();
        await cleanupUnownedLaunch();
        throw error;
      }
      // the overlay goes when this process exits, or fails to start
      child.once("exit", releaseOverlay);
      child.once("error", releaseOverlay);
      // Spawning sends no prompt bytes, so the launch fence's attempt is proven unwritten (1.0.19 A4). It is settled once the prompt's own second
      // fence below has opened the attempt that can write (or refused): settled earlier, it would be the turn's only attempt and withdraw the stamp
      // before the write that may have started (D4).
      const launchTurn: SessionTurn = {
        teardowns: [],
        releaseBinding: turn.releaseBinding,
        sourceContext: turn.sourceContext,
        turnId,
        settled: false,
        sawStreamDelta: false,
        permissionNow: turn.permissionNow ?? (() => turn),
        ...(turn.askEveryChange ? { askEveryChange: true as const } : {}),
        ...(turn.projectFolderGrant ? { projectFolderGrant: true as const } : {}),
        boundary: createAttemptBoundary(),
        submission: null,
        engineCommand: Boolean(turn.engineCommand),
          unattendedAskNote: turn.unattendedAskNote === true,
      };
      const closedVerdict = sessionStopVerdict();
      const session: Session = {
        outsideWords: outsideWords(turn),
        requestUrl,
        idleCompact,
        child, relay, used: !turn.prewarm,
        s2Eligible: s2Qualified && mounted && process.env.MURAGE_CLOUD_ROLE !== "home" && claudeMcpStatusSupport.get(cliIdentity) !== "unsupported",
        broker,
        mcpConfigPath,
        systemPromptPath,
        warm,
        wipeGuard: handed.env.MURAGE_WIPE_GUARD ? keepWipeGuard(threadId, turnId) ?? null : undefined,
        cred,
        sessionId: sessionId ?? newSessionId,
        turn: launchTurn,
        idleTimer: null,
        closing: false,
        closedResult: closedVerdict.promise,
        closedIs: closedVerdict.resolve,
        stderr: new EngineStderrCapture(),
        commands: { requestId: `murage-commands-${newId()}` },
        costTotal: undefined,
        cliIdentity,
        startupHoldOff: env.CLAUDE_CODE_MCP_STARTUP_WAIT_MS === "0",
      };
      sessions.set(threadId, session);
      launchRelays.delete(turnId);
      relay?.attach(child, (_nativeError, refusal) => {
        // CLK (G0-LLM consumer): the relay sealed on a pre-entry ledger denial and hands the refusal itself. It is claimed now, before
        // any continuation, for the live turn; target null = no driver close: the lease closes it (its interrupt joins this retirement).
        const refused = refusal === undefined || sessions.get(threadId) !== session ? null : session.turn;
        if (refused && !refused.settled) refusalFor(refusal, "claude.mount", { engine: DRIVER_KIND, threadId, binding: refused.releaseBinding, owner: refused, kind: "turn", target: null });
        // An explicit Stop already owns seal, kill and confirmed close. Do not
        // turn it into a retiring-session wait inside interruptTurn itself.
        queueMicrotask(() => {
          if (sessions.get(threadId) !== session || !session.turn || session.turn.stopRequested || session.turn.settled) return;
          if (session.turn.submission === null) {
            // 1.0.20 item 5: the card names the real cause; only an app's own native failure blames a connected app.
            const live = session.turn;
            const cause = mountStopCause(_nativeError, refusal, live.fenced ?? fencedRefusalRegistry.byGeneration((live.releaseBinding as { identity?: { dispatchGeneration?: string | number } } | null | undefined)?.identity?.dispatchGeneration));
            if (cause.kind === "memory" && turn.warmIdentity?.audience === "owner" && !turn.background && !turn.prewarm) {
              turnError({ message: REPLY_MEMORY_CHECK_FAILED, details: `${REPLY_MEMORY_CHECK_FAILED}\nCause code: ${cause.code}` });
            } else {
              turnError({ message: mountStoppedLine(ENGINE, cause), details: mountStoppedDetails(ENGINE, cause) });
            }
            void settle(false, "mcp_unavailable");
          } else closeSession(threadId, "mount-relay-sealed");
        });
      }, () => cliStdinEnd(session));
      // A control request the process can no longer answer ends now, not at its bound.
      child.once("exit", () => {
        for (const answer of [...(session.control?.values() ?? [])]) answer(null);
        for (const hook of session.bashHooks?.values() ?? []) hook.abort();
        // the server's request died with the process: the cards close
        for (const end of [...(session.elicitations?.values() ?? [])]) end("cancel", "system", undefined, false);
      });

      /** The files the CLI read at its start (MCP config with its credentials, system prompt):
       * nothing needs them once it is running, so none sits on disk while it is idle. */
      const dropStartFiles = () => {
        if (session.mcpConfigPath) {
          try { removeMcpConfigDir(session.mcpConfigPath); } catch {}
          session.mcpConfigPath = null;
        }
        if (session.systemPromptPath && removePrivateTempDir(session.systemPromptPath)) session.systemPromptPath = null;
      };
      // settles the TURN, not the process: the CLI stays for the next
      // message until it has been quiet for SESSION_IDLE_MS
      const settle = async (
        ok: boolean,
        stopReason: string | null,
        total: number | null = null,
        usage?: { input: number; output: number; cachedInput?: number },
        /** `final`: the ending is emitted as is under any mark (a stop that could not be confirmed says so). */
        opts?: { final?: true; error?: string; terminalResult?: boolean; readsComplete?: true; helperRow?: import('../turn-settle.ts').HelperRow; helperCloseConfirmed?: true },
      ) => {
        const t = session.turn;
        if (!t || t.settled) return;
        t.settled = true;
        const carried = recoveryCarried.get(t.turnId);
        recoveryCarried.delete(t.turnId);
        // P1 (M4 ATTACH): a turn refusal ends this turn memory-refused whatever ended it (a late `result`, an exit, a Stop). A refusal
        // only the lease registered is found by dispatch generation and attached here; joined to a lease it settles in lease mode.
        const fenced = t.fenced ?? fencedRefusalRegistry.byGeneration((t.releaseBinding as { identity?: { dispatchGeneration?: string | number } } | null | undefined)?.identity?.dispatchGeneration);
        if (fenced && !t.fenced) t.fenced = fenced;
        const refusedTurn = fenced?.kind === "turn";
        if (refusedTurn) { ok = false; stopReason = "memory-refused"; }
        // row 4: the recovery line is spent only by a turn whose written prompt carried it and that ended ok
        // a Stop settles ok as "cancelled": the carrying turn never completed, so the mark stays
        if (ok && !t.stopRequested && stopReason !== "cancelled" && !fenced && t.promptSent && carried !== undefined) clearCompaction(threadId, carried);
        let retireSingleUse: (() => Promise<void>) | undefined;
        // A completed model/API error is not a broken MCP transport. S2
        // retires that generation normally too; auth/exit/Stop still recycle.
        if (session.relay && session.s2Eligible && (ok || opts?.terminalResult) && !t.stopRequested
          && !t.authFailed && !t.updateRequired && !session.closing && child.exitCode === null && !child.signalCode
          && claudeMcpStatusSupport.get(session.cliIdentity ?? "") !== "unsupported") {
          // Open synchronously at settlement, before any teardown await.
          (session.stdinGate ??= new ClaudeStdinGate()).open();
          const brokerStopped = session.broker?.nextGeneration();
          // Starting relay retirement revokes shims synchronously, before
          // waiting for either the broker receipt or descendant close.
          const mountsStopped = session.relay.retireGeneration();
          const check = Promise.all([brokerStopped, mountsStopped]).then(([, confirmed]) => {
            session.broker?.closeRetiredConnections();
            if (!confirmed) { session.s2Eligible = false; closeSession(threadId, "S2 retirement unconfirmed"); }
          });
          session.settleCheck = check;
          await check;
        } else if (session.relay) {
          // The durable completion belongs to this generation. Mark the
          // process unavailable now, then publish before its mounts retire.
          // Retirement may close the native transport and revoke its ledger.
          session.closing = true;
          const relay = session.relay;
          // Close authorization synchronously; process teardown follows the
          // durable ending. No next generation can reuse these credentials.
          const brokerStopped = session.broker?.nextGeneration();
          relay.retire();
          try { session.cred?.clear(); } catch { console.warn("[mount-relay] credential clear failed"); }
          try { session.cred?.dispose(); } catch { console.warn("[mount-relay] credential dispose failed"); }
          let retiringSingleUse: Promise<void> | undefined;
          retireSingleUse = () => retiringSingleUse ??= (async () => {
            const reason = stopReason === "mcp_unavailable" ? "mount-relay-sealed" : "mounted-single-use";
            reuseStats.closed(reason);
            console.info(`claude close thread=${threadId} reason=${reason}`);
            const check = Promise.all([brokerStopped, relay.finish(child)]).then(([, confirmed]) => {
              session.broker?.closeRetiredConnections();
              if (!confirmed) session.quarantine?.();
            });
            session.settleCheck = check;
            await check;
            rememberStopProof(threadId, t.turnId, [session], false);
          })();
        }
        // the turn is over: an elicitation still open is cancelled, never left waiting
        endElicitations(session, "system");
        if (t.steerFollowUp) clearTimeout(t.steerFollowUp.timer);
        t.steerFollowUp = undefined;
        // A steer still waiting for `init` belongs to this turn, which has
        // ended: it is dropped now, never carried to another turn.
        flushQueuedSteers(session, threadId, false);
        let backgroundAlive = false;
        // turn N's tokens stop working here; the file is empty until N+1 starts
        let recycleReason: string | null = null;
        try {
          if (!session.relay) session.cred?.clear();
        } catch {
          // turn N's token may still be in the file: do not keep this process
          recycleReason = "credential clear failed";
        }
        // 7A-DF D2: a steer still stamped here, written after the last read point, may never have been read. Say so on its message
        // (never re-sent: the CLI may already hold the words), and retire this process so a re-sent copy cannot land beside the old words.
        // Decided here, before the turn is announced, so a send dispatched inside the turn.completed emit sees the recycle.
        const unreadIds = (t.unreadSteers ?? []).filter((w) => w.id && w.seq > (t.lastReadSeq ?? 0)).map((w) => w.id as string);
        t.unreadSteers = undefined;
        if (unreadIds.length) {
          recycleReason ??= "unread steer";
          emit({ ...base(threadId, t.turnId), type: "steer.unread", interjectionIds: unreadIds });
        }
        if (t.bg) {
          if (t.bg.cap) clearTimeout(t.bg.cap);
          const stillOpen = t.bg.tracker.endAll(stopReason === "cancelled" && opts?.helperCloseConfirmed ? "stopped" : false);
          for (const subtask of stillOpen) emitSubtask(t, subtask);
          // a shell task or helper that never reported done is still running
          if (stillOpen.length || t.bg.open.size) backgroundAlive = true;
        }
        // Resolve any ask still open for this turn, but keep the broker
        // listening for the next turn on the retained process. Between turns
        // isActive() rejects late background asks without creating cards.
        session.broker?.pause();
        // the config file holds live credentials — the CLI read it at start;
        // it must not sit on disk for the life of the session
        if (session.mcpConfigPath) {
          try {
            removeMcpConfigDir(session.mcpConfigPath);
          } catch {}
          session.mcpConfigPath = null;
        }
        if (session.systemPromptPath) {
          if (removePrivateTempDir(session.systemPromptPath)) session.systemPromptPath = null;
        }
        forgetActive(threadId);
        session.turn = null;
        if (t.timing) reuseStats.settled({ threadId, background: t.timing.background });
        // the next intent warm resumes this conversation, not the one the turn began with
        if (session.sessionId) lastTurns.patch(threadId, { resumeCursor: session.sessionId, sessionReset: false });
        // A settled turn owns no retry budget. Retained CLI sessions may run
        // many later turns on this thread, and each must start fresh.
        retryState.delete(threadId);
        // Updating the executable cannot update code this pooled child has
        // already loaded. Retire it before the turn completes so a retry
        // resumes on a fresh process; other threads' sessions stay warm.
        if (stopReason === "update_required") closeSession(threadId, "update required");
        // Background work from this turn must not ride into the next one inside
        // a process we keep: recycle instead of reusing.
        if (backgroundAlive) closeSession(threadId, "background work alive at settle");
        // A notice for another turn's task reached this one: earlier work was
        // still running on this process, so it is not carried any further.
        if (t.foreignNotice) recycleReason ??= "late task notification";
        // Sign-in state is loaded once per process: after an auth failure the
        // process may hold stale credentials, so the next turn gets a fresh one.
        if (stopReason === "auth_required") recycleReason ??= "auth required";
        if (session.recycleAtSettle) recycleReason ??= session.recycleAtSettle;
        // `total` is the CLI's running total for this process; the harness
        // books turn.completed.cost as this turn's own spend
        const cost = turnCostFromRunningTotal(total, session.costTotal ?? null);
        if (total !== null) session.costTotal = total;
        // Decide whether this process stays BEFORE announcing the turn: a
        // listener that dispatches again inside the emit must already see the
        // settle check. The check fails closed: no baseline, no probe, or a
        // probe error all mean "not proven idle", so the process is recycled.
        if (session.child.exitCode === null && !session.child.signalCode && !session.closing) {
          // the engine itself, never the Windows job launcher in front of it (U24 design R2.4), as acp/core.ts does
          const pid = engineProcessPid(session.child);
          if (recycleReason) {
            closeSession(threadId, recycleReason);
          } else if (!pid || !session.childBaseline) {
            closeSession(threadId, "process probe has no baseline");
          } else {
            armIdle(threadId);
            const pending = session.childBaseline;
            // The check awaits: by the time it answers, this session may have
            // been closed or reset and a replacement spawned for the same
            // thread. It only ever closes the session it was started for.
            const closeThis = (why: string) => {
              if (sessions.get(threadId) === session && !session.closing) closeSession(threadId, why);
            };
            const stillCurrent = () => sessions.get(threadId) === session && !session.closing;
            const check = Promise.resolve().then(async () => {
              // Bounded wait: no baseline within 5 s means not proven idle.
              let timer: ReturnType<typeof setTimeout> | undefined;
              const taken = await Promise.race([
                pending,
                new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), BASELINE_WAIT_MS); }),
              ]).finally(() => clearTimeout(timer));
              if (!stillCurrent()) return;
              if (!taken) return closeThis("process probe has no baseline");
              // r3.5 R2: a mounted process that may serve another turn is idle only when NOTHING it started is alive: its first
              // generation's mount processes predate the first init, so the first-init baseline exempts nothing for it.
              const baseline = session.s2Eligible && session.relay ? S2_NOTHING_EXEMPT : taken;
              let fresh = await untrackedDescendants(pid, baseline);
              // S04: a retired generation's mount shims exit once the relay has dropped their sockets (retireGeneration, awaited
              // above). Nothing is ever added to the baseline: the kept process serves another turn only when every process started
              // since its first init is gone. The wait is bounded; anything still alive recycles the process as before. The same short
              // wait is for every session: a command's own shell may still be on its way out when the turn settles (Windows lists it).
              const until = Date.now() + S2_SHIM_EXIT_WAIT_MS;
              while (fresh?.size && stillCurrent() && Date.now() < until) {
                await new Promise(resolve => setTimeout(resolve, 50));
                fresh = await untrackedDescendants(pid, baseline);
              }
              if (!stillCurrent()) return;
              if (!fresh) closeThis("process probe unavailable");
              else if (fresh.size) {
                closeThis(`child processes alive at settle (${fresh.size})`);
                // Which programs, so a leftover that is really an MCP server's own
                // helper can be told from a tool's background job (names only).
                void processNames(fresh).then((names) => console.info(`claude leftover processes thread=${threadId} names=${names.join(",") || "gone"}`), () => {});
              }
            }).catch(() => closeThis("process probe failed")).finally(() => {
              if (session.settleCheck === check) session.settleCheck = null;
            });
            session.settleCheck = check;
          }
        }
        rememberCompletionProof(threadId, t.turnId, session, session.settleCheck, retireSingleUse);
        if (ok && !t.stopRequested) session.relay?.reportUnavailable(() => base(threadId, t.turnId), emit, t.toolsUnavailable);
        endTurn(t.turnId, { ok, stopReason: stopReason as string, ...opts, ...(refusedTurn ? { final: true as const, ...(fenced.lease ? { leaseMode: true as const } : {}) } : {}), extra: { cost, ...(usage ? { usage } : {}), ...(t.toolsUnavailable?.length ? { toolsUnavailable: t.toolsUnavailable } : {}), ...(t.mcpReadiness ? { mcpReadiness: t.mcpReadiness } : {}) } });
        // Teardown also runs when an earlier Stop already installed its proof,
        // or when the bounded proof cache cannot retain another entry.
        await retireSingleUse?.();
      };
      const currentTurnId = () => session.turn?.turnId ?? turnId;
      /** The failure line that precedes a settle. Under a mark (an asked Stop, a dispose) the entry's finish says the ending (the pair, or the engine-closed line). */
      session.settleTurnFenced = async (captured) => {
        if (captured.settled) return;
        if (session.turn === captured) return settle(false, "memory-refused");
        captured.settled = true;
        endTurn(captured.turnId, { ok: false, stopReason: "memory-refused" });
      };
      launchTurn.settleFenced = () => session.settleTurnFenced!(launchTurn);
      const turnError = (detail: Record<string, unknown>) => {
        const at = currentTurnId();
        const entry = turnEntries.get(at);
        if (entry && stopGate.why(entry) !== null) return;
        emit({ ...base(threadId, at), type: "runtime.error", ...detail } as RuntimeEvent);
      };
      /** A card this session's engine is waiting on. No timer of ours settles a turn while this is true. */
      const cardOpen = () => humanWaitOpen(threadId) || Boolean(session.broker?.openAsks()) || [...elicitAsks.keys()].some((key) => key.startsWith(`${threadId}\u0000`));
      const emitSubtask = (t: SessionTurn, subtask: ReturnType<SubtaskTracker["end"]>) => {
        if (!subtask || !t.bg) return;
        emit({ ...base(threadId, t.turnId), type: "turn.subtask", subtask, subtasks: t.bg.tracker.snapshot() });
      };
      // The turn has been held past the engine's first result for longer than
      // the cap: end it with a plain note (shown to the owner, and kept in the
      // thread the bot reads next turn), then stop the helpers.
      const endAtCap = () => {
        const t = session.turn;
        if (!t || t.settled || !t.bg?.waiting) return;
        // Stop is ending this turn; the cap has nothing to add.
        if (t.stopRequested) return;
        // An open card is never ended by a cap: wait the cap again.
        if (cardOpen()) {
          t.bg.cap = setTimeout(endAtCap, backgroundCapMs);
          t.bg.cap.unref?.();
          return;
        }
        const note = backgroundCapNote(backgroundCapMs);
        emit({ ...base(threadId, t.turnId), type: "content.delta", streamKind: "assistant_text", delta: note });
        emit({ ...base(threadId, t.turnId), type: "item.completed", itemType: "assistant_text", origin: "murage", text: note });
        t.answered = true;
        settle(true, "background_wait_cap");
        closeSession(threadId, "background wait cap");
        stopSession(session);
      };
      // The process's first result with a cost says what --resume restored,
      // which its turns are measured from; every result is kept for a later
      // resume. A result without one (an API error) decides nothing yet.
      const noteCostState = (total: unknown, modelUsage: unknown, usage: Parameters<typeof restoredCostBase>[2]) => {
        const state = claudeCostSnapshot(total, modelUsage);
        if (!state) return;
        if (session.costTotal === undefined) {
          session.costTotal = session.sessionId
            ? restoredCostBase(readCostHistory()[session.sessionId] ?? [], state, usage)
            : null;
        }
        if (session.sessionId) recordCostState(session.sessionId, state);
      };
      // A tool_result names only the id it answers, and whether an image it
      // carries is a deliverable or one of Murage's own screen frames turns
      // on the tool's name. Remembered from the tool_use block and dropped
      // as the result consumes it, so nothing accumulates across a turn.
      const toolNameByUse = new Map<string, string>();

      /** Report the command list when it changed. Names come from `init`;
       * descriptions join them once the `initialize` answer is in. */
      const reportEngineCommands = () => {
        const known = session.commands;
        if (!known?.names) return;
        const raw = known.names.map((name) => {
          const detail = typeof name === "string" ? known.details?.get(name.replace(/^\//, "")) : undefined;
          return detail ? { name, ...detail } : name;
        });
        const commands = normalizeEngineCommands(raw, known.terminalOnly);
        const key = JSON.stringify(commands);
        if (key === known.reported) return;
        known.reported = key;
        emit({ ...base(threadId, currentTurnId()), type: "engine.commands", commands });
      };

      const handleLine = (line: string) => {
        let o: any;
        try {
          o = registerBusyloopPayloadSite("read", JSON.parse(line));
        } catch {
          return;
        }
        // 1.0.21 group B (ASTRA 1b652749de): a frame is a JSON object; any other value (a fitted line of padding around `null`)
        // is skipped like a malformed line, never dereferenced, so nothing throws out of the live stdout listener.
        if (!o || typeof o !== "object" || Array.isArray(o)) return;
        // Private quota telemetry cannot confirm startup or settle a turn, and never reaches a log. On the person's own Claude
        // sign-in its two plan windows are kept for them, with the time (plan-usage.ts); the rest of the frame is dropped.
        if (o.type === "rate_limit_event") {
          if (ownPlan) planUsageService.hearClaude(claudePlanSubject(instanceId), o.rate_limit_info, planSignIn);
          return;
        }
        // Startup is confirmed only by a validated signal: the `system`/`init` event, or the
        // control_response that carries OUR initialize request id and succeeded. A banner,
        // keep_alive, any other system frame and an unmatched control_response never count,
        // so the start files stay (under the retirement timer) until Claude itself says so.
        const startupSignal = !!o && typeof o === "object" && !Array.isArray(o) && (
          (o.type === "system" && o.subtype === "init")
          || (o.type === "control_response" && !!session.commands
            && o.response?.request_id === session.commands.requestId && o.response?.subtype === "success"));
        if (!session.startConfirmed && startupSignal) {
          // the CLI is up and has read its start files: an idle one (a prewarm) drops them
          session.startConfirmed = true;
          if (session.startupTimer) clearTimeout(session.startupTimer);
          session.startupTimer = null;
          if (!session.turn) dropStartFiles();
        }
        appendNative(threadId, { dir: "in", source: "claude.sdk.message", msg: o }, { rawChars: line.length });
        // A retired session (closing, or replaced in the thread's slot) with
        // no open turn can no longer speak for the thread: its system/init must
        // not become session.started, which writes the thread's resume cursor.
        // That holds even with a stopped, unsettled turn still open.
        if ((session.closing || sessions.get(threadId) !== session) && ((o.type === "system" && o.subtype === "init") || !session.turn || session.turn.settled)) return;
        const contentFrame = o.type === "stream_event" || o.type === "assistant" || o.type === "user";
        const taskFrame = o.type === "system" && typeof o.subtype === "string" && (o.subtype.startsWith("task_") || o.subtype === "background_tasks_changed");
        // Held for a steer's follow-up (the result case): the CLI starts the
        // turn it runs for input queued during the final answer with `init`.
        // That follow-up is this turn's own continuation. Anything else first
        // means no follow-up is coming: the turn settles now, as it would have.
        // An earlier turn's continuation playing out meanwhile (a background
        // task's notice, then its own init, frames and result) is neither:
        // those frames take their usual path and the wait goes on.
        // A background task's own synthetic result (origin task-notification) is
        // not the follow-up either: it neither ends the wait nor is adopted.
        const followUp = session.turn?.steerFollowUp;
        const notificationResult = o.type === "result" && o.origin?.kind === "task-notification";
        if (followUp && session.turn && !session.turn.lateContinuation && !taskFrame && !notificationResult) {
          if (o.type === "system" && o.subtype === "init") {
            clearTimeout(followUp.timer);
            session.turn.steerFollowUp = undefined;
            // Claude Code runs every message queued by then as one follow-up
            // (joined, probed on 2.1.309); one written just now may be next.
            session.turn.lastReadSeq = ++steerReadSeq;
            if (session.turn.unreadSteers) { const at = Date.now() - STEER_FOLD_MARGIN_MS; session.turn.unreadSteers = session.turn.unreadSteers.filter((written) => written.at > at); }
            const carried = (session.turn.carriedUsage ??= { input: 0, output: 0, cachedInput: 0 });
            carried.input += followUp.usage.input;
            carried.output += followUp.usage.output;
            carried.cachedInput += followUp.usage.cachedInput;
            if (followUp.total !== null) session.turn.carriedTotal = followUp.total;
          } else if (contentFrame || o.type === "result") {
            followUp.finish();
          }
        }
        // Frames with no open turn were not asked for: a background task's
        // notice or the model's follow-up to it, from a turn that is over.
        // They belong to no turn, and must never be read as the next one's.
        // The process is running work nobody owns, so it is not kept.
        if ((!session.turn || session.turn.settled) && (contentFrame || taskFrame)) {
          if (!session.closing && sessions.get(threadId) === session) closeSession(threadId, "late frames while idle");
          return;
        }
        // The rest of an earlier turn's continuation, inside this one.
        if (session.turn?.lateContinuation && contentFrame) return;
        // Any model or tool frame (text, reasoning, a completed block, tool
        // use, tool result) proves the CLI took up the turn. Record it on the
        // one-way boundary; sawStreamDelta below stays UI de-dup state only.
        if (
          session.turn &&
          (contentFrame || taskFrame || o.type === "tool_progress" || o.type === "control_request" ||
            (o.type === "system" && o.subtype === "thinking_tokens"))
        ) {
          session.turn.boundary.markOutput();
        }
        switch (o.type) {
          case "system":
            if (o.subtype === "init") {
              // The descendant baseline. `initAt` is recorded synchronously
              // here; the probe itself is async (a loaded machine can take
              // seconds to list processes, and the event loop serves every
              // thread) and keeps only processes that had started by initAt,
              // so a late probe never absorbs this turn's own work. Only the
              // first init of a process counts. A failed or timed out probe
              // resolves null: the settle check then fails closed.
              if (!session.initHandled) {
                session.initHandled = true;
                const initAt = Date.now();
                const childPid = engineProcessPid(session.child); // the CLI behind the Windows job launcher
                session.childBaseline = childPid
                  ? descendantBaseline(childPid, initAt).catch(() => null)
                  : Promise.resolve(null);
                flushQueuedSteers(session, threadId);
              }
              if (typeof o.session_id === "string") session.sessionId = o.session_id;
              emit({ ...base(threadId, currentTurnId()), type: "session.started", sessionId: o.session_id, model: o.model, sessionContract: CLAUDE_ISOLATION_CONTRACT });
              if (Array.isArray(o.slash_commands) && session.commands) {
                session.commands.names = o.slash_commands;
                session.commands.terminalOnly = Array.isArray(o.terminal_slash_commands)
                  ? o.terminal_slash_commands.filter((name: unknown): name is string => typeof name === "string")
                  : [];
                reportEngineCommands();
              }
            } else if (o.subtype === "thinking_tokens") {
              emit({ ...base(threadId, currentTurnId()), type: "item.updated", itemType: "reasoning", tokens: o.estimated_tokens });
            } else if (o.subtype === "compact_boundary") {
              // row 4: the CLI compacted this conversation (auto or /compact); the next prompt carries the recovery line
              markCompacted(threadId);
            } else if (session.turn && !session.turn.settled && typeof o.subtype === "string") {
              // Sub agents and background tasks (frame shapes: the 2026-10-02
              // native.ndjson). Tracked for the turn they belong to.
              const t = session.turn;
              const bg = backgroundOf(t);
              const reads = t.helperReads ??= new HelperReadEvidence();
              if (['background_tasks_changed', 'task_started', 'task_progress', 'task_notification', 'task_updated'].includes(o.subtype)) markTurnOutside(threadId, 'helper', undefined, undefined, 'claude-helper-lifecycle', true);
              const id = typeof o.task_id === "string" ? o.task_id : null;
              const owners = (session.taskOwner ??= new Map<string, string>());
              // This turn's own tasks only. An id another turn started is its
              // frame (a stale list entry, a late notice); one nobody here
              // started was begun by work that outlived its turn.
              const claim = (taskId: string, mayStart: boolean) => {
                const owner = owners.get(taskId);
                if (owner === t.turnId) return true;
                if (owner !== undefined || !mayStart) return false;
                owners.set(taskId, t.turnId);
                return true;
              };
              if (o.subtype === "background_tasks_changed" && Array.isArray(o.tasks)) {
                // authoritative list of what runs in the background right now
                const background = new Set<string>();
                const open = new Set<string>();
                const started = [];
                for (const task of o.tasks) {
                  if (!task || typeof task.task_id !== "string" || !claim(task.task_id, true)) continue;
                  if (!bg.tracker.has(task.task_id)) reads.spawn(task.task_id);
                  const subtask = bg.tracker.start(task.task_id, task.description);
                  if (subtask) started.push(subtask);
                  if (!bg.tracker.isOpen(task.task_id)) continue;
                  background.add(task.task_id);
                  if (isAgentTask(task.task_type, undefined)) open.add(task.task_id);
                }
                let removed = null;
                for (const prior of bg.background) {
                  if (!background.has(prior)) removed = bg.tracker.omit(prior) ?? removed;
                }
                bg.background = background;
                bg.open = open;
                for (const subtask of started) emitSubtask(t, subtask);
                if (removed && !started.length) {
                  emit({ ...base(threadId, t.turnId), type: "turn.subtask", subtask: { ...removed, status: "removed" }, subtasks: bg.tracker.snapshot() });
                }
              } else if (o.subtype === "task_started" && id) {
                if (claim(id, true)) {
                  if (!bg.tracker.has(id)) reads.spawn(id);
                  emitSubtask(t, bg.tracker.start(id, o.description));
                  if (o.is_backgrounded === true && bg.tracker.isOpen(id)) {
                    bg.background.add(id);
                    if (isAgentTask(o.task_type, o.subagent_type)) bg.open.add(id);
                  }
                }
              } else if (o.subtype === "task_progress" && id) {
                if (claim(id, false)) {
                  reads.progress(id, o.usage?.tool_uses);
                  emitSubtask(t, bg.tracker.progress(id, { label: o.description, toolCount: o.usage?.tool_uses, activity: o.last_tool_name }));
                } else reads.unknown();
              } else if ((o.subtype === "task_notification" || o.subtype === "task_updated") && id) {
                if (!claim(id, false)) {
                  // a notice for another turn's task: its follow-up (model
                  // narration, asks) is coming and is not this turn's
                  if (o.subtype === "task_notification") {
                    t.lateContinuation = true;
                    t.foreignNotice = true;
                  }
                } else {
                  const status = o.subtype === "task_notification" ? o.status : o.patch?.status;
                  if (status === "completed" || status === "failed" || status === "killed" || status === "stopped") {
                    reads.finish(id, status === 'completed');
                    bg.background.delete(id);
                    bg.open.delete(id);
                    emitSubtask(t, bg.tracker.end(id, status === "stopped" ? "stopped" : status === "completed", undefined, o.subtype === "task_notification" ? o.summary : undefined));
                  }
                }
              }
            }
            break;
          case "stream_event": {
            // subagent narration is dropped — N parallel Tasks would
            // interleave their prose into one bubble (upstream-verified bug)
            if (o.parent_tool_use_id) break;
            const ev = o.event ?? {};
            if (ev.type !== "content_block_delta") break;
            const d = ev.delta ?? {};
            if (d.type === "text_delta" && typeof d.text === "string" && d.text) {
              noteFirstToken(threadId, session.turn);
              if (session.turn) {
                session.turn.sawStreamDelta = true;
                session.turn.openText = (session.turn.openText ?? "") + d.text;
              }
              emit({ ...base(threadId, currentTurnId()), type: "content.delta", streamKind: "assistant_text", delta: d.text });
            } else if (d.type === "thinking_delta" && typeof d.thinking === "string" && d.thinking) {
              emit({ ...base(threadId, currentTurnId()), type: "content.delta", streamKind: "reasoning_text", delta: d.thinking });
            }
            break;
          }
          case "assistant": {
            const msg = o.message ?? {};
            // A helper's completed message: its words, sign-in or API error and usage are the helper's own (the bot gets its report as
            // the Task's result). Its tool calls stay: the approval path and the safety checks below read them.
            const fromHelper = Boolean(o.parent_tool_use_id);
            if (!fromHelper) {
              const text = firstText(msg.content);
              const bedrockRow = o.is_api_error_message ? bedrockRowFor(text, { isApiError: true, isErrorResult: false, stopRequested: session.turn?.stopRequested }) : null;
              // M9: a frame that arrives with the Stop already requested is the Stop's, never the Claude sign-in card
              if (config.bedrock && o.is_api_error_message && session.turn?.stopRequested) break;
              if (bedrockRow) {
                if (session.turn) session.turn.bedrockFailed = true;
                emit({ ...base(threadId, currentTurnId()), type: "runtime.error", message: bedrockRow.message, errorKind: bedrockRow.errorKind });
                break;
              }
              const providerError = o.is_api_error_message ? cliFluxBudget(registerBusyloopPayloadSite("classify", { ...o, message: text }), budgetRoute) : undefined;
              if (providerError) {
                if (session.turn) session.turn.fluxDecision = providerError.fluxDecision;
                emit({ ...base(threadId, currentTurnId()), type: "runtime.error", message: providerError.fluxDecision ? gatewayBusyLine("Flux", providerError.fluxDecision.reason === "other" ? "busy" : providerError.fluxDecision.reason) : "This Flux key has reached its budget.", providerError, ...(providerError.fluxDecision ? { fluxDecision: providerError.fluxDecision, httpStatus: providerError.httpStatus, gatewayResetsAt: providerError.fluxResetsAt } : {}) });
                break;
              }
              if (claudeAuthFailure(o, text)) {
                if (session.turn) session.turn.authFailed = true;
                emit({ ...base(threadId, currentTurnId()), type: "runtime.error",
                  message: injected.injected ? "Your AI service did not accept the saved sign-in. Check its connection in Settings, then try again."
                    : process.env.MURAGE_CLOUD_ROLE === "home" ? `${cloudHomeCopy.cloudClaudeSigninRenew}.` : ORG_LOGIN_OFF.test(text) ? CLAUDE_ORG_LOGIN_LINE : text || "Claude needs you to sign in. Open engine setup to continue.",
                  setup: !injected.injected, ...(!injected.injected ? { authRequired: true } : { details: text }),
                });
                break;
              }
              if (claudeVersionTooOld(o, text)) {
                if (session.turn) session.turn.updateRequired = true;
                emit({ ...base(threadId, currentTurnId()), type: "runtime.error", message: text, setup: true, claudeUpdate: true });
                break;
              }
              // the block is complete: nothing of it is left to save at a Stop
              if (session.turn) session.turn.openText = undefined;
              if (text.trim()) {
                // fallback delta for CLIs/paths that never streamed the block
                if (!session.turn?.sawStreamDelta) {
                  noteFirstToken(threadId, session.turn);
                  emit({ ...base(threadId, currentTurnId()), type: "content.delta", streamKind: "assistant_text", delta: text });
                }
                if (session.turn) {
                  session.turn.sawStreamDelta = false;
                  session.turn.answered = true;
                }
                emit({ ...base(threadId, currentTurnId()), type: "item.completed", itemType: "assistant_text", origin: "engine", text });
              }
            }
            for (const b of Array.isArray(msg.content) ? msg.content : []) {
              if (b.type === "tool_use") {
                if (typeof b.id === "string" && typeof b.name === "string") toolNameByUse.set(b.id, b.name);
                const callKey = claudeToolKey(b.name, b.input);
                stepCalled({ threadId, turnId: currentTurnId(), itemId: b.id }, { tool: b.name, input: b.input });
                emit({ ...base(threadId, currentTurnId()), type: "item.started", itemType: "tool", origin: "engine", itemId: b.id, title: b.name, input: b.input, callKey, ...(typeof b.id === "string" && b.id ? { callId: b.id } : {}), ...(startedToolKeys.late(threadId, currentTurnId(), callKey) ? { lateFrame: true } : {}) });
                // V5: after the item is emitted (its mark is set in that handler), release an ask waiting for it
                startedToolKeys.note(threadId, currentTurnId(), callKey);
              }
            }
            if (msg.usage && !fromHelper) {
              emit({
                ...base(threadId, currentTurnId()),
                type: "thread.token-usage.updated",
                input: (msg.usage.input_tokens || 0) + (msg.usage.cache_read_input_tokens || 0),
                output: msg.usage.output_tokens || 0,
                ...(typeof msg.usage.cache_read_input_tokens === "number"
                  ? { cachedInput: msg.usage.cache_read_input_tokens }
                  : {}),
              });
            }
            break;
          }
          case "user":
            for (const b of Array.isArray(o.message?.content) ? o.message.content : []) {
              if (b.type === "tool_result") {
                // queued input written well before this point goes into the next model call
                // (the bot's own; a helper's next call does not carry it)
                if (session.turn && !o.parent_tool_use_id) session.turn.lastReadSeq = ++steerReadSeq;
                if (session.turn?.unreadSteers && !o.parent_tool_use_id) { const at = Date.now() - STEER_FOLD_MARGIN_MS; session.turn.unreadSteers = session.turn.unreadSteers.filter((written) => written.at > at); }
                stepReturned({ threadId, turnId: currentTurnId(), itemId: b.tool_use_id }, b.content);
                const saidNo = session.refusedCalls?.delete(b.tool_use_id) === true;
                const failure = !saidNo && b.is_error ? toolResultText(b.content).trim() : "";
                const rule = CLAUDE_RULE_REFUSAL.test(failure);
                // Keep the CLI's folder names and command output out of the public row.
                const detail = rule
                  ? /was blocked\. For security, Claude Code (?:may|can) only .*working director/.test(failure) ? CLAUDE_BLOCKS.claudeFolder : CLAUDE_BLOCKS.claudePermission
                  : /^(?:Exit code 126\s+)?Murage could not confirm the folder this command starts in, so it did not run it;/.test(failure) ? CLAUDE_BLOCKS.startFolder : undefined;
                emit({ ...base(threadId, currentTurnId()), type: "item.completed", itemType: "tool", itemId: b.tool_use_id, ok: !b.is_error, result: b.content,
                  ...(saidNo && b.is_error ? { denied: true as const } : {}),
                  ...(saidNo ? { refused: "murage" as const } : detail ? { refused: "unknown" as const, detail } : {}) });
                // The proxy fails closed when it cannot reach the broker, and its own
                // stderr only reaches the engine's MCP log: say so in the app log.
                if (toolResultText(b.content).includes(BROKER_UNAVAILABLE_NOTE)) {
                  console.error(`claude permission broker unreachable thread=${threadId} tool_use=${JSON.stringify(String(b.tool_use_id ?? ""))} broker=${JSON.stringify(session.broker?.socketPath ?? null)}: the engine's permission proxy could not reach the broker, so the call was denied and no card opened`);
                  // U22: the proxy answers every later ask the same way, so the turn would run on with denials and no card. End it
                  // here with the reason in chat (the frame-overflow pattern below), and recycle the process: the next turn starts a
                  // fresh one with its own broker.
                  if (session.turn && !session.turn.settled) {
                    turnError({ message: BROKER_LOST_MESSAGE });
                    settle(false, BROKER_LOST);
                  }
                  if (sessions.get(threadId) === session) closeSession(threadId, BROKER_LOST);
                  if (child.exitCode === null) killCliTree(child);
                }
                // The chip above was all this branch ever read. An image the
                // tool answered with was dropped here, never reaching the
                // attachment pipeline that has always been waiting for it.
                const toolName = typeof b.tool_use_id === "string" ? toolNameByUse.get(b.tool_use_id) : undefined;
                if (typeof b.tool_use_id === "string") toolNameByUse.delete(b.tool_use_id);
                for (const image of extractMcpImages(b.content, toolName)) {
                  emit({ ...base(threadId, currentTurnId()), type: "item.completed", itemType: "assistant_image", data: image.data, alt: toolName });
                }
              }
            }
            break;
          case "control_response": {
            const response = o.response ?? {};
            // An answer to one of our own control requests (mcp_status, mcp_reconnect).
            const waiter = typeof response.request_id === "string" ? session.control?.get(response.request_id) : undefined;
            if (waiter) {
              waiter(response);
              break;
            }
            // Otherwise only the answer to our own `initialize` is read, and
            // only its command descriptions: nothing else rides on it.
            if (!session.commands || response.request_id !== session.commands.requestId) break;
            const described = response.response?.commands;
            if (response.subtype === "success" && Array.isArray(described)) {
              session.commands.details = new Map(
                described
                  .filter((entry: any) => entry && typeof entry.name === "string")
                  .map((entry: any) => [entry.name.replace(/^\//, ""), { description: entry.description, argumentHint: entry.argumentHint }]),
              );
              reportEngineCommands();
            }
            break;
          }
          case "control_request": {
            if (session.stdinGate?.incomingRequest()) break;
            // Requests FROM the CLI: its MCP elicitations and our SDK host
            // Bash callback. Unknown subtypes get an explicit error at once.
            const requestId = typeof o.request_id === "string" ? o.request_id : null;
            if (!requestId) break;
            const request = o.request && typeof o.request === "object" && !Array.isArray(o.request) ? o.request : {};
            if (request.subtype === 'hook_callback' && request.callback_id === CLAUDE_BASH_WIPE_CALLBACK) {
              const live = session.turn, input = request.input;
              const toolUse = request.tool_use_id ?? input?.tool_use_id;
              const itemId = typeof toolUse === "string" && toolUse ? toolUse : undefined;
              const answer = (response: Record<string, unknown>) => writeControlResponse(session, threadId, { subtype: 'success', request_id: requestId, response }, live?.releaseBinding ?? null, "claude.control.c");
              const deny = () => answer({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny' } });
              if (!live || live.settled || live.stopRequested || live.lateContinuation || session.closing) { deny(); break; }
              if (live.permissionNow?.().noLimits !== true) { answer({}); break; }
              if (input?.hook_event_name !== 'PreToolUse' || input.tool_name !== 'Bash' || !input.tool_input || typeof input.tool_input !== 'object' || Array.isArray(input.tool_input) || !session.broker) { deny(); break; }
              const hooks = session.bashHooks ??= new Map();
              if (hooks.has(requestId)) break;
              const abort = new AbortController(); hooks.set(requestId, abort);
              void relayClaudeBash(session.broker.socketPath, input.tool_input, abort.signal,
                ()=>({...wipeContextFor(threadId,turn.warmIdentity?.botId),cwd,project:cwd,dialect:'sh',platform:process.platform,env:wipeEnvironment(undefined,childHanded.env,childHanded.absent),unseen:{sessionEdits:authenticatedTurnWrittenScripts(threadId,instanceId,live.turnId)},sessionEdits:authenticatedTurnWrittenScripts(threadId,instanceId,live.turnId)}),
                ()=>live.permissionNow?.().noLimits===true,
                (raw,signal,recoveryScript)=>session.broker!.recoverBash(raw,signal,recoveryScript,itemId),
                id=>session.broker!.registerOutOfBand(id), itemId).then(response => {
                // the wipe check said no without a card; a "no" given on a card is told by its own ask
                if (itemId && (response.hookSpecificOutput as { permissionDecision?: unknown } | undefined)?.permissionDecision === "deny") (session.refusedCalls ??= new Set()).add(itemId);
                if (hooks.get(requestId) !== abort) return;
                hooks.delete(requestId);
                if (session.turn !== live || live.settled || live.stopRequested || session.closing) deny();
                else answer(response);
              });
            }
            else if (request.subtype === 'hook_callback' && request.callback_id === CLAUDE_PRECOMPACT_CALLBACK) {
              // The engine is answered at once; the flush runs on later ticks (precompact-flush.ts, MAIN-RULING local-memory-budget).
              if (request.input?.hook_event_name === 'PreCompact') requestPreCompactFlush(threadId, 'claude');
              writeControlResponse(session, threadId, { subtype: 'success', request_id: requestId, response: {} }, session.turn?.releaseBinding ?? null, "claude.control.c");
            }
            else if (request.subtype === "elicitation") openElicitation(session, threadId, requestId, request);
            else {
              const subtype = typeof request.subtype === "string" ? request.subtype.slice(0, 80) : "unknown";
              writeControlResponse(session, threadId, { subtype: "error", request_id: requestId, error: `Murage does not handle control request ${JSON.stringify(subtype)}` }, session.turn?.releaseBinding ?? null, "claude.control.d");
            }
            break;
          }
          case "control_cancel_request": {
            // The CLI withdrew its request (the tool server cancelled it): the
            // card closes, and nothing is written back.
            const requestId = typeof o.request_id === "string" ? o.request_id : null;
            if (requestId) {
              const hook = session.bashHooks?.get(requestId);
              session.bashHooks?.delete(requestId);
              hook?.abort();
            }
            if (requestId) session.elicitations?.get(requestId)?.("cancel", "system", undefined, false);
            break;
          }
          case "tool_progress":
            // Upstream #3328 (OpenMausBot, Apache-2.0): Claude Code sends one
            // every 30 s while a tool runs. Forward it as tool activity so a
            // long build or sub-agent is not taken for a stalled turn. Only
            // while a turn is open: after settle a background task's tick
            // has nothing to keep alive, and under the launching dispatch's
            // id it would keep a newer turn on this thread from stalling.
            if (session.turn && !session.turn.settled) emit({ ...base(threadId, session.turn.turnId), type: "item.updated", itemType: "tool" });
            break;
          case "result":
            // A stopped/completed background task can produce its own
            // synthetic follow-up result before the submitted user's reply.
            // It does not complete that user turn or release its broker/MCP
            // authority. The native protocol marks this result's origin;
            // do not infer ownership from text or reopen an idle turn.
            // While the turn is held for background sub agents, the
            // notification results ARE the turn's continuation (below).
            // A result that closes another turn's continuation belongs to that
            // turn, never to this one, even while this turn is held for its
            // own background agents: dropped here, and the process is
            // recycled at settle (foreignNotice).
            const foreignResult = session.turn?.lateContinuation === true && o.origin?.kind === "task-notification";
            if (session.turn) session.turn.lateContinuation = false;
            if (foreignResult) break;
            // Still held for a steer's follow-up: the follow-up's own frames
            // ended or adopted the wait above, so this result is a background
            // task's, and it settles nothing.
            if (session.turn?.steerFollowUp) break;
            if (o.origin?.kind === "task-notification" && !session.turn?.bg?.waiting) break;
            // result.usage is this turn's own figure, "per-turn in
            // streaming-input sessions" even on a retained process. cache
            // reads count as input: they are billed (at the cache rate) and
            // they fill the window — but they are reported separately too, so
            // the UI can show how much of the figure was context re-read
            // rather than new text. total_cost_usd is instead the process's
            // running total; settle() books this turn's share.
            noteCostState(o.total_cost_usd, o.modelUsage, {
              input: o.usage?.input_tokens || 0,
              cacheRead: o.usage?.cache_read_input_tokens || 0,
              cacheWrite: o.usage?.cache_creation_input_tokens || 0,
              output: o.usage?.output_tokens || 0,
            });
            // Stop owns the whole group; a result emitted while stopping is
            // not permission to release this turn before close finalization.
            if (session.turn?.stopRequested) {
              // Stop may be marked before stdout delivers the first result.
              // Keep that paid result for close/drain settlement without
              // publishing another completion or starting a background cap.
              const bg = session.turn.bg;
              if (bg && !bg.waiting && bg.open.size > 0 && o.is_error !== true && o.usage) {
                bg.usage.input += (o.usage.input_tokens || 0) + (o.usage.cache_read_input_tokens || 0) + (o.usage.cache_creation_input_tokens || 0);
                bg.usage.output += o.usage.output_tokens || 0;
                bg.usage.cachedInput += o.usage.cache_read_input_tokens || 0;
                bg.waiting = true;
              }
              return;
            }
            // M9: an is_error result that carries provider error text (never a Stop, never a runner subtype) gets the Bedrock row once
            const bedrockResult = o.is_error === true && !session.turn?.bedrockFailed ? bedrockRowFor(typeof o.result === "string" ? o.result : "", { isApiError: false, isErrorResult: true, subtype: typeof o.subtype === "string" ? o.subtype : undefined, stopRequested: session.turn?.stopRequested }) : null;
            if (bedrockResult) {
              if (session.turn) session.turn.bedrockFailed = true;
              emit({ ...base(threadId, currentTurnId()), type: "runtime.error", message: bedrockResult.message, errorKind: bedrockResult.errorKind });
            }
            // A local command (/context, /cost) answers here and nowhere else.
            if (session.turn?.engineCommand && !session.turn.answered && o.is_error !== true && typeof o.result === "string" && o.result.trim()) {
              emit({ ...base(threadId, currentTurnId()), type: "content.delta", streamKind: "assistant_text", delta: o.result });
              emit({ ...base(threadId, currentTurnId()), type: "item.completed", itemType: "assistant_text", origin: "engine", text: o.result });
            }
            // Background sub agents still run: this result is not the end of
            // the turn. Keep the broker active (their asks take the normal
            // approval path for the bot's mode), keep streaming, and wait for
            // the open count to reach 0 and the engine's closing result, a
            // Stop, or the cap.
            const resultReason = o.stop_reason ?? o.terminal_reason ?? null;
            if (session.turn && !session.turn.settled && (o.is_error !== true || resultReason === "cancelled") && !session.turn.authFailed && !session.turn.updateRequired && session.turn.bg && session.turn.bg.open.size > 0) {
              const bg = session.turn.bg;
              bg.usage.input += (o.usage?.input_tokens || 0) + (o.usage?.cache_read_input_tokens || 0) + (o.usage?.cache_creation_input_tokens || 0);
              bg.usage.output += o.usage?.output_tokens || 0;
              bg.usage.cachedInput += o.usage?.cache_read_input_tokens || 0;
              if (!bg.waiting) {
                session.turn.bgEverHeld = true;
                bg.waiting = true;
                bg.cap = setTimeout(endAtCap, backgroundCapMs);
                bg.cap.unref?.();
              }
              break;
            }
            // The engine's account hit its usage limit (api_error_status 429 / rate_limit_info rejected): the owner is told that and
            // when it resets, in one runtime.error, so the turn's end adds no generic "did not finish this reply" line.
            const usageLimit = claudeResultLimit(o);
            if (usageLimit && session.turn && !session.turn.settled) {
              emit({ ...base(threadId, currentTurnId()), type: "runtime.error", message: usageLimitLine("Claude", usageLimit.resetsAt), errorKind: "usage_limit", httpStatus: 429, ...(usageLimit.resetsAt !== undefined ? { limitResetsAt: usageLimit.resetsAt } : {}) });
            }
            const heldUsage = session.turn?.bg?.waiting ? session.turn.bg.usage : null;
            const carried = session.turn?.carriedUsage ?? null;
            const settleArgs: Parameters<typeof settle> = [
              o.is_error !== true && !session.turn?.fluxDecision && !session.turn?.bedrockFailed && !session.turn?.authFailed && !session.turn?.updateRequired,
              session.turn?.authFailed ? "auth_required" : session.turn?.updateRequired ? "update_required" : resultReason,
              o.total_cost_usd ?? session.turn?.carriedTotal ?? null,
              o.usage || carried
                ? {
                    input: (o.usage?.input_tokens || 0) + (o.usage?.cache_read_input_tokens || 0) + (o.usage?.cache_creation_input_tokens || 0) + (heldUsage?.input ?? 0) + (carried?.input ?? 0),
                    output: (o.usage?.output_tokens || 0) + (heldUsage?.output ?? 0) + (carried?.output ?? 0),
                    ...(typeof o.usage?.cache_read_input_tokens === "number" || carried
                      ? { cachedInput: (o.usage?.cache_read_input_tokens || 0) + (heldUsage?.cachedInput ?? 0) + (carried?.cachedInput ?? 0) }
                      : {}),
                  }
                : undefined,
              { terminalResult: true },
            ];
            // A steer written during the final answer was not read by it: the
            // CLI answers it in a turn of its own, started (with `init`) right
            // after this result. Settling now would leave that answer to an
            // idle process, which is closed for it, and the message the
            // person saw delivered would be lost. So a result that comes
            // after a steer the CLI may not have read (written after, or just
            // before, its last tool result) waits a moment for that follow-up.
            // (A turn held for background agents that have all reported comes
            // here with its closing result too: its held usage stays on bg.)
            const t = session.turn;
            if (t && !t.settled && settleArgs[0] && !t.stopRequested && !session.closing && t.unreadSteers?.length && !(t.bg?.open.size)) {
              const usage = {
                input: (o.usage?.input_tokens || 0) + (o.usage?.cache_read_input_tokens || 0) + (o.usage?.cache_creation_input_tokens || 0),
                output: o.usage?.output_tokens || 0,
                cachedInput: o.usage?.cache_read_input_tokens || 0,
              };
              // The background wait is over; this wait is the turn's now. Its
              // held usage moves into this result's, and a follow-up that starts
              // new background agents is held (and capped) afresh.
              if (t.bg) {
                if (t.bg.cap) { clearTimeout(t.bg.cap); t.bg.cap = undefined; }
                if (t.bg.waiting) {
                  usage.input += t.bg.usage.input; usage.output += t.bg.usage.output; usage.cachedInput += t.bg.usage.cachedInput;
                  t.bg.usage = { input: 0, output: 0, cachedInput: 0 };
                  t.bg.waiting = false;
                }
              }
              const finish = () => {
                // This hold was taken over (a follow-up's init): nothing of it may settle the turn.
                if (t.steerFollowUp?.finish !== finish) return;
                // An elicitation can open during this wait: the same wait starts over until it closes.
                if (!t.stopRequested && !t.settled && !session.closing && session.turn === t && cardOpen()) {
                  clearTimeout(t.steerFollowUp.timer);
                  t.steerFollowUp.timer = setTimeout(finish, STEER_FOLLOW_UP_WAIT_MS);
                  t.steerFollowUp.timer.unref?.();
                  return;
                }
                if (t.steerFollowUp) clearTimeout(t.steerFollowUp.timer);
                t.steerFollowUp = undefined;
                // a Stop or close meanwhile settles the turn on its own path, as cancelled
                if (session.turn === t && !t.settled && !t.stopRequested && !session.closing) settle(...settleArgs);
              };
              const timer = setTimeout(finish, STEER_FOLLOW_UP_WAIT_MS);
              timer.unref?.();
              t.steerEverWaited = true;
              t.steerFollowUp = { timer, finish, usage, total: typeof o.total_cost_usd === "number" ? o.total_cost_usd : null };
              break;
            }
            if (t && complete_flag('claude', { site: 'result', subtype: o.subtype, steer_ever_waited: t.steerEverWaited, bg_ever_held: t.bgEverHeld }, new Set(['claude-bg']))) {
              settleArgs[4] = { readsComplete: true, ...(t.bgEverHeld && t.helperReads ? { helperRow: t.helperReads.terminal('claude-bg', 'result', t.stopRequested === true || t.steerEverWaited === true) } : {}) };
            }
            // The result that ends the turn, named in the log before the close it causes (a single-use mounted process is
            // closed at settle): which result came, never its text, so an engine error is told from a driver close.
            if (t && !t.settled) console.info(`claude result thread=${threadId} ok=${settleArgs[0]} isError=${o.is_error === true} subtype=${resultLabel(o.subtype)} stop=${resultLabel(settleArgs[1])}`);
            settle(...settleArgs);
            break;
        }
      };

      // Line framing (A4): UTF-8 is decoded per complete line, so a
      // multibyte character split across reads stays intact. No frame size
      // limit (MAIN-RULING cause22-no-transport-caps).
      const stdoutLines = createBoundedLineSplitter({
        onLine: (line) => {
          if (!line.trim()) return;
          session.stderr.answered();
          // The process can serve several operations. Bind this frame to the
          // host SessionTurn now; any async work/flush it starts retains this
          // exact context after that operation ends or the process is reused.
          emissionSource.run(session.turn?.sourceContext, () => handleLine(line));
        },
        // 1.0.21 group B (cause22-eng-design3-fable B, AMEND X6): a line past the string limit, fitted. R1 a control_request is
        // never run or shown on cut text: a Bash wipe hook is denied, anything else fails by its request_id. R2 any other line
        // (assistant, result) goes to the same handler; the live turn is marked and told once BEFORE it, so a fitted `result`
        // that settles the turn still carries the mark. A mark, never a stop.
        onFit: (line) => {
          let o: any;
          try { o = registerBusyloopPayloadSite("read", JSON.parse(line)); } catch { o = null; }
          if (o && typeof o === "object" && !Array.isArray(o) && o.type === "control_request") {
            const requestId = typeof o.request_id === "string" ? o.request_id : null;
            if (!requestId) return;
            const binding = session.turn?.releaseBinding ?? null;
            if (o.request && typeof o.request === "object" && o.request.subtype === "hook_callback") {
              writeControlResponse(session, threadId, { subtype: "success", request_id: requestId, response: { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: OVERSIZE_FITTED_ASK_LINE } } }, binding, "claude.control.fit");
            } else writeControlResponse(session, threadId, { subtype: "error", request_id: requestId, error: OVERSIZE_FITTED_ASK_LINE }, binding, "claude.control.fit");
            return;
          }
          const live = session.turn;
          if (live && !live.settled) {
            markTurnOutside(threadId, "outside tool", undefined, undefined, "claude-line-fitted");
            if (!live.lineFitNoticed) {
              live.lineFitNoticed = true;
              const itemId = `line-fit-${live.turnId}`;
              emit({ ...base(threadId, live.turnId), type: "item.started", itemId, itemType: "tool", origin: "murage", title: LINE_FITTED_NOTICE, toolKind: "notice" }, live.sourceContext);
              emit({ ...base(threadId, live.turnId), type: "item.completed", itemId, itemType: "tool", ok: true }, live.sourceContext);
            }
          }
          // ASTRA 629eae4816: a fitted frame can hold values the handler never sees on a whole line (a `null` block in
          // message.content); whatever it throws is that one fitted frame skipped like a malformed line, never thrown out of this
          // live listener. A fenced memory refusal is never swallowed: it goes on exactly as from `onLine`.
          try { if (line.trim()) emissionSource.run(session.turn?.sourceContext, () => handleLine(line)); }
          catch (error) { if (isMemoryRefusal(error)) throw error; }
        },
      });
      child.stdout.on("data", (chunk: Buffer) => stdoutLines.push(chunk));
      registerIntake(threadId, child.stdout, child);

      child.stderr.on("data", (c) => {
        session.stderr.push(c);
      });

      child.on("error", (e) => {
        turnError({ ...describeSpawnFailure(e, config.cli) });
        settle(false, "spawn_error");
      });

      // a turn still running when the process died is a failed turn; a
      // process that exited between turns (idle close, contract change)
      // is just a session ending
      // the usage the first result reported while background helpers still run is held on the turn: a Stop or a close keeps it on the ending
      const heldBgUsage = () => (session.turn?.bg?.waiting ? { ...session.turn.bg.usage } : undefined);
      /** The process is gone and completes this block no more: what the owner already read of it is saved as the reply so far. */
      const saveOpenText = (t: SessionTurn) => {
        if (t.openText?.trim() && !fencedOf(t)) emit({ ...base(threadId, t.turnId), type: "item.completed", itemType: "assistant_text", origin: "engine", text: t.openText });
        t.openText = undefined;
      };
      const onChildClose = (code: number | null) => {
        warmPool.release(session);
        // First, for every way out of here: the process is gone, whether its turn ends, is tried again or never began.
        session.wipeGuard?.drop();
        prewarmTurns.delete(turnId);
        if (sessions.get(threadId) === session) heldStarted.delete(threadId);
        if (sessionId && code !== 0 && !session.initHandled && session.turn && !session.turn.settled && !session.turn.stopRequested) {
          // Mask the whole capture before clipping it. Neither the cursor
          // nor the prompt belongs in this diagnostic, and it grants no retry.
          // The cursor is named outright, since Claude can echo it as plain text no credential pattern matches.
          const reason = session.stderr.cardEnd(8_192).split(sessionId).join("[session]");
          console.warn(`Claude could not resume the saved session (exit code ${code})${reason ? `: ${reason}` : ""}`);
        }
        if (session.turn && !session.turn.settled && session.turn.stopRequested) {
          // The process ended because Murage stopped the turn. That is the
          // user's Stop (or a reset/shutdown the caller reports itself), not
          // an engine failure: settle as cancelled like the ACP and Pi
          // drivers, with no runtime error card and no Retry. A stopped turn
          // is never replayed (U-17).
          retryState.delete(threadId);
          // a quit and a Stop end the process in mid-sentence too: the text so far stays, as with every ACP engine
          saveOpenText(session.turn);
          settle(true, "cancelled", null, heldBgUsage(), { helperCloseConfirmed: true });
        } else if (session.turn && !session.turn.settled && isTerminal(session.turn.fluxDecision)) {
          retryState.delete(threadId);
          settle(false, "flux_refusal");
        } else if (session.turn?.updateRequired && !session.turn.settled) {
          // The CLI already said it is too old for the model and then exited
          // with no result frame: that is the whole answer. A second, generic
          // error card would contradict the update offer (audit round 1, Kimi 2).
          retryState.delete(threadId);
          settle(false, "update_required");
        } else if (session.turn && !session.turn.settled && code !== 0 && !session.initHandled && claudeLaunchRefusal(session.stderr.text)) {
          // The CLI refused its own command line at startup (it exited before any `init`): one of
          // Murage's launch flags it does not know (too old: the update offer) or a managed MCP
          // policy that forbids --strict-mcp-config. Neither is transient, so no retry and no
          // generic exit card. A process that got as far as `init` is never read this way.
          const refusal = claudeLaunchRefusal(session.stderr.text)!;
          retryState.delete(threadId);
          turnError({
            message: refusal.message, setup: true,
            ...(refusal.claudeUpdate ? { claudeUpdate: true } : {}), ...(refusal.errorKind ? { errorKind: refusal.errorKind } : {}),
          });
          settle(false, refusal.stopReason);
        } else if (session.turn && !session.turn.settled) {
          const closingTurn = session.turn;
          const message = `claude exited ${code} before result${session.stderr.text ? `: ${session.stderr.text.trim().slice(-300)}` : ""}`;
          const verdict = classifyError({ exitCode: code, stderr: message });
          // The classifier reads the raw exit above; the chat reads plain words.
          const shown = engineClosedLine(ENGINE, code, undefined, session.stderr.lastWords(), Boolean(session.initHandled && closingTurn.promptSent));
          // SR04: forget the dead cursor even when this launch cannot be replayed.
          const mountedRoom = mounted && turn.roomMember && !turn.draftOnly;
          const exactLoss = () => session.stderr.text.split(/\r?\n/).some(line => /^(?:Error: )?No conversation found with session ID: (.+)$/i.exec(line.trim())?.[1] === sessionId);
          const resumeLost = Boolean(sessionId) && code !== 0 && !session.initHandled && !closingTurn.boundary.sawOutput && !verdict.transient
            && (mountedRoom ? exactLoss() : /no conversation found/i.test(session.stderr.text));
          if (resumeLost) lostCursors.add(sessionId!);
          const retryRoom = mountedRoom && resumeLost && code !== null && !turn.engineCommand && isPreAcceptFailure(closingTurn.boundary);
          if (
            (!mounted || turn.draftOnly || retryRoom) && !retry.cancelled &&
            code !== 0 &&
            (resumeLost || (verdict.transient &&
              // U-17: replay only a proven pre-accept failure. Once the user
              // message was written, or any output or tool activity was seen,
              // the CLI may already have acted, so the turn fails visibly.
              isPreAcceptFailure(closingTurn.boundary))) &&
            // Only the turn that launched this process owns its relaunch. A
            // later turn on the retained session must never replay this
            // launch's text.
            closingTurn.turnId === turnId &&
            // CLG: a fenced turn is never relaunched; it settles memory-refused below.
            !fencedOf(closingTurn) &&
            retry.attempt < RETRY_MAX_ATTEMPTS - 1
          ) {
            // the CLI is gone but the TURN continues: keep the thread busy,
            // emit no terminal event, and relaunch after the backoff. The
            // `active` entry STAYS — it is what makes an interrupt during
            // the backoff reach this turn's stop() and cancel the retry.
            // Steers queued for the dead launch's init are dropped here: the
            // relaunch never saw them and the early return below skips the
            // close path's cleanup.
            flushQueuedSteers(session, threadId, false);
            const failedBroker = session.broker;
            session.broker = undefined;
            failedBroker?.pause();
            failedBroker?.close();
            // the relaunch gets its own file; this one holds the in-flight turn's token
            session.cred?.dispose();
            if (session.mcpConfigPath) {
              try {
                removeMcpConfigDir(session.mcpConfigPath);
              } catch {}
              session.mcpConfigPath = null;
            }
            if (session.systemPromptPath) {
              removePrivateTempDir(session.systemPromptPath);
              session.systemPromptPath = null;
            }
            sessions.delete(threadId);
            session.turn = null;
            retry.attempt++;
            retry.ended = session;
            const delayMs = computeBackoff(retry.attempt - 1);
            emit({
              ...base(threadId, turnId),
              type: "turn.retrying",
              attempt: retry.attempt,
              delayMs,
              reason: verdict.reason,
            });
            void (async () => {
              const wait = interruptibleDelay(delayMs * retryScale, retryAbort.signal);
              await stopGate.cleanupStep(e, wait.promise);
              retry.ended = undefined;
              // an interrupt during the backoff landed here via stop(); the
              // turn settles as cancelled and no zombie relaunch happens.
              // A dispose during the backoff ends the turn here too (closing, by the entry's finish).
              if (retry.cancelled || e.done || stopGate.why(e) !== null) {
                forgetActive(threadId);
                retryState.delete(threadId);
                endTurn(turnId, { ok: true, stopReason: "cancelled" });
                return;
              }
              // The logical turn continues across the relaunch (U06): its
              // setup has no process yet, so this handle only records the
              // Stop and the relaunched sendTurn honours it before spawning.
              // Keeping the entry also keeps the thread busy, so no other
              // send can start beside the relaunch. Nobody waits behind the
              // old entry (a stopped turn never reaches this branch).
              const previous = active.get(threadId);
              active.set(threadId, activeTurn(turnId, undefined, () => {
                retry.cancelled = true;
              }, () => retry.cancelled));
              previous?.close();
              try {
                const cursor = session.sessionId ?? sessionId ?? undefined;
                // The reset was consumed by the first launch. The retry
                // resumes the new session, never the context it replaced.
                // the backoff is over: no process of this turn is live until the relaunch spawns one
                e.live = false;
                // finishClose confirmed relay teardown and disposed its admission. Only a live binding can exchange it once.
                if (mounted && turn.draftOnly && resumeLost && (!exactLoss() || code === null || !isPreAcceptFailure(closingTurn.boundary))) throw new Error(shown);
                const next = mounted
                  ? { ...(retryRoom ? originalTurn : turn), mountAdmission: freshMcpMountAdmission(turn.mountAdmission!, turn.releaseBinding!) }
                  : turn;
                const roomResumeText = cursor === next.resumeCursor ? next.roomResumeText : undefined;
                await stopGate.cleanupStep(e, sendTurn({ ...next, sessionReset: false, resumeCursor: cursor, roomResumeText }, { turnId }));
              } catch (failure) {
                if (active.get(threadId)?.turnId === turnId) forgetActive(threadId);
                retryState.delete(threadId);
                // A refused relaunch wrote nothing: the harness re-runs the
                // turn on a reset session, so there is no engine error to show.
                const refused = typeof failure === "object" && failure !== null && submissionRefusals.has(failure);
                endTurn(turnId, {
                  ok: false,
                  stopReason: refused ? "submission_refused" : "exit_before_result",
                  ...(refused ? {} : { error: failure instanceof Error ? failure.message : String(failure) }),
                });
              }
            })();
            return;
          }
          retryState.delete(threadId);
          // What the owner already read stays: the unfinished block is saved ahead of the line that says the reply stopped.
          saveOpenText(closingTurn);
          turnError({ message: shown });
          // the process died before the prompt was even attempted (the baseline
          // wait) or its write was refused: the prompt never reached the CLI
          settle(false, closingTurn.boundary.submission === "refused" || failedInFlightWrites.has(closingTurn.boundary) || closingTurn.submission === null ? "stdin_write_failed" : "exit_before_result", null, heldBgUsage());
        }
        flushQueuedSteers(session, threadId, false);
        if (session.idleTimer) clearTimeout(session.idleTimer);
        if (session.startupTimer) clearTimeout(session.startupTimer);
        session.startupTimer = null;
        session.broker?.close();
        session.cred?.dispose();
        if (session.mcpConfigPath) {
          try {
            removeMcpConfigDir(session.mcpConfigPath);
          } catch {}
        }
        removePrivateTempDir(session.systemPromptPath);
        if (sessions.get(threadId) === session) sessions.delete(threadId);
      };
      let closeFinalized = false;
      // Quarantine the process, settle the turn. The slot stays held and no new
      // launch starts until a later confirmation succeeds, but the turn is never
      // left busy behind it. Callable from the close handler and, when the root
      // never closes, from the stop path itself.
      const quarantineSession = () => {
        if (closeFinalized) return;
        session.closedIs(false);
        session.closing = true;
        retire(session, threadId);
        // A late whole-relay verdict cannot undo positive engine admission for this replacement.
        if (!session.s2ReplacementAdmitted && !resetBlocked.has(threadId)) resetBlocked.set(threadId, session);
        const open = session.turn;
        if (open && !open.settled) {
          // the stop could not be confirmed: said as it is, under any mark (a refusal-class final ending)
          // this turn's message may already be with Claude, so W3, never the W4 "was not sent" of NOT_STOPPED_MESSAGE
          settle(false, "session_not_stopped", null, undefined, { final: true, error: engineNotClosedSentence(ENGINE) });
        }
      };
      session.quarantine = quarantineSession;
      child.on("close", (code) => {
        warmPool.release(session);
        session.spare?.lost("process exited");
        // A user-message write still in flight when the process died has an
        // unknown outcome until its callback reports. Node destroys stdin on
        // exit, so it reports promptly; decide only after it has, so the
        // guard never guesses whether the message was delivered.
        session.finishClose = async () => {
          if (closeFinalized) return;
          const closingTurn = session.turn;
          if (closingTurn && !closingTurn.settled && closingTurn.boundary.submission === "in-flight" && closingTurn.submission) {
            await stopGate.cleanupStep(e, closingTurn.submission);
          }
          const confirmed = session.relay ? session.relay.finish(child) : session.stopProven ? Promise.resolve(true) : awaitCliTreeStopped(child, undefined, CLI_CALLER_DEADLINE_MS);
          if (!(await stopGate.cleanupStep(e, confirmed))) {
            quarantineSession();
            watchLateStop(session);
            return;
          }
          if (closeFinalized) return;
          closeFinalized = true;
          session.closedIs(true);
          unretire(session);
          refreshBlocked(threadId, session);
          // The process may be ending a later turn than the one that started it: what it says belongs to that turn.
          emissionSource.run(session.turn?.sourceContext, () => onChildClose(code));
        };
        void session.finishClose();
      });

      const stop = () => {
        // StopGate has already closed new submissions. Drain this fixed cancel
        // while the exact turn's control transport still accepts its fenced frame.
        endElicitations(session, "system");
        launchTurn.stopRequested = true;
        retry.cancelled = true;
        retryAbort.abort();
        flushQueuedSteers(session, threadId, false);
        stopSession(session);
      };
      // The pool let this thread's engine go while it was idle: this send starts a fresh one,
      // so say why the wait is longer (a prewarm or a retry's relaunch announces nothing).
      const coldWake = warmPool.consumeColdWake(threadId);
      // the child is live: a mark reaching this entry now stops it (the same stop an interrupt or a dispose calls)
      // the gate's settleOutstanding after a drain timeout carries the usage held for background helpers (ruling U): a sync getter, nothing awaited
      stopGate.bindLive(e, { stop: () => stop(), kept: () => { const held = heldBgUsage(); return held ? { usage: held } : undefined; } });
      if (!turn.prewarm) {
        claimActive(activeTurn(turnId, broker, stop, () => launchTurn.stopRequested === true || retry.cancelled));
        // a relaunch's launch announces itself again, with the same turn id (turn.retrying precedes it); a Stop before it does not
        if (relaunch) e.started = false;
        e.markStarted();
        if (coldWake && !relaunch) {
          console.info(`claude wake thread=${threadId} cold=true`);
          emit({ ...base(threadId, turnId), type: "item.started", itemType: "tool", origin: "murage", itemId: `wake-${turnId}`, title: "Waking up: starting a fresh engine after a quiet spell" });
          emit({ ...base(threadId, turnId), type: "item.completed", itemType: "tool", itemId: `wake-${turnId}`, ok: true });
        }
      }

      // The descendant baseline is NOT taken here: it is taken synchronously
      // when the CLI's `init` message is handled (see handleLine), once its MCP
      // servers are connected. No await separates this point from the first
      // write below, so a Stop that reached the turn during setup is the only
      // cancellation to recheck, and it is rechecked right before any byte is
      // written: a stopped launch writes nothing and settles as cancelled when
      // the killed child closes.
      const cancelledBeforeWrite = () => launchTurn.stopRequested === true || retry.cancelled;

      // Ask for the command descriptions before the first message, as the
      // Agent SDK does (control_request `initialize`; its answer carries
      // `commands: [{name, description, argumentHint}]`). Nothing waits on
      // it: `init` names the commands either way, and a CLI that does not
      // answer only leaves them without descriptions.
      if (session.commands && !cancelledBeforeWrite()) {
        const ask = { type: "control_request", request_id: session.commands.requestId, request: { subtype: "initialize", hooks: { ...(session.broker ? CLAUDE_BASH_WIPE_HOOK : {}), ...CLAUDE_PRECOMPACT_HOOK } } };
        try {
          cliStdinWrite(session, JSON.stringify(ask) + "\n");
          appendNative(threadId, { dir: "out", source: "claude.sdk.message", msg: ask });
        } catch { /* the prompt write below reports a dead stdin */ }
      }

      // Intent warm: the engine is up and waits for the first real send. No turn
      // exists, nothing is written, and the engine is held for one activity window.
      if (turn.prewarm) {
        session.turn = null;
        session.broker?.pause();
        if (ctl.reservation && active.get(threadId) === ctl.reservation) forgetActive(threadId);
        retryState.delete(threadId);
        // The same idle clearing a settled turn gets: its token is not kept while the engine
        // waits (the next send writes a fresh one). The config and prompt files go once the
        // CLI has started from them (its init), or after a short grace if it never says.
        try {
          session.cred?.clear();
        } catch {
          closeSession(threadId, "credential clear failed");
          return { turnId };
        }
        // The config and prompt files go once the CLI confirms it started from them. One that
        // does not within its bound is retired first; its close then removes them.
        if (session.startConfirmed) dropStartFiles();
        else {
          session.startupTimer = setTimeout(() => {
            session.startupTimer = null;
            if (session.startConfirmed || session.closing || session.turn || sessions.get(threadId) !== session) return;
            closeSession(threadId, "startup not confirmed");
          }, prewarmFileGraceMs());
          session.startupTimer.unref?.();
        }
        session.spare = startingSpares.get(threadId);
        session.spare?.parked();
        armIdle(threadId, true);
        if (sessions.get(threadId) === session && !session.closing && !session.turn) console.info(`claude prewarm thread=${threadId} parked=true`);
        return { turnId };
      }
      // prompt over stdin as a stream-json message — never argv (ARG_MAX).
      // stdin stays OPEN: that is what keeps the session alive for a
      // mid-turn steer or the next turn; closeSession() ends it.
      if (cancelledBeforeWrite()) {
        // Stop already killed the child; its close settles the turn as cancelled.
        launchTurn.submission = Promise.resolve(false);
        turn.attemptNotWritten?.(launchAttempt);
        return { turnId };
      }
      // The new process connects its MCP servers in the background: wait
      // (bounded) for the ones this turn needs before the prompt goes in.
      let mcpGate: GateOutcome;
      const gateStartedAt = Date.now();
      try {
        mcpGate = await stopGate.step(e, gateMcpServers(session, threadId, Object.keys(mcpServers), () => turnId, cancelledBeforeWrite));
      } catch (error) {
        turn.attemptNotWritten?.(launchAttempt);
        throw error;
      }
      const gateMs = Date.now() - gateStartedAt;
      // A Stop during the wait killed the child: its close settles the turn as
      // cancelled. A child that died during it is settled (or relaunched) by its
      // close as a prompt that never reached it: nothing is written either way.
      if (cancelledBeforeWrite()) {
        launchTurn.submission = Promise.resolve(false);
        turn.attemptNotWritten?.(launchAttempt);
        return { turnId };
      }
      if (session.turn !== launchTurn || session.closing || session.child.exitCode !== null || !!session.child.signalCode) { turn.attemptNotWritten?.(launchAttempt); return { turnId }; }
      // Mounted reuse already requires every connection at the S2 barrier. A cold prompt needs its permission broker too.
      if (mcpGate.approvalsMissing) {
        turn.attemptNotWritten?.(launchAttempt);
        turnError({ message: `${ENGINE} couldn't connect to Murage for approvals. Nothing was sent. Try again in a moment.` });
        void settle(false, "mcp_unavailable");
        return { turnId };
      }
      // The wait was an await after the fence above: the fence runs again, with
      // none between it and the write. A refusal writes nothing and ends this
      // process; the turn is the harness's to re-run.
      let writeAttempt: number | void=undefined;
      // the launch attempt is settled BEFORE the fence can publish a refusal (no stamp withdrawal here: that stays after the fence)
      turn.attemptSettled?.(launchAttempt);
      try {
        if(turn.beforePrepare)turn.beforePrepare();
        else if(turn.prepareSubmit&&turn.beforeSubmit)turn.prepareSubmit(turn.beforeSubmit.bind(turn));
      } catch (error) {
        turn.attemptNotWritten?.(launchAttempt);
        if (typeof error === "object" && error !== null) submissionRefusals.add(error);
        launchTurn.settled = true;
        session.turn = null;
        forgetActive(threadId);
        retryState.delete(threadId);
        // the refusal is the caller's (the harness re-runs the turn): no ending, the entry leaves
        stopGate.leave(e);
        turnEntries.delete(turnId);
        noteRefused(threadId, turnId, turn, "submission refused");
        // Proven unwritten for THIS attempt only (attemptNotWritten above withdraws the stamp when every attempt of the turn is unwritten);
        // no arg-less notWritten here: a relaunch may reuse a turn whose earlier attempt was written (1.0.19 D2, as in Codex).
        if (!await refuseSubmission(error, "claude.prompt.launch2", threadId, turn, session) && sessions.get(threadId) === session) closeSession(threadId, "submission refused", refusalName(error));
        throw error;
      }
      if (commandCursor !== null && session.sessionId !== commandCursor) {
        turn.attemptNotWritten?.(launchAttempt);
        void settle(false, "command_needs_session", null, undefined, { final: true });
        return { turnId };
      }
      if (mcpGate.missing.length) launchTurn.toolsUnavailable = mcpGate.missing;
      if (mcpGate.readiness === "unknown" && mcpGate.required.length) launchTurn.mcpReadiness = "unknown";
      try {
        launchTurn.submission = stopGate.launch(e, () => writeUser(session, threadId, withToolsNotice(turnPrompt, mcpGate, Boolean(turn.engineCommand), session.relay), launchTurn.boundary, turn.images, turn.beforeSubmit, turn));
      } catch (error) {
        if (!(error instanceof GateStopped)) throw error;
        // a mark landed before the write: nothing is written, the stop reaches the child, its close settles the turn
        launchTurn.stopRequested = true;
        launchTurn.submission = Promise.resolve(false);
        turn.attemptNotWritten?.(launchAttempt);
        turn.attemptNotWritten?.(writeAttempt);
        stop();
        return { turnId };
      }
      const launchWritten = await stopGate.step(e, launchTurn.submission);
      // Settle the legacy setup attempt after the prompt's own fence. Settling
      // it first can withdraw twice when that later fence refuses a new attempt.
      turn.attemptNotWritten?.(launchAttempt);
      const promptRefusal=promptSubmissionRefusals.get(launchTurn.boundary);
      if(promptRefusal){
        if(typeof promptRefusal.error==='object'&&promptRefusal.error!==null)submissionRefusals.add(promptRefusal.error);
        launchTurn.settled=true;session.turn=null;forgetActive(threadId);retryState.delete(threadId);
        stopGate.leave(e);turnEntries.delete(turnId);
        noteRefused(threadId,turnId,turn,'submission refused');
        if(!await refuseSubmission(promptRefusal.error, "claude.prompt.launch2", threadId, turn, session)&&sessions.get(threadId)===session)closeSession(threadId,'submission refused',refusalName(promptRefusal.error));
        throw promptRefusal.error;
      }
      if (launchWritten) { noteSubmitted(threadId, launchTurn, turn, "spawned", spawnReason, dispatchAt, gateMs);  }
      else noteRefused(threadId, turnId, turn, "stdin write failed");
      if (!launchWritten) {
        // A failed write that may have sent bytes (it was in flight) is UNCERTAIN, never proven unwritten (1.0.19 D4); only a write refused
        // before it began (stdin not writable) is proven zero bytes.
        if (partialWrites.has(launchTurn.boundary)) turn.attemptUncertain?.(writeAttempt);
        else turn.attemptNotWritten?.(writeAttempt); // per attempt only: no arg-less notWritten (1.0.19 D2)
        // The message never reached the CLI whole. End the session and let
        // its close decide: a transient pre-accept failure may relaunch
        // (U-17), anything else settles as stdin_write_failed. The fallback
        // only settles a child that somehow outlives closeSession's kill.
        // Only THIS launch's session: its child may already have died and a
        // retry relaunched a successor on the thread while the write settled.
        if (sessions.get(threadId) === session) closeSession(threadId, "stdin write failed");
        const fallback = setTimeout(() => {
          if (session.turn === launchTurn) settle(false, "stdin_write_failed");
        }, 10_000);
        fallback.unref?.();
      }

      return { turnId };
    };

    /** The spare handle of each start in flight, taken by the session when it parks. */
    const startingSpares = new Map<string, SpareHandle>();
    /** Intent warm: start this thread's engine the way its next turn would (the last real
     * turn's cwd, env, MCP config, settings and warm key) and park it idle, held for one
     * window. A no-op without remembered inputs (after a restart, say), when an engine is
     * already live, or when the thread is busy. The next real turn still runs the warm-key
     * check, so changed settings, routeAsks or MCP config recycle this process. */
    /** P-FENCE 2 (presence): a send found this thread's prewarm still starting past its bound: it is hung. It is detached NOW:
     * the gate entry ends (abandoned) and its reservation or turn leaves `active` (its own stop recorded, so assertSoleDispatch ends
     * its launch). A Claude prewarm parks in the same tick as its spawn, so a CLI it already started is a parked session, which a
     * send never reuses while its start is unconfirmed (dispatchTurn, "prewarm-start-unconfirmed"). The send dispatches cold. */
    const detachPrewarm = (threadId: string, reason: "hung" | "away" = "hung") => {
      prewarming.abandon(threadId);
      const warming = active.get(threadId);
      if (warming && prewarmTurns.has(warming.turnId)) { try { warming.stop(); } catch {} forgetActive(threadId); }
      console.info(`claude prewarm detach thread=${threadId} reason=${reason}`);
    };
    // P-FENCE 2 (W-PR6 a): the owner went away (lock, sleep, idle): every prewarm of this instance still starting is detached the
    // same way (a Claude prewarm that already spawned is parked, and the away sweep retires it as an idle engine)
    const offOwnerAway = warmPool.onOwnerAway(() => {
      const threads = prewarming.threads();
      for (const threadId of threads) detachPrewarm(threadId, "away");
      return threads.length;
    });
    const prewarm = async (threadId: string, opts?: { fence?: PrewarmFence }): Promise<boolean> => {
      const mem = lastTurns.get(threadId);
      const held = sessions.get(threadId);
      // S1 (unchanged): a mounted turn is never prewarmed, whatever warm.s2r says; the skip is logged content-free (presence W-PR3 g)
      if (mem && mountedTurn(mem, !mem.draftOnly)) { console.info("prewarm skipped reason=mounted"); return false; }
      if (idleHeld > 0 || !mem || active.has(threadId) || resetBarriers.has(threadId) || resetBlocked.has(threadId) || (held && !held.closing && held.child.exitCode === null && !held.child.signalCode)) return false;
      const token = prewarming.begin(threadId);
      if (!token) return false;
      const turnId = newId();
      // a prewarm is gate-checked like a send (a dispose or a Stop All reaches it), but it announces nothing: no turn exists
      const pe = stopGate.enter(`${PREWARM_GATE_KEY}${threadId}`, { turnId, announceStart: false });
      turnEntries.set(turnId, pe);
      const spare = reuseStats.spare();
      startingSpares.set(threadId, spare);
      let stoppedBeforeLaunch = false;
      let wake = () => {};
      const stopped = new Promise<void>((resolve) => { wake = resolve; });
      const reservation = activeTurn(turnId, undefined, () => { stoppedBeforeLaunch = true; wake(); }, () => stoppedBeforeLaunch);
      let end = (_nothingLaunched: boolean) => {};
      const ended = new Promise<boolean>(resolve => { end = resolve; });
      setupEnds.set(turnId, { mcp: false, ended, end });
      active.set(threadId, reservation);
      try {
        // The fence reads the exact cursor the launch turns into --resume, in the launch's own no-await block (the beforeSubmit call before the spawn).
        const { fence } = opts ?? {};
        const cursor = typeof mem.resumeCursor === "string" ? mem.resumeCursor : null;
        await dispatchTurn({ ...mem, prewarm: true, background: false, sessionReset: false, ...(fence ? { beforeSubmit: () => fence(cursor) } : {}) }, undefined, { turnId, reservation, stopped, isStopped: () => stoppedBeforeLaunch, entry: pe });
        const parked = sessions.get(threadId);
        return parked?.turn === null && !parked.closing;
      } catch (error) {
        if (error instanceof PrewarmRefused) spare.lost(error.spareLoss);
        else if (!(error instanceof StoppedBeforeLaunch) && !(error instanceof GateStopped)) console.info(`claude prewarm thread=${threadId} failed=${error instanceof Error ? error.message : String(error)}`);
        if (active.get(threadId) === reservation) forgetActive(threadId);
        prewarmTurns.delete(turnId);
        return false;
      } finally {
        const setup = setupEnds.get(turnId);
        if (setup) { if (pe.live) setup.mcp = true; setup.end(false); setupEnds.delete(turnId); }
        stopGate.leave(pe);
        turnEntries.delete(turnId);
        startingSpares.delete(threadId);
        if (sessions.get(threadId)?.spare !== spare) spare.lost("not parked");
        prewarming.end(threadId, token);
      }
    };

    /** A user message into the running turn: the CLI delivers it before its
     * next model call. False when nothing is running here to steer. */
    const steer = async (threadId: string, text: string, beforeWrite?: () => void, interjectionId?: string): Promise<boolean> => {
      if (hasClaudeS2Pending(threadId)) return holdClaudeS2Input(threadId, text, beforeWrite);
      const s = sessions.get(threadId);
      if (!s || !s.turn || s.turn.settled || s.closing || s.child.exitCode !== null || !!s.child.signalCode) return false;
      // Nothing is written before the CLI's `init` has been handled (and the
      // descendant baseline taken); the steer waits for it and is dropped
      // if the turn was stopped or the process closed meanwhile.
      if (!s.initHandled||!s.turn.promptSent) return new Promise<boolean>((resolve) => (s.queuedSteers ??= []).push({ turn: s.turn!, text, beforeWrite, interjectionId, resolve }));
      if (!steerFenceHolds(beforeWrite, threadId, s.turn, "claude.stdin.steer")) return false;
      (s.turn.unreadSteers ??= []).push({ at: Date.now(), seq: ++steerReadSeq, id: interjectionId });
      extendSteerHold(s.turn);
      return writeUser(s, threadId, text, undefined, undefined, beforeWrite);
    };

    /** The reset itself; resetSession wraps it in the thread barrier. */
    const resetSessionBody = async (threadId: string, route?: string): Promise<boolean> => {
      // interruptTurn alone ignores retained idle sessions. Cancel any
      // active retry as well, then await this thread's existing close path.
      const session = sessions.get(threadId);
      active.get(threadId)?.stop();
      // A reset never fails the owner's turn (1.0.1.1). It used to wait
      // up to 10 s for the old CLI to close, then throw
      // CLAUDE_SESSION_RESET_TIMEOUT. Now the old process gets a short
      // grace to exit on stdin EOF; past it, its whole tree is killed
      // outright (no SIGTERM grace) and confirmed in the background.
      // Either way it leaves this thread's slot at once, so the next send
      // spawns a fresh session. It can no longer answer for the thread:
      // closeSession took its broker and credentials, its turn was
      // stopped, and frames with no open turn are dropped.
      // A SIGKILL'd tree is confirmed within CLI_FORCE_WAIT_MS, and its
      // close settles any turn it still held before the fresh session
      // starts. Only a process the kernel cannot end in that time leaves
      // the slot unconfirmed; its confirmation then finishes behind.
      const started = Date.now();
      let exited = true;
      if (session) {
        closeSession(threadId, "memory context reset", route ? `route=${route}` : undefined);
        exited = session.finishClose !== undefined || await new Promise<boolean>((resolve) => {
          const done = (value: boolean) => { clearTimeout(timer); session.child.off("close", closed); resolve(value); };
          const closed = () => done(true);
          const timer = setTimeout(() => done(false), CLAUDE_RESET_GRACE_MS);
          session.child.once("close", closed);
        });
      }
      // Force: a stop the child's own close already started (3 s SIGTERM
      // grace) is escalated to SIGKILL of the whole tree right now. EVERY
      // process of the thread is confirmed, the current one and any older
      // predecessor still retiring (1.0.1's requireRetiredStopped guarantee):
      // the barrier is only released once none is left, else the thread stays
      // quarantined and the next turn waits for the confirmation.
      const left = await confirmThreadStopped(threadId, CLAUDE_RESET_KILL_WAIT_MS, session);
      if (left.length) console.warn(`claude reset thread=${threadId} ${left.length} old process${left.length === 1 ? "" : "es"} not confirmed stopped; this thread stays blocked until confirmed`);
      if (session || left.length) console.info(`claude reset thread=${threadId} ms=${Date.now() - started} old=${exited ? "exited" : "killed"}${left.length ? " unconfirmed" : ""}`);
      return left.length === 0;
    };

    const resetThread = async (threadId: string, route?: string): Promise<boolean> => {
      stopGate.ask(threadId);
      // A send or prewarm cannot launch beside the tree being reset.
      let release = () => {};
      const barrier = new Promise<void>((resolve) => { release = resolve; });
      const previousBarrier = resetBarriers.get(threadId);
      resetBarriers.set(threadId, previousBarrier ? Promise.all([previousBarrier, barrier]).then(() => undefined) : barrier);
      try {
        return await resetSessionBody(threadId, route);
      } finally {
        release();
        const current = resetBarriers.get(threadId);
        if (current) void current.then(() => { if (resetBarriers.get(threadId) === current) resetBarriers.delete(threadId); });
      }
    };

    // Upstream #3433: a slow probe keeps the last version; only a real miss reads as not installed.
    const snapshotVersionOf = cliVersionReader(config.cli);
    const snapshot = async (): Promise<ProviderSnapshot> => {
      const env = claudeEnvironment(undefined, accountEnvironment());
      // item 5: both probes run on the handed map a turn gets, never the raw owner environment
      let probeEnv: NodeJS.ProcessEnv;
      // A login shell that failed is run again by the next launch or Check again, never by a status question.
      const account = await accountOf();
      if (provisional && !account.unread) void refreshModels();
      try { probeEnv = account.unread ? account.env as NodeJS.ProcessEnv : await claudeProbeEnv(env, config.configDir); }
      catch (error) { return { state: "unavailable", reason: `Murage could not prepare Claude's environment: ${(error as Error).message}` }; }
      // M9: the probe gets the stripped env and the bound profile, never STS (makes no model call)
      const bound = config.bedrock ? bedrockRuntime()?.bindings.read(instanceId) ?? null : null;
      if (config.bedrock && bound) { bedrockDeleteNames(probeEnv); bedrockSet(probeEnv, bound, bedrockAwsFiles(probeEnv, homedir())); }
      const probed = await cachedCliVersion(config.cli, probeEnv, execCli);
      // Upstream #3433: a slow probe keeps the last version; only a real miss reads as not installed.
      const probe = snapshotVersionOf(probed.error, probed.stdout);
      if (!("version" in probe)) return { state: "unavailable", ...probe };
      const { version } = probe;
      // Below the qualified minimum a turn would be refused: offer the update, not a sign-in.
      if (claudeVersionVerdict(version) !== "ok") return { state: "unavailable", version, reason: CLAUDE_UPDATE_MESSAGE };
      // The probe runs with the flags a turn gets, so it judges the login a turn will have.
      // (A Cloud home's launcher refuses the inline isolation flags; its rendered settings carry the same policy.)
      const auth = await claudeAuthStatus(config.cli, probeEnv, execCli, process.env.MURAGE_CLOUD_ROLE === "home" ? [] : ["--mcp-config", '{"mcpServers":{}}', ...claudeIsolation(env, process.cwd())]);
      // A CLI that refused those flags is not signed out: say what will fix it.
      if (auth.refusal) return { state: "unavailable", version, reason: auth.refusal.message };
      // M9: a Bedrock instance is authenticated when its binding is BOUND (no Claude sign-in) and always bills as metered (AWS), whatever the probe said
      if (config.bedrock) return { state: "available", version, authenticated: !!bound, billing: "metered" };
      // A probe that gave no status at all (a spawn error, a crash, a launch the OS refused) is not
      // a lost login: the CLI's own words, and "not verified" rather than "sign in", so chat stays open.
      // How it bills is unknown too, so neither "subscription" nor "API key" is claimed.
      if (auth.signedIn === undefined) return { state: "available", version, authUnverified: true, reason: auth.error };
      // The login shell was not read: the next launch reads it again and may run on another account.
      if (account.unread) return { state: "available", version, authUnverified: true };
      const authenticated = auth.signedIn;
      planUsageService.claudeSignIn(claudePlanSubject(instanceId), authenticated && auth.billing !== "metered" ? auth.signIn ?? "" : undefined);
      // Cloud home: the launcher holds a long-lived token; offer its renewal before it lapses.
      const renewSignIn = await cloudClaudeRenewalDue(authenticated);
      // claudeEnvironment strips ANTHROPIC_API_KEY, but the CLI's own login can still be an API key (a Console
      // "/login managed key", apiKeyHelper, Bedrock/Vertex): the probe runs on the turn's environment, so its
      // authMethod is the login a turn bills to. Unknown leaves billing unset ("as reported by the engine").
      // The owner's settings can still send the turn to another provider: then a "subscription" is not claimed either.
      const planUnproven = auth.billing === "subscription" && claudePaidElsewhere(probeEnv,
        [...claudeSettingsEnvFiles(probeEnv, process.cwd()).filter((file) => file.source === "user").map((file) => file.path), ...claudeManagedSettingsFiles()]);
      const reading: ProviderSnapshot = { state: "available", version, authenticated, ...(auth.billing && !planUnproven ? { billing: auth.billing, ...(auth.signIn ? { signIn: auth.signIn } : {}) } : {}), ...(renewSignIn ? { renewSignIn: true } : {}) };
      if (auth.firstParty) firstPartyLogins.set(reading, auth.signIn ?? "");
      return reading;
    };

    // The check runs the claude program, so to a conversation deletion it reads as Claude being open: it goes through the gate the deletion
    // pauses and waits on (engine-one-shots.ts). Asked for during a deletion, the last answer is given rather than held until it ends.
    let lastSnapshot: ProviderSnapshot | undefined;
    const gatedSnapshot = async (): Promise<ProviderSnapshot> => lastSnapshot && oneShots.isPaused("claude") ? lastSnapshot : lastSnapshot = await oneShots.run("claude", undefined, snapshot);

    /** One-shot Claude call with the prompt on stdin, never argv. Approval
     * summaries can contain paths, commands, or secrets, so the generic
     * `claude -p "prompt"` shape is not safe for review. No tools or MCP
     * servers are mounted in this isolated process. */
    // A background run of the engine: a conversation deletion pauses these, and one it stopped starts again afterwards (engine-one-shots.ts).
    const generateReview = (prompt: string, signal?: AbortSignal, proposalModel?: string, botId?: string, memory?: { gate?: LearningGate; sent?: boolean }, folder?: string): Promise<string> =>
      oneShots.run("claude", signal, async (runSignal) => {
        // Below the qualified minimum the call is refused with code update_required, before any launch.
        const probeBase = claudeEnvironment(proposalModel ?? reviewModel, accountEnvironment());
        await requireClaudeCliVersion(config.cli, probeBase, runSignal, execCli, () => claudeProbeEnv(probeBase, config.configDir));
        return runReview(prompt, runSignal, proposalModel, botId, memory, folder);
      }, true);
    /** Learning on this login (cli-memory-learning.ts): the review call with every tool off, no session file, the resolved bot folder. */
    const memorySession: MemorySessionRunner = async (prompt, signal, { gate, cwd: folder }) => {
      botFolderOrThrow({ cwd: folder });
      const memory: { gate?: LearningGate; sent?: boolean } = { ...(gate ? { gate } : {}) };
      try { return await generateReview(prompt, signal, reviewModel, undefined, memory, folder); }
      catch (error) {
        // the fence refused a re-run (a deletion's one-shot pause stopped an attempt that had written): that attempt was sent, so this is
        // an interrupted call, not "nothing sent"; a refusal before any write stays the typed, content-free refusal
        if (error instanceof BotFolderUnavailableError) throw error;
        if (isMemorySendFenced(error) || isMemorySendBusy(error)) throw memory.sent || (gate?.released ?? 0) > 0 ? Object.assign(new Error("MEMORY_EXTRACTION_REQUEST_FAILED"), { interrupted: true }) : error;
        throw error instanceof Error && !("status" in error) ? Object.assign(engineFailure(error.message), "code" in error ? { code: error.code } : {}) : error;
      }
    };
    const runReview = async (prompt: string, signal?: AbortSignal, proposalModel?: string, botId?: string, memory?: { gate?: LearningGate; sent?: boolean }, folder?: string): Promise<string> => {
      const cwd = botFolderOrThrow({ cwd: folder });
      // A title, a memory pass or a review only quotes chats and commands (outsider-turn.ts).
      prompt = plainMentions(prompt);
      const turnEnv = claudeEnvironment(proposalModel ?? reviewModel, accountEnvironment());
      // The bot this review or proposal is for: the launcher refuses a Cloud run that names none.
      cloudTurnBot(turnEnv, botId);
      // Same isolation as a turn: no MCP server, hook, plugin or personal CLAUDE.md of the
      // owner's, with the owner's login untouched. A proposal also gets no tools at all.
      const isolation = process.env.MURAGE_CLOUD_ROLE === "home" ? [] : claudeIsolation(turnEnv, cwd);
      // Rule 74: the review CLI is handed the pins like a turn, on the finished map (a Cloud home: on top of this call's
      // cloudTurnEnvironment map, which handedEngineEnv refuses to be handed without).
      const handed = await handedEngineEnv({ cwd, ...claudeHand(turnEnv, config.configDir) }, turnEnv);
      const env = handed.env;
      // M9: the review CLI is a Bedrock launch like a turn (same identity check, R7, Delete and Set).
      const bedrockLaunched = await bedrockStep(env, cwd, signal, true);
      return new Promise((resolve, reject) => {
        // The learning gate (memory/learning-send.ts, H1-SENDLOCK): the cheap check first, so a call whose words were forgotten while it
        // waited (the queue, a deletion's one-shot pause and its re-run, the version and env reads above) starts no process; the write
        // itself runs inside gate.send below, so the check and the prompt bytes leaving hold one write lock.
        try { memory?.gate?.check(); } catch (error) { reject(error); return; }
        // M9 FENCE: a re-bind during the awaits above refuses with R4 and no process (sync with the spawn below)
        if (bedrockLaunched) { const fenced = bedrockFence(instanceId, bedrockLaunched); if (fenced) { reject(Object.assign(new Error(fenced), { bedrockRefusal: true })); return; } }
        // The claude whose --version the review was gated on (turnEnv: Murage's own PATH), not the handed PATH's first.
        const launchCli = engineLaunchFile(config.cli, turnEnv);
        // Same isolation as a turn: no MCP server, hook, plugin or personal CLAUDE.md of the
        // owner's, with the owner's login untouched. A proposal also gets no tools at all.
        let child: ReturnType<typeof spawnCli>;
        // a spawn that throws wrote nothing and released nothing
        child = spawnCli(
          launchCli,
          // stream-json so the call knows when the CLI started work (`init`): only what it printed
          // before then is read as a refusal of Murage's own flags, the same rule as a turn.
          ["-p", "--model", proposalModel ?? reviewModel, "--output-format", "stream-json", "--verbose",
            // Cloud home: the launcher's review grammar. --strict-mcp-config with no config file
            // mounts no server, and the rendered settings and managed policy carry no hooks, so
            // the inline --mcp-config and --settings (refused there) are not needed.
            ...(process.env.MURAGE_CLOUD_ROLE === "home" ? ["--tools", "", "--strict-mcp-config", "--no-session-persistence"]
              : [...(proposalModel ? ["--tools", "", "--no-session-persistence"] : []),
                "--mcp-config", '{"mcpServers":{}}', ...isolation])],
          {
            stdio: ["pipe", "pipe", "pipe"],
            env,
            cwd,
          },
          // S4 power (design sections 1 and 7): the Windows job, as the turn spawn; no hostPower on Mac or Linux.
          engineJob({ posixHostPower: false }),
        );
        let stdout = "";
        const stderr = new EngineStderrCapture();
        /** stderr as it stood when `init` arrived; null until then */
        let preInitStderr: string | null = null;
        let result: { text: string; isError: boolean } | null = null;
        let settled = false;
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          if (error) reject(error);
          else resolve((result?.text ?? "").trim());
        };
        const readLine = (line: string) => {
          let frame: { type?: unknown; subtype?: unknown; result?: unknown; is_error?: unknown };
          try { frame = registerBusyloopPayloadSite("read", JSON.parse(line)); } catch { return; }
          if (frame.type === "system" && frame.subtype === "init" && preInitStderr === null) preInitStderr = stderr.text;
          if (frame.type === "result") result = { text: typeof frame.result === "string" ? frame.result : "", isError: frame.is_error === true };
        };
        const onAbort = () => {
          killCliTree(child);
          finish(new Error("Claude review aborted"));
        };
        const timer = setTimeout(() => {
          killCliTree(child);
          finish(new Error("Claude review timed out"));
        }, 60_000);
        timer.unref?.();
        child.stdout.setEncoding("utf8");
        child.stderr.setEncoding("utf8");
        let seen = 0;
        child.stdout.on("data", (chunk: string) => {
          seen += chunk.length;
          if (seen > 1_000_000) {
            killCliTree(child);
            finish(new Error("Claude review output exceeded 1 MB"));
            return;
          }
          stdout += chunk;
          let newline = stdout.indexOf("\n");
          while (newline >= 0) {
            readLine(stdout.slice(0, newline));
            stdout = stdout.slice(newline + 1);
            newline = stdout.indexOf("\n");
          }
        });
        child.stderr.on("data", (chunk: string) => {
          stderr.push(chunk);
        });
        child.on("error", (error) => finish(error));
        child.on("close", (code) => {
          if (stdout.trim()) readLine(stdout);
          const failed = result?.isError ? (engineStderrRedacted(result.text, false).trim() || `Claude review failed`) : null;
          if (code === 0 && result && !failed) { finish(); return; }
          // a refusal of the launch flags only counts from before the CLI's `init`
          const refusal = claudeLaunchRefusalError(preInitStderr ?? stderr.text);
          finish(refusal ?? new Error(failed ?? (stderr.cardEnd(8_192) || (code === 0 ? "Claude review gave no result" : `Claude review exited ${code}`))));
        });
        // pre-aborted: kill, no stdin.end, nothing released
        if (signal?.aborted) onAbort();
        else {
          signal?.addEventListener("abort", onAbort, { once: true });
          const wirePrompt = registerBusyloopRequestSite(fluxRouteFor(env.ANTHROPIC_BASE_URL), prompt);
          // the prompt goes in on stdin (never argv), inside the gate's lock: a refusal or busy lock kills the child with stdin unwritten
          const gate = memory?.gate;
          if (gate) {
            try { gate.send(() => { cliStdinWrite({ child }, wirePrompt); cliStdinEnd({ child }); }); }
            catch (error) {
              // memorySession reads gate.released: a release before the throw is an interrupted call, never "nothing sent"
              killCliTree(child);
              finish(error instanceof Error ? error : new Error(String(error)));
              return;
            }
          } else { cliStdinWrite({ child }, wirePrompt); cliStdinEnd({ child }); }
          if (memory) memory.sent = true;
        }
      });
    };

    return withRequestDelivery(withCliMemoryLearning({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName: input.displayName,
      enabled: input.enabled,
      sessionContract: CLAUDE_ISOLATION_CONTRACT,
      get models() {
        return models;
      },
      deferredCatalog: !config.bedrock,
      refreshModels: () => refreshModels(),
      // A named account that cannot be used throws here, as its turns do.
      accountEnvironment: chatAccount,
      snapshot: gatedSnapshot,
      adapter: {
        provider: DRIVER_KIND,
        mcpToolSurface: CLAUDE_TOOL_SURFACE,
        capabilities: {
          sessionModelSwitch: "in-session",
          // Native write producer owner: recall-fix-a; dispatch contract consumer owner: recall-fix-a.
          // Preparation emits no user prompt. Every prompt release runs the
          // durable submission callback and final byte fence in writeUser.
          // Only proven unwritten attempts may be rebuilt by the dispatcher.
          fencedWrites: true,
          // H1-SENDLOCK: the learning runner (memorySession) writes its prompt inside gate.send
          fencedLearningWrite: true,
          agentsMcp: true,
          memoryMcp: true,
        customMcp: true,
          computerMcp: true,
          composioMcp: true,
          phoneMcp: true,
          browserMcp: true,
          images: true,
          // The prompt is a stream-json user message whose `content` may be an
          // array of Anthropic content blocks; claude 2.1.276 reads
          // {type:"image",source:{type:"base64",media_type,data}} off it.
          imagesInline: true,
          effortLevels: ["low", "medium", "high", "xhigh", "max"],
          queueing: true,
          localComputerMcp: true,
          textOnlyTurn: true,
        },
        // PIP reflection: one tool-free structured call in a temp root with a reduced env.
        textOnlyExecutable: () => config.cli,
        prepareTextOnlyTurn,
        textOnlyTurn: turn => prepareTextOnlyTurn(turn.model, turn.providerRoute).turn(turn),
        sendTurn,
        prewarm,
        steer,
        interruptTurn: async (threadId, turnId) => {
          stopGate.ask(threadId, turnId);
          const live = active.get(threadId);
          if (turnId && live?.turnId !== turnId) {
            // A repeated exact-turn Stop may report only that same thread's
            // recorded teardown proof. It never claims a current idle child
            // or a successor, and an absent proof remains unconfirmed.
            const proof = stopProofs.get(turnId);
            if (proof?.threadId !== threadId) return { closeConfirmed: false, reason: "stop-failed" };
            return exactStopResult(proof);
          }
          // Between two tries the turn has no process but the one that ended: its exit is what this Stop waits for. Without it nothing could
          // ever confirm the Stop, and the chat stayed busy.
          const target = sessions.get(threadId) ?? retryState.get(threadId)?.ended;
          const targets = [...new Set([...(target ? [target] : []), ...(retiringByThread.get(threadId) ?? [])])];
          live?.stop();
          if (live) rememberStopProof(threadId, live.turnId, targets, targets.length === 0);
          // A thread-wide Stop also retires the idle process whose settle
          // check the waiting dispatch was using. An exact-turn Stop cannot
          // claim an unrelated idle predecessor or a successor.
          const kept = sessions.get(threadId);
          if (!turnId && kept && !kept.turn) closeSession(threadId, "stop");
          // A replaced predecessor still shutting down is this thread's too.
          if (retiringByThread.has(threadId)) await requireRetiredStopped(threadId);
          // Expose the exact proof already captured above. A setup Stop cannot
          // release its owner on the legacy "requested" result alone.
          if (live) return stopProofs.get(live.turnId)?.promise ?? { closeConfirmed: false, reason: "stop-failed" };
        },
        awaitTurnTeardown: async (threadId, turnId) => {
          if (!turnId) return { closeConfirmed: false, reason: "stop-failed" };
          const proof = stopProofs.get(turnId);
          if (!proof || proof.threadId !== threadId) return { closeConfirmed: false, reason: "stop-failed" };
          return exactStopResult(proof);
        },
        awaitTurnClose: (threadId, turnId) => {
          const proof = turnId ? stopProofs.get(turnId) : undefined;
          return proof?.threadId === threadId ? proof.closed : new Promise<void>(() => {});
        },
        knowsTurnClose: (threadId, turnId) => {
          const proof = stopProofs.get(turnId);
          return proof?.threadId === threadId ? proof.child : undefined;
        },
        // A Stop that found no live turn, or raced its end before any proof, has no child here.
        turnChildTracked: (threadId, turnId) => stopProofs.childTracked(threadId, turnId),
        holdIdle: async () => {
          idleHeld++;
          let confirmed = true;
          // A prewarm already starting meets the hold at its spawn, or parks and is closed on the spot (armIdle): let it end first.
          for (const threadId of [...new Set([...sessions.keys(), ...active.keys()])]) {
            if (prewarming.has(threadId) && !(await prewarming.wait(threadId, HOLD_CLOSE_MS))) confirmed = false;
          }
          // Close every idle engine and wait for each one to actually exit: only then is its transcript no longer being written.
          const exits: Array<Promise<boolean>> = [];
          for (const [threadId, kept] of [...sessions]) {
            if (kept.turn || active.has(threadId)) continue;
            closeSession(threadId, "deletion-hold");
            exits.push(childExited(kept.child, HOLD_CLOSE_MS));
          }
          if ((await Promise.all(exits)).some((exited) => !exited)) confirmed = false;
          // A replaced predecessor still shutting down (retiringByThread) may still be writing the transcript.
          if ((retiring.size > 0 || retiringByThread.size > 0) && (await stopRetiring()) > 0) confirmed = false;
          let released = false;
          return { confirmed, release: () => { if (!released) { released = true; idleHeld = Math.max(0, idleHeld - 1); } } };
        },
        resetSession: async (threadId, why) => { await resetThread(threadId, why?.route); },
        closeThread: async (threadId) => {
          if (stopGate.hasOpen(threadId) || stopGate.hasOpen(`${PREWARM_GATE_KEY}${threadId}`)) return false;
          const stopped = await resetThread(threadId, "refused-no-id");
          for (const relay of unownedRelays.get(threadId) ?? []) relay.sweep(true);
          return stopped && !unownedRelays.has(threadId);
        },
        respondToRequest: async (threadId, requestId, decision) => {
          // MCP-ELICITATION-109: an elicitation card is this driver's own too
          const elicitAsk = elicitAsks.get(`${threadId}\u0000${requestId}`);
          if (elicitAsk) {
            if (decision.behavior !== "answer") {
              return await elicitAsk.end("decline", "user") ? "rejected" : "unavailable";
            }
            // answers that do not fit the card are not delivered: the card stays, as the broker's do
            const given = decision.answers?.length ? decision.answers : answersFromMessage(elicitAsk.questions, decision.message);
            const checked = given ? validateAnswers(elicitAsk.questions, given) : null;
            if (!checked?.ok) return "unavailable";
            return await elicitAsk.end("accept", "user", checked.answers) ? "answered" : "unavailable";
          }
          // fail-closed by construction: no broker, or an ask that already
          // timed out / settled, is `unavailable` — the caller denies
          const broker = sessions.get(threadId)?.broker ?? active.get(threadId)?.broker;
          if (!broker) return "unavailable";
          const behavior = decision.behavior === "answer" ? "answer" : decision.behavior;
          // Rule 69e / 72 / 73d: the verdict may hand back the narrowed call (`updatedInput`) or a
          // narrowing denial (`source: "narrow"`). A narrowing denial is delivered as a plain deny
          // with its reason and no card; the third identical one in a turn is NOT delivered: the
          // ask stays pending, so the card the owner can answer is the one raised.
          const extra = decision as { source?: unknown; updatedInput?: unknown };
          const key = `${threadId}\u0000${requestId}`;
          const call = askCalls.get(key);
          if (extra.source === "narrow" && behavior === "deny" && call && narrowDenials.raiseCard(call.turn, call.tool, call.text)) return "card";
          const updated = extra.updatedInput && typeof extra.updatedInput === "object" && !Array.isArray(extra.updatedInput) ? (extra.updatedInput as Record<string, unknown>) : undefined;
          if (behavior === "allow" && !broker.allowFits(requestId, updated)) {
            const live = sessions.get(threadId)?.turn;
            const how = live ? settleOversizePermissionReply({ threadId, requestId, turnId: live.turnId, providerInstanceId: instanceId }, PERMISSION_REPLY_TOO_LARGE) : "none";
            // cause22 caps r3: on the owner's turn the reply cap denies this ONE ask with a fixed note; the engine reads it and the turn goes on
            if (how === "deny" && broker.answer(requestId, "deny", OWNER_PERMISSION_REPLY_TOO_LARGE)) { askCalls.delete(key); return "rejected"; }
            answerTransport.guardRelease(threadId, requestId, () => false);
            return how === "card" ? "card" : "unavailable";
          }
          if (!broker.answer(requestId, behavior, decision.message, decision.answers, updated)) return "unavailable";
          askCalls.delete(key);
          return behavior === "allow" ? "allowed-once" : behavior === "answer" ? "answered" : "rejected";
        },
        hasSession: (threadId) => active.has(threadId),
        stopAll: async () => {
          stopGate.ask();
          for (const { stop } of active.values()) stop();
          for (const threadId of [...sessions.keys()]) closeSession(threadId, "stopAll");
          await requireRetiredStopped();
        },
        onEvent: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      generateText: async (prompt, botId, cwd) => generateReview(prompt, undefined, undefined, botId, undefined, botFolderOrThrow({ cwd })),
      reviewPermission: async (prompt, signal, botId, cwd) => generateReview(prompt, signal, undefined, botId, undefined, botFolderOrThrow({ cwd })),
      proposeProject: async (prompt, signal, model, botId, cwd) => generateReview(prompt, signal, model, botId, undefined, botFolderOrThrow({ cwd })),
      dispose: async () => {
        offOwnerAway();
        // closing for every turn now and every turn that enters later, before anything else
        stopGate.close();
        for (const { stop } of active.values()) stop();
        for (const threadId of [...sessions.keys()]) closeSession(threadId, "dispose");
        // every turn ends before listeners clear: the drain waits (bounded), the rest end closing
        const open = await stopGate.drain(providerCloseDeadlineMs());
        stopGate.settleOutstanding(open);
        await requireRetiredStopped();
        listeners.clear();
      },
    }, { run: () => memorySession }), answerTransport);
  },
};
