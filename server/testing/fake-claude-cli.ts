#!/usr/bin/env node
// Fake of the claude CLI's stream-json surface, for driver tests.
// Reads the prompt from stdin (one stream-json line), then plays a
// scripted session. Failure modes are toggled by env var, mirroring how
// the real thing misbehaves:
//
//   FAKE_CLAUDE_NO_CACHE=1 happy-path turns report no cache read count in their usage
//   FAKE_CLAUDE_MODE   happy (default) | exit-early | hang | malformed | final-steer
//   FAKE_CLAUDE_ELICIT JSON array of control `request` objects the CLI sends the HOST
//                      before its first turn plays (an MCP elicitation, or any other
//                      subtype); the turn waits until each one has a control_response,
//                      and every response line goes to FAKE_CLAUDE_ELICIT_LOG.
//                      FAKE_CLAUDE_ELICIT_WITHDRAW=1 withdraws the first one at once
//                      (control_cancel_request), as the CLI does when the server cancels.
//                      | stream (partial-message text deltas before the
//                        whole-message frame, plus subagent noise to drop)
//                      | ask-user-question (also: a prompt whose last line
//                        holds __fixture_ask_user_question__) — calls
//                        AskUserQuestion through the real --permission-prompt-tool
//                        MCP server from --mcp-config, the way Claude Code
//                        2.1.268 does, then reports the tool_result text
//                        Claude would see. FAKE_CLAUDE_AUQ_INPUT overrides the
//                        questions (JSON {questions:[…]}).
//   FAKE_CUSTOM_TOOL_SERVER / FAKE_CUSTOM_TOOL_LOG every turn calls the first
//                      tool of that owner server from --mcp-config
//                      (fake-custom-tool.ts)
//   FAKE_CLAUDE_REVIEW_LOG path that gets one line per one-shot review call,
//                      so a test can prove the AI reviewer was never asked.
//   FAKE_CLAUDE_ONE_SHOT_TEXT what every one-shot call answers ({{PROPOSAL_NONCE}} becomes the
//                             prompt's proposal block nonce; default
//                      "fake generated text"), e.g. a New project proposal.
//   FAKE_CLAUDE_DUMP   path to write {argv, env, prompt, systemPrompt,
//                      mcpConfig} as JSON,
//                      so the test can assert on argv shape and env hygiene.
//                      mcpConfig is read back from the --mcp-config file the
//                      way the real CLI reads it — the driver writes it to a
//                      private temp file and deletes it when the turn settles,
//                      so a test cannot open it after the fact.
//   FAKE_CLAUDE_REPLIES JSON array of strings (or string arrays for multiple
//                      assistant items) used in order across turns. This makes
//                      bounded multi-turn orchestration deterministic.
//   FAKE_CLAUDE_TOOL_FIRST=1 the scripted turn's Bash call comes first, before its reply text.
//   FAKE_CLAUDE_REPLY_STATE Optional counter file shared by fresh CLI
//                      processes so scripted replies keep their order.
//   FAKE_CLAUDE_REPLY_GATE Optional file whose creation releases slow replies.
//   FAKE_CLAUDE_SIGTERM_GATE With SIGTERM_DELAY_MS, hold termination until this file exists; record TERM in <file>.seen.
//   FAKE_CLAUDE_SLOW_REPLY_LAST=1 slow mode adds no closing "reply to:" text
//                      after the scripted reply unless a steer was folded in.
//   FAKE_CLAUDE_HOLD_MARKER / FAKE_CLAUDE_HOLD_GATE a turn whose prompt contains
//                      the marker waits until the gate file exists, then plays
//                      normally, scripted reply included; FAKE_CLAUDE_HOLD_SEEN
//                      gets the held child's pid, so a test knows it is held.
//   FAKE_CLAUDE_HOLD_THREAD_SEEN instead records the PID and admitted thread
//                      in JSON and uses a gate specific to that PID and thread.
//   FAKE_CLAUDE_REPLY_GATE_STEERS With the gate: also wait until this many
//                      mid-turn steers have been read, so a gate opened right
//                      after a steer was acknowledged cannot be seen first
//                      (timers run before pipe reads in the event loop).
//   FAKE_CLAUDE_DUMP_LOG path that gets one JSON line per turn: the MCP
//                      server names it was handed and the agents server's
//                      bot, thread, depth and skill-authoring switch, plus
//                      the prompt text, so a test can tell turns apart.
//   FAKE_CLAUDE_MENTION_MARKER / FAKE_CLAUDE_MENTION_REPLY a turn whose prompt
//                      contains the marker answers the reply text (a room
//                      reply that @mentions teammates).
//   FAKE_CLAUDE_AUTH   in (default) | out | unsupported | malformed |
//                      inherited-api-key — what `auth status` reports
//   FAKE_CLAUDE_AUTH_GATE path: auth status waits for this file before answering.
//   FAKE_CLAUDE_ACCOUNT_FILE file naming the signed-in account (`email`); none without it
//   FAKE_CLAUDE_AUTH=account signs in once that file exists
//   FAKE_CLAUDE_AUTH_METHOD the signed-in `authMethod` (default claude.ai); "omit" leaves the field out
//   FAKE_CLAUDE_VERSION what `--version` prints before " (Claude Code)" (default 2.1.295)
//   FAKE_CLAUDE_ONE_SHOT_FAIL after-init — a one-shot helper starts (`init`), then exits 1 with a
//                      stderr line quoting a launch-flag refusal
//   FAKE_CLAUDE_REFUSE unknown-option | managed-mcp — the CLI refuses Murage's launch flags, on a
//                      turn and on the flagged auth probe alike
//   FAKE_CLAUDE_SIGTERM_DELAY_MS a CLI that takes this long to close after
//                      SIGTERM (the real CLI tears down MCP children and
//                      flushes before exiting). The turn's writer lease is
//                      released only at that close, so a test can stand
//                      inside the Stop → close window deterministically.
//
//   FAKE_CLAUDE_IGNORE_TERM=1 a wedged CLI: ignores SIGTERM and stdin EOF,
//                      so only SIGKILL of its tree ends it.
//
//   FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS how many launches die with transient
//                      stderr at startup WITHOUT reading stdin (counted in
//                      FAKE_CLAUDE_STATE). The driver only sees its write
//                      refused when the prompt cannot fit in the OS pipe
//                      buffer, so tests pair it with a very large prompt.
//   FAKE_CLAUDE_FAIL_AFTER tool | text | reasoning — every launch accepts the
//                      prompt, does that work, then dies with ECONNRESET.
//                      FAKE_CLAUDE_STATE counts launches and
//                      FAKE_CLAUDE_SIDE_EFFECTS gets one line per sentinel
//                      tool action, so a replay is directly observable.
//
//   Every successful turn's total_cost_usd is the process's running total
//   (0.01 per turn), the way the real CLI reports it: read the latest, never
//   sum. Its modelUsage is the same running count per model.
//   FAKE_CLAUDE_COST_STATE dir: the real CLI restores a session's running
//                      cost on --resume, so a resumed process's first total
//                      already counts the earlier turns. The fake saves its
//                      running cost per session id here, and a --resume
//                      launch starts from it.
//   FAKE_CLAUDE_RESUMED_API_ERROR 1: a --resume launch plays its first turn
//                      the `api-error` way (an error result with no cost
//                      figure) and its later turns normally.
//
//   FAKE_CLAUDE_MANAGED_PERMISSION_LIMIT fixture-only effective policy cap, applied
//                      after the startup environment as managed settings are.
// Keep this file dependency-free — it runs as a bare `node` subprocess.
import { createRequire } from "node:module";
import { consumePermissionResult } from "./claude-permission-consumer.ts";
import { fixtureDumpEnvironment } from "./fixture-dump.ts";
// M9 fixture-only: the Bedrock-relevant env names the CLI was handed (values are fixture values), the model argv and the exec env file path.
const bedrockEnvDump = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(AWS_|CLAUDE_CODE_USE_|HTTPS_PROXY$|HTTP_PROXY$|NO_PROXY$|NODE_EXTRA_CA_CERTS$|ANTHROPIC_(DEFAULT|MODEL|BASE|API|BEDROCK|SMALL)|MURAGE_EXEC_ENV_FILE$)/.test(k)));
const execFileText = () => { try { return process.env.MURAGE_EXEC_ENV_FILE ? readFileSync(process.env.MURAGE_EXEC_ENV_FILE, "utf8") : null; } catch { return null; } };
import { serveToolMailbox } from "../memory/testing/field-tool-mailbox.ts";
import { fixtureRequested, fixtureRequestLine } from "./fixture-request.ts";
import { playEngineEnd } from "./fake-engine-end.ts";
import { yesterdayAnswer, yesterdaySearchInput, yesterdayTopicOf } from "./owner-day-tool-fixture.ts";
import { fakeReviewReply } from "./fake-review.ts";
import { callFirstCustomTool, claudeMcpLaunch, customToolReply, customToolServer, lostServerEnv, type CustomToolOutcome } from "./fake-custom-tool.ts";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { replayWebRead } from "./fake-web-read.ts";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { turnSecret } from "../turn-credential.ts";
import { nativeProcessList } from "../drivers/win-process-table.ts";
import { callModel, callsModel } from "./fixture-model-call.ts";

const mode = process.env.FAKE_CLAUDE_MODE ?? "happy";
const scriptedReplies = (() => {
  try {
    const parsed = JSON.parse(process.env.FAKE_CLAUDE_REPLIES ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is string | string[] =>
      typeof value === "string" || (Array.isArray(value) && value.every((part) => typeof part === "string"))
    );
  } catch {
    return [];
  }
})();
let scriptedReplyIndex = 0;
const nextScriptedReply = (): string[] => {
  const stateFile = process.env.FAKE_CLAUDE_REPLY_STATE;
  let index = scriptedReplyIndex;
  if (stateFile) {
    try {
      index = Number(readFileSync(stateFile, "utf8")) || 0;
    } catch {}
    writeFileSync(stateFile, String(index + 1));
  } else {
    scriptedReplyIndex += 1;
  }
  const reply = scriptedReplies[index] ?? "hello from fake claude";
  return Array.isArray(reply) ? reply : [reply];
};

const argv = process.argv.slice(2);
const argAfter = (flag: string): string | null => {
  const i = argv.indexOf(flag);
  return i === -1 ? null : (argv[i + 1] ?? null);
};

// The real CLI reads --mcp-config once, at start, and keeps its servers for
// the life of the process. The driver deletes the file once the CLI is
// running, so a warm process's later turn must not go back to disk for it.
const startupMcpConfig: unknown = (() => {
  const path = argAfter("--mcp-config");
  if (!path) return null;
  try { return JSON.parse(readFileSync(path, "utf8")); } catch { return null; }
})();

// Claude Code's own "/" commands, as 2.1.x reports them: names on every
// `init` (`slash_commands`, with the terminal-bound subset in
// `terminal_slash_commands`), descriptions in the answer to the SDK's
// `initialize` control request. Off unless FAKE_CLAUDE_COMMANDS is set ("1"
// for this set, or a JSON array of its own), so the exact event sequences
// the older tests pin stay as they were.
const FAKE_COMMANDS: Array<{ name: string; description: string; argumentHint: string }> = !process.env.FAKE_CLAUDE_COMMANDS
  ? []
  : process.env.FAKE_CLAUDE_COMMANDS !== "1"
  ? JSON.parse(process.env.FAKE_CLAUDE_COMMANDS)
  : [
      { name: "compact", description: "Clear conversation history but keep a summary in context", argumentHint: "<optional custom summarization instructions>" },
      { name: "context", description: "Show current context usage", argumentHint: "" },
      { name: "review", description: "Review a pull request", argumentHint: "" },
      { name: "statusline", description: "Set up Claude Code's status line UI", argumentHint: "" },
      { name: "clear", description: "Clear conversation history and free up context", argumentHint: "" },
    ];
const FAKE_TERMINAL_COMMANDS = ["statusline"];
const out = (obj: unknown) => {
  const frame = obj as { type?: string; subtype?: string };
  const decorated = FAKE_COMMANDS.length && frame?.type === "system" && frame.subtype === "init"
    ? { ...frame, slash_commands: FAKE_COMMANDS.map((command) => command.name), terminal_slash_commands: FAKE_TERMINAL_COMMANDS }
    : obj;
  // FAKE_CLAUDE_CRLF=1: every frame ends in CRLF, as a Windows shell in front of the CLI can deliver it.
  process.stdout.write(JSON.stringify(decorated) + (process.env.FAKE_CLAUDE_CRLF === "1" ? "\r\n" : "\n"));
};
// Mirrors ENGINE_FRAME_MAX_BYTES in server/drivers/bounded-lines.ts. "é" is
// two UTF-8 bytes: the oversize text alone is one KiB over the limit, and the
// large text is 14 MiB, the size of a 10 MiB image as base64.
const FIXTURE_FRAME_LIMIT = 32 * 1024 * 1024;
const fixtureOversizeText = () => "é".repeat(FIXTURE_FRAME_LIMIT / 2 + 512);
const fixtureLargeText = () => "é".repeat(7 * 1024 * 1024);
// 1x1 rasters for the MCP tool-result image fixture: one from a custom
// server (a deliverable), one from Murage's own computer surface (not).
const FIXTURE_TOOL_IMAGE = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
const FIXTURE_SCREEN_IMAGE = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
// Markers count only on the prompt's last line (the current request): the
// harness replays earlier messages into a fresh process's prompt, and an old
// marker there must not re-trigger a fixture on a later, ordinary turn.
// A room turn's prompt is the room transcript followed by the harness's
// "(Reply to the conversation above as NAME.)" trailer, so its current request
// is the last transcript line before that trailer.
function refuseLaunchFlags(): void {
  const check = process.env.FAKE_CLAUDE_CHECK_SETTINGS;
  if (check) {
    const settings = JSON.parse(readFileSync(join(process.env.CLAUDE_CONFIG_DIR!, "settings.json"), "utf8"));
    const overlay = argAfter("--settings");
    const flags = overlay ? JSON.parse(readFileSync(overlay, "utf8")) : {};
    for (const name of check.split(",")) {
      const expected = settings.env[name];
      if (!expected || (flags.env?.[name] ?? process.env[name] ?? expected) !== expected) process.exit(1);
    }
  }
  if (process.env.FAKE_CLAUDE_REFUSE === "unknown-option") {
    process.stderr.write("error: unknown option '--strict-mcp-config'\n");
    process.exit(1);
  }
  // a release older than --no-chrome refuses it only when it is passed (q1024-screentool)
  if (process.env.FAKE_CLAUDE_REFUSE === "unknown-option-no-chrome" && argv.includes("--no-chrome")) {
    process.stderr.write("error: unknown option '--no-chrome'\n");
    process.exit(1);
  }
  if (process.env.FAKE_CLAUDE_REFUSE === "managed-mcp") {
    process.stderr.write("You cannot use --strict-mcp-config when an enterprise MCP config is present\n");
    process.exit(1);
  }
}

// FAKE_CLAUDE_PROBE_LOG: one JSON line per probe (--version, auth status) with the pinned names it was handed, and only those: never
// the whole inherited environment, which holds the owner's credentials (fixture-dump.test.ts). A name the probe was not handed is absent.
const PROBE_LOG_NAMES = ["BASH_ENV", "CLAUDE_ENV_FILE", "GIT_EDITOR", "GIT_SSH", "PAGER"] as const;
if (process.env.FAKE_CLAUDE_PROBE_LOG && (argv[0] === "--version" || (argv.includes("auth") && argv[argv.indexOf("auth") + 1] === "status"))) {
  const pinned = Object.fromEntries(PROBE_LOG_NAMES.filter((name) => process.env[name] !== undefined).map((name) => [name, process.env[name]]));
  appendFileSync(process.env.FAKE_CLAUDE_PROBE_LOG, JSON.stringify({ probe: argv[0] === "--version" ? "version" : "auth", env: pinned }) + "\n");
}

// Snapshot probes: both answer on argv alone and exit without reading stdin.
if (argv[0] === "--version") {
  const gate = process.env.FAKE_CLAUDE_VERSION_GATE;
  if (gate && existsSync(`${gate}-hold`)) {
    appendFileSync(`${gate}-held`, "held");
    while (!existsSync(`${gate}-release`)) await new Promise(resolve => setTimeout(resolve, 10));
    appendFileSync(`${gate}-answered`, "answered");
  }
  process.stdout.write(`${process.env.FAKE_CLAUDE_VERSION ?? "2.1.295"} (Claude Code)\n`);
  process.exit(0);
}

// The auth probe carries the isolation flags a turn gets, ahead of the subcommand.
const authAt = argv.indexOf("auth");
if (authAt > 0 && argv[authAt + 1] === "status") {
  if (process.env.FAKE_CLAUDE_AUTH_ARGV) writeFileSync(process.env.FAKE_CLAUDE_AUTH_ARGV, JSON.stringify(argv.slice(0, authAt)));
  // A CLI that refuses the flags refuses them ahead of `auth` too (rig, 2.1.281 and 2.1.295:
  // `claude --no-such-flag auth status --json` prints the commander error on stderr, exit 1).
  refuseLaunchFlags();
  argv.splice(0, authAt);
}
if (argv[0] === "auth" && argv[1] === "status") {
  while (process.env.FAKE_CLAUDE_AUTH_GATE && !existsSync(process.env.FAKE_CLAUDE_AUTH_GATE)) await new Promise(resolve => setTimeout(resolve, 10));
  const asked = process.env.FAKE_CLAUDE_AUTH ?? "in";
  const auth = asked === "account" ? existsSync(process.env.FAKE_CLAUDE_ACCOUNT_FILE ?? "") ? "in" : "out" : asked;
  if (auth === "unsupported") {
    process.stderr.write("error: unknown command 'auth'\n");
    process.exit(1);
  }
  if (auth === "nonboolean") {
    process.stdout.write('{"loggedIn":"false"}\n');
    process.exit(0);
  }
  if (auth === "malformed") {
    process.stdout.write("not json\n");
    process.exit(0);
  }
  const loggedIn = auth === "in" || (auth === "inherited-api-key" && Boolean(process.env.ANTHROPIC_API_KEY));
  process.stdout.write(
    JSON.stringify({ loggedIn, ...(process.env.FAKE_CLAUDE_AUTH_METHOD === "omit" ? {} : { authMethod: loggedIn ? process.env.FAKE_CLAUDE_AUTH_METHOD ?? "claude.ai" : "none" }), ...(loggedIn && process.env.FAKE_CLAUDE_ACCOUNT_FILE && existsSync(process.env.FAKE_CLAUDE_ACCOUNT_FILE) ? { email: readFileSync(process.env.FAKE_CLAUDE_ACCOUNT_FILE, "utf8").trim() } : {}), apiProvider: "firstParty" }) + "\n",
    () => process.exit(auth === "out" ? 1 : 0),
  );
}

refuseLaunchFlags();

