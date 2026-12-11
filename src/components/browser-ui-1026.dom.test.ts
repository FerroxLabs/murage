// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// @vitest-environment jsdom
// q1026-browser-ui (MAIN-RULING 2026-12-09T15:56:23Z + :19488, BROWSER-PROTOTYPE-1209 v2, DESIGN-BROWSER-1026 3.1/7): the Browser tab is
// the live view with its controls on top, a "Browses with" tile grid, one connect row only while the chosen mode is not ready, and the
// "If a step needs your screen" select. The Computer tab's Runs on drops the Browser tile; the old Browser-tab clutter is gone.
// Real path: BrowserPanel, the component ComputerPanel.tsx mounts for its Browser tab, with the real api() over a stubbed fetch that
// answers as the server routes do; the server's own setup sentence (server/user-chrome.ts) is the status problem the panel receives.
import { act, createElement as h, StrictMode } from "react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, installDOMHarness, mount } from "../testing/dom-harness";
import { USER_CHROME_SETUP_MESSAGE } from "../../server/user-chrome";
import { extensionProfileForChoice, proposeYourChromeRoute } from "../../server/browser-mode-policy";
import { browserChoiceError } from "../../server/browser-mode-transition";
import { codedBrowserReason } from "../../shared/browser-choice-eligibility";

const forced = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  const state = { ...actual.initialState, config: { surface: "desktop", browserProfiles: [] } };
  return { ...actual, useStore: () => ({ state, dispatch: forced.dispatch }), useStoreIfAny: () => ({ state, dispatch: forced.dispatch }) };
});
const { BrowserPanel } = await import("./BrowserPanel");
const { ComputerDestinationGrid } = await import("./ComputerPanel");
const { BrowserExtensionPanel } = await import("./BrowserExtensionPanel");
const { BrowserChoice } = await import("./BrowserChoice");
const { BrowserUnavailableRow } = await import("./BrowserUnavailableRow");
const { useStore } = await import("@/state/store");

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());

type Call = { url: string; method: string; body: unknown };
let calls: Call[] = [];
let extProfiles: { profileId: string; browser: string }[] = [];
let extFail = false;
// Refusals the PATCH route answers with first (server/index.ts PATCH /api/bots/:id catch: { error, code } from browserChoiceError).
let patchRefusals: string[] = [];
// Disclosure keys the preview route answers with next (default k1): a choice that moved meanwhile has a new key.
let previewKeys: string[] = [];
// Bots the Access page's setup list names (/api/browser-choice/setup-list).
let setupBots: { id: string; name: string }[] = [];
// The preview route has not answered yet (a new choice still loading).
let holdPreview = false;
let held: (() => void)[] = [];
// How the owner's Chrome is down: "status" = the status carries the server's setup sentence; "409" = the GET itself is refused with it
// (server/index.ts browser route catch), as is a retry.
let chromeDown: false | "status" | "409" = false;
const json = (data: unknown) => Promise.resolve(new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } }));
beforeEach(() => {
  vi.useFakeTimers();
  calls = []; extProfiles = []; extFail = false; patchRefusals = []; previewKeys = []; setupBots = []; holdPreview = false; held = []; localStorage.clear(); chromeDown = false; forced.dispatch.mockClear();
  vi.stubGlobal("open", vi.fn());
  vi.stubGlobal("fetch", ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input), method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (url.startsWith("/api/browser-choice/setup-list")) return json({ bots: setupBots });
    if (url.includes("/browser-choice/preflight")) return json({ ok: true, version: "158.0.1", lines: ["Chrome 158 meets the version requirement"] });
    if (url.includes("/browser-choice/preview")) {
      const q = new URL(url, "http://x").searchParams;
      // As the preview route maps it (server/index.ts preview: your-chrome -> route ?? proposeYourChromeRoute).
      const mode = q.get("mode") === "your-chrome" ? q.get("route") ?? proposeYourChromeRoute({}, extProfiles) : q.get("mode");
      // As the server's preview resolves it (browser-mode-policy.ts:24): an unnamed extension profile becomes the lone Chrome one.
      const profile = mode === "chrome-extension" ? extensionProfileForChoice({ profile: q.get("profile") ?? undefined, browser: q.get("browser") ?? undefined }, extProfiles) : q.get("profile") ?? undefined;
      const answer = () => json({ destination: { mode: mode === "your-chrome" ? "chrome-extension" : mode, profile, browser: q.get("browser") ?? undefined, profileLabel: "" }, baseRevision: 4, disclosure: { lines: ["x"], disclosureKey: previewKeys.shift() ?? "k1" }, proposedRoute: "chrome-extension" });
      // A held preview answers when the test releases it (the GET still in flight).
      return holdPreview ? new Promise<Response>(resolve => held.push(() => void answer().then(resolve))) : answer();
    }
    if (method === "PATCH" && url === "/api/bots/b1" && patchRefusals.length) {
      const refusal = browserChoiceError(patchRefusals.shift()!, "Sable");
      return Promise.resolve(new Response(JSON.stringify({ error: refusal.message, code: refusal.code }), { status: refusal.status, headers: { "content-type": "application/json" } }));
    }
    if (method === "PATCH" && url === "/api/bots/b1") {
      const choice = (JSON.parse(String(init!.body)) as { browserChoice?: { mode: string; profile?: string } }).browserChoice;
      return json({ bot: { ...base, browserMode: choice?.mode, ...(choice?.mode === "chrome-extension" && choice.profile ? { useMyChrome: true, browserTransport: "extension", browserExtensionProfileId: choice.profile } : {}) } });
    }
    if (url.includes("/browser-extension/mode")) return json({ mode: "full" });
    if (url.includes("/browser-extension") && extFail) return Promise.resolve(new Response(JSON.stringify({ error: "unavailable" }), { status: 503, headers: { "content-type": "application/json" } }));
    if (url.includes("/browser-extension")) return json({ profiles: extProfiles, bindings: [], helper: { running: true }, storeUrl: "https://store.example/detail/murage" });
    if (/\/api\/bots\/b1\/browser(\?|$)/.test(url) && chromeDown === "409" || url === "/api/bots/b1/browser" && method === "POST" && chromeDown) return Promise.resolve(new Response(JSON.stringify({ error: USER_CHROME_SETUP_MESSAGE }), { status: 409, headers: { "content-type": "application/json" } }));
    if (/\/api\/bots\/b1\/browser(\?|$)/.test(url)) return json(!chromeDown
      ? { generation: 1, held: false, connected: true, protectedDocument: false, url: "about:blank" }
      : { generation: 1, held: false, connected: false, protectedDocument: false, url: "", problem: USER_CHROME_SETUP_MESSAGE });
    if (url.includes("/browser/frame")) return json(null);
    return json({});
  }) as typeof fetch);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const settleAll = async (ms = 1500) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const base = { id: "b1", name: "Sable", threadId: "t1", messages: [], busy: false, modelSelection: { instanceId: "i1" }, selectionRevision: 4 };
