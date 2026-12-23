// SPDX-License-Identifier: AGPL-3.0-or-later
// Shutdown witness owner: q1026-w2final. Memory index and grant owner: scperf-p1. Split ruling: MAIN :30369.
import {
  accepted, ASK_IDLE_EXIT, dbFile, diagnostics, entryRows, event, finalExit, firstRun, fixture,
  formatTrace, indexed, indexText, meter, modelDirectory, noGrant, preload, root, sameReceipt, say, sleep,
  stalledBeforeSeal, start, state, status, waitFor, writePressure, type Event, type Message, type Run,
} from "../testing/idle-final-receipt-real.fixture.ts";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";
import { database } from "../database.ts";
import { ioBudget } from "../io-budget.ts";
import { appendMessage } from "../message-db.ts";
import { DatabaseSync } from "../testing/sqlite-metered.ts";
import { MemoryWorkerController } from "./worker-controller.ts";

const hangExit = preload(`
  const exit = process.exit;
  process.exit = code => {
    if (code === 0) { setInterval(() => {}, 1000); return; }
    exit.call(process, code);
  };
`);

it.each(["stop"] as ("stop" | "ladder")[])("W10 %s: the controller releases a worker that hangs after FINAL", async (entry) => {
  const controller = start({ preload: hangExit, idleStart: entry === "ladder" });
  const run = await firstRun();
  if (entry === "ladder") {
    await waitFor(() => expect(event(run, "out", "idle-exit"), diagnostics(run)).toBeDefined());
    expect(status()).toEqual(["complete"]);
  } else await indexed(run);
  const io = accepted(controller);
  const stopped = entry === "stop" ? controller.stop() : undefined;
  await waitFor(() => expect(io.receipts.final, diagnostics(run)).toBe(true));
  const ack = event(run, "out", "io-final-ack")!;
  await waitFor(() => expect(run.exited?.signal, diagnostics(run)).toBe("SIGKILL"), 8_000);
  expect(run.exited!.at - ack.at).toBeGreaterThanOrEqual(4_950);
  expect(run.exited!.at - ack.at).toBeLessThan(6_500);
  expect(sameReceipt(controller, io, run)).toEqual({ ...finalExit, code: null, signal: "SIGKILL" });
  if (entry === "stop") expect(indexText().join(" ")).toContain("fixture backup preference 0");
  else {
    expect(statSync(dbFile + "-wal").size).toBe(0);
    fixture.preload = "";
    say(1);
    await waitFor(() => expect(status()).toEqual(["complete", "complete"]), 65_000);
    expect(fixture.children.length).toBeGreaterThan(1);
  }
  await stopped;
}, 205_000);

async function dirtyIdleStart(delaySeal = 0, extra = "") {
  state.clockOffset = 53_000;
  ioBudget.resetAdmissionForFixture();
  const controller = start({ idleStart: true, preload: preload(`
    const charge = IndexWalWriter.prototype.chargeBeforeAttempt;
    let delayed = false, delayedOpen = false;
    IndexWalWriter.prototype.chargeBeforeAttempt = async function (bytes) {
      if (!sealing && bytes > 0 && !delayedOpen) { delayedOpen = true; await wait(8_000); }
      if (${delaySeal} && sealing && !delayed) {
        delayed = true;
        await wait(${delaySeal});
      }
      return charge.call(this, bytes);
    };
    ${extra}
  `) });
  let switched = false;
  fixture.beforeReceive = message => {
    if (message.type === "ready") state.idle = false;
    if (message.type === "charge" && message.opening === true && Number(message.bytes) > 0 && !switched) {
      switched = true;
      writePressure(Buffer.alloc(1024 * 1024, 1));
      state.idle = true;
    }
  };
  const run = await firstRun();
  await waitFor(() => expect(status()).toEqual(["complete"]));
  await waitFor(() => expect(event(run, "out", "idle-exit"), diagnostics(run)).toBeDefined());
  const asked = event(run, "out", "idle-exit")!;
  const io = accepted(controller);
  expect(statSync(dbFile + "-wal").size).toBeGreaterThan(0);
  expect(run.events.some(e => e.direction === "out" && e.message.type === "bg-grant" && e.message.ticket === null)).toBe(true);
  fixture.beforeReceive = undefined;
  return { controller, run, asked, io };
}

