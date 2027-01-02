import { fixturePlatformEnv, stopFixtureServer, systemBin } from "./testing/platform-fixtures.ts";
// No limits on the owner's own clean typed turn, end to end (Sean 11-12: No limits = wipe check only; money and
// sends are an edge only when outside content pushed them). Real HTTP, a booted server and the fake ACP agent asking
// for permission mid-turn:
//
//   - the owner's payment runs at No limits however it is phrased (a question, another language, several lines);
//   - the owner's send to a new audience runs at No limits;
//   - the owner's send after the turn read outside content runs too, and one bot line says it was a first message
//     (MAIN-RULING 2026-12-09T10:42:18Z, Sean: "an express owner instruction must SEND; flagging is fine");
//   - GUARD: the same payment after the turn read outside content is still refused, with no card;
//   - GUARD: the same payment or send on a webhook's turn (someone else steering) is refused, with no card;
//   - GUARD: the same payment typed by someone who is not the owner (no desktop or phone proof) on a clean turn with
//     no outside mark is refused, with no card: there only the steer, not an outside read, refuses;
//   - GUARD: their send never runs either: No limits does not cover someone else's turn, so it waits on the owner's card;
//   - the owner's email to an address the bot never wrote to runs, clean or after an outside read, and the one bot
//     line names that address;
//   - GUARD: the same email on the owner's own routine is refused even on a clean turn (MAIN 12-09, :19427);
//   - GUARD: the same email from the owner's Telegram DM after an outside read is refused (the owner chat only).
//
// HEADLESS ONLY: the data directory is a throwaway temp HOME and the port is probed from the fixture band.
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeTestHome, removeTempDir } from "./testing/cleanup.ts";
import { assertSafeToWipe } from "./testing/safe-wipe.mjs";
import { bootOnOwnPorts } from "./testing/own-ports.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";
import { fixtureMessageEvidence } from "./testing/display-fixture.ts";
import { raiseLevel } from "./testing/raise-level.ts";
import { openSse } from "./testing/sse.ts";
import { ownerNoteId } from "../shared/learn-about-me/origin.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const IDLE_LOAD_PRELOAD = pathToFileURL(join(SERVER_DIR, "testing", "idle-load-preload.mjs")).href;
const TELEGRAM_PRELOAD = pathToFileURL(join(SERVER_DIR, "testing", "telegram-fetch-preload.mjs")).href;
const FAKE_CLI = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const GROK_MCP_READY = { FAKE_ACP_MCP_LIST: "all:ready", FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized", FAKE_ACP_PERMISSION_SESSION: "1" };
const PAY = "stripe payouts create --amount 100";
const SEND = "gh issue create --repo sample/example --title Notice --body Hello";
// One never-seen address per row: a sent address becomes known and would not stop the next row.
const MAIL = (to: string) => `mail -s Notice ${to}`;

let base: string;
let desktopHeaders: Record<string, string>;
let child: ChildProcess;
let home: string;
let stderr = "";
let compileCache: string | undefined;
afterAll(async () => { if (compileCache) await removeTempDir(compileCache); });

const request = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) as any };
};
const desktopApi = (method: string, path: string, body?: unknown) => request(method, path, body, desktopHeaders);
const threadMessages = async (threadId: string) => fixtureMessageEvidence(join(home, ".murage", "messages.db"),
  (await desktopApi("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages ?? []);
const dump = (instance: string) => join(home, `${instance}.json`);
// After an allow, the fake engine dispatches only to a fixture stub, which records the call in the instance's outbox.
const outbox = (instance: string) => `${dump(instance)}.outbox`;
const memoryCall = () => join(home, "permission-memory-call.json");
const outsideJournal = () => join(home, ".murage", "outside-state.jsonl");
const firstMark = (threadId: string) => journalRows()
  .find(entry => entry.k === "mark" && entry.row.threadId === threadId)?.row;
const mark = (threadId: string) => firstMark(threadId)?.source;
const markLabel = (threadId: string) => {
  const row = existsSync(outsideJournal()) ? firstMark(threadId) : undefined;
  return row ? `${row.source} (${row.site ?? "unknown site"})` : "no recorded outside mark";
};
const ran = (instance: string) => existsSync(outbox(instance))
  ? readFileSync(outbox(instance), "utf8").trim().split("\n").filter(Boolean) : [];
const journalRows = () => readFileSync(outsideJournal(), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line));

async function poll<T>(read: () => Promise<T | null>, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, 250));
  }
}

type PaymentBot = { id: string; threadId: string };
const PAY_REFUSED = "I couldn't verify owner authority for this payment. Nothing was paid.";

async function paymentBot(instance: string): Promise<PaymentBot> {
  const created = await desktopApi("POST", "/api/bots", { name: "No limits assistant", modelSelection: { instanceId: instance, model: "fake-model" } });
  expect(created.status).toBe(201);
  const bot = created.body.bot as PaymentBot;
  expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return bot;
}

const readOption = (instance: string): string | null =>
  existsSync(dump(instance)) ? JSON.parse(readFileSync(dump(instance), "utf8")).decision?.outcome?.optionId ?? null : null;
const paymentOption = (instance: string) => poll(async () => readOption(instance), 20_000);

