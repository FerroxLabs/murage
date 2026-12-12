// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// SR05 (SWEEP-1210 bricking): a scope lease file left empty or cut short (the holder died between its create and its write: a
// full disk, a power cut) was never removed, so every turn of that bot on that engine was refused as "busy", on every start.
// Each row enters through the call the engine's turn path makes (withScopeRetry around its scope setup) with a left-over lock.
import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureDirs } from "../config.ts";
import { scopeDroidHome } from "./acp/droid.ts";
import { scopeGrokHome } from "./acp/grok-scope.ts";
import { scopedCodexHome } from "./codex-isolation.ts";
import {
  ScopeUnavailableError, currentScopeHome, resetScopeBookkeeping, scopeLockPath, setScopeRetryBoundMs, withScopeRetry,
} from "./scoped-cli-home.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";

const dirs: string[] = [];
const tmp = (prefix: string) => { const d = mkdtempSync(join(tmpdir(), prefix)); dirs.push(d); return d; };
/** The lease file a holder that died mid-write leaves: `body` bytes, last written `ageMs` ago. */
const leftOver = (root: string, body: string, ageMs: number) => {
  writeFileSync(scopeLockPath(root), body);
  const at = (Date.now() - ageMs) / 1000;
  utimesSync(scopeLockPath(root), at, at);
};

beforeEach(() => { ensureDirs(); resetScopeBookkeeping(); setScopeRetryBoundMs(250); });
afterEach(() => { setScopeRetryBoundMs(10_000); for (const d of dirs.splice(0)) removeTempDirSync(d); });

type Row = { name: string; build: () => { root: string; turn: () => unknown } };
const rows: Row[] = [
  { name: "codex (scope session)", build: () => {
    const real = tmp("sr05-codex-"); writeFileSync(join(real, "auth.json"), "LOGIN");
    const root = scopedCodexHome({ HOME: real, CODEX_HOME: real }, "0.150.0", "bot-c")!;
    return { root, turn: () => scopedCodexHome({ HOME: real, CODEX_HOME: real }, "0.150.0", "bot-c") };
  } },
  { name: "codex (another process's scope: currentScopeHome)", build: () => {
    const real = tmp("sr05-cur-"); writeFileSync(join(real, "auth.json"), "LOGIN");
    const root = scopedCodexHome({ HOME: real, CODEX_HOME: real }, "0.150.0", "bot-k")!;
    return { root, turn: () => { resetScopeBookkeeping(); return currentScopeHome("codex", root); } };
  } },
  { name: "grok", build: () => {
    const real = tmp("sr05-grok-"); writeFileSync(join(real, "auth.json"), "LOGIN");
    const first: Record<string, string | undefined> = { HOME: real, GROK_HOME: real };
    scopeGrokHome(first, "1.0.60", "bot-g");
    return { root: first.GROK_HOME!, turn: () => { const env: Record<string, string | undefined> = { HOME: real, GROK_HOME: real }; scopeGrokHome(env, "1.0.60", "bot-g"); return env.GROK_HOME; } };
  } },
  { name: "droid", build: () => {
    const real = tmp("sr05-droid-"); mkdirSync(join(real, ".factory"), { recursive: true });
    writeFileSync(join(real, ".factory", "auth.v2.file"), "LOGIN");
    const first: Record<string, string | undefined> = { HOME: real };
    scopeDroidHome(first, "0.250.0", "bot-d");
    return { root: first.FACTORY_HOME_OVERRIDE!, turn: () => { const env: Record<string, string | undefined> = { HOME: real }; scopeDroidHome(env, "0.250.0", "bot-d"); return env.FACTORY_HOME_OVERRIDE; } };
  } },
];

describe("SR05: a left-over unreadable scope lease never refuses a bot's turns for good", () => {
  for (const row of rows) {
    for (const [what, body] of [["empty", ""], ["cut short", "{\"pid\":12"]] as const) {
      it(`${row.name}: an ${what} lock older than the window is cleared and the turn's scope is set up`, async () => {
        const { root, turn } = row.build();
        leftOver(root, body, 10 * 60_000); // well past the stale window (UNREADABLE_LEASE_STALE_MS, 5 s)
        resetScopeBookkeeping();
        const outcome = await withScopeRetry(turn, row.name).then(() => "set up", (error: unknown) => error instanceof ScopeUnavailableError && error.busy ? "busy" : String(error));
        expect(outcome).toBe("set up");
        expect(existsSync(scopeLockPath(root))).toBe(false); // the lease it took was released, the left-over is gone
      });
    }
  }

  it("a lock still being written (unreadable, just made) is left alone: the turn waits, never takes the holder's lease", async () => {
    const { root, turn } = rows[0]!.build();
    leftOver(root, "", 0);
    resetScopeBookkeeping();
    await expect(withScopeRetry(turn, "codex")).rejects.toMatchObject({ busy: true });
    expect(existsSync(scopeLockPath(root))).toBe(true);
  });
});
