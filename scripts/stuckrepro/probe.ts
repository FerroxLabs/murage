// Stuck-bot reproduction against the REAL server (cl-stuckrepro1). One booted server/index.ts with the fake Claude CLI
// (scripts/control-murage.ts launchVerificationServer), real HTTP sends and Stops, and SQLite busy made the way production
// can make it: a second real writer (a separate connection in this process) holding the write lock on messages.db with
// BEGIN IMMEDIATE, as a long transaction, a backup step or a memory capture would. No server predicate is stubbed and no
// throw is injected. Output: one JSON line per try on stdout, then one per restart check.
// Usage: node --experimental-strip-types scripts/stuckrepro/probe.ts <scenario> <tries> <lockMs,...>
import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { launchVerificationServer, type VerificationServer } from "../control-murage.ts";

const [scenario = "finish", triesArg = "4", locksArg = "2500"] = process.argv.slice(2);
const TRIES = Number(triesArg), LOCKS = locksArg.split(",").map(Number);
const HOLD = "__fixture_hold_authority__";
const FAIL_STATE = `/tmp/probe-launch-fail-${process.pid}`; // dispatchfail: launch count file; under 999999 the fake CLI dies at launch
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
let fixture: VerificationServer;
let headers: Record<string, string> = {};
const t0 = Date.now();
const log = (o: unknown) => process.stdout.write(JSON.stringify(o) + "\n");

