// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.24 q1024-fluxevents (owner: email event reader; the gate side is database.ts transaction() -> wal-maintenance.ts assertWalWriteAdmission and
// read-only-start.ts, unchanged): the reader's batch transaction goes through the REAL database.ts transaction() (the wiring email/runtime.ts
// takes), so a held log or a read-only start is refused by the production admission gate, not by a stub. A refusal that stays shut must not
// become a 1/s Flux download loop: a few short waits, then growth to the ceiling. Kept in its own file: enterReadOnly is a one-way switch.
import { mkdirSync, existsSync, statSync, truncateSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { createMemoryEmailSecrets } from "../testing/email-store-fixture.ts";
import { serviceQueueFixture } from "../testing/service-queue-fixture.ts";
import { Store } from "../store.ts";
import { DATA_DIR } from "../config.ts";
import { closeDatabase, database, transaction } from "../database.ts";
import { WAL_ADMISSION_BYTES } from "../wal-maintenance.ts";
import { enterReadOnly } from "../read-only-start.ts";
import { FluxEmailClient } from "./flux-email-client.ts";
import { emailCredentialProvider } from "./email-secrets.ts";
import { EmailStore } from "./email-store.ts";
import { EmailBindingService } from "./binding-service.ts";
import { EmailSendService } from "./send-service.ts";
import { EmailEventReader, EVENT_CURSOR_SCOPE } from "./event-reader.ts";
import { FakeFlux } from "../testing/fake-flux-email.ts";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { provenInsert } from "../testing/email-proven.ts";

const INBOX = "ibx_1";
const clock = 1_800_000_000_000;
let fake: FakeFlux;
let store: EmailStore;
let client: FluxEmailClient;
let bindings: EmailBindingService;
let send: EmailSendService;
const logs: string[] = [];
const walFile = () => `${join(DATA_DIR, "messages.db")}-wal`;
const event = { id: "eev_1", type: "email.message.received", created: "2026-11-10T10:00:01Z", inbox_id: INBOX, bot_id: "b1", data: { message_id: "msg_1", thread_id: "thr_1", from: "alex@example.com", subject: "Hello", preview: "Hi", trust: "untrusted", sender_authenticated: true, spam: false, held_for_owner: false } };

/** The log held past the admission size (a sparse tail on the real -wal, taken off again by release()). */
let keptWalBytes = 0;
const hold = () => { keptWalBytes = existsSync(walFile()) ? statSync(walFile()).size : 0; if (!keptWalBytes) writeFileSync(walFile(), ""); truncateSync(walFile(), keptWalBytes + WAL_ADMISSION_BYTES + 4096); };
const release = () => { truncateSync(walFile(), keptWalBytes); };
/** One fixture per test, on whatever handle database() holds now (nothing is held while it is built). */
const fresh = () => {
  store = new EmailStore(database(), { transaction: fn => transaction(() => fn()) });
  if (store.bindings().length === 0) provenInsert(store, { botId: "b1", inboxId: INBOX, address: "juniper@murage.email", username: "juniper", displayName: "Juniper", emailKeyRef: "key_b1", fluxAccountId: null, state: "active", step: null, opId: null, opStartedAt: null, policy: "auto", failure: null, updatedAt: clock });
  fake = new FakeFlux();
  const secrets = createMemoryEmailSecrets();
  secrets.setOwner({ token: "owner-token", keyId: "key_owner" });
  secrets.setBotKey("b1", { token: "bot-token", keyId: "key_b1" });
  client = new FluxEmailClient({ fetch: fake.fetch, apiBase: "https://api.flux.test", appBase: "https://app.flux.test", credentials: emailCredentialProvider(secrets, () => null), timeoutMs: 100 });
  bindings = new EmailBindingService({ store, client, secrets, installId: "inst", now: () => clock });
  let n = 0;
  const producer = serviceQueueFixture(new Store(() => ({ instanceId: "fixture", model: "fixture" })), { cancelAtEnd: true });
  send = new EmailSendService({ authorityFor: producer.authorityFor, store, client, installId: "inst", now: () => clock, newId: () => `send-${++n}`, onOutcome: () => {} });
  producer.queue(send.approvalQueue());
};
beforeAll(() => { closeDatabase(); removeTempDirSync(DATA_DIR); mkdirSync(DATA_DIR, { recursive: true }); });
afterAll(() => { try { release(); } catch { /* closed */ } closeDatabase(); removeTempDirSync(DATA_DIR); });

const eventRequests = () => fake.requests.filter(request => /\/v1\/email\/events/.test(request.path)).length;
const runLoop = (stopAfterSleeps: number, onSleep?: (count: number) => void) => {
  const sleeps: number[] = [];
  logs.length = 0; fake.requests.length = 0;
  const looped: EmailEventReader = new EmailEventReader({ store, client, send, bindings, enabled: () => true, now: () => clock, log: line => logs.push(line),
    sleep: async ms => { sleeps.push(ms); onSleep?.(sleeps.length); if (sleeps.length >= stopAfterSleeps) looped.stop(); } });
  return { looped, sleeps, done: async () => { looped.start(); await new Promise<void>(resolve => setTimeout(resolve, 100)); looped.stop(); } };
};

it("a held log (the production wal-recovery refusal): five short waits, then growth to the ceiling, a bounded number of Flux downloads, no outage count", async () => {
  fresh();
  hold();
  fake.always("GET", /\/v1\/email\/events$/, { status: 200, body: { object: "list", data: [event], next_cursor: "c_2" } });
  const { looped, sleeps, done } = runLoop(12);
  await done();
  release();
  expect(sleeps).toEqual([1_000, 1_000, 1_000, 1_000, 1_000, 2_000, 4_000, 8_000, 16_000, 32_000, 64_000, 128_000]);
  expect(eventRequests()).toBe(12);
  expect(looped.backoff()).toBe(0);
  expect(store.hasEvent("eev_1")).toBe(false);
  expect(logs.filter(line => /stays busy/.test(line))).toHaveLength(7);
  // Sean log 12-09: each line names the gate that held the reader, so the log shows who filled it
  expect(logs.filter(line => /stays busy/.test(line)).every(line => line.includes("stays busy (wal-recovery), next try in"))).toBe(true);
});

it("the log is released: the same batch lands with its cursor", async () => {
  fresh();
  fake.on("GET", /\/v1\/email\/events$/, { status: 200, body: { object: "list", data: [event], next_cursor: "c_9" } }, 8);
  const { sleeps, done } = runLoop(8, count => { if (count === 7) release(); });
  hold();
  await done();
  expect(sleeps.slice(0, 7)).toEqual([1_000, 1_000, 1_000, 1_000, 1_000, 2_000, 4_000]);
  expect(store.hasEvent("eev_1")).toBe(true);
  expect(store.getCursor(EVENT_CURSOR_SCOPE)).toBe("c_9");
});

it("a read-only start (the production DiskFloorRefusal): the growing wait from the first answer, logged, never the 1 s run", async () => {
  fresh();
  enterReadOnly("event-reader-gate-test");
  fake.always("GET", /\/v1\/email\/events$/, { status: 200, body: { object: "list", data: [{ ...event, id: "eev_2" }], next_cursor: "c_3" } });
  const { sleeps, done } = runLoop(4);
  await done();
  expect(sleeps).toEqual([2_000, 4_000, 8_000, 16_000]);
  expect(eventRequests()).toBe(4);
  expect(logs.filter(line => /^\[email\] events: /.test(line))).toHaveLength(4);
});
