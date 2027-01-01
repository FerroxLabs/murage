import { test, expect } from "./page-error-guard";
import { modelPickerDialog, modelSearch } from "./chat-controls";
import { createServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "./scoped-tailwind";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { safeWipeSync } from "../../server/testing/safe-wipe.mjs";
let vite:ViteDevServer,cache:string,origin:string;
test.beforeAll(async()=>{
  const root=fileURLToPath(new URL("../../",import.meta.url));cache=mkdtempSync(join(tmpdir(),"murage-catalog-ui-"));
  vite=await createServer({configFile:false,envFile:false,root,cacheDir:cache,resolve:{alias:{"@":join(root,"src")}},server:{host:"127.0.0.1",watch:null,hmr:false},plugins:[react(),tailwindcss(),{
    name:"catalog-ui-fixture",enforce:"pre",
    resolveId(id){if(id==="/__catalog.js")return "\0catalog-ui";if(id==="/__catalog-store"||id==="@/state/store"||/\/src\/state\/store(?:\.tsx?)?$/.test(id))return "\0catalog-store";},
    load(id){
      if(id==="\0catalog-store")return `import React from 'react';const Context=React.createContext(null);
const models=['flux-auto','flux-reasoning','flux-standard','flux-fast'].map(id=>({id,label:id==='flux-auto'?'Flux Auto':id}));
export function FixtureProvider({children}){const[bot,setBot]=React.useState({id:'fixture',threadId:'task',name:'Fixture',busy:false,messages:[],modelSelection:{instanceId:'claude',model:'flux-auto'}});const refreshInstances=React.useCallback(async()=>{},[]);const dispatch=action=>{window.fixtureActions??=[];window.fixtureActions.push(action);if(action.type==='setModel')setBot(current=>({...current,modelSelection:action.selection}));};return React.createElement(Context.Provider,{value:{bot,state:{bots:[],instances:[{instanceId:'claude',driverKind:'claudeAgent',displayName:'Claude Code',enabled:true,snapshot:{state:'available',authenticated:true},models:{default:'flux-auto',options:models}}]},dispatch,refreshInstances}},children);}
export function useStoreIfAny(){return useStore();} export function useStore(){return React.useContext(Context);}export async function api(path,options){const response=await fetch(path,options);if(!response.ok)throw Error('Fixture catalog unavailable');return response.json();}`;
      if(id!=="\0catalog-ui")return;
      return `import React from 'react';import{createRoot}from'react-dom/client';import{FixtureProvider,useStore}from'/__catalog-store';import{ModelPicker}from'/src/components/ModelPicker.tsx';import'/src/styles.css';function View(){const{bot}=useStore();return React.createElement('main',{style:{maxWidth:500,margin:'40px auto',padding:20}},React.createElement('h1',null,'Flux catalog fixture'),React.createElement(ModelPicker,{bot,threadId:'task',contained:true}),React.createElement('output',{'data-testid':'selection'},JSON.stringify(bot.modelSelection)));}createRoot(document.getElementById('root')).render(React.createElement(FixtureProvider,null,React.createElement(View)));`;
    },
    configureServer(server){server.middlewares.use((req,res,next)=>{if(req.url!=="/__catalog")return next();res.setHeader("content-type","text/html");res.end('<!doctype html><html lang="en"><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Catalog fixture</title></head><body><div id="root"></div><script type="module" src="/__catalog.js"></script></body></html>');});},
  }]});await vite.listen(0);const address=vite.httpServer!.address();if(!address||typeof address==="string")throw Error("No fixture port");origin=`http://127.0.0.1:${address.port}`;
});
test.afterAll(async()=>{await vite?.close();safeWipeSync(cache);});

for (const mode of ["reopen", "manual"]) test("cold Flux discovery reveals pinned chat with exact selection and preserves cache on failure "+mode,async({page},info)=>{
  const connection={id:"legacy-flux",preset:"flux",label:"Flux Router",enabled:true,configured:true,revision:"fixture-r1",baseUrl:"https://api.fluxrouter.ai/v1",protocol:"openai",state:"saved",catalog:{connectionId:"legacy-flux",models:[] as any[],stale:false,assurance:"catalog-only"}};
  let state:any=connection,refreshes=0,fail=false,release!:()=>void;
  const pending=new Promise<void>(resolve=>{release=resolve;});
  await page.route("**/api/provider-connections{,?cached=1}",route=>route.fulfill({json:{connections:[state]}}));
  await page.route("**/api/provider-connections/legacy-flux/refresh",async route=>{
    refreshes++;
    if(fail){state={...state,catalog:{...state.catalog,stale:true,error:{code:"offline",message:"Fixture offline"}}};return route.fulfill({json:state.catalog});}
    await pending;
    const row=(id:string,chat:boolean)=>({connectionId:"legacy-flux",preset:"flux",id,label:id,enabled:true,chatEligible:chat,capabilities:{chat},outputModalities:[chat?"text":"image"]});
    state={...state,state:"catalog-ready",catalog:{...state.catalog,fetchedAt:1000,models:[row("flux-pinned-fixture-chat",true),row("flux-image-fixture-media",false)]}};
    return route.fulfill({json:state.catalog});
  });
  await page.setViewportSize({width:820,height:900});await page.goto(origin+"/__catalog");
  const trigger=page.locator('button[aria-haspopup="dialog"]').first();await trigger.click();
  const menu=modelPickerDialog(page);
  await expect(menu.locator('[data-model-choice]').filter({hasText:"Picks for you"})).toBeVisible();
  await expect.poll(()=>refreshes).toBe(1);await expect(menu.locator('[data-model-choice]').filter({hasText:"Flux Pinned Fixture Chat"})).toHaveCount(0);
  await expect(menu.getByRole("button",{name:"Refresh",exact:true})).toBeDisabled();
  release();
  const search=modelSearch(menu);await search.fill("flux-pinned-fixture-chat");
  // Rows show a model's display name, not its raw id, since the picker stopped
  // showing raw ids (shared/model-label.ts); search still matches the id. Was:
  //   filter({hasText:"flux-pinned-fixture-chat"}) and filter({hasText:"flux-image-fixture-media"})
  const pinned=menu.locator('[data-model-choice]').filter({hasText:"Flux Pinned Fixture Chat"});await expect(pinned).toBeVisible();
  await page.screenshot({path:info.outputPath("expanded-flux-catalog.png")});
  await pinned.click();await expect(page.getByTestId("selection")).toHaveText(JSON.stringify({instanceId:"claude",connectionId:"legacy-flux",model:"flux-pinned-fixture-chat"}));
  // The menu stays a moment so the check on the picked row is seen, then closes by itself.
  await expect(menu).toHaveCount(0);
  await trigger.click();await search.fill("flux-image-fixture-media");await expect(menu.locator('[data-model-choice]').filter({hasText:"Flux Image Fixture Media"})).toHaveCount(0);await expect(menu.getByText("No model with that name in any engine.")).toBeVisible();
  if(mode==="manual"){
    await search.fill("flux-pinned-fixture-chat");fail=true;await menu.getByRole("button",{name:"Refresh",exact:true}).click();
  } else {
  // Its list is past its time: opening the menu reads it again, and an answer that fails keeps the last one, marked as such.
  await page.keyboard.press("Escape");await page.keyboard.press("Escape");await expect(menu).toHaveCount(0);
  state={...state,catalog:{...state.catalog,stale:true}};fail=true;await trigger.click();await search.fill("flux-pinned-fixture-chat");
  }
  await expect.poll(()=>refreshes).toBe(2);await expect(pinned).toBeVisible();
  await expect(menu.getByRole("alert")).toBeVisible();
  await search.fill("");await expect(menu.getByRole("alert")).toBeVisible();await expect(menu.locator("[data-stale-catalog]")).toBeVisible();
  await page.keyboard.press("Escape");await expect(menu).toHaveCount(0);
  await trigger.click();await search.fill("flux-pinned-fixture-chat");await expect(pinned).toBeVisible();await page.waitForLoadState("networkidle");
  // once for each opening while it is past its time, never more
  expect(refreshes).toBe(3);await expect(page.getByTestId("selection")).toContainText('"connectionId":"legacy-flux"');
});