it.skip("W1b ladder: a controller-initiated exit seal completes after the ladder's quiet window", async () => {
  const { controller, run, asked, io } = await dirtyIdleStart(180_000);
  fixture.preload = "";
  state.idle = false;
  say(1);
  await waitFor(() => expect(run.exited, diagnostics(run)).toBeDefined(), 216_000);
  console.log("[W1b production IPC]", formatTrace(run.events));
  expect(sameReceipt(controller, io, run), diagnostics(run)).toEqual(finalExit);
  const stop = event(run, "out", "io-stop")!;
  const receipt = run.events.find(e => e.direction === "in" && e.message.final === true)!;
  expect({
    neededForStartWindow: Boolean(stop && stop.at - asked.at >= 119_000),
    sealPassedQuiet: Boolean(stop && receipt.at - stop.at >= 59_000),
    outcome: receipt.message.outcome,
    acceptedBytes: io.receipts.bytes,
    acknowledged: Boolean(event(run, "out", "io-final-ack")),
    sealCharged: run.events.some(e => e.direction === "out" && (e.message.ticket as Message | undefined)?.purpose === "exit-seal"),
    walBytes: statSync(dbFile + "-wal", { throwIfNoEntry: false })?.size ?? 0,
  }).toEqual({
    neededForStartWindow: true, sealPassedQuiet: true, outcome: "sealed",
    acceptedBytes: receipt.message.ioBytes, acknowledged: true, sealCharged: true, walBytes: 0,
  });
  expect(io.last).toBe("sealed");
  const reopened = new DatabaseSync(dbFile, { readOnly: true });
  try { expect(reopened.prepare("SELECT value FROM index_meta WHERE key='wal_check'").get()).toBeDefined(); }
  finally { reopened.close(); }
  await waitFor(() => expect(status()).toEqual(["complete", "complete"]), 65_000);
  expect(fixture.children.length).toBeGreaterThan(1);
}, 390_000);

function slowCheckpointLibrary(marker: string) {
  const source = join(root, "slow-checkpoint.c");
  const library = join(root, "slow-checkpoint.so");
  writeFileSync(source, `
    #define _GNU_SOURCE
    #include <dlfcn.h>
    #include <errno.h>
    #include <stdio.h>
    #include <string.h>
    #include <sys/types.h>
    #include <time.h>
    #include <unistd.h>

    static unsigned int slowed;
    static void pause_page(int fd) {
      const char *suffix = "/memory-index.db";
      if (slowed >= 5 || access(${JSON.stringify(marker)}, F_OK) != 0) return;
      char link[64], path[4096];
      snprintf(link, sizeof link, "/proc/self/fd/%d", fd);
      ssize_t n = readlink(link, path, sizeof(path) - 1);
      size_t length = strlen(suffix);
      if (n < (ssize_t)length || memcmp(path + n - length, suffix, length) != 0) return;
      ++slowed;
      struct timespec wait = { 40, 0 };
      while (nanosleep(&wait, &wait) == -1 && errno == EINTR) {}
    }
    ssize_t pwrite(int fd, const void *buf, size_t n, off_t offset) {
      ssize_t (*next)(int, const void *, size_t, off_t) = dlsym(RTLD_NEXT, "pwrite");
      ssize_t result = next(fd, buf, n, offset);
      if (result > 0) pause_page(fd);
      return result;
    }
    ssize_t pwrite64(int fd, const void *buf, size_t n, off64_t offset) {
      ssize_t (*next)(int, const void *, size_t, off64_t) = dlsym(RTLD_NEXT, "pwrite64");
      ssize_t result = next(fd, buf, n, offset);
      if (result > 0) pause_page(fd);
      return result;
    }
  `);
  execFileSync("cc", ["-Wall", "-Werror", "-O2", "-fPIC", "-shared", source, "-ldl", "-o", library], { stdio: "pipe" });
  return library;
}

it.skipIf(process.platform !== "linux")("W8 stop: a synchronous checkpoint makes disk progress past 120 seconds", async () => {
  const marker = join(DATA_DIR, "inside-checkpoint");
  const armed = join(DATA_DIR, "arm-slow-checkpoint");
  fixture.library = slowCheckpointLibrary(marker);
  const controller = start({ preload: preload(`
    walTestHooks.checkpoint = (db, mode) => {
      if (existsSync(${JSON.stringify(armed)}) && mode === "PASSIVE" && !globalThis.delayed) {
        globalThis.delayed = true;
        writeFileSync(${JSON.stringify(marker)}, "");
      }
      return db.prepare("PRAGMA wal_checkpoint(" + mode + ")").get();
    };
  `) });
  const run = await firstRun();
  await indexed(run);
  const reader = new DatabaseSync(dbFile, { readOnly: true });
  let closed = false;
  try {
    reader.exec("BEGIN");
    reader.prepare("SELECT count(*) FROM entries").get();
    fixture.beforeReceive = message => {
      if (closed || message.type !== "charge" || Number(message.bytes) < 32 * 1024) return;
      reader.exec("ROLLBACK");
      reader.close();
      closed = true;
      writeFileSync(armed, "");
    };
    const payload = Array.from({ length: 950 }, (_, i) => `fixture checkpoint token ${i}`).join(" ");
    say(1, payload);
    await waitFor(() => expect(existsSync(marker), diagnostics(run)).toBe(true));
  } finally {
    if (!closed) reader.close();
    fixture.beforeReceive = undefined;
  }
  const io = accepted(controller);
  const began = Date.now();
  const stopped = controller.stop();
  const firstWrite = statSync(dbFile, { bigint: true }).mtimeNs;
  await waitFor(() => expect(run.exited, diagnostics(run)).toBeDefined(), 230_000);
  expect(sameReceipt(controller, io, run), diagnostics(run)).toEqual(finalExit);
  expect(run.exited!.at - began).toBeGreaterThanOrEqual(198_000);
  expect(statSync(dbFile, { bigint: true }).mtimeNs).toBeGreaterThan(firstWrite);
  const final = run.events.find(e => e.direction === "in" && e.message.final === true)!;
  expect(["clean", "sealed"]).toContain(final.message.outcome);
  expect(indexText().join(" ")).toContain("fixture backup preference 0");
  await stopped;
}, 280_000);

