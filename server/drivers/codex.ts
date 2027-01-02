import { isProxyAuthChallenge } from "../key-rejections.ts";
import { pinEngineAccount } from "../engine-account-env.ts";
import { mergeModelCatalog } from "../model-catalog-refresh.ts";
import { clearCompaction, markCompacted, pendingCompaction } from "./compaction-marks.ts";
import { notOwnersEngineLine, notOwnersOldCodexLine, notOwnersTurn } from "./outsider-turn.ts";
import { askExecWipe, deliverWipeGuardTerminal, wipeGuardTurnEnvironment } from './murage-exec-wipe.ts';
import { windowsHidePrelude } from "../../shared/win-hide-child-process.mjs";
import { guardEngineRelease, nativeReleaseHeld } from '../decision/provider-release.ts';
import { deliverNative, type NativeAskSlot, type AskMode } from './native-ask.ts';
import { recordPostureAck } from './posture-tap.ts';
import { RequestTransport } from './request-transport.ts';
import { PostureBarrier, POSTURE_CONTINUATION } from "./posture-barrier.ts";
import { withRequestDelivery } from "./request-delivery.ts";
import { approvalDecision } from "../approval-decision.ts";
import { HOOK_CHECK_DENIED, checkHookCanon, checkAllHookCanon, ownHookCanon, releaseHookCanon } from "../hook-safety.ts";
import { HelperReadEvidence } from './helper-read-evidence.ts';
import { complete_flag } from '../turn-settle.ts';
import { NotModelRequest } from "../../shared/engine-transport.ts";
import { ownToolsSwitchedOff } from "../../shared/own-servers.ts";
import { registerBusyloopPayloadSite, fluxRouteFor, registerBusyloopRequestSite } from "../../shared/flux-route.ts";
import { gatewayBusyLine } from "../limit-continuation.ts";
import { isTerminal as isFluxTerminal } from "../../shared/flux-busyloop.ts";
import { ownerServersDownNotice } from "./mcp-readiness.ts";
import { CliMountRelay, mountedTurn } from "./cli-mount-relay.ts";
import { engineJsonLine } from "./engine-wire.ts";
import { assertConsumingMountAdmission } from "./mcp-mounts.ts";
import { releaseNativeAnswer, refusalFor, composeClose, fencedOf, settleRecord, type CloseResult, type ConfirmedClose, type FencedRefusal, type FencedRefusalRecord, type RefusalOwner } from "./engine-input.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { recordOutsideInstallChange } from "../outside-wire.ts";
import { cliFluxBudget, fluxKeyBlocked, fluxKeyRefusal } from "./cli-flux-budget.ts";
import { nativeTurnModel } from "../default-engine.ts";
import { cloudTurnBot, cloudTurnEnvironment, cloudTurnRender, cloudTurnRenderContents, type CloudCodexPolicy, type CloudMcpStanza } from "../cloud-home/turn-process.ts";
import { botFolderOrThrow, programFolderOrThrow } from "../bot-folder.ts";
import { queryCloudBotState, type CloudLauncherSpawn } from "../cloud-home/bot-state.ts";
import { cloudMcpStanza } from "../cloud-home/engine-render.ts";
import { cloudEngineSignedInSomewhere } from "../cloud-home/signin-status.ts";
import { CODEX_TOOL_SURFACE, renderMurageTurn } from "../murage-tool-surface.ts";
import { notePromptSent } from "../turn-hold.ts";
import { isRoutineOutput, markTurnOutside, noteRoutineOutput, routineOutputFile } from "../email/external-marks.ts";
import { spanTurn } from "../outside-wire.ts";
// Codex driver — upstream CodexDriver skeleton over agentcal's
// drivers/codex.js runtime: the official `codex` CLI headless over its
// app-server JSON-RPC protocol (newline-delimited JSON on stdio).
// Completion is a real `turn/completed` notification; approval requests
// arrive as in-process server→client JSON-RPC requests and surface as
// canonical request.opened events (answered via respondToRequest — no MCP
// proxy or unix socket needed, unlike claude). Verified against
// codex-cli 0.144.4 by agentcal.
//
// resumeCursor is the codex thread id; a later turn tries thread/resume
// and falls back to a fresh thread/start.
import { applyProviderRoute } from "../provider-routing.ts";
import { homedir } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync, statSync } from "node:fs";
import { tomlTopLevelNames } from "../engine-setup-readers/toml.ts";
import { relative, sep } from "node:path";
import { CRED_FILE_ENV, CRED_SERVER_ENV } from "../turn-credential.ts";
import { anyMountIncomplete, clearMountsIncomplete, connectorMountRefsOf, CRED_FILE_PLACEHOLDER, connectorScopeOf, createTurnCredentialStore, splitTurnSecrets, type TurnCredentialStore } from "./turn-credentials.ts";
import { descendantPids, untrackedDescendants } from "./process-tree.ts";
import { reuseStats, type ReuseProcess, type SpareHandle } from "./reuse-stats.ts";
import { diffWarmKey, stableJson, warmKey, type WarmKey } from "./warm-key.ts";

import { DATA_DIR, stripCapturedProviderEnv, stripRoutingEnv, stripWorkspaceCredentialEnv } from "../config.ts";
import { computerProxyEnv } from "../container-computer.ts";
import { CODEX_APPROVAL_PIN_ARGS, CODEX_WINDOWS_SANDBOX_ARGS, codexIsolationArgs, codexTurnPolicy, scopedCodexHome, windowsSandboxSetupFailure, windowsSandboxSetupLine } from "./codex-isolation.ts";
import { ScopeUnavailableError, engineUpdateRequired, scopeLocalFailureOf, withScopeRetry } from "./scoped-cli-home.ts";
import {
  CODEX_EXEC_YIELD_MIN, CODEX_GATE_MIN, CodexHookGate, HOOK_ASK_BOUND_MS, HookDecisionTable, hookLivenessSetting, codexGatePlan, codexNativeEditCall, codexEngineKeyArgs, codexShellFormArgs,
  CODEX_HOOK_EXE_ENV, CODEX_HOOK_LAUNCH_ENV, codexToolsHidden, hookConfigOf, hooksListBounds, hookWindowsLaunchValue, newHookToken, routeDelivery, tripwireLine, trustHooks, versionAtLeast, writeHookFiles,
  HOOK_ENV_VAR, hookEnvPathOf, sweepHookEnv, hookRuntime, warmHookRunner,
  type CodexGatePlan, type HookAnswer, type HookDelivery, type HookRoute, type HookStopAnswer,
} from "./codex-hook.ts";
import { chatAccountEnv, execEnvHanded, execEnvNow, handedEngineEnv, ownedTurnNames, type HandedEnv } from "../engine-env.ts";
import { NarrowDenials } from "../narrow-denials.ts";
import { CodexAccountChannel, codexPlanUsageLeanRead, codexPlanUsageSupported } from "../plan-usage.ts";
import { HookProof, TurnRefusal, hookDidNotStartLine } from "./turn-refusal.ts";
import { appendDecision } from "../decision-log.ts";
import { awaitScopeStart } from "./scoped-cli-home.ts";
import { ENGINE_COMPACTED_RECOVERY, renderDriverReplay, textForNativeSession } from "../turn-context.ts";
import { cliSig, engineLaunchFile, knownCliVersion, noteVersionProbe, rememberCliVersion, versionProbeAllowed } from "./isolation-cache.ts";
import { customMountEntries } from "../custom-mcp-mounts.ts";
import { codexConfigMcpServerNames, externalMcpRecords, mountedMcpServerNames } from "./codex-mcp-names.ts";
import type { ExecEnv, McpMountRecord } from "../../shared/mount-identity.ts";
import { wakeAwareTimeout } from "../sleep-clock.ts";
import { humanWaitOpen } from "../harness/human-wait.ts";
import { createPrewarmGate, createTurnMemory, PrewarmRefused, spawnInputsOf, warmPool, pastWarmMaxAge, spawnedAtOf } from "./warm-pool.ts";
import { awaitCliRootClose, awaitCliTreeStopped, CLI_FORCE_WAIT_MS, cliVersionReader, cliVersionUnanswered, describeSpawnFailure, engineJob, engineProcessPid, execCli, killCliTree, spawnCli, hostPowerKeyField } from "../procs.ts";
import { enginePathFromEnv, noteEnginePath } from "../outside-scan.ts";
import type { EngineInstall, PrewarmFence } from "../contracts.ts";
import { cachedCliVersion } from "../cli-version-cache.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";

import type {
  DriverCreateInput,
  ProviderDriver,
  ProviderInstance,
  ProviderSnapshot,
  RuntimeEvent,
  RuntimeEventListener,
  SendTurnInput,
} from "../contracts.ts";
import { newEventId, newId } from "../contracts.ts";
import { commandKind } from "../step-facts.ts";
import { codexHome, codexSignInMark, CodexCatalogUnavailable, CodexCatalogUpdateRequired, CodexVersionUnverified, codexProviderKeyLine, decodeCodexSelection, OFFICIAL_CODEX_PROVIDER, readCodexModelCatalog, STATIC_CODEX_MODELS } from "./codex-catalog.ts";
import { codexLocalProviderArgs } from "./local-inject.ts";
import { withCliMemoryLearning } from "./cli-memory-learning.ts";
import { fencedSubmit } from "./engine-input.ts";
import { fluxKey } from "../flux-config.ts";
import { FLUX_CODEX_TABLE_HEADERS } from "../flux-memory-wire.ts";
import { applyFluxSurface, FLUX_CONTEXT_FLOOR, FLUX_CODEX_ENV_KEY, FLUX_CODEX_PROVIDER, FLUX_RESPONSES_BASE } from "../flux-routing.ts";
import { codexFluxProviderFor, codexHttpHeaderArgs, fluxMemoryContextForTurn, fluxMemoryDecision, logFluxMemoryHeaders } from "../flux-memory-headers.ts";
import { fluxIdIsRoutable } from "../flux-surface.ts";
import { engineUsageTagsAllowed, FLUX_FEATURE_HEADER, fluxUsageForTurn, fluxUsageHeaders } from "../flux-usage-tags.ts";
import { augmentedPath } from "../env-path.ts";
import { classifyError, computeBackoff, interruptibleDelay, RETRY_MAX_ATTEMPTS } from "./retry.ts";
import { appendNative } from "./native.ts";
import { extractMcpImages } from "../mcp-tool-images.ts";
import { createBoundedLineSplitter } from "./bounded-lines.ts";
import { LINE_FITTED_NOTICE } from "../owner-turn-caps.ts";
import { registerIntake } from "../harness/intake.ts";
import {
  codexNoAnswers,
  fromCodex,
  fromCodexAsync,
  fromElicitationForm,
  toCodexAnswers,
  toElicitationContent,
  type QuestionAnswer,
  type QuestionSpec,
} from "../question-normalize.ts";
import { QUESTION_TIMEOUT_MS } from "../../shared/questions.ts";
import { CODEX_BUILTIN_COMMANDS, normalizeEngineCommands } from "../engine-commands.ts";
import { engineClosedLine, plainDuration } from "./stop-copy.ts";
import { createStopGate, GateStopped, type Classify, type GateEntry } from "./stop-gate.ts";
import { redactSecretsInText } from "../redact.ts";
import { providerCloseDeadlineMs } from "./child-teardown.ts";
import { cloudHomeCopy } from "../cloud-home/copy.ts";
import { assertFinalEngineEnv, assertNoFluxInSignInArgs, scrubFluxFromSignInEnv } from "../cloud-home/engine-flux-guard.ts";
import { boundedToolInput, codexApprovalText } from "../approval-text.ts";
import { EngineStderrCapture } from "./acp/core.ts";
import { backgroundCapNote, backgroundWaitCapMs, SubtaskTracker } from "../subtasks.ts";
import { shellDialectOf } from "../shell/pwsh.ts";
import { reportUnsupportedCalls, rolloutMark, type RolloutMark } from "./codex-unsupported-calls.ts";
import { stepCalled, stepReturned } from "../step-detail.ts";
import { engineNotClosedSentence, sendRefusedNotClosedSentence } from "../direct-late-close.ts";

export { decodeCodexSelection, readCodexModelCatalog, STATIC_CODEX_MODELS } from "./codex-catalog.ts";

/** The hook socket's own close (the gate destroys it right after the refusal callback); one part of the CX5 composite close. */
const socketClosed = (socket: { destroyed: boolean; once(event: "close", fn: () => void): unknown }): Promise<boolean> => socket.destroyed ? Promise.resolve(true) : new Promise<boolean>(resolve => { socket.once("close", () => resolve(true)); });

const DRIVER_KIND = "codex";
/** Codex mounts the phone under a name of its own, never a bot's server's
 * (mcp-registry.ts reserves it); its tools are named under it. */
/** Test seam (nativecrash CXR/CXG): each hook gets a claim that fences the turn exactly as a late refusal whose close the lease won would
 * (fenced, not yet settled). onRetire: on entry to retireAfterExit / retireAndRelaunch (after the attempt was abandoned); onBackoff: inside
 * their backoff, after the pre-backoff fence check; onRpcFailure: in the launch catch, before the relaunch decision. */
type CodexSeamClaim = (error: unknown) => void;
export const codexBackoffSeam: { onRetire?: (claim: CodexSeamClaim) => void; onBackoff?: (claim: CodexSeamClaim) => void; onRpcFailure?: (claim: CodexSeamClaim) => void } = {};
export const CODEX_PHONE_MOUNT = "murage_phone";

export interface CodexConfig {
  cli: string;
  fullAuto: boolean;
}

/** What kind of look at files a Codex item was: a shell command only as Codex itself read it (commandActions), or a web search. */
const codexStepKind = (item: any) => item.type === "commandExecution" ? commandKind(item.commandActions) : item.type === "webSearch" ? "search" as const : undefined;
function decodeConfig(raw: unknown): CodexConfig {
  const o = (raw ?? {}) as Record<string, unknown>;
  return {
    cli: typeof o.cli === "string" ? o.cli : "codex",
    fullAuto: o.fullAuto === true,
  };
}

/** Read by the model, not the owner: a Stop hook's block reason. */
const CARD_ANSWERED_NOTE = "The owner has now answered the approval you were waiting for. If a code cell is still running, call wait on it to get the result. Then report what really happened, and correct anything you said earlier that turned out not to be true.";
const DENY_TIMEOUT_NOTE =
  "Murage: nobody answered this permission request in time. Skip this action and finish what you can without it.";

type StdioMcpServer = { command: string; args: string[]; env: Record<string, string> };

/** Settles one server→client ask. A question's `answer` carries the owner's
 * validated picks (0.1.52 ASK3); `deny` on a question is an explicit skip. */
type AskFinish = ((
  behavior: "allow" | "deny" | "answer",
  message?: string,
  source?: "user" | "timeout" | "system",
  answers?: QuestionAnswer[],
  /** Rule 72 / 73d: the verdict's narrowing denial (`source: "narrow"`) or its narrowed call (`updatedInput`). */
  extra?: { source?: unknown; updatedInput?: unknown },
  mode?: AskMode,
) => Promise<boolean>) & {
  /** A hook ask's identity for the one 3-strike counter of narrowing denials (server/narrow-denials.ts). */
  narrowKey?: { tool: string; text: string };
};

/** Per-process connection state shared by every turn that runs on one app-server. */
interface Conn {
  used: boolean;
  /** One JSON-RPC id sequence per connection, so a late reply to an earlier turn's request cannot be taken for a new turn's. */
  nextId: number;
  /** Descendants of the app-server once it is up (its MCP servers); undefined until taken. */
  baseline: Set<number> | null | undefined;
  /** Where the connection's stdout frames go now: the running turn, or the idle handler between turns. One splitter lives as long as the process, so a partial frame or a frame after completion is never lost to a switch. */
  onLine: (line: string) => void;
  /** 1.0.21 group B: where a FITTED frame (a line past the string limit, its long strings cut) goes now; unset: `onLine`. */
  onFit?: (line: string) => void;
  /** Bytes of a frame the splitter has begun but not finished. Non-zero means a frame started under one owner would finish under the next. */
  buffered: () => number;
  /** Plan usage (server/plan-usage.ts): takes this process's account frames before any handler or log sees them. */
  account: CodexAccountChannel;
  /** The process's stderr for its whole life, idle time included: what a crash card quotes. */
  stderr: EngineStderrCapture;
}

/** The credential file's path, bound into already-serialized `-c` values:
 * JSON string escaping is what TOML basic strings need, so a Windows path's
 * backslashes survive. */
export function bindCredentialPathInArgs(args: readonly string[], path: string): string[] {
  const escaped = JSON.stringify(path).slice(1, -1);
  return args.map((arg) => arg.replaceAll(CRED_FILE_PLACEHOLDER, escaped));
}

/** An app-server kept warm between turns on one chat thread. */
interface Retained {
  child: ReturnType<typeof spawnCli>;
  /** CXK: a process a fenced close could not confirm stopped; called once when a later retry or its own close confirms it gone. */
  onStopped?: () => void;
  warm: WarmKey;
  cred: TurnCredentialStore | null;
  conn: Conn;
  /** The conversation loaded in the app-server. */
  codexThreadId: string;
  /** The bot whose engine home this process runs on. */
  bot?: string | null;
  closing: boolean;
  /** Started on intent and not yet taken by a turn. */
  spare?: SpareHandle;
  idleTimer?: ReturnType<typeof setTimeout>;
  settleCheck?: Promise<void>;
  detachIdle: () => void;
  /** The Rule 68 socket of this process, live as long as the process is. */
  hookGate?: CodexHookGate;
  hookToken?: string;
  /** The Rule 74 map this process was handed, with the shell form its checks run. */
  handed?: HandedEnv;
  /** The SessionStart proof of this process (Rule 68c): carried to the next turn while valid under the same hook configuration;
   *  a Rule 67 incident voids it, and a void proof ends reuse. */
  proof?: HookProof;
}

/** mtime+size of Codex's own config: it is read once per process, so a change ends reuse. */
function codexSettingsRevision(env: Record<string, string | undefined>): string {
  try {
    // Codex's own file, a fixed name under its home (never a path a tool call named)
    const st = statSync([env.CODEX_HOME || [homedir(), ".codex"].join(sep), "config.toml"].join(sep));
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return "-";
  }
}

/** Codex's own settings can send its sign-in to another address. One that cannot be read may. */
function codexAddressMoved(env: Record<string, string | undefined>): boolean {
  try {
    return tomlTopLevelNames(readFileSync([env.CODEX_HOME || [homedir(), ".codex"].join(sep), "config.toml"].join(sep), "utf8")).some((name) => name === "openai_base_url" || name === "chatgpt_base_url");
  } catch (error) { return (error as NodeJS.ErrnoException).code !== "ENOENT"; }
}

/** How Codex turns are paid for. Off a home: the CLI's own ChatGPT login (childEnv drops OPENAI_API_KEY).
 * On a home the launcher reports the engine-wide C store's mode: an enrolled API key bills per use
 * ("metered", the contract's name for an API-key charge), "chatgpt" is a plan. Any other answer (no Codex in it, no mode, one this
 * version does not know) and a launcher that cannot answer leave the billing unsaid, and never fail the status check. */
export async function codexCloudBilling(launch?: CloudLauncherSpawn): Promise<"metered" | "subscription" | undefined> {
  if (process.env.MURAGE_CLOUD_ROLE !== "home") return "subscription";
  try {
    const mode = (await queryCloudBotState(undefined, launch)).engines.codex?.mode;
    return mode === "apikey" ? "metered" : mode === "chatgpt" ? "subscription" : undefined;
  } catch {
    return undefined;
  }
}

/** What a server request that arrives with no turn to ask is answered with. */
/** M12/M18: the process each attempt's turn is bound to (a later turn that adopts it rebinds). */
const boundOwners = new WeakMap<object, object>();
/** The one close of a driver-won refusal. The target's binding is tested FIRST (M18): a process that now belongs to another turn gets no
 * bytes (no cancel frame) and no close (M12). Otherwise the discharge and the close run together. */
export function closeBoundRefusal(R: Pick<FencedRefusal, "closer" | "close"> & FencedRefusalRecord, target: { readonly boundGeneration: unknown }, generation: unknown,
  cancel: (() => Promise<boolean>) | undefined, close: ConfirmedClose): Promise<unknown> {
  if (R.closer !== "driver") return Promise.resolve();
  // M12: rebound -> no bytes, no close; the record says why (G0's outcome). Compared with the closing attempt, not R.generation (M18).
  if (target.boundGeneration !== generation) { settleRecord(R, "in-process:target-rebound"); return Promise.resolve(); }
  return Promise.all([cancel?.(), R.close(close)]);
}
function idleRefusal(method: string): Record<string, unknown> {
  if (method === "execCommandApproval" || method === "applyPatchApproval") return { result: { decision: "denied" } };
  if (method.endsWith("/requestApproval")) return { result: { decision: "decline" } };
  if (method === "mcpServer/elicitation/request") return { result: { action: "cancel" } };
  if (method === "item/tool/requestUserInput") return { result: { answers: {} } };
  return { error: { code: -32601, message: "no turn is running" } };
}

const renamedMcpServers = new Set<string>();
/** Said once per name, because the rename is deliberate: the model will see
 * this server's tools under the new prefix, and someone reading the log needs
 * to know the server was moved aside rather than lost. Carries names only —
 * never the server's command, args or env. */
const refusedMcpServers = new Set<string>();
/** Said once per name: a custom server whose name (or Codex alias) holds `__`
 * is not mounted, because the engine joins server and tool with `__`. */
function noteRefusedMcpServer(name: string): void {
  if (refusedMcpServers.has(name)) return;
  refusedMcpServers.add(name);
  console.error(`codex: MCP server ${JSON.stringify(name)} not mounted: this name cannot be told apart from its tools`);
}

function noteRenamedMcpServer(name: string, mountName: string, why: string): void {
  // Keyed by the pair, not the name: if the same server later moves to a
  // different mount name, that is a different fact and worth a line.
  const said = JSON.stringify([name, mountName]);
  if (renamedMcpServers.has(said)) return;
  renamedMcpServers.add(said);
  console.error(`codex: MCP server ${JSON.stringify(name)} mounted as ${JSON.stringify(mountName)} so definitions do not merge — ${why}`);
}

/** Codex stops an MCP tool call after 60 seconds unless the server sets
 * `tool_timeout_sec`. Murage's own tools run longer than that (a computer
 * command, a picture, a card waiting on the owner), so every server Murage
 * mounts gets a limit past the longest silence setting (24 hours): a long
 * tool call ends when it answers, on the owner's Stop, or when the thread's
 * silence watch stops the turn, never on a clock. */
export const CODEX_MCP_TOOL_TIMEOUT_SEC = 7 * 24 * 60 * 60;

/** How long Codex waits for a custom stdio server to start (spec 3.6). */
export const CODEX_CUSTOM_MCP_STARTUP_TIMEOUT_SEC = 60;

/** How long Codex waits for a server Murage mounts itself to start and list its
 * tools (its default is 10 s). At least twice the connector bridge's absolute
 * list deadline (8 s), so the bridge's answer, the stand-in included, always
 * arrives before Codex drops the server from the turn. */
export const CODEX_MURAGE_MCP_STARTUP_TIMEOUT_SEC = 20;

const MCP_ENV_LAUNCHER_MARK = "murage-env-launch";
/** Runs as `node -e`: restores each aliased variable under the server's own name for the real command, then runs it. */
const MCP_ENV_LAUNCHER = [
  windowsHidePrelude,
  'const cp=require("node:child_process");const a=process.argv;const i=a.indexOf("murage-env-launch");',
  'const map=JSON.parse(a[i+1]);const cmd=a[i+2];const args=a.slice(i+3);const env={...process.env};delete env.ELECTRON_RUN_AS_NODE;',
  'for(const[k,v]of Object.entries(map)){env[k]=env[v];delete env[v];}',
  'const q=(x)=>\'"\'+String(x).replace(/"/g,\'\\\\"\')+\'"\';',
  'const run=(sh)=>{const c=sh?cp.spawn([cmd,...args].map(q).join(" "),withHideInherit({stdio:"inherit",env,shell:true})):cp.spawn(cmd,args,withHideInherit({stdio:"inherit",env}));',
  'c.on("error",(e)=>{if(!sh&&process.platform==="win32"&&e.code==="ENOENT")return run(true);console.error(e.message);process.exit(127);});',
  'c.on("exit",(code,sig)=>process.exit(code??(sig?1:0)));',
  'for(const s of["SIGTERM","SIGINT"])process.on(s,()=>c.kill(s));};run(false);',
].join("");

function mountMcpServer(
  appServerArgs: string[],
  env: Record<string, string | undefined>,
  name: string,
  server: StdioMcpServer,
  preApproved = true,
  // Rule 68 gated turns: the PreToolUse hook is the one ask for Murage's own mounts, so codex's own MCP
  // approval elicitation is turned off for them ("approve"); otherwise "auto" (codex 0.163 elicits anyway).
  hookGated = false,
): void {
  // The credential file's path and the server's name inside it are not
  // secrets and differ per server, so they ride the server's own `env` table
  // rather than the app-server's shared environment.
  const own = new Set([CRED_FILE_ENV, CRED_SERVER_ENV]);
  const wanted = Object.entries(server.env).filter(([key]) => !own.has(key));
  // One app-server process serves every mounted server, so a shared name holds one value. A name another server
  // (or the turn) already set to a DIFFERENT value rides this server's own `env` table instead, so no server's
  // child receives a value that belongs to a different server.
  const shared: Record<string, string> = {};
  const perServer: Record<string, string> = {};
  for (const [key, value] of wanted) {
    if (typeof env[key] === "string" && env[key] !== value) perServer[key] = value;
    else shared[key] = value;
  }
  Object.assign(env, shared);
  const prefix = `mcp_servers.${name}`;
  // 03-A1 / argv: a colliding value must not ride the argv (it would be readable for the life of the process). It goes into the
  // app-server's environment under a private alias name, forwarded by name like the shared ones, and a tiny launcher (run by this
  // program as node) puts it back under the server's own name for that one child before running the real command.
  const aliases: Record<string, string> = {};
  for (const [key, value] of Object.entries(perServer)) {
    const alias = `MURAGE_MCPV_${createHash("sha256").update(`${name}\0${key}`).digest("hex").slice(0, 16)}`;
    env[alias] = value;
    aliases[key] = alias;
  }
  const wrapped = Object.keys(aliases).length > 0;
  // Use the packaged GUI-subsystem executable in node mode on Windows; a
  // separate console node.exe would itself flash before the hidden child runs.
  appServerArgs.push(
    "-c", `${prefix}.command=${JSON.stringify(wrapped ? process.execPath : server.command)}`,
    "-c", `${prefix}.args=${JSON.stringify(wrapped ? ["-e", MCP_ENV_LAUNCHER, MCP_ENV_LAUNCHER_MARK, JSON.stringify(aliases), server.command, ...server.args] : server.args)}`,
    // Values stay in the child environment; argv contains names only so
    // credentials never appear in process listings or diagnostics.
    "-c", `${prefix}.env_vars=${JSON.stringify([...Object.keys(shared), ...Object.values(aliases)])}`,
    "-c", `${prefix}.tool_timeout_sec=${CODEX_MCP_TOOL_TIMEOUT_SEC}`,
  );
  if (wrapped) appServerArgs.push("-c", `${prefix}.env.ELECTRON_RUN_AS_NODE="1"`);
  for (const key of own) {
    if (typeof server.env[key] === "string") appServerArgs.push("-c", `${prefix}.env.${key}=${JSON.stringify(server.env[key])}`);
  }
  // Harness-owned servers are pre-quieted; a user-configured server keeps
  // codex's on-request policy so its tool calls become approval cards.
  if (preApproved) {
    appServerArgs.push("-c", `${prefix}.default_tools_approval_mode="${hookGated ? "approve" : "auto"}"`);
    appServerArgs.push("-c", `${prefix}.startup_timeout_sec=${CODEX_MURAGE_MCP_STARTUP_TIMEOUT_SEC}`);
  } else {
    // A user's server often downloads what it runs (npx, uvx, docker) on its
    // first turn. Codex gives a server 10 seconds to start unless told
    // otherwise, and drops it from the turn when that passes.
    appServerArgs.push("-c", `${prefix}.startup_timeout_sec=${CODEX_CUSTOM_MCP_STARTUP_TIMEOUT_SEC}`);
  }
}

/** An error line in Codex's own words, kept short. Masked before it is cut: half a secret no longer looks like one, so no later step would mask it. */
const safeProviderLine = (message: string): string => redactSecretsInText(message).slice(0, 400);
const CODEX_AUTH_ERROR = /(?:\b401\b|unauthorized|missing bearer|authentication required)/i;

// Murage owns browser and computer selection and mounts its own scoped MCP
// servers. Codex's bundled desktop browser/computer tools need the Codex
// desktop app's connection, which a CLI child never has, so leaving them on
// offers the model a route that cannot work. These overrides only reach this
// child process: the owner's Codex install and config are untouched, and
// native web search keeps its configured mode. Codex ignores feature keys it
// does not know (checked on codex-cli 0.156.1), so older CLIs still start.
// Upstream OpenMausBot #1722.
const CODEX_TOOL_SURFACE_ARGS: readonly string[] = [
  "-c", "features.browser_use=false",
  "-c", "features.browser_use_external=false",
  "-c", "features.computer_use=false",
  // A bot's connected apps are the ones mounted from Murage. On by default in Codex, `apps` adds a server of its own
  // (`codex_apps`). Checked on codex-cli 0.177.3: off removes that server only; every mount and built-in tool stays.
  "-c", "features.apps=false",
  // Disable the matching plugin instructions too. An inline table, because
  // some CLIs read quoted dotted keys literally.
  "-c", 'plugins={ "browser@openai-bundled" = { enabled = false }, "computer-use@openai-bundled" = { enabled = false }, "unified-computer-use@openai-bundled" = { enabled = false } }',
];

// The Chief's New project proposal turn (SendTurnInput.proposalOnly): no
// shell tool, no web search and no Murage server (ChatGPT apps are off on every turn, above); the Chief
// answers with the proposal block in its reply (project-new.ts). Checked on codex-cli
// 0.158.0: `codex -c features.shell_tool=false features list` reports
// shell_tool false, and `web_search` is a validated key (an unknown value
// fails the config load; "disabled" is one of disabled/cached/live).
const CODEX_PROPOSAL_ARGS: readonly string[] = [
  "-c", "features.shell_tool=false",
  "-c", 'web_search="disabled"',
];
/** What the owner reads when Codex does not answer one of Murage's
 * requests in time: plain words and a plain duration, never the app-server
 * method or a millisecond count. "timed out" stays in it for the Inbox's
 * grouping (server/inbox-rollup.ts). */
