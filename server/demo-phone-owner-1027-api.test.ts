// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A phone or browser paired with the demo code is never the owner (companion/src/routes.ts ownerProofToken). Every request here goes
// through the real doors to a real server: what only the owner may do is refused to a demo pairing, and the owner's desktop, own phone and
// own browser are still answered, with nothing new in their way.
import { writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createBrowserHandler, type BrowserDeviceStore } from "../companion/src/browser.ts";
import { createProxyHandler } from "../companion/src/proxy.ts";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { openSse } from "./testing/sse.ts";

type Who = "desktop" | "own phone" | "own browser" | "demo phone" | "demo browser";
type Answer = { status: number; body: any };
const WHO: Who[] = ["desktop", "own phone", "own browser", "demo phone", "demo browser"];
let fixture: VerificationServer, desktop: Record<string, string>, phoneDoor: Server, browserDoor: Server;
let bot: { id: string; threadId: string }, room: { id: string; threadId: string };

const listen = async (server: Server) => { await new Promise<void>(done => server.listen(0, "127.0.0.1", done)); return server; };
const url = (server: Server) => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
async function ask(who: Who, method: string, path: string, body?: unknown): Promise<Answer> {
  const door = who.endsWith("phone") ? phoneDoor : browserDoor, base = who === "desktop" ? fixture.info.url : url(door);
  const headers: Record<string, string> = who === "desktop" ? desktop
    : who.endsWith("phone") ? { authorization: `Bearer ${who.split(" ")[0]}` } : { cookie: `murage_session=${who.split(" ")[0]}`, origin: base, "sec-fetch-site": "same-origin" };
  const response = await fetch(base + path, { method, headers: { ...headers, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await response.text();
  try { return { status: response.status, body: JSON.parse(text) }; } catch { return { status: response.status, body: text }; }
}
const own = async (method: string, path: string, body?: unknown) => {
  const answer = await ask("desktop", method, path, body);
  expect(answer.status, `${method} ${path} ${JSON.stringify(answer.body).slice(0, 300)}`).toBeLessThan(300);
  return answer.body;
};
/** Was the caller turned away for not being the owner, before the route did anything? */
const refused = (answer: Answer) => [403, 404].includes(answer.status) && /^no such route$|^Approving or answering happens in the Murage app/.test(String(answer.body?.error));

beforeAll(async () => {
  // the fixture engine asks for a permission instead of answering
  const source = [
    "const fs=await import('node:fs');const path=await import('node:path');const {registerHooks}=await import('node:module');",
    "registerHooks({load(url,ctx,next){if(!url.endsWith('/fake-late-terminal-driver.ts'))return next(url,ctx);let source=fs.readFileSync(new URL(url),'utf8');",
    "const old='emit({ type: \"item.completed\", itemType: \"assistant_text\", origin: \"engine\", text: \"Hello from late\", threadId: turn.threadId, turnId });';if(!source.includes(old))throw Error('fixture anchor changed');",
    "source=source.split(old).join('emit({ type: \"request.opened\", requestType: \"permission\", tool: \"Read\", summary: \"Read fixture notes\", requestId: turnId + \"-approval\", threadId: turn.threadId, turnId }); return;');return{format:'module-typescript',shortCircuit:true,source};}});",
    "const {BUILT_IN_DRIVERS}=await import(" + JSON.stringify(new URL("./drivers/builtIn.ts", import.meta.url).href) + ");",
    "const {makeLateTerminalDriver}=await import(" + JSON.stringify(new URL("./testing/fake-late-terminal-driver.ts", import.meta.url).href) + ");BUILT_IN_DRIVERS.push(makeLateTerminalDriver());",
    "const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));cfg.instances.alert={driver:'fakeLateTerminal'};fs.writeFileSync(file,JSON.stringify(cfg));",
  ].join("\n");
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: source });
  const prove = async () => { const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string }; desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret }; };
  await prove();
  bot = (await own("POST", "/api/bots", { name: "Lead", modelSelection: { instanceId: "alert", model: "late-1" } })).bot;
  await own("PATCH", `/api/bots/${bot.id}`, { autoApprove: false, autoReview: "off", computer: "off" });
  room = (await own("POST", "/api/groups", { name: "Launch", memberIds: [bot.id], channelProject: { goal: "Ship" } })).group;
  // a routine, a run as 1.0.26 stored it, and a routine this build cannot read
  const day = 86_400_000, at = Date.now() - day, about = { botId: bot.id, target: "bot", runOn: "ember" };
  const routine = { ...about, id: "seeded-routine", name: "Mail digest", prompt: "Check the mail", enabled: true, schedule: { type: "once", at: at + 30 * day }, durationMinutes: 30, nextRunAt: at + 30 * day, createdAt: at, updatedAt: at };
  const run = { ...about, id: "seeded-run", routineId: routine.id, routineName: routine.name, prompt: routine.prompt, threadId: bot.threadId, scheduledFor: at, startedAt: at, finishedAt: at + 1000, status: "completed", manual: false, output: "Two letters came" };
  await fixture.stop();
  writeFileSync(join(fixture.info.dataDir, "routines.json"), JSON.stringify({ version: 1, routines: [routine, { ...routine, id: "seeded-broken", name: "Broken digest", schedule: { type: "from-a-newer-build" } }], runs: [run] }));
  await fixture.restart();
  await prove();
  const harnessPort = Number(new URL(fixture.info.url).port), companionToken = String(process.env.MURAGE_TEST_DOOR_TOKEN);
  phoneDoor = await listen(createServer((req, res) => createProxyHandler({ harnessPort, companionToken, redeem: () => ({ error: "unused" }), serverName: () => "Fixture",
    authenticate: given => given === "own" || given === "demo" ? { id: `${given}-phone`, cloudDesktopAccess: true, ...(given === "demo" ? { demo: true } : {}) } : null } as Parameters<typeof createProxyHandler>[0])(req, res)));
  const devices: BrowserDeviceStore = {
    redeem: () => ({ error: "unused" }), openSession: () => null, closeSession: () => false, renewSession: () => null, signOutDevice: () => null,
    sessionDeadline: () => Date.now() + 60_000, issuePushTokens: () => null, pushBinding: () => null, approvalIdentity: () => null, authenticatePush: () => null,
    resolveSession: ((value: string | undefined) => value === "own" || value === "demo"
      ? { sessionId: `${value}-session`, device: { id: `${value}-browser`, name: value, cloudDesktopAccess: true, scriptAccess: true, ...(value === "demo" ? { demo: true } : {}) } } : null) as BrowserDeviceStore["resolveSession"],
  };
  browserDoor = await listen(createServer((req, res) => createBrowserHandler({ harnessPort, companionToken, devices, identity: () => ({ scheme: "http", hosts: new Set(["127.0.0.1"]) }) })(req, res)));
}, 120_000);
afterAll(async () => { for (const door of [phoneDoor, browserDoor]) { door?.closeAllConnections(); door?.close(); } await fixture?.close(); });