async function call(method: string, path: string, body?: unknown, timeoutMs = 30_000): Promise<{ status: number; body: any; ms: number }> {
  const start = Date.now();
  try {
    const r = await fetch(fixture.info.url + path, { method, headers, signal: AbortSignal.timeout(timeoutMs), ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const text = await r.text();
    let parsed: any = text; try { parsed = JSON.parse(text); } catch { /* text */ }
    return { status: r.status, body: parsed, ms: Date.now() - start };
  } catch (error) { return { status: -1, body: String((error as Error).message), ms: Date.now() - start }; }
}

/** The second writer: its own connection to the server's database file, holding the write lock until released. */
let currentLock = 1;
let unlockAt = 0; // when the second writer last let go (the 60 s heal window starts here)
function holdWriteLock(): () => number {
  if (currentLock === 0) return () => { unlockAt = Date.now(); return 0; }; // control: no second writer
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  db.exec("PRAGMA busy_timeout=20000");
  db.exec("BEGIN IMMEDIATE");
  const at = Date.now();
  return () => { db.exec("COMMIT"); db.close(); unlockAt = Date.now(); return unlockAt - at; };
}

function fakeCliPids(): number[] {
  const pids: number[] = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    try { if (readFileSync(`/proc/${name}/cmdline`, "utf8").includes("fake-claude-cli.ts")) pids.push(Number(name)); } catch { /* gone */ }
  }
  return pids;
}
const finishHeldTurns = () => { for (const pid of fakeCliPids()) writeFileSync(join(fixture.fixtureFinishGateDir, String(pid)), ""); };

async function bot(botId: string) { return (await call("GET", `/api/bots/${botId}`)).body?.bot; }
function dbRows(threadId: string) {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try {
    const sends = db.prepare("SELECT status, stopped, dispatched FROM owner_sends WHERE thread_id=? ORDER BY seq").all(threadId).map((r: any) => `${r.status}${r.stopped ? "/stopped" : ""}`);
    const attempts = db.prepare("SELECT phase, terminal_outcome FROM send_attempts WHERE thread_id=? ORDER BY created_at").all(threadId).map((r: any) => `${r.phase}:${r.terminal_outcome ?? "-"}`);
    return { sends, attempts };
  } catch (error) { return { error: String((error as Error).message) }; } finally { db.close(); }
}
// what the owner reads on a message line: its text, or for a failed activity row (no text) the failure the server posts in tool.name
// ("error: ... before it finished its reply"); without it a failed launch the owner is told about grades as a silent drop (dbgate :14910)
const lineText = (m: any) => String(m.text ?? (m.kind === "activity" && m.tool?.ok === false ? m.tool?.name ?? "" : ""));
async function view(b: { id: string; threadId: string }) {
  const current = await bot(b.id);
  const msgs = (await call("GET", `/api/threads/${b.threadId}/messages?limit=100`)).body?.messages ?? [];
  const lines = (msgs as any[]).map(m => `${m.role}:${m.kind ?? ""}:${lineText(m).replace(/\s+/g, " ").slice(0, 70)}`);
  return { busy: current?.busy === true, botReplies: (msgs as any[]).filter(m => m.role === "bot" && /Fixture turn finished|fake|reply/i.test(String(m.text ?? ""))).length, lines: lines.slice(-6), db: dbRows(b.threadId) };
}
async function waitFor(pred: () => Promise<boolean>, ms: number, step = 250) { const end = Date.now() + ms; while (Date.now() < end) { if (await pred()) return true; await sleep(step); } return pred(); }
// MAIN-RULING :14837: after the lock clears, wait up to 60 s (no Stop, no new send) for the try to settle by itself;
// settled = the bot is not busy, no owner send is still started and every attempt is terminal. Returns ms from unlock, or null.
const HEAL_MS = 60_000;
const rowsSettled = (db: any) => !db?.error && !(db?.sends ?? []).includes("started") && (db?.attempts ?? []).every((a: string) => a.startsWith("terminal:"));
async function healAfterUnlock(unlockAt: number, settled: () => Promise<boolean>) { return (await waitFor(settled, HEAL_MS - (Date.now() - unlockAt), 500)) ? Date.now() - unlockAt : null; }

async function newBot(model: { instanceId: string; model: string }) {
  let created = (await call("POST", "/api/bots", {})).body.bot;
  await call("PATCH", `/api/bots/${created.id}`, { modelSelection: model, computer: "off", browser: false, composio: false, autoApprove: false, fullAccess: false });
  created = await bot(created.id);
  return { id: created.id as string, threadId: created.threadId as string };
}
const send = (b: { id: string; threadId: string }, text: string, timeoutMs?: number) => call("POST", `/api/bots/${b.id}/messages`, { threadId: b.threadId, text, sendId: randomUUID() }, timeoutMs);

/** Does a fresh message run to a reply within 20 s? */
async function newMessageRuns(b: { id: string; threadId: string }, tag: string) {
  const before = (await view(b)).botReplies;
  const r = await send(b, `after ${tag}`);
  const ran = await waitFor(async () => (await view(b)).botReplies > before && !(await bot(b.id))?.busy, 20_000, 500);
  return { status: r.status, ran };
}

async function startHeld(b: { id: string; threadId: string }) {
  const before = new Set(fakeCliPids());
  const r = await send(b, `long job ${HOLD}`);
  const up = await waitFor(async () => (await bot(b.id))?.busy === true && fakeCliPids().some(p => !before.has(p)), 20_000);
  return { status: r.status, up };
}

/** One try: the scenario's actions with the second writer holding the lock for lockMs. Returns the outcome. */
let currentModel: { instanceId: string; model: string };
let room: { id: string; threadId: string; member: { id: string; threadId: string }; other: { id: string; threadId: string } } | undefined;
async function roomView(r: { threadId: string; member: { id: string } }) {
  const msgs = ((await call("GET", `/api/threads/${r.threadId}/messages?limit=100`)).body?.messages ?? []) as any[];
  return { memberBusy: (await bot(r.member.id))?.busy === true, replies: msgs.filter(m => m.role === "bot" && /Fixture turn finished|fake|reply/i.test(String(m.text ?? ""))).length,
    lines: msgs.map(m => `${m.role}:${m.kind ?? ""}:${lineText(m).replace(/\s+/g, " ").slice(0, 70)}`).slice(-6), db: dbRows(r.threadId) };
}
async function tryOnce(b: { id: string; threadId: string }, lockMs: number, i: number) {
  const ev: Record<string, unknown> = {};
  if (scenario === "finish" || scenario === "finishq") {
    ev.start = await startHeld(b);
    if (scenario === "finishq") ev.queued = (await send(b, "queued second message")).status;
    await sleep(300);
    const release = holdWriteLock();
    finishHeldTurns();
    await sleep(lockMs);
    ev.heldMs = release();
  } else if (scenario === "send") {
    // the send arrives while the writer holds the lock (offset varies so admission, dispatch and setup each meet it)
    const offset = [0, 150, 400, 900][i % 4];
    const release = holdWriteLock();
    await sleep(offset);
    const pending = send(b, `quick question ${i}`);
    await sleep(Math.max(0, lockMs - offset));
    ev.heldMs = release();
    ev.send = await pending.then(r => ({ status: r.status, ms: r.ms, body: typeof r.body === "object" ? r.body.error ?? r.body.code ?? "ok" : r.body }));
  } else if (scenario === "sendafter") {
    // the lock arrives just after the send: the turn's own setup and dispatch writes meet it
    const offset = [0, 30, 80, 200][i % 4];
    const pending = send(b, `quick question ${i}`);
    await sleep(offset);
    const release = holdWriteLock();
    await sleep(lockMs);
    ev.heldMs = release();
    ev.send = await pending.then(r => ({ status: r.status, ms: r.ms }));
  } else if (scenario === "stop" || scenario === "stopall" || scenario === "typed" || scenario === "stoprun") {
    ev.start = await startHeld(b);
    // stoprun: wait until the attempt reads running, so the Stop meets the lock after dispatch, not during it
    if (scenario === "stoprun") ev.running = await waitFor(async () => JSON.stringify(dbRows(b.threadId)).includes("running:"), 15_000);
    ev.phaseAtLock = dbRows(b.threadId);
    await sleep(300);
    const release = holdWriteLock();
    const stop = scenario === "stop" || scenario === "stoprun" ? call("POST", `/api/bots/${b.id}/interrupt`, { threadId: b.threadId })
      : scenario === "stopall" ? call("POST", `/api/bots/${b.id}/interrupt`, { all: true })
      : send(b, "stop");
    await sleep(lockMs);
    ev.heldMs = release();
    const r = await stop; ev.stop = { status: r.status, ms: r.ms, body: typeof r.body === "object" ? JSON.stringify(r.body).slice(0, 120) : String(r.body).slice(0, 120) };
  } else if (scenario === "room") {
    // item 2: a room send pinned to one member; the member's finish meets the lock
    const other = await newBot(currentModel);
    const made = await call("POST", "/api/groups", { name: `room ${i}`, memberIds: [b.id, other.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: other.id } } });
    const group = made.body?.group ?? made.body;
    room = { id: group.id, threadId: group.threadId, member: b, other };
    ev.room = { status: made.status, id: group.id };
    const before = new Set(fakeCliPids());
    const pinned = await call("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text: `room job ${HOLD}`, responderId: b.id, sendId: randomUUID(), mode: "chat" });
    ev.pinned = { status: pinned.status, body: JSON.stringify(pinned.body).slice(0, 200) };
    ev.up = await waitFor(async () => fakeCliPids().some(p => !before.has(p)), 20_000);
    await sleep(300);
    const release = holdWriteLock();
    finishHeldTurns();
    await sleep(lockMs);
    ev.heldMs = release();
    ev.healMs = await healAfterUnlock(unlockAt, async () => { const v = await roomView(room!); return !v.memberBusy && rowsSettled(v.db); });
    ev.settleRoom = ev.healMs !== null;
    ev.roomAfterUnlock = await roomView(room);
    const replies = ev.roomAfterUnlock.replies;
    ev.laterRoomSend = (await call("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text: `room follow up ${i}`, responderId: b.id, sendId: randomUUID(), mode: "chat" })).status;
    ev.laterRoomRan = await waitFor(async () => (await roomView(room!)).replies > replies + 0 && (await roomView(room!)).lines.some(l => l.includes("follow up")) && (await roomView(room!)).replies >= replies + 1, 25_000, 500);
    ev.roomAfterLater = await roomView(room);
    if (!ev.laterRoomRan && fixture.child.exitCode === null) {
      const stop = await call("POST", `/api/groups/${room.id}/interrupt`, { threadId: room.threadId });
      ev.roomStop = { status: stop.status, body: JSON.stringify(stop.body).slice(0, 120) };
      await sleep(5000);
      const replies2 = (await roomView(room)).replies;
      ev.roomSendAfterStop = (await call("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, text: `room after stop ${i}`, responderId: b.id, sendId: randomUUID(), mode: "chat" })).status;
      ev.roomRanAfterStop = await waitFor(async () => (await roomView(room!)).replies > replies2, 25_000, 500);
      ev.roomAfterStop = await roomView(room);
    }
    return ev;
  } else if (scenario === "close") {
    // Astra 4: a send meets the lock, the owner presses Stop, and Murage closes (restart) while that Stop is in flight
    const release = holdWriteLock();
    const pending = send(b, `quick question ${i}`);
    await sleep([200, 500, 900, 1400][i % 4]);
    const stop = call("POST", `/api/bots/${b.id}/interrupt`, { threadId: b.threadId });
    await sleep(150);
    const restarting = fixture.restart().then(() => "ok", (error: Error) => `failed: ${error.message}`);
    await sleep(lockMs);
    ev.heldMs = release();
    ev.restart = await restarting;
    const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
    headers["x-murage-surface-secret"] = proof.secret;
    ev.send = (await pending).status;
    const r = await stop; ev.stop = { status: r.status, body: typeof r.body === "object" ? JSON.stringify(r.body).slice(0, 120) : String(r.body).slice(0, 120) };
  } else if (scenario === "closestop" || scenario === "closestopfull") {
    // closestopfull: the lock is held the full lockMs, across the close AND the next boot
    // MAIN :14803 "close then Stop": a turn is working, the writer holds the lock, Murage closes, and the owner's Stop arrives while it closes.
    // The lock spans the close only (released at lockMs or when the old process has exited, whichever is first), so the next boot is not the one under test.
    ev.start = await startHeld(b);
    const release = holdWriteLock();
    const old = fixture.child;
    const gone = new Promise(r => { if (old.exitCode !== null || old.signalCode !== null) r(0); else old.once("exit", r); });
    const restarting = fixture.restart().then(() => "ok", (error: Error) => `failed: ${error.message}`);
    await sleep(150);
    const stop = call("POST", `/api/bots/${b.id}/interrupt`, { threadId: b.threadId });
    await (scenario === "closestopfull" ? sleep(lockMs) : Promise.race([gone, sleep(lockMs)]));
    ev.heldMs = release();
    ev.restart = await restarting;
    if (fixture.child.exitCode === null) headers["x-murage-surface-secret"] = ((await (await fetch(fixture.info.url + "/api/desktop-secret")).json()) as { secret: string }).secret;
    const r = await stop; ev.stop = { status: r.status, body: typeof r.body === "object" ? JSON.stringify(r.body).slice(0, 120) : String(r.body).slice(0, 120) };
  } else if (scenario === "dispatchfail") {
    // MAIN :14803 "dispatch failure": the engine launch fails (fake CLI dies before reading its prompt, FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS)
    // while the writer holds the lock; launches fail until the lock is released, then they work again.
    // the lock lands the moment the failing launch is counted (the fake CLI bumps FAIL_STATE, then dies), so the launch failure's own writes meet it;
    // phaseAtLock shows whether the attempt was still unsettled when the lock was taken
    writeFileSync(FAIL_STATE, "0");
    const pending = send(b, `quick question ${i}`);
    const launchedAt = Date.now();
    while (Number(readFileSync(FAIL_STATE, "utf8") || 0) < 1 && Date.now() - launchedAt < 20_000) await sleep(2);
    const release = holdWriteLock();
    ev.failedLaunchesUnderLock = Number(readFileSync(FAIL_STATE, "utf8"));
    ev.phaseAtLock = dbRows(b.threadId);
    await sleep(lockMs);
    ev.heldMs = release();
    ev.send = await pending.then(r => ({ status: r.status, ms: r.ms, body: typeof r.body === "object" ? r.body.error ?? r.body.code ?? "ok" : r.body }));
    ev.failedLaunches = Number(readFileSync(FAIL_STATE, "utf8"));
    writeFileSync(FAIL_STATE, "999999");
  } else if (scenario === "bootlock") {
    // q1025-lockrepro: Murage starts while a second writer holds the lock (lockMs 0 = control, no second writer)
    const release = holdWriteLock();
    const restarting = fixture.restart().then(() => "ok", (error: Error) => `failed: ${error.message}`);
    await sleep(lockMs);
    ev.heldMs = release();
    ev.restart = await restarting;
    ev.bootAlive = fixture.child.exitCode === null && fixture.child.signalCode === null;
    if (ev.bootAlive) headers["x-murage-surface-secret"] = ((await (await fetch(fixture.info.url + "/api/desktop-secret")).json()) as { secret: string }).secret;
    return ev;
  } else if (scenario === "vacuum") {
    // MAIN :14848: a send (odd tries: and a Stop) arrive while the owner reclaim's one VACUUM runs inside the server. Here lockMs is MB of filler.
    // The file is made what every file from before 1.0.1 is (auto_vacuum NONE, so the reclaim's last step is the one VACUUM, root-set-reclaim.ts
    // nextStep), then the server is started and left alone: its own idle sweep (owner idle 10 min, no live turn) starts the rewrite. No lock is held
    // by the probe; the only long writer is the server's VACUUM worker. The start and end are its own log lines (database.ts invariant 5).
    await fixture.stop();
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    try {
      db.exec("PRAGMA wal_checkpoint(TRUNCATE); DROP TABLE IF EXISTS fixture_filler; CREATE TABLE fixture_filler(x BLOB)");
      const add = db.prepare("INSERT INTO fixture_filler(x) SELECT randomblob(4096) FROM (WITH RECURSIVE c(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM c WHERE i<256) SELECT i FROM c)");
      for (let mb = 0; mb < lockMs; mb++) { if (mb % 64 === 0) db.exec("BEGIN"); add.run(); if (mb % 64 === 63 || mb === lockMs - 1) db.exec("COMMIT"); }
      db.exec("PRAGMA auto_vacuum=NONE"); db.exec("VACUUM"); db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      ev.autoVacuum = (db.prepare("PRAGMA auto_vacuum").get() as any).auto_vacuum;
      ev.fileMb = Math.round(Number((db.prepare("PRAGMA page_count").get() as any).page_count) * Number((db.prepare("PRAGMA page_size").get() as any).page_size) / 1048576);
    } finally { db.close(); }
    await fixture.restart();
    const bootAt = Date.now();
    headers["x-murage-surface-secret"] = ((await (await fetch(fixture.info.url + "/api/desktop-secret")).json()) as { secret: string }).secret;
    const serverLog = () => { try { return readFileSync(fixture.info.logPath, "utf8"); } catch { return ""; } };
    const START = "[memory] handing back space: rewriting the file", END = /\[memory\] handing back space: (rewrote the file in (\d+) ms|.*the next idle pass carries on)/;
    // no request at all while waiting (any owner request resets the idle clock): the server log is read from the file
    ev.vacuumStarted = await waitFor(async () => serverLog().includes(START) || fixture.child.exitCode !== null, 16 * 60_000, 100) && serverLog().includes(START);
    ev.vacuumStartAfterBootS = Math.round((Date.now() - bootAt) / 1000);
    if (!ev.vacuumStarted) { ev.storage = (await call("GET", "/api/memory/storage")).body; unlockAt = Date.now(); return ev; }
    const sentAt = Date.now();
    // the server keeps an owner send in line up to OWNER_SEND_QUEUE_MS (30 s) and may answer later than that: the probe waits 120 s so it reads the server's answer, not its own timeout
    const pending = send(b, `quick question ${i}`, 120_000);
    let stop: ReturnType<typeof call> | undefined;
    if (i % 2 === 1) { await sleep(300); ev.stopAtMs = Date.now() - sentAt; stop = call("POST", `/api/bots/${b.id}/interrupt`, { threadId: b.threadId }, 120_000); }
    const r = await pending; ev.send = { status: r.status, ms: r.ms, body: typeof r.body === "object" ? JSON.stringify(r.body).slice(0, 120) : String(r.body).slice(0, 120) };
    if (stop) { const s = await stop; ev.stop = { status: s.status, ms: s.ms, body: typeof s.body === "object" ? JSON.stringify(s.body).slice(0, 120) : String(s.body).slice(0, 120) }; }
    ev.busyDuringVacuum = (await bot(b.id))?.busy === true;
    await waitFor(async () => END.test(serverLog()) || fixture.child.exitCode !== null, 10 * 60_000, 100);
    unlockAt = Date.now();
    const end = serverLog().match(END);
    ev.vacuumEnd = end ? end[0].slice(0, 160) : "none";
    ev.vacuumMs = end?.[2] ? Number(end[2]) : null;
    ev.sendInsideVacuumMs = unlockAt - sentAt; // the send (and Stop) arrived this long before the rewrite ended
    ev.autoVacuumAfter = (() => { const ro = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true }); try { return (ro.prepare("PRAGMA auto_vacuum").get() as any).auto_vacuum; } finally { ro.close(); } })();
  } else if (scenario === "markdisp") {
    // MAIN :14926 / ASTRA :14929 + :14978: the send's own markDispatched (send-store.ts:864 via index.ts runIt) meets a write lock held for lockMs
    // (15000/60000 = the idle-sweep VACUUM holds). An outside process cannot land between the row's insert and markDispatched (a microtask apart),
    // so the server's real SendStore.markDispatched is wrapped (MARKDISP_HOOK, send-store.ts load hook): when armed, a second real connection takes
    // BEGIN IMMEDIATE on messages.db, then the ORIGINAL markDispatched runs against that held lock; the holder commits lockMs later.
    const dir = fixture.info.dataDir;
    for (const f of ["markdisp-locked", "markdisp-threw", "markdisp-unlocked"]) rmSync(join(dir, f), { force: true });
    writeFileSync(join(dir, "markdisp-arm"), String(lockMs));
    const pending = send(b, `quick question ${i}`, 120_000);
    const unlocked = await waitFor(async () => existsSync(join(dir, "markdisp-unlocked")), lockMs + 30_000, 100);
    const lockedAt = existsSync(join(dir, "markdisp-locked")) ? Number(readFileSync(join(dir, "markdisp-locked"), "utf8")) : NaN;
    unlockAt = unlocked ? Number(readFileSync(join(dir, "markdisp-unlocked"), "utf8")) : Date.now();
    ev.heldMs = unlockAt - lockedAt;
    ev.markDispatchedThrew = existsSync(join(dir, "markdisp-threw")) ? readFileSync(join(dir, "markdisp-threw"), "utf8").slice(0, 120) : "no";
    // the witness precondition: the real markDispatched ran while the lock was held and failed on it
    ev.markDispatchedUnderLock = unlocked && Number.isFinite(lockedAt) && /database is locked/.test(String(ev.markDispatchedThrew));
    rmSync(join(dir, "markdisp-arm"), { force: true });
    const r = await pending; ev.send = { status: r.status, ms: r.ms, body: typeof r.body === "object" ? JSON.stringify(r.body).slice(0, 120) : String(r.body).slice(0, 120) };
    ev.rowsAtRelease = dbRows(b.threadId);
  } else if (scenario === "sendstop") {
    // a send meets the lock, and the owner presses Stop while it is still starting (Fable 1: Stop during dispatch)
    const release = holdWriteLock();
    const pending = send(b, `quick question ${i}`);
    await sleep([100, 400, 800, 1500][i % 4]);
    const stop = call("POST", `/api/bots/${b.id}/interrupt`, { threadId: b.threadId });
    await sleep(lockMs);
    ev.heldMs = release();
    ev.send = (await pending).status;
    const r = await stop; ev.stop = { status: r.status, ms: r.ms, body: typeof r.body === "object" ? JSON.stringify(r.body).slice(0, 120) : String(r.body).slice(0, 120) };
  }
  // the lock is gone: give every in-process retry and the stranded backstop 60 s from the unlock to settle the try (MAIN-RULING :14837)
  ev.healMs = await healAfterUnlock(unlockAt, async () => { const v = await view(b); return !v.busy && rowsSettled(v.db); });
  ev.settle = ev.healMs !== null;
  ev.afterUnlock = await view(b);
  if (ev.settle && (ev.send as any)?.status === 202 && (ev.afterUnlock as any).botReplies === 0 && !(ev.afterUnlock as any).lines.some((l: string) => /error|couldn|refus|stopp/i.test(l))) ev.dropped = true;
  // q1025-lockrepro (Astra precheck r3): every try sends a fresh message, also when the bot looks idle; an idle-looking bot whose send stays started is stuck
  {
    ev.newMessage = await newMessageRuns(b, `m${i}`);
    ev.afterNewMessage = await view(b);
  }
  if (ev.afterNewMessage && ((ev.afterNewMessage as any).busy || !(ev.newMessage as any).ran)) {
    const r = await call("POST", `/api/bots/${b.id}/interrupt`, { threadId: b.threadId });
    ev.laterStop = { status: r.status, body: typeof r.body === "object" ? JSON.stringify(r.body).slice(0, 120) : String(r.body).slice(0, 120) };
    ev.laterStopFrees = await waitFor(async () => !(await bot(b.id))?.busy, 10_000, 500);
    ev.newMessageAfterStop = await newMessageRuns(b, `s${i}`);
    ev.afterStop = await view(b);
  }
  if ((await view(b)).busy && fakeCliPids().length) {
    // the engine's own work ends (the held fake turn finishes): does that release the bot?
    finishHeldTurns();
    ev.engineFinishFrees = await waitFor(async () => !(await bot(b.id))?.busy, 15_000, 500);
    ev.afterEngineFinish = await view(b);
  }
  return ev;
}

// markdisp: wraps the server's real SendStore.markDispatched. Armed by <dataDir>/markdisp-arm (holding lockMs, one shot): a second real connection
// takes BEGIN IMMEDIATE on messages.db, the original markDispatched runs against it (and fails with 'database is locked' after the store's own
// busy wait), and the holder commits lockMs after it took the lock. Times go to markdisp-locked / -unlocked, the original's error to -threw.
const MARKDISP_HOOK = `
const { registerHooks: registerMarkdispHooks } = await import('node:module');
const markdispPatch = \`
;{const __fs=process.getBuiltinModule('node:fs');const __dir=process.env.MURAGE_DATA_DIR+'/';
const __md=SendStore.prototype.markDispatched;
SendStore.prototype.markDispatched=function(...args){
  if(!__fs.existsSync(__dir+'markdisp-arm'))return __md.apply(this,args);
  const lockMs=Number(__fs.readFileSync(__dir+'markdisp-arm','utf8'));__fs.rmSync(__dir+'markdisp-arm',{force:true});
  const {DatabaseSync}=process.getBuiltinModule('node:sqlite');const h=new DatabaseSync(__dir+'messages.db');
  h.exec('PRAGMA busy_timeout=20000');h.exec('BEGIN IMMEDIATE');const at=Date.now();__fs.writeFileSync(__dir+'markdisp-locked',String(at));
  setTimeout(()=>{h.exec('COMMIT');h.close();__fs.writeFileSync(__dir+'markdisp-unlocked',String(Date.now()));},Math.max(0,lockMs-(Date.now()-at)));
  try{return __md.apply(this,args);}catch(e){__fs.writeFileSync(__dir+'markdisp-threw',String(e&&e.message||e));throw e;}
};}
\`;
registerMarkdispHooks({ load(url, context, nextLoad) {
  const loaded = nextLoad(url, context);
  if (!url.endsWith('/server/send-store.ts')) return loaded;
  return { ...loaded, source: String(loaded.source) + markdispPatch };
}});
`;

async function main() {
  writeFileSync(FAIL_STATE, "999999");
  fixture = await launchVerificationServer(process.env, undefined, { portRange: { from: 46000, span: 400 },
    ...(scenario === "dispatchfail" ? { env: { FAKE_CLAUDE_PRE_ACCEPT_TRANSIENTS: "999999", FAKE_CLAUDE_STATE: FAIL_STATE } as Record<string, string> } : {}),
    ...(scenario === "markdisp" ? { instrumentationSource: MARKDISP_HOOK } : {}) });
  const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  const instance = (await call("GET", "/api/instances")).body.instances[0];
  const first = instance.models?.options?.[0];
  const model = { instanceId: instance.instanceId, model: instance.models?.default || (typeof first === "string" ? first : first?.id || "default") };
  currentModel = model;
  log({ boot: true, scenario, instance: instance.instanceId, ms: Date.now() - t0 });
  // control: an ordinary turn with no lock replies
  const control = await newBot(model);
  log({ control: await newMessageRuns(control, "control") });
  let crashes = 0;
  const dropped: string[] = [];
  const roomStuck: { room: NonNullable<typeof room>; key: string }[] = [];
  const stuck: { bot: { id: string; threadId: string }; key: string }[] = [];
  for (const lockMs of LOCKS) for (let i = 0; i < TRIES; i++) {
    currentLock = lockMs;
    const b = await newBot(model);
    const started = Date.now();
    let ev: Record<string, unknown>;
    try { ev = await tryOnce(b, lockMs, i); } catch (error) { ev = { error: String((error as Error).stack ?? error) }; }
    if (fixture.child.exitCode !== null || fixture.child.signalCode !== null) {
      // the server process itself died during the try: record it, keep its log, start it again on the same profile
      ev.serverCrashed = { exitCode: fixture.child.exitCode, signal: fixture.child.signalCode, logTail: (() => { const lines = readFileSync(fixture.info.logPath, "utf8").split("\n"); const at = lines.findIndex(l => l.startsWith("Error: database is locked")); return at >= 0 ? lines.slice(at, at + 6).map(l => l.trim()) : lines.filter(l => /unhandled|exit/.test(l)).slice(-4); })() };
      crashes++;
      await fixture.restart();
      headers["x-murage-surface-secret"] = ((await (await fetch(fixture.info.url + "/api/desktop-secret")).json()) as { secret: string }).secret;
      ev.afterCrashRestart = scenario === "room" && room ? await roomView(room) : await view(b);
    }
    if (scenario === "room") {
      const isStuck = !ev.laterRoomRan;
      if (isStuck && room) roomStuck.push({ room, key: `${lockMs}/${i}` });
      if (ev.dropped) dropped.push(`${lockMs}/${i}`);
    log({ scenario, lockMs, i, stuck: isStuck, ms: Date.now() - started, ...ev });
      continue;
    }
    const final = await view(b);
    const finalOpen = scenario === "markdisp" && "sends" in final.db ? final.db.sends?.filter(status => /^(sending|queued|dispatched|started)/.test(status)).length ?? 0 : 0;
    const isStuck = final.busy || finalOpen > 0 || (ev.newMessage !== undefined && !(ev.newMessage as any).ran && !(ev.newMessageAfterStop as any)?.ran);
    if (isStuck) stuck.push({ bot: b, key: `${lockMs}/${i}` });
    if (ev.dropped) dropped.push(`${lockMs}/${i}`);
    log({ scenario, lockMs, i, stuck: isStuck, finalBusy: final.busy, finalOpen, ms: Date.now() - started, ...ev });
  }
  // a server restart: does it release the stuck ones?
  if (stuck.length || roomStuck.length) {
    await fixture.restart();
    const proof2 = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
    headers["x-murage-surface-secret"] = proof2.secret;
    for (const s of stuck) {
      const freed = await waitFor(async () => !(await bot(s.bot.id))?.busy, 30_000, 500);
      const after = await view(s.bot);
      const msg = !freed ? { ran: false, skipped: "busy" } : await newMessageRuns(s.bot, `r${s.key}`);
      log({ restart: s.key, afterRestart: after, newMessage: msg, final: await view(s.bot) });
    }
    for (const s of roomStuck) {
      const after = await roomView(s.room);
      const r = await call("POST", `/api/groups/${s.room.id}/messages`, { threadId: s.room.threadId, text: `room after restart ${s.key}`, responderId: s.room.member.id, sendId: randomUUID(), mode: "chat" });
      const ran = await waitFor(async () => (await roomView(s.room)).replies > after.replies, 25_000, 500);
      log({ restartRoom: s.key, afterRestart: after, send: r.status, ran, final: await roomView(s.room) });
    }
  }
  log({ summary: { scenario, locks: LOCKS, tries: TRIES * LOCKS.length, stuck: [...stuck.map(s => s.key), ...roomStuck.map(s => s.key)], crashes, dropped }, logPath: fixture.info.logPath });
  try { writeFileSync(join(process.cwd(), `.probe-server-${scenario}.log`), readFileSync(fixture.info.logPath)); } catch { /* none */ }
  await fixture.close();
}
main().then(() => process.exit(0), async (error) => {
  log({ fatal: String((error as Error).stack ?? error) });
  try { const dir = "/tmp/murage-verification-evidence"; for (const f of readdirSync(dir)) process.stdout.write(`--- ${f}\n${readFileSync(join(dir, f), "utf8").slice(-4000)}\n`); } catch { /* none */ } try { await fixture?.close(); } catch { /* closing */ } process.exit(1); });
