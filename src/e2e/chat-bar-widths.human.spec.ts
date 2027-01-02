// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The chat bar, the message box and Review in the whole app (1.0.28), on a chat 320, 375, 480 and 800 px wide. The server is
// the isolated verification fixture with a fake engine that holds its reply open; the page is the real app. Every claim is
// read from rendered boxes and from what a press reaches, never from source text.
//
//   Stop       on screen, whole, on top and pressable while a reply runs, on Automatic, with a follow-up waiting, and while
//              a routine proposal, an approval or a question waits; it answers none of them and the proposal is still there
//   Chat list  the open list, its search and a half-typed name survive a window dragged across the phone width
//   Focus      closing the bot's settings after that drag lands on "...", never nowhere; over the whole width they keep the
//              keyboard inside and Escape closes them
//   Review     of two requests that read alike each opens its own, with its own command before the answer
//   Usage      the breakdown is text on the page
import { test, expect, type Locator, type Page } from "./page-error-guard";
import { createServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "./scoped-tailwind";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { withTurnSecrets } from "../../server/testing/fixture-dump.ts";
import { fixtureOwnerShellSource } from "../../server/testing/owner-shell-fixture.ts";
import { openSidebar, SEND_KEY } from "./fixtures.ts";

const BOT = "Widths fixture", TASK = "Running thread", IDLE = "Quiet thread";
const TODAY_COMMAND = "mkdir ./draft-notes";
const DELETE_COMMAND = ["rm", "-rf", "~/Documents"].join(" ");
const PERMISSION_INPUT = "permission-input.json";
/** The chat's width, and the window that gives it: below 768 the window is the phone form, above it the bot list takes the rest. */
const COLUMNS = [
  { chat: 320, window: 800 }, { chat: 480, window: 960 }, { chat: 800, window: 1280 },
  { chat: 320, window: 320 }, { chat: 375, window: 375 }, { chat: 480, window: 480 },
] as const;
const SKINS = ["dark", "light"] as const;

let fixture: VerificationServer, vite: ViteDevServer, origin: string, headers: Record<string, string> = {}, botId: string;

const api = async (method: string, path: string, body?: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  const result = await response.json();
  expect(response.ok, `${method} ${path}: ${response.status} ${JSON.stringify(result)}`).toBe(true);
  return result as any;
};

async function startWorkspace() {
  headers = {};
  fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
    ${fixtureOwnerShellSource}
    const fs = await import("node:fs"), path = await import("node:path");
    const file = path.join(process.env.MURAGE_DATA_DIR, "config.json");
    const config = JSON.parse(fs.readFileSync(file, "utf8"));
    (config.instances.verification.environment ??= {}).FAKE_CLAUDE_PERM_INPUT_FILE = path.join(process.env.MURAGE_DATA_DIR, ${JSON.stringify(PERMISSION_INPUT)});
    config.instances.codex = { driver: "codex", config: { cli: path.resolve("server/testing/fake-codex-app-server.ts") },
      environment: { FAKE_CODEX_MODE: "limit-text", FAKE_CODEX_LIMIT_TEXT: "You've hit your usage limit. Try again in 2 hours." } };
    fs.mkdirSync(path.join(process.env.HOME, ".fuigo"), { recursive: true });
    fs.writeFileSync(path.join(process.env.HOME, ".fuigo", "auth.json"), "{}");
    config.instances.writer = { driver: "fuigoAgent", config: { cli: path.resolve("server/testing/fake-acp-cli.ts"), fullAuto: false },
      environment: { PATH: path.dirname(process.execPath), FAKE_ACP_BUSY_SCRIPT: path.join(process.env.MURAGE_DATA_DIR, "writer.json"),
        FAKE_ACP_MODELS: "fixture", FAKE_ACP_MCP_READY: "1", FAKE_ACP_MCP_LIST: "all:ready", FAKE_ACP_MCP_CONNECT: "1" } };
    fs.writeFileSync(file, JSON.stringify(config));
  ` });
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": (await api("GET", "/api/desktop-secret")).secret };
  const model = (await api("GET", "/api/instances")).instances.find((entry: any) => entry.instanceId === "verification").models.options[0].id;
  botId = (await api("POST", "/api/bots", { name: BOT, modelSelection: { instanceId: "verification", model } })).bot.id;
  await api("PATCH", `/api/bots/${botId}`, { computer: "off", browser: false, composio: false, autoApprove: true });
  for (const title of [IDLE, TASK]) await api("POST", `/api/bots/${botId}/tasks`, { title });
  const root = fileURLToPath(new URL("../../", import.meta.url));
  vite = await createServer({ configFile: false, root, envFile: false, cacheDir: join(fixture.info.dataDir, "vite-cache"), resolve: { alias: { "@": join(root, "src") } }, plugins: [react(), tailwindcss()], server: { host: "127.0.0.1", port: 0, watch: null, hmr: false, proxy: { "/api": { target: fixture.info.url } } } });
  await vite.listen(0);
  const address = vite.httpServer!.address();
  if (!address || typeof address === "string") throw Error("No fixture UI port");
  origin = `http://127.0.0.1:${address.port}`;
}
async function closeWorkspace() {
  try { await vite?.close(); } finally { await fixture?.close(); }
}
test.beforeAll(startWorkspace);
test.afterAll(closeWorkspace);

const shot = async (page: Page, name: string) => {
  const dir = process.env.CHAT_BAR_SHOTS_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  await page.evaluate(() => Promise.all(document.getAnimations().filter((one) => one.effect?.getComputedTiming().iterations !== Infinity).map((one) => one.finished.catch(() => undefined))));
  await page.screenshot({ path: join(dir, `${name}.png`) });
};
const setSkin = (page: Page, skin: string) => page.evaluate((value) => document.documentElement.setAttribute("data-skin", value), skin);
const bar = (page: Page) => page.locator("[data-chat-header]");
const list = (page: Page) => page.locator("[data-chat-list-menu]");
const stopButton = (page: Page) => page.getByRole("button", { name: "Stop this turn", exact: true });

async function open(page: Page) {
  await page.addInitScript(() => {
    // The run has no network; the app's offline line would stand over the chat in every picture.
    Object.defineProperty(navigator, "onLine", { configurable: true, get: () => true });
    localStorage.setItem("murage-email-gate", "skipped"); localStorage.setItem("help.seen.chat.level-chip", "1"); localStorage.setItem("murage.sidebarWidth", "480");
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto(origin);
}
async function openBot(page: Page, name: string) {
  await open(page);
  const sidebar = await openSidebar(page);
  // The list folds the oldest of many bots: every test here adds some.
  const wanted = sidebar.getByText(name, { exact: true }).first(), more = sidebar.getByRole("button", { name: /^Show \d+ more bots?(,|$)/ });
  await expect(wanted.or(more).first()).toBeVisible();
  if (!(await wanted.isVisible())) await more.click();
  await wanted.click();
  const invitation = page.getByRole("complementary", { name: "Let your bots pick the right model", exact: true });
  if (await invitation.count()) await invitation.getByRole("button", { name: "Not now", exact: true }).last().click();
}
async function openChat(page: Page, title: string) {
  await openBot(page, BOT);
  const picker = page.getByRole("button", { name: "Chat list", exact: true });
  if (!(await picker.innerText()).includes(title)) {
    await picker.click();
    await list(page).getByRole("button", { name: new RegExp(`^${title}`) }).click();
  }
  await expect(picker).toContainText(title);
  // The list lingers a moment after a pick.
  await expect(list(page)).toHaveCount(0);
}
/** The window that gives this chat width, with the bot list opened out where the window folds it. */
async function setColumn(page: Page, column: (typeof COLUMNS)[number]) {
  await page.setViewportSize({ width: column.window, height: 800 });
  if (column.window >= 768) await openSidebar(page);
  await expect.poll(async () => Math.round((await page.getByTestId("chat-column").boundingBox())!.width), { message: `a chat ${column.chat} px wide in a ${column.window} px window` }).toBe(column.chat);
}
/** Whole, inside the window and the chat, and what a finger or a pointer on its middle would press. */
async function expectReachable(button: Locator, where: string, least = 32) {
  await expect(button, where).toBeVisible();
  const seen = await button.evaluate((node) => {
    const box = node.getBoundingClientRect(), hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
    let left = 0, top = 0, right = innerWidth, bottom = innerHeight;
    for (let up = node.parentElement; up; up = up.parentElement) {
      if (getComputedStyle(up).overflow === "visible") continue;
      const clip = up.getBoundingClientRect();
      left = Math.max(left, clip.left); top = Math.max(top, clip.top); right = Math.min(right, clip.right); bottom = Math.min(bottom, clip.bottom);
    }
    return { cut: Math.max(left - box.left, top - box.top, box.right - right, box.bottom - bottom), pressed: hit !== null && node.contains(hit), width: box.width };
  });
  expect(seen.cut, `${where}: ${seen.cut.toFixed(1)} px cut off`).toBeLessThanOrEqual(0.5);
  expect(seen.width, where).toBeGreaterThanOrEqual(least);
  expect(seen.pressed, `${where}: something else lies on top`).toBe(true);
}

test("Stop is on screen and pressable at every chat width while a reply runs, on Automatic, with a follow-up waiting", async ({ page }) => {
  await openChat(page, TASK);
  const box = page.getByRole("textbox", { name: `Message ${BOT}`, exact: true });
  await box.fill("__fixture_hold_authority__ hold this reply");
  await box.press(SEND_KEY);
  await expect.poll(() => existsSync(fixture.fixtureDumpPath) && readFileSync(fixture.fixtureDumpPath, "utf8").includes("hold this reply"), { timeout: 20_000 }).toBe(true);
  await expect(stopButton(page)).toBeVisible();
  // The fake engine would take a follow-up into the running reply; the server's answer for one that waits is the 202 below.
  await page.route(`**/api/bots/${botId}/messages`, (route) => route.request().method() === "POST"
    ? route.fulfill({ status: 202, json: { ok: true, queued: true, queueId: "follow-up", threadId: route.request().postDataJSON().threadId } }) : route.continue());
  await box.fill("and then the follow-up");
  await box.press(SEND_KEY);
  await expect(page.getByRole("button", { name: "Inject queued message now", exact: true })).toBeVisible();
  // A draft in the box adds the last button of the row.
  await box.fill("one more thought");
  for (const column of COLUMNS) {
    await setColumn(page, column);
    const where = `chat ${column.chat}, window ${column.window}`;
    if (column.window >= 768) await expect(page.locator("[data-composer-controls]")).toContainText("Auto");
    await expectReachable(stopButton(page), `${where}: Stop`);
    await expectReachable(page.getByRole("button", { name: "Inject queued message now", exact: true }), `${where}: inject`);
    for (const button of await page.locator("[data-composer-controls] button:visible").all()) await expectReachable(button, `${where}: ${await button.getAttribute("aria-label")}`);
    expect(await page.locator("[data-composer-pill]").evaluate((node) => node.scrollWidth - node.clientWidth), `${where}: the message box runs over`).toBeLessThanOrEqual(0);
    for (const skin of SKINS) { await setSkin(page, skin); await shot(page, `stop-chat${column.chat}-window${column.window}-${skin}`); }
  }
  await setColumn(page, COLUMNS[0]);
  await stopButton(page).focus();
  await expect(stopButton(page)).toBeFocused();
  const interrupted = page.waitForResponse((response) => response.url().endsWith(`/api/bots/${botId}/interrupt`));
  await stopButton(page).click();
  expect((await interrupted).status()).toBe(200);
});

/** Who asks: a bot in its own chat, or in a room. */
type Asker = { id: string; threadId: string; room?: string };
/** A bot of its own per card, so no other running reply stands in the way. */
const newBot = async (name: string, patch: object = {}) => {
  const model = (await api("GET", "/api/instances")).instances.find((entry: any) => entry.instanceId === "verification").models.options[0].id;
  const bot = (await api("POST", "/api/bots", { name, modelSelection: { instanceId: "verification", model } })).bot;
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, autoReview: "off", autoApprove: false, fullAccess: false, ...patch });
  return bot as { id: string; threadId: string };
};
const say = (bot: Asker, text: string) => api("POST", bot.room ? `/api/groups/${bot.room}/messages` : `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text });
/** The bot's own turn, held open by the fake engine, with the token its tools speak with. */
async function heldTurn(bot: Asker, words: string): Promise<Record<string, string>> {
  const text = `${words} (${bot.id})`;
  await say(bot, `__fixture_hold_authority__ ${text}`);
  let token: string | undefined;
  await expect.poll(() => {
    try {
      const dump = withTurnSecrets(JSON.parse(readFileSync(fixture.fixtureDumpPath, "utf8")));
      if (JSON.stringify(dump.prompt).includes(text)) token = dump.mcpConfig.mcpServers.agents?.env?.MURAGE_COMMS_TOKEN;
    } catch { /* not written yet */ }
    return Boolean(token);
  }, { timeout: 30_000 }).toBe(true);
  return { authorization: `Bearer ${token}`, "content-type": "application/json" };
}
const asBot = async (auth: Record<string, string>, path: string, body: unknown) => {
  const response = await fetch(`${fixture.info.url}${path}`, { method: "POST", headers: auth, body: JSON.stringify(body) });
  expect(response.status, await response.clone().text()).toBe(201);
};
const cards = async (threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages as any[]).filter((message) => message.card?.requestHandle).map((message) => message.card);

/** What Stop leaves on the card: a routine proposal stays open for the owner, a card its turn waited on closes unanswered. */
const CARDS = [
  { card: "routine proposal", after: undefined, press: 375, shown: (page: Page) => page.locator("[data-approval-queue]").getByRole("button", { name: "Confirm", exact: true }),
    ask: async (bot: Asker) => asBot(await heldTurn(bot, "plan my Mondays"), "/api/internal/routine-requests", { fromBotId: bot.id, fromThreadId: bot.threadId, action: "create",
      routine: { name: "Monday summary", instructions: "Summarize the week ahead.", schedule: { type: "weekly", time: "09:00", weekdays: ["monday"] } } }) },
  { card: "approval", after: "Cancelled", press: 800, shown: (page: Page) => page.locator("[data-approval-queue] [data-approval-primary]"),
    ask: async (bot: Asker, command = DELETE_COMMAND, words = "Remove the scratch folder") => {
      writeFileSync(join(fixture.info.dataDir, PERMISSION_INPUT), JSON.stringify({ command }));
      await say(bot, `${words} __fixture_permission_tool__`);
      // Sending starts a turn. Let its permission request arrive before starting another.
      await expect.poll(async () => (await cards(bot.threadId)).length).toBe(1);
    } },
  { card: "question", after: "expired", press: 320, shown: (page: Page) => page.getByText("Which channel should the summary go to?", { exact: true }).first(),
    ask: async (bot: Asker) => asBot(await heldTurn(bot, "where should it go"), "/api/internal/ask-user", { questions: [{ question: "Which channel should the summary go to?", options: [{ label: "Email" }, { label: "Slack" }], multiSelect: false }] }) },
] as const;

// Until the board or the row's details load, the pop-up is still the only card with the actions.
async function holdTodayChunk(page: Page, chunk: string) {
  const ready = Promise.withResolvers<void>();
  await page.route(`**/${chunk}.tsx*`, async route => { await ready.promise; await route.continue(); });
  return ready.resolve;
}

// The two twelve-approval boards and the width matrix together exceed the workspace's 100-bot limit.
test.describe(() => {
  test.afterAll(async () => {
    await closeWorkspace();
    await startWorkspace();
  });

test("Today lists a waiting question once, keeps it through refresh and opens the one-tap chat card", async ({ page }) => {
  const bot = await newBot("Draft Partner"), question = "Which subject line should the January newsletter use?";
  const options = ["New year, new shelves", "Fresh for January", "What is new at Harbor Pine"];
  await asBot(await heldTurn(bot, "write the newsletter"), "/api/internal/ask-user", { questions: [{ question, multiSelect: false, options: options.map(label => ({ label })) }] });
  await open(page);
  const sidebar = await openSidebar(page);
  await sidebar.locator('[data-door="routines"]').first().click();
  const popup = page.locator('[data-answer-card="ask"]:not([data-quiet])');
  await expect(popup).toContainText(question);
  const pictures = async (view: string) => {
    for (const [width, height] of [[1440, 920], [390, 844]]) {
      await page.setViewportSize({ width, height });
      if (view === "popup") {
        await expectReachable(popup.getByRole("dialog"), "whole question");
        for (const label of options) await expectReachable(popup.getByRole("button", { name: label }), label);
        await expectReachable(popup.getByRole("textbox"), "typed answer");
      }
      for (const skin of SKINS) { await setSkin(page, skin); await shot(page, `question-${view}-${width}-${skin}`); }
    }
    await page.setViewportSize({ width: 1440, height: 920 });
  };
  await pictures("popup");
  await sidebar.locator('[data-door="today"]').first().click();
  const row = page.locator('[data-today-line][data-line="question"]');
  await expect(row).toContainText(question);
  const checking = "Checking what needs you.";
  await pictures("today");
  expect.soft(await page.locator('[data-answer-card="ask"]').isVisible(), "no duplicate question on Today").toBe(false);

  await page.route("**/api/inbox?**", route => route.abort());
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(sidebar.locator("[data-sidebar-needs-you]")).toHaveAttribute("aria-label", /may be out of date/);
  await expect(row).toContainText(question);
  await pictures("refresh");
  expect.soft(await page.locator(".t-head").innerText(), "known question in Today header").not.toContain(checking);
  expect.soft(await page.locator("[data-needs]").innerText(), "known question in Needs you").not.toContain(checking);
  expect.soft(await page.locator("[data-needs]").innerText(), "old rows are marked").toContain("may be out of date");
  await page.unroute("**/api/inbox?**");
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(sidebar.locator("[data-sidebar-needs-you]")).not.toHaveAttribute("aria-label", /out of date/);
  await row.click();
  await page.getByRole("button", { name: "Open request", exact: true }).click();

  const card = page.locator('[data-mid] [data-question-state="open"]');
  await expect(card).toContainText(question);
  await pictures("chat");
  const extra = await card.evaluate(node => {
    const style = getComputedStyle(node);
    return node.getBoundingClientRect().bottom - node.querySelector('[role="radiogroup"]')!.getBoundingClientRect().bottom
      - parseFloat(style.paddingBottom) - parseFloat(style.borderBottomWidth);
  });
  expect.soft(extra, "nothing below the one-tap choices").toBe(0);
  const sent = page.waitForResponse(response => response.url().endsWith(`/api/threads/${bot.threadId}/respond`));
  await card.getByRole("radio", { name: /Fresh for January/ }).click();
  expect((await sent).ok()).toBe(true);
  await expect(page.locator('[data-mid] [data-question-state="answered"]')).toContainText("Answered");
  await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
});

// Today can keep a different card selected while its inline approvals load. Start each queue with its own first request.
for (const n of [1, 3, 12]) test(`Today shows approval details once, including a full list behind more, and Next stays inside the other page's card (${n})`, async ({ page }) => {
  const bots: Asker[] = [];
  await open(page);
  const sidebar = await openSidebar(page);
  await sidebar.locator('[data-door="routines"]').first().click();
  const popup = page.locator('[data-answer-card="ask"]');
  const rows = page.locator('li[data-today-row]');
  while (bots.length < n) {
    const bot = await newBot(`Project ${bots.length + 1}`);
    bots.push(bot);
    await CARDS[1].ask(bot, TODAY_COMMAND, "Create the draft-notes folder");
    if (bots.length === 1) await expect(popup).toContainText("Project 1 wants to create a folder");
  }
  await expect(popup).toContainText("wants to create a folder");
  if (n > 1) await expect(popup).toContainText(`1 of ${n}`);
  if (n === 12) {
    await expectReachable(popup.locator(".ac-next"), "Routines Next");
    expect.soft(await popup.getByRole("dialog").locator(".ac-next").count(), "Next inside the dialog").toBe(1);
    await shot(page, "approval-routines");
  }
  await sidebar.locator('[data-door="today"]').first().click();
  await expect(rows).toHaveCount(Math.min(3, n));
  await expect(rows.locator('[data-needs-quick]')).toHaveCount(Math.min(3, n) * 2);
  if (n === 12) await expect(page.getByText("and 9 more", { exact: true })).toBeVisible();
  for (const [width, height] of [[1440, 900], [1100, 760]]) {
    await page.setViewportSize({ width, height });
    for (const skin of SKINS) { await setSkin(page, skin); await shot(page, `approvals-${n}-${width}x${height}-${skin}`); }
    expect.soft(await popup.isVisible(), `duplicate with ${n} approvals`).toBe(false);
    const split = await rows.locator(".lk-row-meta").evaluateAll(nodes => nodes.some(el => {
      const text = el.firstChild;
      const time = text?.textContent?.match(/\d+:\d+\s[AP]M/);
      if (!text || !time || time.index === undefined) return false;
      const range = document.createRange();
      range.setStart(text, time.index);
      range.setEnd(text, time.index + time[0].length);
      return range.getClientRects().length > 1;
    }));
    expect.soft(split, "the time fits on one line").toBe(false);
  }
  const first = rows.first();
  await expect(first.locator("[data-today-line]"), "specific approval").toContainText("Project 1 wants to create a folder");
  expect.soft(await first.innerText(), "approval warning").toContain("you approve each action");
  const show = first.getByText("Show command", { exact: true });
  await expect(show, "command available").toBeVisible();
  await show.click();
  await expect(first.locator("pre")).toContainText(TODAY_COMMAND);
  await expectReachable(first.locator("pre"), "Today command");
  await show.click();
  if (n === 12) {
    await page.getByText("and 9 more", { exact: true }).click();
    await expect(rows).toHaveCount(12);
    await expect(rows.locator('[data-needs-quick]')).toHaveCount(24);
    expect.soft(await popup.isVisible(), "all twelve open").toBe(false);
  }
  await sidebar.locator('[data-door="routines"]').first().click();
  for (const bot of bots) await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
});

