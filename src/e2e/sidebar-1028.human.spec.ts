// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The 1.0.28 sidebar in a real browser: the three layouts at their widths, the Chief's card in its three states, the menus,
// phone and touch, both skins. Own page, own Vite, no harness. Pictures land in the test's output folder.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type ViteDevServer } from "vite";
import { safeWipeSync } from "../../server/testing/safe-wipe.mjs";
import { noCutWords, noSidewaysScroll } from "./look-rules";
import { expect, test, type Page } from "./page-error-guard";
import tailwindcss from "./scoped-tailwind";

const root = fileURLToPath(new URL("../../", import.meta.url));
let server: ViteDevServer, origin: string, cache: string;

const PAGE = `import React from 'react';import {createRoot} from 'react-dom/client';
import {initialState} from '/src/state/store.tsx?original';import {Sidebar} from '/src/components/Sidebar.tsx';
import {WorkspaceSwitch} from '/src/components/cloud/WorkspaceSwitch.tsx';import {HelpHost} from '/src/components/help/HelpHost.tsx';import '/src/styles.css';
import {setQuestionThreads} from '/src/lib/thread-attention.ts';
const q=new URLSearchParams(location.search),h=React.createElement,now=Date.now();
// macOS draws the window buttons itself; here they are drawn for the picture (electron/window-chrome.mjs: 16, 16).
if(q.has('mac'))document.body.insertAdjacentHTML('beforeend','<div aria-hidden="true" data-mac-buttons style="position:fixed;left:16px;top:16px;z-index:99;display:flex;gap:8px;pointer-events:none">'+['#ff5f57','#febc2e','#28c840'].map(c=>'<i style="width:12px;height:12px;border-radius:50%;background:'+c+'"></i>').join('')+'</div>');
const listeners=new Set();window.subscribeFixture=fn=>{listeners.add(fn);return()=>listeners.delete(fn);};window.actions=[];
const base={tasks:[],messages:[],modelSelection:{instanceId:'fixture',model:'test'},description:'',autoApprove:false};
const bot=(id,name,color,more={})=>({...base,id,name,color,threadId:'t-'+id,sidebarLine:{at:now-6e5,text:'Drafted the reply and saved it',role:'bot',kind:'text'},...more});
const working=(id,title)=>({busy:true,activity:'working',turnStartedAt:now-12e4,tasks:[{threadId:'t-'+id,title,busy:true,turnStartedAt:now-12e4}]});
const chief=bot('sable','Sable','orange',{chiefOfStaff:true,chiefScope:'workspace',...(q.get('chief')==='work'?working('sable','Reading the supplier replies'):{})});
const teams=['Sales','Trading desk','Operations','Dev shop','Creator studio','Newsletter'];
const few=q.has('few'),archived=q.has('archived');
const bots=[chief,bot('moss','Moss','pink',q.has('rest')?{}:working('moss','Inbox sweep')),bot('wren','Wren','purple',{unread:true}),
  ...(few?[]:[bot('quill','Quill','cyan',{activity:'waiting-on-you'}),...teams.flatMap((section,i)=>[bot('l'+i,section+' lead','teal',{section,chiefOfStaff:true}),bot('m'+i,section+' helper','blue',{section,...(i===1?{activity:'waiting-on-you'}:{})})])])];
if(q.has('faces')){bots[1].chiefOfStaff=true;bots.push(bot('fern','Fern with a long name','blue',{chiefOfStaff:true}));}
if(q.has('question'))setQuestionThreads({'t-fern':1});
if(archived)bots.push(bot('old','Old bot','cyan',{hidden:true}));
const groups=few?[]:[...(archived?[{id:'oldroom',name:'Old channel',memberIds:['moss'],messages:[],createdAt:now-9e5,hidden:true}]:[]),{id:'office',name:"Alex's office",memberIds:['moss','wren'],messages:[],createdAt:now-9e5},{id:'plan',name:'Launch plan',memberIds:q.has('pair')?['moss','wren']:['moss'],messages:[],createdAt:now-9e5,channelProject:{goal:'Launch'}}];
if(q.has('team')){
  const lead=bots.find(b=>b.id==='l0'), helper=bots.find(b=>b.id==='m0');
  Object.assign(lead,working(lead.id,'Brief'));
  Object.assign(helper,working(helper.id,'Notes'),{activity:'waiting-on-you'});
  helper.tasks.push({threadId:'ask',activity:'waiting-on-you',busy:true});
  bots.push(bot('pin','Pinned','blue',{...working('pin','Report'),section:'Sales',pinned:true}));
  groups.find(g=>g.id==='plan').section='Sales';
  groups.find(g=>g.id==='plan').working=true;
}
if(q.has('crowd')){
  while(bots.length<39)bots.push(bot('extra'+bots.length,'Extra '+bots.length,'teal'));
  bots.push(bot('last','Last','blue',{activity:'waiting-on-you'}));
}
const routines=[{id:'r',name:'Evening note',botId:'sable',enabled:true,nextRunAt:new Date().setHours(23,30,0,0)+864e5}];
const state={...initialState,connected:true,hydrated:true,activeView:q.get('view')||'today',selectedId:q.get('selected')||'',bots,groups,routines,config:{features:{},box:{configured:false}},instances:[]};
const dispatch=action=>{window.actions.push(action);if(action.type==='select'){state.selectedId=action.id;state.activeView='chat';}window.fixtureStore={state:{...state},dispatch};listeners.forEach(fn=>fn());};
window.fixtureStore={state:{...state},dispatch};
const count=q.has('needs')?Number(q.get('needs')):6;const mac=q.has('mac');
const bridge={state:async()=>({enabled:true,paired:[],cpSignedIn:false}),connectStatus:async()=>({}),listHomes:async()=>[]};
function Shell(){const [slot,setSlot]=React.useState(null), [drawer,setDrawer]=React.useState(true);
  return h('div',{className:'flex h-full flex-col'},h(WorkspaceSwitch,{bridge,homeSlot:slot,macInset:mac}),h('div',{className:'flex min-h-0 flex-1'},
    h(Sidebar,{open:drawer,onClose(){setDrawer(false)},homeSlot:setSlot,needs:{count,stale:q.has('stale')},health:{level:'good',line:''}}),h('main',{className:'min-w-0 flex-1 bg-app'})),q.has('desk')&&h(HelpHost,{surface:'desktop',noEngines:false,enginesOff:false,firstRun:null}));}
import('/src/lib/i18n.ts').then(async i=>{if(q.get('lang'))await i.setLocale(q.get('lang'));createRoot(document.getElementById('root')).render(h(Shell));});`;

