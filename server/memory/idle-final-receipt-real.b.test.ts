// SPDX-License-Identifier: AGPL-3.0-or-later
// Shutdown witness owner: q1026-w2final. Memory index and grant owner: scperf-p1. Split ruling: MAIN :30369.
import {
  accepted, beginCheckpoint, chargeAck, diagnostics, event, failures, finalExit, firstRun, fixture, indexed,
  indexText, meter, noGrant, preload, sameReceipt, say, sleep, stalledBeforeSeal, start, state, status, waitFor,
  type Message, type Run,
} from "../testing/idle-final-receipt-real.fixture.ts";
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { DATA_DIR } from "../config.ts";

it.each(["stop", "haltHelper"] as const)("W2 %s: wait for a real synchronous index checkpoint that crosses the quiet window", async method => {
  const marker = join(DATA_DIR, "checkpoint-entered");
  const controller = start({ preload: preload(`
    let normalCheckpoint = false;
    process.on("message", message => { if (message.type === "checkpoint") normalCheckpoint = true; });
    walTestHooks.checkpoint = (db, mode) => {
      if (normalCheckpoint && mode === "PASSIVE" && !globalThis.delayed) {
        globalThis.delayed = true;
        writeFileSync(${JSON.stringify(marker)}, "");
        block(40_000);
      }
      return db.prepare("PRAGMA wal_checkpoint(" + mode + ")").get();
    };
  `) });
  const run = await firstRun();
  await indexed(run);
  const io = accepted(controller);
  await beginCheckpoint(controller, run, marker);
  const charge = run.events.filter(e => e.direction === "in" && e.message.type === "charge").at(-1)?.message;
  expect(charge, diagnostics(run)).toBeDefined();
  expect(run.events.some(e => e.direction === "out" && e.message.type === "charge-ack" && e.message.granted === true
    && e.message.helperRunId === charge?.helperRunId && e.message.fileId === charge?.fileId && e.message.attempt === charge?.attempt),
    diagnostics(run)).toBe(true);
  const began = Date.now();
  const stopped = controller[method]();
  await waitFor(() => expect(run.exited).toBeDefined(), 55_000);
  expect(sameReceipt(controller, io, run), diagnostics(run)).toEqual(finalExit);
  expect({ entered: existsSync(marker), waited: run.exited!.at - began >= 39_000 }).toEqual({ entered: true, waited: true });
  expect(indexText().join(" ")).toContain("fixture backup preference 0");
  expect(await stopped).toBe(method === "haltHelper" ? true : undefined);
  const elapsed = Date.now() - began;
  expect(elapsed).toBeLessThan(55_000);
  console.log(`[W2 ${method}] FINAL acknowledged in ${elapsed} ms`);
}, 110_000);

it("W1c stop: beats keep a real batch in its model stage beyond the quiet window", async () => {
  const marker = join(DATA_DIR, "model-entered");
  const controller = start({ preload: preload(`
    const embed = MemoryEmbeddings.prototype.embed;
    MemoryEmbeddings.prototype.embed = async function (...args) {
      writeFileSync(${JSON.stringify(marker)}, "");
      await wait(45_000);
      return embed.apply(this, args);
    };
  `) });
  const run = await firstRun();
  await waitFor(() => expect(existsSync(marker), diagnostics(run)).toBe(true));
  const io = accepted(controller);
  expect(Reflect.get(controller, "helperGrants").size, diagnostics(run)).toBe(0);
  const began = Date.now();
  const stopped = controller.stop();
  await waitFor(() => expect(run.exited).toBeDefined(), 60_000);
  expect(sameReceipt(controller, io, run), diagnostics(run)).toEqual(finalExit);
  expect(run.exited!.at - began).toBeGreaterThan(43_000);
  expect(run.events.filter(e => e.direction === "in" && e.message.type === "io-closing" && e.message.write === false).length).toBeGreaterThan(10);
  expect(indexText().join(" ")).toContain("fixture backup preference 0");
  await stopped;
}, 105_000);

