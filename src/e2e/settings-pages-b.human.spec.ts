import { test, expect, type Page } from "./page-error-guard";
import { createServer, type ViteDevServer } from "vite";
import { fileURLToPath } from "node:url";
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tailwindcss from "./scoped-tailwind";
import { freePortBlock } from "../../server/testing/ports";
import { safeWipeSync } from "../../server/testing/safe-wipe.mjs";

let server: ViteDevServer;
let origin: string;
let cache: string;
const shots = process.env.SHOTS_DIR ?? "";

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
  cache = mkdtempSync(join(tmpdir(), "murage-settings-pages-b-vite-"));
  if (shots) mkdirSync(shots, { recursive: true });
  server = await createServer({
    configFile: false, root, envFile: false, cacheDir: cache,
    resolve: { alias: { "@": `${root}/src` } },
    server: { host: "127.0.0.1", strictPort: true, watch: null, hmr: false },
    plugins: [tailwindcss(), {
      name: "settings-pages-b-fixture",
      enforce: "pre",
      transform(source, id) {
        // Supply the Cloud scheme signal to the same Settings window used by Electron.
        if (id.endsWith("/src/lib/cloud-workspace.ts")) {
          return source.replace("return location?.protocol === CLOUD_PROTOCOL;",
            'return location?.protocol === CLOUD_PROTOCOL || new URLSearchParams(globalThis.location?.search).has("cloud");');
        }
      },
      resolveId(id) { if (id === "/__settingspagesb.js") return "\0settings-pages-b-fixture"; },
      load(id) {
        if (id !== "\0settings-pages-b-fixture") return;
        return `
          import React from 'react';
          import { createRoot } from 'react-dom/client';
          import { StoreProvider, useStore } from '/src/state/store.tsx';
          import { SettingsModal } from '/src/components/SettingsModal.tsx';
          import { LazyOverlay } from '/src/components/LazyOverlay.tsx';
          import { BotSettingsDialog } from '/src/components/BotSettingsDialog.tsx';
          import { openSettingsAddress } from '/src/lib/open-settings-address.ts';
          import '/src/styles.css';
          function Probe() {
            const { state, dispatch } = useStore();
            window.__settings = { hasHiddenBot: () => state.bots.some(bot => bot.id === "ivy" && bot.sidebarHidden), address: () => openSettingsAddress({ scope: 'bot', botId: 'nova', section: 'memory', name: 'clear-revoked-marks' }, { botIds: state.bots.map(bot => bot.id), selectedBotId: null }, dispatch), open: (section, anchor) => dispatch({ type: 'toggleAppSettings', open: true, section, anchor }), section: () => state.appSettingsSection, opened: () => ({ botId: state.settingsBotId, intent: state.botSettingsIntent }) };
            if (!state.bots.length) return React.createElement('output', {}, 'loading');
            // The app mounts the bot opener when a bot's page is asked for (App.tsx), and the app window otherwise.
            const settingsBot = state.settingsOpen ? state.bots.find((each) => each.id === state.settingsBotId) : undefined;
            return React.createElement(React.Fragment, {}, React.createElement('output', {}, 'ready'), settingsBot ? React.createElement(BotSettingsDialog, { key: settingsBot.id, bot: settingsBot }) : React.createElement(LazyOverlay, { name: 'settings', kind: 'window', covers: 'always', holdFocus: false, onDismiss: () => dispatch({ type: 'toggleAppSettings', open: false }) }, React.createElement(SettingsModal)));
          }
          createRoot(document.getElementById('root')).render(React.createElement(StoreProvider, {}, React.createElement(Probe)));
        `;
      },
      configureServer(vite) {
        vite.middlewares.use((req, res, next) => {
          const path = new URL(req.url ?? "/", "http://fixture").pathname;
          if (path !== "/__settingspagesb") return next();
          res.setHeader("content-type", "text/html");
          res.end('<meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script type="module" src="/__settingspagesb.js"></script>');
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

async function mount(page: Page, mode?: "simple" | "advanced", surface: "desktop" | "remote" | "cloud" = "desktop", cloud = surface === "cloud", fluxConfigured = true) {
  if (mode) await page.addInitScript((value) => { localStorage.setItem("murage.settings.mode", value); }, mode);
  // Nothing in these pages may reach a real account, catalog, image host or sign-in service.
  await page.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const gmail = { slug: "gmail", label: "Gmail", blurb: "Fixture mail", logo: null, domain: null, signIn: "managed" };
  let accounts = [{ id: "gmail-work", alias: "Work", status: "ACTIVE" }, { id: "gmail-personal", alias: "Personal", status: "ACTIVE" }];
  const services = () => ({ gmail: { connected: accounts.length > 0, accounts } });
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body });
    if (path === "/api/desktop-secret") return json({ secret: "fixture-proof" });
    if (path === "/api/events") return route.fulfill({ status: 204 });
    if (path === "/api/bots") return json({ bots: BOTS, groups: [] });
    if (path === "/api/browser-choice/setup-list") return json({ bots: [] });
    if (/^\/api\/bots\/[^/]+\/browser-extension$/.test(path)) return json({ profiles: [], bindings: [], helper: { running: false }, storeUrl: null });
    if (path === "/api/folder-trust") return json({ sources: [], records: [], record: null, gated: false });
    if (/^\/api\/bots\/[^/]+\/access$/.test(path)) return json({ enabled: false, accounts: [], catalog: [], pending: [], policy: { mode: "restricted", allowWrites: false, grants: [], revision: 1 } });
    if (path === "/api/browser-extension/clients") return json({ enabled: false, clients: [], profiles: [] });
    if (path === "/api/config") return json({ surface: surface === "remote" ? "remote" : "desktop", features: {}, rooms: { turnTimeoutMinutes: 5 }, profile: { name: "Sean", email: "sean@example.com" }, composio: { configured: fluxConfigured, mode: fluxConfigured ? "managed" : "unavailable", broker: fluxConfigured ? "flux" : null }, flux: { configured: fluxConfigured },
      ...(surface === "desktop" && fluxConfigured ? { spend: { keyFingerprint: null, monthlyLimitUsd: 20 } } : {}),
      box: { configured: false }, vps: { configured: false, sshAlias: "" }, localVm: { mode: "shared", maxInstances: 1 }, claudeCodeImport: { enabled: false, lastImportedAt: null, skills: 0, servers: 0, needsKey: 0 } });
    if (path === "/api/connectors/catalog/cached") return json(fluxConfigured ? { held: false } : { held: true, source: "cache", cards: [gmail], items: [gmail], total: 1 });
    if (path === "/api/connectors/catalog") return json({ cards: [gmail], configured: true, mode: "managed", broker: "flux", fluxConfigured: true, fluxBrokerEnabled: true, source: "api", total: 1, revalidating: false, allApps: true });
    if (path === "/api/connectors/catalog/search" || path === "/api/connectors/catalog/page") return json({ items: [gmail], total: 1, source: "api", nextCursor: null });
    if (path === "/api/connectors/connected" || path === "/api/connectors") return json({ services: services(), apps: { gmail }, configured: true, known: true, revalidating: false });
    if (path.startsWith("/api/connectors/gmail/accounts/") && route.request().method() === "DELETE") {
      accounts = accounts.filter((account) => account.id !== path.split("/").pop());
      return json({ ok: true });
    }
    if (path === "/api/mcp/servers") return json({ servers: [{ kind: "stdio", name: "fixture-tool", command: "fixture-command", args: [], envKeys: [], enabled: false }] });
    if (path === "/api/mcp/inspect") return json({ ok: true, drafts: [], notes: [] });
    if (path === "/api/email/status") return json({ enabled: true, accountState: "active", termsVersion: null, limits: {}, removing: [{ botId: "ada", address: "ada@example.test" }], otherSetups: [{ inboxId: "old", address: "old@example.test" }], accountSends: { today: 2, perDay: 10 }, ownerSignedIn: true });
    if (path === "/api/telegram/status") return json({ configured: false, paired: false, enabled: false, connecting: false, pending: 0, uncertain: 0 });
    if (path === "/api/slack/status" || path === "/api/discord/status") return json({ state: "idle", configured: false, appConfigured: false, botConfigured: false, paired: false, enabled: false, requiresRevoke: false, busy: false, pending: 0, uncertain: 0, rejected: 0, needsReview: 0, error: null, nextRetryAt: null });
    if (path === "/api/whatsapp/status") return json({ state: "idle", linked: false, enabled: false, busy: false, error: null, blockedReason: null, nextRetryAt: null, pending: 0, uncertain: 0, rejected: 0, needsReview: 0, number: null, pairing: [], settings: { mode: "self-chat", allowFrom: [], readReceipts: false, quoteReplies: "groups", groups: { policy: "disabled", senders: "members", allow: [] } } });
    if (path === "/api/house-rules") return json({ text: "", enabled: true, isDefault: false, defaultText: "" });
    if (path === "/api/people") return json({ people: [] });
    if (path === "/api/instances") return json({ instances: [] });
    if (path === "/api/routines") return json({ routines: [], runs: [] });
    if (path === "/api/webhooks") return json({ webhooks: [], attempts: [] });
    if (path === "/api/provider-connections") return json({ connections: [] });
    if (path === "/api/about-me") return json({ text: "", saved: false, chars: 0, maxChars: 4000, suggestion: "" });
    if (path === "/api/storage") return json({ freeBytes: 120e9, floorBytes: 2e9, attachments: { bytes: 3e8, inProgressBytes: 0 }, files: { bytes: 5e8 } });
    return json({});
  });
  await page.goto(`${origin}/__settingspagesb${cloud ? "?cloud=1" : ""}`);
  await expect(page.locator("output")).toHaveText("ready");
}

// ---- SETPAGES-B: pages 8 to 13 plus Apps > Messaging, Simple and Advanced, at 1280 and 390 ----
const dialog = (page: Page) => page.getByRole("dialog", { name: "Settings", exact: true });
const shot = async (page: Page, name: string) => { if (shots) await page.screenshot({ path: join(shots, `${name}.png`) }); };
const PAGES: Record<string, { section: string; title: RegExp; simpleCards: string[]; advancedCards: string[] }> = {
  about: { section: "about", title: /About/, simpleCards: ["about-version-heading", "updates-heading", "whats-new-heading", "news-heading"], advancedCards: ["diagnostics-heading", "setup-heading", "shortcuts-heading"] },
  repair: { section: "repair", title: /Health/, simpleCards: ["health-heading"], advancedCards: [] },
  mcp: { section: "mcp", title: /MCP servers/, simpleCards: ["mcp-servers-heading"], advancedCards: [] },
  connections: { section: "connections", title: /Connected apps|Apps/, simpleCards: ["connections-heading", "bot-email-heading"], advancedCards: [] },
  channels: { section: "channels", title: /Messaging apps/, simpleCards: ["telegram-settings-title", "whatsapp-allow-heading", "whatsapp-groups-heading"], advancedCards: ["slack-app-setup-heading", "discord-app-setup-heading"] },
  browser: { section: "browser", title: /Browser/, simpleCards: ["browser-settings-heading", "browser-bot-options-heading"], advancedCards: ["browser-profiles-heading", "browser-external-heading"] },
  computer: { section: "computer", title: /Computer/, simpleCards: ["computer-permissions-heading", "default-computer-heading", "computer-stop-heading"], advancedCards: ["computer-settings-heading", "computer-folders-heading", "vps-heading", "script-access-heading"] },
  companion: { section: "companion", title: /Phone/, simpleCards: ["companion-heading"], advancedCards: [] },
  backups: { section: "backups", title: /Backups/, simpleCards: ["backups-heading", "storage-heading"], advancedCards: [] },
  usage: { section: "usage", title: /Usage/, simpleCards: ["plan-usage-heading", "usage-heading", "usage-by-routine-heading", "spend-limit-heading"], advancedCards: ["usage-learning-heading", "memory-limit-heading"] },
};
const only = (process.env.SPB_PAGES ?? Object.keys(PAGES).join(",")).split(",");

if (only.includes("computer")) {
  for (const status of [
    { name: "no engine", runtime: null, ready: false, mode: "shared" },
    { name: "unready VM", runtime: "docker", ready: false, mode: "shared" },
    { name: "new private VM", runtime: "docker", ready: true, mode: "per-bot" },
  ]) {
    test(`default computer: ${status.name} cannot be selected as Local VM`, async ({ page }) => {
      await mount(page, "advanced");
      let reads = 0;
      const writes: unknown[] = [];
      page.on("request", (request) => { if (request.method() === "PATCH" && new URL(request.url()).pathname === "/api/config") writes.push(request.postDataJSON()); });
      await page.route("**/api/local-computer", (route) => { reads += 1; return route.fulfill({ json: status }); });
      await page.evaluate(() => (window as unknown as { __settings: { open: (s: string) => void } }).__settings.open("computer"));
      const choices = dialog(page).getByRole("combobox", { name: "Default computer for new bots" });
      await expect.poll(() => reads).toBeGreaterThanOrEqual(2);
      await expect(choices.locator('option[value="vm"]')).toBeDisabled();
      await expect(choices).toHaveValue("this");
      expect(writes).toEqual([]);
    });
  }

  test("default computer: a ready VM can be saved, and a failed recheck disables it without rewriting the choice", async ({ page }) => {
    await mount(page, "advanced");
    let unavailable = false;
    const writes: unknown[] = [];
    await page.route("**/api/local-computer", (route) => route.fulfill(unavailable
      ? { status: 500, json: { error: "Fixture status unavailable" } }
      : { json: { runtime: "docker", ready: true, mode: "shared" } }));
    await page.route("**/api/config", (route) => {
      if (route.request().method() !== "PATCH") return route.fallback();
      writes.push(route.request().postDataJSON());
      return route.fulfill({ json: { surface: "desktop", features: {}, rooms: { turnTimeoutMinutes: 5 }, newBotComputer: "vm", localVm: { mode: "shared", maxInstances: 2 }, composio: { configured: true, mode: "managed", broker: "flux" }, flux: { configured: true }, box: { configured: false }, vps: { configured: false, sshAlias: "" } } });
    });
    await page.evaluate(() => (window as unknown as { __settings: { open: (s: string) => void } }).__settings.open("computer"));
    const choices = dialog(page).getByRole("combobox", { name: "Default computer for new bots" });
    const vm = choices.locator('option[value="vm"]');
    await expect(vm).toBeEnabled();
    await choices.selectOption("vm");
    await expect(choices).toHaveValue("vm");
    await expect(vm).toBeEnabled();
    expect(writes).toEqual([{ computer: { defaultForNewBots: "vm" } }]);
    unavailable = true;
    await expect(vm).toBeDisabled({ timeout: 12_000 });
    await expect(choices).toHaveValue("vm");
    expect(writes).toEqual([{ computer: { defaultForNewBots: "vm" } }]);
  });

  test("default computer: the per-bot button opens the displayed bot at Access > Computer", async ({ page }) => {
    await mount(page, "advanced");
    // A hidden first bot must not supply either the label or the destination.
    await page.route((url) => url.pathname === "/api/bots", (route) => route.fulfill({ json: { bots: [bot("nova", "Nova", { hidden: true }), bot("ada", "Ada")], groups: [] } }));
    await page.reload();
    await expect(page.locator("output")).toHaveText("ready");
    await page.evaluate(() => (window as unknown as { __settings: { open: (s: string) => void } }).__settings.open("computer"));
    await expect(dialog(page).getByRole("combobox", { name: "Default computer for new bots" })).toBeVisible();
    await dialog(page).getByRole("button", { name: "Set it per bot under Ada > Access > Computer", exact: true }).click();
    // The fixture frame has no LayerSlot, so the bot window itself cannot mount here; the opener's contract is what the store now holds.
    await expect.poll(() => page.evaluate(() => (window as unknown as { __settings: { opened: () => unknown } }).__settings.opened())).toEqual({ botId: "ada", intent: { section: "access", anchor: "bot-setting-computer" } });
  });
}

for (const id of only) {
  const spec = PAGES[id]!;
  for (const mode of ["simple", "advanced"] as const) {
    for (const size of [{ w: 1280, h: 800 }, { w: 390, h: 844 }]) for (const skin of ["light", "dark"] as const) {
      test(`${id} in ${mode} at ${size.w}${skin === "dark" ? " in dark" : ""}: the cards the lock names, no sideways scroll`, async ({ page }) => {
        await page.setViewportSize({ width: size.w, height: size.h });
        page.on("console", (m) => { if (m.type() === "error") console.log("PAGEERROR", m.text().slice(0, 400)); });
        if (id === "computer") await page.addInitScript(() => { (window as unknown as { muragebox: object }).muragebox = { platform: "linux" }; });
        if (id === "companion") await page.addInitScript(() => { const st = { enabled: false, keepAwake: false, port: 4050, devices: [], pairing: null, addresses: [], lan: null }; const ok = async () => st; (window as unknown as { muragebox: unknown }).muragebox = { companion: { state: ok, start: ok, stop: ok, keepAwake: ok, lanPairing: ok, pairing: ok, cloudDesktop: ok, shareAsk: ok, revoke: ok, refreshTailscale: ok, remoteAccess: ok } }; });
        await mount(page, mode === "advanced" ? "advanced" : undefined);
        await page.evaluate((value) => document.documentElement.setAttribute("data-skin", value), skin);
        await page.evaluate((section) => (window as unknown as { __settings: { open: (s: string) => void } }).__settings.open(section), spec.section);
        await expect(dialog(page)).toBeVisible();
        await expect(dialog(page).locator("[data-settings-page-body]")).toHaveCount(1);
        const body = dialog(page);
        await expect(id === "computer" ? body.locator("#computer-permissions-heading") : body.locator("[data-settings-page-body] > div").first()).toBeVisible();
        await shot(page, `${id}-${mode}-${size.w}${skin === "dark" ? "-dark" : ""}`);
        for (const anchor of spec.simpleCards) await expect(body.locator(`#${anchor}`), anchor).toHaveCount(1);
        for (const anchor of spec.advancedCards) await expect(body.locator(`#${anchor}`), anchor).toHaveCount(mode === "advanced" || !spec.simpleCards.length ? 1 : 0);
        if (id === "usage") {
          const anchors = body.locator(".settings-usage > div[id]:visible");
          const expected = mode === "advanced" ? [...spec.simpleCards, ...spec.advancedCards] : spec.simpleCards;
          await expect(anchors).toHaveCount(expected.length);
          expect(await anchors.evaluateAll((nodes) => nodes.map((node) => node.id))).toEqual(expected);
        }
        if (mode === "simple" && spec.simpleCards.length && spec.advancedCards.length) await expect(body.locator("[data-settings-page-body] [data-settings-more]:visible")).toHaveCount(1);
        if (id === "computer" || id === "companion") {
          await expect(body.locator("[data-settings-page-body] [data-settings-more]")).toHaveCount(mode === "simple" && spec.advancedCards.length ? 1 : 0);
          expect(await page.evaluate(() => localStorage.getItem("murage.settings.mode"))).not.toBe(mode === "simple" ? "advanced" : "simple");
        }
        if (id === "computer" && mode === "advanced") await expect(dialog(page).locator("[data-selected=true]")).toContainText("Shared");
        if (id === "channels") await expect(dialog(page).locator("ol [aria-current=page]")).toHaveText("Messaging apps");
        if (id === "connections") {
          await expect(body.getByRole("textbox", { name: /^Search [\d,]+\+ apps by name/ })).toBeVisible();
          await expect(body.getByText("Pick an app below to connect it.")).toHaveCount(0);
          await expect(body.getByText("Add the key here")).toHaveCount(0);
        }
        if (size.w === 390) {
          // Phone shell (locked mockup): Search in the header and one page selector, no strip of chips hiding Search.
          const nav = dialog(page).getByRole("navigation", { name: "Settings sections" });
          const select = nav.getByRole("combobox", { name: "Settings page", exact: true });
          await expect(select).toBeVisible();
          await expect(dialog(page).locator("header #settings-search")).toBeInViewport();
          expect(await select.evaluate((node) => (node as HTMLSelectElement).selectedOptions[0]?.textContent?.length ?? 0)).toBeGreaterThan(0);
          await expect(nav.locator("[data-settings-section]:visible")).toHaveCount(0);
        }
        const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        expect(overflow).toBeLessThanOrEqual(1);
        await shot(page, `${id}-${mode}-${size.w}${skin === "dark" ? "-dark" : ""}`);
      });
    }
  }
}

if (only.includes("usage")) {
  const learning = (revision = 4, input = 100_000_000, output = 15_000_000) => ({
    revision, defaultOn: true,
    settings: { version: 3, automaticFacts: true, automaticProcedures: true, reviewMode: false, perCallOutputTokens: { extraction: 2000, grounding: 64, reflection: 8000 }, ceiling: { input, output }, callsPerMinute: 6, learnFrom: { chats: true, channels: true }, botsPaused: [] },
    ceiling: { month: "2026-11", input, output, inputUsed: 2_000_000, outputUsed: 300_000, paused: input === 0 || output === 0 },
    connection: { instanceId: "fixture", source: "chosen", label: "Fixture" },
  });
  const openUsage = async (page: Page) => {
    await page.evaluate(() => (window as unknown as { __settings: { open: (section: string) => void } }).__settings.open("usage"));
    await expect(dialog(page).locator("#usage-learning-heading")).toBeVisible();
  };
  const mountUsage = async (page: Page) => {
    // All reads and writes stay in the local fixture, including failures and retries.
    await page.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.fallback() : route.abort());
    await mount(page, "advanced");
  };

  test("usage: a conflict refresh keeps both drafts, shows saved values and uses the new revision", async ({ page }) => {
    await mountUsage(page);
    let current = learning();
    let failRead = false;
    const writes: unknown[] = [];
    await page.route("**/api/memory/status", (route) => failRead
      ? route.fulfill({ status: 500, json: { error: "Fixture read failure" } })
      : route.fulfill({ json: { learning: current } }));
    await page.route("**/api/memory/action", async (route) => {
      writes.push(route.request().postDataJSON());
      if (writes.length === 1) {
        current = learning(5, 120_000_000, 20_000_000);
        return route.fulfill({ status: 409, json: { error: "MEMORY_LEARNING_REVISION_CONFLICT" } });
      }
      current = learning(6, 250_000_000, 30_000_000);
      return route.fulfill({ json: { learning: current } });
    });
    await openUsage(page);
    const card = dialog(page).locator("#memory-limit-heading");
    await card.getByRole("button", { name: "Change limit", exact: true }).click();
    const read = card.getByLabel("Read limit (millions of tokens)", { exact: true });
    const written = card.getByLabel("Written limit (millions of tokens)", { exact: true });
    await read.fill("250"); await written.fill("30");
    expect(writes).toEqual([]);
    await card.getByRole("button", { name: "Save limit", exact: true }).click();
    await expect(card.getByRole("alert")).toContainText("Learning settings changed elsewhere.");
    await expect(read).toHaveValue("250"); await expect(written).toHaveValue("30");
    await expect(card.getByRole("button", { name: "Save limit", exact: true })).toBeDisabled();
    await expect(card.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0);
    failRead = true;
    await card.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(card.getByText("Could not load memory settings. Refresh settings to try again.", { exact: true })).toBeVisible();
    await expect(read).toHaveValue("250"); await expect(written).toHaveValue("30");
    failRead = false;
    await card.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(card.locator("#memory-limit-read-current")).toHaveText("Current saved limit: 120 million tokens.");
    await expect(card.locator("#memory-limit-written-current")).toHaveText("Current saved limit: 20 million tokens.");
    await expect(read).toHaveValue("250"); await expect(written).toHaveValue("30");
    expect(writes).toHaveLength(1);
    await card.getByRole("button", { name: "Save limit", exact: true }).click();
    await expect(card.getByRole("button", { name: "Change limit", exact: true })).toBeVisible();
    expect(writes).toEqual([
      { action: "configure", ceiling: { input: 250_000_000, output: 30_000_000 }, learningRevision: 4 },
      { action: "configure", ceiling: { input: 250_000_000, output: 30_000_000 }, learningRevision: 5 },
    ]);
  });

  test("usage: both learning cards recover from failed initial reads", async ({ page }) => {
    await mountUsage(page);
    let failRead = true;
    const writes: unknown[] = [];
    await page.route("**/api/memory/status", (route) => failRead
      ? route.fulfill({ status: 500, json: { error: "Fixture read failure" } })
      : route.fulfill({ json: { learning: learning() } }));
    await page.route("**/api/memory/action", (route) => { writes.push(route.request().postDataJSON()); return route.fulfill({ json: {} }); });
    await openUsage(page);
    const usage = dialog(page).locator("#usage-learning-heading");
    const limit = dialog(page).locator("#memory-limit-heading");
    await expect(usage.getByRole("alert")).toHaveText("Could not load learning usage. Try again.");
    await expect(limit.getByRole("alert")).toContainText("Could not load memory settings.");
    await expect(usage.getByRole("progressbar")).toHaveCount(0);
    failRead = false;
    await usage.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(usage.getByRole("progressbar")).toHaveCount(2);
    await limit.getByRole("button", { name: "Retry", exact: true }).click();
    await limit.getByRole("button", { name: "Change limit", exact: true }).click();
    await expect(limit.getByLabel("Read limit (millions of tokens)", { exact: true })).toHaveValue("100");
    await expect(limit.getByLabel("Written limit (millions of tokens)", { exact: true })).toHaveValue("15");
    expect(writes).toEqual([]);
  });

  test("usage: loading, unavailable and stale learning readings remain distinct", async ({ page }) => {
    await mountUsage(page);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let mode: "ready" | "failed" | "unavailable" = "ready";
    await page.route("**/api/memory/status", async (route) => {
      await gate;
      if (mode === "failed") return route.fulfill({ status: 500, json: { error: "Fixture read failure" } });
      return route.fulfill({ json: mode === "unavailable" ? {} : { learning: learning() } });
    });
    await openUsage(page);
    const card = dialog(page).locator("#usage-learning-heading");
    await expect(card.getByRole("status")).toHaveText("Loading…");
    await expect(card.getByRole("progressbar")).toHaveCount(0);
    release();
    await expect(card.getByRole("progressbar", { name: "Read: 2M of 100M", exact: true })).toHaveAttribute("aria-valuenow", "2");
    await expect(card.getByRole("progressbar", { name: "Written: 300k of 15M", exact: true })).toHaveAttribute("aria-valuenow", "2");
    mode = "failed";
    await card.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(card.getByRole("alert")).toContainText("Could not load learning usage.");
    await expect(card.getByRole("alert")).toContainText(/Showing last-known values from .+\. They may be out of date\./);
    await expect(card.getByRole("progressbar")).toHaveCount(2);
    await expect(card.getByText(/Runs on Fixture\./)).toBeVisible();
    mode = "ready";
    await card.getByRole("button", { name: "Retry", exact: true }).click();
    await expect(card.getByRole("alert")).toHaveCount(0);
    await expect(card.getByRole("button", { name: "Refresh", exact: true })).toBeEnabled();
    mode = "unavailable";
    await card.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(card.getByText("Nothing has been counted yet, because your bots have not started learning from your chats.", { exact: true })).toBeVisible();
    await expect(card.getByRole("progressbar")).toHaveCount(0);
    await expect(card.getByRole("alert")).toHaveCount(0);
  });
}

if (only.includes("connections")) {
  const openApps = (page: Page) => page.evaluate(() => (window as unknown as { __settings: { open: (s: string) => void } }).__settings.open("connections"));

  for (const mode of ["simple", "advanced"] as const) {
    test(`Connected apps in ${mode}: the locked landing searches the saved catalogue`, async ({ page }) => {
      await mount(page, mode, "desktop", false, false);
      await openApps(page);
      const apps = dialog(page).locator("[data-plugins-embedded]");
      const search = apps.getByRole("textbox", { name: /^Search 2,600\+ apps by name/ });
      await expect(search).toHaveAttribute("data-setting-control", "connections-heading");
      await expect(apps.locator('[data-setting-control="connections-heading"]')).toHaveCount(1);
      const gmail = apps.locator("[data-connector-slug=gmail]");
      await expect(gmail).toBeVisible();
      await search.fill("no matching app");
      await expect(gmail).toHaveCount(0);
      await search.fill("Gmail");
      await expect(gmail).toBeVisible();
    });

    test(`Connected apps in ${mode}: the unlocked landing is the search field and Check all now refreshes account status`, async ({ page }) => {
      await mount(page, mode);
      await openApps(page);
      const apps = dialog(page).locator("[data-plugins-embedded]");
      const refresh = apps.getByRole("button", { name: "Check all now", exact: true });
      await expect(apps.getByRole("textbox", { name: /^Search 2,600\+ apps by name/ })).toHaveAttribute("data-setting-control", "connections-heading");
      await expect(apps.locator('[data-setting-control="connections-heading"]')).toHaveCount(1);
      const request = page.waitForRequest(request => request.url().endsWith("/api/connectors/connected?force=1&click=1") && request.method() === "GET");
      await refresh.click();
      await request;
    });
  }

  async function choosePage(page: Page, label: string) {
    const select = dialog(page).getByRole("combobox", { name: "Settings page", exact: true });
    if (await select.isVisible()) await select.selectOption({ label });
    else await dialog(page).getByRole("button", { name: label, exact: true }).click();
  }

  test("Apps and MCP servers retain their account and server actions on separate pages", async ({ page }) => {
    await mount(page, "simple");
    let toolTests = 0;
    await page.route("**/api/mcp/servers/fixture-tool/test", (route) => route.fulfill({ json: ++toolTests === 1
      ? { ok: false, error: "Fixture tool test failed" }
      : { ok: true, tools: [{ name: "fixture_read" }] } }));
    await openApps(page);
    const apps = dialog(page).locator("[data-plugins-embedded]");
    const tools = dialog(page).locator("[data-mcp-embedded]");
    await expect(apps).toBeVisible();
    await expect(tools).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(1);
    await expect(page.getByRole("button", { name: "Close connected apps" })).toHaveCount(0);
    await expect(apps.getByText("Work", { exact: true })).toBeVisible();
    await expect(apps.getByRole("button", { name: "Check all now", exact: true })).toBeVisible();
    await apps.getByRole("tab", { name: "All", exact: true }).focus();
    await page.keyboard.press("ArrowRight");
    const connected = apps.getByRole("tab", { name: /^Connected/ });
    await expect(connected).toBeFocused();
    await expect(connected).toHaveAttribute("aria-selected", "true");
    const panelId = await connected.getAttribute("aria-controls");
    await expect(apps.locator(`[id="${panelId}"]`)).toBeVisible();
    await page.keyboard.press("Home");
    await expect(apps.getByRole("tab", { name: "All", exact: true })).toBeFocused();
    await page.keyboard.press("End");
    await expect(apps.getByRole("tab", { name: "Not connected" })).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await expect(apps.getByRole("tab", { name: /^Needs you/ })).toBeFocused();
    await page.keyboard.press("ArrowLeft");
    await expect(connected).toBeFocused();
    const deleted = page.waitForRequest((request) => request.method() === "DELETE" && request.url().endsWith("/api/connectors/gmail/accounts/gmail-work"));
    page.once("dialog", (confirmation) => confirmation.accept());
    await apps.getByRole("button", { name: "Disconnect Work from Gmail", exact: true }).click();
    await deleted;
    await expect(apps.getByText("Work", { exact: true })).toHaveCount(0);
    await expect(apps.getByText("Personal", { exact: true })).toBeVisible();
    await apps.getByRole("tab", { name: "All", exact: true }).click();
    await expect(apps.getByText("Work", { exact: true })).toHaveCount(0);
    await expect(apps.getByText("Personal", { exact: true })).toBeVisible();
    await choosePage(page, "MCP servers");
    await expect(tools).toBeVisible();
    await expect(apps).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(1);
    await tools.getByRole("button", { name: "Actions for fixture-tool" }).click();
    await tools.getByRole("menuitem", { name: "Check again", exact: true }).click();
    await expect(tools).toContainText("Fixture tool test failed");
    await tools.getByRole("button", { name: "Actions for fixture-tool" }).click();
    await tools.getByRole("menuitem", { name: "Check again", exact: true }).click();
    await expect(tools).toContainText("fixture_read");
    await expect(tools.getByText("Off", { exact: true })).toBeVisible();
    expect(toolTests).toBe(2);
    await tools.getByRole("button", { name: "Add a server", exact: true }).click();
    await tools.getByLabel("Paste a link, a command, or a short piece of settings text", { exact: true }).fill("npx -y @fixture/tool");
    await choosePage(page, "Messaging apps");
    await expect(tools).toBeHidden();
    await choosePage(page, "MCP servers");
    await expect(dialog(page)).toBeVisible();
    await expect(tools.getByLabel("Paste a link, a command, or a short piece of settings text", { exact: true })).toHaveValue("npx -y @fixture/tool");
  });

  for (const mode of ["simple", "advanced"] as const) test(`Messaging apps shares the page body in ${mode} and preserves drafts across tabs`, async ({ page }) => {
    await mount(page, mode);
    const writes: unknown[] = [];
    let saved = false;
    let finishSave!: () => void;
    const holdSave = new Promise<void>(resolve => { finishSave = resolve; });
    await page.route("**/api/config", async route => {
      if (route.request().method() !== "PUT") return route.fallback();
      writes.push(route.request().postDataJSON());
      if (writes.length === 1) return route.fulfill({ status: 503, json: {} });
      await holdSave;
      saved = true;
      await route.fulfill({ json: { ok: true } });
    });
    await page.route("**/api/telegram/status", route => route.fulfill({
      json: { configured: saved, enabled: false, paired: false, connecting: false, pending: saved ? 1 : 0, uncertain: 0 },
    }));
    await openApps(page);
    const body = dialog(page);
    await expect(body).toBeVisible();
    const selector = body.getByRole("combobox", { name: "Settings page", exact: true });
    const phone = await selector.isVisible();
    const nav = body.getByRole("navigation", { name: "Settings sections" });
    const computer = nav.getByRole("button", { name: "Computer", exact: true });
    if (phone) {
      await selector.press("End");
      await expect(selector).toHaveValue("repair");
      await page.keyboard.press("Home");
      await expect(selector).toHaveValue("overview");
      await openApps(page);
      await expect(selector).toHaveValue("connections");
    } else {
      await computer.focus();
      await page.keyboard.press("End");
      await expect(nav.getByRole("button", { name: "Health and repair", exact: true })).toBeFocused();
      await page.keyboard.press("Home");
      await expect(nav.getByRole("button", { name: "Overview", exact: true })).toBeFocused();
    }
    const navigate = async (label: string, section: string) => {
      const before = section === "messaging" ? { label: "Your other computers", value: "remote", arrow: "ArrowDown" }
        : { label: "Skills", value: "skills", arrow: "ArrowUp" };
      if (phone) {
        await selector.selectOption(before.value);
        await selector.focus();
        await expect(selector).toBeFocused();
        await page.keyboard.press(before.arrow);
        await expect(selector).toHaveValue(section);
      } else {
        const button = nav.getByRole("button", { name: label, exact: true });
        await nav.getByRole("button", { name: before.label, exact: true }).focus();
        await page.keyboard.press(before.arrow);
        await expect(button).toBeFocused();
        await page.keyboard.press("Enter");
        await expect(button).toHaveAttribute("aria-current", "page");
      }
    };
    await navigate("Messaging apps", "messaging");
    await expect(dialog(page).locator("[data-plugins-embedded]")).toBeHidden();
    const token = dialog(page).locator('[data-setting-control="telegram-settings-title"]');
    await token.fill("fixture-unsaved-token");
    for (const anchor of ["telegram-settings-title", "slack-settings-title", "discord-settings-title", "whatsapp-settings-title"]) await expect(dialog(page).locator(`#${anchor}`)).toBeVisible();
    await expect(dialog(page).locator("#slack-app-setup-heading")).toHaveCount(mode === "advanced" ? 1 : 0);
    await navigate("Connected apps", "connections");
    await expect(body.locator("[data-plugins-embedded]")).toBeVisible();
    await expect(token).toBeHidden();
    await expect(token).toHaveCount(0);
    await page.keyboard.press("Tab");
    await expect(body.locator('[data-setting-control="telegram-settings-title"]:focus')).toHaveCount(0);
    await navigate("Messaging apps", "messaging");
    await expect(token).toHaveValue("fixture-unsaved-token");
    await expect(token).toHaveAttribute("type", "password");
    expect(await page.evaluate(() => [localStorage, sessionStorage].some(storage =>
      Object.values(storage).some(value => value.includes("fixture-unsaved-token"))))).toBe(false);
    expect(writes).toEqual([]);

    const save = body.getByRole("button", { name: "Save token", exact: true });
    await save.click();
    await expect(body.getByRole("alert")).toContainText("Telegram setup could not be completed.");
    await navigate("Connected apps", "connections");
    await navigate("Messaging apps", "messaging");
    await expect(token).toHaveValue("fixture-unsaved-token");
    await body.getByRole("button", { name: "Cancel draft", exact: true }).click();
    await navigate("Connected apps", "connections");
    await navigate("Messaging apps", "messaging");
    await expect(token).toHaveValue("");
    expect(writes).toEqual([{ telegram: { botToken: "fixture-unsaved-token" } }]);

    await token.fill("fixture-saved-token");
    try {
      await save.click();
      await expect.poll(() => writes.length).toBe(2);
      await navigate("Connected apps", "connections");
      await navigate("Messaging apps", "messaging");
      await expect(token).toHaveValue("fixture-saved-token");
      await expect(token).toBeDisabled();
      await expect(body.getByRole("region", { name: "Telegram", exact: true }).getByRole("status").filter({ hasText: "Not set up" })).toBeVisible();
    } finally { finishSave(); }
    await expect(token).toHaveValue("");
    await expect(body.getByRole("region", { name: "Telegram", exact: true }).getByRole("status").filter({ hasText: "Waiting for pairing" })).toBeVisible();
    expect(writes).toEqual([
      { telegram: { botToken: "fixture-unsaved-token" } },
      { telegram: { botToken: "fixture-saved-token" } },
    ]);
    await navigate("Connected apps", "connections");
    await expect(dialog(page)).toBeVisible();
  });

  test("Telegram stops polling when Settings leaves Messaging apps", async ({ page }) => {
    await mount(page, "simple");
    const time = Date.now();
    await page.clock.install({ time });
    await page.clock.pauseAt(time + 60_000);
    const pollInterval = 2_000;
    const readCount = await page.evaluateHandle(() => {
      let reads = 0;
      const fetch = window.fetch;
      window.fetch = async (input, init) => {
        if (input !== "/api/telegram/status") return fetch(input, init);
        // Count at fetch time so the clock step and assertion share the same browser.
        reads++;
        return Response.json({ configured: true, paired: reads % 2 === 1, enabled: true, connecting: false, pending: 0, uncertain: 0 });
      };
      return () => reads;
    });
    const statusReads = () => readCount.evaluate(read => read());

    await openApps(page);
    await expect(dialog(page)).toBeVisible();
    await choosePage(page, "Messaging apps");
    const telegram = dialog(page).getByRole("region", { name: "Telegram", exact: true });
    const status = telegram.getByRole("status");
    await expect(status).toHaveText("Paired");
    expect(await statusReads()).toBe(1);
    await page.clock.runFor(pollInterval);
    await expect(status).toHaveText("Waiting for pairing");
    expect(await statusReads()).toBe(2);

    await choosePage(page, "Connected apps");
    await expect(telegram).toHaveCount(0);
    await page.clock.runFor(pollInterval);
    expect(await statusReads(), "Telegram status reads after leaving Messaging apps").toBe(2);

    await choosePage(page, "Messaging apps");
    await expect(status).toHaveText("Paired");
    expect(await statusReads()).toBe(3);
    await page.clock.runFor(pollInterval);
    await expect(status).toHaveText("Waiting for pairing");
    expect(await statusReads()).toBe(4);
  });

  test("An unsaved Telegram token stays in page memory only and is gone after the app reloads", async ({ page }) => {
    await mount(page, "simple");
    const draft = "fixture-memory-only-token";
    const sent: string[] = [];
    page.on("request", request => sent.push(`${request.url()} ${request.postData() ?? ""}`));
    const logged: string[] = [];
    page.on("console", message => logged.push(message.text()));
    await page.route("**/api/telegram/status", route => route.fulfill({
      json: { configured: false, enabled: false, paired: false, connecting: false, pending: 0, uncertain: 0 },
    }));
    await openApps(page);
    await expect(dialog(page)).toBeVisible();
    await choosePage(page, "Messaging apps");
    const token = dialog(page).locator('[data-setting-control="telegram-settings-title"]');
    await token.fill(draft);
    await choosePage(page, "Connected apps");
    await expect(token).toHaveCount(0);
    await choosePage(page, "Messaging apps");
    await expect(token).toHaveValue(draft);
    const kept = await page.evaluate(async value => {
      const stores = [localStorage, sessionStorage].some(storage => Object.keys(storage).some(key => `${key}${storage.getItem(key)}`.includes(value)));
      const databases = (await indexedDB.databases()).map(database => database.name ?? "");
      const caches = "caches" in window ? await window.caches.keys() : [];
      return { stores, cookie: document.cookie.includes(value), url: location.href.includes(value), databases, caches };
    }, draft);
    expect(kept).toEqual({ stores: false, cookie: false, url: false, databases: [], caches: [] });
    expect(sent.filter(line => line.includes(draft))).toEqual([]);
    expect(logged.filter(line => line.includes(draft))).toEqual([]);

    await page.reload();
    await openApps(page);
    await expect(dialog(page)).toBeVisible();
    await choosePage(page, "Messaging apps");
    await expect(token).toBeVisible();
    await expect(token).toHaveValue("");
  });

  test("Telegram status refreshes when a save finishes after Settings left and came back", async ({ page }) => {
    await mount(page, "simple");
    let saved = false;
    let finishSave!: () => void;
    const holdSave = new Promise<void>(resolve => { finishSave = resolve; });
    let puts = 0;
    await page.route("**/api/config", async route => {
      if (route.request().method() !== "PUT") return route.fallback();
      puts++;
      await holdSave;
      saved = true;
      await route.fulfill({ json: { ok: true } });
    });
    await page.route("**/api/telegram/status", route => route.fulfill({
      json: { configured: saved, enabled: false, paired: false, connecting: false, pending: saved ? 1 : 0, uncertain: 0 },
    }));
    await openApps(page);
    await expect(dialog(page)).toBeVisible();
    await choosePage(page, "Messaging apps");
    const telegram = dialog(page).getByRole("region", { name: "Telegram", exact: true });
    await dialog(page).locator('[data-setting-control="telegram-settings-title"]').fill("fixture-saved-token");
    await dialog(page).getByRole("button", { name: "Save token", exact: true }).click();
    await expect.poll(() => puts).toBe(1);
    await choosePage(page, "Connected apps");
    await expect(telegram).toHaveCount(0);
    await choosePage(page, "Messaging apps");
    await expect(telegram.getByRole("status").filter({ hasText: "Not set up" })).toBeVisible();
    finishSave();
    await expect(telegram.getByRole("status").filter({ hasText: "Waiting for pairing" })).toBeVisible();
  });

  test("A Telegram save that fails after Settings left and came back shows the error and keeps the typed token", async ({ page }) => {
    await mount(page, "simple");
    let failSave!: () => void;
    const holdSave = new Promise<void>(resolve => { failSave = resolve; });
    let puts = 0;
    await page.route("**/api/config", async route => {
      if (route.request().method() !== "PUT") return route.fallback();
      puts++;
      await holdSave;
      await route.fulfill({ status: 400, json: { error: "fixture save failure" } });
    });
    await page.route("**/api/telegram/status", route => route.fulfill({
      json: { configured: false, enabled: false, paired: false, connecting: false, pending: 0, uncertain: 0 },
    }));
    await openApps(page);
    await expect(dialog(page)).toBeVisible();
    await choosePage(page, "Messaging apps");
    const telegram = dialog(page).getByRole("region", { name: "Telegram", exact: true });
    const token = dialog(page).locator('[data-setting-control="telegram-settings-title"]');
    await token.fill("fixture-failed-token");
    await dialog(page).getByRole("button", { name: "Save token", exact: true }).click();
    await expect.poll(() => puts).toBe(1);
    await choosePage(page, "Connected apps");
    await expect(telegram).toHaveCount(0);
    await choosePage(page, "Messaging apps");
    await expect(telegram.getByRole("button", { name: "Saving…", exact: true })).toBeVisible();
    failSave();
    await expect(telegram.getByRole("alert")).toHaveText("Telegram setup could not be completed. Check the token and connection, then refresh or try again.");
    await expect(token).toHaveValue("fixture-failed-token");
    await expect(telegram.getByRole("button", { name: "Save token", exact: true })).toBeEnabled();
  });

  test("A pairing code requested by a save that ends after Settings left and came back is shown", async ({ page }) => {
    await mount(page, "simple");
    let saved = false;
    let finishSave!: () => void;
    const holdSave = new Promise<void>(resolve => { finishSave = resolve; });
    let puts = 0;
    const pairs: number[] = [];
    await page.route("**/api/config", async route => {
      if (route.request().method() !== "PUT") return route.fallback();
      puts++;
      await holdSave;
      saved = true;
      await route.fulfill({ json: { ok: true } });
    });
    await page.route("**/api/telegram/pair", route => {
      const expiresAt = Date.now() + 10 * 60_000;
      pairs.push(expiresAt);
      return route.fulfill({ json: { code: "FIXTUREPAIR42", expiresAt, botIdentityId: "fixture-bot" } });
    });
    await page.route("**/api/telegram/status", route => route.fulfill({
      json: { configured: saved, enabled: pairs.length > 0, paired: false, connecting: false, pending: 0, uncertain: 0, pairingExpiresAt: pairs.at(-1) ?? null },
    }));
    await openApps(page);
    await expect(dialog(page)).toBeVisible();
    await choosePage(page, "Messaging apps");
    const telegram = dialog(page).getByRole("region", { name: "Telegram", exact: true });
    await dialog(page).locator('[data-setting-control="telegram-settings-title"]').fill("fixture-saved-token");
    await dialog(page).getByRole("button", { name: "Save token", exact: true }).click();
    await expect.poll(() => puts).toBe(1);
    await choosePage(page, "Connected apps");
    await expect(telegram).toHaveCount(0);
    await choosePage(page, "Messaging apps");
    await expect(telegram.getByRole("status").filter({ hasText: "Not set up" })).toBeVisible();
    finishSave();
    // The save's own pairing request happens: the code it returns must be on the page now open.
    await expect.poll(() => pairs.length).toBe(1);
    await expect(telegram.getByText("/pair FIXTUREPAIR42", { exact: true })).toBeVisible();
    await expect(telegram.getByRole("button", { name: "Copy pairing command", exact: true })).toBeVisible();
  });

  for (const surface of ["phone", "paired-browser", "remote-cloud", "cloud"] as const) test(`Apps retains account and email readouts on ${surface}`, async ({ page }) => {
    await page.setViewportSize({ width: surface === "phone" ? 390 : 1280, height: 844 });
    const mutations: string[] = [];
    const computerReads: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (/^\/api\/(connectors|email|mcp|config|telegram)(\/|$)/.test(path) && request.method() !== "GET") mutations.push(path);
      if (/^\/api\/mcp(\/|$)/.test(path)) computerReads.push(path);
    });
    const cloud = surface === "cloud" || surface === "remote-cloud";
    await mount(page, "advanced", surface === "cloud" ? "cloud" : "remote", cloud);
    await openApps(page);
    const body = dialog(page);
    const apps = body.locator("[data-plugins-embedded]");
    await apps.getByRole("tab", { name: /^Connected/ }).click();
    await expect(apps.getByText("Work", { exact: true })).toBeVisible();
    await expect(apps.getByText("Personal", { exact: true })).toBeVisible();
    const disconnect = apps.getByRole("button", { name: "Disconnect Work from Gmail", exact: true });
    const stub = body.getByTestId("settings-stub-connections-heading");
    if (surface === "cloud") {
      await expect(stub).toHaveCount(0);
      await expect(disconnect).toBeEnabled();
      const confirmation = page.waitForEvent("dialog");
      const click = disconnect.click();
      const prompt = await confirmation;
      await prompt.dismiss();
      await click;
      expect(prompt.message()).toContain("Disconnect “Work” from Gmail?");
      await expect(disconnect).toBeEnabled();
    } else {
      await expect(disconnect).toBeDisabled();
      await expect(stub).toBeVisible();
    }
    const email = body.getByTestId("bot-email-readout");
    await expect(email).toContainText("Bot email is on for this account.");
    await expect(email).toContainText("ada@example.test");
    await expect(email).toContainText("old@example.test");
    await expect(email).toContainText("2 of 10");
    await expect(email.getByRole("switch")).toHaveCount(0);
    await expect(body.getByTestId("settings-stub-bot-email-heading")).toBeVisible();
    await choosePage(page, "MCP servers");
    await expect(body.getByTestId("settings-stub-mcp-servers-heading")).toBeVisible();
    await choosePage(page, "Messaging apps");
    if (cloud) {
      // b4ff58a3d26 (chantokendesk2): the paired Cloud window draws the real Telegram card, which saves to the Cloud home
      // (channels-cloud-route.dom.test.ts); opening the page still writes nothing.
      await expect(body.getByTestId("settings-stub-telegram-settings-title")).toHaveCount(0);
      await expect(body.locator('input[data-setting-control="telegram-settings-title"]')).toHaveCount(1);
      await expect(body.getByText("Your token will be stored encrypted on your Cloud home and will not be shown again here.").first()).toBeVisible();
    } else {
      await expect(body.getByTestId("settings-stub-telegram-settings-title")).toBeVisible();
      await expect(body.locator('input[type="password"]')).toHaveCount(0);
    }
    expect(mutations).toEqual([]);
    expect(computerReads).toEqual([]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(1);
  });
}

// ---- SIMPLE-COPY (PAGES-B-astra.md section 6, 8 A8, 9 B4/B6/B7, 10): caps, banned words, markers, arrival, retry ----
const simpleWords = (text: string) => text.split(/\s+/).filter((token) => /[\p{L}\p{N}]/u.test(token)).length;
const BANNED_ALL = [/—/, /\bsafe(ly)?\b/i];
const BANNED_BY_PAGE: Record<string, RegExp[]> = {
  companion: [/\btailnet/i, /\bhttps?\b/i, /certificate/i, /\bport\b/i, /browser door/i, /\bdoor\b/i, /loopback/i, /funnel/i, /tailscale serve/i, /sidecar/i, /\burl\b/i, /\bdns\b/i, /\blan\b/i],
  backups: [/repository/i, /snapshot/i, /chmod/i, /\.age\b/i, /\bs3\b/i, /\bsftp\b/i, /catalogue/i, /archive/i, /credential/i],
  channels: [/credential/i, /socket mode/i, /oauth/i, /\bguild/i, /\bscopes?\b/i, /\bapi\b/i, /ingress/i, /\bchannels\b/i, /Murage Desktop/],
};
/** S1 and S2 over the open page: total words, every element with its own text node (marked leaves removed) checked for length and bans. */
async function readSimple(page: Page) {
  return page.evaluate(() => {
    const body = document.querySelector("[data-settings-page-body]") as HTMLElement;
    const marked = Array.from(body.querySelectorAll("[data-copy-value]")).map((node) => (node as HTMLElement).innerText);
    const strip = (value: string) => marked.reduce((out, mark) => (mark ? out.split(mark).join("") : out), value);
    const blocks = Array.from(body.querySelectorAll("*"))
      .filter((node) => (node as HTMLElement).checkVisibility() && Array.from(node.childNodes).some((child) => child.nodeType === 3 && (child.textContent ?? "").trim() !== "") && !(node as HTMLElement).hasAttribute("data-copy-value"))
      .map((node) => strip((node as HTMLElement).innerText ?? ""));
    // B4 rule 5: a text node that holds an address, a path or a .age name must sit directly in a marked leaf.
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    const unmarked: string[] = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const parent = node.parentElement as HTMLElement | null;
      if (parent && parent.checkVisibility() && /https?:\/\/|\/[\w.-]+\/|\.age\b/.test(node.textContent ?? "") && !parent.hasAttribute("data-copy-value")) unmarked.push((node.textContent ?? "").trim());
    }
    const faults = Array.from(body.querySelectorAll('[role="alert"], [data-fault]')).flatMap((root) => [root, ...Array.from(root.querySelectorAll("*"))]).map((node) => strip((node as HTMLElement).innerText ?? ""));
    return { all: body.innerText, blocks, faults, unmarked, markers:Array.from(body.querySelectorAll("[data-copy-value]")).map((node) => ({ kind: node.getAttribute("data-copy-value"), tag: node.tagName, kids: node.children.length, text: (node.textContent ?? "").trim() })) };
  });
}
const checkSimple = async (page: Page, id: "companion" | "channels" | "backups", cap: number, prose = 20) => {
  // A page loads lazily: read again until two reads agree, so the count is of the settled page.
  let read = await readSimple(page);
  for (let i = 0; i < 16; i += 1) { await page.waitForTimeout(250); const next = await readSimple(page); const settled = next.all === read.all && simpleWords(next.all) > 12; read = next; if (settled) break; }
  console.log(`SPBWORDS ${id} ${cap} ${simpleWords(read.all)}`); if (process.env.SPB_DUMP) console.log(read.all);
  expect(simpleWords(read.all), `${id} words`).toBeLessThanOrEqual(cap);
  for (const block of read.blocks) {
    // The Settings redesign's reviewed storage choices name both protocols in this one line (r2016).
    const clean = id === "backups" && block === "On storage you rent (S3) or on another computer (SFTP)"
      ? block.replace(/ \(S3\)| \(SFTP\)/g, "") : block.replace(/"MagicDNS"|"Enable HTTPS"/g, "");
    for (const ban of [...BANNED_ALL, ...BANNED_BY_PAGE[id]]) expect(clean, `${ban} in: ${block}`).not.toMatch(ban);
  }
  expect(read.unmarked, "addresses, paths and .age names sit in marked leaves").toEqual([]);
  // A3: prose is at most 20 words, fault text (role=alert) at most 40.
  const fault = new Set(read.faults);
  return { read, long: read.blocks.filter((block) => simpleWords(block) > (fault.has(block) ? 40 : prose)) };
};
/** S4a: a control by its visible text or accessible name, whatever its role (button, switch, checkbox, link, field). */
const ctl = (body: ReturnType<Page["locator"]>, label: string) =>
  body.locator(`button:has-text("${label}"), a:has-text("${label}"), [aria-label*="${label}"]`).or(body.getByLabel(label)).first();