test.beforeAll(async () => {
  cache = mkdtempSync(join(tmpdir(), "murage-sidebar-1028-"));
  server = await createServer({
    configFile: false, root, cacheDir: cache, envFile: false, resolve: { alias: { "@": join(root, "src") } },
    server: { host: "127.0.0.1", watch: null, hmr: false },
    plugins: [tailwindcss(), {
      name: "sidebar-1028", enforce: "pre",
      resolveId(id) { if (id.endsWith("/src/state/store") || id === "@/state/store") return "\0sb-store"; if (id === "/__sb.js") return "\0sb-page"; },
      load(id) {
        if (id === "\0sb-page") return PAGE;
        if (id === "\0sb-store") return "export * from '/src/state/store.tsx?original';import {useSyncExternalStore} from 'react';export function useStoreIfAny(){return useStore();} export function useStore(){return useSyncExternalStore(window.subscribeFixture,()=>window.fixtureStore);}export function useStoreActions(){return window.fixtureStore;}";
      },
      configureServer(vite) { vite.middlewares.use((req, res, next) => {
        if (!req.url?.startsWith("/__sb?") && req.url !== "/__sb") return next();
        const query = new URLSearchParams(req.url.split("?")[1]), skin = query.get("skin") ?? "dark";
        // On a Mac the app's own bridge is there before the page's code, as from the preload script.
        const bridge = query.has("mac") ? '<script>window.muragebox={platform:"darwin"}</script>' : "";
        res.setHeader("content-type", "text/html");
        res.end(`<!doctype html><html lang="en" data-skin="${skin}"><head><meta charset="UTF-8"><title>Sidebar</title><meta name="viewport" content="width=device-width,initial-scale=1">${bridge}</head><body><div id="root" style="height:100dvh"></div><script type="module" src="/__sb.js"></script></body></html>`);
      }); },
    }],
  });
  await server.listen(0);
  const address = server.httpServer!.address();
  if (!address || typeof address === "string") throw new Error("No fixture port");
  origin = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => { await server?.close(); if (cache) safeWipeSync(cache); });

const bar = (page: Page) => page.getByRole("complementary", { name: "Bots and navigation" });
async function open(page: Page, density: string, query = "", width = 1440, height = 900) {
  await page.setViewportSize({ width, height });
  await page.addInitScript((value) => { localStorage.setItem("murage.sidebarDensity", value); localStorage.setItem("murage.sidebarCollapsedSections.v1", JSON.stringify(["Sales", "Trading desk", "Operations", "Dev shop", "Creator studio", "Newsletter"].map((name) => `section:${name}`))); }, density);
  await page.route("**/api/**", (route) => route.request().url().includes("/src/") ? route.fallback() : route.fulfill({ json: { features: {}, secret: "fixture", ...(query.includes("desk") ? { surface: "desktop" } : {}) } }));
  await page.goto(`${origin}/__sb?${query}`);
  await expect(page.locator('[data-sidebar-bot-row="sable"]')).toBeVisible({ timeout: 45_000 });
  await page.evaluate(() => document.fonts.ready);
}

for (const [density, width] of [["names", 280], ["compact", 280], ["comfortable", 320], ["icons", 72]] as const) for (const skin of ["dark", "light"]) {
  test(`${density}, ${skin}: ${width}px, nothing cut, every button named and big enough`, async ({ page }, info) => {
    await open(page, density, `skin=${skin}&mac&desk`);
    await expect(bar(page)).toHaveCSS("width", `${width}px`);
    await page.screenshot({ path: info.outputPath(`${density}-${skin}.png`) });
    await noSidewaysScroll(page, bar(page).locator(".sb-list"));
    const places = bar(page).locator("[data-door]");
    for (const place of await places.all()) {
      const touch = await page.evaluate(() => !matchMedia("(hover: hover) and (pointer: fine)").matches);
      expect((await place.boundingBox())!.height).toBeGreaterThanOrEqual(density === "icons" ? touch ? 44 : 40 : 52);
    }
    // On Pictures only the numbers hang over their faces' corners on purpose.
    if (density !== "icons") {
      await noCutWords(bar(page));
      const cut = await bar(page).locator('[aria-label="Workspace"] button').evaluateAll((all) => all.filter((el) => el.scrollWidth > el.clientWidth).map((el) => el.textContent));
      expect(cut, "the home switch says its two names in full").toEqual([]);
    }
    const poor = await bar(page).locator("button:visible").evaluateAll((all) => all.filter((el) => {
      const box = el.getBoundingClientRect();
      return !(el.getAttribute("aria-label") || el.textContent?.trim() || el.getAttribute("title")) || box.width < 22 || box.height < 22;
    }).map((el) => el.outerHTML.slice(0, 160)));
    expect(poor).toEqual([]);
  });
}


for (const skin of ["dark", "light"]) test(`sidebar faces and role rims in ${skin}`, async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await open(page, "compact", `skin=${skin}&faces&needs=0&view=chat&selected=wren`, 1440, 1200);
  const chief = page.locator(".sb-chief"), lead = page.locator('[data-sidebar-bot-row="fern"]'), bot = page.locator('[data-sidebar-bot-row="wren"]');
  const paint = async (row: typeof chief, fill: string, rim: string) => {
    const expected = await page.evaluate(([background, shadow]) => {
      const probe = document.createElement("span");
      probe.style.cssText = `background:${background};box-shadow:${shadow}`;
      document.body.append(probe);
      const style = getComputedStyle(probe);
      const result = [style.backgroundColor, style.boxShadow];
      probe.remove();
      return result;
    }, [fill, rim]);
    expect.soft(await row.evaluate(async el => {
      await Promise.all(el.getAnimations().map(animation => animation.finished));
      return [getComputedStyle(el).backgroundColor, getComputedStyle(el).boxShadow];
    })).toEqual(expected);
  };
  const boxes = () => page.locator(".sb-chief, [data-sb-face], .sb-item--bot .sb-row").evaluateAll(rows => rows.map(el => el.getBoundingClientRect().toJSON()));
  await expect(page.locator(".sb-proj__glyph")).toBeVisible();
  const before = await boxes();
  await paint(chief, "var(--tile)", `inset 0 0 0 1px color-mix(in srgb, var(--color-warning) ${skin === "dark" ? 45 : 70}%, transparent)`);
  await paint(lead, "transparent", `inset 0 0 0 1px color-mix(in srgb, var(--color-team-lead) ${skin === "dark" ? 40 : 55}%, transparent)`);
  await paint(bot, "var(--sel)", "inset 0 0 0 1.5px color-mix(in srgb, var(--color-ink) 60%, transparent)");
  for (const [row, color] of [[lead, "--color-team-lead"], [chief, "--color-warning"]] as const) {
    const button = row.locator("[data-sidebar-select]");
    await button.press("Enter");
    await expect(button).toBeFocused();
    await expect(button).toHaveCSS("outline-style", "solid");
    await expect(button).toHaveCSS("outline-width", "2px");
    expect.soft(await button.evaluate(el => parseFloat(getComputedStyle(el).outlineOffset))).toBeGreaterThanOrEqual(1);
    expect.soft(await row.locator("svg.lucide-users, svg.lucide-crown").evaluate(el => getComputedStyle(el).color))
      .toBe(await row.evaluate((el, token) => {
        const probe = document.createElement("span");
        probe.style.color = `var(${token})`;
        el.append(probe);
        const value = getComputedStyle(probe).color;
        probe.remove();
        return value;
      }, color));
    await paint(row, `color-mix(in srgb, var(${color}) 14%, transparent)`, `inset 0 0 0 1.5px var(${color})`);
    await paint(bot, "transparent", "none");
    expect.soft(await boxes()).toEqual(before);
  }
  await page.emulateMedia({ forcedColors: "active" });
  await expect(chief.locator("[data-sidebar-select]")).toHaveCSS("outline-style", "solid");
  expect.soft(await chief.evaluate(el => getComputedStyle(el, "::before").borderWidth)).toBe("2px");
  expect.soft(await bot.locator(".sb-new").evaluate(el => getComputedStyle(el).backgroundColor)).not.toBe("rgba(0, 0, 0, 0)");
  await page.locator('[data-sidebar-select="moss"]').focus();
  expect.soft(await page.locator('[data-sidebar-bot-row="moss"] .sb-status__spin').isVisible()).toBe(true);
});

