// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { test, expect, type Page } from "./page-error-guard";
import { chooseFromHeaderMenu } from "./chat-controls";
import { BOT, THREAD, PullbackFixture } from "./pullback-layers.fixture";
import { pbConfig } from "./pullback-layers.responses";

const fixture = new PullbackFixture();
test.beforeAll(() => fixture.start());
test.afterAll(() => fixture.close());

async function chat(page: Page, width: number) {
  await page.setViewportSize({ width, height: 900 });
  await page.route("**/api/config", route => route.fulfill({ json: { ...pbConfig, surface: "desktop", box: { configured: false } } }));
  await page.route("**/api/threads/*/events?*", route => route.fulfill({ json: { entries: [], total: { runtime: 0, native: 0 } } }));
  await page.goto(fixture.origin + "/__pullback");
  await page.getByText("Pullback bot", { exact: true }).first().click();
}

async function inspect(page: Page) {
  await page.locator("[data-chat-header-more]").click();
  await page.locator('[data-header-menu-item="inspector"]').click();
  await expect(page.getByRole("radio", { name: "Raw" })).toBeVisible();
}

async function openMemory(page: Page) {
  await chooseFromHeaderMenu(page, "Memory");
  const pane = page.getByTestId("memory-pane");
  await expect(pane).toHaveAccessibleName("Pullback bot's memory");
  await expect(pane).toBeVisible();
  return pane;
}

for (const hide of ["Inspector", "minimise", "App settings"]) test(`Needs you keeps the unsaved edit across ${hide}`, async ({ page }) => {
  const summary = { subjects: [{ kind: "bot", id: BOT, waiting: 1, everyday: 0, later: 0 }], total: 1, later: 0 };
  const item = { id: "proposal", version: 1, text: "Meet Monday", group: "one-by-one", rank: 1, reasons: ["shared-space"], origin: "bot-worked-out", at: 1, later: false };
  await page.route("**/api/memory/status", route => route.fulfill({ json: {
    mode: "active", model: { state: "ready" }, configuration: { excludedThreadIds: [] },
    backlog: { pending: 0, leased: 0, deferred: 0, failed: 0 }, scopes: [],
  } }));
  await page.route("**/api/memory/action", route => route.request().postDataJSON().action === "notes-list"
    ? route.fulfill({ status: 400, json: { error: "INVALID_MEMORY_ARGUMENTS" } })
    : route.fulfill({ json: { ...summary, summary, items: [item], records: [] } }));
  await chat(page, 1440);
  const pane = await openMemory(page);
  const waiting = pane.getByTestId("memory-waiting");
  await waiting.getByRole("button", { name: "Change: Meet Monday", exact: true }).click();
  const edit = waiting.locator("textarea");
  await edit.fill("Meet Tuesday");
  const original = await edit.elementHandle();
  if (hide === "Inspector") {
    await inspect(page);
    expect(await pane.evaluateAll(nodes => nodes[0] instanceof HTMLElement && nodes[0].inert)).toBe(true);
    await page.getByRole("button", { name: "Close the Inspector" }).click();
  } else if (hide === "minimise") {
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    await page.route("**/api/memory/action", async route => {
      if (route.request().postDataJSON().action === "waiting-list") await pending;
      await route.fallback();
    });
    for (const visibilityState of ["hidden", "visible"]) await page.evaluate(async visibilityState => {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: visibilityState });
      document.dispatchEvent(new Event("visibilitychange"));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }, visibilityState);
    await expect(waiting.getByText("Loading", { exact: true })).toBeVisible();
    expect(await original.evaluate(node => node.isConnected)).toBe(true);
    await expect(edit).toHaveValue("");
    await expect(edit).not.toBeEditable();
    await expect(waiting).not.toContainText(/Meet Monday|Meet Tuesday/);
    release();
    await expect(edit).toHaveValue("Meet Tuesday");
    await expect(edit).toBeFocused();
  } else {
    await page.getByRole("button", { name: "App settings", exact: true }).click();
    await expect(page.locator("[data-settings-section]").first()).toBeVisible();
    await page.keyboard.press("Escape");
  }
  expect(await original.evaluate(node => node.isConnected)).toBe(true);
  await expect(edit).toHaveValue("Meet Tuesday");
  await edit.fill("Meet Wednesday");
  await expect(pane.getByRole("button", { name: "Save and keep" })).toBeEnabled();
});

async function memoryRecords(page: Page, records: unknown[] = []) {
  await page.route("**/api/memory/status", route => route.fulfill({ json: {
    mode: "active", model: { state: "ready" }, configuration: { excludedThreadIds: [] },
    backlog: { pending: 0, leased: 0, deferred: 0, failed: 0 },
    scopes: [{ id: "team", label: "Team", kind: "group" }],
  } }));
  await page.route("**/api/memory/action", route => {
    const { action } = route.request().postDataJSON();
    if (action === "notes-list") return route.fulfill({ status: 400, json: { error: "INVALID_MEMORY_ARGUMENTS" } });
    const summary = { subjects: [], total: 0, later: 0 };
    if (action === "waiting-summary") return route.fulfill({ json: summary });
    if (action === "waiting-list") return route.fulfill({ json: { summary, items: [] } });
    return route.fulfill({ json: action === "inspect" ? { record: records[0], evidence: [], lineage: [] } : { records } });
  });
}

test("a memory correction survives Inspector taking the Files space", async ({ page }) => {
  const record = { id: "schedule", version: 1, scopeId: "team", text: "Meet Monday", state: "active", kind: "fact", validFrom: 1, validTo: null };
  await memoryRecords(page, [record]);
  await chat(page, 1440);
  const pane = await openMemory(page);
  await expect(pane.getByRole("button", { name: /^Meet Monday/ })).toBeVisible();
  await pane.getByRole("button", { name: /^Meet Monday/ }).click();
  await pane.getByRole("button", { name: "Change", exact: true }).click();
  const correction = pane.getByRole("textbox", { name: "Change what Pullback bot keeps" });
  await correction.fill("Meet Tuesday");
  const refreshed = page.waitForResponse(response => response.url().endsWith("/api/memory/action") && response.request().postDataJSON().action === "waiting-list");
  fixture.frame({ kind: "memory.waiting", botId: "another-bot", subject: "bot", waiting: 1, total: 1 });
  await refreshed;
  await expect(correction).toBeFocused();
  await inspect(page);
  await expect(pane).toBeHidden();
  await page.getByRole("button", { name: "Close the Inspector" }).click();
  await expect(pane).toBeVisible();
  await expect(pane.locator('[data-memory-detail-id="schedule"]')).toBeVisible();
  expect(await correction.isVisible()).toBe(true);
  await expect(correction).toHaveValue("Meet Tuesday");
  await expect(correction).toBeEditable();
  await pane.getByRole("button", { name: "Close", exact: true }).click();
  await expect(correction).not.toBeAttached();
  await expect(pane.locator("textarea")).not.toBeAttached();
});

