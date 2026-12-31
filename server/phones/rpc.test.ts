// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { DatabaseSync } from "node:sqlite";
import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import type { InternalCapability } from "../internal-capabilities.ts";
import { PhoneAuthorities } from "./authority.ts";
import { PhoneRegistry, initializePhones } from "./registry.ts";
import { PHONE_COPY } from "./copy.ts";
import { offeredPhoneTools, phoneRpc, type PhoneRpcDeps } from "./rpc.ts";
import type { PhoneApps } from "../../shared/phone-apps.ts";
import type { PhoneToolName } from "../../shared/phone-jobs-contract.ts";

const fx = JSON.parse(readFileSync(new URL("../../apps/mobile/contract/phone-jobs.json", import.meta.url), "utf8"));
const DEVICE = "11111111-1111-4111-8111-111111111111";
const claim = (over: Partial<InternalCapability> = {}): InternalCapability => {
  const made: InternalCapability = { botId: "bot", threadId: "thread", generation: "gen", depth: 0, kind: "device", skillAuthoring: false, expiresAt: Date.now() + 60000, ...over };
  return Object.freeze(made);
};

interface Rig { privateChat: { value: boolean }; lines: string[]; deps: PhoneRpcDeps; marks: string[]; order: string[]; request: ReturnType<typeof vi.fn>; authorities: PhoneAuthorities; registry: PhoneRegistry; facts: { value: any }; grant: { value: PhoneApps } }
function rig(options: { grant?: PhoneApps; report?: Record<string, unknown>; outcome?: any } = {}): Rig {
  const db = new DatabaseSync(":memory:");
  initializePhones(db);
  const registry = new PhoneRegistry(db, () => 1000);
  expect(registry.put(DEVICE, { ...fx.registration.valid, capabilities: options.report ?? fx.registration.valid.capabilities }).ok).toBe(true);
  const authorities = new PhoneAuthorities();
  authorities.mint({ threadId: "thread", turnId: "turn", generation: "gen", origin: "desktop", botId: "bot" });
  const marks: string[] = []; const order: string[] = [];
  const request = vi.fn((input: any) => { order.push("request"); return { operationId: "op", outcome: Promise.resolve(options.outcome ?? { kind: "done", result: { events: [], truncated: false }, phoneName: input.phoneName }) }; });
  const facts = { value: { origin: "desktop" } as any };
  const grant = { value: options.grant ?? ({ calendar: "read" } as PhoneApps) };
  const privateChat = { value: true }, lines: string[] = [];
  const deps: PhoneRpcDeps = {
    privateChat: () => privateChat.value, ownerLine: (threadId, text) => { lines.push(`${threadId}: ${text}`); },
    authorities, registry, copy: PHONE_COPY,
    dispatchFacts: () => facts.value, grant: () => grant.value, jobs: { request } as any,
    markThread: (id) => { marks.push(id); order.push("mark"); },
    identity: () => ({ botName: "Ember", workspace: "Home", provider: { id: "anthropic", name: "Anthropic" } }),
  };
  return { privateChat, lines, deps, marks, order, request, authorities, registry, facts, grant };
}
const READ = { tool: "phone_calendar_read" as const, args: { start: "2026-10-01T09:00:00Z", end: "2026-10-02T09:00:00Z" } };

