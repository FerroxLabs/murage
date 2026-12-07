// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// LOWDISK-DESIGN rev3a DESIGN 6 load order (FABLE q1025-lowdiskfix 30ea78f190 High 1): the SQL write funnel (io-budget.ts) reaches the start-window
// switch through the leaf read-only-state.ts, never through read-only-start.ts -> db-busy.ts -> io-budget.ts. With that cycle, a process whose first
// import reaches io-budget.ts runs db-busy.ts's top-level setBusyWitness before io-budget.ts has evaluated (ReferenceError at load).
// Each row imports one module FIRST in a fresh node process, the way a worker or a test file does.
// Owners: this test and the switch = q1025-lowdiskfix.
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

const SERVER_DIR = import.meta.dirname;

describe("low-disk start switch: modules that reach io-budget.ts load first in a fresh process", () => {
  for (const module of ["io-budget.ts", "wal-maintenance.ts", "transcript-read.ts", "db-busy.ts"]) {
    it(`${module} loads as the first import`, { timeout: 60_000 }, () => {
      const url = pathToFileURL(join(SERVER_DIR, module)).href;
      const run = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(url)}); process.exit(0);`], {
        cwd: join(SERVER_DIR, ".."), encoding: "utf8", timeout: 50_000, windowsHide: true,
        env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: process.env.HOME ?? "", NODE_ENV: "test" },
      });
      const stderr = run.stderr ?? "";
      expect({ module, status: run.status, loadError: /ReferenceError|Cannot access .* before initialization/.test(stderr) }, stderr.slice(-3000))
        .toEqual({ module, status: 0, loadError: false });
    });
  }
});
