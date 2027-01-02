#!/usr/bin/env -S node --experimental-strip-types
import "../shared/win-hide-child-process.mjs";
import { withHideInherit } from '../shared/win-hide-child-process.mjs';
// Thin, agent-friendly CLI over the same guarded MCP operations exposed to
// external clients. It deliberately owns no second API client or wait loop.
import { createHash } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { request as httpRequest } from "node:http";
import { closeSync, copyFileSync, existsSync, mkdirSync, readdirSync, mkdtempSync, openSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs, type ParseArgsOptionsConfig } from "node:util";

import { handleToolCall, request, validateBaseUrl } from "./mcp-server.ts";
import { readMcpAccessKey } from "../server/mcp-access.ts";
import { removeTempDir, removeTempDirSync } from "../server/testing/cleanup.ts";
import { stopFixtureServer } from "../server/testing/platform-fixtures.ts";
import { freePortBlock } from "../server/testing/ports.ts";
import { endedByUs, portTaken } from "../server/testing/own-ports.ts";
import { gitBashPath } from "../server/tool-discovery.ts";
import { TERMS_VERSION } from "../shared/terms.ts";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const FAKE_CLI = join(ROOT, "server", "testing", "fake-claude-cli.ts");
/** The executable launchVerificationServer names for the fake engine on POSIX (see there). */
export const FAKE_ENGINE_NAME = "fake-claude-engine";
const MUTATING = new Set(["new-bot", "new-channel", "send", "send-channel", "interrupt"]);

/** Data folders of the verification servers this process launched, by origin,
 * so a call to one of them finds its access key without every caller passing
 * the folder (audit C5). */
const fixtureDataDirs = new Map<string, string>();

// Native grant producer: scperf-p1. Verification-server consumer: c4-misc-d.
// The unit exclusion stub cannot enforce grants for a real server's workers.
// Keep the compiled addon outside every server's disposable data directory so
// sequential fixtures never inherit the path of an already closed fixture.
let verificationMeter: Promise<string> | undefined;
function verificationMeterPath(): Promise<string> {
  return verificationMeter ??= (async () => {
    const directory = mkdtempSync(join(tmpdir(), "murage-verification-meter-"));
    try {
      const { prepareMemoryMeterFixture } = await import("../server/memory/testing/native-meter-fixture.ts");
      prepareMemoryMeterFixture(directory);
      const { ioMeterNativePath } = await import("../server/io-meter.ts");
      const path = ioMeterNativePath();
      if (!path) throw new Error("Verification server native meter is unavailable");
      process.once("exit", () => removeTempDirSync(directory));
      return path;
    } catch (error) {
      await removeTempDir(directory);
      verificationMeter = undefined;
      throw error;
    }
  })();
}

export class ControlMurageError extends Error {
  readonly hint?: string;

  constructor(message: string, hint?: string) {
    super(message);
    this.hint = hint;
  }
}

type ToolCaller = typeof handleToolCall;
type Requester = typeof request;

export interface ControlMurageDependencies {
  callTool?: ToolCaller;
  request?: Requester;
  env?: NodeJS.ProcessEnv;
}

const HELP = `control-murage — verify a running Murage instance through its shared MCP core

read-only:
  doctor [--url URL]
  bots [--url URL]
  channels [--url URL]
  models [--url URL]
  messages --bot ID [--limit 30] [--url URL]
  messages --channel ID [--limit 30] [--url URL]
  wait --bot ID [--timeout 30] [--url URL]
  wait --channel ID [--timeout 30] [--url URL]

mutating (an explicit --url or MURAGE_URL/MURAGE_PORT is required):
  new-bot --name NAME [--url URL]
  new-channel --name NAME --members ID,ID [--url URL]
  send --bot ID --text TEXT [--dry-run] [--url URL]
  send-channel --channel ID --text TEXT [--dry-run] [--url URL]
  interrupt --bot ID [--dry-run] [--url URL]
  interrupt --channel ID [--dry-run] [--url URL]

isolated fixture:
  node --experimental-strip-types scripts/control-murage.ts launch

Output is JSON. launch owns a temporary fake-engine server until interrupted.`;

const commonOptions = {
  url: { type: "string" },
} satisfies ParseArgsOptionsConfig;

function parse(
  command: string,
  args: string[],
  options: ParseArgsOptionsConfig = {},
): Record<string, unknown> & { url?: string } {
  try {
    return parseArgs({
      args,
      options: { ...commonOptions, ...options },
      strict: true,
      allowPositionals: false,
    }).values as Record<string, unknown> & { url?: string };
  } catch (error) {
    throw new ControlMurageError(
      error instanceof Error ? error.message : String(error),
      `run control-murage help for the ${command} syntax`,
    );
  }
}

function required(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw new ControlMurageError(`${name} is required`);
  return value.trim();
}

function positiveInteger(value: unknown, name: string, fallback: number, maximum: number): number {
  if (value === undefined) return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > maximum) {
    throw new ControlMurageError(`${name} must be an integer from 1 to ${maximum}`);
  }
  return parsed;
}

function configuredUrl(raw: unknown, env: NodeJS.ProcessEnv, requiredForMutation: boolean): string | undefined {
  const explicit = typeof raw === "string" && raw.trim()
    ? raw.trim()
    : env.MURAGE_URL?.trim() || (env.MURAGE_PORT ? `http://127.0.0.1:${env.MURAGE_PORT}` : "");
  if (!explicit) {
    if (requiredForMutation) {
      throw new ControlMurageError(
        "mutating commands require an explicit Murage instance",
        "start `control-murage launch`, then pass its URL with --url",
      );
    }
    return undefined;
  }
  return validateBaseUrl(explicit);
}

