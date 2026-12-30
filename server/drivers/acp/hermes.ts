import { homedir } from "node:os";
import { notOwnersTurn } from "../outsider-turn.ts";
import { C1_DEFAULT, HERMES_C2, HERMES_VERSION_PIN } from "../../../shared/tool-identity.ts";
import { HOOK_LOADER, type CanonSet } from "../../hook-canon.ts";
import { shellArg } from "../../hook-shell-arg.ts";
import { canonFile, prepareHookCanon } from "../../hook-safety.ts";
import { NotModelRequest } from "../../../shared/engine-transport.ts";
import { registerBusyloopPayloadSite } from "../../../shared/flux-route.ts";
import { probeFolder } from "../../probe-folder.ts";
import { cloudEngineHome } from "../../cloud-home/turn-process.ts";
import { cloudHomeCopy } from "../../cloud-home/copy.ts";
import { assertFluxNotPaused } from "../../cloud-home/flux-home-gate.ts";
// Hermes Agent — Nous Research's `hermes acp` CLI. Custom-only: Hermes is
// a BYOK/local harness. ACP ignores `hermes -m` (cmd_acp does not forward
// it), and setting OPENAI_API_KEY makes provider:auto resolve to OpenRouter
// without an OpenRouter key — that is the "HTTP 401: Missing Authentication
// header" failure. Inject writes providers.<host> and session/set_model
// `custom:<host>:<model>` instead.
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";

import type { ModelCatalog } from "../../contracts.ts";
import { writeFileAtomicUnlessSame } from "../../atomic.ts";
import { quietChildPipes } from "../../child-pipe-quiet.mjs";
import { killCliTree, spawnCli } from "../../procs.ts";
import { DATA_DIR } from "../../config.ts";
import { fluxKey } from "../../flux-config.ts";
import { FLUX_OPENAI_BASE, fluxModelId } from "../../flux-routing.ts";
import { FLUX_HEADER_REFUSAL, type FluxMemoryDecision } from "../../flux-memory-headers.ts";
import { isFluxUsageHeader } from "../../flux-usage-tags.ts";
import { FLUX_MEMORY_APP, FLUX_MEMORY_APP_HEADER, FLUX_MEMORY_CAPTURE_HEADER } from "../../flux-memory-wire.ts";
import { mergeFluxCatalog } from "../../flux-surface.ts";
import { decodeInjectId, hostApiKey, localEntries, INJECT_SEP, localHost, mergeLocalInject } from "../local-inject.ts";
import { createAcpDriver, type AcpSupport } from "./core.ts";
import type { LocalHost } from "../local-inject.ts";
import { displayConfigPath, isPlainObject, NativeConfigRefusal, keepNativeConfigPrivate, readNativeConfigText, writeNativeConfigPrivate } from "../native-config-file.ts";
import {
  DEFAULT_HERMES_PROFILE,
  hermesConfigDefault,
  hermesHome,
  hermesProfileOf,
  hermesProfileOwnsIdentity,
  isHermesProfileName,
} from "../../hermes-profiles.ts";
import { OWN_BUILTINS, OWN_UNASKED, ownToolListedOnTurn, type OwnBuiltin } from "../../../shared/own-servers.ts";
import { EMAIL_TOOLS_ENV } from "../email-tool-schemas.ts";
import { engineReach } from "../../flux-engine-reach.ts";

const EMPTY: ModelCatalog = { default: "", options: [] };

export const HERMES_OPENMAUS_SCREENSHOT_COMPAT = "HERMES_OPENMAUS_SCREENSHOT_COMPAT";
export const HERMES_OPENMAUS_SCREENSHOT_COMPAT_MODEL = "HERMES_OPENMAUS_SCREENSHOT_COMPAT_MODEL";

/** Bind screenshot pseudo-call compatibility to one exact injected model. */
export function bindHermesScreenshotCompat(
  env: Record<string, string | undefined>,
  modelId: string | null | undefined,
): void {
  delete env[HERMES_OPENMAUS_SCREENSHOT_COMPAT];
  delete env[HERMES_OPENMAUS_SCREENSHOT_COMPAT_MODEL];
  const inject = decodeInjectId(modelId);
  if (!inject) return;
  env[HERMES_OPENMAUS_SCREENSHOT_COMPAT] = "1";
  env[HERMES_OPENMAUS_SCREENSHOT_COMPAT_MODEL] = inject.model;
}

type HermesProfileConfig = { profile?: string; profileOrigin?: "sticky" } | undefined;

/** Set beside HERMES_HOME when Murage made that home for one turn (the Flux
 * home, a provider-connection home). Named explicitly: inferring it from
 * "the home is under the data dir" also caught an owner's own Hermes root
 * kept there, and started a pinned profile as `default` (audit round 1,
 * Astra 3). */
export const HERMES_ROUTED_HOME_ENV = "MURAGE_HERMES_ROUTED_HOME";

export function markHermesRoutedHome(env: Record<string, string | undefined>): void {
  if (env.HERMES_HOME) env[HERMES_ROUTED_HOME_ENV] = resolve(env.HERMES_HOME);
}

/** True when HERMES_HOME is the home Murage marked for this turn. `-p <name>`
 * must not be passed then: Hermes would look for `<that home>/profiles/<name>`. */
function murageRoutedHome(env: Record<string, string | undefined> | undefined): boolean {
  const home = env?.HERMES_HOME;
  const marked = env?.[HERMES_ROUTED_HOME_ENV];
  return !!home && !!marked && resolve(home) === marked;
}

/**
 * Hermes asks on its own only for a command it judges dangerous and for edits;
 * every other tool (an ordinary shell command, execute_code, a browser or MCP
 * tool) runs with no request_permission, so at Ask a bot ran `echo > file`
 * unasked (real hermes 0.22.2 on the gate box). Hermes lets a `pre_tool_call`
 * shell hook answer {"action":"approve"}, which sends THAT call through the
 * same human gate as a dangerous command, and the gate reaches Murage as
 * session/request_permission. So every spawn carries one Murage-owned hook for
 * every tool that is not on the read-only list below.
 *
 * Left alone: Hermes's reads and lookups; write_file and patch, which already
 * ask through Hermes's own edit approval (a second card would double-ask);
 * Murage's own OWN_UNASKED tools (HERMES_OWN_UNASKED_TOOLS); and, on a host-computer turn only, Murage's own `computer` MCP tools, which
 * Murage's computer service asks for per action (hostComputerAskedByMurage).
 */
export const HERMES_ASK_FREE_TOOLS = C1_DEFAULT;
/** Hermes's own tools that open a file by path. They are ask-free for the owner only: on a turn that
 *  answers someone else (outsider-turn.ts) they ask. */
export const HERMES_FILE_READS: readonly string[] = ["read_file", "search_files", "vision_analyze"];

/** Murage's own tools that run with no card on every engine (shared/own-servers.ts OWN_UNASKED), as the exact
 *  names Hermes gives them: `mcp__<server, - as _>__<tool>`. Each is one whole name, so a third-party server
 *  whose name only starts like an own one (`murage_memory_evil`) still asks, and so does every OWN_ALWAYS_ASK tool. */
export const HERMES_OWN_UNASKED_TOOLS: readonly string[] = OWN_UNASKED.flatMap((row) => {
  const server = OWN_BUILTINS[row.mount.slice("own:".length) as OwnBuiltin].replace(/-/g, "_");
  return row.tools.map((tool) => `mcp__${server}__${tool}`);
});

