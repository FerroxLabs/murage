// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SR01 + SR02 (SWEEP-1210 bricking), on a booted server. The owner saves an engine key (PATCH /api/config: a whole-fleet reload) while
// another writer holds the messages database past the speech state's 1 s wait. The reload's revokeAllInternalTurns -> replyState.closeAll()
// cannot write its durable close and throws.
//  SR01: closeAll set the speech state not ready, and only a restart set it back, so every later owner message in every chat answered
//        "Murage couldn't record that message ... Try again in a moment". Fixed: the speech state's recovery clock commits the same close
//        once the lock is free, and the next owner send is accepted and stored.
//  SR02: the throw left the whole-fleet reload part-way with providerFleetReady false, so every turn waited about two minutes and ended
//        "Engine setup is finishing". Fixed: the reload's finally sets the flag back, as the scoped reload's does; a routine run starts.
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { expect, it } from "vitest";
import { BASE, DESKTOP_HEADERS, desktopApi, home } from "./testing/index-harness.ts";
import { ownConnection } from "./testing/own-connection.ts";

const dbPath = () => join(home, ".murage", "messages.db");
/** Another writer (a second connection, as a catch-up, index build or backup copy would be) holds the write lock until release(). */
function holdLock() {
  const holder = new DatabaseSync(dbPath());
  holder.exec("PRAGMA busy_timeout=5000");
  holder.exec("BEGIN IMMEDIATE");
  let open = true;
  return () => { if (open) { open = false; holder.exec("COMMIT"); holder.close(); } };
}
function storedLines(threadId: string, text: string): number {
  const reader = new DatabaseSync(dbPath(), { readOnly: true });
  try { return Number((reader.prepare("SELECT COUNT(*) AS n FROM messages WHERE thread_id=? AND role='user' AND text=?").get(threadId, text) as { n: number }).n); }
  finally { reader.close(); }
}
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/** The whole-fleet reload of an engine-key save runs while the lock is held for longer than the speech state's 1 s wait. */
async function saveEngineKeyUnderHeldLock(key: string) {
  const release = holdLock();
  let saved: Promise<{ status: number; body: any }>;
  try {
    saved = ownConnection(`${BASE}/api/config`, "PATCH", DESKTOP_HEADERS, { xai: { key } });
    await sleep(2_500);
  } finally { release(); }
  return saved;
}

const claudeBot = async () => (await desktopApi("POST", "/api/bots", { modelSelection: { instanceId: "claude", model: "claude-sonnet-5" }, requireAvailableModel: true })).body.bot as { id: string; threadId: string };

it("SR01: after an engine-key save whose speech close met a held lock, the next owner message is accepted and stored, no restart", async () => {
  const bot = await claudeBot();
  const save = await saveEngineKeyUnderHeldLock("fixture-sr01-key-0001");
  // setup proof: the save's whole-fleet reload really met the lock in the speech close (the route reports the mandatory failure)
  expect(JSON.stringify(save.body)).toMatch(/durable_stop_failed|speech/);
  // the speech state's recovery clock ticks every second; give it two ticks with the lock free
  await sleep(2_500);
  const text = "fixture sr01 words after the save";
  const sent = await desktopApi("POST", `/api/bots/${bot.id}/messages`, { text });
  // accepted and stored, never "Murage couldn't record that message ... Try again in a moment"
  expect({ status: sent.status, noticeCode: sent.body?.noticeCode, code: sent.body?.code, stored: storedLines(bot.threadId, text) })
    .toEqual({ status: 202, noticeCode: undefined, code: undefined, stored: 1 });
}, 120_000);

it("SR02: after a whole-fleet reload that threw part-way, a routine run starts on a loaded fleet (never held on 'Engine setup is finishing')", async () => {
  const bot = await claudeBot();
  const routine = (await desktopApi("POST", "/api/routines", {
    name: "Fixture SR02 routine", prompt: "Say hello.", botId: bot.id, runOn: "ember", enabled: false,
    schedule: { type: "daily", time: "10:00", weekdays: [1] },
  })).body.routine as { id: string };
  try {
    await sleep(2_500); // a clock an earlier row armed has lapsed
    const save = await saveEngineKeyUnderHeldLock("fixture-sr02-key-0002");
    expect(JSON.stringify(save.body)).toMatch(/durable_stop_failed|speech/); // setup proof: the reload threw at the speech close
    await sleep(2_500); // the speech state's recovery clock (SR01) commits the close once the lock is free
    // a routine run never passes the speech check: it meets only the fleet (coordination admission reads providerFleetReady)
    const queued = await desktopApi("POST", `/api/routines/${routine.id}/run`);
    expect(queued.status).toBe(201);
    const runId = queued.body.run.id as string;
    const runOf = async () => ((await desktopApi("GET", "/api/routines")).body.runs as Array<{ id: string; status: string; error?: string }>).find(run => run.id === runId);
    await expect.poll(async () => { const run = await runOf(); return run?.status === "running" || run?.status === "done" || run?.status === "succeeded" || run?.status === "completed" ? "started" : `${run?.status}:${run?.error ?? ""}`; }, { timeout: 20_000 }).toBe("started");
  } finally {
    for (const run of ((await desktopApi("GET", "/api/routines")).body.runs ?? []) as Array<{ id: string }>) await desktopApi("POST", `/api/routine-runs/${run.id}/cancel`).catch(() => undefined);
    await desktopApi("DELETE", `/api/routines/${routine.id}`).catch(() => undefined);
  }
}, 120_000);