function target(values: Record<string, unknown>): { type: "bot" | "channel"; id: string } {
  const bot = typeof values.bot === "string" ? values.bot.trim() : "";
  const channel = typeof values.channel === "string" ? values.channel.trim() : "";
  if (Boolean(bot) === Boolean(channel)) {
    throw new ControlMurageError("provide exactly one of --bot ID or --channel ID");
  }
  return bot ? { type: "bot", id: bot } : { type: "channel", id: channel };
}

function dryRun(command: string, values: Record<string, unknown>, tool: string, args: Record<string, unknown>) {
  return values["dry-run"] === true ? { ok: true, dryRun: true, command, tool, arguments: args } : null;
}

/** Map friendly CLI commands onto the already-tested MCP tool boundary. */
export async function runControlMurage(
  argv: string[],
  dependencies: ControlMurageDependencies = {},
): Promise<unknown> {
  const [command = "help", ...args] = argv;
  if (command === "help" || command === "--help" || command === "-h") return HELP;
  if (command === "launch") throw new ControlMurageError("launch is available only from the executable CLI");

  const env = dependencies.env ?? process.env;
  const callTool = dependencies.callTool ?? handleToolCall;
  const requester = dependencies.request ?? request;
  const mutation = MUTATING.has(command);
  // The harness answers conversation routes only to a caller that proved who
  // it is (audit C5). This CLI proves itself with the key the harness keeps in
  // its data folder: MURAGE_DATA_DIR names a verification server's folder, and
  // it is only ever sent to a loopback instance.
  const accessKey = (url: string) => {
    if (env.MURAGE_TOKEN?.trim()) return undefined;
    return readMcpAccessKey(fixtureDataDirs.get(url) ?? (env.MURAGE_DATA_DIR?.trim() || join(homedir(), ".murage")));
  };
  const isLoopback = (url: string) => ["127.0.0.1", "localhost", "::1"].includes(new URL(url).hostname.replace(/^\[|\]$/g, ""));
  const call = async (tool: string, input: Record<string, unknown>, rawUrl: unknown) => {
    const url = configuredUrl(rawUrl, env, mutation);
    const key = url && isLoopback(url) ? accessKey(url) : undefined;
    const withKey = (options: RequestInit): RequestInit => {
      if (!key) return options;
      const headers = new Headers(options.headers);
      if (!headers.has("Authorization")) headers.set("Authorization", `Bearer ${key}`);
      return { ...options, headers };
    };
    const fetcher = url
      ? (path: string, options: RequestInit = {}) => requester(path, withKey(options), url)
      : (path: string, options: RequestInit = {}) => requester(path, withKey(options));
    return callTool(tool, input, fetcher);
  };

  if (command === "doctor") {
    const values = parse(command, args);
    const endpoint = configuredUrl(values.url, env, false);
    const [rawHealth, models] = await Promise.all([
      call("get_system_health", {}, values.url),
      call("list_available_models", {}, values.url),
    ]);
    const health = rawHealth as { status: string; endpoint?: string; app: string; packaged: boolean };
    const instances = (models as { instances?: Array<{ instanceId?: string; snapshot?: { state?: string } }> }).instances ?? [];
    return {
      ok: health.app === "murage"
        && instances.some((instance) => instance.snapshot?.state === "available"),
      health: endpoint ? { ...health, endpoint } : health,
      availableEngines: instances
        .filter((instance) => instance.snapshot?.state === "available")
        .map((instance) => instance.instanceId),
      instances,
    };
  }

  if (command === "bots" || command === "channels" || command === "models") {
    const values = parse(command, args);
    const tool = command === "bots" ? "list_bots" : command === "channels" ? "list_channels" : "list_available_models";
    return call(tool, {}, values.url);
  }

  if (command === "new-bot") {
    const values = parse(command, args, {
      name: { type: "string" },
      title: { type: "string" },
      section: { type: "string" },
    });
    return call("create_bot", {
      name: required(values.name, "--name"),
      ...(values.title ? { title: values.title } : {}),
      ...(values.section ? { section: values.section } : {}),
    }, values.url);
  }

  if (command === "new-channel") {
    const values = parse(command, args, {
      name: { type: "string" },
      members: { type: "string" },
      section: { type: "string" },
    });
    const memberIds = required(values.members, "--members").split(",").map((id) => id.trim()).filter(Boolean);
    if (!memberIds.length || new Set(memberIds).size !== memberIds.length) {
      throw new ControlMurageError("--members must contain unique comma-separated bot IDs");
    }
    return call("create_channel", {
      name: required(values.name, "--name"),
      member_ids: memberIds,
      ...(values.section ? { section: values.section } : {}),
    }, values.url);
  }

  if (command === "send" || command === "send-channel") {
    const values = parse(command, args, {
      bot: { type: "string" },
      channel: { type: "string" },
      text: { type: "string" },
      "dry-run": { type: "boolean", default: false },
    });
    const expected = command === "send" ? "bot" : "channel";
    const destination = target(values);
    if (destination.type !== expected) throw new ControlMurageError(`${command} requires --${expected} ID`);
    const tool = expected === "bot" ? "send_bot_message" : "send_channel_message";
    const input = { [`${expected}_id`]: destination.id, text: required(values.text, "--text") };
    return dryRun(command, values, tool, input) ?? call(tool, input, values.url);
  }

  if (command === "wait" || command === "messages" || command === "interrupt") {
    const values = parse(command, args, {
      bot: { type: "string" },
      channel: { type: "string" },
      timeout: { type: "string" },
      limit: { type: "string" },
      "dry-run": { type: "boolean", default: false },
    });
    const destination = target(values);
    if (command === "wait") {
      return call("wait_for_conversation", {
        target_type: destination.type,
        target_id: destination.id,
        timeout_seconds: positiveInteger(values.timeout, "--timeout", 30, 120),
      }, values.url);
    }
    if (command === "messages") {
      const tool = destination.type === "bot" ? "get_bot_messages" : "get_channel_messages";
      return call(tool, {
        [`${destination.type}_id`]: destination.id,
        limit: positiveInteger(values.limit, "--limit", 30, 200),
      }, values.url);
    }
    const tool = "interrupt_conversation";
    const input = { target_type: destination.type, target_id: destination.id };
    return dryRun(command, values, tool, input) ?? call(tool, input, values.url);
  }

  throw new ControlMurageError(`unknown command ${JSON.stringify(command)}`, "run control-murage help");
}

