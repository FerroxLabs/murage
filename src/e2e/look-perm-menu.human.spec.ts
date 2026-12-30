// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { expect, test, type Page } from "./page-error-guard";
import { checkLook, LOOK_WIDTHS, noCutWords } from "./look-rules";
import { BOTS, heightFor, openPage, servePage, shot } from "./look-small-harness";

let site: Awaited<ReturnType<typeof servePage>>;
test.beforeAll(async () => { site = await servePage("/src/e2e/look-perm-menu-fixture.tsx"); });
test.afterAll(async () => { await site?.close(); });

async function chat(page: Page, width: number, skin = "dark", remote = false, lang = "en", level = {}, ownTools = false) {
  await page.setViewportSize({ width, height: heightFor(width) });
  const bot = { ...BOTS[0], computer: "off", autoApprove: false, ...level,
    name: lang === "de" ? "Rechnungsprüfungsassistentin Buchhaltung" : "Sable" };
  await openPage(page, `${site.origin}?skin=${skin}&lang=${lang}`, ({ pathname }) => {
    if (pathname === "/api/config") return { body: { surface: remote ? "remote" : "desktop", computer: !remote, harness: { platform: "linux" }, noLimitsTerms: { accepted: true }, features: {}, rooms: { turnTimeoutMinutes: 5 }, composio: {}, profile: { subject: "00000000-0000-4000-8000-000000000001" } } };
    if (pathname === "/api/instances") return { body: { instances: [{ instanceId: "claude", displayName: ownTools ? "OpenClaw" : "Fixture", capabilities: { runsOnOwnTools: ownTools }, driverKind: "fixture", snapshot: { state: "available", authenticated: true }, models: { default: "claude-opus-5", options: [{ id: "claude-opus-5", label: "Fixture" }] } }] } };
    if (pathname.endsWith("/permissions/refresh")) return { body: { previewId: "review", level: { from: "ask", to: "no-limits" }, alwaysAllowAdd: ["Read documents"] } };
  }, [bot], []);
  await expect(page.locator("[data-composer]")).toBeVisible();
}

const arrow = (page: Page) => page.getByRole("button", { name: "Every approval level" });
async function open(page: Page) {
  if (page.viewportSize()!.width < 768) {
    const plus = page.getByRole("button", { name: "Message options" });
    const sheet = await plus.getAttribute("aria-haspopup") === "dialog";
    await plus.click();
    await page.getByRole(sheet ? "button" : "menuitem", { name: /^Approval level/ }).click();
  } else await arrow(page).click();
  await expect(page.locator("[data-level-option], [data-phone-level]")).toHaveCount(4);
}

test("09 menu fits all four levels and both actions without scrolling", async ({ page }) => {
  await chat(page, 1440);
  await open(page);
  const menu = page.getByRole("menu");
  for (const skin of ["dark", "light"]) {
    await page.evaluate((s) => { document.documentElement.dataset.skin = s; }, skin);
    await shot(page, `menu-${skin}`);
  }
  expect(await menu.evaluate(el => el.scrollHeight - el.clientHeight)).toBe(0);
  const levels = menu.getByRole("menuitemradio");
  await expect(levels).toHaveCount(4);
  expect(await levels.evaluateAll(rows => rows.map(row => row.clientHeight))).toEqual([62, 62, 62, 48]);
  expect(await levels.evaluateAll(rows => rows.every(row => row.scrollHeight === row.clientHeight && row.scrollWidth === row.clientWidth))).toBe(true);
});

test("09 Compare opens both tables and returns to the choices", async ({ page }) => {
  await chat(page, 900);
  await open(page);
  const compare = page.locator("[data-level-table] summary");
  await compare.click();
  await expect(page.getByRole("table")).toHaveCount(2);
  const dialog = page.getByRole("dialog");
  expect(await dialog.getByRole("table").count()).toBe(2);
  await expect(dialog.getByRole("columnheader", { name: "Ask first" })).toBeVisible();
  await expect(dialog.getByRole("row", { name: /^Pay for anything/ })).toContainText("Refused if something from outside was read");
  await expect(dialog.getByText(/May still ask before paying/)).toContainText("read your keys without asking");
  await expect(dialog.getByText(/Your bots run commands and tools/)).toContainText("Routines can run at a lower level.");
  await checkLook(page, dialog);
  await shot(page, "compare");
  await page.keyboard.press("Escape");
  await expect(compare).toBeFocused();
});

