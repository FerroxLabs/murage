// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 cut1 (ASTRA n4:18005 High, MAIN-RULING n4:17674 (4)): the room dispatcher starts a queued owner request (startOwnerSend, index.ts)
// while another writer holds the write lock past every busy wait, so the start AND its failure settle (completeRequest "could not start") both
// meet the lock. After the lock clears, the room sweep (30 s) closes the request failed: the owner sees the refused chip (Send again / Dismiss).
// The words never run behind the owner's back (no hidden retry), and the request is never left 'running' with nothing running it.
// The seam takes a REAL BEGIN IMMEDIATE on a second connection (a worker thread) right after the commit that marks the request running.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { armLockAfterCommit, LOCK_AFTER_COMMIT_SOURCE, lockAfterCommitLog, releaseLockAfterCommit } from "./testing/lock-after-commit.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const posixOnly = describe.skipIf(process.platform === "win32");

posixOnly("W-R3-strand working room, roomsQueue on, the start and its failure settle both meet the lock", () => {
  let fixture!: VerificationServer;
  let headers: Record<string, string> = {};
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json() as any };
  };
  const heldLead = (needle: string): number | undefined => {
    const dumpFile = join(fixture.info.dataDir, "fake-claude-dump.json");
    if (!existsSync(dumpFile)) return undefined;
    const dump = JSON.parse(readFileSync(dumpFile, "utf8")) as { pid: number; prompt: unknown; env: Record<string, string> };
    return dump.env.FAKE_CLAUDE_MODE === "hang" && JSON.stringify(dump.prompt).includes(needle) ? dump.pid : undefined;
  };
  const sql = <T,>(query: string, ...args: string[]): T[] => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { db.exec("PRAGMA busy_timeout=5000"); return db.prepare(query).all(...args) as T[]; } finally { db.close(); }
  };
  /** True when the server's event loop does not answer within ms (it is inside a synchronous busy wait). */
  const loopBlocked = async (ms: number): Promise<boolean> => {
    const answered = fetch(`${fixture.info.url}/api/health`).then(() => true, () => true);
    return !(await Promise.race([answered, new Promise<boolean>(resolve => setTimeout(() => resolve(false), ms))]));
  };

  beforeAll(async () => {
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
  }, 60000);
  afterAll(async () => { await fixture?.close(); });

  it("the request closes failed (refused chip) after the lock clears: never left running, never run behind the owner's back", async () => {
    const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "hold").models.options;
    const created = await api("POST", "/api/bots", { name: "Busylead", modelSelection: { instanceId: "hold", model: models[0].id } });
    expect(created.status).toBe(201);
    const bot = created.body.bot as { id: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const made = await api("POST", "/api/groups", { name: "Busy room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
    expect(made.status).toBe(201);
    const room = made.body.group as { id: string; threadId: string };
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "lead holds the strand room" })).status).toBe(202);
    await expect.poll(() => heldLead("lead holds the strand room"), { timeout: 20000 }).toEqual(expect.any(Number));
    const lead = heldLead("lead holds the strand room")!;

    const body = { threadId: room.threadId, text: "fixture strand dispatcher start words", sendId: "strand-r3-send-01" };
    const sent = await api("POST", `/api/groups/${room.id}/messages`, body);
    expect({ status: sent.status, queued: sent.body?.queued }).toEqual({ status: 202, queued: true });
    const state = () => sql<{ state: string }>("SELECT state FROM room_requests WHERE verb='owner_send' AND send_id=?", body.sendId).map(row => row.state).join(",");
    expect(state()).toBe("queued");
    // holdMs 0: a worker thread keeps the lock until released, so it outlasts the start's busy wait AND the failure settle's
    armLockAfterCommit(fixture.info.dataDir, "UPDATE room_requests SET state='running'", 0, "W-R3-strand");
    await new Promise(resolve => setTimeout(resolve, 100)); // the server child reads the control file every 20 ms
    process.kill(lead, "SIGKILL"); // the lead's turn ends, so the dispatcher starts the queued request and meets the lock
    await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir), { timeout: 20000, interval: 100 }).toContain("taken W-R3-strand");
    // both busy waits are over (the server answers again for 3 s in a row) while the lock is still held: the start and its settle both met it
    let freeFor = 0;
    for (let look = 0; look < 120 && freeFor < 6; look++) freeFor = (await loopBlocked(500)) ? 0 : freeFor + 1;
    expect(freeFor).toBe(6);
    releaseLockAfterCommit(fixture.info.dataDir, "W-R3-strand");
    await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir), { timeout: 10000, interval: 100 }).toContain("released W-R3-strand");
    // within one room sweep (30 s) the request is closed as the visible failure; the hang engine never got the words
    const outcome = () => ({ state: state(), ran: heldLead(body.text) !== undefined });
    await expect.poll(outcome, { timeout: 40000, interval: 250 }).toEqual({ state: "failed", ran: false });
  }, 120000);
});
