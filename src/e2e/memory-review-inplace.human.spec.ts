// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// P11 (1.0.26 owner report 12-09): Needs you said a project "would like to remember 1 thing", Review went nowhere the owner
// could reach, and the line never went away. The real app over a real verification server, driven by the owner's clicks:
// Review opens the proposals in the card; Drop takes one away; Keep takes the kept words and their waiting twins away; and a
// line a 1.0.25 home left beside words it had already kept is gone after the upgrade's start.
// Synthetic fixture text only; loopback server, no network or credentials.
import { test, expect, type Page } from "./page-error-guard";
import { createServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "./scoped-tailwind";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

type Fixture = { info: { url: string; dataDir: string }; close(): Promise<void>; restart(): Promise<void> };
let fixture: Fixture, vite: ViteDevServer, origin: string, headers: Record<string, string>, botId: string, made = 0;

const secret = async () => ({ "x-murage-surface": "desktop", "x-murage-surface-secret": ((await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json()) as { secret: string }).secret });
const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  if (response.status >= 300) throw Error(`${method} ${path}: ${response.status} ${await response.text()}`);
  return (await response.json()) as any;
};
const withDb = <T>(read: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(join(fixture.info.dataDir, "messages.db"));
  try { db.exec("PRAGMA busy_timeout=5000"); return read(db); } finally { db.close(); }
};
const state = (id: string) => withDb(db => (db.prepare("SELECT state FROM memory_records WHERE id=? AND version=1").get(id) as { state: string }).state);

/** A project and its room scope: where its proposals wait. */
async function project(purpose: string) {
  const group = (await api("POST", "/api/projects", { clientId: `p11-${++made}`, purpose, mode: "bots", members: [botId], leadBotId: botId })).group as { id: string; name: string; threadId: string };
  const scope = withDb(db => {
    const found = db.prepare("SELECT id FROM memory_scopes WHERE kind='room' AND owner_key=?").get(group.id) as { id: string } | undefined;
    if (found) return found.id;
    const id = randomUUID();
    db.prepare("INSERT INTO memory_scopes VALUES(?,'room',?,'[]',0)").run(id, group.id);
    return id;
  });
  return { group, scope };
}
/** What a bot's memory save leaves in that place (or, with "active", words the owner already kept there). */
const propose = (scope: string, text: string, recordState = "candidate") => withDb(db => {
  const id = randomUUID(), at = Date.now() + ++made;
  db.prepare("INSERT INTO memory_records VALUES(?,1,?,'fact',?,'assistant-inference',?,0,?,NULL,NULL,?)").run(id, scope, text, recordState, at, at);
  return id;
});

test.beforeAll(async () => {
  const { launchVerificationServer } = await import(new URL("../../scripts/control-murage.ts", import.meta.url).href);
  fixture = await launchVerificationServer(process.env);
  try {
    const root = fileURLToPath(new URL("../../", import.meta.url));
    vite = await createServer({ configFile: false, root, envFile: false, cacheDir: join(fixture.info.dataDir, "p11-vite-cache"), resolve: { alias: { "@": join(root, "src") } }, plugins: [react(), tailwindcss()], server: { host: "127.0.0.1", watch: null, hmr: false, proxy: { "/api": { target: fixture.info.url } } } });
    await vite.listen(0);
    const address = vite.httpServer!.address();
    if (!address || typeof address === "string") throw Error("No fixture port");
    origin = `http://127.0.0.1:${address.port}`;
    headers = await secret();
    const instance = (await api("GET", "/api/instances")).instances.find((engine: any) => engine.instanceId === "verification");
    botId = (await api("POST", "/api/bots", { name: "Sable", modelSelection: { instanceId: "verification", model: instance.models.options[0]?.id || instance.models.default } })).bot.id;
    await api("GET", "/api/memory/status");
  } catch (error) { await vite?.close(); await fixture.close(); throw error; }
});
test.afterAll(async () => { try { await vite?.close(); } finally { await fixture?.close(); } });

