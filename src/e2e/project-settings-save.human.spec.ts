// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Locator, Page, Response } from "@playwright/test";
import { expect, openSidebar, test as browserTest } from "./fixtures";

const test = browserTest.extend<{ workFolder: string }>({
  workFolder: async ({}, use) => {
    const folder = mkdtempSync(join(tmpdir(), "project-settings-"));
    try { await use(folder); }
    finally { rmSync(folder, { recursive: true, force: true }); }
  },
});

const button = (where: Page | Locator, name: string) => where.getByRole("button", { name, exact: true });
const hasPath = (response: Response, path: string, method: string) =>
  new URL(response.url()).pathname === path && response.request().method() === method;
const saved = (dialog: Locator) => dialog.getByRole("status").filter({ hasText: /^Saved$/ });

async function openSettings(page: Page) {
  await button(page, "Thread menu").click();
  await page.getByRole("menuitem", { name: /Project settings/ }).click();
  return page.getByRole("dialog", { name: "Project settings", exact: true });
}

async function general(page: Page, purpose: string, workFolder: string) {
  // The shared browser fixture's home is inside the app data directory.
  const sidebar = await openSidebar(page);
  await button(sidebar, "New or share").click();
  await sidebar.getByRole("menuitem", { name: /^New project/i }).click();
  const create = page.getByRole("dialog", { name: "New project", exact: true });
  await create.getByLabel("What's it for?").fill(purpose);
  await page.route("**/api/projects", async route => {
    const request = route.request();
    if (request.method() !== "POST") return route.continue();
    await route.continue({ postData: { ...request.postDataJSON(), folder: workFolder } });
  });
  const created = page.waitForResponse(response => hasPath(response, "/api/projects", "POST"));
  await button(create, "Create project").click();
  const creation = await created;
  expect(creation.ok()).toBe(true);
  const { group } = await creation.json();
  return { dialog: await openSettings(page), path: `/api/groups/${group.id}` };
}

test("project Settings confirms only the General save accepted by the server", async ({ app, workFolder }, info) => {
  const { dialog, path } = await general(app, "Plan the saved instructions fixture", workFolder);
  const name = dialog.getByLabel("Name", { exact: true });
  const instructions = dialog.getByLabel("Instructions", { exact: true });
  await name.fill("Fixture reading room");
  await instructions.fill("Use the confirmed fixture instructions.");

  const arrived = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  await app.route(path, async route => {
    if (route.request().method() === "PATCH") {
      arrived.resolve();
      await release.promise;
    }
    await route.continue();
  });
  const reply = app.waitForResponse(response => hasPath(response, path, "PATCH"));
  try {
    await button(dialog, "Save").click();
    await arrived.promise;
    await expect(saved(dialog)).toBeHidden();
    await expect(button(dialog, "Save")).toBeDisabled();
    await expect(instructions).not.toBeEditable();
    await button(dialog, "Members").click();
    await button(dialog, "General").click();
    await expect(button(dialog, "Save")).toBeDisabled();
    await expect(saved(dialog)).toBeHidden();
  } finally {
    release.resolve();
  }
  expect((await reply).ok()).toBe(true);
  await expect(saved(dialog)).toBeVisible();
  await expect(saved(dialog)).toHaveAttribute("title", "Saved. Every bot reads the new instructions from the next turn.");
  await app.screenshot({ path: info.outputPath("general-confirmed-save.png"), animations: "disabled" });
  await button(dialog, "Close settings").click();
  await openSettings(app);
  await expect(name).toHaveValue("Fixture reading room");
  await expect(instructions).toHaveValue("Use the confirmed fixture instructions.");
});

test("project Settings shows the closed-project refusal without claiming a save", async ({ app, workFolder }, info) => {
  const { dialog, path } = await general(app, "Plan the closed instructions fixture", workFolder);
  const name = dialog.getByLabel("Name", { exact: true });
  const instructions = dialog.getByLabel("Instructions", { exact: true });
  const previousName = await name.inputValue();
  const previousInstructions = await instructions.inputValue();
  const desktop = { "x-murage-surface": "desktop" };
  const proof = await app.request.get("/api/desktop-secret", { headers: desktop });
  expect(proof.status()).toBe(200);
  const { secret } = await proof.json();
  const headers = { ...desktop, "x-murage-surface-secret": secret };
  const closed = await app.request.post(`${path}/project/close`, { headers, data: {} });
  expect(closed.status()).toBe(200);
  await expect.poll(async () => (await (await app.request.get(`${path}/project`, { headers })).json()).lifecycle).toBe("closed");

  await name.fill("Unaccepted fixture title");
  await instructions.fill("Unaccepted fixture instructions.");
  const reply = app.waitForResponse(response => hasPath(response, path, "PATCH"));
  await button(dialog, "Save").click();
  expect((await reply).status()).toBe(409);
  await expect(dialog.getByRole("alert")).toHaveText("This project is closed.");
  await expect(saved(dialog)).toBeHidden();
  await expect(name).toHaveValue("Unaccepted fixture title");
  await expect(instructions).toHaveValue("Unaccepted fixture instructions.");
  const { groups } = await (await app.request.get("/api/bots?messages=0", { headers })).json();
  expect(groups.find((group: { id: string }) => `/api/groups/${group.id}` === path))
    .toMatchObject({ name: previousName, bulletin: previousInstructions });
  await app.screenshot({ path: info.outputPath("general-save-refused.png"), animations: "disabled" });
});
