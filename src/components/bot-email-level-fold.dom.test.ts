// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// secret-scan: fixture (fake addresses)
// H34 (MAIN-RULING :20078): the per-inbox "Who can {bot} email without asking?" switch is the Advanced override under the bot's level. It sits
// inside the bot email page's one Advanced fold, closed by default; the old Ask line ("Nothing goes out until you tap Send") is gone because
// the owner's own send in chat goes; the level line comes first. Real BotEmailSection, jsdom clicks, the wire contract's home view fixture.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { BotEmailSection } from "./BotEmailSettings";
import { resetHeldEmailStatus } from "../lib/bot-email";
import { EMAIL_POLICY_COPY, type EmailBotView, type EmailStatusView } from "../../shared/email-copy.ts";
import fixtures from "../../server/email/owner-view-fixtures.json";

const fixture = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("../state/store", async original => ({ ...await original<typeof import("../state/store")>(), useStore: () => ({ state: { config: null, bots: [] }, dispatch: vi.fn() }), api: fixture.api }));

const bot = { id: "b1", name: "Juniper", threadId: "thread-b1" };
const botView: EmailBotView = { botId: "b1", botName: "Juniper", state: "active", address: "juniper@murage.email", chip: null, panelLine: null, failure: null,
  policy: "ask", policyPending: false, dailyCap: false, trusted: [], blocked: [], activity: [], waiting: 0, pauseReason: null };
let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());
beforeEach(() => {
  resetHeldEmailStatus();
  fixture.api.mockReset().mockImplementation(async (path: string) => path.startsWith("/api/email/bots/") ? structuredClone(botView) : {});
});
afterEach(async () => { cleanup(); await settle(); document.body.replaceChildren(); vi.restoreAllMocks(); });

const OLD_ASK = "Nothing goes out until you tap Send";
const fold = () => document.querySelector('[data-settings-advanced]') as HTMLElement | null;
const radios = () => document.querySelector(`[role="radiogroup"][aria-label="${EMAIL_POLICY_COPY.title(bot.name)}"]`);

it("the inbox switch sits inside the one Advanced fold, closed by default; the old Ask line is gone; the level line comes first", async () => {
  const status = { kind: "on" as const, view: structuredClone(fixtures.homeView) as unknown as EmailStatusView };
  mount(h(BotEmailSection, { bot, status }));
  await settle(); await settle();
  // the section rendered (the bot's address is shown), with one fold whose summary is the switch's title
  expect(document.body.textContent).toContain("juniper@murage.email");
  const folds = document.querySelectorAll('[data-settings-advanced]');
  const toggle = fold()?.querySelector("button");
  // closed by default: no switch, no level line and no old Ask line anywhere on the page
  expect({ folds: folds.length, summary: toggle?.textContent?.includes(EMAIL_POLICY_COPY.title(bot.name)), expanded: toggle?.getAttribute("aria-expanded"), radios: radios() === null, oldAsk: document.body.textContent!.includes(OLD_ASK) })
    .toEqual({ folds: 1, summary: true, expanded: "false", radios: true, oldAsk: false });
  await act(async () => { toggle!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await settle();
  // open: the switch is inside the fold's region, the level line before the radios, the new Ask line, never the old one
  const region = fold()!.querySelector('[role="region"]')!;
  const text = region.textContent ?? "";
  expect({ inside: region.contains(radios()), levelFirst: text.includes(EMAIL_POLICY_COPY.levelFirst), radiosAfter: text.indexOf(EMAIL_POLICY_COPY.ask.label) > text.indexOf(EMAIL_POLICY_COPY.levelFirst),
    ask: text.includes("Juniper writes each email and waits until you tap Send. An email you ask for yourself in chat still goes."), oldAsk: document.body.textContent!.includes(OLD_ASK) })
    .toEqual({ inside: true, levelFirst: true, radiosAfter: true, ask: true, oldAsk: false });
});
