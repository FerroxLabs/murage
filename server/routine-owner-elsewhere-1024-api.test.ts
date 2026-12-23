// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A scheduled routine runs on time beside the owner's own work (1.0.24, Sean's
// live log: "[owner-first] routine waited 20817 s (the most it may): admitted
// while the owner is typing"). End to end over real HTTP on a booted server:
//
//   - the owner typing in another conversation (the composer's typing beat)
//     does not hold a due routine back: it starts at its own slot;
//   - an owner turn running in another conversation does not hold it back;
//   - an owner turn in the routine's OWN conversation does: the run waits for
//     that turn only and starts once it ends;
//   - an owner turn in ANOTHER conversation of the routine's own bot does not
//     hold it back either;
//   - a run held past the aging bound (120 s) names its holder once in the
//     log, so a long wait in a report says what held it.
//
// Owners: this file and the routine admission (routines.ts tick, index.ts
// RoutineManager options) = q1024-ownerfirst; the owner-first gate for
// background engine work (owner-first.ts) is unchanged.
//
// HEADLESS ONLY: a throwaway temp HOME and a probed port, clear of 8799.
import { fixturePlatformEnv, stopFixtureServer } from "./testing/platform-fixtures.ts";
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { removeTempDir } from "./testing/cleanup.ts";
import { freePortBlock } from "./testing/ports.ts";
import { childEnv } from "./testing/murage-env.mjs";
import { RoutineManager } from "./routines.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLI = join(SERVER_DIR, "testing", "fake-acp-cli.ts");
/** The production spread window (index.ts dispatchStaggerMs): a run starts at its due time plus its routine's offset. */
const STAGGER_MS = 60_000;
/** The scheduler ticks every 10 s: on time is at most one tick and a little after the run's slot. */
const ON_TIME_MS = 15_000;
/** The production aging bound (routines.ts automaticAgingMs default). */
const AGING_MS = 120_000;

let base: string;
let desktopHeaders: Record<string, string> = {};
let child: ChildProcess;
let home: string;
let ownerGate: string;
let ownGate: string;
let sameBotGate: string;
let longGate: string;
let stderr = "";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const request = async (method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { ...desktopHeaders, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => null) };
};
const runsOf = async (routineId: string) => ((await request("GET", "/api/routines")).body.runs as any[]).filter(run => run.routineId === routineId);
async function poll<T>(read: () => Promise<T | null | undefined>, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await sleep(250);
  }
}

async function makeBot(name: string, instanceId: string) {
  const created = await request("POST", "/api/bots", { name, modelSelection: { instanceId, model: "fake-model" } });
  expect(created.status).toBe(201);
  expect((await request("PATCH", `/api/bots/${created.body.bot.id}`, { computer: "off", browser: false, composio: false })).status).toBe(200);
  return created.body.bot as { id: string; threadId: string };
}

/** A routine due a few seconds from now; returns it with its slot (due time plus its own spread offset). */
async function dueSoon(botId: string, name: string, routineId?: string) {
  let id = routineId;
  if (!id) {
    const created = await request("POST", "/api/routines", { name, prompt: `${name} report`, botId, enabled: false, permissionMode: "ask",
      schedule: { type: "interval", everyMinutes: 600, anchorAt: Date.now() + 3_600_000 } });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    id = created.body.routine.id as string;
  }
  const at = Date.now() + 3_000;
  const patched = await request("PATCH", `/api/routines/${id}`, { enabled: true, schedule: { type: "once", at } });
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  return { id: id!, at, slot: at + RoutineManager.staggerOffset(id!, STAGGER_MS) };
}

/** The owner's composer beat every 2 s (the client sends one at most every 5 s while typing), until `until`. */
async function typeUntil(botId: string, threadId: string, until: () => boolean) {
  while (!until()) {
    expect((await request("POST", `/api/bots/${botId}/typing`, { threadId })).status).toBe(200);
    await sleep(2_000);
  }
}

/** Waits past the slot for the routine's run to start; returns its lateness from the slot, or null. */
async function startedLateness(routineId: string, slot: number) {
  const run = await poll(async () => (await runsOf(routineId)).find(item => item.startedAt !== undefined) ?? null, Math.max(0, slot - Date.now()) + ON_TIME_MS + 10_000);
  return run ? Number(run.startedAt) - slot : null;
}