export interface VerificationServer {
  info: { url: string; pid: number; dataDir: string; logPath: string };
  fixtureDumpPath: string;
  /** With `turnLog`: one JSON line per engine turn (bot, thread, prompt text), FAKE_CLAUDE_DUMP_LOG. */
  fixtureTurnLogPath: string;
  /** With `dumpLog`: every fixture dump (the latest-turn file's content) as one JSON line per dumped turn, FAKE_CLAUDE_DUMP_HISTORY. */
  fixtureDumpLogPath: string;
  /** Writing a file named after a held fake CLI's pid here lets that turn finish normally. */
  fixtureFinishGateDir: string;
  child: ChildProcess;
  /** Stop the owned process and reload its same isolated profile without reseeding; with a checkout path, start that build's server
   *  on the same data folder instead (an upgrade or a rollback). */
  restart(serverRoot?: string): Promise<void>;
  /** Stop the owned process and keep its data folder for inspection; close() still removes it. */
  stop(): Promise<void>;
  close(): Promise<void>;
}

/** Start one foreground-owned, fake-engine server with no access to user data. */
/** Record this build's What's new page as already shown in a fixture data
 * folder, before its server starts. A fixture workspace otherwise reads as an
 * update from before 0.1.59 (server/whats-new.ts) and the page opens over
 * whatever a spec is driving. */
export function seedWhatsNewSeen(dataDir: string): void {
  const version = (JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as { version: string }).version;
  writeFileSync(join(dataDir, "whats-new.json"), `${JSON.stringify({ seen: [version], lastVersion: version }, null, 2)}\n`, { mode: 0o600 });
}

/** Record the current Terms of Service version as accepted in a fixture data
 * folder, before its server starts: a fixture install has no one to tick the
 * box (server/terms.ts), and the screen would stand over whatever a spec is
 * driving. */
export function seedTermsAccepted(dataDir: string): void {
  writeFileSync(join(dataDir, "terms-acceptance.json"), `${JSON.stringify({ accepted: [{ version: TERMS_VERSION, acceptedAt: new Date().toISOString() }] }, null, 2)}\n`, { mode: 0o600 });
}

/** How long a fixture server may take to answer its health check. Loaded
 * machines (a build running beside it) need far more than the old 20 s. */
export const DEFAULT_READY_TIMEOUT_MS = 120_000;

/** The allowance: the option, else MURAGE_VERIFY_READY_TIMEOUT_MS when it is a
 * positive whole number of milliseconds, else the default. */
export function verificationReadyTimeoutMs(options: { readyTimeoutMs?: number }, env: NodeJS.ProcessEnv = process.env): number {
  if (options.readyTimeoutMs !== undefined) return options.readyTimeoutMs;
  const raw = env.MURAGE_VERIFY_READY_TIMEOUT_MS;
  return raw && /^[1-9][0-9]*$/.test(raw) ? Number(raw) : DEFAULT_READY_TIMEOUT_MS;
}

/** One health probe on its own connection, closed when it is answered. A
 * pooled keep-alive socket left by a probe is closed by the server's idle
 * timer, and the caller's first request can land on it while it is closing
 * (read ECONNRESET). The server only answers after its listener is open, so
 * readiness itself is not declared early. */
export async function probeVerificationHealth(url: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
  return (await verificationHealth(url, timeoutMs, signal))?.app === "murage";
}

function verificationHealth(url: string, timeoutMs: number, signal?: AbortSignal): Promise<{ app?: string; pid?: number } | null> {
  return new Promise((resolve) => {
    const req = httpRequest(`${url}/api/health`, { agent: false, headers: { connection: "close" }, timeout: timeoutMs, signal }, (res) => {
      if (res.statusCode !== 200) { res.resume(); resolve(null); return; }
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
        catch { resolve(null); }
      });
      res.on("error", () => resolve(null));
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
    req.end();
  });
}

/** The verification engine's config.json entry, as a fresh fixture's owner would add it (`freshInstall`). */
export function verificationInstances(cli: string) {
  // Fresh fixture config can name the POSIX launcher alias that Windows never creates.
  if (process.platform === "win32" && basename(cli) === FAKE_ENGINE_NAME && !existsSync(cli)) cli = FAKE_CLI;
  return { verification: { driver: "claudeAgent", displayName: "Verification fixture", config: { cli } } };
}

