// @vitest-environment jsdom
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: q1025-needsyou (MAIN-RULING 2026-12-08T09:47:01Z, owner report on 1.0.25 F): the Needs you page could not be
// scrolled. Its <main> clips (overflow-hidden) and only the Inbox below scrolls, but the strip above the Inbox holds the
// remote-control notice (1.0.25 remotedm), which lists every Telegram DM run with its steps. With many runs the strip grew
// taller than the pane, the Inbox shrank to nothing and the rest was clipped with no scroller. The real page and the real
// notice render here with 30 Telegram runs, all shown: every row must sit inside a capped scroller below <main>, and the
// Inbox must stay outside that cap so it keeps the rest of the pane. jsdom has no layout, so this reads the scroller and
// cap classes on the real tree (ui/BoxShell.tsx BoxBody is the Inbox's own scroller, unchanged since v1.0.24).
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const RUNS = 30;
vi.mock("@/state/store", async (original) => ({ ...(await original<Record<string, unknown>>()),
  useStore: () => ({ state: { routineRuns: [], selectedId: null }, dispatch: () => {} }),
  api: async () => { await Promise.resolve(); return {
    paused: { telegram: false, slack: false, discord: false }, paired: { telegram: true, slack: false, discord: false },
    actions: Array.from({ length: 30 }, (_, i) => ({ runId: `run-${i}`, channel: "telegram", botId: "chief", botName: "Chief",
      what: `task ${i}`, status: "completed", at: 1_000 + i, actions: ["step one", "step two"] })) }; } }));
vi.mock("@/components/Inbox", async () => { const { createElement: h } = await import("react"); return { Inbox: ({ foot }: { foot: React.ReactNode }) => h("section", { "data-inbox-stub": "" }, foot) }; });
vi.mock("@/components/Files", () => ({ openFiles: () => {} }));
vi.mock("@/components/OpenBotListButton", () => ({ OpenBotListButton: () => null }));
vi.mock("@/components/shell/lane-slots", () => ({ OtherWorkspacesStrip: () => null }));
vi.mock("@/components/today/MonthCardView", () => ({ MonthNeedsRow: () => null }));
import { NeedsYouPageBody } from "./NeedsYouPageBody";

let host: HTMLDivElement, root: Root;
const flush = async () => { for (let i = 0; i < 5; i++) await act(async () => { await Promise.resolve(); }); };
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { act(() => root.unmount()); host.remove(); });

/** The nearest element between `from` and `stop` (both excluded) that scrolls vertically, or null. */
function scrollerBelow(from: Element, stop: Element): Element | null {
  for (let node = from.parentElement; node && node !== stop; node = node.parentElement) if (/\boverflow-(y-)?(auto|scroll)\b/.test(node.className)) return node;
  return null;
}

it("with 30 Telegram DM runs shown, every row of the notice is in a capped scroller and the Inbox keeps the rest of the pane", async () => {
  await act(async () => root.render(createElement(NeedsYouPageBody, { tab: "decisions", onTabChange: () => {}, health: undefined } as never)));
  await flush();
  const showAll = [...host.querySelectorAll("button")].find(button => button.textContent === `Show all ${RUNS}`);
  await act(async () => { showAll!.click(); });
  const rows = host.querySelectorAll("[data-remote-action]");
  expect(rows.length).toBe(RUNS);
  const main = host.querySelector("main")!;
  const inbox = host.querySelector("[data-inbox-stub]")!;
  const scroller = scrollerBelow(rows[RUNS - 1], main);
  // The pane clips; without a scroller under it the rows past its height cannot be reached.
  expect(scroller?.tagName ?? "no scroller below the clipping <main>").toBe("DIV");
  // Capped, so the strip never takes the whole pane from the Inbox.
  expect(scroller!.className).toMatch(/(?:^|\s)max-h-\[40vh\](?:\s|$)/);
  // The Inbox (with its own scroller) stays outside the capped strip.
  expect(scroller!.contains(inbox)).toBe(false);
});
