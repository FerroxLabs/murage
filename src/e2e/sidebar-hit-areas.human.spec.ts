// Real hit testing for sidebar bot rows (adapted from OpenMausBot PR #762
// 03d9fb3f4942259ecac44d7d94571bb53260d894 and PR #767
// 2eb4c7c5d32c85d8e0ae3e43d7f7861e81c2977f, Apache-2.0). A static markup
// assertion cannot prove which element owns a pixel, so every claim below
// clicks or taps the actual coordinates in Chromium.
import { test, expect, chromium, type Locator, type Page } from "./page-error-guard";
import { createServer, type ViteDevServer } from "vite";
import tailwindcss from "./scoped-tailwind";
import { fileURLToPath } from "node:url";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { safeWipeSync } from "../../server/testing/safe-wipe.mjs";

let server: ViteDevServer, origin: string, cache: string;
test.beforeAll(async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url)); cache = mkdtempSync(join(tmpdir(), "murage-sidebar-hit-"));
  server = await createServer({ configFile: false, root, cacheDir: cache, envFile: false, resolve: { alias: { "@": `${root}/src` } }, server: { host: "127.0.0.1", watch: null, hmr: false }, plugins: [tailwindcss(), {
    name: "sidebar-hit-fixture", enforce: "pre",
    resolveId(id) { if (id.endsWith("/src/state/store") || id === "@/state/store") return "\0hit-store"; if (id === "/__hit.js") return "\0hit-entry"; },
    load(id) {
      if (id === "\0hit-store") return `export * from '/src/state/store.tsx?original';import {useSyncExternalStore} from 'react';export function useStoreIfAny(){return useStore();} export function useStore(){return useSyncExternalStore(window.subscribeFixture,()=>window.fixtureStore);}export function useStoreActions(){return window.fixtureStore;}`;
      if (id !== "\0hit-entry") return;
      return `import React from 'react';import {createRoot} from 'react-dom/client';import {initialState} from '/src/state/store.tsx?original';import {Sidebar} from '/src/components/Sidebar.tsx';import '/src/styles.css';
        const listeners=new Set();window.subscribeFixture=fn=>{listeners.add(fn);return()=>listeners.delete(fn);};
        const base={color:'blue',tasks:[],messages:[],modelSelection:{instanceId:'fixture',model:'test'},description:'',autoApprove:false};
        const rosters={
          team:[{...base,id:'chief',name:'Fixture Chief',threadId:'thread-chief',chiefOfStaff:true,chiefScope:'workspace'},
            {...base,id:'lead',name:'Research Director',threadId:'thread-lead',chiefOfStaff:true,section:'Research'},
            {...base,id:'analyst',name:'Market Analyst',threadId:'thread-analyst',section:'Research'},
            {...base,id:'writer',name:'Report Writer',threadId:'thread-writer'}],
          solo:[{...base,id:'solo',name:'Only Bot',threadId:'thread-solo'}],
        };
        const q=new URLSearchParams(location.search);window.actions=[];
        const state={...initialState,connected:true,bots:rosters[q.get('roster')||'team'],selectedId:q.has('selected')?q.get('selected'):'writer',config:{features:{},box:{configured:false}},instances:[]};
        const dispatch=action=>{window.actions.push(action);
          if(action.type==='botPatched')state.bots=state.bots.map(bot=>bot.id===action.bot.id?action.bot:bot);
          if(action.type==='updateBot')state.bots=state.bots.map(bot=>bot.id===action.botId?{...bot,...action.patch}:bot);
          if(action.type==='select')state.selectedId=action.id;
          window.fixtureStore={state:{...state},dispatch};listeners.forEach(fn=>fn());};
        window.fixtureStore={state:{...state},dispatch};
        createRoot(document.getElementById('root')).render(React.createElement(Sidebar,{open:true,onClose:()=>{}}));`;
    },
    configureServer(vite) { vite.middlewares.use((req, res, next) => { if (req.url !== "/__hit" && !req.url?.startsWith("/__hit?")) return next(); res.setHeader("content-type", "text/html"); res.end('<!doctype html><html lang="en"><head><meta charset="UTF-8"><title>Sidebar interaction fixture</title><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><main id="root" style="height:100dvh"></main><script type="module" src="/__hit.js"></script></body></html>'); }); },
  }] });
  await server.listen(0); const address = server.httpServer!.address(); if (!address || typeof address === "string") throw new Error("No fixture port"); origin = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => { await server?.close(); safeWipeSync(cache); });

