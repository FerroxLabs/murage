// P08 real browser -> owner HTTP -> authority -> fake-provider recall proof.
// Each viewport project owns an isolated server/data directory and Vite port.
// Synthetic source-backed candidates are seeded before the browser opens;
// review/correction/sharing/pinning/forgetting go through the actual UI/API.
// No intercepted routes, external models, existing server or user profile.
import { test, expect, type Locator, type Page } from "./page-error-guard";
import { createServer, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "./scoped-tailwind";
import { createHash } from "node:crypto";
import { readFileSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { launchVerificationServer, runControlMurage, type VerificationServer } from "../../scripts/control-murage.ts";
import { openSidebar } from "./fixtures.ts";
import { chooseFromHeaderMenu, expectChatHeader, openBotProfile, phoneLayout } from "./chat-controls.ts";
import { openSidebarPlace } from "./sidebar-nav";
import { storeAnchorMessage } from "../../server/memory/testing/anchor-message.ts";
import { lateBuildStep } from "../../server/memory/memory-revocation.ts";

const ORIGINAL = "ORCHIDREVIEW Original launch date is Tuesday.";
const CORRECTED = "ORCHIDREVIEW Corrected launch date is Thursday.";
const PRIVATE = "PRIVATE_OTHER_BOT_CANARY";
let fixture: VerificationServer;
let vite: ViteDevServer;
let origin: string;
let desktop: Record<string,string>;
let bot: {id:string;threadId:string};
let botScope: string;
let roomScope: string;
let database: DatabaseSync;
let closed=false;
async function closeFixture() {
  if(closed)return;closed=true;
  try {await vite?.close();}finally{try{database?.close();}finally{await fixture?.close();}}
}

async function api(method:string,path:string,body?:unknown) {
  const response=await fetch(`${fixture.info.url}${path}`,{method,headers:{...desktop,"content-type":"application/json"},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(10000)});
  const result=await response.json();
  expect(response.ok,`${method} ${path}: ${response.status}`).toBe(true);
  return result as any;
}
const action=(body:Record<string,unknown>)=>api("POST","/api/memory/action",body);
const scope=(kind:string,owner:string)=>{
  const row=database.prepare("SELECT id FROM memory_scopes WHERE kind=? AND owner_key=?").get(kind,owner);
  expect(row,`Fixture ${kind} scope missing`).toBeTruthy();
  return String(row!.id);
};
function seed(id:string,scopeId:string,text:string,threadId:string) {
  const payload=JSON.stringify({text,kind:"text",speaker:"owner",outcome:"recorded"});
  const hash=createHash("sha256").update(payload).digest("hex");
  // The owner's message the source cites, stored: 1.0.3 reads a source whose anchor message it cannot
  // read as withheld (murage-anchor.ts, LINEAGE-DESIGN-S6 rules 23 and 24), and a pin on it never reaches a turn.
  storeAnchorMessage(database,threadId,`message-${id}`,text);
  database.prepare("INSERT INTO memory_sources(id,scope_id,thread_id,message_id,revision,content_hash,kind,speaker,outcome,state) VALUES(?,?,?,?,1,?,'text','owner','recorded','active')")
    .run(`source-${id}`,scopeId,threadId,`message-${id}`,hash);
  database.prepare("INSERT INTO memory_source_versions(source_id,revision,content_hash,payload,created_at) VALUES(?,1,?,?,1)").run(`source-${id}`,hash,payload);
  database.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,owner_pinned,valid_from,created_at) VALUES(?,1,?,'fact',?,'owner-statement','candidate',0,1,1)")
    .run(id,scopeId,text);
  database.prepare("INSERT INTO memory_evidence(record_id,record_version,source_id,source_revision,start_byte,end_byte) VALUES(?,1,?,1,0,?)").run(id,`source-${id}`,Buffer.byteLength(text));
  // Every product writer queues the record for the search index (a pending receipt); owner search reads only the index and that queue.
  database.prepare("INSERT INTO memory_projection_receipts VALUES(?,1,0,'pending','pending',NULL)").run(id);
}

test.beforeAll(async()=>{
  fixture=await launchVerificationServer(process.env, undefined, {
    instrumentationSource: `process.env.FAKE_CLAUDE_DUMP_EACH_TURN = "1";
      const originalFetch = globalThis.fetch;
      globalThis.fetch = (input, init) => String(input).startsWith("https://api.fluxrouter.ai/")
        ? Promise.resolve(new Response(JSON.stringify({choices:[{finish_reason:"stop",message:{content:"[]"}}]})))
        : originalFetch(input, init);`,
  });
  try {
    desktop={};
    const deniedStatus=await fetch(`${fixture.info.url}/api/memory/status`);
    expect(deniedStatus.status).toBe(404);
    const deniedConfigure=await fetch(`${fixture.info.url}/api/memory/action`,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({action:"configure",mode:"active"})});
    expect(deniedConfigure.status).toBe(404);
    const proof=await api("GET","/api/desktop-secret");
    desktop={"x-murage-surface":"desktop","x-murage-surface-secret":proof.secret};
    // This workspace reads as an update, so What's new would open over every
    // test; a person sees it once, and so does this fixture.
    await api("POST","/api/whats-new/seen",{version:JSON.parse(readFileSync(new URL("../../package.json",import.meta.url),"utf8")).version});
    bot=(await api("POST","/api/bots",{name:"Memory browser fixture",title:"Review coordinator",section:"Memory Browser"})).bot;
    const other=(await api("POST","/api/bots",{name:"Other private fixture",section:"Memory Browser"})).bot;
    const room=(await api("POST","/api/groups",{name:"Reviewed audience",memberIds:[bot.id,other.id],setup:{bulletin:"Synthetic review audience",defaultResponder:{kind:"member",botId:bot.id}}})).group;
    database=new DatabaseSync(join(fixture.info.dataDir,"messages.db"));
    expect(database.prepare("SELECT mode FROM memory_meta WHERE id=1").get()?.mode).toBe("active");
    database.exec("PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; BEGIN IMMEDIATE");
    botScope=scope("bot",bot.id);roomScope=scope("room",room.id);
    seed("browser-candidate",botScope,ORIGINAL,bot.threadId);
    seed("browser-private",scope("bot",other.id),PRIVATE,other.threadId);
    // This is a steady-state browser fixture. Finish the real evidence backfill for its seeded rows before testing tracked replacements.
    // The separate import-flat tests cover deferral while that index is still being built.
    for(let slice=0;slice<16&&lateBuildStep(database,256);slice++){}
    expect(database.prepare("SELECT ready FROM memory_late_build WHERE name='evidence'").get()?.ready).toBe(1);
    database.exec("UPDATE memory_meta SET data_revision=data_revision+1; COMMIT");
    expect(database.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    await action({action:"configure",mode:"active"});
    const root=fileURLToPath(new URL("../../",import.meta.url));
    vite=await createServer({configFile:false,root,envFile:false,cacheDir:join(fixture.info.dataDir,"vite-cache"),
      resolve:{alias:{"@":join(root,"src")}},plugins:[react(),tailwindcss()],
      server:{host:"127.0.0.1",port:0,watch:null,hmr:false,proxy:{"/api":{target:fixture.info.url}}}});
    await vite.listen(0);
    const address=vite.httpServer!.address();
    if(!address||typeof address==="string")throw Error("Memory UI fixture has no port");
    origin=`http://127.0.0.1:${address.port}`;
  }catch(error){await closeFixture();throw error;}
});
test.afterAll(closeFixture);

async function currentProviderPrompt(text:string) {
  rmSync(fixture.fixtureDumpPath,{force:true});
  await api("POST",`/api/bots/${bot.id}/messages`,{text});
  let prompt:string|undefined;
  await expect.poll(()=>{
    try {
      const dumped=JSON.parse(readFileSync(fixture.fixtureDumpPath,"utf8"));
      prompt=dumped.prompt?.message?.content;
      return typeof prompt==="string";
    }catch{return false;}
  },{timeout:15000}).toBe(true);
  const result=await runControlMurage(["wait","--bot",bot.id,"--timeout","30","--url",fixture.info.url]) as {status:string};
  expect(result.status).toBe("settled");
  return prompt!;
}
async function fitsViewport(page:Page) {
  expect(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1)).toBe(true);
}
async function openWorkspaceMemoryBrowser(page:Page) {
  const open=page.getByRole("button",{name:"Open memory",exact:true});
  await expect(open).toBeVisible();
  if(await open.getAttribute("aria-expanded")!=="true")await open.click();
  await expect(open).toHaveAttribute("aria-expanded","true");
  await expect(page.getByRole("textbox",{name:"Search memory",exact:true})).toBeVisible();
}
async function clickAction(page:Page,label:string,action:string,within?:Locator) {
  const response=page.waitForResponse(response=>response.url().endsWith("/api/memory/action")&&response.request().method()==="POST"&&response.request().postDataJSON()?.action===action);
  await (within??page).getByRole("button",{name:label,exact:true}).click();
  expect((await response).ok(),`${action} owner action failed`).toBe(true);
}
async function inspectActive(page:Page,id:string) {
  await openWorkspaceMemoryBrowser(page);
  await page.getByRole("combobox",{name:"Audience",exact:true}).selectOption(botScope);
  // 1.0.28: what is remembered now is the list's plain state.
  await page.getByRole("combobox",{name:"Show",exact:true}).selectOption({label:"Current"});
  await clickAction(page,"Search","list");
  await page.locator(`[data-memory-id="${id}"]`).getByRole("button",{name:"Inspect memory",exact:true}).click();
  await expect(page.getByRole("region",{name:"Memory details",exact:true})).toHaveAttribute("data-memory-detail-id",id);
}