it.skip.each([10, 1_000])("W7 T%i: a late clean idle exit writes no index frame and rest starts at exit", async (threads) => {
  for (let i = 0; i < threads; i++) {
    appendMessage(`history-${i}`, { id: `history-message-${i}`, at: i + 1, role: "user", kind: "text", text: `History entry ${i}` });
  }
  database().prepare("DELETE FROM memory_jobs").run();
  ioBudget.resetAdmissionForFixture();
  const controller = start({ idleStart: true, preload: stalledBeforeSeal("await wait(70_000);") });
  const run = await firstRun();
  await waitFor(() => expect(event(run, "out", "idle-exit"), diagnostics(run)).toBeDefined());
  const io = accepted(controller);
  const before = [dbFile, dbFile + "-wal"].map(path => statSync(path, { bigint: true, throwIfNoEntry: false }));
  await waitFor(() => expect(run.exited, diagnostics(run)).toBeDefined(), 90_000);
  expect(sameReceipt(controller, io, run), diagnostics(run)).toEqual(finalExit);
  const final = run.events.find(e => e.direction === "in" && e.message.final === true)!;
  expect(final.message.outcome).toBe("clean");
  expect(io.last).toBe("clean");
  expect(run.exited!.at - event(run, "out", "idle-exit")!.at).toBeGreaterThanOrEqual(69_950);
  expect([dbFile, dbFile + "-wal"].map(path => statSync(path, { bigint: true, throwIfNoEntry: false })).map(stat => [stat?.size, stat?.mtimeNs]))
    .toEqual(before.map(stat => [stat?.size, stat?.mtimeNs]));
  const rest = Reflect.get(controller, "idleRestUntil");
  expect(rest - run.exited!.at).toBeGreaterThanOrEqual(29_950);
  expect(rest - run.exited!.at).toBeLessThan(30_100);
  fixture.preload = "";
  say(1);
  await waitFor(() => expect(status()).toEqual(["complete", "complete"]), 75_000);
  expect(fixture.children[1]!.events[0]!.at).toBeGreaterThanOrEqual(rest);
}, 290_000);

it("W9b stop: a dirty log whose seal grant is refused reports unknown without a failed start", async () => {
  const controller = start({ preload: "" });
  const run = await firstRun();
  await indexed(run);
  await noGrant(controller);
  state.idle = false;
  const io = accepted(controller);
  const bytes = Buffer.alloc(50 * 1024 * 1024, 1);
  let asks = 0;
  fixture.beforeReceive = message => {
    if (message.type !== "bg-grant-request" || message.purpose !== "exit-seal") return;
    writePressure(bytes);
    asks++;
  };
  const stopped = controller.stop();
  await waitFor(() => expect(run.exited, diagnostics(run)).toBeDefined(), 85_000);
  expect(sameReceipt(controller, io, run), diagnostics(run)).toEqual({ ...finalExit, final: false, meter: false });
  expect({ asks, last: io.last, wal: statSync(dbFile + "-wal").size > 0 }).toEqual({ asks: 2, last: "unsealed:grant", wal: true });
  expect(indexText().join(" ")).toContain("fixture backup preference 0");
  await stopped;
}, 140_000);

