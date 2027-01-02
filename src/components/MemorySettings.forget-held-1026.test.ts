// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// SR22 (q1026-fix-unstick1, DESIGN-FORGETSTART-1026 rev 1 section e, words SEAN-RULED :21626): Settings > Memory shows the card an unfinished
// forget leaves, from the server's card state (GET /api/memory/status `forget`, server/memory/forget-one.ts forgetHeldState; server witness:
// server/memcore-door-1025-api.test.ts W-UPGRADE-STAR + C1-KILL-HELD W-RETRY), in every shipped language; Try again posts the server's pass
// (POST /api/memory/action forget-retry) and, once nothing is held, explains the scope of Forget. Rendered through the real MemorySettings component
// and the real language packs; only the server answers are fixtures.
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";

const posts: string[] = [];
const engineOwed = (code: "engine-open" | "engine-unchecked") => ({
  id: "owed:fuigo", code, label: "Fuigo", tryAgain: true, covers: ["deleted:fuigo"],
  text: code === "engine-open" ? "Fuigo is still open. Close it and press Finish now, or Murage will try again at the next start."
    : "Murage could not check whether Fuigo is open. Press Finish now to check again, or Murage will try at the next start.",
});
const engineStatus = vi.hoisted(() => ({ state: undefined as typeof import("@/state/store").initialState | undefined, reply: null as unknown }));
const { initialState, reducer } = await vi.importActual<typeof import("@/state/store")>("@/state/store");

let review = false, held = true, rescue = false, diskLog = false, outstanding = false;
const statusBody = () => ({ mode: "active", model: { state: "ready" }, semantic: { state: "ready", done: 0, total: 0 }, records: { candidate: 0, active: 0, archived: 0, superseded: 0, deleted: 0 }, held: false, capture: "on", recall: "on", storedMode: "active", backlog: { pending: 0, deferred: 0, failed: 0, leased: 0, more: false }, deletion: { pending: 0, more: false }, scopes: [], excluded: [], audiences: [], bots: [], extractors: [], configuration: { extractorInstanceId: null, excludedThreadIds: [] },
  forget: { finished: !review && !held && !diskLog && !rescue && !outstanding, ...engineStatus.state && outstanding ? { pending: ["derived"] } : review ? { pending: ["notebook-review"] } : diskLog ? { pending: ["disk-log"] } : rescue ? { pending: ["rescue-copy"], rescueCopies: [{ place: "archive-rescue-2026", date: "2026-01-02" }, { place: "memcore.db.corrupt-1740000000000" }] } : {}, all: false, running: false, bots: held ? [{ id: "bot-a", name: "Fixture Alpha", part: "notebook" }, { id: "bot-b", name: "Fixture Beta", part: "core" }] : [] } });