for (const [density, size, pair] of [["compact", 44, 44], ["comfortable", 44, 44], ["names", 28, 27], ["icons", 30, 29]] as const) {
  test(`sidebar faces fit at 240 and 280 in ${density}`, async ({ page }) => {
    for (const width of [240, 280]) {
      await page.addInitScript(w => localStorage.setItem("murage.sidebarWidth", String(w)), width);
      await open(page, density, "faces&needs=6&view=chat&selected=fern", 1440, 1200);
      const rail = density === "icons", messages = size === 44;
      await expect(bar(page)).toHaveCSS("width", (rail ? 72 : width) + "px");
      const lead = page.locator('[data-sidebar-bot-row="fern"]');
      await expect(page.locator(".sb-proj__glyph")).toBeVisible();
      const side = async (selector: string) => (await page.locator(selector).first().boundingBox())!.width;
      expect.soft(await side(".sb-row [data-sb-face]")).toBe(size);
      expect.soft(await side(".sb-stack")).toBe(pair);
      expect.soft(await side(".sb-proj__glyph")).toBe(messages ? 36 : size);
      expect.soft(await side(rail ? ".sb-chief > :first-child" : ".sb-chief [data-sb-face]")).toBe(rail ? 32 : messages ? 48 : 36);
      if (!rail) {
        expect.soft(await page.locator(".sb-chief").evaluate(el => getComputedStyle(el).marginBottom)).toBe("14px");
        const touch = await page.evaluate(() => matchMedia("(hover: none)").matches);
        expect.soft((await lead.boundingBox())!.height).toBe(messages ? 56 : touch ? 44 : 36);
        expect.soft(await lead.evaluate(el => getComputedStyle(el).gap)).toBe(messages ? "12px" : "10px");
        const overlaps = await page.locator(".sb-row__heading, .sb-row__name, .sb-chief > :first-child, .sb-chief [data-sb-face] + span").evaluateAll(rows => rows.filter(row => {
          const boxes = [...row.children].map(child => child.getBoundingClientRect()).filter(box => box.width);
          return boxes.some((box, i) => box.right > row.getBoundingClientRect().right + 0.1 || (i && boxes[i-1]!.right > box.left));
        }).map(row => row.textContent));
        expect.soft(overlaps).toEqual([]);
      } else {
        expect.soft(await lead.getAttribute("data-tip")).toContain("Team lead");
        expect.soft(await lead.locator("button").getAttribute("aria-label")).toContain("Team lead");
        await expect(lead.locator("svg.lucide-users")).toBeHidden();
        expect.soft(await page.locator(".sb-chief").getAttribute("data-tip")).toContain("Chief of Staff");
        expect.soft(await page.locator(".sb-chief").getAttribute("aria-label")).toContain("Chief of Staff");
      }
      expect(await side('[data-sidebar-bot-row="wren"] .sb-new:visible')).toBe(8);
      await expect(page.locator('[data-sidebar-bot-row="moss"] .sb-status__spin:visible')).toHaveCSS("width", "12px");
      await noSidewaysScroll(page, bar(page).locator(".sb-list"));
    }
  });
}

