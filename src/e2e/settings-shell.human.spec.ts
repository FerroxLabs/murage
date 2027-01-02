// SETTINGS-SHELL-CONTRACT-1019 (slice B, the shell): the real SettingsModal on the real store with seven bots.
// What a person sees: Simple by default with every page, five bot rows and Browse bots, the mode bar under each title, the breadcrumb with its one Copy link, and the same shell on a phone-width window.
import { test, expect, type Page } from "./page-error-guard";
import { createServer, type ViteDevServer } from "vite";
import { fileURLToPath } from "node:url";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tailwindcss from "./scoped-tailwind";
import { freePortBlock } from "../../server/testing/ports";
import { safeWipeSync } from "../../server/testing/safe-wipe.mjs";
import { SECTION_PAGES } from "../lib/settings-pages";

let server: ViteDevServer;
let origin: string;
let cache: string;
const shots = process.env.SHOTS_DIR ?? "";
// The sidebar cases own the documented desktop viewport. The phone-width
// shell case below explicitly switches to 390px.
test.use({ viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false });

const bot = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id, name, color: "blue", threadId: `thread-${id}`, modelSelection: { instanceId: "fixture", model: "fixture" },
  tasks: [], messages: [], description: "", title: "", ...extra,
});
const BOTS = [
  bot("nova", "Nova", { chiefOfStaff: true, chiefScope: "workspace" }),
  bot("ada", "Ada"), bot("bea", "Bea"), bot("cleo", "Cleo"), bot("yan", "Yan"), bot("zed", "Zed"), bot("dina", "Dina"),
];

test.beforeAll(async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  cache = mkdtempSync(join(tmpdir(), "murage-settings-shell-vite-"));
  if (shots) mkdirSync(shots, { recursive: true });
  server = await createServer({
    configFile: false, root, envFile: false, cacheDir: cache,
    resolve: { alias: { "@": `${root}/src` } },
    server: { host: "127.0.0.1", strictPort: true, watch: null, hmr: false },
    plugins: [tailwindcss(), {
      name: "settings-shell-fixture",
      resolveId(id) { if (id === "/__settingsshell.js") return "\0settings-shell-fixture"; },
      load(id) {
        if (id !== "\0settings-shell-fixture") return;
        return `
          import React from 'react';
          import { createRoot } from 'react-dom/client';
          import { StoreProvider, useStore } from '/src/state/store.tsx';
          import { LazyOverlay } from '/src/components/LazyOverlay.tsx';
          import { SettingsModal } from '/src/components/SettingsModal.tsx';
          import { BotSettingsDialog } from '/src/components/BotSettingsDialog.tsx';
          import '/src/styles.css';
          function Probe() {
            const { state, dispatch } = useStore();
            window.__settings = { open: (section, anchor) => dispatch({ type: 'toggleAppSettings', open: true, section, anchor }), section: () => state.appSettingsSection };
            if (!state.bots.length) return React.createElement('output', {}, 'loading');
            // The app mounts the bot opener when a bot's page is asked for (App.tsx), and the app window otherwise.
            const settingsBot = state.settingsOpen ? state.bots.find((each) => each.id === state.settingsBotId) : undefined;
            return React.createElement(React.Fragment, {}, React.createElement('output', {}, 'ready'), React.createElement(LazyOverlay, { name: 'settings', kind: 'window', covers: 'always', onDismiss: () => {}, onRetry: () => {} }, settingsBot ? React.createElement(BotSettingsDialog, { key: settingsBot.id, bot: settingsBot }) : React.createElement(SettingsModal)));
          }
          createRoot(document.getElementById('root')).render(React.createElement(StoreProvider, {}, React.createElement(Probe)));
        `;
      },
      configureServer(vite) {
        vite.middlewares.use((req, res, next) => {
          const path = new URL(req.url ?? "/", "http://fixture").pathname;
          if (path !== "/__settingsshell") return next();
          res.setHeader("content-type", "text/html");
          res.end('<meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script type="module" src="/__settingsshell.js"></script>');
        });
      },
    }],
  });
  await server.listen(Number(process.env.MURAGE_E2E_UI_PORT) || await freePortBlock([0]));
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("fixture has no TCP address");
  origin = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => { await server?.close(); if (cache) safeWipeSync(cache); });

