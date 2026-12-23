// @vitest-environment jsdom
// H27 (ledger LEDGER-1026 H27, Sean 11-05 delegation-full-context): in a direct chat's transcript (ChatView MessagesList, the harness of
// handoff-visible-1023.dom.test.ts) a hand-off shows the pack chip under its "Delegated to" chip once the server named the pack
// (server/handoff-status.ts markPackLent, booted in server/delegation-pack-chip-1026-api.test.ts), and opening it reads the owner route for
// that pack and shows what was lent. A hand-off with no pack shows no chip. Only external I/O (api) is replaced.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { MessagesList } from "./ChatView";
import type { Message } from "@/state/store";

const fixture = vi.hoisted(() => ({
  state: { config: { features: { showToolCalls: false } }, showToolCalls: false, instances: [{ instanceId: "fixture", driverKind: "fuigoAgent" }], bots: [], focusMessage: null } as any,
  dispatch: vi.fn(),
  // As the owner route answers: the lent rows for pack-1; any other pack is 404, which api() throws (src/state/store.tsx api).
  api: vi.fn(async (path: string) => {
    if (path === "/api/delegation-packs/pack-1") return { rows: [{ id: "m1", page: "recent", state: "text", author: "You", text: "Juniper on Fifth is the restaurant" }] };
    throw Object.assign(new Error("no such route"), { status: 404 });
  }),
}));
vi.mock("@/state/store", async original => ({ ...(await original<typeof import("@/state/store")>()),
  useStore: () => fixture, useStoreActions: () => ({ dispatch: fixture.dispatch }),
  useStoreSelector: () => fixture.state, useStoreSnapshot: () => () => fixture.state,
  api: fixture.api,
}));
vi.mock("@/lib/use-surface", async original => ({ ...(await original<any>()), useDesktopSurface: () => true }));
vi.mock("@/lib/bot-email", () => ({ useEmailStatus: () => ({ kind: "off" }) }));
vi.mock("@/lib/learning-counts", async original => ({ ...(await original<any>()), useLearningBadge: () => 0 }));
vi.mock("./SettingsPanel", () => ({ SettingsPanel: () => null }));

const bot: any = { id: "sable", name: "Sable", threadId: "thread", modelSelection: { instanceId: "fixture", model: "fixture" } };
const from = { botId: "sable", name: "Sable" } as Message["from"];
// The chip the server writes (server/delegations.ts queue chip), after the hand-off ended; the first one lent lines, the second did not.
const chip = (id: string, to: string, pack?: string): Message => ({
  id: `ho-chip-${id}`, at: 2, role: "bot", kind: "activity", from,
  tool: { name: "Done", handoff: { id, state: "done", to, ...(pack ? { pack } : {}) } },
} as Message);
const rows: Message[] = [chip("dl-1", "Ember", "pack-1"), chip("dl-2", "Juno")];

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
afterEach(async () => { cleanup(); await settle(); document.body.replaceChildren(); fixture.api.mockClear(); });

it("H27: the hand-off that lent lines shows the pack chip; opening it reads the owner route and shows the lent line", async () => {
  const common: any = { messages: rows, transcript: rows, onReply: vi.fn(), scrollRef: { current: null }, followRef: { current: false }, follow: false };
  mount(h(MessagesList, { ...common, bot, editingId: null, editDrafts: {}, canRetryLast: false }));
  await settle();
  // One chip, for the hand-off whose pack was named; the other hand-off lent nothing.
  const buttons = [...document.querySelectorAll<HTMLButtonElement>("[data-delegation-pack-chip] button")];
  expect(buttons.map(button => button.textContent)).toEqual(["Recent context from your chat with Sable"]);
  await act(async () => { buttons[0]!.click(); });
  for (let i = 0; i < 3; i += 1) await settle();
  expect(fixture.api.mock.calls.map(([path]) => path).filter(path => path.startsWith("/api/delegation-packs/"))).toEqual(["/api/delegation-packs/pack-1"]);
  expect(document.querySelector('[data-delegation-pack-sheet="pack-1"]')?.textContent ?? "").toContain("Juniper on Fifth is the restaurant");
  expect(document.body.textContent).toContain("Prepared for Ember from your chat with Sable");
});