async function open(page: Page, { density = "comfortable", query = "" } = {}) {
  // The density under test holds at every width: no narrow-window rail.
  await page.addInitScript(value => { localStorage.setItem("murage.sidebarDensity", value); localStorage.setItem("murage.sidebarAutoRail", "off"); }, density);
  await page.route("**/api/config", route => route.fulfill({ json: { features: {} } }));
  await page.route("**/api/desktop-secret", route => route.fulfill({ json: { secret: "fixture-secret" } }));
  await page.goto(`${origin}/__hit${query}`);
  await page.evaluate(() => document.fonts.ready);
}
const selectedId = (page: Page) => page.evaluate(() => (window as any).fixtureStore.state.selectedId as string);
const select = (page: Page, id: string) => page.evaluate(value => (window as any).fixtureStore.dispatch({ type: "select", id: value }), id);

test("team leader scoped accessibility review", async ({ page }, info) => {
  test.skip(!process.env.MURAGE_AXE_CORE_PATH || !process.env.MURAGE_LIGHTHOUSE_CLI, "Optional local review requires explicit installed audit tools");
  await page.setViewportSize({ width: 390, height: 900 });
  await open(page, { query: "?selected=lead" });
  await page.addScriptTag({ path: process.env.MURAGE_AXE_CORE_PATH! });
  for (const skin of ["light", "dark"]) {
    await page.evaluate(value => document.documentElement.dataset.skin = value, skin);
    const result = await page.evaluate(async () => (window as any).axe.run('[data-sidebar-bot-row="lead"]'));
    await info.attach(`leader-${skin}-axe`, { body: JSON.stringify(result), contentType: "application/json" });
    expect(result.violations.filter((item: any) => ["serious", "critical"].includes(item.impact))).toEqual([]);
  }
  await promisify(execFile)(process.execPath, [process.env.MURAGE_LIGHTHOUSE_CLI!, `${origin}/__hit?selected=lead`,
    "--only-categories=performance,accessibility", "--chrome-flags=--headless", "--output=json",
    `--output-path=${info.outputPath("leader-lighthouse.json")}`, "--quiet"],
  { env: { ...process.env, CHROME_PATH: chromium.executablePath() }, timeout: 50000 });
});