vi.mock("@/state/store", () => ({
  api: vi.fn(async (path: string, init?: { method?: string; body?: string }) => {
    if (path === "/api/deletions/retry" && init?.method === "POST") { posts.push(path); return engineStatus.reply; }
    if (path.startsWith("/api/memory/action") && init?.method === "POST") {
      const action = String((JSON.parse(init.body ?? "{}") as { action?: string }).action);
      posts.push(action);
      if (action === "forget-retry") { if (JSON.parse(init.body!).closeNotebookReview === true) review = false; held = false; return { forget: statusBody().forget }; }
      return null;
    }
    return path.startsWith("/api/memory/status") ? statusBody() : null;
  }),
  useStore: () => ({ state: engineStatus.state ?? { bots: [], groups: [], appSettingsAnchor: null, config: {} },
    dispatch: (action: Parameters<typeof reducer>[1]) => { if (engineStatus.state) engineStatus.state = reducer(engineStatus.state, action); } }),
}));
vi.mock("@/lib/use-surface", () => ({ useDesktopSurface: () => true }));
const { MemorySettings } = await import("./MemorySettings");
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const pack = (locale: string) => JSON.parse(readFileSync(join(process.cwd(), "src", "locales", `${locale}.json`), "utf8")) as Record<string, string>;
const english = pack("en");
const finishedCopy: Record<string, string> = {
  "en": "Memory forgotten. Recalled information that depends on it has been cleared.",
  "de": "Erinnerung vergessen. Davon abhängige abgerufene Informationen wurden gelöscht.",
  "es": "Memoria olvidada. Se ha borrado la información recordada que depende de ella.",
  "fr": "Souvenir oublié. Les informations rappelées qui en dépendaient ont été effacées.",
  "hi": "याद भुला दी गई। उस पर निर्भर याद की गई जानकारी साफ़ कर दी गई।",
  "ja": "メモリを消去しました。それに依存して呼び出された情報も消去されました。",
  "pt-br": "Memória esquecida. As informações recordadas que dependiam dela foram apagadas.",
  "zh": "记忆已忘记。依赖它的已回忆信息已被清除。"
};
const K = "memorySettings.forgetHeld.";
// MAIN q1026-copyreview2 r3: the approved text, quoted. A backup folder is listed by name and never opened
// (server/memory/forget-one.ts), so every language says it "may still have" the words.
const RESCUE: Record<string, [folder: string, file: string]> = {
  en: ["A safety copy of your chats from {date} may still have these words. It is in {place}. Delete that folder yourself when you no longer need it.",
    "This file may be the only copy of some notes: {place}."],
  de: ["Eine Sicherung deiner Chats vom {date} enthält diesen Text möglicherweise noch. Du findest sie hier: {place}. Lösche den Ordner selbst, wenn du ihn nicht mehr brauchst.",
    "Diese Datei enthält möglicherweise die einzige Kopie einiger Notizen: {place}."],
  es: ["Una copia de respaldo de tus chats del {date} podría contener todavía estas palabras. Está en {place}. Elimina tú esa carpeta cuando ya no la necesites.",
    "Este archivo podría contener la única copia de algunas notas: {place}."],
  fr: ["Une copie de secours de tes discussions du {date} pourrait encore contenir ces mots. Elle se trouve ici : {place}. Supprime toi-même ce dossier quand tu n’en as plus besoin.",
    "Ce fichier pourrait contenir la seule copie de certaines notes : {place}."],
  hi: ["{date} की आपकी चैट की बैकअप कॉपी में ये शब्द शायद अब भी हैं। वह {place} में है। जब उस फ़ोल्डर की ज़रूरत न हो, उसे खुद मिटाएँ।",
    "कुछ नोटों की इकलौती कॉपी शायद इस फ़ाइल में है: {place}।"],
  ja: ["{date}のチャットのバックアップには、この言葉がまだ残っているかもしれません。場所は{place}です。不要になったら、そのフォルダーを自分で削除してください。",
    "このファイルが、一部のノートの唯一のコピーかもしれません：{place}。"],
  "pt-br": ["Uma cópia de segurança das suas conversas de {date} ainda pode conter essas palavras. Ela está em {place}. Exclua você mesmo essa pasta quando não precisar mais dela.",
    "Este arquivo pode conter a única cópia de algumas notas: {place}."],
  zh: ["你在 {date} 的聊天备份可能仍包含这些内容。位置是 {place}。不再需要时，请自行删除该文件夹。",
    "此文件可能是某些笔记的唯一副本：{place}。"],
};
afterEach(async () => { await setLocale("en"); });