it("W4 stop: the opening checkpoint charge in flight is answered after Stop", async () => {
  let stopping: Promise<void> | undefined;
  let charge: Message | undefined;
  let io: ReturnType<typeof accepted> | undefined;
  const controller = start({ preload: "" });
  fixture.beforeReceive = message => {
    if (message.type !== "charge" || message.opening !== true || stopping) return;
    charge = message;
    io = accepted(controller);
    stopping = controller.stop();
  };
  const run = await firstRun();
  await waitFor(() => expect(event(run, "out", "io-stop"), diagnostics(run)).toBeDefined());
  const stop = event(run, "out", "io-stop")!;
  expect(charge, diagnostics(run)).toBeDefined();
  await waitFor(() => expect(chargeAck(run, charge!)?.message.granted, diagnostics(run)).toBe(true), 3_000);
  expect(chargeAck(run, charge!)!.at).toBeGreaterThanOrEqual(stop.at);
  await waitFor(() => expect(run.exited, diagnostics(run)).toBeDefined());
  expect(sameReceipt(controller, io!, run), diagnostics(run)).toEqual(finalExit);
  await stopping;
}, 55_000);

it("W5 stop: a quiet worker without an open grant is killed after five seconds", async () => {
  const controller = start({ preload: stalledBeforeSeal("block(180_000);") });
  const run = await firstRun();
  await indexed(run);
  await noGrant(controller);
  const io = accepted(controller);
  expect(Reflect.get(controller, "helperGrants").size).toBe(0);
  const began = Date.now();
  const stopped = controller.stop();
  await waitFor(() => expect(run.exited?.signal, diagnostics(run)).toBe("SIGKILL"), 9_000);
  expect(sameReceipt(controller, io, run)).toEqual({
    code: null, signal: "SIGKILL", final: false, meter: false, initFailures: 1, respawnAt: expect.any(Number),
  });
  expect(run.exited!.at - began).toBeGreaterThanOrEqual(4_950);
  expect(run.exited!.at - began).toBeLessThan(7_000);
  expect(Number(Reflect.get(controller, "respawnAt")) - run.exited!.at).toBeGreaterThanOrEqual(29_950);
  await stopped;
}, 65_000);

it.each([
  ["beats", "await wait(165_000);"],
  ["stdout", 'for (let i = 0; i < 83; i++) { writeSync(1, "fixture still running\\n"); block(2_000); }'],
] as const)("W6 stop: %s without progress ends at the stall bound", async (_kind, stall) => {
  const swept = join(DATA_DIR, "age-sweep-done");
  const controller = start({ preload: preload(`
    const sweep = MemoryIndex.prototype.sweepAgeRowids;
    MemoryIndex.prototype.sweepAgeRowids = function (...args) {
      const result = sweep.apply(this, args);
      if (result.done) writeFileSync(${JSON.stringify(swept)}, "");
      return result;
    };
    MemoryIndex.prototype.prepareExit = async function () { ${stall} return prepare.call(this); };
  `) });
  const run = await firstRun();
  await indexed(run);
  // A startup WAL write is real progress and would extend the stall deadline.
  await waitFor(() => expect(existsSync(swept), diagnostics(run)).toBe(true));
  await waitFor(async () => expect(await controller.requestCheckpoint(), diagnostics(run)).toBe(true));
  const io = accepted(controller);
  const began = Date.now();
  const stopped = controller.stop();
  await sleep(115_000);
  expect(run.exited, diagnostics(run)).toBeUndefined();
  await waitFor(() => expect(run.exited?.signal, diagnostics(run)).toBe("SIGKILL"), 10_000);
  expect(run.exited!.at - began).toBeGreaterThanOrEqual(119_950);
  expect(run.exited!.at - began).toBeLessThan(125_000);
  expect(sameReceipt(controller, io, run)).toEqual({
    code: null, signal: "SIGKILL", final: false, meter: false, initFailures: 1, respawnAt: expect.any(Number),
  });
  await stopped;
}, 180_000);