const expectControls = async (body: ReturnType<Page["locator"]>, enabled: string[], disabled: string[] = []) => {
  for (const label of enabled) { await ctl(body, label).scrollIntoViewIfNeeded(); await expect(ctl(body, label), `${label} visible`).toBeVisible(); await expect(ctl(body, label), `${label} enabled`).toBeEnabled(); }
  for (const label of disabled) { await ctl(body, label).scrollIntoViewIfNeeded(); await expect(ctl(body, label), `${label} visible`).toBeVisible(); await expect(ctl(body, label), `${label} disabled`).toBeDisabled(); }
};
const PAIR_TOKEN = `murage_pair_${"A".repeat(43)}`;
const ADDRESS = /^(https?:\/\/)?[a-z0-9-]+(\.[a-z0-9-]+)*(:\d{1,5})?(\/[\w.~/-]*)?$/i;
const phoneStub = async (page: Page, patch: Record<string, unknown> = {}) => {
  await page.addInitScript((extra) => {
    const st = { enabled: false, keepAwake: false, port: 4050, devices: [], pairing: null, addresses: [], lan: null, ...extra };
    const ok = async () => st;
    (window as unknown as { muragebox: unknown }).muragebox = { companion: { state: ok, start: ok, stop: ok, keepAwake: ok, lanPairing: ok, pairing: ok, cloudDesktop: ok, shareAsk: ok, revoke: ok, refreshTailscale: ok, remoteAccess: ok } };
  }, patch);
};
const openSection = async (page: Page, section: string) => {
  await page.evaluate((value) => (window as unknown as { __settings: { open: (s: string) => void } }).__settings.open(value), section);
  await expect(dialog(page).locator("[data-settings-page-body]")).toHaveCount(1);
};

