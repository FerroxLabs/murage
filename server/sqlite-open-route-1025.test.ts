// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Owners: this witness + skill-first-seen.ts open = q1025-dbgate; skills route = its file's owner; rulings = MAIN.
// MAIN-RULING q1025-dbgate (a), Astra rv-9c0ce26f64 H2 (PROCFIX P2): the skills page's real route on the real booted server/index.ts. Another
// plain node process holds the write lock on skill-first-seen.db for less than the shared opener's wait; GET /api/skills/query must answer 200
// with the first-seen record written, not fail at once with 'database is locked' (skill-first-seen.ts opened raw, no busy wait, on 19a8ad3adc).
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";

const HOLDER = `
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[1]);
db.exec("BEGIN IMMEDIATE");
db.exec("CREATE TABLE IF NOT EXISTS route_holder (v TEXT)");
process.stdout.write("held\\n");
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.argv[2]));
db.exec("COMMIT");
db.close();
process.stdout.write("released\\n");
`;

function holdLock(file: string, ms: number) {
  const child = spawn(process.execPath, ["-e", HOLDER, file, String(ms)], { stdio: ["ignore", "pipe", "inherit"] });
  let out = "";
  const held = new Promise<void>((resolve, reject) => {
    child.stdout.on("data", chunk => { out += chunk; if (out.includes("held\n")) resolve(); });
    child.once("exit", code => reject(new Error(`holder exited ${code} before holding the lock`)));
  });
  const exited = new Promise<number | null>(resolve => { if (child.exitCode !== null) resolve(child.exitCode); else child.once("exit", resolve); });
  return { held, exited, output: () => out, kill: () => child.kill("SIGKILL") };
}

it("DBGATE-2R GET /api/skills/query under another process's short hold on skill-first-seen.db answers 200 and records the home, no 'database is locked'", async () => {
  const HOLD_MS = 700; // under the shared opener's 1000 ms wait (OPEN_BUSY_MS, pinned by CONTRACT-3); a literal so the base run (no OPEN_BUSY_MS) holds the same
  const fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 120_000 });
  const file = join(fixture.info.dataDir, "skill-first-seen.db");
  const query = async () => {
    const { secret } = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
    const res = await fetch(fixture.info.url + "/api/skills/query", { headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": secret }, signal: AbortSignal.timeout(60_000) });
    return { status: res.status, body: await res.text() };
  };
  let holder: ReturnType<typeof holdLock> | undefined;
  try {
    // the skill index is built and the home's first-seen file made by a first visit; a restart drops the route's in-memory first-seen map, so
    // the next visit opens skill-first-seen.db again right away (its INSERT OR IGNORE needs the write lock) instead of after an index build
    expect((await query()).status).toBe(200);
    await fixture.restart();
    holder = holdLock(file, HOLD_MS);
    await holder.held;
    const at = Date.now();
    const got = await query();
    const answeredMs = Date.now() - at;
    expect(await holder.exited).toBe(0);
    expect(holder.output()).toContain("released");
    expect(answeredMs, "the route ran while the lock was held").toBeLessThan(30_000);
    expect({ status: got.status, locked: /database is locked/i.test(got.body) }, got.body.slice(0, 400)).toEqual({ status: 200, locked: false });
    const db = new DatabaseSync(file, { readOnly: true });
    try {
      expect(db.prepare("SELECT v FROM route_holder").all().length, "the holder's write landed").toBe(0);
      const meta = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='meta'").get() ? db.prepare("SELECT key FROM meta").all().map(r => r.key) : [];
      expect(meta, "the route recorded the home's first-seen state").toEqual(["initialised"]);
    } finally { db.close(); }
  } finally {
    holder?.kill();
    await fixture.close();
  }
}, 180_000);

// Astra rv-9c0ce26f64 H1: the phone-call store (index.ts startPhoneCalls, opened raw under an import alias on 19a8ad3adc) runs its DDL in the
// post-listen boot step. Under another process's short hold that start failed at once and stayed failed (memoised), so the owner's call history
// answered 503 store_unavailable until the next restart. The other writer holds phone-calls.db across the restart and lets go 300 ms after the
// server logs that the phoneCalls step ran (turn trace; the store open is the step's next microtask), inside the shared opener's 1000 ms wait.
it("DBGATE-4R a start while another process briefly holds phone-calls.db opens the call store: GET /api/phone-calls answers 200, not 503 store_unavailable", async () => {
  const env = { MURAGE_PHONE_CALL_SECRETS: JSON.stringify({ key: "fixture-key", origin: "https://api.vapi.ai" }), MURAGE_TURN_TRACE: "1" } as Record<string, string>;
  const STEP = "phase=startup.deferred.phoneCalls";
  const stepRan = (path: string) => { try { return readFileSync(path, "utf8").includes(STEP); } catch { return false; } }; // each start logs to its own file
  const fixture = await launchVerificationServer(process.env, undefined, { readyTimeoutMs: 120_000, env });
  const file = join(fixture.info.dataDir, "phone-calls.db");
  const calls = async () => {
    const { secret } = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
    const res = await fetch(fixture.info.url + "/api/phone-calls", { headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": secret }, signal: AbortSignal.timeout(60_000) });
    return { status: res.status, body: await res.text() };
  };
  let holder: ReturnType<typeof holdLock> | undefined;
  let restarted: Promise<void> | undefined;
  try {
    expect((await calls()).status, "the first start made the call store").toBe(200);
    await fixture.stop();
    const oldLog = fixture.info.logPath;
    holder = holdLock(file, 600_000);
    await holder.held;
    restarted = fixture.restart();
    const ranAt = Date.now();
    while (!(fixture.info.logPath !== oldLog && stepRan(fixture.info.logPath)) && Date.now() - ranAt < 120_000) await new Promise(resolve => setTimeout(resolve, 20));
    expect(fixture.info.logPath !== oldLog && stepRan(fixture.info.logPath), "the phoneCalls boot step ran while the other writer held phone-calls.db").toBe(true);
    await new Promise(resolve => setTimeout(resolve, 300));
    holder.kill();
    await holder.exited;
    await restarted;
    const got = await calls();
    expect({ status: got.status, body: got.status === 200 ? "" : got.body.slice(0, 200) }).toEqual({ status: 200, body: "" });
  } finally {
    holder?.kill();
    await restarted?.catch(() => undefined);
    await fixture.close();
  }
}, 240_000);
