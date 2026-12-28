import { test, expect } from "./page-error-guard";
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
  await expect(rows).toHaveText(["Level proof bot", "Second spare proof bot", "Settings proof bot", "Spare proof bot"]);
  await expect(rows.filter({ hasText: "Settings proof bot" })).toHaveAttribute("aria-current", "page");
  await expect(nav.locator("[aria-current=page][data-settings-bot]")).toHaveCount(1);
  // Four bots fit: no Browse bots row, and no toggle to open first.
  await expect(nav.locator("[data-settings-section=browseBots], [data-settings-bots-toggle]")).toHaveCount(0);
  if (width < 768) return; // the phone strip leaves the group out (max-md:hidden); its rows are not reachable there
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
  await expect(rows).toHaveText(["Archived proof bot", "Level proof bot", "Second spare proof bot", "Settings proof bot", "Spare proof bot"]);
  await expect(rows.filter({ hasText: "Archived proof bot" })).toHaveAttribute("aria-current", "page");
  await expect(nav.locator("[data-settings-section=browseBots], [data-settings-bots-toggle]")).toHaveCount(0);
});

test("Appearance is open at the top of Identity & instructions, and an image avatar opens larger", async ({ page }, testInfo) => {
  await page.goto(`${origin}/__bot-settings`);
  await page.getByRole("button", { name: "Open bot settings", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Bot settings: Settings proof bot", exact: true });
  await expect(dialog).toBeVisible();
  await openSettingsSection(page, "Overview");
  await expect(dialog.getByText("What is this bot for?", { exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Upload image", exact: true })).toHaveCount(0);
  // A phone picks the section from a list; a wider window has the rail.
  if (page.viewportSize()!.width < 640) await dialog.getByRole("combobox", { name: "Section", exact: true }).selectOption("identity");
  else await dialog.getByRole("navigation", { name: "Bot settings sections" }).getByRole("button", { name: "Identity & instructions", exact: true }).click();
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

for (const skin of ["light", "dark"]) for (const width of [390, 1440]) test(`sectioned settings preserve drafts and authority at ${width}px ${skin}`, async ({ page }, testInfo) => {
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
  const dialog = page.getByRole("dialog", { name: "Bot settings: Settings proof bot", exact: true }); await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("heading", { name: "What it can reach", exact: true })).toBeVisible();
  await openSettingsSection(page, "Overview");
  await expect(dialog.getByText("Imported role: Team leader", { exact: true })).toBeVisible();
  await expect(dialog.getByText("Imported team: Studio", { exact: true })).toBeVisible();
  await expect(dialog.getByText("The imported role is not active. Use the role control below to assign a role explicitly.", { exact: true })).toBeVisible();
  // 15 on the desktop: the 12 sections everywhere (Email included: a gated section is always listed and shows its stub
  // while off, SETTINGS-UX-1011 S1) plus the three that read or change desktop-only routes (What shapes, Learning, Teams),
  // offered only once the renderer knows it is the desktop (DESKTOP_ONLY_BOT_SETTINGS).
  if (width < 640) await expect(dialog.getByRole("combobox", { name: "Section", exact: true }).locator("option")).toHaveCount(15);
  else await expect(dialog.getByRole("navigation", { name: "Bot settings sections" }).getByRole("button")).toHaveCount(15);
  await page.screenshot({ path: testInfo.outputPath(`settings-overview-${width}-${skin}.png`), fullPage: true });
  if (width === 1440 && skin === "dark") {
    // Delay an actual fixture upload response. Closing must not pretend it
    // cancels an operation that has already reached the server.
    let finishUpload: (() => void) | undefined;
    await page.route("**/api/attachments", async route => {
      if (route.request().method() !== "POST") return route.continue();
      const response = await route.fetch(); await new Promise<void>(resolve => { finishUpload = resolve; }); await route.fulfill({ response });
    });
    // Appearance opens Identity & instructions, so go there for the file input.
    await dialog.getByRole("navigation", { name: "Bot settings sections" }).getByRole("button", { name: "Identity & instructions", exact: true }).click();
    await expect(dialog.getByRole("heading", { name: "Appearance", exact: true })).toBeVisible();
    const png = await page.evaluate(() => { const canvas = document.createElement("canvas"); canvas.width = 2; canvas.height = 2; canvas.getContext("2d")!.fillRect(0, 0, 2, 2); return canvas.toDataURL("image/png").split(",")[1]; });
    await dialog.locator('input[type="file"]').setInputFiles({ name: "fixture-avatar.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
    await expect.poll(() => Boolean(finishUpload)).toBe(true);
    await dialog.getByRole("button", { name: "Close bot settings", exact: true }).click();
    await expect(dialog.getByRole("status")).toHaveText("Wait for the current operation to finish before closing.");
    finishUpload!(); await expect(dialog.getByRole("button", { name: "Upload image", exact: true })).toBeEnabled();
  }
  const search = dialog.getByRole("searchbox", { name: "Search settings" });
  await search.fill("working folder"); await expect(dialog.getByRole("heading", { name: "What it can reach", exact: true })).toBeVisible();
  const folder = dialog.getByRole("textbox", { name: "Working folder path", exact: true }); const original = await folder.inputValue();
  await folder.fill("/fixture-unsaved-folder");
  await search.fill("personality"); await expect(dialog.getByRole("textbox", { name: /^Personality/ })).toBeVisible();
  await search.fill("folder"); await expect(folder).toHaveValue("/fixture-unsaved-folder");
  await search.fill("model"); await dialog.locator('[data-settings-section="model"] button[aria-haspopup="dialog"]').click();
  // The accounts and keys are one press further in the picker, under "Add another".
  await dialog.locator("[data-add-account]").click();
  page.once("dialog", confirm => confirm.dismiss()); await dialog.getByRole("button", { name: "Manage models and providers", exact: true }).click();
  await expect(dialog).toBeVisible();
  await dialog.locator('[data-settings-section="model"] button[aria-haspopup="dialog"]').click();
  await search.fill("folder"); await expect(folder).toHaveValue("/fixture-unsaved-folder");
  await folder.focus(); page.once("dialog", confirm => confirm.dismiss()); await page.keyboard.press("Escape"); await expect(dialog).toBeVisible();
  await expect(folder).toHaveValue("/fixture-unsaved-folder"); await folder.fill(original);
  await search.fill("notebook"); await dialog.getByRole("button", { name: /^Legacy notebook/ }).click();
  const notebook = dialog.getByRole("textbox", { name: "Legacy bot notebook", exact: true }); await expect(notebook).toBeVisible();
  const note = `Draft retained ${width} ${skin}`; await notebook.fill(note);
  await search.fill("permissions");
  await expect(dialog.getByRole("radio", { name: "Auto", exact: true })).not.toBeChecked();
  await search.fill("notebook"); await expect(notebook).toHaveValue(note);
  let release: (() => void) | undefined;
  await page.route(`**/api/bots/${botId}/memory`, async route => {
    if (route.request().method() !== "PUT") return route.continue();
    const response = await route.fetch(); await new Promise<void>(resolve => { release = resolve; }); await route.fulfill({ response });
  });
  await dialog.getByRole("button", { name: "Save", exact: true }).click(); await expect.poll(() => Boolean(release)).toBe(true);
  await dialog.getByRole("button", { name: "Close bot settings", exact: true }).click(); await expect(dialog.getByRole("status")).toHaveText("Wait for the current operation to finish before closing.");
  release!(); await expect(dialog.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await search.fill("never-matching-section"); await expect(dialog.getByText("No matching settings sections.", { exact: true })).toBeVisible();
  await dialog.getByRole("button", { name: "Clear search", exact: true }).click();
  if (width < 640) await dialog.getByRole("combobox", { name: "Section", exact: true }).selectOption("identity"); else await dialog.getByRole("button", { name: "Identity & instructions", exact: true }).click();
  await expect(dialog.getByRole("textbox", { name: /^Instructions/ })).toHaveValue("Use supplied evidence.");
  await page.screenshot({ path: testInfo.outputPath(`settings-identity-${width}-${skin}.png`), fullPage: true });
  await dialog.getByRole("button", { name: "Close bot settings", exact: true }).focus(); await page.keyboard.press("Tab");
  expect(await dialog.evaluate(node => node.contains(document.activeElement))).toBe(true);
  await page.keyboard.press("Escape"); await expect(dialog).toHaveCount(0); await expect(opener).toBeFocused();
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

// The full app: only it follows a row to another bot (App.tsx mounts the window for state.settingsBotId).
for (const width of [390, 1440]) test(`another bot's row asks first when there are unsaved edits, then goes, at ${width}px`, async ({ page }) => {
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript(() => { localStorage.setItem("murage-email-gate", "skipped"); localStorage.setItem("murage-flux-invite-dismissed", "1"); });
  await page.goto(origin);
  await openBotProfile(page, "Settings proof bot");
  const dialog = page.getByRole("dialog", { name: "Bot settings: Settings proof bot", exact: true });
  await expect(dialog).toBeVisible();
  await dialog.getByRole("searchbox", { name: "Search settings" }).fill("working folder");
  const folder = dialog.getByRole("textbox", { name: "Working folder path", exact: true });
  await folder.fill("/tmp/unsaved-proof");
  const nav = dialog.getByRole("navigation", { name: "Settings sections", exact: true }), rows = nav.locator("[data-settings-bot]");
  // 1.0.19: Each bot lists up to five bots, the open one always among them (no toggle to open first). Below md the
  // rows are left out and the one "Settings page" selector offers the same bots (SettingsModal data-settings-page-select).
  const phone = width < 768;
  const select = nav.getByRole("combobox", { name: "Settings page", exact: true });
  const goToLevel = () => phone ? select.selectOption(`bot:${levelBotId}`) : rows.filter({ hasText: "Level proof bot" }).click();
  if (phone) await expect(select.locator(`option[value="bot:${levelBotId}"]`)).toHaveCount(1);
  else await expect(rows.filter({ hasText: "Level proof bot" })).toBeVisible();
  page.once("dialog", confirm => confirm.dismiss());
  await goToLevel();
  await expect(dialog).toBeVisible();
  await expect(folder).toHaveValue("/tmp/unsaved-proof");
  page.once("dialog", confirm => confirm.accept());
  await goToLevel();
  const other = page.getByRole("dialog", { name: "Bot settings: Level proof bot", exact: true });
  await expect(other).toBeVisible();
  await expect(other.locator('[data-settings-bot][aria-current="page"]')).toHaveText("Level proof bot");
});

// GH18 renderer acceptance uses the real settings/store/layers and the isolated
// server above. Only these owner-action responses are controlled; no live app,
// engine, deletion policy or desktop IPC is involved in the presentation proof.
for (const width of [390, 1440]) for (const skin of ['light', 'dark'] as const) {
  test(`GH18: preview, cancellation and durable pending status at ${width}px in ${skin}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 900 });
    await page.emulateMedia({ colorScheme: skin });
    await page.addInitScript(skin => { localStorage.setItem('murage.settings.mode', 'advanced'); localStorage.setItem('murage-skin', skin); }, skin);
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
test("a bot's settings from its sidebar menu leave the chat, its draft and every unread mark as they were", async ({ page }, testInfo) => {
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
    await expect(first).toHaveText(`${name}'s settings`);
    await page.screenshot({ path: testInfo.outputPath("bot-menu.png") });
    await first.click();
    const dialog = page.getByRole("dialog", { name: `Bot settings: ${name}`, exact: true });
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", { name: "Close bot settings", exact: true }).click();
    await expect(dialog).toHaveCount(0);
    await expect(composer).toHaveValue("a sentence I have not sent");
    await expect(home.locator('[aria-pressed="true"]').first()).toBeAttached();
    await expect(row.locator("[data-sidebar-mark=unread]").first()).toBeVisible();
    expect(reads).toEqual([]);
    // A conversation chosen in that bot's History opens there, behind this chat: nobody has read it yet.
    await row.click({ button: "right" });
    await first.click();
    await dialog.getByRole("button", { name: "History", exact: true }).click();
    const switched = page.waitForResponse(response => new URL(response.url()).pathname === `/api/bots/${spare}/tasks/${spare}-task` && response.request().method() === "POST");
    await dialog.locator("#bot-setting-history button").first().click();
    await switched;
    await page.waitForTimeout(500);
    expect(reads, "nothing is read that is not shown").toEqual([]);
    await dialog.getByRole("button", { name: "Close bot settings", exact: true }).click();
    await expect(composer).toHaveValue("a sentence I have not sent");
    await expect(row.locator("[data-sidebar-mark=unread]").first()).toBeVisible();
    // Its chat on screen: now it is read.
    await row.click();
    await expect(row.locator("[data-sidebar-mark=unread]")).toHaveCount(0);
    await expect.poll(() => reads.length).toBeGreaterThan(0);
  } finally { await read(false); }
});

for (const [width, text] of [[320, 100], [390, 100], [1440, 100], [320, 200]] as const) test(`the Model row keeps its words readable beside a long model name at ${width}px, text ${text}%`, async ({ page }, testInfo) => {
  await page.setViewportSize({ width, height: 900 });
  await page.addInitScript(() => { localStorage.setItem("murage-email-gate", "skipped"); localStorage.setItem("murage-flux-invite-dismissed", "1"); localStorage.setItem("help.seen.chat.level-chip", "1"); });
  await page.goto(origin);
  await openBotProfile(page, "Settings proof bot");
  const dialog = page.getByRole("dialog", { name: "Bot settings: Settings proof bot", exact: true });
  await dialog.getByRole("searchbox", { name: "Search settings" }).fill("model");
  const card = dialog.locator("#bot-setting-model"), button = card.locator('button[aria-haspopup="dialog"]');
  await expect(button).toBeVisible();
  // The owner's larger text: every rem in the page grows with it.
  await page.evaluate((size) => { document.documentElement.style.fontSize = `${size}%`; }, text);
  const [edge, words, name] = [(await card.boundingBox())!, (await card.getByText("Chats without a model of their own use this one.", { exact: true }).boundingBox())!, (await button.boundingBox())!];
  await card.screenshot({ path: testInfo.outputPath(`model-row-${width}-${text}.png`) });
  expect(words.width, "the words are not squeezed into a strip").toBeGreaterThanOrEqual(150);
  expect(words.x + words.width, "the words stay inside their card").toBeLessThanOrEqual(edge.x + edge.width);
  expect(name.x + name.width, "the name stays inside its card").toBeLessThanOrEqual(edge.x + edge.width);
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