for (const mode of ["full", "unlimited"]) test(`09 ${mode} confirmation keeps the warning and defaults to Keep`, async ({ page }) => {
  await chat(page, 1440);
  await open(page);
  await page.locator(`[data-level-option="${mode}"]`).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  for (const skin of ["dark", "light"]) {
    await page.evaluate((s) => { document.documentElement.dataset.skin = s; }, skin);
    await shot(page, `${mode}-${skin}`);
  }
  expect(await dialog.getByRole("listitem").count()).toBeGreaterThanOrEqual(mode === "full" ? 1 : 9);
  await expect(dialog.getByRole("heading")).not.toContainText("No limits");
  await expect(dialog.getByRole("button", { name: "Keep Ask first" })).toBeFocused();
  await expect(dialog.getByRole("button", { name: mode === "full" ? "Use Full access" : "Use No limits" })).toBeVisible();
  await expect(dialog).toContainText("This changes this conversation.");
  await expect(dialog).toContainText("After outside content, payments are refused.");
  await expect(dialog).toContainText(mode === "full" ? "read your keys without asking" : "Routines can run at a lower level.");
  await checkLook(page, dialog);
  await page.keyboard.press("Escape");
  await expect(page.locator('[data-level-toggle="ask"]')).toBeVisible();
});

test("09 phone shows both locks and Compare without granting a desktop choice", async ({ page }) => {
  await chat(page, 390, "dark", true);
  await expect(page.getByRole("button", { name: "Message options" })).toHaveAttribute("aria-haspopup", "dialog");
  await open(page);
  const sheet = page.locator("[data-phone-level-sheet]");
  await shot(page, "phone");
  for (const name of ["Full access", "No limits"]) {
    const row = sheet.getByRole("radio", { name: new RegExp("^" + name) });
    await expect(row).toBeDisabled();
    await row.press("Enter");
    await expect(sheet.getByRole("radio", { checked: true })).toContainText("Ask");
    expect(await row.innerText()).toContain("Set this on your computer.");
  }
  await expect(sheet.getByRole("radio", { name: /^Ask first/ })).toBeChecked();
  await expect(sheet.getByRole("button", { name: "Refresh permissions" })).toHaveCount(0);
  await checkLook(page, sheet);
  await sheet.getByRole("button", { name: "Compare the levels" }).click();
  await expect(page.getByRole("table")).toHaveCount(2);
  await page.keyboard.press("Escape");
  await sheet.getByRole("radio", { name: /^Auto/ }).click();
  await expect(sheet).toHaveCount(0);
});

test("09 narrow desktop uses a sheet with all four choices", async ({ page }) => {
  await chat(page, 390);
  await open(page);
  await shot(page, "narrow");
  expect(await page.locator("[data-phone-sheet] [data-level-option]:enabled").count()).toBe(4);
  await page.getByRole("menuitemradio", { name: /^No limits/ }).click();
  await expect(page.locator("[data-level-confirm]")).toBeVisible();
  await shot(page, "narrow-confirm");
  await checkLook(page, page.getByRole("dialog"));
});

