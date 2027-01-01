import { fixtureDisplayedResponse, fixtureDisplayRequest } from "./testing/display-http-fixture.ts";
import { fakeEngineServerArgs } from "./testing/fake-engine-server.ts";
// FUIGO-TRUST-V2 through the real server, with the opt-in pool on: the records
// are the recovery surface. What can say no is exactly what GET lists, DELETE
// key= forgets any of it, and a process that learned something is never kept.
// The engine is the fake ACP CLI's 1.0.35 protocol (FAKE_ACP_TRUST_V=2).
// Same server-spawn pattern as folder-trust-api.test.ts.
import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { FOLDER_TRUST_OPTIONS } from "../shared/folder-trust.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { fixturePlatformEnv } from "./testing/platform-fixtures.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
/** W6: the root of a pre-fix Murage source tree whose server runs the Trust and Forget steps (its own writers); unset, this build writes. */
const W6_WRITER_ROOT = process.env.W6_WRITER_ROOT;

let base: string;
let serverOutput = "";
let desktopHeaders: Record<string, string>;
let child: ChildProcess;
let home: string;
let trustLog: string;
let spawnLog: string;
let output = "";

const request = async (method: string, path: string, body?: unknown, headers = desktopHeaders): Promise<{ status: number; body: any }> => {
  body = fixtureDisplayRequest(join(home, ".murage/messages.db"), path, body);
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: fixtureDisplayedResponse(join(home, ".murage/messages.db"), await res.json().catch(() => null)) };
};
const messages = async (threadId: string) => (await request("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const openCard = async (threadId: string) => (await messages(threadId)).filter((m) => m.card?.folderTrust && !m.card.answered).at(-1);
const activities = async (threadId: string) => (await messages(threadId)).filter((m) => m.kind === "activity").map((m) => String(m.tool?.name ?? ""));
const decisions = (): any[] => {
  const path = join(home, ".murage", "decisions.ndjson");
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
};
const lines = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean) : []);
const spawnCount = () => lines(spawnLog).length;
const poolTrace = (threadId: string) => lines(join(home, ".murage", "native", `${threadId}.ndjson`))
  .map(line => JSON.parse(line).msg)
  .filter(msg => msg?.acpPool || ["spawn_requested", "turn_settled"].includes(msg?.phase));
const trustEvents = () => lines(trustLog).map((line) => JSON.parse(line)) as Array<{ event: string; pid: number; raw?: string; params?: any }>;
// A process number and even the same question can recur. Match by position in one log snapshot.
const answersTo = <T extends { event: string; pid: number }>(events: T[], asked: T): T[] => {
  const index = events.indexOf(asked);
  if (index < 0) throw new Error("Missing trust question");
  const answers: T[] = [];
  for (const entry of events.slice(index + 1)) {
    if (entry.pid !== asked.pid) continue;
    if (entry.event === "start" || entry.event === "request") break;
    if (entry.event === "reply") answers.push(entry);
  }
  return answers;
};
const lastReply = (key: string) => {
  const events = trustEvents();
  const asked = events.filter((entry) => entry.event === "request" && entry.params.workspace === key).at(-1);
  const reply = asked && answersTo(events, asked).at(-1);
  return reply ? JSON.parse(reply.raw!).result : undefined;
};
const requestsFor = (key: string) => trustEvents().filter((entry) => entry.event === "request" && entry.params.workspace === key).length;
it("an answer logged under a process number before this question, or after the number was given out again, is not its answer", () => {
  const log = [
    { event: "reply", pid: 7, raw: "earlier engine" },
    { event: "start", pid: 7 },
    { event: "request", pid: 7 },
    { event: "start", pid: 7 },
    { event: "reply", pid: 7, raw: "later engine" },
  ];
  expect(answersTo(log, log[2]!)).toEqual([]);
  expect(answersTo([...log.slice(0, 3), { event: "reply", pid: 7, raw: "this engine" }], log[2]!).map((entry) => (entry as { raw?: string }).raw)).toEqual(["this engine"]);
});
it("matches a reply only to its own question when the process number and question repeat", () => {
  const request = { event: "request", pid: 7 };
  const events = [
    { ...request },
    { event: "reply", pid: 7, raw: "first" },
    { event: "start", pid: 7 },
    { ...request },
    { event: "reply", pid: 7, raw: "second" },
  ];
  expect(answersTo(events, events[0]!)).toEqual([events[1]]);
  expect(answersTo(events, events[3]!)).toEqual([events[4]]);
  expect(answersTo([events[0]!, events[3]!, events[4]!], events[0]!)).toEqual([]);
});
const storeFile = () => join(home, ".murage", "folder-trust.json");
const stored = () => (existsSync(storeFile()) ? JSON.parse(readFileSync(storeFile(), "utf8")).folders : {}) as Record<string, any>;

const K_TOPOLOGY = () => join(home, "topology-main");
const K_SEQUENCE = () => join(home, "sequence-main");
const K_TRUST_SEQUENCE = () => join(home, "trust-sequence-main");
const K_WRITERS = () => join(home, "writers-main");
const K_SIBLING = () => join(home, "sibling");
const K_HELD = () => join(home, "held-main");
const K_AUTOPARENT = () => join(home, "d5-auto-parent");

/** `keepStore` boots on the store the previous server left (H261 D5 W6: an upgrade boot must not rewrite it). */
/** `storeFolders` replaces the seeded Murage store (S7 Rule 3 rows boot with no saved "no", so Rule 3's every-decline-written guard holds). */
/** `warmDefault` boots the shipped P15 default (MAIN-RULING :35008): no MURAGE_ACP_POOL and no `features.warmAcpReuse` written, with a
 * prompt-scoped Fuigo 1.0.51 on K_SEQUENCE. Windows only supports pooling prompt-scoped Fuigo. */