it.skip("W9a ladder: an unneeded idle slot retries its refused exit seal at the next admission", async () => {
  const { controller, run, io } = await dirtyIdleStart();
  await waitFor(() => {
    expect(run.events.some(e => e.direction === "in" && e.message.type === "bg-grant-request" && e.message.purpose === "exit-seal")).toBe(true);
    const seal = run.events.findIndex(e => e.direction === "in" && e.message.purpose === "exit-seal");
    expect(run.events.slice(seal + 1).find(e => e.direction === "out" && e.message.type === "bg-grant")?.message.ticket).toBeNull();
  });
  await waitFor(() => expect(run.exited, diagnostics(run)).toBeDefined(), 75_000);
  expect(sameReceipt(controller, io, run), diagnostics(run)).toEqual(finalExit);
  expect(io.last).toBe("sealed");
  expect(ioBudget.admissionIdle()).toBe(true);
  expect(event(run, "out", "io-stop")).toBeUndefined();
  expect(statSync(dbFile + "-wal").size).toBe(0);
  expect(run.events.some(e => e.direction === "out" && (e.message.ticket as Message | undefined)?.purpose === "exit-seal")).toBe(true);
}, 225_000);

it("W11 stop: io-stop during a real in-flight index open waits for the open's held check and seals FINAL after it", async () => {
  const entered = join(DATA_DIR, "open-entered"), left = join(DATA_DIR, "open-left");
  const controller = start({ preload: preload(`
    let held = false;
    walTestHooks.afterFirstOpenTxn = () => { held = true; };
    const check = IndexWalWriter.prototype.check;
    IndexWalWriter.prototype.check = async function (...args) {
      if (!held || globalThis.openHeld) return check.apply(this, args);
      globalThis.openHeld = true;
      writeFileSync(${JSON.stringify(entered)}, "");
      await wait(12_000);
      try { return await check.apply(this, args); }
      finally { writeFileSync(${JSON.stringify(left)}, String(Date.now())); }
    };
  `) });
  const run = await firstRun();
  await waitFor(() => expect(existsSync(entered), diagnostics(run)).toBe(true));
  const io = accepted(controller);
  const began = Date.now();
  const stopped = controller.stop();
  await waitFor(() => expect(run.exited, diagnostics(run)).toBeDefined(), 60_000);
  const receipt = run.events.find(e => e.direction === "in" && e.message.final === true);
  expect(sameReceipt(controller, io, run), diagnostics(run)).toEqual(finalExit);
  expect({
    heldWriteSettled: existsSync(left),
    receiptAfterHeldWrite: Boolean(receipt && existsSync(left) && receipt.at >= Number(readFileSync(left, "utf8"))),
    stopWasDuringHold: existsSync(left) && Number(readFileSync(left, "utf8")) - began >= 5_000,
    outcome: receipt?.message.outcome,
  }, diagnostics(run)).toEqual({ heldWriteSettled: true, receiptAfterHeldWrite: true, stopWasDuringHold: true, outcome: "sealed" });
  await stopped;
}, 100_000);

it("W1a stop: a real async index batch write paused 10 s per slice for 150 s, one granted page charge per slice, finishes with FINAL and no kill", async () => {
  const armed = join(DATA_DIR, "arm-slow-write");
  const writing = join(DATA_DIR, "slow-write-entered");
  const settled = join(DATA_DIR, "pool-settled-before-write");
  // Forced ordering (MAIN-RULING 2026-11-23T08:02:31Z; fixture owner: idle-w1a-fable, grant owners: scperf-p1): the batch sent before
  // io-stop is held in its 15 charged slices, then the pool it was sent under is settled BEFORE its write asks. The write's own ask is
  // therefore always made by a stopping helper; no run can finish the write inside the earlier pool.
  const controller = start({ preload: preload(`
    const charge = IndexWalWriter.prototype.chargeBeforeAttempt;
    let writer, paused = false;
    IndexWalWriter.prototype.chargeBeforeAttempt = function (bytes) { writer = this; return charge.call(this, bytes); };
    const applyBatch = MemoryIndex.prototype.applyBatch;
    MemoryIndex.prototype.applyBatch = async function (...args) {
      if (!paused && existsSync(${JSON.stringify(armed)})) {
        paused = true;
        writeFileSync(${JSON.stringify(writing)}, String(Date.now()));
        for (let slice = 0; slice < 15; slice++) {
          await wait(10_000);
          if (!(await charge.call(writer, 4096))) break;
        }
        stopHelperAdmission();
        writeFileSync(${JSON.stringify(settled)}, "");
      }
      return applyBatch.apply(this, args);
    };
  `) + `import { stopHelperAdmission } from ${JSON.stringify(pathToFileURL(resolve("server/memory/helper-admission.ts")).href)};` });
  const run = await firstRun();
  await indexed(run);
  writeFileSync(armed, "");
  say(1);
  await waitFor(() => expect(existsSync(writing), diagnostics(run)).toBe(true), 60_000);
  const io = accepted(controller);
  const began = Date.now();
  const stopped = controller.stop();
  await waitFor(() => expect(run.exited, diagnostics(run)).toBeDefined(), 200_000);
  console.log("[W1a production IPC]", formatTrace(run.events));
  expect(sameReceipt(controller, io, run), diagnostics(run)).toEqual(finalExit);
  expect({ midWrite: began - Number(readFileSync(writing, "utf8")) < 30_000, waited: run.exited!.at - began >= 115_000 }).toEqual({ midWrite: true, waited: true });
  // The forced ordering really ran: the pool the batch was sent under was settled while stopping, before the batch's write.
  const stop = run.events.findIndex(e => e.direction === "out" && e.message.type === "io-stop");
  const pool = run.events.findIndex((e, at) => at > stop && e.direction === "in" && e.message.type === "bg-grant-settle");
  expect({ settled: existsSync(settled), stopSent: stop > 0, poolSettledWhileStopping: pool > stop }, diagnostics(run))
    .toEqual({ settled: true, stopSent: true, poolSettledWhileStopping: true });
  const text = indexText().join(" ");
  for (let id = 0; id <= 1; id++) expect(text, diagnostics(run)).toContain(`fixture backup preference ${id}`);
  // The write ran under one named grant asked after that settle; every unnamed bg ask of the stopping helper stays a refusal (W4 stop, W4 batch).
  const after = run.events.slice(pool);
  const named = after.filter(e => e.direction === "in" && e.message.type === "bg-grant-request" && e.message.batch === run.events[stop]!.message.batch);
  const granted = after.filter(e => e.direction === "out" && e.message.type === "bg-grant" && e.message.ticket
    && (e.message.ticket as { purpose?: string }).purpose !== "exit-seal");
  expect({ named: named.length > 0 && typeof run.events[stop]!.message.batch === "string", granted: granted.length }, diagnostics(run)).toEqual({ named: true, granted: 1 });
  await stopped;
}, 300_000);

