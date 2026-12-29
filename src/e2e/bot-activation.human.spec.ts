// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Run after vite build. The verification server serves the same bundle to both windows.
import { resolve } from "node:path";
import { test, expect, type Page } from "./page-error-guard";
import { openSidebar } from "./fixtures";
import type { VerificationServer } from "../../scripts/control-murage";

let fixture: VerificationServer;
test.beforeAll(async () => {
  const { launchVerificationServer } = await import(new URL("../../scripts/control-murage.ts", import.meta.url).href);
  fixture = await launchVerificationServer(process.env, undefined, {
    env: { MURAGE_STATIC_DIR: resolve("dist") },
    instrumentationSource: `
      const { Store } = await import(${JSON.stringify(new URL("../../server/store.ts", import.meta.url).href)});
      const store = new Store(() => ({ instanceId: "verification", model: "claude-sonnet-5" }));
      for (const name of ["Moss", "Fern", "Ash"]) store.createBot({ name }, { seedMessages: false, staged: {
        rev: 1, at: Date.now(), generation: name, reason: "outside", byThreadId: "chat", byBotId: "author",
        intended: { autoApprove: false, fullAccess: false, noLimits: false, lead: false }, heldWork: []
      } });
    `,
  });
});
test.afterAll(async () => { await fixture?.close(); });

async function start(page: Page, width: number) {
  await page.setViewportSize({ width, height: 844 });
  await page.addInitScript(() => {
    localStorage.setItem("murage-email-gate", "skipped");
    localStorage.setItem("help.seen.chat.level-chip", "1");
    localStorage.setItem("murage-flux-invite-dismissed", "1");
  });
  await page.goto(fixture.info.url);
  return openSidebar(page);
}
const activate = (page: Page) => page.getByRole("button", { name: "Activate", exact: true });

for (const width of [390, 1440]) test(`Needs you opens the waiting bot review at ${width}px`, async ({ page }) => {
  const sidebar = await start(page, width);
  await sidebar.locator('[data-door="needs-you"]').first().click();
  const review = page.getByRole("main", { name: "Needs you" }).getByRole("button", { name: "Review Fern", exact: true });
  await expect(review).toHaveCount(1);
  await review.click();
  await expect(page.getByRole("heading", { name: "Review Fern" }).first()).toBeVisible();
  await expect(activate(page).first()).toBeEnabled();
});

test("Activate clears the review and sidebar in both open windows", async ({ page, context }) => {
  const other = await context.newPage();
  const windows = [page, other];
  const idle = await context.newPage();
  const row = (p: Page) => p.locator("[data-sidebar-bot-row]").filter({ hasText: "Moss" });
  const sidebar = await start(idle, 1440);
  await sidebar.locator('[data-door="needs-you"]').first().click();
  const waiting = idle.getByRole("button", { name: "Review Moss", exact: true });
  await expect.soft(waiting).toHaveCount(1);
  await expect(row(idle)).toContainText("waiting for your review");
  for (const [i, p] of windows.entries()) {
    await start(p, i ? 390 : 1440);
    await expect(row(p)).toContainText("waiting for your review");
    await row(p).click();
    await expect(activate(p).last()).toBeEnabled();
  }
  const response = page.waitForResponse(r => r.url().endsWith("/review") && r.request().method() === "POST");
  await activate(page).last().click();
  expect((await response).status()).toBe(200);
  await expect.soft(row(idle)).toContainText("Bot review complete.");
  await expect.soft(waiting).toHaveCount(0);
  for (const p of windows) {
    await expect.soft(activate(p)).toHaveCount(0);
    await expect.soft(p.getByRole("textbox", { name: "Message Moss" })).toBeEditable();
    await openSidebar(p);
    await expect.soft(row(p)).not.toContainText("waiting for your review");
  }
});

test("a second Activate from a stale window reports the active bot", async ({ page, context }) => {
  // This window misses the first activation. Both presses go to the verification server.
  await page.route("**/api/events*", route => route.fulfill({ status: 204 }));
  const other = await context.newPage();
  for (const p of [page, other]) {
    const sidebar = await start(p, 1440);
    await sidebar.locator("[data-sidebar-bot-row]").filter({ hasText: "Ash" }).click();
    await expect(activate(p).last()).toBeEnabled();
  }
  const done = other.waitForResponse(r => r.url().endsWith("/review") && r.request().method() === "POST");
  await activate(other).last().click();
  expect((await done).status()).toBe(200);
  await activate(page).last().click();
  await expect(page.getByText("This bot is already active.", { exact: true })).toBeVisible();
  await expect(activate(page)).toHaveCount(0);
});
