// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The Health screen in the one look (1.0.27): the answer first with one button, then what else is to fix and what was
// checked, at every width, in both skins and in a long language. The real page and sidebar on a fake server.
// LOOK_SHOTS=<dir> also keeps a picture of every state.
import { mkdirSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { createServer, type ViteDevServer } from "vite";
import { safeWipeSync } from "../../server/testing/safe-wipe.mjs";
import { LOOK_WIDTHS, checkLook } from "./look-rules";
import { expect, test, type Page } from "./page-error-guard";
import tailwindcss from "./scoped-tailwind";

const root = fileURLToPath(new URL("../../", import.meta.url));
let vite: ViteDevServer, origin: string, cache: string;
test.beforeAll(async () => {
  cache = mkdtempSync(join(tmpdir(), "murage-look-health-"));
  vite = await createServer({
    configFile: false, root, cacheDir: cache, envFile: false, resolve: { alias: { "@": join(root, "src") } },
    server: { host: "127.0.0.1", watch: null, hmr: false },
    plugins: [react(), tailwindcss(), { name: "look-health-page", configureServer(server) { server.middlewares.use((req, res, next) => {
      if (!req.url?.startsWith("/__look-health")) return next();
      res.setHeader("content-type", "text/html");
      void server.transformIndexHtml("/__look-health", '<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><style>html,body,#root{margin:0;height:100%}</style><body><div id="root"></div><script type="module" src="/src/e2e/look-health-fixture.tsx"></script></body></html>').then((html) => res.end(html), next);
    }); } }],
  });
  await vite.listen(0);
  const address = vite.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("No fixture port");
  origin = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => { await vite?.close(); if (cache) safeWipeSync(cache); });

const HOUR = 3_600_000, MIN = 60_000;
const bot = (id: string, name: string, section: string, extra: object = {}) => ({ id, name, color: "blue", threadId: `t-${id}`, modelSelection: { instanceId: "claude", model: "m" }, tasks: [], messages: [], description: "", title: "", section, ...extra });
const BOTS = [bot("sable", "Sable", "", { chiefOfStaff: true, chiefScope: "workspace" }), bot("moss", "Moss", "Operations"), bot("wren", "Wren", "Sales"), bot("ash", "Ash", "Studio")];
const row = (id: string, label: string, state: string, usedBy = 0, extra: object = {}) => ({ id, label, state, line: "", usedBy, ...extra });
const others = () => ["Cursor", "Gemini", "Grok", "Kimi", "Pi", "Droid"].map((label, i) => row(label.toLowerCase(), label, i % 3 ? "missing" : "signed-out"));
const issue = (n: number, titleKey: string, now: number) => ({ fingerprint: String(n).padStart(64, "0"), titleKey, count: n, firstSeenAt: now - 30 * HOUR, lastSeenAt: now - HOUR, state: "open", metrics: {} });

type State = "ok" | "look" | "act" | "na" | "offline" | "loading" | "notes" | "full";
interface Served { engine: unknown; summary: { status: number; body: unknown }; open: unknown[]; closed: unknown[]; backup: Record<string, unknown> }
/** What the server and the desktop answer in each state of the design. */
function serve(state: State): Served {
  const now = Date.now();
  const claude = state === "act" || state === "full" ? row("claude", "Claude", "signed-out", 38) : row("claude", "Claude", "ready", 38);
  const engines = [row("fuigo", "Fuigo", "ready", 0, { fuigo: true }), claude, ...(state === "act" || state === "full" ? [row("codex", "Codex", "ready", 2)] : []), ...others()];
  const engine = { engines, primary: claude, defaultId: "claude", flux: "ok", fluxInfo: { spendPct: state === "full" ? 91 : state === "look" ? 62 : 0, expires: null }, fuigoVersion: "1.0.53", checkedAt: now };
  const keys = { act: ["health.backup.not-protected", "health.extraction.unusable-replies"], look: ["health.backup.overdue"], notes: ["health.deletion.still-pending", "health.resets.loop"],
    full: ["health.backup.not-protected", "health.io-pressure.sustained-writes", "health.dispatch.exhausted-turns", "health.extraction.unusable-replies", "health.resets.loop"] } as Partial<Record<State, string[]>>;
  const open = (keys[state] ?? []).map((key, i) => issue(i + 1, key, now));
  const view = { schemaVersion: 1, publishedAt: now, storeRevision: 1, rows: [], summary: { openCount: open.length, highestSeverity: null, topTitleKey: null, lastCheckedAt: now - 5 * MIN, lastCompleteCheckAt: now - 5 * MIN, coverage: "complete", scanner: "running", recoveredCount: 0, moreCount: 0 } };
  const closed = state === "ok" || state === "act" ? ["health.backup.overdue", "health.resets.loop", "health.coverage.stats-stale"].map((key, i) => ({ ...issue(i + 1, key, now), state: "resolved", resolution: "observed-recovery", resolvedAt: now - 5 * HOUR })) : [];
  return {
    engine, open, closed,
    summary: state === "na" ? { status: 200, body: { status: "waiting", view: null, backgroundChecksRetired: true } } : state === "offline" ? { status: 500, body: {} } : { status: 200, body: { status: "ready", view, digest: null } },
    backup: { supported: true, enabled: true, pending: false, revision: 1, phase: "idle", refs: { installationRef: "i", destinationRef: "d", recoveryRef: "r" }, binding: "current", file: "there", lastAttempt: "succeeded", dueBy: now + (state === "act" || state === "full" ? -HOUR : 9 * HOUR), lastSkipped: { count: 0, items: [], bots: {} }, schedule: { enabled: true, catchupMs: 12 * HOUR, installationRef: "i", destinationRef: "d", recoveryRef: "r" }, lastVerified: { installationRef: "i", destinationRef: "d", verifiedAt: now - (state === "act" || state === "full" ? 90 : state === "look" ? 30 : 3) * HOUR, bytes: 1 } },
  };
}

const main = (page: Page) => page.getByRole("main", { name: /Health|Zustand/ });
const level = (page: Page) => page.locator("[data-health-level]");
interface Options { width?: number; height?: number; skin?: string; lang?: string; noside?: boolean; served?: Served }
async function open(page: Page, state: State, { width = 1440, height = 900, skin = "dark", lang = "en", noside = false, served = serve(state) }: Options = {}) {
  await page.setViewportSize({ width, height });
  await page.addInitScript((status) => {
    localStorage.setItem("help.seen.chat.level-chip", "1");
    Object.defineProperty(window, "muragebox", { configurable: true, value: { platform: "darwin", desktopSurfaceSecret: "fake-proof", backupSchedule: { status: async () => status, runNow: async () => { status.pending = true; status.phase = "capturing"; return status; } } } });
    Object.defineProperty(window, "EventSource", { configurable: true, value: class { onopen: unknown; onerror: unknown; onmessage: unknown; addEventListener() {} removeEventListener() {} close() {} } });
  }, served.backup);
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    const json = (body: unknown, status = 200) => route.fulfill({ status, json: body as object });
    if (state === "loading" && /engine-health|sentinel/.test(url.pathname)) return; // never answered
    switch (url.pathname) {
      case "/api/desktop-secret": return json({ secret: "fake-proof" });
      case "/api/engine-health": return json(served.engine);
      case "/api/sentinel/summary": return json(served.summary.body, served.summary.status);
      case "/api/sentinel/issues": return served.summary.status === 200 && (served.summary.body as { view: unknown }).view ? json({ ok: true, storeRevision: 1, items: url.searchParams.get("state") === "open" ? served.open : served.closed, next: null }) : json({ ok: false, reason: "unavailable" }, 503);
      case "/api/bots": return json({ bots: BOTS, groups: [], computerControl: {} });
      case "/api/config": return json({ surface: "desktop", features: {}, rooms: { turnTimeoutMinutes: 5 }, profile: { name: "Alex", email: "" } });
      case "/api/instances": return json({ instances: [] });
      case "/api/routines": return json({ routines: [], runs: [] });
      default: return json({});
    }
  });
  await page.goto(`${origin}/__look-health?skin=${skin}&lang=${lang}${noside ? "&noside" : ""}`);
  await expect(main(page)).toBeVisible({ timeout: 40_000 });
  if (state === "loading") await expect(main(page).locator(".lk-skel").first()).toBeVisible();
  else await expect(level(page)).not.toHaveAttribute("data-health-level", "unknown", { timeout: 20_000 });
  await expect(main(page).getByRole("button", { name: /Close|schließen/ })).toBeVisible();
}

