// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// UI-11: one request is answered elsewhere and another arrives while this window has no connection, so the count is the same
// afterwards. The rows must be read again, and are marked as not read yet until that read answered.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ desktop: true, decisions: 1 as number | undefined, state: { connected: true } as Record<string, unknown>, api: vi.fn(), row: "old", dispatch: () => {} }));
vi.mock("@/state/store", async original => ({ ...await original<object>(), useStore: () => ({ state: fixture.state, dispatch: fixture.dispatch }), api: fixture.api }));
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => fixture.desktop }));
vi.mock("@/components/usePendingApprovals", () => ({ usePendingApprovals: (enabled: boolean) => ({ decisions: enabled ? fixture.decisions : undefined, stale: false }) }));
vi.mock("@/components/today/MonthCardView", () => ({ useMonthNeedsRow: () => null, MonthNeedsRow: () => null }));
const { useNeedsSummary } = await import("./NeedsYouPage");

type Summary = ReturnType<typeof useNeedsSummary>;
let seen: Summary, root: Root, hold: Promise<void> | null;
const Probe = () => { seen = useNeedsSummary(); return null; };
const draw = async () => { await act(async () => root.render(createElement(Probe))); for (let i = 0; i < 4; i++) await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  fixture.desktop = true; fixture.decisions = 1; hold = null; fixture.row = "old"; fixture.state = { connected: true };
  fixture.api.mockReset().mockImplementation(async (path: string) => {
    if (!path.startsWith("/api/inbox?")) return {};
    await hold;
    return { items: [{ id: fixture.row, version: "1", kind: "request", segment: "approval", status: "pending", decision: true, title: fixture.row, summary: "", sourceLabel: "Lead", at: 1, read: true, snoozedUntil: null, duplicates: 1, link: { threadId: "t", messageId: fixture.row } }], total: 1, decisions: 1, approvals: 1 };
  });
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); });

it("distinguishes the first read from a known zero", async () => {
  fixture.decisions = undefined;
  await draw();
  expect(seen.count).toBeUndefined();
  fixture.decisions = 0;
  await draw();
  expect(seen.count).toBe(0);
});

it("reads the rows again after a lost connection, also at the same count, and says they are old until then", async () => {
  await draw();
  expect(JSON.stringify(seen.rows)).toContain("old");
  expect(Boolean(seen.rowsStale)).toBe(false);
  fixture.state = { connected: false }; await draw();
  fixture.row = "new";
  let release!: () => void; hold = new Promise(resolve => { release = resolve; });
  fixture.state = { connected: true }; await draw();
  expect(seen.rowsStale).toBe(true);
  await act(async () => { release(); }); await draw();
  expect(JSON.stringify(seen.rows)).toContain("new");
  expect(JSON.stringify(seen.rows)).not.toContain("old");
  expect(seen.rowsStale).toBe(false);
});

it("reads the rows again when the network comes back", async () => {
  await draw();
  fixture.row = "new";
  await act(async () => { window.dispatchEvent(new Event("online")); }); await draw();
  expect(JSON.stringify(seen.rows)).toContain("new");
});

it("shows the live count and the same waiting row on a connected phone", async () => {
  fixture.desktop = false;
  await draw();
  expect(seen.count).toBe(1);
  expect(seen.rows?.[0]?.id).toBe("old");
});
