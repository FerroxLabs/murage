// @vitest-environment jsdom
import { createElement as h } from "react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { BrowserStoreProvider } from "@/state/store";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { AllBotsFileDisplay, FileDisplayChoices } from "./FileDisplayChoices";

beforeAll(() => installDOMHarness());
afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await setLocale("en");
});

// The card shows a thumbnail, so its label names the file details, not just the name.
it.each([
  ["en", "Card: file details", "Full: show the file"],
  ["de", "Karte: Dateidetails", "Vollständig: Datei anzeigen"],
  ["es", "Tarjeta: detalles del archivo", "Completo: mostrar el archivo"],
  ["fr", "Carte : détails du fichier", "Complet : afficher le fichier"],
  ["hi", "कार्ड: फ़ाइल की जानकारी", "पूरा: फ़ाइल दिखाएँ"],
  ["ja", "カード：ファイルの詳細", "全体：ファイルを表示"],
  ["pt-br", "Cartão: detalhes do arquivo", "Completo: mostrar o arquivo"],
  ["zh", "卡片：文件详情", "完整：显示文件"],
])("file display in %s labels the Card and Full choices", async (locale, card, full) => {
  await setLocale(locale);
  vi.stubGlobal("fetch", async () => Response.json({}, { status: 500 }));
  const { container } = mount(h(BrowserStoreProvider, { botId: "writer", children: [
    h(AllBotsFileDisplay, { key: "all" }),
    h(FileDisplayChoices, { key: "bot", perBot: true, value: "follow", onChoose: vi.fn() }),
  ] }));
  await settle();
  const labels = Array.from(container.querySelectorAll("fieldset"), field =>
    Array.from(field.querySelectorAll<HTMLInputElement>("input[aria-labelledby]"), input =>
      document.getElementById(input.getAttribute("aria-labelledby")!)?.textContent));
  expect(labels.map(choices => [choices[0], choices[2]])).toEqual([[card, full], [card, full]]);
});
