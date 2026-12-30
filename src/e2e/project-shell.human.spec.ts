// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
import { test, expect, type Page } from "./page-error-guard";
import { createServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "./scoped-tailwind";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { openProjectMain } from "./fixtures.ts";
import type { ProjectRead } from "../lib/project-client";

let fixture: VerificationServer, vite: ViteDevServer, origin: string;
let ids: { group: string; thread: string; bot: string; pair: string };
const ROOM = "U1 project fixture";
const require = createRequire(import.meta.url);
const axeSource = readFileSync(require.resolve("axe-core/axe.min.js"), "utf8");

test.beforeAll(async () => {
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    const {Store}=await import(${JSON.stringify(new URL("../../server/store.ts", import.meta.url).href)});
    const {writeFileSync}=await import('node:fs');const {join}=await import('node:path');
    const store=new Store(()=>({instanceId:'verification',model:'sonnet'}));
    const bot=store.createBot({name:'Finch fixture'},{seedMessages:false});
    store.patchBot(bot.id,{computer:'off',browser:false,composio:false});
    const group=store.createGroup(${JSON.stringify(ROOM)},[bot.id],false,undefined,{completed:true});
    store.patchGroup(group.id,{channelProject:{goal:'Launch a very long project with a title that must fit on a phone',status:'active',startedAt:1,updatedAt:1}});
    const pair=store.createGroup('U1 pair fixture',[bot.id],true,undefined,{completed:true});
    store.appendMessage(group.threadId,{role:'bot',kind:'text',text:'The result needs another attempt.',actorKind:'murage',requestId:'request-old',murage:{kind:'failure'}});
    store.appendMessage(group.threadId,{role:'bot',kind:'text',text:'Project limit',actorKind:'murage',murage:{kind:'budget',state:'open',budgetId:'budget',otherFolders:0}});
    store.appendMessage(group.threadId,{role:'bot',kind:'activity',tool:{name:'Messaged Finch',ok:true},comm:{groupId:pair.id,withBotId:bot.id,withName:bot.name,withColor:'orange'}});
    writeFileSync(join(process.env.MURAGE_DATA_DIR,'u1-ids.json'),JSON.stringify({group:group.id,thread:group.threadId,bot:bot.id,pair:pair.id}));
  ` });
  ids = JSON.parse(readFileSync(join(fixture.info.dataDir, "u1-ids.json"), "utf8"));
  const root = fileURLToPath(new URL("../../", import.meta.url));
  vite = await createServer({ configFile: false, root, envFile: false, cacheDir: join(fixture.info.dataDir, "vite-cache"), resolve: { alias: { "@": join(root, "src") } }, plugins: [react(), tailwindcss()], server: { host: "127.0.0.1", port: 0, watch: null, hmr: false, proxy: { "/api": { target: fixture.info.url } } } });
  await vite.listen(0); const address = vite.httpServer!.address();
  if (!address || typeof address === "string") throw Error("No fixture UI port");
  origin = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => { try { await vite?.close(); } finally { await fixture?.close(); } });

async function open(page: Page, width: number, options: { flags?: boolean; missing?: boolean; readOnly?: boolean; closed?: boolean; changed?: boolean; missingBoard?: boolean; limited?: boolean; workSettings?: boolean } = {}) {
  const errors: string[] = [], calls: Array<{ path: string; body: unknown }> = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("https://**/*", (route) => route.abort());
  await page.addInitScript(() => { localStorage.setItem("murage-email-gate", "skipped"); localStorage.setItem("help.seen.chat.level-chip", "1"); });
  await page.setViewportSize({ width, height: 900 });
  const project: ProjectRead = {
    lifecycle: options.closed ? "closed" : "open",
    settings: { groupId: ids.group, mode: "ongoing", leadBotId: ids.bot, parts: { board: true }, runState: "running", closedAt: options.closed ? 1 : null, endedAt: null, revision: 1 },
    brief: { version: 1, summary: "Launch" }, goal: { id: "goal", title: "Launch a very long project with a title that must fit on a phone", state: "working", revision: 1 },
    budgets: [{ id: "budget", state: options.limited ? "paused" : "ok", revision: 1, active: true, period: "day", periodStart: 1, workMs: options.limited ? 3600000 : 600000, maxWorkMinutes: 60 }],
    strip: { line: "Finch answering · Dax queued", needsYou: 2, usage: { workMs: 600000, input: 120, output: 80, tokensReported: true, charge: null } },
    sinceYouLeft: { messages: 2, cards: 1, decisions: 2 }, revision: 1,
  };
  if(options.workSettings){
    project.settings.workRoots=[{path:"/fixture/work",label:"Work"}];project.settings.workProfile="ask";project.settings.effectiveProfiles={[ids.bot]:"engine"};
    project.budgets[0]!.maxTokens=3000000;
    await page.addInitScript(()=>Object.defineProperty(window,"muragebox",{value:{pickFolder:async()=>"/fixture/second"},configurable:true}));
  }
  await page.route("**/api/config", async (route) => {
    const response = await route.fetch(); const config = await response.json();
    await route.fulfill({ response, json: { ...config, features: { ...config.features, showToolCalls: false, ...(options.flags === false ? { projectsLead: false, projectsBoard: false, projectsAutonomy: false, roomsQueue: false } : { projectsLead: true, projectsAutonomy: true, roomsQueue: true, projectsBoard: true }) } } });
  });
  await page.route("**/api/bots?*", async (route) => {
    const response = await route.fetch(); const data = await response.json();
    for (const group of data.groups ?? []) {
      if (group.id === ids.pair && options.readOnly) group.readOnlyReason = "This is a channel person's delegated conversation. Start an owner room to send a message.";
      if (group.id === ids.group) group.tasks = [
        ...["Another task", "Design notes", "Launch notes"].map((title, index) => ({ threadId: `unread-${index}`, title, createdAt: Date.now(), unreadCount: 1 })),
        { threadId: "working-task", title: "Work in progress", createdAt: 3, projectStatus: "working" },
        ...group.tasks.map((task: object) => ({ ...task, projectStatus: "waiting" })),
      ];
    }
    await route.fulfill({ response, json: data });
  });
  let columnsRevision = 7;
  let columns = [{ id: "custom", state: "doing", title: "Check the result", position: 5 }];
  let conflict = !!options.changed;
  await page.route(`**/api/groups/${ids.group}/**`, async (route) => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (!/\/(project|requests|usage|board)(\/|$)/.test(path)) return route.continue();
    calls.push({ path, body: request.postDataJSON() });
    if (options.missing) return route.fulfill({ status: 404, json: { error: "no such route" } });
    if (path.includes("/board") && options.missingBoard) return route.fulfill({ status: 404, json: { error: "no such route" } });
    if (path.endsWith("/board")) return route.fulfill({ json: { lifecycle: project.lifecycle, columns, columnsRevision, cards: [{ id: "card-one", columnId: "custom", title: "Check the result", state: "doing", revision: 1 }] } });
    if (path.endsWith("/board/columns")) {
      if (conflict) {
        conflict = false;
        columnsRevision++;
        columns[0]!.title = "Someone else's change";
        return route.fulfill({ status: 409, json: { error: "changed" } });
      }
      columns = request.postDataJSON().columns;
      return route.fulfill({ json: { columns, columnsRevision: ++columnsRevision } });
    }
    if(path.endsWith("/project/budget")){const body=request.postDataJSON();Object.assign(project.budgets[0]!,body,{revision:project.budgets[0]!.revision+1,state:"ok"});return route.fulfill({json:{budget:project.budgets[0]}});}
    if (path.endsWith("/project/sources")) return route.fulfill({ json: { sources: project.settings.workRoots?.map(({ path }, i) => ({ id: path, kind: "folder", path, name: path.split("/").pop(), savesHere: i === 0 })) ?? [] } });
    if(path.endsWith("/project/work-roots")){project.settings.workRoots=request.postDataJSON().roots;project.settings.revision++;return route.fulfill({json:{settings:project.settings}});}
    if(path.endsWith("/project/work-profile")){project.settings.workProfile=request.postDataJSON().workProfile;project.settings.revision++;return route.fulfill({json:{settings:project.settings}});}
    if (path.endsWith("/project")) return route.fulfill({ json: project });
    if (path.endsWith("/viewed")) return route.fulfill({ json: { ok: true } });
    if (path.endsWith("/usage")) return route.fulfill({ json: { lifecycle: project.lifecycle, totals: project.strip.usage, byBot: [], notReported: [], budgets: project.budgets } });
    if (path.endsWith("/requests")) return route.fulfill({ json: { lifecycle: project.lifecycle, requests: [
      { id: "owner-wait", verb: "owner_send", state: "waiting_owner", fromKind: "owner", toBotId: null, refusalLine: null, createdAt: 1, workItemId: null, outcomeNote: null },
      { id: "ask-queued", verb: "ask", state: "queued", fromKind: "bot", toBotId: ids.bot, refusalLine: null, createdAt: 2, workItemId: null, outcomeNote: null },
    ] } });
    if (/control\/(pause|resume|stop)$/.test(path)) {
      project.settings.runState = path.endsWith("resume") ? "running" : "paused";
      return route.fulfill({ json: path.endsWith("stop") ? { stopped: { requests: 1, turns: 1 } } : { settings: project.settings, goal: project.goal } });
    }
    if (path.endsWith("/retry")) return route.fulfill({ json: { request: { id: "request-new", state: "queued" } } });
    return route.fulfill({ status: 404, json: { error: "no such route" } });
  });
  await page.goto(origin);
  await openProjectMain(page, ROOM);
  if (width < 768) {
    await expect(page.getByRole("button", { name: "Open bot list", exact: true })).toHaveAttribute("aria-expanded", "false");
    const drawer = page.getByRole("complementary", { name: "Bots and navigation", includeHidden: true });
    await expect(drawer).toHaveAttribute("inert", "");
    await expect.poll(async () => {
      const bounds = await drawer.boundingBox();
      return bounds ? bounds.x + bounds.width : Infinity;
    }).toBeLessThanOrEqual(0);
  }
  await expect(page.getByTestId("chat-scroll")).toBeVisible();
  return { errors, calls, project };
}

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });
const header = (page: Page) => page.locator('header[aria-label="Project"]');
const dialog = (page: Page) => page.getByRole("dialog", { name: "Project settings", exact: true });
async function advanced(page: Page) {
  const opener = header(page).getByRole("button", { name: /^(Project settings|Thread menu)$/ }).first();
  const folded = await opener.getAttribute("aria-label") === "Thread menu";
  await opener.click();
  if (folded) await page.getByRole("menuitem", { name: "Project settings", exact: true }).click();
  await button(page, "Advanced").click();
  return dialog(page);
}

for (const skin of ["light", "dark"] as const) for (const width of [390, 820, 1440]) test(`project header, controls and phone menu at ${width} in ${skin}`, async ({ page }, info) => {
  await page.addInitScript(value => localStorage.setItem("murage-skin", value), skin);
  const { errors, calls } = await open(page, width);
  await expect(header(page)).toBeVisible();
  const toggle = page.getByRole("button", { name: /^Project threads/ });
  await expect(toggle).toHaveAccessibleName("Project threads Main · Waiting for you");
  await expect(toggle).toContainText("Waiting for you");
  expect((await toggle.boundingBox())!.height).toBeLessThanOrEqual(48);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: info.outputPath(`project-${width}.png`) });
  await toggle.focus(); await page.keyboard.press("Enter");
  const threads = page.getByRole("dialog", { name: "Project threads" });
  await expect(threads.getByRole("button", { name: /Main.*Waiting for you/ })).toBeVisible();
  await expect(threads.getByRole("button", { name: /Work in progress.*Working/ })).toBeVisible();
  await expect(threads.getByText("Handed work to Finch fixture", { exact: true })).toBeVisible();
  await expect(threads.getByText("Queued", { exact: true }).last()).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(toggle).toBeFocused();
  const menu = button(page, "Thread menu");
  await menu.click();
  await expect(page.getByRole("menuitem").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeFocused();
  const settings = await advanced(page);
  await button(page, "Pause").click();
  await expect(settings.getByRole("status")).toContainText("Paused.");
  await button(page, "Resume").click();
  await expect(settings.getByRole("status")).toHaveText("Resumed");
  await button(page, "Stop all").click();
  expect(calls.filter((call) => call.path.endsWith("/stop"))).toHaveLength(0);
  await button(page, "Stop all work").click();
  await expect.poll(() => calls.filter((call) => call.path.endsWith("/stop")).length).toBe(1);
  await expect(button(page, "Stop all")).toBeFocused();
  await page.addScriptTag({ content: axeSource });
  const violations = await page.evaluate(async () => {
    const result = await (window as unknown as { axe: { run: (context: unknown) => Promise<{ violations: Array<{ id: string; impact: string; nodes: Array<{ target: string[]; failureSummary?: string }> }> }> } }).axe.run({ include: ['header[aria-label="Project"]', '[role="dialog"][aria-label="Project settings"]'] });
    return result.violations.filter((entry) => entry.impact === "critical" || entry.impact === "serious").map(({ id, nodes }) => ({ id, nodes: nodes.map(({ target, failureSummary }) => ({ target, summary: failureSummary })) }));
  });
  expect(violations).toEqual([]);
  await page.screenshot({ path: info.outputPath(`project-expanded-${width}.png`) });
  await button(page, "Board").click();
  await expect(settings.getByRole("region", { name: "Board columns" })).toBeVisible();
  await page.screenshot({ path: info.outputPath(`project-board-${width}.png`) });
  if (width === 390) {
    await button(page, "Memory").click();
    await expect(settings.getByLabel("Search memory")).toBeVisible();
  }
  await button(page, "Close settings").click();
  await expect(page.getByTestId("chat-scroll")).toBeVisible();
  // Main is where the owner now steers the lead.
  const composer = page.getByRole("textbox", { name: `Message ${ROOM}`, exact: true });
  const messages = `**/api/groups/${ids.group}/messages`;
  const writes: unknown[] = [];
  await page.route(messages, route => {
    writes.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true } });
  });

  await composer.fill("Check the result first");
  await composer.press("ControlOrMeta+Enter");
  await expect.poll(() => writes).toMatchObject([{ threadId: ids.thread, text: "Check the result first" }]);
  expect(errors).toEqual([]);
});

test("Murage failure line, task count and CA1 link work with tool calls hidden", async ({ page }) => {
  const { calls, errors } = await open(page, 390);
  const rows = page.getByTestId("murage-row");
  const row = rows.filter({ hasText: "The result needs another attempt." });
  await expect(row.getByText("Murage", { exact: true })).toBeVisible();
  await expect(rows.locator('[data-testid="room-speaker"]')).toHaveCount(0);
  // Failure lines have no server offers for Retry or Reassign (project decisions 43701 and 43718).
  await expect(row.getByText("The result needs another attempt.", { exact: true })).toBeVisible();
  await expect(row.getByRole("button")).toHaveCount(0);
  expect(calls.filter((call) => call.path.endsWith("/retry"))).toHaveLength(0);
  await button(page, "Open bot list").click();
  await expect(page.getByRole("button", { name: "Another task Unread", exact: true })).toBeVisible();
  await expect(page.locator('[data-sb-chat][data-mark="unread"]')).toHaveCount(3);
  const project = page.locator('[data-sb-kind="project"]').filter({ hasText: ROOM });
  await project.click();
  await expect(project.locator('[data-sidebar-mark="waiting"]')).toHaveText("2");
  await page.keyboard.press("Escape");
  await page.getByTitle("Open the conversation with Finch fixture").click();
  await expect(page.getByRole("main").getByRole("heading", { name: "U1 pair fixture", exact: true })).toBeVisible();
  expect(errors).toEqual([]);
});

test("C6 refuses composition before typing from a projected read-only reason", async ({ page }) => {
  await open(page, 390, { readOnly: true });
  await page.getByTitle("Open the conversation with Finch fixture").click();
  await expect(page.getByText("This is a channel person's delegated conversation. Start an owner room to send a message.", { exact: true })).toBeVisible();
  await expect(page.getByRole("main").locator('[contenteditable="true"],textarea')).toHaveCount(0);
});

test("missing routes preserve chat without a retry loop", async ({ page }) => {
  const { calls, errors } = await open(page, 820, { missing: true });
  await expect.poll(() => calls.filter(call => call.path.endsWith("/project")).length).toBeGreaterThan(0);
  await expect(button(page, "Stop all")).toHaveCount(0);
  await expect(page.getByRole("alert")).toHaveCount(0);
  const before = calls.length;
  await page.waitForTimeout(800);
  expect(calls.length).toBe(before);
  expect(errors).toEqual([]);
});

test("closed projects display their reason and disable controls", async ({ page }) => {
  await open(page, 820, { closed: true });
  await expect(page.getByRole("status").filter({ hasText: "This project is closed." })).toBeVisible();
  const settings = await advanced(page);
  await expect(settings.getByRole("switch")).toBeDisabled();
  await expect(settings.getByRole("combobox")).toBeDisabled();
  await expect(button(page, "Pause")).toBeDisabled();
  await expect(button(page, "Stop all")).toBeDisabled();
  await expect(button(page, "Board")).toHaveCount(0);
});


test("feature-off servers keep the existing chat and never call project routes", async ({ page }) => {
  const { calls, errors } = await open(page, 820, { flags: false });
  await expect(page.getByRole("button", { name: /^Project threads/ })).toHaveCount(0);
  await expect(button(page, "Board")).toHaveCount(0);
  expect(calls).toEqual([]);
  expect(errors).toEqual([]);
});

// Board edits now operate on columns. The server refuses card reassignment (project-routes.ts).
for (const width of [390, 820, 1440]) test(`board controls refetch a changed revision at ${width}`, async ({ page }) => {
  const { calls, errors } = await open(page, width, { changed: true, limited: true });
  await expect(page.getByRole("alert")).toHaveText("This project reached its time limit");
  await expect(button(page, "Change limit")).toBeVisible();
  const settings = await advanced(page);
  await button(page, "Board").click();
  const board = settings.getByRole("region", { name: "Board columns" });
  await expect(board.getByText("Check the result")).toBeVisible();
  const edit = button(page, "Edit columns");
  await edit.click();
  const editor = page.getByRole("dialog", { name: "Edit columns" });
  const title = editor.getByLabel(/Column title/);
  const save = button(page, "Save columns");
  await title.focus();
  await page.keyboard.press("Tab");
  await expect(button(page, "Delete Check the result")).toBeFocused();
  await title.fill("Check carefully");
  const reads = () => calls.filter(call => call.path.endsWith("/board"));
  const writes = () => calls.filter(call => call.path.endsWith("/board/columns")).map(call => call.body);
  expect(reads()).toHaveLength(1);
  await save.click();
  await expect(editor.getByRole("alert")).toHaveText("The columns changed. Your edit was not saved; try again.");
  await expect(title).toHaveValue("Check carefully");
  await expect(save).toBeDisabled();
  await expect.poll(() => reads().length).toBe(2);
  await button(page, "Cancel").click();
  await expect(edit).toBeFocused();
  await edit.click();
  await expect(title).toHaveValue("Someone else's change");
  await title.fill("Check carefully");
  await save.click();
  await expect(board.getByText("Check carefully")).toBeVisible();
  await edit.click();
  await button(page, "Delete Check carefully").click();
  await expect(editor).toContainText("1 card");
  await button(page, "Delete column").click();
  await save.click();
  await expect(board.getByText("Check carefully")).toHaveCount(0);
  const columns = [{ id: "custom", state: "doing", title: "Check carefully", position: 5 }];
  expect(writes()).toEqual([{ expectedRevision: 7, columns }, { expectedRevision: 8, columns }, { expectedRevision: 9, columns: [] }]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(errors).toEqual([]);
});

test("missing board routes disable board actions with a reason", async ({ page }) => {
  const { calls } = await open(page, 390, { missingBoard: true });
  const settings = await advanced(page);
  await button(page, "Board").click();
  await expect(settings.getByRole("alert")).toHaveText("Project details are not available yet");
  await expect(button(page, "Edit columns")).toHaveCount(0);
  await expect(button(page, "Save columns")).toHaveCount(0);
  expect(calls.filter(call => call.path.endsWith("/board"))).toHaveLength(1);
});

for (const width of [390, 820, 1440]) test(`lane B settings at ${width}`, async ({ page }, info) => {
  const { errors, calls } = await open(page, width, { workSettings: true });
  await button(page, "Change limit").click();
  const settings = dialog(page);
  const minutes = settings.getByLabel("Work minutes", { exact: true });
  await minutes.fill("240");
  await page.keyboard.press("Tab");
  await expect(settings.getByLabel("Tokens", { exact: true })).toBeFocused();
  await button(page, "Save").click();
  await expect.poll(() => calls.filter(call => call.path.endsWith("/budget")).map(call => call.body)).toEqual([
    { budgetId: "budget", periodStart: 1, expectedRevision: 1, maxWorkMinutes: 240, maxTokens: 3000000 },
  ]);
  await expect(minutes).toHaveValue("240");
  await button(page, "Advanced").click();
  const approvals = settings.getByRole("switch", { name: "Ask before every change" });
  await expect(approvals).toBeChecked();
  await approvals.click();
  await expect.poll(() => calls.filter(call => call.path.endsWith("/work-profile")).map(call => call.body)).toEqual([
    { expectedRevision: 1, workProfile: "auto-in-roots" },
  ]);
  await expect(approvals).not.toBeChecked();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.addScriptTag({ content: axeSource });
  const serious = await page.evaluate(async () => {
    const result = await (window as any).axe.run('[role="dialog"][aria-label="Project settings"]');
    return result.violations.filter((entry: any) => ["critical", "serious"].includes(entry.impact));
  });
  expect(serious).toEqual([]);
  await settings.screenshot({ path: info.outputPath(`lane-b-${width}.png`) });
  await button(page, "General").click();
  await button(page, "Manage in Context").click();
  const sources = page.getByRole("region", { name: "Sources" });
  await sources.getByRole("button", { name: /Add$/ }).click();
  await sources.getByRole("menuitem", { name: /Use original folder/ }).click();
  const folder = sources.getByText("/fixture/second", { exact: true });
  await expect(folder).toBeVisible();
  await sources.getByRole("button", { name: "Remove source" }).click();
  await expect(folder).toHaveCount(0);
  expect(calls.filter(call => call.path.endsWith("/work-roots"))).toHaveLength(2);
  expect(errors).toEqual([]);
});