// The open lead has its own tint. The member keeps a neutral highlight.
for (const skin of ["dark", "light"] as const) test(`a team lead's icon and the open row read apart (${skin})`, async ({ page }, info) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  for (const density of ["comfortable", "compact", "icons"]) {
    await open(page, { density });
    await page.evaluate(value => document.documentElement.dataset.skin = value, skin);
    await page.evaluate(() => {
      const store = (window as any).fixtureStore;
      store.dispatch({ type: "botPatched", bot: { ...store.state.bots.find((bot: any) => bot.id === "lead"), busy: true, unread: true } });
    });
    const lead = page.locator('[data-sidebar-bot-row="lead"]');
    const member = page.locator('[data-sidebar-bot-row="analyst"]');
    const role = lead.getByTitle("Team lead", { exact: true });
    for (const width of [390, 820, 1440]) {
      await page.setViewportSize({ width, height: 900 });
      // Pictures only has its loose bots in the strip and the teams behind Groups; the phone's drawer lists them all.
      if (density === "icons" && width >= 768) { await expect(lead).toHaveCount(0); await expect(page.locator("[data-sidebar-groups]")).toBeVisible(); continue; }
      await select(page, "writer");
      const fill = (row: Locator) => row.evaluate(async element => {
        await Promise.all(element.getAnimations().map(animation => animation.finished));
        return getComputedStyle(element).backgroundColor;
      });
      const rest = await fill(lead);
      await lead.locator("[data-sidebar-select]").focus();
      await page.keyboard.press("Enter");
      expect(await selectedId(page)).toBe("lead");
      await expect(lead.locator("[data-sidebar-select]")).toBeFocused();
      await page.mouse.move(width - 1, 899);
      const blue = await fill(lead);
      expect(blue).not.toBe(rest);
      await select(page, "analyst");
      const neutral = await fill(member);
      expect(neutral).not.toBe(rest);
      expect(neutral).not.toBe(blue);
      await select(page, "lead");
      await expect(role).toBeVisible();
      // On the open row, and at rest: what is drawn, with every see-through layer behind it.
      const contrast = () => role.locator("svg").evaluate(icon => {
        const layers: string[] = [];
        for (let el: Element | null = icon; el; el = el.parentElement) layers.unshift(getComputedStyle(el).backgroundColor);
        const pen = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d", { willReadFrequently: true })!;
        const paint = (colour: string) => { pen.fillStyle = colour; pen.fillRect(0, 0, 1, 1); };
        const luminance = () => {
          const [r, g, b] = [...pen.getImageData(0, 0, 1, 1).data].map(value => {
            const c = value / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
        };
        layers.forEach(paint);
        const background = luminance();
        paint(getComputedStyle(icon).color);
        const foreground = luminance();
        return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
      });
      expect(await contrast(), "the role's icon on the open row").toBeGreaterThanOrEqual(4.5);
      await select(page, "writer");
      await expect.poll(contrast, "the role's icon at rest").toBeGreaterThanOrEqual(4.5);
      await select(page, "lead");
      await expect(member.getByTitle("Team lead", { exact: true })).toHaveCount(0);
      const rename = await lead.getByRole("button", { name: "Rename Research Director", exact: true }).boundingBox();
      expect(rename!.height).toBeGreaterThanOrEqual(24);
      expect(rename!.width).toBeGreaterThanOrEqual(24);
      // The lead is busy AND unread, and a row carries one mark: working outranks unread.
      await expect(lead.locator('[data-sidebar-mark="working"]')).toHaveCount(1);
      await expect(lead.locator('[data-sidebar-mark="unread"]')).toHaveCount(0);
      await expect(lead.locator("[data-sidebar-select]")).toHaveAttribute("aria-label", /Team lead · Working/);
      await expect(lead.locator("[data-sidebar-select]")).not.toHaveAttribute("aria-label", /Unread/);
      const box = await lead.boundingBox();
      expect(box!.x).toBeGreaterThanOrEqual(0);
      expect(box!.x + box!.width).toBeLessThanOrEqual(width);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      if (density === "comfortable") await page.screenshot({ path: info.outputPath(`leader-${skin}-${width}.png`) });
    }
  }
});

const renames = (page: Page) => page.evaluate(() => (window as any).actions.filter((action: any) => action.type === "updateBot").map((action: any) => action.patch.name));
/** The innermost row wrapper holding this locator (rows nest no further). */
const rowOf = (page: Page, inner: Locator) => page.locator("div.group.relative").filter({ has: inner }).last();
/** Centre of the former inline Archive overlay: `right-1` (4px) and `size-10` (40px). */
async function formerArchivePoint(row: Locator) {
  const box = (await row.boundingBox())!;
  return { x: box.x + box.width - 4 - 20, y: box.y + box.height / 2 };
}
const ownerAt = (page: Page, point: { x: number; y: number }) => page.evaluate(({ x, y }) => {
  const element = document.elementFromPoint(x, y);
  // The native row-selection button is not an overlaid action shortcut.
  return { button: element?.closest("button:not([data-sidebar-select])")?.getAttribute("aria-label") ?? null, input: Boolean(element?.closest("input")) };
}, point);

for (const density of ["comfortable", "compact"]) for (const width of [1280, 390]) test(`an unavailable Archive leaves the team lead's right edge selectable (${density}, ${width}px)`, async ({ page }, info) => {
  await page.setViewportSize({ width, height: 900 });
  await open(page, { density });
  // The Chief has its own card since 1.0.28, with talk and call at its right edge; neither offers Archive.
  await expect(page.getByRole("button", { name: "Archive Fixture Chief", exact: true })).toHaveCount(0);
  for (const [name, id] of [["Research Director", "lead"]] as const) {
    await expect(page.getByRole("button", { name: `Archive ${name}`, exact: true })).toHaveCount(0);
    await select(page, "writer");
    const row = rowOf(page, page.getByText(name, { exact: true }));
    await row.hover();
    const point = await formerArchivePoint(row);
    expect(await ownerAt(page, point)).toEqual({ button: null, input: false });
    await page.mouse.click(point.x, point.y);
    expect(await selectedId(page)).toBe(id);
  }
  // The row's other controls are unchanged: More actions still opens the menu.
  await page.getByRole("button", { name: "More actions for Research Director", exact: true }).click();
  await expect(page.getByRole("menuitem", { name: "Archive", exact: true })).toBeDisabled();
  await page.keyboard.press("Escape");
  await page.screenshot({ path: info.outputPath(`sidebar-hit-${density}-${width}.png`) });
});

test("the last active bot's right edge selects it instead of a hidden Archive button", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { query: "?roster=solo&selected=" });
  await expect(page.getByRole("button", { name: "Archive Only Bot", exact: true })).toHaveCount(0);
  const row = rowOf(page, page.getByText("Only Bot", { exact: true }));
  await row.hover();
  const point = await formerArchivePoint(row);
  expect(await ownerAt(page, point)).toEqual({ button: null, input: false });
  await page.mouse.click(point.x, point.y);
  expect(await selectedId(page)).toBe("solo");
});

