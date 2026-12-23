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
  const group = (await api("POST", "/api/projects", { clientId: `p11-${++made}`, purpose, mode: "bots", members: [botId], leadBotId: botId })).group as { id: string };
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
