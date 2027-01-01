import { withHideInherit } from "../../shared/win-hide-child-process.mjs";
import { NotModelRequest } from "../../shared/engine-transport.ts";
import { registerBusyloopPayloadSite } from "../../shared/flux-route.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The Codex pre-execution gate (lanes/release103/APP-GRANT-DESIGN-FINAL.AGREED-r10.md Rules 67 and 68).
//
// Codex runs a `PreToolUse` hook BEFORE a tool call executes and obeys its answer. Murage writes one matcher-free
// `PreToolUse` handler and one `SessionStart` handler into a bot's scoped CODEX_HOME. Both run the same small script, which
// talks to a socket Murage listens on; the script can only print allow, print deny, or exit 2. Murage maps every delivery to
// an allow, a deny, or an ordinary ask through the same `request.opened` path the approval requests use.
//
// This module holds everything that does not need a running turn: the version policy, the files written into the scope, the
// owner-hook strip of the config copy, the trust handshake, the socket, the delivery mapping, the apply_patch reader and the
// Rule 67 tripwire table. codex.ts wires them to a turn.
import { DATA_DIR } from "../config.ts";
import { canonFile, prepareHookCanon, releaseHookCanon } from "../hook-safety.ts";
import type { CanonSet } from "../hook-canon.ts";
import { HOOK_LOADER } from "../hook-canon.ts";
import { shellArg } from "../hook-shell-arg.ts";
import { hookCodeOf, HOOK_CONTROL_FRAMES, CONTROL_WRITE_SOURCE, PRE_TOOL_CODES } from "./hook-control.ts";
export { CARD_ANSWERED_NOTE, DENY_TIMEOUT_NOTE, type HookCode } from "./hook-control.ts";
export { hookCodeOf, HOOK_CONTROL_FRAMES } from "./hook-control.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { releaseNativeAnswer } from "./engine-input.ts";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, readdirSync, readFileSync, unlinkSync } from "node:fs";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

import { inProjectCheck, realPathInOrder } from "../../shared/in-project.ts";
import { isOwnUnasked, OWN_WEB_SEARCH_TOOL, ownWebSearchRunsUnasked } from "../../shared/own-servers.ts";
import { ABSENT_PINS } from "../../shared/arg-vocabulary.ts";
import { GATE_MESSAGE_BYTES, HOOK_LIVENESS_MS } from "../../shared/scan-limits.ts";
import type { McpMountRecord } from "../../shared/mount-identity.ts";
import type { PhoneAskTurn } from "../phone-calls/contracts.ts";
import { phoneAskLine } from "./phone-tool-schemas.ts";
import { TOOL_NAMES } from "../settings/tools-off.ts";

export { HOOK_LIVENESS_MS };
/** Rule 68c on Windows: the SessionStart bound also covers Codex starting its PowerShell wrapper, two cmd.exe and a cold start of the
 *  packaged Murage binary, under load or an antivirus scan (1.0.3 RUN B: the wrapper alone started 10 s in), so it is wider there. It
 *  runs from hook/started on current builds, and from turn/start on older builds. Expiry still refuses
 *  the turn, and a late proof is never taken. */
export const HOOK_LIVENESS_WIN32_MS = 45_000;
export interface HookLivenessSetting { ms: number; source: "env" | "win32" | "default" }
/** The effective bound and where it came from: MURAGE_CODEX_HOOK_LIVENESS_MS when it is a positive number, else the platform's. */
export function hookLivenessSetting(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): HookLivenessSetting {
  const override = Number(env.MURAGE_CODEX_HOOK_LIVENESS_MS);
  if (override > 0) return { ms: override, source: "env" };
  return platform === "win32" ? { ms: HOOK_LIVENESS_WIN32_MS, source: "win32" } : { ms: HOOK_LIVENESS_MS, source: "default" };
}
export const hookLivenessBound = (platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): number => hookLivenessSetting(platform, env).ms;

/** Rule 68g: the oldest Codex whose hooks Murage builds the gate on. Probed offline (lane ag103-cx3, 2026-10-18): 0.129.0 and 0.163.0
 *  list a `hooks.json` handler pair from the scoped home, take the trust write through `config/batchWrite` and list both as trusted. */
export const CODEX_GATE_MIN = [0, 129, 0] as const;

/** The first Codex that refuses the retired ask-for-everything approval policy (`untrusted`). Probed offline on the npm builds, no
 *  login, no network (lane ag103-cx3, 2026-10-18): 0.129.0, 0.140.0..0.148.0 start with `-c approval_policy="untrusted"`; 0.149.0 (and
 *  0.150.0, 0.156.0, 0.163.0) exit before `initialize` with `approval_policy = "untrusted" is no longer supported; remove this
 *  setting`. The app-server's own `thread/start` still takes the value on every one of those builds (it is the config file and `-c` that
 *  refuse), so the retirement shows at spawn, which is where Murage's pin lives. */
export const CODEX_UNTRUSTED_RETIRED_MIN = [0, 149, 0] as const;

/** Rule 68e. Codex joins a namespace and function without a separator in PreToolUse.
 * Discovery and waiting do not invoke the tool or direct a helper. */
export const CODEX_LOCAL_ORDINARY: readonly string[] = [
  "update_plan", "clockcurr_time", "clocksleep", "list_agent_models", "tool_search", "collaborationlist_agents", "collaborationwait_agent",
];
const CODEX_NATIVE_ASK = [
  "list_dir", "grep_files", "list_mcp_resources", "list_mcp_resource_templates", "read_mcp_resource",
  "collaborationspawn_agent", "collaborationsend_message", "collaborationfollowup_task", "collaborationinterrupt_agent",
];
const UNKNOWN_TOOL = "Murage does not know this tool";

/** CODEX-WEB-1020: the names a GPT model calls its native web tool by (`web.run` arrives as `web__run`). Codex has no such tool on a
 *  turn that mounts Murage's agents server (codex.ts turns native search off there), so the call cannot run. Exact names only. */
export const CODEX_NATIVE_WEB_NAMES: readonly string[] = ["web__run", "web.run", "web_run", "web_search", "web__search", "web__search_query", "web__open", "web__find"];

/** CODEX-WEB-1020, seen on a real turn (Codex 0.167.2, gate box, 2026-11-19): with native search off, a GPT model searches through
 *  the ChatGPT apps server instead, `codex_apps` / `search_service.web_run`, which the hook receives as
 *  `mcp__codex_apps__search_service__web_run`. It is no mount of this turn, so it raised a card nobody could remember an answer
 *  for. It also opens URLs from the provider's side, so it is not allowed: it gets the same words as a native web name.
 *  Since 1.0.27 every turn starts with that server off (codex.ts CODEX_TOOL_SURFACE_ARGS); this answer stays for a Codex that
 *  offers it anyway. */
export const CODEX_APPS_SERVER = "codex_apps";
export const CODEX_APPS_WEB_TOOLS: readonly string[] = ["search_service__web_run", "search_service.web_run", "search_service_web_run"];

/** What the model is told when it calls a native web name on a turn whose search is Murage's own: the tool that works, by the
 *  name Codex gives it. A deny, never an allow: the native call is not judged and not run.
 *  q1024-toolgaps M1: a tool the Tools switches hide from the agents list (`toolsHidden`) is never named; the bot is told it is off. */
export function codexWebRedirect(agentsEngineName: string, toolsHidden: ReadonlySet<string> = new Set()): string {
  const server = codexToolServerName(agentsEngineName);
  const search = !toolsHidden.has(OWN_WEB_SEARCH_TOOL), read = !toolsHidden.has("web_read");
  if (search && read) return `That web tool is not on this turn. Search with mcp__${server}__${OWN_WEB_SEARCH_TOOL} and open a page with mcp__${server}__web_read.`;
  if (read) return `That web tool is not on this turn, and web search is switched off for this bot in Settings (Tools). Open a page by its address with mcp__${server}__web_read.`;
  if (search) return `That web tool is not on this turn. Search with mcp__${server}__${OWN_WEB_SEARCH_TOOL}. Reading whole pages is switched off for this bot in Settings (Tools).`;
  return "That web tool is not on this turn, and web search and page reading are switched off for this bot in Settings (Tools). Carry on without the web, or tell the owner, who can switch them back on there.";
}

/** q1024-toolgaps M1: the agents tools hidden on this turn, read from the agents mount's launch list (MURAGE_TOOLS_HIDDEN, the
 *  list the proxy itself hides at launch: agents-proxy.ts launchHiddenTools). Absent = nothing hidden; garbage hides every
 *  governed tool (fail closed, as the proxy does). */
export function codexToolsHidden(agentsEnv: Readonly<Record<string, string>> | undefined): Set<string> {
  const raw = agentsEnv?.MURAGE_TOOLS_HIDDEN;
  if (raw === undefined) return new Set();
  try {
    const parsed: unknown = registerBusyloopPayloadSite("read", JSON.parse(raw));
    if (Array.isArray(parsed) && parsed.every((name) => typeof name === "string")) return new Set(parsed as string[]);
  } catch { /* fall through */ }
  return new Set(Object.values(TOOL_NAMES).flat());
}

/** q1024-toolgaps M1 (ASTRA :11957): a bound hook writes only fixed frames (LASTRESORT §2), so the web redirect reaches the model as
 *  one of four fixed frames, one per pair of web switches, worded for the name Codex always gives the agents mount (codex.ts
 *  murageMounts.agents). Still Murage's own fixed words, never runtime content: a redirect worded any other way reads the policy frame. */
const CODEX_WEB_REDIRECT_HIDES = { "deny.web.both": [], "deny.web.readonly": [OWN_WEB_SEARCH_TOOL], "deny.web.searchonly": ["web_read"], "deny.web.off": [OWN_WEB_SEARCH_TOOL, "web_read"] } as const;
const CODEX_DENIALS = [
  ...Object.entries(CODEX_WEB_REDIRECT_HIDES).map(([code, hidden]) => [code, codexWebRedirect("agents", new Set(hidden))] as const),
  ["deny.unknown", UNKNOWN_TOOL] as const,
];
/** Bound hooks can only write fixed text, never the supplied name or arguments. */
export const CODEX_HOOK_FRAMES: Readonly<Record<string, string>> = Object.freeze({ ...HOOK_CONTROL_FRAMES, ...Object.fromEntries(CODEX_DENIALS.map(([code, reason]) =>
  [code, JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } })])) });