// The desktop window, with a mouse on every project: under a finger the rows are 44px on purpose (the "phone" part below).
test("Pictures only opens the workspace menu by keyboard and returns focus on Escape", async ({ page }) => {
  await open(page, "icons", "mac&desk");
  const opener = bar(page).getByRole("button", { name: "This computer", exact: true });
  await opener.press("Enter");
  await expect(page.getByRole("menuitemradio", { name: "This computer" })).toBeChecked();
  const connect = page.getByRole("menuitemradio", { name: /Murage Cloud.*set up/ });
  await page.keyboard.press("ArrowDown");
  await expect(connect).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(opener).toBeFocused();
});

for (const height of [900, 600]) for (const menu of ["workspace", "account"]) {
  test(`automatic rail keeps ${menu} commands readable at 1000x${height}`, async ({ page }) => {
    await open(page, "compact", "mac&desk", 1000, height);
    const home = menu === "workspace";
    await bar(page).getByRole("button", { name: home ? "This computer" : "You", exact: true }).click();
    const popup = page.getByRole("menu");
    const command = home ? popup.getByRole("menuitemradio", { name: /Murage Cloud/ }) : popup.getByRole("menuitem", { name: /Health/ });
    await expect(command).toBeVisible();
    await noCutWords(popup);
    await command.click();
    await expect(popup).toBeHidden();
  });
}

for (const name of ["Wren", "Sable"]) for (const action of ["Cancel", "Save"]) {
  test(`inline rename of ${name} respects a pointer press on ${action}`, async ({ page }) => {
    await open(page, "compact");
    await bar(page).getByRole("button", { name: `Rename ${name}` }).dblclick();
    const field = bar(page).getByRole("textbox", { name: "Rename", exact: true });
    await expect(field).toBeVisible();
    expect((await field.boundingBox())!.width).toBeGreaterThanOrEqual(80);
    await field.fill("Robin");
    const log = await page.evaluateHandle(() => (window as unknown as { actions: { type: string }[] }).actions);
    await log.evaluate(actions => actions.splice(0));
    const button = bar(page).getByRole("button", { name: action, exact: true });
    const box = (await button.boundingBox())!;
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await expect(field).toBeHidden();
    const actions = await log.evaluate(entries => entries.filter(a => ["select", "updateBot"].includes(a.type)));
    expect(actions).toEqual(action === "Cancel" ? [] : [{ type: "updateBot", botId: name.toLowerCase(), patch: { name: "Robin" } }]);
  });
}

// Spec, "Row 0" and the list: the 44px window row sits above the home switch; 36px bots, 32px groups after one 6px gap.
test.describe("the desktop window", () => {
test.use({ hasTouch: false, isMobile: false });
test("the desktop list against the approved picture: one top row on a Mac, the rows' heights and weights, a full foot", async ({ page }, info) => {
  await open(page, "names", "mac&desk&needs=6");
  const box = async (selector: string) => (await bar(page).locator(selector).first().boundingBox())!;
  const buttons = (await page.locator("[data-mac-buttons]").boundingBox())!, home = await box('[aria-label="Workspace"]'), search = await box(".sb-search");
  await info.attach("top row", { body: JSON.stringify({ buttons, home, search }) });
  const create = await box('[aria-controls="sidebar-create-options"]');
  expect(Math.abs(buttons.y + buttons.height / 2 - (create.y + create.height / 2)), "New beside window buttons").toBeLessThanOrEqual(1);
  expect(create.x).toBeGreaterThanOrEqual(buttons.x + buttons.width);
  expect(home.y).toBe(44);
  expect(home.x).toBe(8);
  expect(home.x + home.width).toBeLessThanOrEqual(280 - 8);
  expect(search.y).toBe(home.y + home.height + 8);
  expect(search.width).toBe(home.width);
  const tops = (selector: string) => bar(page).locator(selector).evaluateAll((all) => all.map((el) => { const at = el.getBoundingClientRect(); return { top: at.top, height: at.height }; }));
  const steps = (rows: { top: number }[]) => rows.slice(1).map((row, i) => row.top - rows[i]!.top);
  const rows = await tops('[data-sidebar-section-id]:last-child .sb-row');
  expect(rows.map((row) => row.height)).toEqual([36, 36, 36]);
  expect(steps(rows)).toEqual([37, 37]);
  const folded = await tops('[data-collapsed="true"] > .sb-head');
  expect(folded.map((head) => head.height)).toEqual([32, 32, 32, 32, 32, 32]);
  expect(steps(folded)).toEqual([33, 33, 33, 33, 33]);
  const above = (await tops('.sb-section:not([data-collapsed="true"]) .sb-row')).filter((row) => row.top < folded[0]!.top).at(-1)!;
  expect(folded[0]!.top - above.top - above.height, "one gap before the groups").toBe(6);
  const type = (selector: string) => bar(page).locator(selector).first().evaluate((el) => `${getComputedStyle(el).fontWeight} ${getComputedStyle(el).fontSize}`);
  expect(await type(".sb-lh > span")).toBe("600 12px");
  expect(await type('[data-collapsed="true"] .sb-head__label')).toBe("500 13px");
  expect(await type('[data-sidebar-bot-row="moss"] .sb-row__name')).toBe("500 14px");
  await expect(bar(page).locator("[data-phone-status]")).toBeInViewport({ ratio: 1 });
  await expect(bar(page).getByRole("button", { name: /help/i })).toBeInViewport({ ratio: 1 });
  await expect(bar(page).getByRole("button", { name: "App settings" })).toBeInViewport({ ratio: 1 });
});
});