if (only.includes("companion")) {
  const PHONE: Record<string, { patch: Record<string, unknown>; cap: number; controls: string[] }> = {
    P1: { patch: {}, cap: 110, controls: ["Turn on", "How this works"] },
    P3: { patch: { enabled: true, browser: { scheme: "http", host: "100.64.0.7", port: 4317 }, remoteAccess: { on: false, desired: false, url: null, available: true, reason: "no-certificates", problem: null } }, cap: 190, controls: ["Open Tailscale settings"] },
    P4: { patch: { enabled: true, browser: { scheme: "https", host: "murage-box.tail0a1b.ts.net", port: 443 }, remoteAccess: { on: true, desired: true, url: "https://murage-box.tail0a1b.ts.net", available: true, reason: null, problem: null }, devices: [{ id: "d1", name: "Ada's phone", createdAt: Date.now() - 3600_000, lastSeenAt: Date.now() - 60_000, cloudDesktopAccess: false }], lanPairing: { on: true, chosen: true, mode: "loopback", unencrypted: true, note: null } }, cap: 200, controls: ["Copy address", "Remove Ada's phone", "Turn off", "Computer view access"] },
  };
  for (const [name, fixture] of Object.entries(PHONE)) {
    test(`phone ${name} in Simple: word cap, no banned word, no long block, honest value markers`, async ({ page }) => {
      await phoneStub(page, fixture.patch);
      await mount(page, "simple");
      await openSection(page, "companion");
      const { read, long } = await checkSimple(page, "companion", fixture.cap);
      expect(long, "blocks over 20 words").toEqual([]);
      for (const marker of read.markers) {
        expect(["address", "path"]).toContain(marker.kind);
        expect(["SPAN", "CODE", "A"]).toContain(marker.tag);
        expect(marker.kids).toBe(0);
        expect(marker.text).toMatch(ADDRESS);
      }
      await expectControls(dialog(page), fixture.controls);
      if (name === "P3") {
        await expect(dialog(page).getByText("Turn on secure links in Tailscale")).toBeVisible();
        await expect(dialog(page).getByText("Scan the code below with the Murage app")).toHaveCount(0);
        await expect(dialog(page).getByText("On. A browser can sign in now. The phone app needs a secure link: steps below.")).toBeVisible();
      }
      if (name === "P4") {
        await expect(dialog(page).getByText("On. Scan the code below with the Murage app on your phone.")).toBeVisible();
        await expect(dialog(page).getByRole("button", { name: "Copy address" })).toBeVisible();
        await expect(dialog(page).getByText("Recent activity")).toHaveCount(0);
      }
      await shot(page, `companion-simple-${name}`);
    });
    test(`phone ${name} in Advanced keeps today's text and opens How this works`, async ({ page }) => {
      await phoneStub(page, fixture.patch);
      await mount(page, "advanced");
      await openSection(page, "companion");
      await expect(dialog(page).getByText("Over your own tailnet, never the internet.")).toBeVisible();
      await expect(dialog(page).getByRole("button", { name: "How this works" })).toHaveAttribute("aria-expanded", "true");
      await expect(dialog(page).getByText("Recent activity")).toBeVisible();
      await expect(dialog(page).getByRole("link", { name: "View guide" })).toBeVisible();
    });
  }
  test("phone: the Simple confirm dialog is plain, and Turn on starts the door", async ({ page }) => {
    await phoneStub(page);
    await mount(page, "simple");
    await openSection(page, "companion");
    await dialog(page).getByRole("switch", { name: /^Turn on/ }).click();
    const confirm = page.getByRole("dialog", { name: "Let your devices open Murage?" });
    await expect(confirm).toBeVisible();
    const words = await confirm.innerText();
    for (const ban of [...BANNED_ALL, ...BANNED_BY_PAGE.companion]) expect(words).not.toMatch(ban);
    await expect(confirm.getByRole("button", { name: "Turn on", exact: true })).toBeVisible();
    await confirm.getByRole("button", { name: "Cancel" }).click();
  });
}

