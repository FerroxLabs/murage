// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The static sink test of the write-time privacy lane (DESIGN-WRITETIME 2, Enforcement (b)). Completeness at write is the whole guarantee
// (risk 1): a message writer, an engine send or a tool handler that returns stored text without naming what it rests on leaks after a
// later forget. This test lists every such sink in server/ and fails on any that is not in the reviewed list below, on a reviewed count that
// moved (a sink added or removed: review it and update the list), and on any cast to a lineage brand outside the one module that may make it.
//
// Each reviewed entry says how the sink is covered: "lineage" (it goes through the brands: promptPart / toolText / buildPrompt /
// turnToolText, or the driver send types in drivers/engine-input.ts), "driver-internal" (a driver re-sending the input it was given), or
// "pending <slice>": reviewed, owned by that slice of the lane, which moves it onto the brands. A pending entry is still covered at read: a
// line with no lineage row reads "checking" and is never shown (DESIGN-WRITETIME 2, Enforcement (c)).
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

const SERVER = join(import.meta.dirname, "..");

type Category = "messageInsert" | "engineSend" | "toolHandler" | "maker";
const PATTERNS: Record<Category, RegExp> = {
  // The cached INSERT and each use of it still need review.
  messageInsert: /INSERT(?:\s+OR\s+\w+)?\s+INTO\s+messages\b|\bmessageWrite\([^,]+,\s*MESSAGE_REPLACE_SQL\b/g,
  // every driver send, steer and text-only submission (not LineageAllowance.steer(), a budget constructor)
  engineSend: /(?<!LineageAllowance)\.(?:sendTurn|steer|textOnlyTurn)(?:!|\?\.)?\(/g,
  // every Murage tool handler registry entry: project tools and the internal tool routes
  toolHandler: /projectToolHandlers\.set\(|path\s*===\s*"\/api\/internal\/|path\.startsWith\("\/api\/internal\//g,
  // every maker of engine input or tool results
  maker: /\b(?:promptPart|toolText|buildPrompt|turnToolText)\(/g,
};
const CASTS = /\bas\s+(BuiltPrompt|ToolText|PromptPart|LineageToken)\b/g;
const CAST_OWNER: Record<string, string> = { BuiltPrompt: "memory/prompt-parts.ts", ToolText: "memory/prompt-parts.ts", PromptPart: "memory/prompt-parts.ts", LineageToken: "memory/lineage-write.ts" };

type Reviewed = { count: number; covered: string };
/** The reviewed sinks: file -> category -> count and how it is covered. */
const REVIEWED: Record<string, Partial<Record<Category, Reviewed>>> = {
  "memory/fence-recovery.ts": { maker: { count: 12, covered: "lineage (three prompts built here, reviewed again 2026-12-23. handoffFramePart: a hand-off's own stored prompt line, named as that line, null once the line is gone, empty or recorded by a Forget. recentReplayPrompt: a last rebuild's recent lines, every line named one by one, refused when any of them is recorded by a Forget; the fresh human words stay their own owner-turn part. messageOnlyPrompt: static frame, fresh human input, clock and fixed prompt when stored context is unavailable; recoveryFramePart keeps card, result and range refs and refuses withdrawn hold stamps; fence-recovery.test.ts and project-recovery-frame-api.test.ts cover source withdrawal and late state changes)" } },
  "memory/lineage-warm-surface.ts": { messageInsert: { count: 2, covered: "lineage (none: a test-only seam, no production code calls it; its two inserts build fixture rows in the test database, a bot line with its source row and a foreign writer of messages.db, and write no turn text a bot or window reads)" } },
  "outside-own.ts": { toolHandler: { count: 10, covered: "lineage (none: the proxy's release door, /api/internal/turn-release/v1/verdict, only names no own tool here: it judges a result another tool already returned; MCP catalog publication is classified as no tool by 37ecc0c9d1; it reads no stored text; ownToolOfRoute only names the own tool an /api/internal path is, pure over external-marks.ts; no stored text is read or returned and nothing is written, the gate answers a marked lane turn only the fixed refusal text; ownSite (NL-WIN-1018 D1) maps a /api/internal/mcp-remote/* route to its fixed base name for the value-free mark-site log, reading no stored text)" } },
  "test-support/stepsettled-history.ts": { messageInsert: { count: 1, covered: "lineage (none: a test helper, loaded only by the stepsettled-1026 tests; it writes fixed fixture words into the test database as finished sends)" } },
  "drivers/acp/grok-win-rollback-1025.on-1025.ts": { engineSend: { count: 1, covered: "driver-internal (a test kept for a 1.0.25 checkout, never collected or loaded here; it sends the fixed text hello)" } },
  "harness/power-owner-adapter.ts": { engineSend: { count: 1, covered: "driver-internal (a wrapper passing the turn it was given, its prompt untouched, with only the owner's-own-turn mark set from the server's records)" } },
  "memcore/door.ts": { toolHandler: { count: 3, covered: "lineage (the new memory core, off unless MURAGE_MEMCORE=1; reached only through memory/routes.ts. save writes or holds a note and answers ids and state; forget answers counts; search returns note text and passages of earlier chats, which carry NO record or source ref: memory/routes.ts answers them as resting on none of the old layer, and a later forget ends the bot's kept sessions through note_epoch instead of reaching a reply by its lineage)" } },
  "message-db.ts": { messageInsert: { count: 3, covered: "lineage (one cached INSERT statement and both callers: writeMessage takes a LineageToken, and the legacy-file import records lineage and marks the thread not ready)" } },
  "drivers/engine-input.ts": { engineSend: { count: 2, covered: "lineage (sendBuiltTurn / steerBuilt: BuiltPrompt in, the send fence before every write)" } },
  "drivers/claude-s2-platform.qualification.ts": { engineSend: { count: 5, covered: "driver-internal (MAIN qualification cases submit only isolated fixture prompts through fixtureMountTurn; the file is loaded only by the qualification runner)" } },
  "drivers/acp/core.ts": { engineSend: { count: 3, covered: "driver-internal (reviewed again 2026-12-26: the third match is the active turn's own steer entry, which hands the words it was given and the same beforeWrite to acpTurnSteering: it reads no stored text and adds none; addedWords only makes a mention in somebody else's words plain text, and does nothing on Hermes and a custom ACP engine, the two that take this path. textOnlyTurn forwards its input to support; steer forwards its text and beforeWrite to the active turn, whose final writer checks turnHalted(), requires beforeWrite or throws MEMORY_CONTEXT_REVOKED, then calls beforeWrite(); server/steer-lineage.test.ts ACP steer final writer witnesses)" } },
  "harness/instance-holds.ts": { engineSend: { count: 1, covered: "driver-internal (a wrapper passing the turn it was given)" } },
  "harness/ask-note-adapter.ts": { engineSend: { count: 1, covered: "driver-internal (a wrapper passing the turn it was given, its prompt untouched, plus the nobody-at-it mark)" } },
  "harness/memory-adapter.ts": { engineSend: { count: 1, covered: "driver-internal (a wrapper passing the turn it was given)" } },
  "harness/draft-only-adapter.ts": { engineSend: { count: 3, covered: "driver-internal (a wrapper passing the turn it was given: as is, or a draft-only turn with its prompt unchanged and only its folders and integrations cut and the draft-only note added to its system text; a steer passes its text and write fence through)" } },
  "drivers/cli-memory-learning.ts": { engineSend: { count: 1, covered: "driver-internal (learning's hidden one-shot on a CLI or ACP login: the extraction prompt the memory helper built, a thread no window or bot sees, no tools, every ask denied, its events ignored by the server)" } },
  "index.ts": {
    engineSend: { count: 2, covered: "lineage (sendShellTurn sends fencedTurnInput's input; the only caller of sharedOwnerUsageTurn supplies sendShellTurn after binding the same turn, and the usage wrapper admits through dispatchSpendTurn)" },
    toolHandler: { count: 92, covered: "lineage (reviewed again 2026-12-23, 19 matches more and headless-browser gone, none hands over stored words without its refs: two memory/forget matches count an arriving forget and refuse one this turn may not make; memory/save and propose-correction refuse a test conversation, and save refuses words this turn forgot; three name the app-child kind of create-bot, ask-bot and delegate-bot for a refusal; two more, ask-bot and delegate-bot, join the body pre-read of the own-tool gate; five answer the fixed switched-off line for voice-note, generate-image, image-models, routine-requests and routines; tool-switches returns the asking bot's own on and off settings; list-teammate-cards returns bot names, a kind and an age and never a card's text, and propose-card-triage writes the Chief's own words as a line of its running turn and answers ids; skills/switch files a card for the owner and answers the skill's name, the action and the fixed summary. Before that: the internal request snapshot and agents/ask-bot auth check classify or refuse before dispatch; the pre-read classifier now includes memory save and correction; search/get return hydrated record/source provenance through json; 4f6495f025 adds create-bot to the existing body pre-read classifier: no stored text; 00447f6978 adds web-read: an authorized, turn-scoped external web document returned as untrusted content, no stored Murage text; Cloud MCP catalog publication checks an active internal capability and thread-bound catalog target, writes descriptors, and returns only {ok}; venue/post (VENUE-POST-1017, reviewed int/1018 2026-11-06): serveVenuePost answers the bot with ids and fixed lines only: the authorizeVenuePost refusals (VENUE_POST_UNAVAILABLE / NOT_AVAILABLE / NOT_PICKED / NEEDS_FULL, the 1 to 4,000 characters line), VENUE_POST_HELD with the venue id, or posted with the venue id and message id; no stored text goes back to the turn. The words the bot posts are its own, written to the venue and to a held venue_posts row with venuePostLineage (venue-post.ts): the 1:1 prefix with the shown request line plus the running turn's parents, so a forget of the owner's request or of what the turn rested on reaches the posted line; the held card's answer (answerVenuePostCard) never reaches an engine; phone tools and bot calls 1.0.9, three matches: the route class lookup that sends /api/internal/device/* to the device class, a class name and not a handler; /api/internal/device/call, which answers with phoneRpc (phones/rpc.ts): what the owner's phone read for this turn at their approval on the phone, or a fixed PHONE_COPY line, and no stored Murage text; /api/internal/needs-owner-now, which records a bot call fact and answers the fixed \"Noted.\" only; /api/internal/room-share/ask (CROSS-CHAT-READ 2.2, int/1018 2026-11-06), which re-checks the claim at every call and answers serveShareAsk's fixed lines only (SHARE_ASKED_LINE, or the refusal error such as SHARE_UNAVAILABLE), no stored text; bot email 1.0.9: two refusal answers before /api/internal/email/<tool>, which hand over the fixed EMAIL_UNAVAILABLE line only; the email tools answer through emailRuntime.call, whose mail text is fenced as outside content (email/fence.ts) and marks the turn email-derived (email/external-marks.ts, 5.4); routes that hand a turn stored or bot-written text answer through toolJson / turnToolText: tool-result, skills, the image library; venue/read-messages (1.0.7 venue awareness part 2, three matches: the route itself and the two refusal answers before it, which hand over the fixed VENUE_READ_UNAVAILABLE line only) answers through serveVenueRead -> venueToolHandlers read-messages in project-memory-tools.ts, whose substantive lines join the turn as a receipt and whose result is readMessagesToolText, turnToolText with point carries for every line whose words it shows (a stand-in shows none, and a page showing no words rests on none: murage); ask and delegate results join the turn in result-egress.ts; the rest hand over no stored text: a bot filing an MCP server switched off (answers its name and pending keys only), capabilities, connectors, browser and computer control, web search, image generation, routines, roster, staging, ask_user (ASK_USER_SHOWN and the card id) and show_widget / update_widget (WIDGET_SHOWN, the widget id and advice drawn from the bot's own widget input; the widget row is written through message-db and is not captured, capture.ts); the NOLIMITS v1 own-tool gate (outside-own.ts, reviewed int/1018 2026-11-09): the pre-read of the body for the four routes that serve several tools (bot-management, device/call, project/card-manage, project/assign) writes no message and returns no stored text: it classifies the call, answers a marked lane turn only the fixed OUTSIDE_WRITE_REFUSAL, and records ownWrite keys as data only after a 2xx)" },
    maker: { count: 13, covered: "lineage (direct and room prompts register the surviving parts after selective checks; the appended owner command is owner-turn input; skill expansion carries its refs; Chief proposal and toolJson keep their own provenance; empty working context rests on none)" },
  },
  "setup-job.ts": { engineSend: { count: 1, covered: "lineage (setupReply sends the current brief editing prompt with a fixed system instruction through learningGate, rechecking the caller guard at admission)" } },
  "memory/pip-reflect.ts": { engineSend: { count: 1, covered: "lineage (a text-only reflection over the bot's admitted sources, probe and content through one paid-call wrapper; every claim it writes cites them as memory_evidence, which the marker walks source -> records)" } },
  "memory/pip-reflect-host.ts": { engineSend: { count: 1, covered: "lineage (the text-only route the reflection calls; see pip-reflect.ts)" } },
  "memory/routes.ts": { toolHandler: { count: 17, covered: "lineage (reviewed again 2026-12-26: two more matches, memory/search and memory/get on one line, pick the calls that check the running request before either store is read: a close turn whose close was withdrawn by a Reopen is refused with RecallViewLost, and the check itself reads the request's row and returns no stored text; recall-fix-h-close-lesson.test.ts. 2026-12-23: six more matches are memory/forget, which writes the Forget stamp, checks that the owner asked in their own chat and that the turn read no outside content, forgets, and answers a fixed note, the record id and never the words; the others pick the new core's save, refuse a correction while the new core is on, and mark an owner turn's save; search/get join the running turn via noteLookup -> receiptJoinsTurn; save/correction return write or review status; the extra save check in the access-loss handler only selects a fixed close-lesson error)" } },
  "image-library-audience.ts": { toolHandler: { count: 2, covered: "lineage (an owner-audience check only; the library routes answer through toolJson in index.ts)" } },
  "internal-capabilities.ts": { toolHandler: { count: 6, covered: "lineage (none: capability routing only, no stored text; the Cloud line's /api/internal/box/v1/ prefix maps to the computer kind, the phone tools' /api/internal/device/ prefix (1.0.9) to the device kind, and the /api/internal/highlevel/ prefix (1.0.12) to the highlevel kind)" } },
  "shared-bots-roster.ts": { toolHandler: { count: 2, covered: "lineage (none: roster refusals only, no stored text)" } },
  "project-tool-routing.ts": { toolHandler: { count: 3, covered: "lineage (none: card verbs return card state, not stored lines; a card a lead writes rests on its turn, project-cards.ts)" } },
  "project-memory-tools.ts": {
    toolHandler: { count: 4, covered: "lineage (read-messages: turnToolText with point carries; bring-in: the running turn; summary and suggest: the writer's turn)" },
    maker: { count: 2, covered: "lineage" },
  },
  "loop-nudge.ts": { maker: { count: 2, covered: "lineage (a fixed note resting on none: murage; steerBusyDesk runs the send fence)" } },
  "memory/prompt-parts.ts": { maker: { count: 5, covered: "lineage (the constructors themselves)" } },
  "thread-recall.ts": { maker: { count: 1, covered: "lineage (delegation context parts name exactly the retained source lines after the loan, branch checks and shared recall release)" } },
  "room-transcript.ts": { maker: { count: 1, covered: "lineage (roomTranscriptPart)" } },
  "skills.ts": { maker: { count: 4, covered: "lineage (skills index part, skill file tool text, unchanged owner input, and expanded slash-skill text carrying tool.lineageOf)" } },
  "steer-lineage.ts": { maker: { count: 3, covered: "lineage (a steer's BuiltPrompt: the owner's words and the quote it carries; a Fuigo/Grok steer's fresh now line as its own part, resting on none: owner-turn)" } },
  "working-context.ts": { maker: { count: 2, covered: "lineage (workingContextPart)" } },
};

function sources(): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === "testing") continue;
      const path = join(dir, entry);
      if (statSync(path).isDirectory()) walk(path);
      else if (entry.endsWith(".ts") && !entry.endsWith(".test.ts") && !entry.endsWith(".d.ts")) files.push(path);
    }
  };
  walk(SERVER);
  return files;
}
/** Code lines only: a comment that names a sink is not one. */
const codeLines = (text: string) => text.split("\n").filter(line => { const t = line.trim(); return !t.startsWith("//") && !t.startsWith("*") && !t.startsWith("/*"); });

