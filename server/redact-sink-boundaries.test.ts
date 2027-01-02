// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// L5a slice 3B: actual serialized exits. No redactor mock or test-side masking.
import { readdirSync, readFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import {historicalSinkWitnesses} from './testing/redact-sink-witnesses.ts';
import {extraSinkWitnesses} from './testing/redact-sink-extra.ts';
import type { RuntimeEvent } from "./contracts.ts";
import { EventBus } from "./harness/bus.ts";
import { closeThreadLog } from "./harness/event-log.ts";
import { wireThread, type SeqStore } from "./transcript-page.ts";
import { ownerMaskedReplyText, ownerStoredReplyText, sharedReplyText } from "./owner-display.ts";
import { addHeldSecretScrubber, HELD_SECRET_MASK, redactSecretsForSinkWalk, scanTurnText } from "./redact.ts";
import { r1Providers } from "./testing/r1-provider-fixtures.ts";
import { ToolResults } from "./tool-results.ts";
import { SubtaskTracker } from "./subtasks.ts";
import { OwnWriteHolds, OwnWriteRefusal, ownWriteCard } from './own-write-holds.ts';
import { OWNER } from './human-principals.ts';
import { gatewayBusyLogLine, gatewayBusyShortReason } from './gateway-busy-repeat.ts';
import { EngineCommandCache, displayEngineCommands, resolveCommandHandle } from './engine-commands.ts';
import { hostPowerDeps, recordNoLimitsMacPowerRefusal } from './host-power.ts';
import { removeTempDirSync } from './testing/cleanup.ts';
import { insertMemoryRecord } from "./memory/record-write.ts";
import { draftCheck } from "./outbound-secret.ts";
import { launchVerificationServer } from "../scripts/control-murage.ts";

const SECRET = "hunter2\nTAILSECRET";
const LABEL = `**password**: ${SECRET}`;
const RAW = "PRIVATE_EXECUTION_ONLY";
const UNKNOWN = "PRIVATE_UNKNOWN_KEY";
let next = 0;
function event(fields: Record<string, unknown>): RuntimeEvent {
  return { eventId: `event-${++next}`, provider: "fake", providerInstanceId: "fixture",
    threadId: `l5a-${next}`, createdAt: "2026-11-10T00:00:00.000Z", ...fields } as RuntimeEvent;
}

// PROVISIONAL INTERFACE: F4 names/signatures are frozen, but are absent on c12aaad93.
// Only the test adapter falls back to the base raw subscriber, so base produces
// a behavioral leak assertion (never a missing-import RED). Remove fallback
// after Wave 1B integration. It does not sanitize, fabricate output or skip tests.
type WireBus = EventBus & {
  subscribeAudience?: (listener: (emission: unknown) => void, options?: { durable?: boolean }) => () => void;
  subscribeExecution?: (listener: (event: RuntimeEvent) => void, options?: { durable?: boolean }) => () => void;
};
function audience(bus: EventBus, listener: (value: unknown) => void, durable = false) {
  const current = bus as WireBus;
  if (current.subscribeAudience) return current.subscribeAudience(listener, { durable });
  return (bus as unknown as { subscribe: (fn: (e: RuntimeEvent) => void, options: { durable: boolean }) => () => void })
    .subscribe(listener, { durable });
}
function execution(bus: EventBus, listener: (value: RuntimeEvent) => void) {
  const current = bus as WireBus;
  if (current.subscribeExecution) return current.subscribeExecution(listener, { durable: false });
  return (bus as unknown as { subscribe: (fn: (e: RuntimeEvent) => void, options: { durable: boolean }) => () => void })
    .subscribe(listener, { durable: false });
}
function safe(bytes: string) {
  for (const sentinel of ["hunter2", "TAILSECRET", RAW, UNKNOWN]) expect(bytes).not.toContain(sentinel);
}

const question = { id: "provider-question", question: LABEL, header: LABEL,
  options: [{ label: LABEL, description: LABEL }], multiSelect: true, allowOther: true, secret: false };
const permission = { type: "request.opened", requestType: "permission", requestId: "provider-request",
  tool: LABEL, summary: LABEL, choices: [LABEL], questions: [question], toolInput: LABEL, reason: LABEL,
  toolKind: LABEL, toolIdentity: { namespace: LABEL, name: LABEL, kind: LABEL },
  filePaths: [LABEL], toolResultDirs: [LABEL], folderTrust: { key: RAW, folder: LABEL, sources: [LABEL] },
  toolCall: { name: RAW, input: { original: RAW } }, execEnv: { ORIGINAL: RAW }, mcpMounts: [{ private: RAW }] };
// Every concrete (type,itemType/streamKind/requestType) row in M01–M30.
// These fixtures test unadmitted intake: absence of host authority must mask
// text even when a provider supplies familiar structural names or well-shaped IDs.
const MANIFEST = [
  ["M01", { type: "turn.diagnostic", category: "rate_limit", quietMs: 1 }],
  ["M02", { type: "session.started", sessionId: RAW, model: LABEL }],
  ["M03", { type: "turn.subtask", subtask: { id: RAW, label: LABEL, status: "running" }, subtasks: [{ id: RAW, label: LABEL, status: "done" }] }],
  ["M04", { type: "session.exited", reason: LABEL }],
  ["M05", { type: "turn.started" }],
  ["M06", { type: "turn.retrying", reason: LABEL, attempt: 1, delayMs: 0 }],
  ["M07", { type: "turn.completed", ok: true, stopReason: LABEL, denials: [LABEL], toolsUnavailable: [LABEL] }],
  ["M08", { type: "item.started", itemType: "tool", origin: "engine", title: LABEL, summary: LABEL, spoken: LABEL, input: { [LABEL]: LABEL }, toolKind: LABEL, toolIdentity: { name: LABEL, namespace: LABEL, kind: LABEL } }],
  ["M09", { type: "item.started", itemType: "reasoning", title: LABEL, summary: LABEL, input: { [LABEL]: LABEL }, toolKind: LABEL, toolIdentity: { name: LABEL, namespace: LABEL, kind: LABEL } }],
  ["M10", { type: "item.updated", itemType: "tool", tokens: 3 }],
  ["M11", { type: "item.updated", itemType: "reasoning", tokens: 3 }],
  ["M12", { type: "item.completed", itemType: "tool", ok: true, detail: LABEL, result: { [LABEL]: LABEL } }],
  ["M13", { type: "item.completed", itemType: "assistant_text", origin: "engine", text: LABEL }],
  ["M14", { type: "item.completed", itemType: "assistant_image", alt: LABEL, data: RAW }],
  ["M15", { type: "content.delta", streamKind: "assistant_text", delta: LABEL }],
  ["M16", { type: "content.delta", streamKind: "reasoning_text", delta: LABEL }],
  ["M17", { type: "content.reset", streamKind: "assistant_text" }],
  ["M18", { type: "content.reset", streamKind: "reasoning_text" }],
  ["M19", { type: "plan.updated", entries: [{ content: LABEL, status: "pending" }] }],
  ["M20", { type: "engine.commands", commands: [{ name: LABEL, description: LABEL, hint: LABEL, takesArguments: true }] }],
  ["M21", { type: "steer.confirmed", interjectionId: RAW }],
  ["M22", { type: "question.async", questions: [question] }],
  ["M23", permission],
  ["M24", { ...permission, requestType: "question" }],
  ["M25", { type: "request.resolved", requestId: RAW, behavior: "answer", source: "user", decidedBy: LABEL }],
  ["M26", { type: "thread.token-usage.updated", input: 1, output: 2 }],
  ["M27", { type: "turn.served-model", routed: LABEL, requested: LABEL }],
  ["M28", { type: "runtime.error", message: LABEL, details: LABEL, errorKind: LABEL, engineCode: LABEL, gatewayCode: LABEL, localFailureEngine: LABEL, providerError: { providerSaid: LABEL, providerTeam: LABEL }, diagnostic: { method: RAW } }],
  ["M29", { type: "steer.unread", interjectionIds: [RAW] }],
  ["M30", { type: "unknown.provider.variant", [UNKNOWN]: SECRET }],
] as const;

// Compile-time coverage: adding a RuntimeEvent discriminator requires a row.
const VARIANTS = {
  "turn.diagnostic": true, "session.started": true, "turn.subtask": true, "session.exited": true,
  "turn.started": true, "turn.retrying": true, "turn.completed": true, "item.started": true,
  "item.updated": true, "item.completed": true, "content.delta": true, "content.reset": true,
  "plan.updated": true, "engine.commands": true, "steer.confirmed": true, "steer.unread": true, "question.async": true,
  "request.opened": true, "request.resolved": true, "thread.token-usage.updated": true,
  "turn.served-model": true, "runtime.error": true,
} satisfies Record<RuntimeEvent["type"], true>;

const localSinkWitnesses:Record<string,()=>unknown>={
  "server/routine-sources.ts": routineSourceWitness,
  "server/memory/forget-similar.ts": forgetSimilarWitness,
  "server/subtasks.ts": () => {
    const tracker = new SubtaskTracker();
    const credential = ["fixture", "value", "7293"].join("");
    const prefix = "Read the next page. ".repeat(7);
    tracker.start("helper", `${prefix}api_key=${credential} then compare`);
    tracker.progress("helper", { activity: `Searching with api_key=${credential} then checking` });
    tracker.end("helper", true, undefined, `Found a match with api_key=${credential} then finished`);
    const [row] = tracker.snapshot();
    expect(row.ownerLabel).toBe(`${prefix}api_key=«redacted ${credential.length} chars» then compare`.slice(0, 160));
    expect(row.ownerLabel).not.toContain(credential.slice(0, 9));
    expect(row.activity).toBe(`Searching with api_key=«redacted ${credential.length} chars» then checking`);
    expect(row.result).toBe(`Found a match with api_key=«redacted ${credential.length} chars» then finished`);
  },
"server/outbound-secret.ts": () => {
  const draft = { subject: "Fixture report", text: "The report is attached.", attachments: [] };
  expect(draftCheck(draft)).toEqual({ secret: false, unread: false });
  const attachment = { contentType: "text/plain", bytes: new TextEncoder().encode(LABEL) };
  expect(draftCheck({ ...draft, attachments: [attachment] })).toEqual({ secret: true, unread: false });
},
"server/message-redaction.ts": () => historicalSinkWitnesses["server/store.ts"]!(),
"server/tool-results.ts":() => {
  const results = new ToolResults(() => 1);
  const owner = { botId: "bot", threadId: "thread" };
  const saved = results.save(owner, `prefix\n${LABEL}\n${"later-secret ".repeat(20_000)}`);
  const pages = [];
  for (let offset = 0; ;) {
    const page = results.read(owner, saved.id, offset);
    expect(page).not.toBeNull();
    pages.push(page);
    if (!page || page.nextOffset >= page.length) break;
    expect(page.nextOffset).toBeGreaterThan(offset);
    offset = page.nextOffset;
  }
  safe(JSON.stringify(pages));
  expect(JSON.stringify(pages)).not.toContain("later-secret");
  expect(results.read({ ...owner, threadId: "other" }, saved.id, 0)).toBeNull();
},
"server/memory/record-write.ts":() => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE memory_records(id,version,scopeId,kind,text,assertion,state,ownerPinned,validFrom,validTo,supersedesId,createdAt)");
    const row = { id: "memory", version: 1, scopeId: "scope", kind: "fact", text: LABEL,
      assertion: "owner-statement", state: "active" as const, validFrom: 1, createdAt: 1 };
    const original = structuredClone(row);
    insertMemoryRecord(db, row);
    const stored = db.prepare("SELECT * FROM memory_records").get();
    expect(stored).toMatchObject({ id: "memory", scopeId: "scope", assertion: "owner-statement" });
    expect(row).toEqual(original);
    safe(JSON.stringify(stored));
  } finally { db.close(); }
},
"server/gateway-busy-repeat.ts":()=>{
 const line=gatewayBusyLogLine({engineName:LABEL,errorText:LABEL},'busy',3);
 expect(line).toContain('gateway busy');safe(JSON.stringify(line));
 const reason=gatewayBusyShortReason('Fixture explanation '+LABEL);
 expect(reason).toContain('Fixture explanation');safe(JSON.stringify(reason));
},
"server/engine-commands.ts":()=>{
 const dir=mkdtempSync(join(tmpdir(),'sink-commands-'));
 try{
  const cache=new EngineCommandCache(dir);
  expect(cache.record('bot','customAcp',[{name:'fixture',description:LABEL},{name:'second',description:RAW}])).toBe(true);
  const view=displayEngineCommands(cache,'bot','customAcp',LABEL);
  expect(view.commands).toHaveLength(2);safe(JSON.stringify(view));
  expect(resolveCommandHandle(cache,'bot','customAcp',view.commands[0].handle,'')).toMatchObject({ok:true,command:{name:'fixture',args:''}});
 }finally{removeTempDirSync(dir);}
},
"server/own-write-holds.ts":()=>{
 const card=ownWriteCard({id:'hold',revision:1,state:'waiting',tool:'create_bot',bodyHash:'fixture',ref:'fixture',bodyPresent:true,
  body:{name:LABEL,password:SECRET},frozen:{targetName:LABEL,principal:OWNER,writeKeys:[]},
  botId:'bot',threadId:'thread',generation:'turn',restoreToken:null,createdAt:1,updatedAt:1,deadline:null,receipt:null,result:null});
 expect(card.holdId).toBe('hold');expect(card.detail).toContain('redacted');safe(JSON.stringify(card));
},
"server/host-power.ts":()=>{
 const platform=vi.spyOn(hostPowerDeps,'platform').mockReturnValue('darwin');
 const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
 try{
  recordNoLimitsMacPowerRefusal({},'Fixture refusal '+LABEL);
  expect(warn).toHaveBeenCalledOnce();expect(JSON.stringify(warn.mock.calls)).toContain('Fixture refusal');safe(JSON.stringify(warn.mock.calls));
 }finally{warn.mockRestore();platform.mockRestore();}
},
};