if (only.includes("channels")) {
  test("messaging M1 in Simple: cap 100, plain words, one Set up button per app but Telegram, token field in view", async ({ page }) => {
    await mount(page, "simple");
    await openSection(page, "channels");
    const { long } = await checkSimple(page, "channels", 100);
    expect(long, "blocks over 20 words").toEqual([]);
    const body = dialog(page);
    await expect(body.getByRole("textbox", { name: "Bot token" })).toBeVisible();
    await expectControls(body, ["Refresh status"], ["Save token"]);
    await expect(body.getByRole("button", { name: "Set up Telegram" })).toHaveCount(0);
    for (const app of ["Slack", "Discord", "WhatsApp"]) await expect(body.getByRole("button", { name: `Set up ${app}` })).toBeVisible();
    await expect(body.getByRole("button", { name: "How this works" })).toHaveCount(4);
    // Telegram, Slack and Discord say "Not set up"; WhatsApp keeps its own link status.
    await expect(body.getByText("Not set up", { exact: true })).toHaveCount(3);
  });
  test("messaging M2 in Simple: Set up Slack opens its area, cap 140, plain words", async ({ page }) => {
    await mount(page, "simple");
    await openSection(page, "channels");
    await dialog(page).getByRole("button", { name: "Set up Slack" }).click();
    const { long } = await checkSimple(page, "channels", 140);
    expect(long, "blocks over 20 words").toEqual([]);
    await expect(dialog(page).getByRole("group", { name: /Slack/ })).toBeVisible();
  });
  test("messaging in Advanced: every field shown, no Set up buttons, How this works open", async ({ page }) => {
    await mount(page, "advanced");
    await openSection(page, "channels");
    const body = dialog(page);
    for (const app of ["Slack", "Discord", "WhatsApp"]) await expect(body.getByRole("button", { name: `Set up ${app}` })).toHaveCount(0);
    for (const button of await body.getByRole("button", { name: "How this works" }).all()) await expect(button).toHaveAttribute("aria-expanded", "true");
  });
  test("a Messaging link keeps focus on its one Advanced row when Telegram finishes loading", async ({ page }) => {
    await mount(page, "simple");
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/telegram/status", async route => { await ready; await route.fallback(); });
    await page.evaluate(() => (window as unknown as { __settings: { open: (s: string, a: string) => void } }).__settings.open("messaging", "slack-app-setup-heading"));
    const body = dialog(page);
    const link = body.locator('[data-setting-control="slack-app-setup-heading"]');
    try { await expect(link).toBeFocused(); } finally { release(); }
    await expect(body.locator("#telegram-settings-title [role=status]")).toHaveText("Not set up");
    expect(await link.evaluate(element => document.activeElement === element)).toBe(true);
    await expect(body.locator("#discord-app-setup-heading")).toHaveCount(0);
    await expect(body.locator("#whatsapp-allow-heading, #whatsapp-groups-heading")).toHaveCount(2);
    await expect(body.locator("#advanced-mode-heading")).not.toBeChecked();
  });
  test("S5: a Telegram draft and an open Setup area survive Simple to Advanced and back", async ({ page }) => {
    await mount(page, "simple");
    await openSection(page, "channels");
    const token = dialog(page).getByRole("textbox", { name: "Bot token" });
    await token.fill("123456:draft");
    await dialog(page).getByRole("button", { name: "Set up Slack" }).click();
    const more = dialog(page).locator("[data-settings-more]");
    await more.click();
    await expect(dialog(page).locator("#discord-app-setup-heading")).toBeVisible();
    await expect(dialog(page).locator("#advanced-mode-heading")).not.toBeChecked();
    await more.click();
    await expect(dialog(page).locator("#discord-app-setup-heading")).toHaveCount(0);
    await dialog(page).locator("#advanced-mode-heading").click();
    await expect(dialog(page).getByRole("button", { name: "Set up Slack" })).toHaveCount(0);
    await expect(dialog(page).getByRole("textbox", { name: "Bot token" }).first()).toHaveValue("123456:draft");
  });
  test("S5: searching 'slack bot token' opens the Slack Setup area and focuses its field; 'bot token' keeps Telegram's field", async ({ page }) => {
    await page.addInitScript(() => { (window as unknown as { muragebox: unknown }).muragebox = { setCredential: async () => undefined }; });
    await mount(page, "simple");
    await page.evaluate(() => (window as unknown as { __settings: { open: (s: string) => void } }).__settings.open("general"));
    const search = dialog(page).locator("#settings-search");
    await search.fill("slack bot token");
    await dialog(page).locator("[data-settings-result^='channels.slack']").first().click();
    await expect(dialog(page).getByRole("group", { name: /Slack/ })).toBeVisible();
    await expect.poll(() => page.evaluate(() => (document.activeElement as HTMLElement | null)?.closest("[data-setup-area-region]") !== null)).toBe(true);
    await page.evaluate(() => (window as unknown as { __settings: { open: (s: string) => void } }).__settings.open("general"));
    await dialog(page).locator("#settings-search").fill("bot token");
    await dialog(page).locator("[data-settings-result='channels.telegram']").first().click();
    await expect.poll(() => page.evaluate(() => document.activeElement?.getAttribute("data-setting-control") ?? "")).toBe("telegram-settings-title");
  });
  for (const mode of ["simple", "advanced"] as const) {
    test(`S6 in ${mode}: a failed first Telegram status read is recoverable with Refresh status`, async ({ page }) => {
      let reads = 0;
      await mount(page, mode);
      // Registered after mount() so it wins over the page's own /api/** fixture (the later route runs first).
      await page.route("**/api/telegram/status", (route) => (++reads === 1 ? route.abort() : route.fulfill({ json: { configured: false, paired: false, enabled: false, connecting: false, pending: 0, uncertain: 0 } })));
      await openSection(page, "channels");
      const body = dialog(page);
      await expect(body.getByText("Telegram setup could not be completed. Check the token and connection, then refresh or try again.")).toBeVisible();
      await expect(body.getByRole("button", { name: "Save token" })).toBeDisabled();
      await body.getByRole("button", { name: "Refresh status" }).first().click();
      await expect(body.getByText("Not set up").first()).toBeVisible();
      await expect(body.getByRole("textbox", { name: "Bot token" }).first()).toBeFocused();
      await body.getByRole("textbox", { name: "Bot token" }).first().fill("123456:abc");
      await expect(body.getByRole("button", { name: "Save token" })).toBeEnabled();
    });
  }
}

