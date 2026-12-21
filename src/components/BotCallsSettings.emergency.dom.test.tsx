// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Sean 12-09 audit H24: Bot settings > Calls offers each Tier A rule's Emergency switch, it saves, and decide() honours it.
// The real BotCallsSettings mounts; its api() goes to the real handleCallsRoute on a real database and calls runtime, so
// the switch, the PUT body, the stored column and the ring in quiet hours all come from production code.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DatabaseSync } from "node:sqlite";
import { initializeMessageTables } from "../../server/message-tables.ts";
import { initializeMobilePush } from "../../server/mobile-push-store.ts";
import { initializeBotCalls, insertCallRule, listCallRules, setBotCallsEnabled } from "../../server/bot-calls-schema.ts";
import { admitIntent, getIntent } from "../../server/bot-calls-machine.ts";
import { createBotCallsRuntime, type CallOutbox } from "../../server/bot-calls-runtime.ts";
import { createCallTickets, handleCallsRoute, type CallsRouteDeps } from "../../server/bot-calls-routes.ts";

const mocks = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/state/store", () => ({ api: mocks.api }));
import { BotCallsSettings } from "./BotCallsSettings";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const T0 = 1_800_000_000_000;
const dbs: DatabaseSync[] = [];
let root: Root | null = null;
afterEach(() => { act(() => root?.unmount()); root = null; document.body.innerHTML = ""; for (const db of dbs.splice(0)) db.close(); mocks.api.mockReset(); });

function setup() {
  const db = new DatabaseSync(":memory:"); dbs.push(db);
  initializeMessageTables(db); initializeMobilePush(db); initializeBotCalls(db);
  setBotCallsEnabled(db, "scout", true);
  const outbox: CallOutbox = { ringCall: () => 1, noteCall: () => 1, resolveCall: () => 1, dropCallNotes: () => 0, sendNow: async () => ({ attempted: 0 }) };
  // quiet hours all the time: only an Emergency rule rings
  const runtime = createBotCallsRuntime({
    db: () => db, outbox, card: () => {},
    world: { quietHours: () => true, voiceReady: () => true, ringingDevice: () => true, factValid: () => true, calendar: async () => "free" },
    hint: () => {}, threadRunning: () => false, senderOf: () => null, turnEndedAt: () => null, startOutbox: () => {}, now: () => T0,
  });
  runtime.boot();
  const puts: unknown[] = [];
  const deps: CallsRouteDeps = {
    db: () => db, runtime, tickets: createCallTickets(), caller: () => "desktop", visible: () => true,
    bot: (id) => id === "scout" || id === "nova" ? { id, name: id, threadId: "t1" } : null, opener: () => "Hi", quietHours: () => null, voiceReady: () => true,
    setRingsForCalls: () => true, readBody: async () => ({}), now: () => T0,
  };
  mocks.api.mockImplementation(async (path: string, init?: { method?: string; body?: string }) => {
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(init.body) : {};
    if (method === "PUT") puts.push(body);
    const reply = await handleCallsRoute(method, path, new URL(`http://x${path}`), { ...deps, readBody: async () => body });
    if (!reply || reply.status !== 200) throw Object.assign(new Error("http"), { status: reply?.status ?? 404, body: reply?.body });
    return reply.body;
  });
  const watch = insertCallRule(db, { kind: "watch", params: { watchId: "w" }, how: "ring", botId: "scout", label: "Front door" }, T0);
  insertCallRule(db, { kind: "needs_owner_now", params: {}, how: "text_first", waitMin: 10, botId: "scout" }, T0);
  // a spent one-time "Call me when this finishes" mark: Tier A, but not a standing rule, so it gets no switch
  insertCallRule(db, { kind: "turn_end", params: { threadId: "t1", turnId: "turn-1" }, how: "ring", botId: "scout" }, T0);
  const other = insertCallRule(db, { kind: "watch", params: { watchId: "w2" }, how: "ring", botId: "nova" }, T0);
  let n = 0;
  const ring = async (ruleId: string) => {
    const id = admitIntent(db, { botId: "scout", ruleId, threadId: "t1", factKind: "watch.changed", factKey: `k${n++}`, factAt: T0 }, T0)!;
    runtime.admitted(id);
    await new Promise((r) => setTimeout(r, 30));
    const i = getIntent(db, id)!;
    return i.state === "done" ? i.outcome : i.state;
  };
  return { db, runtime, deps, puts, watch, other, ring };
}
const flush = async () => { for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 0)); }); };

describe("H24: a Tier A rule's Emergency switch in Bot settings > Calls", () => {
  it("is offered, saves { emergency } for that rule only, and the rule then rings in quiet hours", async () => {
    const t = setup();
    expect(await t.ring(t.watch)).toBe("texted"); // control: not Emergency, quiet hours keep it a message
    const host = document.body.appendChild(document.createElement("div"));
    root = createRoot(host);
    act(() => root!.render(createElement(BotCallsSettings, { botId: "scout", botName: "Scout" })));
    await flush();
    const sw = host.querySelector<HTMLButtonElement>('button[role="switch"][aria-label="Emergency: Front door can ring during quiet hours and busy time"]');
    expect(sw?.getAttribute("aria-checked")).toBe("false");
    expect(host.querySelectorAll('button[role="switch"][aria-label^="Emergency: "]').length).toBe(1);
    await act(async () => { sw!.click(); });
    await flush();
    expect(t.puts).toEqual([{ emergency: { ruleId: t.watch, on: true } }]);
    expect(listCallRules(t.db, "scout").map((r) => [r.kind, r.emergency])).toEqual([["watch", true], ["needs_owner_now", false], ["turn_end", false]]);
    expect(host.querySelector('button[role="switch"][aria-label^="Emergency: Front door"]')?.getAttribute("aria-checked")).toBe("true");
    expect(await t.ring(t.watch)).toBe("ringing");
    t.runtime.stop();
  });
  it("the route: turning it off writes 0; a Tier B rule or another bot's rule is refused and nothing is written", async () => {
    const t = setup();
    // a throw out of the route is not a refusal: it is read as a server error (500), never as the 400 the owner is owed
    const call = (body: unknown, bot = "scout") => handleCallsRoute("PUT", `/api/bots/${bot}/calls/rules`, new URL(`http://x/api/bots/${bot}/calls/rules`), { ...t.deps, readBody: async () => body })
      .catch(() => ({ status: 500 }));
    expect(await call({ emergency: { ruleId: t.watch, on: true } })).toMatchObject({ status: 200 });
    expect(await t.ring(t.watch)).toBe("ringing");
    expect(await call({ emergency: { ruleId: t.watch, on: false } })).toMatchObject({ status: 200 });
    expect(listCallRules(t.db, "scout").find((r) => r.id === t.watch)?.emergency).toBe(false);
    const tierB = listCallRules(t.db, "scout").find((r) => r.kind === "needs_owner_now")!.id;
    expect(await call({ emergency: { ruleId: tierB, on: true } })).toMatchObject({ status: 400 });
    expect(await call({ emergency: { ruleId: t.watch, on: "yes" } })).toMatchObject({ status: 400 });
    expect(await call({ emergency: { ruleId: t.other, on: true } })).toMatchObject({ status: 400 });
    expect(await call({ emergency: { ruleId: t.watch, on: true }, neededNow: true })).toMatchObject({ status: 400 });
    expect(listCallRules(t.db, "scout").map((r) => r.emergency)).toEqual([false, false, false]);
    expect(listCallRules(t.db, "nova").map((r) => r.emergency)).toEqual([false]);
    t.runtime.stop();
  });
});
