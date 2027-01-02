// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Exercise the built renderer with an isolated verification server.
import { test, expect, type Page } from "./page-error-guard";
import { openBotProfile } from "./chat-controls";
import { fileURLToPath } from "node:url";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { evidenceDir } from "./evidence";
import { SEND_KEY } from "./fixtures";

let server: { info: { url: string }; close(): Promise<void> };
const gate = evidenceDir("bot-center");
test.beforeAll(async () => {
  const { launchVerificationServer } = await import(new URL("../../scripts/control-murage.ts", import.meta.url).href);
  mkdirSync(gate, { recursive: true });
  server = await launchVerificationServer(process.env, undefined, {
    env: { MURAGE_STATIC_DIR: fileURLToPath(new URL("../../dist", import.meta.url)),
      FAKE_CLAUDE_HOLD_MARKER: "hold this reply", FAKE_CLAUDE_HOLD_GATE: join(gate, "go"), FAKE_CLAUDE_HOLD_SEEN: join(gate, "held") },
    instrumentationSource: `
      const {Store}=await import(${JSON.stringify(new URL("../../server/store.ts", import.meta.url).href)});
      const store=new Store(()=>({instanceId:'verification',model:'sonnet'}));
      for(const name of ["Ember","Patch","Coin","Quill"]) {
        const bot=store.createBot({name},{seedMessages:false});
        for(let i=0;i<33;i++) store.appendMessage(bot.threadId,{role:i%2?'user':'bot',kind:'text',
          text:i===32?'[Check the model](murage://settings/bot/model/model)':'Task number '+i,at:Date.now()-(35-i)*60000});
      }
      store.createBot({name:"Reed",section:"Sales"},{seedMessages:false});
      const shared=store.createBot({name:"Slate",section:"Design"},{seedMessages:false});
      store.patchBot(shared.id,{sharedWith:{mode:"all",teams:[]}});
      store.saveBots();`
  });
});
test.afterAll(async () => { await server?.close(); });
const region = (page: Page, name = "Coin") => page.getByRole("region", { name: name + "'s settings", exact: true });
const pick = (page: Page, name: string) => page.locator("[data-sidebar-bot-row]").filter({ hasText: name }).click();
async function chat(page: Page, width = 1440) {
  await page.setViewportSize({ width, height: 900 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.addInitScript(() => {
    localStorage.setItem("murage-email-gate", "skipped");
    localStorage.setItem("help.seen.chat.level-chip", "1");
    localStorage.setItem("murage-flux-invite-dismissed", "1");
    localStorage.setItem("murage.sidebarWidth", "280");
    localStorage.setItem("murage.sidebarAutoRail", "off");
    Object.defineProperty(navigator, "onLine", { get: () => true });
  });
  await page.goto(server.info.url);
  if (width < 768) await page.getByRole("button", { name: "Open bot list" }).click();
  await pick(page, "Coin");
  await expect(page.getByPlaceholder("Message Coin")).toBeVisible();
}
const back = (page: Page) => region(page).getByRole("button", { name: "Back to chat" });
const current = (page: Page) => region(page).locator("nav [aria-current=page]");
const ways = {
  profile: (page: Page) => openBotProfile(page, "Coin"),
  sidebar: async (page: Page) => {
    await page.getByRole("button", { name: "More actions for Coin" }).click();
    await page.getByRole("menuitem", { name: "Settings", exact: true }).click();
  },
  computer: async (page: Page) => {
    await page.getByRole("button", { name: "Bot's computer", exact: true }).click();
    await expect(page.getByRole("button", { name: "Close the Computer panel" })).toBeVisible();
    await openBotProfile(page, "Coin");
  },
  app: async (page: Page) => {
    await page.keyboard.press("Control+,");
    await page.locator("[data-settings-bot-cell]").click();
    await page.getByRole("dialog", { name: "Choose a bot" }).getByRole("button", { name: /^Coin/ }).click();
  },
  skill: async (page: Page) => {
    await page.getByRole("button", { name: "More actions for Coin" }).click();
    await page.getByRole("menuitem", { name: "Add a skill" }).click();
  },
  link: (page: Page) => page.getByTestId("chat-scroll").getByRole("button", { name: "Check the model", exact: true }).click(),
  phone: (page: Page) => openBotProfile(page, "Coin"),
};
for (const [way, enter] of Object.entries(ways)) test(`center via ${way}`, async ({ page }) => {
  if (way === "phone") await page.route("**/api/config", async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), surface: "remote", computer: false } });
  });
  await chat(page, way === "phone" ? 390 : 1440);
  await enter(page);
  await expect(page.locator("[data-bot-settings-pane]")).toBeAttached();
  expect(await region(page).isVisible()).toBe(true);
  await expect(page.locator('[role="dialog"] [data-bot-settings-pane]')).toHaveCount(0);
  const section = way === "link" ? "model" : way === "skill" ? "skills" : way === "app" ? "overview" : "access"; // the app's own chooser opens a bot at its Overview
  await expect(region(page).locator(`section[data-settings-section="${section}"]:visible`).first()).toBeVisible();
  if (way === "phone") await expect(region(page).locator('option[value="teams"]')).toHaveCount(0);
  if (way === "link") await expect(page.locator("#bot-setting-model")).toBeFocused();
  if (way === "skill") await expect(region(page).getByRole("heading", { name: "Add a skill to Coin" })).toBeVisible();
  await back(page).click();
  await expect(page.getByPlaceholder("Message Coin")).toBeVisible();
  await expect(page.getByRole("button", { name: "Close the Computer panel" })).toHaveCount(0);
});

