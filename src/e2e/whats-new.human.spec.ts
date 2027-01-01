// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// What's new in a real browser against the REAL harness: the page's /api
// calls are proxied to a verification server with the desktop proof, so the
// seen record in its data dir decides, across reloads, whether the page opens.
//
// The install is made a 0.1.59 install that has seen its own page first:
// asking as 0.1.59 on a fresh server is the brand-new-install path (skipped,
// recorded), which leaves 0.1.59 behind as the last version, exactly what a
// real 0.1.59 install that asked would. A second, untouched server is the
// brand-new install of this version, which by design never opens the page.
//
// Every card the version's page has (whats-new-pages.ts) is walked; screenshots at 1280x860 and 420x860, dark and light
// skin, and at 1440x900 and 390x844 in the dark skin (the approved preview's
// widths), land in WHATS_NEW_SHOTS_DIR when it is set, else in the test's output
// directory.
import { test, expect, type Page } from "./page-error-guard";
import { createServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "./scoped-tailwind";
import { fileURLToPath } from "node:url";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeWipeSync } from "../../server/testing/safe-wipe.mjs";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { axeScriptPath } from "./axe";
import { accountMenuTrigger, chooseFromAccountMenu } from "./sidebar-nav";
import { WHATS_NEW_PAGES, whatsNewCards, type WhatsNewAction } from "../components/whats-new-pages";

let server: ViteDevServer, origin: string, cache: string, harness: VerificationServer, headers: Record<string, string>;
const VERSION = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")).version as string;
// A version with no page (WHATS_NEW_BY_VERSION says "none") shows nothing by
// itself. The page tests run on this version's own page, read from its data.
const HAS_PAGE = new RegExp(`"${VERSION.replace(/\./g, "\\.")}": \\{ kind: "page"`).test(readFileSync(new URL("../lib/whats-new.ts", import.meta.url), "utf8"));
const PAGE = WHATS_NEW_PAGES[VERSION];
const HERO_TITLE = PAGE?.hero.title ?? "";
// The newest page on this version's major line that is not newer than it (whatsNewTarget's rule), read from the same table.
const PAGE_VERSIONS = [...readFileSync(new URL("../lib/whats-new.ts", import.meta.url), "utf8").matchAll(/"(\d+(?:\.\d+)*)": \{ kind: "page"/g)].map((m) => m[1]);
const numeric = (v: string) => v.split(".").map(Number);
const notNewer = (a: string, b: string) => { const x = numeric(a), y = numeric(b); for (let i = 0; i < Math.max(x.length, y.length); i++) { if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) < (y[i] ?? 0); } return true; };
const NEAREST_PAGE = PAGE_VERSIONS.some((v) => numeric(v)[0] === numeric(VERSION)[0] && notNewer(v, VERSION));
const seen = async () => (await (await fetch(`${harness.info.url}/api/whats-new?version=${VERSION}`, { headers })).json()) as { show: boolean };

