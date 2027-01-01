// All mutations in this spec belong to a disposable verification fixture.
import { test, expect, type Page } from "./page-error-guard";
import { createServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "./scoped-tailwind";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { openSidebar } from "./fixtures";
import { phoneLayout } from "./chat-controls";

let fixture: { info: { url: string; dataDir: string }; close(): Promise<void> };
let vite: ViteDevServer;
let origin: string;
let ids: { bot: string; old: string; message: string };

test.beforeAll(async () => {
  const { launchVerificationServer } = await import(new URL("../../scripts/control-murage.ts", import.meta.url).href);
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const {Store}=await import(${JSON.stringify(new URL("../../server/store.ts", import.meta.url).href)});
    const {writeFileSync}=await import('node:fs');const {join}=await import('node:path');
    const store=new Store(()=>({instanceId:'verification',model:'sonnet'}));
    const bot=store.createBot({name:'Chats fixture'},{seedMessages:false});
    const now=Date.now();
    store.renameTask(bot.id,bot.threadId,'Current fixture chat');
    for(let i=0;i<120;i++) {
      const task=store.createTask(bot.id,'History '+String(i).padStart(3,'0'),false);
      task.createdAt=now-(i+1)*86400e3;
      if(i<55)task.pinned=true;
    }
    const old=store.createTask(bot.id,'Old contract discussion',false);
    old.createdAt=now-200*86400e3;
    const message=store.appendMessage(old.threadId,{role:'user',kind:'text',origin:'desktop',text:'cerulean lease renewal clause',at:now-199*86400e3});
    store.appendMessage(old.threadId,{role:'bot',kind:'text',text:'cerulean forgotten clause',withheldFromBots:'forgotten',at:now-199*86400e3+1});
    store.saveBots();
    writeFileSync(join(process.env.MURAGE_DATA_DIR,'chats-fixture.json'),JSON.stringify({bot:bot.id,old:old.threadId,message:message.id}));
  ` });
  try {
    ids = JSON.parse(readFileSync(join(fixture.info.dataDir, "chats-fixture.json"), "utf8"));
    // A workspace past its first run, before the app opens. On an unnamed one this bot is elected Chief and every setup read (a 3 s
    // poll) moves the setup conversation into the open thread and titles a new chat "Getting you set up", so the New chat
    // check below only passed when it looked first (ledger HUMAN-SETUP-FLAKE). This spec is about chats, not setup.
    const { secret } = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json();
    const named = await fetch(`${fixture.info.url}/api/config`, { method: "PUT", body: JSON.stringify({ profile: { name: "Chats owner" } }),
      headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": secret, "content-type": "application/json" } });
    if (!named.ok) throw new Error(`Could not name the fixture owner: ${named.status}`);
    const root = fileURLToPath(new URL("../../", import.meta.url));
    vite = await createServer({ configFile: false, root, envFile: false, cacheDir: join(fixture.info.dataDir, "chats-vite-cache"),
      resolve: { alias: { "@": join(root, "src") } }, plugins: [react(), tailwindcss()],
      server: { host: "127.0.0.1", port: 0, watch: null, hmr: false, proxy: { "/api": { target: fixture.info.url } } } });
    await vite.listen(0);
    const address = vite.httpServer!.address();
    if (!address || typeof address === "string") throw new Error("No fixture UI port");
    origin = `http://127.0.0.1:${address.port}`;
  } catch (error) { await vite?.close(); await fixture.close(); throw error; }
});
test.afterAll(async () => { try { await vite?.close(); } finally { await fixture?.close(); } });

async function open(page: Page) {
  await page.addInitScript(() => { localStorage.setItem("help.seen.chat.level-chip", "1"); });
  await page.goto(origin);
  await openSidebar(page);
  await page.locator('[data-door="chats"]').first().click();
  await expect(page.getByRole("textbox", { name: "Search all chats", exact: true })).toBeVisible();
  await page.getByRole("combobox", { name: "Bot", exact: true }).selectOption(ids.bot);
  await expect(page.locator("[data-chat-row]")).toHaveCount(50);
}

for (const width of [1440, 390]) for (const skin of ["light", "dark"]) {
  test(`pages stay bounded at ${width}px in ${skin}`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 900 });
    await open(page);
    await page.evaluate(skin => { document.documentElement.dataset.skin = skin; }, skin);
    const first = await page.locator("[data-chat-row]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-chat-row")));
    await page.getByRole("button", { name: /^Show older chats/ }).click();
    await expect(page.getByRole("button", { name: "Show newer chats", exact: true })).toBeEnabled();
    await expect(page.locator("[data-chat-row]")).toHaveCount(50);
    const second = await page.locator("[data-chat-row]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-chat-row")));
    expect(second.some(id => first.includes(id))).toBe(false);
    await page.getByRole("button", { name: "Show newer chats", exact: true }).click();
    await expect.poll(() => page.locator("[data-chat-row]").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-chat-row")))).toEqual(first);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.screenshot({ path: info.outputPath(`all-chats-${width}-${skin}.png`) });
  });
}

