// @vitest-environment jsdom
// Boot tolerance D2 (docs/designs/boot-tolerance/ACCEPTANCE.md): the Inbox says a nearly full disk in the owner's language, in both modes, and the
// read-only line carries the existing relaunch action as "Restart Murage" (or the quit-and-reopen fallback when that action is missing or rejects).
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Inbox } from "./Inbox";
import { setLocale } from "@/lib/i18n";
import { en } from "@/locales";

const mocks = vi.hoisted(() => ({ page: {} as Record<string, unknown> }));
vi.mock("@/state/store", () => ({ api: vi.fn(async () => mocks.page), useStoreIfAny: () => undefined }));

const LOCALES = ["en", "de", "es", "fr", "hi", "ja", "pt-br", "zh"] as const;
const KEYS = ["ux.l2b.disk.section", "ux.l2b.disk.readOnly", "ux.l2b.disk.refusing", "ux.l2b.disk.restart", "ux.l2b.disk.restartFallback"] as const;
const emptyPage = { items: [], total: 0, unread: 0, decisions: 0, questions: 0, page: 0, pageSize: 25 };
let root: Root, host: HTMLDivElement;
const settle = async () => { await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); }); };
const render = async (diskLow: { mode: string } | undefined) => {
  // a fresh mount each time: the Inbox keeps the page it first read
  await act(async () => root.unmount()); document.body.replaceChildren(); host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  mocks.page = { ...emptyPage, ...(diskLow ? { diskLow } : {}) };
  await act(async () => root.render(createElement(Inbox, { onOpen: () => {}, onClose: () => {} } as never)));
  await settle();
};
const card = () => document.querySelector<HTMLElement>("[data-disk-low]");

function expectDiskCopy(words: Record<string, string>, line: string) {
  const message = words[line]!;
  const end = message.search(/[.।。]/);
  const title = words["ux.face-g6c.err.disk.title"] ?? message.slice(0, end);
  const body = line === "ux.l2b.disk.readOnly" && words["ux.face-g6c.err.disk.text"]
    || message.slice(end + 1).trimStart();
  expect(card()?.querySelector("h3")?.textContent).toBe(title);
  expect(card()?.textContent).toContain(body);
}

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement("div"); document.body.append(host); root = createRoot(host);
});
afterEach(async () => { await act(async () => root.unmount()); document.body.replaceChildren(); delete (window as { muragebox?: unknown }).muragebox; await setLocale("en"); vi.restoreAllMocks(); });