test.beforeAll(async () => {
  harness = await launchVerificationServer(process.env, undefined, { whatsNew: "pending" });
  const secret = ((await (await fetch(harness.info.url + "/api/desktop-secret")).json()) as { secret: string }).secret;
  headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": secret, "content-type": "application/json" };
  // a 0.1.59 install: started fresh on 0.1.59 (skipped and recorded) and
  // closed that page, so this version is an update
  expect(await (await fetch(`${harness.info.url}/api/whats-new?version=0.1.59`, { headers })).json()).toEqual({ version: "0.1.59", show: false });
  expect(await (await fetch(`${harness.info.url}/api/whats-new/seen`, { method: "POST", headers, body: JSON.stringify({ version: "0.1.59" }) })).json()).toEqual({ version: "0.1.59", show: false });
  const root = fileURLToPath(new URL("../../", import.meta.url));
  cache = mkdtempSync(join(tmpdir(), "murage-whats-new-ui-"));
  server = await createServer({
    configFile: false, root, cacheDir: cache, envFile: false,
    resolve: { alias: [{ find: "@/state/store", replacement: "/whats-new-fixture-store" }, { find: "@", replacement: root + "/src" }] },
    server: {
      host: "127.0.0.1", watch: null, hmr: false,
      proxy: { "/api": { target: harness.info.url, changeOrigin: true, headers: { "x-murage-surface": "desktop", "x-murage-surface-secret": secret } } },
    },
    plugins: [react(), tailwindcss(), {
      name: "whats-new-fixture",
      resolveId(id) { if (id === "/whats-new-fixture-store") return "\0whats-new-store"; },
      load(id) {
        // Ada and the Chief; dispatch only records.
        if (id === "\0whats-new-store") return "export async function api(path, init){const response=await fetch(path,{...init,headers:{'Content-Type':'application/json'}});if(!response.ok)throw Error(response.statusText);return response.json();} window.__dispatched=[];export function useStoreIfAny(){return useStore();} export function useStore(){return {state:{bots:[{id:'ada',name:'Ada'},{id:'chief',name:'Chief',chiefOfStaff:true,chiefScope:'workspace'}],groups:[],selectedId:null},dispatch(action){window.__dispatched.push(action);}};}";
      },
      configureServer(vite) { vite.middlewares.use((req, res, next) => {
        if (!(req.url === "/__whats-new" || req.url?.startsWith("/__whats-new?"))) return next();
        res.setHeader("content-type", "text/html");
        res.end('<!doctype html><html lang="en"><meta name="viewport" content="width=device-width,initial-scale=1"><title>What\'s new</title><body style="margin:0"><div id="root"></div><script type="module">import RefreshRuntime from "/@react-refresh";RefreshRuntime.injectIntoGlobalHook(window);window.$RefreshReg$=()=>{};window.$RefreshSig$=()=>t=>t;window.__vite_plugin_react_preamble_installed__=true;</script><script type="module" src="/src/e2e/whats-new-fixture.tsx"></script></body></html>');
      }); },
    }],
  });
  await server.listen(0);
  const address = server.httpServer!.address(); if (!address || typeof address === "string") throw new Error("Missing fixture port");
  origin = "http://127.0.0.1:" + address.port;
});
test.afterAll(async () => { await server?.close(); await harness?.close(); if (cache) safeWipeSync(cache); });
test.beforeEach(({ page }) => {
  page.on("console", (message) => { if (message.type() === "error") console.log("console error:", message.text()); });
  page.on("dialog", (dialog) => { throw new Error(`a native ${dialog.type()} dialog opened`); });
});

const shotsDir = (fallback: string) => {
  const dir = process.env.WHATS_NEW_SHOTS_DIR || fallback;
  mkdirSync(dir, { recursive: true });
  return dir;
};
const dialog = (page: Page) => page.locator("dialog[data-whats-new]");
const card = (page: Page, name: string) => dialog(page).locator(`[data-whats-new-card="${name}"]`);
const CARDS = PAGE ? whatsNewCards(PAGE) : (["hero"] as const);
// What each shortcut asks the store for, through the real host (runWhatsNewAction).
const DISPATCHED: Partial<Record<WhatsNewAction, unknown[]>> = {
  // MAIN RULING 1114-NOTES-1019: the Skills hero opens Skills; older Library shortcuts still open Teams.
  library: [{ type: "showTeamLibrary", view: "teams" }],
  skills: [{ type: "showTeamLibrary", view: "skills" }],
  allChats: [{ type: "showAllChats" }],
  draftOnly: [{ type: "showTeamLibrary", view: "bots" }],
  venues: [{ type: "showTeamMap" }],
  teams: [{ type: "showTeamMap" }],
  rooms: [{ type: "showTeamMap" }],
  ownWords: [{ type: "toggleAppSettings", open: true, section: "memory" }],
  memory: [{ type: "toggleAppSettings", open: true, section: "memory" }],
  fuigo: [{ type: "toggleAppSettings", open: true, section: "engines" }],
  engines: [{ type: "toggleAppSettings", open: true, section: "engines" }],
  gemini: [{ type: "toggleAppSettings", open: true, section: "providers", anchor: "paste-any-keys" }],
  backups: [{ type: "toggleAppSettings", open: true, section: "backups" }],
  storage: [{ type: "toggleAppSettings", open: true, section: "storage" }],
  general: [{ type: "toggleAppSettings", open: true, section: "general" }],
  computer: [{ type: "toggleAppSettings", open: true, section: "computer" }],
  routines: [{ type: "showRoutines" }],
  needsYou: [{ type: "showNeedsYou" }],
  health: [{ type: "showHealth" }],
};
const LAST = CARDS.length - 1;

