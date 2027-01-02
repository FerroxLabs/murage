// End-to-end settlement after a Claude child's late close or pre-accept exit.
// A confirmed Stop waits for the captured child to close before releasing
// the conversation (fe17d8991c). The fake holds the close until the fixture
// observes the pending Stop, then the owner edits into a fresh session or
// sends the next message on the saved session.
//
// MAIN :25570: a mounted owner turn spends its admission on the first launch.
// The transient pre-accept exit ends visibly and releases the conversation,
// so the owner's next send runs once. Driver-level U-17 tests still prove
// the unmounted and draft-only relaunches that hold the logical turn ID.
//
// A separate owner resend holds the workspace lease while it runs, then
// releases that lease so the owner's Save and one queued Telegram reply land.
// The Telegram fetch fixture runs without an endpoint override.
// Each fake Claude instance has its own fixture environment and launch state.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const TELEGRAM_PRELOAD = pathToFileURL(join(SERVER_DIR, "testing", "telegram-fetch-preload.mjs")).href;
const DESKTOP_SECRET = "0123456789abcdef".repeat(4);
const DESKTOP_HEADERS = { "x-murage-surface": "desktop", "x-murage-surface-secret": DESKTOP_SECRET } as const;
// The pre-accept fixture exits without reading stdin. A prompt larger than
// the pipe buffer guarantees the write cannot complete before that exit.
const PRE_ACCEPT_PROMPT = "x".repeat(1000 * 1024);

interface BotView { id: string; threadId: string; busy: boolean; tasks?: Array<{ threadId?: string; activity?: string; waitingFor?: { resource: string } }> }
interface MessageView { id: string; role: string; kind: string; text?: string; turnId?: string; tool?: { name: string; ok?: boolean } }
interface RoutineRunView { id: string; status: string; triggerSource?: string; botId: string; threadId?: string; output?: string; error?: string }
interface Reply { status: number; body: any }
// Telegram fixture identities: the paired owner's private chat with bot 123.
const TELEGRAM_OWNER = 777;
const TELEGRAM_TOKEN = "123:abcdefghijklmnopqrstuvwxyz123456";
const telegramMessage = (updateId: number, text: string) => ({
  update_id: updateId,
  message: { message_id: updateId, date: 1_700_000_000 + updateId, text, from: { id: TELEGRAM_OWNER, is_bot: false }, chat: { id: TELEGRAM_OWNER, type: "private" } },
});

