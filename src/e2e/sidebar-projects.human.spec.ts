// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.29, projects in the sidebar, in a real browser: rows at their heights, a drag with a real pointer, files from the
// computer, Undo, the menu and the phone sheet, both skins. Own page, own Vite, no harness, made-up projects only. Pictures
// land in the test's output folder.
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer, type ViteDevServer } from "vite";
import { safeWipeSync } from "../../server/testing/safe-wipe.mjs";
import { noSidewaysScroll } from "./look-rules";
import { expect, test, type Page } from "./page-error-guard";
import tailwindcss from "./scoped-tailwind";

const root = fileURLToPath(new URL("../../", import.meta.url));
let server: ViteDevServer, origin: string, cache: string;

const PAGE = `import React from 'react';import {createRoot} from 'react-dom/client';import {createPortal} from 'react-dom';
import {initialState} from '/src/state/store.tsx?original';import {Sidebar} from '/src/components/Sidebar.tsx';
import {WorkspaceSwitchView} from '/src/components/cloud/WorkspaceSwitch.tsx';import '/src/styles.css';
const q=new URLSearchParams(location.search),h=React.createElement,now=Date.now(),min=6e4;
if(q.has('mac'))document.body.insertAdjacentHTML('beforeend','<div aria-hidden="true" style="position:fixed;left:16px;top:16px;z-index:99;display:flex;gap:8px;pointer-events:none">'+['#ff5f57','#febc2e','#28c840'].map(c=>'<i style="width:12px;height:12px;border-radius:50%;background:'+c+'"></i>').join('')+'</div>');
const listeners=new Set();window.subscribeFixture=fn=>{listeners.add(fn);return()=>listeners.delete(fn);};window.actions=[];
const bot=(id,name,color,more={})=>({tasks:[],messages:[],modelSelection:{instanceId:'fixture',model:'test'},description:'',autoApprove:false,id,name,color,threadId:'t-'+id,...more});
const bots=[bot('sable','Sable','orange',{chiefOfStaff:true,chiefScope:'workspace'}),
  bot('moss','Moss','pink',{section:'Studio',busy:true,activity:'working',turnStartedAt:now-12e4,tasks:[{threadId:'t-moss',title:'Prices',busy:true,turnStartedAt:now-12e4}]}),bot('wren','Wren','purple',{section:'Studio'}),
  ...['Quill','Juno','Ivo'].map((name,i)=>bot(name.toLowerCase(),name,['cyan','teal','blue'][i],{section:'Sales'}))];
const thread=(threadId,title,ago,more={})=>({threadId,title,createdAt:now-9e8,...(ago===undefined?{}:{lastActivityAt:now-ago*min}),...more});
const project=(id,name,tasks,more={})=>({id,name,threadId:'project-'+id,memberIds:['wren','moss'],messages:[],bulletin:'',defaultResponder:{kind:'member',botId:'wren'},createdAt:now-9e8,channelProject:{goal:'g'},tasks,...more});
const fresh=q.has('fresh');
const groups=[
  ...(fresh?[project('garden','Garden plan',[thread('project-garden','Chat')])]:[]),
  project('web','Website relaunch',[thread('project-web','Chat',3),thread('checklist','Launch checklist',9,{projectStatus:'waiting'}),thread('price','Price page',12,{projectStatus:'working'}),thread('photo','Photo shoot brief',40,{unread:true}),thread('welcome','Welcome page',60*24*4)]),
  project('supplier','Supplier review',[thread('project-supplier','Chat',60*30)]),
  project('news','Spring newsletter',[thread('project-news','Chat',60*50),thread('n1','First draft',60*60),thread('n2','Pictures',60*70)]),
  ...['Moss and Wren','Moss and Quill','Wren and Juno','Ivo and Juno'].map((name,i)=>({id:'dm'+i,name,dm:true,threadId:'dm'+i,memberIds:['moss','wren'],messages:[],createdAt:now-9e8}))];
const state={...initialState,activeView:'chat',selectedId:'web',bots,groups,routines:[],sidebarProjectOrder:[],config:{features:{},box:{configured:false}},instances:[]};
const patch=(id,to)=>{state.groups=state.groups.map(g=>g.id===id?{...g,...to}:g);};
const dispatch=action=>{window.actions.push(action);
  if(action.type==='select'){state.selectedId=action.id;state.activeView='chat';}
  if(action.type==='switchGroupTask')patch(action.groupId,{threadId:action.threadId});
  if(action.type==='sidebarProjectOrder')state.sidebarProjectOrder=action.projects;
  if(action.type==='groupPatched')patch(action.group.id,{section:action.group.section});
  window.fixtureStore={state:{...state},dispatch};listeners.forEach(fn=>fn());};
window.fixtureStore={state:{...state},dispatch};
function Shell(){const [slot,setSlot]=React.useState(null);const strip=h(WorkspaceSwitchView,{view:'computer',macInset:q.has('mac'),inSidebar:Boolean(slot),onComputer(){},onCloud(){}});
  return h('div',{className:'flex h-full flex-col'},slot?createPortal(strip,slot):matchMedia('(width < 48rem)').matches?null:strip,h('div',{className:'flex min-h-0 flex-1'},
    h(Sidebar,{open:true,onClose(){},homeSlot:setSlot,needs:{count:5,stale:false},health:{level:'good',line:''}}),h('main',{className:'min-w-0 flex-1 bg-app'})));}
import('/src/lib/i18n.ts').then(()=>createRoot(document.getElementById('root')).render(h(Shell)));`;

