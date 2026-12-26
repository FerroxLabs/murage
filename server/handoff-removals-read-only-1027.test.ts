// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A start without room on the disk opens read-only and changes nothing: the file that names the hand-offs a Stop still has to remove stays as it
// was found, also when it cannot be read, so the next start with room can deal with it. (What that start does: handoff-turn-end-1027.test.ts.)
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { _loadPending, _resetPending, _simulateRestart, handoffHeldBack, queueDelegation, retryOwedRemovals } from "./delegations.ts";
import { setReadOnly } from "./read-only-state.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { ownerWorld } from "./testing/handoff-worlds.ts";

const removals = join(DATA_DIR, "handoff-removals.json"), cut = '[{"id":"';
beforeEach(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); _resetPending(); });
afterEach(() => { _resetPending(); closeDatabase(); });

it("a read-only start keeps a removal file it cannot read, whether or not a hand-off waits that it could name", () => {
  const w = ownerWorld();
  Object.assign(w.bus, { turnOf: () => "one", sendingTurnLive: () => true });
  const id = queueDelegation(w.bus, w.from, { toBotId: w.target.id, message: "work", depth: 0, sourceGeneration: "one" }, 2).id!;
  const start = () => { _simulateRestart(); _loadPending(); w.attach(); retryOwedRemovals(w.bus); return existsSync(removals) ? readFileSync(removals, "utf8") : null; };
  writeFileSync(removals, cut);
  setReadOnly({ since: Date.now(), reason: "fixture", freeBytes: 0, needBytes: 1 });
  expect.soft(start(), "one waits").toBe(cut);
  expect(handoffHeldBack(id), "and it does not start by itself").toBe(true);
  database().exec("DELETE FROM pending_delegations");
  writeFileSync(removals, cut);
  expect(start(), "none waits").toBe(cut);
});
