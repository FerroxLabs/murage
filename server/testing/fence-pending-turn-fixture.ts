// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// The isolated server and the helpers that both pending-fence files use (fence-pending-turn-api and fence-pending-turn-routes-api).
// Every server is control-murage's isolated fake-engine fixture. Hooks only
// observe production boundaries or inject deterministic pre-write refusals.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeAll, beforeEach, expect } from "vitest";
import { readBotRecords } from "../bot-turn-state.ts";
import { launchVerificationServer, type VerificationServer } from "../../scripts/control-murage.ts";
// The real background-admission producer requires its native meter in every fixture child.
import { prepareMemoryMeterFixture } from "../memory/testing/native-meter-fixture.ts";

export let fixture: VerificationServer, headers: Record<string, string>;
export let currentRoute: string | undefined;
export const api = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`${fixture.info.url}${path}`, { method, headers: { ...headers, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) });
  expect(r.ok, `${method} ${path}: ${r.status}`).toBe(true); return r.json() as Promise<any>;
};
export const login = async () => { const proof = await (await fetch(`${fixture.info.url}/api/desktop-secret`)).json() as any; headers = { "x-murage-surface": "desktop", "x-murage-surface-secret": proof.secret }; };
export const rows = (file: string) => existsSync(join(fixture.info.dataDir, file)) ? readFileSync(join(fixture.info.dataDir, file), "utf8").trim().split("\n").filter(Boolean).map(l => JSON.parse(l)) : [];
export const messages = async (thread: string) => (await api("GET", `/api/threads/${thread}/messages?limit=200`)).messages as any[];
export const scenario = (thread: string, input: object) => writeFileSync(join(fixture.info.dataDir, `fence-${thread}.json`), JSON.stringify(input));
export const importUrl = (file: string) => JSON.stringify(pathToFileURL(join(process.cwd(), file)).href);
/** Cases whose pending check never settles in the fixture (its backlog is parked): the owner's turn continues at the wait's deadline (MAIN
 * ruling C1 + MAIN Q2: the exact wait does no foreground work, so only the deadline ends it). They run with a 200 ms bound instead of
 * the shipped 65 s; the bound changes how long the case takes, not what it asserts. */
/** cause 25 (TRIAGE-GROK-SPEED-1122): GROKFENCE cases keep the shipped 65 s bound but run the pending wait on a fake clock: each poll sleep
 * advances the clock by its own length and yields at once, so a wait to the deadline logs ms=65000 in seconds of real time. The logged
 * fake ms is how long the turn waited for its check before its engine was spawned. */