function inventory(indexSource?: string): { found: Record<string, Partial<Record<Category, number>>>; casts: string[] } {
  const found: Record<string, Partial<Record<Category, number>>> = {};
  const casts: string[] = [];
  for (const file of sources()) {
    const rel = relative(SERVER, file).split("\\").join("/");
    const text = rel === "index.ts" && indexSource !== undefined ? indexSource : readFileSync(file, "utf8");
    for (const line of codeLines(text)) {
      for (const [category, pattern] of Object.entries(PATTERNS) as Array<[Category, RegExp]>) {
        const n = line.match(pattern)?.length ?? 0;
        if (n) (found[rel] ??= {})[category] = (found[rel]![category] ?? 0) + n;
      }
      for (const match of line.matchAll(CASTS)) if (CAST_OWNER[match[1]!] !== rel) casts.push(`${rel}: as ${match[1]}`);
    }
  }
  return { found, casts };
}

function inventoryFindings(found: ReturnType<typeof inventory>["found"]): string[] {
  const unreviewed: string[] = [];
  for (const [file, categories] of Object.entries(found)) {
    for (const [category, count] of Object.entries(categories) as Array<[Category, number]>) {
      const reviewed = REVIEWED[file]?.[category];
      if (!reviewed) unreviewed.push(`${file} ${category} x${count}: not reviewed`);
      else if (reviewed.count !== count) unreviewed.push(`${file} ${category}: ${count} found, ${reviewed.count} reviewed`);
    }
  }
  for (const [file, categories] of Object.entries(REVIEWED)) {
    for (const category of Object.keys(categories) as Category[]) if (!found[file]?.[category]) unreviewed.push(`${file} ${category}: reviewed but gone (update the list)`);
  }
  return unreviewed;
}