it("manifest.exhaustive", () => {
  expect(MANIFEST.map(([id]) => id)).toEqual(Array.from({ length: 30 }, (_, n) => `M${String(n + 1).padStart(2, "0")}`));
  expect([...new Set(MANIFEST.slice(0, -1).map(([, row]) => row.type))].sort()).toEqual(Object.keys(VARIANTS).sort());
});

for (const [id, fields] of MANIFEST) {
  it(`manifest.${id}.serialized`, () => {
    const logs: string[] = [];
    const bus = new EventBus((_path, data) => { logs.push(String(data)); });
    const live: string[] = [], durable: string[] = [];
    const offLive = audience(bus, value => live.push(JSON.stringify(value)));
    const offDurable = audience(bus, value => durable.push(JSON.stringify(value)), true);
    const input = event({ ...fields, raw: { source: "fixture", payload: { original: RAW } }, [UNKNOWN]: SECRET });
    try {
      bus.publish(input);
      // No vacuous "safe" verdict when a broken subscriber emitted nothing.
      expect(live.length).toBeGreaterThan(0);
      expect(durable).toEqual(live);
      safe(JSON.stringify({ live, durable, logs }));
      // Reconnect/HTTP/SSE routing is tested by 1B/2B; this is actual bus JSON,
      // not a claim that formatting it here exercises those transports.
    } finally { offLive(); offDurable(); bus.detachAll(); }
  });
  it(`manifest.${id}.execution-unchanged`, () => {
    const bus = new EventBus(() => {});
    const input = event({ ...fields, raw: { source: "fixture", payload: { original: RAW } } });
    const original = structuredClone(input);
    const seen: RuntimeEvent[] = [];
    const off = execution(bus, value => seen.push(value));
    try {
      bus.publish(input);
      expect(seen).toHaveLength(1);
      expect(seen[0]).toBe(input);
      expect(seen[0]).toEqual(original);
      expect(input).toEqual(original);
    } finally { off(); bus.detachAll(); }
  });
}

