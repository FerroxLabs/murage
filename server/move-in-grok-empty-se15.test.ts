// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// SE15 (SWEEP-1210): POST /api/move-in/grok answered 200 { moved: [] } when no Grok Bot export could be read, and the card then
// settled on "Your bots are here." with nothing moved. A real server with an empty Downloads now answers a sentence the card shows.
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, type VerificationServer } from "../scripts/control-murage.ts";

let fixture: VerificationServer;
let desktop: Record<string, string> = {};
async function call(method: string, path: string, body?: unknown) {
  const response = await fetch(`${fixture.info.url}${path}`, {
    method, headers: { "content-type": "application/json", ...desktop }, body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  });
  return { status: response.status, body: await response.json() as Record<string, any> };
}
beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { terms: "accepted", separateHome: true });
  const proof = await call("GET", "/api/desktop-secret");
  expect(proof.status).toBe(200);
  desktop = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.body.secret };
}, 180_000);
afterAll(async () => { await fixture?.close(); });

it("Move my bots with nothing to move answers a sentence, never an empty success", async () => {
  const answer = await call("POST", "/api/move-in/grok", {});
  expect(answer.status, JSON.stringify(answer.body)).toBe(422);
  expect(answer.body.error).toBe("Murage could not find a Grok Bot export to move in your Downloads folder. Check that the export is still there, then try again.");
}, 60_000);