test("Today keeps Stop and Send clear with a file from the busy Chief chat and a deletion approval", async ({ page }) => {
  const release = await holdTodayChunk(page, "TodayQuickAnswer");
  const chief = await chiefOnFixture(), other = await newBot("Project files");
  await heldTurn(chief, "check the draft");
  await openBot(page, "Ember");
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(stopButton(page)).toBeVisible();
  await page.evaluate(() => { (window as any).muragebox = { getPathForFile: (file: File) => `/fixture/${file.name}` }; });
  await page.locator('[data-composer-pill] input[type=file]').first().setInputFiles({ name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("notes") });
  await expect(page.locator("[data-composer-attachments]")).toContainText("notes.txt");
  await CARDS[1].ask(other);
  await (await openSidebar(page)).locator('[data-door="today"]').first().click();
  const tell = page.locator('[data-today="tell"]'), card = page.locator('[data-answer-card="ask"]:not([data-quiet])');
  await expect(tell.locator("[data-composer-attachments]")).toContainText("notes.txt");
  const deletionHeading = "Project files wants to delete Documents";
  await expect(card.getByRole("heading", { name: deletionHeading, exact: true })).toBeVisible();
  expect.soft(await page.locator(".t-head").innerText(), "no all-clear with an approval").not.toContain("Nothing needs you");
  await expect(page.locator('[data-today="lead"]')).toContainText("1 needs you");
  await shot(page, "today-attachment-390x844");
  const stop = tell.getByRole("button", { name: "Stop this turn" });
  await expectReachable(stop, "attachment Stop");
  await expectReachable(tell.locator("[data-tell-send]"), "attachment Send");
  await expectReachable(card.getByRole("button", { name: "Allow once" }), "attachment approval");
  release();
  await page.mouse.move(0, 0);
  const review = page.locator("li[data-today-row][data-review]");
  await expect(review).toHaveCount(1);
  await expect(review.locator("[data-today-line]")).toHaveText(deletionHeading);
  await expect(page.locator("[data-needs-quick]")).toHaveCount(0);
  expect(await card.isVisible(), "the loaded Review row takes over from the floating approval").toBe(false);
  await expect(page.locator('[data-answer-card="ask"]')).toBeHidden();
  await expectReachable(stop, "attachment Stop after the row loads");
  await expectReachable(tell.locator("[data-tell-send]"), "attachment Send after the row loads");
  await shot(page, "today-attachment-ready-390x844");
  await stop.click();
  await expect(stop).toHaveCount(0);
  await review.locator("[data-today-line]").click();
  const details = page.getByTestId("inbox-request-details");
  const openReview = page.getByRole("dialog").filter({ has: details });
  const command = openReview.getByTestId("inbox-request-details").locator("pre");
  await expect(command).toBeVisible();
  await expect(command).toHaveText(JSON.stringify({ command: DELETE_COMMAND }));
  await expect(openReview.getByRole("button", { name: "Deny", exact: true })).toBeVisible();
  await api("POST", `/api/bots/${other.id}/interrupt`, { threadId: other.threadId });
});