it.skip("W2 ladder: a real synchronous exit-seal checkpoint blocked 40 s after io-stop ends in FINAL", async () => {
  const marker = join(DATA_DIR, "seal-checkpoint-blocked");
  const { controller, run, io } = await dirtyIdleStart(140_000, `
    walTestHooks.checkpoint = (db, mode) => {
      if (sealing && mode === "TRUNCATE" && !globalThis.delayed) {
        globalThis.delayed = true;
        writeFileSync(${JSON.stringify(marker)}, String(Date.now()));
        block(40_000);
      }
      return db.prepare("PRAGMA wal_checkpoint(" + mode + ")").get();
    };
  `);
  fixture.preload = "";
  state.idle = false;
  say(1);
  await waitFor(() => expect(run.exited, diagnostics(run)).toBeDefined(), 240_000);
  console.log("[W2 ladder production IPC]", formatTrace(run.events));
  expect(sameReceipt(controller, io, run), diagnostics(run)).toEqual(finalExit);
  const stop = event(run, "out", "io-stop")!;
  const receipt = run.events.find(e => e.direction === "in" && e.message.final === true)!;
  const blockedAt = existsSync(marker) ? Number(readFileSync(marker, "utf8")) : Number.NaN;
  expect({
    blockedAfterStop: Boolean(stop) && blockedAt >= stop.at,
    survivedBlock: receipt.at - blockedAt >= 39_000,
    outcome: receipt.message.outcome,
  }).toEqual({ blockedAfterStop: true, survivedBlock: true, outcome: "sealed" });
  await waitFor(() => expect(status()).toEqual(["complete", "complete"]), 65_000);
}, 420_000);

it.skip("W8 ladder: the exit seal's synchronous PASSIVE checkpoint makes disk progress well past the quiet window", async () => {
  const marker = join(DATA_DIR, "inside-seal-checkpoint");
  fixture.library = slowCheckpointLibrary(marker);
  const { controller, run, io } = await dirtyIdleStart(140_000, `
    walTestHooks.checkpoint = (db, mode) => {
      if (sealing && mode === "PASSIVE" && !globalThis.delayed) {
        globalThis.delayed = true;
        writeFileSync(${JSON.stringify(marker)}, String(Date.now()));
      }
      return db.prepare("PRAGMA wal_checkpoint(" + mode + ")").get();
    };
  `);
  fixture.preload = "";
  fixture.library = "";
  state.idle = false;
  const firstWrite = statSync(dbFile, { bigint: true }).mtimeNs;
  say(1);
  await waitFor(() => expect(run.exited, diagnostics(run)).toBeDefined(), 400_000);
  console.log("[W8 ladder production IPC]", formatTrace(run.events));
  expect(sameReceipt(controller, io, run), diagnostics(run)).toEqual(finalExit);
  const stop = event(run, "out", "io-stop")!;
  const receipt = run.events.find(e => e.direction === "in" && e.message.final === true)!;
  const slowedAt = existsSync(marker) ? Number(readFileSync(marker, "utf8")) : Number.NaN;
  expect({
    slowedAfterStop: Boolean(stop) && slowedAt >= stop.at,
    survivedQuiet: receipt.at - slowedAt >= 75_000,
    diskMoved: statSync(dbFile, { bigint: true }).mtimeNs > firstWrite,
    outcome: receipt.message.outcome,
  }).toEqual({ slowedAfterStop: true, survivedQuiet: true, diskMoved: true, outcome: "sealed" });
}, 560_000);

