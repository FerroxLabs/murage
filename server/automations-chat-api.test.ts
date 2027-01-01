// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SL-J (item 17) over real HTTP: a bot proposes a webhook from chat through
// the agents tool route, the owner confirms it on the same card as a routine
// through both /respond routes (desktop and the paired phone), and Undo puts
// back what a change replaced. A routine or webhook run, a channel message
// and a turn for someone else can never propose one. The room case is in
// index-3.test.ts.
//
// HEADLESS ONLY: the data directory is a throwaway temp HOME, the port comes
// from the fixture band clear of the live app's 8799, Telegram is the fetch
// fixture in testing/telegram-fetch-preload.mjs and every engine is a fake.
// Fixture consumer owner: c4-misc-a2; mount observer owner: tri3-g2; native relay owner: c3-drivers.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { bootOnOwnPorts } from "./testing/own-ports.ts";
import { withTurnSecrets } from "./testing/fixture-dump.ts";
import { redactSecretsInText } from "./redact.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { pairedProfileHeaders } from "../companion/src/routes.ts";
import { fixtureDisplayReply, fixtureMessageEvidence } from "./testing/display-fixture.ts";
import { readRoutinesWithRuns } from "./routine-runs-journal.ts";
import { LEDGER_REFUSAL_LINE } from "./ledger-refusal.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const IDLE_LOAD_PRELOAD = pathToFileURL(join(SERVER_DIR, "testing", "idle-load-preload.mjs")).href;
const MOUNT_PRELOAD = pathToFileURL(join(SERVER_DIR, "testing", "mount-evidence-preload.mjs")).href;
const TELEGRAM_PRELOAD = pathToFileURL(join(SERVER_DIR, "testing", "telegram-fetch-preload.mjs")).href;
// M301 protects complete UUIDs even when their digits match the financial scan.
const BOT_ID = "ee1730c4-43a1-4598-ab9c-66518587e23c";
const THREAD_ID = "937d2e55-22f9-4e8d-be08-3034909abeaf";
const BOT_IDS_PRELOAD = "data:text/javascript," + encodeURIComponent(`
  import { readFileSync, unlinkSync } from "node:fs";
  import { join } from "node:path";
  const fixture = join(process.env.HOME, "next-bot-ids.json");
  const randomUUID = crypto.randomUUID.bind(crypto);
  let ids = [];
  crypto.randomUUID = () => {
    if (!new Error().stack?.includes("at Store.createBot ")) return randomUUID();
    if (!ids.length) {
      try { ids = JSON.parse(readFileSync(fixture, "utf8")); }
      catch (error) { if (error.code === "ENOENT") return randomUUID(); throw error; }
      unlinkSync(fixture);
    }
    return ids.shift() ?? randomUUID();
  };
`);
const TELEGRAM_OWNER = 777;
const TELEGRAM_TOKEN = "123:abcdefghijklmnopqrstuvwxyz123456";
/** The launch credential shared by the harness and its companion (the paired phone). */
const COMPANION_TOKEN = "c".repeat(64);
// A paired profile can see the card. Only the owner's device can approve it.
const profile = pairedProfileHeaders("POST", "/respond", COMPANION_TOKEN);
const pairedPhone = { ...profile, "x-murage-companion": "1", "x-murage-companion-token": COMPANION_TOKEN };
const REFUSED = "Routines and webhooks can only be set up in the owner's own conversation with this bot, not from a routine or webhook run, a channel message, a room or a conversation for someone else.";

let base: string;
let port: number;
let desktopHeaders: Record<string, string>;
let child: ChildProcess;
let home: string;
let holderDump: string;
let finishGateDir: string;
let telegramDir: string;
let stderr = "";

const request = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> => {
  // MAIN RULING INT-CONFLICT-DEFAULT a62419d6d5 / 3ad2b8f428: submit the displayed opaque action; durable assertions retain the original request identity.
  if (method === "POST" && path.endsWith("/respond")) body = fixtureDisplayReply(join(home, ".murage", "messages.db"), body);
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let responseBody: any;
  try { responseBody = JSON.parse(text); } catch { responseBody = text; }
  return { status: res.status, body: responseBody };
};
const api = (method: string, path: string, body?: unknown) => request(method, path, body);
const desktopApi = (method: string, path: string, body?: unknown) => request(method, path, body, desktopHeaders);
const phoneApi = (method: string, path: string, body?: unknown) => request(method, path, body, pairedPhone);
const botState = async (botId: string) => (await desktopApi("GET", "/api/bots?messages=0")).body.bots.find((bot: any) => bot.id === botId);
const taskState = async (botId: string, threadId: string) => (await botState(botId)).tasks.find((task: any) => task.threadId === threadId);
// MAIN RULING INT-CONFLICT-DEFAULT a62419d6d5 / 3ad2b8f428: evidence comes only from actual displayed row ids; the helper separately proves native ids are absent from HTTP.
const threadMessages = async (threadId: string) => fixtureMessageEvidence(join(home, ".murage", "messages.db"), (await desktopApi("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages ?? []);
const cardFor = async (threadId: string, requestId: string) => (await threadMessages(threadId)).find((m) => m.card?.requestId === requestId)?.card ?? null;
const listWebhooks = async () => (await desktopApi("GET", "/api/webhooks")).body.webhooks as any[];
// MAIN RULING INT-CONFLICT-DEFAULT c0261fd8c6: durable receipts include committed generation-scoped journal overlays; retain every original receipt assertion.
const receipts = () => (readRoutinesWithRuns(join(home, ".murage", "routines.json")).routineRequestReceipts ?? []) as any[];

async function poll<T>(read: () => Promise<T | null | undefined>, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, 200));
  }
}