// ---- B12: the remaining SIMPLE-COPY fixtures (design 6, 8 A7/A8, 9 B2-B6, 10 R3): Backups B1-B5, Messaging M3, Phone P2 ----
const ref = { installationRef: "fixture_install", destinationRef: "fixture_dest", recoveryRef: "fixture_key", destinationLabel: "~/Backups", recoveryLabel: "recovery.age" };
const onSchedule = { enabled: true, ...{ installationRef: ref.installationRef, destinationRef: ref.destinationRef, recoveryRef: ref.recoveryRef }, timezone: "UTC", time: "02:00", catchupMs: 3_600_000, maxBytes: 10_000_000_000, maxDurationMs: 600_000, selection: { workspaces: true }, preUpgrade: false };
const offSchedule = { enabled: false, preUpgrade: false };
interface BackupFixture { state?: Record<string, unknown>; closed?: Record<string, unknown>; cap: number }
const BACKUPS: Record<string, BackupFixture> = {
  B1: { cap: 150 },
  B2: { state: { supported: true, pending: false, enabled: false, revision: 1, phase: "idle", schedule: offSchedule }, cap: 150 },
  B3: { state: { supported: true, pending: false, enabled: false, revision: 1, phase: "idle", schedule: offSchedule, refs: ref, closedAppSupported: false }, closed: { supported: false, state: "unavailable", closedApp: false }, cap: 240 },
  B4: { state: { supported: true, pending: false, enabled: true, revision: 3, phase: "needs-review", reviewReason: "interrupted", schedule: onSchedule, refs: ref }, cap: 170 },
  B5: { state: { supported: true, pending: false, enabled: true, revision: 3, phase: "idle", schedule: { ...onSchedule, closedApp: true }, refs: ref, closedAppSupported: false }, closed: { supported: true, state: "unconfigured", closedApp: false, blocked: "app-moved" }, cap: 200 },
};
const backupStub = async (page: Page, fixture: BackupFixture) => {
  if (!fixture.state) return;
  await page.addInitScript(({ state, closed }) => {
    const w = window as unknown as { muragebox: Record<string, unknown>; fixtureState: Record<string, unknown>; calls: unknown[] };
    w.calls = []; w.fixtureState = state as Record<string, unknown>;
    const clone = () => structuredClone(w.fixtureState);
    w.muragebox = {
      platform: "darwin",
      backup: { status: async () => ({ supported: true, pending: false }), restart: async (...args: unknown[]) => { w.calls.push(args); return { restarting: false }; }, saveRecoveryKeyCopy: async () => ({ cancelled: true }) },
      backupSchedule: {
        status: async () => clone(), setUp: async () => ({ cancelled: true }), selectReferences: async () => ({ cancelled: true }), runNow: async () => clone(),
        clearReview: async (revision: number) => { const { reviewReason: _gone, ...rest } = w.fixtureState; w.fixtureState = { ...rest, phase: "idle", pending: false, revision: revision + 1 }; return clone(); },
      },
      ...(closed ? { backupClosed: { status: async () => structuredClone(closed) } } : {}),
    };
  }, { state: fixture.state, closed: fixture.closed ?? null });
};
const BACKUP_CONTROLS: Record<string, { enabled: (string | RegExp)[]; disabled: (string | RegExp)[]; also: string[]; alsoDisabled: string[] }> = {
  B1: { enabled: [], disabled: [], also: [], alsoDisabled: [] },
  B2: { enabled: ["Turn on backups", "Use a key I already have"], disabled: [], also: [], alsoDisabled: [] },
  B3: { enabled: ["Choose a different folder", /Set limits|Review limits/, "Turn on daily backups"], disabled: [], also: ["Time each day", "Time zone"], alsoDisabled: ["Also back up when Murage is closed"] },
  B4: { enabled: ["Clear and try again"], disabled: ["Back up now"], also: [], alsoDisabled: [] },
  B5: { enabled: ["Back up now"], disabled: [], also: ["Backups on"], alsoDisabled: [] },
};

