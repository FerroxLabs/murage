// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SIMPLIFY-AUDIT-1024 row 13 (cut c25), over real HTTP. (1) Runs of the owner's own routines, by hand and on their own
// schedule, leave 30 ordinary cards; one Approve all press over a screen that shows them all answers all 30. Before the cut
// the batch stopped at 25 (APPROVE_ALL_CAP) and five of the cards the owner pressed over stayed open. (2) The owner's own Telegram message to the
// bot starts a channel run (unattended: nobody is at the desktop); its card is the owner's own work and Approve all takes
// it. Before the cut every unattended card stayed out, whoever started the run. Each card is opened by a real run's engine
// (fake ACP), previewed and applied through /api/inbox/approve-all, and answered through the card's own respond path.
//
// HEADLESS ONLY: the data directory is a throwaway temp HOME and the port is
// probed from the fixture band, clear of the live app's 8799.
import { sessionBoundAcpPermissionEnvironment } from "./testing/acp-permission-fixture.ts";
import { fixtureDisplayApi } from "./testing/display-fixture.ts";
import { fixturePlatformEnv, stopFixtureServer } from "./testing/platform-fixtures.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeTestHome, removeTempDir } from "./testing/cleanup.ts";
import { assertSafeToWipe } from "./testing/safe-wipe.mjs";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const CARDS = 30;
/** The Inbox screen the press is made over: one page that lists every card (the route accepts up to 100 rows). */
const SCREEN = { view: "approvals", query: "", page: 0, pageSize: 50, includeSnoozed: false } as const;
/** Not positively read-only, so no level answers it without a card. */
const BUILD = "npm run build";
const TELEGRAM_OWNER = 777, TELEGRAM_TOKEN = "123:abcdefghijklmnopqrstuvwxyz123456";

let base: string;
let desktopHeaders: Record<string, string>;
let child: ChildProcess;
let home: string;
let stderr = "";
let telegramDir: string;
const updates: unknown[] = [];
/** A Telegram message reaches the paired bot (testing/telegram-fetch-preload.mjs answers getUpdates from this file). */
const arrives = (id: number, text: string, from = TELEGRAM_OWNER) => {
  updates.push({ update_id: id, message: { message_id: id, date: 1_700_000_000 + id, text, from: { id: from, is_bot: false }, chat: { id: from, type: "private" } } });
  writeFileSync(join(telegramDir, "updates.json.tmp"), JSON.stringify(updates));
  renameSync(join(telegramDir, "updates.json.tmp"), join(telegramDir, "updates.json"));
};

