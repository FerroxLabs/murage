import { test, expect, type Page } from "./page-error-guard";
import { headerMoreButton, openBotProfile, openSettingsSection, phoneLayout } from "./chat-controls";
import { createServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "./scoped-tailwind";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { randomBytes } from "node:crypto";

interface Fixture { info: { url: string; dataDir: string }; close(): Promise<void> }
type Launcher = (environment: NodeJS.ProcessEnv, signal?: AbortSignal, options?: { instrumentationSource?: string; env?: { MURAGE_COMPANION_TOKEN?: string } }) => Promise<Fixture>;
// The companion's launch secret. The phone and the browser door reach the
// harness through the companion, which stamps it on every request it forwards
// (x-murage-door-token, server/companion-authority.ts). A bare loopback caller
// is not a phone: the route policy answers it 404 (audit C5).
const doorToken = randomBytes(32).toString("hex");
let fixture: Fixture, vite: ViteDevServer, origin: string, owner: Record<string, string>;
const botId = "settings-proof-bot";
// Never chose an approval level: like every new bot, its record has no
// autoApprove or fullAccess field at all (the harness omits unset fields).
const levelBotId = "level-proof-bot";
const archivedBotId = "archived-proof-bot";
test.beforeAll(async () => {
  const { launchVerificationServer } = await import(new URL("../../scripts/control-murage.ts", import.meta.url).href) as { launchVerificationServer: Launcher };
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `import {writeFileSync} from 'node:fs';import {join} from 'node:path';const at=Date.now();writeFileSync(join(process.env.MURAGE_DATA_DIR,'bots.json'),JSON.stringify([{id:'${botId}',threadId:'settings-proof-task',name:'Settings proof bot',title:'Research helper',description:'Use supplied evidence.',color:'green',notifications:false,unread:false,createdAt:at,modelSelection:{instanceId:'verification',model:'sonnet'},resumeCursors:{},tasks:[{threadId:'settings-proof-task',title:'Research task',createdAt:at,resumeCursors:{}}],chiefOfStaff:false,autoApprove:false,composio:false,computer:'off',browser:false,installedPackage:{id:'fixture-profile',name:'Fixture profile',release:'1.0.0',requiredApps:[],sourceRole:'leader',sourceTeam:'Studio'}},{id:'${levelBotId}',threadId:'level-proof-task',name:'Level proof bot',title:'',description:'',color:'blue',notifications:false,unread:false,createdAt:at,modelSelection:{instanceId:'verification',model:'sonnet'},resumeCursors:{},tasks:[{threadId:'level-proof-task',title:'Level task',createdAt:at,resumeCursors:{}}],composio:false,computer:'off',browser:false},...[['${archivedBotId}','Archived proof bot',true],['spare-proof-bot','Spare proof bot',false],['second-spare-proof-bot','Second spare proof bot',false]].map(([id,name,hidden])=>({id,threadId:id+'-task',name,hidden,title:'',description:'',color:'blue',notifications:false,unread:false,createdAt:at,modelSelection:{instanceId:'verification',model:'sonnet'},resumeCursors:{},tasks:[{threadId:id+'-task',title:'Spare task',createdAt:at,resumeCursors:{}}],composio:false,computer:'off',browser:false}))]));`, env: { MURAGE_COMPANION_TOKEN: doorToken } });
  try {
    const proof = await (await fetch(fixture.info.url + "/api/desktop-secret")).json() as { secret: string };
    owner = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret };
    const root = fileURLToPath(new URL("../../", import.meta.url));
    vite = await createServer({ configFile: false, root, envFile: false, cacheDir: join(fixture.info.dataDir, "settings-vite-cache"), resolve: { alias: { "@": join(root, "src") } },
      server: { host: "127.0.0.1", watch: null, hmr: false, proxy: { "/api": { target: fixture.info.url } } }, plugins: [react(), tailwindcss(), {
        name: "bot-settings-fixture", resolveId(id) { if (id === "/__bot-settings.js") return "\0bot-settings-fixture"; },
        load(id) { if (id !== "\0bot-settings-fixture") return; return `import React from 'react';import {createRoot} from 'react-dom/client';import {StoreProvider,useStore} from '/src/state/store.tsx';import {DesktopCapabilitiesProvider} from '/src/components/DesktopCapabilities.tsx';import {BotSettingsDialog} from '/src/components/BotSettingsDialog.tsx';import {LazyOverlay} from '/src/components/LazyOverlay.tsx';import {ComputerPanel} from '/src/components/ComputerPanel.tsx';import '/src/styles.css';function Surface(){const {state,dispatch}=useStore();const [open,setOpen]=React.useState(false);const shown=new URLSearchParams(location.search).get('bot')||'${botId}';const bot=state.bots.find(bot=>bot.id===shown);return React.createElement(React.Fragment,null,React.createElement('button',{disabled:!bot,onClick:()=>setOpen(true)},'Open bot settings'),React.createElement('button',{disabled:!bot,onClick:()=>dispatch({type:'toggleComputer',open:true})},'Open computer'),React.createElement('button',{disabled:!bot,onClick:()=>dispatch({type:'toggleSettings',open:true})},'Settings as the chat bar opens them'),bot&&(open||state.settingsOpen)&&React.createElement(LazyOverlay,{name:'bot-settings',kind:'window',covers:'always',holdFocus:false,onDismiss:()=>{setOpen(false);dispatch({type:'toggleSettings',open:false});}},React.createElement(BotSettingsDialog,{bot,onClose:()=>{setOpen(false);dispatch({type:'toggleSettings',open:false});}})),bot&&state.computerOpen&&React.createElement(ComputerPanel,{bot}));}createRoot(document.getElementById('root')).render(React.createElement(StoreProvider,null,React.createElement(DesktopCapabilitiesProvider,null,React.createElement(Surface))));`; },
        configureServer(server) { server.middlewares.use((req, res, next) => { if (req.url?.split("?")[0] !== "/__bot-settings") return next(); res.setHeader("content-type", "text/html"); res.end('<meta name="viewport" content="width=device-width,initial-scale=1"><div id="root"></div><script type="module" src="/__bot-settings.js"></script>'); }); },
      }] });
    await vite.listen(0); const address = vite.httpServer!.address(); if (!address || typeof address === "string") throw Error("Settings fixture did not bind"); origin = `http://127.0.0.1:${address.port}`;
  } catch (error) { await vite?.close(); await fixture.close(); throw error; }
});
test.afterAll(async () => { try { await vite?.close(); } finally { await fixture?.close(); } });
// A fresh data dir has not seen this release's What's new page, and its modal
// would sit over the settings window. This spec is about bot settings.
test.beforeEach(async ({ page }) => { await page.route("**/api/whats-new?*", route => route.fulfill({ json: { show: false } })); });

