import { createMemoryEmailRuntime } from "../testing/email-store-fixture.ts";
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SR20 (SWEEP-1210): a send left `unknown` (the app closed while it went out) is checked with the bot's own key; while Flux
// rejects that key the timed check can never settle it, and the same row made Reconnect (the only fix for a rejected key)
// answer 409 "An email is still on its way" for good. Driven through the owner route POST /api/email/bots/<id>/reconnect on
// a real EmailRuntime (in-memory database, fake-Flux stub), as server/email/key-health.test.ts does for 2.3.
import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it } from "vitest";
import { EmailRuntime } from "./runtime.ts";
import { emailOwnerRoute, type OwnerRouteDeps } from "./owner-routes.ts";
import type { SendRow } from "./email-store.ts";
import { FakeFlux, fluxError } from "../testing/fake-flux-email.ts";
import type { BotRecord } from "../store.ts";

const BOT = { id: "b1", name: "Juniper", threadId: "t-b1" };
let fake: FakeFlux;
let db: DatabaseSync;
let runtime: EmailRuntime;
let clock: number;

const deps = (): OwnerRouteDeps => ({ runtime, bot: id => (id === BOT.id ? BOT : undefined), fluxKeyPresent: () => true, now: () => clock, freshProof: async () => null });
const call = (method: string, path: string, body?: unknown) =>
  emailOwnerRoute(deps(), { method, path, query: new URL(`http://x${path}`).searchParams, body, surface: "desktop", botCredential: false });
const unknownRow = (sendId: string): SendRow => ({
  sendId, botId: "b1", generation: 1, threadId: "t-b1", inboxId: "ibx_1", kind: "send", replyMessageId: null, payloadHash: `h-${sendId}`,
  summary: { to: ["a@x.test"], cc: [], subject: "s", textLength: 1, attachments: [], replySource: null }, idemSuffix: 1, state: "unknown", code: null, why: null,
  stopRequested: false, ownerSent: false, replaces: null, receipt: null, revision: 1, attempts: [], heldIds: [], approvalId: null, messageId: null,
  reconcileStep: 0, dueAt: clock, createdAt: clock - 60_000, updatedAt: clock - 60_000, dispatchedAt: clock - 60_000, settledAt: null, deliveryNote: null,
});

beforeEach(async () => {
  clock = 1_800_000_000_000;
  fake = new FakeFlux();
  db = new DatabaseSync(":memory:");
  runtime = createMemoryEmailRuntime({
    accountKey: () => "sk-flux-account-fixture", database: () => db, transaction: fn => fn(), fetch: fake.fetch, apiBase: "https://api.flux.test", appBase: "https://app.flux.test",
    now: () => clock, workspaceRoot: () => undefined, bot: id => (id === BOT.id ? BOT as unknown as BotRecord : undefined),
  });
  runtime.secrets.setOwner({ token: "owner-fixture-token", keyId: "key_owner" });
  fake.always("GET", /^\/v1\/email\/capabilities$/, () => ({ status: 200, body: { enabled: true, available: true, account_state: "active", terms_version: "v1" } }));
  await runtime.probe.refresh();
});