describe("phoneRpc", () => {
  it.each([true, false])("marks the thread and asks on the device with real names, phone origin %s", async phone => {
    const r = rig();
    r.deps.askingDevice = () => phone ? DEVICE : undefined;
    const out = await phoneRpc(claim(), READ, r.deps);
    expect(out.ok).toBe(true);
    expect(r.order).toEqual(["mark", "request"]);
    expect(r.marks).toEqual(["thread"]);
    const input = r.request.mock.calls[0][0];
    expect(input).not.toHaveProperty("askInChat");
    expect(input).toMatchObject({ deviceId: DEVICE, capability: "calendar", action: "calendar.read", phoneName: fx.registration.valid.name, botName: "Ember", workspace: "Home", provider: { id: "anthropic", name: "Anthropic" } });
    expect(input.authority).toMatchObject({ generation: "gen", threadId: "thread", botId: "bot" });
  });

  it.each(["phone_timer_set", "phone_alarm_set"] as const)("explains Android Clock for %s and keeps the raw result", async tool => {
    for (const android of [true, false]) {
      const result = { outcome: android ? "clock_app_opened" : "set" };
      const r = rig({ grant: { alarms: "set" }, outcome: { kind: "done", result, phoneName: "Phone" } });
      if (android) expect(r.registry.put(DEVICE, { ...fx.registration.valid, platform: "android" }).ok).toBe(true);
      const out = await phoneRpc(claim(), { tool, args: tool === "phone_timer_set" ? { seconds: 60 } : { hour: 7, minute: 5 } }, r.deps);
      expect(JSON.parse(out.text)).toEqual({ result, ...(android ? { note: "The Clock app opened with the request. Ask the owner to check whether the timer or alarm is there. Do not say it was set." } : {}), phone: "Phone" });
    }
  });
  it("puts the phone name last in the bot's result (plan 4.4)", async () => {
    const out = await phoneRpc(claim(), READ, rig().deps);
    expect(out.ok).toBe(true);
    const keys = Object.keys(JSON.parse(out.text));
    expect(keys[keys.length - 1]).toBe("phone");
    expect(keys[0]).toBe("result");
  });

  it("refuses a stale generation, an authority of another thread or bot, and a revoked authority; no mark, no job", async () => {
    const stale = rig();
    expect(await phoneRpc(claim({ generation: "old" }), READ, stale.deps)).toMatchObject({ ok: false, code: "refused" });
    const otherThread = rig();
    expect(await phoneRpc(claim({ threadId: "elsewhere" }), READ, otherThread.deps)).toMatchObject({ ok: false, code: "refused" });
    const otherBot = rig();
    expect(await phoneRpc(claim({ botId: "other" }), READ, otherBot.deps)).toMatchObject({ ok: false, code: "refused" });
    const revoked = rig();
    revoked.authorities.revokeGeneration("gen");
    expect(await phoneRpc(claim(), READ, revoked.deps)).toMatchObject({ ok: false, code: "refused" });
    for (const r of [stale, otherThread, otherBot, revoked]) { expect(r.marks).toEqual([]); expect(r.request).not.toHaveBeenCalled(); }
  });

  it("refuses when the dispatch has an automation source, unproven origin, no facts, or a malformed origin", async () => {
    for (const facts of [{ automationSource: { kind: "webhook" }, origin: "desktop" }, { origin: "unproven" }, null, {}, { origin: "other" }]) {
      const r = rig(); r.facts.value = facts;
      expect(await phoneRpc(claim(), READ, r.deps), JSON.stringify(facts)).toMatchObject({ ok: false, code: "refused" });
      expect(r.marks).toEqual([]); expect(r.request).not.toHaveBeenCalled();
    }
    const companion = rig(); companion.facts.value = { origin: "companion" };
    expect((await phoneRpc(claim(), READ, companion.deps)).ok).toBe(true);
  });

  it("refuses a tool outside the grant and a tool outside the phone's report", async () => {
    const noGrant = rig({ grant: {} });
    expect(await phoneRpc(claim(), READ, noGrant.deps)).toMatchObject({ ok: false, code: "refused" });
    const readOnly = rig({ grant: { calendar: "read" } });
    expect(await phoneRpc(claim(), { tool: "phone_calendar_add", args: { title: "x", start: "2026-10-01T09:00:00Z", end: "2026-10-01T10:00:00Z" } }, readOnly.deps)).toMatchObject({ ok: false, code: "refused" });
    const notReported = rig({ grant: { calendar: "read", alarms: "set" }, report: { calendar: "full" } });
    expect(await phoneRpc(claim(), { tool: "phone_alarm_set", args: { hour: 7, minute: 0 } }, notReported.deps)).toMatchObject({ ok: false, code: "refused" });
    const writeOnly = rig({ grant: { calendar: "change" }, report: { calendar: "write-only" } });
    expect(await phoneRpc(claim(), READ, writeOnly.deps)).toMatchObject({ ok: false, code: "refused" });
    expect(await phoneRpc(claim(), { tool: "phone_nonsense" as never, args: {} }, rig().deps)).toMatchObject({ ok: false, code: "refused" });
    for (const r of [noGrant, readOnly, notReported, writeOnly]) { expect(r.marks).toEqual([]); expect(r.request).not.toHaveBeenCalled(); }
  });

  it("refuses a precise location ask when the grant or the report only allows approximate", async () => {
    const grantLow = rig({ grant: { location: "approximate" } });
    expect(await phoneRpc(claim(), { tool: "phone_location_get", args: { precision: "precise" } }, grantLow.deps)).toMatchObject({ ok: false, code: "refused" });
    const reportLow = rig({ grant: { location: "precise" }, report: { location: "approximate" } });
    expect(await phoneRpc(claim(), { tool: "phone_location_get", args: { precision: "precise" } }, reportLow.deps)).toMatchObject({ ok: false, code: "refused" });
    expect(grantLow.request).not.toHaveBeenCalled(); expect(reportLow.request).not.toHaveBeenCalled();
    const fine = rig({ grant: { location: "precise" } });
    expect((await phoneRpc(claim(), { tool: "phone_location_get", args: { precision: "precise" } }, fine.deps)).ok).toBe(true);
    expect((await phoneRpc(claim(), { tool: "phone_location_get", args: { precision: "approximate" } }, grantLow.deps)).ok).toBe(true);
  });

  it.each<[string, PhoneToolName, unknown, string]>([
    ["wrong type", READ.tool, { ...READ.args, limit: "17" }, "limit"],
    ["missing end", READ.tool, { start: READ.args.start }, "end"],
    ["missing both times", READ.tool, {}, "start, end"],
    ["two invalid times", READ.tool, { start: "tomorrow", end: "later" }, "start, end"],
    ["extra field", READ.tool, { ...READ.args, extra: 1 }, "unknown field"],
    ["missing and unknown fields", READ.tool, { start: READ.args.start, finish: READ.args.end }, "end, unknown field"],
    ["private key and another tool's field", READ.tool, { ...READ.args, "private appointment": 1, title: "lunch" }, "unknown field"],
    ["invalid recipients", "phone_text_compose", { to: ["one", null, 2], body: "private message" }, "to"],
    ["private values", "phone_text_compose", { to: ["private recipient"], body: { draft: "private draft" } }, "body"],
    ["reversed range", READ.tool, { start: READ.args.end, end: READ.args.start }, ""],
    ["null arguments", READ.tool, null, ""],
    ["text arguments", READ.tool, "text", ""],
  ])("returns and logs only the invalid fields without starting a job for %s", async (_case, tool, args, fields) => {
    const r = rig({ grant: { calendar: "read", messages: "compose" } });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const out = await phoneRpc(claim(), { tool, args }, r.deps);
      const suffix = fields ? ` (${fields})` : "";
      expect({ out, warnings: warn.mock.calls }).toEqual({
        out: { ok: false, code: "invalid_args", text: PHONE_COPY.invalidArgs + suffix },
        warnings: [[`[phone] call refused: invalid_args${suffix}`]],
      });
      expect(r.lines).toEqual([]);
      expect(r.marks).toEqual([]); expect(r.request).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("marks the thread before the job even when the job fails, and carries the failure line", async () => {
    const r = rig({ outcome: { kind: "did_not_run", line: "The phone did not allow it; nothing ran." } });
    const out = await phoneRpc(claim(), READ, r.deps);
    expect(out).toMatchObject({ ok: false, text: "The phone did not allow it; nothing ran." });
    expect(r.order).toEqual(["mark", "request"]);
    const declined = rig({ outcome: { kind: "declined", line: "Not allowed on the phone this time." } });
    expect(await phoneRpc(claim(), READ, declined.deps)).toMatchObject({ ok: false, code: "declined" });
    const maybe = rig({ outcome: { kind: "may_have_run", line: "May have run on the phone; read it back before repeating." } });
    expect(await phoneRpc(claim(), READ, maybe.deps)).toMatchObject({ ok: false });
  });

  it("fails closed when a dependency throws", async () => {
    const r = rig();
    r.deps.grant = () => { throw new Error("boom"); };
    expect(await phoneRpc(claim(), READ, r.deps)).toMatchObject({ ok: false, code: "refused" });
    expect(r.request).not.toHaveBeenCalled();
  });

  it("offeredPhoneTools is the grant intersected with a registered phone, in catalog order", () => {
    const r = rig({ grant: { calendar: "read", contacts: "read" } });
    expect(offeredPhoneTools(r.grant.value, r.registry)).toEqual(["phone_calendar_read", "phone_calendar_find_free_time", "phone_contacts_search", "phone_contacts_get"]);
    expect(offeredPhoneTools({}, r.registry)).toEqual([]);
    const empty = rig({ grant: { calendar: "read" } });
    empty.registry.remove(DEVICE);
    expect(offeredPhoneTools({ calendar: "read" }, empty.registry)).toEqual([]);
  });
});

describe("only the owner's private chat, and one line when nobody answered (PHONESHARED rows 12, 18, 19)", () => {
  it("a chat that is not private is refused with no mark and no job, at the start and right before the job", async () => {
    const r = rig(); r.privateChat.value = false;
    expect(await phoneRpc(claim(), READ, r.deps)).toMatchObject({ ok: false, code: "refused" });
    expect(r.marks).toEqual([]);
    const late = rig(); const mark = late.deps.markThread;
    late.deps.markThread = (id) => { mark(id); late.privateChat.value = false; };
    expect(await phoneRpc(claim(), READ, late.deps)).toMatchObject({ ok: false, code: "refused" });
    const broken = rig(); broken.deps.privateChat = () => { throw new Error("unreadable"); };
    expect(await phoneRpc(claim(), READ, broken.deps)).toMatchObject({ ok: false, code: "refused" });
    for (const x of [r, late, broken]) expect(x.request).not.toHaveBeenCalled();
  });
  it.each<[string, (r: Rig) => void]>([
    ["the turn's authority ended", (r) => r.authorities.revokeGeneration("gen")],
    ["a newer turn took the chat", (r) => { r.authorities.mint({ threadId: "thread", turnId: "next", generation: "next", origin: "desktop", botId: "bot" }); }],
    ["the chat is no longer private", (r) => { r.privateChat.value = false; }],
  ])("an answer that comes back after %s is dropped: the bot hears it may have run", async (_name, change) => {
    const r = rig();
    r.deps.jobs = { request: () => ({ operationId: "op", outcome: Promise.resolve().then(() => { change(r); return { kind: "done", result: { events: ["SECRET"] }, phoneName: "Phone" }; }) }) } as any;
    const out = await phoneRpc(claim(), READ, r.deps);
    expect(out).toEqual({ ok: false, code: "timeout", text: PHONE_COPY.mayHaveRun });
  });
  it("the call posts a timeout line only before the phone takes the request", async () => {
    const lineFor = async (outcome: unknown, change?: (r: Rig) => void) => { const r = rig({ outcome }); if (change) { r.deps.jobs = { request: () => ({ operationId: "op", outcome: Promise.resolve().then(() => { change(r); return outcome; }) }) } as any; } await phoneRpc(claim(), READ, r.deps); return r.lines; };
    expect(await lineFor({ kind: "did_not_run", line: "x", reason: "timeout" })).toEqual(["thread: Your phone didn't answer in time, so nothing was done. Ask again with Murage open on your phone."]);
    expect(await lineFor({ kind: "may_have_run", line: "x", reason: "timeout" })).toEqual([]);
    for (const outcome of [{ kind: "declined", line: "x" }, { kind: "did_not_run", line: "x" }, { kind: "may_have_run", line: "x" }, undefined]) expect(await lineFor(outcome)).toEqual([]);
    expect(await lineFor({ kind: "did_not_run", line: "x", reason: "timeout" }, (r) => { r.privateChat.value = false; })).toEqual([]);
  });
});
