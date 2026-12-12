// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Owners: q1026-delegfail (this witness and the room-member C08 fix in index.ts startRoomRequestTurn); the verification server =
// scripts/control-murage.ts owners; the queued-row harness = cancel-tree-104-setup-row-api.test.ts owners; MAIN rules. C08 (MAIN-RULING
// 2026-12-10 :20907): a queued member turn whose setup throws before any of the member turn's own writers (a staged bot, a thread that could not
// be prepared) closed its request with "Murage could not set up its turn. Its conversation has the details" and wrote nothing anywhere. The room
// dispatcher starts the queued turn (startMemberTurn -> startRoomRequestTurn -> runGroupMemberTurn); when its setup throws, the room (the asking
// chat and the bot's conversation in a room) carries the reason with the request's Diagnostic ID, and the request keeps the same words.
// Base 64f4957e4c: the catch only retried a held continuation; the request closed with the generic ending: no row with the reason, no diagnostic.
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { DRAFT_ONLY_ENGINE_LINE } from "./draft-only.ts";
import { outboundWords, statusFromStored } from "./murage-status.ts";
import { insertRoomRequest, type RoomRequestLineage } from "./room-requests.ts";

const ARM = "c08-member-prepare-refuse";
const REASON = "fixture member setup refused: the room thread could not be prepared";
// A refusal quoting a private key cut before its closing line (the scrubber masks only whole blocks): neither room sink may store its body.
const KEY_BODY = "FIXTUREMEMBERKEYBODY".repeat(40);
const UNCLOSED = "fixture member setup refused while reading the engine key\n-----BEGIN PRIVATE " + "KEY-----\n" + KEY_BODY;
const href = (file: string) => JSON.stringify(pathToFileURL(join(process.cwd(), file)).href);