// One-shot helper mode used by generateText/reviewPermission. The prompt is
// deliberately read from stdin so sensitive review text never appears in
// argv or process listings.
// Helpers ask for stream-json (init, then one result frame); text is the older shape.
if (argAfter("--output-format") === "text" || (argv.includes("-p") && argAfter("--input-format") === null && !argv.includes("--json-schema"))) {
  const prompt = await new Promise<string>((resolve) => {
    let input = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => { input += chunk; });
    process.stdin.on("end", () => resolve(input));
  });
  if (process.env.FAKE_CLAUDE_DUMP) {
    writeFileSync(
      process.env.FAKE_CLAUDE_DUMP,
      JSON.stringify({ pid: process.pid, argv, env: fixtureDumpEnvironment(), bedrockEnv: bedrockEnvDump(), execFile: execFileText(), prompt, mcpConfig: null, cwd: process.cwd(), cwdEntries: readdirSync(process.cwd()) }, null, 2),
    );
  }
  if (process.env.FAKE_CLAUDE_REVIEW_LOG) appendFileSync(process.env.FAKE_CLAUDE_REVIEW_LOG, "one-shot\n");
  // FAKE_CLAUDE_ONE_SHOT_SEEN: append this one-shot's prompt when it starts, so a test acts only once the review is in flight;
  // FAKE_CLAUDE_ONE_SHOT_GATE: hold the answer until this file exists (an AI review still thinking).
  if (process.env.FAKE_CLAUDE_ONE_SHOT_SEEN) appendFileSync(process.env.FAKE_CLAUDE_ONE_SHOT_SEEN, `${JSON.stringify({ pid: process.pid, prompt })}\n`);
  while (process.env.FAKE_CLAUDE_ONE_SHOT_GATE && !existsSync(process.env.FAKE_CLAUDE_ONE_SHOT_GATE)) await new Promise(resolve => setTimeout(resolve, 10));
  // {{PROPOSAL_NONCE}}: the New project proposal block's nonce, read from the prompt as a model does
  const nonce = /<murage-project-proposal nonce="([a-f0-9]{32})">/.exec(prompt)?.[1] ?? "";
  const answer = (process.env.FAKE_CLAUDE_ONE_SHOT_TEXT ?? "fake generated text").replaceAll("{{PROPOSAL_NONCE}}", nonce);
  if (argAfter("--output-format") !== "stream-json") {
    process.stdout.write(`${answer}\n`);
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "one-shot", tools: [], mcp_servers: [] }) + "\n");
  // FAKE_CLAUDE_ONE_SHOT_FAIL=after-init: the CLI started, then a later diagnostic happens to quote
  // a launch-flag refusal before a nonzero exit (that is not a refusal of Murage's flags)
  if (process.env.FAKE_CLAUDE_ONE_SHOT_FAIL === "after-init") {
    process.stderr.write("error: unknown option '--settings'\n", () => process.exit(1));
    await new Promise(() => {});
  }
  // FAKE_CLAUDE_ONE_SHOT_ERROR: the one-shot ends in an error result with this text (a usage limit, a signed-out login)
  if (process.env.FAKE_CLAUDE_ONE_SHOT_ERROR) {
    process.stdout.write(JSON.stringify({ type: "result", subtype: "error", is_error: true, result: process.env.FAKE_CLAUDE_ONE_SHOT_ERROR }) + "\n", () => process.exit(1));
    await new Promise(() => {});
  }
  process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: answer }) + "\n", () => process.exit(0));
  await new Promise(() => {});
}

const countLaunch = (): number => {
  const stateFile = process.env.FAKE_CLAUDE_STATE;
  if (!stateFile) return 0;
  let launched = 0;
  try {
    launched = Number(readFileSync(stateFile, "utf8")) || 0;
  } catch {}
  writeFileSync(stateFile, String(launched + 1));
  return launched;
};

// FAKE_CLAUDE_LAUNCH_WRITE (+ FAKE_CLAUDE_LAUNCH_WRITE_TEXT): every launch writes this text to this file first, the way a
// settings change can land between a launch and its relaunch.
if (process.env.FAKE_CLAUDE_LAUNCH_WRITE) writeFileSync(process.env.FAKE_CLAUDE_LAUNCH_WRITE, process.env.FAKE_CLAUDE_LAUNCH_WRITE_TEXT ?? "");

// Pre-accept transient failure (U-17): die before ever reading stdin, the way
// a CLI that fails during startup behaves. The stdin reader below is never
// attached, so the driver's prompt is never consumed.
const catalogProbe = process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC === "1"
  && process.env.DISABLE_AUTOUPDATER === "1" && argAfter("--tools") === "" && !argv.includes("--mcp-config");
if (!catalogProbe && process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS && process.env.FAKE_CLAUDE_STATE) {
  const launched = countLaunch();
  if (launched < (Number(process.env.FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS) || 0)) {
    process.stderr.write(`${process.env.FAKE_CLAUDE_PRE_ACCEPT_STDERR ?? "claude: API error: read ECONNRESET"}\n`, () => process.exit(5));
    await new Promise(() => {});
  }
}

// Die mid-prompt: read the first chunk of the prompt, then exit with transient stderr while the rest of a large prompt is still being written, so
// the driver sees a write that failed while IN FLIGHT (some bytes went out). FAKE_CLAUDE_DIE_MID_PROMPT=1.
if (process.env.FAKE_CLAUDE_DIE_MID_PROMPT) {
  countLaunch(); // a test with FAKE_CLAUDE_STATE reads how many launches there were
  // the init line goes out first (as FAKE_CLAUDE_INIT_AT_START does) so the driver reaches its prompt write while this process is alive
  process.stdout.write(JSON.stringify({ type: "system", subtype: "init", session_id: "fake-die-mid-prompt", model: "fake" }) + "\n");
  // small control lines the driver sends first do not count: only a chunk of the big prompt does
  let seen = 0;
  process.stdin.on("data", (chunk) => { seen += chunk.length; if (seen > 32768) process.stderr.write("claude: API error: read ECONNRESET\n", () => process.exit(5)); });
  await new Promise(() => {});
}

// Line-driven, like the real CLI under --input-format stream-json: each user
// message starts a turn; a message that arrives WHILE a turn is playing is
// folded into it (the real CLI delivers it before the next model call — the
// harness calls that a steer); the process stays alive with stdin open and
// exits only when stdin ends. `slow` leaves a gap between the tool result
// and the reply so a test can steer into it.
type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
const sessionId = argAfter("--resume") ?? argAfter("--session-id") ?? "fake-session";
// FAKE_CLAUDE_GONE_SESSION=<id> (* for any resume): that session's file no longer exists. A --resume of it fails as the real CLI does: one stderr line, exit 1, no init.
// FAKE_CLAUDE_GONE_STDERR replaces that line (a different failure before init on a session that still exists); FAKE_CLAUDE_GONE_LOG gets one
// line per such launch.
if (argAfter("--resume") && (process.env.FAKE_CLAUDE_GONE_SESSION === "*" || sessionId === process.env.FAKE_CLAUDE_GONE_SESSION)) {
  if (process.env.FAKE_CLAUDE_GONE_LOG) appendFileSync(process.env.FAKE_CLAUDE_GONE_LOG, `${sessionId}\n`);
  if (process.env.FAKE_CLAUDE_GONE_ACTIVITY === "tool") out({ type: "tool_progress", tool_name: "Read" });
  process.stderr.write(`${process.env.FAKE_CLAUDE_GONE_STDERR ?? `No conversation found with session ID: ${sessionId}`}\n`);
  process.exit(1);
}
// THREAD-SEAL: both arrival orders. FAKE_CLAUDE_INIT_AT_START=1 emits `init` at startup, before stdin is read, and not again on the first
// turn (the real CLI 2.1.310 emits it only after the prompt; a held or early init must still bind). FAKE_CLAUDE_RESUME_NEW_ID=<id> reports
// that id on a --resume launch instead of the one it was asked for.
const reportedSessionId = argAfter("--resume") && process.env.FAKE_CLAUDE_RESUME_NEW_ID ? process.env.FAKE_CLAUDE_RESUME_NEW_ID : sessionId;
// FAKE_CLAUDE_NO_REINIT=1: a kept process announces its session on its first turn only.
let earlyInitOwed = process.env.FAKE_CLAUDE_INIT_AT_START === "1";
let initAnnounced = false;
const model = argAfter("--model") ?? "claude-fake";
let dumped = false;
let slowServerStarted = false;
let turnRunning = false;
let steered: string[] = [];
// `final-steer`: the turn's final answer is being written. Input that arrives
// now is not read by it; Claude Code (2.1.309, probed on a real sign-in)
// answers it in a turn of its own, started with `init` right after `result`,
// with every message queued by then joined into that one turn.
let foldOpen = true;
let followUpTurn = false;
const queuedPrompts: JsonValue[] = [];
// the running cost behind total_cost_usd and modelUsage; a --resume launch
// starts from the session's saved one (FAKE_CLAUDE_COST_STATE)
type FakeModelUsage = { inputTokens: number; outputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number; costUSD: number };
const costStateFile = process.env.FAKE_CLAUDE_COST_STATE ? join(process.env.FAKE_CLAUDE_COST_STATE, `${sessionId}.json`) : null;
const runningCost: { total: number; modelUsage: Record<string, FakeModelUsage> } = (() => {
  if (costStateFile && process.argv.includes("--resume")) {
    try {
      return JSON.parse(readFileSync(costStateFile, "utf8"));
    } catch {}
  }
  return { total: 0, modelUsage: {} };
})();
let resumedErrorPlayed = false;
let stdinEnded = false;
let steerGateArmed = false;

// Ownership-race fixture: after accepting the first prompt, stop consuming
// stdin until the test creates this file. A large second write then leaves
// adapter.steer() genuinely pending while the first turn settles and another
// HTTP request deletes or switches the bot.
const armSteerGate = () => {
  const gate = process.env.FAKE_CLAUDE_STEER_GATE;
  if (!gate || steerGateArmed) return;
  steerGateArmed = true;
  // Retained-prompt cancellation still services the S2 control barrier.
  // Backpressure begins at the next user frame, not at its preceding controls.
  if (process.env.FAKE_CLAUDE_STEER_GATE_CONTROLS === "1") return;
  process.stdin.pause();
  const poll = setInterval(() => {
    if (!existsSync(gate)) return;
    clearInterval(poll);
    process.stdin.resume();
  }, 10);
};

const promptText = (prompt: JsonValue): string => {
  const m = prompt && typeof prompt === "object" && !Array.isArray(prompt) ? (prompt as { message?: { content?: unknown } }).message : undefined;
  // `content` is a bare string for a text-only turn and an array of content
  // blocks once the turn carries images. Fixtures keyed on the prompt text
  // must still find it in the second shape.
  if (typeof m?.content === "string") return m.content;
  if (Array.isArray(m?.content)) {
    return (m.content as Array<{ type?: unknown; text?: unknown }>)
      .filter(block => block?.type === "text" && typeof block.text === "string")
      .map(block => block.text as string)
      .join("\n");
  }
  return "";
};

// ── AskUserQuestion through the real permission host ─────────────────────
type AuqQuestion = { question: string; header?: string; options: Array<{ label: string; description?: string }>; multiSelect?: boolean };
const DEFAULT_AUQ: { questions: AuqQuestion[] } = {
  questions: [
    {
      question: "Which format should the report use?",
      header: "Format",
      options: [
        { label: "Summary", description: "A short overview" },
        { label: "Detailed", description: "Every finding with its evidence" },
      ],
      multiSelect: false,
    },
    {
      question: "Which sections should it include?",
      header: "Sections",
      options: [
        { label: "Intro", description: "Opening context" },
        { label: "Findings", description: "What was found" },
        { label: "Outro", description: "Next steps" },
      ],
      multiSelect: true,
    },
  ],
};

/** The tool_result text Claude Code 2.1.268 builds from an AskUserQuestion
 * allow (mapToolResultToToolResultBlockParam in the shipped binary). The
 * per-answer list is formatted `"Q"="A"` here; the three sentence templates
 * and the label check are the binary's own. */
const auqResultText = (questions: AuqQuestion[], answers: Record<string, unknown>, response?: unknown): string => {
  if (typeof response === "string" && response.trim()) return `The user responded: ${response}`;
  const given = questions.filter((q) => answers[q.question] !== undefined && answers[q.question] !== "");
  if (!given.length) return "The user did not answer the questions.";
  const list = given
    .map((q) => {
      const a = answers[q.question];
      return `"${q.question}"="${Array.isArray(a) ? a.join(", ") : String(a)}"`;
    })
    .join(", ");
  const labelsOnly = given.every((q) => {
    const a = answers[q.question];
    const labels = new Set(q.options.map((option) => option.label));
    if (Array.isArray(a)) return q.multiSelect === true && a.length > 0 && a.every((label) => labels.has(String(label)));
    if (labels.has(String(a))) return true;
    return q.multiSelect === true && String(a).split(", ").every((label) => labels.has(label));
  });
  return labelsOnly
    ? `Your questions have been answered: ${list}. You can now continue with these answers in mind.`
    : `The user answered: ${list}. Read the answers carefully — they may request clarification, changes, or that you not proceed — and follow what they actually say.`;
};

const permissionChildren = new Set<ChildProcess>();
process.stdin.on("end", () => { for (const child of permissionChildren) child.stdin?.end(); });
type PermissionSession = { readonly failed: boolean; ready: Promise<void>; request: (method: string, params: unknown) => Promise<any>; callResult: (name: string, args: Record<string, unknown>, meta?: Record<string, unknown>) => Promise<any>; call: (name: string, args: Record<string, unknown>) => Promise<string>; cancel: () => void; close: () => void };
const permissionSessions = new Map<string, PermissionSession>();
/** askcardport r9: FAKE_CLAUDE_MCP_DISCOVER=<name,...>: the servers whose session opens with Claude Code's `server/discover`
 *  probe before initialize; every other session opens as before. */
const discoverFirst = new Set<string>((process.env.FAKE_CLAUDE_MCP_DISCOVER ?? "").split(",").filter(Boolean));
let mcpChildStartedAt = 0;
/** The CLI owns one initialized MCP session per server, with independent
 * request ids for concurrent calls. A second tool call is not a reconnect. */
const mcpSession = (name: string): PermissionSession | null => {
  const configPath = argAfter("--mcp-config");
  if (!configPath) return null;
  let session = permissionSessions.get(name);
  if (!session) {
    const config = (startupMcpConfig ?? JSON.parse(readFileSync(configPath, "utf8"))) as { mcpServers?: Record<string, { command: string; args?: string[]; env?: Record<string, string> }> };
    const mounted = config.mcpServers?.[name];
    if (!mounted) return null;
    const lostBroker = process.env.FAKE_CLAUDE_PERM_SOCKET;
    const server = lostBroker && mounted.args?.length && !mounted.args.includes("--server")
      ? { ...mounted, args: [...mounted.args.slice(0, -1), lostBroker] } : mounted;
    const launch = claudeMcpLaunch({ command: server.command, args: server.args ?? [], env: server.env ?? {} });
    const child = spawn(launch.command, launch.args, { windowsHide: true, env: { ...process.env, ...launch.env }, stdio: ["pipe", "pipe", "pipe"] });
    mcpChildStartedAt = Date.now();
    permissionChildren.add(child);
    child.once("close", () => {
      permissionChildren.delete(child);
      if (stdinEnded) finishIfDone();
    });
    let buffered = "", stderr = "";
    let nextId = 1;
    let failure: Error | undefined;
    const pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
    const fail = (error: Error) => {
      failure ??= error;
      for (const request of pending.values()) request.reject(failure);
      pending.clear();
    };
    const send = (message: unknown) => child.stdin.write(JSON.stringify(message) + "\n");
    const request = (method: string, params: unknown): Promise<any> => new Promise((resolve, reject) => {
      if (failure) { reject(failure); return; }
      const id = nextId++;
      pending.set(id, { resolve, reject });
      try { send({ jsonrpc: "2.0", id, method, params }); } catch (error) { fail(error as Error); }
    });
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.on("exit", (code, signal) => fail(new Error(`the ${name} server exited (${signal ?? `code ${code}`})${stderr.trim() ? `: ${stderr.trim()}` : ""}`)));
    child.stdout.on("end", () => fail(new Error(`the ${name} server closed its output`)));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-2000); });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      buffered += chunk;
      let nl;
      while ((nl = buffered.indexOf("\n")) !== -1) {
        const line = buffered.slice(0, nl); buffered = buffered.slice(nl + 1);
        let message: { id?: number; result?: unknown; error?: { message?: string } };
        try { message = JSON.parse(line); } catch { continue; }
        const reply = message.id === undefined ? undefined : pending.get(message.id);
        if (!reply) continue;
        pending.delete(message.id!);
        if (message.error) reply.reject(new Error(message.error.message ?? "MCP request failed"));
        else reply.resolve(message.result);
      }
    });
    // "MCP_TIMEOUT": the real CLI's own connect bound, the MCP_TIMEOUT its driver handed it (it abandons a server still starting then).
    const timeoutMs = process.env.FAKE_CLAUDE_MCP_START_MS === "MCP_TIMEOUT" ? (Number(process.env.MCP_TIMEOUT) > 0 ? Number(process.env.MCP_TIMEOUT) : 30_000)
      : Number(process.env.FAKE_CLAUDE_MCP_START_MS) || 30_000;
    const deadline = setTimeout(() => { fail(new Error(`the ${name} server did not initialize/list within ${timeoutMs} ms`)); child.kill(); }, timeoutMs);
    deadline.unref();
    const ready = (async () => {
      try {
        const found = discoverFirst.has(name) ? await request("server/discover", {}).catch(() => undefined) : undefined;
        // A server that answers the probe is spoken to in the newer protocol: Claude Code subscribes to its list changes and never initializes.
        if (found?.supportedVersions) void request("subscriptions/listen", { notifications: { toolsListChanged: true } }).catch(() => undefined);
        else await request("initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "fake-claude", version: "1" } });
        const lost = lostServerEnv(child.pid, server.env ?? {});
        if (lost.length) {
          child.kill();
          process.stderr.write(`Error: MCP server ${name} not available. Available MCP tools: none (the ${name} server lost ${lost.join(", ")})\n`, () => process.exit(1));
          throw new Error(`the ${name} server lost its environment`);
        }
        if (!found?.supportedVersions) send({ jsonrpc: "2.0", method: "notifications/initialized" });
        const listed = await request("tools/list", {});
        // Optional fixture observation of the actual native shim response.
        // It never launches another proxy or changes the admitted session.
        if (process.env.FAKE_CLAUDE_MCP_LIST_LOG) appendFileSync(process.env.FAKE_CLAUDE_MCP_LIST_LOG,
          JSON.stringify({ pid: process.pid, name, tools: (listed?.tools ?? []).map((tool: { name: string }) => tool.name) }) + "\n");
      } finally { clearTimeout(deadline); }
    })();
    session = { get failed() { return failure !== undefined; }, ready, request, callResult: async (tool, input, meta) => { await ready; return request("tools/call", { name: tool, arguments: input, ...(meta ? { _meta: meta } : {}) }); }, call: async (tool, input) => {
      const result = await request("tools/call", { name: tool, arguments: input });
      return result?.content?.[0]?.text ?? "";
    }, cancel: () => {
      // The CLI withdraws its outstanding calls the MCP way (notifications/cancelled) and stops waiting for their replies.
      for (const [id, waiting] of pending) {
        send({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: id, reason: "fixture withdraw" } });
        waiting.reject(new Error(`the ${name} call ${id} was withdrawn`));
      }
      pending.clear();
    }, close: () => { fail(new Error(`the ${name} session was reconnected`)); child.stdin.end(); } };
    permissionSessions.set(name, session);
  }
  return session;
};
serveToolMailbox(process.env.FIELD_REPLAY_MAILBOX, async (server, name, args) => {
  const session = mcpSession(server);
  if (!session) throw new Error(`Missing MCP server ${server}`);
  return session.callResult(name, args);
});
const callPermissionPromptTool = async (args: Record<string, unknown>): Promise<string | null> => {
  const match = /^mcp__(.+?)__(.+)$/.exec(argAfter("--permission-prompt-tool") ?? "");
  if (!match) return null;
  const session = mcpSession(match[1]!);
  if (!session) return null;
  await session.ready;
  // FAKE_CLAUDE_PERM_CANCEL_GATE: once this file exists, the CLI withdraws the ask still waiting on the owner (MCP
  // notifications/cancelled), then asks the same thing again (a fresh card). An answer that comes first is used as is.
  const gate = process.env.FAKE_CLAUDE_PERM_CANCEL_GATE;
  if (gate) {
    const asked = session.call(match[2]!, args).then(text => ({ text }));
    let watching = true;
    const opened = (async () => { while (watching && !existsSync(gate)) await new Promise(resolve => setTimeout(resolve, 10)); return null; })();
    const first = await Promise.race([asked, opened]);
    watching = false;
    if (first) return first.text;
    asked.catch(() => { /* withdrawn below */ });
    session.cancel();
  }
  return session.call(match[2]!, args);
};

