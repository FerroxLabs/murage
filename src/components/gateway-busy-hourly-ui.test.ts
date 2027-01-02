// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// FLUX-BURN-COPY-1018: the one card for Flux's hourly spend gate says the hourly limit is reached, names the reset time only
// when the server carried one, and offers no Add credit (more credit does not lift an hourly cap).
import { classify } from "../../shared/flux-busyloop";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { GatewayBusyCard, GatewayBusyRetrying, gatewayBusyOffersCredit, gatewayBusyReason, gatewayBusyResetTime } from "./GatewayBusyCard";
import { wireThread } from "../../server/transcript-page.ts";
import { BUSY_RESEND_RUN } from "../../server/gateway-busy-resend.ts";
import { fluxSignInUrl } from "../../shared/flux-links";
import { KEY_REJECTED_REASON } from "../../server/key-rejections.ts";
import en from "../locales/en.json";

it.each([
  ["credit", "Your credit balance is exhausted."],
  ["unresolved", "Your credit balance could not be verified. Please retry shortly. Top up at https://fluxrouter.ai/home/billing"],
  ["creditReview", "Your account is paused. Write to support@fluxrouter.ai and we'll look into it."],
])("Flux credit card on the phone and desktop for %s", (reason, message) => {
  const decision = classify("msg", 402, {}, { error: { message } });
  const html = renderToStaticMarkup(createElement(GatewayBusyCard, { engine: "Flux", reason: gatewayBusyReason(decision.reason)!, onRetry() {} }));
  expect(html).toContain("data-gateway-send-again");
  expect(html.includes("data-gateway-credit")).toBe(reason === "credit");
  if (reason !== "credit") {
    expect(html).toContain(reason === "creditReview" ? "support@fluxrouter.ai" : "check your credit");
    expect(html).not.toMatch(/top up|add credit|billing/i);
  }
});

const AT = Date.UTC(2026, 10, 7, 15, 30);

it("keeps Stop visible on a paged busy row while an automatic resend is pending", () => {
  const seq = { threadNumbered: () => false, newestSeq: () => 0, messageSeq: () => null };
  const retryAt = Date.now() + 30_000;
  const card = createElement(GatewayBusyCard, { engine: "Fuigo", reason: "busy" });
  const messages = [retryAt, Infinity, retryAt].map((at, i) => ({
    id: `row-${i}`, at: 1, role: "bot", kind: "activity", actorKind: "murage", murage: { kind: "status" },
    tool: { name: "error: busy", ok: false, retryAt, busy: { reason: "busy", retryAt: at, resendRun: i === 2 ? "fixture-prior-run" : BUSY_RESEND_RUN } },
  }));
  const page = wireThread(seq, "thread", { messages });
  const pending = page.messages[0].tool;
  expect(pending.busy.retryAt).toBe(retryAt);
  expect(pending.retryAt).toBeUndefined();
  expect(page.messages[1].tool.busy.retryAt).toBeUndefined();
  expect(page.messages[2].tool.busy.retryAt).toBeUndefined();
  expect(pending.busy.resendRun).toBeUndefined();
  expect(renderToStaticMarkup(createElement(GatewayBusyRetrying, { retryAt: pending.busy.retryAt, onStop() {}, card }))).toContain("data-gateway-busy-stop");
});

it("the hourly reason is a card reason, and the card says the Flux hourly limit is reached, with no time", () => {
  expect(gatewayBusyReason("hourly")).toBe("hourly");
  const html = renderToStaticMarkup(createElement(GatewayBusyCard, { engine: "Fuigo", reason: "hourly" }));
  expect(html).toContain("You&#x27;ve reached your Flux hourly limit");
  expect(html).toContain("Your message is kept.");
  expect(html).not.toContain("resets");
  expect(html).not.toContain("data-gateway-credit");
  expect(gatewayBusyOffersCredit("hourly", true)).toBe(false);
});

it("with a reset time from the server the card names it", () => {
  const html = renderToStaticMarkup(createElement(GatewayBusyCard, { engine: "Fuigo", reason: "hourly", resetsAt: AT }));
  expect(html).toContain(`You&#x27;ve reached your Flux hourly limit`);
  expect(html).toContain(`It resets at about ${gatewayBusyResetTime(AT)}. Your message is kept.`);
  expect(gatewayBusyResetTime(AT)).toMatch(/\d/);
});

it("a reset time on any other reason, or a bad one, names no time", () => {
  expect(renderToStaticMarkup(createElement(GatewayBusyCard, { engine: "Fuigo", reason: "busy", resetsAt: AT }))).not.toContain("resets");
  expect(renderToStaticMarkup(createElement(GatewayBusyCard, { engine: "Fuigo", reason: "hourly", resetsAt: Number.NaN }))).not.toContain("resets");
});

it("repeated refusals show one plain card with retry, model choice and help", () => {
  const html = renderToStaticMarkup(createElement(GatewayBusyCard, { engine: "Fuigo", reason: "repeated", shortReason: "capacity unavailable", onRetry() {}, onChooseAI() {}, onGetHelp() {} }));
  expect(html).toContain("Fuigo keeps rejecting this request. Your message is saved. Try again or use another AI.");
  expect(html).toContain("capacity unavailable");
  for (const label of ["Try again", "Use another AI", "Get help"]) expect(html).toContain(label);
  expect(html.match(/<section/g)).toHaveLength(1);
  expect(html).not.toContain("busy right now");
  expect(html).not.toContain("data-gateway-credit");
});

it("free cap offers a plan upgrade, as Flux specifies", () => {
  const html = renderToStaticMarkup(createElement(GatewayBusyCard, { engine: "Fuigo", reason: "freeCap", onRetry() {} }));
  expect(html).toContain("this month&#x27;s free Flux allowance");
  expect(html).toContain("data-gateway-plan");
  expect(html).not.toContain("busy right now");
});