/** The owner opens Needs you and finds the project's card. */
async function needsYou(page: Page) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.addInitScript(() => { localStorage.setItem("murage-email-gate", "skipped"); localStorage.setItem("help.seen.chat.level-chip", "1"); localStorage.setItem("murage-flux-invite-dismissed", "1"); });
  await page.goto(origin);
  const rail = page.getByRole("complementary", { name: "Bots and navigation" });
  await expect(rail).toBeAttached({ timeout: 60_000 });
  await rail.locator(`[data-door="needs-you"]`).first().click();
  await expect(page.getByRole("main", { name: "Needs you", exact: true })).toBeVisible({ timeout: 30_000 });
}
const card = (page: Page, groupId: string) => page.locator(`[data-memory-card="room:${groupId}"]`);
const item = (page: Page, groupId: string, words: string) => card(page, groupId).locator("[data-memory-item]").filter({ hasText: words });

test.describe.configure({ timeout: 180_000 });

test("W-E2E-DROP: Review opens the proposals in the card and Drop takes that one away", async ({ page }) => {
  const { group, scope } = await project("Garden plan");
  const dropped = propose(scope, "The tomatoes go in the south bed");
  const other = propose(scope, "Water the seedlings every second day");
  await needsYou(page);
  await expect(card(page, group.id)).toContainText("would like to remember 2 things", { timeout: 30_000 });
  await card(page, group.id).getByRole("button", { name: "Review", exact: true }).click();
  // the proposal is answerable where it is shown: the owner stays on Needs you
  await expect(item(page, group.id, "The tomatoes go in the south bed")).toBeVisible({ timeout: 15_000 });
  await expect(page.getByRole("main", { name: "Needs you", exact: true })).toBeVisible();
  await item(page, group.id, "The tomatoes go in the south bed").getByRole("button", { name: "Drop", exact: true }).click();
  await expect(item(page, group.id, "The tomatoes go in the south bed")).toHaveCount(0, { timeout: 15_000 });
  // the row leaves the card at once; the server's answer follows
  await expect.poll(() => [state(dropped), state(other)], { timeout: 15_000 }).toEqual(["superseded", "candidate"]);
  // a fresh read of Needs you says 1 thing
  await needsYou(page);
  await expect(card(page, group.id)).toContainText("would like to remember 1 thing", { timeout: 30_000 });
});

test("W-E2E-DROP-TWICE: a double click on Drop takes that one proposal away, shows no error and drops nothing else", async ({ page }) => {
  const { group, scope } = await project("Roof repair");
  const dropped = propose(scope, "The roofer comes on Tuesday morning");
  const next = propose(scope, "The gutter needs a new bracket");
  const last = propose(scope, "Keep the ladder in the shed");
  await needsYou(page);
  await expect(card(page, group.id)).toContainText("would like to remember 3 things", { timeout: 30_000 });
  await card(page, group.id).getByRole("button", { name: "Review", exact: true }).click();
  await expect(item(page, group.id, "The roofer comes on Tuesday morning")).toBeVisible({ timeout: 15_000 });
  // every answer the page gets to a Drop it sent
  const answers: number[] = [];
  page.on("response", response => { if (response.url().endsWith("/api/memory/action") && /"review-drop"/.test(response.request().postData() ?? "")) answers.push(response.status()); });
  await item(page, group.id, "The roofer comes on Tuesday morning").getByRole("button", { name: "Drop", exact: true }).dblclick();
  await expect(page.getByText("Dropped. It won't be remembered.")).toBeVisible({ timeout: 15_000 });
  await expect.poll(() => [state(dropped), state(next), state(last)], { timeout: 15_000 }).toEqual(["superseded", "candidate", "candidate"]);
  // the second press is a no-op: the card still offers the two others, and no answer of the server turns into an error toast
  await expect(item(page, group.id, "The gutter needs a new bracket")).toBeVisible();
  await expect(item(page, group.id, "Keep the ladder in the shed")).toBeVisible();
  await page.waitForTimeout(1_000);
  expect([state(dropped), state(next), state(last)]).toEqual(["superseded", "candidate", "candidate"]);
  await expect(page.getByText("Dropped. It won't be remembered.")).toBeVisible();
  expect(answers.length > 0 && answers.every(status => status < 300), `Drop answers ${JSON.stringify(answers)}`).toBe(true);
});