async function axe(page: Page) {
  await page.addScriptTag({ path: axeScriptPath });
  const result = await page.evaluate(async () => {
    const run = (window as unknown as { axe: { run: (node: Element, options: object) => Promise<{ violations: Array<{ id: string; nodes: Array<{ target: unknown }> }> }> } }).axe.run;
    return run(document.querySelector("dialog[data-whats-new]")!, { runOnly: { type: "tag", values: ["wcag2a", "wcag2aa", "wcag21aa"] } });
  });
  return result.violations.map((violation) => `${violation.id}: ${JSON.stringify(violation.nodes.map((node) => node.target))}`);
}

async function walkCards(page: Page, skin: string, dir: string, width = "") {
  for (const [index, name] of CARDS.entries()) {
    await expect(card(page, name)).toBeVisible();
    const box = (await card(page, name).boundingBox())!;
    expect(box.x, name).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width, name).toBeLessThanOrEqual(page.viewportSize()!.width);
    // every image decoded and the display font in use, before the picture
    await page.waitForFunction(() => [...document.querySelectorAll("dialog[data-whats-new] img")].every((img) => (img as HTMLImageElement).complete && (img as HTMLImageElement).naturalWidth > 0));
    await page.evaluate(() => document.fonts.ready);
    const heading = card(page, name).getByRole("heading", { level: 2 });
    await expect(heading).toHaveCSS("font-family", /^"?Inter"?,/);
    await expect(heading).toHaveCSS("font-size", "22px");
    expect(await page.evaluate(() => document.fonts.check('600 22px "Inter"'))).toBe(true);
    await expect(dialog(page).getByRole("group", { name: `Card ${index + 1} of ${CARDS.length}` })).toBeVisible();
    expect(await axe(page)).toEqual([]);
    await page.mouse.move(0, 0);
    await page.screenshot({ path: join(dir, `whats-new-${index + 1}-${name}-${skin}${width}.png`) });
    if (index < LAST) { const next = dialog(page).getByRole("button", { name: "Next", exact: true }); await next.scrollIntoViewIfNeeded(); await next.click(); }
  }
}

test("a 0.1.59 install updating sees the page once, walks every card, and a dismissal survives a reload", async ({ page }, info) => {
  test.skip(!HAS_PAGE, `${VERSION} has no What's new page`);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1280, height: 860 });
  const dir = shotsDir(info.outputPath("shots"));
  expect((await seen()).show).toBe(true);

  await page.goto(origin + "/__whats-new?skin=dark");
  await expect(card(page, "hero")).toBeVisible();
  // the hero names the version it is for
  await expect(card(page, "hero")).toHaveAttribute("data-whats-new-version", VERSION);
  await expect(card(page, "hero").getByText(`NEW IN MURAGE ${VERSION}`)).toBeVisible();
  await expect(dialog(page).getByRole("heading", { name: HERO_TITLE })).toBeFocused();
  if (CARDS.length > 1) {
    const lastDot = `Card ${CARDS.length}`, beforeLast = CARDS[CARDS.length - 2]!, lastCard = CARDS[LAST]!;
    // focus stays inside: Tab from the last control (the last pager dot) comes back round
    await dialog(page).getByRole("button", { name: lastDot, exact: true }).focus();
    await page.keyboard.press("Tab");
    await expect(dialog(page).getByRole("button", { name: "Close" })).toBeFocused();
    await page.keyboard.press("Shift+Tab");
    await expect(dialog(page).getByRole("button", { name: lastDot, exact: true })).toBeFocused();
    // D11: the arrow keys and the dots page on every card, and the last card has a way back
    for (let step = 0; step < LAST; step += 1) await page.keyboard.press("ArrowRight");
    await expect(card(page, lastCard)).toBeVisible();
    await page.keyboard.press("ArrowRight");
    await expect(card(page, lastCard)).toBeVisible();
    await page.keyboard.press("ArrowLeft");
    await expect(card(page, beforeLast)).toBeVisible();
    await dialog(page).getByRole("button", { name: lastDot, exact: true }).click();
    await dialog(page).getByRole("button", { name: "Back", exact: true }).click();
    await expect(card(page, beforeLast)).toBeVisible();
    await dialog(page).getByRole("button", { name: "Card 1", exact: true }).click();
    await expect(card(page, "hero")).toBeVisible();
  }
  // back to the title (no ring) so the pictures show the resting state
  await dialog(page).getByRole("heading", { name: HERO_TITLE }).focus();

  await walkCards(page, "dark", dir);
  await expect(dialog(page).getByRole("link", { name: "Read the full release notes" })).toHaveAttribute("href", `https://github.com/FerroxLabs/murage-releases/releases/tag/v${VERSION}`);
  await dialog(page).getByRole("button", { name: CARDS.length > 1 ? "Let's go" : "Got it" }).click();
  await expect(dialog(page)).toHaveCount(0);
  await expect.poll(async () => (await seen()).show).toBe(false);

  await page.reload();
  await expect(page.getByText("The app behind the page.")).toBeVisible();
  await page.waitForTimeout(800);
  await expect(dialog(page)).toHaveCount(0);
});