// MAIN-RULING r192 (a): a hidden control never eats a click. While the ⋯ + Archive
// cluster is not shown its pixels select the row; once hover or focus shows it, the
// visible buttons own their pixels. A hover:none screen shows the cluster at rest.
test("a hidden action cluster never owns the row's pixels; once shown, its buttons do", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page, { query: "?selected=chief" });
  const shownAtRest = await page.evaluate(() => !matchMedia("(hover: hover)").matches);
  const row = rowOf(page, page.getByText("Report Writer", { exact: true }));
  const more = page.getByRole("button", { name: "More actions for Report Writer", exact: true });
  const archive = page.getByRole("button", { name: "Archive Report Writer", exact: true });
  const centre = async (button: Locator) => { const box = (await button.boundingBox())!; return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; };
  const owners = async () => [(await ownerAt(page, await centre(more))).button, (await ownerAt(page, await centre(archive))).button];
  const shown = ["More actions for Report Writer", "Archive Report Writer"];
  // Pointer parked outside the sidebar, nothing focused.
  await page.mouse.move(1270, 890);
  await expect(row.locator(".sb-acts")).toHaveCSS("opacity", shownAtRest ? "1" : "0");
  expect(await owners()).toEqual(shownAtRest ? shown : [null, null]);
  await row.hover();
  await expect(row.locator(".sb-acts")).toHaveCSS("opacity", "1");
  expect(await owners()).toEqual(shown);
  await page.mouse.move(1270, 890);
  await row.locator("[data-sidebar-select]").focus();
  await expect(row.locator(".sb-acts")).toHaveCSS("opacity", "1");
  expect(await owners()).toEqual(shown);
  const point = await centre(more);
  await page.mouse.click(point.x, point.y);
  await expect(page.getByRole("menuitem", { name: "Archive", exact: true })).toBeVisible();
  expect(await selectedId(page)).toBe("chief");
  await page.keyboard.press("Escape");
});

test("an archivable bot keeps its inline Archive shortcut and the existing undo feedback", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const patches: unknown[] = [];
  await page.route("**/api/bots/writer", async route => {
    const patch = route.request().postDataJSON(); patches.push(patch);
    const bot = await page.evaluate(() => (window as any).fixtureStore.state.bots.find((candidate: any) => candidate.id === "writer"));
    await route.fulfill({ json: { bot: { ...bot, ...patch } } });
  });
  await open(page, { query: "?selected=chief" });
  const row = rowOf(page, page.getByText("Report Writer", { exact: true }));
  await row.hover();
  const point = await formerArchivePoint(row);
  expect(await ownerAt(page, point)).toEqual({ button: "Archive Report Writer", input: false });
  await page.mouse.click(point.x, point.y);
  const toast = page.getByRole("status").filter({ hasText: /^Report Writer archived · / });
  await expect(toast).toBeVisible();
  await expect(toast.getByRole("button", { name: "Restore", exact: true })).toBeEnabled();
  expect(patches).toEqual([{ hidden: true }]);
  expect(await selectedId(page)).toBe("chief");
});

test("renaming keeps input clicks in the field while the avatar, body and right edge still select the row", async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page);
  let current = "Market Analyst";
  for (const target of ["avatar", "body", "right edge"] as const) {
    await select(page, "writer");
    // Keyboard entry into rename: the row itself is not selected by it.
    await page.getByRole("button", { name: `Rename ${current}`, exact: true }).focus();
    await page.keyboard.press("Enter");
    const input = page.getByRole("textbox", { name: "Rename", exact: true });
    await expect(input).toBeFocused();
    const draft = `Analyst ${target}`;
    await input.fill(draft);
    await input.click();
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(draft);
    expect(await selectedId(page)).toBe("writer");
    const row = rowOf(page, input);
    const box = (await row.boundingBox())!;
    // Save and Cancel now occupy the middle of the row. Its padding still selects the bot.
    await expect(row.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
    await expect(row.getByRole("button", { name: "Cancel", exact: true })).toBeEnabled();
    const point = target === "avatar" ? { x: box.x + 12 + 28, y: box.y + box.height / 2 }
      : target === "body" ? { x: box.x + box.width / 2, y: box.y + box.height - 4 }
        : await formerArchivePoint(row);
    if (target === "avatar") await page.screenshot({ path: info.outputPath("sidebar-renaming.png") });
    expect(await ownerAt(page, point)).toEqual({ button: null, input: false });
    await page.mouse.click(point.x, point.y);
    expect(await selectedId(page)).toBe("analyst");
    await expect(input).toHaveCount(0);
    expect((await renames(page)).at(-1)).toBe(draft);
    current = draft;
  }
});