it.each(["ordinary", "no-log", "closed-log", "live-only"])("serialized.bus-all-branches.%s", branch => {
  const logs: string[] = [];
  const bus = new EventBus((_path, data) => { logs.push(String(data)); });
  const input = event(branch === "live-only" ? { type: "content.delta", streamKind: "assistant_text", delta: LABEL }
    : { type: "item.completed", itemType: "assistant_text", origin: "engine", text: LABEL });
  if (branch === "no-log") bus.omitLog(() => true);
  if (branch === "closed-log") closeThreadLog(input.threadId);
  const live: unknown[] = [];
  const off = audience(bus, value => live.push(value));
  try {
    bus.publish(input);
    expect(live.length).toBeGreaterThan(0);
    if (branch !== "ordinary") expect(logs).toEqual([]);
    safe(JSON.stringify({ live, logs }));
  } finally { off(); bus.detachAll(); }
});

it("serialized.bus-warning", () => {
  const bus = new EventBus(() => { throw new Error(LABEL); });
  const originalError = console.error;
  const captured: unknown[][] = [];
  console.error = (...args: unknown[]) => { captured.push(args.map(arg => arg instanceof Error ? arg.stack : arg)); };
  try {
    bus.publish(event({ type: "turn.started" }));
    expect(captured.length).toBeGreaterThan(0);
    safe(JSON.stringify(captured));
  } finally { console.error = originalError; bus.detachAll(); }
});

