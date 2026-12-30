// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// secret-scan: fixture (fake addresses and fake passwords)
// H41: the bot's own-mailbox card on the bot's Email settings page. The real BotEmailSectionHost, jsdom typing and clicks; the server
// answers are the shapes owner-routes.ts returns for GET /api/email/bots/:id (the local mailbox panel) and /mailbox.
import { act, createElement as h } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount, settle } from "../testing/dom-harness";
import { BotEmailSectionHost } from "./BotEmailSettings";
import type { EmailStatusView } from "../../shared/email-copy.ts";
import fixtures from "../../server/email/owner-view-fixtures.json";

type Call = { path: string; method: string; body: Record<string, unknown> | undefined };
const fixture = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("../state/store", async original => ({ ...await original<typeof import("../state/store")>(), useStore: () => ({ state: { config: null, bots: [] }, dispatch: vi.fn() }), api: fixture.api }));
vi.mock("@/lib/use-surface", async original => ({ ...await original<typeof import("@/lib/use-surface")>(), useDesktopSurface: () => true }));
vi.mock("@/lib/bot-email", async original => ({ ...await original<typeof import("@/lib/bot-email")>(),
  useEmailStatus: () => ({ kind: "on", view: { removing: [], ...structuredClone(fixtures.homeView) } as unknown as EmailStatusView }) }));

const BOT = { id: "b1", name: "Juniper", threadId: "thread-b1" };
const CONNECTED = { inboxId: "mbx_1", address: "desk@example.test", hasPassword: true, read: true, state: "active", sentPath: null };
const panel = (mailbox: typeof CONNECTED) => ({ botId: "b1", botName: BOT.name, state: null, address: mailbox.address, chip: null, panelLine: null, failure: null,
  policy: "ask", policyPending: false, trusted: [], blocked: [], activity: [], waiting: 0, pauseReason: null, filtered: [], mailbox });
const calls: Call[] = [];
let current: typeof CONNECTED | null;
beforeAll(() => { restore = installDOMHarness(); });
let restore: () => void;
afterAll(() => restore());
beforeEach(() => {
  calls.length = 0;
  fixture.api.mockReset().mockImplementation(async (path: string, init?: RequestInit) => {
    const call: Call = { path, method: init?.method ?? "GET", body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined };
    calls.push(call);
    if (path === "/api/email/bots/b1/mailbox") return { mailbox: current };
    if (path === "/api/email/bots/b1") return current ? panel(current) : { botId: "b1", botName: BOT.name, state: null, address: null, trusted: [], blocked: [], activity: [], filtered: [], waiting: 0 };
    if (path === "/api/email/bots/b1/mailbox/connect") { current = CONNECTED; return { mailbox: current }; }
    if (path === "/api/email/bots/b1/mailbox/disconnect") { current = null; return { mailbox: null }; }
    return {};
  });
  vi.spyOn(window, "confirm").mockReturnValue(true);
});
afterEach(async () => { cleanup(); await settle(); document.body.replaceChildren(); vi.restoreAllMocks(); });

const card = () => document.querySelector('[data-testid="bot-mailbox"]') as HTMLElement | null;
const buttonIn = (scope: Element | null, label: string) => [...(scope?.querySelectorAll("button") ?? [])].find(item => item.textContent === label) as HTMLButtonElement | undefined;
const posts = () => calls.filter(call => call.method === "POST").map(call => [call.path, call.body]);
async function type(el: Element | null | undefined, value: string) {
  if (!el) return; // a missing field types nothing; the post assertion below records it
  const proto = el instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
    el!.dispatchEvent(new Event(el instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
}
const input = (scope: Element | null, label: string) => [...(scope?.querySelectorAll("label") ?? [])].find(item => item.textContent?.startsWith(label))?.querySelector("input, select");
async function open() { mount(h(BotEmailSectionHost, { bot: BOT })); await settle(); await settle(); await settle(); }

it("H41 DOM a connected mailbox shows its own card (no Flux address lists) and Disconnect posts the inbox", async () => {
  current = CONNECTED;
  await open();
  const shown = [card()?.querySelector('[data-testid="bot-mailbox-state"]')?.textContent, !!buttonIn(card(), "Disconnect"),
    !!document.querySelector('[data-testid="bot-email-trusted"]'), document.querySelector('[role="alert"]')?.textContent ?? null];
  await act(async () => { buttonIn(card(), "Disconnect")?.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
  await settle(); await settle();
  expect([...shown, posts()]).toEqual(["Connected to desk@example.test.", true, false, null, [["/api/email/bots/b1/mailbox/disconnect", { inboxId: "mbx_1" }]]]);
});

it("H41 DOM the connect form posts host, port, TLS/STARTTLS, password and the read switch", async () => {
  current = null;
  await open();
  expect(card()?.querySelector('input[type="password"]')?.closest("label")?.previousElementSibling?.textContent)
    .toBe("For Outlook.com or Microsoft 365 mail, sign in to Flux Router first, then open Connected apps and search for Outlook. If your work account needs approval, ask your Microsoft 365 admin to approve the Outlook permissions shown at sign-in. Then try connecting again.");
  const imap = card()?.querySelector('[data-testid="bot-mailbox-imap"]') ?? null, smtp = card()?.querySelector('[data-testid="bot-mailbox-smtp"]') ?? null;
  await type(input(card(), "Email address"), "desk@example.test");
  await type(input(card(), "Password or app password"), "fixture pass word");
  await type(input(imap, "Server"), "imap.example.test");
  await type(input(smtp, "Server"), "smtp.example.test");
  await type(input(smtp, "Port"), "587");
  await type(input(smtp, "Security"), "starttls");
  await act(async () => { buttonIn(card(), "Connect")?.closest("form")?.requestSubmit(); });
  await settle(); await settle();
  expect([posts(), card()?.querySelector('[data-testid="bot-mailbox-state"]')?.textContent]).toEqual([[["/api/email/bots/b1/mailbox/connect", {
    address: "desk@example.test", password: "fixture pass word", read: true,
    imap: { host: "imap.example.test", port: 993, security: "tls" }, smtp: { host: "smtp.example.test", port: 587, security: "starttls" } }]],
    "Connected to desk@example.test."]);
});
