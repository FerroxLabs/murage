// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// LEDGER-1027 (MAIN-RULING :32296), owner q1026-gapmail: with Flux off and no mailbox, an email still waiting for the owner ends expired
// after 72 h, at the restart and on the running tick, so it is never sent days late and retention can take it.
import { DatabaseSync } from "node:sqlite";
import { afterEach, expect, it, vi } from "vitest";
import type { BotRecord } from "../store.ts";
import { FakeFlux } from "../testing/fake-flux-email.ts";
import { HOLD_LIFETIME_MS } from "./send-service.ts";
import { EmailRuntime } from "./runtime.ts";
import { legacyEmailDecisionFixture } from "./testing/legacy-decision-fixture.ts";

const HOUR = 3_600_000;
const runtimes: EmailRuntime[] = [], databases: DatabaseSync[] = [];
afterEach(() => { vi.useRealTimers(); for (const runtime of runtimes.splice(0)) runtime.stop(); for (const db of databases.splice(0)) db.close(); });

const caps = (enabled: boolean) => new FakeFlux().always("GET", /\/capabilities$/, { status: 200, body: { enabled, available: true, account_state: "active", terms_version: "v1" } });

it.each([
  ["Flux key removed", "start"], ["Flux key removed", "tick"],
  ["email switched off in Flux", "start"], ["email switched off in Flux", "tick"],
] as const)("%s, restart then %s: a waiting Flux email ends expired after 72 h", async (off, when) => {
  let clock = 1_800_000_000_000;
  const db = new DatabaseSync(":memory:"); databases.push(db);
  const authority = await legacyEmailDecisionFixture();
  const make = (key: string | null, fake: FakeFlux) => {
    const runtime = new EmailRuntime({
      accountKey: () => key, database: () => db, transaction: fn => fn(), fetch: fake.fetch, apiBase: "https://api.flux.test", appBase: "https://app.flux.test",
      now: () => clock, bot: id => ({ id, threadId: "t1" }) as BotRecord, workspaceRoot: () => undefined,
      authorityFor: () => authority, coldAuthority: (_botId, _threadId, _sendId, run) => run(authority), botLevel: () => "auto",
    });
    runtimes.push(runtime);
    return runtime;
  };
  // before the restart: email on, a bot email to a new contact waits for the owner (no Flux call)
  const before = make("fixture-account", caps(true).always("GET", /^\/v1\/email\/inboxes\/ibx_1$/, { status: 200, body: { id: "ibx_1", bot_id: "b1", state: "active" } }));
  await before.probe.refresh();
  before.secrets.setOwner({ token: "owner-token", keyId: "key_owner" });
  before.secrets.setBotKey("b1", { token: "bot-token", keyId: "key_b1" });
  const services = before.services()!;
  services.store.insertBinding({ botId: "b1", inboxId: "ibx_1", address: "juniper@fixture.test", username: "juniper", displayName: "Juniper", emailKeyRef: "key_b1",
    fluxAccountId: null, state: "active", step: null, opId: null, opStartedAt: null, policy: "auto", failure: null, updatedAt: clock });
  await services.bindings.proveOwners(true);
  const submitted = await services.send.submit({ botId: "b1", generation: 1, threadId: "t1",
    draft: { kind: "send", to: ["new@fixture.test"], cc: [], subject: "Thursday", text: "Hi", attachments: [], replyTo: null } });
  const sendId = (submitted as { row?: { sendId: string } }).row!.sendId;
  const state = () => (db.prepare("SELECT state FROM email_sends WHERE send_id = ?").get(sendId) as { state: string }).state;
  expect(state()).toBe("awaiting_owner");
  before.stop();

  // the restart, with Flux off and no mailbox
  if (when === "tick") vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  clock += when === "start" ? HOLD_LIFETIME_MS + HOUR : HOUR;
  const offFlux = caps(false);
  const after = make(off === "Flux key removed" ? null : "fixture-account", offFlux);
  await after.start();
  expect([after.enabled(), after.services()]).toEqual([false, null]);
  if (when === "tick") {
    expect(state()).toBe("awaiting_owner");
    clock += HOLD_LIFETIME_MS;
    vi.advanceTimersByTime(30_000);
  }
  expect(state(), `${off} ${when}`).toBe("expired");
  // the expiry is local only: Flux hears nothing but /capabilities, and the owner's open card has no approval left to answer (the service
  // cancels the item on a later microtask: send-service.ts dropItem)
  for (let i = 0; i < 50 && services.send.approvalQueue().pendingApproval(sendId); i++) await new Promise(resolve => setTimeout(resolve, 10));
  expect({ flux: offFlux.requests.map(request => request.path).filter(path => !/\/capabilities$/.test(path)), pending: !!services.send.approvalQueue().pendingApproval(sendId) })
    .toEqual({ flux: [], pending: false });
});

