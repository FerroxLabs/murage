// SPDX-License-Identifier: AGPL-3.0-or-later
// Isolated fixture lifecycle owner: c3-memory. Native ledger owner: scperf-p1.
import { describe, expect, it } from "vitest";
import { IoBudget, ioBudget } from "../../io-budget.ts";

// 918340aea0 removed the per-minute background gate. The fixture still owns its application ledger.
describe("isolated memory fixture attribution", () => {
  it("charges observed write growth within an application and starts a fresh ledger for the next", () => {
    const fixture = () => new IoBudget({ read: () => ({ at: 0, fsWriteBlocks: 0, cpuMicros: 0 }), log: () => {} });
    const first = fixture();
    let written = 0;
    const close = first.registerByteSource("fixture-file", () => written);
    try {
      written = 12 * 1024 * 1024;
      first.sampleByteSource("fixture-file", "memory-worker");
      first.sampleByteSource("fixture-file", "memory-worker");
      expect(first.pendingBytes("memory-worker")).toBe(written);
      expect(fixture().pendingBytes("memory-worker")).toBe(0);
    } finally { close(); }
  });
});

// q1026-green5's row, kept beside the Projects one at the Projects fold (the shared app ledger, not a fixture instance).
describe.sequential("closed memory fixture admission", () => {
  // MAIN-RULING 2026-12-09T08:01:43Z (1) (Sean DIRECT, "DELETE PACING NOW"): background memory work no longer meets a minute cap, so
  // a spent minute refuses nothing more (918340aea07 removed BG_MINUTE_BYTES from admit). The spent room is still counted inside one
  // application.
  it("counts the spent room within one application, and a spent minute refuses no more background work", () => {
    const ticket = ioBudget.admit("BG", 12 * 1024 * 1024);
    expect(ticket).not.toBeNull();
    ioBudget.settle(ticket!, ticket!.bytes);
    expect(ioBudget.admissionState().bg).toBe(12 * 1024 * 1024);
    const more = ioBudget.admit("BG", 1);
    expect(more).not.toBeNull();
    ioBudget.settle(more!, more!.bytes);
  });
});