const builtinBot = { ...base, browserMode: "builtin" };
const directBot = { ...base, browserMode: "chrome-direct", useMyChrome: true };
const extBot = (paired: boolean) => ({ ...base, browserMode: "chrome-extension", useMyChrome: true, browserTransport: "extension", ...(paired ? { browserExtensionProfileId: "p1" } : {}) });
const render = async (bot: Record<string, unknown>) => { mount(h(BrowserPanel, { bot } as never)); await settleAll(); };
const group = () => document.querySelector('[role="group"][aria-label="Browses with"]');
const tiles = () => [...(group()?.querySelectorAll("button") ?? [])].map(b => b.textContent?.trim() ?? "");
const connectRow = () => document.querySelector("[data-connect-row]");
const rowButtons = () => [...(connectRow()?.querySelectorAll("button") ?? [])].map(b => b.textContent?.trim());
const click = async (el: Element | null | undefined) => { expect(el, "setup: element to click").toBeTruthy(); await act(async () => { (el as HTMLElement).click(); }); await settleAll(100); };
const tile = (label: string) => [...(group()?.querySelectorAll("button") ?? [])].find(b => b.textContent?.includes(label));
// The Chrome choice wherever the panel offers it: the tile here, F5's "Your Chrome" button on base (so base reaches the behaviour).
const chromeChoice = () => tile("My Chrome") ?? [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Your Chrome");
const posts = () => calls.filter(c => c.method !== "GET");

describe("q1026-browser-ui: the Browses with tiles", () => {
  it("UI-W1 three tiles in prototype order, the bot's name in the first; the chosen one is pressed", async () => {
    await render(builtinBot);
    expect(tiles().map(t => t.split(/Private|Your logins/)[0].trim())).toEqual(["Sable's browser", "My Chrome", "My Chrome + extension"]);
    expect(tile("Sable's browser")?.getAttribute("aria-pressed")).toBe("true");
    // live view + controls on top: the address bar comes before the tiles
    expect(document.querySelector('input[aria-label="Web address"]')!.compareDocumentPosition(group()!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
  it("UI-W2 one click on My Chrome selects chrome-direct by name: preview then PATCH, no confirm dialog", async () => {
    await render(builtinBot);
    await click(chromeChoice());
    const preview = calls.find(c => c.url.includes("/browser-choice/preview"));
    expect(preview?.url).toContain("mode=chrome-direct");
    const patch = calls.find(c => c.method === "PATCH" && c.url === "/api/bots/b1");
    expect(patch?.body).toEqual({ browserChoice: { mode: "chrome-direct", baseRevision: 4, disclosureKey: "k1" } });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});

describe("q1026-browser-ui: one connect row, only while the chosen mode is not ready", () => {
  it("GUARD-G1 own browser: no connect row", async () => {
    await render(builtinBot);
    expect(group(), "setup: Browses with rendered").toBeTruthy();
    expect(connectRow()).toBeNull();
  });
  it("UI-W4 My Chrome not connected: one row, one Connect; Connect opens Chrome and asks again", async () => {
    chromeDown = "status";
    await render(directBot);
    expect(rowButtons()).toEqual(["Connect"]);
    await click(connectRow()?.querySelector("button"));
    expect(posts().map(c => [c.url, (c.body as { action?: string })?.action]).filter(([u]) => u !== "/api/bots/b1/browser/frame")).toEqual([["/api/bots/b1/browser-choice/open-chrome", undefined], ["/api/bots/b1/browser", "retry"]]);
  });
  it("GUARD-G2 My Chrome connected: no connect row, the tile says connected", async () => {
    await render(directBot);
    expect(group(), "setup: Browses with rendered").toBeTruthy();
    expect(connectRow()).toBeNull();
    expect(tile("My Chrome")?.textContent).toContain("connected");
  });
  it("UI-W6 extension not installed: Install extension registers the helper and opens the store page", async () => {
    await render(extBot(false));
    expect(rowButtons()).toEqual(["Install extension"]);
    await click(connectRow()?.querySelector("button"));
    expect(posts().map(c => c.body)).toEqual([{ action: "connect", browser: "chrome" }]);
    expect(window.open).toHaveBeenCalledWith("https://store.example/detail/murage", "_blank", "noopener,noreferrer");
  });
  it("UI-W7 extension installed, not authorized: Authorize connection pairs this bot in one click", async () => {
    extProfiles = [{ profileId: "p1", browser: "Chrome" }]; // one profile that names Chrome: no pick needed (pairedExtensionProfile)
    await render(extBot(false));
    expect(rowButtons()).toEqual(["Authorize connection"]);
    await click(connectRow()?.querySelector("button"));
    expect(posts().map(c => [c.url, c.body])).toEqual([["/api/bots/b1", { browserChoice: { mode: "chrome-extension", profile: "p1", browser: "chrome", baseRevision: 4, disclosureKey: "k1" } }]]);
    expect(forced.dispatch.mock.calls.map(([a]) => a).find(a => a?.type === "botPatched")?.bot?.browserExtensionProfileId).toBe("p1");
    expect(document.querySelector('[data-browses-with] [role="alert"]')).toBeNull();
  });
  it("GUARD-G3 extension authorized: no connect row", async () => {
    extProfiles = [{ profileId: "p1", browser: "chromium" }];
    await render(extBot(true));
    expect(group(), "setup: Browses with rendered").toBeTruthy();
    expect(connectRow()).toBeNull();
  });
});

describe("q1026-browser-ui: If a step needs your screen", () => {
  it("UI-W9 Ask me first / Never; Never stores declined on this bot", async () => {
    await render({ ...builtinBot, hostComputerConsent: "ask" });
    const select = document.querySelector('select[aria-label="If a step needs your screen"]') as HTMLSelectElement | null;
    expect([...(select?.options ?? [])].map(o => o.textContent)).toEqual(["Ask me first", "Never"]);
    await act(async () => { select!.value = "never"; select!.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(forced.dispatch.mock.calls.map(([a]) => a).filter(a => a?.type === "updateBot")).toEqual([{ type: "updateBot", botId: "b1", patch: { hostComputerConsent: "declined" } }]);
  });
});

describe("q1026-browser-ui: the old Browser-tab clutter is gone", () => {
  const FORBIDDEN = ["Profile", "Guest", "chrome://", "remote debugging", "Switch back", "still closing", "Take control before interacting", "connection method", "meets the version requirement", "Copy link"];
  it.each([["own browser", builtinBot, false], ["My Chrome, not connected", directBot, "status"], ["My Chrome, refused", directBot, "409"], ["extension, not installed", extBot(false), false]] as const)("UI-W10 %s: none of the removed words on the surface", async (_name, bot, down) => {
    chromeDown = down;
    await render(bot);
    const text = document.body.textContent ?? "";
    expect(FORBIDDEN.filter(word => text.includes(word))).toEqual([]);
  });
});

describe("q1026-browser-ui: review Highs", () => {
  it("UI-W12 own browser connected, then My Chrome refused: no stale connected, the Connect row shows", async () => {
    const view = mount(h(BrowserPanel, { bot: builtinBot } as never));
    await settleAll();
    chromeDown = "409";
    view.rerender(h(BrowserPanel, { bot: directBot } as never));
    await settleAll();
    expect(rowButtons()).toEqual(["Connect"]);
  });
  it("UI-W13 a failed Connect never shows the server's Chrome setup sentence", async () => {
    chromeDown = "status";
    await render(directBot);
    const connect = connectRow()?.querySelector("button") ?? [...document.querySelectorAll("button")].find(b => b.textContent?.includes("Try again"));
    await click(connect);
    expect(calls.some(c => c.method === "POST" && c.url === "/api/bots/b1/browser"), "setup: the retry was sent").toBe(true);
    const text = document.body.textContent ?? "";
    expect(["chrome://", "remote debugging"].filter(word => text.includes(word))).toEqual([]);
  });
});

describe("q1026-browser-ui: Astra Highs", () => {
  it("UI-W14 several Chrome profiles: Authorize waits for Which Chrome?, then pairs exactly the picked one", async () => {
    extProfiles = [{ profileId: "p1", browser: "chromium" }, { profileId: "p2", browser: "chromium" }];
    await render(extBot(false));
    expect(rowButtons()).toEqual(["Authorize connection"]);
    const button = connectRow()!.querySelector("button") as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    const which = connectRow()!.querySelector('select[aria-label="Which Chrome?"]') as HTMLSelectElement;
    await act(async () => { which.value = "p2"; which.dispatchEvent(new Event("change", { bubbles: true })); });
    await click(button);
    expect(posts().map(c => (c.body as { browserChoice?: { profile?: string } })?.browserChoice?.profile)).toEqual(["p2"]);
  });
  it("UI-W17 a lone chromium profile (Chrome, Edge or Brave) is never paired without a pick", async () => {
    extProfiles = [{ profileId: "p1", browser: "chromium" }]; // a real extension's hello (extensions/murage-browser/runtime.mjs)
    await render(extBot(false));
    expect(rowButtons()).toEqual(["Authorize connection"]);
    expect((connectRow()!.querySelector("button") as HTMLButtonElement).disabled).toBe(true);
  });
  it("UI-W16 a live pairing that drops never brings back the old extension setup", async () => {
    extProfiles = [{ profileId: "p1", browser: "Chrome" }];
    await render(extBot(true));
    extFail = true;
    await settleAll(6000);
    const text = document.body.textContent ?? "";
    expect(["Use my Chrome", "Browser to connect", "meets the version requirement"].filter(word => text.includes(word))).toEqual([]);
    expect(document.querySelector("[data-setup-steps]")).toBeNull();
  });
  // GUARD (a regression this lane could cause, green on base): Astra pass 3 High, noSetup must not hide step 3.
  it("GUARD-G4 paired and live: Change still opens how the bot asks (approval mode)", async () => {
    extProfiles = [{ profileId: "p1", browser: "Chrome" }];
    await render(extBot(true));
    await click(document.querySelector('[data-action="change-setup"]'));
    expect(document.querySelector('[data-step="3"][data-state="current"]')).not.toBeNull();
  });
  it("UI-W15 paired profile offline: no old extension setup on the surface, the connect row offers Authorize", async () => {
    extProfiles = [{ profileId: "p9", browser: "chromium" }];
    await render(extBot(true));
    const text = document.body.textContent ?? "";
    expect(["Use my Chrome", "Browser to connect", "meets the version requirement"].filter(word => text.includes(word))).toEqual([]);
    expect(document.querySelector("[data-setup-steps]")).toBeNull();
    expect(rowButtons()).toEqual(["Authorize connection"]);
  });
});

describe("q1026-browser-ui: Astra a134fc2dda Highs", () => {
  it("UI-W18 picking the extension tile never stores a pairing before Authorize, even with one Chrome", async () => {
    extProfiles = [{ profileId: "p1", browser: "chrome" }]; // the server's preview resolves this lone Chrome profile
    await render(builtinBot);
    await click(tile("My Chrome + extension"));
    const patch = calls.find(c => c.method === "PATCH" && c.url === "/api/bots/b1");
    expect(patch?.body, "setup: the tile sent the choice").toBeTruthy();
    expect((patch!.body as { browserChoice: Record<string, unknown> }).browserChoice).toEqual({ mode: "chrome-extension", browser: "chrome", baseRevision: 4, disclosureKey: "k1" });
  });
  it("UI-W19 the extension status cannot be read: the pairing is not shown as ready, the connect row comes back", async () => {
    extProfiles = [{ profileId: "p1", browser: "Chrome" }];
    await render(extBot(true));
    expect(connectRow(), "setup: paired and live, no row").toBeNull();
    extFail = true;
    await settleAll(6000);
    expect(connectRow()).not.toBeNull();
    expect(rowButtons(), "an unread status never offers Install").toEqual([]);
    expect(tile("My Chrome + extension")?.textContent).not.toContain("connected");
  });
  it.each([["paired profile offline, one new profile", [{ profileId: "p9", browser: "chromium" }]], ["paired profile live, a second profile", [{ profileId: "p1", browser: "Chrome" }, { profileId: "p2", browser: "chromium" }]]] as const)("UI-W20 %s: no second profile picker beside the connect row", async (_name, profiles) => {
    extProfiles = [...profiles];
    await render(extBot(true));
    expect(document.querySelector('[aria-label="Sable\'s browser connection"]'), "setup: the extension panel rendered").toBeTruthy();
    expect([...document.querySelectorAll('[data-rebind-profile], select[aria-label="Connected browser profile"]')].length).toBe(0);
  });
  it("UI-W21 pop-out, paired profile offline: no old extension setup and no profile picker", async () => {
    extProfiles = [{ profileId: "p9", browser: "chromium" }];
    mount(h(BrowserPanel, { bot: extBot(true), popout: true } as never)); await settleAll();
    expect(document.querySelector('[aria-label="Sable\'s browser connection"]'), "setup: the extension panel rendered").toBeTruthy();
    expect([...document.querySelectorAll('[data-setup-steps], [data-rebind-profile], select[aria-label="Connected browser profile"]')].length).toBe(0);
  });
  it.each([["This computer", "local", "always"], ["Cloud", "cloud", "never"]] as const)("UI-W22 Runs on %s: the screen select shows what really happens and cannot be changed here", async (_name, computer, shown) => {
    await render({ ...builtinBot, computer, hostComputerConsent: "declined" });
    const select = document.querySelector('select[aria-label="If a step needs your screen"]') as HTMLSelectElement | null;
    expect(select, "setup: the select rendered").toBeTruthy();
    expect([select!.value, select!.disabled]).toEqual([shown, true]);
  });
});

describe("q1026-browser-ui: Astra 41a74205ab Highs", () => {
  it.each([["release_pending"], ["revision_changed"]] as const)("UI-W23 a switch refused with %s lands by itself; the tab never shows the server's still-closing / changed sentence", async code => {
    patchRefusals = [code, code];
    await render(builtinBot);
    await click(tile("My Chrome"));
    await settleAll(3000);
    expect(calls.filter(c => c.method === "PATCH" && c.url === "/api/bots/b1").length, "setup: the switch reached the PATCH route").toBeGreaterThan(0);
    expect(document.querySelector('[data-browses-with] [role="alert"]')?.textContent ?? "").toBe("");
    expect(calls.filter(c => c.method === "PATCH" && c.url === "/api/bots/b1").length).toBe(3);
  });
  it("UI-W24 Access page, unpaired extension bot with one Chrome online: opening it stores no pairing (no setup POST)", async () => {
    extProfiles = [{ profileId: "p1", browser: "chrome" }];
    // As BotAccessPage.tsx mounts it for a chrome-extension bot (inside BrowserChoice); the setup revision is the one choosing mode 3 left.
    mount(h(BrowserExtensionPanel, { bot: { ...extBot(false), browserExtensionBrowser: "chrome", browserSetupRevision: 4 }, onChoose: () => {} } as never)); await settleAll();
    expect(document.querySelector('select[aria-label="Connected browser profile"]'), "setup: the owner's own profile pick is offered").toBeTruthy();
    expect(calls.filter(c => c.method === "POST" && c.url.includes("/browser-choice/setup")).map(c => c.body)).toEqual([]);
  });
});

describe("q1026-browser-ui: LEDGER B15 client half (ASTRA 039de9df21 H2)", () => {
  it("UI-W27 My Chrome (Chrome not connected) -> Sable's browser while the old connection still closes: within 2 s the own view, 0 error lines", async () => {
    chromeDown = "status"; patchRefusals = ["release_pending"];
    const view = mount(h(BrowserPanel, { bot: directBot } as never)); await settleAll();
    expect(document.body.textContent, "setup: My Chrome shows that Chrome is not connected").toContain("Unavailable");
    await click(tile("Sable's browser"));
    await settleAll(1000);
    const alerts = () => [...document.querySelectorAll('[role="alert"]')].map(a => a.textContent).filter(Boolean);
    expect(alerts(), "B15 the switch left an error line").toEqual([]);
    // What the app's store does with the PATCH answer (botPatched): the tab gets the bot in its own browser, and the server answers for it.
    const patched = forced.dispatch.mock.calls.map(([action]) => action).find(a => a?.type === "botPatched")?.bot;
    expect(patched?.browserMode, "B15 the switch result never reached the tab").toBe("builtin");
    chromeDown = false; view.rerender(h(BrowserPanel, { bot: { ...directBot, ...patched, useMyChrome: false } } as never));
    await settleAll(900);
    expect(alerts()).toEqual([]);
    expect(document.body.textContent).not.toMatch(/still closing|just changed|did not connect|Unavailable/);
    expect(document.body.textContent).toContain("Live · Bot control");
  });
  it("UI-W28 Authorize connection refused with release_pending (ASTRA :19723 B03): no still-closing line, the pairing lands by itself", async () => {
    extProfiles = [{ profileId: "p1", browser: "Chrome" }]; patchRefusals = ["release_pending"];
    await render(extBot(false));
    expect(rowButtons(), "setup: the Authorize row").toEqual(["Authorize connection"]);
    await click(connectRow()?.querySelector("button"));
    await settleAll(1500);
    expect(document.querySelector('[data-browses-with] [role="alert"]')?.textContent ?? "", "B03 Authorize showed the server's sentence").toBe("");
    expect(forced.dispatch.mock.calls.map(([a]) => a).find(a => a?.type === "botPatched")?.bot?.browserExtensionProfileId).toBe("p1");
  });
});

describe("q1026-browser-ui: LEDGER B15 old chat cards (r6)", () => {
  // The chat card a My Chrome turn left (ChatView.tsx:1425 BrowserUnavailableRow -> its offer -> BrowserChoice compact): Sean's
  // br33.png card grew 'still closing' / 'just changed' lines on the switch back. The card's switch settles like the Browser tab's.
  const card = (bot: object) => {
    (useStore().state as { bots: unknown[] }).bots = [bot];
    return h(BrowserUnavailableRow, { reason: codedBrowserReason("allow_not_given", "tab_gone: Run agent-browser tab new https://example.test", 0), botName: "Sable", botId: "b1" });
  };
  const button = (label: string) => [...document.querySelectorAll("button")].find(b => b.textContent === label);
  const alerts = () => [...document.querySelectorAll('[role="alert"]')].map(a => a.textContent).filter(Boolean);
  afterEach(() => { (useStore().state as { bots: unknown[] }).bots = []; });
  it.each(["release_pending", "revision_changed"])("UI-W29 the card's Switch Sable to its own browser refused with %s: 0 error lines, the switch lands, the card stops offering it", async (code) => {
    patchRefusals = [code];
    const view = mount(card(directBot)); await settleAll();
    await click(button("Switch Sable to its own browser"));
    await click(button("Switch from now on"));
    await settleAll(1500);
    expect(alerts(), "B15 the old chat card grew an error line").toEqual([]);
    const patched = forced.dispatch.mock.calls.map(([action]) => action).filter(a => a?.type === "botPatched").at(-1)?.bot;
    expect(patched?.browserMode, "B15 the card's switch never landed").toBe("builtin");
    expect(calls.filter(c => c.method === "PATCH").at(-1)?.body, "the retry re-sends the confirmed choice").toMatchObject({ browserChoice: { mode: "builtin", disclosureKey: "k1" } });
    view.rerender(card({ ...directBot, ...patched, useMyChrome: undefined })); await settleAll(100);
    expect(button("Switch Sable to its own browser"), "B15 the old card still offers a switch to where Sable already is").toBeUndefined();
    expect(document.body.textContent).not.toMatch(/still closing|just changed/);
  });
  it("UI-W30 the card's quiet retry never sends a choice the owner did not see, and Cancel ends it", async () => {
    // A: the choice moved meanwhile and its disclosure changed: no second PATCH, the new disclosure is shown to confirm, no error line.
    patchRefusals = ["revision_changed"];
    mount(card(directBot)); await settleAll();
    await click(button("Switch Sable to its own browser"));
    previewKeys = ["k2"];
    await click(button("Switch from now on"));
    await settleAll(1500);
    expect(calls.filter(c => c.method === "PATCH").length, "the retry sent a disclosure the owner never saw").toBe(1);
    expect(button("Switch from now on"), "the changed disclosure was not shown to confirm").toBeTruthy();
    expect(alerts()).toEqual([]);
    cleanup(); calls = [];
    // B: Cancel while the retry waits: nothing more is sent.
    patchRefusals = ["release_pending"];
    mount(card(directBot)); await settleAll();
    await click(button("Switch Sable to its own browser"));
    await click(button("Switch from now on"));
    await click(button("Cancel"));
    await settleAll(1500);
    expect(calls.filter(c => c.method === "PATCH").length, "Cancel did not end the quiet retry").toBe(1);
  });
  it("UI-W34 the chat leaves the card while its switch waits to retry (OPUS/FABLE 376ce1d2fa Medium): nothing more is sent", async () => {
    patchRefusals = ["release_pending"];
    const view = mount(card(directBot)); await settleAll();
    await click(button("Switch Sable to its own browser"));
    await click(button("Switch from now on"));
    view.unmount();
    await settleAll(6000);
    expect(calls.filter(c => c.method === "PATCH").length, "the unmounted card kept switching Sable").toBe(1);
  });
  it("UI-W36 a new choice while the card's switch waits to retry (FABLE 376ce1d2fa Medium): the old confirm does not re-enable Confirm while the new choice loads", async () => {
    patchRefusals = ["release_pending"];
    mount(card(directBot)); await settleAll();
    await click(button("Switch Sable to its own browser"));
    await click(button("Switch from now on"));
    holdPreview = true;
    await click(button("Switch Sable to its own browser"));
    await settleAll(1500);
    expect(calls.filter(c => c.method === "PATCH").length, "setup: the old retry stopped").toBe(1);
    expect((button("Switch from now on") as HTMLButtonElement | undefined)?.disabled, "the ended retry re-enabled Confirm while the new choice loads").toBe(true);
  });
});

describe("q1026-browser-ui: LEDGER B15 class sweep, Access page setup list (r6 SITES.md)", () => {
  it("UI-W31 Move these to their own browsers refused with release_pending: 0 error lines, the move lands", async () => {
    setupBots = [{ id: "b1", name: "Sable" }, { id: "b2", name: "Kai" }]; patchRefusals = ["release_pending"];
    // As BotAccessPage.tsx mounts it (BrowserChoice, not compact, renders the setup list).
    mount(h(BrowserChoice, { bot: extBot(false) } as never)); await settleAll();
    const button = (label: string) => [...document.querySelectorAll("button")].find(b => b.textContent === label);
    await click(button("Move these to their own browsers"));
    await click(button("Switch from now on"));
    await settleAll(1500);
    expect([...document.querySelectorAll('[role="alert"]')].map(a => a.textContent).filter(Boolean), "B15 the setup list showed the still-closing line").toEqual([]);
    expect(forced.dispatch.mock.calls.map(([a]) => a).find(a => a?.type === "botPatched")?.bot?.browserMode, "B15 the move never landed").toBe("builtin");
  });
  it("UI-W32 Cancel while the setup list's move waits to retry (ASTRA 7dc97fd621 High): nothing more is sent for that bot or the rest", async () => {
    setupBots = [{ id: "b1", name: "Sable" }, { id: "b2", name: "Kai" }]; patchRefusals = ["release_pending"];
    mount(h(BrowserChoice, { bot: extBot(false) } as never)); await settleAll();
    const button = (label: string) => [...document.querySelectorAll("button")].find(b => b.textContent === label);
    await click(button("Move these to their own browsers"));
    await click(button("Switch from now on"));
    await click(button("Cancel"));
    await settleAll(1500);
    expect(calls.filter(c => c.method === "PATCH").map(c => c.url), "Cancel did not end the setup list's retry").toEqual(["/api/bots/b1"]);
  });
  it("UI-W33 the setup list's move still refused after 5 tries (ASTRA 9d6ed8a34e High): one plain line, never the server's still-closing sentence", async () => {
    setupBots = [{ id: "b1", name: "Sable" }, { id: "b2", name: "Kai" }]; patchRefusals = ["release_pending", "release_pending", "release_pending", "release_pending", "release_pending"];
    mount(h(BrowserChoice, { bot: extBot(false) } as never)); await settleAll();
    const button = (label: string) => [...document.querySelectorAll("button")].find(b => b.textContent === label);
    await click(button("Move these to their own browsers"));
    await click(button("Switch from now on"));
    await settleAll(6000);
    expect(calls.filter(c => c.method === "PATCH").length, "setup: five refused tries").toBe(5);
    const alerts = [...document.querySelectorAll('[role="alert"]')].map(a => a.textContent ?? "");
    expect(alerts.join(" | "), "B15 the setup list showed the server's sentence after the last try").not.toMatch(/still closing|just changed/);
    // FABLE/OPUS 376ce1d2fa Medium: a silent give-up passed the line above, and the give-up line read "Sable: Error: ...".
    expect(alerts.filter(Boolean), "the setup list's give-up is not the one plain line").toEqual(["Sable: Try changing this browser again."]);
  });
  it("UI-W35 the Access page closes while the setup list's move waits to retry (OPUS/FABLE 376ce1d2fa Medium): nothing more is sent", async () => {
    setupBots = [{ id: "b1", name: "Sable" }, { id: "b2", name: "Kai" }]; patchRefusals = ["release_pending"];
    const view = mount(h(BrowserChoice, { bot: extBot(false) } as never)); await settleAll();
    const button = (label: string) => [...document.querySelectorAll("button")].find(b => b.textContent === label);
    await click(button("Move these to their own browsers"));
    await click(button("Switch from now on"));
    view.unmount();
    await settleAll(6000);
    expect(calls.filter(c => c.method === "PATCH").map(c => c.url), "the closed page's setup list kept moving bots").toEqual(["/api/bots/b1"]);
  });
  it("UI-W38 the Browser tab closes while its tile switch waits to retry (SITES.md class row, OPUS/FABLE 376ce1d2fa Medium): nothing more is sent", async () => {
    patchRefusals = ["release_pending"];
    const view = mount(h(BrowserPanel, { bot: directBot } as never)); await settleAll();
    await click(tile("Sable's browser"));
    view.unmount();
    await settleAll(6000);
    expect(calls.filter(c => c.method === "PATCH").length, "the closed Browser tab kept switching Sable").toBe(1);
  });
  it("UI-W39 the Browser tab closes while its retry's preview is still loading (ASTRA f0badb0936 High): nothing is sent", async () => {
    patchRefusals = ["release_pending"];
    const view = mount(h(BrowserPanel, { bot: directBot } as never)); await settleAll();
    holdPreview = true;
    await act(async () => { tile("Sable's browser")!.click(); });
    expect(held.length, "setup: the first preview is held").toBe(1);
    holdPreview = false; await act(async () => { held.shift()!(); await vi.advanceTimersByTimeAsync(100); });
    holdPreview = true; await settleAll(1000);
    expect(held.length, "setup: the retry's preview is in flight").toBe(1);
    view.unmount();
    await act(async () => { held.shift()!(); await vi.advanceTimersByTimeAsync(6000); });
    expect(calls.filter(c => c.method === "PATCH").length, "the closed Browser tab switched Sable after its preview came back").toBe(1);
  });
  it("UI-W40 in the app's StrictMode (main.tsx) one click on a tile still switches (ASTRA f0badb0936 High)", async () => {
    mount(h(StrictMode, null, h(BrowserPanel, { bot: directBot } as never))); await settleAll();
    await click(tile("Sable's browser"));
    await settleAll(1000);
    expect(calls.filter(c => c.method === "PATCH").length, "StrictMode's effect replay left the tile switch dead").toBe(1);
  });
  it("UI-W37 Cancel while the Access page's switch waits to retry: the connection method select is usable again at once and stays so", async () => {
    patchRefusals = ["release_pending"];
    mount(h(BrowserChoice, { bot: extBot(false) } as never)); await settleAll();
    const button = (label: string) => [...document.querySelectorAll("button")].find(b => b.textContent === label);
    const method = () => [...document.querySelectorAll("label")].find(l => l.textContent?.startsWith("Your Chrome connection method"))?.querySelector("select");
    await click(button("Sable's browser"));
    await click(button("Switch from now on"));
    await click(button("Cancel"));
    expect(method()?.disabled, "Cancel left the Access page's choices locked").toBe(false);
    await settleAll(6000);
    expect(method()?.disabled, "the ended retry left the Access page's choices locked").toBe(false);
    expect(calls.filter(c => c.method === "PATCH").length, "setup: the retry ended").toBe(1);
  });
});

describe("q1026-browser-ui: Opus self-review High 1 (41a74205ab..5592525978)", () => {
  it("UI-W26 Access page Use my Chrome, one Chrome online: Switch from now on stores no pairing (the preview's lone profile is not sent)", async () => {
    extProfiles = [{ profileId: "p1", browser: "chrome" }]; // the server's preview resolves this lone Chrome profile
    mount(h(BrowserChoice, { bot: builtinBot } as never)); await settleAll();
    await click([...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Your Chrome"));
    await click([...document.querySelectorAll('[role="dialog"] button')].find(b => b.textContent?.trim() === "Switch from now on"));
    const patch = calls.find(c => c.method === "PATCH" && c.url === "/api/bots/b1");
    expect(patch?.body, "setup: the choice was confirmed").toBeTruthy();
    expect((patch!.body as { browserChoice: Record<string, unknown> }).browserChoice.profile).toBeUndefined();
  });
});

describe("q1026-browser-ui: the Computer tab", () => {
  it("UI-W11 Runs on keeps its destinations and drops the Browser tile", async () => {
    mount(h(ComputerDestinationGrid, { value: "auto", unavailable: {}, onSelect: () => {} }));
    const labels = [...document.querySelectorAll('[aria-label="Computer destination"] button')].map(b => b.getAttribute("aria-label"));
    expect(labels).toEqual(["Auto", "Cloud", "Local VM", "This computer", "Off"]);
  });
});
