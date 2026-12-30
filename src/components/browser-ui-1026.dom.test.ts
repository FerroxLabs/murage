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
import { browserExtensionListing, browserExtensionListingStatus, browserExtensionSetupReason, type BrowserExtensionBuild } from "../../server/browser-extension-listing";

const forced = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/state/store")>();
  const state = { ...actual.initialState, config: { surface: "desktop", browserProfiles: [] } };
  return { ...actual, useStoreSnapshot: () => () => state, useStore: () => ({ state, dispatch: forced.dispatch }), useStoreIfAny: () => ({ state, dispatch: forced.dispatch }) };
});
const { BrowserPanel } = await import("./BrowserPanel");
const { ComputerDestinationGrid } = await import("./ComputerPanel");
const { BrowserExtensionPanel } = await import("./BrowserExtensionPanel");
const { BrowserChoice } = await import("./BrowserChoice");
const { BrowserUnavailableRow } = await import("./BrowserUnavailableRow");
const { BrowserRecoveryAction } = await import("./BrowserRecoveryAction");
const { selectComputerPanelView, useComputerPanelView } = await import("@/lib/computer-panel-view");
const { BrowserSetupCard } = await import("./BrowserSetupCard");
const { BrowserPreflight } = await import("./BrowserPreflight");
const { useStore } = await import("@/state/store");

let restore: () => void;
beforeAll(() => { restore = installDOMHarness(); });
afterAll(() => restore());

type Call = { url: string; method: string; body: unknown };
let calls: Call[] = [];
let extProfiles: { profileId: string; browser: string }[] = [];
let extFail = false;
let extRoute: string | undefined;
let extBindings: { bindingId: string; threadId: string; profileId?: string; clientId?: string; state: string }[] = [];
// The extension status's listing and helper fields (server/index.ts GET /api/bots/:id/browser-extension: storeUrl, helper.problem, helper.reason).
let extStoreUrl: string | null = "https://store.example/detail/murage";
let extBuild: "release" | "development" | "none" = "release";
let extHelper: { running: boolean; problem?: string; reason?: string } = { running: true };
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
// B16: Chrome not installed, as the server opener answers it (server/index.ts open-chrome: 409 with browser-open-chrome's plain line).
let chromeMissing = false;
const CHROME_MISSING = "Open Google Chrome on this computer, then try again.";
// B05: Chrome's observed state as GET open-chrome answers it (server/index.ts open-chrome GET {readiness}).
let chromeReadiness = "debugging_off";
// GET open-chrome's myChrome (the bot attaches to the owner's Chrome now) and page asks that fail (GET /api/bots/b1/browser 500).
let chromeMine = true, pageFail = 0, pageProblem = false, retryRefused = false;
// The chat setup card after Set up my browser, for mode 3 (the extension) in Chrome: step 1 is the store page.
const SETUP_CARD = { title: "Use your browser?", options: [], browserSetup: { requestKey: "k", botId: "b1", threadId: "t1", ownerMessageId: "o1", decision: "accepted" } };
let setupCard: Record<string, unknown> = SETUP_CARD.browserSetup;
const json = (data: unknown) => Promise.resolve(new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } }));
beforeEach(() => {
  vi.useFakeTimers();
  calls = []; extProfiles = []; extFail = false; extRoute = undefined; extBindings = []; extStoreUrl = "https://store.example/detail/murage"; extBuild = "release"; extHelper = { running: true }; patchRefusals = []; previewKeys = []; setupBots = []; holdPreview = false; held = []; localStorage.clear(); chromeDown = false; chromeMissing = false; chromeReadiness = "debugging_off"; setupCard = SETUP_CARD.browserSetup; chromeMine = true; pageFail = 0; pageProblem = false; retryRefused = false; forced.dispatch.mockClear();
  vi.stubGlobal("open", vi.fn());
  vi.stubGlobal("fetch", ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input), method = init?.method ?? "GET";
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
    if (method === "PATCH" && url === "/api/config") return json(JSON.parse(String(init!.body)));
    if (url === "/api/config") return json({ surface: "desktop" });
    if (url.startsWith("/api/browser-choice/setup-list")) return json({ bots: setupBots });
    // B16 class sites: the chat setup card (BrowserSetupCard.tsx) reads its card from this route (server browser-setup GET).
    if (url.startsWith("/api/threads/t1/browser-setup/")) return json({ setup: setupCard, profiles: [], storeUrl: "https://store.example/detail/murage", extensionBuild: "release" });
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
    if (url.includes("/browser-extension")) return json({ profiles: extProfiles, bindings: extBindings, startTaskRoute: extRoute, helper: extHelper, storeUrl: extStoreUrl, extensionBuild: extBuild });
    // An earlier attach to the owner's Chrome failed: the panel status the route answers then (browser-owner-session.ts decorate).
    if (url.split("?")[0] === "/api/bots/b1/browser" && method === "GET" && pageProblem) return json({ generation: 1, held: false, connected: false, protectedDocument: false, url: "", problem: "Chrome did not connect", selectionRevision: 4, sessionKey: "s1" });
    // The Try again refused (browser-owner-session.ts checkRevision: the session changed between the read and the POST).
    if (url.split("?")[0] === "/api/bots/b1/browser" && method === "POST" && retryRefused) return Promise.resolve(new Response(JSON.stringify({ error: "changed", code: "revision_changed" }), { status: 409, headers: { "content-type": "application/json" } }));
    if (url.split("?")[0] === "/api/bots/b1/browser" && method === "GET" && pageFail > 0 && pageFail--) return Promise.resolve(new Response(JSON.stringify({ error: "fixture" }), { status: 500, headers: { "content-type": "application/json" } }));
    if (/\/api\/bots\/b1\/browser(\?|$)/.test(url) && chromeDown === "409" || url.split("?")[0] === "/api/bots/b1/browser" && method === "POST" && chromeDown) return Promise.resolve(new Response(JSON.stringify({ error: USER_CHROME_SETUP_MESSAGE }), { status: 409, headers: { "content-type": "application/json" } }));
    if (/\/api\/bots\/b1\/browser(\?|$)/.test(url)) return json(!chromeDown
      ? { generation: 1, held: false, connected: true, protectedDocument: false, url: "about:blank" }
      : { generation: 1, held: false, connected: false, protectedDocument: false, url: "", problem: USER_CHROME_SETUP_MESSAGE });
    if (url.includes("/browser/frame")) return json(null);
    if (url.endsWith("/browser-choice/open-chrome") && method === "GET") return json({ readiness: chromeReadiness, myChrome: chromeMine });
    if (url.endsWith("/browser-choice/open-chrome") && chromeMissing) return Promise.resolve(new Response(JSON.stringify({ error: CHROME_MISSING }), { status: 409, headers: { "content-type": "application/json" } }));
    return json({});
  }) as typeof fetch);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); });

