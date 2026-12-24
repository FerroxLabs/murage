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
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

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
const stored = () => (JSON.parse(readFileSync(join(home, ".murage", "folder-trust.json"), "utf8")).folders ?? {}) as Record<string, any>;

async function boot(): Promise<void> {
  const proc = spawn(process.execPath, fakeEngineServerArgs(join(SERVER_DIR, "index.ts")), {
    windowsHide: true,
    cwd: join(SERVER_DIR, ".."),
    env: {
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      HOME: home, USERPROFILE: home, MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1),
      MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1", MURAGE_MODEL_PROVIDER_CONNECTIONS: "", MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "", MURAGE_ACP_POOL: "1", NODE_ENV: "test",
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
    const engine = (version: string) => ({ driver: "fuigoAgent", config: { cli: FAKE_ACP, fullAuto: false },
      environment: { FAKE_ACP_MODE: "folder-trust", FAKE_ACP_TRUST_V: "2", FAKE_ACP_MCP_READY: "1", FAKE_ACP_TRUST_LOG: trustLog,
        FAKE_ACP_VERSION: version, FAKE_ACP_TRUST_FORCE_REQUEST: "1", FAKE_ACP_TRUST_KINDS: "skills" } });
    writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({
      defaultModel: { instanceId: "fuigo", model: "fake-acp-model" },
      instances: {
        fuigo: engine("1.0.37"),
        current: engine("1.0.38"),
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
