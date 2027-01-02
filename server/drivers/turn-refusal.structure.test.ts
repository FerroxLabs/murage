// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Rules 67 and 68c, structurally: no driver hands an engine an allow except through its turn's refusal, and the hook's
// liveness is set in one place only. A bypass anywhere in these files fails here.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { HOOK_LIVENESS_MS } from "./codex-hook.ts";

const here = dirname(fileURLToPath(import.meta.url));
const DRIVERS = ["codex.ts", "codex-hook.ts", "claude.ts", "pi.ts", "acp/core.ts"];
const read = (file: string) => readFileSync(join(here, file), "utf8");
/** Lines with a comment stripped, numbered from 1. */
const linesOf = (text: string) => text.split("\n").map((line, i) => ({ n: i + 1, code: line.replace(/\/\/.*$/, "") }));

/** An allow ANSWER: an object literal value, never a type (`"allow" |`, `"allow";`). */
const ALLOW_ANSWER = /\b(decision|behavior)\s*:\s*"allow"\s*[,}]/g;

describe("turn-refusal structure", () => {
  it("has no literal allow answer outside refusal.allow(...) in any driver", () => {
    const bypasses: string[] = [];
    for (const file of DRIVERS) {
      for (const { n, code } of linesOf(read(file))) {
        for (const match of code.matchAll(ALLOW_ANSWER)) {
          const opener = code.lastIndexOf("refusal.allow(", match.index);
          if (opener < 0) bypasses.push(`${file}:${n}: ${code.trim()}`);
        }
      }
    }
    expect(bypasses).toEqual([]);
  });

  it("sets hookLive only inside TurnRefusal.acceptProof", () => {
    const LIVE = /hookLive\s*=\s*true/;
    for (const file of DRIVERS) {
      expect(linesOf(read(file)).filter(({ code }) => LIVE.test(code)).map(({ n }) => `${file}:${n}`)).toEqual([]);
    }
    const own = read("turn-refusal.ts");
    const start = own.indexOf("acceptProof(): boolean {");
    expect(start).toBeGreaterThan(0);
    const end = own.indexOf("\n  }", start);
    const outside = own.slice(0, start) + own.slice(end);
    expect(LIVE.test(outside)).toBe(false);
    expect(LIVE.test(own.slice(start, end))).toBe(true);
  });

  it("asks the refusal first on every Codex path that can answer or settle", () => {
    const codex = read("codex.ts");
    const firstLines = (marker: string, count: number) => {
      const at = codex.indexOf(marker);
      expect(at, marker).toBeGreaterThan(0);
      // the first statements of the body, comment lines skipped
      return codex.slice(at).split("\n").slice(1).filter((line) => !line.trim().startsWith("//")).slice(0, count).join("\n");
    };
    expect(firstLines("const onPreTool = async (delivery: HookDelivery): Promise<HookAnswer> => {", 1)).toMatch(/refusal\./);
    // MAIN RULING INT-CONFLICT-DEFAULT 628bc2fabe / 3c16dea6070 / eb01447e7d: async posture wait retains refusal before normal request handling; only fixed cancellation precedes it.
    // G1a CX1 (df1617dc60b, 7e0be9c93b4): the body sits behind one wrapper that hands it the fixed cancellation and ends its refusals at the turn.
    const at = codex.indexOf("const handleServerRequestBody = async (msg: any, cancelNativeRequest: () => Promise<boolean>) => {");
    expect(at).toBeGreaterThan(0);
    const handler = codex.slice(at);
    const refused = handler.indexOf("if (refusal.refused || stopRequested) { void cancelNativeRequest(); return; }");
    expect(refused).toBeGreaterThan(0);
    expect(refused).toBeLessThan(handler.indexOf("const method = msg.method as string;"));
    // the body is reached through the wrapper only, and the cancellation it is handed is the fixed negative reply
    expect(codex.match(/handleServerRequestBody\(/g)).toHaveLength(1);
    expect(firstLines('const handleServerRequest = async (msg: any, site = "codex.dispatch.direct"): Promise<unknown> => {', 3))
      .toMatch(/^\s*const cancel = nativeRequestCanceller\(msg\);\s*try \{ await handleServerRequestBody\(msg, cancel\); \}\s*catch \(error\) \{ return onDispatchError\(error, site, msg, cancel\); \}$/);
    const canceller = codex.slice(codex.indexOf("const nativeRequestCanceller = (msg: any): (() => Promise<boolean>) => {"));
    expect(canceller.slice(0, canceller.indexOf("\n      };"))).toContain("...idleRefusal(String(msg.method))");
    // CLOSE-STOP-1014 puts the stop-end line first; stopWins is false on a refused turn, so the refusal still settles before a clean end
    // MAIN RULING INT-CONFLICT-DEFAULT 628bc2fabe / 95013190afb: retain the optional terminal provenance argument while checking refusal in the first four statements.
    expect(firstLines('const settle = async (ok: boolean, stopReason: string | null, terminalSite?: "turn_completed" | "held_done"): Promise<void> => {', 5)).toMatch(/if \(fencedOf\(turnOwner\)\) \{ ok = false; stopReason = "memory-refused"; \}[\s\S]*refusal\.refused/);
    // (G1a P1: a claimed refusal's own line, which can only end the turn refused, is the one statement added before it)
    expect(firstLines('case "item/started": {', 2)).toMatch(/refusal\.noteStarted\(\)/);
    // every card's finish turns a late allow into a deny before anything else
    const finishes = [...codex.matchAll(/const finish: AskFinish = \([^)]*\) => \{\n(.*)\n/g)];
    expect(finishes.length).toBeGreaterThanOrEqual(2);
    for (const finish of finishes) expect(finish[1]).toMatch(/refusal\.verdict\(/);
    // the turn's refusal is one per turn, made where the hook table is
    expect(codex.match(/new TurnRefusal\(/g)).toHaveLength(1);
  });
  // Rule 68c (AMEND-13 r2): the bound is ten seconds, set once per turn before turn/start is written, and nothing extends it
  it("starts the one SessionStart bound before turn/start is sent and never extends it", () => {
    expect(HOOK_LIVENESS_MS).toBe(10_000);
    const codex = read("codex.ts");
    const code = linesOf(codex).map(({ code }) => code).join("\n");
    // one bound per turn: created behind `liveness ??=`, never reassigned, its timer cleared only by the proof
    expect(code.match(/liveness \?\?= new Promise/g)).toHaveLength(1);
    expect(code.match(/\bliveness = /g)).toBeNull();
    expect(code.match(/clearTimeout\(timer\); resolveLive\(refusal\.acceptProof\(\)\)/g)).toHaveLength(1);
    const bodyAt = code.indexOf("liveness ??= new Promise");
    const body = code.slice(bodyAt, code.indexOf("return liveness;", bodyAt));
    expect(body.match(/setTimeout\(/g)).toHaveLength(1);
    expect(body.match(/clearTimeout\(/g)).toHaveLength(1);
    // the bound starts before the turn/start request is written, with nothing awaited between them
    const started = code.indexOf('if (hookGate && !refusal.hookLive && (method === "turn/start" || method === "review/start")) void proveLiveness();');
    // MAIN RULING INT-CONFLICT-DEFAULT 628bc2fabe / b2c9cd39c07: the synchronous connected writer owns the frame; keep the no-await liveness ordering at that actual write.
    const sent = code.indexOf("return (issued.frame = request(method, registerBusyloopRequestSite", started);
    expect(started).toBeGreaterThan(0);
    expect(sent).toBeGreaterThan(started);
    expect(code.slice(started, sent).split("\n").slice(1).join("\n")).not.toMatch(/\bawait\b/);
  });

  // Rule 68c: until the proof, an approval request is held and a clean end waits; neither is answered or accepted unproven
  it("holds approval requests and a clean end on a gated turn until the SessionStart proof", () => {
    const code = linesOf(read("codex.ts")).map(({ code }) => code).join("\n");
    expect(code).toMatch(/if \(hookGate && !refusal\.hookLive\) void proveLiveness\(\)\.then\(\(\) => \{ if \(!abandoned\) return handleServerRequest\(msg, "codex\.dispatch\.gated"\); \}\);\s*else void handleServerRequest\(msg\);/);
    // every clean end waits for the proof; only the user's Stop (the process is killed: not a clean end of engine work) does not (F4 design 2a).
    // A Stop that comes in while the clean end waits wins (STOP1); otherwise an unproven hook ends it as the refusal, never clean.
    expect(code).toMatch(/if \(ok && hookGate && !refusal\.hookLive && !\(stopRequested && stopReason === "cancelled"\)\) \{\s*const live = await gate\.cleanupStep\(entry, proveLiveness\(\)\);\s*if \(state\.settled\) return;\s*if \(fencedOf\(turnOwner\)\) return settle\(false, "memory-refused"\);\s*if \(stopWins\(stopReason\)\) \[ok, stopReason\] = stopEnd\(\);\s*else if \(!live\) return;\s*\}/);
  });
});