it.skip("W3 ladder: a synchronous worker's 200 KiB of stdout keep it alive through the quiet window", async () => {
  const controller = start({ idleStart: true, preload: stalledBeforeSeal(`
    block(119_000);
    for (let i = 0; i < 20; i++) {
      writeSync(1, "fixture checkpoint pause " + "x".repeat(10 * 1024) + "\\n");
      block(2_000);
    }
  `) });
  const run = await firstRun();
  await waitFor(() => expect(event(run, "out", "idle-exit"), diagnostics(run)).toBeDefined());
  const io = accepted(controller);
  say(1);
  await waitFor(() => expect(run.exited, diagnostics(run)).toBeDefined(), 175_000);
  expect(sameReceipt(controller, io, run), diagnostics(run)).toEqual(finalExit);
  const stop = event(run, "out", "io-stop");
  expect(stop).toBeDefined();
  expect(run.exited!.at - stop!.at).toBeGreaterThan(37_000);
  expect(status()[0]).toBe("complete");
}, 325_000);

it.skip("W5 ladder: a silent worker is killed thirty seconds after its last stdout word", async () => {
  const controller = start({ idleStart: true, preload: stalledBeforeSeal(`
    block(140_000);
    writeSync(1, "fixture final word\\n");
    block(90_000);
  `) });
  const run = await firstRun();
  let wordAt = 0;
  run.child.stdout?.on("data", () => { wordAt = Date.now(); });
  await waitFor(() => expect(event(run, "out", "idle-exit"), diagnostics(run)).toBeDefined());
  fixture.preload = "";
  const io = accepted(controller);
  say(1);
  await waitFor(() => expect(run.exited, diagnostics(run)).toBeDefined(), 185_000);
  const stop = event(run, "out", "io-stop");
  expect({ signal: run.exited?.signal, final: io.receipts.final, meter: meter(), failures: failures(controller).initFailures }).toEqual({
    signal: "SIGKILL", final: false, meter: false, failures: 1,
  });
  expect(wordAt - (stop?.at ?? 0)).toBeGreaterThan(18_000);
  expect(run.exited!.at - wordAt).toBeGreaterThanOrEqual(29_950);
  expect(run.exited!.at - wordAt).toBeLessThan(32_000);
  await waitFor(() => expect(status()).toEqual(["complete", "complete"]), 70_000);
  expect(fixture.children.length).toBeGreaterThan(1);
}, 370_000);

it("W4 batch: Stop answers the named vector batch's checkpoint charge in flight", async () => {
  const writing = join(DATA_DIR, "batch-writing");
  let stopping: Promise<void> | undefined;
  let charge: Message | undefined;
  let io: ReturnType<typeof accepted> | undefined;
  const controller = start({ preload: preload(`
    const vectors = MemoryIndex.prototype.vectors;
    MemoryIndex.prototype.vectors = function (...args) {
      writeFileSync(${JSON.stringify(writing)}, "");
      return vectors.apply(this, args);
    };
  `) });
  fixture.beforeReceive = message => {
    if (message.type !== "charge" || message.opening === true || stopping || !existsSync(writing)) return;
    charge = message;
    io = accepted(controller);
    stopping = controller.stop();
  };
  const run = await firstRun();
  await waitFor(() => expect(run.exited, diagnostics(run)).toBeDefined());
  expect(stopping, diagnostics(run)).toBeDefined();
  const stop = event(run, "out", "io-stop")!;
  const batch = event(run, "out", "index")!;
  const answer = chargeAck(run, charge!);
  expect(answer?.message.granted, diagnostics(run)).toBe(true);
  expect(run.events.indexOf(batch)).toBeLessThan(run.events.indexOf(stop));
  expect(sameReceipt(controller, io!, run), diagnostics(run)).toEqual(finalExit);
  const final = run.events.filter(e => e.direction === "in" && e.message.final === true);
  expect(final.map(e => e.message.outcome)).toEqual(["sealed"]);
  expect(typeof batch.message.requestId, diagnostics(run)).toBe("string");
  expect(stop.message.batch, diagnostics(run)).toBe(batch.message.requestId);
  expect(answer!.at).toBeGreaterThanOrEqual(stop.at);
  expect(final[0]!.at).toBeGreaterThanOrEqual(answer!.at);
  expect(indexText().join(" ")).toContain("fixture backup preference 0");
  await stopping;
}, 55_000);


