// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.28, on a booted server: a message that waited in a room and was taken out of the queue is never sent by the next start. With its line in the
// chat it is done; without it, it is shown as "Not sent", and only the owner sends the words again: with Send again on the message or with Retry on the
// request, one of the two, once. A full disk or a lock while the start closes such a message never stops the start and never puts it back in the queue.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { armDiskFull, DISK_FULL_SEAM_SOURCE, diskFullLog, freeDisk } from "./testing/disk-full-after-commit.ts";
import { armLockAfterCommit, LOCK_AFTER_COMMIT_SOURCE, lockAfterCommitLog } from "./testing/lock-after-commit.ts";

const HOLD = "fixture words that hold the bot", GATE = "hold-gate", REFUSE = "refuse-room-start", REASON = "fixture room start refused", FLOOR = "disk-under-the-floor";
/** One room sweep (30 s) and room for a loaded machine. */
const SWEEP = 45_000;
let fixture: VerificationServer;
let headers: Record<string, string>;
const at = (name: string) => join(fixture.info.dataDir, name);
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function api(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(fixture.info.url + path, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) };
}
async function proveDesktop(): Promise<void> {
  headers = {};
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).body.secret };
}
async function boot(): Promise<void> {
  fixture = await launchVerificationServer(process.env, undefined, {
    turnLog: { replies: Array.from({ length: 30 }, (_, n) => `Fixture reply ${n}.`) },
    // a turn whose prompt holds HOLD waits for the gate file; while the REFUSE file names a room thread, the next start in it is refused once, by the
    // thread check inside startGroupTurn, as any of that function's own refusals would
    instrumentationSource: LOCK_AFTER_COMMIT_SOURCE + DISK_FULL_SEAM_SOURCE + `
    {
      // from the moment the FLOOR file is there the server's log worker reads 1 byte of free space: under the 64 MB floor, though nothing is full yet.
      // globalThis.belowTheFloor makes the file and, as that worker does at its next reading, stores the verdict in the cell the two share
      const threads = (await import("node:worker_threads")).default, { syncBuiltinESMExports } = await import("node:module"), { join } = await import("node:path"), { writeFileSync } = await import("node:fs");
      let cell; const reading = "statfsSync(workerData.file)", floor = JSON.stringify(join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(FLOOR)}));
      threads.Worker = class extends threads.Worker {
        constructor(source, options) { super(options?.eval ? String(source).replaceAll(reading, '(require("node:fs").existsSync(' + floor + ') ? { bavail: 1, bsize: 1 } : ' + reading + ')') : source, options); if (options?.workerData?.copied) cell = new BigInt64Array(options.workerData.copied); }
      };
      syncBuiltinESMExports();
      globalThis.belowTheFloor = () => { writeFileSync(JSON.parse(floor), ""); Atomics.store(cell, 0, -1n); };
    }
    if ((await import("node:worker_threads")).isMainThread) {
      const fs = await import("node:fs"); const path = await import("node:path"); const data = process.env.MURAGE_DATA_DIR;
      process.env.FAKE_CLAUDE_HOLD_MARKER = ${JSON.stringify(HOLD)}; process.env.FAKE_CLAUDE_HOLD_GATE = path.join(data, ${JSON.stringify(GATE)});
      const file = path.join(data, "config.json"), cfg = JSON.parse(fs.readFileSync(file, "utf8"));
      if (cfg.features?.roomsQueue !== true) { cfg.features = { ...(cfg.features ?? {}), roomsQueue: true }; fs.writeFileSync(file, JSON.stringify(cfg)); }
      const { Store } = await import(${JSON.stringify(new URL("./store.ts", import.meta.url).href)});
      const own = Store.prototype.groupTaskByThread, arm = path.join(data, ${JSON.stringify(REFUSE)});
      Store.prototype.groupTaskByThread = function (groupId, threadId, ...rest) {
        const armed = fs.existsSync(arm) ? fs.readFileSync(arm, "utf8").split(" ") : [];
        if (armed[0] === threadId && String(new Error().stack).includes("startGroupTurn")) { fs.rmSync(arm, { force: true }); if (armed[1] === "floor") globalThis.belowTheFloor(); throw new Error(${JSON.stringify(REASON)}); }
        return own.call(this, groupId, threadId, ...rest);
      };
    }` });
  await proveDesktop();
}
async function restart(): Promise<void> { await fixture.restart(); await proveDesktop(); }
async function kill(): Promise<void> {
  const gone = new Promise(resolve => fixture.child.once("exit", resolve));
  process.kill(fixture.child.pid!, "SIGKILL"); await gone;
}
async function closed(): Promise<void> { for (let i = 0; i < 400 && fixture.child.exitCode === null && fixture.child.signalCode === null; i++) await sleep(50); }