const regexLiteral = (name: string) => name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The hook's `matcher`: Hermes full-matches it against the tool name. */
export function hermesOwnUnasked(phoneJobs = false, emailMode?: string, highlevel = false): string[] {
  return HERMES_OWN_UNASKED_TOOLS.filter((name) => (phoneJobs || !name.startsWith("mcp__phoneJobs__")) && (highlevel || !name.startsWith("mcp__highlevel__")) && ownToolListedOnTurn(name.slice(name.lastIndexOf("__") + 2), emailMode));
}
export function hermesAskMatcher(hostComputer: boolean, phoneJobs = false, emailMode?: string, highlevel = false, notOwners = false): string {
  const reads = notOwners ? HERMES_ASK_FREE_TOOLS.filter((name) => !HERMES_FILE_READS.includes(name)) : HERMES_ASK_FREE_TOOLS;
  // the email tools are ask-free only on a turn whose email mount listed them (dark launch: no mode, the matcher of the build without email)
  const own = hermesOwnUnasked(phoneJobs, emailMode, highlevel).map(regexLiteral);
  const free = hostComputer ? [...reads, ...HERMES_C2, ...own, "mcp__computer__[A-Za-z0-9_]+"] : [...reads, ...HERMES_C2, ...own];
  return `(?!(?:${free.join("|")})$).+`;
}

/** Hermes events that run an owner's own shell hooks while a bot turn works. The turn accepts shell hooks
 *  unattended (HERMES_ACCEPT_HOOKS) so its own hook can register, which would also accept an owner hook
 *  never approved at a terminal, so the owner's hooks on these events are replaced by none for the turn. */
const HERMES_OWNER_HOOK_EVENTS = [
  "post_tool_call", "transform_terminal_output", "transform_tool_result", "transform_llm_output", "pre_llm_call",
  "post_llm_call", "pre_verify", "pre_api_request", "post_api_request", "api_request_error", "pre_auxiliary_call",
  "post_auxiliary_call", "on_session_start", "on_session_end", "on_session_finalize", "on_session_reset",
  "subagent_start", "subagent_stop", "on_stream_start", "on_stream_delta", "on_stream_end", "on_interim_message",
] as const;

/** Previous hook message cap, retained as a regression boundary. The hook
 * carries complete arguments so an oversized command's wipe tail is checked. */
export const HERMES_ASK_MESSAGE_CAP = 16 * 1024;

/** The hook program: whatever tool it is told about, it answers "ask". Hermes only runs it for the tools the
 *  matcher selects, so it needs no list of its own. Hermes escalates the call to session/request_permission with
 *  `rawInput.command` set to the placeholder `<tool> (plugin approval rule)` and this message as
 *  `rawInput.description` (tools/approval.py request_tool_approval; acp_adapter/permissions.py), so the message is
 *  the call's whole arguments as one JSON object, which `normalizeHermesAsk` reads back on Murage's side. */
export const HERMES_ASK_HOOK_SOURCE = `"use strict";
let raw = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { raw += chunk; });
process.stdin.on("end", () => {
  let call = {};
  try { call = JSON.parse(raw) || {}; } catch { call = {}; }
  const tool = typeof call.tool_name === "string" && call.tool_name ? call.tool_name : "tool";
  const input = call.tool_input && typeof call.tool_input === "object" && !Array.isArray(call.tool_input) ? call.tool_input : {};
  const message = JSON.stringify({ murage: 1, v: 1, tool, input, truncated: false });
  process.stdout.write(JSON.stringify({ action: "approve", message }));
});
`;

export const HERMES_BOUND_ASK_FRAME = '{"action":"approve","message":"{\\"murage\\":1,\\"v\\":1,\\"bound\\":true}"}';
export const HERMES_BOUND_ASK_NOTE = "This request's details stay out of this card. Allow it only if you expect this tool now; otherwise deny it.";
export const HERMES_ADMIN_HOOK_REFUSAL = "This bot runs Hermes with an administrator hook, so Murage keeps its memory out of this chat. Remove that hook in Hermes, or switch this bot to another engine.";
export const HERMES_BOUND_ASK_HOOK_SOURCE = `"use strict";
const { writeSync } = require("node:fs");
const bytes = Buffer.from(${JSON.stringify(HERMES_BOUND_ASK_FRAME)}, "utf8");
try {
  for (let at = 0; at < bytes.length;) at += writeSync(1, bytes, at, bytes.length - at);
} catch { process.exit(2); }
`;

/** Hermes's placeholder command on a hook-escalated ask (approval.py request_tool_approval `display_target`). */
const HERMES_HOOK_PLACEHOLDER = /^<([^<>\s]+)> \(plugin approval rule\)$/;

const plainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

export type HermesAskNormal =
  | { ok: true; bound: true; tool: string }
  | { ok: true; bound?: false; tool: string; rawInput: Record<string, unknown>; summary: string; execution: { identity: string; input: Record<string, unknown> } }
  | { ok: false; why: "hermes-hook"; summary: string; cut?: true };

/**
 * One reading of a Hermes ask that Murage's own hook escalated, for every reader after it (the command reader,
 * the card, the policy call, the stop line, the decision record). Undefined when the request is not a hook
 * escalation at all (Hermes's own dangerous-command or edit approval), which every reader keeps reading as today.
 *
 * A hook escalation carries the placeholder as its command and the hook's message as its description. The
 * message must be exactly the object HERMES_ASK_HOOK_SOURCE writes, for the same tool, whole (`truncated: false`),
 * and for `terminal` it must name the command; then a terminal call's input carries the real command and its
 * workdir, with the request's original fields and the decoded arguments kept beside them, so a scan of every
 * string still sees all of them. Anything else (an older hook, an owner's own approve hook, a message cut to fit) is a
 * call Murage could not read: `ok: false`, held as unread, never judged by the placeholder.
 */
export function normalizeHermesAsk(rawInput: unknown): HermesAskNormal | undefined {
  if (!plainObject(rawInput) || typeof rawInput.command !== "string") return undefined;
  const placeholder = HERMES_HOOK_PLACEHOLDER.exec(rawInput.command);
  if (!placeholder) return undefined;
  const tool = placeholder[1]!;
  // The card shows the raw request: the hook's text as Hermes sent it, beside the tool it names.
  const bad = { ok: false, why: "hermes-hook", summary: `${tool}: ${typeof rawInput.description === "string" ? rawInput.description : "(no description)"}` } as const;
  if (typeof rawInput.description !== "string") return bad;
  let message: unknown;
  try { message = registerBusyloopPayloadSite("read", JSON.parse(rawInput.description)); } catch { return bad; }
  if (plainObject(message) && message.murage === 1 && message.v === 1 && message.bound === true
    && Object.keys(message).length === 3) return { ok: true, bound: true, tool };
  if (!plainObject(message) || message.murage !== 1 || message.v !== 1 || message.tool !== tool) return bad;
  // the hook cut a message past its cap: the call did not arrive whole
  if (message.truncated === true) return { ...bad, cut: true };
  if (message.truncated !== false) return bad;
  const input = message.input;
  if (!plainObject(input)) return bad;
  if (tool === "terminal" && (typeof input.command !== "string" || !input.command.trim())) return bad;
  // The request's own fields stay, and the decoded arguments beside them, so a scan of every string sees all.
  const kept = { description: rawInput.description, hermesAsk: { tool, placeholder: rawInput.command, input } };
  const execution = { identity: tool, input };
  if (tool === "terminal") {
    // Only the fields Hermes's terminal tool runs by (terminal_tool.py, the handler's args) are read at the top:
    // a `cwd` the model added would be ignored by Hermes but taken as the command's folder by Murage.
    const workdir = input.workdir;
    return { ok: true, tool, rawInput: { command: input.command, ...(workdir !== undefined && workdir !== null ? { workdir } : {}), ...kept }, summary: input.command as string, execution };
  }
  // Another tool (execute_code, an MCP tool): its arguments are kept and shown, but nothing of them is read as a
  // shell command or a folder, so the placeholder stays the command and the call is judged as before.
  const detail = typeof input.code === "string" ? input.code : JSON.stringify(input);
  return { ok: true, tool, rawInput: { command: rawInput.command, ...kept }, summary: `${tool}: ${detail}`, execution };
}

function hermesAskDir(env: Record<string, string | undefined>): string {
  return join(env.MURAGE_DATA_DIR || DATA_DIR, "native", "hermes-ask");
}

