// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// q1026-gg2 (R15G third 2, downgrade-102-data-dir; the record = flux-model-access.ts, owner cl-planpick4; OPEN NO-OWNER none).
// A desktop where a Flux route answered keeps flux-model-access.json at the root of the data folder. "Prepare to reinstall" 1.0.2
// (memory-downgrade --to 10) left it there: a top-level name 1.0.2's backup does not classify, so 1.0.2 refused every backup of that
// folder. The record is never restored (data-dir-inventory.ts: excluded) and a missing one only means no success is known, so the step
// back now takes it away with the other derived notes. Entry point: the recovery command's step back (downgradeInstallationMemorySchema).
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { resetDataRootsForTest } from "./data-roots.ts";
import { closeDatabase, database } from "./database.ts";
import { fluxAccessScope, fluxModelAccessStore } from "./flux-model-access.ts";
import { downgradeInstallationMemorySchema } from "./installation-memory-downgrade.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { classifyDataDirEntry as frozen102 } from "./testing/frozen/inventory-102.ts";

beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); resetDataRootsForTest(); });

it("FL102 a Flux route answered, then the step back to 1.0.2: only names 1.0.2's backup classifies are left, and updating again knows no success", async () => {
  database();
  closeDatabase();
  // the record as the app writes it (index.ts fluxModelAccess) after a turn on a fixture connection answered
  const file = join(DATA_DIR, "flux-model-access.json");
  fluxModelAccessStore(file).record(fluxAccessScope("conn-fixture", "rev-1", "model-fixture"), 1_700_000_000_000);
  expect(existsSync(file), "setup: the record is on disk").toBe(true);

  expect(await downgradeInstallationMemorySchema(DATA_DIR, 10), "setup: the step back ran").toMatchObject({ status: "downgraded", to: 10 });
  expect(readdirSync(DATA_DIR).filter(name => frozen102(name) === undefined), "FL102 names 1.0.2's backup refuses, left in the data folder").toEqual([]);
  // updating again reads the missing record as no known success (a plan-lock hold waits for the next answer), as after a restore
  expect(fluxModelAccessStore(file).since(fluxAccessScope("conn-fixture", "rev-1", "model-fixture")), "FL102 after updating again").toBe(0);
});
