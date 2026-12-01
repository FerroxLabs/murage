// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The legacy panel close waits for the daemon to exit. Windows lists a process it is tearing down without its program or start for a
// moment (seen on a native runner: server/browser-legacy-close-native.test.ts went red with "Browser ownership is unconfirmed"). Such a
// row is no proof either way: the close keeps waiting, succeeds once the row is gone and still fails closed if it never goes.
// Deterministic companion of the native witness: the process table and the daemon reply are stand-ins, the close path is real.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import { safeWipeSync } from "./testing/safe-wipe.mjs";

const table = vi.hoisted(() => ({ rows: [] as unknown[][], calls: 0 }));
vi.mock("./engine-exclusion.ts", () => ({
  loadExclusionAddon: () => ({ processes: () => table.rows[Math.min(table.calls++, table.rows.length - 1)] }),
}));
// the 0.45.0-omb.1 row admits legacy-v1 (server/browser-panel-close-compat.test.ts and the native witness cover the row itself)
vi.mock("./browser-engine.ts", async importOriginal => ({
  ...await importOriginal<typeof import("./browser-engine.ts")>(),
  closeCapability: () => ({ cap: "legacy-v1" }),
}));
vi.mock("./browser-control-token.ts", async importOriginal => ({
  ...await importOriginal<typeof import("./browser-control-token.ts")>(),
  closeDaemonSession: vi.fn(async () => undefined),
}));
const { closeOwnedBrowser } = await import("./browser-owned-close.ts");
const { closeDaemonSession } = await import("./browser-control-token.ts");

const scratch = mkdtempSync(join(tmpdir(), "owned-close-teardown-"));
afterAll(() => safeWipeSync(scratch));
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const pid = 4242;
const engine = process.execPath;
const running = { pid, ppid: 1, mine: true, uid: 501, start: 1796076040.704116, comm: "agent-browser", exe: engine };
const tearingDown = { pid, ppid: 1, mine: true, uid: 501, start: 0, comm: "agent-browser", exe: null };
const spec = { command: engine, args: [], env: { AGENT_BROWSER_SOCKET_DIR: scratch, AGENT_BROWSER_SESSION: "panel" } };
beforeEach(() => {
  // the macOS branch of identity(): the start comes from the table itself, no Windows-only addon call
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  table.calls = 0;
});
afterEach(() => { Object.defineProperty(process, "platform", platform); vi.mocked(closeDaemonSession).mockClear(); });

it("a daemon row the table cannot read while it is torn down keeps the close waiting until the row is gone", async () => {
  table.rows = [[running], [running], [tearingDown], [tearingDown], []];
  await expect(closeOwnedBrowser(spec, pid)).resolves.toBeUndefined();
  expect(closeDaemonSession).toHaveBeenCalledTimes(1);
  expect(table.calls).toBeGreaterThanOrEqual(5);
});

it("a row that stays unreadable is never taken for an exit: the close fails closed at its deadline", async () => {
  table.rows = [[running], [tearingDown]];
  await expect(closeOwnedBrowser(spec, pid)).rejects.toMatchObject({ code: "daemon_unresponsive" });
}, 15_000);
