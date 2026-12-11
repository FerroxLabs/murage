// H68 "Keep an eye on my day" (Sean 11-06): ON by default for the Chief once Gmail or Calendar is connected, after the
// first run is finished. Entry point: the real GET /api/connectors/connected on a booted server with a fake broker.
// Owners: server/day-watch.ts + this file = q1026-small-firstrun; the onboarding flow it must not touch = its own lanes.
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer } from "../scripts/control-murage.ts";
import { SETUP_STEPS, emptySetupState } from "../shared/setup.ts";
import { classifyRoutineOutbound } from "./routine-outbound.ts";

const PROOF = "ab".repeat(32);
const OWNER = "a".repeat(16);
const NAME = "Keep an eye on my day";
const gmail = { gmail: { connected: true, status: "ACTIVE", accounts: [{ id: "acct-a1", alias: "alpha", status: "ACTIVE" }] } };
const headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": PROOF, "content-type": "application/json" };

type Fixture = Awaited<ReturnType<typeof launchVerificationServer>>;
interface Box { fixture: Fixture; broker: ReturnType<typeof createServer>; services: Record<string, unknown>; unreadable?: boolean; held?: Array<() => void> }

async function boot(seedFiles?: Record<string, string>, extraInstrumentation = ""): Promise<Box> {
  const box = { services: {} } as Box;
  box.broker = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    if (req.url?.endsWith("/health")) return void res.end(JSON.stringify({ ready: true }));
    if (req.url?.endsWith("/v1/connectors/connected")) {
      // Held: with nothing remembered the server stops waiting at 3 s and the route reads the list as unknown (null).
      if (box.unreadable) return void (box.held ??= []).push(() => res.end(JSON.stringify({ services: box.services })));
      return void res.end(JSON.stringify({ services: box.services }));
    }
    res.statusCode = 404; res.end("{}");
  });
  await new Promise<void>(resolve => box.broker.listen(0, "127.0.0.1", resolve));
  const port = (box.broker.address() as { port: number }).port;
  const ctl = mkdtempSync(join(tmpdir(), "h68-day-watch-"));
  writeFileSync(join(ctl, "owner.json"), JSON.stringify({ owner: OWNER }));
  const moduleUrl = new URL("./composio.ts", import.meta.url).href;
  box.fixture = await launchVerificationServer(process.env, undefined, { seedFiles, env: { MURAGE_COMPANION_TOKEN: "c".repeat(64) }, instrumentationSource: `
    ${extraInstrumentation /* first: counted-fs copies node:fs when composio.ts loads below */}
    process.env.MURAGE_DEV_DESKTOP_SECRET = ${JSON.stringify(PROOF)};
    process.env.MURAGE_MCP_COMMIT_TOKEN = ${JSON.stringify(PROOF)};
    const { primeBrokerReadiness, noteConnectorUse } = await import(${JSON.stringify(moduleUrl)});
    process.env.MURAGE_FLUX_COMPOSIO_BROKER_URL = "http://127.0.0.1:${port}/composio";
    process.env.MURAGE_FLUX_COMPOSIO_BROKER_TOKEN = ${JSON.stringify("c".repeat(64))};
    process.env.MURAGE_FLUX_COMPOSIO_OWNER = ${JSON.stringify(OWNER)};
    await primeBrokerReadiness();
    noteConnectorUse();
  ` });
  return box;
}

async function close(box: Box | undefined) {
  await box?.fixture?.close();
  await new Promise<void>(resolve => box?.broker ? box.broker.close(() => resolve()) : resolve());
}

