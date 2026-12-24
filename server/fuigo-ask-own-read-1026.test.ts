import { fixtureDisplayedResponse, fixtureDisplayRequest } from "./testing/display-http-fixture.ts";
import { fakeEngineServerArgs } from "./testing/fake-engine-server.ts";
// 1.0.26 ledger H35 (Sean 10-26, 1.0.7 approval): a Fuigo bot at Ask answers a look-only request on its own files without a card.
// Fuigo hands every Read to Murage (fuigo-policy.ts FUIGO_POLICY_ASK); the owner-turn fact is computed in index.ts (ownFileRead) and
// answered in auto-approve.ts (own-files). The same read outside its own files still shows the card, so this is no skip-all.
// Same server-spawn pattern as folder-trust-chip-persists-1026.test.ts; only the engine is faked (fake-acp-cli, fuigo-script).
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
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
let output = "";

const request = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  body = fixtureDisplayRequest(join(home, ".murage/messages.db"), path, body);
  const res = await fetch(`${base}${path}`, { method, headers: { ...desktopHeaders, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, body: fixtureDisplayedResponse(join(home, ".murage/messages.db"), await res.json().catch(() => null)) };
};
// permission cards only (a new bot's intake question is a card too, with no request behind it)
const cards = async (threadId: string) => ((await request("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[]).filter((m) => m.card?.requestId);
const answers = (log: string) => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean) : []).map((line) => JSON.parse(line)) as Array<{ id: number; result: any; error: any }>;
// one scripted read of `path` (kind read, the path in locations and rawInput), then the prompt's result once Murage answered it
// the bot id is known only once the server made it, so each row's engine reads its script from a file the test writes first
const readScript = (path: string) => JSON.stringify([
  { at: 50, request: { id: 9351, method: "session/request_permission", params: {
    toolCall: { toolCallId: "look-1", kind: "read", title: `Read ${path}`, locations: [{ path }], rawInput: { path } },
    options: [{ optionId: "allow-once", kind: "allow_once" }, { optionId: "reject", kind: "reject_once" }] } } },
  { after: 9351, at: 0, result: { stopReason: "end_turn" } },
]);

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

describe("1.0.26 H35: a Fuigo bot at Ask answers a look-only request on its own files with no card", () => {
  beforeAll(async () => {
    port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_ACP, 0o755);
    home = realpathSync(mkdtempSync(join(tmpdir(), "murage-fuigo-ask-read-")));
    mkdirSync(join(home, ".murage"), { recursive: true });
    mkdirSync(join(home, ".fuigo"), { recursive: true });
    writeFileSync(join(home, ".fuigo", "auth.json"), "{}");
    mkdirSync(join(home, "elsewhere"), { recursive: true });
    writeFileSync(join(home, "elsewhere", "notes.md"), "not the bot's\n");
    const engine = (row: string) => ({ driver: "fuigoAgent", config: { cli: FAKE_ACP, fullAuto: false },
      environment: { FAKE_ACP_MODE: "fuigo-script", FAKE_ACP_MCP_READY: "1", FAKE_ACP_SCRIPT_FILE: join(home, `${row}.script.json`), FAKE_ACP_SCRIPT_LOG: join(home, `${row}.answers.log`) } });
    writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({
      defaultModel: { instanceId: "own", model: "fake-acp-model" },
      instances: { own: engine("own"), elsewhere: engine("elsewhere"), hook: engine("hook"), computer: { driver: "boxAgent" } },
    }));
    await boot();
    expect((await request("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
  }, 40_000);

  afterAll(async () => {
    if (child) await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  const askBot = async (name: string, instanceId: string) => {
    const created = await request("POST", "/api/bots", { name, modelSelection: { instanceId, model: "fake-acp-model" } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    // Ask: no Auto, no review, nothing else that could answer for it
    expect((await request("PATCH", `/api/bots/${bot.id}`, { autoApprove: false, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
    return bot;
  };
  const turn = async (bot: { id: string; threadId: string }, row: string, path: string) => {
    writeFileSync(join(home, `${row}.script.json`), readScript(path));
    const sent = await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "look" });
    expect(sent, JSON.stringify(sent.body)).toMatchObject({ status: 202 });
    // a card holds the turn busy, so wait for either and look at what it did
    await expect.poll(async () => (await cards(bot.threadId)).length > 0 || answers(join(home, `${row}.answers.log`)).length > 0, { timeout: 30_000 }).toBe(true);
  };

  const ownFile = (id: string) => {
    const soul = join(home, ".murage", "workspaces", id, "SOUL.md");
    if (!existsSync(soul)) { mkdirSync(dirname(soul), { recursive: true }); writeFileSync(soul, "be kind\n"); }
    return soul;
  };

  it("its own SOUL.md: Murage answers allow, and no card is shown", async () => {
    const bot = await askBot("Own reads", "own");
    const soul = ownFile(bot.id);
    await turn(bot, "own", soul);
    const shown = await cards(bot.threadId);
    expect(shown, `a look-only read of its own file at Ask shows no card ${JSON.stringify(shown.map((m) => m.card))}`).toEqual([]);
    expect(answers(join(home, "own.answers.log")).map((a) => a.result?.outcome), output.slice(-600)).toEqual([{ outcome: "selected", optionId: "allow-once" }]);
    // the rule that answered is the own-files one (auto-approve.ts ownFilesRead), not some broader read allowance
    const activity = ((await request("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages as any[]).filter((m) => m.kind === "activity").map((m) => m.tool);
    expect(activity, JSON.stringify(activity)).toContainEqual({ name: "Read its own files", ok: true });
  }, 60_000);

  it("control: the same read of a file outside its own still shows the card at Ask", async () => {
    const bot = await askBot("Elsewhere reads", "elsewhere");
    await turn(bot, "elsewhere", join(home, "elsewhere", "notes.md"));
    const shown = (await cards(bot.threadId)).filter((m) => !m.card.answered);
    // the card is the scripted read itself, not some other ask
    expect(shown.map((m) => ({ tool: m.card.tool, path: m.card.identityFrame?.rawInput?.path })), JSON.stringify(shown.map((m) => m.card))).toEqual([{ tool: "read", path: join(home, "elsewhere", "notes.md") }]);
    expect(answers(join(home, "elsewhere.answers.log"))).toEqual([]);
  }, 60_000);

  it("control: a webhook reading that bot's own file still needs permission", async () => {
    const bot = await askBot("Inbound reads", "hook");
    const path = ownFile(bot.id);
    writeFileSync(join(home, "hook.script.json"), readScript(path));
    const hook = await request("POST", "/api/webhooks", { name: "Inbound", prompt: "look", botId: bot.id, runOn: "ember" });
    expect(hook.status).toBe(201);
    const delivery = await fetch(hook.body.credential.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ event: "ping" }) });
    expect(delivery.status).toBe(202);
    const { runId } = await delivery.json() as { runId: string };
    const log = join(home, "hook.answers.log");
    let shown: any[] = [];
    await expect.poll(async () => {
      const run = (await request("GET", "/api/routines")).body.runs.find((r: any) => r.id === runId);
      if (run?.threadId) shown = await cards(run.threadId);
      return shown.length > 0 || answers(log).length > 0;
    }, { timeout: 30_000 }).toBe(true);
    expect(shown.map(m => m.card.identityFrame?.rawInput?.path)).toEqual([path]);
    expect(answers(log)).toEqual([]);
  }, 60_000);
});