describe.skipIf(process.platform === "win32")("C08 room member: a queued member turn whose setup throws shows the reason and Diagnostic ID in the room", () => {
  let fixture!: VerificationServer;
  let headers: Record<string, string> = {};
  const at = (name: string) => join(fixture.info.dataDir, name);
  const ok = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    const json = await response.json().catch(() => null) as any;
    if (response.status < 200 || response.status > 299) throw new Error(`${method} ${path} answered ${response.status}: ${JSON.stringify(json).slice(0, 300)}`);
    return json;
  };
  const withDb = <T,>(run: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
    try { db.exec("PRAGMA busy_timeout=10000"); return run(db); } finally { db.close(); }
  };
  const lineage = (threadId: string): RoomRequestLineage => ({ rootThreadId: threadId, origin: "desktop", audienceFingerprint: "owner", notOwnerAudience: false, unattended: false });
  /** The owner's line waiting on its member (the room's root, waiting_bot), optionally with the member's queued room turn under it. */
  const tree = (room: { id: string; threadId: string }, botId: string, queued: boolean) => withDb(db => {
    const tag = Math.random().toString(36).slice(2);
    const root = insertRoomRequest(db, { groupId: room.id, verb: "owner_send", fromKind: "owner", admissionKey: `owner_send:${room.id}:t-${tag}`, lineage: lineage(room.threadId),
      targetThreadId: room.threadId, payloadText: "please look at this", now: Date.now() }).request;
    db.prepare("UPDATE room_requests SET state='waiting_bot' WHERE id=?").run(root.id);
    const turn = queued ? insertRoomRequest(db, { groupId: room.id, verb: "room_turn", fromKind: "owner", toBotId: botId, targetThreadId: room.threadId, parentId: root.id,
      admissionKey: `room_turn:t-${tag}:${botId}`, payloadText: "please look at this", priority: "coordinator", state: "queued", now: Date.now() }).request : undefined;
    return { rootId: root.id, turnId: turn?.id };
  });
  const state = (id: string) => withDb(db => (db.prepare("SELECT state FROM room_requests WHERE id=?").get(id) as { state: string } | undefined)?.state);

  beforeAll(async () => {
    fixture = await launchVerificationServer(process.env, undefined, {
      portRange: { from: 46_000, span: 900 },
      // the refusal: while the control file names the room thread, the member turn's own prepareThread (and only there) throws a plain error once,
      // as any setup refusal before the member turn's writers would (a staged bot throws the same way); the dispatcher's checks are untouched
      instrumentationSource: `
      const fs=await import('node:fs'); const path=await import('node:path');
      const {BUILT_IN_DRIVERS}=await import(${href("server/drivers/builtIn.ts")});
      const {makeLateTerminalDriver}=await import(${href("server/testing/fake-late-terminal-driver.ts")});
      const {Store}=await import(${href("server/store.ts")});
      const dir=process.env.MURAGE_DATA_DIR; const at=name=>path.join(dir,name);
      BUILT_IN_DRIVERS.push(makeLateTerminalDriver());
      const prepare=Store.prototype.prepareThread;
      Store.prototype.prepareThread=async function(threadId){
        const arm=at(${JSON.stringify(ARM)});
        const want=fs.existsSync(arm)?JSON.parse(fs.readFileSync(arm,'utf8')):null;
        if(want&&want.threadId===threadId&&want.after&&/runGroupMemberTurn/.test(new Error().stack??'')){fs.rmSync(arm,{force:true});const done=await prepare.call(this,threadId);fs.writeFileSync(want.hold+'.held','');while(fs.existsSync(want.hold))await new Promise(r=>setTimeout(r,50));return done;}
        if(want&&want.threadId===threadId&&/runGroupMemberTurn/.test(new Error().stack??'')){fs.rmSync(arm,{force:true});while(want.hold&&fs.existsSync(want.hold))await new Promise(r=>setTimeout(r,50));if(want.hold)fs.writeFileSync(want.hold+'.thrown','');throw new Error(want.reason);}
        return prepare.call(this,threadId);
      };
      // C08-deleted: the owner's task DELETE is held inside its own awaited log collection (after its idle check, before its commit)
      const {ConversationDeletions}=await import(${href("server/conversation-deletion.ts")});
      const collect=ConversationDeletions.prototype.collectLogSessions;
      ConversationDeletions.prototype.collectLogSessions=async function(ids,...rest){
        const found=await collect.call(this,ids,...rest); const hold=at('delete-hold');
        if(fs.existsSync(hold)&&ids.includes(fs.readFileSync(hold,'utf8'))){fs.writeFileSync(hold+'.held','');while(fs.existsSync(hold))await new Promise(r=>setTimeout(r,50));}
        return found;
      };
      const file=at('config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.late={driver:'fakeLateTerminal',environment:{FAKE_LATE_DUMP:at('dump'),FAKE_LATE_SESSION_GATE:at('session-gate')}};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    writeFileSync(at("session-gate"), "");
  }, 90000);
  afterAll(async () => { await fixture?.close(); });

  /** A queued member turn in a fresh room whose setup throws `reason`; resolves once the request closed failed. */
  const refusedMember = async (tag: string, reason: string) => {
    const bot = (await ok("POST", "/api/bots", { name: `Member ${tag}`, modelSelection: { instanceId: "late", model: "late-1" } })).bot as { id: string };
    await ok("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    const room = (await ok("POST", "/api/groups", { name: `Member room ${tag}`, memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group as { id: string; threadId: string };
    const queued = tree(room, bot.id, true);
    writeFileSync(at(ARM), JSON.stringify({ threadId: room.threadId, reason }));
    // wake the room dispatcher the way the owner does: cancelling a spare waiting root pumps it
    const spare = tree(room, bot.id, false);
    await ok("POST", `/api/groups/${room.id}/requests/${spare.rootId}/cancel`);
    // the refusal fired inside the member turn's setup (the control file is consumed only there) and the request closed failed
    await expect.poll(() => existsSync(at(ARM)), { timeout: 30000, interval: 100 }).toBe(false);
    await expect.poll(() => state(queued.turnId!), { timeout: 30000, interval: 200 }).toBe("failed");

    return { room, queued };
  };

  it("C08-member the room carries the setup refusal's reason under the request's Diagnostic ID, and the request keeps it as its diagnostic", async () => {
    const { room, queued } = await refusedMember("01", REASON);
    // the behaviour: the room shows the reason with the request's Diagnostic ID (base: no such row anywhere)
    const rows = (await ok("GET", `/api/threads/${room.threadId}/messages?limit=200`)).messages as any[];
    const details = rows.filter((m) => m.kind === "activity").map((m) => String(m.tool?.errorDetails ?? ""));
    expect(details.find((text) => text.includes(REASON)), "the room carries the refusal's reason").toBe(`${REASON}\n\nDiagnostic ID: ${queued.turnId}`);
    // the owner's views read the same words from the request (base: null)
    const kept = withDb(db => (db.prepare("SELECT diagnostic FROM room_request_status WHERE request_id=?").get(queued.turnId!) as { diagnostic: string | null } | undefined)?.diagnostic ?? null);
    expect(kept, "the request keeps the refusal as its diagnostic").toBe(REASON);
  }, 120000);

  // What both room sinks STORE (the room row and the request diagnostic), read from messages.db: the display may mask a row whole on its own.
  it("C08-member-unclosed a setup refusal quoting a cut private key stores none of its body in the room or the request, and still names the refusal", async () => {
    const { queued } = await refusedMember("02", UNCLOSED);
    const stored = withDb(db => db.prepare("SELECT SUM(json LIKE '%FIXTUREMEMBERKEYBODY%') AS n, SUM(json LIKE '%fixture member setup refused while reading the engine key%' AND json LIKE ?) AS kept FROM messages").get(`%Diagnostic ID: ${queued.turnId}%`) as { n: number | null; kept: number | null });
    const kept = withDb(db => (db.prepare("SELECT diagnostic FROM room_request_status WHERE request_id=?").get(queued.turnId!) as { diagnostic: string | null } | undefined)?.diagnostic ?? "");
    expect(stored.n ?? 0, "no stored room row holds the key's body").toBe(0);
    expect(kept, "the request diagnostic holds none of the key's body").not.toContain("FIXTUREMEMBERKEYBODY");
    expect({ room: stored.kept ?? 0, diagnostic: kept.startsWith("fixture member setup refused while reading the engine key") }, "the refusal's own words are still stored, in the room with its Diagnostic ID and as the request diagnostic").toEqual({ room: 1, diagnostic: true });
  }, 120000);

  // r10 (NEXT 1a, the r9 guard): a row the owner cancelled while its setup awaited (CANCEL-TREE R1) ends cancelled, and the setup that then throws
  // writes no refusal row and no diagnostic: the cancel is its one end. Declared pre-fix sha: c66c01d557 (r9 before the guard), where the catch wrote it.
  it("C08-member-cancelled a setup that throws after the owner cancelled its request writes no refusal row and no diagnostic", async () => {
    const CANCELLED = "fixture member setup refused after its request was cancelled";
    const bot = (await ok("POST", "/api/bots", { name: "Member 04", modelSelection: { instanceId: "late", model: "late-1" } })).bot as { id: string };
    await ok("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    const room = (await ok("POST", "/api/groups", { name: "Member room 04", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group as { id: string; threadId: string };
    const queued = tree(room, bot.id, true);
    const hold = at("member-hold");
    writeFileSync(hold, "");
    writeFileSync(at(ARM), JSON.stringify({ threadId: room.threadId, reason: CANCELLED, hold }));
    const spare = tree(room, bot.id, false);
    await ok("POST", `/api/groups/${room.id}/requests/${spare.rootId}/cancel`);
    // the member turn is inside its own prepareThread, held there
    await expect.poll(() => existsSync(at(ARM)), { timeout: 30000, interval: 100 }).toBe(false);
    await ok("POST", `/api/groups/${room.id}/requests/${queued.rootId}/cancel`);
    await expect.poll(() => state(queued.turnId!), { timeout: 30000, interval: 200 }).toBe("cancelled");
    rmSync(hold, { force: true });
    // the setup threw after the cancel (the control file says so), and the dispatcher's catch ran on it
    await expect.poll(() => existsSync(`${hold}.thrown`), { timeout: 30000, interval: 100 }).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const written = withDb(db => (db.prepare("SELECT COUNT(*) AS n FROM messages WHERE json LIKE ?").get(`%${CANCELLED}%`) as { n: number }).n);
    const kept = withDb(db => (db.prepare("SELECT diagnostic FROM room_request_status WHERE request_id=?").get(queued.turnId!) as { diagnostic: string | null } | undefined)?.diagnostic ?? null);
    expect({ written, kept, state: state(queued.turnId!) }, "a cancelled request's late setup throw writes nothing").toEqual({ written: 0, kept: null, state: "cancelled" });
  }, 120000);

  // r13 C08 (MAIN-RULING :21656, ASTRA :21417 :21509 :21613): the owner deletes a task while a queued member turn of it awaits its setup. The task
  // DELETE checks the room idle, then awaits its log collection before it commits (index.ts task DELETE route); the member turn admitted in that
  // window resumes after its prepareThread to find its task gone (runGroupMemberTurnDispatch ownsThread) and returned false with nothing kept: the
  // request ended "Delegated turn could not start: Murage could not set up its turn. Its conversation has the details" about a conversation that
  // is gone. It ends with the words a hand-off whose conversation was deleted already reads, and nothing is written to the deleted thread.
  // Entry points: POST /api/groups/:id/tasks, DELETE /api/groups/:id/tasks/:thread, the room dispatcher (startRoomRequestTurn). Base: b14c70c297.
  it("C08-member-deleted a queued member turn whose task the owner deletes during its setup ends 'the conversation was deleted', writing nothing there", async () => {
    const bot = (await ok("POST", "/api/bots", { name: "Member 06", modelSelection: { instanceId: "late", model: "late-1" } })).bot as { id: string };
    await ok("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    const room = (await ok("POST", "/api/groups", { name: "Member room 06", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group as { id: string; threadId: string };
    const task = (await ok("POST", `/api/groups/${room.id}/tasks`, { title: "Fixture task 06" })).task as { threadId: string };
    expect(task.threadId, "the task has its own thread").not.toBe(room.threadId);
    // 1. the owner's DELETE passes its idle check and is held inside its awaited log collection
    const deleteHold = at("delete-hold");
    writeFileSync(deleteHold, task.threadId);
    const deleting = fetch(`${fixture.info.url}/api/groups/${room.id}/tasks/${task.threadId}`, { method: "DELETE", headers });
    await expect.poll(() => existsSync(`${deleteHold}.held`), { timeout: 30000, interval: 100 }).toBe(true);
    // 2. a member turn of that task is queued and the dispatcher starts it; it is held just after its own prepareThread
    const memberHold = at("member-hold-06");
    writeFileSync(memberHold, "");
    writeFileSync(at(ARM), JSON.stringify({ threadId: task.threadId, after: true, hold: memberHold }));
    const queued = tree({ id: room.id, threadId: task.threadId }, bot.id, true);
    const spare = tree(room, bot.id, false);
    await ok("POST", `/api/groups/${room.id}/requests/${spare.rootId}/cancel`);
    await expect.poll(() => existsSync(`${memberHold}.held`), { timeout: 30000, interval: 100 }).toBe(true);
    // 3. the deletion commits (the task and its thread go; its request rows stay), then the member turn resumes
    rmSync(deleteHold, { force: true });
    expect((await deleting).status, "the owner's task DELETE succeeded").toBe(200);
    const roomRowsBefore = ((await ok("GET", `/api/threads/${room.threadId}/messages?limit=200`)).messages as any[]).map((m) => m.id);
    rmSync(memberHold, { force: true });
    await expect.poll(() => state(queued.turnId!), { timeout: 30000, interval: 200 }).toBe("failed");
    await new Promise((resolve) => setTimeout(resolve, 1000));
    // the request's kept ending (room-request-status.ts requestEnding); for a room turn it is stored only: no surface reads it today (r14)
    const kept = withDb(db => db.prepare("SELECT status_key, status_data FROM room_request_status WHERE request_id=?").get(queued.turnId!) as { status_key: string; status_data: string | null } | undefined);
    const ending = kept ? statusFromStored(kept.status_key, kept.status_data === null ? undefined : JSON.parse(kept.status_data)) : undefined;
    const line = ending ? outboundWords(ending) : "";
    expect(line, "the asker reads why it could not start").toBe("Delegated turn could not start: the conversation was deleted");
    expect(line, "never points at the deleted conversation").not.toContain("Its conversation has the details");
    // nothing is written to the deleted thread (the deletion removed its rows; no row came after it)
    const written = withDb(db => (db.prepare("SELECT COUNT(*) AS n FROM messages WHERE thread_id=?").get(task.threadId) as { n: number }).n);
    expect(written, "no row in the deleted thread").toBe(0);
    // r14 BAR 3 (MAIN-RULING :21656, ASTRA :21805): nothing hands a room turn's end to its parent (room-requests.ts continueFrom wakes for asks,
    // wakes and cards only; undeliveredAskResults reads asks; shared-work.ts sharedByProvenance is false for it), so the request ends quietly. Read on the
    // surfaces that survive the delete: the room's own conversation gets no row, and the owner's queue keeps the plain failed row.
    const roomRowsAfter = (await ok("GET", `/api/threads/${room.threadId}/messages?limit=200`)).messages as any[];
    expect(roomRowsAfter.filter((m) => !roomRowsBefore.includes(m.id)).map((m) => m.text ?? m.tool?.name), "the room's conversation stays quiet").toEqual([]);
    const listed = ((await ok("GET", `/api/groups/${room.id}/requests?limit=100`)).requests as any[]).find((r) => r.id === queued.turnId);
    expect({ state: listed?.state, outcomeNote: listed?.outcomeNote }, "the owner's queue keeps the plain failed row").toEqual({ state: "failed", outcomeNote: "could not start" });
  }, 120000);

  // r10 (NEXT 1): the member turn's OWN setup refusals (murageFailureLine: the engine is gone, draft-only engine, connected apps, a project restore)
  // wrote the reason in the room with no Diagnostic ID, and the request closed with no diagnostic. Real path: the member's engine is removed while
  // no server runs (its record still names it), so the queued turn's own check refuses it (runGroupMemberTurnDispatch, "<bot>'s model is
  // unavailable"). Last in the file: it restarts the server.
  /** A member whose bot record is rewritten while no server runs (`edit`), then one queued turn of it: its own setup check refuses it. */
  const ownRefusal = async (name: string, edit: (record: Record<string, unknown>) => void) => {
    const bot = (await ok("POST", "/api/bots", { name, modelSelection: { instanceId: "late", model: "late-1" } })).bot as { id: string };
    await ok("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
    const room = (await ok("POST", "/api/groups", { name: "Member room 03", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group as { id: string; threadId: string };
    const child = fixture.child;
    child.kill("SIGTERM");
    await expect.poll(() => child.exitCode !== null || child.signalCode !== null, { timeout: 20000, interval: 50 }).toBe(true);
    const botsFile = at("bots.json");
    const bots = JSON.parse(readFileSync(botsFile, "utf8")) as Array<{ id: string; modelSelection?: { instanceId: string; model: string } }>;
    for (const record of bots) if (record.id === bot.id) edit(record as unknown as Record<string, unknown>);
    writeFileSync(botsFile, JSON.stringify(bots));
    await fixture.restart();
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    const queued = tree(room, bot.id, true);
    const spare = tree(room, bot.id, false);
    await ok("POST", `/api/groups/${room.id}/requests/${spare.rootId}/cancel`);
    await expect.poll(() => state(queued.turnId!), { timeout: 30000, interval: 200 }).toBe("failed");
    return { room, queued };
  };

  it("C08-member-own the room names a member's own setup refusal with the request's Diagnostic ID, and the request keeps the reason", async () => {
    // the member's engine is removed (its record still names it): "<bot>'s model is unavailable"
    const { room, queued } = await ownRefusal("Member 03", record => { record.modelSelection = { instanceId: "removed-engine", model: "late-1" }; });
    const reason = "Member 03's model is unavailable";
    const rows = (await ok("GET", `/api/threads/${room.threadId}/messages?limit=200`)).messages as any[];
    // the refusal itself reached the room on base too (the turn's own check ran, not a setup failure of this test)
    expect(rows.some((m) => m.kind === "activity" && String(m.tool?.name ?? "").endsWith(`could not answer: ${reason}`)), "the member's own refusal line is in the room").toBe(true);
    const details = rows.filter((m) => m.kind === "activity").map((m) => String(m.tool?.errorDetails ?? ""));
    expect(details.find((text) => text.includes(reason)), "the room names the refusal with the request's Diagnostic ID").toBe(`${reason}\n\nDiagnostic ID: ${queued.turnId}`);
    const kept = withDb(db => (db.prepare("SELECT diagnostic FROM room_request_status WHERE request_id=?").get(queued.turnId!) as { diagnostic: string | null } | undefined)?.diagnostic ?? null);
    expect(kept, "the request keeps the refusal as its diagnostic").toBe(reason);
  }, 180000);

  // r10 self-review H2: the draft-only engine refusal (index.ts runGroupMemberTurnDispatch draftRefusal), a site of the same one writer, on its own row
  it("C08-member-draft a draft-only member on an engine that cannot keep drafts names the refusal with the request's Diagnostic ID", async () => {
    const { room, queued } = await ownRefusal("Member 05", record => { record.draftOnly = true; });
    const rows = (await ok("GET", `/api/threads/${room.threadId}/messages?limit=200`)).messages as any[];
    expect(rows.some((m) => m.kind === "activity" && String(m.tool?.name ?? "").endsWith(`could not answer: ${DRAFT_ONLY_ENGINE_LINE.split("\n")[0].slice(0, 160)}`)), "the draft-only refusal line is in the room").toBe(true);
    const details = rows.filter((m) => m.kind === "activity").map((m) => String(m.tool?.errorDetails ?? ""));
    expect(details.find((text) => text.startsWith(DRAFT_ONLY_ENGINE_LINE)), "the room names the draft-only refusal with the request's Diagnostic ID").toBe(`${DRAFT_ONLY_ENGINE_LINE}\n\nDiagnostic ID: ${queued.turnId}`);
    const kept = withDb(db => (db.prepare("SELECT diagnostic FROM room_request_status WHERE request_id=?").get(queued.turnId!) as { diagnostic: string | null } | undefined)?.diagnostic ?? null);
    expect(kept, "the request keeps the draft-only refusal as its diagnostic").toBe(DRAFT_ONLY_ENGINE_LINE);
  }, 180000);
});