/** Where a fixture Cloud home's proxy door listens: a socket file, or on Windows (which refuses socket files) a named pipe of this folder. */
const verificationProxyPath = (dataDir: string): string => process.platform === "win32"
  ? `\\\\.\\pipe\\murage-verification-proxy-${createHash("sha256").update(dataDir).digest("hex").slice(0, 32)}` : join(dataDir, ".verification-proxy.sock");

/** A launch whose ports were not its own (see launchVerificationServer). */
class VerificationPortTaken extends Error {}

/** freePortBlock probes the pair and lets it go before the child binds it, so another suite's server can take either
 *  port in that gap (H88): the child then dies with EADDRINUSE while /api/health answers for the other server, or it
 *  serves without its webhook receiver and every credential URL it hands out points at the other server. A launch
 *  whose ports are not its own is thrown away whole (its data folder too: instrumentation and seeds expect a fresh
 *  one) and done again on a fresh pair, three times at most. Only a proven collision is done again (another pid answers,
 *  or the child's log says EADDRINUSE on that very port); any other failure throws at once, never hidden by a retry. */
export async function launchVerificationServer(
  parentEnv: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
  options: Parameters<typeof launchVerificationServerOnce>[2] = {},
): Promise<VerificationServer> {
  for (let attempt = 1; ; attempt++) {
    try { return await launchVerificationServerOnce(parentEnv, signal, options); }
    catch (error) { if (!(error instanceof VerificationPortTaken) || attempt === 3 || signal?.aborted) throw error; }
  }
}