/** No words are cut off: every line of text lies inside its button, its row and its card, not only inside the page. */
async function noCutWords(page: Page) {
  const cut = await main(page).evaluate((el) => {
    const out: string[] = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const node = walker.currentNode, holder = node.parentElement!;
      if (!node.textContent?.trim() || !holder.getClientRects().length || holder.closest(".sr-only, [data-box-head]")) continue;
      const range = document.createRange();
      range.selectNodeContents(node);
      for (let box: HTMLElement | null = holder; box && box !== el && !box.matches("[data-box-body]"); box = box.parentElement) {
        if (getComputedStyle(box).overflow === "visible" && !box.matches(".lk-btn, .lk-badge, .lk-item, .lk-answer, .lk-notice")) continue;
        const edge = box.getBoundingClientRect();
        for (const line of range.getClientRects()) if (line.right > edge.right + 1 || line.left < edge.left - 1 || line.bottom > edge.bottom + 2 || line.top < edge.top - 2) { out.push(`"${node.textContent.trim().slice(0, 50)}" in ${box.className}`); break; }
      }
    }
    return [...new Set(out)];
  });
  expect(cut, `no words cut at ${page.viewportSize()?.width}px`).toEqual([]);
}

const SHOTS = process.env.LOOK_SHOTS;
async function shot(page: Page, name: string) {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await page.waitForTimeout(250);
  await page.screenshot({ path: join(SHOTS, `${name}.png`) });
}