it('H95 a Flux refusal with no reason (keyRefused) never sends the owner to the key page; the next step is send again', () => {
  const html = renderToStaticMarkup(createElement(GatewayBusyCard, { engine: 'Flux', reason: 'keyRefused', onRetry() {} }));
  expect(html).not.toMatch(/check (the|your) (flux )?key|with this key/i);
  expect(html).not.toContain('Open Flux keys');
  expect(html).toContain(`href="${fluxSignInUrl('/home').replace(/&/g, '&amp;')}"`);
  expect(html).toMatch(/send it again/i);
});

it('H95 on a Cloud home (the home served its murage-home-id) the same refusal names no key and no Flux page; Try again', () => {
  const doc = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = { querySelector: (selector: string) => selector === 'meta[name="murage-home-id"]' ? { getAttribute: () => 'home-h95' } : null };
  try {
    const html = renderToStaticMarkup(createElement(GatewayBusyCard, { engine: 'Flux', reason: 'keyRefused', onRetry() {} }));
    expect(html.replace(/ data-gateway-busy="[^"]*"/, '')).not.toMatch(/key|fluxrouter/i);
    expect(html).not.toContain('data-gateway-account');
    expect(html).toContain('The AI service refused this request and didn&#x27;t say why. Your message is kept. Try again.');
    expect(html).toContain('data-gateway-send-again');
  } finally { (globalThis as { document?: unknown }).document = doc; }
});

it('A2.1 cause cards keep free allowance, token budget and unknown refusals distinct', () => {
  for (const reason of ['keyTokens', 'botBudget', 'keyAccess', 'keyRefused', 'fluxStop', 'unknownLimit'] as const) {
    expect(gatewayBusyReason(reason)).toBe(reason);
    const html = renderToStaticMarkup(createElement(GatewayBusyCard, { engine: 'Flux', reason, onRetry() {} }));
    expect(html).toContain(`data-gateway-busy="${reason}"`);
    expect(html).not.toContain('data-gateway-credit');
  }
  const cap = renderToStaticMarkup(createElement(GatewayBusyCard, { engine: 'Flux', reason: 'freeCap', onRetry() {} }));
  expect(cap).toContain('Upgrade your Flux plan');
  expect(cap).not.toContain('Add credit');
});

// FLUXKEYWORDS: the sentences are ones the app already shows.
it('an expired or blocked Flux key says so with a next step, and a Cloud home names no key', () => {
  const draw = (reason: 'keyExpired' | 'keyBlocked' | 'keyNotAccepted') => renderToStaticMarkup(createElement(GatewayBusyCard, { engine: 'Flux', reason, onRetry() {} }));
  expect(draw('keyBlocked')).toContain(`${en['connectedApps.flux.tokenBlocked']} Your message is kept.`);
  expect(draw('keyBlocked')).toContain('Contact Flux support');
  for (const reason of ['keyExpired', 'keyNotAccepted'] as const) {
    expect(draw(reason)).toContain(`${KEY_REJECTED_REASON} Your message is kept.`);
    expect(draw(reason)).toContain('Open Flux keys');
  }
  const doc = (globalThis as { document?: unknown }).document;
  (globalThis as { document?: unknown }).document = { querySelector: (selector: string) => selector === 'meta[name="murage-home-id"]' ? { getAttribute: () => 'home-key' } : null };
  try {
    for (const reason of ['keyExpired', 'keyBlocked', 'keyNotAccepted'] as const) {
      expect(draw(reason)).toContain('The AI service refused this request');
      expect(draw(reason)).not.toContain('data-gateway-account');
    }
  } finally { (globalThis as { document?: unknown }).document = doc; }
});

import { chatAnswers } from "../../server/testing/flux-turn-answers.ts";
import { chatRefusal } from "../../server/drivers/flux-busyloop-readers.ts";

it.each(chatAnswers)("Flux card: $name", ({ status, headers, body, reason }) => {
  const decision = chatRefusal(status, new Headers(headers), JSON.stringify(body));
  const card = gatewayBusyReason(decision.reason);
  expect(card).toBe(reason);
  const html = renderToStaticMarkup(createElement(GatewayBusyCard, { engine: "Flux", reason: card!, onRetry() {}, onChooseAI() {} }));
  const words = html.replace(/<[^>]+>/g, "").replaceAll("&#x27;", "'");
  if (reason === "accountDisputed") expect(words).toMatch(/review.*Contact Flux support/);
  if (reason === "creditReview") expect(words).toMatch(/charge.*Contact Flux support/);
  if (reason === "unresolved") expect(words).toContain("couldn't check your credit");
  if (reason === "creditHold") expect(words).toMatch(/credit on hold.*Contact Flux support/);
  if (reason === "credit") expect(words).toMatch(/run out.*Add credit/);
  if (reason === "planAllowance") expect(words).toMatch(/allowance.*add credit.*Open Flux billing/i);
  if (reason === "freeCredit") expect(words).toMatch(/free Flux credit.*Open Flux billing/);
  if (reason === "modelAccess" || reason === "modelUnknown") expect(words).toMatch(/model.*Use another AI/i);
  if (reason === "keyNotAccepted" || reason === "keyExpired" || reason === "keyRevoked" || reason === "keyBudget") expect(words).toContain("Open Flux keys");
  if (reason === "keyBlocked" || reason === "keyNotFound") expect(words).toContain("Contact Flux support");
  if (reason === "planLocked") expect(words).toContain("That model isn't on your plan");
  if (!["credit", "planAllowance", "freeCredit"].includes(reason)) expect(html).not.toMatch(/billing|add credit|top up|add a card/i);
});
