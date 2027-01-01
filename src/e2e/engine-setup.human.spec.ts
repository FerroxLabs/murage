import { test, expect } from "./page-error-guard";
import { createServer, type ViteDevServer } from "vite";
import tailwindcss from "./scoped-tailwind";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeWipeSync } from "../../server/testing/safe-wipe.mjs";

let server: ViteDevServer;
let origin: string;
let cache: string;
test.beforeAll(async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  cache = mkdtempSync(join(tmpdir(), "murage-engine-setup-"));
  server = await createServer({ configFile: false, root, cacheDir: cache, envFile: false,
    optimizeDeps: { noDiscovery: true, include: ["react", "react-dom", "react-dom/client", "react/jsx-runtime", "react/jsx-dev-runtime", "lucide-react"] },
    resolve: { alias: { "@": `${root}/src` } }, server: { host: "127.0.0.1", watch: null, hmr: false },
    plugins: [tailwindcss(), { name: "engine-setup-fixture", enforce: "pre",
      resolveId(id) {
        if (id.endsWith("/src/state/store") || id === "@/state/store") return "\0fixture-store";
        if (id === "/__engine.js") return "\0fixture-engine";
      },
      load(id) {
        if (id.endsWith("/src/styles.css")) return readFileSync(id, "utf8").replace('@import "tailwindcss";', '@import "tailwindcss" source(none);\n@source "./components";');
        if (id === "\0fixture-store") return `
          export async function api(url, options = {}) {
            const response = await fetch(url, { ...options, headers: { 'content-type': 'application/json' } });
            const value = await response.json(); if (!response.ok) throw new Error(value.error || 'Request failed'); return value;
          }
          import {useSyncExternalStore} from 'react';
          export function useStoreIfAny(){return useStore();} export function useStore(){return useSyncExternalStore(window.subscribeFixture,()=>window.fixtureStore);}
        `;
        if (id !== "\0fixture-engine") return;
        return `
          import React from 'react'; import {createRoot} from 'react-dom/client';
          import {EnginesSettings} from '/src/components/EnginesSettings.tsx';
          import '/src/lib/settings-copy.ts'; import '/src/styles.css';
          const listeners=new Set(); window.subscribeFixture=fn=>{listeners.add(fn);return()=>listeners.delete(fn);};
          window.fixtureInstance={instanceId:'claude',driverKind:'claudeAgent',displayName:'Claude',enabled:true,cliDefault:'claude',models:{default:'',options:[]},snapshot:{state:'unavailable',reason:'CLI not detected'},install:{command:{darwin:'fixture install',linux:'fixture install',win32:'fixture install'},signInCommand:'fixture login'}};
          const state={instances:[window.fixtureInstance]};
          const dispatch=action=>{if(action.type==='instances')state.instances=action.instances;if(action.type==='toggleAppSettings'){state.appSettingsOpen=action.open;state.appSettingsSection=action.section;}window.fixtureStore={state:{...state},dispatch,refreshInstances:async()=>{}};listeners.forEach(fn=>fn());};dispatch({});
          window.muragebox={platform:'darwin',openEngineSetupTerminal:()=>new Promise((resolve,reject)=>{window.resolveTerminal=resolve;window.rejectTerminal=reject;}),localEngineLogin:{preview:async()=>({ok:true,kind:'headless',label:'Claude',accountRoot:'/fixture/.claude'}),start:async()=>({ok:true,id:'fixture'}),stop:async()=>({ok:true}),openTerminal:async()=>({ok:true,id:'fixture'}),onData:()=>()=>{},onClosed:()=>()=>{}}};
          createRoot(document.getElementById('root')).render(React.createElement(EnginesSettings));
        `;
      },
      configureServer(vite) { vite.middlewares.use((req,res,next)=>{
        if(req.url!=="/__engine")return next(); res.setHeader("content-type","text/html");
        res.end('<meta name="viewport" content="width=device-width,initial-scale=1"><div id="root" style="max-width:440px;padding:20px"></div><script type="module" src="/__engine.js"></script>');
      }); },
    }],
  });
  await server.listen(0); const address=server.httpServer!.address();
  if(!address || typeof address==='string')throw new Error('No fixture port');
  origin=`http://127.0.0.1:${address.port}`;
});
test.afterAll(async()=>{await server?.close();safeWipeSync(cache);});
test.beforeEach(async ({ page }) => {
  await page.route('**/api/claude-accounts', route => route.fulfill({ json: { accounts: [] } }));
  await page.route('**/api/instances/hidden', route => route.fulfill({ json: { instances: [] } }));
});
const instances = /\/api\/instances(?:\?.*)?$/;

