// SPDX-License-Identifier: AGPL-3.0-or-later
// 7A-DF D2 server side (design-1023-7a-df-r3 W2-3 server row, W2-4, W2-7). Owners: the 1.0.23 7A-DF builder owns producer (claude.ts steer.unread)
// and consumer (index.ts onSteerUnread + the line write). The real onSteerUnread from index.ts runs through the wiring fixture.
import { expect, it } from "vitest";
import { wiring } from "./decision-wiring/fixture.ts";
import { PendingUnreadSteers, steerLineById } from "./steer-confirmation.ts";

function harness(lines: any[]) {
  const patches: Array<{ threadId: string; id: string; patch: any }> = [];
  const pendingUnreadSteers = new PendingUnreadSteers();
  const store = {
    scanNewest: (threadId: string, visit: (m: any) => boolean) => { for (const m of [...lines].reverse()) if (m.threadId === threadId && visit(m)) return true; return false; },
    patchMessage: (threadId: string, id: string, patch: any) => { patches.push({ threadId, id, patch }); return true; },
  };
  const fn = wiring(["onSteerUnread"], { store, pendingUnreadSteers, steerLineById, shouldIgnoreProviderEvent: () => false });
  return { fn, patches, pendingUnreadSteers };
}
const line = (id: string, threadId: string, steerId: string, extra: Record<string, unknown> = {}) => ({ id, threadId, role: "user", steered: true, steerId, ...extra });
const unread = (threadId: string, ...ids: string[]) => ({ type: "steer.unread", threadId, interjectionIds: ids });

it("W2-4 steer.unread patches the named line only, not an older steered line, and an id from another thread patches nothing", () => {
  const h = harness([line("L1", "T", "s1"), line("L2", "T", "s2")]);
  h.fn.onSteerUnread(unread("T", "s2"));
  expect(h.patches).toEqual([{ threadId: "T", id: "L2", patch: { steerUnread: true } }]);
  const older = harness([line("L1", "T", "s1"), line("L2", "T", "s2")]);
  older.fn.onSteerUnread(unread("T", "s1"));
  expect(older.patches).toEqual([{ threadId: "T", id: "L1", patch: { steerUnread: true } }]); // @T:W2-4-older
  const other = harness([line("L1", "T", "s1")]);
  other.fn.onSteerUnread(unread("T2", "s1"));
  expect(other.patches).toEqual([]);
});

it("W2-3 (server) the unread patch marks the line delivered, never touching its send state, and also a confirmed (delivered) steered line", () => {
  const h = harness([line("L1", "T", "s1", { steerUnconfirmed: false })]);
  h.fn.onSteerUnread(unread("T", "s1"));
  expect(h.patches).toHaveLength(1);
  expect(Object.keys(h.patches[0].patch)).toEqual(["steerUnread"]);
});

it("W2-7 (unit half; the line write itself is witnessed on the real route in steer-unread-7a-e2e.test.ts) an id with no line yet waits in the pending set; another thread's id is never applied", () => {
  const h = harness([]);
  h.fn.onSteerUnread(unread("T", "s9"));
  expect(h.patches).toEqual([]);
  expect(h.pendingUnreadSteers.take("T2", "s9")).toBe(false);
  expect(h.pendingUnreadSteers.take("T", "s9")).toBe(true); // @T:W2-7-take
  expect(h.pendingUnreadSteers.take("T", "s9")).toBe(false);
  // the next turn on the thread clears what is still waiting
  h.fn.onSteerUnread(unread("T", "s10"));
  h.fn.onSteerUnread({ type: "turn.started", threadId: "T" });
  expect(h.pendingUnreadSteers.take("T", "s10")).toBe(false);
});

it("the pending set holds at most 32 ids per thread", () => {
  const set = new PendingUnreadSteers();
  for (let i = 0; i < 40; i++) set.add("T", `s${i}`);
  expect(set.take("T", "s0")).toBe(false);
  expect(set.take("T", "s39")).toBe(true);
});