test("Today shows the whole approval below the message box and keeps Stop reachable", async ({ page }) => {
  const release = await holdTodayChunk(page, "board-parts");
  const chief = await chiefOnFixture(), waiting: Asker[] = [];
  await heldTurn(chief, "prepare a summary");
  for (let i = 1; i <= 12; i++) {
    const bot = await newBot(`Project ${i}`);
    waiting.push(bot);
    await CARDS[1].ask(bot);
  }
  await open(page);
  await (await openSidebar(page)).getByRole("button", { name: /^Today/ }).first().click();
  const tell = page.locator('[data-today="tell"]'), stop = tell.getByRole("button", { name: "Stop this turn" });
  const card = page.locator('[data-answer-card="ask"]:not([data-quiet])').getByRole("dialog");
  // Measure both edges in the same frame while the sidebar changes width.
  const gap = () => card.evaluate(node => node.getBoundingClientRect().top - document.querySelector('[data-today="tell"]')!.getBoundingClientRect().bottom);
  await expect(card).toContainText("1 of 12");
  for (const [width, height] of [[1440, 900], [1440, 600], [1024, 700], [390, 844]]) {
    await page.setViewportSize({ width, height });
    const where = `Today ${width}x${height}`;
    await expectReachable(stop, where + " Stop");
    await expectReachable(card, where + " approval");
    const next = page.locator(".ac-next");
    await expectReachable(next, where + " next request");
    expect.soft(await next.evaluate(el => getComputedStyle(el).backgroundColor), where + " Next has its own background")
      .toBe(await card.evaluate(el => getComputedStyle(el).backgroundColor));
    await expectReachable(card.getByRole("heading"), where + " title");
    for (const name of ["Allow once", "Don't allow"]) {
      await expectReachable(card.getByRole("button", { name, exact: true }), where + " " + name);
    }
    expect(await gap(), where).toBeGreaterThanOrEqual(0);
    for (const skin of SKINS) { await setSkin(page, skin); await shot(page, `today-${width}x${height}-${skin}`); }
  }
  await page.setViewportSize({ width: 1440, height: 600 });
  await api("POST", `/api/bots/${chief.id}/messages`, { threadId: chief.threadId, text: "A long waiting message. ".repeat(60), sendId: crypto.randomUUID(), noSteer: true });
  await tell.getByRole("button", { name: /^Show full message/ }).click();
  await tell.getByRole("textbox").fill("Check the dates.\nReview the list.\nAdd the totals.\nSend the summary.");
  // Focusing the draft can scroll the page away from its most crowded position.
  await page.locator('[data-view="today"] > [data-box-body]').evaluate(el => { el.scrollTop = 0; });
  await expect(card).toContainText("1 of 12");
  await shot(page, "today-expanded-1440x600");
  await expectReachable(stop, "expanded queue Stop");
  await expectReachable(tell.locator("[data-tell-send]"), "expanded queue Send");
  await expectReachable(card, "expanded queue approval");
  expect(await gap(), "expanded queue").toBeGreaterThanOrEqual(0);
  const title = card.getByRole("heading");
  await title.scrollIntoViewIfNeeded();
  await expectReachable(title, "expanded queue request title");
  await card.getByText("Show command", { exact: true }).click();
  const command = card.locator("pre");
  await expect(command).toContainText("Documents");
  await command.scrollIntoViewIfNeeded();
  await expectReachable(command, "expanded queue command");
  await shot(page, "today-command-1440x600");
  for (const name of ["Allow once", "Don't allow"]) {
    const action = card.getByRole("button", { name, exact: true });
    await action.scrollIntoViewIfNeeded();
    await expectReachable(action, "expanded queue " + name);
  }
  await expectReachable(stop, "after reading the command");
  await shot(page, "today-actions-1440x600");
  await tell.getByRole("button", { name: "Remove queued message" }).click();
  await expect(tell.locator("[data-queued-stack]")).toHaveCount(0);
  await tell.getByRole("textbox").fill("");
  await page.setViewportSize({ width: 390, height: 844 });
  await stop.click();
  await expect(stop).toHaveCount(0);
  await expect(card).toContainText("1 of 12");
  release();
  await expect(page.locator("li[data-today-row][data-review]")).toHaveCount(3);
  await expect(page.locator("[data-needs-quick]")).toHaveCount(0);
  await expect(page.locator('[data-answer-card="ask"]')).toBeHidden();
  for (const bot of waiting) await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
});

test("Today's box for the Chief, on a page with no chat header, keeps its Stop over a phone's keyboard", async ({ page }) => {
  const release = await holdTodayChunk(page, "TodayQuickAnswer");
  const bot = await chiefOnFixture();
  await heldTurn(bot, "a long answer");
  await open(page);
  await (await openSidebar(page)).getByRole("button", { name: /^Today/ }).first().click();
  const tell = page.locator('[data-today="tell"]'), stop = tell.getByRole("button", { name: "Stop this turn", exact: true });
  await expect(stop).toHaveCount(1);
  await page.setViewportSize({ width: 375, height: 667 });
  await tell.getByRole("textbox").click();
  await phoneKeyboard(page, 360);
  await expect(stop).toHaveCount(1);
  await stop.scrollIntoViewIfNeeded();
  await shot(page, "today-tell-375x667");
  await expectReachable(stop, "Today over the keyboard: Stop");
  const path = `/api/bots/${bot.id}/interrupt`;
  const asked = page.waitForRequest((request) => request.url().endsWith(path));
  await stop.click();
  await expect(stop, "the turn has ended").toHaveCount(0);
  await heldTurn(bot, "the next answer");
  await expect(stop).toBeVisible();
  const late = await api("POST", path, (await asked).postDataJSON());
  expect(late, "a late Stop from the ended turn leaves the next turn alone").toEqual({ ok: true, stopped: false });
  const current = (await api("GET", "/api/bots?messages=0")).bots.find((entry: any) => entry.id === bot.id);
  expect(current.tasks.find((task: any) => task.threadId === bot.threadId).busy).toBe(true);
  await CARDS[1].ask(await newBot("Waiting while Today is open"));
  const request = page.locator('[data-answer-card="ask"]:not([data-quiet])');
  await expect(request).toBeVisible();
  await shot(page, "today-with-request");
  await expectReachable(stop, "Today: a waiting approval leaves Stop clear");
  await expect(request.getByRole("heading")).toBeInViewport();
  const allow = request.getByRole("button", { name: "Allow once" });
  await allow.scrollIntoViewIfNeeded();
  await expectReachable(allow, "Today: the approval remains reachable");
  await expectReachable(stop, "Today: the approval buttons stay clear of Stop");
  await shot(page, "today-with-actions");
  await stop.click();
  await expect(stop, "the new turn's own Stop ends it").toHaveCount(0);
  release();
});
});

for (const state of ["typing", "focused", "draft"] as const) test(`an inline question leaves another bot's floating answer intact (${state})`, async ({ page }) => {
  await answerAcrossChats(page, state);
});

async function answerAcrossChats(page: Page, state: "typing" | "focused" | "draft" | "paste") {
  const name = `Open chat ${state}`, recipient = `Delivery ${state}`;
  const here = await newBot(name), other = await newBot(recipient);
  const auth = await heldTurn(here, "ask in the open chat");
  await CARDS[2].ask(other);
  await openBot(page, name);
  const composer = page.getByRole("textbox", { name: `Message ${name}`, exact: true });
  const card = page.locator('[data-answer-card="ask"]:not([data-quiet])');
  await expect(card).toContainText(recipient);
  await composer.focus();
  await page.keyboard.press("Control+Shift+y");
  await expect(card.getByRole("dialog")).toBeFocused();
  const field = card.getByRole("textbox");
  await field.focus();
  const prefix = state === "focused" || state === "paste" ? "" : "By ";
  if (prefix) await page.keyboard.type(prefix);
  if (state === "draft") await composer.focus();
  const read = page.waitForResponse(response => response.url().includes(`/threads/${here.threadId}/messages?around=`));
  await asBot(auth, "/api/internal/ask-user", { questions: [{ question: "Where should I file this?" }] });
  await expect(page.locator("[data-mid]").getByText("Where should I file this?", { exact: true })).toBeInViewport();
  await read;
  // Let the card observe the newly visible row before continuing to type.
  await page.waitForTimeout(1_000);
  expect(await field.isVisible(), "the answer field is still on screen").toBe(true);
  if (state !== "draft") await expect(field).toBeFocused();
  await expect(field).toHaveValue(prefix);
  if (state === "draft") {
    await (await openSidebar(page)).getByText(recipient, { exact: true }).first().click();
    await expect(page.locator("[data-mid]").getByText("Which channel should the summary go to?", { exact: true })).toBeInViewport();
    expect(await field.isVisible(), "the draft survives its own question coming into view").toBe(true);
    await field.focus();
  }
  if (state === "paste") {
    const input = await field.elementHandle();
    const session = await page.context().newCDPSession(page);
    await session.send("Emulation.setFocusEmulationEnabled", { enabled: false });
    const source = await page.context().newPage();
    await source.setContent('<input value="mail">');
    await source.bringToFront();
    expect(await page.evaluate(() => document.hasFocus())).toBe(false);
    await source.locator("input").selectText();
    await source.keyboard.press("ControlOrMeta+c");
    expect.soft(await input.evaluate(node => node.isConnected && document.activeElement === node)).toBe(true);
    await page.bringToFront();
    expect.soft(await input.evaluate(node => document.hasFocus() && document.activeElement === node)).toBe(true);
    await page.keyboard.press("ControlOrMeta+v");
  } else await page.keyboard.type("mail");
  const sent = page.waitForResponse(response => response.request().method() === "POST" && /\/(respond|messages)$/.test(response.url()));
  await page.keyboard.press("Enter");
  const answer = await sent;
  expect(new URL(answer.url()).pathname).toBe(`/api/threads/${other.threadId}/respond`);
  expect(answer.request().postDataJSON()).toMatchObject({ answers: [{ other: prefix + "mail" }] });
  expect(answer.ok()).toBe(true);
  await expect(page.getByRole("textbox", { name: `Message ${state === "draft" ? recipient : name}`, exact: true })).toHaveValue("");
  await api("POST", `/api/bots/${here.id}/interrupt`, { threadId: here.threadId });
  await api("POST", `/api/bots/${other.id}/interrupt`, { threadId: other.threadId });
}

for (const { card, press, ask, shown, after } of CARDS) test(`Stop is on screen and pressable at every chat width while an unanswered ${card} waits, and does not answer it`, async ({ page }) => {
  const name = `Asks with a ${card}`, bot = await newBot(name);
  await ask(bot);
  await expect.poll(async () => (await cards(bot.threadId)).length, { timeout: 30_000 }).toBe(1);
  const answers: string[] = [];
  page.on("request", (request) => { if (request.method() === "POST" && /\/respond$/.test(new URL(request.url()).pathname)) answers.push(request.url()); });
  await openBot(page, name);
  await expect(shown(page)).toBeVisible();
  for (const column of COLUMNS) {
    await setColumn(page, column);
    const where = `${card}, chat ${column.chat}, window ${column.window}`;
    await expect(stopButton(page), where).toHaveCount(1);
    await expectReachable(stopButton(page), `${where}: Stop`);
    await expect(shown(page), where).toBeVisible();
    if (column.chat === 375 || column.chat === 800) for (const skin of SKINS) { await setSkin(page, skin); await shot(page, `stop-beside-${card.replace(" ", "-")}-chat${column.chat}-${skin}`); }
  }
  // A low window (a phone on its side): a card taller than the room there is gives at its top, never at Stop.
  for (const width of [667, 1280]) {
    await page.setViewportSize({ width, height: 340 });
    await expectReachable(stopButton(page), `${card}, window ${width} x 340: Stop`);
  }
  await setColumn(page, COLUMNS.find((column) => column.chat === press)!);
  await stopButton(page).focus();
  await expect(stopButton(page)).toBeFocused();
  const interrupted = page.waitForResponse((response) => response.url().endsWith(`/api/bots/${bot.id}/interrupt`));
  await stopButton(page).click();
  expect((await interrupted).status()).toBe(200);
  await expect(stopButton(page), "the turn has ended").toHaveCount(0);
  expect(answers, "Stop sent no answer").toEqual([]);
  const [left] = await cards(bot.threadId);
  expect(left.answered, "the card was closed by Stop, not answered").toBe(after);
  // As in server/automations-chat-api.test.ts: Stop keeps a routine proposal for the owner, and closes a card its turn waited on.
  if (card === "routine proposal") {
    expect(left.answered).toBeUndefined();
    await expect(shown(page)).toBeVisible();
    await expect(shown(page)).toBeEnabled();
    await openBot(page, name);
    await expect(shown(page), "still there in the app opened anew").toBeVisible();
  }
});