export const CODEX_PRE_TOOL_CODES: readonly string[] = Object.freeze([...PRE_TOOL_CODES, ...CODEX_DENIALS.map(([code]) => code)]);
export function codexHookCodeOf(event: string, answer: unknown): string {
  const code = hookCodeOf(event, answer);
  if (code !== "deny.policy") return code;
  const a = answer as { decision?: unknown; reason?: unknown };
  return a.decision === "deny" ? CODEX_DENIALS.find(([, reason]) => reason === a.reason)?.[0] ?? code : code;
}

/** Rule 74: the shell-form features pinned off, read from `codex features list` on 0.129.0, 0.149.0 and 0.163.0. A snapshot sources the
 *  owner's startup files into every shell, a zsh fork starts its own shell, and the login-shell package path adds login-shell paths:
 *  each would make the shell form differ from the pinned non-login form the F12 check compares against. `unified_exec` and
 *  `shell_tool` cannot be turned off by Murage ("User opt-outs are ignored"); Rule 68f settles what a session can do at the decision. */
export const CODEX_SHELL_FORM_FEATURES: readonly string[] = [
  "shell_snapshot", "shell_snapshot_v2", "shell_zsh_fork", "unified_exec_zsh_fork", "login_shell_package_path",
];

const BARE_TOML_KEY = /^[A-Za-z0-9_-]+$/;

/** Rule 74 for Codex, per turn: no login shell, the process environment handed whole (`inherit = "all"`), the hand's resolved
 *  pin map as `set` (the ssh transport pins included, HandedEnv.pins) and the absence pins as `exclude` (the map Murage hands
 *  already lacks them; this makes a shell Codex starts on its own agree), and the shell-form features off. Probed accepted on
 *  0.129.0, 0.149.0 and 0.163.0. */
export function codexShellFormArgs(pins: ReadonlyMap<string, string>): string[] {
  const set = [...pins].map(([name, value]) => `${BARE_TOML_KEY.test(name) ? name : JSON.stringify(name)}=${JSON.stringify(value)}`);
  return [
    "-c", "allow_login_shell=false",
    "-c", "shell_environment_policy.inherit=\"all\"",
    "-c", `shell_environment_policy.set={${set.join(",")}}`,
    "-c", `shell_environment_policy.exclude=${JSON.stringify([...ABSENT_PINS])}`,
    ...CODEX_SHELL_FORM_FEATURES.flatMap((name) => ["-c", `features.${name}=false`]),
  ];
}

export function versionAtLeast(version: string | undefined, min: readonly number[]): boolean {
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(version ?? "");
  if (!m) return false;
  const v = [Number(m[1]), Number(m[2]), Number(m[3])];
  return v[0]! !== min[0]! ? v[0]! > min[0]! : v[1]! !== min[1]! ? v[1]! > min[1]! : v[2]! >= min[2]!;
}

export interface CodexFloors { retired: readonly number[]; gate: readonly number[] }
export const CODEX_FLOORS: CodexFloors = { retired: CODEX_UNTRUSTED_RETIRED_MIN, gate: CODEX_GATE_MIN };
let activeFloors: CodexFloors = CODEX_FLOORS;
/** Tests only: a retirement version and a gate floor other than the probed ones (the real numbers leave no build between them). */
export function setCodexFloorsForTests(floors?: CodexFloors): void { activeFloors = floors ?? CODEX_FLOORS; }
export const currentCodexFloors = (): CodexFloors => activeFloors;

export type CodexGatePlan =
  /** The retired policy still exists on this build: the driver sends what it sent before the pin, and no hook is needed. */
  | { mode: "legacy" }
  /** `on-request` with the Rule 68 gate established and verified for the turn. */
  | { mode: "gated" }
  /** The gate cannot be established on this build: the turn is refused before `turn/start`. */
  | { mode: "refuse"; why: "update-codex" };

/** Item 1: the per-version policy. An unknown version is never legacy: the gate is attempted and its handshake decides. */
export function codexGatePlan(version: string | undefined, floors: CodexFloors = activeFloors): CodexGatePlan {
  const known = /(\d+)\.(\d+)\.(\d+)/.test(version ?? "");
  if (known && !versionAtLeast(version, floors.retired)) return { mode: "legacy" };
  if (known && !versionAtLeast(version, floors.gate)) return { mode: "refuse", why: "update-codex" };
  return { mode: "gated" };
}

// ---------------------------------------------------------------------------------------------------------------------
// Files written into the scoped CODEX_HOME

export const HOOKS_JSON_FILE = "hooks.json";
export const HOOK_SCRIPT_FILE = "murage-hook.mjs";
export const HOOK_ENV_FILE = "murage-hook.env";
/** 03-1: each gated app-server gets its own env file, `<scope>/hook-env/<murage pid>-<gate id>.env`, named in its environment. */
export const HOOK_ENV_DIR = "hook-env";
export const HOOK_ENV_VAR = "MURAGE_CODEX_HOOK_ENV";

/** CARDS-WAIT-CODEX-1013: every current Codex model runs its tools in code cells (`tool_mode: code_mode_only`), and a cell that yields
 *  hands the turn back to the model, which can end it while a card waits. The setting keeps `exec` in flight instead. Below this version
 *  the nested key stops Codex before it starts (0.147.0: "data did not match any variant of untagged enum FeatureToml"). */
export const CODEX_EXEC_YIELD_MIN = [0, 148, 0] as const;

/** The longest a hook waits for the owner's answer to its card (codex.ts, antigravity.ts). Cards wait for the owner on
 *  every engine (Sean 10-29), so this is only the hook's own ceiling, never a 15-minute deny: 20 days keeps the
 *  script's deadline (below) under Node's longest timer (2^31-1 ms, about 24.8 days). Codex applies no ceiling of its
 *  own to a PreToolUse hook's timeout (codex-rs hooks/src/engine/discovery.rs clamps only SessionEnd and Interrupt),
 *  and agy blocks a tool whose hook fails, so a host that ends the hook sooner still fails closed. */
export const HOOK_ASK_BOUND_MS = 20 * 24 * 60 * 60_000;
/** `timeout` of both handlers: the ask bound plus 30 s, in seconds (Rule 68a). */
export const HOOK_TIMEOUT_SEC = Math.ceil(HOOK_ASK_BOUND_MS / 1000) + 30;
/** The script's own deadline: shorter than the handler timeout, so Codex never times the hook out while the script is alive. */
export const HOOK_SCRIPT_DEADLINE_MS = HOOK_ASK_BOUND_MS + 10_000;


/** Rule 68d. Whole body in one `try`; the only outcomes are an allow (a clean exit, silent) or a deny (printed, with its reason, and a
 *  clean exit: Codex 0.163.0 reads the printed decision only on exit 0, hooks/src/events/pre_tool_use.rs:213-244, and a Windows shell
 *  turns exit 2 into 1; only a deny that cannot be written at all, stdout gone, exits 2). A SessionStart that cannot post exits 2 with the reason on stderr (no proof: the turn is refused). The socket path and
 *  the per-process token are read from the env file beside this script (never argv, never hooks.json). The script runs with whatever
 *  environment Codex gives a hook, so it touches nothing but its own folder and the socket. */