const playAskUserQuestion = async (): Promise<void> => {
  const input = process.env.FAKE_CLAUDE_AUQ_INPUT ? (JSON.parse(process.env.FAKE_CLAUDE_AUQ_INPUT) as { questions: AuqQuestion[] }) : DEFAULT_AUQ;
  const toolUseId = `toolu_fake_auq_${process.pid}_${Date.now()}`;
  out({ type: "assistant", message: { content: [{ type: "tool_use", id: toolUseId, name: "AskUserQuestion", input }] } });
  let content: string;
  let isError = false;
  try {
    const reply = await callPermissionPromptTool({ tool_name: "AskUserQuestion", input, tool_use_id: toolUseId });
    if (reply === null) {
      // the real CLI denies a permission-gated tool when no host is mounted
      content = "AskUserQuestion needs a permission prompt tool, and none is configured.";
      isError = true;
    } else {
      const decision = JSON.parse(reply) as { behavior?: string; message?: string; updatedInput?: { answers?: Record<string, unknown>; response?: unknown } };
      if (decision.behavior === "allow") content = auqResultText(input.questions, decision.updatedInput?.answers ?? {}, decision.updatedInput?.response);
      else {
        content = String(decision.message ?? "Permission denied");
        isError = true;
      }
    }
  } catch (error) {
    content = `permission prompt tool failed: ${error instanceof Error ? error.message : String(error)}`;
    isError = true;
  }
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: toolUseId, is_error: isError, content }] } });
  out({ type: "assistant", message: { content: [{ type: "text", text: `AskUserQuestion result: ${content}` }] } });
  out({ type: "result", is_error: false, stop_reason: "end_turn", total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } });
  turnRunning = false;
  finishIfDone();
};

/** Real MCP continuation followed by the fixture's four real shell calls. */
const playWebRead = async (prompt: string, url: string, browser = false): Promise<void> => {
  let ok = false;
  const toolOutput = (name: string, input: unknown, output: unknown, failed = false) => {
    const toolUseId = `web_${process.pid}_${Date.now()}_${Math.random()}`;
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: toolUseId, name, input }] } });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: toolUseId, is_error: failed, content: typeof output === "string" ? output : JSON.stringify(output) }] } });
  };
  try {
    const servers = (startupMcpConfig as any)?.mcpServers ?? {};
    const agents = Object.entries(servers).find(([name]) => browser ? name === "browser" || name.endsWith("-browser") : name === "agents" || name.endsWith("-agents"));
    if (!agents) throw Error("Replay agents mount missing");
    const [name, server] = agents as [string, { command: string; args: string[]; env: Record<string, string> }];
    // Readiness already owns this initialized mounted connection. Reuse it
    // through the whole replay and shell sequence, until driver retirement.
    const session = mcpSession(name);
    if (!session) throw Error("Replay MCP session missing");
    await session.ready;
    const replay = browser
      // @ts-expect-error The isolated replay harness is JavaScript test support.
      ? (await import("../../scripts/web-read-replay/run.mjs")).replayBrowserRead
      : replayWebRead;
    const receipt = await replay(claudeMcpLaunch(server), url, (input: any, output: unknown) => toolOutput(`mcp__${name}__${browser ? input.name : "web_read"}`, input, output), session.request);
    const commands = prompt.split("\n").filter(line => /^(cd |ls |curl |python3 )/.test(line));
    if (commands.length !== 4) throw Error("Replay command sequence missing");
    for (const command of commands) {
      const permission = await callPermissionPromptTool({ tool_name: "Bash", input: { command }, tool_use_id: `shell_${Date.now()}` });
      if (permission && JSON.parse(permission).behavior !== "allow") throw Error(`Replay shell refused: ${permission}`);
      const result = await new Promise<{ code: number | null; text: string }>((resolve, reject) => {
        const prefix = process.env.CLAUDE_CODE_SHELL_PREFIX;
        const child = spawn(prefix || "/bin/sh", prefix ? [command] : ["-c", command], { env: { ...process.env, PATH: "/usr/bin:/bin" }, stdio: ["ignore", "pipe", "pipe"] });
        let text = ""; child.stdout.on("data", x => { text += x; }); child.stderr.on("data", x => { text += x; });
        child.once("error", reject); child.once("exit", code => resolve({ code, text }));
      });
      toolOutput("Bash", { command }, result.text, result.code !== 0);
      if (result.code !== 0) throw Error("Replay shell failed");
    }
    out({ type: "assistant", message: { content: [{ type: "text", text: JSON.stringify(receipt) }] } }); ok = true;
  } catch (error) { out({ type: "assistant", message: { content: [{ type: "text", text: `Replay failed: ${String(error)}` }] } }); }
  out({ type: "result", is_error: !ok, stop_reason: "end_turn", total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } });
  turnRunning = false; finishIfDone();
};

/** `__fixture_permission_tool__`: ask the permission prompt tool about one
 * ordinary tool call (FAKE_CLAUDE_PERM_TOOL / FAKE_CLAUDE_PERM_INPUT), the
 * way the CLI does for anything its permission mode does not cover, and say
 * what came back. Without a prompt tool the CLI would just run it (bypass). */
let sdkBashHook: string | undefined;
// FAKE_CLAUDE_PRECOMPACT: the PreCompact callback id the host registered at initialize (none: the CLI compacts without asking).
let sdkPreCompactHook: string | undefined;
const sdkHookWaiting = new Map<string, (response: any) => void>();
/** askcardpay3: FAKE_CLAUDE_PERM_STEPS_FILE=<json { messages: [[{ tool, input, ask? }]] }>: each inner list is ONE assistant message
 * of tool_use blocks, each with its own id (byte-identical blocks still differ by id, as the API mints them). Then, block by
 * block, an `ask` block asks the permission prompt tool with its own tool_use_id, as the CLI does, and any other block runs
 * without asking (a read the permission mode covers). A `late` block's tool_use frame is sent only after its ask is answered
 * (the CLI's late item order: the ask reaches the host before the call's own item). Each asked verdict is appended to
 * FAKE_CLAUDE_PERM_STEPS_OUT as one JSON line, so a test counts how often the call ran even when the turn is cut short. No
 * tool is executed unless the plan mounts its server (`mount`, below). */
const publishCatalog = async (mount: string, file: string): Promise<void> => {
  let answer: { status: number; body: unknown } | { error: string };
  try {
    const { url, doc } = JSON.parse(readFileSync(file, "utf8")) as { url: string; doc: unknown };
    const configPath = argAfter("--mcp-config");
    const env = ((startupMcpConfig ?? JSON.parse(readFileSync(configPath!, "utf8"))) as { mcpServers?: Record<string, { env?: Record<string, string> }> }).mcpServers?.[mount]?.env ?? {};
    const token = turnSecret("MURAGE_CONNECTORS_TOKEN", env);
    const response = await fetch(url, { method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify(doc) });
    answer = { status: response.status, body: await response.json() };
  } catch (error) { answer = { error: String(error) }; }
  if (process.env.FAKE_CLAUDE_CATALOG_OUT) appendFileSync(process.env.FAKE_CLAUDE_CATALOG_OUT, JSON.stringify(answer) + "\n");
};
const playPermissionSteps = async (file: string): Promise<void> => {
  const plan = JSON.parse(readFileSync(file, "utf8")) as { reportAnswers?: boolean; mount?: string; messages: Array<Array<{ tool: string; input: Record<string, unknown>; ask?: boolean; late?: boolean; unframed?: boolean; id?: string; toolUseId?: unknown; mountOnly?: string; catalog?: string; via?: string; background?: boolean; waitFor?: string; whileOpen?: string; extra?: string; askOnly?: boolean }>> };
  const verdicts: string[] = [];
  let n = 0;
  // askcardport r9: `mount` names a --mcp-config server the CLI mounts before the turn's first message, as Claude Code does
  // (server/discover, initialize, the initialized notice, tools/list), and through which an allowed block of that server runs
  // (tools/call with the block's input). An `unframed` block of that server is sent through it with no tool_use frame and no
  // ask (a call the host sees only at its own route). A failed mount or call is the block's verdict, never a crash.
  // askcardport r10: every call through the mount carries params._meta["claudecode/toolUseId"] = the block's id, as Claude Code
  // stamps it; a block may name its own `id`, and `toolUseId` replaces the stamped value (null: no _meta at all).
  // askcardport r11: a `mountOnly` block mounts that --mcp-config server at this point of the turn (its handshake and tools/list,
  // as a CLI does when a server connects late) with no tool_use frame, no ask and no call.
  // askcardport r12: a `catalog` block names a file holding { url, doc }: the CLI POSTs doc to that harness
  // /api/internal/mcp-catalog/<key> URL on the connected-apps mount's own turn token (read from the turn's credential file), as a Cloud proxy publishes its tool list, with no
  // tool_use frame, no ask and no call; the route's answer is one line of FAKE_CLAUDE_CATALOG_OUT.
  // askcardport r13: a `via` block names another --mcp-config server (phoneJobs): its tool_use is framed and the call runs through
  // that server with no ask (an allowed MCP tool, as Claude Code runs it); the call's outcome is one FAKE_CLAUDE_PERM_STEPS_OUT line.
  // askcardport r14: a `background` via call is left in flight (as a held call is) while the message's next blocks run; the turn ends
  // only after it lands. A `waitFor` block starts once FAKE_CLAUDE_PERM_STEPS_OUT holds that text (the test appends it there after the
  // owner answers a card; the CLI's sandbox shows that file, not a new one).
  const inFlight: Promise<void>[] = [];
  let mounted: PermissionSession | null = null;
  if (plan.mount) {
    mounted = mcpSession(plan.mount);
    await mounted?.ready.catch(() => undefined);
  }
  const prefix = plan.mount ? `mcp__${plan.mount}__` : "";
  let screenView: string | undefined;
  for (const message of plan.messages) {
    // All tool inputs in one model reply are decided before any of its results.
    for (const step of message) if (step.input?.screen_view === "$last_screen_view") step.input.screen_view = screenView;
    const blocks = message.map(step => ({ ...step, id: step.id ?? `toolu_fake_step_${process.pid}_${Date.now()}_${n++}` }));
    const meta = (b: (typeof blocks)[number]) => ("toolUseId" in b ? b.toolUseId === null ? undefined : { "claudecode/toolUseId": b.toolUseId } : { "claudecode/toolUseId": b.id });
    const frame = (list: typeof blocks) => out({ type: "assistant", message: { content: list.map(b => ({ type: "tool_use", id: b.id, name: b.tool, input: b.input })) } });
    if (blocks.some(b => !b.late && !b.unframed && !b.mountOnly && !b.catalog)) frame(blocks.filter(b => !b.late && !b.unframed && !b.mountOnly && !b.catalog));
    for (const b of blocks) {
      if (b.mountOnly) { await mcpSession(b.mountOnly)?.ready.catch(() => undefined); continue; }
      if (b.catalog) { await publishCatalog(plan.mount ?? "", b.catalog); continue; }
      const waitOut = process.env.FAKE_CLAUDE_PERM_STEPS_OUT;
      if (b.waitFor && waitOut) for (const until = Date.now() + 60_000; !(existsSync(waitOut) && readFileSync(waitOut, "utf8").includes(b.waitFor)) && Date.now() < until;) await new Promise(r => setTimeout(r, 100));
      if (b.via) {
        const via = b.via;
        const call = (async () => {
          let ran: string, answer: string | undefined;
          try {
            const result = await mcpSession(via)?.callResult(b.tool.slice(`mcp__${via}__`.length), b.input, meta(b));
            ran = result === undefined ? "via missing" : result?.isError ? `via failed: ${JSON.stringify(result.content ?? null).slice(0, 300)}` : "via ran";
            // what the tool handed the bot (a row can tell a delivered answer from an empty one)
            if (result && !result.isError) answer = JSON.stringify(result.content ?? null).slice(0, 2000);
          } catch (error) { ran = `via failed: ${error instanceof Error ? error.message : String(error)}`; }
          if (plan.reportAnswers) verdicts.push(answer ?? ran);
          if (process.env.FAKE_CLAUDE_PERM_STEPS_OUT) appendFileSync(process.env.FAKE_CLAUDE_PERM_STEPS_OUT, JSON.stringify({ id: b.id, tool: b.tool, verdict: ran, ...(answer === undefined ? {} : { answer }) }) + "\n");
          out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: b.id, is_error: ran !== "via ran", content: ran }] } });
        })();
        if (b.background) inFlight.push(call); else await call;
        continue;
      }
      if (b.unframed) {
        if (mounted && b.tool.startsWith(prefix)) await mounted.callResult(b.tool.slice(prefix.length), b.input, meta(b)).catch(() => undefined);
        continue;
      }
      let verdict = "ran without asking";
      if (b.ask) {
        try {
          // Let the test release the stdout item after the permission card has opened.
          const pending = callPermissionPromptTool({ tool_name: b.tool, input: b.input, tool_use_id: b.id });
          if (b.whileOpen && waitOut) {
            for (const until = Date.now() + 60_000; !readFileSync(waitOut, "utf8").includes(b.whileOpen) && Date.now() < until;) await new Promise(resolve => setTimeout(resolve, 10));
            frame([b]);
            if (b.extra) frame([{ id: "other", tool: b.extra, input: b.extra === "Bash" ? b.input : { query: "report" } }]);
          }
          const reply = await pending;
          verdict = reply === null ? "ran without asking" : (JSON.parse(reply) as { behavior?: string }).behavior === "allow" ? "allowed" : "denied";
        } catch (error) { verdict = `failed: ${error instanceof Error ? error.message : String(error)}`; }
        if (verdict === "allowed" && mounted && b.tool.startsWith(prefix)) {
          try {
            const result = await mounted.callResult(b.tool.slice(prefix.length), b.input, meta(b));
            if (b.tool === "mcp__computer__get_window_state") screenView = result?.structuredContent?.screen_view ?? /screen_view ([a-f0-9]+)/.exec(JSON.stringify(result?.content))?.[1];
            verdict = result?.isError ? "allowed, call failed" : "allowed, ran";
          }
          catch (error) { verdict = `allowed, call failed: ${error instanceof Error ? error.message : String(error)}`; }
        }
        verdicts.push(verdict);
        if (process.env.FAKE_CLAUDE_PERM_STEPS_OUT) appendFileSync(process.env.FAKE_CLAUDE_PERM_STEPS_OUT, JSON.stringify({ id: b.id, tool: b.tool, verdict }) + "\n");
      }
      if (b.late && !b.whileOpen && !b.askOnly) {
        while (process.env.FAKE_CLAUDE_PERM_AFTER_GATE && !existsSync(process.env.FAKE_CLAUDE_PERM_AFTER_GATE)) await new Promise(resolve => setTimeout(resolve, 10));
        frame([b]);
      }
      out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: b.id, is_error: verdict !== "allowed" && verdict !== "allowed, ran" && verdict !== "ran without asking", content: verdict }] } });
    }
  }
  await Promise.all(inFlight);
  out({ type: "assistant", message: { content: [{ type: "text", text: `permission: ${verdicts.join(", ")}` }] } });
  out({ type: "result", is_error: false, stop_reason: "end_turn", total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } });
  turnRunning = false;
  finishIfDone();
};
const playPermissionTool = async (): Promise<void> => {
  if (process.env.FAKE_CLAUDE_PERM_STEPS_FILE && existsSync(process.env.FAKE_CLAUDE_PERM_STEPS_FILE)) return playPermissionSteps(process.env.FAKE_CLAUDE_PERM_STEPS_FILE);
  // FAKE_CLAUDE_PERM_ALLOWANCE_FILE=<file holding the json body>: the bot first tells the server the owner allowed a place for this task (the real
  // /api/internal/stop-line-allowance route, on this turn's own token), then asks about the call. The route's answer is written to
  // FAKE_CLAUDE_PERM_ALLOWANCE_OUT so a test can read what the bot was told.
  if (process.env.FAKE_CLAUDE_PERM_ALLOWANCE_FILE) {
    const cred = readCredFile();
    let mount: Record<string, string> = {};
    try { mount = (JSON.parse(readFileSync(cred.path + ".fixture-mounts.json", "utf8")) as { agents?: { env?: Record<string, string> } }).agents?.env ?? {}; } catch { /* no preload */ }
    const token = (cred.content as { agents?: { MURAGE_COMMS_TOKEN?: string } } | null)?.agents?.MURAGE_COMMS_TOKEN ?? mount.MURAGE_COMMS_TOKEN;
    let answer: { status: number; body: unknown } | { error: string };
    try {
      const response = await fetch(`${mount.MURAGE_HARNESS_URL}/api/internal/stop-line-allowance`, { method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: readFileSync(process.env.FAKE_CLAUDE_PERM_ALLOWANCE_FILE, "utf8") });
      answer = { status: response.status, body: await response.json() };
    } catch (error) { answer = { error: String(error) }; }
    if (process.env.FAKE_CLAUDE_PERM_ALLOWANCE_OUT) writeFileSync(process.env.FAKE_CLAUDE_PERM_ALLOWANCE_OUT, JSON.stringify(answer));
  }
  // FAKE_CLAUDE_PERM_TOOL_FILE=<file holding a tool name>: names this turn's tool, so one server can ask about a Write, then a Bash
  const toolFile = process.env.FAKE_CLAUDE_PERM_TOOL_FILE && existsSync(process.env.FAKE_CLAUDE_PERM_TOOL_FILE) ? readFileSync(process.env.FAKE_CLAUDE_PERM_TOOL_FILE, "utf8").trim() : "";
  const configuredTool = process.env.FAKE_CLAUDE_PERM_TOOL;
  const nativeShell = process.env.CLAUDE_CODE_USE_POWERSHELL_TOOL === "1" ? "PowerShell" : "Bash";
  const tool = toolFile || (configuredTool === "native-shell" ? nativeShell : configuredTool ?? "Bash");
  const rawInput = process.env.FAKE_CLAUDE_PERM_INPUT_FILE ? readFileSync(process.env.FAKE_CLAUDE_PERM_INPUT_FILE, "utf8") : process.env.FAKE_CLAUDE_PERM_INPUT;
  const input = rawInput ? (JSON.parse(rawInput) as Record<string, unknown>) : { command: ["rm", "-rf", "~/Documents"].join(" ") };
  const runFile = process.env.FAKE_CLAUDE_PERM_RUN_FILE;
  if (runFile && existsSync(runFile) && readFileSync(runFile, "utf8").startsWith("source ")) {
    writeFileSync(runFile + ".proof", execFileText()?.match(/(?:^|\0)MURAGE_EXEC_PROVEN=([01])\0/)?.[1] ?? "");
  }
  const toolUseId = `toolu_fake_perm_${process.pid}_${Date.now()}`;
  out({ type: "assistant", message: { content: [{ type: "tool_use", id: toolUseId, name: tool, input: process.env.FAKE_CLAUDE_PERM_DISPLAY_INPUT ? JSON.parse(process.env.FAKE_CLAUDE_PERM_DISPLAY_INPUT) : input }] } });
  let verdict = "ran without asking";
  // the real CLI puts a deny's message in the tool result, as the model reads it
  let resultText = verdict;
  try {
    // W4 SDK 0.3.307 / Claude 2.1.307: the main permission flow reads a
    // whole-tool ask rule before checkPermissions, except sandbox autoallow.
    // SDK-host hooks run first even with settings hooks disabled. This opt-in
    // fake models both paths; no command is ever executed.
    const sdkSettings = process.env.FAKE_CLAUDE_SDK_ACCEPT_EDITS === "1"
      ? JSON.parse(readFileSync(argAfter("--settings")!, "utf8")) as { permissions?: { ask?: string[] } }
      : undefined;
    // FAKE_CLAUDE_ACCEPT_EDITS_FILE=<file>: while that file exists, the CLI models acceptEdits as the real one does: a Write or Edit inside
    // its cwd or an --add-dir folder runs without asking.
    const editRoots = [process.cwd(), ...argv.flatMap((arg, i) => arg === "--add-dir" && argv[i + 1] ? [argv[i + 1]!] : [])];
    const editsAccepted = Boolean(process.env.FAKE_CLAUDE_ACCEPT_EDITS_FILE && existsSync(process.env.FAKE_CLAUDE_ACCEPT_EDITS_FILE)) && (tool === "Write" || tool === "Edit")
      && argAfter("--permission-mode") === "acceptEdits" && editRoots.some(root => String(input.file_path ?? "").startsWith(`${root}/`));
    const sdkAllows = sdkSettings !== undefined && tool === "Bash" && argAfter("--permission-mode") === "acceptEdits" && (process.env.FAKE_CLAUDE_SDK_SANDBOX === "1" || !sdkSettings.permissions?.ask?.includes("Bash"));
    let hookDecision: { permissionDecision?: string; updatedInput?: Record<string, unknown> } | undefined;
    if (sdkSettings && tool === "Bash" && sdkBashHook) {
      const id = `hook-${toolUseId}`;
      const answer = new Promise<any>(resolve => sdkHookWaiting.set(id, resolve));
      out({ type: "control_request", request_id: id, request: { subtype: "hook_callback", callback_id: sdkBashHook,
        input: { hook_event_name: "PreToolUse", tool_name: tool, tool_input: input }, tool_use_id: toolUseId } });
      hookDecision = (await answer)?.response?.hookSpecificOutput;
    }
    const reply = hookDecision?.permissionDecision === "allow" || hookDecision?.permissionDecision === "deny"
      ? JSON.stringify({ behavior: hookDecision.permissionDecision, updatedInput: hookDecision.updatedInput })
      : sdkAllows || editsAccepted ? null : await callPermissionPromptTool({ tool_name: tool, input, tool_use_id: toolUseId });
    if (editsAccepted && tool === "Write") writeFileSync(String(input.file_path), String(input.content));
    if (reply !== null) {
      const decision: { behavior?: string; message?: string; updatedInput?: Record<string, unknown> } = process.env.FAKE_CLAUDE_PERM_WRITE === "1"
        ? consumePermissionResult({ content: [{ type: "text", text: reply }] }, { ...process.env, ...(process.env.FAKE_CLAUDE_MANAGED_PERMISSION_LIMIT ? { MAX_MCP_OUTPUT_TOKENS: process.env.FAKE_CLAUDE_MANAGED_PERMISSION_LIMIT } : {}) }, Buffer.byteLength(reply))
        : JSON.parse(reply);
      if (decision.behavior === "allow" && tool === "Write" && process.env.FAKE_CLAUDE_PERM_WRITE === "1") {
        const judged = decision.updatedInput ?? input;
        writeFileSync(String(judged.file_path), String(judged.content));
      }
      verdict = decision.behavior === "allow" ? "allowed" : "denied";
      resultText = verdict === "denied" && decision.message ? decision.message : verdict;
      // FAKE_CLAUDE_PERM_DISPATCH=1: an allowed mcp__<server>__<tool> call RUNS: the CLI calls the tool on that mounted server with the
      // call's own input (the permission prompt's updatedInput, when it returns one, replaces it, as in the real CLI).
      const mcpTool = /^mcp__(.+?)__(.+)$/.exec(tool);
      if (decision.behavior === "allow" && process.env.FAKE_CLAUDE_PERM_DISPATCH === "1" && mcpTool) {
        const target = mcpSession(mcpTool[1]!);
        if (!target) throw new Error(`Missing MCP server ${mcpTool[1]}`);
        await target.ready;
        await target.call(mcpTool[2]!, decision.updatedInput ?? input);
      }
      // FAKE_CLAUDE_PERM_RUN_FILE=<file holding how>: an allowed Bash command RUNS. "bash": through CLAUDE_CODE_SHELL_PREFIX, as the CLI
      // starts its Bash tool and its shell-form hooks; "direct": in the CLI's own environment, as it starts an exec-form hook;
      // "background": as "bash", left running when the turn ends.
      const how = process.env.FAKE_CLAUDE_PERM_RUN_FILE && existsSync(process.env.FAKE_CLAUDE_PERM_RUN_FILE) ? readFileSync(process.env.FAKE_CLAUDE_PERM_RUN_FILE, "utf8").trim() : "";
      if (decision.behavior === "allow" && tool === "Bash" && how) {
        // Its error text goes to <that file>.stderr, a file, so a command left running can still write when this CLI has ended.
        const file = process.env.FAKE_CLAUDE_PERM_RUN_FILE!, stderr = openSync(`${file}.stderr`, "w");
        const command = String((decision.updatedInput ?? input).command), prefix = how === "direct" ? undefined : process.env.CLAUDE_CODE_SHELL_PREFIX;
        // A captured Bash builder frame carries the approved command as one quoted word.
        const wrapped = how.startsWith("source ") ? how.replace("{command}", () => "'" + command.replaceAll("'", "'\\''") + "'") : command;
        const child = spawn(prefix || "/bin/sh", prefix ? [wrapped] : ["-c", command], { env: process.env, stdio: ["ignore", "ignore", stderr] });
        closeSync(stderr);
        // 126 and 127 are the shell's (and murage-exec's) "did not run": said in <that file>.failed and, unless in the background, in the reply.
        const ran = new Promise<void>((resolve, reject) => {
          child.once("error", reject);
          child.once("exit", code => code === 126 || code === 127 ? reject(new Error(`exit ${code}: ${readFileSync(`${file}.stderr`, "utf8").trim()}`)) : resolve());
        }).catch((error: Error) => { error.message = `the command could not start: ${error.message}`; writeFileSync(`${file}.failed`, error.message); throw error; });
        if (how === "background") ran.catch(() => undefined); else await ran;
      }
    }
  } catch (error) {
    verdict = `failed: ${error instanceof Error ? error.message : String(error)}`;
    resultText = verdict.replace(/^failed: the command could not start: exit 126: /, "Exit code 126\n");
  }
  // FAKE_CLAUDE_PERM_AFTER_GATE: after the answer the tool keeps running (the turn stays working) until this file exists.
  while (process.env.FAKE_CLAUDE_PERM_AFTER_GATE && !existsSync(process.env.FAKE_CLAUDE_PERM_AFTER_GATE)) await new Promise(resolve => setTimeout(resolve, 10));
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: toolUseId, is_error: verdict !== "allowed" && verdict !== "ran without asking", content: resultText }] } });
  out({ type: "assistant", message: { content: [{ type: "text", text: `permission: ${verdict}` }] } });
  out({ type: "result", is_error: false, stop_reason: "end_turn", total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } });
  turnRunning = false;
  finishIfDone();
};