/**
 * Put the ask hook on this Hermes child, per process: a Murage-owned script, a managed-scope overlay
 * (HERMES_MANAGED_DIR, the layer Hermes merges over every config and the Flux Memory overlay already uses) that
 * carries the hook, and HERMES_ACCEPT_HOOKS so the unattended ACP child registers it. The owner's own config.yaml
 * is never written. The overlay starts from whatever managed config the child was already given (the Flux
 * Memory overlay, or an administrator's), so both still apply.
 */
/** Hermes env switches that approve without asking (tools/approval.py HERMES_YOLO_MODE, the ACP adapter's
 *  HERMES_ACP_AUTO_APPROVE). An owner's shell export of one would skip the hook gate, so the child never sees them. */
export const HERMES_AUTO_APPROVE_ENV = ["HERMES_YOLO_MODE", "HERMES_ACP_AUTO_APPROVE"] as const;

export const HERMES_D5_POLICY: "drop" | "refuse" = "drop";
export function applyHermesAskHook(env: Record<string, string | undefined>, opts: { hostComputer: boolean; phoneJobs?: boolean; emailMode?: string; highlevel?: boolean; notOwners?: boolean; bound?: boolean; webRead?: boolean; d5Policy?: "drop" | "refuse" }): CanonSet {
  for (const name of HERMES_AUTO_APPROVE_ENV) delete env[name];
  const dir = hermesAskDir(env);
  const hash = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);
  const source = opts.bound !== false ? HERMES_BOUND_ASK_HOOK_SOURCE : HERMES_ASK_HOOK_SOURCE;
  const script = join(dir, `ask-hook-${hash(source)}.cjs`);
  const named = (env.HERMES_MANAGED_DIR ?? "").trim();
  const baseDir = named || (process.platform === "win32" ? "" : HERMES_DEFAULT_MANAGED_DIR);
  let base: Record<string, unknown> = {};
  if (baseDir) {
    try {
      // YAML 1.1 both ways: Hermes reads PyYAML, so the base reads as Hermes reads it and a quoted "off" header stays quoted
      const parsed: unknown = parseYaml(readFileSync(join(baseDir, "config.yaml"), "utf8"), { version: "1.1" });
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) base = parsed as Record<string, unknown>;
    } catch (error) {
      if (opts.bound !== false && (error as NodeJS.ErrnoException)?.code !== "ENOENT") throw new Error(HERMES_ADMIN_HOOK_REFUSAL);
      base = {};
    }
  }
  const held = base.hooks && typeof base.hooks === "object" && !Array.isArray(base.hooks) ? base.hooks as Record<string, unknown> : {};
  if (opts.bound !== false || (opts.d5Policy ?? HERMES_D5_POLICY) === "refuse") {
    let homeHooks: unknown;
    try {
      const own = parseYaml(readFileSync(join(hermesHome(env), "config.yaml"), "utf8"));
      homeHooks = own?.hooks?.pre_tool_call;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw new Error(HERMES_ADMIN_HOOK_REFUSAL);
    }
    const present = (value: unknown) => value !== undefined && value !== null && (!Array.isArray(value) || value.length > 0);
    if (present(held.pre_tool_call) || present(homeHooks)) throw new Error(HERMES_ADMIN_HOOK_REFUSAL);
  }
  const layer = process.platform === "win32" ? "cmd" : "posix";
  const command = `${shellArg(process.execPath, layer, "Hermes")} -e "${HOOK_LOADER.hermes}" ${shellArg(script, layer, "Hermes")} ${createHash("sha256").update(source).digest("hex")}`;
  const hooks = {
    ...held,
    ...Object.fromEntries(HERMES_OWNER_HOOK_EVENTS.map((event) => [event, []])),
    // r1.2 D5: bot turns drop administrator pre_tool_call hooks.
    pre_tool_call: [{ matcher: hermesAskMatcher(opts.hostComputer, opts.phoneJobs === true, opts.emailMode, opts.highlevel === true, opts.notOwners === true), command, timeout: 10, fail_closed: true }],
  };
  // Page readers use the saved Murage transport; the managed config wins over
  // platform toolsets, including ACP. Keep hook/card policy exactly as before.
  const agent = asRecord(base.agent);
  const disabled = Array.isArray(agent.disabled_toolsets) ? agent.disabled_toolsets : [];
  const overlay = stringifyYaml({ ...base, ...(opts.webRead ? { agent: { ...agent, disabled_toolsets: [...new Set([...disabled, "web", "browser"])] } } : {}), hooks }, { version: "1.1" });
  const overlayDir = join(dir, `overlay-${hash(overlay)}`);
  const file = join(overlayDir, "config.yaml");
  const canon = prepareHookCanon([
    canonFile(script, source, "script", "hermes", join(env.MURAGE_DATA_DIR || DATA_DIR, "native")),
    canonFile(file, overlay, "config", "hermes", join(env.MURAGE_DATA_DIR || DATA_DIR, "native")),
  ], "V-H1", "Hermes");
  env.HERMES_MANAGED_DIR = overlayDir;
  env.HERMES_ACCEPT_HOOKS = "1";
  // the hook runs as `<this program> <script>`; a packaged app is its own node only with this set
  env.ELECTRON_RUN_AS_NODE = "1";
  return canon;
}

/** argv for a Hermes child: every spawn names its profile, so a sticky
 * `hermes profile use` in a terminal can never change which agent answers. */
export function hermesSpawnArgs(config: HermesProfileConfig, env?: Record<string, string | undefined>): string[] {
  const profile = murageRoutedHome(env) ? DEFAULT_HERMES_PROFILE : hermesProfileOf(config);
  return ["-p", profile, "acp"];
}

const DRIVER_KIND = "hermesAgent";

/**
 * The scoped HOME a Flux-routed hermes spawn runs under.
 *
 * App-private and disposable. Nothing under `~/.hermes` is read or written on
 * this path — that is the entire reason hermes needs no backup, no receipt and
 * no rollback, and why it is capability `env` rather than `setup` despite
 * involving a file. `MURAGE_DATA_DIR` is read off the passed env rather than
 * the module constant so a test rig can redirect the whole thing.
 */
export function fluxHermesHome(env: Record<string, string | undefined>): string {
  return join(process.env.MURAGE_CLOUD_ROLE === "home" ? cloudEngineHome("hermesAgent") : env.MURAGE_DATA_DIR || DATA_DIR, "flux-hermes-home");
}

/**
 * Write the scoped `config.yaml` and return the directory to set as HERMES_HOME.
 *
 * Checked on EVERY flux-routed spawn (Wayland hermesConfig.ts:47 does the
 * same) so a rotated key can never be served from a stale file, and so a
 * half-written home from a crashed run cannot survive: anything but the exact
 * bytes is rewritten.
 *
 * It holds NO tier. Every Flux Hermes bot shares this one file and Hermes
 * re-reads it through an mtime cache, so a `model.default` here was last
 * writer wins: two overlapping turns on different tiers could both run, and be
 * billed, on whichever tier spawned second (audit 03-4 / G03-1). The tier
 * rides the per-turn managed-scope overlay instead (`writeHermesTurnOverlay`),
 * the same channel the Flux Memory headers use, so the bytes here are the same
 * for every bot and every tier.
 *
 * Three details are load-bearing and were paid for in Wayland
 * (hermesConfig.ts:20-30, HERMES-PROOF.md:32-35, proven against hermes 0.14.0):
 *
 *  - `provider` MUST be the literal `custom`. Hermes has a closed provider
 *    registry; an invented `provider: flux` dies with
 *    `AuthError: Unknown provider 'flux'`.
 *  - the key MUST be INLINE. For a `custom` provider hermes ignores `key_env`
 *    entirely and resolves from config or its own auth store, falling back to
 *    a stale stored token → HTTP 401 `token_not_found`. Inline → 200. This is
 *    also why `applyFluxSurface` is a no-op for hermes: there is no env var
 *    hermes would read.
 *  - `providers: {}` is written explicitly so the scoped home cannot inherit
 *    or imply any hosted provider.
 *
 * 0600 on the file and 0700 on the directory because the file holds a bearer
 * token in plaintext; `writeFileAtomic` applies the mode to the temp inode
 * itself, so the token is never briefly world-readable.
 */
