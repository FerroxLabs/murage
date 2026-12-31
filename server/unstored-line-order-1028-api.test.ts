// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// FULLDISKSILENT-1028, on a booted server: the failure line shown from memory while the disk is full is the end of the chat on the owner's screen.
// What comes next must agree with it: a message sent the moment there is room again follows that line in the stored chat too, and a Stop in
// that moment leaves neither a chat that stays busy nor a shown line that is stored nowhere.
import { expect, it } from "vitest";
import { DISK_FLOOR_OWNER_COPY } from "./db-busy.ts";
import { TURN_INTERRUPTED_NOTE } from "./turn-outcome.ts";
import { openSse } from "./testing/sse.ts";
import { allowWrites, api, busy, endTurn, fixture, killAndRestart, messageGone, newBot, promptsWith, quitAndRestart, refusedCount, refuseWrites, registerOwedWritesFixture, send, sleep, sql, statusOf, waitsInLine, type FixtureBot } from "./testing/owed-writes-fixture.ts";

registerOwedWritesFixture();
/** Another person's reader: a paired device without the owner's profile. It sees what was sent from there, not what the owner wrote at the desktop. */
const token = String(process.env.MURAGE_TEST_DOOR_TOKEN), door = { "x-murage-companion": "1", "x-murage-door-token": token, "x-murage-companion-token": token };
const doorPage = async (bot: FixtureBot) => JSON.stringify(await (await fetch(`${fixture.info.url}/api/threads/${bot.threadId}/messages?limit=50`, { headers: door })).json());
const doorSend = async (bot: FixtureBot, text: string, sendId: string) => (await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, { method: "POST", headers: { ...door, "content-type": "application/json" }, body: JSON.stringify({ threadId: bot.threadId, text, sendId }) })).status;
const failures = (bot: FixtureBot) => sql<{ id: string; parent: string | null }>("SELECT id, json_extract(json,'$.parentId') AS parent FROM messages WHERE thread_id=? AND json_extract(json,'$.tool.name') LIKE 'error:%' ORDER BY rowid", bot.threadId);
const shown = async (bot: FixtureBot) => ((await api("GET", `/api/threads/${bot.threadId}/messages?limit=50`)).body.messages as any[]).filter(line => String(line.tool?.name ?? "").includes(DISK_FLOOR_OWNER_COPY)).map(line => String(line.id));
const stored = (bot: FixtureBot) => sql<{ id: string; text: string; parent: string | null }>("SELECT id, text, json_extract(json,'$.parentId') AS parent FROM messages WHERE thread_id=? ORDER BY rowid", bot.threadId);

it("a message sent as soon as there is room again follows the line the owner saw", async () => {
  endTurn();
  const bot = await newBot("Order"), next = "fixture order words after";
  await refuseWrites({ id: "order", kind: "full", all: true, once: "SET invocation_released=MAX", pattern: "INTO messages" });
  await send(bot, "fixture order words while", "order-01");
  await expect.poll(async () => (await shown(bot)).length, { timeout: 20_000, interval: 50 }).toBe(1);
  const [id] = await shown(bot);
  expect(stored(bot).some(row => row.id === id), "setup: shown, not stored").toBe(false);
  await allowWrites();
  expect((await send(bot, next, "order-02")).status).toBe(202);
  await expect.poll(() => promptsWith(next).length, { timeout: 45_000, interval: 100 }).toBe(1);
  expect(stored(bot).find(row => row.text === next)?.parent).toBe(id);
  expect(await shown(bot), "once").toEqual([id]);
}, 120_000);

it("a Stop between the full disk and the stored end: the chat is not busy, and the shown line is stored once", async () => {
  endTurn();
  const bot = await newBot("Stopped");
  await refuseWrites({ id: "stopped", kind: "full", all: true, after: true, pattern: "INSERT INTO send_attempt_bindings" });
  await send(bot, "fixture stop words", "stopped-01");
  await expect.poll(() => refusedCount("stopped"), { timeout: 15_000 }).toBeGreaterThan(0);
  await expect.poll(async () => (await shown(bot)).length, { timeout: 20_000, interval: 50 }).toBe(1);
  const [id] = await shown(bot);
  await allowWrites();
  const stop = await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
  console.log("STOP", stop.status, JSON.stringify(stop.body));
  await expect.poll(() => stored(bot).filter(row => row.id === id).length, { timeout: 45_000, interval: 100 }).toBe(1);
  await expect.poll(() => busy(bot), { timeout: 45_000, interval: 100 }).toBe(false);
  expect(await shown(bot)).toEqual([id]);
}, 150_000);