const seqStore: SeqStore = { threadNumbered: () => true, newestSeq: () => 7, messageSeq: () => 7 };
// R1 historical shared reads: server/r1redact-shared-read-http.test.ts, through the booted thread route
it.each(r1Providers)("R1 %s strict sink walk", (_name, credential) => {
  const shown = { entries: [{ summary: `Before «redacted ${credential.length} chars», after.` }] };
  expect(redactSecretsForSinkWalk({ entries: [{ summary: `Before ${credential}, after.` }] })).toEqual(shown);
  expect(redactSecretsForSinkWalk(shown)).toEqual(shown);
});

it("masks owner values in place and shows ordinary codes and IDs", () => {
  const text = 'The PIN: 4721 is saved. The password: cat is set. The secret: plum stays private. The passphrase: "blue moon" is saved. Keep token: D-4821, code: 481 and id: task-seven.';
  // q1026-basemerge (MAIN-RULING :17923 (5): redactbuild MINUS S1): the owner's view and the stored strict text both keep the 1.0.25 mask
  // RE-PINNED q1026-ownerverb r21 (MAIN-RULING 2026-12-17T15:39:49Z, owner chat verbatim; 2026-12-16T10:31:07Z (a)): the owner's view (index.ts
  // ownerMaskedReplyText(...) ?? sharedReplyText(...)) is the reply as written; the stored strict text every other reader takes keeps the mask
  expect(ownerMaskedReplyText(text, text, () => true) ?? sharedReplyText(text)).toBe(text);
  expect(ownerStoredReplyText(text, text, () => true)).toBe(
    // MAIN-RULING ownermask 2026-11-27 (H2, fail closed): an undelimited value under a must-mask label is its whole phrase up to the
    // punctuation after it, so `4721 is saved` is one value; only a delimited value (the quoted passphrase) loses just itself
    'The PIN: «redacted 13 chars». The password: «redacted 10 chars». The secret: «redacted 18 chars». The passphrase: "«redacted 9 chars»" is saved. Keep token: D-4821, code: 481 and id: task-seven.',
  );
});