test("engine setup reports terminal and probe outcomes without claiming installation",async({page},testInfo)=>{
  await page.setViewportSize({width:390,height:844});
  await page.route('**/api/engine-management/**', route => route.fulfill({ json: { supported: false, updateAvailable: false, busy: false, message: 'Use the setup instructions for this engine.' } }));
  await page.goto(`${origin}/__engine`);
  await page.getByRole('button',{name:/^More engines/}).click();
  await page.getByRole('button',{name:'Show how to install it'}).click();
  await page.getByRole('button',{name:'Open setup window'}).click();
  await expect(page.getByRole('button',{name:'Opening setup window…'})).toBeDisabled();
  await page.evaluate(()=> (window as any).resolveTerminal(false));
  await expect(page.getByRole('alert')).toContainText('Could not open the setup window');
  await expect(page.getByText('Command copied',{exact:true})).toHaveCount(0);
  await page.getByRole('button',{name:'Open setup window'}).click();
  await page.evaluate(()=> (window as any).rejectTerminal(new Error('fixture IPC rejected')));
  await expect(page.getByRole('alert')).toContainText('Could not open the setup window');
  await page.getByRole('button',{name:'Open setup window'}).click();
  await page.evaluate(()=> (window as any).resolveTerminal(true));
  await expect(page.getByRole('button',{name:'Setup window opened'})).toBeVisible();
  await expect(page.getByText('Claude is not installed on this computer.',{exact:true})).toBeVisible();
  await expect(page.getByText(/Finish or cancel in the setup window/)).toBeVisible();
  await page.route(instances,route=>route.fulfill({status:503,json:{error:'Fixture check unavailable'}}));
  await page.getByRole('button',{name:'Check again'}).click();
  await expect(page.getByRole('alert')).toContainText('Fixture check unavailable');
  await expect(page.getByText('Claude is not installed on this computer.',{exact:true})).toBeVisible();
  await page.unroute(instances);
  const instance=await page.evaluate(()=>(window as any).fixtureInstance);
  await page.route(instances,route=>route.fulfill({json:{instances:[{...instance,snapshot:{state:'available',authenticated:false}}]}}));
  await page.getByRole('button',{name:'Check again'}).click();
  await expect(page.getByRole('button',{name:'Sign in to Claude',exact:true}).and(page.locator('[data-engine-signin-button]'))).toBeVisible();
  await expect(page.getByRole('button',{name:'Open sign-in in Terminal'})).toHaveCount(0);
  await expect(page.getByText('Claude needs you to sign in.',{exact:true})).toBeVisible();
  await expect(page.locator('[data-route-state="ready"]')).toHaveCount(0);
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
  await page.screenshot({path:testInfo.outputPath('engine-sign-in-mobile.png')});
});


test("bundled Fuigo opens Models and preserves a detected native account", async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/api/engine-management/**', route => route.fulfill({ status: 404, json: { error: 'not available in fixture' } }));
  await page.route('**/api/engine-health', route => route.fulfill({ json: {
    engines: [], flux: 'ok', fluxInfo: { spendPct: 0 }, checkedAt: Date.now(),
  } }));
  await page.goto(`${origin}/__engine`);
  await page.evaluate(() => {
    const w = window as any;
    w.fixtureInstance = { ...w.fixtureInstance, instanceId: 'fuigo', driverKind: 'fuigoAgent', displayName: 'Fuigo', cliDefault: 'fuigo', snapshot: { state: 'available', authenticated: false } };
    w.fixtureStore.dispatch({ type: 'instances', instances: [w.fixtureInstance] });
  });
  await expect(page.getByText('Manage your Flux Router connection in Models, then check this engine again.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Open sign-in in Terminal' })).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('fuigo-inline-mobile.png') });
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
  await page.getByRole('button', { name: 'Open Flux Router in Models', exact: true }).click();
  expect(await page.evaluate(() => (window as any).fixtureStore.state.appSettingsSection)).toBe('models');
  await page.route('**/api/instances?fresh=1', async route => {
    const instance = await page.evaluate(() => (window as any).fixtureInstance);
    await route.fulfill({ json: { instances: [{ ...instance, snapshot: { state: 'available', authenticated: true } }] } });
  });
  await page.getByRole('button', { name: 'Check connection', exact: true }).click();
  await expect(page.locator('[data-engine-row="Fuigo"]')).toHaveAttribute('data-route-state','ready');
  await expect(page.getByRole('button',{name:'Open Flux Router in Models',exact:true})).toHaveCount(0);
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("engine update is announced and waits for an explicit Update click", async ({ page }) => {
  let updates = 0;
  await page.route('**/api/engine-management/**', async route => {
    const action = route.request().method() === 'POST' ? route.request().postDataJSON().action : 'status';
    if (action === 'update') updates++;
    await route.fulfill({ json: { supported: true, updateAvailable: action !== 'update', latestVersion: '1.2.0', busy: false, message: 'Your current version is preserved until verification.' } });
  });
  await page.route(instances, async route => route.fulfill({ json: { instances: [] } }));
  await page.goto(`${origin}/__engine`);
  await page.evaluate(() => {
    const w = window as any;
    w.fixtureStore.dispatch({ type: 'instances', instances: [{ ...w.fixtureInstance, instanceId: 'codex', driverKind: 'codex', displayName: 'Codex', snapshot: { state: 'available', authenticated: true } }] });
  });
  await expect(page.getByText('Engine update available · 1.2.0')).toBeVisible();
  expect(updates).toBe(0);
  await page.getByRole('button', { name: 'Update', exact: true }).click();
  await expect.poll(() => updates).toBe(1);
});
