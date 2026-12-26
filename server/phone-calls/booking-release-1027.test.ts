// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
//
// The owner's Phone calls routes and the bot's phone tool over the sqlite call store, with an offline vendor.
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { CallRow } from "./contracts.ts";
import { phoneOwnerRoute } from "./owner-routes.ts";
import { _resetPhoneSecretsForTest, PHONE_KEY_ORIGIN, setPhoneKeyFromShell } from "./phone-secrets.ts";
import { PhoneCallService } from "./service.ts";
import { defaultSettings, RevisionStore } from "./settings.ts";
import { SqliteCallStore } from "./store.ts";
import { startFakeVapi } from "./testing/fake-vapi-server.ts";
import { VapiAdapter } from "./vapi-adapter.ts";

const BOT = "fixture-bot";
const BOOKING = `call_${"a".repeat(24)}`;
const EARLIER = `call_${"b".repeat(24)}`;
const cancelArgs = (goal: string) => ({ purpose: "cancel", booking: BOOKING, goal });

let vendor: Awaited<ReturnType<typeof startFakeVapi>>;
let db: DatabaseSync;
let rows: SqliteCallStore;
let service: PhoneCallService;
/** Set: the next create reaches the vendor and its answer is lost; the vendor lists the call only once `listed` is set. */
let loseAnswer = false;
let listed = true;
/** Set: the next create fails with this cause before anything reaches the vendor. */
let unsent: string | undefined;

beforeEach(async () => {
  loseAnswer = false; listed = true; unsent = undefined;
  setPhoneKeyFromShell({ key: "fixture", origin: PHONE_KEY_ORIGIN });
  vendor = await startFakeVapi({ orderCalls: calls => listed ? calls : [] });
  db = new DatabaseSync(":memory:");
  rows = new SqliteCallStore(db);
  while (!rows.migrateBatch()) { /* until done */ }
  service = new PhoneCallService(new VapiAdapter(async (url, init) => {
    if (unsent && init.method === "POST" && new URL(url).pathname === "/call") throw new TypeError("fetch failed", { cause: { code: unsent } });
    const answer = await vendor.fetchImpl(url, init);
    if (loseAnswer && init.method === "POST" && new URL(url).pathname === "/call") { loseAnswer = false; throw new Error("connection lost"); }
    return answer;
  }), new RevisionStore(), () => "en", () => {}, rows);
  await service.saveSettings(defaultSettings("number-1", "Sam"));
});
afterEach(async () => { _resetPhoneSecretsForTest(); db.close(); await vendor.close(); });

const base = (id: string, extra: Partial<CallRow>): CallRow => ({
  id, vendorId: `vendor-${id.slice(5, 6)}`, revision: 1, assistantId: "assistant-1", createdAt: Date.now() - 1000, status: "ended",
  language: "en", to: "+12025550101", goal: "Book a table", details: "", limits: "", botId: BOT, ...extra,
});
const booking = (extra: Partial<CallRow> = {}) => base(BOOKING, {
  purpose: "book", structured: { outcome: "done", reference: "REF-1" }, reference: "REF-1", transcript: "fixture", ...extra });
async function owner(method: string, path = "") {
  const answer = await phoneOwnerRoute(() => service, { method, path: `/api/phone-calls${path}`, desktop: true, botCredential: false });
  return answer as { status: number; body: any };
}
const card = async (id: string) => (await owner("GET")).body.calls.find((call: { id: string }) => call.id === id);

it("a booking can be cancelled again after its first cancellation call is over", async () => {
  rows.put(booking());
  loseAnswer = true; listed = false;
  expect((await service.place(cancelArgs("Cancel my table"), { botId: BOT })).ok).toBe(false);
  const first = rows.get(BOOKING)!.cancel!.by;
  expect((await owner("POST", `/${first}/cancel`)).body).toEqual({ status: "abandoned" });
  expect((await card(BOOKING)).bookingState).toBe("cancelling");
  // the vendor lists the call now; the bot's next read of it ends it there, and the stored booking is free with it
  listed = true;
  expect(await service.result({ call: first })).toEqual({ ok: false, error: "abandoned" });
  expect(rows.get(first)).toMatchObject({ status: "abandoned", abandonCancel: "confirmed" });
  expect(rows.get(BOOKING)!.cancel).toEqual({ by: first, state: "free" });
  expect((await card(BOOKING)).bookingState).toBe("booked");
  expect(await service.place(cancelArgs("Cancel the table for Friday"), { botId: BOT })).toMatchObject({ ok: true, value: { booking: BOOKING } });
  expect(rows.get(BOOKING)!.cancel).toMatchObject({ state: "pending" });
  expect(rows.get(BOOKING)!.cancel!.by).not.toBe(first);
});

const earlierPair = () => {
  rows.put(booking({ cancel: { by: EARLIER, state: "pending" } }));
  rows.put(base(EARLIER, { purpose: "cancel", booking: BOOKING, status: "abandoned", abandonCancel: "confirmed" }));
};

it("a pair stored by an earlier version reads booked for the owner", async () => {
  earlierPair();
  expect((await card(BOOKING)).bookingState).toBe("booked");
});

it("a pair stored by an earlier version can be cancelled by its bot", async () => {
  earlierPair();
  expect(service.askPreview(cancelArgs("Cancel my table"), { botId: BOT, intent: "message-1" })).toMatchObject({ booking: BOOKING });
  expect(await service.place(cancelArgs("Cancel my table"), { botId: BOT })).toMatchObject({ ok: true });
});

