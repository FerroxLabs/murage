// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Flux memory capture answers (1.0.25, MAIN 2026-11-28): a 429 memory_rate_limit is waited out by its Retry-After (bounded) and is
// never read as "no memories"; a 409 key_bound_to_other_principal (the owner changed the Flux key) switches off that ONE bot space
// for that key, not the whole key. Driven through FluxMemoryCapture.observe, the way the server drives it.
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { FluxMemoryCapture, type FluxCaptureDeps } from "./flux-memory-capture.ts";
import { setFluxMemorySettings } from "./flux-memory-headers.ts";
import { fluxKeyFingerprint, fluxKeyOff, noteFluxSpaceUsed, setFluxKeyOff, tombstoneFluxSpace } from "./flux-memory-spaces.ts";

const FLUX_KEY_BOUND_CODE = "key_bound_to_other_principal";
const KEY = "sk-flux-capture-answers-key";
const OTHER_KEY = "sk-flux-capture-answers-other";
const SPACE = `bot:${"a".repeat(64)}`;
const TAG = "d".repeat(64);
const owner = { botId: "b1", audience: "owner" as const, decidedOwner: true };
type Answer = { status: number; headers?: Record<string, string>; body?: unknown };

function rig(answers: Answer[], over: Partial<FluxCaptureDeps> = {}) {
  const sent: string[] = [], logs: string[] = [], sleeps: number[] = [], gone: Array<[string, string, string | null]> = [], keyOff: Array<string | null> = [];
  const queue = [...answers];
  const capture = new FluxMemoryCapture({
    key: () => KEY, threadCaptures: () => true, userText: () => "my sister is called Ana", asksFirst: () => false,
    ledger: {
      noteUsed: () => ({ space: SPACE, tag: TAG }), keyOff: () => false, setKeyOff: (_fp, code) => { keyOff.push(code); }, accepted: () => {},
      threadForgotten: () => {}, spaceGone: (space, fp, code) => { gone.push([space, fp, code]); }, limit: () => {},
    },
    sleep: async (ms) => { sleeps.push(ms); }, log: line => logs.push(line),
    fetch: (async (url: string) => {
      sent.push(String(url));
      const answer = queue.shift() ?? { status: 202 };
      return new Response(answer.body === undefined ? null : JSON.stringify(answer.body), { status: answer.status, headers: answer.headers ?? {} });
    }) as typeof fetch,
    ...over,
  });
  const turn = async () => {
    capture.begin({ threadId: "t1", warmIdentity: owner });
    capture.observe({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Noted: your sister is Ana.", threadId: "t1" } as never);
    capture.observe({ type: "turn.completed", ok: true, threadId: "t1", turnId: "u1" } as never);
    await Promise.all([...capture.inflight]);
  };
  return { sent, logs, sleeps, gone, keyOff, turn, capture };
}

beforeEach(() => setFluxMemorySettings({ external: true })); // the owner saved "Use Flux memory" on (off until saved on, H06)
afterEach(() => setFluxMemorySettings({}));

describe("429 memory_rate_limit", () => {
  const limited = (retryAfter: string): Answer => ({ status: 429, headers: { "retry-after": retryAfter }, body: { error: { code: "memory_rate_limit" } } });

  it("waits the Retry-After seconds, then sends the same capture again and it lands", async () => {
    const { sent, sleeps, logs, turn } = rig([limited("7"), { status: 202, body: { source_id: "s1" } }]);
    await turn();
    expect(sleeps).toEqual([7000]);
    expect(sent).toHaveLength(2);
    expect(logs).toContain("[flux] memory-capture ok status=202");
  });

  it("a Retry-After beyond the bound is not waited for: one request, a plain failure line, no success", async () => {
    const { sent, sleeps, logs, turn } = rig([limited("600"), { status: 202 }]);
    await turn();
    expect(sleeps).toEqual([]);
    expect(sent).toHaveLength(1);
    expect(logs).toEqual(["[flux] memory-capture failed status=429"]);
  });

  it("without a Retry-After the fixed backoff still applies, and every attempt is a real request", async () => {
    const { sent, sleeps, turn } = rig([{ status: 429, body: { error: { code: "memory_rate_limit" } } }, { status: 429 }, { status: 429 }]);
    await turn();
    expect(sleeps).toEqual([1000, 4000]);
    expect(sent).toHaveLength(3);
  });
});

describe("429 wait and a deleted conversation", () => {
  it.each([["conversation", (c: FluxMemoryCapture) => c.forgetThread("t1")], ["bot", (c: FluxMemoryCapture) => c.forgetBot("b1")]] as const)("the default Retry-After wait ends when the %s is deleted: the capture settles at once and sends nothing more", async (_what, forget) => {
    const { sent, capture } = rig([{ status: 429, headers: { "retry-after": "30" }, body: { error: { code: "memory_rate_limit" } } }, { status: 202 }], { sleep: undefined });
    capture.begin({ threadId: "t1", warmIdentity: owner });
    capture.observe({ type: "item.completed", itemType: "assistant_text", origin: "engine", text: "Noted: your sister is Ana.", threadId: "t1" } as never);
    capture.observe({ type: "turn.completed", ok: true, threadId: "t1", turnId: "u1" } as never);
    await expect.poll(() => sent.length).toBe(1);
    await new Promise(resolve => setTimeout(resolve, 100));
    forget(capture);
    const started = Date.now();
    await Promise.all([...capture.inflight]);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(sent).toHaveLength(1);
  });
});

describe("409 key_bound_to_other_principal", () => {
  const bound: Answer = { status: 409, body: { error: { code: FLUX_KEY_BOUND_CODE } } };

  it("tombstones that bot space for the key, never turns the whole key off, never retries", async () => {
    const { sent, sleeps, gone, keyOff, logs, turn } = rig([bound, { status: 202 }]);
    await turn();
    expect(sent).toHaveLength(1);
    expect(sleeps).toEqual([]);
    expect(keyOff).toEqual([]);
    expect(gone).toEqual([[SPACE, fluxKeyFingerprint(KEY), FLUX_KEY_BOUND_CODE]]);
    expect(logs).toEqual(["[flux] memory-capture key-bound status=409"]);
  });

  it("an ordinary 409 (consent off) still turns the key off, and tombstones nothing", async () => {
    const { keyOff, gone, turn } = rig([{ status: 409, body: { error: { code: "memory_account_not_enabled" } } }]);
    await turn();
    expect(keyOff).toEqual(["memory_account_not_enabled"]);
    expect(gone).toEqual([]);
  });

  it("on the real ledger: the bound space sends nothing again with that key, the key stays on, and the new key still captures", () => {
    const db = new DatabaseSync(":memory:");
    const fp = fluxKeyFingerprint(KEY), otherFp = fluxKeyFingerprint(OTHER_KEY);
    const target = noteFluxSpaceUsed(db, "t1", "b1", fp)!;
    expect(target).not.toBeNull();
    tombstoneFluxSpace(db, target.space, fp, FLUX_KEY_BOUND_CODE);
    expect(noteFluxSpaceUsed(db, "t1", "b1", fp)).toBeNull();
    expect(fluxKeyOff(db, fp)).toBe(false);
    expect(noteFluxSpaceUsed(db, "t1", "b2", fp)).not.toBeNull();
    expect(noteFluxSpaceUsed(db, "t1", "b1", otherFp)).not.toBeNull();
    setFluxKeyOff(db, fp, "memory_account_not_enabled");
    expect(fluxKeyOff(db, fp)).toBe(true);
  });
});

it("a capture retry belongs to the connection that started the turn", async () => {
  let key = KEY;
  const { sent, turn } = rig([{ status: 503 }, { status: 202 }], {
    key: () => key,
    sleep: async () => { key = OTHER_KEY; },
  });
  await turn();
  expect(sent).toHaveLength(1);
});