// (the thread's checkpoint row rolls forward with each new capture, so exactly-once counts message rows: id without the checkpoint: prefix)
const messageRows = (all: { id: string; version: number }[]) => all.filter(row => !row.id.startsWith("checkpoint:"));
// CHANGED-EXPECTATION (c) (MAIN-RULING 2026-11-25T11:49:12Z): quit or restart while idle with a capture pending. No helper starts on the
// idle minutes before or after the restart (DO LESS); after the restart and one ACTIVE minute the capture's receipt lands exactly once.
it("W-RESTART-IDLE: a capture pending across a quit and restart while idle lands exactly once on the first active minute after the restart", async () => {
  state.idle = true;
  say(0);
  expect(meter()).toBe(true);
  const options = { startHoldMs: 0, modelDirectory, manifest: state.manifest, wasmIdleExitMs: 3_000 };
  state.live = new MemoryWorkerController(options);
  state.live.start();
  await sleep(2_500);
  const beforeQuit = { helpers: fixture.children.length, captured: status().filter(s => s === "complete").length };
  await state.live.stop();
  state.live = new MemoryWorkerController(options);
  state.live.start();
  await sleep(2_500);
  expect({ beforeQuit, afterRestart: { helpers: fixture.children.length, captured: status().filter(s => s === "complete").length }, jobs: status().length },
    "idle minutes around the quit and restart: no helper starts, nothing is captured, the job is still owed").toEqual({
    beforeQuit: { helpers: 0, captured: 0 }, afterRestart: { helpers: 0, captured: 0 }, jobs: 1 });
  state.idle = false;
  state.clockOffset += 60_000;
  await waitFor(() => expect(fixture.children).toHaveLength(1), 75_000);
  const run = fixture.children[0]!;
  await indexed(run);
  await sleep(2_000);
  expect({
    helpers: fixture.children.length, boot: run.boot, jobs: status(),
    results: fixture.children.flatMap(r => r.events).filter(e => e.direction === "in" && e.message.type === "index-result").length,
  }, "the first active minute after the restart: one ordinary start, the receipt lands once").toEqual({
    helpers: 1, boot: 1024 * 1024, jobs: ["complete"], results: 1,
  });
  // (active-only control, OPUS/FABLE 37ec40e7da H1: message 1, said on this active minute with no idle span or restart before its
  // capture, indexes as this many message rows; the capture that was pending across the idle quit and restart must index as the same)
  say(1);
  await waitFor(() => {
    expect(status(), diagnostics(run)).toEqual(["complete", "complete"]);
    expect(messageRows(entryRows(1)).length, diagnostics(run)).toBeGreaterThan(0);
  }, 75_000);
  await sleep(2_000);
  const control = messageRows(entryRows(1)).length;
  const pending = messageRows(entryRows(0));
  expect({ count: pending.length, doubled: pending.filter((row, i, all) => all.findIndex(r => r.id === row.id) !== i) },
    `exactly once: the capture pending across the idle quit and restart indexes as many message rows as the active-only control, none in two versions ${JSON.stringify({ pending, control: entryRows(1) })}`).toEqual({ count: control, doubled: [] });
}, 150_000);