function sql<T>(query: string, ...args: string[]): T[] {
  const db = new DatabaseSync(at("messages.db"), { readOnly: true });
  try { db.exec("PRAGMA busy_timeout=5000"); return db.prepare(query).all(...args) as T[]; } finally { db.close(); }
}
const turnsWith = (text: string) => existsSync(fixture.fixtureTurnLogPath) ? readFileSync(fixture.fixtureTurnLogPath, "utf8").split("\n").filter(line => line.includes(text)).length : 0;
const linesOf = (threadId: string, text: string) => sql<{ text: string }>("SELECT text FROM messages WHERE thread_id=? AND role='user'", threadId).filter(row => row.text === text).length;
const requestOf = (sendId: string) => sql<{ id: string; state: string }>("SELECT id, state FROM room_requests WHERE verb='owner_send' AND send_id=? ORDER BY created_at", sendId)[0];
const refusalLines = (threadId: string, requestId: string) => sql<{ json: string }>("SELECT json FROM messages WHERE thread_id=? AND role='bot'", threadId).filter(row => row.json.includes(`Diagnostic ID: ${requestId}`)).length;
/** The chips the app offers Send again on, for these words. */
const chipsOf = async (threadId: string, text: string) => ((await api("GET", "/api/bots?view=sidebar")).body.pendingSends?.[threadId] ?? []).filter((item: any) => item.text === text && item.state === "refused").length;