describe("the Inbox disk line", () => {
  it("renders each mode in every locale, with the restart button", async () => {
    for (const code of LOCALES) {
      await act(async () => { await setLocale(code); });
      const words = code === "en" ? en : ((await import(`@/locales/${code}.json`)).default as Record<string, string>);
      for (const [mode, line] of [["read-only", "ux.l2b.disk.readOnly"], ["refusing", "ux.l2b.disk.refusing"]] as const) {
        await render({ mode });
        expect(card()?.getAttribute("data-disk-low"), `${code} ${mode}: card present`).toBe(mode);
        expectDiskCopy(words, line);
        expect(document.body.textContent, `${code} ${mode} title`).toContain(words["ux.l2b.disk.section"]);
        expect(document.body.textContent, `${code} ${mode}: no raw key`).not.toMatch(/ux\.l2b\.disk\./);
        const buttons = card()!.querySelectorAll("button");
        expect(buttons.length, `${code} ${mode} restart button`).toBe(mode === "read-only" ? 1 : 0);
        if (mode === "read-only") expect(buttons[0]!.textContent?.trim()).toBe(words["ux.l2b.disk.restart"]);
        if (code !== "en") for (const key of KEYS) expect(words[key], `${code} ${key} is translated`).not.toBe(en[key]);
      }
    }
  });

  // q1025-cloudcopy (MAIN-RULING 2026-12-06T17:52:12Z (1)): a page a Cloud home served (its murage-home-id meta tag, cloud-workspace.ts isCloudHome)
  // says to press Fix it on the Murage Cloud page, never to restart Murage, in every locale; the desktop line stays as it was.
  it("on a Cloud home the read-only line says Fix it on the Murage Cloud page, in every locale", async () => {
    const meta = document.createElement("meta"); meta.name = "murage-home-id"; meta.content = "fixture-home";
    try {
      for (const cloud of [false, true]) {
        if (cloud) document.head.append(meta); else meta.remove();
        for (const code of LOCALES) {
          await act(async () => { await setLocale(code); });
          const words = code === "en" ? en : ((await import(`@/locales/${code}.json`)).default as Record<string, string>);
          await render({ mode: "read-only" });
          const text = card()?.textContent ?? "";
          expect(card()?.getAttribute("data-disk-low"), `${code} cloud=${cloud}: card present`).toBe("read-only");
          if (cloud) expect(text, `${code}: no restart line on a Cloud home`).not.toContain(words["ux.l2b.disk.readOnly"]);
          expectDiskCopy(words, cloud ? "ux.l2b.disk.readOnlyCloud" : "ux.l2b.disk.readOnly");
          if (cloud && code !== "en") expect(words["ux.l2b.disk.readOnlyCloud"], `${code} is translated`).not.toBe(en["ux.l2b.disk.readOnlyCloud"]);
          // MAIN-RULING 2026-12-06T19:45:16Z (2): a Cloud home has no Restart Murage button, so its quit-and-open fallback can never show either
          expect([...card()!.querySelectorAll("button")].map(button => button.textContent?.trim()), `${code} cloud=${cloud}: the restart button`).toEqual(cloud ? [] : [words["ux.l2b.disk.restart"]]);
        }
      }
      expect(en["ux.l2b.disk.readOnlyCloud"]).toBe("Your disk is almost full. Chats are read-only. Free some space, then press Fix it on your Murage Cloud page.");
    } finally { meta.remove(); }
  });

  it("on a Cloud home no quit-and-open fallback shows, even with no relaunch action", async () => {
    const meta = document.createElement("meta"); meta.name = "murage-home-id"; meta.content = "fixture-home";
    try {
      for (const cloud of [false, true]) {
        if (cloud) document.head.append(meta); else meta.remove();
        await render({ mode: "read-only" });
        for (const button of card()!.querySelectorAll("button")) await act(async () => { button.click(); });
        await settle();
        expect(card()!.querySelector("[role=alert]")?.textContent ?? null, `cloud=${cloud}: the fallback line`).toBe(cloud ? null : en["ux.l2b.disk.restartFallback"]);
      }
    } finally { meta.remove(); }
  });

  it("shows nothing when the server says nothing", async () => {
    await render(undefined);
    expect(card()).toBeNull();
  });

  it("the button calls the relaunch action once", async () => {
    const relaunch = vi.fn(async () => {});
    (window as { muragebox?: unknown }).muragebox = { restartForFluxKey: relaunch };
    await render({ mode: "read-only" });
    await act(async () => { card()!.querySelector("button")!.click(); });
    expect(relaunch).toHaveBeenCalledTimes(1);
    expect(card()!.textContent).not.toContain(en["ux.l2b.disk.restartFallback"]);
  });

  it("without the relaunch action, or when it rejects, the line says to quit and reopen", async () => {
    await render({ mode: "read-only" });
    await act(async () => { card()!.querySelector("button")!.click(); });
    expect(card()!.textContent).toContain(en["ux.l2b.disk.restartFallback"]);
    const relaunch = vi.fn(async () => { throw new Error("relaunch failed"); });
    (window as { muragebox?: unknown }).muragebox = { restartForFluxKey: relaunch };
    await render({ mode: "read-only" });
    await act(async () => { card()!.querySelector("button")!.click(); });
    await settle();
    expect(relaunch).toHaveBeenCalledTimes(1);
    expect(card()!.textContent).toContain(en["ux.l2b.disk.restartFallback"]);
  });
});
