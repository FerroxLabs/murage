// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The words of the WhatsApp and picture settings load with Settings, not with the first screen (1.0.27). This opens the
// built app (`vite build`, dist/) from a cold start with no network beyond the app itself, opens Settings with its
// shortcut and reads both pages. A Settings or words chunk missing from the build, or a word left out of the pack,
// fails here; the dev server cannot show either.
import { createServer, type Server } from "node:http";
import { existsSync, readFileSync } from "node:fs";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { TERMS_VERSION } from "../../shared/terms";
import { test, expect, type Page } from "./page-error-guard";

const DIST = fileURLToPath(new URL("../../dist/", import.meta.url));
const TYPES: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".json": "application/json", ".svg": "image/svg+xml", ".webp": "image/webp", ".png": "image/png", ".woff2": "font/woff2" };
const WORDS = JSON.parse(readFileSync(new URL("../locales/en-settings/settings.json", import.meta.url), "utf8")) as Record<string, string>;
const BOT = { id: "nova", name: "Nova", color: "blue", threadId: "thread-nova", modelSelection: { instanceId: "fixture", model: "fixture" }, tasks: [], messages: [], description: "", title: "", chiefOfStaff: true, chiefScope: "workspace" };
const WHATSAPP = { state: "idle", linked: false, enabled: false, busy: false, error: null, blockedReason: null, nextRetryAt: null, pending: 0, uncertain: 0, rejected: 0, needsReview: 0, ingressWriteFailed: false, catchUpTruncated: false, number: null, pairing: [],
  settings: { mode: "self-chat", allowFrom: [], groups: { policy: "disabled", allow: [], senders: "members" }, readReceipts: false, quoteReplies: "groups" } };

test.use({ viewport: { width: 1280, height: 900 }, isMobile: false, hasTouch: false, serviceWorkers: "block" });

