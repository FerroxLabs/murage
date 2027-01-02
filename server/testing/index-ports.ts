// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// Owner: sc-safety fixture state. index.ts owns production writers and callbacks.
import { AsyncLocalStorage } from "node:async_hooks";
import { ShellSessionRegistry } from "../shell-session-state.ts";
import { SleepClock } from "../sleep-clock.ts";
import { OwnerFirstGate } from "../owner-first.ts";
import { RepeatDetector } from "../repeat-detector.ts";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { DATA_DIR, loadConfig, loadProfileSubject } from "../config.ts";
import { devDesktopSecretOffered } from "../sse-visibility.ts";
import { MAX_COORDINATION_DEPTH } from "../coordination-budget.ts";
import { SPAWNED_PROXIES } from "../proxy-paths.ts";
import { SIGN_IN_RESUME_SEND_PREFIX } from "../send-store.ts";
import { APP_CLOSED_STOP_REASON } from "../room-requests.ts";
import { BusyResends } from "../gateway-busy-resend.ts";
import { GatewayBusyStreaks } from "../gateway-busy-repeat.ts";
import { SetupChecklist } from "../setup.ts";
import { McpGrants } from "../mcp-grants.ts";
import { afterEach } from "vitest";
import { InternalCapabilities } from "../internal-capabilities.ts";
import { Store } from "../store.ts";
import { ProviderRegistry } from "../harness/registry.ts";
import { executionStore, setExecutionStore } from "../execution-audience.ts";
import { heldTerminalSourceNames, indexSourceData } from "./internal-source-data.ts";
import { EngineSignInOwed } from "../engine-signin-owed.ts";
import { createSelfHealGate } from "../memory/selfheal-1021.ts";
import { PendingTurnKeys } from "../fold-steps.ts";
import { mergeOutputRoots } from "../memory/replay-lineage.ts";
import type { InternalPortContext } from "./internal-port-context.ts";
import { isInternalPortContext } from "./internal-authority-fixture.ts";
import { type StatePort } from "./source-extract.ts";
import { registerPortConstructor } from "./port-integrity.ts";
import { offlineInternalServicePorts } from "./internal-offline-service-ports.ts";
import { compositeFixturePorts, closeCompositeFixturePorts } from "./internal-composite-ports.ts";
import { providerFixturePorts, closeProviderFixturePorts } from "./internal-provider-ports.ts";
import { dispatchStatePorts, closeDispatchStatePorts } from "./internal-dispatch-state-ports.ts";
import { extraFixturePorts, closeExtraFixturePorts } from "./internal-extra-ports.ts";
import { policyFixturePorts, closePolicyFixturePorts } from "./internal-policy-ports.ts";
import { ancillaryFixturePorts, closeAncillaryFixturePorts } from "./internal-ancillary-ports.ts";
import { runtimeFixturePorts, closeRuntimeFixturePorts } from "./internal-runtime-ports.ts";
import { database } from "../database.ts";
import { initializeInternalFixtureDatabase } from "./internal-database-fixture.ts";
export { initializeInternalFixtureDatabase } from "./internal-database-fixture.ts";

registerPortConstructor(ShellSessionRegistry);
registerPortConstructor(InternalCapabilities);
registerPortConstructor(AsyncLocalStorage);
registerPortConstructor(SleepClock);
registerPortConstructor(OwnerFirstGate);
registerPortConstructor(RepeatDetector);
registerPortConstructor(ProviderRegistry);
registerPortConstructor(PendingTurnKeys);
// Explicit pure schema constructor. Execute its current production AST, with
// the real zod import, instead of accepting a case's validator replacement.
const fixtureStores = new Set<Store>();
const indexStatePorts = new WeakSet<object>();
export const isIndexStatePort = (port: StatePort): boolean => indexStatePorts.has(port);
const fixtureRegistries = new Set<ProviderRegistry>();
afterEach(async () => {
  const failures: unknown[] = [];
  for (const store of fixtureStores) try { store.stopSeqStamps(); } catch (error) { failures.push(error); }
  fixtureStores.clear();
  for (const registry of fixtureRegistries) try { await registry.disposeAll(); } catch (error) { failures.push(error); }
  fixtureRegistries.clear();
  for (const close of [closeCompositeFixturePorts,closeDispatchStatePorts,closeExtraFixturePorts,closeProviderFixturePorts,closePolicyFixturePorts,closeAncillaryFixturePorts,closeRuntimeFixturePorts]) {
    try { await close(); } catch (error) { failures.push(error); }
  }
  if (failures.length) throw new AggregateError(failures,"FIXTURE_SERVICE_CLEANUP_FAILED");
});

