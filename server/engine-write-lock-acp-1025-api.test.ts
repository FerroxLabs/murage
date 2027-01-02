// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 q1025-cut1 (MAIN-RULING n4:17674 (4), witness 2, ACP path; FABLE + OPUS on f8edd302f5: EW1 drives only drivers/claude.ts), on a booted
// server with the real fuigoAgent driver over the fake ACP engine (testing/fake-acp-cli.ts): the turn's submission fence (turn.beforeSubmit)
// commits, and with no await between, the session/prompt write calls turn.attemptWritten (drivers/acp/core.ts send) -> index.ts
// directAttemptWrite, whose attempt link is the server's next write. A REAL write lock (testing/lock-after-commit.ts, BEGIN IMMEDIATE on a
// second connection) lands right after that fence commits and is held past the serving thread's busy wait. The deleted deferOnLock owed the
// link in memory; now the lock throws there like any other error. The ruling's bar: core.ts:4068 finish still runs or the turn ends with an
// error the owner sees; the server never exits, and the turn never stays running with nobody working on it.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";
import { armLockAfterCommit, LOCK_AFTER_COMMIT_SOURCE, lockAfterCommitLog, releaseLockAfterCommit } from "./testing/lock-after-commit.ts";

const posixOnly = describe.skipIf(process.platform === "win32");