it("applies the held-value scrubber on the owner and shared read paths", () => {
  const value = "lilac";
  const shown = `Before ${HELD_SECRET_MASK}, after.`;
  const remove = addHeldSecretScrubber(text => text.replaceAll(value, HELD_SECRET_MASK));
  try {
    const text = `Before ${value}, after.`;
    // RE-PINNED q1026-ownerverb r21 (MAIN-RULING 2026-12-17T15:39:49Z, owner chat verbatim; 2026-12-16T10:31:07Z (a)): the owner's own view is
    // the reply as written; the stored strict text, the wire and the turn scan (where text leaves the owner) take the held-value scrubber
    expect(ownerMaskedReplyText(text, text, () => true) ?? sharedReplyText(text)).toBe(text);
    expect(ownerStoredReplyText(text, text, () => true)).toBe(shown);
    const message = { id: "message", at: 100, role: "bot", kind: "text", text };
    expect(wireThread(seqStore, "thread", { message }).message.text).toBe(shown);
    expect(scanTurnText(text).text).toBe("«redacted»");
  } finally { remove(); }
});

for (const field of ["message", "messages", "openCards"] as const) {
  for (const slim of [true, false]) for (const legacy of [true, false]) {
    it(`historical.${field}.slim-${slim}.legacy-${legacy}`, () => {
      // Seed an old row directly, never through append/patch's new sanitizer.
      const row = { id: "old-row", kind: "text", role: "bot", text: LABEL, seq: 7, parentId: "parent" };
      const before = structuredClone(row);
      const body = field === "message" ? { message: row } : { [field]: [row] };
      const out = wireThread(seqStore, "thread", body, { slim, legacy });
      expect(row).toEqual(before);
      expect(JSON.stringify(out)).toContain("old-row");
      expect(JSON.stringify(out)).toContain("parent");
      expect(out.newestSeq).toBe(legacy ? undefined : 7);
      safe(JSON.stringify(out));
    });
  }
}
it("historical.owner-and-storage-unchanged", () => {
  const owner = { id: "owner-row", kind: "text", role: "user", origin: "desktop", text: LABEL, seq: 7 };
  const copy = structuredClone(owner);
  const out = wireThread(seqStore, "thread", { message: owner });
  expect(out.message).toEqual(owner);
  expect(owner).toEqual(copy);
});

it("serialized.model-tool-result", localSinkWitnesses["server/tool-results.ts"]);

it("serialized.memory-record-write", localSinkWitnesses["server/memory/record-write.ts"]);

async function routineSourceWitness() {
  const apps = await import("./composio.ts");
  const { collectRoutineSources } = await import("./routine-sources.ts");
  const gmail = { connected: true, accounts: [{ id: "active", status: "ACTIVE", alias: LABEL }] };
  const inventory = vi.spyOn(apps, "connectedPanelInventory").mockResolvedValue({
    kind: "ok", read: { complete: true, inventoryIdentity: "fixture", services: { gmail } },
  } as never);
  const relay = vi.spyOn(apps, "relayConnectedAppCall").mockImplementation(async (_, request) => {
    const data = { messages: [{ id: "one", subject: LABEL, sender: LABEL }] };
    const results = [{ tool_slug: "GMAIL_FETCH_EMAILS", response: { successful: true, data, error: null } }];
    const content = [{ type: "text", text: JSON.stringify({ data: { results } }) }];
    const bytes = Buffer.from(JSON.stringify({ id: (request as { id: string }).id, result: { content } }));
    return { status: 200, contentType: "application/json", bytes };
  });
  try {
    const facts = await collectRoutineSources({} as never, { botId: "bot", manual: true }, () => ({ id: "bot" } as never),
      () => {}, {}, [{ app: "gmail", accountId: "active" }, { app: "gmail", accountId: "absent", alias: LABEL }]);
    expect(facts.records).toHaveLength(1);
    expect(facts.gaps).toHaveLength(1);
    const [record] = facts.records;
    for (const field of [record!.source, record!.title, record!.sender, facts.gaps[0]]) expect(field).toContain("redacted");
    safe(JSON.stringify(facts));
  } finally { relay.mockRestore(); inventory.mockRestore(); }
}

