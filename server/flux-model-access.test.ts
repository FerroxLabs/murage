// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// H145 REDESIGN 4 I1: the durable success record behind a plan-lock hold (flux-model-access.ts). Owner: cl-planpick4.
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { transpileModule } from "typescript";
import { afterEach, describe, expect, it } from "vitest";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { classifyDataDirEntry, isRestorableDataDirName } from "./data-dir-inventory.ts";
import { fluxAccessScope, fluxModelAccessStore } from "./flux-model-access.ts";

const dirs: string[] = [];
const file = () => { const dir = mkdtempSync(join(tmpdir(), "murage-flux-access-")); dirs.push(dir); return join(dir, "flux-model-access.json"); };
afterEach(() => { for (const dir of dirs.splice(0)) removeTempDirSync(dir); });
const standard = fluxAccessScope("flux-account", "r1", "flux-standard");

describe("H145 I1 flux model access record", () => {
  it("row 5: a success survives a restart (the record is loaded at boot)", () => {
    const path = file();
    fluxModelAccessStore(path).record(standard, 2_000);
    expect(fluxModelAccessStore(path).since(standard)).toBe(2_000);
  });

  it.each([
    ["row 9: a new key revision", fluxAccessScope("flux-account", "r2", "flux-standard")],
    ["row 3: another connection", fluxAccessScope("legacy-flux", "r1", "flux-standard")],
    ["row 4: another model on the same connection", fluxAccessScope("flux-account", "r1", "flux-fast")],
  ])("%s is not a success on the held route", (_name, other) => {
    const store = fluxModelAccessStore(file());
    store.record(other, 2_000);
    expect(store.since(standard)).toBe(0);
  });

  it("row 10: an older start never replaces a newer one", () => {
    const store = fluxModelAccessStore(file());
    store.record(standard, 3_000);
    store.record(standard, 1_000);
    expect(store.since(standard)).toBe(3_000);
  });

  it("backup: the record is classified and not restored, so a restored hold waits for fresh proof on its own route", () => {
    const path = file();
    fluxModelAccessStore(path).record(standard, 2_000);
    expect(fluxModelAccessStore(path).since(standard)).toBe(2_000);
    expect(classifyDataDirEntry("flux-model-access.json")?.backup).toBe("excluded");
    // A restore carries only the restorable names of the data folder; the reopened store there knows no success.
    const restored = file();
    const from = join(path, ".."), to = join(restored, "..");
    for (const name of readdirSync(from)) if (isRestorableDataDirName(name)) copyFileSync(join(from, name), join(to, name));
    expect(fluxModelAccessStore(restored).since(standard)).toBe(0);
  });

  it("stays bounded, dropping the oldest route, and an unreadable record is no success", () => {
    const path = file();
    const store = fluxModelAccessStore(path, 3);
    for (let i = 1; i <= 4; i++) store.record(fluxAccessScope("flux-account", "r1", `model-${i}`), i);
    const reloaded = fluxModelAccessStore(path, 3);
    expect(reloaded.since(fluxAccessScope("flux-account", "r1", "model-1"))).toBe(0);
    expect(reloaded.since(fluxAccessScope("flux-account", "r1", "model-4"))).toBe(4);
    writeFileSync(path, "{not json");
    expect(fluxModelAccessStore(path).since(standard)).toBe(0);
  });
});

// N1 (cl-planpick4b): the per-thread pending entry dispatchSpendTurn (index.ts) sets before send() is released when send() throws
// synchronously, so the thread's next turn (here a non-Flux one) cannot bind to it and record a Flux success. Runs index.ts's own
// dispatch and event listener with stubs, as fuigo-root-state.test.ts T26j runs a core.ts block.
describe("H145 I1 dispatch bookkeeping", () => {
  const index = readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  const between = (from: string, to: string) => {
    const start = index.indexOf(from);
    const end = index.indexOf(to, start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    return index.slice(start, end);
  };
  const harness = () => {
    const block = between("function dispatchSpendTurn(", "/** Every server turn carries a BuiltPrompt.") + between("function noteFluxAccessEvent(", "/** I5: the owner's answer");
    const js = transpileModule(`${block}\n({ dispatchSpendTurn, noteFluxAccessEvent })`, { compilerOptions: { target: 99 } }).outputText;
    const pending = new Map<string, unknown>(), recorded: Array<[string, number]> = [];
    const run = runInNewContext(js, {
      internalTurnOwners: new Map(), DirectTurnSetupCancelled: class extends Error {}, claimOwnerLimitDispatch: () => {},
      isFluxHost: () => false, isFluxModel: () => false, fluxKey: () => null,
      fluxDispatchScope: (route: { preset?: string } | undefined) => route?.preset === "flux" ? standard : undefined,
      fluxAccessPending: pending, fluxAccessDispatches: new Map(), FLUX_MODEL_ACCESS_LIMIT: 64,
      spendGate: { dispatchStart: (_key: string, _thread: string, dispatch: () => unknown) => dispatch() },
      turnSucceeded: () => true, fluxModelAccess: { record: (scope: string, at: number) => recorded.push([scope, at]) },
    }) as { dispatchSpendTurn: (turn: unknown, fence: unknown, send: () => unknown) => unknown; noteFluxAccessEvent: (event: unknown) => void };
    const answer = (turnId: string) => {
      run.noteFluxAccessEvent({ type: "content.delta", threadId: "thread", turnId });
      run.noteFluxAccessEvent({ type: "turn.completed", threadId: "thread", turnId });
    };
    return { ...run, pending, recorded, answer };
  };
  const flux = { threadId: "thread", providerRoute: { preset: "flux", apiKey: "fixture-key" } };
  const other = { threadId: "thread", providerRoute: { preset: "openai", baseUrl: "https://provider.invalid", apiKey: "fixture-key" } };

  it("control: a Flux turn that answers records a success on its route", async () => {
    const turn = harness();
    await turn.dispatchSpendTurn(flux, {}, () => Promise.resolve({ turnId: "flux-turn" }));
    turn.answer("flux-turn");
    expect(turn.recorded.map(([scope]) => scope)).toEqual([standard]);
  });

  it("a Flux send() that throws synchronously leaves no pending entry, and the thread's next non-Flux turn records nothing", async () => {
    const turn = harness();
    expect(() => turn.dispatchSpendTurn(flux, {}, () => { throw new Error("launch record failed"); })).toThrow("launch record failed");
    expect(turn.pending.has("thread")).toBe(false);
    await turn.dispatchSpendTurn(other, {}, () => Promise.resolve({ turnId: "other-turn" }));
    turn.answer("other-turn");
    expect(turn.recorded).toEqual([]);
  });
});
