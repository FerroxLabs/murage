// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// SWEEP-1210 SE01 + SE02 (1.0.26), through the 1:1 transcript (ChatView MessagesList) with Tool calls OFF, rows shaped as the server
// writes them. SE01: a reply Murage could not start (server/index.ts turnFailureDiagnostic, no "error:" prefix) shows its reason and
// Retry, never nothing. SE02: Murage's own failures (queued start, resume after a teammate, unconfirmed stops, incident) read as one
// plain Murage sentence with Retry only: no Models button, no "pick another model", the raw line only under Technical details.
import { createElement as h } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { MessagesList } from "./ChatView";
const fixture = vi.hoisted(() => ({ state: { config: { features: { showToolCalls: false } }, showToolCalls: false, instances: [{ instanceId: "fixture", driverKind: "claudeAgent", displayName: "Fixture engine" }], bots: [], focusMessage: null } as any, dispatch: vi.fn(), api: vi.fn(async (..._args: unknown[]) => ({})) }));
vi.mock("@/state/store", async original => ({ ...(await original<typeof import("@/state/store")>()),
  useStore: () => fixture, useStoreActions: () => ({ dispatch: fixture.dispatch }),
  useStoreSelector: () => fixture.state, useStoreSnapshot: () => () => fixture.state,
  api: fixture.api,
}));
vi.mock("@/lib/use-surface", async original => ({ ...(await original<any>()), useDesktopSurface: () => true }));
vi.mock("@/lib/bot-email", () => ({ useEmailStatus: () => ({ kind: "off" }) }));
vi.mock("@/lib/learning-counts", async original => ({ ...(await original<any>()), useLearningBadge: () => 0 }));
vi.mock("./SettingsPanel", () => ({ SettingsPanel: () => null }));
const bot: any = { id: "bot", name: "Nova", threadId: "thread", modelSelection: { instanceId: "fixture", model: "fixture" } };

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(async () => { cleanup(); await settle(); document.body.replaceChildren(); });

it("SE03 ChatView: Run again starts the item's routine, Dismiss posts the dismiss route, no Retry continuation", async () => {
  const messages: any[] = [{ id: "queue", role: "bot", kind: "activity", actorKind: "murage", at: 1, tool: { name: "1 item is waiting", ok: true },
    murage: { kind: "queue", held: { count: 1, items: [{ id: "item", text: "Carry on", botId: "bot", ended: true, routineId: "routine-1", error: "This run has ended, so this item can't continue. Run the routine again to start a new run." }] } } }];
  mount(h(MessagesList, { bot, messages, transcript: messages, editingId: null, editDrafts: {}, lastBotTextId: undefined, canRetryLast: false, engine: undefined,
    onStartEdit: vi.fn(), onCancelEdit: vi.fn(), onSubmitEdit: vi.fn(), onDraftEdit: vi.fn(), onReply: vi.fn(),
    scrollRef: { current: null }, followRef: { current: false }, follow: false } as any));
  await settle();
  const buttons = [...document.querySelectorAll('[data-testid="held-queue-row"] button')];
  expect(buttons.map(b => b.textContent?.trim()), document.body.innerHTML).toEqual(["Run again", "Dismiss"]);
  (buttons[0] as HTMLButtonElement).click();
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: "runRoutine", routineId: "routine-1" });
  (buttons[1] as HTMLButtonElement).click();
  await settle();
  expect(fixture.api).toHaveBeenCalledWith("/api/bots/bot/held-continuations/item/dismiss", { method: "POST", body: JSON.stringify({ threadId: "thread" }) });
});