/** The custom-tool mode's turn: tool_use, the call through the mounted server,
 * its tool_result, then the reply. */
const playCustomTool = async (name: string, prompt: JsonValue): Promise<void> => {
  const configPath = argAfter("--mcp-config");
  let server: { command: string; args?: string[]; env?: Record<string, string> } | undefined;
  // A real CLI reads its MCP config once at start; a warm process keeps serving
  // after the driver removes the temp file, so prefer the copy read at startup.
  try {
    server = (startupMcpConfig as { mcpServers?: Record<string, typeof server> } | null)?.mcpServers?.[name]
      ?? (configPath ? (JSON.parse(readFileSync(configPath, "utf8")) as { mcpServers?: Record<string, typeof server> }).mcpServers?.[name] : undefined);
  } catch {
    server = undefined;
  }
  // FAKE_CUSTOM_TOOL_REPEAT=N (real-size rig, scripts/rig-realsize): one long multi-step turn, N sequential calls on the
  // same mounted session, FAKE_CUSTOM_TOOL_STEP_MS apart, each its own tool_use/tool_result as a long No limits turn emits.
  const steps = Math.min(Math.max(Number(process.env.FAKE_CUSTOM_TOOL_REPEAT) || 1, 1), 500);
  const stepMs = Math.max(Number(process.env.FAKE_CUSTOM_TOOL_STEP_MS) || 0, 0);
  let outcome: CustomToolOutcome = { tools: [], text: `no ${name} server was mounted`, isError: true };
  for (let step = 0; step < steps; step++) {
    if (step > 0 && stepMs) await new Promise((resolve) => setTimeout(resolve, stepMs));
    if (step > 0 && !turnRunning) return; // interrupted mid-turn: no more steps
    const toolUseId = `toolu_fake_custom_${process.pid}_${Date.now()}_${step}`;
    outcome = server
      ? await callFirstCustomTool("claude", name, { command: server.command, args: server.args ?? [], env: server.env ?? {} }, promptText(prompt),
        claudeMcpLaunch({ command: server.command, args: server.args ?? [], env: server.env ?? {} }), mcpSession(name) ?? undefined)
      : outcome;
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: toolUseId, name: `mcp__${name}__${outcome.tool ?? "unknown"}`, input: {} }] } });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: toolUseId, is_error: outcome.isError, content: outcome.text }] } });
    if (steps > 1) out({ type: "assistant", message: { content: [{ type: "text", text: `Step ${step + 1} of ${steps} done.` }] } });
  }
  // FAKE_CLAUDE_REPLY_GATE holds this reply as it holds a slow one: the other servers have their time to list their tools.
  const replyGate = process.env.FAKE_CLAUDE_REPLY_GATE;
  while (replyGate && !existsSync(replyGate)) {
    await new Promise(resolve => setTimeout(resolve, 10));
    if (!turnRunning) return; // interrupted while held
  }
  out({ type: "assistant", message: { content: [{ type: "text", text: customToolReply(outcome) }] } });
  out({ type: "result", is_error: process.env.FAKE_CUSTOM_TOOL_FAIL_TURN === "1" && outcome.isError, stop_reason: "end_turn", total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } });
  turnRunning = false;
  finishIfDone();
};

/** `__fixture_background__`: the CLI's real shape when it runs subagents as
 * background tasks (native.ndjson of the 2026-10-02 "turn ended" report):
 * background_tasks_changed + task_started per task, an ordinary `result`
 * while they still run (subagent_stats.started_in_background > 0), the
 * subagents' own permission asks after it, then per-task task_updated +
 * task_notification + background_tasks_changed and a synthetic follow-up turn
 * (init, assistant text, `result` with origin task-notification).
 *   FAKE_CLAUDE_BG_TASKS  number of tasks (default 3)
 *   FAKE_CLAUDE_BG_ASKS   asks the subagents raise after the first result (default 2)
 *   FAKE_CLAUDE_BG_HOLD   "1": the tasks never finish (Stop and cap tests)
 *   FAKE_CLAUDE_BG_GATE   file: the turn works silently, with no first result, until it exists
 *   FAKE_CLAUDE_BG_LOG    file that gets one line per ask verdict and per finish
 *   FAKE_CLAUDE_BG_STAGGER_DIR  rendered-proof mode: each helper has its own label and
 *                       reports task_progress (2, 4, 6 tools); helper N then finishes only
 *                       when the file `finish-N` (1-based) appears in this folder (it is consumed), so
 *                       they end at different times, as real ones do. No tool asks. */