const newBot = async (name: string) => {
  const bot = (await api("POST", "/api/bots", { name })).body.bot as { id: string; threadId: string };
  expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return bot;
};
type Place = { path: string; threadId: string; botId: string };
const room = async (name: string): Promise<Place> => {
  const bot = await newBot(`${name} bot`);
  const made = await api("POST", "/api/groups", { name, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  expect(made.status).toBe(201);
  return { path: `/api/groups/${made.body.group.id}/messages`, threadId: made.body.group.threadId, botId: bot.id };
};
const send = (place: Place, text: string, sendId: string, more: object = {}) => api("POST", place.path, { text, sendId, threadId: place.threadId, ...more });
/** The bot works on a turn that ends when release() is called; what is sent meanwhile waits. */
async function hold(place: Place, tag: string, words = tag): Promise<void> {
  rmSync(at(GATE), { force: true });
  expect((await send(place, `${HOLD} ${words}`, `settle-hold-${tag}`, place.path.includes("/bots/") ? { noSteer: true } : {})).status).toBe(202);
  await expect.poll(() => turnsWith(`${HOLD} ${words}`), { timeout: 30_000, interval: 100 }).toBe(1);
}
const release = () => writeFileSync(at(GATE), "go");
async function waits(place: Place, text: string, sendId: string, more: object = {}): Promise<void> {
  const sent = await send(place, text, sendId, more);
  expect({ status: sent.status, queued: sent.body?.queued }, "setup: it waits behind the turn").toEqual({ status: 202, queued: true });
}
type Pressed = { status: number; body: any };
/** The app's Send again button on the chip: the receipt it holds, and an id of its own for the message that takes its place. */
async function sendAgain(place: Place, sendId: string, press: string): Promise<Pressed> {
  const receipt = sql<{ attempt_id: string; revision: number; binding_epoch: number }>("SELECT attempt_id, revision, binding_epoch FROM send_attempts WHERE thread_id=? AND send_id=?", place.threadId, sendId)[0]!;
  return api("POST", place.path.replace(/messages$/, "send-actions"), { contract: 1, kind: "resend", actionId: `press-${press}`, replacementSendId: `again-${press}`, threadId: place.threadId, sendId,
    attemptId: receipt.attempt_id, receiptRevision: receipt.revision, bindingEpoch: receipt.binding_epoch, confirmDuplicate: false });
}
/** Retry on the request itself. */
const retry = (place: Place, requestId: string): Promise<Pressed> => api("POST", place.path.replace(/messages$/, `requests/${requestId}/retry`), {});
const idle = (place: Place) => expect.poll(async () => { const id = place.path.split("/")[3]; return sql<{ n: number }>("SELECT COUNT(*) AS n FROM room_requests WHERE group_id=? AND state IN ('queued','running')", id!)[0]!.n; }, { timeout: 30_000, interval: 100 }).toBe(0);
const ran = (place: Place, text: string) => ({ turns: turnsWith(text), lines: linesOf(place.threadId, text) });
async function runsOnce(place: Place, text: string): Promise<void> {
  await expect.poll(() => linesOf(place.threadId, text), { timeout: 30_000, interval: 100 }).toBe(1);
  await expect.poll(() => turnsWith(text), { timeout: 30_000, interval: 100 }).toBe(1);
  await sleep(2_000);
  expect(ran(place, text)).toEqual({ turns: 1, lines: 1 });
}
/** Send again runs the words once, also when the same press arrives twice. */
async function sendAgainRunsOnce(place: Place, sendId: string, text: string, press: string): Promise<void> {
  expect((await sendAgain(place, sendId, press)).status).toBe(202);
  await runsOnce(place, text);
  await sendAgain(place, sendId, press);
  await sleep(2_000);
  expect(ran(place, text)).toEqual({ turns: 1, lines: 1 });
}
/** What the owner has after the start: the message closed, its words as one Not sent chip, no line and no engine turn. */
const shown = async (place: Place, sendId: string, text: string) => ({ state: requestOf(sendId)!.state, ...ran(place, text), chips: await chipsOf(place.threadId, text) });
const NOT_SENT = { state: "failed", turns: 0, lines: 0, chips: 1 };
/** The server is killed right after it took a waiting message out of the queue, before anything of it is in the chat. */
async function killedAtTheClaim(place: Place, tag: string, text: string, sendId: string): Promise<void> {
  await hold(place, tag);
  await waits(place, text, sendId);
  armLockAfterCommit(fixture.info.dataDir, "UPDATE room_requests SET state='running'", -1, tag);
  await sleep(100);
  release();
  await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir), { timeout: 30_000, interval: 100 }).toContain(`killed ${tag}`);
  await closed();
  rmSync(at("lock-after-commit.json"), { force: true });
  expect({ state: requestOf(sendId)!.state, lines: linesOf(place.threadId, text) }, "setup: taken out of the queue, not in the chat").toEqual({ state: "running", lines: 0 });
}
/** A waiting message whose start is refused in the same run: closed, with its chip. */
async function refused(place: Place, tag: string, text: string, sendId: string, more: object = {}): Promise<string> {
  await hold(place, tag);
  await waits(place, text, sendId, more);
  writeFileSync(at(REFUSE), place.threadId);
  release();
  await expect.poll(() => shown(place, sendId, text), { timeout: 30_000, interval: 100 }).toEqual(NOT_SENT);
  await idle(place);
  return requestOf(sendId)!.id;
}
const cleanUp = async () => {
  release(); rmSync(at(REFUSE), { force: true }); rmSync(at("lock-after-commit.json"), { force: true }); rmSync(at(FLOOR), { force: true });
  await freeDisk(fixture.info.dataDir);
  if (fixture.child.exitCode !== null || fixture.child.signalCode !== null) await restart();
};