test("W-E2E-KEEP: Keep in the card clears the kept words, with the bot's second save of them, from the open card and the line", async ({ page }) => {
  const { group, scope } = await project("Kitchen move");
  const kept = propose(scope, "The new fridge arrives on Thursday");
  const twin = propose(scope, "The new fridge arrives on Thursday");
  // a different proposal keeps the card open after the Keep
  propose(scope, "The old oven goes to the recycling yard");
  const control = await project("Bike repair");
  propose(control.scope, "The chain needs oil before the trip");
  await needsYou(page);
  await expect(card(page, group.id)).toContainText("would like to remember 3 things", { timeout: 30_000 });
  await card(page, group.id).getByRole("button", { name: "Review", exact: true }).click();
  await expect(item(page, group.id, "The new fridge arrives on Thursday").first()).toBeVisible({ timeout: 15_000 });
  await item(page, group.id, "The new fridge arrives on Thursday").first().getByRole("button", { name: "Keep", exact: true }).click();
  await expect.poll(() => [state(kept), state(twin)].sort().join(","), { timeout: 15_000 }).toBe("active,superseded");
  // the open card shows neither copy of the kept words any more; the other proposal is still there to answer
  await expect(item(page, group.id, "The new fridge arrives on Thursday")).toHaveCount(0, { timeout: 15_000 });
  await expect(item(page, group.id, "The old oven goes to the recycling yard")).toBeVisible();
  await needsYou(page);
  await expect(card(page, control.group.id)).toContainText("would like to remember 1 thing", { timeout: 30_000 });
  await expect(card(page, group.id)).toContainText("would like to remember 1 thing", { timeout: 30_000 });
});

test("W-E2E-UPGRADE: a line a 1.0.25 home left beside words it already kept is gone after the start", async ({ page }) => {
  const { group, scope } = await project("Book club");
  // what 1.0.25 left on disk: the words kept, and the bot's second proposal of them still waiting
  propose(scope, "We meet on the last Sunday of the month", "active");
  const orphan = propose(scope, "We meet on the last Sunday of the month");
  const control = await project("Choir");
  const stays = propose(control.scope, "Rehearsal moves to the church hall");
  await needsYou(page);
  await expect(card(page, group.id)).toContainText("would like to remember 1 thing", { timeout: 30_000 });
  await fixture.restart();
  headers = await secret();
  await expect.poll(() => state(orphan), { timeout: 60_000 }).toBe("superseded");
  await needsYou(page);
  await expect(card(page, control.group.id)).toContainText("would like to remember 1 thing", { timeout: 30_000 });
  await expect(card(page, group.id)).toHaveCount(0);
  expect(state(stays)).toBe("candidate");
});