test("09 keep menu choices, refresh preview and cancel, chip switch and busy lock", async ({ page }) => {
  await chat(page, 1440, "light", false, "en", { autoApprove: true, fullAccess: true });
  const chip = page.locator("[data-level-toggle]");
  await expect(chip).toBeVisible();
  expect(await chip.innerText()).toBe("Full access");
  await expect(chip).toHaveAccessibleName("Full access. Switch to Ask first");
  await open(page);
  for (const name of ["Ask first", "Auto", "Full access", "No limits"]) {
    await expect(page.getByRole("menuitemradio", { name: new RegExp("^" + name) })).toHaveAttribute("aria-checked", String(name === "Full access"));
  }
  await page.getByRole("button", { name: "Refresh permissions" }).click();
  await expect(page.getByRole("button", { name: "Apply", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.getByRole("button", { name: "Refresh permissions" })).toBeVisible();
  await page.getByRole("button", { name: "Refresh permissions" }).click();
  const apply = page.waitForRequest(req => req.url().endsWith("/permissions/refresh") && req.postDataJSON()?.previewId === "review");
  await page.getByRole("button", { name: "Apply", exact: true }).click();
  await apply;
  await expect(page.getByRole("menu")).toHaveCount(0);
  await chat(page, 1440, "dark", false, "en", { busy: true });
  await expect(arrow(page)).toBeDisabled();
  await expect(chip).toBeDisabled();
  await shot(page, "busy");
});

test("09 the top level looks like the others and is checked even when locked", async ({ page }) => {
  for (const remote of [false, true]) {
    await chat(page, 1440, "dark", remote, "en", { autoApprove: true, fullAccess: true, noLimits: true });
    await page.getByRole("button", { name: "No limits", exact: true }).click();
    const row = page.getByRole("menuitemradio", { name: /^No limits/ });
    await expect(row).toBeChecked();
    await expect(page.getByRole("menuitemradio", { checked: true })).toHaveCount(1);
    if (remote) {
      await expect(row).toBeDisabled();
      await row.press("Enter");
      await expect(page.getByRole("status").filter({ hasText: "Set this on your computer." })).toBeVisible();
      await expect(page.getByRole("button", { name: "Refresh permissions" })).toHaveCount(0);
    } else await expect(row).toBeEnabled();
    await shot(page, remote ? "browser-current" : "desktop-current");
  }
});

for (const lang of ["en", "de"]) test(`09 choices, tables and confirmation fit all widths in ${lang}`, async ({ page }) => {
  await chat(page, 1440, "dark", false, lang);
  for (const width of LOOK_WIDTHS) for (const skin of ["dark", "light"]) {
    await page.setViewportSize({ width, height: heightFor(width) });
    await page.evaluate((s) => { document.documentElement.dataset.skin = s; }, skin);
    await open(page);
    const menu = page.getByRole("menu");
    await checkLook(page, menu);
    await noCutWords(menu);
    await shot(page, `${lang}-${skin}-${width}`);
    await menu.locator("summary").click();
    const dialog = page.locator("dialog[open]");
    await expect(dialog.getByRole("table")).toHaveCount(2);
    await checkLook(page, dialog);
    await noCutWords(dialog);
    if (width === 390) await shot(page, `${lang}-compare-${skin}-${width}`);
    await page.keyboard.press("Escape");
    await menu.locator('[data-level-option="unlimited"]').click();
    const card = page.locator("[data-level-confirm]");
    await checkLook(page, card);
    await noCutWords(card);
    await shot(page, `${lang}-confirm-${skin}-${width}`);
    await card.getByRole("button").first().click();
    await expect(card).toHaveCount(0);
  }
});

for (const [choice, action] of [["Refresh permissions", "Apply"], ["No limits", "Use No limits"]] as const) {
  async function review(page: Page, width = 1440, height = 900, skin = "dark") {
    await chat(page, width, skin);
    await page.setViewportSize({ width, height });
    const refresh = action === "Apply";
    const trigger = refresh ? page.getByRole("button", { name: choice }) : page.locator('[data-level-option="unlimited"]');
    const grant = page.getByRole("button", { name: action, exact: true });
    const writes: unknown[] = [];
    page.on("request", req => {
      if ((req.url().endsWith("/permissions/refresh") && req.postDataJSON()?.previewId)
        || (req.method() === "PATCH" && req.url().includes("/tasks/"))) writes.push(req.postDataJSON());
    });
    await open(page);
    if (!refresh) {
      // Warm the lazy dialog so the next pick can paint between clicks.
      await trigger.click();
      await page.getByRole("button", { name: "Keep Ask first" }).click();
      await open(page);
    }
    return { trigger, grant, writes };
  }

  for (const [width, height] of [[1440, 900], [900, 900], [1440, 600], [1440, 560]] as const) for (const skin of ["light", "dark"]) {
    test(`09 double-click ${choice} at ${width}x${height} ${skin} leaves the grant for a fresh press`, async ({ page }) => {
      const { trigger, grant, writes } = await review(page, width, height, skin);
      const row = (await trigger.boundingBox())!;
      // Hit the left of Refresh and the right of No limits, where the grants used to appear.
      const x = row.x + (action === "Apply" ? 32 : row.width - 18);
      const y = row.y + 16;
      await page.mouse.dblclick(x, y, { delay: 90 });
      await page.waitForTimeout(500);
      expect(writes).toEqual([]);
      await expect(grant).toBeVisible();
      const button = (await grant.boundingBox())!;
      expect(x >= button.x && x < button.x + button.width && y >= button.y && y < button.y + button.height).toBe(false);
      if (action === "Apply") await expect(page.getByText(/Read documents/)).toBeVisible();
      await grant.click();
      await expect.poll(() => writes).toMatchObject([action === "Apply" ? { previewId: "review" } : { noLimits: true }]);
    });
  }

  test(`09 early press on ${action} cannot grant even when released late`, async ({ page }) => {
    const { trigger, grant, writes } = await review(page);
    await trigger.click();
    const box = (await grant.boundingBox())!;
    await page.mouse.move(box.x + 10, box.y + 10);
    await page.mouse.down();
    await page.waitForTimeout(500);
    await page.mouse.up();
    await page.waitForTimeout(100);
    expect(writes).toEqual([]);
    await expect(grant).toBeEnabled();
  });

  test(`09 held Enter on ${choice} cannot grant`, async ({ page }) => {
    const { trigger, grant, writes } = await review(page);
    await trigger.focus();
    await page.keyboard.down("Enter");
    await grant.waitFor();
    await page.waitForTimeout(500);
    expect(await grant.isDisabled()).toBe(true);
    await grant.focus();
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    await page.waitForTimeout(100);
    expect(writes).toEqual([]);
    await grant.press("Enter");
    await expect.poll(() => writes.length).toBe(1);
  });
}

for (const height of [600, 560]) for (const skin of ["light", "dark"]) {
  test(`09 keyboard reads all warnings at ${height} ${skin}`, async ({ page }) => {
    await chat(page, 1440, skin, false, "en", { computer: "local" });
    await page.setViewportSize({ width: 1440, height });
    await open(page);
    await page.locator('[data-level-option="unlimited"]').press("Enter");
    const dialog = page.getByRole("dialog");
    await expect(dialog.getByRole("button", { name: "Keep Ask first" })).toBeFocused();
    const body = dialog.locator("[data-box-body]");
    await page.keyboard.press("Shift+Tab");
    expect(await body.evaluate(el => el === document.activeElement)).toBe(true);
    await page.keyboard.press("End");
    await expect(body.getByText("On this computer that includes your own screen, mouse and keyboard.")).toBeInViewport({ ratio: 1 });
    await expect(body.getByText("This changes this conversation.")).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Home");
    await expect(body.getByText(/No limits lets Sable/)).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Tab");
    await expect(dialog.getByRole("button", { name: "Keep Ask first" })).toBeFocused();
  });
}

test("09 complete OpenClaw warning beside the choices", async ({ page }) => {
  await chat(page, 1440, "dark", false, "en", {}, true);
  await open(page);
  const warning = page.getByRole("menu").locator("[data-phone-level-engine]");
  expect(await warning.innerText()).toBe("OpenClaw uses its own tools. At Ask, it only reads and answers. At other levels, your OpenClaw settings still apply. At No limits, Murage asks only about a likely wipe or catastrophe in requests it receives. Saved permission rules do not block actions. Features you switched off entirely stay off until you turn them on.");
  await expect(warning).toBeInViewport({ ratio: 1 });
});
