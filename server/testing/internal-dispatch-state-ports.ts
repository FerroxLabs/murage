// Owner: sc-safety-rd (isolated service state and constructor recipes).
// Owner: production index callbacks and imported classes (all policy).
import ts from "typescript";
import { HandOvers } from "../hand-over.ts";
import { StepRows } from "../step-rows.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { indexSourceData } from "./internal-source-data.ts";
import { UnifiedBrowserController } from "../browser-control.ts";
import { BrowserModeTransition } from "../browser-mode-transition.ts";
import { BrowserLifecycleGate } from "../browser-lifecycle-gate.ts";
import { createOwnerSettlementRegistry } from "../skill-switch-settlement.ts";
import { createSkillSwitchExecutor } from "../skill-switch-executor.ts";
import { SetupAtSettle } from "../setup-at-settle.ts";
import { OwnerLimitContinuations,LimitApplications } from "../owner-limit-continuation.ts";
import { SendSequencer } from "../send-idempotency.ts";
import { ThreadAdmission } from "../send-store.ts";
import { PendingUnreadSteers } from "../steer-confirmation.ts";
import { BotOutsideWrites } from "../bot-outside-writes.ts";
import { turnOutsideRead } from "../email/external-marks.ts";
import { cardAttention } from "../approval-attention.ts";
import { createOwnerStopTerminals } from "../owner-stop-terminal.ts";
import { bootSettled } from "../after-listen.ts";
import { ConversationDeletions } from "../conversation-deletion.ts";
import { AttachmentList } from "../storage-attachments.ts";
import { guardedWriter, databaseGeneration, isDatabaseBusy, awaitWriterGateForeground } from "../database.ts";
import type { HostPorts as EventResultHost } from "../event-results.ts";
import { TriageProposals, TriageRefs, triageChiefBinding } from "../chief-triage.ts";
import { isWorkspaceChief } from "../store.ts";
import { createOwnerPresence } from "../owner-presence.ts";
import { ReloadEndedTurns } from "../reload-ended-turns.ts";
import { RemoteControl } from "../remote-control.ts";
import { EngineSignInResume } from "../engine-signin-resume.ts";
import { PendingTurnKeys } from "../fold-steps.ts";
import { GatewayBusyStreaks } from "../gateway-busy-repeat.ts";
import { createOwedDeliveries } from "../routine-owed.ts";
import { redactSecretsForSink } from "../redact.ts";
import { loadConfig } from "../config.ts";
import { watchWebReadInputs } from "../web-read-epoch.ts";
import { webReadEnabled as webReadEnabledFor } from "../settings/web-read.ts";
import { WebResults } from "../web-results.ts";
import { webReadTestSeam } from "../web-read-test-seam.ts";
import { createGuard } from "../web-read-guard.ts";
import type { InternalCapabilities } from "../internal-capabilities.ts";
import type { LibraryProposalDeps } from "../library-proposals.ts";
import type { ConciergeOfferDeps } from "../concierge-offer.ts";
import type { DayWatchDeps } from "../day-watch.ts";
import type { InternalPortContext } from "./internal-port-context.ts";
import type { StatePort } from "./source-extract.ts";
import { registerPortConstructor } from "./port-integrity.ts";

// Capture imported constructor and ancestor methods before any case hook.
for (const Constructor of [UnifiedBrowserController, BrowserModeTransition, BrowserLifecycleGate, SetupAtSettle, BotOutsideWrites, OwnerLimitContinuations,LimitApplications]) if (typeof Constructor === "function") registerPortConstructor(Constructor);

let source: ts.SourceFile | undefined;
const cleanups: Array<()=>void|Promise<void>>=[];
export async function closeDispatchStatePorts(): Promise<void> {
  for(const close of cleanups.splice(0).reverse()) await close();
}
/** Select callback identities, never evaluate the initializer. Data properties
 * must be explicitly supplied by the recipe; unknown source shapes refuse. */