test("the menus of the rows open without the network, and Copy conversation ID copies", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  // The pointer rests beside the sidebar, not on it.
  await page.mouse.move(1200, 500);
  await open(page, "compact");
  // Nobody has touched the sidebar yet; the first screen is there and quiet.
  await page.waitForLoadState("networkidle");
  await page.waitForTimeout(1000);
  await context.setOffline(true);
  await page.locator('[data-sidebar-bot-row="moss"]').hover();
  await page.getByRole("button", { name: "More actions for Moss" }).click();
  await page.locator("[data-bot-menu]").getByRole("menuitem", { name: "More", exact: true }).click();
  await page.locator("[data-bot-menu]").getByRole("menuitem", { name: "Copy conversation ID" }).click();
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("t-moss");
  await page.locator('[data-sb-kind="channel"]').first().click({ button: "right" });
  await expect(page.locator("[data-room-menu]")).toContainText("Copy conversation ID");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "New or share" }).click();
  await expect(page.locator("#sidebar-create-options")).toContainText("New bot");
});

for (const [name, row, menu] of [
  ["a bot", '[data-sidebar-select="moss"]', "[data-bot-menu]"], ["the Chief", '[data-sidebar-select="sable"]', "[data-bot-menu]"], ["a channel", '[data-sb-kind="channel"]', "[data-room-menu]"],
] as const) test(`Shift+F10 on ${name}: the focus is in its menu, the arrows stay there, Escape gives it back`, async ({ page }) => {
  await open(page, "compact");
  const from = page.locator(row).first();
  await from.focus();
  await page.keyboard.press("Shift+F10");
  const popup = page.locator(menu).getByRole("menu");
  await expect(popup).toBeVisible();
  const items = popup.locator("button:enabled");
  await expect(items.first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(items.nth(1)).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await page.keyboard.press("ArrowUp");
  await expect(items.last()).toBeFocused();
  expect(await page.evaluate(() => (window as never as { actions: { type: string }[] }).actions.filter((a) => a.type === "select"))).toEqual([]);
  await page.keyboard.press("Escape");
  await expect(page.locator(menu)).toHaveCount(0);
  await expect(from).toBeFocused();
});

test("the Chief's card: six wait, it works, it rests; and the count is the place's own", async ({ page }, info) => {
  await open(page, "names", "needs=6&rest");
  const line = page.locator(".sb-chief .sb-line");
  await expect(line).toHaveText("6 need you");
  await expect(page.locator("[data-needs-you-count]")).toHaveText("6");
  await open(page, "names", "needs=0&chief=work");
  await expect(line).toContainText("Reading the supplier replies");
  await expect(line.getByRole("button", { name: "Stop Sable" })).toBeVisible();
  await page.screenshot({ path: info.outputPath("chief-work.png") });
  await line.getByRole("button", { name: "Stop Sable" }).click();
  expect(await page.evaluate(() => (window as never as { actions: { type: string }[] }).actions.map((a) => a.type))).toContain("interrupt");
  await open(page, "names", "needs=0&rest");
  await expect(line).toContainText("Evening note");
  await page.screenshot({ path: info.outputPath("chief-idle.png") });
});

test("working bots open Today by keyboard and stale needs keep their warning and destination", async ({ page }) => {
  const line = page.locator(".sb-chief .sb-line button").first();
  const actions = () => page.evaluate(() => (window as unknown as { actions: { type: string }[] }).actions.map(a => a.type));
  await open(page, "names", "needs=0&view=chat");
  await expect(line).toHaveText("1 bot working");
  await line.press("Enter");
  expect(await actions()).toContain("showToday");
  await open(page, "names", "needs=2&stale");
  await expect(line).toHaveText("1 bot working · 2 ? need you");
  await line.press("Space");
  expect(await actions()).toContain("showNeedsYou");
});

test("working bots on a team include its lead, exclude pinned and project rows, and follow search", async ({ page }) => {
  await open(page, "names", "team&needs=1");
  const team = page.locator('[data-section="Sales"]');
  const toggle = team.locator("button[aria-expanded]").first();
  await expect(team.locator(".sb-need")).toHaveText("1");
  await expect(toggle).toHaveAccessibleName(/Sales.*1 waiting for you.*2 working/);
  await expect(team.locator("span:not(.sr-only)", { hasText: /^2 working$/ })).toBeVisible();
  await expect(page.locator('[data-section="Your bots"]')).toContainText("1 working");
  await expect(page.locator(".sb-chief .sb-line")).toHaveText("4 bots working · 1 needs you");
  await toggle.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(team).toContainText("2 working");
  await expect(page.locator('[data-sidebar-bot-row="m0"] [data-sidebar-mark=waiting]')).toBeVisible();
  await page.locator(".sb-search input").fill("Sales lead");
  await expect(team).toContainText("1 working");
  await expect(page.locator(".sb-chief .sb-line")).toHaveText("4 bots working · 1 needs you");
});

test("automatic folding keeps the last question visible among forty bots", async ({ page }) => {
  await open(page, "names", "crowd&few&needs=1");
  await expect(page.locator('[data-sidebar-bot-row="last"] [data-sidebar-mark=waiting]')).toBeVisible();
  await expect(page.locator('[data-sidebar-bot-row="extra38"]')).toHaveCount(0);
});

test("View: opens under its button, moves with the arrows, and changes the list", async ({ page }, info) => {
  await open(page, "compact");
  const view = page.getByRole("button", { name: "View", exact: true });
  await view.focus();
  await page.keyboard.press("Enter");
  const menu = page.getByRole("menu", { name: "View" });
  await expect(menu).toBeVisible();
  await expect(menu.getByRole("menuitemradio", { name: /last message/ })).toHaveAttribute("aria-checked", "true");
  await page.screenshot({ path: info.outputPath("view-menu.png") });
  await page.keyboard.press("Escape");
  await expect(view).toBeFocused();
  await page.keyboard.press("Enter");
  await menu.getByRole("menuitemradio", { name: /Pictures only/ }).click();
  await expect(bar(page)).toHaveCSS("width", "72px");
  await page.getByRole("button", { name: /^Groups:/ }).click();
  await expect(page.getByRole("menu", { name: "Groups" })).toContainText("Sales lead");
  // The second button beside each row lies inside the menu and is no stop of the arrows.
  await expect(page.getByRole("menuitem", { name: "More actions for Sales lead" })).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Home");
  await page.keyboard.press("ArrowDown");
  await expect(page.locator("#sidebar-list-menu .lk-menu-row").nth(1)).toBeFocused();
  await page.screenshot({ path: info.outputPath("groups-menu.png") });
});

// The smallest window (electron/main.mjs: 900x600). On Windows its own title bar takes some 31px of the 600.
test.describe("the smallest desktop window", () => {
test.use({ hasTouch: false, isMobile: false });
for (const [name, query, height] of [["mac", "mac", 600], ["windows", "", 569]] as const) for (const skin of ["dark", "light"]) {
  test(`the smallest window, ${name}, ${skin}: Pictures only shows three faces or more, and the places keep their names and tooltips`, async ({ page }, info) => {
    await open(page, "icons", `skin=${skin}&desk&${query}`, 900, height);
    // The foot is full, as in the app: Phone, Help, Settings and the person.
    await expect(bar(page).locator("[data-phone-status]")).toBeVisible();
    await expect(bar(page).locator(".sb-foot button:visible")).toHaveCount(4);
    await page.screenshot({ path: info.outputPath(`smallest-${name}-${skin}.png`) });
    const seen = await bar(page).locator(".sb-list").evaluate((list) => {
      const view = list.getBoundingClientRect();
      return [...list.querySelectorAll(".sb-row")].filter((row) => { const box = row.getBoundingClientRect(); return box.top >= view.top && box.bottom <= view.bottom; }).length;
    });
    expect(seen).toBeGreaterThanOrEqual(3);
    for (const place of await bar(page).locator("[data-door]").all()) await expect(place).toBeInViewport({ ratio: 1 });
    for (const name of ["Today", "Chats", "Needs you, 6 waiting", "Routines"]) {
      const door = bar(page).getByRole("button", { name, exact: true });
      await expect(door).toBeVisible();
      await expect(door).toHaveAttribute("title", name);
    }
    await expect(bar(page).getByRole("button", { name: "App settings" })).toBeInViewport({ ratio: 1 });
    const small = await bar(page).locator("button:visible").evaluateAll((all) => all.filter((el) => el.getBoundingClientRect().height < 32 || el.getBoundingClientRect().width < 32).map((el) => el.outerHTML.slice(0, 160)));
    expect(small).toEqual([]);
    await noSidewaysScroll(page, bar(page).locator(".sb-list"));
  });
}
});

test("the first press on each menu shows it at once, by pointer and by keyboard", async ({ page }, info) => {
  const took: string[] = [];
  const first = async (name: string, menu: string, press: () => Promise<void>) => {
    await open(page, "compact");
    // From the press to the menu in the page, on the page's own clock.
    await page.evaluate((selector) => {
      const w = window as never as { took?: number };
      let at = 0;
      for (const kind of ["click", "contextmenu"]) addEventListener(kind, () => { at ||= performance.now(); }, true);
      const look = () => { if (at && document.querySelector(selector)) w.took ??= performance.now() - at; else requestAnimationFrame(look); };
      look();
    }, menu);
    await press();
    await page.waitForFunction(() => (window as never as { took?: number }).took !== undefined);
    const ms = await page.evaluate(() => (window as never as { took: number }).took);
    took.push(`${name}: ${ms.toFixed(1)} ms`);
    // Under what a person notices; a lazy menu held back by React takes 300.
    expect(ms, name).toBeLessThan(200);
  };
  const create = page.getByRole("button", { name: "New or share" });
  await first("+ by pointer", "#sidebar-create-options button", async () => { await create.hover(); await page.waitForTimeout(500); await create.click(); });
  await expect(page.locator("#sidebar-create-options button").first()).toBeFocused();
  await first("+ by keyboard", "#sidebar-create-options button", async () => { await create.focus(); await page.waitForTimeout(500); await page.keyboard.press("Enter"); });
  await expect(page.locator("#sidebar-create-options button").first()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(create).toBeFocused();
  const moss = page.locator('[data-sidebar-bot-row="moss"]');
  await first("a bot's menu", "[data-bot-menu] [role=menu]", async () => { await moss.hover(); await page.waitForTimeout(500); await moss.click({ button: "right" }); });
  const office = page.locator('[data-sb-kind="channel"]').first();
  await first("a channel's menu", "[data-room-menu] [role=menu]", async () => { await office.hover(); await page.waitForTimeout(500); await office.click({ button: "right" }); });
  await first("View", "#sidebar-list-menu", async () => { const view = page.locator("[data-sidebar-view]"); await view.hover(); await page.waitForTimeout(500); await view.click(); });
  writeFileSync(info.outputPath("first-press.txt"), took.join("\n"));
});

test("Pictures only names a face on hover", async ({ page }, info) => {
  await open(page, "icons");
  const face = page.locator('[data-sidebar-bot-row="wren"] [data-sb-face]');
  const before = await face.boundingBox();
  await page.locator('[data-sidebar-bot-row="wren"]').hover();
  await page.waitForTimeout(700);
  await page.screenshot({ path: info.outputPath("rail-tip.png") });
  expect(await face.boundingBox(), "the face stays where it is").toEqual(before);
  expect(await page.locator('[data-sidebar-bot-row="wren"]').evaluate((el) => getComputedStyle(el, "::after").content)).toContain("Wren · unread");
});

test("you are here: the open bot's row, and no place is lit", async ({ page }, info) => {
  await open(page, "names", "view=chat&selected=wren");
  await expect(page.locator('[data-sidebar-select="wren"]')).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("[data-door][aria-current]")).toHaveCount(0);
  await page.screenshot({ path: info.outputPath("here.png") });
});

test("a first list says how to get another bot", async ({ page }, info) => {
  await open(page, "names", "few&needs=0");
  await expect(page.locator(".sb-new-bot")).toHaveText("New bot");
  await page.screenshot({ path: info.outputPath("few.png") });
});

test("long German words stay inside", async ({ page }, info) => {
  for (const density of ["names", "icons"]) {
    await open(page, density, "lang=de");
    await page.screenshot({ path: info.outputPath(`german-${density}.png`) });
    await noSidewaysScroll(page, bar(page).locator(".sb-list"));
    if (density !== "icons") await noCutWords(bar(page));
  }
});

test("less motion: the ring does not turn", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await open(page, "names", "needs=0&chief=work");
  expect(await page.locator(".sb-chief .sb-status__spin").evaluate((el) => getComputedStyle(el).animationName)).not.toMatch(/spin/);
});

