// @vitest-environment jsdom
// The Settings star row (StarPromptRow, mounted by the General page at GeneralPage.tsx:63) in every shipped language: the
// star ask is only the Today card now (MAIN-RULING 2026-12-08 :18599), so the note under the switch must not promise a
// pop-up or a number of times (MAIN-RULING :18634 (1)). The real row, the real i18n packs and the real star state; only the
// surface answer is a fixture, because the row hides itself away from the owner's computer.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

vi.mock("@/lib/use-surface", async (original) => ({ ...(await original<typeof import("@/lib/use-surface")>()), useDesktopSurface: () => true }));
vi.mock("@/lib/surface", async (original) => ({ ...(await original<typeof import("@/lib/surface")>()), knownComputer: () => true }));

const { StarPromptRow } = await import("./rows/GeneralRows");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  await setLocale("en");
});

// Each pack's name for the Today page (so a pack that silently fell back to English fails), the word it used for the
// removed pop-up, and the "4 times" it promised (every pack wrote the digit).
it.each([
  ["en", "Today", /pop-?up/i],
  ["de", "Heute", /pop-?up/i],
  ["es", "Hoy", /ventana/i],
  ["fr", "Aujourd'hui", /fenêtre/i],
  ["hi", "आज", /पॉप-अप/],
  ["ja", "今日", /ポップアップ/],
  ["pt-br", "Hoje", /janela/i],
  ["zh", "今天", /弹窗/],
])("the Settings star note (%s) names only the Today note, no pop-up and no count", async (locale, today, popup) => {
  await setLocale(locale);
  await act(async () => root.render(createElement(StarPromptRow)));
  // The row is on screen: its switch is there (a row that renders nothing fails here, not at the text checks).
  expect(host.querySelector("[role=switch]"), host.innerHTML).not.toBeNull();
  // The note under the title (the Card subtitle), not the whole row: the title alone already names GitHub.
  const note = host.querySelector(".text-ink-secondary")?.textContent ?? "";
  expect(note).toContain(today);
  expect(note).toMatch(/GitHub/);
  expect(note).not.toMatch(popup);
  expect(note).not.toMatch(/4/);
});
