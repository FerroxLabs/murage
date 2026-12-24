import { createMemoryEmailRuntime } from "../testing/email-store-fixture.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// LEDGER-1026 H69 and H73 (q1026-small-email), through a real EmailRuntime on an in-memory database and the fake-Flux stub:
//   H69: the owner's 25-a-day outbound rule is off by default; the owner turns it on with POST /api/email/bots/:id/daily-cap {cap: "on"}, and then the
//        bot's 26th email of the UTC day is refused by Murage before any Flux call (fail closed), while with the rule off it still goes out.
//   H73: email_reply with reply_all answers every other recipient of the email as cc; it goes out when every one of them is approved and is
//        held for the owner (waiting_cc) when any one is not. Flux only ever gets the exact cc Murage judged (reply_all stays false).
import { DatabaseSync } from "node:sqlite";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { EmailRuntime } from "./runtime.ts";
import { emailOwnerRoute, type OwnerRouteDeps } from "./owner-routes.ts";
import { EMAIL_LINES } from "./tools.ts";
import type { EmailTurnRecord } from "./email-turns.ts";
import { FakeFlux } from "../testing/fake-flux-email.ts";
import { legacyEmailDecisionFixture } from "./testing/legacy-decision-fixture.ts";
import type { BotRecord } from "../store.ts";
import { installFluxStartGate } from "../flux-start-gate.ts";
import { SpendGateRefusal } from "../spend-gate.ts";
import { prepareRestoredEmail } from "./restore.ts";

const BOT = { id: "b1", name: "Juniper", threadId: "t-b1" };
const CAPS = { object: "email.capabilities", enabled: true, available: true, account_state: "active", terms_version: "2026-11-email-v1", limits: { max_inboxes: 5, inboxes_used: 0 } };
const record: EmailTurnRecord = { botId: "b1", threadId: "t-b1", mode: "send", kind: "direct", origin: "desktop" };
const sentOk = { status: 200, body: { object: "email.send", status: "sent", message_id: "msg_out" } };
const DAY = 86_400_000;

let fake: FakeFlux;
let db: DatabaseSync;
let runtime: EmailRuntime;
let clock: number;
let crashDecide = false; // the process ends while 3.3 decides a new row: the row stays `prepared` for boot recovery
let level: "ask" | "unlimited" = "ask", authority: Awaited<ReturnType<typeof legacyEmailDecisionFixture>>; // "unlimited": the bot works at No limits
let spendHeld = false, gateHook: (() => Promise<void>) | null = null; // the local spending hold (PAUSE100): a send waits as a definite non-send (code spend_limit); gateHook: the gate's await

const deps = (): OwnerRouteDeps => ({
  runtime, bot: id => (id === BOT.id ? BOT : undefined), fluxKeyPresent: () => true, now: () => clock, freshProof: async () => null,
});
const route = (method: string, path: string, body?: unknown) =>
  emailOwnerRoute(deps(), { method, path, query: new URL(`http://x${path}`).searchParams, body, surface: "desktop", botCredential: false });
let generation = 0;
const tool = (name: "email_send" | "email_reply", args: Record<string, unknown>) => runtime.services()!.tools.handle(name, record, `gen-${++generation}`, args);
const store = () => runtime.services()!.store;

beforeEach(async () => {
  clock = Math.floor(1_800_000_000_000 / DAY) * DAY + 9 * 3_600_000; // 09:00 UTC
  generation = 0;
  crashDecide = false;
  spendHeld = false; gateHook = null;
  installFluxStartGate({ authorizeFluxDispatch: async () => { if (spendHeld) throw new SpendGateRefusal([{ kind: "limit" }]); const hook = gateHook; gateHook = null; await hook?.(); } } as never);
  fake = new FakeFlux();
  db = new DatabaseSync(":memory:");
  authority = await legacyEmailDecisionFixture({ level });
  runtime = createMemoryEmailRuntime({
    authorityFor: () => { if (crashDecide && store().sendsOfBot("b1", ["prepared"]).length > 0) throw new Error("process ended"); return authority; }, 
    // H82: a row no turn holds (a spend wait, boot recovery) is decided cold under base's cold authority, as send-service.test.ts
    coldAuthority: (_botId, _threadId, _sendId, run) => run(authority), accountKey: () => "sk-flux-account-fixture", database: () => db, transaction: fn => fn(), fetch: fake.fetch, apiBase: "https://api.flux.test", appBase: "https://app.flux.test", now: () => clock,
    workspaceRoot: () => undefined, bot: id => (id === BOT.id ? BOT as unknown as BotRecord : undefined),
    cardHost: { botName: () => BOT.name, threadExists: () => true, card: () => null, appendCard: () => "m1", patchCard: () => undefined, outcome: () => undefined, activity: () => undefined, notify: () => undefined },
  });
  runtime.secrets.setOwner({ token: "owner-fixture-token", keyId: "key_owner" });
  fake.always("GET", /^\/v1\/email\/capabilities$/, { status: 200, body: CAPS });
  await runtime.probe.refresh();
  fake.on("POST", /^\/api\/desktop\/bot-keys$/, { status: 201, body: { key: "bot-email-key", key_id: "key_b1" } });
  fake.on("POST", /^\/v1\/email\/inboxes$/, { status: 201, body: { id: "ibx_1", bot_id: "b1", address: "juniper@murage.email", state: "active", send_policy: "auto" } });
  const setup = await route("POST", "/api/email/bots/b1/setup", { username: "juniper", displayName: "Juniper" });
  expect(setup?.status, JSON.stringify(setup?.body)).toBe(200);
  fake.always("GET", /^\/v1\/email\/inboxes\/ibx_1$/, { status: 200, body: { id: "ibx_1", bot_id: "b1", address: "juniper@murage.email", state: "active", pause: null } });
  for (const address of ["jane@acme.test", "alex@example.com", "kim@acme.test"]) store().addTrusted("b1", address, "allow", "owner", clock);
});

