import { test, expect, type Page } from "./page-error-guard";
import { createServer, type ViteDevServer } from "vite";
import { fileURLToPath } from "node:url";
import { freePortBlock } from "../../server/testing/ports";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import tailwindcss from "./scoped-tailwind";
import type { ConnectorStatus } from "../components/PluginsPanel";
import { safeWipeSync } from "../../server/testing/safe-wipe.mjs";

let server: ViteDevServer;
let origin: string;
let cache: string;

test.beforeAll(async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  cache = mkdtempSync(join(tmpdir(), "murage-capabilities-vite-"));
  server = await createServer({
    configFile: false, root, cacheDir: cache, envFile: false,
    resolve: { alias: { "@": `${root}/src` } },
    server: { host: "127.0.0.1", strictPort: true, watch: null, hmr: false },
    plugins: [tailwindcss(), {
      name: "desktop-capability-fixture", enforce: "pre",
      resolveId(id) {
        if (id.endsWith("/src/state/store") || id === "@/state/store") return "\0fixture-store";
        if (id === "/__capabilities.js") return "\0fixture-capabilities";
      },
      load(id) {
        if (id === "\0fixture-store") return `
          export * from '/src/state/store.tsx?original';
          import { useSyncExternalStore } from 'react';
          export function useStoreIfAny(){return useStore();} export function useStore() { return useSyncExternalStore(window.subscribeFixture, () => window.fixtureStore); }
        `;
        if (id !== "\0fixture-capabilities") return;
        return `
          import React from 'react';
          import { createRoot } from 'react-dom/client';
          import { api } from '/src/state/store.tsx?original';
          import { setDraftSubject } from '/src/lib/drafts.ts';
          import '/src/styles.css';
          window.dispatched = [];
          const listeners = new Set();
          window.subscribeFixture = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
          const bot = { id:'bot-a', name:'Fixture bot', color:'blue', modelSelection:{instanceId:'fixture',model:'fixture'}, threadId:'thread-a', tasks:[], description:'', title:'' };
          const at = Date.now() + 3600000;
          const routine = { id:'routine-a', name:'Fixture routine', botId:bot.id, prompt:'Fixture instructions', enabled:true, schedule:{type:'once',at}, durationMinutes:30, runOn:'ember', createdAt:1, updatedAt:1, nextRunAt:at };
          const profile = ${JSON.stringify(profile)};
          const state = { config:{ profile, composio:{mode:'unavailable',configured:false}, features:{}, browserProfiles:[], rooms:{turnTimeoutMinutes:5} }, bots:[bot], groups:[], routines:[routine], routineRuns:[], webhooks:[], appSettingsSection:'general', instances:[{instanceId:'engine-fixture',driverKind:'claudeAgent',displayName:'Fixture engine',enabled:false,snapshot:{state:'unavailable',reason:'disabled'},models:{default:'',options:[]}}] };
          setDraftSubject(profile.subject);
          async function refreshInstances() {
            const response = await api('/api/instances');
            state.instances = response.instances;
            dispatch({type:'fixture-refresh'});
          }
          function dispatch(action) {
            window.dispatched.push(action);
            if (action.type === 'configStatus') state.config = action.config;
            window.fixtureStore = { state: {...state}, dispatch, refreshInstances };
            listeners.forEach(fn => fn());
          }
          window.fixtureStore = {state,dispatch,refreshInstances};
          const which = new URL(location.href).searchParams.get('component');
          // CTA1: the connected-apps panel is locked until a key exists; and apps connect through Flux Router only, so the OAuth fixtures run on a saved Flux key.
          if (new URL(location.href).searchParams.get('composio') === 'own') { state.config.composio = {mode:'managed',configured:true}; state.config.flux = {configured:true}; }
          if (which === 'engines-api') state.instances[0].driverKind = 'openai-compat';
          let element;
          if (which === 'engines' || which === 'engines-api') {
            await import('/src/lib/settings-copy.ts');
            const { setSettingsMode } = await import('/src/lib/settings-mode.ts');
            setSettingsMode('advanced');
            const { EnginesSettings } = await import('/src/components/EnginesSettings.tsx');
            element = React.createElement(EnginesSettings);
          } else if (which === 'settings') {
            const { SettingsModal } = await import('/src/components/SettingsModal.tsx');
            element = React.createElement(SettingsModal);
          } else if (which === 'plugins') {
            const { PluginsPanel } = await import('/src/components/PluginsPanel.tsx');
            element = React.createElement(PluginsPanel);
          } else if (which === 'inspector') {
            const { InspectorPanel } = await import('/src/components/InspectorPanel.tsx');
            await (await import('/src/lib/i18n.ts')).bootLocaleReady;
            element = React.createElement(InspectorPanel,{bot});
          } else if (which === 'grants') {
            const { RememberedApprovals } = await import('/src/components/RememberedApprovals.tsx');
            state.instances[0].instanceId = 'fixture';
            const granted = {...bot, alwaysAllow:['Bash:git','exact:["fixture","/Users/ada/project","npm test && npm run build"]'], tasks:[{threadId:'thread-a',title:'Fixture',createdAt:1,alwaysAllow:['stop:delete:/Users/ada/old']}]};
            element = React.createElement(RememberedApprovals,{bot:granted,desktop:new URL(location.href).searchParams.get('desktop') === '1',computer:new URL(location.href).searchParams.get('desktop') === '1' && new URL(location.href).searchParams.get('home') !== 'cloud'});
          } else if (which === 'approval' || which === 'approval-exact' || which.startsWith('routine-')) {
            const { PendingApprovalActions, PendingApprovalPanel } = await import('/src/components/PendingApproval.tsx');
            const card = {title:'Review command',subtitle:'git status',tool:'Bash',requestId:'request-a',options:['Allow','Deny']};
            if (which.startsWith('routine-')) {
              card.routineRequest = {version:1,requestId:'request-a',botId:'bot-a',threadId:'thread-a',createdAt:1,operation:{action:'create',routine:{name:'Review routine',instructions:'Fixture only',schedule:{type:'daily',time:'09:00',weekdays:[1]},runOn:'ember',durationMinutes:30}}};
              if (which === 'routine-ready') card.routineProposalDigest = 'a'.repeat(64);
              if (which === 'routine-invalid') card.routineProposalDigest = 'incorrect';
            }
            // SEC-006: a browser pairing offers Allow only on a card the harness rated low.
            if (new URL(location.href).searchParams.get('low') === '1') card.lowRisk = true;
            if (which === 'approval-exact') { card.subtitle = 'git status | head -5'; card.exactAllowKey = 'exact:["fixture","/Users/ada/project","git status | head -5"]'; }
            card.allowKey = 'Bash:git';
            const pending = {requestId:'request-a',tool:card.tool,allowKey:'Bash:git',exactAllowKey:card.exactAllowKey,detail:card.subtitle,message:{id:'message-a',role:'bot',kind:'options',at:1,card}};
            element = React.createElement(React.Fragment,{},React.createElement(PendingApprovalPanel,{pending,count:1,index:0}),React.createElement(PendingApprovalActions,{bot,threadId:'thread-a',onCancelTurn:()=>{},pending}));
          } else {
            const { RoutinesPage } = await import('/src/components/RoutineCalendarPage.tsx');
            element = React.createElement(RoutinesPage,{onBack:()=>{},onOpenRoom:()=>{}});
          }
          createRoot(document.getElementById('root')).render(element);
        `;
      },
      configureServer(vite) {
        vite.middlewares.use((req, res, next) => {
          if (!req.url?.startsWith("/__capabilities?")) return next();
          res.setHeader("content-type", "text/html");
          res.end('<div id="root"></div><script type="module" src="/__capabilities.js"></script>');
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

// H133 (:26844) keeps an owner's routine suggestion in that owner's draft.
const profile = { name: "Fixture name", email: "fixture@example.com", subject: "00000000-0000-4000-8000-000000000001" };

async function mount(page: Page, component: string, desktop = false, { claudeAccounts = { accounts: [] } as unknown, lowRisk = false, cloudHome = false } = {}) {
  await page.route("**/api/**", async (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/desktop-secret") return route.fulfill({ json: { secret: "fixture-proof" } });
    // Engines settings list Claude accounts (538629bc). The server answers
    // { accounts } on the desktop and 404 elsewhere (server/index.ts).
    if (path === "/api/claude-accounts") return desktop
      ? route.fulfill({ json: claudeAccounts })
      : route.fulfill({ status: 404, json: { error: "no such route" } });
    if (path === "/api/config") return route.fulfill({ json: { surface: desktop ? "desktop" : "remote", profile } });
    // The Me page now also loads the About me card (desktop only).
    if (path === "/api/about-me") return route.fulfill({ json: { text: "", saved: false, chars: 0, maxChars: 4000, suggestion: "" } });
    if (path === "/api/connectors/catalog") return route.fulfill({ json: { cards: [], configured: false, mode: "unavailable" } });
    if (path === "/api/connectors/connected") return route.fulfill({ json: { services: {} } });
    if (path === "/api/mcp/servers") return route.fulfill({ json: { servers: [] } });
    return route.fulfill({ json: { calls: [] } });
  });
  await page.goto(`${origin}/__capabilities?component=${component}${desktop ? "&desktop=1" : ""}${lowRisk ? "&low=1" : ""}${cloudHome ? "&home=cloud" : ""}`);
}

// APPROVAL-ONE-CARD: the wide panel opens the grant rows from the caret beside
// Run; a phone or narrow window (the bar layout) opens them from Details, in
// the one sheet, under "Run, and stop asking". Same rows, same grants.
async function openGrantChoice(page: Page) {
  const layout = await page.locator("[data-approval-layout]").getAttribute("data-approval-layout");
  if (layout === "bar") {
    await page.locator("[data-approval-details]").click();
    await expect(page.locator("[data-approval-sheet] [data-grant-fold]")).toBeVisible();
  } else {
    await page.locator("[data-fold-caret]").click();
  }
}

async function mountPendingOAuth(page: Page, initial: ConnectorStatus) {
  const fixture = {
    service: initial,
    unreadable: false,
    statusReads: 0,
    authorizations: 0,
    aliases: [] as unknown[],
    url: "https://oauth.example.invalid/fixture-existing-account",
  };
  await page.addInitScript(() => {
    const opened: string[] = [];
    Object.defineProperty(window, "pendingOAuthOpened", { value: opened });
    Object.defineProperty(window, "muragebox", {
      value: { openExternal: async (url: string) => { opened.push(url); } },
    });
  });
  await page.route("**/api/**", async route => {
    const url = new URL(route.request().url());
    if (url.pathname === "/api/desktop-secret") return route.fulfill({ json: { secret: "fixture-proof" } });
    if (url.pathname === "/api/config") return route.fulfill({ json: { surface: "desktop" } });
    if (url.pathname === "/api/connectors/catalog") return route.fulfill({ json: {
      configured: true, mode: "managed", broker: "flux", fluxConfigured: true, fluxBrokerEnabled: true, source: "api",
      cards: [{ slug: "gmail", label: "Gmail", blurb: "Fixture mail", logo: null, domain: null }],
    } });
    if (url.pathname === "/api/connectors/gmail/authorize") {
      fixture.authorizations++;
      const body = route.request().postData();
      fixture.aliases.push(body ? JSON.parse(body).alias : undefined);
      return route.fulfill({ json: { url: fixture.url } });
    }
    if (url.pathname === "/api/connectors" || url.pathname === "/api/connectors/connected") {
      if (url.pathname === "/api/connectors") {
        fixture.statusReads++;
        expect(url.searchParams.get("services")).toBe("gmail");
      }
      return route.fulfill({ json: {
        credentialStore: fixture.unreadable ? "unavailable" : "ok",
        services: fixture.unreadable ? {} : { gmail: fixture.service },
      } });
    }
    return route.fulfill({ json: {} });
  });
  await page.goto(`${origin}/__capabilities?component=plugins&composio=own`);
  await expect(page.getByRole("dialog", { name: "Connected apps", exact: true })).toBeVisible();
  return fixture;
}

test("Inspector keeps its title and controls visible on a French phone", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => localStorage.setItem("murage-ui-language", "fr"));
  await page.route("**/api/**", route => route.fulfill({ json: { entries: [], total: { runtime: 0, native: 0 } } }));
  await page.goto(`${origin}/__capabilities?component=inspector`);
  const title = page.getByRole("heading", { name: "Inspecteur" }).locator("span");
  await expect(title).toBeVisible();
  expect(await title.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await expect(page.getByRole("radio", { name: "Événements" })).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("radio", { name: "Données brutes" })).toBeInViewport({ ratio: 1 });
  await expect(page.getByRole("button", { name: "Fermer l’Inspecteur" })).toBeInViewport({ ratio: 1 });
});

test("Inspector marks bounded counts as incomplete without hiding recent records", async ({ page }, testInfo) => {
  let fullyCounted = false;
  await page.setViewportSize({ width: 390, height: 760 });
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (path === "/api/desktop-secret") return route.fulfill({ json: { secret: "fixture-proof" } });
    if (path === "/api/config") return route.fulfill({ json: { surface: "desktop" } });
    if (path === "/api/events") return route.fulfill({ status: 204, body: "" });
    if (path === "/api/threads/thread-a/events") return route.fulfill({ json: {
      entries: [
        { kind: "runtime", at: "2026-09-06T00:00:00Z", data: {
          eventId: "fixture-event", provider: "claudeAgent", threadId: "thread-a",
          createdAt: "2026-09-06T00:00:00Z", type: "turn.started", turnId: "fixture-turn",
        } },
        { kind: "native", at: "2026-09-06T00:00:00Z", data: {
          at: "2026-09-06T00:00:00Z", dir: "out", source: "fixture", msg: { method: "initialize" },
        } },
      ],
      total: { runtime: 999, native: 1 }, totalComplete: { runtime: fullyCounted, native: true },
    } });
    return route.fulfill({ json: {} });
  });
  await page.goto(`${origin}/__capabilities?component=inspector`);
  const notice = page.getByText("1 recent records; total not fully counted", { exact: true });
  await expect(notice).toBeVisible();
  await expect(page.getByText("turn started · fixture-", { exact: true })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: testInfo.outputPath("inspector-incomplete-count.png") });
  const raw = page.getByRole("radio", { name: "Raw", exact: true });
  await raw.click();
  await expect(raw).toBeChecked();
  await expect(page.getByText("1 entries", { exact: true })).toBeVisible();
  const events = page.getByRole("radio", { name: "Events", exact: true });
  await events.click();
  await expect(events).toBeChecked();
  await expect(notice).toBeVisible();
  fullyCounted = true;
  await page.getByRole("button", { name: "Reload from disk", exact: true }).click();
  await expect(page.getByText("last 1 of 999", { exact: true })).toBeVisible();
});

const pendingOAuthAccounts: ConnectorStatus = {
  connected: true, pending: true, status: "INITIATED",
  accounts: [
    { id: "fixture-active", alias: "work", status: "ACTIVE" },
    { id: "fixture-pending", alias: "personal", status: "INITIATED" },
  ],
};

test("pending OAuth without a cached URL checks and polls without authorizing another account", async ({ page }, testInfo) => {
  await page.clock.install();
  const fixture = await mountPendingOAuth(page, pendingOAuthAccounts);
  const check = page.getByRole("button", { name: "Check status", exact: true });
  await expect(check).toBeEnabled();
  await expect(page.getByText("Finish setup in your browser, or disconnect the pending account below to start again", { exact: true })).toBeVisible();
  for (let count = 1; count <= 3; count++) {
    await check.click();
    await expect.poll(() => fixture.statusReads).toBe(count);
  }
  await expect(page.getByRole("textbox", { name: "Label for another Gmail account" })).toHaveCount(0);
  expect(fixture.authorizations).toBe(0);
  await page.screenshot({ path: testInfo.outputPath("pending-oauth-check-status.png") });
  fixture.service = { ...pendingOAuthAccounts, pending: false, status: "ACTIVE", accounts: pendingOAuthAccounts.accounts!.map(account => ({ ...account, status: "ACTIVE" })) };
  await page.clock.fastForward(5_000);
  await page.getByRole("button", { name: "Gmail", exact: true }).click();
  await expect(page.getByRole("button", { name: "Add account", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Disconnect work from Gmail" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Disconnect personal from Gmail" })).toBeVisible();
  const finalReads = fixture.statusReads;
  await page.clock.fastForward(10_000);
  expect(fixture.statusReads).toBe(finalReads);
  expect(fixture.authorizations).toBe(0);
});

test("pending OAuth Continue reopens the cached URL without creating another account", async ({ page }, testInfo) => {
  const fixture = await mountPendingOAuth(page, { connected: false, pending: false, accounts: [] });
  // a73d3346 (F3-T4, OpenMausBot #758): Connect labels the first account
  // before any authorization starts; the form's Continue is what authorizes.
  await page.getByRole("button", { name: "Connect", exact: true }).click();
  const label = page.getByRole("textbox", { name: "Label for the new Gmail account", exact: true });
  await expect(label).toBeFocused();
  expect(fixture.authorizations).toBe(0);
  await label.fill("work");
  await page.screenshot({ path: testInfo.outputPath("pending-oauth-label.png") });
  await page.locator("form").getByRole("button", { name: "Continue", exact: true }).click();
  await expect.poll(() => page.evaluate("window.pendingOAuthOpened")).toEqual([fixture.url]);
  await expect(label).toHaveCount(0);
  const resume = page.getByRole("button", { name: "Continue", exact: true });
  await expect(resume).toBeEnabled();
  await expect(page.getByText("Finish setup in your browser", { exact: true })).toBeVisible();
  await resume.click();
  await resume.click();
  await expect.poll(() => page.evaluate("window.pendingOAuthOpened")).toEqual([fixture.url, fixture.url, fixture.url]);
  expect(fixture.authorizations).toBe(1);
  expect(fixture.aliases).toEqual(["work"]);
  await expect(page.getByRole("textbox", { name: "Label for the new Gmail account" })).toHaveCount(0);
  await expect(page.getByRole("textbox", { name: "Label for another Gmail account" })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath("pending-oauth-continue.png") });
});

test("pending OAuth hides an open alias form and preserves accounts when status is unreadable", async ({ page }, testInfo) => {
  const fixture = await mountPendingOAuth(page, { connected: true, pending: false, status: "ACTIVE", accounts: [pendingOAuthAccounts.accounts![0]] });
  await page.getByRole("button", { name: "Gmail", exact: true }).click();
  await page.getByRole("button", { name: "Add account", exact: true }).click();
  const alias = page.getByRole("textbox", { name: "Label for another Gmail account" });
  await expect(alias).toBeVisible();
  fixture.service = pendingOAuthAccounts;
  await page.getByRole("button", { name: "Check all now", exact: true }).click();
  await expect(page.getByRole("button", { name: "Check status", exact: true })).toBeEnabled();
  await expect(alias).toHaveCount(0);
  fixture.unreadable = true;
  await page.getByRole("button", { name: "Check status", exact: true }).click();
  await expect(page.getByRole("alert")).toContainText("credential store is unavailable");
  await expect(page.getByRole("button", { name: "Unavailable", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Disconnect work from Gmail" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Disconnect personal from Gmail" })).toBeVisible();
  await page.getByRole("button", { name: "Check all now", exact: true }).click();
  await expect(page.getByText("Showing the previous account inventory", { exact: false })).toBeVisible();
  await expect(page.getByRole("button", { name: "Unavailable", exact: true })).toBeDisabled();
  await expect(page.getByRole("button", { name: "Disconnect work from Gmail" })).toBeVisible();
  expect(fixture.authorizations).toBe(0);
  await page.screenshot({ path: testInfo.outputPath("pending-oauth-unreadable.png") });
});

for (const terminal of ["EXPIRED", "FAILED"]) {
  test(`pending OAuth ${terminal.toLowerCase()} reports the terminal status and stops polling`, async ({ page }) => {
    await page.clock.install();
    const fixture = await mountPendingOAuth(page, { connected: false, pending: true, status: "INITIATED", accounts: [] });
    await page.getByRole("button", { name: "Check status", exact: true }).click();
    await expect.poll(() => fixture.statusReads).toBe(1);
    fixture.service = { connected: false, pending: false, status: terminal, accounts: [] };
    await page.clock.fastForward(5_000);
    await expect(page.getByRole("button", { name: "Retry", exact: true })).toBeEnabled();
    await expect(page.getByText(`Authorization ${terminal.toLowerCase()}. Try again.`, { exact: true })).toBeVisible();
    const finalReads = fixture.statusReads;
    await page.clock.fastForward(10_000);
    expect(fixture.statusReads).toBe(finalReads);
    expect(fixture.authorizations).toBe(0);
  });
}

test("remote approvals retain once and deny without persistent grants", async ({ page }) => {
  await mount(page, "approval", false, { lowRisk: true });
  await expect(page.getByRole("button", { name: "Run", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Don't run", exact: true })).toBeVisible();
  await expect(page.locator("[data-fold-caret]")).toHaveCount(0);
  await expect(page.locator("[data-fold-link]")).toHaveCount(0);
});

test("remote approvals send an unrated card to the computer and keep Deny", async ({ page }) => {
  await mount(page, "approval");
  await expect(page.getByText("Approve this on your computer or in the Murage app.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Run", exact: true })).toHaveCount(0);
  await expect(page.locator("[data-fold-caret]")).toHaveCount(0);
  await expect(page.locator("[data-fold-link]")).toHaveCount(0);
  await page.getByRole("button", { name: "Don't run", exact: true }).click();
  await expect.poll(() => page.evaluate("window.dispatched.at(-1)?.behavior")).toBe("deny");
});

test("engine enablement requires confirmation, stays pending, then reflects verified status", async ({ page }, testInfo) => {
  await mount(page, "engines-api", true);
  let writes = 0;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const enabled = { instanceId:"engine-fixture", driverKind:"openai-compat", displayName:"Fixture engine", enabled:true, snapshot:{state:"available"}, models:{default:"",options:[]} };
  await page.route("**/api/instances/engine-fixture", async route => {
    writes++;
    expect(route.request().postDataJSON()).toEqual({ enabled: true });
    await gate;
    await route.fulfill({ json: { instances: [enabled] } });
  });
  await page.route("**/api/instances", route => route.fulfill({ json: { instances: [enabled] } }));
  await page.getByRole("button", { name: "Enable", exact: true }).click();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  expect(writes).toBe(0);
  await page.getByRole("button", { name: "Enable", exact: true }).click();
  await page.getByRole("button", { name: "Confirm enable", exact: true }).click();
  await expect.poll(() => writes).toBe(1);
  await expect(page.getByRole("button", { name: "Saving...", exact: true })).toBeDisabled();
  await page.screenshot({ path: testInfo.outputPath("engine-enable-pending.png") });
  release();
  await expect(page.getByText("Engine enabled.", { exact: true })).toBeVisible();
  await expect(page.locator('[data-engine-row="Fixture engine"]')).toHaveAttribute("data-route-state", "ready");
  await expect(page.getByRole("button", { name: "Disable", exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Choose location…", exact: true })).toHaveCount(0);
  expect(writes).toBe(1);
  await page.screenshot({ path: testInfo.outputPath("engine-enabled.png") });
});

test("engine enablement failure stays actionable without claiming success", async ({ page }, testInfo) => {
  await mount(page, "engines", true);
  await page.route("**/api/instances/engine-fixture", route => route.fulfill({ status: 409, json: { error: "Provider settings are busy. Try again." } }));
  await page.getByRole("button", { name: /^More engines/ }).click();
  await page.getByRole("button", { name: "Enable", exact: true }).click();
  await page.getByRole("button", { name: "Confirm enable", exact: true }).click();
  await expect(page.getByRole("alert")).toHaveText("Provider settings are busy. Try again.");
  await expect(page.getByRole("button", { name: "Confirm enable", exact: true })).toBeEnabled();
  await expect(page.getByText("Engine enabled.", { exact: true })).toHaveCount(0);
  await expect(page.locator('[data-engine-row="Fixture engine"]')).not.toHaveAttribute("data-route-state", "ready");
  await page.screenshot({ path: testInfo.outputPath("engine-enable-failed.png") });
});

test("engine settings stay usable when the Claude account list cannot be read", async ({ page }, testInfo) => {
  // Before RED2F this body blanked the whole page: ClaudeAccountsSettings threw
  // on an undefined list and the Enable button detached under the click.
  await mount(page, "engines", true, { claudeAccounts: { error: "Unexpected success body" } });
  await expect(page.getByRole("alert")).toHaveText("Could not read the Claude account list. Use Refresh accounts to try again.");
  await expect(page.getByRole("button", { name: "Refresh accounts", exact: true })).toBeEnabled();
  await page.getByRole("button", { name: /^More engines/ }).click();
  await page.getByRole("button", { name: "Enable", exact: true }).click();
  await expect(page.getByRole("button", { name: "Confirm enable", exact: true })).toBeEnabled();
  await page.screenshot({ path: testInfo.outputPath("engine-accounts-unreadable.png") });
});

test("remote Plugins omits the unavailable MCP tab", async ({ page }) => {
  await mount(page, "plugins");
  await expect(page.getByRole("dialog", { name: "Connected apps", exact: true })).toBeVisible();
  await expect(page.getByRole("tab", { name: "Connected tools" })).toHaveCount(0);
});

test("remote profile is readable and does not submit a configuration write", async ({ page }) => {
  let writes = 0;
  await mount(page, "settings");
  await page.route("**/api/config", (route) => {
    if (route.request().method() !== "GET") writes++;
    return route.fulfill({ json: { surface: "remote", profile: { name: "Fixture name", email: "fixture@example.com" } } });
  });
  const name = page.getByPlaceholder("Your name");
  await expect(name).toHaveValue("Fixture name");
  await expect(name).toHaveAttribute("readonly", "");
  await name.focus();
  await name.blur();
  expect(writes).toBe(0);
});

test("remote calendar preserves Run now while hiding schedule administration", async ({ page }, testInfo) => {
  await mount(page, "calendar");
  await expect(page.getByRole("heading", { name: "Routines" })).toBeVisible();
  // The remote phone offers one chat-only New routine button (UX L7). It prefills
  // the bot's chat draft without sending or writing a schedule, and is driven
  // below. A desktop-width remote shows none.
  const phone = testInfo.project.name === "mobile";
  await expect(page.getByRole("button", { name: "New routine", exact: true })).toHaveCount(phone ? 1 : 0);
  await expect(page.getByRole("button", { name: "Create", exact: true })).toHaveCount(0);
  await expect(page.locator("[data-event-card]").first()).toHaveAttribute("draggable", "false");
  await page.keyboard.press("c");
  await expect(page.getByPlaceholder("Add title")).toHaveCount(0);
  if (phone) {
    const writes: string[] = [];
    page.on("request", (request) => {
      const path = new URL(request.url()).pathname;
      if (request.method() !== "GET" && path.startsWith("/api/")) writes.push(`${request.method()} ${path}`);
    });
    const words = "Every weekday at 8, send me a fixture brief";
    await page.getByRole("button", { name: "New routine", exact: true }).click();
    const sheet = page.getByRole("dialog", { name: "New routine", exact: true });
    await sheet.getByRole("textbox", { name: "What should happen, and when?" }).fill(words);
    await expect(sheet.getByRole("button", { name: "Pick a time yourself", exact: true })).toHaveCount(0);
    await expect(page.getByPlaceholder("Add title")).toHaveCount(0);
    await sheet.getByRole("button", { name: "Continue in chat", exact: true }).click();
    await expect(sheet).toHaveCount(0);
    await expect(page.getByPlaceholder("Add title")).toHaveCount(0);
    const key = `murage-dr2:${profile.subject}:bot:bot-a:thread-a`;
    await expect.poll(() => page.evaluate(draftKey => JSON.parse(localStorage.getItem(draftKey) ?? "null")?.text, key)).toBe(words);
    expect(writes).toEqual([]);
  }
  // A phone lists routines by day instead of the grid, so it opens one from its row.
  await (phone ? page.locator("[data-phone-routine-row]").first() : page.locator("[data-event-card]").first()).click();
  const details = page.getByRole("complementary", { name: "Fixture routine", exact: true });
  await expect(details.getByRole("button", { name: "Run now", exact: true })).toBeVisible();
  await expect(details.getByRole("button", { name: "Edit", exact: true })).toHaveCount(0);
  await expect(details.getByRole("button", { name: "Pause", exact: true })).toHaveCount(0);
  await expect(details.getByRole("button", { name: "Delete", exact: true })).toHaveCount(0);
  for (const skin of ["light", "dark"]) {
    await page.evaluate((value) => document.documentElement.dataset.skin = value, skin);
    await page.screenshot({ path: testInfo.outputPath(`remote-calendar-${skin}.png`) });
  }
});

test("desktop profile reports pending, failed and successful saves without dispatching error JSON", async ({ page }, testInfo) => {
  await mount(page, "settings", true);
  const name = page.getByPlaceholder("Your name");
  await expect(name).toBeEditable();
  let release!: () => void;
  let writes = 0;
  let proof = "";
  await page.route("**/api/config", async (route) => {
    if (route.request().method() === "GET") return route.fulfill({ json: { surface: "desktop" } });
    writes++;
    proof = route.request().headers()["x-murage-surface-secret"] ?? "";
    if (writes === 1) {
      await new Promise<void>((resolve) => { release = resolve; });
      return route.fulfill({ status: 503, json: { error: "Fixture save unavailable" } });
    }
    return route.fulfill({ json: { profile: { name: "Edited profile", email: "fixture@example.com" }, composio: { mode: "unavailable", configured: false }, rooms: { turnTimeoutMinutes: 5 }, features: {} } });
  });
  await name.fill("Edited profile");
  await name.blur();
  await expect(page.getByRole("status").filter({ hasText: "Saving" })).toBeVisible();
  release();
  await expect(page.getByRole("alert").filter({ hasText: "Fixture save unavailable" })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("desktop-profile-error.png") });
  expect(await page.evaluate("window.dispatched.filter(action => action.type === 'configStatus')")).toEqual([]);
  await page.getByRole("button", { name: "Retry save", exact: true }).click();
  await expect(page.getByRole("status").filter({ hasText: "Saved" })).toBeVisible();
  expect(proof).toBe("fixture-proof");
  expect(writes).toBe(2);
  expect(await page.evaluate("window.dispatched.filter(action => action.type === 'configStatus').map(action => action.config.profile.name)")).toEqual(["Edited profile"]);
  await page.getByRole("radio", { name: "Dark", exact: true }).click();
  await page.screenshot({ path: testInfo.outputPath("desktop-profile-saved.png") });
});

test("confirmed desktop retains persistent approvals, MCP and routine editing", async ({ page }) => {
  await mount(page, "approval", true);
  await openGrantChoice(page);
  await page.getByRole("button", { name: "Always, any git command Fixture bot runs", exact: true }).click();
  expect(await page.evaluate("window.dispatched.find(action => action.type === 'decideRequest').alwaysAllow")).toEqual({ botId: "bot-a", key: "Bash:git" });
  await mount(page, "plugins", true);
  await page.getByRole("tab", { name: "Connected tools" }).click();
  await expect(page.getByRole("tab", { name: "Connected tools" })).toHaveAttribute("aria-selected", "true");
  await mount(page, "calendar", true);
  // The sidebar's Create below lg is the floating "New routine" button; the
  // header's New routine shows beside it from sm up (UX L5B).
  await expect(page.getByRole("button", { name: /^(?:Create(?: event)?|New routine)$/ }).first()).toBeVisible();
  await page.locator("[data-event-card]").first().click();
  const details = page.getByRole("complementary", { name: "Fixture routine", exact: true });
  await expect(details.getByRole("button", { name: "Edit", exact: true })).toBeVisible();
  await expect(details.getByRole("button", { name: "Pause", exact: true })).toBeVisible();
  await expect(details.getByRole("button", { name: "Delete", exact: true })).toBeVisible();
});

test("desktop profile rejects malformed success payloads", async ({ page }) => {
  await mount(page, "settings", true);
  const name = page.getByPlaceholder("Your name");
  await expect(name).toBeEditable();
  await page.route("**/api/config", (route) => route.fulfill({ json: { error: "Unexpected success body" } }));
  await name.fill("Keep this draft");
  await name.blur();
  await expect(page.getByRole("alert")).toContainText("profile save could not be confirmed");
  await expect(name).toHaveValue("Keep this draft");
  expect(await page.evaluate("window.dispatched.filter(action => action.type === 'configStatus')")).toEqual([]);
});

test("desktop routine pause reports API failure and retains the event", async ({ page }) => {
  await mount(page, "calendar", true);
  await page.locator("[data-event-card]").first().click();
  const details = page.getByRole("complementary", { name: "Fixture routine", exact: true });
  await page.route("**/api/routines/routine-a", (route) => route.fulfill({ status: 503, json: { error: "Fixture pause unavailable" } }));
  await details.getByRole("button", { name: "Pause", exact: true }).click();
  await expect(details.getByRole("alert")).toHaveText("Fixture pause unavailable");
  await expect(details.getByRole("button", { name: "Pause", exact: true })).toBeEnabled();
  expect(await page.evaluate("window.dispatched.filter(action => action.type === 'routinePatched')")).toEqual([]);
});

for (const variant of ["legacy", "invalid", "ready"]) {
  test(`remote routine ${variant} card keeps the appropriate confirmation choices`, async ({ page }) => {
    await mount(page, `routine-${variant}`, false, { lowRisk: true });
    const confirm = page.getByRole("button", { name: "Confirm", exact: true });
    const cancel = page.getByRole("button", { name: "Cancel", exact: true });
    await expect(cancel).toBeEnabled();
    if (variant === "ready") {
      await expect(confirm).toBeEnabled();
      await confirm.click();
      expect(await page.evaluate("window.dispatched.at(-1).behavior")).toBe("allow");
    } else {
      await expect(confirm).toBeDisabled();
      await expect(page.getByText("This older routine request needs a fresh review.", { exact: false })).toBeVisible();
      await cancel.click();
      expect(await page.evaluate("window.dispatched.at(-1).behavior")).toBe("deny");
    }
  });
}

test("an exact command card recommends the narrow grant and records exactly that key", async ({ page }, testInfo) => {
  await mount(page, "approval-exact", true);
  await expect(page.getByRole("button", { name: "Run", exact: true })).toBeVisible();
  // the fold is shut until asked for; the narrow grant reads first, the wider one under it
  await expect(page.locator("[data-fold-row]")).toHaveCount(0);
  await openGrantChoice(page);
  const exact = page.getByRole("button", { name: "Always, this exact command here (this engine, this folder)", exact: true });
  await expect(exact).toBeVisible();
  await expect(page.locator("[data-fold-row]").first()).toContainText("this exact command");
  await expect(page.locator("[data-fold-row]").nth(1)).toContainText("Always, any git command Fixture bot runs");
  await page.screenshot({ path: testInfo.outputPath("approval-exact.png") });
  await exact.click();
  expect(await page.evaluate("window.dispatched.find(action => action.type === 'decideRequest')")).toMatchObject({
    behavior: "allow",
    alwaysAllow: { botId: "bot-a", key: 'exact:["fixture","/Users/ada/project","git status | head -5"]' },
  });
});

test("remote approvals offer no exact command grant either", async ({ page }) => {
  await mount(page, "approval-exact", false, { lowRisk: true });
  await expect(page.getByRole("button", { name: "Run", exact: true })).toBeVisible();
  await expect(page.locator("[data-fold-caret]")).toHaveCount(0);
  await expect(page.locator("[data-fold-link]")).toHaveCount(0);
});

test("remembered grants show command, folder and engine, and remove from the desktop", async ({ page }, testInfo) => {
  await mount(page, "grants", true);
  const removals: Array<{ body: unknown; proof: string }> = [];
  await page.route("**/api/bots/bot-a/always-allow/remove", async (route) => {
    removals.push({ body: route.request().postDataJSON(), proof: route.request().headers()["x-murage-surface-secret"] ?? "" });
    await route.fulfill({ json: { bot: {} } });
  });
  const list = page.getByRole("region", { name: "Things you said yes to for good" });
  await expect(list.getByText("npm test && npm run build", { exact: true })).toBeVisible();
  await expect(list.getByText(/In \/Users\/ada\/project/)).toBeVisible();
  await expect(list.getByText(/Fixture engine/)).toBeVisible();
  await expect(list.getByText("Any git command", { exact: true })).toBeVisible();
  await expect(list.getByText("Deleting in /Users/ada/old", { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("remembered-grants.png") });
  await list.getByRole("button", { name: "Take back: npm test && npm run build" }).click();
  await expect(list.getByText("npm test && npm run build", { exact: true })).toHaveCount(0);
  expect(removals).toEqual([{ body: { key: 'exact:["fixture","/Users/ada/project","npm test && npm run build"]' }, proof: "fixture-proof" }]);
  await expect(list.getByText("Any git command", { exact: true })).toBeVisible();
});

test("a desktop app on a Cloud home reads remembered grants and keeps Take back to the computer", async ({ page }) => {
  await mount(page, "grants", true, { cloudHome: true });
  const list = page.getByRole("region", { name: "Things you said yes to for good" });
  await expect(list.getByText("Any git command", { exact: true })).toBeVisible();
  await expect(list.getByText("Take back on your computer", { exact: true }).first()).toBeVisible();
  await expect(list.getByRole("button", { name: /^Take back/ })).toHaveCount(0);
});

test("remembered grants read only off the desktop", async ({ page }) => {
  await mount(page, "grants");
  const list = page.getByRole("region", { name: "Things you said yes to for good" });
  await expect(list.getByText("Any git command", { exact: true })).toBeVisible();
  await expect(list.getByText("Take back on your computer", { exact: true }).first()).toBeVisible();
  await expect(list.getByRole("button", { name: /^Take back/ })).toHaveCount(0);
});