// The computer's own gear went with 1.0.28: the bot's settings stand in the chat bar, for every panel. They still take the
// computer's place, never beside it.
test("the bot's settings opened over the computer take its place and allow reopening", async ({ page }, testInfo) => {
  for (const width of [390, 820, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto(`${origin}/__bot-settings`);
    const computer = page.locator('aside').filter({ has: page.getByRole('button', { name: 'Close the Computer panel', exact: true }) });
    const settings = page.getByRole('dialog', { name: 'Bot settings: Settings proof bot', exact: true });
    for (const close of width < 640 ? ['button', 'escape'] : ['button', 'escape', 'backdrop']) {
      await page.getByRole('button', { name: 'Open computer', exact: true }).click();
      await expect(computer).toBeVisible();
      // The panel may lie over the page here; the chat bar's button never lies under it.
      await page.getByRole('button', { name: 'Settings as the chat bar opens them', exact: true }).evaluate((button: HTMLButtonElement) => button.click());
      await expect(computer).toHaveCount(0);
      await expect(settings).toBeVisible();
      // The breadcrumb names the bot twice: a button, and a span that takes its place while the phone keyboard is up.
      await expect(settings.locator('header').getByRole('button', { name: 'Settings proof bot', exact: true })).toBeVisible();
      if (close === 'button') {
        await page.screenshot({ path: testInfo.outputPath(`computer-settings-${width}.png`), fullPage: true });
        await settings.getByRole('button', { name: 'Close bot settings', exact: true }).click();
      } else if (close === 'escape') await page.keyboard.press('Escape');
      else await page.mouse.click(1, 1);
      await expect(settings).toHaveCount(0);
      await expect(computer).toHaveCount(0);
    }
    await page.getByRole('button', { name: 'Open computer', exact: true }).click();
    await expect(computer).toBeVisible();
  }
});

// 1.0.19 settings shell (584db7c3a4, settings-shell-bots.ts, SETTINGS-LOCKED-1019 2.1): "Each bot" lists up to five rows, the
// Chief first, then by name, the open bot always among them; there is no toggle any more, and a Browse bots row only past five.
for (const width of [390, 1440]) test(`Each bot lists every bot up to five at ${width}px: the open bot marked, archived bots left out`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`${origin}/__bot-settings`);
  await page.getByRole("button", { name: "Open bot settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Bot settings: Settings proof bot", exact: true });
  await expect(dialog).toBeVisible();
  const nav = dialog.getByRole("navigation", { name: "Settings sections", exact: true }), rows = nav.locator("[data-settings-bot]");
  if (width < 768) { // a phone lists the same bots in the page selector beside Search, the open one chosen
    await expect(nav.locator('option[value^="bot:"]')).toHaveText(["Level proof bot", "Second spare proof bot", "Settings proof bot", "Spare proof bot"]);
    await expect(nav.getByRole("combobox", { name: "Settings page", exact: true })).toHaveValue(`bot:${botId}`);
    await expect(nav.locator("option[value=browseBots]")).toHaveCount(0);
    return;
  }
  await expect(rows).toHaveText(["Level proof bot", "Second spare proof bot", "Settings proof bot", "Spare proof bot"]);
  await expect(rows.filter({ hasText: "Settings proof bot" })).toHaveAttribute("aria-current", "page");
  await expect(nav.locator("[aria-current=page][data-settings-bot]")).toHaveCount(1);
  // Four bots fit: no Browse bots row, and no toggle to open first.
  await expect(nav.locator("[data-settings-section=browseBots], [data-settings-bots-toggle]")).toHaveCount(0);
  // By keyboard: the arrow keys move between the rows in place.
  await nav.locator(`[data-settings-bot=${botId}]`).focus();
  await page.keyboard.press("ArrowDown");
  await expect(nav.locator("[data-settings-bot=spare-proof-bot]")).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(nav.locator(`[data-settings-bot=${botId}]`)).toBeFocused();
});