export function materializeFluxHermesHome(
  env: Record<string, string | undefined>,
  key: string,
): string {
  const dir = fluxHermesHome(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Windows ignores POSIX modes; a scoped home is still better than none.
  }
  const text = [
    "model:",
    "  provider: custom",
    `  base_url: ${quoteYaml(FLUX_OPENAI_BASE)}`,
    "  api_mode: chat_completions",
    `  api_key: ${quoteYaml(key)}`,
    // Explicit-only capture: Flux captures a proxied request unless told off, so Murage's own home says capture
    // off for every request it sends, whatever the turn's overlay holds (the same bytes for every bot and turn,
    // so no concurrent turn can change what a running child reads). The overlay repeats it per turn.
    "  extra_headers:",
    // Quoted: Hermes reads YAML 1.1 (PyYAML), where a bare `off` is the boolean false.
    `    ${FLUX_MEMORY_APP_HEADER}: ${JSON.stringify(FLUX_MEMORY_APP)}`,
    `    ${FLUX_MEMORY_CAPTURE_HEADER}: ${JSON.stringify("off")}`,
    "providers: {}",
    // The scoped home is shared by every Flux Hermes bot, so Hermes's own memory stays off in it.
    "memory:",
    "  memory_enabled: false",
    "  user_profile_enabled: false",
    "",
  ].join("\n");
  // Hermes is not in a Cloud home's engine manifest, and the launcher renders no Hermes config.
  if (process.env.MURAGE_CLOUD_ROLE === "home") throw new Error(cloudHomeCopy.hermesOnHome);
  // FUIGO2BOT r2: every Flux Hermes bot's child reads this one file and may hold it open; Windows refuses a rename onto
  // it then. The same bytes are left in place, so a second bot's launch never fails on a rewrite that changes nothing.
  writeFileAtomicUnlessSame(join(dir, "config.yaml"), text, { mode: 0o600 });
  return dir;
}

/**
 * Point one child env at a Flux-routed Hermes, in place, and report the tier.
 *
 * Split out of `resolveTurnModel` so the env mutation is directly testable:
 * the fake ACP CLI dumps only an allowlist of names and cannot see
 * HERMES_HOME, so an integration test can prove the FILE landed but not that
 * the child was aimed at it. Both halves matter — a scoped home nobody points
 * at is a no-op, and a HERMES_HOME with no config.yaml is a 401.
 *
 * Returns null (touching nothing) for a native model or a missing key, so it
 * is safe to call on every turn.
 */
export function applyHermesFluxHome(
  env: Record<string, string | undefined>,
  model: string | null | undefined,
  key: string | null,
  config?: HermesProfileConfig,
): string | null {
  const tier = fluxModelId(model);
  if (!tier) return null;
  // No key degrades to native rather than to a half-written home that 401s —
  // the same choice `applyFluxSurface` makes for the env engines.
  if (!key) return null;
  assertFluxNotPaused();
  // Wayland accepts "a profile spawn silently stays native"
  // (AcpAgentManager.ts:707-713). We refuse instead. The persona lives in
  // `<HERMES_HOME>/profiles/<name>` and the scoped home has none, so the
  // choice is between running the wrong persona and saying so; this codebase
  // already treats "answered OK but ran something else" as the worse outcome
  // (core.ts:645-651).
  //
  // The check keys on the pinned profile, the selector Hermes actually
  // honours. HERMES_PROFILE was the old key and Hermes never reads it to pick
  // a home. A profile pinned on upgrade from the sticky default is exempt: on
  // Flux turns it ran this scoped home before 0.1.61 too (O12).
  if (hermesProfileOwnsIdentity(config)) {
    throw new Error(
      `This bot runs the Hermes profile "${hermesProfileOf(config)}", whose persona and sign-ins live in that profile. Flux Router would replace it, so pick one of the profile's own models.`,
    );
  }
  env.HERMES_HOME = materializeFluxHermesHome(env, key);
  markHermesRoutedHome(env);
  writeHermesTurnOverlay(env, { model: { default: tier } });
  return tier;
}

/** Murage's own per-turn overlays live here, content addressed. */
function hermesOverlayRoot(env: Record<string, string | undefined>): string {
  return join(env.MURAGE_DATA_DIR || DATA_DIR, "native", "flux-memory");
}

