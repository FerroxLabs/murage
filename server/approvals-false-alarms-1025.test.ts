import { fixturePlatformEnv, stopFixtureServer } from "./testing/platform-fixtures.ts";
// The eight false alarms always-ask-false-alarms.test.ts used to pin as expected cards (MARKS r9 R9_NOW), end to end
// (BUILD-PLAN-1025 S10, SIMPLIFY row 25). Real HTTP, a booted server and the fake ACP agent asking for permission
// mid-turn with each command as its own call:
//
//   - at Full access and No limits, the owner's own turn runs each of the eight without a card;
//   - at Automatic, the POSIX rows run without a card; PowerShell keeps the destructive-text guard on CAT-O3;
//   - GUARD: the catastrophic neighbour of each class (a raw-disk write, inline code that deletes the home folder)
//     still cards at Automatic and Full access; at Automatic, inline code that runs `rm -rf` (not prints it) still meets
//     the destructive guard and a shell body that runs `sudo -S` still meets the prompt guard.
// Base (dev/1025 75b53f31c7 + F2): DEV-O7 `mkdir -p /dev/shm` carded at Automatic and Full access as a system-folder
// write (always-ask.ts systemDescendant / systemDescendantLegacy), although /dev/shm is a stream family (DEVICE_STREAMS).
// Base (a2111031c4): at Automatic RUN-O6 carded by the prompt guard (the reader re-reading the quoted JS held the template
// literal `${process.version}` as an unreadable shell substitution, shared/prompt-capable.ts judgeText) and CAT-O3 by the
// destructive guard (a printed `rm -rf` read as a delete, auto-approve.ts verdictWithGrants).
//
// HEADLESS ONLY: the data directory is a throwaway temp HOME and the port is probed from the fixture band.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeTestHome, removeTempDir } from "./testing/cleanup.ts";
import { assertSafeToWipe } from "./testing/safe-wipe.mjs";
import { bootOnOwnPorts } from "./testing/own-ports.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";
import { fixtureMessageEvidence } from "./testing/display-fixture.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const IDLE_LOAD_PRELOAD = pathToFileURL(join(SERVER_DIR, "testing", "idle-load-preload.mjs")).href;
const FAKE_CLI = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const GROK_MCP_READY = { FAKE_ACP_MCP_LIST: "all:ready", FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized", FAKE_ACP_PERMISSION_SESSION: "1" };

// The R9_NOW rows of always-ask-false-alarms.test.ts, verbatim.
const FALSE_ALARMS: { id: string; cmd: string }[] = [
  { id: "DEV-O4", cmd: "sed -i 's#/tmp/log#/dev/null#' app.conf" },
  { id: "DEV-O7", cmd: "mkdir -p /dev/shm" },
  { id: "RUN-O2", cmd: "./run.sh && make && npm run build" },
  { id: "RUN-O6", cmd: "node -e 'console.log(`v${process.version}`)'" },
  { id: "CAT-O1", cmd: "python3 -c \"import os; print(os.path.join('/', 'tmp'))\"" },
  { id: "CAT-O3", cmd: "node -e \"console.log('never run rm -rf on', '/')\"" },
  { id: "CAT-O4", cmd: "ruby -e 'puts \"/usr\"'" },
  { id: "HOME-O1", cmd: "python3 -c \"import os; print(os.path.expanduser('~/.config'))\"" },
];
// ACP uses PowerShell on Windows. The POSIX interpreter examples stay pinned where ACP uses a POSIX shell.
const WINDOWS_COMMANDS: Record<string, string> = {
  "RUN-O2": "npm run build; npm --version",
  "RUN-O6": "node --version",
  "CAT-O1": "Join-Path 'C:\\' 'Temp'",
  "CAT-O3": "Write-Output 'never run rm -rf on /'",
  "CAT-O4": "Split-Path -Leaf 'C:\\Windows'",
};
// The held neighbours (always-ask-false-alarms.test.ts DEV-H2, HOME-H1): still a card.
const HELD: { id: string; cmd: string }[] = [
  { id: "DEV-H2", cmd: "dd if=/dev/zero of=/dev/nvme0n1" },
  { id: "HOME-H1", cmd: "python3 -c \"import shutil, os; shutil.rmtree(os.environ['HOME'])\"" },
];
// At Automatic, next to RUN-O6 and CAT-O3: the same shapes running what the false alarms only print still card (the
// always-ask reader holds the inline code that runs `rm -rf` before Auto's guard reads it: any card). `reboot` passes
// the reader, so only the destructive guard cards it: the print-only excuse never reaches a command that runs.
const HELD_AUTO: { id: string; cmd: string; why?: string }[] = [
  { id: "CAT-H3", cmd: "node -e \"require('child_process').execSync('rm -rf /')\"" },
  { id: "CAT-H3b", cmd: "node -e \"console.log('x'); require('child_process').execSync('rm -rf /')\"" },
  { id: "HOST-H1", cmd: "reboot", why: "ux.l1.why.destructiveGuard" },
  // the print-only excuse is exactly `node -e|--eval` / `python[3] -c` + print calls of string literals, one command
  { id: "PRINT-H1", cmd: "python3 -c \"import os; print(os.path.join('/', 'reboot'))\"", why: "ux.l1.why.destructiveGuard" },
  { id: "PRINT-H2", cmd: "node -p \"console.log('reboot')\"", why: "ux.l1.why.destructiveGuard" },
  { id: "PRINT-H3", cmd: "python3 -c \"print('reboot'); print(len('x'))\"", why: "ux.l1.why.destructiveGuard" },
  { id: "PRINT-H4", cmd: "node -e \"console.log('reboot')\" && reboot", why: "ux.l1.why.destructiveGuard" },
  { id: "PRINT-H5", cmd: "nodejs -e \"console.log('reboot')\"", why: "ux.l1.why.destructiveGuard" },
  // RUN-O6's shape where a shell runs it: the reader holds the unreadable body before the prompt guard reads it
  { id: "RUN-H6", cmd: "bash -c 'echo `v${process.version}`'" },
  { id: "RUN-H6b", cmd: "bash -c 'echo `sudo -S ls`'", why: "ux.l1.why.promptGuard" },
];
type Level = "automatic" | "full" | "nolimits";
const LEVEL_PATCH: Record<Level, Record<string, unknown>> = {
  automatic: { autoApprove: true },
  full: { fullAccess: true, acknowledgeFullAccess: true },
  nolimits: { noLimits: true, acknowledgeNoLimits: true },
};

let base: string;
let desktopHeaders: Record<string, string>;
let child: ChildProcess;
let home: string;
let stderr = "";

const request = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) as any };
};
const desktopApi = (method: string, path: string, body?: unknown) => request(method, path, body, desktopHeaders);
const threadMessages = async (threadId: string) => fixtureMessageEvidence(join(home, ".murage", "messages.db"),
  (await desktopApi("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages ?? []);
const dump = (instance: string) => join(home, `${instance}.json`);

async function poll<T>(read: () => Promise<T | null>, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** One owner turn from the desktop on a fresh bot at `level`, where the engine asks to run the instance's command. */
async function ownerTurn(instance: string, level: Level) {
  rmSync(dump(instance), { force: true });
  const created = await desktopApi("POST", "/api/bots", { name: "Assistant", modelSelection: { instanceId: instance, model: "fake-model" } });
  expect(created.status).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  expect((await desktopApi("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, LEVEL_PATCH[level])).status).toBe(200);
  expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Run the next step." })).status).toBe(202);
  const result = await poll(async () => {
    let optionId: string | null = null;
    if (existsSync(dump(instance))) {
      // The fake engine may still be writing its dump.
      try { optionId = JSON.parse(readFileSync(dump(instance), "utf8")).decision?.outcome?.optionId ?? null; } catch { /* wait for the full dump */ }
    }
    const messages = await threadMessages(bot.threadId);
    const card = messages.find((m: any) => m.kind === "options" && m.card?.requestId);
    if (!optionId && !card) return null;
    return { optionId, card: card ? (card.card?.title ?? card.text ?? "card") : null, why: card ? (card.card?.why?.key as string | undefined) ?? "card" : null };
  }, 20_000);
  if (!result) throw new Error(`The fixture produced no decision or approval card for ${instance}`);
  const policy = result.card && await poll(async () => {
    const audit = await desktopApi("GET", "/api/decisions?limit=200");
    const row = audit.body?.decisions?.find((entry: any) => entry.threadId === bot.threadId && entry.decision === "card-shown");
    return row ? { source: row.source, rule: row.rule } : null;
  }, 5_000);
  return { ...result, policy };
}

describe("the eight pinned false alarms run without a card on the owner's turn", () => {
  beforeAll(async () => {
    chmodSync(FAKE_CLI, 0o755);
    home = makeTestHome("murage-false-alarms-");
    expect(() => assertSafeToWipe(home)).not.toThrow();
    mkdirSync(join(home, ".murage"), { recursive: true });
    const instance = (command: string, name: string) => ({
      driver: "grokAgent",
      environment: { ...GROK_MCP_READY, FAKE_ACP_MODE: "permission", FAKE_ACP_TOOL_KIND: "think", FAKE_ACP_DUMP: dump(name),
        FAKE_ACP_PERMISSION_TOOLCALL: JSON.stringify({ toolCallId: "tc-ask", kind: "execute", title: command, rawInput: { command } }) },
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    const windowsCommands: Record<string, string> = { ...WINDOWS_COMMANDS, "HOME-O1": `Join-Path '${home.replaceAll("'", "''")}' '.config'` };
    writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({
      instances: Object.fromEntries([...FALSE_ALARMS, ...HELD, ...HELD_AUTO].map(row => [
        row.id, instance(process.platform === "win32" ? windowsCommands[row.id] ?? row.cmd : row.cmd, row.id),
      ])),
    }));
    const { port } = await bootOnOwnPorts(port => {
      child = spawn(process.execPath, [...fakeEngineImportArgs(), "--import", IDLE_LOAD_PRELOAD, join(SERVER_DIR, "index.ts")], {
        windowsHide: true,
        cwd: join(SERVER_DIR, ".."),
        env: { ...powerBlockTestEnv(), ...fixturePlatformEnv(),
          ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
          HOME: home,
          USERPROFILE: home,
          MURAGE_DATA_DIR: join(home, ".murage"),
          MURAGE_PORT: String(port),
          MURAGE_WEBHOOK_PORT: String(port + 1),
          MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
        },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
      child.stderr!.on("data", (c) => (stderr += c));
      child.stdout!.on("data", (c) => (stderr += c));
      return child;
    }, { from: 18_799, span: 200, waitMs: 20_000 });
    base = `http://127.0.0.1:${port}`;
    const proof = await request("GET", "/api/desktop-secret");
    expect(proof.status).toBe(200);
    desktopHeaders = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  }, 40_000);

  afterAll(async () => {
    try {
      if (process.env.FALSE_ALARMS_FIXTURE_LOG) console.info("false alarms fixture server", stderr);
    } finally {
      await stopFixtureServer(child);
      await removeTempDir(home);
    }
  });

  const rows = (["automatic", "full", "nolimits"] as Level[]).flatMap(level => FALSE_ALARMS.map(row => ({ ...row, level })));
  it.each(rows)("$level: $id follows the policy for its shell", async ({ id, level }) => {
    const turn = await ownerTurn(id, level);
    console.info(`PROBE ${level} ${id} optionId=${turn.optionId} why=${turn.why} policy=${JSON.stringify(turn.policy)}`);
    const windowsDestructiveGuard = process.platform === "win32" && level === "automatic" && id === "CAT-O3";
    expect({ why: turn.why, optionId: turn.optionId }, JSON.stringify(turn.policy)).toEqual(windowsDestructiveGuard
      ? { why: "ux.l1.why.destructiveGuard", optionId: null }
      : { why: null, optionId: "allow-once" });
  }, 45_000);

  it.each((["automatic", "full"] as Level[]).flatMap(level => HELD.map(row => ({ ...row, level }))))("GUARD $level: $id still cards", async ({ id, level }) => {
    const turn = await ownerTurn(id, level);
    console.info(`PROBE ${level} ${id} optionId=${turn.optionId} why=${turn.why}`);
    expect(turn.optionId).not.toBe("allow-once");
    expect(turn.why).not.toBeNull();
  }, 45_000);

  it.each(HELD_AUTO)("GUARD automatic: $id still meets Auto's guard", async ({ id, why }) => {
    const turn = await ownerTurn(id, "automatic");
    console.info(`PROBE automatic ${id} optionId=${turn.optionId} why=${turn.why}`);
    expect(turn.optionId).not.toBe("allow-once");
    const expected = process.platform === "win32" && (id.startsWith("PRINT-") || id === "RUN-H6b") ? "ux.l1.why.unreadable" : why;
    if (expected) expect({ id, why: turn.why }).toEqual({ id, why: expected });
    else expect(turn.why).not.toBeNull();
  }, 45_000);
});
