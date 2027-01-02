import { pinEngineAccount } from "../engine-account-env.ts";
import { mergeModelCatalog } from "../model-catalog-refresh.ts";
import { askExecWipe, deliverWipeGuardTerminal, wipeGuardTurnEnvironment } from './murage-exec-wipe.ts';
import { notOwnersTurn } from "./outsider-turn.ts";
import { resolveModelLabel } from "../../shared/model-label.ts";
import { connectedAppsServerName } from '../../shared/connected-app-names.ts';
import { guardEngineRelease } from '../decision/provider-release.ts';
import { boundedToolInput } from '../approval-text.ts';
import { noLimitsPowerRetry, SEATBELT_LAUNCH_ATTEMPTS, takeNoLimitsPowerFallbackNotice } from "../host-power.ts";
import { deliverNative, type NativeAskSlot } from './native-ask.ts';
import { RequestTransport } from './request-transport.ts';
import { withRequestDelivery } from "./request-delivery.ts";
import { HOOK_LOADER, type CanonSet } from "../hook-canon.ts";
import { shellArg } from "../hook-shell-arg.ts";
import { HookRepairFailed } from "./scoped-cli-home.ts";
import { canonFile, prepareHookCanon, releaseHookCanon, ownHookCanon, checkHookCanon, checkAllHookCanon, HOOK_CHECK_DENIED } from "../hook-safety.ts";
import { registerBusyloopRequestSite, fluxRouteFor, noFluxTraffic } from "../../shared/flux-route.ts";
import { registerBusyloopPayloadSite } from "../../shared/flux-route.ts";
import { assertConsumingMountAdmission } from "./mcp-mounts.ts";
import { assertNativeIngressAdmission } from "./engine-input.ts";
import { engineJsonLine } from "./engine-wire.ts";
import { bindRefusalTurn, composeClose, fencedOf, fencedRefusalRegistry, fencedSubmit, isMemoryRefusal, refusalFor, type CloseResult, type FencedRefusal, type RefusalOwner } from "./engine-input.ts";
import { DENY_TIMEOUT_NOTE } from "./hook-control.ts";
import { EngineInputRevoked } from "./engine-input.ts";
import { ENGINE_OWN_REFUSAL, refuseEngineOwnTurn } from "../consuming-turn-response.ts";
import { LEDGER_REFUSAL_LINE } from "../ledger-refusal.ts";
import { CliMountRelay, mountedTurn } from "./cli-mount-relay.ts";
import { AsyncLocalStorage } from "node:async_hooks";
import { botFolderOrThrow, programFolderOrThrow } from "../bot-folder.ts";
import { oneShots } from "../engine-one-shots.ts";
import { cloudTurnBot, cloudTurnEnvironment, cloudTurnRender, TURN_SIGNIN_EPOCH } from "../cloud-home/turn-process.ts";
import { cloudRenderMcp } from "../cloud-home/engine-render.ts";
import { cloudEngineSignedInSomewhere, forgetBotSignIns } from "../cloud-home/signin-status.ts";
import { markCloudSigninRefused, queryCloudBotState } from "../cloud-home/bot-state.ts";
import { NEUTRAL_TOOL_SURFACE, renderMurageTurn } from "../murage-tool-surface.ts";
// Antigravity driver — Google's `agy` CLI in headless stream-JSON mode,
// modeled on claude.ts but fully self-contained. Per-turn CLI process; the conversation continues across
// turns via `--conversation <id>` (the resumeCursor is agy's conversation_id).
// Stream-JSON input requires agy 1.1.15 or newer.
//
// Unlike claude, print mode has NO interactive permission channel. At Auto and
// Full access a Murage PreToolUse hook relays every tool call to the broker
// (antigravity-relay.ts). `--mode accept-edits` allows file edits but
// auto-denies shell (`run_command` comes back as a tool ERROR); the default
// `request-review` auto-denies; `--dangerously-skip-permissions` (fullAuto)
// approves everything. Real per-action approval cards are a future path via
// native ACP (agy issue #31), which would reuse acp/core.ts like grok/gemini.
//
// MCP tools: agy has no per-turn MCP flag, so each turn runs agy with a
// Murage-owned HOME (antigravity-scope.ts): the owner's real home mirrored as
// symlinks minus their personal MCP servers, plugins, hooks, skills, workflows
// and instruction files, plus a scoped mcp_config.json holding only the bot's
// computer (cloud box / Local VM / VPS), teammate tools and mounted servers.
// The owner's own ~/.gemini is never written to for tools. Full-auto
// instances only; the host desktop stays off (no approval channel in print
// mode, ever).
import { registerIntake } from "../harness/intake.ts";
import { awaitCliRootClose, awaitCliTreeStopped, cliVersionReader, describeSpawnFailure, engineJob, execCli, killCliTree, spawnCli, HOST_POWER_CODE, hostPowerMessage, hostPowerRefused } from "../procs.ts";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { DATA_DIR, stripRoutingEnv, stripWorkspaceCredentialEnv } from "../config.ts";
import { computerProxyEnv } from "../container-computer.ts";
import { augmentedPath } from "../env-path.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import { decodeInjectId } from "./local-inject.ts";
import { cliSig } from "./isolation-cache.ts";
import { engineFolderUnavailable } from "./scoped-cli-home.ts";
import { buildAntigravityScopedHome, recoverAllScopedHomes, removeAntigravityLegacyMcpEntries } from "./antigravity-scope.ts";

import type { ChildProcess } from "node:child_process";
import type {
  DriverCreateInput,
  ModelCatalog,
  ProviderDriver,
  ProviderInstance,
  ProviderSnapshot,
  RuntimeEvent,
  RuntimeEventListener,
  SendTurnInput,
} from "../contracts.ts";
import { newEventId, newId } from "../contracts.ts";
import { appendNative } from "./native.ts";
import { customMountEntries } from "../custom-mcp-mounts.ts";
import { engineClosedLine } from "./stop-copy.ts";
import { createStopGate, GateStopped, type Classify, type GateEntry } from "./stop-gate.ts";
import { providerCloseDeadlineMs, TurnTeardowns } from "./child-teardown.ts";
import { EngineStderrCapture, acpEngineExitStderrText, acpEngineStderrCapture, acpStopReasonMessage, engineStderrRedacted } from "./acp/core.ts";
import { ASK_STOP_NOTE, ASK_STOP_PROMPT, ASK_STOP_REASON, replyCarriesAskStopNote } from "./ask-stop.ts";
import { ANTIGRAVITY_RELAY_ASK_MS, antigravityMountRecords, antigravityLauncherMasks, antigravityRelayAsk, antigravityWorkspaceHookFiles, awaitRelayHookLoaded, CLOUD_BROKER_DIR as DEFAULT_CLOUD_BROKER_DIR, launcherPlaceholder, openAntigravityRelay, type AntigravityRelay } from "./antigravity-relay.ts";
/** Test-only: the folder a Cloud home's relay socket and log live in (default: the home's own broker folder). */
let brokerDirForTests: string | undefined;
export function setAntigravityBrokerDirForTests(dir: string | undefined): void { brokerDirForTests = dir; }
import { AGY_SIGNIN_STOP_REASON, agyAuthFromResult, agyAuthFromStderr, agySigninProviderError } from "./antigravity-auth.ts";
import type { HookAnswer, HookDelivery } from "./codex-hook.ts";
import { wakeAwareTimeout } from "../sleep-clock.ts";
import { stepCalled } from "../step-detail.ts";
import { engineNotClosedSentence } from "../direct-late-close.ts";

/** What the owner reads when agy ends a turn with a status other than SUCCESS: agy's own words when it gave any, else
 * the status in plain words that name the AI, as the ACP engines say it (acpStopReasonMessage), never a bare
 * "Model turn failed: <status>" (upstream d67c1b335 + 2d3990788). The status itself stays the turn's stop reason. */
export function antigravityResultFailure(payload: { message?: unknown; error?: unknown; status?: unknown }): string {
  if (typeof payload.message === "string" && payload.message) return payload.message;
  if (typeof payload.error === "string" && payload.error) return payload.error;
  const status = typeof payload.status === "string" ? payload.status.trim().toLowerCase() : "";
  const reason = status === "max_turns" || status === "max_steps" ? "max_turn_requests" : status === "max_output_tokens" ? "max_tokens" : status;
  return acpStopReasonMessage("Antigravity", reason);
}
/** Shown when agy ran under accept-edits, denied an action (a shell command) and wrote no reply. At Auto and Full
 *  access agy runs commands through Murage's check (antigravity-relay.ts), so this line is left for a turn that ran
 *  in accept-edits anyway: an instance that does not skip agy's own permissions, or a turn whose check could not be
 *  set up. An Ask turn shows ASK_STOP_NOTE instead. */
export const ANTIGRAVITY_DENIED_NOTE =
  "Antigravity could not run a command on this turn, so it stopped without a reply.";
/** Shown when agy started without Murage's check loaded: the turn is refused before the prompt reaches it. */
export const ANTIGRAVITY_SAFETY_RELAY_UNAVAILABLE =
  "Antigravity could not start tool checks. Try again or switch engine.";
export const ANTIGRAVITY_HOOK_NOT_LOADED =
  "Antigravity did not load Murage's check for commands and tools, so Murage did not start this turn. Try again; if it keeps happening, update Antigravity with `agy update`.";
/** Shown when the turn's folder has its own Antigravity hooks file: agy would load it beside Murage's check (agy 1.4.4
 *  has no switch to leave it out), so an Auto or Full access turn runs as at Ask instead. */
export const antigravityWorkspaceHooksNote = (file: string): string =>
  `This project has its own Antigravity hooks file (${file}). Antigravity would run it beside Murage's check, so this turn runs as at Ask: it can read and plan, not make changes. Remove or rename that file to use Auto or Full access.`;
/** The Ask prompt for a turn run as at Ask because of the folder's own hooks file: Ask's limits, without its closing
 *  line, which tells the owner to choose Auto (they are on it; the folder's line names what to change). */
const ANTIGRAVITY_FOLDER_HOOKS_ASK_PROMPT = [
  "[Murage: this bot is at the Ask level for this turn. You can read files and plan, but you cannot change files or run commands.",
  "If the request needs a change or a command, do not attempt it: say what you would do.]",
].join(" ");
/** Shown when agy's log names a hooks file that is not Murage's: the turn is refused before the prompt reaches agy. */
export const antigravityForeignHooksNote = (file: string): string =>
  `Antigravity loaded a hooks file that is not Murage's (${file}), so Murage did not start this turn.`;
/** Shown when agy ran a tool that never reached Murage's check: the turn is stopped at once. */
export const ANTIGRAVITY_HOOK_SKIPPED =
  "Antigravity ran a tool without Murage's check, so Murage stopped this turn.";

const DRIVER_KIND = "antigravityAgent";
export const ANTIGRAVITY_STREAM_INPUT_MIN_VERSION = "1.1.15";
/** agy's own `--print-timeout` (a Go duration, default 5m) ends print mode
 * after that long however busy the turn is. Set past the longest silence
 * limit an owner can choose (24 hours), so a turn is stopped only by the
 * thread's silence watch, the owner's Stop or a budget stop. */
export const ANTIGRAVITY_PRINT_TIMEOUT = "8760h";

/** The stopReason of an Ask turn Murage ended because a change ran anyway: a stop (turnStopped), never finished work,
 *  and not "cancelled" (the owner's Stop), so the chat shows ASK_STOP_NOTE and no "Stopped by you". */
export const ANTIGRAVITY_ASK_STOP_REASON = ASK_STOP_REASON;

/** The Ask hard stop for agy (./ask-stop.ts). `--mode accept-edits` writes with no ask, and the 1.0.3 real-CLI probe
 * saw it run shell commands too. On an Ask turn the scoped home carries one Murage-owned
 * `hooks.json` PreToolUse hook (matcher "*") that allows only the read tools below and denies every other tool
 * before it runs, with ASK_STOP_NOTE as its reason (agy 1.4.4: a denied run_command and write_file never ran;
 * read_file still read; a hook that fails or crashes also blocks the tool). Names are agy's hook and stream names
 * (read_file, write_file, run_command, ...), not the tool list `init` prints. */
export const ANTIGRAVITY_ASK_READS = [
  "read_file", "view_file", "list_dir", "list_directory", "grep_search", "find_by_name",
  "view_file_outline", "view_code_item", "view_content_chunk", "search_web",
] as const;

/** The hook program. Fail closed: anything it cannot read as one of the allowed reads is denied. */
export const ANTIGRAVITY_ASK_HOOK_SOURCE = `"use strict";
const READS = new Set(${JSON.stringify(ANTIGRAVITY_ASK_READS)});
const REASON = ${JSON.stringify(ASK_STOP_NOTE)};
let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { raw += chunk; });
process.stdin.on("end", () => {
  let name = "";
  try { const call = JSON.parse(raw); name = call && call.toolCall && typeof call.toolCall.name === "string" ? call.toolCall.name : ""; } catch { name = ""; }
  process.stdout.write(JSON.stringify(READS.has(name) ? { decision: "allow" } : { decision: "deny", reason: REASON }));
});
`;