export const FORGOTTEN_FIXTURE_LINE = "Previous fixture message";
/** ASTRA r3 BLOCK (lineage-write.ts REDACTION_MIN_CHARS): a forgotten source shorter than the substring floor, such as a short code (non-hex letters: no id or clock can hold it). */
export const SHORT_FORGOTTEN_FIXTURE_LINE = "Q7ZX4K";
export const memnoteLine = (name: string) => name.includes("USERBUG-SEALED-MEMNOTE-SHORT") ? SHORT_FORGOTTEN_FIXTURE_LINE : FORGOTTEN_FIXTURE_LINE;
/** ASTRA r4 pass 3 BLOCK (lineage-write.ts:495): the short code inside Chinese text, with no space on either side, as a reply carries it. */
export const memnoteSaid = (name: string) => name.includes("-CJK") ? `您的验证码是${memnoteLine(name)}。` : memnoteLine(name);
export const memnoteSplit = (name: string) => memnoteLine(name).length > 8 ? 9 : 3;
export const KEPT_FIXTURE_ANSWER = "The fixture reply is ready.";
export const HELD_FIXTURE_LEAD = "Noted.";
export const fakeFenceClock = (name: string) => name.startsWith("GROKFENCE");
export const shortPendingWait = (name: string) => /owner continues after pending prefix deadline|R10 direct owner turn with|B4 R11 room with|B4 M8 retained|native replay accounts for fallback transcript|R11 a room without its rendered view|Q1 kept for outside input|T3 /.test(name);
/** Starts one fresh isolated server before every case and closes it after. Call it first in the describe block of a fence file. */
export function fencePendingTurnHooks(): void {
  beforeAll(() => prepareMemoryMeterFixture(process.env.HOME!));
  beforeEach(async ({ task }) => {
    // This tool path never uses the deleted recall-view pace or observers.
    const memnote = task.name.includes("USERBUG-SEALED-MEMNOTE");
    const route = task.name.match(/\['?(claudeAgent|codex|customAcp|fuigoAgent|grokAgent)'?\]/)?.[1];
    currentRoute = route;
    fixture = await launchVerificationServer(process.env, undefined, { instrumentationSource: `
      const fs=await import('node:fs'),path=await import('node:path'); const {createHash}=await import('node:crypto');
      const root=process.env.MURAGE_DATA_DIR;
      const route=${JSON.stringify(route ?? "")};
      if(route)await import(${importUrl("server/testing/fake-engine-unwrapped-preload.mjs")});
      if(route==='claudeAgent')await import(${importUrl("server/testing/claude-retained-session-preload.mjs")});
      const log=(name,row)=>fs.appendFileSync(path.join(root,name),JSON.stringify(row)+'\\n');
      const {registerHooks}=await import('node:module');
      const sqlWork=new Map(),sqlStacks=new Map();globalThis.__fenceSql=(sql,stack)=>{sqlWork.set(sql,(sqlWork.get(sql)??0)+1);const key=String(stack).split(String.fromCharCode(10)).slice(2).join(String.fromCharCode(10));sqlStacks.set(key,(sqlStacks.get(key)??0)+1);};
      registerHooks({load(url,context,next){
        if(url.endsWith('/memory/consolidate.ts')){
          const source=fs.readFileSync(new URL(url),'utf8');
          const anchor='return heldStep("memory.checkpoint", () => refreshMemoryCheckpointUnheld(completedJobId,options.maxPayloadBytes));';
          if(source.split(anchor).length!==2)throw new Error('missing checkpoint observer anchor');
          return {format:'module-typescript',shortCircuit:true,source:source.replace(anchor,'const result = globalThis.__fenceHoldCheckpoint?.() ? {status:"deferred",reason:"fixture-hold"} : heldStep("memory.checkpoint", () => refreshMemoryCheckpointUnheld(completedJobId,options.maxPayloadBytes)); globalThis.__fenceCheckpoint?.(result,completedJobId); return result;')};
        }
        if(url.endsWith('/memory/recall-view.ts')){
          // R11 held (q1026-fencesuite r5): the authority epoch read is the one remaining "not ready yet" source of a turn's recall admission
          // (policy.ts memoryAccess -> currentScopeSet); while the hold file exists it answers with its own typed refusal, as an unreadable row does.
          const source=fs.readFileSync(new URL(url),'utf8'),anchor='export function recallAuthorityEpoch(db: DatabaseSync): number {';
          if(source.split(anchor).length!==2)throw new Error('missing recall authority epoch anchor');
          return {format:'module-typescript',shortCircuit:true,source:source.replace(anchor,anchor+" if(globalThis.__fenceHoldRecall?.())throw new RecallPreparationPending();")};
        }
        if(url.endsWith('/memory/deny-read.ts')) {
          let source=fs.readFileSync(new URL(url),'utf8');
          const meter='meter.statements++; meter.sql.add(sql);';
          const begin=source.indexOf('export function refsLookup(');
          const signature='): LineageVerdict {';
          const body=source.indexOf(signature,begin);
          if(source.split(meter).length!==2||begin<0||body<0)throw new Error('missing deny reader observer anchor');
          const at=body+signature.length;
          source=source.slice(0,at)+' if(globalThis.__dropContext?.(refs))return {state:"checking",reason:"lookup-error"};'+source.slice(at);
          source=source.replace(meter,meter+' globalThis.__fenceSql?.(sql,new Error().stack);');
          return {format:'module-typescript',shortCircuit:true,source};
        }
        if(!${JSON.stringify(memnote)} && url.endsWith('/memory/recall-view.ts')){
          // Park only the background upkeep once the graph is frozen. A
          // turn's own maintenance request (requestRecallViewMaintenance) stays real.
          // memv2 lane A: the upkeep is no longer a 50 ms timer. The views are kept current by the applier and the reclaimer by the
          // upkeep look, both run by a wake (server/memory/wake.ts). "Parked" must mean the same as before, no background view upkeep
          // at all, so both runs are parked by the same flag; a parked run arms nothing and the next wake asks again.
          const source=fs.readFileSync(new URL(url),'utf8'),anchor='function runRecallUpkeep(): void {'+String.fromCharCode(10)+'  if(!applierOn)return;';
          const applier='function runRecallApplier(_context?: unknown,force=false): void {'+String.fromCharCode(10)+'  if(!applierOn)return;';
          // 1.0.25 del-recallview (bd84cb51eb) deleted the view build, applier and upkeep: with neither run there is no background view
          // upkeep to park, so the module loads unchanged. Exactly one of the two still present is a moved anchor, and still throws.
          if(!source.includes('function runRecallUpkeep(')&&!source.includes('function runRecallApplier('))return next(url,context);
          if(source.split(anchor).length!==2)throw new Error('missing recall upkeep anchor');
          if(source.split(applier).length!==2)throw new Error('missing recall applier anchor');
          return {format:'module-typescript',shortCircuit:true,source:source.replace(applier,applier+' if(globalThis.__fenceParkRecallUpkeep)return;').replace(anchor,anchor+' if(globalThis.__fenceParkRecallUpkeep)return; globalThis.__fenceUpkeepTick?.();')};
        }
        if(url.endsWith('/memory/fence-pending.ts') && ${JSON.stringify(shortPendingWait(task.name))}){
          // Both waits (settleRefusedFence and MAIN Q2's awaitExactPendingCheck, the one index.ts binds) take the short bound.
          const source=fs.readFileSync(new URL(url),'utf8'),anchor='maxMs = PENDING_FENCE_WAIT_MS';
          if(source.split(anchor).length!==3)throw new Error('missing pending wait anchors');
          return {format:'module-typescript',shortCircuit:true,source:source.replaceAll(anchor,'maxMs = 200')};
        }
        if(url.endsWith('/memory/fence-pending.ts') && ${JSON.stringify(fakeFenceClock(task.name))}){
          const source=fs.readFileSync(new URL(url),'utf8');
          // memv2 V14 (MAIN-PICK memv2-I 70af151c66): the wait no longer polls on setTimeout(resolve); the clock it measures is performance.now()
          if(source.split('performance.now()').length<3)throw new Error('missing pending wait clock anchors');
          return {format:'module-typescript',shortCircuit:true,source:'const fakeFenceClock={now:0};const performance={now:()=>fakeFenceClock.now};const setTimeout=(fn,ms)=>{fakeFenceClock.now+=ms;return globalThis.setImmediate(fn);};\\n'+source};
        }
        if(url.endsWith('/memory/revoke-marker.ts') && ${JSON.stringify(task.name.includes('FORGETRACE'))}){
          // FORGETRACE: every marker step (runner, background drain, inline closes) idles while the runner is parked, so a forget committed
          // then stays pending through the owner's next turn however the server would walk it; unparked, it walks for real.
          const source=fs.readFileSync(new URL(url),'utf8'),anchor='function detailedSlice(db: DatabaseSync, rows: number, ms: number, late: LateBuild | null, maxChanges: number, opts: MarkerSliceOptions, prune: boolean): MarkerSliceOutcome {';
          if(source.split(anchor).length!==2)throw new Error('missing marker slice anchor');
          return {format:'module-typescript',shortCircuit:true,source:source.replace(anchor,anchor+" if(globalThis.__fenceParkMarker)return {outcome:'idle'};")};
        }
        if(url.endsWith('/memory/forget.ts')){
          // W-CATCHUP-REWAKE-1025 (passive): the owner Forget's own wake of the runner, noted like the two sites in index.ts (arguments passed on unchanged)
          const source=fs.readFileSync(new URL(url),'utf8'),anchor='if(pending)wakeMemoryRevocation(';
          if(source.split(anchor).length!==2)throw new Error('missing forget wake anchor');
          return {format:'module-typescript',shortCircuit:true,source:source.replace(anchor,'if(pending)((...args)=>{globalThis.__catchupSeen?.({kind:"site",site:"forget"});wakeMemoryRevocation(...args);globalThis.__catchupSeen?.({kind:"after",site:"forget",state:globalThis.__catchupState?.()});})(')};
        }
        if(url.endsWith('/memory/memory-revocation.ts')){
          let source=fs.readFileSync(new URL(url),'utf8');
          for(const name of ['settleRevokesForTurn','drainRevokeMarkerBounded']){
            const at=source.indexOf('export '+(name==='settleRevokesForTurn'?'async ':'')+'function '+name+'(');
            const brace=source.indexOf(' {',source.indexOf('):',at));
            if(at<0||brace<0)throw new Error('missing spy anchor '+name);
            source=source.slice(0,brace+2)+'globalThis.__fenceQueueCall?.('+JSON.stringify(name)+');'+source.slice(brace+2);
          }
          // Park the runner only after a scenario seeds its artificial backlog.
          // Configuration revokes and ordinary checkpoint refresh stay real.
          source=source.replace('export function wakeMemoryRevocation(getDb: () => DatabaseSync, next?: RevocationRunnerOptions, resume = next !== undefined): void {','export function wakeMemoryRevocation(getDb: () => DatabaseSync, next?: RevocationRunnerOptions, resume = next !== undefined): void { if(globalThis.__fenceParkRevocation)return;');
          // W-CATCHUP-REWAKE-1025 (passive): the catchup option each wake of the runner passes, and a read of the catch-up's own state
          // ("none" on a build that has no catch-up)
          source=source.replace(' if(globalThis.__fenceParkRevocation)return;',' globalThis.__catchupSeen?.({kind:"wake",arms:Boolean(next&&next.catchup)}); if(globalThis.__fenceParkRevocation)return;');
          source+=String.fromCharCode(10)+'globalThis.__catchupState=()=>{try{return String(catchup);}catch{return "none";}};';
          // W-CATCHUP-REWAKE-1025: in this row EVERY revoke is left to the runner (the Forget's and both starts' alike: 0, the budget's own "inline off" value, also turns off revoke-commit.ts's inline closes and shrinks its bounded record scans); the arm logic is untouched.
          // Production: a revoke larger than the 8 ms inline budget. NOT covered here: a small Forget on a fast box, which finishes inside the budget and never wakes the runner.
          if(${JSON.stringify(task.name.includes('W-CATCHUP-REWAKE-1025'))}){
            const inline='export const INLINE_REVOCATION = { rows: 256, ms: 8 };';
            if(source.split(inline).length!==2)throw new Error('missing inline budget anchor');
            source=source.replace(inline,'export const INLINE_REVOCATION = { rows: 256, ms: 0 };');
          }
          // FORGETRACE: the bounded drain (upgrade/background steps) is parked with the runner
          // (FORGETRACE tasks only: the backlog scenarios set __fenceParkRevocation too and keep the real bounded drain)
          if(${JSON.stringify(task.name.includes('FORGETRACE'))})source=source.replace('export function drainRevokeMarkerBounded(db: DatabaseSync, budget: { rows: number; ms: number } = SEND_FENCE_DRAIN, options: { background?: boolean } = {}): boolean {','export function drainRevokeMarkerBounded(db: DatabaseSync, budget: { rows: number; ms: number } = SEND_FENCE_DRAIN, options: { background?: boolean } = {}): boolean { if(globalThis.__fenceParkRevocation)return false;');
          return {format:'module-typescript',shortCircuit:true,source};
        }
        if(url.endsWith('/testing/fake-late-terminal-driver.ts'))return {format:'module-typescript',shortCircuit:true,source:fs.readFileSync(new URL(url),'utf8').replaceAll('text: "Hello from late"', "text: 'REVOKED_SENTINEL-' + turn.threadId").replaceAll('{ prompt: true, turnId', '{ prompt: true, payload: {text:turn.text,transcript:turn.transcript,system:turn.system,memoryContext:turn.memoryContext,images:turn.images}, turnId').replace('fencedSubmit(turn, () => {}, turn.text);', 'fencedSubmit(turn, () => { if(dump)appendFileSync(dump,JSON.stringify({prompt:true,payload:{text:turn.text,transcript:turn.transcript,system:turn.system,memoryContext:turn.memoryContext,images:turn.images},turnId,threadId:turn.threadId})+String.fromCharCode(10)); }, turn.text);').replaceAll('emit({ type: "item.completed", itemType: "assistant_text"', 'emit({ ...(turn.onEngineWrite?.(), {}), type: "item.completed", itemType: "assistant_text"')};
        if(url.endsWith('/server/turn-context.ts'))return {format:'module-typescript',shortCircuit:true,source:fs.readFileSync(new URL(url),'utf8').replace('  return driverKind === "museCode" || TRANSCRIPT_REPLAY_DRIVER_KINDS.includes(driverKind);','  return globalThis.__fenceNativeReplay?.() || driverKind === "museCode" || TRANSCRIPT_REPLAY_DRIVER_KINDS.includes(driverKind);')};
        if(url.endsWith('/server/working-context.ts'))return {format:'module-typescript',shortCircuit:true,source:fs.readFileSync(new URL(url),'utf8').replace('  let quoted: WorkingContextQuote[] = [];', '  input = globalThis.__fenceWorking?.(input) ?? input; let quoted: WorkingContextQuote[] = [];').replace('  return { text, quoted: text ? quoted : [], part:', '  const fixtureContext=globalThis.__fenceContext?.(input); if(fixtureContext)return fixtureContext; return { text, quoted: text ? quoted : [], part:')};
        if(url.endsWith('/server/ledger-refusal.ts')){
          // Passive: every "not launched" close of a refused lease (REVIEW H1 negative witness).
          const source=fs.readFileSync(new URL(url),'utf8'),anchor='    admissionNotLaunched(notice?: NativeTurnNoticeCode): void {';
          if(source.split(anchor).length!==2)throw new Error('missing not-launched observer anchor');
          return {format:'module-typescript',shortCircuit:true,source:source.replace(anchor,anchor+' globalThis.__fenceNotLaunched?.();')};
        }
        if(!url.endsWith('/server/index.ts'))return next(url,context);
        let source=fs.readFileSync(new URL(url),'utf8');
        // W-CATCHUP-REWAKE-1025 (passive): the two turn-driven re-wakes of the revocation runner. Each site's own wake call goes through
        // a wrapper that passes its arguments on unchanged and notes the site before the call and the catch-up's state after it; the
        // runner's own row for that call (above) lands between the two.
        { const head='function schedulePendingFenceCheck(cancelled: () => boolean): void {', fence='if (!cancelled()) wakeMemoryRevocation(database', reply='  wakeMemoryRevocation(() => database()';
          if(source.split(head).length!==2||source.split(fence).length!==2||source.split(reply).length!==2)throw new Error('missing re-wake site anchors');
          source=source.replace(head,'const __siteWake=site=>(...args)=>{globalThis.__catchupSeen?.({kind:"site",site});wakeMemoryRevocation(...args);globalThis.__catchupSeen?.({kind:"after",site,state:globalThis.__catchupState?.()});}; '+head).replace(fence,'if (!cancelled()) __siteWake("fence")(database').replace(reply,'  __siteWake("reply")(() => database()'); }
        source=source.replace('  const trace = beginTurnTrace(threadId);', '  if(globalThis.__seedFullFixtureHistory?.(threadId)){for(let i=0;i<60;i++)store.appendMessage(threadId,{id:"wm-history-"+i,role:"user",kind:"text",text:"Seeded exchange "+String(i).padStart(2,"0")});} const fixtureQuoted=globalThis.__seedQuotingLine?.(threadId); if(fixtureQuoted)store.appendMessage(threadId,{id:"wm-quoting",role:"user",kind:"text",text:"Fixture quoting line",replyToId:fixtureQuoted}); const fixtureTier=globalThis.__routeTier?.(threadId),historyId=globalThis.__seedRouteHistory?.(threadId); if(historyId)store.appendMessage(threadId,{id:historyId,role:"user",kind:"text",text:"EARLIER_CONVERSATION_LINE"}); if(fixtureTier){const fixtureMessage=store.appendMessage(threadId,{role:"user",kind:"text",text});opts={...opts,memoryRedispatch:fixtureTier,userMessage:fixtureMessage};} if(globalThis.__seedVisible?.(threadId)){store.appendMessage(threadId,{id:"ctx-visible",role:"bot",kind:"text",text:"VISIBLE_CONVERSATION_LINE",at:Date.now(),from:{botId,name:"fixture",color:"blue"}});} if(globalThis.__seedPrivate?.(threadId)){store.appendMessage(threadId,{id:"ctx-withheld",role:"bot",kind:"text",text:"WITHHELD_CONVERSATION_LINE",at:Date.now(),withheldFromBots:"forgotten",from:{botId,name:"fixture",color:"blue"}});} const trace = beginTurnTrace(threadId);');
        // 1.0.25 del-recallview (bd84cb51eb) deleted the recall view and the turn's wait for it: with no wait there is no 'view-behind' to log
        { const wait='    if (!projection || Number(projection.watermark) >= Number(projection.latest)) {'; if(!${JSON.stringify(memnote)}&&source.includes('projection.watermark')){ if(source.split(wait).length!==2)throw new Error('missing bundle wait observer anchor'); source=source.replace(wait,'    globalThis.__fenceBundleWait?.(projection,remaining);'+wait); } }
        { // A routine run handed to startTurn as webhook-triggered (outside input) when its scenario says so; a real webhook needs the ingress stack.
          const hand='startTurn(botId, prompt, { threadId, runOn, automationSource: triggerSource, onDispatchError'; if(source.split(hand).length!==2)throw new Error('missing routine hand-off anchor');
          source=source.replace(hand,'startTurn(botId, prompt, { threadId, runOn, automationSource: globalThis.__outsideTrigger?.(threadId) ? "webhook" : triggerSource, onDispatchError'); }
        { // T3: a revoke window that never settles (the live start-up storm) appears just before the direct turn's continuation check.
          const early='    let earlyContinuityKey: string | undefined;'; if(source.split(early).length!==2)throw new Error('missing continuation check anchor');
          source=source.replace(early,'    const stormSettlement=globalThis.__fenceSettle?.(threadId); if(stormSettlement)await stormSettlement; globalThis.__fenceStorm?.(threadId);'+early); }
        { // T3 guard: a direct turn on the bot's own thread handed in as webhook-triggered (outside input), when its scenario says so.
          const entry='  const threadId = opts?.threadId ?? defaultThreadId(profile);'; if(source.split(entry).length!==2)throw new Error('missing turn entry anchor');
          source=source.replace(entry,entry+' if(globalThis.__outsideDirect?.(threadId))opts={...opts,automationSource:"webhook"};'); }
        { const judge='      let lastResortReplay = false;\\n'; if(source.split(judge).length!==2)throw new Error('missing last-resort judge anchor'); source=source.replace(judge,'      await globalThis.__fenceHoldJudge?.(threadId, memoryLastResort);\\n'+judge); }
        { // IMGREAD: a room turn whose words nobody proved were the owner's (as an unproven origin is), when its scenario says so.
          const audience='  const roomOwnerAudience = roomSender !== "" && !inheritedNotOwner && turnAudienceIsOwner(threadId, { origin: answeredOrigin })'; if(source.split(audience).length!==2)throw new Error('missing room audience anchor');
          source=source.replace(audience,'  const roomOwnerAudience = !globalThis.__roomUnproven?.(threadId) && roomSender !== "" && !inheritedNotOwner && turnAudienceIsOwner(threadId, { origin: answeredOrigin })'); }
        { // cause 25: the field Grok thread holds no resume cursor (so nothing can be kept), when its scenario says so.
          const cursor='  let resumeCursor = resume ? task.resumeCursors[instanceId] : undefined;'; if(source.split(cursor).length!==2)throw new Error('missing resume cursor anchor');
          source=source.replace(cursor,'  let resumeCursor = resume && !globalThis.__noResume?.(threadId) ? task.resumeCursors[instanceId] : undefined;'); }
        source=source.replace('const memoryLastResort = (opts?.memoryRedispatch', 'const memoryLastResort = globalThis.__routeTier?.(threadId)===2 || (opts?.memoryRedispatch');
        source=source.replace('if (rootsApply && isMessageOnlyDispatch(lineage)) return;', 'if (rootsApply && isMessageOnlyDispatch(lineage) && !globalThis.__legacyCursor?.(event.threadId)) return;');
        source=source.replace('recordDefaultLearningConnection(database(),memoryExtractorInstanceId(),Boolean(fluxKey()));','globalThis.__pauseFenceMemory=()=>memoryWorker.stop(); globalThis.__resumeFenceMemory=()=>memoryWorker.start(); recordDefaultLearningConnection(database(),memoryExtractorInstanceId(),Boolean(fluxKey()));');
        // 1.0.24 q1024-forgetracerace (FRICTION F20): the notice write and release layer is deleted (no "persist"/"append" site, no
        // before-note/after-note crash site); boot still reads and scans the files an older build left, and those two sites fault.
        { const read='const notice = JSON.parse(readFileSync(file, "utf8"))'; if(source.split(read).length!==2)throw new Error('missing notice read anchor'); source=source.replace(read,'globalThis.__noticeFail?.("read"); '+read); const tipAppend='else store.appendMessage(notice.threadId, murageLine({ role: "bot", kind: "activity", ...turnId,', baseAppend='  const previous = store.messageById(notice.threadId, notice.id);', append=source.includes(tipAppend)?tipAppend:baseAppend; if(source.split(append).length!==2)throw new Error('missing notice append anchor'); source=source.replace(append,append===tipAppend?'else globalThis.__noticeFail?.("append"), store.appendMessage(notice.threadId, murageLine({ role: "bot", kind: "activity", ...turnId,':'  globalThis.__noticeFail?.("append"); '+baseAppend); }
        source=source.replace('fenceNoticeCursor = opendirSync(fenceNoticeDirectory);','globalThis.__noticeFail?.("scan"); fenceNoticeCursor = opendirSync(fenceNoticeDirectory);');
        source=source.replace('      let sessionLastLsn: number | null = null;','      if(globalThis.__retainedOnly?.(threadId))transcript=[]; let sessionLastLsn: number | null = null;');
        source=source.replace('        prompt: directPrompt,','        prompt: (globalThis.__finalLineage?.(threadId, turnLineage, turnOutputRoots.get(threadId)), directPrompt),');
        source=source.replace('        prompt: roomPrompt,','        prompt: (globalThis.__finalLineage?.(threadId, roomTurnLineage, turnOutputRoots.get(threadId)), roomPrompt),');
        source=source.replaceAll('text: turnPrompt','text: turnPrompt + '+JSON.stringify(String.fromCharCode(10)+'EXPANDED_SECRET_SENTINEL')).replaceAll('text:turnPrompt','text:turnPrompt + '+JSON.stringify(String.fromCharCode(10)+'EXPANDED_SECRET_SENTINEL'));
        source=source.replace('function commitFenceReset(botId: string, threadId: string, instanceId: string, cursor: unknown, incarnation: number | undefined): void {', 'function commitFenceReset(botId: string, threadId: string, instanceId: string, cursor: unknown, incarnation: number | undefined): void { globalThis.__fenceCrash?.(threadId,"before-reset");');
        source=source.replace('      let selectiveDropped = false;', '      if(globalThis.__fenceMemoryMount?.(threadId,integrations))threadRecallOn=true; let selectiveDropped = false;');
        source=source.replace('      let roomSelectiveDropped = false;', '      globalThis.__fenceMemoryMount?.(threadId,integrations); let roomSelectiveDropped = false;');
        source=source.replace('      let roomShownRefs: LineageRef[] = [];','      if(globalThis.__fenceMissingView?.(threadId))roomRenderedView=undefined; let roomShownRefs: LineageRef[] = [];');
        source=source.replace('      const roomRawHumanText =','      globalThis.__fenceBuilt?.(threadId, roomPrompt.parts.flatMap(part=>part.lineageOf)); const roomRawHumanText =');
        source=source.replace('      const rawHumanText =', '      globalThis.__fenceBuilt?.(threadId, directPrompt.parts.flatMap(part=>part.lineageOf)); const rawHumanText =');
        for(const name of ['Direct','Room']){
          const validate=source.includes('submissionBoundary.beforeSubmit(validate'+name+'Write)')?'validate'+name+'Write':'validate'+name+'Submission';
          const anchor='submissionBoundary.beforeSubmit('+validate+')';
          if(source.split(anchor).length!==2)throw new Error('missing submission anchor '+validate);
          // cause 25 setupRefuse: after the real validator passes, the never-settling window lands and the production send fence reads the
          // turn's own built prompt (direct only), inside the same boundary, so its refusal is the boundary's own (rebuildable, unwritten).
          source=source.replace(anchor,'submissionBoundary.beforeSubmit(() => { globalThis.__fenceRefuse?.(threadId); '+validate+'(); '+(name==='Direct'?'globalThis.__fenceSetupRefuse?.(threadId,directPrompt); ':'')+'})');
        }
        return {format:'module-typescript',shortCircuit:true,source};
      }});
      globalThis.__fenceHoldRecall=()=>fs.existsSync(path.join(root,'fence-hold-recall'));
      globalThis.__fenceQueueCall=name=>log('queue-calls',{name});
      globalThis.__catchupSeen=row=>log('catchup-seen',row);
      globalThis.__fenceNotLaunched=()=>log('not-launched',{});
      const configFor=thread=>{const file=path.join(root,'fence-'+thread+'.json');return fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{}};
      globalThis.__noticeFail=site=>{
        const file=path.join(root,'notice-faults');if(!fs.existsSync(file))return;
        const cfg=JSON.parse(fs.readFileSync(file,'utf8'));if(cfg.site!==site||cfg.left<=0)return;
        cfg.left--;fs.writeFileSync(file,JSON.stringify(cfg));log('notice-fault-attempts',{site});throw new Error('PRIVATE_NOTICE_FAILURE_SENTINEL');
      };
      globalThis.__dropContext=refs=>refs.some(ref=>ref.kind==='line'&&ref.threadId==='OMITTED_THREAD_ID_SENTINEL')&&fs.readdirSync(root).some(name=>name.startsWith('fence-')&&name.endsWith('.json')&&JSON.parse(fs.readFileSync(path.join(root,name),'utf8')).dropContext&&JSON.parse(fs.readFileSync(path.join(root,name),'utf8')).attempt>0);
      globalThis.__retainedOnly=thread=>configFor(thread).retainedOnly&&!(configFor(thread).attempt??0);
      globalThis.__outsideTrigger=thread=>configFor(thread).outsideTrigger===true;
      globalThis.__noResume=thread=>configFor(thread).noResume===true;
      globalThis.__outsideDirect=thread=>configFor(thread).outsideDirect===true;
      globalThis.__roomUnproven=thread=>configFor(thread).roomUnproven===true;
      // T3 storm: a bulk revoke seed still waiting for background admission (it cannot be walked, so no hurry settles it) holds a
      // pending window over the whole thread. settledDeny also marks the retained session itself denied (a settled revoke).
      globalThis.__fenceStorm=thread=>{
        const file=path.join(root,'fence-'+thread+'.json'),cfg=configFor(thread);if(!cfg.storm||cfg.stormed)return;
        cfg.stormed=true;fs.writeFileSync(file,JSON.stringify(cfg));
        const db=database();db.exec('BEGIN IMMEDIATE');
        try{
          const id=openBulkRevoke(db,'fixture-storm',false);
          const since=cfg.stormSince ? db.prepare('SELECT l.lsn FROM memory_line_lineage l JOIN memory_thread_no t ON t.no=l.thread_no WHERE t.thread_id=? AND l.message_id=?').get(thread,cfg.stormSince).lsn : 1;
          db.prepare('INSERT INTO memory_deny_pending(thread_id,since_lsn,revoke_id) VALUES(?,?,?)').run(thread,since,id);
          const key=db.prepare('SELECT * FROM memory_session_lineage WHERE thread_id=? ORDER BY last_lsn DESC LIMIT 1').get(thread);
          if(cfg.settledDeny)db.prepare('INSERT INTO memory_deny_session(thread_id,driver_instance,native_session,revoke_id) VALUES(?,?,?,999998)').run(key.thread_id,key.driver_instance,key.native_session);
          db.exec('COMMIT');
          log('storm',{thread,session:Boolean(key)});
        }catch(error){db.exec('ROLLBACK');throw error;}
        db.prepare("UPDATE memory_lineage_lsn_meta SET value=value+1 WHERE key='deny_generation'").run();
      };
      // Seeded once per thread: a refused turn's rebuilds enter startTurn again and must find the same history.
      const seeded=(thread,id)=>!!database().prepare('SELECT 1 FROM messages WHERE thread_id=? AND id=?').get(thread,id);
      globalThis.__seedFullFixtureHistory=thread=>configFor(thread).fullFixtureHistory===true&&!seeded(thread,'wm-history-0');
      globalThis.__seedQuotingLine=thread=>seeded(thread,'wm-quoting')?undefined:configFor(thread).seedQuoting;
      // WM-Q1/WM-Q2: every build reports whether the production gate (takeLastResort) made it the last resort; observed, never set.
      // WM-Q2: the last resort waits after render and before it judges its recent window.
      globalThis.__fenceHoldJudge=async (thread,lastResort)=>{log('judge-entry',{thread,lastResort});if(!configFor(thread).holdBeforeJudge||!lastResort)return;log('held-before-judge',{thread});const gate=path.join(root,'judge-'+thread);while(!fs.existsSync(gate))await new Promise(resolve=>setTimeout(resolve,50));};
      globalThis.__fenceSettle=thread=>{
        if(!configFor(thread).settleStorm)return;
        const db=database();
        const hold=db.prepare("SELECT p.revoke_id FROM memory_deny_pending p JOIN memory_revoke_jobs j USING(revoke_id) WHERE p.thread_id=? AND j.kind='bulk' AND j.state='seeding'").get(thread);
        if(!hold)throw new Error('fixture has no pending bulk check to settle');
        activateBulkRevoke(db,Number(hold.revoke_id));
        return settleRevokesForTurn(db,3000).then(()=>log('settled-storm',{thread,held:!!db.prepare('SELECT 1 FROM memory_deny_pending WHERE thread_id=? AND revoke_id=?').get(thread,hold.revoke_id)}));
      };
      // USERBUG-SEALED-W1: the same never-settling window, opened MID-TURN (after the owner's prompt was written, so the turn already holds
      // its context) when the test drops the storm-late-flag file naming the thread (logged once to storm-late).
      const lateStorm=setInterval(()=>{
        const flag=path.join(root,'storm-late-flag');if(!fs.existsSync(flag))return;
        const thread=fs.readFileSync(flag,'utf8').trim();fs.rmSync(flag);
        const db=database();db.exec('BEGIN IMMEDIATE');
        try{const id=openBulkRevoke(db,'fixture-storm',false);db.prepare('INSERT INTO memory_deny_pending(thread_id,since_lsn,revoke_id) VALUES(?,1,?)').run(thread,id);db.exec('COMMIT');}
        catch(error){db.exec('ROLLBACK');throw error;}
        db.prepare("UPDATE memory_lineage_lsn_meta SET value=value+1 WHERE key='deny_generation'").run();
        log('storm-late',{thread});
      },50);lateStorm.unref();
      globalThis.__finalLineage=(thread,turn,running)=>log('final-lineage',{thread,parents:turn.parents,roots:[...(running?.roots.roots??[])],sources:running?.sources});
      globalThis.__fenceNativeReplay=()=>fs.existsSync(path.join(root,'native-replay'));
      globalThis.__fenceMissingView=thread=>configFor(thread).missingView===true;
      globalThis.__fenceCrash=(thread,site,file)=>{
        if(configFor(thread).crashSite!==site||fs.existsSync(path.join(root,'crashed')))return;
        log('reset-disk',{thread,bots:JSON.parse(fs.readFileSync(path.join(root,'bots.json'),'utf8'))});
        fs.writeFileSync(path.join(root,'crashed'),site);process.kill(process.pid,'SIGKILL');
      };

      // An inert reader tests omission at dispatch without granting recall authority.
      globalThis.__fenceMemoryMount=(thread,mounts)=>{
        if(!configFor(thread).memoryReader)return false;
        mounts.memory={command:process.execPath,args:[]};return true;
      };
      const builtRefs=new Map();globalThis.__fenceBuilt=(thread,refs)=>builtRefs.set(thread,refs);
      const {promptPart}=await import(${importUrl("server/memory/prompt-parts.ts")});
      globalThis.__fenceContext=input=>configFor(input.currentThreadId).dropContext&&!(configFor(input.currentThreadId).attempt??0)?{
        text:'OMITTED_REMEMBERED_TEXT_SENTINEL',quoted:[{threadId:'OMITTED_THREAD_ID_SENTINEL',messageId:'OMITTED_MESSAGE_ID_SENTINEL'}],
        part:promptPart('OMITTED_REMEMBERED_TEXT_SENTINEL',[{kind:'line',threadId:'OMITTED_THREAD_ID_SENTINEL',messageId:'OMITTED_MESSAGE_ID_SENTINEL'}]),omissions:{checking:0,changed:0,unknown:0}
      }:undefined;
      const {appendMessage}=await import(${importUrl("server/message-db.ts")});
      globalThis.__fenceWorking=input=>{
        if(!configFor(input.currentThreadId).workingOmission&&!configFor(input.currentThreadId).dropContext)return input;
        const thread='OMITTED_THREAD_ID_SENTINEL',id='OMITTED_MESSAGE_ID_SENTINEL';
        const db=database();
        if(!db.prepare('SELECT 1 FROM messages WHERE thread_id=? AND id=?').get(thread,id))appendMessage(thread,{id,role:'bot',kind:'text',text:'OMITTED_REMEMBERED_TEXT_SENTINEL',at:Date.now(),...(configFor(input.currentThreadId).dropContext?{}:{withheldFromBots:'forgotten'}),from:{botId:input.botId,name:'fixture',color:'blue'}});
        return {...input,bots:input.bots.map(bot=>bot.id===input.botId?{...bot,tasks:[...(bot.tasks??[]),{threadId:thread,title:'Omitted fixture'}]}:bot)};
      };
      globalThis.__seedRouteHistory=thread=>{const cfg=configFor(thread),id=cfg.seedReplayUser?"ctx-route-replay":cfg.rebuildTier&&!cfg.noReplaySeed?"ctx-route-earlier":undefined;return route&&id&&!database().prepare("SELECT 1 FROM messages WHERE thread_id=? AND id=?").get(thread,id)?id:undefined;};
      // Every non-zero tier this harness hands to the server (the :112 redispatch injection and the :124 last-resort rewrite both read it) is logged as a route-tier-served row.
      globalThis.__routeTier=thread=>{const tier=route?(configFor(thread).rebuildTier??0):0;if(tier)log('route-tier-served',{thread,tier});return tier;};
      globalThis.__legacyCursor=thread=>configFor(thread).legacyCursor===true;
      globalThis.__seedVisible=thread=>configFor(thread).seedVisible===true&&!database().prepare('SELECT 1 FROM messages WHERE thread_id=? AND id=?').get(thread,'ctx-visible');
      globalThis.__seedPrivate=thread=>configFor(thread).seedPrivate===true&&!database().prepare('SELECT 1 FROM messages WHERE thread_id=? AND id=?').get(thread,'ctx-withheld');
      const pending=new Map();
      // DESIGN-REVOKE-SIMPLE-1026: an activated U2 seed now ends 'done' and its window goes (activateBulkRevoke), so it can no longer stand for
      // a check that is still owed. On 1.0.26 a job still owes a walk only as a fold bulk or a bulk still holding frontier rows (activateBulkRevoke
      // keeps both 'active') or as an older build's 'active' job the open could not settle (database.ts settleOlderBuildRevokes threw; memory-revocation.ts walks them as before);
      // this writes exactly that row, as the older build's activation did: its cap at a fresh commit slot, the generation, a wake.
      const activateOwedJob=(db,id)=>{if(db.prepare("UPDATE memory_revoke_jobs SET state='active',started_lsn=? WHERE revoke_id=? AND state='seeding'").run(takeCommitLsn(db),id).changes)bumpDenyGeneration(db);wakeIfStarted();};
      globalThis.__fenceRefuse=thread=>{
        const kind=pending.get(thread);pending.delete(thread);
        if(kind){
          // A pending verdict now has an exact recovery obligation. Use the
          // production fence over a durable runnable job, rather than inventing
          // a verdict with no check that could ever settle.
          const db=database();db.exec('BEGIN IMMEDIATE');
          let id;
          const delay=configFor(thread).pendingDelay??0;
          try{id=openBulkRevoke(db,'fixture-pending',false);db.prepare('INSERT INTO memory_deny_pending(thread_id,since_lsn,revoke_id) VALUES(?,1,?)').run(thread,id);if(!delay&&!configFor(thread).pendingDeadline)activateOwedJob(db,id);db.exec('COMMIT');}
          catch(error){db.exec('ROLLBACK');throw error;}
          if(configFor(thread).pendingDeadline){
            // A bulk seed still waiting for background admission cannot be walked.
            db.prepare("UPDATE memory_lineage_lsn_meta SET value=value+1 WHERE key='deny_generation'").run();
            log('pending-checks',{thread,phase:'owed',at:Date.now()});
            return; // The actual dispatch prompt must hit the send fence.
          }
          if(delay){log('pending-checks',{thread,phase:'owed',at:Date.now()});setTimeout(()=>{activateOwedJob(db,id);log('pending-checks',{thread,phase:'runnable',at:Date.now()});},delay);}
          const head=Number(db.prepare('SELECT next FROM memory_lsn WHERE id=1').get().next);
          try{assertSendFence(buildPrompt(undefined,[promptPart('fixture carried prefix',[{kind:'prefix',threadId:thread,headLsn:head}])]),{audience:null},db);}
          catch(error){
            // cause 25: an owner turn no longer waits for the runner to close this check (it reads the verdict once and starts). These
            // scenarios pin the rebuild AFTER a check that settled, so the check closes here, between the refusal and that one read. A check
            // still open at the read is the cause 25 case (pendingDeadline); one that closes later is pendingDelay. Non-owner turns still wait for the runner.
            if(!delay&&!['outsideDirect','outsideTrigger','roomUnproven'].some(k=>configFor(thread)[k]))db.prepare('DELETE FROM memory_deny_pending WHERE thread_id=? AND revoke_id=?').run(thread,id);
            throw error;
          }
          throw Error('fixture pending job did not refuse');
        }
      };
      // cause 25 setupRefuse (the field Grok shape): the thread's check is stuck checking:pending when the owner's prompt reaches the send
      // fence at setup. The window opens once, after the server's validator (so the prepared disclosure still holds, as on the field thread),
      // then the production fence reads the server's own built prompt and refuses checking:pending.
      globalThis.__fenceSetupRefuse=(thread,prompt)=>{
        const file=path.join(root,'fence-'+thread+'.json'),cfg=configFor(thread);if(!cfg.setupRefuse||cfg.setupRefused)return;
        cfg.setupRefused=true;fs.writeFileSync(file,JSON.stringify(cfg));
        pending.set(thread,'pending');globalThis.__fenceRefuse(thread);
        assertSendFence(prompt,{audience:null},database());
        throw Error('fixture setup fence did not refuse');
      };
      // This in-process fake has no native page fetch. Register that fact so
      // the separate web-read warning cannot masquerade as a memory refusal.
      const {WEB_READ_ROUTING}=await import(${importUrl("shared/web-read-routing.ts")});
      WEB_READ_ROUTING.fakeLateTerminal={route:'in-process fixture; no native page fetch'};
      const {BUILT_IN_DRIVERS}=await import(${importUrl("server/drivers/builtIn.ts")});
      const {makeLateTerminalDriver}=await import(${importUrl("server/testing/fake-late-terminal-driver.ts")});
      const {denyReadMeter,resetDenyReadMeter}=await import(${importUrl("server/memory/deny-read.ts")});
      const {renderDriverReplay}=await import(${importUrl("server/turn-context.ts")});
      const {database}=await import(${importUrl("server/database.ts")});
      const {commitRevoke,openBulkRevoke,activateBulkRevoke}=await import(${importUrl("server/memory/revoke-commit.ts")});
      const {assertSendFence}=await import(${importUrl("server/memory/send-fence.ts")});
      const {buildPrompt}=await import(${importUrl("server/memory/prompt-parts.ts")});
      const {markTurnOutside}=await import(${importUrl("server/email/external-marks.ts")});
      const {stopMemoryRevocation,memoryRevocationIdle,settleRevokesForTurn,wakeMemoryRevocation,wakeIfStarted}=await import(${importUrl("server/memory/memory-revocation.ts")});
      const {takeCommitLsn}=await import(${importUrl("server/memory/lineage-write.ts")});
      const {bumpDenyGeneration}=await import(${importUrl("server/memory/revoke-marker.ts")});
      const {maintainRecallViewSlice,setRecallBuildPaceForTest}=${JSON.stringify(memnote)}?{}:await import(${importUrl("server/memory/recall-view.ts")});
      // R11 (q1023-scalefin2): the measured room turn is the first to ask for the room's recall view. Whether that view was built
      // inside the turn's 300 ms wait decided between two different turns (admitted to recall, or held), whatever the backlog. The
      // case closes the build pace so no view is built: the turn is held at both sizes, the path this row measured before 1.0.22.
      // A pace below any refill never admits a build (recall-view.ts buildAdmitted); the pace's own witnesses are upgrade-catchup-1022.
      const paceTimer=setInterval(()=>{if(!fs.existsSync(path.join(root,'close-recall-pace')))return;clearInterval(paceTimer);setRecallBuildPaceForTest(-Infinity);log('recall-pace-closed',{});},10);paceTimer.unref();
      // R11b: the opposite closing, so the recall view of the room is built whatever the machine's load (buildAdmitted: Infinity admits every build).
      const openTimer=setInterval(()=>{if(!fs.existsSync(path.join(root,'open-recall-pace')))return;clearInterval(openTimer);setRecallBuildPaceForTest(Infinity);log('recall-pace-opened',{});},10);openTimer.unref();
      let frozenGraph=false;
      globalThis.__fenceUpkeepTick=()=>{if(frozenGraph)log('upkeep-after-freeze',{});};
      // Passive: which waits of the measured turn's bundle build found its view behind, and on what.
      globalThis.__fenceBundleWait=(projection,remaining)=>{
        if(!beforeQueue||!projection||Number(projection.watermark)>=Number(projection.latest))return;
        log('view-behind',{remaining,lag:Number(projection.latest)-Number(projection.watermark),kinds:database().prepare('SELECT kind FROM memory_recall_changes WHERE sequence>? ORDER BY sequence').all(Number(projection.watermark)).map(row=>String(row.kind))});
      };
      const queueSnapshot=()=>Object.fromEntries(['memory_revoke_jobs','memory_revoke_reached','memory_revoke_frontier'].map(table=>[table,database().prepare('SELECT * FROM '+table+' ORDER BY 1,2').all()]));
      // Quiescence is read from the database, never only sampled inside the
      // checkpoint hook: a capture job's debt row lives from its completion
      // until its checkpoint publishes (jobs.ts / consolidate.ts).
      const memoryQuiet=()=>{
        const db=database();
        return {capture:Number(db.prepare("SELECT COUNT(*) n FROM memory_jobs WHERE stage='capture' AND status IN ('pending','leased','partial','deferred')").get().n),
          debt:Number(db.prepare("SELECT COUNT(*) n FROM memory_scope_bindings WHERE subject_type='system' AND subject_id='checkpoint-pending'").get().n)};
      };
      let lastStability;
      const logStability=()=>{const pending=memoryQuiet().capture;if(pending!==lastStability){lastStability=pending;log('capture-stability',{pending});}};
      globalThis.__fenceCheckpoint=(result)=>{
        log('checkpoints',result);
        lastStability=undefined;logStability();
      };
      const stabilityTimer=setInterval(logStability,25);stabilityTimer.unref();
      const recordGraph=()=>database().prepare("SELECT id,version,kind,text,state FROM memory_records ORDER BY id,version").all().map(({text,...row})=>({...row,textHash:createHash('sha256').update(String(text)).digest('hex')}));
      let beforeQueue,beforeRecordGraph; const terminalLogged=new Set();
      const driver=route?BUILT_IN_DRIVERS.find(driver=>driver.driverKind===route):makeLateTerminalDriver(),create=driver.create.bind(driver);
      driver.create=async input=>{
        const instance=await create(input),send=instance.adapter.sendTurn.bind(instance.adapter);
        // This driver is in-process: interrupt removes its active entry and
        // synchronously emits the terminal event, with no child left to close.
        const interrupt=instance.adapter.interruptTurn.bind(instance.adapter);
        if(!route)instance.adapter.interruptTurn=async(...args)=>{await interrupt(...args);return {closeConfirmed:true};};
        if (${JSON.stringify(task.name.includes("WM-D4"))}) instance.adapter.interruptTurn=async (...args)=>{
          const receipt=await interrupt(...args);
          log('stop-close',{thread:args[0],confirmed:receipt?.closeConfirmed===true});
          return receipt;
        };
        instance.adapter.sendTurn=async turn=>{
          const file=path.join(root,'fence-'+turn.threadId+'.json');
          const cfg=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{};
          if(cfg.outside)markTurnOutside(turn.threadId,'outside tool',undefined,undefined,'item:outside tool');
          const attempt=cfg.attempt??0;cfg.attempt=attempt+1;fs.writeFileSync(file,JSON.stringify(cfg));
          input.environment.FAKE_LATE_HANDBACK=cfg.late?'1':'0';
          if(cfg.refusals>attempt)pending.set(turn.threadId,'pending');
          // WM-Q1: the built turn waits here, after render and before its send fence, while the test forgets a line through the real route.
          if(cfg.holdForRevoke&&attempt===(cfg.holdAttempt??0)){log('held-for-revoke',{thread:turn.threadId,attempt,text:turn.text,transcript:turn.transcript});const gate=path.join(root,'release-'+turn.threadId);while(!fs.existsSync(gate))await new Promise(resolve=>setTimeout(resolve,50));}
          if(cfg.permanentMark&&!attempt){
            const db=database();
            const key=db.prepare('SELECT * FROM memory_session_lineage WHERE thread_id=? ORDER BY last_lsn DESC LIMIT 1').get(turn.threadId);
            if(!key)throw new Error('fixture requires retained session lineage');
            db.prepare('INSERT INTO memory_deny_session(thread_id,driver_instance,native_session,revoke_id) VALUES(?,?,?,999999)').run(key.thread_id,key.driver_instance,key.native_session);
            if(!cfg.unchangedGeneration)db.prepare("UPDATE memory_lineage_lsn_meta SET value=value+1 WHERE key='deny_generation'").run();
            log('permanent-mark',{thread:turn.threadId,key});
          }

          // FORGETRACE: parkRunner parks the runner from this turn on (a forget committed after it stays pending); unparkRunner lets it walk.
          if(cfg.parkRunner){globalThis.__fenceParkRevocation=true;globalThis.__fenceParkMarker=true;stopMemoryRevocation();}
          if(cfg.unparkRunner){globalThis.__fenceParkRevocation=false;globalThis.__fenceParkMarker=false;wakeMemoryRevocation(()=>database(),undefined,true);}
          // runnerWalks (W-CATCHUP-REWAKE-1025): the runner is still walking its paced leftovers after the start's catch-up; the turn does not wait for it
          if(!cfg.backlog&&!cfg.parkRunner&&!cfg.runnerWalks)await memoryRevocationIdle();
          if(cfg.backlog&&!attempt){
            globalThis.__fenceParkRevocation=true;stopMemoryRevocation();
            const db=database();db.exec('BEGIN IMMEDIATE');
            try{
              const cap=Number(db.prepare('SELECT next FROM memory_lsn WHERE id=1').get().next)+1;
              const insert=db.prepare("INSERT INTO memory_revoke_jobs(revoke_id,kind,root,root_lsn,started_lsn,phase,cursor,state) VALUES(?,'line','{}',1,?,'mark','','active')");
              const hold=db.prepare("INSERT INTO memory_deny_pending(thread_id,since_lsn,revoke_id) VALUES('*',1,?)");
              // 1.0.21 closer2 (C3): a parked revoke still walking has a frontier row; 'mark' with no frontier row and no hold row is a walk that
              // wrote every mark, which a waiter may now close (memory-revocation.ts READY_REVOKE), so the backlog states what it models.
              const walking=db.prepare("INSERT INTO memory_revoke_frontier(revoke_id,seq,node) VALUES(?,1,'{}')");
              for(let i=0;i<cfg.backlog;i++){insert.run(800001+i,cap);hold.run(800001+i);walking.run(800001+i);}
              // A real revoke commit changes the generation between build and submit.
              commitRevoke(db,{kind:'line',threadId:turn.threadId,messageIds:[],cause:'forget'});
              db.exec('COMMIT'); beforeQueue=queueSnapshot();beforeRecordGraph=recordGraph();resetDenyReadMeter();sqlWork.clear();sqlStacks.clear();
            }catch(e){db.exec('ROLLBACK');throw e;}
          }
          if(cfg.retainedOnly&&!attempt){
            const refs=builtRefs.get(turn.threadId),{buildPrompt,promptPart}=await import(${importUrl("server/memory/prompt-parts.ts")});
            const probe=buildPrompt(undefined,[promptPart(turn.text,refs)]);
            // Isolate the prompt fence from the independent permanent-session
            // validator. This fake native sink carries old history on resume.
            const {assertSendFence}=await import(${importUrl("server/memory/send-fence.ts")});
            try{assertSendFence(probe,{audience:null},database());log('retained-fence-writes',{text:'REVOKED_SENTINEL-'+turn.threadId});}
            catch(error){if(error.message!=='MEMORY_CONTEXT_REVOKED')throw error;log('retained-fence-writes',{text:'',state:'refused'});}
          }
          log('attempts',{thread:turn.threadId,attempt,text:turn.text,transcript:turn.transcript,system:turn.system,resumed:turn.resumeCursor!==undefined,cursor:turn.resumeCursor,refs:builtRefs.get(turn.threadId),reset:turn.sessionReset,integrationKeys:Object.keys(turn.integrations??{}),threadRecall:turn.threadRecall===true,memory:turn.memoryContext!==undefined});
          const before=turn.beforeSubmit;
          turn.beforeSubmit=()=>{let submitted;if(cfg.removeAtWrite){const gone=path.join(root,'attachments','.removed');fs.mkdirSync(gone,{recursive:true});fs.writeFileSync(path.join(gone,path.basename(cfg.removeAtWrite)),'');}try { submitted=before?.(); } catch(error) { console.warn("fence fixture submission refused", error?.stack ?? error); log('refused-submits',{thread:turn.threadId,attempt,text:turn.text,...beforeQueue?{queueBefore:beforeQueue,queueAfter:queueSnapshot(),work:denyReadMeter().statements,sqlWork:Object.fromEntries(sqlWork),recordGraphBefore:beforeRecordGraph,recordGraphAfter:recordGraph()}:{}}); throw error; } log('writes',{thread:turn.threadId,attempt,text:turn.text,transcript:turn.transcript,fallback:cfg.fallbackReplay?renderDriverReplay(turn.transcript??[],turn.replayMetadata):undefined,context:turn.memoryContext,system:turn.system,images:turn.images,integrationKeys:Object.keys(turn.integrations??{}),threadRecall:turn.threadRecall===true,memory:turn.memoryContext!==undefined,...beforeQueue?{queueBefore:beforeQueue,queueAfter:queueSnapshot(),work:denyReadMeter().statements,sqlWork:Object.fromEntries(sqlWork),sqlStacks:Object.fromEntries(sqlStacks),recordGraphBefore:beforeRecordGraph,recordGraphAfter:recordGraph()}:{}});if(cfg.releaseThenRefuse&&!attempt){fs.writeFileSync(path.join(root,'fake-transport-write'),turn.text);turn.onEngineWrite?.();pending.set(turn.threadId,'pending');before?.();}if(cfg.crashAtWrite&&attempt===1&&!fs.existsSync(path.join(root,'crashed'))){fs.writeFileSync(path.join(root,'fake-transport-write'),turn.text);log('reset-disk',{thread:turn.threadId,bots:JSON.parse(fs.readFileSync(path.join(root,'bots.json'),'utf8'))});fs.writeFileSync(path.join(root,'crashed'),'1');process.kill(process.pid,'SIGKILL');}
          // IMGREAD: hand the attempt id back, as the server's own beforeSubmit does; Codex reports its write only by that id (codex.ts attemptWritten).
          if(${JSON.stringify(task.name.includes('IMGREAD'))})return submitted;};
          if(cfg.crashAtRecovery&&attempt===1&&!fs.existsSync(path.join(root,'crashed'))){
            log('reset-disk',{thread:turn.threadId,bots:JSON.parse(fs.readFileSync(path.join(root,'bots.json'),'utf8'))});
            fs.writeFileSync(path.join(root,'crashed'),'1');process.kill(process.pid,'SIGKILL');
          }
          // cause 25 setupRefuse: the server's own submission boundary is asked during setup, before the engine is spawned or hands the
          // turn back, as on the field Grok thread (re-preparing ~1 s after send, no engine frame before the rebuild). The real Grok driver
          // (grok.ts over the scripted ACP CLI, a real child process) meets its fence after hand-back, so the fixture asks it here; the
          // refusal is the boundary's (__fenceSetupRefuse above) and the real Grok driver runs the rebuilt turn.
          if(cfg.setupRefuse&&!attempt){turn.beforeSubmit();throw new Error('fixture setup boundary did not refuse');}
          if(cfg.pendingDeadline&&!attempt)globalThis.__fenceRefuse(turn.threadId);
          return send(turn);
        };
        const subscribe=instance.adapter.onEvent.bind(instance.adapter);
        // Preserve the real host source; dropping it makes public text correctly refuse projection.
        instance.adapter.onEvent=listener=>subscribe((event,source)=>{
          listener(event,source);
          if(event.type==='item.completed'&&event.itemType==='assistant_text'&&!terminalLogged.has(event.eventId)){
            terminalLogged.add(event.eventId);
            log('terminal-replies',{thread:event.threadId,text:event.text});
            if(configFor(event.threadId).legacyCursor)log('legacy-lineage',{sessions:database().prepare('SELECT * FROM memory_session_lineage WHERE thread_id=?').all(event.threadId),lines:database().prepare('SELECT l.lsn,l.turn_lsn,m.id,m.role,m.json FROM memory_line_lineage l JOIN memory_thread_no t ON t.no=l.thread_no JOIN messages m ON m.thread_id=t.thread_id AND m.id=l.message_id WHERE t.thread_id=? ORDER BY l.lsn DESC LIMIT 12').all(event.threadId)});
            globalThis.__fenceCrash(event.threadId,'after-output');
          }
        });
        return instance;
      };
      if(!route)BUILT_IN_DRIVERS.push(driver);
      const pre=path.join(root,'ready');fs.writeFileSync(pre,'');
      const file=path.join(root,'config.json'),cfg=JSON.parse(fs.readFileSync(file,'utf8'));
      const fake=route==='codex'?'fake-codex-app-server.ts':route==='customAcp'||route==='fuigoAgent'||route==='grokAgent'?'fake-acp-cli.ts':'fake-claude-cli.ts';
      let cli=(await import('node:url')).fileURLToPath(new URL(fake,${importUrl("server/testing/fake-claude-cli.ts")}));
      if(route){fs.chmodSync(cli,0o755);const {recordingCli}=await import(${importUrl("server/testing/transport-bytes.test-helper.ts")});cli=recordingCli(cli,root);}
      const warmRoute=route==='grokAgent'||route==='fuigoAgent' ? {FAKE_ACP_UNIQUE_SESSIONS:'1',FAKE_ACP_MCP_READY:'1',FAKE_ACP_MCP_LIST:'all:ready',FAKE_ACP_MCP_READY_METHOD:route==='grokAgent'?'_x.ai/mcp_initialized':'_fuigo/mcp_initialized',FAKE_ACP_RPC_FULL_LOG:path.join(root,'wire-rpc')} : {};
      cfg.instances.fence={driver:route||'fakeLateTerminal',...(route?{config:{cli},environment:{FAKE_CLAUDE_MODE:'happy',FAKE_CLAUDE_DUMP:path.join(root,'wire-claude'),FAKE_CLAUDE_DUMP_EACH_TURN:'1',FAKE_CLAUDE_DUMP_HISTORY:path.join(root,'wire-history'),FAKE_CODEX_WARM:'1',FAKE_CODEX_DUMP:path.join(root,'wire-codex'),FAKE_ACP_TEXT_ONLY:'1',FAKE_ACP_PROMPT_DUMP:path.join(root,'wire-acp'),...warmRoute}}:{environment:{FAKE_LATE_DUMP:path.join(root,'wire-late'),FAKE_LATE_FENCED_WRITES:'1',FAKE_LATE_PLAIN_SESSION:'1',FAKE_LATE_PRE_HANDBACK_GATE:pre}})};
      if (${JSON.stringify(task.name.includes("WM-D4"))}) {
        const gate=path.join(root,'hold-session-new');
        if(!fs.existsSync(gate))fs.writeFileSync(gate,'');
        cfg.instances.fence.environment.FAKE_ACP_SESSION_NEW_GATE=gate;
      }
      if(route==='fuigoAgent'){
        const home=path.join(process.env.HOME,'.fuigo');
        fs.mkdirSync(home,{recursive:true});fs.writeFileSync(path.join(home,'auth.json'),'{}');
      }
      cfg.instances.handoff={...cfg.instances.verification,environment:{FAKE_CLAUDE_MODE:'hang'}};
      if (${JSON.stringify(task.name.includes('memory recovery retains authorized integrations'))}) cfg.instances.fence.environment.FAKE_LATE_MEMORY_MCP='1';
      if (${JSON.stringify(task.name.includes('UNFENCED adapter'))}) cfg.instances.fence.environment.FAKE_LATE_FENCED_WRITES='0';
      // IMGREAD: Codex resumes its thread and does no web search (outside input would reset, not keep, the session); Fuigo reports its
      // mounted servers ready, as a settled real engine does.
      if (${JSON.stringify(task.name.includes('IMGREAD'))} && route==='codex') Object.assign(cfg.instances.fence.environment,{FAKE_CODEX_MODE:'resume',FAKE_CODEX_NO_WEB_SEARCH:'1'});
      if (route==='fuigoAgent') Object.assign(cfg.instances.fence.environment,{FAKE_ACP_MCP_READY:'1',FAKE_ACP_MCP_LIST:'all:ready'});
      // The real Grok driver on the scripted ACP CLI: Grok reports its mounted servers with its own ready notification.
      if (route==='grokAgent') Object.assign(cfg.instances.fence.environment,{FAKE_ACP_MCP_READY:'1',FAKE_ACP_MCP_LIST:'all:ready',FAKE_ACP_MCP_READY_METHOD:'_x.ai/mcp_initialized'});
      // IMGREAD queue: a turn whose prompt says IMGREAD_HOLD waits for the gate file, so the next messages queue behind it.
      if (${JSON.stringify(task.name.includes('IMGREAD'))} && route==='claudeAgent') Object.assign(cfg.instances.fence.environment,{FAKE_CLAUDE_HOLD_MARKER:'IMGREAD_HOLD',FAKE_CLAUDE_HOLD_GATE:path.join(root,'imgread-hold-gate'),FAKE_CLAUDE_HOLD_SEEN:path.join(root,'imgread-hold-seen')});
      // USERBUG-SEALED: the held turn's engine stays up after its prompt, and the test asks it (the tool mailbox) to call a mounted tool.
      if (${JSON.stringify(task.name.includes('USERBUG-SEALED'))} && route==='claudeAgent') { fs.mkdirSync(path.join(root,'userbug-mailbox'),{recursive:true}); Object.assign(cfg.instances.fence.environment,{FAKE_CLAUDE_HOLD_MARKER:'USERBUG_HOLD',FAKE_CLAUDE_HOLD_GATE:path.join(root,'userbug-hold-gate'),FAKE_CLAUDE_HOLD_SEEN:path.join(root,'userbug-hold-seen'),FIELD_REPLAY_MAILBOX:path.join(root,'userbug-mailbox')}); }
      // -HELD (ASTRA 9c3a08e667): the code is already streamed and held as the live tail (no space after it) when the test commits the Forget
      if (${memnote}) Object.assign(cfg.instances.fence.environment,{
        FAKE_CLAUDE_SCRIPT:JSON.stringify(${JSON.stringify([
          [["text", "Earlier fixture reply."]],
          // -ITEMS (ASTRA e63c14abdf): the code starts a second reply item, right after an item that ends in a letter
          task.name.includes("-ITEMS")
            ? [["delta", "Checking"], ["text", "Checking"], ["delta", `${memnoteSaid(task.name)} is valid.\n`], ["gate", "memnote-held-gate"], ["delta", KEPT_FIXTURE_ANSWER], ["text", `${memnoteSaid(task.name)} is valid.\n${KEPT_FIXTURE_ANSWER}`]]
          : task.name.includes("-HELD")
            ? [["think", `Weighing ${memnoteSaid(task.name).slice(0, -1)}${task.name.includes("-THINKLINE") ? "\n" : ""}`], ["delta", `${HELD_FIXTURE_LEAD} ${memnoteSaid(task.name).slice(0, -1)}`], ["gate", "memnote-held-gate"], ["delta", `。\n${KEPT_FIXTURE_ANSWER}`], ["text", `${HELD_FIXTURE_LEAD} ${memnoteSaid(task.name)}\n${KEPT_FIXTURE_ANSWER}`]]
            : [["think", `Weighing ${memnoteSaid(task.name)} once more`], ["delta", memnoteSaid(task.name).slice(0, memnoteSplit(task.name))], ["delta", `${memnoteSaid(task.name).slice(memnoteSplit(task.name))}\n${KEPT_FIXTURE_ANSWER}`], ["text", `${memnoteSaid(task.name)}\n${KEPT_FIXTURE_ANSWER}`]],
        ])}.map(turn=>turn.map(step=>step[0]==='gate'?['gate',path.join(root,step[1])]:step))),
        FAKE_CLAUDE_SCRIPT_STATE:path.join(root,'userbug-script-turn'),
      });
      fs.writeFileSync(file,JSON.stringify(cfg));
      // Quiescence witness holds. A held checkpoint returns the product's own
      // deferred outcome, so its debt row stays owed and the worker's debt
      // sweep pays it with the real checkpoint once the hold is lifted. A held
      // capture stops the real worker, so the turn's capture job stays open.
      globalThis.__fenceHoldCheckpoint=()=>fs.existsSync(path.join(root,'hold-checkpoint'));
      let captureHeld=false,captureMoving=false;
      const holdTimer=setInterval(()=>{
        const want=fs.existsSync(path.join(root,'hold-capture'));
        if(captureMoving||want===captureHeld)return;
        captureMoving=true;
        void Promise.resolve(want?globalThis.__pauseFenceMemory():globalThis.__resumeFenceMemory()).then(()=>{captureHeld=want;captureMoving=false;log('capture-hold',{held:want});});
      },10);holdTimer.unref();
      // Count comparisons get one quiescent production graph before either
      // backlog is introduced. No checkpoint implementation is replaced.
      let freezing=false;
      const freezeTimer=setInterval(()=>{
        if(freezing||!fs.existsSync(path.join(root,'freeze-memory')))return;
        freezing=true;
        let waited=false;
        const settled=()=>new Promise(resolve=>{const wait=setInterval(()=>{const q=memoryQuiet();if(!q.capture&&!q.debt){clearInterval(wait);resolve();}else if(!waited){waited=true;log('freeze-waiting',q);}},10);});
        void settled().then(()=>memoryRevocationIdle()).then(()=>globalThis.__pauseFenceMemory()).then(()=>{
          globalThis.__fenceParkRevocation=true;stopMemoryRevocation();
          const db=database();
          db.prepare("UPDATE memory_records SET owner_pinned=1 WHERE kind='checkpoint' AND state='active'").run();
          // Background view upkeep races the measured turn's first bundle wait
          // (one context per 50 ms tick). Bring every context's view to the
          // change log once, then park the timer: from here a view advances
          // only through the measured turn's own maintenance request.
          globalThis.__fenceParkRecallUpkeep=true;
          // A context whose view is not ready (its authority moved with the
          // mode change) refuses upkeep exactly as it does on the timer; the
          // turn that needs it prepares it again. Only that refusal is skipped.
          const latest=()=>Number(db.prepare('SELECT coalesce(max(sequence),0) n FROM memory_recall_changes').get().n);
          let viewsBehind=0,viewsUnavailable=0;
          for(const view of db.prepare('SELECT c.view_id,c.generation,v.digest FROM memory_recall_contexts c JOIN memory_recall_views v ON v.view_id=c.view_id AND v.generation=c.generation').all()){
            try{
              let slices=0;
              while(!maintainRecallViewSlice({viewId:String(view.view_id),generation:String(view.generation),digest:String(view.digest)}))if(++slices>1000)throw new Error('fixture recall view did not settle');
              if(Number(db.prepare('SELECT watermark FROM memory_recall_views WHERE view_id=? AND generation=?').get(view.view_id,view.generation).watermark)<latest())viewsBehind++;
            }catch(error){if(error?.message!=='MEMORY_RECALL_UNAVAILABLE')throw error;viewsUnavailable++;}
          }
          const counts=Object.fromEntries(db.prepare("SELECT kind||':'||state AS k,COUNT(*) AS n FROM memory_records GROUP BY 1 ORDER BY 1").all().map(row=>[row.k,Number(row.n)]));
          fs.writeFileSync(path.join(root,'memory-frozen'),JSON.stringify({...memoryQuiet(),records:counts}));
        }).catch(error=>{
          // A failed freeze is reported, never left to time out silently.
          fs.writeFileSync(path.join(root,'memory-frozen'),JSON.stringify({error:String(error?.message??error)}));
        });
      },10);freezeTimer.unref();
    ` }); await login();
    // Hold prompt refs constant for the operation-count comparison: automatic
    // learning from the warm-up reply must not publish extra refs mid-test.
    const memory = await api("GET", "/api/memory/status");
    await api("POST", "/api/memory/action", { action: "configure", learningRevision: memory.learning.revision, learning: { automaticFacts: false, automaticProcedures: false, learnFrom: { chats: false, channels: false } } });
    console.warn(`revokefence isolated fixture ${JSON.stringify(fixture.info)}`);
  }, 120000);
  afterEach(async ({ task }) => { if (fixture) { if(task.name.includes("CTX-"))console.warn("CTX captures "+JSON.stringify({attempts:rows("attempts"),writes:rows("writes"),legacy:rows("legacy-lineage")})); console.warn(`revokefence log ${fixture.info.logPath}\n${readFileSync(fixture.info.logPath, "utf8")}`); await fixture.close(); } });
}
export const make = async (room = false, project = false, model?: string) => {
  const grokModels = currentRoute === "grokAgent" ? (await api("GET", "/api/instances")).instances.find((entry: any) => entry.instanceId === "fence").models : undefined;
  const bot = (await api("POST", "/api/bots", { name: "Fence fixture", modelSelection: { instanceId: "fence", model: model ?? (grokModels ? grokModels.options[0]?.id ?? grokModels.default : currentRoute === "claudeAgent" ? "claude-sonnet-5-5" : currentRoute === "codex" ? "gpt-6.1-sol" : currentRoute === "customAcp" ? "agent-default" : currentRoute === "fuigoAgent" ? "fake-acp-model" : "late-1") } })).bot;
  await api("PATCH", `/api/bots/${bot.id}`, { computer: "off", browser: false, composio: false });
  const group = room ? (await api("POST", "/api/groups", { name: "Fence room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } }, ...(project ? { channelProject: { goal: "Fixture project" } } : {}) })).group : undefined;
  return { bot, thread: group?.threadId ?? bot.threadId, route: group ? `/api/groups/${group.id}/messages` : `/api/bots/${bot.id}/messages` };
};
const terminalReplies = (thread: string) => rows("terminal-replies").filter(row => row.thread === thread && row.text === "REVOKED_SENTINEL-" + thread).length;
export const finished = async (thread: string, want = 1) => {
  // Transcript GETs themselves run deny-read SQL. Observe the fake engine's
  // folded completion first so polling cannot pollute the foreground-work
  // counter between its reset and the actual transport write. Still prove
  // the completed reply was persisted through the real transcript API.
  await expect.poll(() => terminalReplies(thread) >= want, { timeout: 60000 }).toBe(true);
  await expect.poll(() => persisted(thread, want), { timeout: 60000 }).toBe(true);
};
const persisted = async (thread: string, want: number) => (await messages(thread)).filter(m => m.role === "bot" && m.kind === "text" && m.text === "REVOKED_SENTINEL-" + thread).length >= want;
/** `finished` for a direct chat whose next step needs the bot free. The reply is stored before the turn is closed, so both are one wait:
 * a wait of its own for the second half had only Vitest's standard second. */
export const finishedIdle = async (f: { bot: { id: string }; thread: string }, want = 1) => {
  await expect.poll(() => terminalReplies(f.thread) >= want, { timeout: 60000 }).toBe(true);
  await expect.poll(async () => await persisted(f.thread, want) && !await busy(f, false), { timeout: 60000 }).toBe(true);
};
/** The same for a real adapter: the count of ended replies comes to exactly `want`, and then the chat (or the room) is free again. A turn
 * can end a further reply item before it closes, so the count is not asked again after that. */
export const repliesIdle = async (f: { bot: { id: string }; thread: string }, want: number, room = false) => {
  let arrived = false;
  await expect.poll(async () => {
    const replies = rows("terminal-replies").filter(r => r.thread === f.thread).length;
    arrived ||= replies === want;
    return arrived ? { free: !await busy(f, room) } : { replies };
  }, { timeout: 60000 }).toEqual({ free: true });
};
export const LEDGER_REFUSAL_LINE = "I stopped this turn because some of its context is no longer available.";
export const busy = async (f: { bot: { id: string }; thread: string }, room: boolean) => room
  ? Boolean((await api("GET", "/api/bots?messages=0")).groups.find((g: any) => g.threadId === f.thread)?.busyBotId)
  : (await api("GET", `/api/bots/${f.bot.id}/tasks/${f.thread}`)).task?.busy === true;
export const ids = async (thread: string) => new Set((await messages(thread)).map(m => m.id as string));
export const MESSAGE_ONLY_NOTE = "Murage prepared this reply from your message, with remembered context left out.";
export const memoryNotes = async (thread: string) => (await messages(thread)).filter(m => m.memoryNote === "without-memory");
export const recoveryTiers = (thread: string) => [...readFileSync(fixture.info.logPath, "utf8").matchAll(new RegExp(`\\[memory\\] fence recovery tier=(\\d) thread=${thread} `, "g"))].map(match => Number(match[1]));
export const noticeDirectory = () => join(fixture.info.dataDir, "fence-notices");
export const noticeFiles = () => existsSync(noticeDirectory()) ? readdirSync(noticeDirectory()) : [];
export const noticeId = (thread: string, key: string) => "memory-note-" + createHash("sha256").update(thread + "\0" + key).digest("hex");
/** What a build through 1.0.23 left on disk when it stopped between releasing a notice and writing its row: the released file. */
export const leaveNotice = (notice: { threadId: string; id: string; line: string; released: boolean; key?: string; turnId?: string; memoryReplay?: true }) => {
  mkdirSync(noticeDirectory(), { recursive: true });
  writeFileSync(join(noticeDirectory(), notice.id + ".json"), JSON.stringify({ key: "PRIVATE_NOTICE_KEY_SENTINEL", ...notice }));
};
/** The legacy store of a message-only session: the released note of the turn that answered `text`, keyed by that input and bound to
 * the reply's turn exactly as 1.0.23 wrote it. The current build writes no such note itself, so the heal's evidence arrives the only
 * way it still can: as the file an older build left, repaired by the real boot pass. */
export const leaveLegacyMessageOnlyNotice = async (thread: string, text: string) => {
  const shown = await messages(thread);
  const input = shown.findLast(m => m.role === "user" && m.text === text);
  const reply = shown.slice(shown.indexOf(input)).find(m => m.role === "bot" && m.kind === "text" && m.turnId);
  expect(input?.id, "the legacy input row").toBeTruthy(); expect(reply?.turnId, "the legacy reply's turn").toBeTruthy();
  const id = noticeId(thread, input.id);
  leaveNotice({ threadId: thread, id, line: MESSAGE_ONLY_NOTE, released: true, turnId: reply.turnId });
  return id;
};
// ctx-rebuild: a recovery that resets the engine session must hand the new session the conversation, not only its latest message.
export const savedCursor = (f: { bot: { id: string }; thread: string }) => readBotRecords(fixture.info.dataDir).find(bot => bot.id === f.bot.id)?.tasks?.find(task => task.threadId === f.thread)?.resumeCursors.fence;
export const directIdle = async (f: { bot: { id: string }; thread: string }) => { await expect.poll(async () => (await api("GET", `/api/bots/${f.bot.id}/tasks/${f.thread}`)).task?.busy).not.toBe(true); };
// T3 (DESIGN-T3.md, MAIN approved): the live shape is a revoke window that does not settle inside 3 x 5 s.
// FLIPPED by 1.0.23 q1023-denyfable (MAIN-RULING 2026-11-26T22:27:29Z D2: "owner turns read the durable deny rows directly ... no
// pending window"; MAIN-RULING 20:15:28Z "owner turns use the last settled view"). This row asserted the T3 keep: the owner's resumed
// turn under such a window kept its session but was sent with nothing remembered (attempt memory-free, an empty transcript, one
// "without-memory" left-out note). The owner's own turn now reads no pending window: same session, no reset, no rebuild, one write, and
// the turn is dispatched with full recall and NO left-out note. A settled deny and outside input keep today's reset (the two guards below,
// unchanged). The other rows of the T3 "kept on checking:pending" family in this file still plant this window over an owner turn and
// are NOT re-targeted yet (q1023-denyfable NEXT.md 3).
export const resets = (thread: string) => readFileSync(fixture.info.logPath, "utf8").split("\n").filter(line => line.includes(`memory continuation reset thread=${thread} `));