// A press that leaves the search box but never gets its pointerup (the window
// loses focus mid-press) must not keep the phone tabs away for good.
async function pressOutOfSearchThenBlur(page: Page) {
  await page.setViewportSize({ width: 390, height: 844 });
  await open(page);
  const tabs = page.locator("[data-phone-tabs]");
  // All chats focuses its search box on load, which hides the tabs by design. Take the focus off first so the starting screen shows them.
  await page.evaluate(() => { (document.activeElement as HTMLElement | null)?.blur(); });
  await expect(tabs).toBeVisible();
  await page.getByRole("textbox", { name: "Search all chats", exact: true }).click();
  await expect(tabs).toHaveCount(0);
  const older = page.getByRole("button", { name: /^Show older chats/ });
  await older.scrollIntoViewIfNeeded();
  const box = (await older.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await expect(older).toBeFocused();
  await page.waitForTimeout(50);
  await expect(tabs).toHaveCount(0);
  await page.evaluate(() => { window.dispatchEvent(new Event("blur")); });
  return tabs;
}

test("at 390px a press out of the search box cut off by a window blur brings the tabs back", async ({ page }) => {
  const tabs = await pressOutOfSearchThenBlur(page);
  await expect(tabs).toBeVisible({ timeout: 1000 });
  await page.mouse.up();
});

test("at 390px after a press cut off by a window blur, keyboard Tab reaches the tabs", async ({ page }) => {
  await pressOutOfSearchThenBlur(page);
  await page.evaluate(() => { window.dispatchEvent(new Event("focus")); });
  let reached = false;
  for (let i = 0; i < 60 && !reached; i++) {
    await page.keyboard.press("Tab");
    reached = await page.evaluate(() => !!document.activeElement?.closest("[data-phone-tab]"));
  }
  expect(reached).toBe(true);
  await page.mouse.up();
});

for (const width of [1440, 390]) {
  test(`Back and the close X both leave All chats at ${width}px, inside the screen`, async ({ page }) => {
    await page.setViewportSize({ width, height: 900 });
    const search = page.getByRole("textbox", { name: "Search all chats", exact: true });
    for (const exit of ["[data-all-chats-close]", "[data-all-chats-back]"]) {
      await open(page);
      const back = page.locator("[data-all-chats-back]");
      const close = page.locator("[data-all-chats-close]");
      await expect(back).toHaveText("Back");
      await expect(close).toHaveAccessibleName("Close");
      for (const button of [back, close]) {
        const box = (await button.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(width);
        expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(32);
      }
      // the close X sits at the top right: right of Back and of the title, on the header's first row
      const closeBox = (await close.boundingBox())!;
      const backBox = (await back.boundingBox())!;
      expect(closeBox.x).toBeGreaterThan(backBox.x);
      expect(Math.abs(closeBox.y - backBox.y)).toBeLessThan(8);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.locator(exit).click();
      await expect(search).toHaveCount(0);
    }
  });
}

test("search opens an old chat at the hit and omits a forgotten reply", async ({ page }) => {
  await open(page);
  await page.getByRole("textbox", { name: "Search all chats", exact: true }).fill("cerulean");
  const hit = page.locator(`[data-chat-hit="${ids.old}"]`);
  // 1.0.27: the hit marks the row's title, which is the button; the matched words are the line under it.
  await expect(page.locator(".lk-item", { has: hit })).toContainText("cerulean lease renewal clause");
  await expect(page.locator("[data-chat-hit]")).toHaveCount(1);
  await expect(page.getByText("cerulean forgotten clause", { exact: false })).toHaveCount(0);
  await hit.click();
  const message = page.locator(`[data-mid="${ids.message}"]`);
  await expect(message).toBeVisible();
  await expect(message.locator("[data-flash-target]")).toHaveCount(1);
});

test("shortcuts, Expand, and the header button use the current bot", async ({ page }) => {
  await open(page);
  await page.locator("[data-chat-row]").first().click();
  await page.keyboard.press("Control+j");
  await expect(page.getByRole("textbox", { name: "Search chats", exact: true })).toBeFocused();
  await expect(page.getByText("Chats with Chats fixture", { exact: false })).toBeVisible();
  // H45 (board :35052): wide chat lists dock before they can open the filtered All chats page.
  const phone = await phoneLayout(page);
  if (!phone) {
    const dock = page.getByRole("button", { name: "Dock the chat list beside the chat", exact: true });
    await expect(dock).toBeVisible();
    await dock.click();
    await expect(page.getByRole("complementary", { name: "Chats with Chats fixture", exact: true })).toBeVisible();
  }
  if (phone) await page.locator("[data-chat-list-menu]").getByRole("button", { name: "More actions", exact: true }).click();
  const expand = phone ? page.getByRole("menuitem", { name: "All chats", exact: true })
    : page.getByRole("button", { name: "Expand to All chats", exact: true });
  await expect(expand).toBeVisible();
  await expand.click();
  await expect(page.getByRole("combobox", { name: "Bot", exact: true })).toHaveValue(ids.bot);
  await page.keyboard.press("Control+Shift+K");
  await expect(page.getByRole("textbox", { name: "Search all chats", exact: true })).toHaveCount(0);
  await page.keyboard.press("Control+k");
  const palette = page.getByRole("dialog");
  await expect(palette).toBeVisible();
  await page.keyboard.press("Escape");
  // The chat shortcut belongs to the chat, after the command palette gives up its modal layer.
  await expect(palette).toHaveCount(0);
  const statuses: number[] = [];
  page.on("response", response => {
    if (response.request().method() === "POST" && response.url().endsWith(`/api/bots/${ids.bot}/tasks`)) statuses.push(response.status());
  });
  await page.keyboard.press("Control+Shift+N");
  await expect.poll(() => statuses).toEqual([201]);
  // The fixture's only bot is the Chief with setup still open, so whenever a setup read lands after the new chat
  // opens, setup carries on in it and names it (server nameTheSetupTask); either title is that new chat, and the
  // count (122 + 1) proves it was added to the current bot.
  await expect(page.getByRole("button", { name: "Chat list", exact: true })).toContainText(/^(New chat|Getting you set up)123/);
  if (await phoneLayout(page)) {
    // The phone header is one row, so the + beside the chip folds away
    // (chip-trim); the chat list's own New chat row is the way in there.
    await page.getByRole("button", { name: "Chat list", exact: true }).click();
    await expect(page.getByRole("button", { name: /^New chat$/ })).toBeVisible();
    await page.keyboard.press("Escape");
  } else {
    await expect(page.locator("[data-chat-header]").getByRole("button", { name: /^New chat with / })).toBeVisible();
  }
});

test("with a phone keyboard up the chat pop-up scrolls above it: every row and every footer button stays reachable", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  // a phone keyboard shrinks only the visual viewport; stand one in that the test can shrink and grow again
  await page.addInitScript(() => {
    const state = window as unknown as { __keyboard: number };
    state.__keyboard = 0;
    const view = new EventTarget();
    const metrics: Record<string, () => number> = {
      height: () => innerHeight - state.__keyboard, width: () => innerWidth, offsetTop: () => 0, offsetLeft: () => 0,
      pageTop: () => scrollY, pageLeft: () => scrollX, scale: () => 1,
    };
    for (const [key, get] of Object.entries(metrics)) Object.defineProperty(view, key, { get });
    Object.defineProperty(window, "visualViewport", { configurable: true, get: () => view });
  });
  const keyboard = (px: number) => page.evaluate(value => {
    (window as unknown as { __keyboard: number }).__keyboard = value;
    window.visualViewport!.dispatchEvent(new Event("resize"));
  }, px);
  await open(page);
  await page.locator("[data-chat-row]").first().click();
  await page.getByRole("button", { name: "Chat list", exact: true }).click();
  const menu = page.locator("[data-chat-list-menu]");
  const list = menu.getByRole("group", { name: "Chats", exact: true });
  await expect(page.getByRole("textbox", { name: "Search chats", exact: true })).toBeFocused();
  const bottomOf = async (locator: typeof menu) => { const box = (await locator.boundingBox())!; return box.y + box.height; };

  // the focused search box raises the keyboard: 844 - 336 leaves 508 px, as on an iPhone
  await keyboard(336);
  const visible = 508;
  await expect.poll(() => bottomOf(menu)).toBeLessThanOrEqual(visible);
  // the list keeps about two rows, and scrolls on its own
  expect((await list.boundingBox())!.height).toBeGreaterThanOrEqual(88);
  expect(await list.evaluate(node => node.scrollHeight > node.clientHeight)).toBe(true);
  // Export now lives in the phone header menu. Both actions must still take a tap above the keyboard.
  await menu.getByRole("button", { name: "More actions", exact: true }).click();
  const download = page.getByRole("menuitem", { name: "Export this chat", exact: true });
  for (const button of [download, menu.getByRole("button", { name: "New chat", exact: true })]) {
    await button.scrollIntoViewIfNeeded();
    const box = (await button.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(visible);
    await button.click({ trial: true });
    if (button === download) {
      const file = page.waitForEvent("download");
      await download.click();
      expect(await (await file).failure()).toBeNull();
    }
  }
  // and so can the last row and the button below it
  await list.evaluate(node => { node.scrollTop = node.scrollHeight; });
  for (const target of [list.locator("[data-task-nav]").last(), list.getByRole("button", { name: "Show older chats", exact: true })]) {
    await target.scrollIntoViewIfNeeded();
    const box = (await target.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(visible);
    await target.click({ trial: true });
  }

  // the keyboard goes down: the pop-up takes the full space again, the list is the part that grows
  await keyboard(0);
  await expect.poll(async () => (await list.boundingBox())!.height).toBeGreaterThan(200);
  // The phone sheet now meets the bottom edge. Keep its action clear of that edge.
  expect(await bottomOf(menu)).toBe(844);
  expect((await menu.boundingBox())!.height).toBe(Math.floor(844 * 0.78));
  expect(await bottomOf(menu.getByRole("button", { name: "New chat", exact: true }))).toBeLessThanOrEqual(844 - 8);
  expect(await menu.evaluate(node => getComputedStyle(node).overflowY)).toBe("hidden");
  await expect(menu.getByRole("button", { name: /^New chat$/ })).toBeInViewport();
});