async function mount(page: Page, mode?: "simple" | "advanced") {
  if (mode) await page.addInitScript((value) => { localStorage.setItem("murage.settings.mode", value); }, mode);
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (path === "/api/desktop-secret") return json({ secret: "fixture-proof" });
    if (path === "/api/events") return route.fulfill({ status: 204 });
    if (path === "/api/bots") return json({ bots: BOTS, groups: [] });
    if (path === "/api/config") return json({ surface: "desktop", features: {}, rooms: { turnTimeoutMinutes: 5 }, profile: { name: "Sean", email: "sean@example.com" } });
    if (path === "/api/instances") return json({ instances: [] });
    if (path === "/api/routines") return json({ routines: [], runs: [] });
    if (path === "/api/webhooks") return json({ webhooks: [], attempts: [] });
    if (path === "/api/provider-connections") return json({ connections: [] });
    if (path === "/api/memory/status") return json({
      mode: "active", policyRevision: 1, deletionEpoch: 0, configuration: { excludedThreadIds: [], extractorInstanceId: null },
      scopes: [], extractors: [], backlog: { pending: 0, leased: 0, deferred: 0, failed: 0 }, records: { active: 0, candidate: 0, archived: 0 },
      model: { state: "ready", bytesDownloaded: 0, totalBytes: 0 }, deletion: { pending: 0 }, semantic: { state: "ready", done: 0, total: 0 },
    });
    if (path === "/api/memory/action") return json({ events: [], nextCursor: null, notes: [], waiting: [], records: [], subjects: [], total: 0, later: 0, links: [], items: [], bindings: [], shares: [] });
    if (path === "/api/about-me") return json({ text: "", saved: false, chars: 0, maxChars: 4000, suggestion: "" });
    return json({});
  });
  await page.goto(`${origin}/__settingsshell`);
  await expect(page.locator("output")).toHaveText("ready");
}

const dialog = (page: Page) => page.getByRole("dialog", { name: "Settings", exact: true });
const nav = (page: Page) => dialog(page).getByRole("navigation", { name: "Settings sections" });
const shot = async (page: Page, name: string) => { if (shots) await page.screenshot({ path: join(shots, `${name}.png`) }); };
const labels = (scope: ReturnType<Page["locator"]>) => scope.getByRole("button").allInnerTexts();

test("Simple is the start: bot rows and Browse bots, the header switch beside Search", async ({ page }) => {
  await mount(page);
  await expect(dialog(page)).toBeVisible();
  const groups = nav(page).getByRole("group");
  // R5 order A, with Overview on its own and the bot rows after the Bots pages.
  await expect(groups).toHaveCount(7);
  expect(await labels(nav(page).getByRole("group", { name: "Settings" }))).toEqual(["Overview"]);
  expect(await labels(nav(page).getByRole("group", { name: "AI", exact: true }))).toEqual(["Flux Router", "AI subscriptions", "Usage and cost", "Who pays", "API keys", "Engines", "Local models"]);
  expect(await labels(nav(page).getByRole("group", { name: "What bots can use" }))).toEqual(["Connected apps", "Skills", "Browser", "Computer", "Web, images and built-in tools", "MCP servers"]);
  expect(await labels(nav(page).getByRole("group", { name: "Reach your bots" }))).toEqual(["Your phone", "Your other computers", "Messaging apps", "Voice and calls"]);
  expect(await labels(nav(page).getByRole("group", { name: "This app" }))).toEqual(["General", "Backups and storage", "About and updates"]);
  expect(await labels(nav(page).getByRole("group", { name: "Help", exact: true }))).toEqual(["Health and repair"]);
  await expect(nav(page).getByRole("group", { name: "Bots" }).locator("[data-settings-bot]")).toHaveCount(5);
  await expect(nav(page).locator("[data-settings-bot]")).toHaveCount(5);
  await expect(nav(page).locator("[data-settings-bot]").first()).toContainText("Nova");
  await expect(nav(page).getByRole("button", { name: "Browse bots (7)", exact: true })).toBeVisible();
  await expect(nav(page).locator("[data-set-in-advanced], [data-settings-mode-footer]")).toHaveCount(0);
  const mode = dialog(page).getByRole("switch", { name: "Advanced settings", exact: true });
  await expect(mode).toHaveAttribute("aria-checked", "false");
  await expect(dialog(page).locator("[data-settings-page-body] #advanced-mode-heading")).toHaveCount(0);
  await expect(dialog(page).locator("header #settings-search")).toBeVisible();
  await expect(dialog(page).locator("#language-heading")).toBeVisible();
  const importRow = dialog(page).locator("#bring-your-ai-heading");
  await expect(importRow.getByRole("button")).toHaveAttribute("aria-expanded", "false");
  await expect(importRow.getByTestId("bring-your-ai")).toHaveCount(0);
  await shot(page, "simple-general-1280x800");
});

