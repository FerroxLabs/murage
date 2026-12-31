// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 S5 busy-queue W-R1-again (DESIGN-BUSYQUEUE-1025 Rule C), on a booted server with a REAL second-connection lock:
// the owner's Send again of a refused room chip is accepted in ONE commit with the retired old chip, so a lock that lands right after
// that commit can never leave the old chip behind next to the words that now run.
// Entry point: POST /api/groups/:id/messages with the chip's own sendId + resend:true + a fresh actionId, which is what the Composer
// sends for a refused chip that has no receipt (src/components/Composer.tsx, the `!target.attemptId` branch -> store sendGroup).
// Fixture: a REAL refused room chip (sent to a pinned member while the room works; the member is hidden, the lead's turn ends, the
// dispatcher refuses it), then its receipt rows are removed: that is the chip a database last written by 1.0.18 or earlier carries into
// this version (send_attempts arrived after 1.0.18 and nothing imports receipts at start-up), the only chip SendStore.retire() deletes
// (a receipt-backed chip is kept).
// W-R1-again-busy  the room works again: the Send again waits as a room request (index.ts roomsQueue insert + retire, one commit).
// W-R1-again-idle  the room is idle: the Send again starts the room (startGroupTurn's room-root commit runs the retire, inCommit).
// Base 01a40ecea3: the retire was a separate write after the commit, so the lock refused it and the old chip stayed beside the words.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { armLockAfterCommit, LOCK_AFTER_COMMIT_SOURCE, lockAfterCommitLog } from "./testing/lock-after-commit.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const posixOnly = describe.skipIf(process.platform === "win32");
// longer than the server's busy_timeout (database.ts, 1000 ms), so a write that meets it is refused, not merely slowed
const HOLD_MS = 2500;

