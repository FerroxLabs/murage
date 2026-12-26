import { routeBrowserRead } from "./browser-read-route.ts";
// SPDX-License-Identifier: AGPL-3.0-or-later
// Trusted semantic executor. Model parameters are data, never JavaScript/CDP.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { inspectClosedRoots } from "./browser-extension-dom-inspection.ts";
import { BROWSER_DOCUMENT_GUARD_SOURCE } from "./browser-document-guard.ts";
import { isClipboardInput, isClipboardKeyName } from "../shared/browser-clipboard.ts";
import { COMPOSED_ACTIVE_SOURCE, COMPOSED_HIT_TEST_SOURCE, DESCRIBE_TARGET_SOURCE, HTML_LENGTH_EXPRESSION, HTML_RELEASE_EXPRESSION, htmlSliceExpression, presentedLinkExpression } from "./browser-extension-page-scripts.ts";
import { collectFloorFacts, type FloorFactsExtra, type FloorFactsIo, type FloorTarget } from "./browser-floor-facts.ts";
import { classifyFloor, type FloorFacts, type FloorResult } from "./browser-floor.ts";
import { PAY_PAGE_EXPRESSION, PAY_TEXT } from "./pay-card-text.ts";
import { randomUUID as payNonce } from "node:crypto";
import { PAY_REPORT_BINDING, PAY_REPORT_WORLD, readPressPush, type PayPressReport, PAY_HOLD_MAX_MS, PAY_HOLD_PATTERNS, PAY_HOLD_READ_MS, PAY_PRESS_ARM, PAY_PRESS_GUARD_SOURCE, PAY_PRESS_REMOVE, PAY_PRESS_REPORT, PAY_PRESS_WINDOW_MS, readPressInstall, readPressReport } from "./pay-press-guard.ts";
const PAY_ONCE_TEXT = PAY_TEXT.once;
import { ACCOUNT_OWNER_PHRASE, FLOOR_OWNER_PHRASE } from "../shared/browser-floor-signatures.ts";
import { withoutSecretValues } from "./browser-recipient-safety.ts";
import { ReadLayerError, type ReadLayer } from "./browser-extension-snapshot.ts";
import { canonicalUrl, UPLOAD_TOOL, validateHeadlessBrowserCall } from "./browser-engine-policy.ts";
import { EXTENSION_NO_UPLOAD_TEXT } from "./browser-extension-prompt.ts";
import { BrowserExtensionPolicyError } from "./browser-extension-policy.ts";
import { redactSecretUrl } from "../shared/browser-secret-classifier.ts";

import { extensionEngineTools, type BrowserExtensionEngineBackend, type EngineObject } from "./browser-extension-engine.ts";
import { WebDocuments } from "./web-documents.ts";
import { type EngineReadOptions } from "./browser-extension-engine-read.ts";
type Json = Record<string, unknown>;
export type ExtensionDocument = { profileId: string; tabId: number; frameId: string; navigationEpoch: number; origin: string; url: string; sessionId?: string };
export interface ExtensionCdpTransport {
  document(tabId?: number): Promise<ExtensionDocument>;
  send(method: string, params: Json, document: ExtensionDocument): Promise<any>;
  /** BRLOCK19: every frame of the tab (chrome.webNavigation.getAllFrames, answered by the extension as `{ frames }`). The page
   * lock cannot see a cross-site iframe through Page.getFrameTree, so this is how the extension route finds one. */
  frames?(document: ExtensionDocument): Promise<unknown>;
}
/** BRLOCK19: do the tab's frames hold one from another origin than the page, or can they not be read? Either locks the page.
 * `about:blank` and `about:srcdoc` frames take their parent's origin and are not a reason; a frame whose origin cannot be
 * worked out is unknown, and unknown is a lock. */
