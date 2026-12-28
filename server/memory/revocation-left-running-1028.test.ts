// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// TESTRUNNERLEFT-1028: the runner a row's Forget starts keeps trying on its own deadlines. Left alive between rows it opened the next
// row's closed database and did that row's work before the row set its fault. The suite's cleanup ends it with the other data handles.
// The two rows are one witness: the first leaves the runner trying, the second looks after the global cleanup.
import { expect, it } from "vitest";
import { wakeMemoryRevocation } from "./memory-revocation.ts";

let asked = 0;
const locked = () => { asked++; throw Object.assign(new Error("database is locked"), { errcode: 5 }); };
const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

it("a row leaves the revocation runner trying a locked database", async () => {
  wakeMemoryRevocation(locked, { retryMs: 20 });
  await expect.poll(() => asked, { timeout: 5_000 }).toBeGreaterThan(2);
});

it("no later row is touched by it", async () => {
  const before = asked;
  await wait(1_000);
  expect(asked - before).toBe(0);
});
