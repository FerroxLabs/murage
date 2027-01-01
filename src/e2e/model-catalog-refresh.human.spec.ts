import { test, expect } from "./page-error-guard";
import { modelPickerDialog } from "./chat-controls";
import { createServer, type ViteDevServer } from "vite";
import tailwindcss from "./scoped-tailwind";
import { fileURLToPath } from "node:url";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeWipeSync } from "../../server/testing/safe-wipe.mjs";
let server: ViteDevServer, origin: string, cache: string;
test.beforeAll(async () => {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  cache = mkdtempSync(join(tmpdir(), "murage-model-refresh-"));
  server = await createServer({ configFile: false, root, cacheDir: cache, envFile: false,
    optimizeDeps: { noDiscovery: true, include: ["react", "react-dom", "react-dom/client", "react/jsx-runtime", "react/jsx-dev-runtime", "lucide-react"] },
    resolve: { alias: { "@": `${root}/src` } }, server: { host: "127.0.0.1", watch: null, hmr: false },
    plugins: [tailwindcss(), { name: "model-refresh-fixture", enforce: "pre",
      resolveId(id) { if (id.endsWith("/src/state/store") || id === "@/state/store") return "\0fixture-store"; if (id === "/__models.js") return "\0fixture-models"; },
      load(id) {
        if (id.endsWith("/src/styles.css")) return readFileSync(id, "utf8").replace('@import "tailwindcss";', '@import "tailwindcss" source(none);\n@source "./components";');
        if (id === "\0fixture-store") return `
          export * from '/src/state/store.tsx';
          export async function api(url, options = {}) { const response=await fetch(url,{...options,headers:{'content-type':'application/json'}}); const value=await response.json(); if(!response.ok)throw new Error(value.error||'Request failed'); return value; }
          import {useSyncExternalStore} from 'react'; export function useStoreIfAny(){return useStore();} export function useStore(){return useSyncExternalStore(window.subscribeFixture,()=>window.fixtureStore);}
        `;
        if (id !== "\0fixture-models") return;
        return `
          import React from 'react'; import {createRoot} from 'react-dom/client';
          import {ModelPicker} from '/src/components/ModelPicker.tsx'; import {api} from '@/state/store'; import '/src/styles.css';
          const listeners=new Set();window.subscribeFixture=fn=>{listeners.add(fn);return()=>listeners.delete(fn);};
          const state={config:{},bots:[],instances:[{instanceId:'codex',driverKind:'codex',displayName:'Codex',enabled:true,snapshot:{state:'available',authenticated:true},models:{checkedAt:Date.now()-300_000,default:'gpt-current',options:[{id:'gpt-current',label:'Current native'}]}}]};
          const bot={id:'fixture-bot',modelSelection:{instanceId:'codex',connectionId:'account-one',model:'gpt-provider-old',effort:'medium'}};window.fixtureBot=bot;window.fixtureActions=[];
          const dispatch=action=>{window.fixtureActions.push(action);};
          const publish=()=>{window.fixtureStore={state:{...state},dispatch,refreshInstances};listeners.forEach(fn=>fn());};
          async function refreshInstances(){const result=await api('/api/instances');state.instances=result.instances;publish();}
          publish();
          const root=createRoot(document.getElementById('root'));
          if(location.hash==='#settings'){
            const {EnginesSettings}=await import('/src/components/EnginesSettings.tsx');
            root.render(React.createElement('section',{className:'bg-card rounded-xl p-4 text-ink'},
              React.createElement('h2',{className:'text-lg font-medium mb-3'},'Models & engines'),React.createElement(EnginesSettings)));
          }else root.render(React.createElement(ModelPicker,{bot,contained:true}));
        `;
      },
      configureServer(vite) { vite.middlewares.use((req,res,next)=>{
        if(req.url!=="/__models")return next();res.setHeader("content-type","text/html");res.end('<meta name="viewport" content="width=device-width,initial-scale=1"><div id="root" style="max-width:500px;padding:12px"></div><script type="module" src="/__models.js"></script>');
      }); },
    }],
  });
  await server.listen(0);const address=server.httpServer!.address();if(!address||typeof address==='string')throw new Error('No fixture port');origin=`http://127.0.0.1:${address.port}`;
});
test.afterAll(async()=>{await server?.close();safeWipeSync(cache);});