/** The message has its line and its turn is being prepared; every write after that commit meets the full disk. */
const STARTED = "SET status=\\?, notice=COALESCE";

it("a line that could not be stored before a newer message stays with its own message", async () => {
  endTurn();
  const bot = await newBot("Older"), first = "fixture older words", next = "fixture newer words";
  // the start fails and is settled; only the line's own row meets the full disk, again and again
  await refuseWrites({ id: "older", kind: "full", once: "INSERT INTO send_attempt_bindings", pattern: "INTO messages" });
  await send(bot, first, "older-01");
  await expect.poll(async () => (await shown(bot)).length, { timeout: 20_000, interval: 50 }).toBe(1);
  await expect.poll(() => busy(bot), { timeout: 10_000 }).toBeFalsy();
  const [id] = await shown(bot);
  await refuseWrites({ id: "older-line", kind: "full", pattern: "(?!)", row: id! }); // room for everything but that line
  expect((await send(bot, next, "older-02")).status).toBe(202);
  const newer = () => stored(bot).find(row => row.text === next), older = stored(bot).find(row => row.text === first)!.id;
  await expect.poll(() => newer()?.id, { timeout: 20_000, interval: 20 }).toBeTruthy();
  expect(refusedCount("older-line"), "setup: tried before the newer message, and still owed").toBeGreaterThan(0);
  const page = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=50`)).body.messages as any[], place = (rowId: string) => page.findIndex(row => row.id === rowId);
  expect({ line: page[place(id!)]?.parentId, newer: page[place(newer()!.id)]?.parentId, before: place(id!) < place(newer()!.id) }, "as it is shown").toEqual({ line: older, newer: id, before: true });
  await allowWrites();
  await expect.poll(() => stored(bot).filter(row => row.id === id).length, { timeout: 45_000, interval: 100 }).toBe(1);
  expect({ line: stored(bot).find(row => row.id === id)?.parent, newer: newer()?.parent }).toEqual({ line: older, newer: id });
  expect(await shown(bot), "once").toEqual([id]);
  await expect.poll(() => promptsWith(next).length, { timeout: 45_000, interval: 100 }).toBe(1);
}, 120_000);

it("a Stop, then the line still cannot be stored: the chat is not busy, and the message behind it goes out at once", async () => {
  endTurn();
  const bot = await newBot("Drained"), next = "fixture drained words after";
  await refuseWrites({ id: "drained", kind: "full", all: true, once: "SET invocation_released=MAX", pattern: "INSERT|UPDATE" });
  await send(bot, "fixture drained words", "drained-01");
  await expect.poll(async () => (await shown(bot)).length, { timeout: 20_000, interval: 50 }).toBe(1);
  const [id] = await shown(bot);
  await refuseWrites({ id: "drained-end", kind: "full", pattern: "terminal_outcome=", row: id! }); // room again, but not yet for the turn's end or its line
  expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status).toBeLessThan(300);
  await waitsInLine(bot, next, "drained-02");
  expect(await busy(bot), "setup: the chat still reads busy").toBe(true);
  await refuseWrites({ id: "drained-line", kind: "full", pattern: "(?!)", row: id! });
  await expect.poll(() => refusedCount("drained-line"), { timeout: 15_000, interval: 10 }).toBeGreaterThan(0);
  await expect.poll(() => statusOf("drained-02"), { timeout: 10_000, interval: 50, message: "the message behind it starts although the line cannot be stored" }).toBe("started");
  await expect.poll(() => promptsWith(next).length, { timeout: 45_000, interval: 100 }).toBe(1);
  await expect.poll(() => busy(bot), { timeout: 20_000, interval: 50 }).toBeFalsy();
  await allowWrites();
  await expect.poll(() => stored(bot).filter(row => row.id === id).length, { timeout: 20_000, interval: 100 }).toBe(1);
}, 150_000);

it("a Stop, then room again: the message behind the stopped turn goes out with its stored end, not at a later sweep", async () => {
  endTurn();
  const bot = await newBot("Behind"), next = "fixture behind words after";
  await refuseWrites({ id: "behind", kind: "full", all: true, once: "SET invocation_released=MAX", pattern: "INSERT|UPDATE" });
  await send(bot, "fixture behind words", "behind-01");
  await expect.poll(async () => (await shown(bot)).length, { timeout: 20_000, interval: 50 }).toBe(1);
  const [id] = await shown(bot);
  await refuseWrites({ id: "behind-end", kind: "full", pattern: "terminal_outcome=", row: id! }); // room again, but not yet for the turn's end or its line
  expect((await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId })).status).toBeLessThan(300);
  await waitsInLine(bot, next, "behind-02");
  await allowWrites();
  await expect.poll(() => stored(bot).filter(row => row.id === id).length, { timeout: 15_000, interval: 20 }).toBe(1);
  await expect.poll(() => statusOf("behind-02"), { timeout: 10_000, interval: 50, message: "started with the stored end" }).toBe("started");
  await expect.poll(() => promptsWith(next).length, { timeout: 45_000, interval: 100 }).toBe(1);
}, 150_000);

it.each(["quit", "killed"])("Murage %s after the owner saw the turn fail and there is room again: the turn does not run by itself at the next start", async (how) => {
  endTurn();
  const bot = await newBot(`Ended ${how}`), words = `fixture ended words ${how}`, sendId = `ended-${how}`;
  await refuseWrites({ id: sendId, kind: "full", all: true, after: true, pattern: STARTED });
  await send(bot, words, sendId);
  await expect.poll(async () => (await shown(bot)).length, { timeout: 20_000, interval: 50 }).toBe(1);
  // room again, before the next try to store the turn's end
  await allowWrites();
  if (how === "quit") await quitAndRestart(); else await killAndRestart();
  await sleep(15_000);
  const rows = (await api("GET", `/api/threads/${bot.threadId}/messages?limit=50`)).body.messages as any[];
  expect(promptsWith(words)).toEqual([]);
  expect(rows.slice(rows.findIndex(row => row.text === words) + 1).map(row => row.tool?.name), "one line says it ended").toEqual([how === "quit" ? `error: ${DISK_FLOOR_OWNER_COPY}` : TURN_INTERRUPTED_NOTE]);
  expect(await busy(bot)).toBeFalsy();
  const next = `fixture next words ${how}`;
  expect((await send(bot, next, `next-${how}`)).status).toBe(202);
  await expect.poll(() => promptsWith(next).length, { timeout: 45_000, interval: 100 }).toBe(1);
}, 150_000);

it("the shown line goes only to the readers who see its message", async () => {
  endTurn();
  const read = async (headers: Record<string, string>, path: string) => { const answer = await fetch(fixture.info.url + path, { headers }); return { status: answer.status, body: await answer.json() as any }; };
  const bot = await newBot("Readers");
  expect((await fetch(`${fixture.info.url}/api/bots/${bot.id}/messages`, { method: "POST", headers: { ...door, "content-type": "application/json" }, body: JSON.stringify({ threadId: bot.threadId, text: "fixture door words", sendId: "readers-door-owed-writes" }) })).status).toBe(202);
  await expect.poll(async () => promptsWith("fixture door words").length, { timeout: 30_000 }).toBe(1);
  await expect.poll(() => busy(bot), { timeout: 30_000 }).toBeFalsy();
  await refuseWrites({ id: "readers", kind: "full", all: true, after: true, pattern: "INSERT INTO send_attempt_bindings" });
  await send(bot, "fixture desktop words", "readers-01");
  await expect.poll(async () => (await shown(bot)).length, { timeout: 20_000, interval: 50 }).toBe(1);
  const [id] = await shown(bot), parent = stored(bot).find(row => row.text === "fixture desktop words")!.id;
  for (const path of [`/api/threads/${bot.threadId}/messages?limit=50`, `/api/threads/${bot.threadId}/messages?view=switch`, `/api/threads/${bot.threadId}/messages`, "/api/bots?messages=20"]) {
    const answer = await read(door, path), text = JSON.stringify(answer.body);
    expect(answer.status, path).toBe(200); expect(text, path).toContain("fixture door words");
    expect({ words: text.includes("fixture desktop words"), message: text.includes(parent), line: text.includes(id!) }, path).toEqual({ words: false, message: false, line: false });
  }
  await allowWrites();
  await expect.poll(() => stored(bot).filter(row => row.id === id).length, { timeout: 45_000, interval: 100 }).toBe(1);
  expect(JSON.stringify((await read(door, `/api/threads/${bot.threadId}/messages?limit=50`)).body)).not.toContain(id!);
}, 150_000);

it("DISKLINEQUIT the waiting failure stays under its message when Quit beats the sweep", async () => {
  endTurn();
  const bot = await newBot("Closing"), own = "fixture closing first", theirs = "fixture closing next";
  await refuseWrites({ id: "closing", kind: "lock", once: "INSERT INTO send_attempt_bindings", pattern: "INTO messages" });
  await send(bot, own, "closing-01");
  await expect.poll(() => refusedCount("closing"), { timeout: 20_000 }).toBeGreaterThan(1);
  await expect.poll(() => busy(bot), { timeout: 10_000 }).toBeFalsy();
  await allowWrites();
  expect(await doorSend(bot, theirs, "closing-door-owed-writes")).toBe(202);
  await expect.poll(() => stored(bot).some(row => row.text === theirs), { timeout: 20_000 }).toBe(true);
  expect(failures(bot)).toEqual([]);
  await quitAndRestart();
  const mine = stored(bot).find(row => row.text === own)!.id;
  const lines = failures(bot).filter(row => row.parent === mine);
  expect(lines).toHaveLength(1);
  expect(stored(bot).find(row => row.text === theirs)?.parent).toBe(lines[0]!.id);
  expect(await doorPage(bot)).not.toContain(lines[0]!.id);
}, 150_000);

it("DISKLINEQUIT the backup failure survives Quit until cleared", async () => {
  const post = (action: string) => api("POST", "/api/backup-failure-notice", { action, stage: "capture", code: "BACKUP_DISK_FULL" });
  const inbox = async () => (await api("GET", "/api/inbox?view=decisions")).body.backupFailed;
  const answer = await post("report");
  expect(answer.body.reported).toBe(true);
  const before = await inbox();
  expect(before.sentence).toBe(answer.body.sentence);
  await quitAndRestart();
  expect(await inbox()).toEqual(before);
  await api("POST", "/api/backup-failure-notice", { action: "clear", verifiedAt: 0 });
  expect((await inbox()).sentence).toBe(before.sentence);
  await post("clear");
  await killAndRestart();
  expect(await inbox()).toBeUndefined();
}, 150_000);

it.each(["lock", "full"] as const)("a failure line that waits (%s) while another person writes first stays with its own message and its readers", async (kind) => {
  endTurn();
  const bot = await newBot(`Waits ${kind}`), own = `fixture own words ${kind}`, theirs = `fixture other person words ${kind}`;
  const live = await openSse(`${fixture.info.url}/api/events`, door);
  await refuseWrites({ id: `waits-${kind}`, kind, once: "INSERT INTO send_attempt_bindings", pattern: "INTO messages" });
  await send(bot, own, `waits-${kind}-01`);
  await expect.poll(() => refusedCount(`waits-${kind}`), { timeout: 20_000, interval: 20 }).toBeGreaterThan(1);
  await expect.poll(() => busy(bot), { timeout: 10_000 }).toBeFalsy();
  expect(failures(bot), "setup: the line waits").toEqual([]);
  if (kind === "full") await refuseWrites({ id: "waits-line", kind, pattern: "(?!)", row: (await shown(bot))[0]! }); else await allowWrites();
  expect(await doorSend(bot, theirs, `waits-${kind}-door-owed-writes`)).toBe(202);
  await expect.poll(() => stored(bot).some(row => row.text === theirs), { timeout: 20_000, interval: 20 }).toBe(true);
  expect(failures(bot), "setup: the other person's message is stored first").toEqual([]);
  await allowWrites();
  await expect.poll(() => failures(bot).length, { timeout: 45_000, interval: 100 }).toBe(1);
  const rows = stored(bot), line = failures(bot)[0]!, mine = rows.find(row => row.text === own)!.id;
  expect({ under: line.parent, theirs: rows.find(row => row.text === theirs)?.parent }).toEqual({ under: mine, theirs: line.id });
  const page = await doorPage(bot);
  expect({ words: page.includes(theirs), line: page.includes(line.id), mine: page.includes(own) }).toEqual({ words: true, line: false, mine: false });
  const frames = JSON.stringify(live.frames); live.close();
  expect({ words: frames.includes(theirs), line: frames.includes(line.id), mine: frames.includes(own) }, "as it was sent live").toEqual({ words: true, line: false, mine: false });
}, 150_000);

it.each(["lock", "full"] as const)("a failure line that waits (%s) and whose message is gone is shown on the owner's desktop only", async (kind) => {
  endTurn();
  const bot = await newBot(`Gone ${kind}`), theirs = `fixture door words gone ${kind}`;
  await refuseWrites({ id: `gone-${kind}`, kind, once: "INSERT INTO send_attempt_bindings", pattern: "INTO messages" });
  expect(await doorSend(bot, theirs, `gone-${kind}-door-owed-writes`)).toBe(202);
  await expect.poll(() => refusedCount(`gone-${kind}`), { timeout: 20_000, interval: 20 }).toBeGreaterThan(1);
  await expect.poll(() => busy(bot), { timeout: 10_000 }).toBeFalsy();
  messageGone(stored(bot).find(row => row.text === theirs)!.id);
  await allowWrites();
  await expect.poll(() => failures(bot).length, { timeout: 45_000, interval: 100 }).toBe(1);
  const [line] = failures(bot);
  const desktop = JSON.stringify((await api("GET", `/api/threads/${bot.threadId}/messages?limit=50`)).body);
  expect({ desktop: desktop.includes(line!.id), other: (await doorPage(bot)).includes(line!.id) }).toEqual({ desktop: true, other: false });
}, 150_000);

it("a message sent while the shown line still waits is on the open screen, before and after that line is stored", async () => {
  endTurn();
  const bot = await newBot("Open screen"), first = "fixture open first", next = "fixture open next";
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  // the window's own reducer, loaded by its address: the server's types do not cover the screens
  type Row = { id: string }; type Page = { messages: Row[]; activeLeafId: string | null }; type State = { bots: Page[] };
  const { initialState, reducer, visibleMessages } = await import(/* @vite-ignore */ new URL("../src/state/store.tsx", import.meta.url).href) as { initialState: State; reducer: (state: State, action: object) => State; visibleMessages: (bot: Page) => Row[] };
  const read = async (): Promise<Page> => { const { messages, activeLeafId } = (await api("GET", "/api/bots?messages=50")).body.bots.find((entry: any) => entry.id === bot.id); return { messages, activeLeafId }; };
  const opened = await read();
  const live = await openSse(`${fixture.info.url}/api/events`, { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret });
  try {
    await refuseWrites({ id: "open", kind: "full", once: "INSERT INTO send_attempt_bindings", pattern: "INTO messages" });
    await send(bot, first, "open-01");
    await expect.poll(async () => (await shown(bot)).length, { timeout: 20_000, interval: 50 }).toBe(1);
    await expect.poll(() => busy(bot), { timeout: 10_000 }).toBeFalsy();
    const [id] = await shown(bot);
    await refuseWrites({ id: "open-line", kind: "full", pattern: "(?!)", row: id! });
    expect((await send(bot, next, "open-02")).status).toBe(202);
    await live.until(frame => frame.kind === "message" && frame.message?.text === next);
    await expect.poll(() => busy(bot), { timeout: 45_000, interval: 100 }).toBeFalsy();
    /** The branch the open window shows: its own reducer over the page it opened and the frames it was sent. */
    const screen = () => {
      let state: State = { ...initialState, bots: [{ id: bot.id, threadId: bot.threadId, ...opened } as Page] };
      for (const frame of live.frames) if (frame.threadId === bot.threadId && (frame.kind === "message" || frame.kind === "message.patch")) {
        state = reducer(state, { type: frame.kind === "message" ? "messageAdded" : "messagePatched", threadId: frame.threadId, message: frame.message });
      }
      return visibleMessages(state.bots[0]!).map(row => row.id);
    };
    const mine = () => stored(bot).find(row => row.text === next)!.id, held = screen();
    expect({ first: held.includes(stored(bot).find(row => row.text === first)!.id), line: held.includes(id!), next: held.includes(mine()) }, "while it waits").toEqual({ first: true, line: true, next: true });
    await allowWrites();
    await expect.poll(() => stored(bot).filter(row => row.id === id).length, { timeout: 45_000, interval: 100 }).toBe(1);
    await live.until(frame => frame.kind === "message.patch" && frame.message?.id === mine() && frame.message?.parentId === id);
    expect(screen(), "after it is stored: what a refresh shows").toEqual(visibleMessages(await read()).map(row => row.id));
  } finally { live.close(); }
}, 150_000);

it("a waiting owner card follows the unstored failure once on reconnect and after restart", async () => {
  endTurn();
  const bot = await newBot("Replay"), first = "fixture replay words";
  const { secret } = (await api("GET", "/api/desktop-secret")).body;
  const events = fixture.info.url + "/api/events", desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret };
  const client = await openSse(events, desktop);
  const { cursor } = await client.until(frame => frame.kind === "hello");
  client.close();
  await refuseWrites({ id: "replay", kind: "full", once: "INSERT INTO send_attempt_bindings", pattern: "INTO messages" });
  await send(bot, first, "replay-01");
  await expect.poll(async () => (await shown(bot)).length, { timeout: 20_000, interval: 50 }).toBe(1);
  await expect.poll(() => busy(bot), { timeout: 10_000 }).toBeFalsy();
  const [line] = await shown(bot), parent = stored(bot).find(row => row.text === first)!.id;
  await refuseWrites({ id: "replay-line", kind: "full", pattern: "(?!)", row: line!, cardFor: bot.threadId });
  const page = async () => (await api("GET", `/api/threads/${bot.threadId}/messages?limit=50`)).body.messages as any[];
  await expect.poll(async () => (await page()).at(-1)?.card?.requestHandle).toBeTruthy();
  const card = (await page()).at(-1);
  expect(card.card.answered).toBeFalsy();
  expect(stored(bot).filter(row => row.id === line || row.id === card.id).map(row => row.parent)).toEqual([parent]);
  const order = (rows: any[]) => rows.filter(row => row.id === line || row.card?.requestHandle).map(row => [row.id, row.parentId]);
  const expected = [[line, parent], [card.id, line]];
  expect(order(await page())).toEqual(expected);
  const replay = await openSse(events + "?since=" + encodeURIComponent(cursor), desktop);
  try {
    const hello = await replay.until(frame => frame.kind === "hello");
    expect(hello.resumed).toBe(true);
    // The later live write repeats the failure id when space returns. Only frames through this cursor are replay.
    const through = Number(hello.cursor.split(":").at(-1));
    await replay.until(frame => frame.message?.id === line);
    await allowWrites();
    await replay.until(frame => frame.kind === "message.patch" && frame.message?.id === card.id, 45_000);
    const added = replay.frames.filter(frame => frame.threadId === bot.threadId && frame.kind === "message");
    expect(order(added.filter(frame => frame.seq <= through).map(frame => frame.message))).toEqual(expected);
    expect(added.filter(frame => frame.message.id === card.id)).toHaveLength(1);
  } finally { replay.close(); }
  await quitAndRestart();
  // A late insert is last in storage order. The window follows the active branch back through its parents.
  const { visibleMessages } = await import(/* @vite-ignore */ new URL("../src/state/store.tsx", import.meta.url).href);
  const reopened = (await api("GET", "/api/bots?messages=50")).body.bots.find((entry: any) => entry.id === bot.id);
  expect(reopened.messages.filter((row: any) => row.card?.requestHandle)).toMatchObject([{ id: card.id, parentId: line }]);
  expect(order(visibleMessages(reopened))).toEqual(expected);
}, 150_000);
