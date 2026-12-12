// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// q1026-copyreword (MAIN-RULING :20116 on COPY-REFUSED :20116, ledger H81): the strings the copy reviewer refused
// (q1026-copyfix-r3 reviewA), each read the way the app shows it. W1 the read-aloud refusal (src/lib/tts/index.ts voiceFailure)
// names the feature as English shows it (en-ux d24 "Spoken replies"). W2 the memory status line (MemorySettings) says what is
// waiting, one or many, in English and German. W3 es/pt-br say Cloud home with the pack's own term. W4 every pack's Cloud
// result lines name that pack's own Connect button, and the button is translated.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { setLocale, t } from "@/lib/i18n";
import { voiceFailure } from "@/lib/tts";

const backlog = vi.hoisted(() => ({ pending: 0, more: {} as Record<string, boolean> }));
vi.mock("@/state/store", () => ({
  api: vi.fn(async (path: string) => path.startsWith("/api/memory/status")
    ? { mode: "active", model: { state: "ready" }, semantic: { state: "ready", done: 0, total: 0 }, records: { candidate: 0, active: 0, archived: 0, superseded: 0, deleted: 0 }, held: false, capture: "on", recall: "on", storedMode: "active", backlog: { pending: backlog.pending, deferred: 0, failed: 0, leased: 0, more: backlog.more }, deletion: { pending: 0, more: false }, scopes: [], excluded: [], audiences: [], bots: [], extractors: [], configuration: { extractorInstanceId: null, excludedThreadIds: [] } }
    : null),
  useStore: () => ({ state: { bots: [], groups: [], appSettingsAnchor: null, config: {} }, dispatch: vi.fn() }),
}));
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => true }));
import { MemorySettings } from "./MemorySettings";

afterEach(async () => { await setLocale("en"); });

it("W1: the read-aloud refusal names Spoken replies and no longer says 'that language'", async () => {
  await setLocale("en");
  const feature = (JSON.parse(readFileSync(join(process.cwd(), "src/locales/en-ux/d24.json"), "utf8")) as Record<string, string>)["ux.d24.label"];
  const said = voiceFailure(400, "unsupported language");
  expect([said.startsWith(`${feature} `), /\bthat language\b/i.test(said)]).toEqual([true, false]);
});

async function statusLine(locale: string, pending: number, more = false): Promise<string> {
  await setLocale(locale);
  backlog.pending = pending; backlog.more = more ? { pending: true } : {};
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(createElement(MemorySettings, {})); });
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    return container.textContent ?? "";
  } finally { await act(async () => root.unmount()); container.remove(); }
}

it.each([
  ["en", 1, false, "1 item waiting to be processed."],
  ["en", 2, false, "2 items waiting to be processed."],
  ["en", 1000, true, "1,000+ items waiting to be processed."],
  ["de", 1, false, "1 Eintrag wartet auf die Verarbeitung."],
  ["de", 2, false, "2 Einträge warten auf die Verarbeitung."],
  ["de", 1000, true, "1,000+ Einträge warten auf die Verarbeitung."],
])("W2: Memory settings, %s with %i waiting (more=%s), reads %s", async (locale, pending, more, line) => {
  expect(await statusLine(locale, pending, more)).toContain(line);
});

it.each([
  ["es", "hogar en Cloud", /\bnube\b/],
  ["pt-br", "casa na Cloud", /\bnuvem\b/],
])("W3: %s says the Cloud home as its other Cloud lines do (%s)", async (locale, term, cloudWord) => {
  await setLocale(locale);
  const line = t("cloudConnect.notConnected");
  expect([t("cloudConnect.result.unreachable").includes(term), line.includes(term), cloudWord.test(line)]).toEqual([true, true, false]);
});

const PRESS_CONNECT = ["expired", "tooManyDevices", "refused", "tooManyTries", "homeBusy", "lost", "tookTooLong", "otherConnect"] as const;

it("W4: in every pack the 8 'press Connect' lines name that pack's own Connect button, translated outside English", async () => {
  const rows: Array<[string, boolean, string[]]> = [];
  for (const locale of ["en", "de", "es", "fr", "hi", "ja", "pt-br", "zh"]) {
    await setLocale(locale);
    const button = t("cloudConnect.connect");
    rows.push([locale, locale === "en" || button !== "Connect", PRESS_CONNECT.filter(key => !t(`cloudConnect.result.${key}`).includes(button))]);
  }
  expect(rows).toEqual(rows.map(([locale]) => [locale, true, []]));
});

// COPY-REFUSED :20255 (q1026-copyfix-r6 reviewC): es/pt-br read-aloud refusal still said 'that language' with the old generic
// wording, and the hi 'lost' line wrote 'key' as 'की' (reads as the particle) where the pack says 'कुंजी'.
it.each([
  ["es", /\bese idioma\b/i, "este idioma"],
  ["pt-br", /\besse idioma\b/i, "neste idioma"],
])("W5: %s read-aloud refusal names the pack's Spoken replies label and says 'this language'", async (locale, that, thisLanguage) => {
  await setLocale(locale);
  const feature = t("ux.d24.label");
  const said = voiceFailure(400, "unsupported language");
  expect([said.toLowerCase().includes(feature.toLowerCase()), that.test(said), said.includes(thisLanguage)]).toEqual([true, false, true]);
});

it("W6: hi 'lost' line says the same key with the pack's word for key, not the particle 'की'", async () => {
  await setLocale("hi");
  const line = t("cloudConnect.result.lost");
  expect([line.includes("उसी कुंजी का"), /उसी की का/.test(line), line.includes(t("cloudConnect.connect"))]).toEqual([true, false, true]);
});