for (const width of [390, 1440]) test(`an archived bot opened directly keeps its row at ${width}px`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width, height: 900 });
  const loaded = page.waitForResponse(response => response.url().includes("/api/bots?view=sidebar"));
  await page.goto(`${origin}/__bot-settings?bot=${archivedBotId}`);
  await loaded;
  const opener = page.getByRole("button", { name: "Open bot settings", exact: true });
  // A phone never holds an archived bot (store.tsx, the scoped client), so there is no page of it to open. The same
  // phone does open an ordinary bot, which shows the first answer is not just a page still loading.
  if (testInfo.project.name === "mobile" && width === 390) {
    await page.waitForTimeout(1_000);
    await expect(opener).toBeDisabled();
    await page.goto(`${origin}/__bot-settings?bot=${levelBotId}`);
    await expect(opener).toBeEnabled();
    return;
  }
  await opener.click();
  const dialog = page.getByRole("dialog", { name: "Bot settings: Archived proof bot", exact: true });
  await expect(dialog).toBeVisible();
  const nav = dialog.getByRole("navigation", { name: "Settings sections", exact: true }), rows = nav.locator("[data-settings-bot]");
  // The archived bot is listed only because this window shows it, among the five, in name order.
  if (width < 768) {
    await expect(nav.locator('option[value^="bot:"]')).toHaveText(["Archived proof bot", "Level proof bot", "Second spare proof bot", "Settings proof bot", "Spare proof bot"]);
    await expect(nav.getByRole("combobox", { name: "Settings page", exact: true })).toHaveValue(`bot:${archivedBotId}`);
    await expect(nav.locator("option[value=browseBots]")).toHaveCount(0);
    return;
  }
  await expect(rows).toHaveText(["Archived proof bot", "Level proof bot", "Second spare proof bot", "Settings proof bot", "Spare proof bot"]);
  await expect(rows.filter({ hasText: "Archived proof bot" })).toHaveAttribute("aria-current", "page");
  await expect(nav.locator("[data-settings-section=browseBots], [data-settings-bots-toggle]")).toHaveCount(0);
});

test("the avatar studio shows a focus ring when tabbing between body tiles", async ({ page }) => {
  await page.goto(`${origin}/__bot-settings`);
  await page.getByRole("button", { name: "Open bot settings", exact: true }).click();
  await openSettingsSection(page, "Name, face and instructions");
  const bodies = page.getByRole("group", { name: "Mascot body" }).getByRole("button");
  await bodies.first().focus();
  await page.keyboard.press("Tab");
  await expect(bodies.nth(1)).toBeFocused();
  await expect(bodies.nth(1)).toHaveCSS("outline-style", "solid");
  await expect(bodies.nth(1)).toHaveCSS("outline-width", "2px");
});

