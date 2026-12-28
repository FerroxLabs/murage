// Headless renderer/HTTP proof. The bridge below models window lifetime only;
// native window, display movement and IPC proofs remain the real-OS rows.
import { expect, test, type Locator, type Page } from './page-error-guard';
import { createServer, type ViteDevServer } from 'vite';
import react from '@vitejs/plugin-react';
import tailwindcss from "./scoped-tailwind";
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { copyFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { browserOwnerFields } from '../lib/browser-owner-request';
let fixture: { info: {url:string;dataDir:string;logPath:string}; fixtureDumpPath: string; close():Promise<void> }, vite: ViteDevServer, origin: string, botId: string, threadId: string, headers: Record<string,string>;
const api = async (method:string, path:string, body?:unknown) => {
  const response = await fetch(fixture.info.url + path, {method,headers:{...headers,'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
  expect(response.status).toBeLessThan(300); return response.json();
};
async function expectPopoutFits(page: Page) {
  expect(await page.evaluate(() => {
    const root = document.documentElement;
    return {
      horizontalOverflow: root.scrollWidth > root.clientWidth,
      scrollers: [...document.querySelectorAll<HTMLElement>('*')].filter(element => {
        const style = getComputedStyle(element);
        return (/auto|scroll/.test(style.overflowY) && element.scrollHeight > element.clientHeight + 1)
          || (/auto|scroll/.test(style.overflowX) && element.scrollWidth > element.clientWidth + 1);
      }).map(element => element.tagName),
    };
  })).toEqual({horizontalOverflow: false, scrollers: []});
}
test.beforeAll(async () => {
  const {launchVerificationServer} = await import(new URL('../../scripts/control-murage.ts',import.meta.url).href);
  fixture = await launchVerificationServer(process.env, undefined, {instrumentationSource:`
    import {registerHooks} from 'node:module';
    process.env.FAKE_CLAUDE_DUMP_EACH_TURN='1';
    const fs=await import('node:fs'),path=await import('node:path');
    const file=path.join(process.env.MURAGE_DATA_DIR,'config.json');const config=JSON.parse(fs.readFileSync(file,'utf8'));config.features={browser:true};config.instances.verification.environment={FIELD_REPLAY_MAILBOX:process.env.MURAGE_DATA_DIR};fs.writeFileSync(file,JSON.stringify(config));
    const binary=path.join(process.env.MURAGE_DATA_DIR,'fake-agent-browser');fs.writeFileSync(binary,'#!/bin/sh\\nexit 0\\n',{mode:0o755});process.env.MURAGE_AGENT_BROWSER_PATH=binary;
    registerHooks({load(url,context,nextLoad){if(url.endsWith('/browser-native-relay.ts'))return {format:'module',shortCircuit:true,source:\`
      export function createNativeBrowser(){return {connect:async()=>"fixture-stream",protected:async()=>false,request:async(method)=>method==="tools/list"?{tools:[{name:"agent_browser_snapshot",inputSchema:{type:"object",properties:{}}}]}:{content:[]},command:async()=>({}),input:()=>{},resetStream:()=>{},close:async()=>{}}}
    \`};
    if(url.endsWith('/browser-engine.ts')) {
      let source=fs.readFileSync(new URL(url),'utf8');
      // This fixture uses the in-memory native above; it never launches Chrome.
      const guard='if (browserHostRequiresSandboxBypass({';
      if(!source.includes(guard))throw Error('Browser fixture sandbox anchor changed');
      source=source.replace(guard,'if (false && browserHostRequiresSandboxBypass({');
      const start=source.indexOf('export async function verifyAgentBrowserBinary('),end=source.indexOf('export async function ensureChrome(',start);
      if(start<0||end<0)throw Error('Browser fixture version anchor changed');
      return {format:'module-typescript',shortCircuit:true,source:source.slice(0,start)+'export async function verifyAgentBrowserBinary() {}'+String.fromCharCode(10)+source.slice(end)};
    }
    return nextLoad(url,context)}});
  `});
  try {
    const proof=await (await fetch(fixture.info.url+'/api/desktop-secret')).json();headers={'x-murage-surface':'desktop','x-murage-surface-secret':proof.secret};
    const instances=await api('GET','/api/instances');const model=instances.instances.find((item:any)=>item.instanceId==='verification').models.options[0].id;
    const created=await api('POST','/api/bots',{name:'Popout fixture',modelSelection:{instanceId:'verification',model}});botId=created.bot.id;threadId=created.bot.threadId;
    const root=fileURLToPath(new URL('../../',import.meta.url));
    vite=await createServer({configFile:false,root,envFile:false,cacheDir:join(fixture.info.dataDir,'popout-vite'),resolve:{alias:{'@':join(root,'src')}},server:{host:'127.0.0.1',port:0,watch:null,hmr:false,proxy:{'/api':{target:fixture.info.url}}},plugins:[react(),tailwindcss(),{
      name:'popout-fixture',
      enforce:'pre',
      transform(source,id){
        // Mutation proof for the regression: mount the old conversation store
        // only inside this isolated renderer, never in the application build.
        if(process.env.S1_STORE_MUTANT==='1' && id.endsWith('/src/components/BrowserPopout.tsx')) return source.replaceAll('BrowserStoreProvider','StoreProvider');
        if(process.env.POPOUT_LAYOUT_MUTANT==='1' && id.endsWith('/src/components/BrowserPopout.tsx')) {
          const compact = 'browser-popout ';
          if (!source.includes(compact)) throw Error('Pop-out layout mutant anchor changed');
          return source.replace(compact, '');
        }
        const oldLayout = process.env.POPOUT_LAYOUT_MUTANT === '1';
        if ((oldLayout || process.env.POPOUT_FOOTER_MUTANT === '1') && id.endsWith('/src/components/UnifiedBrowserPanel.tsx')) {
          const inPanel = '{!popout && control}';
          const inFooter = '{control && <footer className="browser-popout-footer">{control}</footer>}';
          if (!source.includes(inPanel) || !source.includes(inFooter)) throw Error('Pop-out footer mutant anchor changed');
          const moved = source.replace(inPanel, '{control}').replace(inFooter, '');
          if (!oldLayout) return moved;
          const sizedPreview = '({ "--browser-preview-ratio": previewRatio } as CSSProperties)';
          const layout = 'if (!popout) return panel;';
          if (!moved.includes(sizedPreview) || !moved.includes(layout)) throw Error('Old pop-out layout mutant anchor changed');
          return moved.replace(layout, 'return panel;').replace(sizedPreview, '({ width: "100%", maxWidth: `${55 * previewRatio}dvh`, alignSelf: "center" } as CSSProperties)');
        }
        if (process.env.POPOUT_FOCUS_MUTANT === '1' && id.endsWith('/src/components/UnifiedBrowserPanel.tsx')) {
          const reopen = '<button disabled={!held || pending} onClick={onReopen}';
          if (!source.includes(reopen)) throw Error('Pop-out focus mutant anchor changed');
          return source.replace(reopen, '<button onKeyDown={event => { if (event.key === "Tab") event.preventDefault(); }} disabled={!held || pending} onClick={onReopen}');
        }
      },
      resolveId(id){if(id==='/__popout.js')return '\0popout-fixture'},load(id){if(id!=='\0popout-fixture')return;return `
        import React from 'react';import {createRoot} from 'react-dom/client';import {StoreProvider,useStore} from '/src/state/store.tsx';import {UnifiedBrowserPanel} from '/src/components/UnifiedBrowserPanel.tsx';import {BrowserPopout} from '/src/components/BrowserPopout.tsx';import {BrowserWorkspace} from '/src/components/BrowserWorkspace.tsx';import {browserPopoutBot} from '/src/lib/use-browser-popout.ts';import '/src/styles.css';
        const botId=${JSON.stringify(botId)};const channel=new BroadcastChannel('popout-fixture');let opened=false,childWindow=null;const listeners=new Set();
        const notify=open=>{opened=open;for(const fn of listeners)fn({botId,open})};channel.onmessage=e=>notify(e.data);
        const cloud=new URLSearchParams(location.search).get('bridge')==='cloud';const desktopBridge={platform:'linux',browserPopout:{currentState:async()=>({available:true,windows:opened?[{botId,open:true}]:[]}),onState:fn=>{listeners.add(fn);return()=>listeners.delete(fn)},open:async()=>{childWindow=window.open('/__popout?surface=browser-popout&bridge='+(cloud?'cloud':'local')+'&bot='+botId);notify(true);channel.postMessage(true);return true},close:async()=>{childWindow?.close();notify(false);channel.postMessage(false);return true}}};
        if(cloud)window.muragecloud={...desktopBridge,homeId:'fixture-home'};else window.muragebox=desktopBridge;
        if(location.search.includes('surface=browser-popout')) {addEventListener('pagehide',()=>channel.postMessage(false));channel.addEventListener('message',e=>{if(!e.data)window.close()})}
        function Panel(){const {state}=useStore();const bot=state.bots.find(b=>b.id===botId);return !bot?null:location.search.includes('view=full')?React.createElement(BrowserWorkspace,{bot,onClose(){}}):React.createElement(UnifiedBrowserPanel,{bot,size:'expanded'})}
        createRoot(document.getElementById('root')).render(browserPopoutBot(location.search,Boolean(window.muragebox)||Boolean(window.muragecloud?.browserPopout))?React.createElement(BrowserPopout,{botId}):React.createElement(StoreProvider,null,React.createElement(Panel)));
      `},configureServer(server){server.middlewares.use((req,res,next)=>{if(!req.url?.startsWith('/__popout')||req.url.startsWith('/__popout.js'))return next();res.setHeader('content-type','text/html');res.end('<div id="root" style="max-width:1100px;margin:auto;height:100dvh;overflow-y:auto"></div><script type="module" src="/__popout.js"></script>')})}
    }]});await vite.listen(0);const address=vite.httpServer!.address();if(!address||typeof address==='string')throw Error('No fixture port');origin=`http://127.0.0.1:${address.port}`;
  } catch(error){await vite?.close();await fixture.close();throw error}
});
test.afterEach(async ({page}) => {
  // Let in-flight fixture polls finish before Playwright closes the page.
  await page.unrouteAll({behavior:'wait'});
});

test.afterAll(async()=>{
  try { await vite?.close(); }
  finally {
    try { await fixture?.close(); }
    finally { if (fixture) copyFileSync(fixture.info.logPath, test.info().outputPath('server.log')); }
  }
});

const layoutHosts = ['short.example', `${'w'.repeat(55)}.example`, `${Array(4).fill('w'.repeat(60)).join('.')}.example`];
const longBotName = Array(4).fill('W'.repeat(19)).join(' ') + 'W';
const navigationError = 'Could not open this page.';

type LayoutCell = { width: number; height: number; host: string; withBanner: boolean; zoom?: number; longName?: boolean; showError?: boolean };

async function openLayoutFixture(page: Page, {host, withBanner, longName, showError}: Omit<LayoutCell, 'width' | 'height'>) {
  const botPath = `/api/bots/${botId}`;
  const initial = await api('GET', `${botPath}/browser`);
  if (initial.held) await api('POST', `${botPath}/browser`, {action:'release', generation:initial.generation, control:initial.control, ...browserOwnerFields(initial)});
  await page.context().setExtraHTTPHeaders(headers);
  const routeLine = `Used your browser: ${host} blocks bot browsers.`;
  await page.route(url => url.pathname === botPath, async route => {
    const response = await route.fetch(), body = await response.json();
    if (longName) body.bot.name = longBotName;
    body.bot.tasks = [{threadId, title:'Fixture', createdAt:1, routeLine:{text:routeLine}}];
    await route.fulfill({response, json:body});
  });
  await page.route(url => url.pathname === `${botPath}/browser`, async route => {
    if (showError && route.request().method() === 'POST' && route.request().postDataJSON().action === 'navigate') {
      return route.fulfill({status: 400, json: {error: navigationError}});
    }
    if (!withBanner) return route.continue();
    const response = await route.fetch(), body = await response.json();
    await route.fulfill({response, json:{...body, protectedDocument:true, protectedReason:'sensitive-page'}});
  });
  await page.goto(`${origin}/__popout?surface=browser-popout&bridge=local&bot=${botId}`);
  await expect(page.getByRole('status').and(page.locator('[data-route-line]'))).toHaveText(routeLine);
  if (longName) await expect(page.getByText(`${longBotName}'s browser`, {exact:true})).toBeVisible();
}

async function clickMeasuredPoint(button: Locator, x: number, y: number) {
  const click = await button.evaluateHandle(element => {
    const listener = new AbortController();
    const result = {hit:false, listener};
    element.addEventListener('click', event => { result.hit = event.isTrusted; }, {once:true, signal:listener.signal});
    return result;
  });
  try {
    await button.page().mouse.click(x, y);
    return await click.evaluate(result => result.hit);
  } finally {
    await click.evaluate(result => result.listener.abort());
    await click.dispose();
  }
}

async function checkLayoutCell(page: Page, {width, height, host, withBanner, zoom = 100, longName, showError}: LayoutCell, screenshot?: string) {
  const cell = `${width}x${height}, ${host.length} chars, ${withBanner ? 'with' : 'without'} banner, ${zoom}%, ${longName ? 'long name' : 'standard name'}, ${showError ? 'with error' : 'no error'}`;
  return test.step(cell, async () => {
    // Desktop page zoom reduces the number of CSS pixels in the same window.
    await page.setViewportSize({width: Math.floor(width * 100 / zoom), height: Math.floor(height * 100 / zoom)});
    const takeControl = page.getByRole('button', {name:'Take over', exact:true});
    const handBack = page.getByRole('button', {name:'Hand back', exact:true});
    await expect(takeControl).toBeEnabled();
    const takePoint = await takeControl.evaluate(button => {
      const {x, y, width, height} = button.getBoundingClientRect();
      const point = [x + width / 2, y + height / 2] as const;
      return button.contains(document.elementFromPoint(...point)) ? point : null;
    });
    const takenByPointer = takePoint !== null && await clickMeasuredPoint(takeControl, ...takePoint);
    // Measure Hand back even when the broken layout hides Take over.
    if (!takenByPointer) await takeControl.evaluate((button: HTMLButtonElement) => button.click());
    await expect(handBack).toBeEnabled();
    await expect(page.getByRole('button', {name:'Reopen blank page', exact:true})).toHaveCount(withBanner ? 1 : 0);
    if (showError) {
      await page.getByRole('textbox', {name:'Web address'}).fill(`https://${host}`);
      await page.getByRole('button', {name:'Go', exact:true}).evaluate((button: HTMLButtonElement) => button.click());
      await expect(page.getByRole('alert')).toHaveText(navigationError);
      await expect(handBack).toBeEnabled();
    }
    const header = page.getByRole('status').and(page.locator('[data-route-line]'));
    const accessible = (await header.ariaSnapshot()).includes(`Used your browser: ${host} blocks bot browsers.`);
    const geometry = await handBack.evaluate(button => {
      const main = button.closest('main')!;
      for (const element of [document.scrollingElement, main, ...main.querySelectorAll('*')]) element?.scrollTo(0, 0);
      const {x, y, width, height} = button.getBoundingClientRect();
      const centerX = x + width / 2, centerY = y + height / 2;
      const inViewport = x >= 0 && y >= 0 && x + width <= innerWidth && y + height <= innerHeight;
      const uncovered = [[centerX, centerY], [x + 2, centerY], [x + width - 2, centerY], [centerX, y + 2], [centerX, y + height - 2]]
        .every(([px, py]) => button.contains(document.elementFromPoint(px, py)));
      const scrollers = [...document.querySelectorAll<HTMLElement>('*')].filter(element =>
        /auto|scroll/.test(getComputedStyle(element).overflowY) && element.scrollHeight > element.clientHeight + 1);
      for (const element of scrollers) element.scrollTop = element.scrollHeight;
      const scrolledBox = button.getBoundingClientRect();
      const footerStable = scrolledBox.x === x && scrolledBox.y === y && button.contains(document.elementFromPoint(centerX, centerY));
      for (const element of scrollers) element.scrollTop = 0;
      return {
        box: {x, y, width, height}, headerHeight: main.querySelector('[data-route-line]')!.getBoundingClientRect().height,
        canvasHeight: main.querySelector('canvas')!.getBoundingClientRect().height,
        inViewport, uncovered, footerStable, scrollAreas: scrollers.length,
        horizontalOverflow: [document.documentElement, main, ...main.querySelectorAll<HTMLElement>('.browser-panel, .browser-popout-scroll')]
          .some(element => element.scrollWidth > element.clientWidth),
      };
    });
    if (screenshot) await page.screenshot({path:screenshot});
    const {box, canvasHeight, inViewport, uncovered, horizontalOverflow} = geometry;
    const clickable = inViewport && uncovered
      && await clickMeasuredPoint(handBack, box.x + box.width / 2, box.y + box.height / 2);
    if (!clickable) {
      // Reset the isolated fixture so a missed click still leaves a result for the next cell.
      const held = await api('GET', `/api/bots/${botId}/browser`);
      await api('POST', `/api/bots/${botId}/browser`, {action:'release', generation:held.generation, control:held.control, ...browserOwnerFields(held)});
    }
    await expect(takeControl).toBeEnabled();
    const released = clickable && (await api('GET', `/api/bots/${botId}/browser`)).held === false;
    expect.soft(clickable && released, `${cell} Hand back must be fully in view, uncovered, and release control on click`).toBe(true);
    expect.soft(canvasHeight, `${cell} canvas height`).toBeGreaterThanOrEqual(96);
    expect.soft(accessible, `${cell} complete route line in the accessibility tree`).toBe(true);
    expect.soft(horizontalOverflow, `${cell} horizontal overflow`).toBe(false);
    return {cell, ...geometry, takenByPointer, clickable, released, accessible,
      pass: clickable && released && accessible && !horizontalOverflow && canvasHeight >= 96};
  });
}

const reviewCells = [
  {width:320, height:400, withBanner:false, finding:'251-character hostname at 320x400'},
  {width:480, height:601, withBanner:false, finding:'long address just above 600px'},
  {width:320, height:400, withBanner:true, showError:true, finding:'navigation error and protection notice'},
  {width:390, height:400, withBanner:true, zoom:125, longName:true, finding:'80-character bot name at 125% zoom'},
];
for (const {finding, ...cell} of reviewCells) {
  test.describe(`review witness: ${finding}`, () => {
    test.use({deviceScaleFactor:(cell.zoom ?? 100) / 100});
    test('Hand back fits and returns control', async ({page}, info) => {
      const host = layoutHosts[2];
      await openLayoutFixture(page, {...cell, host});
      const result = await checkLayoutCell(page, {...cell, host}, info.outputPath('held.png'));
      await info.attach('pop-out cell', {body:JSON.stringify(result), contentType:'application/json'});
    });
  });
}

const layoutViewports = [[320, 400], [390, 400], [390, 500], [390, 501], [480, 600], [480, 601], [800, 600]];
test.describe('Hand back and the canvas fit the pop-out layout matrix', () => {
  for (const zoom of [100, 125, 150]) {
    test.describe(`${zoom}% zoom`, () => {
      test.use({deviceScaleFactor:zoom / 100});
      for (const withBanner of [false, true]) {
        for (const stressed of [false, true]) {
          test(`${withBanner ? 'with' : 'without'} banner, ${stressed ? 'long name and error' : 'standard'}`, async ({page}, info) => {
            const results: Awaited<ReturnType<typeof checkLayoutCell>>[] = [];
            try {
              for (const host of layoutHosts) {
                const scenario = {host, withBanner, zoom, longName:stressed, showError:stressed};
                await page.unrouteAll({behavior:'wait'});
                await openLayoutFixture(page, scenario);
                for (const [width, height] of layoutViewports) {
                  const screenshot = !stressed && zoom === 100 && host.length === 251 && height === 400
                    ? info.outputPath(`matrix-${width}x${height}.png`) : undefined;
                  const result = await checkLayoutCell(page, {...scenario, width, height}, screenshot);
                  expect.soft(result.footerStable, `${result.cell} Hand back stays at the same point during scroll`).toBe(true);
                  expect.soft(result.scrollAreas, `${result.cell} scroll areas`).toBeLessThanOrEqual(1);
                  expect.soft(result.takenByPointer, `${result.cell} Take over is reachable`).toBe(true);
                  results.push({...result, pass: result.pass && result.footerStable && result.scrollAreas <= 1 && result.takenByPointer});
                }
              }
            } finally {
              await info.attach('pop-out matrix', {body:JSON.stringify(results), contentType:'application/json'});
            }
          });
        }
      }
    });
  }
});

test('the pop-out scrolls to the error and protection notice while Hand back stays put', async ({page}) => {
  await page.setViewportSize({width:213, height:266});
  const host = layoutHosts[2];
  await openLayoutFixture(page, {host, withBanner:true, longName:true, showError:true});
  await page.getByRole('button', {name:'Take over', exact:true}).click();
  const handBack = page.getByRole('button', {name:'Hand back', exact:true});
  await expect(handBack).toBeEnabled();
  const fixedBox = await handBack.boundingBox();
  const address = page.getByRole('textbox', {name:'Web address'});
  const go = page.getByRole('button', {name:'Go', exact:true});
  await address.click();
  await page.keyboard.insertText(`https://${host}`);
  await go.click();
  await expect(page.getByRole('alert')).toHaveText(navigationError);
  const view = page.getByRole('region', {name:'Browser view', exact:true});
  await address.click();
  await page.keyboard.press('Shift+Tab');
  await expect(view).toBeFocused();
  await page.keyboard.press('End');
  await expect(page.getByRole('alert')).toBeInViewport({ratio:1});
  const reopen = page.getByRole('button', {name:'Reopen blank page', exact:true});
  await expect(reopen).toBeInViewport({ratio:1});
  expect(await handBack.boundingBox()).toEqual(fixedBox);
  for (const stop of [address, go, page.locator('canvas'), page.getByLabel('Text for focused browser field'), reopen, handBack]) {
    await page.keyboard.press('Tab');
    await expect(stop).toBeFocused();
  }
  await page.keyboard.press('Shift+Tab');
  await expect(reopen).toBeFocused();
  await page.keyboard.press('Tab');
  await expect(handBack).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button', {name:'Take over', exact:true})).toBeEnabled();
  expect((await api('GET', `/api/bots/${botId}/browser`)).held).toBe(false);
});

for(const bridgeKind of ['local','cloud']) {
test(bridgeKind+' take in pop-out, Hand back in panel; closing retains the hold; Bring back closes the view',async({page,context})=>{
  const initial = await api('GET',`/api/bots/${botId}/browser`);
  if (initial.held) await api('POST',`/api/bots/${botId}/browser`,{action:'release',generation:initial.generation,control:initial.control,...browserOwnerFields(initial)});
  await context.setExtraHTTPHeaders(headers);await page.goto(origin+'/__popout?bridge='+bridgeKind);
  const popupPromise=page.waitForEvent('popup');await page.getByRole('button',{name:'Pop out view',exact:true}).click();const popup=await popupPromise;
  await popup.setViewportSize({width:390,height:400});
  await expect(popup.getByRole('button',{name:'Take over',exact:true})).toBeInViewport();
  await popup.getByRole('button',{name:'Take over',exact:true}).click();
  await expect(popup.getByRole('button',{name:'Hand back',exact:true})).toBeEnabled();
  await popup.screenshot({path:test.info().outputPath('popout-held.png')});
  await expect(popup.getByRole('button',{name:'Hand back',exact:true})).toBeInViewport({ratio:1});
  await expectPopoutFits(popup);
  await page.screenshot({path:test.info().outputPath('panel-bring-back.png'),fullPage:true});
  await page.getByRole('button',{name:'Hand back',exact:true}).click();
  expect((await api('GET',`/api/bots/${botId}/browser`)).held).toBe(false);
  await popup.getByRole('button',{name:'Take over',exact:true}).click();
  await expect(popup.getByRole('button',{name:'Hand back',exact:true})).toBeEnabled();
  await popup.close();
  expect((await api('GET',`/api/bots/${botId}/browser`)).held).toBe(true);
  // Use the real mounted bot proxy after the view closed, with only the
  // browser engine faked. A stream closing must not authorize a bot read.
  await api('POST',`/api/bots/${botId}/messages`,{threadId,text:'__fixture_hold_authority__ popout-hold-proof-'+bridgeKind});
  const dump=()=>{try{return JSON.parse(readFileSync(fixture.fixtureDumpPath,'utf8'))}catch{return null}};
  await expect.poll(()=>JSON.stringify(dump()?.prompt ?? ''),{timeout:20_000}).toContain('popout-hold-proof-'+bridgeKind);
  const mounted=dump()?.mcpConfig?.mcpServers?.browser;
  expect(mounted).toBeTruthy();
  // The fake CLI uses its admitted session; a second connection revokes the turn.
  const id='popout-hold-'+bridgeKind, pid=dump().pid;
  const request=join(fixture.info.dataDir,`${pid}-request.json`);
  writeFileSync(request+'.pending',JSON.stringify({id,server:'browser',name:'agent_browser_snapshot',args:{}}),{mode:0o600});
  renameSync(request+'.pending',request);
  try {
    await expect.poll(()=>{try{return JSON.parse(readFileSync(join(fixture.info.dataDir,`${pid}-${id}.json`),'utf8'))}catch{return null}},{timeout:20_000}).toMatchObject({result:{isError:true,code:'browser_held'}});
  } finally {await api('POST',`/api/bots/${botId}/interrupt`,{threadId});}
  const nextPromise=page.waitForEvent('popup');await page.getByRole('button',{name:'Pop out view',exact:true}).click();const next=await nextPromise;
  await page.getByRole('button',{name:'Bring back',exact:true}).click();await expect.poll(()=>next.isClosed()).toBe(true);
  expect((await api('GET',`/api/bots/${botId}/browser`)).held).toBe(true);
});

for (const {width, routeLine = false} of [{width:320}, {width:390}, {width:1280}, {width:320,routeLine:true}, {width:390,routeLine:true}]) {
test(bridgeKind+` hand back fits without scrolling and works by keyboard at ${width}px`+(routeLine?' with route line':''), async ({page, context}) => {
  const initial = await api('GET',`/api/bots/${botId}/browser`);
  if (initial.held) await api('POST',`/api/bots/${botId}/browser`,{action:'release',generation:initial.generation,control:initial.control,...browserOwnerFields(initial)});
  await context.setExtraHTTPHeaders(headers);
  await page.setViewportSize({width, height: width === 1280 ? 900 : 400});
  const header = `Used your browser: ${'w'.repeat(48)}.example blocks bot browsers.`;
  if (routeLine) await page.route('**/api/bots/**', async route => {
    if (route.request().method() !== 'GET' || new URL(route.request().url()).pathname !== `/api/bots/${botId}`) return route.continue();
    const response = await route.fetch(), body = await response.json();
    body.bot.tasks = [{threadId, title:'Fixture', createdAt:1, routeLine:{text:header}}];
    await route.fulfill({response, json:body});
  });
  await page.goto(origin+'/__popout?surface=browser-popout&bridge='+bridgeKind+'&bot='+botId);
  await page.getByRole('button',{name:'Take over',exact:true}).click();
  const handBack = page.getByRole('button',{name:'Hand back',exact:true});
  await expect(handBack).toBeEnabled();
  await page.screenshot({path:test.info().outputPath(`popout-held-${width}.png`)});
  if (routeLine) {
    const routeHeader = page.getByRole('status').and(page.locator('[data-route-line]'));
    await expect(routeHeader).toHaveText(header);
    expect(await routeHeader.ariaSnapshot()).toContain(header);
    expect(await routeHeader.evaluate(element => {
      const text = document.createRange();
      text.selectNodeContents(element);
      return [...text.getClientRects()].every(rect => rect.left >= 0 && rect.right <= document.documentElement.clientWidth);
    })).toBe(true);
  }
  await expect(handBack).toBeInViewport({ratio:1});
  await expectPopoutFits(page);
  expect(await page.locator('canvas').evaluate(canvas => {
    const bounds = canvas.getBoundingClientRect();
    return bounds.width / bounds.height;
  })).toBeCloseTo(1.6, 2);
  await page.getByLabel('Text for focused browser field',{exact:true}).focus();
  await page.keyboard.press('Tab');
  await expect(handBack).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.getByRole('button',{name:'Take over',exact:true})).toBeEnabled();
  expect((await api('GET',`/api/bots/${botId}/browser`)).held).toBe(false);
});
}

test(bridgeKind+' keeps the browser in the desktop tab at 1280×900', async ({page, context}, info) => {
  const initial = await api('GET', `/api/bots/${botId}/browser`);
  if (initial.held) await api('POST', `/api/bots/${botId}/browser`, {action:'release', generation:initial.generation, control:initial.control, ...browserOwnerFields(initial)});
  await context.setExtraHTTPHeaders(headers);
  await page.setViewportSize({width:1280, height:900});
  // The full-width browser as the app opens it: the button stands in its head, over a page of any height.
  await page.goto(`${origin}/__popout?view=full&bridge=${bridgeKind}`);
  await page.getByRole('button', {name:'Take over', exact:true}).click();
  const handBack = page.getByRole('button', {name:'Hand back', exact:true});
  await expect(handBack).toBeEnabled();
  await expect(handBack).toBeInViewport({ratio:1});
  await expect(page.getByText('Live · Human control', {exact:true})).toBeVisible();
  await page.screenshot({path:info.outputPath('desktop-tab-held.png')});
  await handBack.click();
  await expect(page.getByRole('button', {name:'Take over', exact:true})).toBeEnabled();
  expect((await api('GET', `/api/bots/${botId}/browser`)).held).toBe(false);
});

test(bridgeKind+' keeps the natural preview and Hand back position at 390×500 and 390×501', async ({page, context}) => {
  const initial = await api('GET',`/api/bots/${botId}/browser`);
  if (initial.held) await api('POST',`/api/bots/${botId}/browser`,{action:'release',generation:initial.generation,control:initial.control,...browserOwnerFields(initial)});
  await context.setExtraHTTPHeaders(headers);
  await page.setViewportSize({width:390, height:500});
  await page.goto(origin+'/__popout?surface=browser-popout&bridge='+bridgeKind+'&bot='+botId);
  await page.getByRole('button',{name:'Take over',exact:true}).click();
  const handBack = page.getByRole('button',{name:'Hand back',exact:true});
  const frame = page.locator('canvas').locator('..');
  const geometry = [];
  for (const height of [500, 501]) {
    await page.setViewportSize({width:390, height});
    await expect(handBack).toBeInViewport({ratio:1});
    await expectPopoutFits(page);
    const bounds = {height, frame:await frame.boundingBox(), handBack:await handBack.boundingBox()};
    await test.info().attach(`390x${height} bounds`, {body:JSON.stringify(bounds), contentType:'application/json'});
    await page.screenshot({path:test.info().outputPath(`popout-held-390x${height}.png`)});
    geometry.push({frame:bounds.frame, handBack:bounds.handBack});
  }
  expect(geometry[0].frame).toEqual(geometry[1].frame);
  expect(geometry[1].handBack).toEqual({...geometry[0].handBack, y:geometry[0].handBack!.y + 1});
  expect(geometry[0].frame!.height).toBeCloseTo((geometry[0].frame!.width - 2) / 1.6 + 2, 1);
  await handBack.click();
  await expect(page.getByRole('button',{name:'Take over',exact:true})).toBeEnabled();
});

test(bridgeKind+' a browser pop-out never restores a room or acknowledges its unseen messages', async ({page, context}) => {
  await context.setExtraHTTPHeaders(headers);
  const {group} = await api('POST','/api/groups',{name:'Unseen room',memberIds:[botId]});
  const writes: string[] = [], reads: string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (request.method() === 'POST') writes.push(url.pathname);
    if (request.method() === 'GET') reads.push(url.pathname + url.search);
  });
  await page.addInitScript((groupId: string) => {
    localStorage.setItem('murage.lastConversation.v1:local', groupId);
    const Original = window.EventSource;
    (window as any).fixtureStreams = [];
    window.EventSource = class extends Original {
      constructor(url: string | URL, options?: EventSourceInit) { super(url, options); (window as any).fixtureStreams.push(this); }
    };
  }, group.id);
  await page.route('**/api/setup?peek=1', route => route.fulfill({json:{firstRun:false}}));
  await page.goto(origin + '/__popout?surface=browser-popout&bridge='+bridgeKind+'&bot=' + botId);
  await expect(page.getByRole('button',{name:/^(Take over|Hand back)$/})).toBeEnabled();
  // The main window now displays a different conversation. A room stream
  // announcement must not count as a displayed room in this window.
  await page.evaluate((groupId: string) => {
    localStorage.setItem('murage.lastConversation.v1:local','another-conversation');
    for (const stream of (window as any).fixtureStreams) stream.onmessage?.(new MessageEvent('message', {data:JSON.stringify({kind:'group',group:{id:groupId,unread:true}})}));
  }, group.id);
  await page.waitForTimeout(100);
  expect(writes.filter(path => path.endsWith('/read'))).toEqual([]);
  expect(reads).not.toContain('/api/bots?view=sidebar');
  expect(await page.evaluate(() => localStorage.getItem('murage.lastConversation.v1:local'))).toBe('another-conversation');
});

test(bridgeKind+' a refused pop-out load keeps the live view and its primary control in the tab', async ({page,context}) => {
  await context.setExtraHTTPHeaders(headers);
  await page.goto(origin+'/__popout?bridge='+bridgeKind);
  await expect(page.getByRole('button',{name:'Pop out view',exact:true})).toBeEnabled();
  await page.evaluate(() => { (window.muragebox?.browserPopout ?? window.muragecloud?.browserPopout)!.open = async () => { throw Error('fixture load refused'); }; });
  await page.getByRole('button',{name:'Pop out view',exact:true}).click();
  await expect(page.getByText('Your live view is here. Try Pop out view again.',{exact:true})).toBeVisible();
  await expect(page.getByRole('button',{name:'Bring back',exact:true})).toHaveCount(0);
  await expect(page.getByRole('button',{name:/^(Take over|Hand back)$/})).toBeEnabled();
  await expect(page.getByRole('button',{name:'Pop out view',exact:true})).toBeEnabled();
});

}

test('switching from My Chrome labels the live preview as the bot’s own browser', async ({page, context}) => {
  await context.setExtraHTTPHeaders(headers);
  await page.goto(origin+'/__popout?bridge=local');
  const modes = page.getByRole('group', {name:'Browses with'});
  const direct = modes.getByRole('button', {name:/^My Chrome Your logins/});
  const own = modes.getByRole('button', {name:/^Popout fixture's browser/});
  await direct.click();
  await expect(direct).toHaveAttribute('aria-pressed', 'true');
  await own.click();
  await expect(own).toHaveAttribute('aria-pressed', 'true');
  const status = page.locator('.browser-panel').getByRole('status').filter({hasText:/^(Live|Connected to your Chrome) · Bot control$/});
  await expect(status).toBeVisible();
  expect(await status.innerText()).toBe('Live · Bot control');
});