// CHANGED-EXPECTATION (MAIN-RULING 2026-11-25T12:35:30Z, QUESTION 12:30:32Z; rewrite owner = q1022-idlequiet-opus). RETIRED as
// unreachable, by name: DO LESS refuses the idle start these rows began with (refusal witnessed by firstRun (a) and W-RESTART-IDLE):
// W10 ladder, W1b ladder, W3 ladder, W5 ladder, W7 T10, W7 T1000, W9a ladder, W2 ladder (synchronous step under an open grant),
// W6 ladder beats, W6 ladder stdout, W2 ladder (exit-seal checkpoint blocked 40 s), W6 ladder beats after io-stop,
// W6 ladder stdout after io-stop, W8 ladder. REPLACED by R-A and R-B: an ACTIVE-started helper whose owner leaves and which asks its own
// idle exit writes nothing while idle; its final receipt and seal land exactly once on the next active minute (R-A), and after a quit
// while idle with that receipt pending, a restart and one active minute (R-B).
const finals = (runs: Run[]) => runs.flatMap(r => r.events).filter(e => e.direction === "in" && e.message.final === true);
// (MAIN-RULING 2026-11-25T12:52:20Z (b)) a bg grant the controller issued (ticket, not a refusal)
const issued = (e: Event) => e.direction === "out" && e.message.type === "bg-grant" && e.message.ticket !== null && e.message.ticket !== undefined;
// heldPath (r13, OPUS/FABLE 37ec40e7da Medium (b)): the owner leaves the moment the helper's first grant request after its index-result
// arrives, before the controller reads it, so every grant asked after the batch is asked on the idle minute (the HELD path, every run).
// (Not at the index-result itself: the controller's receipt writes for it would then wait for the next active minute, and with them the
// idle exit.) Without it the flip comes after the test has seen the batch indexed (either path, by timing).
async function activeHelperLeaves(heldPath = false) {
  let flipAt = 0, indexResult = false;
  const flip = () => { flipAt = Date.now(); state.idle = true; state.clockOffset += 60_000; };
  if (heldPath) fixture.beforeReceive = message => {
    if (message.type === "index-result") indexResult = true;
    else if (indexResult && message.type === "bg-grant-request" && flipAt === 0) flip();
  };
  const controller = start({ preload: preload("") });
  const run = await firstRun();
  expect({ boot: run.boot, idleStart: Reflect.get(controller, "idleStartChild") === run.child }, diagnostics(run))
    .toEqual({ boot: 1024 * 1024, idleStart: false });
  await indexed(run);
  const rows = entryRows(0);
  expect(rows.length, diagnostics(run)).toBeGreaterThan(0);
  // (the helper's accepted io, taken before the flip: a FINAL paid on the idle minute ends the child and the controller drops it)
  const io = accepted(controller);
  if (flipAt === 0) flip();
  writeFileSync(ASK_IDLE_EXIT, "");
  await waitFor(() => expect(event(run, "out", "idle-exit"), diagnostics(run)).toBeDefined(), 30_000);
  await sleep(10_000);
  // CHANGED-EXPECTATION (MAIN-RULING 2026-11-25T12:52:20Z (b)): a 4 KiB exit seal paid by a grant ISSUED on the active minute (before the
  // flip, still open at the flip) is not a new idle admission, so a FINAL may land while idle only when the grant it spends was issued
  // before the flip; any grant issued while idle fails. Each FINAL names the issue time of the last grant its helper held before it.
  const all = fixture.children.flatMap(r => r.events);
  const paidBy = finals(fixture.children).map(final => {
    const before = all.filter(e => e.at <= final.at);
    const grant = before.filter(issued).at(-1);
    const settledBeforeFlip = grant !== undefined && before.some(e => e.direction === "in" && e.message.type === "bg-grant-settle" && e.at > grant.at && e.at < flipAt);
    return { grantIssuedBeforeFlip: grant !== undefined && grant.at < flipAt, openAtFlip: grant !== undefined && !settledBeforeFlip };
  });
  expect({
    grantsIssuedWhileIdle: all.filter(e => issued(e) && e.at >= flipAt).map(e => ({ at: e.at - flipAt, message: e.message })),
    paidBy, exited: paidBy.length > 0 ? "after a FINAL" : run.exited ?? null, rows: entryRows(0),
  }, `the owner has left: the helper asked its own idle exit, no grant is issued and nothing is received while idle (DO LESS) except a FINAL paid by a grant issued before the flip ${JSON.stringify(finals(fixture.children).map(e => e.message))} ${diagnostics(run)}`)
    .toEqual({ grantsIssuedWhileIdle: [], paidBy: paidBy.map(() => ({ grantIssuedBeforeFlip: true, openAtFlip: true })),
      exited: paidBy.length > 0 ? "after a FINAL" : null, rows });
  return { controller, run, rows, io, paidBy };
}
async function finalOnNextActiveMinute({ controller, run, rows, io }: Awaited<ReturnType<typeof activeHelperLeaves>>) {
  state.idle = false;
  state.clockOffset += 60_000;
  await waitFor(() => expect(run.exited, diagnostics(run)).toBeDefined(), 120_000);
  await sleep(3_000);
  expect({
    receipt: sameReceipt(controller, io, run),
    finals: finals(fixture.children).map(e => e.message.outcome),
    rows: entryRows(0), jobs: status(),
  }, `R-A next active minute: one FINAL, sealed, none lost, none doubled ${diagnostics(run)}`).toEqual({
    receipt: finalExit, finals: ["sealed"], rows, jobs: ["complete"],
  });
}
it("R-A: an active-started helper's final receipt and seal, held while idle, land exactly once on the next active minute", async () => {
  const left = await activeHelperLeaves(true);
  expect(left.paidBy, `R-A takes the held path: the flip came at the first grant request after the index-result, no FINAL lands on the idle minute ${diagnostics(left.run)}`).toEqual([]);
  await finalOnNextActiveMinute(left);
}, 260_000);
// (the paid-before-flip row, kept: the flip after the test has seen the batch indexed, so a grant issued on the active minute may still be
// open at the flip and pay the exit seal while idle; activeHelperLeaves' idle assert admits exactly that FINAL and no other)
it("R-A paid-before-flip: an exit seal paid by a grant issued before the owner left lands once, and nothing else is admitted while idle", async () => {
  await finalOnNextActiveMinute(await activeHelperLeaves());
}, 260_000);
// R-B re-derived (MAIN-RULING 2026-11-25T12:52:20Z (a)): a restart does not seal an unsealed index left by a quit (same on base
// 50c4d674fc; 1.0.23 row q1023-boot-seal-orphan); the seal lands with the next capture. So: quit while idle with the receipt pending,
// restart while idle, ONE capture after the restart, one active minute: that capture lands exactly once, the earlier rows are kept, and
// the helper that indexed it seals on its exit (exactly one sealed FINAL after the restart).
it("R-B: quit while idle with the receipt pending, restart, one capture, one active minute: the capture lands and the seal lands exactly once", async () => {
  const { run, rows, paidBy } = await activeHelperLeaves(true);
  // closes ASTRA a662f67f08 part 2 ("R-B does not require a pending receipt"): R-B now takes the held path and asserts the quit finds the
  // receipt PENDING (nothing paid on the idle minute), or "lands exactly once after the restart" has nothing carried across the restart
  expect(paidBy, `R-B takes the held path: no FINAL on the idle minute, the receipt is pending at the quit ${diagnostics(run)}`).toEqual([]);
  const options = { startHoldMs: 0, modelDirectory, manifest: state.manifest, wasmIdleExitMs: 3_000 };
  await state.live!.stop();
  await waitFor(() => expect(run.exited, diagnostics(run)).toBeDefined(), 60_000);
  unlinkSync(ASK_IDLE_EXIT);
  state.live = new MemoryWorkerController(options);
  state.live.start();
  say(1);
  await sleep(2_500);
  expect({ helpers: fixture.children.length, rows: entryRows(0), captured: entryRows(1).length, jobs: status().map(s => s === "complete") },
    "quit, restart and one capture while idle: no new helper, nothing captured on the idle minute, the index unchanged").toEqual({
    helpers: 1, rows, captured: 0, jobs: [true, false] });
  state.idle = false;
  state.clockOffset += 60_000;
  await waitFor(() => expect(fixture.children, diagnostics(run)).toHaveLength(2), 75_000);
  const next = fixture.children[1]!;
  await waitFor(() => {
    expect(status(), diagnostics(next)).toEqual(["complete", "complete"]);
    expect(event(next, "in", "index-result"), diagnostics(next)).toBeDefined();
  }, 75_000);
  writeFileSync(ASK_IDLE_EXIT, "");
  await waitFor(() => expect(next.exited, diagnostics(next)).toBeDefined(), 120_000);
  await sleep(3_000);
  const captured = entryRows(1);
  // ("kept" counts message rows (messageRows); a later helper that the controller starts after this clean exit may seal its own empty
  // session but indexes nothing)
  const indexResults = (runs: Run[]) => runs.flatMap(r => r.events).filter(e => e.direction === "in" && e.message.type === "index-result").length;
  expect({
    boot: next.boot, exit: { code: next.exited?.code, signal: next.exited?.signal },
    sealedByNext: finals([next]).filter(e => e.message.outcome === "sealed").length,
    rows: messageRows(entryRows(0)), captured: { count: messageRows(captured).length, doubled: captured.filter((row, i, all) => all.findIndex(r => r.id === row.id) !== i) },
    indexResults: { next: indexResults([next]), later: indexResults(fixture.children.slice(2)) }, jobs: status(),
  }, `R-B one capture and one active minute after the restart: the capture lands once, the seal lands once, none lost, none doubled ${diagnostics(next)}`).toEqual({
    boot: 1024 * 1024, exit: { code: 0, signal: null }, sealedByNext: 1,
    // (active-only control: message 0, captured on an ordinary active start in this test, indexed as this many message rows)
    rows: messageRows(rows), captured: { count: messageRows(rows).length, doubled: [] }, indexResults: { next: 1, later: 0 }, jobs: ["complete", "complete"],
  });
}, 360_000);