export function realStore(): Store {
  const previous = executionStore();
  try { initializeInternalFixtureDatabase(database()); const store = new Store(undefined,undefined,true);store.bots=[];store.groups=[];fixtureStores.add(store);return store; }
  finally { setExecutionStore(previous); }
}

/** No configured provider means no child process; registry behavior stays real. */
export function realProviderRegistry(): ProviderRegistry {
  const registry = new ProviderRegistry([]); fixtureRegistries.add(registry); return registry;
}

/** Explicit fixture declarations, never evaluated index source initializers.
 * Empty authority registries are seeded only through real production writers.
 * Pure functions are source-extracted and never replaced by these state ports. */
export function freshIndexPorts(context?: InternalPortContext): StatePort[] {
  if(context && !isInternalPortContext(context)) throw new Error("FIXTURE_CONTEXT_REFUSED");
  const maps = [
    "routineWorkers", "pendingRoomHolds", "inlineAnswers",
    "followUpStops", "routineStartLevels", "pressedFor", "signInNext", "signInRunning", "followUpsSeen",
    "roomStopRequests", "birthStates",
    "answersInFlight", "liveSubtasks", "routinePublicationWaiters", "stopHitByRequest", "terminalPublications",
    "internalTurnOwners", "internalResponseBindings", "decisionAuthorities", "decisionProvenance", "ownerContinuationProvenance", "ownerRaisedSecretCards",
    "decisionBotLevels", "decisionRequestTargets", "decisionRecoveryContexts", "decisionRecoveryByGeneration", "turnRequestByGeneration",
    "turnEngineByThread", "routineWakeByTurn", "routinePeerSources", "roomTurnRequests",
    "refusedLeases", "admittedLedgerLeases", "memoryDispatches", "botTurnOrigins",
    "ownerSurfacesByThread", "decisionLevelWork", "decisionSharedSaves", "decisionWakeSaves",
    "decisionQueuePorts", "decisionQueueSyncRemovers", "directTurnDispatchClaims", "directTurnCancellationProofs", "coordinationSlots", "guestBrowserBindings",
    "userChromeProxies", "userChromeForgetting", "userChromeClosing", "browserCapabilitiesByThread",
    "lateMemoryRedispatches", "lateRebuildWatches", "refusedBeforeHandback", "routineRunByTurn",
    "ownerStartedRuns", "ownerOwnStartRuns", "seatWaitRunByTurn", "callRunByTurn", "syncAskRequests",
    "limitSuccessors", "limitActiveDispatches", "limitDispatches",
    "sessionAudienceByThread", "legacyToolNamesByThread", "generatedImagesByTurn", "computerControlRevision",
    "boxBindings", "turnOutputRoots", "roomSeqs", "groupTurnOperations",
    "groupGoalCoordinatorTurns", "askMessageByRequest", "pendingRoomStops", "unattendedBots",
    "conversationCeilings", "admittedRoutineCeilings", "turnCwdByThread", "turnDriverByThread",
    "localVmThreadTargets", "localVmActiveThreads", "activeVpsThreads", "localVmIdles",
    "roomLiveTurns", "settledScreenHashes", "groupQueues", "roomRounds",
    "roomTurnClaims", "deferredRoomClaims", "roomRoots", "roomRequestFrames",
    "projectUsagePending", "projectUsageTurns", "mcpRejectedBearer", "mcpRefusedScope", "mcpLinkEpoch", "pendingSecretResumes",
    "delegationWatch", "screenPollers", "pendingConnectorResumes", "pendingBrowserCapabilityRevocations",
    "roomRetainedMemory", "taskAllowanceSuggestions", "phoneDispatchFacts", "hostComputerThreads",
    "unifiedBrowserThreads", "extensionBrowserThreads", "turnBrowsers",
    "directAttemptBatches", "turnUsage", "vpsRelayBindings",
    "turnRefusalNotes", "awaitingHandback", "pendingRoomTurnRequests", "unifiedBrowserBindings",
    "pendingUnifiedBrowserBindings",
    "stopInterrupts", "stopAskedInterrupts", "recallWaits", "refusedLeaseTerminals",
    "roomLedgerRefusalNotes", "deferredRefusalNotes",
    "memoryLineLatch",
    // dispatch closure state added since the fixture was written (R15G gg-slice): each an empty Map at index.ts module load
    "failedSendSettles", "noIdRetiresPending", "chromeWaitNotes", "heldHandoffs", "handoffOwedBaseline", "ownerDirectRuns",
    "unconfirmedStoppedHandoffs", "memcoreRoomSessionMembers",
    // dispatch closure state added by the Projects line and the direct-run input tracking: each an empty Map at index.ts module load
    "directRunInputs", "engineStopNoted", "projectHandoffs",
    "stoppedLimitChats",
    // the one automatic Flux busy resend (12fab26744) and the Flux access waits its digest reads: each an empty Map at module load
    "busyInputs", "busyCandidates", "busyDeletionHolds", "fluxAccessPending", "fluxAccessDispatches",
  ];
  const sets = [
    "waitingPresses",
    "ledgerRefusalAwaitingHandback", "refusedTerminalDecisions",
    "outsideFlights", "owedRoutineDeliveries", "queuedRoutineDeliveries", "toolStartedTurns",
    "cappedRoomRoots", "reportedUnconfirmedDirectStops", "desktopActionCalls", "desktopActionWithdrawn", "userChromeConnected", "rebindAfterHold", "lastResortMessages",
    "stillWaitingNoted", "sseClients",
    "imagesNotSentNoted", "routineOriginThreads", "localVmLifecycleBusy", "checkpointRestoreLeases",
    "outsideWorkMarks", "heldDispatches", "heldScans", "askerWakeRetry", "delegationRetryBots",
    "finalizingDelegations", "deferredDelegationRetries", "leadAtDispatch", "sharedApprovedRequests", "heldScanAgain",
    "pageLockNoted", "archivingBots", "skillSetupFlights",
    "restartStoppedSends", "roomRequestEndsWaiting", "roomSettlesWaiting",
  ];
  const weakmaps = [
    "handOverStops",
    "endedLeaseTurns",
    // The real ledger-admission writer owns every completion source entry.
    "ledgerCompletionSources", "ledgerLeasesByAdmission", "ledgerProviderInstances",
    "noIdRefusalsRetired", "noIdRetries", "owedRefusalWrites", "lateTurnsOfMessage",
    "internalCallers", "remoteResponses", "routeNames", "decisionHttpProofs",
    "directConversationGenerations", "freshReplayConfirmations",
    "keptForgetWords", "keptForgetHolds",
    // N5: the real direct-dispatch writer marks each engine command's ledger lease.
    "dispatchedEngineCommands",
    "titleViewers",
  ];
  const weaksets = [
    "foreignResponses", "settledRefusedLeases", "ownerStartedAdmissions",
    // train7 fd5101fb59a: engine-change Stop marks, an empty WeakSet at index.ts module load
    "engineChangeStoppedRuns",
    // H204p a887b6a604: refused leases whose owner send is told to restart Murage, an empty WeakSet at index.ts module load
    "restartOnlyLeases",
  ];
  const ports: StatePort[] = [
    ...["refusalStopJoins", "refusalStopGenerations", "confirmedStopGenerations", "stopCloseDenied"].map(name => ({ name, fresh: () => new PendingTurnKeys(), reason: "Real bounded production Stop join state; seeded only by extracted writers." })),
    { name: "shellSessions", fresh: () => new ShellSessionRegistry(), reason: "Real production shell session registry; no prepared shell authority." },
    { name: "busyResends", fresh: () => new BusyResends(), reason: "Real production busy resend queue (12fab26744), empty: no resend is scheduled." },
    { name: "gatewayBusyStreaks", fresh: () => new GatewayBusyStreaks(), reason: "Real production Flux busy streak counter, empty." },
    { name: "setup", fresh: () => new SetupChecklist(), reason: "Real production setup checklist over the fixture's isolated data folder." },
    { name: "mcpGrants", fresh: () => new McpGrants(DATA_DIR), reason: "Real production MCP grant store over the fixture's isolated data folder; no grant is prepared." },
    { name: "ROOM_LEDGER_REFUSAL_NOTES_MAX", fresh: () => indexSourceData("ROOM_LEDGER_REFUSAL_NOTES_MAX"), reason: "The unchanged production refusal-note bound." },
    { name: "MEMORY_LINE_LATCH_MAX", fresh: () => indexSourceData("MEMORY_LINE_LATCH_MAX"), reason: "The unchanged production memory-line latch bound." },
    {name:"cfg",fresh:loadConfig,reason:"Actual isolated configuration I/O; available before any optional service is constructed."},
    {name:"routineRequestSourceSchema",fresh:()=>indexSourceData("routineRequestSourceSchema"),reason:"Real zod schema constructed from the current selected production initializer; no case validator is accepted."},
    ...offlineInternalServicePorts(context),
    ...runtimeFixturePorts(),
    {name:"bindDecisionQueueSync",fresh:()=>undefined,reason:"Production starts without the optional background queue synchronizer."},
    { name: "dataWritersStopped", fresh: () => false, reason: "Production's initial writer state in a private running installation." },
    { name: "inboxChangedTimer", fresh: () => null, reason: "No inbox flush timer has been scheduled in this case." },
    { name: "lastPushBadge", fresh: () => 0, reason: "Production's initial push badge counter." },
    { name: "fuigoCustodyUnresolved", fresh: () => 0, reason: "Production's boot value: no custody file exists in any shipped build (O1 m2 S1a F1/F3), so the D1.6 admission fence stays open." },
    { name: "startupRoutine", fresh: () => "none", reason: "Initial routine state before discovery at startup." },
    { name: "routineDispatchOpen", fresh: () => false, reason: "Routine dispatch remains closed until the real lifecycle opens it." },
    { name: "ROUTINE_RESULT_PUBLICATION_WAIT_MS", fresh: () => indexSourceData("ROUTINE_RESULT_PUBLICATION_WAIT_MS"), reason: "Production's exact bounded result-publication wait." },
    ...["typedNow", "hostToolList"].map(name => ({ name, fresh: () => undefined, reason: "Initially unset until the first send or tool refresh." })),
    ...["waitingForSignIns", "noticesUnavailable"].map(name => ({ name, fresh: () => false, reason: "No pending sign-in or failed notice at startup." })),
    { name: "recentBuiltInSignInWall", fresh: () => undefined, reason: "No built-in engine sign-in page has opened at startup." },
    { name: "owedWhileFull", fresh: () => 0, reason: "No failed settlements at startup." },
    { name: "leftBehindAnswers", fresh: () => undefined, reason: "The production reader fills its own answer cache on first use." },
    { name: "threadDepsCache", fresh: () => undefined, reason: "Production's initially uninitialized dependency cache." },
    { name: "unresolvedFrameDrops", fresh: () => 0, reason: "Production-default scoped stream diagnostic counter." },
    { name: "ROUTINE_WEEKDAY_NAMES", fresh: () => indexSourceData("ROUTINE_WEEKDAY_NAMES"), reason: "Production's literal weekday names." },
    // rel/1023: module-level state of H's engine sign-in, self-heal and room-memory lines and of the winterry first-response clock; each was an unresolved
    // fixture scope once both lines were merged (FIXTURE_SCOPE_UNRESOLVED): the unchanged production initializers, no case value.
    { name: "ROOM_STORED_MEMORY_LAYERS", fresh: () => new Set(["memory", "team-brief", "skills-index", "project-brief"]), reason: "Production's literal stored-memory layer names (index.ts ROOM_STORED_MEMORY_LAYERS)." },
    { name: "ROOM_ROUTINE_TURN_KINDS", fresh: () => new Set(["schedule", "manual", "webhook"]), reason: "Production's literal routine turn kinds (index.ts ROOM_ROUTINE_TURN_KINDS)." },
    { name: "TURN_FIRST_RESPONSE_MS", fresh: () => 5 * 60_000, reason: "Production's first-response clock without the environment override (index.ts TURN_FIRST_RESPONSE_MS)." },
    { name: "engineSignInOwed", fresh: () => new EngineSignInOwed(), reason: "Fresh real owed-sign-in registry; no sign-in is owed at boot." },
    { name: "selfHeal", fresh: () => createSelfHealGate(), reason: "Fresh real self-heal gate; nothing has run in this case." },
    { name: "mergeRoots", fresh: () => mergeOutputRoots, reason: "Identity-equal real imported lineage merge alias, without substituting its implementation." },
    { name: "browserSitesStore", fresh: () => undefined, reason: "Production's initially absent lazy browser-sites store; the real extracted browserSites function creates its complete class when used." },
    { name: "browserSitesFile", fresh: () => join(DATA_DIR, "browser-extension", "sites.json"), reason: "Real browser-sites state path in the isolated Vitest installation." },
    { name: "MAX_COMMS_DEPTH", fresh: () => MAX_COORDINATION_DEPTH, reason: "Real production coordination limit alias." },
    { name: "GROUP_GOAL_WAIT_MAX_MS", fresh: () => indexSourceData("GROUP_GOAL_WAIT_MAX_MS"), reason: "Real default goal wait limit for fixture without environment overrides." },
    { name: "agentsProxyPath", fresh: () => SPAWNED_PROXIES.agents, reason: "Real resolved production proxy path; fixture never starts a proxy." },
    { name: "phoneProxyPath", fresh: () => SPAWNED_PROXIES.phone, reason: "Real resolved production proxy path; fixture never starts a proxy." },
    { name: "CONNECTOR_TOOLS_CACHE_DIR", fresh: () => join(DATA_DIR, "connector-tools-cache"), reason: "Cache path in the isolated Vitest installation." },
    // Module-level boot values the dispatch closure reads: the unchanged production initializers, no case value.
    { name: "bootAt", fresh: () => Date.now(), reason: "Production's server start time (index.ts bootAt), taken when the fixture installation starts." },
    { name: "serverStartedAt", fresh: () => Date.now(), reason: "Production's server start time (index.ts serverStartedAt, train7 f54b786acbb), taken when the fixture installation starts." },
    { name: "chiefTransferRef", fresh: () => null, reason: "Production's boot value: no Chief transfer is in progress." },
    { name: "profileSubject", fresh: () => loadProfileSubject(true), reason: "Real profile subject I/O in the isolated Vitest installation, as a writable production boot runs it." },
    { name: "devMacCua", fresh: () => process.platform === "darwin" && devDesktopSecretOffered(), reason: "The unchanged production initializer (index.ts devMacCua)." },
    { name: "MEMBER_BUSY_REFUSALS", fresh: () => indexSourceData("MEMBER_BUSY_REFUSALS"), reason: "Production's literal member-busy refusal reasons." },
    { name: "HOST_WEB_TOOL", fresh: () => indexSourceData("HOST_WEB_TOOL"), reason: "Production's literal host web tool pattern." },
    { name: "OWNER_DESKTOP_ONLY", fresh: () => "owner-desktop", reason: "Production's sender context for a failure whose parent message is gone." },
    { name: "fenceNoticeDirectory", fresh: () => join(DATA_DIR, "fence-notices"), reason: "Notice path in the isolated Vitest installation." },
    ...maps.map(name => ({ name, fresh: () => new Map(), reason: "Fresh per-case Map; real production writers own all entries." })),
    ...sets.map(name => ({ name, fresh: () => new Set(), reason: "Fresh per-case Set; real production writers own all entries." })),
    ...weakmaps.map(name => ({ name, fresh: () => new WeakMap(), reason: "Fresh per-case WeakMap; real production writers own all entries." })),
    ...weaksets.map(name => ({ name, fresh: () => new WeakSet(), reason: "Fresh per-case WeakSet; real production writers own all entries." })),
    { name: "store", fresh: context ? () => context.store : realStore, reason: "The binding's complete real Store; never reconcile an unrelated empty roster over its retained ledger." },
    { name: "registry", fresh: realProviderRegistry, reason: "Full real provider registry without configured providers or spawned engines." },
    { name: "internalCapabilities", fresh: () => new InternalCapabilities(), reason: "Real capability registry; real begin/mint operations only." },
    { name: "repeats", fresh: () => new RepeatDetector({thresholds:indexSourceData("repeats.thresholds"),maxKeysPerThread:indexSourceData("repeats.maxKeysPerThread")}), reason: "Real repeat detector with actual production configuration." },
    { name: "decisionServiceContext", fresh: () => new AsyncLocalStorage(), reason: "Fresh decision request context, no top-level I/O." },
    { name: "proposalAuthorityScope", fresh: () => new AsyncLocalStorage(), reason: "Fresh project_propose authority scope; set only by the real propose route." },
    { name: "decisionServiceAuthorities", fresh: () => new AsyncLocalStorage(), reason: "Fresh real service-authority context matching the current production producer; no preseeded authority." },
    { name: "automaticSkillSwitchSettlement", fresh: () => new AsyncLocalStorage(), reason: "Fresh server-only skill settlement provenance; only the real automatic acceptance writer enters its scope." },
    { name: "providerConfigBusy", fresh: () => false, reason: "Fresh per-case primitive state with the production default." },
    { name: "routines", fresh: () => null, reason: "Fresh per-case primitive state with the production default." },
    { name: "hostControlRevision", fresh: () => 0, reason: "Fresh per-case primitive state with the production default." },
    { name: "AUTOMATION_PROPOSAL_REFUSED", fresh: () => indexSourceData("AUTOMATION_PROPOSAL_REFUSED"), reason: "Fresh per-case primitive state with the production default." },
    { name: "MAX_WORKSPACE_BOTS", fresh: () => indexSourceData("MAX_WORKSPACE_BOTS"), reason: "Fresh per-case primitive state with the production default." },
    { name: "mcpConfigBusy", fresh: () => false, reason: "Fresh per-case primitive state with the production default." },
    { name: "ASK_USER_REFUSED", fresh: () => indexSourceData("ASK_USER_REFUSED"), reason: "Fresh per-case primitive state with the production default." },
    { name: "ASK_USER_SHOWN", fresh: () => indexSourceData("ASK_USER_SHOWN"), reason: "Fresh per-case primitive state with the production default." },
    { name: "cloudHome", fresh: () => false, reason: "Explicit closed-installation I/O configuration; no live service or listener." },
    { name: "providerFleetReady", fresh: () => true, reason: "Fresh per-case primitive state with the production default." },
    { name: "cloudEmailSaveMeta", fresh: () => undefined, reason: "The desktop fixture has no Cloud email save acknowledgement; production initializes this optional state absent." },
    { name: "cloudEmailStore", fresh: () => false, reason: "Explicit closed-installation I/O configuration; no live service or listener." },
    { name: "lastSeq", fresh: () => 0, reason: "Fresh per-case primitive state with the production default." },
    { name: "turnDispatchClosed", fresh: () => false, reason: "Fresh per-case primitive state with the production default." },
    { name: "REQUEST_ENDED_LINE", fresh: () => indexSourceData("REQUEST_ENDED_LINE"), reason: "Fresh per-case primitive state with the production default." },
    { name: "MURAGE_NOT_STARTED_LINE", fresh: () => indexSourceData("MURAGE_NOT_STARTED_LINE"), reason: "Production's literal not-started line (1.0.20 T1/B2)." },
    { name: "MURAGE_INTERNAL_CODES", fresh: () => indexSourceData("MURAGE_INTERNAL_CODES"), reason: "Production's literal list of Murage's own setup codes, read from the source; never an empty or case-supplied set." },
    { name: "coordinationDrainScheduled", fresh: () => false, reason: "Fresh per-case primitive state with the production default." },
    { name: "coordinationDrainCursor", fresh: () => "", reason: "Fresh per-case primitive state with the production default." },
    { name: "localVmImageBusy", fresh: () => false, reason: "Fresh per-case primitive state with the production default." },
    { name: "localVmModeChangeBusy", fresh: () => false, reason: "Fresh per-case primitive state with the production default." },
    // L5H results chat (event-results.ts): the minute pass flags, the unwired ResultAudiencePort and the lazy per-database caches start as production does.
    { name: "eventResultPassBusy", fresh: () => false, reason: "Fresh per-case primitive state with the production default." },
    { name: "eventResultReplayRequested", fresh: () => false, reason: "Fresh per-case primitive state with the production default." },
    { name: "resultAudiencePort", fresh: () => undefined, reason: "Production starts with no ResultAudiencePort wired (a desktop home routes without one)." },
    { name: "eventResultsCache", fresh: () => null, reason: "Production's initially empty lazy EventResults cache; the real extracted eventResults() builds it over the case database." },
    { name: "appTriggerStoreCache", fresh: () => null, reason: "Production's initially empty lazy AppTriggerStore cache; the real extracted appTriggerStore() builds it over the case database." },
    ...["TURN_STALL_MS", "TURN_HEARTBEAT_ONLY_MS"].map(name => ({name,fresh:()=>indexSourceData(name as "TURN_STALL_MS" | "TURN_HEARTBEAT_ONLY_MS"),reason:"Actual production watchdog bounds."})),
    { name: "TURN_REFUSAL_NOTES_MAX", fresh: () => indexSourceData("TURN_REFUSAL_NOTES_MAX"), reason: "Fresh per-case primitive state with the production default." },
    { name: "ROUTINE_REBUILD_STOPPED", fresh: () => indexSourceData("ROUTINE_REBUILD_STOPPED"), reason: "Fresh per-case primitive state with the production default." },
    { name: "slackRequiresRevoke", fresh: () => false, reason: "Fresh per-case primitive state with the production default." },
    { name: "slackOperationBusy", fresh: () => false, reason: "Fresh per-case primitive state with the production default." },
    { name: "discordRequiresRevoke", fresh: () => false, reason: "Fresh per-case primitive state with the production default." },
    { name: "discordOperationBusy", fresh: () => false, reason: "Fresh per-case primitive state with the production default." },
    { name: "roomClock", fresh: () => 0, reason: "Fresh per-case primitive state with the production default." },
    { name: "ROOM_TURN_REVOKED_BEFORE_DISPATCH", fresh: () => indexSourceData("ROOM_TURN_REVOKED_BEFORE_DISPATCH"), reason: "Fresh per-case primitive state with the production default." },
    { name: "MAX_GROUP_HOPS", fresh: () => indexSourceData("MAX_GROUP_HOPS"), reason: "Fresh per-case primitive state with the production default." },
    { name: "SCREEN_MIN_GAP_MS", fresh: () => indexSourceData("SCREEN_MIN_GAP_MS"), reason: "Fresh per-case primitive state with the production default." },
    { name: "SCREEN_POLL_MS", fresh: () => indexSourceData("SCREEN_POLL_MS"), reason: "Fresh per-case primitive state with the production default." },
    { name: "checkingCardsOwed", fresh: () => false, reason: "Fresh per-case primitive state with the production default." },
    { name: "GROUP_GOAL_MAX_WAIT_EXHAUSTIONS", fresh: () => indexSourceData("GROUP_GOAL_MAX_WAIT_EXHAUSTIONS"), reason: "Fresh per-case primitive state with the production default." },
    { name: "telegramHumanBindingId", fresh: () => undefined, reason: "Fresh per-case primitive state with the production default." },
    { name: "slackHumanBindingId", fresh: () => undefined, reason: "Fresh per-case primitive state with the production default." },
    { name: "discordHumanBindingId", fresh: () => undefined, reason: "Fresh per-case primitive state with the production default." },
    { name: "PORT", fresh: () => 0, reason: "Explicit closed-installation I/O configuration; no live service or listener." },
    { name: "HOST_CONSENT_WAIT_MS", fresh: () => indexSourceData("HOST_CONSENT_WAIT_MS"), reason: "Fresh per-case primitive state with the production default." },
    { name: "ASK_BOT_TIMEOUT_MS", fresh: () => indexSourceData("ASK_BOT_TIMEOUT_MS"), reason: "Fresh per-case primitive state with the production default." },
    { name: "ASK_ORIGIN_GRACE_MS", fresh: () => indexSourceData("ASK_ORIGIN_GRACE_MS"), reason: "Fresh per-case primitive state with the production default." },
    { name: "UNATTENDED_TTL_MS", fresh: () => indexSourceData("UNATTENDED_TTL_MS"), reason: "Fresh per-case primitive state with the production default." },
    { name: "GROUP_GOAL_COORDINATOR_GUARD_MS", fresh: () => indexSourceData("GROUP_GOAL_COORDINATOR_GUARD_MS"), reason: "Fresh per-case primitive state with the production default." },
    { name: "IMAGES_NOT_SENT_RECORD_WAIT_MS", fresh: () => indexSourceData("IMAGES_NOT_SENT_RECORD_WAIT_MS"), reason: "Fresh per-case primitive state with the production default." },
    { name: "decisionRecoveryOpen", fresh: () => false, reason: "Fresh per-case primitive state with the production default." },
    { name: "roomEngine", fresh: () => ({}), reason: "Production's empty dispatcher state before room engine initialization." },
    { name: "waitingTeamIncidents", fresh: () => [], reason: "Fresh empty incident queue." },
    { name: "BROWSER_REVOCATION_RETRY_MS", fresh: () => indexSourceData("BROWSER_REVOCATION_RETRY_MS"), reason: "Production retry schedule, fresh per case." },
    { name: "IMAGE_PRESETS", fresh: () => indexSourceData("IMAGE_PRESETS"), reason: "Production's literal preset list." },
    { name: "LEGACY_IMAGE_IDS", fresh: () => indexSourceData("LEGACY_IMAGE_IDS"), reason: "Production's literal legacy identifiers." },
    { name: "AGENTS_NODE_FLAG", fresh: () => indexSourceData("AGENTS_NODE_FLAG"), reason: "Production's literal child environment flag." },
    { name: "PHONE_TICKET", fresh: () => Symbol("phone ticket"), reason: "Fresh unforgeable per-case ticket, minted only by real production writers." },
    { name: "HELD_RUN_ENDED_LINE", fresh: () => indexSourceData("HELD_RUN_ENDED_LINE"), reason: "Production's literal, read from its selected initializer." },
    { name: "HELD_RUN_ENDED", fresh: () => indexSourceData("HELD_RUN_ENDED"), reason: "Production's literal, read from its selected initializer." },
    { name: "HELD_RUN_NOT_LIVE_LINE", fresh: () => indexSourceData("HELD_RUN_NOT_LIVE_LINE"), reason: "Production's literal, read from its selected initializer." },
    { name: "HELD_SENT_ONCE", fresh: () => indexSourceData("HELD_SENT_ONCE"), reason: "Production's literal, read from its selected initializer." },
    ...heldTerminalSourceNames.map(name => ({
      name, fresh: () => indexSourceData(name), reason: "Production's held-terminal code and current or legacy wording.",
    })),
    { name: "SIGN_IN_RESUME_SEND_PREFIX", fresh: () => SIGN_IN_RESUME_SEND_PREFIX, reason: "Real production literal; index.ts imports it from send-store.ts." },
    { name: "APP_CLOSED_STOP_REASON", fresh: () => APP_CLOSED_STOP_REASON, reason: "Real production literal; index.ts imports it from room-requests.ts." },
    { name: "SETUP_RETRY_CODE", fresh: () => indexSourceData("SETUP_RETRY_CODE"), reason: "Production's literal, read from its selected initializer." },
    { name: "REFUSED_TEARDOWN_WAIT_MS", fresh: () => indexSourceData("REFUSED_TEARDOWN_WAIT_MS"), reason: "Production's literal, read from its selected initializer." },
    { name: "MCP_WIPE_HINTS_BODY", fresh: () => indexSourceData("MCP_WIPE_HINTS_BODY"), reason: "Production's literal, read from its selected initializer." },
    { name: "MCP_TOOLS_PLACE", fresh: () => indexSourceData("MCP_TOOLS_PLACE"), reason: "Production's relay settings location, read from its selected initializer." },
    { name: "PENDING_GRANT_FIRST_WAIT_MS", fresh: () => indexSourceData("PENDING_GRANT_FIRST_WAIT_MS"), reason: "Production's literal, read from its selected initializer." },
    { name: "PENDING_GRANT_LATER_WAIT_MS", fresh: () => indexSourceData("PENDING_GRANT_LATER_WAIT_MS"), reason: "Production's literal, read from its selected initializer." },
    { name: "CATALOG_SEARCH_TTL_MS", fresh: () => indexSourceData("CATALOG_SEARCH_TTL_MS"), reason: "Production's literal, read from its selected initializer." },
    { name: "LADDER_OFF_DURING_BIND", fresh: () => Symbol("ladder-off-during-bind"), reason: "Fresh unforgeable per-case marker with production's description; only the bound closure compares it." },
    { name: "STREAM_ID", fresh: () => randomUUID().slice(0, 8), reason: "Fresh random stream identifier with production's shape." },
    ...(context ? dispatchStatePorts(context) : []),
    ...(context ? providerFixturePorts(context) : []),
    ...(context ? ancillaryFixturePorts(context) : []),
    ...(context ? policyFixturePorts(context) : []),
    ...(context ? extraFixturePorts(context) : []),
    ...(context ? compositeFixturePorts(context) : []),
    { name: "sseMetrics", fresh: () => ({ peakPendingBytes: 0, peakClientPendingBytes: 0, backpressureDisconnects: 0, oversizedDisconnects: 0, oversizedScreens: 0, replayFallbacks: 0, rejectedClients: 0 }), reason: "Fresh production-default stream counters." },
  ];
  for (const port of ports) { Object.freeze(port); indexStatePorts.add(port); }
  return ports;
}
