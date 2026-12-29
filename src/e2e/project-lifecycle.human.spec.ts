// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
import { test, expect, type Page, type Locator } from "./page-error-guard";
import { createServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "./scoped-tailwind";
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
import { openProjectMain, openSidebar } from "./fixtures.ts";
import type { ProjectRead } from "../lib/project-client";

let fixture: VerificationServer, vite: ViteDevServer, origin: string, headers: Record<string,string>;
let member: {id:string;name:string};
const require = createRequire(import.meta.url);
const axeSource = readFileSync(require.resolve("axe-core/axe.min.js"),"utf8");
const widths = [390,820,1440];
const purposeField = "What's it for?";
const endHistory = 'Keep this project history.';
const gate = () => join(fixture.info.dataDir,"tmp","close-reply");
test.beforeAll(async () => {
  // New project saves in ~/Murage Projects by default (42ee0f65ce): give the child a home outside its data folder, as a person has.
  fixture = await launchVerificationServer(process.env,undefined,{separateHome:true,instrumentationSource: `
    const {Store}=await import(${JSON.stringify(new URL('../../server/store.ts',import.meta.url).href)});
    const {database}=await import(${JSON.stringify(new URL('../../server/database.ts',import.meta.url).href)});
    const {createProjectRows}=await import(${JSON.stringify(new URL('../../server/project-new.ts',import.meta.url).href)});
    const {startProjectGoal,pauseProjectGoal}=await import(${JSON.stringify(new URL('../../server/project-goals.ts',import.meta.url).href)});
    const {materializeProjectCreation}=await import(${JSON.stringify(new URL('../../server/project-migration.ts',import.meta.url).href)});
    const {readFileSync,writeFileSync}=await import('node:fs');const {join}=await import('node:path');
    const configPath=join(process.env.MURAGE_DATA_DIR,'config.json');const config=JSON.parse(readFileSync(configPath,'utf8'));
    config.features={...config.features,projectsLead:true,projectsGoals:true,projectsBoard:true,roomsQueue:true,projectsAutonomy:true};writeFileSync(configPath,JSON.stringify(config));
    process.env.FAKE_CLAUDE_MODE='slow';process.env.FAKE_CLAUDE_REPLY_GATE=join(process.env.MURAGE_DATA_DIR,'tmp','close-reply');
    const store=new Store(()=>({instanceId:'verification',model:'sonnet'}));
    const chief=store.createBot({name:'Fixture Chief'},{seedMessages:false});store.patchBot(chief.id,{chiefOfStaff:true,chiefScope:'workspace',computer:'off',browser:false,composio:false});
    for(const width of [390,820,1440])for(const variant of ['plain','stop','end','keyboard']){
      const bot=store.createBot({name:'Lead '+width+' '+variant},{seedMessages:false});store.patchBot(bot.id,{computer:'off',browser:false,composio:false});
      const id='lifecycle-'+width+'-'+variant;
      const withGoal=variant==='stop'||variant==='keyboard';
      createProjectRows(database(),{clientId:id,name:id,purpose:'Synthetic lifecycle fixture',members:[bot.id],leadBotId:bot.id,mode:withGoal?'goal':'chat',...(withGoal?{goal:{title:'Paused goal'}}:{})},[{id:bot.id,name:bot.name}],Date.now());
      materializeProjectCreation(store,id);
      if(withGoal){
        const {id:goalId}=database().prepare('SELECT id FROM project_goals WHERE group_id=?').get(id);
        const started=startProjectGoal(database(),{goalId,now:Date.now(),tz:'UTC',flags:config.features});
        if(!started.ok)throw new Error(started.reason);
        const paused=pauseProjectGoal(database(),{goalId,reason:'Paused by the owner',actor:{kind:'owner'},now:Date.now()});
        if(!paused.ok)throw new Error(paused.reason);
      }
      if(variant==='end')store.appendMessage(store.group(id).threadId,{role:'user',kind:'text',text:${JSON.stringify(endHistory)}});
    }
    // SR16 (1): a project caught mid-close by a backup. The close starts the real way, then the real restore fence holds it (restore-fence.ts
    // fenceRestoredSql), as when the backup is restored; the server boots after this with the close held.
    const {startProjectClose1025}=await import(${JSON.stringify(new URL('../../server/testing/project-close-1025.ts',import.meta.url).href)});
    const {fenceRestoredSql}=await import(${JSON.stringify(new URL('../../server/restore-fence.ts',import.meta.url).href)});
    for(const variant of ['held','upgraded']){
      const bot=store.createBot({name:'Lead '+variant},{seedMessages:false});store.patchBot(bot.id,{computer:'off',browser:false,composio:false});
      const id='lifecycle-'+variant;
      createProjectRows(database(),{clientId:id,name:id,purpose:'Synthetic lifecycle fixture',members:[bot.id],leadBotId:bot.id,mode:'chat'},[{id:bot.id,name:bot.name}],Date.now());
      materializeProjectCreation(store,id);const group=store.group(id);
      startProjectClose1025(database(),{groupId:id,threadId:group.threadId,memberIds:group.memberIds,now:Date.now(),lineage:{rootThreadId:group.threadId,origin:'server',audienceFingerprint:'owner',notOwnerAudience:false,unattended:false},
        deliverables:()=>[],routineNames:()=>[],pauseRoutines:()=>{},post:()=>{},summary:()=>null,sync:()=>{}});
      if(variant==='held')fenceRestoredSql(database(),'lifecycle-restore');
    }
  `});
  const proof=await (await fetch(fixture.info.url+'/api/desktop-secret')).json() as {secret:string};
  headers={"x-murage-surface":"desktop","x-murage-surface-secret":proof.secret};
  const options=await (await fetch(fixture.info.url+'/api/projects/new-options',{headers})).json() as {members:Array<{id:string;name:string}>};
  member=options.members[0]!;
  if(!member)throw new Error('The project fixture needs an eligible bot');
  const root=fileURLToPath(new URL('../../',import.meta.url));
  vite=await createServer({configFile:false,root,envFile:false,cacheDir:join(fixture.info.dataDir,'vite-cache'),resolve:{alias:{'@':join(root,'src')}},plugins:[react(),tailwindcss()],server:{host:'127.0.0.1',port:0,watch:null,hmr:false,proxy:{'/api':{target:fixture.info.url}}}});
  await vite.listen(0);const address=vite.httpServer!.address();if(!address||typeof address==='string')throw new Error('No fixture UI port');origin=`http://127.0.0.1:${address.port}`;
});
test.afterAll(async()=>{try{await vite?.close();}finally{await fixture?.close();}});
async function enter(page:Page,width:number,group?:string){
  await page.setViewportSize({width,height:900});
  await page.addInitScript(()=>{localStorage.setItem('murage-email-gate','skipped');localStorage.setItem('help.seen.chat.level-chip','1');});
  await page.route('https://**/*',route=>route.abort());
  await page.goto(origin);
  // The room view loads on first open (1.0.17), so wait for its header the way a person waits to see the room.
  if(group){await openProjectMain(page,group);await expect(settingsButton(page)).toBeVisible();}
}
async function openNew(page:Page){
  const bots=await openSidebar(page);
  const current=bots.locator(`[data-sidebar-select="${member.id}"]`);
  if(!await current.isVisible())await bots.getByRole('button',{name:/^Show \d+ more bots$/}).click();
  await expect(current).toBeVisible();
  await current.press('Enter');
  await expect(page.getByRole('textbox',{name:`Message ${member.name}`,exact:true})).toBeVisible();
  const sidebar=await openSidebar(page);await sidebar.getByRole('button',{name:'New or share',exact:true}).click();
  await sidebar.getByRole('menuitem',{name:/^New project/}).click();
  return page.getByRole('dialog',{name:'New project',exact:true});
}
async function inspect(page:Page,dialog:Locator,name:string){
  await expect(dialog).toBeVisible();
  expect(await dialog.evaluate(node=>node.scrollWidth<=node.clientWidth+1)).toBe(true);
  await page.addScriptTag({content:axeSource});
  // The box is a role=dialog owned by the layer engine (PULLBACK-1018), not always a native dialog[open]: audit the dialog under test itself.
  const serious=await dialog.evaluate(async(node)=>{
    const axe=(window as unknown as {axe:{run(context:Element,options:unknown):Promise<{violations:Array<{id:string;impact:string}>}>}}).axe;
    return (await axe.run(node,{})).violations.filter(v=>v.impact==='critical'||v.impact==='serious').map(v=>v.id);
  });
  expect(serious).toEqual([]);
  await page.screenshot({path:test.info().outputPath(name+'.png'),fullPage:true});
}
async function readProject(id:string):Promise<ProjectRead>{return (await fetch(`${fixture.info.url}/api/groups/${id}/project`,{headers})).json();}
async function create(page:Page,dialog:Locator,purpose:string,name:string){
  const button=dialog.getByRole('button',{name:'Create project',exact:true});
  await expect(button).toBeEnabled();
  const response=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname==='/api/projects');
  await button.click();
  const result=await response;
  expect(result.ok()).toBe(true);
  expect(result.request().postDataJSON()).toEqual({
    clientId:expect.any(String), purpose, name, mode:'chat', members:[member.id], leadBotId:member.id, tz:expect.any(String), folder:'',
  });
  const {group}=await result.json() as {group:{id:string;bulletin:string}};
  expect(group.bulletin).toBe(purpose);
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole('main').getByRole('textbox',{name:`Message ${name}`,exact:true})).toBeVisible();
  return group.id;
}
const settingsButton=(page:Page)=>page.getByRole('main').locator('header[aria-label="Project"]').getByRole('button',{name:/^(Project settings|Thread menu)$/}).first();
async function openSettings(page:Page,keyboard=false){
  const opener=settingsButton(page);
  const folded=await opener.getAttribute('aria-label')==='Thread menu';
  if(keyboard){await tabTo(page,opener);await page.keyboard.press('Enter');}
  else await opener.click();
  if(!folded)return;
  const menu=page.getByRole('menu',{name:'Thread menu',exact:true});
  const settings=menu.getByRole('menuitem',{name:'Project settings',exact:true});
  if(!keyboard)return settings.click();
  await expect(settings).toBeVisible();
  for(let i=await menu.getByRole('menuitem').count();i>0;i--){
    if(await settings.evaluate(node=>node===document.activeElement))break;
    await page.keyboard.press('ArrowDown');
  }
  await expect(settings).toBeFocused();
  await page.keyboard.press('Enter');
}
const settingsDialog=(page:Page)=>page.getByRole('dialog',{name:'Project settings',exact:true});
async function endControl(page:Page){
  await openSettings(page);
  const settings=settingsDialog(page);
  await settings.getByRole('button',{name:'Advanced',exact:true}).click();
  const end=settings.getByRole('button',{name:'End project',exact:true});
  await expect(end).toBeVisible();
  return end;
}
async function tabTo(page:Page,target:Locator){
  for(let i=0;i<300;i++){if(await target.evaluate(node=>node===document.activeElement))return;await page.keyboard.press('Tab');}
  throw new Error('Keyboard could not reach the control');
}
for(const width of widths){
  // P02 (ledger :19, DESIGN-PROJECTS-1026-r4 §4.2) replaces the modes and Chief proposals with one purpose and one lead in Main.
  for(const [purpose,name] of [
    ['Plan the launch','Launch'], ['Make a reading list','A reading list'],
    ['Build the demo','Demo'], ['  Organize the reference files  ','Organize the reference files'],
  ])test(`one-step creation for "${name}" at ${width}`,async({page})=>{
    await enter(page,width);
    const dialog=await openNew(page);
    const input=dialog.getByLabel(purposeField,{exact:true});
    await expect(input).toBeVisible();
    const lead=dialog.getByRole('group',{name:'Starts with',exact:true});
    await expect(lead.getByText(`${member.name} answers`,{exact:true})).toBeVisible();
    await expect(lead.getByText('Add more bots later',{exact:true})).toBeVisible();
    await input.fill(purpose);
    await inspect(page,dialog,`new-${name}-${width}`);
    const project=await readProject(await create(page,dialog,purpose.trim(),name));
    expect(project.settings).toMatchObject({mode:'conversation',leadBotId:member.id});
    expect(project.goal).toBeNull();
    expect(project.budgets).toEqual([]);
  });
  test(`editing the purpose before Create does not ask the Chief to make a proposal at ${width}`,async({page})=>{
    await enter(page,width);
    const requests:string[]=[];
    page.on('request',request=>{
      if(request.method()==='POST'&&new URL(request.url()).pathname.startsWith('/api/projects'))requests.push(new URL(request.url()).pathname);
    });
    const dialog=await openNew(page);
    const input=dialog.getByLabel(purposeField,{exact:true});
    await expect(input).toBeVisible();
    await input.fill('Write a report');
    await input.fill('Write a shorter report');
    expect(requests).toEqual([]);
    await create(page,dialog,'Write a shorter report','A shorter report');
    expect(requests).toEqual(['/api/projects']);
  });
  test(`blank purpose is rejected and Create works after a purpose is entered at ${width}`,async({page})=>{
    await enter(page,width);
    let writes=0;
    page.on('request',request=>{
      if(request.method()==='POST'&&new URL(request.url()).pathname==='/api/projects')writes++;
    });
    const dialog=await openNew(page);
    const input=dialog.getByLabel(purposeField,{exact:true});
    await expect(input).toBeVisible();
    await input.fill('   ');
    const button=dialog.getByRole('button',{name:'Create project',exact:true});
    await expect(button).toBeEnabled();
    await button.click();
    await expect(dialog.getByRole('alert')).toHaveText('Say what it is for in a few words');
    expect(writes).toBe(0);
    await input.fill('Plan the report');
    await create(page,dialog,'Plan the report','Report');
    expect(writes).toBe(1);
  });
  for(const variant of ['plain','stop'] as const)test(`Archive ${variant}, Closed and Reopen at ${width}`,async({page})=>{
    const group=`lifecycle-${width}-${variant}`;
    await enter(page,width,group);
    await openSettings(page);
    const dialog=settingsDialog(page);
    await inspect(page,dialog,`archive-${variant}-${width}`);
    const archive=dialog.getByRole('button',{name:'Archive',exact:true});
    const writes:unknown[]=[];
    page.on('request',request=>{
      if(request.method()==='POST'&&new URL(request.url()).pathname===`/api/groups/${group}/project/close`)writes.push(request.postDataJSON());
    });
    if(variant==='stop'){
      await archive.click();
      await expect(dialog.getByText('Sign off the goal first, or stop it and close this project.',{exact:true})).toBeVisible();
      expect(writes).toEqual([]);
      expect((await readProject(group)).goal?.state).toBe('paused');
      await dialog.getByRole('button',{name:'Stop the goal and close',exact:true}).click();
    }else await archive.click();
    await expect.poll(()=>readProject(group)).toMatchObject({lifecycle:'closed',closing:false});
    expect(writes).toEqual(variant==='stop'?[{stopGoal:true}]:[{}]);
    await expect(page.getByRole('status').filter({hasText:'This project is closed.'})).toBeVisible();
    if(variant==='stop')expect((await readProject(group)).goal?.state).toBe('stopped');
    await page.getByRole('button',{name:'Reopen',exact:true}).click();
    await expect(page.getByRole('status').filter({hasText:'Project reopened. Resume when ready.'})).toBeVisible();
    expect((await readProject(group)).settings).toMatchObject({closedAt:null,runState:'paused'});
  });
  test(`End project confirmation at ${width}`,async({page})=>{
    const group=`lifecycle-${width}-end`;
    await enter(page,width,group);
    await expect(page.getByRole('log').getByText(endHistory,{exact:true})).toBeVisible();
    await (await endControl(page)).click();
    const dialog=page.getByRole('dialog',{name:'End this project?',exact:true});
    await inspect(page,dialog,`end-${width}`);
    await expect(dialog).toContainText('History stays readable.');
    const statuses:number[]=[];
    page.on('response',response=>{
      if(response.request().method()==='PATCH'&&new URL(response.url()).pathname===`/api/groups/${group}`)statuses.push(response.status());
    });
    await dialog.getByRole('button',{name:'End project',exact:true}).click();
    await expect(dialog).toHaveCount(0);
    expect((await readProject(group)).lifecycle).toBe('ended');
    expect(statuses).toEqual([200]);
    await expect(page.getByRole('main').getByRole('button',{name:`More actions for ${group}`,exact:true})).toBeVisible();
    await expect(page.getByRole('log').getByText(endHistory,{exact:true})).toBeVisible();
  });
  test(`New project keyboard Tab Enter Escape and focus return at ${width}`,async({page})=>{
    await enter(page,width);const sidebar=await openSidebar(page);const trigger=sidebar.getByRole('button',{name:'New or share',exact:true});
    // On a phone the drawer may close behind the dialog; then its menu button takes focus back
    // (src/lib/return-focus.ts). Either way focus lands on a visible, usable opener, never the page.
    const returned={toBeFocused:async()=>expect.poll(()=>page.evaluate(()=>{const a=document.activeElement as HTMLElement|null;
      if(!a||a===document.body||a.closest('[inert]')||!a.checkVisibility())return 'lost';return a.getAttribute('aria-label')??a.textContent?.trim();})).toMatch(width===390?/^(New or share|Open bot list)$/:/^New or share$/)};
    await tabTo(page,trigger);await page.keyboard.press('Enter');await tabTo(page,sidebar.getByRole('menuitem',{name:/^New project/}));await page.keyboard.press('Enter');
    let dialog=page.getByRole('dialog',{name:'New project',exact:true});await expect(dialog).toBeVisible();
    const purpose=dialog.getByLabel(purposeField,{exact:true});await expect(purpose).toBeVisible();await tabTo(page,purpose);
    await page.keyboard.press('Escape');await expect(dialog).toHaveCount(0);await returned.toBeFocused();
    if(width===390)await openSidebar(page);await trigger.click();await sidebar.getByRole('menuitem',{name:/^New project/}).click();
    dialog=page.getByRole('dialog',{name:'New project',exact:true});await dialog.getByRole('button',{name:'Close New project',exact:true}).click();await expect(dialog).toHaveCount(0);await returned.toBeFocused();
  });
  test(`Archive consent keyboard Tab Enter Escape and focus return at ${width}`,async({page})=>{
    const group=`lifecycle-${width}-keyboard`;
    await enter(page,width,group);
    const opener=settingsButton(page);
    const dialog=settingsDialog(page);
    await openSettings(page,true);
    await expect(dialog).toBeVisible();
    await tabTo(page,dialog.getByRole('button',{name:'Archive',exact:true}));await page.keyboard.press('Enter');
    await expect(dialog.getByRole('button',{name:'Stop the goal and close',exact:true})).toBeVisible();
    await page.keyboard.press('Escape');await expect(dialog).toHaveCount(0);await expect(opener).toBeFocused();
    await openSettings(page);
    await expect(dialog.getByRole('button',{name:'Archive',exact:true})).toBeVisible();
    await dialog.getByRole('button',{name:'Close settings',exact:true}).click();
    await expect(dialog).toHaveCount(0);await expect(opener).toBeFocused();
    expect(await readProject(group)).toMatchObject({lifecycle:'open',closing:false,goal:{state:'paused'}});
  });
  test(`End project keyboard Tab Enter Escape and focus return at ${width}`,async({page})=>{
    const group=`lifecycle-${width}-keyboard`;
    await enter(page,width,group);
    const end=await endControl(page);
    const dialog=page.getByRole('dialog',{name:'End this project?',exact:true});
    await tabTo(page,end);await page.keyboard.press('Enter');
    await expect(dialog).toBeVisible();
    await tabTo(page,dialog.getByRole('button',{name:'End project',exact:true}));await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);await expect(end).toBeFocused();
    await end.click();await dialog.getByRole('button',{name:'Close End this project?',exact:true}).click();
    await expect(dialog).toHaveCount(0);await expect(end).toBeFocused();
    expect((await readProject(group)).lifecycle).toBe('open');
  });
}
test('a running close from before upgrade keeps its Closing line and blocks Archive and End',async({page})=>{
  const group='lifecycle-upgraded';
  rmSync(gate(),{force:true});
  await enter(page,390,group);
  const closing=page.getByRole('status').filter({hasText:/^Closing: waiting for/});
  const dialog=settingsDialog(page);
  for(const width of widths){
    await page.setViewportSize({width,height:900});
    await expect(closing).toBeVisible();
    expect(await readProject(group)).toMatchObject({lifecycle:'open',closing:true});
    await expect(closing.getByRole('button',{name:'Keep open',exact:true})).toHaveCount(0);
    await openSettings(page);
    const general=dialog.getByRole('button',{name:'General',exact:true});
    await expect(general).toBeVisible();
    await expect(general).toHaveAttribute('aria-current','page');
    await expect(dialog.getByRole('button',{name:'Archive',exact:true})).toHaveCount(0);
    await dialog.getByRole('button',{name:'Advanced',exact:true}).click();
    const advanced=dialog.getByRole('button',{name:'Advanced',exact:true});
    await expect(advanced).toBeVisible();
    await expect(advanced).toHaveAttribute('aria-current','page');
    await expect(dialog.getByRole('button',{name:'End project',exact:true})).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  }
  writeFileSync(gate(),'release');
  await expect(page.getByRole('status').filter({hasText:'This project is closed.'})).toBeVisible({timeout:30000});
  expect(await readProject(group)).toMatchObject({lifecycle:'closed',closing:false});
});
test('Project settings returns keyboard focus to its opener',async({page})=>{
  const group='lifecycle-390-keyboard';
  await enter(page,390,group);
  const opener=settingsButton(page);
  const dialog=page.getByRole('dialog',{name:'Project settings',exact:true});
  await openSettings(page,true);
  await expect(dialog).toBeVisible();
  await tabTo(page,dialog.getByRole('button',{name:'Archive',exact:true}));
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
  await openSettings(page);await dialog.getByRole('button',{name:'Close settings',exact:true}).click();
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
  expect((await readProject(group)).lifecycle).toBe('open');
});
// DESIGN-PROJECTS-1026-r4 §7.5: Archive finishes a restored close without starting another close turn.
test('Archive finishes a close held by restore',async({page})=>{
  const group='lifecycle-held';expect(await readProject(group)).toMatchObject({lifecycle:'open',closing:true,closeHeld:true});
  await enter(page,1440,group);
  const unfinished=page.getByRole('status').filter({hasText:'Archiving did not finish.'});
  await expect(unfinished).toBeVisible();
  await expect(unfinished.getByRole('button',{name:'Keep open',exact:true})).toBeVisible();
  const response=page.waitForResponse(r=>r.request().method()==='POST'&&new URL(r.url()).pathname===`/api/groups/${group}/project/close`);
  await unfinished.getByRole('button',{name:'Archive',exact:true}).click();
  const result=await response;
  expect(result.ok()).toBe(true);
  expect(await result.json()).toMatchObject({summaryRequestId:null});
  await expect(unfinished).toHaveCount(0);
  await expect(page.getByRole('status').filter({hasText:'This project is closed.'})).toBeVisible();
  const archived=await readProject(group);
  expect(archived).toMatchObject({lifecycle:'closed',closing:false});
  expect(archived.closeHeld).toBeUndefined();
});
