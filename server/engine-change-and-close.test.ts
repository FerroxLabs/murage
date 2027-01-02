// A run waiting for the person, end to end against the real harness, when
// something else happens around it (0.1.60 Mac re-test, D3, D6, D7):
//
//  D3 Turning off an engine nobody is using ("I don't use Droid" in the Inbox)
//     rebuilt the whole provider fleet and killed a routine on another engine
//     that was waiting for an approval, with "turn interrupted because
//     provider settings changed" and the red card's "choose another configured
//     model in Provider settings". Only the engine that changed is rebuilt now,
//     and a run on THAT engine ends with a plain "Stopped:" sentence.
//  D7 The approval of a run that ended stayed in the Inbox ("Waiting 1 hour",
//     Allow once, Deny). A run's end retires its approvals, and so does the
//     next start for any left open by a previous process.
//  D6 A run killed because Murage closed showed "fuigoAgent exited 143 before
//     the prompt result …" under Provider settings advice. It now says Murage
//     closed while it was running. The desktop asks the harness to close
//     before it kills it (G12): on Windows the kill is TerminateProcess, no
//     signal handler runs, and only the request writes the note.
//
// Both engines are the fake Claude CLI. "claude" asks for permission on
// `__fixture_permission_tool__`; "other" is the engine that gets turned off.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GRACEFUL_CLOSE_MESSAGE } from "../electron/server-child-lifecycle.mjs";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { awaitFixtureServer, FIXTURE_STARTUP_MS } from "./testing/fake-engine-server.ts";
import { freePortBlock } from "./testing/ports.ts";
import { fixturePlatformEnv } from "./testing/platform-fixtures.ts";
import { redactSecrets } from "./redact.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const DESKTOP_SECRET = "0123456789abcdef".repeat(4);
const DESKTOP_HEADERS = { "x-murage-surface": "desktop", "x-murage-surface-secret": DESKTOP_SECRET } as const;

interface MessageView { id: string; role: string; kind: string; text?: string; tool?: { name: string; ok?: boolean }; card?: { requestId?: string; tool?: string; answered?: string; dismissed?: boolean } }
interface BotView { id: string; threadId: string; busy: boolean; activity?: string }