let server: Server, origin: string;
test.beforeAll(async () => {
  if (!existsSync(join(DIST, "index.html"))) throw new Error("dist/ is missing: run `pnpm exec vite build` first");
  server = createServer((req, res) => {
    const path = decodeURIComponent(new URL(req.url ?? "/", "http://app").pathname);
    const file = normalize(join(DIST, path));
    const asset = extname(path) !== "";
    // A missing chunk is a 404, never index.html, as the packaged server answers it.
    if (asset && (!file.startsWith(DIST.replace(/[\\/]$/, "") + sep) || !existsSync(file))) { res.statusCode = 404; res.end(); return; }
    res.setHeader("content-type", TYPES[extname(path)] ?? "text/html");
    res.end(readFileSync(asset ? file : join(DIST, "index.html")));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  origin = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => { await new Promise((done) => server?.close(done)); });

const setup = { requestKey: "request", botId: "worker", threadId: "work", ownerMessageId: "task" };
const worker = { ...BOT, browser: true, messages: undefined, id: "worker", name: "Worker", chiefOfStaff: false, threadId: "work", browserMode: "chrome-extension", useMyChrome: true, browserExtensionProfileId: "profile" };

async function coldStart(page: Page, browser = false, surface = "desktop") {
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort("internetdisconnected");
    if (!url.pathname.startsWith("/api/")) return route.continue();
    const json = (body: unknown) => route.fulfill({ json: body });
    switch (url.pathname) {
      case "/api/terms": return json({ accepted: true, version: TERMS_VERSION });
      case "/api/desktop-secret": return json({ secret: "fixture-proof" });
      case "/api/events": return route.fulfill({ status: 204 });
      case "/api/bots": return json({ bots: browser ? [BOT, worker] : [BOT], groups: [] });
      case "/api/threads/work/messages": return json({ hasMore: false, messages: [
        { id: "task", at: 1, role: "user", kind: "text", text: "Check my page" },
        { id: "setup", role: "bot", kind: "options", at: 4, text: "Connect", card: { title: "Connect", options: [], requestHandle: "p.fixture", browserSetup: setup } },
        ...["switch_running", "paused"].map((code, index) => ({ id: code, at: 2 + index, kind: "activity", role: "bot", tool: { name: `browser unavailable: browser-cause:${code}:0|fixture`, ok: true } })),
      ] });
      case "/api/threads/work/browser-setup/setup": return json({ setup, profiles: [], storeUrl: null, extensionBuild: "release" });
      case "/api/threads/thread-nova/messages": return json({ messages: [], hasMore: false });
      case "/api/folder-trust": return json({ gated: false, sources: [], record: null });
      case "/api/browser-choice/setup-list": return json({ bots: [] });
      case "/api/bots/worker/access": return json({ accounts: [], pending: [], catalog: [], policy: { mode: "restricted", grants: [], allowWrites: false } });
      case "/api/bots/worker/browser-extension": return json({
        profiles: [{ profileId: "profile", browser: "chromium", capabilities: ["app_resume_v1"] }],
        bindings: [{ bindingId: "step", threadId: "work", profileId: "profile", state: "paused", sites: {}, generation: 1 }],
        helper: { running: true }, canResumeHere: true,
      });
      case "/api/bots/worker/browser-extension/mode": return json({ mode: "task", checkerAvailable: true });
      case "/api/config": return json({ surface, box: { configured: false }, composio: { configured: false }, features: {}, rooms: { turnTimeoutMinutes: 5 }, profile: { subject: "owner", name: "Owner", email: "owner@example.com" } });
      case "/api/instances": return json({ instances: browser ? [{
        instanceId: "fixture", driverKind: "fixture", displayName: "Example", snapshot: { state: "available", authenticated: true },
        models: { default: "fixture", options: [{ id: "fixture", label: "Example" }] },
      }] : [] });
      case "/api/memory/status": return json({
        mode: "active", policyRevision: 1, deletionEpoch: 0, configuration: { excludedThreadIds: [], extractorInstanceId: null },
        scopes: [{ id: "workspace", kind: "workspace", label: "All bots" }], records: { active: 0, candidate: 0 },
        backlog: { pending: 0, leased: 0, deferred: 0, failed: 0 }, workerError: null, deletion: { pending: 0 },
        model: { state: "ready", bundled: true }, semantic: { state: "ready", done: 0, total: 0 }, extractors: [],
        learning: { revision: 1, defaultOn: true, settings: { version: 3, automaticFacts: true, automaticProcedures: true, reviewMode: true, learnFrom: { chats: true, channels: true }, botsPaused: [] },
          connection: { label: "Example", source: "default" }, ceiling: { input: 100, output: 100, inputUsed: 0, outputUsed: 0, paused: false } },
      });
      case "/api/memory/action": return json({
        notes: [], waiting: [], events: [], records: [], links: [], subjects: [], total: 0, nextCursor: null,
        ownerPersonId: "owner", bindings: [], shares: [], scopeIds: ["workspace"],
      });
      case "/api/routines": return json({ routines: [], runs: [] });
      case "/api/webhooks": return json({ webhooks: [], attempts: [] });
      case "/api/provider-connections": return json({ connections: [] });
      case "/api/about-me": return json({ text: "", saved: false, chars: 0, maxChars: 4000, suggestion: "" });
      case "/api/house-rules": return json({ text: "", chars: 0, maxChars: 4000 });
      case "/api/whatsapp/status": return json(WHATSAPP);
      case "/api/images/settings": return json({ enabled: false, connections: [], selected: null, catalog: null });
      case "/api/images/library": return json({ blocks: [], packs: [] });
      // The neighbours on the Messaging page: their own "could not read" state, not an empty answer they never get.
      case "/api/telegram/status": case "/api/slack/status": case "/api/discord/status": return route.fulfill({ status: 503, json: { error: "unavailable" } });
      default: return json({});
    }
  });
  await page.addInitScript(() => {
    localStorage.setItem("murage.settings.mode", "advanced");
    localStorage.setItem("help.seen.chat.level-chip", "1");
  });
  if (browser) await page.addInitScript(() => {
    // Loopback-only Chromium reports offline even after the failed request has recovered.
    Object.defineProperty(navigator, "onLine", { get: () => true });
  });
  await page.goto(origin);
}
const frame = (page: Page) => page.getByRole("region", { name: "Settings", exact: true });

/** The page shows the pack's own English for each key */
async function reads(page: Page, keys: string[]) {
  for (const key of keys) {
    expect(WORDS[key], `${key} is in the Settings pack`).toBeTruthy();
    await expect(frame(page).getByText(WORDS[key]!, { exact: true }).first(), key).toBeVisible();
  }
}

test("the WhatsApp and picture settings have their words on a cold, offline start of the built app", async ({ page }) => {
  await coldStart(page);
  await expect(page.getByRole("button", { name: "Nova" }).first()).toBeVisible();
  await page.keyboard.press("Control+,");
  await expect(frame(page)).toBeVisible();
  const nav = frame(page).getByRole("navigation", { name: "Murage settings", exact: true });

  await nav.getByRole("button", { name: "Messaging apps", exact: true }).click();
  await reads(page, ["whatsapp.title", "whatsapp.health.idle", "whatsapp.refresh"]);

  await nav.getByRole("button", { name: "Search, images and dictation", exact: true }).click();
  await reads(page, ["imageSettings.heading", "imageSettings.intro", "imageSettings.noConnections", "imageSettings.oneRequest"]);
  await frame(page).getByRole("tab", { name: "Library", exact: true }).click();
  await reads(page, ["imageLibrary.blocks.title", "imageLibrary.blocks.empty", "imageLibrary.packs.empty"]);
});

async function firstScreen() {
  const { firstPaintFiles } = await import(new URL("../../scripts/check-bundle-budget.mjs", import.meta.url).href);
  const manifest = JSON.parse(readFileSync(join(DIST, ".vite/manifest.json"), "utf8"));
  return firstPaintFiles(manifest).map((file: string) => readFileSync(join(DIST, file), "utf8")).join("\n");
}

test("the built first screen leaves browser choice, Chrome cards and tab notices to their views", async () => {
  const initial = await firstScreen();
  for (const key of ["browser.BrowserChoice.13", "browser.chat.card.paused", "browser.chat.card.switching", "browser.chat.tab.paused", "browserExt.mode.step.desc"]) {
    expect(initial.includes(key), key).toBe(false);
  }
  for (const key of ["browser.ownBrowser", "browser.chat.act.switch", "browser.upload.attached"]) expect(initial.includes(key), key).toBe(true);
});

test("Chrome cards recover in the chat and the Browser tab reopens with its notices", async ({ page }) => {
  await coldStart(page, true);
  const open = page.locator('[data-sidebar-select="worker"]');
  await expect(open).toBeVisible();
  await page.route(/\/assets\/BrowserUnavailableRow-.*\.js$/, route => route.abort("internetdisconnected"), { times: 1 });
  await open.click();
  const chat = page.getByTestId("chat-column");
  await expect(chat.getByText("Check my page", { exact: true })).toBeVisible();
  const retry = chat.getByRole("button", { name: "Try again", exact: true });
  await expect(chat.getByRole("alert")).toHaveCount(2);
  expect(await retry.count()).toBe(2);
  await expect(retry.first()).toBeVisible();
  await expect(retry).toHaveCount(2);
  await expect(chat.getByText("This didn't open", { exact: true })).toHaveCount(2);
  await retry.first().click();
  await retry.first().click();
  const paused = chat.getByRole("status").filter({ hasText: "I'm paused in your Chrome." });
  const switched = chat.getByRole("status").filter({ hasText: "I switch to your Chrome when this reply ends." });
  await expect(paused).toBeVisible();
  await expect(switched).toBeVisible();
  await page.locator('[data-sidebar-select="nova"]').click();
  await expect(paused).toHaveCount(0);
  await open.click();
  await expect(paused).toBeVisible();
  await expect(switched).toBeVisible();

  const tab = page.locator("[data-chat-header-tools]").getByRole("button", { name: /Worker.*browser/i });
  const line = page.locator("[data-browser-chats]");
  for (let i = 0; i < 2; i++) {
    await expect(tab).toBeVisible();
    await tab.press("Enter");
    await expect(line).toContainText("Worker uses your Chrome.");
    await expect(line).toContainText("paused.");
    await tab.press("Enter");
    await expect(line).toHaveCount(0);
    await expect(tab).toBeFocused();
  }
});

test("the optional Chrome setup card has a retry and reopens with its labels", async ({ page }) => {
  await coldStart(page, true);
  const open = page.locator('[data-sidebar-select="worker"]');
  await expect(open).toBeVisible();
  await page.route(/\/assets\/BrowserSetupCard-.*\.js$/, route => route.abort("internetdisconnected"), { times: 1 });
  await open.click();
  const chat = page.getByTestId("chat-column");
  const retry = chat.getByRole("button", { name: "Try again", exact: true });
  await expect(chat.getByRole("alert")).toBeVisible();
  expect(await retry.count()).toBe(1);
  await expect(chat.getByText("This didn't open", { exact: true })).toBeVisible();
  await expect(retry).toBeVisible();
  await retry.click();
  const card = chat.getByRole("region", { name: "Optional browser setup" });
  await expect(card.getByRole("combobox", { name: "Browser to connect" })).toBeVisible();
  await page.locator('[data-sidebar-select="nova"]').click();
  await expect(card).toHaveCount(0);
  await open.click();
  await expect(card.getByRole("combobox", { name: "Browser to connect" })).toBeVisible();
});

test("the browser choice and connection method are available every time bot settings open", async ({ page }) => {
  await coldStart(page, true);
  await page.locator('[data-sidebar-select="worker"]').click();
  const opener = page.getByRole("button", { name: /Open Worker.s profile/i }).first();
  const settings = page.getByRole("dialog", { name: "Worker's settings", exact: true });
  for (let i = 0; i < 2; i++) {
    await opener.press("Enter");
    await expect(settings.getByRole("tab", { name: "Worker", exact: true, selected: true })).toBeVisible();
    await expect(settings.getByRole("heading", { name: "What it can reach", exact: true })).toBeVisible();
    const choice = settings.locator("#bot-setting-browser-choice");
    await expect(choice.getByRole("button", { name: "Your Chrome", exact: true })).toHaveAttribute("aria-pressed", "true");
    const more = choice.locator("summary").filter({ hasText: "More" }).first();
    await more.press("Enter");
    await expect(choice.getByRole("combobox", { name: "Your Chrome connection method" })).toHaveValue("chrome-extension");
    await settings.getByRole("button", { name: "Back to chat with Worker", exact: true }).click();
    await expect(settings).toHaveCount(0);
    await expect(opener).toBeFocused();
  }
});

test("the built first screen leaves page and memory words to their views", async () => {
  const initial = await firstScreen();
  for (const key of ["memorySettings.botMemory", "settings.reindex.note", "memoryEvolution.reasonApplied", "procedureAdmissions.reasonGrant", "notificationSettings.intro", "searchSettings.intro", "settings.timeZone.note", "settings.l4.voiceNotes.title"]) {
    expect(initial.includes(key), key).toBe(false);
  }
  for (const key of ["notificationSettings.attentionLabel", "memorySettings.forgetHeld.title", "settings.timeZone.loading", "searchSettings.save"]) expect(initial.includes(key), key).toBe(true);
});

async function cutOnce(page: Page, chunk: RegExp) {
  // Exercise the local error boundary after the app's one automatic reload has already been used.
  await page.evaluate(() => sessionStorage.setItem("murage-chunk-reload-at", String(Date.now())));
  await page.route(chunk, route => route.abort("internetdisconnected"), { times: 1 });
}

async function recover(page: Page, title = "This didn't open") {
  const failure = page.getByRole("alert").filter({ hasText: title });
  await expect(failure.or(page.getByText("Murage hit an error and stopped drawing", { exact: false })).first()).toBeVisible();
  expect(await failure.count()).toBe(1);
  await expect(failure.getByText("Nothing was changed. The sidebar and your chats still work.", { exact: true })).toBeVisible();
  const retry = failure.getByRole("button", { name: "Try again", exact: true });
  expect(await retry.count()).toBe(1);
  await Promise.all([page.waitForEvent("load"), retry.press("Enter")]);
  await expect(page.getByRole("button", { name: "Nova" }).first()).toBeVisible();
}

for (const [section, chunk, key] of [
  ["Memory", /\/assets\/MemoryPage-.*\.js$/, "memoryHealth.scope"],
  ["General", /\/assets\/GeneralPage-.*\.js$/, "notificationSettings.intro"],
  ["Search, images and dictation", /\/assets\/SearchImagesDictationPage-.*\.js$/, "searchSettings.intro"],
] as const) {
  test(`the ${section} page recovers and reopens with its own words`, async ({ page }) => {
    await coldStart(page, true);
    const open = async () => {
      await page.keyboard.press("Control+,");
      const nav = frame(page).getByRole("navigation", { name: "Murage settings", exact: true });
      await nav.getByRole("button", { name: section, exact: true }).press("Enter");
    };
    await expect(page.getByRole("button", { name: "Nova" }).first()).toBeVisible();
    await cutOnce(page, chunk);
    await open();
    await recover(page);
    const en = JSON.parse(readFileSync(new URL("../locales/en.json", import.meta.url), "utf8"));
    for (let i = 0; i < 2; i++) {
      await open();
      await expect(frame(page).getByText(en[key], { exact: true })).toBeVisible();
      if (section === "Memory") {
        await frame(page).getByRole("button", { name: "Open memory", exact: true }).press("Enter");
        await expect(frame(page).getByRole("navigation", { name: "Memory views" })).toBeVisible();
        await expect(frame(page).getByText(en["memoryPeople.title"], { exact: true })).toBeVisible();
      }
      await page.keyboard.press("Escape");
      await expect(frame(page)).toHaveCount(0);
    }
  });
}

test("the Memory dialog recovers and reopens with its labels and focus", async ({ page }) => {
  await coldStart(page, true, "remote");
  const more = page.getByRole("button", { name: "More actions", exact: true });
  const memory = page.getByRole("dialog", { name: "Nova · Memory" });
  const open = async () => {
    await more.press("Enter");
    await page.getByRole("menuitem", { name: /^Memory/ }).press("Enter");
    await expect(memory).toBeVisible();
  };
  await expect(more).toBeVisible();
  await cutOnce(page, /\/assets\/MemorySettings-.*\.js$/);
  await open();
  await recover(page);
  for (let i = 0; i < 2; i++) {
    await open();
    await expect(memory.getByRole("heading", { name: "Managed memory" })).toBeVisible();
    const close = memory.getByRole("button", { name: "Close memory" });
    await expect(close).toBeFocused();
    await close.press("Enter");
    await expect(memory).toBeHidden();
    await expect(more).toBeFocused();
  }
});

test("the built first screen leaves people, health and disk details to Memory", async () => {
  const initial = await firstScreen();
  for (const key of ["memoryPeople.accountLabel", "memoryHealth.noActivity", "memoryStorage.available"]) {
    expect(initial.includes(key), key).toBe(false);
  }
});

test.describe("opening a browser view before any chat has needed the cards", () => {
  test.use({ hasTouch: true });
  for (const [view, chunk] of [
    ["browser", /\/assets\/ComputerPanel-.*\.js$/],
    ["profile", /\/assets\/BotSettingsPane-.*\.js$/],
  ] as const) {
    test(`the ${view} retries after a failed download`, async ({ page }) => {
      await coldStart(page, true);
      await page.route("**/api/threads/work/messages*", route => route.fulfill({ json: { messages: [], hasMore: false } }));
      const worker = page.locator('[data-sidebar-select="worker"]');
      const opener = view === "browser"
        ? page.locator("[data-chat-header-tools]").getByRole("button", { name: /Worker.*browser/i })
        : page.getByRole("button", { name: /Open Worker.s profile/i }).first();
      await worker.click();
      await cutOnce(page, chunk);
      // Reaching the bot's name already fetches its settings, so one lost download is made up for on opening. This is a
      // connection that stays away until the page has said so.
      await page.route(chunk, route => route.abort("internetdisconnected"));
      await opener.press("Enter");
      const title = view === "browser" ? "This page didn't open" : "This didn't open";
      await expect(page.getByRole("alert").filter({ hasText: title })).toBeVisible();
      await page.unroute(chunk);
      await recover(page, title);
      await worker.click();
      await opener.press("Enter");
      if (view === "browser") await expect(page.locator("[data-browser-chats]")).toContainText("Worker uses your Chrome.");
      else await expect(page.locator("#bot-setting-browser-choice").getByRole("button", { name: "Your Chrome", exact: true })).toBeVisible();
    });
  }
});