test("keyboard and sidebar keep edits until discard", async ({ page }) => {
  await chat(page);
  await openBotProfile(page, "Coin");
  const pane = page.locator("[data-bot-settings-pane]");
  await expect(pane).toBeVisible();
  expect(await pane.getByRole("heading", { name: "What Coin can reach" }).evaluateAll(h => h[0] === document.activeElement)).toBe(true);
  const tabs = region(page).getByRole("tablist");
  await expect(tabs.getByRole("tab", { selected: true })).toHaveAccessibleName("Coin");
  const folder = region(page).getByLabel("Working folder path");
  await folder.fill("unfinished");
  await current(page).focus();
  for (const name of ["What Coin may do", "Model"]) {
    await page.keyboard.press("ArrowUp");
    await expect(region(page).getByRole("navigation").getByRole("button", { name, exact: true })).toBeFocused();
  }
  await page.keyboard.press("Enter");
  await expect(region(page).getByRole("heading", { name: "Model", exact: true }).first()).toBeFocused();
  await page.keyboard.press("Meta+f");
  const search = region(page).getByRole("searchbox", { name: "Search settings", exact: true });
  await expect(search).toBeFocused();
  await search.fill("folder");
  await expect(folder).toHaveValue("unfinished");
  await region(page).getByRole("navigation").getByRole("button", { name: "What Coin can reach" }).click();
  await expect(folder).toHaveValue("unfinished");
  let asked = 0;
  page.on("dialog", async d => { asked++; await (asked === 6 ? d.accept() : d.dismiss()); });
  await back(page).click();
  await page.keyboard.press("Escape");
  await tabs.getByRole("tab", { name: "Murage" }).click();
  await tabs.getByRole("tab", { name: "Coin" }).click();
  await page.getByRole("menuitem", { name: "Patch" }).click();
  await pick(page, "Patch");
  expect(asked).toBe(5);
  await expect(folder).toHaveValue("unfinished");
  await pick(page, "Patch");
  await expect(page.getByPlaceholder("Message Patch")).toBeVisible();
  await expect(region(page)).toHaveCount(0);
  expect(asked).toBe(6);
});