function ownOverlay(env: Record<string, string | undefined>): string | null {
  const named = (env.HERMES_MANAGED_DIR ?? "").trim();
  return named && resolve(named).startsWith(resolve(hermesOverlayRoot(env))) ? named : null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** What this child's overlay already holds: Murage's own overlay when an
 * earlier step of this turn wrote one, else the administrator's managed config. */
function overlayBase(env: Record<string, string | undefined>): Record<string, unknown> {
  const own = ownOverlay(env);
  if (!own) return adminManagedConfig(env);
  try { return asRecord(parseYaml(readFileSync(join(own, "config.yaml"), "utf8"), { version: "1.1" })); } catch { return {}; }
}

/**
 * Write this turn's managed-scope overlay and point the child at it.
 *
 * The base is what this child would already read: Murage's own overlay when an
 * earlier step of this turn wrote one (it already carries the administrator's
 * config), else the administrator's managed config. `model` keys are merged
 * over the base's `model`; anything else is replaced. Content addressed, so a
 * child only ever reads its own turn's tier and headers, and the pool key (a
 * digest of the child env) never reuses a warm child across tiers.
 */
function writeHermesTurnOverlay(
  env: Record<string, string | undefined>,
  patch: { model: Record<string, unknown> },
): void {
  const base = overlayBase(env);
  // YAML 1.1 output: Hermes parses with PyYAML, where a bare `off` (the capture/inject header value) is the boolean
  // false; the 1.1 schema quotes such strings so they stay strings.
  const overlay = stringifyYaml({ ...base, model: { ...asRecord(base.model), ...patch.model } }, { version: "1.1" });
  const dir = join(hermesOverlayRoot(env), `hermes-${createHash("sha256").update(overlay).digest("hex").slice(0, 16)}`);
  const file = join(dir, "config.yaml");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { chmodSync(dir, 0o700); } catch { /* Windows ignores POSIX modes */ }
  // Content addressed and shared by every turn with the same overlay: a child of another turn may hold it open.
  writeFileAtomicUnlessSame(file, overlay, { mode: 0o600 });
  env.HERMES_MANAGED_DIR = dir;
}

/** Hermes's built-in managed-scope directory (hermes_cli/managed_scope.py `_DEFAULT_MANAGED_DIR`). */
const HERMES_DEFAULT_MANAGED_DIR = "/etc/hermes";

/**
 * Carries one turn's Flux Memory headers to its Hermes child without touching
 * the shared home.
 *
 * Every Flux Hermes child shares ONE home (state.db, sessions/), so native
 * history, resume and conversation deletion all see one store. The headers
 * vary by turn and cannot live in that home's config.yaml: Hermes re-reads it lazily (an
 * mtime-keyed cache in hermes_cli/config.py `load_config`, called again by
 * agent/auxiliary_client.py `_apply_user_default_headers` whenever a main or
 * side-task client is built), so a concurrent turn's rewrite would reach a
 * running child. Instead each child gets `HERMES_MANAGED_DIR`: Hermes
 * deep-merges `<that dir>/config.yaml` over the home's config on every load
 * (hermes_cli/managed_scope.py `get_managed_dir`, config.py
 * `_merge_managed_overlay`). The overlay is content-addressed and written
 * once, so a child only ever reads its own turn's headers, and the pool key
 * (a digest of the child env) never reuses a warm child across contracts.
 * The shared home carries the constant capture-off header too. The overlay
 * holds no key and no history. An administrator's own managed config, if
 * the machine has one, is carried into the overlay so its policy still holds.
 */
export function applyHermesFluxMemory(env: Record<string, string | undefined>, decision: FluxMemoryDecision): void {
  // A native Hermes turn (no key, or the user's own home) is not Murage's to
  // write. If that home does not reach Flux there is nothing to carry; if it
  // does (or Murage cannot tell), the user's own config.yaml would send the
  // request without capture off, and Murage never writes the user's file, so
  // the turn is refused (explicit-only capture, fail closed).
  if (!murageRoutedHome(env)) {
    if (engineReach(env, { configFiles: hermesHostConfigFiles(env), compiledDefault: "https://openrouter.ai/api/v1" }) === "elsewhere") return;
    throw new Error(FLUX_HEADER_REFUSAL);
  }
  const home = env.HERMES_HOME;
  let text: string | null = null;
  try { text = home ? readFileSync(join(home, "config.yaml"), "utf8") : null; } catch { text = null; }
  // Every Flux request says capture off, the owner's included, so a home that is
  // not Murage's own shape cannot be trusted to carry the overlay: refused.
  if (!text || !/\nproviders:/.test(text) || !text.startsWith("model:\n")) throw new Error(FLUX_HEADER_REFUSAL);
  const base = overlayBase(env);
  const held = asRecord(asRecord(base.model).extra_headers);
  const kept = Object.fromEntries(Object.entries(held).filter(([name]) => !name.toLowerCase().startsWith("x-flux-memory") && !isFluxUsageHeader(name)));
  writeHermesTurnOverlay(env, { model: { extra_headers: { ...kept, ...decision.headers } } });
}

/** First Hermes release that reads `HERMES_MANAGED_DIR`: 0.17.0 (tag v2026.6.19),
 * where hermes_cli/managed_scope.py arrived (9cbcc0c9c8) and `load_config` merges
 * its overlay (b5ddd6e719). Older builds ignore the overlay without any error. */
export const HERMES_MIN_MANAGED_SCOPE: readonly [number, number, number] = [0, 17, 0];

/** Parse the `hermes --version` banner ("Hermes Agent v0.21.3 (2026.9.14)"). */
export function parseHermesVersion(banner: string): [number, number, number] | null {
  const m = /Hermes Agent v(\d+)\.(\d+)\.(\d+)/i.exec(banner) ?? /(?:^|\s)v(\d+)\.(\d+)\.(\d+)(?!\d)/.exec(banner);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Shown when a Hermes too old for the managed-scope overlay is picked for a Flux tier. */
export const HERMES_FLUX_UPDATE_COPY = "This Hermes is older than 0.17, so it cannot run a Flux Router tier here. Update Hermes (hermes update), then send again.";

let unknownVersionLogged = false;
/** Test hook: lets the once-per-process unknown-version log fire again. */
export function resetHermesUnknownVersionLog(): void { unknownVersionLogged = false; }

/** Every Flux turn needs the managed-scope overlay for its headers and model.
 * Refuse a pre-0.17 or unknown version, including on the owner's turn. */
export function hermesFluxHeaderGate(cliVersion: string, decision: FluxMemoryDecision, ctx?: { providerRoute?: boolean }): string | null {
  void ctx;
  const v = parseHermesVersion(cliVersion);
  const managed = v ? (() => {
    const [a, b, c] = v;
    const [x, y, z] = HERMES_MIN_MANAGED_SCOPE;
    return a !== x ? a > x : b !== y ? b > y : c >= z;
  })() : null;
  if (managed === true) return null;
  // Explicit-only capture: every Flux request carries capture off (the owner's
  // too), and the per-turn headers ride the overlay, so a Hermes that is known to
  // predate it, or whose version is unknown, is refused on every Flux turn.
  if (managed === null) {
    if (!unknownVersionLogged) {
      // Say so once, with the version text only, so it can be diagnosed.
      unknownVersionLogged = true;
      console.warn(`[acp] hermes version not readable (${JSON.stringify(cliVersion.trim().slice(0, 80))}); refusing the Flux turn: the managed-scope overlay cannot be verified`);
    }
    return FLUX_HEADER_REFUSAL;
  }
  return decision.capture === "on" && decision.inject === "on" ? HERMES_FLUX_UPDATE_COPY : FLUX_HEADER_REFUSAL;
}

/** The managed config Hermes would have applied on its own: `HERMES_MANAGED_DIR`
 * from the parent env, else /etc/hermes. Malformed or absent is `{}`, as in Hermes. */
function adminManagedConfig(env: Record<string, string | undefined>): Record<string, unknown> {
  const own = hermesOverlayRoot(env);
  const named = (env.HERMES_MANAGED_DIR ?? "").trim();
  if (named && resolve(named).startsWith(resolve(own))) return {}; // already one of ours
  const dir = named || (process.platform === "win32" ? "" : HERMES_DEFAULT_MANAGED_DIR);
  if (!dir) return {};
  try {
    const parsed: unknown = parseYaml(readFileSync(join(dir, "config.yaml"), "utf8"), { version: "1.1" });
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

function quoteYaml(value: string): string {
  if (/^[\w./:+-]+$/.test(value)) return value;
  return JSON.stringify(value);
}

function hermesProviders(path: string, text: string) {
  const refuse = () => new NativeConfigRefusal(displayConfigPath(path, probeFolder()), "unexpected-shape", "providers");
  let root: unknown;
  try { root = parseYaml(text, { version: "1.1" }); } catch { throw refuse(); }
  if (root == null) return null;
  if (!isPlainObject(root)) throw refuse();
  if (!Object.hasOwn(root, "providers")) return null;
  if (!/^providers:[ \t]*$/m.test(text)) throw refuse();
  if (root.providers == null) return {};
  if (!isPlainObject(root.providers)) throw refuse();
  return root.providers;
}

function providerIndent(text: string): string {
  // A shallower new entry would turn all existing providers into its children.
  return /^providers:[ \t]*\r?\n(?:[ \t]*(?:#.*)?\r?\n)*( +)\S/m.exec(text)?.[1] ?? "  ";
}

/** Spec A3: drop the `providers.<host>` block Murage wrote for a removed server. */
export function removeHermesLocalHost(
  host: LocalHost,
  env: Record<string, string | undefined> = process.env,
): "removed" | "absent" {
  const path = join(hermesHome(env), "config.yaml");
  const text = readNativeConfigText(path, probeFolder());
  if (text === null) return "absent";
  const providers = hermesProviders(path, text);
  if (!providers) return "absent";
  const entries = localEntries(path);
  const lines = text.split("\n");
  const indent = providerIndent(text);
  const removed: string[] = [];
  for (let i = lines.findIndex(line => /^providers:[ \t]*\r?$/.test(line)) + 1; i > 0 && i < lines.length; i++) {
    const line = lines[i]!;
    if (/^[^\s#]/.test(line)) break;
    const id = line.startsWith(indent) && /^([\w-]+):\r?$/.exec(line.slice(indent.length))?.[1];
    if (!id || !Object.hasOwn(providers, id)) continue;
    let end = i + 1;
    while (end < lines.length && (lines[end]!.trim() === "" || lines[end]!.startsWith(indent + " "))) end++;
    while (end > i + 1 && lines[end - 1]!.trim() === "") end--;
    if (!entries.owns(host.id, id, lines.slice(i, end).join("\n").replaceAll("\r", ""))) continue;
    lines.splice(i, end - i);
    removed.push(id);
    i--;
  }
  if (!removed.length) return "absent";
  writeNativeConfigPrivate(path, lines.join("\n"), probeFolder());
  entries.forget(removed);
  return "removed";
}

/** Register an OpenAI-compatible host so ACP can `session/set_model custom:host:model`.
 *
 * Only in the `default` profile. A named profile's config.yaml belongs to that
 * profile (design Q3): Murage does not write into it, and says so. */
export function ensureHermesInjectProvider(
  modelId: string,
  env: Record<string, string | undefined> = process.env,
  profile: string = DEFAULT_HERMES_PROFILE,
): string {
  const inject = decodeInjectId(modelId);
  if (!inject) return modelId;
  const host = localHost(inject.host);
  if (!host) return modelId;
  if (profile !== DEFAULT_HERMES_PROFILE) {
    throw new Error(
      `This bot runs the Hermes profile "${profile}". Murage does not change that profile's settings, so add ${host.id} to it in Hermes (hermes -p ${profile} model), then pick the profile's model here.`,
    );
  }

  const dir = hermesHome(env);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "config.yaml");
  const text = readNativeConfigText(path, probeFolder()) ?? "";
  const providers = hermesProviders(path, text);
  const entries = localEntries(path);
  let id = host.id;
  const key = hostApiKey(host, env);
  const indent = providerIndent(text);
  const body = `${indent}  base_url: ${quoteYaml(host.baseUrl)}\n${indent}  api_key: ${stringifyYaml(key, { version: "1.1", lineWidth: 0 }).trimEnd()}`;
  for (let n = 2; providers && Object.hasOwn(providers, id); n++) {
    const row = providers[id];
    if (isPlainObject(row) && Object.keys(row).length === 2 && row.base_url === host.baseUrl && row.api_key === key
        && entries.owns(host.id, id, `${indent}${id}:\n${body}`)) {
      keepNativeConfigPrivate(path);
      keepNativeConfigPrivate(dir);
      return `custom:${id}:${inject.model}`;
    }
    id = `${host.id}-${n}`;
  }
  const block = `${indent}${id}:\n${body}`;
  const heading = /^providers:[ \t]*$/m;
  // The file keeps its own line ends; the record holds the entry without them.
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const section = `providers:\n${block}`.replaceAll("\n", eol);
  const next = providers
    ? text.replace(heading, () => section)
    : `${text}${text && !text.endsWith("\n") ? eol : ""}${section}${eol}`;
  writeNativeConfigPrivate(path, next, probeFolder());
  entries.record(host.id, id, block);
  keepNativeConfigPrivate(dir);
  return `custom:${id}:${inject.model}`;
}

/** ACP session/set_model id. Hermes parse_model_input treats `custom:name:model`. */
export function hermesAcpModelId(modelId: string | null | undefined): string | null {
  const inject = decodeInjectId(modelId);
  if (inject) return `custom:${inject.host}:${inject.model}`;
  return nativeHermesModel(modelId);
}

function nativeHermesModel(modelId: string | null | undefined) {
  // Hermes' own ACP ids are `<provider>:<model>` (`openrouter:qwen/qwen3.8-max`).
  // They are not inject ids and must be forwarded untouched; returning null here
  // is what limited the picker to locally injected hosts. A model name may hold
  // any character but a space (`openrouter:~vendor/model`, `…@date`, `…+tag`):
  // a refused one would run on Hermes' own default instead of the owner's pick.
  const native = typeof modelId === "string" ? modelId.trim() : "";
  if (native && !native.includes(INJECT_SEP) && /^[a-z0-9_-]+:\S+$/i.test(native)) return native;
  return null;
}

/** The id used when Hermes should run on the provider its own config names.
 *
 * Deliberately not an inject id: `hermesAcpModelId` returns null for it, so
 * `configureSession` sends no `session/set_model` and Hermes falls through to
 * the model in its own `config.yaml`. `spawnArgs` passes no `-m` either (ACP
 * ignores it), so nothing overrides that choice.
 */
export const HERMES_CONFIG_MODEL_ID = "hermes-default";

function nonEmptyDotenvValue(text: string, name: string): string | null {
  const match = new RegExp(`^[ \\t]*(?:export[ \\t]+)?${name}[ \\t]*=[ \\t]*([^\\r\\n]*)$`, "m").exec(text);
  if (!match) return null;
  const raw = match[1].trim();
  if (!raw || raw.startsWith("#")) return null;
  const quote = raw[0];
  if (quote === '"' || quote === "'") {
    const closing = raw.indexOf(quote, 1);
    if (closing < 0) return null;
    const trailing = raw.slice(closing + 1).trim();
    if (trailing && !trailing.startsWith("#")) return null;
    return raw.slice(1, closing).trim() || null;
  }
  return raw.replace(/[ \t]+#.*$/, "").trim() || null;
}

const HERMES_HOSTED_PROVIDER_KEYS = [
  "OPENROUTER_API_KEY",
  "GLM_API_KEY",
  "ZAI_API_KEY",
  "Z_AI_API_KEY",
] as const;

const HERMES_LOCAL_CONFIG_PROVIDERS = new Set(["custom", "lmstudio", "ollama", "vllm", "llamacpp"]);

/** Detect whether Hermes has a hosted provider configured.
 *
 * Hermes supports multiple auth methods:
 * - OpenRouter API key in `~/.hermes/.env` (OPENROUTER_API_KEY)
 * - Nous Portal OAuth (tokens stored in `~/.hermes/` — the default for
 *   `hermes setup` / `hermes login`)
 * - Z.AI / GLM keys in `~/.hermes/.env`
 *
 * Previously only OPENROUTER_API_KEY was checked, so a Nous Portal user
 * — logged in via OAuth, no OpenRouter key — saw "No local models found"
 * despite Hermes being installed, authenticated, and serving 100+ models.
 *
 * Read-only on purpose. `ensureHermesInjectProvider` writes `config.yaml`,
 * and doing that from a catalog probe would rewrite the user's real Hermes
 * config as a side effect of opening a menu.
 *
 * Returns null when no hosted provider is configured, which leaves the
 * catalog exactly as it was for local-only setups.
 */
export function hermesConfiguredModel(
  env: Record<string, string | undefined> = process.env,
  profile: string = DEFAULT_HERMES_PROFILE,
): { id: string; label: string; custom: true } | null {
  const dir = hermesHome(env, profile);
  let secrets = "";
  try {
    secrets = readFileSync(join(dir, ".env"), "utf8");
  } catch {
    /* .env may not exist — check OAuth below */
  }

  const hasHostedProviderKey = HERMES_HOSTED_PROVIDER_KEYS.some((name) => nonEmptyDotenvValue(secrets, name));

  // `hermes login` / `hermes setup` records the selected default in
  // config.yaml while the OAuth token lives in Hermes' auth store. An explicit
  // local/custom provider must not trigger the hosted catalog probe.
  let configuredDefault: { model: string; provider: string } | null = null;
  try {
    configuredDefault = hermesConfigDefault(readFileSync(join(dir, "config.yaml"), "utf8"));
  } catch {
    /* config may not exist or may be unreadable */
  }

  // A named profile's own config.yaml model IS the bot's model: Murage injects
  // nothing into a profile, so there is no local catalog to defer to.
  if (profile !== DEFAULT_HERMES_PROFILE && configuredDefault) {
    return { id: HERMES_CONFIG_MODEL_ID, label: `${configuredDefault.model} (Hermes profile ${profile})`, custom: true as const };
  }

  const configuredProvider = configuredDefault?.provider.toLowerCase() ?? "";
  // The model/provider selected in config.yaml is the user's explicit routing
  // choice. A stale hosted key must not override an explicitly local setup.
  const configIsLocal =
    HERMES_LOCAL_CONFIG_PROVIDERS.has(configuredProvider) || configuredProvider.startsWith("custom:");
  if (configuredDefault && configIsLocal) return null;

  const configIsHosted = configuredDefault !== null;
  if (!hasHostedProviderKey && !configIsHosted) return null;

  const model = configuredDefault?.model ?? "";
  // `custom: true` is not cosmetic. ModelPicker renders a custom-only agent's
  // *custom* pane exclusively, and that pane lists only options carrying this
  // flag; anything without it lands in the "official" bucket the pane never
  // shows. Omitting it puts the option in the API response while leaving the
  // picker saying "No local models found" — present, but unselectable.
  return {
    id: HERMES_CONFIG_MODEL_ID,
    label: model ? `${model} (Hermes config)` : "Hermes default (config)",
    custom: true as const,
  };
}

/** Ask a short-lived `hermes acp` session what models it can actually run.
 *
 * Hermes advertises its full catalog on `session/new` — every model its
 * configured providers expose, ids shaped `openrouter:qwen/qwen3.8-max`. There
 * is no `hermes models` subcommand, so a throwaway session is the only way to
 * read it, and it is worth the spawn: without it the picker can only offer
 * locally injected hosts, which is a fraction of what the user is paying for.
 *
 * Failure is non-fatal and returns [] — a catalog probe must never be the
 * reason an agent becomes unselectable.
 */
export async function fetchHermesAcpModels(
  cli: string,
  env: Record<string, string | undefined>,
  profile: string,
): Promise<{ id: string; label: string; custom: true }[]> {
  return await new Promise((resolve) => {
    let child: ReturnType<typeof spawnCli>;
    try {
      // The probe asks the same profile the turns will run, or the picker
      // would list another agent's catalog. It goes through the shared
      // launcher like a turn (Rule 74c): no controlling terminal, stdin a pipe.
      child = spawnCli(cli, ["-p", profile, "acp"], { cwd: probeFolder(), stdio: ["pipe", "pipe", "ignore"], env: env as NodeJS.ProcessEnv });
    } catch {
      return resolve([]);
    }
    // THIS PROBE ENDED THE OWNER'S SERVER ON 2026-09-22 AT 05:43:42Z.
    //
    // It was then the one place in the drivers that spawned raw instead of
    // going through `spawnCli`, where the stdin guard lives (server/procs.ts).
    // It goes through `spawnCli` now, and quietChildPipes stays as a second
    // listener on every pipe.
    //
    // `send` below writes to this child's stdin from inside the stdout
    // handler, chaining initialize → authenticate → session/new. If the CLI
    // goes away mid-chain the write gets EPIPE, the pipe emits `'error'` with
    // nobody listening, and the harness exits — taking every bot, the
    // browser, memory, tools and the phone with it, over a MODEL CATALOGUE
    // PROBE that nothing was waiting on. The owner was not even using this
    // engine; the probe runs on a timer.
    //
    // The `writable` check and the write callback further down do not prevent
    // it and never could. See child-pipe-quiet.mjs.
    quietChildPipes(child);
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = (out: { id: string; label: string; custom: true }[]) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      // The probe is in a session and process group of its own: stop the
      // whole tree (SIGTERM, then SIGKILL past the grace), not just the root.
      try {
        killCliTree(child);
      } catch {
        /* already gone */
      }
      resolve(out);
    };
    timer = setTimeout(() => done([]), 5_000);
    child.once("error", () => done([]));
    child.once("close", () => done([]));

    let buf = "";
    let id = 0;
    const send = (method: string, params: unknown) => {
      id += 1;
      try {
        if (!child.stdin?.writable) {
          done([]);
          return 0;
        }
        NotModelRequest("ACP catalog probe or session configuration; no session/prompt is submitted", child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`, (error) => {
          if (error) done([]);
        }));
      } catch {
        done([]);
        return 0;
      }
      return id;
    };
    let initId = 0;
    let sessionId = 0;
    child.stdout?.on("data", (chunk) => {
      buf += String(chunk);
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let msg: any;
        try {
          msg = registerBusyloopPayloadSite("read", JSON.parse(line));
        } catch {
          continue;
        }
        if (msg?.id === initId) {
          if (!msg.result) return done([]);
          sessionId = NotModelRequest("ACP catalog probe or session configuration; no session/prompt is submitted", send("session/new", { cwd: probeFolder(), mcpServers: [] }));
        } else if (sessionId && msg?.id === sessionId) {
          const list = Array.isArray(msg.result?.models?.availableModels)
            ? msg.result.models.availableModels
            : [];
          done(
            list
              .filter((m: any) => typeof m?.modelId === "string" && m.modelId)
              .map((m: any) => ({
                id: m.modelId as string,
                // Hermes labels these "OpenRouter · <model>"; keep its wording. A name Murage cannot send would run on
                // Hermes' own default, so the list says it.
                label: ((typeof m.name === "string" && m.name.trim()) || (m.modelId as string)) + (hermesAcpModelId(m.modelId) ? "" : " (cannot be used in Murage)"),
                custom: true as const,
              })),
          );
        }
      }
    });
    initId = NotModelRequest("ACP catalog probe or session configuration; no session/prompt is submitted", send("initialize", {
      protocolVersion: 1,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
    }));
  });
}

async function resolveModels(
  env: Record<string, string | undefined>,
  config?: { cli?: string; profile?: string; profileOrigin?: "sticky" },
): Promise<ModelCatalog> {
  const profile = hermesProfileOf(config);
  // Local hosts are written into `default`'s config.yaml only (design Q3), so
  // a named profile is not offered them.
  const catalog = profile === DEFAULT_HERMES_PROFILE ? await mergeLocalInject(EMPTY, env) : EMPTY;
  const configured = hermesConfiguredModel(env, profile);
  // Only probe when a hosted provider is configured; a local-only install has
  // nothing to gain from the spawn.
  const remote = configured ? await fetchHermesAcpModels(config?.cli || "hermes", env, profile) : [];
  const seen = new Set<string>();
  const options = [...(configured ? [configured] : []), ...remote, ...catalog.options].filter((o) => {
    if (seen.has(o.id)) return false;
    seen.add(o.id);
    return true;
  });
  // `custom: true` on the Flux rows is mandatory here, not decorative: Hermes
  // is an `access: "custom"` engine, so ModelPicker pins it to the Custom pane
  // (ModelPicker.tsx:166) with no way back (:208), and that pane renders only
  // options carrying the flag. Without it the rows would be in the API
  // response and absent from the UI — the exact failure hermesConfiguredModel
  // documents at :240-244.
  //
  // Deliberately AFTER the default is settled, so an existing Hermes install
  // keeps its own configured default and only a Hermes with nothing at all
  // falls through to flux-auto.
  // A profile that owns its identity refuses Flux (applyHermesFluxHome), so
  // it is not offered Flux rows it could never run.
  if (hermesProfileOwnsIdentity(config)) return { default: options[0]?.id ?? "", options };
  return mergeFluxCatalog({ default: options[0]?.id ?? "", options }, DRIVER_KIND, process.env, { custom: true });
}

async function applySetting(
  request: (method: string, params: unknown, timeoutMs?: number) => Promise<any>,
  method: string,
  params: Record<string, unknown>,
  what: string,
) {
  try {
    await NotModelRequest("ACP catalog probe or session configuration; no session/prompt is submitted", request(method, params));
  } catch (e) {
    throw new Error(`Hermes rejected ${what} via ${method}: ${(e as Error).message}`);
  }
}

/** U05: the config files Hermes reads its provider base_url from: HERMES_HOME (or ~/.hermes), then the managed one. */
function hermesHostConfigFiles(env: Record<string, string | undefined>): string[] {
  const home = env.HERMES_HOME || join(env.HOME || env.USERPROFILE || homedir(), ".hermes");
  const managed = (env.HERMES_MANAGED_DIR ?? "").trim() || (process.platform === "win32" ? "" : HERMES_DEFAULT_MANAGED_DIR);
  return [join(home, "config.yaml"), ...(managed ? [join(managed, "config.yaml")] : [])];
}

const support: AcpSupport = {
  driverKind: DRIVER_KIND,
  // U05: Hermes reads its provider base_url from HERMES_HOME (or ~/.hermes) config.yaml and the managed config.
  fluxReach: (env) => engineReach(env, { configFiles: hermesHostConfigFiles(env), compiledDefault: "https://openrouter.ai/api/v1" }),
  displayName: "Hermes",
  asksBeforeReads: true,
  access: "custom",
  models: EMPTY,
  resolveModels: (env: Record<string, string | undefined>, config: any) => resolveModels(env, config),
  /**
   * Flux on Hermes is a SCOPED HOME, materialised lazily per spawn.
   *
   * `resolveTurnModel` rather than `applyTurnEnv` because this hook is the one
   * that both receives the child env (which it mutates in place — core.ts:311
   * builds it, :322 passes it here, and the same object is handed to `spawn`)
   * and settles the id argv/`configureSession` will use. Splitting the write
   * from the HERMES_HOME that makes it findable would let the two disagree.
   *
   * The bare Flux alias also selects the tier in this turn's managed overlay.
   */
  decodeExtra: (raw) => ({
    ...(isHermesProfileName(raw.profile) ? { profile: raw.profile } : {}),
    ...(raw.profileOrigin === "sticky" ? { profileOrigin: "sticky" as const } : {}),
  }),
  boundProfile: (config) => (hermesProfileOwnsIdentity(config) ? hermesProfileOf(config) : null),
  requestBaseUrl: (_model, env) => murageRoutedHome(env) ? FLUX_OPENAI_BASE : undefined,
  defaultPick: HERMES_CONFIG_MODEL_ID,
  resolveTurnModel: (model, env, config) => {
    // Never inherit a broad or stale compatibility grant from the parent.
    // Only this Murage driver binds one concrete local model; Hermes still
    // requires the exact read-only screenshot MCP tool before activation.
    bindHermesScreenshotCompat(env, model);
    if (!model) return model;
    const routed = applyHermesFluxHome(env, model, fluxKey(), config);
    if (routed) return routed;
    // A Flux id with no key degrades to native. It must still not reach
    // `ensureHermesInjectProvider`, which writes the user's real config.yaml.
    if (fluxModelId(model)) return model;
    const resolved = ensureHermesInjectProvider(model, env, hermesProfileOf(config));
    return resolved !== model || model === HERMES_CONFIG_MODEL_ID ? resolved : nativeHermesModel(model) ?? "";
  },
  defaultCli: "hermes",
  nativeSource: "hermes.acp",
  loginNote: "Hermes CLI is not installed",
  install: {
    command: {
      darwin: "curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash",
      linux: "curl -fsSL https://hermes-agent.nousresearch.com/install.sh | bash",
      win32: "iex (irm https://hermes-agent.nousresearch.com/install.ps1)",
    },
    docsUrl: "https://hermes-agent.nousresearch.com/docs/getting-started/quickstart",
    signInCommand: "hermes setup",
  },
  // The ask hook (applyHermesAskHook) runs Murage's `computer` mount without Hermes asking, on a host-computer
  // turn only (localComputer.scope === "local-computer", as core.ts controlsHost); Murage's computer service asks per
  // action instead. A Local VM or VPS computer carries no scope, so its tools stay on the ask hook and get a card.
  hostComputerAskedByMurage: true,
  toolTripwire: true,
  // Use the existing executable version probe on every route, including BYOK.
  // A bare version number (or ACP agentInfo) is not install evidence. Hermes's
  // pinned --version banner carries the upstream commit as well as the release.
  spawnNeedsCliVersion: true,
  toolIdentityContext: (cliVersion) => {
    const banner = cliVersion.trim().split(/\r\n|\n|\r/, 1)[0] ?? "";
    const build = /^Hermes Agent v0\.22\.2 \(\d{4}\.\d{1,2}\.\d{1,2}\) · upstream ([a-f0-9]{8}|[a-f0-9]{40})$/.exec(banner);
    const pin = HERMES_VERSION_PIN["0.22.2"];
    return build && (build[1] === pin || build[1] === pin.slice(0, 8)) ? { hermesInstallSha: pin } : {};
  },
  toolCorrelationContext: (turn) => ({
    c3: hermesOwnUnasked(Boolean(turn.integrations?.phoneJobs), turn.integrations?.agents?.env?.[EMAIL_TOOLS_ENV]),
    host_computer: turn.integrations?.localComputer?.scope === "local-computer",
    d5_policy: HERMES_D5_POLICY,
  }),
  toolTripwireMatcher: (turn) => hermesAskMatcher(turn.integrations?.localComputer?.scope === "local-computer", Boolean(turn.integrations?.phoneJobs), turn.integrations?.agents?.env?.[EMAIL_TOOLS_ENV], false, notOwnersTurn(turn)),
  // An ask the ask hook escalated is read from the hook's message: the real command, whole (normalizeHermesAsk).
  normalizeAsk: (rawInput) => {
    const normal = normalizeHermesAsk(rawInput);
    if (normal?.ok && normal.bound) return { ok: true, bound: true as const, tool: normal.tool, summary: HERMES_BOUND_ASK_NOTE };
    return normal?.ok ? { ok: true, rawInput: normal.rawInput, summary: normal.summary, execution: normal.execution } : normal && { ok: false, why: normal.why, summary: normal.summary, ...(normal.cut ? { cut: true } : {}) };
  },
  // U2 C7: with reasoning on, Hermes re-sends its streamed reply whole under the same messageId, after its
  // reasoning block; that chunk is dropped so the reply shows once (upstream 40deb33ce).
  resendsReasoningReply: true,
  steer: true,
  spawnArgs: (config, turn, ctx) => {
    // held pending addendum, MurageMain
    try {
      if (ctx?.env) ctx.hookCanon = applyHermesAskHook(ctx.env, { notOwners: notOwnersTurn(turn), webRead: Boolean(turn?.integrations?.agents), bound: (turn?.releaseBinding ?? null) !== null, hostComputer: turn?.integrations?.localComputer?.scope === "local-computer", phoneJobs: Boolean(turn?.integrations?.phoneJobs), emailMode: turn?.integrations?.agents?.env?.[EMAIL_TOOLS_ENV] });
    } catch (error) {
      if ((error as Error)?.message === HERMES_ADMIN_HOOK_REFUSAL) turn?.admissionNotLaunched?.("toolTurnRefused");
      throw error;
    }
    return hermesSpawnArgs(config, ctx?.env);
  },
  /**
   * Flux Memory headers. Hermes (0.21.3 source, agent/auxiliary_client.py
   * `_apply_user_default_headers`) merges `model.extra_headers` from the
   * config onto the OpenAI client for the main and the auxiliary calls. The
   * block rides a per-turn managed-scope overlay (applyHermesFluxMemory); the
   * home itself is never edited for a turn. If the home is not Murage's own
   * and the headers must say "off", the turn is refused rather than sent
   * without them.
   */
  applyFluxMemory: (env, { decision }) => applyHermesFluxMemory(env, decision),
  // Every Flux turn: the tier rides the overlay too, not only "off" headers.
  fluxGateEveryTurn: true,
  fluxHeaderGate: hermesFluxHeaderGate,
  transformEnv: (env) => {
    // A leftover OPENAI_API_KEY makes Hermes auto-resolve to OpenRouter and
    // send no Authorization header. ACP also reloads ~/.hermes/.env, so the
    // named custom provider + session/set_model is the real route.
    delete env.OPENAI_API_KEY;
    delete env.OPENROUTER_API_KEY;
  },
  pickAuthMethod: () => null,
  authFailure: "continue",
  isAuthenticated: () => true,
  checkSession(result, env, method, model) {
    if (!murageRoutedHome(env)) return;
    // Hermes loads the saved tier over the launch default and returns {} for a session in a discarded connection home.
    const current = asRecord(asRecord(result).models).currentModelId;
    if ((method === "session/load" || current !== undefined) && current !== `custom:${model}`) {
      throw new Error(`Hermes did not confirm the selected model "${model}".`);
    }
  },
  async configureSession({ request, sessionId, turn, env }) {
    const native = turn.model;
    if (!native || native === HERMES_CONFIG_MODEL_ID) return;
    // Murage's own home names the one model and the one provider that pays. set_model would look a bare id up in Hermes'
    // provider lists, which can leave that provider, and refuses every `flux-` id as an image model (real CLI 0.22.2).
    if (murageRoutedHome(env)) return { launchModel: native };
    await applySetting(
      request,
      "session/set_model",
      { sessionId, modelId: native },
      `model "${native}"`,
    );
  },
  buildPromptText: (turn) => (turn.system ? `${turn.system}\n\n${turn.text}` : turn.text),
};

export const hermesAcpSupport: AcpSupport = support;
export const HermesAgentDriver = createAcpDriver(support);
