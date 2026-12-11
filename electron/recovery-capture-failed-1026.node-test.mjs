// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SE05 (1.0.26): on Windows, a recovery copy that fails (its helper does not start, refuses, or answers wrongly) is
// told as a failed copy with what to do next, never "This way of recovering is only available on Windows". That sentence is
// kept for the one code main.mjs raises where no capture exists (RECOVERY_CAPTURE_UNAVAILABLE, electron/main.mjs). Entry point:
// captureRecoveryCopy (the capture main.mjs runs for the page's capture-separate action), then the sentence the recovery page
// shows for the error (renderer.js recoveryMessage -> murageRecoveryMessages.sentence with action "capture-separate").
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import { captureRecoveryCopy } from "./installation-recovery-snapshot.mjs";

const context = {}; context.globalThis = context;
vm.runInNewContext(readFileSync(new URL("./recovery/messages.js", import.meta.url), "utf8"), context);
const { sentence } = context.murageRecoveryMessages;
const PLATFORM = "This way of recovering is only available on Windows. Restore from a backup file instead.";
const parameters = { helper: "C:\\App\\resources\\murage-recovery.exe", source: "C:\\Users\\fixture\\source", destination: "C:\\Users\\fixture\\clone", restoreJournalLeaf: `.murage-data-owner-${"a".repeat(64)}.lease.restore.json`, parentPid: 123, confirm: async () => true };

/** A helper that Windows could not start: the child reports `error` and closes, as spawn does for a missing or blocked exe. */
function helperThatCannotStart() {
  return () => {
    const child = new EventEmitter(); child.stdin = new PassThrough(); child.stdout = new PassThrough(); child.stderr = new PassThrough();
    child.kill = () => true;
    queueMicrotask(() => { child.emit("error", Object.assign(new Error("spawn failed"), { code: "ENOENT" })); child.emit("close", -4058); });
    return child;
  };
}

test("SE05 a Windows recovery copy whose helper cannot start is a failed copy, not 'only available on Windows'", async () => {
  const error = await captureRecoveryCopy({ ...parameters, spawn: helperThatCannotStart() }).then(() => undefined, e => e);
  assert.ok(error, "the capture must fail");
  const shown = sentence(error.code, { action: "capture-separate" });
  assert.notEqual(shown, PLATFORM, `code ${error.code}`);
  assert.equal(shown, "Murage couldn't make the recovery copy, and nothing was changed. Try again; if it fails again, restore from a backup file, or open the diagnostics folder and send the newest log to support. Reference: RECOVERY_CAPTURE_FAILED.");
});

test("SE05 every failure code of a capture that ran gets the failed-copy sentence; only the no-capture platform code keeps the platform sentence", () => {
  for (const code of ["RECOVERY_CAPTURE_FAILED", "INVALID_RECOVERY_CAPTURE", "INVALID_RECOVERY_CAPTURE_RESULT"]) {
    assert.notEqual(sentence(code, { action: "capture-separate" }), PLATFORM, code);
    assert.match(sentence(code, { action: "capture-separate" }), /^Murage couldn't make the recovery copy/, code);
    assert.ok(sentence(code, { action: "capture-separate" }).endsWith(` Reference: ${code}.`), `${code}: the code is named`);
  }
  assert.equal(sentence("RECOVERY_CAPTURE_UNAVAILABLE", { action: "capture-separate" }), PLATFORM);
});
