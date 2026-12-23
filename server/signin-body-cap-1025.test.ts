// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// U-S5 (upstream 2bcfb8b79): the engine sign-in, setup and CLI-check routes take a few hundred bytes, so they accept at most
// 4,096. Real routes on a booted server; no engine is started.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer;
let headers: Record<string, string>;
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env);
  const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
  headers = { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}, 120_000);
afterAll(async () => { await fixture?.close(); });

const post = async (path: string, body: unknown) => (await fetch(fixture.info.url + path, { method: "POST", headers, body: JSON.stringify(body) })).status;
const ROUTES: Array<[string, Record<string, unknown>]> = [
  ["/api/cli-test", { cli: "x" }],
  ["/api/engine-management/none", { action: "check" }],
  ["/api/engine-setup-check", { instanceId: "none" }],
  ["/api/engine-setup-command", { instanceId: "none", action: "install" }],
  ["/api/engine-signin-recipe", { instanceId: "none" }],
  ["/api/engine-signin-probe", { instanceId: "none" }],
];
describe.each(ROUTES)("%s", (path, small) => {
  it("answers 413 to a 100 KB body", async () => {
    expect(await post(path, { ...small, padding: "z".repeat(100_000) })).toBe(413);
  });
  it("GUARD: a small body is still read (never 413)", async () => {
    expect(await post(path, small)).not.toBe(413);
  });
});