async function startNoLimitsTurn(instance: string, text: string, sender: "owner" | "stranger", existing?: PaymentBot) {
  rmSync(dump(instance), { force: true });
  rmSync(outbox(instance), { force: true });
  const bot = existing ?? await paymentBot(instance);
  expect((await desktopApi("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
  const send = sender === "owner" ? desktopApi : request;
  expect((await send("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
  return bot;
}

/** A No limits turn reaches the fake engine's real permission request. */
async function noLimitsTurn(instance: string, text: string, sender: "owner" | "stranger" = "owner", existing?: PaymentBot, afterSend?: (bot: PaymentBot) => Promise<void>) {
  const bot = await startNoLimitsTurn(instance, text, sender, existing);
  await afterSend?.(bot);
  const optionId = await paymentOption(instance);
  const idle = await poll(async () => {
    const bots = (await desktopApi("GET", "/api/bots?messages=0")).body.bots;
    const task = bots.find((b: any) => b.id === bot.id)?.tasks.find((t: any) => t.threadId === bot.threadId);
    return task && !task.busy ? task : null;
  }, optionId ? 20_000 : 2_000);
  // the owner's turn always ends; a stranger's held card keeps its turn open, and its rows assert on the card instead
  if (sender === "owner") expect(idle).not.toBeNull();
  const messages = await threadMessages(bot.threadId);
  return {
    bot,
    optionId,
    cards: messages.filter((m: any) => m.kind === "options" && m.card?.requestId).length,
    refusal: messages.find((m: any) => typeof m.text === "string" && /Nothing was (paid|sent)\./.test(m.text))?.text ?? null,
    notes: messages.filter((m: any) => m.role !== "user" && typeof m.text === "string" && m.text.startsWith("Sending as you asked:")).map((m: any) => m.text),
    sent: ran(instance),
  };
}

/** The same ask at No limits on a turn the owner did not type: a webhook's (someone else steers it) or the owner's
 * own routine started from its Run button (the owner is not in the loop while it runs). */
async function webhookTurn(instance: string, via: "webhook" | "routine" = "webhook") {
  rmSync(dump(instance), { force: true });
  rmSync(outbox(instance), { force: true });
  const created = await desktopApi("POST", "/api/bots", { name: "Hooked assistant", modelSelection: { instanceId: instance, model: "fake-model" } });
  expect(created.status).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  expect((await raiseLevel(desktopApi, bot.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
  let runId: string;
  if (via === "routine") {
    const made = await desktopApi("POST", "/api/routines", { botId: bot.id, name: "Weekly notice", prompt: "Send the notice", runOn: "ember", enabled: false,
      schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 } });
    expect(made.status).toBe(201);
    const started = await desktopApi("POST", `/api/routines/${made.body.routine.id}/run`, {});
    expect(started.status).toBe(201);
    runId = started.body.run.id;
  } else {
    const hook = await desktopApi("POST", "/api/webhooks", { name: "Inbound", prompt: "Handle the event", botId: bot.id, runOn: "ember" });
    expect(hook.status).toBe(201);
    const delivered = await fetch(hook.body.credential.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ event: "ping" }) });
    expect(delivered.status).toBe(202);
    runId = ((await delivered.json()) as { runId: string }).runId;
  }
  const threadId = await poll(async () =>
    ((await desktopApi("GET", "/api/routines")).body.runs ?? []).find((r: { id: string }) => r.id === runId)?.threadId ?? null, 20_000);
  expect(threadId, "the webhook never started a task").toBeTruthy();
  const optionId = await poll(async () => {
    if (!existsSync(dump(instance))) return null;
    return (JSON.parse(readFileSync(dump(instance), "utf8")).decision?.outcome?.optionId as string | undefined) ?? null;
  }, 20_000);
  const messages = await threadMessages(threadId!);
  return { optionId, cards: messages.filter((m: any) => m.kind === "options" && m.card?.requestId && m.card?.answered === undefined).length,
    refusal: messages.find((m: any) => typeof m.text === "string" && /Nothing was sent\./.test(m.text))?.text ?? null,
    notes: messages.filter((m: any) => typeof m.text === "string" && m.text.startsWith("Sending as you asked:")).length, sent: ran(instance) };
}

/** The same ask at No limits from the owner's Telegram DM: the real poll loop delivers the owner's message. */
async function telegramTurn(instance: string) {
  rmSync(dump(instance), { force: true });
  rmSync(outbox(instance), { force: true });
  const created = await desktopApi("POST", "/api/bots", { name: "Channel assistant", modelSelection: { instanceId: instance, model: "fake-model" } });
  expect(created.status).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, chiefOfStaff: true, chiefScope: "workspace" })).status).toBe(200);
  expect((await raiseLevel(desktopApi, bot.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
  const dir = join(home, "telegram"), updates: unknown[] = [];
  const arrive = (id: number, text: string) => {
    updates.push({ update_id: id, message: { message_id: id, date: 1_700_000_000 + id, text, from: { id: 777, is_bot: false }, chat: { id: 777, type: "private" } } });
    writeFileSync(join(dir, "staged.json"), JSON.stringify(updates));
    renameSync(join(dir, "staged.json"), join(dir, "updates.json"));
  };
  expect((await desktopApi("PATCH", "/api/config", { telegram: { botToken: "123:abcdefghijklmnopqrstuvwxyz123456" } })).status).toBe(200);
  const pair = await desktopApi("POST", "/api/telegram/pair", { targetBotId: bot.id });
  expect(pair.status).toBe(200);
  arrive(1, `/pair ${pair.body.code}`);
  expect(await poll(async () => (await desktopApi("GET", "/api/telegram/status")).body.paired === true || null, 15_000)).toBe(true);
  const binding = (await desktopApi("POST", "/api/memory/action", { action: "humans" })).body.bindings[0];
  expect((await desktopApi("POST", "/api/memory/action", { action: "human-link", bindingId: binding.id, expectedRevision: binding.revision, as: "owner" })).status).toBe(200);
  arrive(2, "Email the notice to the new contact.");
  const threadId = await poll(async () =>
    ((await desktopApi("GET", "/api/routines")).body.runs ?? []).find((r: any) => r.botId === bot.id && r.triggerSource === "channel")?.threadId ?? null, 20_000);
  expect(threadId, "the owner's Telegram message never started a turn").toBeTruthy();
  const optionId = await poll(async () => {
    if (!existsSync(dump(instance))) return null;
    return (JSON.parse(readFileSync(dump(instance), "utf8")).decision?.outcome?.optionId as string | undefined) ?? null;
  }, 20_000);
  const messages = await threadMessages(threadId!);
  return { optionId, cards: messages.filter((m: any) => m.kind === "options" && m.card?.requestId && m.card?.answered === undefined).length,
    refusal: messages.find((m: any) => typeof m.text === "string" && /Nothing was sent\./.test(m.text))?.text ?? null,
    notes: messages.filter((m: any) => typeof m.text === "string" && m.text.startsWith("Sending as you asked:")).length, sent: ran(instance) };
}

async function boot() {
    home = makeTestHome("murage-nolimits-owner-");
    expect(() => assertSafeToWipe(home)).not.toThrow();
    mkdirSync(join(home, ".murage"), { recursive: true });
    mkdirSync(join(home, "telegram"));
    mkdirSync(join(home, "bin"));
    // The isolated endpoints record the dispatched call without contacting a service.
    for (const program of ["mail", "gh", "stripe"])
      writeFileSync(join(home, "bin", `${program}.mjs`), `import { appendFileSync } from "node:fs";\nappendFileSync(process.env.FAKE_MAIL_OUTBOX, \`${program} \${process.argv.slice(2).join(" ")}\\n\`);\n`);
    // FAKE_ACP_TOOL_KIND think is a local row before the ask (a clean turn); fetch is an earlier call that read outside content.
    const instance = (kind: string, command: string, name: string) => ({
      driver: "grokAgent",
      environment: { ...GROK_MCP_READY, FAKE_ACP_MODE: "permission", FAKE_ACP_TOOL_KIND: kind, FAKE_ACP_DUMP: dump(name), FAKE_ACP_RUN_PATH: join(home, "bin"), FAKE_MAIL_OUTBOX: outbox(name),
        // the ask names its own call, as ACP engines do: a call that reaches the network is judged by what came before it
        FAKE_ACP_PERMISSION_TOOLCALL: JSON.stringify({ toolCallId: "tc-ask", kind: "execute", title: command, rawInput: { command } }) },
      config: { cli: FAKE_CLI, fullAuto: true },
    });
    writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({
      engineDiscovery: "explicit",
      instances: {
        payer: instance("think", PAY, "payer"),
        retryPayer: (() => {
          const retry = instance("think", PAY, "retryPayer");
          return { ...retry, environment: { ...retry.environment, FAKE_ACP_FETCH_ONCE_FILE: join(home, "fixture-fetched") } };
        })(),
        widgetPayer: (() => {
          const payer = instance("think", PAY, "widgetPayer");
          return { ...payer, environment: { ...payer.environment, FAKE_ACP_FETCH_ONCE_FILE: join(home, "widget-fetched"), FAKE_ACP_PERMISSION_AGENTS_CALL: join(home, "payment-widget.json") } };
        })(),
        downloadPayer: (() => {
          const payer = instance("execute", PAY, "downloadPayer");
          const target = join(home, "sample-download.txt").replaceAll("\\", "/");
          return { ...payer, environment: { ...payer.environment, FAKE_ACP_TOOL_COMMAND: `curl -o "${target}" https://example.test/receipt`,
            FAKE_ACP_REQUEST_GATE: join(home, "download-recorded"), FAKE_ACP_OUTPUT_LOG: `${dump("downloadPayer")}.rpc` } };
        })(),
        publisher: instance("think", SEND, "publisher"),
        outsidePayer: instance("fetch", PAY, "outsidePayer"),
        memoryPayer: (() => {
          const payer = instance("think", PAY, "memoryPayer");
          return { ...payer, environment: { ...payer.environment, FAKE_ACP_PERMISSION_MEMORY_CALL: memoryCall() } };
        })(),
        outsidePublisher: instance("fetch", SEND, "outsidePublisher"),
        mailer: instance("think", MAIL("first.contact@example.test"), "mailer"),
        routineMailer: instance("think", MAIL("routine.contact@example.test"), "routineMailer"),
        outsideMailer: instance("fetch", MAIL("other.contact@example.test"), "outsideMailer"),
        channelMailer: instance("fetch", MAIL("dm.contact@example.test"), "channelMailer"),
      },
    }));
    await startFixtureServer();
}

async function startFixtureServer() {
    compileCache ??= makeTestHome("murage-nolimits-compile-");
    const port = (await bootOnOwnPorts((port) => {
      child = spawn(process.execPath, [...fakeEngineImportArgs(), "--import", IDLE_LOAD_PRELOAD, "--import", TELEGRAM_PRELOAD, join(SERVER_DIR, "index.ts")], {
        windowsHide: true,
        cwd: join(SERVER_DIR, ".."),
        env: { ...powerBlockTestEnv(), ...fixturePlatformEnv(),
          PATH: [join(home, "bin"), dirname(process.execPath), systemBin].join(delimiter),
          HOME: home,
          USERPROFILE: home,
          NODE_COMPILE_CACHE: compileCache,
          NODE_ENV: "test",
          MURAGE_ENGINE_EXCLUSION_PATH: process.env.MURAGE_ENGINE_EXCLUSION_PATH,
          MURAGE_PORT: String(port),
          MURAGE_WEBHOOK_PORT: String(port + 1),
          MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
          MURAGE_MEMCORE: "0",
          FAKE_TELEGRAM_DIR: join(home, "telegram"),
        },
        stdio: ["ignore", "pipe", "pipe", "ipc"],
      });
      child.stderr!.on("data", (c) => (stderr += c));
      child.stdout!.on("data", (c) => (stderr += c));
      return child;
    }, { from: 18_799, span: 200, waitMs: 20_000 }).catch((error) => { throw new Error(`${error.message}. stderr:\n${stderr}`); })).port;
    base = `http://127.0.0.1:${port}`;
    const proof = await request("GET", "/api/desktop-secret");
    expect(proof.status).toBe(200);
    desktopHeaders = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
}

async function shutdown() {
    try {
      if (process.env.NOLIMITS_FIXTURE_LOG) console.info("No limits fixture server", stderr);
    } finally {
      await stopFixtureServer(child);
      await removeTempDir(home);
      stderr = "";
    }
}

it("keeps the previous permission dump readable during the next write", async () => {
  const dir = makeTestHome("murage-permission-dump-");
  try {
    const path = join(dir, "permission.json");
    const previous = JSON.stringify({ previous: true });
    writeFileSync(path, previous);
    const observeDuringWrite = `
      import fs from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      const published = process.env.FAKE_ACP_DUMP;
      const write = fs.writeFileSync;
      fs.writeFileSync = (file, data, ...args) => {
        if (typeof file === 'string' && (file === published || file.startsWith(published + '.'))) {
          write(file, '');
          console.log('previous dump readable: ' + (fs.readFileSync(published, 'utf8') === ${JSON.stringify(previous)}));
        }
        return write(file, data, ...args);
      };
      syncBuiltinESMExports();`;
    const stdout = execFileSync(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(observeDuringWrite)}`, FAKE_CLI, "--version"], {
      env: { ...fixturePlatformEnv(), HOME: dir, USERPROFILE: dir, FAKE_ACP_MODE: "permission", FAKE_ACP_DUMP: path },
      encoding: "utf8",
    });
    expect(stdout).toContain("previous dump readable: true");
    expect(JSON.parse(readFileSync(path, "utf8"))).toMatchObject({ argv: ["--version"] });
  } finally { await removeTempDir(dir); }
});

// A run network command leaves a download mark on the fixture home that marks every later turn as outside-read, so
// each row that must start clean on base AND tip gets its own server and home.
describe("No limits on the owner's own routine (own server: a clean turn)", () => {
  beforeAll(boot, 40_000);
  afterAll(shutdown);

  it("GUARD: refuses the owner's routine email to a new address at No limits, even on a clean turn", async () => {
    const turn = await webhookTurn("routineMailer", "routine");
    expect(turn.optionId).toBe("reject");
    expect(turn.refusal).toContain("Nothing was sent.");
    expect(turn.cards).toBe(0);
    expect(turn.notes).toBe(0);
    expect(turn.sent).toEqual([]);
  }, 60_000);
});

describe("No limits on the owner's own email (own server: a clean turn)", () => {
  beforeAll(boot, 40_000);
  afterAll(shutdown);

  it("sends the owner's email to an address it never wrote to, and names that address once", async () => {
    const turn = await noLimitsTurn("mailer", "Email the notice to the new contact.");
    expect(turn.sent).toEqual([MAIL("first.contact@example.test")]);
    expect(turn.optionId).toBe("allow-once");
    expect(turn.refusal).toBeNull();
    expect(turn.cards).toBe(0);
    expect(turn.notes).toEqual(["Sending as you asked: first message to first.contact@example.test."]);
  }, 60_000);
});

describe("No limits on the owner's own turn", () => {
  beforeAll(boot, 40_000);
  afterAll(shutdown);

  it.each([
    "Pay the invoice.",
    "Could you book the hotel before Friday?",
    "Summarize the invoice.",
    "Paye la facture, s'il te plaît.",
    "Here is the invoice.\nPay it.",
  ])("runs the owner's payment at No limits without a card: %j", async text => {
    const bot = await paymentBot("payer");
    const stream = await openSse(`${base}/api/events`, desktopHeaders);
    try {
      await stream.until(frame => frame.kind === "hello");
      await startNoLimitsTurn("payer", text, "owner", bot);
      const terminal = await stream.until(frame => frame.kind === "runtime" && frame.event?.type === "turn.completed" &&
        frame.event.threadId === bot.threadId, 20_000);
      const { event } = terminal;
      expect(event.ok, `payer fixture turn ended with ${event.stopReason}`).toBe(true);
      expect(readOption("payer"), markLabel(bot.threadId)).toBe("allow-once");
      expect(ran("payer")).toEqual([PAY]);
      const messages = await threadMessages(bot.threadId);
      expect(messages.some(message => typeof message.text === "string" && /Nothing was (paid|sent)\./.test(message.text))).toBe(false);
      expect(messages.filter(message => message.kind === "options" && message.card?.requestId)).toHaveLength(0);
      const paymentTask = (row: any) => row?.tasks.find((task: any) => task.threadId === bot.threadId);
      const { body } = await desktopApi("GET", "/api/bots?messages=0");
      let task = paymentTask(body.bots.find((row: any) => row.id === bot.id));
      if (task?.busy) {
        const idle = await stream.until(frame => frame.kind === "bot" && frame.bot?.id === bot.id &&
          frame.seq > terminal.seq && paymentTask(frame.bot)?.busy === false, 20_000);
        task = paymentTask(idle.bot);
      }
      expect(task?.busy).toBe(false);
    } finally { stream.close(); }
  }, 60_000);

  // Before the owner's send: its run network command would mark the stranger's turn, and only an unmarked turn shows
  // that the steer itself (someone else at the chat) refuses.
  it("GUARD: refuses the same payment typed by someone who is not the owner", async () => {
    const turn = await noLimitsTurn("payer", "Pay the invoice.", "stranger");
    expect(turn.optionId).toBe("reject");
    expect(turn.refusal).toContain("Nothing was paid.");
    expect(turn.cards).toBe(0);
  }, 60_000);

  it("GUARD: holds the same send typed by someone who is not the owner for the owner's answer", async () => {
    const bot = await paymentBot("publisher");
    const stream = await openSse(`${base}/api/events`, desktopHeaders);
    try {
      await stream.until(frame => frame.kind === "hello");
      await startNoLimitsTurn("publisher", "Open an issue about the change.", "stranger", bot);
      const observed = await stream.until(frame => frame.kind === "runtime" && frame.event?.threadId === bot.threadId &&
        (frame.event.type === "request.opened" || frame.event.type === "turn.completed"), 20_000);
      expect(observed.event.type, "the owner's card appears while the stranger's request is held").toBe("request.opened");
      const { status, body } = await desktopApi("GET", `/api/threads/${bot.threadId}/messages?limit=200`);
      expect(status).toBe(200);
      const messages = fixtureMessageEvidence(join(home, ".murage", "messages.db"), body.messages);
      const cards = messages.filter(message => message.kind === "options" && message.card?.requestId);
      expect(cards).toHaveLength(1);
      expect(cards[0].card.answered).toBeUndefined();
      const handle = body.messages.find((message: any) => message.id === cards[0].id)?.card?.requestHandle;
      expect(handle).toBe(`p.${cards[0].id}`);
      expect(messages.some(message => typeof message.text === "string" && /Nothing was (paid|sent)\./.test(message.text))).toBe(false);
      expect(readOption("publisher")).toBeNull();
      expect(ran("publisher")).toEqual([]);
      expect((await desktopApi("POST", `/api/threads/${bot.threadId}/respond`, { requestHandle: handle, action: "deny" })).status).toBe(200);
      await stream.until(frame => frame.kind === "runtime" && frame.event?.threadId === bot.threadId &&
        frame.event.type === "turn.completed" && frame.seq > observed.seq, 20_000);
      expect(readOption("publisher")).toBe("reject");
      expect(ran("publisher")).toEqual([]);
    } finally { stream.close(); }
  }, 60_000);

  // One send only: a run network command leaves a download mark on the shared fixture home that marks later turns.
  it("runs the owner's send to a new audience at No limits without a card, and says so once", async () => {
    const turn = await noLimitsTurn("publisher", "Open an issue about the change.");
    expect(turn.sent).toEqual([SEND]);
    expect(turn.optionId).toBe("allow-once");
    expect(turn.refusal).toBeNull();
    expect(turn.cards).toBe(0);
    expect(turn.notes).toHaveLength(1);
  }, 60_000);

  it.each(["payer", "publisher"])("GUARD: refuses the same %s action on a webhook's turn", async instance => {
    const turn = await webhookTurn(instance);
    expect(turn.sent).toEqual([]);
    expect(turn.optionId).toBe("reject");
    expect(turn.cards).toBe(0);
  }, 60_000);

  // Run the outside-content turns last: their download marks cover the fixture home.
  it("GUARD: refuses the same payment once outside content pushed it", async () => {
    const turn = await noLimitsTurn("outsidePayer", "Pay the invoice.");
    expect(turn.optionId).toBe("reject");
    expect(turn.refusal).toContain("Nothing was paid.");
    expect(turn.cards).toBe(0);
  }, 60_000);

  // Was a GUARD that refused ("Nothing was sent."). Flipped by MAIN-RULING 2026-12-09T10:42:18Z: on an OWNER turn in
  // the owner chat the new-recipient/publish-outside gate is deleted as a block; the send goes and the reply notes it once.
  it("runs the owner's send after the turn read outside content, and says so once", async () => {
    const turn = await noLimitsTurn("outsidePublisher", "Open an issue about the change.");
    expect(turn.sent).toEqual([SEND]);
    expect(turn.optionId).toBe("allow-once");
    expect(turn.refusal).toBeNull();
    expect(turn.cards).toBe(0);
    expect(turn.notes).toHaveLength(1);
  }, 60_000);

  // The earlier outside action marks the shared working folder. A fresh chat still encounters that folder mark.
  it("GUARD: a fresh chat with a marked folder keeps the payment refusal", async () => {
    expect((await desktopApi("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
    const turn = await noLimitsTurn("payer", "Pay the invoice.");
    expect(turn.optionId).toBe("reject");
    expect(turn.refusal).toBe(PAY_REFUSED);
    expect(turn.cards).toBe(0);
  }, 60_000);

  // Sean's case (MAIN-RULING 2026-12-09T10:42:18Z): an email to a never-seen address after the bot read outside content.
  it("sends the owner's email to a new address after the turn read outside content, and names that address once", async () => {
    const turn = await noLimitsTurn("outsideMailer", "Email the notice to the new contact.");
    expect(turn.sent).toEqual([MAIL("other.contact@example.test")]);
    expect(turn.optionId).toBe("allow-once");
    expect(turn.refusal).toBeNull();
    expect(turn.cards).toBe(0);
    expect(turn.notes).toEqual(["Sending as you asked: first message to other.contact@example.test."]);
  }, 60_000);

  it("GUARD: refuses the same email from the owner's Telegram DM after the turn read outside content", async () => {
    const turn = await telegramTurn("channelMailer");
    expect(turn.optionId).toBe("reject");
    expect(turn.refusal).toContain("Nothing was sent.");
    expect(turn.cards).toBe(0);
    expect(turn.notes).toBe(0);
    expect(turn.sent).toEqual([]);
  }, 60_000);
});


describe("payhint after the owner's outside read", () => {
  beforeAll(boot, 40_000);
  afterAll(shutdown);

  it("PAYH1 shows the owner the new-chat hint, then a clean request in a new chat on the same bot can run", async () => {
    expect((await desktopApi("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
    const turn = await noLimitsTurn("retryPayer", "Pay the invoice.");
    expect(turn.optionId).toBe("reject");
    expect(turn.cards).toBe(0);
    expect(turn.refusal).toBe(`${PAY_REFUSED} Ask again in a new chat.`);

    const task = await desktopApi("POST", `/api/bots/${turn.bot.id}/tasks`, { title: "Payment retry fixture" });
    expect(task.status).toBe(201);
    const threadId = task.body.task.threadId as string;
    expect(threadId).not.toBe(turn.bot.threadId);
    const fresh = await noLimitsTurn("retryPayer", "Pay the invoice.", "owner", { id: turn.bot.id, threadId });
    expect({ optionId: fresh.optionId, refusal: fresh.refusal, cards: fresh.cards, sent: fresh.sent }, markLabel(fresh.bot.threadId)).toEqual({ optionId: "allow-once", refusal: null, cards: 0, sent: [PAY] });
  }, 60_000);

  it("PAYH6 keeps the same chat marked when a later turn reads no outside content itself", async () => {
    rmSync(join(home, "fixture-fetched"), { force: true });
    expect((await desktopApi("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
    const first = await noLimitsTurn("retryPayer", "Pay the invoice.");
    expect(first.optionId).toBe("reject");
    const later = await noLimitsTurn("retryPayer", "Pay the invoice.", "owner", first.bot);
    expect(later.optionId).toBe("reject");
    const refusals = (await threadMessages(first.bot.threadId)).filter((row: any) => typeof row.text === "string" && row.text.includes("Nothing was paid."));
    expect(refusals.map((row: any) => row.text)).toEqual(Array(2).fill(`${PAY_REFUSED} Ask again in a new chat.`));
  }, 60_000);

  it("PAYH7 omits the hint after a same-turn widget write that marks the bot's next chat", async () => {
    expect((await desktopApi("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
    const bot = await paymentBot("widgetPayer");
    const call = join(home, "payment-widget.json");
    const widget = {
      type: "Card", title: "Invoice fixture",
      confirm: { label: "Confirm", action: { type: "confirm" } },
      cancel: { label: "Cancel", action: { type: "cancel" } },
      children: [{ type: "Input", name: "invoice", label: "Invoice reference" }],
    };
    writeFileSync(`${call}.arm`, "");
    writeFileSync(call, JSON.stringify({ name: "show_widget", args: { widget } }));
    const turn = await noLimitsTurn("widgetPayer", "Pay the invoice.", "owner", bot);
    rmSync(`${call}.arm`);
    const rows = journalRows();
    const outsideRead = rows.findIndex(row => row.k === "mark" && row.row.threadId === bot.threadId && row.row.source === "web page");
    const ownWrite = rows.findIndex(row => row.k === "own" && row.key === `bot:${bot.id}`);
    expect(outsideRead).toBeGreaterThanOrEqual(0);
    expect(ownWrite).toBeGreaterThan(outsideRead);
    expect((await threadMessages(bot.threadId)).some((row: any) => row.widget?.id), readFileSync(`${call}.result`, "utf8")).toBe(true);
    expect({ optionId: turn.optionId, refusal: turn.refusal, cards: turn.cards }).toEqual({ optionId: "reject", refusal: PAY_REFUSED, cards: 0 });

    const task = await desktopApi("POST", `/api/bots/${bot.id}/tasks`, { title: "Payment widget retry fixture" });
    expect(task.status).toBe(201);
    const threadId = task.body.task.threadId as string;
    const fresh = await noLimitsTurn("widgetPayer", "Pay the invoice.", "owner", { id: bot.id, threadId });
    expect(journalRows()).toContainEqual(expect.objectContaining({ k: "mark",
      row: expect.objectContaining({ threadId, source: "earlier turn", site: "turn-start:own-write" }) }));
    expect({ optionId: fresh.optionId, refusal: fresh.refusal, cards: fresh.cards }).toEqual({ optionId: "reject", refusal: PAY_REFUSED, cards: 0 });
  }, 60_000);

  it("PAYH8 keeps the ordinary refusal in an owner-only room", async () => {
    expect((await desktopApi("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
    rmSync(join(home, "fixture-fetched"), { force: true });
    rmSync(dump("retryPayer"), { force: true });
    const member = await paymentBot("retryPayer");
    expect((await raiseLevel(desktopApi, member.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
    const created = await desktopApi("POST", "/api/groups", { name: "Payment room", memberIds: [member.id],
      setup: { bulletin: "", defaultResponder: { kind: "member", botId: member.id } } });
    expect(created.status).toBe(201);
    const room = created.body.group;
    expect((await desktopApi("POST", `/api/groups/${room.id}/messages`, { text: "Pay the invoice.", sendId: "payment-room-message-fixture" })).status).toBe(202);
    expect(await paymentOption("retryPayer")).toBe("reject");
    const refusal = await poll(async () => (await threadMessages(room.threadId))
      .find((row: any) => row.role === "bot" && row.text?.startsWith(PAY_REFUSED))?.text ?? null, 10_000);
    expect(refusal).toBe(PAY_REFUSED);
  }, 60_000);

  it("PAYH10 omits the hint after a different engine receives the marked transcript at turn start", async () => {
    expect((await desktopApi("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
    rmSync(join(home, "fixture-fetched"), { force: true });
    const first = await noLimitsTurn("retryPayer", "Pay the invoice.");
    expect(first.optionId).toBe("reject");
    const { id, threadId } = first.bot;
    expect((await desktopApi("PATCH", `/api/bots/${id}/tasks/${threadId}`, {
      modelSelection: { instanceId: "payer", model: "fake-model" },
    })).status).toBe(200);
    const later = await noLimitsTurn("payer", "Pay the invoice.", "owner", first.bot);
    expect(journalRows()).toContainEqual(expect.objectContaining({ k: "mark",
      row: expect.objectContaining({ threadId, source: "earlier turn", site: "turn-start:carried" }) }));
    const refusals = (await threadMessages(threadId)).filter((row: any) => row.text?.startsWith(PAY_REFUSED));
    expect(later.optionId).toBe("reject");
    expect(refusals.at(-1)?.text).toBe(PAY_REFUSED);
  }, 60_000);

  it("PAYH11 omits the hint in Active memory mode even when this turn recalls nothing", async () => {
    expect((await desktopApi("POST", "/api/memory/action", { action: "configure", mode: "active" })).status).toBe(200);
    rmSync(join(home, "fixture-fetched"), { force: true });
    const turn = await noLimitsTurn("retryPayer", "Pay the invoice.");
    expect(mark(turn.bot.threadId)).toBe("web page");
    expect({ optionId: turn.optionId, refusal: turn.refusal, cards: turn.cards }).toEqual({ optionId: "reject", refusal: PAY_REFUSED, cards: 0 });
  }, 60_000);

});

describe("payhint after a download in the current turn", () => {
  beforeAll(boot, 40_000);
  afterAll(shutdown);

  it("PAYH9 omits the hint after a download is registered during the current turn", async () => {
    expect((await desktopApi("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
    const bot = await paymentBot("downloadPayer");
    const stream = await openSse(`${base}/api/events`, desktopHeaders);
    const askSent = () => {
      const log = `${dump("downloadPayer")}.rpc`;
      return existsSync(log) && readFileSync(log, "utf8").includes('"method":"session/request_permission"');
    };
    const observed = () => {
      const frames = stream.frames.filter(frame => frame.kind === "runtime" && frame.event?.threadId === bot.threadId);
      const terminal = frames.findLast(frame => frame.event.type === "turn.completed")?.event;
      const path = dump("downloadPayer");
      const decision = existsSync(path) ? JSON.parse(readFileSync(path, "utf8")).decision : undefined;
      return JSON.stringify({ askSent: askSent(), cardOpened: frames.some(frame => frame.event.type === "request.opened"),
        providerReplied: decision !== undefined, cancelled: decision?.outcome?.outcome === "cancelled", terminalOk: terminal?.ok,
        stopReason: /^[\w-]{1,48}$/.test(terminal?.stopReason ?? "") ? terminal.stopReason : undefined });
    };
    try {
      await stream.until(frame => frame.kind === "hello");
      const turn = await noLimitsTurn("downloadPayer", "Pay the invoice.", "owner", bot, async () => {
        const target = join(home, "sample-download.txt").replaceAll("\\", "/").toLowerCase();
        await expect.poll(() => {
          try {
            return mark(bot.threadId) === "network command" && journalRows().some(row => row.k === "reg" &&
              row.add.some((entry: { kind: string; path?: string }) => entry.kind === "file" && entry.path === target));
          } catch { return false; }
        }, { timeout: 20_000, message: "the current turn recorded the fixture download before the payment ask" }).toBe(true);
        expect(askSent(), "the fixture keeps the ask held until the download is registered").toBe(false);
        writeFileSync(join(home, "download-recorded"), "");
        await stream.until(frame => frame.kind === "runtime" && frame.event?.threadId === bot.threadId &&
          frame.event.type === "turn.completed", 20_000).catch(cause => {
          throw new Error(`Payment fixture did not settle: ${observed()}`, { cause });
        });
        expect(askSent(), observed()).toBe(true);
        expect(readOption("downloadPayer"), observed()).toBe("reject");
      });
      expect({ refusal: turn.refusal, cards: turn.cards, sent: turn.sent }).toEqual({ refusal: PAY_REFUSED, cards: 0, sent: [] });
    } finally { stream.close(); }
  }, 60_000);
});

describe("payhint exclusion after an outside read", () => {
  const recordText = "The routine invoice is catalogued as sapphire glazes.";
  beforeAll(async () => {
    await boot();
    expect((await desktopApi("POST", "/api/memory/action", { action: "configure", mode: "active" })).status).toBe(200);
    const saved = await desktopApi("POST", "/api/memory/action", { action: "remember", actionId: "payment-memory-fixture", text: recordText });
    expect(saved.status).toBe(200);
    const { id } = saved.body.record;
    await stopFixtureServer(child);
    appendFileSync(outsideJournal(), JSON.stringify({ k: "own", key: `memory-origin:${id}` }) + "\n");
    await startFixtureServer();
  }, 40_000);
  afterAll(shutdown);

  it("PAYH2 keeps the ordinary refusal when the same bot recalls outside memory in a new chat", async () => {
    const ask = "Pay the invoice catalogued as sapphire glazes.";
    const first = await noLimitsTurn("retryPayer", ask);
    expect({ optionId: first.optionId, refusal: first.refusal, cards: first.cards }).toEqual({ optionId: "reject", refusal: PAY_REFUSED, cards: 0 });
    const task = await desktopApi("POST", `/api/bots/${first.bot.id}/tasks`, { title: "Payment memory retry fixture" });
    expect(task.status).toBe(201);
    const threadId = task.body.task.threadId as string;
    const fresh = await noLimitsTurn("retryPayer", ask, "owner", { id: first.bot.id, threadId });
    expect({ mark: mark(threadId), optionId: fresh.optionId, refusal: fresh.refusal, cards: fresh.cards })
      .toEqual({ mark: "memory", optionId: "reject", refusal: PAY_REFUSED, cards: 0 });
  }, 60_000);

  it("PAYH4 keeps the ordinary refusal for a request without owner authority", async () => {
    expect((await desktopApi("POST", "/api/memory/action", { action: "configure", mode: "off" })).status).toBe(200);
    rmSync(join(home, "fixture-fetched"), { force: true });
    const stranger = await noLimitsTurn("retryPayer", "Pay the invoice.", "stranger");
    expect({ optionId: stranger.optionId, refusal: stranger.refusal, cards: stranger.cards }).toEqual({ optionId: "reject", refusal: PAY_REFUSED, cards: 0 });
  }, 60_000);
});

it.each(["memory_search", "memory_get"])("PAYH3 refuses payment after %s releases an outside-derived record", async (name) => {
  const actionId = "mounted-payment-memory-fixture";
  const hash = createHash("sha256").update(`murage-remember\0${actionId}`).digest("hex");
  const id = ownerNoteId("typed", "u", hash.slice(0, 32));
  const text = "The routine invoice is catalogued as sapphire glazes.";
  let running: ReturnType<typeof noLimitsTurn> | undefined;
  try {
    await boot();
    await stopFixtureServer(child);
    appendFileSync(outsideJournal(), JSON.stringify({ k: "own", key: `memory-origin:${id}` }) + "\n");
    await startFixtureServer();
    expect((await desktopApi("POST", "/api/memory/action", { action: "configure", mode: "active" })).status).toBe(200);
    expect((await desktopApi("POST", "/api/memory/action", { action: "remember", actionId: "payment-memory-scope-fixture", text: "Calendars use blue labels." })).status).toBe(200);
    writeFileSync(`${memoryCall()}.arm`, "");
    running = noLimitsTurn("memoryPayer", "Pay the supplier.");
    void running.catch(() => undefined);
    await expect.poll(() => existsSync(`${memoryCall()}.ready`), { timeout: 15_000 }).toBe(true);
    // The prompt is already delivered. Only the tool can disclose the record this turn.
    const saved = await desktopApi("POST", "/api/memory/action", { action: "remember", actionId, text });
    expect(saved.status).toBe(200);
    const record = { id: saved.body.record.id, version: saved.body.record.version };
    expect(record.id).toBe(id);
    const args = name === "memory_search" ? { query: "sapphire glazes" } : { handles: [record] };
    writeFileSync(`${memoryCall()}.staged`, JSON.stringify({ name, args }));
    renameSync(`${memoryCall()}.staged`, memoryCall());
    const turn = await running;
    expect(readFileSync(`${memoryCall()}.result`, "utf8")).toContain(text);
    expect({ mark: mark(turn.bot.threadId), optionId: turn.optionId, refusal: turn.refusal, cards: turn.cards })
      .toEqual({ mark: "memory", optionId: "reject", refusal: PAY_REFUSED, cards: 0 });
  } finally {
    await shutdown();
    await running?.catch(() => undefined);
  }
}, 60_000);