// A new worker (including a retry) has its own install, without the update test's dismissal.
async function visitAfterDismissal(page: Page, skin: string) {
  const response = await fetch(harness.info.url + "/api/whats-new/seen", { method: "POST", headers, body: JSON.stringify({ version: VERSION }) });
  expect(await response.json()).toEqual({ version: VERSION, show: false });
  await page.goto(origin + `/__whats-new?skin=${skin}`);
  await expect(page.getByText("The app behind the page.")).toBeVisible();
}

test("reopens from the sidebar menu in the light skin, closes on Escape, and each highlight goes somewhere", async ({ page }, info) => {
  test.skip(!HAS_PAGE, `${VERSION} has no What's new page`);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1280, height: 860 });
  const dir = shotsDir(info.outputPath("shots"));
  await visitAfterDismissal(page, "light");
  await page.waitForTimeout(500);
  await expect(dialog(page)).toHaveCount(0);

  await chooseFromAccountMenu(page, "What's new");
  await walkCards(page, "light", dir);
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);

  await page.evaluate(() => { (window as unknown as { __dispatched: unknown[] }).__dispatched.length = 0; (window as unknown as { __navigated: number }).__navigated = 0; });
  await chooseFromAccountMenu(page, "What's new");
  if (PAGE!.hero.action !== "chrome") {
    // the hero's shortcut goes to its place in the app
    await dialog(page).getByRole("button", { name: PAGE!.hero.button }).click();
    await expect(dialog(page)).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __dispatched: unknown[] }).__dispatched)).toEqual(DISPATCHED[PAGE!.hero.action]);
    expect(await page.evaluate(() => (window as unknown as { __navigated: number }).__navigated)).toBe(1);
  } else {
  // the hero's shortcut opens Murage for Chrome's Chrome Web Store page outside the app, and moves nothing in it
  // the listing is answered here, so the spec never leaves the machine
  const asked: string[] = [];
  await page.context().route("https://chromewebstore.google.com/**", (route) => { asked.push(route.request().url()); return route.fulfill({ status: 200, contentType: "text/html", body: "<title>Murage for Chrome</title>" }); });
  const store = page.context().waitForEvent("page");
  await dialog(page).getByRole("button", { name: "Open Chrome Web Store" }).click();
  const tab = await store;
  await expect.poll(() => asked).toEqual(["https://chromewebstore.google.com/detail/gpilijlcanhphjaoogelbghhbhhminol"]);
  await tab.close();
  await page.context().unroute("https://chromewebstore.google.com/**");
  await expect(dialog(page)).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { __dispatched: unknown[] }).__dispatched)).toEqual([]);
  expect(await page.evaluate(() => (window as unknown as { __navigated: number }).__navigated)).toBe(0);
  }

  // every highlight on this version's page, each through the real host
  for (const { action: tile } of PAGE!.tiles) {
    const dispatched = DISPATCHED[tile];
    expect(dispatched, `add "${tile}" to DISPATCHED`).toBeDefined();
    await page.evaluate(() => { (window as unknown as { __dispatched: unknown[] }).__dispatched.length = 0; (window as unknown as { __navigated: number }).__navigated = 0; });
    await chooseFromAccountMenu(page, "What's new");
    await dialog(page).getByRole("button", { name: "Next" }).click();
    await dialog(page).locator(`[data-whats-new-tile="${tile}"]`).click();
    await expect(dialog(page)).toHaveCount(0);
    expect(await page.evaluate(() => (window as unknown as { __dispatched: unknown[] }).__dispatched), tile).toEqual(dispatched);
    expect(await page.evaluate(() => (window as unknown as { __navigated: number }).__navigated), tile).toBe(dispatched!.length ? 1 : 0);
  }
  expect((await seen()).show).toBe(false);
});