// r9 Opus BLOCK runtime.ts:238: the expiry service made while email is off must never take the owner's answer. A Send on the card left open
// across the restart stays refused, the row keeps waiting, and Flux hears nothing but /capabilities (the saved owner key is never used).
// r10 Opus NOTE: the same for a bot reply (its card answers email_reply).
it.each(["send", "reply"] as const)("Flux off after a restart: the owner's Send on an open %s card is refused and Flux sees only /capabilities", async kind => {
  let clock = 1_800_000_000_000;
  const db = new DatabaseSync(":memory:"); databases.push(db);
  const authority = await legacyEmailDecisionFixture();
  const options = (key: string | null, fake: FakeFlux) => ({
    accountKey: () => key, database: () => db, transaction: (fn: () => unknown) => fn(), fetch: fake.fetch, apiBase: "https://api.flux.test", appBase: "https://app.flux.test",
    now: () => clock, bot: (id: string) => ({ id, threadId: "t1" }) as BotRecord, workspaceRoot: () => undefined,
    authorityFor: () => authority, coldAuthority: (_botId: string, _threadId: string, _sendId: string, run: (a: typeof authority) => unknown) => run(authority), botLevel: () => "auto" as const,
  });
  const before = new EmailRuntime(options("fixture-account", caps(true).always("GET", /^\/v1\/email\/inboxes\/ibx_1$/, { status: 200, body: { id: "ibx_1", bot_id: "b1", state: "active" } })) as ConstructorParameters<typeof EmailRuntime>[0]);
  runtimes.push(before);
  await before.probe.refresh();
  before.secrets.setOwner({ token: "owner-token", keyId: "key_owner" });
  before.secrets.setBotKey("b1", { token: "bot-token", keyId: "key_b1" });
  const services = before.services()!;
  services.store.insertBinding({ botId: "b1", inboxId: "ibx_1", address: "juniper@fixture.test", username: "juniper", displayName: "Juniper", emailKeyRef: "key_b1",
    fluxAccountId: null, state: "active", step: null, opId: null, opStartedAt: null, policy: "auto", failure: null, updatedAt: clock });
  await services.bindings.proveOwners(true);
  const submitted = await services.send.submit({ botId: "b1", generation: 1, threadId: "t1",
    draft: { kind, to: ["new@fixture.test"], cc: [], subject: kind === "reply" ? "Re: Thursday" : "Thursday", text: "Hi", attachments: [], replyTo: kind === "reply" ? "msg_1" : null },
    ...(kind === "reply" ? { replySource: { from: "new@fixture.test", senderAuthenticated: false, scanStatus: "clean", scanVerdict: null, listMail: false } } : {}) });
  const sendId = (submitted as { row?: { sendId: string } }).row!.sendId;
  const state = () => (db.prepare("SELECT state FROM email_sends WHERE send_id = ?").get(sendId) as { state: string }).state;
  expect(state()).toBe("awaiting_owner");
  expect(services.send.approvalQueue().pendingApproval(sendId)?.call.tool).toBe(kind === "reply" ? "email_reply" : "email_send");
  before.stop();

  // the restart: a fresh module graph (a new process) reads the open card back; Flux is off, no mailbox, the shell hands the owner key back
  vi.resetModules();
  const fresh = await import("./runtime.ts");
  const { serviceQueue } = await import("../narrow-denials.ts");
  clock += HOUR;
  const fake = caps(false);
  const after = new fresh.EmailRuntime(options("fixture-account", fake) as ConstructorParameters<typeof fresh.EmailRuntime>[0]);
  runtimes.push(after as unknown as EmailRuntime);
  after.secrets.setOwner({ token: "owner-token", keyId: "key_owner" });
  after.secrets.setBotKey("b1", { token: "bot-token", keyId: "key_b1" });
  await after.start();
  expect([after.enabled(), after.services()]).toEqual([false, null]);
  const queue = serviceQueue("email");
  const item = queue.pendingApproval(sendId);
  expect(item, "the open card came back with the restart").toBeTruthy();
  const delivery = await queue.respond(item!, { behavior: "allow" }, { answerId: "owner-send-1" });
  await new Promise(resolve => setTimeout(resolve, 0));
  expect({ delivery: delivery.state, state: state(), flux: fake.requests.map(request => request.path).filter(path => !/\/capabilities$/.test(path)) })
    .toEqual({ delivery: "failed", state: "awaiting_owner", flux: [] });
});
