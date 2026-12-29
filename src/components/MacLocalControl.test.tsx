// @vitest-environment jsdom
// MAC LAUNCH PROMPT: the owner's click on the Mac card is what asks macOS (launch never does).
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale } from "@/lib/i18n";
import { MacLocalControl } from "./MacLocalControl";

let reasonCode = "permissions-required";
let messageKey: string | undefined;
vi.mock("./DesktopCapabilities", () => ({
  useDesktopCapabilities: () => ({ capabilities: { host: { platform: "darwin" }, localComputer: { available: false, reasonCode, messageKey } } }),
}));

const calls: string[] = [];
let root: Root, host: HTMLDivElement;
const button = (name: string) => {
  const found = [...document.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === name);
  expect(found, `button ${name}`).toBeDefined();
  return found!;
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  calls.length = 0;
  reasonCode = "permissions-required";
  messageKey = undefined;
  (window as unknown as { muragebox: unknown }).muragebox = {
    localControl: { enable: async () => { calls.push("enable"); }, retry: async (options?: { grant?: boolean }) => { calls.push(options?.grant === false ? "retry:no-grant" : "retry"); } },
    permOpenSettings: async (pane: string) => { calls.push(`open:${pane}`); },
  };
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  await setLocale("en");
  document.body.replaceChildren();
  delete (window as unknown as { muragebox?: unknown }).muragebox;
});

describe("MacLocalControl owner click", () => {
  it("Open System Settings asks macOS once (enable) before the panes open", async () => {
    await act(async () => root.render(createElement(MacLocalControl)));
    expect(calls).toEqual([]);
    await act(async () => button("Open System Settings").click());
    expect(calls).toEqual(["enable", "open:accessibility", "open:screen"]);
  });
  it("coming back from System Settings re-reads without asking again", async () => {
    await act(async () => root.render(createElement(MacLocalControl)));
    await act(async () => button("Open System Settings").click());
    calls.length = 0;
    await act(async () => { window.dispatchEvent(new Event("focus")); });
    expect(calls).toEqual(["retry:no-grant"]);
  });
  it("Retry is the owner's click and calls retry once", async () => {
    await act(async () => root.render(createElement(MacLocalControl)));
    await act(async () => button("Try again").click());
    expect(calls).toEqual(["retry"]);
  });
  it("SR18 Mac: a driver whose exit was not confirmed shows the shipped driver-stuck sentence, not the grant card", async () => {
    reasonCode = "driver-stuck";
    await act(async () => root.render(createElement(MacLocalControl)));
    expect(host.textContent).toBe("Computer control's driver didn't stop when asked. Restart Murage to use Local control again.");
  });
  it.each([
    ["en", "A computer action didn't finish, and Murage can't restart CuaDriver itself. Quit CuaDriver, then restart Murage."],
    ["de", "Eine Computeraktion wurde nicht abgeschlossen und Murage kann CuaDriver nicht selbst neu starten. Beende CuaDriver und starte Murage dann neu."],
    ["es", "Una acción en el equipo no terminó y Murage no puede reiniciar CuaDriver por sí solo. Cierra CuaDriver y luego reinicia Murage."],
    ["fr", "Une action sur l’ordinateur ne s’est pas terminée et Murage ne peut pas redémarrer CuaDriver lui-même. Quitte CuaDriver, puis redémarre Murage."],
    ["hi", "कंप्यूटर पर एक कार्रवाई पूरी नहीं हुई और Murage खुद CuaDriver को फिर शुरू नहीं कर सकता। CuaDriver बंद करें, फिर Murage फिर शुरू करें।"],
    ["ja", "コンピューターの操作が完了せず、MurageからCuaDriverを再起動できません。CuaDriverを終了してからMurageを再起動してください。"],
    ["pt-br", "Uma ação no computador não terminou, e o Murage não consegue reiniciar o CuaDriver por conta própria. Feche o CuaDriver e depois reinicie o Murage."],
    ["zh", "一个电脑操作未能完成，Murage 无法自行重启 CuaDriver。请退出 CuaDriver，然后重启 Murage。"],
  ])("W9 SR18a renders the external driver recovery message in %s", async (locale, wording) => {
    reasonCode = "driver-stuck";
    messageKey = "computer.localControl.attachDriverStuck";
    await setLocale(locale);
    await act(async () => root.render(createElement(MacLocalControl)));
    expect(host.textContent, locale).toBe(wording);
  });
});