function harness() {
  let fixture!: VerificationServer;
  let headers: Record<string, string> = {};
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  };
  const start = async () => {
    fixture = await launchVerificationServer(process.env, undefined, {
      portRange: { from: 45_000, span: 900 },
      instrumentationSource: LOCK_AFTER_COMMIT_SOURCE + `
      const fs=await import('node:fs');const path=await import('node:path');
      const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      cfg.instances.hold={driver:'claudeAgent',displayName:'Hold fixture',config:{cli:${JSON.stringify(join(SERVER_DIR, "testing", "fake-claude-cli.ts"))}},environment:{FAKE_CLAUDE_MODE:'hang',FAKE_CLAUDE_DUMP_EACH_TURN:'1'}};
      cfg.features={...(cfg.features??{}),roomsQueue:true};
      fs.writeFileSync(file,JSON.stringify(cfg));
    ` });
    const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
  };
  /** The pid of the hanging engine turn whose prompt holds `needle` (the newest turn's dump). */
  const held = (needle: string): number | undefined => {
    const dumpFile = join(fixture.info.dataDir, "fake-claude-dump.json");
    if (!existsSync(dumpFile)) return undefined;
    const dump = JSON.parse(readFileSync(dumpFile, "utf8")) as { pid: number; prompt: unknown; env: Record<string, string> };
    return dump.env.FAKE_CLAUDE_MODE === "hang" && JSON.stringify(dump.prompt).includes(needle) ? dump.pid : undefined;
  };
  const dbPath = () => join(fixture.info.dataDir, "messages.db");
  const sql = <T,>(query: string, ...args: string[]): T[] => {
    const db = new DatabaseSync(dbPath(), { readOnly: true });
    try { return db.prepare(query).all(...args) as T[]; } finally { db.close(); }
  };
  const bot = async (name: string, model: string) => {
    const created = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "hold", model } });
    expect(created.status).toBe(201);
    const id = created.body.bot.id as string;
    expect((await api("PATCH", `/api/bots/${id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    return id;
  };
  /** A real refused room chip without a receipt (see the header), and a room whose lead is idle again. */
  const refusedChip = async (text: string, sendId: string) => {
    const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "hold").models.options;
    const lead = await bot("Roomlead", models[0].id);
    const pinned = await bot("Pinnedone", models[0].id);
    const made = await api("POST", "/api/groups", { name: "Resend room", memberIds: [lead, pinned], setup: { bulletin: "", defaultResponder: { kind: "member", botId: lead } } });
    expect(made.status).toBe(201);
    const room = made.body.group as { id: string; threadId: string };
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "lead holds the room" })).status).toBe(202);
    await expect.poll(() => held("lead holds the room"), { timeout: 20000 }).toEqual(expect.any(Number));
    const first = await api("POST", `/api/groups/${room.id}/messages`, { text, sendId, responderId: pinned });
    expect({ status: first.status, queued: first.body.queued }).toEqual({ status: 202, queued: true });
    expect((await api("PATCH", `/api/bots/${pinned}`, { hidden: true })).status).toBe(200);
    process.kill(held("lead holds the room")!, "SIGKILL"); // the lead's turn ends; the dispatcher refuses the send to the hidden member
    await expect.poll(() => sql<{ status: string }>("SELECT status FROM owner_sends WHERE send_id=?", sendId).map(row => row.status), { timeout: 20000 }).toEqual(["refused"]);
    expect((await api("PATCH", `/api/bots/${pinned}`, { hidden: false })).status).toBe(200);
    // the chip as a 1.0.18 database holds it: the owner_sends row, no receipt
    const db = new DatabaseSync(dbPath());
    try {
      db.exec("PRAGMA busy_timeout=10000");
      const ids = (db.prepare("SELECT attempt_id FROM send_attempts WHERE thread_id=? AND send_id=?").all(room.threadId, sendId) as { attempt_id: string }[]).map(row => row.attempt_id);
      expect(ids).toHaveLength(1);
      db.exec("BEGIN IMMEDIATE");
      // every receipt row of that attempt (a 1.0.18 database has none of these tables' rows for it)
      for (const [table, column] of [["send_attempt_bindings", "attempt_id"], ["send_actions", "target_attempt_id"], ["send_actions", "replacement_attempt_id"], ["send_replay_exclusions", "attempt_id"], ["turn_cleanup_owed", "attempt_id"]]) {
        db.prepare(`DELETE FROM ${table} WHERE ${column}=?`).run(ids[0]!);
      }
      db.prepare("DELETE FROM send_attempts WHERE attempt_id=?").run(ids[0]!);
      db.exec("COMMIT");
    } finally { db.close(); }
    return { room, lead, pinned };
  };
  /** What the owner sees for this send id once the lock is gone and the room had time to run it. */
  const outcome = async (threadId: string, text: string, sendId: string) => {
    const deadline = Date.now() + 20000;
    let ran = false;
    while (Date.now() < deadline && !(ran = held(text) !== undefined)) await new Promise(resolve => setTimeout(resolve, 100));
    const words = sql<{ id: string; text: string }>("SELECT id, text FROM messages WHERE thread_id=? AND role='user'", threadId).filter(row => row.text === text);
    // the visible reason a member turn that could not start leaves under the owner's line (never a silent line)
    const reason = words.length > 0 && sql<{ json: string }>("SELECT json FROM messages WHERE thread_id=? AND role!='user'", threadId)
      .some(row => { const line = JSON.parse(row.json); return line.parentId === words[0]!.id && line.tool?.ok === false && /could not answer/.test(line.tool?.name ?? ""); });
    return {
      ran,
      reason,
      lines: words.length,
      oldChip: sql<{ status: string }>("SELECT status FROM owner_sends WHERE send_id=? AND status IN ('refused','failed')", sendId).length,
    };
  };
  const restart = async () => {
    await fixture.restart();
    headers["x-murage-surface-secret"] = (await api("GET", "/api/desktop-secret")).body.secret;
  };
  return { api, start, restart, sql, stop: async () => { await fixture?.close(); }, refusedChip, held, outcome, dataDir: () => fixture.info.dataDir };
}

posixOnly("W-R1-again-busy working room, Send again of a refused chip, a REAL lock right after the room request commit", () => {
  const h = harness();
  beforeAll(h.start, 60000);
  afterAll(h.stop);

  it("the Send again waits as one request, the old chip is gone in the same commit, and the words run once", async () => {
    const text = "words the room refused once", sendId = "r1again_busy_123456";
    const { room, pinned } = await h.refusedChip(text, sendId);
    expect((await h.api("POST", `/api/groups/${room.id}/messages`, { text: "lead holds the room again" })).status).toBe(202);
    await expect.poll(() => h.held("lead holds the room again"), { timeout: 20000 }).toEqual(expect.any(Number));
    armLockAfterCommit(h.dataDir(), "INSERT INTO room_requests", HOLD_MS, "W-R1-again-busy");
    await new Promise(resolve => setTimeout(resolve, 100)); // the seam reads its control file every 20 ms
    const again = await h.api("POST", `/api/groups/${room.id}/messages`, { text, sendId, responderId: pinned, resend: true, actionId: "r1again-busy-press-1" });
    expect(lockAfterCommitLog(h.dataDir())).toContain("taken W-R1-again-busy");
    await expect.poll(() => lockAfterCommitLog(h.dataDir()), { timeout: 10000 }).toContain("released W-R1-again-busy");
    process.kill(h.held("lead holds the room again")!, "SIGKILL"); // the room is free: the dispatcher runs the waiting request
    const seen = await h.outcome(room.threadId, text, sendId);
    expect({ status: again.status, queued: again.body?.queued, ...seen }).toEqual({ status: 202, queued: true, ran: true, reason: false, lines: 1, oldChip: 0 });
  }, 120000);
});

posixOnly("W-R1-again-idle idle room, Send again of a refused chip, a REAL lock right after the room-root commit", () => {
  const h = harness();
  beforeAll(h.start, 60000);
  afterAll(h.stop);

  it("the Send again starts the room, the old chip is gone in the line's commit, and the owner sees the words run or the reason", async () => {
    const text = "words the idle room refused once", sendId = "r1again_idle_123456";
    const { room, pinned } = await h.refusedChip(text, sendId);
    armLockAfterCommit(h.dataDir(), "UPDATE room_requests SET source_message_id", HOLD_MS, "W-R1-again-idle");
    await new Promise(resolve => setTimeout(resolve, 100));
    const again = await h.api("POST", `/api/groups/${room.id}/messages`, { text, sendId, responderId: pinned, resend: true, actionId: "r1again-idle-press-1" });
    expect(lockAfterCommitLog(h.dataDir())).toContain("taken W-R1-again-idle");
    await expect.poll(() => lockAfterCommitLog(h.dataDir()), { timeout: 10000 }).toContain("released W-R1-again-idle");
    const { ran, reason, ...seen } = await h.outcome(room.threadId, text, sendId);
    // The member's start meets the same lock right after the room commit: that is the parked P-6 (MAIN-RULING 2026-11-29T01:14:34Z, a lock
    // over 1 s right after the room commit; the never-silent notice stays), so the owner gets the words run OR the visible reason, never silence.
    expect({ status: again.status, line: again.body?.message?.text, answered: ran || reason, ...seen }).toEqual({ status: 202, line: text, answered: true, lines: 1, oldChip: 0 });
  }, 120000);
});

posixOnly("Room delivery", () => {
  const h = harness();
  beforeAll(h.start, 60000);
  afterAll(h.stop);

  it("keeps the owner's choice across restart", async () => {
    const text = "read the garden notes", sendId = "room-garden-notes";
    const { room, lead, pinned } = await h.refusedChip(text, sendId);
    const path = `/api/groups/${room.id}/messages`;
    const press = { text, sendId, responderId: pinned, resend: true, actionId: "garden-first-press" };
    expect((await h.api("POST", path, { text: "work in the garden" })).status).toBe(202);
    await expect.poll(() => h.held("work in the garden"), { timeout: 20000 }).toEqual(expect.any(Number));
    const waiting = await h.api("POST", path, press);
    expect(waiting.body.queued).toBe(true);
    expect(h.sql("SELECT status FROM owner_sends WHERE send_id=?", sendId)).toEqual([]);
    const stop = await h.api("POST", `/api/bots/${lead}/interrupt`, { all: true });
    expect(stop.body).toMatchObject({ stopped: 1, unconfirmed: 0 });
    await h.restart();
    const lines = () => h.sql("SELECT id FROM messages WHERE thread_id=? AND role='user' AND text=?", room.threadId, text);
    const chips = (await h.api("GET", "/api/bots?messages=0")).body.pendingSends?.[room.threadId] ?? [];
    expect({ lines: lines(), chips, ran: !!h.held(text) }).toMatchObject({
      lines: [], chips: [{ text, state: "refused", stopGen: expect.any(String) }], ran: false,
    });
    expect((await h.api("POST", path, press)).body.held).toBe(true);
    const fresh = { ...press, actionId: "garden-second-press", stopGen: chips[0].stopGen };
    const again = await h.api("POST", path, fresh);
    expect(again.body.message?.text).toBe(text);
    expect((await h.api("POST", path, fresh)).body.message?.id).toBe(again.body.message.id);
    await expect.poll(() => h.held(text), { timeout: 20000 }).toEqual(expect.any(Number));
    expect(lines()).toHaveLength(1);
    expect(h.sql("SELECT id FROM room_requests WHERE send_id=? AND state='queued'", sendId)).toEqual([]);
  }, 120000);
});