it("S03 routine records and gaps mask account aliases and message fields", routineSourceWitness);

// Inventory is a review guard, not a substitute for any named output fixture.
const ROOT = new URL("..", import.meta.url);
const repoPath = (path: string) => relative(fileURLToPath(ROOT), path).replaceAll("\\", "/");
function productionFiles(dir = new URL("server/", ROOT)): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    if (entry.name.startsWith(".") || ["testing", "testdata", "node_modules"].includes(entry.name)) return [];
    const url = new URL(entry.name, dir);
    if (entry.isDirectory()) return productionFiles(new URL(`${entry.name}/`, dir));
    return entry.isFile() && /\.(ts|mjs|mts)$/.test(entry.name) && !/\.(test|bench|base-reference|legacy-reference)\./.test(entry.name)
      ? [fileURLToPath(url)] : [];
  }).sort();
}
function calls(path: string, visit: (node: ts.CallExpression, file: ts.SourceFile) => void) {
  const file = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  function walk(node: ts.Node) { if (ts.isCallExpression(node)) visit(node, file); ts.forEachChild(node, walk); }
  walk(file);
}

it("subscription.inventory", () => {
  const found: Record<string, number> = {};
  for (const path of productionFiles()) calls(path, node => {
    const expr = node.expression;
    if (!ts.isPropertyAccessExpression(expr)) return;
    if (expr.name.text !== "onEvent") return;
    const name = repoPath(path);
    found[name] = (found[name] ?? 0) + 1;
  });
  expect(found).toEqual({
    // R3: hidden-session execution only; outward error.engineLine crosses S17.
    "server/drivers/cli-memory-learning.ts": 2,
    "server/channels/signal/process-host.ts": 1, // transport lifecycle; never a provider output subscriber
    "server/drivers/request-delivery.ts": 1, // native release receipt/lifecycle authority only
    "server/index.ts": 1, // subprocess delegation to a private handler, with channel output sanitized separately
    "server/harness/bus.ts": 1, // sole execution/audience intake
    "server/harness/instance-holds.ts": 1, // R3 lifecycle-only accounting
    "server/harness/memory-adapter.ts": 1, // execution session/context forwarding
  });
  const ambiguous: string[] = [];
  const typedExecutionIngress: string[] = [];
  for (const path of productionFiles()) calls(path, (node, file) => {
    const expr = node.expression;
    if (ts.isPropertyAccessExpression(expr) && expr.name.text === "subscribe" &&
      /^(bus|presentedRequests)$/.test(expr.expression.getText(file))) {
      let owner: ts.Node | undefined = node;
      while (owner && !ts.isFunctionDeclaration(owner)) owner = owner.parent;
      const typed = owner && ts.isFunctionDeclaration(owner) && owner.name?.text === 'installRequestIngress'
        && owner.parameters.some(parameter => parameter.name.getText(file) === 'bus' && parameter.type?.getText(file) === 'T.RequestIngress');
      if (typed && repoPath(path) === 'server/decision/implementation.ts') { typedExecutionIngress.push('server/decision/implementation.ts:installRequestIngress'); return; }
      ambiguous.push(`${repoPath(path)}:${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}`);
    }
  });
  expect(typedExecutionIngress).toEqual(["server/decision/implementation.ts:installRequestIngress"]);
  expect(ambiguous, "F4: every EventBus subscriber must choose execution or audience").toEqual([]);
});

it('serialized.gateway-busy diagnostic and card reason',localSinkWitnesses["server/gateway-busy-repeat.ts"]);
it('serialized.engine-command menu keeps poisoned report out of display bytes',localSinkWitnesses["server/engine-commands.ts"]);
it('serialized.own-write preview masks poisoned body and frozen target',localSinkWitnesses["server/own-write-holds.ts"]);
it.each(['prepare','effect'] as const)('serialized.own-write %s refusal masks the projected result',async stage=>{
 const db=new DatabaseSync(':memory:'),bytes:string[]=[];
 const service=new OwnWriteHolds({db:()=>db,restoreToken:()=>null,valid:()=>true,stamp:()=>true,
  prepare:()=>{if(stage==='prepare')throw new OwnWriteRefusal(LABEL);return {run:before=>{before();throw new OwnWriteRefusal(LABEL);}};},
  project:row=>bytes.push(JSON.stringify({card:ownWriteCard(row),result:row.result})),
 });
 try{
  const row=service.create({botId:'bot',threadId:'thread',generation:'turn',tool:'update_bot',body:{name:'Fixture'},
   frozen:{principal:OWNER,writeKeys:['fixture']},active:()=>true});
  await service.answer(row.id,row.revision,'allow',{device:'desktop',at:Date.now()},()=>true);
  const result=service.get(row.id)!;
  expect(result.state).toBe(stage==='prepare'?'declined':'unknown');expect(result.result).toContain('redacted');
  expect(bytes.length).toBeGreaterThan(1);safe(JSON.stringify(bytes));
 }finally{db.close();}
});
it('serialized.host-power fallback diagnostic masks poisoned refusal',localSinkWitnesses["server/host-power.ts"]);