describe("direct run settlement across a late close and a pre-accept exit", () => {
  let child: ChildProcess;
  let home: string;
  let base: string;
  let stderr = "";
  let stopDump: string;
  let retryDump: string;
  let retryLaunches: string;
  let finishGateDir: string;
  let stopGate: string;
  let telegramDir: string;

  const request = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<Reply> => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() };
  };
  const api = (method: string, path: string, body?: unknown) => request(method, path, body);
  const desktopApi = (method: string, path: string, body?: unknown) => request(method, path, body, DESKTOP_HEADERS);
  const botView = async (id: string): Promise<BotView | undefined> =>
    (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: BotView) => bot.id === id);
  const busy = async (id: string) => (await botView(id))?.busy;
  const messagesOf = async (threadId: string): Promise<MessageView[]> =>
    (await desktopApi("GET", `/api/threads/${threadId}/messages?limit=50`)).body.messages;
  const readJsonFileWhenReady = async <T,>(file: string, timeout: number): Promise<T> => {
    let parsed: unknown;
    await expect.poll(() => {
      try { parsed = JSON.parse(readFileSync(file, "utf8")); return true; } catch { return false; }
    }, { timeout, interval: 50 }).toBe(true);
    return parsed as T;
  };
  const makeBot = async (instanceId: string, name: string) => {
    const modelSelection = { instanceId, model: "claude-sonnet-5" };
    const created = await api("POST", "/api/bots", { name, modelSelection, requireAvailableModel: true });
    expect(created.status).toBe(201);
    const bot = created.body.bot as BotView;
    expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { modelSelection, computer: "off" })).status).toBe(200);
    return bot;
  };

  beforeAll(async () => {
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_CLAUDE, 0o755);
    home = mkdtempSync(join(tmpdir(), "murage-late-close-"));
    mkdirSync(join(home, ".murage"), { recursive: true });
    finishGateDir = join(home, "finish-fake");
    mkdirSync(finishGateDir);
    stopGate = join(home, "stop-gate");
    writeFileSync(stopGate, "");
    stopDump = join(home, "stop-dump.json");
    retryDump = join(home, "retry-dump.json");
    retryLaunches = join(home, "retry-launches");
    telegramDir = join(home, "telegram-fixture");
    mkdirSync(telegramDir);
    writeFileSync(
      join(home, ".murage", "config.json"),
      JSON.stringify({
        instances: {
          // Shape 1: a turn that runs until Stop, and a child that takes a
          // moment to close after SIGTERM (Windows: taskkill /F ends it at
          // once, and its close is asynchronous by nature).
          claude: {
            driver: "claudeAgent",
            // a finished turn's process stays warm and takes the next one:
            // it dumps every turn so the follow-up is seen there too
            environment: { FAKE_CLAUDE_MODE: "hang", FAKE_CLAUDE_DUMP: stopDump, FAKE_CLAUDE_DUMP_EACH_TURN: "1", FAKE_CLAUDE_FINISH_GATE_DIR: finishGateDir, FAKE_CLAUDE_SIGTERM_DELAY_MS: "1", FAKE_CLAUDE_SIGTERM_GATE: stopGate },
            config: { cli: FAKE_CLAUDE, permissionMode: "bypassPermissions" },
          },
          // Shape 2: the first launch exits without accepting the prompt.
          // The owner's next turn can reply or hold at the fixture gate.
          claudeRetry: {
            driver: "claudeAgent",
            environment: {
              FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_DUMP: retryDump, FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS: "1",
              FAKE_CLAUDE_PRE_ACCEPT_STDERR: 'claude: API error: read ECONNRESET\n[io-census] {"OWNED_NODE":0,"ENGINE_EXCLUDED":0,"UNMAPPED_NODE":1}',
              FAKE_CLAUDE_STATE: retryLaunches, FAKE_CLAUDE_RETRY_SCALE: "0.001", FAKE_CLAUDE_FINISH_GATE_DIR: finishGateDir,
            },
            config: { cli: FAKE_CLAUDE, permissionMode: "bypassPermissions" },
          },
        },
      }),
    );
    child = spawn(process.execPath, ["--import", TELEGRAM_PRELOAD, join(SERVER_DIR, "index.ts")], {
      windowsHide: true,
      cwd: join(SERVER_DIR, ".."),
      env: {
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        HOME: home,
        USERPROFILE: home,
        MURAGE_PORT: String(port),
        MURAGE_WEBHOOK_PORT: String(port + 1),
        MURAGE_DEV_DESKTOP_SECRET: DESKTOP_SECRET,
        FAKE_TELEGRAM_DIR: telegramDir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.resume(); // unread, a full pipe stops the server on Windows
    child.stderr!.on("data", (c) => (stderr += c));
    const deadline = Date.now() + 30_000;
    for (;;) {
      try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
      if (child.exitCode !== null) throw new Error(`server exited ${child.exitCode}. stderr:\n${stderr}`);
      await new Promise((r) => setTimeout(r, 150));
    }
  }, 40_000);

  afterAll(async () => {
    if (child) await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  /** The late close is staged with FAKE_CLAUDE_SIGTERM_DELAY_MS, a child that
   * lingers after SIGTERM. On Windows a stop is TerminateProcess: the child is
   * gone at once, so there is no late close to stage (0.1.61 Windows VM). */
  const lateCloseCannotBeStaged = process.platform === "win32";
  /** Observe the interrupted process while its close is held, then release it
   * and wait for the same Stop request to confirm. */
  const stopMidTurn = async (bot: BotView, text: string) => {
    rmSync(stopDump, { force: true });
    const sent = await desktopApi("POST", `/api/bots/${bot.id}/messages`, { text });
    expect(sent.status).toBe(202);
    const launched = await readJsonFileWhenReady<{ pid: number }>(stopDump, 20_000);
    rmSync(stopGate, { force: true });
    rmSync(stopGate + ".seen", { force: true });
    const stop = desktopApi("POST", `/api/bots/${bot.id}/interrupt`);
    let stopAnswered = false;
    void stop.then(() => { stopAnswered = true; }, () => { stopAnswered = true; });
    try {
      await expect.poll(() => existsSync(stopGate + ".seen"), { timeout: 5000 }).toBe(true);
      expect(process.kill(launched.pid, 0)).toBe(true);
      expect(await busy(bot.id)).toBe(true);
      expect(stopAnswered).toBe(false);
    } finally { writeFileSync(stopGate, ""); }
    expect((await stop).status).toBe(200);
    expect(() => process.kill(launched.pid, 0)).toThrow(expect.objectContaining({ code: "ESRCH" }));
    await expect.poll(() => busy(bot.id), { timeout: 5_000 }).toBe(false);
    return { pid: launched.pid, messageId: sent.body.message.id as string };
  };
  /** The replacement starts with the expected cursor and owns the thread until it finishes. */
  const replacementRunsAndFinishes = async (bot: BotView, stoppedPid: number, userText: string, resumed: boolean) => {
    const second = await readJsonFileWhenReady<{ pid: number; argv: string[] }>(stopDump, 20_000);
    expect(second.pid).not.toBe(stoppedPid);
    await expect.poll(() => { try { process.kill(stoppedPid, 0); return false; } catch { return true; } }, { timeout: 10_000 }).toBe(true);
    expect(second.argv.includes("--resume")).toBe(resumed);
    expect(await busy(bot.id)).toBe(true);
    writeFileSync(join(finishGateDir, String(second.pid)), "finish");
    await expect.poll(() => busy(bot.id), { timeout: 15_000 }).toBe(false);
    const messages = await messagesOf(bot.threadId);
    expect(messages.map((message) => message.tool?.name ?? "").filter((name) => name.startsWith("error:"))).toEqual([]);
    expect(messages.some((message) => message.role === "user" && message.text === userText)).toBe(true);
    // and the thread takes the next message at once — no phantom run
    rmSync(stopDump, { force: true });
    const again = await desktopApi("POST", `/api/bots/${bot.id}/messages`, { text: "one more" });
    expect(again.status).toBe(202);
    expect(again.body.queued).not.toBe(true);
    const third = await readJsonFileWhenReady<{ pid: number }>(stopDump, 20_000);
    writeFileSync(join(finishGateDir, String(third.pid)), "finish");
    await expect.poll(() => busy(bot.id), { timeout: 15_000 }).toBe(false);
  };

  it.skipIf(lateCloseCannotBeStaged)("runs an edited message on a fresh session after the pending Stop confirms the child closed", async () => {
    const bot = await makeBot("claude", "Stop then edit");
    try {
      const stopped = await stopMidTurn(bot, "hold this");
      // Editing the stopped message rewinds the thread.
      rmSync(stopDump, { force: true });
      expect((await desktopApi("POST", `/api/bots/${bot.id}/messages/${stopped.messageId}/edit`, { text: "hold this, corrected" })).status).toBe(202);
      await replacementRunsAndFinishes(bot, stopped.pid, "hold this, corrected", false);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
    }
  }, 90_000);

  it.skipIf(lateCloseCannotBeStaged)("runs the next message on the resumed session after the pending Stop confirms the child closed", async () => {
    // Memory off pins the saved-cursor path (as in folder-trust-api (7)).
    expect((await desktopApi("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
    const bot = await makeBot("claude", "Stop then resend");
    try {
      const stopped = await stopMidTurn(bot, "hold this");
      rmSync(stopDump, { force: true });
      expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { text: "and now this" })).status).toBe(202);
      await replacementRunsAndFinishes(bot, stopped.pid, "and now this", true);
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
      await desktopApi("POST", "/api/memory/action", { action: "configure", mode: "active" });
    }
  }, 90_000);

  async function expectFailedLaunch(bot: BotView) {
    writeFileSync(retryLaunches, "0");
    rmSync(retryDump, { force: true });
    expect((await desktopApi("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: PRE_ACCEPT_PROMPT })).status).toBe(202);
    await expect.poll(() => busy(bot.id), { timeout: 15_000, interval: 100 }).toBe(false);
    expect(readFileSync(retryLaunches, "utf8")).toBe("1");
    expect(existsSync(retryDump)).toBe(false);
    expect((await botView(bot.id))?.tasks?.[0]?.activity).toBe("idle");
    const rows = await messagesOf(bot.threadId);
    expect(rows.filter(message => message.kind === "activity" && message.tool?.ok === false).map(message => message.tool?.name)).toEqual([
      "error: Claude closed (exit code 5) before it got your message: claude: API error: read ECONNRESET",
    ]);
    expect(rows.filter(message => message.role === "bot" && message.kind === "text" && message.turnId)).toEqual([]);
  }

  async function expectResentReply(bot: BotView, text: string, reply: string) {
    await expect.poll(() => busy(bot.id), { timeout: 20_000, interval: 100 }).toBe(false);
    const rows = await messagesOf(bot.threadId);
    expect(rows.filter(message => message.role === "user" && message.text === text)).toHaveLength(1);
    expect(rows.filter(message => message.role === "bot" && message.kind === "text" && message.turnId)).toEqual([
      expect.objectContaining({ text: reply, turnId: expect.any(String) }),
    ]);
  }

  it("settles a mounted pre-accept exit and runs the owner's next send once", async () => {
    const bot = await makeBot("claudeRetry", "Failed launch");
    try {
      await expectFailedLaunch(bot);
      const again = await desktopApi("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "follow-up" });
      expect(again.status).toBe(202);
      expect(again.body.queued).not.toBe(true);
      await expectResentReply(bot, "follow-up", "hello from fake claude");
      expect(readFileSync(retryLaunches, "utf8")).toBe("2");
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
    }
  }, 90_000);

  it("after the owner resends, the save lands and the Telegram message queued during that turn is delivered", async () => {
    const project = join(home, "project");
    mkdirSync(project, { recursive: true });
    const note = join(project, "notes.md");
    const NOTE = "# Notes\n", EDIT = "# Notes\n\nEdited after the owner sent again.\n";
    writeFileSync(note, NOTE);
    // Memory off: an active memory would recall the held turn's prompt — the
    // fixture marker included — into the channel turn's context, and the
    // fake would hold that turn too. Nothing here is about memory.
    expect((await desktopApi("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
    const bot = await makeBot("claudeRetry", "Sent again, then Save");
    const scopeQuery = `botId=${encodeURIComponent(bot.id)}&threadId=${encodeURIComponent(bot.threadId)}`;
    const save = (requestId: string, baseRevision: string) => desktopApi("POST", "/api/workspace-files/write", {
      scope: { botId: bot.id, threadId: bot.threadId }, relativePath: "notes.md", baseRevision, requestId, content: EDIT, bom: false,
    });
    const telegramSent = (): Array<{ chatId: string; text: string }> => {
      const file = join(telegramDir, "sent.jsonl");
      return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
    };
    const telegramUpdates: unknown[] = [];
    const telegramArrives = (update: unknown) => {
      telegramUpdates.push(update);
      const staged = join(telegramDir, "updates.json.tmp");
      writeFileSync(staged, JSON.stringify(telegramUpdates));
      renameSync(staged, join(telegramDir, "updates.json"));
    };
    const channelRuns = async (): Promise<RoutineRunView[]> =>
      ((await api("GET", "/api/routines")).body.runs as RoutineRunView[]).filter((run) => run.triggerSource === "channel" && run.botId === bot.id);
    try {
      expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { cwd: project })).status).toBe(200);
      // Pair Telegram with this bot: the owner answers the pairing code from
      // their private chat, and the channel polls it up.
      expect((await desktopApi("PATCH", "/api/config", { telegram: { botToken: TELEGRAM_TOKEN } })).status).toBe(200);
      // Telegram pairs only with the current workspace Chief.
      expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { chiefOfStaff: true, chiefScope: "workspace" })).status).toBe(200);
      const pair = await desktopApi("POST", "/api/telegram/pair", { targetBotId: bot.id });
      expect(pair.status).toBe(200);
      telegramArrives(telegramMessage(1, `/pair ${pair.body.code}`));
      await expect.poll(async () => (await desktopApi("GET", "/api/telegram/status")).body.paired, { timeout: 15_000, interval: 100 }).toBe(true);
      // Channel messages run only for a linked person: link the verified
      // pairing sender as the workspace owner, as the owner does in settings.
      const bindings = (await desktopApi("POST", "/api/memory/action", { action: "humans" })).body.bindings as Array<{ id: string; revision: number }>;
      expect(bindings).toHaveLength(1);
      expect((await desktopApi("POST", "/api/memory/action", { action: "human-link", bindingId: bindings[0]!.id, expectedRevision: bindings[0]!.revision, as: "owner" })).status).toBe(200);

      await expectFailedLaunch(bot);
      const resend = "Send again __fixture_hold_authority__";
      const again = await desktopApi("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: resend });
      expect(again.status, JSON.stringify(again.body)).toBe(202);
      const running = await readJsonFileWhenReady<{ pid: number }>(retryDump, 20_000);
      expect(readFileSync(retryLaunches, "utf8")).toBe("2");
      expect(await busy(bot.id)).toBe(true);
      // The owner's message arrives while the turn runs: it takes a free
      // thread slot in its own conversation and waits, visibly, for the
      // project folder the running turn is writing in.
      const channelText = "status please";
      telegramArrives(telegramMessage(2, channelText));
      await expect.poll(async () => (await channelRuns()).map((run) => run.status), { timeout: 15_000, interval: 100 }).toEqual(["running"]);
      const [waitingRun] = await channelRuns();
      await expect.poll(async () => (await botView(bot.id))?.tasks?.find((task) => task.threadId === waitingRun!.threadId)?.waitingFor?.resource, { timeout: 15_000, interval: 100 }).toBe("working-folder");
      // A live turn refuses the owner's save at once: the writer lease is
      // held for the whole turn.
      const opened = await desktopApi("GET", `/api/workspace-files/read?${scopeQuery}&path=notes.md`);
      expect(opened.status).toBe(200);
      const refused = await save("save-during-turn", opened.body.revision);
      expect(refused.status).toBe(423);
      expect(refused.body.code).toBe("bot-writing");
      expect(readFileSync(note, "utf8")).toBe(NOTE);

      writeFileSync(join(finishGateDir, String(running.pid)), "finish");
      await expectResentReply(bot, resend, "Fixture turn finished.");
      expect((await botView(bot.id))?.tasks?.[0]?.activity).toBe("idle");
      const saved = await save("save-after-resend", opened.body.revision);
      expect(saved.status).toBe(200);
      expect(saved.body).toMatchObject({ requestId: "save-after-resend", previousRevision: opened.body.revision, relativePath: "notes.md" });
      expect(readFileSync(note, "utf8")).toBe(EDIT);
      // The waiting channel delivery ran once the folder was free, and its
      // reply reaches the owner's chat.
      await expect.poll(async () => (await channelRuns()).map((run) => run.status), { timeout: 30_000, interval: 100 }).toEqual(["completed"]);
      const [delivered] = await channelRuns();
      expect(delivered).toMatchObject({ output: "hello from fake claude" });
      // A linked channel sender converses in its own principal-bound task of the
      // same bot (human-principals.ts humanTask), not in the desktop thread.
      expect(delivered.threadId).not.toBe(bot.threadId);
      expect(((await botView(bot.id))?.tasks as Array<{ threadId?: string }> | undefined)?.some((task) => task.threadId === delivered.threadId)).toBe(true);
      // The pairing reply asked the owner to link the account first (done above).
      await expect.poll(() => telegramSent().at(-1), { timeout: 15_000, interval: 100 }).toEqual({ chatId: String(TELEGRAM_OWNER), text: "hello from fake claude" });
      expect(telegramSent().map((sent) => sent.text)).toEqual([expect.stringContaining("link this channel account in Murage Settings"), "hello from fake claude"]);
      const messages = await messagesOf(delivered.threadId!);
      expect(messages.map((message) => message.tool?.name ?? "").filter((name) => name.startsWith("error:"))).toEqual([]);
      const channelTurn = await readJsonFileWhenReady<{ prompt: unknown }>(retryDump, 20_000);
      expect((JSON.stringify(channelTurn.prompt) ?? "").split(channelText)).toHaveLength(2);
      expect(JSON.stringify(messages)).not.toContain(channelText);
      const markers = messages.filter(message => message.role === "bot" && message.kind === "activity" && message.text === "«redacted»");
      expect(markers).toHaveLength(1);
      const replyIndex = messages.findIndex(message => message.role === "bot" && message.kind === "text" && message.text === delivered.output);
      expect(replyIndex).toBeGreaterThan(messages.indexOf(markers[0]!));
    } finally {
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await desktopApi("POST", "/api/telegram/revoke");
      await desktopApi("PATCH", "/api/config", { telegram: { botToken: "", targetBotId: "" } });
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
      await desktopApi("POST", "/api/memory/action", { action: "configure", mode: "active" });
    }
  }, 120_000);
});