test("fits the smallest main window without clipping a card", async ({ page }, info) => {
  test.skip(!HAS_PAGE, `${VERSION} has no What's new page`);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 900, height: 600 });
  const dir = shotsDir(info.outputPath("shots"));
  await visitAfterDismissal(page, "dark");
  await chooseFromAccountMenu(page, "What's new");
  for (const [index, name] of CARDS.entries()) {
    const box = await card(page, name).boundingBox();
    expect(box, name).not.toBeNull();
    expect(box!.x).toBeGreaterThanOrEqual(0);
    expect(box!.y).toBeGreaterThanOrEqual(0);
    expect(box!.x + box!.width).toBeLessThanOrEqual(900);
    expect(box!.y + box!.height).toBeLessThanOrEqual(600);
    await page.screenshot({ path: join(dir, `whats-new-${index + 1}-${name}-small.png`) });
    const next = dialog(page).getByRole("button", { name: "Next", exact: true });
    if (index < LAST) { await next.scrollIntoViewIfNeeded(); await next.click(); }
  }
});

for (const skin of ["dark", "light"]) {
  test(`fits a narrow window in the ${skin} skin`, async ({ page }, info) => {
    test.skip(!HAS_PAGE, `${VERSION} has no What's new page`);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width: 420, height: 860 });
    const dir = shotsDir(info.outputPath("shots"));
    await visitAfterDismissal(page, skin);
    await chooseFromAccountMenu(page, "What's new");
    await walkCards(page, skin, dir, "-narrow");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(420);
  });
}

// The widths the approved preview (whats-new-art-0161/preview.html) was
// judged at: a wide desktop window and a phone-width one.
for (const [width, height] of [[1440, 900], [390, 844]] as const) {
  test(`matches the approved preview at ${width}px`, async ({ page }, info) => {
    test.skip(!HAS_PAGE, `${VERSION} has no What's new page`);
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.setViewportSize({ width, height });
    const dir = shotsDir(info.outputPath("shots"));
    await visitAfterDismissal(page, "dark");
    await chooseFromAccountMenu(page, "What's new");
    await walkCards(page, "dark", dir, `-${width}`);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}

test("a brand-new install is never shown the page, and it stays shut", async () => {
  test.skip(!HAS_PAGE, `${VERSION} has no What's new page`);
  const fresh = await launchVerificationServer(process.env);
  try {
    const secret = ((await (await fetch(fresh.info.url + "/api/desktop-secret")).json()) as { secret: string }).secret;
    const freshHeaders = { ...headers, "x-murage-surface-secret": secret };
    const ask = async () => (await (await fetch(`${fresh.info.url}/api/whats-new?version=${VERSION}`, { headers: freshHeaders })).json()) as { show: boolean };
    expect(await ask()).toEqual({ version: VERSION, show: false });
    expect(await ask()).toEqual({ version: VERSION, show: false });
  } finally {
    await fresh.close();
  }
});

test("a version with no page opens nothing by itself, and its menu entry opens the nearest page or the release notes", async ({ page }) => {
  test.skip(HAS_PAGE, `${VERSION} has a What's new page`);
  await page.goto(origin + "/__whats-new?skin=dark");
  await expect(page.getByText("The app behind the page.")).toBeVisible();
  await page.waitForTimeout(1500);
  await expect(dialog(page)).toHaveCount(0);
  await accountMenuTrigger(page).click();
  await expect(page.getByRole("menuitem", { name: "Keyboard shortcuts" })).toBeVisible();
  // On the desktop the entry is always in the menu (useWhatsNew: available is desktop only): with no page of its own it opens the
  // newest page on the same major line, else the release notes on the docs changelog, which the browser opens outside the app.
  const entry = page.getByRole("menuitem", { name: "What's new" });
  await expect(entry).toHaveCount(1);
  if (NEAREST_PAGE) {
    await entry.click();
    await expect(dialog(page)).toBeVisible();
  }
});