// H1a-EXEMPT (LASTRESORT §§2,7): bound hooks write only fixed control frames.
// The later fd-1 write may allow one checked call or resume once at Stop; the
// ledger refusal handler still stops the lease and fences every later reply.
export const CODEX_HOOK_SCRIPT = `// Murage pre-execution hook. Generated; do not edit.
import { constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync, writeSync } from "node:fs";
import net from "node:net";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";

const DEADLINE_MS = ${HOOK_SCRIPT_DEADLINE_MS};
let hookEvent;
let bound = true;
const FRAMES = Object.freeze(${JSON.stringify(CODEX_HOOK_FRAMES)});
const PRE_CODES = new Set(${JSON.stringify(CODEX_PRE_TOOL_CODES)});
const STOP_CODES = new Set(["stop.end", "stop.block.card"]);
const SESSION_CODES = new Set(["session.ok"]);
const fixed = (code) => {
  const bytes = Buffer.from(FRAMES[code], "utf8");
  try { for (let at = 0; at < bytes.length;) { const n = writeSync(1, bytes, at, bytes.length - at); if (n === 0) hardBlock(); at += n; } }
  catch { hardBlock(); }
  process.exit(0);
};
// The only exit 2: a SessionStart that cannot post (no proof), or a deny that could not be written at all (stdout gone).
const hardBlock = () => process.exit(2);
// Every printed decision is one synchronous write of the whole line, so nothing is left in a stream buffer at process.exit.
${CONTROL_WRITE_SOURCE}
const print = (value) => {
  const bytes = Buffer.from(JSON.stringify(value), "utf8");
  try { for (let at = 0; at < bytes.length;) { const n = writeSync(1, bytes, at, bytes.length - at); if (n === 0) return false; at += n; } return true; } catch { return false; }
};
const block = (why) => {
  if (bound) {
    try { writeSync(2, "Murage blocked this call\\n"); } catch {}
    if (hookEvent === "Stop" || hookEvent === "SubagentStop") fixed("stop.end");
    if (hookEvent === "SessionStart") hardBlock();
    fixed("deny.unchecked");
  }
  const reason = "Murage blocked this call: " + String(why).slice(0, 300);
  try { writeSync(2, reason + "\\n"); } catch {}
  // A Stop fails open: the turn ends as it would without this hook, and it never answers a tool call.
  if (hookEvent === "Stop" || hookEvent === "SubagentStop") process.exit(0);
  if (hookEvent === "SessionStart") hardBlock();
  // Any other call: the documented deny on stdout with a clean exit, which Codex blocks on whatever the shell does to an exit code
  // (Windows: Codex's PowerShell -Command wrapper turns exit 2 into 1, a non-blocking failure). Written synchronously.
  // A deny that could not be written (stdout gone) exits 2: Codex is not reading then, and on POSIX exit 2 is still a block.
  if (!print({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } })) hardBlock();
  process.exit(0);
};
try {
  const timer = setTimeout(() => block("the check took too long"), DEADLINE_MS);
  const chunks = [];
  if (Object.prototype.hasOwnProperty.call(globalThis, "MURAGE_HOOK_STDIN")) {
    if (!Buffer.isBuffer(globalThis.MURAGE_HOOK_STDIN)) block("invalid input cache");
    chunks.push(globalThis.MURAGE_HOOK_STDIN);
  } else {
    for await (const chunk of process.stdin) chunks.push(chunk);
  }
  const input = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  hookEvent = input && input.hook_event_name;
  const here = dirname(globalThis.MURAGE_HOOK_FILE ?? fileURLToPath(import.meta.url));
  // The env file of the app-server that runs this hook, named in that process's environment (one file per process, never shared).
  const named = process.env.${HOOK_ENV_VAR};
  // The env file itself is resolved to its real, final path (a link that lands outside never matches), and that file must sit in this
  // scope's own hook-env/ folder, also by its real path, compared exactly. On Windows the same folder can be named by an 8.3 short
  // name (RUNNER~1), a junction or another letter case; the native real path is the name the file system holds, so the process's
  // own file matches, while a case-sensitive sibling (HOOK-ENV) or a link out of the folder does not.
  const real = (path) => { try { return realpathSync.native(path); } catch { return null; } };
  const ownDir = real(join(here, ${JSON.stringify(HOOK_ENV_DIR)}));
  if (!named || !named.endsWith(".env")) block("no socket");
  // The file is opened once (a link as its last name is refused where the OS allows it) and read only through that handle; the
  // handle must be the very file checked by its real path (same device and file id, on Windows the volume and file index), so a
  // swap before the check no longer matches and a swap after it is never read.
  let fd = -1;
  try { fd = openSync(resolve(named), constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0)); }
  catch (error) { block(error?.code === "ENOENT" ? "no socket (ENOENT)" : "no socket"); }
  const envFile = real(resolve(named));
  let sameFile = false;
  try {
    const checked = lstatSync(envFile, { bigint: true }), opened = fstatSync(fd, { bigint: true });
    sameFile = opened.isFile() && checked.isFile() && checked.dev === opened.dev && checked.ino === opened.ino;
  } catch {}
  if (!ownDir || !envFile || dirname(envFile) !== ownDir || !sameFile) block("no socket");
  const env = {};
  const envBytes = readFileSync(fd);
  if (createHash("sha256").update(envBytes).digest("hex") !== process.env.MURAGE_CODEX_HOOK_ENV_SHA256) block("changed socket file");
  for (const line of envBytes.toString("utf8").split("\\n")) {
    const at = line.indexOf("=");
    if (at > 0) env[line.slice(0, at)] = line.slice(at + 1);
  }
  bound = env.MODE !== "open";
  if (!env.SOCKET || !env.TOKEN) block("no socket");
  const event = input.hook_event_name;
  const message = event === "SessionStart"
    ? { kind: "session", token: env.TOKEN, session_id: input.session_id }
    : event === "PreToolUse"
      ? { kind: "pretool", token: env.TOKEN, tool_name: input.tool_name, tool_input: input.tool_input, tool_use_id: input.tool_use_id, turn_id: input.turn_id, cwd: input.cwd }
      : event === "Stop" || event === "SubagentStop"
        ? { kind: "stop", token: env.TOKEN }
        : null;
  if (!message) block("unknown event");
  let sent = false;
  const post = () => new Promise((resolve, reject) => {
    const socket = net.connect(env.SOCKET);
    let data = "";
    socket.setEncoding("utf8");
    socket.on("connect", () => { sent = true; socket.write(JSON.stringify(message) + "\\n"); });
    socket.on("data", (d) => { data += d; const at = data.indexOf("\\n"); if (at >= 0) { socket.destroy(); try { resolve(JSON.parse(data.slice(0, at))); } catch (e) { reject(e); } } });
    socket.on("error", reject);
    socket.on("close", () => reject(new Error("the socket closed")));
  });
  const answer = await post().catch(error => {
    if (event !== "SessionStart" || sent) throw error;
    return post();
  });
  clearTimeout(timer);
  if (bound) {
    const code = answer && typeof answer === "object" && !Array.isArray(answer)
      && Object.keys(answer).length === 1 && typeof answer.code === "string" ? answer.code : null;
    if (event === "SessionStart") {
      if (!SESSION_CODES.has(code)) hardBlock();
      fixed("session.ok");
    }
    if (event === "Stop" || event === "SubagentStop") fixed(STOP_CODES.has(code) ? code : "stop.end");
    fixed(PRE_CODES.has(code) ? code : "deny.unchecked");
  }
  if (event === "SessionStart") { if (!answer || answer.ok !== true) block("Murage could not confirm its tool check"); process.exit(0); }
  if (event === "Stop" || event === "SubagentStop") {
    // A printed block keeps the turn going with the reason as the model's next input; silence ends it.
    if (answer && answer.decision === "block" && typeof answer.reason === "string") print({ decision: "block", reason: answer.reason.slice(0, 2000) });
    process.exit(0);
  }
  if (answer && answer.decision === "allow") {
    // A plain allow prints nothing and exits 0: rig, Codex 0.163.0 lists a printed permissionDecision allow as "unsupported" and marks
    // the run failed, while a silent clean exit is a completed run and the call proceeds. Only a rewrite (Rule 73) prints.
    const out = { hookEventName: "PreToolUse", permissionDecision: "allow" };
    if (answer.updatedInput && typeof answer.updatedInput === "object") out.updatedInput = answer.updatedInput;
    if (typeof answer.additionalContext === "string") out.additionalContext = answer.additionalContext;
    if ((out.updatedInput || out.additionalContext) && !print({ hookSpecificOutput: out })) block("the answer could not be written");
    process.exit(0);
  }
  if (answer && answer.decision === "deny") {
    if (!print({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: String(answer.reason ?? "Murage did not allow this call").slice(0, 2000) } })) hardBlock();
    process.exit(0);
  }
  block("no usable answer");
} catch (error) {
  block(error && error.message ? error.message : "failed");
}
`;

/** 1.0.3 packaged gate: Murage's "node" is process.execPath, which in the packaged app is the Murage binary itself (Electron). It runs
 *  a script only with ELECTRON_RUN_AS_NODE=1; without it the binary starts as a second app instance, the script never runs, no
 *  SessionStart proof arrives and every gated Codex turn is refused. The app's server (an Electron utilityProcess) does not carry the
 *  variable, and Codex hands a hook the environment Murage gave Codex, so the launch line sets it itself: it never depends on the
 *  environment surviving Codex, and Codex's own commands never inherit it (an Electron app the owner runs from a turn stays an app).
 *  Under plain node the variable is ignored. */
export const HOOK_RUN_AS_NODE = "ELECTRON_RUN_AS_NODE";
/** The POSIX shell command: env enables the runtime's node mode; single-quoted
 * paths are encoded independently of the shell-safe loader and literal hash.
 * Direct executable/argv invocations must pass raw paths instead. */
export const hookLaunchLine = (execPath: string, scriptPath: string): string => `/usr/bin/env ${HOOK_RUN_AS_NODE}=1 ${shellArg(execPath, "posix", "Codex")} -e "${HOOK_LOADER.codex}" ${shellArg(scriptPath, "posix", "Codex")} ${createHash("sha256").update(CODEX_HOOK_SCRIPT).digest("hex")}`;

/** The runtime every hook runs on: Murage's own program (process.execPath). Tests point it at a stand-in to model a slow first exec. */
let hookRuntimeForTests: string | undefined;
export const hookRuntime = (): string => hookRuntimeForTests ?? process.execPath;
export function setHookRuntimeForTests(path?: string): void { hookRuntimeForTests = path; hookRunnerWarm.clear(); }

/** HOOK-LIVENESS-COLD-START (1.0.15 r6 gate): on a freshly unpacked Mac app the FIRST exec of Murage Helper as node (the hook's
 *  runtime) took longer than the 10 s SessionStart bound, so the first Codex turn was refused; Linux came within 0.6 s of it. The
 *  cost is the operating system's one-time work on a program it has not run yet (the first-launch check of a new bundle, reading
 *  the runtime off disk into the page cache), not the hook. So the driver runs the hook's runtime once, as the hook will
 *  (ELECTRON_RUN_AS_NODE=1, an empty script), when a gated process starts, and waits for it before turn/start, where the bound starts.
 *  The bound itself is unchanged: it still measures a warm hook, and a hook that does not start is refused as before. The warm-up
 *  never proves anything (only the SessionStart post does); it runs once per runtime per Murage process, and a warm-up that fails,
 *  or runs past HOOK_WARM_CAP_MS, only lets the turn go on to the bound. */
export const HOOK_WARM_CAP_MS = 45_000;
const hookRunnerWarm = new Map<string, Promise<void>>();
export function warmHookRunner(runtime: string = hookRuntime(), capMs: number = HOOK_WARM_CAP_MS): Promise<void> {
  let warm = hookRunnerWarm.get(runtime);
  if (!warm) {
    warm = new Promise<void>((resolveWarm) => {
      const startedAt = Date.now();
      let finished = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (how: string) => {
        if (finished) return;
        finished = true;
        if (timer) clearTimeout(timer);
        // one line per runtime: how long its first start took, and how it ended
        console.info(`codex hook-runner warm ms=${Date.now() - startedAt} end=${how}`);
        resolveWarm();
      };
      let child: ChildProcess;
      // only what a program needs to start: none of the server's credentials or routing values reach it (GrokBuild r1)
      const env: NodeJS.ProcessEnv = { [HOOK_RUN_AS_NODE]: "1" };
      for (const name of ["PATH", "HOME", "TMPDIR", "SystemRoot", "SYSTEMROOT", "TEMP", "TMP"]) if (process.env[name]) env[name] = process.env[name];
      try {
        child = spawn(runtime, ["-e", ""], withHideInherit({ env, stdio: "ignore", windowsHide: true }));
      } catch { finish("error"); return; }
      // past the cap the turn goes on; the child is stopped for good and never holds the server open (Astra r1 #2)
      timer = setTimeout(() => { child.kill("SIGKILL"); child.unref(); finish("cap"); }, capMs);
      timer.unref?.();
      child.once("error", () => finish("error"));
      child.once("exit", () => finish("exit"));
    });
    hookRunnerWarm.set(runtime, warm);
  }
  return warm;
}

/** The Windows launcher written beside the script: a batch file the inner cmd runs, which sets the variable and runs Murage's runtime
 *  on the script. A batch file, not `set X=1&& ...` in the variable: when the OUTER shell is cmd (`%COMSPEC% /C`, Codex's fallback
 *  with no PowerShell) it expands the variable before it parses operators, so an `&&` in the value would split the line in the outer
 *  shell and the variable would be set in the wrong process. The file is pure ASCII and names no path: cmd reads a batch file in the
 *  OEM code page, so a non-ASCII user or folder name written into it would break (Fable, 1.0.3). The runtime comes from
 *  MURAGE_CODEX_EXE (set beside MURAGE_CODEX_HOOK; an expanded variable keeps its Unicode) and the script from the launcher's own
 *  folder (`%~dp0`). With no MURAGE_CODEX_EXE nothing runs: no SessionStart proof, the turn is refused. */
