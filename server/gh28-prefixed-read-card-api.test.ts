import { setTimeout as sleep } from "node:timers/promises";
import { fixturePlatformEnv, stopFixtureServer } from "./testing/platform-fixtures.ts";
// GH#28 (Read shows a Delete card) on the card path itself: a booted server, the fake ACP agent asking mid-turn for a
// connector tool the engine STAMPED (`_meta["fuigo/tool"]`, namespace mcp) on the owner's own custom server `acme`, so
// the ask reaches index.ts stopLineFor -> classifyAsk with the turn's real mounts (custom:acme, custom:db).
//
//   - at Full access a read behind the app prefix (ACME__LIST_TRASH, ACME__GET_PURGE_LOG) runs without a card, also when
//     one app or connector noun stands before the read verb (ACME__TOOLS_LIST_TRASH, ACME__ACME_GET_PURGE_LOG);
//   - GUARD: a joined purge (ACME__LIST_AND_PURGE), a delete-word prefix (PURGE__LIST_TRASH), the literal word delete
//     (ACME__LIST_DELETE), a delete verb before the read verb (ACME__PURGE_LIST_TRASH) and destructive SQL on a
//     read-named tool (DB__LIST_TRASH + DELETE FROM) still card Delete.
// Base (d352563cfb, 1.0.25 cut): the two reads carded as Delete (the delete word after the read verb was read as the action).
//
// HEADLESS ONLY: the data directory is a throwaway temp HOME and the port is probed from the fixture band.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from "vitest";
import { makeTestHome, removeTempDir } from "./testing/cleanup.ts";
import { assertSafeToWipe } from "./testing/safe-wipe.mjs";
import { freePortBlock } from "./testing/ports.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";
import { fixtureMessageEvidence } from "./testing/display-fixture.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const IDLE_LOAD_PRELOAD = pathToFileURL(join(SERVER_DIR, "testing", "idle-load-preload.mjs")).href;
const FAKE_CLI = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const GROK_MCP_READY = { FAKE_ACP_MCP_LIST: "all:ready", FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized", FAKE_ACP_PERMISSION_SESSION: "1" };

// The connector calls, stamped as the engine stamps an MCP tool on the owner's custom server.
const READS: { id: string; name: string; input: Record<string, unknown> }[] = [
  { id: "LIST-TRASH", name: "acme__ACME__LIST_TRASH", input: { limit: 5 } },
  { id: "GET-PURGE-LOG", name: "acme__ACME__GET_PURGE_LOG", input: { id: "1" } },
  // the read verb comes after one noun: a connector noun (`tools`) or the app's own name (`acme`)
  { id: "TOOLS-LIST-TRASH", name: "acme__ACME__TOOLS_LIST_TRASH", input: { limit: 5 } },
  { id: "APP-GET-PURGE-LOG", name: "acme__ACME__ACME_GET_PURGE_LOG", input: { id: "1" } },
];
// `place`: the server the Delete is placed on (the SQL row names its database server, never the call kind "other")
const HELD: { id: string; name: string; input: Record<string, unknown>; place: string }[] = [
  { id: "LIST-AND-PURGE", name: "acme__ACME__LIST_AND_PURGE", input: { id: "1" }, place: "acme" },
  { id: "PURGE-PREFIX", name: "acme__PURGE__LIST_TRASH", input: { id: "1" }, place: "acme" },
  { id: "LIST-DELETE", name: "acme__ACME__LIST_DELETE", input: { id: "1" }, place: "acme" },
  { id: "PURGE-LIST-TRASH", name: "acme__ACME__PURGE_LIST_TRASH", input: { id: "1" }, place: "acme" },
  { id: "SQL-DELETE", name: "db__DB__LIST_TRASH", input: { sql: "DELETE FROM trash" }, place: "db" },
];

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

/** One owner turn from the desktop at Full access on a fresh bot, where the engine asks to run the instance's call. */
async function ownerTurn(instance: string, signal: AbortSignal, held = false) {
  rmSync(dump(instance), { force: true });
  const created = await desktopApi("POST", "/api/bots", { name: "Assistant", modelSelection: { instanceId: instance, model: "fake-model" } });
  expect(created.status).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  if (held) onTestFinished(async () => {
    expect((await desktopApi("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status).toBe(200);
    await expect.poll(async () => (await desktopApi("GET", `/api/bots/${bot.id}`)).body.bot.busy, { timeout: 10_000 }).toBe(false);
  });
  expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  expect((await desktopApi("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { fullAccess: true, acknowledgeFullAccess: true })).status).toBe(200);
  expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Run the next step." })).status).toBe(202);
  const observeThrough = held ? Date.now() + 20_000 : undefined;
  for (;;) {
    signal.throwIfAborted();
    const messages = await threadMessages(bot.threadId);
    const card = messages.find((m: any) => m.kind === "options" && m.card?.requestId) ?? null;
    let optionId: string | null = null;
    if (existsSync(dump(instance))) {
      // The fake engine may still be writing its decision.
      try { optionId = JSON.parse(readFileSync(dump(instance), "utf8")).decision?.outcome?.optionId ?? null; } catch { /* wait for the full receipt */ }
    }
    const observed = observeThrough === undefined ? card || messages.some((m: any) => m.turnTerminal) : Date.now() >= observeThrough;
    if (observed || (held && optionId)) {
      if (held && !card && !optionId) console.info("custom tool receipt", {
        frames: messages.map((message: any) => ({ kind: message.kind, terminal: message.turnTerminal === true })),
        fixtureAnswered: existsSync(dump(instance)),
      });
      return { optionId, card: card ? { stop: (card.card?.cardClass?.stop?.kind as string | undefined) ?? null, why: (card.card?.why?.key as string | undefined) ?? null, place: (card.card?.why?.params?.place as string | undefined) ?? null, text: JSON.stringify(card.card ?? card) } : null };
    }
    await sleep(250, undefined, { signal });
  }
}

describe("GH#28: a read behind an app prefix on the owner's custom server shows no Delete card", () => {
  beforeAll(async () => {
    const port = await freePortBlock([0, 1], 18_799, 200);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_CLI, 0o755);
    home = makeTestHome("murage-gh28-card-");
    expect(() => assertSafeToWipe(home)).not.toThrow();
    mkdirSync(join(home, ".murage"), { recursive: true });
    const instance = (row: { id: string; name: string; input: Record<string, unknown> }) => ({
      driver: "grokAgent",
      environment: { ...GROK_MCP_READY, FAKE_ACP_MODE: "permission", FAKE_ACP_TOOL_KIND: "think", FAKE_ACP_DUMP: dump(row.id),
        FAKE_ACP_PERMISSION_TOOLCALL: JSON.stringify({ toolCallId: "tc-ask", kind: "other", title: row.id, rawInput: row.input,
          _meta: { "fuigo/tool": { version: 1, namespace: "mcp", name: row.name, kind: "other", read_only: false } } }) },
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    // the owner's own stdio servers: mounted as custom:acme and custom:db (the fake engine never spawns them)
    const server = { command: process.execPath, args: ["-e", "0"] };
    writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({
      instances: Object.fromEntries([...READS, ...HELD].map(row => [row.id, instance(row)])),
      mcpServers: { acme: server, db: server },
    }));
    child = spawn(process.execPath, [...fakeEngineImportArgs(), "--import", IDLE_LOAD_PRELOAD, join(SERVER_DIR, "index.ts")], {
      windowsHide: true,
      cwd: join(SERVER_DIR, ".."),
      env: { ...powerBlockTestEnv(), ...fixturePlatformEnv(),
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        HOME: home,
        USERPROFILE: home,
        NODE_ENV: "test",
        MURAGE_ENGINE_EXCLUSION_PATH: process.env.MURAGE_ENGINE_EXCLUSION_PATH,
        MURAGE_PORT: String(port),
        MURAGE_WEBHOOK_PORT: String(port + 1),
        MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    child.stderr!.on("data", (c) => (stderr += c));
    child.stdout!.on("data", (c) => (stderr += c));
    const deadline = Date.now() + 20_000;
    for (;;) {
      try {
        if ((await fetch(`${base}/api/health`)).ok) break;
      } catch {
        /* not up yet */
      }
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
      await new Promise((r) => setTimeout(r, 150));
    }
    const proof = await request("GET", "/api/desktop-secret");
    expect(proof.status).toBe(200);
    desktopHeaders = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  }, 40_000);

  afterAll(async () => {
    try {
      if (process.env.GH28_FIXTURE_LOG) console.info("gh28 fixture server", stderr);
    } finally {
      await stopFixtureServer(child);
      await removeTempDir(home);
    }
  });

  it.for(READS)("full: $name runs without a card", { timeout: 45_000 }, async ({ id, name }, { signal }) => {
    const turn = await ownerTurn(id, signal);
    console.info(`PROBE full ${name} optionId=${turn.optionId} card=${turn.card?.text ?? null}`);
    // one assertion per row: the call ran on its own and no card (of any stop) was raised for it
    expect({ name, ran: turn.optionId, stop: turn.card?.stop ?? null, card: turn.card !== null }).toEqual({ name, ran: "allow-once", stop: null, card: false });
  });

  it.for(HELD)("GUARD full: $name still cards Delete", { timeout: 45_000 }, async ({ id, name, place }, { signal }) => {
    const turn = await ownerTurn(id, signal, true);
    console.info(`PROBE full ${name} optionId=${turn.optionId} card=${turn.card?.text ?? null}`);
    // one assertion per row: the call waited for the owner on a Delete card placed on its own server
    expect({ name, ran: turn.optionId === "allow-once", stop: turn.card?.stop ?? null, why: turn.card?.why ?? null, place: turn.card?.place ?? null }).toEqual({ name, ran: false, stop: "delete", why: "ux.l1.why.deleteOn", place });
  });
});