for (const second of ["Files", "Inspector"]) test(`a routine stays editable when resizing Computer with ${second}`, async ({ page }) => {
  await chat(page, 1920);
  await page.getByRole("button", { name: "Bot's computer", exact: true }).click();
  const create = page.getByRole("button", { name: "New routine", exact: true });
  await expect(create).toBeVisible();
  if (second === "Files") {
    await page.getByRole("button", { name: /^Open files:/ }).click();
    await expect(page.getByTestId("workspace-pane")).toBeVisible();
  } else await inspect(page);
  await create.click();
  const instructions = page.getByPlaceholder("Add instructions for the bot");
  await instructions.fill("Prepare the agenda");
  await page.setViewportSize({ width: 1440, height: 900 });
  const computer = page.locator('aside:has([aria-label="Resize panel"])');
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  expect(await computer.evaluateAll(nodes => nodes[0] instanceof HTMLElement && nodes[0].inert)).toBe(true);
  expect(await instructions.isVisible()).toBe(true);
  await expect(instructions).toHaveValue("Prepare the agenda");
  await expect(instructions).toBeEditable();
  const discard = page.waitForEvent("dialog");
  const cancel = page.getByRole("button", { name: "Cancel", exact: true }).click();
  const question = await discard;
  await question.accept();
  await cancel;
  expect(question.type()).toBe("confirm");
  expect(question.message()).toBe("Close without saving? Your changes will be lost.");
  await expect(instructions).not.toBeAttached();
  if (second === "Files") await expect(page.getByTestId("workspace-pane")).toBeVisible();
  else await expect(page.getByRole("radio", { name: "Raw" })).toBeVisible();
  await page.setViewportSize({ width: 1920, height: 900 });
  await expect(create).toBeVisible();
  await expect(computer).toHaveJSProperty("inert", false);
  expect(await page.getByTestId("chat-column").evaluate(node => node.clientWidth)).toBeGreaterThanOrEqual(600);
});

test("the chat sheet keeps New chat above a phone keyboard", async ({ page }) => {
  await chat(page, 1440);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Chat list", exact: true }).click();
  await expect(page.getByLabel("Search chats", { exact: true })).toBeFocused();
  await page.evaluate(() => {
    const view = visualViewport!;
    Object.defineProperties(view, { height: { value: 460 }, offsetTop: { value: 32 } });
    view.dispatchEvent(new Event("resize"));
  });
  const sheet = page.locator("[data-chat-list-menu]");
  await expect.poll(() => sheet.evaluate(node => Math.round(node.getBoundingClientRect().height))).toBe(Math.floor(460 * 0.78));
  const add = sheet.getByRole("button", { name: "New chat", exact: true });
  expect(await add.evaluate(node => node.getBoundingClientRect().bottom)).toBeLessThanOrEqual(492);
  await add.click({ trial: true });
});

test("the New chat footer resists shrinking when the list is short of room", async ({ page }) => {
  await chat(page, 1440);
  await page.setViewportSize({ width: 1440, height: 460 });
  await page.getByRole("button", { name: "Chat list", exact: true }).click();
  const add = page.locator("[data-chat-list-menu]").getByRole("button", { name: /^New chat(?! in)/ });
  expect(await add.evaluate(button => getComputedStyle(button.parentElement!).flexShrink)).toBe("0");
  await add.click({ trial: true });
});

test("Auto explains unavailable local control in the visible choice", async ({ page }) => {
  await chat(page, 1440);
  await page.getByRole("button", { name: "Bot's computer", exact: true }).click();
  const choices = page.getByRole("radiogroup", { name: "Computer destination" });
  await expect(choices.getByRole("radio", { name: "This computer", exact: true })).toBeDisabled();
  expect(await choices.innerText()).toContain("otherwise computer use stays off");
  await expect(choices.getByRole("radio", { name: "Auto" })).toHaveAccessibleDescription(/otherwise computer use stays off/);
});

for (const via of ["Settings", "live change", "Waiting", "Forget stamp"]) test(`Needs you removes forgotten text and Why this via ${via}`, async ({ page }) => {
  const record = { id: "schedule", version: 1, scopeId: "team", text: "Meet Monday", state: "candidate", kind: "fact", validFrom: 1, validTo: null };
  let forgotten = false;
  const summary = () => ({ subjects: forgotten ? [] : [{ kind: "bot", id: BOT, waiting: 1, everyday: 0, later: 0 }], total: forgotten ? 0 : 1, later: 0 });
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.addInitScript(() => localStorage.setItem("murage.settings.mode", "advanced"));
  await page.route("**/api/memory/status", route => route.fulfill({ json: {
    mode: "active", model: { state: "ready", bundled: true }, configuration: { excludedThreadIds: [] },
    backlog: { pending: 0, leased: 0, deferred: 0, failed: 0, oldestQueuedAt: null },
    scopes: [{ id: "team", label: "Team", kind: "group" }], records: { active: 1 }, deletion: { pending: 0 }, extractors: [],
  } }));
  await page.route("**/api/memory/action", async route => {
    const body = route.request().postDataJSON();
    const reply = (json: unknown) => route.fulfill({ json });
    switch (body.action) {
      case "list": return reply({ records: (body.view === "review" || body.state === "candidate") && !forgotten ? [record] : [] });
      case "import-review-list": return reply({ links: [] });
      case "inspect": return reply({ record, evidence: [], lineage: [] });
      case "forget":
        if (body.id !== record.id || body.revision !== record.version) break;
        forgotten = true;
        return reply({});
      case "waiting-summary": return reply(summary());
      case "waiting-list":
        if (forgotten) await pending;
        return reply({ summary: summary(), items: forgotten ? [] : [{ ...record, rank: 1, group: "one-by-one", reasons: ["shared-space"], origin: "bot-worked-out", at: 1, later: false }] });
      case "waiting-sources": return reply({ sources: [{ where: { kind: "chat", name: "Schedule" }, who: "you", at: 1, excerpt: "Monday morning" }] });
      case "humans": return reply({ bindings: [] });
      case "learning-history": return reply({ events: [] });
      case "notes-list": return route.fulfill({ status: 400, json: { error: "INVALID_MEMORY_ARGUMENTS" } });
    }
    return route.fulfill({ status: 400, json: { error: "Unexpected action" } });
  });
  await chat(page, 1440);
  const pane = await openMemory(page);
  const waiting = pane.getByTestId("memory-waiting");
  const needs = waiting.getByRole("region", { name: /^Waiting for you,/, includeHidden: true });
  const inspectWaiting = async () => {
    await pane.getByTestId("memory-filter").click();
    await pane.getByRole("menuitemradio", { name: "Waiting for you", exact: true }).click();
    await pane.getByRole("button", { name: /^Meet Monday/ }).click();
    await expect(pane.getByTestId("memory-record-text")).toContainText("Meet Monday");
  };
  await needs.getByRole("button", { name: "Why this?" }).click();
  await expect(needs).toContainText("Meet Monday");
  await expect(needs).toContainText("Monday morning");
  if (via === "Settings") {
    await page.getByRole("button", { name: /^Open files:/ }).click();
    await expect(pane).toBeHidden();
    await page.getByRole("button", { name: "App settings", exact: true }).click();
    await page.locator('[data-settings-section="memory"]').click();
    const settings = page.locator('[data-settings-page="memory"]');
    await settings.getByRole("button", { name: "Open memory" }).click();
    await settings.getByRole("button", { name: "Waiting", exact: true }).click();
    await settings.getByRole("button", { name: "Inspect memory" }).click();
    await settings.getByLabel("Confirm forgetting this memory").check();
    await settings.getByRole("button", { name: "Forget memory" }).click();
    await expect(settings.getByText("No memories match these filters.")).toBeVisible();
    expect(forgotten).toBe(true);
    await page.keyboard.press("Escape");
    await expect(settings).toBeHidden();
    await openMemory(page);
  } else if (via === "Waiting") {
    await inspectWaiting();
    await pane.getByRole("button", { name: "Forget", exact: true }).click();
    await pane.getByRole("alertdialog").getByRole("button", { name: "Forget it" }).click();
    await expect(pane.getByText("Nothing in this view.")).toBeVisible();
    expect(forgotten).toBe(true);
    await pane.getByRole("button", { name: "Back to plain memories" }).click();
  } else {
    await inspectWaiting();
    forgotten = true;
    if (via === "Forget stamp") {
      fixture.frame({ kind: "forget.stamp", stamp: "updated" });
      await expect(pane.getByTestId("memory-record-text")).not.toBeAttached();
    } else {
      fixture.frame({ kind: "memory.waiting", botId: BOT, subject: "bot", waiting: 0, total: 0 });
      await expect(waiting.locator('[aria-label="Waiting for you, 1"]')).not.toBeAttached();
    }
  }
  expect(await pane.textContent()).not.toMatch(/Meet Monday|Monday morning/);
  if (via === "live change" || via === "Forget stamp") {
    await pane.getByRole("button", { name: "Back to plain memories" }).click();
  }
  await expect(waiting.getByText("Loading", { exact: true })).toBeVisible();
  release();
  await expect(needs).not.toBeAttached();
  await expect(pane).not.toContainText(/Meet Monday|Monday morning|Why this/);
});