async function forgetSimilarWitness() {
  const fixture = await launchVerificationServer(process.env, undefined, {
    instrumentationSource: 'process.env.MURAGE_MEMCORE = "0";',
  });
  try {
    const door = await fetch(fixture.info.url + "/api/desktop-secret");
    expect(door.status).toBe(200);
    const { secret } = await door.json() as { secret: string };
    const post = async (path: string, body: object, status = 200) => {
      const response = await fetch(fixture.info.url + path, { method: "POST", body: JSON.stringify(body),
        headers: { "content-type": "application/json", "x-murage-surface": "desktop", "x-murage-surface-secret": secret } });
      expect(response.status).toBe(status);
      return await response.json() as { bot?: { id: string }; record?: { id: string }; similar?: { text: string }[] };
    };
    await post("/api/memory/action", { action: "configure", mode: "active" });
    const { bot } = await post("/api/bots", { name: "Notebook fixture" }, 201);
    const { record } = await post("/api/memory/action", { action: "remember", actionId: "fixture-seed", text: "My dog is called Biscuit." });
    expect(bot?.id).toBeTruthy();
    expect(record?.id).toBeTruthy();
    const folder = join(fixture.info.dataDir, "workspaces", bot!.id);
    const ordinary = "Biscuit the beagle sleeps in the kitchen.";
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "MEMORY.md"), `${ordinary}\nBiscuit’s password: ${SECRET.split("\n")[0]}\n`);
    const forgotten = await post("/api/memory/action", {
      action: "forget", kind: "record", id: record!.id, revision: 1,
      expectedHead: { state: "record", recordId: record!.id, version: 1 },
    });
    expect(forgotten.similar?.map(line => line.text)).toEqual([ordinary]);
    safe(JSON.stringify(forgotten));
  } finally { await fixture.close(); }
}

