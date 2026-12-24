// M22 M3a desk row (DESIGN-L3PENDING-1026, HIGH-3 desk leg) through the actual server: the owner types in a project member's desk
// thread (a card's desk, project-turn-engine-api.test.ts deskOf), and forgets one of the lines said there. A desk is a room thread
// (recall-membership.ts room: a desk counts as the room), so the owner's own turn there is not the owner's direct chat
// (disclosures.ts ownerDirectChat) and reads as a content reader: while the Forget's walk is in flight what rests on the replies it
// still checks is left out of the desk frame. A rule that let the owner's desk turn read by the settled view (M3a: ownerDirectChat
// without its room check) keeps that line in the frame.
// Synthetic fixture text only; fake engine, no network.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { holdBulkRevoke, openFixtureBulk } from "./testing/hold-bulk-revoke.ts";

const DESK_LINE = "Our project filing tray colour is B30_DESK_CANARY.";
const DESK_FORGET = "My desk lamp shade is B30_DESK_FORGET_CANARY.";
const posixOnly = describe.skipIf(process.platform === "win32");
let fixture: VerificationServer, headers: Record<string, string>;
let sequence = 0;
const WALK_HOLD = join(tmpdir(), `b30-desk-walk-hold-${process.pid}-${Date.now()}`);
const WALK_HOLD_SOURCE = holdBulkRevoke(WALK_HOLD);

