// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.9 phone tools S15: the phone job push hooks. A parked job pushes once to the chosen phone, a job that ends unleased withdraws it,
// and nothing of the job (action, say, arguments, result) rides on the push.
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vitest";
import { PushStore, initializeMobilePush } from "../mobile-push-store.ts";
import { PushOutbox } from "../mobile-push-outbox.ts";
import { pushDetail } from "../mobile-push-detail.ts";
import { deviceJobPush } from "./job-push.ts";
import { PARK_AFTER_MS, PhoneJobs, type PhoneJobInfo } from "./jobs.ts";
import { Store } from "../store.ts";
import { clearServiceQueueFixture, serviceQueueFixture } from "../testing/service-queue-fixture.ts";

const B1 = "3f6c1a52-8d1e-4b7a-9c2e-5a0d7e41b9f3";
const B2 = "a1b2c3d4-e5f6-4a1b-8c2d-9e0f1a2b3c4d";
const info: PhoneJobInfo = {
  operationId: "00000000-0000-4000-8000-000000000001", deviceId: "d2", eventRef: "e".repeat(64), capability: "calendar", action: "calendar.read",
  botId: "scout", say: "SECRET read your calendar for today", phoneName: "Sean's phone", threadId: "t1", expiresAt: 1_120_000,
};
function rig(over: { capable?: boolean } = {}) {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys=ON");
  initializeMobilePush(db);
  const store = new PushStore(db);
  store.putBinding({ bindingId: B1, deviceId: "d1", publisherToken: "murage_pt_1", createdAt: 1 });
  store.putBinding({ bindingId: B2, deviceId: "d2", publisherToken: "murage_pt_2", createdAt: 2 });
  const sender = { publish: vi.fn(async () => "accepted" as const) };
  const outbox = new PushOutbox({
    store, sender, now: () => 1_000_000,
    world: { visible: () => true, present: () => true, badge: () => 0, latestMessageId: () => undefined, stillPending: () => true, risk: () => "unrated", timeSensitive: () => false, actionable: () => false, deviceJobCapable: () => over.capable !== false },
  });
  const hooks = deviceJobPush({ bindingIdForDevice: (id) => store.bindingForDevice(id)?.bindingId ?? null, outbox });
  return { store, outbox, sender, hooks };
}