async function activeMemory(page: Page, channel = false) {
  const record = { id: "schedule", version: 1, scopeId: "team", text: "Meet Monday", state: "active", kind: "fact", validFrom: 1, validTo: null };
  let current = record, read = false;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.addInitScript(() => localStorage.setItem("murage.settings.mode", "advanced"));
  await page.route("**/api/memory/status", route => route.fulfill({ json: {
    mode: "active", model: { state: "ready", bundled: true }, configuration: { excludedThreadIds: [] },
    backlog: { pending: 0, leased: 0, deferred: 0, failed: 0, oldestQueuedAt: null },
    scopes: [{ id: "team", label: "Team", ...(channel ? { kind: "room", ownerKey: "pullback-group" } : { kind: "group" }) }], records: { active: 1 }, deletion: { pending: 0 }, extractors: [],
  } }));
  await page.route("**/api/memory/action", async route => {
    const body = route.request().postDataJSON();
    const reply = (json: unknown) => route.fulfill({ json });
    switch (body.action) {
      case "list":
        if (channel && body.state === "active" && body.scopeId === "team") {
          read = true;
          if (current.state === "deleted") await pending;
        }
        return reply({ records: current.state === "deleted" ? [] : [current] });
      case "inspect": return reply(current === record ? { record, evidence: [{ sourceId: "meeting", path: "Original schedule", text: "Monday morning", speaker: "owner" }], lineage: [] }
        : { record: current.state === "deleted" || body.version === current.version ? current : { ...record, state: "superseded" }, evidence: [], lineage: [] });
      case "forget":
        if (body.id !== record.id || body.revision !== record.version) break;
        current = { ...record, text: "", state: "deleted" };
        return reply({});
      case "correct":
        if (body.id !== record.id || body.version !== record.version) break;
        current = { ...record, text: body.text, version: 2 };
        return reply({ record: current });
      case "humans": return reply({ bindings: [] });
      case "learning-history": return reply({ events: [] });
      case "notes-list": return route.fulfill({ status: 400, json: { error: "INVALID_MEMORY_ARGUMENTS" } });
      case "waiting-summary": return reply({ subjects: [], total: 0, later: 0 });
      case "waiting-list": return reply({ summary: { subjects: [], total: 0, later: 0 }, items: [] });
      case "import-review-list": return reply({ links: [] });
    }
    return route.fulfill({ status: 400, json: { error: "Unexpected action" } });
  });
  return {
    release, read: () => read,
    replace: () => { current = { ...record, version: 2, text: "Meet Friday" }; },
    forget: () => { current = { ...record, text: "", state: "deleted" }; },
  };
}