test("reviewed memory survives sharing and correction, then forgetting excludes future recall",async({page},info)=>{
  const screenshot=async(name:string)=>{
    const path=info.outputPath(`${name}-${info.project.name}.png`);
    await page.screenshot({path,fullPage:true});console.log(JSON.stringify({memoryScreenshot:path}));
  };
  await page.addInitScript(()=>{localStorage.setItem("murage-email-gate","skipped");localStorage.setItem("help.seen.chat.level-chip","1");localStorage.setItem("murage.settings.mode","advanced");});
  await page.goto(origin);
  await expectChatHeader(page);
  // The Flux key banner that used to sit here went with the 0.1.58 first run
  // (311387b1): the key is offered in the Chief's conversation now.
  await expect(page.getByRole("complementary",{name:"Let your bots pick the right model",exact:true})).toHaveCount(0);
  const sidebar=await openSidebar(page);
  await openSidebarPlace(sidebar,"map"); // the strip (0.1.62), or the "Tools" menu before it
  await page.getByRole("button",{name:"Manage memory",exact:true}).click();
  await openWorkspaceMemoryBrowser(page);
  const audience=page.getByRole("combobox",{name:"Audience",exact:true});
  const status=page.getByRole("combobox",{name:"Show",exact:true});
  const search=page.getByRole("textbox",{name:"Search memory",exact:true});
  await expect(audience).toBeVisible();await expect(status).toBeVisible();await expect(search).toBeVisible();
  await audience.selectOption(botScope);
  await status.selectOption("candidate");
  await search.fill("ORCHIDREVIEW");
  await clickAction(page,"Search","list");
  const inspect=page.locator('[data-memory-id="browser-candidate"]').getByRole("button",{name:"Inspect memory",exact:true});
  await expect(inspect).toBeVisible();
  // 1.0.3: the search model is a plain section of the workspace memory page, no longer a disclosure.
  await expect(page.getByRole("heading",{name:"Search model",exact:true})).toBeVisible();
  await expect(page.getByTestId("memory-model-status")).toHaveText("Not downloaded");
  await expect(page.getByText("Smart search starts once the local model is verified. Keyword search works meanwhile.",{exact:true})).toBeVisible();
  await fitsViewport(page);
  await screenshot("memory-settings");
  await inspect.focus();await expect(inspect).toBeFocused();await page.keyboard.press("Enter");
  await expect(page.getByRole("heading",{name:"Memory details",exact:true})).toBeVisible();
  await expect(page.getByText(ORIGINAL,{exact:true}).first()).toBeVisible();
  const details=page.getByRole("region",{name:"Memory details",exact:true});
  await details.getByRole("button",{name:/^A conversation/}).click();
  await screenshot("memory-review");
  await clickAction(page,"Keep","approve",details);
  await inspectActive(page,"browser-candidate");
  await expect(page.getByRole("button",{name:"Save correction",exact:true})).toBeVisible();
  await page.getByRole("textbox",{name:"Correction text",exact:true}).fill(CORRECTED);
  await clickAction(page,"Save correction","correct");
  const original=await action({action:"list",scopeId:botScope,state:"active",query:"ORCHIDREVIEW"});
  const current=original.records.find((record:any)=>record.text===CORRECTED);
  expect(current).toBeTruthy();
  await inspectActive(page,current.id);
  await expect(page.getByRole("textbox",{name:"Correction text",exact:true})).toHaveValue(CORRECTED);
  await page.getByRole("combobox",{name:"Share with audience",exact:true}).selectOption(roomScope);
  await clickAction(page,"Share memory","promote");
  const shared=await action({action:"list",scopeId:roomScope,state:"active",query:"ORCHIDREVIEW"});
  expect(shared.records.some((record:any)=>record.text===CORRECTED)).toBe(true);
  // Re-select the current source record after sharing; it is this audience's
  // owner pin that must reach the bot even while local embeddings are absent.
  await inspectActive(page,current.id);
  const pin=page.getByRole("button",{name:"Pin memory",exact:true});
  if(await pin.isVisible()){await clickAction(page,"Pin memory","pin");await inspectActive(page,current.id);}
  await expect(page.getByRole("button",{name:"Unpin memory",exact:true})).toBeVisible();
  const before=await currentProviderPrompt("browser-memory-recall-before-forget");
  expect(before).toContain(CORRECTED);expect(before).not.toContain(ORIGINAL);expect(before).not.toContain(PRIVATE);
  await expect(page.getByRole("checkbox",{name:"Confirm forgetting this memory",exact:true})).not.toBeChecked();
  await expect(page.getByRole("button",{name:"Forget memory",exact:true})).toBeDisabled();
  await page.getByRole("checkbox",{name:"Confirm forgetting this memory",exact:true}).check();
  await clickAction(page,"Forget memory","forget");
  const remaining=await action({action:"list",scopeId:botScope,state:"active",query:"ORCHIDREVIEW"});
  expect(remaining.records.some((record:any)=>record.id===current.id)).toBe(false);
  const after=await currentProviderPrompt("browser-memory-recall-after-forget");
  expect(after).not.toContain(CORRECTED);expect(after).not.toContain(ORIGINAL);expect(after).not.toContain(PRIVATE);
  await fitsViewport(page);
  await screenshot("memory-forgotten");
});


