// @vitest-environment jsdom
import { createElement as h } from "react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { BrowserStoreProvider } from "@/state/store";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { InlineArtifactCard } from "./ArtifactCards";
import { AllBotsFileDisplay, FileDisplayChoices } from "./FileDisplayChoices";

beforeAll(() => installDOMHarness());
afterEach(async () => {
  cleanup();
  vi.unstubAllGlobals();
  await setLocale("en");
});

it.each([
  ["en", "Shows up to 5 lines of text. If there’s more, choose “Show more”.", "Previews supported files in chat. For long text, you see part of it first.", "Applies to old and new messages unless a bot has its own setting.", "The preview could not be shown here. If available, choose Open or Download."],
  ["de", "Zeigt bis zu 5 Textzeilen. Wenn es mehr gibt, wähle „Mehr anzeigen“.", "Zeigt eine Vorschau unterstützter Dateien im Chat. Bei langen Texten siehst du zuerst einen Ausschnitt.", "Gilt für alte und neue Nachrichten, sofern für den Bot keine eigene Einstellung gilt.", "Die Vorschau konnte hier nicht angezeigt werden. Wähle „Öffnen“ oder „Herunterladen“, wenn die Option verfügbar ist."],
  ["es", "Muestra hasta 5 líneas de texto. Si hay más, elige «Mostrar más».", "Muestra una vista previa de los archivos compatibles en el chat. Si el texto es largo, al principio solo verás una parte.", "Se aplica a mensajes antiguos y nuevos, salvo que el bot tenga su propio ajuste.", "No se pudo mostrar la vista previa aquí. Elige «Abrir» o «Descargar» si la opción está disponible."],
  ["fr", "Affiche jusqu’à 5 lignes de texte. S’il y en a plus, choisis « Afficher plus ».", "Affiche un aperçu des fichiers pris en charge dans la conversation. Pour les textes longs, tu vois d’abord un extrait.", "Ce réglage s’applique aux anciens et aux nouveaux messages, sauf si le bot a son propre réglage.", "L’aperçu n’a pas pu être affiché ici. Choisis « Ouvrir » ou « Télécharger » si l’option est disponible."],
  ["hi", "टेक्स्ट की ज़्यादा से ज़्यादा 5 पंक्तियाँ दिखती हैं। अगर और टेक्स्ट है, तो “और दिखाएँ” चुनें।", "चैट में उन फ़ाइलों की झलक दिखती है जिनके लिए यह सुविधा उपलब्ध है। लंबे टेक्स्ट का पहले सिर्फ़ एक हिस्सा दिखता है।", "यह सेटिंग पुराने और नए संदेशों पर लागू होती है, सिवाय उन बॉट के जिनकी अपनी सेटिंग है।", "यहाँ फ़ाइल की झलक नहीं दिखाई जा सकी। अगर विकल्प उपलब्ध हो, तो “खोलें” या “डाउनलोड करें” चुनें।"],
  ["ja", "テキストを最大5行表示します。続きがある場合は「さらに表示」を選びます。", "対応するファイルをチャット内でプレビューします。長い文章は最初に一部だけ表示します。", "ボットに個別の設定がある場合を除き、過去と新規のメッセージに適用されます。", "ここではプレビューを表示できませんでした。「開く」または「ダウンロード」が利用できる場合は、選択してください。"],
  ["pt-br", "Mostra até 5 linhas de texto. Se houver mais, escolha “Mostrar mais”.", "Mostra uma prévia dos arquivos compatíveis na conversa. Se o texto for longo, você verá só um trecho de início.", "Vale para mensagens antigas e novas, a menos que o bot tenha uma configuração própria.", "Não foi possível mostrar a prévia aqui. Escolha “Abrir” ou “Baixar” se a opção estiver disponível."],
  ["zh", "最多显示 5 行文字。如有更多内容，可选择“显示更多”。", "在聊天中预览支持的文件。长文本起初只显示一部分。", "此设置适用于新旧消息，但单独设置过的机器人除外。", "无法在此显示预览。如果“打开”或“下载”可用，请选择其中一项。"],
])("file display in %s describes both settings and a failed chat preview", async (locale, summary, full, hint, failed) => {
  await setLocale(locale);
  vi.stubGlobal("fetch", async () => Response.json({}, { status: 500 }));
  const { container } = mount(h(BrowserStoreProvider, { botId: "writer", children: [
    h(AllBotsFileDisplay, { key: "all" }),
    h<{ row: boolean }>(AllBotsFileDisplay, { key: "settings-row", row: true }),
    h(FileDisplayChoices, { key: "bot", perBot: true, value: "follow", onChoose: vi.fn() }),
    h(InlineArtifactCard, { key: "file", start: "summary", busy: false, onDownload: vi.fn(), onOpenHere: vi.fn(),
      artifact: {
        id: "report", name: "Report", filename: "report.md", kind: "text", mime: "text/plain", bytes: 42,
        sha256: "a".repeat(64), createdAt: 1, botId: "writer", botName: "Writer", threadId: "task",
        relativePath: "report.md", sourceState: "current", savedState: "available", sourceConversationAvailable: true,
      },
    }),
  ] }));
  await settle();
  const descriptions = Array.from(container.querySelectorAll("fieldset"), field =>
    Array.from(field.querySelectorAll<HTMLInputElement>("input[aria-describedby]")).slice(1).map(input =>
      document.getElementById(input.getAttribute("aria-describedby")!)?.textContent));
  expect({
    descriptions,
    selectedDescription: document.getElementById(container.querySelector("select")?.getAttribute("aria-describedby") ?? "")?.textContent,
    hint: container.querySelector("fieldset + p")?.textContent,
    failed: container.querySelector("article > p")?.textContent,
  }).toEqual({ descriptions: [[summary, full], [summary, full]], selectedDescription: summary, hint, failed });
});
