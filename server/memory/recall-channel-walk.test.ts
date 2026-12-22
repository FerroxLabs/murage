// M22 W5 (DESIGN-L3PENDING-1026, HIGH-3 channel leg) through the actual server: a person the owner linked (not the
// owner) talks to the chief over a Telegram channel, and the owner forgets one of that person's records. While the
// Forget's walk is in flight the person's turn is a content reader (index.ts memoryNotOwner): what rests on the
// replies the walk still checks is left out at build, and the turn runs. HIGH-3 (M3, every reader the owner's
// settled view) builds a frame the dispatch's retained fence refuses, so the person's turn never runs.
// Synthetic fixture text only; fake engine, fake Telegram Bot API (testing/telegram-fetch-preload.mjs), no network.
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { holdBulkRevoke, openFixtureBulk } from "./testing/hold-bulk-revoke.ts";

const CHANNEL = "Our shared filing tray colour is B30_CHANNEL_CANARY.";
const OWNER_LINE = "Our shared filing tray label is B30_OWNER_CANARY.";
const PERSON_FORGET = "My desk lamp shade is B30_PERSON_FORGET_CANARY.";
const BULK_ROOT = "The workshop cabinet is B30_CHANNEL_BULK_CANARY.";
const posixOnly = describe.skipIf(process.platform === "win32");
let fixture: VerificationServer, headers: Record<string, string>;
let sequence = 0;
const WALK_HOLD = join(tmpdir(), `b30-channel-walk-hold-${process.pid}-${Date.now()}`);
const WALK_HOLD_SOURCE = holdBulkRevoke(WALK_HOLD);
const TELEGRAM_SOURCE = `{
  const fs = await import('node:fs'), path = await import('node:path');
  process.env.FAKE_TELEGRAM_DIR = path.join(process.env.MURAGE_DATA_DIR, 'telegram-fixture');
  fs.mkdirSync(process.env.FAKE_TELEGRAM_DIR, { recursive: true });
  await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/telegram-fetch-preload.mjs")).href)});
}`;