if (only.includes("backups")) {
  for (const [name, fixture] of Object.entries(BACKUPS)) {
    test(`backups ${name} in Simple: cap ${fixture.cap}, banned words, no long block, honest markers, controls`, async ({ page }) => {
      await backupStub(page, fixture);
      await mount(page, "simple");
      await openSection(page, "backups");
      const { read, long } = await checkSimple(page, "backups", fixture.cap);
      expect(long, "blocks over the prose or fault cap").toEqual([]);
      for (const marker of read.markers) {
        expect(["address", "path"]).toContain(marker.kind);
        expect(["SPAN", "CODE", "A"]).toContain(marker.tag);
        expect(marker.kids).toBe(0);
      }
      const body = dialog(page);
      const wanted = BACKUP_CONTROLS[name];
      for (const label of wanted.enabled) await expect(body.getByRole("button", { name: label }).first()).toBeEnabled();
      for (const label of wanted.disabled) await expect(body.getByRole("button", { name: label }).first()).toBeDisabled();
      if (name === "B3") await expect(body.getByText("When idle, Murage will close and reopen its own window to take the backup.", { exact: true })).toBeVisible();
      await expectControls(body, wanted.also, wanted.alsoDisabled);
      await shot(page, `backups-simple-${name}`);
      await body.getByRole("button", { name: "Restore", exact: true }).click();
      const restore = body.getByRole("button", { name: "Restore from an existing backup", exact: true });
      await expect(restore).toBeVisible();
      if (name === "B1") await expect(restore).toBeDisabled();
      else await expect(restore).toBeEnabled();
      if (name === "B1" || name === "B2") await expectControls(body, ["How this works"]);
    });
    test(`backups ${name} in Advanced: the same controls, How this works open`, async ({ page }) => {
      await backupStub(page, fixture);
      await mount(page, "advanced");
      await openSection(page, "backups");
      const body = dialog(page);
      const wanted = BACKUP_CONTROLS[name];
      for (const label of wanted.enabled) await expect(body.getByRole("button", { name: label }).first()).toBeVisible();
      for (const toggle of await body.getByRole("button", { name: "How this works" }).all()) await expect(toggle).toHaveAttribute("aria-expanded", "true");
    });
  }
  test("backups B4 two steps (R3): Clear and try again, then Back up now is enabled and the interrupted line is gone", async ({ page }) => {
    await backupStub(page, BACKUPS.B4);
    await mount(page, "simple");
    await openSection(page, "backups");
    const body = dialog(page);
    await expect(body.getByRole("button", { name: "Back up now" })).toBeDisabled();
    await expect(body.getByText("Clear this to back up again.")).toBeVisible();
    await body.getByRole("button", { name: "Clear and try again" }).click();
    await expect(body.getByRole("button", { name: "Clear and try again" })).toHaveCount(0);
    await expect(body.getByText("Clear this to back up again.")).toHaveCount(0);
    await expect(body.getByText("Cleared. Back up now or the next daily backup will try again.")).toBeVisible();
    await expect(body.getByRole("button", { name: "Back up now" })).toBeEnabled();
  });
  test("backups app file shared: Set in Advanced switches mode, scrolls to and focuses the backup-closed-reason line", async ({ page }) => {
    await backupStub(page, { ...BACKUPS.B3, closed: { supported: true, state: "unconfigured", closedApp: false, blocked: "app-file-shared", appFile: "/Applications/Murage.app" }, cap: 0 });
    await mount(page, "simple");
    await openSection(page, "backups");
    const body = dialog(page);
    await body.locator("[data-set-in-advanced-button=backup-closed-reason]").click();
    await expect.poll(() => page.evaluate(() => document.activeElement?.id ?? "")).toBe("backup-closed-reason");
  });
  test("backups: the Simple Restore entry says what it does (A1) and moves nothing without a click", async ({ page }) => {
    await backupStub(page, BACKUPS.B2);
    await mount(page, "simple");
    await openSection(page, "backups");
    const restartCalls = () => page.evaluate(() => (window as unknown as { calls: unknown[] }).calls);
    const body = dialog(page);
    expect(await restartCalls()).toEqual([]);
    await body.getByRole("button", { name: "Restore", exact: true }).click();
    await expect(body.getByText(/Backup mode lets you choose it and your recovery key\./)).toBeVisible();
    const restore = body.getByRole("button", { name: "Restore from an existing backup", exact: true });
    await expect(restore).toBeEnabled();
    await body.getByRole("button", { name: "How this works", exact: true }).click();
    await expect(body.getByRole("region", { name: "How this works", exact: true })
      .getByText(/Backup mode closes this window/)).toBeVisible();
    expect(await restartCalls()).toEqual([]);
    await restore.click();
    await expect.poll(restartCalls).toEqual([[]]);
  });
}