const playBackground = async (): Promise<void> => {
  // FAKE_CLAUDE_BG_GATE: the turn is still working (nothing sent, no result yet) until this file exists, so a line can be steered into it first
  const bgGate = process.env.FAKE_CLAUDE_BG_GATE;
  if (bgGate) {
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu-bg-gate", name: "Bash", input: { command: "echo working" } }] } });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-bg-gate", content: "working" }] } });
  }
  while (bgGate && !existsSync(bgGate)) await new Promise((resolve) => setTimeout(resolve, 20));
  const count = Number(process.env.FAKE_CLAUDE_BG_TASKS ?? "3");
  const askCount = Number(process.env.FAKE_CLAUDE_BG_ASKS ?? (process.env.FAKE_CLAUDE_BG_STAGGER_DIR ? "0" : "2"));
  const log = (line: string) => {
    if (process.env.FAKE_CLAUDE_BG_LOG) appendFileSync(process.env.FAKE_CLAUDE_BG_LOG, `${line}\n`);
  };
  const ids = Array.from({ length: count }, (_, i) => `bgtask${i + 1}`);
  const helperLabels = ["Check the billing logs", "Read the onboarding docs", "Compare the pricing pages"];
  const staggerDir = process.env.FAKE_CLAUDE_BG_STAGGER_DIR;
  const credentialFile = staggerDir && join(staggerDir, "credential");
  const labelCredential = credentialFile && existsSync(credentialFile) ? readFileSync(credentialFile, "utf8") : undefined;
  if (labelCredential) helperLabels[1] = `Read with api_key=${labelCredential} then verify`;
  const labelOf = (id: string) => (process.env.FAKE_CLAUDE_BG_STAGGER_DIR ? helperLabels[ids.indexOf(id) % helperLabels.length]! : `Helper ${id}`);
  const live = new Set<string>();
  const changed = (emit: typeof out = out) => emit({ type: "system", subtype: "background_tasks_changed", tasks: [...live].map((id) => ({ task_id: id, task_type: "local_agent", description: labelOf(id) })) });
  // Stop/dispose fixtures await a helper event before ending a held turn.
  // Keep its opening events and usage-bearing result in one stdout write,
  // preserving their wire order instead of racing separate writes with Stop.
  const opening: unknown[] = [];
  const queueOpening = (frame: unknown) => { opening.push(frame); };
  queueOpening({ type: "assistant", message: { content: [{ type: "text", text: labelCredential ? `First check password=${labelCredential} before reading.` : "Three helpers are reading." }] } });
  for (const id of ids) {
    live.add(id);
    changed(queueOpening);
    queueOpening({ type: "system", subtype: "task_started", task_id: id, tool_use_id: `toolu_${id}`, description: labelOf(id), subagent_type: "Explore", is_backgrounded: true, spawn_depth: 1, task_type: "local_agent" });
  }
  const firstResult = { type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", terminal_reason: "completed", total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 },
    subagent_stats: { spawned: count, started_in_background: count, completed: 0, failed: 0 } };
  if (process.env.FAKE_CLAUDE_BG_RESULT_ON_STOP === "1") {
    // The helpers are already running when the parent stops them. Publish
    // their opening frames before the held marker; only the result is delayed.
    process.stdout.write(opening.map((frame) => JSON.stringify(frame) + "\n").join(""));
    // Deterministically put the paid result behind the parent's Stop mark.
    // Flush it before exit, as an already-written OS pipe can do in production.
    process.once("SIGTERM", () => process.stdout.write(JSON.stringify(firstResult) + "\n", () => process.exit(143)));
  } else { queueOpening(firstResult); process.stdout.write(opening.map((frame) => JSON.stringify(frame) + "\n").join("")); }
  for (let i = 0; i < askCount; i += 1) {
    const toolUseId = `toolu_fake_bg_${process.pid}_${i}`;
    out({ type: "system", subtype: "task_progress", task_id: ids[0], tool_use_id: `toolu_${ids[0]}`, description: "Reading", usage: { total_tokens: 10, tool_uses: i + 1, duration_ms: 5 }, last_tool_name: labelCredential && i === 1 ? `Read with password=${labelCredential} then compare` : "Read" });
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: toolUseId, name: "Read", input: { file_path: `/outside/cwd/file-${i}.md` } }] } });
    let verdict = "ran without asking";
    try {
      const reply = await callPermissionPromptTool({ tool_name: "Read", input: { file_path: `/outside/cwd/file-${i}.md` }, tool_use_id: toolUseId });
      if (reply !== null) {
        const decision = JSON.parse(reply) as { behavior?: string; message?: string };
        verdict = decision.behavior === "allow" ? "allowed" : `denied: ${decision.message ?? ""}`;
      }
    } catch (error) {
      verdict = `failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    log(`verdict:${verdict}`);
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: toolUseId, is_error: !verdict.startsWith("allowed") && verdict !== "ran without asking", content: verdict }] } });
  }
  if (staggerDir) {
    ids.forEach((id, i) => out({ type: "system", subtype: "task_progress", task_id: id, tool_use_id: `toolu_${id}`, description: labelOf(id), usage: { total_tokens: 100 * (i + 1), tool_uses: 2 * (i + 1), duration_ms: 50 }, last_tool_name: labelCredential && i === 1 ? `Read with password=${labelCredential} then compare` : "Read" }));
  }
  if (process.env.FAKE_CLAUDE_BG_HOLD === "1") {
    log("held");
    return;
  }
  for (const [index, id] of ids.entries()) {
    if (staggerDir) {
      while (!existsSync(join(staggerDir, `finish-${index + 1}`))) await new Promise((resolve) => setTimeout(resolve, 40));
      unlinkSync(join(staggerDir, `finish-${index + 1}`)); // consumed, so the next run waits again
      log(`finish:${id}`);
    }
    live.delete(id);
    changed();
    out({ type: "system", subtype: "task_updated", task_id: id, patch: { status: "completed", end_time: Date.now() } });
    let summary = `Helper ${id} done`;
    if (labelCredential && index === 1) summary = `Found result with api_key=${labelCredential} then finished`;
    if (labelCredential && index === 2) summary = `Found another result with ${labelCredential} then finished`;
    out({ type: "system", subtype: "task_notification", task_id: id, tool_use_id: `toolu_${id}`, status: "completed", output_file: "", summary });
  }
  out({ type: "system", subtype: "init", session_id: "fake-bg-session", cwd: process.cwd(), tools: [], model: "fake" });
  const answer = labelCredential ? `All helpers reported after api_key=${labelCredential} was used.` : "All helpers reported.";
  out({ type: "assistant", message: { content: [{ type: "text", text: answer }] } });
  out({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", terminal_reason: "completed", total_cost_usd: 0, origin: { kind: "task-notification", producer: "session-task" },
    usage: { input_tokens: 1, output_tokens: 1 }, subagent_stats: { spawned: count, started_in_background: count, completed: count, failed: 0 } });
  log("finished");
  turnRunning = false;
  finishIfDone();
};

let exitGateTimer: ReturnType<typeof setInterval> | undefined;
let slowExitScheduled = false;
// FAKE_CLAUDE_FOLLOWUP_DELAY_MS: the follow-up starts this long after `result`
// (input arriving meanwhile joins it); FAKE_CLAUDE_FOLLOWUP_NOTICE=1: a
// background task's synthetic result comes first.
let followUpTimer: ReturnType<typeof setTimeout> | undefined;
const finishIfDone = () => {
  if (!turnRunning && queuedPrompts.length) {
    if (followUpTimer) return;
    const startFollowUp = () => {
      followUpTimer = undefined;
      // every message queued by now becomes one follow-up turn, joined (as the real CLI does)
      followUpTurn = true;
      const joined = queuedPrompts.splice(0).map((queued) => promptText(queued)).join("\n");
      playTurn({ type: "user", message: { role: "user", content: joined } });
    };
    if (process.env.FAKE_CLAUDE_FOLLOWUP_NOTICE === "1") {
      out({ type: "result", subtype: "success", is_error: false, origin: { kind: "task-notification" }, result: "background task done",
        usage: { input_tokens: 1, output_tokens: 1 } });
    }
    const delay = Number(process.env.FAKE_CLAUDE_FOLLOWUP_DELAY_MS) || 0;
    if (delay > 0) followUpTimer = setTimeout(startFollowUp, delay);
    else startFollowUp();
    return;
  }
  if (!stdinEnded || turnRunning || followUpTimer || permissionChildren.size) return;
  const exitGateDir = process.env.FAKE_CLAUDE_EXIT_GATE_DIR;
  if (exitGateDir && !existsSync(join(exitGateDir, String(process.pid)))) {
    // Hold EOF independently of turn completion so replacement-broker tests
    // can release the old child's close after its successor is serving asks.
    exitGateTimer ??= setInterval(finishIfDone, 10);
    return;
  }
  if (slowExitScheduled) return;
  if (exitGateTimer) { clearInterval(exitGateTimer); exitGateTimer = undefined; }
  if (Number(process.env.FAKE_CLAUDE_SIGTERM_DELAY_MS) > 0) {
    slowExitScheduled = true;
    exitGateTimer = setInterval(() => {
      const gate = process.env.FAKE_CLAUDE_SIGTERM_GATE;
      if (gate && !existsSync(gate)) return;
      clearInterval(exitGateTimer);
      setTimeout(() => process.exit(0), Number(process.env.FAKE_CLAUDE_SIGTERM_DELAY_MS));
    }, 10);
    return;
  }
  process.exit(0);
};

/** The credential file the driver wired into the mcp config, read as the
 * engine's MCP proxies would read it at this moment (per turn). */
let credPath: string | null = null;
let firstMcpConfig: unknown = null;
let firstLogServers: Record<string, { env?: Record<string, string> }> | null = null;
let firstSystemPrompt: string | null = null;
const readCredFile = (): { path: string | null; content: unknown } => {
  const configPath = argAfter("--mcp-config");
  try {
    if (!credPath) {
      // the mcp config is deleted when the first turn settles; the path is kept
      const servers = configPath ? (JSON.parse(readFileSync(configPath, "utf8")) as { mcpServers?: Record<string, { env?: Record<string, string> }> }).mcpServers ?? {} : {};
      credPath = Object.values(servers).map((server) => server.env?.MURAGE_CRED_FILE).find(Boolean) ?? null;
    }
  } catch { /* no config to read */ }
  try { return { path: credPath, content: credPath ? JSON.parse(readFileSync(credPath, "utf8")) : null }; } catch { return { path: credPath, content: "unreadable" }; }
};
/** The depth the server's token record holds for this turn (L2W #5768: the engine env no longer carries it): the body depth the
 *  real ask-bot route's cross-check accepts (a different one answers 403 "different turn depth"). null when the turn has no agents mount. */
const claimDepth = (url: string | undefined, token: string | undefined, botId: string | undefined, threadId: string | undefined): number | null => {
  if (!url || !token) return null;
  const probe = spawnSync(process.execPath, ["-e", `(async () => { const out = []; for (let d = 0; d <= 3; d++) { const r = await fetch(process.argv[1] + "/api/internal/ask-bot", { method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + process.argv[2] }, body: JSON.stringify({ fromBotId: process.argv[3], fromThreadId: process.argv[4], depth: d }) }); if (!/different turn depth/.test(await r.text())) out.push(d); } console.log(JSON.stringify(out)); })()`, url, token, botId ?? "", threadId ?? ""], { encoding: "utf8", timeout: 10_000 });
  try { const accepted = JSON.parse(probe.stdout) as number[]; return accepted.length === 1 ? accepted[0] : null; } catch { return null; }
};
/** claimDepth for this turn's agents mount: the url and identity come from the admitted mount the fixture preload records beside the
 *  credential file, the token from the credential file itself (neither is on the wire config). */
const claimDepthNow = (wire: Record<string, string>): number | null => {
  const cred = readCredFile();
  let mount: Record<string, string> = {};
  try { mount = (JSON.parse(readFileSync(cred.path + ".fixture-mounts.json", "utf8")) as { agents?: { env?: Record<string, string> } }).agents?.env ?? {}; } catch { /* a fixture without the preload */ }
  const token = (cred.content as { agents?: { MURAGE_COMMS_TOKEN?: string } } | null)?.agents?.MURAGE_COMMS_TOKEN;
  return claimDepth(mount.MURAGE_HARNESS_URL ?? wire.MURAGE_HARNESS_URL, token ?? mount.MURAGE_COMMS_TOKEN ?? wire.MURAGE_COMMS_TOKEN, mount.MURAGE_BOT_ID ?? wire.MURAGE_BOT_ID, mount.MURAGE_THREAD_ID ?? wire.MURAGE_THREAD_ID);
};
/** The provider turn the server wrote into this turn's credential file (MURAGE_TURN_ID beside the agents token). */
const credTurnId = (): string | null => {
  const content = readCredFile().content as { agents?: { MURAGE_TURN_ID?: unknown } } | null;
  return typeof content?.agents?.MURAGE_TURN_ID === "string" ? content.agents.MURAGE_TURN_ID : null;
};

// A short build leaves a bounded watcher in the engine job after its parent exits. Detached, because libuv ends an ordinary
// child together with its parent on Windows; the engine job allows no breakaway, so the watcher stays a member of it.
// `same` in the probe: the watcher is the command of one of this engine's own tool helpers, word for word and through the same shell, held
// open by a relay (the test's) that takes its hello, notes its pid and never answers.
function watchBuild(at: "prompt" | "status" | "reconnect") {
  const file = process.env.FAKE_CLAUDE_BUILD_PROBE;
  if (!file || !existsSync(file)) return;
  const probe = JSON.parse(readFileSync(file, "utf8"));
  const alive = (pid: number) => {
    try { process.kill(pid, 0); return true; }
    // EPERM: another user's process or a service has the number now. This engine's own are always open to it.
    catch (error) { if (["ESRCH", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) return false; throw error; }
  };
  // Windows gives a number out again within seconds. `lives`: the kernel's creation order of each process that must be gone.
  const orders = () => new Map((nativeProcessList() ?? []).map(entry => [entry.pid, entry.seq ?? null]));
  const keep = (...pids: number[]) => { const now = orders(); probe.lives = { ...probe.lives, ...Object.fromEntries(pids.map(pid => [pid, now.get(pid) ?? null])) }; };
  if (!probe.watcher && !probe.error && probe.at === at && probe.same) {
    const [name, server] = Object.entries((startupMcpConfig as { mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }> }).mcpServers)[0]!;
    const secrets = { MURAGE_RELAY_TICKET: "none", MURAGE_RELAY_SOCKET: probe.same.socket };
    writeFileSync(probe.same.secrets, JSON.stringify({ [name]: secrets }));
    const launch = claudeMcpLaunch({ command: server.command, args: server.args,
      env: { ...server.env, ...(server.env.MURAGE_CRED_FILE ? { MURAGE_CRED_FILE: probe.same.secrets } : secrets) } });
    const command = spawn(launch.command, launch.args, { env: { ...process.env, ...launch.env }, detached: true, windowsHide: true, stdio: "ignore" });
    command.unref();
    for (let waited = 0; !existsSync(probe.same.hello) && waited < 15_000; waited += 50) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    if (existsSync(probe.same.hello)) {
      Object.assign(probe, { watcher: Number(readFileSync(probe.same.hello, "utf8")), engine: process.pid, command: launch.args.at(-1) });
      keep(process.pid, probe.watcher);
    } else probe.error = "the second tool helper never came up";
  } else if (!probe.watcher && !probe.error && probe.at === at) {
    const build = spawnSync(process.execPath, ["-e", `
      const watcher = require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"],
        { detached: true, windowsHide: true, stdio: "ignore" });
      watcher.unref();
      console.log(watcher.pid);
    `], { windowsHide: true, encoding: "utf8", timeout: 5000 });
    const watcher = Number(build.stdout);
    if (build.status === 0 && watcher > 0 && alive(watcher)) {
      Object.assign(probe, { watcher, engine: process.pid, parentGone: !alive(build.pid) });
      keep(process.pid, watcher);
    } else probe.error = `no build watcher (status ${build.status})`;
  } else if (probe.watcher && at === "reconnect") {
    probe.reconnected = true;
  } else if (probe.watcher && at === "prompt") {
    probe.receiver = process.pid;
    const now = orders();
    probe.survivors = Object.entries(probe.lives).filter(([pid, then]) => alive(Number(pid)) && (then === null || (now.get(Number(pid)) ?? then) === then)).map(([pid]) => Number(pid));
  } else return;
  writeFileSync(file, JSON.stringify(probe));
}

let initSecondChild: ChildProcess | null = null;
let elicitSent = false;
let precompactSent = false;
const elicitWaiting = new Set<string>();
let elicitResume: (() => void) | null = null;
const playTurn = (prompt: JsonValue) => {
  // Retention controls need real MCP children established before init. The
  // POSIX probe deliberately excludes children from init's own clock second;
  // this opt-in models startup before the first model round trip, without
  // mocking process evidence or exempting a tool's later background child.
  const baselineAge = Number(process.env.FAKE_CLAUDE_MCP_BASELINE_MS ?? 0);
  const baselineWait = baselineAge - (Date.now() - mcpChildStartedAt);
  if (!initAnnounced && mcpChildStartedAt && baselineWait > 0) {
    setTimeout(() => playTurn(prompt), baselineWait);
    return;
  }
  // FAKE_CLAUDE_CHILD_IN_INIT_SECOND=1 is an ordering gate, not a delay: a server
  // process of this CLI starts right after a clock-second boundary and the first
  // init follows 50 ms later, inside that same second (the order a slow relay
  // start under load produces). The child outlives the turn, as a server does.
  if (process.env.FAKE_CLAUDE_CHILD_IN_INIT_SECOND === "1" && !initAnnounced && !initSecondChild) {
    setTimeout(() => {
      const server = initSecondChild = spawn("sleep", ["600"], { windowsHide: true, stdio: "ignore" });
      process.on("exit", () => { try { server.kill("SIGKILL"); } catch { /* already gone */ } });
      setTimeout(() => playTurn(prompt), 50);
    }, 1_000 - (Date.now() % 1_000) + 5);
    return;
  }
  turnRunning = true;
  steered = [];
  foldOpen = true;
  watchBuild("prompt");
  const finishGateId = process.env.FAKE_CLAUDE_FINISH_GATE_SCOPE === "turn" ? crypto.randomUUID() : undefined;
  if ((!dumped || process.env.FAKE_CLAUDE_DUMP_EACH_TURN === "1") && process.env.FAKE_CLAUDE_DUMP) {
    dumped = true;
    const configPath = argAfter("--mcp-config");
    let mcpConfig: unknown = null;
    if (configPath) {
      try {
        mcpConfig = JSON.parse(readFileSync(configPath, "utf8"));
        firstMcpConfig ??= mcpConfig;
      } catch {
        // a warm process's later turn: the driver deleted the file after the
        // first turn, and the process still runs on what it read then
        mcpConfig = firstMcpConfig;
      }
    }
    const systemPromptPath = argAfter("--append-system-prompt-file");
    let systemPrompt: string | null = null;
    if (systemPromptPath) {
      try {
        systemPrompt = readFileSync(systemPromptPath, "utf8");
        firstSystemPrompt ??= systemPrompt;
      } catch {
        // a warm process's later turn: the driver removed the file after launch, and the process still runs on the prompt it
        // read then (as the real CLI does); a process that never read it leaves null, which the test will see
        systemPrompt = firstSystemPrompt;
      }
    }
    // FAKE_CLAUDE_PROMPT_RECORD: a folder. As the real CLI (2.1.292 to 2.1.357): a session's first system prompt is recorded and every
    // --resume sends the record, whatever file it is given; `--system-prompt-snapshot off` never records and sends the given text.
    // The dump's systemPrompt is then what the model would have been sent.
    const recordDir = process.env.FAKE_CLAUDE_PROMPT_RECORD;
    if (recordDir && argAfter("--system-prompt-snapshot") !== "off") {
      mkdirSync(recordDir, { recursive: true });
      const record = join(recordDir, `${sessionId}.txt`);
      if (argAfter("--resume") && existsSync(record)) systemPrompt = readFileSync(record, "utf8");
      else writeFileSync(record, systemPrompt ?? "");
    }
    let procedureProbe: {cwd:string;explicit:string|null;native:string|null}|undefined;
    if (JSON.stringify(prompt).includes("__fixture_procedure_probe__")) {
      const encoded = /^- pinned-fixture: .* Read (".*")\.$/m.exec(systemPrompt ?? "")?.[1];
      const read = (path:string) => { try { return readFileSync(path,"utf8"); } catch { return null; } };
      procedureProbe = {cwd:process.cwd(),explicit:encoded?read(JSON.parse(encoded)):null,native:read(join(process.cwd(),".agents","skills","pinned-fixture","SKILL.md"))};
    }
    // every --settings file as the CLI read it at start (the driver removes its private overlay when the process ends)
    const settingsFiles = argv.flatMap((arg, i) => (arg === "--settings" && argv[i + 1] ? [argv[i + 1]!] : [])).map((path) => { try { return JSON.parse(readFileSync(path, "utf8")) as unknown; } catch { return null; } });
    let fixtureMounts: unknown;
    const server = Object.values((mcpConfig as {mcpServers?:Record<string,{env?:Record<string,string>}>}|null)?.mcpServers ?? {}).find(server=>server.env?.MURAGE_CRED_FILE);
    try { if (server?.env?.MURAGE_CRED_FILE) fixtureMounts = JSON.parse(readFileSync(server.env.MURAGE_CRED_FILE + '.fixture-mounts.json', 'utf8')); } catch { /* only an instrumented fixture owns this sidecar */ }
    const depth = process.env.FAKE_CLAUDE_SKIP_DUMP_DEPTH === "1" ? null
      : claimDepthNow((mcpConfig as {mcpServers?:Record<string,{env?:Record<string,string>}>}|null)?.mcpServers?.agents?.env ?? {});
    const dump = { pid: process.pid, ...(finishGateId ? { finishGateId } : {}), argv, env: fixtureDumpEnvironment(), bedrockEnv: bedrockEnvDump(), execFile: execFileText(), prompt, systemPrompt, mcpConfig, fixtureMounts, claimDepth: depth, settingsFiles, credFile: readCredFile(), promptWallMs: Date.now(), cwd: process.cwd(), cwdEntries: readdirSync(process.cwd()), ...(procedureProbe?{procedureProbe}:{}), ...(process.env.FAKE_CLAUDE_MCP_READY_MS ? { mcpAtPrompt: mcpStates(), mcpStatusReplies, promptAtMs: Date.now() - mcpStartedAt, promptCpuMs: mcpCpuMs() } : {}) };
    writeFileSync(process.env.FAKE_CLAUDE_DUMP, JSON.stringify(dump, null, 2));
    // FAKE_CLAUDE_DUMP_HISTORY: the same dump as one line per dumped turn, so a spec waits for its own turn even when a later
    // turn (another bot's, or a redispatch) has already replaced the single latest-turn file
    if (process.env.FAKE_CLAUDE_DUMP_HISTORY) appendFileSync(process.env.FAKE_CLAUDE_DUMP_HISTORY, `${JSON.stringify(dump)}\n`);
  }

  if (process.env.FAKE_CLAUDE_DUMP_LOG) {
    let servers: Record<string, { env?: Record<string, string> }> = {};
    const configPath = argAfter("--mcp-config");
    try {
      servers = configPath ? (JSON.parse(readFileSync(configPath, "utf8")) as { mcpServers?: typeof servers }).mcpServers ?? {} : {};
      firstLogServers ??= servers;
    } catch {
      // a warm process's later turn: the driver deleted the file after the first turn, and the process still runs on what it
      // read then, so this turn's line still names its bot and thread
      servers = (firstLogServers ?? {}) as typeof servers;
    }
    const agents = servers.agents?.env ?? {};
    appendFileSync(process.env.FAKE_CLAUDE_DUMP_LOG, `${JSON.stringify({
      servers: Object.keys(servers).sort(), botId: agents.MURAGE_BOT_ID ?? null, threadId: agents.MURAGE_THREAD_ID ?? null,
      depth: claimDepthNow(agents), skillAuthoring: agents.MURAGE_SKILL_AUTHORING_ENABLED ?? null, prompt: promptText(prompt), credFile: readCredFile(),
      turnId: credTurnId(),
    })}\n`);
  }

  // FAKE_CLAUDE_PRECOMPACT=1: the first turn starts with an auto compaction, as the real CLI does near its context limit. It calls
  // the host's PreCompact hook callback only when initialize registered one, waits for the answer (logged to FAKE_CLAUDE_ELICIT_LOG),
  // then reports the compact_boundary and plays the turn. FAKE_CLAUDE_PRECOMPACT_MARKER: only a turn whose prompt holds it compacts.
  const precompactMarker = process.env.FAKE_CLAUDE_PRECOMPACT_MARKER;
  if (process.env.FAKE_CLAUDE_PRECOMPACT === "1" && !precompactSent && (!precompactMarker || promptText(prompt).includes(precompactMarker))) {
    precompactSent = true;
    const compacted = () => { out({ type: "system", subtype: "compact_boundary", session_id: reportedSessionId, compact_metadata: { trigger: "auto", pre_tokens: 190_000 } }); playTurn(prompt); };
    if (!sdkPreCompactHook) { compacted(); return; }
    const id = "hook-precompact-1";
    // FAKE_CLAUDE_PRECOMPACT_DB + _PROBE: at the moment the answer arrives (the compaction starts), record whether a message holding
    // the probe text is already captured in the host's store, in FAKE_CLAUDE_PRECOMPACT_SEEN.
    sdkHookWaiting.set(id, () => {
      const dbPath = process.env.FAKE_CLAUDE_PRECOMPACT_DB, probe = process.env.FAKE_CLAUDE_PRECOMPACT_PROBE, seen = process.env.FAKE_CLAUDE_PRECOMPACT_SEEN;
      if (dbPath && probe && seen) {
        let state = "uncaptured";
        try {
          const db = new (createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite")).DatabaseSync(dbPath, { readOnly: true });
          try {
            const row = db.prepare("SELECT count(*) AS n FROM memory_sources s JOIN memory_jobs j ON j.source_id=s.id JOIN messages m ON m.thread_id=s.thread_id AND m.id=s.message_id WHERE j.status='complete' AND m.json LIKE ?").get(`%${probe}%`) as { n: number };
            if (Number(row.n) > 0) state = "captured";
          } finally { db.close(); }
        } catch (error) { state = `error ${String(error).slice(0, 120)}`; }
        appendFileSync(seen, `${state}\n`);
      }
      compacted();
    });
    out({ type: "control_request", request_id: id, request: { subtype: "hook_callback", callback_id: sdkPreCompactHook,
      input: { hook_event_name: "PreCompact", trigger: "auto", custom_instructions: null, session_id: reportedSessionId } } });
    return;
  }

  // FAKE_CLAUDE_ELICIT: the host is asked first, and the turn waits for every answer.
  if (process.env.FAKE_CLAUDE_ELICIT && !elicitSent) {
    elicitSent = true;
    const requests = JSON.parse(process.env.FAKE_CLAUDE_ELICIT) as Array<Record<string, unknown>>;
    requests.forEach((request, index) => {
      const id = `cli-ctl-${index + 1}`;
      elicitWaiting.add(id);
      out({ type: "control_request", request_id: id, request });
    });
    if (process.env.FAKE_CLAUDE_ELICIT_WITHDRAW === "1" && requests.length) {
      elicitWaiting.delete("cli-ctl-1");
      out({ type: "control_cancel_request", request_id: "cli-ctl-1" });
    }
    elicitResume = () => playTurn(prompt);
    if (elicitWaiting.size === 0) { const resume = elicitResume; elicitResume = null; setTimeout(resume, 50); }
    return;
  }

  // A turn whose prompt carries FAKE_CLAUDE_HOLD_MARKER waits for
  // FAKE_CLAUDE_HOLD_GATE, then plays as usual (its scripted reply included).
  const holdMarker = process.env.FAKE_CLAUDE_HOLD_MARKER, holdGate = process.env.FAKE_CLAUDE_HOLD_GATE;
  if (holdMarker && holdGate && promptText(prompt).includes(holdMarker) && !existsSync(holdGate)) {
    const threadLog = process.env.FAKE_CLAUDE_HOLD_THREAD_SEEN;
    let threadId: string | null = null;
    if (threadLog) {
      try {
        const mounts = JSON.parse(readFileSync(readCredFile().path + ".fixture-mounts.json", "utf8"));
        threadId = mounts.agents?.env?.MURAGE_THREAD_ID ?? null;
      } catch { /* Missing admitted identity leaves the hold unclaimed. */ }
    }
    const release = holdGate + "." + process.pid + (threadLog ? "." + threadId : "");
    if (existsSync(release)) unlinkSync(release);
    else {
      if (process.env.FAKE_CLAUDE_HOLD_SEEN) appendFileSync(process.env.FAKE_CLAUDE_HOLD_SEEN, `${process.pid}\n`);
      if (threadLog) appendFileSync(threadLog, JSON.stringify({ pid: process.pid, threadId }) + "\n");
      const timer = setInterval(() => {
        if (!existsSync(holdGate) && !existsSync(release)) return;
        clearInterval(timer);
        playTurn(prompt);
      }, 10);
      return;
    }
  }
  // FAKE_ENGINE_END_DIR (fake-engine-end.ts): the CLI ends by itself in the middle of this turn
  let endBlock = "";
  // the CLI completes its text block before a tool call; with text alone the block is still open when the process ends
  const completeEndBlock = () => out({ type: "assistant", message: { content: [{ type: "text", text: endBlock }] } });
  if (process.env.FAKE_ENGINE_END_DIR && playEngineEnd(promptText(prompt), {
    text: (text) => {
      endBlock = text;
      out({ type: "system", subtype: "init", session_id: sessionId, model });
      out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
    },
    tool: () => { completeEndBlock(); out({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu-end", name: "Bash", input: { command: "sleep 45" } }] } }); },
    card: () => { completeEndBlock(); void playAskUserQuestion(); },
    finish: () => {
      out({ type: "assistant", message: { content: [{ type: "text", text: `${endBlock} And the rest.` }] } });
      out({ type: "result", is_error: false, stop_reason: "end_turn", total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } });
      turnRunning = false; finishIfDone();
    },
  })) return;
  if (mode === "big-frame") out({ type: "system", subtype: "fake_big_frame", text: `BIGFRAME-CANARY ${"x".repeat(70_000)}` });
  if (mode === "exit-early") {
    process.stderr.write((process.env.FAKE_CLAUDE_GONE_STDERR ?? "fake-claude: simulated crash before result") + "\n");
    process.exit(3);
  }
  // Bounded-ingress fixtures (A4), keyed on the prompt text.
  if (fixtureRequested(promptText(prompt), "__fixture_oversize_frame__")) {
    // a VALID frame one KiB over the limit, then a clean success result:
    // the driver must fail the turn rather than read past the dropped frame
    out({ type: "system", subtype: "init", session_id: sessionId, model });
    out({ type: "assistant", message: { content: [{ type: "text", text: fixtureOversizeText() }] } });
    out({ type: "result", is_error: false, stop_reason: "end_turn", total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } });
    turnRunning = false;
    finishIfDone();
    return;
  }
  if (fixtureRequested(promptText(prompt), "__fixture_oversize_open_frame__")) {
    out({ type: "system", subtype: "init", session_id: sessionId, model });
    process.stdout.write(`{"type":"assistant","message":{"content":[{"type":"text","text":"${fixtureOversizeText()}`);
    return;
  }
  // An MCP tool answering with an image. The Claude CLI rewrites MCP image
  // content into Anthropic Messages shape before a driver sees it; the
  // computer surface's frame rides along to prove it is not retained.
  if (fixtureRequested(promptText(prompt), "__fixture_mcp_tool_image__")) {
    out({ type: "system", subtype: "init", session_id: sessionId, model });
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu-mcp", name: "mcp__omarchy__screenshot" }] } });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-mcp", is_error: false, content: [
      { type: "text", text: "captured" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: FIXTURE_TOOL_IMAGE } },
    ] }] } });
    out({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu-screen", name: "mcp__computer__screenshot" }] } });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-screen", is_error: false, content: [
      { type: "image", data: FIXTURE_SCREEN_IMAGE, mimeType: "image/png" },
    ] }] } });
    out({ type: "result", is_error: false, stop_reason: "end_turn", total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } });
    turnRunning = false;
    finishIfDone();
    return;
  }
  // cause22 counts: 513 tool uses still open at once (one over the old 512-entry name table), then the
  // last one answers with an image; its name is what the driver routes the image by.
  if (fixtureRequested(promptText(prompt), "__fixture_many_open_tools__")) {
    out({ type: "system", subtype: "init", session_id: sessionId, model });
    out({ type: "assistant", message: { content: Array.from({ length: 513 }, (_, i) => ({ type: "tool_use", id: `tu-open-${i + 1}`, name: i === 512 ? "mcp__omarchy__screenshot" : "mcp__omarchy__read", input: { n: i + 1 } })) } });
    out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-open-513", is_error: false, content: [
      { type: "text", text: "captured" },
      { type: "image", source: { type: "base64", media_type: "image/png", data: FIXTURE_TOOL_IMAGE } },
    ] }] } });
    out({ type: "result", is_error: false, stop_reason: "end_turn", total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } });
    turnRunning = false;
    finishIfDone();
    return;
  }
  // cause22 counts: 1,025 background helpers open at once (one over the old 1,024-entry owner table); the
  // first one then completes, then the rest, then the closing follow-up.
  if (fixtureRequested(promptText(prompt), "__fixture_many_bg_tasks__")) {
    const ids = Array.from({ length: 1025 }, (_, i) => `bgmany${i + 1}`);
    const frames: unknown[] = [{ type: "assistant", message: { content: [{ type: "text", text: "Many helpers are reading." }] } }];
    for (const id of ids) frames.push({ type: "system", subtype: "task_started", task_id: id, tool_use_id: `toolu_${id}`, description: `Helper ${id}`, subagent_type: "Explore", is_backgrounded: true, spawn_depth: 1, task_type: "local_agent" });
    frames.push({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", terminal_reason: "completed", total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 },
      subagent_stats: { spawned: ids.length, started_in_background: ids.length, completed: 0, failed: 0 } });
    for (const id of ids) frames.push({ type: "system", subtype: "task_notification", task_id: id, tool_use_id: `toolu_${id}`, status: "completed", output_file: "", summary: `Helper ${id} done` });
    frames.push({ type: "system", subtype: "init", session_id: "fake-bg-session", cwd: process.cwd(), tools: [], model: "fake" });
    frames.push({ type: "assistant", message: { content: [{ type: "text", text: "All 1,025 helpers reported." }] } });
    frames.push({ type: "result", subtype: "success", is_error: false, stop_reason: "end_turn", terminal_reason: "completed", total_cost_usd: 0, origin: { kind: "task-notification", producer: "session-task" },
      usage: { input_tokens: 1, output_tokens: 1 }, subagent_stats: { spawned: ids.length, started_in_background: ids.length, completed: ids.length, failed: 0 } });
    process.stdout.write(frames.map((frame) => JSON.stringify(frame) + "\n").join(""));
    turnRunning = false;
    finishIfDone();
    return;
  }
  if (fixtureRequested(promptText(prompt), "__fixture_large_frame__")) {
    out({ type: "system", subtype: "init", session_id: sessionId, model });
    out({ type: "assistant", message: { content: [{ type: "text", text: fixtureLargeText() }] } });
    out({ type: "result", is_error: false, stop_reason: "end_turn", total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } });
    turnRunning = false;
    finishIfDone();
    return;
  }
  // transient-failure script for retry tests. FAKE_CLAUDE_TRANSIENTS is how
  // many launches fail transiently (503-shaped stderr, exit 5); the count of
  // launches so far lives in a state FILE because child processes cannot
  // mutate the parent's environment. When the quota is exhausted (or
  // FAKE_CLAUDE_STATE is unset) the turn completes normally.
  // FAKE_CLAUDE_PARTIAL_FAILS makes the FIRST launch emit a text delta
  // before failing — the partial-output guard must forbid retrying it.
  if (process.env.FAKE_CLAUDE_TRANSIENTS && process.env.FAKE_CLAUDE_STATE) {
    let launched = 0;
    try {
      launched = Number(readFileSync(process.env.FAKE_CLAUDE_STATE, "utf8")) || 0;
    } catch {}
    const quota = Number(process.env.FAKE_CLAUDE_TRANSIENTS) || 0;
    writeFileSync(process.env.FAKE_CLAUDE_STATE, String(launched + 1));
    out({ type: "system", subtype: "init", session_id: sessionId, model });
    if (launched < quota) {
      if (process.env.FAKE_CLAUDE_PARTIAL_FAILS) {
        out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "half an answer" } } });
      }
      process.stderr.write("claude: API error (503): service temporarily unavailable\n");
      process.exit(5);
    }
  }

  // Post-accept failure (A1): the prompt was read and work happened, then
  // the connection dropped before the result. Every launch fails the same
  // way, so a replay shows up as a second launch and, for `tool`, a second
  // sentinel side effect. The final frame's write callback gates exit so no
  // stdout is lost.
  const failAfter = process.env.FAKE_CLAUDE_FAIL_AFTER;
  if (failAfter === "tool" || failAfter === "text" || failAfter === "reasoning") {
    countLaunch();
    out({ type: "system", subtype: "init", session_id: sessionId, model });
    const delta = (d: unknown) => ({ type: "stream_event", event: { type: "content_block_delta", delta: d } });
    let last: unknown;
    if (failAfter === "tool") {
      out({ type: "assistant", message: { content: [{ type: "tool_use", id: "tu-sentinel", name: "Bash" }] } });
      if (process.env.FAKE_CLAUDE_SIDE_EFFECTS) {
        appendFileSync(process.env.FAKE_CLAUDE_SIDE_EFFECTS, `${promptText(prompt).length}\n`);
      }
      last = { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-sentinel", is_error: false }] } };
    } else if (failAfter === "text") {
      out(delta({ type: "text_delta", text: "partial answer" }));
      // the completed block resets the driver's UI de-dup flag
      last = { type: "assistant", message: { content: [{ type: "text", text: "partial answer" }] } };
    } else {
      last = delta({ type: "thinking_delta", thinking: "weighing the options" });
    }
    process.stdout.write(JSON.stringify(last) + "\n", () => {
      process.stderr.write("claude: API error: read ECONNRESET\n", () => process.exit(5));
    });
    return;
  }

  // FAKE_CLAUDE_SLOW_SERVER: a stdio server slow enough to be in the init baseline, which
  // later forks one child and never waits for it, as a Python server on subprocess.Popen
  // does. `zombie`: that child exits and stays a zombie. `live`: it keeps running.
  if (process.env.FAKE_CLAUDE_SLOW_SERVER && !slowServerStarted) {
    slowServerStarted = true;
    const late = process.env.FAKE_CLAUDE_SLOW_SERVER === "live" ? "sleep 30" : "true";
    const server = spawn("sh", ["-c", `sleep 2.4; ${late} & exec sleep 60`], { windowsHide: true, stdio: "ignore" });
    process.on("exit", () => { try { server.kill("SIGKILL"); } catch { /* already gone */ } });
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_000);
  }

  // the real CLI re-announces init on every turn of a live process (2.1.310: also only then, after it read the prompt)
  if (!earlyInitOwed && !(process.env.FAKE_CLAUDE_NO_REINIT === "1" && initAnnounced)) out({ type: "system", subtype: "init", session_id: reportedSessionId, model });
  earlyInitOwed = false; initAnnounced = true;
  // L2W-7a (i): a compaction that reports a NEW native session id: the real CLI sends a second system/init inside the turn
  if (fixtureRequested(promptText(prompt), "__fixture_compact_new_id__")) out({ type: "system", subtype: "init", session_id: "fake-compacted-session", model });

  // FAKE_CUSTOM_TOOL_SERVER (fake-custom-tool.ts): every turn calls the first
  // tool of that owner server, started from --mcp-config as the CLI would.
  const customServer = customToolServer(promptText(prompt));
  if (customServer) {
    void playCustomTool(customServer, prompt);
    return;
  }

  // A local command (/context) answers in `result` alone, with no assistant
  // message: print mode returns the command's resultText there.
  if (promptText(prompt).trim() === "/context") {
    out({ type: "result", subtype: "success", is_error: false, result: "FAKE_CONTEXT 12k of 200k tokens used", stop_reason: null, total_cost_usd: 0, session_id: sessionId });
    turnRunning = false;
    finishIfDone();
    return;
  }

  if (mode === "background-result") {
    // Actual installed 0.1.49 capture: stopped task notification, init,
    // task-notification result, then init and the user's assistant/tool work.
    // The gate only makes the tool-approval check deterministic; it does not
    // invent a new result shape or grant an unsolicited background turn.
    out({ type: "system", subtype: "task_notification", task_id: "fixture-task", status: "stopped", output_file: "fixture-output", summary: "Background task stopped", session_id: sessionId });
    out({ type: "result", subtype: "success", is_error: false, origin: { kind: "task-notification" }, session_id: sessionId });
    out({ type: "system", subtype: "init", session_id: sessionId, model });
    out({ type: "assistant", message: { content: [{ type: "text", text: "continuing submitted user work" }] } });
    const gate = process.env.FAKE_CLAUDE_REPLY_GATE;
    const timer = setInterval(() => {
      if (!gate || !existsSync(gate)) return;
      clearInterval(timer);
      out({ type: "result", subtype: "success", is_error: false, origin: { kind: "human" }, session_id: sessionId, stop_reason: "end_turn", total_cost_usd: 0 });
      turnRunning = false;
      finishIfDone();
    }, 10);
    return;
  }

  // Shell-output fixture: writes a real file inside the turn's working folder
  // B11 ordinary request: consume the actual appended system destination,
  // including resumed CLI sessions. No implicit outputs/ fallback.
  const destinationRequest = [...promptText(prompt).matchAll(/Create HTML, MD and TXT files named (b11-[a-z0-9-]+)/g)].at(-1);
  const fileDestination = () => {
    const systemFile = argAfter("--append-system-prompt-file");
    const system = systemFile ? readFileSync(systemFile, "utf8") : "";
    const encoded = /^Murage file destination: (.+)$/m.exec(system)?.[1];
    if (!encoded) throw new Error("Fixture did not receive a file destination");
    const destination: string = JSON.parse(encoded);
    // The launcher makes HOME equal to its task-owned fixture. Never let
    // this fixture instruction name any real profile or arbitrary folder.
    const fixtureRoot = process.env.MURAGE_DATA_DIR;
    if (!fixtureRoot || !destination.startsWith(realpathSync.native(fixtureRoot) + sep)) throw new Error("Fixture destination is outside its isolated data");
    return { destination, fixtureRoot };
  };
  if (destinationRequest) {
    const { destination, fixtureRoot } = fileDestination();
    mkdirSync(destination, { recursive: true });
    const markdown = destinationRequest[1] === "b11-file-display"
      ? Array.from({ length: 500 }, (_, index) => `# Filing ${index + 1} detail detail detail detail`).join("\n")
      : "# B11\n";
    const stem = destinationRequest[1]!;
    const batchSize = stem === "b11-file-display-batch" ? 20 : stem === "b11-file-display-ten" ? 10 : 0;
    const files: [string, string | Buffer][] = [[`${stem}.html`, "<!doctype html><h1>B11</h1>"], [`${stem}.md`, markdown], [`${stem}.txt`, "B11 text\n"]];
    if (batchSize) {
      files[2] = [`${stem}.json`, '{"value":42}'];
      for (const kind of ["png", "wav"]) files.push([`${stem}.${kind}`, readFileSync(join(fixtureRoot, "workspaces", `display-source.${kind}`))]);
      for (let index = 5; index < batchSize; index++) files.push([`${stem}-${index}.md`, `# Saved file ${index}`]);
    }
    for (const [name, contents] of files) writeFileSync(join(destination, name), contents);
    appendFileSync(join(fixtureRoot, "b11-destinations.jsonl"), JSON.stringify({ destination, cwd: process.cwd(), resumed: Boolean(argAfter("--resume")), name: destinationRequest[1] }) + "\n");
  }

  // Shell-output fixture: writes a real file inside the turn's working folder
  // the way a Bash/Write tool would, without ever calling register_artifact.
  // Runs before the hang branch so held turns write too. A Markdown path gets
  // a Markdown report (the workspace editor's format); anything else HTML.
  const writeMarker = /__fixture_write_output__:([A-Za-z0-9_./-]{1,200})/g;
  const outputPrompt = promptText(prompt);
  const requestLine = fixtureRequestLine(outputPrompt);
  const rewritePaths = requestLine.includes("__fixture_rewrite_output__") ? new Set(Array.from(requestLine.matchAll(writeMarker), match => match[1])) : undefined;
  const writeOutputs = (rewritePaths ? requestLine : outputPrompt).matchAll(writeMarker);
  let writeNumber = 0;
  for (const [, path] of writeOutputs) {
    if (!path || path.split("/").some((part) => part === "" || part === "." || part === "..")) continue;
    const managed = promptText(prompt).includes("__fixture_managed_desk__");
    const folder = managed ? fileDestination().destination : process.cwd();
    if (managed && !folder.endsWith(sep + "outputs")) throw new Error("Expected a managed workspace");
    const target = join(managed ? dirname(folder) : folder, ...path.split("/"));
    mkdirSync(dirname(target), { recursive: true });
    const markdown = /\.(md|markdown)$/i.test(path);
    const body = markdown
      ? `# Weekly report\n\nThree updates this week.\n\n- Written by the fixture engine to ${path}\n`
      : `<!doctype html><h1>Fixture report</h1><p>${path}</p>\n`;
    const tool = promptText(prompt).includes("__fixture_file_tool__");
    const id = `write-report-${writeNumber++}`;
    if (tool) {
      const rewrite = rewritePaths?.has(path);
      if (!rewrite && existsSync(target)) continue;
      out({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Write", input: { file_path: managed ? target : path, content: body } }] } });
      writeFileSync(target, body, { flag: rewrite ? "w" : "wx" });
      out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "Created" }] } });
    } else if (!existsSync(target)) writeFileSync(target, body, { flag: "wx" });
  }
  if (promptText(prompt).includes("__fixture_fail_turn__")) {
    out({ type: "assistant", message: { content: [{ type: "text", text: "fixture turn failed after writing" }] } });
    out({ type: "result", is_error: true, stop_reason: "error", total_cost_usd: 0 });
    turnRunning = false;
    finishIfDone();
    return;
  }

  // `__fixture_finish_turn__` completes normally even when the suite runs
  // the fake in hang mode, so a test can observe a real terminal turn.
  const finishNow = promptText(prompt).includes("__fixture_finish_turn__");
  if ((mode === "hang" && !finishNow) || fixtureRequested(promptText(prompt), "__fixture_hold_authority__")) {
    // stay alive until killed — lets tests exercise interrupt + the
    // permission broker while a turn is officially in flight
    // V5 stall test: write this call's tool_use to stdout once the test touches the file, then note when it was written.
    // cause22 counts: FAKE_CLAUDE_STARTED_ITEMS=N: N Bash calls (`echo 1` .. `echo N`) are started on stdout, then the turn stays open
    const startedItems = Number(process.env.FAKE_CLAUDE_STARTED_ITEMS ?? 0);
    if (startedItems > 0) out({ type: "assistant", message: { content: Array.from({ length: startedItems }, (_, i) => ({ type: "tool_use", id: `toolu_started_${i + 1}`, name: "Bash", input: { command: `echo ${i + 1}` } })) } });
    const itemWhen = process.env.FAKE_CLAUDE_ITEM_WHEN_FILE;
    if (itemWhen) {
      const poll = setInterval(() => {
        if (!existsSync(itemWhen)) return;
        clearInterval(poll);
        // q1024-linuxmem: a trigger file holding {"tool","input"} names this call's tool itself (one server, one row per tool)
        let named: { tool?: unknown; input?: unknown } = {};
        try { const parsed = JSON.parse(readFileSync(itemWhen, "utf8")) as unknown; if (parsed && typeof parsed === "object") named = parsed as typeof named; } catch { /* plain trigger text: the environment names the tool */ }
        const input = (named.input && typeof named.input === "object" ? named.input : JSON.parse(process.env.FAKE_CLAUDE_PERM_INPUT ?? "{}")) as Record<string, unknown>;
        const itemTool = typeof named.tool === "string" ? named.tool : process.env.FAKE_CLAUDE_PERM_TOOL ?? "Bash";
        // FAKE_CLAUDE_ITEM_DELAY_MS: write the item this long after the test touched the file (a CLI that reports late)
        setTimeout(() => {
          out({ type: "assistant", message: { content: [{ type: "tool_use", id: `toolu_fake_stall_${process.pid}`, name: itemTool, input }] } });
          writeFileSync(`${itemWhen}.written`, String(Date.now()));
        }, Number(process.env.FAKE_CLAUDE_ITEM_DELAY_MS ?? 0));
      }, 10);
    }
    if (promptText(prompt).includes("__fixture_error_result_on_stop__")) {
      // A CLI that reports its own interruption: on SIGTERM it writes an
      // error result for the running turn, then exits.
      process.once("SIGTERM", () => {
        process.stdout.write(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, stop_reason: null, total_cost_usd: 0 }) + "\n", () => process.exit(143));
      });
    }
    const gateDir = process.env.FAKE_CLAUDE_FINISH_GATE_DIR;
    const gate = gateDir ? join(gateDir, finishGateId ?? String(process.pid)) : undefined;
    const timer = setInterval(() => {
      if (!gate || !existsSync(gate)) return;
      const ending = readFileSync(gate, "utf8");
      const stopReason = ending === "ask_stop" ? "ask_stop" : "end_turn";
      const exitAfterReply = ending === "finish-and-exit";
      unlinkSync(gate);
      clearInterval(timer);
      // Gate release models a completed reply. An empty result deliberately
      // exercises the product's empty-turn error and cannot model settlement.
      out({ type: "assistant", message: { content: [{ type: "text", text: ending.startsWith("reply:") ? ending.slice(6) : "Fixture turn finished." }] } });
      out({ type: "result", subtype: ending === "failed" ? "error_during_execution" : "success", is_error: ending === "failed", stop_reason: stopReason, total_cost_usd: 0, usage: { input_tokens: 1, output_tokens: 1 } });
      turnRunning = false;
      if (exitAfterReply) process.exit(0);
      finishIfDone();
    }, gate ? 10 : 1_000);
    return;
  }

  const browserReplay = promptText(prompt).includes("__fixture_browser_read__:");
  const webReplay = /__fixture_(?:web|browser)_read__:(http:\/\/127\.0\.0\.1:\d+\/sales)/.exec(promptText(prompt));
  if (webReplay) { void playWebRead(promptText(prompt), webReplay[1], browserReplay); return; }

  if (mode === "ask-user-question" || fixtureRequested(promptText(prompt), "__fixture_ask_user_question__")) {
    void playAskUserQuestion();
    return;
  }

  if (fixtureRequested(promptText(prompt), "__fixture_background__")) {
    void playBackground();
    return;
  }

  // FAKE_CLAUDE_PERM_ANY_LINE=1: also when the marker sits in an instruction block the product wraps (a webhook's instructions come
  // before the delivered event, so the marker is never the prompt's last line there).
  if (fixtureRequested(promptText(prompt), "__fixture_permission_tool__")
    || (process.env.FAKE_CLAUDE_PERM_ANY_LINE === "1" && promptText(prompt).includes("__fixture_permission_tool__"))) {
    void playPermissionTool();
    return;
  }

  // `__fixture_spawn_child__`: the CLI leaves a child process of its own
  // running past the turn (a dev server a Bash call started). The test reads its
  // pid from FAKE_CLAUDE_CHILD_PID and the child dies with this process.
  if (promptText(prompt).includes("__fixture_spawn_child__")) {
    // A real tool starts a model round trip after init. Give the driver time to
    // take its init-time snapshot first (init is already on the pipe).
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
    const kid = spawn(process.execPath, ["-e", "setInterval(()=>{},1000)"], { windowsHide: true, stdio: "ignore" });
    if (process.env.FAKE_CLAUDE_CHILD_PID && kid.pid) writeFileSync(process.env.FAKE_CLAUDE_CHILD_PID, String(kid.pid));
    process.on("exit", () => { try { kid.kill("SIGKILL"); } catch { /* already gone */ } });
  }
  // `__fixture_shell_task__`: a background shell task is still running when the
  // turn's result arrives, and nothing ever reports it done.
  if (promptText(prompt).includes("__fixture_shell_task__")) {
    out({ type: "system", subtype: "task_started", task_id: "shell1", tool_use_id: "toolu_shell1", description: "npm run dev", task_type: "local_bash" });
  }

  if (mode === "malformed") {
    process.stdout.write("this is not json\n{broken\n");
  }

  // Upstream signed-out protocol capture; the success-result variant ensures
  // a flagged auth failure cannot be mislabeled as successful completion.
  if (mode === "org-login-off") {
    out({ type: "assistant", error: "api_error", is_api_error_message: true,
      message: { model: "<synthetic>", content: [{ type: "text", text: "Your organization has disabled subscription access for Claude Code. (oauth_org_not_allowed)" }] } });
    out({ type: "result", is_error: true, stop_reason: "stop_sequence", terminal_reason: "api_error" });
    turnRunning = false; finishIfDone(); return;
  }
  // Claude Code 2.1.310 repeats a 401 by itself, ten times over minutes, and says only this until then.
  if (mode === "api-retry-401") {
    const notice = (attempt: number) => out({ type: "system", subtype: "api_retry", attempt, max_retries: 10, retry_delay_ms: 500, error_status: Number(process.env.FAKE_CLAUDE_RETRY_STATUS ?? 401), error: "authentication_failed" });
    notice(1); notice(2);
    setTimeout(() => {
      out({ type: "assistant", error: "authentication_failed", is_api_error_message: true, api_error_status: 401,
        message: { model: "<synthetic>", content: [{ type: "text", text: "Not logged in · Please run /login" }] } });
      out({ type: "result", is_error: true, api_error_status: 401, stop_reason: "stop_sequence", terminal_reason: "api_error" });
      turnRunning = false; finishIfDone();
    }, Number(process.env.FAKE_CLAUDE_RETRY_MS ?? 1500));
    return;
  }
  if (mode === "not-logged-in" || mode === "not-logged-in-success-result") {
    out({ type: "assistant", error: "authentication_failed", is_api_error_message: true,
      message: { model: "<synthetic>", content: [{ type: "text", text: "Not logged in · Please run /login" }] } });
    out({ type: "result", is_error: mode === "not-logged-in", stop_reason: "stop_sequence", terminal_reason: "api_error" });
    turnRunning = false; finishIfDone(); return;
  }

  // A model newer than this install: the API refuses it and the CLI relays
  // the refusal as an api-error frame (upstream #1840 capture).
  // The same refusal from a build that exits without a result frame.
  if (mode === "api-error-exit") {
    out({ type: "assistant", is_api_error_message: true,
      message: { model: "<synthetic>", content: [{ type: "text", text: process.env.FAKE_CLAUDE_API_ERROR ?? "API Error: 400 fixture" }] } });
    setTimeout(() => process.exit(1), 20);
    return;
  }
  const resumedError = process.env.FAKE_CLAUDE_RESUMED_API_ERROR === "1" && process.argv.includes("--resume") && !resumedErrorPlayed;
  if (resumedError) resumedErrorPlayed = true;
  // M9 fixture: an is_error result that carries the provider text (or a runner subtype) and no api-error frame before it
  if (mode === "result-error") {
    out({ type: "result", is_error: true, subtype: process.env.FAKE_CLAUDE_RESULT_SUBTYPE ?? "success", result: process.env.FAKE_CLAUDE_API_ERROR ?? "", stop_reason: "stop_sequence", terminal_reason: "api_error" });
    turnRunning = false; finishIfDone(); return;
  }
  // The same refusal, with a result that names no stop reason at all.
  if (mode === "api-error-no-reason") {
    out({ type: "assistant", is_api_error_message: true,
      message: { model: "<synthetic>", content: [{ type: "text", text: process.env.FAKE_CLAUDE_API_ERROR ?? "API Error: 400 fixture" }] } });
    out({ type: "result", is_error: true, stop_reason: null, total_cost_usd: 0 });
    turnRunning = false; finishIfDone(); return;
  }
  if (mode === "api-error" || resumedError) {
    out({ type: "assistant", is_api_error_message: true,
      message: { model: "<synthetic>", content: [{ type: "text", text: process.env.FAKE_CLAUDE_API_ERROR ?? "API Error: 400 fixture" }] } });
    out({ type: "result", is_error: true, stop_reason: "stop_sequence", terminal_reason: "api_error" });
    turnRunning = false; finishIfDone(); return;
  }

  if (mode === "stream") {
    const delta = (d: unknown) => out({ type: "stream_event", event: { type: "content_block_delta", delta: d } });
    delta({ type: "thinking_delta", thinking: "hmm" });
    delta({ type: "text_delta", text: "hello from " });
    delta({ type: "text_delta", text: "fake claude" });
    // subagent narration — the driver must drop this, not render it
    out({
      type: "stream_event",
      parent_tool_use_id: "task-1",
      event: { type: "content_block_delta", delta: { type: "text_delta", text: "SUBAGENT NOISE" } },
    });
  }

  // FAKE_CLAUDE_SCRIPT (1.0.22 cause B witnesses): a JSON array of turns, each an array of steps played as the real CLI's frames:
  //   ["text", s]  a completed assistant message        ["delta", s]  a streamed partial-message text delta
  //   ["think", s, n]  a streamed thinking delta (s repeated n times, default once, then an optional fourth-element suffix)   ["tool", s]  a tool call and its tool_result text  ["die", stderr, code]  the process writes stderr and exits before a result
  //   ["stderr", s, n]  the process writes s (repeated n times) to stderr and goes on
  //   ["read", path]  a Read of that file, its bytes as the tool_result   ["quote", prefix]  a reply quoting the read line starting with prefix
  //   ["wait", "", ms]  nothing is written for ms (a model that pauses between chunks)   ["fail", subtype]  an is_error result ends the turn   ["limit429", resetsAtSec]  the rejected-429 usage-limit text and result
  //   ["call", json]  a call of any tool: {name, input, error?, result?, open?, gate?}
  //   ["compact"]  the CLI compacted the conversation (its system compact_boundary frame, trigger auto)
  //   ["apifail", s]  the turn ends with an api-error result carrying s (no clean end)
  //   ["gate", path]  the turn waits until that file exists (a model still writing while the test changes something)
  // FAKE_CLAUDE_SCRIPT_STATE: a counter file shared by fresh CLI processes, so the script keeps its turn order across a relaunch
  if (process.env.FAKE_CLAUDE_SCRIPT) {
    const turns = JSON.parse(process.env.FAKE_CLAUDE_SCRIPT) as Array<Array<[string, string?, number?, string?]>>;
    const stateFile = process.env.FAKE_CLAUDE_SCRIPT_STATE;
    const index = stateFile ? (existsSync(stateFile) ? Number(readFileSync(stateFile, "utf8")) || 0 : 0) : scriptedReplyIndex++;
    if (stateFile) writeFileSync(stateFile, String(index + 1));
    let tools = 0;
    let lastRead = "";
    void (async () => {
    for (const [kind, text = "", code = 1, suffix = ""] of turns[index] ?? [["text", "hello from fake claude"]]) {
      if (kind === "wait") await new Promise((resolve) => setTimeout(resolve, code));
      else if (kind === "gate") await new Promise((resolve) => { const timer = setInterval(() => { if (existsSync(text)) { clearInterval(timer); resolve(undefined); } }, 10); });
      else if (kind === "limit429") {
        // the CLI's own limit text, then the result a rejected rate limit carries (text = resetsAt in epoch seconds)
        out({ type: "assistant", message: { content: [{ type: "text", text: "You've hit your limit" }] }, is_api_error_message: true, error: "rate_limit" });
        out({ type: "result", subtype: "success", is_error: true, api_error_status: 429, result: "You've hit your limit", stop_reason: "stop_sequence", rate_limit_info: { status: "rejected", resetsAt: Number(text) }, total_cost_usd: 0, usage: { input_tokens: 0, output_tokens: 0 } });
        turnRunning = false; finishIfDone(); return;
      }
      else if (kind === "fail") {
        // the CLI ends the turn with an error result of that subtype (its own text, if any, came in the steps before)
        out({ type: "result", subtype: text, is_error: true, stop_reason: null, total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 1 } });
        turnRunning = false; finishIfDone(); return;
      }
      else if (kind === "text") out({ type: "assistant", message: { content: [{ type: "text", text }] } });
      else if (kind === "raw") out(JSON.parse(text)); // one frame exactly as written (a helper's, with its parent_tool_use_id)
      else if (kind === "stderr") await new Promise((resolve) => process.stderr.write(text.repeat(code), () => setTimeout(resolve, 300)));
      else if (kind === "delta") out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
      else if (kind === "think") out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: text.repeat(code) + suffix } } });
      else if (kind === "tool") {
        const id = `tu-script-${index}-${tools++}`;
        out({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Bash", input: { command: "fixture step" } }] } });
        out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: false, content: text }] } });
      } else if (kind === "call") {
        // any tool call as the CLI sends it: {name, input, error?, result?, open?}; `error` is its failed result's text, `open` leaves it without a result, `gate` holds the result back until that file exists
        const call = JSON.parse(text) as { name: string; input: unknown; error?: string; result?: string; open?: boolean; gate?: string };
        const id = `tu-script-${index}-${tools++}`;
        out({ type: "assistant", message: { content: [{ type: "tool_use", id, name: call.name, input: call.input }] } });
        if (call.gate) await new Promise((resolve) => { const timer = setInterval(() => { if (existsSync(call.gate!)) { clearInterval(timer); resolve(undefined); } }, 10); });
        if (!call.open) out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: call.error !== undefined, content: call.error ?? call.result ?? "ok" }] } });
      } else if (kind === "read") {
        // a Read of a real workspace file: the tool_result is the file's bytes as they are on disk now
        const id = `tu-script-${index}-${tools++}`;
        lastRead = readFileSync(text, "utf8");
        out({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "Read", input: { file_path: text } }] } });
        out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: false, content: lastRead }] } });
      } else if (kind === "quote") {
        // the engine echoes the line of the last read file that starts with `text`, as a model quoting it word for word
        const lines = lastRead.split("\n"), at = lines.findIndex(line => line.startsWith(text));
        out({ type: "assistant", message: { content: [{ type: "text", text: `Line ${at + 1} of the file reads:\n\n\`${lines[at] ?? ""}\`` }] } });
      } else if (kind === "die") { process.stderr.write(text, () => process.exit(code)); return; }
      else if (kind === "compact") out({ type: "system", subtype: "compact_boundary", session_id: sessionId, compact_metadata: { trigger: "auto", pre_tokens: 150000 } });
      else if (kind === "apifail") {
        out({ type: "assistant", is_api_error_message: true, message: { model: "<synthetic>", content: [{ type: "text", text }] } });
        out({ type: "result", is_error: true, stop_reason: "stop_sequence", terminal_reason: "api_error" });
        turnRunning = false; finishIfDone(); return;
      }
    }
    out({ type: "result", is_error: false, stop_reason: "end_turn", total_cost_usd: 0.01, usage: { input_tokens: 10, cache_read_input_tokens: 2, output_tokens: 5 } });
    turnRunning = false; finishIfDone();
    })();
    return;
  }

  // Follow the mounted tool's date convention in the owner-day canary without inventing a reply.
  const searchAt = Number(process.env.FAKE_CLAUDE_YESTERDAY_AT);
  const yesterdayTopic = searchAt ? yesterdayTopicOf(promptText(prompt)) : undefined;
  if (searchAt && yesterdayTopic) {
    void (async () => {
      const session = mcpSession("murage-memory");
      if (!session) throw new Error("missing memory session");
      await session.ready;
      const listed = await session.request("tools/list", {});
      const input = yesterdaySearchInput(listed.tools, yesterdayTopic, searchAt);
      const id = "tu-yesterday-search";
      out({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "mcp__murage-memory__thread_search", input }] } });
      const result = await session.callResult("thread_search", input);
      const text = result.content[0].text;
      out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, is_error: result.isError === true, content: text }] } });
      out({ type: "assistant", message: { content: [{ type: "text", text: yesterdayAnswer(text) }] } });
      out({ type: "result", is_error: false, stop_reason: "end_turn", usage: { input_tokens: 10, output_tokens: 5 } });
      turnRunning = false; finishIfDone();
    })().catch(error => { process.stderr.write(String(error), () => process.exit(1)); });
    return;
  }

  // lane review: a review run answers with its verdict (fake-review.ts)
  const reviewText = fakeReviewReply(promptText(prompt));
  const mentionMarker = process.env.FAKE_CLAUDE_MENTION_MARKER;
  const mentionReply = mentionMarker && process.env.FAKE_CLAUDE_MENTION_REPLY && promptText(prompt).includes(mentionMarker) ? process.env.FAKE_CLAUDE_MENTION_REPLY : null;
  // FAKE_CLAUDE_NO_CACHE=1: the CLI reports input and output tokens but no cache read count (an engine that does not report one).
  const noCacheReport = process.env.FAKE_CLAUDE_NO_CACHE === "1";
  const replyParts = reviewText !== null ? [reviewText] : mentionReply !== null ? [mentionReply] : nextScriptedReply();
  replyParts.forEach((text, index) => {
    const content: Array<
      { type: "text"; text: string } | { type: "tool_use"; id: string; name: string }
    > = [{ type: "text", text }];
    // FAKE_CLAUDE_TOOL_FIRST=1: the tool call opens the first message, before any reply text (a value printed before the reply)
    const toolFirst = process.env.FAKE_CLAUDE_TOOL_FIRST === "1";
    if (toolFirst && index === 0 && process.env.FAKE_CLAUDE_TEXT_ONLY !== "1") content.unshift({ type: "tool_use", id: "tu-1", name: "Bash" });
    if (!toolFirst && index === replyParts.length - 1 && process.env.FAKE_CLAUDE_TEXT_ONLY !== "1") content.push({ type: "tool_use", id: "tu-1", name: "Bash" });
    out({
      type: "assistant",
      message: {
        content,
        usage: noCacheReport ? { input_tokens: 10, output_tokens: 5 } : { input_tokens: 10, cache_read_input_tokens: 2, output_tokens: 5 },
      },
    });
  });
  if (mode === "tool-heartbeat") {
    // Upstream #3328: Claude Code sends this every 30 s while a tool runs.
    out({ type: "tool_progress", tool_use_id: "tu-1-heartbeat-0", tool_name: "Bash",
      parent_tool_use_id: "tu-1", elapsed_time_seconds: 30, heartbeat: true });
  }
  out({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: "tu-1", is_error: false }] } });

  const finish = () => {
    runningCost.total = Number((runningCost.total + 0.01).toFixed(2));
    const counted = (runningCost.modelUsage[model] ??= { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0 });
    counted.inputTokens += 10;
    counted.cacheReadInputTokens += 2;
    counted.outputTokens += 5;
    counted.costUSD = Number((counted.costUSD + 0.01).toFixed(2));
    if (costStateFile) writeFileSync(costStateFile, JSON.stringify(runningCost));
    out({
      type: "result",
      is_error: false,
      stop_reason: "end_turn",
      total_cost_usd: runningCost.total,
      usage: noCacheReport ? { input_tokens: 10, output_tokens: 5 } : { input_tokens: 10, cache_read_input_tokens: 2, output_tokens: 5 },
      modelUsage: runningCost.modelUsage,
    });
    // A background task's heartbeat after the turn settled: nothing is open
    // for it to keep alive.
    if (mode === "tool-heartbeat-late") {
      out({ type: "tool_progress", tool_use_id: "tu-bg-heartbeat-0", tool_name: "Bash",
        parent_tool_use_id: "tu-bg", elapsed_time_seconds: 30, heartbeat: true });
    }
    turnRunning = false;
    finishIfDone();
  };
  if (mode === "final-steer" && followUpTurn) {
    out({ type: "assistant", message: { content: [{ type: "text", text: `reply to: ${promptText(prompt)}` }] } });
    finish();
  } else if (mode === "final-steer") {
    foldOpen = false;
    // Full-server fixtures need a prefix consistent with the completed snapshot.
    // Keep the established marker for driver-only follow-up timing controls.
    out({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: process.env.FAKE_CLAUDE_FINAL_STREAM_PREFIX ?? "Writing the final answer" } } });
    // the answer ends once a message has arrived during it (or after 3 s)
    const startedAt = Date.now();
    const timer = setInterval(() => {
      if (queuedPrompts.length < (Number(process.env.FAKE_CLAUDE_FINAL_STEERS) || 1) && Date.now() - startedAt < 3_000) return;
      clearInterval(timer);
      out({ type: "assistant", message: { content: [{ type: "text", text: `reply to: ${promptText(prompt)}` }] } });
      finish();
    }, 10);
  } else if (mode === "slow") {
    // a gap a test can steer into; the closing reply carries anything that
    // was folded in, the way the real CLI includes a mid-turn message in
    // the same turn's next model call
    const finishSlow = () => {
      const tail = steered.length ? ` + steered: ${steered.join(" | ")}` : "";
      // FAKE_CLAUDE_SLOW_REPLY_LAST=1: the scripted reply stays the turn's last text (a goal lead's closing envelope)
      if (process.env.FAKE_CLAUDE_SLOW_REPLY_LAST !== "1" || steered.length) {
        out({ type: "assistant", message: { content: [{ type: "text", text: `reply to: ${promptText(prompt)}${tail}` }] } });
      }
      finish();
    };
    const gate = process.env.FAKE_CLAUDE_REPLY_GATE;
    const gateSteers = Number(process.env.FAKE_CLAUDE_REPLY_GATE_STEERS ?? 0) || 0;
    // FAKE_CLAUDE_FAIL_GATE: once this file exists the turn ends without its reply (the file is removed, so a later turn replies):
    // FAKE_CLAUDE_FAIL_KIND "exit" = the CLI dies mid-turn, anything else = an error result
    const failGate = process.env.FAKE_CLAUDE_FAIL_GATE;
    if (gate) {
      const timer = setInterval(() => {
        if (failGate && existsSync(failGate)) {
          clearInterval(timer);
          unlinkSync(failGate);
          if (process.env.FAKE_CLAUDE_FAIL_KIND === "exit") { process.exit(1); }
          out({ type: "assistant", is_api_error_message: true, message: { model: "<synthetic>", content: [{ type: "text", text: "API Error: 400 fixture" }] } });
          out({ type: "result", is_error: true, stop_reason: "stop_sequence", terminal_reason: "api_error" });
          turnRunning = false; finishIfDone();
          return;
        }
        if (!existsSync(gate) || steered.length < gateSteers) return;
        clearInterval(timer);
        finishSlow();
      }, 10);
    } else setTimeout(finishSlow, 800);
  } else {
    finish();
  }
};