for (const change of ["forget", "correct"] as const) test(`Memory reloads after Settings ${change} while hidden`, async ({ page }) => {
  await activeMemory(page);
  await chat(page, 1440);
  const pane = await openMemory(page);
  await pane.getByRole("button", { name: /^Meet Monday/ }).click();
  await expect(pane.getByText(/Original schedule/)).toBeVisible();
  await expect(pane.getByText("Monday morning")).toBeVisible();
  await pane.getByRole("button", { name: "Change", exact: true }).click();
  const correction = pane.getByRole("textbox", { name: "Change what Pullback bot keeps" });
  await correction.fill("Meet Tuesday");
  if (change === "forget") {
    await inspect(page);
    await expect(pane).toBeHidden();
    await page.getByRole("button", { name: "Close the Inspector" }).click();
  }
  await page.getByRole("button", { name: "App settings", exact: true }).click();
  await page.locator('[data-settings-section="memory"]').click();
  const settings = page.locator('[data-settings-page="memory"]');
  await settings.getByRole("button", { name: "Open memory" }).click();
  await settings.getByRole("button", { name: "Inspect memory" }).click();
  if (change === "forget") {
    await settings.getByLabel("Confirm forgetting this memory").check();
    await settings.getByRole("button", { name: "Forget memory" }).click();
  } else {
    await settings.getByLabel("Correction text").fill("Meet Friday");
    await settings.getByRole("button", { name: "Save correction" }).click();
  }
  const fresh = change === "forget" ? "Nothing is in this list yet." : "Meet Friday";
  await expect(settings.getByText(fresh, { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();
  await expect(pane).toBeVisible();
  await expect(pane).toHaveAccessibleName("Pullback bot's memory");
  const detail = pane.getByTestId("memory-record-text");
  const updated = change === "forget" ? pane.getByText("Pullback bot hasn't kept anything yet", { exact: true })
    : pane.getByRole("list", { name: "Older" }).getByText(fresh, { exact: true });
  await expect(updated.or(detail).first()).toBeVisible();
  if (change === "correct") {
    await expect(updated).toHaveText("Meet Friday");
    await expect(correction).not.toBeAttached();
    await expect(detail).not.toBeAttached();
    await expect(pane).not.toContainText(/Meet Monday|Original schedule|Monday morning/);
    await updated.click();
    await expect(pane.locator('[data-memory-detail-id="schedule"]')).toBeVisible();
    await expect(correction).toHaveValue("Meet Tuesday");
    await expect(pane).not.toContainText(/Meet Monday|Original schedule|Monday morning/);
    await pane.getByRole("button", { name: "Back to everything Pullback bot knows", exact: true }).click();
  }
  expect(await detail.isVisible()).toBe(false);
  expect(await correction.isVisible()).toBe(false);
  await expect(updated).toBeVisible();
  await expect(pane).not.toContainText(/Meet Monday|Original schedule|Monday morning/);
  await expect(correction).not.toBeAttached();
  await expect(pane.locator("textarea")).not.toBeAttached();
});

test("Dock remains available after Inspector displaces Memory and closes", async ({ page }) => {
  await memoryRecords(page);
  await chat(page, 1440);
  await openMemory(page);
  await inspect(page);
  await page.getByRole("button", { name: "Close the Inspector" }).click();
  await page.getByRole("button", { name: "Chat list", exact: true }).click();
  const dock = page.getByRole("button", { name: "Dock the chat list beside the chat" });
  await expect(page.locator("[data-chat-list-menu]")).toBeVisible();
  expect(await dock.isVisible()).toBe(true);
  await dock.click();
  await expect(page.getByRole("button", { name: /Close the docked list/ })).toBeVisible();
  expect(await page.getByTestId("chat-column").evaluate(node => node.clientWidth)).toBeGreaterThanOrEqual(600);
});

test("Auto respects declined consent even when local control is available", async ({ page }) => {
  await page.addInitScript(() => Object.assign(window, { muragebox: { platform: "linux", getCapabilities: async () => ({
    host: { platform: "linux", label: "Desktop" }, localComputer: { enabled: true, available: true },
    screenPreview: { available: false }, dictation: { available: false },
  }) } }));
  await page.route("**/api/bots*", async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.bots[0].hostComputerConsent = "declined";
    await route.fulfill({ json: data });
  });
  await page.route("**/api/instances", route => route.fulfill({ json: { instances: [
    { instanceId: "fixture", driverKind: "claude", displayName: "Fixture", models: { default: "fixture", options: [] }, snapshot: { state: "available" }, capabilities: { localComputerMcp: true } },
  ] } }));
  await chat(page, 1440);
  await page.getByRole("button", { name: "Bot's computer", exact: true }).click();
  const choices = page.getByRole("radiogroup", { name: "Computer destination" });
  await expect(choices.getByRole("radio", { name: "This computer", exact: true })).toBeEnabled();
  await expect(page.getByText("Not allowed. Auto keeps this bot off your screen.")).toBeVisible();
  expect(await choices.innerText()).toContain("otherwise computer use stays off");
  await expect(choices.getByRole("radio", { name: "Auto" })).toHaveAccessibleDescription(/otherwise computer use stays off/);
});

async function filesAndInspector(page: Page) {
  await chat(page, 1920);
  const files = page.getByRole("button", { name: /^Open files:/ });
  await files.click();
  await expect(page.getByTestId("workspace-pane")).toBeVisible();
  await inspect(page);
  return files;
}

test("Expand keeps Files open when Inspector was opened second at 1920", async ({ page }) => {
  await filesAndInspector(page);
  const expand = page.getByRole("button", { name: "Open as a full page" });
  await expand.click();
  expect(await page.getByTestId("workspace-pane").isVisible()).toBe(true);
  await expect(page.getByTestId("chat-column")).toBeHidden();
  await page.getByTestId("workspace-pane-expand").click();
  await expect(expand).toBeVisible();
  await expect(page.getByTestId("chat-column")).toBeVisible();
});

async function reportRoutes(page: Page) {
  const scope = { botId: BOT, threadId: THREAD };
  const root = { scope, state: "ready", label: "Reports", managed: true };
  const file = { relativePath: "report.md", revision: "report-v1", bytes: 8, modifiedAt: 1 };
  await page.route("**/api/workspace-files/root?*", route => route.fulfill({ json: root }));
  await page.route("**/api/workspace-files/list?*", route => route.fulfill({ json: {
    scope, root, directory: "", directoryRevision: "folder-v1", incomplete: false,
    entries: [{ ...file, name: file.relativePath, kind: "file", state: "local" }],
  } }));
  await page.route("**/api/workspace-files/read?*", route => route.fulfill({ json: {
    ...file, scope, encoding: "utf-8", bom: false, newline: "lf", content: "# Report",
  } }));
}

async function editReport(page: Page, full: boolean) {
  if (full) await page.evaluate(async ({ scope, revision }) => {
    const module = "/src/lib/markdown-drafts.ts";
    const { createMarkdownDraftStore, createIndexedDbDraftBackend, MARKDOWN_DRAFT_MAX_COUNT } = await import(module);
    const store = createMarkdownDraftStore(createIndexedDbDraftBackend());
    for (let i = 0; i < MARKDOWN_DRAFT_MAX_COUNT; i++) {
      const result = await store.preserve({ scope, relativePath: `note-${i}.md` }, { baseRevision: revision, content: "Note", draftRevision: 1 });
      if (!result.ok) throw new Error(result.code);
    }
  }, { scope: { botId: BOT, threadId: THREAD }, revision: "report-v1" });
  await page.getByRole("button", { name: "Open report.md" }).hover();
  const edit = page.getByRole("button", { name: "Edit report.md" });
  await expect(edit).toHaveCSS("opacity", "1");
  await edit.click();
  await page.getByRole("button", { name: "Markdown text", exact: true }).click();
  const editor = page.getByRole("textbox", { name: "Markdown text" });
  await expect(editor).toHaveValue("# Report");
  return editor;
}

test("Escape in Files search clears only search after draft refusal", async ({ page }) => {
  await reportRoutes(page);
  await chat(page, 1440);
  await page.setViewportSize({ width: 1000, height: 900 });
  await page.getByRole("button", { name: /^Open files:/ }).click();
  const editor = await editReport(page, true);
  await editor.fill("# Reviewed report");
  await expect(page.getByText(/Draft not preserved: at most/)).toBeVisible();
  const search = page.getByRole("searchbox", { name: "Search this workspace" });
  await editor.press("ControlOrMeta+f");
  await expect(search).toBeFocused();
  await search.fill("report");
  await search.press("Escape");
  expect(await editor.isVisible()).toBe(true);
  await expect(search).toHaveValue("");
  await expect(editor).toHaveValue("# Reviewed report");
  await expect(editor).toBeEditable();
});

for (const state of ["full", "pending"] as const) test(`Markdown remains editable on resize with a ${state} draft store`, async ({ page }) => {
  await reportRoutes(page);
  await filesAndInspector(page);
  const editor = await editReport(page, state === "full");
  if (state === "pending") {
    await page.clock.install();
    await page.clock.pauseAt(new Date(Date.now() + 1000));
  }
  await editor.fill("# Reviewed report");
  if (state === "full") await expect(page.getByText(/Draft not preserved: at most/)).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 900 });
  if (state === "pending") await page.clock.runFor(100);
  else await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(page.getByTestId("workspace-pane")).toHaveJSProperty("inert", true);
  expect(await page.getByTestId("chat-column").evaluate(node => node.clientWidth)).toBeGreaterThanOrEqual(600);
  await page.getByRole("radio", { name: "Raw" }).click();
  await page.getByRole("button", { name: "Close the Inspector" }).click();
  await expect(editor).toHaveValue("# Reviewed report");
  await expect(editor).toBeEditable();
  const pane = page.getByTestId("workspace-pane");
  await pane.getByRole("button", { name: "Close", exact: true }).click();
  await expect(pane.getByRole("alertdialog")).toContainText("report.md has unsaved changes");
  await pane.getByRole("button", { name: "Keep editing", exact: true }).click();
  await expect(editor).toHaveValue("# Reviewed report");
  await pane.getByTestId("workspace-pane-list").click();
  await page.getByRole("button", { name: "Close report.md", exact: true }).click();
  await page.getByRole("button", { name: "Keep editing", exact: true }).click();
  await expect(editor).toHaveValue("# Reviewed report");
  if (state === "pending") {
    await page.clock.resume();
    await expect(page.getByText("Draft preserved", { exact: true })).toBeVisible();
    await page.setViewportSize({ width: 1400, height: 900 });
    await expect(editor).toBeEditable();
    await expect(editor).toHaveValue("# Reviewed report");
  }
});

