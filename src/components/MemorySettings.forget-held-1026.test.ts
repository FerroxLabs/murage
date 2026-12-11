// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// SR22 (q1026-fix-unstick1, DESIGN-FORGETSTART-1026 rev 1 section e, words SEAN-RULED :21626): Settings > Memory shows the card an unfinished
// forget leaves, from the server's card state (GET /api/memory/status `forget`, server/memory/forget-one.ts forgetHeldState; server witness:
// server/memcore-door-1025-api.test.ts W-UPGRADE-STAR + C1-KILL-HELD W-RETRY), in every shipped language; Try again posts the server's pass
// (POST /api/memory/action forget-retry) and, once nothing is held, says "Forget finished." Rendered through the real MemorySettings component
// and the real language packs; only the server answers are fixtures.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

const posts: string[] = [];
let held = true;
const statusBody = () => ({ mode: "active", model: { state: "ready" }, semantic: { state: "ready", done: 0, total: 0 }, records: { candidate: 0, active: 0, archived: 0, superseded: 0, deleted: 0 }, held: false, capture: "on", recall: "on", storedMode: "active", backlog: { pending: 0, deferred: 0, failed: 0, leased: 0, more: false }, deletion: { pending: 0, more: false }, scopes: [], excluded: [], audiences: [], bots: [], extractors: [], configuration: { extractorInstanceId: null, excludedThreadIds: [] },
  forget: { all: false, running: false, bots: held ? [{ id: "bot-a", name: "Fixture Alpha", part: "notebook" }, { id: "bot-b", name: "Fixture Beta", part: "core" }] : [] } });
vi.mock("@/state/store", () => ({
  api: vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
    if (path.startsWith("/api/memory/action") && init?.method === "POST") {
      const action = String((JSON.parse(init.body ?? "{}") as { action?: string }).action);
      posts.push(action);
      if (action === "forget-retry") { held = false; return { forget: statusBody().forget }; }
      return null;
    }
    return path.startsWith("/api/memory/status") ? statusBody() : null;
  }),
  useStore: () => ({ state: { bots: [], groups: [], appSettingsAnchor: null, config: {} }, dispatch: vi.fn() }),
}));
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => true }));
const { MemorySettings } = await import("./MemorySettings");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const pack = (locale: string) => JSON.parse(readFileSync(join(process.cwd(), "src", "locales", `${locale}.json`), "utf8")) as Record<string, string>;
const english = pack("en");
const K = "memorySettings.forgetHeld.";
afterEach(async () => { await setLocale("en"); });

it.each(["en", "de", "es", "fr", "hi", "ja", "pt-br", "zh"])("SR22 the Settings > Memory card (%s): names the held bots and why, Try again runs the pass and says Forget finished", async (locale) => {
  posts.length = 0; held = true;
  await setLocale(locale);
  // the pack's own text ("\u0000" for a key the pack lacks, so a missing key fails at the card, never at setup)
  const own = pack(locale), word = (key: string) => own[`${K}${key}`] ?? "\u0000";
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(createElement(MemorySettings, {})); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    const card = container.querySelector('section[role="alert"]');
    const text = card?.textContent ?? "";
    // a pack that fell back to English fails at `translated`; soft, so a missing card still reaches the Try again assertion below
    expect.soft({ translated: locale === "en" || ["title", "bodyMany", "reasonOther", "finished"].every(key => word(key) !== "\u0000" && word(key) !== english[`${K}${key}`]),
      title: text.includes(word("title")), body: text.includes(word("bodyMany").replace("{names}", "Fixture Alpha, Fixture Beta")),
      notebook: text.includes(word("reasonNotebook").replace("{bot}", "Fixture Alpha")), other: text.includes(word("reasonOther")), restart: /Restart Murage/.test(text) },
    `SR22 card (${locale})`).toEqual({ translated: true, title: true, body: true, notebook: true, other: true, restart: false });
    const button = [...(card?.querySelectorAll("button") ?? [])].find(entry => entry.textContent === word("retry"));
    await act(async () => { button?.click(); await new Promise(resolve => setTimeout(resolve, 50)); });
    // the page's own reads (list, people) are posts too: only the forget actions count
    expect({ button: button !== undefined, posts: posts.filter(action => action.startsWith("forget")), finished: (container.textContent ?? "").includes(word("finished")), card: container.querySelector('section[role="alert"]') !== null },
      `SR22 Try again (${locale})`).toEqual({ button: true, posts: ["forget-retry"], finished: true, card: false });
  } finally { await act(async () => root.unmount()); container.remove(); }
});