export const HOOK_LAUNCHER_FILE = "murage-hook.cmd";
export const CODEX_HOOK_EXE_ENV = "MURAGE_CODEX_EXE";
export function hookWindowsLauncher(): string {
  return [
    "@echo off",
    `if not defined ${CODEX_HOOK_EXE_ENV} exit /b 2`,
    `set "${HOOK_RUN_AS_NODE}=1"`,
    `"%${CODEX_HOOK_EXE_ENV}%" -e "${HOOK_LOADER.codex}" "%~dp0${HOOK_SCRIPT_FILE}" ${createHash("sha256").update(CODEX_HOOK_SCRIPT).digest("hex")}`,
    "exit /b %ERRORLEVEL%",
    "",
  ].join("\r\n");
}

/** Windows (F3, 1.0.3 gate): Codex picks the shell a hook runs in, and Murage cannot. Every gated build (0.149.0 .. 0.163.0, source
 *  hooks/src/engine/command_runner.rs `build_command`, core/src/session/mod.rs `build_hooks_config`) runs the handler string under the
 *  turn's user shell, which on Windows is PowerShell (`pwsh`, else `powershell`) as `-NoProfile -Command <command>`, with cmd.exe
 *  `/c` when no PowerShell is found, and `%COMSPEC% /C "<command>"` when the turn has no environment. There is no argv form: the
 *  handler is a string. So the string must mean the same thing in cmd and in PowerShell:
 *  - its program is cmd.exe by a bare absolute path with no space, no quote and no variable (both shells run a bare path the same way;
 *    an absolute path keeps cmd's current-folder lookup out of it, so a project cannot plant a `cmd.exe` of its own);
 *  - its arguments hold no character either shell treats specially, except the one `%MURAGE_CODEX_HOOK%`, which PowerShell hands to
 *    cmd unread and cmd expands (the old bare `%MURAGE_CODEX_HOOK%` was a cmd-only string: PowerShell never expanded it, so the hook
 *    never started and every Codex turn was refused);
 *  - `/d` skips the AutoRun commands of the registry, `/v:off` keeps a `!` in a path literal.
 *  The variable holds the launch line behind an `@` (hookWindowsLaunchValue): when the OUTER shell is cmd it expands the variable
 *  first, and a line that started with a quote would lose its first and last quote to the inner cmd's `/c` rule. */
export const CODEX_HOOK_LAUNCH_ENV = "MURAGE_CODEX_HOOK";
const PLAIN_SYSTEM_ROOT = /^[A-Za-z]:\\[A-Za-z0-9_.-]+(?:\\[A-Za-z0-9_.-]+)*$/;
/** The system cmd.exe by absolute path. A system folder that is not a plain path falls back to the default one, which then fails
 *  closed (no hook starts, no SessionStart proof, the turn is refused) rather than putting a space or a quote in the command. */
export function windowsCmdPath(systemRoot: string | undefined = process.env.SystemRoot ?? process.env.SYSTEMROOT): string {
  return `${systemRoot && PLAIN_SYSTEM_ROOT.test(systemRoot) ? systemRoot : "C:\\Windows"}\\System32\\cmd.exe`;
}
export function codexHookWindowsCommand(systemRoot?: string): string {
  return `${windowsCmdPath(systemRoot)} /d /v:off /c %${CODEX_HOOK_LAUNCH_ENV}%`;
}
/** The value of MURAGE_CODEX_HOOK: the quoted launcher path, led by `@` so it never starts with a quote. */
export const hookWindowsLaunchValue = (launcherPath: string): string => `@${shellArg(launcherPath, "codex-scope", "Codex")}`;

/** Rule 68a: the hooks.json of the scope. One matcher-free PreToolUse handler and one SessionStart handler, each a `command`
 *  handler running the script with Murage's own node. The content never changes between turns (the hash stays stable), so trust
 *  survives; the socket path and the token live in the env file. */
export function codexHooksJson(execPath: string, scriptPath: string): string {
  const command = hookLaunchLine(execPath, scriptPath);
  const handler = { type: "command", command, command_windows: codexHookWindowsCommand(), timeout: HOOK_TIMEOUT_SEC };
  return JSON.stringify({ hooks: { PreToolUse: [{ hooks: [handler] }], SessionStart: [{ hooks: [handler] }], Stop: [{ hooks: [handler] }], SubagentStop: [{ hooks: [handler] }] } }, null, 2) + "\n";
}

export interface HookFiles { hooksJson: string; script: string; envFile: string; launcher: string; canon: CanonSet; envHash: string }

/** Rule 68c: what a SessionStart proof was given under. A kept process's proof carries to the next turn only while this is unchanged. */
export function hookConfigOf(scopedHome: string, execPath = hookRuntime()): string {
  const script = join(scopedHome, HOOK_SCRIPT_FILE);
  return createHash("sha256").update(codexHooksJson(execPath, script)).update("\0").update(hookWindowsLauncher()).update("\0").update(CODEX_HOOK_SCRIPT).digest("hex");
}

/** The env file of one gated app-server process (03-1): `<scope>/hook-env/<murage pid>-<gate id>.env`. */
export const hookEnvPathOf = (scopedHome: string, gateId: string, pid = process.pid): string => join(scopedHome, HOOK_ENV_DIR, `${pid}-${gateId}.env`);

/** Writes hooks.json and the script (unchanged content is not rewritten) and this process's env file (0600) at `envFile`, which only
 *  this process's hooks read (its environment names it). */
export function writeHookFiles(scopedHome: string, socketPath: string, token: string, envFile: string, execPath = hookRuntime(), current?: CanonSet, binding?: import("../consuming-turn-response.ts").ConsumingTurnBinding | null): HookFiles {
  const script = join(scopedHome, HOOK_SCRIPT_FILE);
  const hooksJson = join(scopedHome, HOOKS_JSON_FILE);
  const launcher = join(scopedHome, HOOK_LAUNCHER_FILE);
  if (process.platform === "win32") {
    shellArg(execPath, "codex-runtime", "Codex");
    shellArg(scopedHome, "codex-scope", "Codex");
  }
  // Canonical bytes and the admitted root are server-owned, never read from disk.
  const root = join(DATA_DIR, "native");
  const envBytes = `SOCKET=${socketPath}\nTOKEN=${token}\nMODE=${binding === null ? "open" : "bound"}\n`;
  const canon = prepareHookCanon([
    canonFile(script, CODEX_HOOK_SCRIPT, "script", "codex", root),
    canonFile(launcher, hookWindowsLauncher(), "launcher", "codex", root),
    canonFile(hooksJson, codexHooksJson(execPath, script), "config", "codex", root),
    canonFile(envFile, envBytes, "env", "codex", root),
  ], "V-C1", "Codex", current);
  return { hooksJson, script, envFile, launcher, canon, envHash: createHash("sha256").update(envBytes).digest("hex") };
}

/** Rule 68a: the config.toml copy without the owner's `hooks` table (the `[hooks]` definitions, `[hooks.state]`, the owner's trust
 *  records, and any top-level `hooks.*` key or inline `hooks = {...}`), so no owner hook is defined, trusted or runnable in a bot's
 *  scope. Murage's own trust write lands in the copy afterwards. The owner's top-level `notify` program goes too (1.0.22 q1022-winterry):
 *  Codex runs it after every turn, and a Windows Codex app that set it to itself brought its own window up over Murage on a bot's turn.
 *  Everything else is kept byte for byte. */
export function stripOwnerHooks(toml: string): string {
  const lines = toml.split("\n");
  const out: string[] = [];
  let dropping = false;
  let inTable = false;
  let depth = 0; // open brackets of a multi-line value being dropped
  const isHooksHeader = (header: string) => /^(hooks)(\s*\.|\s*$)/.test(header.trim().replace(/^\[+|\]+$/g, "").trim());
  for (const raw of lines) {
    const line = raw.trim();
    if (depth > 0) {
      depth += bracketBalance(line);
      continue;
    }
    const header = /^\[\[?\s*([^\]]+?)\s*\]\]?\s*(#.*)?$/.exec(line);
    if (header) {
      inTable = true;
      dropping = isHooksHeader(header[1]!);
      if (dropping) continue;
      out.push(raw);
      continue;
    }
    if (dropping) continue;
    if (!inTable && /^(hooks(\s*\.|\s*=)|(notify|"notify"|'notify')\s*=)/.test(line)) {
      depth = Math.max(0, bracketBalance(line.slice(line.indexOf("=") + 1)));
      continue;
    }
    out.push(raw);
  }
  return out.join("\n");
}

function bracketBalance(text: string): number {
  let depth = 0, quote = "";
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (quote) { if (c === "\\" && quote === "\"") i++; else if (c === quote) quote = ""; continue; }
    if (c === "\"" || c === "'") quote = c;
    else if (c === "#") break;
    else if (c === "[" || c === "{") depth++;
    else if (c === "]" || c === "}") depth--;
  }
  return depth;
}

// ---------------------------------------------------------------------------------------------------------------------
// Rule 68b: trust through hooks/list and config/batchWrite

export interface ListedHook {
  key: string; eventName: string; trustStatus: string; enabled: boolean; isManaged: boolean; sourcePath: string; currentHash: string;
  /** Rules 2, 68b: `enabled` is only an explicit true; anything but an explicit false may still run, so another handler is judged on this */
  mayRun: boolean;
}

/** Why a handshake did not take:
 *  - `absent`: Codex answered that hooks/list is not one of its methods (an old build). Only this one is a version fact.
 *  - `slow`: Codex gave no answer inside the attempt's handshake deadline (a busy or slow-starting machine). Says nothing about the
 *    version: `cause` is the RPC's own no-answer error, which the driver hands to its transient retry (one relaunch).
 *  - `refused`: Codex answered, and what it answered does not establish the gate. */
export type HandshakeFailureKind = "absent" | "slow" | "refused";
export type HandshakeResult =
  | { ok: true; managed: number }
  | { ok: false; why: string; kind: HandshakeFailureKind; cause?: unknown };

type Rpc = (method: string, params: unknown, timeoutMs?: number) => Promise<any>;

/** The first hooks/list bound, and the one wider retry a no-answer gets (B13: Codex 0.164.0 on a loaded Windows box answered past
 *  15 s). MURAGE_CODEX_HOOKS_LIST_MS (a positive number) sets the first bound; the retry is three times it. */