test("an unfinished chat rename survives the dock losing room", async ({ page }) => {
  await chat(page, 1920);
  await page.getByRole("button", { name: "Chat list", exact: true }).click();
  await page.getByRole("button", { name: "Dock the chat list beside the chat" }).click();
  await page.locator("[data-chat-list-column] [data-task-nav]").first().dblclick();
  const rename = page.getByRole("textbox", { name: "Rename chat" });
  await rename.fill("New chat title");
  await page.setViewportSize({ width: 1000, height: 900 });
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  expect(await rename.isVisible()).toBe(true);
  await expect(rename).toHaveValue("New chat title");
  await rename.press("Escape");
  await expect(rename).not.toBeAttached();
});

test("unsent browser text survives Computer losing room to Inspector", async ({ page }) => {
  await page.route("**/api/bots/*/browser", route => route.fulfill({ json: { generation: 1, held: true, owned: true } }));
  await chat(page, 1920);
  await page.getByRole("button", { name: /Pullback bot.s browser/i }).click();
  const input = page.getByLabel("Text for focused browser field");
  await expect(input).toBeVisible();
  await inspect(page);
  await input.fill("Meeting agenda");
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(page.locator("aside:has([data-browser-tab])")).toHaveJSProperty("inert", true);
  await expect(page.getByRole("radio", { name: "Raw" })).toBeVisible();
  await page.getByRole("button", { name: "Close the Inspector" }).click();
  await expect(input).toBeEditable();
  await expect(input).toHaveValue("Meeting agenda");
});

async function startTurn(page: Page) {
  const composer = page.getByRole("textbox", { name: "Message Pullback bot" });
  await composer.fill("Fixture turn");
  await composer.press("ControlOrMeta+Enter");
  await expect.poll(() => fixture.status).toBe("running");
  fixture.frame({ kind: "bot", bot: { ...fixture.bot(fixture.epoch, "Pullback bot", 10), busy: true, turnStartedAt: Date.now() } });
  await expect(page.getByRole("button", { name: "Stop this turn" })).toBeVisible();
}

async function stopTurn(page: Page) {
  await page.getByRole("button", { name: "Stop this turn" }).click();
  await expect.poll(() => fixture.status).toBe("stopped");
  fixture.settle();
}

test("Open files raises a covered refused draft during a turn and asks only on close", async ({ page }) => {
  await reportRoutes(page);
  await chat(page, 1920);
  await startTurn(page);
  const files = page.getByRole("button", { name: /^Open files:/ });
  await files.click();
  const pane = page.getByTestId("workspace-pane");
  await expect(pane).toBeVisible();
  await inspect(page);
  const editor = await editReport(page, true);
  await editor.fill("# Unstored notes");
  await expect(page.getByText(/Draft not preserved: at most/)).toBeVisible();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(pane).toHaveJSProperty("inert", true);
  const pressed = await files.getAttribute("aria-pressed");
  await files.click();
  expect(await editor.isVisible()).toBe(true);
  expect(pressed).toBe("false");
  await expect(files).toHaveAttribute("aria-pressed", "true");
  await expect(editor).toHaveValue("# Unstored notes");
  await expect(pane.getByRole("alertdialog")).not.toBeAttached();
  await inspect(page);
  await expect(pane).toHaveJSProperty("inert", true);
  await files.click();
  await files.click();
  await expect(pane.getByRole("alertdialog")).toContainText("The file on disk stays as it is. You will lose any edits that were not saved as a draft.");
  await pane.getByRole("button", { name: "Keep editing", exact: true }).click();
  await expect(editor).toHaveValue("# Unstored notes");
  await files.click();
  await pane.getByRole("button", { name: "Close anyway" }).click();
  await expect(pane).not.toBeAttached();
  await expect(page.getByRole("radio", { name: "Raw" })).toBeVisible();
  await stopTurn(page);
});

test("Memory and Computer raise the selected panel without closing the others", async ({ page }) => {
  await page.route("**/api/bots/*/browser", route => route.fulfill({ json: { generation: 1, held: true, owned: true } }));
  await memoryRecords(page);
  await chat(page, 1440);
  await startTurn(page);
  await page.getByRole("button", { name: /^Open files:/ }).click();
  const files = page.getByTestId("workspace-pane");
  await expect(files).toBeVisible();
  const browser = page.locator("[data-chat-header-tools]").getByRole("button", { name: /Pullback bot.s browser/i });
  await browser.click();
  const input = page.getByLabel("Text for focused browser field");
  await input.fill("Meeting agenda");
  await inspect(page);
  const pane = await openMemory(page);
  await expect(files).toBeHidden();
  await expect(pane).toHaveJSProperty("inert", false);
  await expect(browser).toHaveAttribute("aria-pressed", "false");
  await browser.click();
  await expect(input).toHaveValue("Meeting agenda");
  await expect(input).toBeVisible();
  await browser.click();
  await expect(pane).toBeVisible();
  await page.locator("[data-chat-header-more]").click();
  await page.locator('[data-header-menu-item="memory"]').click();
  await expect(pane).not.toBeAttached();
  await expect(page.getByRole("radio", { name: "Raw" })).toBeVisible();
  await stopTurn(page);
});

