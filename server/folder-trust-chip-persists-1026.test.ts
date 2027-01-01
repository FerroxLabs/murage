import { fixtureDisplayedResponse, fixtureDisplayRequest } from "./testing/display-http-fixture.ts";
import { fakeEngineServerArgs } from "./testing/fake-engine-server.ts";
// 1.0.26 reported bug: the owner's own turn shows "Folder not trusted: .agents/skills, .claude/skills left out" with
// "Trust this folder" (FolderTrustRow -> POST /api/folder-trust), and after the click every next turn shows it again. The POST
// stored a Trust without the consent the card stamps, and a generation 2 reply reads only a consent-2 Trust (folder-trust-index.ts),
// so the click was never read. One click holds per folder and bot, on the next turn and after a restart. MAIN :19488: (a) an old
// "Don't trust" on another folder does not hold the Trust back; (b) at No limits on a picked folder the stored Trust answers; the
// restart leg runs with the engine's own trust file gone, so only Murage's record can carry it.
// Same server-spawn pattern as folder-trust-v2-api.test.ts; only the engine is faked (fake-acp-cli, FAKE_ACP_TRUST_V=2).
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished } from "vitest";

import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { FUIGO_SIGN_IN_SENTENCES } from "../shared/fuigo-sign-in.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");

let base: string;
let desktopHeaders: Record<string, string>;
let child: ChildProcess | undefined;
let home: string;
let port: number;
let trustLog: string;
let output = "";
const rows: Array<{ bot: { id: string; threadId: string }; folder: string }> = [];