const settleAll = async (ms = 1500) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
const base = { id: "b1", name: "Sable", threadId: "t1", messages: [], busy: false, modelSelection: { instanceId: "i1" }, selectionRevision: 4 };
const builtinBot = { ...base, browserMode: "builtin" };
const directBot = { ...base, browserMode: "chrome-direct", useMyChrome: true };
const extBot = (paired: boolean) => ({ ...base, browserMode: "chrome-extension", useMyChrome: true, browserTransport: "extension", ...(paired ? { browserExtensionProfileId: "p1" } : {}) });
const render = async (bot: Record<string, unknown>, Panel = BrowserPanel) => { mount(h(Panel, { bot } as never)); await settleAll(); };
const freshPanel = async () => {
  vi.resetModules();
  return (await import("./BrowserPanel")).BrowserPanel;
};
const group = () => document.querySelector('[role="group"][aria-label="Browses with"]');
const tiles = () => [...(group()?.querySelectorAll("button") ?? [])].map(b => b.textContent?.trim() ?? "");
const connectRow = () => document.querySelector("[data-connect-row]");
const line = () => document.querySelector("[data-chat-line]");
const lineButtons = () => [...(line()?.querySelectorAll("button") ?? [])].map(b => b.textContent?.trim());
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
  it("B03 paired extension uses the own-browser tile as the only switch back in the Browser tab", async () => {
    extProfiles = [{ profileId: "p1", browser: "Chrome" }];
    const consoleError = vi.spyOn(console, "error");
    await render(extBot(true));
    expect(tile("My Chrome + extension")?.textContent).toContain("· connected");
    const own = tile("Sable's browser");
    const switchBack = [...document.querySelectorAll("button")].filter(button => button === own || button.textContent === "Use Sable's own browser");
    expect(switchBack.map(button => button.textContent?.trim())).toEqual([own?.textContent?.trim()]);
    expect(consoleError.mock.calls.map(([message]) => message).join("\n")).not.toContain("two children with the same key");
    consoleError.mockRestore();
    await click(own);
    expect(posts().find(call => call.method === "PATCH")?.body).toMatchObject({ browserChoice: { mode: "builtin" } });
  });
  it("paired extension pop-out keeps a switch back when there are no mode tiles", async () => {
    extProfiles = [{ profileId: "p1", browser: "Chrome" }];
    mount(h(BrowserPanel, { bot: extBot(true), popout: true } as never));
    await settleAll();
    expect(group()).toBeNull();
    await click([...document.querySelectorAll("button")].find(button => button.textContent === "Use Sable's own browser"));
    expect(posts().find(call => call.method === "PATCH")?.body).toMatchObject({ browserChoice: { mode: "builtin" } });
  });
});