describe("a due routine beside the owner's own work", () => {
  beforeAll(async () => {
    const port = await freePortBlock([0, 1], 19_311, 200);
    base = `http://127.0.0.1:${port}`;
    chmodSync(FAKE_CLI, 0o755);
    home = mkdtempSync(join(tmpdir(), "murage-owner-elsewhere-"));
    expect(home.startsWith(tmpdir())).toBe(true);
    ownerGate = join(home, "owner-turn.release");
    ownGate = join(home, "own-thread.release");
    sameBotGate = join(home, "same-bot.release");
    longGate = join(home, "long-hold.release");
    writeFileSync(ownGate, "open");
    writeFileSync(longGate, "open");
    writeFileSync(join(home, "fake-engine-setup.mjs"), "globalThis[Symbol.for('murage.hostPower.testUnwrapped')] = true;\n");
    mkdirSync(join(home, ".murage"), { recursive: true });
    const engine = (gate?: string) => ({ driver: "grokAgent", config: { cli: FAKE_CLI, fullAuto: false },
      environment: { FAKE_ACP_MODE: "echo-gated", FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_READY_METHOD: "_x.ai/mcp_initialized", FAKE_ACP_MCP_LIST: "all:ready", ...(gate ? { FAKE_ACP_GATE_FILE: gate } : {}) } });
    // quick: answers at once; held: an owner turn that stays running until its gate file exists; own: the routine's own engine, gated by a file the test opens and closes
    writeFileSync(join(home, ".murage", "config.json"), JSON.stringify({ instances: { quick: engine(), held: engine(ownerGate), own: engine(ownGate), sameBot: engine(sameBotGate), long: engine(longGate) } }));
    child = spawn(process.execPath, ["--import", pathToFileURL(join(home, "fake-engine-setup.mjs")).href, join(SERVER_DIR, "index.ts")], {
      windowsHide: true,
      cwd: join(SERVER_DIR, ".."),
      env: childEnv({ ...fixturePlatformEnv(), ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, NODE_ENV: "test",
        MURAGE_PORT: String(port), MURAGE_WEBHOOK_PORT: String(port + 1), MURAGE_ALLOW_DEV_DESKTOP_SECRET: "1" }),
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    child.stderr!.on("data", (c) => (stderr += c));
    child.stdout!.on("data", (c) => (stderr += c));
    const deadline = Date.now() + 30_000;
    for (;;) {
      try { if ((await fetch(`${base}/api/health`)).ok) break; } catch { /* not up yet */ }
      if (Date.now() > deadline) throw new Error(`server never came up. stderr:\n${stderr.slice(-3000)}`);
      await sleep(150);
    }
    const proof = await request("GET", "/api/desktop-secret");
    expect(proof.status).toBe(200);
    desktopHeaders = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
  }, 60_000);

  afterAll(async () => {
    if (child) await stopFixtureServer(child);
    if (home) await removeTempDir(home);
  });

  it("the owner typing in another conversation: the routine starts at its slot", async () => {
    const owner = await makeBot("Typist", "quick");
    const worker = await makeBot("Hourly", "quick");
    const routine = await dueSoon(worker.id, "Typing beside");
    let stop = false;
    const typing = typeUntil(owner.id, owner.threadId, () => stop);
    const lateness = await startedLateness(routine.id, routine.slot);
    stop = true;
    await typing;
    expect(lateness, `the routine was held while the owner typed elsewhere. log: ${stderr.split("\n").filter(line => line.includes("owner-first")).slice(-4).join(" | ")}`).not.toBeNull();
    expect(lateness!).toBeLessThanOrEqual(ON_TIME_MS);
  }, 150_000);

  it("an owner turn running in another conversation: the routine starts at its slot", async () => {
    const owner = await makeBot("Talker", "held");
    const worker = await makeBot("Daily", "quick");
    expect((await request("POST", `/api/bots/${owner.id}/messages`, { threadId: owner.threadId, text: "a long question" })).status).toBe(202);
    const routine = await dueSoon(worker.id, "Turn beside");
    const lateness = await startedLateness(routine.id, routine.slot);
    // the owner's turn was running the whole time
    expect((await request("GET", `/api/threads/${owner.threadId}/messages?limit=50`)).body.messages.some((m: any) => /echo:/.test(String(m.text ?? "")))).toBe(false);
    writeFileSync(ownerGate, "done");
    expect(lateness, `the routine was held behind an owner turn in another conversation. log: ${stderr.split("\n").filter(line => line.includes("owner-first")).slice(-4).join(" | ")}`).not.toBeNull();
    expect(lateness!).toBeLessThanOrEqual(ON_TIME_MS);
  }, 150_000);

  it("an owner turn in the routine's own conversation: the run waits for that turn only", async () => {
    const worker = await makeBot("Weekly", "own");
    const routine = await dueSoon(worker.id, "Own thread");
    // the first run opens the routine's own conversation and finishes (its engine's gate is open)
    const first = await poll(async () => (await runsOf(routine.id)).find(run => run.status === "completed") ?? null, Math.max(0, routine.slot - Date.now()) + 40_000);
    expect(first, `first run never completed. stderr: ${stderr.slice(-1500)}`).not.toBeNull();
    const threadId = first.threadId as string;
    expect(threadId).toBeTruthy();
    // the owner talks in that conversation, and the turn stays running
    rmSync(ownGate, { force: true });
    expect((await request("POST", `/api/bots/${worker.id}/messages`, { threadId, text: "while you are here" })).status).toBe(202);
    const next = await dueSoon(worker.id, "Own thread", routine.id);
    await sleep(Math.max(0, next.slot - Date.now()) + ON_TIME_MS + 5_000);
    const waiting = (await runsOf(routine.id)).filter(run => run.id !== first.id);
    expect(waiting).toHaveLength(1);
    expect(waiting[0]).toMatchObject({ status: "queued" });
    expect(waiting[0].startedAt).toBeUndefined();
    // the owner's turn ends: the run starts right after it, in the same conversation
    const ended = Date.now();
    writeFileSync(ownGate, "open");
    const started = await poll(async () => (await runsOf(routine.id)).find(run => run.id === waiting[0].id && run.startedAt !== undefined) ?? null, ON_TIME_MS + 10_000);
    expect(started, `the run never started after the owner's turn ended. stderr: ${stderr.slice(-1500)}`).not.toBeNull();
    expect(started.threadId).toBe(threadId);
    expect(Number(started.startedAt) - ended).toBeLessThanOrEqual(ON_TIME_MS);
  }, 200_000);

  it("an owner turn in another conversation of the routine's own bot: the routine starts at its slot", async () => {
    const bot = await makeBot("Both", "sameBot");
    // the owner's turn in the bot's main conversation stays running the whole time
    expect((await request("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "a long question" })).status).toBe(202);
    const routine = await dueSoon(bot.id, "Same bot beside");
    const lateness = await startedLateness(routine.id, routine.slot);
    expect((await request("GET", `/api/threads/${bot.threadId}/messages?limit=50`)).body.messages.some((m: any) => /echo:/.test(String(m.text ?? "")))).toBe(false);
    writeFileSync(sameBotGate, "done");
    expect(lateness, `the routine was held behind an owner turn in another conversation of its bot. log: ${stderr.split("\n").filter(line => line.includes("owner-first")).slice(-4).join(" | ")}`).not.toBeNull();
    expect(lateness!).toBeLessThanOrEqual(ON_TIME_MS);
  }, 150_000);

  it("a run held past the aging bound names what holds it in the log", async () => {
    const worker = await makeBot("Nightly", "long");
    const routine = await dueSoon(worker.id, "Long hold");
    const first = await poll(async () => (await runsOf(routine.id)).find(run => run.status === "completed") ?? null, Math.max(0, routine.slot - Date.now()) + 40_000);
    expect(first, `first run never completed. stderr: ${stderr.slice(-1500)}`).not.toBeNull();
    // the owner talks in the routine's own conversation and the turn stays running past the aging bound
    rmSync(longGate, { force: true });
    expect((await request("POST", `/api/bots/${worker.id}/messages`, { threadId: first.threadId, text: "a long talk" })).status).toBe(202);
    const next = await dueSoon(worker.id, "Long hold", routine.id);
    const held = await poll(async () => {
      const run = (await runsOf(routine.id)).find(item => item.id !== first.id);
      return run && stderr.includes(`[routines] run ${run.id} of routine ${routine.id} has waited `) ? run : null;
    }, Math.max(0, next.at - Date.now()) + AGING_MS + ON_TIME_MS + 15_000);
    // two more ticks: the holder is named once, not on every tick
    if (held) await sleep(25_000);
    const named = stderr.split("\n").filter(line => line.includes(`of routine ${routine.id} has waited`));
    writeFileSync(longGate, "open");
    expect(held, `no log line named what held the run past the aging bound. routines log: ${stderr.split("\n").filter(line => line.includes("[routines]")).slice(-4).join(" | ")}`).not.toBeNull();
    expect(held).toMatchObject({ status: "queued" });
    expect(named).toHaveLength(1);
    expect(named[0]).toMatch(/has waited (\d+) s past its due time: its own conversation has a live turn$/);
    expect(Number(/has waited (\d+) s/.exec(named[0])![1])).toBeGreaterThanOrEqual(AGING_MS / 1000);
  }, 300_000);
});