test.beforeAll(async () => {
  cache = mkdtempSync(join(tmpdir(), "murage-sidebar-projects-"));
  server = await createServer({
    configFile: false, root, cacheDir: cache, envFile: false, resolve: { alias: { "@": join(root, "src") } },
    optimizeDeps: { entries: ["src/components/Sidebar.tsx"] },
    server: { host: "127.0.0.1", watch: null, hmr: false },
    plugins: [tailwindcss(), {
      name: "sidebar-projects", enforce: "pre",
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

type Call = { method: string; path: string; body?: Record<string, unknown> };
/** The computer's answers, and everything it was asked to change. */
async function open(page: Page, query = "", width = 1440, height = 900): Promise<Call[]> {
  const calls: Call[] = [];
  await page.setViewportSize({ width, height });
  await page.addInitScript(() => { localStorage.setItem("murage.sidebarDensity", "names"); localStorage.setItem("murage.sidebarCollapsedSections.v1", JSON.stringify(["section:Sales", "builtin:bot-chats"])); });
  await page.route("**/api/**", async (route) => {
    const request = route.request(), url = new URL(request.url());
    if (url.pathname.startsWith("/src/")) return route.fallback();
    if (request.method() === "GET") return route.fulfill({ json: { features: {}, secret: "fixture", surface: page.url().includes("paired") ? "remote" : "desktop" } });
    const file = url.searchParams.get("path"), body = file === null ? request.postDataJSON() as Record<string, unknown> : undefined;
    calls.push({ method: request.method(), path: file === null ? url.pathname : `${url.pathname}?${file}`, body });
    if (file === "late.txt" || (file === "b.txt" && calls.some(call => call.path.endsWith("/files/undo")))) return route.fulfill({ status: 409, json: { error: "The project's folder was changed meanwhile, so copying stopped.", code: "drop_ended" } });
    if (file !== null) return route.fulfill({ json: { path: file, bytes: 1, drop: "d1" } });
    if (url.pathname.endsWith("/files/undo")) return route.fulfill({ json: { removed: 3 } });
    if (request.method() === "PATCH") return route.fulfill({ json: { group: { id: url.pathname.split("/").at(-1), section: body?.section ?? undefined } } });
    return route.fulfill({ json: body ?? {} });
  });
  await page.goto(`${origin}/__sb?${query.includes("paired") ? "" : "mac&"}${query}`);
  await expect(page.locator('[data-sidebar-project="news"]')).toBeVisible({ timeout: 45_000 });
  await page.evaluate(() => document.fonts.ready);
  return calls;
}
const list = (page: Page) => page.locator(".sb-list");
const row = (page: Page, id: string) => page.locator(`[data-sidebar-project="${id}"] [data-sb-kind="project"]`);
const heading = (page: Page, id: string) => page.locator(`[data-sidebar-section-id="${id}"] .sb-head`);
const order = (page: Page) => page.locator("[data-sidebar-project]").evaluateAll((all) => all.map((el) => el.getAttribute("data-sidebar-project")));
const middle = async (target: ReturnType<Page["locator"]>, down = 0.5) => { const box = (await target.boundingBox())!; return [box.x + 60, box.y + box.height * down] as const; };
async function over(page: Page, [x, y]: readonly [number, number]) {
  await page.mouse.move(x, y, { steps: 6 });
  await page.mouse.move(x + 1, y); // the last move's dragover arrives with the next one
}
async function carry(page: Page, id: string, ...to: (readonly [number, number])[]) {
  await page.mouse.move(...await middle(row(page, id)));
  await page.mouse.down();
  for (const at of to) await over(page, at);
}
/** Files held over a place, as the browser reports a drag from another window. */
const files = (page: Page, selector: string, type: "dragover" | "drop", names: string[]) => page.locator(selector).first().evaluate((el, [type, names]) => {
  const data = new DataTransfer(), box = el.getBoundingClientRect();
  for (const name of names as string[]) data.items.add(new File(["x"], name, { type: "text/plain" }));
  el.dispatchEvent(new DragEvent(type as string, { bubbles: true, cancelable: true, dataTransfer: data, clientX: box.x + 40, clientY: box.y + box.height / 2 }));
}, [type, names] as const);

for (const skin of ["dark", "light"]) {
  test.describe(skin, () => {
    test("at rest: project and chat row heights, Main first and New thread last; opening and stepping by keyboard", async ({ page }, info) => {
      await open(page, `skin=${skin}`);
      await page.screenshot({ path: info.outputPath(`rest-${skin}.png`) });
      const heights = (selector: string) => page.locator(selector).evaluateAll((all) => [...new Set(all.map((el) => el.getBoundingClientRect().height))]);
      const touch = await page.evaluate(() => matchMedia("(hover: none)").matches);
      expect([await heights(".sb-proj"), await heights(".sb-chats button.sb-row")]).toEqual(touch ? [[44], [44]] : [[40], [32]]);
      await expect(page.locator('[data-sidebar-project="web"] .sb-chats .sb-row')).toHaveText([/Main/, /^Launch checklist/, /^Price page/, /^Photo shoot brief/, /^Welcome page/, /New thread/]);
      await noSidewaysScroll(page, list(page));
      await row(page, "supplier").focus();
      await page.keyboard.press("ArrowRight");
      await expect(page.locator('[data-sidebar-project="supplier"] .sb-chats')).toBeVisible();
      await page.keyboard.press("ArrowDown");
      await expect(page.locator('[data-sidebar-project="supplier"] .sb-chats .sb-row').first()).toBeFocused();
      await page.keyboard.press("ArrowLeft"); await page.keyboard.press("ArrowLeft");
      await expect(row(page, "supplier")).toHaveAttribute("aria-expanded", "false");
      await expect(row(page, "supplier")).toBeFocused();
    });

    test("carried onto a team with the pointer, and put back with Undo", async ({ page }, info) => {
      const calls = await open(page, `skin=${skin}`);
      await heading(page, "section:Studio").evaluate(node => node.scrollIntoView({ block: "center" }));
      await carry(page, "news", await middle(row(page, "supplier")), await middle(heading(page, "section:Studio")));
      await expect(page.locator(".sb-drag-chip")).toHaveText("Spring newsletter");
      await expect(page.locator(".sb-say")).toHaveText("Move to Studio");
      await expect(heading(page, "section:Studio")).toContainText("Move here");
      await expect(page.locator('[data-sidebar-section-id="section:Sales"]')).toHaveAttribute("data-place", "ok");
      await page.screenshot({ path: info.outputPath(`drag-${skin}.png`) });
      await heading(page, "builtin:bot-chats").scrollIntoViewIfNeeded();
      await over(page, await middle(heading(page, "builtin:bot-chats")));
      await expect(page.locator(".sb-say--no")).toHaveText("Can't go into Bot Chats");
      await page.screenshot({ path: info.outputPath(`no-${skin}.png`) });
      await over(page, await middle(heading(page, "section:Studio")));
      await page.mouse.up();
      await expect(page.locator('[data-sidebar-section-id="section:Studio"] [data-sidebar-project="news"]')).toBeVisible();
      await expect(page.locator(".sb-bar")).toHaveText("Moved to StudioUndo");
      expect((await page.locator(".sb-bar").boundingBox())!.height).toBe(44);
      expect(calls.filter((call) => call.method === "PATCH")).toEqual([{ method: "PATCH", path: "/api/groups/news", body: { section: "Studio" } }]);
      await page.screenshot({ path: info.outputPath(`dropped-${skin}.png`) });
      // Back out of the team by dragging, on the way to Undo.
      await row(page, "news").evaluate(node => node.scrollIntoView({ block: "center" }));
      await carry(page, "news", await middle(heading(page, "section:Studio")));
      await heading(page, "builtin:projects").scrollIntoViewIfNeeded();
      await over(page, await middle(heading(page, "builtin:projects")));
      await expect(page.locator(".sb-say")).toHaveText("Move to Projects");
      await page.screenshot({ path: info.outputPath(`back-${skin}.png`) });
      await page.mouse.up();
      await expect(page.locator(".sb-bar")).toHaveText("Moved to ProjectsUndo");
      await page.getByRole("button", { name: "Undo" }).click();
      await expect(page.locator('[data-sidebar-section-id="section:Studio"] [data-sidebar-project="news"]')).toBeVisible();
      await expect(page.locator(".sb-bar")).toHaveCount(0);
    });

    test("carried to another place among the projects, let go outside, and put back with Undo", async ({ page }, info) => {
      const calls = await open(page, `skin=${skin}`);
      await carry(page, "news", await middle(row(page, "supplier"), 0.2));
      await expect(page.locator(".sb-say")).toHaveText("Move above Supplier review");
      await expect(page.locator("[data-sidebar-project] > .sb-drop")).toHaveCount(1);
      await page.screenshot({ path: info.outputPath(`order-${skin}.png`) });
      await over(page, [900, 400]);
      await expect(page.locator(".sb-say")).toHaveCount(0);
      await page.mouse.up();
      await expect(page.locator(".sb-drag-chip")).toHaveCount(0);
      expect([await order(page), calls]).toEqual([["web", "supplier", "news"], []]);
      await carry(page, "news", await middle(row(page, "supplier"), 0.2));
      await page.mouse.up();
      await expect.poll(() => order(page)).toEqual(["web", "news", "supplier"]);
      expect(calls).toEqual([{ method: "POST", path: "/api/sidebar-sections", body: { projects: ["web", "news", "supplier"] } }]);
      await row(page, "web").focus();
      await page.keyboard.press("Tab");
      await expect(page.getByRole("button", { name: "Undo" })).toBeFocused();
      await page.keyboard.press("Enter");
      await expect.poll(() => order(page)).toEqual(["web", "supplier", "news"]);
    });

    for (const width of [1440, 390]) test(`files from the computer: the ring, the copies, and Undo that says what stayed at ${width}px`, async ({ page }, info) => {
      const calls = await open(page, `skin=${skin}`, width);
      const names = ["a.txt", "b.txt", "c.txt"], web = '[data-sidebar-project="web"] [data-sb-kind]';
      await files(page, web, "dragover", names);
      await expect(page.locator(".sb-drag-chip")).toHaveText("3 files");
      await expect(page.locator(".sb-say")).toHaveText("Add to Website relaunch");
      await expect(row(page, "web")).toContainText("Add here");
      await page.screenshot({ path: info.outputPath(`files-${skin}.png`) });
      await files(page, web, "drop", names);
      await expect(page.locator(".sb-bar")).toHaveText("Copied 3 filesUndo");
      await page.screenshot({ path: info.outputPath(`filed-${skin}.png`) });
      expect(calls.map((call) => call.path)).toEqual(names.map((name) => `/api/groups/web/project/files?${name}`));
      await page.getByRole("button", { name: "Undo" }).click();
      await expect(page.locator(".sb-bar")).toHaveText("3 files removed.");
      expect(await page.locator(".sb-bar__text").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true); // to its last word
      await page.screenshot({ path: info.outputPath(`removed-${skin}.png`) });
      expect(calls.at(-1)).toEqual({ method: "POST", path: "/api/groups/web/project/files/undo", body: { drop: "d1" } });
      await files(page, web, "dragover", names);
      await files(page, web, "drop", ["a.txt", "late.txt", "c.txt"]);
      await expect(page.locator(".sb-bar")).toContainText("Copied 1 of 3 files: a.txt. late.txt, c.txt: The project's folder was changed meanwhile, so copying stopped.");
      expect(calls.filter((call) => call.path.endsWith("/files/place"))).toEqual([]); // nothing of it is placed any more
      const close = page.locator(".sb-bar").getByRole("button", { name: "Close" });
      await expect(close).toBeVisible();
      expect(await close.evaluate(el => {
        const box = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      })).toBe(true);
      await close.click();
      await expect(close).toHaveCount(0);
      // A failed PUT names the rest immediately.
      await page.mouse.move(...await middle(row(page, "web"))); // The pointer left Close for the next drop, so it no longer holds the bar.
      await files(page, web, "dragover", names);
      await files(page, web, "drop", names);
      await expect(page.locator(".sb-bar")).toHaveText("Copied 1 of 3 files: a.txt. b.txt, c.txt: The project's folder was changed meanwhile, so copying stopped.", { timeout: 12_000 });
      expect(await page.locator(".sb-bar__text").evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
      await page.screenshot({ path: info.outputPath(`ended-${skin}.png`) });
    });

    test("the menu with the teams beside it, and the line of a project just made", async ({ page }, info) => {
      await open(page, `skin=${skin}`);
      await row(page, "web").click({ button: "right" });
      await page.getByRole("menuitem", { name: "Move to team…" }).click();
      await expect(page.getByRole("menuitemradio", { name: "Studio" })).toBeVisible();
      await expect(page.getByRole("menuitem", { name: "Move up" })).toBeDisabled();
      await expect(page.getByRole("menuitem", { name: "Add a folder…" })).toBeVisible();
      await page.screenshot({ path: info.outputPath(`menu-${skin}.png`) });
      for (const box of await page.locator("[data-project-menu] [role=menu]").all()) { const at = (await box.boundingBox())!; expect(at.y + at.height).toBeLessThanOrEqual(900); }
      await page.keyboard.press("Escape"); await page.keyboard.press("Escape");
      await expect(page.locator("[data-project-menu]")).toHaveCount(0);
      await expect(row(page, "web")).toBeFocused();
      await open(page, `skin=${skin}&fresh`);
      await row(page, "garden").click();
      await expect(page.locator('[data-sidebar-project="garden"]')).toContainText("Say in Main what this project is for.");
      await page.screenshot({ path: info.outputPath(`fresh-${skin}.png`) });
    });
  });
}

test("the first press on a project's menu shows it at once", async ({ page }) => {
  await open(page);
  await row(page, "web").hover();
  await page.waitForTimeout(500);
  // From the press to the menu in the page, on the page's own clock. A lazy menu held back by React takes 300.
  await page.evaluate(() => {
    const w = window as never as { took?: number };
    let at = 0;
    addEventListener("contextmenu", () => { at ||= performance.now(); }, true);
    const look = () => { if (at && document.querySelector("[data-project-menu]")) w.took ??= performance.now() - at; else requestAnimationFrame(look); };
    look();
  });
  await row(page, "web").click({ button: "right" });
  await page.waitForFunction(() => (window as never as { took?: number }).took !== undefined);
  expect(await page.evaluate(() => (window as never as { took: number }).took)).toBeLessThan(200);
});

test.describe("a phone", () => {
  test.use({ hasTouch: true, isMobile: true });
  test("a paired phone: rows a finger can hit, nothing to drag, and the menu as a sheet without adding files", async ({ page }, info) => {
    await open(page, "skin=dark&paired", 390, 844);
    expect(await page.evaluate(() => (window as never as { muragebox?: unknown }).muragebox)).toBeUndefined();
    await expect(page.locator('.sb-list [draggable="true"], .sb-list .sb-grip')).toHaveCount(0);
    const heights = await page.locator(".sb-proj .sb-row, .sb-chats .sb-row").evaluateAll((all) => Math.min(...all.map((el) => el.getBoundingClientRect().height)));
    expect(heights).toBeGreaterThanOrEqual(44);
    await page.getByRole("button", { name: "More actions for Website relaunch" }).tap();
    const sheet = page.locator("[data-phone-sheet]");
    await expect(sheet.getByRole("menuitem", { name: "Move down" })).toBeVisible();
    // The computer takes files only from its own window, so a phone is not offered what it would refuse.
    await expect(sheet.getByRole("menuitem", { name: /^Add / })).toHaveCount(0);
    await expect(sheet.getByRole("menuitem", { name: "Snooze…" })).toHaveCount(0);
    await page.waitForTimeout(400); // the sheet's rise
    await page.screenshot({ path: info.outputPath("phone-dark.png") });
    await sheet.getByRole("menuitem", { name: "Move to team…" }).tap();
    await expect(sheet.getByRole("menuitemradio", { name: "Studio" })).toBeVisible();
  });
});
