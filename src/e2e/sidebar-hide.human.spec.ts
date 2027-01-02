import { test, expect } from "./page-error-guard";
import { createServer, type ViteDevServer } from "vite";
import tailwindcss from "./scoped-tailwind";
import { fileURLToPath } from "node:url";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeWipeSync } from "../../server/testing/safe-wipe.mjs";
let server: ViteDevServer;
let origin: string;
let cache: string;
test.beforeAll(async()=>{
  const root=fileURLToPath(new URL('../../',import.meta.url));cache=mkdtempSync(join(tmpdir(),'murage-sidebar-hide-'));
  server=await createServer({configFile:false,root,cacheDir:cache,envFile:false,resolve:{alias:{'@':`${root}/src`}},server:{host:'127.0.0.1',watch:null,hmr:false},plugins:[tailwindcss(),{
    name:'sidebar-hide-fixture',enforce:'pre',resolveId(id){if(id.endsWith('/src/state/store')||id==='@/state/store')return '\0fixture-store';if(id==='/__hide.js')return '\0fixture-hide';},
    load(id){if(id==='\0fixture-store')return `export * from '/src/state/store.tsx?original';import {useSyncExternalStore} from 'react';export function useStoreIfAny(){return useStore();} export function useStore(){return useSyncExternalStore(window.subscribeFixture,()=>window.fixtureStore);}export function useStoreActions(){return window.fixtureStore;}`;
      if(id!=='\0fixture-hide')return;return `import React from 'react';import {createRoot} from 'react-dom/client';import {initialState} from '/src/state/store.tsx?original';import {Sidebar} from '/src/components/Sidebar.tsx';import '/src/styles.css';
        const listeners=new Set();window.subscribeFixture=fn=>{listeners.add(fn);return()=>listeners.delete(fn);};
        window.fixtureBot={id:'chief',name:'Fixture Chief',chiefOfStaff:true,chiefScope:'workspace',color:'blue',threadId:'thread-chief',tasks:[],messages:[],modelSelection:{instanceId:'fixture',model:'test'},description:'',autoApprove:false};
        const state={...initialState,connected:true,bots:[window.fixtureBot],selectedId:'chief',config:{features:{},box:{configured:false}},instances:[]};
        const dispatch=action=>{if(action.type==='fixtureRoster'){state.bots=action.bots;state.groups=action.groups;}if(action.type==='botPatched')state.bots=state.bots.map(bot=>bot.id===action.bot.id?action.bot:bot);if(action.type==='select')state.selectedId=action.id;window.fixtureStore={state:{...state},dispatch};listeners.forEach(fn=>fn());};dispatch({});
        createRoot(document.getElementById('root')).render(React.createElement(Sidebar,{open:true,onClose:()=>{}}));`;
    },configureServer(vite){vite.middlewares.use((req,res,next)=>{if(req.url!=='/__hide')return next();res.setHeader('content-type','text/html');res.end('<!doctype html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head><body><div id="root" style="height:100dvh"></div><script type="module" src="/__hide.js"></script></body></html>');});},
  }]});await server.listen(0);const address=server.httpServer!.address();if(!address||typeof address==='string')throw new Error('No fixture port');origin=`http://127.0.0.1:${address.port}`;
});
test.afterAll(async()=>{await server?.close();safeWipeSync(cache);});
for (const classicScrollbar of [false, true]) {
test(classicScrollbar ? 'sidebar roster readability with Ubuntu 12px scrollbar' : 'sidebar roster readability',async({page},testInfo)=>{
  test.setTimeout(60000);
  await page.setViewportSize({width:1280,height:900});
  await page.addInitScript(()=>localStorage.setItem('murage.sidebarDensity','comfortable'));
  await page.route('**/api/config',route=>route.fulfill({json:{features:{}}}));
  await page.route('**/api/desktop-secret',route=>route.fulfill({json:{secret:'fixture-secret'}}));
  await page.goto(`${origin}/__hide`);
  await page.evaluate(()=>document.fonts.ready);
  expect(await page.evaluate(()=>document.compatMode)).toBe('CSS1Compat');
  await expect(page.getByRole('complementary',{name:'Bots and navigation'})).toHaveCSS('width','320px');
  // A mobile/touch project stays hover:none when its viewport is widened.
  // The production row deliberately reserves its touch controls in that case.
  const canHover=await page.evaluate(()=>matchMedia('(hover: hover)').matches);
  await expect(page.getByText('Fixture Chief',{exact:true})).toBeVisible();
  await page.evaluate(()=>{
    const fixture=(window as any).fixtureStore;
    const base=(window as any).fixtureBot;
    fixture.state.bots=[base,{...base,id:'lead',name:'Research Director',chiefScope:undefined,section:'Research'},
      {...base,id:'analyst',name:'Market Research Analyst',chiefOfStaff:false,chiefScope:undefined,section:'Research',unread:true}];
    fixture.state.groups=[{id:'room',name:'Research planning',memberIds:['lead','analyst'],messages:[],createdAt:Date.now(),unread:true}];
    fixture.dispatch({type:'fixtureRoster',bots:fixture.state.bots,groups:fixture.state.groups});
  });
  await expect(page.getByText('Market Research Analyst',{exact:true})).toBeVisible();
  if (classicScrollbar) {
    // Reproduce issue #2's 209px pre-fix column in a 320px sidebar.
    // Headless Chromium normally uses overlay scrollbars; a 12px gutter
    // matches the reported geometry without changing the name/font,
    // row styles, or sidebar width. Keep this case alongside the native layout.
    await page.locator('[data-sidebar-bot-row="analyst"]').evaluate(element => {
      let scroller = element.parentElement;
      while (scroller && getComputedStyle(scroller).overflowY !== 'auto') scroller = scroller.parentElement;
      if (!scroller) throw new Error('Sidebar roster scroller not found');
      scroller.setAttribute('data-ubuntu-scrollbar-fixture', '');
    });
    await page.addStyleTag({content: `
      [data-ubuntu-scrollbar-fixture] { overflow-y: scroll; scrollbar-width: auto; scrollbar-color: auto; scrollbar-gutter: stable; }
      [data-ubuntu-scrollbar-fixture]::-webkit-scrollbar { width: 12px; }
    `});
  }
  await page.mouse.move(1200,850);
  await page.screenshot({path:testInfo.outputPath(process.env.SIDEBAR_BASELINE ? 'sidebar-before.png' : 'sidebar-after.png')});
  if(process.env.SIDEBAR_BASELINE)return;
  // The row is a plain container now; selection is its own button inside it
  // (bot rows no longer nest controls in a role=button).
  const row=page.locator('[data-sidebar-bot-row="analyst"]');
  const select=page.locator('[data-sidebar-select="analyst"]');
  await expect(row).toHaveCSS('padding-right',canHover?'8px':'84px');
  const name=page.getByText('Market Research Analyst',{exact:true});
  if(canHover){
    const metrics=await name.evaluate(element=>{const style=getComputedStyle(element);const column=element.closest('[data-sidebar-bot-row]')?.querySelector(':scope > .sb-row__body') as HTMLElement|null;return {scrollWidth:element.scrollWidth,clientWidth:element.clientWidth,width:element.getBoundingClientRect().width,available:column?.clientWidth,rowWidth:element.closest('[data-sidebar-bot-row]')?.getBoundingClientRect().width,fontFamily:style.fontFamily,fontSize:style.fontSize,fontWeight:style.fontWeight};});
    await testInfo.attach('desktop-name-metrics',{body:JSON.stringify(metrics),contentType:'application/json'});
    if (classicScrollbar) {
      const gutter = await page.locator('[data-ubuntu-scrollbar-fixture]').evaluate(element => element.getBoundingClientRect().width - element.clientWidth);
      expect(gutter, 'The isolated Ubuntu case must reserve a real 12px scrollbar').toBe(12);
      expect(metrics.rowWidth, '320px sidebar minus border, roster padding and scrollbar').toBe(291);
    }
    // Keep the real desktop clipping gate; do not substitute a narrower font
    // or allow ellipsis merely because another platform's font is wider.
    expect(metrics.scrollWidth,JSON.stringify(metrics)).toBeLessThanOrEqual(metrics.clientWidth);
    // Issue #2: Ubuntu's default sans (DejaVu Sans Bold) needs 211.2px for this
    // name at 15px, so 197.2px at the 14px names have since 1.0.28. The row must leave that much at rest on every platform,
    // not only pass where the system font happens to be narrower.
    expect(metrics.available,JSON.stringify(metrics)).toBeGreaterThanOrEqual(198);
    await row.hover();
    await expect(row).toHaveCSS('padding-right','84px');
  }else{
    await expect(name).toHaveAttribute('aria-label','Rename Market Research Analyst');
  }
  await expect(page.getByRole('button',{name:'More actions for Market Research Analyst'})).toHaveCSS('opacity','1');
  await select.focus();
  await page.mouse.move(1200,850);
  await expect(row).toHaveCSS('padding-right','84px');
  await select.press('Shift+F10');
  await page.getByRole('menuitem',{name:'More',exact:true}).click();
  await expect(page.getByRole('menuitem',{name:'Hide from sidebar',exact:true})).toBeVisible();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  await page.getByRole('button',{name:'More actions for Market Research Analyst'}).click();
  await page.getByRole('menuitem',{name:'More',exact:true}).click();
  await expect(page.getByRole('menuitem',{name:'Hide from sidebar',exact:true})).toBeVisible();
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');
  // 0.1.62: the density picker lives in Settings > General > Appearance and
  // shares one store with the sidebar; this fixture has no Settings, so pick
  // Standard the way that picker does.
  await page.evaluate(async()=>{const url='/src/lib/sidebar-preferences.ts';const prefs=await import(/* @vite-ignore */ url);prefs.chooseSidebarDensity('compact');(document.activeElement as HTMLElement|null)?.blur();});
  await page.mouse.move(1200,850);
  await expect(row).toHaveCSS('padding-right',canHover?'8px':'84px');
  await page.screenshot({path:testInfo.outputPath('sidebar-compact.png')});
  await page.getByRole('button',{name:'Collapse sidebar'}).click();
  // Pictures only: a bot in a team is behind the Groups button (1.0.28), by its full name and with its mark in words.
  await expect(select).toHaveCount(0);
  await page.getByRole('button',{name:/^Groups: /}).click();
  await expect(page.getByRole('menu',{name:'Groups'}).getByRole('menuitem',{name:/^Market Research Analyst/})).toContainText('Unread');
  await page.keyboard.press('Escape');
  await page.getByRole('button',{name:'Expand sidebar'}).click();
  await page.setViewportSize({width:390,height:844});
  await expect(row).toHaveCSS('padding-right','84px');
  await expect(page.getByRole('button',{name:'More actions for Market Research Analyst'})).toHaveCSS('opacity','1');
  await page.screenshot({path:testInfo.outputPath('sidebar-phone.png')});
});
}
const longBotName='Senior Regional Market Research and Competitive Analysis Specialist';
const longGroupName='Quarterly research planning room for the regional analysis team';
async function openLongNameRoster(page:import('@playwright/test').Page,working=false){
  await page.setViewportSize({width:1280,height:900});
  await page.addInitScript(()=>localStorage.setItem('murage.sidebarDensity','comfortable'));
  await page.route('**/api/config',route=>route.fulfill({json:{features:{}}}));
  await page.route('**/api/desktop-secret',route=>route.fulfill({json:{secret:'fixture-secret'}}));
  await page.goto(`${origin}/__hide`);
  await page.evaluate(()=>document.fonts.ready);
  await expect(page.getByText('Fixture Chief',{exact:true})).toBeVisible();
  await page.evaluate(({botName,groupName,working})=>{
    const fixture=(window as any).fixtureStore;
    const base=(window as any).fixtureBot;
    fixture.state.bots=[base,{...base,id:'long',name:botName,chiefOfStaff:false,chiefScope:undefined,section:'Research',...(working?{busy:true,activity:'working'}:{})}];
    fixture.state.groups=[{id:'room',name:groupName,memberIds:['long'],messages:[],createdAt:Date.now()}];
    fixture.dispatch({type:'fixtureRoster',bots:fixture.state.bots,groups:fixture.state.groups});
  },{botName:longBotName,groupName:longGroupName,working});
}
// The names really are clipped at this width; without a hover title the owner
// has no way to read the rest.
const expectClipped=async(text:import('@playwright/test').Locator)=>{
  await expect(text).toBeVisible();
  expect(await text.evaluate(element=>element.scrollWidth>element.clientWidth),'the fixture name must be wider than its column').toBe(true);
};
test('a clipped bot name shows the full name on hover, over the name and over the rest of the row',async({page})=>{
  test.setTimeout(60000);
  await openLongNameRoster(page);
  const botText=page.getByText(longBotName,{exact:true});
  await expectClipped(botText);
  // Over the name: the nearest title is the name's own (it used to read only "Double-click to rename").
  expect(await botText.evaluate(element=>element.closest('[title]')?.getAttribute('title')??null),'bot name hover title').toContain(longBotName);
});
test('a clipped bot row shows the full name on hover over its avatar and preview too',async({page})=>{
  test.setTimeout(60000);
  await openLongNameRoster(page);
  await expectClipped(page.getByText(longBotName,{exact:true}));
  // The row wrapper's title is what the pointer is over outside the name.
  expect(await page.locator('[data-sidebar-bot-row="long"]').evaluate(element=>element.parentElement?.getAttribute('title')??null),'bot row wrapper hover title').toBe(longBotName);
});
test('a clipped working bot row keeps the full name in its hover title beside the task line',async({page})=>{
  test.setTimeout(60000);
  await openLongNameRoster(page,true);
  await expectClipped(page.getByText(longBotName,{exact:true}));
  const title=await page.locator('[data-sidebar-bot-row="long"]').evaluate(element=>element.parentElement?.getAttribute('title')??null);
  expect(title,'working bot row wrapper hover title').toContain(longBotName);
  expect(title,'working bot row wrapper hover title keeps the task line').toContain('Working');
});
test('a clipped room name shows the full name on hover',async({page})=>{
  test.setTimeout(60000);
  await openLongNameRoster(page);
  const groupText=page.getByText(longGroupName,{exact:true});
  await expectClipped(groupText);
  expect(await groupText.evaluate(element=>element.closest('[title]')?.getAttribute('title')??null),'room row hover title').toContain(longGroupName);
});
test('hide and restore the last Chief without archiving or changing the selected conversation',async({page},testInfo)=>{
  await page.setViewportSize({width:390,height:844});
  await page.route('**/api/config',route=>route.fulfill({json:{features:{}}}));
  await page.route('**/api/desktop-secret',route=>route.fulfill({json:{secret:'fixture-secret'}}));
  const patches:unknown[]=[];
  await page.route('**/api/bots/chief',async route=>{const patch=route.request().postDataJSON();patches.push(patch);const bot=await page.evaluate(()=>(window as any).fixtureBot);await route.fulfill({json:{bot:{...bot,...patch}}});});
  await page.goto(`${origin}/__hide`);
  await expect(page.locator('.sb-chief').getByTitle('Chief of Staff',{exact:true})).toBeVisible();
  await page.getByText('Fixture Chief',{exact:true}).click({button:'right'});
  // CHIEF-TRANSFER-1023 D1 replaces the disabled Archive action with the transfer offer.
  await expect(page.getByRole('menuitem',{name:'Choose new Chief',exact:true})).toBeVisible();
  await expect(page.getByRole('menuitem',{name:'Archive',exact:true})).toHaveCount(0);
  await page.getByRole('menuitem',{name:'More',exact:true}).click();
  await page.getByRole('menuitem',{name:'Hide from sidebar',exact:true}).click();
  await expect(page.getByRole('button',{name:'Show hidden (1)',exact:true})).toBeVisible();
  expect(patches).toEqual([{sidebarHidden:true}]);
  expect(await page.evaluate(()=>(window as any).fixtureStore.state.selectedId)).toBe('chief');
  await page.getByRole('button',{name:'Show hidden (1)',exact:true}).click();
  await page.getByText('Fixture Chief',{exact:true}).click({button:'right'});
  await expect(page.getByRole('menuitem',{name:'Choose new Chief',exact:true})).toBeVisible();
  await expect(page.getByRole('menuitem',{name:'Archive',exact:true})).toHaveCount(0);
  await page.getByRole('menuitem',{name:'More',exact:true}).click();
  await page.getByRole('menuitem',{name:'Restore to sidebar',exact:true}).click();
  expect(patches).toEqual([{sidebarHidden:true},{sidebarHidden:false}]);
  await expect(page.getByRole('button',{name:/Show hidden|Hide hidden bots/})).toHaveCount(0);
  expect(await page.evaluate(()=>(window as any).fixtureStore.state.bots[0].chiefOfStaff)).toBe(true);
  await page.screenshot({path:testInfo.outputPath('sidebar-restored-chief.png')});
});