test.describe("phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  for (const close of [false, true]) test(`archive keeps Restore usable with the drawer ${close ? "closed" : "open"}`, async ({ page }) => {
    await open(page, "compact", "archived&selected=moss", 390, 844);
    const hidden: boolean[] = [];
    await page.route("**/api/bots/wren", route => {
      const patch = route.request().postDataJSON();
      hidden.push(patch.hidden);
      return route.fulfill({ json: { bot: { id: "wren", name: "Wren", ...patch } } });
    });
    await bar(page).getByRole("button", { name: "Archive Wren" }).tap();
    const restore = page.getByRole("button", { name: "Restore", exact: true });
    await expect(restore).toBeVisible();
    if (close) {
      await page.keyboard.press("Escape");
      await expect(bar(page)).not.toBeInViewport();
    }
    const toast = page.getByRole("status").filter({ has: restore });
    expect(await toast.evaluate(el => el.clientWidth >= [...el.querySelectorAll("button")].reduce((w, b) => w + b.offsetWidth, 0)),
      "the phone notice has room for Restore and Dismiss").toBe(true);
    await noSidewaysScroll(page, toast);
    await noCutWords(toast);
    await expect(restore).toBeInViewport({ ratio: 1 });
    await restore.tap();
    await expect(toast).toBeHidden();
    expect(hidden).toEqual([true, false]);
  });
  test("the drawer keeps its rows, its buttons at 44px and no strip of pictures", async ({ page }, info) => {
    await open(page, "icons", "", 390, 844);
    await expect(page.locator('[data-sidebar-bot-row="moss"] .sb-row__name')).toBeVisible();
    await page.screenshot({ path: info.outputPath("phone.png") });
    // The drawer has no narrower form: nothing to hide it into.
    await expect(page.getByRole("button", { name: "Collapse sidebar" })).toHaveCount(0);
    const small = await bar(page).locator(".sb-ib:visible, .sb-place:visible, .sb-row:visible").evaluateAll((all) => all.filter((el) => el.getBoundingClientRect().height < 40).map((el) => `${el.className} ${el.getBoundingClientRect().height}`));
    expect(small).toEqual([]);
  });
  for (const [width, height] of [[390, 844], [320, 568], [667, 375]] as const) for (const skin of ["dark", "light"]) {
    test(`the + menu and its bot picker lie whole inside ${width}x${height}, ${skin}`, async ({ page }, info) => {
      await open(page, "names", `skin=${skin}&archived`, width, height);
      const menu = page.locator("#sidebar-create-options");
      const inside = async (what: string) => {
        const box = (await menu.boundingBox())!;
        expect(box.width, what).toBeGreaterThanOrEqual(220);
        expect(box.x, what).toBeGreaterThanOrEqual(0);
        expect(box.y, what).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width, what).toBeLessThanOrEqual(width);
        expect(box.y + box.height, what).toBeLessThanOrEqual(height);
        // And drawn there: its own corners are on top, not cut off by the drawer.
        expect(await menu.evaluate((el) => { const b = el.getBoundingClientRect(); return [[b.left + 12, b.top + 12], [b.right - 12, b.top + 12], [b.left + 12, b.bottom - 12], [b.right - 12, b.bottom - 12]].map(([x, y]) => el.contains(document.elementFromPoint(x!, y!))); }), what).toEqual([true, true, true, true]);
      };
      await page.getByRole("button", { name: "New or share" }).tap();
      const last = menu.getByRole("menuitem", { name: /Archived channels/ });
      await expect(menu.getByRole("menuitem").first()).toBeVisible();
      await inside("the menu");
      await page.screenshot({ path: info.outputPath(`phone-${width}-menu-${skin}.png`) });
      await last.scrollIntoViewIfNeeded();
      await expect(last).toBeInViewport({ ratio: 1 });
      await menu.getByRole("menuitem").first().tap();
      await expect(menu.getByRole("option").first()).toBeVisible();
      await inside("the bot picker");
      await page.screenshot({ path: info.outputPath(`phone-${width}-picker-${skin}.png`) });
    });
  }
});

