// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The caller runs on a model OpenAI still serves, also for an owner who never opens the phone settings again (the real start is in
// admission.test.ts), and bringing it up to date never undoes what the owner saved.
import { expect, it } from "vitest";
import { MemoryCallStore } from "./memory-store.ts";
import { PHONE_KEY_ORIGIN, setPhoneKeyFromShell } from "./phone-secrets.ts";
import { PhoneCallService } from "./service.ts";
import { RevisionStore, defaultSettings, type RevisionState } from "./settings.ts";
import { startFakeVapi } from "./testing/fake-vapi-server.ts";
import { VapiAdapter } from "./vapi-adapter.ts";

const RECORDS = { ...defaultSettings("number-1", "Sam"), recordAudio: true }, QUIET = { ...RECORDS, recordAudio: false };
/** `template` 1: saved by 1.0.26. Undefined: saved by 1.0.20, before the call conduct rules. */
const saved = (template: number | undefined, pending = false): RevisionState => ({ next: pending ? 3 : 2, active: 1, revisions: [
  { number: 1, settings: RECORDS, assistantId: "assistant-old", template, state: "active" }, ...(pending ? [{ number: 2, settings: QUIET, template, state: "pending" as const }] : [])] });
async function caller(state: RevisionState, options: Parameters<typeof startFakeVapi>[0] = {}) {
  const vendor = await startFakeVapi(options);
  setPhoneKeyFromShell({ key: "fixture", origin: PHONE_KEY_ORIGIN });
  vendor.assistants.set("assistant-old", { model: { model: "gpt-4o" }, artifactPlan: { recordingEnabled: true } });
  const revisions = new RevisionStore(state);
  const service = new PhoneCallService(new VapiAdapter(vendor.fetchImpl), revisions, () => "en", () => {}, new MemoryCallStore());
  const calledWith = async () => {
    expect((await service.place({ to: "+12025550101", goal: "Ask about opening hours" })).ok).toBe(true);
    const body = [...vendor.requests].reverse().find(request => request.method === "POST" && request.path === "/call")!.body!;
    return { id: body.assistantId, assistant: vendor.assistants.get(String(body.assistantId)) as { model: { model: string } }, records: (body.assistantOverrides as { artifactPlan: { recordingEnabled: boolean } }).artifactPlan.recordingEnabled };
  };
  return { vendor, revisions, service, calledWith };
}

it("a caller saved by 1.0.26 keeps its assistant and its settings; only the model changes, once", async () => {
  const f = await caller(saved(1));
  try {
    await f.service.upgradeTemplate();
    await f.service.upgradeTemplate();
    const call = await f.calledWith();
    expect(call).toMatchObject({ id: "assistant-old", assistant: { model: { model: "gpt-6-luna" } }, records: true });
    expect(f.vendor.requests.filter(request => request.path.startsWith("/assistant")).map(request => request.method)).toEqual(["PATCH"]);
    expect(f.service.activeSettings()).toEqual({ revision: 1, settings: RECORDS });
  } finally { await f.vendor.close(); }
});

it("while the change cannot be made, calls go on with the old model, and the next call tries again", async () => {
  let offline = true;
  const f = await caller(saved(1), { beforeBody: ({ method }) => offline && method === "PATCH" ? 503 : undefined });
  try {
    await f.service.upgradeTemplate();
    expect((await f.calledWith()).id).toBe("assistant-old");
    expect(f.service.upgradeError()).toBeNull();
    offline = false;
    expect((await f.service.place({ to: "+12025550102", goal: "Ask about parking" })).ok).toBe(true);
    await expect.poll(() => (f.vendor.assistants.get("assistant-old") as { model: { model: string } }).model.model).toBe("gpt-6-luna");
  } finally { await f.vendor.close(); }
});