for (const first of ["Browser", "Files"] as const) for (const other of ["Inspector", "rename"] as const) test(`Stop stays reachable beside ${first} and ${other}`, async ({ page }) => {
  if (first === "Files") await reportRoutes(page);
  else await page.route("**/api/bots/*/browser", route => route.fulfill({ json: { generation: 1, held: true, owned: true } }));
  await chat(page, 1920);
  const composer = page.getByRole("textbox", { name: "Message Pullback bot" });
  if (first === "Files" && other === "rename") {
    await page.getByRole("button", { name: "Collapse sidebar" }).click();
    await page.getByRole("button", { name: "Expand sidebar" }).click();
  }
  await composer.fill("Fixture turn");
  await composer.press("ControlOrMeta+Enter");
  await expect.poll(() => fixture.status).toBe("running");
  fixture.frame({ kind: "bot", bot: { ...fixture.bot(fixture.epoch, "Pullback bot", 10), busy: true, turnStartedAt: Date.now() } });
  const stop = page.getByRole("button", { name: "Stop this turn" });
  await expect(stop).toBeVisible();
  await page.getByRole("button", { name: first === "Browser" ? /Pullback bot.s browser/i : /^Open files:/ }).click();
  const panel = first === "Browser" ? page.locator("[data-browser-tab]") : page.getByTestId("workspace-pane");
  await expect(panel).toBeVisible();
  const rename = page.getByRole("textbox", { name: "Rename chat" });
  if (other === "Inspector") await inspect(page);
  else {
    await page.getByRole("button", { name: "Chat list", exact: true }).click();
    await page.getByRole("button", { name: "Dock the chat list beside the chat" }).click();
  }
  const input = first === "Browser" ? page.getByLabel("Text for focused browser field") : await editReport(page, true);
  await input.fill("Meeting agenda");
  if (first === "Files") await expect(page.getByText(/Draft not preserved: at most/)).toBeVisible();
  if (other === "rename") {
    await page.locator("[data-chat-list-column] [data-task-nav]").first().dblclick();
    await rename.fill("New chat title");
  }
  for (const width of [1920, 1440, 1000]) {
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await page.locator("aside[data-native-view-overlay]:not([data-over])").evaluate(sidebar => Promise.all(sidebar.getAnimations().map(anim => anim.finished)));
    expect(await panel.evaluate(node => node.closest("aside")!.inert)).toBe(width !== 1920);
    const onScreen = await stop.isVisible() && await stop.evaluate(button => {
      const box = button.getBoundingClientRect();
      const chat = button.closest('[data-testid="chat-column"]')!.getBoundingClientRect();
      if (box.left < chat.left || box.right > chat.right) return false;
      return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    });
    expect(onScreen).toBe(true);
    await expect(composer).toBeInViewport();
    await composer.click({ trial: true });
    if (other === "rename") {
      await expect(rename).toHaveValue("New chat title");
    } else {
      expect(await page.getByRole("radio", { name: "Raw" }).isVisible()).toBe(true);
    }
  }
  await stop.click();
  await expect.poll(() => fixture.status).toBe("stopped");
  fixture.settle();
  await page.setViewportSize({ width: 1920, height: 900 });
  await expect(input).toHaveValue("Meeting agenda");
  await expect(input).toBeEditable();
});

test("Needs you keeps each correction across Later and Waiting", async ({ page }) => {
  const summary = { subjects: [{ kind: "bot", id: BOT, waiting: 4, everyday: 1, later: 0 }], total: 4, later: 0 };
  const items = ["Monday", "Tuesday", "Friday", "Sunday"].map(day => ({
    id: day, version: 1, text: "Meet " + day, group: day === "Tuesday" ? "everyday" : "one-by-one", rank: day === "Tuesday" ? 2 : 1, reasons: ["shared-space"], origin: "bot-worked-out", at: 1, later: false,
  }));
  await page.route("**/api/memory/status", route => route.fulfill({ json: {
    mode: "active", model: { state: "ready" }, configuration: { excludedThreadIds: [] },
    backlog: { pending: 0, leased: 0, deferred: 0, failed: 0 }, scopes: [],
  } }));
  await page.route("**/api/memory/action", route => {
    const body = route.request().postDataJSON();
    if (body.action === "notes-list") return route.fulfill({ status: 400, json: { error: "INVALID_MEMORY_ARGUMENTS" } });
    if (body.action === "review-edit") return route.fulfill({ status: 400, json: { error: "INVALID_MEMORY_TEXT" } });
    if (body.action === "inspect") {
      const item = items.find(row => row.id === body.id && row.version === body.version);
      return item ? route.fulfill({ json: { record: { ...item, state: "candidate" } } })
        : route.fulfill({ status: 400, json: { error: "MEMORY_NOT_FOUND" } });
    }
    return route.fulfill({ json: { ...summary, summary, items: body.tab === "later" ? [] : items, records: [] } });
  });
  await chat(page, 1440);
  const pane = await openMemory(page);
  const needs = pane.getByTestId("memory-waiting");
  await needs.getByRole("button", { name: "See all 4" }).click();
  const monday = needs.locator('[data-memory-item="Monday"]');
  await monday.getByRole("button", { name: /^Change: / }).click();
  await monday.locator("textarea").fill("Meet at noon");
  await needs.getByRole("tab", { name: "Later 0" }).click();
  await expect(needs).toContainText("Nothing in Later");
  await expect(monday).not.toBeAttached();
  await needs.getByRole("tab", { name: "Waiting 4" }).click();
  await expect(monday).toBeVisible();
  await expect(monday.locator("textarea")).toHaveValue("Meet at noon");
  const tuesday = needs.locator('[data-memory-item="Tuesday"]');
  await tuesday.getByRole("button", { name: /^Change: / }).click();
  await tuesday.locator("textarea").fill("Meet after lunch");
  const keepAll = needs.getByRole("button", { name: "Keep the 1 everyday one" });
  await expect(keepAll).toBeDisabled();
  await tuesday.getByRole("button", { name: "Cancel" }).click();
  await expect(keepAll).toBeEnabled();
  await monday.getByRole("button", { name: "Save and keep" }).click();
  await expect(monday.getByRole("alert")).toHaveText("Write a few words to keep. Not saved. Your words are still here.");
  await expect(monday.locator("textarea")).toHaveValue("Meet at noon");
  await expect(tuesday).toContainText("Meet Tuesday");
});

