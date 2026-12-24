// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// learn-run-api.test.mjs, part 2 of 4 (split by run time): the Codex command's fault cases. Case=false runs in learn-run-api.test.mjs;
// the case body is codexCommand in learn-run-api-fixture.mjs, the describe name is the same. Synthetic text only.
import { describe, it } from "vitest";
import { codexCommand } from "./learn-run-api-fixture.mjs";

describe.skipIf(process.platform === "win32")("H114 IMMEDIATE through the runner's owner-route adapter", () => {
  // MAIN :24548 (1): Codex has no learning step on desktop (pip-reflect-host.ts no-text-only-turn); the runner's own command runs
  // case IMMEDIATE for it and says learning is not offered. A stand-in package: its launcher boots this tree's server with the
  // scripted CLI as the "codex" instance (no Codex protocol in a container); the runner's main, judge and cleanup are the real ones.
  it.each([true, "unclean stop", "unconfirmed stop", "cleanup failure", "private evidence failure"])("the Codex command runs only IMMEDIATE and judges the teach turn (case=%s)", codexCommand, 480_000);
});
