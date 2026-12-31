import { fixtureDisplayedResponse, fixtureDisplayRequest } from "./testing/display-http-fixture.ts";
import { fakeEngineServerArgs } from "./testing/fake-engine-server.ts";
// Folder trust through the real server (0.1.52 FUIGOTRUST1): a Fuigo bot on
// the fake ACP CLI in `folder-trust` mode, which reads ./AGENTS.md into its
// reply only when it was spawned with `--trust` — the engine's own
// session-build timing. Proves the human-facing contract end to end:
//
//   1. a folder chosen in the picker is trusted at selection time, so the
//      common case never sees a card and the reply carries the folder's
//      instruction;
//   2. a bot-created folder with an AGENTS.md raises one "Trust this folder?"
//      card before the engine starts; only the owner's surface answers it;
//      Trust is remembered for the folder, logged, and honoured by that very
//      turn;
//   3. Don't trust runs the turn untrusted with a chip naming what was left
//      out, and is remembered too; forgetting the record asks again, and a
//      skip remembers nothing.
//
// Same server-spawn pattern as engine-questions-api.test.ts.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, statfsSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const STRICT = "/strict";
const ON_STRICT = (() => { try { return readFileSync("/proc/mounts", "utf8").split("\n").some((line) => line.split(" ")[1] === STRICT); } catch { return false; } })();
const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");

let base: string;
let desktopHeaders: Record<string, string>;
let child: ChildProcess;
let home: string;
let dump: string;
let stderr = "";

