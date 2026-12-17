// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SE20: a Claude account change whose activation and undo both went unconfirmed told the owner to "Stop and
// inspect Engines before retrying": no page has that name and there is no step. POST /api/claude-accounts on a booted
// server. The launch's test seam (claude-accounts.ts accountReloadFaultSeam) fails the route's engine reload, so the undo's
// reload fails too; everything else (the config write, reloadWithRollback, the restore, the answer) is the real route.
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer;
let headers: Record<string, string>;

beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { portRange: { from: 18_799, span: 10_000 }, env: { NODE_ENV: "test", MURAGE_TEST_ACCOUNT_RELOAD_FAIL: "1" } });
  const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as { secret?: unknown };
  if (typeof proof.secret !== "string") throw new Error("Missing fixture desktop proof");
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret, "content-type": "application/json" };
}, 60_000);

afterAll(async () => { await fixture?.close(); });

it("an account change that could not be confirmed or undone names a real step and the real page", async () => {
  const configDir = join(fixture.info.dataDir, "second-claude");
  mkdirSync(configDir, { recursive: true });
  const response = await fetch(`${fixture.info.url}/api/claude-accounts`, { method: "POST", headers, body: JSON.stringify({ displayName: "Second account", configDir }) });
  const body = await response.json() as { error?: unknown };
  expect(response.status).toBe(500);
  const error = String(body.error);
  expect(error).not.toMatch(/inspect Engines/);
  expect(error).toContain("Restart Murage");
  expect(error).toContain("Settings, Models & engines");
  // The undo did run: the saved configuration is the one from before the change.
  expect(readFileSync(join(fixture.info.dataDir, "config.json"), "utf8")).not.toContain("Second account");
}, 60_000);