const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const value = await response.json() as any;
  expect(response.status, `${method} ${path}: ${JSON.stringify(value)}`).toBeLessThan(300);
  return value;
};
const readJson = (path: string) => { try { return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : null; } catch { return null; } };
const idle = async () => { const state = await api("GET", "/api/bots?messages=0"); return !state.bots.some((bot: any) => bot.busy) && !state.groups.some((group: any) => group.busyBotId || group.working); };
const db = (readOnly: boolean) => new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly });
const query = <T>(sql: string, ...values: string[]) => { const handle = db(true); try { return handle.prepare(sql).all(...values) as T[]; } finally { handle.close(); } };
const walkPending = () => query(`SELECT 1 FROM memory_deny_pending WHERE revoke_id IN (${openFixtureBulk})`).length;
const marker = () => `(turn number ${++sequence} end)`;
const rememberedLines = (prompt: string, canary: string) => (prompt.split("<remembered-context>")[1]?.split("</remembered-context>")[0] ?? "").split(/\\n(?=- m\d+ \()/).filter(line => line.includes(canary));
const recordSql = "SELECT id FROM memory_records WHERE kind='source' AND state='active' AND text LIKE ?";
/** The owner's own typed line in a bot's thread (POST /api/bots/:id/messages): the frame the engine got and what the server logged meanwhile. */
async function ownerTurn(botId: string, threadId: string, text: string) {
  const tag = marker(), from = existsSync(fixture.info.logPath) ? readFileSync(fixture.info.logPath).length : 0;
  await api("POST", `/api/bots/${botId}/messages`, { threadId, text: `${text} ${tag}` });
  let dump: any;
  await expect.poll(() => { dump = readJson(fixture.fixtureDumpPath); return JSON.stringify(dump?.prompt ?? null).includes(tag); }, { timeout: 30000 }).toBe(true);
  await expect.poll(idle, { timeout: 30000 }).toBe(true);
  return { prompt: JSON.stringify(dump.prompt), log: readFileSync(fixture.info.logPath).subarray(from).toString("utf8") };
}
const memoryLog = (log: string) => log.split("\n").filter(line => /memory/i.test(line)).join(" || ").slice(0, 3000);

posixOnly("M22 M3a: the owner's turn in a project desk while the owner's Forget walks", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 60_000, instrumentationSource: "process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';\n" + WALK_HOLD_SOURCE });
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
    expect((await api("GET", "/api/memory/status")).mode).toBe("active");
  }, 70000);
  afterAll(async () => { await fixture?.close(); rmSync(WALK_HOLD, { force: true }); });

  it("leaves what the walk still checks out of the owner's desk frame, and brings it back once the walk drains", async () => {
    const model = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification").models.options[0].id;
    const create = async (name: string) => {
      const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).bot;
      await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
      return bot as { id: string; threadId: string };
    };
    const lead = await create("Desk lead fixture"), worker = await create("Desk worker fixture");
    const room = (await api("POST", "/api/groups", { name: "Desk project", memberIds: [lead.id, worker.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead.id } } })).group as { id: string };
    await api("PATCH", `/api/groups/${room.id}`, { channelProject: { goal: "Ship the desk fixture" } });
    const desk = "desk-legacy-fixture";
    // Seed the 1.0.25 desk while stopped, as project-desk-owner-send-1026-api.test.ts does.
    await fixture.stop();
    const botFile = join(fixture.info.dataDir, "bots.json"), saved = JSON.parse(readFileSync(botFile, "utf8"));
    const bot = (Array.isArray(saved) ? saved : saved.bots).find((bot: { id: string }) => bot.id === worker.id);
    bot.tasks.push({ ...structuredClone(bot.tasks[0]), threadId: desk, title: "Project desk", createdAt: 1, channelProjectDesk: { groupId: room.id } });
    writeFileSync(botFile, JSON.stringify(saved));
    await fixture.restart();
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }).secret };
    const tasks = ((await api("GET", "/api/bots?messages=0")).bots.find((bot: any) => bot.id === worker.id)?.tasks ?? []) as Array<{ threadId: string; channelProjectDesk?: { groupId: string } }>;
    expect(tasks.find(task => task.threadId === desk)?.channelProjectDesk?.groupId, "the restored thread is the worker's project desk").toBe(room.id);

    await ownerTurn(worker.id, desk, DESK_FORGET);
    await expect.poll(() => query(recordSql, "%B30_DESK_FORGET_CANARY%").length, { timeout: 15000 }).toBeGreaterThan(0);
    await ownerTurn(worker.id, desk, DESK_LINE);
    await expect.poll(() => query(recordSql, "%B30_DESK_CANARY%").length, { timeout: 15000 }).toBeGreaterThan(0);
    // SETUP: with no walk in flight the owner's desk frame recalls the desk line (so its absence below is the walk's)
    const settledBefore = await ownerTurn(worker.id, desk, "What colour is our project filing tray?");
    expect(rememberedLines(settledBefore.prompt, "B30_DESK_CANARY").length, `setup: with no walk the desk frame recalls the desk line: ${settledBefore.prompt.slice(0, 3000)}`).toBeGreaterThan(0);

    const [forgotten] = query<{ id: string }>(recordSql, "%B30_DESK_FORGET_CANARY%");
    writeFileSync(WALK_HOLD, ""); await new Promise(done => setTimeout(done, 200));
    let walking: Awaited<ReturnType<typeof ownerTurn>>;
    try {
      await api("POST", "/api/memory/action", { action: "forget", kind: "record", id: forgotten.id });
      expect(walkPending(), "setup: the Forget's walk is in flight").toBeGreaterThan(0);
      walking = await ownerTurn(worker.id, desk, "What colour is our project filing tray, while you check?");
      expect(walkPending(), "setup: the walk stayed in flight across the desk turn").toBeGreaterThan(0);
    } finally { rmSync(WALK_HOLD, { force: true }); }
    // M3a (disclosures.ts ownerDirectChat, its !accessIncludesRoom term): the owner's typed line in a desk is the owner's own turn
    // (index.ts ownerTurn) but a desk is a room thread, so the frame is built by the content reader and what rests on the replies the
    // walk still checks waits for it. Read by the owner's settled view (the room term dropped) the desk line stays in this frame
    expect(rememberedLines(walking.prompt, "B30_DESK_CANARY"), `M3a desk: the owner's desk frame leaves the desk line out while the walk is in flight: ${walking.prompt.slice(0, 3000)} || ${memoryLog(walking.log)}`).toEqual([]);
    expect(rememberedLines(walking.prompt, "B30_DESK_FORGET_CANARY"), "the record being forgotten stays out while it walks").toEqual([]);
    // the empty desk line list above is a frame built without it, not a turn that started with no recalled memory at all (the last resort)
    expect(walking.log.split("\n").filter(line => /starting turn without recalled memory/.test(line)), `M3a desk: no last-resort start while the walk is in flight: ${memoryLog(walking.log)}`).toEqual([]);

    // AFTER THE WALK: once the walk drains the desk line is back in the owner's desk frame, and the forgotten record stays out
    await expect.poll(() => walkPending(), { timeout: 90000 }).toBe(0);
    const settled = await ownerTurn(worker.id, desk, "What colour is our project filing tray, once more?");
    expect(rememberedLines(settled.prompt, "B30_DESK_CANARY").length, `after the walk the desk line is recalled again: ${settled.prompt.slice(0, 3000)}`).toBeGreaterThan(0);
    expect(rememberedLines(settled.prompt, "B30_DESK_FORGET_CANARY"), "the forgotten record stays out").toEqual([]);
  }, 240000);
});