const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const value = await response.json() as any;
  expect(response.status, `${method} ${path}: ${JSON.stringify(value)}`).toBeLessThan(300);
  return value;
};
const readJson = (path: string) => { try { return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null; } catch { return null; } };
const idle = async () => { const state = await api("GET", "/api/bots?messages=0"); return !state.bots.some((bot: any) => bot.busy) && !state.groups.some((group: any) => group.busyBotId || group.working); };
const query = <T>(sql: string, ...values: string[]) => { const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try { return db.prepare(sql).all(...values) as T[]; } finally { db.close(); } };
const walkPending = () => query(`SELECT 1 FROM memory_deny_pending WHERE revoke_id IN (${openFixtureBulk})`).length;
const marker = () => `(turn number ${++sequence} end)`;
const rememberedLines = (prompt: string, canary: string) => (prompt.split("<remembered-context>")[1]?.split("</remembered-context>")[0] ?? "").split(/\\n(?=- m\d+ \()/).filter(line => line.includes(canary));
const recordSql = "SELECT id FROM memory_records WHERE kind='source' AND state='active' AND text LIKE ?";

const updates: unknown[] = [];
/** One Telegram message from the paired chat (user 777), written where the fake Bot API's getUpdates reads it. */
const arrives = (text: string) => {
  const id = updates.length + 1;
  updates.push({ update_id: id, message: { message_id: id, date: 1_700_000_000 + id, text, from: { id: 777, is_bot: false }, chat: { id: 777, type: "private" } } });
  const file = join(fixture.info.dataDir, "telegram-fixture", "updates.json");
  writeFileSync(file + ".tmp", JSON.stringify(updates)); renameSync(file + ".tmp", file);
};
/** A channel turn from the linked person: whether the engine got it and went idle, its frame, and what the server logged meanwhile. */
async function channelTurn(text: string) {
  const tag = marker(), from = existsSync(fixture.info.logPath) ? readFileSync(fixture.info.logPath).length : 0;
  arrives(`${text} ${tag}`);
  let dump: any, ran = true;
  try {
    await expect.poll(() => { dump = readJson(fixture.fixtureDumpPath); return JSON.stringify(dump?.prompt ?? null).includes(tag); }, { timeout: 30000 }).toBe(true);
    await expect.poll(idle, { timeout: 20000 }).toBe(true);
  } catch { ran = false; }
  await new Promise(done => setTimeout(done, 500));
  return { ran, prompt: ran ? JSON.stringify(dump.prompt) : "", log: readFileSync(fixture.info.logPath).subarray(from).toString("utf8") };
}
const memoryLog = (log: string) => log.split("\n").filter(line => /memory/i.test(line)).join(" || ").slice(0, 3000);
async function ownerTurn(botId: string, threadId: string, text: string) {
  const tag = marker();
  await api("POST", `/api/bots/${botId}/messages`, { threadId, text: `${text} ${tag}` });
  await expect.poll(() => JSON.stringify(readJson(fixture.fixtureDumpPath)?.prompt ?? null).includes(tag), { timeout: 20000 }).toBe(true);
  await expect.poll(idle, { timeout: 20000 }).toBe(true);
}

posixOnly("M22 W5: a channel person's turn while an owner's Forget walks", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: "process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';\n" + WALK_HOLD_SOURCE + "\n" + TELEGRAM_SOURCE });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
    expect((await api("GET", "/api/memory/status")).mode).toBe("active");
  }, 30000);
  afterAll(async () => { await fixture?.close(); rmSync(WALK_HOLD, { force: true }); });

  it("runs the channel person's turn while the walk is in flight, its lines waiting for the walk, never the owner's line or the forgotten record", async () => {
    const model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
    const create = async (name: string) => {
      const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).bot;
      await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
      return bot as { id: string; threadId: string };
    };
    const chief = await create("Chief fixture"), other = await create("Other fixture");
    await ownerTurn(other.id, other.threadId, BULK_ROOT);
    await expect.poll(() => query(recordSql, "%B30_CHANNEL_BULK_CANARY%").length, { timeout: 15000 }).toBeGreaterThan(0);
    const [bulkRoot] = query<{ id: string }>(recordSql, "%B30_CHANNEL_BULK_CANARY%");
    await api("PATCH", `/api/bots/${chief.id}`, { chiefOfStaff: true, chiefScope: "workspace" });
    await api("PATCH", "/api/config", { telegram: { botToken: "123:" + "a".repeat(32) } });
    const pair = await api("POST", "/api/telegram/pair", { targetBotId: chief.id });
    arrives(`/pair ${pair.code}`);
    await expect.poll(async () => (await api("GET", "/api/telegram/status")).paired, { timeout: 15000 }).toBe(true);
    const { bindings } = await api("POST", "/api/memory/action", { action: "humans" });
    expect(bindings, "setup: the paired chat is one observed binding").toHaveLength(1);
    // the chat belongs to a person the owner linked, not to the owner: its turns are not owner turns (index.ts memoryNotOwner)
    await api("POST", "/api/memory/action", { action: "human-link", bindingId: bindings[0].id, expectedRevision: bindings[0].revision, as: "person" });
    const first = await channelTurn(CHANNEL);
    expect(first.ran, "the person's first channel turn ran").toBe(true);
    await expect.poll(() => query(recordSql, "%B30_CHANNEL_CANARY%").length, { timeout: 15000 }).toBeGreaterThan(0);
    expect((await channelTurn(PERSON_FORGET)).ran, "the person's second channel turn ran").toBe(true);
    await expect.poll(() => query(recordSql, "%B30_PERSON_FORGET_CANARY%").length, { timeout: 15000 }).toBeGreaterThan(0);
    const before = await channelTurn("What colour is our shared filing tray?");
    expect(before.ran, "the settled channel control ran").toBe(true);
    expect(rememberedLines(before.prompt, "B30_CHANNEL_CANARY").length, "the settled channel control reads the evidence").toBeGreaterThan(0);
    // the owner tells the chief a line in the chief's own chat: the person's frame never gets it (scope)
    await ownerTurn(chief.id, chief.threadId, OWNER_LINE);
    // The person's forgotten record stays gone while an independent, older bulk root checks newer channel evidence.
    const [forgotten] = query<{ id: string }>(recordSql, "%B30_PERSON_FORGET_CANARY%");
    await api("POST", "/api/memory/action", { action: "forget", kind: "record", id: forgotten.id });
    writeFileSync(WALK_HOLD, ""); await new Promise(done => setTimeout(done, 200));
    await api("POST", "/api/memory/action", { action: "forget", kind: "record", id: bulkRoot.id });
    expect(walkPending(), "setup: the Forget's walk is in flight").toBeGreaterThan(0);
    const walking = await channelTurn("What colour is our shared filing tray?");
    expect(walkPending(), "setup: the walk stayed in flight across the channel turn").toBeGreaterThan(0);
    rmSync(WALK_HOLD, { force: true });
    // HIGH-3 (M3, the reader chosen at readable.ts readRecord, bundle.ts buildMemoryBundle ownerReader and the send fence): built by the
    // owner's settled view, the person's frame carries lines that rest on what the walk still checks, and the channel turn never reaches
    // the engine. Built by the content reader, the frame leaves them out at build and the turn runs
    expect(walking.ran, `W5: the channel person's turn runs while the walk is in flight: ${memoryLog(walking.log)}`).toBe(true);
    expect(walking.log.split("\n").filter(line => /starting turn without recalled memory .*route=direct/.test(line)), `W5: no last-resort start: ${memoryLog(walking.log)}`).toEqual([]);
    // DESIGN-L3PENDING W5 "as W4": what rests on a reply the walk still checks waits for it, in the person's frame as in a room's
    expect(rememberedLines(walking.prompt, "B30_CHANNEL_CANARY"), `W5: the person's line waits for the walk: ${walking.prompt.slice(0, 3000)}`).toEqual([]);
    expect(rememberedLines(walking.prompt, "B30_PERSON_FORGET_CANARY"), "the record being forgotten stays out while it walks").toEqual([]);
    expect(rememberedLines(walking.prompt, "B30_OWNER_CANARY"), "the owner's line from the chief's chat stays out of the person's frame").toEqual([]);
    // DESIGN-L3PENDING W5 count (C4): the person's search left the walked line out (search.ts missed), so the frame adds ONE to the
    // left-out count (bundle.ts buildMemoryBundle fenceOmissions, the degradedLeftOut term) and the dispatch logs it, the bundle its only
    // door. Exactly one (an always-set term also gives one here: the zero control is the person's first turn, below)
    const fenceLines = (log: string) => log.split("\n").filter(line => line.includes("[memory] fence recovery ")).map(line => line.slice(line.indexOf("refused=")));
    expect(fenceLines(walking.log), `W5 count: one record left out for the walk, counted once: ${memoryLog(walking.log)}`).toEqual(["refused=none parts=0 omitted=1 cause=bundle-fence"]);

    // AFTER THE WALK: once this Forget's walk has drained, the person's line is back in the person's frame (so its absence above was the
    // walk's, not a lost record), and the forgotten record and the owner's line stay out
    await expect.poll(() => walkPending(), { timeout: 90000 }).toBe(0);
    const settled = await channelTurn("What colour is our shared filing tray, once more?");
    expect(settled.ran, `W5: the channel turn after the hold ran: ${memoryLog(settled.log)}`).toBe(true);
    expect(rememberedLines(settled.prompt, "B30_CHANNEL_CANARY").length, `W5: after the walk the person's line is recalled again: ${settled.prompt.slice(0, 3000)}`).toBeGreaterThan(0);
    expect(rememberedLines(settled.prompt, "B30_PERSON_FORGET_CANARY"), "the forgotten record stays out").toEqual([]);
    expect(rememberedLines(settled.prompt, "B30_OWNER_CANARY"), "the owner's line stays out of the person's frame after the hold").toEqual([]);
    // W5 count CONTROL (DESIGN-L3PENDING M5 NOOP, ASTRA e082318b6c bundle.ts:781): the person's first turn, before any of the person's lines
    // was remembered, left nothing out and logged no count, so a count that is always set fails here
    expect(fenceLines(first.log), `W5 count control: the person's first turn counts nothing left out: ${memoryLog(first.log)}`).toEqual([]);
  }, 180000);
});