it.each([
  { locale: "en", title: "A forget isn't finished", button: "Finish now", openText: "Fuigo is still open.", uncheckedText: "Murage could not check whether Fuigo is open." },
  { locale: "es", title: "Un olvido no ha terminado", button: "Terminar ahora", openText: "Fuigo sigue abierto.", uncheckedText: "Murage no pudo comprobar si Fuigo está abierto." },
])("offers one Finish now for a deleted chat and clears the notice only after the server clears it ($locale)", async ({ locale, title, button, openText, uncheckedText }) => {
  await setLocale(locale);
  held = false;
  outstanding = true;
  posts.length = 0;
  const open = engineOwed("engine-open"), unchecked = engineOwed("engine-unchecked");
  engineStatus.state = reducer(initialState, { type: "deletionOwed", notices: [open], rev: 1 });
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const card = () => [...container.querySelectorAll(`section[aria-label="${title}"]`)].find(section => section.textContent?.includes(button)) ?? null;
  const buttons = () => [...(card()?.querySelectorAll("button") ?? [])];
  try {
    await act(async () => { root.render(createElement(MemorySettings, {})); });
    expect.soft(container.querySelectorAll('section[role="alert"]')).toHaveLength(2);
    expect(buttons().map(element => element.textContent)).toEqual([button]);
    expect(card()?.textContent).toContain(openText);
    engineStatus.reply = { notices: [unchecked], rev: 2, result: { finished: [], unchanged: false } };
    await act(async () => { buttons()[0]!.click(); });
    await act(async () => { root.render(createElement(MemorySettings, {})); });
    expect(posts.filter(path => path === "/api/deletions/retry" || path.startsWith("forget"))).toEqual(["/api/deletions/retry"]);
    expect(card()?.textContent).toContain(uncheckedText);
    expect(buttons().map(element => element.textContent)).toEqual([button]);
    const kept = "Codex's private copy of this conversation";
    const place = "Codex's history on this computer";
    engineStatus.reply = { notices: [], rev: 3, result: { finished: [], unchanged: false, leftovers: [{ what: kept, where: place }] } };
    await act(async () => { buttons()[0]!.click(); });
    await act(async () => { root.render(createElement(MemorySettings, {})); });
    expect(posts.filter(path => path === "/api/deletions/retry" || path.startsWith("forget"))).toEqual(["/api/deletions/retry", "/api/deletions/retry"]);
    expect(card()).toBeNull();
    expect.soft(container.textContent).toContain(kept);
    expect.soft(container.textContent).toContain(place);
    const forgetRetry = [...container.querySelectorAll("button")].find(element => element.textContent === pack(locale)[K + "retry"]);
    expect(forgetRetry).toBeDefined();
    outstanding = false;
    await act(async () => forgetRetry!.click());
    expect(posts.filter(path => path === "/api/deletions/retry" || path.startsWith("forget"))).toEqual(["/api/deletions/retry", "/api/deletions/retry", "forget-retry"]);
    expect(container.textContent).toContain(kept);
  } finally {
    await act(async () => root.unmount());
    engineStatus.state = undefined;
    engineStatus.reply = null;
    outstanding = false;
    held = true;
    container.remove();
  }
});

it.each(["en", "de", "es", "fr", "hi", "ja", "pt-br", "zh"])("SR22 the Settings > Memory card (%s): names the held bots and why, Try again runs the pass and explains what was forgotten", async (locale) => {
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
    expect({ button: button !== undefined, posts: posts.filter(action => action.startsWith("forget")), finished: (container.textContent ?? "").includes(finishedCopy[locale]!), card: container.querySelector('section[role="alert"]') !== null },
      `SR22 Try again (${locale})`).toEqual({ button: true, posts: ["forget-retry"], finished: true, card: false });
  } finally { await act(async () => root.unmount()); container.remove(); }
});

it.each(["en", "de", "es", "fr", "hi", "ja", "pt-br", "zh"])("H130-status-%s names safety copies after restart without pausing any bot", async locale => {
  held = false;
  rescue = true;
  await setLocale(locale);
  const own = pack(locale);
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(createElement(MemorySettings, {})); });
    const text = () => container.querySelector('section[role="alert"]')?.textContent ?? "";
    const folder = own["memoryNotes.rescueFolder"]?.replace("{date}", "2026-01-02").replace("{place}", "archive-rescue-2026");
    const file = own["memoryNotes.rescueFile"]?.replace("{place}", "memcore.db.corrupt-1740000000000");
    const [approvedFolder, approvedFile] = RESCUE[locale]!;
    const before = text();
    await act(async () => { container.querySelector<HTMLButtonElement>('section[role="alert"] button')?.click(); });
    const after = text();
    expect({ folder: before.includes(folder ?? "\0"), file: before.includes(file ?? "\0"), stillOwed: after.includes("archive-rescue-2026"),
      finished: container.textContent?.includes(own[K + "finished"]!) || container.textContent?.includes(finishedCopy[locale]!),
      approvedFolder: before.includes(approvedFolder.replace("{date}", "2026-01-02").replace("{place}", "archive-rescue-2026")),
      approvedFile: before.includes(approvedFile.replace("{place}", "memcore.db.corrupt-1740000000000")) }, `H130-status-${locale}`)
      .toEqual({ folder: true, file: true, stillOwed: true, finished: false, approvedFolder: true, approvedFile: true });
  } finally { rescue = false; await act(async () => root.unmount()); container.remove(); }
});