test("chat scroll, draft, incoming decisions and Escape", async ({ page }) => {
  await chat(page);
  const editor = page.getByPlaceholder("Message Coin");
  await editor.fill("keep this draft");
  const chatScroll = page.getByTestId("chat-scroll");
  await expect(chatScroll.getByRole("button", { name: "Check the model" })).toBeVisible();
  await chatScroll.hover();
  await page.mouse.wheel(0, -600);
  await expect.poll(() => chatScroll.evaluate(el => el.hasAttribute("data-scrolled") && el.scrollTop + el.clientHeight < el.scrollHeight - 200)).toBe(true);
  // Let offscreen transcript rows render at their measured height before recording the reading position.
  await chatScroll.evaluate(el => { el.scrollTop = 0; });
  await expect(chatScroll.getByText("Task number 0", { exact: true })).toBeInViewport();
  await chatScroll.evaluate(el => { el.scrollTop = 140; });
  await expect.poll(() => chatScroll.evaluate(el => el.scrollTop)).toBe(140);
  await openBotProfile(page, "Coin");
  await expect(page.locator("[data-bot-settings-pane]")).toBeVisible();
  expect(await chatScroll.evaluate(el => !!el.closest("[inert]"))).toBe(true);
  for (const questions of [0, 1]) {
    await page.route("**/api/inbox?view=decisions*", r => r.fulfill({ json: { approvals: 1, questions, total: 1 + questions, decisions: 1 + questions } }));
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await expect(page.locator("[data-sidebar-needs-you] [data-needs-you-count]")).toHaveText(String(1 + questions));
    await expect(page.locator("[data-sidebar-needs-you]")).toBeVisible();
  }
  await page.keyboard.press("Escape");
  await expect(region(page)).toHaveCount(0);
  await expect(editor).toHaveValue("keep this draft");
  await expect(page.getByRole("button", { name: "Open Coin's profile" }).first()).toBeFocused();
  expect(await chatScroll.evaluate(el => el.scrollTop)).toBe(140);
});