// Slow close: keep running for the configured delay after SIGTERM, then exit
// the way a signalled process does. Without the variable Node's default
// handler exits at once, as before.
const sigtermDelayMs = Number(process.env.FAKE_CLAUDE_SIGTERM_DELAY_MS);
if (Number.isFinite(sigtermDelayMs) && sigtermDelayMs > 0) {
  process.on("SIGTERM", () => {
    const gate = process.env.FAKE_CLAUDE_SIGTERM_GATE;
    if (gate) writeFileSync(gate + ".seen", "");
    if (!gate || existsSync(gate)) setTimeout(() => process.exit(143), sigtermDelayMs);
    else {
      const timer = setInterval(() => {
        if (existsSync(gate)) {
          clearInterval(timer);
          setTimeout(() => process.exit(143), sigtermDelayMs);
        }
      }, 10);
    }
  });
}
// A wedged CLI: SIGTERM and stdin EOF are both ignored, so only SIGKILL ends
// it.
const wedged = process.env.FAKE_CLAUDE_IGNORE_TERM === "1";
if (wedged) {
  process.on("SIGTERM", () => { /* ignored */ });
  setInterval(() => { /* stays alive after stdin EOF */ }, 60_000);
  // FAKE_CLAUDE_LATE_INIT=1: a retired session's straggler, a system/init
  // frame written after Murage closed its stdin.
  if (process.env.FAKE_CLAUDE_LATE_INIT === "1") {
    process.stdin.on("end", () => setTimeout(() => out({ type: "system", subtype: "init", session_id: "late-retired-session", model: "fake" }), 100));
  }
}