const LEVEL: Partial<Record<State, string>> = { ok: "ok", look: "watch", act: "act", na: "partial", offline: "unread", notes: "ok", full: "act" };
for (const state of ["ok", "look", "act", "na", "offline", "loading", "notes", "full"] as const) {
  test(`${state}: the rules hold at every width and in both skins`, async ({ page }) => {
    await open(page, state);
    if (LEVEL[state]) await expect(level(page)).toHaveAttribute("data-health-level", LEVEL[state]!);
    for (const skin of ["dark", "light"]) {
      await page.evaluate((value) => { document.documentElement.dataset.skin = value; }, skin);
      for (const width of LOOK_WIDTHS) {
        await page.setViewportSize({ width, height: width === 2200 ? 1240 : width === 390 ? 844 : 900 });
        await checkLook(page, main(page));
        await noCutWords(page);
        await main(page).locator("[data-box-body]").evaluate((el) => { el.scrollTop = 0; });
        await shot(page, `health-${state}-${skin}-${width}`);
      }
    }
  });
}

test("the narrow German check card fits its full heading and timestamp", async ({ page }) => {
  await open(page, "act", { lang: "de", width: 320 });
  const title = main(page).getByText("Was geprüft wurde", { exact: true });
  await expect(title).toBeVisible();
  await expect(main(page).locator(".lk-card-head").filter({ hasText: "Was geprüft wurde" }).locator(".lk-card-aside")).toBeVisible();
  expect(await title.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

for (const state of ["look", "act", "na", "full"] as const) test(`${state} in German: no words are cut from 320 px up, with every row open`, async ({ page }) => {
  await open(page, state, { lang: "de" });
  const closed = main(page).locator(".lk-row-hit[aria-expanded=false]");
  for (let left = await closed.count(); left > 0; left--) await closed.first().click();
  await expect(closed).toHaveCount(0);
  for (const width of [320, 360, ...LOOK_WIDTHS, 1000]) {
    await page.setViewportSize({ width, height: 900 });
    await checkLook(page, main(page));
    await noCutWords(page);
    if (width === 320) await shot(page, `health-${state}-german-320`);
  }
});

test("the page follows the room it has: the sidebar's width counts, not the window's", async ({ page }) => {
  await open(page, "act", { width: 900 });
  // The bot list is a strip of icons at this width: open it out, as its own button does.
  await page.getByRole("button", { name: "Expand sidebar" }).click();
  const at = async (name: string) => (await main(page).getByRole("region", { name }).boundingBox())!;
  // The bot list takes a moment to open out, and the page follows it.
  await expect(async () => {
    const [fix, checked] = [await at("Also to fix"), await at("What was checked")];
    expect(checked.y, "beside the open bot list one column").toBeGreaterThan(fix.y + fix.height - 1);
  }).toPass();
  await checkLook(page, main(page));
  await noCutWords(page);
  await shot(page, "health-act-dark-900-open");
  await open(page, "act", { width: 900, noside: true });
  const [fix, checked] = [await at("Also to fix"), await at("What was checked")];
  expect(checked.y, "the same window without it: two").toBe(fix.y);
  expect(checked.x).toBeGreaterThan(fix.x + fix.width - 1);
  await shot(page, "health-act-dark-900-noside");
});

test("the count of more things to fix is the list's own, and each row has its one fix", async ({ page }) => {
  await open(page, "act");
  await expect(level(page).getByRole("heading")).toHaveText("Claude is signed out");
  await expect(level(page)).toContainText("2 more things to fix below.");
  const rows = main(page).getByRole("list", { name: "Things to fix" }).locator("> li");
  await expect(rows).toHaveCount(2);
  await expect(rows.getByRole("button", { name: /^Open / })).toHaveText(["Open Backups", "Open Memory settings"]);
  await level(page).getByRole("button", { name: "Sign in" }).click();
  expect(await page.evaluate(() => (window as unknown as { opened(): { settings: string } }).opened().settings)).toBe("engines");
});

test("a press answers at once and moves nothing: Check again, and Try again that finds the checks back", async ({ page }) => {
  const served = serve("ok");
  await open(page, "ok", { served });
  const list = main(page).getByRole("region", { name: "What was checked" });
  const before = (await list.boundingBox())!;
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route("**/api/sentinel/summary", async (route) => { await held; await route.fallback(); });
  const button = level(page).getByRole("button");
  const size = (await button.boundingBox())!;
  await button.click();
  await expect(button).toHaveText("Checking");
  expect((await button.boundingBox())!).toEqual(size);
  expect((await list.boundingBox())!.y).toBe(before.y);
  served.summary = { status: 500, body: {} };
  release();
  await expect(level(page)).toHaveAttribute("data-health-level", "unread");
  await expect(level(page).getByRole("heading")).toHaveText("Murage could not read its health checks.");
  // The desktop answered for its backups; nothing the failed read was to tell keeps a tick.
  await expect(list.getByRole("listitem").filter({ has: page.locator('.lk-badge[data-tone="ok"]') }).locator(".lk-row-title")).toHaveText(["Backups"]);
  served.summary = serve("ok").summary;
  await level(page).getByRole("button", { name: "Try again" }).click();
  await expect(level(page).getByRole("heading")).toHaveText("Everything is working.");
  await expect(main(page).getByRole("button", { name: "Try again" })).toHaveCount(0);
});

test("a backup that needs a look on a Mac is the headline, with the Backups page's reason and the way there", async ({ page }) => {
  const served = serve("na");
  served.backup = { ...served.backup, lastAttempt: "closed", lastClosedResult: { status: "unavailable", reason: "capability-unavailable", at: Date.now() - HOUR, revision: 1 } };
  await open(page, "na", { served });
  await expect(level(page)).toHaveAttribute("data-health-level", "watch");
  await expect(level(page).getByRole("heading")).toHaveText("Backups need a look");
  await expect(level(page)).toContainText("A backup was due while Murage was closed");
  await noCutWords(page);
  await shot(page, "health-backup-dark-1440");
  await level(page).getByRole("button", { name: "Open Backups" }).click();
  expect(await page.evaluate(() => (window as unknown as { opened(): { settings: string } }).opened().settings)).toBe("backups");
});

test("everything stays reachable by keyboard: other engines, an issue's details and what closed lately open in place", async ({ page }) => {
  await open(page, "act");
  const others = main(page).getByRole("button", { name: "Other engines" });
  await others.focus();
  await page.keyboard.press("Enter");
  await expect(others).toHaveAttribute("aria-expanded", "true");
  await expect(main(page).getByRole("list", { name: "Other engines" }).locator("> li")).toHaveCount(6);
  await main(page).getByRole("button", { name: "No recent verified backup" }).press("Enter");
  await expect(main(page).getByText("What happened").first()).toBeVisible();
  await main(page).getByRole("button", { name: /^Recently closed/ }).press("Enter");
  await expect(main(page).getByText(/^Recovered, /).first()).toBeVisible();
  await noCutWords(page);
  await shot(page, "health-act-dark-1440-open");
});

test("a finger reaches every target on a wide touch screen", async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1024, height: 900 }, hasTouch: true, isMobile: true });
  try {
    const page = await context.newPage();
    await open(page, "act", { width: 1024 });
    await checkLook(page, main(page));
  } finally { await context.close(); }
});