describe("q1026-browser-ui: one connect row, only while the chosen mode is not ready", () => {
  it("GUARD-G1 own browser: no connect row", async () => {
    await render(builtinBot);
    expect(group(), "setup: Browses with rendered").toBeTruthy();
    expect(connectRow()).toBeNull();
  });
  it("UI-W4 My Chrome not connected: one row, one Connect; Connect opens Chrome and asks again", async () => {
    chromeDown = "status"; chromeReadiness = "allow_not_given";
    await render(directBot);
    expect(connectRow(), "the line above the tab says it, once").toBeNull();
    expect(lineButtons()).toEqual(["Connect"]);
    await click(line()?.querySelector("button")); await settleAll(1600);
    expect(posts().map(c => [c.url, (c.body as { action?: string })?.action]).filter(([u]) => u !== "/api/bots/b1/browser/frame")).toEqual([["/api/bots/b1/browser-choice/open-chrome", undefined], ["/api/bots/b1/browser?want=chrome-direct", "retry"]]);
  });
  it("GUARD-G2 My Chrome connected: no connect row, the tile says connected", async () => {
    chromeReadiness = "ready"; await render(directBot);
    expect(group(), "setup: Browses with rendered").toBeTruthy();
    expect(connectRow()).toBeNull();
    expect(tile("My Chrome")?.textContent).toContain("connected");
  });
  it("UI-W6 extension not installed: Install extension registers the helper and opens the store page", async () => {
    await render(extBot(false), await freshPanel());
    expect(rowButtons()).toEqual(["Install extension"]);
    await click(connectRow()?.querySelector("button"));
    // B16 (MAIN-RULING :20087): the store page opens in Chrome itself through the server opener, never window.open (= Electron
    // openExternal, the OS default browser, which may be Safari or Firefox). Was: window.open(storeUrl) at BrowsesWith.tsx:88.
    expect(posts().map(c => [c.url, c.body])).toEqual([["/api/bots/b1/browser-extension", { action: "connect", browser: "chrome" }], ["/api/bots/b1/browser-choice/open-chrome", { page: "store" }]]);
    expect(window.open, "the store page went to the OS default browser").not.toHaveBeenCalled();
  });
  it("UI-W6b B16 Chrome not installed: Install says the opener's one plain line, opens nothing else and draws no card", async () => {
    chromeMissing = true;
    // A fresh panel module, as UI-W6: Install marks this app session (BrowsesWith.tsx installPressedThisSession), which must not
    // reach the later rows (B11b-G1 reads the row's own line before any Install).
    await render(extBot(false), await freshPanel());
    await click(connectRow()?.querySelector("button"));
    expect(window.open, "fell back to the OS default browser").not.toHaveBeenCalled();
    expect([...document.querySelectorAll('[role="alert"]')].map(a => a.textContent)).toEqual([CHROME_MISSING]);
    expect(document.querySelector("[data-connect-card]")).toBeNull();
  });
  // B11b (A-H4/F-H7, MAIN-RULING :23722): a failed helper registration must reach the row; Install alone shows nothing.
  it("B11b-W2 the helper registration failed: the row names the server's problem sentence, not the plain not-installed line", async () => {
    extHelper = { running: true, problem: "failed", reason: "Fixture helper registration could not finish." };
    await render(extBot(false));
    expect(rowButtons(), "setup: the Install row").toEqual(["Install extension"]);
    expect(connectRow()?.textContent).toContain("Fixture helper registration could not finish.");
  });
  // The status as GET /api/bots/:id/browser-extension composes it (server/index.ts: browserExtensionListingStatus + helper.reason
  // browserExtensionSetupReason while no profile is connected), from the listing the server reads out of build.json.
  const serveListing = (build: BrowserExtensionBuild) => {
    const listing = browserExtensionListing(build);
    ({ storeUrl: extStoreUrl, extensionBuild: extBuild } = browserExtensionListingStatus(listing));
    extHelper = { running: true, reason: browserExtensionSetupReason(listing) };
    expect(extHelper.reason, "setup: the server sentence names the old button").toContain("Set up my browser below");
  };
  it.each([["store link", { mode: "release", chromeWebStoreId: "c".repeat(32) }], ["development build", { mode: "development" }]] as const)("B11b-G1 %s, healthy helper: the row keeps its own line, never the old panel's Set up my browser sentence", async (_label, build) => {
    serveListing(build);
    // Its own fresh panel module (OPUS Medium M1): an Install pressed by any earlier row marks the app session
    // (BrowsesWith.tsx installPressedThisSession) and would swap this row's line, so the row must not depend on test order.
    await render(extBot(false), await freshPanel());
    expect(connectRow()?.textContent).toContain("The Murage extension isn't in your Chrome yet.");
    expect(connectRow()?.textContent).not.toContain("Set up my browser");
  });
  // B11b state (1) NO STORE LINK (MAIN-RULING :23929): a release build with no store id; the shipped release sentence with Install extension in it.
  it("B11b-W3 release build, no store link: the row names Install extension in the server's release sentence, and Install opens no page", async () => {
    serveListing({ mode: "release", chromeWebStoreId: null });
    expect(extStoreUrl, "setup: no store link").toBeNull();
    await render(extBot(false), await freshPanel());
    expect(rowButtons(), "setup: the Install row").toEqual(["Install extension"]);
    expect(connectRow()?.textContent).not.toContain("Set up my browser");
    expect(connectRow()?.textContent).toContain("Press Install extension, then open Murage for Chrome's side panel to connect. You can keep using the bot's own browser.");
    expect(connectRow()?.textContent).not.toContain("isn't in your Chrome yet");
    await click(connectRow()?.querySelector("button"));
    expect(posts().map(c => c.body)).toEqual([{ action: "connect", browser: "chrome" }]);
    expect(window.open).not.toHaveBeenCalled();
  });
  it.each(["c".repeat(32), null])("B11bs-W4 Install offers the profile hint only for this app session until Chrome answers (store id %s)", async chromeWebStoreId => {
    serveListing({ mode: "release", chromeWebStoreId });
    const hint = "Added it already? Open Chrome in the profile you added it to, then come back.";
    const Panel = await freshPanel();
    await render(extBot(false), Panel);
    const line = () => connectRow()?.querySelector("span")?.textContent;
    const before = line();
    expect(before).not.toBe(hint);
    const writes = vi.spyOn(Storage.prototype, "setItem");
    try {
      await click(connectRow()?.querySelector("button"));
      expect(line()).toBe(hint);
      cleanup();
      await render({ ...extBot(false), id: chromeWebStoreId ? "b2" : "b1" }, Panel);
      expect(line()).toBe(hint);
      expect(rowButtons()).toEqual(["Install extension"]);
      await click(connectRow()?.querySelector("button"));
      // B16 (MAIN-RULING :20087): with a store link each Install opens the store page in Chrome through the server opener, never window.open.
      const install = { action: "connect", browser: "chrome" }, store = { page: "store" };
      expect(posts().map(c => c.body)).toEqual(chromeWebStoreId ? [install, store, install, store] : [install, install]);
      expect(window.open, "the store page went to the OS default browser").not.toHaveBeenCalled();
      expect(writes).not.toHaveBeenCalled();
      extHelper = { running: true, problem: "failed", reason: "Helper registration failed." };
      await settleAll(2500);
      expect(line()).toBe(extHelper.reason);
      extHelper = { running: true };
      extProfiles = [{ profileId: "p1", browser: "Chrome" }];
      await settleAll(2500);
      expect(rowButtons()).toEqual(["Authorize connection"]);
      expect(connectRow()?.textContent).not.toContain(hint);
    } finally { writes.mockRestore(); }
    cleanup();
    extProfiles = [];
    serveListing({ mode: "release", chromeWebStoreId });
    await render(extBot(false), await freshPanel());
    expect(line()).toBe(before);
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
  it("UI-W9 Use my screen, ask me first / Never; Never stores declined on this bot", async () => {
    await render({ ...builtinBot, hostComputerConsent: "ask" });
    const select = document.querySelector('select[aria-label="If the browser tools can\'t do a step"]') as HTMLSelectElement | null;
    expect([...(select?.options ?? [])].map(o => o.textContent)).toEqual(["Use my screen, ask me first", "Never"]);
    await act(async () => { select!.value = "never"; select!.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(forced.dispatch.mock.calls.map(([a]) => a).filter(a => a?.type === "updateBot")).toEqual([{ type: "updateBot", botId: "b1", patch: { hostComputerConsent: "declined" } }]);
  });
});

describe("q1026-browser-ui: the old Browser-tab clutter is gone", () => {
  const FORBIDDEN = ["Profile", "Guest", "chrome://", "remote debugging", "Switch back", "still closing", "Take control before interacting", "connection method", "meets the version requirement", "Copy link"];
  it.each([["own browser", builtinBot, false], ["My Chrome, not connected", directBot, "status"], ["My Chrome, refused", directBot, "409"], ["extension, not installed", extBot(false), false]] as const)("UI-W10 %s: none of the removed words on the surface", async (_name, bot, down) => {
    // Chrome let Murage in, so the page itself stands there with its own words.
    chromeDown = down; if (down) chromeReadiness = "ready";
    await render(bot); if (down) expect(document.querySelector(".browser-panel"), "setup: the page is there").toBeTruthy();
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
    expect(lineButtons()).toEqual(["Connect"]); expect(tile("My Chrome")?.textContent).not.toContain("connected");
  });
  it("UI-W13 a failed Connect never shows the server's Chrome setup sentence", async () => {
    chromeDown = "status"; chromeReadiness = "allow_not_given";
    await render(directBot);
    await click(line()?.querySelector("button")); await settleAll(1600);
    expect(calls.some(c => c.method === "POST" && c.url === "/api/bots/b1/browser?want=chrome-direct"), "setup: the retry was sent").toBe(true);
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
  it("UI-W17 the one Chrome with the extension is chosen by itself (MAIN 26 Dec); nothing is paired before the owner's Authorize", async () => {
    extProfiles = [{ profileId: "p1", browser: "chromium" }]; // a real extension's hello (extensions/murage-browser/runtime.mjs)
    await render(extBot(false));
    expect(rowButtons()).toEqual(["Authorize connection"]); expect(posts()).toEqual([]);
    expect((connectRow()!.querySelector("button") as HTMLButtonElement).disabled).toBe(false);
    await click(connectRow()!.querySelector("button"));
    expect(posts().map(c => (c.body as { browserChoice?: { profile?: string } })?.browserChoice?.profile)).toEqual(["p1"]);
  });
  it.each(["picked", "picked, then the tab was closed and opened", "authorized before"])("the Chrome the owner chose (%s) goes away: the choice is shown again, the one that is left never takes its place", async how => {
    const which = () => connectRow()!.querySelector('select[aria-label="Which Chrome?"]') as HTMLSelectElement | null, button = () => connectRow()!.querySelector("button") as HTMLButtonElement;
    const pick = (id: string) => act(async () => { which()!.value = id; which()!.dispatchEvent(new Event("change", { bubbles: true })); });
    const work = { profileId: how.startsWith("picked") ? "p2" : "p1", browser: "chromium" }, personal = { profileId: "p9", browser: "chromium" };
    extProfiles = [work, personal]; await render(extBot(!how.startsWith("picked")));
    if (how.startsWith("picked")) await pick("p2");
    if (how.includes("closed")) { cleanup(); await render(extBot(false)); }
    extProfiles = [personal]; await settleAll(6000);
    await click(button()); expect(posts(), "the other Chrome was authorized").toEqual([]);
    expect(which()?.value).toBe(""); expect(button().disabled).toBe(true);
    await pick("p9"); await click(button());
    expect(posts().map(c => (c.body as { browserChoice?: { profile?: string } })?.browserChoice?.profile)).toEqual(["p9"]);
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
  it.each(["local", "cloud", "vm", "off", "browser"])("B11ds U1 UI-W22 Runs on %s has no screen choice", async computer => {
    for (const hostComputerConsent of ["declined", "allowed"]) {
      await render({ ...builtinBot, computer, hostComputerConsent });
      expect(group()).toBeTruthy();
      const label = "If a step needs your screen";
      const select = document.querySelector(`select[aria-label="${label}"]`);
      expect.soft([document.body.textContent?.includes(label), !!select], `B11ds non-Auto row ${hostComputerConsent}`).toEqual([false, false]);
      cleanup();
    }
  });

  it("B11ds U1 Auto offers only Ask me first and Never, including after a saved Yes", async () => {
    const choices = [];
    for (const [saved, next] of [[undefined, "never"], ["allowed", "never"], ["declined", "ask"]] as const) {
      await render({ ...builtinBot, hostComputerConsent: saved });
      const select = document.querySelector<HTMLSelectElement>('select[aria-label="If the browser tools can\'t do a step"]');
      expect(select).toBeTruthy();
      choices.push([select!.value, select!.disabled, ...Array.from(select!.options, option => option.textContent)]);
      await act(async () => { select!.value = next; select!.dispatchEvent(new Event("change", { bubbles: true })); });
      cleanup();
    }
    const updates = forced.dispatch.mock.calls.map(([a]) => a).filter(a => a.type === "updateBot");
    expect({ choices, updates }, "B11ds Auto choices and writes").toEqual({
      // A saved Yes is not said to ask first; it is still one of the same two choices.
      choices: [["ask", "Use my screen, ask me first"], ["ask", "Use my screen"], ["never", "Use my screen, ask me first"]].map(([value, words]) => [value, false, words, "Never"]),
      updates: ["declined", "declined", "ask"].map(hostComputerConsent => ({ type: "updateBot", botId: "b1", patch: { hostComputerConsent } })),
    });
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
    expect(document.body.textContent, "setup: My Chrome shows that Chrome is not connected").toContain("Chrome hasn't let Murage in yet.");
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
    // Merge with q1026-browserfix (spec c, FABLE/ASTRA AGREE): a not-connected cause (allow_not_given and the rest) is ONE card with
    // Connect only, no switch offer. direct_reserved (My Chrome held by another bot) still offers the switch, so the card's
    // switch settling is driven through that cause; the behaviour under test is unchanged.
    return h(BrowserUnavailableRow, { reason: codedBrowserReason("direct_reserved", "tab_gone: Run agent-browser tab new https://example.test", 0), botName: "Sable", botId: "b1" });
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
    const options = [...document.querySelectorAll<HTMLInputElement>('[aria-label="Computer destination"] input[type=radio]')];
    expect(options.map(option => document.getElementById(option.getAttribute("aria-labelledby")!)?.textContent))
      .toEqual(["Auto", "Cloud", "Separate desktop on this computer", "This computer", "Off"]);
    expect(options.find(option => option.checked)?.value).toBe("auto");
  });
});

// B16 class sites (q1026-browserfix r10, SITES.md): every other button whose job is this build's store page opens it in Chrome itself
// through the same server opener, never a link (Electron openExternal = the OS default browser). Real components, real api(), the
// fetch stub answers as the server routes do (open-chrome 409 = the opener's plain line when Chrome is missing).
describe("q1026-browserfix: B16 store page class sites", () => {
  const sites = {
    "Access page extension setup, step 1 (BrowserExtensionPanel.tsx)": () => h(BrowserExtensionPanel, { bot: { ...extBot(false), browserExtensionBrowser: "chrome", browserSetupRevision: 4 }, onChoose: () => {} } as never),
    "chat setup card (BrowserSetupCard.tsx)": () => h(BrowserSetupCard, { bot: extBot(false), message: { id: "m1", role: "bot", kind: "options", at: 1, card: SETUP_CARD } } as never),
  };
  const storeControl = () => [...document.querySelectorAll("a, button")].find(el => el.textContent === "Open Chrome Web Store");
  it.each(Object.keys(sites))("UI-W6c %s: the store page opens in Chrome itself", async site => {
    mount(sites[site as keyof typeof sites]()); await settleAll();
    await click(storeControl());
    expect(posts().filter(c => c.url.endsWith("/open-chrome")).map(c => [c.url, c.body]), "what the server opener was asked").toEqual([["/api/bots/b1/browser-choice/open-chrome", { page: "store" }]]);
    expect(document.querySelector('a[href="https://store.example/detail/murage"]'), "a link to the store = the OS default browser").toBeNull();
  });
  it.each(Object.keys(sites))("UI-W6d %s, Chrome not installed: the opener's one plain line, nothing else", async site => {
    chromeMissing = true;
    mount(sites[site as keyof typeof sites]()); await settleAll();
    await click(storeControl());
    expect([...document.querySelectorAll('[role="alert"]')].map(a => a.textContent), "Chrome missing: one plain line").toEqual([CHROME_MISSING]);
    expect(window.open, "fell back to the OS default browser").not.toHaveBeenCalled();
  });
});

// B05 (DESIGN-BROWSER-1026 3.4 steps 3-4, ASTRA r9 H1): Chrome's remote-debugging switch off. Both places that offered "Copy link"
// (the chat card, BrowserUnavailableRow.tsx; the My Chrome setup, BrowserPreflight.tsx) are Connect: it asks the server opener to open
// Chrome (which opens the switch's page itself), then "Turn on the switch." and "Click Allow in Chrome" tick by themselves from GET
// open-chrome. The open failing puts the address on the clipboard and step 1 says to paste it. The address is never on screen.
describe("q1026-browserfix: B05 remote debugging off", () => {
  const sites = {
    "chat card (BrowserUnavailableRow.tsx)": () => h(BrowserUnavailableRow, { botId: "b1", botName: "Sable", reason: "browser-cause:debugging_off:0|fixture" }),
    "My Chrome setup (BrowserPreflight.tsx)": () => h(BrowserPreflight, { botId: "b1", route: "chrome-direct", browser: "chrome" }),
    // ASTRA :20385 / FABLE :20386 m1: the accepted My Chrome setup card around it (BrowserSetupCard.tsx), read back from its route.
    "accepted My Chrome setup card (BrowserSetupCard.tsx)": () => { setupCard = { ...SETUP_CARD.browserSetup, selectedMode: "chrome-direct" };
      return h(BrowserSetupCard, { bot: directBot, message: { id: "m1", role: "bot", kind: "options", at: 1, card: { ...SETUP_CARD, browserSetup: setupCard } } } as never); },
  };
  // The Browser panel's poll (GET /api/bots/:id/browser), which starts the browser on the owner's Chrome (BF-P1, H02).
  const pageAsks = () => calls.filter(c => c.method === "GET" && /^\/api\/bots\/b1\/browser(\?|$)/.test(c.url)).length;
  let copied: string[] = [];
  beforeEach(() => { copied = []; Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async (text: string) => { copied.push(text); } } }); });
  const connect = () => [...document.querySelectorAll("button")].find(b => b.textContent === "Connect");
  const steps = () => [...document.querySelectorAll("[data-connect-steps] li")].map(li => `${li.getAttribute("data-done") === "true" ? "done" : "todo"}: ${li.lastChild?.textContent}`);
  it.each(Object.keys(sites))("B05-W1 %s: Connect opens Chrome and the two steps tick by themselves", async site => {
    mount(sites[site as keyof typeof sites]()); await settleAll();
    const button = connect(); expect(button, "B05: remote debugging off offers Connect, not Copy link").toBeTruthy();
    await click(button);
    expect(posts().filter(c => c.url.endsWith("/open-chrome")).map(c => [c.url, c.body]), "what the server opener was asked").toEqual([["/api/bots/b1/browser-choice/open-chrome", {}]]);
    expect(steps(), "Chrome's switch still off").toEqual(["todo: Turn on the switch.", "todo: Click Allow in Chrome"]);
    expect(pageAsks(), "nothing to connect to while the switch is off").toBe(0);
    chromeReadiness = "allow_not_given"; await settleAll(1600);
    expect(steps(), "the switch turned on: step 1 ticks by itself").toEqual(["done: Turn on the switch.", "todo: Click Allow in Chrome"]);
    await settleAll(1600);
    // ASTRA :20385: in an idle first-time setup nothing connected to Chrome, so Chrome never asked for Allow and step 2 stalled.
    expect(pageAsks(), "the switch is on: Connect asks for the page once, so Chrome asks for Allow").toBe(1);
    // ASTRA :20519 (b): the ask names the owner's Chrome, so a bot moved off My Chrome after the read starts nothing (server BF-S b).
    expect(calls.filter(c => c.method === "GET" && /^\/api\/bots\/b1\/browser(\?|$)/.test(c.url)).map(c => c.url), "B05-W1 the page ask names the owner's Chrome").toEqual(["/api/bots/b1/browser?want=chrome-direct"]);
    chromeReadiness = "ready"; await settleAll(1600);
    expect(steps(), "Allow given: step 2 ticks by itself").toEqual(["done: Turn on the switch.", "done: Click Allow in Chrome"]);
    expect(document.body.textContent, "the address on screen").not.toContain("chrome://");
    expect(copied, "nothing copied when Chrome opened").toEqual([]);
  });
  // OPUS self-review r12 + ASTRA r12 precheck: Connect before Accept (the bot not on My Chrome yet) must not ask (the page route would
  // start the bot's own browser) and must not use up the ask; a failed ask is asked again; Connect again asks afresh.
  it.each(Object.keys(sites))("B05-W3 %s: the page is asked for only for a bot on My Chrome, again after a failed ask, and afresh on Connect", async site => {
    chromeMine = false;
    mount(sites[site as keyof typeof sites]()); await settleAll();
    await click(connect());
    chromeReadiness = "allow_not_given"; await settleAll(3200);
    expect(pageAsks(), "not on My Chrome yet (before Accept): no ask").toBe(0);
    chromeMine = true; pageFail = 1; await settleAll(1600);
    expect(pageAsks(), "on My Chrome now: the page is asked for").toBe(1);
    await settleAll(1600);
    expect(pageAsks(), "that ask failed: asked again").toBe(2);
    await settleAll(3200);
    expect(pageAsks(), "the second ask went through: no more").toBe(2);
    await click(connect()); await settleAll(1600);
    expect(pageAsks(), "Connect again: a fresh ask").toBe(3);
  });
  // ASTRA r12 precheck pass 2: an attach that fails makes the server wait for the owner's Try again (retryAt = never), so a later GET
  // never asks Chrome again. Connect again is that Try again: it sends the panel's retry with the status's revision and key.
  it.each(Object.keys(sites))("B05-W4 %s: after a failed attach, Connect again sends the owner's Try again, and nothing does it on a timer", async site => {
    mount(sites[site as keyof typeof sites]()); await settleAll();
    await click(connect());
    chromeReadiness = "allow_not_given"; await settleAll(1600);
    const retries = () => calls.filter(c => c.method === "POST" && c.url.split("?")[0] === "/api/bots/b1/browser").map(c => c.body);
    expect(pageAsks(), "setup: the first ask").toBe(1);
    pageProblem = true; await settleAll(4800);
    expect(retries(), "no Try again on a timer: every new attempt is a new Allow prompt").toEqual([]);
    await click(connect()); await settleAll(1600);
    expect(retries(), "Connect again: the owner's Try again, for this session").toEqual([{ action: "retry", expectedRevision: 4, expectedKey: "s1" }]);
    expect(calls.filter(c => c.method === "POST" && c.url.split("?")[0] === "/api/bots/b1/browser").map(c => c.url), "B05-W4 the Try again names the owner's Chrome").toEqual(["/api/bots/b1/browser?want=chrome-direct"]);
  });
  // ASTRA r12 precheck pass 3: a refused Try again must not re-arm the poll (another Allow prompt without a click).
  it.each(Object.keys(sites))("B05-W5 %s: a refused Try again waits for the next Connect", async site => {
    pageProblem = true; retryRefused = true;
    mount(sites[site as keyof typeof sites]()); await settleAll();
    await click(connect());
    chromeReadiness = "allow_not_given"; await settleAll(1600);
    const retries = () => calls.filter(c => c.method === "POST" && c.url.split("?")[0] === "/api/bots/b1/browser").length;
    expect(retries(), "setup: the Try again was sent").toBe(1);
    await settleAll(4800);
    expect(retries(), "refused: nothing sends it again on a timer").toBe(1);
    await click(connect()); await settleAll(1600);
    expect(retries(), "the next Connect sends it again").toBe(2);
  });
  // MAIN-RULING :31735 (b): after a paste the switch line stays as its own step 2, so the owner is still told to turn it on. Murage
  // cannot see the paste; the switch being on proves it, so steps 1 and 2 both tick from Chrome's observed state, Allow on ready.
  it.each(Object.keys(sites))("B05-W2 %s: the open fails, so the address goes to the clipboard, step 1 says to paste it and step 2 still says to turn on the switch", async site => {
    chromeMissing = true;
    mount(sites[site as keyof typeof sites]()); await settleAll();
    const button = connect(); expect(button, "B05: remote debugging off offers Connect, not Copy link").toBeTruthy();
    await click(button);
    expect(copied, "the switch's address on the clipboard").toEqual(["chrome://inspect/#remote-debugging"]);
    expect(steps(), "paste, then turn on the switch, then Allow").toEqual(["todo: Murage copied a link. Paste it into Chrome's address bar and press Enter.", "todo: Turn on the switch.", "todo: Click Allow in Chrome"]);
    chromeReadiness = "allow_not_given"; await settleAll(1600);
    expect(steps(), "the switch turned on: the paste and the switch tick by themselves").toEqual(["done: Murage copied a link. Paste it into Chrome's address bar and press Enter.", "done: Turn on the switch.", "todo: Click Allow in Chrome"]);
    chromeReadiness = "ready"; await settleAll(1600);
    expect(steps(), "Allow given: every step ticks").toEqual(["done: Murage copied a link. Paste it into Chrome's address bar and press Enter.", "done: Turn on the switch.", "done: Click Allow in Chrome"]);
    expect(document.body.textContent, "the address on screen").not.toContain("chrome://");
  });
  // MAIN-RULING :31738 (addendum to :31735): the clipboard refuses the write, so nothing was copied: no paste line, the two steps of today.
  it.each(Object.keys(sites))("B05-W2b %s: the open fails and the clipboard refuses the address: two steps, switch then Allow, no paste line", async site => {
    chromeMissing = true;
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: async () => { throw new Error("clipboard refused"); } } });
    mount(sites[site as keyof typeof sites]()); await settleAll();
    await click(connect());
    expect(steps(), "nothing was copied: turn on the switch, then Allow").toEqual(["todo: Turn on the switch.", "todo: Click Allow in Chrome"]);
    expect(document.body.textContent, "no paste line").not.toContain("Murage copied a link");
    expect(document.body.textContent, "the address on screen").not.toContain("chrome://");
  });
});

describe("a chosen browser that waits", () => {
  const waiting = { ...extBot(false), pendingBrowserChoice: { mode: "chrome-extension", profile: "p1", browser: "chrome" }, tasks: [{ threadId: "t1", title: "Opening hours" }, { threadId: "t2", title: "Older chat" }] };
  const row = () => document.querySelector("[data-switch-row]");
  it("a paused step in another chat: the row names that chat and one button makes the switch, and Authorize is not offered beside it", async () => {
    extProfiles = [{ profileId: "p1", browser: "Chrome" }]; extBindings = [{ bindingId: "x", threadId: "t2", state: "paused" }, { bindingId: "y", threadId: "t1", state: "stopped" }];
    await render(waiting);
    expect(row()?.textContent).toContain("Sable has a paused step in Chrome.");
    expect(row()?.textContent).toContain("Older chat"); expect(row()?.textContent).not.toContain("Opening hours");
    expect(connectRow()).toBeNull();
    await click(row()?.querySelector("button"));
    expect(posts().map(c => [c.url, c.body])).toEqual([["/api/bots/b1/browser-choice/switch-now", { baseRevision: 4 }]]);
  });
  it("a running turn: the row says when it switches, names the chat and offers the stop", async () => {
    await render({ ...waiting, busy: true, tasks: [{ threadId: "t1", title: "Opening hours", busy: true }, { threadId: "t2", title: "Older chat" }] });
    expect(row()?.textContent).toContain("Sable switches when this turn ends.");
    expect(row()?.textContent).toContain("Opening hours"); expect(row()?.textContent).not.toContain("Older chat");
    expect(row()?.querySelector("button")?.textContent).toBe("Switch now (stops all of Sable's running replies)");
  });
  it("pressing the waiting tile again sends the profile already chosen", async () => {
    extProfiles = [{ profileId: "p1", browser: "Chrome" }];
    await render(waiting); await click(tile("My Chrome + extension"));
    expect((posts()[0]?.body as { browserChoice: { profile?: string } }).browserChoice.profile).toBe("p1");
  });
  describe("the browser task of the open chat is stopped", () => {
    afterEach(() => { (useStore().state as { bots: unknown[] }).bots = []; });
    const here = { ...extBot(true), threadId: "t1" };
    const stopped = { bindingId: "new", threadId: "t1", profileId: "p1", clientId: "owner", state: "stopped", botId: "b1", sites: {} };
    const startsNew = [["/api/bots/b1/browser-extension/start-task", { bindingId: "new", threadId: "t1" }]];
    it("pressing the authorized extension again starts nothing: only Start again does", async () => {
      extProfiles = [{ profileId: "p1", browser: "Chrome" }]; extBindings = [{ ...stopped, bindingId: "old" }, stopped, { ...stopped, bindingId: "other", threadId: "t2" }];
      await render(here); await click(tile("My Chrome + extension"));
      expect(posts().map(c => [c.url, c.body])).toEqual([]);
    });
    it("a task that works is left alone", async () => {
      extProfiles = [{ profileId: "p1", browser: "Chrome" }]; extBindings = [stopped, { ...stopped, bindingId: "newer", state: "active" }];
      await render(here); await click(tile("My Chrome + extension")); expect(posts()).toEqual([]);
    });
    it("the tab offers Start again for the open chat's newest stopped task only, and does not say who stopped it", async () => {
      extProfiles = [{ profileId: "p1", browser: "Chrome" }]; extRoute = "/api/bots/b1/browser-extension/start-task";
      extBindings = ["t1", "t2", "t1", "t2"].map((threadId, n) => ({ ...stopped, threadId, bindingId: `task${n}` }));
      await render({ ...here, tasks: [{ threadId: "t1", title: "Opening hours" }, { threadId: "t2", title: "Older chat" }] });
      const again = () => [...document.querySelectorAll("button")].filter(b => b.textContent === "Start again");
      expect(document.body.textContent).toContain("Opening hours: stopped."); expect(document.body.textContent).not.toMatch(/Older chat|by you/);
      expect(again()).toHaveLength(1); await click(again()[0]);
      expect(posts().map(c => [c.url, c.body])).toEqual([[extRoute, { bindingId: "task2", threadId: "t1" }]]);
    });
    it("Start again on a line in another chat or a room starts the task of that chat", async () => {
      extProfiles = [{ profileId: "p1", browser: "Chrome" }];
      extBindings = [stopped, { ...stopped, bindingId: "room", threadId: "room-1" }]; (useStore().state as { bots: unknown[] }).bots = [here];
      mount(h(BrowserUnavailableRow, { reason: codedBrowserReason("stopped", "raw", 0), botName: "Sable", botId: "b1", threadId: "room-1" } as never)); await settleAll();
      await click([...document.querySelectorAll("button")].find(b => b.textContent === "Start again"));
      expect(posts().map(c => [c.url, c.body])).toEqual([["/api/bots/b1/browser-extension/start-task", { bindingId: "room", threadId: "room-1" }]]);
    });
    it("Start again on the line in the chat starts it", async () => {
      extProfiles = [{ profileId: "p1", browser: "Chrome" }];
      extBindings = [stopped]; (useStore().state as { bots: unknown[] }).bots = [here];
      mount(h(BrowserUnavailableRow, { reason: codedBrowserReason("stopped", "raw", 0), botName: "Sable", botId: "b1" } as never)); await settleAll();
      await click([...document.querySelectorAll("button")].find(b => b.textContent === "Start again"));
      expect(posts().map(c => [c.url, c.body])).toEqual(startsNew);
    });
  });
  it("no waiting choice: no row", async () => { await render(extBot(false)); expect(row()).toBeNull(); });
  it.each([["switch_paused", "Sable has a paused step in Chrome. Resume or Stop it there, then the switch happens."], ["switch_running", "Sable switches when this turn ends."]])("the line in the chat says the same as the panel (%s), with the same button", async (code, text) => {
    mount(h(BrowserUnavailableRow, { reason: codedBrowserReason(code, text, 0), botName: "Sable", botId: "b1" } as never)); await settleAll();
    const line = document.querySelector('[data-testid="browser-unavailable-row"]');
    expect(line?.textContent).toContain(text); expect(line?.textContent).not.toMatch(/couldn't start|isn't connected|checking the browser/);
    expect([...line!.querySelectorAll("button")].map(b => b.textContent)).toEqual(["Switch now (stops all of This bot's running replies)"]);
  });
});

describe("a recovery that leads to the Browser opens the Browser (1.0.28)", () => {
  it.each([
    ["BrowserRecoveryAction.tsx", () => h(BrowserRecoveryAction, { botId: "b1", code: "handoff" })],
    ["BrowserUnavailableRow.tsx", () => h(BrowserUnavailableRow, { reason: codedBrowserReason("browser_extension_setup_required", "raw", 0), botName: "Sable", botId: "b1" })],
  ])("%s, also when the bar had the Computer chosen", async (_file, card) => {
    const View = () => h("i", { "data-view": "" }, useComputerPanelView("b1"));
    const { container } = mount(h("div", null, h(View), card()));
    act(() => selectComputerPanelView("b1", "computer"));
    await act(async () => { container.querySelector("button")!.click(); });
    expect(forced.dispatch).toHaveBeenCalledWith({ type: "toggleComputer", open: true });
    expect(container.querySelector("[data-view]")!.textContent).toBe("browser");
  });
});

it("DAYFIX8 Add profile saves the trimmed name before previewing the switch", async () => {
  await render(builtinBot, BrowserChoice);
  const select = document.querySelector<HTMLSelectElement>("details select")!;
  const last = select.options[select.length - 1];
  expect(last.textContent).toContain("Add profile");
  await act(async () => { select.value = last.value; select.dispatchEvent(new Event("change", { bubbles: true })); });
  const name = document.querySelector<HTMLInputElement>('input[aria-label="Profile name"]')!;
  expect(name.maxLength).toBe(40);
  const save = name.form!.querySelector<HTMLButtonElement>('button[type="submit"]')!;
  expect(save.disabled).toBe(true);
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")!.set!.call(name, "  Guest  ");
    name.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(save);
  const writes = calls.filter(c => c.method === "PATCH");
  expect(writes).toEqual([{ url: "/api/config", method: "PATCH", body: { browserProfiles: [{ id: "guest-2", name: "Guest" }], expectedBrowserProfiles: [] } }]);
  expect(calls.some(c => c.url.includes("browser-choice/preview?mode=builtin&profile=guest-2"))).toBe(true);
  expect(document.querySelector('[role="dialog"]')).toBeTruthy();
});

it("pages older Chrome activity without the refresh timer replacing the selected page", async () => {
  const { BrowserActivityLog } = await import("./BrowserActivityLog");
  vi.stubGlobal("fetch", (input: string) => {
    const params = new URL(input, "http://x").searchParams;
    const older = params.get("before") === "cursor";
    return json({ activity: [{ at: 1, action: "click", decision: "free", site: older ? "older.example" : "latest.example" }],
      nextCursor: older ? null : "cursor" });
  });
  const { container } = mount(h(BrowserActivityLog, { bot: base, bindingId: "log" }));
  await settleAll();
  expect(container.textContent).toContain("latest.example");
  const button = (label: string) => [...container.querySelectorAll("button")].find(b => b.textContent === label);
  expect(button("Next page")).toBeDefined();
  await click(button("Next page"));
  await settleAll(6000);
  expect(container.textContent).toContain("older.example");
  expect(container.textContent).not.toContain("latest.example");
  await click(button("Previous page"));
  expect(container.textContent).toContain("latest.example");
});