test("German rail account commands stay reachable at the largest text size", async ({ page }) => {
  await open(page, "compact", "desk&mac&lang=de", 1000, 600);
  await page.evaluate(() => { document.documentElement.style.fontSize = "200%"; });
  await bar(page).getByRole("button", { name: "Du", exact: true }).click();
  const menu = page.getByRole("menu");
  const health = menu.getByRole("menuitem", { name: /Zustand/ });
  await expect(health).toBeFocused();
  expect(await health.evaluate(el => {
    const box = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
  }), "the focused Health command accepts a pointer press").toBe(true);
  await page.keyboard.press("End");
  await expect(menu.getByRole("menuitem", { name: /Einstellungen/ })).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Home");
  await health.click();
  await expect(menu).toBeHidden();
});

for (const width of [390, 1440]) test(`archived notice leaves sidebar controls reachable at ${width}`, async ({ page }, info) => {
  await open(page, "compact", "archived&selected=moss&desk", width, width === 390 ? 844 : 900);
  await page.route("**/api/bots/wren", route => route.fulfill({ json: { bot: { id: "wren", name: "Wren", ...route.request().postDataJSON() } } }));
  await page.locator('[data-sidebar-bot-row="wren"]').hover();
  await bar(page).getByRole("button", { name: "Archive Wren" }).click();
  const restore = page.getByRole("button", { name: "Restore", exact: true });
  const toast = page.getByRole("status").filter({ has: restore });
  await expect(toast).toBeVisible();
  for (const skin of ["light", "dark"]) {
    await page.evaluate(value => document.documentElement.dataset.skin = value, skin);
    await page.screenshot({ path: info.outputPath(`archive-${width}-${skin}.png`), animations: "disabled" });
  }
  expect(await toast.evaluate(el => {
    const rect = el.getBoundingClientRect();
    const covered = [...document.querySelectorAll("aside button, aside a[href]")].filter(button => {
      if (el.contains(button)) return false;
      const b = button.getBoundingClientRect();
      const x = b.left + b.width / 2, y = b.top + b.height / 2;
      if (x <= rect.left || x >= rect.right || y <= rect.top || y >= rect.bottom) return false;
      const hits = document.elementsFromPoint(x, y);
      return el.contains(hits[0]) && hits.includes(button);
    });
    return covered.map(button => button.getAttribute("aria-label") ?? button.textContent);
  })).toEqual([]);
  await expect(restore).toBeInViewport({ ratio: 1 });
  await noSidewaysScroll(page, toast);
  await bar(page).getByRole("button", { name: "App settings" }).click({ trial: true });
  await restore.click();
  await expect(toast).toBeHidden();
});