async function channelDetails(page: Page, roster = [BOT]) {
  await page.route(url => url.pathname === "/api/bots", async route => {
    const data = await (await route.fetch()).json();
    data.groups[0].memberIds = roster;
    data.bots.push({ ...fixture.bot(), id: "editor", name: "Copy editor", threadId: "editor-thread", tasks: [] });
    await route.fulfill({ json: data });
  });
  await chat(page, 1920);
  await page.getByText("Pullback channel", { exact: true }).first().click();
  await page.getByRole("button", { name: "Details for Pullback channel" }).click();
  const details = page.getByRole("complementary", { name: "Pullback channel details" });
  await expect(details).toBeVisible();
  return details;
}

test("channel Details reads Memory on demand and clears a Settings Forget immediately", async ({ page }) => {
  const current = await activeMemory(page, true);
  const details = await channelDetails(page);
  const memory = details.locator('[data-section="memory"]');
  const open = memory.getByRole("button", { name: "Memory", exact: true });
  const eager = current.read() || !await open.isVisible();
  if (await open.isVisible()) await open.click();
  await expect(memory).toContainText("Meet Monday");
  await page.getByRole("button", { name: "App settings", exact: true }).click();
  await page.locator('[data-settings-section="memory"]').click();
  const settings = page.locator('[data-settings-page="memory"]');
  await settings.getByRole("button", { name: "Open memory" }).click();
  await settings.getByRole("button", { name: "Inspect memory" }).click();
  await settings.getByLabel("Confirm forgetting this memory").check();
  await settings.getByRole("button", { name: "Forget memory" }).click();
  await expect(settings.getByText("Nothing is in this list yet.")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(settings).toBeHidden();
  await expect(details).toBeVisible();
  expect(await memory.textContent()).not.toContain("Meet Monday");
  expect(eager).toBe(false);
  await expect(memory).toContainText("Reading…");
  current.release();
  await expect(memory).toContainText("Nothing is remembered");
  current.replace();
  fixture.frame({ kind: "memory.waiting", groupId: "pullback-group", subject: "room", waiting: 1, total: 1 });
  await expect(memory).toContainText("Meet Friday");
  await memory.getByRole("button", { name: "Edit" }).click();
  const draft = memory.getByLabel("Edit what is remembered");
  await draft.fill("Meet Friday in Rome");
  current.forget();
  fixture.frame({ kind: "forget.stamp", stamp: "another-window" });
  await expect(memory).toContainText("Nothing is remembered");
  await expect(memory).not.toContainText("Meet Friday");
  await expect(draft).not.toBeAttached();
});

test("Save members keeps channel Details and its typed memory correction open", async ({ page }) => {
  await activeMemory(page, true);
  const roster = [BOT];
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await page.route("**/api/groups/pullback-group", async route => {
    roster.splice(0, roster.length, ...route.request().postDataJSON().memberIds);
    await pending;
    return route.fulfill({ json: { group: { id: "pullback-group", memberIds: roster } } });
  });
  const details = await channelDetails(page, roster);
  const members = details.locator('[data-section="members"]');
  await members.getByRole("button", { name: "Add a bot" }).click();
  await members.getByText("Copy editor", { exact: true }).click();
  const memory = details.locator('[data-section="memory"]');
  const open = memory.getByRole("button", { name: "Memory", exact: true });
  if (await open.isVisible()) await open.click();
  await memory.getByRole("button", { name: "Edit" }).click();
  const edit = memory.getByLabel("Edit what is remembered");
  await edit.fill("Meet at noon");
  await members.getByRole("button", { name: "Save members" }).click();
  await expect.poll(() => roster).toEqual([BOT, "editor"]);
  expect(await details.isVisible()).toBe(true);
  const saved = members.getByText("Saved", { exact: true });
  await expect(saved).not.toBeAttached();
  release();
  await expect(saved).toBeVisible();
  await expect(edit).toHaveValue("Meet at noon");
  await members.getByText("Copy editor", { exact: true }).click();
  await members.getByRole("button", { name: "Save members" }).click();
  await expect.poll(() => roster).toEqual([BOT]);
  await expect(saved).toBeVisible();
  await expect(edit).toHaveValue("Meet at noon");
  await expect(edit).toBeEditable();
});

for (const moved of [false, true]) test(`channel draft survives ${moved ? "falling off page one" : "another window correcting the same memory"}`, async ({ page }) => {
  const other = await page.context().newPage();
  const records = Array.from({ length: 51 }, (_, index) => ({
    id: `meeting-${index + 1}`, version: 1, scopeId: "team", state: "active", kind: "fact", validFrom: 1, validTo: null,
    text: index === 49 ? "Monday in Paris" : `Meeting ${index + 1}`,
  }));
  for (const window of [page, other]) {
    await activeMemory(window, true);
    await window.route("**/api/memory/action", route => {
      const body = route.request().postDataJSON();
      const index = records.findIndex(row => row.id === body.id);
      if (body.action === "list") return route.fulfill({ json: body.cursor ? { records: records.slice(50) } : { records: records.slice(0, 50), nextCursor: "more" } });
      if (body.action === "inspect") return route.fulfill({ json: { record: records[index], evidence: [], lineage: [] } });
      if (body.action !== "correct") return route.fallback();
      const row = records[index];
      if (row.version !== body.version) return route.fulfill({ status: 400, json: { error: "This memory changed. Refresh and try again." } });
      records.splice(index, 1);
      records.unshift({ ...row, version: row.version + 1, text: body.text });
      fixture.frame({ kind: "memory.waiting" });
      return route.fulfill({ json: { record: records[0] } });
    });
  }
  const memory = (await channelDetails(page)).locator('[data-section="memory"]');
  await memory.getByRole("button", { name: "Memory", exact: true }).click();
  await memory.getByText("Monday in Paris").locator("..").getByRole("button", { name: "Edit" }).click();
  const draft = memory.getByLabel("Edit what is remembered");
  await draft.fill("Monday in Rome");

  await chat(other, 1440);
  await other.getByRole("button", { name: "App settings", exact: true }).click();
  await other.locator('[data-settings-section="memory"]').click();
  const settings = other.locator('[data-settings-page="memory"]');
  await settings.getByRole("button", { name: "Open memory" }).click();
  if (moved) await settings.getByRole("button", { name: "Next page" }).click();
  await settings.getByText(moved ? "Meeting 51" : "Monday in Paris", { exact: true }).locator("..").getByRole("button", { name: "Inspect memory" }).click();
  await settings.getByLabel("Correction text").fill("Friday in Paris");
  await settings.getByRole("button", { name: "Save correction" }).click();
  await expect(settings.getByText("Friday in Paris", { exact: true }).first()).toBeVisible();
  await other.close();
  // Meeting 49 is still on the refreshed first page, Meeting 51 has moved to the front or stayed off it.
  await expect(memory.getByText("Meeting 49", { exact: true })).toBeVisible();
  if (moved) await expect(memory).toContainText("Friday in Paris");
  expect(await draft.allTextContents()).toEqual(["Monday in Rome"]);
  const write = page.waitForRequest(request => request.url().endsWith("/api/memory/action") && request.postDataJSON().action === "correct");
  await memory.getByRole("button", { name: "Save", exact: true }).click();
  expect((await write).postDataJSON()).toMatchObject({ id: "meeting-50", version: 1, text: "Monday in Rome" });
  if (moved) {
    await expect(memory).toContainText("Changed. That is what it remembers now.");
    await expect(draft).not.toBeAttached();
  } else {
    await expect(memory.getByRole("alert")).toHaveText("This changed elsewhere, so it was reloaded. Try again.");
    await expect(draft).toHaveValue("Monday in Rome");
    await expect(memory).toContainText("Friday in Paris");
    expect(records[0].text).toBe("Friday in Paris");
  }
});

for (const change of ["reorder", "conflict", "kept elsewhere", "forget"]) test(`Needs you draft after ${change}`, async ({ page }) => {
  const item = { id: "proposal", version: 1, text: "Monday in Paris", group: "one-by-one", rank: 1, reasons: ["shared-space"], origin: "bot-worked-out", at: 1, later: false };
  const summary = { subjects: [{ kind: "bot", id: BOT, waiting: 4, everyday: 0, later: 0 }], total: 4, later: 0 };
  const rest = ["Tuesday", "Wednesday", "Thursday"].map(id => ({ ...item, id, text: id }));
  let items = [item, ...rest];
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  await activeMemory(page);
  await page.route("**/api/memory/action", async route => {
    const body = route.request().postDataJSON();
    if (body.action === "notes-list") return route.fulfill({ status: 400, json: { error: "INVALID_MEMORY_ARGUMENTS" } });
    if (body.action === "review-edit") return route.fulfill({ status: 409, json: { error: "MEMORY_VERSION_CONFLICT" } });
    if (body.action === "inspect") {
      const record = change === "forget" ? { ...item, state: "deleted", text: "" }
        : body.version === 1 ? { ...item, state: "superseded" } : { ...item, state: "active", version: 2, text: "Friday in Paris" };
      return route.fulfill({ json: { record } });
    }
    if (body.action === "waiting-list" && !items.length) await pending;
    return route.fulfill({ json: { ...summary, summary, items, records: [] } });
  });
  await chat(page, 1440);
  const pane = await openMemory(page);
  const needs = pane.getByTestId("memory-waiting");
  await needs.getByRole("button", { name: "See all 4" }).click();
  await needs.getByRole("button", { name: /^Change: / }).first().click();
  const draft = needs.locator("textarea");
  await draft.fill("Monday in Rome");
  if (change === "forget") {
    items = [];
    fixture.frame({ kind: "forget.stamp", stamp: "proposal-removed" });
    await expect(needs.getByText("Loading", { exact: true })).toBeVisible();
    expect(await draft.allTextContents()).not.toContain("Monday in Rome");
    release();
    await expect(needs.getByText("Loading", { exact: true })).not.toBeAttached();
    await expect(draft).not.toBeAttached();
    await expect(needs).not.toContainText("Monday in Paris");
    return;
  }
  items = change === "kept elsewhere" ? rest : change === "reorder" ? [...rest, item] : [{ ...item, version: 2, text: "Friday in Paris" }, ...rest];
  fixture.frame({ kind: "memory.waiting" });
  await expect(needs).toContainText("Thursday");
  if (change === "reorder") await expect(needs.locator("[data-memory-item]").last()).toHaveAttribute("data-memory-item", item.id);
  else await expect(needs.locator('[data-memory-item="proposal"]')).toContainText("Friday in Paris");
  expect(await draft.allTextContents()).toEqual(["Monday in Rome"]);
  if (change === "reorder") return;
  await draft.fill("Monday in Rome at noon");
  const write = page.waitForRequest(request => request.url().endsWith("/api/memory/action") && request.postDataJSON().action === "review-edit");
  await needs.getByRole("button", { name: "Save and keep" }).click();
  expect((await write).postDataJSON()).toMatchObject({ id: item.id, version: 1, text: "Monday in Rome at noon" });
  await expect(pane).toContainText("This changed while you were looking. Here is the latest.");
  await expect(draft).toHaveValue("Monday in Rome at noon");
  await expect(needs).toContainText("Friday in Paris");
});

test("Only a confirmed Forget clears an Inspect draft when a record is missing or blank", async ({ page }) => {
  const memory = await activeMemory(page);
  await chat(page, 1440);
  const pane = await openMemory(page);
  await pane.getByRole("button", { name: "Open as a full page" }).click();
  await pane.getByRole("button", { name: /^Meet Monday/ }).click();
  await pane.getByRole("button", { name: "Change", exact: true }).click();
  const draft = pane.getByRole("textbox", { name: "Change what Pullback bot keeps" });
  await draft.fill("Monday in Rome");
  memory.forget();
  let inspected = false;
  page.on("response", response => {
    if (!response.url().endsWith("/api/memory/action")) return;
    const body = response.request().postDataJSON();
    if (body.action === "inspect" && body.id === "schedule" && body.version === 1) inspected = true;
  });
  for (const change of ["missing", "blank", "forgotten"]) {
    await page.route("**/api/memory/action", route => {
      if (route.request().postDataJSON().action !== "inspect") return route.fallback();
      if (change === "missing") return route.fulfill({ status: 400, json: { error: "MEMORY_NOT_FOUND" } });
      const record = { id: "schedule", version: 1, scopeId: "team", text: "", state: "active", kind: "fact", validFrom: 1, validTo: null };
      return route.fulfill({ json: { record, evidence: [], lineage: [], forgotten: change === "forgotten" } });
    });
    inspected = false;
    fixture.frame({ kind: "memory.waiting" });
    await expect.poll(() => inspected).toBe(true);
    await expect(pane.getByText("Pullback bot hasn't kept anything yet")).toBeVisible();
    if (change === "forgotten") await expect(draft).not.toBeAttached();
    else {
      await expect(draft).toHaveValue("Monday in Rome");
      await expect(pane).not.toContainText(/Meet Monday|Monday morning/);
    }
  }
});

test("A waiting count leaves an unrelated inspection open", async ({ page }) => {
  await activeMemory(page);
  await chat(page, 1440);
  const pane = await openMemory(page);
  await pane.getByRole("button", { name: /^Meet Monday/ }).click();
  await expect(pane.getByText("Original schedule", { exact: false })).toBeVisible();
  await expect(pane.getByText("Monday morning")).toBeVisible();
  const summary = page.waitForResponse(r => r.url().endsWith("/api/memory/action") && r.request().postDataJSON().action === "waiting-summary");
  fixture.frame({ kind: "memory.waiting", botId: BOT, subject: "bot", waiting: 1, total: 1 });
  await summary;
  expect(await pane.getByText("Monday morning").isVisible()).toBe(true);
});
