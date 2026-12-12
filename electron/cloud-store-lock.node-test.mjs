// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// door2s (arbiter amendment 5 + delta): the store lock is not re-entrant. A lock turn that asks for the lock again is refused
// at once (never a hang); a caller outside the turn, such as an independent Cancel, waits its turn and runs.
import assert from "node:assert/strict";
import test from "node:test";

import { createStoreLock } from "./cloud-home-client.mjs";

const tick = () => new Promise((resolve) => setImmediate(resolve));
const state = (promise) => { let seen = "pending"; promise.then(() => { seen = "ran"; }, (error) => { seen = error; }); return () => seen; };

test("a lock turn that calls the lock again is refused before the next tick, and the inner work never runs", async () => {
  const serialized = createStoreLock();
  let innerRan = false, inner;
  await serialized(async () => {
    inner = state(serialized(async () => { innerRan = true; }));
    await tick();
    assert.ok(inner() instanceof Error, `nested acquisition must fail at once, saw ${inner()}`);
    assert.match(inner().message, /inside a store lock turn/);
  });
  await tick();
  assert.equal(innerRan, false);
});

test("a nested call deep in the turn's own async work is refused too", async () => {
  const serialized = createStoreLock();
  let inner;
  await serialized(async () => {
    await tick();
    const deeper = async () => { await Promise.resolve(); return serialized(async () => "inner"); };
    inner = state(deeper());
    await tick();
  });
  // never awaited: without the guard it would wait on this turn forever, which is NOT RUN, so the test reads its state instead
  assert.ok(inner() instanceof Error, `saw ${inner()}`);
  assert.match(inner().message, /inside a store lock turn/);
});

test("an independent caller during a held turn waits, then runs (the Cancel during a record write)", async () => {
  const serialized = createStoreLock();
  let release, arrived;
  const reached = new Promise((resolve) => { arrived = resolve; });
  const order = [];
  const writer = serialized(async () => { order.push("write-start"); arrived(); await new Promise((resolve) => { release = resolve; }); order.push("write-end"); });
  await reached;
  const cancel = serialized(async () => { order.push("cancel"); return "cancelled"; });
  const seen = state(cancel);
  await tick();
  assert.equal(seen(), "pending", "Cancel waits for the record write, it does not fail");
  release();
  assert.equal(await cancel, "cancelled");
  await writer;
  assert.deepEqual(order, ["write-start", "write-end", "cancel"]);
});

test("after a turn ends, work it started may take the lock again", async () => {
  const serialized = createStoreLock();
  let later;
  await serialized(async () => { later = tick().then(tick).then(() => serialized(async () => "again")); });
  assert.equal(await later, "again");
});

test("a turn that throws releases the lock for the next caller", async () => {
  const serialized = createStoreLock();
  await assert.rejects(serialized(async () => { throw new Error("store failed"); }), /store failed/);
  assert.equal(await serialized(async () => "next"), "next");
});