if (only.includes("channels")) {
  test("messaging M3 in Simple: Telegram paired, Slack mid-setup with one error; cap 160, controls (S4a)", async ({ page }) => {
    await mount(page, "simple");
    await page.route("**/api/telegram/status", (route) => route.fulfill({ json: { configured: true, paired: true, enabled: true, connecting: false, pending: 0, uncertain: 0 } }));
    await page.route("**/api/slack/status", (route) => route.fulfill({ json: { state: "idle", configured: true, appConfigured: true, botConfigured: true, paired: false, enabled: false, requiresRevoke: true, busy: false, pending: 0, uncertain: 0, rejected: 0, needsReview: 0, error: "ack-slow", nextRetryAt: null } }));
    await openSection(page, "channels");
    const body = dialog(page);
    await expect(body.getByRole("button", { name: "Manage" }).first()).toBeVisible();
    const { long } = await checkSimple(page, "channels", 160);
    expect(long, "blocks over the prose or fault cap").toEqual([]);
    // Slack is mid-setup, so its area is open: Refresh status and Revoke connection are reachable; the app-setup pointer sits in its How this works.
    const slack = body.getByRole("region", { name: "Slack" });
    await expect(slack.getByRole("button", { name: "Refresh status" })).toBeEnabled();
    await expect(slack.getByRole("button", { name: "Revoke connection" })).toBeEnabled();
    await slack.getByRole("button", { name: "How this works" }).click();
    await expect(slack.getByRole("button", { name: "Set in Advanced" })).toBeEnabled();
  });
}