it("a pair stored by an earlier version can be deleted by the owner", () => {
  earlierPair();
  expect(service.deleteCall(EARLIER)).toEqual({ ok: true });
  earlierPair();
  expect(service.deleteCall(BOOKING)).toEqual({ ok: true });
});

it("a booking whose cancellation call is not over yet stays taken", async () => {
  for (const abandonCancel of [undefined, "attempted", "failed"] as const) {
    rows.put(booking({ cancel: { by: EARLIER, state: "pending" } }));
    rows.put(base(EARLIER, { purpose: "cancel", booking: BOOKING, vendorId: abandonCancel ? "vendor-b" : "", status: "abandoned", abandonCancel }));
    expect((await card(BOOKING)).bookingState).toBe("cancelling");
    expect(await service.place(cancelArgs("Cancel my table"), { botId: BOT })).toEqual({ ok: false, error: "no_such_booking" });
  }
});

/** The first cancellation call reached the vendor, its answer was lost, the owner cancelled it, and it ran all the same. */
async function ranAnyway(analysis?: Record<string, unknown>) {
  rows.put(booking());
  loseAnswer = true; listed = false;
  await service.place(cancelArgs("Cancel my table"), { botId: BOT });
  const first = rows.get(BOOKING)!.cancel!.by;
  await owner("POST", `/${first}/cancel`);
  listed = true;
  const [call] = [...vendor.calls.values()];
  vendor.calls.set(call!.id, { ...call!, status: "ended", endedReason: "customer-ended-call", ...(analysis ? { analysis } : {}) });
  return { first, vendorId: call!.id };
}
const creates = () => vendor.requests.filter(r => r.method === "POST" && r.path === "/call").length;

it("a cancellation call that did its work leaves the booking cancelled, and no second one is placed", async () => {
  const { first } = await ranAnyway({ structuredData: { outcome: "done" } });
  await service.cancelForBot(BOT);
  expect(rows.get(BOOKING)!.cancel).toEqual({ by: first, state: "cancelled" });
  expect((await card(BOOKING)).bookingState).toBe("cancelled");
  const before = creates();
  expect(await service.place(cancelArgs("Cancel the table for Friday"), { botId: BOT })).toEqual({ ok: false, error: "no_such_booking" });
  expect(creates()).toBe(before);
});

it("a cancellation call that ended without a result yet keeps the booking taken until the result is in", async () => {
  const { first, vendorId } = await ranAnyway();
  await service.cancelForBot(BOT);
  expect((await card(BOOKING)).bookingState).toBe("cancelling");
  expect(await service.place(cancelArgs("Cancel the table for Friday"), { botId: BOT })).toEqual({ ok: false, error: "no_such_booking" });
  vendor.calls.set(vendorId, { ...vendor.calls.get(vendorId)!, analysis: { structuredData: { outcome: "not_done" } } });
  await service.refreshOwnerCalls();
  expect(rows.get(BOOKING)!.cancel).toEqual({ by: first, state: "free" });
  expect(await service.place(cancelArgs("Cancel the table for Friday"), { botId: BOT })).toMatchObject({ ok: true });
});

it("a pair stored by an earlier version is read at the vendor before a second cancellation call is paid for", async () => {
  earlierPair();
  vendor.calls.set("vendor-b", { id: "vendor-b", status: "ended", endedReason: "customer-ended-call", createdAt: new Date().toISOString(), analysis: { structuredData: { outcome: "done" } } });
  expect(await service.place(cancelArgs("Cancel my table"), { botId: BOT })).toEqual({ ok: false, error: "no_such_booking" });
  expect(creates()).toBe(0);
  expect((await card(BOOKING)).bookingState).toBe("cancelled");
});

it("a 404 is proof only on the account that made the call", async () => {
  const placed = await service.place({ to: "+12025550101", goal: "Ask about parking", when: new Date(Date.now() + 86_400_000).toISOString() }, { botId: BOT });
  const id = String(placed.ok && placed.value.call);
  // the owner removed the call and the assistant at the vendor, then saved another account's key
  vendor.calls.clear(); vendor.assistants.clear();
  setPhoneKeyFromShell({ key: "other-account", origin: PHONE_KEY_ORIGIN });
  expect((await service.stopForDeletion(BOT)).held).toMatchObject([{ id }]);
  setPhoneKeyFromShell({ key: "fixture", origin: PHONE_KEY_ORIGIN });
  expect((await service.stopForDeletion(BOT)).held).toEqual([]);
  expect(rows.get(id)!.status).toBe("cancelled");
});

it("a create that never left this computer made no call, so nothing is held for it", async () => {
  for (const code of ["ENOTFOUND", "ECONNREFUSED"]) {
    unsent = code;
    expect(await service.place({ to: "+12025550101", goal: `Ask about ${code}` }, { botId: BOT })).toEqual({ ok: false, error: "vendor_unreachable" });
    expect(rows.firstUncertain()).toBeUndefined();
  }
  // a connection that broke may have carried the create: the call may exist
  unsent = "ECONNRESET";
  await service.place({ to: "+12025550101", goal: "Ask about the garden" }, { botId: BOT });
  expect(rows.firstUncertain()?.goal).toBe("Ask about the garden");
});
