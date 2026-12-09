// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1025-b34race (owners: witness + os-disk-written.ts fallback = q1025-b34race; io-meter.ts loader = scperf-p1; fold = MAIN).
// macOS nightly B34 Q13 (board :16021): on every macOS runner the io watchdog logged "os writes unknown (the engine-exclusion helper's
// diskWritten could not be read)" each minute, background work stayed at half rate and the owner statement's learning never landed.
// Measured on macOS (public try run 47567829408): the engine-exclusion slot held an object WITHOUT diskWritten (the lock stand-in a
// test server runs with) while the qualified native meter addon, loaded on its own by loadIoMeterAddon, was present. The reader asked
// only the first, so the kernel count read UNKNOWN for good.
// Invariant: on macOS the OS write count is unknown only when NEITHER loaded addon can answer. Real path: the real loaders put the
// stand-in in the exclusion slot and the real compiled meter addon in the meter slot; the readings are taken through readProcess and
// readAdmissionProcess (io-budget.ts, the tick's and the admission ledger's readers) and the real IoBudget tick. Injected: only
// process.platform and, where the compiled addon has none (Linux builds leave diskWritten out), the kernel counter on the loaded
// meter addon object.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { forgetExclusionAddon, loadExclusionAddon } from "./engine-exclusion.ts";
import { BLOCK_BYTES, IoBudget, readAdmissionProcess, readProcess } from "./io-budget.ts";
import { ioMeterNativePath, resetIoMeterForTest } from "./io-meter.ts";
import { buildNativeMeter } from "./memory/testing/native-meter-build.ts";
import { darwinWrittenBytes, resetDarwinWrittenForTest } from "./os-disk-written.ts";
import { scannerNative } from "./sentinel/io-meter.ts";

type Counter = { diskWritten?: () => number | null };
const MINUTE = 60_000;
const realPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;
const standIn = process.env.MURAGE_ENGINE_EXCLUSION_PATH;
let home = "", meter: Counter, exclusion: Counter, meterReal: Counter["diskWritten"], count = 0;

describe.skipIf(process.platform === "win32")("macOS write count: the meter addon answers when the exclusion addon has no diskWritten", () => {
  beforeAll(() => {
    // the state measured on the macOS runners, made with the real loaders: the compiled addon becomes the meter, then the stand-in
    // the suite pins (server/testing/setup.ts) goes back into the exclusion slot
    home = mkdtempSync(join(tmpdir(), "disk-written-meter-"));
    process.env.MURAGE_ENGINE_EXCLUSION_PATH = buildNativeMeter(home);
    forgetExclusionAddon(); resetIoMeterForTest();
    expect(ioMeterNativePath(), "the compiled meter addon is loaded").toBeTruthy();
    process.env.MURAGE_ENGINE_EXCLUSION_PATH = standIn;
    forgetExclusionAddon();
    exclusion = loadExclusionAddon() as unknown as Counter;
    meter = scannerNative() as unknown as Counter;
    expect(exclusion, "an exclusion addon is loaded").toBeTruthy();
    expect(meter, "the meter addon is loaded").toBeTruthy();
    expect(meter, "two objects: the stand-in is not the meter").not.toBe(exclusion);
    expect(typeof exclusion.diskWritten, "the exclusion slot holds an object without diskWritten").toBe("undefined");
    meterReal = meter.diskWritten;
  });
  afterEach(() => {
    Object.defineProperty(process, "platform", realPlatform);
    if (meterReal) meter.diskWritten = meterReal; else delete meter.diskWritten;
    delete exclusion.diskWritten;
    resetDarwinWrittenForTest();
  });
  afterAll(() => {
    if (standIn === undefined) delete process.env.MURAGE_ENGINE_EXCLUSION_PATH; else process.env.MURAGE_ENGINE_EXCLUSION_PATH = standIn;
    forgetExclusionAddon(); resetIoMeterForTest();
    if (home) rmSync(home, { recursive: true, force: true });
  });
  /** The kernel counter on the meter addon: 3 MiB more at every read. */
  const meterCounts = () => { count = 0; resetDarwinWrittenForTest(); meter.diskWritten = () => (count += 3 * 1024 * 1024); };

  it("W1 the tick's reader (readProcess on darwin) reads the meter addon's count: the OS bytes are known", () => {
    meterCounts();
    const reading = readProcess("darwin");
    expect(reading.osKnown, "the OS count is known").not.toBe(false);
    expect(reading.fsWriteBlocks * BLOCK_BYTES, "and it is the meter addon's count").toBe(count);
    expect(count).toBe(3 * 1024 * 1024);
  });

  it("W2 the admission ledger's reader (readAdmissionProcess on darwin) has a valid OS source", () => {
    meterCounts();
    Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
    const reading = readAdmissionProcess();
    expect(reading.os, "the OS source is valid and carries the meter addon's count").toEqual({ total: count, known: true });
    expect(reading.osKnown).not.toBe(false);
  });

  it("W3 a minute of the real watchdog on darwin is not 'os writes unknown' and background work is not halved", () => {
    meterCounts();
    let at = 0;
    const lines: string[] = [];
    const budget = new IoBudget({ read: () => ({ ...readProcess("darwin"), at }), log: line => lines.push(line), isIdle: () => true, systemOverloaded: () => null });
    try {
      budget.tick();
      at = MINUTE;
      budget.tick();
      expect(lines.filter(line => line.includes("os writes unknown")), "no minute is blamed on an unreadable diskWritten").toEqual([]);
      expect(count, "both ticks read the meter addon").toBeGreaterThanOrEqual(2 * 3 * 1024 * 1024);
    } finally { budget.stop(); }
  });

  it("W4 fail closed is kept: neither addon has diskWritten, the count is unknown, never 0", () => {
    resetDarwinWrittenForTest();
    delete meter.diskWritten;
    expect(darwinWrittenBytes(), "no addon answers").toBeNull();
    expect(readProcess("darwin").osKnown).toBe(false);
  });

  it("W5 fail closed is kept: a meter addon count that is null, throws or goes down is unknown", () => {
    resetDarwinWrittenForTest();
    meter.diskWritten = () => null;
    expect(darwinWrittenBytes()).toBeNull();
    meter.diskWritten = () => { throw new Error("proc_pid_rusage failed"); };
    expect(darwinWrittenBytes()).toBeNull();
    meter.diskWritten = () => 500;
    expect(darwinWrittenBytes()).toBe(500);
    meter.diskWritten = () => 499;
    expect(darwinWrittenBytes(), "a count that went down").toBeNull();
  });

  it("W6 an exclusion addon that has diskWritten is still the one asked", () => {
    meterCounts();
    exclusion.diskWritten = () => 7 * 1024 * 1024 * 1024;
    expect(darwinWrittenBytes(), "the exclusion addon's count").toBe(7 * 1024 * 1024 * 1024);
    expect(count, "the meter addon was not asked").toBe(0);
  });
});