const request = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  body = fixtureDisplayRequest(join(home, ".murage/messages.db"), path, body);
  const res = await fetch(`${base}${path}`, { method, headers: { ...desktopHeaders, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: fixtureDisplayedResponse(join(home, ".murage/messages.db"), await res.json().catch(() => null)) };
};
const messages = async (threadId: string) => (await request("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const openCard = async (threadId: string) => (await messages(threadId)).filter((m) => m.card?.folderTrust && !m.card.answered).at(-1);
const withheldChips = async (threadId: string) => (await messages(threadId)).filter((m) => m.kind === "activity" && String(m.tool?.name ?? "").startsWith("untrusted folder:")).length;
const trustEvents = () => (existsSync(trustLog) ? readFileSync(trustLog, "utf8").split("\n").filter(Boolean) : []).map((line) => JSON.parse(line)) as Array<{ event: string; pid: number; key?: string; skills?: string[]; raw?: string; params?: any }>;
/** Every line any engine was sent. */
const engineInput = () => (existsSync(join(home, "engine-in.log")) ? readFileSync(join(home, "engine-in.log"), "utf8") : "");
const stored = () => (JSON.parse(readFileSync(join(home, ".murage", "folder-trust.json"), "utf8")).folders ?? {}) as Record<string, any>;

// The real server's own reads inside a folder wait while the test holds it (the file hold-folder names it), as on a slow drive.
const HOLD_READS = `import fs from "node:fs"; import { join } from "node:path";
const hold = join(process.env.HOME, "hold-folder"), seen = join(process.env.HOME, "held-reads");
for (const op of ["stat", "lstat", "readdir", "readFile", "access"]) {
  const real = fs.promises[op];
  fs.promises[op] = async (path, ...rest) => {
    const held = () => { try { return String(path).startsWith(fs.readFileSync(hold, "utf8")); } catch { return false; } };
    if (held()) { fs.appendFileSync(seen, "x"); while (held()) await new Promise(r => setTimeout(r, 20)); }
    return real.call(fs.promises, path, ...rest);
  };
}`;
const holdFolder = (folder: string) => { rmSync(join(home, "held-reads"), { force: true }); writeFileSync(join(home, "hold-folder"), folder); };
const releaseFolder = () => rmSync(join(home, "hold-folder"), { force: true });
const folderIsRead = () => expect.poll(() => existsSync(join(home, "held-reads")), { timeout: 30_000 }).toBe(true);

async function boot(): Promise<void> {
  const proc = spawn(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(HOLD_READS)}`, ...fakeEngineServerArgs(join(SERVER_DIR, "index.ts"))], {
    windowsHide: true,
    cwd: join(SERVER_DIR, ".."),
    env: {
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      HOME: home, USERPROFILE: home, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1),
      MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1", MURAGE_MODEL_PROVIDER_CONNECTIONS: "", MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "", MURAGE_ACP_POOL: "1", MURAGE_MEMCORE: "1", NODE_ENV: "test",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stderr!.on("data", (c) => (output += c));
  proc.stdout!.on("data", (c) => (output += c));
  child = proc;
  const deadline = Date.now() + 20_000;
  for (;;) {
    try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
    if (Date.now() > deadline) throw new Error(`server never came up. output:\n${output}`);
    await new Promise((r) => setTimeout(r, 150));
  }
  const proof = (await fetch(`${base}/api/desktop-secret`).then((r) => r.json())) as { secret: string };
  desktopHeaders = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}

async function raise(bot: { id: string }, targetLevel: string, flags: object) {
  const seen = (await request("POST", `/api/bots/${bot.id}/permissions/refresh`, { scope: "open", targetLevel })).body;
  const saved = await request("PATCH", `/api/bots/${bot.id}`, { settingsScope: "defaults", previewId: seen.previewId, ifRev: seen.botRev, ...flags });
  expect(saved.status).toBe(200);
  return request("POST", `/api/bots/${bot.id}/permissions/refresh`, { scope: "open", rosterId: seen.rosterId, targetLevel: seen.targetLevel, afterRev: saved.body.bot?.permissionRev ?? saved.body.permissionRev });
}

const skillsFolder = (name: string) => {
  const folder = join(home, name);
  for (const dir of [".agents/skills/pin", ".claude/skills/pin"]) {
    mkdirSync(join(folder, dir), { recursive: true });
    writeFileSync(join(folder, dir, "SKILL.md"), "---\nname: pin\ndescription: fixture\n---\n" + dir);
  }
  writeFileSync(join(folder, "AGENTS.md"), `marker-${name}\n`);
  return folder;
};
const results = () => trustEvents().filter((entry) => entry.event === "reply").map((entry) => JSON.parse(entry.raw!).result);
// each reply paired with the request its own process made just before it (log order, so a reused pid cannot borrow another folder's ask)
const resultsFor = (folder: string) => {
  const asked = new Map<number, string>(), out: any[] = [];
  for (const entry of trustEvents()) {
    if (entry.event === "request") asked.set(entry.pid, entry.params?.workspace);
    else if (entry.event === "reply" && asked.get(entry.pid) === folder) out.push(JSON.parse(entry.raw!).result);
  }
  return out;
};
const repliedFor = (folder: string, count: number) => expect.poll(() => resultsFor(folder).length, { timeout: 30_000 }).toBeGreaterThanOrEqual(count);

async function turn(bot: { id: string; threadId: string }, text: string): Promise<void> {
  const sent = await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text });
  expect(sent, JSON.stringify(sent.body)).toMatchObject({ status: 202 });
  // a card holds the turn busy, so wait for either and look at what it did
  await expect.poll(async () => Boolean(await openCard(bot.threadId))
    || (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy === false, { timeout: 30_000 }).toBe(true);
}

describe("1.0.26 Trust this folder on the left-out notice is remembered (owner turn, generation 2)", () => {
  beforeAll(async () => {
    port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_ACP, 0o755);
    home = realpathSync(mkdtempSync(join(tmpdir(), "murage-folder-trust-chip-")));
    trustLog = join(home, "trust.log");
    mkdirSync(join(home, ".murage"), { recursive: true });
    mkdirSync(join(home, ".fuigo"), { recursive: true });
    writeFileSync(join(home, ".fuigo", "auth.json"), "{}");
    // the reported Mac's state: one old "Don't trust" on another folder (MAIN :19488 a: it blocks only its own folder)
    const oldNo = join(home, "old-declined");
    mkdirSync(oldNo, { recursive: true });
    writeFileSync(join(home, ".murage", "folder-trust.json"), JSON.stringify({ version: 1, folders: {
      [oldNo]: { decision: "reject", decidedAt: Date.now(), source: "card", folder: oldNo, consent: 2 } } }));
    const engine = (version: string, extra: Record<string, string> = {}) => ({ driver: "fuigoAgent", config: { cli: FAKE_ACP, fullAuto: false },
      environment: { FAKE_ACP_MODE: "folder-trust", FAKE_ACP_TRUST_V: "2", FAKE_ACP_MCP_READY: "1", FAKE_ACP_TRUST_LOG: trustLog, FAKE_ACP_RAW_IN_LOG: join(home, "engine-in.log"),
        FAKE_ACP_VERSION: version, FAKE_ACP_TRUST_FORCE_REQUEST: "1", FAKE_ACP_TRUST_KINDS: "skills", ...extra } });
    writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({
      defaultModel: { instanceId: "fuigo", model: "fake-acp-model" },
      instances: {"fuigo-own-models": engine("1.0.38", { FAKE_ACP_SESSION_MODELS: "flux-auto,chatgpt/own-gateway,xai/own-provider" }), 
        fuigo: engine("1.0.37"),
        current: engine("1.0.38"),
        working: { ...engine("1.0.37"), environment: { ...engine("1.0.37").environment, FAKE_ACP_MODE: "cancel-ack" } },
        computer: { driver: "boxAgent" },
      },
    }));
    await boot();
    expect((await request("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
  }, 40_000);

  afterAll(async () => {
    if (child) await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it("one click: the next turn grants access to skills without another notice or card", async () => {
    const created = await request("POST", "/api/bots", { name: "Skills bot", modelSelection: { instanceId: "fuigo", model: "fake-acp-model" } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await request("PATCH", `/api/bots/${bot.id}`, { autoApprove: false, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
    const folder = skillsFolder("project-with-skills");
    expect((await request("PATCH", `/api/bots/${bot.id}`, { cwd: folder })).status).toBe(200);

    // turn 1: left out, one notice, no card (the reported state)
    await turn(bot, "first");
    expect(await openCard(bot.threadId)).toBeUndefined();
    expect(await withheldChips(bot.threadId)).toBe(1);
    expect(JSON.stringify(await messages(bot.threadId))).toContain("agents: withheld");

    expect(trustEvents().find(e => e.event === "start" && e.key === folder)?.skills).toEqual([]);

    // the notice's "Trust this folder" (FolderTrustRow)
    const clicked = await request("POST", "/api/folder-trust", { bot: bot.id, thread: bot.threadId });
    expect(clicked.status, JSON.stringify(clicked.body)).toBe(200);
    // the restart row reruns this bot whatever the next turn shows, so its own assertion is reached on any build
    rows.push({ bot, folder });

    // turn 2: no new notice, no card, lasting consent
    const repliesBefore = results().length;
    await turn(bot, "second");
    expect(await openCard(bot.threadId)).toBeUndefined();
    expect(await withheldChips(bot.threadId), "the click is remembered on the next turn").toBe(1);
    // the lasting grant a card's Trust sends
    expect(results().slice(repliesBefore)).toEqual([{ outcome: "trust", scope: "configAndCommands" }]);
    // what the click stored: the card's own consent-2 Trust, the one record Settings lists with a Forget
    expect(stored()[folder]).toMatchObject({ decision: "trust", source: "card", consent: 2 });
  }, 120_000);

  it("(b) No limits on a picked folder: the stored Trust answers there too", async () => {
    const created = await request("POST", "/api/bots", { name: "No limits bot", modelSelection: { instanceId: "fuigo", model: "fake-acp-model" } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await request("PATCH", `/api/bots/${bot.id}`, { autoApprove: false, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
    expect((await request("POST", "/api/no-limits/terms", { acknowledgeNoLimits: true })).status).toBe(200);
    expect((await raise(bot, "no-limits", { fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
    const folder = skillsFolder("no-limits-with-skills");
    expect((await request("PATCH", `/api/bots/${bot.id}`, { cwd: folder })).status).toBe(200);

    // turn 1: a picked folder on an engine that takes no process-only grant is left out (MAIN G2), one notice
    await turn(bot, "first");
    await repliedFor(folder, 1);
    expect(resultsFor(folder)).toEqual([{ outcome: "reject" }]);
    expect(await withheldChips(bot.threadId)).toBe(1);

    const clicked = await request("POST", "/api/folder-trust", { bot: bot.id, thread: bot.threadId });
    expect(clicked.status, JSON.stringify(clicked.body)).toBe(200);
    rows.push({ bot, folder });

    await turn(bot, "second");
    await repliedFor(folder, 2);
    expect(resultsFor(folder).slice(1), "at No limits the stored Trust answers").toEqual([{ outcome: "trust", scope: "configAndCommands" }]);
    expect(stored()[folder]).toMatchObject({ decision: "trust", source: "card", consent: 2 });
    expect(await withheldChips(bot.threadId), "at No limits the click is remembered on the next turn").toBe(1);
  }, 120_000);

  // restart with the engine's own trust file gone: only Murage's record may carry it. One test per row, so each row reaches its own
  // assertion whatever the other shows (ASTRA :19709). No limits first: an Ask turn's lasting grant rewrites the engine's own file, and
  // an automatic launch that meets a changed file fails closed once (the upstream index fence, unrelated to Murage's record)
  const afterRestart = async ({ bot, folder }: { bot: { id: string; threadId: string }; folder: string }) => {
    const before = resultsFor(folder).length;
    await turn(bot, "after restart");
    await repliedFor(folder, before + 1);
    expect(await openCard(bot.threadId)).toBeUndefined();
    return resultsFor(folder).slice(before);
  };
  const remembered = async ({ bot, folder }: { bot: { id: string; threadId: string }; folder: string }) => {
    expect(await withheldChips(bot.threadId), "the click is remembered after a restart").toBe(1);
    expect(stored()[folder]).toMatchObject({ decision: "trust", source: "card", consent: 2 });
    // what the trust reply answered: the engine's own ask for the folder's skills, after the restart
    expect(trustEvents().filter((e) => e.event === "request" && e.params?.workspace === folder).at(-1)?.params?.configKinds).toEqual(["skills"]);
  };

  it("restart, No limits row: Murage's record answers with the engine's own trust file gone", async () => {
    expect(rows).toHaveLength(2);
    await waitForExit(child!, { signal: "SIGTERM" });
    child = undefined;
    rmSync(join(home, ".fuigo", "trusted_folders.toml"), { force: true });
    await boot();
    const row = rows[1];
    // the engine asked again (its own file is gone), and Murage's record answered
    expect(await afterRestart(row), "after a restart Murage's record answers at No limits").toEqual([{ outcome: "trust", scope: "configAndCommands" }]);
    await remembered(row);
  }, 120_000);

  it("restart, Ask row: Murage's record answers with the engine's own trust file gone", async () => {
    // the No limits row rebooted the server; its result does not gate this row
    expect(child).toBeDefined();
    expect(existsSync(join(home, ".fuigo", "trusted_folders.toml")) ? readFileSync(join(home, ".fuigo", "trusted_folders.toml"), "utf8") : "").not.toContain(rows[0].folder);
    const row = rows[0];
    expect(await afterRestart(row), "after a restart Murage's record answers at Ask").toEqual([{ outcome: "trust", scope: "configAndCommands" }]);
    await remembered(row);
  }, 120_000);

  it("the next cold session reads both skill files after the Ask grant", async () => {
    const { bot, folder } = rows[0];
    await waitForExit(child!, { signal: "SIGTERM" });
    child = undefined;
    await boot();
    const before = trustEvents().length;
    await turn(bot, "reopen");
    const start = trustEvents().slice(before).find(e => e.event === "start" && e.key === folder);
    expect(start?.skills).toEqual([".agents/skills/pin", ".claude/skills/pin"]);
    expect(await openCard(bot.threadId)).toBeUndefined();
    expect(await withheldChips(bot.threadId)).toBe(1);
  }, 120_000);

  it("(b) Fuigo 1.0.38 at No limits honors explicit consent on an unpicked desk without a process duration", async () => {
    const created = await request("POST", "/api/bots", { name: "Desk", modelSelection: { instanceId: "current", model: "fake-acp-model" } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await request("POST", "/api/no-limits/terms", { acknowledgeNoLimits: true })).status).toBe(200);
    expect((await raise(bot, "no-limits", { fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
    const folder = skillsFolder(join(".murage", "workspaces", bot.id, "threads", bot.threadId));
    await turn(bot, "without consent");
    expect(resultsFor(folder)).toEqual([{ outcome: "reject" }]);
    expect(stored()[folder]).toBeUndefined();
    expect((await request("POST", "/api/folder-trust", { bot: bot.id, thread: bot.threadId })).status).toBe(200);
    await turn(bot, "with consent");
    expect(resultsFor(folder).slice(1)).toEqual([{ outcome: "trust", scope: "configAndCommands" }]);
    expect(await openCard(bot.threadId)).toBeUndefined();
    expect(await withheldChips(bot.threadId)).toBe(1);
  }, 120_000);

  const savedFolder = async (name: string, unlimited: boolean) => {
    const created = await request("POST", "/api/bots", { name, modelSelection: { instanceId: "fuigo", model: "fake-acp-model" } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    expect((await request("PATCH", `/api/bots/${bot.id}`, { autoApprove: false, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
    if (unlimited) {
      expect((await request("POST", "/api/no-limits/terms", { acknowledgeNoLimits: true })).status).toBe(200);
      expect((await raise(bot, "no-limits", { fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
    }
    const folder = skillsFolder(name);
    expect((await request("PATCH", `/api/bots/${bot.id}`, { cwd: folder })).status).toBe(200);
    expect((await request("POST", "/api/folder-trust", { bot: bot.id, thread: bot.threadId })).status).toBe(200);
    return { bot, folder };
  };

  it("No limits reports saved consent in both Settings and the conversation", async () => {
    const { bot, folder } = await savedFolder("Reported", true);
    await turn(bot, "use the saved choice");
    const status = await request("GET", `/api/folder-trust?bot=${bot.id}&thread=${bot.threadId}`);
    const notices = (await messages(bot.threadId)).filter(m => m.kind === "activity").map(m => m.tool?.name)
      .filter(name => /^(trust chosen:|folder process choice sent:|untrusted folder:)/.test(name));
    expect({ kind: status.body.lastObserved?.kind, notices }).toEqual({ kind: "saved-choice-sent", notices: [expect.stringMatching(/^trust chosen:/)] });
    expect(resultsFor(folder)).toEqual([{ outcome: "trust", scope: "configAndCommands" }]);
  }, 60_000);

  const chosenLines = async (bot: { threadId: string }) => (await messages(bot.threadId)).filter(m => m.kind === "activity" && m.tool?.name?.startsWith("trust chosen:")).length;
  it.each([["No limits", true], ["Ask", false]] as const)("%s: the Trust line is told in the first reply after the press only, and the record stays", async (level, unlimited) => {
    const { bot, folder } = await savedFolder(`Told-once-${level.replace(" ", "-")}`, unlimited);
    const observed = async () => (await request("GET", `/api/folder-trust?bot=${bot.id}&thread=${bot.threadId}`)).body.lastObserved;
    await turn(bot, "first after the press");
    expect(await chosenLines(bot)).toBe(1);
    const first = await observed();
    rmSync(join(home, ".fuigo", "trusted_folders.toml"), { force: true }); // the engine asks again, as after an update
    await turn(bot, "second");
    expect(resultsFor(folder), "both turns got the saved Trust").toHaveLength(2);
    expect(await chosenLines(bot), "the second reply does not repeat it").toBe(1);
    const second = await observed();
    expect(second.kind).toBe("saved-choice-sent");
    expect(second.recordedAt, "the second hand-over is still recorded").toBeGreaterThan(first.recordedAt);
    // a new press on the same folder is a new choice
    expect((await request("POST", "/api/folder-trust", { bot: bot.id, thread: bot.threadId })).status).toBe(200);
    rmSync(join(home, ".fuigo", "trusted_folders.toml"), { force: true });
    await turn(bot, "after a new press");
    expect(await chosenLines(bot)).toBe(2);
  }, 120_000);

  it("a ChatGPT sign-in model inside Fuigo is refused before the message is accepted at No limits, and only there", async () => {
    const make = async (name: string) => (await request("POST", "/api/bots", { name, modelSelection: { instanceId: "fuigo", model: "chatgpt/fixture" } })).body.bot as { id: string; threadId: string };
    const send = (bot: { id: string; threadId: string }, text = "keep these words") => request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId: `${text.replaceAll(" ", "-")}-${bot.id}` });
    const words = async (bot: { threadId: string }) => (await messages(bot.threadId)).filter(m => m.role === "user").length;
    const unlimited = await make("Sign-in, no limits");
    expect((await request("POST", "/api/no-limits/terms", { acknowledgeNoLimits: true })).status).toBe(200);
    expect((await raise(unlimited, "no-limits", { fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
    expect(await send(unlimited)).toMatchObject({ status: 409, body: { error: "Fuigo's own ChatGPT sign-in doesn't work here yet. Choose Codex, a GPT model under Flux Router, or a ChatGPT plan model." } });
    expect(await words(unlimited), "nothing was accepted, so the words stay in the box").toBe(0);
    const ask = await make("Sign-in, below No limits");
    expect((await request("PATCH", `/api/bots/${ask.id}`, { autoApprove: false, autoReview: "off" })).status).toBe(200);
    expect((await send(ask)).status, "below No limits Fuigo runs on the owner's own home, where the model works").toBe(202);
    await expect.poll(async () => (await request("PATCH", `/api/bots/${ask.id}/tasks/${ask.threadId}`, { fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true, acknowledgeLocalAuto: true })).status, { timeout: 30_000 }).toBe(200);
    expect((await send(ask, "a new message")).status, "this conversation is at No limits now").toBe(409);
    expect((await send(ask)).status, "a retry of the accepted message gets its own answer, never a refusal").toBe(202);
    expect(await words(ask)).toBe(1);
  }, 60_000);

  it("the owner's own gateway model may be named chatgpt/... or xai/...: a No limits message for it is sent, and only a real sign-in is refused", async () => {
    const config = join(home, ".fuigo", "config.toml");
    writeFileSync(config, [
      '[model."chatgpt/own-gateway"]', 'model = "chatgpt/own-gateway"', 'base_url = "http://127.0.0.1:9/v1"', 'env_key = "OWN_GATEWAY_KEY"',
      '[model_providers.desk]', 'base_url = "http://127.0.0.1:9/v1"', '[model."xai/own-provider"]', 'model = "xai/own-provider"', 'model_provider = "desk"',
      '[model."chatgpt/only-renamed"]', 'name = "My name for it"',
      '[auth_provider.plan]', 'subscription = "chatgpt"', '[model.pinned-by-hand]', 'model = "gpt"', 'base_url = "https://chatgpt.com/backend-api/codex"', 'auth_provider = "plan"', "",
    ].join("\n"));
    try {
      expect((await request("POST", "/api/no-limits/terms", { acknowledgeNoLimits: true })).status).toBe(200);
      const results: Record<string, number> = {}, threads: Record<string, string> = {};
      for (const model of ["chatgpt/own-gateway", "xai/own-provider", "chatgpt/only-renamed", "pinned-by-hand"]) {
        const bot = (await request("POST", "/api/bots", { name: `Alias ${model}`, modelSelection: { instanceId: "fuigo-own-models", model } })).body.bot as { id: string; threadId: string };
        expect((await raise(bot, "no-limits", { fullAccess: true, acknowledgeFullAccess: true, noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
        threads[model] = bot.threadId;
        results[model] = (await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: `for ${model}`, sendId: `alias-${bot.id}` })).status;
      }
      expect(results).toEqual({ "chatgpt/own-gateway": 202, "xai/own-provider": 202, "chatgpt/only-renamed": 409, "pinned-by-hand": 202 });
      // the driver lets the owner's own models through too
      for (const model of ["chatgpt/own-gateway", "xai/own-provider"]) await expect.poll(engineInput, { timeout: 30_000 }).toContain(`for ${model}`);
      // a sign-in's model under another name: the driver says why, and Fuigo is sent nothing
      await expect.poll(async () => (await messages(threads["pinned-by-hand"]!)).some(m => String(m.tool?.name).includes(FUIGO_SIGN_IN_SENTENCES.chatgpt)), { timeout: 30_000 }).toBe(true);
      expect(engineInput()).not.toContain("for pinned-by-hand");
    } finally { rmSync(config, { force: true }); }
  }, 120_000);

  it.each([["ChatGPT", "chatgpt/fixture", "chatgpt"], ["xAI", "xai/fixture", "xai"]] as const)("Ask, after Forget of the folder's Trust: a message for a %s sign-in model is accepted, its turn is refused with the sentence, and it can be sent again once the folder is trusted", async (name, model, key) => {
    const { bot, folder } = await savedFolder(`Forgotten-${name}`, false);
    expect((await request("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "fuigo", model } })).status).toBe(200);
    const kept = `keep these words for ${name}`;
    const send = (text: string) => request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId: `${text.replaceAll(" ", "-")}-${bot.id}` });
    const words = async () => (await messages(bot.threadId)).filter(m => m.role === "user").map(m => m.text);
    const refusals = async () => (await messages(bot.threadId)).filter(m => m.kind === "activity" && String(m.tool?.name).includes(FUIGO_SIGN_IN_SENTENCES[key])).length;
    const idle = () => expect.poll(async () => (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy, { timeout: 30_000 }).toBe(false);
    expect((await send("while trusted")).status, "a trusted folder runs on the owner's own Fuigo home, where the model works").toBe(202);
    await idle();
    expect(await refusals()).toBe(0);
    expect((await request("DELETE", `/api/folder-trust?bot=${bot.id}&folder=${encodeURIComponent(folder)}`)).status).toBe(200);
    expect(await send(kept), "accepted without a question first, as in 1.0.26").toMatchObject({ status: 202 });
    await expect.poll(refusals, { timeout: 30_000 }).toBe(1);
    await idle();
    expect(await words(), "the message stands in the chat, above its refusal").toEqual(["while trusted", kept]);
    expect(engineInput(), "nothing was sent to the engine").not.toContain(kept);
    expect((await send(kept)).status, "a retry of the accepted message gets its own answer").toBe(202);
    // the card's Retry (ChatView regenerate): the same line again
    expect((await request("POST", "/api/folder-trust", { bot: bot.id, thread: bot.threadId })).status).toBe(200);
    const line = (await messages(bot.threadId)).filter(m => m.role === "user").at(-1);
    expect((await request("POST", `/api/bots/${bot.id}/messages/${line.id}/edit`, { threadId: bot.threadId, text: line.text })).status).toBe(202);
    await expect.poll(engineInput, { timeout: 30_000 }).toContain(kept);
    await idle();
    expect(await refusals(), "the folder is trusted again, so the model works").toBe(1);
    expect(await words(), "the line and the same line sent again").toEqual(["while trusted", kept, kept]);
  }, 60_000);

  describe("a sign-in message whose folder is slow to answer is accepted at once, and is an accepted message from then on", () => {
    const signedIn = async (name: string, instanceId = "fuigo") => {
      const made = await savedFolder(name, false);
      expect((await request("PATCH", `/api/bots/${made.bot.id}`, { modelSelection: { instanceId, model: "chatgpt/fixture" } })).status).toBe(200);
      return made;
    };
    const send = (bot: { id: string; threadId: string }, text: string, more: object = {}) => request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId: `${text.replaceAll(" ", "-")}-${bot.id}`, ...more });
    const words = async (bot: { threadId: string }) => (await messages(bot.threadId)).filter(m => m.role === "user").map(m => m.text);
    const busy = async (bot: { id: string }) => (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy;
    const kept = (text: string) => {
      const db = new DatabaseSync(join(home, ".murage", "messages.db"), { readOnly: true });
      try { return db.prepare("SELECT status, stopped FROM owner_sends WHERE text=?").all(text).map(row => ({ ...row })); } finally { db.close(); }
    };
    // accepted while the folder's answer is still held back; undefined: the answer waited for the folder
    const atOnce = (sent: Promise<{ status: number; body: any }>) => Promise.race([sent, new Promise<undefined>(r => setTimeout(() => r(undefined), 10_000))]);
    const stop = (bot: { id: string; threadId: string }) => request("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId, queueIds: [] });
    const running = async (name: string) => {
      const made = await signedIn(name, "working");
      expect((await send(made.bot, "the running turn")).status).toBe(202);
      await expect.poll(() => busy(made.bot), { timeout: 30_000 }).toBe(true);
      await new Promise(r => setTimeout(r, 1_500)); // its own folder reads are over
      return made;
    };
    afterEach(releaseFolder);

    it("Stop while its turn is prepared: no engine gets it, and the next message runs", async () => {
      const { bot, folder } = await signedIn("Slow-stop");
      holdFolder(folder);
      expect(await atOnce(send(bot, "stopped while prepared"))).toMatchObject({ status: 202 });
      await folderIsRead();
      expect((await stop(bot)).status).toBe(200);
      releaseFolder();
      await expect.poll(() => busy(bot), { timeout: 30_000 }).toBe(false);
      expect((await send(bot, "sent after the Stop")).status).toBe(202);
      await expect.poll(engineInput, { timeout: 30_000 }).toContain("sent after the Stop");
      expect(await words(bot)).toEqual(["stopped while prepared", "sent after the Stop"]);
      expect(trustEvents().filter(e => e.event === "start" && e.key === folder), "only the second message started an engine").toHaveLength(1);
    }, 60_000);

    it("Stop while it waits behind a running turn: it is the waiting message the Stop takes out", async () => {
      const { bot, folder } = await running("Slow-stop-waiting");
      holdFolder(folder);
      expect(await atOnce(send(bot, "waiting at the Stop", { noSteer: true }))).toMatchObject({ status: 202, body: { queued: true } });
      expect((await stop(bot)).status).toBe(200);
      releaseFolder();
      await expect.poll(() => busy(bot), { timeout: 30_000 }).toBe(false);
      expect(kept("waiting at the Stop")).toEqual([{ status: "refused", stopped: 1 }]);
      expect(engineInput()).not.toContain("waiting at the Stop");
    }, 60_000);

    it.each([
      ...["direct", "restart", "room", "project", "legacy"].map(kind => ({
        kind, phrase: `silver harbour ${kind}`, text: `waiting ${kind} for silver harbour ${kind}`,
      })),
      { kind: "room-1", phrase: "482731", text: '{"account":482731}' },
      { kind: "room-2", phrase: "482732", text: '{"details":[{"account":482732}]}' },
      { kind: "room-3", phrase: "482733", text: '{"482733":"current"}' },
      { kind: "room-4", phrase: "482734", text: '{"account":"\\u003482734"}' },
      { kind: "room-5", phrase: "482735", text: '{"account":482735,"alias":"\\u003482735"}' },
      { kind: "room-6", phrase: '"confirmed":true', text: '{"confirmed":true}' },
      { kind: "room-7", phrase: "2048-03-26", text: '{"date":"2048-03-26"}' },
      { kind: "room-8", phrase: "482736", text: "[".repeat(8000) + '"\\u003482736"' + "]".repeat(8000) },
      { kind: "room-9", phrase: "Orrowfen", text: 'Use this: {"note":"Check\\nOrrowfen"}' },
      { kind: "room-10", phrase: "Orrowdale", text: '{"note":"Check\\nOrrowdale",}' },
    ])("Forget keeps a waiting message out of the $kind chat when the first turn stops", async ({ kind, phrase, text }) => {
      const { bot, folder } = await signedIn(`Waiting-${kind}`, "working");
      if (kind === "legacy") {
        expect((await request("PATCH", "/api/config", { features: { roomsQueue: false } })).status).toBe(200);
        onTestFinished(async () => { expect((await request("PATCH", "/api/config", { features: { roomsQueue: true } })).status).toBe(200); });
      }
      const group = kind.startsWith("room") || kind === "legacy" ? (await request("POST", "/api/groups", { name: "Waiting room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).body.group
        : kind === "project" ? (await request("POST", "/api/projects", { clientId: "waiting-project", purpose: "Plan the trip", mode: "chat", members: [bot.id], leadBotId: bot.id })).body.group : undefined;
      expect(Boolean(group)).toBe(kind !== "direct" && kind !== "restart");
      const threadId = group ? group.threadId : bot.threadId;
      const path = group ? `/api/groups/${group.id}` : `/api/bots/${bot.id}`;
      const say = (text: string, sendId: string, more = {}) => request("POST", path + "/messages", { threadId, text, sendId, ...more });
      const next = `next question ${kind}`;
      expect((await say(`first question ${kind}`, `first-${bot.id}`)).status).toBe(202);
      if (!group) await expect.poll(() => busy(bot), { timeout: 30_000 }).toBe(true);
      // Send just after busy, before the first direct turn has its owner dispatch mark.
      await new Promise(r => setTimeout(r, 1));
      if (!group) holdFolder(folder);
      const queued = await say(text, `waiting-${bot.id}`, group ? {} : { noSteer: true });
      expect(queued).toMatchObject({ status: 202, body: { queued: true } });
      expect(JSON.stringify(await messages(threadId))).not.toContain(phrase);
      if (group) await expect.poll(engineInput, { timeout: 30_000 }).toContain(`first question ${kind}`);
      const forgot = await request("POST", "/api/memory/action", { action: "notes-forget", phrase, idempotencyKey: `${Date.now()}-waiting-${kind}` });
      expect(forgot.status, JSON.stringify(forgot.body)).toBe(200);
      expect({ stored: forgot.body.stored, pending: forgot.body.pending }, kind).toMatchObject({ stored: true });
      releaseFolder();
      if (kind === "restart") {
        await waitForExit(child!, { signal: "SIGTERM" });
        await boot();
      }
      expect(JSON.stringify(await messages(threadId))).not.toContain(phrase);
      const interrupt = () => request("POST", path + "/interrupt", group ? { threadId } : { threadId, queueIds: [] });
      expect((await interrupt()).status).toBe(200);
      const pending = (await request("GET", "/api/bots?messages=0")).body.pendingSends[threadId];
      const chip = pending?.find((item: any) => item.queueId === queued.body.queueId);
      expect(chip).toMatchObject({ state: "refused", noticeDetail: "forgotten" });
      expect(chip.text).not.toContain(text);
      expect(chip.text).not.toContain("\\u0034");
      expect(JSON.stringify(pending)).not.toContain(phrase);
      const retry = await say(chip.text, chip.sendId, { resend: true, actionId: `retry-${bot.id}`, stopGen: chip.stopGen });
      expect(retry).toMatchObject(group ? { status: 409, body: { code: "forget_held" } }
        : { status: 202, body: { existing: true, ok: false, receipt: { state: "refused" } } });
      expect((await say(next, `next-${bot.id}`)).status).toBe(202);
      await expect.poll(engineInput, { timeout: 30_000 }).toContain(next);
      expect((await interrupt()).status).toBe(200);
      expect(engineInput()).not.toContain(phrase);
      const exported = await fetch(`${base}/api/threads/${threadId}/export?format=json`, { headers: desktopHeaders });
      expect(exported.status).toBe(200);
      const transcript = await exported.text();
      expect(transcript).toContain(next);
      expect(JSON.stringify([await messages(threadId), transcript, retry.body])).not.toContain(phrase);
    }, 60_000);

    it("Settings reports an incomplete Forget when a waiting message cannot be rewritten", async () => {
      const { bot } = await running("Waiting-write");
      const phrase = "silver sailboat";
      expect(await send(bot, phrase, { noSteer: true })).toMatchObject({ status: 202, body: { queued: true } });
      const db = new DatabaseSync(join(home, ".murage", "messages.db"));
      const body = { action: "notes-forget", phrase, idempotencyKey: `${Date.now()}-waiting-write` };
      const forget = () => request("POST", "/api/memory/action", body);
      try {
        db.exec("CREATE TRIGGER refuse_waiting_write BEFORE UPDATE OF text ON owner_sends WHEN OLD.text='silver sailboat' BEGIN SELECT RAISE(ABORT,'write refused'); END");
        const failed = await forget();
        expect(failed.body).toMatchObject({ stored: false, done: false });
        expect(kept(phrase)).toEqual([{ status: "queued", stopped: 0 }]);
      } finally {
        db.exec("DROP TRIGGER IF EXISTS refuse_waiting_write");
        db.close();
      }
      const retried = await forget();
      expect(retried.body.stored).toBe(true);
      expect(kept(phrase)).toEqual([]);
      expect((await stop(bot)).status).toBe(200);
    }, 60_000);

    it("a Settings Forget of its words while it waits behind a running turn: the words are gone, the message is held and no engine gets it", async () => {
      const { bot, folder } = await running("Slow-forget");
      holdFolder(folder);
      expect(await atOnce(send(bot, "about the violet harbour", { noSteer: true }))).toMatchObject({ status: 202, body: { queued: true } });
      const forgot = await request("POST", "/api/memory/action", { action: "notes-forget", phrase: "violet harbour", idempotencyKey: `${Date.now()}-slow-forget` });
      expect(forgot.status, JSON.stringify(forgot.body)).toBe(200);
      expect(kept("about the violet harbour"), "the stored words were forgotten").toEqual([]);
      expect(kept("about the [forgotten]"), "what is left is held").toEqual([{ status: "refused", stopped: 1 }]);
      releaseFolder();
      expect((await stop(bot)).status).toBe(200);
      await expect.poll(() => busy(bot), { timeout: 30_000 }).toBe(false);
      expect((await send(bot, "sent after the Forget")).status).toBe(202);
      await expect.poll(engineInput, { timeout: 30_000 }).toContain("sent after the Forget");
      expect(engineInput()).not.toContain("violet harbour");
      expect(JSON.stringify(await messages(bot.threadId))).not.toContain("violet harbour");
      expect((await stop(bot)).status).toBe(200);
    }, 60_000);

    it.each(["conversation", "bot"])("deleting the %s while its turn is prepared asks for a Stop first, and after it no words stay behind and no engine gets them", async what => {
      const { bot, folder } = await signedIn(`Slow-${what}-deleted`);
      const text = `words for a deleted ${what}`;
      const remove = () => request("DELETE", what === "bot" ? `/api/bots/${bot.id}` : `/api/bots/${bot.id}/tasks/${bot.threadId}`);
      holdFolder(folder);
      expect(await atOnce(send(bot, text))).toMatchObject({ status: 202 });
      await folderIsRead();
      expect((await remove()).status, "the accepted message counts as work under way").toBe(409);
      expect((await stop(bot)).status).toBe(200);
      releaseFolder();
      await expect.poll(async () => (await remove()).status, { timeout: 30_000 }).toBe(200);
      expect((await send(bot, "to what is gone")).status).toBe(404);
      expect(kept(text)).toEqual([]);
      expect(engineInput()).not.toContain(text);
    }, 60_000);

    it("a second message is accepted after the first", async () => {
      const { bot, folder } = await signedIn("Slow-order");
      holdFolder(folder);
      expect(await atOnce(send(bot, "sent first"))).toMatchObject({ status: 202 });
      expect(await atOnce(send(bot, "sent second"))).toMatchObject({ status: 202 });
      releaseFolder();
      await expect.poll(() => words(bot), { timeout: 30_000 }).toEqual(["sent first", "sent second"]);
      await expect.poll(() => busy(bot), { timeout: 30_000 }).toBe(false);
    }, 60_000);
  });

  it("Ask with exact saved consent withholds folder MCP and allows the same folder without MCP", async () => {
    const { bot, folder } = await savedFolder("Restricted", false);
    const native = join(home, ".fuigo", "trusted_folders.toml");
    const engineStore = () => existsSync(native) ? readFileSync(native, "utf8") : "";
    const before = engineStore();
    writeFileSync(join(folder, ".mcp.json"), "{}");
    await turn(bot, "with MCP");
    expect(await openCard(bot.threadId)).toBeUndefined();
    expect(resultsFor(folder)).toEqual([{ outcome: "reject" }]);
    expect(engineStore()).toBe(before);
    rmSync(join(folder, ".mcp.json"));
    await turn(bot, "without MCP");
    expect(resultsFor(folder).slice(1)).toEqual([{ outcome: "trust", scope: "configAndCommands" }]);
  }, 60_000);
});