export const HOOKS_LIST_MS = 15_000;
export const HOOKS_LIST_RETRY_MS = 45_000;
export function hooksListBounds(env: NodeJS.ProcessEnv = process.env): { first: number; retry: number } {
  const override = Number(env.MURAGE_CODEX_HOOKS_LIST_MS);
  return override > 0 ? { first: override, retry: override * 3 } : { first: HOOKS_LIST_MS, retry: HOOKS_LIST_RETRY_MS };
}
/** An RPC failure as the driver raises it: `noAnswer` on its timeout, `rpcCode` on an error answer. */
const noAnswer = (error: unknown): boolean => (error as { noAnswer?: unknown } | null)?.noAnswer === true;
/** JSON-RPC "method not found", or the app-server's own wording for a method its build does not have. Only the method itself
 *  counts: a -32602 params error ("unknown variant" for a renamed param on a current build) is an answer, never "no hook list". */
const methodAbsent = (error: unknown): boolean => {
  const e = error as { rpcCode?: unknown; message?: unknown } | null;
  const msg = String(e?.message ?? "");
  return e?.rpcCode === -32601 || (e?.rpcCode === undefined && /method not found/i.test(msg)) || /unknown variant `?hooks\/list/i.test(msg);
};

const listedHooks = (result: any, cwd: string): ListedHook[] | null => {
  const entries = Array.isArray(result?.data) ? result.data : null;
  if (!entries) return null;
  const entry = entries.find((e: any) => e?.cwd === cwd) ?? entries[0];
  if (!entry || !Array.isArray(entry.hooks)) return null;
  const hooks: ListedHook[] = [];
  for (const h of entry.hooks) {
    if (!h || typeof h.key !== "string" || typeof h.eventName !== "string" || typeof h.trustStatus !== "string") return null;
    hooks.push({ key: h.key, eventName: h.eventName, trustStatus: h.trustStatus, enabled: h.enabled === true, mayRun: h.enabled !== false, isManaged: h.isManaged === true,
      sourcePath: String(h.sourcePath ?? ""), currentHash: String(h.currentHash ?? "") });
  }
  return hooks;
};

const samePath = (a: string, b: string) => (process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b);
/** Rule 67: the destinations a hook allowed against the paths a started file change names, as one set each, every relative path placed
 *  from the delivery's folder. Both sides are resolved in order (shared/in-project.ts), so `link/../x` is where the link leads, never a
 *  lexical `x`; a path that cannot be placed on either side matches nothing. */
const sameDestinations = (allowed: readonly string[], changed: readonly string[], cwd: string): boolean => {
  const real = (path: string) => {
    const placed = realPathInOrder(path, cwd, { home: homedir() });
    if ("cannot" in placed) return undefined;
    return process.platform === "win32" ? placed.real.toLowerCase() : placed.real;
  };
  const a = allowed.map(real);
  const b = changed.map(real);
  if (a.some((x) => x === undefined) || b.some((x) => x === undefined)) return false;
  const sa = new Set(a);
  const sb = new Set(b);
  return sa.size === sb.size && [...sa].every((x) => sb.has(x));
};

export interface TrustHooksOptions {
  /** Called when a listing's first bound runs out with no answer, before the wider wait: `waitedMs` so far, `nextMs` the wait to come
   *  (B13: a slow step explains itself to the owner). */
  onWait?: (waitedMs: number, nextMs: number) => void;
  /** An outer cap (epoch ms) on the whole startup of the turn: the handshake deadline never runs past it. */
  notAfter?: number;
}

/** After `initialize` and before the first `thread/start`: list the hooks for the turn's cwd, find the two handlers by their source
 *  path and event, trust them (`hooks.state` through `config/batchWrite` with `reloadUserConfig`) when untrusted or modified, list
 *  again. The turn proceeds only when BOTH are trusted and enabled and no other non-managed handler is runnable. */
export async function trustHooks(rpc: Rpc, hooksJsonPath: string, cwd: string, options: TrustHooksOptions = {}): Promise<HandshakeResult> {
  const bounds = hooksListBounds();
  // B13: one deadline for the whole handshake of this attempt (both listings and the trust write share it), so one attempt waits at
  // most first + retry (60 s), never 60 s per listing. Every call keeps at least 1 ms, so running out reads as Codex's own no-answer.
  const deadline = Math.min(Date.now() + bounds.first + bounds.retry, options.notAfter ?? Infinity);
  const within = (ms: number) => Math.max(1, Math.min(ms, deadline - Date.now()));
  type Read = { hooks: ListedHook[] } | { failed: Extract<HandshakeResult, { ok: false }> };
  const read = async (label: string): Promise<Read> => {
    let result: any;
    let lastNoAnswer: unknown;
    for (const [i, bound] of [bounds.first, bounds.retry].entries()) {
      if (i > 0 && deadline - Date.now() <= 0) break;
      const startedAt = Date.now();
      try { result = await rpc("hooks/list", { cwds: [cwd] }, within(bound)); lastNoAnswer = undefined; break; } catch (error) {
        if (methodAbsent(error)) return { failed: { ok: false, kind: "absent", why: `hooks/list is not a method of this Codex (${label})` } };
        // only a no-answer is waited for again, once and longer; any other failure is final
        if (!noAnswer(error)) return { failed: { ok: false, kind: "refused", why: `hooks/list failed (${label})` } };
        lastNoAnswer = error;
        if (i === 0 && deadline - Date.now() > 0) options.onWait?.(Date.now() - startedAt, within(bounds.retry));
      }
    }
    if (lastNoAnswer !== undefined) return { failed: { ok: false, kind: "slow", why: `hooks/list gave no answer in time (${label})`, cause: lastNoAnswer } };
    const hooks = listedHooks(result, cwd);
    return hooks ? { hooks } : { failed: { ok: false, kind: "refused", why: `hooks/list answered in a shape Murage cannot read (${label})` } };
  };
  const first = await read("first listing");
  if ("failed" in first) return first.failed;
  let hooks = first.hooks;
  const ours = (list: ListedHook[], event: string) => list.filter((h) => samePath(h.sourcePath, hooksJsonPath) && h.eventName === event);
  // CARDS-WAIT-CODEX-1013: the Stop handlers are the card barrier, not the gate: trusted when a Codex lists them, never required.
  const needed = (list: ListedHook[]) => [...ours(list, "preToolUse"), ...ours(list, "sessionStart"), ...ours(list, "stop"), ...ours(list, "subagentStop")];
  // Exactly the handlers Murage wrote: one of each gate event, at most one of each barrier event, on the listing that decides.
  const asWritten = (list: ListedHook[]) => ours(list, "preToolUse").length === 1 && ours(list, "sessionStart").length === 1 && ours(list, "stop").length <= 1 && ours(list, "subagentStop").length <= 1;
  if (!asWritten(hooks)) return { ok: false, kind: "refused", why: "Murage's two handlers are not listed" };
  const stale = needed(hooks).filter((h) => h.trustStatus === "untrusted" || h.trustStatus === "modified");
  if (stale.length) {
    const state: Record<string, { trusted_hash: string }> = {};
    for (const h of stale) state[h.key] = { trusted_hash: h.currentHash };
    try {
      await rpc("config/batchWrite", { edits: [{ keyPath: "hooks.state", value: state, mergeStrategy: "upsert" }], reloadUserConfig: true }, within(15_000));
    } catch (error) {
      // the write is an upsert of the hash Codex listed: no answer in time is a slow start like a slow listing, an answer is final
      if (noAnswer(error)) return { ok: false, kind: "slow", why: "the trust write gave no answer in time", cause: error };
      return { ok: false, kind: "refused", why: "the trust write was refused" };
    }
    const again = await read("after the trust write");
    if ("failed" in again) return again.failed;
    hooks = again.hooks;
  }
  const mine = needed(hooks);
  if (!asWritten(hooks) || mine.some((h) => h.trustStatus !== "trusted" || !h.enabled)) return { ok: false, kind: "refused", why: "Murage's handlers are not trusted and enabled" };
  const other = hooks.filter((h) => !mine.includes(h) && !h.isManaged && h.mayRun && h.trustStatus === "trusted");
  if (other.length) return { ok: false, kind: "refused", why: "another hook would run in this scope" };
  return { ok: true, managed: hooks.filter((h) => h.isManaged && h.enabled).length };
}

// ---------------------------------------------------------------------------------------------------------------------
// The socket

export interface HookDelivery {
  tool_name: unknown;
  tool_input: unknown;
  tool_use_id: unknown;
  turn_id?: unknown;
  cwd?: unknown;
}

export type HookAnswer = (
  | { decision: "allow"; updatedInput?: Record<string, unknown>; additionalContext?: string }
  | { decision: "deny"; reason: string; source?: "owner" | "nohook" }) & { onTransport?: (accepted: boolean, error?: unknown) => void };

export type HookStopAnswer = { decision: "end" } | { decision: "block"; reason: string };


export interface HookTurn {
  releaseBinding?: import("../consuming-turn-response.ts").ConsumingTurnBinding | null;
  token: string;
  onSession(sessionId: string): void | boolean;
  /** G0-HK: a fenced refusal thrown by the release at serve() :782. Runs BEFORE the transport receipt so the consumer claims (refusalFor) first. */
  onFencedRefusal?(error: unknown, socket: net.Socket): void;
  onPreTool(delivery: HookDelivery): Promise<HookAnswer>;
  /** A call this turn answered "no" to, by its id: it did not run. */
  onRefused?(toolUseId: string): void;
  /** Transport loss denies this delivery only, while its turn is still current. */
  onDeliveryLost?(delivery: HookDelivery): void;
  /** CARDS-WAIT-CODEX-1013: the model wants to end the turn. Resolves when it may: `end`, or `block` to keep the turn going. */
  onStop?(): Promise<HookStopAnswer>;
}

export const hookSocketPath = (id = randomBytes(6).toString("hex")): string =>
  process.platform === "win32" ? `\\\\.\\pipe\\murage-hook-${id}` : join(tmpdir(), `murage-hk-${id}.sock`);

/** 03-1: the gates whose app-server may still be alive, shared by every Codex driver instance in this Murage process. A sweep keeps
 *  their env files and removes only the files no live owner holds. */
const liveHookGates = new Set<string>();
export const hookGateIsLive = (id: string): boolean => liveHookGates.has(id);

/** Removes the env files no live owner holds: another Murage process's that is no longer alive, or this process's whose gate is gone.
 *  A pid alone is not ownership (a pid is reused by unrelated processes), so a file of another LIVE pid is also checked by its gate: it
 *  stays only while the socket it names exists. A file of a live gate of this process is kept. Best effort: a file that cannot be read
 *  or removed stays. */
export function sweepHookEnv(scopedHome: string, pidAlive: (pid: number) => boolean = processAlive, socketLive: (path: string) => boolean = existsSync): void {
  const dir = join(scopedHome, HOOK_ENV_DIR);
  let names: string[];
  try { names = readdirSync(dir); } catch { return; }
  for (const name of names) {
    const m = /^(\d+)-([0-9a-f]+)\.env$/.exec(name);
    if (!m) continue;
    const pid = Number(m[1]);
    let stale: boolean;
    if (pid === process.pid) stale = !liveHookGates.has(m[2]!);
    else if (!pidAlive(pid)) stale = true;
    else {
      // the pid lives, but does its gate? The file names the gate's socket; a live gate has it (an unreadable file stays)
      let socket: string | null = null;
      try { socket = /^SOCKET=(.*)$/m.exec(readFileSync(join(dir, name), "utf8"))?.[1] ?? null; } catch { socket = null; }
      stale = socket !== null && !socketLive(socket);
    }
    if (stale) { try { unlinkSync(join(dir, name)); } catch { /* left for the next sweep */ } }
  }
}

/** App start: sweeps every scope under `root` (DATA_DIR/native/codex-scope), the scope folder and its `login-g<N>` generations, so a
 *  bot that is never launched again does not keep dead files. Bounded to `maxScopes` scope folders; only `<pid>-<gate>.env` files in
 *  a `hook-env` folder are ever touched. Never throws. */
export function sweepAllHookEnv(root: string, pidAlive: (pid: number) => boolean = processAlive, socketLive: (path: string) => boolean = existsSync, maxScopes = 512): number {
  let scopes: string[];
  try { scopes = readdirSync(root).filter((n) => !n.startsWith(".")).slice(0, maxScopes); } catch { return 0; }
  let swept = 0;
  for (const scope of scopes) {
    const base = join(root, scope);
    let homes = [base];
    try { homes = homes.concat(readdirSync(base).filter((n) => /^login-g\d+$/.test(n)).slice(0, 64).map((n) => join(base, n))); } catch { continue; }
    for (const home of homes) { sweepHookEnv(home, pidAlive, socketLive); swept += 1; }
  }
  return swept;
}
const processAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException)?.code === "EPERM"; }
};

/** One socket and token per app-server process, armed with one turn's handlers at a time. A message with another token is refused,
 *  and a decision reaches the hook only while the turn that received it is still the armed one (Astra r1 #1). */
export class CodexHookGate {
  private server: net.Server | null = null;
  private turn: HookTurn | null = null;
  private generation = 0;
  readonly path: string;
  /** 03-1: names this gate's env file; registered live until `release()`. */
  readonly id = randomBytes(8).toString("hex");
  /** The env file of this gate's process, set by the driver at spawn. */
  envPath: string | null = null;
  canon?: CanonSet;

  /** `mode` is the socket file's mode: 0600 on a desktop; 0660 on a Cloud home, where the engine runs as another user of the murage-turn group. The turn token still guards it. */
  private readonly mode: number;
  constructor(path = hookSocketPath(), mode = 0o600) { this.path = path; this.mode = mode; liveHookGates.add(this.id); }

  /** The process is confirmed gone: its env file goes and the gate leaves the live registry. A failed kill never calls this. */
  release(): void {
    releaseHookCanon(this.canon);
    this.canon = undefined;
    if (this.envPath) { try { unlinkSync(this.envPath); } catch { /* gone already */ } }
    liveHookGates.delete(this.id);
  }

  async listen(): Promise<void> {
    const server = net.createServer((socket) => this.serve(socket));
    this.server = server;
    await new Promise<void>((ok, fail) => { server.once("error", fail); server.listen(this.path, () => { server.off("error", fail); ok(); }); });
    server.on("error", () => { /* a failed accept never reaches the engine */ });
    if (process.platform !== "win32") { try { chmodSync(this.path, this.mode); } catch { /* the token still guards it */ } }
  }

  arm(turn: HookTurn): number { this.generation++; this.turn = turn; return this.generation; }
  disarm(generation?: number): void { if (generation === undefined || this.generation === generation) { this.generation++; this.turn = null; } }

  close(): void {
    releaseHookCanon(this.canon);
    this.canon = undefined;
    this.generation++;
    this.turn = null;
    try { this.server?.close(); } catch { /* closing */ }
    this.server = null;
    if (process.platform !== "win32") { try { unlinkSync(this.path); } catch { /* gone already */ } }
  }

  private serve(socket: net.Socket): void {
    const admittedTurn = this.turn;
    const binding = admittedTurn?.releaseBinding;
    const generation = this.generation;
    let event = "PreToolUse";
    let delivery: HookDelivery | undefined;
    let data = "";
    let done = false;
    socket.setEncoding("utf8");
    const reply = (value: unknown) => {
      const receipt = (value as HookAnswer | undefined)?.onTransport;
      if (done) { receipt?.(false); return; }
      done = true;
      socket.once("error", () => receipt?.(false));
      try {
        const serialized = JSON.stringify(binding === null ? value : { code: codexHookCodeOf(event, value) }) + "\n";
        releaseNativeAnswer(binding, "codex:hook-socket", serialized,
          () => NotModelRequest("Local permission hook answer; no model request", socket.end(serialized, (error?: Error | null) => receipt?.(!error))));
      } catch (e) { try { admittedTurn?.onFencedRefusal?.(e, socket); } finally { receipt?.(false, e); socket.destroy(); } }
    };
    const lost = () => {
      if (done) return;
      done = true;
      if (delivery && admittedTurn && this.turn === admittedTurn && this.generation === generation) {
        admittedTurn.onDeliveryLost?.(delivery);
      }
    };
    socket.on("error", lost);
    socket.on("end", () => { if (!done) lost(); });
    socket.on("close", () => { if (!done) lost(); });
    socket.on("data", (chunk: string) => {
      if (done) return;
      data += chunk;
      if (data.length > GATE_MESSAGE_BYTES) return reply({ error: "too large" });
      const at = data.indexOf("\n");
      if (at < 0) return;
      let message: any;
      try { message = registerBusyloopPayloadSite("read", JSON.parse(data.slice(0, at))); } catch { return reply({ error: "malformed" }); }
      event = message?.kind === "stop" ? "Stop" : message?.kind === "session" ? "SessionStart" : "PreToolUse";
      const turn = admittedTurn;
      if (!turn || this.turn !== turn || typeof message?.token !== "string" || message.token !== turn.token) return reply({ error: "token" });
      if (message.kind === "session") {
        const accepted = turn.onSession(typeof message.session_id === "string" ? message.session_id : "");
        return reply(accepted === false ? { error: "Murage could not confirm its tool check" } : { ok: true });
      }
      if (message.kind === "stop") {
        // Fails open, as the script does: any turn but the armed one, and any failure, ends as it would without the hook.
        const generation = this.generation;
        const end = { decision: "end" };
        if (!turn.onStop) return reply(end);
        turn.onStop().then((answer) => reply(this.turn === turn && this.generation === generation ? answer : end), () => reply(end));
        return;
      }
      if (message.kind !== "pretool") return reply({ error: "kind" });
      // The decision is delivered only while this turn is still the armed one: a Stop, a settle or a newer turn in between turns it into a deny.
      const generation = this.generation;
      const current = () => this.turn === turn && this.generation === generation;
      delivery = { tool_name: message.tool_name, tool_input: message.tool_input, tool_use_id: message.tool_use_id, turn_id: message.turn_id, cwd: message.cwd };
      turn.onPreTool(delivery)
        .then((answer) => { if (!current()) answer.onTransport?.(false); else if (answer.decision === "deny" && typeof message.tool_use_id === "string") turn.onRefused?.(message.tool_use_id); reply(current() ? answer : { decision: "deny", reason: "Murage: the turn ended" }); }, () => reply({ decision: "deny", reason: "Murage could not check this call" }));
    });
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Rule 68e: the delivery as a decision

/** Rust `char::is_whitespace` (ISSUE-PERMS-1010 Rev 3): what both engines trim the patch text and its lines with. */
const RUST_WS = "\\u0009-\\u000D\\u0020\\u0085\\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000";
const RUST_TRIM = new RegExp(`^[${RUST_WS}]+|[${RUST_WS}]+$`, "g");
/** The union of Rust and JS whitespace (JS adds U+FEFF): a marker line is found after this trim, so no spelling hides one. */
const ANY_TRIM = new RegExp(`^[${RUST_WS}\\uFEFF]+|[${RUST_WS}\\uFEFF]+$`, "g");
const rustTrim = (s: string): string => s.replace(RUST_TRIM, "");
const anyTrim = (s: string): string => s.replace(ANY_TRIM, "");
const PATCH_HEREDOC = new Set(["<<EOF", "<<'EOF'", "<<\"EOF\""]);

/** apply_patch destinations: `*** Add File:`, `*** Update File:`, `*** Delete File:` and `*** Move to:` headers.
 *  ISSUE-PERMS-1010 Rev 3: one strict reader that accepts only a patch Fuigo and Codex both read the same way, hunk for
 *  hunk. Anything either engine might read differently (an indented or padded `***` line, an unknown marker, an empty
 *  Update) is unread (null), and the call keeps its card. */
export function parseApplyPatch(patch: unknown): { destinations: string[]; added: Map<string, string>; removed: string[] } | null {
  if (typeof patch !== "string" || Buffer.byteLength(patch, "utf8") > GATE_MESSAGE_BYTES) return null;
  // 1. the envelope, as both engines: trim, Rust lines() (split on \n, one trailing \r dropped), Begin/End trimmed
  const all = rustTrim(patch).split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  const enveloped = (ls: string[]): boolean => ls.length >= 2 && rustTrim(ls[0]!) === "*** Begin Patch" && rustTrim(ls[ls.length - 1]!) === "*** End Patch";
  let lines: string[];
  if (enveloped(all)) lines = all;
  // the heredoc closer is exactly EOF (GrokBuild subset M1: `NOTEOF`, ` EOF` or `XEOF` closes nothing, so the patch is unread)
  else if (all.length >= 4 && PATCH_HEREDOC.has(all[0]!) && all[all.length - 1] === "EOF" && enveloped(all.slice(1, -1))) lines = all.slice(1, -1);
  else return null;

  const destinations: string[] = [];
  const added = new Map<string, string[]>();
  // ISSUE-PERMS-1010 B: the paths a patch takes away (a Delete File, and the old name of an Update that a Move to renames),
  // so a caller that judges deletes (the stop line) sees them as deletes, never as edits
  const removed: string[] = [];
  type Mode = "start" | "add" | "delete" | "update";
  let mode: Mode = "start";
  let current: string | null = null;
  // the Update hunk being read: its chunks, the lines in the last chunk, whether the last line was its header, and End of File
  let chunks = 0;
  let chunkLines = 0;
  let justHeader = false;
  let ended = false;
  const updateComplete = (): boolean => mode !== "update" || (chunks > 0 && chunkLines > 0);
  for (const line of lines.slice(1, -1)) {
    const trimmed = anyTrim(line);
    if (trimmed.startsWith("***")) {
      // 2. a marker line has no whitespace around it at all, in any hunk, and is one of the known markers by position
      if (line !== trimmed) return null;
      const header = /^\*\*\* (Add File|Delete File|Update File): (.*)$/.exec(line);
      if (header) {
        const path = header[2]!;
        if (!path || path !== anyTrim(path) || !updateComplete()) return null;
        destinations.push(path);
        mode = header[1] === "Add File" ? "add" : header[1] === "Delete File" ? "delete" : "update";
        if (mode === "delete") {
          removed.push(path);
          current = null;
        } else {
          current = path;
          // Rule 64: every body a destination receives is read (an Update's added lines too)
          if (!added.has(path)) added.set(path, []);
        }
        chunks = 0;
        chunkLines = 0;
        justHeader = mode === "update";
        ended = false;
        continue;
      }
      const move = /^\*\*\* Move to: (.*)$/.exec(line);
      if (move) {
        const path = move[1]!;
        if (mode !== "update" || !justHeader || !current || !path || path !== anyTrim(path)) return null;
        destinations.push(path);
        removed.push(current);
        // a Move carries the Update's body to its new name
        added.set(path, added.get(current)!);
        justHeader = false;
        continue;
      }
      if (line === "*** End of File" && mode === "update" && chunks > 0 && chunkLines > 0 && !ended) {
        ended = true;
        justHeader = false;
        continue;
      }
      return null;
    }
    // 3. body lines, as both engines
    if (mode !== "update") {
      if (mode === "add" && line.startsWith("+")) {
        added.get(current!)!.push(line.slice(1));
        continue;
      }
      return null;
    }
    justHeader = false;
    if (line === "@@" || line.startsWith("@@ ")) {
      if (chunks > 0 && chunkLines === 0) return null;
      chunks++;
      chunkLines = 0;
      ended = false;
      continue;
    }
    // after End of File only an empty line, an `@@` line or a header follows
    if (ended) {
      if (line === "") continue;
      return null;
    }
    if (line === "" || /^[ +\-]/.test(line)) {
      if (chunks === 0) chunks = 1;
      chunkLines++;
      if (line.startsWith("+")) added.get(current!)!.push(line.slice(1));
      continue;
    }
    return null;
  }
  if (!destinations.length || !updateComplete()) return null;
  return { destinations, added: new Map([...added].map(([k, v]) => [k, v.join("\n")])), removed };
}

/** What a native file-change names: every path it touches, a move's new name included, and what it takes away (a delete,
 *  and a move's old name). `changes` is the `changes` of a `fileChange` item (`{path, kind}`) or the map of an older
 *  `applyPatchApproval` (path to change). Anything unread, an unknown kind or a move that names no path included, is null. */
export function readFileChanges(changes: unknown): { paths: string[]; removed: string[] } | null {
  const map = record(changes);
  const rows: Array<[unknown, unknown]> = Array.isArray(changes)
    ? changes.map((change) => [record(change)?.path, record(change)?.kind])
    : map ? Object.entries(map) : [];
  if (!rows.length) return null;
  const paths: string[] = [];
  const removed: string[] = [];
  for (const [path, kind] of rows) {
    if (typeof path !== "string" || !path) return null;
    paths.push(path);
    const change = record(kind);
    const type = typeof kind === "string" ? kind : str(change?.type);
    if (type === "delete") removed.push(path);
    else if (type === "update") {
      const moved = change?.move_path ?? change?.movePath ?? undefined;
      if (moved === undefined) continue;
      if (typeof moved !== "string" || !moved) return null;
      paths.push(moved);
      removed.push(path);
    } else if (type !== "add") return null;
  }
  return { paths, removed };
}

/** Each path of an edit placed part by part from the call's own folder (Rules 63.2, 75d), never lexically: `real` is where
 *  every path lands, `hold` the first key rule or placing failure, which the key guard answers at every level (`localHold`),
 *  and `inside` whether all of them stay in the project. Both Codex edit routes read their paths through this. */
export function placeEditPaths(paths: readonly string[], project: string, cwd: string, home: string, added?: ReadonlyMap<string, string>): { real: string[]; inside: boolean; hold?: string } {
  const real: string[] = [];
  let inside = true;
  let hold: string | undefined;
  for (const path of paths) {
    const checked = inProjectCheck(path, project, added?.get(path), { home, base: cwd });
    if (checked.ok) { real.push(checked.real); continue; }
    inside = false;
    if (checked.reason === "outside") { real.push(checked.real); continue; }
    const placed = realPathInOrder(path, cwd, { home });
    if ("real" in placed) real.push(placed.real);
    hold ??= (checked.reason === "sensitive" ? checked.rule : checked.why).slice(0, 80);
  }
  return { real: real.length === paths.length ? real : [], inside, ...(hold ? { hold } : {}) };
}

/** The native file-change approval's call, in the shape the hook's apply_patch ask files (the Codex edit contract), or
 *  the field that could not be read. A `grantRoot` is a place the engine asks to write under, so the guards read it too. */
export function codexNativeEditCall(params: { grantRoot?: unknown }, changes: unknown, ctx: { project: string; cwd: string; home?: string }):
  | { toolCall: { name: "edit"; input: { paths: string[]; cwd: string; removed?: string[] } }; filePaths: string[]; localHold?: string; inputMissing?: undefined }
  | { toolCall?: undefined; filePaths?: undefined; localHold?: undefined; inputMissing: string } {
  const read = readFileChanges(changes);
  if (!read) return { inputMissing: "changes" };
  const root = str(params.grantRoot);
  const paths = root ? [...read.paths, root] : read.paths;
  const placed = placeEditPaths(paths, ctx.project, ctx.cwd, ctx.home ?? homedir());
  return { toolCall: { name: "edit", input: { paths, cwd: ctx.cwd, ...(read.removed.length ? { removed: read.removed } : {}) } }, filePaths: placed.real, ...(placed.hold ? { localHold: placed.hold } : {}) };
}

export type HookRoute =
  | { route: "allow"; final: boolean; why: string; destinations?: string[]; cwd?: string }
  | { route: "deny"; reason: string }
  | { route: "ask"; tool: string; summary: string; toolCall: { name: string; input?: unknown }; toolInputMissing?: string; cwd?: string; destinations?: string[]; command?: string; filePaths?: string[]; localHold?: string };

export interface RouteContext {
  phoneTurn?: PhoneAskTurn;
  /** No limits bypasses no producer: the broker reads the full input. */
  noLimits?: true;
  /** F4: the mounts this app-server loads; undefined = unstated, so no MCP call is proven. */
  mounts: readonly McpMountRecord[] | undefined;
  /** The project folder the turn runs in. */
  project: string;
  /** A project at "Ask before every change" (contracts.ts askEveryChange): an edit inside the folder asks too. */
  askEveryChange?: boolean;
  /** The project grant answers this turn's project folder (contracts.ts projectFolderGrant): an edit inside it asks too. */
  projectFolderGrant?: boolean;
  home?: string;
  /** q1024-toolgaps M1: the agents tools the Tools switches hide on this turn (codexToolsHidden); never named in a redirect. */
  toolsHidden?: ReadonlySet<string>;
}

/** SEAM for build step 4 (the shell walker `targetsOf`, Rules 70/71/73b): the targets of a command. Today it states "not available",
 *  so a command delivery goes to the verdict as an ask, exactly as an approval did before the gate. */
export function shellTargetsSeam(_command: string, _cwd: string): { available: false } {
  return { available: false };
}

const str = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);
const record = (value: unknown): Record<string, unknown> | undefined => (value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined);

/** Rule 68e. Never throws: an input that cannot be read is an ask that says which field was absent (F5), never a stand-in. */
/** A mount's name as Codex writes it inside a tool name (`mcp__<server>__<tool>`): every character outside
 *  [A-Za-z0-9_] becomes `_`. */
export function codexToolServerName(name: string): string {
  return name.replace(/[^A-Za-z0-9_]/g, "_");
}

export function routeDelivery(delivery: HookDelivery, ctx: RouteContext): HookRoute {
  const name = str(delivery.tool_name);
  const cwd = str(delivery.cwd) ?? ctx.project;
  const input = record(delivery.tool_input);
  if (!name) return { route: "deny", reason: UNKNOWN_TOOL };
  const parsed = name === "apply_patch"
    ? parseApplyPatch(typeof delivery.tool_input === "string" ? delivery.tool_input : str(input?.input) ?? str(input?.patch) ?? str(input?.command))
    : null;
  if (ctx.noLimits === true) {
    // Keep the original operation for the wipe guard and carry the placed paths for partition policy.
    const filePaths = parsed ? placeEditPaths(parsed.destinations, ctx.project, cwd, ctx.home ?? homedir()).real : undefined;
    return { route: "ask", tool: name, summary: name, cwd,
      toolCall: { name, ...(delivery.tool_input === undefined ? {} : { input: delivery.tool_input }) },
      ...(delivery.tool_input === undefined ? { toolInputMissing: "tool_input" } : {}),
      ...(filePaths?.length ? { filePaths } : {}) };
  }

  if (name === "Bash" || name === "exec_command") {
    const command = str(input?.command) ?? str(input?.cmd);
    const workdir = str(input?.workdir) ?? str(input?.cwd) ?? cwd;
    // the seam: today it never proves targets, so the command is judged as an ask
    shellTargetsSeam(command ?? "", workdir);
    if (command === undefined) return { route: "ask", tool: "shell", summary: "shell", toolCall: { name: "shell" }, toolInputMissing: "command", cwd: workdir };
    return { route: "ask", tool: "shell", summary: command, command, cwd: workdir, toolCall: { name: "shell", input: { command, cwd: workdir } } };
  }

  if (name === "apply_patch") {
    if (!parsed) return { route: "ask", tool: "edit", summary: "edit", toolCall: { name: "edit" }, toolInputMissing: "patch", cwd };
    // Rules 63.2, 75d: each destination is placed in order from the delivery's folder (shared/in-project.ts), never lexically
    const placed = placeEditPaths(parsed.destinations, ctx.project, cwd, ctx.home ?? homedir(), parsed.added);
    // the destinations travel with the allow, stored real, so the tripwire matches the started change on where it lands (Rule 67)
    if (placed.inside && ctx.askEveryChange !== true && ctx.projectFolderGrant !== true) return { route: "allow", final: true, why: "own-workspace", destinations: placed.real, cwd };
    return { route: "ask", tool: "edit", summary: parsed.destinations.join(", "), destinations: parsed.destinations, cwd, filePaths: placed.real, ...(placed.hold ? { localHold: placed.hold } : {}),
      // ISSUE-PERMS-1010 Rev 3 G2: what the patch takes away travels with the ask, so the stop line judges it as a delete
      toolCall: { name: "edit", input: { paths: parsed.destinations, cwd, ...(parsed.removed.length ? { removed: parsed.removed } : {}) } } };
  }

  if (name.startsWith("mcp__")) {
    const rest = name.slice("mcp__".length);
    const at = rest.indexOf("__");
    const server = at > 0 ? rest.slice(0, at) : "";
    const tool = at > 0 ? rest.slice(at + 2) : "";
    // Codex writes a server's name into its tool names with every character outside [A-Za-z0-9_] as `_` (real codex:
    // the `murage-memory` mount's tool arrives as `mcp__murage_memory__memory_search`), so a record matches by its
    // name as mounted or as Codex writes it. Two records that fit the same written name prove nothing.
    const matches = (ctx.mounts ?? []).filter((r) => r.engineName === server || codexToolServerName(r.engineName) === server);
    // BOT-CALLS-1020 3f: the phone call card line (number, goal, details, limits, when, language, revision)
    const ask = (asName = name): HookRoute => ({ route: "ask", tool: tool || name, summary: phoneAskLine(name, input, ctx.phoneTurn) ?? (tool || name), toolCall: { name: asName, ...(delivery.tool_input === undefined ? {} : { input: delivery.tool_input }) },
      ...(delivery.tool_input === undefined ? { toolInputMissing: "tool_input" } : {}) });
    // CODEX-WEB-1020: the ChatGPT apps web tool, on a turn where no mount has that server's name and Murage's own agents mount
    // is proven once, is denied with the working tool's name (never allowed, never a card)
    if (matches.length === 0 && server === CODEX_APPS_SERVER && CODEX_APPS_WEB_TOOLS.includes(tool)) {
      const agents = (ctx.mounts ?? []).filter((r) => r.provenance === "own" && r.mountId === "own:agents");
      if (agents.length === 1) return { route: "deny", reason: codexWebRedirect(agents[0]!.engineName, ctx.toolsHidden) };
    }
    if (!server || !tool || matches.length !== 1) return ask();
    const mount = matches[0]!;
    // asked under the mount's own name, so the verdict proves the call on this turn's record (Rule 11)
    // CODEX-WEB-1020: Murage's own web search on the free default provider is the one always-ask row let through here, read live
    if (mount.provenance === "own") return isOwnUnasked(mount.mountId, tool) || ownWebSearchRunsUnasked(mount.mountId, tool) ? { route: "allow", final: true, why: "own-unasked" } : ask(`mcp__${mount.engineName}__${tool}`);
    // a custom or external mount: allowed here, judged by the approval path Codex still raises for it
    return { route: "allow", final: false, why: mount.provenance };
  }

  if (CODEX_LOCAL_ORDINARY.includes(name)) return { route: "allow", final: true, why: "local-ordinary" };

  if (name === "view_image" || name === "read_file") {
    const path = str(input?.path) ?? str(input?.file_path) ?? str(input?.filePath);
    if (!path) return { route: "ask", tool: name, summary: name, toolCall: { name }, toolInputMissing: "path", cwd };
    const checked = inProjectCheck(path, ctx.project, undefined, { home: ctx.home ?? homedir(), base: cwd });
    if (checked.ok) return { route: "allow", final: true, why: "own-workspace" };
    return { route: "ask", tool: name, summary: path, cwd, toolCall: { name, input: { path } } };
  }

  if (CODEX_NATIVE_ASK.includes(name)) {
    return { route: "ask", tool: name, summary: name, cwd, toolCall: { name, ...(input ? { input } : {}) }, ...(input ? {} : { toolInputMissing: "tool_input" }) };
  }

  // CODEX-WEB-1020: a native web call on a turn with exactly one proven own agents mount is denied with the working tool's name
  if (CODEX_NATIVE_WEB_NAMES.includes(name)) {
    const agents = (ctx.mounts ?? []).filter((r) => r.provenance === "own" && r.mountId === "own:agents");
    if (agents.length === 1) return { route: "deny", reason: codexWebRedirect(agents[0]!.engineName, ctx.toolsHidden) };
  }

  return { route: "deny", reason: UNKNOWN_TOOL };
}

// ---------------------------------------------------------------------------------------------------------------------
// Rule 67: the tripwire table

export interface IssuedDecision {
  toolUseId: string;
  turnId?: string;
  decision: "allow" | "deny";
  /** true when the hook's answer is the whole judgment, so the same call arriving on the approval path takes it */
  final: boolean;
  command?: string;
  cwd?: string;
  destinations?: string[];
  name?: string;
  consumed?: boolean;
  newProjectFiles?: true;
  /** every destination is new or still holds what this routine wrote */
  ownProjectFiles?: true;
}

export interface StartedItem { id?: unknown; type?: unknown; command?: unknown; cwd?: unknown; changes?: unknown; tool?: unknown; server?: unknown }

export type TripwireVerdict =
  | { ok: true; entry: IssuedDecision }
  | { ok: false; why: "denied" | "unmatched" | "ambiguous"; command: string };

export class HookDecisionTable {
  private readonly byId = new Map<string, IssuedDecision>();
  private readonly order: IssuedDecision[] = [];

  record(entry: IssuedDecision): void {
    if (entry.toolUseId) this.byId.set(entry.toolUseId, entry);
    this.order.push(entry);
  }

  get(toolUseId: string): IssuedDecision | undefined { return this.byId.get(toolUseId); }

  /** Match an `item/started` (commandExecution, fileChange, mcpToolCall) against the table: by id; failing an id match, by command and
   *  cwd in order of issue, where more than one candidate is a mismatch. Matched to an allow is ordinary. */
  match(item: StartedItem, turnId?: string): TripwireVerdict {
    const label = typeof item.command === "string" ? item.command : typeof item.tool === "string" ? item.tool : String(item.type ?? "a tool call");
    const id = typeof item.id === "string" ? item.id : "";
    const byId = id ? this.byId.get(id) : undefined;
    if (byId) {
      byId.consumed = true;
      // a change matched by id must still land where the hook placed it, when the hook read its destinations
      if (item.type === "fileChange" && byId.destinations && byId.cwd) {
        const changed = Array.isArray(item.changes) ? item.changes.map((c) => (c && typeof c === "object" && typeof (c as { path?: unknown }).path === "string" ? (c as { path: string }).path : "")) : [];
        if (!changed.length || !changed.every(Boolean) || !sameDestinations(byId.destinations, changed, byId.cwd)) return { ok: false, why: "unmatched", command: label };
      }
      return byId.decision === "allow" ? { ok: true, entry: byId } : { ok: false, why: "denied", command: label };
    }
    // Rule 67: the fallback matches EXACTLY: the same turn, both turn ids stated; a command on the same text in the same folder, both
    // folders stated; a file change on the same destinations; an MCP call on the same server and tool. A missing field matches nothing.
    const sameTurn = (e: IssuedDecision) => e.turnId !== undefined && turnId !== undefined && e.turnId === turnId;
    const take = (candidates: IssuedDecision[]): TripwireVerdict | undefined => {
      if (candidates.length > 1) return { ok: false, why: "ambiguous", command: label };
      if (candidates.length !== 1) return undefined;
      candidates[0]!.consumed = true;
      return candidates[0]!.decision === "allow" ? { ok: true, entry: candidates[0]! } : { ok: false, why: "denied", command: label };
    };
    if (item.type === "commandExecution" && typeof item.command === "string") {
      const cwd = typeof item.cwd === "string" ? item.cwd : undefined;
      const found = take(this.order.filter((e) => !e.consumed && sameTurn(e) && e.command === item.command && e.cwd !== undefined && cwd !== undefined && samePath(e.cwd, cwd)));
      if (found) return found;
    }
    if (item.type === "fileChange") {
      const changed = Array.isArray(item.changes) ? item.changes.map((c) => (c && typeof c === "object" && typeof (c as { path?: unknown }).path === "string" ? (c as { path: string }).path : "")) : [];
      if (changed.length && changed.every(Boolean)) {
        const found = take(this.order.filter((e) => !e.consumed && sameTurn(e) && e.name === "apply_patch" && e.destinations !== undefined && e.cwd !== undefined
          && sameDestinations(e.destinations, changed, e.cwd)));
        if (found) return found;
      }
    }
    if (item.type === "mcpToolCall" && typeof item.server === "string" && typeof item.tool === "string") {
      const name = `mcp__${item.server}__${item.tool}`;
      const found = take(this.order.filter((e) => !e.consumed && sameTurn(e) && e.name === name));
      if (found) return found;
    }
    return { ok: false, why: "unmatched", command: label };
  }
}

/** The owner-facing line of an incident (Rule 67). */
export const tripwireLine = (command: string): string => `Codex ran \`${command}\` without Murage's check; the turn was stopped`;

/** A short random token for one turn. */
export const newHookToken = (): string => randomBytes(24).toString("hex");

/** The variables Codex reads its model connection's key from (the `env_key` of each provider table Murage writes: a connection, Flux, a
 *  local server) are for Codex itself. Codex's own `shell_environment_policy.set` blanks them for what it starts, on every version; the
 *  dotted form adds to the table and leaves the owner's other shell settings alone. */
export function codexEngineKeyArgs(env: Readonly<Record<string, string | undefined>>): string[] {
  return Object.keys(env).filter((name) => /^MURAGE_(PROVIDER|FLUX|LOCAL_[A-Z0-9_]+)_API_KEY$/.test(name)).sort()
    .flatMap((name) => ["-c", `shell_environment_policy.set.${name}=""`]);
}