const request = fixtureDisplayApi(() => join(home, ".murage", "messages.db"), async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
});
const desktopApi = (method: string, path: string, body?: unknown) => request(method, path, body, desktopHeaders);
const threadMessages = async (threadId: string) => ((await desktopApi("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages ?? []) as any[];
const liveCard = async (threadId: string) =>
  (await threadMessages(threadId)).find((m) => m.card?.requestId && m.card?.answered === undefined && !m.card?.dismissed)?.card ?? null;
const cardById = async (threadId: string, requestId: string) => (await threadMessages(threadId)).find((m) => m.card?.requestId === requestId)?.card;

async function poll<T>(read: () => Promise<T | null>, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** One of the owner's own routines. Run now by hand, or (`scheduled`) left to its own schedule: its first occurrence is due
 *  5 s from now (an anchor already past would put it 30 minutes out) and the routine manager's own tick starts it. Either way
 *  its engine asks, and the run waits on the card. */
async function ownerRoutine(n: number, scheduled = false): Promise<{ routineId: string; runId?: string }> {
  const created = await desktopApi("POST", "/api/bots", { name: `Tick ${n}`, modelSelection: { instanceId: "echoer", model: "fake-model" } });
  expect(created.status).toBe(201);
  const bot = created.body.bot as { id: string };
  expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  const routine = await desktopApi("POST", "/api/routines", {
    name: `Log tick ${n}`, prompt: "Log the time", botId: bot.id, enabled: scheduled,
    schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() + (scheduled ? 5_000 : 0) }, timeoutMinutes: 20, permissionMode: "ask",
  });
  expect(routine.status, JSON.stringify(routine.body)).toBe(201);
  const routineId = routine.body.routine.id as string;
  if (scheduled) return { routineId };
  const started = await desktopApi("POST", `/api/routines/${routineId}/run`);
  expect(started.status, JSON.stringify(started.body)).toBe(201);
  return { routineId, runId: started.body.run.id as string };
}

/** The card the routine's run waits on: the hand run by its id, a scheduled run by its routine and trigger. */
async function runCard(routine: { routineId: string; runId?: string }, ms = 30_000): Promise<{ threadId: string; requestId: string }> {
  const threadId = await poll(async () => ((await desktopApi("GET", "/api/routines")).body.runs as any[])
    .find((run) => routine.runId ? run.id === routine.runId : run.routineId === routine.routineId && run.triggerSource === "schedule")?.threadId ?? null, ms);
  expect(threadId, `the run got no thread. stderr: ${stderr.slice(-1500)}`).toBeTruthy();
  const card = await poll(() => liveCard(threadId!), ms + 30_000);
  expect(card, `the routine run raised no card. stderr: ${stderr.slice(-1500)}`).not.toBeNull();
  return { threadId: threadId!, requestId: card.requestId as string };
}

/** Preview over the screen once the Inbox lists every card, tick what the sheet shows (as the client does), apply, and read
 *  back which of the cards are still not answered allow. */
async function approveAllOver(cards: Array<{ threadId: string; requestId: string }>): Promise<{ approved: unknown; open: string[] }> {
  // the Inbox projection follows the cards a moment later: wait until the screen the owner presses over lists all of them
  const query = new URLSearchParams({ view: SCREEN.view, query: SCREEN.query, page: String(SCREEN.page), pageSize: String(SCREEN.pageSize), includeSnoozed: String(SCREEN.includeSnoozed) });
  const wanted = new Set(cards.map((card) => card.requestId));
  const listed = await poll(async () => {
    const page = await desktopApi("GET", `/api/inbox?${query}`);
    const rows = ((page.body?.items ?? []) as any[]).filter((item) => item.kind === "request" && item.link?.threadId && item.link?.messageId);
    const ids = new Set<string>();
    for (const row of rows) { const card = (await threadMessages(row.link.threadId)).find((m) => m.id === row.link.messageId)?.card; if (card?.requestId) ids.add(card.requestId); }
    return [...wanted].every((id) => ids.has(id)) ? true : null;
  }, 30_000);
  expect(listed, `the Inbox never listed the ${cards.length} cards`).toBe(true);
  const shown = await desktopApi("POST", "/api/inbox/approve-all/preview", { screen: SCREEN });
  expect(shown.status).toBe(200);
  const done = await desktopApi("POST", "/api/inbox/approve-all/apply", { batchId: shown.body.batchId, requestIds: (shown.body.eligible as any[]).map((c) => c.requestId) });
  const open: string[] = [];
  for (const card of cards) if ((await cardById(card.threadId, card.requestId))?.answered !== "allow") open.push(card.requestId);
  return { approved: done.body?.approved, open };
}

describe("Approve all over the owner's own routine cards (c25)", () => {
  beforeAll(async () => {
    const port = await freePortBlock([0, 1], 18_799, 200);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_CLI, 0o755);
    home = makeTestHome("murage-approve-all-routine-");
    telegramDir = join(home, "telegram-fixture");
    mkdirSync(telegramDir, { recursive: true });
    expect(() => assertSafeToWipe(home)).not.toThrow();
    mkdirSync(join(home, ".murage"), { recursive: true });
    writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({
      instances: {
        echoer: {
          driver: "grokAgent",
          environment: sessionBoundAcpPermissionEnvironment({ FAKE_ACP_MODE: "permission" }),
          config: { cli: FAKE_CLI, fullAuto: false },
        },
        builder: {
          driver: "grokAgent",
          environment: sessionBoundAcpPermissionEnvironment({ FAKE_ACP_MODE: "permission", FAKE_ACP_PERMISSION_COMMAND: BUILD }),
          config: { cli: FAKE_CLI, fullAuto: false },
        },
      },
    }));
    // this disposable server launches only fake ACP children
    child = spawn(process.execPath, ["--import", "data:text/javascript,globalThis[Symbol.for('murage.hostPower.testUnwrapped')]=true;",
      "--import", pathToFileURL(join(SERVER_DIR, "testing", "telegram-fetch-preload.mjs")).href, join(SERVER_DIR, "index.ts")], {
      windowsHide: true,
      cwd: join(SERVER_DIR, ".."),
      env: { ...fixturePlatformEnv(),
        NODE_ENV: "test",
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        HOME: home,
        USERPROFILE: home,
        MURAGE_PORT: String(port),
        MURAGE_WEBHOOK_PORT: String(port + 1),
        MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
        FAKE_TELEGRAM_DIR: telegramDir,
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    child.stdout!.resume(); // read, or on Windows the server waits at its next log line once the pipe is full
    child.stderr!.on("data", (c) => (stderr += c));
    const deadline = Date.now() + 150_000;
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
  }, 180_000);

  afterAll(async () => {
    await stopFixtureServer(child);
    await removeTempDir(home);
  });

  it("one press over 30 routine cards on screen answers all 30", async () => {
    const cards: Array<{ threadId: string; requestId: string }> = [];
    for (let n = 1; n <= CARDS; n += 1) cards.push(await runCard(await ownerRoutine(n)));
    expect(await approveAllOver(cards)).toEqual({ approved: CARDS, open: [] }); // C25-WITNESS
  }, 600_000);

  // fd-deleteaudit-1025 7.3 c25, the named witness: a scheduled run of each of 30 of the owner's own routines leaves 30 cards
  // (nobody pressed Run: the routine manager's tick starts them, spread over a minute and under its automatic-run cap)
  it("scheduled runs of the owner's own routines leave 30 cards; one press answers all 30", async () => {
    const routines: Array<{ routineId: string }> = [];
    for (let n = 1; n <= CARDS; n += 1) routines.push(await ownerRoutine(100 + n, true));
    const cards: Array<{ threadId: string; requestId: string }> = [];
    for (const routine of routines) cards.push(await runCard(routine, 300_000));
    expect(await approveAllOver(cards)).toEqual({ approved: CARDS, open: [] }); // C25-SCHEDULED
  }, 900_000);

  it("the owner's own Telegram message starts a channel run; Approve all takes its card", async () => {
    const created = await desktopApi("POST", "/api/bots", { name: "Paired", modelSelection: { instanceId: "builder", model: "fake-model" } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string; threadId: string };
    // Telegram pairs only with the workspace Chief; Ask mode, so the run's engine waits on a card
    expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, chiefOfStaff: true, chiefScope: "workspace", autoApprove: false, autoReview: "off" })).status).toBe(200);
    expect((await desktopApi("PATCH", "/api/config", { telegram: { botToken: TELEGRAM_TOKEN } })).status).toBe(200);
    const pair = await desktopApi("POST", "/api/telegram/pair", { targetBotId: bot.id });
    expect(pair.status, JSON.stringify(pair.body)).toBe(200);
    arrives(1, `/pair ${pair.body.code}`);
    expect(await poll(async () => (await desktopApi("GET", "/api/telegram/status")).body.paired || null, 20_000), "never paired").toBe(true);
    const bindings = (await desktopApi("POST", "/api/memory/action", { action: "humans" })).body.bindings as Array<{ id: string; revision: number }>;
    expect((await desktopApi("POST", "/api/memory/action", { action: "human-link", bindingId: bindings[0]!.id, expectedRevision: bindings[0]!.revision, as: "owner" })).status).toBe(200);
    arrives(2, "build the site");
    const run = await poll(async () => ((await desktopApi("GET", "/api/routines")).body.runs as any[]).find((r) => r.triggerSource === "channel" && r.botId === bot.id && r.threadId) ?? null, 60_000);
    expect(run, `no channel run. stderr: ${stderr.slice(-1500)}`).not.toBeNull();
    const card = await poll(() => liveCard(run.threadId), 60_000);
    expect(card, `the channel run raised no card. run: ${JSON.stringify(((await desktopApi("GET", "/api/routines")).body.runs as any[]).find((r) => r.id === run.id))} thread: ${JSON.stringify((await threadMessages(run.threadId)).slice(-6).map((m) => ({ kind: m.kind, role: m.role, text: String(m.text ?? "").slice(0, 160), card: m.card ? { requestId: m.card.requestId, answered: m.card.answered, title: m.card.title } : undefined })))} stderr: ${stderr.slice(-1500)}`).not.toBeNull();
    // the card says who started the turn: the owner, through the owner's own channel; nobody was at the desktop
    expect(card.cardClass).toMatchObject({ unattended: true, origin: "owner-channel" });
    const query = new URLSearchParams({ view: SCREEN.view, query: SCREEN.query, page: "0", pageSize: String(SCREEN.pageSize), includeSnoozed: "false" });
    expect(await poll(async () => ((await desktopApi("GET", `/api/inbox?${query}`)).body?.items as any[] ?? []).some((item) => item.link?.threadId === run.threadId) || null, 30_000), "the Inbox never listed the card").toBe(true);
    const shown = await desktopApi("POST", "/api/inbox/approve-all/preview", { screen: SCREEN });
    expect(shown.status).toBe(200);
    const excluded = (shown.body.excluded as any[]).find((c) => c.requestId === card.requestId)?.reasonKey ?? null;
    const ticked = (shown.body.eligible as any[]).map((c) => c.requestId).filter((id: string) => id === card.requestId);
    if (shown.body.batchId && ticked.length) await desktopApi("POST", "/api/inbox/approve-all/apply", { batchId: shown.body.batchId, requestIds: ticked });
    expect({ excluded, answered: (await cardById(run.threadId, card.requestId))?.answered ?? null }).toEqual({ excluded: null, answered: "allow" }); // C25-CHANNEL
  }, 240_000);
});