test("Escape cancels a rename, Enter commits one, and Enter on the row still selects it", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page);
  await page.getByRole("button", { name: "Rename Market Analyst", exact: true }).focus();
  await page.keyboard.press("Enter");
  const input = page.getByRole("textbox", { name: "Rename", exact: true });
  await input.fill("Discarded name");
  await page.keyboard.press("Escape");
  await expect(input).toHaveCount(0);
  await expect(page.getByText("Market Analyst", { exact: true })).toBeVisible();
  expect(await renames(page)).toEqual([]);
  expect(await selectedId(page)).toBe("writer");
  await page.getByRole("button", { name: "Rename Market Analyst", exact: true }).focus();
  await page.keyboard.press("Enter");
  await input.fill("Pricing Analyst");
  await page.keyboard.press("Enter");
  expect(await renames(page)).toEqual(["Pricing Analyst"]);
  expect(await selectedId(page)).toBe("writer");
  const row = page.locator('[data-sidebar-select="analyst"]');
  await row.focus();
  await page.keyboard.press("Enter");
  expect(await selectedId(page)).toBe("analyst");
});

test.describe("touch", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test("a tap on the team lead's former Archive pixels selects the lead", async ({ page }, info) => {
    await open(page);
    expect(await page.evaluate(() => matchMedia("(hover: none)").matches)).toBe(true);
    const row = rowOf(page, page.getByText("Research Director", { exact: true }));
    const point = await formerArchivePoint(row);
    expect(await ownerAt(page, point)).toEqual({ button: null, input: false });
    await page.touchscreen.tap(point.x, point.y);
    expect(await selectedId(page)).toBe("lead");
    await expect(page.getByRole("button", { name: "More actions for Research Director", exact: true })).toHaveCSS("opacity", "1");
    await page.screenshot({ path: info.outputPath("sidebar-hit-touch.png") });
  });
});

// 1.0.28: the Chief's card is its own component with its own name field and buttons, so it is tried on its own.
test("the Chief's card: renaming keeps input clicks in the field, the face still opens the chat, the new name is kept", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await open(page);
  const card = page.locator('[data-sidebar-bot-row="chief"]');
  await card.getByRole("button", { name: "Rename Fixture Chief", exact: true }).focus();
  await page.keyboard.press("Enter");
  const input = card.getByRole("textbox", { name: "Rename", exact: true });
  await expect(input).toBeFocused();
  await input.fill("Fixture Lead Chief");
  await input.click();
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("Fixture Lead Chief");
  expect(await selectedId(page)).toBe("writer");
  await card.locator("[data-sb-face]").click({ force: true });
  expect(await selectedId(page)).toBe("chief");
  await expect(input).toHaveCount(0);
  expect((await renames(page)).at(-1)).toBe("Fixture Lead Chief");
});

test.describe("the Chief's card by touch", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test("each button is a full tap target that owns its pixels, and the name opens the chat", async ({ page }) => {
    await page.addInitScript(() => { (window as any).muragebox = { platform: "darwin" }; });
    await open(page);
    const card = page.locator('[data-sidebar-bot-row="chief"]');
    const names = ["More actions for Fixture Chief", "Talk to Fixture Chief", "Call Fixture Chief"];
    const boxes = [];
    for (const name of names) {
      const button = card.getByRole("button", { name, exact: true });
      const box = (await button.boundingBox())!;
      boxes.push(box);
      expect(box.width, name).toBeGreaterThanOrEqual(40);
      expect(box.height, name).toBeGreaterThanOrEqual(44);
      // 4px in: the corners are round, and a point outside the curve is not the button.
      for (const [dx, dy] of [[4, 4], [box.width / 2, box.height / 2], [box.width - 4, box.height - 4]] as const)
        expect((await ownerAt(page, { x: box.x + dx, y: box.y + dy })).button, name).toBe(name);
    }
    for (const [at, box] of boxes.slice(1).entries()) expect(box.x).toBeGreaterThanOrEqual(boxes[at]!.x + boxes[at]!.width);
    const rename = (await card.getByRole("button", { name: "Rename Fixture Chief", exact: true }).boundingBox())!;
    await page.touchscreen.tap(rename.x + rename.width / 2, rename.y + rename.height / 2);
    expect(await selectedId(page)).toBe("chief");
    await expect(card.getByRole("textbox")).toHaveCount(0);
  });
});