test("bot memory keeps workspace settings out of the narrow profile panel", async ({page}, info) => {
  await action({action:"configure",mode:"off"});
  await page.addInitScript(()=>localStorage.setItem("murage-flux-invite-dismissed","1"));
  await page.addInitScript(()=>{localStorage.setItem("murage-email-gate","skipped");localStorage.setItem("help.seen.chat.level-chip","1");localStorage.setItem("murage.settings.mode","advanced");});
  await page.goto(origin);
  const invitation=page.getByRole("complementary",{name:"Let your bots pick the right model",exact:true});
  if(await invitation.count())await invitation.getByRole("button",{name:"Not now",exact:true}).last().click();
  const sidebar=await openSidebar(page);
  await sidebar.getByText("Memory browser fixture",{exact:true}).click();
  await openBotProfile(page,"Memory browser fixture");
  // The profile is Bot settings now (51786fe3); its Memory section holds the launcher.
  const settings=page.getByRole("region",{name:"Memory browser fixture's settings",exact:true});
  const sectionSelect=settings.getByRole("combobox",{name:"Section",exact:true});
  await expect(settings).toBeVisible();
  await expect(settings.getByRole("navigation",{name:"Memory browser fixture's settings"})).toBeVisible();
  if(await phoneLayout(page)){
    await expect(sectionSelect).toBeVisible();
    await sectionSelect.selectOption({label:"Memory"});
    await expect(sectionSelect).toHaveValue("memory");
  }
  else await settings.getByRole("navigation",{name:"Memory browser fixture's settings"}).getByRole("button",{name:"Memory",exact:true}).click();
  await settings.getByRole("button",{name:"Open memory for Memory browser fixture",exact:true}).click();
  const memory=page.getByTestId("memory-panel");
  await expect(memory).toBeVisible();
  await memory.getByTestId("memory-filter").click();
  await memory.getByRole("menuitemcheckbox",{name:/^All details/}).click();
  await expect(memory.getByRole("combobox",{name:"From",exact:true})).toBeVisible();
  await expect(memory.getByRole("combobox",{name:"Memory mode",exact:true})).toHaveCount(0);
  await expect(memory.getByTestId("memory-panel-body").getByText("Memory is off",{exact:true})).toBeVisible();
  await expect(memory).toContainText("Memory browser fixture isn't learning or using what it knows.");
  expect(await memory.evaluate(element=>element.scrollWidth<=element.clientWidth)).toBe(true);
  await memory.scrollIntoViewIfNeeded();
  await page.screenshot({path:info.outputPath("bot-memory-profile.png")});
  await memory.getByTestId("memory-panel-more").click();
  await memory.getByRole("menuitem",{name:"Open workspace memory settings",exact:true}).click();
  await expect(page.locator("#memory-status-heading")).toBeVisible();
  const open=page.getByRole("button",{name:"Open memory",exact:true});
  await expect(open).toHaveAttribute("aria-expanded","false");
  await expect(page.getByRole("textbox",{name:"Search memory",exact:true})).toBeHidden();
  // Enabling memory must be reachable from the overview while the browser is closed.
  await page.getByRole("button",{name:"Enable and import notebooks",exact:true}).click();
  await expect(page.getByText("Capture and recall enabled. Detected bot notebooks are being imported; originals are preserved.",{exact:true})).toBeVisible();
  await expect(open).toHaveAttribute("aria-expanded","false");
  expect((await api("GET","/api/memory/status")).mode).toBe("active");
  // Dynamic defaults never overwrite the owner selection.
  expect((await api("GET","/api/memory/status")).configuration.extractorInstanceId).toBeNull();
  expect((await api("GET","/api/memory/status")).learning.settings.version).toBe(3);
  await page.screenshot({path:info.outputPath("workspace-memory-settings.png")});
});