posixOnly("EW2 a write lock that lands between the ACP submission fence and the prompt write's attempt link", () => {
  let fixture!: VerificationServer;
  let headers: Record<string, string> = {};
  let model = "default";
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: response.status, body: await response.json().catch(() => null) as any };
  };
  const health = () => fetch(`${fixture.info.url}/api/health`).then(response => response.status, () => "gone" as const);
  const readDb = <T>(read: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"), { readOnly: true });
    try { return read(db); } finally { db.close(); }
  };
  const attempt = (threadId: string, sendId: string) => readDb(db => db.prepare("SELECT phase, delivery FROM send_attempts WHERE thread_id=? AND send_id=?").get(threadId, sendId) as { phase: string; delivery: string } | undefined);
  // what the owner sees after the send's own line: the engine's reply (bot/text), or the turn's failed activity line (bot/activity, tool.ok false)
  const after = (threadId: string, text: string) => readDb(db => {
    const rows = (db.prepare("SELECT * FROM messages WHERE thread_id=? ORDER BY rowid").all(threadId) as Record<string, unknown>[]).map(row => ({ role: String(row.role), kind: String(row.kind), text: String(row.text ?? ""), row }));
    const at = rows.findIndex(row => row.role === "user" && row.text === text);
    return at < 0 ? [] : rows.slice(at + 1);
  });

  beforeAll(async () => {
    const root = resolve(".");
    fixture = await launchVerificationServer(process.env, undefined, {
      instrumentationSource: LOCK_AFTER_COMMIT_SOURCE + `
        import { mkdirSync as __ew2Mkdir, readFileSync as __ew2Read, writeFileSync as __ew2Write } from 'node:fs';
        import { join as __ew2Join } from 'node:path';
        process.env.NODE_ENV = 'test';
        globalThis[Symbol.for('murage.hostPower.testUnwrapped')] = true;
        process.env.MURAGE_ENGINE_EXCLUSION_PATH = ${JSON.stringify(join(root, "server/testing/engine-exclusion-stub.cjs"))};
        const __ew2Data = process.env.MURAGE_DATA_DIR;
        const __ew2Cli = __ew2Join(__ew2Data, 'ew2-fuigo.mjs');
        __ew2Write(__ew2Cli, [
          '#!/usr/bin/env -S node --experimental-strip-types',
          'await import(' + JSON.stringify('file://' + ${JSON.stringify(join(root, "server/testing/"))} + 'fake-acp-cli.ts') + ');',
        ].join('\\n'), { mode: 0o755 });
        __ew2Mkdir(__ew2Join(process.env.HOME, '.fuigo'), { recursive: true });
        __ew2Write(__ew2Join(process.env.HOME, '.fuigo', 'auth.json'), '{}');
        const __ew2Config = __ew2Join(__ew2Data, 'config.json');
        const __ew2Cfg = JSON.parse(__ew2Read(__ew2Config, 'utf8'));
        __ew2Cfg.instances = { fuigo: { driver: 'fuigoAgent', config: { cli: __ew2Cli }, environment: { FAKE_ACP_MCP_LIST: 'all:ready', FAKE_ACP_MCP_READY: '1' } } };
        __ew2Write(__ew2Config, JSON.stringify(__ew2Cfg));
      `,
    });
    const proof = await fetch(`${fixture.info.url}/api/desktop-secret`).then(response => response.json()) as { secret: string };
    headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    const instance = (await api("GET", "/api/instances")).body.instances.find((i: any) => i.instanceId === "fuigo");
    expect(instance?.snapshot?.state).toBe("available");
    const first = instance.models.options[0];
    model = instance.models.default || (typeof first === "string" ? first : first?.id || "default");
  }, 120_000);
  afterAll(async () => {
    // diagnostics only (LAC_DUMP=1): the server's own lines about the lock and the turn, printed to the runner's output, never written into the tree
    if (process.env.LAC_DUMP && fixture) process.stdout.write(readFileSync(fixture.info.logPath, "utf8").split("\n").filter(line => /lock|busy|BUSY|turn|settle|rror|fail|directAttempt/.test(line)).slice(-150).join("\n") + "\n");
    await fixture?.close();
  });

  it("EW2 the ACP prompt write's attempt link meets the lock: the server keeps running and the turn finishes or ends with an error the owner sees", async () => {
    const id = "EW2";
    let bot = (await api("POST", "/api/bots", { name: "Lock ACP engine write" })).body.bot as { id: string; threadId: string };
    expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "fuigo", model }, computer: "off", browser: false, composio: false, autoApprove: false, fullAccess: false })).status).toBe(200);
    bot = (await api("GET", `/api/bots/${bot.id}`)).body.bot;
    const busy = async () => (await api("GET", `/api/bots/${bot.id}`)).body.bot.busy === true;
    // setup: a first send with no lock leaves the thread's ACP session warm and proves the fixture engine answers
    expect((await api("POST", `/api/bots/${bot.id}/messages`, { text: "fixture words for EW2 warm-up", sendId: "fixture-ew2-send-0001" })).status).toBe(202);
    for (const until = Date.now() + 20_000; attempt(bot.threadId, "fixture-ew2-send-0001")?.phase !== "terminal" && Date.now() < until;) await new Promise(r => setTimeout(r, 200));
    expect(attempt(bot.threadId, "fixture-ew2-send-0001")).toEqual({ phase: "terminal", delivery: "submitted" });
    for (const until = Date.now() + 10_000; await busy() && Date.now() < until;) await new Promise(r => setTimeout(r, 200));
    // the lock lands right after the next transaction the ACP driver's submit path commits (the submission fence), held until released below
    armLockAfterCommit(fixture.info.dataDir, "^BEGIN IMMEDIATE$", 0, id, "beforeSubmit[\\s\\S]*drivers/acp/core\\.ts");
    await new Promise(r => setTimeout(r, 100)); // the server child reads the control file every 20 ms
    const text = "fixture words for EW2", sendId = "fixture-ew2-send-0002";
    const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text, sendId });
    await expect.poll(() => lockAfterCommitLog(fixture.info.dataDir).includes(`taken ${id}`), { timeout: 20_000, interval: 50 }).toBe(true);
    // held well past the serving thread's one synchronous wait (DEFAULT_BUSY_MS 1 s): the attempt link has met the lock by now
    await new Promise(r => setTimeout(r, 2_500));
    const healthDuringHold = await health();
    releaseLockAfterCommit(fixture.info.dataDir, id);
    for (const until = Date.now() + 5_000; !lockAfterCommitLog(fixture.info.dataDir).includes(`released ${id}`) && Date.now() < until;) await new Promise(r => setTimeout(r, 50));
    // wait (bounded) for the bot to be idle again; the verdict is the one assertion below
    for (const until = Date.now() + 30_000; await busy() && Date.now() < until;) await new Promise(r => setTimeout(r, 200));
    const log = readFileSync(fixture.info.logPath, "utf8"), at = log.indexOf("uncaughtException");
    const crash = at < 0 ? "none" : /database is locked/.test(log.slice(at)) ? "SQLITE_BUSY" : "other";
    const seen = after(bot.threadId, text);
    // finish ran (an assistant reply) or the turn ended with an error line the owner sees; never neither
    if (process.env.LAC_DUMP) process.stdout.write("EW2 rows " + JSON.stringify({ attempt: attempt(bot.threadId, sendId), seen: seen.map(row => row.row) }) + "\n");
    const outcome = seen.some(row => row.role === "bot" && row.kind === "text") ? "reply" : seen.some(row => row.role === "bot" && row.kind === "activity" && JSON.parse(String(row.row.json ?? "{}")).tool?.ok === false) ? "visible-error" : `none ${JSON.stringify(seen.map(row => `${row.role}/${row.kind}`))}`;
    expect({ sent: sent.status, healthDuringHold, healthAfter: await health(), crash, busyAfter: await busy(), outcome: outcome === "reply" || outcome === "visible-error" ? "finished-or-visible" : outcome })
      .toEqual({ sent: 202, healthDuringHold: 200, healthAfter: 200, crash: "none", busyAfter: false, outcome: "finished-or-visible" });
  }, 120_000);
});