describe("write-time sinks (DESIGN-WRITETIME 2, Enforcement (b))", () => {
  const { found, casts } = inventory();

  it("every message insert, engine send, tool handler and lineage constructor in server/ is in the reviewed list, with its reviewed count", () => {
    expect(inventoryFindings(found)).toEqual([]);
  });

  it("rejects an extra engine send in the reviewed dispatch file", () => {
    expect(inventoryFindings(found)).toEqual([]);
    const index = readFileSync(join(SERVER, "index.ts"), "utf8");
    const mutant = index.replace("() => instance.adapter.sendTurn(input), spawnFolder",
      "() => (instance.adapter.sendTurn(input), instance.adapter.sendTurn(input)), spawnFolder");
    expect(mutant).not.toBe(index);
    expect(inventoryFindings(inventory(mutant).found)).toEqual(["index.ts engineSend: 3 found, 2 reviewed"]);
  });

  it("no cast to BuiltPrompt, PromptPart or ToolText outside prompt-parts.ts, nor to LineageToken outside lineage-write.ts", () => {
    expect(casts).toEqual([]);
  });

  it("every reviewed entry says how it is covered, and none is left pending once S1 to S5 are merged", () => {
    for (const categories of Object.values(REVIEWED)) for (const entry of Object.values(categories)) expect(entry!.covered).toMatch(/^(lineage|driver-internal)\b/);
  });

  it("every server send of a turn takes a BuiltPrompt: sendProjectUsageTurn's input is contracts.ts BuiltSendTurnInput, unwrapped once by fencedTurnInput", () => {
    const index = readFileSync(join(SERVER, "index.ts"), "utf8");
    // (a Cloud home first checks its execution gate, which refuses before anything is sent: the Cloud line's requireOpen)
    // MAIN RULING 1115-SOURCE-PINS (A6): the turn is built in one place, fencedTurnInput of the BuiltSendTurnInput, after the execution
    // gate and the sign-in checks (a home-role branch) and after the input fence is validated; no other path makes the turn's text
    // 6368b4367e: before the gate, a non-prewarm turn proves its recall dispatch and strips the recall fields (no send, no turn text).
    // 70b46e7413f adds stopRoom (stops a room whose project is over budget; it carries no text), a6e33ddd910 and cdfaf55f23c the log label.
    expect(index).toContain(`async function sendProjectUsageTurn(instance: ProviderInstance, built: BuiltSendTurnInput, fence: EngineFence,
  stopRoom?: (note?: string) => Promise<ProviderStopResult>) {
  if (!built.prewarm) {
    assertRecallDispatch(built);
  }
  const { recall: _recall, recallPrepared: _recallPrepared, recallLog: _recallLog, ...engineBuilt } = built;
  let recallLogged = false;
  built = { ...engineBuilt, onEngineWrite: () => {
    if (!built.prewarm && !recallLogged) {
      recallLogged = true;
      console.info(\`turn dispatch recall=\${_recallLog ?? recallLogLabel(_recall)} thread=\${built.threadId}\`);
    }
    engineBuilt.onEngineWrite?.();
  } };
  homeExecutionGate?.requireOpen();
  let turn: SendTurnInput | undefined;
`);
    const sendBody = index.slice(index.indexOf("async function sendProjectUsageTurn("));
    const body = sendBody.slice(0, sendBody.indexOf("\n}\n"));
    expect(body.match(/fencedTurnInput\(/g)).toHaveLength(1);
    expect(body).toMatch(/turn = fencedTurnInput\(\{ \.\.\.built, releaseBinding: consumingBinding,/);
    expect(body.indexOf("assertEngineInput(fence, built.prompt);")).toBeGreaterThan(-1);
    expect(body.indexOf("assertEngineInput(fence, built.prompt);")).toBeLessThan(body.indexOf("fencedTurnInput("));
    expect(body).toMatch(/if \(!consumingBinding \|\| !turn\) throw .*MEMORY_CONTEXT_REVOKED/);
    expect(index.match(/\bsharedOwnerUsageTurn\(/g)).toHaveLength(2);
    expect(body).toContain("sharedOwnerUsageTurn(instance, turn, owner, fence, consumingBinding, sendShellTurn)");
    expect(index).not.toMatch(/\btext: withNowLine\(/);
    const contracts = readFileSync(join(SERVER, "contracts.ts"), "utf8");
    expect(contracts).toMatch(/export type BuiltSendTurnInput = Omit<SendTurnInput, "text"> & \{ readonly prompt: import\("\.\/memory\/lineage-types\.ts"\)\.BuiltPrompt \};/);
  });

  it("the driver send types are the only place a BuiltPrompt becomes adapter text, and they run the send fence", () => {
    const engineInput = readFileSync(join(SERVER, "drivers/engine-input.ts"), "utf8");
    // MAIN RULING 1115-SOURCE-PINS (A6): the send fence runs inside one shared callback, which is the beforeSubmit (and, bound with the
    // wire fence, the final writer's check) of sendTurn, and the beforeWrite wrapper of steer
    expect(engineInput).toMatch(/const callback = \(\) => \{ checkEngineInput\(fence, prompt, 0, "prompt"\); const attempt = beforeSubmit\?\.\(\); assertEngineInput\(fence, prompt\); return attempt; \};/);
    expect(engineInput).toMatch(/bindEngineWireFence\(callback, bytes => assertEngineInput\(fence, prompt, bytes\),/);
    expect(engineInput).toMatch(/beforeSubmit: callback, fencedWrite/);
    expect(engineInput).toMatch(/beforeWrite\?\.\(\); assertEngineInput\(fence, prompt\);\n  \};/);
    const unwraps = sources().filter(file => /\bengineText\(/.test(codeLines(readFileSync(file, "utf8")).join("\n"))).map(file => relative(SERVER, file).split("\\").join("/"));
    expect(unwraps).toEqual(["drivers/engine-input.ts"]);
  });

  it("the S2 tool handlers return what they rest on: read-messages through turnToolText, bring-in with the running turn", () => {
    const tools = readFileSync(join(SERVER, "project-memory-tools.ts"), "utf8");
    // MAIN RULING 1115-SOURCE-PINS (A6): the running turn can be the call's own consumingTurn; the read text still goes through
    // readMessagesToolText and bring-in still carries that same turn
    expect(tools).toMatch(/return toolResult\(result, readMessagesToolText\(call\.consumingTurn \?\? consuming, read\), \{ prepare, commit \}\);/);
    expect(tools).toMatch(/botInitiated: true, turn: call\.consumingTurn,/);
    const bringIn = readFileSync(join(SERVER, "memory/bring-in.ts"), "utf8");
    // (A6: the parents are proposed then committed; a staged call hands them back with its consumingTurn for the caller to commit)
    expect(bringIn).toMatch(/if \(input\.turn\) commitTurnParents\(proposeTurnParents\(input\.turn, broughtRefs\)\);/);
    expect(bringIn).toMatch(/provenance: \{ refs: broughtRefs, consumingTurn: input\.turn/);
    expect(bringIn).toMatch(/if \(input\.turn\) writeRecordLineage\(db, \{ kind: "record", id: recordId, version: 1, scopeId: room \}, input\.turn\);/);
  });

  // Static shape pin only. The behaviour (held row lineage, posted line lineage rows and thread flow) is witnessed through the real
  // POST /api/internal/venue/post dispatch in server/internal-response-fence.test.ts "T-VENUE-POST-LINEAGE".
  it("the venue/post handler (VENUE-POST-1017) writes the post with its lineage and hands the bot ids and fixed lines only", () => {
    const index = readFileSync(join(SERVER, "index.ts"), "utf8");
    const start = index.indexOf("function serveVenuePost(");
    expect(start).toBeGreaterThan(-1);
    const serve = index.slice(start, index.indexOf("\n}\n", start));
    expect(serve).toMatch(/const messageId = held\.row\.stableId;/);
    expect(serve).toMatch(/store\.appendMessage\(target, venuePostRow\(bot, record\.threadId, text\), messageId, undefined, undefined,\s+venuePostLineage\(record\.threadId, record\.botId, undefined, \[record\.request\.messageId\]\)\);/);
    expect(serve).toMatch(/const lineage = venuePostLineage\(record\.threadId, record\.botId, undefined, \[record\.request\.messageId\]\);/);
    expect(serve).toMatch(/holdVenuePost\(database\(\), \{[\s\S]*?lineage: JSON\.stringify\(lineage\) \}\);/);
    // every answer body is a refusal verdict, the held note, or ids
    const bodies = [...serve.matchAll(/body: (\{[^}]*\}|verdict\.body)/g)].map(match => match[1]);
    expect(bodies).toEqual([
      "verdict.body",
      "{ error: VENUE_POST_UNAVAILABLE }",
      "{ error: VENUE_POST_UNAVAILABLE }",
      "{ held: true, venueId: group.id, note: VENUE_POST_HELD }",
      "{ posted: true, venueId: group.id, messageId: existing.id }",
      "{ posted: true, venueId: group.id, messageId: line.id }",
    ]);
  });
});