// Ladder cells (design rows W2 and W6). Every ladder row enters through MemoryWorkerController.start(), the idle ask and
// the ladder's own closeChild: the fixture sends nothing and only reads the IPC it taps.
const admission = `import { helperHasGrant, withHelperGrant } from ${JSON.stringify(pathToFileURL(resolve("server/memory/helper-admission.ts")).href)};`;
const grantedStep = (marker: string, body: string) => stalledBeforeSeal(`
  await wait(110_000);
  const until = Date.now() + 20_000;
  while (!helperHasGrant(1024 * 1024) && Date.now() < until) await wait(50);
  withHelperGrant(1024 * 1024, () => { writeFileSync(${JSON.stringify(marker)}, ""); ${body} });
`) + admission;
async function ladderStop(run: Run, busy = false) {
  await waitFor(() => expect(event(run, "out", "idle-exit"), diagnostics(run)).toBeDefined());
  fixture.preload = ""; if (busy) state.idle = false;
  say(1);
  await waitFor(() => expect(event(run, "out", "io-stop"), diagnostics(run)).toBeDefined(), 150_000);
  return event(run, "out", "io-stop")!;
}

it.skip("W2 ladder: a synchronous step blocked under a real open grant outlives the ladder's quiet window", async () => {
  const marker = join(DATA_DIR, "granted-step-entered");
  const controller = start({ idleStart: true, preload: grantedStep(marker, "block(65_000);") });
  const run = await firstRun();
  const stop = await ladderStop(run, true);
  const io = accepted(controller);
  expect({ entered: existsSync(marker), grants: Reflect.get(controller, "helperGrants").size > 0, alive: run.exited === undefined }, diagnostics(run))
    .toEqual({ entered: true, grants: true, alive: true });
  await waitFor(() => expect(run.exited, diagnostics(run)).toBeDefined(), 90_000);
  expect(sameReceipt(controller, io, run), diagnostics(run)).toEqual(finalExit);
  expect(run.exited!.at - stop.at).toBeGreaterThan(35_000);
}, 380_000);

it.skip.each([
  ["beats", "await wait(290_000);"],
  ["stdout", 'for (let i = 0; i < 145; i++) { writeSync(1, "fixture still running\\n"); block(2_000); }'],
] as const)("W6 ladder: %s without progress ends at the stall bound", async (_kind, stall) => {
  const controller = start({ idleStart: true, preload: stalledBeforeSeal(stall) });
  const run = await firstRun();
  const stop = await ladderStop(run);
  const io = accepted(controller);
  await sleep(Math.max(0, stop.at + 115_000 - Date.now()));
  expect(run.exited, diagnostics(run)).toBeUndefined();
  await waitFor(() => expect(run.exited?.signal, diagnostics(run)).toBe("SIGKILL"), 12_000);
  expect(run.exited!.at - stop.at).toBeGreaterThanOrEqual(119_950);
  expect(run.exited!.at - stop.at).toBeLessThan(126_000);
  expect({ final: io.receipts.final, meter: meter(), failures: failures(controller).initFailures }).toEqual({ final: false, meter: false, failures: 1 });
}, 410_000);
it.skip.each([
  ["beats", "await wait(400_000);"],
  ["stdout", 'for (let i = 0; i < 200; i++) { writeSync(1, "fixture still running\\n"); block(2_000); }'],
] as const)("W6 ladder: %s without progress ends at the stall bound after io-stop", async (_kind, stall) => {
  const controller = start({ idleStart: true, preload: stalledBeforeSeal(stall) });
  const run = await firstRun();
  await waitFor(() => expect(event(run, "out", "idle-exit"), diagnostics(run)).toBeDefined());
  fixture.preload = "";
  const io = accepted(controller);
  say(1);
  await waitFor(() => expect(event(run, "out", "io-stop"), diagnostics(run)).toBeDefined(), 150_000);
  const stop = event(run, "out", "io-stop")!;
  await sleep(Math.max(0, stop.at + 115_000 - Date.now()));
  expect(run.exited, diagnostics(run)).toBeUndefined();
  await waitFor(() => expect(run.exited, diagnostics(run)).toBeDefined(), 15_000);
  expect({ signal: run.exited?.signal, final: io.receipts.final, meter: meter(), failures: failures(controller).initFailures }).toEqual({
    signal: "SIGKILL", final: false, meter: false, failures: 1,
  });
  expect(run.exited!.at - stop.at).toBeGreaterThanOrEqual(119_950);
  expect(run.exited!.at - stop.at).toBeLessThan(125_000);
}, 410_000);

