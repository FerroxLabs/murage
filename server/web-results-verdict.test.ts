// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// N1 (1.0.21) verdict side: `web_read {result}` is approved by a pure shape rule after every guard on the call; the mint's
// clause 7 asks the real judgment whether a `url` read of the address would be held. Real autoVerdict / autoVerdictOf on a
// real own-mount call record, the real Codex hook router; nothing under test is mocked.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { autoVerdict } from "./auto-approve.ts";
import { requiredFields } from "./drivers/contracts.ts";
import { routeDelivery } from "./drivers/codex-hook.ts";
import { OWN_BUILTINS, ownWebReadResultRunsUnasked, type OwnBuiltin } from "../shared/own-servers.ts";
import { resolveCall, type GrantCall } from "../shared/app-action-grant.ts";
import { WebResults, webReadUrlUnheld } from "./web-results.ts";
import { ownerDirectTurn, ownerStartedTurn, type OwnerStartFacts } from "./owner-started.ts";

const dir = mkdtempSync(join(tmpdir(), "n1-verdict-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const MOUNTS = (Object.entries(OWN_BUILTINS) as Array<[OwnBuiltin, string]>).map(([builtin, engineName]) => ({ engineName, mountId: `own:${builtin}`, provenance: "own" as const }));
const call = (input: unknown, extra: Partial<GrantCall> = {}): GrantCall => ({ engine: "codex", toolCall: { name: "mcp__agents__web_read", input }, mcpMounts: MOUNTS, ...extra });
const LEVELS = [{ level: "Ask", bot: { autoApprove: false } }, { level: "Auto", bot: { autoApprove: true } }] as const;
const RESULT = { result: "7f3a-2-3" };

describe("N1 W1/W19: the shape rule replaces only the plain card, at Ask and at Auto", () => {
  it.each(LEVELS)("W1 (M1) $level: web_read {result} runs with no card, rule own:agents/web_read result, and is not unread (Rule 55)", ({ bot }) => {
    for (const input of [RESULT, { ...RESULT, offset: 16000 }, { ...RESULT, length: 4000 }]) {
      const verdict = autoVerdict(bot, "mcp__agents__web_read", "web_read", { call: call(input) });
      expect(verdict, JSON.stringify(input)).toMatchObject({ source: "own-unasked", rule: "own:agents/web_read result" });
      expect(typeof verdict.approve).toBe("string");
      expect(requiredFields("codex", resolveCall(call(input)), call(input))).toMatchObject({ ok: true });
    }
  });
  it.each(LEVELS)("W19 $level: url, handle, an extra key, url+result, a malformed id, a cut call or a host scope keep the base answer", ({ bot }) => {
    const base = autoVerdict(bot, "mcp__agents__web_read", "web_read", { call: call({ url: "https://docs.example.test/a" }) });
    expect(base.source).not.toBe("own-unasked");
    for (const [input, extra] of [
      [{ url: "https://docs.example.test/a" }, {}], [{ handle: "w-00000000-0000-0000-0000-000000000000" }, {}],
      [{ ...RESULT, url: "https://docs.example.test/a" }, {}], [{ ...RESULT, raw: true }, {}], [{ result: "7f3a-2-3; x" }, {}], [{ result: "../a" }, {}],
      [RESULT, { truncated: true }],
    ] as const) {
      const verdict = autoVerdict(bot, "mcp__agents__web_read", "web_read", { call: call(input, extra) });
      expect(verdict.source, JSON.stringify(input)).not.toBe("own-unasked");
    }
    expect(autoVerdict(bot, "mcp__agents__web_read", "web_read", { call: call(RESULT), scope: "local-computer" }).source).not.toBe("own-unasked");
  });
  it("W19 (M19c): a key-file path in the call itself is still held by the guard ahead of the shape rule", () => {
    const verdict = autoVerdict({ autoApprove: true }, "mcp__agents__web_read", "web_read ~/.ssh/id_ed25519", { call: call({ ...RESULT }) , exactCommand: undefined });
    expect(verdict.source).not.toBe("own-unasked");
  });
  it("the predicate is a shape rule only", () => {
    expect(ownWebReadResultRunsUnasked("own:agents", "web_read", RESULT)).toBe(true);
    expect(ownWebReadResultRunsUnasked("own:other", "web_read", RESULT)).toBe(false);
    expect(ownWebReadResultRunsUnasked("own:agents", "web_search", RESULT)).toBe(false);
    expect(ownWebReadResultRunsUnasked("own:agents", "web_read", Object.assign(Object.create({ url: "x" }), RESULT))).toBe(false);
    expect(ownWebReadResultRunsUnasked("own:agents", "web_read", [RESULT])).toBe(false);
  });
  it("the Codex hook still sends web_read {result} through ask (the table is unchanged)", () => {
    const routed = routeDelivery({ tool_name: "mcp__agents__web_read", tool_input: RESULT, tool_use_id: "u1", turn_id: "t1", cwd: dir },
      { project: dir, home: dir, mounts: [{ engineName: "agents", mountId: "own:agents", provenance: "own" }] });
    expect(routed).toMatchObject({ route: "ask" });
  });
});

describe("N1 W2: one ask judged many times gives one answer and touches no ledger", () => {
  it("W2b (M2): autoVerdict five times with the same inputs is identical and the ledger is deep-equal before and after", () => {
    const ledger = new WebResults(() => "g1", () => "7f3a");
    const claim = { botId: "b1", threadId: "t1", generation: "g1" };
    const batch = ledger.stage(claim, "release notes", [{ url: "https://docs.example.test/a" }], { ownerDirect: true, levelUncovered: true, readingOn: true, transportReady: true, judge: () => true });
    batch.commit();
    const before = structuredClone(ledger.snapshot("g1"));
    const id = batch.ids.get(0)!;
    const verdicts = Array.from({ length: 5 }, () => autoVerdict({ autoApprove: false }, "mcp__agents__web_read", "web_read", { call: call({ result: id }) }));
    for (const verdict of verdicts) expect(verdict).toEqual(verdicts[0]);
    expect(verdicts[0]).toMatchObject({ source: "own-unasked" });
    expect(ledger.snapshot("g1")).toEqual(before);
    expect(ledger.snapshot("g1")!.fetches).toBe(0);
  });
});

describe("N1 W19: mint clause 7 is the real judgment of the url read", () => {
  const judge = (bot: { autoApprove: boolean }, url: string, stop: unknown = null) =>
    webReadUrlUnheld(bot, url, { threadId: "t1", dataDir: dir, fullAccessOrigin: "owner", stopLine: () => stop as null });
  it.each(LEVELS)("$level: an ordinary public page is unheld (plain card at Ask, the level's own answer at Auto)", ({ bot }) => {
    expect(judge(bot, "https://docs.example.test/guide/install")).toBe(true);
  });
  it.each(LEVELS)("W19 (M19) $level: a key-file path, an env example or a key-shaped value is held, so no id; a stop-line hit is held", ({ bot }) => {
    for (const url of ["https://files.example.test/project/.env.example", "https://files.example.test/home/.ssh/id_rsa",
      `https://api.example.test/v1?api_key=sk-${"a".repeat(40)}`]) {
      const held = autoVerdict(bot, "mcp__agents__web_read", `web_read ${url}`, { call: call({ url }) });
      expect(held.source, url).not.toBe("own-unasked");
      expect(held.approve === null && held.rule === "own-always-ask own:agents/web_read", `${url} ${JSON.stringify(held)}`).toBe(false);
      expect(judge(bot, url), url).toBe(false);
    }
    expect(judge(bot, "https://docs.example.test/guide/install", { kind: "stop" })).toBe(false);
  });
});

describe("N1 W1 clause 1: the owner-direct proof has no No limits terms clause", () => {
  const facts: OwnerStartFacts = { directOwnerAudience: true, directThread: true, sharedWork: false, ownerOrigin: true, queuedOwnerProof: false,
    fullAccessOrigin: "owner", routineLevel: false, inheritedRoutine: false, termsAccepted: false, marks: {} };
  it("W1 (M1b): a clean install that never accepted the terms is owner-direct but not owner-started", () => {
    expect(ownerDirectTurn(facts)).toBe(true);
    expect(ownerStartedTurn(facts)).toBe(false);
    expect(ownerStartedTurn({ ...facts, termsAccepted: true })).toBe(true);
  });
  it("W18: a room, a routine, an unattended or hand-off turn and a channel origin are not owner-direct", () => {
    for (const over of [{ sharedWork: true }, { routineLevel: true }, { inheritedRoutine: true }, { marks: { unattended: true } }, { marks: { delegationRun: "r" } },
      { fullAccessOrigin: "owner-channel" as const }, { directThread: false }, { ownerOrigin: false }]) expect(ownerDirectTurn({ ...facts, ...over }), JSON.stringify(over)).toBe(false);
  });
});