for (const screen of ["Files", "Settings", "Forget", "Next page", "Reload"]) test(`Inspect draft after another desktop writes • ${screen}`, async ({ page }) => {
  const action = (body: object) => api("POST", "/api/memory/action", body);
  await action({ action: "list", botId });
  const scope = withDb(db => String(db.prepare("SELECT id FROM memory_scopes WHERE kind='bot' AND owner_key=?").get(botId)!.id));
  if (screen === "Next page") for (let n = 0; n < 50; n++) propose(scope, `Travel note ${n}`, "active");
  const id = propose(scope, "Monday in Paris", "active");
  await page.addInitScript(() => localStorage.setItem("murage.settings.mode", "advanced"));
  await needsYou(page);
  if (screen === "Settings") {
    await page.getByRole("button", { name: "App settings", exact: true }).click();
    await page.locator('[data-settings-section="memory"]').click();
    await page.getByRole("button", { name: "Open memory" }).click();
  } else {
    await page.getByRole("complementary", { name: "Bots and navigation" }).getByText("Sable", { exact: true }).first().click();
    await page.getByRole("button", { name: /^Open files:/ }).click();
    await page.getByTestId("workspace-pane").locator("header").getByRole("button", { name: "More", exact: true }).click();
    await page.getByRole("menuitem", { name: "Memory", exact: true }).click();
    const pane = page.getByTestId("memory-pane");
    await pane.getByRole("button", { name: "Open as a full page" }).click();
    if (screen === "Next page") {
      await pane.getByTestId("memory-filter").click();
      await pane.getByRole("menuitemradio", { name: "Recent", exact: true }).click();
    }
  }
  const settings = screen === "Settings";
  const surface = page.getByTestId(settings ? "memory-settings" : "memory-pane");
  const row = settings ? page.locator(`[data-memory-id="${id}"]`) : surface.locator(`[data-memory-row^="${id}:"]`);
  await expect(row).toBeVisible();
  if (settings) await row.getByRole("button", { name: "Inspect memory" }).click();
  else {
    await row.click();
    await surface.getByRole("button", { name: "Change", exact: true }).click();
  }
  const draft = settings ? page.getByLabel("Correction text") : surface.locator('[data-memory-detail-id] textarea, textarea[aria-label="Change what Sable keeps"]');
  const saveButton = settings ? page.getByRole("button", { name: "Save correction" }) : surface.getByRole("button", { name: "Save", exact: true });
  const reload = async () => {
    await surface.getByTestId("memory-panel-more").click();
    const read = page.waitForResponse(r => {
      if (!r.url().endsWith("/api/memory/action")) return false;
      const body = r.request().postDataJSON();
      return body.action === "list" && body.pinnedFirst && (screen === "Forget" || body.cursor);
    });
    await surface.getByRole("menuitem", { name: "Reload", exact: true }).click();
    const response = await read;
    expect(response.ok()).toBe(true);
    const { records } = await response.json();
    if (screen === "Forget") expect(records).toEqual([]);
    else expect(records).toContainEqual(expect.objectContaining({ id, text: "Friday in Paris", version: 2 }));
  };
  await draft.fill("Monday in Rome");
  if (screen === "Next page") {
    await page.getByRole("button", { name: "Next page" }).click();
    await expect(row).not.toBeAttached();
    expect(await draft.allTextContents()).toEqual(["Monday in Rome"]);
    await saveButton.click();
    await expect(row).toContainText("Monday in Rome");
    await expect(draft).not.toBeAttached();
    return;
  }
  if (screen === "Forget") {
    await action({ action: "forget", kind: "record", id, revision: 1 });
    await expect(row).not.toBeAttached();
    await expect(surface.getByText("Sable hasn't kept anything yet")).toBeVisible();
    await expect(draft).not.toBeAttached();
    await reload();
    await expect(draft).not.toBeAttached();
    return;
  }
  if (screen === "Reload") {
    await page.route("**/api/memory/action", route => route.request().postDataJSON().action === "inspect"
      ? route.fulfill({ status: 503, json: { error: "Unavailable" } }) : route.continue());
    await action({ action: "correct", id, version: 1, text: "Friday in Paris" });
    const error = surface.getByText("That did not go through. Nothing was changed.");
    await expect(error).toBeVisible();
    expect(await draft.allTextContents()).toEqual(["Monday in Rome"]);
    await expect(page.getByTestId("memory-record-text")).not.toBeAttached();
    await page.unroute("**/api/memory/action");
    await reload();
    await expect(row).toContainText("Friday in Paris");
    await expect(draft).toHaveValue("Monday in Rome");
    await expect(error).not.toBeAttached();
    await expect(saveButton).toBeEnabled();
    expect((await action({ action: "inspect", id, version: 2 })).record).toMatchObject({ text: "Friday in Paris", state: "active" });
    return;
  }
  await action({ action: "correct", id, version: 1, text: "Friday in Paris" });
  await expect(row).toContainText("Friday in Paris");
  await expect(draft).toHaveValue("Monday in Rome");
  await draft.fill("Monday in Rome at noon");
  const save = page.waitForRequest(r => r.url().endsWith("/api/memory/action") && r.postDataJSON().action === "correct");
  await saveButton.click();
  expect((await save).postDataJSON()).toMatchObject({ id, version: 1, text: "Monday in Rome at noon" });
  await expect(page.getByText("This changed while you were looking. Here is the latest.")).toBeVisible();
  await expect(draft).toHaveValue("Monday in Rome at noon");
  if (settings) await expect(page.getByTestId("memory-record-text")).toHaveText("Friday in Paris");
  else await expect(surface.locator("[data-memory-detail-id]")).toContainText("Friday in Paris");
  expect((await action({ action: "inspect", id, version: 2 })).record).toMatchObject({ text: "Friday in Paris", state: "active" });
  await action({ action: "forget", kind: "record", id, revision: 2 });
  await expect(row).not.toBeAttached();
  await expect(draft).not.toBeAttached();
  await expect(surface).not.toContainText("Friday in Paris");
});