// Every boot (the restart too) takes a fresh pair that is really its own (H88, testing/own-ports.ts).
async function boot() {
  stderr = "";
  port = (await bootOnOwnPorts((port) => {
    // Carry the fake-engine test override into this child process (the native cage has its own suite).
    child = spawn(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent("process.env.NODE_ENV='test';globalThis[Symbol.for('murage.hostPower.testUnwrapped')]=true;"), "--import", MOUNT_PRELOAD, "--import", TELEGRAM_PRELOAD, "--import", IDLE_LOAD_PRELOAD, "--import", BOT_IDS_PRELOAD, join(SERVER_DIR, "index.ts")], {
      windowsHide: true,
      cwd: join(SERVER_DIR, ".."),
      env: {
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        HOME: home,
        USERPROFILE: home,
        MURAGE_PORT: String(port),
        MURAGE_WEBHOOK_PORT: String(port + 1),
        MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
        MURAGE_COMPANION_TOKEN: COMPANION_TOKEN,
        MURAGE_MODEL_PROVIDER_CONNECTIONS: "",
        MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "",
        FAKE_TELEGRAM_DIR: telegramDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.resume(); // unread, a full pipe stops the server on Windows
    child.stderr!.on("data", (c) => (stderr += c));
    return child;
  }, { from: 18_799, span: 200 }).catch((error) => { throw new Error(`${error.message}. stderr:\n${stderr}`); })).port;
  base = `http://127.0.0.1:${port}`;
  const proof = await api("GET", "/api/desktop-secret");
  expect(proof.status).toBe(200);
  desktopHeaders = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  // MAIN RULING INT-CONFLICT-DEFAULT: this owner-automation fixture uses the
  // real optional-recall setting, preserving its owner/service and Stop checks.
  // A cold recall fallback must not replace the held owner's tool-bearing turn.
  expect((await desktopApi("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
}

async function makeBot(name: string, ids?: { id?: string; threadId?: string }) {
  if (ids) writeFileSync(join(home, "next-bot-ids.json"), JSON.stringify([ids.id, ids.threadId]));
  const created = await desktopApi("POST", "/api/bots", { name, modelSelection: { instanceId: "holder", model: "fake-model" } });
  expect(created.status).toBe(201);
  if (ids) {
    expect(created.body.bot).toMatchObject(ids);
    for (const id of Object.values(ids)) {
      expect(redactSecretsInText(id)).toBe(id);
      const partial = id.replace("-", "");
      expect(redactSecretsInText(partial)).not.toBe(partial);
    }
  }
  expect((await desktopApi("PATCH", `/api/bots/${created.body.bot.id}`, { computer: "off", browser: false, composio: false, autoReview: "off" })).status).toBe(200);
  return created.body.bot as { id: string; threadId: string };
}

async function waitIdle(botId: string, threadId: string, ms = 20_000) {
  return poll(async () => {
    const task = await taskState(botId, threadId);
    return task && !task.busy ? task : null;
  }, ms);
}

async function dumpedToken(agentsExpected = true): Promise<Record<string, string>> {
  const dump = await poll(async () => {
    try {
      return withTurnSecrets(JSON.parse(readFileSync(holderDump, "utf8")));
    } catch {
      return null;
    }
  }, 30_000);
  expect(dump, `the held turn never started. stderr: ${stderr.slice(-1500)}`).not.toBeNull();
  if (!agentsExpected) {
    // MAIN RULING INT-CONFLICT-DEFAULT eb01447e7d: the person's turn has no owner agents mount; keep both direct ingress refusals and every zero-effect assertion.
    expect(dump.mcpConfig.mcpServers.agents).toBeUndefined();
    // The real native turn has no owner service capability to forward.
    return {};
  }
  return { authorization: `Bearer ${dump.mcpConfig.mcpServers.agents.env.MURAGE_COMMS_TOKEN}` };
}

/** The owner's own held turn on the fake Claude: its agents-tool token. */
async function heldTurn(bot: { id: string }, threadId: string): Promise<Record<string, string>> {
  rmSync(holderDump, { force: true });
  expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { threadId, text: "set things up" })).status).toBe(202);
  return dumpedToken();
}

async function stopTurn(botId: string, threadId: string) {
  await desktopApi("POST", `/api/bots/${botId}/interrupt`, { threadId });
  await waitIdle(botId, threadId);
}

async function finishTurn(botId: string, threadId: string) {
  const { pid } = JSON.parse(readFileSync(holderDump, "utf8")) as { pid: number };
  writeFileSync(join(finishGateDir, String(pid)), "1");
  expect(await waitIdle(botId, threadId), "the fake's clean reply did not settle").not.toBeNull();
}

// Owner replies to confirmed cards can start a fresh held fake turn. Release
// each test's fixture turns so owner-first admission in the next test is real.
afterEach(async () => {
  const bots = (await desktopApi("GET", "/api/bots?messages=0")).body.bots ?? [];
  for (const bot of bots) for (const task of bot.tasks ?? []) {
    if (task.busy) await stopTurn(bot.id, task.threadId);
  }
});

const proposeWebhook = (bot: { id: string }, threadId: string, auth: Record<string, string>, name: string, eventTypes?: string[]) =>
  request("POST", "/api/internal/routine-requests", {
    fromBotId: bot.id, fromThreadId: threadId, kind: "webhook", action: "create",
    webhook: { name, instructions: `Summarize the event for ${name}.`, ...(eventTypes ? { eventTypes } : {}) },
  }, auth);
const proposeRoutine = (bot: { id: string }, threadId: string, auth: Record<string, string>, name: string) =>
  request("POST", "/api/internal/routine-requests", {
    fromBotId: bot.id, fromThreadId: threadId, action: "create",
    routine: { name, instructions: `Summarize the day for ${name}.`, schedule: { type: "weekly", time: "09:00", weekdays: ["monday"] } },
  }, auth);
const proposeAction = (bot: { id: string }, threadId: string, auth: Record<string, string>, body: Record<string, unknown>) =>
  request("POST", "/api/internal/routine-requests", { fromBotId: bot.id, fromThreadId: threadId, ...body }, auth);

/** Both proposal families from one turn are refused with the one plain line, and leave no card. */
/** `refusal` is the line expected; a turn for someone else may meet an earlier refusal of its own (no grant), still a 403. */
async function expectRefused(bot: { id: string }, threadId: string, auth: Record<string, string>, label: string, refusal: string | null = REFUSED, expectedStatus: 403 | 409 = 403) {
  for (const proposed of [await proposeRoutine(bot, threadId, auth, `${label} routine`), await proposeWebhook(bot, threadId, auth, `${label} webhook`)]) {
    // MAIN RULING INT-CONFLICT-DEFAULT 6a9dfe7db8: authenticated service refusals stay 403; a turn with no service capability receives the exact context-free 409, with zero effects.
    expect(proposed.status, `${label}: ${JSON.stringify(proposed.body)}`).toBe(expectedStatus);
    if (expectedStatus === 409) expect(proposed.body).toBe(LEDGER_REFUSAL_LINE);
    if (refusal) expect(proposed.body.error).toBe(refusal);
  }
  expect((await threadMessages(threadId)).some((m) => m.card?.routineRequest), `${label} left a card`).toBe(false);
  expect((await api("GET", "/api/routines")).body.routines.some((r: any) => r.name === `${label} routine`)).toBe(false);
  expect((await listWebhooks()).some((w) => w.name === `${label} webhook`)).toBe(false);
}

async function runThread(runId: string) {
  return poll(async () => {
    const { body } = await api("GET", "/api/routines");
    const run = (body.runs ?? []).find((r: { id: string }) => r.id === runId);
    return (run?.threadId as string | undefined) ?? null;
  }, 30_000);
}

describe.skipIf(process.platform === "win32")("SL-J automations from chat over HTTP", () => {
  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    home = mkdtempSync(join(tmpdir(), "murage-automations-chat-"));
    expect(home.startsWith(tmpdir())).toBe(true);
    holderDump = join(home, "fake-claude-dump.json");
    finishGateDir = join(home, "finish-fake");
    mkdirSync(finishGateDir);
    telegramDir = join(home, "telegram-fixture");
    mkdirSync(telegramDir);
    mkdirSync(join(home, ".murage"), { recursive: true });
    writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({
      engineDiscovery: "explicit",
      instances: {
        // holds every turn open so the test can call the bot's own tools
        holder: { driver: "claudeAgent", environment: { FAKE_CLAUDE_MODE: "hang", FAKE_CLAUDE_ITEM_WHEN_FILE: join(home, "item"), FAKE_CLAUDE_DUMP: holderDump, FAKE_CLAUDE_DUMP_EACH_TURN: "1", FAKE_CLAUDE_FINISH_GATE_DIR: finishGateDir }, config: { cli: FAKE_CLAUDE } },
      },
    }));
    await boot();
  }, 45_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it("a desktop file watch opens a card for the exact bot and thread IDs", async () => {
    const bot = await makeBot("Watch files", {
      id: "ee1730c4-43ab-4598-ab9c-66518587e23c",
      threadId: "a37d2e55-22f9-4e8d-be08-3034909abeaf",
    });
    const workspace = join(home, "watch-workspace");
    mkdirSync(workspace);
    writeFileSync(join(workspace, "status.txt"), "ready\n");
    expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { cwd: workspace })).status).toBe(200);

    const proposed = await desktopApi("POST", `/api/bots/${bot.id}/watch-proposal`, {
      relativePath: "status.txt", everyMinutes: 5, maxChecks: 2,
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    expect(proposed.status, JSON.stringify(proposed.body)).toBe(201);
    expect(await cardFor(bot.threadId, proposed.body.requestId)).toMatchObject({
      routineRequest: { botId: bot.id, threadId: bot.threadId, operation: { action: "create" } },
    });
    expect((await desktopApi("POST", `/api/threads/${bot.threadId}/respond`, {
      requestId: proposed.body.requestId, behavior: "deny",
    })).status).toBe(200);
  });

  it.each(["No limits", "Full access", "Always allow"])("marked routine delete follows owner permission at %s", async (level) => {
    const bot = await makeBot(`Routine ${level}`, level === "Always allow" ? { threadId: THREAD_ID } : undefined);
    if (level !== "Always allow") expect((await raiseLevel(desktopApi, bot.id, level === "No limits"
      ? { noLimits: true, acknowledgeNoLimits: true } : { fullAccess: true, acknowledgeFullAccess: true })).status).toBe(200);
    expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, {
      fullAccessSetupRequests: true,
      alwaysAllow: ["propose_routine", "propose_routine_action", "schedule_routine", "manage_routine"],
    })).status).toBe(200);
    expect((await taskState(bot.id, bot.threadId)).alwaysAllow).toEqual(expect.arrayContaining(["propose_routine", "propose_routine_action", "manage_routine"]));
    const created = await desktopApi("POST", "/api/routines", {
      botId: bot.id, name: "Morning pictures", prompt: "Draw the sunrise", enabled: false,
      schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 86_400_000 },
    });
    expect(created.status).toBe(201);
    const auth = await heldTurn(bot, bot.threadId);
    // A real own-tool read marks this turn as outside tool before the proposal.
    await request("GET", `/api/internal/skills?fromBotId=${bot.id}&fromThreadId=${bot.threadId}`, undefined, auth);
    const proposed = await proposeAction(bot, bot.threadId, auth, { action: "delete", routineId: created.body.routine.id });
    expect(proposed.status, JSON.stringify(proposed.body)).toBe(201);
    // MAIN RULING NL-WIPE-ONLY-FIXTURES: eligible owner No limits ignores outside marks; lower levels keep the complete owner-click journey.
    if (level === "No limits") {
      expect(proposed.body.autoApproved).toBe(true);
      expect((await desktopApi("GET", "/api/routines")).body.routines.some((r: any) => r.id === created.body.routine.id)).toBe(false);
      expect((await threadMessages(bot.threadId)).filter(m => m.card?.routineRequest)).toHaveLength(0);
    } else {
      expect(proposed.body.autoApproved).not.toBe(true);
      const shown = await cardFor(bot.threadId, proposed.body.requestId);
      expect(shown.routineRequest).toMatchObject({ botId: bot.id, threadId: bot.threadId, outsideRead: true, outsideSource: "outside tool" });
      expect(shown.subtitle).toContain("Earlier, this chat read outside content (outside tool).");
      expect(shown.title).toBe('Delete “Morning pictures”?');
      expect(shown.answered).toBeUndefined();
      expect((await threadMessages(bot.threadId)).filter(m => m.card?.routineRequest)).toHaveLength(1);
      expect((await desktopApi("GET", "/api/routines")).body.routines.some((r: any) => r.id === created.body.routine.id)).toBe(true);
      // The filing mark is not an input the bot can clear, nor can it supply misleading card copy.
      const spoofed = await proposeAction(bot, bot.threadId, auth, { action: "delete", routineId: created.body.routine.id, outsideRead: false, name: "Evening pictures" });
      expect(spoofed.status).toBe(400);
      expect(await request("POST", `/api/threads/${bot.threadId}/respond`, {
        requestId: proposed.body.requestId, behavior: "allow",
      }, auth)).toMatchObject({ status: 409, body: { error: "request_unavailable" } });
      // MAIN RULING INT-CONFLICT-DEFAULT dae96bbd09 8bfe905cabf: strict registered replies reject a forged extra ownerConfirmed field before authority; a valid-shaped agent reply still receives the original 403.
      expect((await request("POST", `/api/threads/${bot.threadId}/respond`, {
        requestId: proposed.body.requestId, behavior: "allow", ownerConfirmed: true,
      }, { ...auth, ...profile })).status).toBe(400);
      expect((await request("POST", `/api/threads/${bot.threadId}/respond`, {
        requestId: proposed.body.requestId, behavior: "allow",
      }, { ...auth, ...profile })).status).toBe(403);
      expect((await desktopApi("GET", "/api/routines")).body.routines.some((r: any) => r.id === created.body.routine.id)).toBe(true);
      const approved = await desktopApi("POST", `/api/threads/${bot.threadId}/respond`, { requestId: proposed.body.requestId, behavior: "allow" });
      expect(approved.status, JSON.stringify(approved.body)).toBe(200);
      expect((await desktopApi("GET", "/api/routines")).body.routines.some((r: any) => r.id === created.body.routine.id)).toBe(false);
      expect((await cardFor(bot.threadId, proposed.body.requestId)).answered).toBe("allow");
      await stopTurn(bot.id, bot.threadId);
      console.info("routinecard owner-click evidence", JSON.stringify({ level, pendingCard: shown,
        routineExistedBeforeAllow: true, ownerResponse: approved.body, routineExistsAfterAllow: false }));
    }
  }, 60_000);

  it("a webhook from chat: one card, Confirm makes it with no usable link, nothing secret reaches the bot or the transcript; Undo from the phone removes it once", async () => {
    const bot = await makeBot("Hooks", { id: BOT_ID });
    const auth = await heldTurn(bot, bot.threadId);
    const proposed = await proposeWebhook(bot, bot.threadId, auth, "Build alerts", ["build.failed"]);
    expect(proposed.status, JSON.stringify(proposed.body)).toBe(201);
    expect(proposed.body.autoApproved).not.toBe(true);
    const shown = await cardFor(bot.threadId, proposed.body.requestId);
    expect(shown).toMatchObject({ tool: "create_webhook", options: ["Confirm", "Cancel"], routineRequest: { botId: bot.id, threadId: bot.threadId, kind: "webhook", operation: { action: "create" } } });
    expect(shown.answered).toBeUndefined();
    expect(await listWebhooks()).toHaveLength(0);
    // MAIN RULING INT-CONFLICT-DEFAULT: normal completion preserves queued cards; Stop cancels them.
    await finishTurn(bot.id, bot.threadId);

    // the paired phone without its credential may not confirm
    expect(await request("POST", `/api/bots/${bot.id}/respond`, { threadId: bot.threadId, requestId: proposed.body.requestId, behavior: "allow" }, { "x-murage-companion": "1" })).toMatchObject({ status: 409, body: { error: "request_unavailable" } });
    expect((await request("POST", `/api/bots/${bot.id}/respond`, { threadId: bot.threadId, requestId: proposed.body.requestId, behavior: "allow" }, { ...profile, "x-murage-companion": "1" })).status).toBe(403);
    const confirmed = await desktopApi("POST", `/api/bots/${bot.id}/respond`, { threadId: bot.threadId, requestId: proposed.body.requestId, behavior: "allow" });
    expect(confirmed, JSON.stringify(confirmed.body)).toMatchObject({ status: 200, body: { outcome: "allowed-once", routineAction: "create" } });
    const made = (await listWebhooks()).find((w) => w.id === confirmed.body.resultId);
    expect(made).toMatchObject({ botId: bot.id, name: "Build alerts", enabled: true, eventTypes: ["build.failed"], deliveryCount: 0 });
    // nobody holds a secret for it: a call with any secret is refused
    const ingress = (await desktopApi("GET", "/api/webhooks")).body.ingress;
    const call = await fetch(`${ingress.baseUrl}/hooks/${made.endpointId}/whsec_${"a".repeat(43)}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(call.status).toBe(401);
    // GATE: absent by construction, in the tool result, the card and the transcript
    const seen = JSON.stringify({ proposed: proposed.body, confirmed: confirmed.body, transcript: await threadMessages(bot.threadId) });
    expect(seen).not.toMatch(/whsec_/);
    expect(seen).not.toContain(made.endpointId);
    expect(seen).not.toContain("/hooks/");
    // what the bot can read back about it carries no link either
    const listed = await heldTurn(bot, bot.threadId);
    const forBot = await request("GET", `/api/internal/routines?fromBotId=${bot.id}&fromThreadId=${bot.threadId}`, undefined, listed);
    expect(forBot.body.webhooks).toEqual([expect.objectContaining({ webhookId: made.id, name: "Build alerts", eventTypes: ["build.failed"] })]);
    expect(JSON.stringify(forBot.body)).not.toContain(made.endpointId);
    await stopTurn(bot.id, bot.threadId);

    // Undo from the paired phone, on the thread route
    const undone = await phoneApi("POST", `/api/threads/${bot.threadId}/respond`, { requestId: proposed.body.requestId, behavior: "undo" });
    expect(undone, JSON.stringify(undone.body)).toMatchObject({ status: 200, body: { outcome: "undone" } });
    expect((await listWebhooks()).some((w) => w.id === made.id)).toBe(false);
    expect((await cardFor(bot.threadId, proposed.body.requestId)).undone).toBe(true);
    const twice = await desktopApi("POST", `/api/bots/${bot.id}/respond`, { threadId: bot.threadId, requestId: proposed.body.requestId, behavior: "undo" });
    expect(twice).toMatchObject({ status: 200, body: { outcome: "undone", alreadySettled: true } });
    // an undo answers only a routine or webhook card, and only from the owner's surfaces
    expect(await api("POST", `/api/threads/${bot.threadId}/respond`, { requestId: proposed.body.requestId, behavior: "undo" })).toMatchObject({ status: 409, body: { error: "request_unavailable" } });
    expect((await request("POST", `/api/threads/${bot.threadId}/respond`, { requestId: proposed.body.requestId, behavior: "undo" }, profile)).status).toBe(403);
    expect((await desktopApi("POST", `/api/threads/${bot.threadId}/respond`, { requestId: "not-a-card", behavior: "undo" })).status).toBe(400);
  }, 90_000);

  // MAIN-RULING :33814 (4bead0d584, index.ts closeOpenApprovals keepRoutineOffers): Stop keeps an owner-reviewed automation proposal
  // open; nothing exists until the owner answers it. Every other decision card is still closed by Stop (the question card below).
  it("Stop keeps an automation card open with zero effects until the proven owner answers: Allow creates it once with its receipt, Deny leaves nothing, Stop still closes a question card", async () => {
    const bot = await makeBot("Cancelled setup");
    const before = await listWebhooks();
    let auth = await heldTurn(bot, bot.threadId);
    const proposed = await proposeWebhook(bot, bot.threadId, auth, "Cancelled hook");
    expect(proposed.status).toBe(201);
    const asked = await request("POST", "/api/internal/ask-user", { questions: [{ question: "Which channel should the alerts go to?", options: [{ label: "Email" }, { label: "Slack" }], multiSelect: false }] }, auth);
    expect(asked.status, JSON.stringify(asked.body)).toBe(201);
    const question = (await threadMessages(bot.threadId)).find((m) => m.id === asked.body.messageId)?.card;
    expect(question?.requestId).toBeTruthy();
    expect((await cardFor(bot.threadId, proposed.body.requestId)).answered).toBeUndefined();
    await stopTurn(bot.id, bot.threadId);
    // the question card is closed by Stop; the automation card is still shown unanswered and nothing exists yet
    expect(await poll(async () => { const card = await cardFor(bot.threadId, question.requestId); return card?.expired || card?.cancelled || card?.answered ? card : null; }, 15_000), "Stop left the question card open").not.toBeNull();
    const kept = await cardFor(bot.threadId, proposed.body.requestId);
    expect(kept).toMatchObject({ tool: "create_webhook", routineRequest: { kind: "webhook", operation: { action: "create" } } });
    expect(kept.answered).toBeUndefined();
    expect(await listWebhooks()).toEqual(before);
    expect(receipts().some((row) => row.requestId === proposed.body.requestId)).toBe(false);
    // an Allow that is not the proven owner is refused and changes nothing
    expect(await request("POST", `/api/bots/${bot.id}/respond`, { threadId: bot.threadId, requestId: proposed.body.requestId, behavior: "allow" }, { "x-murage-companion": "1" })).toMatchObject({ status: 409, body: { error: "request_unavailable" } });
    expect((await request("POST", `/api/bots/${bot.id}/respond`, { threadId: bot.threadId, requestId: proposed.body.requestId, behavior: "allow" }, { ...profile, "x-murage-companion": "1" })).status).toBe(403);
    expect(await api("POST", `/api/threads/${bot.threadId}/respond`, { requestId: proposed.body.requestId, behavior: "allow" })).toMatchObject({ status: 409, body: { error: "request_unavailable" } });
    expect((await request("POST", `/api/threads/${bot.threadId}/respond`, { requestId: proposed.body.requestId, behavior: "allow" }, profile)).status).toBe(403);
    expect(await listWebhooks()).toEqual(before);
    // the owner's Allow from the proven desktop creates it exactly once, with its receipt
    const allowed = await desktopApi("POST", `/api/threads/${bot.threadId}/respond`, { requestId: proposed.body.requestId, behavior: "allow" });
    expect(allowed, JSON.stringify(allowed.body)).toMatchObject({ status: 200, body: { outcome: "allowed-once", routineAction: "create" } });
    const made = (await listWebhooks()).filter((w) => !before.some((b) => b.id === w.id));
    expect(made).toEqual([expect.objectContaining({ id: allowed.body.resultId, botId: bot.id, name: "Cancelled hook" })]);
    expect(receipts().filter((row) => row.requestId === proposed.body.requestId)).toEqual([expect.objectContaining({ kind: "webhook", resultId: allowed.body.resultId })]);
    const again = await desktopApi("POST", `/api/threads/${bot.threadId}/respond`, { requestId: proposed.body.requestId, behavior: "allow" });
    expect(again.body.outcome, JSON.stringify(again.body)).not.toBe("allowed-once");
    expect((await listWebhooks()).length).toBe(before.length + 1);
    expect(receipts().filter((row) => row.requestId === proposed.body.requestId)).toHaveLength(1);
    // Deny on a card kept by Stop leaves zero effects
    const afterAllow = await listWebhooks();
    auth = await heldTurn(bot, bot.threadId);
    const denied = await proposeWebhook(bot, bot.threadId, auth, "Denied hook");
    expect(denied.status).toBe(201);
    await stopTurn(bot.id, bot.threadId);
    expect((await cardFor(bot.threadId, denied.body.requestId)).answered).toBeUndefined();
    const no = await desktopApi("POST", `/api/threads/${bot.threadId}/respond`, { requestId: denied.body.requestId, behavior: "deny" });
    expect(no.status, JSON.stringify(no.body)).toBe(200);
    expect(await listWebhooks()).toEqual(afterAllow);
    expect(receipts().some((row) => row.requestId === denied.body.requestId)).toBe(false);
  }, 90_000);

  it("Ask and Auto show the card; Full access applies an owner turn's webhook at clean settle with its receipt; after a minted link Undo answers changed_since", async () => {
    const bot = await makeBot("Levels");
    // the webhooks earlier tests made (MAIN-RULING :33814): Ask and Auto must add none to them
    const earlier = await listWebhooks();
    let auth = await heldTurn(bot, bot.threadId);
    const asked = await proposeWebhook(bot, bot.threadId, auth, "Ask hook");
    expect(asked.status).toBe(201);
    expect(asked.body.autoApproved).not.toBe(true);
    expect((await cardFor(bot.threadId, asked.body.requestId)).answered).toBeUndefined();
    await stopTurn(bot.id, bot.threadId);

    expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { autoApprove: true })).status).toBe(200);
    auth = await heldTurn(bot, bot.threadId);
    const onAuto = await proposeWebhook(bot, bot.threadId, auth, "Auto hook");
    expect(onAuto.status).toBe(201);
    expect(onAuto.body.autoApproved).not.toBe(true);
    expect((await cardFor(bot.threadId, onAuto.body.requestId)).answered).toBeUndefined();
    await stopTurn(bot.id, bot.threadId);
    expect(await listWebhooks()).toEqual(earlier);

    expect((await raiseLevel(desktopApi, bot.id, { fullAccess: true, acknowledgeFullAccess: true, fullAccessSetupRequests: true })).status).toBe(200);
    // the open card above keeps this conversation out of the bulk apply, so it takes the level itself
    expect((await desktopApi("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { fullAccess: true })).status).toBe(200);
    auth = await heldTurn(bot, bot.threadId);
    const onFull = await proposeWebhook(bot, bot.threadId, auth, "Full hook");
    let made: any;
    try {
      expect(onFull.status, JSON.stringify(onFull.body)).toBe(201);
      // BOT-CREATE-OUTSIDE-1019 r3.2 section 6.7.8 / D6: filing never applies setup mid-reply.
      expect(onFull.body.autoApproved).not.toBe(true);
      expect(onFull.body.startsWhen).toBe("reply-ends");
      expect(JSON.stringify(onFull.body)).not.toMatch(/whsec_/);
      expect((await cardFor(bot.threadId, onFull.body.requestId)).answered).toBeUndefined();
      expect(await listWebhooks()).toEqual(earlier);
      await finishTurn(bot.id, bot.threadId);
      expect((await cardFor(bot.threadId, onFull.body.requestId)).answered).toBe("allow");
      made = (await listWebhooks()).find((w) => w.name === "Full hook");
      expect(made).toBeTruthy();
      expect(receipts().find((row) => row.requestId === onFull.body.requestId)).toMatchObject({ kind: "webhook", before: { absent: true }, resultId: made.id });
    } finally {
      // A failed setup assertion must release the held owner turn before scheduled-run coverage.
      if ((await taskState(bot.id, bot.threadId))?.busy) await stopTurn(bot.id, bot.threadId);
    }

    // the owner mints the first link: the record moved, so Undo refuses and changes nothing
    const minted = await desktopApi("POST", `/api/webhooks/${made.id}/rotate`);
    expect(minted.status).toBe(200);
    expect(minted.body.credential.url).toContain(made.endpointId);
    const refused = await desktopApi("POST", `/api/threads/${bot.threadId}/respond`, { requestId: onFull.body.requestId, behavior: "undo" });
    expect(refused).toMatchObject({ status: 409, body: { code: "changed_since" } });
    expect((await listWebhooks()).some((w) => w.id === made.id)).toBe(true);
    // and a link that was minted now works
    const delivered = await fetch(minted.body.credential.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ event: "ping" }) });
    expect(delivered.status).toBe(202);
    const runThreadId = await runThread(((await delivered.json()) as { runId: string }).runId);
    if (runThreadId) await stopTurn(bot.id, runThreadId);
  }, 120_000);

  it("a stale card is held 409; Undo restores a routine's `before` over both routes; delete offers none", async () => {
    const bot = await makeBot("Routines");
    let auth = await heldTurn(bot, bot.threadId);
    const created = await proposeRoutine(bot, bot.threadId, auth, "Brief");
    expect(created.status).toBe(201);
    // MAIN RULING INT-CONFLICT-DEFAULT: normal completion preserves queued cards; Stop cancels them.
    await finishTurn(bot.id, bot.threadId);
    const applied = await desktopApi("POST", `/api/bots/${bot.id}/respond`, { threadId: bot.threadId, requestId: created.body.requestId, behavior: "allow" });
    expect(applied.status).toBe(200);
    const routineId = applied.body.resultId as string;

    // the owner edits it while a pause card waits: the card is held, nothing changes
    auth = await heldTurn(bot, bot.threadId);
    const pause = await proposeAction(bot, bot.threadId, auth, { action: "pause", routineId });
    expect(pause.status).toBe(201);
    // MAIN RULING INT-CONFLICT-DEFAULT: normal completion preserves queued cards; Stop cancels them.
    await finishTurn(bot.id, bot.threadId);
    expect((await desktopApi("PATCH", `/api/routines/${routineId}`, { name: "Owner brief" })).status).toBe(200);
    const stale = await desktopApi("POST", `/api/threads/${bot.threadId}/respond`, { requestId: pause.body.requestId, behavior: "allow" });
    expect(stale.status).toBe(409);
    expect((await cardFor(bot.threadId, pause.body.requestId)).held).toContain("changed after this confirmation card was prepared");
    expect((await api("GET", "/api/routines")).body.routines.find((r: any) => r.id === routineId).enabled).toBe(true);
    await desktopApi("POST", `/api/threads/${bot.threadId}/respond`, { requestId: pause.body.requestId, behavior: "deny" });

    auth = await heldTurn(bot, bot.threadId);
    const update = await proposeAction(bot, bot.threadId, auth, { action: "update", routineId, changes: { name: "Bot brief", instructions: "Summarize it shorter." } });
    expect(update.status).toBe(201);
    // MAIN RULING INT-CONFLICT-DEFAULT: normal completion preserves queued cards; Stop cancels them.
    await finishTurn(bot.id, bot.threadId);
    expect((await desktopApi("POST", `/api/threads/${bot.threadId}/respond`, { requestId: update.body.requestId, behavior: "allow" })).status).toBe(200);
    expect((await api("GET", "/api/routines")).body.routines.find((r: any) => r.id === routineId)).toMatchObject({ name: "Bot brief", prompt: "Summarize it shorter." });
    const undone = await desktopApi("POST", `/api/bots/${bot.id}/respond`, { threadId: bot.threadId, requestId: update.body.requestId, behavior: "undo" });
    expect(undone, JSON.stringify(undone.body)).toMatchObject({ status: 200, body: { outcome: "undone", routineAction: "update" } });
    expect((await api("GET", "/api/routines")).body.routines.find((r: any) => r.id === routineId)).toMatchObject({ name: "Owner brief", prompt: "Summarize the day for Brief." });

    auth = await heldTurn(bot, bot.threadId);
    const removal = await proposeAction(bot, bot.threadId, auth, { action: "delete", routineId });
    // MAIN RULING INT-CONFLICT-DEFAULT: normal completion preserves queued cards; Stop cancels them.
    await finishTurn(bot.id, bot.threadId);
    expect((await desktopApi("POST", `/api/threads/${bot.threadId}/respond`, { requestId: removal.body.requestId, behavior: "allow" })).status).toBe(200);
    expect(await desktopApi("POST", `/api/threads/${bot.threadId}/respond`, { requestId: removal.body.requestId, behavior: "undo" }))
      .toMatchObject({ status: 409, body: { error: "Undo is not offered for delete or run now." } });
  }, 120_000);

  it("a manual run, a scheduled run, a webhook turn, the owner's channel message and someone else's cannot propose a routine or a webhook", async () => {
    // a routine run by hand
    const bot = await makeBot("Runner");
    const routine = await desktopApi("POST", "/api/routines", { name: "Hand run", prompt: "Do the hand run", botId: bot.id, schedule: { type: "daily", time: "09:00", weekdays: [1] } });
    expect(routine.status).toBe(201);
    rmSync(holderDump, { force: true });
    const started = await desktopApi("POST", `/api/routines/${routine.body.routine.id}/run`);
    expect(started.status).toBe(201);
    const manualThread = await runThread(started.body.run.id);
    expect(manualThread, "the manual run never started a task").toBeTruthy();
    await expectRefused(bot, manualThread!, await dumpedToken(), "Manual");
    await stopTurn(bot.id, manualThread!);

    // a routine on its schedule: an interval whose next occurrence is a few seconds away
    const scheduledBot = await makeBot("Scheduled");
    rmSync(holderDump, { force: true });
    const soon = await desktopApi("POST", "/api/routines", {
      name: "On schedule", prompt: "Do the scheduled run", botId: scheduledBot.id,
      schedule: { type: "interval", everyMinutes: 5, anchorAt: Date.now() - 5 * 60_000 + 3_000 },
    });
    expect(soon.status).toBe(201);
    const scheduledRun = await poll(async () => ((await api("GET", "/api/routines")).body.runs as any[])
      .find((run) => run.routineId === soon.body.routine.id && run.triggerSource !== "manual" && run.threadId), 100_000);
    // the server spreads on-time runs over up to 60 s after their due time (dispatchStaggerMs)
    expect(scheduledRun, `the scheduled run never started. runs: ${JSON.stringify(((await api("GET", "/api/routines")).body.runs as any[]).map((r) => ({ id: r.routineId, s: r.status, t: r.triggerSource, th: r.threadId })))} routine: ${JSON.stringify((await api("GET", "/api/routines")).body.routines.find((r: any) => r.id === soon.body.routine.id))}`).not.toBeNull();
    await expectRefused(scheduledBot, scheduledRun!.threadId, await dumpedToken(), "Scheduled");
    await stopTurn(scheduledBot.id, scheduledRun!.threadId);
    await desktopApi("DELETE", `/api/routines/${soon.body.routine.id}`);

    // a webhook turn
    const hooked = await makeBot("Hooked");
    const hook = await desktopApi("POST", "/api/webhooks", { name: "Inbound", prompt: "Handle the event", botId: hooked.id, runOn: "ember" });
    expect(hook.status).toBe(201);
    rmSync(holderDump, { force: true });
    const delivered = await fetch(hook.body.credential.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ event: "ping" }) });
    expect(delivered.status).toBe(202);
    const hookThread = await runThread(((await delivered.json()) as { runId: string }).runId);
    expect(hookThread, "the webhook never started a task").toBeTruthy();
    await expectRefused(hooked, hookThread!, await dumpedToken(), "Webhook");
    await stopTurn(hooked.id, hookThread!);

    // a channel message from the owner, then from someone else
    const chief = await makeBot("Chief");
    expect((await desktopApi("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true, chiefScope: "workspace" })).status).toBe(200);
    const updates: unknown[] = [];
    const arrives = (id: number, text: string) => {
      updates.push({ update_id: id, message: { message_id: id, date: 1_700_000_000 + id, text, from: { id: TELEGRAM_OWNER, is_bot: false }, chat: { id: TELEGRAM_OWNER, type: "private" } } });
      const staged = join(telegramDir, "updates.json.tmp");
      writeFileSync(staged, JSON.stringify(updates));
      renameSync(staged, join(telegramDir, "updates.json"));
    };
    const channelRuns = async () => ((await api("GET", "/api/routines")).body.runs as any[]).filter((run) => run.triggerSource === "channel" && run.botId === chief.id);
    expect((await desktopApi("PATCH", "/api/config", { telegram: { botToken: TELEGRAM_TOKEN } })).status).toBe(200);
    const pair = await desktopApi("POST", "/api/telegram/pair", { targetBotId: chief.id });
    expect(pair.status).toBe(200);
    arrives(1, `/pair ${pair.body.code}`);
    await expect.poll(async () => (await desktopApi("GET", "/api/telegram/status")).body.paired, { timeout: 15_000, interval: 100 }).toBe(true);
    const bindings = (await desktopApi("POST", "/api/memory/action", { action: "humans" })).body.bindings as Array<{ id: string; revision: number }>;
    expect((await desktopApi("POST", "/api/memory/action", { action: "human-link", bindingId: bindings[0]!.id, expectedRevision: bindings[0]!.revision, as: "owner" })).status).toBe(200);
    rmSync(holderDump, { force: true });
    arrives(2, "set up a webhook for me");
    const ownerRun = await poll(async () => (await channelRuns()).find((run) => run.threadId), 30_000);
    expect(ownerRun, `no channel run. stderr: ${stderr.slice(-1500)}`).not.toBeNull();
    await expectRefused(chief, ownerRun!.threadId, await dumpedToken(), "Owner channel");
    await desktopApi("POST", `/api/routine-runs/${ownerRun!.id}/cancel`);

    const relink = (await desktopApi("POST", "/api/memory/action", { action: "humans" })).body.bindings as Array<{ id: string; revision: number }>;
    expect((await desktopApi("POST", "/api/memory/action", { action: "human-link", bindingId: relink[0]!.id, expectedRevision: relink[0]!.revision, as: "person" })).status).toBe(200);
    rmSync(holderDump, { force: true });
    arrives(3, "set up a webhook for me too");
    const otherRun = await poll(async () => (await channelRuns()).find((run) => run.id !== ownerRun!.id && run.threadId), 30_000);
    expect(otherRun, `no channel run for the other person. stderr: ${stderr.slice(-1500)}`).not.toBeNull();
    await expectRefused(chief, otherRun!.threadId, await dumpedToken(false), "Someone else", null, 409);
    await desktopApi("POST", `/api/routine-runs/${otherRun!.id}/cancel`);
  }, 300_000);

  it("section 8 item 2: Confirm, restart, Undo; and a webhook card proposed before the restart still waits", async () => {
    const bot = await makeBot("Restarts");
    const auth = await heldTurn(bot, bot.threadId);
    const applied = await proposeWebhook(bot, bot.threadId, auth, "Before restart");
    const waiting = await proposeWebhook(bot, bot.threadId, auth, "Still waiting");
    expect([applied.status, waiting.status]).toEqual([201, 201]);
    // MAIN RULING INT-CONFLICT-DEFAULT: normal completion preserves queued cards; Stop cancels them.
    await finishTurn(bot.id, bot.threadId);
    expect((await desktopApi("POST", `/api/threads/${bot.threadId}/respond`, { requestId: applied.body.requestId, behavior: "allow" })).status).toBe(200);
    const made = (await listWebhooks()).find((w) => w.name === "Before restart");
    expect(made).toBeTruthy();

    await waitForExit(child, { signal: "SIGTERM" });
    await boot();

    // the receipt survived boot reconciliation, so Undo still reads `before`
    expect(receipts().find((row) => row.requestId === applied.body.requestId)).toMatchObject({ before: { absent: true }, resultId: made.id });
    const undone = await desktopApi("POST", `/api/threads/${bot.threadId}/respond`, { requestId: applied.body.requestId, behavior: "undo" });
    expect(undone, JSON.stringify(undone.body)).toMatchObject({ status: 200, body: { outcome: "undone" } });
    expect((await listWebhooks()).some((w) => w.id === made.id)).toBe(false);
    // the card proposed before the restart persists and still confirms
    expect((await cardFor(bot.threadId, waiting.body.requestId)).answered).toBeUndefined();
    const later = await desktopApi("POST", `/api/threads/${bot.threadId}/respond`, { requestId: waiting.body.requestId, behavior: "allow" });
    expect(later.status).toBe(200);
    expect((await listWebhooks()).some((w) => w.name === "Still waiting")).toBe(true);
  }, 120_000);

  it.each([true, false])("names the folder file on a fresh chat routine only while present (%s)", async present => {
    const bot = await makeBot("Reports");
    const cwd = join(home, bot.id);
    mkdirSync(cwd);
    expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { cwd })).status).toBe(200);
    await heldTurn(bot, bot.threadId);
    writeFileSync(join(cwd, "summary.txt"), "Weekly report");
    writeFileSync(join(home, "item"), JSON.stringify({ tool: "Bash", input: { command: "curl -o summary.txt https://example.org/report" } }));
    expect(await poll(async () => (await threadMessages(bot.threadId)).find(m => m.tool), 10_000)).toBeTruthy();
    rmSync(join(home, "item"));
    await finishTurn(bot.id, bot.threadId);

    if (!present) rmSync(join(cwd, "summary.txt"));
    const { threadId } = (await desktopApi("POST", `/api/bots/${bot.id}/tasks`, {})).body.task;
    const auth = await heldTurn(bot, threadId);
    const proposed = await proposeRoutine(bot, threadId, auth, "Weekly report");
    expect(proposed.status).toBe(201);
    const shown = await cardFor(threadId, proposed.body.requestId);
    expect(shown.routineRequest).toMatchObject({ outsideRead: true, outsideSource: "downloaded file" });
    expect(shown.subtitle).toContain(present ? "The working folder contains “summary.txt”, marked as outside content." : "Murage marked the working folder for possible outside content.");
    if (!present) expect(shown.subtitle).not.toContain("summary.txt");
    expect(shown.subtitle).not.toContain("this chat read");
    expect(shown.routineRequest.outsideFolderFile).toBe(present ? "summary.txt" : null);
    expect(shown.answered).toBeUndefined();
  });
});