for (const width of [1440, 900, 690, 390]) test(`center geometry at ${width}`, async ({ page }) => {
  await chat(page, width);
  await openBotProfile(page, "Coin");
  const pane = page.locator("[data-bot-settings-pane]");
  await expect(pane).toBeVisible();
  const bar = region(page).locator("header");
  expect(await bar.evaluateAll(nodes => nodes[0]?.getBoundingClientRect().height)).toBe(52);
  const nav = region(page).getByRole("navigation");
  // The list shows once the page itself, beside the 280 px sidebar, has more than 900 px.
  if (width === 1440) {
    expect((await nav.boundingBox())!.width).toBe(288);
    await expect(current(page)).toHaveText("What Coin can reach");
  } else {
    await nav.getByRole("combobox", { name: "Section" }).selectOption("model");
    await expect(region(page).getByRole("heading", { name: "Model", exact: true }).first()).toBeFocused();
  }
  const rect = (await region(page).boundingBox())!;
  expect(rect.x).toBe(width < 768 ? 0 : 280);
  expect(rect.x + rect.width).toBe(width);
  expect(await pane.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.keyboard.press("Control+f");
  await expect(region(page).getByRole("searchbox", { name: "Search settings", exact: true })).toBeFocused();
});

test("a reply finishes with settings open", async ({ page }) => {
  await chat(page);
  const editor = page.getByPlaceholder("Message Coin");
  await editor.fill("hold this reply");
  await editor.press(SEND_KEY);
  await expect(page.locator("[data-composer]").getByRole("button", { name: "Stop this turn" })).toBeVisible();
  await openBotProfile(page, "Coin");
  await expect(page.locator("[data-bot-settings-pane]")).toBeVisible();
  const folder = page.getByLabel("Working folder path", { exact: true });
  const saved = await folder.inputValue();
  await folder.fill("while replying");
  await expect.poll(() => existsSync(join(gate, "held"))).toBe(true);
  writeFileSync(join(gate, "go"), "");
  await expect(page.getByTestId("chat-scroll")).toContainText("hello from fake claude");
  expect(await region(page).isVisible()).toBe(true);
  await expect(folder).toHaveValue("while replying");
  await folder.fill(saved);
  await back(page).click();
  await expect(page.getByText("hello from fake claude", { exact: true }).last()).toBeVisible();
});

const translated = {
  "de": ["Profil von Coin öffnen", "Einstellungen für Coin", "Zurück zum Chat", "Zugriff von Coin", "Einstellungen durchsuchen"],
  "es": ["Abrir el perfil de Coin", "Ajustes de Coin", "Volver al chat", "A qué puede acceder Coin", "Buscar en los ajustes"],
  "fr": ["Ouvrir le profil de Coin", "Réglages de Coin", "Retour au chat", "Accès de Coin", "Rechercher dans les réglages"],
  "hi": ["Coin की प्रोफ़ाइल खोलें", "Coin की सेटिंग", "चैट पर वापस जाएँ", "Coin की पहुँच", "सेटिंग में खोजें"],
  "ja": ["Coin のプロフィールを開く", "Coinの設定", "チャットに戻る", "Coinのアクセス先", "設定を検索"],
  "pt-br": ["Abrir o perfil de Coin", "Configurações de Coin", "Voltar ao chat", "Acesso de Coin", "Buscar nas configurações"],
  "zh": ["打开 Coin 的资料", "Coin 的设置", "返回聊天", "Coin 可访问的内容", "搜索设置"],
} as const;
for (const [language, [profile, title, backName, access, find]] of Object.entries(translated)) {
  test(`localized bot settings in ${language}`, async ({ page }) => {
    await page.addInitScript(lang => Object.defineProperty(navigator, "language", { get: () => lang }), language);
    await page.route("**/api/config", async route => {
      const response = await route.fetch();
      await route.fulfill({ response, json: { ...await response.json(), language } });
    });
    await chat(page);
    await page.getByRole("button", { name: profile, exact: true }).click();
    const panel = page.getByRole("region", { name: title, exact: true });
    await expect(panel.getByRole("heading", { name: access, exact: true })).toBeFocused();
    await expect(panel.getByRole("navigation", { name: title })).toBeVisible();
    await page.keyboard.press("Control+f");
    await expect(panel.getByRole("searchbox", { name: find, exact: true })).toBeFocused();
    await panel.getByRole("button", { name: backName, exact: true }).click();
    await expect(panel).toHaveCount(0);
  });
}

const teamNotes = (page: Page) => region(page).getByRole("textbox", { name: "Notes that apply to every team" });
const sectionButton = (page: Page, name: string) => region(page).getByRole("navigation").getByRole("button", { name, exact: true });
async function editTeamNotes(page: Page, text: string) {
  await chat(page);
  await openBotProfile(page, "Coin");
  await sectionButton(page, "Teams").click();
  await teamNotes(page).fill(text);
}

test("Teams notes survive a declined Ctrl+1 and save before leaving", async ({ page }) => {
  await editTeamNotes(page, "Leave the original in place");
  const prompts: string[] = [];
  page.on("dialog", async dialog => { prompts.push(dialog.message()); await dialog.dismiss(); });
  await page.keyboard.press("Control+1");
  expect(prompts).toEqual(["Discard unsaved changes and close bot settings?"]);
  await expect(teamNotes(page)).toHaveValue("Leave the original in place");
  await region(page).getByRole("button", { name: "Save notes" }).click();
  await expect(region(page).getByText("Saved.", { exact: true })).toBeVisible();
  await back(page).click();
  await expect(page.getByPlaceholder("Message Coin")).toBeVisible();
  await openBotProfile(page, "Coin");
  await expect(teamNotes(page)).toHaveValue("Leave the original in place");
  expect(prompts).toHaveLength(1);
});

test("Teams notes stay through the section picker", async ({ page }) => {
  await editTeamNotes(page, "Keep this draft");
  await sectionButton(page, "Model").click();
  await sectionButton(page, "Teams").click();
  await expect(teamNotes(page)).toHaveValue("Keep this draft");
});

test("Hidden chat ignores new chat until Back", async ({ page }) => {
  await chat(page);
  const creates: string[] = [];
  page.on("request", req => {
    if (req.method() === "POST" && /\/bots\/[^/]+\/tasks$/.test(req.url())) creates.push(req.url());
  });
  await openBotProfile(page, "Coin");
  await expect(region(page)).toBeVisible();
  await page.keyboard.press("Control+Shift+n");
  await back(page).click();
  await expect(page.getByPlaceholder("Message Coin")).toBeVisible();
  expect(creates).toHaveLength(0);
  await page.keyboard.press("Control+Shift+n");
  await expect.poll(() => creates.length).toBe(1);
});

test("Shared sidebar row opens the work chat from settings", async ({ page }) => {
  await chat(page);
  await openBotProfile(page, "Coin");
  await expect(region(page)).toBeVisible();
  const row = page.getByRole("button", { name: /Slate · shared from Design/ });
  await row.click();
  await expect(row).toHaveAttribute("aria-current", "true");
  await expect(region(page)).toHaveCount(0);
  await expect(page.getByPlaceholder("Message Slate")).toBeVisible();
});

test("Teams settings from another team saves only the shared bot", async ({ page }) => {
  await chat(page);
  await openBotProfile(page, "Coin");
  const original = await region(page).getAttribute("data-bot-settings-pane");
  await page.getByRole("button", { name: "Sales team options" }).click();
  await page.getByRole("menuitem", { name: "Manage members and lead" }).click();
  await page.getByRole("button", { name: "Teams settings: Slate" }).click();
  const form = page.locator("[data-teams-section]");
  await form.getByRole("radio", { name: "These teams" }).click();
  await form.getByRole("checkbox", { name: "Sales" }).check();
  const saved = page.waitForResponse(r => r.url().endsWith("/sharing") && r.request().method() === "PATCH");
  await form.getByRole("button", { name: "Save", exact: true }).click();
  const response = await saved;
  expect(response.ok()).toBe(true);
  await expect(form.getByText("Saved.", { exact: true })).toBeVisible();
  const target = await page.locator("[data-bot-settings-pane]").getAttribute("data-bot-settings-pane");
  expect(new URL(response.url()).pathname).not.toBe(`/api/bots/${original}/sharing`);
  await expect(region(page, "Slate")).toBeVisible();
  expect(new URL(response.url()).pathname).toBe(`/api/bots/${target}/sharing`);
  await region(page, "Slate").getByRole("button", { name: "Back to chat" }).click();
  await openBotProfile(page, "Slate");
  await region(page, "Slate").getByRole("navigation").getByRole("button", { name: "Teams", exact: true }).click();
  await expect(form.getByRole("radio", { name: "These teams" })).toBeChecked();
  await expect(form.getByRole("checkbox", { name: "Sales" })).toBeChecked();
  await region(page, "Slate").getByRole("tab", { name: "Slate" }).click();
  await page.getByRole("menuitem", { name: "Coin" }).click();
  await sectionButton(page, "Teams").click();
  await expect(region(page).getByRole("radio", { name: "No other team" })).toBeChecked();
});

test("Deleting the displayed bot lets the chat profile reopen", async ({ page }) => {
  await chat(page);
  await openBotProfile(page, "Coin");
  await region(page).getByRole("tab", { name: "Coin" }).click();
  await page.getByRole("menuitem", { name: "Patch" }).click();
  await expect(region(page, "Patch")).toBeVisible();
  await page.getByRole("button", { name: "More actions for Patch" }).press("Enter");
  await page.getByRole("menuitem", { name: "Delete…", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Delete Patch?", exact: true });
  await dialog.getByRole("textbox").fill("Patch");
  await dialog.getByRole("button", { name: "Delete bot" }).click();
  await expect(region(page, "Patch")).toHaveCount(0);
  await openBotProfile(page, "Coin");
  await expect(region(page)).toBeVisible();
});

test("Teams sharing choice survives a declined shared row and Cancel clears it", async ({ page }) => {
  await chat(page);
  await openBotProfile(page, "Coin");
  await sectionButton(page, "Teams").click();
  const choice = region(page).getByRole("radio", { name: "All teams" });
  await choice.click();
  let asked = 0;
  page.on("dialog", async dialog => { asked++; await dialog.dismiss(); });
  await page.getByRole("button", { name: /Slate · shared from Design/ }).click();
  expect(asked).toBe(1);
  await expect(choice).toBeChecked();
  await region(page).getByRole("button", { name: "Cancel", exact: true }).click();
  await back(page).click();
  await expect(page.getByPlaceholder("Message Coin")).toBeVisible();
  expect(asked).toBe(1);
});

test("Teams link cancellation leaves the editor and its chat alone", async ({ page }) => {
  await chat(page);
  await openBotProfile(page, "Coin");
  const folder = region(page).getByLabel("Working folder path");
  const original = await folder.inputValue();
  await folder.fill("unfinished");
  let asked = 0;
  page.on("dialog", async dialog => { asked++; await dialog.dismiss(); });
  await page.getByRole("button", { name: "Sales team options" }).click();
  await page.getByRole("menuitem", { name: "Manage members and lead" }).click();
  await page.getByRole("button", { name: "Teams settings: Slate" }).click();
  expect(asked).toBe(1);
  await page.keyboard.press("Escape");
  await expect(folder).toHaveValue("unfinished");
  await folder.fill(original);
  await back(page).click();
  await expect(page.getByPlaceholder("Message Coin")).toBeVisible();
});