beforeAll(() => boot(), 120_000);
afterEach(cleanUp, 120_000);
afterAll(async () => { await fixture?.close(); });

describe("a message taken out of a room's queue", () => {
  it("a kill right after it is taken out: the next start shows it as not sent, never sends it by itself, and Send again runs it once", async () => {
    const place = await room("Claim room"), text = "fixture words taken out before a kill", sendId = "settle-claim-0001";
    await killedAtTheClaim(place, "claim", text, sendId);
    await restart();
    await sleep(5_000);
    expect(await shown(place, sendId, text)).toEqual(NOT_SENT);
    await sendAgainRunsOnce(place, sendId, text, "claim-01");
  }, 180_000);

  it("a kill right after the refusal line is written: one refusal is shown, the words do not run, and Send again runs them once", async () => {
    const place = await room("Kill room"), text = "fixture room words refused before a kill", sendId = "settle-room-kill-0001";
    await hold(place, "roomkill");
    await waits(place, text, sendId);
    writeFileSync(at(REFUSE), place.threadId);
    armLockAfterCommit(fixture.info.dataDir, "INTO messages\\b", -1, "roomkill", "recordRefusedStart");
    await sleep(100);
    release();
    await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir), { timeout: 30_000, interval: 100 }).toContain("killed roomkill");
    await closed();
    const id = requestOf(sendId)!.id;
    expect(refusalLines(place.threadId, id), "setup: the person can read the refusal").toBe(1);
    rmSync(at("lock-after-commit.json"), { force: true }); // a new process would read it and kill itself at the next refusal
    await restart();
    await sleep(5_000);
    expect({ ...await shown(place, sendId, text), refusals: refusalLines(place.threadId, id) }).toEqual({ ...NOT_SENT, refusals: 1 });
    await sendAgainRunsOnce(place, sendId, text, "kill-01");
  }, 180_000);

  it("a refusal an earlier version left half written (the line there, the message still running) is finished at the start, never run", async () => {
    const place = await room("Upgraded room"), text = "fixture room words refused by an earlier version", sendId = "settle-room-upgrade-0001";
    const id = await refused(place, "roomupgrade", text, sendId);
    await kill();
    // 1.0.26 wrote the line first and closed the request in a second write: a kill between them left exactly this
    const db = new DatabaseSync(at("messages.db"));
    db.prepare("DELETE FROM send_attempts WHERE thread_id=? AND send_id=?").run(place.threadId, sendId);
    db.prepare("DELETE FROM owner_sends WHERE thread_id=? AND send_id=?").run(place.threadId, sendId);
    db.prepare("UPDATE room_requests SET state='running', finished_at=NULL, outcome_note=NULL, refusal=NULL, payload_text=? WHERE id=?").run(text, id);
    db.close();
    await restart();
    await sleep(5_000);
    expect({ ...await shown(place, sendId, text), refusals: refusalLines(place.threadId, id) }).toEqual({ ...NOT_SENT, refusals: 1 });
    await sendAgainRunsOnce(place, sendId, text, "upgrade-01");
  }, 180_000);

  it("under the disk floor a refused waiting message is closed with its chip at once, and a restart does not run it", async () => {
    const place = await room("Floor room"), text = "fixture room words under the disk floor", sendId = "settle-floor-0001";
    await hold(place, "floor");
    await waits(place, text, sendId);
    writeFileSync(at(REFUSE), `${place.threadId} floor`);
    release();
    await expect.poll(() => shown(place, sendId, text), { timeout: 30_000, interval: 100 }).toEqual(NOT_SENT);
    expect({ floor: existsSync(at(FLOOR)), refusals: refusalLines(place.threadId, requestOf(sendId)!.id) }, "setup: the floor was in force, so no line could be written").toEqual({ floor: true, refusals: 0 });
    await kill();
    rmSync(at(FLOOR), { force: true });
    await restart();
    await sleep(4_000);
    expect(await shown(place, sendId, text)).toEqual(NOT_SENT);
  }, 180_000);

  it("the disk fills while its chip is written: after a kill the start shows it and never sends it", async () => {
    const place = await room("Full entry room"), text = "fixture room words whose entry met a full disk", sendId = "settle-room-entry-0001";
    await hold(place, "roomentry");
    await waits(place, text, sendId);
    writeFileSync(at(REFUSE), place.threadId);
    await armDiskFull(fixture.info.dataDir, "UPDATE turn_cleanup_owed SET status='done'", "roomentry", true, "keepRefusedOwnerSend");
    release();
    await expect.poll(() => diskFullLog(fixture.info.dataDir), { timeout: 30_000, interval: 100 }).toContain("full roomentry");
    await sleep(1_000);
    expect(requestOf(sendId)!.state, "setup: its end is not written").toBe("running");
    await kill();
    await freeDisk(fixture.info.dataDir);
    await restart();
    await sleep(5_000);
    expect(await shown(place, sendId, text)).toEqual(NOT_SENT);
    await sendAgainRunsOnce(place, sendId, text, "entry-01");
  }, 180_000);

  it.each([["its row", "INSERT INTO owner_sends"], ["its receipt", "UPDATE turn_cleanup_owed SET status='done'"], ["the end of the message", "UPDATE room_requests SET state=\\?, finished_at"]])("the disk fills while the start closes it, at %s: the start goes on, nothing is sent, and the next start shows it once", async (what, statement) => {
    const tag = `start${what.replaceAll(" ", "")}`, place = await room(`Full start ${what}`), text = `fixture words a full start met at ${what}`, sendId = `settle-${tag}-0001`;
    await killedAtTheClaim(place, tag, text, sendId);
    await armDiskFull(fixture.info.dataDir, statement, tag, true);
    await restart(); // rejects when the server does not come up
    expect(diskFullLog(fixture.info.dataDir), "setup: the start met the full disk").toContain(`full ${tag}`);
    await sleep(3_000);
    expect({ up: (await api("GET", "/api/health")).status, state: requestOf(sendId)!.state, ...ran(place, text) }).toEqual({ up: 200, state: "running", turns: 0, lines: 0 });
    await kill();
    await freeDisk(fixture.info.dataDir);
    await restart();
    await sleep(4_000);
    expect(await shown(place, sendId, text)).toEqual(NOT_SENT);
    await sendAgainRunsOnce(place, sendId, text, tag);
  }, 240_000);

  it("another program holds the database while the start closes them: the start waits, goes on, sends nothing and shows both", async () => {
    const sends = [["Lock room one", "fixture words a locked start met first", "settle-startlock-0001"], ["Lock room two", "fixture words a locked start met second", "settle-startlock-0002"]] as const;
    const places: Place[] = [];
    for (const [name, text, sendId] of sends) { const place = await room(name); places.push(place); await hold(place, sendId); await waits(place, text, sendId); }
    await kill();
    // as the dispatcher takes both out of the queue
    const db = new DatabaseSync(at("messages.db"));
    for (const [, , sendId] of sends) db.prepare("UPDATE room_requests SET state='running', dispatched_at=created_at WHERE send_id=? AND verb='owner_send'").run(sendId);
    db.close();
    // the lock lands right after the first one is closed and lasts longer than one busy wait, so closing the second one meets it
    armLockAfterCommit(fixture.info.dataDir, "UPDATE room_requests SET state=\\?, finished_at", 8_000, "startlock");
    await restart();
    expect(lockAfterCommitLog(fixture.info.dataDir), "setup: the lock was held during the start").toEqual(expect.arrayContaining(["taken startlock", "released startlock"]));
    await sleep(4_000);
    for (const [n, [, text, sendId]] of sends.entries()) expect(await shown(places[n]!, sendId, text)).toEqual(NOT_SENT);
    await sendAgainRunsOnce(places[1]!, sends[1][2], sends[1][1], "startlock");
  }, 180_000);

  it("after a turn end that found no room on the disk, the member's next turn has its own request with only its own words", async () => {
    const place = await room("Full end room"), next = "fixture room words sent on a full disk";
    await hold(place, "fullend");
    await armDiskFull(fixture.info.dataDir, "UPDATE room_requests SET state=\\?, finished_at", "fullend", "each", "settleRoomTurnRequest|writeOwedRoomEnd");
    release();
    await expect.poll(() => diskFullLog(fixture.info.dataDir), { timeout: 30_000, interval: 100 }).toContain("full fullend");
    await sleep(1_500);
    const turns = () => sql<{ id: string; line: string | null }>("SELECT r.id, json_extract(m.json,'$.text') AS line FROM room_requests r LEFT JOIN messages m ON m.id=r.source_message_id WHERE r.verb='room_turn' AND r.target_thread_id=? ORDER BY r.created_at, r.id", place.threadId);
    expect(turns()).toHaveLength(1); // its end is still not written when the next message comes
    expect((await send(place, next, "settle-fullend-0002")).status).toBe(202);
    await expect.poll(() => turns().map(turn => turn.line), { timeout: SWEEP, interval: 250 }).toEqual([`${HOLD} fullend`, next]);
  }, 180_000);

  it("control: a message still waiting in the queue at a kill is sent once by the next start", async () => {
    const place = await room("Queued room"), text = "fixture room words still in the queue", sendId = "settle-queued-0001";
    await hold(place, "queued");
    await waits(place, text, sendId);
    await kill();
    release();
    await restart();
    await runsOnce(place, text);
  }, 180_000);
});