function callbacks<T extends object>(context: InternalPortContext,name:string,data:Partial<T>):T {
  source ??= ts.createSourceFile("index.ts",readFileSync(new URL("../index.ts",import.meta.url),"utf8"),ts.ScriptTarget.Latest,true);
  let initializer:ts.Expression|undefined;
  for(const statement of source.statements)if(ts.isVariableStatement(statement))for(const declaration of statement.declarationList.declarations)
    if(ts.isIdentifier(declaration.name)&&declaration.name.text===name)initializer=declaration.initializer;
  // a bare object literal (const eventResultHost: HostPorts = {...}) is its own callback set; a call or new passes it as an argument
  const object=initializer&&ts.isObjectLiteralExpression(initializer)?initializer:initializer&&(ts.isNewExpression(initializer)||ts.isCallExpression(initializer))?initializer.arguments?.find(ts.isObjectLiteralExpression):undefined;
  if(!object)throw new Error(`FIXTURE_POLICY_CALLBACK_MISSING ${name}`);
  const result:Record<string,unknown>={...data};
  for(const property of object.properties){
    if(!property.name||!(ts.isIdentifier(property.name)||ts.isStringLiteral(property.name)))throw new Error(`FIXTURE_POLICY_CALLBACK_MISSING ${name}`);
    const key=property.name.text;if(Object.hasOwn(result,key))continue;
    if(ts.isPropertyAssignment(property)&&(ts.isArrowFunction(property.initializer)||ts.isFunctionExpression(property.initializer)))result[key]=context.production(`${name}.${key}`);
    else if(ts.isMethodDeclaration(property))result[key]=context.production(`${name}.${key}`);
    else if(ts.isShorthandPropertyAssignment(property))result[key]=context.production(property.name.text);
    else if(ts.isPropertyAssignment(property)&&ts.isIdentifier(property.initializer))result[key]=context.production(property.initializer.text);
    else throw new Error(`FIXTURE_POLICY_CALLBACK_DATA_MISSING ${name}.${key}`);
  }
  return result as T;
}