async function launchVerificationServerOnce(
  parentEnv: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
  options: {
    instrumentationSource?: string;
    /** Qualify the complete spend-pause flow in this isolated child while release admission stays off. */
    qualifySpendPause?: boolean;
    cloud?: { publicOrigin: string; bootstrapSecret: string };
    /** Fixture startup allowance for slow filesystems or a loaded machine; does
     *  not change turn deadlines. Default 120 s, or MURAGE_VERIFY_READY_TIMEOUT_MS. */
    readyTimeoutMs?: number;
    portRange?: { from: number; span: number };
    /** Extra MURAGE_ANNOUNCEMENTS_* variables, e.g. a loopback stub feed, or
     *  a companion launch proof for a test standing in for the phone's door, or
     *  the fake engine's scripted background-helper run (see __fixture_background__
     *  in server/testing/fake-claude-cli.ts), or an owned test native meter. */
    env?: Partial<Record<"MURAGE_ANNOUNCEMENTS_URL" | "MURAGE_ANNOUNCEMENTS_TEST_KEY" | "MURAGE_COMPANION_TOKEN" | "FAKE_CLAUDE_BG_STAGGER_DIR" | "FAKE_CLAUDE_BG_TASKS" | "FAKE_CLAUDE_BG_ASKS" | "FAKE_CLAUDE_BG_LOG" | "NODE_ENV" | "MURAGE_ENGINE_EXCLUSION_PATH" | "MURAGE_MEMORY_MODEL_DIR" | "FAKE_CLAUDE_PERM_INPUT" | "FAKE_CLAUDE_NO_CACHE" | "MURAGE_TEST_WEB_READ" | "MURAGE_CREDENTIAL_STORE" | "MURAGE_CREDENTIAL_STORE_CAUSE" | "FAKE_CLAUDE_HOLD_MARKER" | "FAKE_CLAUDE_HOLD_GATE" | "MURAGE_TEST_ACCOUNT_RELOAD_FAIL" | "FAKE_CLAUDE_HOLD_SEEN" | "FAKE_CLAUDE_MODE" | "FAKE_CLAUDE_DUMP_EACH_TURN", string>>;
    /** Give the child a HOME outside its data folder, so everything at the
     * data folder's root is Murage's own (data-dir-inventory.test.ts). */
    separateHome?: boolean;
    /** Uploads require a real data/tmp directory, separate from Windows scratch. */
    separateWindowsTemp?: boolean;
    /** "seen" (the default): this build's What's new page counts as already
     * shown, as it would be for anyone past their first day on it. A fixture
     * workspace otherwise reads as an update from before 0.1.59 and the page
     * opens over every spec. "pending" keeps the real first-launch answer. */
    whatsNew?: "seen" | "pending";
    /** "accepted" (the default): the current terms are on record, as for an
     * install past its first screen. "pending" keeps the real first-run answer. */
    terms?: "accepted" | "pending";
    /** Record every engine turn (`fixtureTurnLogPath`) and answer the turns with these scripted replies in order,
     * across fresh CLI processes, so a spec can tell which turn answered what. */
    turnLog?: { replies: string[] };
    /** Keep every fake engine dump in order (`fixtureDumpLogPath`), not only the latest turn's file: a spec whose turns
     * overlap other bots' turns finds its own turn there. */
    dumpLog?: boolean;
    /** Run another build's server (a checkout of an earlier release with the same lockfile) on this data folder; `restart(<this checkout>)` then
     *  opens the same folder with this build, as an upgrade does. Only server/index.ts runs from there: the fake engine, the preload and the
     *  fixture seeds stay this checkout's. Default: this checkout. */
    serverRoot?: string;
    /** Start as a brand-new install: no config.json before the first boot (F33 reads its absence), so the verification engine is
     *  not configured yet. The fixture CLI is still written; `verificationInstanceConfig(fixture)` is the entry an owner adds later. */
    freshInstall?: boolean;
    /** Files written into the data folder before the first boot (relative name -> contents), e.g. an earlier version's bots.json. */
    seedFiles?: Record<string, string>;
  } = {},
): Promise<VerificationServer> {
  const exclusionStub = join(ROOT, "server", "testing", "engine-exclusion-stub.cjs");
  const nativeMeter = process.platform !== "win32" && parentEnv.NODE_ENV === "test"
    && parentEnv.MURAGE_TEST_DOOR_TOKEN && parentEnv.MURAGE_ENGINE_EXCLUSION_PATH === exclusionStub
    ? await verificationMeterPath() : undefined;
  if (nativeMeter) parentEnv = { ...parentEnv, MURAGE_ENGINE_EXCLUSION_PATH: nativeMeter };
  const port = await freePortBlock([0, 1], options.portRange?.from, options.portRange?.span);
  if (signal?.aborted) throw new ControlMurageError("verification launch cancelled");
  const url = `http://127.0.0.1:${port}`;
  const dataDir = mkdtempSync(join(tmpdir(), "murage-verify-data-"));
  const home = options.separateHome ? mkdtempSync(join(tmpdir(), "murage-verify-home-")) : dataDir;
  const fixtureTemp = join(dataDir, "tmp");
  // The browser broker's Unix socket lives in <data>/bx-run when the path fits the 104-byte socket limit, else in
  // XDG_RUNTIME_DIR or TMPDIR. A macOS fixture data folder sits under the ~48-byte per-user temp folder and its TMPDIR
  // under that, so neither fits there; a short private runtime folder gives the server the fallback a real Mac has.
  const runtimeRoot = process.platform !== "win32" && Buffer.byteLength(join(dataDir, "bx-run", "browser-0123456789abcdef.sock")) > 103
    ? mkdtempSync(join(realpathSync("/tmp"), "mbe-scratch-")) : undefined; // "scratch" admits it to removeTempDir outside tmpdir()
  // The server binds two Unix sockets under its TMPDIR: the No limits delete guard's murage-exec-XXXXXX/wg-XXXXXX/s.sock
  // (wipe-guard/server.ts refuses 104 bytes or more) and, for Linux Full access, murage-power-XXXXXX/bus.sock (host-power.ts,
  // 108 bytes). A fixture data folder under macOS's per-user temp folder, or under a long checkout path (a CI runner's
  // /home/runner/work/<repo>/<repo>/server/...), puts them past the limit and those turns are refused. An owner's TMPDIR
  // (48 bytes on a Mac) fits both. So there the server gets a short link to the same folder; tests still read <data>/tmp.
  const shortTemp = process.platform !== "win32" && Buffer.byteLength(join(fixtureTemp, "murage-exec-XXXXXX", "wg-XXXXXX", "s.sock")) > 103
    ? mkdtempSync(join(realpathSync("/tmp"), "mbt-scratch-")) : undefined;
  // Windows has no second temp candidate for the native meter outside the protected data folder.
  const windowsTemp = process.platform === "win32" ? mkdtempSync(join(tmpdir(), "murage-verify-temp-")) : undefined;
  const childTemp = shortTemp ? join(shortTemp, "t") : windowsTemp ?? fixtureTemp;
  // A Cloud fixture listens on its door's Unix socket too (cloud-home/proxy-socket.ts). Under macOS's per-user temp folder that path
  // passes 104 bytes, the listen fails and the server exits before it is ready, so there the socket gets a short folder of its own.
  const proxyRoot = options.cloud && process.platform !== "win32" && Buffer.byteLength(join(dataDir, ".verification-proxy.sock")) > 103
    ? mkdtempSync(join(realpathSync("/tmp"), "mbp-scratch-")) : undefined;
  const removeFixtureDirs = async () => {
    await removeTempDir(dataDir);
    if (home !== dataDir) await removeTempDir(home);
    if (runtimeRoot) await removeTempDir(runtimeRoot);
    if (shortTemp) await removeTempDir(shortTemp);
    if (windowsTemp) await removeTempDir(windowsTemp);
    if (proxyRoot) await removeTempDir(proxyRoot);
  };
  const fixtureDumpPath = join(dataDir, "fake-claude-dump.json");
  const fixtureTurnLogPath = join(dataDir, "fake-claude-turns.jsonl");
  const fixtureDumpLogPath = join(dataDir, "fake-claude-dumps.jsonl");
  const fixtureFinishGateDir = join(dataDir, "finish-fake");
  try {
    if (windowsTemp && !options.separateWindowsTemp) symlinkSync(windowsTemp, fixtureTemp, "junction");
    else mkdirSync(fixtureTemp, { recursive: true });
    if (shortTemp) symlinkSync(fixtureTemp, childTemp);
  } catch (error) { await removeFixtureDirs(); throw error; }
  mkdirSync(fixtureFinishGateDir, { recursive: true });
  const evidenceDir = join(tmpdir(), "murage-verification-evidence");
  mkdirSync(evidenceDir, { recursive: true });
  let logPath = join(evidenceDir, `server-${Date.now()}-${process.pid}.log`);
  if ((options.whatsNew ?? "seen") === "seen") seedWhatsNewSeen(dataDir);
  if ((options.terms ?? "accepted") === "accepted") seedTermsAccepted(dataDir);
  // The fake engine answers --version like a real Claude Code install, which is one executable that runs wherever it is
  // named. fake-claude-cli.ts is a `#!/usr/bin/env node` script, and the child's PATH is empty, so whether its version
  // probe answers depended on a node sitting in a folder the server adds to that PATH (/usr/local/bin on a hosted
  // runner, absent from the Playwright image): with none the probe got nothing back and every turn was refused with
  // "Claude Code needs an update". The fixture names an executable that starts this very node on the script instead,
  // kept in the data folder the engine already reads its dump paths from. A Cloud fixture keeps the script itself:
  // the Cloud launcher refuses an engine under a folder others can write, as the temp root is.
  const fixtureCli = process.platform === "win32" || options.cloud ? FAKE_CLI : join(dataDir, FAKE_ENGINE_NAME);
  if (fixtureCli !== FAKE_CLI) {
    const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
    writeFileSync(fixtureCli, `#!/bin/sh\nexec ${quote(process.execPath)} ${quote(FAKE_CLI)} "$@"\n`, { mode: 0o755 });
  }
  if (!options.freshInstall) writeFileSync(join(dataDir, "config.json"), JSON.stringify({ instances: verificationInstances(fixtureCli) }, null, 2));
  for (const [name, contents] of Object.entries(options.seedFiles ?? {})) writeFileSync(join(dataDir, name), contents, { mode: 0o600 });

  let fixtureExclusion = parentEnv.MURAGE_ENGINE_EXCLUSION_PATH;
  if (parentEnv.NODE_ENV === "test" && parentEnv.MURAGE_TEST_DOOR_TOKEN) {
    // A spawned memory worker needs the real native byte-admission VFS.
    // The engine-lock stand-in cannot acknowledge checked background writes.
    try {
      const { prepareMemoryMeterFixture } = await import("../server/memory/testing/native-meter-fixture.ts");
      prepareMemoryMeterFixture(parentEnv.MURAGE_FIXTURE_IMPORT_ROOT ?? home);
      fixtureExclusion = process.env.MURAGE_ENGINE_EXCLUSION_PATH;
    } catch (error) { await removeFixtureDirs(); throw error; }
  }
  const childEnv: NodeJS.ProcessEnv = {};
  const platformKeys = new Set(["SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "LANG", "LC_ALL", "TZ"]);
  for (const [key, value] of Object.entries(parentEnv)) {
    const normalized = key.toUpperCase();
    if (value && platformKeys.has(normalized)) childEnv[normalized] = value;
  }
  Object.assign(childEnv, {
    HOME: home,
    USERPROFILE: home,
    APPDATA: join(home, "AppData", "Roaming"),
    LOCALAPPDATA: join(home, "AppData", "Local"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    TEMP: childTemp,
    TMP: childTemp,
    TMPDIR: childTemp,
    HERMES_HOME: join(home, ".hermes"),
    MURAGE_DATA_DIR: dataDir,
    ...(runtimeRoot ? { XDG_RUNTIME_DIR: runtimeRoot } : {}),
    MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
    MURAGE_PORT: String(port),
    MURAGE_WEBHOOK_PORT: String(port + 1),
    FAKE_CLAUDE_MODE: "happy",
    FAKE_CLAUDE_DUMP: fixtureDumpPath,
    FAKE_CLAUDE_FINISH_GATE_DIR: fixtureFinishGateDir,
    PATH: "",
    // A verification server never asks the real announcements feed.
    MURAGE_ANNOUNCEMENTS_URL: "off",
    // Nor the deployed push relay: a fixture's binding carries a made-up publisher token, the relay answers 401, and the
    // outbox then removes the binding with its queued rows (mobile-push-outbox.ts "gone"). Pushes stay queued here, where
    // a test reads them. A test with its own relay sets MURAGE_PUSH_RELAY_URL in options.env, which comes after.
    MURAGE_PUSH_RELAY_URL: "off",
    // The suite's stand-in for the companion door's launch secret (audit C5):
    // only a test run carries it, so a launcher outside one adds nothing.
    ...(parentEnv.MURAGE_TEST_DOOR_TOKEN ? { MURAGE_COMPANION_TOKEN: parentEnv.MURAGE_TEST_DOOR_TOKEN } : {}),
    // The suite's stand-in for the native engine-exclusion addon (server/testing/engine-exclusion-stub.cjs), which a deletion of
    // an engine's files needs before it changes anything. The override is honored only with NODE_ENV=test.
    ...(parentEnv.MURAGE_TEST_DOOR_TOKEN && fixtureExclusion ? { NODE_ENV: "test", MURAGE_ENGINE_EXCLUSION_PATH: fixtureExclusion } : {}),
    ...(options.turnLog ? {
      FAKE_CLAUDE_DUMP_EACH_TURN: "1",
      FAKE_CLAUDE_DUMP_LOG: fixtureTurnLogPath,
      FAKE_CLAUDE_REPLIES: JSON.stringify(options.turnLog.replies),
      FAKE_CLAUDE_REPLY_STATE: join(dataDir, "fake-claude-reply-state"),
    } : {}),
    ...(options.dumpLog ? { FAKE_CLAUDE_DUMP_HISTORY: fixtureDumpLogPath } : {}),
    ...options.env,
    ...(options.cloud ? { MURAGE_CLOUD_ROLE: "home", MURAGE_PUBLIC_ORIGIN: options.cloud.publicOrigin, MURAGE_CLOUD_SECRETS_FD: "3", MURAGE_TRUSTED_PROXY: `unix:${verificationProxyPath(proxyRoot ?? dataDir)}` } : {}),
  });
  // Windows: a Claude turn needs Git Bash for its command wrapper (Claude Code's own Windows requirement; with none the
  // turn is refused before launch). The child's PATH is empty, so it is named the way an owner without git on PATH
  // would name it, from the machine this fixture runs on.
  if (process.platform === "win32" && !childEnv.CLAUDE_CODE_GIT_BASH_PATH) {
    const parent: Record<string, string> = {};
    for (const [key, value] of Object.entries(parentEnv)) if (typeof value === "string") parent[key] = value;
    const bash = await gitBashPath(parent, 0);
    if (bash) childEnv.CLAUDE_CODE_GIT_BASH_PATH = bash;
  }
  // Optional fixture-owned observation only. Existing callers retain exactly
  // their previous launch; no preload path or source enters a live app config.
  const instrumentationPath = join(dataDir, ".verification-instrumentation.mjs");
  {
    // Preserve the isolated fake CLI's scripted inputs at the driver handoff.
    // A captured owner shell deliberately omits arbitrary server variables.
    const fakeEnvironmentSource = `
    // The host screen lock reads the system account, even with a throwaway HOME.
    {
      const os = (await import("node:os")).default;
      const account = os.userInfo;
      os.userInfo = (...args) => ({ ...account(...args), homedir: process.env.MURAGE_DATA_DIR });
      (await import("node:module")).syncBuiltinESMExports();
    }
    await import(${JSON.stringify(pathToFileURL(join(ROOT, "server", "testing", "windows-script-programs.mjs")).href)});
    await import(${JSON.stringify(pathToFileURL(join(ROOT, "server", "testing", "windows-screen-driver-live.mjs")).href)});
    await import(${JSON.stringify(pathToFileURL(join(ROOT, "server", "testing", "mount-evidence-preload.mjs")).href)});
    {
      const {registerHooks: registerFixtureHooks} = await import('node:module');
      registerFixtureHooks({load(url, context, next) {
        const loaded = next(url, context);
        if (${options.qualifySpendPause === true} && url.endsWith('/server/spend-gate.ts')) {
          const source = String(loaded.source);
          const anchor = 'options.enabled ?? PAUSE_RENDERER_CARD_SHIPPED';
          if (!source.includes(anchor)) throw new Error('Verification spend-pause anchor missing');
          return {...loaded, source: source.replace(anchor, 'options.enabled ?? true')};
        }
        if (!url.endsWith('/server/drivers/claude.ts')) return loaded;
        const source = String(loaded.source);
        const anchor = 'extra: { ...ownedTurnNames(env, stripOwned), ...claudeNames,';
        if (!source.includes(anchor)) throw new Error('Verification CLI environment anchor missing');
        return {...loaded, source: source.replace(anchor, anchor + " ...Object.fromEntries(Object.entries({...process.env, ...env}).filter(([name]) => name.startsWith('FAKE_'))),")};
      }});
    }
    `;
    // `--import` is inherited by every worker thread the server starts (the WAL checkpointer, the upgrade counter, ...), so the fixture source would
    // run again in each of them: a second Store, second fixture rows, and a fixture file overwritten with ids the server never loaded. It runs in the
    // main thread only, from a file of its own the preload imports there.
    const bodyPath = join(dataDir, ".verification-instrumentation.body.mjs");
    writeFileSync(bodyPath, fakeEnvironmentSource + "\n" + (options.instrumentationSource ?? ""), { mode: 0o600 });
    writeFileSync(instrumentationPath, `import { isMainThread } from "node:worker_threads";\nif (isMainThread) await import(${JSON.stringify(pathToFileURL(bodyPath).href)});\n`, { mode: 0o600 });
  }
  let serverRoot = options.serverRoot ?? ROOT;
  function startChild(root = serverRoot) {
    const log = openSync(logPath, "a", 0o600);
    try { const launched = spawn(process.execPath, ["--experimental-strip-types", "--import", pathToFileURL(instrumentationPath).href, join(root, "server", "index.ts")], withHideInherit({
    cwd: root,
    env: childEnv,
    // Cloud fixtures keep the private boot pipe at FD3 and satisfy the
    // supervisor's separate IPC contract at FD4; desktop has an IPC channel too, for graceful Windows shutdown.
    stdio: options.cloud ? ["ignore", log, log, "pipe", "ipc"] : ["ignore", log, log, "ipc"],
    }));
    if(options.cloud) (launched.stdio[3] as import("node:stream").Writable).on("error", () => {}).end(JSON.stringify({ version: 1, bootstrapSecret: options.cloud.bootstrapSecret, credentials: {} }));
    return launched; } finally { closeSync(log); }
  }
  let child = startChild();

  // Ready once the port answers for this very child and the child's own log says its webhook receiver took port+1
  // (index.ts opens the receiver before the app listener, so the line is there when /api/health first answers).
  async function ready() {
  const deadline = Date.now() + (verificationReadyTimeoutMs(options, parentEnv));
    for (;;) {
      if (signal?.aborted) throw new ControlMurageError("verification launch cancelled");
      if (child.exitCode !== null || child.signalCode !== null) {
        const taken = portTaken(readFileSync(logPath, "utf8"), port);
        throw new (taken ? VerificationPortTaken : Error)(`verification server exited before it was ready; see ${logPath}\n${readFileSync(logPath, "utf8").trimEnd().split("\n").slice(-12).join("\n").slice(-2_000)}`);
      }
      const health = await verificationHealth(url, 1_000, signal);
      if (health?.app === "murage") {
        if (child.exitCode !== null || child.signalCode !== null) continue; // a dead child is judged by its own log (above)
        if (health.pid !== child.pid) throw new (Number.isSafeInteger(health.pid) && (health.pid ?? 0) > 0 ? VerificationPortTaken : Error)(`${url} answers for pid ${health.pid}, not the verification server's ${child.pid}`);
        const log = readFileSync(logPath, "utf8");
        if (!log.includes(`murage webhook receiver on http://127.0.0.1:${port + 1}`)) {
          throw new (portTaken(log, port + 1) ? VerificationPortTaken : Error)(`verification server has no webhook receiver of its own on ${port + 1}; see ${logPath}`);
        }
        break;
      }
      if (Date.now() >= deadline) throw new Error(`verification server did not become ready; see ${logPath}`);
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
  }
  try {
    await ready();
  } catch (error) {
    await stopFixtureServer(child);
    await removeFixtureDirs();
    // a child that ended on its own is judged only by its own listen error, whatever it answered before (own-ports.ts)
    if (error instanceof VerificationPortTaken && !endedByUs(child) && !portTaken(readFileSync(logPath, "utf8"), port)) {
      throw new Error(`verification server exited ${child.exitCode ?? child.signalCode} on its own before it was ready; see ${logPath}`);
    }
    throw error;
  }

  let closed = false;
  let restarting = false;
  fixtureDataDirs.set(url, dataDir);
  const fixture: VerificationServer = {
    info: { url, pid: child.pid!, dataDir, logPath },
    fixtureDumpPath,
    fixtureTurnLogPath,
    fixtureDumpLogPath,
    fixtureFinishGateDir,
    child,
    async restart(nextServerRoot?: string) {
      if (closed || restarting) throw new ControlMurageError("verification fixture is closed or restarting");
      restarting = true;
      try {
        await stopFixtureServer(child);
        serverRoot = nextServerRoot ?? serverRoot;
        logPath = join(evidenceDir, `server-${Date.now()}-${process.pid}.log`);
        child = startChild(serverRoot);
        fixture.child = child;
        fixture.info = { url, pid: child.pid!, dataDir, logPath };
        try { await ready(); }
        catch (error) { await stopFixtureServer(child); throw error; }
      } finally { restarting = false; }
    },
    async stop() {
      if (restarting) throw new ControlMurageError("verification fixture is restarting");
      await stopFixtureServer(child);
    },
    async close() {
      if (closed) return;
      if (restarting) throw new ControlMurageError("verification fixture is restarting");
      closed = true;
      fixtureDataDirs.delete(url);
      await stopFixtureServer(child);
      // Diagnostics only: a lane that wants the server logs of a run (its container's temp dir is discarded) creates <repo>/.fixture-logs.
      const tee = join(ROOT, ".fixture-logs");
      if (existsSync(tee)) for (const name of readdirSync(evidenceDir)) if (name.endsWith(`-${process.pid}.log`)) copyFileSync(join(evidenceDir, name), join(tee, name));
      await removeFixtureDirs();
    },
  };
  return fixture;
}

export function controlResultSucceeded(command: string, result: unknown): boolean {
  if (command === "doctor") return (result as { ok?: unknown })?.ok === true;
  if (command === "wait") return (result as { status?: unknown })?.status === "settled";
  return true;
}

async function main() {
  const command = process.argv[2] ?? "help";
  if (command === "launch") {
    if (process.env.npm_lifecycle_event === "control:murage") {
      throw new ControlMurageError(
        "launch must own the terminal directly so Ctrl-C can clean up its child",
        "run `node --experimental-strip-types scripts/control-murage.ts launch`",
      );
    }
    const startup = new AbortController();
    const cancelStartup = () => startup.abort();
    process.once("SIGINT", cancelStartup);
    process.once("SIGTERM", cancelStartup);
    let session: VerificationServer;
    try {
      session = await launchVerificationServer(process.env, startup.signal);
    } finally {
      process.removeListener("SIGINT", cancelStartup);
      process.removeListener("SIGTERM", cancelStartup);
    }
    process.stdout.write(`${JSON.stringify({ ok: true, ...session.info }, null, 2)}\n`);
    await new Promise<void>((resolve) => {
      let stopping = false;
      const stop = () => {
        if (stopping) return;
        stopping = true;
        void session.close().finally(resolve);
      };
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      session.child.once("close", () => {
        if (!stopping) {
          stopping = true;
          process.exitCode = 1;
          process.stderr.write(`${JSON.stringify({
            ok: false,
            error: `verification server exited unexpectedly; see ${session.info.logPath}`,
          }, null, 2)}\n`);
          void removeTempDir(session.info.dataDir).finally(resolve);
        }
      });
    });
    return;
  }
  const result = await runControlMurage(process.argv.slice(2));
  process.stdout.write(typeof result === "string" ? `${result}\n` : `${JSON.stringify(result, null, 2)}\n`);
  if (!controlResultSucceeded(command, result)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    const failure = error instanceof ControlMurageError
      ? { ok: false, error: error.message, ...(error.hint ? { hint: error.hint } : {}) }
      : { ok: false, error: error instanceof Error ? error.message : String(error) };
    process.stderr.write(`${JSON.stringify(failure, null, 2)}\n`);
    process.exitCode = 1;
  });
}