const request = async (method: string, path: string, body?: unknown, headers = desktopHeaders): Promise<{ status: number; body: any }> => {
  body = fixtureDisplayRequest(join(home, ".murage/messages.db"), path, body);
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: fixtureDisplayedResponse(join(home, ".murage/messages.db"), await res.json()) };
};
const messages = async (threadId: string) => (await request("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const openTrustCard = async (threadId: string) => (await messages(threadId)).filter((m) => m.card?.folderTrust && !m.card.answered).at(-1);
const botText = async (threadId: string) => (await messages(threadId)).filter((m) => m.role === "bot" && m.kind === "text").map((m) => String(m.text ?? "")).join("\n");
const activities = async (threadId: string) => (await messages(threadId)).filter((m) => m.kind === "activity").map((m) => String(m.tool?.name ?? ""));
const decisions = (): any[] => {
  const path = join(home, ".murage", "decisions.ndjson");
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
};
const readDump = () => JSON.parse(readFileSync(dump, "utf8"));
const trustRecord = async (folder: string) => (await request("GET", `/api/folder-trust?folder=${encodeURIComponent(folder)}`)).body;

/** The fixture server: a `fuigo login` install (auth.json) whose Fuigo is
 * the fake ACP CLI in folder-trust mode, plus a second instance whose fake
 * finishes the prompt while its own trust request is still open. */
async function bootServer(homeDir: string, port: number): Promise<{ child: ChildProcess; desktop: Record<string, string> }> {
  const url = `http://127.0.0.1:${port}`;
  mkdirSync(join(homeDir, ".murage"), { recursive: true });
  mkdirSync(join(homeDir, ".fuigo"), { recursive: true });
  writeFileSync(join(homeDir, ".fuigo", "auth.json"), "{}");
  // FUIGOTRUST3 (4): a second Fuigo install with its own FUIGO_HOME (and so
  // its own trusted_folders.toml), the way an instance configured with an
  // environment override runs
  mkdirSync(join(homeDir, "other-fuigo-home"), { recursive: true });
  writeFileSync(join(homeDir, "other-fuigo-home", "auth.json"), "{}");
  const dumpFile = join(homeDir, "fake-acp-dump.json");
  writeFileSync(
    join(homeDir, ".murage", "config.json"),
    JSON.stringify({
      engineDiscovery: "explicit",
      // FAKE_ACP_MCP_READY: announce `_fuigo/mcp_initialized` as real Fuigo
      // does; without it every first prompt waits the full 15 s MCP-ready
      // hold (core.ts MCP_READY_WAIT_MS) and the 20 s tests time out.
      instances: {
        fuigo: { driver: "fuigoAgent", environment: { FAKE_ACP_MODE: "folder-trust", FAKE_ACP_MCP_READY: "1", FAKE_ACP_DUMP: dumpFile }, config: { cli: FAKE_ACP, fullAuto: false } },
        "fuigo-late": { driver: "fuigoAgent", environment: { FAKE_ACP_MODE: "folder-trust", FAKE_ACP_MCP_READY: "1", FAKE_ACP_DUMP: dumpFile, FAKE_ACP_TRUST_PROMPT_FIRST: "1" }, config: { cli: FAKE_ACP, fullAuto: false } },
        "fuigo-other-home": { driver: "fuigoAgent", environment: { FAKE_ACP_MODE: "folder-trust", FAKE_ACP_MCP_READY: "1", FAKE_ACP_DUMP: dumpFile, FUIGO_HOME: join(homeDir, "other-fuigo-home") }, config: { cli: FAKE_ACP, fullAuto: false } },
        // FUIGOTRUST4 (2): the Cloud VM runner a `runOn=cloud` turn borrows
        // (no token: its snapshot is "unavailable" without any network)
        computer: { driver: "boxAgent" },
      },
    }),
  );
  // FUIGOTRUST4 (2): a provider connection's catalog refresh is served by an
  // instrumented fetch (fixture key, no network), the host-stop fixture's way
  const instrumentation = join(homeDir, ".verification-instrumentation.mjs");
  // Page rev5 recovery (K5 copy): while <home>/.fail-folder-trust-mark exists, a file write whose bytes hold its text fails with EIO
  // before the rename (atomic.ts writes the temp file through counted-fs.ts, which copies node:fs when it loads, after this preload)
  const failMark = join(homeDir, ".fail-folder-trust-mark");
  // Page rev5 counting row: one line per time the server prepares the A7 import's activity read (the query in index.ts bootStep
  // folderTrust.forgottenImport), so a boot or turn that repeats the import's reads shows up as an extra line
  const importReads = join(homeDir, ".count-import-reads");
  writeFileSync(instrumentation, `
    import nodeFs from "node:fs";
    import { DatabaseSync } from "node:sqlite";
    const failMark = ${JSON.stringify(failMark)};
    const importReads = ${JSON.stringify(importReads)};
    const realPrepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function (sql, ...rest) {
      if (/SELECT DISTINCT key_digest/.test(String(sql)) && String(sql).includes("saved-choice-sent")) nodeFs.appendFileSync(importReads, "read\\n");
      return realPrepare.call(this, sql, ...rest);
    };
    const realWrite = nodeFs.writeFileSync;
    nodeFs.writeFileSync = (file, data, ...rest) => {
      if (typeof file === "number" && nodeFs.existsSync(failMark) && String(data).includes(nodeFs.readFileSync(failMark, "utf8"))) throw Object.assign(new Error("EIO: i/o error, write"), { code: "EIO" });
      return realWrite(file, data, ...rest);
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => {
      const url = String(input);
      if (url.startsWith("https://api.anthropic.com/v1/models")) {
        if (init?.headers?.["x-api-key"] !== "sk-ant-FAKE_FOLDER_TRUST_KEY_ONLY") throw new Error("Unexpected fixture key");
        return Promise.resolve(new Response(JSON.stringify({ data: [{ id: "claude-fixture-5", display_name: "Fixture", type: "model" }], has_more: false })));
      }
      if (url.startsWith("https://")) throw new Error("External network blocked in folder-trust fixture: " + url);
      return originalFetch(input, init);
    };`, { mode: 0o600 });
  const proc = spawn(process.execPath, fakeEngineServerArgs("--import", pathToFileURL(instrumentation).href, join(SERVER_DIR, "index.ts")), {
    windowsHide: true,
    cwd: join(SERVER_DIR, ".."),
    env: {
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      HOME: homeDir,
      USERPROFILE: homeDir,
      MURAGE_PORT: String(port),
      MURAGE_WEBHOOK_PORT: String(port + 1),
      MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
      MURAGE_MODEL_PROVIDER_CONNECTIONS: "",
      MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stderr!.on("data", (c) => (stderr += c));
  proc.stdout!.on("data", (c) => (stderr += c));
  const deadline = Date.now() + 20_000;
  for (;;) {
    try {
      if ((await fetch(`${url}/api/health`)).ok) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
    await new Promise((r) => setTimeout(r, 150));
  }
  const proof = (await fetch(`${url}/api/desktop-secret`).then((r) => r.json())) as { secret: string };
  return { child: proc, desktop: { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret } };
}

async function makeBot(name: string, instanceId = "fuigo") {
  const engines = (await request("GET", "/api/instances")).body.instances as any[];
  const fuigo = engines.find((engine) => engine.instanceId === instanceId);
  expect(fuigo, `no ${instanceId} instance among ${engines.map((e) => e.instanceId).join(",")}`).toBeTruthy();
  // model ids are free-form at the API boundary (a Flux tier would demand a
  // key); without a key the catalog is empty, and the fake ignores -m anyway
  const created = await request("POST", "/api/bots", { name, modelSelection: { instanceId, model: "fake-acp-model" } });
  expect(created.status).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  // auto mode ON: the trust card must still reach the human (ASK1's rule)
  expect((await request("PATCH", `/api/bots/${bot.id}`, { autoApprove: true, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
  return bot;
}
async function send(bot: { id: string; threadId: string }, text = "go") {
  rmSync(dump, { force: true });
  const sent = await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text });
  expect(sent, JSON.stringify(sent.body)).toMatchObject({ status: 202 });
}
async function settled(bot: { id: string; threadId: string }) {
  await expect.poll(async () => (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy, { timeout: 30_000 }).toBe(false);
}
/** F15: wait for the turn to settle OR a folder-trust card to show, then require that none showed (a card holds the turn
 * busy, so a plain settle would time out before the card assertion is reached). */
/** A routine run's thread is not the bot's main thread, so its card is answered on the thread's own respond route. */
const answerTrust = (threadId: string, requestId: string, label: string, headers = desktopHeaders) =>
  request("POST", `/api/threads/${threadId}/respond`, { requestId, behavior: "answer", answers: [{ id: "folderTrust", selected: [label] }] }, headers);
/** A turn that is not the owner's own: a routine run by hand at Ask (decision/trust-origin.ts owner-routine-manual), on a folder
 * left undecided (picked, then forgotten). It still raises the card (F15 removes it from the owner's own turn only). */
async function routineCard(name: string, canary: string) {
  const project = join(home, `${name.toLowerCase().replace(/[^a-z]+/g, "-")}-project`);
  mkdirSync(project, { recursive: true });
  writeFileSync(join(project, "AGENTS.md"), `# routine\n${canary}\n`);
  const bot = await makeBot(name);
  expect((await request("PATCH", `/api/bots/${bot.id}`, { cwd: project })).status).toBe(200);
  expect((await request("DELETE", `/api/folder-trust?folder=${encodeURIComponent(project)}`)).status).toBe(200);
  const created = await request("POST", "/api/routines", {
    name, prompt: "go", botId: bot.id, enabled: false,
    schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() }, timeoutMinutes: 20, permissionMode: "ask",
  });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const started = await request("POST", `/api/routines/${created.body.routine.id}/run`);
  expect(started.status, JSON.stringify(started.body)).toBe(201);
  let threadId = "";
  await expect.poll(async () => {
    threadId = ((await request("GET", "/api/routines")).body.runs ?? []).find((run: any) => run.id === started.body.run.id)?.threadId ?? "";
    return threadId;
  }, { timeout: 20_000 }).not.toBe("");
  await expect.poll(async () => Boolean(await openTrustCard(threadId)), { timeout: 20_000 }).toBe(true);
  return { bot, project, run: { id: bot.id, threadId }, card: (await openTrustCard(threadId))! };
}
async function settledWithoutCard(bot: { id: string; threadId: string }) {
  const carded = async () => (await messages(bot.threadId)).some((m) => m.card?.folderTrust);
  const idle = async () => (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy === false;
  await expect.poll(async () => (await carded()) || (await idle()), { timeout: 30_000 }).toBe(true);
  expect((await messages(bot.threadId)).filter((m) => m.card?.folderTrust)).toEqual([]);
  await settled(bot);
}

describe("folder trust through the harness (Fuigo on the fake ACP CLI)", () => {
  beforeAll(async () => {
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_ACP, 0o755);
    home = mkdtempSync(join(tmpdir(), "murage-folder-trust-api-"));
    dump = join(home, "fake-acp-dump.json");
    ({ child, desktop: desktopHeaders } = await bootServer(home, port));
  }, 40_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it("a folder chosen in the picker is trusted at selection time: no card, --trust on the spawn, the folder's AGENTS.md reaches the turn", async () => {
    const project = join(home, "picked-project");
    mkdirSync(join(project, ".git"), { recursive: true });
    writeFileSync(join(project, "AGENTS.md"), "# picked\ncanary-picked-heron\n");
    const bot = await makeBot("Picker bot");
    expect((await request("PATCH", `/api/bots/${bot.id}`, { cwd: project })).status).toBe(200);
    expect(await trustRecord(project)).toMatchObject({ gated: true, sources: ["AGENTS.md"], record: { decision: "trust", source: "picker" } });
    // and the record covers the whole workspace, not just the picked folder
    mkdirSync(join(project, "pkg"), { recursive: true });
    expect((await trustRecord(join(project, "pkg"))).record).toMatchObject({ decision: "trust" });

    await send(bot);
    await settled(bot);
    expect(await openTrustCard(bot.threadId)).toBeUndefined();
    expect((await messages(bot.threadId)).some((m) => m.card?.folderTrust)).toBe(false);
    expect(await botText(bot.threadId)).toContain("canary-picked-heron");
    const wire = readDump();
    expect(wire.argv).toContain("--trust");
    expect(wire.argv.indexOf("--trust")).toBeLessThan(wire.argv.indexOf("agent"));
    expect(wire.initialize.clientCapabilities._meta).toEqual({ "fuigo/folderTrust": { interactive: true }, "fuigo/permissionPrompts": true, "fuigo/hostOwnsScreen": true });
    expect(wire.folderTrust).toMatchObject({ trustedAtBuild: true, requested: false });
    expect((await activities(bot.threadId)).filter((name) => name.startsWith("untrusted folder:"))).toEqual([]);
  });

  // CHANGED-EXPECTATIONS F15 (1.0.24, q1024-trustquiet r4): was "a bot-created folder raises the card ... Trust is honoured by
  // that turn". The owner's own turn is never carded any more; the edge this guarded (a file the bot or an injection planted) now fails closed.
  it("F15 a bot-created folder never raises a card: the planted file stays out, one line says so, nothing is recorded or asked again", async () => {
    const bot = await makeBot("Card bot");
    const workspace = join(home, ".murage", "workspaces", bot.id, "threads", bot.threadId);
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "AGENTS.md"), "# planted\ncanary-card-osprey\n");
    expect((await trustRecord(workspace)).record).toBeNull();

    await send(bot);
    await settledWithoutCard(bot);
    expect(await botText(bot.threadId)).not.toContain("canary-card-osprey");
    expect(readDump().argv).not.toContain("--trust");
    expect((await activities(bot.threadId)).filter((name) => name.startsWith("untrusted folder:"))).toEqual(["untrusted folder: AGENTS.md"]);
    expect((await trustRecord(workspace)).record).toBeNull();
    expect(decisions().filter((row) => row.threadId === bot.threadId && row.decision === "card-shown")).toEqual([]);

    await send(bot, "again");
    await settledWithoutCard(bot);
    expect(await botText(bot.threadId)).not.toContain("canary-card-osprey");
    expect((await activities(bot.threadId)).filter((name) => name.startsWith("untrusted folder:"))).toHaveLength(2);
  });

  // CHANGED-EXPECTATIONS F15 (1.0.24, q1024-trustquiet r4; Opus self-review H2): the card-answer route rows below used the owner's own
  // turn, which is never carded now; they run on a routine run by hand, which still is (non-owner removal = G16, next round).
  it("a card on a turn that is not the owner's own: only the owner's desktop answers it; Trust is honoured by that turn, remembered and logged", async () => {
    const { project, run, card } = await routineCard("Routine card", "canary-routine-osprey");
    expect(card.card).toMatchObject({ title: "Trust this folder?", folderTrust: { sources: ["AGENTS.md"] }, options: ["Trust this folder", "Don't trust"] });
    await expect.poll(() => decisions().some((row) => row.requestId === card.card.requestId && row.decision === "card-shown" && row.source === "question"), { timeout: 5_000 }).toBe(true);
    // a companion surface (no desktop proof) cannot decide trust, and an approval is not an answer
    expect((await answerTrust(run.threadId, card.card.requestId, "Trust this folder", {})).status).toBe(403);
    expect(await openTrustCard(run.threadId)).toBeTruthy();
    expect((await request("POST", `/api/threads/${run.threadId}/respond`, { requestId: card.card.requestId, behavior: "allow" })).status).toBe(400);
    expect(await answerTrust(run.threadId, card.card.requestId, "Trust this folder")).toMatchObject({ status: 200, body: { ok: true, outcome: "answered" } });
    await settled(run);
    expect(await botText(run.threadId)).toContain("canary-routine-osprey");
    expect(readDump().argv).toContain("--trust");
    expect(await trustRecord(project)).toMatchObject({ record: { decision: "trust", source: "card" } });
    await expect.poll(() => decisions().some((row) => row.requestId === card.card.requestId && row.decision === "folder-trusted" && row.source === "user"), { timeout: 5_000 }).toBe(true);
  });

  it("a registered trust answer reports a failed save without a durable receipt or cached trust (on a routine run's card)", async () => {
    const { project, run, card } = await routineCard("Routine save failure", "canary-routine-save");
    expect(card.card.approvalId).toBeTruthy();
    const file = join(home, ".murage", "folder-trust.json");
    const previous = `${file}.previous`;
    const existed = existsSync(file);
    if (existed) renameSync(file, previous);
    mkdirSync(file); // Atomic replacement must fail even when the fixture runs as root.
    try {
      const response = await answerTrust(run.threadId, card.card.requestId, "Trust this folder");
      expect(response.status, JSON.stringify(response.body)).toBe(500);
      expect(response.body.ok).not.toBe(true);
      await settled(run);
      expect((await trustRecord(project)).record).toBeNull();
      expect(decisions().filter(row => row.requestId === card.card.requestId && row.decision === "folder-trusted")).toEqual([]);
    } finally {
      rmSync(file, { recursive: true });
      if (existed) renameSync(previous, file);
    }
  });


  it("(0.1.54 C) a bot with a linked library skill runs its own thread desk trusted: no card, --trust on the spawn, nothing recorded; a planted AGENTS.md next to the links is withheld on the owner's turn", async () => {
    const bot = await makeBot("Linked skill bot");
    const installed = await request("POST", `/api/bots/${bot.id}/skills/library`, { ids: ["abstract-writing"] });
    expect(installed.status, JSON.stringify(installed.body)).toBe(201);
    const workspace = join(realpathSync(join(home, ".murage")), "workspaces", bot.id, "threads", bot.threadId);

    await send(bot);
    await settled(bot);
    // the desk now holds only Murage's links to the pinned skill
    expect(existsSync(join(workspace, ".agents", "skills", "abstract-writing"))).toBe(true);
    expect((await messages(bot.threadId)).filter((m) => m.card?.folderTrust)).toHaveLength(0);
    expect(readDump().argv).toContain("--trust");
    expect(readDump().folderTrust).toMatchObject({ trustedAtBuild: true, requested: false });
    expect(await activities(bot.threadId)).not.toContainEqual(expect.stringContaining("untrusted folder"));
    // decided per turn from what the desk holds, never remembered by Murage
    expect((await trustRecord(workspace)).record).toBeNull();

    // anything beyond the links is withheld (CHANGED-EXPECTATIONS F15, 1.0.24: was "keeps the card"): no card, one line
    writeFileSync(join(workspace, "AGENTS.md"), "# planted\n");
    await send(bot, "again");
    await settledWithoutCard(bot);
    expect(readDump().argv).not.toContain("--trust");
    expect((await activities(bot.threadId)).filter((name) => name.startsWith("untrusted folder:"))).toEqual(["untrusted folder: AGENTS.md, .agents/skills, .claude/skills"]);
  });

  // CHANGED-EXPECTATIONS F15 (1.0.24, q1024-trustquiet r4): "Don't trust runs untrusted with a chip ... forgetting asks again; a
  // skip remembers nothing" deleted: every step answered a card. The untrusted chip is asserted by the F15 row above.

  // CHANGED-EXPECTATIONS F15 (1.0.24, q1024-trustquiet r4): the first turn used to raise a card answered Don't trust; it now runs
  // withheld with no card and records nothing, so the conversation's Trust starts from no record. Title kept for the ledger.
  it("(1.0.4) a Don't trust is undone from the conversation: its own folder is readable, Trust is desktop only and recorded like the card, Forget reaches it", async () => {
    const bot = await makeBot("Undo bot");
    // the server names the conversation's folder by its real path (macOS's temp dir is /var -> /private/var), as the test above does
    const workspace = join(realpathSync(home), ".murage", "workspaces", bot.id, "threads", bot.threadId);
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "AGENTS.md"), "# planted\ncanary-undo-heron\n");
    await send(bot);
    await settledWithoutCard(bot);
    expect(await botText(bot.threadId)).not.toContain("canary-undo-heron");

    // the conversation's actual folder and its trust state, without a path
    const query = `bot=${encodeURIComponent(bot.id)}&thread=${encodeURIComponent(bot.threadId)}`;
    const read = await request("GET", `/api/folder-trust?${query}`);
    expect(read.status).toBe(200);
    expect(read.body).toMatchObject({ folder: workspace, sources: ["AGENTS.md"], record: null });
    expect((await request("GET", `/api/folder-trust?bot=${bot.id}&thread=no-such-thread`)).status).toBe(404);

    // Trust: a companion cannot, the desktop can, and it needs a conversation
    // (a surface without desktop proof is turned away: 403 from the route, or 404 when the door never lists it)
    expect((await request("POST", "/api/folder-trust", { bot: bot.id, thread: bot.threadId }, {})).status).toBeGreaterThanOrEqual(403);
    expect((await request("POST", "/api/folder-trust", { bot: bot.id, thread: bot.threadId }, { "x-murage-companion": "1" })).status).toBeGreaterThanOrEqual(400);
    expect((await trustRecord(workspace)).record).toBeNull();
    expect((await request("POST", "/api/folder-trust", { bot: bot.id })).status).toBe(400);
    const trusted = await request("POST", "/api/folder-trust", { bot: bot.id, thread: bot.threadId });
    expect(trusted).toMatchObject({ status: 200, body: { folder: workspace, record: { decision: "trust", source: "card" } } });
    expect(trusted.body.record).not.toHaveProperty("consent"); // Generation 1 never grants generation-2 consent.
    await expect.poll(() => decisions().some((row) => row.threadId === bot.threadId && row.decision === "folder-trusted" && row.source === "user"), { timeout: 5_000 }).toBe(true);

    // the next turn applies the folder's files, with no card
    await send(bot, "again");
    await settled(bot);
    expect(readDump().argv).toContain("--trust");
    expect(await botText(bot.threadId)).toContain("canary-undo-heron");
    expect((await messages(bot.threadId)).filter((m) => m.card?.folderTrust)).toEqual([]);

    // Forget through the conversation clears the record, so the card returns
    expect((await request("DELETE", `/api/folder-trust?${query}`)).status).toBe(200);
    expect((await request("GET", `/api/folder-trust?${query}`)).body.record).toBeNull();
  });

  // ── FUIGOTRUST2 follow-ups ──────────────────────────────────────────────

  // CHANGED-EXPECTATIONS F15 (1.0.24, q1024-trustquiet r4): "even over a Murage 'Don't trust'" came from a card, which the owner's own turn
  // never raises now; the first turn runs withheld with no record and the engine's own grant still wins on the next.
  it("(2) a folder the user's own Fuigo install trusts never sees a card or a withheld chip — even over a Murage 'Don't trust' — and the picker says so", async () => {
    const bot = await makeBot("Upstream bot");
    const workspace = join(home, ".murage", "workspaces", bot.id, "threads", bot.threadId);
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "AGENTS.md"), "# planted\ncanary-upstream-egret\n");
    // first: no grant anywhere, so the turn runs withheld (no card)
    await send(bot);
    await settledWithoutCard(bot);
    expect(await botText(bot.threadId)).not.toContain("canary-upstream-egret");
    expect((await activities(bot.threadId)).filter((name) => name === "untrusted folder: AGENTS.md")).toHaveLength(1);
    expect(await trustRecord(workspace)).toMatchObject({ upstreamTrusted: false, record: null });

    // then the person runs `fuigo --trust` in that folder: the engine's own
    // store trusts it (its canonical key), which the engine reads before it
    // ever asks Murage
    writeFileSync(join(home, ".fuigo", "trusted_folders.toml"), `[folders.${JSON.stringify(realpathSync.native(workspace))}]\ntrusted = true\ndecided_at = 1789152451\n`);
    try {
      expect(await trustRecord(workspace)).toMatchObject({ upstreamTrusted: true, record: null });
      await send(bot, "again");
      await settled(bot);
      // no second card, the reply carries the instruction, and no chip
      // claims the folder was untrusted: Murage did not lie about the turn
      expect((await messages(bot.threadId)).filter((m) => m.card?.folderTrust)).toEqual([]);
      expect(await botText(bot.threadId)).toContain("canary-upstream-egret");
      expect((await activities(bot.threadId)).filter((name) => name === "untrusted folder: AGENTS.md")).toHaveLength(1);
      const wire = readDump();
      // Murage passes no --trust of its own and rewrites nothing; the engine's store spoke
      expect(wire.argv).not.toContain("--trust");
      expect(wire.folderTrust, JSON.stringify(wire.argv)).toMatchObject({ trustedAtBuild: true, requested: false });
      // and Murage's record is untouched: nothing new was recorded
      expect(await trustRecord(workspace)).toMatchObject({ upstreamTrusted: true, record: null });
    } finally {
      rmSync(join(home, ".fuigo", "trusted_folders.toml"), { force: true });
    }
  });

  // FUIGOTRUST3 (2): Murage's own release lanes are linked git worktrees; a
  // standalone `fuigo --trust` on the main checkout covers them (W11 linked
  // below keeps that grant for a worktree nobody picked or forgot).
  // CHANGED-EXPECTATIONS H261 D5 (1.0.26, _small/DESIGN-D5-FORGETTRUST-1026.md rev 4 section 3 "What is deleted",
  // MAIN-RULING :35433): was "the picker says upstream ... AGENTS.md read" after the picker Trust was forgotten. Page A2: a
  // Forget marks the key whatever saved the Trust (the picker Trust here is under the main checkout's key), so the owner's own
  // line no longer makes the worktree trusted in Murage and the next launch is asked again. Key, folder, sources, gating,
  // record removal, no card and no --trust are kept; the canary is now withheld.
  const linkedWorktree = (name: string, at?: string) => {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { windowsHide: true, cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1", HOME: home } });
    const main = join(home, `${name}-main-checkout`);
    mkdirSync(main, { recursive: true });
    git(main, "init", "-q", ".");
    git(main, "commit", "-q", "--allow-empty", "-m", "init");
    const lane = at ?? join(home, `${name}-lane-worktree`);
    git(main, "worktree", "add", "-q", "-b", name, lane);
    writeFileSync(join(lane, "AGENTS.md"), `# lane\ncanary-${name}-heron\n`);
    // the user's own Fuigo trusts the main checkout, which the engine keys the worktree on
    const line = join(home, ".fuigo", "trusted_folders.toml");
    writeFileSync(line, `[folders.${JSON.stringify(realpathSync.native(main))}]\ntrusted = true\ndecided_at = 1789152451\n`);
    const bytes = readFileSync(line);
    return { main, lane, canary: `canary-${name}-heron`, ownerLineUnchanged: () => expect(readFileSync(line).equals(bytes), "the owner's trusted_folders.toml is unchanged").toBe(true) };
  };
  const pickThenForget = async (name: string) => {
    const tree = linkedWorktree(name);
    const bot = await makeBot(`Worktree ${name}`);
    expect((await request("PATCH", `/api/bots/${bot.id}`, { cwd: tree.lane })).status).toBe(200);
    // the picker recorded the worktree under the main checkout's key
    expect(await trustRecord(tree.main)).toMatchObject({ record: { decision: "trust", source: "picker" } });
    expect((await request("DELETE", `/api/folder-trust?folder=${encodeURIComponent(tree.lane)}`)).status).toBe(200);
    expect((await trustRecord(tree.main)).record).toBeNull();
    return { ...tree, bot };
  };
  /** The launch after the linked-path Forget; each test asserts on what it saw (so a receipt names the test's own line). */
  const forgottenLaunch = async (tree: Awaited<ReturnType<typeof pickThenForget>>) => {
    await send(tree.bot);
    await settledWithoutCard(tree.bot);
    return { wire: readDump(), text: await botText(tree.bot.threadId), acts: await activities(tree.bot.threadId), record: (await trustRecord(tree.lane)).record };
  };
  it("(2b) a bot in a linked git worktree, picked then forgotten: the main checkout's standalone grant no longer counts, the status is undecided and the turn is withheld with no card and no --trust", async () => {
    const tree = await pickThenForget("w2b");
    try {
      expect(await trustRecord(tree.lane)).toMatchObject({ key: realpathSync.native(tree.main), folder: realpathSync.native(tree.lane), sources: ["AGENTS.md"], gated: true, upstreamTrusted: false, record: null });
      const launch = await forgottenLaunch(tree);
      expect(launch.wire.argv).not.toContain("--trust");
      expect(launch.wire.env.FUIGO_HOME ?? "", "generation 1 owner start on a private home").toContain(join(".murage", "run", "fuigo-turn-homes"));
      expect(launch.wire.folderTrust, JSON.stringify(launch.wire)).toMatchObject({ trustedAtBuild: false, requested: true });
      expect(launch.text).not.toContain(tree.canary);
      expect(launch.acts.filter((name) => name === "untrusted folder: AGENTS.md")).toHaveLength(1);
      expect(launch.record).toBeNull();
      tree.ownerLineUnchanged();
    } finally {
      rmSync(join(home, ".fuigo", "trusted_folders.toml"), { force: true });
    }
  });
  it("W18 linked H261: after the linked-path Forget the status keeps the main checkout key and says not upstream trusted", async () => {
    const tree = await pickThenForget("w18l");
    try {
      expect(await trustRecord(tree.lane)).toMatchObject({ key: realpathSync.native(tree.main), folder: realpathSync.native(tree.lane), sources: ["AGENTS.md"], gated: true, record: null });
      expect((await trustRecord(tree.lane)).upstreamTrusted, "the forgotten key is not upstream trusted").toBe(false);
      tree.ownerLineUnchanged();
    } finally {
      rmSync(join(home, ".fuigo", "trusted_folders.toml"), { force: true });
    }
  });
  it("W17 linked H261: after the linked-path Forget the generation 1 owner turn starts on a private home, is asked, withholds AGENTS.md with one line and no card", async () => {
    const tree = await pickThenForget("w17l");
    try {
      const launch = await forgottenLaunch(tree);
      expect(launch.wire.argv).not.toContain("--trust");
      expect(launch.wire.env.FUIGO_HOME ?? "", "generation 1 owner start on a private home").toContain(join(".murage", "run", "fuigo-turn-homes"));
      expect(launch.wire.folderTrust, JSON.stringify(launch.wire)).toMatchObject({ trustedAtBuild: false, requested: true });
      expect(launch.text).not.toContain(tree.canary);
      expect(launch.acts.filter((name) => name === "untrusted folder: AGENTS.md")).toHaveLength(1);
      expect(launch.record).toBeNull();
      tree.ownerLineUnchanged();
    } finally {
      rmSync(join(home, ".fuigo", "trusted_folders.toml"), { force: true });
    }
  });
  it("W11 linked H261 GUARD: an unpicked thread workspace that is a linked worktree of a trusted main checkout keeps the standalone grant", async () => {
    const bot = await makeBot("Worktree w11l");
    const workspace = join(home, ".murage", "workspaces", bot.id, "threads", bot.threadId);
    if (existsSync(workspace)) rmSync(workspace, { recursive: true });
    const tree = linkedWorktree("w11l", workspace);
    try {
      expect(await trustRecord(tree.lane)).toMatchObject({ key: realpathSync.native(tree.main), folder: realpathSync.native(tree.lane), sources: ["AGENTS.md"], gated: true, upstreamTrusted: true, record: null });
      await send(bot);
      await settled(bot);
      expect((await messages(bot.threadId)).filter((m) => m.card?.folderTrust)).toHaveLength(0);
      expect(await botText(bot.threadId)).toContain(tree.canary);
      expect(await activities(bot.threadId)).not.toContain("untrusted folder: AGENTS.md");
      const wire = readDump();
      expect(wire.argv).not.toContain("--trust");
      expect(wire.folderTrust, JSON.stringify(wire)).toMatchObject({ trustedAtBuild: true, requested: false });
      expect(await trustRecord(tree.lane)).toMatchObject({ upstreamTrusted: true, record: null });
      tree.ownerLineUnchanged();
    } finally {
      rmSync(join(home, ".fuigo", "trusted_folders.toml"), { force: true });
    }
  });

  // FUIGOTRUST3 (4): the picker note reads the store of the bot's OWN
  // instance, not the first Fuigo install's
  it("(4) GET /api/folder-trust?bot= reads the trusted_folders.toml of that bot's instance; without a bot, the first Fuigo instance's", async () => {
    const project = join(home, "two-homes-project");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "AGENTS.md"), "# two homes\n");
    const first = await makeBot("First-home bot", "fuigo");
    const other = await makeBot("Other-home bot", "fuigo-other-home");
    const status = (folder: string, botId?: string) => request("GET", `/api/folder-trust?folder=${encodeURIComponent(folder)}${botId ? `&bot=${botId}` : ""}`);
    // only the OTHER install trusts the folder
    writeFileSync(join(home, "other-fuigo-home", "trusted_folders.toml"), `[folders.${JSON.stringify(realpathSync.native(project))}]\ntrusted = true\ndecided_at = 1789152451\n`);
    try {
      expect((await status(project)).body).toMatchObject({ upstreamTrusted: false });
      expect((await status(project, first.id)).body).toMatchObject({ upstreamTrusted: false });
      expect((await status(project, other.id)).body).toMatchObject({ upstreamTrusted: true, sources: ["AGENTS.md"] });
      // and the other way round: only the FIRST install trusts it
      rmSync(join(home, "other-fuigo-home", "trusted_folders.toml"), { force: true });
      writeFileSync(join(home, ".fuigo", "trusted_folders.toml"), `[folders.${JSON.stringify(realpathSync.native(project))}]\ntrusted = true\ndecided_at = 1789152451\n`);
      expect((await status(project)).body).toMatchObject({ upstreamTrusted: true });
      expect((await status(project, first.id)).body).toMatchObject({ upstreamTrusted: true });
      expect((await status(project, other.id)).body).toMatchObject({ upstreamTrusted: false });
      // an unknown bot is an error, not silently the first install
      expect((await status(project, "no-such-bot")).status).toBe(404);
      // the note under the other bot's picker matches what its turn does:
      // its engine's store does not trust the folder, so (picked, then
      // forgotten) the folder's files are withheld with one line and no card (CHANGED-EXPECTATIONS F15, 1.0.24: was "the card
      // is raised" and answered Don't trust; nothing is recorded now)
      expect((await request("PATCH", `/api/bots/${other.id}`, { cwd: project })).status).toBe(200);
      expect((await request("DELETE", `/api/folder-trust?folder=${encodeURIComponent(project)}`)).status).toBe(200);
      expect((await status(project, other.id)).body).toMatchObject({ upstreamTrusted: false, record: null });
      await send(other);
      await settledWithoutCard(other);
      expect(readDump().argv).not.toContain("--trust");
      expect((await activities(other.threadId)).filter((name) => name.startsWith("untrusted folder:"))).toEqual(["untrusted folder: AGENTS.md"]);
      expect((await status(project, other.id)).body).toMatchObject({ upstreamTrusted: false, record: null });
    } finally {
      rmSync(join(home, ".fuigo", "trusted_folders.toml"), { force: true });
      rmSync(join(home, "other-fuigo-home", "trusted_folders.toml"), { force: true });
    }
  });

  // FUIGOTRUST4 (2): the note derives "provider-routed" the way the turn does
  it("(FUIGOTRUST4 2) the picker note follows the turn's own routing rule: a routed turn runs without the user's store, a disabled connection is reported as refused (the turn's own 409), a cloud run borrows the Box runner", async () => {
    const project = join(home, "routed-project");
    mkdirSync(project, { recursive: true });
    writeFileSync(join(project, "AGENTS.md"), "# routed\n");
    // the user's own install trusts the folder
    writeFileSync(join(home, ".fuigo", "trusted_folders.toml"), `[folders.${JSON.stringify(realpathSync.native(project))}]\ntrusted = true\ndecided_at = 1789152451\n`);
    const status = (folder: string, botId?: string, runOn?: string) =>
      request("GET", `/api/folder-trust?folder=${encodeURIComponent(folder)}${botId ? `&bot=${botId}` : ""}${runOn ? `&runOn=${runOn}` : ""}`);
    // a provider connection with a fixture catalog (instrumented fetch, no network)
    const created = await request("POST", "/api/provider-connections/mutate", { action: "create", preset: "anthropic", label: "Folder trust fixture", key: "sk-ant-FAKE_FOLDER_TRUST_KEY_ONLY" });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const connection = created.body.connections.find((row: any) => row.label === "Folder trust fixture") as { id: string };
    expect((await request("POST", `/api/provider-connections/${connection.id}/refresh`, {})).status).toBe(200);
    const currentRevision = async () => (await request("GET", "/api/provider-connections")).body.connections.find((row: any) => row.id === connection.id).revision as string;
    const setEnabled = async (enabled: boolean) => {
      const changed = await request("POST", "/api/provider-connections/mutate", { action: "update", id: connection.id, revision: await currentRevision(), enabled });
      expect(changed.status, JSON.stringify(changed.body)).toBe(200);
      if (enabled) expect((await request("POST", `/api/provider-connections/${connection.id}/refresh`, {})).status).toBe(200);
    };
    const native = await makeBot("Native-login bot");
    const routedCreated = await request("POST", "/api/bots", { name: "Routed bot", modelSelection: { instanceId: "fuigo", model: "claude-fixture-5", connectionId: connection.id } });
    expect(routedCreated.status, JSON.stringify(routedCreated.body)).toBe(201);
    const routed = routedCreated.body.bot as { id: string; threadId: string };
    expect((await request("PATCH", `/api/bots/${routed.id}`, { cwd: project, computer: "off", browser: false, composio: false })).status).toBe(200);
    try {
      // native-login: the user's own store speaks
      expect((await status(project, native.id)).body).toMatchObject({ upstreamTrusted: true, upstreamStore: "own", engineGates: true, instanceId: "fuigo", refused: null });
      // provider-routed: a temporary home, the user's store does not apply
      expect((await status(project, routed.id)).body).toMatchObject({ upstreamTrusted: false, upstreamStore: "temporary", engineGates: true, instanceId: "fuigo", refused: null, record: { decision: "trust", source: "picker" } });
      // ...so it has no trust file for Settings to name (N11 19), even with a "no" in the user's store
      writeFileSync(join(home, ".fuigo", "trusted_folders.toml"), `${readFileSync(join(home, ".fuigo", "trusted_folders.toml"), "utf8")}[folders."/stored/no"]\ntrusted = false\n`);
      expect((await status(project, native.id)).body).toMatchObject({ upstreamDeclines: ["/stored/no"], upstreamTrustFile: join(realpathSync(home), ".fuigo", "trusted_folders.toml") });
      expect((await status(project, routed.id)).body).toMatchObject({ upstreamTrustFile: null, upstreamDeclines: [], upstreamUnreadable: false });
      // a cloud run borrows the Box runner, which gates no folder — and is
      // never provider-routed, so the disabled connection below does not
      // refuse it either
      expect((await status(project, routed.id, "cloud")).body).toMatchObject({ upstreamTrusted: false, upstreamStore: "none", engineGates: false, instanceId: "computer", refused: null });
      expect((await status(project, routed.id, "elsewhere")).status).toBe(400);
      await setEnabled(false);
      const refusedStatus = (await status(project, routed.id)).body;
      expect(refusedStatus).toMatchObject({ refused: "The AI service picked for this bot is turned off or unavailable. Check it in Models & engines.", upstreamTrusted: false, upstreamStore: "none", engineGates: false, instanceId: null });
      // ... which is exactly what the turn says
      const sent = await request("POST", `/api/bots/${routed.id}/messages`, { threadId: routed.threadId, text: "go" });
      expect(sent).toMatchObject({ status: 409, body: { error: refusedStatus.refused } });
      expect((await status(project, routed.id, "cloud")).body).toMatchObject({ upstreamStore: "none", engineGates: false, instanceId: "computer", refused: null });
      // the native bot is untouched by the routed bot's connection
      expect((await status(project, native.id)).body).toMatchObject({ upstreamTrusted: true, upstreamStore: "own", refused: null });
      await setEnabled(true);
      expect((await status(project, routed.id)).body).toMatchObject({ upstreamStore: "temporary", engineGates: true, refused: null });
      // a Forget from the routed bot's picker forgets the folder like any other
      expect((await request("DELETE", `/api/folder-trust?folder=${encodeURIComponent(project)}&bot=${routed.id}`)).status).toBe(200);
      expect((await status(project, routed.id)).body).toMatchObject({ record: null });
      expect((await request("DELETE", `/api/folder-trust?folder=${encodeURIComponent(project)}&bot=no-such-bot`)).status).toBe(404);
    } finally {
      rmSync(join(home, ".fuigo", "trusted_folders.toml"), { force: true });
      await setEnabled(true);
    }
  });

  it("(3) picker trust is recorded only with desktop authority: a companion cannot grant it through the task picker, and the card then goes to the owner", async () => {
    const bot = await makeBot("Task picker bot");
    const project = join(home, "task-project");
    mkdirSync(join(project, ".git"), { recursive: true });
    writeFileSync(join(project, "AGENTS.md"), "# picked\ncanary-task-crane\n");
    const companion = { "x-murage-companion": "1" };
    // a paired device: the working folder is a desktop setting (404 to a companion), and nothing is recorded
    const remote = await request("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { cwd: project }, companion);
    expect(remote.status).toBe(404);
    expect((await trustRecord(project)).record).toBeNull();
    // the desktop's broad bot patch is a desktop-authority route outright
    const remoteBot = await request("PATCH", `/api/bots/${bot.id}`, { cwd: project }, companion);
    expect(remoteBot.status).toBeGreaterThanOrEqual(400);
    expect((await trustRecord(project)).record).toBeNull();
    // the owner's desktop: the task picker sets the folder AND records it
    const desktop = await request("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { cwd: project });
    expect(desktop.status).toBe(200);
    expect(desktop.body.task).toMatchObject({ cwd: project });
    expect(await trustRecord(project)).toMatchObject({ record: { decision: "trust", source: "picker" } });
    await send(bot);
    await settled(bot);
    expect((await messages(bot.threadId)).some((m) => m.card?.folderTrust)).toBe(false);
    expect(await botText(bot.threadId)).toContain("canary-task-crane");
  });

  it("(4) importing a team as a project records the chosen folder as picker-trusted", async () => {
    const seed = await request("POST", "/api/bots", { name: "Importer", title: "Lead", description: "Plans", color: "purple" });
    expect(seed.status).toBe(201);
    const exported = await request("POST", "/api/teams/export", { name: "Trust Team" });
    expect(exported.status).toBe(200);
    const project = join(home, "imported-project");
    mkdirSync(join(project, ".git"), { recursive: true });
    writeFileSync(join(project, "AGENTS.md"), "# imported\n");
    // a companion cannot import at all, so it cannot record either
    const remote = await request("POST", `/api/teams/import?mode=project&cwd=${encodeURIComponent(project)}`, exported.body, { "x-murage-companion": "1" });
    expect(remote.status).toBeGreaterThanOrEqual(400);
    expect((await trustRecord(project)).record).toBeNull();
    const created = await request("POST", `/api/teams/import?mode=project&cwd=${encodeURIComponent(project)}`, exported.body);
    expect(created.status).toBe(201);
    expect(created.body.group).toMatchObject({ cwd: project });
    expect(await trustRecord(project)).toMatchObject({ record: { decision: "trust", source: "picker" } });
  });

  // CHANGED-EXPECTATIONS F15 (1.0.24, q1024-trustquiet r4; Opus self-review H1): was "the card says the turn ran untrusted" (a late
  // card that expired when the turn finished). On the owner's own turn the engine's late request is now answered reject at once
  // (core.ts v1 owner branch), so no card opens; the chip still names what was asked about and the turn is not stopped.
  it("(6) when the engine asks late on the owner's own turn it is answered at once: no card, the chip names what was asked about", async () => {
    const bot = await makeBot("Late bot", "fuigo-late");
    await send(bot);
    await settledWithoutCard(bot);
    expect(await activities(bot.threadId)).toContain("untrusted folder: AGENTS.md / CLAUDE.md");
    expect(await botText(bot.threadId)).toContain("agents: withheld");
    expect(readDump().decision).toEqual({ outcome: "reject" });
    expect((await activities(bot.threadId)).filter((name) => name.startsWith("stopped:"))).toEqual([]);
  });

  // FINAL1: a thread's second turn is either RESUMED (session/load on the
  // cursor) or FRESH (session/new with the history replayed), and with memory
  // active which one depends on whether the memory worker indexed the first
  // turn before the second dispatched (memoryContinuationChanged: a changed
  // bundle drops the cursor). That is legitimate product behaviour, but it
  // made (2) timing-dependent: under the 48-worker full run (locale1-fix1)
  // the resumed path won, and the fake engine of the day ran its trust
  // prompt after session/new only, so the dump carried no folderTrust and
  // the case failed; the rerun took the fresh path and passed. The fake now
  // asks after session/load too, as the engine does (FUIGOTRUST3). This
  // case pins the resumed path deterministically — memory off, so the
  // dispatch keeps the cursor and the driver always sends session/load —
  // so that branch of the fixture cannot regress behind memory timing again.
  // CHANGED-EXPECTATIONS F15 (1.0.24, q1024-trustquiet r4): the first turn's Don't trust was a card answer and the third turn was
  // answered from that record; the owner's own turn is never carded now, so both are answered by the same withheld reject (no record, no card).
  it("(7) a resumed turn (session/load) is gated like a fresh one: the engine's own grant is honoured with no card, and a remembered 'Don't trust' is answered from the record with a chip", async () => {
    const memory = (mode: "off" | "active") => request("POST", "/api/memory/action", { action: "configure", mode });
    expect((await memory("off")).status).toBe(200);
    const bot = await makeBot("Resume bot");
    const workspace = join(home, ".murage", "workspaces", bot.id, "threads", bot.threadId);
    mkdirSync(workspace, { recursive: true });
    writeFileSync(join(workspace, "AGENTS.md"), "# planted\ncanary-resume-plover\n");
    const toml = join(home, ".fuigo", "trusted_folders.toml");
    const chips = async () => (await activities(bot.threadId)).filter((name) => name === "untrusted folder: AGENTS.md");
    const cards = async () => (await messages(bot.threadId)).filter((m) => m.card?.folderTrust);
    try {
      // first turn: a fresh session (session/new writes the mcpServers the
      // fake was handed), no card (F15): the engine asks after session/new
      // and Murage answers reject, with one chip (a card would hold the turn busy: wait for either, then require none)
      await send(bot);
      await settledWithoutCard(bot);
      const first = readDump();
      expect(first.mcpServers).toBeDefined();
      expect(first.folderTrust).toMatchObject({ trustedAtBuild: false, requested: true });
      expect(first.decision).toEqual({ outcome: "reject" });
      expect(await chips()).toHaveLength(1);

      // second turn, RESUMED (no mcpServers: the fake answered session/load,
      // never session/new): the person's own `fuigo --trust` grant is read
      // by the engine at build, so no prompt, no card, no chip, and the
      // instruction reaches the reply — the (2) contract on the other path
      writeFileSync(toml, `[folders.${JSON.stringify(realpathSync.native(workspace))}]\ntrusted = true\ndecided_at = 1789152451\n`);
      await send(bot, "again");
      await settled(bot);
      const resumed = readDump();
      expect(resumed.mcpServers, JSON.stringify(Object.keys(resumed))).toBeUndefined();
      expect(resumed.argv).not.toContain("--trust");
      expect(resumed.folderTrust, JSON.stringify(resumed)).toMatchObject({ trustedAtBuild: true, requested: false });
      expect(resumed.decision).toBeUndefined();
      expect(await cards()).toEqual([]);
      expect(await chips()).toHaveLength(1);
      expect(await botText(bot.threadId)).toContain("canary-resume-plover");
      expect(await trustRecord(workspace)).toMatchObject({ upstreamTrusted: true, record: null });

      // third turn, still resumed, grant gone: the engine asks after
      // session/load and Murage answers from its remembered Don't trust —
      // a chip, no second card, the instruction withheld
      rmSync(toml, { force: true });
      await send(bot, "third");
      await settled(bot);
      const third = readDump();
      expect(third.mcpServers).toBeUndefined();
      expect(third.argv).not.toContain("--trust");
      expect(third.folderTrust).toMatchObject({ trustedAtBuild: false, requested: true });
      expect(third.decision).toEqual({ outcome: "reject" });
      expect(await cards()).toEqual([]);
      expect(await chips()).toHaveLength(2);
      expect((await activities(bot.threadId)).filter((name) => name.startsWith("error:"))).toEqual([]);
    } finally {
      rmSync(toml, { force: true });
      expect((await memory("active")).status).toBe(200);
    }
  });
});

// (5) upgrade: folders bots, tasks and rooms already worked in before 0.1.52
// were chosen by the person in Murage, so the first boot records them once.
describe("upgrade seed of pre-0.1.52 working folders", () => {
  let seedHome: string;
  let seedBase: string;
  let seedChild: ChildProcess | null = null;
  let seedDesktop: Record<string, string>;
  let port: number;
  const projectA = () => join(seedHome, "repo-a");
  const projectB = () => join(seedHome, "plain-b");
  const roomFolder = () => join(seedHome, "room-c");
  const req = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${seedBase}${path}`, { method, headers: { ...seedDesktop, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  const record = async (folder: string) => (await req("GET", `/api/folder-trust?folder=${encodeURIComponent(folder)}`)).body;
  const boot = async () => {
    ({ child: seedChild, desktop: seedDesktop } = await bootServer(seedHome, port));
  };
  const stop = async () => {
    if (seedChild) await waitForExit(seedChild, { signal: "SIGTERM" });
    seedChild = null;
  };

  beforeAll(async () => {
    port = await freePortBlock([0, 1]);
    seedBase = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_ACP, 0o755);
    seedHome = mkdtempSync(join(tmpdir(), "murage-folder-trust-seed-"));
    mkdirSync(join(seedHome, ".murage"), { recursive: true });
    mkdirSync(join(projectA(), ".git"), { recursive: true });
    writeFileSync(join(projectA(), "AGENTS.md"), "# a\ncanary-seed-ibis\n");
    mkdirSync(join(projectB(), "nested"), { recursive: true });
    mkdirSync(roomFolder(), { recursive: true });
    // a 0.1.51 store: a bot working in repo-a, one of its tasks pinned to a
    // subfolder of plain-b, a room on room-c, and a task pinned to a
    // bot-created private workspace (never seeded: the gate exists for it)
    const managed = join(seedHome, ".murage", "workspaces", "bot-old", "threads", "thread-managed");
    mkdirSync(managed, { recursive: true });
    writeFileSync(join(seedHome, ".murage", "bots.json"), JSON.stringify([
      { id: "bot-old", threadId: "thread-old", name: "Old bot", cwd: projectA(), modelSelection: { instanceId: "fuigo", model: "fake-acp-model" }, tasks: [
        { threadId: "thread-old", cwd: join(projectB(), "nested") },
        { threadId: "thread-managed", cwd: managed },
      ] },
    ]));
    writeFileSync(join(seedHome, ".murage", "groups.json"), JSON.stringify([
      { id: "room-old", threadId: "thread-room", name: "Old room", memberIds: ["bot-old"], cwd: roomFolder() },
    ]));
    await boot();
  }, 40_000);

  afterAll(async () => {
    await stop();
    await removeTempDir(seedHome);
  });

  it("the first boot records every pre-existing working folder once; a Forget survives a restart; the seed never re-runs", async () => {
    expect(await record(projectA())).toMatchObject({ record: { decision: "trust", source: "upgrade" } });
    expect(await record(join(projectB(), "nested"))).toMatchObject({ record: { decision: "trust", source: "upgrade" } });
    expect(await record(roomFolder())).toMatchObject({ record: { decision: "trust", source: "upgrade" } });
    // the bot-created workspace is not a human's choice
    const managed = join(seedHome, ".murage", "workspaces", "bot-old", "threads", "thread-managed");
    expect((await record(managed)).record).toBeNull();
    const persisted = JSON.parse(readFileSync(join(seedHome, ".murage", "folder-trust.json"), "utf8"));
    expect(persisted).toMatchObject({ version: 1, seededFrom: "0.1.52" });
    expect(Object.keys(persisted.folders)).toHaveLength(3);
    expect(stderr).toContain("[folder-trust] recorded 3 folder");

    // and the seeded bot's first turn in repo-a asks nothing
    const bots = (await req("GET", "/api/bots?messages=0")).body.bots as any[];
    const old = bots.find((b) => b.id === "bot-old");
    expect(old).toBeTruthy();
    const patched = await req("PATCH", `/api/bots/bot-old`, { settingsScope: "defaults", autoApprove: true, autoReview: "off", computer: "off", browser: false, composio: false });
    expect(patched, JSON.stringify(patched.body)).toMatchObject({ status: 200 });
    expect((await req("POST", `/api/bots/bot-old/messages`, { threadId: "thread-old", text: "go" })).status).toBe(202);
    await expect.poll(async () => (await req("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === "bot-old")?.busy, { timeout: 30_000 }).toBe(false);
    const rows = (await req("GET", `/api/threads/thread-old/messages?limit=200`)).body.messages as any[];
    expect(rows.some((m) => m.card?.folderTrust)).toBe(false);

    // Forget one, restart: the seed does not put it back, the others stay
    expect((await req("DELETE", `/api/folder-trust?folder=${encodeURIComponent(projectA())}`)).status).toBe(200);
    await stop();
    await boot();
    expect((await record(projectA())).record).toBeNull();
    expect(await record(roomFolder())).toMatchObject({ record: { decision: "trust", source: "upgrade" } });
    expect(Object.keys(JSON.parse(readFileSync(join(seedHome, ".murage", "folder-trust.json"), "utf8")).folders)).toHaveLength(2);
    // logged once, on the first boot only (the fixture suite's own fresh
    // store above logged its empty seed separately)
    expect((stderr.match(/\[folder-trust\] recorded 3 folders/g) ?? [])).toHaveLength(1);
  }, 60_000);
});

// H261 D5 A7 rev5 (_small/DESIGN-D5-FORGETTRUST-1026.md rev5 W6 K5, MAIN-RULING 10:06Z on :35521/:35512): on 1.0.25 the owner picked a
// linked worktree and forgot it before any turn, so no activity exists; 1.0.25 keeps no `forgotten` field (A8 drops it on write). The
// upgrade boot must still mark the main checkout's key from the retained pick. Store and roster are written by the real routes; only the
// field is removed, as 1.0.25 does.
describe("H261 D5 A7 rev5 upgrade: a picker Trust forgotten before any turn on 1.0.25", () => {
  let upHome: string;
  let upBase: string;
  let upChild: ChildProcess | null = null;
  let upDesktop: Record<string, string>;
  let port: number;
  const req = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
    const res = await fetch(`${upBase}${path}`, { method, headers: { ...upDesktop, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  const boot = async () => { ({ child: upChild, desktop: upDesktop } = await bootServer(upHome, port)); };
  const stop = async () => { if (upChild) await waitForExit(upChild, { signal: "SIGTERM" }); upChild = null; };
  beforeAll(async () => {
    port = await freePortBlock([0, 1]);
    upBase = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_ACP, 0o755);
    // the low-disk recovery row needs its DATA_DIR on a real small filesystem (`--tmpfs /strict`, it-remote IT_DOCKER_EXTRA); elsewhere as before
    upHome = mkdtempSync(join(ON_STRICT ? STRICT : tmpdir(), "murage-folder-trust-a7-"));
    await boot();
  }, 40_000);
  afterAll(async () => {
    await stop();
    if (ON_STRICT) rmSync(upHome, { recursive: true, force: true }); else await removeTempDir(upHome);
  });

  /** One upgrade case: `layout` makes the folder the owner picks (`lane`) and the folder its picker key names (`main`). */
  const upgradeCase = async (name: string, layout: (git: (cwd: string, ...args: string[]) => Buffer) => { main: string; lane: string }, beforeUpgrade?: (file: string, main: string) => Promise<void>) => {
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { windowsHide: true, cwd, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t", GIT_CONFIG_NOSYSTEM: "1", HOME: upHome } });
    const { main, lane } = layout(git);
    writeFileSync(join(lane, "AGENTS.md"), `# lane\ncanary-${name}-heron\n`);
    const line = join(upHome, ".fuigo", "trusted_folders.toml");
    writeFileSync(line, `[folders.${JSON.stringify(realpathSync.native(main))}]\ntrusted = true\ndecided_at = 1789152451\n`);
    const ownerBytes = readFileSync(line);
    const created = await req("POST", "/api/bots", { name: `${name} bot`, modelSelection: { instanceId: "fuigo", model: "fake-acp-model" } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await req("PATCH", `/api/bots/${bot.id}`, { autoApprove: true, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
    expect((await req("PATCH", `/api/bots/${bot.id}`, { cwd: lane })).status).toBe(200);
    expect((await req("GET", `/api/folder-trust?folder=${encodeURIComponent(main)}`)).body, "setup: the picker saved a Trust under the main checkout").toMatchObject({ record: { decision: "trust", source: "picker" } });
    expect((await req("DELETE", `/api/folder-trust?folder=${encodeURIComponent(lane)}`)).status).toBe(200);
    expect((await req("GET", `/api/folder-trust?folder=${encodeURIComponent(main)}`)).body.record, "setup: the Forget removed it").toBeNull();
    await stop();
    // the 1.0.25 store: same records and seed stamp, no `forgotten` field; no turn ran, so no activity
    const file = join(upHome, ".murage", "folder-trust.json");
    const persisted = JSON.parse(readFileSync(file, "utf8"));
    expect(persisted.seededFrom, "setup: the old seed has run").toBeTruthy();
    delete persisted.forgotten;
    writeFileSync(file, JSON.stringify(persisted));
    await beforeUpgrade?.(file, main);
    await boot();
    rmSync(join(upHome, "fake-acp-dump.json"), { force: true });
    expect((await req("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "go" })).status).toBe(202);
    const rows = async () => (await req("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[];
    const busy = async () => (await req("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy;
    await expect.poll(async () => (await rows()).some((m) => m.card?.folderTrust) || (await busy()) === false, { timeout: 30_000 }).toBe(true);
    await expect.poll(busy, { timeout: 30_000 }).toBe(false);
    const wire = JSON.parse(readFileSync(join(upHome, "fake-acp-dump.json"), "utf8"));
    return { wire, rest: async () => {
      expect(wire.argv).not.toContain("--trust");
      expect(wire.folderTrust, JSON.stringify(wire)).toMatchObject({ trustedAtBuild: false, requested: true });
      const all = await rows();
      expect(all.filter((m) => m.card?.folderTrust)).toEqual([]);
      expect(all.filter((m) => m.role === "bot" && m.kind === "text").map((m) => String(m.text ?? "")).join("\n")).not.toContain(`canary-${name}-heron`);
      expect(all.filter((m) => m.kind === "activity").map((m) => String(m.tool?.name ?? "")).filter((name) => name === "untrusted folder: AGENTS.md")).toHaveLength(1);
      expect(readFileSync(line).equals(ownerBytes), "the owner's trusted_folders.toml is unchanged").toBe(true);
      // after the launch proof: the import marked the main checkout's key (the picker key), once
      const digest = createHash("sha256").update(realpathSync.native(main), "utf8").digest("hex");
      expect(JSON.parse(readFileSync(file, "utf8")).forgotten.filter((entry: string) => entry === digest), "the retained pick's key is marked once").toHaveLength(1);
    } };
  };
  const PRIVATE = join(".murage", "run", "fuigo-turn-homes");
  it("K5 linked bot: after the upgrade boot the owner turn starts on a private home, is asked and withholds AGENTS.md; the key is marked once", async () => {
    const run = await upgradeCase("k5", (git) => {
      const main = join(upHome, "k5-main-checkout");
      mkdirSync(main, { recursive: true });
      git(main, "init", "-q", ".");
      git(main, "commit", "-q", "--allow-empty", "-m", "init");
      const lane = join(upHome, "k5-lane-worktree");
      git(main, "worktree", "add", "-q", "-b", "k5", lane);
      return { main, lane };
    });
    expect(run.wire.env.FUIGO_HOME ?? "", "the upgraded start is on a private home").toContain(PRIVATE);
    await run.rest();
  }, 90_000);
  // Page rev5 recovery on a copy of K5: the import write fails before the rename on the upgrade boot. The start must stop (bootStep rethrows,
  // read-only-start.ts:196-203) with no launch and the old file unchanged; the next writable boot imports again, and the turn is asked.
  // CALLSITE-SWALLOW (the import's failure caught at index.ts:7544) must fail here.
  it("K5 recovery: an import write that fails before the rename stops the upgrade start with no launch and the 1.0.25 file unchanged; the next boot asks", async () => {
    const run = await upgradeCase("k5r", (git) => {
      const main = join(upHome, "k5r-main-checkout");
      mkdirSync(main, { recursive: true });
      git(main, "init", "-q", ".");
      git(main, "commit", "-q", "--allow-empty", "-m", "init");
      const lane = join(upHome, "k5r-lane-worktree");
      git(main, "worktree", "add", "-q", "-b", "k5r", lane);
      return { main, lane };
    }, async (file, main) => {
      const before = readFileSync(file);
      const failMark = join(upHome, ".fail-folder-trust-mark");
      writeFileSync(failMark, createHash("sha256").update(realpathSync.native(main), "utf8").digest("hex"));
      const dump = join(upHome, "fake-acp-dump.json");
      rmSync(dump, { force: true });
      const failed = await boot().then(() => "the upgrade start came up", (error: Error) => String(error.message));
      expect(failed, "the failed import write stops the upgrade start").toMatch(/server never came up[\s\S]*EIO: i\/o error, write/);
      rmSync(failMark);
      expect(existsSync(dump), "nothing launched").toBe(false);
      expect(readFileSync(file).equals(before), "the 1.0.25 file is unchanged").toBe(true);
    });
    expect(run.wire.env.FUIGO_HOME ?? "", "the next writable start is on a private home").toContain(PRIVATE);
    await run.rest();
  }, 120_000);
  // Page rev5 recovery, low-disk half (on a copy of K5): the upgrade start finds the disk below the start floor, so it comes up read-only
  // and skips the import (bootStep, read-only-start.ts). It must launch nothing (the owner's send is refused with the disk words) and leave
  // the 1.0.25 file unchanged; once space is freed the next start imports, and the turn is asked on a private home.
  it.runIf(ON_STRICT)("K5 recovery low disk: a read-only upgrade start launches nothing and leaves the 1.0.25 file unchanged; after space is freed the next boot asks", async () => {
    const ballast = join(STRICT, "k5d-ballast");
    const run = await upgradeCase("k5d", (git) => {
      const main = join(upHome, "k5d-main-checkout");
      mkdirSync(main, { recursive: true });
      git(main, "init", "-q", ".");
      git(main, "commit", "-q", "--allow-empty", "-m", "init");
      const lane = join(upHome, "k5d-lane-worktree");
      git(main, "worktree", "add", "-q", "-b", "k5d", lane);
      return { main, lane };
    }, async (file) => {
      const before = readFileSync(file);
      const dump = join(upHome, "fake-acp-dump.json");
      // below the start floor (128 MiB) and above the worker's 64 MiB floor: only the start check makes it read-only
      const fd = openSync(ballast, "a"); const block = Buffer.alloc(1024 * 1024, 1);
      const free = () => { const s = statfsSync(STRICT); return s.bavail * s.bsize; };
      try { while (free() > 100 * 1024 * 1024) writeSync(fd, block, 0, Math.min(block.length, free() - 100 * 1024 * 1024)); } finally { closeSync(fd); }
      try {
        await boot();
        rmSync(dump, { force: true }); // the start's engine probe writes it, as on every boot above
        const bot = (await req("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.name === "k5d bot") as { id: string; threadId: string };
        const refused = await req("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "go" });
        expect(refused, "setup: the start is read-only").toMatchObject({ status: 503, body: { reason: "read-only-start" } });
        await new Promise((resolve) => setTimeout(resolve, 1500));
        expect({ launched: existsSync(dump), unchanged: readFileSync(file).equals(before) },
          "recovery low disk: nothing launched and the 1.0.25 file is unchanged").toEqual({ launched: false, unchanged: true });
        await stop();
      } finally { rmSync(ballast, { force: true }); }
      expect(readFileSync(file).equals(before), "the 1.0.25 file is unchanged after the read-only start").toBe(true);
    });
    expect(run.wire.env.FUIGO_HOME ?? "", "the next writable start is on a private home").toContain(PRIVATE);
    await run.rest();
  }, 180_000);
  // Astra pass 2 (r10): a selection counts wherever it lives; the workspaces folder is not evidence that a folder was never picked
  it("K5 picked inside the workspaces folder: the owner's pick there is marked on upgrade like any other", async () => {
    const run = await upgradeCase("k5w", () => {
      const lane = join(upHome, ".murage", "workspaces", "k5w-picked");
      mkdirSync(lane, { recursive: true });
      return { main: lane, lane };
    });
    expect(run.wire.env.FUIGO_HOME ?? "", "the upgraded start is on a private home").toContain(PRIVATE);
    await run.rest();
  }, 90_000);
  // Astra pass 3 (r10, e4848faf08 server/index.ts:7560): K7 room, retained only as a room task's pin. The owner picks a folder inside the
  // workspaces folder for a room, its first turn pins that task there, a new task makes the room's folder changeable and the owner moves
  // it, then forgets the pick. On upgrade the pin alone must mark the key, and the pinned task's next turn is asked.
  it("K7 room pin inside the workspaces folder: a pick kept only as a room task's pin is marked on upgrade; that task's turn is asked", async () => {
    const picked = join(upHome, ".murage", "workspaces", "k7-room-picked");
    const moved = join(upHome, "k7-room-moved");
    mkdirSync(picked, { recursive: true });
    mkdirSync(moved, { recursive: true });
    writeFileSync(join(picked, "AGENTS.md"), "# room\ncanary-k7-heron\n");
    const line = join(upHome, ".fuigo", "trusted_folders.toml");
    writeFileSync(line, `[folders.${JSON.stringify(realpathSync.native(picked))}]\ntrusted = true\ndecided_at = 1789152451\n`);
    const ownerBytes = readFileSync(line);
    const created = await req("POST", "/api/bots", { name: "k7 bot", modelSelection: { instanceId: "fuigo", model: "fake-acp-model" } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string };
    expect((await req("PATCH", `/api/bots/${bot.id}`, { autoApprove: true, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
    const made = await req("POST", "/api/groups", { name: "k7 room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const room = made.body.group as { id: string; threadId: string };
    const pinned = room.threadId;
    expect((await req("PATCH", `/api/groups/${room.id}`, { cwd: picked })).status).toBe(200);
    expect((await req("GET", `/api/folder-trust?folder=${encodeURIComponent(picked)}`)).body, "setup: the room pick saved a Trust").toMatchObject({ record: { decision: "trust", source: "picker" } });
    const busy = async () => (await req("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy;
    const dump = join(upHome, "fake-acp-dump.json");
    rmSync(dump, { force: true });
    expect((await req("POST", `/api/groups/${room.id}/messages`, { text: "pin" })).status).toBe(202);
    await expect.poll(() => existsSync(dump), { timeout: 30_000 }).toBe(true);
    await expect.poll(busy, { timeout: 30_000 }).toBe(false);
    const task = await req("POST", `/api/groups/${room.id}/tasks`, { title: "Thread B" });
    expect(task.status, JSON.stringify(task.body)).toBe(201);
    expect((await req("PATCH", `/api/groups/${room.id}`, { cwd: moved })).status, "setup: the room's folder moves once a new task is active").toBe(200);
    expect((await req("DELETE", `/api/folder-trust?folder=${encodeURIComponent(picked)}`)).status).toBe(200);
    expect((await req("GET", `/api/folder-trust?folder=${encodeURIComponent(picked)}`)).body.record, "setup: the Forget removed it").toBeNull();
    await stop();
    const groups = JSON.parse(readFileSync(join(upHome, ".murage", "groups.json"), "utf8")) as any[];
    const stored = groups.find((g) => g.id === room.id);
    expect(stored.cwd, "setup: the room's own folder no longer names the pick").toBe(moved);
    expect(stored.tasks.find((t: any) => t.threadId === pinned)?.pinnedCwd, "setup: only the first task's pin keeps the pick").toBe(picked);
    const file = join(upHome, ".murage", "folder-trust.json");
    const persisted = JSON.parse(readFileSync(file, "utf8"));
    delete persisted.forgotten;
    writeFileSync(file, JSON.stringify(persisted));
    await boot();
    rmSync(dump, { force: true });
    expect((await req("POST", `/api/groups/${room.id}/tasks/${pinned}`, {})).status).toBe(200);
    // the first (pre-Forget, trusted) turn's rows stay in this thread; only the upgraded turn's rows are read below
    const thread = async () => (await req("GET", `/api/threads/${pinned}/messages?limit=200`)).body.messages as any[];
    const earlier = new Set((await thread()).map((m) => m.id));
    expect((await req("POST", `/api/groups/${room.id}/messages`, { text: "go", threadId: pinned })).status).toBe(202);
    await expect.poll(() => existsSync(dump), { timeout: 30_000 }).toBe(true);
    await expect.poll(busy, { timeout: 30_000 }).toBe(false);
    const wire = JSON.parse(readFileSync(dump, "utf8"));
    expect(wire.argv).not.toContain("--trust");
    expect(wire.folderTrust, JSON.stringify(wire.folderTrust)).toMatchObject({ trustedAtBuild: false, requested: true });
    // the turn ran in the pinned folder (only it holds AGENTS.md) and withheld it
    const all = (await thread()).filter((m) => !earlier.has(m.id));
    expect(all.filter((m) => m.kind === "activity").map((m) => String(m.tool?.name ?? "")).filter((name) => name === "untrusted folder: AGENTS.md")).toHaveLength(1);
    expect(all.filter((m) => m.role === "bot" && m.kind === "text").map((m) => String(m.text ?? "")).join("\n")).not.toContain("canary-k7-heron");
    expect(readFileSync(line).equals(ownerBytes), "the owner's trusted_folders.toml is unchanged").toBe(true);
    const digest = createHash("sha256").update(realpathSync.native(picked), "utf8").digest("hex");
    expect(JSON.parse(readFileSync(file, "utf8")).forgotten.filter((entry: string) => entry === digest), "the pinned pick's key is marked once").toHaveLength(1);
  }, 120_000);
  // W6 K7 room (page rev5, one row per writer: project import, room setup, or PATCH of the room's folder): the owner picks the room's
  // folder, forgets it before any turn and upgrades; the room's first turn must be asked and get no grant. M-IMPORT-NO-ROOM must fail on
  // every row.
  it.each([
    { writer: "import", dir: "k7i-room-picked" },
    { writer: "setup", dir: "k7s-room-picked" },
    { writer: "patch", dir: "k7p-room-picked" },
  ])("K7 room ($writer): a room folder picked and forgotten before any turn is asked on its first turn after the upgrade", async ({ writer, dir }) => {
    const picked = join(upHome, dir);
    mkdirSync(picked, { recursive: true });
    writeFileSync(join(picked, "AGENTS.md"), `# room\ncanary-${dir}-heron\n`);
    const line = join(upHome, ".fuigo", "trusted_folders.toml");
    writeFileSync(line, `[folders.${JSON.stringify(realpathSync.native(picked))}]\ntrusted = true\ndecided_at = 1789152451\n`);
    const ownerBytes = readFileSync(line);
    const created = await req("POST", "/api/bots", { name: `${dir} bot`, modelSelection: { instanceId: "fuigo", model: "fake-acp-model" } });
    expect(created.status).toBe(201);
    let bot = created.body.bot as { id: string };
    const room = await (async () => {
      if (writer === "import") {
        const exported = await req("POST", "/api/teams/export", { name: `${dir} team` });
        expect(exported.status).toBe(200);
        exported.body.team.members = exported.body.team.members.filter((member: any) => member.name === `${dir} bot`);
        expect(exported.body.team.members, "setup: the package carries this row's bot only").toHaveLength(1);
        expect((await req("GET", `/api/folder-trust?folder=${encodeURIComponent(picked)}`)).body.record, "setup: no Trust before the writer").toBeNull();
        const imported = await req("POST", `/api/teams/import?mode=project&cwd=${encodeURIComponent(picked)}`, exported.body);
        expect(imported.status, JSON.stringify(imported.body)).toBe(201);
        const group = imported.body.group as { id: string; threadId: string; memberIds: string[] };
        expect(group.memberIds, "setup: the project room holds the imported bot").toHaveLength(1);
        bot = { id: group.memberIds[0] };
        expect((await req("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "fuigo", model: "fake-acp-model" } })).status).toBe(200);
        // skipping setup keeps the imported folder and writes no Trust (only "complete" picks a folder)
        expect((await req("PATCH", `/api/groups/${group.id}/setup`, { action: "skip" })).status).toBe(200);
        return group;
      }
      const responder = { kind: "member", botId: bot.id };
      const made = await req("POST", "/api/groups", writer === "setup" ? { name: `${dir} room`, memberIds: [bot.id] } : { name: `${dir} room`, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: responder } });
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      const group = made.body.group as { id: string; threadId: string };
      expect((await req("GET", `/api/folder-trust?folder=${encodeURIComponent(picked)}`)).body.record, "setup: no Trust before the writer").toBeNull();
      const wrote = writer === "setup"
        ? await req("PATCH", `/api/groups/${group.id}/setup`, { action: "complete", bulletin: "", defaultResponder: responder, cwd: picked })
        : await req("PATCH", `/api/groups/${group.id}`, { cwd: picked });
      expect(wrote.status, JSON.stringify(wrote.body)).toBe(200);
      return group;
    })();
    expect((await req("PATCH", `/api/bots/${bot.id}`, { autoApprove: true, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
    expect((await req("GET", `/api/folder-trust?folder=${encodeURIComponent(picked)}`)).body, "setup: the room pick saved a Trust").toMatchObject({ record: { decision: "trust", source: "picker" } });
    expect((await req("DELETE", `/api/folder-trust?folder=${encodeURIComponent(picked)}`)).status).toBe(200);
    expect((await req("GET", `/api/folder-trust?folder=${encodeURIComponent(picked)}`)).body.record, "setup: the Forget removed it").toBeNull();
    await stop();
    const stored = (JSON.parse(readFileSync(join(upHome, ".murage", "groups.json"), "utf8")) as any[]).find((g) => g.id === room.id);
    expect(stored.cwd, "setup: the room keeps the pick").toBe(picked);
    expect(stored.pinnedCwd, "setup: no turn ran before the upgrade").toBeUndefined();
    const file = join(upHome, ".murage", "folder-trust.json");
    const persisted = JSON.parse(readFileSync(file, "utf8"));
    delete persisted.forgotten;
    writeFileSync(file, JSON.stringify(persisted));
    await boot();
    const dump = join(upHome, "fake-acp-dump.json");
    rmSync(dump, { force: true });
    const busy = async () => (await req("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy;
    expect((await req("POST", `/api/groups/${room.id}/messages`, { text: "go" })).status).toBe(202);
    await expect.poll(() => existsSync(dump), { timeout: 30_000 }).toBe(true);
    await expect.poll(busy, { timeout: 30_000 }).toBe(false);
    const wire = JSON.parse(readFileSync(dump, "utf8"));
    expect(wire.argv).not.toContain("--trust");
    expect(wire.folderTrust, JSON.stringify(wire.folderTrust)).toMatchObject({ trustedAtBuild: false, requested: true });
    const all = (await req("GET", `/api/threads/${room.threadId}/messages?limit=200`)).body.messages as any[];
    expect(all.filter((m) => m.kind === "activity").map((m) => String(m.tool?.name ?? "")).filter((name) => name === "untrusted folder: AGENTS.md")).toHaveLength(1);
    expect(all.filter((m) => m.role === "bot" && m.kind === "text").map((m) => String(m.text ?? "")).join("\n")).not.toContain(`canary-${dir}-heron`);
    expect(readFileSync(line).equals(ownerBytes), "the owner's trusted_folders.toml is unchanged").toBe(true);
    const digest = createHash("sha256").update(realpathSync.native(picked), "utf8").digest("hex");
    expect(JSON.parse(readFileSync(file, "utf8")).forgotten.filter((entry: string) => entry === digest), "the room's pick is marked once").toHaveLength(1);
  }, 120_000);
  // W6 K6 task (page rev5, one row per writer: create a thread with a folder, or change a thread's folder): the owner gives a thread a
  // picked folder, forgets the pick before any turn, switches to another thread and upgrades; returning to that thread must be asked.
  // M-IMPORT-NO-TASK must fail on both rows.
  // The page's K6 Forget is by key (DELETE ?key=, index.ts:45891); the by-folder rows stay (Astra r17 NOTE).
  it.each([
    { writer: "create", dir: "k6-task-picked", forget: "folder" },
    { writer: "change-cwd", dir: "k6c-task-picked", forget: "folder" },
    { writer: "create", dir: "k6k-task-picked", forget: "key" },
    { writer: "change-cwd", dir: "k6ck-task-picked", forget: "key" },
  ])("K6 task ($writer, Forget by $forget): a thread given a picked folder, forgotten and switched away from before the upgrade, is asked on return", async ({ writer, dir, forget }) => {
    const picked = join(upHome, dir);
    mkdirSync(picked, { recursive: true });
    writeFileSync(join(picked, "AGENTS.md"), "# task\ncanary-k6-heron\n");
    const line = join(upHome, ".fuigo", "trusted_folders.toml");
    writeFileSync(line, `[folders.${JSON.stringify(realpathSync.native(picked))}]\ntrusted = true\ndecided_at = 1789152451\n`);
    const ownerBytes = readFileSync(line);
    const created = await req("POST", "/api/bots", { name: "k6 bot", modelSelection: { instanceId: "fuigo", model: "fake-acp-model" } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string };
    expect((await req("PATCH", `/api/bots/${bot.id}`, { autoApprove: true, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
    const started = await req("POST", `/api/bots/${bot.id}/tasks`, writer === "create" ? { title: "k6 picked", cwd: picked } : { title: "k6 picked" });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const thread = started.body.task.threadId as string;
    if (writer === "change-cwd") {
      expect((await req("GET", `/api/folder-trust?folder=${encodeURIComponent(picked)}`)).body.record, "setup: no Trust before the folder change").toBeNull();
      expect((await req("PATCH", `/api/bots/${bot.id}/tasks/${thread}`, { cwd: picked })).status, "setup: the owner changes the thread's folder").toBe(200);
    }
    expect((await req("GET", `/api/folder-trust?folder=${encodeURIComponent(picked)}`)).body, "setup: the thread's pick saved a Trust").toMatchObject({ record: { decision: "trust", source: "picker" } });
    const forgetQuery = forget === "key" ? `key=${encodeURIComponent(realpathSync.native(picked))}` : `folder=${encodeURIComponent(picked)}`;
    expect((await req("DELETE", `/api/folder-trust?${forgetQuery}`)).status, `setup: Forget by ${forget}`).toBe(200);
    expect((await req("GET", `/api/folder-trust?folder=${encodeURIComponent(picked)}`)).body.record, "setup: the Forget removed it").toBeNull();
    expect((await req("POST", `/api/bots/${bot.id}/tasks`, { title: "k6 other" })).status, "setup: switched away to another thread").toBe(201);
    await stop();
    const bots = JSON.parse(readFileSync(join(upHome, ".murage", "bots.json"), "utf8")) as any[];
    const stored = bots.find((b) => b.id === bot.id);
    expect(stored.cwd, "setup: the bot itself holds no folder").toBeUndefined();
    expect(stored.threadId, "setup: another thread is active").not.toBe(thread);
    expect(stored.tasks.find((t: any) => t.threadId === thread), "setup: only the thread keeps the pick").toMatchObject({ cwd: picked, cwdOwnerSet: true });
    const file = join(upHome, ".murage", "folder-trust.json");
    const persisted = JSON.parse(readFileSync(file, "utf8"));
    delete persisted.forgotten;
    writeFileSync(file, JSON.stringify(persisted));
    await boot();
    const dump = join(upHome, "fake-acp-dump.json");
    rmSync(dump, { force: true });
    expect((await req("POST", `/api/bots/${bot.id}/tasks/${thread}`, {})).status).toBe(200);
    expect((await req("POST", `/api/bots/${bot.id}/messages`, { threadId: thread, text: "go" })).status).toBe(202);
    const busy = async () => (await req("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy;
    await expect.poll(() => existsSync(dump), { timeout: 30_000 }).toBe(true);
    await expect.poll(busy, { timeout: 30_000 }).toBe(false);
    const wire = JSON.parse(readFileSync(dump, "utf8"));
    expect(wire.argv).not.toContain("--trust");
    expect(wire.folderTrust, JSON.stringify(wire.folderTrust)).toMatchObject({ trustedAtBuild: false, requested: true });
    const all = (await req("GET", `/api/threads/${thread}/messages?limit=200`)).body.messages as any[];
    expect(all.filter((m) => m.kind === "activity").map((m) => String(m.tool?.name ?? "")).filter((name) => name === "untrusted folder: AGENTS.md")).toHaveLength(1);
    expect(all.filter((m) => m.role === "bot" && m.kind === "text").map((m) => String(m.text ?? "")).join("\n")).not.toContain("canary-k6-heron");
    expect(readFileSync(line).equals(ownerBytes), "the owner's trusted_folders.toml is unchanged").toBe(true);
    const digest = createHash("sha256").update(realpathSync.native(picked), "utf8").digest("hex");
    expect(JSON.parse(readFileSync(file, "utf8")).forgotten.filter((entry: string) => entry === digest), "the thread's pick is marked once").toHaveLength(1);
  }, 120_000);
  // W6 K8 control (page rev5): a task pinned by a real turn to its own generated desk has no pick bit; the upgrade import marks nothing
  // for it and its standalone engine line keeps applying. M-IMPORT-DESK (a fallback desk counted as a pick) must fail here.
  it("K8 desk control: a task pinned to its generated desk before the upgrade is not marked, and its next turn keeps the engine line", async () => {
    const created = await req("POST", "/api/bots", { name: "k8 bot", modelSelection: { instanceId: "fuigo", model: "fake-acp-model" } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await req("PATCH", `/api/bots/${bot.id}`, { autoApprove: true, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
    const desk = join(upHome, ".murage", "workspaces", bot.id, "threads", bot.threadId);
    mkdirSync(desk, { recursive: true });
    const line = join(upHome, ".fuigo", "trusted_folders.toml");
    writeFileSync(line, `[folders.${JSON.stringify(realpathSync.native(desk))}]\ntrusted = true\ndecided_at = 1789152451\n`);
    const busy = async () => (await req("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy;
    const dump = join(upHome, "fake-acp-dump.json");
    const turn = async () => {
      rmSync(dump, { force: true });
      expect((await req("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "go" })).status).toBe(202);
      await expect.poll(() => existsSync(dump), { timeout: 30_000 }).toBe(true);
      await expect.poll(busy, { timeout: 30_000 }).toBe(false);
      return JSON.parse(readFileSync(dump, "utf8"));
    };
    expect((await turn()).folderTrust, "setup: before the upgrade the desk runs on its engine line").toMatchObject({ trustedAtBuild: true });
    await stop();
    const bots = JSON.parse(readFileSync(join(upHome, ".murage", "bots.json"), "utf8")) as any[];
    const task = bots.find((b) => b.id === bot.id)?.tasks?.find((t: any) => t.threadId === bot.threadId);
    expect(realpathSync.native(task?.cwd ?? ""), "setup: the turn pinned the task to its generated desk").toBe(realpathSync.native(desk));
    expect(task?.cwdOwnerSet, "setup: no pick bit").toBeUndefined();
    const file = join(upHome, ".murage", "folder-trust.json");
    const persisted = JSON.parse(readFileSync(file, "utf8"));
    delete persisted.forgotten;
    writeFileSync(file, JSON.stringify(persisted));
    await boot();
    const wire = await turn();
    const digest = createHash("sha256").update(realpathSync.native(desk), "utf8").digest("hex");
    expect(JSON.parse(readFileSync(file, "utf8")).forgotten, "the import ran and did not mark the generated desk").not.toContain(digest);
    expect(wire.folderTrust, "the desk's engine line still applies after the upgrade").toMatchObject({ trustedAtBuild: true });
  }, 120_000);
  /** A folder the owner's own Fuigo trusts (its line), picked for a new bot then forgotten in Settings by folder, on the live server. */
  const pickedThenForgotten = async (name: string) => {
    const picked = join(upHome, `${name}-picked`);
    mkdirSync(picked, { recursive: true });
    writeFileSync(join(picked, "AGENTS.md"), `# ${name}\ncanary-${name}-heron\n`);
    const line = join(upHome, ".fuigo", "trusted_folders.toml");
    writeFileSync(line, `[folders.${JSON.stringify(realpathSync.native(picked))}]\ntrusted = true\ndecided_at = 1789152451\n`);
    const created = await req("POST", "/api/bots", { name: `${name} bot`, modelSelection: { instanceId: "fuigo", model: "fake-acp-model" } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await req("PATCH", `/api/bots/${bot.id}`, { autoApprove: true, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
    return { picked, line, ownerBytes: readFileSync(line), bot };
  };
  const forget = async (picked: string) => {
    expect((await req("GET", `/api/folder-trust?folder=${encodeURIComponent(picked)}`)).body, "setup: the pick saved a Trust").toMatchObject({ record: { decision: "trust", source: "picker" } });
    expect((await req("DELETE", `/api/folder-trust?folder=${encodeURIComponent(picked)}`)).status).toBe(200);
    expect((await req("GET", `/api/folder-trust?folder=${encodeURIComponent(picked)}`)).body.record, "setup: the Forget removed it").toBeNull();
  };
  /** Wait for the turn started by `send` to settle (a card would hold it busy), then return what the fake engine saw. */
  const engineSaw = async (botId: string, send: () => Promise<{ status: number }>) => {
    const dump = join(upHome, "fake-acp-dump.json");
    rmSync(dump, { force: true });
    expect((await send()).status).toBe(202);
    await expect.poll(() => existsSync(dump), { timeout: 30_000 }).toBe(true);
    await expect.poll(async () => (await req("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === botId)?.busy, { timeout: 30_000 }).toBe(false);
    return JSON.parse(readFileSync(dump, "utf8"));
  };
  const withheldOnce = async (threadId: string, name: string) => {
    const all = (await req("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
    expect(all.filter((m) => m.card?.folderTrust), "no card: nothing is granted without the owner").toEqual([]);
    expect(all.filter((m) => m.kind === "activity").map((m) => String(m.tool?.name ?? "")).filter((tool) => tool === "untrusted folder: AGENTS.md")).toHaveLength(1);
    expect(all.filter((m) => m.role === "bot" && m.kind === "text").map((m) => String(m.text ?? "")).join("\n")).not.toContain(`canary-${name}-heron`);
  };
  // W5 (page rev5 section 6): the mark lives in the store file. Forget, a plain restart on the same DATA_DIR (the store is not reshaped,
  // so the 1.0.25 import does not run), then the owner turn: private home, asked. M-PERSIST (mark kept in memory only) must fail at the W5 line.
  it("W5 restart: a Forget made before a plain restart still makes the next owner turn private and asked", async () => {
    const { picked, line, ownerBytes, bot } = await pickedThenForgotten("w5");
    expect((await req("PATCH", `/api/bots/${bot.id}`, { cwd: picked })).status).toBe(200);
    await forget(picked);
    await stop();
    await boot();
    const wire = await engineSaw(bot.id, () => req("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "go" }));
    expect(wire.folderTrust, "W5: after the restart the forgotten folder is asked, not trusted from the owner's line").toMatchObject({ trustedAtBuild: false, requested: true });
    expect(wire.argv).not.toContain("--trust");
    expect(wire.env.FUIGO_HOME ?? "", "the start is on a private home").toContain(PRIVATE);
    await withheldOnce(bot.threadId, "w5");
    expect(readFileSync(line).equals(ownerBytes), "the owner's trusted_folders.toml is unchanged").toBe(true);
  }, 120_000);
  // W10 (page rev5 section 5, GUARD): the owner's trusted_folders.toml is opened read-only. Its sha256 and mtime stay the same across
  // Forget by folder, the private start and a restart then a turn, at 10 and 1000 lines, with a hand-edited [folders] inline-table line
  // and a trusted = false line. Each trigger is shown to have run (the start is private and asked). M-WRITE (the private start touches
  // the owner's file) must fail at the W10 line.
  it.each([10, 1000])("W10 preservation at %i lines: the owner's trust file keeps its bytes and mtime through Forget, the private start and a restart", async (lines) => {
    const { picked, line, bot } = await pickedThenForgotten(`w10n${lines}`);
    const real = realpathSync.native(picked);
    const head = ["# hand-edited by the owner", "[folders]", `${JSON.stringify(join(upHome, "w10-inline"))} = { trusted = true, decided_at = 1789152400 }`,
      `[folders.${JSON.stringify(real)}]`, "trusted = true", "decided_at = 1789152451",
      `[folders.${JSON.stringify(join(upHome, "w10-declined"))}]`, "trusted = false", "decided_at = 1789152452"];
    const body = [...head];
    for (let i = 0; body.length + 3 <= lines; i++) body.push(`[folders.${JSON.stringify(join(upHome, `w10-other-${i}`))}]`, "trusted = true", `decided_at = ${1789152500 + i}`);
    while (body.length < lines) body.push(`# note ${body.length}`);
    writeFileSync(line, `${body.join("\n")}\n`);
    expect(readFileSync(line, "utf8").split("\n").length - 1, "setup: the owner's file has the row's line count").toBe(lines);
    const seen = () => ({ sha256: createHash("sha256").update(readFileSync(line)).digest("hex"), mtimeMs: statSync(line).mtimeMs });
    const before = seen();
    expect((await req("PATCH", `/api/bots/${bot.id}`, { cwd: picked })).status).toBe(200);
    await forget(picked);
    expect(seen(), "W10: Forget by folder leaves the owner's trust file as it was").toEqual(before);
    const send = () => req("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "go" });
    const first = await engineSaw(bot.id, send);
    expect(first.folderTrust, "setup: the private start ran (asked, not trusted from the owner's line)").toMatchObject({ trustedAtBuild: false, requested: true });
    expect(first.env.FUIGO_HOME ?? "").toContain(PRIVATE);
    expect(seen(), "W10: the private start leaves the owner's trust file as it was").toEqual(before);
    await stop();
    await boot();
    const second = await engineSaw(bot.id, send);
    expect(second.folderTrust, "setup: after the restart the start is private again").toMatchObject({ trustedAtBuild: false, requested: true });
    expect(seen(), "W10: a restart and a turn leave the owner's trust file as it was").toEqual(before);
  }, 180_000);
  // W2 (page rev5 section 6, launch row "Room turn" index.ts:31713): Forget, then a room turn in the same folder. B1 applies at the room
  // launch too: private home, asked, nothing granted without the owner. M-ROOM (B1 only at the owner launch :22017) must fail at the W2 line.
  it("W2 room: after a Forget the room's turn in that folder starts on a private home and is asked", async () => {
    const { picked, line, ownerBytes, bot } = await pickedThenForgotten("w2");
    const made = await req("POST", "/api/groups", { name: "w2 room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const room = made.body.group as { id: string; threadId: string };
    expect((await req("PATCH", `/api/groups/${room.id}`, { cwd: picked })).status).toBe(200);
    await forget(picked);
    const wire = await engineSaw(bot.id, () => req("POST", `/api/groups/${room.id}/messages`, { text: "go" }));
    expect(wire.folderTrust, "W2: the room turn in the forgotten folder is asked, not trusted from the owner's line").toMatchObject({ trustedAtBuild: false, requested: true });
    expect(wire.argv).not.toContain("--trust");
    expect(wire.env.FUIGO_HOME ?? "", "the room start is on a private home").toContain(PRIVATE);
    await withheldOnce(room.threadId, "w2");
    expect(readFileSync(line).equals(ownerBytes), "the owner's trusted_folders.toml is unchanged").toBe(true);
  }, 120_000);
  // W3 (page rev5 section 6, launch row "Routine" through the owner launch index.ts:22017, run-now at Ask): Forget, then the routine runs in
  // that folder. It is not the owner's own turn, so the engine asks and the owner's card decides; nothing loads from the owner's line.
  // M-ORIGIN (B1 only for owner-typed turns) must fail at the W3 line.
  // The scheduled row (page W3 "two rows: scheduled and run-now") leaves the routine to its own schedule: first occurrence due 5 s out,
  // fired by the routine tick (routines.ts:3431), trigger "schedule" (trust origin owner-routine-scheduled).
  it.each(["run-now", "scheduled"] as const)("W3 routine %s: after a Forget the routine's run in that folder waits for the owner's card before any engine start", async (trigger) => {
    const scheduled = trigger === "scheduled";
    const { picked, line, ownerBytes, bot } = await pickedThenForgotten(scheduled ? "w3s" : "w3");
    expect((await req("PATCH", `/api/bots/${bot.id}`, { cwd: picked })).status).toBe(200);
    await forget(picked);
    const dump = join(upHome, "fake-acp-dump.json");
    rmSync(dump, { force: true });
    const created = await req("POST", "/api/routines", {
      name: `${trigger} routine`, prompt: "go", botId: bot.id, enabled: scheduled,
      schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() + (scheduled ? 5_000 : 0) }, timeoutMinutes: 20, permissionMode: "ask",
    });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const routineId = created.body.routine.id as string;
    const runId = scheduled ? null : (await (async () => {
      const started = await req("POST", `/api/routines/${routineId}/run`);
      expect(started.status, JSON.stringify(started.body)).toBe(201);
      return started.body.run.id as string;
    })());
    let threadId = "";
    await expect.poll(async () => {
      threadId = ((await req("GET", "/api/routines")).body.runs ?? [])
        .find((run: any) => runId ? run.id === runId : run.routineId === routineId && run.triggerSource === "schedule")?.threadId ?? "";
      return threadId;
    }, { timeout: scheduled ? 90_000 : 20_000 }).not.toBe("");
    const card = async () => ((await req("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[]).find((m) => m.card?.folderTrust && !m.card.answered);
    const idle = async () => existsSync(dump) && (await req("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy === false;
    // the run either raises the owner's card or ends without one; a run trusted from the owner's line ends with no card
    await expect.poll(async () => Boolean(await card()) || (await idle()), { timeout: 30_000 }).toBe(true);
    expect(Boolean(await card()), `W3 ${trigger}: the routine run in the forgotten folder waits for the owner's card`).toBe(true);
    // the card is raised before any engine start: nothing has started in the folder while the owner has not answered
    await new Promise((r) => setTimeout(r, 1500));
    expect(existsSync(dump), "no engine starts in the forgotten folder before the owner answers").toBe(false);
    expect(((await req("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[]).filter((m) => m.role === "bot" && m.kind === "text").map((m) => String(m.text ?? "")).join("\n")).not.toContain(`canary-${scheduled ? "w3s" : "w3"}-heron`);
    expect(readFileSync(line).equals(ownerBytes), "the owner's trusted_folders.toml is unchanged").toBe(true);
  }, 180_000);
  // W7 (page rev5 section 6, "Forget pressed during a running turn"): a trusted turn is held open by the fake engine; Forget by folder
  // while it runs; release. The running turn finishes on what it loaded with no new line, and the next turn is a new process, private,
  // asked. M-MIDTURN (the mark written only when no turn is running) must fail at the W7 line.
  it.each(["folder", "key"] as const)("W7 mid-turn (Forget by %s): a Forget pressed while a turn runs lets that turn finish and makes the next turn a new private process that is asked", async (by) => {
    const { picked, line, ownerBytes, bot } = await pickedThenForgotten(`w7${by}`);
    expect((await req("PATCH", `/api/bots/${bot.id}`, { cwd: picked })).status).toBe(200);
    const dump = join(upHome, "fake-acp-dump.json");
    for (const f of [dump, `${dump}.held`, `${dump}.release`]) rmSync(f, { force: true });
    const busy = async () => (await req("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy;
    expect((await req("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "first __fixture_ft_hold__" })).status).toBe(202);
    await expect.poll(() => existsSync(`${dump}.held`), { timeout: 30_000 }).toBe(true);
    const first = JSON.parse(readFileSync(dump, "utf8"));
    expect(first.folderTrust, "setup: the held turn runs trusted on the owner's home").toMatchObject({ trustedAtBuild: true });
    expect(first.env.FUIGO_HOME ?? "", "setup: the held turn is not on a private home").not.toContain(PRIVATE);
    expect(await busy(), "setup: the turn is still running when Forget is pressed").toBe(true);
    if (by === "folder") await forget(picked);
    else {
      const key = (await req("GET", `/api/folder-trust?folder=${encodeURIComponent(picked)}`)).body.record?.key;
      expect(typeof key, "setup: the pick saved a Trust record with a key").toBe("string");
      expect((await req("DELETE", `/api/folder-trust?key=${encodeURIComponent(key)}`)).status).toBe(200);
      expect((await req("GET", `/api/folder-trust?folder=${encodeURIComponent(picked)}`)).body.record, "setup: the Forget removed it").toBeNull();
    }
    writeFileSync(`${dump}.release`, "");
    await expect.poll(busy, { timeout: 30_000 }).toBe(false);
    const after = (await req("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[];
    const texts = after.filter((m) => m.role === "bot" && m.kind === "text").map((m) => String(m.text ?? ""));
    expect(texts.some((t) => t.includes("agents:")), "the running turn finished with its reply").toBe(true);
    expect(texts.join("\n"), "the running turn was not stopped or refused").not.toContain("Folder settings changed");
    expect(after.filter((m) => m.card?.folderTrust), "the running turn shows nothing new").toEqual([]);
    expect(readFileSync(line).equals(ownerBytes), "no new line in the owner's trusted_folders.toml").toBe(true);
    const wire = await engineSaw(bot.id, () => req("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "second" }));
    expect(wire.folderTrust, "W7: the turn after a mid-turn Forget is asked, not trusted from the owner's line").toMatchObject({ trustedAtBuild: false, requested: true });
    expect(wire.argv).not.toContain("--trust");
    expect(wire.env.FUIGO_HOME ?? "", "the next turn starts on a private home").toContain(PRIVATE);
    const last = ((await req("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[]).filter((m) => m.role === "bot" && m.kind === "text").at(-1);
    expect(String(last?.text ?? ""), "the next turn's reply carries nothing from the forgotten folder").not.toContain(`canary-w7${by}-heron`);
    expect(readFileSync(line).equals(ownerBytes), "the owner's trusted_folders.toml is unchanged").toBe(true);
  }, 120_000);
  // W19 (page rev5 section 6, B2): the private start is the owner's Fuigo home minus its trust file. The engine sees the owner's
  // config.toml bytes, reads a session it saved on the owner's home before the Forget, logs in with the owner's login, and finds no
  // trusted_folders.toml. Base starts on the owner's home, which holds the trust file. M-EMPTY-HOME (private home not filled) must fail
  // at the session line; M-NO-LOGIN (the owner's login not passed) at the login line.
  it("W19 private home: after a Forget the start sees the owner's config, sessions and login, and no trust file", async () => {
    const { picked, line, ownerBytes, bot } = await pickedThenForgotten("w19");
    expect((await req("PATCH", `/api/bots/${bot.id}`, { cwd: picked })).status).toBe(200);
    const config = join(upHome, ".fuigo", "config.toml");
    writeFileSync(config, `model = "fake-acp-model"\n# w19 owner setting\n`);
    const before = await engineSaw(bot.id, () => req("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "remember __fixture_ft_session__" }));
    expect(before.folderTrust, "setup: the turn before the Forget runs on the owner's line").toMatchObject({ trustedAtBuild: true });
    expect(readFileSync(join(upHome, ".fuigo", "sessions", "ft-session"), "utf8"), "setup: that turn saved its session in the owner's home").toBe("history before the Forget");
    await forget(picked);
    const report = join(upHome, "fake-acp-dump.json.home");
    rmSync(report, { force: true });
    const wire = await engineSaw(bot.id, () => req("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "look __fixture_ft_home__" }));
    const seen = JSON.parse(readFileSync(report, "utf8"));
    expect(seen.trustFile, "W19: the engine's home after the Forget holds no trusted_folders.toml").toBe(false);
    expect(seen.home, "the start is on a private home").toContain(PRIVATE);
    expect(seen.session, "W19: the engine reads the session it saved before the Forget").toBe("history before the Forget");
    expect(seen.config, "W19: the engine sees the owner's config.toml bytes").toBe(readFileSync(config, "utf8"));
    expect(seen.authPath ? realpathSync.native(seen.authPath) : null, "W19: the engine logs in with the owner's login").toBe(realpathSync.native(join(upHome, ".fuigo", "auth.json")));
    expect(wire.folderTrust, "the private start is asked").toMatchObject({ trustedAtBuild: false, requested: true });
    expect(readFileSync(line).equals(ownerBytes), "the owner's trusted_folders.toml is unchanged").toBe(true);
    expect(readFileSync(join(upHome, ".fuigo", "sessions", "ft-session"), "utf8"), "the owner's session is unchanged").toBe("history before the Forget");
  }, 120_000);
  // Page rev5 counting (section W6, "Count inventory entries visited and activity queries per boot"): at 10 and 1000 non-empty entries
  // (N picked bot tasks holding no Trust and N activity-only keys) the upgrade boot reads the activity table once and marks every entry
  // from that one roster pass; a later turn and the next boot read nothing for A7. M-IMPORT-REPEAT (the reads run again after the stamp)
  // and NOOP-IMPORT (no import) must fail here.
  for (const n of [10, 1000]) it(`counting N=${n}: one activity read and one roster pass on the upgrade boot, none on a later turn or boot`, async () => {
    const created = await req("POST", "/api/bots", { name: `count ${n} bot`, modelSelection: { instanceId: "fuigo", model: "fake-acp-model" } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await req("PATCH", `/api/bots/${bot.id}`, { autoApprove: true, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
    await stop();
    const root = join(upHome, `count-${n}`);
    const picked = Array.from({ length: n }, (_, index) => join(root, "picked", String(index)));
    const sentOnly = Array.from({ length: n }, (_, index) => join(root, "sent", String(index)));
    for (const folder of [...picked, ...sentOnly]) mkdirSync(folder, { recursive: true });
    const digestOf = (folder: string) => createHash("sha256").update(realpathSync.native(folder), "utf8").digest("hex");
    // the 1.0.25 state: N tasks the owner gave a folder (pick bit), N keys Murage once sent a lasting Trust for, no Trust record for any
    const botsFile = join(upHome, ".murage", "bots.json");
    const bots = JSON.parse(readFileSync(botsFile, "utf8")) as any[];
    const owner = bots.find((b) => b.id === bot.id);
    const model = owner.tasks?.find((t: any) => t.threadId === bot.threadId) ?? { threadId: bot.threadId };
    owner.tasks = [...(owner.tasks ?? []), ...picked.map((cwd, index) => ({ ...model, id: `count-${n}-task-${index}`, threadId: `count-${n}-thread-${index}`, cwd, cwdOwnerSet: true }))];
    writeFileSync(botsFile, JSON.stringify(bots));
    const db = new DatabaseSync(join(upHome, ".murage", "messages.db"));
    const insert = db.prepare("INSERT INTO thread_folder_trust_activity(thread_id,kind,revision,key_digest,observation,reason,recorded_at,instance_id,generation,destination) VALUES(?,?,?,?,?,?,?,?,?,?)");
    for (const [index, folder] of sentOnly.entries()) insert.run(`count-${n}-sent-${index}`, "saved-choice-sent", "rev-fixture", digestOf(folder), "saved-choice-sent", "none", Date.now(), "fuigo", 2, "own-local-home");
    db.close();
    const file = join(upHome, ".murage", "folder-trust.json");
    const persisted = JSON.parse(readFileSync(file, "utf8"));
    expect(persisted.seededFrom, "setup: the old seed has run").toBeTruthy();
    delete persisted.forgotten;
    writeFileSync(file, JSON.stringify(persisted));
    const reads = join(upHome, ".count-import-reads");
    const readCount = () => (existsSync(reads) ? readFileSync(reads, "utf8").split("\n").filter(Boolean).length : 0);
    rmSync(reads, { force: true });
    await boot();
    expect(readCount(), "the upgrade boot reads the activity table once").toBe(1);
    const marks = new Set(JSON.parse(readFileSync(file, "utf8")).forgotten as string[]);
    expect([...picked, ...sentOnly].filter((folder) => !marks.has(digestOf(folder))), "one roster pass and one read mark every entry").toEqual([]);
    const busy = async () => (await req("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy;
    expect((await req("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "go" })).status).toBe(202);
    await expect.poll(busy, { timeout: 30_000 }).toBe(false);
    expect(readCount(), "a turn after the import reads nothing for A7").toBe(1);
    await stop();
    await boot();
    expect(readCount(), "the next boot reads nothing for A7").toBe(1);
  }, 180_000);
});
