// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// L5a 3B: detector and actual bus/serialization/sink timings are separate.
// These tests do not certify policy allocation bounds; 1A owns those counters.
import { cpus, loadavg } from "node:os";
import { describe, expect, it, vi } from "vitest";
import { createLabelStream, findSecretLabels, scanLabelDelta } from "../shared/md-secret-label.mjs";
import type { RuntimeEvent } from "./contracts.ts";
import { EventBus } from "./harness/bus.ts";
import { redactOwnerZone, redactSecretsForSink } from "./redact.ts";

// PROVISIONAL INTERFACE: frozen F4 exists only after 1B. The base raw path is
// exercised unchanged, so a safety assertion fails on leaked bytes, not import.
function listen(bus: EventBus, callback: (value: unknown) => void) {
  const current = bus as unknown as {
    subscribeAudience?: (fn: (e: unknown) => void, options: { durable: boolean }) => () => void;
    subscribe: (fn: (e: unknown) => void, options: { durable: boolean }) => () => void;
  };
  return current.subscribeAudience ? current.subscribeAudience(callback, { durable: false })
    : current.subscribe(callback, { durable: false });
}
const HOSTILE = [
  ["labels", "**password**: alpha1234 "], ["pem", "-----BEGIN PRIVATE KEY-----"],
  ["hyphens", "a-"], ["whitespace", " \t"], ["marks", "`«»_"], ["underscores", "a_"],
  ["clean", "The next step is ready.\n"],
] as const;
function medianRun(run: () => void) {
  run(); // warmup, never included in the median
  const samples = Array.from({ length: 7 }, () => {
    const start = performance.now(); run(); return performance.now() - start;
  }).sort((a, b) => a - b);
  return samples[3]!;
}
function sample(unit: string, size: number) { return unit.repeat(Math.ceil(size / unit.length)).slice(0, size); }