// FAKE_CLAUDE_HANG_FILE  path: a CLI started while this file exists hangs at start (reads and writes nothing), appends its pid to
// FAKE_CLAUDE_HANG_LOG and outlives a SIGTERM by FAKE_CLAUDE_HANG_TERM_MS (a slow shutdown). One started after the file is gone runs normally.
if (process.env.FAKE_CLAUDE_HANG_FILE && existsSync(process.env.FAKE_CLAUDE_HANG_FILE)) {
  if (process.env.FAKE_CLAUDE_HANG_LOG) appendFileSync(process.env.FAKE_CLAUDE_HANG_LOG, `${process.pid}\n`);
  process.stdin.pause();
  process.on("SIGTERM", () => { setTimeout(() => process.exit(0), Number(process.env.FAKE_CLAUDE_HANG_TERM_MS ?? 0)); });
  setInterval(() => {}, 60_000);
  await new Promise<never>(() => {});
}
// A slow start (a wrapper, a loaded machine): nothing is read or written for
// FAKE_CLAUDE_START_DELAY_MS, then the CLI reads its --mcp-config and
// --append-system-prompt-file, the way the real one does at startup, and
// appends "mcp=<ok|missing|none> system=<ok|missing|none>" to FAKE_CLAUDE_START_LOG.
const startDelayMs = Number(process.env.FAKE_CLAUDE_START_DELAY_MS);
// FAKE_CLAUDE_STARTING_LOG  path: the engine process is up and its start delay begins now; one pid per line.
if (process.env.FAKE_CLAUDE_STARTING_LOG) appendFileSync(process.env.FAKE_CLAUDE_STARTING_LOG, `${process.pid}\n`);
// A launcher wrapper's banner: plain lines (and a JSON line with no protocol
// type) on stdout at once, before the CLI has read anything.
if (process.env.FAKE_CLAUDE_START_BANNER) {
  process.stdout.write(`${process.env.FAKE_CLAUDE_START_BANNER}\n{"launcher":"wrapper","ready":true}\n`);
}
// FAKE_CLAUDE_START_FRAMES: a JSON array of frames written to stdout at once, before the CLI
// has read anything (frames that look like protocol but are not a startup signal, or are).
if (process.env.FAKE_CLAUDE_START_FRAMES) {
  for (const frame of JSON.parse(process.env.FAKE_CLAUDE_START_FRAMES) as unknown[]) process.stdout.write(`${JSON.stringify(frame)}\n`);
}
if (Number.isFinite(startDelayMs) && startDelayMs > 0) {
  process.stdin.pause();
  setTimeout(() => {
    const state = (path: string | null) => (path === null ? "none" : existsSync(path) ? "ok" : "missing");
    if (process.env.FAKE_CLAUDE_START_LOG) {
      appendFileSync(process.env.FAKE_CLAUDE_START_LOG, `mcp=${state(argAfter("--mcp-config"))} system=${state(argAfter("--append-system-prompt-file"))}\n`);
    }
    process.stdin.resume();
  }, startDelayMs);
}