async function bootServer(homeDir: string, port: number, storeFolders?: Record<string, object>, warmDefault = false, keepStore = false, serverDir = SERVER_DIR): Promise<{ child: ChildProcess; desktop: Record<string, string> }> {
  const url = `http://127.0.0.1:${port}`;
  mkdirSync(join(homeDir, ".murage"), { recursive: true });
  mkdirSync(join(homeDir, ".fuigo"), { recursive: true });
  writeFileSync(join(homeDir, ".fuigo", "auth.json"), "{}");
  // F15 Rule 3 row: a Trust an earlier card left (consent 2), as a 1.0.23 install carries it; only a V2 card answer writes one.
  // S7 (1.0.25): the same for MCP servers (asked once, remembered), and a saved "no" over a picked MCP folder that must stay declined.
  const storedTrustFolders = ["f15-auto-stored-trust-over-project-hooks", "f15-auto-stored-trust-over-mcp-servers"].map((name) => join(homeDir, name));
  const savedNoFolder = join(homeDir, "f15-guard-auto-saved-no-over-mcp-servers");
  if (!keepStore) writeFileSync(join(homeDir, ".murage", "folder-trust.json"), JSON.stringify({ version: 1, folders: storeFolders ?? {
    ...Object.fromEntries(storedTrustFolders.map((folder) => [folder, { decision: "trust", decidedAt: Date.now(), source: "card", folder, consent: 2 }])),
    [savedNoFolder]: { decision: "reject", decidedAt: Date.now(), source: "card", folder: savedNoFolder, consent: 2 },
    // F15 (1.0.24): the owner's own turn is never carded, so the saved "no" rows (1), (2), (5) and (7) build on are the ones a 1.0.23 card left
    ...Object.fromEntries(["topology-main", "sequence-main", "writers-main", "sibling"].map((name) => [join(homeDir, name),
      { decision: "reject", decidedAt: Date.now(), source: "card", folder: join(homeDir, name), consent: 2 }])),
    // P15 Forget of a Trust on the warm default: the lasting Trust a card left on the key the warm process is asked about
    ...(warmDefault ? { [join(homeDir, "trust-sequence-main")]: { decision: "trust", decidedAt: Date.now(), source: "card", folder: join(homeDir, "trust-sequence-main"), consent: 2 } } : {}) } }));
  const engine = (extra: Record<string, string> = {}) => ({
    driver: "fuigoAgent",
    // FAKE_ACP_SESSION_MODELS: Fuigo 1.0.51 lists the picked model in availableModels, so no turn waits for a model list (H99 SAFE SEQUENCE (2))
    environment: { FAKE_ACP_MODE: "folder-trust", FAKE_ACP_TRUST_V: "2", FAKE_ACP_MCP_READY: "1", FAKE_ACP_SESSION_MODELS: "fake-acp-model", FAKE_ACP_TRUST_LOG: trustLog, FAKE_ACP_SPAWN_LOG: spawnLog, ...extra },
    config: { cli: FAKE_ACP, fullAuto: false },
  });
  writeFileSync(join(homeDir, ".murage", "config.json"), JSON.stringify({
    ...(warmDefault || process.platform === "win32" ? {} : { features: { warmAcpReuse: false } }),
    defaultModel: { instanceId: "fuigo", model: "fake-acp-model" },
    instances: {
      fuigo: engine(),
      "fuigo-topology": engine({ FAKE_ACP_TRUST_WORKSPACE: K_TOPOLOGY() }),
      "fuigo-sequence": engine({ FAKE_ACP_TRUST_WORKSPACE: K_SEQUENCE(), ...(process.platform === "win32" ? { FAKE_ACP_PROMPT_SCOPE: "1" } : {}) }),
      ...(warmDefault ? {
        "fuigo-sequence-warm": engine({ FAKE_ACP_TRUST_WORKSPACE: K_SEQUENCE(), FAKE_ACP_PROMPT_SCOPE: "1" }),
        "fuigo-trust-sequence-warm": engine({ FAKE_ACP_TRUST_WORKSPACE: join(homeDir, "trust-sequence-main"), FAKE_ACP_PROMPT_SCOPE: "1" }),
        // H261 D5 W4: no fixed key, so the engine asks about the bot's real folder
        "fuigo-w4-warm": engine({ FAKE_ACP_PROMPT_SCOPE: "1" }),
        // H261 D5 G-W4b (MAIN-RULING :36634): the W4 engine on its own instance, so the focus rows count only their own starts
        "fuigo-w4b-warm": engine({ FAKE_ACP_PROMPT_SCOPE: "1" }),
        // H272 control: a prompt-scoped Fuigo with the shipped capabilities (not in the pool fixture's override list below)
        "fuigo-h272": engine({ FAKE_ACP_PROMPT_SCOPE: "1" }),
        // H261 D5 W7b: the W4 engine with its agents server left on; a kept process's session/load is held while `w7b-load.armed` exists, then fails (the turn replaces its process)
        // Keep readiness tied to the actual relay lists so a late handshake cannot invalidate the parked process.
        "fuigo-w7b-warm": engine({ FAKE_ACP_PROMPT_SCOPE: "1", FAKE_ACP_MCP_CONNECT: "1", FAKE_ACP_MCP_BATCH: "1", FAKE_ACP_MCP_READY_AFTER_LIST: "1", FAKE_ACP_LOAD_HOLD_FILE: join(homeDir, "w7b-load") }),
      } : {}),
      "fuigo-writers": engine({ FAKE_ACP_TRUST_WORKSPACE: K_WRITERS() }),
      "fuigo-sibling": engine({ FAKE_ACP_TRUST_WORKSPACE: K_SIBLING() }),
      "fuigo-held": engine({ FAKE_ACP_TRUST_HOLD_MS: "1500", FAKE_ACP_TRUST_WORKSPACE: K_HELD() }),
      "fuigo-plain": engine({ FAKE_ACP_TRUST_KINDS: "" }),
      "fuigo-1037": engine({ FAKE_ACP_VERSION: "1.0.37", FAKE_ACP_TRUST_FORCE_REQUEST: "1" }),
      "fuigo-1038": engine({ FAKE_ACP_VERSION: "1.0.38", FAKE_ACP_TRUST_FORCE_REQUEST: "1" }),
      "fuigo-1038-plain": engine({ FAKE_ACP_VERSION: "1.0.38", FAKE_ACP_TRUST_FORCE_REQUEST: "1", FAKE_ACP_TRUST_KINDS: "" }),
      "fuigo-1038-hooks": engine({ FAKE_ACP_VERSION: "1.0.38", FAKE_ACP_TRUST_FORCE_REQUEST: "1", FAKE_ACP_TRUST_KINDS: "instructions,hooks" }),
      "fuigo-1038-mcp": engine({ FAKE_ACP_VERSION: "1.0.38", FAKE_ACP_TRUST_FORCE_REQUEST: "1", FAKE_ACP_TRUST_KINDS: "instructions,mcp" }),
      "fuigo-1038-mcp-hooks": engine({ FAKE_ACP_VERSION: "1.0.38", FAKE_ACP_TRUST_FORCE_REQUEST: "1", FAKE_ACP_TRUST_KINDS: "instructions,mcp,hooks" }),
      "fuigo-1038-permission": engine({ FAKE_ACP_VERSION: "1.0.38", FAKE_ACP_TRUST_FORCE_REQUEST: "1", FAKE_ACP_TRUST_KINDS: "instructions,permission" }),
      // D5 AUTO: the engine asks about the folder above the picked one, which nobody picked
      "fuigo-unpicked-above": engine({ FAKE_ACP_VERSION: "1.0.38", FAKE_ACP_TRUST_FORCE_REQUEST: "1", FAKE_ACP_TRUST_WORKSPACE: K_AUTOPARENT() }),
      "fuigo-unpicked-above-mcp": engine({ FAKE_ACP_VERSION: "1.0.38", FAKE_ACP_TRUST_FORCE_REQUEST: "1", FAKE_ACP_TRUST_KINDS: "instructions,mcp", FAKE_ACP_TRUST_WORKSPACE: K_AUTOPARENT() }),
      "fuigo-foreign": engine({ FAKE_ACP_VERSION: "1.0.38", FAKE_ACP_TRUST_FORCE_REQUEST: "1", FAKE_ACP_TRUST_WORKSPACE: join(home, "d5-foreign-key") }),
      "fuigo-unpicked": engine({ FAKE_ACP_VERSION: "1.0.38", FAKE_ACP_TRUST_FORCE_REQUEST: "1", FAKE_ACP_TRUST_WORKSPACE: join(home, "e5-not-picked-key") }),
      // H261 D5 Forget of a Trust (W1): no fixed key, so the engine asks about the real folder and the record, the card and the engine line share one key
      "fuigo-w1": engine({ FAKE_ACP_VERSION: "1.0.38", FAKE_ACP_TRUST_FORCE_REQUEST: "1" }),
      "fuigo-w19": engine({ FAKE_ACP_VERSION: "1.0.38", FAKE_ACP_TRUST_FORCE_REQUEST: "1", FUIGO_HOME: join(homeDir, ".fuigo"), FAKE_ACP_HOME_SESSION: "1", FAKE_ACP_RPC_FULL_LOG: join(homeDir, "w19-rpc.ndjson") }),
      // H261 D5 W7: the same engine, and a turn whose prompt carries `__fixture_trust_gate__` is held open until the gate file exists
      "fuigo-w7": engine({ FAKE_ACP_VERSION: "1.0.38", FAKE_ACP_TRUST_FORCE_REQUEST: "1", FAKE_ACP_TRUST_GATE_FILE: join(homeDir, "w7-release") }),
      // H261 D5 W15: the W1 engine reached through a provider connection (a home made for the turn); it lists the connection's fixture model
      "fuigo-w15": engine({ FAKE_ACP_VERSION: "1.0.38", FAKE_ACP_TRUST_FORCE_REQUEST: "1", FAKE_ACP_SESSION_MODELS: "claude-fixture-5" }),
      // S7 Rule 3: the engine asks about a folder holding a stored Trust that this turn did not pick, and names its MCP servers itself
      "fuigo-stored-elsewhere": engine({ FAKE_ACP_VERSION: "1.0.38", FAKE_ACP_TRUST_FORCE_REQUEST: "1", FAKE_ACP_TRUST_KINDS: "instructions,mcp", FAKE_ACP_TRUST_WORKSPACE: join(homeDir, "s7-elsewhere-stored-trust-mcp") }),
      computer: { driver: "boxAgent" },
    },
  }));
  // Only native execution is faked. Trust, owner authority, cards and replies
  // still run through the real child server, including the Full access control.
  // The r5 pool is for unmounted sessions. Advertise the fixture's actual tool support without changing the real Fuigo adapter.
  const poolFixture = join(homeDir, "pool-fixture.mjs");
  const driver = pathToFileURL(join(serverDir, "drivers", "acp", "fuigo.ts")).href;
  writeFileSync(poolFixture, `
    import { FuigoAgentDriver } from ${JSON.stringify(driver)};
    const create = FuigoAgentDriver.create.bind(FuigoAgentDriver);
    FuigoAgentDriver.create = async (input) => {
      const instance = await create(input);
      if (["fuigo-sequence", "fuigo-sequence-warm", "fuigo-trust-sequence-warm", "fuigo-w4-warm", "fuigo-w4b-warm"].includes(input.instanceId)) {
        Object.defineProperties(instance.adapter.capabilities, { agentsMcp: { value: false }, memoryMcp: { value: false } });
      }
      return instance;
    };
    // H261 D5 W15: a provider connection's catalog refresh is served here (fixture key, no network), as folder-trust-api.test.ts does
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = String(input);
      if (url.startsWith("https://api.anthropic.com/v1/models")) {
        if (init?.headers?.["x-api-key"] !== "sk-ant-FAKE_FOLDER_TRUST_KEY_ONLY") throw new Error("Unexpected fixture key");
        return Promise.resolve(new Response(JSON.stringify({ data: [{ id: "claude-fixture-5", display_name: "Fixture", type: "model" }], has_more: false })));
      }
      if (url.startsWith("https://")) throw new Error("External network blocked in folder-trust fixture: " + url);
      return originalFetch(input, init);
    };
  `);
  const proc = spawn(process.execPath, fakeEngineServerArgs("--import", pathToFileURL(poolFixture).href, join(serverDir, "index.ts")), {
    windowsHide: true,
    cwd: join(serverDir, ".."),
    env: {
      ...fixturePlatformEnv(),
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      HOME: homeDir,
      USERPROFILE: homeDir,
      MURAGE_PORT: String(port),
      MURAGE_WEBHOOK_PORT: String(port + 1),
      MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
      MURAGE_MODEL_PROVIDER_CONNECTIONS: "",
      MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "",
      ...(warmDefault ? {} : { MURAGE_ACP_POOL: "1" }),
      NODE_ENV: "test",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stderr!.on("data", (c) => (output += c));
  proc.stdout!.on("data", (c) => { output += c; serverOutput=(serverOutput+c).slice(-20000); });
  try {
    const deadline = Date.now() + 20_000;
    for (;;) {
      try {
        if ((await fetch(`${url}/api/health`)).ok) break;
      } catch {
        /* not up yet */
      }
      expect(output, "the server child could not load an --import preload").not.toMatch(/ERR_MODULE_NOT_FOUND|ERR_UNSUPPORTED_ESM_URL_SCHEME/);
      if (proc.exitCode !== null || proc.signalCode !== null || Date.now() > deadline) throw new Error(`server never came up. output:\n${output}`);
      await new Promise((r) => setTimeout(r, 150));
    }
    const proof = (await fetch(`${url}/api/desktop-secret`).then((r) => r.json())) as { secret: string };
    return { child: proc, desktop: { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret } };
  } catch (error) {
    await waitForExit(proc, { signal: "SIGTERM" });
    throw error;
  }
}

async function makeBot(name: string, instanceId = "fuigo") {
  const created = await request("POST", "/api/bots", { name, modelSelection: { instanceId, model: "fake-acp-model" } });
  expect(created.status).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await request("PATCH", `/api/bots/${bot.id}`, { autoApprove: true, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
  return bot;
}
/** A raise to Full access or above goes through its review, as the app does. */
async function raise(bot: { id: string }, targetLevel: string, flags: object) {
  const seen = (await request("POST", `/api/bots/${bot.id}/permissions/refresh`, { scope: "open", targetLevel })).body;
  const saved = await request("PATCH", `/api/bots/${bot.id}`, { settingsScope: "defaults", previewId: seen.previewId, ifRev: seen.botRev, ...flags });
  expect(saved.status).toBe(200);
  return request("POST", `/api/bots/${bot.id}/permissions/refresh`, { scope: "open", rosterId: seen.rosterId, targetLevel: seen.targetLevel, afterRev: saved.body.bot?.permissionRev ?? saved.body.permissionRev });
}
const workspaceOf = (bot: { id: string; threadId: string }) => join(home, ".murage", "workspaces", bot.id, "threads", bot.threadId);
/** H261 D5: let Murage prepare its reading of the owner's engine trust file (the status route starts it, off the serving thread). */
async function prepareReading(bot: { id: string; threadId: string }) {
  for (let i = 0; i < 3; i++) {
    expect((await request("GET", `/api/folder-trust?thread=${bot.threadId}&bot=${bot.id}`)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 400));
  }
}
async function send(bot: { id: string; threadId: string }, text = "go") {
  const sent = await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text });
  expect(sent, JSON.stringify(sent.body)).toMatchObject({ status: 202 });
}
async function settled(bot: { id: string; threadId: string }) {
  await expect.poll(async () => (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy, { timeout: 30_000 }).toBe(false);
}
async function turn(bot: { id: string; threadId: string }, text = "go") {
  await send(bot, text);
  await settled(bot);
}
/** F15: wait for the settle OR a folder-trust card, then require that none showed (a card holds the turn busy, so a plain settle
 * would time out before the no-card assertion is reached). */
async function noCardUntilIdle(bot: { id: string; threadId: string }) {
  const busy = async () => (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy;
  await expect.poll(async () => Boolean(await openCard(bot.threadId)) || (await busy()) === false, { timeout: 30_000 }).toBe(true);
  expect((await messages(bot.threadId)).filter((m) => m.card?.folderTrust)).toEqual([]);
  await settled(bot);
}
async function turnWithoutCard(bot: { id: string; threadId: string }, text = "go") {
  await send(bot, text);
  await noCardUntilIdle(bot);
}
const list = async (folder: string) => (await request("GET", `/api/folder-trust?folder=${encodeURIComponent(folder)}`)).body;
const mentionsFolder = (toml: string, key: string) => toml.includes(key) || toml.includes(JSON.stringify(key));
const forget = (key: string, extra = "") => request("DELETE", `/api/folder-trust?key=${encodeURIComponent(key)}${extra}`);

/** (2) the r5 sequence on `instanceId`: two turns adopt one process, the list holds K, and a Forget starts a new process with no card. */
async function r5Sequence(instanceId: string) {
  // CHANGED-EXPECTATIONS F15 (1.0.24, q1024-trustquiet r4): the Don't trust is the seeded 1.0.23 record (was a card answer), and
  // the new process after Forget is no longer carded (was: asked, then skipped)
  expect(stored()[K_SEQUENCE()]).toMatchObject({ decision: "reject", consent: 2 });
  const bot = await makeBot("Sequence", instanceId);
  await turn(bot);
  const after1 = { spawns: spawnCount(), asks: requestsFor(K_SEQUENCE()) };
  // the digest is equal: adopted, and the fake's dedup sends no request
  await turn(bot, "two");
  expect(spawnCount(), JSON.stringify(poolTrace(bot.threadId)) + serverOutput.slice(-4000)).toBe(after1.spawns);
  expect(requestsFor(K_SEQUENCE())).toBe(after1.asks);
  // negative control: nothing changed, so a third turn adopts again
  await turn(bot, "three");
  expect(spawnCount(), JSON.stringify(poolTrace(bot.threadId)) + serverOutput.slice(-4000)).toBe(after1.spawns);
  expect((await list(workspaceOf(bot))).records.map((row: any) => row.key)).toContain(K_SEQUENCE());
  expect((await forget(K_SEQUENCE())).status).toBe(200);
  await turnWithoutCard(bot, "four");
  expect(spawnCount()).toBe(after1.spawns + 1);
  expect(requestsFor(K_SEQUENCE())).toBe(after1.asks + 1);
  expect(stored()[K_SEQUENCE()]).toBeUndefined();
}

describe("FUIGO-TRUST-V2 through the harness (generation 2, pooled)", () => {
  beforeAll(async () => {
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_ACP, 0o755);
    home = realpathSync(mkdtempSync(join(tmpdir(), "murage-folder-trust-v2-api-")));
    trustLog = join(home, "trust.log");
    spawnLog = join(home, "spawns.log");
    ({ child, desktop: desktopHeaders } = await bootServer(home, port));
    // This suite tests the trust pool. An uninstrumented fake engine cannot
    // attest a retained memory session, so leave recall off in this fixture.
    expect((await request("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
  }, 40_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it("(rule 3b, wiring) a picked folder at Auto gets process-only trust; old Fuigo rejects it without a card", async () => {
    const picked = (name: string) => { const folder = join(home, name); mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, "AGENTS.md"), "x\n"); return folder; };
    const auto = await makeBot("Picked at Auto", "fuigo-1038");
    const atAuto = picked("picked-auto");
    expect((await request("PATCH", `/api/bots/${auto.id}`, { cwd: atAuto })).status).toBe(200);
    await send(auto);
    // F15 (1.0.24): picking the folder is the owner's consent.
    await noCardUntilIdle(auto);
    expect(requestsFor(atAuto)).toBe(1);
    const events = trustEvents();
    const asked = events.find(entry => entry.event === "request" && entry.params.workspace === atAuto)!;
    const reply = answersTo(events, asked)[0]!;
    expect(JSON.parse(reply.raw!).result).toEqual({ outcome: "trust", scope: "configAndCommands", duration: "process" });

    const owner = await makeBot("Picked at No limits", "fuigo-1037");
    const atNoLimits = picked("picked-no-limits");
    expect((await request("POST", "/api/no-limits/terms", { acknowledgeNoLimits: true })).status).toBe(200);
    expect((await raise(owner, "no-limits", { fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
    expect((await request("PATCH", `/api/bots/${owner.id}`, { cwd: atNoLimits })).status).toBe(200);
    await turn(owner);
    expect(requestsFor(atNoLimits)).toBe(1);
    // MAIN RULING G2: an old version cannot receive a duration-less automatic grant.
    expect(lastReply(atNoLimits)).toEqual({ outcome: "reject" });
    expect(await openCard(owner.threadId)).toBeUndefined();
    expect(stored()[atNoLimits]).toMatchObject({ decision: "trust", source: "picker" });
    expect(stored()[atNoLimits].consent).not.toBe(2);
  }, 40_000);

  // F15 (1.0.24, FRICTION P10): picking a folder IS the consent. The owner's own turn at Ask or Auto, dispatched by the real server
  // (folderTrustForTurn + the live authority), is never carded: a picked folder's configuration loads silently for this process only,
  // and configuration that runs commands (hooks, MCP servers) follows the level, withheld below Full access with one line.
  describe("F15 the owner's own turn below Full access on a picked folder", () => {
    const rows = [
      { name: "Ask, AGENTS.md", level: { autoApprove: false }, plant: "AGENTS.md", loads: true },
      { name: "Auto, AGENTS.md", level: { autoApprove: true }, plant: "AGENTS.md", loads: true },
      { name: "Auto, project hooks", level: { autoApprove: true }, plant: ".fuigo/hooks/pre.sh", loads: false },
      // CHANGED-EXPECTATION S7 (BUILD-PLAN-1025 S7, FRICTION P10, SIMPLIFY row 18): was `loads: false`. Picking the folder is the
      // consent, so its MCP servers load silently like its instructions; only command hooks (and every unnamed kind) follow the level.
      { name: "Auto, MCP servers", level: { autoApprove: true }, plant: ".mcp.json", loads: true, twice: true },
      { name: "Ask, MCP servers", level: { autoApprove: false }, plant: ".mcp.json", loads: true, twice: true },
      { name: "Auto, Cursor MCP servers", level: { autoApprove: true }, plant: ".cursor/mcp.json", loads: true },
      { name: "Auto, MCP servers only the engine names", level: { autoApprove: true }, plant: "AGENTS.md", loads: true, instance: "fuigo-1038-mcp" },
      // ask once, remember: an earlier Trust (consent 2) over MCP servers loads with no card
      { name: "Auto, stored Trust over MCP servers", level: { autoApprove: true }, plant: ".mcp.json", loads: true, storedTrust: true },
      // S7 GUARDS: a saved "no" stays declined; hooks beside MCP servers still follow the level
      { name: "GUARD Auto, saved no over MCP servers", level: { autoApprove: true }, plant: ".mcp.json", loads: false, storedNo: true },
      { name: "GUARD Auto, MCP servers with hooks the engine names", level: { autoApprove: true }, plant: ".mcp.json", loads: false, instance: "fuigo-1038-mcp-hooks" },
      // D5 (MAIN ruling, 1.0.25): was `GUARD Auto, MCP servers at a key the owner did not pick` (withheld, no card). A key the owner did not pick is
      // asked once and remembered per install: the "D5 the owner's own turn on an unpicked folder" test below drives it.
      // Fuigo gates hooks Murage's scan did not see (a user-level entry for the folder): its own configKinds decide too.
      { name: "Auto, hooks only the engine names", level: { autoApprove: true }, plant: "AGENTS.md", loads: false, instance: "fuigo-1038-hooks" },
      // allowlist (fail closed): a kind the text list does not name is withheld too
      { name: "Auto, permission rules only the engine names", level: { autoApprove: true }, plant: "AGENTS.md", loads: false, instance: "fuigo-1038-permission" },
      // Rule 3: an earlier Trust (consent 2) does not lift the level rule either
      { name: "Auto, stored Trust over project hooks", level: { autoApprove: true }, plant: ".fuigo/hooks/pre.sh", loads: false, storedTrust: true },
    ] as Array<{ name: string; level: object; plant: string; loads: boolean; instance?: string; storedTrust?: true; storedNo?: true; twice?: true; askedKey?: () => string }>;
    for (const row of rows) it(`(F15 ${row.name}) no card; ${row.loads ? "loads silently for this process" : "withheld with one line"}`, async () => {
      const owner = await makeBot(`F15 ${row.name}`, row.instance ?? "fuigo-1038");
      const folder = join(home, `f15-${row.name.replace(/[^a-z0-9]+/gi, "-").toLowerCase()}`);
      mkdirSync(join(folder, dirname(row.plant)), { recursive: true });
      writeFileSync(join(folder, "AGENTS.md"), `f15-marker-${row.name}\n`);
      if (row.plant !== "AGENTS.md") writeFileSync(join(folder, row.plant), row.plant.endsWith(".json") ? "{}\n" : "true\n");
      const nativeFile = join(home, ".fuigo", "trusted_folders.toml");
      const native = existsSync(nativeFile) ? readFileSync(nativeFile, "utf8") : "";
      try {
        expect((await request("PATCH", `/api/bots/${owner.id}`, { settingsScope: "defaults", ...row.level })).status).toBe(200);
        expect((await request("PATCH", `/api/bots/${owner.id}`, { cwd: folder })).status).toBe(200);
        expect(stored()[folder]).toMatchObject(row.storedTrust ? { decision: "trust", source: "card", consent: 2 }
          : row.storedNo ? { decision: "reject", source: "card", consent: 2 } : { decision: "trust", source: "picker" });
        const askedKey = row.askedKey?.() ?? folder;
        await send(owner);
        // the turn either ends or stops on a card; either way look at what it did
        await expect.poll(async () => Boolean(await openCard(owner.threadId))
          || (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === owner.id)?.busy === false, { timeout: 30_000 }).toBe(true);
        expect(await openCard(owner.threadId)).toBeUndefined();
        const events = trustEvents();
        const asked = events.filter(entry => entry.event === "request" && entry.params.workspace === askedKey).at(-1)!;
        const result = JSON.parse(answersTo(events, asked).at(-1)!.raw!).result;
        expect(result).toEqual(row.loads ? { outcome: "trust", scope: "configAndCommands", duration: "process" } : { outcome: "reject" });
        await settled(owner);
        const said = JSON.stringify(await messages(owner.threadId));
        if (row.loads) expect(said).toContain(`f15-marker-${row.name}`);
        // exactly one Murage notice names what was left out (shared/folder-trust.ts FOLDER_TRUST_WITHHELD_PREFIX), whatever the engine says.
        // CHANGED-EXPECTATION MAIN :31774 item 2: a stored Trust held back at the level names the level (FOLDER_TRUST_LEVEL_HELD_PREFIX).
        else expect((await activities(owner.threadId)).filter((name) => name.startsWith(row.storedTrust ? "level-held folder:" : "untrusted folder:"))).toHaveLength(1);
        // S7: the second turn on the same folder is not asked either, and its engine still has the folder's configuration
        if (row.twice) {
          await send(owner, "again");
          await expect.poll(async () => Boolean(await openCard(owner.threadId))
            || (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === owner.id)?.busy === false, { timeout: 30_000 }).toBe(true);
          expect(await openCard(owner.threadId)).toBeUndefined();
          const events = trustEvents();
          const questions = events.filter(entry => entry.event === "request" && entry.params.workspace === folder);
          expect(questions.flatMap(asked => answersTo(events, asked)).map(entry => JSON.parse(entry.raw!).result.outcome)).not.toContain("reject");
          await settled(owner);
          expect((await messages(owner.threadId)).filter((m: any) => JSON.stringify(m).includes(`f15-marker-${row.name}`)).length).toBeGreaterThanOrEqual(2);
        }
        // never a lasting grant in the owner's own Fuigo, never a Murage consent-2 record
        expect(existsSync(nativeFile) ? readFileSync(nativeFile, "utf8") : "").toBe(native);
        if (!row.storedTrust && !row.storedNo) expect(stored()[folder].consent).not.toBe(2);
        if (row.storedNo) expect(stored()[folder]).toMatchObject({ decision: "reject", consent: 2 });
      } finally {
        await request("DELETE", `/api/bots/${owner.id}`);
        await forget(folder);
      }
    }, 60_000);
  });

  it("E5 owner-picked No limits sends only a process choice through the isolated server", async () => {
    const owner = await makeBot("No limits native trust", "fuigo-1038");
    const folder = join(home, "e5-no-limits-native");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "AGENTS.md"), "fixture instructions\n");
    try {
      expect((await request("POST", "/api/no-limits/terms", { acknowledgeNoLimits: true })).status).toBe(200);
      expect((await raise(owner, "no-limits", { fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
      expect((await request("PATCH", `/api/bots/${owner.id}`, { cwd: folder })).status).toBe(200);
      await turn(owner);
      const events = trustEvents();
      const native = events.filter(entry => entry.event === "request" && entry.params.workspace === folder);
      // MAIN RULING G2(e): the picked positive still requires a current process-only reply.
      expect(native).toHaveLength(1);
      const reply = answersTo(events, native[0]!).at(-1)!;
      expect(JSON.parse(reply.raw!).result).toEqual({ outcome: "trust", scope: "configAndCommands", duration: "process" });
      expect(JSON.stringify(await messages(owner.threadId))).toContain("fixture instructions");
      expect(await openCard(owner.threadId)).toBeUndefined();
      expect(stored()[folder]).toMatchObject({ decision: "trust", source: "picker" });
      expect(stored()[folder].consent).not.toBe(2);
    } finally {
      await request("DELETE", `/api/bots/${owner.id}`);
      await forget(folder);
    }
  }, 40_000);

  // D5 (MAIN ruling, 1.0.25): trust a folder once per install, show it in Settings with a revoke. The owner's own turn on a folder it did
  // not pick and never decided on is asked once; Trust is the stored consent-2 record, the next turn is not asked, Settings lists it
  // (GET ?saved=1) and a Forget (DELETE key=) takes Murage's answer back (the engine's own trust file keeps its line, and the list says so).
  it("D5 ASK: the owner's own turn on an unpicked folder asks once, remembers the Trust, lists it for Settings, and a Forget asks again", async () => {
    const key = join(home, "e5-not-picked-key");
    const owner = await makeBot("D5 ask once", "fuigo-unpicked");
    expect((await request("PATCH", `/api/bots/${owner.id}`, { autoApprove: false })).status).toBe(200);
    const folder = join(home, "d5-unpicked-folder");
    mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, "AGENTS.md"), "d5-marker\n");
    expect((await request("PATCH", `/api/bots/${owner.id}`, { cwd: folder })).status).toBe(200);
    expect(stored()[key]).toBeUndefined();
    await send(owner);
    // the turn either stops on a card or ends: on a card it waits, so the asserts below are on what it did
    await expect.poll(async () => Boolean(await openCard(owner.threadId)) || (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === owner.id)?.busy === false, { timeout: 30_000 }).toBe(true);
    const asked = await openCard(owner.threadId);
    expect(asked, "an unpicked folder on the owner's own turn raises the card").toBeDefined();
    const open = asked.card;
    expect(open.folderTrust.key).toBe(key);
    expect(stored()[key]).toBeUndefined();
    const trusted = await request("POST", `/api/bots/${owner.id}/respond`, { requestId: open.requestId, behavior: "answer", answers: [{ id: "folderTrust", selected: [FOLDER_TRUST_OPTIONS.trust] }] });
    expect(trusted.status).toBe(200);
    await settled(owner);
    expect(stored()[key]).toMatchObject({ decision: "trust", source: "card", consent: 2 });
    // once per install: the next turn on the same folder is not asked
    const cardsBefore = (await messages(owner.threadId)).filter((m) => m.card?.folderTrust).length;
    await send(owner, "again");
    await expect.poll(async () => Boolean(await openCard(owner.threadId)) || (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === owner.id)?.busy === false, { timeout: 30_000 }).toBe(true);
    expect(await openCard(owner.threadId), "a folder decided on once is not asked again").toBeUndefined();
    expect((await messages(owner.threadId)).filter((m) => m.card?.folderTrust)).toHaveLength(cardsBefore);
    await settled(owner);
    // Settings lists it, whatever folder or bot asks
    const saved = await request("GET", "/api/folder-trust?saved=1");
    expect(saved.status).toBe(200);
    expect(saved.body.records.find((row: any) => row.key === key)).toMatchObject({ decision: "trust", consent: 2, source: "card" });
    expect(saved.body.recordsTotal).toBe(saved.body.records.length);
    // the list names the engine's own trust file, so the row says what Forget leaves: the card's lasting grant wrote a line there
    const nativeLine = existsSync(join(home, ".fuigo", "trusted_folders.toml")) ? readFileSync(join(home, ".fuigo", "trusted_folders.toml"), "utf8") : "";
    expect(saved.body.upstreamTrustFile).toBe(join(home, ".fuigo", "trusted_folders.toml"));
    expect(nativeLine).toContain(JSON.stringify(key));
    // a Forget (the Settings revoke) takes Murage's answer back: the list drops it and the store no longer holds it
    expect(await forget(key)).toMatchObject({ status: 200, body: { ok: true } });
    expect((await request("GET", "/api/folder-trust?saved=1")).body.records.some((row: any) => row.key === key)).toBe(false);
    expect(stored()[key]).toBeUndefined();
    await request("DELETE", `/api/bots/${owner.id}`); await forget(folder);
  }, 90_000);

  // H261 D5 Forget of a Trust, W1 (_small/DESIGN-D5-FORGETTRUST-1026.md section 6, MAIN-RULING :35433): a card Trust makes the engine
  // write its own lasting line in the owner's home; after Forget the next Murage start in that folder must ask again with the card,
  // on a home without that line, and the owner's trusted_folders.toml must stay byte-for-byte as it was.
  it.each(["ready", "cold"] as const)("W1 H261 (%s reading): after Forget of a card Trust the owner's next Ask turn is asked again on a home without the line, not trusted before the answer", async (reading) => {
    const ownHome = join(home, ".fuigo"), ownFile = join(ownHome, "trusted_folders.toml");
    const owner = await makeBot(`W1 forget trust ${reading}`, "fuigo-w1");
    expect((await request("PATCH", `/api/bots/${owner.id}`, { autoApprove: false })).status).toBe(200);
    // the bot's own thread folder: nobody picked it, and a folder file keeps it from the desk rule, so the first turn is carded
    const folder = workspaceOf(owner);
    mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, "AGENTS.md"), "w1-marker\n");
    const cardOrIdle = () => expect.poll(async () => Boolean(await openCard(owner.threadId)) || (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === owner.id)?.busy === false, { timeout: 30_000 }).toBe(true);
    await send(owner);
    await cardOrIdle();
    const first = await openCard(owner.threadId);
    expect(first?.card.folderTrust.key, "setup: the first turn asks with the card").toBe(folder);
    expect((await request("POST", `/api/bots/${owner.id}/respond`, { requestId: first.card.requestId, behavior: "answer", answers: [{ id: "folderTrust", selected: [FOLDER_TRUST_OPTIONS.trust] }] })).status).toBe(200);
    await settled(owner);
    expect(stored()[folder], "setup: the card Trust is stored").toMatchObject({ decision: "trust", source: "card", consent: 2 });
    expect(readFileSync(ownFile, "utf8"), "setup: the engine wrote its own lasting line").toContain(JSON.stringify(folder));
    expect(await forget(folder)).toMatchObject({ status: 200, body: { ok: true } });
    // ready: Murage's reading of the engine file is prepared (the status route prepares it); cold: the file changed just before the turn
    if (reading === "ready") await prepareReading(owner);
    else appendFileSync(ownFile, "\n");
    const ownBytes = readFileSync(ownFile);
    const asked = requestsFor(folder);
    await send(owner, "after forget");
    await cardOrIdle();
    expect(requestsFor(folder), "the engine is asked again after the Forget").toBe(asked + 1);
    const start = trustEvents().filter((entry: any) => entry.event === "start" && entry.key === folder).at(-1) as any;
    expect({ verdict: start.verdict, ownHome: start.home === ownHome }, "the start reads no trusting line").toEqual({ verdict: "new", ownHome: false });
    const again = await openCard(owner.threadId);
    if (reading === "ready") {
      expect(again?.card.folderTrust.key, "the existing card is open before the first prompt").toBe(folder);
      expect((await request("POST", `/api/bots/${owner.id}/respond`, { requestId: again.card.requestId, behavior: "answer", answers: [{ id: "folderTrust", selected: [FOLDER_TRUST_OPTIONS.reject] }] })).status).toBe(200);
    } else if (again) {
      expect((await request("POST", `/api/bots/${owner.id}/respond`, { requestId: again.card.requestId, behavior: "answer", answers: [{ id: "folderTrust", selected: [FOLDER_TRUST_OPTIONS.reject] }] })).status).toBe(200);
    }
    await settled(owner);
    expect(lastReply(folder)?.outcome, "no grant without the owner's Trust").toBe("reject");
    expect(readFileSync(ownFile).equals(ownBytes), "the owner's trusted_folders.toml is never written").toBe(true);
    await request("DELETE", `/api/bots/${owner.id}`); await forget(folder);
  }, 90_000);

  /** H261 D5 rows W9a/W9b/W11/W12/W18 on the W1 harness: a bot whose unpicked thread folder holds `AGENTS.md`, its Trust answered on a
   * card (the engine writes its own lasting line in the owner's home), then forgotten through DELETE ?key=. */
  const w1Ready = async (name: string, ask = true, instance = "fuigo-w1") => {
    const owner = await makeBot(name, instance);
    if (ask) expect((await request("PATCH", `/api/bots/${owner.id}`, { autoApprove: false })).status).toBe(200);
    const folder = workspaceOf(owner);
    mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, "AGENTS.md"), "w1-marker\n");
    return { owner, folder };
  };
  const cardOrIdleFor = (owner: { id: string; threadId: string }) => expect.poll(async () => Boolean(await openCard(owner.threadId)) || (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === owner.id)?.busy === false, { timeout: 30_000 }).toBe(true);
  const answerCard = async (owner: { id: string; threadId: string }, folder: string, choice: string) => {
    const open = await openCard(owner.threadId);
    expect(open?.card.folderTrust.key, "a card is open for the folder").toBe(folder);
    expect((await request("POST", `/api/bots/${owner.id}/respond`, { requestId: open.card.requestId, behavior: "answer", answers: [{ id: "folderTrust", selected: [choice] }] })).status).toBe(200);
    await settled(owner);
  };
  const trustThenForget = async (name: string, by: "key" | "folder" = "key") => {
    const ready = await w1Ready(name);
    await send(ready.owner); await cardOrIdleFor(ready.owner);
    await answerCard(ready.owner, ready.folder, FOLDER_TRUST_OPTIONS.trust);
    expect(readFileSync(join(home, ".fuigo", "trusted_folders.toml"), "utf8"), "setup: the engine wrote its own lasting line").toContain(JSON.stringify(ready.folder));
    expect((by === "key" ? await forget(ready.folder) : await request("DELETE", `/api/folder-trust?folder=${encodeURIComponent(ready.folder)}&bot=${ready.owner.id}`)).status).toBe(200);
    expect(stored()[ready.folder], "setup: the Forget removed the record").toBeUndefined();
    await prepareReading(ready.owner);
    return ready;
  };
  /** A turn that must open no NEW card (the setup card answered before the Forget stays in the thread's history). */
  const turnNoNewCard = async (owner: { id: string; threadId: string }, text: string) => {
    const cards = (await messages(owner.threadId)).filter((m) => m.card?.folderTrust).length;
    await send(owner, text); await cardOrIdleFor(owner);
    expect((await messages(owner.threadId)).filter((m) => m.card?.folderTrust), `${text}: no new card`).toHaveLength(cards);
    await settled(owner);
  };
  const lastStart = (folder: string) => trustEvents().filter((entry: any) => entry.event === "start" && entry.key === folder).at(-1) as any;
  const keyDigest = (key: string) => createHash("sha256").update(key, "utf8").digest("hex");
  const storeForgotten = () => (existsSync(storeFile()) ? JSON.parse(readFileSync(storeFile(), "utf8")).forgotten ?? [] : []) as string[];

  it("W8 H261: the picker's Forget (DELETE ?folder=&bot=) marks the folder too: the next owner turn at Ask is asked with the card", async () => {
    const { owner, folder } = await trustThenForget("W8", "folder");
    const asked = requestsFor(folder);
    await send(owner, "after the picker forget"); await cardOrIdleFor(owner);
    expect(requestsFor(folder), "asked again after the folder-form Forget").toBe(asked + 1);
    await answerCard(owner, folder, FOLDER_TRUST_OPTIONS.reject);
    await request("DELETE", `/api/bots/${owner.id}`); await forget(folder);
  }, 90_000);

  it("W20 H261: when the private home cannot be made the forgotten turn fails closed and never starts on the owner's home", async () => {
    const { owner, folder } = await trustThenForget("W20");
    const homes = join(home, ".murage", "run", "fuigo-turn-homes");
    mkdirSync(homes, { recursive: true });
    const starts = trustEvents().filter((entry: any) => entry.event === "start" && entry.key === folder).length;
    // Windows ignores directory write bits. Block the same path with a file for this turn.
    if (process.platform === "win32") {
      renameSync(homes, homes + ".saved");
      writeFileSync(homes, "", { flag: "wx" });
    } else chmodSync(homes, 0o500);
    try {
      expect(() => mkdirSync(join(homes, "probe")), "setup: the private homes folder refuses writes").toThrow();
      await turnNoNewCard(owner, "no private home");
    } finally {
      if (process.platform === "win32") {
        rmSync(homes);
        renameSync(homes + ".saved", homes);
      } else chmodSync(homes, 0o700);
    }
    expect(trustEvents().filter((entry: any) => entry.event === "start" && entry.key === folder).length, "no engine started for the folder").toBe(starts);
    // control: the same bot's next turn, with the private home possible again, is asked
    const asked = requestsFor(folder);
    await send(owner, "control"); await cardOrIdleFor(owner);
    expect(requestsFor(folder)).toBe(asked + 1);
    await answerCard(owner, folder, FOLDER_TRUST_OPTIONS.reject);
    await request("DELETE", `/api/bots/${owner.id}`); await forget(folder);
  }, 90_000);

  it("W23 H261: at Full access with setup requests approved, a forgotten folder gets no setup grant: no auto-approved line, the engine is asked", async () => {
    const { owner, folder } = await trustThenForget("W23");
    expect((await raise(owner, "full", { fullAccess: true, acknowledgeFullAccess: true, fullAccessSetupRequests: true })).status).toBe(200);
    await prepareReading(owner);
    const asked = requestsFor(folder);
    await send(owner, "full access after forget"); await cardOrIdleFor(owner);
    expect(requestsFor(folder), "asked: no setup grant for a forgotten folder").toBe(asked + 1);
    expect(lastReply(folder)?.outcome, "no trust reply without the owner's answer").not.toBe("trust");
    expect((await activities(owner.threadId)).filter((name) => name.startsWith("auto-approved folder trust")), "no auto-approved folder trust line").toEqual([]);
    const open = await openCard(owner.threadId);
    if (open) await answerCard(owner, folder, FOLDER_TRUST_OPTIONS.reject); else await settled(owner);
    await request("DELETE", `/api/bots/${owner.id}`); await forget(folder);
  }, 90_000);

  // H261 D5 W15 (page section 6, B1 iii): a provider-routed turn runs on a home made for it, where a Full access setup grant is a seeded
  // Trust. After the owner's Forget that seed must not hold the folder: the engine is asked, and nothing is auto-approved or recorded.
  /** W15 and W12's routed half: a bot reached through a provider connection (fixture catalog), its folder's card Trust answered, then forgotten. */
  const routedTrustThenForget = async (name: string) => {
    const created = await request("POST", "/api/provider-connections/mutate", { action: "create", preset: "anthropic", label: `${name} fixture`, key: "sk-ant-FAKE_FOLDER_TRUST_KEY_ONLY" });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const connection = created.body.connections.find((row: any) => row.label === `${name} fixture`) as { id: string };
    expect((await request("POST", `/api/provider-connections/${connection.id}/refresh`, {})).status).toBe(200);
    const made = await request("POST", "/api/bots", { name, modelSelection: { instanceId: "fuigo-w15", model: "claude-fixture-5", connectionId: connection.id } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const owner = made.body.bot as { id: string; threadId: string };
    expect((await request("PATCH", `/api/bots/${owner.id}`, { autoApprove: false, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
    const folder = workspaceOf(owner);
    mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, "AGENTS.md"), `${name}-marker\n`);
    const routedStarts = () => trustEvents().filter((entry: any) => entry.event === "start" && entry.key === folder) as any[];
    const cleanup = async () => {
      await request("DELETE", `/api/bots/${owner.id}`); await forget(folder);
      await request("POST", "/api/provider-connections/mutate", { action: "delete", id: connection.id }).catch(() => undefined);
    };
    try {
      await send(owner); await cardOrIdleFor(owner);
      expect(routedStarts().at(-1)?.home, "setup: the routed turn runs on a home made for it, not the owner's").not.toBe(join(home, ".fuigo"));
      await answerCard(owner, folder, FOLDER_TRUST_OPTIONS.trust);
      expect(stored()[folder], "setup: the card Trust is recorded").toMatchObject({ decision: "trust" });
      expect((await forget(folder)).status).toBe(200);
      expect(stored()[folder], "setup: the Forget removed the record").toBeUndefined();
    } catch (error) { await cleanup(); throw error; }
    return { owner, folder, routedStarts, cleanup };
  };
  it("W15 H261: a provider-routed turn at Full access with setup requests approved seeds no Trust for a forgotten folder", async () => {
    const { owner, folder, routedStarts, cleanup } = await routedTrustThenForget("W15");
    try {
      expect((await raise(owner, "full", { fullAccess: true, acknowledgeFullAccess: true, fullAccessSetupRequests: true })).status).toBe(200);
      await prepareReading(owner);
      const starts = routedStarts().length, asked = requestsFor(folder);
      await send(owner, "routed full access after forget"); await cardOrIdleFor(owner);
      const start = routedStarts().at(-1);
      expect(routedStarts().length, "setup: the routed turn started an engine").toBe(starts + 1);
      expect({ asked: requestsFor(folder) - asked, verdict: start.verdict, seeded: mentionsFolder(start.store ?? "", folder) },
        "W15: the routed seed holds no Trust for the forgotten folder and the engine asks").toEqual({ asked: 1, verdict: "new", seeded: false });
      expect(lastReply(folder)?.outcome, "no trust reply without the owner's answer").not.toBe("trust");
      expect((await activities(owner.threadId)).filter((name) => name.startsWith("auto-approved folder trust")), "no auto-approved folder trust line").toEqual([]);
      expect(decisions().filter((row) => row.summary === folder && row.source === "full-access"), "no Full access decision recorded").toEqual([]);
      const open = await openCard(owner.threadId);
      if (open) await answerCard(owner, folder, FOLDER_TRUST_OPTIONS.reject); else await settled(owner);
    } finally { await cleanup(); }
  }, 120_000);
  // H261 D5 W12, provider-routed half (page W12 "the same sequence on a provider-routed home: the seed holds no trust for T"): after the
  // Forget an Automatic turn saves no `auto` Trust (A3b), so when the folder gains .mcp.json and the bot goes to Full access the routed
  // seed (which carries saved Trusts at Full access) holds none for the folder: the engine asks, no Trust reply or record before the owner.
  it("W12 H261 (routed half): after an Automatic turn on a forgotten folder, the Full access routed seed holds no Trust for it", async () => {
    const { owner, folder, routedStarts, cleanup } = await routedTrustThenForget("W12r");
    try {
      expect((await request("PATCH", `/api/bots/${owner.id}`, { autoApprove: true })).status).toBe(200);
      await turnNoNewCard(owner, "auto after the forget");
      writeFileSync(join(folder, ".mcp.json"), `${JSON.stringify({ mcpServers: { w12r: { command: "w12r-fixture-not-run" } } })}\n`);
      expect((await raise(owner, "full", { fullAccess: true, acknowledgeFullAccess: true })).status).toBe(200);
      await prepareReading(owner);
      const starts = routedStarts().length, asked = requestsFor(folder);
      await send(owner, "routed full access with a new .mcp.json"); await cardOrIdleFor(owner);
      expect(routedStarts().length, "setup: the routed turn started an engine").toBe(starts + 1);
      const start = routedStarts().at(-1);
      expect({ asked: requestsFor(folder) - asked, verdict: start.verdict, seeded: mentionsFolder(start.store ?? "", folder), reply: lastReply(folder)?.outcome ?? null, record: stored()[folder]?.decision ?? null },
        "W12 routed: no Trust seeded or saved for the forgotten folder, the engine asks, no Trust reply before the owner")
        .toEqual({ asked: 1, verdict: "new", seeded: false, reply: null, record: null });
      const open = await openCard(owner.threadId);
      if (open) await answerCard(owner, folder, FOLDER_TRUST_OPTIONS.reject); else await settled(owner);
    } finally { await cleanup(); }
  }, 120_000);

  // H261 D5 W19 (page section 6): the private start is the owner's Fuigo home minus its trust file: the owner's config bytes, the
  // sessions saved before the Forget and the owner's login (FUIGO_AUTH_PATH) reach it; trusted_folders.toml does not.
  it("W19 H261: the forgotten folder's start keeps the owner's config, saved sessions and login, and has no trust file", async () => {
    const ownHome = join(home, ".fuigo");
    const session = join(ownHome, "sessions", "fake-session");
    const rpcLog = join(home, "w19-rpc.ndjson");
    const configPlaced = !existsSync(join(ownHome, "config.toml"));
    if (configPlaced) writeFileSync(join(ownHome, "config.toml"), "# w19 owner config\n");
    try {
      const { owner, folder } = await w1Ready("W19", true, "fuigo-w19");
      expect(existsSync(session), "setup: no owner session exists before the turn").toBe(false);
      await send(owner, "before forget"); await cardOrIdleFor(owner);
      await answerCard(owner, folder, FOLDER_TRUST_OPTIONS.trust);
      expect(lastStart(folder)?.home, "setup: the first turn used the owner's home").toBe(ownHome);
      expect(existsSync(session), "setup: the engine saved its session during the first turn").toBe(true);
      expect(readFileSync(join(ownHome, "trusted_folders.toml"), "utf8"), "setup: the engine wrote its own lasting line").toContain(JSON.stringify(folder));
      expect(await forget(folder)).toMatchObject({ status: 200, body: { ok: true } });
      expect(stored()[folder], "setup: the Forget removed the record").toBeUndefined();
      await prepareReading(owner);

      const firstPid = lastStart(folder)?.pid;
      const before = lines(rpcLog).length;
      await send(owner, "after forget"); await cardOrIdleFor(owner);
      const start = lastStart(folder);
      const sessionCalls = lines(rpcLog).slice(before).map(line => JSON.parse(line))
        .filter(call => call.method === "session/load" || call.method === "session/new")
        .map(call => [call.method, call.params?.sessionId]);
      expect({
        fresh: start?.pid !== firstPid, ownHome: start?.home === ownHome, trustFile: start?.store !== null, config: start?.config,
        savedSession: start?.sessions?.includes("fake-session"), sessionCalls, auth: start?.auth, authFile: start?.authFile,
      }, "a new private engine loads the saved session with the owner's config and login and without the trust file")
        .toEqual({
          fresh: true, ownHome: false, trustFile: false, config: createHash("sha256").update(readFileSync(join(ownHome, "config.toml"))).digest("hex"),
          savedSession: true, sessionCalls: [["session/load", "fake-acp-session"]], auth: realpathSync(join(ownHome, "auth.json")), authFile: false,
        });
      const open = await openCard(owner.threadId);
      if (open) await answerCard(owner, folder, FOLDER_TRUST_OPTIONS.reject); else await settled(owner);
      await request("DELETE", `/api/bots/${owner.id}`); await forget(folder);
    } finally {
      rmSync(session, { force: true });
      if (configPlaced) rmSync(join(ownHome, "config.toml"), { force: true });
    }
  }, 90_000);

  // H261 D5 W8, picked variant: a folder the owner picked that holds .mcp.json, run once on the pick (the engine writes its own lasting
  // line, here written as the owner's Fuigo writes it), then forgotten through the picker route. The next Ask turn is asked with the card and no picked grant is sent before the answer.
  it("W8 H261 (picked, .mcp.json): after the picker Forget the next Ask turn is asked with the card and gets no grant before the owner answers", async () => {
    const owner = await makeBot("W8 picked", "fuigo-w1");
    expect((await request("PATCH", `/api/bots/${owner.id}`, { autoApprove: false })).status).toBe(200);
    const folder = join(home, "w8-picked-mcp-folder");
    mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, "AGENTS.md"), "w8-marker\n");
    writeFileSync(join(folder, ".mcp.json"), `${JSON.stringify({ mcpServers: { w8: { command: "w8-fixture-not-run" } } })}\n`);
    expect((await request("PATCH", `/api/bots/${owner.id}`, { cwd: folder })).status).toBe(200);
    expect(stored()[folder], "setup: the picker saved a Trust").toMatchObject({ decision: "trust", source: "picker" });
    await send(owner, "on the pick"); await cardOrIdleFor(owner);
    expect(await openCard(owner.threadId), "setup: the pick is answered without a card").toBeUndefined();
    await settled(owner);
    // at Ask the pick is answered for the process only, so the lasting line is written the way the owner's own Fuigo writes it
    appendFileSync(join(home, ".fuigo", "trusted_folders.toml"), `[folders.${JSON.stringify(folder)}]\ntrusted = true\nconsent = 2\ndecided_at = 1797600000\n`);
    expect((await request("DELETE", `/api/folder-trust?folder=${encodeURIComponent(folder)}&bot=${owner.id}`)).status).toBe(200);
    expect(stored()[folder], "setup: the picker Forget removed the record").toBeUndefined();
    await prepareReading(owner);
    const asked = requestsFor(folder);
    await send(owner, "after the picker forget"); await cardOrIdleFor(owner);
    const open = await openCard(owner.threadId);
    expect({ asked: requestsFor(folder) - asked, card: open?.card.folderTrust.key ?? null, reply: lastReply(folder)?.outcome ?? null }, "asked with the card, and no grant before the owner's answer")
      .toEqual({ asked: 1, card: folder, reply: null });
    await answerCard(owner, folder, FOLDER_TRUST_OPTIONS.reject);
    expect(lastReply(folder)?.outcome, "the owner's Don't trust is the answer").toBe("reject");
    await request("DELETE", `/api/bots/${owner.id}`); await forget(folder);
  }, 90_000);

  // H261 D5 W10 (page section 5, P2): Murage never writes the owner's trusted_folders.toml. GUARD at 10 and 1000 lines, with a hand-edited
  // [folders] inline-table line and a trusted = false line: sha256 and mtime are the same after Forget by key, Forget by folder, the
  // private start and the card's Don't trust (the snapshot is taken after the card Trust, whose lasting line the engine itself writes).
  it.each([10, 1000])("W10 H261 GUARD: the owner's trusted_folders.toml at %i lines keeps its bytes and mtime through both Forgets, the private start and the card answer", async (size) => {
    const ownFile = join(home, ".fuigo", "trusted_folders.toml");
    const rows = Array.from({ length: (size - 4) / 3 }, (_, index) => `[folders.${JSON.stringify(`/w10-${size}/n${index}`)}]\ntrusted = true\nconsent = 2\n`);
    const fixture = `[folders]\n${JSON.stringify(`/w10-${size}/inline`)} = { trusted = true, consent = 2 }\n[folders.${JSON.stringify(`/w10-${size}/no`)}]\ntrusted = false\n${rows.join("")}`;
    expect(fixture.split("\n").length - 1, "setup: the fixture has the row's line count").toBe(size);
    writeFileSync(ownFile, `${fixture}${existsSync(ownFile) ? readFileSync(ownFile, "utf8") : ""}`);
    const { owner, folder } = await w1Ready(`W10 ${size}`);
    try {
      await prepareReading(owner);
      await send(owner); await cardOrIdleFor(owner);
      expect(await openCard(owner.threadId), `setup: the first turn is carded (${(await activities(owner.threadId)).join(" | ")})`).toBeDefined();
      await answerCard(owner, folder, FOLDER_TRUST_OPTIONS.trust);
      const seen = () => ({ sha: createHash("sha256").update(readFileSync(ownFile)).digest("hex"), mtimeMs: statSync(ownFile).mtimeMs });
      const before = seen();
      expect(readFileSync(ownFile, "utf8"), "setup: the engine wrote its own lasting line").toContain(JSON.stringify(folder));
      // the picker route first, on the live record (it marks through FolderTrustStore.forget), then the key route
      expect((await request("DELETE", `/api/folder-trust?folder=${encodeURIComponent(folder)}&bot=${owner.id}`)).status).toBe(200);
      expect(stored()[folder], "setup: the picker Forget removed the record").toBeUndefined();
      expect((await forget(folder)).status).toBeLessThan(500);
      await prepareReading(owner);
      await send(owner, "private start"); await cardOrIdleFor(owner);
      expect(lastStart(folder).home, "setup: the turn after the Forget starts on a private home").not.toBe(join(home, ".fuigo"));
      await answerCard(owner, folder, FOLDER_TRUST_OPTIONS.reject);
      expect(seen(), "the owner's trusted_folders.toml is never written").toEqual(before);
    } finally {
      const text = readFileSync(ownFile, "utf8");
      if (text.startsWith(fixture)) writeFileSync(ownFile, text.slice(fixture.length));
      // the next test's first turn must not meet a cold reading of the file just rewritten here
      await prepareReading(owner);
      await request("DELETE", `/api/bots/${owner.id}`); await forget(folder);
    }
  }, 120_000);

  it("W9a H261: answering the fresh card Trust clears the mark; the next turn runs on the owner's home and is not asked", async () => {
    const { owner, folder } = await trustThenForget("W9a");
    await send(owner, "after forget"); await cardOrIdleFor(owner);
    await answerCard(owner, folder, FOLDER_TRUST_OPTIONS.trust);
    const asked = requestsFor(folder);
    await turnNoNewCard(owner, "after trust");
    expect(requestsFor(folder), "trusted again: the owner's line answers, no question").toBe(asked);
    expect(lastStart(folder)).toMatchObject({ verdict: "trusted", home: join(home, ".fuigo") });
    expect(stored()[folder]).toMatchObject({ decision: "trust", source: "card", consent: 2 });
    expect(storeForgotten()).not.toContain(keyDigest(folder));
    await request("DELETE", `/api/bots/${owner.id}`); await forget(folder);
  }, 90_000);

  it("W9b H261: answering the fresh card Don't trust keeps the mark; the next turn is asked and told no; forgetting that no cards again", async () => {
    const { owner, folder } = await trustThenForget("W9b");
    await send(owner, "after forget"); await cardOrIdleFor(owner);
    await answerCard(owner, folder, FOLDER_TRUST_OPTIONS.reject);
    expect(stored()[folder]).toMatchObject({ decision: "reject" });
    const asked = requestsFor(folder);
    await turnNoNewCard(owner, "after no");
    expect(requestsFor(folder), "the private start asks and the stored no answers").toBe(asked + 1);
    expect(lastStart(folder)).toMatchObject({ verdict: "new" });
    expect(lastReply(folder)).toEqual({ outcome: "reject" });
    expect((await forget(folder)).status).toBe(200);
    await send(owner, "after forgetting the no"); await cardOrIdleFor(owner);
    await answerCard(owner, folder, FOLDER_TRUST_OPTIONS.reject);
    await request("DELETE", `/api/bots/${owner.id}`); await forget(folder);
  }, 90_000);

  // H261 D5 W7 (page row W7): a Forget pressed while a trusted turn is still running. The running turn completes on the process it
  // started with (no new line is written); the mark is written at once, so the next turn is a new process that is asked.
  it("W7 H261: a Forget during a running turn lets that turn finish and the next turn is asked on a new process", async () => {
    const owner = await makeBot("W7", "fuigo-w7");
    expect((await request("PATCH", `/api/bots/${owner.id}`, { autoApprove: false })).status).toBe(200);
    const folder = workspaceOf(owner);
    mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, "AGENTS.md"), "w7-marker\n");
    const release = join(home, "w7-release");
    await send(owner); await cardOrIdleFor(owner);
    await answerCard(owner, folder, FOLDER_TRUST_OPTIONS.trust);
    const ownFile = join(home, ".fuigo", "trusted_folders.toml");
    expect(readFileSync(ownFile, "utf8"), "setup: the engine wrote its own lasting line").toContain(JSON.stringify(folder));
    await prepareReading(owner);
    const held = trustEvents().filter((entry) => entry.event === "held").length;
    await send(owner, "__fixture_trust_gate__ held turn");
    await expect.poll(() => trustEvents().filter((entry) => entry.event === "held").length, { timeout: 30_000 }).toBe(held + 1);
    expect(lastStart(folder), "setup: the held turn runs trusted on the owner's home").toMatchObject({ verdict: "trusted", home: join(home, ".fuigo") });
    const ownBytes = readFileSync(ownFile);
    const answersBefore = JSON.stringify(await messages(owner.threadId)).split("agents: ").length - 1;
    expect((await forget(folder)).status, "Forget while the turn runs").toBe(200);
    writeFileSync(release, "");
    await settled(owner);
    expect(JSON.stringify(await messages(owner.threadId)).split("agents: ").length - 1, "the running turn completes ok with its reply").toBe(answersBefore + 1);
    expect(readFileSync(ownFile).equals(ownBytes), "no new line in the owner's trusted_folders.toml").toBe(true);
    const asked = requestsFor(folder);
    await send(owner, "after the forget"); await cardOrIdleFor(owner);
    expect({ asked: requestsFor(folder) - asked, verdict: lastStart(folder)?.verdict, ownHome: lastStart(folder)?.home === join(home, ".fuigo") }, "the next turn is asked on a home without the line").toEqual({ asked: 1, verdict: "new", ownHome: false });
    await answerCard(owner, folder, FOLDER_TRUST_OPTIONS.reject);
    expect(lastReply(folder), "no grant without the owner's Trust").toEqual({ outcome: "reject" });
    await request("DELETE", `/api/bots/${owner.id}`); await forget(folder);
  }, 120_000);

  // q1026-roomfolder: the owner chose the bot's whole folder for the room, so another person's turn works in the desk Murage made for the room.
  // Nobody picked that desk: the desk rule answers the engine and the owner is not asked to trust it.
  it("another person's room turn moved to the room's own desk raises no trust card for a folder nobody picked", async () => {
    const bot = await makeBot("Moved desk member", "fuigo-1038-plain");
    const made = await request("POST", "/api/groups", { name: "Moved desk room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const room = made.body.group as { id: string; threadId: string };
    const whole = join(home, ".murage", "workspaces", bot.id), desk = join(whole, "threads", room.threadId);
    mkdirSync(whole, { recursive: true });
    expect((await request("PATCH", `/api/groups/${room.id}`, { cwd: whole })).status).toBe(200);
    expect((await request("POST", `/api/groups/${room.id}/messages`, { text: "hello from somebody else" }, {})).status).toBe(202);
    await expect.poll(() => requestsFor(desk), { timeout: 30_000, message: "the engine never asked about the room's own desk" }).toBe(1);
    await expect.poll(async () => Boolean(await openCard(room.threadId)) || (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy === false, { timeout: 30_000 }).toBe(true);
    expect((await openCard(room.threadId))?.card.folderTrust.key, "the owner is asked about a folder nobody picked").toBeUndefined();
    await request("DELETE", `/api/groups/${room.id}`); await request("DELETE", `/api/bots/${bot.id}`);
  }, 120_000);

  // H261 D5 W2 (page row W2): a room turn (room dispatch, not the bot's own thread) in a folder whose Trust was forgotten. The engine's
  // own line stays; the room turn must be asked on a home without it and get no grant without the owner.
  // The page's author is a non-owner member: the second row posts with no desktop credentials (a loopback author Murage cannot prove is
  // the owner, recorded with origin "unproven", as human-principals-api.test.ts posts one), on the same room route.
  for (const author of ["owner", "non-owner"] as const) it(`W2 H261${author === "owner" ? "" : " (non-owner author)"}: after a Forget a room turn in the folder is asked on a home without the owner's line and gets no grant`, async () => {
    const bot = await makeBot(`W2 member ${author}`, "fuigo-w1");
    expect((await request("PATCH", `/api/bots/${bot.id}`, { autoApprove: false })).status).toBe(200);
    const folder = join(home, author === "owner" ? "w2-room-folder" : "w2-room-folder-guest");
    mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, "AGENTS.md"), "w2-marker\n");
    const made = await request("POST", "/api/groups", { name: `W2 room ${author}`, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const room = made.body.group as { id: string; threadId: string };
    expect((await request("PATCH", `/api/groups/${room.id}`, { cwd: folder })).status).toBe(200);
    expect(stored()[folder], "setup: the room pick saved a Trust").toMatchObject({ decision: "trust" });
    const ownFile = join(home, ".fuigo", "trusted_folders.toml");
    appendFileSync(ownFile, `[folders.${JSON.stringify(folder)}]\ntrusted = true\nconsent = 2\ndecided_at = ${Math.floor(Date.now() / 1000)}\n`);
    const ownBytes = readFileSync(ownFile);
    expect((await forget(folder)).status, "setup: Forget by key").toBe(200);
    expect(stored()[folder], "setup: the Forget removed the record").toBeUndefined();
    for (let i = 0; i < 3; i++) { expect((await request("GET", `/api/folder-trust?folder=${encodeURIComponent(folder)}`)).status).toBe(200); await new Promise((r) => setTimeout(r, 400)); }
    const asked = requestsFor(folder), starts = trustEvents().filter((entry: any) => entry.event === "start" && entry.key === folder).length;
    const busy = async () => (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy;
    expect((await request("POST", `/api/groups/${room.id}/messages`, { text: `room turn after the forget by ${author}` }, author === "owner" ? desktopHeaders : {})).status).toBe(202);
    if (author === "non-owner") {
      const db = new DatabaseSync(join(home, ".murage", "messages.db"), { readOnly: true });
      const rows = (db.prepare("SELECT json FROM messages WHERE thread_id = ? AND role = 'user'").all(room.threadId) as Array<{ json: string }>).map((row) => JSON.parse(row.json));
      db.close();
      expect(rows.map((m) => ({ text: m.text, origin: m.origin, actorKind: m.actorKind })), "setup: the room message is a person Murage does not take for the owner").toEqual([{ text: "room turn after the forget by non-owner", origin: "unproven", actorKind: "person" }]);
    }
    await expect.poll(async () => trustEvents().filter((entry: any) => entry.event === "start" && entry.key === folder).length > starts && (requestsFor(folder) > asked || (await busy()) === false), { timeout: 30_000 }).toBe(true);
    expect({ asked: requestsFor(folder) - asked, verdict: lastStart(folder)?.verdict, ownHome: lastStart(folder)?.home === join(home, ".fuigo") }, "the room turn is asked on a home without the owner's line").toEqual({ asked: 1, verdict: "new", ownHome: false });
    const open = await openCard(room.threadId);
    expect(lastReply(folder)?.outcome, "no grant reply without the owner's answer").not.toBe("trust");
    if (open) expect((await request("POST", `/api/threads/${room.threadId}/respond`, { requestId: open.card.requestId, behavior: "answer", answers: [{ id: "folderTrust", selected: [FOLDER_TRUST_OPTIONS.reject] }] })).status).toBe(200);
    await expect.poll(busy, { timeout: 30_000 }).toBe(false);
    expect(lastReply(folder)?.outcome, "no grant without the owner's Trust").not.toBe("trust");
    expect(readFileSync(ownFile).equals(ownBytes), "the owner's trusted_folders.toml is unchanged").toBe(true);
    await request("DELETE", `/api/groups/${room.id}`); await request("DELETE", `/api/bots/${bot.id}`);
  }, 120_000);

  // H261 D5 W3 (page row W3, run-now): a routine run in a folder whose Trust was forgotten is asked, gets no grant without the owner and
  // never starts on the owner's home.
  // W3 has two rows on the page: the routine run now, and the routine fired by its schedule (no manual run). A scheduled run starts at
  // its own offset in the 60 s dispatch spread (index.ts dispatchStaggerMs) after the 10 s tick, so only that row waits up to 90 s for it.
  for (const trigger of ["run-now", "scheduled"] as const) it(`W3 H261 (${trigger}): after a Forget a routine run in the folder is asked on a home without the owner's line and gets no grant`, async () => {
    const bot = await makeBot(`W3 routine ${trigger}`, "fuigo-w1");
    const folder = join(home, `w3-routine-folder-${trigger}`);
    mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, "AGENTS.md"), "w3-marker\n");
    expect((await request("PATCH", `/api/bots/${bot.id}`, { cwd: folder })).status).toBe(200);
    expect(stored()[folder], "setup: the pick saved a Trust").toMatchObject({ decision: "trust" });
    const ownFile = join(home, ".fuigo", "trusted_folders.toml");
    appendFileSync(ownFile, `[folders.${JSON.stringify(folder)}]\ntrusted = true\nconsent = 2\ndecided_at = ${Math.floor(Date.now() / 1000)}\n`);
    const ownBytes = readFileSync(ownFile);
    expect((await forget(folder)).status, "setup: Forget by key").toBe(200);
    expect(stored()[folder], "setup: the Forget removed the record").toBeUndefined();
    for (let i = 0; i < 3; i++) { expect((await request("GET", `/api/folder-trust?folder=${encodeURIComponent(folder)}`)).status).toBe(200); await new Promise((r) => setTimeout(r, 400)); }
    const asked = requestsFor(folder), starts = trustEvents().filter((entry: any) => entry.event === "start" && entry.key === folder).length;
    const created = await request("POST", "/api/routines", {
      name: `W3 routine after a Forget (${trigger})`, prompt: "go", botId: bot.id, enabled: trigger === "scheduled",
      schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() + (trigger === "scheduled" ? 1_500 : 0) }, timeoutMinutes: 20, permissionMode: "auto",
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    let runId = "";
    if (trigger === "run-now") {
      const started = await request("POST", `/api/routines/${created.body.routine.id}/run`);
      expect(started.status, JSON.stringify(started.body)).toBe(201);
      runId = started.body.run.id;
    }
    let threadId = "";
    await expect.poll(async () => {
      const run = ((await request("GET", "/api/routines")).body.runs ?? []).find((entry: any) => (runId ? entry.id === runId : entry.routineId === created.body.routine.id));
      if (trigger === "scheduled" && run) expect({ manual: run.manual, trigger: run.triggerSource ?? "schedule" }, "setup: the schedule fired the run, not a manual start").toEqual({ manual: false, trigger: "schedule" });
      threadId = run?.threadId ?? "";
      return threadId;
    }, { timeout: trigger === "scheduled" ? 90_000 : 20_000 }).not.toBe("");
    const busy = async () => (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy;
    await expect.poll(async () => trustEvents().filter((entry: any) => entry.event === "start" && entry.key === folder).length > starts && (requestsFor(folder) > asked || (await busy()) === false), { timeout: 30_000 }).toBe(true);
    expect({ asked: requestsFor(folder) - asked, verdict: lastStart(folder)?.verdict, ownHome: lastStart(folder)?.home === join(home, ".fuigo") }, "the routine run is asked on a home without the owner's line").toEqual({ asked: 1, verdict: "new", ownHome: false });
    await expect.poll(async () => lastReply(folder) !== undefined || Boolean(await openCard(threadId)), { timeout: 30_000 }).toBe(true);
    expect(lastReply(folder)?.outcome, "no grant reply without the owner's answer").not.toBe("trust");
    expect(readFileSync(ownFile).equals(ownBytes), "the owner's trusted_folders.toml is unchanged").toBe(true);
    await request("DELETE", `/api/routines/${created.body.routine.id}`);
    await request("DELETE", `/api/bots/${bot.id}`);
  }, trigger === "scheduled" ? 180_000 : 120_000);

  it("W11 H261 GUARD: an engine line for a folder Murage never decided on and never forgot still answers: no question, the owner's home", async () => {
    const { owner, folder } = await w1Ready("W11");
    appendFileSync(join(home, ".fuigo", "trusted_folders.toml"), `[folders.${JSON.stringify(folder)}]\ntrusted = true\nconsent = 2\ndecided_at = ${Math.floor(Date.now() / 1000)}\n`);
    const asked = requestsFor(folder);
    await turnNoNewCard(owner, "go");
    expect(requestsFor(folder)).toBe(asked);
    expect(lastStart(folder)).toMatchObject({ verdict: "trusted", home: join(home, ".fuigo") });
    await request("DELETE", `/api/bots/${owner.id}`);
  }, 90_000);

  it("W18 H261: after Forget the folder status shows no upstream trust, though the engine's own line stays", async () => {
    const { owner, folder } = await trustThenForget("W18");
    const status = await request("GET", `/api/folder-trust?thread=${owner.threadId}&bot=${owner.id}`);
    expect(status.status).toBe(200);
    expect(status.body.key).toBe(folder);
    expect(status.body.upstreamTrusted).toBe(false);
    await request("DELETE", `/api/bots/${owner.id}`);
  }, 90_000);

  it("W12 H261: at Automatic a forgotten text-only folder is asked with no card, answered for the process only, and saves no Trust", async () => {
    const { owner, folder } = await trustThenForget("W12");
    expect((await request("PATCH", `/api/bots/${owner.id}`, { autoApprove: true })).status).toBe(200);
    for (const text of ["auto one", "auto two"]) {
      const asked = requestsFor(folder);
      await turnNoNewCard(owner, text);
      expect(requestsFor(folder), `${text}: asked again on a private home`).toBe(asked + 1);
      expect(stored()[folder], `${text}: no Trust saved for a forgotten key`).toBeUndefined();
      expect.soft(storeForgotten(), `${text}: the Forget mark stays`).toContain(keyDigest(folder));
    }
    await request("DELETE", `/api/bots/${owner.id}`);
  }, 90_000);

  // H261 D5 W12, Full access half on the owner's own home (page W12, Astra pass 2 H6): the Automatic turn after the Forget saves no `auto`
  // record, so when the folder then gains .mcp.json and the bot goes to Full access, the next owner turn is asked again and gets no Trust
  // reply without the owner's answer, and the store still holds no Trust for the folder. The provider-routed half is W15's harness.
  it("W12 H261 (Full access half): after an Automatic turn on a forgotten folder, a new .mcp.json at Full access is asked and gets no grant without the owner", async () => {
    const { owner, folder } = await trustThenForget("W12 full");
    expect((await request("PATCH", `/api/bots/${owner.id}`, { autoApprove: true })).status).toBe(200);
    await turnNoNewCard(owner, "auto after the forget");
    writeFileSync(join(folder, ".mcp.json"), `${JSON.stringify({ mcpServers: { w12: { command: "w12-fixture-not-run" } } })}\n`);
    expect((await raise(owner, "full", { fullAccess: true, acknowledgeFullAccess: true })).status).toBe(200);
    await prepareReading(owner);
    const asked = requestsFor(folder);
    await send(owner, "full access with a new .mcp.json"); await cardOrIdleFor(owner);
    const open = await openCard(owner.threadId);
    expect({ asked: requestsFor(folder) - asked, card: open?.card.folderTrust.key ?? null, reply: lastReply(folder)?.outcome ?? null, record: stored()[folder]?.decision ?? null },
      "asked again with the card, no Trust reply and no saved Trust before the owner's answer")
      .toEqual({ asked: 1, card: folder, reply: null, record: null });
    await answerCard(owner, folder, FOLDER_TRUST_OPTIONS.reject);
    await request("DELETE", `/api/bots/${owner.id}`); await forget(folder);
  }, 90_000);

  it("W16 H261: at No limits a folder the owner picked and then forgot gets no process-only picked grant: no card, the engine is told no, nothing lasting is written", async () => {
    const owner = await makeBot("W16", "fuigo-w1");
    const folder = join(home, "w16-picked-folder");
    mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, "AGENTS.md"), "w16-marker\n");
    expect((await request("PATCH", `/api/bots/${owner.id}`, { cwd: folder })).status).toBe(200);
    expect(stored()[folder], "setup: the picker saved a Trust").toMatchObject({ decision: "trust", source: "picker" });
    expect((await request("DELETE", `/api/folder-trust?folder=${encodeURIComponent(folder)}&bot=${owner.id}`)).status).toBe(200);
    expect(stored()[folder], "setup: the picker Forget removed the record").toBeUndefined();
    expect((await request("POST", "/api/no-limits/terms", { acknowledgeNoLimits: true })).status).toBe(200);
    expect((await raise(owner, "no-limits", { fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
    const before = readFileSync(storeFile(), "utf8");
    const asked = requestsFor(folder);
    await turnWithoutCard(owner, "after the forget");
    expect(requestsFor(folder), "setup: the engine asked about the folder").toBe(asked + 1);
    expect(lastReply(folder), "the earlier pick does not count after its Forget").toEqual({ outcome: "reject" });
    expect(readFileSync(storeFile(), "utf8"), "nothing lasting is written").toBe(before);
    await request("DELETE", `/api/bots/${owner.id}`); await forget(folder);
  }, 90_000);

  // D5 (MAIN ruling): in Automatic the owner's own turn on an unpicked folder is never held: it proceeds with no card and the folder is
  // remembered once (Settings lists it with a Forget). Only text-only folder content rides on it; a folder MCP server is withheld, not remembered.
  it("D5 AUTO: the owner's own Automatic turn on an unpicked folder proceeds with no card, remembers the folder once and lists it", async () => {
    const owner = await makeBot("D5 auto once", "fuigo-unpicked-above");
    const key = K_AUTOPARENT(), folder = join(key, "picked-child");
    mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, "AGENTS.md"), "d5-auto-marker\n");
    expect((await request("PATCH", `/api/bots/${owner.id}`, { cwd: folder })).status).toBe(200);
    expect(stored()[key]).toBeUndefined();
    await send(owner);
    // a held turn waits on its card, so the asserts below are on what it did
    await expect.poll(async () => Boolean(await openCard(owner.threadId)) || (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === owner.id)?.busy === false, { timeout: 30_000 }).toBe(true);
    expect(await openCard(owner.threadId), "Automatic never holds the owner's first prompt on a card").toBeUndefined();
    expect((await messages(owner.threadId)).filter((m) => m.card?.folderTrust), "no trust card was ever shown").toHaveLength(0);
    expect(stored()[key]).toMatchObject({ decision: "trust", source: "auto", consent: 2 });
    // the engine got a process-only answer: its own trust file holds no line for the folder until a stored Trust answers a later request
    const nativeFile = join(home, ".fuigo", "trusted_folders.toml");
    expect(mentionsFolder(existsSync(nativeFile) ? readFileSync(nativeFile, "utf8") : "", key), "the first turn's grant was for the process only").toBe(false);
    // once per install: the next turn on the same folder is not asked
    await send(owner, "again");
    await expect.poll(async () => Boolean(await openCard(owner.threadId)) || (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === owner.id)?.busy === false, { timeout: 30_000 }).toBe(true);
    expect(await openCard(owner.threadId), "a folder remembered once is not asked on the next turn").toBeUndefined();
    expect(stored()[key]).toMatchObject({ decision: "trust", source: "auto", consent: 2 });
    const saved = await request("GET", "/api/folder-trust?saved=1");
    expect(saved.body.records.find((row: any) => row.key === key)).toMatchObject({ decision: "trust", consent: 2, source: "auto" });
    expect(await forget(key)).toMatchObject({ status: 200, body: { ok: true } });
    expect(stored()[key]).toBeUndefined();
    await request("DELETE", `/api/bots/${owner.id}`); await forget(folder);
  }, 90_000);

  it("D5 AUTO: a folder MCP server on an unpicked folder is withheld at Automatic, with no card and nothing remembered", async () => {
    const owner = await makeBot("D5 auto mcp", "fuigo-unpicked-above-mcp");
    const key = K_AUTOPARENT(), folder = join(key, "picked-mcp-child");
    mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, ".mcp.json"), JSON.stringify({ mcpServers: {} }));
    expect((await request("PATCH", `/api/bots/${owner.id}`, { cwd: folder })).status).toBe(200);
    await send(owner);
    // a held turn waits on its card, so the asserts below are on what it did
    await expect.poll(async () => Boolean(await openCard(owner.threadId)) || (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === owner.id)?.busy === false, { timeout: 30_000 }).toBe(true);
    expect(await openCard(owner.threadId)).toBeUndefined();
    expect(stored()[key]).toBeUndefined();
    await request("DELETE", `/api/bots/${owner.id}`); await forget(folder);
  }, 90_000);

  it("D5 AUTO: an engine key that is not the folder's own is withheld at Automatic, with no card and nothing remembered", async () => {
    const key = join(home, "d5-foreign-key");
    const owner = await makeBot("D5 auto foreign key", "fuigo-foreign");
    const folder = join(home, "d5-auto-foreign-folder");
    mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, "AGENTS.md"), "d5-foreign-marker\n");
    expect((await request("PATCH", `/api/bots/${owner.id}`, { cwd: folder })).status).toBe(200);
    await send(owner);
    // a held turn waits on its card, so the asserts below are on what it did
    await expect.poll(async () => Boolean(await openCard(owner.threadId)) || (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === owner.id)?.busy === false, { timeout: 30_000 }).toBe(true);
    expect(trustEvents().some((entry) => entry.event === "request" && entry.params.workspace === key), "the engine asked about the foreign key").toBe(true);
    expect(await openCard(owner.threadId)).toBeUndefined();
    expect(stored()[key]).toBeUndefined();
    await request("DELETE", `/api/bots/${owner.id}`); await forget(folder);
  }, 90_000);

  it("E5 owner-unpicked No limits withholds configuration with zero cards and no saved grant", async () => {
    const owner = await makeBot("Unpicked native trust", "fuigo-unpicked");
    const folder = join(home, "e5-unpicked-folder");
    mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, "AGENTS.md"), "unpicked-instruction-marker");
    expect((await request("POST", "/api/no-limits/terms", { acknowledgeNoLimits: true })).status).toBe(200);
    expect((await raise(owner, "no-limits", { fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
    expect((await request("PATCH", `/api/bots/${owner.id}`, { cwd: folder })).status).toBe(200);
    const before = readFileSync(storeFile(), "utf8");
    await turn(owner);
    const events = trustEvents();
    const asked = events.filter(entry => entry.event === "request" && entry.params.workspace === join(home, "e5-not-picked-key")).at(-1)!;
    expect(asked).toBeDefined();
    expect(JSON.parse(answersTo(events, asked).at(-1)!.raw!).result).toEqual({ outcome: "reject" });
    expect(JSON.stringify(await messages(owner.threadId))).toContain("agents: withheld");
    expect(JSON.stringify(await messages(owner.threadId))).not.toContain("unpicked-instruction-marker");
    expect(await openCard(owner.threadId)).toBeUndefined();
    expect(readFileSync(storeFile(), "utf8")).toBe(before);
    await request("DELETE", `/api/bots/${owner.id}`); await forget(folder);
  });

  it("E5 owner No limits opens native Fuigo folder trust through the isolated server", async () => {
    const owner = await makeBot("No limits native trust", "fuigo-1038");
    const folder = join(home, "e5-native-isolated-server");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "AGENTS.md"), "fixture instructions\n");
    try {
      expect((await request("POST", "/api/no-limits/terms", { acknowledgeNoLimits: true })).status).toBe(200);
      expect((await raise(owner, "no-limits", { fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
      expect((await request("PATCH", `/api/bots/${owner.id}`, { cwd: folder })).status).toBe(200);
      await turn(owner);
      const events = trustEvents();
      const native = events.filter(entry => entry.event === "request" && entry.params.workspace === folder);
      expect(native).toHaveLength(1);
      const reply = answersTo(events, native[0]!).at(-1)!;
      expect(JSON.parse(reply.raw!).result).toEqual({ outcome: "trust", scope: "configAndCommands", duration: "process" });
      expect(JSON.stringify(await messages(owner.threadId))).toContain("fixture instructions");
      expect(await openCard(owner.threadId)).toBeUndefined();
      expect(stored()[folder]).toMatchObject({ decision: "trust", source: "picker" });
      expect(stored()[folder].consent).not.toBe(2);
    } finally {
      await request("DELETE", `/api/bots/${owner.id}`);
      await forget(folder);
    }
  }, 40_000);

  it("E5 Full access retains saved native Fuigo rejection below No limits", async () => {
    const owner = await makeBot("Full native trust", "fuigo-1037");
    const folder = join(home, "e5-full-native");
    const nativeFile = join(home, ".fuigo", "trusted_folders.toml");
    const previous = existsSync(nativeFile) ? readFileSync(nativeFile, "utf8") : "";
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "AGENTS.md"), "full-native-rejected-instructions\n");
    // Model the native app's saved Don't trust setting. The actual server and
    // CLI read this fixture file; no authorization or trust handler is mocked.
    const rejected = previous + `[folders.${JSON.stringify(folder)}]\ntrusted = false\nconsent = 2\n`;
    writeFileSync(nativeFile, rejected);
    try {
      const auto = { autoApprove: true, fullAccess: false, noLimits: false };
      expect((await request("PATCH", `/api/bots/${owner.id}`, { settingsScope: "defaults", ...auto })).status).toBe(200);
      expect((await request("PATCH", `/api/bots/${owner.id}/tasks/${owner.threadId}`, auto)).status).toBe(200);
      expect((await raise(owner, "full", { fullAccess: true, acknowledgeFullAccess: true, noLimits: false })).status).toBe(200);
      expect((await request("PATCH", `/api/bots/${owner.id}`, { cwd: folder })).status).toBe(200);
      await turn(owner, "Full access keeps the native saved no");
      expect(JSON.stringify(await messages(owner.threadId))).toContain("agents: withheld");
      expect(JSON.stringify(await messages(owner.threadId))).not.toContain("full-native-rejected-instructions");
      expect(await openCard(owner.threadId)).toBeUndefined();
      expect(readFileSync(nativeFile, "utf8")).toBe(rejected);
      expect((await request("POST", "/api/no-limits/terms", { acknowledgeNoLimits: true })).status).toBe(200);
      expect((await raise(owner, "no-limits", { fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
      await turn(owner, "No limits reads the native saved-no folder");
      // MAIN RULING G1/G2: No limits retains the saved decline while ordinary commands run.
      expect(JSON.stringify(await messages(owner.threadId))).not.toContain("full-native-rejected-instructions");
      expect(JSON.stringify(await messages(owner.threadId))).toContain("agents: withheld");
      expect(await openCard(owner.threadId)).toBeUndefined();
      expect(readFileSync(nativeFile, "utf8")).toBe(rejected);
    } finally {
      writeFileSync(nativeFile, previous);
      await request("DELETE", `/api/bots/${owner.id}`);
      await forget(folder);
    }
  }, 60_000);

  // CHANGED-EXPECTATIONS F15 (1.0.24, q1024-trustquiet r4): the two Don't trust answers were cards (now 1.0.23 records seeded
  // at boot), and after Forget the next turn used to be carded and trusted; it now runs withheld, with no card and nothing written.
  it("(1) the combined topology: a stored reject at the main checkout answers a bot elsewhere, is listed, and Forget withholds without a card", async () => {
    expect(stored()[K_TOPOLOGY()]).toMatchObject({ decision: "reject", source: "card", consent: 2 });
    const other = await makeBot("Elsewhere", "fuigo-topology");
    await turn(other);
    expect(await openCard(other.threadId)).toBeUndefined();
    const chips = await activities(other.threadId);
    expect(chips.filter((name) => name.startsWith("untrusted folder:"))).toEqual([`untrusted folder: AGENTS.md / CLAUDE.md :: forget ${K_TOPOLOGY()}`]);

    const listed = await list(workspaceOf(other));
    expect(listed.records.find((row: any) => row.key === K_TOPOLOGY())).toMatchObject({ decision: "reject", consent: 2, onPath: false });
    const spawned = spawnCount();
    const asked = requestsFor(K_TOPOLOGY());
    expect(await forget(K_TOPOLOGY())).toMatchObject({ status: 200, body: { ok: true } });
    expect(stored()[K_TOPOLOGY()]).toBeUndefined();
    // ql2 sink fold (was summary === the folder key): a decision row's summary is the fixed label, the key is not written
    await expect.poll(() => decisions().some((row) => row.decision === "folder-forgotten" && row.summary === "folder" && row.tool === "folder-trust"), { timeout: 5_000 }).toBe(true);
    expect(JSON.stringify(decisions().filter((row) => row.decision === "folder-forgotten"))).not.toContain(K_TOPOLOGY());

    await turnWithoutCard(other, "again");
    expect(spawnCount()).toBeGreaterThan(spawned);
    expect(requestsFor(K_TOPOLOGY())).toBe(asked + 1);
    const after = (await activities(other.threadId)).filter((name) => name.startsWith("untrusted folder:"));
    expect(after).toHaveLength(2);
    expect(after[1]).not.toContain(":: forget");
    expect(stored()[K_TOPOLOGY()]).toBeUndefined();
    // the sibling's reject survived every step
    expect(stored()[K_SIBLING()]).toMatchObject({ decision: "reject" });
  }, 60_000);

  it("(2) the r5 sequence: the parked process stays silent, the list still holds K, and Forget starts a new process that is not carded", async () => {
    await r5Sequence("fuigo-sequence");
  }, 60_000);

  it("(5, N7.4) DELETE key= only narrows, by two layers of authority", async () => {
    const bot = await makeBot("Narrow", "fuigo-sibling");
    expect(stored()[K_SIBLING()]).toBeTruthy();
    const before = readFileSync(storeFile(), "utf8");
    expect(await forget(join(home, "not-stored"))).toMatchObject({ status: 404, body: { error: "no such record" } });
    expect(await forget("")).toMatchObject({ status: 404 });
    expect(readFileSync(storeFile(), "utf8")).toBe(before);
    // route layer: no proof gets the unknown route, a companion a refusal
    expect((await request("DELETE", `/api/folder-trust?key=${encodeURIComponent(K_SIBLING())}`, undefined, {})).status).toBe(404);
    expect([403, 404]).toContain((await request("DELETE", `/api/folder-trust?key=${encodeURIComponent(K_SIBLING())}`, undefined, { "x-murage-companion": "1" })).status);
    expect(readFileSync(storeFile(), "utf8")).toBe(before);
    // handler layer, behind the route: the desktop check comes before the store is touched
    const source = readFileSync(join(SERVER_DIR, "index.ts"), "utf8");
    const check = source.indexOf('if (method === "DELETE" && url.searchParams.has("key"))');
    expect(check).toBeGreaterThan(-1);
    const guard = source.indexOf('requestSurface(req.headers, url.searchParams) !== "desktop"', check);
    const write = source.indexOf("folderTrust.forgetKey(", check);
    expect(guard).toBeGreaterThan(check);
    expect(guard).toBeLessThan(write);
    // a stored key unrelated to the named folder is the owner's own decision
    const keys = Object.keys(stored());
    expect((await forget(K_SIBLING(), `&folder=${encodeURIComponent(workspaceOf(bot))}`)).status).toBe(200);
    // the whole file changed by exactly one removal
    expect(Object.keys(stored()).sort()).toEqual(keys.filter((key) => key !== K_SIBLING()).sort());
  }, 30_000);

  it("(N7.6) a Trust from the left-out notice is stamped like the card's and listed with Forget; a saved no on another folder does not hold it back", async () => {
    const bot = await makeBot("Legacy");
    const folder = workspaceOf(bot);
    mkdirSync(folder, { recursive: true });
    expect((await request("POST", "/api/folder-trust", { bot: bot.id, thread: bot.threadId })).status).toBe(200);
    const row = (await list(folder)).records.find((candidate: any) => candidate.key === folder);
    // CHANGED-EXPECTATIONS 1.0.26 (MAIN 12-09 reported bug, q1026-foldertrust): was `consent` undefined (an unstamped Trust is never read
    // by a generation 2 reply, so the click never took). The POST now stamps the card's consent.
    expect(row).toMatchObject({ decision: "trust", onPath: true, consent: 2 });
    // CHANGED-EXPECTATIONS 1.0.26 (MAIN :19488 a, q1026-foldertrust): was one "untrusted folder:" line. This store holds saved noes for
    // other folders and an own home seeds none; a saved no now blocks only its own folder (and a Trust it sits inside), so Rule 3 answers.
    await turnWithoutCard(bot);
    expect((await activities(bot.threadId)).filter((name) => name.startsWith("untrusted folder:")), "a no elsewhere does not hold the Trust back").toHaveLength(0);
    expect((await forget(folder)).status).toBe(200);
    expect((await list(folder)).records.find((candidate: any) => candidate.key === folder)).toBeUndefined();
  }, 40_000);

  describe("(7) rule 2, rule 4 and skipped cards write nothing; the card, the picker, POST and the seed are the only writers", () => {
    let before: string;
    const ordinary: Array<Awaited<ReturnType<typeof makeBot>>> = [];
    let skippers: typeof ordinary;
    beforeAll(async () => {
      expect(stored()[K_WRITERS()]).toMatchObject({ decision: "reject", consent: 2 });
      before = readFileSync(storeFile(), "utf8");
      // 50 folders: 46 answered by rule 2, two at Full access and two with no card.
      ordinary.push(...await Promise.all(Array.from({ length: 46 }, (_, index) => makeBot(`Bound rule 2 ${index}`, "fuigo-writers"))));
      const full = await Promise.all(Array.from({ length: 2 }, (_, index) => makeBot(`Bound full ${index}`, "fuigo-plain")));
      for (const bot of full) {
        expect((await raise(bot, "full", { fullAccess: true, acknowledgeFullAccess: true })).status).toBe(200);
      }
      ordinary.push(...full);
      skippers = await Promise.all(Array.from({ length: 2 }, (_, index) => makeBot(`Bound skip ${index}`)));
    });
    it.each([0, 1, 2, 3])("round %i leaves the stored decisions intact", async (round) => {
      for (const bot of ordinary) await turn(bot, `round ${round}`);
      for (const bot of skippers) await turnWithoutCard(bot, `round ${round}`);
      expect(readFileSync(storeFile(), "utf8")).toBe(before);
    }, 240_000);
    it("keeps the approved write sites and can Forget the stored decision", async () => {
      const source = readFileSync(join(SERVER_DIR, "index.ts"), "utf8");
      expect(source.match(/folderTrust\.remember\(/g)).toHaveLength(4); // card, picker, POST, and the D5 Automatic once-write
      expect(source.match(/folderTrust\.seedOnce\(/g)).toHaveLength(1);
      const core = readFileSync(join(SERVER_DIR, "drivers", "acp", "core.ts"), "utf8");
      expect(core).not.toMatch(/new FolderTrustStore|folderTrust\.remember\(/);
      expect((await forget(K_WRITERS())).status).toBe(200);
    });
  });

  it("(6) GET does not change a reply: records never reach a turn", async () => {
    const bot = await makeBot("Reads");
    // CHANGED-EXPECTATIONS F15 (1.0.24, q1024-trustquiet r4): the reads used to happen while a card was open; no card opens now,
    // so they happen while the turn runs.
    await send(bot);
    for (let read = 0; read < 3; read += 1) await list(workspaceOf(bot));
    await noCardUntilIdle(bot);
    expect(Object.keys(stored())).not.toContain(workspaceOf(bot));
  }, 30_000);

  // CHANGED-EXPECTATIONS F15 (1.0.24, q1024-trustquiet r4): "(12) the new-card pool sequence: Forget in either order" (4 rows)
  // deleted: each row answered a card and checked how the card-answered process closed (reason=folder-trust-card); the owner's own turn is never carded
  // and an owner turn never closes on that reason now. Forget against a live pooled process stays covered by (2).
});

// S7 (ASTRA/FABLE/OPUS on 50c02ca868, High): Rule 3 in answerFolderTrustV2 answers a stored consent-2 Trust with a lasting grant on any turn,
// so the MCP allowance never rides on it: a turn that is not the owner's own is withheld, and the owner's own turn on a key it did not pick
// falls through to the owner branch, which withholds too. Rule 3 runs only with every decline known written (no saved "no" on this
// own-local home), so these rows boot their own server with a store that holds only the two stored Trusts. Through the real message and
// routine routes; the fake engine logs what Murage replied.
describe("S7 a stored Trust over MCP servers stays a text-only lasting grant (Rule 3, booted)", () => {
  const S7_ROUTINE = () => join(home, "s7-routine-stored-trust-mcp");
  const S7_ELSEWHERE = () => join(home, "s7-elsewhere-stored-trust-mcp");
  const nativeFile = () => join(home, ".fuigo", "trusted_folders.toml");
  const nativeNow = () => (existsSync(nativeFile()) ? readFileSync(nativeFile(), "utf8") : "");
  const plant = (folder: string, marker: string) => {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "AGENTS.md"), `${marker}\n`);
    writeFileSync(join(folder, ".mcp.json"), "{}\n");
  };
  beforeAll(async () => {
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    home = realpathSync(mkdtempSync(join(tmpdir(), "murage-folder-trust-v2-rule3-")));
    trustLog = join(home, "trust.log");
    spawnLog = join(home, "spawns.log");
    const trust = (folder: string) => ({ decision: "trust", decidedAt: Date.now(), source: "card", folder, consent: 2 });
    ({ child, desktop: desktopHeaders } = await bootServer(home, port, { [S7_ROUTINE()]: trust(S7_ROUTINE()), [S7_ELSEWHERE()]: trust(S7_ELSEWHERE()) }));
    expect((await request("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
  }, 40_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it("(S7 Rule 3, not the owner's turn) a routine run on a stored Trust with MCP servers at Auto is withheld: no card, no lasting grant", async () => {
    const folder = S7_ROUTINE();
    plant(folder, "s7-routine-marker");
    const bot = await makeBot("S7 routine over a stored Trust", "fuigo-1038");
    expect((await request("PATCH", `/api/bots/${bot.id}`, { cwd: folder })).status).toBe(200);
    expect(stored()[folder]).toMatchObject({ decision: "trust", source: "card", consent: 2 });
    const native = nativeNow();
    const created = await request("POST", "/api/routines", {
      name: "S7 routine over a stored Trust", prompt: "go", botId: bot.id, enabled: false,
      schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() }, timeoutMinutes: 20, permissionMode: "auto",
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const started = await request("POST", `/api/routines/${created.body.routine.id}/run`);
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    let threadId = "";
    await expect.poll(async () => {
      threadId = ((await request("GET", "/api/routines")).body.runs ?? []).find((run: any) => run.id === started.body.run.id)?.threadId ?? "";
      return threadId;
    }, { timeout: 20_000 }).not.toBe("");
    // Murage either answered the engine (Rule 3) or raised a card (Rule 5); look at which
    await expect.poll(async () => lastReply(folder) !== undefined || Boolean(await openCard(threadId)), { timeout: 30_000 }).toBe(true);
    expect(await openCard(threadId)).toBeUndefined();
    expect(lastReply(folder)).toEqual({ outcome: "reject" });
    expect(nativeNow()).toBe(native);
    expect(stored()[folder]).toMatchObject({ decision: "trust", source: "card", consent: 2 });
    await request("DELETE", `/api/routines/${created.body.routine.id}`);
    await request("DELETE", `/api/bots/${bot.id}`);
  }, 60_000);

  it("(S7 Rule 3, the owner's turn on a key it did not pick) a stored Trust with MCP servers at Auto is withheld: no card, no lasting grant", async () => {
    const folder = S7_ELSEWHERE();
    plant(folder, "s7-elsewhere-marker");
    // no cwd: the turn runs on the bot's own desk, so nothing is picked and the engine's question about the stored folder reaches Rule 3
    const owner = await makeBot("S7 owner over a stored Trust elsewhere", "fuigo-stored-elsewhere");
    expect(stored()[folder]).toMatchObject({ decision: "trust", source: "card", consent: 2 });
    const native = nativeNow();
    await send(owner);
    await expect.poll(async () => lastReply(folder) !== undefined || Boolean(await openCard(owner.threadId)), { timeout: 30_000 }).toBe(true);
    expect(await openCard(owner.threadId)).toBeUndefined();
    expect(lastReply(folder)).toEqual({ outcome: "reject" });
    await settled(owner);
    expect(nativeNow()).toBe(native);
    expect(stored()[folder]).toMatchObject({ decision: "trust", source: "card", consent: 2 });
    await request("DELETE", `/api/bots/${owner.id}`);
  }, 60_000);
});

// P15 (MAIN-RULING :35008): the shipped default keeps a prompt-scoped Fuigo warm on Mac and Linux with nothing set. A Forget must
// still reach the next turn: the kept process carries the old trust in its digest, so the turn after a Forget starts a new process.
describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")("FUIGO-TRUST-V2 on the shipped warm default (no MURAGE_ACP_POOL, warmAcpReuse unwritten)", () => {
  beforeAll(async () => {
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_ACP, 0o755);
    home = realpathSync(mkdtempSync(join(tmpdir(), "murage-folder-trust-v2-warm-")));
    trustLog = join(home, "trust.log");
    spawnLog = join(home, "spawns.log");
    ({ child, desktop: desktopHeaders } = await bootServer(home, port, undefined, true));
    expect((await request("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
  }, 40_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it("(2-default) the r5 sequence on the warm default: the kept process stays silent, and Forget starts a new process that is not carded", async () => {
    await r5Sequence("fuigo-sequence-warm");
  }, 60_000);

  // Forget of a Trust: the kept process holds the lasting grant, so the turn after the Forget must not adopt it. The first turns settle the
  // grant (the engine writes its own line, then the store records it), so adoption is proved on a later turn before the Forget.
  it("(2-default-trust) Forget of a stored Trust on the warm default: the kept process that holds the grant is not adopted again", async () => {
    const key = K_TRUST_SEQUENCE();
    expect(stored()[key]).toMatchObject({ decision: "trust", consent: 2 });
    const bot = await makeBot("Trust sequence", "fuigo-trust-sequence-warm");
    for (const text of ["go", "two", "three"]) await turnWithoutCard(bot, text);
    const settledGrant = { spawns: spawnCount(), asks: requestsFor(key) };
    expect(settledGrant.asks, "the engine asked about the Trust key").toBe(1);
    await turnWithoutCard(bot, "four");
    expect(spawnCount(), "nothing changed: the warm process is adopted " + JSON.stringify(poolTrace(bot.threadId))).toBe(settledGrant.spawns);
    expect((await list(workspaceOf(bot))).records.map((row: any) => row.key)).toContain(key);
    expect((await forget(key)).status).toBe(200);
    expect(stored()[key]).toBeUndefined();
    await turnWithoutCard(bot, "five");
    expect(spawnCount(), "the turn after a Forget of a Trust starts a new process " + JSON.stringify(poolTrace(bot.threadId))).toBe(settledGrant.spawns + 1);
    // D5: the engine's own trust file keeps its line, so the new process is not asked; nothing writes the Trust back
    expect(requestsFor(key)).toBe(settledGrant.asks);
    expect(stored()[key]).toBeUndefined();
  }, 60_000);
  // H261 D5 W4 (_small/DESIGN-D5-FORGETTRUST-1026.md section 6, MAIN-RULING :35433): the same Forget on a bot whose engine asks about
  // its real folder. The new process is asked; a process on a forgotten folder's private home is never kept (B4, warm-active-only).
  it("W4 H261: on the warm default a Forget of a card Trust starts a new process that is asked, and a forgotten folder's process is never kept", async () => {
    const owner = await makeBot("W4 warm forget", "fuigo-w4-warm");
    expect((await request("PATCH", `/api/bots/${owner.id}`, { autoApprove: false })).status).toBe(200);
    const folder = workspaceOf(owner);
    mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, "AGENTS.md"), "w4-marker\n");
    const cardOrIdle = () => expect.poll(async () => Boolean(await openCard(owner.threadId)) || (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === owner.id)?.busy === false, { timeout: 30_000 }).toBe(true);
    const answer = async (choice: string) => {
      const open = await openCard(owner.threadId);
      expect(open?.card.folderTrust.key, "a card is open for the folder").toBe(folder);
      expect((await request("POST", `/api/bots/${owner.id}/respond`, { requestId: open.card.requestId, behavior: "answer", answers: [{ id: "folderTrust", selected: [choice] }] })).status).toBe(200);
      await settled(owner);
    };
    const noNewCard = async (text: string) => {
      const cards = (await messages(owner.threadId)).filter((m) => m.card?.folderTrust).length;
      await send(owner, text); await cardOrIdle();
      expect((await messages(owner.threadId)).filter((m) => m.card?.folderTrust), `${text}: no new card`).toHaveLength(cards);
      await settled(owner);
    };
    const parks = () => poolTrace(owner.threadId).filter((msg: any) => msg.acpPool === "park").length;
    await send(owner); await cardOrIdle();
    await answer(FOLDER_TRUST_OPTIONS.trust);
    expect(readFileSync(join(home, ".fuigo", "trusted_folders.toml"), "utf8"), "setup: the engine wrote its own lasting line").toContain(JSON.stringify(folder));
    // a process that answered a card is not kept; the turns after it settle the grant, then the kept process is adopted
    await noNewCard("two"); await noNewCard("three");
    const spawnsTrusted = spawnCount();
    await noNewCard("four");
    expect(spawnCount(), "setup: the trusted folder's process is kept and adopted " + JSON.stringify(poolTrace(owner.threadId).slice(-6))).toBe(spawnsTrusted);
    expect((await forget(folder)).status).toBe(200);
    await prepareReading(owner);
    const asked = requestsFor(folder);
    await send(owner, "after forget"); await cardOrIdle();
    expect(spawnCount(), "the turn after a Forget starts a new process").toBe(spawnsTrusted + 1);
    expect(requestsFor(folder), "the new process is asked").toBe(asked + 1);
    await answer(FOLDER_TRUST_OPTIONS.reject);
    // one more turn: the stored no answers (Rule 2), nothing else makes the process unfit; it must still not be kept
    const parked = parks();
    await noNewCard("rule two");
    expect(parks(), "a forgotten folder's process is never kept " + JSON.stringify(poolTrace(owner.threadId).slice(-6))).toBe(parked);
    await request("DELETE", `/api/bots/${owner.id}`); await forget(folder);
  }, 90_000);

  // H261 D5 G-W4b (MAIN-RULING :36634, replaces page row W4b (a)): a conversation focus replays the last owner turn's gate. After a Forget
  // that replay starts nothing, so no engine is ever on the owner's home and nothing is asked. Two fences hold it: the replay's stale memory
  // binding (core.ts:3465 via warm-pool.ts spawnInputsOf) and the Forget re-read at every start (B4b, core.ts:7552-7553). The ruling's
  // M-STRIP runs prove the second alone: with M-STRIP and no Forget the focus starts (the path is reachable), with M-STRIP and the Forget it
  // still starts nothing, and M-STRIP plus M-STALE-GATE turns this row RED. Set FT_GW4B_NO_FORGET=1 for the no-Forget control run.
  it("G-W4b H261: a trusted turn ends, Forget, then a focus: started false, no engine starts, nothing on the owner's home, nothing asked", async () => {
    const owner = await makeBot("G-W4b focus", "fuigo-w4b-warm");
    expect((await request("PATCH", `/api/bots/${owner.id}`, { autoApprove: false })).status).toBe(200);
    const folder = workspaceOf(owner);
    mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, "AGENTS.md"), "gw4b-marker\n");
    await send(owner);
    await expect.poll(async () => Boolean(await openCard(owner.threadId)), { timeout: 30_000 }).toBe(true);
    const open = await openCard(owner.threadId);
    expect((await request("POST", `/api/bots/${owner.id}/respond`, { requestId: open.card.requestId, behavior: "answer", answers: [{ id: "folderTrust", selected: [FOLDER_TRUST_OPTIONS.trust] }] })).status).toBe(200);
    await settled(owner);
    expect(readFileSync(join(home, ".fuigo", "trusted_folders.toml"), "utf8"), "setup: the trusted turn ended and the engine wrote its own line").toContain(JSON.stringify(folder));
    // a process that answered a card is not kept, so the focus below is the only thing that could start this thread's engine
    await expect.poll(() => poolTrace(owner.threadId).filter((msg: any) => msg.acpPool === "park").length, { timeout: 10_000 }).toBe(0);
    const forgetting = process.env.FT_GW4B_NO_FORGET !== "1";
    if (forgetting) expect((await forget(folder)).status).toBe(200);
    const result = await focusOnce(owner, folder);
    expect(result, `${forgetting ? "after a Forget" : "control, no Forget"}: the focus starts nothing ${JSON.stringify(poolTrace(owner.threadId).slice(-6))}`)
      .toEqual({ status: 200, started: false, spawns: 0, asked: 0 });
    await request("DELETE", `/api/bots/${owner.id}`); await forget(folder);
  }, 90_000);
});

// H261 D5 W7b on the shipped warm default, on its own server: run after G-W4b on a shared server, this row's first turn never reached
// the driver (empty pool trace; cause not yet found), so it boots its own server.
describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")("H261 D5 W7b on the shipped warm default (own server)", () => {
  beforeAll(async () => {
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_ACP, 0o755);
    home = realpathSync(mkdtempSync(join(tmpdir(), "murage-folder-trust-v2-w7b-")));
    trustLog = join(home, "trust.log");
    spawnLog = join(home, "spawns.log");
    ({ child, desktop: desktopHeaders } = await bootServer(home, port, undefined, true));
    expect((await request("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
  }, 40_000);
  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  // H261 D5 W7b (page row W7b, B4b): a Forget lands while a turn that began on the kept trusted process is re-opening its session. The
  // load fails, so the driver replaces the process inside that same turn (core.ts replaceKept -> respawn -> spawnFresh), from the gate built before the Forget. That replacement must not start on the owner's home: the turn ends with the
  // existing "Folder settings changed. Send your message again." and no process is started.
  it("W7b H261: a replacement process inside a turn that began before a Forget is not started from the old gate", async () => {
    const owner = await makeBot("W7b replace", "fuigo-w7b-warm");
    expect((await request("PATCH", `/api/bots/${owner.id}`, { autoApprove: false })).status).toBe(200);
    const folder = workspaceOf(owner);
    const hold = join(home, "w7b-load");
    mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, "AGENTS.md"), "w7b-marker\n");
    const busy = async () => (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === owner.id)?.busy;
    const cardOrIdle = () => expect.poll(async () => Boolean(await openCard(owner.threadId)) || (await busy()) === false, { timeout: 30_000 }).toBe(true);
    await send(owner);
    await expect.poll(async () => Boolean(await openCard(owner.threadId)), { timeout: 30_000 }).toBe(true);
    const open = await openCard(owner.threadId);
    expect(open?.card.folderTrust.key, "setup: a card is open for the folder").toBe(folder);
    expect((await request("POST", `/api/bots/${owner.id}/respond`, { requestId: open.card.requestId, behavior: "answer", answers: [{ id: "folderTrust", selected: [FOLDER_TRUST_OPTIONS.trust] }] })).status).toBe(200);
    await settled(owner);
    // From here the first session/load of a session a kept process already holds is held. Turns run until one adopts the kept trusted
    // process and re-opens its session on it; the Forget lands while that load is held.
    writeFileSync(`${hold}.armed`, "");
    const loadHeld = () => trustEvents().some((entry) => entry.event === "load-held");
    let spawnsTrusted = -1;
    for (const text of ["two", "three", "four", "five", "six"]) {
      const cards = (await messages(owner.threadId)).filter((m) => m.card?.folderTrust).length;
      const before = spawnCount();
      // a turn is over once its engine was prompted and the bot is idle (a held load never reaches the prompt)
      const prompts = trustEvents().filter((entry) => entry.event === "prompt").length;
      await send(owner, text);
      await expect.poll(async () => loadHeld() || Boolean(await openCard(owner.threadId))
        || (trustEvents().filter((entry) => entry.event === "prompt").length > prompts && (await busy()) === false), { timeout: 30_000 }).toBe(true);
      if (loadHeld()) { spawnsTrusted = before; break; }
      expect((await messages(owner.threadId)).filter((m) => m.card?.folderTrust), `${text}: no new card`).toHaveLength(cards);
      await settled(owner);
    }
    expect(loadHeld(), "setup: a turn re-opens the kept process's session " + JSON.stringify(poolTrace(owner.threadId).slice(-8))).toBe(true);
    expect(spawnCount(), "setup: the held turn is on the kept process " + JSON.stringify(poolTrace(owner.threadId).slice(-8))).toBe(spawnsTrusted);
    expect((await forget(folder)).status).toBe(200);
    const traced = poolTrace(owner.threadId).length;
    const startsBefore = trustEvents().filter((entry) => entry.event === "start").length;
    writeFileSync(hold, "");
    await cardOrIdle();
    expect(poolTrace(owner.threadId).slice(traced).some((msg: any) => msg.acpPool === "close" && msg.reason === "kept-shims-changed"), "setup: the failed load made the turn replace its process " + JSON.stringify(poolTrace(owner.threadId).slice(-8))).toBe(true);
    const ownHomeStarts = trustEvents().filter((entry) => entry.event === "start").slice(startsBefore).filter((entry: any) => entry.home === join(home, ".fuigo"));
    expect({ spawns: spawnCount() - spawnsTrusted, ownHomeStarts: ownHomeStarts.length }, "no replacement is started from the gate built before the Forget " + JSON.stringify(poolTrace(owner.threadId).slice(-8)))
      .toEqual({ spawns: 0, ownHomeStarts: 0 });
    await settled(owner);
    expect(JSON.stringify((await messages(owner.threadId)).slice(-4)), "the turn ends with the existing folder-settings line").toContain("Folder settings changed. Send your message again.");
    await request("DELETE", `/api/bots/${owner.id}`); await forget(folder);
  }, 120_000);
});

// H261 F2 (MAIN-RULING :36898): after a trusted turn the engine has rewritten its trust file. Another bot's first owner turn at Ask on a
// new folder must still open the card: a trust file whose new reading is not ready yet is not "unreadable" (that reason is never asked
// over, so the turn ran with the folder's settings withheld and no card). Its own server, so no earlier row warms the reading.
describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")("H261 F2 a new folder after a trusted turn (own server)", () => {
  beforeAll(async () => {
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_ACP, 0o755);
    home = realpathSync(mkdtempSync(join(tmpdir(), "murage-folder-trust-v2-f2-")));
    trustLog = join(home, "trust.log");
    spawnLog = join(home, "spawns.log");
    ({ child, desktop: desktopHeaders } = await bootServer(home, port, undefined, true));
    expect((await request("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
  }, 40_000);
  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it("F2 H261: a trusted turn on bot A, then bot B's owner Ask turn on a new folder opens the card", async () => {
    const busy = async (bot: { id: string }) => (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy;
    const askTurn = async (name: string) => {
      const bot = await makeBot(name, "fuigo-w4-warm");
      expect((await request("PATCH", `/api/bots/${bot.id}`, { autoApprove: false })).status).toBe(200);
      const folder = workspaceOf(bot);
      mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, "AGENTS.md"), `${name}-marker\n`);
      await send(bot);
      await expect.poll(async () => Boolean(await openCard(bot.threadId)) || (await busy(bot)) === false, { timeout: 30_000 }).toBe(true);
      return { bot, folder, card: await openCard(bot.threadId) };
    };
    const a = await askTurn("F2 A");
    expect(a.card?.card.folderTrust.key, "setup: bot A's first turn opens a card").toBe(a.folder);
    expect((await request("POST", `/api/bots/${a.bot.id}/respond`, { requestId: a.card.card.requestId, behavior: "answer", answers: [{ id: "folderTrust", selected: [FOLDER_TRUST_OPTIONS.trust] }] })).status).toBe(200);
    await settled(a.bot);
    expect(readFileSync(join(home, ".fuigo", "trusted_folders.toml"), "utf8"), "setup: the engine wrote bot A's grant to its trust file").toContain(JSON.stringify(a.folder));
    const b = await askTurn("F2 B");
    expect(b.card?.card.folderTrust.key, "bot B's first turn on a new folder opens a card").toBe(b.folder);
    expect((await request("POST", `/api/bots/${b.bot.id}/respond`, { requestId: b.card.card.requestId, behavior: "deny" })).status).toBe(200);
    await settled(b.bot);
    await request("DELETE", `/api/bots/${a.bot.id}`); await request("DELETE", `/api/bots/${b.bot.id}`);
    await forget(a.folder);
  }, 120_000);

  // The same on the room path (runGroupMemberTurnDispatch roomFolderTrustNow): the room's first turn after another bot's grant rewrote
  // the engine's trust file opens the card in the room.
  it("F2 H261 room: a trusted turn on bot C, then a room's owner Ask turn on a new folder opens the card in the room", async () => {
    const member = await makeBot("F2 room member", "fuigo-w4-warm");
    expect((await request("PATCH", `/api/bots/${member.id}`, { autoApprove: false })).status).toBe(200);
    const folder = join(home, "f2-room-folder");
    mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, "AGENTS.md"), "f2-room-marker\n");
    const made = await request("POST", "/api/groups", { name: "F2 room", memberIds: [member.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: member.id } } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const room = made.body.group as { id: string; threadId: string };
    expect((await request("PATCH", `/api/groups/${room.id}`, { cwd: folder })).status).toBe(200);
    expect((await forget(folder)).status, "setup: the room folder has no saved decision").toBe(200);
    const c = await makeBot("F2 C", "fuigo-w4-warm");
    expect((await request("PATCH", `/api/bots/${c.id}`, { autoApprove: false })).status).toBe(200);
    const cFolder = workspaceOf(c);
    mkdirSync(cFolder, { recursive: true }); writeFileSync(join(cFolder, "AGENTS.md"), "F2 C-marker\n");
    await send(c);
    await expect.poll(async () => Boolean(await openCard(c.threadId)), { timeout: 30_000 }).toBe(true);
    const cCard = await openCard(c.threadId);
    expect((await request("POST", `/api/bots/${c.id}/respond`, { requestId: cCard.card.requestId, behavior: "answer", answers: [{ id: "folderTrust", selected: [FOLDER_TRUST_OPTIONS.trust] }] })).status).toBe(200);
    await settled(c);
    expect(readFileSync(join(home, ".fuigo", "trusted_folders.toml"), "utf8"), "setup: the engine wrote bot C's grant to its trust file").toContain(JSON.stringify(cFolder));
    const busy = async () => (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === member.id)?.busy;
    expect((await request("POST", `/api/groups/${room.id}/messages`, { text: "room turn on a new folder" })).status).toBe(202);
    await expect.poll(async () => Boolean(await openCard(room.threadId)) || (await busy()) === false, { timeout: 30_000 }).toBe(true);
    const open = await openCard(room.threadId);
    expect(open?.card.folderTrust.key, "the room's first turn on a new folder opens a card").toBe(folder);
    expect((await request("POST", `/api/threads/${room.threadId}/respond`, { requestId: open.card.requestId, behavior: "deny" })).status).toBe(200);
    await expect.poll(busy, { timeout: 30_000 }).toBe(false);
    await request("DELETE", `/api/groups/${room.id}`); await request("DELETE", `/api/bots/${member.id}`); await request("DELETE", `/api/bots/${c.id}`);
    await forget(cFolder);
  }, 120_000);
});

/** A desktop focus on the thread (POST /api/presence visible, then POST /api/bots/:id/warm with its gesture), the way the app sends it.
 * The route answers once the driver's prewarm returned, so a start it made is already in the spawn log. */
let presenceSeq = 0;
async function focusOnce(bot: { id: string; threadId: string }, folder?: string) {
  const present = await request("POST", "/api/presence", { clientId: "desk-fixture-01", seq: ++presenceSeq, visible: true });
  expect(present.status, "setup: the desktop reports the owner present").toBeLessThan(300);
  const spawns = spawnCount(), asked = folder ? requestsFor(folder) : 0;
  const focused = await request("POST", `/api/bots/${bot.id}/warm`, { threadId: bot.threadId, gesture: true });
  await new Promise((r) => setTimeout(r, 1500));
  return { status: focused.status, started: focused.body?.started, spawns: spawnCount() - spawns, asked: folder ? requestsFor(folder) - asked : 0 };
}

// H272 control (MAIN-RULING :36634, ledger H272, FOUND not safety, not a publish hold): on a Fuigo (ACP) bot at the shipped defaults (the
// warm default, the shipped Fuigo capabilities, memory as a new install has it; no test-only memory switch), a real owner turn and then a
// focus with no Forget starts no engine. PINNED as it is today; a product change is decided on this row, not here. RECORDED (r22, a
// temporary trace in the ACP prewarm, not committed): started false, and the refusing line is NOT the binding fence the ruling read. A
// shipped Fuigo turn carries the agents mount, so the turn's start inputs are dropped (core.ts:3518 lastTurns.forget) and the prewarm
// returns before any send (core.ts:9441 `!mem`). Only with the agents and memory mounts off (the G-W4b instance) does the replay reach
// the stale memory binding and get refused with MEMORY_CONTEXT_REVOKED at core.ts:3465.
describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")("H272 control: focus on a Fuigo bot after a real owner turn (shipped defaults)", () => {
  beforeAll(async () => {
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_ACP, 0o755);
    home = realpathSync(mkdtempSync(join(tmpdir(), "murage-folder-trust-v2-h272-")));
    trustLog = join(home, "trust.log");
    spawnLog = join(home, "spawns.log");
    ({ child, desktop: desktopHeaders } = await bootServer(home, port, undefined, true));
  }, 40_000);
  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it("H272 control (pinned): a real owner turn on a Fuigo bot, then a focus with no Forget, starts no engine", async () => {
    const bot = await makeBot("H272 control", "fuigo-h272");
    await turnWithoutCard(bot, "a real owner turn");
    expect(spawnCount(), "setup: the owner turn ran on an engine").toBeGreaterThan(0);
    // The chat keeps its engine after the message; the focus below must leave it as it is and start nothing beside it.
    await expect.poll(() => poolTrace(bot.threadId).filter((msg: any) => msg.acpPool === "park").length, { timeout: 10_000 }).toBe(1);
    const result = await focusOnce(bot);
    // H272: started false today; a change that warms a Fuigo bot on focus flips this row and must update it with its own ruling
    expect(result, `H272 pinned: the focus starts no engine ${JSON.stringify(poolTrace(bot.threadId).slice(-6))}`).toEqual({ status: 200, started: false, spawns: 0, asked: 0 });
    await request("DELETE", `/api/bots/${bot.id}`);
  }, 60_000);
});

// H261 D5 W21 (A6): a store file that parses but whose `folders` is not an object cannot say what was forgotten, so every folder counts as
// forgotten: a folder the owner's own Fuigo trusts is still started on a private home and asked (fail closed; a card is not required).
describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")("H261 D5 W21 an unreadable Murage store fails closed", () => {
  beforeAll(async () => {
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_ACP, 0o755);
    home = realpathSync(mkdtempSync(join(tmpdir(), "murage-folder-trust-v2-w21-")));
    trustLog = join(home, "trust.log");
    spawnLog = join(home, "spawns.log");
    ({ child, desktop: desktopHeaders } = await bootServer(home, port, [] as unknown as Record<string, object>));
    expect((await request("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
  }, 40_000);
  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it("W21 H261: with an unreadable store a folder trusted only by the owner's own Fuigo is asked on a private home", async () => {
    const owner = await makeBot("W21 unreadable", "fuigo-w1");
    expect((await request("PATCH", `/api/bots/${owner.id}`, { autoApprove: false })).status).toBe(200);
    const folder = workspaceOf(owner);
    mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, "AGENTS.md"), "w21-marker\n");
    appendFileSync(join(home, ".fuigo", "trusted_folders.toml"), `[folders.${JSON.stringify(folder)}]\ntrusted = true\nconsent = 2\ndecided_at = ${Math.floor(Date.now() / 1000)}\n`);
    await prepareReading(owner);
    const asked = requestsFor(folder);
    await send(owner);
    await expect.poll(async () => Boolean(await openCard(owner.threadId)) || (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === owner.id)?.busy === false, { timeout: 30_000 }).toBe(true);
    expect(requestsFor(folder), "asked: an unreadable store counts the folder as forgotten").toBe(asked + 1);
    const start = trustEvents().filter((entry: any) => entry.event === "start" && entry.key === folder).at(-1) as any;
    expect({ verdict: start.verdict, ownHome: start.home === join(home, ".fuigo") }).toEqual({ verdict: "new", ownHome: false });
    const open = await openCard(owner.threadId);
    if (open) expect((await request("POST", `/api/bots/${owner.id}/respond`, { requestId: open.card.requestId, behavior: "answer", answers: [{ id: "folderTrust", selected: [FOLDER_TRUST_OPTIONS.reject] }] })).status).toBe(200);
    await settled(owner);
    await request("DELETE", `/api/bots/${owner.id}`);
  }, 90_000);
});

// H261 D5 W6 K1-K4 (_small/DESIGN-D5-FORGETTRUST-1026.md W6 row, rev5 last paragraph): a 1.0.25 DATA_DIR. The Trust and Forget steps run
// through the server's own routes and the engine writes its own lasting line; the store is then put back in the 1.0.25 shape (no
// `forgotten` field, as A8's downgrade leaves it) and the next boot keeps it as it is. K1 and K2 are activity-only keys (the bot's
// unpicked thread folder: no picker selection survives), so the retained-pick source cannot mask a lost activity source.
// With W6_WRITER_ROOT set, a pre-fix server (its own writers, no `forgotten` field) runs every Trust and Forget step on a fresh
// DATA_DIR and this build boots on it untouched; unset (plain CI), this build writes and the field is removed by hand.
describe.skipIf(process.platform !== "linux" && process.platform !== "darwin")("H261 D5 W6 K1-K4 upgrade from a 1.0.25 store", () => {
  let port: number;
  const boot = async (keepStore: boolean, serverDir?: string) => { ({ child, desktop: desktopHeaders } = await bootServer(home, port, {}, false, keepStore, serverDir)); };
  beforeAll(async () => {
    port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_ACP, 0o755);
    home = realpathSync(mkdtempSync(join(tmpdir(), "murage-folder-trust-v2-w6-")));
    trustLog = join(home, "trust.log");
    spawnLog = join(home, "spawns.log");
    await boot(false);
    expect((await request("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
  }, 40_000);
  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  const idleOrCard = (owner: { id: string; threadId: string }) => expect.poll(async () => Boolean(await openCard(owner.threadId)) || (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === owner.id)?.busy === false, { timeout: 30_000 }).toBe(true);
  const cards = async (owner: { threadId: string }) => (await messages(owner.threadId)).filter((m) => m.card?.folderTrust).length;
  const startOf = (folder: string) => trustEvents().filter((entry: any) => entry.event === "start" && entry.key === folder).at(-1) as any;
  const digestOf = (key: string) => createHash("sha256").update(key, "utf8").digest("hex");
  const ownerHome = () => join(home, ".fuigo");
  /** An Ask-level bot whose unpicked thread folder holds AGENTS.md (nobody picked it). */
  const askBot = async (name: string) => {
    const owner = await makeBot(name, "fuigo-w1");
    expect((await request("PATCH", `/api/bots/${owner.id}`, { autoApprove: false })).status).toBe(200);
    const folder = workspaceOf(owner);
    mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, "AGENTS.md"), `${name}-marker\n`);
    return { owner, folder };
  };
  /** The first turn's card answered Trust: the engine writes its own line and Murage sends the lasting Trust into the owner's home. */
  const cardTrust = async (name: string) => {
    const ready = await askBot(name);
    await prepareReading(ready.owner);
    await send(ready.owner); await idleOrCard(ready.owner);
    const open = await openCard(ready.owner.threadId);
    expect(open?.card.folderTrust.key, `${name} setup: the first turn asks with the card`).toBe(ready.folder);
    expect((await request("POST", `/api/bots/${ready.owner.id}/respond`, { requestId: open.card.requestId, behavior: "answer", answers: [{ id: "folderTrust", selected: [FOLDER_TRUST_OPTIONS.trust] }] })).status).toBe(200);
    await settled(ready.owner);
    expect(stored()[ready.folder], `${name} setup: the card Trust is stored`).toMatchObject({ decision: "trust", source: "card", consent: 2 });
    expect(readFileSync(join(ownerHome(), "trusted_folders.toml"), "utf8"), `${name} setup: the engine wrote its own lasting line`).toContain(JSON.stringify(ready.folder));
    return ready;
  };
  /** A forgotten key's turn: asked again, on a home without the line, and no grant without the owner (answered no if carded). */
  const expectAsked = async (label: string, ready: { owner: { id: string; threadId: string }; folder: string }, card = true) => {
    await prepareReading(ready.owner);
    const asked = requestsFor(ready.folder);
    await send(ready.owner, label); await idleOrCard(ready.owner);
    expect({ asked: requestsFor(ready.folder) - asked, verdict: startOf(ready.folder)?.verdict, ownHome: startOf(ready.folder)?.home === ownerHome() }, `${label}: asked on a home without the owner's line`).toEqual({ asked: 1, verdict: "new", ownHome: false });
    // reading prepared: with no saved answer the owner's card is open (W1 "ready"); answered no, or a saved no (W9b), the engine is told no
    const open = await openCard(ready.owner.threadId);
    expect(open?.card.folderTrust.key, `${label}: the owner's card is open only with no saved answer`).toBe(card ? ready.folder : undefined);
    // threadId: a bot with more than one thread names the one it answers (requireDirectThreadTarget)
    if (card) expect((await request("POST", `/api/bots/${ready.owner.id}/respond`, { threadId: ready.owner.threadId, requestId: open.card.requestId, behavior: "answer", answers: [{ id: "folderTrust", selected: [FOLDER_TRUST_OPTIONS.reject] }] })).status).toBe(200);
    await settled(ready.owner);
    expect(lastReply(ready.folder)?.outcome, `${label}: no grant without the owner's Trust`).toBe("reject");
  };
  /** A kept Trust's turn: not asked, no new card, the owner's home. */
  const expectTrusted = async (label: string, ready: { owner: { id: string; threadId: string }; folder: string }) => {
    await prepareReading(ready.owner);
    const asked = requestsFor(ready.folder), before = await cards(ready.owner);
    await send(ready.owner, label); await idleOrCard(ready.owner);
    expect({ asked: requestsFor(ready.folder) - asked, newCards: (await cards(ready.owner)) - before, verdict: startOf(ready.folder)?.verdict, ownHome: startOf(ready.folder)?.home === ownerHome() }, `${label}: the owner's line answers`).toEqual({ asked: 0, newCards: 0, verdict: "trusted", ownHome: true });
    await settled(ready.owner);
  };

  it.each(["K1", "K2"] as const)("W6 K1-K4 H261 (%s first): after upgrade both Forget routes ask, and kept Trusts do not", async (first) => {
    if (W6_WRITER_ROOT) {
      expect(readFileSync(join(W6_WRITER_ROOT, "server", "folder-trust.ts"), "utf8"), "the writer is a pre-fix build").not.toContain("forgotten");
    }
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
    mkdirSync(home, { recursive: true });
    await boot(false, W6_WRITER_ROOT ? join(W6_WRITER_ROOT, "server") : undefined);
    expect((await request("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
    const k1 = await cardTrust("w6-k1");
    const k2 = await cardTrust("w6-k2");
    const k3 = await cardTrust("w6-k3");
    const k4 = await askBot("w6-k4");
    appendFileSync(join(ownerHome(), "trusted_folders.toml"), `[folders.${JSON.stringify(k4.folder)}]\ntrusted = true\nconsent = 2\ndecided_at = ${Math.floor(Date.now() / 1000)}\n`);
    expect((await forget(k1.folder)).status, "K1 setup: Forget by key").toBe(200);
    expect((await request("DELETE", `/api/folder-trust?folder=${encodeURIComponent(k2.folder)}&bot=${k2.owner.id}`)).status, "K2 setup: Forget by the picker route").toBe(200);
    expect({ k1: stored()[k1.folder], k2: stored()[k2.folder], k4: stored()[k4.folder] }, "setup: no Murage record for K1, K2, K4").toEqual({ k1: undefined, k2: undefined, k4: undefined });
    await waitForExit(child, { signal: "SIGTERM" });
    // 1.0.25 shape: the Trusts Murage sent into the owner's home are in the activity table; no picker selection names K1/K2
    const db = new DatabaseSync(join(home, ".murage", "messages.db"), { readOnly: true });
    const sent = new Set((db.prepare("SELECT key_digest AS d FROM thread_folder_trust_activity WHERE kind = 'saved-choice-sent' AND destination = 'own-local-home'").all() as Array<{ d: string }>).map((row) => row.d));
    db.close();
    expect([k1, k2, k3].map((k) => sent.has(digestOf(k.folder))), "setup: 1.0.25 activity holds the Trusts sent for K1, K2, K3").toEqual([true, true, true]);
    const bots = JSON.parse(readFileSync(join(home, ".murage", "bots.json"), "utf8")) as any[];
    expect([k1, k2].map((k) => { const b = bots.find((row) => row.id === k.owner.id); return Boolean(b?.cwd) || (b?.tasks ?? []).some((t: any) => t.cwdOwnerSet === true); }), "setup: no picker selection survives for K1, K2").toEqual([false, false]);
    const persisted = JSON.parse(readFileSync(storeFile(), "utf8"));
    if (W6_WRITER_ROOT) expect(persisted, "the pre-fix writer left its own store format").not.toHaveProperty("forgotten");
    else {
      delete persisted.forgotten;
      writeFileSync(storeFile(), JSON.stringify(persisted));
    }
    const ownerBytes = readFileSync(join(ownerHome(), "trusted_folders.toml"));
    await boot(true);
    // Each Forget is checked first once so a base failure on one route cannot hide the other.
    if (first === "K2") await expectAsked("K2 after upgrade", k2);
    await expectAsked("K1 after upgrade", k1);
    if (first === "K1") await expectAsked("K2 after upgrade", k2);
    await expectTrusted("K3 after upgrade", k3);
    await expectTrusted("K4 after upgrade", k4);
    const marked = JSON.parse(readFileSync(storeFile(), "utf8")).forgotten as string[] | undefined;
    expect(Array.isArray(marked), "the upgrade boot stamps the store with the `forgotten` field").toBe(true);
    expect([k1, k2, k3, k4].map((k) => marked!.includes(digestOf(k.folder))), "K1, K2 marked; K3, K4 not").toEqual([true, true, false, false]);
    // a second restart with no new decision gives the same answers
    await waitForExit(child, { signal: "SIGTERM" });
    await boot(true);
    await expectAsked("K1 after a second restart", k1, false);
    await expectTrusted("K3 after a second restart", k3);
    expect(readFileSync(join(ownerHome(), "trusted_folders.toml")).equals(ownerBytes), "the owner's trusted_folders.toml is never written").toBe(true);
  }, 240_000);

  // W6 K6 task on the generation 2 engine (page rev5 :164 "Require a fresh Ask card"; Astra r18 NOTE: the folder-trust-api.test.ts K6
  // rows prove the generation 1 withholding only). The owner gives a thread a picked folder that the owner's own Fuigo line also trusts,
  // forgets the pick by key before any turn, switches away and upgrades; back on that thread at Ask the engine asks on a private home,
  // the owner's card is open, and no grant goes out without the owner. Base runs the turn on the owner's home on the engine line.
  it.each([
    { writer: "create", dir: "w6-k6g2-create" },
    { writer: "change-cwd", dir: "w6-k6g2-change" },
  ])("W6 K6 H261 generation 2 ($writer): a thread's picked folder forgotten before the upgrade opens a fresh Ask card on return", async ({ writer, dir }) => {
    const folder = join(home, dir);
    mkdirSync(folder, { recursive: true }); writeFileSync(join(folder, "AGENTS.md"), `${dir}-marker\n`);
    mkdirSync(ownerHome(), { recursive: true });
    appendFileSync(join(ownerHome(), "trusted_folders.toml"), `[folders.${JSON.stringify(folder)}]\ntrusted = true\nconsent = 2\ndecided_at = ${Math.floor(Date.now() / 1000)}\n`);
    const ownerBytes = readFileSync(join(ownerHome(), "trusted_folders.toml"));
    const bot = await makeBot(`${dir} bot`, "fuigo-w1");
    expect((await request("PATCH", `/api/bots/${bot.id}`, { autoApprove: false })).status).toBe(200);
    const started = await request("POST", `/api/bots/${bot.id}/tasks`, writer === "create" ? { title: "k6 picked", cwd: folder } : { title: "k6 picked" });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const thread = started.body.task.threadId as string;
    if (writer === "change-cwd") expect((await request("PATCH", `/api/bots/${bot.id}/tasks/${thread}`, { cwd: folder })).status, "setup: the owner changes the thread's folder").toBe(200);
    expect(stored()[folder], "setup: the thread's pick saved a Trust").toMatchObject({ decision: "trust", source: "picker" });
    expect((await forget(folder)).status, "setup: Forget by key").toBe(200);
    expect(stored()[folder], "setup: the Forget removed it").toBeUndefined();
    expect((await request("POST", `/api/bots/${bot.id}/tasks`, { title: "k6 other" })).status, "setup: switched away to another thread").toBe(201);
    await waitForExit(child, { signal: "SIGTERM" });
    const bots = JSON.parse(readFileSync(join(home, ".murage", "bots.json"), "utf8")) as any[];
    expect(bots.find((b) => b.id === bot.id)?.tasks?.find((t: any) => t.threadId === thread), "setup: only the thread keeps the pick").toMatchObject({ cwd: folder, cwdOwnerSet: true });
    const persisted = JSON.parse(readFileSync(storeFile(), "utf8"));
    delete persisted.forgotten;
    writeFileSync(storeFile(), JSON.stringify(persisted));
    await boot(true);
    expect((await request("POST", `/api/bots/${bot.id}/tasks/${thread}`, {})).status, "back on the thread").toBe(200);
    await expectAsked(`K6 ${writer} after upgrade`, { owner: { id: bot.id, threadId: thread }, folder });
    expect(readFileSync(join(ownerHome(), "trusted_folders.toml")).equals(ownerBytes), "the owner's trusted_folders.toml is never written").toBe(true);
  }, 120_000);

  // W5 (page row W5): the mark is on disk, not only in memory. The store already carries `forgotten` (no upgrade import on this boot),
  // so a mark kept in memory only (M-PERSIST) is lost at the restart and the forgotten folder starts trusted on the owner's home.
  it("W5 H261: a Forget survives a server restart that keeps the store: the next turn is asked on a home without the owner's line", async () => {
    const k = await cardTrust("w5");
    expect((await forget(k.folder)).status, "setup: Forget by key").toBe(200);
    const before = JSON.parse(readFileSync(storeFile(), "utf8")).forgotten;
    await waitForExit(child, { signal: "SIGTERM" });
    await boot(true);
    await expectAsked("W5 after restart", k);
    expect(Array.isArray(before), "the store already held the field before the restart, so no import ran on it").toBe(true);
  }, 120_000);

  // H261 D5 W10 (page section 5, P2), the triggers the main W10 row does not reach: the Automatic answer, a restart and the 1.0.25 import.
  // GUARD at 10 and 1000 lines with a hand-edited [folders] inline-table line and a trusted = false line: the owner's trusted_folders.toml
  // keeps its sha256 and mtime after each trigger, and each trigger is shown to run (asked on a private home; the import stamps the store).
  it.each([10, 1000])("W10 H261 GUARD (Automatic answer, restart, 1.0.25 import): the owner's trusted_folders.toml at %i lines keeps its bytes and mtime", async (size) => {
    const ownFile = join(ownerHome(), "trusted_folders.toml");
    const rows = Array.from({ length: (size - 4) / 3 }, (_, index) => `[folders.${JSON.stringify(`/w10t-${size}/n${index}`)}]\ntrusted = true\nconsent = 2\n`);
    const fixture = `[folders]\n${JSON.stringify(`/w10t-${size}/inline`)} = { trusted = true, consent = 2 }\n[folders.${JSON.stringify(`/w10t-${size}/no`)}]\ntrusted = false\n${rows.join("")}`;
    expect(fixture.split("\n").length - 1, "setup: the fixture has the row's line count").toBe(size);
    mkdirSync(ownerHome(), { recursive: true });
    writeFileSync(ownFile, `${fixture}${existsSync(ownFile) ? readFileSync(ownFile, "utf8") : ""}`);
    try {
      const k = await cardTrust(`w10t-${size}`);
      expect((await forget(k.folder)).status, "setup: Forget by key").toBe(200);
      const seen = () => ({ sha: createHash("sha256").update(readFileSync(ownFile)).digest("hex"), mtimeMs: statSync(ownFile).mtimeMs });
      const before = seen();
      // Automatic answer: the forgotten folder is asked on a private home and answered for the process only
      expect((await request("PATCH", `/api/bots/${k.owner.id}`, { autoApprove: true })).status).toBe(200);
      await prepareReading(k.owner);
      const asked = requestsFor(k.folder);
      await send(k.owner, "automatic"); await idleOrCard(k.owner); await settled(k.owner);
      expect({ asked: requestsFor(k.folder) - asked, ownHome: startOf(k.folder)?.home === ownerHome(), stored: stored()[k.folder] }, "setup: the Automatic turn ran, asked on a private home").toEqual({ asked: 1, ownHome: false, stored: undefined });
      expect(seen(), "Automatic answer: the owner's trusted_folders.toml is never written").toEqual(before);
      expect((await request("PATCH", `/api/bots/${k.owner.id}`, { autoApprove: false })).status).toBe(200);
      // restart: the boot alone, then the forgotten folder's next turn
      await waitForExit(child, { signal: "SIGTERM" });
      await boot(true);
      expect(seen(), "restart: the owner's trusted_folders.toml is never written").toEqual(before);
      await expectAsked(`W10 ${size} after restart`, k);
      expect(seen(), "restart, next turn: the owner's trusted_folders.toml is never written").toEqual(before);
      // the 1.0.25 import: the store loses its `forgotten` field (1.0.25 shape) and the next boot imports the Forget again
      await waitForExit(child, { signal: "SIGTERM" });
      const persisted = JSON.parse(readFileSync(storeFile(), "utf8"));
      delete persisted.forgotten;
      writeFileSync(storeFile(), JSON.stringify(persisted));
      await boot(true);
      expect((JSON.parse(readFileSync(storeFile(), "utf8")).forgotten as string[] | undefined)?.includes(digestOf(k.folder)), "setup: the import ran and marked the key").toBe(true);
      expect(seen(), "1.0.25 import: the owner's trusted_folders.toml is never written").toEqual(before);
      await expectAsked(`W10 ${size} after the import`, k, false);
      expect(seen(), "1.0.25 import, next turn: the owner's trusted_folders.toml is never written").toEqual(before);
      await request("DELETE", `/api/bots/${k.owner.id}`);
    } finally {
      const text = readFileSync(ownFile, "utf8");
      if (text.startsWith(fixture)) writeFileSync(ownFile, text.slice(fixture.length));
    }
  }, 240_000);
});
