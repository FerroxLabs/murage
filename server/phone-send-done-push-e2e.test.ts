// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1026-askpush: a chat line the owner sends FROM THE PHONE while the desktop counts them present gets its done push on that phone, and
// only there (S39, as an ask does); a line sent from the desktop while present stays silent. Through the real server and the fake engine.
// The phone is simulated by the door's forward of POST /api/bots/:id/messages: the launch proof plus the registry device id
// (companion/src/routes.ts sendDeviceHeaders). Every done that queues nothing logs its gate with the thread as a hash and no words.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const posixOnly = describe.skipIf(process.platform === "win32");
const DOOR = "c".repeat(64);
const hex = (d: string) => `${d.repeat(8)}-${d.repeat(4)}-4${d.repeat(3)}-8${d.repeat(3)}-${d.repeat(12)}`;
const PHONE_A = hex("2");
const PHONE_B = hex("3");
const BINDINGS: Record<string, string> = { [PHONE_A]: "6d0f7a2e-3b1c-4e8a-9f6d-1c2b3a4d5e61", [PHONE_B]: "7d0f7a2e-3b1c-4e8a-9f6d-1c2b3a4d5e62" };

let fixture: VerificationServer;
let desktop: Record<string, string> = {};
const askDir = () => join(fixture.info.dataDir, "ask");
const api = async (method: string, path: string, body?: unknown, extra: Record<string, string> = desktop) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as any };
};
/** What the companion door forwards for a paired phone's chat send: the launch proof and the registry device id. */
const phoneDoor = (deviceId: string) => ({ "x-test-bare-loopback": "1", "x-murage-companion": "1", "x-murage-companion-token": DOOR, "x-murage-door-token": DOOR, "x-murage-paired-profile": DOOR, "x-murage-send-device": deviceId });
const quiet = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
let counter = 0;
const uniq = (tag: string) => `e2e-${tag}-${Date.now()}-${++counter}-padding`;
type Bot = { id: string; threadId: string };
const createBot = async (name: string, instanceId: string): Promise<Bot> => {
  const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId, model: "ask-1" } });
  expect(created.status).toBe(201);
  return created.body.bot as Bot;
};
const send = (bot: Bot, text: string, extra: Record<string, string> = desktop) => api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, sendId: uniq("send") }, extra);
const turns = (threadId: string): any[] => {
  try { return readFileSync(join(askDir(), "dump.jsonl"), "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).filter((row) => row.threadId === threadId && !row.steer); } catch { return []; }
};
const settle = async (threadId: string, count: number) => { await expect.poll(() => turns(threadId).length, { timeout: 30000 }).toBe(count); };
const idle = async (bot: Bot) => {
  await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).body.bots.find((b: any) => b.id === bot.id)?.busy, { timeout: 30000 }).toBe(false);
};
const presence = async (visible: boolean) => { expect((await api("POST", "/api/presence", { clientId: "e2e-desk-askpush", visible })).status).toBe(204); };
const db = (write = false) => new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: !write });
const enrol = async (deviceId: string) => {
  for (let attempt = 0; attempt < 150; attempt++) {
    const d = db(true);
    try { d.exec("PRAGMA busy_timeout=5000"); d.prepare("INSERT OR REPLACE INTO push_bindings (binding_id, device_id, publisher_token, created_at, preview_content) VALUES (?,?,?,?,1)").run(BINDINGS[deviceId]!, deviceId, "murage_pt_askpush", Date.now()); return; }
    catch { /* the push tables are made when the server opens its database */ } finally { d.close(); }
    await quiet(200);
  }
  throw new Error("push tables never appeared");
};
const doneBindings = (threadId: string): string[] => {
  const d = db();
  try { d.exec("PRAGMA busy_timeout=5000"); return (d.prepare("SELECT binding_id FROM push_events WHERE thread_id=? AND category='done' ORDER BY created_at, rowid").all(threadId) as Array<{ binding_id: string }>).map((r) => r.binding_id); }
  finally { d.close(); }
};
const serverLog = () => readFileSync(fixture.info.logPath, "utf8");
const dropLines = (threadId: string) => serverLog().split("\n").filter((line) => line.includes(`mobile push: done dropped gate=`) && line.includes(createHash("sha256").update(threadId).digest("hex").slice(0, 12)));

