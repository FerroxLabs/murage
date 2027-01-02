// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// LEDGER-1026 H80 (c) (MAIN-RULING :19989, owner q1026-h22b; consumer q1026-int): an engine cancel of a tool call whose ask waits
// on the owner's card withdraws that card silently, through the path a closed connection already uses (server/index.ts
// request.resolved -> the decision service settles the engine card 'cancelled': server/decision/implementation.ts:579 labels it
// "Cancelled", dismissed, orphaned, canonical "unavailable" at :561; no new copy). Its Needs-you attention settles, the owner can no
// longer approve it, and the engine's next ask opens a fresh card.
// The engine is the fake Claude CLI: the permission fixture asks through the real permission proxy the claude driver mounts, and
// FAKE_CLAUDE_PERM_CANCEL_GATE makes it send notifications/cancelled for that ask, then ask again.
// RED on bde6c169a6 (dev/1026-next, LF03): the proxy drops the cancel, so the withdrawn card stays open in Needs you and still takes an Allow.
// The question row (Claude's AskUserQuestion, which the CLI routes through the same permission proxy; server/permission-proxy.ts
// isClaudeQuestion) settles through the question branch of request.resolved instead: a question the owner did not answer stays
// visible as Expired (index.ts expireQuestionCard, the Stop path's own label), takes no late answer, and leaves Needs you.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const MARKER = "h80-withdrawn-card";
// The display grammar of the fixture's two questions (DEFAULT_AUQ): "Summary", then "Intro" + "Findings".
const ANSWERS = [{ questionHandle: "q.0", optionHandles: ["o.0.0"] }, { questionHandle: "q.1", optionHandles: ["o.1.0", "o.1.1"] }];

interface MessageView { id: string; text?: string; card?: { requestHandle?: string; requestId?: string; answered?: string; dismissed?: boolean; expired?: boolean; questions?: unknown[] } }
interface BotView { id: string; threadId: string; busy: boolean }
interface AttentionCounts { scopes: number; cards: number; requests: number; waits: number; holds: number }