it("the first call after a start without a connection waits for the new model", async () => {
  let offline = true, changed = false;
  const f = await caller(saved(1), {
    beforeBody: ({ method }) => offline && method === "PATCH" ? 503 : undefined,
    beforeReply: ({ method }) => method === "PATCH" ? new Promise<void>(resolve => setTimeout(() => { changed = true; resolve(); }, 200)) : undefined,
  });
  try {
    await f.service.upgradeTemplate();
    offline = false; changed = false;
    expect((await f.calledWith()).id).toBe("assistant-old");
    expect(changed).toBe(true);
    expect(f.vendor.requests.filter(request => request.method === "PATCH" || request.path === "/call" && request.method === "POST").map(request => request.method)).toEqual(["PATCH", "PATCH", "POST"]);
  } finally { await f.vendor.close(); }
});

it("a vendor that does not answer the model change holds a call back only briefly", async () => {
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  const f = await caller(saved(1), { beforeReply: ({ method }) => method === "PATCH" ? held : undefined });
  try {
    expect((await f.calledWith()).id).toBe("assistant-old");
  } finally { release(); await f.vendor.close(); }
});

it("two calls asked for while the model change is under way are still never both sent before the first is known", async () => {
  let offline = true;
  const f = await caller(saved(1), {
    beforeBody: ({ method }) => offline && method === "PATCH" ? 503 : undefined,
    beforeReply: ({ method, path }) => method === "PATCH" || method === "POST" && path === "/call" ? new Promise<void>(resolve => setTimeout(resolve, 100)) : undefined,
  });
  try {
    await f.service.upgradeTemplate();
    offline = false;
    const both = await Promise.all(["+12025550101", "+12025550102"].map(to => f.service.place({ to, goal: "Ask about opening hours" })));
    expect(both.map(result => result.ok).sort()).toEqual([false, true]);
    expect(f.vendor.requests.filter(request => request.method === "POST" && request.path === "/call")).toHaveLength(1);
  } finally { await f.vendor.close(); }
});

it("the owner's call list never waits for the model change of a vendor that does not answer", async () => {
  let release = () => {}, asked = 0;
  const held = new Promise<void>(resolve => { release = resolve; });
  const f = await caller(saved(1), { beforeReply: ({ method }) => method === "PATCH" ? (asked++, held) : undefined });
  try {
    const shown = f.service.refreshOwnerCalls().then(() => "shown");
    await expect.poll(() => asked).toBe(1);
    expect(await Promise.race([shown, new Promise(resolve => setTimeout(() => resolve("still waiting"), 3_000))])).toBe("shown");
  } finally { release(); await f.vendor.close(); }
});

it.each([1, undefined])("recording the owner has just switched off stays off when the caller is brought up to date meanwhile (template %s)", async template => {
  let release = () => {};
  const held = new Promise<void>(resolve => { release = resolve; });
  let saves = 0;
  const f = await caller(saved(template), { beforeReply: ({ method, path }) => method === "POST" && path === "/assistant" && ++saves === 1 ? held : undefined });
  try {
    const owner = f.service.saveSettings(QUIET);
    await expect.poll(() => saves).toBe(1);
    await f.service.upgradeTemplate();
    release();
    await owner;
    expect(f.service.activeSettings()?.settings).toEqual(QUIET);
    expect((await f.calledWith()).records).toBe(false);
  } finally { release(); await f.vendor.close(); }
});

it.each([1, undefined])("a save cut off by a restart is never replaced by the older settings (template %s)", async template => {
  const f = await caller(saved(template, true));
  try {
    await f.service.upgradeTemplate();
    for (const { body } of f.vendor.requests.filter(request => request.method === "POST")) expect(body).toMatchObject({ artifactPlan: { recordingEnabled: false } });
    if (template === undefined) expect((await f.calledWith()).records).toBe(false);
    else expect(await f.service.place({ to: "+12025550101", goal: "Ask about opening hours" })).toEqual({ ok: false, error: "settings_pending" }); // as in 1.0.26: never the settings the owner replaced
  } finally { await f.vendor.close(); }
});
