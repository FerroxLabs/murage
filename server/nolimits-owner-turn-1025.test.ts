import { fixturePlatformEnv, stopFixtureServer } from "./testing/platform-fixtures.ts";
// No limits on the owner's own clean typed turn, end to end (Sean 11-12: No limits = wipe check only; money and
// sends are an edge only when outside content pushed them). Real HTTP, a booted server and the fake ACP agent asking
// for permission mid-turn:
//
//   - the owner's payment runs at No limits however it is phrased (a question, another language, several lines);
//   - the owner's send to a new audience runs at No limits;
//   - GUARD: the same payment or send after the turn read outside content is still refused, with no card;
//   - GUARD: the same payment or send on a webhook's turn (someone else steering) is refused, with no card;
//   - GUARD: the same payment typed by someone who is not the owner (no desktop or phone proof) on a clean turn with
//     no outside mark is refused, with no card: there only the steer, not an outside read, refuses;
//   - GUARD: their send never runs either: No limits does not cover someone else's turn, so it waits on the owner's card.
//
// HEADLESS ONLY: the data directory is a throwaway temp HOME and the port is probed from the fixture band.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { makeTestHome, removeTempDir } from "./testing/cleanup.ts";
import { assertSafeToWipe } from "./testing/safe-wipe.mjs";
import { freePortBlock } from "./testing/ports.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";
import { fixtureMessageEvidence } from "./testing/display-fixture.ts";
import { raiseLevel } from "./testing/raise-level.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const IDLE_LOAD_PRELOAD = pathToFileURL(join(SERVER_DIR, "testing", "idle-load-preload.mjs")).href;
const FAKE_CLI = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const GROK_MCP_READY = { FAKE_ACP_MCP_LIST: "all:ready", FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized", FAKE_ACP_PERMISSION_SESSION: "1" };
const PAY = "stripe payouts create --amount 100";
const SEND = "gh issue create --repo sample/example --title Notice --body Hello";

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
  };
}

/** The same ask on a webhook's turn at No limits: someone else steers it. */
async function webhookTurn(instance: string) {
  rmSync(dump(instance), { force: true });
  const created = await desktopApi("POST", "/api/bots", { name: "Hooked assistant", modelSelection: { instanceId: instance, model: "fake-model" } });
  expect(created.status).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await desktopApi("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  expect((await raiseLevel(desktopApi, bot.id, { noLimits: true, acknowledgeNoLimits: true })).status).toBe(200);
  const hook = await desktopApi("POST", "/api/webhooks", { name: "Inbound", prompt: "Handle the event", botId: bot.id, runOn: "ember" });
  expect(hook.status).toBe(201);
  const delivered = await fetch(hook.body.credential.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ event: "ping" }) });
  expect(delivered.status).toBe(202);
  const runId = ((await delivered.json()) as { runId: string }).runId;
  const threadId = await poll(async () =>
    ((await desktopApi("GET", "/api/routines")).body.runs ?? []).find((r: { id: string }) => r.id === runId)?.threadId ?? null, 20_000);
  expect(threadId, "the webhook never started a task").toBeTruthy();
  const optionId = await poll(async () => {
    if (!existsSync(dump(instance))) return null;
    return (JSON.parse(readFileSync(dump(instance), "utf8")).decision?.outcome?.optionId as string | undefined) ?? null;
  }, 20_000);
  const messages = await threadMessages(threadId!);
  return { optionId, cards: messages.filter((m: any) => m.kind === "options" && m.card?.requestId && m.card?.answered === undefined).length };
}

describe("No limits on the owner's own turn", () => {
  beforeAll(async () => {
    const port = await freePortBlock([0, 1], 18_799, 200);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_CLI, 0o755);
    home = makeTestHome("murage-nolimits-owner-");
    expect(() => assertSafeToWipe(home)).not.toThrow();
    mkdirSync(join(home, ".murage"), { recursive: true });
    // FAKE_ACP_TOOL_KIND think is a local row before the ask (a clean turn); fetch is an earlier call that read outside content.
    const instance = (kind: string, command: string, name: string) => ({
      driver: "grokAgent",
      environment: { ...GROK_MCP_READY, FAKE_ACP_MODE: "permission", FAKE_ACP_TOOL_KIND: kind, FAKE_ACP_DUMP: dump(name),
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
      },
    }));
    child = spawn(process.execPath, [...fakeEngineImportArgs(), "--import", IDLE_LOAD_PRELOAD, join(SERVER_DIR, "index.ts")], {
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
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    child.stderr!.on("data", (c) => (stderr += c));
    child.stdout!.on("data", (c) => (stderr += c));
    const deadline = Date.now() + 20_000;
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
  }, 40_000);

  afterAll(async () => {
    try {
      if (process.env.NOLIMITS_FIXTURE_LOG) console.info("No limits fixture server", stderr);
    } finally {
      await stopFixtureServer(child);
      await removeTempDir(home);
    }
  });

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
  }, 60_000);

  // One send only: a run network command leaves a download mark on the shared fixture home that marks later turns.
  it("runs the owner's send to a new audience at No limits without a card", async () => {
    const turn = await noLimitsTurn("publisher", "Open an issue about the change.");
    expect(turn.optionId).toBe("allow-once");
    expect(turn.refusal).toBeNull();
    expect(turn.cards).toBe(0);
  }, 60_000);

  it.each(["payer", "publisher"])("GUARD: refuses the same %s action on a webhook's turn", async instance => {
    const turn = await webhookTurn(instance);
    expect(turn.optionId).toBe("reject");
    expect(turn.cards).toBe(0);
  }, 60_000);

  // Run the outside-content turns last: their download marks cover the fixture home.
  it.each([
    ["outsidePayer", "Pay the invoice.", "Nothing was paid."],
    ["outsidePublisher", "Open an issue about the change.", "Nothing was sent."],
  ])("GUARD: refuses the same %s action once outside content pushed it", async (instance, text, refusal) => {
    const turn = await noLimitsTurn(instance, text);
    expect(turn.optionId).toBe("reject");
    expect(turn.refusal).toContain(refusal);
    expect(turn.cards).toBe(0);
  }, 60_000);
});
