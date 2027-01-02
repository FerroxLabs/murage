// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { spawnSync, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { expect, it } from "vitest";
import { awaitFixtureServer, fakeEngineServerArgs } from "./fake-engine-server.ts";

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

it("reports the startup deadline when the child stays silent", async () => {
  const child = Object.assign(new EventEmitter(), { stdout: new PassThrough() }) as unknown as ChildProcess;
  await expect(awaitFixtureServer(child, "http://127.0.0.1:0", () => "still booting", 20))
    .rejects.toThrow("Fixture did not become healthy within 20 ms\nstill booting");
});

it("reports the child exit when the enclosing case owns the deadline", async () => {
  const stdout = new PassThrough();
  const child = Object.assign(new EventEmitter(), { stdout }) as unknown as ChildProcess;
  const ready = awaitFixtureServer(child, "http://127.0.0.1:0", () => "child stopped", null);
  stdout.end();
  await expect(ready).rejects.toThrow("Fixture exited before it listened\nchild stopped");
});