describe("an engine change or an app close around a run waiting for the person", () => {
  let child: ChildProcess | undefined;
  let home: string;
  let base: string;
  let port: number;
  let stderr = "";

  const request = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    // The public card carries an opaque handle, never the engine's request id:
    // an answer names the handle the owner was shown.
    if (path.endsWith("/respond") && body && typeof body === "object") {
      const answer = body as { requestId?: unknown; behavior?: unknown };
      if (typeof answer.requestId === "string" && /^[pq]\./.test(answer.requestId) && (answer.behavior === "allow" || answer.behavior === "deny")) body = { requestHandle: answer.requestId, action: answer.behavior };
    }
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json() as any };
  };
  const api = (method: string, path: string, body?: unknown) => request(method, path, body);
  // A packaged-shape child pushes its own per-launch secret over the port.
  let desktopHeaders: Record<string, string> = DESKTOP_HEADERS;
  const desktopApi = (method: string, path: string, body?: unknown) => request(method, path, body, desktopHeaders);
  const botView = async (id: string): Promise<BotView | undefined> =>
    (await api("GET", "/api/bots?messages=0")).body.bots.find((bot: BotView) => bot.id === id);
  const messagesOf = async (threadId: string): Promise<MessageView[]> =>
    ((await api("GET", `/api/threads/${threadId}/messages?limit=50`)).body.messages as any[]).map((message) => (message.card?.requestHandle ? { ...message, card: { ...message.card, requestId: message.card.requestHandle } } : message));
  const pendingApprovals = async () => (await desktopApi("GET", "/api/inbox?view=approvals")).body.approvals as number;

  /** The app's shape: Electron's private EventEmitter parent port, fed here
   * from the IPC channel, as main.mjs feeds it (utilityProcess postMessage). */
  const PARENT_PORT_PRELUDE = `data:text/javascript,${encodeURIComponent(`
    const { EventEmitter } = await import("node:events");
    const port = new EventEmitter();
    process.on("message", data => port.emit("message", { data }));
    port.postMessage = message => {
      if (message?.type === "murage:highlevel-bootstrap-request") {
        queueMicrotask(() => port.emit("message", { data: { type: "murage:highlevel-bootstrap", requestId: message.requestId, error: "storage" } }));
        return;
      }
      process.send?.(message);
    };
    Object.defineProperty(process, "parentPort", { value: port });
  `)}`;

  const BUSY_STOP_WRITE = `data:text/javascript,${encodeURIComponent(`
    import { DatabaseSync } from "node:sqlite";
    const prepare = DatabaseSync.prototype.prepare;
    let failed = false;
    DatabaseSync.prototype.prepare = function (sql) {
      const statement = prepare.call(this, sql);
      if (!sql.startsWith("INSERT OR REPLACE INTO messages ")) return statement;
      const run = statement.run;
      statement.run = function (...args) {
        if (!failed && args.some(value => typeof value === "string" && value.includes("stopped: the engine it was using was turned off or changed in Settings"))) {
          failed = true;
          console.error("fixture: engine Stop insert met SQLITE_BUSY");
          throw Object.assign(new Error("database is locked"), { code: "ERR_SQLITE_ERROR", errcode: 5 });
        }
        return run.apply(this, args);
      };
      return statement;
    };
  `)}`;

  const start = async ({ packaged = false, busyStopWrite = false } = {}) => {
    stderr = "";
    desktopHeaders = DESKTOP_HEADERS;
    child = spawn(process.execPath, [...(packaged ? ["--import", PARENT_PORT_PRELUDE] : []), ...(busyStopWrite ? ["--import", BUSY_STOP_WRITE] : []), join(SERVER_DIR, "index.ts")], {
      windowsHide: true,
      cwd: join(SERVER_DIR, ".."),
      env: {
        ...fixturePlatformEnv(),
        ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
        HOME: home,
        USERPROFILE: home,
        MURAGE_PORT: String(port),
        MURAGE_WEBHOOK_PORT: String(port + 1),
        MURAGE_DEV_DESKTOP_SECRET: DESKTOP_SECRET,
      },
      // The IPC channel carries the desktop's close request, as the private
      // utility-process port does in the app.
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    child.stdout!.resume(); // read, or on Windows the server waits at its next log line once the pipe is full
    child.stderr!.on("data", (chunk) => (stderr += chunk));
    if (packaged) child.on("message", (message: { type?: string; secret?: string }) => {
      if (message?.type === "murage:desktop-secret" && message.secret) desktopHeaders = { "x-murage-surface": "desktop", "x-murage-surface-secret": message.secret };
    });
    await awaitFixtureServer(child, base, () => stderr);
  };

  const makeBot = async (name: string) => {
    const modelSelection = { instanceId: "claude", model: "claude-sonnet-5" };
    const created = await api("POST", "/api/bots", { name, modelSelection, requireAvailableModel: true });
    expect(created.status).toBe(201);
    const bot = created.body.bot as BotView;
    expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { modelSelection, computer: "off" })).status).toBe(200);
    return bot;
  };

  /** Send the permission fixture and wait for its approval card. */
  const waitingForApproval = async (bot: BotView) => {
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "__fixture_permission_tool__" })).status).toBe(202);
    let card: MessageView | undefined;
    await expect.poll(async () => {
      card = (await messagesOf(bot.threadId)).find((message) => message.card?.requestId && message.card.tool && !message.card.answered);
      return Boolean(card);
    }, { timeout: 20_000 }).toBe(true);
    await expect.poll(async () => (await botView(bot.id))?.activity, { timeout: 10_000 }).toBe("waiting-on-you");
    expect(await pendingApprovals()).toBeGreaterThanOrEqual(1);
    return card!;
  };

  /** What the decision log holds for one conversation (the sink redacts strings, so the id is compared redacted). */
  const decisionsOf = (threadId: string): string[] => {
    const path = join(home, ".murage", "decisions.ndjson");
    if (!existsSync(path)) return [];
    return readFileSync(path, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as { threadId?: string; decision: string })
      .filter((row) => row.threadId === redactSecrets(threadId)).map((row) => row.decision);
  };
  /** The engine's own word on a permission it got an answer for ("permission: allowed" when the answer reached it). */
  const permissionOutcomes = (messages: MessageView[]) => messages.filter((message) => message.text?.startsWith("permission:")).map((message) => message.text);
  /** Nothing granted, nothing delivered, nothing run: the card was shown and that is all the log has, the engine never
   * got an answer, and no run is going. */
  const nothingGrantedOrRun = async (bot: BotView) => {
    expect(decisionsOf(bot.threadId)).toEqual(["card-shown"]);
    expect(permissionOutcomes(await messagesOf(bot.threadId))).toEqual([]);
    expect((await botView(bot.id))?.busy).toBe(false);
  };

  const errorChips = (messages: MessageView[]) => messages.filter((message) => message.tool?.name.startsWith("error:")).map((message) => message.tool!.name);

  beforeAll(async () => {
    port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_CLAUDE, 0o755);
    home = mkdtempSync(join(tmpdir(), "murage-engine-change-"));
    mkdirSync(join(home, ".murage"), { recursive: true });
    writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({
      instances: {
        claude: {
          driver: "claudeAgent",
          environment: { FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_MCP_CATALOG_ONLY: "1", FAKE_CLAUDE_PERM_INPUT: JSON.stringify({ command: "touch ./engine-change-fixture" }) },
          config: { cli: FAKE_CLAUDE },
        },
        other: {
          driver: "claudeAgent",
          displayName: "Other engine",
          environment: { FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_MCP_CATALOG_ONLY: "1" },
          config: { cli: FAKE_CLAUDE },
        },
      },
    }));
    await start();
  }, FIXTURE_STARTUP_MS + 10_000);

  afterAll(async () => {
    if (child) await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it("D3: turning off an engine nobody uses leaves a run on another engine waiting, and it carries on when answered", async () => {
    const bot = await makeBot("Unrelated engine off");
    try {
      const card = await waitingForApproval(bot);
      const off = await desktopApi("PATCH", "/api/instances/other", { enabled: false });
      expect(off.status).toBe(200);
      expect(off.body.instances.find((instance: { instanceId: string }) => instance.instanceId === "other")?.enabled).toBe(false);

      // Still waiting, card still open, nothing written about provider settings.
      expect((await botView(bot.id))?.activity).toBe("waiting-on-you");
      const during = await messagesOf(bot.threadId);
      expect(errorChips(during)).toEqual([]);
      expect(during.some((message) => message.tool?.name.startsWith("stopped:"))).toBe(false);
      expect(during.find((message) => message.id === card.id)?.card?.answered).toBeUndefined();

      // And the answer still reaches the engine that asked.
      expect((await desktopApi("POST", `/api/bots/${bot.id}/respond`, { requestId: card.card!.requestId, behavior: "allow" })).status).toBe(200);
      await expect.poll(async () => (await messagesOf(bot.threadId)).some((message) => message.text === "permission: allowed"), { timeout: 15_000 }).toBe(true);
      await expect.poll(async () => (await botView(bot.id))?.busy, { timeout: 10_000 }).toBe(false);
      expect(errorChips(await messagesOf(bot.threadId))).toEqual([]);
      // what a granted, delivered answer leaves behind (the refused late answers below must leave none of it)
      expect(decisionsOf(bot.threadId)).toEqual(["card-shown", "user-approved"]);
      expect(permissionOutcomes(await messagesOf(bot.threadId))).toEqual(["permission: allowed"]);
    } finally {
      await desktopApi("PATCH", "/api/instances/other", { enabled: true });
      await api("POST", `/api/bots/${bot.id}/interrupt`);
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
    }
  }, 90_000);

  it("D3 + D7: turning off the run's own engine ends it with a plain sentence and takes its approval out of the Inbox", async () => {
    const bot = await makeBot("Own engine off");
    try {
      const card = await waitingForApproval(bot);
      expect((await desktopApi("PATCH", "/api/instances/claude", { enabled: false })).status).toBe(200);

      await expect.poll(async () => (await botView(bot.id))?.busy, { timeout: 15_000 }).toBe(false);
      const after = await messagesOf(bot.threadId);
      expect(errorChips(after)).toEqual([]);
      expect(after.map((message) => message.tool?.name)).toContain("stopped: the engine it was using was turned off or changed in Settings");
      expect(JSON.stringify(after)).not.toMatch(/provider settings/i);
      // MAIN ruling 2026-11-17T02:02Z Q3: the owner turned the engine off, so "Cancelled" (Expired = time ran out, unavailable = delivery failed)
      expect(after.find((message) => message.id === card.id)?.card).toMatchObject({ answered: "Cancelled", dismissed: true });
      expect(await pendingApprovals()).toBe(0);
    } finally {
      await desktopApi("PATCH", "/api/instances/claude", { enabled: true });
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
    }
  }, 90_000);

  /** Quit as the desktop does: ask first, and the harness exits by itself. */
  const closeAsTheDesktopDoes = async () => {
    const closing = child!;
    closing.send(GRACEFUL_CLOSE_MESSAGE);
    await waitForExit(closing, { graceMs: 15_000 });
    // Exited on its own (0), not killed when the wait ran out.
    expect({ code: closing.exitCode, signal: closing.signalCode }).toEqual({ code: 0, signal: null });
  };

  it("D3 busy Stop insert: the owner still gets the late refusal", async () => {
    await closeAsTheDesktopDoes();
    await start({ busyStopWrite: true });
    const bot = await makeBot("Own engine off during a busy write");
    try {
      await waitingForApproval(bot);
      expect((await desktopApi("PATCH", "/api/instances/claude", { enabled: false })).status).toBe(200);
      await expect.poll(async () => (await botView(bot.id))?.busy, { timeout: 15_000 }).toBe(false);
      expect(stderr).toContain("fixture: engine Stop insert met SQLITE_BUSY");
      const after = await messagesOf(bot.threadId);
      expect(after.filter(message => message.tool?.name === "stopped: the engine it was using was turned off or changed in Settings")).toHaveLength(0);
      expect(errorChips(after).filter(line => line.includes("Murage could not send it again because the submission checks failed."))).toHaveLength(1);
    } finally {
      await desktopApi("PATCH", "/api/instances/claude", { enabled: true });
      await desktopApi("DELETE", `/api/bots/${bot.id}`);
      await closeAsTheDesktopDoes();
      await start();
    }
  }, 90_000);

  const closes: Array<[string, () => Promise<void>, boolean]> = [
    ["the desktop's close request over the app's private port (every OS, and the only way on Windows)", closeAsTheDesktopDoes, true],
    ["the close request from a plain Node parent", closeAsTheDesktopDoes, false],
  ];
  // Windows has no SIGTERM a process can catch: kill() there is TerminateProcess.
  if (process.platform !== "win32") closes.push(["SIGTERM", () => waitForExit(child!, { signal: "SIGTERM" }), false]);
  it.each(closes)("D6 + D7: Murage closing mid-wait says so, and the next start retires the approval it left open: %s", async (_how, close, packaged) => {
    if (packaged) { await closeAsTheDesktopDoes(); await start({ packaged: true }); }
    const bot = await makeBot("Closed mid wait");
    const card = await waitingForApproval(bot);
    await close();
    await start();

    const after = await messagesOf(bot.threadId);
    expect(errorChips(after)).toEqual([]);
    expect(after.map((message) => message.tool?.name)).toContain("stopped: Murage closed while this was running");
    expect(JSON.stringify(after)).not.toMatch(/exited 143|provider settings/i);
    expect(after.find((message) => message.id === card.id)?.card?.dismissed).toBe(true);
    expect(await pendingApprovals()).toBe(0);
    await desktopApi("DELETE", `/api/bots/${bot.id}`);
  }, 90_000);

  it("D7: an approval a crashed process left open is closed at the next start", async () => {
    const bot = await makeBot("Crashed mid wait");
    const card = await waitingForApproval(bot);
    await expect.poll(() => decisionsOf(bot.threadId), { timeout: 10_000 }).toEqual(["card-shown"]);
    // No cleanup at all: the card is still open on disk.
    await waitForExit(child!, { signal: "SIGKILL" });
    await start();

    // Still answerable where it stands (the answer then says the run ended),
    // but no longer waiting in the Inbox. (rc13: the card sweep is an after-listen step, so it runs in the first turns after the first
    // health answer, not before it: the card is closed a moment after the start, STALLS-FINAL-DESIGN 3.4.)
    const cardNow = async () => (await messagesOf(bot.threadId)).find((message) => message.id === card.id)?.card as Record<string, unknown> | undefined;
    await expect.poll(async () => (await cardNow())?.orphaned, { timeout: 10_000 }).toBe(true);
    const left = await cardNow();
    expect(left).toMatchObject({ orphaned: true });
    // MAIN ruling (r12): a card the dead process left open reads Expired, and a late answer on it is refused, not delivered
    expect(left?.answered).toBe("Expired");
    expect(await pendingApprovals()).toBe(0);
    const note = "Couldn't deliver that answer. The request is no longer open, so the action was not run.";
    const notes = async () => (await messagesOf(bot.threadId)).filter((message) => message.tool?.name === note).length;
    const late = await desktopApi("POST", `/api/threads/${bot.threadId}/respond`, { requestId: card.card!.requestId, behavior: "allow" });
    expect(late.status).toBe(409);
    expect(late.body.error).toBe("request_unavailable");
    await expect.poll(notes, { timeout: 10_000 }).toBe(1);
    // nothing was granted or run: the card still reads Expired, never an allow
    expect((await cardNow())?.answered).toBe("Expired");
    expect(await pendingApprovals()).toBe(0);
    await nothingGrantedOrRun(bot);
    await desktopApi("DELETE", `/api/bots/${bot.id}`);
  }, 90_000);

  it("a replayed answer for a card that already settled adds no second \"Couldn't deliver\" message", async () => {
    const bot = await makeBot("Replayed answer");
    const card = await waitingForApproval(bot);
    await expect.poll(() => decisionsOf(bot.threadId), { timeout: 10_000 }).toEqual(["card-shown"]);
    await waitForExit(child!, { signal: "SIGKILL" });
    await start();
    const respond = { requestId: card.card!.requestId, behavior: "allow" };
    const undelivered = async () => (await messagesOf(bot.threadId)).filter((message) => message.tool?.name?.startsWith("Couldn't deliver that answer")).length;
    const refused = async () => {
      const answered = await desktopApi("POST", `/api/threads/${bot.threadId}/respond`, respond);
      expect(answered.status).toBe(409);
      expect(answered.body.error).toBe("request_unavailable");
    };
    const cardAnswer = async () => (await messagesOf(bot.threadId)).find((message) => message.id === card.id)?.card?.answered;
    await refused();
    await expect.poll(undelivered, { timeout: 10_000 }).toBe(1);
    expect(await cardAnswer()).toBe("Expired");
    await refused();
    expect(await cardAnswer()).toBe("Expired");
    expect(await undelivered()).toBe(1);
    await nothingGrantedOrRun(bot);
    await desktopApi("DELETE", `/api/bots/${bot.id}`);
  }, 90_000);
});
