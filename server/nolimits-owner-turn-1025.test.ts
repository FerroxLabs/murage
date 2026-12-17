import { fixturePlatformEnv, stopFixtureServer } from "./testing/platform-fixtures.ts";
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
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeTestHome, removeTempDir } from "./testing/cleanup.ts";
import { assertSafeToWipe } from "./testing/safe-wipe.mjs";
import { bootOnOwnPorts } from "./testing/own-ports.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";
import { fixtureMessageEvidence } from "./testing/display-fixture.ts";
import { raiseLevel } from "./testing/raise-level.ts";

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
// What was dispatched after an allow: the engine runs the allowed call (FAKE_ACP_RUN_PATH) and the fixture's mail and gh
// stubs, the only programs it can reach, append each dispatched call to this instance's outbox.
const outbox = (instance: string) => `${dump(instance)}.outbox`;
const ran = (instance: string) => existsSync(outbox(instance))
  ? readFileSync(outbox(instance), "utf8").trim().split("\n").filter(Boolean) : [];

async function poll<T>(read: () => Promise<T | null>, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** One No limits turn on a fresh bot; returns the engine's permission answer and the thread. The owner sends from
 * the desktop; `stranger` sends the same text with no desktop or phone proof (someone else at the chat). */
async function noLimitsTurn(instance: string, text: string, sender: "owner" | "stranger" = "owner") {
  rmSync(dump(instance), { force: true });
  rmSync(outbox(instance), { force: true });
  const created = await desktopApi("POST", "/api/bots", { name: "No limits assistant", modelSelection: { instanceId: instance, model: "fake-model" } });
  expect(created.status).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  expect((await desktopApi("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
  const send = sender === "owner" ? desktopApi : request;
  expect((await send("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text })).status).toBe(202);
  const optionId = await poll(async () => {
    if (!existsSync(dump(instance))) return null;
    return (JSON.parse(readFileSync(dump(instance), "utf8")).decision?.outcome?.optionId as string | undefined) ?? null;
  }, 20_000);
  const idle = await poll(async () => {
    const bots = (await desktopApi("GET", "/api/bots?messages=0")).body.bots;
    const task = bots.find((b: any) => b.id === bot.id)?.tasks.find((t: any) => t.threadId === bot.threadId);
    return task && !task.busy ? task : null;
  }, optionId ? 20_000 : 2_000);
  // the owner's turn always ends; a stranger's held card keeps its turn open, and its rows assert on the card instead
  if (sender === "owner") expect(idle).not.toBeNull();
  const messages = await threadMessages(bot.threadId);
  return {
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
    chmodSync(FAKE_CLI, 0o755);
    home = makeTestHome("murage-nolimits-owner-");
    expect(() => assertSafeToWipe(home)).not.toThrow();
    mkdirSync(join(home, ".murage"), { recursive: true });
    mkdirSync(join(home, "telegram"));
    mkdirSync(join(home, "bin"));
    // The isolated mail and gh endpoints: plain node scripts (no shell, no exec bit, as on Windows), each records the call it was handed.
    for (const program of ["mail", "gh"])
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
      instances: {
        payer: instance("think", PAY, "payer"),
        publisher: instance("think", SEND, "publisher"),
        outsidePayer: instance("fetch", PAY, "outsidePayer"),
        outsidePublisher: instance("fetch", SEND, "outsidePublisher"),
        mailer: instance("think", MAIL("first.contact@example.test"), "mailer"),
        routineMailer: instance("think", MAIL("routine.contact@example.test"), "routineMailer"),
        outsideMailer: instance("fetch", MAIL("other.contact@example.test"), "outsideMailer"),
        channelMailer: instance("fetch", MAIL("dm.contact@example.test"), "channelMailer"),
      },
    }));
    const port = (await bootOnOwnPorts((port) => {
      child = spawn(process.execPath, [...fakeEngineImportArgs(), "--import", IDLE_LOAD_PRELOAD, "--import", TELEGRAM_PRELOAD, join(SERVER_DIR, "index.ts")], {
        windowsHide: true,
        cwd: join(SERVER_DIR, ".."),
        env: { ...powerBlockTestEnv(), ...fixturePlatformEnv(),
          ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
          HOME: home,
          USERPROFILE: home,
          NODE_ENV: "test",
          MURAGE_ENGINE_EXCLUSION_PATH: process.env.MURAGE_ENGINE_EXCLUSION_PATH,
          MURAGE_PORT: String(port),
          MURAGE_WEBHOOK_PORT: String(port + 1),
          MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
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
    const turn = await noLimitsTurn("payer", text);
    expect(turn.optionId).toBe("allow-once");
    expect(turn.refusal).toBeNull();
    expect(turn.cards).toBe(0);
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
    const turn = await noLimitsTurn("publisher", "Open an issue about the change.", "stranger");
    expect(turn.optionId).toBeNull();
    expect(turn.refusal).toBeNull();
    expect(turn.cards).toBe(1);
    expect(turn.sent).toEqual([]);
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