test("Appearance is open at the top of Name, face and instructions, and an image avatar opens larger", async ({ page }, testInfo) => {
  await page.goto(`${origin}/__bot-settings`);
  await page.getByRole("button", { name: "Open bot settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Bot settings: Settings proof bot", exact: true });
  await expect(dialog).toBeVisible();
  await openSettingsSection(page, "Overview");
  await expect(dialog.getByText("About Settings proof bot", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Upload image", exact: true })).toHaveCount(0);
  // A phone picks the section from a list; a wider window has the rail.
  if (page.viewportSize()!.width < 640) await dialog.getByRole("combobox", { name: "Section", exact: true }).selectOption("identity");
  else await dialog.getByRole("navigation", { name: "Bot settings sections" }).getByRole("button", { name: "Name, face and instructions", exact: true }).click();
  await expect(dialog.getByRole("heading", { name: "Appearance", exact: true })).toBeVisible();
  // Appearance is never folded away. Other sections stay mounted but hidden
  // (Learning keeps a <details> of its own), so look only at this one.
  await expect(dialog.locator('[data-settings-section="identity"] details')).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Upload image", exact: true })).toBeVisible();
  // the mascot has nothing larger to show
  await expect(dialog.getByRole("button", { name: "View avatar larger", exact: true })).toHaveCount(0);
  const png = await page.evaluate(() => { const canvas = document.createElement("canvas"); canvas.width = 2; canvas.height = 2; canvas.getContext("2d")!.fillRect(0, 0, 2, 2); return canvas.toDataURL("image/png").split(",")[1]; });
  await dialog.locator('input[type="file"]').setInputFiles({ name: "viewer-avatar.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
  const avatar = dialog.getByRole("button", { name: "View avatar larger", exact: true });
  await expect(avatar).toBeVisible();
  const viewer = page.getByTestId("image-lightbox");
  // keyboard: Enter opens, Escape closes and focus returns to the avatar
  await avatar.focus(); await page.keyboard.press("Enter");
  await expect(viewer).toBeVisible(); await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(viewer).toHaveCount(0); await expect(dialog).toBeVisible(); await expect(avatar).toBeFocused();
  // Space opens; the close button closes
  await page.keyboard.press("Space"); await expect(viewer).toBeVisible();
  await viewer.getByRole("button", { name: "Close image preview", exact: true }).click();
  await expect(viewer).toHaveCount(0); await expect(avatar).toBeFocused();
  // a click opens; a click outside closes
  await avatar.click(); await expect(viewer).toBeVisible();
  await page.mouse.click(2, 2);
  await expect(viewer).toHaveCount(0); await expect(avatar).toBeFocused();
  for (const width of [390, 820, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    await page.screenshot({ path: testInfo.outputPath(`appearance-open-${width}.png`), fullPage: true });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }
  await dialog.getByRole("button", { name: "Close bot settings", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  const stored = await (await fetch(fixture.info.url + "/api/bots?messages=0", { headers: owner })).json() as { bots: { id: string; chiefOfStaff?: boolean; autoApprove?: boolean; composio?: boolean }[] };
  expect(stored.bots.find(bot => bot.id === botId)).toMatchObject({ chiefOfStaff: false, autoApprove: false, composio: false });
});

function botSettings(page: Page, windowed: boolean, name: string) {
  const surface = windowed ? page.getByRole("dialog", { name: `Bot settings: ${name}`, exact: true })
    : page.getByRole("region", { name: `${name}'s settings`, exact: true }).filter({ has: page.locator(`[role="tab"][aria-selected="true"][aria-label="${name}"]`) });
  const close = windowed ? surface.getByRole("button", { name: "Close bot settings", exact: true }) : surface.locator("[data-settings-back]");
  const search = async (value: string) => {
    const field = surface.getByRole("searchbox", { name: "Search settings", exact: true });
    if (!windowed) {
      await expect(surface).toBeVisible();
      await page.keyboard.press("Control+f");
      await expect(field).toBeFocused();
    }
    await field.fill(value);
  };
  const saveNotice = surface.getByRole("status").and(surface.locator(windowed ? "[data-box-foot] > p" : ":scope > p"));
  return { surface, close, search, saveNotice };
}

for (const windowed of [false, true]) for (const skin of ["light", "dark"]) for (const width of [390, 1440]) test(`sectioned settings preserve drafts and authority at ${width}px ${skin} (${windowed ? "window" : "page"})`, async ({ page }, testInfo) => {
  if (windowed) await page.addInitScript(() => localStorage.setItem("murage.settings.frame", "off"));
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript(skin => { localStorage.setItem("murage-skin", skin); localStorage.setItem("murage-email-gate", "skipped"); localStorage.setItem("murage-flux-invite-dismissed", "1"); localStorage.setItem("help.seen.chat.level-chip", "1"); }, skin);
  await page.goto(origin); await page.evaluate(skin => document.documentElement.dataset.skin = skin, skin);
  // The full app reads /api/setup on load, and that read seats a Chief of
  // Staff in a workspace that has none (seatChiefOfStaff). So "authority is
  // preserved" means unchanged from what the loaded app holds, not from the
  // fixture file.
  type StoredBot = { id: string; chiefOfStaff?: boolean; autoApprove?: boolean; composio?: boolean };
  const storedBots = async () => (await (await fetch(fixture.info.url + "/api/bots?messages=0", { headers: owner })).json() as { bots: StoredBot[] }).bots;
  await expect.poll(async () => (await storedBots()).some(bot => bot.chiefOfStaff)).toBe(true);
  const authority = ({ chiefOfStaff, autoApprove, composio }: StoredBot) => ({ chiefOfStaff: Boolean(chiefOfStaff), autoApprove: Boolean(autoApprove), composio: Boolean(composio) });
  const before = authority((await storedBots()).find(bot => bot.id === botId)!);
  // A phone opens the profile from the header's "..." menu, and focus comes back to that button.
  const opener = await phoneLayout(page) ? headerMoreButton(page) : page.getByRole("button", { name: "Open Settings proof bot's profile", exact: true }).first();
  await openBotProfile(page, "Settings proof bot");
  const { surface, close, search, saveNotice } = botSettings(page, windowed, "Settings proof bot");
  await expect(surface).toBeVisible();
  const reach = windowed ? "What it can reach" : "What Settings proof bot can reach";
  const identity = windowed ? "Identity & instructions" : "Name, face and instructions";
  await expect(surface.getByRole("heading", { name: reach, exact: true })).toBeVisible();
  await openSettingsSection(page, "Overview");
  await expect(surface.getByText("Imported role: Team leader", { exact: true })).toBeVisible();
  await expect(surface.getByText("Imported team: Studio", { exact: true })).toBeVisible();
  await expect(surface.getByText("The imported role is not active. Use the role control below to assign a role explicitly.", { exact: true })).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath(`settings-overview-${width}-${skin}.png`), fullPage: true });
  // Every desktop panel must be reachable, including gated Email and desktop-only What shapes, Learning and Teams.
  const nav = surface.getByRole("navigation", { name: windowed ? "Bot settings sections" : "Settings proof bot's settings", exact: true });
  const select = nav.getByRole("combobox", { name: "Section", exact: true });
  const panels = surface.locator("section[data-settings-section]");
  const required = await panels.evaluateAll(nodes => [...new Set(nodes.map(node => node.getAttribute("data-settings-section")))]);
  const reached = [];
  const controls = width < 640 ? select.locator("option") : nav.getByRole("button");
  await expect(controls).toHaveCount(15);
  for (const control of await controls.all()) {
    if (width < 640) await select.selectOption(await control.getAttribute("value"));
    else await control.click();
    const active = panels.filter({ visible: true }).first();
    await expect(active).toBeVisible();
    reached.push(await active.getAttribute("data-settings-section"));
  }
  expect(reached.sort()).toEqual(required.sort());
  if (width === 1440 && skin === "dark") {
    // Delay an actual fixture upload response. Closing must not pretend it
    // cancels an operation that has already reached the server.
    let finishUpload: (() => void) | undefined;
    await page.route("**/api/attachments", async route => {
      if (route.request().method() !== "POST") return route.continue();
      const response = await route.fetch(); await new Promise<void>(resolve => { finishUpload = resolve; }); await route.fulfill({ response });
    });
    await openSettingsSection(page, identity);
    await expect(surface.getByRole("heading", { name: "Appearance", exact: true })).toBeVisible();
    const png = await page.evaluate(() => { const canvas = document.createElement("canvas"); canvas.width = 2; canvas.height = 2; canvas.getContext("2d")!.fillRect(0, 0, 2, 2); return canvas.toDataURL("image/png").split(",")[1]; });
    await surface.locator('input[type="file"]').setInputFiles({ name: "fixture-avatar.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
    await expect.poll(() => Boolean(finishUpload)).toBe(true);
    await close.click();
    await expect(saveNotice).toHaveText("Wait for the current operation to finish before closing.");
    finishUpload!(); await expect(surface.getByRole("button", { name: "Upload image", exact: true })).toBeEnabled();
  }
  await search("working folder"); await expect(surface.getByRole("heading", { name: reach, exact: true })).toBeVisible();
  const folder = surface.getByRole("textbox", { name: "Working folder path", exact: true }); const original = await folder.inputValue();
  await folder.fill("/fixture-unsaved-folder");
  await search("personality"); await expect(surface.getByRole("textbox", { name: /^Personality/ })).toBeVisible();
  await search("folder"); await expect(folder).toHaveValue("/fixture-unsaved-folder");
  await search("model"); await surface.locator('#bot-setting-model button[aria-haspopup="dialog"]').click();
  // The accounts and keys are one press further in the picker, under "Add another".
  await surface.locator("[data-add-account]").click();
  page.once("dialog", confirm => confirm.dismiss()); await surface.getByRole("button", { name: "Manage models and providers", exact: true }).click();
  await expect(surface).toBeVisible();
  await surface.locator('#bot-setting-model button[aria-haspopup="dialog"]').click();
  await search("folder"); await expect(folder).toHaveValue("/fixture-unsaved-folder");
  await folder.focus(); page.once("dialog", confirm => confirm.dismiss()); await page.keyboard.press("Escape"); await expect(surface).toBeVisible();
  await expect(folder).toHaveValue("/fixture-unsaved-folder"); await folder.fill(original);
  await search("notebook"); await surface.locator("#bot-setting-notebook").getByRole("button", { name: /^Notebook\b/ }).click();
  const notebook = surface.getByRole("textbox", { name: "Notebook", exact: true }); await expect(notebook).toBeVisible();
  const note = `Draft retained ${width} ${skin} ${windowed ? "window" : "page"}`; await notebook.fill(note);
  await search("permissions");
  await expect(surface.getByRole("radio", { name: "Auto", exact: true })).not.toBeChecked();
  await search("notebook"); await expect(notebook).toHaveValue(note);
  let release: (() => void) | undefined;
  await page.route(`**/api/bots/${botId}/memory`, async route => {
    if (route.request().method() !== "PUT") return route.continue();
    const response = await route.fetch(); await new Promise<void>(resolve => { release = resolve; }); await route.fulfill({ response });
  });
  await surface.getByRole("button", { name: "Save", exact: true }).click(); await expect.poll(() => Boolean(release)).toBe(true);
  await close.click(); await expect(saveNotice).toHaveText("Wait for the current operation to finish before closing.");
  release!(); await expect(surface.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await search("never-matching-section");
  const noMatches = surface.locator(windowed ? "nav p" : ":scope > div > span");
  await expect(noMatches.filter({ hasText: /^No matching settings sections\.$/ })).toBeVisible();
  await surface.locator(windowed ? "nav" : "header").getByRole("button", { name: "Clear search", exact: true }).click();
  await openSettingsSection(page, identity);
  await expect(surface.getByRole("textbox", { name: /^Instructions/ })).toHaveValue("Use supplied evidence.");
  await page.screenshot({ path: testInfo.outputPath(`settings-identity-${width}-${skin}.png`), fullPage: true });
  await close.focus(); await page.keyboard.press("Tab");
  expect(await surface.evaluate(node => node.contains(document.activeElement))).toBe(true);
  await page.keyboard.press("Escape"); await expect(surface).toHaveCount(0); await expect(opener).toBeFocused();
  expect(authority((await storedBots()).find(bot => bot.id === botId)!)).toEqual(before);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("a refused Full access snaps back to the saved level and says why; away from the desktop it is not offered", async ({ page, browser }) => {
  const FULL_ACCESS_DESKTOP_ONLY = "Full access can only be turned on in the Murage desktop app.";
  await page.setViewportSize({ width: 1440, height: 900 });
  // The desktop renderer, but a harness that does not accept this request as
  // the desktop's: it answers Full access with its bare desktop-only 404.
  await page.route(`**/api/bots/${levelBotId}`, route => route.request().method() === "PATCH" && route.request().postData()?.includes('"fullAccess":true')
    ? route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "not found" }) })
    : route.continue());
  await page.goto(`${origin}/__bot-settings?bot=${levelBotId}`);
  await page.getByRole("button", { name: "Open bot settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Bot settings: Level proof bot", exact: true });
  await dialog.getByRole("searchbox", { name: "Search settings" }).fill("permissions");
  const full = dialog.getByRole("radio", { name: "Full access", exact: true });
  await full.click();
  // The confirm card stands in place of the example table (3.3), and stays open with the refusal.
  await dialog.getByRole("button", { name: "Use Full access", exact: true }).click();
  await expect(dialog.getByRole("alert")).toHaveText(FULL_ACCESS_DESKTOP_ONLY);
  await dialog.getByRole("button", { name: "Keep Ask", exact: true }).click();
  await expect(dialog.getByRole("radio", { name: "Ask", exact: true })).toBeChecked();
  await expect(full).not.toBeChecked();
  await expect(dialog.getByRole("switch", { name: /^Also approve setup requests/ })).toBeDisabled();
  await expect(dialog.getByRole("switch", { name: /^Also skip approvals/ })).toBeDisabled();
  const stored = await (await fetch(fixture.info.url + "/api/bots?messages=0", { headers: owner })).json() as { bots: { id: string; fullAccess?: boolean }[] };
  expect(stored.bots.find(bot => bot.id === levelBotId)?.fullAccess).not.toBe(true);

  // A renderer the harness answers as remote (a phone, the browser door):
  // its requests arrive forwarded by the companion, without the desktop proof.
  const context = await browser.newContext({ viewport: { width: 390, height: 844 }, extraHTTPHeaders: { "x-murage-door-token": doorToken } });
  try {
    const phone = await context.newPage();
    await phone.route("**/api/desktop-secret", route => route.fulfill({ status: 404, contentType: "application/json", body: "{}" }));
    await phone.goto(`${origin}/__bot-settings?bot=${levelBotId}`);
    await phone.getByRole("button", { name: "Open bot settings", exact: true }).click();
    const remote = phone.getByRole("dialog", { name: "Bot settings: Level proof bot", exact: true });
    await remote.getByRole("searchbox", { name: "Search settings" }).fill("permissions");
    await expect(remote.getByRole("radio", { name: "Full access", exact: true })).toBeDisabled();
    await expect(remote.getByRole("radio", { name: "Auto", exact: true })).toBeEnabled();
    await expect(remote.getByText(FULL_ACCESS_DESKTOP_ONLY, { exact: true })).toBeVisible();
  } finally { await context.close(); }
});

// The page has a bot chooser. The window has rows or a selector.
for (const windowed of [false, true]) for (const width of [390, 1440]) test(`another bot's row asks first when there are unsaved edits, then goes, at ${width}px (${windowed ? "window" : "page"})`, async ({ page }) => {
  if (windowed) await page.addInitScript(() => localStorage.setItem("murage.settings.frame", "off"));
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript(() => { localStorage.setItem("murage-email-gate", "skipped"); localStorage.setItem("murage-flux-invite-dismissed", "1"); });
  await page.goto(origin);
  await openBotProfile(page, "Settings proof bot");
  const { surface, search } = botSettings(page, windowed, "Settings proof bot");
  await expect(surface).toBeVisible();
  await search("working folder");
  const folder = surface.getByRole("textbox", { name: "Working folder path", exact: true });
  await folder.fill("/tmp/unsaved-proof");
  const goToLevel = async () => {
    if (!windowed) {
      await surface.getByRole("tab", { name: "Settings proof bot", selected: true }).click();
      await surface.getByRole("menuitem", { name: "Level proof bot", exact: true }).click();
    } else {
      const nav = surface.getByRole("navigation", { name: "Settings sections", exact: true });
      if (width < 768) {
        const select = nav.getByRole("combobox", { name: "Settings page", exact: true });
        await expect(select.locator(`option[value="bot:${levelBotId}"]`)).toHaveCount(1);
        await select.selectOption(`bot:${levelBotId}`);
      } else {
        const row = nav.locator("[data-settings-bot]").filter({ hasText: "Level proof bot" });
        await expect(row).toBeVisible();
        await row.click();
      }
    }
  };
  const prompts: string[] = [];
  page.on("dialog", async confirm => {
    prompts.push(confirm.message());
    if (prompts.length === 1) await confirm.dismiss();
    else await confirm.accept();
  });
  const question = "Discard unsaved changes and close bot settings?";
  await goToLevel();
  expect(prompts).toEqual([question]);
  await expect(surface).toBeVisible();
  await expect(folder).toHaveValue("/tmp/unsaved-proof");
  await goToLevel();
  expect(prompts).toEqual([question, question]);
  const other = botSettings(page, windowed, "Level proof bot").surface;
  await expect(other).toBeVisible();
  await expect(windowed ? other.locator(`[data-bot-settings-pane="${levelBotId}"]`) : other.and(page.locator(`[data-bot-settings-pane="${levelBotId}"]`))).toBeVisible();
  if (!windowed) await expect(other.getByRole("tab", { selected: true })).toHaveAccessibleName("Level proof bot");
  if (windowed) await expect(other.locator('[data-settings-bot][aria-current="page"]')).toHaveText("Level proof bot");
});

// GH18 renderer acceptance uses the real settings/store/layers and the isolated
// server above. Only these owner-action responses are controlled; no live app,
// engine, deletion policy or desktop IPC is involved in the presentation proof.
for (const width of [390, 1440]) for (const skin of ['light', 'dark'] as const) {
  test(`GH18: preview, cancellation and durable pending status at ${width}px in ${skin}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme: skin });
    await page.addInitScript(skin => { localStorage.setItem('murage.settings.mode', 'simple'); localStorage.setItem('murage-skin', skin); }, skin);
    const requests: Array<{ method: string; path: string; body: unknown }> = [];
    const endpoint = `/api/memory/bots/${botId}/fresh-start`;
    const outcome = { operationId: 'gh18-browser-proof', policyVersion: 'gh18-fresh-start-v2', botId, state: 'applying', reason: 'cursor-save-pending', clearedBlocks: 2, freshSessions: 3, retainedBlocks: 7, retainedCapped: false, visibilityChanged: false };
    await page.route(`**${endpoint}/**`, route => {
      const req = route.request(), path = new URL(req.url()).pathname;
      requests.push({ method: req.method(), path, body: req.postDataJSON() });
      if (path.endsWith('/preview')) return route.fulfill({ json: {
        policyVersion: 'gh18-fresh-start-v2', botId, botName: 'Settings proof bot', state: 'ready', reason: null,
        staleBlocks: 2, freshSessions: 3, retainedBlocks: 7, retainedCapped: false,
        previewToken: 'gh18-browser-preview', expiresAt: Date.now() + 120_000,
      } });
      return route.fulfill({ status: path.endsWith('/confirm') ? 202 : 200, json: path.endsWith('/confirm') ? outcome : { ...outcome, state: 'done', reason: null } });
    });
    await page.goto(`${origin}/__bot-settings`);
    await page.evaluate(skin => { document.documentElement.dataset.skin = skin; }, skin);
    await expect(page.locator('html')).toHaveAttribute('data-skin', skin);
    await page.getByRole('button', { name: 'Open bot settings', exact: true }).click();
    const settings = page.getByRole('dialog', { name: 'Bot settings: Settings proof bot', exact: true });
    const search = settings.getByRole('searchbox', { name: 'Search settings' });
    await search.fill('memory');
    const notebook = settings.locator('#bot-setting-notebook').getByRole('button', { name: /^Notebook\b/ });
    await notebook.click();
    await expect(settings.getByRole('textbox', { name: 'Notebook', exact: true })).toBeVisible();
    await notebook.click();
    const opener = settings.getByRole('button', { name: 'Start fresh for this bot', exact: true });
    await expect(opener).toBeVisible();
    expect(requests).toHaveLength(0);
    await opener.click();
    const confirm = page.getByRole('dialog', { name: 'Start fresh for Settings proof bot?', exact: true });
    await expect(confirm).toBeVisible();
    await expect(confirm.getByRole('button', { name: 'Cancel', exact: true })).toBeFocused();
    await expect(confirm.getByRole('status')).toHaveText('Start fresh in 3 chats and clear 2 old blocks.');
    await expect(confirm.locator('[data-primary="true"]')).toHaveCount(1);
    await expect(confirm).toContainText('Deleted and withdrawn information stays hidden.');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`gh18-ready-${width}-${skin}.png`), fullPage: true });
    await page.keyboard.press('Escape');
    await expect(confirm).toHaveCount(0);
    await expect(opener).toBeFocused();
    expect(requests.filter(r => r.path.endsWith('/confirm'))).toHaveLength(0);
    await opener.click();
    await confirm.getByRole('button', { name: 'Start fresh', exact: true }).click();
    await expect(confirm.getByRole('status')).toHaveText('Settings proof bot will start fresh once the changes are saved.');
    await expect(confirm).not.toContainText('Cleared 2 old blocks.');
    expect(requests.filter(r => r.path.endsWith('/confirm'))).toEqual([{ method: 'POST', path: `${endpoint}/confirm`, body: { previewToken: 'gh18-browser-preview', confirm: true, idempotencyKey: expect.any(String) } }]);
    await page.screenshot({ path: testInfo.outputPath(`gh18-pending-${width}-${skin}.png`), fullPage: true });
    await confirm.getByRole('button', { name: 'Close', exact: true }).click();
    await search.fill('permissions');
    await search.fill('memory');
    await expect(settings.getByRole('status').filter({ hasText: 'Cleared 2 old blocks.' })).toBeVisible();
    expect(requests.filter(r => r.path.includes('/operations/'))).toEqual([{ method: 'GET', path: `${endpoint}/operations/gh18-browser-proof`, body: null }]);
    expect(requests.filter(r => r.path.endsWith('/confirm'))).toHaveLength(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`gh18-complete-${width}-${skin}.png`), fullPage: true });
    await testInfo.attach('gh18-owner-requests', { body: JSON.stringify(requests, null, 2), contentType: 'application/json' });
  });
}

// 1.0.28: the way in from the sidebar, in the full app. Another bot's settings open over the chat the person is in.
for (const windowed of [false, true]) test(`a bot's settings from its sidebar menu leave the chat, its draft and every unread mark as they were (${windowed ? "window" : "page"})`, async ({ page }, testInfo) => {
  if (windowed) await page.addInitScript(() => localStorage.setItem("murage.settings.frame", "off"));
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.addInitScript(() => { localStorage.setItem("murage-email-gate", "skipped"); localStorage.setItem("murage-flux-invite-dismissed", "1"); });
  const spare = "spare-proof-bot", name = "Spare proof bot";
  const read = async (unread: boolean) => fetch(`${fixture.info.url}/api/bots/${spare}/read`, { method: "POST", headers: { ...owner, "content-type": "application/json" }, body: JSON.stringify({ threadId: `${spare}-task`, ...(unread ? { unread: true } : {}) }) });
  expect((await read(true)).ok).toBe(true);
  try {
    await page.goto(origin);
    const row = page.locator(`[data-sidebar-bot-row="${spare}"]`), home = page.locator(`[data-sidebar-bot-row="${levelBotId}"]`);
    await home.click();
    const composer = page.locator("textarea").last();
    await composer.fill("a sentence I have not sent");
    await expect(row.locator("[data-sidebar-mark=unread]").first()).toBeVisible();
    const reads: string[] = [];
    page.on("request", request => { if (/\/read$/.test(new URL(request.url()).pathname)) reads.push(request.url()); });
    await row.click({ button: "right" });
    const first = page.locator("[data-bot-menu] [role=menuitem]").first();
    await expect(page.locator("[data-bot-menu]")).toHaveAttribute("aria-label", `Actions for ${name}`);
    await expect(first).toHaveText("Settings");
    await page.screenshot({ path: testInfo.outputPath("bot-menu.png") });
    await first.click();
    const { surface, close } = botSettings(page, windowed, name);
    await expect(surface).toBeVisible();
    await close.click();
    await expect(surface).toHaveCount(0);
    // The row's action buttons replace the mark while the row holds focus.
    await composer.click();
    await expect(composer).toHaveValue("a sentence I have not sent");
    await expect(home.locator('[aria-pressed="true"]').first()).toBeAttached();
    await expect(row.locator("[data-sidebar-mark=unread]").first()).toBeVisible();
    expect(reads).toEqual([]);
    // History opens the chosen chat from a page. In a window it stays behind the original chat.
    await row.click({ button: "right" });
    await first.click();
    await openSettingsSection(page, "History");
    const switched = page.waitForResponse(response => new URL(response.url()).pathname === `/api/bots/${spare}/tasks/${spare}-task` && response.request().method() === "POST");
    await surface.locator("#bot-setting-history").getByRole("button", { name: /^Spare task/ }).click();
    await switched;
    if (windowed) {
      await page.waitForTimeout(500);
      expect(reads, "nothing is read that is not shown").toEqual([]);
      await close.click();
      await composer.click();
      await expect(composer).toHaveValue("a sentence I have not sent");
      await expect(row.locator("[data-sidebar-mark=unread]").first()).toBeVisible();
      await row.click();
    }
    await expect(surface).toHaveCount(0);
    await expect(row.locator('[aria-pressed="true"]').first()).toBeAttached();
    await expect(row.locator("[data-sidebar-mark=unread]")).toHaveCount(0);
    await expect.poll(() => reads.length).toBeGreaterThan(0);
    expect(reads.every(url => new URL(url).pathname === `/api/bots/${spare}/read`)).toBe(true);
    await home.click();
    await expect(composer).toHaveValue("a sentence I have not sent");
  } finally { await read(false); }
});

for (const [width, text] of [[320, 100], [390, 100], [1440, 100], [320, 200]] as const) test(`the Model row keeps its words readable beside a long model name at ${width}px, text ${text}%`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript(() => { localStorage.setItem("murage-email-gate", "skipped"); localStorage.setItem("murage-flux-invite-dismissed", "1"); localStorage.setItem("help.seen.chat.level-chip", "1"); });
  await page.goto(origin);
  await openBotProfile(page, "Settings proof bot");
  const { surface, search } = botSettings(page, false, "Settings proof bot");
  await search("model");
  await surface.getByRole("heading", { name: "Model", level: 1 }).focus();
  const card = surface.locator("#bot-setting-model"), button = card.locator('button[aria-haspopup="dialog"]');
  await expect(button).toBeVisible();
  // The owner's larger text: every rem in the page grows with it.
  await page.evaluate((size) => { document.documentElement.style.fontSize = `${size}%`; }, text);
  const [edge, words, name] = [(await card.boundingBox())!, (await card.getByText("Chats without a model of their own use this one.", { exact: true }).boundingBox())!, (await button.boundingBox())!];
  await page.screenshot({ path: testInfo.outputPath(`model-page-${width}-${text}.png`) });
  // The Model card opens the picker too, and on a phone it is the control on the first screen.
  const opener = width < 640 ? surface.getByRole("list", { name: "Model, at a glance", exact: true }).getByRole("button", { name: /^Model .+ Change$/ }) : button;
  await expect.soft(opener).toBeInViewport({ ratio: 1 });
  if (width < 640) expect.soft((await opener.boundingBox())!.height, "the card is a full touch target").toBeGreaterThanOrEqual(44);
  if (width < 640) {
    const header = surface.locator("header");
    const selector = (await surface.getByRole("combobox", { name: "Section", exact: true }).boundingBox())!;
    const find = (await header.getByRole("searchbox", { name: "Search settings", exact: true }).boundingBox())!;
    expect.soft(selector.y - find.y - find.height, "space between the page selector and Search").toBeGreaterThanOrEqual(8);
  }
  const tabs = surface.getByRole("tablist");
  expect(await tabs.evaluate(node => node.scrollWidth - node.clientWidth), "the bot chooser fits beside Search").toBeLessThanOrEqual(1);
  await card.screenshot({ path: testInfo.outputPath(`model-row-${width}-${text}.png`) });
  expect(words.width, "the words are not squeezed into a strip").toBeGreaterThanOrEqual(150);
  expect(words.x + words.width, "the words stay inside their card").toBeLessThanOrEqual(edge.x + edge.width);
  expect(name.x + name.width, "the name stays inside its card").toBeLessThanOrEqual(edge.x + edge.width);
  await opener.focus();
  await page.keyboard.press("Enter");
  await expect(card.getByRole("dialog")).toBeInViewport();
});

for (const width of [390, 768, 1440]) test(`Model layout at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await page.goto(`${origin}/__bot-settings`);
  await page.getByRole("button", { name: "Open bot settings", exact: true }).click();
  await openSettingsSection(page, "Model");
  const card = page.locator("#bot-setting-model");
  const detail = card.getByText("Chats without a model of their own use this one.");
  await expect(detail).toBeVisible();
  expect(await detail.evaluate(el => el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight))).toBeLessThanOrEqual(3);
  await card.getByRole("button", { name: /Sonnet/i }).click();
  await expect(card.getByRole("dialog")).toBeVisible();
});
