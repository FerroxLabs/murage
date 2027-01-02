// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The panels beside the chat (1.0.28), in the real app: the bot's settings and its computer. Where they stand, when they
// lie over the chat, one at a time, and where focus goes. The bar itself is measured in chat-header.human.spec.ts.
import type { Page } from "@playwright/test";
import { FIXTURES } from "./rig";
import { expect, openSidebar, test } from "./fixtures";

const NAME = FIXTURES.configured.name;

async function openChat(page: Page) {
  const sidebar = await openSidebar(page);
  await sidebar.getByText(NAME, { exact: true }).first().click();
  await expect(page.locator("[data-chat-header-name]")).toHaveText(NAME);
}
const bar = (page: Page) => page.locator("[data-chat-header]");
const settingsButton = (page: Page) => bar(page).getByRole("button", { name: `${NAME}'s settings`, exact: true });
const settingsPanel = (page: Page) => page.getByRole("complementary", { name: `${NAME}'s settings`, exact: true });
const computerPanel = (page: Page) => page.getByRole("complementary", { name: `${NAME}'s computer`, exact: true });
const chat = (page: Page) => page.getByTestId("chat-column");
/** Past the panel's slide-in, so a rectangle is where the panel stays. */
const still = (page: Page) => page.evaluate(() => Promise.all(document.getAnimations().filter((one) => one.effect?.getComputedTiming().iterations !== Infinity).map((one) => one.finished.catch(() => undefined))));

test("the bot's settings stand beside the chat, take focus, and give it back", async ({ app: page }, info) => {
  test.skip(info.project.name === "mobile", "a phone goes straight to Bot settings");
  await page.setViewportSize({ width: 1512, height: 900 });
  await openChat(page);
  await settingsButton(page).click();
  await expect(settingsPanel(page).getByRole("heading", { name: `${NAME}'s settings` })).toBeFocused();
  await still(page);
  const panel = (await settingsPanel(page).boundingBox())!, column = (await chat(page).boundingBox())!;
  expect(panel.width).toBe(340);
  expect(column.x + column.width).toBeLessThanOrEqual(panel.x + 1);
  await expect(settingsPanel(page).getByRole("button", { name: "Model", exact: true })).toBeVisible();
  for (const skin of ["dark", "light"]) {
    await page.evaluate((value) => document.documentElement.setAttribute("data-skin", value), skin);
    await still(page);
    await page.screenshot({ path: info.outputPath(`settings-${skin}.png`) });
  }
  await page.keyboard.press("Escape");
  await expect(settingsPanel(page)).toHaveCount(0);
  await expect(settingsButton(page)).toBeFocused();
});

test("under 1000 px for both, a panel lies over the chat and the chat keeps its width", async ({ app: page }, info) => {
  test.skip(info.project.name === "mobile", "a phone goes straight to Bot settings");
  await page.setViewportSize({ width: 1180, height: 800 });
  await openChat(page);
  const before = (await chat(page).boundingBox())!;
  expect(before.width).toBeLessThan(1000);
  await settingsButton(page).click();
  await expect(settingsPanel(page)).toHaveAttribute("data-over", "");
  expect((await chat(page).boundingBox())!.width).toBe(before.width);
  await still(page);
  await page.screenshot({ path: info.outputPath("settings-over.png") });
  await settingsPanel(page).getByRole("button", { name: "Close", exact: true }).click();
  await bar(page).getByRole("button", { name: "Bot's computer", exact: true }).click();
  await expect(computerPanel(page)).toHaveAttribute("data-over", "true");
  expect((await chat(page).boundingBox())!.width).toBe(before.width);
  await computerPanel(page).getByRole("button", { name: "Close", exact: false }).first().focus();
  await page.keyboard.press("Escape");
  await expect(computerPanel(page)).toHaveCount(0);
  await expect(bar(page).getByRole("button", { name: "Bot's computer", exact: true })).toBeFocused();
});

test("one panel at a time, and the bar shows which", async ({ app: page }, info) => {
  test.skip(info.project.name === "mobile", "a phone goes straight to Bot settings");
  await page.setViewportSize({ width: 1512, height: 900 });
  await openChat(page);
  const computer = bar(page).getByRole("button", { name: "Bot's computer", exact: true });
  await settingsButton(page).click();
  await expect(settingsPanel(page)).toBeVisible();
  await computer.click();
  await expect(computerPanel(page)).toBeVisible();
  await expect(settingsPanel(page)).toHaveCount(0);
  await expect(computer).toHaveAttribute("aria-pressed", "true");
  await still(page);
  await page.screenshot({ path: info.outputPath("computer.png") });
  const browser = bar(page).getByRole("button", { name: `${NAME}'s browser`, exact: true });
  if (await browser.count()) {
    await computerPanel(page).getByRole("button", { name: "Browser", exact: true }).click();
    const browserPanel = page.getByRole("complementary", { name: `${NAME}'s browser`, exact: true });
    await expect(browserPanel).toBeVisible();
    await expect(browser).toHaveAttribute("aria-pressed", "true");
    await expect(computer).toHaveAttribute("aria-pressed", "false");
    await page.waitForTimeout(500);
    await page.screenshot({ path: info.outputPath("browser.png") });
    await browserPanel.getByRole("button", { name: "Close the Computer panel" }).click();
  } else await computerPanel(page).getByRole("button", { name: "Close the Computer panel" }).click();
  await expect(settingsPanel(page)).toBeVisible();
  await settingsButton(page).click();
  await expect(settingsPanel(page)).toHaveCount(0);
  if (await browser.count()) {
    await browser.click();
    await expect(page.getByRole("complementary", { name: `${NAME}'s browser`, exact: true })).toBeVisible();
    await browser.click();
  }
  await expect(page.getByRole("complementary", { name: /'s (computer|browser)$/ })).toHaveCount(0);
  await settingsButton(page).click();
  await settingsPanel(page).getByRole("button", { name: `What ${NAME} may do`, exact: true }).click();
  await expect(page.getByRole("region", { name: `${NAME}'s settings`, exact: true })).toBeVisible();
});

test("on a phone the menu holds the bot's settings and the tools", async ({ app: page }, info) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await openChat(page);
  await bar(page).getByRole("button", { name: "More actions", exact: true }).click();
  const menu = page.getByRole("menu", { name: "More header actions" });
  for (const name of [/^Bot settings/, /^Model/, /^New chat with/, /^Usage/]) await expect(menu.getByRole("menuitem", { name })).toBeVisible();
  await expect(menu.getByRole("menuitemcheckbox", { name: /^Memory/ })).toBeVisible();
  await still(page);
  await page.screenshot({ path: info.outputPath("phone-menu.png") });
});
