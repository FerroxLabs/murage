// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SE03 room half (1.0.26, ASTRA f33c75a6f4 High): a project routine's room request whose run has ended is parked on the room
// thread (server/index.ts heldRoomRunEnded), and its queue row is written there. The room transcript (GroupView Transcript), with Tool
// calls OFF, shows that row with Run again and Dismiss for the owner, as a 1:1 chat does; base rendered nothing the owner could act on.
import { createElement as h } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { Transcript } from "./GroupView";
const fixture = vi.hoisted(() => ({ state: { config: { features: { showToolCalls: false } }, showToolCalls: false, instances: [], bots: [], focusMessage: null } as any, dispatch: vi.fn(), api: vi.fn(async () => ({ ok: true })) }));
vi.mock("@/state/store", async original => ({ ...(await original<typeof import("@/state/store")>()),
  useStore: () => fixture, useStoreActions: () => ({ dispatch: fixture.dispatch }),
  useStoreSelector: () => fixture.state, useStoreSnapshot: () => () => fixture.state,
  api: fixture.api,
}));
vi.mock("@/lib/use-surface", async original => ({ ...(await original<any>()), useDesktopSurface: () => true }));
const member: any = { id: "member", name: "Nova", threadId: "member-thread", modelSelection: { instanceId: "fixture", model: "fixture" } };
const group: any = { id: "room", name: "Held notes", threadId: "room-thread", memberIds: [member.id], messages: [] };

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(async () => { cleanup(); await settle(); document.body.replaceChildren(); });

it("SE03 room: the ended room request's row shows Run again and Dismiss with Tool calls off; Dismiss posts the room thread", async () => {
  // the queue row as noteHeldQueue writes it on the room thread for a parked room request (server held-run-ended-1026.test.ts queueRow)
  const messages: any[] = [{ id: "queue", role: "bot", kind: "activity", actorKind: "murage", at: 1, tool: { name: "1 item is waiting", ok: true },
    murage: { kind: "queue", held: { count: 1, items: [{ id: "item", text: "Write notes", botId: member.id, ended: true, routineId: "routine-1", error: "This run has ended, so this item can't continue. Run the routine again to start a new run." }] } } }];
  mount(h(Transcript, { group, members: [member], messages, transcript: messages, onReply: vi.fn(), scrollRef: { current: null }, followRef: { current: false }, follow: false } as any));
  await settle();
  const buttons = [...document.querySelectorAll('[data-testid="held-queue-row"] button')];
  expect(buttons.map(b => b.textContent?.trim()), document.body.innerHTML).toEqual(["Run again", "Dismiss"]);
  (buttons[0] as HTMLButtonElement).click();
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: "runRoutine", routineId: "routine-1" });
  (buttons[1] as HTMLButtonElement).click();
  await settle();
  expect(fixture.api).toHaveBeenCalledWith("/api/bots/member/held-continuations/item/dismiss", { method: "POST", body: JSON.stringify({ threadId: "room-thread" }) });
});

// OPUS/FABLE 04a7c489b4 Medium: the room row's Retry and Open original were unwitnessed (a wrong thread there stayed green). A room's
// recovery item: Authorize continuation posts the retry on the room thread with its restore generation; Open original focuses the room.
it("SE03 room: a recovery item's Authorize continuation posts the room thread with its restore generation; Open original focuses the room", async () => {
  const messages: any[] = [{ id: "queue", role: "bot", kind: "activity", actorKind: "murage", at: 1, tool: { name: "1 item is waiting", ok: true },
    murage: { kind: "queue", held: { count: 1, items: [{ id: "item", text: "Write notes", botId: member.id, state: "recovery", restoreGen: "gen-1", rowId: "card-1", error: "This was waiting when the backup was made. Authorize it again to continue." }] } } }];
  mount(h(Transcript, { group, members: [member], messages, transcript: messages, onReply: vi.fn(), scrollRef: { current: null }, followRef: { current: false }, follow: false } as any));
  await settle();
  const buttons = [...document.querySelectorAll('[data-testid="held-queue-row"] button')];
  expect(buttons.map(b => b.textContent?.trim()), document.body.innerHTML).toEqual(["Authorize continuation", "Open original"]);
  (buttons[0] as HTMLButtonElement).click();
  await settle();
  expect(fixture.api).toHaveBeenCalledWith("/api/bots/member/held-continuations/item/retry", { method: "POST", body: JSON.stringify({ threadId: "room-thread", restoreGen: "gen-1" }) });
  (buttons[1] as HTMLButtonElement).click();
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: "focusMessage", threadId: "room-thread", messageId: "card-1" });
});