describe("a phone or browser paired with the demo code is never the owner", () => {
  // Every group of routes that takes the door's launch proof as the owner's. A made-up id is enough: only the owner is told it does not exist.
  it.each<[string, string, () => string, unknown?]>([
    ["reads the project", "GET", () => `/api/groups/${room.id}/project`],
    ["makes a project goal", "POST", () => `/api/groups/${room.id}/project/goals`, { title: "Ship it" }],
    ["starts a project goal", "PATCH", () => `/api/groups/${room.id}/project/goals/goal-1`, { action: "start", expectedRevision: 1 }],
    ["changes the project's brief", "PATCH", () => `/api/groups/${room.id}/project/brief`, {}],
    ["adds a project card", "POST", () => `/api/groups/${room.id}/board/cards`, {}],
    ["steers the project", "POST", () => `/api/groups/${room.id}/project/control/redirect`, {}],
    ["presses Retry in a room", "POST", () => `/api/groups/${room.id}/requests/request-1/retry`, {}],
    ["reads a room's queue", "GET", () => `/api/groups/${room.id}/requests`],
    ["runs a routine", "POST", () => "/api/routines/routine-1/run", {}],
    ["answers a card in a chat", "PATCH", () => `/api/bots/${bot.id}/cards/card-1`, {}],
    ["changes a bot's persona", "PATCH", () => `/api/bots/${bot.id}/profile`, {}],
    ["changes who a bot can message", "PATCH", () => `/api/bots/${bot.id}/message-allow`, {}],
    ["deletes a chat", "DELETE", () => `/api/bots/${bot.id}/tasks/task-1`],
    ["files bots into a team", "POST", () => "/api/sidebar-sections", {}],
    ["shares room excerpts", "POST", () => "/api/room-shares/share-1/share", {}],
    ["sends an owner's line again", "POST", () => `/api/bots/${bot.id}/send-actions`, {}],
  ])("%s", async (_name, method, path, body) => {
    const answers = Object.fromEntries(await Promise.all(WHO.map(async who => [who, refused(await ask(who, method, path(), body))] as const)));
    expect(answers).toEqual({ desktop: false, "own phone": false, "own browser": false, "demo phone": true, "demo browser": true });
  }, 60_000);

  // routes one of the two doors has, or answers from
  it.each<[string, Who, Who, string, string, unknown?]>([
    ["always allows a routine's permission", "own phone", "demo phone", "POST", "/api/routines/routine-1/always-allow", {}],
    ["clears a bot's allowances", "own phone", "demo phone", "POST", "/api/bots/BOT/task-allow/clear", {}],
    ["reads all chats", "own phone", "demo phone", "GET", "/api/chats"],
    ["reads the Inbox", "own browser", "demo browser", "GET", "/api/inbox"],
    ["marks the Inbox", "own browser", "demo browser", "POST", "/api/inbox/state", {}],
    ["counts as the owner being here", "own browser", "demo browser", "POST", "/api/presence", {}],
    ["lists script access", "own browser", "demo browser", "GET", "/api/mcp-grants"],
    ["makes script access", "own browser", "demo browser", "POST", "/api/mcp-grants", {}],
  ])("%s", async (_name, owner, demo, method, route, body) => {
    const path = route.replace("BOT", bot.id);
    expect([refused(await ask(owner, method, path, body)), refused(await ask(demo, method, path, body))]).toEqual([false, true]);
  }, 60_000);

  it("a bot's private computer screen stays shut to a demo phone the owner gave that switch", async () => {
    const path = `/api/bots/${bot.id}/computer/join`;
    expect([refused(await ask("own phone", "POST", path, {})), refused(await ask("demo phone", "POST", path, {}))]).toEqual([false, true]);
  }, 60_000);

  it("allowing a permission card: the owner's desktop, own phone and own browser may, a demo pairing may only decline", async () => {
    const open = async () => {
      await own("POST", `/api/bots/${bot.id}/messages`, { text: "Read the notes", threadId: bot.threadId });
      let card: any;
      await expect.poll(async () => { card = (await own("GET", `/api/threads/${bot.threadId}/messages`)).messages.findLast((row: any) => row.card?.requestHandle && !row.card.answered && !row.card.dismissed); return Boolean(card); }, { timeout: 20_000 }).toBe(true);
      return card.card.requestHandle as string;
    };
    const answer = (who: Who, requestHandle: string, action: string) => ask(who, "POST", `/api/threads/${bot.threadId}/respond`, { requestHandle, action });
    const asked = await open();
    expect([refused(await answer("demo phone", asked, "allow")), refused(await answer("demo browser", asked, "allow"))]).toEqual([true, true]);
    // it waits as before
    expect((await own("GET", `/api/threads/${bot.threadId}/messages`)).messages.find((row: any) => row.card?.requestHandle === asked).card.answered).toBeUndefined();
    expect(refused(await answer("demo phone", asked, "deny"))).toBe(false);
    for (const who of ["desktop", "own phone", "own browser"] as const) {
      await ask("desktop", "POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
      expect({ who, refused: refused(await answer(who, await open(), "allow")) }).toEqual({ who, refused: false });
    }
    await ask("desktop", "POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
  }, 120_000);

  it("a line in a chat: saved as the owner's from their desktop, phone and browser, not from a demo pairing", async () => {
    const saved: Record<string, unknown> = {};
    for (const who of WHO) {
      const text = `Hello from the ${who}`;
      const { task } = await own("POST", `/api/bots/${bot.id}/tasks`, { title: who });
      const sent = await ask(who, "POST", `/api/bots/${bot.id}/messages`, { text, threadId: task.threadId });
      expect(sent.status, JSON.stringify(sent.body)).toBe(202);
      await ask("desktop", "POST", `/api/bots/${bot.id}/interrupt`, { threadId: task.threadId });
      const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true, timeout: 5000 });
      try { saved[who] = db.prepare("SELECT json FROM messages WHERE thread_id=? AND role='user'").all(task.threadId).map(row => JSON.parse(String(row.json)).origin); } finally { db.close(); }
    }
    expect(saved).toEqual({ desktop: ["desktop"], "own phone": ["companion"], "own browser": ["companion"], "demo phone": ["unproven"], "demo browser": ["unproven"] });
  }, 120_000);

  it("a demo phone reads its own line back, in the answer, live and in the chat; the owner's desktop is never shown it as the owner's", async () => {
    const lines = (rows: any[], text: string) => rows.filter(row => row?.role === "user" && row.text === text).length;
    const read: Record<string, unknown> = {};
    for (const who of ["own phone", "demo phone"] as const) {
      const text = `Words of the ${who}`;
      const { task } = await own("POST", `/api/bots/${bot.id}/tasks`, { title: `Read by ${who}` });
      const live = await openSse(`${url(phoneDoor)}/api/events?cards=beside`, { authorization: `Bearer ${who.split(" ")[0]}` });
      try {
        const sent = await ask(who, "POST", `/api/bots/${bot.id}/messages`, { text, threadId: task.threadId });
        expect(sent.status, JSON.stringify(sent.body)).toBe(202);
        const frame = await live.until(f => f.kind === "message" && f.threadId === task.threadId && f.message?.id === sent.body.message.id);
        const page = async (reader: Who) => lines((await ask(reader, "GET", `/api/threads/${task.threadId}/messages`)).body.messages, text);
        read[who] = { answer: lines([sent.body.message], text), live: lines([frame.message], text), itself: await page(who), desktop: await page("desktop") };
      } finally { live.close(); }
      await ask("desktop", "POST", `/api/bots/${bot.id}/interrupt`, { threadId: task.threadId });
    }
    expect(read).toEqual({ "own phone": { answer: 1, live: 1, itself: 1, desktop: 1 }, "demo phone": { answer: 1, live: 1, itself: 1, desktop: 0 } });
  }, 120_000);

  it("the routine calendar: the owner's own devices list every routine and run, a demo pairing none", async () => {
    const seen = Object.fromEntries(await Promise.all(WHO.map(async who => {
      const { status, body } = await ask(who, "GET", "/api/routines");
      return [who, { status, routines: body.routines.map((row: any) => [row.id, row.prompt]), runs: body.runs.map((row: any) => [row.id, row.output]), unloadable: body.unloadable.map((row: any) => row.name) }] as const;
    })));
    const all = { status: 200, routines: [["seeded-routine", "Check the mail"]], runs: [["seeded-run", "Two letters came"]], unloadable: ["Broken digest"] }, none = { status: 200, routines: [], runs: [], unloadable: [] };
    expect(seen).toEqual({ desktop: all, "own phone": all, "own browser": all, "demo phone": none, "demo browser": none });
  }, 60_000);

  it("routine and run frames reach the owner's own devices, live and on replay, and never a demo pairing", async () => {
    const open = (who: Who, since = "") => openSse(`${who === "desktop" ? fixture.info.url : url(who.endsWith("phone") ? phoneDoor : browserDoor)}/api/events${since && `?since=${encodeURIComponent(since)}`}`,
      who === "desktop" ? desktop : who.endsWith("phone") ? { authorization: `Bearer ${who.split(" ")[0]}` } : { cookie: `murage_session=${who.split(" ")[0]}` });
    const live = await Promise.all(WHO.map(who => open(who))), again: typeof live = [];
    try {
      const { cursor } = await live[0]!.until(frame => frame.kind === "hello");
      await own("PATCH", "/api/routines/seeded-routine", { name: "Mail digest, daily" });
      await own("POST", "/api/routines/seeded-routine/run", {});
      await live[0]!.until(frame => frame.kind === "routine.run");
      await own("PATCH", `/api/bots/${bot.id}`, { title: "Marks the end" });
      again.push(...await Promise.all(WHO.map(who => open(who, cursor))));
      const kinds = async (streams: typeof live) => Object.fromEntries(await Promise.all(WHO.map(async (who, n) => {
        await streams[n]!.until(frame => frame.kind === "bot" && frame.bot?.title === "Marks the end");
        return [who, [...new Set(streams[n]!.frames.map(frame => String(frame.kind)).filter(kind => kind.startsWith("routine")))].sort()] as const;
      })));
      const both = ["routine", "routine.run"], wanted = { desktop: both, "own phone": both, "own browser": both, "demo phone": [], "demo browser": [] };
      expect({ live: await kinds(live), replay: await kinds(again) }).toEqual({ live: wanted, replay: wanted });
    } finally { for (const stream of [...live, ...again]) stream.close(); }
  }, 60_000);
});
