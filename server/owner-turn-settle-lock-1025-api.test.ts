// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 q1025-cut1 (ASTRA n4:18005 High, MAIN-RULING n4:17674 (4)), on a booted server with a REAL write lock (testing/lock-after-commit.ts,
// holdMs 0: a worker thread keeps BEGIN IMMEDIATE on a second connection until the test releases it).
// W-TURN-SETTLE: a queued line drains on a bot whose turn just ended; the lock lands right after its turn binds the attempt receipt and outlasts the turn start's
//   busy wait AND the failed attempt's receipt settle (giveBackAdmittedTurn commitTerminal). Pre-fix 8ca539a44a: giveBackAdmitted stopped at the
//   settle, so the thread stayed held (every later send waits behind it) and no failure card was ever written. Base 5917bc308d: the turn was
//   re-run behind the owner's back. Fixed: the room sweep makes the settle and the same give-back, so the owner sees the failure card and the
//   thread is free for the next send.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { armLockAfterCommit, LOCK_AFTER_COMMIT_SOURCE, lockAfterCommitLog, releaseLockAfterCommit } from "./testing/lock-after-commit.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const posixOnly = describe.skipIf(process.platform === "win32");

let fixture!: VerificationServer;
let headers: Record<string, string> = {};
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => null) as any };
};
/** The engine's last turn (FAKE_CLAUDE_DUMP_EACH_TURN): its pid while it hangs, when its prompt holds `needle`. */
const heldTurn = (needle: string): number | undefined => {
  const dumpFile = join(fixture.info.dataDir, "fake-claude-dump.json");
  if (!existsSync(dumpFile)) return undefined;
  try {
    const dump = JSON.parse(readFileSync(dumpFile, "utf8")) as { pid: number; prompt: unknown };
    return JSON.stringify(dump.prompt).includes(needle) ? dump.pid : undefined;
  } catch { return undefined; }
};
const sql = <T,>(query: string, ...args: string[]): T[] => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
  try { return db.prepare(query).all(...args) as T[]; } finally { db.close(); }
};

const boot = async () => {
  fixture = await launchVerificationServer(process.env, undefined, {
    portRange: { from: 47_000, span: 900 },
    instrumentationSource: LOCK_AFTER_COMMIT_SOURCE + `
    const fs=await import('node:fs');const path=await import('node:path');
    const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const cfg=JSON.parse(fs.readFileSync(file,'utf8'));
    cfg.instances.hold={driver:'claudeAgent',displayName:'Hold fixture',config:{cli:${JSON.stringify(join(SERVER_DIR, "testing", "fake-claude-cli.ts"))}},environment:{FAKE_CLAUDE_MODE:'hang',FAKE_CLAUDE_DUMP_EACH_TURN:'1'}};
    fs.writeFileSync(file,JSON.stringify(cfg));
  ` });
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret: string };
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
};
posixOnly("W-TURN-SETTLE: a failed turn's receipt settle meets the lock", () => {
  beforeAll(boot, 60000);
  afterAll(async () => {
    if (process.env.LAC_DUMP && fixture) process.stdout.write(readFileSync(fixture.info.logPath, "utf8").split("\n").filter(line => /lock|busy|BUSY|turn|rror/.test(line)).slice(-60).join("\n") + "\n");
    await fixture?.close();
  });
  /** True when the server's event loop does not answer within ms (it is inside a synchronous busy wait). */
  const loopBlocked = async (ms: number): Promise<boolean> => {
    const answered = fetch(`${fixture.info.url}/api/health`).then(() => true, () => true);
    return !(await Promise.race([answered, new Promise<boolean>(resolve => setTimeout(() => resolve(false), ms))]));
  };

  it("the owner sees the failure card (no hidden re-run) and the thread is free for the next send", async () => {
    const models = (await api("GET", "/api/instances")).body.instances.find((engine: any) => engine.instanceId === "hold").models.options;
    const bot = (await api("POST", "/api/bots", { name: "Settlelead", modelSelection: { instanceId: "hold", model: models[0].id } })).body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
    const leadText = "Settlelead lead runs alone";
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: leadText, noSteer: true })).status).toBe(202);
    await expect.poll(() => heldTurn(leadText), { timeout: 20000 }).toEqual(expect.any(Number));
    const lead = heldTurn(leadText)!;
    const text = "fixture turn settle words", sendId = "busyqueue-tsettle-send-01";
    const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId });
    expect({ status: sent.status, queued: sent.body?.queued }).toEqual({ status: 202, queued: true });
    // the drained line's turn binds its attempt receipt (bindDirectAttempts) and the lock lands right after that commit: the turn start's next
    // write meets it, and so does the failed attempt's settle (it has a receipt to settle)
    armLockAfterCommit(fixture.info.dataDir, "INSERT INTO send_attempt_bindings VALUES", 0, "W-TURN-SETTLE");
    await new Promise(resolve => setTimeout(resolve, 100)); // the server child reads the control file every 20 ms
    process.kill(lead, "SIGKILL");
    await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir), { timeout: 20000, interval: 100 }).toContain("taken W-TURN-SETTLE");
    // every busy wait is over (the server answers again for 3 s in a row) while the lock is still held
    let freeFor = 0;
    for (let look = 0; look < 120 && freeFor < 6; look++) freeFor = (await loopBlocked(500)) ? 0 : freeFor + 1;
    expect(freeFor).toBe(6);
    releaseLockAfterCommit(fixture.info.dataDir, "W-TURN-SETTLE");
    await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir), { timeout: 10000, interval: 100 }).toContain("released W-TURN-SETTLE");
    const outcome = () => heldTurn(text) !== undefined ? "ran" : sql<{ n: number }>("SELECT count(*) AS n FROM messages WHERE thread_id=? AND role='bot' AND kind='activity' AND seq > (SELECT seq FROM messages WHERE thread_id=? AND role='user' AND text=?)", bot.threadId, bot.threadId, text)[0]!.n > 0 ? "failure shown" : "silent";
    // within one room sweep (30 s) of the release
    await expect.poll(outcome, { timeout: 40000, interval: 200 }).toBe("failure shown");
    const next = "fixture turn settle next words";
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: next, sendId: "busyqueue-tsettle-send-02" })).status).toBe(202);
    await expect.poll(() => heldTurn(next) !== undefined, { timeout: 20000, interval: 200 }).toBe(true);
  }, 150000);
});