test("the mode switch keeps every sidebar page and stays in the header across navigation", async ({ page }) => {
  await mount(page);
  await dialog(page).locator('#advanced-mode-heading').click();
  await expect(nav(page).getByRole("group")).toHaveCount(7);
  const pages = nav(page).locator("[data-settings-section]:not([data-settings-section='browseBots'])");
  await expect(pages).toHaveCount(SECTION_PAGES.length);
  await expect(nav(page).getByRole("button", { name: "Voice and calls", exact: true })).toBeVisible();
  await expect(nav(page).locator("[data-settings-mode-footer]")).toHaveCount(0);
  await nav(page).getByRole("button", { name: "Usage and cost", exact: true }).click();
  await expect(dialog(page).locator("header #advanced-mode-heading")).toBeInViewport();
  await expect(dialog(page).locator('#advanced-mode-heading')).toHaveAttribute("aria-checked", "true");
  await shot(page, "adv-general-1280x800");
  await dialog(page).locator('#advanced-mode-heading').click();
  await expect(pages).toHaveCount(SECTION_PAGES.length);
  await expect(nav(page).getByRole("group", { name: "Bots" }).getByRole("button", { name: "Rules for every bot", exact: true })).toBeVisible();
  await expect(nav(page).getByRole("group")).toHaveCount(7);
});

test("a Memory link keeps Simple and lands on the page", async ({ page }) => {
  await mount(page);
  await expect(nav(page).getByRole("button", { name: "Memory", exact: true })).toBeVisible();
  await page.evaluate(() => (window as unknown as { __settings: { open: (s: string) => void } }).__settings.open("memory"));
  await expect(nav(page).getByRole("button", { name: "Memory", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(nav(page).getByRole("group")).toHaveCount(7);
  await expect(dialog(page).locator('#advanced-mode-heading')).toHaveAttribute("aria-checked", "false");
  await expect(dialog(page).locator("#memory-heading")).toBeVisible();
  await shot(page, "simple-memory-1280x800");
});

test("Browse bots lists every bot, filters, and opens one", async ({ page }) => {
  await mount(page);
  await nav(page).getByRole("button", { name: "Browse bots (7)", exact: true }).click();
  const crumbs = dialog(page).getByRole("navigation", { name: "Where you are" });
  await expect(crumbs).toContainText("Settings");
  await expect(crumbs).toContainText("Bots");
  await expect(crumbs.locator("[aria-current='page']")).toHaveText("Browse bots");
  await expect(dialog(page).locator("[data-settings-browse-row]")).toHaveCount(7);
  // Browse bots is a route, not a page: only it is marked in the sidebar, never General.
  await expect(nav(page).locator("[aria-current='page']")).toHaveCount(1);
  await shot(page, "simple-browse-bots-1280x800");
  await dialog(page).getByRole("textbox", { name: "Find a bot" }).fill("ze");
  await expect(dialog(page).locator("[data-settings-browse-row]")).toHaveCount(1);
  await dialog(page).getByRole("button", { name: "Open Zed" }).click();
  await shot(page, "simple-bot-zed-opened-1280x800");
  // The open bot is always one of the five rows under Bots.
  const botWindow = page.getByRole("dialog", { name: "Bot settings: Zed" });
  await expect(botWindow).toBeVisible();
  await expect(botWindow.locator("[data-settings-bot='zed']")).toHaveAttribute("aria-current", "page");
  await expect(botWindow.locator("[data-settings-bot]")).toHaveCount(5);
  await shot(page, "simple-bot-zed-1280x800");
});

test("the breadcrumb ends in the one Copy link, and says so when it copied", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  await mount(page, "advanced");
  await nav(page).getByRole("button", { name: "Memory", exact: true }).click();
  const crumbs = dialog(page).getByRole("navigation", { name: "Where you are" });
  await expect(crumbs).toContainText("Bots");
  await expect(crumbs.locator("[aria-current='page']")).toHaveText("Memory");
  await expect(dialog(page).locator("[data-settings-copy-link]")).toHaveCount(1);
  await dialog(page).locator("[data-settings-copy-link]").click();
  await expect(dialog(page).locator("[data-settings-copy-status]")).toHaveText("Link copied");
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("murage://settings/app/memory");
  await shot(page, "adv-memory-breadcrumb-1280x800");
});

test("a phone-width window keeps the shell: a strip of pages, nothing wider than the screen", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await mount(page);
  await expect(dialog(page)).toBeVisible();
  const wide = await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1);
  expect(wide).toBe(false);
  const select = nav(page).getByRole("combobox", { name: "Settings page", exact: true });
  await expect(select).toHaveValue("general");
  expect((await select.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await expect(dialog(page).locator("header #settings-search")).toBeInViewport();
  await expect(nav(page).getByRole("button", { name: "General", exact: true })).toBeHidden();
  await shot(page, "simple-general-390x844");
});