it.each([
  { sequence: "held checkpoint", consecutive: false, alreadyStopping: false },
  { sequence: "consecutive checkpoints", consecutive: true, alreadyStopping: false },
  { sequence: "consecutive checkpoints after Stop", consecutive: true, alreadyStopping: true },
])("desktop Quit joins the worker within the server deadline ($sequence)", async ({ consecutive, alreadyStopping }) => {
  const {createGracefulShutdown, SERVER_SHUTDOWN_TIMEOUT_MS} = await import("../graceful-shutdown.ts");
  const {resetServerQuitForTest} = await import("../quit-latch.ts");
  const marker = join(DATA_DIR, "quit-checkpoint-entered");
  const armed = join(DATA_DIR, "quit-checkpoint-armed");
  const truncate = join(DATA_DIR, "quit-truncate-entered");
  const controller = start({preload: preload(`
    let requested = false;
    let batch = false;
    process.on("message", message => { if (message.type === "checkpoint") requested = true; });
    walTestHooks.checkpoint = (db, mode) => {
      if (requested && mode === "PASSIVE") {
        requested = false;
        writeFileSync(${JSON.stringify(marker)}, "");
        block(40_000);
      }
      if (existsSync(${JSON.stringify(armed)})) {
        if (mode === "PASSIVE" && !batch) {
          batch = true;
          writeFileSync(${JSON.stringify(marker)}, "");
          block(1_750);
        } else if (mode === "PASSIVE" && sealing) {
          block(1_750);
        } else if (mode === "TRUNCATE" && sealing) {
          writeFileSync(${JSON.stringify(truncate)}, "");
          block(40_000);
        }
      }
      return db.prepare("PRAGMA wal_checkpoint(" + mode + ")").get();
    };
  `)});
  const run = await firstRun();
  await indexed(run);
  const io = accepted(controller);
  expect(io.receipts.negotiated).toBe(true);
  if (consecutive) {
    writeFileSync(armed, "");
    say(1);
    await waitFor(() => expect(existsSync(marker), diagnostics(run)).toBe(true));
  } else {
    await beginCheckpoint(controller, run, marker);
  }
  const stopping = alreadyStopping ? controller.stop() : undefined;
  let joined: boolean | undefined;
  let exitRequest: { at: number; worker: Run["exited"]; joined: boolean | undefined } | undefined;
  const shutdown = createGracefulShutdown({
    cleanup: [async () => { await controller.stop(); await stopping; }, async () => { joined = await controller.haltHelper(); }],
    exit: () => { exitRequest = { at: Date.now(), worker: run.exited, joined }; },
  });
  const began = Date.now();
  try {
    shutdown();
    await waitFor(() => expect(exitRequest).toBeDefined());
    const completed = run.events.filter(e => e.direction === "in" && e.message.type === "index-checkpoint-done"
      && e.at >= began && e.at <= exitRequest!.at);
    console.log(`[Quit checkpoint] server exit at ${exitRequest!.at - began} ms, joined=${exitRequest!.joined ?? "pending"}, worker signal=${exitRequest!.worker?.signal ?? "alive"}, completions=${completed.map(e => e.at - began).join(",")}, final=${io.receipts.final}`);
    if (consecutive) {
      expect(completed.length, diagnostics(run)).toBeGreaterThanOrEqual(2);
      expect(existsSync(truncate), diagnostics(run)).toBe(true);
    }
    expect({ joined: exitRequest!.joined, signal: exitRequest!.worker?.signal }, diagnostics(run)).toEqual({ joined: true, signal: "SIGKILL" });
    expect(exitRequest!.worker!.at - began).toBeLessThan(SERVER_SHUTDOWN_TIMEOUT_MS);
    expect(exitRequest!.at - began).toBeLessThan(SERVER_SHUTDOWN_TIMEOUT_MS);
    expect(io.receipts.final).toBe(false);
  } finally { resetServerQuitForTest(); }
}, 30_000);
