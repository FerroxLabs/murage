// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, assert, expect } from "vitest";
import { database } from "../../database.ts";
import { parkMaintenancePending, parkMaintenanceStep } from "../park.ts";
import { BG_MINUTE_BYTES, ioBudget, WAL_HALF_GATE_BYTES } from "../../io-budget.ts";

afterEach(() => ioBudget.setWalBacklog(null));

export function spendMinute() {
  // BG no longer refuses on volume. Charge one minute, then use the WAL half gate for refusal.
  ioBudget.setWalBacklog(null);
  const before = ioBudget.admissionState().bg;
  const t = ioBudget.admit("BG", BG_MINUTE_BYTES);
  assert.isNotNull(t);
  ioBudget.settle(t, t.bytes);
  expect(ioBudget.admissionState().bg - before).toBe(BG_MINUTE_BYTES);
  ioBudget.setWalBacklog(() => WAL_HALF_GATE_BYTES);
  expect(ioBudget.admit("BG", 4096), "spent-minute fixture: the ledger admits no background write").toBeNull();
}

export function prepareResetReplay() {
  database().prepare("UPDATE memory_projection_receipts SET lexical_status='indexed' WHERE lexical_status IN ('pending','pending-archive')").run();
  // Finish the launch sweeps before observing writes from the replay and its idle tick.
  for (let i = 0; i < 10 && parkMaintenancePending(); i++) parkMaintenanceStep(database());
  expect(parkMaintenancePending()).toBe(false);
}
