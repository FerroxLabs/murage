// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// H116 (MAIN-RULING :24383 "every text, card, notification"): only the phone apps (store builds) read a push's detail, and
// their notification extension shows the body as it is. Through the real route (GET /api/mobile/push/:ref) a saved credit
// or top-up line keeps what happened and loses the advice to buy; a line with nothing else left is the generic text.
import { DatabaseSync } from "node:sqlite";
import { expect, it, vi } from "vitest";
import { PushStore, initializeMobilePush, type PushEventRow } from "./mobile-push-store.ts";
import { mobilePushRoute, type PushRouteDeps } from "./mobile-push-routes.ts";
import { pushDetail } from "./mobile-push-detail.ts";
import { FLUX_REFUSAL_LINES } from "../shared/flux-refusal-copy.ts";

const B = "3f6c1a52-8d1e-4b7a-9c2e-5a0d7e41b9f3";
const REF = "b".repeat(64);
// Written here, not imported from the product: words that sell, top up or point at a billing page.
const BUYING = /upgrade|add a card|billing|top.?up|add(?:ing)? credits?|add payment|pricing|\$\d|fluxrouter\.ai|\braise\b/i;

async function detailFor(saved: string) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  initializeMobilePush(db);
  const store = new PushStore(db);
  store.putBinding({ bindingId: B, deviceId: "d1", publisherToken: "murage_pt_x", createdAt: 1 });
  const row: PushEventRow = { eventRef: REF, bindingId: B, kind: "approval", category: "approval", botId: "fixture", threadId: "t1", requestId: "req-1",
    messageId: "m1", collapseKey: "c".repeat(32), threadGroup: "g".repeat(16), revision: 1, timeSensitive: true, resolvedBy: null,
    createdAt: 0, expiresAt: 10_000, holdUntil: 0, state: "sent", attempts: 1, nextAttemptAt: 0, phoneUsed: false };
  store.insertEvent(row);
  const deps: PushRouteDeps = {
    store, relay: { redeem: vi.fn(), publish: vi.fn(), remove: vi.fn(async () => true) } as never, outbox: { pending: () => ({ badge: 1, items: [] }) },
    authorized: h => h["x-murage-companion-token"] === "ok", visible: () => true,
    detail: event => pushDetail(event, { bot: () => ({ id: "fixture", name: "Fixture", threadId: "t1" }), message: () => ({ card: { subtitle: saved } }), prefs: undefined, previewContent: true }, new Date()),
    respond: vi.fn(), now: () => 5000,
  };
  const answer = await mobilePushRoute({ method: "GET", path: `/api/mobile/push/${REF}`, headers: { "x-murage-companion-token": "ok", "x-murage-push-device": "d1", "x-murage-push-binding": B, "x-murage-push-scope": "detail" }, readBody: async () => ({}) }, deps);
  expect(answer?.status, "detail served").toBe(200);
  return (answer!.body as { body: string }).body;
}

it.each([
  ["server/limit-continuation.ts:217 credit line", "Your Flux credit has run out. Add credit to keep using Flux. Your message is kept.", "Your Flux credit has run out."],
  ["shared/flux-refusal-copy.ts planCap", FLUX_REFUSAL_LINES.planCap!, "monthly cap is reached"],
  ["server/drivers/acp/core.ts:879", "Flux Router is out of credits. Add credits in Flux Router, then try again, or pick another AI in Models & engines.", "Flux Router is out of credits."],
  ["shared/flux-refusal-copy.ts spendCap", FLUX_REFUSAL_LINES.spendCap!, "The spend cap you set in Flux is reached."],
  ["shared/flux-refusal-copy.ts keyBudget", FLUX_REFUSAL_LINES.keyBudget!, "This Flux key reached its monthly budget."],
  ["shared/flux-refusal-copy.ts keyTokens", FLUX_REFUSAL_LINES.keyTokens!, "This Flux key used its monthly token limit."],
  ["shared/flux-refusal-copy.ts botBudget", FLUX_REFUSAL_LINES.botBudget!, "This bot reached its monthly Flux budget."],
  ["shared/flux-refusal-copy.ts keyLifetime", FLUX_REFUSAL_LINES.keyLifetime!, "This Flux key used its lifetime spend cap."],
  ["shared/flux-refusal-copy.ts accountCeiling", FLUX_REFUSAL_LINES.accountCeiling!, "Your Flux account reached its monthly spending ceiling."],
])("push detail, %s: the phone's notification names no way to buy and keeps what happened", async (_site, saved, kept) => {
  const body = await detailFor(saved);
  expect(body).not.toMatch(BUYING);
  expect(body).toContain(kept);
});

it("push detail: a line that sells nothing is shown as it is", async () => {
  expect(await detailFor("Fixture wants to run the tests.")).toContain("Fixture wants to run the tests.");
});