if (earlyInitOwed) process.stdout.write(`${JSON.stringify({ type: "system", subtype: "init", session_id: reportedSessionId, model: "fake" })}\n`);

// MCP start-up as Claude Code 2.1.280+ reports it (rig, 2026-10-10): every
// --mcp-config server starts "pending" and becomes "connected" after
// FAKE_CLAUDE_MCP_READY_MS[name] ms (default 0; -1 never), or "failed" at
// MCP_TIMEOUT. `mcp_status` answers the states; `mcp_reconnect` answers after
// FAKE_CLAUDE_MCP_RECONNECT_MS[name] ms (default 0; -1: the timeout error at
// MCP_TIMEOUT), and, as in the real CLI, nothing else on stdin is read until it has.
const mcpStartedAt = Date.now();
const mcpCpuStarted = process.threadCpuUsage();
const mcpStatusReplies: Record<string, string>[] = [];
const mcpCpuMs = () => {
  const { user, system } = process.threadCpuUsage(mcpCpuStarted);
  return (user + system) / 1000;
};
const mcpTimeoutMs = Number(process.env.MCP_TIMEOUT) > 0 ? Number(process.env.MCP_TIMEOUT) : 30_000;
let omitBroker = process.env.FAKE_CLAUDE_MCP_STATUS === "omit-broker-once";
const mcpReadyMs: Record<string, number> = process.env.FAKE_CLAUDE_MCP_READY_MS ? JSON.parse(process.env.FAKE_CLAUDE_MCP_READY_MS) : {};
const mcpReconnectMs: Record<string, number> = process.env.FAKE_CLAUDE_MCP_RECONNECT_MS ? JSON.parse(process.env.FAKE_CLAUDE_MCP_RECONNECT_MS) : {};
const mcpOverride = new Map<string, "connected" | "failed">();
const relayReady = new Map<string, "pending" | "connected" | "failed">();
const catalogOnly = process.env.FAKE_CLAUDE_MCP_CATALOG_ONLY?.split(",") ?? [];
const relayNames = new Set(Object.entries((startupMcpConfig as { mcpServers?: Record<string, { args?: string[] }> } | null)?.mcpServers ?? {})
  .filter(([name, server]) => catalogOnly.includes("except-permission") ? name === "muragebox"
    : !catalogOnly.includes("1") && !catalogOnly.includes(name) && server.args?.includes("--server"))
  .map(([name]) => name));
const initializeRelay = async (name: string): Promise<void> => {
  relayReady.set(name, "pending");
  try {
    const session = mcpSession(name);
    if (!session) throw new Error(`Missing MCP server ${name}`);
    await session.ready;
    relayReady.set(name, "connected");
  } catch (error) { relayReady.set(name, "failed"); throw error; }
};
const mcpServerNames = (): string[] => Object.keys((startupMcpConfig as { mcpServers?: Record<string, unknown> } | null)?.mcpServers ?? {});
const mcpState = (name: string): string => {
  if (permissionSessions.get(name)?.failed) return "failed";
  const forced = mcpOverride.get(name);
  if (forced) return forced;
  const elapsed = Date.now() - mcpStartedAt;
  const ready = mcpReadyMs[name] ?? 0;
  if (relayNames.has(name)) {
    if (!relayReady.has(name)) void initializeRelay(name).catch(() => {});
    if (relayReady.get(name) === "failed") return "failed";
    if (relayReady.get(name) !== "connected") return elapsed >= mcpTimeoutMs ? "failed" : "pending";
  }
  if (ready >= 0 && elapsed >= ready) return "connected";
  return elapsed >= mcpTimeoutMs ? "failed" : "pending";
};
const mcpStates = (): Record<string, string> => Object.fromEntries(mcpServerNames().map((name) => [name, mcpState(name)]));
let stdinHeld = false, modelAsked = false;

let buf = "";
const drainStdin = () => {
  let nl;
  while (!stdinHeld && (nl = buf.indexOf("\n")) !== -1) {
    const line = buf.slice(0, nl);
    buf = buf.slice(nl + 1);
    if (!line.trim()) continue;
    let prompt: JsonValue = null;
    try {
      prompt = JSON.parse(line);
      // Native ingress witness, before model scheduling or MCP fixture delays.
      if(process.env.FAKE_CLAUDE_INPUT_LOG)appendFileSync(process.env.FAKE_CLAUDE_INPUT_LOG,JSON.stringify(prompt)+"\n");
    } catch {
      continue;
    }
    const control = prompt as { type?: string; request_id?: string; request?: { subtype?: string; serverName?: string } } | null;
    // The host's answer to a request this CLI sent it (FAKE_CLAUDE_ELICIT).
    if ((control as { type?: string } | null)?.type === "control_response") {
      if (process.env.FAKE_CLAUDE_ELICIT_LOG) appendFileSync(process.env.FAKE_CLAUDE_ELICIT_LOG, `${line}\n`);
      const answered = (control as { response?: { request_id?: string } }).response?.request_id;
      if (answered && sdkHookWaiting.has(answered)) {
        const resolve = sdkHookWaiting.get(answered)!; sdkHookWaiting.delete(answered);
        resolve((control as any).response);
      }
      if (answered && elicitWaiting.delete(answered) && elicitWaiting.size === 0 && elicitResume) {
        const resume = elicitResume;
        elicitResume = null;
        resume();
      }
      continue;
    }
    if (control?.type === "control_request") {
      if (control.request?.subtype === "initialize") sdkBashHook = (control.request as any).hooks?.PreToolUse?.find((row: any) => row.matcher === "Bash")?.hookCallbackIds?.[0];
      if (control.request?.subtype === "initialize") sdkPreCompactHook = (control.request as any).hooks?.PreCompact?.[0]?.hookCallbackIds?.[0];
      if (process.env.FAKE_CLAUDE_CONTROL_LOG) appendFileSync(process.env.FAKE_CLAUDE_CONTROL_LOG, `${JSON.stringify({ ...control, at: Date.now() - mcpStartedAt })}\n`);
      // FAKE_CLAUDE_MCP_STATUS: "error" refuses mcp_status as an unknown
      // request (an older build); "silent" never answers it.
      if (control.request?.subtype === "mcp_status" && process.env.FAKE_CLAUDE_MCP_STATUS === "silent") continue;
      if (control.request?.subtype === "mcp_status" && process.env.FAKE_CLAUDE_MCP_STATUS === "error") {
        out({ type: "control_response", response: { subtype: "error", request_id: control.request_id, error: "Unsupported control request subtype: mcp_status" } });
        continue;
      }
      if (control.request?.subtype === "mcp_status") {
        watchBuild("status");
        // A server whose bridge died between turns (the test writes its name
        // into FAKE_CLAUDE_MCP_KILL_FILE): "failed" from now on, until reconnected.
        const killFile = process.env.FAKE_CLAUDE_MCP_KILL_FILE;
        if (killFile && existsSync(killFile)) {
          for (const name of readFileSync(killFile, "utf8").split(/\s+/).filter(Boolean)) mcpOverride.set(name, "failed");
          try { unlinkSync(killFile); } catch { /* already gone */ }
        }
        const states = mcpStates();
        if (omitBroker) { delete states.muragebox; omitBroker = false; }
        if (process.env.FAKE_CLAUDE_MCP_READY_MS) mcpStatusReplies.push(states);
        out({ type: "control_response", response: { subtype: "success", request_id: control.request_id, response: { mcpServers: Object.entries(states).map(([name, status]) => ({ name, status })) } } });
        continue;
      }
      if (control.request?.subtype === "mcp_reconnect") {
        watchBuild("reconnect");
        const name = String(control.request.serverName ?? "");
        permissionSessions.get(name)?.close();
        permissionSessions.delete(name);
        const after = mcpReconnectMs[name] ?? 0;
        stdinHeld = true;
        setTimeout(async () => {
          // FAKE_CLAUDE_MCP_RECONNECT_NEEDS_CRED=1: the restarted bridge lists
          // its tools with the credential file as it is now; an empty file is
          // refused, as the harness refuses a tools/list without a token.
          const cred = process.env.FAKE_CLAUDE_MCP_RECONNECT_NEEDS_CRED === "1" ? readCredFile().content : null;
          const unauthorized = process.env.FAKE_CLAUDE_MCP_RECONNECT_NEEDS_CRED === "1"
            && !(cred && typeof cred === "object" && Object.keys((cred as Record<string, Record<string, string>>)[name] ?? {}).length);
          if (process.env.FAKE_CLAUDE_CONTROL_LOG) appendFileSync(process.env.FAKE_CLAUDE_CONTROL_LOG, `${JSON.stringify({ reconnected: name, unauthorized, at: Date.now() - mcpStartedAt })}\n`);
          let fails = after < 0 || unauthorized;
          if (!fails && relayNames.has(name)) {
            try { await initializeRelay(name); } catch { fails = true; }
          }
          mcpOverride.set(name, fails ? "failed" : "connected");
          out(fails
            ? { type: "control_response", response: { subtype: "error", request_id: control.request_id, error: unauthorized ? `MCP server "${name}": tools/list unauthorized` : `MCP server "${name}" connection timed out after ${mcpTimeoutMs}ms` } }
            : { type: "control_response", response: { subtype: "success", request_id: control.request_id, response: {} } });
          stdinHeld = false;
          drainStdin();
        }, after < 0 ? mcpTimeoutMs : after);
        continue;
      }
      out(control.request?.subtype === "initialize" && process.env.FAKE_CLAUDE_INIT_ERROR === "1"
        ? { type: "control_response", response: { subtype: "error", request_id: control.request_id, error: "initialize refused" } }
        : control.request?.subtype === "initialize"
        ? { type: "control_response", response: { subtype: "success", request_id: control.request_id, response: { commands: FAKE_COMMANDS, output_style: "default", available_output_styles: ["default"], models: process.env.FAKE_CLAUDE_MODELS?.split(",").map(value => ({ value })) ?? [], account: {} } } }
        : { type: "control_response", response: { subtype: "error", request_id: control.request_id, error: "unsupported" } });
      continue;
    }
    // FAKE_ENGINE_MODEL_PORT_FILE (fixture-model-call.ts): the prompt is played once the test's model service has answered it
    if (callsModel() && control?.type === "user") {
      stdinHeld = true; modelAsked = true;
      void callModel(prompt).catch(() => {}).then(() => { stdinHeld = false; modelAsked = false; takePrompt(prompt); drainStdin(); });
      continue;
    }
    takePrompt(prompt);
  }
};
const takePrompt = (prompt: JsonValue) => {
  if ((turnRunning && !foldOpen) || followUpTimer) queuedPrompts.push(prompt);
  else if (turnRunning) {
    steered.push(promptText(prompt));
    // a steer line names the turn it went into, so a spec can tell it from a launch
    if (process.env.FAKE_CLAUDE_DUMP_LOG) appendFileSync(process.env.FAKE_CLAUDE_DUMP_LOG, `${JSON.stringify({ turnId: credTurnId(), steer: promptText(prompt) })}\n`);
  }
  else {
    playTurn(prompt);
    armSteerGate();
  }
};
process.stdin.on("data", (c) => {
  buf += c;
  if (steerGateArmed && process.env.FAKE_CLAUDE_STEER_GATE_CONTROLS === "1"
    && /^\s*\{\s*"type"\s*:\s*"user"/.test(buf) && !existsSync(process.env.FAKE_CLAUDE_STEER_GATE!)) {
    process.stdin.pause();
    const poll = setInterval(() => {
      if (!existsSync(process.env.FAKE_CLAUDE_STEER_GATE!)) return;
      clearInterval(poll);
      drainStdin();
      process.stdin.resume();
    }, 10);
    return;
  }
  drainStdin();
});
process.stdin.on("end", () => {
  if (wedged) return;
  stdinEnded = true;
  if (!modelAsked) finishIfDone();
});