export function codexRpcTimeoutMessage(method: string, timeoutMs: number, engine = "Codex"): string {
  const step = method === "initialize" ? " while starting"
    : method.startsWith("thread/") ? " while opening the conversation"
    : method.startsWith("turn/") || method.startsWith("review/") ? " while starting the turn"
    : method === "hooks/list" ? " while getting its hooks ready"
    : "";
  return `${engine} timed out${step} (no answer for ${plainDuration(timeoutMs)}).`;
}

/** G03-2: an RPC Codex never answered. Unlike an error answer it says nothing about whether the engine took the request, so a
 *  turn/start that timed out is never sent again. */
export class CodexRpcTimeout extends Error {
  /** Read by the hooks/list handshake (codex-hook.ts trustHooks): no answer is not an answer, and never a version fact. */
  readonly noAnswer = true;
}
/** An error answer from the app-server, with its JSON-RPC code kept (-32601: the method does not exist on this build). */
export class CodexRpcErrorAnswer extends Error {
  readonly rpcCode: number | undefined;
  readonly data: unknown;
  constructor(error: { code?: unknown; message?: unknown; data?: unknown }) {
    super(typeof error.message === "string" ? error.message : JSON.stringify(error));
    this.data = error.data;
    this.rpcCode = typeof error.code === "number" ? error.code : undefined;
  }
}

/** The turn/start answer bound; tests shorten it (MURAGE_CODEX_RPC_TIMEOUT_MS). */
/** Codex item types that act on the machine or the world (a command, a file edit, an MCP tool, a web search). */
const CODEX_ACTING_ITEM_TYPES: ReadonlySet<unknown> = new Set(["commandExecution", "fileChange", "mcpToolCall", "webSearch"]);
export const CODEX_TOOL_MAY_HAVE_RUN = "A tool action may have run. Check its effects before trying again.";
const turnStartTimeoutMs = (): number => Number(process.env.MURAGE_CODEX_RPC_TIMEOUT_MS) > 0 ? Number(process.env.MURAGE_CODEX_RPC_TIMEOUT_MS) : 60_000;

/** Billing reported by the CLI, independent of whether its exit verified the login. */
export function readCodexLoginMode(text: string): "subscription" | "metered" | "unknown" | "signed-out" {
  if (/^not logged in\b/im.test(text)) return "signed-out";
  if (/^logged in using chatgpt/im.test(text)) return "subscription";
  if (/^(?:logged in using (?:an )?api[ -]?key|api key configured\b)/im.test(text)) return "metered";
  return "unknown";
}

/** What `codex login status` said. Signed out it prints "Not logged in" and exits 1 (measured, 0.151.0), so the words decide, not
 *  the exit. Undefined when it did not say: a timeout or a crash is not signed out, so a login that is already there cannot pass for a new one. */
export function readCodexLogin(failed: boolean, text: string): boolean | undefined {
  if (/^not logged in\b/im.test(text)) return false;
  return !failed && /^(?:logged in|api key configured)\b/im.test(text) ? true : undefined;
}

/** Only turn-bearing RPCs use the turn's input fence; native answers have their
 * own release authority. The RPC id, parameters and newline all count. */
export function serializeCodexInput(message: unknown, beforeWrite?: () => void): string {
  const method = (message as { method?: string }).method;
  return engineJsonLine(message, method === "turn/start" || method === "review/start" || method === "thread/compact/start" ? beforeWrite : undefined);
}

const CODEX_SIGN_IN = { message: "Sign in to Codex to continue.", setup: true, authRequired: true };
/** The sign-in card's words leave the status out; the event keeps it for the log (harness/bus.ts). */
const CODEX_401 = /\b401\b/;
const CODEX_MISSING_LOGIN = /\b(?:missing bearer(?: or basic)? authentication|authentication required|not logged in)\b/i;
/** The words on the sign-in card: a missing login reads as the sign-in itself, a 401 with another cause keeps its own. */
const codexSignInWords = (message: string) => CODEX_MISSING_LOGIN.test(message) ? CODEX_SIGN_IN.message : message;
function probeCodexLogin(cli: string, env: NodeJS.ProcessEnv) {
  return new Promise<{ authenticated: boolean | undefined; mode: ReturnType<typeof readCodexLoginMode> }>((resolve) => {
    execCli(cli, ["login", "status"], { timeout: 8000, env }, (err, stdout, stderr) => {
      const text = `${stdout}\n${stderr ?? ""}`;
      resolve({ authenticated: readCodexLogin(Boolean(err), text), mode: readCodexLoginMode(text) });
    });
  });
}

