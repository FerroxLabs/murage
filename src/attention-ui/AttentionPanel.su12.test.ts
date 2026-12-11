// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// SU12(c) (SWEEP-1210 uideadend): a refused Allow/Deny on the tray quick panel left Allow, Deny and Reply disabled for good, because the
// single-use action token was spent and nothing read the card again. The bridge here behaves as the host does
// (electron/attention-window-host.mjs mints a fresh actionToken on every read; a token answers once): after one refusal the panel must
// re-read, the buttons must come back with the refusal line, and the next Allow must go out under the NEW token.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AttentionPanel } from "./AttentionPanel";
import { setLocale, t } from "@/lib/i18n";
import type { AttentionItems, AttentionWindowBridge } from "./bridge";

let root: Root, container: HTMLDivElement, bridge: AttentionWindowBridge;
let reads = 0;
const used = new Set<string>();
const button = (label: string) => [...container.querySelectorAll("button")].find(node => node.textContent === label)!;
const items = async (): Promise<AttentionItems> => {
  reads++;
  return { ok: true, rev: reads, openToken: `app-${reads}`, items: [{ cardId: "card", display: { botName: "Chief", title: "Read notes", willRun: "cat notes.txt" }, level: "", actionToken: `action-${reads}`, openToken: `open-${reads}` }], running: [], receipts: [], chief: { name: "Chief" } };
};
beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  await setLocale("en");
  reads = 0; used.clear();
  let refuseNext = true;
  bridge = { items: vi.fn(items), open: vi.fn(async () => ({ ok: true })),
    act: vi.fn(async (token: string) => {
      if (used.has(token)) return { ok: false, reason: "unknown" };
      used.add(token);
      if (refuseNext) { refuseNext = false; return { ok: false, reason: "locked" }; }
      return { ok: true };
    }),
    sendToChief: vi.fn(async () => ({ ok: true })), sendToPinned: vi.fn(async () => ({ ok: true })), pauseAutomations: vi.fn(async () => ({ ok: true })),
    onChange: vi.fn(() => vi.fn()) };
  window.attentionWindow = bridge;
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); delete window.attentionWindow; });

it("SU12(c): after one refused Allow the card is read again, its buttons come back with the line, and Allow goes out under the fresh token", async () => {
  await act(async () => { root.render(createElement(AttentionPanel)); });
  expect(reads).toBe(1);
  await act(async () => { button(t("trayPanel.allow")).click(); });
  expect(bridge.act).toHaveBeenNthCalledWith(1, "action-1", "allow", undefined);
  expect(container.querySelector('[role="alert"]')?.textContent).toBe(t("trayPanel.refusedLocked"));
  expect(button(t("trayPanel.allow")).disabled).toBe(false);
  expect(button(t("trayPanel.deny")).disabled).toBe(false);
  expect(button(t("trayPanel.reply")).disabled).toBe(false);
  await act(async () => { button(t("trayPanel.allow")).click(); });
  expect(bridge.act).toHaveBeenCalledTimes(2);
  expect(bridge.act).toHaveBeenNthCalledWith(2, "action-2", "allow", undefined);
});
