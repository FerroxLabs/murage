// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// A link with a broken piece of URL encoding is the caller's mistake: a plain 400, never a server error. On a booted server.
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer, headers: Record<string, string> = {};
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env);
  const proof = await fetch(`${fixture.info.url}/api/desktop-secret`).then(r => r.json() as any);
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
}, 60000);
afterAll(async () => { await fixture?.close(); });

it.each([
  ["POST", "/api/memory/bots/%zz/fresh-start/preview"],
  ["POST", "/api/threads/some-thread/requests/%zz/retry-delivery"],
])("%s %s with a broken piece answers 400 and names no internals", async (method, path) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(method === "POST" ? { body: "{}" } : {}) });
  expect({ status: response.status, body: await response.json() }).toEqual({ status: 400, body: { error: "That address is not valid." } });
});
