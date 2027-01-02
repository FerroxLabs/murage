// H68 "Keep an eye on my day" (Sean 11-06): offered to the Chief once Gmail or Calendar is connected, after the
// first run is finished. Entry point: the real GET /api/connectors/connected on a booted server with a fake broker.
// Owners: server/day-watch.ts + this file = q1026-small-firstrun; the onboarding flow it must not touch = its own lanes.
import { childExit, selfKillExit } from "./testing/self-kill.ts";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { FAKE_ENGINE_NAME } from "../scripts/control-murage.ts";
import { SETUP_STEPS, emptySetupState } from "../shared/setup.ts";
import { classifyRoutineOutbound } from "./routine-outbound.ts";
import { validInstallationMessagePayload } from "./installation-message-validation.ts";
import { activateInstallation, reviewInstallation } from "./installation-activation.ts";
import { writeInstallationArchive } from "./installation-archive.ts";
import { restoreInstallation } from "./installation-restore.ts";
import { NAME, gmail, work, type Fixture, type BrokerOptions, type Box, boot, close, api, readConnected, turnOnWatch, dayWatches, settledCount, chief, notices, finishFirstRun, CRASH_AFTER_ROUTINE_SAVED } from "./testing/day-watch-fixture.ts";

describe("H68 a fresh install that finished its first run", () => {
  let box: Box;
  beforeAll(async () => { box = await boot(); await finishFirstRun(box); }, 180_000);
  afterAll(async () => { await close(box); });

  it("W1 nothing connected: no routine", async () => {
    box.services = {};
    await readConnected(box);
    expect(await settledCount(box)).toBe(0);
  });

  it("W2 Gmail becomes connected and the owner agrees: one enabled 08:00 routine for the Chief, one notice, no run", async () => {
    box.services = gmail;
    await readConnected(box);
    await turnOnWatch(box);
    expect(await settledCount(box)).toBe(1);
    const [routine] = await dayWatches(box);
    const owner = await chief(box);
    expect(routine).toMatchObject({ botId: owner.id, enabled: true, schedule: { type: "daily", time: "08:00", weekdays: [0, 1, 2, 3, 4, 5, 6] } });
    const runs = (await api(box, "GET", "/api/routines")).body.runs as Array<{ routineId: string }>;
    expect(runs.filter(run => run.routineId === routine.id)).toEqual([]);
    expect(notices(owner)).toHaveLength(1);
    expect(notices(owner)[0]).toMatchObject({ text: expect.stringContaining("08:00"), murage: { routineId: routine.id } });
  });

  it("W3 read 10 more times and 2 at once: still one routine and one notice", async () => {
    for (let i = 0; i < 10; i++) await readConnected(box);
    await Promise.all([readConnected(box), readConnected(box)]);
    expect(await settledCount(box)).toBe(1);
    expect(notices(await chief(box))).toHaveLength(1);
  });

  it("A8 stopping the announced brief survives another connection", async () => {
    const [routine] = await dayWatches(box);
    expect((await api(box, "PATCH", `/api/routines/${routine.id}`, { enabled: false })).status).toBe(200);
    await readConnected(box);
    expect(await dayWatches(box)).toMatchObject([{ id: routine.id, enabled: false }]);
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

  it("W8 setup.json is on disk now, but the boot record says new: Gmail connected offers the routine", async () => {
    await api(box, "POST", "/api/setup/backup", { choice: "off" });
    expect((await api(box, "GET", "/api/setup")).body.complete, "setup: finished").toBe(true);
    box.services = gmail;
    await readConnected(box);
    await turnOnWatch(box);
    expect(await settledCount(box)).toBe(1);
  });
});

describe("H68 an owner routine that shares the name is never taken over (Astra pre-check pass 2 High)", () => {
  let box: Box;
  beforeAll(async () => { box = await boot(); await finishFirstRun(box); }, 180_000);
  afterAll(async () => { await close(box); });

  it("W9 the owner already has a routine called Keep an eye on my day: H68 makes its own enabled 08:00 brief beside it", async () => {
    const owner = await chief(box);
    const made = await api(box, "POST", "/api/routines", { botId: owner.id, name: NAME, prompt: "A short note on my day.", schedule: { type: "daily", time: "09:30", weekdays: [1, 2, 3, 4, 5] } });
    expect(made.status, "setup: the owner's own routine").toBe(201);
    box.services = gmail;
    await readConnected(box);
    await readConnected(box);
    await turnOnWatch(box);
    expect((await dayWatches(box)).filter(routine => routine.enabled === true && routine.schedule?.time === "08:00")).toHaveLength(1);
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

  it("W9b the owner's own copy of the brief, named Keep an eye on my day at 08:00 every day: H68 still makes its own", async () => {
    const owner = await chief(box);
    const mine = await api(box, "POST", "/api/routines", { botId: owner.id, name: NAME, prompt: briefPrompt, schedule: { type: "daily", time: "08:00", weekdays: [0, 1, 2, 3, 4, 5, 6] } });
    expect(mine.status, "setup: the owner's own routine").toBe(201);
    box.services = gmail;
    await readConnected(box);
    await readConnected(box);
    await turnOnWatch(box);
    expect(await settledCount(box)).toBe(2);
    expect((await dayWatches(box)).map(r => r.schedule)).toEqual(Array(2).fill({ type: "daily", time: "08:00", weekdays: [0, 1, 2, 3, 4, 5, 6] }));
    expect(notices(await chief(box))).toHaveLength(1);
  });
});

describe("H68 the server dies right after the routine is saved, then starts again (Astra pre-check pass 3 High)", () => {
  let box: Box;
  beforeAll(async () => { box = await boot(undefined, CRASH_AFTER_ROUTINE_SAVED); await finishFirstRun(box); }, 180_000);
  afterAll(async () => { await close(box); });

  it("W11 killed after the routine reached disk, restarted, read again: still one routine", async () => {
    box.services = gmail;
    await readConnected(box);
    writeFileSync(join(box.fixture.info.dataDir, "crash-after-day-watch"), "");
    await api(box, "POST", "/api/routines/day-watch", { threadId: (await chief(box)).threadId, choice: "turn-on" }).catch(() => undefined);
    const child = box.fixture.child;
    for (let i = 0; i < 100 && child.exitCode === null && child.signalCode === null; i++) await new Promise(resolve => setTimeout(resolve, 100));
    expect(childExit(child), "setup: the server was killed right after the routine was saved").toEqual(selfKillExit);
    expect(existsSync(join(box.fixture.info.dataDir, "crash-after-day-watch"))).toBe(false);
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
    await turnOnWatch(box);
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
  beforeAll(async () => {
    // Setup waits for the full broker request. Keep its inventory unknown without starting a transport backoff.
    box = await boot(undefined, "", { services: {}, unreadable: "missing" });
    await finishFirstRun(box);
    box.unreadable = true;
  }, 180_000);
  afterAll(async () => { await close(box); });

  it("W6b the broker's list is unreadable while Gmail is connected: nothing; readable at the next read: the routine", async () => {
    box.services = gmail;
    const read = () => api(box, "GET", "/api/connectors/connected?force=1");
    for (let i = 0; i < 2; i++) {
      expect(await read()).toMatchObject({ status: 200, body: { known: false, revalidating: true } });
    }
    expect(await settledCount(box)).toBe(0);
    box.unreadable = false;
    for (const answer of box.held?.splice(0) ?? []) answer();
    expect(await read()).toMatchObject({ status: 200, body: { known: true, services: { gmail: { connected: true } } } });
    await turnOnWatch(box);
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
    await turnOnWatch(box);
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
    const saved = (await api(box, "GET", "/api/routines")).body.routines;
    const before = saved.length;
    expect(saved).toMatchObject([{ schedule: { type: "daily", time: "08:00", weekdays: [0, 1, 2, 3, 4, 5, 6] } }]);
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

describe("H68d a one-time offer after upgrading", () => {
  const calendar = { googlecalendar: gmail.gmail };
  const offerId = "day-watch-upgrade-offer";
  let box: Box | undefined;

  async function upgraded(apps: Record<string, unknown>, instrumentation = "", completeness: boolean | null = true, broker: BrokerOptions = {}): Promise<Box> {
    const state = emptySetupState(Date.now() - 86_400_000);
    for (const step of SETUP_STEPS) state.steps[step] = { done: false, skipped: true, at: Date.now() - 86_400_000 };
    box = await boot({ "setup.json": JSON.stringify(state) }, instrumentation, { services: apps, complete: completeness ?? undefined, ...broker });
    await api(box, "POST", "/api/setup/backup", { choice: "off" });
    expect((await api(box, "GET", "/api/setup")).body.complete, "fixture first run complete").toBe(true);
    return box;
  }

  afterEach(async () => { await close(box); box = undefined; });

  async function offerRows(box: Box) {
    return ((await chief(box)).messages as Array<{ id: string; text?: string; card: unknown }>).filter(message => message.id === offerId || message.text === NAME);
  }

  async function offers(box: Box) { return (await offerRows(box)).map(message => message.card); }

  async function waitForCrash(child: Fixture["child"]) {
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 2_000);
        child.once("exit", () => { clearTimeout(timer); resolve(); });
      });
    }
    return childExit(child);
  }

  async function answer(box: Box, choice: "turn-on" | "not-now", options: { unsigned?: boolean; threadId?: string } = {}) {
    const path = "/api/routines/day-watch";
    const body = { choice, threadId: options.threadId ?? (await chief(box)).threadId };
    if (!options.unsigned) return (await api(box, "POST", path, body)).status;
    const response = await fetch(box.fixture.info.url + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    await response.text();
    return response.status;
  }

  it.each([["Gmail", gmail], ["Calendar", calendar]] as const)("a fresh %s connection waits for the owner's yes", async (_label, services) => {
    box = await boot();
    await finishFirstRun(box);
    box.services = services;
    await readConnected(box, true);
    expect(await dayWatches(box)).toEqual([]);
    expect(await offers(box)).toMatchObject([{ options: ["Turn on", "Not now"] }]);
    expect(await answer(box, "turn-on")).toBe(200);
    await box.fixture.restart();
    expect(await dayWatches(box)).toMatchObject([{ enabled: true, schedule: { time: "08:00" } }]);
    expect(await offers(box)).toMatchObject([{ answered: "Turn on" }]);
  }, 180_000);

  // The old automatic path wrote the same notice, routine and setup marker, without the offer.
  async function legacyDefault(edited = false, instrumentation = "") {
    const current = await upgraded(gmail, instrumentation);
    await readConnected(current, true);
    expect(await answer(current, "turn-on")).toBe(200);
    await current.fixture.restart(); // creation receipts expire on restart
    const [routine] = await dayWatches(current);
    if (edited) {
      for (const time of ["08:45", "07:00"]) {
        expect((await api(current, "PATCH", "/api/routines/" + routine!.id, { schedule: { ...routine!.schedule, time } })).status).toBe(200);
      }
    }
    await current.fixture.stop();
    const dir = current.fixture.info.dataDir;
    const db = new DatabaseSync(join(dir, "messages.db"));
    try { db.prepare("DELETE FROM messages WHERE id = ?").run(offerId); }
    finally { db.close(); }
    // The automatic default ran at 07:00. New briefs start at 08:00.
    const saved = join(dir, "routines.json");
    const store = JSON.parse(readFileSync(saved, "utf8"));
    store.routines.find((row: { id: string }) => row.id === routine!.id).schedule.time = "07:00";
    writeFileSync(saved, JSON.stringify(store));
    writeFileSync(join(dir, "day-watch.json"), JSON.stringify({ preexisting: false }));
    return { current, routine: routine! };
  }

  it("pauses a recovered automatic watch when the crash preceded its notice", async () => {
    const current = await upgraded(gmail);
    const { id: botId, threadId } = await chief(current);
    await current.fixture.stop();
    const dir = current.fixture.info.dataDir;
    const setup = join(dir, "setup.json");
    writeFileSync(setup, JSON.stringify({ ...JSON.parse(readFileSync(setup, "utf8")), briefRoutineId: "day-watch-pending" }));
    writeFileSync(join(dir, "day-watch.json"), JSON.stringify({ preexisting: false }));
    const { RoutineManager } = await import("./routines.ts");
    const manager = new RoutineManager({ file: join(dir, "routines.json"), botState: () => "ready", createTask: () => null, startTurn: async () => { throw Error("unexpected turn"); } });
    const routine = manager.create({
      name: NAME, prompt: "Check my morning", target: "bot", botId, runOn: "ember", enabled: true,
      schedule: { type: "daily", time: "07:00", weekdays: [0, 1, 2, 3, 4, 5, 6] },
    }, {
      requestId: "day-watch-" + botId, messageId: "day-watch-notice", botId, threadId, action: "create", fingerprintVersion: 1,
      fingerprint: createHash("sha256").update(JSON.stringify(["day-watch", botId, NAME, "07:00"])).digest("hex"),
    });
    manager.stop();
    await current.fixture.restart();
    expect(JSON.parse(readFileSync(setup, "utf8")).briefRoutineId).toBe(routine.id);
    expect(await dayWatches(current)).toMatchObject([{ id: routine.id, enabled: false, nextRunAt: null }]);
    await current.fixture.restart();
    expect(await offers(current)).toMatchObject([{ options: ["Yes, keep it", "No, stop it"] }]);
  }, 180_000);

  it("leaves a previously edited default alone even if it is back at 07:00", async () => {
    const { current, routine } = await legacyDefault(true);
    await current.fixture.restart();
    expect(await dayWatches(current)).toMatchObject([{ id: routine.id, enabled: true, schedule: { time: "07:00" } }]);
    expect(await offers(current)).toEqual([]);
  }, 180_000);

  it("a stale yes cannot undo an edit made after the pause", async () => {
    const { current, routine } = await legacyDefault();
    await current.fixture.restart();
    expect((await api(current, "PATCH", "/api/routines/" + routine.id, { prompt: "Just my notes." })).status).toBe(200);
    await current.fixture.restart();
    expect(await answer(current, "turn-on")).toBe(409);
    expect(await dayWatches(current)).toMatchObject([{ id: routine.id, enabled: false, prompt: "Just my notes." }]);
  }, 180_000);

  it("a crash after resume settles the original question on restart", async () => {
    const { current, routine } = await legacyDefault(false, CRASH_AFTER_ROUTINE_SAVED);
    await current.fixture.restart();
    const child = current.fixture.child;
    writeFileSync(join(current.fixture.info.dataDir, "crash-after-day-watch"), "");
    await answer(current, "turn-on").catch(() => undefined);
    expect(await waitForCrash(child)).toEqual(selfKillExit);
    await current.fixture.restart();
    expect(await dayWatches(current)).toMatchObject([{ id: routine.id, enabled: true }]);
    expect(await offers(current)).toMatchObject([{ answered: "Yes, keep it", options: [] }]);
  }, 180_000);

  it.each(["turn-on", "not-now"] as const)("pauses the old default at boot and asks once until %s", async choice => {
    const { current, routine } = await legacyDefault();
    await current.fixture.restart();
    expect(await dayWatches(current)).toMatchObject([{ id: routine.id, enabled: false, nextRunAt: null }]);
    await current.fixture.restart();
    await readConnected(current);
    expect(await offers(current)).toMatchObject([{
      title: "Shall I keep writing your morning note at 7:00?", options: ["Yes, keep it", "No, stop it"],
    }]);
    expect(await answer(current, "turn-on", { unsigned: true })).toBe(404);
    expect(await answer(current, "turn-on", { threadId: "other" })).toBe(404);
    expect(await dayWatches(current)).toMatchObject([{ id: routine.id, enabled: false }]);
    expect(await answer(current, choice)).toBe(200);
    await current.fixture.restart();
    const keep = choice === "turn-on";
    expect(await answer(current, choice)).toBe(200);
    expect(await answer(current, keep ? "not-now" : "turn-on")).toBe(409);
    expect(await dayWatches(current)).toMatchObject([{ id: routine.id, enabled: keep, prompt: routine.prompt, nextRunAt: keep ? expect.any(Number) : null }]);
    expect(await offers(current)).toMatchObject([{ answered: keep ? "Yes, keep it" : "No, stop it", options: [] }]);
  }, 180_000);

  it.each([["Gmail", gmail], ["Calendar", calendar]] as const)("D1 %s offers once across reads and a restart without creating or running a routine", async (_name, apps) => {
    const box = await upgraded(apps);
    await Promise.all([readConnected(box), readConnected(box)]);
    await box.fixture.restart();
    await readConnected(box);
    const routineList = await api(box, "GET", "/api/routines");
    const rows = await offerRows(box);
    expect({ offers: rows.map(message => message.card), backupReadable: rows.map(validInstallationMessagePayload), routines: await dayWatches(box), runs: routineList.body.runs }).toMatchObject({
      offers: [{ title: NAME, options: ["Turn on", "Not now"] }], backupReadable: [true], routines: [], runs: [],
    });
  }, 180_000);

  it("Turn on after a failed routine save still works on the same offer after restart", async () => {
    const current = await upgraded(gmail);
    await readConnected(current);
    const dir = join(current.fixture.info.dataDir, "events", "routine-runs");
    if (existsSync(dir)) renameSync(dir, dir + ".saved");
    writeFileSync(dir, "blocked");
    const threadId = (await chief(current)).threadId;
    try {
      const result = await api(current, "POST", "/api/routines/day-watch", { threadId, choice: "turn-on" });
      expect.soft(result.body.error).toBe("This routine isn't set up yet. Try again.");
      expect.soft(notices(await chief(current))).toHaveLength(0);
    } finally {
      rmSync(dir);
      if (existsSync(dir + ".saved")) renameSync(dir + ".saved", dir);
    }
    await current.fixture.restart();
    expect(await dayWatches(current)).toEqual([]);
    expect(await offers(current)).toMatchObject([{ options: ["Turn on", "Not now"] }]);
    expect(await answer(current, "turn-on")).toBe(200);
    expect(await dayWatches(current)).toMatchObject([{ enabled: true }]);
    expect(notices(await chief(current))).toHaveLength(1);
  }, 120_000);

  it("ready-made turn-on says when and which balance before the first run", async () => {
    const current = await upgraded(gmail);
    await readConnected(current);
    const result = await api(current, "POST", "/api/routines/day-watch", { threadId: (await chief(current)).threadId, choice: "turn-on" });
    expect(result.body).toMatchObject({ nextRunAt: expect.any(Number), billing: expect.stringMatching(/^(unknown|own-key|own-subscription|flux)$/) });
    expect(result.body.nextRunAt).toBe((await dayWatches(current))[0]!.nextRunAt);
  }, 90000);

  it("D2 only the signed owner on the matching Chief thread can turn on the 08:00 routine", async () => {
    const box = await upgraded(gmail);
    const beforeOffer = await answer(box, "turn-on");
    await readConnected(box);
    const badChoice = (await api(box, "POST", "/api/routines/day-watch", { threadId: (await chief(box)).threadId, choice: "unrecognized" })).status;
    const unsigned = await answer(box, "turn-on", { unsigned: true });
    const wrongThread = await answer(box, "turn-on", { threadId: "another-thread" });
    const before = await settledCount(box);
    const [first, second] = await Promise.all([answer(box, "turn-on"), answer(box, "turn-on")]);
    const routineList = await api(box, "GET", "/api/routines");
    expect({
      routines: await dayWatches(box), runs: routineList.body.runs, before, beforeOffer, badChoice, unsigned, wrongThread, first, second, offers: await offers(box),
    }).toMatchObject({
      routines: [{ botId: (await chief(box)).id, enabled: true, schedule: { type: "daily", time: "08:00", weekdays: [0, 1, 2, 3, 4, 5, 6] } }],
      runs: [], before: 0, beforeOffer: 404, badChoice: 400, unsigned: 404, wrongThread: 404, first: 200, second: 200, offers: [{ answered: "Turn on", options: [] }],
    });
  }, 180_000);

  it("D3 Not now stays settled after restart and rejects a later Turn on for that offer", async () => {
    const box = await upgraded(calendar);
    await readConnected(box);
    await answer(box, "not-now");
    await box.fixture.restart();
    await readConnected(box);
    const later = await answer(box, "turn-on");
    expect({ offers: await offers(box), routines: await dayWatches(box), later }).toMatchObject({
      offers: [{ answered: "Not now", options: [] }], routines: [], later: 409,
    });
  }, 180_000);

  it("D4 a crash at the durable routine commit keeps one routine, and retry closes the same offer", async () => {
    const box = await upgraded(gmail, CRASH_AFTER_ROUTINE_SAVED);
    await readConnected(box);
    writeFileSync(join(box.fixture.info.dataDir, "crash-after-day-watch"), "");
    const child = box.fixture.child;
    await answer(box, "turn-on").catch(() => undefined);
    const killed = await waitForCrash(child);
    expect(existsSync(join(box.fixture.info.dataDir, "crash-after-day-watch"))).toBe(false);
    await box.fixture.restart();
    await readConnected(box);
    const retried = await answer(box, "turn-on");
    const routines = await dayWatches(box);
    const setup = JSON.parse(readFileSync(join(box.fixture.info.dataDir, "setup.json"), "utf8"));
    expect({ count: routines.length, recoveredMarker: Boolean(routines[0] && routines[0].id === setup.briefRoutineId), killed, retried, offers: await offers(box) }).toMatchObject({
      count: 1, recoveredMarker: true, killed: selfKillExit, retried: 200, offers: [{ answered: "Turn on", options: [] }],
    });
  }, 180_000);

  it("D5 first successful inventory empty: a later connection still needs a yes", async () => {
    const box = await upgraded({});
    await readConnected(box);
    const before = { offers: await offers(box), routines: await dayWatches(box) };
    box.services = gmail;
    await readConnected(box);
    expect({ before, offers: await offers(box), count: await settledCount(box) }).toMatchObject({
      before: { offers: [], routines: [] }, offers: [{ options: ["Turn on", "Not now"] }], count: 0,
    });
    await turnOnWatch(box);
    expect(await settledCount(box)).toBe(1);
  }, 180_000);

  it.each([["unknown", false], ["cached empty", true]] as const)("D6 %s inventory leaves the upgrade undecided until a connected app is known", async (_name, known) => {
    const box = await upgraded({});
    box.unreadable = true;
    box.services = gmail;
    if (!known) {
      await box.fixture.stop();
      rmSync(join(box.fixture.info.dataDir, "connected-apps-inventory.json"), { force: true });
      await box.fixture.restart();
    }
    const unknown = await api(box, "GET", "/api/connectors/connected?force=1");
    const before = { known: unknown.body.known, revalidating: unknown.body.revalidating, routines: await dayWatches(box), offers: await offers(box) };
    box.unreadable = false;
    for (const reply of box.held?.splice(0) ?? []) reply();
    await readConnected(box, true);
    expect({ before, routines: await dayWatches(box), offers: await offers(box) }).toMatchObject({
      before: { known, revalidating: true, routines: [], offers: [] }, routines: [], offers: [{ title: NAME }],
    });
  }, 180_000);

  it("D7 an upgrade with unfinished setup offers only after it finishes", async () => {
    box = await boot({ "setup.json": JSON.stringify(emptySetupState(Date.now() - 86_400_000)) });
    expect((await api(box, "GET", "/api/setup")).body.complete).not.toBe(true);
    box.services = gmail;
    await readConnected(box);
    const before = await offers(box);
    await finishFirstRun(box);
    await readConnected(box);
    expect({ before, after: await offers(box), routines: await dayWatches(box) }).toMatchObject({
      before: [], after: [{ title: NAME }], routines: [],
    });
  }, 180_000);

  it.each(["before", "after"] as const)("D8 a kill %s writing the offer marker still leaves exactly one card", async (stage) => {
    const box = await upgraded(gmail, `
      const fs = (await import("node:fs")).default;
      const { syncBuiltinESMExports } = await import("node:module");
      const { join } = await import("node:path");
      const { dataDirLeasePaths } = await import(${JSON.stringify(new URL("./data-dir-lease.ts", import.meta.url).href)});
      const dir = dataDirLeasePaths(process.env.MURAGE_DATA_DIR).canonicalDataDir;
      const { renameSync } = fs;
      const marker = join(dir, "day-watch.json");
      const flag = join(dir, "crash-after-day-watch-offer");
      fs.renameSync = function (from, to) {
        const cutting = to === marker && fs.existsSync(flag) && JSON.parse(fs.readFileSync(from, "utf8")).offeredThreadId;
        if (!cutting || ${JSON.stringify(stage)} === "after") renameSync(from, to);
        if (cutting) {
          fs.unlinkSync(flag);
          process.kill(process.pid, "SIGKILL");
        }
      };
      syncBuiltinESMExports();
    `);
    writeFileSync(join(box.fixture.info.dataDir, "crash-after-day-watch-offer"), "");
    const child = box.fixture.child;
    await readConnected(box).catch(() => undefined);
    const killed = await waitForCrash(child);
    expect(existsSync(join(box.fixture.info.dataDir, "crash-after-day-watch-offer"))).toBe(false);
    expect(Boolean(JSON.parse(readFileSync(join(box.fixture.info.dataDir, "day-watch.json"), "utf8")).offeredThreadId)).toBe(stage === "after");
    await box.fixture.restart();
    await readConnected(box);
    expect({ killed, offers: await offers(box), routines: await dayWatches(box) }).toMatchObject({
      killed: selfKillExit, offers: [{ title: NAME }], routines: [],
    });
  }, 180_000);


  it("D9 a brief already chosen in setup suppresses the upgrade offer", async () => {
    box = await boot();
    expect((await api(box, "GET", "/api/setup")).status).toBe(200);
    expect((await api(box, "POST", "/api/setup/routine", { template: "brief" })).status).toBe(201);
    await finishFirstRun(box);
    await box.fixture.stop();
    rmSync(join(box.fixture.info.dataDir, "day-watch.json"));
    box.services = gmail;
    await box.fixture.restart();
    await readConnected(box);
    const chosen = { offers: await offers(box), routines: (await api(box, "GET", "/api/routines")).body.routines.length };
    await close(box);
    box = undefined;
    const eligible = await upgraded(gmail);
    await readConnected(eligible);
    expect({ chosen, eligible: await offers(eligible) }).toMatchObject({
      chosen: { offers: [], routines: 1 }, eligible: [{ title: NAME }],
    });
  }, 180_000);

  it.each([["gmail", true], ["googlecalendar", false]] as const)("D10 an expired %s connection still requires owner consent after reconnecting", async (slug, hasAccount) => {
    const box = await upgraded({
      [slug]: { connected: false, status: "EXPIRED", accounts: hasAccount ? [{ id: "acct-old", status: "EXPIRED" }] : [] },
    });
    const earlier = await api(box, "GET", "/api/connectors/connected?force=1");
    const before = { reconnect: earlier.body.services?.[slug]?.needsReconnect, offers: await offers(box), routines: await dayWatches(box) };
    box.services = { [slug]: gmail.gmail };
    await readConnected(box, true);
    expect({ before, after: await offers(box), routines: await dayWatches(box) }).toMatchObject({
      before: { reconnect: true, offers: [], routines: [] }, after: [{ title: NAME }], routines: [],
    });
  }, 180_000);

  it.each([["partial", false], ["unattested", null]] as const)("D11 a %s empty inventory cannot authorize a later routine", async (_label, completeness) => {
    const box = await upgraded({}, "", completeness);
    await readConnected(box, true);
    const before = { offers: await offers(box), routines: await dayWatches(box) };
    box.complete = true;
    box.services = gmail;
    await readConnected(box, true);
    expect({ before, after: await offers(box), routines: await dayWatches(box) }).toMatchObject({
      before: { offers: [], routines: [] }, after: [{ title: NAME }], routines: [],
    });
  }, 180_000);

  it.each([
    { rejected: false, withoutOwnerProof: false },
    { rejected: true, withoutOwnerProof: false },
    { rejected: true, withoutOwnerProof: true },
  ])("D12 a different connector owner's existing account requires consent (previous token rejected: $rejected, without owner proof: $withoutOwnerProof)", async ({ rejected, withoutOwnerProof }) => {
    const box = await upgraded({}, `
      const { applyManagedBrokerMessage } = await import(${JSON.stringify(new URL("./composio.ts", import.meta.url).href)});
      process.once("message", message => process.send(applyManagedBrokerMessage(message)));
    `, true, { withoutOwnerProof });
    await readConnected(box, true);
    const dataDir = box.fixture.info.dataDir;
    const inventoryFile = join(dataDir, "connected-apps-inventory.json");
    const before = JSON.parse(readFileSync(inventoryFile, "utf8"));
    expect(before.services).toEqual({});
    if (rejected) {
      box.rejectToken = true;
      expect((await api(box, "GET", "/api/connectors/connected?force=1")).status).toBe(401);
      box.rejectToken = false;
    }
    const { port } = box.broker.address() as { port: number };
    const url = `http://127.0.0.1:${port}/composio`;
    const applied = once(box.fixture.child, "message");
    box.fixture.child.send({
      type: "murage:managed-composio", access: null, fluxBrokerUrl: url,
      fluxAccess: { url, token: "d".repeat(64) }, fluxOwner: "b".repeat(16),
    });
    const [accepted] = await applied;
    expect(accepted).toBe(true);
    box.services = gmail;
    await readConnected(box, true);
    const after = JSON.parse(readFileSync(inventoryFile, "utf8"));
    expect(after.owner).not.toBe(before.owner);
    // Only a replacement without previous owner proof rekeys the old list after a rejection.
    expect(after.scope === before.scope).toBe(rejected && withoutOwnerProof);
    expect(after.services.gmail.connected).toBe(true);
    expect({ offers: await offers(box), routines: await dayWatches(box) }).toMatchObject({
      offers: [{ options: ["Turn on", "Not now"] }], routines: [],
    });
  }, 180_000);

  async function withRestored(box: Box, verify: () => Promise<void>) {
    const dir = box.fixture.info.dataDir;
    const scratch = mkdtempSync(join(tmpdir(), "day-watch-restore-"));
    let restored: Awaited<ReturnType<typeof restoreInstallation>> | undefined;
    try {
      await box.fixture.stop();
      const archive = join(scratch, "backup.zip");
      const saved = await writeInstallationArchive(dir, archive);
      restored = await restoreInstallation(dir, archive, saved.sha256);
      expect(existsSync(join(dir, "day-watch.json"))).toBe(false);
      const review = reviewInstallation(dir);
      activateInstallation(dir, review.reviewHash, { acknowledgedNotice: true });
      const fixtureFiles = [".verification-instrumentation.mjs", ".verification-instrumentation.body.mjs"];
      if (process.platform !== "win32") fixtureFiles.push(FAKE_ENGINE_NAME);
      for (const file of fixtureFiles) {
        copyFileSync(join(restored.previousDataDir!, file), join(dir, file));
      }
      box.services = {};
      await box.fixture.restart();
      await verify();
    } finally {
      if (restored?.previousDataDir) rmSync(restored.previousDataDir, { recursive: true, force: true });
      if (restored) rmSync(restored.receipt, { force: true });
      rmSync(scratch, { recursive: true, force: true });
    }
  }

  async function readRestoredEmpty(box: Box) {
    const read = await api(box, "GET", "/api/connectors/connected?force=1");
    expect(read.body).toMatchObject({ known: true, revalidating: false, services: {} });
    expect(Object.keys(read.body.services)).toEqual([]);
  }

  it("keeps a generated paper and its recorded decision through restore and forgets the deleted Chief's paper", async () => {
    const box = await upgraded(gmail, `process.env.FAKE_CLAUDE_ONE_SHOT_TEXT = JSON.stringify({
      advice: "Review quantities.", cards: [{record: 1, recommendation: "Confirm the order."}]
    });`, true, { answer: () => ({ messages: [{ messageId: "order", subject: "Ceramic order" }] }) });
    const former = await chief(box);
    const dir = box.fixture.info.dataDir;
    const { briefRoot } = await import("./morning-brief.ts");
    const { BriefTracker, ending } = await import("./brief-tracker.ts");
    const install = await api(box, "POST", "/api/routines", { readyMade: "morning-brief", sources: work });
    const start = await api(box, "POST", "/api/routines/" + install.body.routine.id + "/run");
    const read = async () => (await api(box, "GET", "/api/routines")).body.runs.find((r: any) => r.id === start.body.run.id);
    await expect.poll(async () => (await read()).status, { timeout: 60000 }).toMatch(/^(failed|completed)$/);
    const paperId = (await read()).paperId;
    expect(paperId).toBeTruthy();
    const paper = join(briefRoot(dir, former.id), paperId + ".html");
    const tracker = new BriefTracker(dir, former.id);
    let id: string;
    try { expect(tracker.open()).toEqual([]); id = JSON.parse(String(tracker.build(paperId)?.data)).cards[0].id; } finally { tracker.close(); }
    const text = ["Morning brief answers", "Build: " + paperId, "DONE", "- 1. Ceramic order [" + id + "]", ending].join("\n");
    const paste = () => api(box, "POST", "/api/bots/" + former.id + "/messages", { text, threadId: former.threadId });
    expect((await paste()).body.report).toContain("1. Done");
    const configPath = join(dir, "config.json");
    const verification = JSON.parse(readFileSync(configPath, "utf8")).instances.verification;
    const instances = await api(box, "GET", "/api/instances");
    const model = instances.body.instances.find((entry: { instanceId: string }) => entry.instanceId === "verification").models.options[0].id;
    const added = await api(box, "POST", "/api/bots", { name: "Replacement", modelSelection: { instanceId: "verification", model } });
    expect(added.status).toBe(201);
    await withRestored(box, async () => {
      expect(readFileSync(paper, "utf8")).toContain("Ceramic order");
      expect((await paste()).body.replay).toBe(true);
      const restored = new BriefTracker(dir, former.id);
      try { expect(restored.show(id)?.status).toBe("done"); } finally { restored.close(); }
      // Restore removes custom engine paths. Reconnect the practice engine before handing over the Chief.
      await box.fixture.stop();
      const config = JSON.parse(readFileSync(configPath, "utf8"));
      config.instances.verification = verification;
      writeFileSync(configPath, JSON.stringify(config));
      await box.fixture.restart();
      const preview = await api(box, "GET", "/api/chief-transfer/preview?from=" + former.id + "&to=" + added.body.bot.id);
      expect((await api(box, "POST", "/api/chief-transfer", { fence: preview.body.fence, move: [] })).status).toBe(200);
      expect((await api(box, "DELETE", "/api/bots/" + former.id)).status).toBe(200);
      expect(existsSync(paper)).toBe(false);
      const after = new BriefTracker(dir, former.id);
      try {
        expect(after.show(id)).toBeUndefined();
        expect(after.latest()).toBeUndefined();
      } finally { after.close(); }
    });
  }, 180_000);

  it("D13 a real backup restore preserves Not now through a connector reconnect", async () => {
    const box = await upgraded(gmail);
    await readConnected(box, true);
    expect(await answer(box, "not-now")).toBe(200);
    await withRestored(box, async () => {
      await readRestoredEmpty(box);
      expect(await offers(box)).toMatchObject([{ answered: "Not now", options: [] }]);
      box.services = gmail;
      await readConnected(box, true);
      const turnOn = await answer(box, "turn-on");
      const notNow = await answer(box, "not-now");
      expect({ routines: await dayWatches(box), offers: await offers(box), turnOn, notNow }).toMatchObject({
        routines: [], offers: [{ answered: "Not now", options: [] }], turnOn: 409, notNow: 200,
      });
    });
  }, 180_000);

  it.each(["answer", "marker"] as const)("D14 Not now cannot succeed after the Turn on %s write fails in the same process", async (fault) => {
    const box = await upgraded(gmail, fault === "marker" ? `
      const fs = (await import("node:fs")).default;
      const { syncBuiltinESMExports } = await import("node:module");
      const { join } = await import("node:path");
      const { dataDirLeasePaths } = await import(${JSON.stringify(new URL("./data-dir-lease.ts", import.meta.url).href)});
      const { renameSync } = fs;
      const dir = dataDirLeasePaths(process.env.MURAGE_DATA_DIR).canonicalDataDir;
      fs.renameSync = function (from, to) {
        if (to === join(dir, "setup.json") && fs.existsSync(join(dir, "fail-brief-marker"))) {
          const id = JSON.parse(fs.readFileSync(from, "utf8")).briefRoutineId;
          if (id && id !== "day-watch-pending") throw new Error("fixture marker write failed");
        }
        return renameSync(from, to);
      };
      syncBuiltinESMExports();
    ` : "");
    await readConnected(box, true);
    const pid = box.fixture.info.pid;
    const db = new DatabaseSync(join(box.fixture.info.dataDir, "messages.db"), { timeout: 5000 });
    try {
      const failMarker = join(box.fixture.info.dataDir, "fail-brief-marker");
      if (fault === "marker") writeFileSync(failMarker, "");
      else db.exec(`CREATE TRIGGER day_watch_answer_fault BEFORE UPDATE ON messages
        WHEN OLD.id = '${offerId}' BEGIN SELECT RAISE(ABORT, 'fixture answer write failed'); END`);
      expect(await answer(box, "turn-on")).toBe(500);
      const [routine] = await dayWatches(box);
      expect(routine?.enabled).toBe(true);
      const setup = JSON.parse(readFileSync(join(box.fixture.info.dataDir, "setup.json"), "utf8"));
      expect(setup.briefRoutineId).toBe(fault === "marker" ? "day-watch-pending" : routine.id);
      expect(await offers(box)).toMatchObject([{ options: ["Turn on", "Not now"] }]);
      if (fault === "marker") rmSync(failMarker);
      else db.exec("DROP TRIGGER day_watch_answer_fault");
      if (fault === "marker") {
        const retry = await api(box, "POST", "/api/setup/routine", { template: "brief" });
        expect(retry.status).toBe(409);
        expect((await api(box, "GET", "/api/routines")).body.routines).toMatchObject([{ id: routine.id }]);
      }
      const decline = await answer(box, "not-now");
      expect({ decline, pid: box.fixture.info.pid, routines: await dayWatches(box), offers: await offers(box) }).toMatchObject({
        decline: 409, pid, routines: [{ enabled: true }], offers: [{ options: ["Turn on", "Not now"] }],
      });
    } finally { db.close(); }
  }, 180_000);

  async function readFallbackAfterEmpty(box: Box) {
    const before = await api(box, "GET", "/api/connectors/connected?force=1");
    expect(before.body).toMatchObject({ broker: "flux", known: true, revalidating: false, services: {} });
    box.fluxUnavailable = true;
    expect((await api(box, "GET", "/api/connectors/connected?force=1")).status).toBe(404);
    const fallback = await api(box, "GET", "/api/connectors/connected?force=1");
    expect(fallback.body).toMatchObject({ broker: "legacy", known: true, revalidating: false, services: { gmail: { connected: true } } });
  }

  it.each(["upgrade", "first run"] as const)("D15 %s cannot activate from a fallback broker's existing connection", async (install) => {
    if (install === "upgrade") box = await upgraded({}, "", true, { legacyServices: gmail });
    else {
      box = await boot(undefined, "", { services: {}, legacyServices: gmail });
      await finishFirstRun(box);
    }
    await readFallbackAfterEmpty(box);
    expect(await dayWatches(box), "fallback must not schedule the routine").toEqual([]);
    if (install === "first run") expect(await offers(box)).toEqual([]);
  }, 180_000);

  it("D16 a deleted former Chief's declined offer cannot activate after a real restore", async () => {
    const box = await upgraded(gmail);
    await readConnected(box, true);
    expect(await answer(box, "not-now")).toBe(200);
    expect(await offers(box)).toMatchObject([{ answered: "Not now", options: [] }]);
    const former = await chief(box);
    const instances = await api(box, "GET", "/api/instances");
    const model = instances.body.instances.find((entry: { instanceId: string }) => entry.instanceId === "verification").models.options[0].id;
    const added = await api(box, "POST", "/api/bots", { name: "Replacement", modelSelection: { instanceId: "verification", model } });
    expect(added.status).toBe(201);
    const replacement = added.body.bot.id;
    const preview = await api(box, "GET", `/api/chief-transfer/preview?from=${former.id}&to=${replacement}`);
    expect(preview.status).toBe(200);
    expect((await api(box, "POST", "/api/chief-transfer", { fence: preview.body.fence, move: [] })).status).toBe(200);
    expect((await api(box, "DELETE", `/api/bots/${former.id}`)).status).toBe(200);
    expect((await chief(box)).id).toBe(replacement);
    expect((await api(box, "GET", "/api/setup")).body).toMatchObject({ chiefBotId: replacement, complete: true });
    const db = new DatabaseSync(join(box.fixture.info.dataDir, "messages.db"), { readOnly: true, timeout: 5000 });
    try { expect(db.prepare("SELECT id FROM messages WHERE id = ?").get(offerId)).toBeUndefined(); }
    finally { db.close(); }
    await withRestored(box, async () => {
      await readRestoredEmpty(box);
      expect((await chief(box)).id).toBe(replacement);
      expect(await offers(box)).toEqual([]);
      box.services = gmail;
      const reconnected = await api(box, "GET", "/api/connectors/connected?force=1");
      expect(reconnected.body).toMatchObject({ known: true, revalidating: false, services: { gmail: { connected: true } } });
      expect({ routines: await dayWatches(box), offers: await offers(box), turnOn: await answer(box, "turn-on") }).toEqual({
        routines: [], offers: [], turnOn: 404,
      });
    });
  }, 180_000);

  it("D17 a fallback's empty inventory cannot authorize a connection on the primary broker", async () => {
    const box = await upgraded({}, "", true, { legacyServices: {} });
    box.fluxUnavailable = true;
    expect((await api(box, "GET", "/api/connectors/connected?force=1")).status).toBe(404);
    const fallback = await api(box, "GET", "/api/connectors/connected?force=1");
    expect(fallback.body).toMatchObject({ broker: "legacy", known: true, revalidating: false, services: {} });
    const inventoryFile = join(box.fixture.info.dataDir, "connected-apps-inventory.json");
    const before = JSON.parse(readFileSync(inventoryFile, "utf8"));
    box.fluxUnavailable = false;
    box.services = gmail;
    await box.fixture.restart();
    const primary = await api(box, "GET", "/api/connectors/connected?force=1");
    expect(primary.body).toMatchObject({ broker: "flux", known: true, revalidating: false, services: { gmail: { connected: true } } });
    const after = JSON.parse(readFileSync(inventoryFile, "utf8"));
    expect({ owner: after.owner, scope: after.scope }).toEqual({ owner: before.owner, scope: before.scope });
    expect({ routines: await dayWatches(box), offers: await offers(box) }, "fallback cannot attest an empty primary inventory").toMatchObject({
      routines: [], offers: [{ options: ["Turn on", "Not now"] }],
    });
  }, 180_000);

  it("D18 a saved empty-inventory decision without broker attestation requires consent", async () => {
    const box = await upgraded({});
    await readConnected(box, true);
    const dir = box.fixture.info.dataDir;
    const { owner, scope } = JSON.parse(readFileSync(join(dir, "connected-apps-inventory.json"), "utf8"));
    writeFileSync(join(dir, "day-watch.json"), JSON.stringify({
      preexisting: true, connectedAtUpgrade: false, emptyInventoryIdentity: `${owner}:${scope}`,
    }));
    box.services = gmail;
    await readConnected(box, true);
    expect({ routines: await dayWatches(box), offers: await offers(box) }, "older empty evidence lacks broker attestation").toMatchObject({
      routines: [], offers: [{ options: ["Turn on", "Not now"] }],
    });
  }, 180_000);

  it("D19 a fallback connection cannot activate while the primary token is missing", async () => {
    box = await boot(undefined, `
      const { applyManagedBrokerMessage } = await import(${JSON.stringify(new URL("./composio.ts", import.meta.url).href)});
      process.once("message", message => process.send(applyManagedBrokerMessage(message)));
    `, { services: {}, legacyServices: gmail });
    await finishFirstRun(box);
    const { port } = box.broker.address() as { port: number };
    const applied = once(box.fixture.child, "message");
    box.fixture.child.send({
      type: "murage:managed-composio", legacyClaim: { state: "conflict" },
      fluxBrokerUrl: `http://127.0.0.1:${port}/composio`, fluxAccess: null,
      access: { url: `http://127.0.0.1:${port}/legacy`, token: "d".repeat(64) },
    });
    const [accepted] = await applied;
    expect(accepted).toBe(true);
    const fallback = await api(box, "GET", "/api/connectors/connected?force=1");
    expect(fallback.body).toMatchObject({ broker: "legacy", known: true, revalidating: false, services: { gmail: { connected: true } } });
    expect(await dayWatches(box), "missing primary token cannot authorize the Worker inventory").toEqual([]);
  }, 180_000);

  it("D20 the signed owner can turn on the 08:00 routine after the fallback offer", async () => {
    const box = await upgraded({}, "", true, { legacyServices: gmail });
    await readFallbackAfterEmpty(box);
    const owner = await chief(box);
    const choices = await offers(box);
    const before = await dayWatches(box);
    const status = await answer(box, "turn-on");
    const routines = await dayWatches(box);
    expect({ status, choices, before, count: routines.length, routines, offers: await offers(box) }).toMatchObject({
      status: 200, choices: [{ options: ["Turn on", "Not now"] }], before: [], count: 1,
      routines: [{ botId: owner.id, enabled: true, schedule: { type: "daily", time: "08:00", weekdays: [0, 1, 2, 3, 4, 5, 6] } }],
      offers: [{ answered: "Turn on", options: [] }],
    });
  }, 180_000);

  it("D21 an eligible restored upgrade gets its first offer after fallback returned empty", async () => {
    const box = await upgraded(gmail, "", true, { legacyServices: {} });
    expect(await offers(box)).toEqual([]);
    await withRestored(box, async () => {
      box.services = gmail;
      box.fluxUnavailable = true;
      expect((await api(box, "GET", "/api/connectors/connected?force=1")).status).toBe(404);
      const fallback = await api(box, "GET", "/api/connectors/connected?force=1");
      expect(fallback.body).toMatchObject({ broker: "legacy", known: true, revalidating: false, services: {} });
      expect(Object.keys(fallback.body.services)).toEqual([]);
      box.fluxUnavailable = false;
      await box.fixture.restart();
      const primary = await api(box, "GET", "/api/connectors/connected?force=1");
      expect(primary.body).toMatchObject({ broker: "flux", known: true, revalidating: false, services: { gmail: { connected: true } } });
      expect({ offers: await offers(box), routines: await dayWatches(box) }, "first offer on an eligible restored upgrade").toMatchObject({
        offers: [{ options: ["Turn on", "Not now"] }], routines: [],
      });
    });
  }, 180_000);

  it.each([["gmail", gmail], ["googlecalendar", calendar]] as const)("D22 cached %s after Worker retirement offers once on upgrade without activation", async (slug, apps) => {
    const box = await upgraded({}, "", true, { legacyServices: apps, workerOnly: true });
    expect((await api(box, "GET", "/api/setup")).body.connectedJobApps).toEqual([slug]);
    // A status poll observes retirement without refreshing the list saved by setup.
    expect((await api(box, "GET", `/api/connectors?services=${slug}`)).status).toBe(410);
    const requests: string[] = [];
    box.broker.on("request", req => requests.push(req.url ?? ""));
    expect(await offers(box)).toEqual([]);
    expect(await dayWatches(box)).toEqual([]);

    for (let read = 0; read < 2; read++) {
      const panel = await api(box, "GET", "/api/connectors/connected");
      expect(panel.status).toBe(200);
      expect(panel.body).toMatchObject({
        broker: null, migration: { state: "legacy-retired" }, known: true, services: { [slug]: { connected: true } },
      });
      const listed = await api(box, "GET", "/api/routines");
      expect(requests).toEqual([]);
      expect(listed.body).toMatchObject({ routines: [], runs: [] });
      expect(await offers(box)).toMatchObject([{ title: NAME, options: ["Turn on", "Not now"] }]);
    }
  }, 180_000);

  it.each([
    ["fresh", "410"], ["upgrade", "410"], ["fresh", "cutoff"], ["upgrade", "cutoff"],
  ] as const)("D23 %s install never schedules from the cached Worker list after %s", async (install, retirement) => {
    const cutoff = `process.once("message", () => {
      process.env.MURAGE_COMPOSIO_LEGACY_BROKER_UNTIL = new Date().toISOString();
      process.send("expired");
    });`;
    if (install === "upgrade") {
      box = await upgraded({}, cutoff, true, { workerOnly: true, legacyServices: {} });
      const empty = await api(box, "GET", "/api/connectors/connected");
      expect(empty.body).toMatchObject({ broker: "legacy", known: true, revalidating: false });
      expect(empty.body.services).toEqual({});
      box.legacyServices = gmail;
      // On restart setup revalidates the empty snapshot without opening the panel.
      await box.fixture.restart();
    } else {
      box = await boot(undefined, cutoff, { services: {}, workerOnly: true, legacyServices: gmail });
      await finishFirstRun(box);
    }
    const current = box;
    await expect.poll(async () => (await api(current, "GET", "/api/setup")).body.connectedJobApps, { timeout: 10_000 }).toEqual(["gmail"]);
    if (retirement === "410") {
      expect((await api(box, "GET", "/api/connectors?services=gmail")).status).toBe(410);
    } else {
      const expired = once(box.fixture.child, "message");
      box.fixture.child.send("expire");
      expect((await expired)[0]).toBe("expired");
    }
    const requests: string[] = [];
    box.broker.on("request", req => requests.push(req.url ?? ""));
    for (let read = 0; read < 2; read++) {
      const panel = await api(box, "GET", "/api/connectors/connected");
      expect(panel.status).toBe(200);
      expect(panel.body).toMatchObject({
        broker: null, migration: { state: "legacy-retired" }, known: true, services: { gmail: { connected: true } },
      });
      expect(requests).toEqual([]);
      const listed = await api(box, "GET", "/api/routines");
      expect({ ...listed.body, offers: await offers(box), notices: notices(await chief(box)) }).toMatchObject({
        routines: [], runs: [], notices: [],
        offers: install === "upgrade" ? [{ title: NAME, options: ["Turn on", "Not now"] }] : [],
      });
    }
  }, 180_000);

  it.each(["legacy", "flux"])("live %s inventory offers the default on a cached first-run read", async (broker) => {
    const workerOnly = broker === "legacy";
    box = await boot(undefined, workerOnly ? "" : `process.env.MURAGE_COMPOSIO_LEGACY_BROKER_UNTIL = "2020-01-01T00:00:00Z";`,
      { services: gmail, workerOnly, legacyServices: gmail });
    await finishFirstRun(box);
    const panel = await api(box, "GET", "/api/connectors/connected");
    expect(panel.body).toMatchObject({ broker, known: true, services: { gmail: { connected: true } } });
    await turnOnWatch(box);
    expect(await dayWatches(box)).toMatchObject([{ enabled: true, schedule: { type: "daily", time: "08:00", weekdays: [0, 1, 2, 3, 4, 5, 6] } }]);
  }, 180_000);
});

it("A8 setup crash after saving a brief cannot schedule another on connection", async () => {
  const box = await boot(undefined, CRASH_AFTER_ROUTINE_SAVED.replace(NAME, "Morning brief"));
  try {
    await finishFirstRun(box);
    writeFileSync(join(box.fixture.info.dataDir, "crash-after-day-watch"), "");
    await api(box, "POST", "/api/setup/routine", { template: "brief" }).catch(() => undefined);
    const child = box.fixture.child;
    for (let i = 0; i < 100 && child.exitCode === null && child.signalCode === null; i++) await new Promise(resolve => setTimeout(resolve, 100));
    expect(childExit(child)).toEqual(selfKillExit);
    expect(existsSync(join(box.fixture.info.dataDir, "crash-after-day-watch"))).toBe(false);
    await box.fixture.restart();
    expect((await api(box, "GET", "/api/routines")).body.routines).toMatchObject([{ name: "Morning brief" }]);
    box.services = gmail;
    await readConnected(box);
    expect(await settledCount(box)).toBe(0);
    expect((await api(box, "GET", "/api/routines")).body.routines).toMatchObject([{ name: "Morning brief" }]);
  } finally { await close(box); }
}, 180_000);