afterEach(() => installFluxStartGate(null));

describe("H69: the 25-a-day outbound rule (Sean 11-06), off by default", () => {
  async function sendMany(count: number): Promise<string[]> {
    fake.always("POST", /^\/v1\/email\/inboxes\/ibx_1\/messages$/, sentOk);
    const lines: string[] = [];
    for (let i = 1; i <= count; i++) lines.push((await tool("email_send", { to: ["jane@acme.test"], subject: `Note ${i}`, text: `Note number ${i}` })).text);
    return lines;
  }
  const fluxSends = () => fake.calls("POST", /^\/v1\/email\/inboxes\/ibx_1\/messages$/).length;

  it("off by default: the owner view says so and a 26th email of the day still goes out", async () => {
    expect((await route("GET", "/api/email/bots/b1"))!.body).toMatchObject({ dailyCap: false });
    const lines = await sendMany(26);
    expect(lines[25]).toMatch(/^Sent \(E-/);
    expect(fluxSends()).toBe(26);
  });

  it("on: 25 go out, the 26th is refused by Murage with no Flux call, and the next UTC day sends again", async () => {
    // the outbound behaviour is asserted first; the route's own answer after it
    const on = await route("POST", "/api/email/bots/b1/daily-cap", { cap: "on" });
    const lines = await sendMany(26);
    expect(lines[25]).toBe(EMAIL_LINES.dailyCap);
    expect(lines.slice(0, 25).every(line => /^Sent \(E-/.test(line))).toBe(true);
    expect(fluxSends()).toBe(25);
    expect(on?.status, JSON.stringify(on?.body)).toBe(200);
    expect(on!.body).toMatchObject({ dailyCap: true });
    // a reply counts against the same rule
    fake.always("GET", /\/messages\/msg_1$/, { status: 200, body: inbound() });
    expect((await tool("email_reply", { message_id: "msg_1", text: "One more" })).text).toBe(EMAIL_LINES.dailyCap);
    expect(fake.calls("POST", /\/reply$/)).toHaveLength(0);
    clock += DAY;
    expect((await tool("email_send", { to: ["jane@acme.test"], subject: "Tomorrow", text: "A new day" })).text).toMatch(/^Sent \(E-/);
    expect(fluxSends()).toBe(26);
  });

  it("a body that is not on or off changes nothing (the rule stays on); turned off again, the rule stops counting", async () => {
    await route("POST", "/api/email/bots/b1/daily-cap", { cap: "on" });
    const bad = await route("POST", "/api/email/bots/b1/daily-cap", { cap: true });
    const lines = await sendMany(26);
    expect(lines[25]).toBe(EMAIL_LINES.dailyCap);
    expect(bad?.status).toBe(400);
    expect((await route("POST", "/api/email/bots/b1/daily-cap", { cap: "off" }))!.body).toMatchObject({ dailyCap: false });
    expect((await tool("email_send", { to: ["jane@acme.test"], subject: "After", text: "Rule off" })).text).toMatch(/^Sent \(E-/);
  });

  it("an email held yesterday and sent by the owner today counts today; once the day is full the owner's Send still goes, once (Sean 12-09)", async () => {
    fake.always("POST", /^\/v1\/email\/inboxes\/ibx_1\/messages$/, sentOk);
    // yesterday: two emails to people the owner has not approved wait for the owner
    for (const who of ["first@other.test", "second@other.test"]) expect((await tool("email_send", { to: [who], subject: `Hello ${who}`, text: "Held" })).text).toContain(EMAIL_LINES.waiting);
    const [first, second] = store().sendsOfBot("b1", ["awaiting_owner"]);
    clock += DAY;
    await route("POST", "/api/email/bots/b1/daily-cap", { cap: "on" });
    await sendMany(24);
    // the owner sends yesterday's first one today: the 25th of today
    expect((await runtime.services()!.send.ownerSend(first!.sendId, first!.revision)).status).toBe("done");
    expect(fluxSends()).toBe(25);
    expect((await tool("email_send", { to: ["jane@acme.test"], subject: "One more", text: "Past the rule" })).text).toBe(EMAIL_LINES.dailyCap);
    // Sean's owner-send rule of 2026-12-09 (MAIN-RULING :32583, q1026-mailsmall) replaces the H69 owner-Send wait: the owner's own Send is never held by
    // the daily rule; it goes once and counts (the bot's own email above stays refused)
    expect((await runtime.services()!.send.ownerSend(second!.sendId, second!.revision)).row).toMatchObject({ state: "sent" });
    expect(fluxSends()).toBe(26);
  });

  it("an email Flux held yesterday and the owner releases today counts today", async () => {
    fake.on("POST", /^\/v1\/email\/inboxes\/ibx_1\/messages$/, { status: 202, body: { status: "pending_approval", held_id: "hld_1", approval: { id: "apr_1", held_ids: ["hld_1"], state: "pending" } } });
    expect((await tool("email_send", { to: ["jane@acme.test"], subject: "Held at Flux", text: "Flux held this" })).text).toContain(EMAIL_LINES.waiting);
    const [heldRow] = store().sendsOfBot("b1", ["held"]);
    clock += DAY;
    await route("POST", "/api/email/bots/b1/daily-cap", { cap: "on" });
    await sendMany(24);
    fake.on("GET", /\/approvals\/apr_1$/, { status: 200, body: { id: "apr_1", state: "pending", held_ids: ["hld_1"], held: [{ id: "hld_1", state: "held", client_reference: heldRow!.sendId, to: ["jane@acme.test"], cc: [], subject: "Held at Flux", text: "Flux held this", attachments: [] }] } })
      .on("POST", /\/approvals\/apr_1\/approve$/, { status: 200, body: { state: "approved_once", sends: [{ held_id: "hld_1", status: "sent", message_id: "msg_9" }] } });
    expect((await runtime.services()!.send.ownerSend(heldRow!.sendId, store().getSend(heldRow!.sendId)!.revision)).row).toMatchObject({ state: "sent" });
    expect((await tool("email_send", { to: ["jane@acme.test"], subject: "One more", text: "Past the rule" })).text).toBe(EMAIL_LINES.dailyCap);
  });

  it("Flux releases a held group at once: with one place left today, the owner's Send of a group of two goes once (Sean 12-09)", async () => {
    const group = { id: "apr_1", held_ids: ["hld_1", "hld_2"], state: "pending" };
    fake.on("POST", /^\/v1\/email\/inboxes\/ibx_1\/messages$/, { status: 202, body: { status: "pending_approval", held_id: "hld_1", approval: group } })
      .on("POST", /^\/v1\/email\/inboxes\/ibx_1\/messages$/, { status: 202, body: { status: "pending_approval", held_id: "hld_2", approval: group } });
    for (const n of [1, 2]) expect((await tool("email_send", { to: ["jane@acme.test"], subject: `Group ${n}`, text: `Grouped ${n}` })).text).toContain(EMAIL_LINES.waiting);
    const [one, two] = store().sendsOfBot("b1", ["held"]);
    clock += DAY;
    await route("POST", "/api/email/bots/b1/daily-cap", { cap: "on" });
    await sendMany(24);
    const item = (row: typeof one, n: number) => ({ id: `hld_${n}`, state: "held", client_reference: row!.sendId, to: ["jane@acme.test"], cc: [], subject: `Group ${n}`, text: `Grouped ${n}`, attachments: [] });
    fake.always("GET", /\/approvals\/apr_1$/, { status: 200, body: { ...group, held: [item(one, 1), item(two, 2)] } })
      .always("POST", /\/approvals\/apr_1\/approve$/, { status: 200, body: { state: "approved_once", sends: [{ held_id: "hld_1", status: "sent", message_id: "m1" }, { held_id: "hld_2", status: "sent", message_id: "m2" }] } });
    expect((await runtime.services()!.send.ownerSend(one!.sendId, store().getSend(one!.sendId)!.revision)).status).toBe("waiting_sibling");
    // Sean's owner-send rule of 2026-12-09 (MAIN-RULING :32583, q1026-mailsmall) replaces the H69 owner-Send wait: the owner's own Send is never held by
    // the daily rule: both holds carry the owner's Send, so the group is approved once and both go
    await runtime.services()!.send.ownerSend(two!.sendId, store().getSend(two!.sendId)!.revision);
    expect({ approves: fake.calls("POST", /\/approve$/).length, one: store().getSend(one!.sendId)!.state, two: store().getSend(two!.sendId)!.state }).toEqual({ approves: 1, one: "sent", two: "sent" });
  });

  // r3 (NEXT.md, OPUS + FABLE 299a632683 High 1): send-service retry() stamps dispatched_at as an approved_unsent Flux hold leaves again
  it("a Flux hold that failed after approval yesterday and is retried by the owner today counts today", async () => {
    fake.on("POST", /^\/v1\/email\/inboxes\/ibx_1\/messages$/, { status: 202, body: { status: "pending_approval", held_id: "hld_1", approval: { id: "apr_1", held_ids: ["hld_1"], state: "pending" } } });
    expect((await tool("email_send", { to: ["jane@acme.test"], subject: "Held at Flux", text: "Flux held this" })).text).toContain(EMAIL_LINES.waiting);
    const [heldRow] = store().sendsOfBot("b1", ["held"]);
    fake.on("GET", /\/approvals\/apr_1$/, { status: 200, body: { id: "apr_1", state: "pending", held_ids: ["hld_1"], held: [{ id: "hld_1", state: "held", client_reference: heldRow!.sendId, to: ["jane@acme.test"], cc: [], subject: "Held at Flux", text: "Flux held this", attachments: [] }] } })
      .on("POST", /\/approvals\/apr_1\/approve$/, { status: 200, body: { state: "approved_once", sends: [{ held_id: "hld_1", status: "send_failed", check: "send_failed" }] } });
    expect((await runtime.services()!.send.ownerSend(heldRow!.sendId, store().getSend(heldRow!.sendId)!.revision)).row).toMatchObject({ state: "approved_unsent" });
    clock += DAY;
    await route("POST", "/api/email/bots/b1/daily-cap", { cap: "on" });
    await sendMany(24);
    fake.on("POST", /^\/v1\/email\/held\/hld_1\/send$/, { status: 200, body: { object: "email.send", status: "sent", message_id: "msg_r" } });
    expect((await runtime.services()!.send.ownerSend(heldRow!.sendId, store().getSend(heldRow!.sendId)!.revision)).row).toMatchObject({ state: "sent" });
    expect((await tool("email_send", { to: ["jane@acme.test"], subject: "One more", text: "Past the rule" })).text).toBe(EMAIL_LINES.dailyCap);
  });

  // r3 (FABLE 299a632683 High 2, OPUS High 2): the spend-wait replay re-sends parked rows automatically; a full day keeps them parked
  it("a send parked on the spending hold yesterday stays parked when today is already full, and leaves the next day", async () => {
    spendHeld = true;
    expect((await tool("email_send", { to: ["jane@acme.test"], subject: "Parked", text: "Waits for the hold" })).text).toContain("This email waits.");
    const [parked] = store().sendsOfBot("b1", ["prepared"]);
    expect(parked).toMatchObject({ code: "spend_limit" });
    spendHeld = false;
    clock += DAY;
    await route("POST", "/api/email/bots/b1/daily-cap", { cap: "on" });
    await sendMany(25);
    await runtime.services()!.send.tick();
    expect(fluxSends()).toBe(25);
    expect(store().getSend(parked!.sendId)).toMatchObject({ state: "prepared", code: "spend_limit" });
    clock += DAY;
    await runtime.services()!.send.tick();
    // H82 (base): a cold row no turn holds goes to the owner's card; the owner's Send takes it out the next day
    expect(store().getSend(parked!.sendId)).toMatchObject({ state: "awaiting_owner" });
    expect(fluxSends()).toBe(25);
    await runtime.services()!.send.ownerSend(parked!.sendId, store().getSend(parked!.sendId)!.revision);
    expect(store().getSend(parked!.sendId)).toMatchObject({ state: "sent" });
    expect(fluxSends()).toBe(26);
  });

  it("a Flux hold the owner sent, whose retry met the spending hold yesterday, is retried by the replay today although today is full (Sean 12-09)", async () => {
    fake.on("POST", /^\/v1\/email\/inboxes\/ibx_1\/messages$/, { status: 202, body: { status: "pending_approval", held_id: "hld_1", approval: { id: "apr_1", held_ids: ["hld_1"], state: "pending" } } });
    expect((await tool("email_send", { to: ["jane@acme.test"], subject: "Held at Flux", text: "Flux held this" })).text).toContain(EMAIL_LINES.waiting);
    const [heldRow] = store().sendsOfBot("b1", ["held"]);
    fake.on("GET", /\/approvals\/apr_1$/, { status: 200, body: { id: "apr_1", state: "pending", held_ids: ["hld_1"], held: [{ id: "hld_1", state: "held", client_reference: heldRow!.sendId, to: ["jane@acme.test"], cc: [], subject: "Held at Flux", text: "Flux held this", attachments: [] }] } })
      .on("POST", /\/approvals\/apr_1\/approve$/, { status: 200, body: { state: "approved_once", sends: [{ held_id: "hld_1", status: "send_failed", check: "send_failed" }] } });
    await runtime.services()!.send.ownerSend(heldRow!.sendId, store().getSend(heldRow!.sendId)!.revision);
    spendHeld = true;
    await runtime.services()!.send.ownerSend(heldRow!.sendId, store().getSend(heldRow!.sendId)!.revision);
    expect(store().getSend(heldRow!.sendId)).toMatchObject({ state: "approved_unsent", code: "spend_limit" });
    spendHeld = false;
    clock += DAY;
    await route("POST", "/api/email/bots/b1/daily-cap", { cap: "on" });
    await sendMany(25);
    fake.always("POST", /^\/v1\/email\/held\/hld_1\/send$/, { status: 200, body: { object: "email.send", status: "sent", message_id: "msg_r" } });
    // Sean's owner-send rule of 2026-12-09 (MAIN-RULING :32583, q1026-mailsmall) replaces the H69 owner-Send wait: the owner's own Send is never held by
    // the daily rule: the replay finishes the owner's own order today, once
    await runtime.services()!.send.tick();
    expect({ retries: fake.calls("POST", /^\/v1\/email\/held\/hld_1\/send$/).length, state: store().getSend(heldRow!.sendId)!.state }).toEqual({ retries: 1, state: "sent" });
  });

  // r3 (FABLE 299a632683 High 2): boot recovery (and tick) re-decide a `prepared` row; a full day keeps it prepared until the next UTC day
  it("an email the process ended on yesterday is not sent by boot recovery once today is full; the owner's Send on its card goes the same day (Sean 12-09)", async () => {
    crashDecide = true;
    await tool("email_send", { to: ["jane@acme.test"], subject: "Interrupted", text: "Written before the process ended" }).catch(() => null);
    crashDecide = false;
    const [left] = store().sendsOfBot("b1", ["prepared"]);
    expect(left).toBeDefined();
    clock += DAY;
    await route("POST", "/api/email/bots/b1/daily-cap", { cap: "on" });
    await sendMany(25);
    await runtime.services()!.send.recover();
    expect(fluxSends()).toBe(25);
    // H82 (base): boot recovery decides the cold row to the owner's card
    expect(store().getSend(left!.sendId)).toMatchObject({ state: "awaiting_owner" });
    // Sean's owner-send rule of 2026-12-09 (MAIN-RULING :32583, q1026-mailsmall) replaces the H69 owner-Send wait: the owner's own Send is never held by
    // the daily rule: it goes today, once
    await runtime.services()!.send.ownerSend(left!.sendId, store().getSend(left!.sendId)!.revision);
    expect(store().getSend(left!.sendId)).toMatchObject({ state: "sent" });
    expect(fluxSends()).toBe(26);
  });

  // r3 (FABLE 299a632683 High 3): restore preparation keeps the owner's rule (restore.ts email_event_cursor keep-list)
  it("restore preparation keeps the owner's daily rule on", async () => {
    await route("POST", "/api/email/bots/b1/daily-cap", { cap: "on" });
    expect((await route("GET", "/api/email/bots/b1"))!.body).toMatchObject({ dailyCap: true }); prepareRestoredEmail(db, clock); // on before, on after
    expect((await route("GET", "/api/email/bots/b1"))!.body).toMatchObject({ dailyCap: true });
  });
});

const inbound = (patch: Record<string, unknown> = {}) => ({
  object: "email.message", id: "msg_1", inbox_id: "ibx_1", thread_id: "thr_1", direction: "inbound", from: "Alex <alex@example.com>",
  to: ["juniper@murage.email", "Jane <jane@acme.test>"], cc: ["kim@acme.test", "Alex <alex@example.com>"], subject: "Thursday", text: "Works for me", received_at: "2026-11-10T10:00:00Z",
  sender_authenticated: true, injection_scan: { status: "complete", verdict: "clear", reason: null }, held_for_owner: false, attachments: [], ...patch,
});

describe("H73: reply-all (Sean 10-26)", () => {
  it("every other recipient approved: the reply-all goes out to the sender with each of them in cc", async () => {
    fake.always("GET", /\/messages\/msg_1$/, { status: 200, body: inbound() });
    fake.on("POST", /\/messages\/msg_1\/reply$/, sentOk);
    const answer = await tool("email_reply", { message_id: "msg_1", text: "Thursday works for all of us", reply_all: true });
    expect(answer.text).toMatch(/^Sent \(E-/);
    const body = fake.calls("POST", /\/messages\/msg_1\/reply$/)[0]!.body as { cc: string[]; reply_all: boolean };
    expect([...body.cc].sort()).toEqual(["jane@acme.test", "kim@acme.test"]);
    expect(body.reply_all).toBe(false);
  });

  it("any recipient not approved: the reply-all is held for the owner (waiting_cc) and nothing reaches Flux", async () => {
    fake.always("GET", /\/messages\/msg_1$/, { status: 200, body: inbound({ cc: ["stranger@other.test"] }) });
    const answer = await tool("email_reply", { message_id: "msg_1", text: "Thursday works", reply_all: true });
    expect(answer.text).toContain(EMAIL_LINES.waiting);
    const row = store().sendsOfBot("b1", ["awaiting_owner", "held", "prepared"])[0];
    expect(row).toMatchObject({ kind: "reply", why: "waiting_cc" });
    expect([...row!.summary.cc].sort()).toEqual(["jane@acme.test", "stranger@other.test"]);
    expect(fake.calls("POST", /\/reply$/)).toHaveLength(0);
  });

  it("more than 10 people in all is refused before any send, and an entry Murage cannot read refuses the reply-all (never dropped)", async () => {
    const many = Array.from({ length: 9 }, (_, i) => `person${i}@acme.test`);
    fake.always("GET", /\/messages\/msg_1$/, { status: 200, body: inbound({ cc: many }) });
    expect((await tool("email_reply", { message_id: "msg_1", text: "To everyone", reply_all: true })).text).toBe(EMAIL_LINES.tooManyRecipients);
    fake.always("GET", /\/messages\/msg_2$/, { status: 200, body: inbound({ id: "msg_2", cc: ["kim@acme.test", "not an address"] }) });
    expect((await tool("email_reply", { message_id: "msg_2", text: "To everyone", reply_all: true })).text).toBe(EMAIL_LINES.badAddress);
    expect(store().sendsOfBot("b1", ["prepared", "awaiting_owner", "held", "sent", "dispatching"])).toHaveLength(0);
    expect(fake.calls("POST", /\/reply$/)).toHaveLength(0);
  });
});

// r4 (ASTRA 43aeefa0ee High H69): the spend gate is the last await before a request leaves. A row stamped at 23:59:59 UTC that reaches Flux
// after midnight leaves in the new day, so it counts there: once that day is full it lands back (never lost) and leaves the day after.
describe("H69: an email that crosses midnight inside the spend gate counts in the day it leaves", () => {
  const messages = /^\/v1\/email\/inboxes\/ibx_1\/messages$/;
  const fluxSends = () => fake.calls("POST", messages).length;
  const held = { status: 202, body: { status: "pending_approval", held_id: "hld_1", approval: { id: "apr_1", held_ids: ["hld_1"], state: "pending" } } };
  const approval = (sendId: string) => ({ status: 200, body: { id: "apr_1", state: "pending", held_ids: ["hld_1"], held: [{ id: "hld_1", state: "held", client_reference: sendId, to: ["jane@acme.test"], cc: [], subject: "Held at Flux", text: "Flux held this", attachments: [] }] } });
  /** `leave` starts at 23:59:59 and waits inside the spend gate past midnight; with `queued`, the new day sends 25 emails before the gate opens. */
  async function acrossMidnight(leave: () => Promise<unknown>, queued = true): Promise<void> {
    let open!: () => void, entered = false;
    const opened = new Promise<void>(resolve => { open = resolve; });
    gateHook = async () => { entered = true; await opened; };
    clock = clock - clock % DAY + DAY - 1_000;
    let settled: unknown = null;
    const leaving = leave().then(value => { settled = value ?? "settled"; });
    while (!entered && settled === null) await new Promise(resolve => setTimeout(resolve, 0));
    expect({ entered, settled }).toEqual({ entered: true, settled: null });
    clock += 2_000;
    fake.always("POST", messages, sentOk);
    if (queued) for (let i = 1; i <= 25; i++) expect((await tool("email_send", { to: ["jane@acme.test"], subject: `Day two ${i}`, text: `Note ${i}` })).text).toMatch(/^Sent \(E-/);
    open();
    await leaving;
  }

  it("the bot's own email: no 26th send reaches Flux that day; it waits and leaves the next day", async () => {
    await route("POST", "/api/email/bots/b1/daily-cap", { cap: "on" });
    fake.always("POST", messages, sentOk);
    await acrossMidnight(() => tool("email_send", { to: ["jane@acme.test"], subject: "Late", text: "Written at 23:59" }));
    expect(fluxSends()).toBe(25);
    const [late] = store().sendsOfBot("b1", ["prepared"]);
    expect(late).toBeDefined();
    clock += DAY;
    await runtime.services()!.send.tick();
    // H82 (base): the cold row goes to the owner's card the next day; the owner's Send takes it out
    expect(store().getSend(late!.sendId)).toMatchObject({ state: "awaiting_owner" });
    expect(fluxSends()).toBe(25);
    await runtime.services()!.send.ownerSend(late!.sendId, store().getSend(late!.sendId)!.revision);
    expect(store().getSend(late!.sendId)).toMatchObject({ state: "sent" });
    expect(fluxSends()).toBe(26);
  });

  // approve() holds the inbox exclusively (send-service.ts approve), so nothing else leaves while it waits: it reaches Flux after midnight, first
  it("the owner's release of a Flux hold reaches Flux after midnight: it counts in the new day, so that day's 25th email is refused", async () => {
    fake.on("POST", messages, held);
    expect((await tool("email_send", { to: ["jane@acme.test"], subject: "Held at Flux", text: "Flux held this" })).text).toContain(EMAIL_LINES.waiting);
    const [heldRow] = store().sendsOfBot("b1", ["held"]);
    await route("POST", "/api/email/bots/b1/daily-cap", { cap: "on" });
    fake.always("GET", /\/approvals\/apr_1$/, approval(heldRow!.sendId))
      .always("POST", /\/approvals\/apr_1\/approve$/, { status: 200, body: { state: "approved_once", sends: [{ held_id: "hld_1", status: "sent", message_id: "msg_9" }] } });
    await acrossMidnight(() => runtime.services()!.send.ownerSend(heldRow!.sendId, store().getSend(heldRow!.sendId)!.revision), false);
    expect(store().getSend(heldRow!.sendId)).toMatchObject({ state: "sent" });
    const lines: string[] = [];
    for (let i = 1; i <= 25; i++) lines.push((await tool("email_send", { to: ["jane@acme.test"], subject: `Day two ${i}`, text: `Note ${i}` })).text);
    expect(lines[24]).toBe(EMAIL_LINES.dailyCap);
    expect(fluxSends()).toBe(1 + 24);
  });

  it("the owner's retry of a Flux hold that failed after approval reaches Flux after midnight on a full day and goes once (Sean 12-09)", async () => {
    fake.on("POST", messages, held);
    expect((await tool("email_send", { to: ["jane@acme.test"], subject: "Held at Flux", text: "Flux held this" })).text).toContain(EMAIL_LINES.waiting);
    const [heldRow] = store().sendsOfBot("b1", ["held"]);
    fake.always("GET", /\/approvals\/apr_1$/, approval(heldRow!.sendId))
      .on("POST", /\/approvals\/apr_1\/approve$/, { status: 200, body: { state: "approved_once", sends: [{ held_id: "hld_1", status: "send_failed", check: "send_failed" }] } });
    expect((await runtime.services()!.send.ownerSend(heldRow!.sendId, store().getSend(heldRow!.sendId)!.revision)).row).toMatchObject({ state: "approved_unsent" });
    await route("POST", "/api/email/bots/b1/daily-cap", { cap: "on" });
    fake.always("POST", /^\/v1\/email\/held\/hld_1\/send$/, { status: 200, body: { object: "email.send", status: "sent", message_id: "msg_r" } });
    await acrossMidnight(() => runtime.services()!.send.ownerSend(heldRow!.sendId, store().getSend(heldRow!.sendId)!.revision));
    // Sean's owner-send rule of 2026-12-09 (MAIN-RULING :32583, q1026-mailsmall) replaces the H69 owner-Send wait: the owner's own Send is never held by
    // the daily rule: the owner's retry leaves in the new day although that day is full, once
    expect({ retries: fake.calls("POST", /^\/v1\/email\/held\/hld_1\/send$/).length, state: store().getSend(heldRow!.sendId)!.state }).toEqual({ retries: 1, state: "sent" });
  });
});

// r4: the reply-all cases of the approved design (DESIGN-SMALLWISHES-PLAN 6.1 W3 and W4; D1 "keep that for reply-all too")
describe("H73: reply-all, design 6.1 W3 and W4", () => {
  it("W3 this inbox was only a blind copy: replying to all would reveal it, so the reply-all waits for the owner and nothing reaches Flux", async () => {
    fake.always("GET", /\/messages\/msg_1$/, { status: 200, body: inbound({ to: ["Jane <jane@acme.test>"], cc: ["kim@acme.test"] }) });
    const answer = await tool("email_reply", { message_id: "msg_1", text: "Thursday works", reply_all: true });
    expect(store().sendsOfBot("b1", ["awaiting_owner", "held", "prepared"])[0]).toMatchObject({ kind: "reply", why: "waiting_extra_recipients" });
    expect(answer.text).toContain(EMAIL_LINES.waiting);
    expect(fake.calls("POST", /\/reply$/)).toHaveLength(0);
  });

  it("W4 more than 3 people, every one approved: the 3-address rule holds it for the owner, with nobody dropped", async () => {
    store().addTrusted("b1", "lee@acme.test", "allow", "owner", clock);
    fake.always("GET", /\/messages\/msg_1$/, { status: 200, body: inbound({ cc: ["kim@acme.test", "lee@acme.test"] }) });
    const answer = await tool("email_reply", { message_id: "msg_1", text: "Thursday works", reply_all: true });
    expect(fake.calls("POST", /\/reply$/)).toHaveLength(0);
    const row = store().sendsOfBot("b1", ["awaiting_owner", "held", "prepared"])[0];
    expect(row).toMatchObject({ kind: "reply", why: "waiting_many_addresses" });
    expect([...row!.summary.cc].sort()).toEqual(["jane@acme.test", "kim@acme.test", "lee@acme.test"]);
    expect(answer.text).toContain(EMAIL_LINES.waiting);
    expect(fake.calls("POST", /\/reply$/)).toHaveLength(0);
  });
});

// r4 (ASTRA 2735e5806f High 1): the owner switches the rule on while a same-day email waits in the spend gate, after 25 already left today
describe("H69: the rule switched on while an email waits in the spend gate", () => {
  it("the bot's email that was waiting does not reach Flux as the 26th of the day", async () => {
    const messages = /^\/v1\/email\/inboxes\/ibx_1\/messages$/;
    fake.always("POST", messages, sentOk);
    for (let i = 1; i <= 25; i++) expect((await tool("email_send", { to: ["jane@acme.test"], subject: `Today ${i}`, text: `Note ${i}` })).text).toMatch(/^Sent \(E-/);
    let open!: () => void, entered = false;
    const opened = new Promise<void>(resolve => { open = resolve; });
    gateHook = async () => { entered = true; await opened; };
    const leaving = tool("email_send", { to: ["jane@acme.test"], subject: "Waiting", text: "In the gate" });
    while (!entered) await new Promise(resolve => setTimeout(resolve, 0));
    expect((await route("POST", "/api/email/bots/b1/daily-cap", { cap: "on" }))?.status).toBe(200);
    open();
    await leaving;
    expect(fake.calls("POST", messages)).toHaveLength(25);
  });
});

// Sean's owner-send rule of 2026-12-09 (MAIN-RULING :32583, q1026-mailsmall; fresh Opus Medium on b8a475cb00): a send its No limits receipt released
// (never the owner's Send) that Flux reported send_failed waits on the owner's card; on a full day the owner's Send there goes, once.
describe("H69 x the owner's Send on a failed No limits release", () => {
  beforeAll(() => { level = "unlimited"; });
  afterAll(() => { level = "ask"; });

  it("the next day is full: the owner's Send on the card goes once, and the bot's own next email is still refused", async () => {
    const messages = /^\/v1\/email\/inboxes\/ibx_1\/messages$/;
    fake.on("POST", messages, { status: 202, body: { status: "pending_approval", held_id: "hld_1", approval: { id: "apr_1", held_ids: ["hld_1"], state: "pending" } } });
    fake.always("GET", /\/approvals\/apr_1$/, () => {
      const row = store().sendsOfBot("b1", ["held", "approving"])[0];
      return { status: 200, body: { id: "apr_1", state: "pending", held_ids: ["hld_1"], held: row ? [{ id: "hld_1", state: "held", client_reference: row.sendId, to: ["jane@acme.test"], cc: [], subject: "Released", text: "No limits", attachments: [] }] : [] } };
    }).on("POST", /\/approvals\/apr_1\/approve$/, { status: 200, body: { state: "approved_once", sends: [{ held_id: "hld_1", status: "send_failed", check: "send_failed" }] } });
    await tool("email_send", { to: ["jane@acme.test"], subject: "Released", text: "No limits" });
    const [failed] = store().sendsOfBot("b1", ["approved_unsent"]);
    // setup: released by its No limits receipt (one approve), not by the owner's Send
    expect({ ownerSent: failed?.ownerSent, approves: fake.calls("POST", /\/approve$/).length }).toEqual({ ownerSent: false, approves: 1 });
    clock += DAY;
    await route("POST", "/api/email/bots/b1/daily-cap", { cap: "on" });
    fake.always("POST", messages, sentOk);
    for (let i = 1; i <= 25; i++) expect((await tool("email_send", { to: ["jane@acme.test"], subject: `Note ${i}`, text: `Note number ${i}` })).text).toMatch(/^Sent \(E-/);
    fake.always("POST", /^\/v1\/email\/held\/hld_1\/send$/, { status: 200, body: { object: "email.send", status: "sent", message_id: "msg_r" } });
    await runtime.services()!.send.ownerSend(failed!.sendId, store().getSend(failed!.sendId)!.revision);
    expect({ retries: fake.calls("POST", /^\/v1\/email\/held\/hld_1\/send$/).length, state: store().getSend(failed!.sendId)!.state }).toEqual({ retries: 1, state: "sent" });
    expect((await tool("email_send", { to: ["jane@acme.test"], subject: "One more", text: "Past the rule" })).text).toBe(EMAIL_LINES.dailyCap);
  });
});

// r5 (ASTRA d2919009fa High H73): No limits shows no card, so a reply-all that would wait for the owner at Auto is refused there instead,
// as every reply-all was before H73. A reply-all to approved people still goes out; a plain reply's own cc keeps the No limits rule as it was.
describe("H73: reply-all at No limits", () => {
  beforeAll(() => { level = "unlimited"; });
  afterAll(() => { level = "ask"; });

  it("control: at No limits a plain reply with a cc nobody approved goes out with no card (the No limits rule this lane keeps)", async () => {
    fake.always("GET", /\/messages\/msg_1$/, { status: 200, body: inbound() });
    fake.on("POST", /\/messages\/msg_1\/reply$/, sentOk);
    expect((await tool("email_reply", { message_id: "msg_1", text: "Adding Sam", cc: ["sam@other.test"] })).text).toMatch(/^Sent \(E-/);
    expect(fake.calls("POST", /\/reply$/)).toHaveLength(1);
  });

  it.each([
    ["a recipient nobody approved", { cc: ["stranger@other.test"] }],
    ["this inbox was only a blind copy (W3)", { to: ["Jane <jane@acme.test>"], cc: ["kim@acme.test"] }],
    ["more than 3 people, every one approved (W4)", { cc: ["kim@acme.test", "lee@acme.test"] }],
  ])("%s: the reply-all is refused, no card, and nothing reaches Flux", async (_case, patch) => {
    store().addTrusted("b1", "lee@acme.test", "allow", "owner", clock);
    fake.always("GET", /\/messages\/msg_1$/, { status: 200, body: inbound(patch) });
    fake.on("POST", /\/messages\/msg_1\/reply$/, sentOk);
    const answer = await tool("email_reply", { message_id: "msg_1", text: "Thursday works", reply_all: true });
    expect(fake.calls("POST", /\/reply$/)).toHaveLength(0);
    expect(answer.isError).toBe(true);
    expect(store().sendsOfBot("b1", ["awaiting_owner", "held", "prepared", "dispatching", "sent"])).toHaveLength(0);
    expect(store().sendsOfBot("b1", ["refused"])[0]).toMatchObject({ kind: "reply", code: "decision-refused" });
  });

  it("every other recipient approved: the reply-all goes out at No limits", async () => {
    fake.always("GET", /\/messages\/msg_1$/, { status: 200, body: inbound() });
    fake.on("POST", /\/messages\/msg_1\/reply$/, sentOk);
    expect((await tool("email_reply", { message_id: "msg_1", text: "Thursday works for all of us", reply_all: true })).text).toMatch(/^Sent \(E-/);
    expect([...(fake.calls("POST", /\/reply$/)[0]!.body as { cc: string[] }).cc].sort()).toEqual(["jane@acme.test", "kim@acme.test"]);
  });
});