describe("SR20: an unknown send never blocks Reconnect for a rejected key", () => {
  it("unknown send + rejected key: Reconnect succeeds and the new key settles the send", async () => {
    fake.on("POST", /^\/api\/desktop\/bot-keys$/, { status: 201, body: { key: "bot-email-key-1", key_id: "key_b1" } });
    fake.on("POST", /^\/v1\/email\/inboxes$/, { status: 201, body: { id: "ibx_1", bot_id: "b1", address: "juniper@murage.email", state: "active", send_policy: "auto" } });
    expect((await call("POST", "/api/email/bots/b1/setup", { username: "juniper", displayName: "Juniper" }))?.status).toBe(200);
    const services = runtime.services()!;
    services.store.insertSend(unknownRow("s-out"));
    // Flux rejects the bot's first key on every read; the second key reads the outbound message the crash left unconfirmed
    const byKey = (ok: () => { status: number; body: unknown }) => (req: { headers: Record<string, string> }) =>
      req.headers.authorization === "Bearer bot-email-key-1" ? fluxError(401, "key_revoked") : ok();
    fake.always("GET", /^\/v1\/email\/inboxes\/ibx_1$/, byKey(() => ({ status: 200, body: { id: "ibx_1", bot_id: "b1", address: "juniper@murage.email", state: "active", sends_today: 0, daily_send_cap: 50 } })));
    fake.always("GET", /^\/v1\/email\/inboxes\/ibx_1\/messages$/, byKey(() => ({ status: 200, body: { object: "list", data: [{ id: "msg_out", client_reference: "s-out" }] } })));
    fake.always("GET", /^\/v1\/approvals/, { status: 200, body: { object: "list", data: [] } });
    await runtime.client.getInbox({ kind: "bot", botId: "b1" }, "ibx_1");
    expect(runtime.keyRejected("b1")).toBe(true);
    // the timed check reads with the rejected key: the send stays unknown
    await services.send.tick();
    expect(services.store.getSend("s-out")?.state).toBe("unknown");

    fake.on("POST", /^\/api\/desktop\/bot-keys$/, { status: 201, body: { key: "bot-email-key-2", key_id: "key_b1_2" } });
    fake.on("DELETE", /^\/api\/desktop\/bot-keys\/key_b1$/, { status: 204, body: {} });
    const reconnected = await call("POST", "/api/email/bots/b1/reconnect", {});
    expect(reconnected?.status, JSON.stringify(reconnected?.body)).toBe(200);
    expect(runtime.secrets.botKey("b1")?.keyId).toBe("key_b1_2");
    expect(services.store.getSend("s-out")).toMatchObject({ state: "sent", messageId: "msg_out" });
  });

  it("the extra read never ends an unknown send early, and a send really in flight still holds Reconnect", async () => {
    fake.on("POST", /^\/api\/desktop\/bot-keys$/, { status: 201, body: { key: "bot-email-key-1", key_id: "key_b1" } });
    fake.on("POST", /^\/v1\/email\/inboxes$/, { status: 201, body: { id: "ibx_1", bot_id: "b1", address: "juniper@murage.email", state: "active", send_policy: "auto" } });
    expect((await call("POST", "/api/email/bots/b1/setup", { username: "juniper", displayName: "Juniper" }))?.status).toBe(200);
    const services = runtime.services()!;
    // late on its ladder (the next timed read would be its last), and Flux has not indexed it yet
    services.store.insertSend({ ...unknownRow("s-late"), reconcileStep: 3 });
    const byKey = (ok: () => { status: number; body: unknown }) => (req: { headers: Record<string, string> }) =>
      req.headers.authorization === "Bearer bot-email-key-1" ? fluxError(401, "key_revoked") : ok();
    fake.always("GET", /^\/v1\/email\/inboxes\/ibx_1$/, byKey(() => ({ status: 200, body: { id: "ibx_1", bot_id: "b1", address: "juniper@murage.email", state: "active", sends_today: 0, daily_send_cap: 50 } })));
    fake.always("GET", /^\/v1\/email\/inboxes\/ibx_1\/messages$/, byKey(() => ({ status: 200, body: { object: "list", data: [] } })));
    fake.always("GET", /^\/v1\/email\/approvals/, { status: 200, body: { object: "list", data: [] } });
    await runtime.client.getInbox({ kind: "bot", botId: "b1" }, "ibx_1");
    expect(runtime.keyRejected("b1")).toBe(true);
    // a send still on the wire holds the key change even with the key rejected
    services.store.insertSend({ ...unknownRow("s-wire"), state: "dispatching" });
    expect(services.send.canRotate("b1", true)).toBe(false);
    services.store.casSend("s-wire", 1, { state: "sent", settledAt: clock }, clock);
    fake.on("POST", /^\/api\/desktop\/bot-keys$/, { status: 201, body: { key: "bot-email-key-2", key_id: "key_b1_2" } });
    fake.on("DELETE", /^\/api\/desktop\/bot-keys\/key_b1$/, { status: 204, body: {} });
    expect((await call("POST", "/api/email/bots/b1/reconnect", {}))?.status).toBe(200);
    expect(services.store.getSend("s-late")).toMatchObject({ state: "unknown", reconcileStep: 3 });
  });

  it("a key that is still accepted keeps the 2.3 wait: Reconnect never rotates under an unknown send", async () => {
    const services = runtime.services()!;
    fake.on("POST", /^\/api\/desktop\/bot-keys$/, { status: 201, body: { key: "bot-email-key-1", key_id: "key_b1" } });
    fake.on("POST", /^\/v1\/email\/inboxes$/, { status: 201, body: { id: "ibx_1", bot_id: "b1", address: "juniper@murage.email", state: "active", send_policy: "auto" } });
    expect((await call("POST", "/api/email/bots/b1/setup", { username: "juniper", displayName: "Juniper" }))?.status).toBe(200);
    services.store.insertSend(unknownRow("s-out"));
    expect(services.send.canRotate("b1")).toBe(false);
  });
});