for (const [density, width] of [["icons", 1440], ["names", 1440], ["compact", 1440], ["compact", 390]] as const) {
  test(`project folder lines up with a bot picture in ${density} at ${width}`, async ({ page }, info) => {
    await open(page, density, "pair&desk", width, width === 390 ? 844 : 900);
    const project = bar(page).locator('[data-sb-kind="project"]');
    const bot = page.locator('[data-sidebar-bot-row="moss"]');
    await project.scrollIntoViewIfNeeded();
    for (const skin of ["light", "dark"]) {
      await page.evaluate(value => document.documentElement.dataset.skin = value, skin);
      await page.screenshot({ path: info.outputPath(`folder-${density}-${width}-${skin}.png`), animations: "disabled" });
    }
    await expect(project.locator("svg.lucide-folder")).toBeVisible();
    expect(await project.locator(".sb-stack, [role=img]").first().isVisible()).toBe(false);
    const box = (el: Element) => {
      const { x, width, height } = el.getBoundingClientRect();
      return { x, width, height };
    };
    const face = await bot.locator("[data-sb-face] > :first-child").evaluate(box);
    const tile = await project.locator("svg.lucide-folder").locator("..").evaluate(box);
    const size = density === "icons" ? 30 : density === "names" ? 28 : 44;
    expect.soft([face.width, face.height]).toEqual([size, size]);
    expect(tile).toEqual({ x: face.x, width: Math.min(size, 36), height: Math.min(size, 36) });
    if (density !== "icons") {
      const touch = await page.evaluate(() => matchMedia("(hover: none), (width < 48rem)").matches);
      expect((await project.boundingBox())!.height).toBe(touch ? 44 : 40);
      expect(await project.locator(".sb-proj__name").evaluate(el => el.getBoundingClientRect().x))
        .toBe(await bot.locator(".sb-row__name").evaluate(el => el.getBoundingClientRect().x));
      await project.click();
      await expect(project).toHaveAttribute("aria-expanded", "true");
    }
  });
}

test.describe("touch sidebar", () => {
  test.use({ hasTouch: true });
  test("a leader with a question keeps both marks reachable at 240px", async ({ page }) => {
    await page.addInitScript(() => localStorage.setItem("murage.sidebarWidth", "240"));
    await open(page, "compact", "faces&question");
    await expect(bar(page)).toHaveCSS("width", "240px");
    const lead = page.locator('[data-sidebar-bot-row="fern"]');
    await lead.scrollIntoViewIfNeeded();
    const name = lead.getByRole("button", { name: /Rename Fern/ });
    const role = lead.locator("svg.lucide-users");
    const question = lead.locator("[data-question-badge]");
    await expect(lead.locator("[data-sidebar-select]")).toHaveAccessibleName(/Team lead.*1 question/);
    await expect(name).toHaveCSS("text-overflow", "ellipsis");
    expect(await name.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
    const label = (await name.boundingBox())!;
    const icon = (await role.boundingBox())!;
    const badge = (await question.boundingBox())!;
    expect(label.width).toBeGreaterThanOrEqual(24);
    expect(label.x + label.width).toBeLessThanOrEqual(icon.x);
    expect(icon.x + icon.width).toBeLessThanOrEqual(badge.x);
    for (const mark of [icon, badge]) {
      await page.touchscreen.tap(mark.x + mark.width / 2, mark.y + mark.height / 2);
      expect(await page.evaluate(() => (window as unknown as { actions: unknown[] }).actions.splice(0))).toContainEqual({ type: "select", id: "fern" });
    }
  });
});
