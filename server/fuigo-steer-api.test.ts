// A message sent while a Fuigo bot works steers its running turn, through the
// real server and the fake ACP CLI (no Flux key). The server records the
// steered message itself, so each steer must end as exactly ONE persisted
// user message: when Fuigo runs it as its own `interject-fallback-` turn after
// the prompt result, and when Fuigo neither answers nor echoes it in time
// (uncertain: recorded once, marked unconfirmed, never queued, and the late
// echo clears the mark).
//
// Same server-spawn pattern as fuigo-unbound-image-api.test.ts.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { SendStore } from "./send-store.ts";
import { TURN_INTERRUPTED_NOTE } from "./turn-outcome.ts";
import { fakeEngineImportArgs, powerBlockTestEnv } from "./testing/power-block-test.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_ACP = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
const posixOnly = describe.skipIf(process.platform === "win32");

let base: string;
let desktopHeaders: Record<string, string>;
let child: ChildProcess;
let home: string;
let stderr = "";
let port: number;

const request = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...desktopHeaders, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json() };
};
const messages = async (threadId: string) => (await request("GET", `/api/threads/${threadId}/messages?limit=200`)).body.messages as any[];
const busy = async (botId: string) => (await request("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === botId)?.busy;
const prompts = (instance: string) => {
  const dump = join(home, `${instance}-rpc.json`);
  return (existsSync(dump) ? (JSON.parse(readFileSync(dump, "utf8")) as string[]) : []).filter((method) => method === "session/prompt").length;
};
const allPrompts = (instance: string) => readFileSync(join(home, instance + ".log"), "utf8").trim().split("\n")
  .filter(line => JSON.parse(line).method === "session/prompt").length;
const userCopies = async (threadId: string, text: string) => (await messages(threadId)).filter((m) => m.role === "user" && m.text === text);

async function bootServer(homeDir: string, port: number): Promise<{ child: ChildProcess; desktop: Record<string, string> }> {
  const url = `http://127.0.0.1:${port}`;
  mkdirSync(join(homeDir, ".murage"), { recursive: true });
  mkdirSync(join(homeDir, ".fuigo"), { recursive: true });
  writeFileSync(join(homeDir, ".fuigo", "auth.json"), "{}");
  const instance = (name: string, interject: string, extra: Record<string, string> = {}) => ({
    driver: "fuigoAgent",
    environment: {
      FAKE_ACP_MODE: "echo-gated",
      FAKE_ACP_MCP_LIST: "all:ready",
      FAKE_ACP_MCP_READY: "1",
      ...(name.startsWith("checkpoint") && {
        FAKE_ACP_SESSION_NEW_GATE: join(homeDir, name + ".session"),
        FAKE_ACP_PROMPT_DUMP: join(homeDir, name + ".prompt"),
      }),
      FAKE_ACP_GATE_FILE: join(homeDir, `${name}.gate`),
      FAKE_ACP_RPC_LOG: join(homeDir, name + ".log"),
      FAKE_ACP_RPC_DUMP: join(homeDir, `${name}-rpc.json`),
      FAKE_ACP_INTERJECT: interject,
      FAKE_ACP_LATE_ECHO_MS: "1500",
      ...extra,
    },
    config: { cli: FAKE_ACP, fullAuto: false },
  });
  writeFileSync(
    join(homeDir, ".murage", "config.json"),
    JSON.stringify({ engineDiscovery: "explicit", instances: {
      fuigo: instance("fuigo", "fallback"), fuigoSilent: instance("fuigoSilent", "silent"),
      checkpoint7: instance("checkpoint7", "fallback"), checkpoint8: instance("checkpoint8", "fallback"),
      failed: instance("failed", "fallback", { FAKE_ACP_MODE: "gated-result:error", FAKE_ACP_PROMPT_GATE: join(homeDir, "failed.gate"), FAKE_ACP_INTERJECT_TOOL: "1" }),
      interrupted: instance("interrupted", "silent", { FAKE_ACP_LATE_ECHO_MS: "120000" }),
      unknown: instance("unknown", "silent", { FAKE_ACP_LATE_ECHO_MS: "120000" }),
      previous: instance("previous", "fallback"),
      starting: instance("starting", "fallback", { FAKE_ACP_SESSION_NEW_GATE: join(homeDir, "starting.session") }),
      fuigoTool: instance("fuigoTool", "fallback", { FAKE_ACP_INTERJECT_TOOL: "1" }),
    } }),
  );
  const proc = spawn(process.execPath, [...fakeEngineImportArgs(), "--import", pathToFileURL(join(SERVER_DIR, "testing", "idle-load-preload.mjs")).href, join(SERVER_DIR, "index.ts")], {
    windowsHide: true,
    cwd: join(SERVER_DIR, ".."),
    env: {
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      ...powerBlockTestEnv(),
      HOME: homeDir,
      USERPROFILE: homeDir,
      MURAGE_PORT: String(port),
      MURAGE_WEBHOOK_PORT: String(port + 1),
      MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1",
      MURAGE_MODEL_PROVIDER_CONNECTIONS: "",
      MURAGE_MODEL_PROVIDER_COMMIT_TOKEN: "",
      MURAGE_FUIGO_INTERJECT_ACK_MS: "500",
      MURAGE_FUIGO_FALLBACK_GRACE_MS: "500",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  proc.stderr!.on("data", (c) => (stderr += c));
  proc.stdout!.on("data", (c) => (stderr += c));
  const deadline = Date.now() + 20_000;
  for (;;) {
    try {
      if ((await fetch(`${url}/api/health`)).ok) break;
    } catch {
      /* not up yet */
    }
    if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr}`);
    await new Promise((r) => setTimeout(r, 150));
  }
  const proof = (await fetch(`${url}/api/desktop-secret`).then((r) => r.json())) as { secret: string };
  return { child: proc, desktop: { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret } };
}

async function createBot(name: string, instanceId: string): Promise<{ id: string; threadId: string }> {
  const created = await request("POST", "/api/bots", { name, modelSelection: { instanceId, model: "fake-acp-model" } });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const bot = created.body.bot as { id: string; threadId: string };
  expect((await request("PATCH", `/api/bots/${bot.id}`, { autoApprove: true, autoReview: "off", computer: "off", browser: false, composio: false })).status).toBe(200);
  return bot;
}

/** A bot on `instanceId` whose first turn is running and held at its gate. */
async function busyBot(name: string, instanceId: string) {
  const bot = await createBot(name, instanceId);
  const first = await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Count the invoices" });
  expect(first.status, JSON.stringify(first.body)).toBe(202);
  await expect.poll(() => prompts(instanceId), { timeout: 30_000 }).toBe(1);
  expect(await busy(bot.id)).toBe(true);
  return bot;
}

posixOnly("Fuigo steer persists one user message (fake ACP CLI through the server)", () => {
  beforeAll(async () => {
    port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_ACP, 0o755);
    home = mkdtempSync(join(tmpdir(), "murage-fuigo-steer-"));
    ({ child, desktop: desktopHeaders } = await bootServer(home, port));
  }, 40_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it("a steer Fuigo runs as a fallback turn is one user message, and its reply lands in the same turn", async () => {
    const bot = await busyBot("Fuigo steer fallback", "fuigo");
    const steer = await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Also check the totals" });
    expect(steer.status, JSON.stringify(steer.body)).toBe(202);
    expect(steer.body).toMatchObject({ steered: true });
    expect(steer.body.queued).toBeUndefined();
    writeFileSync(join(home, "fuigo.gate"), "go");
    await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
    expect(await userCopies(bot.threadId, "Also check the totals")).toHaveLength(1);
    expect((await messages(bot.threadId)).some((m) => m.role === "bot" && String(m.text ?? "").includes("fallback reply #1"))).toBe(true);
    // Nothing queued behind it: no second prompt ran it again.
    await new Promise((r) => setTimeout(r, 1000));
    expect(prompts("fuigo")).toBe(1);
    expect(await userCopies(bot.threadId, "Also check the totals")).toHaveLength(1);
  }, 60_000);

  it("an unconfirmed steer is recorded once, never queued, and its late echo clears the status", async () => {
    const bot = await busyBot("Fuigo steer silent", "fuigoSilent");
    const steer = await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "And the tax line" });
    expect(steer.status, JSON.stringify(steer.body)).toBe(202);
    expect(steer.body).toMatchObject({ steered: true });
    expect(steer.body.queued).toBeUndefined();
    const [recorded] = await userCopies(bot.threadId, "And the tax line");
    expect(recorded).toMatchObject({ steered: true, steerUnconfirmed: true });
    expect(typeof recorded.steerId).toBe("string");
    // Fuigo's late echo (1.5 s after the steer) confirms it.
    await expect.poll(async () => (await userCopies(bot.threadId, "And the tax line"))[0]?.steerUnconfirmed, { timeout: 15_000 }).toBe(false);
    writeFileSync(join(home, "fuigoSilent.gate"), "go");
    await expect.poll(() => busy(bot.id), { timeout: 30_000 }).toBe(false);
    await new Promise((r) => setTimeout(r, 1000));
    expect(prompts("fuigoSilent")).toBe(1);
    expect(await userCopies(bot.threadId, "And the tax line")).toHaveLength(1);
  }, 60_000);

  it.each([7, 8])("publishes the submitted capture across %i newer steers", async count => {
    const instance = "checkpoint" + count;
    const { id, threadId } = await createBot("Checkpoint fixture " + count, instance);
    const send = (text: string) => request("POST", `/api/bots/${id}/messages`, { threadId, text });
    const path = (suffix: string) => join(home, instance + suffix);
    const original = "Prepare a draft invoice.";
    const steers = Array.from({ length: count }, (_, i) => "Add invoice item " + i);
    const db = new DatabaseSync(join(home, ".murage", "messages.db"), { readOnly: true });
    const captures = () => db.prepare(`SELECT j.id,j.status,p.record_id AS publication,b.subject_id AS debt,
        x.reason AS excluded,json_extract(v.payload,'$.text') AS text
      FROM memory_jobs j JOIN memory_sources s ON s.id=j.source_id AND s.revision=j.source_revision
      JOIN memory_source_versions v ON v.source_id=s.id AND v.revision=s.revision
      LEFT JOIN memory_checkpoint_publications p ON p.job_id=j.id
      LEFT JOIN memory_scope_bindings b ON b.id='checkpoint-debt:'||j.id
      LEFT JOIN send_replay_exclusions x ON x.thread_id=s.thread_id AND x.message_id=s.message_id
      WHERE j.stage='capture' AND s.thread_id=? AND s.speaker IN ('owner','user') AND s.kind<>'turn' ORDER BY s.rowid`).all(threadId);
    try {
      expect((await send(original)).status).toBe(202);
      await expect.poll(() => existsSync(path(".session.waiting")), { timeout: 20000 }).toBe(true);
      const held = { status: "complete", publication: null, debt: "checkpoint-disposition", excluded: "not_submitted" };
      await expect.poll(() => captures()[0], { timeout: 20000 }).toMatchObject({ ...held, text: original });
      const job = captures()[0].id;
      expect(db.prepare("SELECT record_id,record_version,sequence FROM memory_checkpoint_heads WHERE thread_id=?").all(threadId))
        .toEqual([{ record_id: null, record_version: null, sequence: 0 }]);
      expect(prompts(instance)).toBe(0);
      writeFileSync(path(".session"), "go");
      await expect.poll(() => existsSync(path(".prompt")), { timeout: 15000 }).toBe(true);
      expect(readFileSync(path(".prompt"), "utf8")).toContain(original);
      for (const text of steers) {
        const steer = await send(text);
        expect(steer.status).toBe(202);
        expect(steer.body).toMatchObject({ steered: true });
      }
      await expect.poll(captures, { timeout: 25000 }).toMatchObject([
        { ...held, id: job, text: original, excluded: null }, ...steers.map(text => ({ ...held, text })),
      ]);
      expect(await busy(id)).toBe(true);
      writeFileSync(path(".gate"), "go");
      await expect.poll(() => busy(id), { timeout: 30000 }).toBe(false);
      expect(await userCopies(threadId, original)).toHaveLength(1);
      expect((await messages(threadId)).some(m => m.role === "bot" && m.text?.includes("echo:") && m.text.includes(original))).toBe(true);
      const terminal = captures();
      expect(terminal.slice(1)).toMatchObject(steers.map(text => ({ ...held, text })));

      const next = "Check the total on a subsequent turn.";
      expect((await send(next)).status).toBe(202);
      await expect.poll(() => busy(id), { timeout: 30000 }).toBe(false);
      const published = { status: "complete", publication: expect.any(String), debt: null, excluded: null };
      await expect.poll(() => captures().find(row => row.text === next), { timeout: 20000 }).toMatchObject(published);
      expect(captures()[0]).toMatchObject({ ...published, id: job, text: original });
      expect(terminal[0].debt).not.toBe("checkpoint-disposition");
      expect(captures().slice(1, -1)).toMatchObject(steers.map(text => ({ ...held, text })));
    } finally { db.close(); }
  }, 120000);

  const cards = async (threadId: string) => (await request("GET", "/api/bots")).body.pendingSends?.[threadId] ?? [];

  it("retires the original card on Send again after Stop before the first prompt", async () => {
    const { id, threadId } = await createBot("Starting turn", "starting");
    const route = `/api/bots/${id}/messages`;
    const text = "Include the shipping cost", sendId = "fixture-shipping";
    expect((await request("POST", route, { threadId, text: "Count the invoices" })).status).toBe(202);
    await expect.poll(() => existsSync(join(home, "starting.session.waiting")), { timeout: 20000 }).toBe(true);
    const followUp = request("POST", route, { threadId, text, sendId });
    await expect.poll(async () => (await request("GET", `/api/sends/${threadId}/${sendId}`)).body.status).toBe("dispatched");
    expect((await request("POST", route, { threadId, text: "stop" })).body).toMatchObject({ stopped: true });
    expect((await followUp).body).toMatchObject({ held: true });
    expect(await userCopies(threadId, text)).toHaveLength(0);
    const pending = await cards(threadId);
    expect(pending).toMatchObject([{ sendId, text, state: "refused", stopGen: expect.any(String) }]);
    expect(allPrompts("starting")).toBe(0);
    writeFileSync(join(home, "starting.session"), "go");
    writeFileSync(join(home, "starting.gate"), "go");
    const press = { threadId, text, sendId, stopGen: pending[0].stopGen, resend: true, actionId: "fixture-shipping-press" };
    expect((await request("POST", route, press)).status).toBe(202);
    await expect.poll(() => allPrompts("starting"), { timeout: 20000 }).toBe(1);
    await expect.poll(() => busy(id), { timeout: 20000 }).toBe(false);
    expect(await userCopies(threadId, text)).toHaveLength(1);
    expect(await cards(threadId)).toEqual([]);
  }, 60000);

  it("keeps a follow-up after tool work and failure without running it again", async () => {
    const bot = await busyBot("Failed turn", "failed");
    const text = "Include the freight charge", sendId = "fixture-chat-freight-01";
    const route = `/api/bots/${bot.id}/messages`;
    expect((await request("POST", route, { text, sendId })).body).toMatchObject({ steered: true });
    await expect.poll(async () => (await messages(bot.threadId)).at(-1)?.role, { timeout: 15000 }).toBe("bot");
    writeFileSync(join(home, "failed.gate"), "go");
    await expect.poll(() => busy(bot.id), { timeout: 30000 }).toBe(false);
    await request("POST", route, { text, sendId });
    await new Promise(resolve => setTimeout(resolve, 1500));
    expect({ prompts: allPrompts("failed"), cards: await cards(bot.threadId) }).toMatchObject({
      prompts: 1, cards: [{ text, sendId, state: "refused", notice: "notConfirmed" }],
    });
    expect(await userCopies(bot.threadId, text)).toHaveLength(1);
  }, 60000);

  it("holds a recent delivered line put back by the previous version across ordinary restart", async () => {
    const bot = await busyBot("Earlier queue", "previous");
    const text = "File the receipt", sendId = "fixture-chat-receipt-01";
    const sent = await request("POST", `/api/bots/${bot.id}/messages`, { text, sendId });
    expect(sent.body).toMatchObject({ steered: true });
    writeFileSync(join(home, "previous.gate"), "go");
    await expect.poll(() => busy(bot.id), { timeout: 30000 }).toBe(false);
    await waitForExit(child, { signal: "SIGTERM" });
    // The old writer returns a delivered line without changing its steered mark.
    const db = new DatabaseSync(join(home, ".murage", "messages.db"));
    try {
      const ledger = new SendStore(() => db);
      const row = ledger.bySendId(bot.threadId, sendId)!;
      expect(ledger.requeueDelivered(row.seq, sent.body.message.id, text)).toBe(true);
    } finally { db.close(); }
    ({ child, desktop: desktopHeaders } = await bootServer(home, port));
    for (const end = Date.now() + 20000; Date.now() < end && allPrompts("previous") === 1; ) {
      if ((await cards(bot.threadId))[0]?.state === "refused") break;
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    expect({ prompts: allPrompts("previous"), cards: await cards(bot.threadId) }).toMatchObject({
      prompts: 1, cards: [{ text, sendId, state: "refused", notice: "notConfirmed" }],
    });
    expect(await userCopies(bot.threadId, text)).toHaveLength(1);
  }, 60000);

  it("offers an unconfirmed line before and after restart and remembers Dismiss", async () => {
    const bot = await busyBot("No answer", "unknown");
    const text = "Include the tax", sendId = "fixture-chat-tax-01";
    const sent = await request("POST", `/api/bots/${bot.id}/messages`, { text, sendId });
    expect(sent.body.message).toMatchObject({ steered: true, steerUnconfirmed: true });
    writeFileSync(join(home, "unknown.gate"), "go");
    await expect.poll(() => busy(bot.id), { timeout: 30000 }).toBe(false);
    const before = await cards(bot.threadId);
    await waitForExit(child, { signal: "SIGTERM" });
    ({ child, desktop: desktopHeaders } = await bootServer(home, port));
    const after = await cards(bot.threadId);
    const card = { text, sendId, state: "refused", notice: "notConfirmed", queueId: sent.body.message.queueId };
    expect({ before, after, prompts: allPrompts("unknown") }).toMatchObject({ before: [card], after: [card], prompts: 1 });
    expect((await request("DELETE", `/api/bots/${bot.id}/queue/${card.queueId}`)).status).toBe(200);
    await waitForExit(child, { signal: "SIGTERM" });
    ({ child, desktop: desktopHeaders } = await bootServer(home, port));
    expect(await cards(bot.threadId)).toEqual([]);
    expect(allPrompts("unknown")).toBe(1);
    expect(await userCopies(bot.threadId, text)).toHaveLength(1);
  }, 90000);

  it("recovers a pending follow-up if the process exits before the turn ends", async () => {
    const bot = await busyBot("Interrupted turn", "interrupted");
    const text = "Include the postage", sendId = "fixture-chat-postage";
    const route = `/api/bots/${bot.id}/messages`;
    const sent = await request("POST", route, { text, sendId });
    expect(sent.body.message).toMatchObject({ steered: true, steerUnconfirmed: true });
    await waitForExit(child, { signal: "SIGKILL" });
    ({ child, desktop: desktopHeaders } = await bootServer(home, port));
    const pending = await cards(bot.threadId);
    expect(pending).toMatchObject([{ text, sendId, state: "refused", notice: "notConfirmed" }]);
    expect(allPrompts("interrupted")).toBe(1);
    expect(await userCopies(bot.threadId, text)).toHaveLength(1);
    writeFileSync(join(home, "interrupted.gate"), "go");
    const press = { text, sendId, resend: true, actionId: "fixture-chat-press" };
    expect((await request("POST", route, press)).status).toBe(202);
    await expect.poll(() => allPrompts("interrupted"), { timeout: 20000 }).toBe(2);
    await expect.poll(() => busy(bot.id), { timeout: 20000 }).toBe(false);
    expect((await request("POST", route, press)).status).toBeLessThan(300);
    expect(allPrompts("interrupted")).toBe(2);
  }, 90000);

  // C13 change 4, steer class (ASTRA :21685 on 88324b3ae7): a steer the engine took is a newer owner row inside the SAME running turn. When
  // that turn then shows a tool card and the app is killed unanswered, the next start still gives the turn its one interrupted note.
  // Last in this file: it kills and restarts the shared server.
  it("C13 a steered turn killed after a tool card gets one interrupted note at the next start", async () => {
    const bot = await busyBot("Fuigo steer crash", "fuigoTool");
    const steer = await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "Also the credit notes" });
    expect(steer.status, JSON.stringify(steer.body)).toBe(202);
    expect(steer.body).toMatchObject({ steered: true });
    // setup: owner line, steered owner line, then the turn's tool card, and no answer text
    await expect.poll(async () => (await messages(bot.threadId)).map((m) => `${m.role}:${m.kind}:${m.steered === true}`).join(" "), { timeout: 15_000 })
      .toMatch(/user:text:false user:text:true bot:(?!text)\w+:false$/);
    await waitForExit(child, { signal: "SIGKILL" });
    ({ child, desktop: desktopHeaders } = await bootServer(home, port));
    const notes = async () => (await messages(bot.threadId)).filter((m) => m.role === "bot" && m.tool?.name === TURN_INTERRUPTED_NOTE).length;
    await expect.poll(notes, { timeout: 20_000 }).toBeGreaterThan(0);
    // one note, after the tool card (a second sweep pass or a second start would add none: the note ends the turn)
    await new Promise((r) => setTimeout(r, 5000));
    expect(await notes(), "C13 steer: interrupted notes for the killed steered turn").toBe(1);
    expect((await messages(bot.threadId)).at(-1)?.tool?.name).toBe(TURN_INTERRUPTED_NOTE);
  }, 90_000);
});
