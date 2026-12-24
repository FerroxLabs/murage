// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// door2s W12 (DESIGN3 4.8 item 7, arbiter amendment 10): the Windows/Linux handoff file is a list. The first process seals every
// door link it accepts until it exits, and exits only after the last append is on disk; the next process drains them all.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";

import { HANDOFF_FILE, HANDOFF_MAX_AGE_MS, handOffDoorLink, sealDuringHandoff, stashDoorLink, takeLateHandoffLinks, takeStashedDoorLinks } from "./cloud-link-handoff.mjs";

const ORIGIN = "https://h-0123456789abcdef0123456789abcdef.murage.ai";
const ticket = (n) => `${Buffer.from(JSON.stringify({ type: "murage-door-v2", account: "owner-1", bind: String(n).repeat(64) })).toString("base64url")}.${"S".repeat(86)}`;
const door = (n) => `murage://door?h=home-0123456789abcdef01234567&o=${encodeURIComponent(ORIGIN)}#t=${ticket(n)}`;
const sealing = () => ({
  isEncryptionAvailable: () => true,
  encryptString: (text) => Buffer.from("SEALED:" + Buffer.from(text).toString("base64")),
  decryptString: (buffer) => { const text = buffer.toString(); if (!text.startsWith("SEALED:")) throw new Error("not sealed"); return Buffer.from(text.slice(7), "base64").toString(); },
});
const onDisk = (dir) => JSON.parse(sealing().decryptString(readFileSync(path.join(dir, HANDOFF_FILE))));
let dir;
test.beforeEach(() => { dir = mkdtempSync(path.join(tmpdir(), "door-handoff-list-")); });
test.afterEach(() => { safeWipeSync(dir); });

test("W12: every stash appends; the next process takes them all in order, each with its own age test", async () => {
  let clock = 1_000_000;
  await stashDoorLink({ safeStorage: sealing(), directory: dir, url: door(1), now: () => clock });
  clock += HANDOFF_MAX_AGE_MS + 1;
  await stashDoorLink({ safeStorage: sealing(), directory: dir, url: door(2), now: () => clock });
  await stashDoorLink({ safeStorage: sealing(), directory: dir, url: door(3), now: () => clock });
  const taken = await takeStashedDoorLinks({ safeStorage: sealing(), directory: dir, now: () => clock });
  assert.deepEqual(taken.map((link) => link.url), [door(2), door(3)], "the old entry is dropped, the others kept in order");
  assert.equal(existsSync(path.join(dir, HANDOFF_FILE)), false);
});

test("W12: link B by second-instance during the handoff and C after the decision: the process exits after both are on disk, and the next one drains A, B and C", async () => {
  const calls = [];
  let atExit = null;
  const app = {
    releaseSingleInstanceLock: () => { calls.push("release"); assert.equal(sealDuringHandoff(door(3)), true, "C arrives after the decision"); },
    exit: (code) => { calls.push(`exit ${code}`); atExit = onDisk(dir).map((entry) => entry.url); },
  };
  const done = await handOffDoorLink({ app, safeStorage: sealing(), directory: dir, url: door(1), argv: ["Murage.exe", door(1)],
    relaunch: async (args) => { calls.push("relaunch"); assert.deepEqual(args, []); assert.equal(sealDuringHandoff(door(2)), true, "B arrives during the handoff"); } });
  assert.equal(done, true);
  assert.deepEqual(calls, ["relaunch", "release", "exit 0"]);
  assert.deepEqual(atExit, [door(1), door(2), door(3)], "the last append was on disk before exit");
  const next = await takeStashedDoorLinks({ safeStorage: sealing(), directory: dir });
  assert.deepEqual(next.map((link) => link.url), [door(1), door(2), door(3)]);
});

test("W12: a handoff that is not taken keeps the late links in this process, and outside a handoff nothing is sealed", async () => {
  assert.equal(sealDuringHandoff(door(5)), false, "no handoff running");
  const app = { releaseSingleInstanceLock: () => assert.fail("not released"), exit: () => assert.fail("not exited") };
  const done = await handOffDoorLink({ app, safeStorage: sealing(), directory: dir, url: door(1), argv: ["Murage.exe", door(1)],
    relaunch: async () => { sealDuringHandoff(door(2)); return false; } });
  assert.equal(done, false);
  assert.deepEqual(takeLateHandoffLinks().map((link) => link.url), [door(2)], "B stays with this process");
  assert.deepEqual(takeLateHandoffLinks(), []);
  assert.equal(existsSync(path.join(dir, HANDOFF_FILE)), false);
  assert.equal(sealDuringHandoff(door(6)), false, "the handoff is over");
  assert.equal(sealDuringHandoff("murage://connect-cloud"), false);
});

test("W12: main.mjs seals a second-instance door link during a handoff before queueing it, and the next process queues the whole list", async () => {
  const { readFileSync: read } = await import("node:fs");
  const main = read(new URL("./main.mjs", import.meta.url), "utf8");
  const second = main.slice(main.indexOf('app.on("second-instance"'), main.indexOf("// Packaged: the harness"));
  assert.ok(second.indexOf("sealDuringHandoff(cloudLink.url)") > 0 && second.indexOf("sealDuringHandoff(cloudLink.url)") < second.indexOf("queueCloudLink(cloudLink)"));
  const take = main.slice(main.indexOf("async function takeLaunchCloudLink("), main.indexOf('app.on("second-instance"'));
  assert.match(take, /for \(const link of stashed\) queueCloudLink\(link\);/);
  assert.match(take, /for \(const link of takeLateHandoffLinks\(\)\) queueCloudLink\(link\);/);
});
