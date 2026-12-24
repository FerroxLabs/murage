// @vitest-environment jsdom
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Notify me v2, item 2: one request card on every surface that shows it (popover, pill, bubble, dock). One orange Allow,
// Open as a text link at the end of the row, and Reply swaps the button row for field + Send + Cancel.
import { readFileSync } from "node:fs";
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setLocale, t } from "@/lib/i18n";
import type { AttentionItems, AttentionWindowBridge } from "./bridge";
import { AttentionPanel } from "./AttentionPanel";
import { Pill } from "../pill/Pill";
import { Bubble } from "../float/Bubble";
import { Dock } from "../float/Dock";

let root: Root, container: HTMLDivElement, bridge: AttentionWindowBridge, data: AttentionItems, rev = 0;
const card = () => container.querySelector<HTMLElement>("article.attention-card")!;
const cardButtons = () => [...card().querySelectorAll("button")];
const cardButton = (label: string) => cardButtons().find(node => node.textContent === label);
const press = async (node: HTMLElement | undefined) => { expect(node).toBeDefined(); await act(async () => { node!.click(); }); };

// inline: the field takes focus by itself. The pill as shipped (no replyFocusToken: typing gated off until DESIGN item 3) hands Reply to Murage.
type Surface = { name: string; open: "trayPanel.open" | "pill.open"; inline: boolean; mount: () => Promise<void> };
const render = async (element: ReactElement) => { await act(async () => { root.render(element); }); };
const surfaces: Surface[] = [
  { name: "popover", open: "trayPanel.open", inline: true, mount: () => render(<AttentionPanel />) },
  { name: "pill", open: "pill.open", inline: false, mount: async () => {
    data.pill = { state: "expanded", count: 1, toggleToken: "toggle" };
    await render(<Pill />);
  } },
  { name: "bubble", open: "trayPanel.open", inline: true, mount: async () => {
    data.bots = [{ key: "b", name: "Beta", state: "needs-you", openToken: "beta-open", item: data.items[0]! }];
    await render(<Bubble />); await press(container.querySelector<HTMLButtonElement>(".float-bot")!);
  } },
  { name: "dock", open: "trayPanel.open", inline: true, mount: async () => {
    data.bots = [{ key: "a", name: "Alpha", state: "idle", openToken: "alpha-open", item: null },
      { key: "b", name: "Beta", state: "needs-you", openToken: "beta-open", item: data.items[0]! }];
    await render(<Dock />); await press(container.querySelectorAll<HTMLButtonElement>(".float-bot")[1]);
  } },
];

beforeEach(async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true }); await setLocale("en");
  rev = 0;
  data = { ok: true, rev: 0, openToken: "app", running: [], receipts: [], chief: null,
    items: [{ cardId: "card", display: { botName: "Beta", title: "Read notes", willRun: "cat notes.txt" }, level: "", openToken: "card-open", actionToken: "card-action" }] };
  bridge = { items: vi.fn(async () => ({ ...data, rev: ++rev })), act: vi.fn(async () => ({ ok: true })), open: vi.fn(async () => ({ ok: true })),
    sendToChief: vi.fn(async () => ({ ok: true })), sendToPinned: vi.fn(async () => ({ ok: true })), pauseAutomations: vi.fn(async () => ({ ok: true })),
    hideForAnHour: vi.fn(async () => ({ ok: true })), setExpanded: vi.fn(async () => ({ ok: true })), onChange: vi.fn(() => vi.fn()) };
  window.attentionWindow = bridge; container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); delete window.attentionWindow; });

describe.each(surfaces)("request card on the $name", surface => {
  it("has exactly one primary button, Allow, and Open as the last item, styled as a link", async () => {
    await surface.mount();
    const primaries = [...card().querySelectorAll(".attention-primary")];
    expect(primaries.map(node => node.textContent)).toEqual([t("trayPanel.allow")]);
    for (const label of ["trayPanel.deny", "trayPanel.reply"] as const) expect(cardButton(t(label))!.className).not.toContain("attention-primary");
    const open = cardButton(t(surface.open))!;
    expect(open.classList.contains("attention-link")).toBe(true);
    expect(open.parentElement!.lastElementChild).toBe(open);
    await press(open); expect(bridge.open).toHaveBeenCalledWith("card-open"); expect(bridge.act).not.toHaveBeenCalled();
  });

  it.runIf(!surface.inline)("Reply hands the request to Murage and shows no field", async () => {
    await surface.mount();
    await press(cardButton(t("trayPanel.reply")));
    expect(bridge.open).toHaveBeenCalledExactlyOnceWith("card-open"); expect(card().querySelector("textarea")).toBeNull();
  });

  it.runIf(surface.inline)("Reply swaps the button row for field, primary Send and Cancel; Cancel brings the row back and discards the words", async () => {
    await surface.mount();
    await press(cardButton(t("trayPanel.reply")));
    for (const label of ["trayPanel.allow", "trayPanel.deny", "trayPanel.reply", surface.open] as const) expect(cardButton(t(label))).toBeUndefined();
    const row = card().querySelector<HTMLElement>(".attention-reply-row")!;
    expect(row).not.toBeNull();
    const field = row.querySelector("textarea")!;
    expect(field.labels?.[0]?.textContent).toBe(t("trayPanel.replyLabel"));
    expect([...row.querySelectorAll("button")].map(node => [node.textContent, node.classList.contains("attention-primary")]))
      .toEqual([[t("trayPanel.sendReply"), true], [t("projects.common.cancel"), false]]);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "Not now");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await press(cardButton(t("projects.common.cancel")));
    expect(card().querySelector("textarea")).toBeNull();
    expect(cardButton(t("trayPanel.allow"))).toBeDefined();
    expect(document.activeElement).toBe(cardButton(t("trayPanel.reply")));
    expect(bridge.act).not.toHaveBeenCalled();
    // Reply works again after Cancel, with an empty field.
    await press(cardButton(t("trayPanel.reply")));
    expect(card().querySelector("textarea")!.value).toBe("");
  });
});

describe("request card styles", () => {
  // The rules the classes above select; the token values themselves live in src/styles.css for both skins.
  // Every block for exactly this selector, joined: a later block overrides an earlier one, so the last declaration wins.
  const rule = (selector: string) => [...readFileSync("src/attention-ui/attention-panel.css", "utf8").replace(/\s+/g, " ")
    .matchAll(new RegExp(`(?:^|\\}) ?${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{([^}]*)\\}`, "g"))].map(match => match[1]).join(" ");
  const last = (selector: string, property: string) => [...rule(selector).matchAll(new RegExp(`(?:^|;) ?${property}: ([^;]+);`, "g"))].at(-1)?.[1];
  it("Allow and Send are filled orange, Open is accent text, the reply field is inset with a 2 px focus ring", () => {
    expect(rule(".attention-panel .attention-primary")).toMatch(/background: var\(--color-accent\);.*border-color: var\(--color-accent-border\);.*color: var\(--color-accent-ink\);/);
    expect(rule(".attention-panel .attention-link")).toMatch(/background: none;.*color: var\(--color-accent-text\);/);
    expect(last(".attention-card", "border-radius")).toBe("var(--radius-xl)");
    expect(rule(".attention-panel .attention-reply-row textarea:focus-visible")).toContain("outline: 2px solid var(--color-focus)");
  });
});