it("H130-log-card Try again reports a busy log until the last debt clears", async () => {
  held = true; rescue = true;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const retry = () => container.querySelector<HTMLButtonElement>('section[role="alert"] button')?.click();
  const finished = () => container.textContent?.includes(finishedCopy.en!);
  try {
    await act(async () => { root.render(createElement(MemorySettings, {})); });
    rescue = false; diskLog = true;
    await act(async () => { retry(); });
    const busy = { finished: finished() || container.textContent?.includes(english[K + "finished"]!), reason: container.textContent?.includes(english[K + "reasonOther"]!) };
    diskLog = false;
    await act(async () => { retry(); });
    expect({ busy, finished: finished() }, "H130-log-card").toEqual({ busy: { finished: false, reason: true }, finished: true });
  } finally { rescue = false; diskLog = false; await act(async () => root.unmount()); container.remove(); }
});

it("notebook notice 1", async () => {
  const { forgetLeft } = await import("@/lib/memory-notes");
  expect.soft(forgetLeft({ derivedCleanup: "pending" })).toBe(english[K + "title"]);
  for (const result of [{ derivedCleanup: "failed" }, { stored: false }, { done: false }, { pending: ["turn"] }])
    expect.soft(forgetLeft(result)).toBe(english[K + "title"]);
  expect(forgetLeft({ derivedCleanup: "complete" })).toBeUndefined();
  expect(english["memoryReview.forgotten"]).toBe("Memory forgotten. Recalled information that depends on it has been cleared.");
});

it("notebook notice 5", async () => {
  held = true;
  outstanding = true;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => { root.render(createElement(MemorySettings, {})); });
    await act(async () => { container.querySelector<HTMLButtonElement>('section[role="alert"] button')!.click(); });
    expect.soft(container.textContent).not.toContain(finishedCopy.en!);
    expect(container.textContent).toContain(english[K + "title"]);
  } finally { outstanding = false; await act(async () => root.unmount()); container.remove(); }
});

it("offers a computer restart only while an earlier turn is pending", async () => {
  const { ForgetHeldCard } = await import("./MemorySettings");
  const container = document.createElement("div");
  const root = createRoot(container);
  try {
    for (const restartRequired of [true, false]) {
      const held = { all: false, bots: [], pending: ["turn"], restartRequired };
      await act(async () => root.render(createElement(ForgetHeldCard, { held, busy: false, onRetry: () => {} })));
      expect(container.textContent?.includes("Restart")).toBe(restartRequired);
      expect(container.querySelector("button")?.disabled).toBe(false);
    }
  } finally { await act(async () => root.unmount()); }
});

it("closing older requests requires a separate confirmation and leaves no success claim", async () => {
  review = true; held = false; posts.length = 0;
  const container = document.createElement("div"), root = createRoot(container);
  const click = async (label: string) => {
    const button = Array.from(container.querySelectorAll("button")).find(item => item.textContent === label);
    expect(button).toBeDefined();
    await act(async () => button!.click());
  };
  try {
    await act(async () => root.render(createElement(MemorySettings, {})));
    await click("Try again");
    await click("Review earlier requests");
    expect(container.textContent).toContain("Bots may read");
    await click("Cancel");
    expect(review).toBe(true);
    await click("Review earlier requests");
    await click("Close earlier requests");
    expect(posts.filter(action => action === "forget-retry")).toHaveLength(2);
    expect(review).toBe(false);
    expect(container.textContent).toContain("Earlier requests closed. Notebook files were left unchanged.");
    expect(container.textContent).not.toContain(finishedCopy.en!);
  } finally { review = false; await act(async () => root.unmount()); }
});