if (only.includes("companion")) {
  test("phone P2 in Simple: Wi-Fi pairing override, cap 185, no QR line, controls (S4a)", async ({ page }) => {
    await phoneStub(page, { enabled: true, browser: { scheme: "http", host: "100.64.0.7", port: 4317 }, tailnetLogin: "ada@example.test", pairing: { code: "482913", token: PAIR_TOKEN, expiresAt: Date.now() + 600_000 }, remoteAccess: { on: false, desired: false, url: null, available: true, reason: null, problem: null }, lanPairing: { on: true, chosen: true, mode: "loopback", unencrypted: true, note: null } });
    await mount(page, "simple");
    await openSection(page, "companion");
    const { read, long } = await checkSimple(page, "companion", 185);
    expect(long, "blocks over 20 words").toEqual([]);
    for (const marker of read.markers) expect(["address", "path"]).toContain(marker.kind);
    const body = dialog(page);
    await expect(body.getByText("Scan the code below with the Murage app")).toHaveCount(0);
    await expect(body.getByRole("switch", { name: "Allow remote access" })).toBeEnabled();
    await expectControls(body, ["Copy sign-in link", "Create a new code", "Check the connection again"]);
    await expect(body.getByText("Check Tailscale again")).toHaveCount(0);
    await expect(body.getByText("Wi-Fi pairing is on.", { exact: false })).toBeVisible();
    await shot(page, "companion-simple-P2");
    await body.getByRole("button", { name: "How this works" }).click();
    const help = body.getByRole("region", { name: "How this works" });
    for (const text of ["Wi-Fi pairing works only on the same Wi-Fi", "can’t use Approve all", "Notifications on this phone"]) {
      await expect(help.getByText(text)).toBeVisible();
    }
  });
}

test("SETNAV witness sidebar-hidden bot is reachable in Simple Rules", async ({ page }) => {
  await mount(page, "simple");
  await page.route(url => url.pathname === "/api/bots", route => route.fulfill({ json: { bots: [BOTS[0], bot("ivy", "Ivy", { sidebarHidden: true })], groups: [] } }));
  await page.reload();
  await expect(page.locator("output")).toHaveText("ready");
  await expect.poll(() => page.evaluate(() => (window as unknown as { __settings: { hasHiddenBot: () => boolean } }).__settings.hasHiddenBot())).toBe(true);
  await openSection(page, "rules");
  await expect(dialog(page).getByRole("button", { name: "Unhide Ivy" })).toBeVisible();
  await expect(dialog(page).getByRole("button", { name: "Delete Ivy" })).toBeVisible();
});

test("SETNAV witness searching for Slack setup keeps a typed Discord draft", async ({ page }) => {
  await page.addInitScript(() => { (window as unknown as { muragebox: object }).muragebox = { setCredential: async () => ({}) }; });
  await mount(page, "simple");
  await openSection(page, "messaging");
  const shell = dialog(page);
  await shell.getByRole("button", { name: "Set up Discord", exact: true }).click();
  const field = shell.locator('input[name="discord-bot-token"]');
  await field.fill("unsaved fixture");
  await expect(field).toHaveValue("unsaved fixture");
  await shell.locator("#settings-search").evaluate(input => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Private Slack app setup");
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await shell.locator('[data-settings-result="channels.slack-setup"]').click();
  await expect(shell.locator("#slack-app-setup-heading")).toBeVisible();
  await expect(field).toHaveValue("unsaved fixture");
});

test("SETNAV witness Back preserves an explicit Advanced switch change", async ({ page }) => {
  await mount(page, "simple");
  await openSection(page, "general");
  await dialog(page).getByRole("button", { name: "Ada", exact: true }).click();
  const origin = page.getByRole("dialog", { name: "Bot settings: Ada", exact: true });
  await expect(origin.getByRole("navigation", { name: "Bot settings sections" })).toBeVisible();
  await page.evaluate(() => (window as unknown as { __settings: { address: () => void } }).__settings.address());
  const shell = page.getByRole("dialog", { name: "Bot settings: Nova", exact: true });
  await expect(shell.getByRole("button", { name: "Back", exact: true })).toBeVisible();
  const advanced = shell.getByRole("switch", { name: "Advanced settings" });
  await expect(advanced).not.toBeChecked();
  await advanced.click();
  await expect(advanced).toBeChecked();
  await shell.getByRole("button", { name: "Back", exact: true }).click();
  await expect(shell).toHaveCount(0);
  await expect(origin.getByRole("switch", { name: "Advanced settings" })).toBeChecked();
  expect(await page.evaluate(() => localStorage.getItem("murage.settings.mode"))).toBe("advanced");
});

test("SETNAV witness Simple Backups has Show more without changing the header switch", async ({ page }) => {
  await mount(page, "simple");
  await openSection(page, "backups");
  const shell = dialog(page);
  await expect(shell.locator("#backup-open-advanced")).not.toBeVisible();
  const more = shell.locator("#backups-heading").getByRole("button", { name: /^Show more/ });
  await expect(more).toBeVisible();
  await more.click();
  await expect(shell.locator("#backup-open-advanced")).toBeVisible();
  await shell.locator("#backup-open-advanced").click();
  const panel = shell.locator("#backup-panel");
  await expect(panel).toBeVisible();
  await panel.getByRole("button").click();
  await expect(shell.locator("#backup-open-advanced")).toBeFocused();
  await expect(shell.locator("#advanced-mode-heading")).not.toBeChecked();
});