test("owner imports full notebooks, tracks changes, and selects existing Flux extraction", async ({page}, info) => {
  const root=join(fixture.info.dataDir,"workspaces",bot.id);
  mkdirSync(join(root,"memory"),{recursive:true});
  const original=Array.from({length:230},(_,n)=>`Line ${n}: notebook context.`).join("\n")+"\nFULL_NOTEBOOK_TAIL";
  writeFileSync(join(root,"MEMORY.md"),original);
  writeFileSync(join(root,"memory","detail.md"),"TOPIC_NOTE_CANARY");
  // Save the key the way the browser build does (38204d8b retired flux on PUT /api/config).
  // Fixture setup over HTTP, not app gating (flux-invite.test.ts scans for that).
  const connection=await api("GET","/api/flux-connection");
  if(!connection.configured)await api("POST","/api/flux-connection/mutate",{action:"connect",revision:connection.revision,key:"sk-flux-FAKE_MEMORY_UI"});
  // With a key, Flux Fast resolves dynamically while the saved selection stays null.
  const defaults=await api("GET","/api/memory/status");
  expect(defaults.configuration.extractorInstanceId).toBeNull();
  expect(defaults.learning.connection).toMatchObject({instanceId:"@murage/flux-fast",source:"default"});
  await page.addInitScript(()=>{localStorage.setItem("murage-email-gate","skipped");localStorage.setItem("help.seen.chat.level-chip","1");localStorage.setItem("murage.settings.mode","advanced");});
  await page.goto(origin);
  await expectChatHeader(page);
  const sidebar=await openSidebar(page);
  // Connection selection moved to the visible Learning card in Settings > Memory.
  await sidebar.getByRole("button",{name:"App settings",exact:true}).click();
  const appSettings=page.locator("[data-settings-frame]");
  const sectionSelect=appSettings.getByRole("combobox",{name:"Settings page",exact:true});
  if(await phoneLayout(page)){
    await expect(sectionSelect).toBeVisible();
    await sectionSelect.selectOption("memory");
    await expect(sectionSelect).toHaveValue("memory");
  } else {
    await appSettings.locator('[data-settings-section="memory"]').click();
    await expect(appSettings.locator('[data-settings-section="memory"]')).toHaveAttribute("aria-current","page");
  }
  await openWorkspaceMemoryBrowser(page);
  // Memory upkeep is visible on the Memory page; it has no separate Advanced fold.
  await expect(appSettings.getByRole("combobox",{name:"Connection",exact:true})).toBeVisible();
  const selected=page.waitForResponse(response=>response.url().endsWith("/api/memory/action")&&response.request().postDataJSON()?.action==="configure");
  await appSettings.getByRole("combobox",{name:"Connection",exact:true}).selectOption("@murage/flux-standard");
  expect((await selected).ok()).toBe(true);
  expect((await api("GET","/api/memory/status")).configuration.extractorInstanceId).toBe("@murage/flux-standard");
  // Fast has a single default entry. Returning to it restores the null selection and review policy.
  const defaulted=page.waitForResponse(response=>response.url().endsWith("/api/memory/action")&&response.request().postDataJSON()?.action==="configure");
  await appSettings.getByRole("combobox",{name:"Connection",exact:true}).selectOption("");expect((await defaulted).ok()).toBe(true);
  expect((await api("GET","/api/memory/status")).configuration.extractorInstanceId).toBeNull();
  await page.screenshot({path:info.outputPath("flux-memory-choice.png")});
  await page.getByRole("button",{name:"Import notes",exact:true}).click();
  await clickAction(page,"Find existing notebooks","import-inventory");
  await page.getByRole("checkbox",{name:"Memory browser fixture · MEMORY.md",exact:true}).check();
  await page.getByRole("checkbox",{name:"Memory browser fixture · detail.md",exact:true}).check();
  await page.getByRole("switch",{name:/Keep imported notebooks updated/}).check();
  await clickAction(page,"Preview selected notebooks","import-preview");
  const preview=page.getByRole("region",{name:"Import preview",exact:true});
  await expect(preview.getByText(original,{exact:true})).toBeVisible();
  await expect(preview.getByText("TOPIC_NOTE_CANARY",{exact:true})).toBeVisible();
  await clickAction(page,"Import selected notes","import-commit");
  expect(readFileSync(join(root,"MEMORY.md"),"utf8")).toBe(original);
  writeFileSync(join(root,"MEMORY.md"),"CHANGED_NOTEBOOK_CANARY");
  try{
    // Imported notebook text is kind evidence: the screen's Imported filter (MEMORY-UI-BUILD-SPEC r3 4.4), not the default list.
    // Let the real idle worker run: repeated owner POSTs keep the fixture busy and defer notebook upkeep. Observe its publication
    // without sending activity, then prove the same row through the authenticated owner route and the visible search below.
    await expect.poll(()=>Number(database.prepare("SELECT count(*) AS n FROM memory_records WHERE kind='evidence' AND state='active' AND text='CHANGED_NOTEBOOK_CANARY'").get()!.n),{timeout:30000}).toBeGreaterThan(0);
    expect((await action({action:"list",botId:bot.id,state:"active",kinds:["evidence"],query:"CHANGED_NOTEBOOK_CANARY"})).records.length).toBeGreaterThan(0);
  }catch(error){
    // Diagnostics only (1.0.7 CI 40281567347 stalled here once and left no server-side trace): what the tracked sync last recorded for
    // each notebook link (status, error, hash, last check) and the memory mode, read through the owner's inventory, which writes nothing.
    // Only the sync's own verdict per link (by index: no selection, id or hash); a diagnostic that fails never hides the real failure.
    try{
      const links=await action({action:"import-inventory"}).then(result=>(result.links as Array<{status?:unknown;error?:unknown;checkedAt?:unknown}>).map((link,index)=>({index,status:link.status,error:link.error??null,checkedAt:link.checkedAt})),(cause:unknown)=>`inventory unreadable: ${String(cause)}`);
      const mode=await api("GET","/api/memory/status").then(status=>status.mode,(cause:unknown)=>`status unreadable: ${String(cause)}`);
      const records=database.prepare("SELECT id,version,kind,state FROM memory_records WHERE text='CHANGED_NOTEBOOK_CANARY'").all();
      const late=database.prepare("SELECT * FROM memory_late_build").all();
      writeFileSync(info.outputPath("notebook-server.log"),readFileSync(fixture.info.logPath));
      console.log(JSON.stringify({trackedNotebookDiagnostics:{at:Date.now(),mode,links,records,late}}));
    }catch(diagnostic){console.log(`trackedNotebookDiagnostics unavailable: ${String(diagnostic)}`);}
    throw error;
  }
  // The owner finds the changed notebook text on the Memory page's own search.
  await appSettings.getByRole("textbox",{name:"Search memory",exact:true}).fill("CHANGED_NOTEBOOK_CANARY");
  await clickAction(page,"Search","list",appSettings);
  // 1.0.28: plain memories come first; words from a notebook are one press away, and the page offers that press.
  await expect(appSettings.getByText("No memories match these filters.",{exact:true})).toBeVisible();
  await clickAction(page,"Search everything","list",appSettings);
  await expect(appSettings.getByText("CHANGED_NOTEBOOK_CANARY").first()).toBeVisible();
  await clickAction(page,"Find existing notebooks","import-inventory");
  const tracked=page.getByRole("group",{name:"Tracked notebook: Memory browser fixture · MEMORY.md",exact:true});
  await expect(tracked).toBeVisible();
  await tracked.scrollIntoViewIfNeeded();
  await page.screenshot({path:info.outputPath("tracked-notebook.png")});
  await tracked.getByRole("button",{name:"Stop tracking",exact:true}).click();
  await expect(tracked).toHaveCount(0);
  await fitsViewport(page);
});

