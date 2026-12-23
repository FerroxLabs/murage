// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 delsimple copy batch (MAIN-RULING 2026-12-01T21:44:37Z, wording of board :12814): a deletion is tried once when the
// owner deletes and once at each start, nothing in between. The Health card for deleted conversations, rendered in every
// language with real server notices in the real store, must never promise that Murage finishes or keeps trying by itself:
// "Does it matter" points at the next start or Try again now, a failed press says the next start, and the old
// "Waiting for <engine> to close" line is gone.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setLocale, t } from "@/lib/i18n";
import type { HealthIssue } from "../../../shared/sentinel-view";
import { foldHealthRows } from "../../../shared/health-levels";

const store = vi.hoisted(() => ({ state: null as unknown }));
const api = vi.hoisted(() => vi.fn());
vi.mock("@/state/store", async (original) => {
  const real = await original<typeof import("@/state/store")>();
  return { ...real, api, useStore: () => ({ state: store.state, dispatch: () => {} }), useStoreIfAny: () => ({ state: store.state, dispatch: () => {} }) };
});
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => true }));

const { reducer, initialState } = await import("@/state/store");
const { HealthFoldRow } = await import("./HealthIssues");

const NOW = Date.UTC(2026, 11, 1, 12, 0);
const DELETION = "health.deletion.still-pending";
const fold = foldHealthRows([{ fingerprint: "d".repeat(64), titleKey: DELETION, count: 1, firstSeenAt: NOW - 3_600_000, lastSeenAt: NOW - 60_000, state: "open", metrics: { pending: 1 } } as unknown as HealthIssue])[0]!;
// What GET /api/deletions/owed sends for a folder Claude Code holds (server/conversation-deletion.ts ownerNoticeText "held", notices()).
const held = { id: "owed:claude", text: "Claude Code is open. A folder in use is cleared at the next start, or press Try again now once it is closed.", tryAgain: true, covers: ["d1:claude"], label: "Claude Code" };
const update = { id: "owed:grok", text: "Murage could not load the helper for Grok. It tries again after its next update.", tryAgain: true, covers: ["d2:grok"], label: "Grok", waitsForUpdate: true };
// The old promise, as each pack said it before this batch.
const BY_ITSELF: Record<string, RegExp> = { en: /by itself/iu, de: /von selbst/u, es: /\bsol[oa]\b/u, fr: /tout seul/u, hi: /खुद/u, ja: /自動で/u, "pt-br": /sozinh[oa]/u, zh: /自行|自动/u };
const LOCALES = Object.keys(BY_ITSELF);
const lastSentence = (text: string) => text.split(/[.。।]/u).map((part) => part.trim()).filter(Boolean).at(-1)!;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | null = null;
afterEach(async () => { await act(async () => root?.unmount()); root = null; document.body.innerHTML = ""; api.mockReset(); await setLocale("en"); });

async function card(notices: unknown[]): Promise<HTMLElement> {
  store.state = reducer(initialState, { type: "deletionOwed", notices, rev: 1 } as Parameters<typeof reducer>[1]);
  const host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  await act(async () => root!.render(createElement(HealthFoldRow, { fold, now: NOW })));
  return host;
}
// every line the card shows (the card itself is an outer <li>, its lines are <dd>, inner <li> and <p>)
const shown = (host: HTMLElement) => [...host.querySelectorAll("dd, li li, p")].map((node) => node.textContent ?? "");

describe("Health deleted-conversations card says what the code does (1.0.25 copy batch)", () => {
  for (const code of LOCALES) {
    it(`${code}: Does it matter points at the next start or Try again now, never by itself`, async () => {
      await setLocale(code);
      const host = await card([held]);
      const matters = host.querySelectorAll("dd")[1]?.textContent ?? "";
      expect(matters).toBe(t("ux.l2b.health.issue.deletion.matters"));
      expect(matters).toContain(t("ux.l2b.health.deletion.retry"));
      for (const text of shown(host)) expect(text).not.toMatch(BY_ITSELF[code]!);
    });

    it(`${code}: some of it waiting for the update still points at the next start or Try again now`, async () => {
      await setLocale(code);
      const host = await card([held, update]);
      const matters = host.querySelectorAll("dd")[1]?.textContent ?? "";
      expect(matters).toBe(t("ux.l2b.health.issue.deletion.mattersSomeUpdate"));
      expect(matters).toContain(t("ux.l2b.health.deletion.retry"));
      for (const text of shown(host)) expect(text).not.toMatch(BY_ITSELF[code]!);
    });

    it(`${code}: a failed Try again now press says the next start`, async () => {
      await setLocale(code);
      api.mockRejectedValue(new Error("offline"));
      const host = await card([held]);
      const button = [...host.querySelectorAll("button")].find((node) => node.textContent === t("ux.l2b.health.deletion.retry"));
      await act(async () => { button?.click(); });
      const said = host.querySelector('[role="status"]')?.textContent ?? "";
      expect(said).toBe(t("ux.l2b.health.deletion.retryFailed"));
      expect(t("ux.l2b.health.issue.deletion.matters")).toContain(lastSentence(said));
      expect(said).not.toMatch(BY_ITSELF[code]!);
    });

    it(`${code}: an engine-open line from an older server shows no "waiting for it to close" promise`, async () => {
      await setLocale(code);
      const host = await card([{ ...held, byItself: true }]);
      expect(shown(host).filter((text) => text.includes("Claude Code"))).toEqual([held.text]);
      for (const text of shown(host)) expect(text).not.toMatch(BY_ITSELF[code]!);
    });
  }
});