/** Write the hook program under Murage's data dir (once per content) and return the hooks.json an Ask turn's scoped
 *  home carries. The hook runs as `<this program> <script>`; the child gets ELECTRON_RUN_AS_NODE so a packaged app
 *  runs it as node. agy runs a hook through `sh -c` (Windows: `cmd /c`, which keeps an outer pair of quotes). */
export function antigravityAskStopHooks(dataDir = DATA_DIR, execPath = process.execPath, platform: NodeJS.Platform = process.platform, keep?: (set: CanonSet) => void): string {
  const dir = join(dataDir, "native", "antigravity-ask");
  const script = join(dir, `ask-hook-${createHash("sha256").update(ANTIGRAVITY_ASK_HOOK_SOURCE).digest("hex").slice(0, 16)}.cjs`);
  const layer = platform === "win32" ? "cmd" : "posix";
  const quoted = `${shellArg(execPath, layer, "Antigravity")} -e "${HOOK_LOADER.antigravity}" ${shellArg(script, layer, "Antigravity")} ${createHash("sha256").update(ANTIGRAVITY_ASK_HOOK_SOURCE).digest("hex")}`;
  const canon = prepareHookCanon([canonFile(script, ANTIGRAVITY_ASK_HOOK_SOURCE, "script", "antigravity", join(dataDir, "native"))], "V-A3", "Antigravity");
  if (keep) keep(canon); else releaseHookCanon(canon);
  const command = platform === "win32" ? `"${quoted}"` : quoted;
  return `${JSON.stringify({ "murage-ask-stop": { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command, timeout: 15 }] }] } }, null, 2)}\n`;
}

/** The owner's real home, which the scoped homes mirror. */
const realHomeOf = (env: Record<string, string | undefined>): string => env.HOME || env.USERPROFILE || homedir();
/** Murage-owned parent of the per-turn scoped homes. */
const antigravityScopeRoot = (): string => join(DATA_DIR, "native", "antigravity-scope");
let antigravityStartupCleanupDone = false;

export function supportsAntigravityStreamInput(version: string | null): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version?.trim() ?? "");
  if (!match) return false;
  const actual = match.slice(1).map(Number);
  const minimum = ANTIGRAVITY_STREAM_INPUT_MIN_VERSION.split(".").map(Number);
  for (let index = 0; index < minimum.length; index += 1) {
    if (actual[index] !== minimum[index]) return actual[index] > minimum[index];
  }
  return true;
}

export interface AntigravityConfig {
  cli: string;
  fullAuto: boolean;
}

// Fallback catalog, retaining the agy 1.4.3 rows and exact slugs published at
// https://antigravity.google/docs/cli/headless/#select-a-model-effort-or-agent
// (2026-11-14; Gemini 4 Neon, Gemini Helium and Orchestrator (Neon) from the
// same page on 2026-12-23). The running agy's own list (read in refreshModels) wins
// over this whenever it answers.
export const STATIC_ANTIGRAVITY_MODELS: ModelCatalog = {
  default: "gemini-4-argon-high",
  options: [
    { id: "gemini-4-argon-high", label: "Gemini 4 Argon (High)" },
    { id: "gemini-4-argon-medium", label: "Gemini 4 Argon (Medium)" },
    { id: "gemini-4-argon-low", label: "Gemini 4 Argon (Low)" },
    { id: "gemini-3.8-flash-high", label: "Gemini 3.8 Flash (High)" },
    { id: "gemini-3.8-flash-medium", label: "Gemini 3.8 Flash (Medium)" },
    { id: "gemini-3.8-flash-low", label: "Gemini 3.8 Flash (Low)" },
    { id: "claude-opus-5-5-high", label: "Claude Opus 5.5 (High)" },
    { id: "claude-opus-5-5-medium", label: "Claude Opus 5.5 (Medium)" },
    { id: "claude-opus-5-5-low", label: "Claude Opus 5.5 (Low)" },
    { id: "claude-sonnet-5-5-high", label: "Claude Sonnet 5.5 (High)" },
    { id: "claude-sonnet-5-5-medium", label: "Claude Sonnet 5.5 (Medium)" },
    { id: "claude-sonnet-5-5-low", label: "Claude Sonnet 5.5 (Low)" },
    { id: "gpt-oss-120b-medium", label: "GPT-OSS 120B (Medium)" },
    { id: "gemini-4-carbon-high", label: "Gemini 4 Carbon (High)" },
    { id: "gemini-4-carbon-medium", label: "Gemini 4 Carbon (Medium)" },
    { id: "gemini-4-carbon-low", label: "Gemini 4 Carbon (Low)" },
    { id: "gemini-4-hydrogen-xhigh", label: "Gemini 4 Hydrogen (XHigh)" },
    { id: "gemini-4-hydrogen-high", label: "Gemini 4 Hydrogen (High)" },
    { id: "gemini-4-hydrogen-medium", label: "Gemini 4 Hydrogen (Medium)" },
    { id: "gemini-4-hydrogen-low", label: "Gemini 4 Hydrogen (Low)" },
    { id: "gemini-4-neon-xhigh", label: "Gemini 4 Neon (XHigh)" },
    { id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)" },
    { id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)" },
    { id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)" },
    { id: "gemini-helium-xhigh", label: "Gemini Helium (XHigh)" },
    { id: "gemini-helium-high", label: "Gemini Helium (High)" },
    { id: "gemini-helium-medium", label: "Gemini Helium (Medium)" },
    { id: "gemini-helium-low", label: "Gemini Helium (Low)" },
    { id: "gemini-pro-orchestrator", label: "Orchestrator (Carbon)" },
    { id: "gemini-pro-orchestrator-argon", label: "Orchestrator (Argon)" },
    { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
    { id: "gemini-3.7-flash-high", label: "Gemini 3.7 Flash (High)" },
    { id: "gemini-3.7-flash-medium", label: "Gemini 3.7 Flash (Medium)" },
    { id: "gemini-3.6-flash-high", label: "Gemini 3.6 Flash (High)" },
    { id: "gemini-3.6-flash-medium", label: "Gemini 3.6 Flash (Medium)" },
    { id: "gemini-3.1-pro-high", label: "Gemini 3.1 Pro (High)" },
  ],
};

/** Parse `agy models` output: "<id>\t<label>" per line; other lines (progress text) are ignored. */
export function parseAntigravityModelsOutput(stdout: string): Array<{ id: string; label: string }> {
  const rows: Array<{ id: string; label: string }> = [];
  for (const line of stdout.split(/\r?\n/)) {
    const [id, ...rest] = line.split("\t");
    if (!id || rest.length === 0 || !AGY_MODEL_ID.test(id.trim())) continue;
    rows.push({ id: id.trim(), label: resolveModelLabel(id.trim(), { catalogLabel: rest.join(" ") }) });
  }
  return rows;
}

/** The catalog agy itself reported; the default is the static default when listed, else the first row. */
export function catalogFromAgyList(rows: Array<{ id: string; label: string }>, base: ModelCatalog = STATIC_ANTIGRAVITY_MODELS): ModelCatalog {
  if (!rows.length) return base;
  const has = rows.some((row) => row.id === base.default);
  return { default: has ? base.default : rows[0]!.id, options: rows.map((row) => ({ ...row, label: resolveModelLabel(row.id, { catalogLabel: row.label }) })), source: "live" };
}

function antigravityEnvironment(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...cloudTurnEnvironment("antigravity", { ...process.env, ...overrides }), PATH: augmentedPath() };
  // The harness process may hold workspace credentials injected by the
  // desktop shell. Antigravity uses its own login, so none belong in any of
  // its turn, snapshot, or helper children.
  stripWorkspaceCredentialEnv(env);
  // agy uses its own login and reads none of these today, but this is the
  // fifth `...process.env` spread reaching a live CLI: keep the whole set of
  // spawn paths uniform rather than relying on that staying true.
  stripRoutingEnv(env);
  pinEngineAccount(env);
  return env;
}

const AGY_MODEL_ID = /^[a-z0-9][a-z0-9._:/-]*$/i;

function extrasFromUnknown(value: unknown): Array<{ id: string; label: string }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (typeof item === "string") return AGY_MODEL_ID.test(item) ? [{ id: item, label: item }] : [];
    if (!item || typeof item !== "object") return [];
    const row = item as { id?: unknown; model?: unknown; name?: unknown; displayName?: unknown };
    const id = typeof row.id === "string" ? row.id : typeof row.model === "string" ? row.model : "";
    if (!AGY_MODEL_ID.test(id)) return [];
    const label = typeof row.name === "string" ? row.name : typeof row.displayName === "string" ? row.displayName : id;
    return [{ id, label }];
  });
}

/** Extra ids from ~/.gemini/antigravity-cli/settings.json, if the user added any. */
export function readAntigravityModelCatalog(env: Record<string, string | undefined> = process.env) {
  const home = env.HOME || env.USERPROFILE || homedir();
  let settings: Record<string, unknown> = {};
  try {
    settings = registerBusyloopPayloadSite("read", JSON.parse(
      readFileSync(join(home, ".gemini", "antigravity-cli", "settings.json"), "utf8"),
    )) as Record<string, unknown>;
  } catch {
    return STATIC_ANTIGRAVITY_MODELS;
  }
  const extras = [
    ...extrasFromUnknown(settings.availableModels),
    ...extrasFromUnknown(settings.customModels),
    ...extrasFromUnknown(settings.extraModels),
  ];
  if (typeof settings.model === "string") extras.push(...extrasFromUnknown([settings.model]));
  const options = STATIC_ANTIGRAVITY_MODELS.options.map((option) => ({ ...option }));
  const seen = new Set(options.map((option) => option.id));
  for (const extra of extras) {
    if (seen.has(extra.id)) continue;
    seen.add(extra.id);
    options.push({ id: extra.id, label: extra.label, custom: true });
  }
  return { default: STATIC_ANTIGRAVITY_MODELS.default, options };
}

// ── computer MCP mount ──────────────────────────────────────────────────
// agy has no per-session MCP flag and no project-level MCP config: verified
// against agy 1.1.19, whose embedded docs list exactly two locations — the
// global `~/.gemini/config/mcp_config.json` and per-plugin files — and whose
// `agy mcp list` ignores `.gemini/{settings,mcp_config}.json` in the cwd.
// So Murage tools are mounted by upserting two reserved keys into the global file
// right before each spawn: every other key of the user's config is
// preserved, and a file that cannot be read or parsed is refused — the turn
// fails with repair guidance and the file keeps its bytes — rather than being
// rebuilt from a fresh object (the ensureOpenCodeInjectModel discipline, 0.1.52 A8).
export const ANTIGRAVITY_COMPUTER_MCP_KEY = "murage-computer";
export const ANTIGRAVITY_AGENTS_MCP_KEY = "murage-agents";
export const ANTIGRAVITY_BROWSER_MCP_KEY = "murage-browser";
/** The owner's own servers ride the same global file under this prefix, so one
 * of theirs named like a server of the owner's own agy config never collides,
 * and a stale one left by a crashed turn can be found and removed. */
export const ANTIGRAVITY_CUSTOM_MCP_PREFIX = "murage-custom-";