async function api(box: Box, method: string, path: string, body?: unknown) {
  const response = await fetch(`${box.fixture.info.url}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, body: await response.json().catch(() => ({})) as Record<string, any> };
}

/** The route the app calls at every start (src/App.tsx preloadConnectedApps), until the broker's list is known. */
async function readConnected(box: Box): Promise<void> {
  const deadline = Date.now() + 8_000;
  for (;;) {
    const read = await api(box, "GET", "/api/connectors/connected?force=1");
    expect(read.status).toBe(200);
    if (read.body.known === true || Date.now() > deadline) return;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

async function dayWatches(box: Box): Promise<Array<Record<string, any>>> {
  const listed = await api(box, "GET", "/api/routines");
  expect(listed.status).toBe(200);
  return (listed.body.routines as Array<Record<string, any>>).filter(routine => routine.name === NAME);
}

/** The count once the route's background step has had time to finish. */
async function settledCount(box: Box): Promise<number> {
  let last = -1;
  for (let stable = 0, i = 0; stable < 4 && i < 60; i++) {
    const now = (await dayWatches(box)).length;
    stable = now === last ? stable + 1 : 0;
    last = now;
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  return last;
}

async function chief(box: Box): Promise<Record<string, any>> {
  const bots = await api(box, "GET", "/api/bots");
  return (bots.body.bots as Array<Record<string, any>>).find(bot => bot.chiefOfStaff === true)!;
}

const notices = (bot: Record<string, any>) => ((bot.messages ?? []) as Array<{ text?: string }>).filter(message => /keep an eye on your day/i.test(message.text ?? ""));

/** Finish the first run the way a person can: pass over every step and keep backups off. */
async function finishFirstRun(box: Box): Promise<void> {
  expect((await api(box, "GET", "/api/setup")).status).toBe(200);
  for (const step of SETUP_STEPS) expect((await api(box, "POST", "/api/setup/skip", { step })).status).toBe(200);
  expect((await api(box, "POST", "/api/setup/backup", { choice: "off" })).status).toBe(200);
  const view = await api(box, "GET", "/api/setup");
  expect(view.body.complete, "setup: the first run must be finished before the rows run").toBe(true);
}

describe("H68 a fresh install that finished its first run", () => {
  let box: Box;
  beforeAll(async () => { box = await boot(); await finishFirstRun(box); }, 180_000);
  afterAll(async () => { await close(box); });

  it("W1 nothing connected: no routine", async () => {
    box.services = {};
    await readConnected(box);
    expect(await settledCount(box)).toBe(0);
  });

  it("W2 Gmail becomes connected: one enabled 07:00 routine for the Chief, one notice, no run", async () => {
    box.services = gmail;
    await readConnected(box);
    expect(await settledCount(box)).toBe(1);
    const [routine] = await dayWatches(box);
    const owner = await chief(box);
    expect(routine).toMatchObject({ botId: owner.id, enabled: true, schedule: { type: "daily", time: "07:00" } });
    const runs = (await api(box, "GET", "/api/routines")).body.runs as Array<{ routineId: string }>;
    expect(runs.filter(run => run.routineId === routine.id)).toEqual([]);
    expect(notices(owner)).toHaveLength(1);
  });

  it("W3 read 10 more times and 2 at once: still one routine and one notice", async () => {
    for (let i = 0; i < 10; i++) await readConnected(box);
    await Promise.all([readConnected(box), readConnected(box)]);
    expect(await settledCount(box)).toBe(1);
    expect(notices(await chief(box))).toHaveLength(1);
  });

  it("W4 the owner deletes it: never given again", async () => {
    const [routine] = await dayWatches(box);
    expect((await api(box, "DELETE", `/api/routines/${routine.id}`)).status).toBe(200);
    for (let i = 0; i < 3; i++) await readConnected(box);
    expect(await settledCount(box)).toBe(0);
  });
});

describe("H68 never during onboarding (Sean 12-10)", () => {
  let box: Box;
  beforeAll(async () => { box = await boot(); }, 180_000);
  afterAll(async () => { await close(box); });

  it("W5 Gmail connected while the first run is still open: no routine, no notice", async () => {
    expect((await api(box, "GET", "/api/setup")).body.complete).not.toBe(true);
    box.services = gmail;
    await readConnected(box);
    expect(await settledCount(box)).toBe(0);
    expect(notices(await chief(box))).toHaveLength(0);
  });
});

describe("H68 an install from before this build (D3 waits for Sean)", () => {
  let box: Box;
  beforeAll(async () => {
    const state = emptySetupState(Date.now() - 86_400_000);
    for (const step of SETUP_STEPS) state.steps[step] = { done: false, skipped: true, at: Date.now() - 86_400_000 };
    box = await boot({ "setup.json": JSON.stringify(state) });
  }, 180_000);
  afterAll(async () => { await close(box); });

  it("W6 email already connected at update: not switched on", async () => {
    await api(box, "POST", "/api/setup/backup", { choice: "off" });
    expect((await api(box, "GET", "/api/setup")).body.complete, "setup: finished before this build").toBe(true);
    box.services = gmail;
    await readConnected(box);
    expect(await settledCount(box)).toBe(0);
  });
});

describe("H68 a new install is recorded as new at boot, not at its first connected-app read", () => {
  let box: Box;
  beforeAll(async () => { box = await boot(); }, 180_000);
  afterAll(async () => { await close(box); });

  it("W7 before any connected-app read (connectors never answered, the person quits): the folder already says new", async () => {
    const record = (() => { try { return JSON.parse(readFileSync(join(box.fixture.info.dataDir, "day-watch.json"), "utf8")); } catch { return null; } })();
    expect(record).toEqual({ preexisting: false });
  });
});

describe("H68 the second start of a new install", () => {
  let box: Box;
  beforeAll(async () => {
    const state = emptySetupState(Date.now() - 60_000);
    for (const step of SETUP_STEPS) state.steps[step] = { done: false, skipped: true, at: Date.now() - 60_000 };
    box = await boot({ "setup.json": JSON.stringify(state), "day-watch.json": JSON.stringify({ preexisting: false }) });
  }, 180_000);
  afterAll(async () => { await close(box); });

  it("W8 setup.json is on disk now, but the boot record says new: Gmail connected makes the routine", async () => {
    await api(box, "POST", "/api/setup/backup", { choice: "off" });
    expect((await api(box, "GET", "/api/setup")).body.complete, "setup: finished").toBe(true);
    box.services = gmail;
    await readConnected(box);
    expect(await settledCount(box)).toBe(1);
  });
});

describe("H68 an owner routine that shares the name is never taken over (Astra pre-check pass 2 High)", () => {
  let box: Box;
  beforeAll(async () => { box = await boot(); await finishFirstRun(box); }, 180_000);
  afterAll(async () => { await close(box); });

  it("W9 the owner already has a routine called Keep an eye on my day: H68 makes its own enabled 07:00 brief beside it", async () => {
    const owner = await chief(box);
    const made = await api(box, "POST", "/api/routines", { botId: owner.id, name: NAME, prompt: "A short note on my day.", schedule: { type: "daily", time: "09:30", weekdays: [1, 2, 3, 4, 5] } });
    expect(made.status, "setup: the owner's own routine").toBe(201);
    box.services = gmail;
    await readConnected(box);
    await readConnected(box);
    expect((await dayWatches(box)).filter(routine => routine.enabled === true && routine.schedule?.time === "07:00")).toHaveLength(1);
    expect(await settledCount(box)).toBe(2);
    expect(notices(await chief(box))).toHaveLength(1);
  });
});

describe("H68 an owner routine with exactly H68's name, prompt and time is never taken over either (Astra :22834)", () => {
  let box: Box;
  let briefPrompt = "";
  beforeAll(async () => {
    const probe = await boot();
    try {
      expect((await api(probe, "GET", "/api/setup")).status).toBe(200);
      const made = await api(probe, "POST", "/api/setup/routine", { template: "brief" });
      expect(made.status, "setup: read the brief's prompt from a first-run brief").toBe(201);
      briefPrompt = (await api(probe, "GET", "/api/routines")).body.routines.find((routine: Record<string, any>) => routine.id === made.body.routineId).prompt;
    } finally { await close(probe); }
    box = await boot();
    await finishFirstRun(box);
  }, 240_000);
  afterAll(async () => { await close(box); });

  it("W9b the owner's own copy of the brief, named Keep an eye on my day at 07:00 every day: H68 still makes its own", async () => {
    const owner = await chief(box);
    const mine = await api(box, "POST", "/api/routines", { botId: owner.id, name: NAME, prompt: briefPrompt, schedule: { type: "daily", time: "07:00", weekdays: [0, 1, 2, 3, 4, 5, 6] } });
    expect(mine.status, "setup: the owner's own routine").toBe(201);
    box.services = gmail;
    await readConnected(box);
    await readConnected(box);
    expect(await settledCount(box)).toBe(2);
    expect(notices(await chief(box))).toHaveLength(1);
  });
});

/** A real crash at the worst moment: once the flag file is in the data folder, the server is killed the instant the
 *  routine journal line holding this routine is fsynced, before anything after the create can run. Fires once. */
const CRASH_AFTER_ROUTINE_SAVED = `
    const fs = (await import("node:fs")).default;
    const { syncBuiltinESMExports } = await import("node:module");
    const flag = process.env.MURAGE_DATA_DIR + "/crash-after-day-watch";
    const { writeSync, fsyncSync } = fs;
    let armed = false;
    fs.writeSync = function (fd, data, ...rest) {
      const written = writeSync(fd, data, ...rest);
      if (fs.existsSync(flag) && Buffer.from(typeof data === "string" ? data : data.buffer ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength) : []).toString().includes(${JSON.stringify(NAME)})) armed = true;
      return written;
    };
    fs.fsyncSync = function (fd) {
      fsyncSync(fd);
      if (armed) { fs.rmSync(flag); process.kill(process.pid, "SIGKILL"); }
    };
    syncBuiltinESMExports();
`;

describe("H68 the server dies right after the routine is saved, then starts again (Astra pre-check pass 3 High)", () => {
  let box: Box;
  beforeAll(async () => { box = await boot(undefined, CRASH_AFTER_ROUTINE_SAVED); await finishFirstRun(box); }, 180_000);
  afterAll(async () => { await close(box); });

  it("W11 killed after the routine reached disk, restarted, read again: still one routine", async () => {
    writeFileSync(join(box.fixture.info.dataDir, "crash-after-day-watch"), "");
    box.services = gmail;
    await readConnected(box).catch(() => undefined);
    const child = box.fixture.child;
    for (let i = 0; i < 100 && child.exitCode === null && child.signalCode === null; i++) await new Promise(resolve => setTimeout(resolve, 100));
    expect(child.signalCode, "setup: the server was killed right after the routine was saved").toBe("SIGKILL");
    await box.fixture.restart();
    for (let i = 0; i < 3; i++) await readConnected(box);
    expect(await settledCount(box)).toBe(1);
    expect(notices(await chief(box))).toHaveLength(1);
  }, 180_000);
});

describe("H68 the owner deletes it, then the server starts again (design 6.5 W4, Astra pre-check r4 High)", () => {
  let box: Box;
  beforeAll(async () => { box = await boot(); await finishFirstRun(box); }, 180_000);
  afterAll(async () => { await close(box); });

  it("W12 deleted, read again, restarted, read again: never given again", async () => {
    box.services = gmail;
    await readConnected(box);
    expect(await settledCount(box)).toBe(1);
    const [routine] = await dayWatches(box);
    expect((await api(box, "DELETE", `/api/routines/${routine.id}`)).status).toBe(200);
    for (let i = 0; i < 3; i++) await readConnected(box);
    expect(await settledCount(box)).toBe(0);
    await box.fixture.restart();
    for (let i = 0; i < 3; i++) await readConnected(box);
    expect(await settledCount(box)).toBe(0);
  }, 180_000);
});

describe("H68 the connected list cannot be read, then can (design 6.5 W6)", () => {
  let box: Box;
  // Held from the start, so no list is ever remembered before the reads under test.
  beforeAll(async () => { box = await boot(); box.unreadable = true; await finishFirstRun(box); }, 180_000);
  afterAll(async () => { await close(box); });

  it("W6b the broker's list is unreadable while Gmail is connected: nothing; readable at the next read: the routine", async () => {
    box.services = gmail;
    for (let i = 0; i < 2; i++) await api(box, "GET", "/api/connectors/connected?force=1");
    expect(await settledCount(box)).toBe(0);
    box.unreadable = false;
    for (const answer of box.held?.splice(0) ?? []) answer();
    let known = false;
    for (const deadline = Date.now() + 30_000; !known && Date.now() < deadline; await new Promise(resolve => setTimeout(resolve, 250))) {
      known = (await api(box, "GET", "/api/connectors/connected?force=1")).body.known === true;
    }
    expect(known, "setup: the list is readable again").toBe(true);
    expect(await settledCount(box)).toBe(1);
  }, 180_000);
});

describe("H68 the routine only tells the owner (design 6.5 W7)", () => {
  let box: Box;
  beforeAll(async () => { box = await boot(); await finishFirstRun(box); }, 180_000);
  afterAll(async () => { await close(box); });

  it("W7b the routine the route made is not outbound by the production classifier", async () => {
    box.services = gmail;
    await readConnected(box);
    expect(await settledCount(box)).toBe(1);
    const [routine] = await dayWatches(box);
    // The routine's own facts only: delivery to the owner's own thread, no write tool mounted (design 6.5, routine-outbound.ts:20).
    expect(classifyRoutineOutbound(routine as never, { writeToolsMounted: false, deliversToOwnOnly: true })).toEqual({ outbound: false, reasons: [] });
  });
});

describe("H68 the brief was already picked in the first run (design 6.5 W5)", () => {
  let box: Box;
  beforeAll(async () => {
    box = await boot();
    expect((await api(box, "GET", "/api/setup")).status).toBe(200);
    expect((await api(box, "POST", "/api/setup/routine", { template: "brief" })).status, "setup: the first run's brief").toBe(201);
    await finishFirstRun(box);
  }, 180_000);
  afterAll(async () => { await close(box); });

  it("W13 Gmail connected after the first run made the brief: no second routine, no notice", async () => {
    const before = (await api(box, "GET", "/api/routines")).body.routines.length;
    box.services = gmail;
    for (let i = 0; i < 3; i++) await readConnected(box);
    expect(await settledCount(box)).toBe(0);
    expect((await api(box, "GET", "/api/routines")).body.routines).toHaveLength(before);
    expect(notices(await chief(box))).toHaveLength(0);
  });
});

describe("H68 the first run's records are left as they are while it is open (Astra pre-check High 1)", () => {
  let box: Box;
  beforeAll(async () => { box = await boot(); }, 180_000);
  afterAll(async () => { await close(box); });

  it("W10 Gmail connected during the first run: setup.json and setup-backup.json are byte-for-byte unchanged by the reads", async () => {
    // The Chief is seated by the first setup read. Then the owner gives a name in Settings, which nothing saves into the
    // checklist yet: a read that derives the first run would mark hello done and write setup.json now.
    expect((await api(box, "GET", "/api/setup")).status).toBe(200);
    expect((await api(box, "PUT", "/api/config", { profile: { name: "Alex" } })).status, "setup: the owner's name").toBe(200);
    const bytes = (name: string) => { try { return readFileSync(join(box.fixture.info.dataDir, name), "utf8"); } catch { return null; } };
    const before = [bytes("setup.json"), bytes("setup-backup.json")];
    box.services = gmail;
    for (let i = 0; i < 3; i++) await readConnected(box);
    await settledCount(box);
    expect([bytes("setup.json"), bytes("setup-backup.json")]).toEqual(before);
    expect((await api(box, "GET", "/api/setup")).body.complete, "setup: the first run is still open").not.toBe(true);
  });
});