posixOnly("a turn sent from the phone while the owner is present gets its done push on that phone (q1026-askpush)", () => {
  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs');const path=await import('node:path');
      const dataDir=process.env.MURAGE_DATA_DIR;
      const askDir=path.join(dataDir,'ask');fs.mkdirSync(askDir,{recursive:true});
      const { BUILT_IN_DRIVERS } = await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "drivers", "builtIn.ts")).href)});
      const { makeAskDriver } = await import(${JSON.stringify(pathToFileURL(join(SERVER_DIR, "testing", "fake-ask-driver.ts")).href)});
      BUILT_IN_DRIVERS.push(makeAskDriver());
      const file=path.join(dataDir,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.queues={driver:'fakeAsk',displayName:'Queues',environment:{FAKE_ASK_DIR:askDir}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    mkdirSync(askDir(), { recursive: true });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    for (const device of [PHONE_A, PHONE_B]) await enrol(device);
  }, 90000);
  afterAll(async () => { await fixture?.close(); });

  it("an idle bot: a line sent from phone A while present -> exactly one done row, for phone A's binding, none for phone B", async () => {
    const bot = await createBot("askpush idle", "queues");
    await presence(true);
    expect((await send(bot, "sent from the phone", phoneDoor(PHONE_A))).status).toBe(202);
    await settle(bot.threadId, 1); await idle(bot);
    await expect.poll(() => doneBindings(bot.threadId), { timeout: 15000 }).toEqual([BINDINGS[PHONE_A]]);
    await quiet(500);
    expect(doneBindings(bot.threadId)).toEqual([BINDINGS[PHONE_A]]);
    expect(dropLines(bot.threadId)).toEqual([]);
  }, 90000);

  it("a busy bot: a phone line queued behind a desktop turn is drained into its own turn, and only that turn's done reaches phone A", async () => {
    const bot = await createBot("askpush busy", "queues");
    await presence(true);
    for (const name of ["hold", "live", "release"]) rmSync(join(askDir(), name), { force: true });
    writeFileSync(join(askDir(), "hold"), "");
    expect((await send(bot, "desktop turn first")).status).toBe(202);
    await expect.poll(() => existsSync(join(askDir(), "live")), { timeout: 20000 }).toBe(true);
    expect((await send(bot, "then from the phone", phoneDoor(PHONE_A))).status).toBe(202);
    writeFileSync(join(askDir(), "release"), "");
    await settle(bot.threadId, 2); await idle(bot);
    await expect.poll(() => doneBindings(bot.threadId), { timeout: 15000 }).toEqual([BINDINGS[PHONE_A]]);
    await quiet(500);
    expect(doneBindings(bot.threadId)).toEqual([BINDINGS[PHONE_A]]);
    // the desktop turn's done was dropped at the presence gate, and said so
    await expect.poll(() => dropLines(bot.threadId).map((line) => line.match(/gate=(\S+)/)![1]), { timeout: 5000 }).toEqual(["present"]);
  }, 120000);

  it("a line sent from the desktop while present -> no done row for any phone, and one gate=present line with no words or thread id", async () => {
    const bot = await createBot("askpush desktop", "queues");
    await presence(true);
    expect((await send(bot, "sent at the desk")).status).toBe(202);
    await settle(bot.threadId, 1); await idle(bot);
    await quiet(1000);
    expect(doneBindings(bot.threadId)).toEqual([]);
    await expect.poll(() => dropLines(bot.threadId).length, { timeout: 15000 }).toBe(1);
    const [line] = dropLines(bot.threadId);
    expect(line).toMatch(/mobile push: done dropped gate=present thread=[0-9a-f]{12}$/);
    expect(line).not.toContain(bot.threadId);
    expect(line).not.toContain("Ask reply");
  }, 90000);

  it("a phone with no push binding while present -> no row for any other phone, and gate=askOnly-mismatch", async () => {
    const bot = await createBot("askpush unbound", "queues");
    await presence(true);
    expect((await send(bot, "from a phone with no push", phoneDoor(hex("9")))).status).toBe(202);
    await settle(bot.threadId, 1); await idle(bot);
    await expect.poll(() => dropLines(bot.threadId).map((line) => line.match(/gate=(\S+)/)![1]), { timeout: 15000 }).toEqual(["askOnly-mismatch"]);
    expect(doneBindings(bot.threadId)).toEqual([]);
  }, 90000);

  it("the device header without the launch proof is ignored: a door-only send while present pushes no phone", async () => {
    const bot = await createBot("askpush forged", "queues");
    await presence(true);
    const doorOnly = { "x-test-bare-loopback": "1", "x-murage-door-token": DOOR, "x-murage-send-device": PHONE_A };
    expect((await send(bot, "not the owner's phone", doorOnly)).status).toBe(202);
    await settle(bot.threadId, 1); await idle(bot);
    await quiet(1000);
    expect(doneBindings(bot.threadId)).toEqual([]);
    await expect.poll(() => dropLines(bot.threadId).map((line) => line.match(/gate=(\S+)/)![1]), { timeout: 15000 }).toEqual(["present"]);
  }, 90000);
});