export const CodexDriver: ProviderDriver<CodexConfig> = {
  driverKind: DRIVER_KIND,
  metadata: { displayName: "Codex", supportsMultipleInstances: true },
  get install(): EngineInstall {
    const setup = { docsUrl: "https://github.com/openai/codex", signInCommand: "codex login --device-auth" };
    return process.platform === "win32" && process.arch === "arm64"
      ? { ...setup, needsNode: true, nodeMinimum: "16", command: { win32: "npm install -g @openai/codex" } }
      : { ...setup, native: true };
  },
  models: STATIC_CODEX_MODELS,
  decodeConfig,
  defaultConfig: () => decodeConfig({}),

  async create(input: DriverCreateInput<CodexConfig>): Promise<ProviderInstance> {
    // The engine as Settings names this instance, for every line the chat shows.
    const ENGINE = input.displayName?.trim() || "Codex";
    const { instanceId, config } = input;
    // The Codex version, for the scoped CODEX_HOME gate: probed once per CLI
    // file, a failing probe retried on a bounded backoff (isolation-cache.ts).
    let codexVersion = "";
    let codexVersionSig = "";
    // `force`: a bot turn's second look after an unknown answer, which does not wait for the backoff.
    const codexVersionForTurn = async (env: Record<string, string | undefined>, force = false): Promise<string | undefined> => {
      const sig = cliSig(config.cli, env);
      if (codexVersion && sig === codexVersionSig) return codexVersion;
      const known = knownCliVersion(`codex|${config.cli}`, sig);
      if (known) { codexVersion = known; codexVersionSig = sig; return known; }
      if (!force && !versionProbeAllowed(`codex|${config.cli}`, sig)) return undefined;
      const version = await new Promise<string | null>((resolve) => {
        execCli(config.cli, ["--version"], { timeout: 8000, env }, (err, stdout) => resolve(err ? null : stdout.trim() || null));
      });
      noteVersionProbe(`codex|${config.cli}`, sig, Boolean(version));
      if (!version) return undefined;
      codexVersion = version;
      codexVersionSig = sig;
      rememberCliVersion(`codex|${config.cli}`, sig, version);
      return version;
    };
    const childEnv = (): Record<string, string | undefined> => {
      const env: Record<string, string | undefined> = {
        ...cloudTurnEnvironment("codex", { ...process.env, ...input.environment }),
        PATH: augmentedPath(),
        NPM_CONFIG_LOGLEVEL: "error",
      };
      // The CLI owns its own ChatGPT login; a leaked API key silently flips
      // billing to pay-as-you-go (agentcal).
      delete env.OPENAI_API_KEY;
      // The harness process may hold workspace credentials (xai/box/voice
      // keys, env-injected at boot); none of them are this CLI's to see.
      stripWorkspaceCredentialEnv(env);
      // An ambient OPENAI_BASE_URL/OPENAI_MODEL from a provider switcher in
      // the user's shell would point the CLI's own ChatGPT login at a third
      // party. Runs before codexLocalProviderArgs, which re-sets its own.
      stripRoutingEnv(env);
      pinEngineAccount(env);
      return env;
    };
    /** The login shell's map without what Codex never gets, and what this driver decided against this process. */
    const stripShell = (map: Record<string, string>, env: Record<string, string | undefined>) => {
      for (const name of Object.keys(process.env)) if (!(name in env)) delete map[name];
      stripCapturedProviderEnv(map);
      for (const name of Object.keys(map)) if (/KEY|SECRET|TOKEN/i.test(name)) delete map[name];
      return map;
    };
    const driverNamesOf = (env: Record<string, string | undefined>) => {
      const names: Record<string, string> = {};
      for (const [name, value] of Object.entries(env)) if (typeof value === "string" && name !== "PATH" && process.env[name] !== value) names[name] = value;
      for (const [name, value] of Object.entries(input.environment ?? {})) if (typeof value === "string" && env[name] === value && name !== "PATH") names[name] = value;
      return names;
    };
    /** A turn's scoped home is built from the folder known before the login shell is merged in. */
    const accountOf = () => {
      const env = childEnv();
      return chatAccountEnv(env, { strip: map => stripShell(map, env), extra: driverNamesOf(env) }, { name: "CODEX_HOME", of: codexHome });
    };
    let models = STATIC_CODEX_MODELS;
    let catalogQualified: string | undefined;
    let catalogError: CodexCatalogUnavailable | undefined;
    let failedCatalogIdentity: string | undefined;
    const refreshModels = async (onlyIfChanged = false) => {
      const catalogEnv = childEnv();
      const identity = cliSig(config.cli, catalogEnv);
      if (onlyIfChanged && catalogQualified === identity) return;
      try {
        const officialOptions = models.options.filter(option => !option.custom && !option.id.includes("::"));
        const officialFallback = officialOptions.length ? {
          default: officialOptions.some(option => option.id === models.default) ? models.default : officialOptions[0].id,
          options: officialOptions,
        } : STATIC_CODEX_MODELS;
        const resolved = await readCodexModelCatalog(catalogEnv, fetch, config.cli, catalogQualified === identity ? officialFallback : undefined);
        if (resolved.options.length) models = catalogQualified === identity ? mergeModelCatalog(models, resolved) : resolved;
        catalogQualified = identity;
        catalogError = undefined;
      } catch (error) {
        if (error instanceof CodexCatalogUnavailable) {
          failedCatalogIdentity = identity;
          catalogQualified = undefined;
          catalogError = error;
          models = { default: "", options: [] };
        }
        // Keep the last usable catalog when a local provider is down.
      }
    };
    await refreshModels();
    const answerTransport = new RequestTransport();
    const listeners = new Set<RuntimeEventListener>();
    interface Turn {
      /** "asked": interruptTurn, stopAll, a takeover: the turn ends as Stop. "closing": dispose (quit, restart, reload): the
       * turn ends as the engine closing, never as the owner's Stop (ACP's rule, CLOSE-STOP-1014). */
      stop: (why: "asked" | "closing") => Promise<boolean>;
      turnId: string;
      asks: Map<string, AskFinish>;
      onPostureChange?: () => Promise<void>;
    }
    const active = new Map<string, Turn>();
    // Rule 72: the one counter of narrowing denials; Rule 67: the incident line the bot's next Codex turn carries.
    const narrowDenials = new NarrowDenials();
    const incidentNotes = new Map<string, string>();
    // q1024-memtruth row 4: threads whose engine compacted its context are marked on disk (compaction-marks.ts); the next turn is told to
    // recover details through lookup, and the mark goes only when the turn that carried it ends ok with no newer compaction
    // D20: each Codex conversation's rollout file, as thread/start or thread/resume named it (a retained process skips both),
    // with the Codex homes that app-server ran with: only a file inside one is ever read.
    const rolloutPaths = new Map<string, { path: string; roots: (string | undefined)[] }>();
    const rolloutRoots = (env: Record<string, string | undefined>) =>
      [env.CODEX_HOME, input.environment?.CODEX_HOME ?? process.env.CODEX_HOME, `${homedir()}${sep}.codex`];
    const settledTotals = new Map<string, { input: number; output: number; cachedInput: number }>();

    // One warm app-server per chat thread, kept between turns while every
    // spawn input is unchanged and recycled otherwise.
    const retained = new Map<string, Retained>();
    // 03-1: each scope's leftover hook env files are swept once per driver start, at its first gated launch (sweepHookEnv keeps every
    // file a live owner holds: another instance's, or another live Murage's).
    const sweptScopes = new Set<string>();
    const closingProcs = new Set<Promise<boolean>>();
    const stuck = new Map<Retained, string>();
    const configuredIdleMinimum = Number(process.env.MURAGE_CODEX_SESSION_IDLE_MIN_MS);
    const idleMinimum = Number.isFinite(configuredIdleMinimum) && configuredIdleMinimum > 0 ? configuredIdleMinimum : 10_000;
    const SESSION_IDLE_MS = Math.max(idleMinimum, Number(process.env.MURAGE_CODEX_SESSION_IDLE_MS) || 15 * 60_000);
    const closeProcess = (r: Retained, threadId: string, why: string): Promise<boolean> => {
      if (r.closing) return Promise.resolve(true);
      r.closing = true;
      reuseStats.closed(why);
      r.spare?.lost(why === "idle" || why === "activity window" || why === "prewarm unused" ? "no-send" : why);
      if (r.idleTimer) clearTimeout(r.idleTimer);
      r.detachIdle();
      warmPool.release(r);
      // a process we are killing may still emit; nothing is listening
      r.child.on("error", () => {});
      r.cred?.dispose();
      // The reason a warm process was not kept, where diagnostics can see it.
      console.info(`codex close thread=${threadId} reason=${why}`);
      killCliTree(r.child);
      const done = awaitCliTreeStopped(r.child);
      closingProcs.add(done);
      // A process that did not stop stays owned until it does.
      void done.then((stopped) => {
        closingProcs.delete(done);
        // 03-1: the env file goes only with a process confirmed gone; one that would not stop keeps it (its hooks still run)
        if (!stopped) stuck.set(r, threadId); else r.hookGate?.release();
      }, () => { closingProcs.delete(done); stuck.set(r, threadId); });
      return done;
    };
    /** Waits for closes in flight and retries every process that would not stop. False if any survives. */
    const retryStuck = async (only?: string): Promise<boolean> => {
      const results = await Promise.all([...stuck].filter(([, owner]) => only === undefined || owner === only).map(async ([r]) => {
        killCliTree(r.child);
        const stopped = await awaitCliTreeStopped(r.child).catch(() => false);
        if (stopped) { stuck.delete(r); r.hookGate?.release(); r.onStopped?.(); }
        return stopped;
      }));
      return !results.includes(false);
    };
    const drainClosing = async (): Promise<boolean> => {
      await Promise.all([...closingProcs].map((p) => p.catch(() => false)));
      return retryStuck();
    };
    const closeRetained = (threadId: string, why: string, only?: Retained): Promise<boolean> => {
      const r = retained.get(threadId);
      if (!r || (only && r !== only)) return Promise.resolve(true);
      retained.delete(threadId);
      return closeProcess(r, threadId, why);
    };
    /** > 0 while Murage removes a deleted conversation from the engine's files (holdIdle): nothing is kept idle or warmed. */
    let idleHeld = 0;
    const armIdle = (threadId: string, r: Retained, hold = false) => {
      if (idleHeld > 0) { void closeRetained(threadId, "deletion-hold", r); return; }
      if (r.idleTimer) clearTimeout(r.idleTimer);
      r.idleTimer = setTimeout(() => void closeRetained(threadId, "idle", r), SESSION_IDLE_MS);
      r.idleTimer.unref?.();
      void warmPool.markIdle(r, {
        engine: "codex",
        threadId,
        pid: () => r.child.pid,
        spawnedAt: spawnedAtOf(r.child),
        scope: { kind: "codex", bot: r.bot ?? null },
        background: !hold && backgroundThreads.has(threadId),
        hold,
        close: (reason) => void closeRetained(threadId, reason, r),
      });
    };
    /** Between turns nobody reads the app-server's lines: refuse anything
     * that asks for a decision, and drop the process if it dies or errs. */
    const attachIdle = (threadId: string, r: Retained) => {
      // The connection's one splitter now feeds this handler.
      r.conn.onFit = undefined;
      r.conn.onLine = (line) => {
        let msg: any;
        try { msg = registerBusyloopPayloadSite("read", JSON.parse(line)); } catch { return; }
        if (msg?.id === undefined || typeof msg.method !== "string") return;
        // No admitted consuming lease exists while idle. Closing is control;
        // an automatic error answer could resume a retired context.
        void closeRetained(threadId, "permission ask while idle", r);
      };
      const onError = () => void closeRetained(threadId, "process error", r);
      const onClose = () => void closeRetained(threadId, "process exited", r);
      r.child.on("error", onError);
      r.child.on("close", onClose);
      r.detachIdle = () => {
        r.child.off("error", onError);
        r.child.off("close", onClose);
        r.detachIdle = () => {};
      };
    };

    /** Turn ids of intent warms: the engine starts but no turn exists, so nothing carrying one reaches a listener. */
    const prewarmTurnIds = new Set<string>();
    const startingSpares = new Map<string, SpareHandle>();
    const emissionSource = new AsyncLocalStorage<SendTurnInput["sourceContext"]>();
    const emit = (event: RuntimeEvent, source = emissionSource.getStore()) => {
      if (deliverWipeGuardTerminal(event, terminal => emit(terminal, source))) return;
      if (prewarmTurnIds.has((event as { turnId?: string }).turnId ?? "")) return;
      for (const l of [...listeners]) l(event, source);
    };
    const base = (threadId: string, turnId: string) => ({
      eventId: newEventId(),
      provider: DRIVER_KIND,
      threadId,
      turnId,
      createdAt: new Date().toISOString(),
    });
    /** STOP-NONACP-DISPOSE: the one stop gate. Every turn ends only through `entry.finish` and starts only through `entry.markStarted`. */
    const gate = createStopGate({ engineName: ENGINE, emit: (event, source) => emit(event as unknown as RuntimeEvent, source as SendTurnInput["sourceContext"]), base });
    /** sendTurn has no verdict-catch of its own: a launch error with no mark stays an error, except Cloud's final-boundary Flux refusal,
     *  which is customer copy and ends the turn as itself (the gate still lets an asked Stop or a dispose win). */
    const classifyTurn: Classify = (error) =>
      error instanceof Error && error.message === cloudHomeCopy.signInEnginesNoFlux ? { ok: false, stopReason: "rpc_error", error: error.message } : null;

    const backgroundThreads = new Set<string>();
    /** The spawn inputs of each thread's last user turn, memory only (never written to
     * disk): what an intent warm starts the next engine from. */
    const lastTurns = createTurnMemory<SendTurnInput>();
    const prewarming = createPrewarmGate();
    let driverClosing = false;
    /** STOP-NONACP: sends that have not taken their dispatch slot yet (model refresh, prewarm takeover, stuck-process retry). A Stop,
     * Stop All or reset in that window finds no slot, so it marks these; the send reads its mark as it takes the slot. */
    const preSlotStops = new Set<{ threadId: string; hit: boolean; closing?: boolean }>();
    /** The process each in-flight prewarm owns right now (read live, so a relaunch is
     * followed), for a takeover to end through its owned process tree. */
    const prewarmChildren = new Map<string, () => ReturnType<typeof spawnCli> | undefined>();
    const emitCapturedSource = emit;
    /** P-FENCE 2 (presence): the send found this thread's prewarm still starting past its bound, counted from the prewarm's own
     * start: it is hung. Detach it NOW: its slot leaves `active`, its gate entry ends (abandoned, so its late spawn, park or end
     * writes nothing back) and its process tree is killed at once. The send then dispatches cold
     * on a fresh process; it never waits on, takes over or fails because of the prewarm. */
    const detachPrewarm = (threadId: string, reason: "hung" | "away" = "hung") => {
      const slot = active.get(threadId);
      if (slot && prewarmTurnIds.has(slot.turnId)) active.delete(threadId);
      const child = prewarmChildren.get(threadId)?.();
      prewarmChildren.delete(threadId);
      prewarming.abandon(threadId);
      console.info(`codex prewarm detach thread=${threadId} reason=${reason}`);
      // its tree is signalled now; the prewarm's own unwind (its start fails when the process goes) confirms the stop as any failed launch does
      if (child && child.exitCode === null && child.signalCode === null) killCliTree(child);
    };
    // P-FENCE 2 (W-PR6 a): the owner went away (lock, sleep, idle): every prewarm of this instance still starting is detached the
    // same way, so none parks or keeps a process after the away edge
    const offOwnerAway = warmPool.onOwnerAway(() => {
      const threads = prewarming.threads();
      for (const threadId of threads) detachPrewarm(threadId, "away");
      return threads.length;
    });
    const sendTurnBody = async (turn: SendTurnInput, entry: GateEntry, turnId: string) => {
      // the gate token of this prewarm, read before the first await: an abandoned one (P-FENCE 2) writes nothing back
      const prewarmToken = turn.prewarm ? prewarming.token(turn.threadId) : undefined;
      const commandCursor = turn.engineCommand && !turn.sessionReset && typeof turn.resumeCursor === "string" ? turn.resumeCursor : null;
      const mounted = mountedTurn(turn);
      if (turn.prewarm && mounted) throw new Error("MOUNTED_PREWARM_REFUSED");
      assertConsumingMountAdmission(turn, "server");
      const nativeBinding = turn.releaseBinding ?? null;
      const source = turn.prewarm ? undefined : turn.sourceContext;
      const emit = (event: RuntimeEvent) => emitCapturedSource(event, source);
      const pre: { threadId: string; hit: boolean; closing?: boolean } = { threadId: turn.threadId, hit: false };
      if (!turn.prewarm) preSlotStops.add(pre);
      /** A Stop that landed before the slot existed, and the wait it landed in then failed: the unsent turn still ends as the stopped pair
       * (the gate decides the pair at emission). */
      const cancelledBeforeSlot = () => {
        entry.finish({ ok: true, stopReason: "cancelled" });
        return { turnId };
      };
      try {
      // Reuse catalog qualification before resolving the default or dispatching a replaced executable.
      await gate.step(entry, refreshModels(true));
      turn = { ...turn, cwd: programFolderOrThrow(turn) };
      if (!turn.prewarm) {
        if (turn.background) backgroundThreads.add(turn.threadId); else backgroundThreads.delete(turn.threadId);
        if (!turn.background) { warmPool.noteTurn(turn.warmIdentity, turn.threadId); warmPool.sent(turn.threadId); lastTurns.remember(turn.threadId, spawnInputsOf(turn)); }
        // An intent warm is still starting this thread's engine: claim it when it is ready (P-FENCE 3: the wait is bounded only
        // against a hang, counted from the prewarm's own start). Past that it is hung: detach it and run cold now (P-FENCE 2).
        if (prewarming.has(turn.threadId) && !(await gate.step(entry, prewarming.claim(turn.threadId)))) detachPrewarm(turn.threadId);
      }
      // A process of this thread that would not stop is still owned: nothing new may start
      // beside it until it is confirmed gone.
      if ([...stuck.values()].includes(turn.threadId) && !(await gate.step(entry, retryStuck(turn.threadId)))) {
        if (pre.hit) return cancelledBeforeSlot();
        console.warn(`codex dispatch thread=${turn.threadId} refused=true reason=previous process still stopping`);
        throw new Error(sendRefusedNotClosedSentence(ENGINE));
      }
      } catch (error) {
        // an intent warm has no turn to end: a mark during its model refresh just ends the warm, silently (its events are never heard)
        if (turn.prewarm && error instanceof GateStopped) { prewarming.end(turn.threadId, prewarmToken); gate.leave(entry); return { turnId }; }
        if (error instanceof GateStopped) { entry.finish({ ok: false, stopReason: "refused" }); return { turnId, unsent: true as const }; }
        throw error;
      } finally { preSlotStops.delete(pre); }
      // One driver instance serves many threads. Interrupt state belongs to
      // this turn so activity elsewhere cannot cancel or revive its retry.
      let stopRequested = false;
      // Set by every stop someone asked for (interruptTurn, stopAll, a takeover), never by dispose, never cleared. A stop-caused
      // end is the owner's Stop ("cancelled") only with it; without it the engine closed (CLOSE-STOP-1014).
      let stopAsked = false;
      // Wakes a retry backoff the moment Stop arrives, so the logical turn
      // settles now rather than after the full wait (U06).
      const stopSignal = new AbortController();
      const { threadId } = turn;
      // a prewarm detached during its model refresh (P-FENCE 2) never takes the slot back from the send
      if (turn.prewarm && prewarming.abandoned(prewarmToken)) { gate.leave(entry); return { turnId }; }
      if (active.has(threadId)) throw new Error("a turn is already running on this thread");
      if (turn.sessionReset || typeof turn.resumeCursor !== "string") settledTotals.delete(threadId);
      let baseline = settledTotals.get(threadId);
      if (turn.prewarm) prewarmTurnIds.add(turnId);
      /** The warm is over: waiting sends may go. The turn id stays silenced until the final
       * event of the warm has been dropped (`forgetPrewarm`). */
      const endPrewarm = () => { if (turn.prewarm) { if (!prewarming.abandoned(prewarmToken)) prewarmChildren.delete(threadId); prewarming.end(threadId, prewarmToken); gate.leave(entry); } };
      const forgetPrewarm = () => { if (turn.prewarm) prewarmTurnIds.delete(turnId); };
      // The dispatch slot is held from here until the turn settles, so nothing
      // that waits before the launch (a settle probe) leaves the thread looking
      // idle. Stop joins the captured startup and its cleanup before confirming.
      let finishStartup!: () => void;
      const startupEnded = new Promise<void>(resolve => { finishStartup = resolve; });
      let stoppedRetained: Promise<boolean> | undefined;
      let startupCleanup = true;
      const slot: Turn = {
        stop: async (why) => {
          stopAsked ||= why === "asked"; stopRequested = true; stopSignal.abort();
          const deadline = interruptibleDelay(providerCloseDeadlineMs());
          try {
            return await Promise.race([
              startupEnded.then(async () => active.get(threadId) !== slot && startupCleanup && (await stoppedRetained ?? true)),
              // a close (dispose) that reaches a startup still held before any spawn and before its mount relay: the closed gate refuses
              // every later engine launch (MCP mount children start only after the relay exists), so nothing of this turn can come alive; dispose's own reap closes the thread's retained engine
              deadline.promise.then(() => why === "closing" && !entry.live && unownedRelay === undefined),
            ]);
          } finally { deadline.cancel(); }
        },
        turnId,
        asks: new Map(),
      };
      active.set(threadId, slot);
      // the Stop that landed before this slot existed: recorded exactly as the slot's own stop records it
      if (pre.hit) { stopAsked = true; stopRequested = true; stopSignal.abort(); }
      // a dispose that landed before the slot: the launch ends as the engine closing (CLOSE-STOP-1014), never as the owner's Stop
      else if (pre.closing) { stopRequested = true; stopSignal.abort(); }
      // a retry relaunches the whole app-server; the backoff is scaled down in
      // tests so a fake's transient failures don't stall real seconds
      const retryScale = Number(process.env.FAKE_CODEX_RETRY_SCALE ?? "1");
      /** sendTurn has handed the turn id back: a refused submission from here
       * on settles the turn itself (no caller is left to stop it by id). */
      let handedBack = false;

      // Murage's Full access still stops before deleting outside its folder, paying and messaging someone
      // new (see the approval notes below): under it a fullAuto instance asks (`untrusted`). So does a project turn at "Ask before every
      // change" (design r4 5.4). Legacy turns also need native approvals when the project grant decides for their working folder.
      const approvalNow = () => {
        const level = turn.permissionNow?.() ?? turn;
        return level.stopLine === true || turn.projectFolderGrant === true || (config.fullAuto && (level.routeAsks === true || turn.askEveryChange === true));
      };
      // Local start/resume share the current policy; Cloud retains the RC policy below No limits.
      const policy = () => codexTurnPolicy(codexVersion || undefined, { proposalOnly: turn.proposalOnly === true, fullAuto: config.fullAuto, noLimits: (turn.permissionNow?.() ?? turn).noLimits === true, enforceApproval: approvalNow() });
      const codexPolicy: CloudCodexPolicy = {
        get approval() {
          if((turn.permissionNow?.()??turn).noLimits!==true)return approvalNow()?"untrusted":config.fullAuto?"never":"on-request";
          const value = policy().approvalPolicy;
          if (value === "onRequest") return "on-request";
          if (value === "untrusted" || value === "on-request" || value === "never") return value;
          throw new Error(`Unsupported Codex approval policy: ${value}`);
        },
        get sandbox() {
          const value = policy().sandbox.replace(/[A-Z]/g, char => `-${char.toLowerCase()}`);
          if (value === "read-only" || value === "workspace-write" || value === "danger-full-access") return value;
          throw new Error(`Unsupported Codex sandbox policy: ${value}`);
        },
      };
      // B13: a slow hook handshake gets ONE relaunch of the app-server; a second slow one ends the turn with a clear line, so the
      // whole wait stays near 2 minutes (two 60 s handshake deadlines and one backoff), never three.
      let slowHandshakeRelaunched = false;
      // ...and the whole startup of the turn (every initialize and handshake, across the relaunch) ends by two handshake deadlines
      // after the first launch: no further relaunch once a slow handshake has used its one and this has passed.
      let startupCapAt = 0;
      // What the reuse gauge needs of this logical turn, across its attempts.
      let dispatchAt = Date.now();
      let readyMs = 0;
      let turnProcess: ReuseProcess = "spawned";
      let dispatchSpawnReason: string | null = null;
      let adoptedSpare: SpareHandle | undefined;
      let accepted = false;
      let firstTokenSeen = false;
      const reuseTurn = () => ({ engine: DRIVER_KIND, threadId, turnId, background: turn.background === true, sealed: turn.sealed === true });
      const noteAccepted = () => {
        accepted = true;
        reuseStats.submitted({ ...reuseTurn(), process: turnProcess, spawnReason: dispatchSpawnReason });
        if (turn.background) adoptedSpare?.lost("background turn"); else adoptedSpare?.served();
      };
      /** The first assistant text of a real turn. No content, only how long it took. */
      const noteFirstToken = () => {
        if (firstTokenSeen || turn.prewarm || turn.engineCommand) return;
        firstTokenSeen = true;
        const firstTokenMs = Date.now() - dispatchAt;
        console.info(`codex first-token thread=${threadId} process=${turnProcess} sealed=${turn.sealed === true} dispatchMs=${readyMs} gateMs=${readyMs} firstTokenMs=${firstTokenMs}`);
        if (!turn.background) reuseStats.firstToken(turnProcess, firstTokenMs);
      };
      /** STOP-NONACP: a Stop that landed before any engine process or write ends the turn here, as the stopped pair (a dispose-only
       * stop as the engine closing, CLOSE-STOP-1014); the gate decides which at emission. Used at the top of every launch (relaunches
       * included), before the scope and catalog error branches, and before the spawn. */
      const endStoppedLaunch = () => {
        // a detached prewarm (P-FENCE 2) owns no retained engine: the thread's engine now belongs to the send that detached it
        if (!(turn.prewarm && prewarming.abandoned(prewarmToken))) stoppedRetained = closeRetained(threadId, "stop");
        // by turn id, not by slot: after a retry the entry is a later attempt's handle of this same logical turn
        if (active.get(threadId)?.turnId === turnId) active.delete(threadId);
        entry.finish({ ok: stopAsked, stopReason: stopAsked ? "cancelled" : "exit_before_result" });
        endPrewarm(); forgetPrewarm();
      };
      /** The detached startup of the turn (run by `gate.handoff`; the entry stays in the gate until the turn's single terminal). */
      let unownedRelay: CliMountRelay | undefined;
      let unownedRelayChild: ReturnType<typeof spawnCli> | undefined;
      const launchAttempt = async (attempt: number): Promise<void> => {
        try {
          await launchBody(attempt);
        } catch (error) {
          if (unownedRelay) {
            unownedRelay.seal(); startupCleanup = await unownedRelay.finish(unownedRelayChild);
            unownedRelay = undefined; unownedRelayChild = undefined;
          }
          // a mark (or an ending dispose already delivered) reached an await before any process existed: nothing was spawned
          if (error instanceof GateStopped) { endStoppedLaunch(); return; }
          if (error instanceof PrewarmRefused) {
            if (active.get(threadId)?.turnId === turnId) active.delete(threadId);
            entry.finish({ ok: true, stopReason: "cancelled" });
            endPrewarm(); forgetPrewarm();
            return;
          }
          if (active.get(threadId)?.turnId === turnId) active.delete(threadId);
          endPrewarm(); forgetPrewarm();
          throw error;
        }
      };
      const launchBody = async (attempt: number): Promise<void> => {
        if (attempt === 0 || !startupCapAt) { const b = hooksListBounds(); startupCapAt = Date.now() + 2 * (b.first + b.retry); }
        if (stopRequested) { endStoppedLaunch(); return; }
        const env = childEnv();
        // The app-server is the codex whose `--version` this env probed (codexVersionForTurn) and whose catalog the picker shows,
        // resolved here, before env becomes the handed map: the owner's captured shell PATH can find another codex first (1.0.3
        // gate: an older Homebrew 0.144.4 ahead of 0.163.0), which ChatGPT refuses the current models to and which the version
        // gates never checked. Windows already resolves on Murage's own PATH (env-path.ts whichWin); a Cloud home runs the
        // image's codex by name.
        // engineLaunchFile: none found is ENOENT at the spawn, never the shell PATH's codex.
        const launchPath = { PATH: env.PATH };
        // The launcher scopes this turn's state (conversation files, the bot's own sign-in) by bot.
        cloudTurnBot(env, turn.warmIdentity?.botId);
        // Flux Router's Responses surface. This slot is the only correct one:
        // childEnv() has just deleted FLUX_API_KEY (WORKSPACE_CREDENTIAL_ENV,
        // config.ts:549) and the ambient routing vars, so the key has to be
        // re-read from config/process.env by fluxKey() and re-injected under a
        // harness-owned name AFTER the strip — and the provider table only ever
        // exists as argv, which must be complete before spawnCli below.
        //
        // Gated on the codex-qualified id shape (`flux::flux-auto`). A bare
        // `flux-auto` decodes to OFFICIAL_CODEX_PROVIDER (codex-catalog.ts:57)
        // and is refused at spawn (index.ts:2508); it must not half-apply a
        // provider table here that thread/start would never select.
        const launchModel = nativeTurnModel({ driverKind: DRIVER_KIND, models }, turn.model);
        const provider = decodeCodexSelection(launchModel).modelProvider;
        const official = !turn.providerRoute && provider === OFFICIAL_CODEX_PROVIDER;
        const ownLogin = process.env.MURAGE_CLOUD_ROLE !== "home" && official;
        const loginRefused = (message: unknown) => ownLogin && !turn.prewarm && typeof message === "string" && !isProxyAuthChallenge(message) && (/^(?:unexpected status )?401 unauthorized\b/i.test(message) || CODEX_MISSING_LOGIN.test(message));
        const flux = !turn.providerRoute && fluxIdIsRoutable(launchModel, DRIVER_KIND)
          ? applyFluxSurface(DRIVER_KIND, env, launchModel, fluxKey())
          : null;
        // Flux Memory: the table this thread starts under. The headers live in
        // three provider tables declared once in argv (flux-routing.ts), so the
        // shared app-server is never recycled for an audience change; the warm
        // key below carries the choice so a change still re-evaluates the thread.
        const requestUrl = turn.providerRoute?.baseUrl ?? (flux?.applied ? FLUX_RESPONSES_BASE : env.OPENAI_BASE_URL);
        const budgetRoute = fluxRouteFor(requestUrl).routed ? { key: turn.providerRoute?.apiKey ?? env[FLUX_CODEX_ENV_KEY] ?? "", baseUrl: requestUrl! } : null;
        const providerLine = (message: string) => {
          if (!official && !budgetRoute && !isProxyAuthChallenge(message) && CODEX_AUTH_ERROR.test(message)) {
            if (turn.providerRoute) return `Your ${turn.providerRoute.preset} key was refused`;
            if (provider && /^[a-z][a-z0-9_-]{0,79}$/i.test(provider)) return safeProviderLine(codexProviderKeyLine(env, provider));
          }
          return safeProviderLine(message);
        };
        const context = fluxMemoryContextForTurn(turn);
        const fluxMemory = fluxMemoryDecision(engineUsageTagsAllowed() ? context : { ...context, page: undefined });
        const fluxProvider = codexFluxProviderFor(fluxMemory);
        const providerBinding = turn.providerRoute ? applyProviderRoute(DRIVER_KIND, env, turn.providerRoute) : null;
        // Usage tags (flux-usage-tags.ts): the argv tables are shared by every thread of this app-server, so the tags ride the
        // `config` of thread/start and thread/resume, which codex applies to that one thread (probed on codex-cli 0.163.0: a
        // thread started with the override sent its headers; the next thread, started without it, sent the table's alone).
        // The override replaces the table's http_headers, so it repeats the table's memory headers. A Cloud home renders its
        // tables through the launcher, which accepts only the memory headers (engineUsageTagsAllowed).
        const usageTags = engineUsageTagsAllowed() ? fluxUsageHeaders(fluxUsageForTurn(turn)) : {};
        // A Flux connection (a named provider route) carries the headers on its own table.
        // Cloud home: the launcher renders every provider table into config.toml from a typed
        // route and refuses `-c model_providers.*` (CLOUD-ENGINES-DESIGN.md 4.1). A home has no
        // local model servers of its own; a Flux model rides the route's key variable, and the
        // memory headers ride the route too (rendered as the table's http_headers).
        const cloudHome = process.env.MURAGE_CLOUD_ROLE === "home";
        if (providerBinding?.modelProvider && turn.providerRoute?.preset === "flux") {
          if (cloudHome) {
            const rendered = cloudTurnRenderContents(env).route;
            if (rendered) cloudTurnRender(env, "route", { ...rendered, headers: fluxMemory.headers });
          } else providerBinding.args.push(...codexHttpHeaderArgs(providerBinding.modelProvider, fluxMemory.headers));
          logFluxMemoryHeaders(DRIVER_KIND, fluxMemory);
        }
        if (cloudHome && flux?.applied) {
          const key = env[FLUX_CODEX_ENV_KEY];
          delete env[FLUX_CODEX_ENV_KEY];
          env.MURAGE_PROVIDER_API_KEY = key;
          // The decided table (flux, flux-off or flux-noinject) is the one thread/start selects.
          cloudTurnRender(env, "route", { provider: fluxProvider, baseUrl: FLUX_RESPONSES_BASE, model: flux.model ?? "", apiKey: key ?? "", label: "Flux Router", headers: FLUX_CODEX_TABLE_HEADERS[fluxProvider] });
        }
        const appServerArgs = [
          "app-server",
          ...(providerBinding || cloudHome ? [] : await gate.step(entry, codexLocalProviderArgs(env, launchModel))),
          ...(cloudHome ? [] : flux?.args ?? []),
          ...(providerBinding?.args ?? []),
          // Codex has no metadata for a `flux-*` id and falls back to a
          // 258400-token window (probed: `modelContextWindow` in
          // thread/tokenUsage/updated). Flux advertises the real window only
          // in the `x-flux-model-window` response header, which the CLI never
          // sees, and it varied 129024 <-> 1000000 between calls on the same
          // alias (flux-router-spec.md 6.6). Over-estimating is the one-way
          // failure: codex would compact too late and the turn dies on an
          // upstream context-length error mid-thread. So assume the observed
          // floor, exactly as the spec says to. Only set for a Flux turn.
          ...(flux?.applied ? ["-c", `model_context_window=${FLUX_CONTEXT_FLOOR}`] : []),
          ...CODEX_TOOL_SURFACE_ARGS,
          // the unelevated Windows sandbox: no setup helper, no UAC wait (codex-isolation.ts CODEX_WINDOWS_SANDBOX_ARGS)
          ...(cloudHome ? [] : CODEX_WINDOWS_SANDBOX_ARGS),
          // Codex exposes search and page-open as one native tool. With the
          // Murage mount, use web_search for snippets and web_read for pages.
          ...(turn.integrations?.agents ? ["-c", 'web_search="disabled"'] : []),
          // Codex's own memories (distilled from past sessions into ~/.codex/memories) cross bots and
          // people; what a bot remembers is Murage's to fence.
          "-c", "features.memories=false",
          ...(turn.proposalOnly ? CODEX_PROPOSAL_ARGS : []),
        ];
        // Cloud home: Codex runs only on the ChatGPT sign-in. No Flux key or address in its env or config args.
        scrubFluxFromSignInEnv(DRIVER_KIND, env);
        assertNoFluxInSignInArgs(DRIVER_KIND, appServerArgs);
        // Servers are collected first: per-turn secrets leave their env for the
        // process's credential file before anything reaches argv or env.
        // q1024-toolgaps M1: what the agents list hides on this turn, so the hook's web redirect never names a hidden tool
        const agentsToolsHidden = codexToolsHidden(turn.integrations?.agents?.env);
        const mounts: Array<{ name: string; server: StdioMcpServer; preApproved: boolean; mountId: string }> = [];
        const mount = (name: string, server: StdioMcpServer, preApproved: boolean, mountId: string) => { mounts.push({ name, server, preApproved, mountId }); };
        if (turn.integrations?.composio) {
          // Connected apps are where a bot pays and messages: at Full (stopLine)
          // and below it (routeAsks) their calls reach Murage's broker.
          mount("murage_connectors", turn.integrations.composio, !turn.stopLine && !turn.routeAsks, "own:connector");
        }
        // The phone and the browser are mounted below, under these names.
        const murageMounts: { agents?: string; memory?: string; phone?: string; browser?: string } = {
          ...(turn.integrations?.phone ? { phone: CODEX_PHONE_MOUNT } : {}), ...(turn.integrations?.browser ? { browser: "browser" } : {}) };
        if (turn.integrations?.agents) {
          murageMounts.agents = "agents";
          mount(murageMounts.agents, turn.integrations.agents, true, "own:agents");
        }
        if (turn.integrations?.memory) {
          murageMounts.memory = "murage-memory";
          mount(murageMounts.memory, turn.integrations.memory, true, "own:memory");
        }
        turn = renderMurageTurn(turn, CODEX_TOOL_SURFACE, murageMounts);
        if (turn.integrations?.computer) {
          const proxyEnv = computerProxyEnv(turn.integrations.computer);
          mount("computer", {
            command: process.execPath,
            args: [SPAWNED_PROXIES.computer],
            env: {
              ELECTRON_RUN_AS_NODE: "1",
              MURAGEBOX_BOX_ID: proxyEnv.MURAGEBOX_BOX_ID ?? "",
              MURAGEBOX_BOX_TOKEN: proxyEnv.MURAGEBOX_BOX_TOKEN ?? "",
              ...(proxyEnv.MURAGEBOX_BOX_API ? { MURAGEBOX_BOX_API: proxyEnv.MURAGEBOX_BOX_API } : {}),
              // who-is-driving endpoint, so a person taking the wheel in the
              // panel pauses this bot's hands mid-turn
              MURAGE_CONTROL_URL: proxyEnv.MURAGE_CONTROL_URL ?? "",
              MURAGE_CONTROL_TOKEN: proxyEnv.MURAGE_CONTROL_TOKEN ?? "",
            },
          }, true, "own:computer");
        } else if (turn.integrations?.localComputer) {
          // The host daemon and isolated Local VM both arrive as a direct Cua
          // Driver stdio MCP server. Codex sees the same computer tool surface.
          mount("computer", turn.integrations.localComputer, true, "own:computer");
        }
        if (turn.integrations?.browser) {
          mount("browser", turn.integrations.browser, true, "own:browser");
        }
        // 1.0.9 S13b: the owner's phone. Pre-approved (OWN_UNASKED): the authority, the grant and the phone's own card are the gate.
        if (turn.integrations?.phoneJobs) {
          mount("phoneJobs", turn.integrations.phoneJobs, true, "own:phoneJobs");
        }
        // A custom server named like one in the owner's own config.toml would
        // be MERGED with it by the `-c` override, not replace it: a stdio
        // command over a remote `url` entry is "invalid configuration" and
        // kills the turn before the model is asked, and any
        // default_tools_approval_mode left in the owner's table silently
        // un-cards the server that was mounted below with preApproved:false.
        // Such a server gets a mount name of its own.
        const declaredInCodexConfig = codexConfigMcpServerNames(env);
        // The servers that actually get mounted, chosen BEFORE any name is
        // allocated: a skipped server must not reserve its name, and a moved
        // server must not land on a sibling's.
        const customMcpServers = customMountEntries(turn.integrations?.custom, (name) => name === "murage-memory" || (Boolean(turn.integrations?.phoneJobs) && name === "phoneJobs"))
          .map((mount): [string, { command: string; args: string[]; env: Record<string, string> }] => [mount.name, { command: mount.command, args: mount.args, env: mount.env }])
          // Rule 11: a name holding `__` cannot be told apart from its tools,
          // so it is not mounted and no record is written for it.
          .filter(([name]) => {
            if (!name.includes("__")) return true;
            noteRefusedMcpServer(name);
            return false;
          });
        const mountNames = mountedMcpServerNames(
          customMcpServers.map(([name]) => name),
          declaredInCodexConfig,
        );
        for (const [name, server] of customMcpServers) {
          const mountName = mountNames.get(name) ?? name;
          if (mountName !== name) {
            noteRenamedMcpServer(
              name,
              mountName,
              declaredInCodexConfig.kind === "unreadable"
                ? `Codex's own config.toml could not be read (${declaredInCodexConfig.why}), so every name is treated as taken`
                : "it is also declared in Codex's own config.toml",
            );
          }
          // An alias can only reach `__` through a name ending in `_`; it is
          // refused like the name itself.
          if (mountName.includes("__")) {
            noteRefusedMcpServer(name);
            continue;
          }
          mount(mountName, server, false, `custom:${name}`);
        }
        // Cloud home: no server-side credential file (the turn cannot read the server's /tmp); secrets stay inline.
        const realServers = Object.fromEntries(mounts.map(m => [m.name, m.server]));
        if (turn.integrations?.phone) realServers[CODEX_PHONE_MOUNT] = turn.integrations.phone;
        const { stableServers, secrets } = (mounted || turn.warmIdentity) && !cloudHome
          ? splitTurnSecrets(realServers) : { stableServers: realServers, secrets: {} };
        // The owner's global AGENTS.md / AGENTS.override.md and personal skills
        // folder out of this app-server: a scoped CODEX_HOME on a proven Codex
        // (codex-isolation.ts). Set on the child's env only after every read of
        // the owner's real home above and below (codexHome is resolved first).
        // A provider route brings its own Codex home; that one is Murage's already.
        let scopedHome: string | null = null;
        // Item 1: the per-version policy. Below the version that retired the ask-for-everything value the driver sends what it always
        // sent; from there `on-request` runs only behind the Rule 68 gate, and a build that cannot carry the gate is refused here.
        let gatePlan: CodexGatePlan = { mode: "legacy" };
        let legacyReviewer: "inherited" | "launch" | "turn" = "inherited";
        const legacyAsksOwner = () => !cloudHome && gatePlan.mode === "legacy" && (turn.permissionNow?.() ?? turn).askLevel === true;
        const legacyReviewerParams = () => {
          if (legacyReviewer === "launch" || !legacyAsksOwner()) return {};
          legacyReviewer = "turn";
          return { approvalsReviewer: "user" };
        };
        let shellFormPinned = false;
        try {
          if (!providerBinding && !cloudHome) {
            const preparingId = `preparing-${turnId}`;
            let preparing = false;
            try {
              await gate.step(entry, awaitScopeStart("codex", () => { preparing = true; emit({ ...base(threadId, turnId), type: "item.started", itemId: preparingId, itemType: "tool", origin: "murage", title: "Preparing Codex..." }); }, ENGINE));
            } finally {
              if (preparing) emit({ ...base(threadId, turnId), type: "item.completed", itemId: preparingId, itemType: "tool", ok: true });
            }
          }
          // Fails closed: contention is retried within a bound; a scope that cannot be established rejects the turn before any spawn.
          // An unknown version is probed once more before the turn is rejected (the owner is told to update Codex).
          // (A Cloud home runs the image's own Codex: no version probe, no scoped home, and the launcher renders config.toml and the
          // effective policy, so the Rule 68 gate, its -c pins and the shell-form -c pins are not sent there; it refuses any other -c.)
          let probedVersion = providerBinding || cloudHome ? undefined : (await gate.step(entry, codexVersionForTurn(env))) ?? (await gate.step(entry, codexVersionForTurn(env, true)));
          // A provider route still needs the version to spell the approval policy and to choose the gate.
          if (providerBinding && !cloudHome) probedVersion = await gate.step(entry, codexVersionForTurn(env));
          const versionNow = probedVersion ?? (providerBinding ? codexVersion || undefined : undefined);
          gatePlan = cloudHome ? { mode: "legacy" } : codexGatePlan(versionNow);
          if (gatePlan.mode === "refuse") throw engineUpdateRequired(ENGINE, versionNow, CODEX_GATE_MIN);
          // CARDS-WAIT-CODEX-1013: a cell that does not yield keeps the turn waiting on an open card, on the hook and the native path.
          // The value is HOOK_ASK_BOUND_MS (codex.test.ts holds them equal). Not on a Cloud home: row CARDS-WAIT-CODEX-CLOUD.
          if (!cloudHome && versionAtLeast(versionNow, CODEX_EXEC_YIELD_MIN)) appServerArgs.push("-c", "features.code_mode.default_exec_yield_time_ms=1728000000");
          // Rule 68a: the gate lives in the scoped home, so a gated provider-route turn gets one (or is refused as scope_unavailable);
          // a legacy provider-route turn keeps the provider's own home as before.
          scopedHome = cloudHome || (providerBinding && gatePlan.mode !== "gated") ? null : await gate.step(entry, withScopeRetry(() => scopedCodexHome(env, versionNow, turn.warmIdentity?.botId), ENGINE));
          // Rule 68a: the gate lives only in a scoped home. A gated plan with none (an env naming a path under the scopes folder that is
          // no scope) is refused here, before any spawn, never run with on-request and no hook.
          if (gatePlan.mode === "gated" && scopedHome === null) {
            throw new ScopeUnavailableError(`${ENGINE}'s own engine folder could not be set up, so its pre-execution gate cannot run.`, false, { code: "unavailable", engine: ENGINE });
          }
          if (gatePlan.mode === "gated") {
            // A retired approval policy in the owner's copied config.toml would stop a current Codex before it starts; hooks on, once.
            appServerArgs.push(...CODEX_APPROVAL_PIN_ARGS, "-c", "features.hooks=true");
          } else if (legacyAsksOwner()) {
            // Legacy Ask uses the native approval path. A launch override also keys warm reuse by reviewer.
            appServerArgs.push("-c", 'approvals_reviewer="user"');
            legacyReviewer = "launch";
          }
          // Rule 74: no login shell, the handed environment whole, the pins as policy, the shell-form features off.
          // (pushed once the environment is handed below: the policy's `set` is that hand's resolved pin map)
          shellFormPinned = !cloudHome && versionAtLeast(versionNow, CODEX_GATE_MIN);
        } catch (error) {
          if (!(error instanceof ScopeUnavailableError)) throw error;
          // a Stop that landed while the scope was being set up is the stopped pair, never a scope_unavailable card
          if (stopRequested) { endStoppedLaunch(); return; }
          // The turn id is already handed back, so the rejection is the turn's own failure: a structured error the chat words in
          // the owner's language (localFailure + engine), and no process is started.
          if (active.get(threadId) === slot) active.delete(threadId);
          entry.finish({ ok: false, stopReason: "scope_unavailable", error: { message: error.message, localFailure: scopeLocalFailureOf(error), ...(error.engine ? { localFailureEngine: error.engine } : {}) } });
          endPrewarm(); forgetPrewarm();
          return;
        }
        // Without the call gate (an old Codex, a Cloud home) it answers the owner only (outsider-turn.ts).
        if (gatePlan.mode === "legacy" && notOwnersTurn(turn)) {
          if (stopRequested) { endStoppedLaunch(); return; }
          if (active.get(threadId) === slot) active.delete(threadId);
          entry.finish({ ok: false, stopReason: "not_owners_engine", error: cloudHome ? notOwnersEngineLine(ENGINE, turn.botName) : notOwnersOldCodexLine(turn.botName) });
          endPrewarm(); forgetPrewarm();
          return;
        }
        if (catalogError) {
          if (stopRequested) { endStoppedLaunch(); return; }
          if (active.get(threadId) === slot) active.delete(threadId);
          entry.finish({ ok: false, stopReason: catalogError instanceof CodexCatalogUpdateRequired ? "update_required" : "failed", error: catalogError.message });
          endPrewarm(); forgetPrewarm();
          return;
        }
        const memory = stableServers["murage-memory"] as StdioMcpServer | undefined;
        // Legacy desktop plans cannot guarantee owner approval for Forget through native settings.
        if (!cloudHome && gatePlan.mode === "legacy" && memory && ownToolsSwitchedOff("own:memory").length) {
          const asking = () => (turn.permissionNow?.() ?? turn).askLevel === true;
          const withheld = asking();
          if (withheld) stableServers["murage-memory"] = { ...memory, env: { ...memory.env, MURAGE_MEMORY_FORGET: "0" } };
          turn.bindMemoryForgetGuard?.(() => !withheld && !asking());
        } else turn.bindMemoryForgetGuard?.(undefined);
        // Mounted once the gate plan is known: a gated turn's own servers stop codex's second (elicitation) card.
        const renderMounts = (servers: Record<string, unknown>) => {
          if (cloudHome) {
            const stanzas: Record<string, CloudMcpStanza> = {};
            for (const [name, server] of Object.entries(servers)) {
              const own = mounts.find(m => m.name === name);
              const stanza = cloudMcpStanza(server, { ask: own?.preApproved === false, askTools: ownToolsSwitchedOff(own?.mountId), mounted });
              if (!stanza) throw new Error("MEMORY_CONTEXT_REVOKED");
              stanzas[name] = stanza;
            }
            cloudTurnRender(env, "mcp", Object.keys(stanzas).length ? stanzas : undefined);
          } else {
            for (const [name, server] of Object.entries(servers)) {
              const own = mounts.find(m => m.name === name);
              const hookGated = gatePlan.mode === "gated";
              const askTools = hookGated ? [] : ownToolsSwitchedOff(own?.mountId);
              mountMcpServer(appServerArgs, env, name, server as StdioMcpServer, name === CODEX_PHONE_MOUNT
                || (own?.preApproved === true && askTools.length === 0), hookGated);
              // Omitted keys inherit approval from the copied Codex home. Older builds may honor only one of these settings.
              if (askTools.length) {
                appServerArgs.push("-c", `mcp_servers.${name}.default_tools_approval_mode="prompt"`);
                for (const tool of askTools) appServerArgs.push("-c", `mcp_servers.${name}.tools.${tool}.approval_mode="prompt"`);
              }
            }
          }
        };
        if (!cloudHome) appServerArgs.push(...codexIsolationArgs(env, declaredInCodexConfig, new Set(Object.keys(stableServers))));

        // Cloud home: the engine home is the default working directory, never the server uid's own.
        const turnCwd = botFolderOrThrow(turn);
        // What this turn needs of a process, minus per-turn secrets and the
        // credential file's own path. Everything that can carry a secret is
        // keyed by its hash only: the complete effective spawn environment
        // (provider and Flux keys, mounted servers' env), each MCP server
        // definition, and the argv.
        const digest = (value: unknown) => createHash("sha256").update(stableJson(value)).digest("hex");
        // Rule 74a..b: the engine is handed the finished F12 map as its explicit env (the owner's toolchain environment, Codex's own
        // KEY/SECRET/TOKEN strip, the driver's names, the pins last), and every ask reports it.
        const driverNames = driverNamesOf(env);
        if (scopedHome) driverNames.CODEX_HOME = scopedHome;
        // The captured map loses every provider routing and credential name (childEnv's strips ran on this process's
        // environment only, and a Finder launch's capture holds names it never had); this turn's values of the ones that
        // are not secrets come back, and the driver's own keys come back through driverNames.
        const ownedNames = Object.fromEntries(Object.entries(ownedTurnNames(env, stripCapturedProviderEnv)).filter(([name]) => !/KEY|SECRET|TOKEN/i.test(name)));
        const handed: HandedEnv = await gate.step(entry, handedEngineEnv({
          strip: map => stripShell(map, env),
          extra: { ...ownedNames, ...driverNames },
          cwd: botFolderOrThrow(turn),
        }, env)); // a Cloud home hands the pins on top of this turn's cloudTurnEnvironment map
        handed.env = await gate.step(entry, wipeGuardTurnEnvironment({
          turn, turnId, env: handed.env, signal: entry.signal,
          isLive: () => !entry.done && !stopRequested,
          subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
          askWipe: (request, signal) => askExecWipe({
            provider: DRIVER_KIND,
            emit, register: (id, finish) => { asks.set(id, (behavior, _message, source) => finish(behavior, source)); },
            remove: id => { asks.delete(id); askClosed(); },
            confirm: id => { answerTransport.confirm(threadId, id, Promise.resolve(true)); },
            canAllow: (id, input) => answerTransport.guardRelease(threadId, id,
              () => guardEngineRelease({ threadId, turnId, requestId: id, providerInstanceId: instanceId }, input)),
          }, threadId, turnId, () => !entry.done && !stopRequested, request, signal),
        })) as Record<string, string>;
        if (!cloudHome) appServerArgs.push(...(shellFormPinned ? codexShellFormArgs(handed.pins) : []), ...codexEngineKeyArgs(env));
        const mountRefs = connectorMountRefsOf(stableServers, secrets, threadId);
        const warm: WarmKey = warmKey({
          mounted,
          bot: turn.warmIdentity?.botId ?? null,
          thread: threadId,
          audience: turn.warmIdentity ? [turn.warmIdentity.audience, turn.warmIdentity.decidedOwner === true, turn.warmIdentity.humanPrincipal ?? null] : null,
          stopLine: turn.stopLine === true,
          // below-Full asks route to Murage's broker (int3): a permission change, so it recycles
          routeAsks: turn.routeAsks === true,
          proposalOnly: turn.proposalOnly === true,
          model: turn.model ?? null,
          providerRoute: turn.providerRoute ? [turn.providerRoute.connectionId, turn.providerRoute.revision] : null,
          ...(turn.settingsPayer ? { settingsPayer: turn.settingsPayer } : {}),
          fluxMemory: flux?.applied ? fluxProvider : null,
          // a thread's tags are fixed when it starts or resumes: a feature change recycles, so the next turn resumes under the new tags
          fluxUsage: usageTags[FLUX_FEATURE_HEADER] ?? null,
          fluxPage: Boolean(context.page),
          cwd: turnCwd,
          mcp: Object.fromEntries(Object.entries(stableServers).map(([name, server]) => [name, digest(server)])),
          // the bot's connected-app access: a change relists the tools by recycling
          connectorScope: connectorScopeOf(secrets),
          env: digest({ env, handed: handed.env }),
          settingsRev: codexSettingsRevision(env),
          // the scope's login generation this process runs on: a new generation never reuses a process on the older one
          scopeHome: scopedHome,
          args: digest(appServerArgs),
          // S4 power (design section 7): the constant on a key whose spawn is under the block (Windows only for Codex).
          ...hostPowerKeyField({ posixHostPower: false, ownerTurn: turn.hostPowerOwnerTurn === true }),
        });
        for (const name of Object.keys(env)) delete env[name];
        Object.assign(env, handed.env);
        if (scopedHome) env.CODEX_HOME = scopedHome;
        const paidBy = ownLogin ? codexAddressMoved(env) ? "unknown" : "login" : providerBinding || !cloudHome || flux?.applied ? "given" : "unknown";
        turn.onPaidBy?.(paidBy);
        if (turn.verifyCodexLogin) {
          const login = paidBy === "login" ? await gate.step(entry, probeCodexLogin(config.cli, env)) : undefined;
          turn.verifyCodexLogin(login?.authenticated && login.mode === "subscription" ? codexSignInMark(env) : undefined);
        }
        const shellForm: readonly string[] = process.platform === "win32" ? ["powershell.exe", "-NoProfile", "-Command"] : [handed.env.SHELL || "/bin/sh", "-c"];
        // 1.0.4 F1: every command runs under this form, so the gates read its
        // text in this form's dialect (PowerShell on Windows)
        const commandShell = shellDialectOf(shellForm);
        // F4 (Rule 54): the mounts this app-server loads, read from the Codex
        // home in effect for the spawn. A config.toml that cannot be read
        // leaves the list unstated, so no MCP ask on this turn is proven.
        const mcpMountRecords: McpMountRecord[] | undefined = (() => {
          const own: McpMountRecord[] = mounts.map((m) => ({
            engineName: m.name,
            mountId: m.mountId,
            provenance: m.mountId.startsWith("custom:") ? "custom" : "own",
          }));
          if (turn.integrations?.phone) own.push({ engineName: CODEX_PHONE_MOUNT, mountId: "own:phone", provenance: "own" });
          const external = externalMcpRecords(env, new Set(own.map((r) => r.engineName)));
          return external.kind === "records" ? [...own, ...external.records] : undefined;
        })();

        // Reuse the retained app-server when it is idle, unchanged and holds
        // the conversation the harness wants resumed; otherwise close it and
        // spawn fresh. Only a first attempt may adopt: a relaunch is always a
        // new process launched by this turn.
        let reuse: Retained | null = null;
        let spawnReason: string | null = null;
        if (attempt === 0) {
          let live = retained.get(threadId);
          // A settle-time probe may still be deciding whether this process stays.
          // The thread's dispatch slot is already held, so a second send is
          // refused as busy and Stop during this wait is seen below.
          if (live?.settleCheck) {
            let stopProbe!: () => void;
            const stopped = new Promise<void>(resolve => { stopProbe = resolve; });
            if (entry.signal.aborted) stopProbe();
            else entry.signal.addEventListener("abort", stopProbe, { once: true });
            try {
              await gate.step(entry, Promise.race([live.settleCheck, stopped]));
            } finally { entry.signal.removeEventListener("abort", stopProbe); }
            live = retained.get(threadId);
          }
          // Headroom for one more engine: evicts an idle one if needed, never refuses; a prewarm evicts only an unclaimed prewarm, never an owner engine.
          if (!live) await gate.step(entry, warmPool.beforeSpawn({ speculative: turn.prewarm === true }));
          // A prewarm never starts an engine while Murage removes a deleted conversation from the engine's files (holdIdle).
          if (turn.prewarm && idleHeld > 0 && !live) {
            if (active.get(threadId) === slot) active.delete(threadId);
            endPrewarm(); forgetPrewarm();
            return;
          }
          if (stopRequested || active.get(threadId) !== slot) {
            // a Stop ends as the stopped pair, a dispose-only stop as the engine closing (CLOSE-STOP-1014): the gate decides at emission
            if (stopRequested) { endStoppedLaunch(); return; }
            endPrewarm(); forgetPrewarm();
            return;
          }
          const cursorNow = typeof turn.resumeCursor === "string" ? turn.resumeCursor : null;
          spawnReason = !turn.warmIdentity ? "no-warm-identity"
            : !live ? "no-process"
            : mounted ? "mounted-single-use"
            : turn.sessionReset ? "sessionReset"
            : live.conn.buffered() > 0 ? "partial-frame"
            : live.child.exitCode !== null || live.child.signalCode !== null ? "process-exited"
            : pastWarmMaxAge(spawnedAtOf(live.child)) ? "max-age"
            // Rule 68c with Rule 67: an incident voided this process's proof, so the next turn runs the whole handshake on a new one
            : live.proof?.voided ? "hook-proof-void"
            : live.proof && scopedHome !== null && !live.proof.sameHookConfig(hookConfigOf(scopedHome)) ? "hook-config-changed"
            : diffWarmKey(live.warm, warm) ?? (cursorNow && cursorNow !== live.codexThreadId ? "cursor" : null)
              // Codex lists a server's tools once: an engine that was handed only the stand-in list is replaced
              ?? (anyMountIncomplete(mountRefs) ? "connector-mount-incomplete" : null);
          if (spawnReason !== null && live && !turn.prewarm) clearMountsIncomplete(mountRefs);
          console.info(`codex dispatch thread=${threadId} process=${spawnReason === null ? "reused reason=unchanged" : `spawned reason=${spawnReason}`}`);
          dispatchAt = Date.now();
          dispatchSpawnReason = spawnReason;
          if (turn.prewarm && live) {
            // an engine is already live on this thread: nothing to warm
            if (active.get(threadId) === slot) active.delete(threadId);
            endPrewarm(); forgetPrewarm();
            return;
          }
          if (live && spawnReason === null) {
            // adopt synchronously: nothing awaits between the check and here
            retained.delete(threadId);
            live.detachIdle();
            warmPool.release(live);
            if (live.idleTimer) clearTimeout(live.idleTimer);
            try {
              live.cred?.write(secrets);
              reuse = live;
              turnProcess = live.spare ? "spare" : "reused";
              adoptedSpare = live.spare;
              live.spare = undefined;
            } catch {
              spawnReason = "credential write failed";
              void closeProcess(live, threadId, "credential write failed");
            }
          } else if (live) {
            if (!turn.sessionReset && spawnReason) live.spare?.lost(`key:${spawnReason}`);
            void closeRetained(threadId, turn.sessionReset ? "context reset" : spawnReason === "max-age" ? "max-age" : `spawn contract changed: ${spawnReason}`);
          }
        } else {
          console.info(`codex dispatch thread=${threadId} process=spawned reason=retry`);
        }
        // H1a fixed frames carry no model-facing runtime content.
        let cred: TurnCredentialStore | null = reuse?.cred ?? null;
        let relay: CliMountRelay | undefined;
        const clearUnownedCredential = () => {
          try { cred?.clear(); } catch { console.warn("[codex] credential clear failed"); }
          try { cred?.dispose(); } catch { console.warn("[codex] credential dispose failed"); }
        };
        try {
          if (!reuse && !cloudHome && (mounted || Object.keys(secrets).length)) {
            cred = createTurnCredentialStore();
            cred.write(secrets);
          }
          if (mounted) unownedRelay = relay = await CliMountRelay.create(turn, stableServers, secrets, cred);
          if (stopRequested || active.get(threadId)?.turnId !== turnId) throw new Error("MOUNT_RELAY_LAUNCH_CANCELLED");
          renderMounts(relay?.servers ?? stableServers);
        } catch (error) {
          if (relay) { relay.seal(); await relay.finish(); }
          else clearUnownedCredential();
          throw error;
        }
        const spawnArgs = cred ? bindCredentialPathInArgs(appServerArgs, cred.path) : appServerArgs;
        // Rule 68: one socket per app-server process; the files of the gate are written into the scope for every gated turn (hooks.json
        // never changes, so its trust holds; the env file carries this process's token).
        const gated = gatePlan.mode === "gated" && scopedHome !== null; // a gated plan always has its scope (thrown above otherwise)
        // Generated fd-1 answers are launched by the external CLI. Until it
        // provides the bound final ingress, refuse this consuming hook mount.
        // The H1a socket owns and rechecks this generation at each reply.
        const hookToken = reuse?.hookToken ?? newHookToken();
        let hookGeneration: number | undefined;
        let hookGate: CodexHookGate | undefined = reuse?.hookGate;
        if (gated && !sweptScopes.has(scopedHome!)) { sweptScopes.add(scopedHome!); sweepHookEnv(scopedHome!); }
        if (gated && !hookGate) {
          hookGate = new CodexHookGate();
          hookGate.envPath = hookEnvPathOf(scopedHome!, hookGate.id);
          try { await gate.step(entry, hookGate.listen()); } catch (error) { hookGate.close(); hookGate.release(); if (stopRequested || error instanceof GateStopped) { endStoppedLaunch(); return; } throw error; }
        }
        // STOP-NONACP: a Stop that landed while the hook gate was listening (or during a relaunch's setup awaits) spawns nothing
        if (stopRequested) { if (!reuse) { hookGate?.close(); hookGate?.release(); } endStoppedLaunch(); return; }
        // The process's env bytes and expected hash stay fixed across kept turns; each turn rechecks its own
        let hookFiles: ReturnType<typeof writeHookFiles> | null;
        try {
          hookFiles = gated && hookGate ? writeHookFiles(scopedHome!, hookGate.path, hookToken, hookGate.envPath!, undefined, hookGate.canon, turn.releaseBinding ?? null) : null;
        } catch (error) {
          hookGate?.disarm();
          if (reuse) { reuse.proof?.void(); await gate.step(entry, closeProcess(reuse, threadId, "hook repair failed")); }
          else { hookGate?.close(); hookGate?.release(); cred?.dispose(); }
          if (error instanceof ScopeUnavailableError) {
            if (active.get(threadId) === slot) active.delete(threadId);
            entry.finish({ ok: false, stopReason: "scope_unavailable", error: { message: error.message, localFailure: scopeLocalFailureOf(error), ...(error.engine ? { localFailureEngine: error.engine } : {}) } });
            endPrewarm(); forgetPrewarm();
            return;
          }
          throw error;
        }
        if (hookFiles && hookGate) { const old = hookGate.canon; hookGate.canon = hookFiles.canon; if (old !== hookFiles.canon) releaseHookCanon(old); }
        if (hookFiles && !reuse) { env[HOOK_ENV_VAR] = hookFiles.envFile; env.MURAGE_CODEX_HOOK_ENV_SHA256 = hookFiles.envHash; }
        // HOOK-LIVENESS-COLD-START: the runtime's first start runs beside Codex's own start and handshake; turn/start waits for it
        if (hookFiles) void warmHookRunner();
        // Windows: the hooks.json command is `<system cmd.exe> /d /v:off /c %MURAGE_CODEX_HOOK%` (codex-hook.ts), the same in cmd and
        // PowerShell; it expands to the quoted path of the scope's launcher (murage-hook.cmd, which sets ELECTRON_RUN_AS_NODE and runs
        // the script with MURAGE_CODEX_EXE, this program), and that value rides in this process's environment, which Codex hands each hook it runs.
        if (hookFiles && !reuse && process.platform === "win32") {
          env[CODEX_HOOK_LAUNCH_ENV] = hookWindowsLaunchValue(hookFiles.launcher);
          env[CODEX_HOOK_EXE_ENV] = hookRuntime();
        }
        // the process's SessionStart proof, kept with it between turns
        const proof: HookProof | undefined = reuse?.proof ?? (gated ? new HookProof(hookConfigOf(scopedHome!)) : undefined);
        // On a home the launcher stages only the rollout this process will thread/resume (its
        // state allowlist); a process that starts a new thread names none.
        // A resumed thread names the policy it runs under: the launcher renders it as the effective one.
        if (!reuse && process.env.MURAGE_CLOUD_ROLE === "home") {
          const resumeId = !turn.sessionReset && typeof turn.resumeCursor === "string" ? turn.resumeCursor : undefined;
          cloudTurnRender(env, "resume", resumeId);
          cloudTurnRender(env, "codexPolicy", resumeId ? codexPolicy : undefined);
        }
        let child: ReturnType<typeof spawnCli>;
        try {
          // NOLIMITS 1.0.18 (Astra acct5 r1 H2): a reused process was started with this env (its warm key holds the env's
          // digest), so its PATH is noted for this thread as a spawn's is
          if (reuse) { child = reuse.child; noteEnginePath(threadId, enginePathFromEnv(env)); }
          else {
            // Final boundary (B4 hole 6): MCP mounting copied server env into `env`; refuse a Flux key now, not before.
            assertFinalEngineEnv(DRIVER_KIND, env, spawnArgs);
            if (turn.prewarm) {
              // detached before its spawn (P-FENCE 2): a send already owns this thread, so nothing is started for the prewarm
              if (prewarming.abandoned(prewarmToken)) throw new Error("prewarm detached before its spawn");
              try {
                turn.launchFence?.(!turn.sessionReset && typeof turn.resumeCursor === "string" ? turn.resumeCursor : null);
              } catch (error) {
                startingSpares.get(threadId)?.lost(error instanceof PrewarmRefused ? error.spareLoss : "fence:error");
                throw error;
              }
            }
            const launchCli = engineLaunchFile(config.cli, launchPath);
            // STOP-NONACP-DISPOSE R3: the gate is read in the same tick as the spawn; the entry is live from here
            child = gate.launch(entry, () => spawnCli(launchCli, spawnArgs, {
              cwd: turnCwd,
              env,
              stdio: ["pipe", "pipe", "pipe"],
              // S4 power (design section 2, revision 4.1): Windows only; on Mac and Linux Codex keeps its own sandbox
              // (codexTurnPolicy, unchanged) and its spawn carries no hostPower.
            }, engineJob({ posixHostPower: false, ownerTurn: turn.hostPowerOwnerTurn === true }), undefined, { threadId, processStarting: turn.processStarting }));
          }
        } catch (error) {
          if (!reuse) { hookGate?.close(); hookGate?.release(); }
          if (relay) { relay.seal(); await relay.finish(); }
          else clearUnownedCredential();
          // the spawn threw: nothing of this turn runs. A relaunch after a retire still carries the old process's live=true, which
          // would make the wrapper swallow this throw and leave the turn open (Astra r6 P1; same reset as claude.ts and antigravity.ts)
          if (!reuse) entry.live = false;
          throw error;
        }
        if (relay) unownedRelayChild = child;
        if (!reuse && hookGate) { const owned = hookGate; child.once("exit", () => owned.close()); }
        // One id counter, one baseline and one frame splitter per process,
        // across the turns on it. Line framing (A4): UTF-8 is decoded per
        // complete line, so a multibyte character split across reads stays
        // intact. No frame size limit (MAIN-RULING cause22-no-transport-caps).
        const conn: Conn = reuse?.conn ?? (() => {
          // Plan usage: a native reporter only on the account's own ChatGPT sign-in, off a Cloud home (its native
          // context is qualified by the Cloud owner first), on a Codex that reports every bucket. Otherwise the
          // channel still takes account frames out of the logs and the turn, and reads nothing.
          const planBinding = !providerBinding && !flux?.applied && !cloudHome && codexPlanUsageSupported(codexVersion || undefined)
            ? { subjectKey: `codex:${instanceId}:${turn.warmIdentity?.botId ?? "owner"}`, credentialRevision: digest({ home: env.CODEX_HOME ?? null }).slice(0, 16) }
            : null;
          const account = new CodexAccountChannel({
            write: (line) => { NotModelRequest("CodexAccountChannel account and plan-usage queries; no turn is started", child.stdin.write(line)); },
            binding: planBinding,
            leanRead: codexPlanUsageLeanRead(codexVersion || undefined),
          });
          child.once("exit", () => account.close());
          child.once("error", () => account.close());
          const made: Conn = { used: false, nextId: 1, baseline: undefined, onLine: () => {}, buffered: () => 0, account, stderr: new EngineStderrCapture() };
          const lines = createBoundedLineSplitter({
            onLine: (line) => { if (!account.intercept(line)) made.onLine(line); },
            onFit: (line) => { if (!account.intercept(line)) (made.onFit ?? made.onLine)(line); },
          });
          made.buffered = () => lines.bufferedBytes;
          child.stdout.on("data", (chunk: Buffer) => lines.push(chunk));
          registerIntake(threadId, child.stdout, child);
          return made;
        })();
        if (!turn.prewarm) conn.used = true;
        const ownsProcess = !reuse;
        if (turn.prewarm && ownsProcess) {
          // a prewarm detached while it spawned (P-FENCE 2): its process is ended at once and never becomes the thread's prewarm child
          if (prewarming.abandoned(prewarmToken)) killCliTree(child);
          else prewarmChildren.set(threadId, () => child);
        }
        const unsubscribe: Array<() => void> = [];
        const on = <E extends { on(event: any, fn: any): unknown; off(event: any, fn: any): unknown }>(emitter: E, event: string, fn: (...args: any[]) => void) => {
          emitter.on(event, fn);
          unsubscribe.push(() => emitter.off(event, fn));
        };

      let abandoned = false;
      /** settle() was entered: the turn's single terminal is on its way, so a detached startup that returns is not an abandoned one. */
      let settleEntered = false;
      // The dispatch binding lets settlement attach a refusal recorded only by the lease.
      const turnOwner: RefusalOwner & { releaseBinding?: typeof turn.releaseBinding } = { teardowns: [], releaseBinding: turn.releaseBinding };
      entry.terminalPending = () => settleEntered || abandoned;
      const state = {
        settled: false,
        lastText: "",
        sawStreamDelta: false,
        /** the streamed text of the message Codex has not completed yet */
        openText: "",
        /** a Windows sandbox setup failure was named on this turn (once per turn) */
        sandboxSetupNamed: false,
        // codex reports token usage as a running THREAD total; the harness
        // wants this turn's figure, so the last report is banked on settle
        total: undefined as { input: number; output: number; cachedInput: number } | undefined,
        usage: undefined as { input: number; output: number; cachedInput?: number } | undefined,
      };
      // the gate's settleOutstanding after a drain timeout carries the usage already reported (ruling U): a sync getter, nothing awaited
      gate.bindLive(entry, { kept: () => (state.usage ? { usage: state.usage } : undefined), markLive: false });

      // Sub agents (Codex "collab" tool calls) are other threads on this
      // app-server. They keep running, and keep asking, after the parent's
      // turn/completed, so the turn is held until they finish.
      const helperReads = new HelperReadEvidence();
      const helpers = {
        tracker: new SubtaskTracker(),
        open: new Set<string>(),
        tools: new Map<string, number>(),
        turns: new Map<string, string>(),
        holding: false,
        woken: false,
        cap: undefined as ReturnType<typeof setTimeout> | undefined,
        grace: undefined as ReturnType<typeof setTimeout> | undefined,
      };
      const emitSubtask = (subtask: ReturnType<SubtaskTracker["end"]>) => {
        if (subtask) emit({ ...base(threadId, turnId), type: "turn.subtask", subtask, subtasks: helpers.tracker.snapshot() });
      };
      const HELPER_WAKE_GRACE_MS = Number(process.env.MURAGE_CODEX_WAKE_GRACE_MS) > 0 ? Number(process.env.MURAGE_CODEX_WAKE_GRACE_MS) : 5_000;

      const asks = new Map<string, AskFinish>();
      /** Who waits for every open card to close: the Stop barrier (onStop). */
      const askWaiters = new Set<() => void>();
      /** Turns held at the barrier right now: such a turn ends by the model's next end, never by a helper finishing. */
      let stopHolds = 0;
      /** The barrier sent the model back to work: this turn ends by the engine's own turn/completed, never by a helper finishing. */
      let resumedAtStop = false;
      const askClosed = () => {
        if (asks.size > 0) return;
        for (const wake of [...askWaiters]) wake();
        askWaiters.clear();
        settleHeld();
      };
      let codexThreadId: string | null = null;
      let codexTurnId: string | null = null;
      let awaitingTurnStart = false;
      // Set just before turn/start is written. From then on the engine may
      // have accepted the turn, so a crash is never replayed (U-17).
      let turnStartSent = false;
      let promptWriteEntered = false;
      /** row 4: the compaction serial the written prompt carried (a replay carries the conversation, not the line); cleared at a clean settle only */
      let recoveryCarried: string | undefined;
      let promptSubmissionRefused = false;
      // D20: where the rollout file ended when this turn was written, the only trace of a call Codex refused as unsupported
      let rolloutAt: RolloutMark | null = null;
      // thread/compact/start answers `{}`: its turn is named only by the
      // notifications that follow, so the first one on this thread names it.
      let adoptFirstTurn = false;
      const earlyNotifications: any[] = [];
      // A tool item Codex announced before its turn/start answer: if the turn then fails to start, that action may already
      // have run (adapted from OpenMausBot 7045f15a1). Kept apart from the buffer, which an invalid answer clears first.
      let earlyToolActivity = false;
      /** Any update of this attempt's turn besides an error, its end or the owner's own message, shown or not. */
      let workSeen = false;
      const rpcPending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();

      const send = (obj: unknown) => {
        const wire = serializeCodexInput(obj, turn.beforeSubmit);
        const method = (obj as { method?: string }).method;
        const input = method === "turn/start" || method === "review/start" || method === "thread/compact/start";
        let completed!: (ok: boolean) => void;
        const receipt = new Promise<boolean>(resolve => { completed = resolve; });
        const write = () => gate.launch(entry, () => {
          if (input) promptWriteEntered = true;
          return registerBusyloopRequestSite(fluxRouteFor(requestUrl), child.stdin.write(wire, error => completed(!error)));
        });
        if (input) try { fencedSubmit(turn, write, wire, () => {
          const why = gate.why(entry);
          if (why || entry.done || stopRequested) throw new GateStopped(why);
        }); } catch (error) { completed(false); promptSubmissionRefused = !promptWriteEntered; throw error; }
        else releaseNativeAnswer(nativeBinding, "codex:protocol", wire, write);
        appendNative(threadId, { dir: "out", source: "codex.app-server", msg: obj }, { rawChars: wire.length - 1 });
        return receipt;
      };
      const request = (method: string, params: unknown, timeoutMs = 60_000, onResult?: (v: any) => void) =>
        new Promise<any>((resolve, reject) => {
          const id = conn.nextId++;
          // a wedged app-server can accept stdin and never reply; without this
          // the handshake await hangs forever and the bot stays busy for good
          const timer = setTimeout(() => {
            if (rpcPending.delete(id)) reject(new CodexRpcTimeout(codexRpcTimeoutMessage(method, timeoutMs, ENGINE)));
          }, timeoutMs);
          if (typeof timer.unref === "function") timer.unref();
          rpcPending.set(id, {
            resolve: (v) => {
              clearTimeout(timer);
              // The line splitter may process the ACK and notifications in
              // one read. Bind native identity before resolving the Promise;
              // an await continuation would run after those notifications.
              try {
                onResult?.(v);
              } catch (e) {
                reject(e);
                return;
              }
              resolve(v);
            },
            reject: (e) => {
              clearTimeout(timer);
              reject(e);
            },
          });
          try { registerBusyloopRequestSite(fluxRouteFor(requestUrl), send({ jsonrpc: "2.0", id, method, params })); }
          catch (error) { clearTimeout(timer); rpcPending.delete(id); reject(error); }
        });

      let refusalDrain: ReturnType<typeof interruptibleDelay> | undefined;
      let stopping: Promise<boolean> | undefined;
      // the promise of the FIRST terminate(): the fenced composite reads it instead of terminating again (a failed one clears `stopping`)
      let firstClose: Promise<boolean> | undefined;
      const terminate = () => { const first = stopping === undefined; const p = stopping ??= (() => {
        // finish remembers its first answer. A later Stop must still signal this relay's surviving processes.
        if (firstClose) relay?.sweep(true);
        if (relay) return relay.finish(child).then(stopped => {
          if (!stopped) stopping = undefined;
          else { cred?.dispose(); hookGate?.release(); }
          return stopped;
        });
        // the process is going away: its credential file goes with it
        cred?.dispose();
        killCliTree(child);
        return awaitCliTreeStopped(child).then((stopped) => {
          if (!stopped) stopping = undefined;
          // 03-1: confirmed gone, so its env file goes; a held kill keeps it
          else hookGate?.release();
          return stopped;
        });
      })(); if (first) firstClose = p; return p; };
      let completeStoppedTurn: (() => void) | undefined;
      let lastProviderError: string | undefined;
      let reportedBudget = false;
      /** Set once Flux was asked this turn whether the key is blocked (fluxKeyBlocked); aborted when the turn ends. */
      let keyCheck: AbortController | undefined;
      const stop = async (why: "asked" | "closing") => {
        relay?.retire();
        stopAsked ||= why === "asked";
        stopRequested = true;
        stopSignal.abort();
        // Astra r2 #1: the turn's authority is revoked before the kill is awaited, so a held or failed kill leaves no allow path. The hook
        // gate is disarmed (a decision still in flight replies deny, a new delivery is refused), every open ask is denied, and approval
        // requests that arrive from here on are refused (handleServerRequest reads stopRequested).
        hookGate?.disarm(hookGeneration);
        for (const finish of [...asks.values()]) finish("deny", "Murage: the turn ended", "system");
        const stopped = await gate.cleanupStep(entry, terminate());
        // CLOSE-STOP-1014: on Windows the empty job confirms the tree gone before the root's close lands, and the close handler is
        // what settles this turn: wait for it (bounded), so dispose never clears its listeners ahead of the turn's end.
        if (stopped && !state.settled) await gate.cleanupStep(entry, awaitCliRootClose(child));
        if (stopped) completeStoppedTurn?.();
        return stopped;
      };

      // STOP1: once the person's Stop is in, the turn ends as that Stop, whichever path settles it (a clean end the Stop's own
      // deny let Codex reach, a held turn's helpers finishing, the background cap, a provider failure while the process dies).
      // Kept as they are: a refusal or tripwire incident raised before the Stop (refuseUnproven raises none after it), and a
      // process that would not stop. An end that settled before the Stop is untouched (state.settled), so finished work stays finished.
      // CXP: a claimed refusal (turnOwner.fenced, P1) is kept too: a Stop or dispose after the claim never renames the refused end.
      const commandRefusal = (reason: string | null) => reason === "command_needs_session" || reason === "resume_model_changed";
      const stopWins = (stopReason: string | null) => stopRequested && !incidentRaised && !refusal.refused && !turnOwner.fenced && stopReason !== "shutdown_timeout" && !commandRefusal(stopReason);
      // CLOSE-STOP-1014: a stop-caused end is the owner's Stop only when someone asked (stopAsked); a stop only dispose made is the
      // engine closing, ended as ACP ends it: one engine-closed error, then ok:false "exit_before_result".
      const stopEnd = (): [boolean, string] => stopAsked ? [true, "cancelled"] : [false, "exit_before_result"];
      /** Codex completes this message no more: what the owner already read of it is saved as the reply so far, ahead of any line that says why it ended. */
      const saveOpenText = () => {
        const text = state.openText;
        state.openText = "";
        if (text.trim() && !refusal.refused && !fencedOf(turnOwner)) emit({ ...base(threadId, turnId), type: "item.completed", itemType: "assistant_text", origin: "engine", text });
      };
      const settle = async (ok: boolean, stopReason: string | null, terminalSite?: "turn_completed" | "held_done"): Promise<void> => {
        if (state.settled) return;
        // P1 (r4 item 1/8): attach the lease's refusal before deciding the terminal verdict.
        if (fencedOf(turnOwner)) { ok = false; stopReason = "memory-refused"; }
        settleEntered = true;
        if (stopWins(stopReason)) [ok, stopReason] = stopEnd();
        if (ok && refusal.refused) return settle(false, incidentRaised ? "gate_incident" : "scope_unavailable");
        // Rule 68c: a refused turn never ends clean. A clean end on a gated process whose hook is not yet proven waits for the proof;
        // unproven, the refusal settles it.
        // A user Stop kills the process: it is not a clean end of engine work, so it never waits for the proof (Astra r1 #2).
        if (ok && hookGate && !refusal.hookLive && !(stopRequested && stopReason === "cancelled")) {
          const live = await gate.cleanupStep(entry, proveLiveness());
          if (state.settled) return;
          // CXP: P1 was read before this await; a claim that joined while the clean end waited for the proof ends it refused
          if (fencedOf(turnOwner)) return settle(false, "memory-refused");
          // a Stop that came in while this clean end waited for the proof wins: the end is that Stop, not a refusal
          if (stopWins(stopReason)) [ok, stopReason] = stopEnd();
          else if (!live) return;
        }
        // Capture before cleanup calls stop(); disposal is not a user interruption.
        const readsComplete = terminalSite !== undefined && complete_flag('codex', { site: terminalSite, stop_requested: stopRequested, helpers_ever_held: helpers.holding }, new Set(['codex-helpers']));
        const helperRow = terminalSite === 'held_done' ? helperReads.terminal('codex-helpers', terminalSite, stopRequested) : undefined;
        state.settled = true;
        keyCheck?.abort();
        if (stopRequested) saveOpenText();
        // a Stop settles ok as "cancelled": the carrying turn never completed, so the mark stays
        if (ok && stopReason !== "cancelled" && !stopRequested && recoveryCarried !== undefined) clearCompaction(threadId, recoveryCarried);
        // the one engine-closed line of a turn only dispose stopped is the gate's: finish emits it with the turn's end
        if (accepted) reuseStats.settled({ threadId, background: turn.background === true });
        if (helpers.cap) clearTimeout(helpers.cap);
        if (helpers.grace) clearTimeout(helpers.grace);
        earlyNotifications.length = 0;
        hookGate?.disarm(hookGeneration);
        narrowDenials.endTurn(turnId);
        const approvalsOpen = asks.size;
        for (const finish of [...asks.values()]) finish("deny", "Murage: the turn ended", "system");
        for (const p of rpcPending.values()) p.reject(new Error("turn settled"));
        rpcPending.clear();
        // D20: a call Codex refused as unsupported left no item. Read once, when the whole turn ends (continuations held for
        // helpers included, since the mark is where the rollout ended when the turn was written), and never for a Stop.
        const unsupportedAt = rolloutAt;
        rolloutAt = null;
        // best effort: a diagnostic never keeps the settled turn from completing
        try {
          if (!stopRequested && !abandoned) reportUnsupportedCalls(ENGINE, unsupportedAt, (message) => {
            const itemId = `codex-unsupported-${turnId}`;
            emit({ ...base(threadId, turnId), type: "item.started", itemType: "tool", origin: "murage", itemId, title: message, toolKind: "notice" });
            emit({ ...base(threadId, turnId), type: "item.completed", itemType: "tool", itemId, ok: true });
          });
        } catch (error) {
          console.warn(`[codex] unsupported-call check failed: ${error instanceof Error ? error.message : String(error)}`);
        }
        // A mounted reply that ended well names what it went without (reportUnavailable) even though the relay's stop below ends the engine
        // first, which marks the turn stopping: `report` is read where the reply ended (q1026-mountdown r3).
        const complete = (report = ok && !stopRequested) => {
          if (active.get(threadId)?.stop !== stop) {
            // a detached prewarm (P-FENCE 2) lost its slot to the send: it still leaves the gate and its silenced turn id
            if (turn.prewarm && prewarming.abandoned(prewarmToken)) { endPrewarm(); forgetPrewarm(); }
            return;
          }
          for (const subtask of helpers.tracker.endAll(ok && stopReason === "cancelled" ? "stopped" : false)) emitSubtask(subtask);
          active.delete(threadId);
          endPrewarm();
          if (state.total) settledTotals.set(threadId, state.total);
          if (report) relay?.reportUnavailable(() => base(threadId, turnId), emit);
          // a refusal, a gate incident and a shutdown that did not confirm are the turn's own end under any Stop (Verdict.final)
          entry.finish({
            ok,
            ...(readsComplete ? { readsComplete: true as const } : {}),
            ...(helperRow ? { helperRow } : {}),
            stopReason: stopReason ?? "",
            // CXP: a claimed refusal is final too: a dispose that only stops the already refused turn does not rename its end to the engine closing
            ...(incidentRaised || refusal.refused || stopReason === "shutdown_timeout" || stopReason === "memory-refused" || commandRefusal(stopReason) ? { final: true as const } : {}),
            extra: { ...(stopReason === null ? { stopReason: null } : {}), ...(state.usage ? { usage: state.usage } : {}) },
          });
          forgetPrewarm();
        };
        completeStoppedTurn = complete;
        // Keep the app-server for the next turn only when this one ended
        // cleanly and nothing it started is still running. Every other end
        // closes it, and says why.
        if (relay && ok && !stopRequested) {
          reuseStats.closed("mounted-single-use");
          console.info(`codex close thread=${threadId} reason=mounted-single-use`);
          const confirmed = await relay.finish(child);
          if (confirmed) { cred?.dispose(); hookGate?.release(); }
          // q1024-relayquar: the reply already succeeded; a mount stop still confirming keeps only its bot hold (cli-mount-relay.ts sweep).
          if (!confirmed) console.warn(`codex mount relay stop unconfirmed thread=${threadId}`);
          complete(true);
          return;
        }
        let recycle: string | null = mounted ? "mounted-single-use" : refusal.refused ? "turn refused"
          : stopRequested ? "stop"
          : stopReason === "auth_required" ? "auth required"
          : stopReason === "update_required" ? "update required"
          : !ok ? `turn failed: ${stopReason ?? "unknown"}`
          : helpers.open.size > 0 ? "background work alive at settle"
          : approvalsOpen > 0 ? "approval open at settle"
          : legacyReviewer === "turn" ? "native reviewer changed during turn"
          : conn.buffered() > 0 ? "partial frame at settle"
          : !turn.warmIdentity ? "no warm identity"
          : child.exitCode !== null || child.signalCode !== null ? "process exited"
          : !codexThreadId ? "no conversation to keep"
          : null;
        // The file is emptied before the process is kept; if it cannot be, the
        // process goes through the normal close path instead.
        // a detached prewarm (P-FENCE 2) never parks: a send already runs this thread on its own process
        if (recycle === null && turn.prewarm && prewarming.abandoned(prewarmToken)) recycle = "prewarm detached";
        if (recycle === null) {
          try { cred?.clear(); } catch { recycle = "credential clear failed"; }
        }
        if (recycle === null) {
          retain(complete);
          return;
        }
        console.info(`codex close thread=${threadId} reason=${recycle}`);
        reuseStats.closed(recycle);
        // A written decline is not yet a read one: the engine gets a short, bounded time to take it before it is stopped. The turn is
        // already settled, so nothing it says is shown; closing the engine, its exit or its own acknowledgement ends the wait.
        if (turnOwner.fenced?.closer === "driver" && turnOwner.fenced.requestId != null && !stopRequested) {
          relay?.retire();
          conn.onFit = undefined;
          refusalDrain = interruptibleDelay(Math.min(CLI_FORCE_WAIT_MS, providerCloseDeadlineMs()), stopSignal.signal);
          await gate.cleanupStep(entry, refusalDrain.promise);
          refusalDrain = undefined;
        }
        if (!(await gate.cleanupStep(entry, stop("asked")))) {
          // A root close can precede proof for the tree and its mounts. Only that proof may finish this turn.
          if (relay) void relay.stopped.then(() => { hookGate?.release(); complete(); });
          emit({ ...base(threadId, turnId), type: "runtime.error", message: engineNotClosedSentence(ENGINE) });
        }
      };

      /** The process outlives this turn: hand it to the retained map, switch
       * its streams to the idle sink, and probe it for leftover children
       * before the next dispatch may adopt it. */
      const retain = (complete: () => void) => {
        for (const off of unsubscribe.splice(0)) off();
        // a detached prewarm (P-FENCE 2) never parks, on any path into retain: a send already owns this thread; its tree is signalled
        if (turn.prewarm && prewarming.abandoned(prewarmToken)) { killCliTree(child); cred?.dispose(); complete(); return; }
        const kept: Retained = {
          child, warm, cred, conn, codexThreadId: codexThreadId!, closing: false, bot: turn.warmIdentity?.botId ?? null,
          detachIdle: () => {},
          ...(hookGate ? { hookGate, hookToken } : {}), handed, ...(proof ? { proof } : {}),
        };
        if (turn.prewarm) { kept.spare = startingSpares.get(threadId); kept.spare?.parked(); }
        attachIdle(threadId, kept);
        retained.set(threadId, kept);
        armIdle(threadId, kept, turn.prewarm === true);
        // the next intent warm resumes this conversation
        lastTurns.patch(threadId, { resumeCursor: codexThreadId!, sessionReset: false });
        // the engine itself, never the Windows job launcher in front of it (U24 design R2.4), as claude.ts and acp/core.ts do
        const pid = engineProcessPid(child);
        // The check fails closed: no baseline, no probe, or a probe error all
        // mean "not proven idle", so the process is recycled.
        if (!pid) void closeRetained(threadId, "process probe has no baseline");
        else {
          const check: Promise<void> = Promise.resolve().then(async () => {
            const baseline = conn.baseline;
            if (!baseline) return void closeRetained(threadId, "process probe has no baseline", kept);
            const fresh = await untrackedDescendants(pid, baseline);
            if (!fresh) void closeRetained(threadId, "process probe unavailable", kept);
            else if (fresh.size) void closeRetained(threadId, `child processes alive at settle (${fresh.size})`, kept);
          }).catch(() => void closeRetained(threadId, "process probe failed", kept)).finally(() => {
            if (kept.settleCheck === check) kept.settleCheck = undefined;
          });
          kept.settleCheck = check;
        }
        // announced only after the decision is in place: a listener that
        // dispatches again inside the emit must already see the settle check
        complete();
      };

      // server→client approval request → canonical request.opened
      // Host-scope tagging mirrors claude.ts: when this turn mounts the real
      // Mac (not a VM), a card for the computer's own tools carries
      // approvalScope so the harness's local-computer-block backstop applies
      // to remembered always-allows. A shell command, a file change or
      // another MCP server's tool is judged like any other ask, so a stop
      // line card keeps its scoped choices.
      const controlsHost = turn.integrations?.localComputer?.scope === "local-computer";
      // Murage's Full access still stops before deleting outside its folder,
      // paying and messaging someone new (server/stop-line.ts), which only
      // holds if Codex asks: every thread and turn runs `on-request`, and
      // Murage answers every ask that is not one of the three at once. The
      // retired policy a current Codex refuses to start with is never sent
      // (codex-isolation.ts codexTurnPolicy).
      // paths each fileChange item announced, so its approval can name them
      const fileChangePaths = new Map<string, string[]>();
      // and what each one changes, so its approval can be judged whole
      const fileChangeItems = new Map<string, unknown>();
      /** report files a running change writes, remembered as the routine's own once it finishes */
      const routineOutputItems = new Map<string, string[]>();
      const autoAccept = () => config.fullAuto && !approvalNow();
      // Spelled for the installed Codex (0.56..0.66 take camelCase), read when the request is written: the
      // version is probed inside launchAttempt, after this line runs. An unprobed version gets the current spelling.
      const postureBarrier = new PostureBarrier();
      let appliedPolicy = policy();
      let switchingPosture = false;
      let waitingPostureBoundary = false;
      let answerRetries = 0, retryingAnswers = false;
      const continueNative = async (text: string) => {
        const next = policy();
        turn.beforeSubmit?.();
        codexTurnId = null; awaitingTurnStart = true;
        await gate.step(entry, gate.launch(entry, () => registerBusyloopRequestSite(fluxRouteFor(requestUrl), request("turn/start", { threadId: codexThreadId, ...next, ...legacyReviewerParams(),
          input: [{ type: "text", text }] }, turnStartTimeoutMs(), started => {
          if (!started?.turn?.id) throw new Error("Codex did not acknowledge the continuation.");
          codexTurnId = started.turn.id; awaitingTurnStart = false;
          appliedPolicy = next; switchingPosture = false; retryingAnswers = false;
          recordPostureAck('codex', instanceId, threadId, turnId, turn.permissionNow?.() ?? turn, 'turn/start');
          const buffered = earlyNotifications.splice(0);
          for (const notification of buffered) {
            if (abandoned || state.settled) break;
            handleNotification(notification);
          }
        }))));
      };
      const answerLimit = (message?: string) => !budgetRoute && !refusal.refused && !reportedBudget && turn.hasRoutineAnswers?.() === true
        && /^(?:exceeded retry limit, last status:\s*)?429 Too Many Requests[.!]?$/i.test(message?.trim() ?? "");
      const retryAnswers = async () => {
        retryingAnswers = true;
        const delayMs = 1000 * 2 ** answerRetries;
        answerRetries++;
        emit({ ...base(threadId, turnId), type: "turn.retrying", reason: "codex-routine-429", attempt: answerRetries, maxAttempts: 3, delayMs });
        try {
          await gate.step(entry, interruptibleDelay(delayMs, stopSignal.signal).promise);
          if (stopRequested || state.settled || abandoned || turnOwner.fenced || !codexThreadId) {
            if (!state.settled && !abandoned) void settle(false, stopRequested ? "cancelled" : "submission_refused");
            return;
          }
          await continueNative("Continue the current response using the team answers already received. Do not repeat the assignment, hand-offs or actions.");
        } catch {
          if (!state.settled && !abandoned) void settle(false, stopRequested ? "cancelled" : "submission_refused");
        }
      };
      const onPostureChange = async () => {
        // Automatic and Ask share a native policy; a legacy process launched without the owner reviewer still has to switch it.
        const reviewerMustChange = legacyReviewer === "inherited" && legacyAsksOwner();
        if (state.settled || stopRequested || retryingAnswers || (!reviewerMustChange && JSON.stringify(appliedPolicy) === JSON.stringify(policy()))) return;
        waitingPostureBoundary = true;
        try { await gate.step(entry, postureBarrier.change(async () => {
          if (state.settled || stopRequested || !codexThreadId || !codexTurnId) return;
          switchingPosture = true;
          waitingPostureBoundary = false;
          try {
            await gate.step(entry, NotModelRequest("Codex turn interrupt is a control RPC for the current turn.", request("turn/interrupt", { threadId: codexThreadId, turnId: codexTurnId }, 3_000)));
            for (const finish of [...asks.values()]) finish("deny", "Continued at the new level", "system", undefined, undefined, "retire");
            await continueNative(POSTURE_CONTINUATION);
          } finally { switchingPosture = false; }
        })); } catch (error) {
          // Stop or a terminal buffered before the start acknowledgement
          // already owns completion; neither may start another continuation.
          if (!(error instanceof GateStopped)) throw error;
        }
      };
      // ---- Rules 67 and 68: the PreToolUse gate -----------------------------------------------------------------------------------
      // A hook delivery becomes an ordinary ask through the same request.opened path the approval requests use; Murage's answer goes
      // back to the script as allow or deny. The table of what was answered is what the tripwire and the approval path read.
      const hookTable = new HookDecisionTable();
      const lostHookDeliveries = new WeakSet<HookDelivery>();
      const pendingHookDeliveries = new Map<HookDelivery, AskFinish>();
      const hookReleases = new Map<string,string>();
      const connectorCalls = new Map<string, { input: unknown; state: "approved" | "started" | "answered" }>();
      const releaseAllowed=(requestId:string,updatedInput?:unknown,replay?:{tool:string;input:unknown}) => (turn.permissionNow?.()??turn).noLimits!==true || answerTransport.guardRelease(threadId,requestId,()=>guardEngineRelease({threadId,turnId,requestId,providerInstanceId:instanceId},updatedInput,replay));
      // Rules 67 and 68c: this turn's one refusal state (turn-refusal.ts). A kept process's valid proof under the same hook
      // configuration starts it proven; every allow, card answer and clean end below asks it first.
      const refusal = new TurnRefusal({ ...(proof ? { proof } : {}), ...(gated ? { hookConfig: hookConfigOf(scopedHome!) } : {}) });
      let sessionSeen: (() => void) | undefined;
      const sessionPost = new Promise<void>((resolveSession) => { sessionSeen = resolveSession; });
      // Rule 68c, held: Codex runs the SessionStart handler only once the turn begins (rig, lane ag103-cx3), so the proof cannot come
      // before turn/start. Until it is proven the turn is held instead: a PreToolUse delivery and an approval request wait for it, a call
      // that starts unproven is an incident, and a clean end waits for it too. No post within the bound refuses the turn, whatever
      // state it reached. Started once per process, just before turn/start.
      let liveness: Promise<boolean> | undefined;
      let startHookClock: (() => void) | undefined;
      // The refusal is one-way and said at once (the line names whether an item had started); the interrupt follows, and a turn that
      // completes meanwhile settles refused, never clean.
      // CXP: the interrupt a refused turn sends is itself a fenced write. Refused, it claims the turn at codex.rpc (P1 then ends the turn
      // memory-refused, not as the unproven hook or the incident); any other failure of that best-effort interrupt stays swallowed.
      const claimRefusedInterrupt = (e: unknown): Promise<unknown> | undefined => { const R = claimFenced(e, "codex.rpc"); return R ? closeFenced(R) : undefined; };
      const refuseUnproven = () => {
        // After a Stop the turn's authority is already revoked (stop() disarms the gate and denies every ask): an unproven hook
        // then refuses nothing more and raises no error card; the turn settles as the Stop (STOP1).
        if (stopRequested || state.settled || abandoned) return;
        if (!refusal.refuse((startedFirst) => hookDidNotStartLine(ENGINE, startedFirst))) return;
        emit({ ...base(threadId, turnId), type: "runtime.error", message: refusal.cause! });
        void (async () => {
          if (codexThreadId && codexTurnId) await NotModelRequest("Codex initialization, thread setup, skills catalog, interrupt or permission reply; no turn/start is submitted", request("turn/interrupt", { threadId: codexThreadId, turnId: codexTurnId }, 3_000)).catch(claimRefusedInterrupt);
          if (state.settled || abandoned) return;
          await settle(false, "scope_unavailable");
        })();
      };
      const proveLiveness = (): Promise<boolean> => {
        if (refusal.hookLive) return Promise.resolve(true);
        if (refusal.refused) return Promise.resolve(false);
        liveness ??= new Promise<boolean>((resolveLive) => {
          const expire = () => { refuseUnproven(); resolveLive(false); };
          // 0.169.1 and 0.177.3 wait for the responses WebSocket even after turn/started. Bound silence separately.
          const startup = wakeAwareTimeout(expire, turnStartTimeoutMs());
          let timer: ReturnType<typeof setTimeout> | undefined;
          startHookClock = () => {
            startHookClock = undefined;
            startup.clear();
            const { ms, source } = hookLivenessSetting();
            console.warn(`codex hook-liveness bound_ms=${ms} source=${source}`);
            timer = setTimeout(expire, ms);
            timer.unref?.();
          };
          if (!versionAtLeast(codexVersion, [0, 169, 1])) startHookClock();
          void sessionPost.then(() => {
            startHookClock = undefined;
            startup.clear();
            clearTimeout(timer); resolveLive(refusal.acceptProof());
          });
        });
        return liveness;
      };
      const openHookAsk = async (route: Extract<HookRoute, { route: "ask" }>, delivery: HookDelivery): Promise<HookAnswer> => {
        const requestId = newId();
        // F12 when the card opens (Rule 74d): a command's after the check of the current generation, any other call the handed map
        const askCwd = route.cwd ?? botFolderOrThrow(turn);
        const execEnv = route.tool === "shell" ? await execEnvNow(threadId, shellForm, handed, askCwd) : execEnvHanded(handed, askCwd, shellForm);
        const toolInput = delivery.tool_input !== null && typeof delivery.tool_input === "object" && route.tool !== "shell" && route.tool !== "edit" ? boundedToolInput(delivery.tool_input) : undefined;
        return new Promise<HookAnswer>((resolveAnswer) => {
          const slot: NativeAskSlot = { closed: false };
          const finish: AskFinish = (behavior, message, source = "user", _answers, extra, mode = source === 'user' ? 'answer' : 'retire') => {
            behavior = refusal.verdict(behavior);
            const rewritten = extra?.updatedInput && typeof extra.updatedInput === "object" && !Array.isArray(extra.updatedInput) ? (extra.updatedInput as Record<string, unknown>) : undefined;
            const response = behavior === 'allow'
              ? refusal.allow({ decision: 'allow' as const, ...(rewritten ? { updatedInput: rewritten } : {}) })
              : { decision: 'deny' as const, reason: (refusal.cause ?? message?.trim()) || 'Murage did not allow this call', ...(turn.releaseBinding && source === 'user' && extra?.source !== 'narrow' ? { source: 'owner' as const } : {}) };
            // The hook resolves once; a failed onTransport means its connection is gone.
            return deliverNative(slot, mode, JSON.stringify(response), () => new Promise<boolean>((resolve, reject) => {
              resolveAnswer({ ...response, onTransport: (accepted, error) => error === undefined ? resolve(accepted) : reject(error) });
            }), () => false, accepted => {
              if (accepted && behavior === "allow" && typeof delivery.tool_use_id === "string" && delivery.tool_use_id) {
                hookReleases.set(delivery.tool_use_id, requestId);
                if (route.toolCall.name.startsWith("mcp__murage_connectors__") && delivery.turn_id === codexTurnId) {
                  connectorCalls.set(delivery.tool_use_id, { input: rewritten ?? delivery.tool_input, state: "approved" });
                }
              }
              pendingHookDeliveries.delete(delivery);
              asks.delete(requestId); askClosed(); timer.clear();
              answerTransport.confirm(threadId, requestId, Promise.resolve(accepted));
              emit({ ...base(threadId, turnId), type: 'request.resolved', requestId,
                behavior: accepted ? behavior : 'deny', source: accepted || stopRequested && source === 'system' ? source : 'unavailable' });
            }, () => behavior!=='allow'||releaseAllowed(requestId,rewritten), undefined, e => { const R = claimFenced(e, 'codex.hook.deliver'); return R ? closeFenced(R) : undefined; });
          };
          finish.narrowKey = { tool: route.tool, text: JSON.stringify(route.toolCall.input ?? route.summary) };
          // The hook's own timeout is the ask bound plus 30 s and the script gives up at the bound: a card cannot outlive the hook.
          // awake time (1.0.10 C3): the server's own bound does not count a sleep. The script and Codex handler bounds derive from
          // HOOK_ASK_BOUND_MS; separating the hook transport lifetime from the card lifetime is follow-up F3.
          const timer = wakeAwareTimeout(() => finish("deny", DENY_TIMEOUT_NOTE, "timeout"), HOOK_ASK_BOUND_MS);
          asks.set(requestId, finish);
          pendingHookDeliveries.set(delivery, finish);
          if (lostHookDeliveries.has(delivery)) { void finish("deny", "Murage could not check this call", "system"); return; }
          emit({
            ...base(threadId, turnId),
            type: "request.opened",
            executionCwd: turn.cwd,
            requestId,
            // X3 P1: the item id this call's completion carries
            ...(typeof delivery.tool_use_id === "string" && delivery.tool_use_id ? { itemId: delivery.tool_use_id } : {}),
            toolEngine: "codex" as const,
            ...(mcpMountRecords ? { mcpMounts: mcpMountRecords } : {}),
            ...(route.toolInputMissing ? { toolInputMissing: route.toolInputMissing } : {}),
            ...(commandShell ? { commandShell } : {}),
            ...(execEnv ? { execEnv } : {}),
            requestType: "permission",
            tool: route.tool,
            summary: route.summary,
            ...(toolInput ? { toolInput } : {}),
            toolCall: route.toolCall as { name: string; input: unknown },
            // where it really lands, for the partition and the writer roots, and the key guard's own hold
            ...(route.filePaths ? { filePaths: route.filePaths } : {}),
            ...(route.localHold ? { localHold: route.localHold } : {}),
          });
        });
      };
      /** Items the PreToolUse gate answered "no" to. */
      const hookRefused = new Set<string>();
      const onPreTool = async (delivery: HookDelivery): Promise<HookAnswer> => {
        if (!refusal.refused && !checkHookCanon(hookGate?.canon, "V-C2", ENGINE)) return { decision: "deny", reason: HOOK_CHECK_DENIED };
        if (!refusal.refused) startHookClock?.();
        // Rule 68c: no call is answered before the SessionStart proof, and none after a refusal; unproven, it is denied and the turn is refused.
        const proven = !refusal.refused && checkHookCanon(hookGate?.canon, "V-C2", ENGINE) && (refusal.hookLive || await proveLiveness());
        const toolUseId = typeof delivery.tool_use_id === "string" ? delivery.tool_use_id : "";
        const hookTurnId = typeof delivery.turn_id === "string" ? delivery.turn_id : undefined;
        const name = typeof delivery.tool_name === "string" ? delivery.tool_name : undefined;
        if (!proven || refusal.refused) {
          hookTable.record({ toolUseId, ...(hookTurnId ? { turnId: hookTurnId } : {}), decision: "deny", final: true, ...(name ? { name } : {}) });
          return { decision: "deny", reason: refusal.cause ?? `${ENGINE}'s pre-execution hook did not report in time.` };
        }
        if (hookTurnId && codexTurnId && hookTurnId !== codexTurnId && ![...helpers.turns.values()].includes(hookTurnId)) {
          hookTable.record({ toolUseId, turnId: hookTurnId, decision: "deny", final: true, ...(name ? { name } : {}) });
          return { decision: "deny", reason: "a delivery from an earlier turn" };
        }
        const route = routeDelivery(delivery, { mounts: mcpMountRecords, phoneTurn: turn.releaseBinding?.identity, project: botFolderOrThrow(turn), askEveryChange: turn.askEveryChange === true, projectFolderGrant: turn.projectFolderGrant === true, noLimits: (turn.permissionNow?.() ?? turn).noLimits, toolsHidden: agentsToolsHidden });
        const issue = (decision: "allow" | "deny", final: boolean, more: { command?: string; cwd?: string; destinations?: string[]; newProjectFiles?: true; ownProjectFiles?: true } = {}) =>
          hookTable.record({ toolUseId, ...(hookTurnId ? { turnId: hookTurnId } : {}), decision, final, ...(name ? { name } : {}), ...more });
        if (route.route === "deny") { issue("deny", true); return { decision: "deny", reason: route.reason }; }
        if (route.route === "ask" && !recordOutsideInstallChange(threadId, { origin: "engine", title: route.toolCall.name, input: route.toolCall.input }, route.cwd ?? turn.cwd)) {
          issue("deny", true);
          return { decision: "deny", reason: "Murage could not record this change. Check available disk space." };
        }
        if (route.route === "allow") {
          const answer = refusal.allow({ decision: "allow" as const });
          // By item/started an output may already exist in the download window. Prove absence before releasing the hook.
          let newProjectFiles = false, ownProjectFiles = false;
          if (name === "apply_patch" && route.why === "own-workspace" && route.destinations?.length) {
            const absent = (path: string) => !lstatSync(path, { throwIfNoEntry: false });
            try {
              newProjectFiles = route.destinations.every(absent);
              ownProjectFiles = route.destinations.every(path => absent(path) || isRoutineOutput(threadId, path));
            }
            catch { /* An unreadable destination may be an input. */ }
          }
          issue(answer.decision, route.final, { ...(newProjectFiles ? { newProjectFiles: true } : {}), ...(ownProjectFiles ? { ownProjectFiles: true } : {}), ...(route.destinations ? { destinations: route.destinations } : {}), ...(route.cwd ? { cwd: route.cwd } : {}) });
          // Rule 63: an ordinary in-project file call runs with no card; the decision log records it.
          if (answer.decision === "allow" && route.why === "own-workspace") appendDecision(DATA_DIR, { threadId, tool: name === "apply_patch" ? "edit" : name, summary: name, decision: "auto-approved", source: "own-workspace" });
          return answer;
        }
        if (lostHookDeliveries.has(delivery)) { issue("deny", true); return { decision: "deny", reason: "Murage could not check this call" }; }
        const answer = await openHookAsk(route, delivery);
        if (lostHookDeliveries.has(delivery)) { issue("deny", true); return { decision: "deny", reason: "Murage could not check this call", onTransport: answer.onTransport }; }
        issue(answer.decision, true, { ...(route.command ? { command: route.command } : {}), ...(route.cwd ? { cwd: route.cwd } : {}), ...(route.destinations ? { destinations: route.destinations } : {}) });
        return answer;
      };
      /** Rule 67: Codex ran a call no allowing hook decision covers. The turn is stopped, the line is shown and carried to the next turn. */
      let incidentRaised = false;
      const incident = (command: string, repair = false) => {
        if (!repair && approvalDecision(threadId, "shell", {command}, true).verdict === "run") return;
        if (state.settled || incidentRaised) return;
        incidentRaised = true;
        const line = repair ? HOOK_CHECK_DENIED : tripwireLine(command);
        // the turn is refused with the line, and the process's proof is void: its next turn runs the Rule 68 handshake again
        refusal.refuse(line);
        proof?.void();
        incidentNotes.set(threadId, line);
        // GrokBuild case 19: the decision log names the tool, never the command (the live error and the next turn's line keep it)
        appendDecision(DATA_DIR, { threadId, tool: "shell", summary: "shell", decision: "auto-denied", source: "observed" });
        emit({ ...base(threadId, turnId), type: "runtime.error", message: line });
        // the interrupt is asked for first (the turn stops at once on a build that honours it), and the process goes with the turn
        void (async () => {
          if (codexThreadId && codexTurnId) await NotModelRequest("Codex initialization, thread setup, skills catalog, interrupt or permission reply; no turn/start is submitted", request("turn/interrupt", { threadId: codexThreadId, turnId: codexTurnId }, 3_000)).catch(claimRefusedInterrupt);
          await settle(false, "gate_incident");
        })();
      };
      /** CARDS-WAIT-CODEX-1013: the barrier for a model that ended its turn under an open card (a cell it yielded itself). The call dies
       *  with the turn, so the turn waits here for the owner, then goes on with the answer. Bounded by cards: a Stop with none ends. */
      const onStop = async (): Promise<HookStopAnswer> => {
        if (!checkHookCanon(hookGate?.canon, "V-C2", ENGINE)) return { decision: "block", reason: HOOK_CHECK_DENIED };
        if (asks.size === 0) return { decision: "end" };
        stopHolds++;
        try {
          while (asks.size > 0 && !stopRequested && !state.settled) await new Promise<void>((wake) => { askWaiters.add(wake); });
        } finally { stopHolds--; }
        if (stopRequested || state.settled) return { decision: "end" };
        resumedAtStop = true;
        return { decision: "block", reason: CARD_ANSWERED_NOTE };
      };
      if (hookGate?.canon) ownHookCanon(hookGate.canon, { engine: ENGINE, revoke: () => { refusal.refuse(HOOK_CHECK_DENIED); proof?.void(); }, stop: () => incident(HOOK_CHECK_DENIED, true) });
      if (hookGate) hookGeneration = hookGate.arm({ releaseBinding: turn.releaseBinding ?? null, token: hookToken,
        // CX5: a refused hook-socket write claims the turn first (G0-HK runs this before the transport receipt); the composite also waits for the socket's close.
        onFencedRefusal: (error, socket) => { const R = claimFenced(error, 'hook.socket.codex'); if (R) closeFenced(R, () => socketClosed(socket)); },
        onSession: () => { if (!checkHookCanon(hookGate?.canon, "V-C2", ENGINE)) return false; sessionSeen?.(); }, onPreTool, onRefused: id => { hookRefused.add(id); }, onStop, onDeliveryLost: delivery => {
        lostHookDeliveries.add(delivery);
        void pendingHookDeliveries.get(delivery)?.("deny", "Murage could not check this call", "system");
        hookTable.record({ toolUseId: typeof delivery.tool_use_id === "string" ? delivery.tool_use_id : "", decision: "deny", final: true });
      } });
      const handleServerRequestBody = async (msg: any, cancelNativeRequest: () => Promise<boolean>) => {
        if (postureBarrier.changing) {
          const requestTurn = msg.params?.turnId ?? codexTurnId;
          try { await postureBarrier.wait(); } catch { void cancelNativeRequest(); return; }
          if (requestTurn !== codexTurnId) { void cancelNativeRequest(); return; }
        }
        if (refusal.refused || stopRequested) { void cancelNativeRequest(); return; }
        const method = msg.method as string;
        const params = msg.params ?? {};
        const legacy = method === "execCommandApproval" || method === "applyPatchApproval";
        const isMcpElicitation =
          method === "mcpServer/elicitation/request" &&
          params?._meta?.codex_approval_kind === "mcp_tool_call";
        const isUserInput = method === "item/tool/requestUserInput";
        // Any other MCP elicitation is a form asking the OWNER for input, not
        // a tool approval: the MCP server's message and schema become a
        // question card (0.1.52 ASK3), answered with the MCP result shape
        // `{action:"accept", content}` / `decline` / `cancel`. It used to
        // fall through as "shell" — auto-accepted in fullAuto and by the
        // harness's auto mode, with a {decision} reply that is not even the
        // elicitation result shape.
        const isFormElicitation = method === "mcpServer/elicitation/request" && !isMcpElicitation;
        const isQuestion = isUserInput || isFormElicitation;
        // Rule 12: the tool is named by a structured field, never by the
        // message prose. None present: `mcp__<server>__` with an empty tool
        // part, which resolves unproven. No "mcp" or "tool" stand-in.
        const structuredTool = isMcpElicitation && typeof params?._meta?.tool_name === "string" && params._meta.tool_name !== ""
          ? (params._meta.tool_name as string)
          : undefined;
        const mcpCallName = `mcp__${typeof params.serverName === "string" ? params.serverName : ""}__${structuredTool ?? ""}`;
        const tool =
          isMcpElicitation
            ? (structuredTool ?? mcpCallName)
            : isFormElicitation
            ? "elicitation"
            : method === "item/fileChange/requestApproval" || method === "applyPatchApproval"
            ? "edit"
            : isUserInput
              ? "request_user_input"
              : "shell";
        // A call that came through the hook and then arrives again on the approval path is answered with the hook's decision, by
        // tool_use_id (item id): one card, never two. A hook allow that judged nothing here (a custom or external MCP mount) is not final.
        const approvalItem = String(params.itemId ?? params.callId ?? params.call_id ?? "");
        let issuedHere = !isQuestion && approvalItem ? hookTable.get(approvalItem) : undefined;
        // Codex 0.177.3 sends no item id on its second ask. Only a unique live call can answer it once.
        if (isMcpElicitation && (params.serverName === "murage_connectors" || issuedHere?.name?.startsWith("mcp__murage_connectors__"))) {
          issuedHere = undefined;
          const input = params._meta.tool_params;
          if (structuredTool && input && typeof input === "object" && !Array.isArray(input) &&
              params.threadId === codexThreadId && params.turnId === codexTurnId && params.mode === "form") {
            for (const [id, call] of connectorCalls) {
              const entry = hookTable.get(id);
              if (call.state === "approved" || entry?.turnId !== codexTurnId || entry?.name !== mcpCallName ||
                  !isDeepStrictEqual(call.input, input)) continue;
              if (issuedHere || call.state === "answered" || (approvalItem && id !== approvalItem)) { issuedHere = undefined; break; }
              issuedHere = entry;
            }
            if (issuedHere) connectorCalls.get(issuedHere.toolUseId)!.state = "answered";
          }
        }
        if (issuedHere?.final) {
          let accept = issuedHere.decision === "allow";
          if(accept&&(turn.permissionNow?.()??turn).noLimits===true){
            const requestId=hookReleases.get(issuedHere.toolUseId);
            const replay=tool==='edit'?{tool:'edit',input:{fileChanges:params.fileChanges??fileChangeItems.get(approvalItem),cwd:typeof params.cwd==='string'?params.cwd:botFolderOrThrow(turn)}}:tool==='shell'?{tool:'shell',input:{command:params.command,cwd:typeof params.cwd==='string'?params.cwd:botFolderOrThrow(turn)}}: {tool:mcpCallName,input:params?._meta?.tool_params};
            if(!requestId)return NotModelRequest("Codex replies to an outstanding hook permission RPC with a fixed decline.", send({jsonrpc:"2.0",id:msg.id,result:isMcpElicitation?{action:"decline"}:{decision:legacy?"denied":"decline"}}));
            if(!releaseAllowed(requestId,undefined,replay)){
              if(!nativeReleaseHeld({threadId,turnId,requestId,providerInstanceId:instanceId}))return NotModelRequest("Codex replies to an outstanding hook permission RPC with a fixed decline.", send({jsonrpc:'2.0',id:msg.id,result:isMcpElicitation?{action:'decline'}:{decision:legacy?'denied':'decline'}}));
              // The successful hook is already closed. Keep this actual native
              // RPC waiting on the refreshed card, using a fresh receipt epoch.
              if(!answerTransport.reopen(threadId,requestId))return false;
              const slot:NativeAskSlot={closed:false};
              asks.set(requestId,(behavior,_message,source='user',_answers,extra,mode=source==='user'?'answer':'retire')=>{
                const frame={jsonrpc:'2.0',id:msg.id,result:isMcpElicitation?{action:behavior==='allow'?'accept':'decline',...(behavior==='allow'?{content:{}}:{})}:{decision:behavior==='allow'?(legacy?'approved':'accept'):legacy?'denied':'decline'}};
                return deliverNative(slot,mode,JSON.stringify(frame),()=>mode === "retire" && stopRequested ? cancelNativeRequest() : NotModelRequest("Codex resolves a refreshed hook permission verdict on its outstanding RPC.", send(frame)),()=>child.stdin.writable&&!child.stdin.destroyed,accepted=>{
                  asks.delete(requestId);askClosed();answerTransport.confirm(threadId,requestId,Promise.resolve(accepted));
                  emit({...base(threadId,turnId),type:'request.resolved',requestId,behavior:accepted?behavior:'deny',source:accepted?source:'unavailable'});
                },()=>behavior!=='allow'||releaseAllowed(requestId,extra?.updatedInput,replay),undefined,e=>{const R=claimFenced(e,'codex.ask.reopened',msg);return R?closeFenced(R,cancelNativeRequest):undefined;});
              });
              return false;
            }
          }
          return NotModelRequest("Codex initialization, thread setup, skills catalog, interrupt or permission reply; no turn/start is submitted", send({
            jsonrpc: "2.0",
            id: msg.id,
            result: isMcpElicitation
              ? { action: accept ? "accept" : "decline", ...(accept ? { content: {} } : {}) }
              : { decision: accept ? (legacy ? "approved" : "accept") : legacy ? "denied" : "decline" },
          }));
        }
        if (autoAccept() && !isQuestion) {
          return NotModelRequest("Codex permission reply; no turn/start", send({
            jsonrpc: "2.0",
            id: msg.id,
            result: isMcpElicitation
              ? { action: "accept", content: {} }
              : { decision: legacy ? "approved" : "accept" },
          }));
        }
        // Engine-controlled input becomes a card only once it is bounded and
        // well formed. A question the owner cannot be shown is answered at
        // once with the engine's own honest no-answer, and the owner sees why.
        let questions: QuestionSpec[] | undefined;
        if (isQuestion) {
          const normalized = isUserInput
            ? fromCodex(params)
            : params?.mode === "url"
              ? { ok: false as const, error: "Codex forwarded a URL elicitation, which Murage does not open on the owner's behalf" }
              : fromElicitationForm(params.message, params.requestedSchema);
          if (!normalized.ok) {
            emit({
              ...base(threadId, turnId),
              type: "runtime.error",
              message: `${ENGINE} asked a question Murage could not show (${normalized.error}); it was told nobody answered`,
            });
            return NotModelRequest("Codex initialization, thread setup, skills catalog, interrupt or permission reply; no turn/start is submitted", send({
              jsonrpc: "2.0",
              id: msg.id,
              result: isUserInput ? { answers: {} } : { action: "cancel" },
            }));
          }
          questions = normalized.questions;
        }
        const shellOrEdit = method === "execCommandApproval" || method === "applyPatchApproval" ||
          method === "item/commandExecution/requestApproval" || method === "item/fileChange/requestApproval";
        const otherMcpServer = isMcpElicitation && typeof params.serverName === "string" && params.serverName !== "" && params.serverName !== "computer";
        // An ask that names no server, or a method this does not know, stays
        // a computer action: a name it cannot read is never widened.
        const computerAsk = controlsHost && !shellOrEdit && !otherMcpServer;
        const requestId = newId();
        // F12: the environment the call runs in, from the delivery's own cwd; the ask opens once the check has answered.
        const approvalCwd = typeof params.cwd === "string" && params.cwd ? params.cwd : botFolderOrThrow(turn);
        const execEnvP = tool === "shell" && !questions ? execEnvNow(threadId, shellForm, handed, approvalCwd).catch(() => undefined) : undefined;
        // NOLIMITS-CODEX-EDIT: a native file change files the call the hook's apply_patch ask files, read from the changes the
        // request carries (an older Codex) or the fileChange item Codex announced just before it.
        const nativeEdit = tool === "edit" && !questions
          ? codexNativeEditCall(params, params.fileChanges ?? fileChangeItems.get(approvalItem), { project: botFolderOrThrow(turn), cwd: approvalCwd })
          : undefined;
        // F5: which field the Rule 55 contract needed and the wire lacked.
        const inputMissing: string | undefined = questions
          ? undefined
          : isMcpElicitation
            ? params?._meta?.tool_params === undefined ? "_meta.tool_params" : undefined
            : tool === "shell"
              ? Array.isArray(params.command) || typeof params.command === "string" ? undefined : "command"
              : nativeEdit?.inputMissing;
        // The headline is the real target (the command, the files); the
        // model's own `reason` rides apart and is labelled on the card. It
        // used to win whenever the command was an argv array (legacy
        // execCommandApproval) or the request named no command (edits).
        const target = questions || isMcpElicitation
          ? undefined
          : codexApprovalText(method, params, tool, fileChangePaths.get(String(params.itemId ?? "")));
        const summary = questions
          ? questions[0]!.question
          : isMcpElicitation && typeof params.message === "string"
            ? params.message
            : target?.summary ?? tool;
        // the first question's labels keep voice and older clients working
        const choices = questions ? questions[0]!.options.map((option) => option.label) : undefined;
        const actualNativeInput=isMcpElicitation?params?._meta?.tool_params:tool==='edit'?nativeEdit?.toolCall?.input:{command:params.command,...(typeof params.cwd==='string'?{cwd:params.cwd}:{})};
        const slot: NativeAskSlot = { closed: false };
        const finish: AskFinish = (behavior, _message, source = "user", answers, _extra, mode = source === 'user' ? 'answer' : 'retire') => {
          behavior = refusal.verdict(behavior);
          const answered = questions && behavior === 'answer' && answers?.length ? answers : null;
          const frame = { jsonrpc: '2.0', id: msg.id, result: questions
            ? isUserInput
              ? { answers: answered ? toCodexAnswers(questions, answered) : codexNoAnswers(questions) }
              : answered ? { action: 'accept', content: toElicitationContent(params.requestedSchema, questions, answered) }
                : { action: source === 'user' ? 'decline' : 'cancel' }
            : isMcpElicitation ? { action: behavior === 'allow' ? 'accept' : 'decline', ...(behavior === 'allow' ? { content: {} } : {}) }
              : { decision: behavior === 'allow' ? (legacy ? 'approved' : 'accept') : legacy ? 'denied' : 'decline' } };
          // A stopped request retires locally without using its revoked answer binding.
          return deliverNative(slot, mode, JSON.stringify(frame), () => mode === "retire" && stopRequested ? cancelNativeRequest() : registerBusyloopRequestSite(fluxRouteFor(requestUrl), send(frame)),
            () => !child.stdin.destroyed && child.stdin.writable, accepted => {
              asks.delete(requestId); askClosed(); timer?.clear();
              answerTransport.confirm(threadId, requestId, Promise.resolve(accepted));
              emit({ ...base(threadId, turnId), type: 'request.resolved', requestId,
                behavior: accepted ? questions ? answered ? 'answer' : 'deny' : behavior : 'deny',
                source: accepted || stopRequested && source === 'system' ? source : 'unavailable' });
            },()=>behavior!=='allow'||releaseAllowed(requestId,actualNativeInput),undefined,e=>{const R=claimFenced(e,'codex.ask.answer',msg);return R?closeFenced(R,cancelNativeRequest):undefined;});
        };
        // A card waits until answered or the turn stops. Only a question on a
        // turn nobody is at takes the 30 minute note (contracts: unattendedAskNote).
        // awake time (1.0.10 C3): a sleep with the question card open does not count toward its deadline
        const timer = !questions || !turn.unattendedAskNote ? undefined : wakeAwareTimeout(
          () => finish("deny", undefined, "timeout"),
          QUESTION_TIMEOUT_MS,
        );
        asks.set(requestId, finish);
        const openCard = (execEnv?: ExecEnv) => emit({
          ...base(threadId, turnId),
          type: "request.opened",
          executionCwd: turn.cwd,
          requestId,
          // X3 P1: the item id this call's completion carries
          ...(approvalItem ? { itemId: approvalItem } : {}),
          toolEngine: "codex" as const,
          ...(mcpMountRecords ? { mcpMounts: mcpMountRecords } : {}),
          ...(inputMissing ? { toolInputMissing: inputMissing } : {}),
          ...(commandShell ? { commandShell } : {}),
          ...(execEnv ? { execEnv } : {}),
          requestType: questions ? "question" : "permission",
          // 1.0.19 A3: the approval names its item; that item's mark is the call's own
          ...(!questions && typeof params?.itemId === "string" && params.itemId ? { callKey: params.itemId, callId: params.itemId } : {}),
          tool,
          summary,
          ...(target?.reason ? { reason: target.reason } : {}),
          // an MCP tool's own arguments, so the card shows more than the question
          ...(isMcpElicitation && boundedToolInput(params?._meta?.tool_params) ? { toolInput: boundedToolInput(params._meta.tool_params) } : {}),
          choices,
          ...(questions ? { questions } : {}),
          approvalScope: computerAsk ? "local-computer" : undefined,
          // the engine's own call, for the stop line: a command with the
          // folder Codex runs it in, or the MCP tool with its arguments
          // F5: a field the contract needs that is absent is never replaced
          // (no `?? {}`, no `?? summary`); the input is left out.
          ...(questions ? {} : isMcpElicitation
            ? { toolCall: inputMissing ? ({ name: mcpCallName } as { name: string; input: unknown }) : { name: mcpCallName, input: params._meta.tool_params } }
            : tool === "shell"
              ? { toolCall: inputMissing ? ({ name: "shell" } as { name: string; input: unknown }) : { name: "shell", input: { command: params.command, ...(typeof params.cwd === "string" ? { cwd: params.cwd } : {}) } } }
              : nativeEdit?.toolCall ? { toolCall: nativeEdit.toolCall, filePaths: nativeEdit.filePaths, ...(nativeEdit.localHold ? { localHold: nativeEdit.localHold } : {}) } : {}),
        });
        // F12: a shell call's environment is checked once per (generation, shell, cwd, map) when its card opens; any other call reports the handed map.
        if (execEnvP) void execEnvP.then((execEnv) => { if (asks.has(requestId)) openCard(execEnv); });
        else openCard(questions ? undefined : execEnvHanded(handed, approvalCwd, shellForm));
      };

      const noteHelperState = (id: string, status: unknown, label?: string, message?: unknown) => {
        if (!helpers.tracker.has(id)) helperReads.spawn(id);
        emitSubtask(helpers.tracker.start(id, label ?? "Helper"));
        if (status === "pendingInit" || status === "running") {
          if (helpers.tracker.isOpen(id)) helpers.open.add(id);
          emitSubtask(helpers.tracker.progress(id, { toolCount: helpers.tools.get(id) ?? 0, activity: message }));
        } else if (status === "completed" || status === "errored" || status === "interrupted" || status === "shutdown" || status === "notFound") {
          helperReads.finish(id, status === 'completed');
          helpers.open.delete(id);
          emitSubtask(helpers.tracker.end(id, status === "interrupted" || status === "shutdown" ? "stopped" : status === "completed", undefined, message));
        }
      };
      const noteCollabItem = (item: any) => {
        if (item?.type !== "collabAgentToolCall") return;
        const label = typeof item.prompt === "string" ? item.prompt : undefined;
        if (item.tool === "spawnAgent" && Array.isArray(item.receiverThreadIds)) {
          for (const id of item.receiverThreadIds) if (typeof id === "string") noteHelperState(id, "running", label);
        }
        for (const [id, st] of Object.entries(item.agentsStates ?? {})) noteHelperState(id, (st as any)?.status, label, (st as any)?.message);
        settleHeld();
      };
      /** Settle a held turn: every helper is done and the parent did not
       * start a reply to them within the grace. */
      const settleHeld = () => {
        if (!helpers.holding || state.settled || helpers.open.size > 0) return;
        // CARDS-WAIT-CODEX-1013: a card waits for the owner, whoever asked (askClosed comes back here)
        if (asks.size > 0 || stopHolds > 0 || resumedAtStop) return;
        if (helpers.woken) return; // The woken parent still owns its answer and terminal.
        if (helpers.grace) return;
        helpers.grace = setTimeout(() => { helpers.grace = undefined; if (helpers.open.size === 0 && !helpers.woken && asks.size === 0 && stopHolds === 0 && !resumedAtStop) void settle(true, null); }, HELPER_WAKE_GRACE_MS);
        helpers.grace.unref?.();
      };
      const holdForHelpers = () => {
        if (!helpers.holding) {
          helpers.holding = true;
          const armCap = () => { helpers.cap = setTimeout(() => {
            if (state.settled) return;
            // CARDS-WAIT-CODEX-1013: a card waits for the owner, whoever asked; the cap comes round again.
            if ((asks.size > 0 || humanWaitOpen(threadId)) && !stopRequested) { armCap(); return; }
            // a Stop already in: no cap note, the turn ends as that Stop (STOP1)
            if (stopRequested) { void settle(true, "cancelled"); return; }
            const note = backgroundCapNote(backgroundWaitCapMs());
            emit({ ...base(threadId, turnId), type: "content.delta", streamKind: "assistant_text", delta: note });
            emit({ ...base(threadId, turnId), type: "item.completed", itemType: "assistant_text", origin: "murage", text: note });
            void settle(true, "background_wait_cap");
          }, backgroundWaitCapMs());
          helpers.cap.unref?.(); };
          armCap();
        }
        helpers.woken = false;
        settleHeld();
      };

      const handleNotification = (msg: any) => {
        // After a tripwire incident nothing more of this turn is taken up: the interrupt is on its way and the turn ends as stopped.
        if (incidentRaised) return;
        const p = msg.params ?? {};
        // A helper's own thread: progress and its end are the helper's, never the turn's.
        if (typeof p.threadId === "string" && p.threadId !== codexThreadId && helpers.tracker.has(p.threadId)) {
          // NOLIMITS v1 V8 + F7: a helper's own thread is not seen in full; any of its notifications marks the parent turn, settled or not
          const lifecycle = msg.method === 'turn/started' || msg.method === 'turn/completed';
          markTurnOutside(threadId, "helper", undefined, undefined, 'codex-helper-rail', lifecycle);
          if (!lifecycle) helperReads.read();
          // v1 V4 (b): a helper can write where no rule names; its turn spans every root
          spanTurn(threadId);
          if (state.settled) return;
          if (msg.method === "turn/started" && typeof p.turn?.id === "string") helpers.turns.set(p.threadId, p.turn.id);
          if (["item/started", "item/completed"].includes(msg.method) && ["commandExecution", "mcpToolCall", "fileChange", "webSearch"].includes(p.item?.type)) {
            const ok = checkHookCanon(hookGate?.canon, "V-C3", ENGINE);
            if (msg.method === "item/completed") checkAllHookCanon("V-C3");
            if (!ok) { incident(HOOK_CHECK_DENIED, true); return; }
          }
          if (hookGate && msg.method === "item/started" && ["commandExecution", "fileChange", "mcpToolCall"].includes(p.item?.type)) {
            const matched = hookTable.match(p.item, typeof p.turnId === "string" ? p.turnId : undefined);
            if (refusal.refused || !refusal.hookLive || !matched.ok) {
              incident(matched.ok ? String(p.item.command ?? p.item.tool ?? p.item.type) : matched.command);
              return;
            }
          }
          if (msg.method === "item/started" && ["commandExecution", "mcpToolCall", "fileChange", "webSearch"].includes(p.item?.type)) {
            const count = (helpers.tools.get(p.threadId) ?? 0) + 1;
            helpers.tools.set(p.threadId, count);
            emitSubtask(helpers.tracker.progress(p.threadId, { toolCount: count }));
          } else if (msg.method === "turn/completed") {
            helpers.turns.delete(p.threadId);
            if (!Array.isArray(p.turn?.items)) helperReads.unknown();
            else if (p.turn.items.some((item: any) => !['agentMessage', 'reasoning'].includes(item?.type))) helperReads.read();
            helperReads.finish(p.threadId, p.turn?.status === 'completed');
            helpers.open.delete(p.threadId);
            emitSubtask(helpers.tracker.end(p.threadId, p.turn?.status === "interrupted" ? "stopped" : p.turn?.status === "completed"));
            settleHeld();
          }
          return;
        }
        // While held, the parent answering its helpers is a new turn of the same thread: adopt it.
        if (helpers.holding && !state.settled && msg.method === "turn/started" && p.threadId === codexThreadId && typeof p.turn?.id === "string") {
          codexTurnId = p.turn.id;
          helpers.woken = true;
          if (helpers.grace) { clearTimeout(helpers.grace); helpers.grace = undefined; }
          return;
        }
        // Server requests are dispatched separately and retain approval
        // handling, including requests from helpers. Only unscoped errors
        // are connection diagnostics; scoped errors belong to their turn.
        const connectionError = msg.method === "error" && p.threadId === undefined && p.turnId === undefined;
        if (!connectionError) {
          const scopedMethods = [
            "item/agentMessage/delta", "item/reasoning/textDelta", "item/reasoning/summaryTextDelta",
            "item/started", "item/completed", "thread/tokenUsage/updated", "turn/completed", "error", "hook/started",
          ];
          if (!scopedMethods.includes(msg.method)) return;
          const eventTurnId = msg.method === "turn/completed" ? p.turn?.id : p.turnId;
          if (!codexThreadId || p.threadId !== codexThreadId || typeof eventTurnId !== "string" || !eventTurnId) return;
          if (msg.method === "hook/started" && p.run?.eventName !== "sessionStart") return;
          if (codexTurnId ? eventTurnId === codexTurnId : awaitingTurnStart) workSeen ||= msg.method !== "hook/started" && msg.method !== "error" && msg.method !== "turn/completed" && p.item?.type !== "userMessage";
          if (!codexTurnId && awaitingTurnStart && adoptFirstTurn) {
            codexTurnId = eventTurnId;
            awaitingTurnStart = false;
          }
          if (!codexTurnId) {
            if (!awaitingTurnStart) return;
            // Ordering is not promised by the protocol. Retain the identified
            // candidates until the ACK establishes the parent. MAIN-RULING
            // cause22-no-transport-caps (1.0.21): no count or size cap on them.
            earlyNotifications.push(msg);
            if (CODEX_ACTING_ITEM_TYPES.has(p.item?.type)) earlyToolActivity = true;
            return;
          }
          if (eventTurnId !== codexTurnId) return;
          if (msg.method !== "thread/tokenUsage/updated" && msg.method !== "error") startHookClock?.();
        }
        switch (msg.method) {
          // token-level chat text; the item/completed frame follows with the
          // whole message, so its delta is only a fallback when none streamed
          case "item/agentMessage/delta": {
            const delta = typeof p.delta === "string" ? p.delta : "";
            if (delta) {
              noteFirstToken();
              state.sawStreamDelta = true;
              state.openText += delta;
              emit({ ...base(threadId, turnId), type: "content.delta", streamKind: "assistant_text", delta });
            }
            break;
          }
          case "item/reasoning/textDelta":
          case "item/reasoning/summaryTextDelta": {
            const delta = typeof p.delta === "string" ? p.delta : "";
            if (delta) emit({ ...base(threadId, turnId), type: "content.delta", streamKind: "reasoning_text", delta });
            break;
          }
          case "item/started": {
            if (["commandExecution", "mcpToolCall", "fileChange", "webSearch"].includes(p.item?.type) && !checkHookCanon(hookGate?.canon, "V-C3", ENGINE)) { incident(HOOK_CHECK_DENIED, true); return; }
            refusal.noteStarted();
            const item = p.item ?? {};
            noteCollabItem(item);
            let projectAddition: "output" | "other" | undefined;
            // Rule 67: a call Codex STARTED is matched against what the hook answered; a gated turn only.
            if (hookGate && ["commandExecution", "fileChange", "mcpToolCall"].includes(item.type)) {
              // Rule 68c: a call that starts before the hook is proven ran without the gate, whatever the table holds
              const matched = hookTable.match(item, codexTurnId ?? undefined);
              // and a call that starts after the turn was refused is an incident too
              if (refusal.refused || !refusal.hookLive) { incident(matched.ok ? String(item.command ?? item.tool ?? item.type) : matched.command); break; }
              if (!matched.ok) { incident(matched.command); break; }
              if (item.type === "fileChange" && matched.entry.ownProjectFiles) {
                const fresh = matched.entry.newProjectFiles;
                delete matched.entry.newProjectFiles;
                delete matched.entry.ownProjectFiles;
                const kindOf = (change: any) => change.kind?.type ?? change.kind;
                // Only known data outputs qualify. A new module or loader setting can change a reviewed script.
                const root = botFolderOrThrow(turn);
                const files = matched.entry.destinations ?? [];
                const output = files.length > 0 && files.every(path => routineOutputFile(relative(root, path).split(sep).join("/")));
                if (output && item.changes.every((change: any) => ["add", "update"].includes(kindOf(change)) && !change.kind?.move_path)) {
                  projectAddition = "output";
                  if (item.id) routineOutputItems.set(String(item.id), files);
                } else if (fresh && item.changes.every((change: any) => kindOf(change) === "add")) projectAddition = "other";
              }
              const call = connectorCalls.get(item.id);
              if (call?.state === "approved" && item.type === "mcpToolCall" && item.server === "murage_connectors" &&
                  matched.entry.name === `mcp__murage_connectors__${item.tool}` && isDeepStrictEqual(call.input, item.arguments)) {
                call.state = "started";
              }
            }
            const title =
              item.type === "commandExecution"
                ? String(item.command ?? "shell")
                : item.type === "fileChange"
                  ? "edit"
                  : item.type === "mcpToolCall"
                    ? (item.tool ?? item.name ?? "mcp")
                    : item.type === "webSearch"
                      ? "web_search"
                      : null;
            if (item.type === "fileChange" && item.id && Array.isArray(item.changes)) {
              const paths = item.changes.map((c: any) => (typeof c?.path === "string" ? c.path : "")).filter(Boolean);
              if (paths.length) fileChangePaths.set(String(item.id), paths);
              fileChangeItems.set(String(item.id), item.changes);
            }
            // 1.0.19 A4 / A6 / 4.3: the shell's command and folder, the edit's changes, the MCP tool with its server, and the
            // item id as the call's key (its approval names the same item)
            // for the step's own detail: the protocol's item, never the words the row is titled with
            stepCalled({ threadId, turnId, itemId: item.id }, item.type === "commandExecution" ? { tool: "shell", input: { command: item.command, cwd: item.cwd } }
              : item.type === "fileChange" ? { tool: "edit", input: { changes: item.changes } }
                : item.type === "webSearch" ? { tool: "web_search", input: item.action ?? (typeof item.query === "string" ? { query: item.query } : item.arguments) }
                  : item.type === "mcpToolCall" && typeof item.server === "string" && item.server ? { tool: `${item.server}__${item.tool ?? item.name}`, input: item.arguments } : undefined);
            if (title) emit({
              ...base(threadId, turnId), type: "item.started", itemType: "tool", origin: "engine", itemId: item.id, title,
              toolIdentity: item.type === "commandExecution" ? { name: "shell" }
                : item.type === "mcpToolCall" && typeof item.server === "string" && item.server ? { namespace: item.server, name: String(title) }
                  : { name: title },
              input: item.type === "commandExecution" ? { command: item.command, ...(typeof item.cwd === "string" ? { cwd: item.cwd } : {}) }
                : item.type === "fileChange" ? { changes: item.changes }
                  : item.type === "webSearch" ? item.action ?? (typeof item.query === "string" ? { query: item.query } : item.arguments)
                    : item.arguments,
              ...(projectAddition ? { projectAddition } : {}),
              ...((kind) => kind ? { stepKind: kind } : {})(codexStepKind(item)),
              ...(typeof item.id === "string" && item.id ? { callKey: item.id, callId: item.id } : {}),
            });
            break;
          }
          case "item/completed": {
            connectorCalls.delete(p.item?.id);
            postureBarrier.boundary();
            if (["commandExecution", "mcpToolCall", "fileChange", "webSearch"].includes(p.item?.type)) {
              const ok = checkHookCanon(hookGate?.canon, "V-C3", ENGINE);
              checkAllHookCanon("V-C3");
              if (!ok) { incident(HOOK_CHECK_DENIED, true); return; }
            }
            const item = p.item ?? {};
            noteCollabItem(item);
            const outputs = routineOutputItems.get(String(item.id));
            if (outputs && routineOutputItems.delete(String(item.id)) && item.status !== "failed" && item.status !== "declined") {
              for (const path of outputs) noteRoutineOutput(threadId, path);
            }
            if (item.type === "exitedReviewMode") {
              // A /review turn's findings arrive as the review item, not as
              // an agent message; they are this turn's answer.
              const review = typeof item.review === "string" ? item.review : "";
              if (review.trim()) {
                state.lastText = review;
                emit({ ...base(threadId, turnId), type: "content.delta", streamKind: "assistant_text", delta: review });
                emit({ ...base(threadId, turnId), type: "item.completed", itemType: "assistant_text", origin: "engine", text: review });
              }
            } else if (item.type === "contextCompaction") {
              // /compact: the only visible trace is a finished step.
              markCompacted(threadId);
              emit({ ...base(threadId, turnId), type: "item.started", itemType: "tool", origin: "murage", itemId: item.id, title: "compact" });
              emit({ ...base(threadId, turnId), type: "item.completed", itemType: "tool", itemId: item.id, ok: true });
            } else if (item.type === "agentMessage") {
              if (item.text?.trim()) {
                state.lastText = item.text;
                if (!state.sawStreamDelta) {
                  noteFirstToken();
                  emit({ ...base(threadId, turnId), type: "content.delta", streamKind: "assistant_text", delta: item.text });
                }
                state.sawStreamDelta = false;
                state.openText = "";
                emit({ ...base(threadId, turnId), type: "item.completed", itemType: "assistant_text", origin: "engine", text: item.text });
              }
              // QW Q3 (173): Codex asked and keeps working. The server shows the question card; no ask is open here,
              // so the answer is the owner's next message (queued: Codex cannot be steered).
              const asyncQuestions = fromCodexAsync(item);
              if (asyncQuestions) emit({ ...base(threadId, turnId), type: "question.async", questions: asyncQuestions });
            } else if (item.type === "imageGeneration" && item.status !== "failed") {
              // Current Codex app-server returns the generated raster as
              // base64 `result` and may also expose a local `savedPath`. Use
              // the bytes, never the provider-owned path: the harness will
              // validate them and copy them into its private attachment
              // store, and a path we did not write is not ours to read.
              if (typeof item.result === "string" && item.result.trim()) {
                emit({
                  ...base(threadId, turnId),
                  type: "item.completed",
                  itemType: "assistant_image",
                  itemId: item.id,
                  data: item.result,
                  alt: typeof item.revisedPrompt === "string" ? item.revisedPrompt : undefined,
                });
              }
            } else if (["commandExecution", "fileChange", "mcpToolCall", "webSearch"].includes(item.type)) {
              const sandboxSetup = item.type === "commandExecution" && item.status === "failed" ? windowsSandboxSetupFailure(item.aggregatedOutput) : null;
              if (sandboxSetup && !state.sandboxSetupNamed) {
                state.sandboxSetupNamed = true;
                console.warn(`codex windows setup failed thread=${threadId} code=${sandboxSetup}`);
                emit({ ...base(threadId, turnId), type: "runtime.error", message: windowsSandboxSetupLine() });
              }
              // "declined" is Codex's own word for a call that got a no and did not run
              const hookSaidNo = hookRefused.delete(String(item.id));
              item.denied = hookSaidNo || item.status === "declined" ? true : undefined;
              // what a command printed goes to its step's detail alone: no event has it
              stepReturned({ threadId, turnId, itemId: item.id }, item.type === "commandExecution" ? item.aggregatedOutput : item.result);
              emit({
                ...base(threadId, turnId),
                type: "item.completed",
                itemType: "tool",
                itemId: item.id,
                ok: item.status !== "failed" && item.status !== "declined" && (item.type !== "commandExecution" || typeof item.exitCode !== "number" || item.exitCode === 0),
                result: item.type === "commandExecution" ? { exitCode: item.exitCode } : item.result,
                ...((kind) => kind ? { stepKind: kind } : {})(codexStepKind(item)),
                // a declined call never ran
                ...(hookSaidNo ? { refused: "murage" as const } : item.status === "declined" ? { refused: "unknown" as const } : {}),
                denied: item.denied,
              });
              // `imageGeneration` above was the only raster this driver kept.
              // An MCP tool's own image came back inside `result` and was read
              // for nothing but the ok flag. Qualify the tool with its server
              // so Murage's own screen surfaces keep the preview path they
              // already have instead of becoming files.
              if (item.type === "mcpToolCall") {
                const tool = typeof item.tool === "string" ? item.tool : typeof item.name === "string" ? item.name : undefined;
                const qualified = tool && typeof item.server === "string" ? `${item.server}__${tool}` : tool;
                for (const image of extractMcpImages(item.result, qualified)) {
                  emit({ ...base(threadId, turnId), type: "item.completed", itemType: "assistant_image", data: image.data, alt: qualified });
                }
              }
            } else if (item.type === "reasoning") {
              emit({ ...base(threadId, turnId), type: "item.updated", itemType: "reasoning", tokens: null });
            }
            break;
          }
          case "thread/tokenUsage/updated": {
            // `last` is the most recent turn when the server sends it;
            // `total` is the thread so far — a fresh app-server per turn
            // makes that this turn's figure too
            const turnUsage = p.tokenUsage?.last;
            // codex's inputTokens already includes cachedInputTokens; the
            // cached share is carried alongside so the UI can say how much
            // of a turn was context re-read rather than new text
            if (turnUsage) {
              state.usage = {
                input: turnUsage.inputTokens ?? 0,
                output: turnUsage.outputTokens ?? 0,
                ...(typeof turnUsage.cachedInputTokens === "number"
                  ? { cachedInput: turnUsage.cachedInputTokens }
                  : {}),
              };
            }
            const t = p.tokenUsage?.total;
            if (t) {
              state.total = { input: t.inputTokens ?? 0, output: t.outputTokens ?? 0, cachedInput: t.cachedInputTokens ?? 0 };
              if (!turnUsage) {
                const total = state.total;
                state.usage = baseline && total.input >= baseline.input && total.output >= baseline.output && total.cachedInput >= baseline.cachedInput
                  ? { input: total.input - baseline.input, output: total.output - baseline.output, cachedInput: total.cachedInput - baseline.cachedInput }
                  : undefined;
              }
              emit({
                ...base(threadId, turnId),
                type: "thread.token-usage.updated",
                input: t.inputTokens ?? 0,
                output: t.outputTokens ?? 0,
                ...(typeof t.cachedInputTokens === "number"
                  ? { cachedInput: t.cachedInputTokens }
                  : {}),
              });
            }
            break;
          }
          case "turn/completed": {
            connectorCalls.clear();
            if (switchingPosture) break;
            if (waitingPostureBoundary) { postureBarrier.boundary(); break; }
            const t = p.turn ?? {};
            resumedAtStop = false;
            // a refused request's cancel frame can make the engine end its turn before the stop lands: that end is the refusal, not a clean end
            if (turnOwner.fenced) { void settle(false, "memory-refused"); break; }
            // STOP1: an end Codex reports after the person's Stop (a clean end the Stop's own deny let it reach, an
            // interrupted or failed end while it dies) is that Stop: no error card, and settle ends it as cancelled.
            if (stopRequested) { void settle(true, "cancelled"); break; }
            const providerError = t.status === "failed" ? cliFluxBudget(registerBusyloopPayloadSite("classify", t.error), budgetRoute) : undefined;
            const failureMessage = typeof t.error?.message === "string" ? providerLine(t.error.message) : providerError?.fluxDecision ? gatewayBusyLine("Flux", providerError.fluxDecision.reason === "other" ? "busy" : providerError.fluxDecision.reason) : providerError ? "This Flux key has reached its budget." : undefined;
            const refusal = failureMessage ?? lastProviderError;
            const signIn = t.status === "failed" && loginRefused(refusal);
            const limited = t.status === "failed" && !signIn && !providerError && !turnOwner.fenced && answerLimit(refusal);
            if (limited && answerRetries < 2) {
              if (!retryingAnswers) void retryAnswers();
              break;
            }
            const terminalMessage = signIn ? "auth_required" : limited ? refusal : failureMessage;
            if (signIn) {
              emit({ ...base(threadId, turnId), type: "runtime.error", ...CODEX_SIGN_IN, message: codexSignInWords(refusal!), ...(CODEX_401.test(refusal!) ? { httpStatus: 401 } : {}), ...(workSeen && { workSeen: true as const }) });
            } else if (t.status === "failed" && terminalMessage && (limited || terminalMessage !== lastProviderError || (providerError && !reportedBudget))) {
              emit({ ...base(threadId, turnId), type: "runtime.error", message: terminalMessage, ...(limited ? { errorKind: "codex-routine-429" } : {}), providerError, ...(providerError?.fluxDecision ? {fluxDecision:providerError.fluxDecision,httpStatus:providerError.httpStatus,gatewayResetsAt:providerError.fluxResetsAt} : {}) });
            }
            if (t.status === "completed" && !stopRequested && helpers.open.size > 0) { holdForHelpers(); break; }
            if (helpers.holding && t.status === "completed") { void settle(true, null, "held_done"); break; }
            settle(t.status === "completed", t.status === "completed" ? null : (terminalMessage ?? t.status ?? "failed"), "turn_completed");
            break;
          }
          case "error":
            // shape drift: 0.144 sends {message}, 0.139 nests it under
            // {error:{message}} — surface either (agentcal armor)
            {
              const providerError = !stopRequested ? cliFluxBudget(registerBusyloopPayloadSite("classify", p), budgetRoute) : undefined;
              // Codex hides Flux's 500 for a blocked key behind its own words, with no status, and keeps repeating it: ask Flux about the key, once.
              if (budgetRoute && !providerError && !stopRequested && p.willRetry === true && !keyCheck && p.error?.codexErrorInfo?.responseStreamDisconnected?.httpStatusCode === null) {
                keyCheck = new AbortController();
                void fluxKeyBlocked(budgetRoute, keyCheck.signal).then(blocked => {
                  if (!blocked || state.settled || stopRequested) return;
                  const refusal = fluxKeyRefusal("keyBlocked");
                  emit({ ...base(threadId, turnId), type: "runtime.error", message: gatewayBusyLine("Flux", "keyBlocked"), providerError: refusal, fluxDecision: refusal.fluxDecision, httpStatus: refusal.httpStatus });
                  void settle(false, "flux_refusal");
                });
              }
              const message = p.message ?? p.error?.message ?? (providerError?.fluxDecision ? gatewayBusyLine("Flux", providerError.fluxDecision.reason === "other" ? "busy" : providerError.fluxDecision.reason) : providerError ? "This Flux key has reached its budget." : undefined);
              // a provider error while a stopped process dies is part of the Stop, not an error card (STOP1)
              if (message && !stopRequested) {
                lastProviderError = providerLine(String(message));
                if (!providerError && answerLimit(lastProviderError)) break;
                // Codex can recover a retry. Only a failed turn gets the sign-in card.
                if (loginRefused(lastProviderError) || (p.willRetry === true && loginRefused(p.error?.additionalDetails))) break;
                reportedBudget ||= Boolean(providerError);
                emit({ ...base(threadId, turnId), type: "runtime.error", message: lastProviderError, providerError, ...(providerError?.fluxDecision ? {fluxDecision:providerError.fluxDecision,httpStatus:providerError.httpStatus,gatewayResetsAt:providerError.fluxResetsAt} : {}) });
                if (isFluxTerminal(providerError?.fluxDecision)) void settle(false, "flux_refusal");
              }
            }
            break;
        }
      };

      const handleStdoutLine = (line: string) => {
        // a completion earlier in the same read ends the turn: later lines
        // from that read are not this turn's output
        if (abandoned || (state.settled && !refusalDrain)) return;
        if (!line.trim()) return;
        let msg: any;
        try {
          msg = registerBusyloopPayloadSite("read", JSON.parse(line));
        } catch {
          return;
        }
        if (state.settled) {
          // The refused request may be a helper thread: its id, not the thread, says which one was taken.
          if ((msg?.method === "serverRequest/resolved" && msg.params?.requestId === turnOwner.fenced?.requestId) ||
              (msg?.method === "turn/completed" && msg.params?.threadId === codexThreadId && msg.params.turn?.id === codexTurnId)) refusalDrain?.cancel();
          return;
        }
        stderrSinceOutput.reset();
        conn.stderr.mark();
        // The native tee is a plain file people paste into issues. A
        // generated image would put megabytes of base64 in it and the
        // provider's own filesystem path beside them; keep the SHAPE and
        // lose both, the same trade server/redact.ts makes for secrets.
        const loggedMessage = msg.method === "item/completed" && msg.params?.item?.type === "imageGeneration"
          ? {
              ...msg,
              params: {
                ...msg.params,
                item: {
                  ...msg.params.item,
                  result: `[generated image omitted · ${String(msg.params.item.result ?? "").length} base64 chars]`,
                  savedPath: undefined,
                },
              },
            }
          : msg;
        appendNative(threadId, { dir: "in", source: "codex.app-server", msg: loggedMessage }, loggedMessage === msg ? { rawChars: line.length } : undefined);
        if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
          const pend = rpcPending.get(msg.id);
          if (pend) {
            rpcPending.delete(msg.id);
            msg.error ? pend.reject(new CodexRpcErrorAnswer(msg.error)) : pend.resolve(msg.result);
          }
        } else if (msg.id !== undefined && msg.method) {
          startHookClock?.();
          // Rule 68c: an approval request on a gated process waits for the hook's proof; unproven, it is never answered (the refusal
          // closes the process with the turn)
          if (hookGate && !refusal.hookLive) void proveLiveness().then(() => { if (!abandoned) return handleServerRequest(msg, "codex.dispatch.gated"); });
          else void handleServerRequest(msg);
        } else if (msg.method) {
          handleNotification(msg);
        }
      };

      // A fenced refusal can use the single-use fixed negative for this request until Stop revokes every app-server write.
      const nativeRequestCanceller = (msg: any): (() => Promise<boolean>) => {
        let cancelled: Promise<boolean> | undefined;
        return () => cancelled ??= new Promise<boolean>(resolve => {
          if (stopRequested) return resolve(false);
          if (!(typeof msg.id === "string" && Buffer.byteLength(msg.id) <= 128 || typeof msg.id === "number" && Number.isSafeInteger(msg.id))) return resolve(false);
          const wire = JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...idleRefusal(String(msg.method)) }) + "\n";
          try { NotModelRequest("Codex sends the fixed negative retirement reply for an outstanding native request.", child.stdin.write(wire, error => resolve(!error))); } catch { resolve(false); /* no resend after possible acceptance */ }
        });
      };
      // A fenced refusal (r4 J0-5): CLAIM + REGISTER in one sync call, then, only on a driver close win, ONE R.close(composite) whose first
      // part is this turn's own settle (its cleanup tail is the close). The T-FIX cancel frame goes out first, behind the boundGeneration test.
      // M12/M18: the process is bound to this attempt until a later turn adopts it; a discharge tests that binding before it writes any byte.
      boundOwners.set(child, turnOwner);
      const boundTarget = { child, get boundGeneration(): number | null { return boundOwners.get(child) === turnOwner ? attempt : null; } };
      const refusalCtx = (msg?: any, kind: "turn" | "submission" = "turn") => ({ engine: "codex", threadId, binding: turn.releaseBinding ?? null, owner: turnOwner, generation: attempt, target: boundTarget, kind, requestId: msg?.id ?? null, method: typeof msg?.method === "string" ? msg.method : null });
      const claimFenced = (error: unknown, site: string, msg?: any, kind?: "turn" | "submission"): FencedRefusal | undefined => refusalFor(error, site, refusalCtx(msg, kind));
      // no-void-refusal: settleFenced and closeFenced never reject, so a caller may leave them unjoined; a rejected settle or cancel part is
      // told here, never dropped. R.close itself is joined through R.teardown (the lease reads it), and composeClose reads the RAW settle
      // (settleRefused) so a failed settle still reports stop-failed to R.
      const logFencedClose = (error: unknown): void => { console.warn(`codex close thread=${threadId} fenced close failed: ${error instanceof Error ? error.message : String(error)}`); };
      const settleRefused = () => settle(false, "memory-refused");
      const settleFenced = () => settleRefused().catch(logFencedClose);
      const closeFenced = (R: FencedRefusal, cancel?: () => Promise<boolean>): Promise<unknown> => {
        if (R.closer !== "driver") return Promise.resolve();
        const settleClose = R.kind === "submission" ? () => settle(false, "submission_refused") : settleRefused;
        return closeBoundRefusal(R, boundTarget, attempt, cancel, composeClose({ settleFenced: settleClose }, () => (firstClose ?? terminate()).then((stopped): CloseResult => {
          if (stopped) return { confirmed: true };
          holdUnstopped(R);
          return { confirmed: false, reason: "stop-failed" };
        }))).catch(logFencedClose);
      };
      // CXK (model 0.6): a fenced close that could not confirm the process gone keeps it owned in the stuck registry, so the next dispatch of
      // this thread is refused until it is. The late confirmation comes from the process's own close (or a later retry), never from that dispatch alone.
      const holdUnstopped = (R: FencedRefusal) => {
        const held: Retained = { child, warm, cred, conn, codexThreadId: codexThreadId!, closing: true, detachIdle: () => {}, ...(hookGate ? { hookGate, hookToken } : {}), onStopped: () => { R.confirmedLate(); completeStoppedTurn?.(); } };
        stuck.set(held, threadId);
        console.warn(`codex close thread=${threadId} confirmed=false reason=memory-refused`);
        const confirm = () => { void awaitCliTreeStopped(child).then(stopped => { if (stopped && stuck.delete(held)) { held.hookGate?.release(); held.onStopped?.(); } }, () => {}); };
        if (child.exitCode !== null || child.signalCode !== null) confirm(); else child.once("close", confirm);
      };
      const onDispatchError = (error: unknown, site: string, msg: any, cancel: () => Promise<boolean>): Promise<unknown> => {
        const R = claimFenced(error, site, msg);
        if (R) return closeFenced(R, cancel);
        // not a refusal (M19): the request is declined and the error stays local; never an unhandled rejection
        console.warn(`[codex] server request ${String(msg?.method)} failed: ${error instanceof Error ? error.message : String(error)}`);
        return cancel();
      };
      const handleServerRequest = async (msg: any, site = "codex.dispatch.direct"): Promise<unknown> => {
        const cancel = nativeRequestCanceller(msg);
        try { await handleServerRequestBody(msg, cancel); }
        catch (error) { return onDispatchError(error, site, msg, cancel); }
      };

      conn.onLine = line => emissionSource.run(source, () => handleStdoutLine(line));
      // 1.0.21 group B (cause22-eng-design3-fable B, AMEND X6): a frame past the string limit, fitted. R1 a server request (an
      // approval, an elicitation) is never run or shown on cut text: it gets codex's own typed negative answer by its id. R2 any
      // other frame (thread/start reply, items, turn/completed) goes to the same handler; the live turn is marked and told once
      // BEFORE it, so a fitted turn/completed still carries the mark. A mark, never a stop.
      let lineFitNoticed = false;
      conn.onFit = line => emissionSource.run(source, () => {
        let msg: any;
        try { msg = registerBusyloopPayloadSite("read", JSON.parse(line)); } catch { msg = null; }
        if (msg && typeof msg === "object" && !Array.isArray(msg) && typeof msg.method === "string" && msg.id !== undefined && msg.id !== null) {
          const frame = { jsonrpc: "2.0", id: msg.id, ...idleRefusal(msg.method) };
          try { NotModelRequest("Codex permission reply; no turn/start", send(frame)); }
          catch (error) { void onDispatchError(error, "codex.dispatch.fit", msg, nativeRequestCanceller(msg)); }
          return;
        }
        if (!state.settled) {
          markTurnOutside(threadId, "outside tool", undefined, undefined, "codex-line-fitted");
          if (!lineFitNoticed) {
            lineFitNoticed = true;
            const itemId = `line-fit-${turnId}`;
            emit({ ...base(threadId, turnId), type: "item.started", itemType: "tool", origin: "murage", itemId, title: LINE_FITTED_NOTICE, toolKind: "notice" });
            emit({ ...base(threadId, turnId), type: "item.completed", itemType: "tool", itemId, ok: true });
          }
        }
        handleStdoutLine(line);
      });
      // Stderr received after the last parsed protocol message. Older stderr
      // can name a long-past event (a websocket 426 logged at turn start,
      // echoed when something else later kills the process), so only this
      // capture may classify an exit (U07). The card quotes the same stretch
      // from the process's own capture, masked with everything before it: a
      // label there can be what masks a later value.
      const stderrSinceOutput = new EngineStderrCapture();
      on(child.stderr, "data", (c: Buffer) => stderrSinceOutput.push(c));
      if (reuse) conn.stderr.mark();
      else child.stderr.on("data", (c: Buffer) => conn.stderr.push(c));
      on(child, "error", (e: Error) => {
        if (abandoned) return;
        emit({ ...base(threadId, turnId), type: "runtime.error", ...describeSpawnFailure(e, config.cli) });
        settle(false, "spawn_error");
      });
      on(child, "close", (code: number | null, signal: NodeJS.Signals | null) => {
        if (abandoned) return;
        if (state.settled) { void stop("asked"); return; }
        if (turnOwner.fenced && !state.settled) { void settle(false, "memory-refused"); return; }
        if (!state.settled && !stopRequested && helpers.holding) { settle(true, null); return; }
        if (!state.settled && stopRequested) {
          // Murage killed the app-server to stop this turn: a cancellation,
          // not an engine crash — no runtime error card, same terminal state
          // as the ACP and Pi drivers (STOP1).
          settle(true, "cancelled");
          return;
        }
        if (!state.settled) {
          const recentStderr = stderrSinceOutput.text.trim();
          // A signal exit is terminal whatever stderr says: something killed
          // the process, and the classifier cannot see a signal behind a null
          // code. Otherwise classify only this generation's recent stderr.
          const verdict = signal !== null
            ? { transient: false, reason: "interrupted" }
            : classifyError({ exitCode: code, stderr: recentStderr });
          // Relaunch only a crash proven to precede the turn: turn/start was
          // never written, nothing streamed or was buffered, and no approval
          // is open. Anything later may already have acted (U-17).
          if (
            ownsProcess && !mounted && !turn.prewarm && !turnStartSent && codexTurnId === null && earlyNotifications.length === 0 &&
            !state.sawStreamDelta && asks.size === 0 &&
            verdict.transient && attempt < RETRY_MAX_ATTEMPTS - 1
          ) {
            // Retire this attempt first, so its late handshake rejections can
            // neither report nor relaunch on top of the replacement.
            abandoned = true;
            gate.handoff(entry, () => retireAfterExit(verdict.reason), classifyTurn);
            return;
          }
          saveOpenText();
          emit({
            ...base(threadId, turnId),
            type: "runtime.error",
            // Shown in the chat: the engine, the exit and its last words, never
            // the app-server's protocol names.
            message: engineClosedLine(ENGINE, code, signal, conn.stderr.lastWords(), turnStartSent),
          });
          settle(false, "exit_before_result");
        }
      });

      active.set(threadId, { stop, turnId, asks, onPostureChange });
      relay?.attach(child, () => { void stop("closing"); });
      unownedRelay = undefined; unownedRelayChild = undefined;
      // Relaunching the app-server is still the same logical turn. Keep the
      // active process current on every attempt, but announce the turn once (markStarted is once-only).
      entry.markStarted();
      if (warmPool.consumeColdWake(threadId)) {
        // the warm engine was released while idle: say so instead of waiting silently
        console.info(`codex wake thread=${threadId} cold=true`);
        emit({ ...base(threadId, turnId), type: "item.started", itemType: "tool", origin: "murage", itemId: `wake-${turnId}`, title: "Waking up: starting a fresh engine after a quiet spell" });
        emit({ ...base(threadId, turnId), type: "item.completed", itemType: "tool", itemId: `wake-${turnId}`, ok: true });
      }

      /** CLEANUP: the process exited before the turn started; its group is confirmed gone, then the turn relaunches or ends. The
       * continuation finishes despite a mark (a Stop during it settles the turn as cancelled below), so its awaits are cleanupSteps. */
      const seamClaim = (error: unknown): void => { claimFenced(error, "codex.rpc"); };
      const retireAfterExit = async (reason: string): Promise<void> => {
        codexBackoffSeam.onRetire?.(seamClaim);
        // The root exited, but its owned group must be confirmed gone
        // before a replacement launches (owned teardown).
        if (!(await gate.cleanupStep(entry, terminate()))) {
          await gate.cleanupStep(entry, settle(false, "shutdown_timeout"));
          return;
        }
        if (stopRequested) {
          await gate.cleanupStep(entry, settle(true, "cancelled"));
          return;
        }
        if (turnOwner.fenced) { await gate.cleanupStep(entry, settleFenced()); return; }
        const delayMs = computeBackoff(attempt);
        attempt++;
        emit({ ...base(threadId, turnId), type: "turn.retrying", attempt, delayMs, reason });
        codexBackoffSeam.onBackoff?.(seamClaim);
        await gate.cleanupStep(entry, interruptibleDelay(Math.max(1, Math.round(delayMs * retryScale)), stopSignal.signal).promise);
        if (!stopRequested && !turnOwner.fenced) {
          gate.handoff(entry, () => launchAttempt(attempt), classifyTurn);
        } else {
          // a Stop during the backoff is a user cancellation (STOP1)
          await gate.cleanupStep(entry, settle(true, "cancelled"));
        }
      };
      /** CLEANUP: a failed attempt before the turn was written: retire it, wait out the backoff, relaunch (or end the turn on a Stop). */
      const retireAndRelaunch = async (): Promise<void> => {
        codexBackoffSeam.onRetire?.(seamClaim);
        if (!await gate.cleanupStep(entry, terminate())) {
          await gate.cleanupStep(entry, settle(false, "shutdown_timeout"));
          return;
        }
        if (turnOwner.fenced) { await gate.cleanupStep(entry, settleFenced()); return; }
        codexBackoffSeam.onBackoff?.(seamClaim);
        await gate.cleanupStep(entry, interruptibleDelay(Math.max(1, Math.round(retryDelayMs * retryScale)), stopSignal.signal).promise);
        if (!stopRequested && !turnOwner.fenced) {
          gate.handoff(entry, () => launchAttempt(attempt), classifyTurn);
        } else {
          // a Stop during the backoff is a user cancellation (STOP1)
          void settle(true, "cancelled");
        }
      };
      let retryDelayMs = 0;
      // Stop may land at any await below. The kill can fail, so the flag, not
      // the process, decides: nothing is submitted after a Stop.
      const cancelledBeforeStart = () => {
        if (!stopRequested) return false;
        if (!state.settled) void settle(true, "cancelled");
        return true;
      };
      // handshake + kickoff; a transient failure (5xx/overloaded/reset) gets
      // one relaunch of the whole app-server after backoff — but only when
      // nothing streamed yet, and never for auth/shape errors or interrupts
      try {
        let startedModel: string | null = null;
        if (reuse) {
          // The connection is initialized and the conversation is loaded in it:
          // this turn goes straight to turn/start.
          codexThreadId = reuse.codexThreadId;
        } else {
          await gate.step(entry, NotModelRequest("Codex initialization, thread setup, skills catalog, interrupt or permission reply; no turn/start is submitted", request("initialize", { clientInfo: { name: "murage", version: "1" } })));
          if (cancelledBeforeStart()) return;
          NotModelRequest("Codex initialization, thread setup, skills catalog, interrupt or permission reply; no turn/start is submitted", send({ jsonrpc: "2.0", method: "initialized", params: {} }));
          // the handshake is done: this process may now answer plan usage reads (idempotent; released when it exits)
          conn.account.ready();
        }
        // Rule 68b: both handlers listed, trusted and enabled before anything is asked of the model; any other listing refuses the
        // turn before a model request. Checked again on a retained process (the trust record lives in the scope's config).
        if (hookGate && hookFiles) {
          // B13: a slow step explains itself. When the first bound runs out the owner sees a short line for the rest of the wait,
          // closed when the list arrives or the attempt ends.
          const waitItemId = `hooks-${turnId}-${attempt}`;
          let waitShown = false;
          const shake = await gate.step(entry, trustHooks(request, hookFiles.hooksJson, botFolderOrThrow(turn), {
            // only the relaunch after a slow handshake is held to the startup cap; an ordinary transient retry keeps its full wait
            notAfter: slowHandshakeRelaunched ? startupCapAt : undefined,
            onWait: (_waitedMs, nextMs) => {
              if (waitShown || abandoned || state.settled || stopRequested) return;
              waitShown = true;
              const seconds = Math.max(1, Math.round(nextMs / 1000));
              const line = `${ENGINE} is taking a moment to get ready; waiting up to ${seconds} second${seconds === 1 ? "" : "s"} more`;
              console.info(`codex hooks slow thread=${threadId} attempt=${attempt}`);
              // `spoken` carries the line to the mascot's working line, which shows with Tool calls off (the chip does not)
              emit({ ...base(threadId, turnId), type: "item.started", itemType: "tool", origin: "murage", itemId: waitItemId, title: line, spoken: line });
            },
          }), {
            // closed on a Stop too, so no wait line outlives its attempt
            onStopped: (stopped) => { if (waitShown) emit({ ...base(threadId, turnId), type: "item.completed", itemType: "tool", itemId: waitItemId, ok: stopped.ok }); },
          });
          // closed on every path, a Stop or a failure included (as the Preparing chip is), so no wait line outlives its attempt
          if (waitShown) emit({ ...base(threadId, turnId), type: "item.completed", itemType: "tool", itemId: waitItemId, ok: shake.ok });
          if (cancelledBeforeStart()) return;
          if (!shake.ok) {
            // B13: only Codex saying hooks/list is not a method is a version fact (an installed version below the floor was already
            // refused before the spawn, from `codex --version`). No answer in time, after one wider wait, is a slow start: its own
            // "timed out" error goes to the transient retry below (one relaunch), and the turn still does not start without the gate.
            if (shake.kind === "slow" && shake.cause instanceof Error) {
              if (!slowHandshakeRelaunched) { slowHandshakeRelaunched = true; throw shake.cause; }
              throw new Error(`${ENGINE} did not get its hooks ready in time, even after a fresh start; try again in a moment.`);
            }
            // A missing method is an update only when the version is unknown or below the floor; a build that reports a current
            // version and still lacks hooks/list is named as it is, never "older than".
            const reportedCurrent = Boolean(codexVersion) && versionAtLeast(codexVersion, CODEX_GATE_MIN);
            throw shake.kind === "absent" && !reportedCurrent
              ? engineUpdateRequired(ENGINE, codexVersion || undefined, CODEX_GATE_MIN)
              : shake.kind === "absent"
                ? new ScopeUnavailableError(`${ENGINE} ${codexVersion} has no hook list (hooks/list), so its pre-execution gate cannot run and this turn did not start.`, false, { engine: ENGINE })
                : new ScopeUnavailableError(`${ENGINE}'s pre-execution hook could not be trusted (${shake.why}), so this turn did not start.`, false, { engine: ENGINE });
          }
        }
        // Only a live ephemeral thread can carry room history. A stored cursor could name a persistent owner thread.
        const roomCursorDropped = turn.roomMember === true && !reuse && !turn.sessionReset && typeof turn.resumeCursor === "string";
        const cursor = !reuse && !turn.sessionReset && !turn.roomMember && typeof turn.resumeCursor === "string" ? turn.resumeCursor : null;
        // The cursor named a thread this app-server's state root does not hold (real Codex 0.162: -32600
        // "no rollout found for thread id …"; a 1.0.1 or earlier cursor lives in another root): ONE new
        // thread starts and the conversation the harness sent is replayed into it.
        let replayHistory = roomCursorDropped;
        if (roomCursorDropped) { settledTotals.delete(threadId); baseline = undefined; } // the new thread has no settled total baseline
        // The selected model and provider: what a new thread starts with, what a resumed thread is asked to run on (03-2), and what
        // every turn/start names. A Flux selection names the table whose headers match its audience: the headers belong to the table,
        // and the audience may have changed since the thread started.
        const selection = providerBinding ? { model: providerBinding.model, modelProvider: providerBinding.modelProvider } : decodeCodexSelection(cursor || reuse ? turn.model : launchModel);
        const fluxSelected = Boolean(flux?.applied && !providerBinding && selection.modelProvider === FLUX_CODEX_PROVIDER);
        if (fluxSelected) selection.modelProvider = fluxProvider;
        const usageTable = !Object.keys(usageTags).length || process.env.MURAGE_CLOUD_ROLE === "home" ? null
          : fluxSelected ? { provider: fluxProvider, headers: context.page ? fluxMemory.headers : FLUX_CODEX_TABLE_HEADERS[fluxProvider] }
          : providerBinding?.modelProvider && turn.providerRoute?.preset === "flux" ? { provider: providerBinding.modelProvider, headers: fluxMemory.headers }
          : null;
        const threadConfig = usageTable ? { config: { [`model_providers.${usageTable.provider}.http_headers`]: { ...usageTable.headers, ...usageTags } } } : {};
        if (cursor) {
          let resumed: any;
          try {
            // A resumed thread is pinned again: it may have started under another policy or sandbox. Off a home the policy is the
            // one spelled for the installed Codex (gated: on-request behind the gate; legacy: the policy the driver always sent); a
            // Cloud home names the same codexPolicy the launcher renders as the effective one.
            const resumePolicy = process.env.MURAGE_CLOUD_ROLE === "home" ? { sandbox: codexPolicy.sandbox, approvalPolicy: codexPolicy.approval } : policy();
            // Only the thread's id, path, model and provider are read from the answer. Without this it also carries every earlier
            // turn (measured offline on codex-cli 0.163.0, 0.167.0 and 0.177.3: 224 KB down to 3 KB for 50 short turns).
            resumed = await gate.step(entry, NotModelRequest("Codex initialization, thread setup, skills catalog, interrupt or permission reply; no turn/start is submitted", request("thread/resume", {
              threadId: cursor, excludeTurns: true, ...resumePolicy, ...threadConfig,
              ...(selection.model ? { model: selection.model } : {}),
              ...(selection.modelProvider ? { modelProvider: selection.modelProvider } : {}),
            })));
            if (cancelledBeforeStart()) return;
            codexThreadId = resumed?.thread?.id ?? cursor;
            if (typeof resumed?.thread?.path === "string") rolloutPaths.set(codexThreadId!, { path: resumed.thread.path, roots: rolloutRoots(env) });
          } catch (resumeError) {
            // a mark is not a failed resume: it must not start a replacement thread
            if (resumeError instanceof GateStopped) throw resumeError;
            /* The replacement session has no settled total baseline. */
            if (commandCursor === null) settledTotals.delete(threadId);
            baseline = undefined;
            replayHistory = true;
          }
          // 03-2: the resumed thread is used only when its answer proves it runs on the chosen model (and provider, when one was named). The
          // default selection names no model, so any answered model is taken. A thread that does not prove it is not used: the
          // conversation goes to a new thread on the chosen model, replayed from the transcript, exactly as a failed resume.
          if (codexThreadId) {
            const verified = (!selection.model || resumed?.model === selection.model)
              && (!selection.modelProvider || resumed?.modelProvider === selection.modelProvider);
            if (verified) startedModel = typeof resumed?.model === "string" ? resumed.model : null;
            else {
              console.info(`codex resume thread=${threadId} model-mismatch=true`);
              // A command is never replayed (replay is skipped for every engine command), so it must not open a new thread: it ends
              // before anything is written and the conversation keeps its thread.
              if (turn.engineCommand) {
                void settle(false, "resume_model_changed");
                return;
              }
              settledTotals.delete(threadId);
              baseline = undefined;
              replayHistory = true;
              codexThreadId = null;
            }
          }
        }
        if (!codexThreadId) {
          if (commandCursor !== null) { void settle(false, "command_needs_session"); return; }
          // A blank resume accepts the model owned by that conversation. Only a
          // new thread needs the catalog default (including a saved CLI choice).
          if (!selection.model && !providerBinding) Object.assign(selection, decodeCodexSelection(launchModel));
          if (fluxSelected) logFluxMemoryHeaders(DRIVER_KIND, fluxMemory);
          const started = await gate.step(entry, NotModelRequest("Codex initialization, thread setup, skills catalog, interrupt or permission reply; no turn/start is submitted", request("thread/start", {
            cwd: botFolderOrThrow(turn),
            model: selection.model,
            ...(selection.modelProvider ? { modelProvider: selection.modelProvider } : {}),
            ...(process.env.MURAGE_CLOUD_ROLE === "home" ? { sandbox: codexPolicy.sandbox, approvalPolicy: codexPolicy.approval } : policy()),
            ...threadConfig,
            // the Chief's proposal turn and a group chat member's turn leave no session in the owner's Codex home
            ephemeral: turn.proposalOnly === true || turn.roomMember === true,
          })));
          codexThreadId = started?.thread?.id ?? null;
          if (codexThreadId && typeof started?.thread?.path === "string") rolloutPaths.set(codexThreadId, { path: started.thread.path, roots: rolloutRoots(env) });
          startedModel = started?.model ?? null;
        }
        if (cancelledBeforeStart()) return;
        if (typeof codexThreadId !== "string" || !codexThreadId) throw new Error(`${ENGINE} did not open a conversation.`);
        // Intent warm: the app-server is up with the conversation loaded. Park it idle
        // (held for one window); no turn starts and nothing is announced.
        if (turn.prewarm) {
          const enginePid = engineProcessPid(child); // the app-server behind the Windows job launcher
          if (conn.baseline === undefined && enginePid) {
            conn.baseline = null;
            try { conn.baseline = await gate.step(entry, descendantPids(enginePid)); } catch (error) { if (error instanceof GateStopped) throw error; /* stays null: fails closed */ }
          }
          if (cancelledBeforeStart()) return;
          // The app-server has started from its credential file: empty it before it idles, as a
          // settled turn does (the next send writes a fresh token). If it cannot be emptied the
          // process is closed instead of parked.
          try { cred?.clear(); } catch {
            console.info(`codex close thread=${threadId} reason=credential clear failed`);
            if (!(await stop("asked"))) {
              // Not confirmed closed: the child stays owned, in the stuck-process registry,
              // which Stop, dispose and the next dispatch of this thread retry and wait on.
              stuck.set({ child, warm, cred, conn, codexThreadId, closing: true, detachIdle: () => {}, ...(hookGate ? { hookGate, hookToken } : {}) }, threadId);
              console.warn(`codex close thread=${threadId} confirmed=false reason=credential clear failed`);
            }
            if (active.get(threadId)?.stop === stop) active.delete(threadId);
            endPrewarm(); forgetPrewarm();
            return;
          }
          console.info(`codex prewarm thread=${threadId} parked=true`);
          retain(() => {});
          if (active.get(threadId)?.stop === stop) active.delete(threadId);
          endPrewarm(); forgetPrewarm();
          return;
        }
        if (commandCursor !== null && codexThreadId !== commandCursor) { void settle(false, "command_needs_session"); return; }
        const command = turn.engineCommand;
        const replayed = Boolean(replayHistory && !command && turn.transcript?.length);
        const replacedWithReplay = Boolean(cursor && replayed);
        const sessionStarted = { ...base(threadId, turnId), type: "session.started" as const, sessionId: codexThreadId, model: startedModel ?? turn.model ?? null };
        if (!replacedWithReplay) emit(sessionStarted);
        // Codex has no command list of its own to report. Its skills are the
        // live part of the "/" menu (skills/list, codex-cli 0.156); the
        // built-in pair is fixed. Reported only on a real answer, and never
        // waited on unless this turn IS a skill.
        const listedSkills = (result: any) => Array.isArray(result?.data)
          ? result.data.flatMap((entry: any) => Array.isArray(entry?.skills) ? entry.skills : [])
            .filter((skill: any) => skill && skill.enabled !== false && typeof skill.name === "string")
          : null;
        const skills = NotModelRequest("Codex initialization, thread setup, skills catalog, interrupt or permission reply; no turn/start is submitted", request("skills/list", { cwds: [botFolderOrThrow(turn)] }, 10_000, (result) => {
          // Publish an accepted response while its frame is being handled:
          // completion later in the same read may settle before Promise jobs.
          const found = listedSkills(result);
          if (!found || state.settled || abandoned) return;
          emit({
            ...base(threadId, turnId),
            type: "engine.commands",
            commands: normalizeEngineCommands([
              ...CODEX_BUILTIN_COMMANDS,
              ...found.map((skill: any) => ({
                name: skill.name,
                description: skill.interface?.shortDescription ?? skill.shortDescription ?? skill.description,
              })),
            ]),
          });
        })).then(listedSkills, () => null);
        // A command turn becomes the app-server call it names: /review is
        // review/start (inline, on this thread), /compact is
        // thread/compact/start, and a skill is turn/start carrying the skill
        // as a `skill` input beside "$name args", the way Codex's own
        // composer sends one. Anything else is an ordinary turn.
        let method = "turn/start";
        let commandParams: Record<string, unknown> | null = null;
        let skillInput: { type: "skill"; name: string; path: string } | null = null;
        if (command?.name === "review") {
          method = "review/start";
          commandParams = {
            threadId: codexThreadId,
            target: command.args ? { type: "custom", instructions: command.args } : { type: "uncommittedChanges" },
            delivery: "inline",
          };
        } else if (command?.name === "compact") {
          method = "thread/compact/start";
          commandParams = { threadId: codexThreadId };
          adoptFirstTurn = true;
        } else if (command) {
          const skill = (await gate.step(entry, skills))?.find((candidate: any) => candidate.name.toLowerCase() === command.name.toLowerCase());
          if (cancelledBeforeStart()) return;
          if (skill && typeof skill.path === "string") skillInput = { type: "skill", name: skill.name, path: skill.path };
        }
        // cleared only when the turn whose written prompt carried it settles ok (settle): a refused, unwritten or failed turn keeps it
        const compactionPending = !replayed && !command ? pendingCompaction(threadId) : undefined;
        const compactedNoticeSent = compactionPending !== undefined;
        const body = textForNativeSession(turn, reuse?.codexThreadId);
        const latestText = replayed
          ? ["[Your previous session could not be restored. Continue from this conversation history:]", "",
            renderDriverReplay(turn.transcript!, turn.replayMetadata), "", "[Latest message:]", turn.text].join("\n")
          : compactedNoticeSent ? `${ENGINE_COMPACTED_RECOVERY}\n\n${body}` : body;
        const down = relay?.ownerServersDown() ?? [];
        // Rule 67: what the last stopped turn found out about a call that ran unchecked rides on this turn's prompt.
        const incidentLine = incidentNotes.get(threadId);
        const baseSystem = incidentLine ? (turn.system ? `${incidentLine}\n\n${turn.system}` : incidentLine) : turn.system;
        const turnText = skillInput
          ? `$${skillInput.name}${command?.args ? ` ${command.args}` : ""}`
          : [baseSystem, down.length ? ownerServersDownNotice(down) : "", latestText].filter(Boolean).join("\n\n");
        if (incidentLine) incidentNotes.delete(threadId);
        // The engine's own MCP servers are up: take the baseline NOW and wait
        // for it, so nothing this turn launches can become baseline.
        const enginePid = engineProcessPid(child); // the app-server behind the Windows job launcher
        if (conn.baseline === undefined && enginePid) {
          conn.baseline = null;
          try { conn.baseline = await gate.step(entry, descendantPids(enginePid)); } catch (error) { if (error instanceof GateStopped) throw error; /* stays null: fails closed at settle */ }
        }
        if (cancelledBeforeStart()) return;
        // HOOK-LIVENESS-COLD-START: the hook's runtime has started once before the bound starts (codex-hook.ts warmHookRunner), so the
        // bound measures the hook, not the operating system's first launch of the runtime. Started when the process launched; usually done.
        if (hookGate && !refusal.hookLive && (method === "turn/start" || method === "review/start")) {
          await gate.step(entry, warmHookRunner());
          // an attempt the close path retired (or a turn that settled) during the wait writes nothing (Astra r1 #1)
          if (abandoned || state.settled || cancelledBeforeStart()) return;
        }
        // under a held write lock the fence below could not record the prompt it releases: nothing is written until the turn is accepted
        if (handedBack && turn.whenAccepted) {
          await gate.step(entry, turn.whenAccepted());
          if (abandoned || state.settled || cancelledBeforeStart()) return;
        }
        // The submission fence (SendTurnInput.beforeSubmit), on every
        // attempt: no await separates it from the turn/start write below. A
        // refusal writes nothing. Before sendTurn resolved the harness stops
        // the turn by its id; after, the turn settles failed here and the
        // harness re-runs it on a reset session.
        let submissionAttempt: number | void;
        try {
          submissionAttempt = turn.beforeSubmit?.();
        } catch (error) {
          if (!turn.prewarm) { reuseStats.refused({ ...reuseTurn(), reason: "submission refused" }); adoptedSpare?.lost("submission refused"); }
          // The refusal is before the turn/start write, and the boundary already recorded this refused attempt as unwritten. It withdraws
          // the delivery bookkeeping only when EVERY attempt of the turn is unwritten: a refused RETRY after a written first attempt
          // must not withdraw the stamp or let the turn rebuild (1.0.19 D2). No arg-less notWritten here.
          if (handedBack && !state.settled) { const R = claimFenced(error, "codex.prompt", undefined, "submission"); if (R) closeFenced(R); else void settle(false, "submission_refused"); }
          return;
        }
        appliedPolicy = policy();
        // H1-SENDLOCK: a learning turn's turn/start frame is written inside turn.fencedWrite (engine-input.ts fencedSubmit): the gate's
        // check and the frame reaching stdin hold one write lock. Everything below up to the frame is synchronous; a refusal writes
        // nothing and settles the turn refused, the same as a beforeSubmit refusal.
        let started: Promise<any>;
        const issued: { frame?: Promise<any> } = {};
        // The thread is captured before the fence: a turn with no thread fails closed here, writing nothing, the same as a refusal.
        const turnThreadId = codexThreadId;
        if (!turnThreadId) {
          if (!turn.prewarm) { reuseStats.refused({ ...reuseTurn(), reason: "submission refused" }); adoptedSpare?.lost("submission refused"); }
          if (handedBack && !state.settled) void settle(false, "submission_refused");
          return;
        }
        try { started = gate.launch(entry, () => {
        awaitingTurnStart = true;
        turnStartSent = true;
        const rollout = rolloutPaths.get(turnThreadId);
        rolloutAt = rollout ? rolloutMark(rollout.path, rollout.roots) : null;
        // Dispatch to here is the readiness boundary of the gate's timing row.
        readyMs = Date.now() - dispatchAt;
        if (!turn.prewarm) console.info(`codex turn-ready thread=${threadId} process=${turnProcess} ms=${readyMs}`);
        // Rule 68c: the check runs from before turn/start, so nothing the turn starts is answered before the hook is proven
        if (hookGate && !refusal.hookLive && (method === "turn/start" || method === "review/start")) void proveLiveness();
        // The turn is written to the engine: the memory worker's hold for it ends (turn-hold.ts).
        queueMicrotask(() => notePromptSent(turn.threadId));
        // Keep the current launch/Stop gate at the actual write.
        return (issued.frame = request(method, registerBusyloopRequestSite(fluxRouteFor(requestUrl), commandParams ?? {

          threadId: turnThreadId,
          // `{type:"image", url}` is the app-server's own UserInput variant,
          // read out of codex-cli 0.154.0's generated protocol schema
          // (`codex app-server generate-json-schema`: TextUserInput,
          // ImageUserInput {url}, LocalImageUserInput {path}, …). Murage holds
          // the validated BYTES, never a path a driver resolves itself, so the
          // data URL is the variant that fits — `localImage` would hand codex
          // a path to re-open under its own sandbox, which is the read-tool
          // detour this change exists to remove.
          // 03-2: the selected model on every turn (equal on a verified thread; covers a reused process should the warm key ever drop the model)
          ...(selection.model ? { model: selection.model } : {}),
          input: [
            { type: "text", text: turnText },
            ...(skillInput ? [skillInput] : []),
            ...(turn.images ?? []).map((image) => ({ type: "image", url: `data:${image.mimeType};base64,${image.data}` })),
          ],
          // Spread, not `effort: turn.effort ?? null`. Probed against
          // codex-cli 0.146.0: null is indistinguishable from an absent key
          // — both leave the thread's current effort alone, emitting no
          // thread/settings/updated, and thread/resume reads the old value
          // back. The app-server offers no way to clear a level either:
          // "" is rejected outright and thread/start takes no effort at
          // all. So a thread keeps the last level it was sent until it is
          // sent another, and choosing Default lands on the bot's next new
          // thread rather than the current one.
          ...(turn.effort ? { effort: turn.effort } : {}),
          // a gated turn names its policy every time; below the retirement a resumed thread keeps the policy it started with, so the stop
          // line holds on this turn only by naming it
          // (a Cloud home names codexPolicy's approval, as its thread/start and the launcher's render do)
          ...(process.env.MURAGE_CLOUD_ROLE === "home" ? (approvalNow() ? { approvalPolicy: codexPolicy.approval } : {})
            : gatePlan.mode === "gated" || approvalNow() ? { approvalPolicy: policy().approvalPolicy } : {}),
          ...legacyReviewerParams(),
        }), turnStartTimeoutMs(), (result) => {
          // compaction answers `{}`; its first notification names the turn
          if (adoptFirstTurn) return;
          awaitingTurnStart = false;
          if (typeof result?.turn?.id !== "string" || !result.turn.id) {
            earlyNotifications.length = 0;
            throw new Error(`${ENGINE} did not start the turn.`);
          }
          codexTurnId = result.turn.id;
          if (replacedWithReplay) emit({ ...sessionStarted, replacedWithReplay: true });
          const buffered = earlyNotifications.splice(0);
          for (const notification of buffered) {
            if (abandoned || state.settled) break;
            handleNotification(notification);
          }
        }));
        }); } catch (error) {
          if (error instanceof GateStopped) throw error;
          // a COMMIT that failed after the frame left: its answer is not read, and its rejection is not left unhandled
          void issued.frame?.catch(() => undefined);
          if (!turn.prewarm) { reuseStats.refused({ ...reuseTurn(), reason: "submission refused" }); adoptedSpare?.lost("submission refused"); }
          if (handedBack && !state.settled) { const R = claimFenced(error, "codex.prompt", undefined, "submission"); if (R) closeFenced(R); else void settle(false, "submission_refused"); }
          return;
        }
        if (promptWriteEntered) turn.attemptWritten?.(submissionAttempt);
        if (compactedNoticeSent && promptWriteEntered) recoveryCarried = compactionPending;
        await gate.step(entry, started, {
          onStopped: () => { if (!turn.prewarm) noteAccepted(); },
        });

        if (!turn.prewarm) noteAccepted();
        // Rule 68c, as the rig has it (lane ag103-cx3, Codex 0.129.0 and 0.163.0): Codex runs the SessionStart handler when the turn begins,
        // after the turn/start answer and before the first model request. The proof was started before turn/start (above) and holds every
        // call, approval and clean end until it lands; here the attempt only waits for it, and an unproven hook has already refused the turn.
        if (hookGate && !refusal.hookLive && (method === "turn/start" || method === "review/start")) {
          if (!(await gate.step(entry, proveLiveness()))) return;
        }
      } catch (e) {
        // A retired attempt's late rejection (an RPC timer after a close-path
        // relaunch) must neither report an error nor relaunch again.
        if (abandoned) return;
        // CX7 (r4 J0-5): a revoked handshake write is a memory refusal, claimed before the Stop/relaunch branches below. A fencedSubmit refusal
        // (promptSubmissionRefused) reaches this catch too; it is claimed at its own site, never as codex.rpc.
        if (!promptSubmissionRefused) { const R = claimFenced(e, "codex.rpc"); if (R) { closeFenced(R); return; } }
        if (!turn.prewarm && !accepted) { reuseStats.refused({ ...reuseTurn(), reason: "turn not accepted" }); adoptedSpare?.lost("turn not accepted"); }
        // G03-2: once turn/start is written, the turn is relaunched only when Codex ANSWERED that it did not take it (an error answer with
        // nothing buffered and no ask open). A timeout says nothing, an ACK or a buffered notification says it ran: never sent again.
        // Read before anything below clears them.
        const submitted = promptWriteEntered && !(e instanceof CodexRpcErrorAnswer) || turnStartSent && (e instanceof CodexRpcTimeout || codexTurnId !== null || earlyNotifications.length > 0 || asks.size > 0);
        // The gate could not be established (Rule 68): a structured owner-facing failure and no retry; the process goes with the turn.
        if (e instanceof ScopeUnavailableError) {
          if (!state.settled) {
            emit({ ...base(threadId, turnId), type: "runtime.error", message: e.message, localFailure: scopeLocalFailureOf(e), ...(e.engine ? { localFailureEngine: e.engine } : {}) });
            void settle(false, "scope_unavailable");
          }
          return;
        }
        const failure = e instanceof Error ? e : { text: String(e) };
        const message = e instanceof Error ? e.message : String(e);
        const needsAuth = !isProxyAuthChallenge(message) && CODEX_AUTH_ERROR.test(message);
        const providerError = cliFluxBudget(registerBusyloopPayloadSite("classify", e), budgetRoute);
        const decision = providerError?.fluxDecision;
        const verdict = classifyError(failure);
        // A Stop already asked for wins over whatever the handshake reported:
        // never announce or run a relaunch after it, and settle as the user's
        // Stop rather than an engine failure (U06, STOP1).
        if (stopRequested || e instanceof GateStopped) {
          if (!state.settled) void settle(true, "cancelled");
          return;
        }
        if (promptSubmissionRefused) {
          // CXSUB: the submission refusal claims its own R (kind submission); a non-refusal error here still ends the turn as before.
          const R = claimFenced(e, "codex.prompt", undefined, "submission");
          if (R) closeFenced(R);
          else if (!state.settled) void settle(false, "submission_refused");
          return;
        }
        // B13: once a slow handshake has had its relaunch, nothing relaunches past the startup cap
        // The first slow handshake has only requested its fresh start. A cold
        // spawn can consume the cap before that request is handled; it must
        // still get its one relaunch, whose hook reads retain the same cap.
        codexBackoffSeam.onRpcFailure?.(seamClaim);
        // CXG: a turn already fenced (its refusal's close went to the lease, so it is not settled yet) ends memory-refused here: its engine
        // failure is neither retried nor shown as an error card.
        if (turnOwner.fenced) { if (!state.settled) settleFenced(); return; }
        const pastStartupCap = slowHandshakeRelaunched && attempt > 0 && Date.now() >= startupCapAt;
        if (!state.settled && ownsProcess && !mounted && !turn.prewarm && (!needsAuth || decision) && !submitted && (decision ? !isFluxTerminal(decision) && decision.action !== "PASS" : verdict.transient) && attempt < (decision?.action === "RETRY_ONCE" ? 1 : RETRY_MAX_ATTEMPTS - 1) && state.sawStreamDelta === false && !pastStartupCap) {
          const delayMs = decision ? (typeof decision.wait === "number" ? decision.wait * 1000 : Math.min(20_000, 5_000 * 2 ** attempt)) : computeBackoff(attempt);
          attempt++;
          emit({
            ...base(threadId, turnId),
            type: "turn.retrying",
            attempt,
            delayMs,
            reason: verdict.reason,
          });
          // This app-server never exits by itself. Retire the failed attempt
          // and silence its late handlers before the replacement launches.
          abandoned = true;
          retryDelayMs = delayMs;
          gate.handoff(entry, retireAndRelaunch, classifyTurn);
          return;
        }
        if (!state.settled) {
          const loginRequired = needsAuth && official && !decision;
          const line = loginRequired && ownLogin ? codexSignInWords(message) : needsAuth && !loginRequired ? providerLine(message) : message;
          emit({
            ...base(threadId, turnId),
            type: "runtime.error",
            message: earlyToolActivity ? `${line} ${CODEX_TOOL_MAY_HAVE_RUN}` : line,
            ...(earlyToolActivity ? { stepsMayHaveRun: true as const } : {}),
            ...(workSeen ? { workSeen: true as const } : {}),
            providerError,
            ...(decision ? {fluxDecision:decision,httpStatus:providerError?.httpStatus,gatewayResetsAt:providerError?.fluxResetsAt} : {}),
            ...(loginRequired ? { setup: true, authRequired: ownLogin, ...(CODEX_401.test(message) ? { httpStatus: 401 } : {}) } : {}),
          });
          settle(false, loginRequired ? "auth_required" : "rpc_error");
        }
      }
    };

    // a launch that dies before its turn took over must not hold the thread: launchAttempt frees the slot and rethrows; the gate ends the turn
    gate.handoff(entry, () => launchAttempt(0).finally(finishStartup), classifyTurn);
    handedBack = true;
    // X3 P-SPAWN (A:22): turn.cwd is the botFolderOrThrow value (set at the top of sendTurn) that spawn and thread/start receive
    return { turnId, spawnCwd: turn.cwd };
  };
  const sendTurn = (turn: SendTurnInput): Promise<{ turnId: string }> => emissionSource.run(turn.prewarm ? undefined : turn.sourceContext, () => sendTurnCaptured(turn));
    const sendTurnCaptured = (turn: SendTurnInput) => {
    // Cloud home: Codex runs only on the customer's own ChatGPT sign-in. A Flux route is refused here, in plain words, before anything
    // starts and before any gate entry (a refusal thrown later, inside the launch, would end the turn with no message at all).
    if (process.env.MURAGE_CLOUD_ROLE === "home" && (turn.providerRoute?.preset === "flux" || (!turn.providerRoute && fluxIdIsRoutable(turn.model, DRIVER_KIND)))) {
      return Promise.reject(new Error(cloudHomeCopy.signInEnginesNoFlux));
    }
    const turnId = newId();
    const entry = gate.enter(turn.threadId, { turnId, source: turn.prewarm ? undefined : turn.sourceContext });
    return gate.run(entry, () => sendTurnBody(turn, entry, turnId), classifyTurn);
  };

  /** Intent warm: start this thread's app-server the way its next turn would (the last
   * real turn's cwd, env, MCP config, settings and warm key), with the conversation
   * loaded, and park it idle, held for one window. A no-op without remembered inputs,
   * when an engine is already live, or when the thread is busy. The next real turn
   * still runs the warm-key check, so changed settings or MCP config recycle it. */
  const prewarm = async (threadId: string, opts?: { fence?: PrewarmFence }): Promise<boolean> => {
    const mem = lastTurns.get(threadId);
    if (mem && mountedTurn(mem)) { console.info("prewarm skipped reason=mounted"); return false; } // S1: no mounted intent-prewarm or spare (logged content-free, presence W-PR3 g)
    if (driverClosing || idleHeld > 0 || !mem?.warmIdentity || active.has(threadId) || retained.has(threadId)) return false;
    const token = prewarming.begin(threadId);
    if (!token) return false;
    const spare = reuseStats.spare();
    startingSpares.set(threadId, spare);
    const finish = () => {
      startingSpares.delete(threadId);
      if (retained.get(threadId)?.spare !== spare) spare.lost("not parked");
    };
    try {
      await sendTurn({ ...mem, prewarm: true, background: false, sessionReset: false, ...(opts?.fence ? { launchFence: opts.fence } : {}) });
    } catch {
      prewarming.end(threadId, token);
      finish();
      return false;
    }
    // detached by a send (P-FENCE 2): the thread's engine, if any, is the send's, never this prewarm's
    if (prewarming.abandoned(token)) { finish(); return false; }
    const ended = prewarming.current(threadId, token) ? await prewarming.wait(threadId) : true;
    // a start that outlasted the wait is still running: its spare is counted when it ends
    // (and it stays in flight for the pool's pressure checks until then: an owner engine never pays for it)
    if (ended) finish(); else { warmPool.startStillRunning(threadId); void prewarming.settled(threadId).then(() => { finish(); warmPool.startEnded(threadId); }); }
    return !prewarming.abandoned(token) && retained.has(threadId);
  };

  // Upstream #3433: a slow probe keeps the last version; only a real miss reads as not installed.
  const snapshotVersionOf = cliVersionReader(config.cli);
  const snapshot = async (): Promise<ProviderSnapshot> => {
    const env = childEnv();
    if (catalogError && failedCatalogIdentity !== cliSig(config.cli, env)) await refreshModels();
    if (catalogError instanceof CodexVersionUnverified) return { state: "unavailable", authUnverified: true };
    if (catalogError) return { state: "unavailable", reason: catalogError.message, setupAction: catalogError.setupAction, version: catalogError.version };
    const probed = await cachedCliVersion(config.cli, env, execCli);
    const probe = snapshotVersionOf(probed.error, probed.stdout);
    if (!("version" in probe)) return cliVersionUnanswered(probed.error, probed.stdout)
      ? { state: "unavailable", authUnverified: true }
      : { state: "unavailable", ...probe };
    const { version } = probe;
    const account = await accountOf();
    const { authenticated, mode } = account.unread ? {} : await probeCodexLogin(config.cli, account.env);
    // childEnv drops OPENAI_API_KEY; desktop billing follows the verified CLI login mode. On a home
    // the launcher knows whether an API key (C store) or a ChatGPT sign-in pays for the turns.
    // On a home the probe above runs outside any bot's sign-in store, so it reads "not signed in" even when
    // bots are signed in: ask the launcher whether the owner signed Codex in anywhere on this home (F4 C2).
    // Off a home this reads undefined, so the desktop keeps its own reading (authUnverified when unread).
    const signedInOnHome = (await cloudEngineSignedInSomewhere(DRIVER_KIND)) === true;
    if (signedInOnHome) return { state: "available", version, authenticated: true, setUpOnHome: true, billing: await codexCloudBilling() };
    const signIn = mode === "subscription" && process.env.MURAGE_CLOUD_ROLE !== "home" && !codexAddressMoved(account.env)
      ? codexSignInMark(account.env) : undefined;
    return { state: "available", version, ...(signIn ? { signIn } : {}), ...(authenticated === undefined ? { authUnverified: true as const } : { authenticated }), ...(process.env.MURAGE_CLOUD_ROLE === "home" ? { billing: await codexCloudBilling() } : mode === "subscription" || mode === "metered" ? { billing: mode } : {}) };
  };

  return withRequestDelivery(withCliMemoryLearning({
    instanceId,
    driverKind: DRIVER_KIND,
    displayName: input.displayName,
    enabled: input.enabled,
    planUsageReporter: "native-rpc",
    get models() {
      return models;
    },
    refreshModels: () => refreshModels(),
    accountEnvironment: async () => (await accountOf()).env,
    snapshot,
    adapter: {
      provider: DRIVER_KIND,
      mcpToolSurface: CODEX_TOOL_SURFACE,
      capabilities: {
        sessionModelSwitch: "unsupported",
        // H1-SENDLOCK: the learning turn's turn/start frame is written inside turn.fencedWrite
        fencedLearningWrite: true,
        computerMcp: true,
        localComputerMcp: true,
        composioMcp: true,
        agentsMcp: true,
        memoryMcp: true,
      customMcp: true,
        phoneMcp: true,
        browserMcp: true,
        images: true,
        // turn/start takes the app-server's ImageUserInput {type,url}; the
        // bytes ride a data: URL. See the input builder above.
        imagesInline: true,
        effortLevels: ["low", "medium", "high", "xhigh", "max"],
      },
      sendTurn,
      prewarm,
      holdIdle: async () => {
        idleHeld++;
        let confirmed = true;
        // A prewarm already starting meets the hold at its spawn, or parks and is closed on the spot (armIdle): let it end first.
        for (const threadId of [...new Set([...retained.keys(), ...active.keys()])]) {
          if (prewarming.has(threadId) && !(await prewarming.wait(threadId))) confirmed = false;
        }
        // An engine whose shutdown is not confirmed (false) is not idle: its files stay alone.
        const closed = await Promise.all([...retained.keys()].filter((threadId) => !active.has(threadId)).map((threadId) => closeRetained(threadId, "deletion-hold")));
        if (closed.some((ok) => ok === false)) confirmed = false;
        // A close still in flight, or a process that would not stop, means the engine may still be writing: not idle.
        if (!(await drainClosing()) || stuck.size > 0 || closingProcs.size > 0) confirmed = false;
        let released = false;
        return { confirmed, release: () => { if (!released) { released = true; idleHeld = Math.max(0, idleHeld - 1); } } };
      },
      interruptTurn: async (threadId, turnId) => {
        if (turnId && active.get(threadId)?.turnId !== turnId) return { closeConfirmed: false, reason: "stop-failed" };
        gate.ask(threadId, turnId);
        for (const p of preSlotStops) if (p.threadId === threadId) p.hit = true;
        // a process that survived an earlier Stop is retried here, and Stop reports failure until it is gone
        if (!active.has(threadId) && (!(await closeRetained(threadId, "stop")) || !(await retryStuck(threadId)))) throw new Error("codex shutdown is still pending; the process remains owned");
        // stop() is true only once the turn's process tree is confirmed gone (terminate, then the root's close): that is a close-confirmed
        // stop, and a caller that needs one (a refused lease's fallback interrupt, CODEX-LEASE-BUSY) releases the run on it. void when no
        // turn was running here: nothing observed closing, so a run still dispatching keeps its claim.
        const turn = active.get(threadId);
        if (!turn) return;
        if (await turn.stop("asked") === false) throw new Error("codex shutdown is still pending; the process remains owned");
        return { closeConfirmed: true };
      },
      onPostureChange: async (threadId) => { await active.get(threadId)?.onPostureChange?.(); },
      respondToRequest: async (threadId, requestId, decision) => {
        const turn = active.get(threadId);
        const finish = turn?.asks.get(requestId);
        if (!finish) return "unavailable"; // settled, timed out, or turn gone
        // Rule 72: the third identical narrowing denial in a turn is not delivered; the ask stays pending as the owner's card.
        const extra = decision as { source?: unknown; updatedInput?: unknown };
        if (extra.source === "narrow" && decision.behavior === "deny" && finish.narrowKey && narrowDenials.raiseCard(turn!.turnId, finish.narrowKey.tool, finish.narrowKey.text)) return "card" as never;
        if (!(await finish(decision.behavior, decision.message, "user", decision.answers, extra))) return "unavailable";
        return decision.behavior === "allow" ? "allowed-once" : decision.behavior === "answer" ? "answered" : "rejected";
      },
      hasSession: (threadId) => active.has(threadId),
      stopAll: async () => {
        gate.ask();
        for (const p of preSlotStops) p.hit = true;
        const stopped = await Promise.all([
          ...[...active.values()].map(({ stop }) => stop("asked")),
          ...[...retained.keys()].map((threadId) => closeRetained(threadId, "shutdown")),
        ]);
        if (!(await drainClosing())) stopped.push(false);
        if (stopped.includes(false)) throw new Error("codex shutdown is still pending; the processes remain owned");
      },
      onEvent: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    dispose: async () => {
      offOwnerAway();
      // STOP-NONACP-DISPOSE: the mark first, synchronously: every turn in the gate, and any that enters later, ends as the engine closing
      driverClosing = true;
      gate.close();
      for (const p of preSlotStops) p.closing = true;
      // "closing": a turn only this close stopped ends as the engine closing, never as the owner's Stop (CLOSE-STOP-1014)
      const stopping = Promise.all([
        ...[...active.values()].map(({ stop }) => stop("closing")),
        ...[...retained.keys()].map((threadId) => closeRetained(threadId, "shutdown")),
      ]).then((results) => ({ results }), (error: unknown) => ({ error }));
      // the turns end within the existing close bound; one still open at the bound (a detached startup held at an await, a stop that does
      // not confirm) ends closing here, before the listeners can clear
      const open = await gate.drain(providerCloseDeadlineMs());
      gate.settleOutstanding(open);
      const outcome = await stopping;
      if ("error" in outcome) throw outcome.error;
      const stopped = outcome.results;
      if (!(await drainClosing())) stopped.push(false);
      if (stopped.includes(false)) throw new Error("codex shutdown is still pending; listeners remain attached");
      listeners.clear();
    },
  }), answerTransport);
},
};