describe("deviceJobPush", () => {
  it("park queues one push for the chosen phone's binding only, expiring with the job", async () => {
    const t = rig();
    t.hooks.park(info);
    expect(t.store.latestForRequest(B1, info.operationId)).toBeNull();
    expect(t.store.latestForRequest(B2, info.operationId)).toMatchObject({ category: "device-job", state: "pending", expiresAt: info.expiresAt, threadId: "t1" });
    await t.outbox.flush();
    expect(t.sender.publish).toHaveBeenCalledTimes(1);
  });
  it("nothing of the job rides on the push: not the relay event, the stored row, or the detail text", async () => {
    const t = rig();
    t.hooks.park({ ...info, say: "ARGS-AND-RESULT-MARKER", action: "calendar.read" });
    await t.outbox.flush();
    const [, event] = t.sender.publish.mock.calls[0] as unknown as [unknown, unknown];
    const row = t.store.latestForRequest(B2, info.operationId);
    const detail = pushDetail(row!, { bot: () => ({ id: "scout", name: "Scout", threadId: "t1" }), message: () => { throw new Error("never read"); }, prefs: undefined, previewContent: true, deviceJob: () => ({ capability: "calendar" }) }, new Date());
    for (const text of [JSON.stringify(event), JSON.stringify(row), JSON.stringify(detail)]) expect(text).not.toMatch(/ARGS-AND-RESULT-MARKER|SECRET|calendar\.read|Sean's phone/);
    expect(detail.body).toBe("Scout wants to use your calendar. Open Murage to allow it.");
  });
  it.each([false, true])("the reference the push carries finds the waiting request, on that phone only, unknown at No limits %s", async unknown => {
    const t = rig();
    clearServiceQueueFixture("phone");
    const fixture = serviceQueueFixture(new Store(() => ({ instanceId: "fixture", model: "fixture" })));
    const timers: Array<{ ms: number; fn: () => void }> = [];
    let ids = 0;
    const jobs = new PhoneJobs({ marked: () => false,
      authorityFor: (thread, bot) => fixture.authorityFor(thread, bot, { level: unknown ? "unlimited" : "ask" }), noLimits: () => unknown, now: () => 1_000_000, push: t.hooks,
      setTimer: (ms, fn) => { timers.push({ ms, fn }); return () => {}; },
      ids: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`, leaseToken: () => "x".repeat(43),
    });
    fixture.queue(jobs.approvalQueue());
    const { operationId } = jobs.request({
      authority: { threadId: "t1", turnId: "u1", generation: "g1", origin: "desktop", botId: "scout", issuedAt: 0 }, deviceId: "d2", capability: "calendar", action: "calendar.read",
      args: { start: "2026-10-26T09:00:00Z", end: "2026-10-26T17:00:00Z" }, say: "read your calendar", provider: unknown ? { id: "unknown", name: "another AI service" } : { id: "claude", name: "Claude" },
    });
    timers.find((timer) => timer.ms === PARK_AFTER_MS)!.fn();
    await t.outbox.flush();
    const [, event] = t.sender.publish.mock.calls[0] as unknown as [unknown, { eventRef: string }];
    expect(jobs.byEventRef("d1", event.eventRef)).toEqual({ handled: true, reason: "unknown" });
    const answer = jobs.byEventRef("d2", event.eventRef);
    expect(answer).toMatchObject({ jobs: [{ operationId }] });
    expect(answer).not.toHaveProperty("jobs.0.permission");
    const detail = pushDetail(t.store.latestForRequest(B2, operationId)!, {
      bot: () => ({ id: "scout", name: "Scout", threadId: "t1" }), message: () => undefined, prefs: undefined,
      deviceJob: id => ({ capability: jobs.openCapability(id)! }),
    }, new Date());
    expect(detail.body).toBe("Scout wants to use your calendar. Open Murage to allow it.");
  });
  it("a phone slow to poll takes a request nobody has to press: an unsent notification is dropped, a sent one is replaced", async () => {
    for (const sentFirst of [false, true]) {
      const t = rig();
      clearServiceQueueFixture("phone");
      const store = new Store(() => ({ instanceId: "fixture", model: "fixture" }));
      const fixture = serviceQueueFixture(store);
      const timers: Array<{ ms: number; fn: () => void }> = [];
      let ids = 0;
      const jobs = new PhoneJobs({ marked: () => false, noLimits: () => true, runsWithoutCard: () => true,
        authorityFor: fixture.authorityFor, chatStore: () => store, now: () => 1_000_000, push: t.hooks,
        setTimer: (ms, fn) => { timers.push({ ms, fn }); return () => {}; },
        ids: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, "0")}`, leaseToken: () => "x".repeat(43),
      });
      fixture.queue(jobs.approvalQueue());
      const { operationId } = jobs.request({
        authority: { threadId: "t1", turnId: "u1", generation: "g1", origin: "desktop", botId: "scout", issuedAt: 0 }, deviceId: "d2", capability: "calendar", action: "calendar.read",
        args: { start: "2026-10-26T09:00:00Z", end: "2026-10-26T17:00:00Z" }, say: "read your calendar", provider: { id: "claude", name: "Claude" },
      });
      jobs.approvalQueue().answerNow(jobs.pendingApprovals()[0]!.approvalId, { behavior: "allow" });
      timers.find((timer) => timer.ms === PARK_AFTER_MS)!.fn();
      if (sentFirst) await t.outbox.flush();
      const [offer] = await jobs.poll("d2", new AbortController().signal);
      expect(offer!.permission).toBe("run");
      const held = jobs.lease("d2", operationId, offer!.offerId, () => true) as { leaseToken: string };
      expect(jobs.result("d2", operationId, { leaseToken: held.leaseToken, ok: true, result: { events: [], truncated: false } })).toBe(200);
      await t.outbox.flush();
      const sent = (t.sender.publish.mock.calls as unknown as Array<[unknown, { category: string }]>).map(([, event]) => event.category);
      expect(sent).toEqual(sentFirst ? ["device-job", "resolved"] : []);
    }
  });
  it("the replacement of a delivered push goes out at once, not at the next timed flush", async () => {
    const t = rig();
    t.hooks.park(info);
    await t.outbox.flush();
    t.hooks.withdraw(info);
    await vi.waitFor(() => expect(t.sender.publish).toHaveBeenCalledTimes(2));
    expect((t.sender.publish.mock.calls[1] as unknown as [unknown, { category: string }])[1].category).toBe("resolved");
  });
  it("a replacement made while another notification is still being sent goes out right after it", async () => {
    const t = rig();
    t.hooks.park(info);
    await t.outbox.flush();
    let finish!: () => void;
    t.sender.publish.mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve("accepted"); }));
    t.hooks.park({ ...info, operationId: "00000000-0000-4000-8000-000000000002", eventRef: "f".repeat(64) });
    const sending = t.outbox.flush();
    expect(t.sender.publish).toHaveBeenCalledTimes(2);
    t.hooks.withdraw(info);
    // The withdrawal has asked for its own sending by now, and the other one is still going on.
    await new Promise((resolve) => setImmediate(resolve));
    expect(t.sender.publish).toHaveBeenCalledTimes(2);
    finish();
    expect(await sending).toEqual({ attempted: 2 });
    expect((t.sender.publish.mock.calls as unknown as Array<[unknown, { category: string }]>).map(([, event]) => event.category)).toEqual(["device-job", "device-job", "resolved"]);
    // Nothing is left over, and nothing goes out twice.
    expect(await t.outbox.flush()).toEqual({ attempted: 0 });
  });
  it("two requests cancelled together: the one never sent stays unsent", async () => {
    const t = rig();
    const second = { ...info, operationId: "00000000-0000-4000-8000-000000000002", eventRef: "f".repeat(64) };
    t.hooks.park(info);
    await t.outbox.flush();
    t.hooks.park(second);
    t.hooks.withdraw(info); t.hooks.withdraw(second);
    await vi.waitFor(() => expect(t.sender.publish).toHaveBeenCalledTimes(2));
    await t.outbox.flush();
    expect((t.sender.publish.mock.calls as unknown as Array<[unknown, { category: string }]>).map(([, event]) => event.category)).toEqual(["device-job", "resolved"]);
  });
  it("park for a phone with no binding, or one that cannot run jobs, queues nothing and does not throw", () => {
    const t = rig();
    expect(() => t.hooks.park({ ...info, deviceId: "unknown" })).not.toThrow();
    const u = rig({ capable: false });
    u.hooks.park(info);
    expect(u.store.latestForRequest(B2, info.operationId)).toBeNull();
  });
  it("withdraw drops an unsent push, and replaces a delivered one", async () => {
    const t = rig();
    t.hooks.park(info);
    t.hooks.withdraw(info);
    expect(t.store.latestForRequest(B2, info.operationId)!.state).toBe("dropped");
    const u = rig();
    u.hooks.park(info);
    await u.outbox.flush();
    u.hooks.withdraw(info);
    expect(u.store.latestForRequest(B2, info.operationId)).toMatchObject({ category: "resolved", resolvedBy: "elsewhere" });
  });
});