for (const mode of ["manual", "reopen"] as const) test(`${mode} refresh discovers current rows while preserving a removed choice and honest metadata`,async({page},testInfo)=>{
 let refreshed=0,instanceReads=0,fail=false,past=false;const refreshIds:string[]=[];
 const model=(id:string,label:string,chat=true)=>({connectionId:'account-one',preset:'openai',id,label,enabled:true,chatEligible:chat,capabilities:{chat},outputModalities:chat?['text']:['image']});
 const catalog=()=>({connectionId:'account-one',fetchedAt:1234,stale:past,assurance:'catalog-only',models:[model(refreshed?'gpt-provider-new':'gpt-provider-old',refreshed?'Provider discovered':'Provider original'),model('image-only','Excluded image',false)]});
 await page.route('**/api/provider-connections{,?cached=1}',route=>route.fulfill({json:{connections:[{id:'account-one',preset:'openai',label:'Work OpenAI',enabled:true,revision:'fixture-revision',protocol:'responses',configured:true,state:'catalog-ready',catalog:catalog()},{id:'disabled',preset:'openai',label:'Disabled account',enabled:false,revision:'disabled',protocol:'responses',configured:true,state:'saved',catalog:{...catalog(),models:[]}}]}}));
 await page.route('**/api/provider-connections/*/refresh',route=>{refreshIds.push(route.request().url().split('/').at(-2)!);expect(route.request().method()).toBe('POST');if(fail)return route.fulfill({status:503,json:{error:'Fixture catalog unavailable'}});refreshed++;past=false;return route.fulfill({json:catalog()});});
 await page.route('**/api/instances',route=>{instanceReads++;return route.fulfill({json:{instances:[{instanceId:'codex',driverKind:'codex',displayName:'Codex',enabled:true,snapshot:{state:'available',authenticated:true},models:{checkedAt:Date.now()-300_000,default:'gpt-current',options:[{id:'gpt-current',label:'Current native'},...(instanceReads>1?[{id:'gpt-native-new',label:'Native discovered'}]:[])]}}]}});});
 await page.goto(`${origin}/__models`);await page.locator('button[aria-haspopup="dialog"]').click();
 await expect(page.getByRole('dialog').getByRole('radio',{name:/^Provider original/})).toBeVisible();expect(refreshed).toBe(0);
 await page.getByRole('dialog').screenshot({path:testInfo.outputPath('picker.png')});
  expect(await page.getByText('Checked 5 minutes ago').count()).toBe(1);await expect(page.getByText('Checked 5 minutes ago')).toBeVisible();
 const before=await page.evaluate(()=>(window as any).fixtureBot.modelSelection);
 const refresh=async()=>{
   if(mode==="manual"){
     const button=modelPickerDialog(page).getByRole('button',{name:'Refresh',exact:true});
     await expect(button).toBeEnabled();
     await button.dblclick();
     return;
   }
   past=true;await page.keyboard.press('Escape');await expect(page.getByRole('dialog')).toHaveCount(0);await page.locator('button[aria-haspopup="dialog"]').click();};
 await refresh();
 await expect(page.getByRole('dialog').getByRole('radio',{name:/^Provider discovered/})).toBeVisible();
 const native=modelPickerDialog(page).locator('[data-section="engine:codex"] > button');
 if (await native.getAttribute("aria-expanded")==="false") await native.click();
 await expect(page.getByRole('dialog').getByRole('radio',{name:/^Native discovered/})).toBeVisible();
 await expect(modelPickerDialog(page).locator('[data-account="connection:account-one"]')).toContainText('Work OpenAI');
 await expect(page.locator('[data-current-unavailable]')).toBeVisible();
 expect(await page.evaluate(()=>(window as any).fixtureBot.modelSelection)).toEqual(before);
 expect(await page.evaluate(()=>(window as any).fixtureActions)).toEqual([]);
 expect(refreshIds).toEqual(['account-one']);expect(instanceReads).toBe(2);
 // A rate nobody published: no price mark on the row, and its hover text says so.
 const unpriced=page.getByRole('dialog').getByRole('radio',{name:/^Provider discovered/});
 await expect(unpriced).toHaveAttribute('title',/Price unavailable/);await expect(unpriced.locator('[data-cost]')).toHaveCount(0);
 await expect(page.getByText('Excluded image',{exact:true})).toHaveCount(0);await expect(page.getByText('GPT-6 Astra',{exact:true})).toHaveCount(0);
 expect(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth)).toBe(true);
 await page.screenshot({path:testInfo.outputPath('refreshed-models.png')});
 fail=true;await refresh();
 await expect(page.getByRole('alert')).toContainText('Fixture catalog unavailable');
 expect(refreshIds).toEqual(['account-one','account-one']);
 await expect(page.getByRole('dialog').getByRole('radio',{name:/^Provider discovered/})).toBeVisible();
 expect(await page.evaluate(()=>(window as any).fixtureBot.modelSelection)).toEqual(before);
});

test("Settings checks the fleet and each enabled connection only once on a double click", async ({page},info) => {
 await page.setViewportSize({width:820,height:1040});
 let checks=0,connections=0;
 const instance={instanceId:"codex",driverKind:"codex",displayName:"Codex",enabled:true,snapshot:{state:"available",authenticated:true},models:{checkedAt:Date.now(),default:"gpt-current",options:[{id:"gpt-current",label:"Current native"}]}};
 await page.route("**/api/**",route=>{
   const url=new URL(route.request().url());
   if(url.pathname==="/api/claude-accounts")return route.fulfill({json:{accounts:[]}});
   if(url.pathname==="/api/instances"){checks++;return route.fulfill({json:{instances:[instance]}});}
   if(url.pathname==="/api/provider-connections")return route.fulfill({json:{connections:[{id:"one",enabled:true,configured:true,preset:"openai",catalog:{models:[]}}]}});
   if(url.pathname==="/api/provider-connections/one/refresh"){connections++;return route.fulfill({json:{models:[]}});}
   return route.fulfill({json:{supported:false,instances:[],message:""}});
 });
 await page.goto(origin+"/__models#settings");
 await expect(page.getByText("Models & engines",{exact:true})).toBeVisible();
 const check=page.getByRole("button",{name:"Check for new models",exact:true});
 expect(await check.count()).toBe(1);
 await expect(page.getByText("Checked 5 minutes ago")).toBeVisible();
 await page.locator("#root").screenshot({path:info.outputPath("settings-models.png")});
 await check.dblclick();
 await expect(check).toBeEnabled();
 await expect(page.getByText("Checked just now")).toBeVisible();
 expect([checks,connections]).toEqual([1,1]);
});