describe("redact-performance", () => {
  it("redact-performance.detector", { tags: ["perf-budget"] }, () => {
    const measurements = HOSTILE.map(([shape, unit]) => {
      const small = sample(unit, 64 * 1024), large = sample(unit, 256 * 1024);
      const t64 = medianRun(() => { findSecretLabels(small); });
      const t256 = medianRun(() => { findSecretLabels(large); });
      return { shape, t64, t256, ratio: t256 / Math.max(t64, 0.1) };
    });
    console.info(JSON.stringify({ path: "detector", hardware: cpus()[0]?.model, cpus: cpus().length, load: loadavg(), measurements }));
    for (const row of measurements) {
      expect(row.t256, row.shape).toBeLessThan(250);
      expect(row.ratio, row.shape).toBeLessThan(6);
    }
  });

  it("redact-performance.end-to-end", { tags: ["perf-budget"] }, () => {
    const bus = new EventBus(() => {});
    let serializations = 0;
    const off = listen(bus, value => { redactSecretsForSink(JSON.stringify(value)); serializations++; });
    let id = 0;
    const run = (text: string) => bus.publish({ eventId: `perf-${++id}`, provider: "fake", threadId: "perf-thread",
      createdAt: "2026-11-10T00:00:00.000Z", type: "item.completed", itemType: "assistant_text", origin: "engine", text } as RuntimeEvent);
    try {
      const measurements = HOSTILE.map(([shape, unit]) => {
        const small = sample(unit, 64 * 1024), large = sample(unit, 256 * 1024);
        const t64 = medianRun(() => run(small));
        const t256 = medianRun(() => run(large));
        return { shape, t64, t256, ratio: t256 / Math.max(t64, 0.1) };
      });
      console.info(JSON.stringify({ path: "bus+serialization+sink", hardware: cpus()[0]?.model, load: loadavg(), measurements }));
      expect(serializations).toBeGreaterThan(0);
      for (const row of measurements) {
        expect(row.t256, row.shape).toBeLessThan(250);
        expect(row.ratio, row.shape).toBeLessThan(6);
      }
    } finally { off(); bus.detachAll(); }
  });

  it("redact-performance.one-unit", () => {
    // A proxy counts real scanner state operations, independently of timings.
    // This is scanner work only, not a fabricated collector allocation metric.
    function count(size: number) {
      let operations = 0;
      const state = new Proxy(createLabelStream(), {
        get(target, key, receiver) { operations++; return Reflect.get(target, key, receiver); },
        set(target, key, value, receiver) { operations++; return Reflect.set(target, key, value, receiver); },
      });
      const text = sample("ordinary words a_b\n", size);
      for (const char of text) expect(scanLabelDelta(state, char)).toBe(-1);
      expect(state.win.length).toBeLessThanOrEqual(18);
      return operations;
    }
    const small = count(16 * 1024), large = count(64 * 1024);
    expect(large).toBeLessThanOrEqual(small * 4 + 128);
    expect(large).toBeLessThan(64 * 1024 * 40);
    console.info(JSON.stringify({ path: "one-unit-scanner-state", operations16Ki: small, operations64Ki: large }));
  });

  it("redact-performance.owner-json", { tags: ["perf-budget"], timeout: 60_000 }, () => {
    const json = (size: number) => JSON.stringify(Array.from({ length: size }, (_, id) => ({ id, name: "fixture" })));
    const small = json(2_500), large = json(10_000);
    expect(redactOwnerZone(small)).toBe(small);
    const t64 = medianRun(() => { redactOwnerZone(small); });
    const t256 = medianRun(() => { redactOwnerZone(large); });
    console.info(JSON.stringify({ path: "owner-json", load: loadavg(), t64, t256 }));
    expect(t256).toBeLessThan(250);
    expect(t256 / Math.max(t64, 0.1)).toBeLessThan(6);
  });

  // q1025-int (OPUS 8941 / FABLE 8038 r1redact High): every label of a whitespace-free run took the whole rest of the run as its token,
  // graded it, and moved on without copying, so K labels cost K x run length. Each row is a different joiner (the delimiter class
  // OWNER_TOKEN does not stop at); a short-valued id is no secret, so the clean text stays as written.
  const OWNER_RUNS: Array<[string, string, (n: number) => string]> = [
    ["query-and", "&", n => "https://example.invalid/x?" + Array.from({ length: n }, (_, id) => `id=${id}`).join("&")],
    ["pipe-code", "|", n => Array.from({ length: n }, (_, id) => `code=${id}`).join("|")],
    ["inline-code", " ", n => "`" + Array.from({ length: n }, (_, id) => `id=${id}`).join(" ") + "`"],
    // tokens of 16+ characters: the span grades as key material, so each id label reaches the credential-shape check
    ["inline-code-long", " ", n => "`" + Array.from({ length: n }, () => "id=abcdefghijklmnopqr").join(" ") + "`"],
    ["path-code", "/", n => "https://example.invalid" + Array.from({ length: n }, (_, id) => `/code=${id}`).join("")],
    // ASTRA a50dc73618 High: each label of one inline-code span searched for the same closing backtick and trimmed the same run of spaces before it
    ["inline-code-trail", " ", n => "`" + Array.from({ length: n }, (_, id) => `id=${id}`).join(" ") + " ".repeat(24 * n) + "`"],
    // OPUS eff256c6ff High: an asymmetric closer ( [ { is one far close shared by every label before it, so each label graded the whole rest of the span
    ["paren-id", " ", n => Array.from({ length: n }, (_, id) => `id=(${id}`).join(" ") + " )"],
    ["bracket-code", " ", n => Array.from({ length: n }, (_, id) => `code=[${id}`).join(" ") + " ]"],
    ["brace-id", " ", n => Array.from({ length: n }, (_, id) => `id={${id}`).join(" ") + " }"],
    // OPUS/ASTRA c28a303ea5 High: each label searched for the next newline and the next backtick from the label onward, so a line of labels
    // followed by a long tail with neither searched the whole tail once per label (a two-byte string: a one-byte tail is searched by memchr,
    // too fast at this size to tell x4 from x16 by time)
    ["newline-free-tail-wide", " ", n => Array.from({ length: n }, (_, id) => `id=${id}`).join(" ") + " kept → words".repeat(3 * n)],
  ];
  // Not a perf-budget row (those skip on a busy host): the margin is two orders of magnitude (several seconds on the quadratic code at this size
  // against tens of ms), so one bound holds on any host.
  // q1026-redactbuild S1 owner flip (MAIN-RULING :13703 + :13732): the planted secret was an 18-char labelled value, which the owner's
  // view now shows (no value shape); the guard "the bounded scan still masks it in place" keeps its point with a value-shape key (a
  // 40-run of three classes, rule G), which the owner's view masks
  const OWNER_RUN_SECRET = ["Xk4Rt9Lm2P", "q8Zv3Nw6Hy", "1Bc5Jd7Fg0", "Ks4Ta2Ue8W"].join("");
  for (const [shape, joiner, build] of OWNER_RUNS) {
    it(`redact-performance.owner-run.${shape}`, { timeout: 400_000 }, () => {
      const text = build(32_000), secret = OWNER_RUN_SECRET;
      expect(text.length).toBeGreaterThan(250_000);
      const timed = (input: string) => { const started = performance.now(); const shown = redactOwnerZone(input); return { shown, ms: performance.now() - started }; };
      const small = timed(build(8_000)), large = timed(text);
      expect(small.shown).toBe(build(8_000));
      expect(large.shown).toBe(text);
      // linear: x4 the input is about x4 the time (x16 when quadratic); the floor keeps a quiet 8k run from setting the ratio
      expect(large.ms / Math.max(small.ms, 25), `${shape}: ${Math.round(small.ms)} ms at 8k, ${Math.round(large.ms)} ms at 32k`).toBeLessThan(9);
      expect(large.ms, `${shape}: ${Math.round(large.ms)} ms for ${text.length} characters`).toBeLessThan(2_000);
      // the run's last label is a secret: the bounded scan still masks it in place (a scan that does nothing fails here)
      const masked = redactOwnerZone(text + joiner + "password=" + secret + " and then kept words");
      expect(masked.startsWith(text + joiner + "password=")).toBe(true);
      expect(masked).not.toContain(secret);
      expect(masked.endsWith(" and then kept words")).toBe(true);
      expect(masked.length).toBeLessThan(text.length + 200);
    });
  }

  // the same High counted, not timed: time barely tells x4 from x16 on this row (one of the two searches put back is ~x10 on a busy host),
  // so this counts the characters the owner pass searches with indexOf on the text itself; linear in the text, not labels x tail
  it("redact-performance.owner-run.newline-free-tail-searched", () => {
    const run = Array.from({ length: 8_000 }, (_, id) => `id=${id}`).join(" ") + " kept → words".repeat(24_000);
    const secret = OWNER_RUN_SECRET, text = run + " password=" + secret + " and then kept words";
    const indexOf = String.prototype.indexOf;
    let searched = 0;
    const spy = vi.spyOn(String.prototype, "indexOf").mockImplementation(function (this: string, search: string, from?: number) {
      const found = indexOf.call(this, search, from);
      if (this.length === text.length) searched += (found === -1 ? text.length : found + 1) - Math.max(0, from ?? 0);
      return found;
    });
    let shown: string;
    try { shown = redactOwnerZone(text); } finally { spy.mockRestore(); }
    // the pass still runs and masks in place (a pass that does nothing searches nothing), and the rest is kept
    expect(shown.startsWith(run + " password=")).toBe(true);
    expect(shown).not.toContain(secret);
    expect(shown.endsWith(" and then kept words")).toBe(true);
    expect(searched, `${searched} characters searched in a ${text.length}-character text`).toBeLessThan(8 * text.length);
  });

  it("redact-performance.many-streams", () => {
    // Interleaving 4,096 independent detector states must not share a latch.
    // CLEAN admission/stream-cap allocation remains the 1A policy suite's proof.
    const streams = Array.from({ length: 4096 }, () => createLabelStream());
    for (const char of "ordinary line\n") for (const state of streams) expect(scanLabelDelta(state, char)).toBe(-1);
    expect(scanLabelDelta(streams[0]!, "**password**:")).toBeGreaterThanOrEqual(0);
    for (const state of streams.slice(1)) {
      expect(scanLabelDelta(state, "still clean\n")).toBe(-1);
      expect(state.win.length).toBeLessThanOrEqual(18);
    }
  });

  it("redact-performance.end-to-end.unknown-accessor", async () => {
    let getterReads = 0;
    const unknown = Object.defineProperty({}, "tripwire", { enumerable: true, get() { getterReads++; return "PRIVATE_ACCESSOR_VALUE"; } });
    const input = { eventId: "accessor", provider: "fake", threadId: "accessor-thread", createdAt: "2026-11-10T00:00:00.000Z",
      type: "content.delta", streamKind: "assistant_text", delta: "**password**:", raw: { source: "fixture", payload: unknown } } as RuntimeEvent;
    const bus = new EventBus(() => {});
    let release!: () => void;
    let held = true;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    bus.gateDeliveries({ held: () => held, wait: () => waiting, isBusy: () => false });
    // Accounting must not stringify the raw graph, even while a writer waits.
    const current = bus as unknown as { subscribeExecution?: (fn: (e: unknown) => void) => () => void;
      subscribe: (fn: (e: unknown) => void) => () => void };
    const delivered: unknown[] = [];
    const off = current.subscribeExecution ? current.subscribeExecution(e => delivered.push(e)) : current.subscribe(e => delivered.push(e));
    const stringify = vi.spyOn(JSON, "stringify");
    try {
      bus.publish(input);
      const accountedRaw = stringify.mock.calls.some(([value]) => value === input);
      held = false; release();
      await vi.waitFor(() => expect(delivered).toHaveLength(1));
      expect(delivered[0]).toBe(input);
      expect(getterReads).toBe(0);
      expect(accountedRaw).toBe(false);
    } finally { held = false; release(); stringify.mockRestore(); off(); bus.detachAll(); }
  });
});