export function dispatchStatePorts(context:InternalPortContext):StatePort[]{
  const port=<T>(name:string,create:()=>T,close?:(value:T)=>void|Promise<void>):StatePort=>({name,reason:"Complete real service with extracted production callbacks and private fixture storage.",fresh:()=>{
    const value=create();context.state.set(name,value);if(close)cleanups.push(()=>close(value));return value;
  }});
  const required=<T>(name:string):T=>{if(!context.state.has(name))throw new Error(`FIXTURE_SCOPE_UNRESOLVED ${name}`);return context.state.get(name) as T;};
  const skillOwnerSettlement = createOwnerSettlementRegistry();
  // index.ts:22489/22501: owedDeliveries is built over the same owedRoutineDeliveries Set the closure reads, so both ports return one Set
  // (this later port wins over the generic empty Set of index-ports.ts, as skillSetupFlights does)
  const owedRoutineDeliveries = new Set<string>();
  return[
    port("stepRows", () => new StepRows()),
    port("handOvers", () => new HandOvers(callbacks<ConstructorParameters<typeof HandOvers>[0]>(context, "handOvers", {}))),
    port("followUpIo", () => callbacks(context, "followUpIo", {})),
    port("skillOwnerSettlement", createOwnerSettlementRegistry),
    port("skillSetupFlights", () => new Set<string>()),
    port("executeSkillSwitch", () => createSkillSwitchExecutor(
      required<ReturnType<typeof createOwnerSettlementRegistry>>("skillOwnerSettlement"),
      { automatic: context.production("skillAutomaticPolicy"), owner: context.production("skillOwnerPolicy") },
    )),
    port("cardMilestones",()=>new Map<string,number>()),
    // 1.0.22 presence-restart: the module-level owner presence and the restart-keep state are real instances/containers
    // (no warm pool is wired in the fixture, so presence has no away listeners); appClosing starts open as at boot.
    port("ownerPresence",()=>createOwnerPresence()),
    port("ownerTurnPresence",()=>new Map<string,()=>void>()),
    port("ownerTurnsKeptForNextStart",()=>new Set<string>()),
    port("preparationHolds",()=>new Set<string>()),
    port("startsKeptAtClose",()=>new Set<string>()),
    port("queuedOwnerStartsPending",()=>new Map<string,{botId:string;seqs:number[]}>()),
    port("ownerSendsStarting",()=>new Map<number,string>()),
    port("appClosing",()=>false),
    port("ROOM_START_END_WAIT_MS",()=>indexSourceData("ROOM_START_END_WAIT_MS")),
    port("ENGINE_START_WAIT_MS",()=>indexSourceData("ENGINE_START_WAIT_MS")),
    port("ledgerLeasesByAdmission",()=>new WeakMap<object,unknown>()),
    port("ledgerProviderInstances",()=>new WeakMap<object,string>()),
    port("recallWaits",()=>new Map<string,AbortController>()),
    // CHIEF-TRIAGE-1023: the real proposal store over this fixture's store; patchClosed is the production callback from index.ts.
    port("triageRefs",()=>new TriageRefs(Date.now)),
    port("triageProposals",()=>new TriageProposals(callbacks<ConstructorParameters<typeof TriageProposals>[0]>(context,"triageProposals",{
      now:Date.now,chiefBinding:triageChiefBinding(context.store,isWorkspaceChief),
    }))),
    // design1019-approval-attention: the module-level attention service is the real cardAttention, its ports the
    // production callbacks selected from index.ts (never the initializer); scopes and cards live in this fixture only.
    port("approvalAttention",()=>cardAttention(callbacks<Parameters<typeof cardAttention>[0]>(context,"approvalAttention",{}))),
    // 1.0.20 stop-chip: the module-level owner Stop terminal is the real createOwnerStopTerminals with the production callbacks from index.ts.
    port("stopWithoutEngineTurn",()=>createOwnerStopTerminals(callbacks<Parameters<typeof createOwnerStopTerminals>[0]>(context,"stopWithoutEngineTurn",{}))),
    port("followUpIo", () => callbacks(context, "followUpIo", {})),
    port("skillOwnerSettlement", () => skillOwnerSettlement),
    port("executeSkillSwitch", () => createSkillSwitchExecutor(skillOwnerSettlement, {
      automatic: context.production("skillAutomaticPolicy"),
      owner: context.production("skillOwnerPolicy"),
    })),
    port("limitApplications",()=>new LimitApplications(context.database)),
    // R15G gg-slice: module state the dispatch closure reads since this fixture was written; each is the index.ts initializer's
    // real class (or undefined where production starts unset), its callbacks the production ones selected from index.ts, its files in this fixture.
    port("libraryProposalService",()=>undefined),
    port("owedRoutineDeliveries",()=>owedRoutineDeliveries),
    // the web-read state the internal routes read (index.ts:1704, :2424-2426): the real watcher over this fixture's loaded config, the real
    // result ledger asking the fixture's real capability registry, the real test seam (unset outside its own suite) and guard
    // the watcher arms accessors on the config it watches; the fixture's cfg case port admits plain data only, so it watches its own
    // loadConfig() of the same isolated installation (no case writes settings, so its epoch stays at production's start, 0)
    port("webReadEpochNow",()=>{const read=loadConfig();return watchWebReadInputs(read,()=>webReadEnabledFor(read));}),
    port("webResults",()=>new WebResults(threadId=>(context.state.get("internalCapabilities") as InternalCapabilities).activeGeneration(threadId))),
    port("webReadFixture",()=>webReadTestSeam()),
    port("webReadGuard",()=>{const fixture=required<ReturnType<typeof webReadTestSeam>>("webReadFixture");return (guard=>fixture?.unready?{...guard,ready:false}:guard)(createGuard(fixture?.seams));}),
    // module flags and memos at their index.ts initial values (computerToolAsked :2490, catalogSearchMemo/Epoch :32586)
    port("computerToolAsked",()=>false),
    port("switchingDriver",()=>false),
    port("catalogSearchMemo",()=>null),
    port("catalogSearchEpoch",()=>0),
    port("engineSignInResume",()=>new EngineSignInResume()),
    port("confirmedStopTurns",()=>new PendingTurnKeys()),
    port("stopCloseDenied",()=>new PendingTurnKeys()),
    port("roomEngineAsked",()=>new WeakSet()),
    port("acpBriefStreaks",()=>new GatewayBusyStreaks()),
    port("remoteControl",()=>new RemoteControl(context.dataDir)),
    port("reloadEnded",()=>new ReloadEndedTurns(callbacks<ConstructorParameters<typeof ReloadEndedTurns>[0]>(context,"reloadEnded",{
      generation:databaseGeneration,isBusy:isDatabaseBusy,waitGate:awaitWriterGateForeground, // the database.ts imports index.ts passes
    }))),
    port("libraryRollbackStore",()=>callbacks<LibraryProposalDeps["store"]>(context,"libraryRollbackStore",{})),
    // H67 Concierge offer: the module-level deps are the real object literal, every member the production callback selected from index.ts.
    port("conciergeOfferDeps",()=>callbacks<ConciergeOfferDeps>(context,"conciergeOfferDeps",{})),
    // H68 day watch, which the Concierge deps read: the real object literal's callbacks, its state file in this fixture's data directory (index.ts DAY_WATCH_FILE).
    port("dayWatchDeps",()=>callbacks<DayWatchDeps>(context,"dayWatchDeps",{})),
    port("DAY_WATCH_FILE",()=>join(context.dataDir,"day-watch.json")),
    port("SETUP_ROUTINE_TEMPLATES",()=>indexSourceData("SETUP_ROUTINE_TEMPLATES")),
    // TURNKEEP kept-notebook passes and W17 unproven Stop turns, at their index.ts initial values (empty).
    port("keptForgetWords",()=>new WeakMap()),
    port("keptForgetHolds",()=>new WeakMap()),
    port("keptForgetNotebooks",()=>new Map()),
    port("keptNotebookPasses",()=>new Set()),
    port("keptUnconfirmed",()=>new Map()),
    port("unprovenStopTurns",()=>new Map()),
    // prod4 stopped-setup teardown receipts, at their index.ts initial value (empty).
    port("stoppedSetupTeardowns",()=>new WeakMap()),
    port("owedDeliveries",()=>createOwedDeliveries(callbacks<Parameters<typeof createOwedDeliveries>[0]>(context,"owedDeliveries",{redact:redactSecretsForSink}),owedRoutineDeliveries)),
    // L5H results chat: the module-level host is the real object literal, every member the production callback selected from index.ts.
    port("eventResultHost",()=>callbacks<EventResultHost>(context,"eventResultHost",{})),
    // claimsmalls Stop settlement: finishDirectAttemptEffects retries a generation's owed writes by a real Set, wakes the
    // queued sends through the real guarded writer over the extracted drainQueuedSends, and asks the real deletion service
    // (production callbacks, this fixture's data directory and database) whether the thread is being deleted.
    port("directEffectRetries",()=>new Set<string>()),
    // The once-per-start look at what an earlier run left waiting (index.ts sortLeftovers): not yet taken, as at production's module load, and its real time bound.
    port("leftoversSorted",()=>false),
    port("LEFTOVER_SEND_MS",()=>indexSourceData("LEFTOVER_SEND_MS")),
    // The strict level of an automation's work whose own level is not known (index.ts handoffBy).
    port("ASKS",()=>indexSourceData("ASKS")),
    port("wakeAfterDirectCleanup",()=>guardedWriter("direct-attempt-cleanup",context.production("drainQueuedSends"))),
    port("conversationDeletions",()=>new ConversationDeletions(callbacks<ConstructorParameters<typeof ConversationDeletions>[0]>(context,"conversationDeletions",{
      dataDir:context.dataDir,database:context.database,bootSettled,
    })),deletions=>deletions.dispose()),
    port("DELETION_HOLD_WAIT_MS",()=>indexSourceData("DELETION_HOLD_WAIT_MS")),
    port("storageAttachmentList",()=>new AttachmentList(callbacks<ConstructorParameters<typeof AttachmentList>[0]>(context,"storageAttachmentList",{
      dir:join(context.dataDir,"attachments"),database:context.database,
    }))),
    port("ownerLimitContinuations",()=>new OwnerLimitContinuations(context.production("ownerLimitSnapshotCurrent"))),
    // A limit switch its engine turned down: the start-failure path reaches the way back and the next resend. Each at its index.ts initial
    // value: empty containers, the real sequencer, admission and unread-steer classes, and one symbol of this fixture.
    port("birthStates",()=>new Map()),
    port("refusedBackups",()=>new Map()),
    port("limitCardPhoneCarry",()=>new Map<string,boolean>()),
    port("failoverPhoneCarry",()=>new Map<string,boolean>()),
    port("sendSequencer",()=>new SendSequencer()),
    port("sendsInFlight",()=>new Set<Promise<unknown>>()),
    port("threadAdmission",()=>new ThreadAdmission()),
    port("PHONE_IDLE_ENTRY",()=>Symbol("phone idle entry")),
    port("pendingUnreadSteers",()=>new PendingUnreadSteers()),
    port("uncertainSteers",()=>new Map()),
    port("routineRequestSourceSchema",()=>indexSourceData("routineRequestSourceSchema")),
    port("routineRequestEnvelopeSchema",()=>indexSourceData("routineRequestEnvelopeSchema")),
    port("webhookRequestEnvelopeSchema",()=>indexSourceData("webhookRequestEnvelopeSchema")),
    port("botOutsideWrites",()=>new BotOutsideWrites(context.store,turnOutsideRead,{
      settled:context.production("botOutsideWrites.settled"),
      reviewNeeded:context.production("botOutsideWrites.reviewNeeded"),
      reviewed:context.production("botOutsideWrites.reviewed"),
      dropped:context.production("botOutsideWrites.dropped"),
      dispatch:context.production("botOutsideWrites.dispatch"),
      validate:context.production("botOutsideWrites.validate"),
    })),
    port("setupAtSettle",()=>new SetupAtSettle(required<BotOutsideWrites>("botOutsideWrites").ledger)),
    port("unifiedBrowser",()=>new UnifiedBrowserController(callbacks<ConstructorParameters<typeof UnifiedBrowserController>[0]>(context,"unifiedBrowser",{
      stateFile:join(context.dataDir,"browser-control.json"),ownerMigration:{realm:"original-installation",cloudHome:false},
      createNative:()=>{throw new Error("FIXTURE_IO_NOT_CONFIGURED native browser");},
    } satisfies Partial<ConstructorParameters<typeof UnifiedBrowserController>[0]>)),value=>value.close()),
    port("browserChoices",()=>new BrowserModeTransition(callbacks<ConstructorParameters<typeof BrowserModeTransition>[0]>(context,"browserChoices",{
      lifecycle:required<BrowserLifecycleGate>("browserLifecycle"),sessions:required<UnifiedBrowserController>("unifiedBrowser").sessionGate,
    }))),
  ];
}