/** A phone on its side, and two windows just above that height, where Stop stands under the card. */
const LOW = [[667, 340], [740, 360], [568, 320], [812, 375], [375, 560], [1280, 520]] as const;
// A bot in a room cannot propose a routine: the server refuses it (server/automations-chat-api.test.ts).
for (const place of ["room", "project", "direct chat"] as const) for (const { card, ask, shown, after } of CARDS.filter((entry) => place === "direct chat" || entry.card !== "routine proposal")) for (const [width, height] of LOW) test(`${width} x ${height}: Stop lies whole on screen in a ${place} while an unanswered ${card} waits, ends the turn and does not answer it`, async ({ page }) => {
  const answers: string[] = [];
  page.on("request", (request) => { if (request.method() === "POST" && /\/respond$/.test(new URL(request.url()).pathname)) answers.push(request.url()); });
  const where = `${place}, ${card}, ${width} x ${height}`, name = `${card} ${place} ${width}`;
  const bot: Asker = await newBot(name);
  if (place === "project") {
    const group = (await api("POST", "/api/projects", { clientId: name.replaceAll(" ", "-"), purpose: `Project ${name}`, mode: "chat", members: [bot.id], leadBotId: bot.id })).group;
    bot.room = group.id; bot.threadId = group.threadId;
    await api("PATCH", `/api/groups/${group.id}`, { name: `Room ${name}` });
  }
  if (place === "room") {
    const other = await newBot(`${name} second`);
    const group = (await api("POST", "/api/groups", { name: `Room ${name}`, memberIds: [bot.id, other.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group;
    bot.room = group.id; bot.threadId = group.threadId;
  }
  await ask(bot);
  await expect.poll(async () => (await cards(bot.threadId)).length, { timeout: 30_000 }).toBe(1);
  await openBot(page, bot.room ? `Room ${name}` : name);
  if (place === "project") await page.getByRole("list", { name: `Room ${name}`, exact: true })
    .getByRole("button", { name: /^Main\b/ }).click();
  await page.setViewportSize({ width, height });
  await expect(shown(page), where).toBeVisible();
  await shot(page, `low-${place.replace(" ", "-")}-${card.replace(" ", "-")}-${width}x${height}`);
  const twoStops = place === "project" && height > 500;
  const stop = stopButton(page);
  await expect(stop, where).toHaveCount(twoStops ? 2 : 1);
  const headerStop = stop.and(page.locator("header button"));
  const cardStop = twoStops ? stop.and(page.locator("button:not(header *)")) : stop;
  if (twoStops) await expectReachable(headerStop, `${where}: header Stop`);
  await expectReachable(cardStop, `${where}: Stop`);
  // The card keeps to the room there is, and its answer can be scrolled to.
  if (card !== "question") {
    const box = (await page.locator("[data-approval-queue]").boundingBox())!;
    expect(box.y, `${where}: the card's top`).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height, `${where}: the card's end`).toBeLessThanOrEqual(height);
    await shown(page).scrollIntoViewIfNeeded();
    await expectReachable(shown(page), `${where}: the card's answer`);
  } else {
    const option = page.getByText("Slack", { exact: true }).last();
    // The chat follows the window to its new height first; a finger that scrolls comes after that.
    await expect.poll(async () => {
      const before = await option.boundingBox();
      await page.waitForTimeout(300);
      const after = await option.boundingBox();
      return before && after ? Math.abs(after.y - before.y) : Infinity;
    }).toBeLessThan(1);
    // To the top of the messages, as a finger would: the message box lies over their end.
    await option.evaluate((node) => node.scrollIntoView({ block: "start" }));
    await expectReachable(option, `${where}: the question's answer`);
  }
  // Lower still, the card is taller than the room there is: it scrolls, whole on the screen, and Stop stays.
  if (place === "room" && card === "approval" && height === 320) {
    await page.setViewportSize({ width, height: 300 });
    const queue = page.locator("[data-approval-queue]");
    await expect.poll(async () => { const at = (await queue.boundingBox())!; return at.y + at.height; }).toBeLessThanOrEqual(300);
    expect(await queue.evaluate((node) => [node, ...node.children].some((part) => part.scrollHeight > part.clientHeight + 1 && getComputedStyle(part).overflowY === "auto")), "the card scrolls").toBe(true);
    await expectReachable(stopButton(page), `${where}, then 300: Stop`);
    await shown(page).scrollIntoViewIfNeeded();
    await expectReachable(shown(page), `${where}, then 300: the card's answer`);
  }
  const interrupted = page.waitForResponse((response) => response.url().endsWith(bot.room ? `/api/groups/${bot.room}/interrupt` : `/api/bots/${bot.id}/interrupt`));
  await (twoStops && width === 375 ? headerStop : cardStop).click();
  expect((await interrupted).status(), where).toBe(200);
  await expect(stopButton(page), `${where}: the turn has ended`).toHaveCount(0);
  expect(answers, `${where}: Stop sent no answer`).toEqual([]);
  await expect.poll(async () => (await cards(bot.threadId))[0].answered, { message: `${where}: the card was not answered` }).toBe(after);
});

/** iOS: the window keeps its height, only the visual viewport shrinks (phone-keyboard-chat.human.spec.ts). */
async function phoneKeyboard(page: Page, left: number) {
  await page.evaluate((height) => {
    Object.defineProperty(window.visualViewport, "height", { configurable: true, get: () => height });
    window.visualViewport!.dispatchEvent(new Event("resize"));
  }, left);
  await expect.poll(() => page.evaluate(() => document.documentElement.dataset.keyboard)).toBe("open");
}

test("a room over a phone's keyboard: Stop lies whole above it with a long draft in the box, and ends the turn", async ({ page }) => {
  const name = "Keyboard room", bot: Asker = await newBot(`${name} lead`), other = await newBot(`${name} second`);
  const group = (await api("POST", "/api/groups", { name, memberIds: [bot.id, other.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group;
  bot.room = group.id; bot.threadId = group.threadId;
  await heldTurn(bot, "a long answer");
  await openBot(page, name);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.getByRole("textbox", { name: `Message ${name}`, exact: true }).fill("one\ntwo\nthree\nfour\nfive");
  await phoneKeyboard(page, 310);
  await expect(stopButton(page)).toHaveCount(1);
  await expectReachable(stopButton(page), "over the keyboard: Stop");
  await shot(page, "keyboard-room-320x568");
  await stopButton(page).click();
  await expect(stopButton(page), "the turn has ended").toHaveCount(0);
});

// A phone on its side over its keyboard: some 150 px are left, less than a six-line draft takes.
for (const [width, height] of [[667, 340], [740, 360], [568, 320]] as const) test(`${width} x ${height} over a phone's keyboard: a direct chat's Stop lies whole on screen with a six-line draft, ends the turn and leaves the draft`, async ({ page }) => {
  const name = `Keyboard chat ${width}`, bot: Asker = await newBot(name), draft = "one\ntwo\nthree\nfour\nfive\nsix";
  await heldTurn(bot, "a long answer");
  await openBot(page, name);
  await page.setViewportSize({ width, height });
  const box = page.getByRole("textbox", { name: `Message ${name}`, exact: true });
  await box.fill(draft);
  await phoneKeyboard(page, 150);
  await shot(page, `keyboard-chat-${width}x${height}`);
  await expect(stopButton(page)).toHaveCount(1);
  await expectReachable(stopButton(page), `${width} x ${height}, over the keyboard: Stop`);
  const interrupted = page.waitForResponse((response) => response.url().endsWith(`/api/bots/${bot.id}/interrupt`));
  await stopButton(page).click();
  expect((await interrupted).status()).toBe(200);
  await expect(stopButton(page), "the turn has ended").toHaveCount(0);
  await expect(box).toHaveValue(draft);
});

test("a direct chat over an upright phone's keyboard: Stop and the rest of the bar lie whole on screen", async ({ page }) => {
  const name = "Keyboard chat upright", bot: Asker = await newBot(name);
  await heldTurn(bot, "a long answer");
  await openBot(page, name);
  await page.setViewportSize({ width: 320, height: 568 });
  await page.getByRole("textbox", { name: `Message ${name}`, exact: true }).fill("one\ntwo\nthree\nfour\nfive\nsix");
  await phoneKeyboard(page, 310);
  await shot(page, "keyboard-chat-320x568");
  await expect(stopButton(page)).toHaveCount(1);
  await expect(bar(page).getByRole("button", { name: "Stop this turn", exact: true })).toHaveCount(1);
  // All but the model button, which a phone keeps in "..." (2 px, unseen).
  for (const button of await bar(page).locator("button:visible:not([aria-label^='Thread model'])").all()) await expectReachable(button, `over the keyboard: ${await button.getAttribute("aria-label")}`);
});

test("320 x 568, keyboard closed: Stop lies whole on screen with four long pastes on the draft, ends the turn and leaves all four", async ({ page }) => {
  const name = "Four pastes", bot: Asker = await newBot(name);
  await heldTurn(bot, "a long answer");
  await openBot(page, name);
  await page.setViewportSize({ width: 320, height: 568 });
  const box = page.getByRole("textbox", { name: `Message ${name}`, exact: true }), chips = page.getByRole("button", { name: "Remove pasted text", exact: true });
  const paste = async (at: number) => {
    await box.evaluate((node, text) => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", text);
      node.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    }, `Paste ${at}: ${"word ".repeat(180)}`.slice(0, 900));
    await expect(chips).toHaveCount(at);
  };
  for (let at = 1; at <= 4; at += 1) await paste(at);
  await shot(page, "four-pastes-320x568");
  await expect(stopButton(page)).toHaveCount(1);
  await expectReachable(stopButton(page), "four pastes: Stop");
  await expectReachable(box, "four pastes: the message box");
  // Each can be scrolled to, and taken off.
  for (let at = 0; at < 4; at += 1) {
    await chips.nth(at).focus();
    await expectReachable(chips.nth(at), `four pastes: remove number ${at + 1}`, 20);
  }
  // On its side, and over a keyboard, too.
  await page.setViewportSize({ width: 568, height: 320 });
  await expectReachable(stopButton(page), "four pastes, on its side: Stop");
  await page.setViewportSize({ width: 320, height: 568 });
  await expectReachable(stopButton(page), "four pastes, upright again: Stop");
  // With a six-line draft and a message that waits (the server's answer for one, as above) on top of them.
  await page.route(`**/api/bots/${bot.id}/messages`, (route) => route.request().method() === "POST"
    ? route.fulfill({ status: 202, json: { ok: true, queued: true, queueId: "waits", threadId: route.request().postDataJSON().threadId } }) : route.continue());
  await box.fill("this one waits");
  await box.press(SEND_KEY);
  await expect(page.getByRole("button", { name: "Inject queued message now", exact: true })).toBeVisible();
  await expect(chips, "the pastes go with the message").toHaveCount(0);
  for (let at = 1; at <= 4; at += 1) await paste(at);
  await box.fill("one\ntwo\nthree\nfour\nfive\nsix");
  await shot(page, "four-pastes-draft-queue-320x568");
  await expectReachable(stopButton(page), "four pastes, a six-line draft and a waiting message: Stop");
  const interrupted = page.waitForResponse((response) => response.url().endsWith(`/api/bots/${bot.id}/interrupt`));
  await stopButton(page).click();
  expect((await interrupted).status()).toBe(200);
  await expect(stopButton(page), "the turn has ended").toHaveCount(0);
  await expect(chips).toHaveCount(4);
  for (let at = 1; at <= 4; at += 1) await expect(page.locator("pre").filter({ hasText: `Paste ${at}: ` })).toHaveCount(1);
});

/** A long text pasted into the message box, as its own chip. */
async function pasteLong(page: Page, box: Locator, at: number) {
  await box.evaluate((node, text) => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", text);
    node.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
  }, `Paste ${at}: ${"word ".repeat(180)}`.slice(0, 900));
  await expect(page.getByRole("button", { name: "Remove pasted text", exact: true })).toHaveCount(at);
}
const SIX_LINES = "one\ntwo\nthree\nfour\nfive\nsix";

/** Runs every size to its end, so a red one names them all. */
async function eachSize(sizes: readonly (readonly [number, number])[], page: Page, look: (where: string, width: number, height: number, text: number) => Promise<void>) {
  const wrong: string[] = [];
  for (const text of [100, 200]) for (const [width, height] of sizes) {
    await page.setViewportSize({ width, height });
    await page.evaluate((size) => { document.documentElement.style.fontSize = `${size}%`; }, text);
    const where = `${width} x ${height}, text ${text} %`;
    try { await look(where, width, height, text); } catch (error) { wrong.push(`${where}: ${(error as Error).message.split("\n")[0]}`); }
  }
  expect(wrong).toEqual([]);
  await page.evaluate(() => { document.documentElement.style.fontSize = ""; });
}

for (const place of ["direct chat", "room"] as const) test(`${place}: Stop and the buttons beside it lie whole on screen with a long waiting message opened, four pastes, a six-line draft and the ten-minute line, small, at 200 % text and in a wide window`, async ({ page }) => {
  const name = `All in a ${place}`, bot: Asker = await newBot(place === "room" ? `${name} lead` : name);
  if (place === "room") {
    const group = (await api("POST", "/api/groups", { name, memberIds: [bot.id, (await newBot(`${name} second`)).id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group;
    bot.room = group.id; bot.threadId = group.threadId;
  }
  await heldTurn(bot, "a long answer");
  // The page's clock runs eleven minutes ahead: nothing new for ten.
  await page.addInitScript(() => { const now = Date.now; Date.now = () => now() + 11 * 60_000; });
  await openBot(page, name);
  const box = page.getByRole("textbox", { name: `Message ${name}`, exact: true }), chips = page.getByRole("button", { name: "Remove pasted text", exact: true });
  await page.route(bot.room ? `**/api/groups/${bot.room}/messages` : `**/api/bots/${bot.id}/messages`, (route) => route.request().method() === "POST"
    ? route.fulfill({ status: 202, json: { ok: true, queued: true, queueId: "waits", threadId: route.request().postDataJSON().threadId } }) : route.continue());
  await box.fill(`This one waits. ${"It says a good deal more than fits on one line. ".repeat(30)}The end of it.`);
  await box.press(SEND_KEY);
  await page.getByRole("button", { name: /^Show full message/ }).click();
  for (let at = 1; at <= 4; at += 1) await pasteLong(page, box, at);
  await box.fill(SIX_LINES);
  if (place === "direct chat") await expect(page.locator("[data-still-working]")).toBeVisible();
  const reach = async (button: Locator) => { await button.focus(); await button.evaluate((node) => node.scrollIntoView({ block: "nearest" })); };
  const removeWaiting = page.getByRole("button", { name: "Remove queued message 1 · " + "This one waits. It says a good deal more than fits on one line.".slice(0, 48).trim(), exact: true });
  const whole = async (when: string) => {
    expect(await stopButton(page).count(), when).toBe(1);
    const row = stopButton(page).locator("xpath=..").locator("button:visible");
    expect(await row.evaluateAll((buttons) => buttons.map((button) => button.getAttribute("aria-label"))), when).toEqual([
      "Inject queued message now", "Stop this turn", "Voice typing unavailable. Tap to find out why",
      bot.room ? "Queue message" : "Send into the running turn",
    ]);
    for (const button of await row.all()) await expectReachable(button, `${when}: ${await button.getAttribute("aria-label")}`);
  };
  page.setDefaultTimeout(5_000);
  if (bot.room) {
    const { messages } = await api("GET", `/api/threads/${bot.threadId}/messages`);
    await api("PATCH", `/api/groups/${bot.room}`, { pinnedMessageId: messages.find((m: any) => m.role === "user").id });
    const unpin = page.getByTitle("Unpin", { exact: true }).filter({ visible: true });
    await expect(unpin).toBeVisible();
    await expectReachable(unpin, "normal room pin", 16);
    await page.setViewportSize({ width: 320, height: 568 });
    await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
    await page.waitForTimeout(300);
    await shot(page, "pinned-room-320x568-text200");
    await whole("pinned room, 320 x 568, text 200 %");
    await expect(page.getByTestId("chat-scroll").getByTitle("Unpin", { exact: true }).filter({ visible: true })).toBeVisible();
    await page.evaluate(() => { document.documentElement.style.fontSize = ""; });
    await unpin.click();
    await expect(unpin).toHaveCount(0);
  }
  await eachSize([[320, 568], [375, 667], [800, 600], [1280, 800]], page, async (where, width, height, text) => {
    await page.waitForTimeout(300);
    await shot(page, `all-${place.replace(" ", "-")}-${width}x${height}-text${text}`);
    await whole(where);
    // Everything above can be scrolled to: each paste, and the waiting message.
    for (let at = 0; at < 4; at += 1) { await reach(chips.nth(at)); await expectReachable(chips.nth(at), `${where}: remove paste ${at + 1}`, 20); }
    await reach(removeWaiting);
    await expectReachable(removeWaiting, `${where}: remove the waiting message`);
    await box.focus();
    const seen = await box.evaluate((node) => { const at = node.getBoundingClientRect(); return { height: at.height, top: at.top, bottom: at.bottom, low: innerHeight }; });
    expect(seen.height, `${where}: a line of the draft shows`).toBeGreaterThanOrEqual(24);
    expect(seen.top, `${where}: the draft's top`).toBeGreaterThanOrEqual(0);
    expect(seen.bottom, `${where}: the draft's end`).toBeLessThanOrEqual(seen.low);
    await whole(`${where}, after all that`);
  });
  // A send the box refuses says so where it is seen, not above the part of the area in sight.
  await page.setViewportSize({ width: 320, height: 568 });
  await reach(removeWaiting);
  await box.evaluate((node: HTMLTextAreaElement) => { Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(node, "漢".repeat(360_000)); node.dispatchEvent(new Event("input", { bubbles: true })); });
  await box.press(SEND_KEY);
  const refused = page.locator("[data-composer-above] [role=alert]").first();
  await expect(refused).toBeVisible();
  expect(await refused.evaluate((node) => { const at = node.getBoundingClientRect(), area = node.closest("[data-composer-above]")!.getBoundingClientRect(); return at.top >= area.top - 1 && at.top < area.bottom - 20; }), "the refusal is in sight").toBe(true);
  await box.fill(SIX_LINES);
  const interrupted = page.waitForResponse((response) => response.url().endsWith(bot.room ? `/api/groups/${bot.room}/interrupt` : `/api/bots/${bot.id}/interrupt`));
  await stopButton(page).click();
  expect((await interrupted).status()).toBe(200);
  await expect(stopButton(page), "the turn has ended").toHaveCount(0);
  await expect(chips).toHaveCount(4);
  await expect(box).toHaveValue(SIX_LINES);
});

test("Stop's target lies over no other button of the bar or the message box, at 200 % text too", async ({ page }) => {
  const name = "Targets", bot: Asker = await newBot(name);
  await heldTurn(bot, "a long answer");
  await openBot(page, name);
  page.setDefaultTimeout(5_000);
  await eachSize([[320, 568], [375, 667], [320, 480], [375, 480]], page, async (where, width, height, text) => {
    await expect(bar(page).getByRole("button", { name: "Stop this turn", exact: true })).toHaveCount(height <= 500 ? 1 : 0);
    await page.waitForTimeout(300);
    await shot(page, `targets-${width}x${height}-text${text}`);
    const taken = await stopButton(page).evaluate((stop) => [...(stop.closest("[data-chat-header]") ?? stop.closest("[data-composer-controls]"))!.querySelectorAll("button")].flatMap((node) => {
      const box = node.getBoundingClientRect();
      if (node === stop || !box.width || /^Thread model/.test(node.getAttribute("aria-label") ?? "")) return [];
      const xs = [box.left + 0.5, box.left + 3, (box.left + box.right) / 2, box.right - 3, box.right - 0.5], ys = [box.top + 1, (box.top + box.bottom) / 2, box.bottom - 1];
      return xs.some((x) => ys.some((y) => { const hit = document.elementFromPoint(x, y); return hit !== null && stop.contains(hit); })) ? [node.getAttribute("aria-label")] : [];
    }));
    expect(`presses that reach Stop instead: ${taken.join()}`, where).toBe("presses that reach Stop instead: ");
    await expectReachable(stopButton(page), `${where}: Stop`);
  });
});

test("Today: a Stop held down while the turn ends and the next one starts in the same chat does not stop that one", async ({ page }) => {
  const name = "Next turn", bot: Asker = await newBot(name);
  const running = async () => (await api("GET", "/api/bots?messages=0")).bots.find((entry: any) => entry.id === bot.id).tasks.find((task: any) => task.threadId === bot.threadId) as { busy: boolean; turnStartedAt?: number };
  // Only this chat runs. With a second row the card would shrink under the pointer, and Today holds still what is above the pointer.
  const others = async () => (await api("GET", "/api/bots?messages=0")).bots.flatMap((entry: any) => entry.tasks.filter((task: any) => task.busy).map((task: any) => ({ id: entry.id, threadId: task.threadId })));
  for (const other of await others()) await api("POST", `/api/bots/${other.id}/interrupt`, { threadId: other.threadId, queueIds: [] });
  await expect.poll(async () => (await others()).length).toBe(0);
  await heldTurn(bot, "the first turn");
  await open(page);
  await (await openSidebar(page)).getByRole("button", { name: /^Today/ }).first().click();
  const stop = page.locator("[data-working-now]").getByRole("button", { name: `Stop ${name}`, exact: true });
  await expect(stop).toBeVisible();
  const first = (await running()).turnStartedAt!, held = (await stop.elementHandle())!;
  await stop.hover();
  await page.mouse.down();
  await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId, queueIds: [] });
  await expect.poll(async () => (await running()).busy).toBe(false);
  await heldTurn(bot, "the second turn");
  expect((await running()).turnStartedAt).toBeGreaterThan(first);
  await expect(stop).toBeVisible();
  await page.waitForTimeout(1_000);
  await page.mouse.up();
  await page.waitForTimeout(1_000);
  expect((await running()).busy, "the second turn runs on").toBe(true);
  expect(await held.evaluate((node) => node.isConnected)).toBe(false);
  await stop.click();
  await expect.poll(async () => (await running()).busy, { message: "its own Stop ends it" }).toBe(false);
});

test("a bot at work in a room: its untouched first chat offers no Stop, in the chat and on Today", async ({ page }) => {
  const name = "Room only", bot = await newBot(name);
  const group = (await api("POST", "/api/groups", { name: "Its room", memberIds: [bot.id, (await newBot(`${name} second`)).id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group;
  await heldTurn({ id: bot.id, room: group.id, threadId: group.threadId }, "the room's work");
  await openBot(page, name);
  await expect(page.getByRole("textbox", { name: `Message ${name}`, exact: true })).toBeVisible();
  await expect(stopButton(page)).toHaveCount(0);
  await (await openSidebar(page)).getByRole("button", { name: /^Today/ }).first().click();
  const working = page.locator("[data-working-now]");
  await expect(working.getByRole("button", { name: `Watch ${name}`, exact: true })).toBeVisible();
  await expect(working.getByRole("button", { name: `Stop ${name}`, exact: true })).toHaveCount(0);
  await api("POST", `/api/groups/${group.id}/interrupt`, { threadId: group.threadId });
});

test("Stop stops the chat on screen only, wide and narrow, while another chat of the same bot runs", async ({ page }) => {
  const name = "Two chats", bot: Asker = await newBot(name);
  const second = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Other chat" })).bot.threadId as string;
  expect(second).not.toBe(bot.threadId);
  const running = async () => ((await api("GET", "/api/bots?messages=0")).bots.find((entry: any) => entry.id === bot.id).tasks as any[]).filter((task) => task.busy).map((task) => task.threadId).sort();
  // The second chat is the open one: it is the one Stop names, at both widths.
  await heldTurn(bot, "the first chat's answer");
  for (const width of [1280, 320]) {
    await heldTurn({ ...bot, threadId: second }, `the open chat's answer at ${width}`);
    await expect.poll(running).toEqual([bot.threadId, second].sort());
    await openBot(page, name);
    await page.setViewportSize({ width, height: 800 });
    await expect(stopButton(page), `${width}`).toHaveCount(1);
    const task = (await api("GET", "/api/bots?messages=0")).bots.find((entry: any) => entry.id === bot.id).tasks.find((task: any) => task.threadId === second);
    expect(task.turnStartedAt).toBeGreaterThan(0);
    const asked = page.waitForRequest((request) => request.method() === "POST" && request.url().endsWith(`/api/bots/${bot.id}/interrupt`));
    await stopButton(page).click();
    expect((await asked).postDataJSON(), `${width}: what Stop asks`).toEqual({ threadId: second, queueIds: [], turnStartedAt: task.turnStartedAt });
    await expect(stopButton(page), `${width}: the turn has ended`).toHaveCount(0);
    await expect.poll(running, { message: `${width}: the other chat still runs` }).toEqual([bot.threadId]);
  }
});

// A project's own page has no folder card.
for (const [place, extra] of [["room", "channel instructions"], ["room", "folder card"], ["project", "channel instructions"]] as const) test(`a low window with the ${extra} of a ${place} open: a waiting card's answer still lies on screen`, async ({ page }) => {
  const name = `Low ${place} ${extra}`, bot: Asker = await newBot(`${name} lead`);
  const group = place === "room"
    ? (await api("POST", "/api/groups", { name, memberIds: [bot.id, (await newBot(`${name} second`)).id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group
    : (await api("POST", "/api/projects", { clientId: name.replaceAll(" ", "-"), purpose: `Purpose of ${name}`, mode: "chat", members: [bot.id], leadBotId: bot.id })).group;
  if (place === "project") await api("PATCH", `/api/groups/${group.id}`, { name });
  bot.room = group.id; bot.threadId = group.threadId;
  // A request from a different chat must not float over the one being answered here.
  const other = "Other waiting chat";
  if (place === "project") await CARDS[1].ask(await newBot(other));
  await CARDS[1].ask(bot);
  await expect.poll(async () => (await cards(bot.threadId)).length, { timeout: 30_000 }).toBe(1);
  await openBot(page, name);
  if (place === "project") await page.getByRole("list", { name, exact: true })
    .getByRole("button", { name: /^Main\b/ }).click();
  await page.setViewportSize({ width: 568, height: 320 });
  const answer = CARDS[1].shown(page), where = `568 x 320, ${place}, ${extra} open`;
  await expect(answer).toBeVisible();
  const floating = page.locator('[data-answer-card="ask"]');
  await expect(floating, "one answer card at a time").toBeHidden();
  if (extra === "folder card") {
    await page.getByRole("button", { name: "Working folder", exact: true }).click();
    await expect(page.getByText("Where every bot in this channel runs its shell and file tools.")).toBeVisible();
  } else {
    await page.getByTitle("Channel instructions, shared with every bot here", { exact: true }).click();
    await expect(page.getByPlaceholder(/^Channel instructions\./)).toBeFocused();
  }
  await shot(page, `low-${place}-${extra.replace(" ", "-")}-568x320`);
  await answer.scrollIntoViewIfNeeded();
  await expectReachable(answer, `${where}: the card's answer`);
  await expectReachable(stopButton(page), `${where}: Stop`);
  if (place === "project") {
    await stopButton(page).click();
    await expect(answer).toHaveCount(0);
    await expect(floating).toBeVisible();
    const target = floating.getByText(other, { exact: true });
    const next = floating.getByRole("button", { name: "Next question", disabled: false });
    while (!await target.isVisible() && await next.isVisible()) {
      await next.click();
    }
    expect(await target.isVisible(), "the queued request belongs to the other chat").toBe(true);
    await expect(floating.getByRole("heading")).toBeInViewport();
    await expect(floating).toHaveCSS("pointer-events", "auto");
    await shot(page, "other-approval-568x320");
    const allow = floating.getByRole("button", { name: "Allow once" });
    await allow.scrollIntoViewIfNeeded();
    await expectReachable(allow, "the other chat's request can still be answered");
  }
});

async function chiefOnFixture() {
  // The fixture's own Chief, on the engine that holds its reply.
  const { bots } = await api("GET", "/api/bots?messages=0"), { chiefBotId } = await api("GET", "/api/setup");
  const bot: Asker = bots.find((entry: any) => entry.id === chiefBotId);
  const model = (await api("GET", "/api/instances")).instances.find((entry: any) => entry.instanceId === "verification").models.options[0].id;
  await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "verification", model } });
  return bot;
}

test("Today: an expanded Chief queue scrolls above the controls", async ({ page }) => {
  const bot = await chiefOnFixture();
  await heldTurn(bot, "keep the queue waiting");
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: "A long waiting message. ".repeat(60), sendId: crypto.randomUUID(), noSteer: true });
  await open(page);
  await (await openSidebar(page)).getByRole("button", { name: /^Today/ }).first().click();
  const tell = page.locator('[data-today="tell"]');
  await page.setViewportSize({ width: 320, height: 568 });
  await tell.getByRole("button", { name: /^Show full message/ }).click();
  const area = tell.locator("[data-composer-above]");
  await shot(page, "today-queue");
  expect(await area.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
    return getComputedStyle(el).overflowY === "auto" && el.scrollTop > 0 && el.clientHeight <= innerHeight * 0.4 + 1;
  }), "the expanded queue scrolls in the shared area").toBe(true);
  await expect(area.locator("[data-queued-stack]")).toHaveCount(1);
  await tell.getByRole("button", { name: "Remove queued message" }).click();
  await expect(tell.locator("[data-queued-stack]")).toHaveCount(0);
  await tell.getByRole("button", { name: "Stop this turn" }).click();
  await expect(tell.getByRole("button", { name: "Stop this turn" })).toHaveCount(0);
});

test("an open chat list keeps its search and a half-typed name across the phone width, both ways, and stays in the window", async ({ page }) => {
  await openChat(page, IDLE);
  await page.getByRole("button", { name: "Chat list", exact: true }).click();
  const search = list(page).locator("input").first();
  await search.fill("thread");
  await list(page).getByRole("button", { name: `Actions for ${TASK}`, exact: true }).press("ArrowDown");
  await expect(page.getByRole("menuitem", { name: `Rename ${TASK}`, exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  const name = list(page).getByRole("textbox", { name: /^Rename/ });
  await name.fill("Half-typed na");
  for (const width of [375, 1280, 320, 480, 800]) {
    await page.setViewportSize({ width, height: 800 });
    await expect(list(page), `${width}: the list closed`).toBeVisible();
    await expect(search, `${width}: the search went`).toHaveValue("thread");
    await expect(name, `${width}: the name went`).toHaveValue("Half-typed na");
    await expect(name).toBeFocused();
    await expect.poll(async () => { const at = (await list(page).boundingBox())!; return at.x >= 0 && at.x + at.width <= width; }, { message: `${width}: the list left the window` }).toBe(true);
    for (const skin of SKINS) { await setSkin(page, skin); await shot(page, `chat-list-window${width}-${skin}`); }
  }
  await page.keyboard.press("Escape");
});

test("the bot's settings opened wide and closed on a phone width give focus to the menu", async ({ page }) => {
  await openChat(page, IDLE);
  await bar(page).getByRole("button", { name: `${BOT}'s settings`, exact: true }).click();
  const panel = page.locator("[data-bot-side-panel]");
  await expect(panel).toBeVisible();
  await page.setViewportSize({ width: 375, height: 800 });
  await expect(bar(page)).toHaveAttribute("data-chat-header-phone", "");
  await panel.getByRole("button", { name: "Close", exact: true }).click();
  await expect(panel).toHaveCount(0);
  await expect(page.locator("[data-chat-header-more]")).toBeFocused();
});

test("the bot's settings over the whole width keep the keyboard inside, and Escape closes them from anywhere", async ({ page }) => {
  await openChat(page, IDLE);
  await bar(page).getByRole("button", { name: `${BOT}'s settings`, exact: true }).click();
  const panel = page.locator("[data-bot-side-panel]");
  await expect(panel).toBeVisible();
  await page.setViewportSize({ width: 375, height: 800 });
  await expect(bar(page)).toHaveAttribute("data-chat-header-phone", "");
  const inside = () => panel.evaluate((node) => node.contains(document.activeElement));
  const stops = await panel.locator("button:visible").count();
  for (const key of ["Shift+Tab", "Tab"]) for (let at = 0; at < stops + 2; at += 1) {
    await page.keyboard.press(key);
    expect(await inside(), `${key} ${at + 1}: the keyboard left the panel`).toBe(true);
  }
  // Help lies over it and keeps its own keyboard: its search takes words, and Escape there closes Help alone.
  await page.keyboard.press("Control+/");
  const help = page.locator("[data-help-panel]");
  await expect(help).toBeVisible();
  await help.locator("input").first().click();
  await page.keyboard.type("routine");
  await expect(help.locator("input").first()).toHaveValue("routine");
  await page.keyboard.press("Escape");
  await expect(help).toHaveCount(0);
  await expect(panel).toBeVisible();
  // Focus on nothing, as after a press on plain text.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(page.locator("[data-chat-header-more]")).toBeFocused();
});

/** The bot's settings, opened in a wide chat, in the window that gives this chat width. */
async function openPanelAt(page: Page, column: (typeof COLUMNS)[number]) {
  await setColumn(page, COLUMNS[2]);
  await bar(page).getByRole("button", { name: `${BOT}'s settings`, exact: true }).click();
  await expect(page.locator("[data-bot-side-panel]")).toBeVisible();
  await setColumn(page, column);
}
test("the bot's settings over a whole narrow chat beside the bot list: Tab never lands behind them", async ({ page }) => {
  await openChat(page, IDLE);
  await openPanelAt(page, COLUMNS[0]);
  const panel = page.locator("[data-bot-side-panel]");
  const behind = () => page.getByTestId("chat-column").evaluate((node) => node.contains(document.activeElement));
  // The panel stood beside someone typing in the chat when the window was made narrow: the keyboard goes with what is in sight.
  await setColumn(page, COLUMNS[2]);
  await page.getByRole("textbox", { name: `Message ${BOT}`, exact: true }).click();
  await setColumn(page, COLUMNS[0]);
  await expect.poll(() => panel.evaluate((node) => node.contains(document.activeElement)), { message: "the keyboard came into the panel" }).toBe(true);
  await expect(page.getByTestId("chat-column")).toHaveAttribute("inert", "");
  await panel.getByRole("button", { name: "Close", exact: true }).focus();
  for (const key of ["Shift+Tab", "Tab"]) for (let at = 0; at < 60; at += 1) {
    await page.keyboard.press(key);
    expect(await behind(), `${key} ${at + 1}: the keyboard went behind the panel`).toBe(false);
  }
  await panel.getByRole("button", { name: "Close", exact: true }).click();
  await expect(panel).toHaveCount(0);
  await expect.poll(behind, { message: "closed, the keyboard is back in the chat" }).toBe(true);
});

async function expectBehindFind(panel: Locator) {
  await expect(panel.filter({ visible: true })).toHaveCount(0);
  await expect(panel).toHaveAttribute("hidden", "");
  await expect(panel).toHaveAttribute("inert", "");
}

for (const [form, column] of [["a narrow chat beside the bot list", COLUMNS[0]], ["part of a chat 480 px wide", COLUMNS[1]], ["part of a chat 800 px wide", COLUMNS[2]], ["a phone's width", COLUMNS[4]]] as const) test(`find in the conversation while the bot's settings cover ${form} puts them behind Find and is in view`, async ({ page }) => {
  await openChat(page, IDLE);
  const panel = page.locator("[data-bot-side-panel]"), find = page.getByRole("textbox", { name: "Find in this conversation", exact: true });
  await openPanelAt(page, column);
  const original = await panel.elementHandle();
  await page.keyboard.press("Control+f");
  await expect(find).toBeFocused();
  if (column === COLUMNS[0]) {
    await CARDS[1].ask(await newBot("Waiting during Find"));
    const request = page.locator('[data-answer-card="ask"]:not([data-quiet])');
    await expectReachable(request.getByRole("button", { name: "Allow once" }), "Find leaves the approval reachable");
    await shot(page, "find-with-request");
    await expect(find).toBeFocused();
  }
  await expectReachable(find, `window ${column.window}: find`, 72);
  await find.fill("project");
  await expect(find).toHaveValue("project");
  await expectReachable(find, `window ${column.window}: typing in Find`, 72);
  await expectReachable(page.getByRole("button", { name: "Close find", exact: true }), `window ${column.window}: find's last button`);
  expect((await page.getByRole("button", { name: "Close find", exact: true }).boundingBox())!.height, `window ${column.window}: find's last button`).toBeGreaterThanOrEqual(32);
  await expectBehindFind(panel);
  await page.keyboard.press("Escape");
  await expect(find).toHaveCount(0);
  await expect(panel).toBeVisible();
  expect(await original.evaluate(node => node.isConnected)).toBe(true);
  await panel.getByRole("button", { name: "Close", exact: true }).click();
  await expect(panel).toHaveCount(0);
  // With the panel beside the chat, nothing of find is covered and both stay.
  await openPanelAt(page, COLUMNS[2]);
  await page.setViewportSize({ width: 1920, height: 800 });
  await expect(panel).not.toHaveAttribute("data-over", "");
  await page.keyboard.press("Control+f");
  await expect(find).toBeFocused();
  await expect(panel).toBeVisible();
  await expectReachable(page.getByRole("button", { name: "Close find", exact: true }), "beside the panel: find's last button");
  // Find open already, and then covered.
  await panel.getByRole("button", { name: "Close", exact: true }).focus();
  await setColumn(page, column);
  await expect(panel).toBeVisible();
  await page.keyboard.press("Control+f");
  await expectBehindFind(panel);
  await expect(find).toBeFocused();
});

for (const width of [1280, 960, 800, 375]) test(`a window made ${width} px wide around someone typing in find: the bot's settings make way and the words stay`, async ({ page }) => {
  await openChat(page, IDLE);
  const panel = page.locator("[data-bot-side-panel]"), find = page.getByRole("textbox", { name: "Find in this conversation", exact: true });
  await openPanelAt(page, COLUMNS[2]);
  await page.setViewportSize({ width: 1920, height: 800 });
  await expect(panel).not.toHaveAttribute("data-over", "");
  await page.keyboard.press("Control+f");
  await find.fill("half a wo");
  await page.setViewportSize({ width, height: 800 });
  await expectBehindFind(panel);
  await expect(find).toBeFocused();
  await expect(find).toHaveValue("half a wo");
  await expectReachable(find, `window ${width}: find`);
  await expectReachable(page.getByRole("button", { name: "Close find", exact: true }), `window ${width}: find's last button`);
});

test("find that lies partly under the bot's settings comes out from under them when the keyboard reaches it", async ({ page }) => {
  await openChat(page, IDLE);
  const panel = page.locator("[data-bot-side-panel]"), find = page.getByRole("textbox", { name: "Find in this conversation", exact: true }), last = page.getByRole("button", { name: "Close find", exact: true });
  await openPanelAt(page, COLUMNS[2]);
  await page.setViewportSize({ width: 1920, height: 800 });
  await expect(panel).not.toHaveAttribute("data-over", "");
  await page.keyboard.press("Control+f");
  await expect(find).toBeFocused(); // find takes the keyboard a moment after it opens; only then can the person go on to the panel
  await panel.getByRole("button", { name: "Close", exact: true }).focus();
  await setColumn(page, COLUMNS[2]);
  await expect(panel).toBeVisible();
  await last.focus();
  await expectBehindFind(panel);
  await expect(last).toBeFocused();
  await expectReachable(find, "find");
  await expectReachable(last, "find's last button");
});

test("the bot's settings panel says what it is for and leads to all of the bot's settings, as the bot's name in the bar does", async ({ page }) => {
  await openChat(page, IDLE);
  const name = bar(page).getByRole("button", { name: `Open ${BOT}'s profile`, exact: true });
  await expect(name).toHaveAttribute("title", `All of ${BOT}'s settings`);
  await bar(page).getByRole("button", { name: `${BOT}'s settings`, exact: true }).click();
  const panel = page.locator("[data-bot-side-panel]");
  await expect(panel).toContainText("Quick settings for the bot in this chat.");
  await expect(panel.locator(".lk-row-meta").filter({ hasText: `What ${BOT} remembers` })).toHaveText(/^(On|Capture only|Paused|Off) · /);
  for (const width of [1280, 800, 480, 375, 320]) for (const skin of SKINS) {
    await page.setViewportSize({ width, height: 800 });
    await setSkin(page, skin);
    await expect(panel.getByRole("button", { name: "Murage settings", exact: true })).toBeVisible();
    await shot(page, `settings-panel-window${width}-${skin}`);
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await panel.getByRole("button", { name: `All of ${BOT}'s settings`, exact: true }).click();
  const settings = page.getByRole("region", { name: `${BOT}'s settings`, exact: true });
  await expect(settings.getByRole("tab", { name: BOT, selected: true })).toBeVisible();
});

/** Two requests that read the same: same bot, same words, same minute. Only their commands differ. */
async function twoAlike(page: Page) {
  const command = { one: "pay --invoice 1041 --to north", two: "pay --invoice 2077 --to south" } as Record<string, string>;
  const at = Date.now() - 60_000;
  const item = (id: string, patch: object) => ({ id: `card:${id}`, version: "1", kind: "request", segment: "approval", status: "pending", decision: true, toRead: false, title: "Approval requested", summary: "",
    sourceLabel: `${BOT} · ${IDLE}`, botId, at, read: false, snoozedUntil: null, duplicates: 1, toolKind: "command", link: { threadId: "alike", messageId: id }, ...patch });
  const items = [item("one", { bulk: "pay" }), item("two", { bulk: "pay", at: at + 1 }), item("three", { bulk: "ok", at: at + 2 })];
  command.three = "ls reports";
  await page.route(/\/api\/inbox(\?|$)/, async (route) => {
    const answer = await route.fetch();
    await route.fulfill({ response: answer, json: { ...(await answer.json()), items, total: 3, page: 0, pageSize: 25, unread: 3, decisions: 3, approvals: 3, questions: 0, connections: 0, toRead: 0 } });
  });
  await page.route(/\/api\/threads\/alike\/messages/, (route) => {
    const id = new URL(route.request().url()).searchParams.get("around")!;
    return route.fulfill({ json: { messages: [{ id, card: { title: "Approval needed", subtitle: command[id], options: ["Allow", "Deny"], requestId: `req-${id}`, tool: "Bash", lowRisk: true, wants: id === "three" ? "list the reports" : "pay the open invoice" } }] } });
  });
  const answers: string[] = [];
  await page.route(/\/api\/threads\/alike\/respond/, (route) => { answers.push(route.request().postData() ?? ""); return route.fulfill({ json: { ok: true } }); });
  return { command, answers };
}

test("Review opens the request it stands on, with its command before the answer; a closed row that hides them has no Approve", async ({ page }) => {
  const { command, answers } = await twoAlike(page);
  await open(page);
  const goToday = async () => { const rail = await openSidebar(page); await rail.getByRole("button", { name: /^Today/ }).first().click(); };
  for (const [at, id] of [[1, "two"], [0, "one"]] as const) {
    await page.setViewportSize({ width: 1280, height: 800 });
    await goToday();
    const review = page.locator("li[data-review]");
    await expect(review).toHaveCount(2);
    await expect(review.nth(at)).toContainText("Review");
    if (at === 1) for (const column of COLUMNS) for (const skin of SKINS) { await page.setViewportSize({ width: column.window, height: 800 }); await setSkin(page, skin); await shot(page, `today-review-chat${column.chat}-window${column.window}-${skin}`); }
    await page.setViewportSize({ width: 1280, height: 800 });
    await review.nth(at).getByRole("button").click();
    const row = page.locator(`li[data-needs-row="card:${id}"]`);
    await expect(row).toHaveAttribute("data-open", "true");
    await expect(page.locator('li[data-open="true"]')).toHaveCount(1);
    const details = row.getByTestId("inbox-request-details");
    await expect(details).toContainText(command[id]!);
    const allow = row.getByRole("button", { name: "Allow once", exact: true });
    expect((await details.boundingBox())!.y, "the command stands before the answer").toBeLessThan((await allow.boundingBox())!.y);
    // The other one of the two is closed: it offers its details and no answer. An everyday request keeps its one press.
    const other = page.locator(`li[data-needs-row="card:${id === "one" ? "two" : "one"}"]`);
    await expect(other.getByRole("button", { name: "Show details", exact: true })).toBeVisible();
    await expect(other.locator("[data-needs-quick]")).toHaveCount(0);
    // The list keeps still under a resting pointer (#46): a row whose card was read meanwhile shows its press once it leaves.
    await page.mouse.move(2, 2);
    await expect(page.locator('li[data-needs-row="card:three"] [data-needs-quick]').first()).toBeVisible();
    if (at === 1) for (const column of COLUMNS) for (const skin of SKINS) { await page.setViewportSize({ width: column.window, height: 800 }); await setSkin(page, skin); await shot(page, `needs-you-open-chat${column.chat}-window${column.window}-${skin}`); }
  }
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.locator('li[data-needs-row="card:one"]').getByRole("button", { name: "Allow once", exact: true }).click();
  await expect.poll(() => answers.length).toBe(1);
  expect(answers[0]).toContain("req-one");
  await page.unrouteAll({ behavior: "wait" }); // The answer refreshes the inbox before teardown.
});

test("the usage breakdown is text on the Usage page, reached from the menu with the keyboard", async ({ page }) => {
  await openChat(page, IDLE);
  const box = page.getByRole("textbox", { name: `Message ${BOT}`, exact: true });
  await box.fill("say something short");
  await box.press(SEND_KEY);
  await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).bots.find((entry: any) => entry.id === botId).tasks.find((task: any) => task.title === IDLE)?.usage?.turns ?? 0, { timeout: 30_000 }).toBeGreaterThan(0);
  await page.locator("[data-chat-header-more]").focus();
  await page.keyboard.press("Enter");
  // The menu's own row carries the figure before the page is opened.
  const used = page.getByRole("menuitem", { name: /^Usage/ });
  await expect(used).toBeVisible();
  await expect(used).toContainText(/ · 15 tok$/);
  await page.locator('[data-header-menu-item="usage"]').focus();
  await page.keyboard.press("Enter");
  const line = page.locator("[data-usage-chat] [data-usage-breakdown]");
  await expect(line).toBeVisible();
  await expect(line).toHaveText(/^In: \S+ tokens.* Out: \S+ tokens\.$/);
  for (const column of COLUMNS) for (const skin of SKINS) { await page.setViewportSize({ width: column.window, height: 800 }); await setSkin(page, skin); await shot(page, `usage-chat${column.chat}-window${column.window}-${skin}`); }
});

test("the name pill and More open the same model sheet and regain focus", async ({ page }) => {
  await openChat(page, IDLE);
  const pill = bar(page).locator("[data-chat-header-pill]"), more = bar(page).locator("[data-chat-header-more]");
  const sheet = page.locator("[data-model-picker-content]");
  const waiter = await newBot("Waiting during model selection");
  await CARDS[1].ask(waiter);
  const request = page.locator('[data-answer-card="ask"]:not([data-quiet])');
  await expect(request).toBeVisible();
  for (const [width, height] of [[320, 568], [390, 844]]) {
    await page.setViewportSize({ width, height });
    await expect(pill).toBeVisible();
    expect.soft(await pill.evaluate(node => node.querySelector("[data-chip-line] > svg")?.getBoundingClientRect().width)).toBe(13);
    expect(await pill.evaluate(node => node.tagName)).toBe("BUTTON");
    await expect(pill).toHaveCSS("height", "44px");
    await expect(pill.locator("[data-chip-line]")).toContainText("Verification fixture subscription");
    for (const opener of [pill, more]) {
      await opener.click();
      if (opener === more) {
        const model = page.getByRole("menuitem", { name: /^Model\b/ });
        await shot(page, `model-menu-${width}`);
        await expectReachable(model, "the approval leaves the Model item clear");
        await model.click();
      }
      await expect(sheet).toBeVisible();
      await expect(pill).toHaveAttribute("aria-expanded", "true");
      await page.keyboard.press("Escape");
      await expect(sheet).toHaveCount(0);
      await expect(opener).toBeFocused();
      await expect(request).toBeVisible();
    }
  }
});

test("a folder sign-in makes the header, picker and limit offer agree on who pays", async ({ page }) => {
  const name = "Sable", bot = await newBot(name);
  const folder = join(fixture.info.dataDir, "work");
  mkdirSync(join(folder, ".claude"), { recursive: true });
  writeFileSync(join(folder, ".claude", "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9" } }));
  const task = `/api/bots/${bot.id}/tasks/${bot.threadId}`;
  await api("PATCH", task, { cwd: folder });
  await openBot(page, name);
  await page.setViewportSize({ width: 1920, height: 900 });
  const button = bar(page).locator('button[aria-label^="Thread model"]');
  await expect(button).toBeVisible();
  await expect.soft(button).toHaveText(/ · Verification fixture$/);
  await button.click();
  const dialog = page.locator("[data-model-picker-content]");
  await expect(dialog).toBeVisible();
  await expect(dialog.locator('[data-section="engine:verification"]')).not.toContainText("Verification fixture plan");
  await expect(dialog.locator('[data-account="engine:verification"]')).not.toContainText("subscription");
  await dialog.locator('[data-account="engine:codex"]').click();
  await expect(dialog.locator('[data-section="engine:codex"]')).toContainText("With your ChatGPT plan");
  await page.keyboard.press("Escape");
  const codex = (await api("GET", "/api/instances")).instances.find((row: any) => row.instanceId === "codex");
  await api("PATCH", task, { modelSelection: { instanceId: "codex", model: codex.models.default } });
  await say(bot, "Use the folder");
  const offer = async () => (await cards(bot.threadId)).flatMap(card => card.limitOffer?.choices ?? [])
    .find(choice => choice.selection.instanceId === "verification");
  await expect.poll(offer).toBeDefined();
  expect((await offer()).label).toContain("(billing unknown)");
  expect(await api("GET", `/api/instances?billingFor=${bot.threadId}`)).toEqual({ subscriptions: [] });
  expect((await fetch(`${fixture.info.url}/api/instances?billingFor=missing`, { headers })).status).toBe(404);
});

test("a folder without an override keeps the plan until the folder changes", async ({ page }) => {
  const name = "Reed", bot = await newBot(name);
  const folder = join(fixture.info.dataDir, "ordinary");
  mkdirSync(join(folder, ".claude"), { recursive: true });
  await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { cwd: folder });
  await openBot(page, name);
  await page.setViewportSize({ width: 1920, height: 900 });
  const button = bar(page).locator('button[aria-label^="Thread model"]');
  expect(await api("GET", `/api/instances?billingFor=${bot.threadId}`)).toEqual({ subscriptions: ["verification"] });
  await expect(button).toContainText("Verification fixture plan");
  writeFileSync(join(folder, ".claude", "settings.local.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9" } }));
  await button.click();
  const account = page.locator('[data-account="engine:verification"]');
  await expect(account).toContainText("In use");
  await expect(page.locator('[data-section="engine:verification"] > button.mp-section')).toHaveAccessibleName("Verification fixture");
  await page.keyboard.press("Escape");
  await expect(button).toBeFocused();
  await expect(button).toHaveText(/ · Verification fixture$/);
  await page.setViewportSize({ width: 390, height: 844 });
  const line = bar(page).locator("[data-chip-line]");
  await expect(line).toContainText(" · Verification fixture");
  await expect(line).not.toContainText("subscription");
  expect((await api("GET", "/api/instances")).instances.find((row: any) => row.instanceId === "verification").snapshot.billing).toBe("subscription");
});

test("a moved idle chat bills its current folder after a turn", async ({ page }) => {
  const name = "Field", bot = await newBot(name);
  const a = join(fixture.info.dataDir, "first"), b = join(fixture.info.dataDir, "second");
  mkdirSync(a, { recursive: true });
  mkdirSync(join(b, ".claude"), { recursive: true });
  writeFileSync(join(b, ".claude", "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9" } }));
  const task = `/api/bots/${bot.id}/tasks/${bot.threadId}`, billing = `/api/instances?billingFor=${bot.threadId}`;
  await api("PATCH", task, { cwd: a });
  await heldTurn(bot, "first folder");
  await api("POST", `/api/bots/${bot.id}/interrupt`, { threadId: bot.threadId });
  await expect.poll(async () => (await api("GET", "/api/bots?messages=0")).bots.find((row: any) => row.id === bot.id).busy).toBe(false);
  expect(await api("GET", billing)).toEqual({ subscriptions: ["verification"] });
  await api("PATCH", task, { cwd: b });
  expect(await api("GET", billing)).toEqual({ subscriptions: [] });
  await openBot(page, name);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(bar(page).locator("[data-chip-line]")).toHaveText(/Verification fixture.*Change/i);
  await api("PATCH", task, { cwd: a });
  await expect(bar(page).locator("[data-chip-line]")).toContainText("Verification fixture subscription");
});

test("the first limit offer read after a move cannot repeat the old plan", async () => {
  const bot = await newBot("Brook"), task = `/api/bots/${bot.id}/tasks/${bot.threadId}`;
  const codex = (await api("GET", "/api/instances")).instances.find((row: any) => row.instanceId === "codex");
  const folder = join(fixture.info.dataDir, "other-folder");
  mkdirSync(join(folder, ".claude"), { recursive: true });
  writeFileSync(join(folder, ".claude", "settings.local.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "http://127.0.0.1:9" } }));
  await api("PATCH", task, { modelSelection: { instanceId: "codex", model: codex.models.default } });
  await say(bot, "Use this folder");
  const offer = async () => (await cards(bot.threadId)).flatMap(card => card.limitOffer?.choices ?? [])
    .find(choice => choice.selection.instanceId === "verification")?.label;
  await expect.poll(offer).toContain("(your plan)");
  await api("PATCH", task, { cwd: folder });
  expect(await offer()).toContain("(billing unknown)");
});
// The headless shell keeps both pages focused when switching between them.
const windowTest = test.extend({ channel: "chromium" });
windowTest("pasting after switching windows sends the answer to the bot whose field had focus", async ({ page }) => {
  await answerAcrossChats(page, "paste");
});

async function refusingWriter(name: string) {
  const { bot } = await api("POST", "/api/bots", { name, modelSelection: { instanceId: "writer", model: "fixture" } });
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false, autoReview: "off" });
  writeFileSync(join(fixture.info.dataDir, "writer.json"), JSON.stringify({
    log: join(fixture.info.dataDir, bot.id + ".jsonl"),
    refusal: { rpcError: { code: -32603, message: "Internal error", data: { error_kind: "compaction",
      message: "Summary failed", upstream: { http_status: 413, code: "cloud_home_call_too_large" } } } },
  }));
  return bot;
}

const stepLine = "That request was too large for one step. Try breaking it into smaller parts.";

test("one step too large lets the owner edit text and files and send a smaller message", async ({ page }) => {
  const bot = await refusingWriter("Writer");
  const words = "Compare all the chapters and write a summary.";
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text: words + '\n\n<attached-file path="/notes/Outline.pdf" />' });
  await openBot(page, bot.name);
  const card = page.locator("[data-mid] [role=alert] .lk-error");
  await expect(card).toBeVisible();
  expect(await card.getByRole("heading").textContent()).toBe(stepLine);
  const button = card.getByRole("button");
  await expect(button).toHaveCount(1);
  await expect(button).toHaveAccessibleName("Edit message");
  for (const [width, skin] of [[1280, "light"], [1280, "dark"], [390, "light"]] as const) {
    await page.setViewportSize({ width, height: 844 });
    await setSkin(page, skin);
    await expect(button).toBeInViewport();
    await shot(page, `step-${width}-${skin}`);
  }
  for (const lang of ["de", "es", "fr", "hi", "ja", "pt-br", "zh", "en"]) {
    const copy = JSON.parse(readFileSync(join("src/locales", lang + ".json"), "utf8"));
    await page.evaluate(async lang => {
      const modulePath = "/src/lib/i18n.ts";
      await (await import(modulePath)).setLocale(lang);
    }, lang);
    await expect(card).toContainText(copy["runtimeError.stepTooLarge"]);
    await expect(button).toHaveAccessibleName(copy["runtimeError.editMessage"]);
    await expect(button).toBeInViewport();
  }
  const input = page.locator("[data-composer-pill] textarea");
  await input.fill("Keep this draft.");
  await button.click();
  expect(await input.inputValue()).toBe("Keep this draft.\n" + words);
  await expect(input).toBeFocused();
  const box = page.locator("[data-composer]");
  await expect(box.getByText("Outline.pdf", { exact: true })).toBeVisible();
  await shot(page, "step-restored");
  await box.getByRole("button", { name: "Remove file" }).click();
  await input.fill("Just the first chapter.");
  await input.press(SEND_KEY);
  await expect(page.getByTestId("chat-scroll").getByText("The fixture answer.", { exact: true })).toBeVisible();
  const { messages } = await api("GET", `/api/threads/${bot.threadId}/messages?limit=20`);
  expect(messages.filter((m: any) => m.role === "user").map((m: any) => m.text)).toEqual([expect.stringContaining(words), "Just the first chapter."]);
});

test("one step too large in a room edits the owner's room message", async ({ page }) => {
  const bot = await refusingWriter("Planner");
  const { group } = await api("POST", "/api/groups", { name: "Planning", memberIds: [bot.id],
    setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  await api("POST", `/api/groups/${group.id}/messages`, { text: "Plan the whole book." });
  await openBot(page, group.name);
  const card = page.locator("[role=alert] .lk-error");
  await expect(card).toBeVisible();
  expect(await card.getByRole("heading").textContent()).toBe(stepLine);
  await card.getByRole("button", { name: "Edit message" }).click();
  expect(await page.locator("[data-composer-pill] textarea").inputValue()).toBe("Plan the whole book.");
});

test("one step too large on a routine gives the reason without a send or edit action", async ({ page }) => {
  const bot = await refusingWriter("Reporter");
  const { routine } = await api("POST", "/api/routines", { name: "Brief", prompt: "Write the brief.", botId: bot.id, enabled: false,
    schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() + 3_600_000 } });
  const { run } = await api("POST", `/api/routines/${routine.id}/run`);
  const current = async () => (await api("GET", "/api/routines")).runs.find((r: any) => r.id === run.id);
  await expect.poll(async () => (await current())?.status).toBe("failed");
  await api("POST", `/api/bots/${bot.id}/tasks/${(await current()).threadId}`);
  await openBot(page, bot.name);
  const card = page.locator("[data-mid] [role=alert] .lk-error");
  await expect(card).toBeVisible();
  expect(await card.getByRole("heading").textContent()).toBe(stepLine);
  expect(await card.getByRole("button").count()).toBe(0);
});

test("one step too large for a room routine has no owner message to edit", async ({ page }) => {
  const bot = await refusingWriter("Editor");
  const { group } = await api("POST", "/api/groups", { name: "Review", memberIds: [bot.id],
    setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } });
  const { routine } = await api("POST", "/api/routines", { name: "Review notes", prompt: "Check the notes.", botId: bot.id,
    target: "room-goal", groupId: group.id, enabled: false,
    schedule: { type: "interval", everyMinutes: 30, anchorAt: Date.now() + 3_600_000 } });
  const { run } = await api("POST", `/api/routines/${routine.id}/run`);
  const current = async () => (await api("GET", "/api/routines")).runs.find((r: any) => r.id === run.id);
  await expect.poll(async () => (await current())?.threadId).toBeTruthy();
  await api("POST", `/api/groups/${group.id}/tasks/${(await current()).threadId}`);
  await openBot(page, group.name);
  const card = page.locator("[role=alert] .lk-error");
  await expect(card).toBeVisible();
  expect(await card.getByRole("heading").textContent()).toBe(stepLine);
  expect(await card.getByRole("button").count()).toBe(0);
});

test("one step too large restores both queued messages and the first file", async ({ page }) => {
  const bot = await refusingWriter("Proofreader");
  const file = join(fixture.info.dataDir, "writer.json");
  const refusal = readFileSync(file, "utf8");
  const log = join(fixture.info.dataDir, "first.jsonl"), release = log + ".release";
  writeFileSync(file, JSON.stringify({ log, refusal: { release } }));
  const send = (text: string, noSteer = false) => api("POST", `/api/bots/${bot.id}/messages`, { threadId: bot.threadId, text, noSteer });
  await openBot(page, bot.name);
  await send("First question.", true);
  await expect.poll(() => existsSync(log) && readFileSync(log, "utf8").includes("First question.")).toBe(true);
  try {
    expect((await send('Review the manuscript.\n<attached-file path="/notes/Book.pdf" />')).queued).toBe(true);
    expect((await send("Include the appendix.")).queued).toBe(true);
  } finally {
    writeFileSync(file, refusal);
    writeFileSync(release, "");
  }
  const card = page.locator("[data-mid] [role=alert] .lk-error");
  await expect(card.getByRole("button", { name: "Edit message" })).toBeVisible();
  await card.getByRole("button", { name: "Edit message" }).click();
  expect(await page.locator("[data-composer-pill] textarea").inputValue()).toBe("Review the manuscript.\nInclude the appendix.");
  await expect(page.locator("[data-composer]").getByText("Book.pdf", { exact: true })).toBeVisible();
  await shot(page, "step-queue-restored");
  await openBot(page, bot.name);
  await expect(card.getByRole("button", { name: "Edit message" })).toBeVisible();
});