describe("H80: an engine cancel withdraws the card waiting on the owner", () => {
  let child: ChildProcess | undefined;
  let home: string;
  let base: string;
  let gate: string;
  let statsFile: string;
  let stderr = "";
  let desktopHeaders: Record<string, string> = {};

  const request = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await fetch(`${base}${path}`, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() as any };
  };
  const api = (method: string, path: string, body?: unknown) => request(method, path, body);
  const desktopApi = (method: string, path: string, body?: unknown) => request(method, path, body, desktopHeaders);
  const messagesOf = async (threadId: string): Promise<MessageView[]> =>
    (await desktopApi("GET", `/api/threads/${threadId}/messages?limit=50`)).body.messages as MessageView[];
  /** The server's retained approval-attention counts (Needs you), from a sample it wrote after this call began. */
  const attentionCounts = async (): Promise<AttentionCounts> => {
    const from = Date.now();
    let sample: (AttentionCounts & { at: number }) | undefined;
    await expect.poll(() => {
      try { sample = JSON.parse(readFileSync(statsFile, "utf8")); } catch { return false; }
      return sample!.at > from;
    }, { timeout: 5_000, interval: 20 }).toBe(true);
    const { scopes, cards, requests, waits, holds } = sample!;
    return { scopes, cards, requests, waits, holds };
  };

  beforeAll(async () => {
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_CLAUDE, 0o755);
    home = mkdtempSync(join(tmpdir(), "murage-h80-card-"));
    gate = join(home, "cancel-gate");
    statsFile = join(home, "attention-stats.json");
    mkdirSync(join(home, ".murage"), { recursive: true });
    writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({
      instances: {
        claude: {
          driver: "claudeAgent",
          environment: { FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_PERM_INPUT: JSON.stringify({ command: `touch ./${MARKER}` }), FAKE_CLAUDE_PERM_CANCEL_GATE: gate },
          config: { cli: FAKE_CLAUDE },
        },
      },
    }));
    child = spawn(process.execPath, [...fakeEngineImportArgs(), "--import", pathToFileURL(join(SERVER_DIR, "testing", "attention-stats-preload.mjs")).href, join(SERVER_DIR, "index.ts")], {
      windowsHide: true,
      cwd: join(SERVER_DIR, ".."),
      env: { ...powerBlockTestEnv(),
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        HOME: home,
        USERPROFILE: home,
        NODE_ENV: "test",
        MURAGE_ENGINE_EXCLUSION_PATH: process.env.MURAGE_ENGINE_EXCLUSION_PATH,
        MURAGE_PORT: String(port),
        MURAGE_WEBHOOK_PORT: String(port + 1),
        MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
        MURAGE_TEST_ATTENTION_STATS: statsFile,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.resume(); // unread, a full pipe stops the server on Windows
    child.stderr!.on("data", chunk => (stderr += chunk));
    const deadline = Date.now() + 30_000;
    for (;;) {
      try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    const proof = await api("GET", "/api/desktop-secret");
    expect(proof.status).toBe(200);
    desktopHeaders = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  }, 40_000);

  afterAll(async () => {
    if (gate) writeFileSync(gate, "go");
    if (child) await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it("the withdrawn card leaves Needs you unanswered and takes no Allow; the engine's next ask opens a fresh card", async () => {
    const modelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
    const created = await api("POST", "/api/bots", { name: "Withdrawn ask", modelSelection, requireAvailableModel: true });
    expect(created.status).toBe(201);
    const bot = created.body.bot as BotView;
    expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { modelSelection, computer: "off", autoApprove: false, autoReview: "off" })).status).toBe(200);
    if (existsSync(gate)) unlinkSync(gate);
    expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { text: `__fixture_permission_tool__ ${MARKER}` })).status).toBe(202);
    const openCards = async () => (await messagesOf(bot.threadId)).filter(message => message.card?.requestHandle && !message.card.answered);
    await expect.poll(async () => (await openCards()).length, { timeout: 30_000 }).toBe(1);
    const held = (await openCards())[0]!;
    await expect.poll(async () => (await attentionCounts()).holds, { timeout: 10_000 }).toBe(1);

    // The engine withdraws the ask (notifications/cancelled to the permission proxy), then asks again.
    writeFileSync(gate, "go");
    const fresh = async () => (await messagesOf(bot.threadId)).find(message => message.card?.requestHandle && message.id !== held.id);
    await expect.poll(async () => Boolean(await fresh()), { timeout: 20_000 }).toBe(true);
    await expect.poll(async () => (await messagesOf(bot.threadId)).find(message => message.id === held.id)?.card?.answered, { timeout: 5_000 }).toBe("Cancelled").catch(() => { /* asserted below with its message */ });
    const withdrawn = (await messagesOf(bot.threadId)).find(message => message.id === held.id)?.card;
    expect({ answered: withdrawn?.answered, dismissed: withdrawn?.dismissed }, "the withdrawn card closed unanswered, out of Needs you").toEqual({ answered: "Cancelled", dismissed: true });
    expect(withdrawn).toMatchObject({ settledOutcome: "closed" });
    const late = await desktopApi("POST", `/api/bots/${bot.id}/respond`, { requestHandle: held.card!.requestHandle, action: "allow" });
    const after = (await messagesOf(bot.threadId)).find(message => message.id === held.id)?.card?.answered;
    expect({ took: late.status === 200, answered: after }, "an Allow on the withdrawn card records no approval").toEqual({ took: false, answered: "Cancelled" });
    // Settled entries stay retained until the turn ends (approval-attention.ts settleEntry), so Needs you is what still holds the
    // bot's "waiting on you" and the request waits: the fresh card only.
    const needsYou = async () => { const now = await attentionCounts(); return { holds: now.holds, waits: now.waits }; };
    await expect.poll(needsYou, { timeout: 5_000 }).toEqual({ holds: 1, waits: 1 }).catch(() => { /* asserted below with its message */ });
    expect(await needsYou(), "only the fresh card waits in Needs you").toEqual({ holds: 1, waits: 1 });

    // The fresh card is a live ask: the owner's Allow reaches the engine and the turn ends.
    const next = (await fresh())!;
    expect(next.card?.answered, "the next ask opens a fresh, open card").toBeUndefined();
    expect((await desktopApi("POST", `/api/bots/${bot.id}/respond`, { requestHandle: next.card!.requestHandle, action: "allow" })).status).toBe(200);
    await expect.poll(async () => (await messagesOf(bot.threadId)).some(message => message.text?.includes("permission: allowed")), { timeout: 20_000 }).toBe(true);
    await expect.poll(async () => { const now = await attentionCounts(); return { holds: now.holds, waits: now.waits }; }, { timeout: 10_000 }).toEqual({ holds: 0, waits: 0 });
  }, 120_000);

  it("a withdrawn question card expires unanswered and takes no late answer; the engine's next question opens a fresh card", async () => {
    const modelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
    const created = await api("POST", "/api/bots", { name: "Withdrawn question", modelSelection, requireAvailableModel: true });
    expect(created.status).toBe(201);
    const bot = created.body.bot as BotView;
    expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { modelSelection, computer: "off", autoApprove: false, autoReview: "off" })).status).toBe(200);
    if (existsSync(gate)) unlinkSync(gate);
    // Needs you counts relative to this row's start (whatever an earlier row left open), so the row stands alone.
    const start = await attentionCounts();
    expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { text: "__fixture_ask_user_question__" })).status).toBe(202);
    const questions = async () => (await messagesOf(bot.threadId)).filter(message => message.card?.questions?.length);
    const openQuestions = async () => (await questions()).filter(message => !message.card!.answered);
    await expect.poll(async () => (await openQuestions()).length, { timeout: 30_000 }).toBe(1);
    const held = (await openQuestions())[0]!;
    await expect.poll(async () => (await attentionCounts()).holds, { timeout: 10_000 }).toBe(start.holds + 1);

    // The engine withdraws the question (notifications/cancelled to the permission proxy), then asks it again.
    writeFileSync(gate, "go");
    const fresh = async () => (await questions()).find(message => message.id !== held.id);
    await expect.poll(async () => Boolean(await fresh()), { timeout: 20_000 }).toBe(true);
    const heldCard = async () => (await messagesOf(bot.threadId)).find(message => message.id === held.id)?.card;
    await expect.poll(async () => (await heldCard())?.expired, { timeout: 5_000 }).toBe(true).catch(() => { /* asserted below with its message */ });
    const withdrawn = await heldCard();
    expect({ answered: withdrawn?.answered, expired: withdrawn?.expired }, "the withdrawn question expired unanswered").toEqual({ answered: "expired", expired: true });
    expect(withdrawn).toMatchObject({ settledOutcome: "expired" });
    const late = await desktopApi("POST", `/api/bots/${bot.id}/respond`, { requestHandle: held.card!.requestHandle, action: "answer", answers: ANSWERS });
    expect({ took: late.status === 200, answered: (await heldCard())?.answered }, "a late answer on the withdrawn question records nothing").toEqual({ took: false, answered: "expired" });
    const needsYou = async () => { const now = await attentionCounts(); return { holds: now.holds, waits: now.waits }; };
    await expect.poll(needsYou, { timeout: 5_000 }).toEqual({ holds: start.holds + 1, waits: start.waits + 1 }).catch(() => { /* asserted below with its message */ });
    expect(await needsYou(), "only the fresh question waits in Needs you").toEqual({ holds: start.holds + 1, waits: start.waits + 1 });

    // The fresh question is live: the owner's answer reaches the engine and the turn ends.
    const next = (await fresh())!;
    expect(next.card?.answered, "the next question opens a fresh, open card").toBeUndefined();
    expect((await desktopApi("POST", `/api/bots/${bot.id}/respond`, { requestHandle: next.card!.requestHandle, action: "answer", answers: ANSWERS })).status).toBe(200);
    await expect.poll(async () => (await messagesOf(bot.threadId)).some(message => message.text?.includes("Your questions have been answered")), { timeout: 20_000 }).toBe(true);
    await expect.poll(needsYou, { timeout: 10_000 }).toEqual({ holds: start.holds, waits: start.waits });
  }, 120_000);
});
