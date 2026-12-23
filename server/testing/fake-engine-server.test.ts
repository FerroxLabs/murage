// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";
import { fakeEngineServerArgs } from "./fake-engine-server.ts";

// SC11: every booted fake-engine server takes its preload from this helper. node reads an --import value as a URL, so a
// bare path dies before the server starts on Windows ('C:' is read as a URL scheme) and under any checkout path with a %XX in it.
it("the preload argument is a file: URL, never a bare path", () => {
  const [flag, value] = fakeEngineServerArgs();
  expect(flag).toBe("--import");
  expect(URL.canParse(value) && new URL(value).protocol).toBe("file:");
});

it("a real node child loads the preload through the helper's arguments", () => {
  const probe = "console.log(String(globalThis[Symbol.for('murage.hostPower.testUnwrapped')]))";
  const run = spawnSync(process.execPath, fakeEngineServerArgs("-e", probe), { encoding: "utf8", env: { ...process.env, NODE_OPTIONS: "" }, timeout: 60_000 });
  expect(run.stdout.trim(), run.stderr).toBe("true");
});