test("Needs you keeps a draft on the first twin when another desktop keeps the second", async ({ page }) => {
  const { group, scope } = await project("Travel plans");
  const first = propose(scope, "Meet on Monday");
  const second = propose(scope, "Meet on Monday");
  propose(scope, "Pack the maps");
  await needsYou(page);
  const review = card(page, group.id);
  await review.getByRole("button", { name: "Review", exact: true }).click();
  const edited = review.locator(`[data-memory-item="${first}"]`);
  await edited.getByRole("button", { name: "Edit", exact: true }).click();
  await edited.locator("textarea").fill("Monday in Rome");
  await api("POST", "/api/memory/action", { action: "review-keep", actionId: randomUUID(), id: second, version: 1 });
  expect([state(first), state(second)]).toEqual(["superseded", "active"]);
  expect((await api("POST", "/api/memory/action", { action: "inspect", id: first, version: 1 })).record).toMatchObject({ state: "superseded", text: "" });
  await expect(review.locator(`[data-memory-item="${second}"]`)).not.toBeAttached();
  await expect(item(page, group.id, "Pack the maps")).toBeVisible();
  // The missing twin returns after its own inspection, separately from the waiting list.
  await expect(edited).toBeVisible();
  expect(await edited.locator("textarea").allTextContents()).toEqual(["Monday in Rome"]);
  await edited.getByRole("button", { name: "Cancel" }).click();
  await expect(edited).not.toBeAttached();
});

test("Save keeps an offscreen exclusion when a proposal arrives", async ({ page }) => {
  const { group, scope } = await project("Private plans");
  for (let n = 0; n < 12; n++) await project(`Garden bed ${n}`);
  const id = propose(scope, "Order the seeds");
  await api("POST", "/api/memory/action", { action: "review-later", actionId: randomUUID(), id, version: 1 });
  await page.addInitScript(() => localStorage.setItem("murage.settings.mode", "advanced"));
  await needsYou(page);
  await page.getByRole("button", { name: "App settings", exact: true }).click();
  await page.locator('[data-settings-section="memory"]').click();
  await page.getByRole("button", { name: "Open memory" }).click();
  await page.setViewportSize({ width: 1280, height: 480 });
  const exclusions = page.getByRole("group", { name: "Exclude conversations from capture" });
  const first = exclusions.getByRole("checkbox", { name: `Channel: ${group.name}`, exact: true });
  await first.check({ timeout: 10000 });
  const last = exclusions.getByRole("checkbox", { name: /Garden bed/ }).last();
  await last.scrollIntoViewIfNeeded();
  await expect(first).not.toBeInViewport();
  // The fixture uses a separate database handle. A second desktop moving a proposal wakes the server’s waiting monitor.
  propose(scope, "Plant rosemary in spring");
  await api("POST", "/api/memory/action", { action: "review-back", id });
  const waiting = page.getByTestId("memory-needs-you").filter({ hasText: "Plant rosemary in spring" });
  await expect(waiting.getByTestId("memory-needs-you-count")).toHaveText("2 waiting for you");
  await last.check();
  await page.getByRole("button", { name: "Save memory settings" }).click();
  await expect(page.getByText("Memory settings saved.", { exact: true })).toBeVisible();
  expect((await api("GET", "/api/memory/status")).configuration.excludedThreadIds).toContain(group.threadId);
});