export interface AntigravityMcpServer {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** Backward-compatible name retained for callers of the computer-only helper. */
export type AntigravityComputerMcpServer = AntigravityMcpServer;

export interface AntigravityMcpServers {
  [ANTIGRAVITY_COMPUTER_MCP_KEY]?: AntigravityMcpServer;
  [ANTIGRAVITY_AGENTS_MCP_KEY]?: AntigravityMcpServer;
  [key: string]: AntigravityMcpServer | undefined;
}

/** Fields that time a step rather than say what it did. */
const STEP_TIME_KEYS = new Set(["timestamp", "ts", "time", "created_at", "createdAt", "updated_at", "updatedAt", "elapsed_ms", "duration_ms"]);
/** A step's identity and content, without its clock: the same state sent
 * again is not new work, a step whose content grows is. Hashed, so a long
 * turn of growing snapshots keeps a few bytes per step, not the snapshots. */
function stepFingerprint(payload: unknown): string {
  const content = JSON.stringify(payload, (key, value) => (STEP_TIME_KEYS.has(key) ? undefined : value)) ?? "";
  return createHash("sha256").update(content).digest("base64");
}

/** The computer MCP server for this turn, or null when the turn has none.
 * Cloud boxes go through Murage's REST-to-MCP adapter (the same spec
 * claude.ts and codex.ts build); Local VM and VPS connections arrive as a
 * ready-made Cua Driver stdio command and pass through unchanged. */
export function antigravityComputerMcpServer(
  integrations: SendTurnInput["integrations"],
): AntigravityComputerMcpServer | null {
  const computer = integrations?.computer;
  if (computer) {
    const proxyEnv = computerProxyEnv(computer);
    return {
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
    };
  }
  const local = integrations?.localComputer;
  if (local) return { command: local.command, args: local.args, env: { ...local.env } };
  return null;
}

/** The teammate MCP server for this turn, or null when the turn has none. */
export function antigravityAgentsMcpServer(
  integrations: SendTurnInput["integrations"],
): AntigravityMcpServer | null {
  const agents = integrations?.agents;
  if (!agents) return null;
  return { command: agents.command, args: [...agents.args], env: { ...agents.env } };
}

/** The owner's own servers for this turn, keyed under the custom prefix, with
 * Murage's part of each environment already merged. */
export function antigravityCustomMcpServers(integrations: SendTurnInput["integrations"]): AntigravityMcpServers {
  const servers: AntigravityMcpServers = {};
  for (const mount of customMountEntries(integrations?.custom)) {
    servers[`${ANTIGRAVITY_CUSTOM_MCP_PREFIX}${mount.name}`] = { command: mount.command, args: [...mount.args], env: { ...mount.env } };
  }
  return servers;
}

/** Build every Murage-owned agy MCP entry for one turn. */
export function antigravityMcpServers(integrations: SendTurnInput["integrations"]): AntigravityMcpServers {
  const servers: AntigravityMcpServers = {};
  const computer = antigravityComputerMcpServer(integrations);
  const agents = antigravityAgentsMcpServer(integrations);
  if (computer) servers[ANTIGRAVITY_COMPUTER_MCP_KEY] = computer;
  if (agents) servers[ANTIGRAVITY_AGENTS_MCP_KEY] = agents;
  if (integrations?.browser) servers[ANTIGRAVITY_BROWSER_MCP_KEY] = { ...integrations.browser };
  if (integrations?.memory) servers['murage-memory'] = { ...integrations.memory };
  if (integrations?.composio) servers[connectedAppsServerName(integrations.composio.env)] = { ...integrations.composio };
  Object.assign(servers, antigravityCustomMcpServers(integrations));
  return servers;
}

function decodeConfig(raw: unknown): AntigravityConfig {
  const o = (raw ?? {}) as Record<string, unknown>;
  if (o.cli !== undefined && typeof o.cli !== "string") {
    throw new Error(`antigravity: invalid cli ${JSON.stringify(o.cli)}`);
  }
  if (o.fullAuto !== undefined && typeof o.fullAuto !== "boolean") {
    throw new Error(`antigravity: invalid fullAuto ${JSON.stringify(o.fullAuto)}`);
  }
  return {
    cli: typeof o.cli === "string" ? o.cli : "agy",
    // Default fullAuto to TRUE: agy's headless print harness invokes tools even
    // for trivial prompts and, with no interactive approval channel, auto-denies
    // them — producing no output, so a non-fullAuto bot's turns frequently fail.
    // Default to fullAuto for a usable bot; per-action consent returns with the
    // ACP v2 path. Still throws above on a non-boolean fullAuto.
    fullAuto: o.fullAuto === undefined ? true : o.fullAuto === true,
  };
}

/** Final stream-json user envelope; stdin receives this exact string. */
export function serializeAntigravityInput(message: unknown, beforeWrite?: () => void): string {
  return engineJsonLine(message, beforeWrite);
}

export const AntigravityDriver: ProviderDriver<AntigravityConfig> = {
  driverKind: DRIVER_KIND,
  // Named for what people look for in the engine list (upstream OpenMausBot #3173, Apache-2.0).
  metadata: { displayName: "Google Gemini (Antigravity)", supportsMultipleInstances: true },
  install: {
    command: {
      darwin: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
      linux: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
      win32: "irm https://antigravity.google/cli/install.ps1 | iex",
    },
    signInCommand: "agy",
    docsUrl: "https://github.com/google-antigravity/antigravity-cli#installation",
  },
  models: STATIC_ANTIGRAVITY_MODELS,
  decodeConfig,
  defaultConfig: () => decodeConfig({}),

  async create(input: DriverCreateInput<AntigravityConfig>): Promise<ProviderInstance> {

    // The engine as Settings names this instance, for every line the chat shows.
    const ENGINE = input.displayName?.trim() || "Antigravity";
    const { instanceId, config } = input;
    const environment = () => antigravityEnvironment(input.environment);
    let models = STATIC_ANTIGRAVITY_MODELS;
    let lastListed: ModelCatalog | undefined;
    let pendingCatalog: Promise<void> | undefined;
    const loadModels = async () => {
      try {
        // No local server rows (0.1.52 spec E3): agy takes only `--model <id>`
        // and has no base-URL or key input, so a local pick never reached the
        // local host. Hidden rather than listed and failing later.
        const env = environment();
        const resolved = readAntigravityModelCatalog(env);
        // An incomplete listing must not displace a choice the owner already saw.
        const listed = await new Promise<string>((resolve) => {
          try {
            execCli(config.cli, ["models"], { timeout: 8000, env }, (err, stdout) => resolve(err ? "" : String(stdout)));
          } catch { resolve(""); }
        });
        const live = parseAntigravityModelsOutput(listed);
        if (live.length) {
          const listed = catalogFromAgyList(live);
          lastListed = mergeModelCatalog(lastListed ?? { ...resolved, default: listed.default }, listed);
        }
        if (lastListed) {
          const fromAgy = lastListed;
          const seen = new Set(fromAgy.options.map((option) => option.id));
          const custom = resolved.options.filter((option) => option.custom && !seen.has(option.id));
          models = { default: fromAgy.default, options: [...fromAgy.options, ...custom], source: live.length ? "live" : "static" };
        } else if (resolved.options.length) models = resolved;
      } catch {
        // Keep the last usable catalog when settings.json is unreadable.
        models = { ...models, source: "static" };
      }
    };
    const refreshModels = (): Promise<void> => {
      pendingCatalog ??= loadModels().finally(() => { pendingCatalog = undefined; });
      return pendingCatalog;
    };
    await refreshModels();
    // Versions before 1.0.2 mounted Murage's tools in the owner's own global
    // mcp_config.json. Take Murage's entries (and only those) back out, once.
    // The scoped homes of a crashed run are reconciled into the real home (or
    // kept), once per server process: never simply deleted, so a login agy
    // refreshed or a conversation it started in that run is not lost.
    if (!antigravityStartupCleanupDone) {
      antigravityStartupCleanupDone = true;
      try { recoverAllScopedHomes(antigravityScopeRoot()); } catch { /* best effort */ }
    }
    try { removeAntigravityLegacyMcpEntries(realHomeOf(environment())); } catch { /* the file keeps its bytes */ }
    const listeners = new Set<RuntimeEventListener>();
    // one active turn per thread; a second send while busy is a caller bug
    const answerTransport = new RequestTransport();
    const active = new Map<string, { stop: () => void; close: () => void; confirmed?: () => Promise<boolean>; turnId: string; noLimits: () => boolean; asks: Map<string, (behavior: "allow" | "deny", source: "user" | "timeout" | "system", message?: string) => Promise<boolean>> }>();
    /** LLD-agy: a turn settled in lease mode keeps its stop confirmation here, so the lease's port close (which arrives after the
     * settle removed the live entry) confirms the child's stop instead of finding no turn. */
    const leaseClosing = new Map<string, { turnId: string; confirmed: () => Promise<boolean> }>();
    const pending = new Set<string>();
    let disposed = false;
    let verifiedVersion: string | null | undefined;
    const probeVersion = (env: NodeJS.ProcessEnv) =>
      new Promise<{ err: Error | null; stdout: string }>((resolve) => {
        execCli(config.cli, ["--version"], { timeout: 8000, env }, (err, stdout) => resolve({ err, stdout }));
      });
    const readVersion = async (env: NodeJS.ProcessEnv) => {
      const { err, stdout } = await probeVersion(env);
      return err ? null : stdout.trim();
    };
    // Upstream #3433: a slow probe keeps the last version; only a real miss reads as not installed.
    const snapshotVersionOf = cliVersionReader(config.cli);
    // The CLI file the version came from: replaced by `agy update`, it is re-probed; otherwise never.
    let verifiedCliSig = "";
    const versionForTurn = async (env: NodeJS.ProcessEnv) => {
      if (verifiedVersion && cliSig(config.cli, env) !== verifiedCliSig) verifiedVersion = undefined;
      if (!verifiedVersion) {
        verifiedVersion = await readVersion(env);
        if (verifiedVersion) verifiedCliSig = cliSig(config.cli, env);
      }
      return verifiedVersion;
    };
    // every live agy child, tracked independently of `active`: a child can
    // hang AFTER emitting `result` (so it's already removed from `active`), and
    // dispose()/stopAll() must still be able to reap it. Removed on process exit.
    const children = new Set<ChildProcess>();
    const powerSession = {};
    const closeFinalizers = new Map<ChildProcess, () => void>();
    const mountedRelays = new Map<string, CliMountRelay>();
    /** memred3: turns a Stop ended while starting, before agy was spawned (TurnTeardowns.launchedNothing). */
    const unlaunched = new TurnTeardowns();

    const emissionSource = new AsyncLocalStorage<SendTurnInput["sourceContext"]>();
    const emit = (event: RuntimeEvent, source = emissionSource.getStore()) => {
      if (deliverWipeGuardTerminal(event, terminal => emit(terminal, source))) return;
      for (const l of [...listeners]) l(event, source);
    };

    // The shared stop owns POSIX escalation; retain finalizers until its
    // group confirmation. Windows keeps taskkill plus root-close semantics.
    const reapChildren = async () => {
      const stopped = await Promise.all([...children].map(async (child) => {
        killCliTree(child);
        const confirmed = await awaitCliTreeStopped(child);
        // CLOSE-STOP-1014: on Windows the empty job confirms the tree gone before the root's close lands, and the finalizer that
        // ends the turn is registered by that close: wait for it (bounded), so dispose never clears its listeners ahead of the end.
        if (confirmed && !closeFinalizers.has(child)) await awaitCliRootClose(child);
        if (confirmed) closeFinalizers.get(child)?.();
        return confirmed;
      }));
      if (stopped.includes(false)) throw new Error("Antigravity shutdown is still pending; its processes remain owned");
      for (const [turnId, relay] of mountedRelays) {
        if (!(await relay.finish())) throw new Error("MOUNT_RELAY_STOP_UNCONFIRMED");
        mountedRelays.delete(turnId);
      }
    };
    const base = (threadId: string, turnId: string) => ({
      eventId: newEventId(),
      provider: DRIVER_KIND,
      threadId,
      turnId,
      createdAt: new Date().toISOString(),
    });

    // STOP-NONACP (design r3 + r3.1 + r4): ONE stop gate. Antigravity keeps its ruled pre-prompt shape: an ending before the
    // prompt is one turn.completed with no turn.started: the gate announces a start only at markStarted (mark-only), never at finish.
    const gate = createStopGate({
      engineName: ENGINE,
      announceStart: "mark-only",
      emit: (event, source) => {
        // Detached startup retries outlive sendTurn's finally. Every gate
        // ending must free their admission slot before observers can resend.
        if (event.type === "turn.completed" && typeof event.threadId === "string") pending.delete(event.threadId);
        emit(event as unknown as RuntimeEvent, source as SendTurnInput["sourceContext"]);
      },
      base: (threadId, turnId) => base(threadId, turnId),
    });
    // A rejection with no mark stays a rejection (a fence refusal, a folder that cannot be scoped); no verdict comes from a throw.
    const classify: Classify = () => null;

    const startTurn = async (turn: SendTurnInput, entry: GateEntry, turnId: string, relayAttempt = 0, powerRetries = 0): Promise<{ turnId: string }> => {
      const originalTurn = turn;
      assertNativeIngressAdmission(turn, "antigravity");
      const boundMounted = (turn.releaseBinding ?? null) !== null && mountedTurn(turn);
      let mountRelay: CliMountRelay | undefined;
      // Murage's Full access still stops before deleting outside its folder,
      // paying and messaging someone new (server/stop-line.ts). Print mode has
      // no way to ask, so agy's own permissions are skipped on a bot turn only
      // with Murage's relay hook in front of every tool (relayWanted below);
      // without it the turn runs in accept-edits (file edits only, no shell,
      // no mounted tools).
      const noLimits = () => (turn.permissionNow?.() ?? turn).noLimits === true;
      // A project at "Ask before every change" (contracts.ts askEveryChange) is a managed turn: every tool goes through the relay to the broker.
      const unmanagedPermissions = config.fullAuto && !turn.stopLine && !turn.routeAsks && !turn.askEveryChange;
      const skipPermissions = noLimits() || unmanagedPermissions; // A missing relay cannot restore native No limits refusals.
      // The Ask hard stop (ANTIGRAVITY_ASK_READS): reads only, every other tool denied by a hook before it runs.
      const bound = (turn.releaseBinding ?? null) !== null;
      let engineLaunched = false;
      /** LLD-agy: a bound turn the driver refuses directly has no process to claim, so the refusal is registered with a null target and
       * the lease takes the close at once (the lease's interrupt then finds its closer; interruptTurn below is its fallback). */
      // 1.0.20 busy-engines: the driver's own refusal (workspace hooks, no relay, hook never loaded) carries ENGINE_OWN_REFUSAL, so a
      // direct turn whose context is still current ends here at once instead of being rebuilt into the same refusal.
      const refuseBoundAsk = (site: 684 | 889 | 908 | 937 | 1335): never => {
        pending.delete(turn.threadId);
        refusalFor(new EngineInputRevoked(ENGINE_OWN_REFUSAL), `agy.direct.${site}`, { engine: ENGINE, threadId: turn.threadId, binding: turn.releaseBinding, target: null, kind: "turn" });
        if (!engineLaunched) turn.admissionNotLaunched?.();
        if (turn.releaseBinding) refuseEngineOwnTurn(turn.releaseBinding);
        throw new EngineInputRevoked(ENGINE_OWN_REFUSAL);
      };
      let askFromFolderHooks = false;
      let relayUnavailable = false;
      // Server-managed Ask turns use the checked relay and the broker's card.
      // Standalone callers and unavailable relays retain the read-only hook.
      const managedAsks = Boolean(turn.permissionNow) && (turn.routeAsks === true || turn.stopLine === true || turn.askEveryChange === true);
      const askPosture = () => !noLimits() && (askFromFolderHooks || (turn.permissionNow?.() ?? turn).askLevel === true);
      const askStop = () => !noLimits() && (askFromFolderHooks || ((turn.permissionNow?.() ?? turn).askLevel === true && !unmanagedPermissions && (!managedAsks || relayUnavailable)));
      // Auto and Full access (lanes/release103/AGY-AUTO-DESIGN.md): skip agy's own permissions, and relay every tool
      // call to Murage's broker through a hook first (antigravity-relay.ts). A relay that cannot be set up keeps
      // accept-edits with no tools. The Chief's proposal turn keeps accept-edits (server/index.ts, proposalOnly).
      let relayWanted = (bound && askStop()) || noLimits() || (config.fullAuto || Boolean(turn.permissionNow)) && (!askStop() || Boolean(turn.permissionNow)) && !turn.proposalOnly && (turn.stopLine === true || turn.routeAsks === true || turn.askEveryChange === true);
      /** This turn's relayed asks, by request id, answered by respondToRequest. */
      const relayAsks = new Map<string, (behavior: "allow" | "deny", source: "user" | "timeout" | "system", message?: string) => Promise<boolean>>();
      /** Something was refused at Ask: the note is due unless the reply already carries it. */
      let askStopRefused = false;
      /** An Auto or Full access turn run as at Ask because its folder has its own hooks file: the folder's line says
       *  why, so Ask's own line ("Choose Auto ...") is not asked of the model nor shown (the owner is on Auto). */
      let askStopReply = "";
      /** Murage ended this Ask turn because a change ran (the hook did not hold). Not the owner's Stop: the turn
       *  settles as ended with the note (ANTIGRAVITY_ASK_STOP_REASON), keeps whatever reply agy gave, and runs nothing more. */
      let askStopHalted = false;
      const { threadId } = turn;

      // r4 item 6 (D4 M8f): the value is acquired here and the gate is read by the step: a Stop, Stop All or dispose that landed while the
      // version was read ends the turn before any version verdict. The verdict below is an ending like any other: entry.finish reads the gate at emission.
      const env = environment();
      const version = await gate.step(entry, versionForTurn(env));
      if (!supportsAntigravityStreamInput(version)) {
        pending.delete(threadId);
        const reason = version
          ? `Antigravity CLI ${ANTIGRAVITY_STREAM_INPUT_MIN_VERSION}+ is required to send prompts reliably (found ${version}). Run \`agy update\`.`
          : `\`${config.cli}\` CLI not found`;
        entry.finish({ ok: false, stopReason: "unsupported_cli", error: reason });
        return { turnId };
      }

      // A saved local pick from before 0.1.52 (`host::model`) would run agy's
      // own cloud model under a local model's name. Refuse it plainly instead.
      if (decodeInjectId(turn.model)) {
        pending.delete(threadId);
        entry.finish({
          ok: false,
          stopReason: "unsupported_model",
          error: "Antigravity can't run local models. Pick this model for a bot on Fuigo, Pi, OpenCode, Qwen or Hermes instead.",
        });
        return { turnId };
      }

      const tag = threadId.replace(/[^\w-]/g, "");
      const cwd = botFolderOrThrow(turn);
      // agy loads the workspace's own hooks (<cwd>/.agents/hooks.json and the rest, every turn) beside Murage's relay
      // hook, and nothing turns that off: one could answer or run on its own. Checked at every turn start; a turn that
      // finds one runs as at Ask, with a line that names the file.
      const workspaceHooks = relayWanted ? antigravityWorkspaceHookFiles([cwd], process.env.MURAGE_CLOUD_ROLE === "home" ? launcherPlaceholder : undefined) : [];
      if (workspaceHooks.length && !noLimits()) {
        if (bound) refuseBoundAsk(684);
        console.warn(`${ENGINE} relay: the turn's folder has its own hooks file (${workspaceHooks[0]}); this turn runs as at Ask`);
        relayWanted = false;
        askFromFolderHooks = true;
      }

      // agy 1.1.15+ accepts one JSON user event per line on stdin. Keep the
      // complete room/persona payload there: Windows' CreateProcess command
      // line is much smaller than the prompts a channel can legitimately
      // build, and putting this on `--print <prompt>` caused ENAMETOOLONG.
      // q1024-toolgaps2: the memory and browser servers this config mounts are named too, or their sentences (memory_search, the
      // thread recall line, the browser tools) are dropped and the bot is never told about tools it has.
      const toldServers = antigravityMcpServers(turn.integrations);
      turn = renderMurageTurn(turn, NEUTRAL_TOOL_SURFACE, { agents: toldServers[ANTIGRAVITY_AGENTS_MCP_KEY] ? ANTIGRAVITY_AGENTS_MCP_KEY : undefined,
        memory: toldServers["murage-memory"] ? "murage-memory" : undefined, browser: toldServers[ANTIGRAVITY_BROWSER_MCP_KEY] ? ANTIGRAVITY_BROWSER_MCP_KEY : undefined });
      const prompt = `${askStop() ? `${askFromFolderHooks ? ANTIGRAVITY_FOLDER_HOOKS_ASK_PROMPT : ASK_STOP_PROMPT}\n\n` : ""}${turn.system ? `${turn.system}\n\n${turn.text}` : turn.text}`;
      // agy reads stdin before confirming the conversation, so give room replay a fresh conversation.
      const resumeCursor = !turn.roomMember && typeof turn.resumeCursor === "string" ? turn.resumeCursor : null;

      let settled = false;
      // Set when Murage stopped this turn (interruptTurn, stopAll). The
      // child's exit is then the user's Stop, not a crash (STOP1).
      let stopRequested = false;
      // Set when dispose (quit, restart, reload) stopped this turn and nobody asked: the child's exit is then the engine
      // closing, never the owner's Stop (ACP's rule, CLOSE-STOP-1014). Never set by interruptTurn or stopAll.
      let closing = false;
      // The last usage agy reported on this turn (an agent_response step, or a result that arrived after a Stop). A Stop or a dispose ends the
      // child before its result: the ending carries this, so the tokens already spent are not dropped (MurageMain ruling B, 11-08). Last reported
      // wins, and a result that settles the turn normally brings its own usage and never reads this.
      let keptUsage: { input: number; output: number } | undefined;
      const keepUsage = (u: { input_tokens?: number; cache_read_tokens?: number; output_tokens?: number }) => {
        keptUsage = { input: (u.input_tokens || 0) + (u.cache_read_tokens || 0), output: u.output_tokens || 0 };
      };
      // the gate's settleOutstanding after a drain timeout carries the last reported usage (ruling U): a sync getter, nothing awaited
      // A step the chat does not show (planning, a response still being
      // written) is still the turn working: report it, so the thread's
      // silence watch never mistakes a long model step for a hang. A step
      // seen before is not new work (a stuck retry loop re-sending its
      // state), and nothing is reported once the turn settled or was stopped.
      const shownSteps = new Set<string>();
      const working = (step?: string) => {
        if (settled || stopRequested || closing || askStopHalted) return;
        if (step !== undefined) {
          if (shownSteps.has(step)) return;
          if (shownSteps.size >= 1_000) shownSteps.clear();
          shownSteps.add(step);
        }
        emit({ ...base(threadId, turnId), type: "item.updated", itemType: "reasoning", tokens: null });
      };
      // No clock of its own (0.1.61): a child that hangs without `result` and
      // without exiting goes quiet, and the thread's silence watch stops it
      // through interruptTurn like every other engine's turn.
      // Assigned once the child exists. A child can emit `result` and then
      // hang, so settling must still arrange for process and MCP cleanup.
      let armPostSettleCleanup = () => {};
      /** This turn's refusal (M4) and the driver closes joined to it: every claim names it as owner, and settle attaches a lease-only R. */
      const turnRef: RefusalOwner & { releaseBinding?: typeof turn.releaseBinding } = { teardowns: [], releaseBinding: turn.releaseBinding };
      const settle = (
        ok: boolean,
        stopReason: string | null,
        cost: number | null = null,
        usage?: { input: number; output: number },
        error?: string | Record<string, unknown>,
        closedLine?: string,
      ) => {
        if (settled) return;
        settled = true;
        // M4 P1 ATTACH: the turn's R by its dispatch generation, also when no driver site claimed it (a lease-only refusal).
        const fenced = fencedOf(turnRef);
        const live = active.get(threadId);
        const stopConfirmed = live?.turnId === turnId ? live.confirmed : undefined;
        mountRelay?.retire();
        if (mountRelay) void mountRelay.finish();
        active.delete(threadId);
        for (const finish of [...relayAsks.values()]) finish("deny", "system", "the turn has ended");
        armPostSettleCleanup();
        if (askStopRefused && !askFromFolderHooks && !replyCarriesAskStopNote(askStopReply)) {
          const itemId = `ask-stop-${turnId}`;
          emit({ ...base(threadId, turnId), type: "item.started", itemId, itemType: "tool", origin: "murage", title: ASK_STOP_NOTE, toolKind: "notice" });
          emit({ ...base(threadId, turnId), type: "item.completed", itemId, itemType: "tool", ok: true });
        }
        // M5: a turn refusal joined to a lease ends in lease mode: the host's refuseTurn is the one terminal, so the gate records and
        // releases the entry only after the R's teardown, and this emits no turn.completed.
        if (fenced?.lease && fenced.kind === "turn") {
          // one per thread: the next lease-mode settle replaces it and the port close takes it
          if (stopConfirmed) leaseClosing.set(threadId, { turnId, confirmed: stopConfirmed });
          entry.finish({ ok: false, stopReason: "memory-refused", final: true, leaseMode: true, releaseAfter: fenced.teardown });
          return;
        }
        if (ok && !stopRequested) mountRelay?.reportUnavailable(() => base(threadId, turnId), emit);
        // the one ending: an asked Stop is the stopped pair, a dispose nobody asked is the engine closing, read at emission
        entry.finish({
          ok,
          stopReason: stopReason as string,
          ...(error !== undefined ? { error } : {}),
          ...(closedLine !== undefined ? { closedLine } : {}),
          extra: { ...(cost !== null ? { cost } : {}), ...(usage ? { usage } : {}) },
        });
      };

      // Stop releases this turn's wait while the login-epoch probe keeps its deadline. The gate checks its entry before submission.
      // The launcher admits the turn only if it stages this epoch, so a sign-in refusal is recorded against
      // the account that ran (a token refresh in between keeps the epoch, so the refusal still lands). Best effort: unread means no mark, never a failed turn.
      const cloudBot = process.env.MURAGE_CLOUD_ROLE === "home" ? turn.warmIdentity?.botId : undefined;
      let turnEpoch = 0;
      if (cloudBot) {
        try { turnEpoch = (await gate.step(entry, queryCloudBotState(cloudBot), { sharedProbe: true })).engines.antigravity?.epoch ?? 0; } catch (error) { if (error instanceof GateStopped) throw error; /* no mark for an unread status */ }
      }
      // The submission fence (SendTurnInput.beforeSubmit), on every turn and
      // also when it keeps `--conversation`: with no await between it and the
      // stdin write below. sendTurn has not handed its id back yet, so a
      // refusal throws, having spawned and written nothing.
      let launchAttempt: number | void;
      try {
        launchAttempt = turn.beforeSubmit?.();
      } catch (refusal) {
        pending.delete(threadId);
        throw refusal;
      }
      // Every turn, with or without Murage tools, runs agy in its own scoped
      // home: the owner's personal MCP servers, plugins, hooks, skills,
      // workflows and instruction files are absent, Murage's own tools are
      // present, and the owner's real ~/.gemini is not written. Fails closed: a
      // scope that cannot be built rejects the turn before any spawn.
      // The capability gate in server/index.ts normally withholds these
      // integrations in safe mode. Enforce the same boundary here so a
      // direct adapter caller cannot expose token-bearing tools to a child
      // that has no interactive permission channel.
      let relay: AntigravityRelay | null = null;
      let scoped: ReturnType<typeof buildAntigravityScopedHome> | null = null;
      let stopForHookFailure = () => { hookRevoked = true; stopRequested = true; };
      let askCanon: CanonSet | undefined;
      let hookRevoked = false;
      const revokeHooks = () => {
        hookRevoked = true;
        for (const finish of [...relayAsks.values()]) finish("deny", "system", HOOK_CHECK_DENIED);
      };
      const checkHooks = (at: "V-A4" | "V-A5") => {
        const ok = [relay?.canon, scoped?.canon, askCanon].every(set => checkHookCanon(set, at, ENGINE));
        if (!ok) { revokeHooks(); if (at === "V-A5") stopForHookFailure(); else setImmediate(() => stopForHookFailure()); }
        return ok && !hookRevoked;
      };
      const onCloudHome = process.env.MURAGE_CLOUD_ROLE === "home";
      // the home's broker folder; a test points it at its own temporary folder (setAntigravityBrokerDirForTests), never an env var
      const CLOUD_BROKER_DIR = brokerDirForTests ?? DEFAULT_CLOUD_BROKER_DIR;
      let mcpMounts: ReturnType<typeof antigravityMountRecords> = [];
      const relayDir = join(DATA_DIR, "native", "antigravity-relay", `${tag}-${turnId}`.slice(0, 120));
      /** AG1: an owner answer the fence refused on the relay (at the hook socket's release, or as the answer's transport refusal) is a
       *  claim of kind turn on this launch. Both join one R; the driver-closed one stops the child and ends by its kind, once. */
      const claimRelayRefusal = (error: unknown, site: "hook.socket.agy" | "agy.ask"): FencedRefusal | undefined => {
        const R = refusalFor(error, site, { engine: ENGINE, threadId, binding: turn.releaseBinding, target: entry, kind: "turn", owner: turnRef });
        if (R?.closer === "driver" && !R.teardownSettled) { stop(); closeRefusedSubmission(R); }
        return R;
      };
      if (relayWanted) {
        const relayPreTool = (delivery: HookDelivery): Promise<HookAnswer> => new Promise((answer) => {
          if (!checkHooks("V-A4")) return answer({ decision: "deny", reason: HOOK_CHECK_DENIED });
          if (settled || stopRequested) return answer({ decision: "deny", reason: bound ? "Murage: the turn ended" : "the turn has ended" });
          if (bound && askStop()) return answer(typeof delivery.tool_name === "string" && (ANTIGRAVITY_ASK_READS as readonly string[]).includes(delivery.tool_name) ? { decision: "allow" } : { decision: "deny", reason: ASK_STOP_NOTE });
          const ask = antigravityRelayAsk(delivery, cwd, relayDir, onCloudHome ? [`${CLOUD_BROKER_DIR}/agyr-`, ".gemini/config"] : undefined);
          if (askStop()) {
            if ((ANTIGRAVITY_ASK_READS as readonly string[]).includes(ask.tool)) return answer({ decision: "allow" });
            askStopRefused = true;
            return answer({ decision: "deny", reason: ASK_STOP_REASON });
          }
          const operationInput=(turn.permissionNow?.()??turn).noLimits===true&&ask.tool==='run_command'?{...(ask.toolCall.input as Record<string,unknown>),cwd:(ask.toolCall.input as Record<string,unknown>).cwd??cwd}:ask.toolCall.input;
          const requestId = newId();
          const slot: NativeAskSlot = { closed: false };
          let retiredResolution = false;
          const finish = (behavior: 'allow' | 'deny', source: 'user' | 'timeout' | 'system', message?: string) => {
            if (hookRevoked) { behavior = 'deny'; source = 'system'; message = HOOK_CHECK_DENIED; }
            const controlReason = source === "timeout" ? DENY_TIMEOUT_NOTE : source === "system" ? "Murage: the turn ended" : message?.trim() || "the owner did not allow it";
            const frame = behavior === 'allow' ? { decision: 'allow' as const } : { decision: 'deny' as const, reason: bound ? controlReason : message?.trim() || (source === 'timeout' ? 'nobody answered in time, so it did not run' : 'the owner did not allow it'), ...(bound && source === 'user' ? { source: 'owner' as const } : {}) };
            // Revocation closes the owner's card synchronously, before any
            // buffered approval or child shutdown can race it. The fixed deny
            // still drains through its captured transport and has no grant.
            if (source === 'system' && !retiredResolution && !slot.closed && !slot.writing) {
              retiredResolution = true; relayAsks.delete(requestId); timer.clear();
              emit({ ...base(threadId, turnId), type: 'request.resolved', requestId, behavior: 'deny', source: 'system' });
            }
            return deliverNative(slot, source === 'user' ? 'answer' : 'retire', JSON.stringify(frame),
              () => new Promise<boolean>((resolve, reject) => answer({ ...frame, onTransport: (accepted, error) => { if (error !== undefined && isMemoryRefusal(error)) reject(error); else resolve(accepted); } })), () => false, accepted => {
                relayAsks.delete(requestId); timer.clear();
                answerTransport.confirm(threadId, requestId, Promise.resolve(accepted));
                // A checked denial at Ask retains the Ask explanation when the
                // engine ends its turn, including the managed broker path.
                if (accepted && behavior === 'deny' && askPosture()) askStopRefused = true;
                if (!retiredResolution) emit({ ...base(threadId, turnId), type: 'request.resolved', requestId,
                  behavior: accepted ? behavior : 'deny', source: accepted ? source : 'unavailable' });
              },()=>behavior!=='allow'||(turn.permissionNow?.()??turn).noLimits!==true||answerTransport.guardRelease(threadId,requestId,()=>guardEngineRelease({threadId,turnId,requestId,providerInstanceId:instanceId},operationInput)),
              undefined, error => claimRelayRefusal(error, "agy.ask")?.teardown);
          };
          // awake time (1.0.10 C3): a sleep with the card open does not count toward the relay ask bound
          const timer = wakeAwareTimeout(() => finish("deny", "timeout"), ANTIGRAVITY_RELAY_ASK_MS);
          relayAsks.set(requestId, finish);
          const toolInput = ask.toolIdentity?.namespace === "mcp" && !ask.toolInputMissing ? boundedToolInput(ask.toolCall.input) : undefined;
          emit({
            ...base(threadId, turnId),
            type: "request.opened",
            executionCwd: cwd,
            requestId,
            requestType: "permission",
            tool: ask.tool,
            summary: ask.summary, // whole: Approve all and the card show exactly what runs
            toolCall: (turn.permissionNow?.()??turn).noLimits===true?{...ask.toolCall,input:operationInput}:ask.toolCall,
            ...(toolInput ? { toolInput } : {}),
            ...(ask.toolIdentity ? { toolIdentity: ask.toolIdentity } : {}),
            ...(ask.filePaths ? { filePaths: ask.filePaths } : {}),
            ...(ask.toolInputMissing ? { toolInputMissing: ask.toolInputMissing } : {}),
            mcpMounts,
            toolEngine: "antigravity" as const,
          });
        });
        /** AG1 (G0-HK): the relay arm's claim of an answer the fence refused at the hook socket, before the transport receipt. */
        const relayRefused = (error: unknown) => { claimRelayRefusal(error, "hook.socket.agy"); };
        // r4 item 5: a Stop, Stop All or dispose that landed while the relay was opening is read here, before anything spawns or is written:
        // the relay is closed and the turn ends as the stopped pair (asked) or the engine closing (dispose alone), never as a "disposed" settle.
        relay = await gate.step(
          entry,
          openAntigravityRelay(relayDir, relayPreTool, process.execPath, onCloudHome ? CLOUD_BROKER_DIR : undefined, turn.releaseBinding ?? null, relayRefused).catch(async (error: unknown) => {
            if (error instanceof HookRepairFailed) throw error;
            if (noLimits()) {
              try { return await openAntigravityRelay(relayDir, relayPreTool, process.execPath, onCloudHome ? CLOUD_BROKER_DIR : undefined, turn.releaseBinding ?? null, relayRefused); }
              catch (retryError) { if (retryError instanceof HookRepairFailed) throw retryError; }
              return null;
            }
            console.warn(`${ENGINE} relay: could not set up Murage's check (${error instanceof Error ? error.message : String(error)}); this turn runs in accept-edits`);
            return null;
          }),
          { onStopped: (opened) => opened?.close() },
        );
      }
      // Managed Ask relies on the relay. Make setup failure visible before
      // deciding whether this consuming turn must refuse without a launch.
      relayUnavailable = relay === null;
      if (bound && askStop() && !relay) refuseBoundAsk(889);
      // "Ask before every change" runs only with Murage's relay in front of every tool: with none (setup failed, folder hooks) the turn
      // is refused before launch at every level, never run on agy's skipped permissions, bare accept-edits or an unverified hook.
      // So is a turn that answers someone else (outsider-turn.ts).
      if ((turn.askEveryChange === true || notOwnersTurn(turn)) && !relay) {
        if (bound) refuseBoundAsk(889);
        pending.delete(threadId);
        entry.finish({ ok: false, stopReason: "hook_not_loaded", error: ANTIGRAVITY_HOOK_NOT_LOADED });
        return { turnId };
      }
      // No limits skips agy's own permissions: with no relay nothing checks a tool, so the turn never starts (carried-17 V7B).
      if (noLimits() && !relay) {
        console.warn(`${ENGINE} relay: could not set up Murage's check twice at No limits; the turn is refused before its prompt`);
        pending.delete(threadId);
        const itemId = `relay-unavailable-${turnId}`;
        emit({ ...base(threadId, turnId), type: "item.started", itemId, itemType: "tool", origin: "murage", title: ANTIGRAVITY_SAFETY_RELAY_UNAVAILABLE, toolKind: "notice" });
        emit({ ...base(threadId, turnId), type: "item.completed", itemId, itemType: "tool", ok: true });
        turn.notWritten?.();
        settle(false, "safety_relay_unavailable");
        return { turnId };
      }
      if (bound && (gate.why(entry) || stopRequested || disposed)) {
        pending.delete(threadId);
        relay?.close();
        settle(!disposed, disposed ? "disposed" : "cancelled");
        return { turnId };
      }
      const relayed = relay !== null;
      let mountedServers = antigravityMcpServers(skipPermissions || relayed ? turn.integrations : undefined);
      mcpMounts = antigravityMountRecords(mountedServers, { computer: ANTIGRAVITY_COMPUTER_MCP_KEY, agents: ANTIGRAVITY_AGENTS_MCP_KEY, browser: ANTIGRAVITY_BROWSER_MCP_KEY, memory: turn.integrations?.memory ? "murage-memory" : undefined, connector: turn.integrations?.composio ? connectedAppsServerName(turn.integrations.composio.env) : undefined });
      if (boundMounted) {
        try {
          mountRelay = await CliMountRelay.create(turn, mountedServers, {}, null);
          mountedRelays.set(turnId, mountRelay);
          const ownedRelay = mountRelay;
          void ownedRelay.stopped.then(() => { if (mountedRelays.get(turnId) === ownedRelay) mountedRelays.delete(turnId); });
          mountedServers = mountRelay.servers as typeof mountedServers;
        } catch {
          relay?.close();
          refuseBoundAsk(908);
        }
      }

      let childEnv = env;
      // On a Cloud home the launcher gives every turn an empty tmpfs HOME of its own (the owner's mirror below is
      // desktop-only, and cloudTurnLaunch replaces HOME anyway): Murage's MCP servers and the Ask hook go to the
      // launcher as typed render parts, which it writes into ~/.gemini/config of that HOME.
      try {
        if (!onCloudHome) scoped = buildAntigravityScopedHome({
          realHome: realHomeOf(env),
          scopeRoot: antigravityScopeRoot(),
          name: `${tag}-${turnId}`.slice(0, 120),
          servers: mountedServers,
          ...(askStop() && !relay ? { askStopHooks: antigravityAskStopHooks(DATA_DIR, process.execPath, process.platform, set => { askCanon = set; }) } : relay ? { askStopHooks: relay.hooksJson } : {}),
        });
        for (const set of [relay?.canon, scoped?.canon, askCanon]) if (set) ownHookCanon(set, { engine: ENGINE, revoke: revokeHooks, stop: () => stopForHookFailure() });
        // The relay's hooks.json is what keeps a skip-permissions turn in check: it must read back exactly as written.
        if (scoped && relay && readFileSync(join(scoped.home, ".gemini", "config", "hooks.json"), "utf8") !== relay.hooksJson) {
          throw new Error("the scoped hooks.json did not read back as written");
        }
        if (scoped) childEnv = { ...env, HOME: scoped.home, USERPROFILE: scoped.home };
      } catch (error) {
        // Fails closed: never a start in the owner's real home with their personal MCP servers, hooks and skills.
        scoped?.dispose();
        releaseHookCanon(askCanon);
        relay?.close();
        if (mountRelay) { mountRelay.retire(); await mountRelay.finish(); }
        pending.delete(threadId);
        if (bound && askStop()) refuseBoundAsk(937);
        // A structured code, rendered in the owner's language by the chat (ScopeUnavailableError); the cause stays attached.
        if (error instanceof HookRepairFailed) throw error;
        throw engineFolderUnavailable(ENGINE, error);
      }
      const restoreMcp = () => { scoped?.dispose();
        releaseHookCanon(askCanon); relay?.close();
        if (mountRelay) { mountRelay.retire(); void mountRelay.finish(); } };

      const args = [
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--print-timeout", ANTIGRAVITY_PRINT_TIMEOUT,
        "--add-dir", cwd,
        // fullAuto approves everything (at Auto and Full only through the relay
        // hook); otherwise accept-edits allows file edits but auto-denies shell
        // (no interactive channel in print mode)
        skipPermissions || relayed ? "--dangerously-skip-permissions" : "--mode",
      ];
      if (!skipPermissions && !relayed) args.push("accept-edits");
      if (relay) args.push("--log-file", relay.logPath);
      if (turn.model) args.push("--model", turn.model);
      if (resumeCursor) args.push("--conversation", resumeCursor);

      // spawnCli resolves npm .cmd shims / shebang scripts on Windows and
      // owns the process-group vs windowsHide difference (see procs.ts)
      // The instance environment is shared by every turn; this turn's copy names its bot.
      const turnEnv: NodeJS.ProcessEnv = await gate.step(entry, wipeGuardTurnEnvironment({
        turn, turnId, env: childEnv, signal: entry.signal,
        isLive: () => !entry.done && !settled && !stopRequested,
        subscribe: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
        askWipe: (request, signal) => askExecWipe({
          provider: DRIVER_KIND,
          emit, register: (id, finish) => { relayAsks.set(id, finish); },
          remove: id => { relayAsks.delete(id); },
          confirm: id => { answerTransport.confirm(threadId, id, Promise.resolve(true)); },
          canAllow: (id, input) => answerTransport.guardRelease(threadId, id,
            () => guardEngineRelease({ threadId, turnId, requestId: id, providerInstanceId: instanceId }, input)),
        }, threadId, turnId, () => !entry.done && !settled && !stopRequested, request, signal),
      }));
      cloudTurnBot(turnEnv, turn.warmIdentity?.botId);
      if (cloudBot && turnEpoch >= 1) turnEnv[TURN_SIGNIN_EPOCH] = String(turnEpoch);
      const markSigninRefused = () => { if (cloudBot && turnEpoch >= 1) void markCloudSigninRefused(cloudBot, turnEpoch).then(() => forgetBotSignIns(cloudBot)); };
      if (onCloudHome) {
        const stanzas = cloudRenderMcp(mountedServers);
        if (Object.keys(stanzas).length) cloudTurnRender(turnEnv, "mcp", stanzas);
        // the launcher's own copy of the Ask hook (deploy/cloud-home/murage-turn-launch.py AGY_ASK_HOOK_SOURCE)
        if (askStop()) cloudTurnRender(turnEnv, "hooks", "ask");
        // Auto and Full: the relay's socket and token reach the launcher, which renders the hook root-owned in the turn's HOME
        else if (relay?.cloud) cloudTurnRender(turnEnv, "hooks", { profile: "relay", ...relay.cloud });
      }
      // the Ask hook runs as `<this program> <script>`; a packaged app is its own node only with this set
      if (askStop() || relayed) turnEnv.ELECTRON_RUN_AS_NODE = "1";
      let child: ReturnType<typeof spawnCli>;
      try {
        child = gate.launch(entry, () => spawnCli(config.cli, args, {
          cwd,
          env: turnEnv,
          stdio: ["pipe", "pipe", "pipe"],
        }, engineJob({ noLimits: noLimits(), powerSession, ownerTurn: turn.hostPowerOwnerTurn === true }), undefined, { threadId, processStarting: turn.processStarting }));
      } catch (error) {
        restoreMcp();
        pending.delete(threadId);
        // a mark read at the launch: nothing spawned; the wrapper ends the turn (pair or closing)
        if (error instanceof GateStopped) throw error;
        entry.live = false; // the spawn itself threw: nothing is running
        settle(false, "spawn_error", null, undefined, { ...describeSpawnFailure(error instanceof Error ? error : new Error(String(error)), config.cli) });
        return { turnId };
      }
      if (noLimits()) {
        const title = takeNoLimitsPowerFallbackNotice(powerSession);
        if (title) {
          const itemId = `power-fallback-${turnId}`;
          emit({ ...base(threadId, turnId), type: "item.started", itemId, itemType: "tool", origin: "murage", toolKind: "notice", title });
          emit({ ...base(threadId, turnId), type: "item.completed", itemId, itemType: "tool", ok: true });
        }
      }
      children.add(child);
      engineLaunched = true;
      // The child's identity goes into the scope's manifest at once: a restart after a crash must not recover the home of an agy that is still running.
      scoped?.adoptChild(child.pid);

      let childClosed = false;
      let retryingRelay = false;
      let postSettleReaper: ReturnType<typeof setTimeout> | undefined;
      let windowsStopRetry: ReturnType<typeof setTimeout> | undefined;
      let mcpFinalized = false;
      const finalizeMcp = () => {
        if (mcpFinalized) return;
        mcpFinalized = true;
        restoreMcp();
      };
      const stop = () => {
        mountRelay?.retire();
        if (mountRelay) void mountRelay.finish();
        killCliTree(child); // process groups are POSIX-only
        if (process.platform === "win32" && !childClosed && !windowsStopRetry) {
          windowsStopRetry = setTimeout(() => { if (!childClosed) killCliTree(child); }, 3_000);
          windowsStopRetry.unref?.();
        }
        void awaitCliTreeStopped(child).then((stopped) => {
          if (stopped) closeFinalizers.get(child)?.();
        });
      };
      mountRelay?.attach(child, (_nativeError, refusal) => {
        stop();
        // LLM: a ledger refusal sealed the relay. The mount has no process of its own to claim (target null): the lease takes the
        // close at once and its refuseTurn is the terminal, so this writes no ledger line; a native relay failure keeps the line.
        const R = refusal !== undefined ? refusalFor(refusal, "agy.mount", { engine: ENGINE, threadId, binding: turn.releaseBinding, target: null, kind: "turn" }) : undefined;
        if (!R?.lease) emit({ ...base(threadId, turnId), type: "runtime.error", message: LEDGER_REFUSAL_LINE });
        settle(false, "memory-refused");
      });
      /** The Ask hard stop's own end: the child is stopped at once, as for a Stop, but the turn is not the owner's. */
      const haltForAskStop = () => {
        askStopHalted = true;
        stop();
      };
      const requestStop = () => {
        stopRequested = true;
        stop();
      };
      stopForHookFailure = () => { if (askPosture()) { askStopRefused = true; haltForAskStop(); } else requestStop(); };
      /** Dispose's own end: the child is stopped as for a Stop, but the turn ends as the engine closing. */
      const closeStop = () => {
        closing = true;
        stop();
      };
      // a mark reaching the live turn (interruptTurn, stopAll, dispose) stops the child here
      gate.bindLive(entry, { stop: (why) => (why === "asked" ? requestStop() : closeStop()), kept: () => (keptUsage ? { usage: keptUsage } : undefined) });
      armPostSettleCleanup = () => {
        if (childClosed || postSettleReaper) return;
        // A normal agy process exits immediately after `result`. Give it a
        // short grace, then reap a zombie. Explicit stops use the same bounded
        // SIGKILL escalation so an uncooperative child cannot linger.
        postSettleReaper = setTimeout(stop, 2_000);
        postSettleReaper.unref?.();
      };

      // conversation_id from the init event → the resumeCursor (session.started
      // is what the harness persists as the cursor). Also seeds tool item ids.
      let conversationId: string | null = null;

      const handleLine = (line: string) => {
        let o: any;
        try {
          o = registerBusyloopPayloadSite("read", JSON.parse(line));
        } catch {
          return;
        }
        appendNative(threadId, { dir: "in", source: "agy.stream", msg: o }, { rawChars: line.length });
        // A revoked hook authority cannot be revived by a buffered success.
        // The existing close path completes this turn after requestStop.
        if (hookRevoked || retryingRelay) return;
        const payload = o[o.event] ?? {};
        switch (o.event) {
          case "init": {
            conversationId = o.conversation_id ?? null;
            emit({
              ...base(threadId, turnId),
              type: "session.started",
              sessionId: conversationId,
              model: turn.model ?? null,
            });
            break;
          }
          case "step_update": {
            // A tool agy finished (DONE) or failed (ERROR) that never reached the relay ran, or started, without
            // Murage's check: the turn stops at once. A call the relay denied is answered, so its ERROR is not one.
            if (payload.step_type === "tool" && ["DONE", "ERROR"].includes(payload.state)) {
              const ok = checkHooks("V-A5");
              checkAllHookCanon("V-A5");
              if (!ok) return;
            }
            const key = `${payload.conversation_id ?? o.conversation_id ?? conversationId}:${payload.step_index}`;
            if (payload.step_type === "tool" && (payload.state === "DONE" ? (relay ? relay.decision(key) !== "allow" : askStop() && !(ANTIGRAVITY_ASK_READS as readonly string[]).includes(payload.tool_name)) : relay && payload.state === "ERROR" && relay.decision(key) === undefined) && !settled && !stopRequested && !closing) {
              console.warn(`${ENGINE} relay: ${String(payload.tool_name ?? "a tool")} ran without Murage's check; stopping the turn`);
              const itemId = `relay-skipped-${turnId}`;
              emit({ ...base(threadId, turnId), type: "item.started", itemId, itemType: "tool", origin: "murage", title: ANTIGRAVITY_HOOK_SKIPPED, toolKind: "notice" });
              emit({ ...base(threadId, turnId), type: "item.completed", itemId, itemType: "tool", ok: true });
              // An Ask trip is a policy stop, never an owner cancellation.
              if (askPosture()) { askStopRefused = true; haltForAskStop(); }
              else requestStop();
            }
            if (payload.step_type === "tool") {
              const itemId = `${conversationId ?? o.conversation_id ?? "conv"}:${payload.step_index}`;
              if (payload.state === "ACTIVE") {
                // Parameters are execution evidence; keep them whole, separate from the display title.
                stepCalled({ threadId, turnId, itemId }, { tool: payload.tool_name, input: payload.tool_info?.parameters });
                emit({ ...base(threadId, turnId), type: "item.started", itemType: "tool", origin: "engine", itemId, title: payload.tool_name,
                  ...(payload.tool_info?.parameters !== undefined ? { input: payload.tool_info.parameters } : {}) });
              } else if (payload.state === "DONE") {
                emit({ ...base(threadId, turnId), type: "item.completed", itemType: "tool", itemId, ok: true });
                // A tool that is not a read finished on an Ask turn: the hook did not hold. Stop the child at once; the
                // turn then ends with the note, as Murage's Ask stop and not as the owner's Stop (haltForAskStop).
                if (askStop() && !(ANTIGRAVITY_ASK_READS as readonly string[]).includes(String(payload.tool_name ?? "")) && !settled && !stopRequested && !closing && !askStopHalted) {
                  askStopRefused = true;
                  console.warn(`${ENGINE} ask stop: ${String(payload.tool_name ?? "a tool")} ran on an Ask turn; stopping the turn`);
                  haltForAskStop();
                }
              } else if (payload.state === "ERROR") {
                const hookSaidNo = /denied by pre-tool hook/i.test(String(payload.tool_info?.error?.message ?? ""));
                if (askStop() && hookSaidNo) askStopRefused = true;
                // Only the relay can confirm that this call was stopped.
                const uncertain = hookSaidNo || (!relay && askStop() && !(ANTIGRAVITY_ASK_READS as readonly string[]).includes(payload.tool_name));
                emit({ ...base(threadId, turnId), type: "item.completed", itemType: "tool", itemId, ok: false,
                  ...(relay?.decision(key) === "deny" ? { refused: "murage" as const, denied: true as const } : uncertain ? { refused: "unknown" as const } : {}) });
              } else {
                working(stepFingerprint(payload));
              }
            } else if (payload.step_type === "agent_response" && payload.usage) {
              keepUsage(payload.usage);
              emit({
                ...base(threadId, turnId),
                type: "thread.token-usage.updated",
                input: (payload.usage.input_tokens || 0) + (payload.usage.cache_read_tokens || 0),
                output: payload.usage.output_tokens || 0,
              });
            } else {
              working(stepFingerprint(payload));
            }
            break;
          }
          case "result": {
            if (payload.usage) keepUsage(payload.usage); // the turn total, last reported
            if (stopRequested) return; // root/group close owns cancellation
            // agy delivers the assistant text in result.response (not streamed)
            const response = typeof payload.response === "string" ? payload.response : "";
            askStopReply = response;
            if (response) {
              emit({ ...base(threadId, turnId), type: "content.delta", streamKind: "assistant_text", delta: response });
              emit({ ...base(threadId, turnId), type: "item.completed", itemType: "assistant_text", origin: "engine", text: response });
            } else if (Array.isArray(payload.denied_actions) && payload.denied_actions.length > 0 && askStop()) {
              // At Ask the refusal is the Ask stop's: its own note, once (settle).
              askStopRefused = true;
            } else if (Array.isArray(payload.denied_actions) && payload.denied_actions.length > 0 && !askStopRefused && !relayed) {
              // accept-edits denied an action (a shell command) and agy wrote no reply: one plain line, not a blank turn.
              const itemId = `denied-${turnId}`;
              emit({ ...base(threadId, turnId), type: "item.started", itemId, itemType: "tool", origin: "murage", title: ANTIGRAVITY_DENIED_NOTE, toolKind: "notice" });
              emit({ ...base(threadId, turnId), type: "item.completed", itemId, itemType: "tool", ok: true });
            }
            if (payload.usage) {
              emit({
                ...base(threadId, turnId),
                type: "thread.token-usage.updated",
                input: (payload.usage.input_tokens || 0) + (payload.usage.cache_read_tokens || 0),
                output: payload.usage.output_tokens || 0,
              });
            }
            // A failed result agy writes while shutting down after a
            // requested stop is the user's Stop, not an engine failure:
            // same cancelled state as the close path (STOP1).
            const stoppedResult = stopRequested && payload.status !== "SUCCESS";
            // A failed result agy writes while dispose closes it (nobody asked) is the engine closing, as ACP ends it.
            if (closing && !stopRequested && !askStopHalted && payload.status !== "SUCCESS") {
              const closedLine = engineClosedLine(ENGINE, null);
              settle(false, "exit_before_result", null, keptUsage, closedLine, closedLine);
              break;
            }
            // After the Ask stop halted the child, its result (whatever its status) ends the turn as that stop.
            // Tier 1: only a provider-owned code or status (UNAUTHENTICATED, invalid_grant, HTTP 401) is a sign-in refusal; the prose
            // of the result never is. One structured 401 and nothing else: no starter runs, nothing is posted into the thread.
            const signinRefused = payload.status !== "SUCCESS" && !stoppedResult && !askStopHalted && agyAuthFromResult(payload);
            if (signinRefused) {
              markSigninRefused();
              const usage = payload.usage ? { input: (payload.usage.input_tokens || 0) + (payload.usage.cache_read_tokens || 0), output: payload.usage.output_tokens || 0 } : keptUsage;
              settle(false, AGY_SIGNIN_STOP_REASON, null, usage, { message: antigravityResultFailure(payload), authRequired: true, providerError: { ...agySigninProviderError } });
              break;
            }
            const failure = payload.status !== "SUCCESS" && !stoppedResult && !askStopHalted ? antigravityResultFailure(payload) : undefined;
            // result.usage is the turn total (the per-step agent_response
            // figures above are its parts, not additions to it)
            settle(
              stoppedResult || askStopHalted || payload.status === "SUCCESS",
              stoppedResult ? "cancelled" : askStopHalted ? ANTIGRAVITY_ASK_STOP_REASON : payload.status ?? null,
              null,
              payload.usage
                ? {
                    input: (payload.usage.input_tokens || 0) + (payload.usage.cache_read_tokens || 0),
                    output: payload.usage.output_tokens || 0,
                  }
                : undefined,
              failure,
            );
            break;
          }
        }
      };

      let buf = "";
      child.stdout.setEncoding("utf8"); // decode multibyte across chunk splits
      registerIntake(threadId, child.stdout, child);
      child.stdout.on("data", (chunk) => {
        buf += chunk;
        let nl;
        while ((nl = buf.indexOf("\n")) !== -1) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (line.trim()) handleLine(line);
        }
      });

      const stderr = new EngineStderrCapture();
      child.stderr.on("data", (c) => stderr.push(c));
      child.stdout.on("data", () => stderr.answered());

      child.on("error", (e) => {
        if (retryingRelay) return;
        // S4 power: a launch the block could not cover wrote no prompt (turn-attribution.ts notWritten).
        if ((e as NodeJS.ErrnoException).code === HOST_POWER_CODE) turn.notWritten?.();
        settle(false, "spawn_error", null, undefined, { ...describeSpawnFailure(e, config.cli) });
      });

      child.on("close", (code) => {
        let finalized = false;
        const finalize = () => {
          if (finalized) return;
          finalized = true;
          childClosed = true;
          children.delete(child);
          closeFinalizers.delete(child);
          clearTimeout(postSettleReaper);
          clearTimeout(windowsStopRetry);
          finalizeMcp();
          if (retryingRelay) return;
          if (!settled && stopRequested) {
          // The process ended because Murage stopped the turn: settle as
          // cancelled like the ACP, Pi, Claude and Codex drivers, with no
          // runtime error card and no Retry (STOP1).
          settle(true, "cancelled", null, keptUsage);
          } else if (!settled && askStopHalted) {
          // The process ended because the Ask stop halted it: the turn ends, with the note, and no error card.
          settle(true, ANTIGRAVITY_ASK_STOP_REASON, null, keptUsage);
          } else if (!settled && hostPowerRefused(child) && noLimits() && powerRetries < SEATBELT_LAUNCH_ATTEMPTS && noLimitsPowerRetry(powerSession, child.pid)) {
            retryingRelay = true; // the old startup must never settle the replacement
            active.delete(threadId); pending.add(threadId);
            entry.live = false; entry.stopLive = undefined;
            gate.handoff(entry, async () => { await gate.step(entry, startTurn(originalTurn, entry, turnId, relayAttempt, powerRetries + 1)); }, classify);
          } else if (!settled && hostPowerRefused(child)) {
          // S4 power (design sections 2 and 8): the wrapper refused before the engine ran; the prompt was not delivered.
          turn.notWritten?.();
            settle(false, "exit_before_result", null, undefined, hostPowerMessage());
          } else if (!settled) {
            const last = stderr.lastWords();
            // Only decides, never shown: `last` quotes nothing of a capture cut at its cap.
            const signinRefused = agyAuthFromStderr(acpEngineExitStderrText(acpEngineStderrCapture(stderr.text, stderr.truncated)));
            if (signinRefused) {
              markSigninRefused();
              settle(false, AGY_SIGNIN_STOP_REASON, null, keptUsage, { message: engineClosedLine(ENGINE, code, undefined, last), authRequired: true, providerError: { ...agySigninProviderError } });
            } else {
            const closedLine = engineClosedLine(ENGINE, code, undefined, last);
            // the usage already reported rides every ending after the turn ran: a dispose, and a child that crashed on its own (ruling U)
            settle(false, "exit_before_result", null, keptUsage, closedLine, closedLine);
            }
          }
        };
        closeFinalizers.set(child, finalize);
        void awaitCliTreeStopped(child).then((stopped) => {
          if (stopped) finalize();
          else emit({ ...base(threadId, turnId), type: "runtime.error", message: engineNotClosedSentence(ENGINE) });
        });
      });

      // AGK: the Stop confirmation covers the relay AND the child: CliMountRelay.finish() awaits the attached child's tree stop itself.
      active.set(threadId, { stop: requestStop, close: closeStop, turnId, noLimits, asks: relayAsks, confirmed: () => mountRelay ? mountRelay.finish() : awaitCliTreeStopped(child) });
      pending.delete(threadId);

      // Antigravity's ruled shape: turn.started is announced here, at the prompt (mark-only), and an earlier ending has none
      entry.markStarted();
      if (workspaceHooks.length && !noLimits()) {
        const itemId = `workspace-hooks-${turnId}`;
        emit({ ...base(threadId, turnId), type: "item.started", itemId, itemType: "tool", origin: "murage", title: antigravityWorkspaceHooksNote(workspaceHooks[0]!), toolKind: "notice" });
        emit({ ...base(threadId, turnId), type: "item.completed", itemId, itemType: "tool", ok: true });
      }

      // The official stream-json input envelope. Closing stdin after this
      // single turn is intentional: agy finishes the active turn, emits its
      // terminal result, then exits cleanly. Conversation continuity still
      // uses --conversation on the next per-turn process.
      const inputMessage = { event: "user", message: { content: prompt } };
      /** The confirmed stop of the child tree and of the tools mounted for it, the close part of a refused submission. */
      const childStopped = async (): Promise<CloseResult> => ((await (mountRelay ? mountRelay.finish() : awaitCliTreeStopped(child))) ? { confirmed: true } : { confirmed: false, reason: "timeout" });
      /** A refused write ends by its fence kind (model r4 0.5, P1/P5): kind turn (the lease refused, this claim joined its R) is memory-refused;
       * kind submission (no lease R: the boundary took it) keeps submission_refused. The settle is the composite's first part beside the
       * child's confirmed stop; a lease-closed claim settles only. */
      const closeRefusedSubmission = (R: FencedRefusal) => {
        const reason = R.kind === "turn" ? "memory-refused" : "submission_refused";
        const ended = () => { settle(false, reason); return Promise.resolve(); };
        // A refusal the driver closes is found by this turn's id: the server's cleanup asks interruptTurn(threadId, turnId) after the hand-back,
        // and only a lease refusal is bound by the lease (ledger-refusal.ts attach). Unbound, that interrupt missed the driver's own close and
        // answered stop-failed for a child this close had already confirmed stopped (q1025-memcore, the no-relay prompt write refused).
        if (R.closer === "driver") { bindRefusalTurn(R, turnId); turnRef.teardowns?.push(R.close(composeClose({ settleFenced: ended }, childStopped))); }
        else settle(false, reason);
      };
      const writePrompt = () => {
        appendNative(threadId, { dir: "out", source: "agy.stream", msg: inputMessage });
        try {
          const wire = serializeAntigravityInput(inputMessage, turn.beforeSubmit);
          fencedSubmit(turn, () => gate.launch(entry, () => registerBusyloopRequestSite(fluxRouteFor(noFluxTraffic({ citation: "server/drivers/antigravity.ts:antigravityEnvironment; server/drivers/antigravity.test.ts:routing isolation", reason: "agy uses its own Google session; routing environment is stripped and the driver exposes no provider URL override" })), child.stdin.end(wire))), wire, () => {
            if (gate.why(entry) || entry.done || stopRequested) throw new GateStopped(gate.why(entry));
          });
        } catch (error) {
          stop();
          // A refused write is classified by its own path and claimed before the submission settle: the settle runs first inside the
          // one composite close, with the child's confirmed stop beside it (never a close before the settle). A lease R of this dispatch
          // generation is joined (kind turn); with none, this claim is the first R, kind submission.
          const R = refusalFor(error, "agy.prompt", { engine: ENGINE, threadId, binding: turn.releaseBinding, target: entry, kind: "submission", owner: turnRef });
          if (R) { closeRefusedSubmission(R); return; }
          settle(false, "stdin_write_failed", null, undefined, `Murage could not send this message to ${ENGINE}: ${error instanceof Error ? error.message : String(error)}`);
        }
      };
      if (!relay) gate.launch(entry, () => writePrompt());
      else {
        const hookRelay = relay;
        // With agy's own permissions skipped, the relay hook is the only check: the prompt is written only once agy's
        // log shows it loaded the hook. Anything else refuses the turn with nothing written.
        // agy's count cannot tell a project's hook from Murage's: the check is exact (relayHookLoadState).
        // On a home there is no scoped home: the hook lives in the launcher's HOME for this turn, and the launcher masks
        // <cwd>/<root>/hooks.json (all four customization roots) with an empty placeholder that agy counts and names (RelayHookExpect.launcherMasks).
        const hasHookHome = onCloudHome ? Boolean(hookRelay.cloud && turnEnv.HOME) : scoped !== null;
        const expectHooks = onCloudHome
          ? { hooksPath: join(turnEnv.HOME!, ".gemini", "config", "hooks.json"), workspaceDirs: [cwd], launcherMasks: antigravityLauncherMasks([cwd]) }
          : { hooksPath: join(scoped?.home ?? "", ".gemini", "config", "hooks.json"), workspaceDirs: [cwd] };
        // the wait is a startup await after sendTurn returned: detached, and read against the gate before the prompt is written
        gate.handoff(entry, async () => {
          const loaded = hasHookHome ? await gate.step(entry, awaitRelayHookLoaded(hookRelay.logPath, { ...expectHooks, allowWorkspaceHooks: noLimits() }, () => settled || stopRequested || closing || childClosed)) : { state: "refused" as const };
          // A launch the host power wrapper refused is owned by the narrower-profile retry (finalize): never settle it here.
          if (settled || stopRequested || retryingRelay) { turn.attemptNotWritten?.(launchAttempt); return; }
          // At every level, No limits included: without the hook nothing checks the turn, so it never starts.
          if (loaded.state !== "loaded") {
            if (bound && askStop()) { stop(); turn.notWritten?.(); try { refuseBoundAsk(1335); } catch {} if (!fencedOf(turnRef)?.lease) emit({ ...base(threadId, turnId), type: "runtime.error", message: LEDGER_REFUSAL_LINE }); settle(false, "memory-refused"); return; }
            console.warn(`${ENGINE} relay: agy did not load Murage's hook (${loaded.state}); the turn is refused before its prompt`);
            const itemId = `relay-unloaded-${turnId}`;
            emit({ ...base(threadId, turnId), type: "item.started", itemId, itemType: "tool", origin: "murage", title: noLimits() ? ANTIGRAVITY_SAFETY_RELAY_UNAVAILABLE : loaded.state === "foreign" ? antigravityForeignHooksNote(loaded.file) : ANTIGRAVITY_HOOK_NOT_LOADED, toolKind: "notice" });
            emit({ ...base(threadId, turnId), type: "item.completed", itemId, itemType: "tool", ok: true });
            stop();
            if (turn.attemptNotWritten) turn.attemptNotWritten(launchAttempt); else turn.notWritten?.();
            settle(false, noLimits() ? "safety_relay_unavailable" : "hook_not_loaded");
            return;
          }
          // The submission fence again, with no await between it and this write (SendTurnInput.beforeSubmit).
          let writeAttempt: number | void;
          turn.attemptSettled?.(launchAttempt);
          try {
            writeAttempt = turn.beforeSubmit?.();
            turn.attemptNotWritten?.(launchAttempt);
          } catch {
            turn.attemptNotWritten?.(launchAttempt);
            stop();
            // the boundary recorded this refusal itself; only a caller with no attempt API still gets the legacy withdraw
            if (!turn.attemptNotWritten) turn.notWritten?.();
            settle(false, "submission_refused");
            return;
          }
          gate.launch(entry, () => writePrompt());
          turn.attemptWritten?.(writeAttempt);
        }, classify);
      }

      return { turnId };
    };

    const sendTurn = (turn: SendTurnInput): Promise<{ turnId: string }> => emissionSource.run(turn.prewarm ? undefined : turn.sourceContext, () => sendTurnCaptured(turn));
    const sendTurnCaptured = async (turn: SendTurnInput) => {
      assertNativeIngressAdmission(turn, "antigravity");
      assertConsumingMountAdmission(turn, "server");
      turn = { ...turn, cwd: programFolderOrThrow(turn) };
      const { threadId } = turn;
      if (disposed) throw new Error("Antigravity instance is disposed");
      if (active.has(threadId) || pending.has(threadId)) throw new Error("a turn is already running on this thread");
      pending.add(threadId);
      const turnId = newId();
      const entry = gate.enter(threadId, { turnId, source: turn.prewarm ? undefined : turn.sourceContext });
      try {
        const result = await gate.run(entry, () => startTurn(turn, entry, turnId), classify);
        // Ended while starting, before any spawn (never live): pi.ts memred1, the room's cancelled dispatch asks for this exact turn's close.
        if (entry.done && !entry.live) unlaunched.launchedNothing(threadId, turnId);
        return result;
      } finally {
        pending.delete(threadId);
      }
    };

    const snapshot = async (): Promise<ProviderSnapshot> => {
      const env = environment();
      const probed = await probeVersion(env);
      const answered = probed.err ? null : probed.stdout.trim() || null;
      const probe = snapshotVersionOf(probed.err, probed.stdout);
      // Only a fresh answer re-verifies the CLI file; a held version (slow
      // probe) leaves the turn check to re-probe if `agy update` replaced it.
      if (answered) {
        verifiedVersion = answered;
        verifiedCliSig = cliSig(config.cli, env);
      } else if (!("version" in probe)) {
        verifiedVersion = null;
      }
      if (!("version" in probe)) return { state: "unavailable", ...probe };
      const { version } = probe;
      if (!supportsAntigravityStreamInput(version)) {
        return {
          state: "unavailable",
          reason: `Antigravity CLI ${ANTIGRAVITY_STREAM_INPUT_MIN_VERSION}+ is required. Run \`agy update\`.`,
          version,
        };
      }
      // No auth field: agy auth is keyring-backed with no reliable file marker
      // (~/.gemini/antigravity-cli/ exists after first run even when logged
      // out), so any file heuristic would overstate "signed in". Leave undefined.
      // On a Cloud home the launcher DOES know (the bot's root-only store holds the token, which this server cannot
      // read): a sign-in anywhere on the home is "they already pay for this". Otherwise still undefined.
      if ((await cloudEngineSignedInSomewhere(DRIVER_KIND)) === true) return { state: "available", version, authenticated: true, setUpOnHome: true };
      return { state: "available", version, authUnverified: true };
    };

    // A background run of the engine: a conversation deletion pauses these, and one it stopped starts again afterwards (engine-one-shots.ts).
    const generateText = async (prompt: string, botId?: string, cwd?: string): Promise<string> => {
      const folder = botFolderOrThrow({ cwd });
      return oneShots.run("antigravity", undefined, (signal) => generateTextNow(prompt, signal, botId, folder), true);
    };
    const generateTextNow = async (prompt: string, signal: AbortSignal, botId?: string, folder?: string): Promise<string> => {
      const cwd = botFolderOrThrow({ cwd: folder });
      const env = environment();
      const version = await versionForTurn(env);
      if (!supportsAntigravityStreamInput(version)) {
        throw new Error(
          version
            ? `Antigravity CLI ${ANTIGRAVITY_STREAM_INPUT_MIN_VERSION}+ is required (found ${version}). Run \`agy update\`.`
            : `\`${config.cli}\` CLI not found`,
        );
      }

      // Same scoped home as a turn, with no tools: the owner's personal
      // setup stays out of helper prompts too.
      let textScope: ReturnType<typeof buildAntigravityScopedHome> | null = null;
      let textEnv = env;
      try {
        textScope = buildAntigravityScopedHome({ realHome: realHomeOf(env), scopeRoot: antigravityScopeRoot(), name: `text-${newId()}`, servers: {} });
        textEnv = { ...env, HOME: textScope.home, USERPROFILE: textScope.home };
      } catch (error) {
        // Fails closed: a helper prompt never runs in the owner's real home.
        if (error instanceof HookRepairFailed) throw error;
        throw engineFolderUnavailable(ENGINE, error);
      }
      return new Promise<string>((resolve, reject) => {
        let child: ReturnType<typeof spawnCli>;
        try {
          child = spawnCli(
            config.cli,
            [
              "--input-format", "stream-json",
              "--output-format", "stream-json",
              "--model", "gemini-3.8-flash-low",
            ],
            // This call's copy of the scoped text environment names the bot it is made for.
            { cwd, env: (() => { const callEnv: NodeJS.ProcessEnv = { ...textEnv }; cloudTurnBot(callEnv, botId); return callEnv; })(), stdio: ["pipe", "pipe", "pipe"] },
            // S4 power (design sections 1 and 7): the helper prompt is an engine spawn on every OS.
            engineJob(),
          );
        } catch (error) {
          textScope?.dispose();
          reject(error);
          return;
        }
        children.add(child);
        textScope?.adoptChild(child.pid);
        const onStop = () => { killCliTree(child); finish(new Error("cancelled")); };
        signal.addEventListener("abort", onStop, { once: true });

        let settled = false;
        let response: string | null = null;
        let resultError: Error | null = null;
        let stdoutBuffer = "";
        const stderr = new EngineStderrCapture();
        const timer = setTimeout(() => {
          killCliTree(child);
          finish(new Error("Antigravity text generation timed out"));
        }, 60_000);
        timer.unref?.();
        const finish = (error?: Error) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener("abort", onStop);
          if (error) reject(error);
          else if (resultError) reject(resultError);
          else if (response !== null) resolve(response);
          else reject(new Error(stderr.cardEnd(8_192) || "Antigravity exited before returning a result"));
        };

        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (chunk) => {
          stdoutBuffer += chunk;
          let newline;
          while ((newline = stdoutBuffer.indexOf("\n")) !== -1) {
            const line = stdoutBuffer.slice(0, newline);
            stdoutBuffer = stdoutBuffer.slice(newline + 1);
            if (!line.trim()) continue;
            try {
              const event = registerBusyloopPayloadSite("read", JSON.parse(line));
              if (event.event !== "result") continue;
              const result = event.result ?? {};
              if (result.status === "SUCCESS" && typeof result.response === "string") response = result.response;
              else resultError = new Error(engineStderrRedacted(String(result.message ?? result.error ?? `Antigravity result: ${result.status ?? "unknown"}`), false));
            } catch {
              // Ignore non-protocol output; close below reports a missing result.
            }
          }
        });
        child.stderr.setEncoding("utf8");
        child.stderr.on("data", (chunk) => {
          stderr.push(chunk);
        });
        child.on("error", (error) => finish(error));
        child.on("close", (code) => {
          children.delete(child);
          textScope?.dispose();
          if (code === 0) finish();
          else if (hostPowerRefused(child)) finish(new Error(hostPowerMessage()));
          else finish(new Error(stderr.cardEnd(8_192) || `Antigravity exited ${code}`));
        });

        try {
          registerBusyloopRequestSite(fluxRouteFor(noFluxTraffic({ citation: "server/drivers/antigravity.ts:antigravityEnvironment; server/drivers/antigravity.test.ts:routing isolation", reason: "agy uses its own Google session; routing environment is stripped and the driver exposes no provider URL override" })), child.stdin.end(`${JSON.stringify({ event: "user", message: { content: prompt } })}\n`));
        } catch (error) {
          killCliTree(child);
          finish(error instanceof Error ? error : new Error(String(error)));
        }
      });
    };

    return withRequestDelivery({
      instanceId,
      driverKind: DRIVER_KIND,
      displayName: input.displayName,
      enabled: input.enabled,
      get models() {
        return models;
      },
      refreshModels,
      snapshot,
      adapter: {
        provider: DRIVER_KIND,
        mcpToolSurface: NEUTRAL_TOOL_SURFACE,
        capabilities: {
          sessionModelSwitch: "in-session",
          images: true,
          // Cloud box, Local VM, and VPS computers all mount through the
          // scoped mcp_config.json above. Only full-auto instances advertise
          // it: print mode has no interactive approval channel, and outside
          // --dangerously-skip-permissions agy auto-denies tools that would
          // prompt (the accept-edits shell behavior in the header comment),
          // so a non-fullAuto mount could never fire. localComputerMcp stays
          // unset on purpose — the host desktop requires per-action human
          // approval (see contracts.ts), which print mode cannot deliver in
          // any mode; that returns with the native ACP path (agy issue #31).
          browserMcp: config.fullAuto,
          memoryMcp: config.fullAuto,
          composioMcp: config.fullAuto,
          computerMcp: config.fullAuto,
          // The same approval limitation applies to bot-to-bot calls. The
          // harness only injects the short-lived agents proxy when this flag
          // is true, so safe-mode turns never expose a token they cannot use.
          agentsMcp: config.fullAuto,
          // The owner's own servers ride the same scoped file and the same rule: no
          // approval channel, so they are offered only when nothing asks.
          customMcp: config.fullAuto,
        },
        sendTurn,
        interruptTurn: async (threadId, turnId) => {
          // the gate first, before any await: a turn still starting ends as the stopped pair, a live one is stopped through its mark
          const current = active.get(threadId);
          // LLI-agy: a refusal the DRIVER is closing already owns this turn's one close: join its teardown, never a second stop. When
          // the lease won the close (or there is no refusal) the body below runs: it is the lease's fallback close.
          const R = fencedRefusalRegistry.byTurn(turnId ?? current?.turnId);
          if (R?.closer === "driver") {
            const closed = await R.teardown;
            return closed.confirmed ? { closeConfirmed: true } : { closeConfirmed: false, reason: closed.reason === "timeout" ? "timeout" : "stop-failed" };
          }
          const settled = leaseClosing.get(threadId);
          if (R?.closer === "lease" && turnId && current?.turnId !== turnId && settled?.turnId === turnId) {
            leaseClosing.delete(threadId);
            return await settled.confirmed() ? { closeConfirmed: true } : { closeConfirmed: false, reason: "timeout" };
          }
          if (turnId && current?.turnId !== turnId) {
            if (!unlaunched.knows(threadId, turnId)) return { closeConfirmed: false, reason: "stop-failed" };
            // memred3: agy never spawned for this turn; a mount relay it opened must be gone first.
            const relay = mountedRelays.get(turnId);
            return !relay || await relay.finish() ? { closeConfirmed: true } : { closeConfirmed: false, reason: "timeout" };
          }
          gate.ask(threadId, turnId);
          if (current?.confirmed) return await current.confirmed()
            ? { closeConfirmed: true } : { closeConfirmed: false, reason: "timeout" };
        },
        // Only a relayed turn (Auto, Full access) has asks: each is one tool call agy is waiting to run.
        respondToRequest: async (threadId, requestId, decision) => {
          const current=active.get(threadId),finish=current?.asks.get(requestId);
          if (!current || !finish || decision.behavior === "answer") return "unavailable";
          // The hook cannot substitute inputs. No limits releases the original
          // call, whose actual input is still checked for a wipe by finish.
          if (decision.behavior === "allow" && decision.updatedInput && !current.noLimits()) return await finish("deny", "user", "Murage allowed only a narrower form of this call; ask again in that form") ? "rejected" : "unavailable";
          if (!(await finish(decision.behavior, "user", decision.message))) return "unavailable";
          return decision.behavior === "allow" ? "allowed-once" : "rejected";
        },
        hasSession: (threadId) => active.has(threadId),
        stopAll: async () => {
          gate.ask();
          await reapChildren(); // also reap children that hung post-result
        },
        onEvent: (listener) => {
          listeners.add(listener);
          return () => listeners.delete(listener);
        },
      },
      generateText,
      dispose: async () => {
        disposed = true;
        // close, not stop: a quit or restart alone never reads as the owner's Stop (CLOSE-STOP-1014). The mark reaches live turns
        // (closeStop) and ends every turn still starting as the engine closing; each ending is delivered before dispose resolves.
        gate.close();
        const open = await gate.drain(providerCloseDeadlineMs());
        gate.settleOutstanding(open);
        await reapChildren(); // retain listeners on uncertainty
        listeners.clear();
      },
    }, answerTransport);
  },
};