describe("Send again on the message and Retry on its request are one press", () => {
  const cases = (name: string) => { const tag = name.replace(/\W+/g, ""); return { text: `fixture words pressed ${name}`, sendId: `settle-${tag}-0001`, tag }; };

  it("Retry, then Send again, then both once more after a restart: one turn", async () => {
    const { text, sendId, tag } = cases("retry first"), place = await room("Retry first room"), id = await refused(place, tag, text, sendId);
    expect((await retry(place, id)).status).toBe(200);
    expect(await chipsOf(place.threadId, text), "the message leaves the Not sent list with the press").toBe(0);
    expect((await sendAgain(place, sendId, `${tag}-a`)).status).toBe(409);
    await runsOnce(place, text);
    await retry(place, id);
    await restart();
    await retry(place, id);
    expect((await sendAgain(place, sendId, `${tag}-b`)).status).toBe(409);
    await send(place, text, sendId, { resend: true, actionId: `${tag}-c` });
    await sleep(4_000);
    expect(ran(place, text)).toEqual({ turns: 1, lines: 1 });
  }, 240_000);

  it("Send again, then Retry, then both once more after a restart: one turn, and Retry points to the message", async () => {
    const { text, sendId, tag } = cases("send again first"), place = await room("Send again first room"), id = await refused(place, tag, text, sendId);
    expect((await sendAgain(place, sendId, tag)).status).toBe(202);
    const pressed = await retry(place, id);
    expect({ status: pressed.status, error: pressed.body.error, reason: pressed.body.reason }).toEqual({ status: 409, error: "not_allowed", reason: expect.stringContaining("Send again") });
    await runsOnce(place, text);
    await restart();
    expect((await retry(place, id)).status).toBe(409);
    await sendAgain(place, sendId, tag);
    await sleep(4_000);
    expect(ran(place, text)).toEqual({ turns: 1, lines: 1 });
  }, 240_000);

  it("the older app's Send again (the message route), then Retry: one turn", async () => {
    const { text, sendId, tag } = cases("older app first"), place = await room("Older app room"), id = await refused(place, tag, text, sendId);
    expect((await send(place, text, sendId, { resend: true, actionId: tag })).status).toBe(202);
    expect((await retry(place, id)).status).toBe(409);
    await runsOnce(place, text);
    expect((await retry(place, id)).status).toBe(409);
    await sleep(3_000);
    expect(ran(place, text)).toEqual({ turns: 1, lines: 1 });
  }, 240_000);

  it("Dismiss, then Retry twice, a restart and Send again: one turn", async () => {
    const { text, sendId, tag } = cases("dismissed first"), place = await room("Dismissed room"), id = await refused(place, tag, text, sendId);
    expect((await api("DELETE", place.path.replace(/messages$/, `queue/${id}`))).status).toBe(200);
    expect(await chipsOf(place.threadId, text), "setup: dismissed").toBe(0);
    expect((await retry(place, id)).status).toBe(200);
    await runsOnce(place, text);
    await retry(place, id);
    await restart();
    await retry(place, id);
    expect((await sendAgain(place, sendId, tag)).status).toBe(409);
    await sleep(4_000);
    expect(ran(place, text)).toEqual({ turns: 1, lines: 1 });
  }, 240_000);

  it("Send again is refused in its turn: Retry on the first request runs nothing, the words wait on the newer Not sent message", async () => {
    const { text, sendId, tag } = cases("refused twice"), place = await room("Refused twice room"), id = await refused(place, tag, text, sendId, { responderId: place.botId });
    writeFileSync(at(REFUSE), place.threadId);
    expect((await sendAgain(place, sendId, tag)).status).toBe(202);
    await expect.poll(() => sql<{ status: string }>("SELECT status FROM owner_sends WHERE send_id=?", `again-${tag}`)[0]?.status, { timeout: 30_000, interval: 100 }).toBe("refused");
    expect((await retry(place, id)).status).toBe(409);
    await sleep(2_000);
    expect(ran(place, text)).toEqual({ turns: 0, lines: 0 });
    await sendAgainRunsOnce(place, `again-${tag}`, text, `${tag}-2`);
  }, 240_000);

  it.each([["a restart", true], ["its start", false]])("Retry is stopped in its turn by %s: its own Not sent message is the one that sends the words, once", async (what, killed) => {
    const { text, sendId, tag } = cases(`retry refused by ${what}`), place = await room(`Retry refused by ${what}`), id = await refused(place, tag, text, sendId);
    if (killed) armLockAfterCommit(fixture.info.dataDir, "UPDATE room_requests SET state='running'", -1, tag); else writeFileSync(at(REFUSE), place.threadId);
    await sleep(100);
    const pressed = await retry(place, id).catch(() => undefined); // the kill may cut the answer off
    if (killed) {
      await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir), { timeout: 30_000, interval: 100 }).toContain(`killed ${tag}`);
      await closed(); rmSync(at("lock-after-commit.json"), { force: true }); await restart();
    } else expect(pressed?.status).toBe(200);
    await expect.poll(() => shown(place, `retry-${id}`, text), { timeout: 30_000, interval: 100 }).toEqual(NOT_SENT);
    await sendAgainRunsOnce(place, `retry-${id}`, text, `${tag}-again`);
  }, 240_000);

  it.each([["a restore", "restore_held=1, restore_gen='fixture-restore'"], ["a Stop", "stopped=1, stop_gen='fixture-stop'"]])("a Not sent message that %s holds is not run by Retry", async (what, held) => {
    const { text, sendId, tag } = cases(`held by ${what}`), place = await room(`Held by ${what}`), id = await refused(place, tag, text, sendId);
    await kill();
    const db = new DatabaseSync(at("messages.db")); db.prepare(`UPDATE owner_sends SET ${held} WHERE send_id=?`).run(sendId); db.close();
    await restart();
    expect((await retry(place, id)).status).toBe(409);
    await sleep(2_000);
    expect(await shown(place, sendId, text)).toEqual(NOT_SENT);
  }, 180_000);
});