export function frameLockVerdict(reply: unknown, pageUrl: string): "clear" | "locked" | "unsure" {
  const frames = (reply as { frames?: unknown } | null | undefined)?.frames;
  if (!Array.isArray(frames) || frames.length === 0) return "unsure";
  const originOfUrl = (url: unknown): string | undefined => { try { const origin = new URL(String(url)).origin; return origin === "null" ? undefined : origin; } catch { return undefined; } };
  // A cached (back/forward) or prerendered document can keep frameId 0 beside the live one: two tops is a list that cannot be read as one page.
  const tops = frames.filter((frame) => frame?.frameId === 0);
  const top = tops.length === 1 ? tops[0] : undefined;
  const topOrigin = originOfUrl(top?.url) ?? originOfUrl(pageUrl);
  if (!top || topOrigin === undefined) return "unsure";
  let verdict: "clear" | "locked" | "unsure" = "clear";
  for (const frame of frames) {
    if (frame === top) continue;
    if (!frame || typeof frame.url !== "string") return "unsure";
    if (/^(about:blank|about:srcdoc)([?#].*)?$/i.test(frame.url) || frame.url === "") continue;
    const origin = originOfUrl(frame.url);
    if (origin === undefined) verdict = "unsure";
    else if (origin !== topOrigin) return "locked";
  }
  return verdict;
}
export type ExtensionAction = { name: string; arguments: Json; document: ExtensionDocument; digest: string; summary: string; mutation: boolean; presentedLink?: boolean;
  /** A0: set only on the bot's own tool-call admission, never on a redirect, popup or reader-fallback admission. */
  botCall?: boolean;
  /** A2: the address exactly as the bot wrote it, before SABLE-B 6.1's canonical form (only on the bot's own call). Read by the owner-named check alone. */
  botUrl?: string;
  /** What a push notification may say: the operation, the site and field names with a count. Never typed text or values. */
  pushSummary?: string;
  /** The facts the floor and the level were judged on, with the target's visibility block (T23W). Absent for actions with no target. */
  facts?: FloorFacts & { visibility?: unknown };
  /** PAYFULL A6: set by the executor only while this call holds an owner-approved pay/terms card for this floor (kind and rule). */
  floorPass?: { floor: string; rule: string };
  /** The activity log's target label and whether the page wrote it, and the length (never the text) of what is typed. */
  target?: string; fromPage?: boolean; textLength?: number;
  /** The actual element this step acts on (round 6): the engine's node id and the frame it lives in. Absent for a step with no target. */
  node?: { backendNodeId: number; frameId: string };
  /** Set by the service when the card is one of the always-ask kinds (D1): the card says Murage asks every time. */
  cardKind?: "delete" | "newRecipient" };
/** The hard floor asked for the owner (spec 2.5.1). `text` is the plain sentence the bot reads. */
/** SABLE-B 5.1: one call's scope. `fence` is the dispatch's identity (the service owns its shape); `signal` aborts when the call ends;
 * `admitted` and `admittedUrls` are the canonical origins and URLs this call admitted. */
export type CallScope = { bootstrapOnly?: boolean; fence: unknown; signal: AbortSignal; admitted: Set<string>; admittedUrls: Set<string> };
/** PAYFULL A6 binding B, read live by the executor: loader id, node identity, control digest, address, and the page read (isolated world). */
export type ExtensionPayRead = { loader: string | undefined; node: number; control: string; address: string; page: unknown };
export type ExtensionPayGate = { floor: string; rule: string; commit: (read: ExtensionPayRead) => Promise<{ settle: (outcome: "pressed" | "uncertain" | "not-pressed" | "changed") => void; recheck: (read: ExtensionPayRead) => boolean } | { refuse: string }>; abandon: () => void };
export type ExtensionFloorHandoff ={ result: FloorResult; operation: string; document: ExtensionDocument; text: string };
/** What the executor reports to the activity log itself: the decisions the service cannot see. */
export type ExtensionActivityEvent = { operation: string; document: ExtensionDocument; decision: "your turn" | "not done"; outcome: "handed over" | "failed"; level: 1 | 2 | 3; target?: string; fromPage?: boolean; textLength?: number; id?: string };
export interface ExtensionExecutorOptions {
  documentOwner?: string;
  /** Live, server-authenticated permission; model arguments cannot set this. */
  noLimits?: () => boolean;
  /** Page reads come back unredacted (No limits, or the owner's own turn). Falls back to noLimits. */
  readUnredacted?: () => boolean;
  transport: ExtensionCdpTransport;
  authorize: () => boolean;
  authorizationError?: () => Error;
  /** Owner: service owns owner-rule refusals; executor checks before native observations. Grants no access. */
  assertSiteAccess?: (origin: string) => void;
  // Access precedes all page observations. Action approval follows protected target inspection.
  // SABLE-B 7.3: the page consent carries no action; the one destination consent of a step carries the step's action. Both carry the call's scope.
  access: (document: ExtensionDocument, destination?: string, action?: ExtensionAction, scope?: CallScope) => Promise<boolean>;
  /** `step` is the token beginStep returned; undefined only for a dialog answered during this call's own read (5.4). */
  admit: (action: ExtensionAction, scope?: CallScope, step?: unknown) => Promise<boolean>;
  /** SABLE-B 5.4: one step checked at a time per binding. Throws binding_busy or binding_inactive synchronously. */
  beginStep?: (scope: CallScope | undefined, action: ExtensionAction) => unknown;
  endStep?: (step: unknown) => void;
  /** SABLE-B 5.1: the call's scope is still the running one and the binding is active. */
  live?: (scope: CallScope | undefined) => boolean;
  settled?: () => void;
  /** Test seam for the facts collector. Production uses collectFloorFacts. A collector that throws is floor. */
  collectFacts?: (io: FloorFactsIo, target: FloorTarget | undefined, operation: string, extra?: FloorFactsExtra) => Promise<FloorFacts>;
  /** Called before the refusal when the floor asks for the owner: the service pauses the binding and tells the owner. */
  onFloor?: (info: ExtensionFloorHandoff, scope?: CallScope) => Promise<void> | void;
  /** PAYFULL A6 (owner q1024-paybuild): the Full-access pay/terms card, asked BEFORE onFloor for a floor result. null = hand-off as today
   *  (onFloor, YOUR TURN). `refuse` = a NOT DONE line, nothing pressed. A gate = the owner approved; its commit is the final check, run right
   *  before the input on a live re-read. Never consulted at No limits. */
  payCard?: (info: { result: FloorResult; operation: string; document: ExtensionDocument; double: boolean; button: string; read: ExtensionPayRead }, scope?: CallScope) => Promise<ExtensionPayGate | { refuse: string } | null>;
  activity?: (event: ExtensionActivityEvent) => void;
  /** T52: phase timestamps of a turn (admitted, first visible content, first input dispatch), in milliseconds on a monotonic clock. */
  phase?: (event: { phase: "admitted" | "first_content" | "first_input"; at: number; sinceAdmitted: number; operation: string }) => void;
  createEngine?: (hooks: { beforeCommand: (document:ExtensionDocument,method:string,params:Json)=>Promise<void>; beforeDestination: (url:string,document:ExtensionDocument)=>Promise<void> }) => BrowserExtensionEngineBackend;
}
// Looking around changes nothing, so it needs no card: scrolling joins the reads.
const reads = new Set(["read","snapshot","screenshot","get_text","get_url","get_title","tab_list","wait_ms","wait_for_selector","wait_for_text","wait_for_load","scroll"]);
const navigation = new Set(["open","back","forward","reload","tab_new","tab_switch"]);
const administrative = new Set(["close","tab_close","tab_new","tab_list","tab_switch"]);
/** SABLE-B N21: the shown link in canonical form for the comparison only (a non-web shown link never equals a web destination). */
const webCanonical = (href: string) => /^https?:/i.test(href) ? canonicalUrl(href) : href;
/** SABLE-B N4 and 6 (fixer r1): a click link enters in canonical form. A non-web scheme (javascript:, mailto:, blob:, data:) is refused here, at
 * entry, before any site card, grant or bind, with the refusal the policy gives such a destination (handover_required). */
const webDestination = (href: string) => { if (!/^https?:/i.test(href)) throw new BrowserExtensionPolicyError("handover_required"); return canonicalUrl(href); };
/** Items Murage's own read layer already fenced (T24), so the service does not fence them a second time. */
const markFenced = (output: unknown): unknown => {
  const content = (output as { content?: unknown } | undefined)?.content;
  if (!output || typeof output !== "object" || !Array.isArray(content)) return output;
  return { ...(output as object), content: content.map(item => item && typeof item === "object" ? { ...(item as object), murage: true } : item) };
};
const refuse = (message: string): never => { throw Object.assign(new Error(message), { code: "browser_extension_refused", status: 409 }); };
/** The page or the element is gone or cannot be read: its own code, because it opens the screen and no refusal does (screen-bind.ts opensScreen). */
const failed = (message: string): never => { throw Object.assign(new Error(message), { code: "browser_extension_failed", status: 409 }); };
// These refusals already explain a control change. An inspection fallback must not replace them with a page handoff.
const isAuthorityRefusal = (error: unknown) => ["browser_extension_refused", "browser_extension_failed", "uncertain", "stale_binding", "stale_generation", "binding_inactive", "binding_unauthorized", "host_offline", "stale_document"].includes(String((error as { code?: unknown })?.code));
const sameDocument = (a: ExtensionDocument, b: ExtensionDocument) => a.profileId === b.profileId && a.tabId === b.tabId && a.frameId === b.frameId && a.navigationEpoch === b.navigationEpoch && a.origin === b.origin;
// Reviewing a long email body is normal; the card shows it collapsed. Beyond this the action is not reviewable.
const MAX_REVIEW_CHARS = 12000;
// Operations that leave a page (or only look at tabs): they stay possible on a page that needs the owner.
const escapes = new Set(["open","tab_new","tab_list","tab_switch","tab_close","close"]);
// Commands that only prepare or move, never read the page: allowed while the document is protected, for an escape.
const ESCAPE_SETUP = new Set(["Page.enable","Page.disable","Runtime.enable","Runtime.disable","DOM.enable","DOM.disable","Accessibility.enable","Accessibility.disable","Network.enable","Network.disable","Page.setLifecycleEventsEnabled","Page.bringToFront","Page.getNavigationHistory","Page.getFrameTree","Runtime.runIfWaitingForDebugger"]);
// Looking around: keys that only move focus or the viewport are free (never Enter, Space or the arrows, which can act).
const FREE_KEYS = new Set(["tab","shift+tab","pageup","pagedown","home","end"]);
const freeKey = (key: unknown) => typeof key === "string" && FREE_KEYS.has(key.trim().toLowerCase().replace(/\s+/g, ""));
type Detail = { display: { tag?: string; role?: string | null; label?: string; text?: string; href?: string | null; form?: { action?: string; method?: string } | null; submit?: { action?: string; method?: string } | null; fieldCount?: number; fieldNames?: string[] } & Record<string, unknown>; bound: unknown };
// One card line per fact: page text (and model text) never starts a line of its own on the card, which is a <pre>.
const flat = (value: unknown) => String(value ?? "").replace(/[\u0000-\u001f\u007f\u0085\u2028\u2029]+/g, " ");
const jsonLine = (value: unknown) => JSON.stringify(value).replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
const docKey = (d: ExtensionDocument) => JSON.stringify([d.profileId, d.tabId, d.frameId, d.navigationEpoch, d.origin]);

/** Round 8 (SEC-10): a field's live value is bound into the action digest only through a keyed digest whose key lives in this process's memory
 * and is never written anywhere. The value itself is never shown, hashed bare (a six-digit code would fall to a dictionary) or stored. */
const VALUE_KEY = randomBytes(32);
/** Enter and Space activate what has focus (a submit, a button); the rest of the keyboard only types or moves. */
const activationKeyEvent = (params: Json) => {
  const key = String(params.key ?? params.code ?? ""), text = String(params.text ?? "");
  return ["Enter", "NumpadEnter", " ", "Space", "Spacebar"].includes(key) || /[\r\n]/.test(text);
};

/** The pinned engine moves the page with exactly this evaluate (agent-browser interaction.rs, scroll without a selector). It acts only inside a scroll operation, by a bounded amount. */
const SCROLL_BY = /^window\.scrollBy\(\s*(-?[\d.]+(?:e[+-]?\d+)?)\s*,\s*(-?[\d.]+(?:e[+-]?\d+)?)\s*\)$/i;
const MAX_SCROLL = 20000;
/** MEM-02: per-tab caches (read layers, isolated worlds, guard registrations) keep the most recent tabs only; an evicted tab simply sets up again. */
const MAX_TAB_CACHE = 32;
/** Looks at the browser's own tree before a page counts as one the owner must use: one settled second look absorbs a page mid-change. */
const CLOSED_ROOT_LOOKS = 2;
const CLOSED_ROOT_SETTLE_MS = 150;

/** Murage's own overlay: a custom element the extension mounts with a closed root. It is the one closed root Murage lets through, and only if it holds nothing editable. */
const PRESENCE_WORLD = "murage-presence-v1";
/** The recipients the owner is shown on the card: read from the page, secrets dropped, capped. An unreadable scan says so. */
const recipientLine = (facts: { recipients?: unknown; recipientScanFailed?: unknown; recipientNoField?: unknown } | undefined) => {
  const list = withoutSecretValues(facts?.recipients as string[] | undefined).slice(0, 20).map(item => flat(item).slice(0, 254));
  if (list.length) return `Goes to (read from the page): ${list.join(", ")}${facts?.recipientScanFailed ? ". Murage could not read every recipient on this page." : ""}`;
  return facts?.recipientScanFailed === true && facts?.recipientNoField !== true ? "Goes to: Murage could not read who this goes to on this page." : "";
};
const recipientKey = (facts: { recipients?: unknown; recipientScanFailed?: unknown } | undefined) => JSON.stringify([facts?.recipients ?? null, facts?.recipientScanFailed ?? null]);

export class BrowserExtensionExecutor {
  private readDocuments: WebDocuments;
  invalidateReadOrigin(origin: string) { this.readDocuments.invalidateOrigin(origin); }
  /** The approved target as it was described at admission (SEC-02): checked again right before every activating input. */
  private approvedShape?:{observed:string;structure:string;bound:string;editable:boolean;recipients:string;macs:string[]|null;skip:number[]};
  private currentOperation="";
  private currentKey:Json={};
  private closedChecked=new Set<string>();
  private engine?:BrowserExtensionEngineBackend;
  private executing=false;
  private mutation=false;
  private approvedTarget?:EngineObject;
  private loaderBase?:string;
  private layers=new Map<number,{key:string;layer:ReadLayer}>();
  /** The Murage read layer (T40) for a tab: one per tab and document, so refs live while the node lives. */
  private layerFor(document:ExtensionDocument):ReadLayer|undefined{
    const backend=this.engine as (BrowserExtensionEngineBackend&{readLayer?:(document:ExtensionDocument,origin:()=>string)=>ReadLayer})|undefined;
    if(!backend||typeof backend.readLayer!=="function")return undefined;
    const key=docKey(document),held=this.layers.get(document.tabId);
    if(held?.key===key)return held.layer;
    const layer=backend.readLayer({...document},()=>document.origin);this.layers.delete(document.tabId);this.layers.set(document.tabId,{key,layer});while(this.layers.size>MAX_TAB_CACHE)this.layers.delete(this.layers.keys().next().value as number);return layer;
  }
  /** The engine takes the layer's refs only when it can act on a node by id (selector `node:<id>`). Until then the engine keeps its own refs. */
  private layerOwnsRefs(){return (this.engine as {actsOnNodes?:boolean}|undefined)?.actsOnNodes===true;}
  private marks:Partial<Record<"admitted"|"first_content"|"first_input",number>>={};
  /** Turn phases, logged once each until the turn's first input has gone out: admitted, first visible content, first input dispatch. */
  private mark(phase:"admitted"|"first_content"|"first_input",operation:string){
    if(this.marks[phase]!==undefined||(phase!=="admitted"&&this.marks.admitted===undefined))return;
    const at=performance.now();this.marks[phase]=at;
    const event={phase,at,sinceAdmitted:at-(this.marks.admitted??at),operation};
    try{this.options.phase?.(event);}catch{/* a logging sink never changes what the browser does */}
    if(phase==="first_input")this.marks={};
  }
  timings(){return {...this.marks};}
  private currentAction?:ExtensionAction;
  /** SABLE-B 5.1: the running call's scope, for engine hooks only (each hook reads it once at entry and then holds that value). */
  scope?:CallScope;
  /** SABLE-B 5.4 (r6): true while this call's own read runs; a dialog answered then is admitted without taking the step lock. */
  private reading=false;
  /** SABLE-B 5.2: a dead scope writes nothing. Without a service live() hook (direct executor tests) only the authorisation is checked. */
  private live(scope:CallScope|undefined){this.authorized();if(this.options.live&&!this.options.live(scope))throw Object.assign(Error("binding_inactive"),{code:"binding_inactive"});}
  /** SABLE-B 5.4: a step's check (its destination consent and its admission) holds the binding's one lock from start to end. */
  private async checkStep(scope:CallScope|undefined,action:ExtensionAction,run:(step:unknown)=>Promise<boolean>):Promise<boolean>{
    const step=this.options.beginStep?.(scope,action);
    try{return await run(step);}finally{if(step!==undefined)this.options.endStep?.(step);}
  }
  private currentRole="element";
  private refsDocument = "";
  private busy = false;
  private options: ExtensionExecutorOptions;
  constructor(options: ExtensionExecutorOptions) {
    this.readDocuments = new WebDocuments(undefined, undefined, options.documentOwner);
    this.options=options;
    this.engine=options.createEngine?.({beforeCommand:(document,method,params)=>this.beforeEngineCommand(document,method,params),beforeDestination:(url,document)=>this.destination(url,document,this.scope)});
  }
  tools() { return extensionEngineTools(); }
  private authorized() { if (!this.options.authorize()) { if (this.options.authorizationError) throw this.options.authorizationError(); refuse("Browser control is no longer authorised."); } }
  private async stable(document: ExtensionDocument) {
    this.authorized();
    if (!sameDocument(document, await this.options.transport.document(document.tabId))) refuse("The page changed. Inspect it again before continuing.");
    this.authorized();
  }
  private async send(document: ExtensionDocument, method: string, params: Json = {}) {
    await this.stable(document);
    const value = await this.options.transport.send(method, params, document);
    this.authorized();
    return value;
  }
  /** SPD-001: setup the page cannot change is done once. The guard script is registered once per tab attachment (MEM-002), and the isolated world is
   * reused for as long as the document is the same; both are forgotten when the engine closes or a call finds the world gone. */
  private guardRegistered = new Set<string>();
  private worlds = new Map<number, { key: string; id: number }>();
  /** One authorisation-bracketed command without its own document look: the guard checks the document before and after its whole sequence. */
  private async sendWithin(document: ExtensionDocument, method: string, params: Json = {}) {
    this.authorized();
    const value = await this.options.transport.send(method, params, document);
    this.authorized();
    return value;
  }
  private async world(document: ExtensionDocument, fresh = false, within = false) {
    const key = docKey(document), held = this.worlds.get(document.tabId);
    if (!fresh && held?.key === key) return held.id;
    // An embedded frame is opaque, not a reason to refuse the page: only a target or focus inside one is refused.
    const send = within ? this.sendWithin.bind(this) : this.send.bind(this);
    const tree = await send(document, "Page.getFrameTree");
    const world = await send(document, "Page.createIsolatedWorld", { frameId: tree.frameTree.frame.id, worldName: "murage-protected-document-v1" });
    this.worlds.delete(document.tabId); this.worlds.set(document.tabId, { key, id: world.executionContextId as number });
    // A tab can go away without the bot closing it: the per-tab caches never hold more than the most recent tabs.
    while (this.worlds.size > MAX_TAB_CACHE) this.worlds.delete(this.worlds.keys().next().value as number);
    return world.executionContextId as number;
  }
  private async evaluate(document: ExtensionDocument, expression: string, within = false) {
    const send = within ? this.sendWithin.bind(this) : this.send.bind(this);
    for (let attempt = 0; ; attempt++) {
      let response: any;
      try { response = await send(document, "Runtime.evaluate", { expression, contextId: await this.world(document, attempt > 0, within), returnByValue: true }); }
      catch (error) {
        // A reused world that the browser has since dropped: make a new one once. A refusal is never retried.
        if (attempt === 0 && !isAuthorityRefusal(error)) { this.worlds.delete(document.tabId); continue; }
        throw error;
      }
      if (response.exceptionDetails) failed("The page could not be inspected.");
      return response.result?.value;
    }
  }
  /** Is this document one the owner must use directly? A targeted query in the isolated world, never a dump of the DOM. */
  async protectedDocument(document: ExtensionDocument, fresh = false) {
    await this.stable(document);
    const attachment = `${document.profileId}:${document.tabId}`;
    if (!this.guardRegistered.has(attachment)) {
      await this.sendWithin(document, "Page.enable");
      await this.sendWithin(document, "Page.addScriptToEvaluateOnNewDocument", { source: BROWSER_DOCUMENT_GUARD_SOURCE, worldName: "murage-protected-document-v1", runImmediately: true });
      this.guardRegistered.add(attachment);
      while (this.guardRegistered.size > MAX_TAB_CACHE) this.guardRegistered.delete(this.guardRegistered.values().next().value as string);
    }
    const state = await this.evaluate(document, `${BROWSER_DOCUMENT_GUARD_SOURCE};globalThis.__murageGuard.enable(true);globalThis.__murageGuard()`, true);
    await this.stable(document);
    if (typeof state !== "boolean") failed("The page protection check is unavailable.");
    this.protectedUnsure = false;
    if (state) return true;
    // BRLOCK19: a frame from another origin is a page the owner must use directly; frames that cannot be listed are the same doubt.
    const frames = await this.frameVerdict(document);
    if (frames === "locked") return true;
    if (frames === "unsure") { this.protectedUnsure = true; return true; }
    // An extension older than the app answers Murage.getAllFrames with method_denied. It can still give the browser's own DOM tree, where
    // an iframe with no contentDocument is out-of-process; the page locks only when this route fails too.
    const treeFrames = frames === "unlisted";
    // SEC-05: a closed shadow root cannot be read by any page function, so a secret inside one is invisible to the guard. When the page has
    // roots the page cannot read, the browser's own tree decides; an inspection failure is a stop.
    // Round 9 (R8-01): any element can host a closed root, so the browser's own tree is read for every page, and again before every input.
    if (fresh) this.closedChecked.delete(docKey(document));
    const closed = await this.closedRoot(document, treeFrames);
    if (closed) this.protectedUnsure = true;
    return closed;
  }
  private async frameVerdict(document: ExtensionDocument): Promise<"clear" | "locked" | "unsure" | "unlisted"> {
    const list = this.options.transport.frames;
    if (!list) return "clear";
    let reply: unknown;
    this.authorized();
    try { reply = await list.call(this.options.transport, document); } catch (error) {
      this.authorized();
      // Only an extension that does not know the question falls back to the browser's tree; any other failure is doubt, and doubt locks.
      return (error as { code?: unknown } | null)?.code === "method_denied" ? "unlisted" : "unsure";
    }
    this.authorized();
    return frameLockVerdict(reply, document.url);
  }
  /** Inspect shallow pieces, paging wide branches. Only the extension's own non-editable overlay may have a closed root. */
  private async closedRoot(document: ExtensionDocument, outOfProcessFrames = false) {
    const key = docKey(document);
    // The tree fallback for frames is never cached: an iframe can be inserted after a clean look, and the frame listing that would
    // have caught it is the route that failed.
    if (!outOfProcessFrames && this.closedChecked.has(key)) return false;
    // A page still settling (a navigation landing, the last task's overlay coming down) can fail one look or show a root that is
    // gone a moment later. One settled second look decides; a page that blocks or fails twice still goes to the owner.
    for (let attempt = 0; attempt < CLOSED_ROOT_LOOKS; attempt++) {
      if (attempt > 0) await new Promise(resolve => setTimeout(resolve, CLOSED_ROOT_SETTLE_MS));
      try {
        // The look at the browser's tree is one bracketed unit: the document is confirmed before it and again after it, so the answer is about this document.
        await this.stable(document);
        await this.sendWithin(document, "DOM.enable");
        const blocks = await inspectClosedRoots(
          (method, params = {}) => this.sendWithin(document, method, params),
          () => this.world(document, false, true),
          () => this.presenceHost(document),
          { outOfProcessFrames },
        );
        // The verdict, blocking or not, is about this document only if it is still the one the look began on.
        await this.stable(document);
        if (blocks) continue;
      } catch (error) {
        if (isAuthorityRefusal(error)) throw error;
        continue;
      }
      if (!outOfProcessFrames) this.closedChecked.add(key);
      return false;
    }
    return true;
  }
  /** The browser's node id of the overlay the extension itself mounted, or undefined when there is none (or it cannot be asked). */
  private async presenceHost(document: ExtensionDocument): Promise<number | undefined> {
    try {
      const tree = await this.sendWithin(document, "Page.getFrameTree");
      const world = await this.sendWithin(document, "Page.createIsolatedWorld", { frameId: tree.frameTree.frame.id, worldName: PRESENCE_WORLD });
      const response = await this.sendWithin(document, "Runtime.evaluate", { expression: "globalThis.__muragePresence?.hostElement?.()||null", contextId: world.executionContextId, returnByValue: false });
      const objectId = response?.result?.objectId;
      if (typeof objectId !== "string") return undefined;
      const described = await this.sendWithin(document, "DOM.describeNode", { objectId, depth: 0 });
      return Number.isSafeInteger(described?.node?.backendNodeId) ? described.node.backendNodeId : undefined;
    } catch (error) {
      if (isAuthorityRefusal(error)) throw error;
      return undefined;
    }
  }
  /** UX-005: a page the owner must use directly is a structured hand-back, the same state machine as a target on the floor: the owner is told once,
   * the service pauses the binding (which lets go of the tab) and only then is the bot told to end its turn. */
  private protectedUnsure = false;
  private handedText = "";
  private async guard(document: ExtensionDocument, scope: CallScope | undefined, fresh = false) {
    if (this.options.noLimits?.() || !await this.protectedDocument(document, fresh)) return;
    if (this.floorHandled) refuse(this.handedText || "YOUR TURN: this step needs the owner. Murage has asked them. End your turn now and wait. Do not try another way to do this step.");
    const unsure = this.protectedUnsure;
    await this.handOff(document, { floor: "credentials", rule: unsure ? "protected-page-unreadable" : "protected-page", reason: "This page needs the owner to take over.", unsure }, this.callOperation || "read", undefined, scope);
  }
  private backend():BrowserExtensionEngineBackend{
    this.engine??=this.options.createEngine?.({beforeCommand:(document,method,params)=>this.beforeEngineCommand(document,method,params),beforeDestination:(url,document)=>this.destination(url,document,this.scope)});
    return this.engine??failed("The pinned browser engine adapter is not connected.");
  }
  private async resolveObject(target:EngineObject){
    await this.stable(target.document);
    let resolved:any;
    try{resolved=await this.send(target.document,"DOM.resolveNode",{backendNodeId:target.backendNodeId,...(this.options.noLimits?.()?{}:{executionContextId:await this.world(target.document)})});}
    catch(error){if(isAuthorityRefusal(error))throw error;this.worlds.delete(target.document.tabId);failed("The approved target is no longer available, or it is inside an embedded frame. Take over if you need it.");}
    if(!resolved.object?.objectId)failed("The approved target is no longer available.");return resolved.object.objectId as string;
  }
  private async nodeCall(target:EngineObject,fn:string,args:unknown[]=[]){
    const response=await this.send(target.document,"Runtime.callFunctionOn",{objectId:await this.resolveObject(target),functionDeclaration:fn,arguments:args.map(value=>({value})),returnByValue:true});
    if(response.exceptionDetails){
      const said=String(response.exceptionDetails.exception?.description??response.exceptionDetails.text??"");
      if(said.includes("MURAGE_FRAME"))refuse("This target is inside an embedded frame, which Murage does not act in. Take over to continue.");
      if(said.includes("MURAGE_CLOSED_SHADOW"))refuse("This target is inside protected page content. Take over to continue.");
      failed("The approved target could not be inspected.");
    }
    return response.result?.value;
  }
  private async activeTarget(document:ExtensionDocument):Promise<EngineObject>{
    const response=await this.send(document,"Runtime.evaluate",{expression:"document.activeElement||document.body",contextId:await this.world(document),returnByValue:false});
    let objectId=response.result?.objectId as string|undefined;if(!objectId)failed("The focused browser target is unavailable.");
    // Through open shadow roots, to the element that really has focus.
    const inner=await this.send(document,"Runtime.callFunctionOn",{objectId,functionDeclaration:COMPOSED_ACTIVE_SOURCE,returnByValue:false});
    if(typeof inner.result?.objectId==="string")objectId=inner.result.objectId;
    const described=await this.send(document,"DOM.describeNode",{objectId,depth:1,pierce:true});
    if(!Number.isSafeInteger(described.node?.backendNodeId))failed("The focused browser target is unavailable.");
    const name=String(described.node?.nodeName??"").toUpperCase();
    if(!this.options.noLimits?.()&&["IFRAME","FRAME","OBJECT","EMBED"].includes(name))refuse("Keyboard focus is inside an embedded frame, which Murage does not act in. Take over to continue.");
    if(!this.options.noLimits?.()&&(described.node?.shadowRoots??[]).some((root:any)=>root?.shadowRootType==="closed"))refuse("Keyboard focus is inside protected page content. Take over to continue.");
    return{backendNodeId:described.node.backendNodeId,document:{...document}};
  }
  private async describe(target:EngineObject):Promise<{observed:string;structure:string;bound:string;editable:boolean;detail:Detail;priv:{href?:string|null};macs:string[]|null;skip:number[]}>{
    return this.shapeOf(String(await this.nodeCall(target,DESCRIBE_TARGET_SOURCE,this.options.noLimits?.()?[true]:[])));
  }
  /** The description text (DESCRIBE_TARGET_SOURCE's answer) as the shape the approval is bound to. Also run on the press guard's own held description. */
  private shapeOf(text:string):{observed:string;structure:string;bound:string;editable:boolean;detail:Detail;priv:{href?:string|null};macs:string[]|null;skip:number[]}{
    // Anything that is not the structured shape is still bound into the digest, and shown as plain text.
    let parsed:any;try{parsed=JSON.parse(text);}catch{parsed=undefined;}
    let values:unknown=null,editable=false,priv:{href?:string|null}={},macs:string[]|null=null,skip:number[]=[];
    if(parsed&&typeof parsed==="object"&&parsed.display){
      // Live values leave the page only into this keyed digest: they never become part of the description or of anything shown or stored.
      values=Array.isArray(parsed.values)?parsed.values:null;editable=parsed.editable===true;
      if(parsed.priv&&typeof parsed.priv==="object"){priv={href:typeof parsed.priv.href==="string"?parsed.priv.href:null};if(Array.isArray(parsed.priv.skip))skip=parsed.priv.skip.filter((n:unknown)=>Number.isSafeInteger(n));}
      const {values:_values,editable:_editable,priv:_priv,...rest}=parsed;parsed=rest;
    }
    const detail:Detail=parsed&&typeof parsed==="object"&&parsed.display?parsed:{display:parsed&&typeof parsed==="object"?parsed:{text:text.slice(0,200)},bound:parsed&&typeof parsed==="object"?null:text};
    const mac=createHmac("sha256",VALUE_KEY).update(JSON.stringify(values)).digest("hex");
    // Round 10 (R9-04): the bound structure holds raw destinations, so it too is hashed only under the process key.
    const keyed=(v:unknown)=>createHmac("sha256",VALUE_KEY).update(JSON.stringify(v??null)).digest("hex");
    if(Array.isArray(values))macs=values.map(keyed);
    return{observed:JSON.stringify(detail.display),structure:keyed(detail.bound),bound:keyed([detail.bound??null,mac]),editable,detail,priv,macs,skip};
  }
  /** SEC-02: right before an activating input the target is described and classified again. A page can turn the approved button into something
   * else between mousedown and mouseup (or between keydown and keyup); the activation is cancelled, nothing more reaches the page. */
  private async revalidate(document:ExtensionDocument,target:EngineObject,mouse:boolean,scope:CallScope|undefined){
    if(this.options.noLimits?.())return;
    const shape=this.approvedShape;if(!shape)return refuse("The browser action was not approved.");
    const now=await this.describe(target);
    // Round 10 (R9-10): a mouse activation is bound to the whole payload, always, even on a control that holds an editable region (a click does not type, and a
    // value that moves between mousedown and mouseup is a different payload). A key press in the edited field is typing: only that one field's own value may move.
    const typingOnly=!mouse&&shape.editable&&now.structure===shape.structure&&!!now.macs&&!!shape.macs&&now.macs.length===shape.macs.length&&now.macs.every((m,i)=>m===shape.macs![i]||shape.skip.includes(i));
    const same=now.observed===shape.observed&&(now.bound===shape.bound||typingOnly);
    if(!same)refuse("The target changed while the action was running. Inspect it again before continuing.");
    const late=await this.floorCheck(document,target,this.currentOperation,this.currentKey);
    if(late&&!this.payCovers(late))await this.handOff(document,late,this.currentOperation,now.detail,scope);
    // The recipients the page is about to send to are the ones the owner approved (changed or unreadable: back to the owner).
    if(recipientKey(this.lastFacts)!==shape.recipients)refuse("The recipients changed while the action was running. Inspect the page again before continuing.");
  }
  private async destination(raw:string,document:ExtensionDocument,scope:CallScope|undefined){
    const url=canonicalUrl(raw);
    this.live(scope);
    // SABLE-B 7.3/7.4: covered only when the canonical URL is EXACTLY one this call admitted (any spelling the engine or reader used).
    // Without a scope (a direct executor test) base's own "same URL as the action" test stands, canonicalised.
    if(scope?scope.admittedUrls.has(url):this.currentAction?.arguments.url===url){this.live(scope);return;}
    // New redirects, popup URLs and reader fallbacks are their own step: lock, consent with the action, admission.
    let where="a page";try{where=`a page on ${new URL(url).origin}`;}catch{/* the policy refuses an invalid URL */}
    const action:ExtensionAction={name:"agent_browser_open",arguments:{url},document,mutation:false,digest:createHash("sha256").update(JSON.stringify([document,url])).digest("hex"),summary:`Open ${redactSecretUrl(url)}`,pushSummary:`Open ${where}`};
    if(!await this.checkStep(scope,action,async step=>{
      if(!await this.options.access(document,url,action,scope))refuse("Site access was not approved.");
      return this.options.admit(action,scope,step);
    }))refuse("The browser destination was not approved.");
    this.live(scope);
  }
  private dialog?:{tabId:number;type:string;message:string};
  private async beforeEngineCommand(document:ExtensionDocument,method:string,params:Json){
    const scope=this.scope;
    this.authorized();if(!await this.options.access(document,undefined,undefined,scope))refuse("Site access was not approved.");
    // Below No limits, clipboard editing stays with the owner.
    if(!this.options.noLimits?.()&&isClipboardInput(method,params))refuse("Pasting, copying and select-all are not available in the owner's browser. A paste could hand the page whatever the owner last copied.");
    if(method==="Page.handleJavaScriptDialog")return this.answerDialog(document,params,scope);
    if(document.url==="about:blank")refuse("Navigate the bootstrap tab before observing it.");
    // Input belongs to an admitted action only: nothing the engine does before admit (resolving a target) may press or type.
    if(method.startsWith("Input.")&&!this.executing)refuse("The browser action was not approved.");
    // D2: the page moves only inside a scroll operation, by a bounded amount, and the document guard below has the last word. Anything else that
    // looks like a scroll is not the engine's to send.
    if(method==="Runtime.evaluate"&&typeof params.expression==="string"){
      const moved=SCROLL_BY.exec(params.expression.trim());
      if(moved){
        if(!this.executing||this.currentOperation!=="scroll")refuse("The browser action was not approved. Scrolling is only available through the scroll operation.");
        const dx=Number(moved[1]),dy=Number(moved[2]);
        if(!Number.isFinite(dx)||!Number.isFinite(dy)||Math.abs(dx)>MAX_SCROLL||Math.abs(dy)>MAX_SCROLL)refuse("That scroll is too large. Scroll in smaller steps.");
      }
    }
    // An escape (open, a new tab) only moves away: setup and navigation need no look at a page the owner must use directly.
    // The guard ends on a confirmed document; only an escape (which skips it) needs its own look.
    if(!(this.escaping&&ESCAPE_SETUP.has(method))){
      // Under the pay hold this page read is bounded: a held navigation answers nothing, and the input it precedes is then not sent.
      try{await this.duringHold(()=>this.guard(document,scope,method.startsWith("Input.")));}
      catch(error){if((error as {payStall?:boolean}|undefined)?.payStall!==true)throw error;this.floorHandled=true;refuse(this.payPass&&(this.payPass.activations>0||this.payPass.touched)?PAY_TEXT.mayBePressed:PAY_TEXT.notPressed);}
    }else await this.stable(document);
    if(method.startsWith("Input.")&&this.executing)this.mark("first_input",this.currentOperation||this.callOperation);
    // FABLE 15482d2311: a function the engine runs under a held pay pass may act on the button without any Input event, so the outcome is never
    // "nothing was pressed" after it (settled uncertain, never repeated).
    if(this.payPass&&(method==="Runtime.callFunctionOn"||method==="Runtime.evaluate"))this.payPass.touched=true;
    if(this.options.noLimits?.()||!this.executing||!this.mutation||!this.approvedTarget)return;
    const target=this.approvedTarget;
    // L1: input reaches only the document that was admitted. A navigation can commit between admit and dispatch.
    // Unsure is a stop: a frame tree without a loader id never matches, so no input reaches an unknown document.
    if(method.startsWith("Input.")){const now=await this.loaderId(document);if(!this.loaderBase||!now||now!==this.loaderBase)refuse("The page changed. Inspect it again before continuing.");}
    if((method.startsWith("Input.")||method==="Runtime.callFunctionOn")&&!sameDocument(target.document,document))refuse("The action moved to a different document.");
    if(method==="Runtime.callFunctionOn"&&typeof params.objectId==="string"){
      const described=await this.send(document,"DOM.describeNode",{objectId:params.objectId,depth:0});
      if(described.node?.backendNodeId!==target.backendNodeId)refuse("The engine resolved a different target than the approved element.");
    }
    if(method==="Input.dispatchMouseEvent"&&params.type!=="mouseWheel"){
      const clear=await this.nodeCall(target,COMPOSED_HIT_TEST_SOURCE,[params.x,params.y]);
      if(clear!==true){
        let said:string|null=null;try{said=await this.layerFor(document)?.explainCover(target.backendNodeId,this.currentRole)??null;}catch{/* the plain sentence below stands */}
        refuse(said??"Another element covers the approved target.");
      }
    }
    // Round 10 (R10-02): the key-up of an activation key (Space activates on it, and any page handler may run) reaches only the focus that was approved too.
    if(method==="Input.insertText"||(method==="Input.dispatchKeyEvent"&&(params.type!=="keyUp"||activationKeyEvent(params)))){
      const active=await this.activeTarget(document);if(active.backendNodeId!==target.backendNodeId)refuse("Keyboard focus changed from the approved target.");
    }
    // SEC-02: the semantics digest and the floor, again, right before every activating input (both halves of a click, Enter or Space).
    if((method==="Input.dispatchMouseEvent"&&(params.type==="mousePressed"||params.type==="mouseReleased"))||(method==="Input.dispatchKeyEvent"&&activationKeyEvent(params)))
      await this.revalidate(document,target,method==="Input.dispatchMouseEvent",scope);
    // PAYFULL A3/A6 (after every other check, so a press is counted only when it is about to be sent): one approval is one activation. A second press (a double click, a repeated Enter) in the same call is refused before it is sent.
    if(this.payPass&&((method==="Input.dispatchMouseEvent"&&params.type==="mousePressed")||(method==="Input.dispatchKeyEvent"&&params.type!=="keyUp"&&activationKeyEvent(params)))){
      if(this.payPass.activations>=1||Number(params.clickCount??1)!==1)refuse(PAY_ONCE_TEXT);
      // ASTRA 052e596996: the approved page (loader, all visible text, the card's rows: total, item, quantity) is read again at the activation
      // itself, after the commit; a same-document price change in between cancels the press (spent -> changed), nothing reaches the page.
      const pass=this.payPass;if(!pass.recheck(await this.payRead(document,target,undefined))){pass.changed=true;this.floorHandled=true;refuse(PAY_TEXT.changed);}
      // PAYFULL "The press itself" d (J16): the LAST thing before the input. A `go` older than 2 s sends nothing; the guard must still stand in
      // this document; it is armed for what is left of the 2 s on the page's own clock. From here the comparison is the guard's, at the event.
      const left=PAY_PRESS_WINDOW_MS-(Date.now()-pass.committedAt);
      let armed:unknown=false;if(left>0){try{armed=await this.duringHold(()=>this.evaluate(document,PAY_PRESS_ARM(left,this.payPush?.nonce)));}catch(error){if(isAuthorityRefusal(error))throw error;armed=false;}}
      if(armed!==true){this.floorHandled=true;refuse(PAY_TEXT.notPressed);}
      pass.activations++;}
    // OPUS fix-check 76228e36c1: the click fires on the release and Space acts on its key-up, several round trips after the press. The approved
    // page is read again before the release half too; a change refuses the release (the press half went out: the record says uncertain).
    else if(this.payPass&&this.payPass.activations>=1&&((method==="Input.dispatchMouseEvent"&&params.type==="mouseReleased")||(method==="Input.dispatchKeyEvent"&&params.type==="keyUp"&&activationKeyEvent(params)))){
      // A navigation the page started is held, and a held page answers no read: the release is not sent (the press half went out: uncertain).
      let read:ExtensionPayRead;
      try{read=await this.duringHold(()=>this.payRead(document,target,undefined));}catch(error){if((error as {payStall?:boolean}|undefined)?.payStall!==true)throw error;this.floorHandled=true;return refuse(PAY_TEXT.mayBePressed);}
      if(!this.payPass.recheck(read)){this.floorHandled=true;refuse(PAY_TEXT.releaseChanged);}}
  }
  /** The main frame's loader id: it changes whenever the frame commits a new document. */
  private async loaderId(document:ExtensionDocument){
    const tree=await this.send(document,"Page.getFrameTree");
    return typeof tree?.frameTree?.frame?.loaderId==="string"?tree.frameTree.frame.loaderId as string:undefined;
  }
  /** PAYFULL A6: the owner-approved card waiting for its final check, and the one-call pass the final check issued. */
  private payGate:ExtensionPayGate|undefined;
  private payPass:{floor:string;rule:string;activations:number;changed:boolean;touched?:boolean;committedAt:number;settle:(outcome:"pressed"|"uncertain"|"not-pressed"|"changed")=>void;recheck:(read:ExtensionPayRead)=>boolean}|undefined;
  private payCovers(result:FloorResult){const held=this.payPass??this.payGate;return !!held&&result.unsure!==true&&result.floor===held.floor&&result.rule===held.rule;}
  /** PAYFULL "The press itself" b: main-frame navigations are held (CDP Fetch on Document requests) from before the guard is installed until
   *  the press has been reported, so the click cannot land on a new document. Released in the call's `finally`, at most 3 s (timer here; the
   *  extension keeps its own). */
  private payHold:{document:ExtensionDocument;timer:ReturnType<typeof setTimeout>}|undefined;
  /** The guard pushes its final report through a binding of Murage's isolated world (pay-press-guard.ts PAY_REPORT_BINDING): the world and the
   *  nonce of THIS press, and the report once it came. A push from any other world, tab or press is not a report. */
  private payPush:{tabId:number;epoch:number;world:number;nonce:string;report?:PayPressReport}|undefined;
  private async holdNavigation(document:ExtensionDocument){
    const world=await this.world(document);
    await this.send(document,"Runtime.addBinding",{name:PAY_REPORT_BINDING,executionContextName:PAY_REPORT_WORLD});
    this.payPush={tabId:document.tabId,epoch:document.navigationEpoch,world,nonce:payNonce()};
    await this.send(document,"Fetch.enable",{patterns:PAY_HOLD_PATTERNS.map(pattern=>({...pattern}))});
    const timer=setTimeout(()=>{void this.releasePress();},PAY_HOLD_MAX_MS);(timer as {unref?:()=>void}).unref?.();
    this.payHold={document,timer};this.payStalled=false;
  }
  /** Guard off, then the hold. Best effort on a page that is gone (the guard removes itself; the extension releases the hold itself). */
  private async releasePress(){
    this.payPush=undefined;
    const hold=this.payHold;if(!hold)return;this.payHold=undefined;clearTimeout(hold.timer);
    // The hold first: while a navigation is held the page answers nothing, so a guard removal sent before it would wait for the release it precedes.
    // The guard keeps cancelling until it is removed (or removes itself), so nothing can be pressed in between.
    try{await this.options.transport.send("Fetch.disable",{},hold.document);}catch{/* the extension's own 3 s timer releases it */}
    try{await this.bounded((async()=>this.options.transport.send("Runtime.evaluate",{expression:PAY_PRESS_REMOVE,contextId:await this.world(hold.document,false,true),returnByValue:true},hold.document))());}catch{/* the document or the world is gone, and the guard with it */}
    this.payStalled=false;
  }
  /** Real Chromium answers no page-side command (evaluate, frame tree) while a main-frame navigation is held by Fetch: the page's own redirect and
   *  the pay button's own form post both do this. So every page read made under the hold is bounded; the first one that does not answer marks the
   *  hold stalled and the later ones fail at once. The caller ends the step as uncertain or not pressed; nothing waits for the 3 s release. */
  private payStalled=false;
  private bounded<T>(work:Promise<T>):Promise<T>{
    work.catch(()=>{/* answered after the bound: nobody is waiting */});
    return new Promise<T>((resolve,reject)=>{
      const timer=setTimeout(()=>{this.payStalled=true;reject(Object.assign(new Error("The page did not answer while its navigation was held."),{payStall:true}));},PAY_HOLD_READ_MS);
      work.then(value=>{clearTimeout(timer);resolve(value);},error=>{clearTimeout(timer);reject(error);});
    });
  }
  private duringHold<T>(work:()=>Promise<T>):Promise<T>{
    if(!this.payHold)return work();
    if(this.payStalled)return Promise.reject(Object.assign(new Error("The page did not answer while its navigation was held."),{payStall:true}));
    return this.bounded(work());
  }
  /** What the guard saw, read while the hold still keeps the document in place. undefined: no report could be read. */
  private async pressReport(document:ExtensionDocument){
    // The pushed report is final and was made at the event; the read-back is only for a press that pushed nothing (yet).
    const push=this.payPush;if(push?.report)return push.report;
    let read:PayPressReport|undefined;
    try{read=readPressReport(await this.duringHold(()=>this.evaluate(document,PAY_PRESS_REPORT,true)));}catch{read=undefined;}
    return push?.report??read;
  }
  /** B read live: the loader id, the node, a digest of the control's role, tag and name, the address without its fragment, and the page read. */
  private async payRead(document:ExtensionDocument,target:EngineObject,detail:Detail|undefined,heldPage?:string):Promise<ExtensionPayRead>{
    const display=detail?.display??({} as Detail["display"]);
    const control=createHash("sha256").update(JSON.stringify([display.role??"",display.tag??"",display.label??"",display.text??""])).digest("hex");
    let page:unknown=heldPage;if(heldPage===undefined){try{page=await this.evaluate(document,PAY_PAGE_EXPRESSION);}catch(error){if(isAuthorityRefusal(error))throw error;page=undefined;}}
    return {loader:await this.loaderId(document),node:target.backendNodeId,control,address:document.url.split("#")[0]!,page};
  }
  /** The card instead of the hand-off, when the service offers one. FABLE 15482d2311: a single mouse click only (the press, check, select and
   *  Enter/Space paths have no witnessed activation count yet, so they hand off as today, fail closed). */
  private async askPay(document:ExtensionDocument,target:EngineObject|undefined,floor:FloorResult,operation:string,args:Json,detail:Detail|undefined,scope:CallScope|undefined):Promise<ExtensionPayGate|undefined>{
    if(!this.options.payCard||this.options.noLimits?.()||!target||floor.unsure===true)return undefined;
    const double=operation==="dblclick"||args.double===true||Number(args.clickCount??1)!==1;
    if(!double&&operation!=="click")return undefined;
    const answer=await this.options.payCard({result:floor,operation,document,double,button:String(detail?.display.label??detail?.display.text??""),read:await this.payRead(document,target,detail)},scope);
    if(!answer)return undefined;
    if("refuse" in answer){this.live(scope);this.floorHandled=true;refuse(answer.refuse);}
    return answer as ExtensionPayGate;
  }
  /** The floor, classified on the facts of the moment. Unsure (a collector or classifier that fails) is floor. */
  private async floorCheck(_document:ExtensionDocument,target:EngineObject|undefined,operation:string,extra:FloorFactsExtra={}):Promise<FloorResult|null>{
    let facts:FloorFacts;
    try{
      const io:FloorFactsIo={send:(method,params,doc)=>this.send(doc as unknown as ExtensionDocument,method,params),world:doc=>this.world(doc as unknown as ExtensionDocument)};
      facts=await (this.options.collectFacts??collectFloorFacts)(io,target?{document:target.document as never,backendNodeId:target.backendNodeId}:undefined,operation,extra);
    }catch(error){if(isAuthorityRefusal(error))throw error;facts={operation,factsFailed:true};}
    this.lastFacts=facts as FloorFacts&{visibility?:unknown};
    // Losing authority while looking is a stop, not a hand-off.
    this.authorized();
    if(this.options.noLimits?.())return null;
    try{const result=classifyFloor(facts);if(!result.floor&&(facts as {recipientCapped?:boolean}).recipientCapped===true)return{floor:"consent",reason:"Murage could not read every recipient on this page, so the owner decides who this goes to.",rule:"recipient-scan-capped",unsure:true} as FloorResult;return result.floor?result:null;}
    catch{return classifyFloor({operation,factsFailed:true});}
  }
  private floorHandled=false;
  private callOperation="";
  /** The facts of the most recent floor check in this call, handed on to the decision (T23W). */
  private lastFacts:(FloorFacts&{visibility?:unknown})|undefined;
  /** Refuse with the plain YOUR TURN text; nothing reaches the page. */
  private async handOff(document:ExtensionDocument,result:FloorResult,operation:string,detail:Detail|undefined,scope:CallScope|undefined):Promise<never>{
    // SABLE-B 5.2 (fixer r1): the scope is the one the looking continuation captured, never this.scope read after its await. A dead one (a
    // dialog answer whose floor facts came back after the read ended) writes no hand-off and never reaches onFloor's Pause.
    this.live(scope);
    this.floorHandled=true;
    const phrase=!result.unsure&&result.floor?` (${result.rule==="owner-account-change"?ACCOUNT_OWNER_PHRASE:FLOOR_OWNER_PHRASE[result.floor]})`:"";
    const text=`YOUR TURN: ${result.rule.startsWith("protected-page")?"this page needs the owner to take over":`this step needs the owner${phrase}`}. Murage has asked them. End your turn now and wait. Do not try another way to do this step.`;
    this.handedText=text;
    this.options.activity?.({operation,document,decision:"your turn",outcome:"handed over",level:2,...(detail?.display.label?{target:String(detail.display.label),fromPage:true}:{})});
    try{await this.options.onFloor?.({result,operation,document,text},scope);}catch{/* the refusal stands whether or not the owner could be told */}
    return refuse(text);
  }
  /** Answering a page's JavaScript dialog. An alert only dismisses; a confirm or prompt decides something, so it needs the owner. */
  private async answerDialog(document:ExtensionDocument,params:Json,scope:CallScope|undefined){
    const open=this.dialog&&this.dialog.tabId===document.tabId?this.dialog:undefined;
    // Only while a tool call is running: an answer decided outside one has no owner action to belong to. A dialog the owner opened while the bot was
    // not acting is left alone, an alert included (T43).
    if(!this.executing)refuse("A dialog is open on the page. It needs the owner to answer it.");
    const accept=params.accept===true,kind=open?.type??"confirm";
    const dialogFloor=await this.floorCheck(document,undefined,accept?"dialog_accept":"dialog_dismiss",{dialog:{kind,text:String(open?.message??"")}});
    if(dialogFloor)await this.handOff(document,dialogFloor,accept?"dialog_accept":"dialog_dismiss",undefined,scope);
    const arguments_:Json={accept,...(typeof params.promptText==="string"?{promptText:params.promptText.slice(0,500)}:{})};
    // Text the bot would type into a prompt is the bot's (it can carry conversation data to the page): the owner sees it.
    const typed=typeof arguments_.promptText==="string"&&accept?`\nText the bot will enter: ${jsonLine(arguments_.promptText)}`:"";
    const leaving=kind==="beforeunload";
    const summary=`${leaving?(accept?"Leave this page?":"Stay on this page?"):`Answer the page's ${flat(kind).slice(0,16)} dialog with ${accept?"OK":"Cancel"}`} on ${document.origin}${typed}\nFrom the page, written by the site and not by Murage: "${flat(String(open?.message??"").slice(0,300))}"`;
    // The level rules read the operation as dialog_accept or dialog_dismiss and the dialog's kind from the facts: alert and dismiss are L2,
    // confirm, prompt and a beforeunload that may discard typed data are L3.
    const action:ExtensionAction={name:`agent_browser_dialog_${accept?"accept":"dismiss"}`,arguments:arguments_,document,mutation:true,...(this.lastFacts?{facts:this.lastFacts}:{}),digest:createHash("sha256").update(JSON.stringify(["dialog",document,arguments_,open?.message??""])).digest("hex"),summary,pushSummary:`Answer a ${kind} dialog on ${document.origin}`};
    // SABLE-B 5.4 (r6): during this call's own read a dialog answer neither takes nor waits for the step lock (base); outside a read it takes it.
    if(this.reading){if(!await this.options.admit(action,scope))refuse("The browser action was not approved.");}
    else if(!await this.checkStep(scope,action,step=>this.options.admit(action,scope,step)))refuse("The browser action was not approved.");
    this.live(scope);
  }
  private escaping=false;
  /** The page's HTML in slices, so a large page crosses the wire in pieces. */
  private async activeHtml(document:ExtensionDocument){
    try {
      const total=Number(await this.evaluate(document,HTML_LENGTH_EXPRESSION));
      if(!Number.isSafeInteger(total)||total<0)failed("The page could not be read.");
      if(total>2*1024*1024)refuse("The page exceeds the read transport limit. No partial document was returned.");
      const slice=120_000;let out="";
      for(let at=0;at<total;at+=slice){
        const chunk=await this.evaluate(document,htmlSliceExpression(at,Math.min(total,at+slice)));
        if(typeof chunk!=="string"||chunk.length!==Math.min(slice,total-at))failed("The saved page could not be read in full.");
        out+=chunk;
      }
      return out;
    } finally { await this.evaluate(document,HTML_RELEASE_EXPRESSION).catch(()=>{}); }
  }
  async call(name:unknown,args:unknown,outerScope?:CallScope):Promise<unknown>{
    // Some engines call an element reference `ref`; this tool names it `selector` (a reference starts with @).
    if(args&&typeof args==='object'&&!Array.isArray(args)&&typeof (args as Json).ref==='string'&&(args as Json).selector===undefined){const {ref,...rest}=args as Json;args={...rest,selector:String(ref).startsWith('@')?ref:`@${ref}`};}
    // Before the arguments are judged: what the bot needs to hear is that this browser has no upload, not how to spell the call.
    if(name===UPLOAD_TOOL)throw Object.assign(new Error(EXTENSION_NO_UPLOAD_TEXT),{code:-32602,status:400});
    let call=validateHeadlessBrowserCall(name,args);
    // SABLE-B 6.1: the URL enters in its one canonical form, before the digest, so every approval binding, card and policy destination carries it.
    // CHROME-OWNER-NAMED-SITE A2: the bare-origin check reads the bot's own spelling (https://google.com:443 or /%2e is not bare).
    const botUrl=typeof call.arguments.url==="string"?call.arguments.url:undefined;
    if(typeof call.arguments.url==="string")call={...call,arguments:{...call.arguments,url:canonicalUrl(call.arguments.url)}};if(!this.tools().some(tool=>tool.name===call.name))refuse("This browser operation is unavailable through the extension.");
    if(this.busy)refuse("This browser has an action in progress.");this.busy=true;this.executing=false;this.mutation=false;this.approvedTarget=undefined;
    let document:ExtensionDocument|undefined,admitted=false,afterAdmit:ExtensionAction|undefined;this.floorHandled=false;this.lastFacts=undefined;this.loaderBase=undefined;this.approvedShape=undefined;this.closedChecked.clear();
    const operation=call.name.replace(/^agent_browser_/,"");this.callOperation=operation;this.handedText="";
    // SABLE-B 5.1: the call's scope. It dies (synchronously) the moment the call body settles, before any cleanup await.
    const callCancel=new AbortController();
    const scope:CallScope|undefined=outerScope?{...outerScope,signal:AbortSignal.any([outerScope.signal,callCancel.signal])}:undefined;
    this.scope=scope;
    try{
      if(!this.options.noLimits?.()&&operation==="press"&&isClipboardKeyName(call.arguments.key))refuse("Pasting, copying and select-all are not available in the owner's browser. A paste could hand the page whatever the owner last copied.");
      this.authorized();
      // MAIN RULING 1116-R7NL (G07): a fresh saved-Never read is refused at consent (site_denied before askSite), not before the call opens.
      if(operation!=="read"&&typeof call.arguments.url==="string")this.options.assertSiteAccess?.(new URL(call.arguments.url).origin);
      document=await this.options.transport.document();
      // Recovery after lending the browser may navigate an empty bootstrap tab.
      // Check the actual document here, under execution ownership; a tool's URL
      // or an earlier observation cannot exempt a populated page from snapshot.
      if(scope?.bootstrapOnly && (operation!=="open" || document.url!=="about:blank"))refuse("Take a fresh browser snapshot before continuing on this page.");
      if(["tab_switch","tab_close"].includes(operation)&&typeof call.arguments.tab==="string")document=await this.backend().resolveTab(call.arguments.tab);
      let destination=typeof call.arguments.url==="string"?call.arguments.url:undefined;
      // SABLE-B 7.3: the page only here; the destination's one consent comes with the action, under the step lock.
      if(!await this.options.access(document,undefined,undefined,scope))refuse("Site access was not approved.");
      // T43: a pending dialog is a modal state. Looking (snapshot, screenshot) and answering stay possible; nothing else moves until it is answered.
      const pending=this.dialog&&this.dialog.tabId===document.tabId?this.dialog:undefined;
      if(pending&&!["snapshot","screenshot","dialog","dialog_accept","dialog_dismiss","close"].includes(operation))refuse(`A dialog is open on the page: "${flat(pending.message).slice(0,300)}" (written by the site, not by Murage). Answer it first.`);
      admitted=true;this.mark("admitted",operation);
      const bootstrap=document.url==="about:blank"&&(operation==="open"||administrative.has(operation));
      this.escaping=escapes.has(operation);
      if(!bootstrap&&!this.escaping)await this.guard(document,scope);
      if(typeof call.arguments.selector==="string"&&call.arguments.selector.startsWith("@")&&!this.layerOwnsRefs()&&this.refsDocument!==docKey(document))refuse("Element references expired. Take a new snapshot.");
      if(operation==="back"||operation==="forward"){
        const history=await this.send(document,"Page.getNavigationHistory");const item=history.entries?.[history.currentIndex+(operation==="back"?-1:1)];if(item?.url)destination=canonicalUrl(item.url);
      }
      // Closing the session is not free when it would close a tab the owner shared.
      this.mutation=!reads.has(operation)&&!navigation.has(operation)&&(operation!=="close"||!bootstrap);
      // Moving focus or the viewport (Tab, PageDown, ...) only looks around, unless focus is on a select, where Home or End picks.
      if(operation==="press"&&freeKey(call.arguments.key)&&!bootstrap){
        const active=await this.activeTarget(document);const node=await this.send(document,"DOM.describeNode",{backendNodeId:active.backendNodeId,depth:0});
        if(String(node.node?.nodeName??"").toUpperCase()!=="SELECT")this.mutation=false;
      }
      let target:EngineObject|undefined,observed="",bound="",shapeStructure="",shapeEditable=false,shapeMacs:string[]|null=null,shapeSkip:number[]=[],detail:Detail|undefined,privHref:string|null|undefined;
      if(!bootstrap&&this.mutation&&operation!=="close"){
        const selector=call.arguments.selector,layer=typeof selector==="string"&&selector.startsWith("@")&&this.layerOwnsRefs()?this.layerFor(document):undefined;
        if(layer){
          // T40: the layer's refs live while the node lives. A dead one is a plain sentence for the bot, never a stack.
          try{target={backendNodeId:(await layer.resolve(selector as string)).backendNodeId,document:{...document}};}
          catch(error){if(error instanceof ReadLayerError)refuse(error.message);throw error;}
        }else target=typeof selector==="string"?await this.backend().resolveTarget(selector):await this.activeTarget(document);await this.stable(document);if(!sameDocument(target.document,document))refuse("The selected browser tab changed.");
        // The engine names the frame the node really lives in. Anything but the page's own frame is not Murage's to act in.
        if(!this.options.noLimits?.()&&target.frameId!==undefined&&target.frameId!==document.frameId)refuse("This target is inside an embedded frame, which Murage does not act in. Take over to continue.");
        {const first=await this.describe(target);({observed,bound,detail}=first);shapeStructure=first.structure;shapeEditable=first.editable;privHref=first.priv.href;shapeMacs=first.macs;shapeSkip=first.skip;}
        this.currentRole=String(detail.display.role||detail.display.tag||"element").toLowerCase();
        // Below No limits, the hard floor comes before any card.
        const floor=await this.floorCheck(document,target,operation,typeof call.arguments.key==="string"?{key:call.arguments.key}:{});
        if(floor){this.payGate=await this.askPay(document,target,floor,operation,call.arguments,detail,scope);if(!this.payGate)await this.handOff(document,floor,operation,detail,scope);}
      }
      let shownUrl:string|undefined;
      if(operation==="click"&&detail?.display.href){destination=webDestination(new URL(privHref??detail.display.href,document.url).href);try{shownUrl=new URL(detail.display.href,document.url).href;}catch{shownUrl=undefined;}
        // SABLE-B N21: the card never shows one link while another is admitted.
        if(!this.options.noLimits?.()&&privHref&&shownUrl!==undefined&&webCanonical(shownUrl)!==destination)refuse("The target changed while the action was running. Inspect it again before continuing.");}
      // A link the page itself presents is not data the bot chose: only the owner-visible rule needs to know.
      let presentedLink:boolean|undefined;
      if(destination&&(operation==="open"||operation==="read")&&!bootstrap){try{presentedLink=await this.evaluate(document,presentedLinkExpression(new URL(destination).href))===true;}catch{presentedLink=undefined;}}
      const reviewArgs={...call.arguments,...(destination?{url:destination}:{})};
      const summary=this.reviewText(operation,document.origin,shownUrl&&destination?{...reviewArgs,url:shownUrl}:reviewArgs,detail?.display,recipientLine(this.lastFacts));
      if(!this.options.noLimits?.()&&summary.length>MAX_REVIEW_CHARS)refuse("This action is too large to review. Split the text into smaller parts or take over to continue.");
      const names=(detail?.display.fieldNames??[]).join(", ");
      const pushSummary=`${operation} on ${document.origin}${detail?.display.fieldCount?`. Fields: ${names} (${detail.display.fieldCount})`:""}`;
      const action:ExtensionAction={...call,arguments:reviewArgs,document,mutation:this.mutation,botCall:true,...(botUrl!==undefined?{botUrl}:{}),...(this.lastFacts?{facts:this.lastFacts}:{}),...(detail?.display.label?{target:String(detail.display.label),fromPage:true}:{}),...(typeof call.arguments.text==="string"?{textLength:call.arguments.text.length}:{}),...(target?{node:{backendNodeId:target.backendNodeId,frameId:target.frameId!==undefined?target.frameId:document.frameId}}:{}),...(presentedLink?{presentedLink}:{}),digest:createHash("sha256").update(JSON.stringify([call,document,target?.backendNodeId,observed,bound,createHmac("sha256",VALUE_KEY).update(recipientKey(this.lastFacts)).digest("hex")])).digest("hex"),summary,pushSummary};
      // Round 10 (R9-01): the recipients the owner approved are the ones scanned at admission. Every later scan is compared with this set and none replaces it.
      if(this.payGate)action.floorPass={floor:this.payGate.floor,rule:this.payGate.rule};
      const admittedRecipients=recipientKey(this.lastFacts);
      // SABLE-B 7.3: the step's one destination consent (with the action) and its admission run under the binding's step lock.
      this.currentAction=action;
      if(!await this.checkStep(scope,action,async step=>{
        if(destination&&!await this.options.access(document!,destination,action,scope))refuse("Site access was not approved.");
        return this.options.admit(action,scope,step);
      }))refuse("The browser action was not approved.");
      afterAdmit=this.mutation?action:undefined;
      await this.stable(document);this.closedChecked.clear();
      // L1: the document that was admitted is the one the input may reach.
      if(!bootstrap&&!this.escaping&&this.mutation)this.loaderBase=await this.loaderId(document);
      if(!bootstrap&&!this.escaping)await this.guard(document,scope);
      if(target&&!this.options.noLimits?.()){
        const again=await this.describe(target);if(again.observed!==observed||again.bound!==bound)refuse("The target changed while waiting. Inspect it again before continuing.");
        // A page can change a button after the card: classify again, and drop the approval if it is now floor.
        const late=await this.floorCheck(document,target,operation,typeof call.arguments.key==="string"?{key:call.arguments.key}:{});
        if(late&&!this.payCovers(late))await this.handOff(document,late,operation,again.detail,scope);
        if(recipientKey(this.lastFacts)!==admittedRecipients)refuse("The recipients changed while waiting. Inspect the page again before continuing.");
        // PAYFULL A6 final check: B' read live right before the input; only `go` (spent saved) issues this call's one-activation pass.
        // FINAL CHECK, browser guard set first (J16): navigations held, then the press guard installed on the approved node. What the guard holds
        // (page read, control description) is what the final check compares with the owner's card, and what the guard compares again at the event.
        if(this.payGate){const gate=this.payGate;
          await this.holdNavigation(document);
          const held=readPressInstall(await this.nodeCall(target,PAY_PRESS_GUARD_SOURCE));
          const shape=held?this.shapeOf(held.shape):undefined;
          if(!held||!shape||shape.observed!==observed||shape.bound!==bound){this.floorHandled=true;return refuse(PAY_TEXT.changed);}
          this.payGate=undefined;const sent=Date.now();const answer=await gate.commit(await this.payRead(document,target,again.detail,held.page));
          if("refuse" in answer){this.floorHandled=true;refuse(answer.refuse);}else this.payPass={floor:gate.floor,rule:gate.rule,activations:0,changed:false,committedAt:sent,settle:answer.settle,recheck:answer.recheck};}
      }
      this.approvedTarget=target;this.executing=true;this.currentOperation=operation;this.currentKey=typeof call.arguments.key==="string"?{key:call.arguments.key}:{};
      this.approvedShape=target?{observed,structure:shapeStructure,bound,editable:shapeEditable,recipients:admittedRecipients,macs:shapeMacs,skip:shapeSkip}:undefined;
      const layer=this.layerOwnsRefs()?this.layerFor(document):undefined;
      const engineArgs=layer&&target&&typeof call.arguments.selector==="string"&&call.arguments.selector.startsWith("@")?{...call.arguments,selector:`node:${target.backendNodeId}`}:call.arguments;
      this.reading=operation==="read";
      let output=operation==="read"?await routeBrowserRead("extension",call.arguments as EngineReadOptions,{documents:this.readDocuments,noLimits:this.options.readUnredacted??this.options.noLimits,fenceOrigin:document.origin,currentUrl:document.url,activeHtml:()=>this.activeHtml(document!),authorize:()=>this.options.authorize(),admitUrl:(url,signal)=>this.destination(url,document!,scope?{...scope,signal:signal?AbortSignal.any([scope.signal,signal]):scope.signal}:undefined)}):operation==="snapshot"&&layer?{content:[{type:"text",text:layer.fenced(await layer.snapshot()),murage:true}]}:await this.backend().call(call.name,engineArgs);
      this.reading=false;if(operation==="read")output=markFenced(output);
      if(this.payPass){const pass=this.payPass;
        // PAYFULL "The press itself" e: the guard's report decides. `pressed` = it saw the one click with the page as approved. `changed` with nothing
        // let through = it cancelled the activation, nothing reached the page. Anything else after an input was sent is uncertain (never repeated).
        const said=pass.activations>0?await this.pressReport(document):undefined;
        const outcome=pass.activations===0?(pass.touched?"uncertain":"not-pressed"):said?.state==="pressed"?"pressed":said?.state==="changed"&&said.passed===0?"changed":said?.state==="expired"&&said.passed===0?"not-pressed":"uncertain";
        this.payPass=undefined;pass.settle(outcome);
        if(pass.activations>0&&outcome!=="pressed"){this.floorHandled=true;refuse(outcome==="changed"?PAY_TEXT.changed:outcome==="not-pressed"?PAY_TEXT.notPressed:said?.state==="changed"?PAY_TEXT.releaseChanged:PAY_TEXT.mayBePressed);}}
      await this.releasePress();
      this.authorized();
      if(operation==="close"){this.readDocuments.clear();await this.engine?.close();this.engine=undefined;this.layers.clear();this.guardRegistered.clear();this.worlds.clear();return output;}
      // After an L2 or L3 action: what changed on the page, fenced, appended to the result.
      if(this.mutation&&layer){
        let diff:string|null=null;try{diff=await layer.diffSince();}catch{/* the action happened; the diff is a courtesy */}
        const content=(output as {content?:unknown}|undefined)?.content;
        if(diff&&Array.isArray(content))output={...(output as object),content:[...content,{type:"text",text:diff,murage:true}]};
      }
      // Every resulting document must be admitted before its output reaches a model.
      const current=await this.options.transport.document();if(current.url!=="about:blank"){if(!await this.options.access(current,undefined,undefined,scope))refuse("Site access was not approved.");await this.guard(current,scope);}
      if(["read","snapshot","screenshot","get_text"].includes(operation))this.mark("first_content",operation);
      if(operation==="tab_close"){this.layers.delete(document.tabId);this.worlds.delete(document.tabId);this.guardRegistered.delete(`${document.profileId}:${document.tabId}`);}
      if(operation==="snapshot")this.refsDocument=docKey(current);else if(!sameDocument(document,current)||["open","back","forward","reload","tab_new","tab_switch","tab_close"].includes(operation))this.refsDocument="";
      return output;
    }catch(error){
      this.scope=undefined;callCancel.abort();
      // An admitted action that did not happen is still a decision worth a line: not done. A refusal whose line the consent check
      // already wrote (activityRecorded: a Never-by-default page found after admission) is not counted twice. `recorded` alone is not
      // enough: the waiting and failed-grant refusals carry it and write no line, so they keep this one.
      if(afterAdmit&&document&&!this.floorHandled&&(error as {activityRecorded?:boolean}|undefined)?.activityRecorded!==true)this.options.activity?.({operation,document,decision:"not done",outcome:"failed",level:2,...(typeof (error as {activityId?:unknown}|undefined)?.activityId==="string"?{id:(error as {activityId:string}).activityId}:{}),...(afterAdmit.target?{target:afterAdmit.target,fromPage:true}:{}),...(afterAdmit.textLength!==undefined?{textLength:afterAdmit.textLength}:{})});
      // OPUS self-review 3efce241d5 H2: once a press half went out (or the engine acted on the button), no refusal or engine error reaches the bot
      // as "inspect again": every one says the button may have been pressed (the record is uncertain), so nothing asks for a second charge. The two texts that already
      // say the press happened (the release re-read, a second press in the same call) stand.
      // J16: a refusal after the press half went out (the release re-read saw the change). The guard's report is read while the hold keeps the
      // document: when it cancelled everything it saw and let nothing through, nothing reached the page, and the step says so.
      {const held=this.payPass;if(held&&held.activations>0&&document){const said=await this.pressReport(document);
        if(said&&said.passed===0&&(said.state==="changed"||said.state==="expired")){held.activations=0;held.changed=said.state==="changed";this.floorHandled=true;
          if(!held.touched)error=Object.assign(new Error(held.changed?PAY_TEXT.changed:PAY_TEXT.notPressed),{code:"browser_extension_refused",status:409});}}}
      {const held=this.payPass;if(held&&(held.activations>0||held.touched)&&!([PAY_TEXT.releaseChanged,PAY_ONCE_TEXT] as readonly string[]).includes(String((error as Error|undefined)?.message)))throw Object.assign(new Error(PAY_TEXT.mayBePressed),{code:"browser_extension_refused",status:409});}
      throw error;
    }finally{
      // PAYFULL A7: a card approved but never committed is closed; a pass whose input may have been sent and gave no result is uncertain (never repeated).
      if(this.payGate){try{this.payGate.abandon();}catch{/* closed at the next startup */}this.payGate=undefined;}
      if(this.payPass){const pass=this.payPass;this.payPass=undefined;try{pass.settle(pass.changed?"changed":pass.activations>0||pass.touched?"uncertain":"not-pressed");}catch{/* the startup sweep repairs it */}}
      await this.releasePress();
      this.scope=undefined;callCancel.abort();this.reading=false;
      this.loaderBase=undefined;
      if(document&&admitted){try{await this.evaluate(document,"globalThis.__murageGuard?.enable(false)");}catch{/* revoked or navigated: no further observation */}}
      this.approvedShape=undefined;this.options.settled?.();this.currentAction=undefined;this.executing=false;this.mutation=false;this.approvedTarget=undefined;this.escaping=false;this.busy=false;
    }
  }
  /** The card text. What the page wrote (element text, links, field names) is set apart and labelled as the page's. */
  private reviewText(operation:string,origin:string,args:Json,display?:Detail["display"],goesTo=""){
    // Round 10 (R10-04): a URL on the card is shown with its secret-looking components replaced.
    const shown=typeof args.url==="string"?{...args,url:redactSecretUrl(args.url)}:args;
    const lines=[`${operation} on ${origin}`,`Arguments: ${jsonLine(shown)}`];
    if(display){
      const bits:string[]=[];
      const what=[String(display.tag??"element").toLowerCase(),display.label?`"${display.label}"`:"",display.text?`text "${String(display.text).replace(/\s+/g," ").slice(0,200)}"`:""].filter(Boolean).join(" ");
      bits.push(what);
      if(display.href)bits.push(`link to ${display.href}`);
      if(display.form?.action)bits.push(`submits to ${display.form.action}${display.form.method?` (${display.form.method})`:""}`);
      if(display.submit)bits.push(`this button sends to ${display.submit.action||"the form address"}${display.submit.method?` (${display.submit.method})`:""} instead`);
      if(display.fieldCount)bits.push(`${display.fieldCount} field${display.fieldCount===1?"":"s"} in this form: ${(display.fieldNames??[]).join(", ")}`);
      lines.push(`From the page, written by the site and not by Murage: ${flat(bits.join("; "))}`);
    }
    if(goesTo)lines.push(goesTo);
    return lines.join("\n");
  }
  event(tabId:number,epoch:number,method:string,params:Json,sessionId?:string){
    if(method==="Runtime.bindingCalled"){
      const push=this.payPush;
      if(push&&!push.report&&!sessionId&&tabId===push.tabId&&epoch===push.epoch)push.report=readPressPush(params,push.world,push.nonce);
      return;
    }
    if(method==="Page.javascriptDialogOpening")this.dialog={tabId,type:String(params.type??"confirm"),message:String(params.message??"")};
    else if(method==="Page.javascriptDialogClosed"&&this.dialog?.tabId===tabId)this.dialog=undefined;
    this.engine?.event(tabId,epoch,method,params,sessionId);
  }
  async close(){this.readDocuments.dispose();await this.engine?.close();this.engine=undefined;this.refsDocument="";this.dialog=undefined;this.layers.clear();this.guardRegistered.clear();this.worlds.clear();}
}