// Sinks discovered beyond the design's original short inventory are named
// explicitly here; serialized tests above exercise the added display and diagnostic exits.
const SINK_FILES: Record<string, string> = {
  // MAIN RULING INT-CONFLICT-DEFAULT a62419d6d5: classify integrated sinks with real output coverage; no inventory exemption.
  "server/attachments.ts": "S12 binary attachment name",
  "server/bot-mcp-servers.ts": "S04 server roster name",
  "server/mcp-relay.ts": "S17 remote server errors",
  "server/memory/readable.ts": "S13 legacy checkpoint binding",
  "server/owner-display.ts": "S02 owner reply and helper display",
  "server/subtasks.ts": "S02 helper display text scanned before clipping",
  "server/skill-switch.ts": "S01 skill review preview and findings",
  "server/xmind.ts": "S12 converted outline",
  "server/flux-memory-capture.ts": "S13 external capture; flux-memory-capture.test.ts serialized request body",
  "server/move-in-found.ts": "S04 imported roster names; move-in-found.test.ts credential-name exclusion",
  "server/memory/settings.ts": "S13 legacy inspect quotes; redact-output-boundaries.test.ts memory-inspect",
  "server/memory/forget-similar.ts": "S13 Similar Forget notebook suggestions excluded before owner serialization",
  "server/own-write-holds.ts": "S01 frozen writer preview and bounded result",
  "server/index.ts": "S02-S09,S17 route/fold/channel/console boundaries",
  "server/engine-commands.ts": "S04 scanned command labels; opaque execution handles",
  "server/gateway-busy-repeat.ts": "S17 gateway diagnostic presentation",
  "server/host-power.ts": "S17 bounded host capability notices",
  "server/procs.ts": "S17 subprocess diagnostic presentation",
  "server/redact.ts": "F7 shared implementation (not an output fixture)",
  "server/store.ts": "S01 stored bot display", "server/message-redaction.ts": "S01 production store adapter",
  "server/transcript-page.ts": "S02 historical copies",
  "server/inbox.ts": "S03 inbox", "server/routines.ts": "S03 routines",
  "server/tool-results.ts": "S05 model tool result", "server/tts/speech-source.ts": "S06 speech",
  "server/drivers/pi.ts": "S07 driver notices", "server/drivers/acp/core.ts": "S07 driver notices",
  "server/drivers/native.ts": "S10 native log", "server/artifacts.ts": "S12 artifact metadata",
  "server/memory/record-write.ts": "S13 records", "server/memory/capture.ts": "S13 capture",
  "server/memory/import.ts": "S13 import", "server/memory/consolidate.ts": "S13 consolidate",
  "server/memory/feedback.ts": "S14 feedback", "server/memory/pip-reflect.ts": "S14 reflection",
  "server/memory/review.ts": "S14 review", "server/memory/outcomes.ts": "S14 outcomes",
  "server/memory/authority.ts": "S15 authority", "server/memory/bring-in.ts": "S15 bring-in",
  "server/memory/reveal-capture.ts": "S15 reveal", "server/memory/identity.ts": "S15 identity",
  "server/auto-approve.ts": "S16 exact-grant execution policy", "server/done-when.ts": "S16 done-when policy",
  "server/step-facts.ts": "S16 step facts policy: a text the redaction would change is not kept",
  "server/engine-reply-check.ts": "S17 engine setup-check",
  "server/approval-text.ts": "S01 approval display", "server/approval-grant-request.ts": "S01 approval display",
  "server/routine-sources.ts": "S03 routine records and gaps",
  "server/routine-requests.ts": "S03 routine cards", "server/routine-detail-line.ts": "S03 routine details",
  "server/routine-permissions.ts": "S03 routine permission display", "server/loop-nudge.ts": "S04 notices",
  "server/refused-start.ts": "S04 refused-start notices", "server/feedback-relay.ts": "S04 feedback output",
  "server/project-memory-tools.ts": "S05 memory tool output", "server/working-context.ts": "S05 model context",
  "server/outbound-secret.ts": "H53c/H53d outbound email and voice-note check emits only a verdict",
  "server/skills.ts": "S05 skill output", "server/browser-output-redaction.ts": "S05 browser tool output",
  "server/drivers/agents-result.ts": "S05 model tool output", "server/drivers/openai-chat-tools.ts": "S05 model tool output",
  "server/image-delivery.ts": "S05 image display", "server/image-generation.ts": "S05 image output",
  "server/image-operations.ts": "S05 image operation output",
  "server/drivers/muse-code.ts": "S07 driver output", "server/drivers/mcp-readiness.ts": "S07 driver notices",
  "server/drivers/codex.ts": "S07 provider error notices",
  "server/drivers/codex-unsupported-calls.ts": "S07 driver notices", "server/drivers/lifecycle-diagnostic.ts": "S07 diagnostics",
  // q1026-sinkclass (MAIN-RULING :16227): real output fixtures in testing/redact-sink-extra.ts and on the shipped paths
  // (library-proposals.test.ts W2-SECRET, memcore-door-1025-api.test.ts W-SAVE-SECRET, memcore-reupgrade-redact-1026-api.test.ts).
  "server/library-proposals.ts": "S01 Library Add card: the agent's reason line",
  "server/memcore/door.ts": "S13 memory_save words stored on the 1.0.25 core (held and saved notes)",
  "server/memcore/re-upgrade.ts": "S13 step-back notebook lines brought back as notes; live-note match key",
  "server/memcore/legacy-v14.ts": "S13 1.0.24 records brought over as notes (memcore-reupgrade-redact-1026-api.test.ts)",
};
it("redact-callsite.inventory", async () => {
  const unclassified: string[] = [];
  let count = 0;
  for (const path of productionFiles()) calls(path, (node, file) => {
    const expression = node.expression;
    const name = ts.isIdentifier(expression) ? expression.text
      : ts.isPropertyAccessExpression(expression) ? expression.name.text : "";
    if (!/^(redactSecretsInText|redactSecretsForCard|redactSecretsForSink|sanitizeBotDisplayMessage)$/.test(name)) return;
    count++;
    const key = repoPath(path);
    if (!SINK_FILES[key]) unclassified.push(`${key}:${file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1}:${name}`);
  });
  expect(count).toBeGreaterThan(50);
  expect(unclassified, "new redactor output needs a sink classification and actual output fixture").toEqual([]);
  const witnesses={...historicalSinkWitnesses,...extraSinkWitnesses,...localSinkWitnesses};
  expect(Object.keys(witnesses).sort()).toEqual(Object.keys(SINK_FILES).sort());
  // Fail at the first witness, keeping its own assertion frame: tafix-r4b group 10 pins the inner assertion (tafix-r4b-pins.json).
  for (const [file, witness] of Object.entries(witnesses)) {
    try { await witness(); } catch (error) { if (error instanceof Error) error.message = `Sink ${file}: ${error.message}`; throw error; }
  }
});