test("paged bot memory handles 3000 records in both skins without accumulating cards", async ({page}, info) => {
  await page.addInitScript(()=>localStorage.setItem("murage-flux-invite-dismissed","1"));
  database.exec("BEGIN IMMEDIATE");
  for(let n=0;n<3000;n++){database.prepare("INSERT INTO memory_records(id,version,scope_id,kind,text,assertion,state,owner_pinned,valid_from,created_at) VALUES(?,1,?,'fact',?,'owner-statement','active',?,?,?)")
    .run(`paged-${String(n).padStart(4,"0")}`,botScope,`PAGEDMEMORY: useful note ${n}`,n===2999?1:0,Date.UTC(2026,8,1)+n,Date.UTC(2026,8,1)+n);database.prepare("INSERT INTO memory_projection_receipts VALUES(?,1,0,'pending','pending',NULL)").run(`paged-${String(n).padStart(4,"0")}`);}
  seed("paged-candidate",botScope,"PAGEDMEMORY: proposed detail",bot.threadId);
  database.exec("UPDATE memory_meta SET data_revision=data_revision+1; COMMIT");
  await page.addInitScript(()=>{localStorage.setItem("murage-email-gate","skipped");localStorage.setItem("help.seen.chat.level-chip","1");localStorage.setItem("murage.settings.mode","advanced");});
  await page.goto(origin);
  const invitation=page.getByRole("complementary",{name:"Let your bots pick the right model",exact:true});
  if(await invitation.count())await invitation.getByRole("button",{name:"Not now",exact:true}).last().click();
  const sidebar=await openSidebar(page);
  await sidebar.getByText("Memory browser fixture",{exact:true}).click();
  await chooseFromHeaderMenu(page,"Memory");
  const panel=page.getByTestId("memory-panel");
  await expect(panel).toBeVisible();
  const choose=async(name:string)=>{
    await panel.getByTestId("memory-filter").click();
    await panel.getByRole("menuitemradio",{name,exact:true}).click();
  };
  await panel.getByRole("searchbox",{name:"Search what Memory browser fixture knows",exact:true}).fill("PAGEDMEMORY");
  await choose("Recent");
  const rows=panel.locator("[data-memory-row]");
  await expect(rows).toHaveCount(50);
  await expect(rows.first()).toHaveAttribute("data-memory-row","paged-2999:1");
  await panel.getByRole("button",{name:"Next page",exact:true}).click();
  await expect(panel.getByText("Page 2",{exact:true})).toBeVisible();
  await expect(rows).toHaveCount(50);
  await expect(rows.first()).toHaveAttribute("data-memory-row","paged-2949:1");
  await panel.getByRole("button",{name:"Previous page",exact:true}).click();
  await expect(rows.first()).toHaveAttribute("data-memory-row","paged-2999:1");
  await choose("Important");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toHaveAttribute("data-memory-row","paged-2999:1");
  await choose("Waiting for you");
  await expect(rows).toHaveCount(1);
  await expect(rows.first()).toHaveAttribute("data-memory-row","paged-candidate:1");
  for(const skin of ["light","dark"]){
    await page.evaluate(skin=>{document.documentElement.dataset.skin=skin;},skin);
    await panel.scrollIntoViewIfNeeded();
    expect(await panel.evaluate(element=>element.scrollWidth<=element.clientWidth)).toBe(true);
    await page.screenshot({path:info.outputPath(`paged-memory-${skin}-${info.project.name}.png`)});
  }
});
