// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Contract 4.1: one owner-audience predicate, and every owner-only prompt
// surface registered with it. Each registered surface is run in the owner's
// thread, in a linked channel person's thread, in a peer turn a channel
// person's thread started (the task humanTask binds to that person), and in
// an owner thread whose chain a channel person started.
import { sharedLoadPrompt } from "./shared-bots-roster.ts";
import { askingPhonePrimer, emailPrimer, phonePrimer } from "./capabilities-primer.ts";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import vm from "node:vm";
import { IndependentThreadRuns, MAX_CONCURRENT_BOT_THREADS } from "./independent-thread-runs.ts";
import { LimitTurns } from "./limit-continuation.ts";
import { wiring } from "./decision-wiring/fixture.ts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { released } from "./testing/released.ts";
import { saveAboutMe } from "./about-me.ts";
import { startAdmittedTurn } from "./admitted-turn.ts";
import { _resetAutomationAncestryForTest, automationAncestry, configureAutomationAncestryFile, phoneAncestry, recordAutomationAncestry, recordTurnLevel, threadAutomationAncestry } from "./automation-ancestry.ts";
import { botPermissionMode } from "./routine-permissions.ts";
import { DATA_DIR } from "./config.ts";
import { closeDatabase, database } from "./database.ts";
import { bindHumanThread, humanTask, linkHumanBinding, observeVerifiedHuman, resolveHumanBinding, threadHumanPrincipal } from "./human-principals.ts";
import { ownerMemoryTicket } from "./memory/authority.ts";
import { audienceFingerprint, OWNER_AUDIENCE_SURFACES, ownerOnly, turnAudienceIsOwner, type OwnerAudienceSurface } from "./owner-audience.ts";
import { continuationResultsPrompt, projectCardPrompt } from "./project-prompt.ts";
import { writeSectionContext } from "./section-context.ts";
import { standingContextParts } from "./standing-context.ts";
import { Store } from "./store.ts";
import { ensureWorkspace } from "./workspace.ts";
import { appendMessage, directTurnReadmitted } from "./message-db.ts";
import { storedSender } from "./bot-read.ts";
import { workingContextPrompt } from "./working-context.ts";
import { venueTurnBlock } from "./venue-awareness.ts";
import { joiningBriefLayer, projectBoardLayer, projectBriefLayer, projectSummaryLayer } from "./project-layers.ts";
import { projectRosterLine } from "./project-roster.ts";
import { insertProjectBriefVersion } from "./project-records.ts";
import { channelToProjectRows } from "./project-settings.ts";
import { LineageAllowance } from "./memory/lineage-allowance.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const ROOT = join(import.meta.dirname, "..");

beforeEach(() => {
  closeDatabase();
  removeTempDirSync(DATA_DIR);
  mkdirSync(DATA_DIR, { recursive: true });
});

function contact(store: Store, botId: string, userId: string) {
  const bindingId = observeVerifiedHuman({ platform: "slack", connectionId: "fixture-connection", authorityId: "TEAM", userId });
  linkHumanBinding(ownerMemoryTicket(), { bindingId, expectedRevision: 1, as: "person" });
  const task = store.createTask(botId, "Channel conversation", false)!;
  bindHumanThread(task.threadId, resolveHumanBinding(bindingId));
  return task.threadId;
}

function world() {
  const store = new Store(() => ({ instanceId: "fixture", model: "fixture" }));
  const bot = store.createBot({ section: "Ops" });
  const peer = store.createBot({ section: "Ops" });
  const contactThread = contact(store, bot.id, "U-CONTACT");
  // A peer turn a channel person's thread asks for runs in a task bound to
  // that same person (index.ts ask-bot / delegate-bot).
  const peerThread = humanTask(store, peer.id, threadHumanPrincipal(contactThread))!.threadId;
  return { store, bot, peer, contactThread, peerThread };
}

/** A project with a brief, a card and a summary, for the project surfaces. */
function surfaceProject(botId: string) {
  const db = database();
  if (!db.prepare("SELECT 1 FROM project_settings WHERE group_id='surface-project'").get()) {
    channelToProjectRows(db, { groupId: "surface-project", bulletin: "PROJECT_RULES_CANARY", leadBotId: null, now: 1 });
    insertProjectBriefVersion(db, { groupId: "surface-project", summary: "", doneMeans: "DONE_CANARY", rules: "PROJECT_RULES_CANARY", whereWorkIs: [], decisions: [], updatedBy: "owner", change: "owner_edit", now: 2 });
    db.prepare("INSERT INTO project_summaries(group_id, version, text, made_by, at) VALUES('surface-project',1,'SUMMARY_CANARY','fallback',1)").run();
  }
  db.prepare(`INSERT OR IGNORE INTO project_work_items(id, group_id, number, title, assignee_bot_id, state, position, created_by, created_at, updated_at)
    VALUES(?, 'surface-project', (SELECT coalesce(max(number),0)+1 FROM project_work_items WHERE group_id='surface-project'), 'CARD_CANARY', ?, 'doing', 1, 'owner', 1, 1)`).run(`card-${botId}`, botId);
  return { groupId: "surface-project", botId, names: new Map<string, string>() };
}

/** What each registered surface puts in a turn, with its content present. */
const SURFACE_TEXT: Record<OwnerAudienceSurface, (bot: { id: string; section?: string; threadId?: string }, ownerAudience: boolean) => string> = {
  "about-me": (bot, owner) => standingContextParts(bot, { ownerAudience: owner, fileTools: true }).aboutMe,
  "memory-md": (bot, owner) => standingContextParts(bot, { ownerAudience: owner, fileTools: true }).memory,
  "team-brief": (bot, owner) => standingContextParts(bot, { ownerAudience: owner, fileTools: true }).teamBrief,
  "project-card": (_bot, owner) => projectCardPrompt(owner, { ask: "CARD_CANARY", brief: "BRIEF_CANARY", summary: released("SUMMARY_CANARY") }),
  "continuation-results": (_bot, owner) => continuationResultsPrompt(owner, [{ botName: "Dax", state: "done", answer: released("RESULT_CANARY the price is 12") }]),
  "project-brief": (bot, owner) => projectBriefLayer(database(), surfaceProject(bot.id), owner),
  "project-board": (bot, owner) => projectBoardLayer(database(), surfaceProject(bot.id), owner),
  "project-summary": (bot, owner) => projectSummaryLayer(database(), surfaceProject(bot.id), owner),
  "joining-brief": (bot, owner) => joiningBriefLayer(database(), { ...surfaceProject(bot.id), projectName: "Launch" }, owner),
  "project-roster-apps": (bot, owner) => projectRosterLine({ id: bot.id, name: "Dax", tags: ["app:gmail"], apps: ["gmail"], limits: [], role: "member" }, owner).includes("gmail") ? "apps" : "",
  "shared-load": (_bot, owner) => sharedLoadPrompt(owner, { name: "Iris", home: "Design", team: "Sales", waiting: 2 }),
  "email-primer": (_bot, owner) => emailPrimer("send", null, owner),
  "phone-primer": (_bot, owner) => phonePrimer("Phone calls are set up, but this engine cannot use them.", owner),
  "asking-phone-primer": (_bot, owner) => askingPhonePrimer(true, true, owner),
  "working-context": (bot, owner) => {
    // the bot's own reply in its direct chat, the thread the block always looks at (a thread it is not in is never read; S6 rule 1 quotes no
    // Murage line, so the canary is the only reply the block can carry)
    const thread = bot.threadId!;
    appendMessage(thread, { id: `wc-${bot.id}-${Math.random()}`, role: "bot", kind: "text", text: "WORK_CANARY sent the follow-up", at: Date.now(), from: { botId: bot.id, name: "Dax", color: "blue" } });
    return workingContextPrompt(LineageAllowance.tool(1_000_000_000), owner, { botId: bot.id, currentThreadId: "none", bots: [{ id: bot.id, threadId: thread }], groups: [], routines: [], now: Date.now() + 1 });
  },
  "where-i-belong": (bot, owner) => {
    // a project the bot is a member of, with a goal (BOT-VENUE-AWARENESS-106 D1)
    const db = database();
    if (!db.prepare("SELECT 1 FROM project_settings WHERE group_id='venue-project'").get()) channelToProjectRows(db, { groupId: "venue-project", bulletin: "", leadBotId: bot.id, now: 1 });
    const group = { id: "venue-project", name: "Launch week", threadId: "venue-room", memberIds: [bot.id], channelProject: { goal: "GOAL_CANARY ship the newsletter", status: "active" as const, startedAt: 1, updatedAt: 1 } };
    const text = venueTurnBlock(db, owner, { botId: bot.id, currentThreadId: bot.threadId ?? "none", bots: [{ id: bot.id, name: "Dax", threadId: bot.threadId ?? "none" }], groups: [group], toolMounted: false });
    if (owner) expect(text).toContain("GOAL_CANARY");
    return text;
  },
};

describe("the owner-audience predicate", () => {
  it("is the owner in the owner's thread, and not in a channel person's or in a chain one started", () => {
    const { bot, contactThread, peerThread } = world();
    expect(turnAudienceIsOwner(bot.threadId)).toBe(true);
    expect(turnAudienceIsOwner(contactThread)).toBe(false);
    expect(turnAudienceIsOwner(peerThread)).toBe(false);
    expect(turnAudienceIsOwner(bot.threadId, { rootThreadId: contactThread })).toBe(false);
    expect(turnAudienceIsOwner(bot.threadId, { rootThreadId: bot.threadId })).toBe(true);
    // words no owner surface proved it sent (a script, a bot's own shell)
    expect(turnAudienceIsOwner(bot.threadId, { origin: "unproven" })).toBe(false);
    expect(turnAudienceIsOwner(bot.threadId, { origin: "companion" })).toBe(true);
  });

  it("fingerprints the audience: owner, or the people this turn answers to", () => {
    const { store, bot, contactThread, peerThread } = world();
    expect(audienceFingerprint(bot.threadId)).toBe("owner");
    // words nobody proved are the owner's are a different audience (final round, Astra L3)
    expect(audienceFingerprint(bot.threadId, { origin: "unproven" })).not.toBe("owner");
    expect(audienceFingerprint(bot.threadId, { origin: "desktop" })).toBe("owner");
    const person = audienceFingerprint(contactThread);
    expect(person).not.toBe("owner");
    expect(audienceFingerprint(peerThread)).toBe(person);
    // the owner's thread in a chain a person started answers to both
    expect(audienceFingerprint(bot.threadId, { rootThreadId: contactThread }).split(",").sort()).toEqual([person, "workspace-owner:local:1"].sort());
    const other = contact(store, bot.id, "U-OTHER");
    const both = audienceFingerprint(other, { rootThreadId: contactThread });
    expect(both.split(",")).toHaveLength(2);
    expect(both).toBe(audienceFingerprint(contactThread, { rootThreadId: other }));
    // unproven words name the same audience whichever thread started the chain
    expect(audienceFingerprint(other, { rootThreadId: contactThread, origin: "unproven" }))
      .toBe(audienceFingerprint(contactThread, { rootThreadId: other, origin: "unproven" }));
  });
});

describe("every registered owner-only surface", () => {
  it("reaches the owner's own turn and no turn a channel person hears", () => {
    const { bot, peer, contactThread, peerThread } = world();
    saveAboutMe("ABOUT_ME_CANARY I run a candle shop");
    writeSectionContext("Ops", "BRIEF_CANARY ship on Thursdays", 1);
    for (const id of [bot.id, peer.id]) writeFileSync(join(ensureWorkspace(id), "MEMORY.md"), "# Memory\n\n- NOTEBOOK_CANARY the garden project is Fern\n");
    const cases = [
      { name: "the owner's thread", bot, owner: turnAudienceIsOwner(bot.threadId), expected: true },
      { name: "a channel person's thread", bot, owner: turnAudienceIsOwner(contactThread), expected: false },
      { name: "a peer turn a channel person started", bot: peer, owner: turnAudienceIsOwner(peerThread), expected: false },
      { name: "an owner thread in a chain a channel person started", bot: peer, owner: turnAudienceIsOwner(peer.threadId, { rootThreadId: contactThread }), expected: false },
    ];
    for (const surface of Object.keys(OWNER_AUDIENCE_SURFACES) as OwnerAudienceSurface[]) {
      for (const { name, bot: who, owner, expected } of cases) {
        const text = SURFACE_TEXT[surface]({ id: who.id, section: "Ops", threadId: who.threadId }, owner);
        expect(text.length > 0, `${surface} in ${name}`).toBe(expected);
      }
    }
  });

  it("refuses a surface nobody registered", () => {
    expect(() => ownerOnly("not-registered" as OwnerAudienceSurface, true, () => "x")).toThrow(/unregistered/);
    expect(ownerOnly("about-me", false, () => { throw new Error("built for a contact"); })).toBe("");
  });

  // The register and the code agree: a new owner-only surface is added by
  // calling ownerOnly with a new id, and the id must be registered (and so
  // covered by SURFACE_TEXT above); a registered id nobody uses is stale.
  it("the register lists exactly the surfaces the server builds through ownerOnly", () => {
    const used = new Set<string>();
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (name === "node_modules" || name === "testing") continue;
        if (statSync(path).isDirectory()) { walk(path); continue; }
        if (!name.endsWith(".ts") || name.endsWith(".test.ts") || name === "owner-audience.ts") continue;
        for (const match of readFileSync(path, "utf8").matchAll(/\bownerOnly\(\s*"([^"]+)"/g)) used.add(match[1]);
      }
    };
    walk(join(ROOT, "server"));
    expect([...used].sort()).toEqual(Object.keys(OWNER_AUDIENCE_SURFACES).sort());
    expect(Object.keys(SURFACE_TEXT).sort()).toEqual(Object.keys(OWNER_AUDIENCE_SURFACES).sort());
  });

  // The builders of owner material are reached only through ownerOnly, or
  // from the owner's own desktop view of what shapes a bot.
  it("owner material is built nowhere else", () => {
    const BUILDERS = /\b(?:aboutMePrompt|memorySystemPrompt|sectionContextSystemPrompt)\(/;
    // (audit round 2, Kimi M5: only botShapesView's own lines in index.ts)
    const indexLines = readFileSync(join(ROOT, "server", "index.ts"), "utf8").split("\n");
    const shapesStart = indexLines.findIndex(line => line.startsWith("function botShapesView("));
    const shapesEnd = indexLines.findIndex((line, index) => index > shapesStart && line === "}");
    expect(shapesStart).toBeGreaterThan(0);
    const ALLOWED: Record<string, (line: number) => boolean> = {
      "server/standing-context.ts": () => true, // each call sits inside ownerOnly (checked below)
      "server/index.ts": line => line > shapesStart && line <= shapesEnd + 1, // botShapesView: the owner's desktop view (desktop class)
    };
    const found: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        if (name === "node_modules" || name === "testing") continue;
        if (statSync(path).isDirectory()) { walk(path); continue; }
        if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue;
        const file = relative(ROOT, path).split("\\").join("/");
        const lines = readFileSync(path, "utf8").split("\n");
        lines.forEach((line, index) => {
          if (!BUILDERS.test(line) || /^\s*(?:export\s+)?function\b/.test(line) || /^\s*(?:\/\/|\*)/.test(line)) return;
          if (ALLOWED[file]?.(index + 1) && (file !== "server/standing-context.ts" || /ownerOnly\(/.test(line))) return;
          found.push(`${file}:${index + 1}: ${line.trim().slice(0, 100)}`);
        });
      }
    };
    walk(join(ROOT, "server"));
    expect(found).toEqual([]);
  });

  // The chain rule is wired where a turn is asked for or delegated (audit
  // round 2, Kimi M1): each such startTurn names the asking thread, and the
  // owner-only surfaces are decided with it.
  it("every asked or delegated turn carries the thread that started it", () => {
    // Read with the parser, not a pattern: an options object with a nested
    // brace is still checked (Kimi round 3, L1).
    const source = readFileSync(join(ROOT, "server", "index.ts"), "utf8");
    const sf = ts.createSourceFile("index.ts", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    const chained: string[] = [], missing: string[] = [];
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && node.expression.getText(sf) === "startTurn") {
        const options = node.arguments[2];
        const names = options && ts.isObjectLiteralExpression(options) ? options.properties.map(p => p.name?.getText(sf)) : [];
        if (names.includes("commsDepth")) (names.includes("chainRootThreadId") ? chained : missing).push(String(sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1));
      }
      ts.forEachChild(node, visit);
    };
    visit(sf);
    // pm-sends moved the delegation turn into the hand-off dispatch: it is the second chained start
    if (/chainRootThreadId: source,/.test(readFileSync(join(ROOT, "server", "handoff-dispatch.ts"), "utf8"))) chained.push("handoff-dispatch.ts");
    expect(missing).toEqual([]);
    expect(chained.length).toBeGreaterThanOrEqual(2);
    expect(source).toMatch(/turnAudienceIsOwner\(threadId,\{origin:opts\?\.origin,rootThreadId:opts\?\.chainRootThreadId\}\)/);
  });

  // Final round (Kimi M2): recall leaves the notebook and brief out by the
  // thread's own audience, so an unproven turn that is not shown them cannot
  // recall them. Passing the turn's audience here would reopen that.
  it("recall exclusions follow the thread's audience, never the turn's", () => {
    const source = readFileSync(join(ROOT, "server", "index.ts"), "utf8");
    const calls = [...source.matchAll(/standingContextSourceIds\(bot,\s*(humanIsOwner|turnAudienceIsOwner\(threadId\))\s*,/g)].map(match => match[1].trim());
    // the direct turn's early (resumed) bundle and its dispatch bundle, then the room turn
    expect(calls).toEqual(["humanIsOwner", "humanIsOwner", "turnAudienceIsOwner(threadId)"]);
    expect(source).toMatch(/const humanIsOwner=turnAudienceIsOwner\(threadId\);/);
  });

  // 1.0.2 R1 review (Astra H): an ask or delegation started for a not-owner turn carries that bit itself, and it decides every owner-only
  // surface of the turn it starts (About me and the notebook, the session it resumes), whatever the per-thread record reads. And a start that
  // is refused because the thread is already working never records its audience over the running turn's.
  // MAIN RULING 1115-SOURCE-PINS B: execute the entire spend-to-admission region,
  // using the real Store, busy predicate and run registry. Both waits resolve
  // in the same tick; unrelated synchronous routing services are fixtures.
  // arbiter3 Astra 1: the region runs on through directRuns.admit into the admitted start's first lines (the ancestry record), closed here by
  // the real startAdmittedTurn and a give-back that releases the run; `dispatched` marks the work after the record (the engine dispatch).
  const admittedRegion = () => {
    const source = readFileSync(join(ROOT, "server", "index.ts"), "utf8");
    const fn = source.indexOf("async function startTurnAdmitting(");
    const from = source.indexOf("  const turnSpendKey = ", fn);
    const admitAt = source.indexOf("  const run=directRuns.admit(", from);
    const startAt = source.indexOf("  void startAdmittedTurn(async () => {", admitAt);
    const end = source.indexOf("  const attemptSeqs = ", startAt);
    expect(fn).toBeGreaterThan(-1);
    expect(from).toBeGreaterThan(fn);
    expect(admitAt).toBeGreaterThan(from);
    expect(startAt).toBeGreaterThan(admitAt);
    expect(end).toBeGreaterThan(startAt);
    const section = source.slice(from, end);
    return ts.transpileModule(`globalThis.section = async function (bot, text, opts, surfacesForOwner) {\n${section}\n  dispatched.push(threadId);\n  }, (error, phase) => giveBack(run, error, phase));\nreturn run;\n};`, { compilerOptions: { target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.None } }).outputText;
  };
  const admittedContext = <T>(store: unknown, bot: { id: string; threadId: string }, directRuns: IndependentThreadRuns<T>, extra: Record<string, unknown>) => ({
    Error, Object, Boolean, Set, Map, Promise, structuredClone, process: { platform: "fixture" },
    rebuildOf: undefined, botId: bot.id, threadId: bot.threadId, humanIsOwner: true, directOwnerAudience: true,
    limitAccount: () => undefined, limitWait: undefined, loginCurrent: () => true, routineSignInMatches: wiring(["routineSignInMatches"]).routineSignInMatches,
    profile: bot, draftRun: false, store, storedSender, directRuns, MAX_CONCURRENT_BOT_THREADS, DRAFT_ONLY_HANDOFF_REFUSAL: "fixture draft-only refusal",
    directThreadBusy: wiring(["directThreadBusy"], { store, directRuns }).directThreadBusy,
    spendKeyForSelection: () => null, SpendGateRefusal: class extends Error {}, activeGroupTurnForBot: () => false, isOwnerOrigin: () => true,
    directRunInputs: new Map<string, readonly string[]>(), directTurnReadmitted,
    ownerSurfacesByThread: new Map(), unattendedMarkAction: () => "keep",
    outsideWorkMarks: new Set<string>(), // no outside event's work runs in this fixture
    isAutomationThread: () => false, automationAncestry, phoneAncestry, recordAutomationAncestry,
    admittedRoutineCeilings: new Map(), routinePeerSources: new Map(), conversationCeilings: new Map(),
    routineConversationMode: () => null, routinePeerSource: () => undefined, draftOnlySenderInChain: () => false,
    isUnattended: () => false, isCloudHome: () => false,
    turnRouting: () => ({ instance: { instanceId: "fixture", driverKind: "codex", models: {}, adapter: { capabilities: {} } } }),
    openTurnLineage: () => ({}), database, memberTurnId: () => "fixture-turn", promoteLineageThread: () => {},
    staleModelReplacement: () => null, activeProviderSelections: new Map(), fluxSelectionRefusal: () => null,
    engineCommandForTurn: () => null, turnSelection: {}, codexDefaultLine: undefined, routineOrigin: false,
    limitTurns: new LimitTurns(), engineNameOf: () => "Fixture",
    forgetGateState: () => "open", forgetGateWait: async () => {}, // 50c738b258 (MAIN-RULING :21288): no unfinished forget here, the gate is open
    startsKeptAtClose: new Set(), // 939d686443 (MAIN-RULING :17654): the fixture app is not closing
    // routing services the start gained after this fixture (6492e786e0 effort, 8deaab79f6 presence): the fixture engine takes its effort, nobody is present
    turnEffortRefused: () => false, codexCommandCarriesEffort: () => false, stampCodexEffortSent: () => {}, ownerTurnPresence: new Map(), ownerPresence: { turnBegan: () => () => {} }, modelSignIns: new Map(),
    // locals the start now computes above this region, at their values for this fixture's plain owner turn (no opts.commsDepth, no memory redispatch, no engine command)
    commsDepth: 0, engineCommand: null, humanPrincipal: "owner", memoryLastResort: false, messageOnlyFloorOwed: false, firstBusyAuthority: undefined,
    // the start's own waiting words (87841b653a, a startTurnAdmitting parameter): no waiting send and no forget crossed this fixture start
    waitingWords: { rows: [], lines: [], forget: 0 }, forgetsSince: () => [],
    memoryRefusalCauses: new Map(), directTurnRejectionOwner: () => ({ current: () => true, release: () => {} }), startAdmittedTurn,
    recordTurnLevel, botPermissionMode, // the turn's level, kept beside its ancestry record
    dispatched: [] as string[], giveBack: (run: { threadId: string; generation: string }) => directRuns.release(run),
    ...extra,
  });
  it("a start refused after the ancestry is computed leaves the running record; a failed write gives the admitted run back undispatched", async () => {
    const { store, bot } = world();
    const js = admittedRegion();
    // late refusal (draft-only hand-off, after the old record position): the routine record already on the thread stays the newest
    _resetAutomationAncestryForTest();
    recordAutomationAncestry(bot.threadId, true);
    const refusedRuns = new IndependentThreadRuns<never>();
    const refused: Record<string, unknown> = admittedContext(store, bot, refusedRuns, { draftOnlySenderInChain: () => true, profile: { ...bot, draftOnly: false } });
    vm.createContext(refused);
    vm.runInContext(js, refused);
    const outcome: unknown = await (refused.section as Function)(structuredClone(bot), "fixture turn", { origin: "desktop", userMessage: { id: "source" } }, true).catch((error: unknown) => error);
    expect(outcome).toMatchObject({ code: "draft_only_handoff" });
    expect.soft(threadAutomationAncestry(bot.threadId), "late refusal leaves the routine record").toBe(true);
    expect.soft(refusedRuns.forBot(bot.id), "late refusal admits nothing").toHaveLength(0);
    // the accepted owner start writes its record once
    const writes = vi.fn(recordAutomationAncestry);
    const okRuns = new IndependentThreadRuns<never>();
    const accepted: Record<string, unknown> = admittedContext(store, bot, okRuns, { recordAutomationAncestry: writes });
    vm.createContext(accepted);
    vm.runInContext(js, accepted);
    const run = await (accepted.section as Function)(structuredClone(bot), "fixture turn", { origin: "desktop", userMessage: { id: "source" } }, true);
    expect.soft(writes, "accepted start writes once").toHaveBeenCalledExactlyOnceWith(bot.threadId, false);
    expect.soft(threadAutomationAncestry(bot.threadId)).toBe(false);
    expect.soft(accepted.dispatched, "accepted start dispatches").toEqual([bot.threadId]);
    okRuns.release(run);
    // a ledger write that throws: the admitted run is given back through startAdmittedTurn, and nothing is dispatched
    const failRuns = new IndependentThreadRuns<never>();
    const phases: string[] = [];
    const failing: Record<string, unknown> = admittedContext(store, bot, failRuns, {
      recordAutomationAncestry: () => { throw new Error("ledger write failed"); },
      giveBack: (failed: { threadId: string; generation: string }, _error: unknown, phase: string) => { phases.push(phase); failRuns.release(failed); },
    });
    vm.createContext(failing);
    vm.runInContext(js, failing);
    await (failing.section as Function)(structuredClone(bot), "fixture turn", { origin: "desktop", userMessage: { id: "source" } }, true).catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 0));
    expect.soft(phases, "write failure gives the run back").toEqual(["setup"]);
    expect.soft(failRuns.forBot(bot.id), "write failure releases the thread").toHaveLength(0);
    expect.soft(failing.dispatched, "write failure dispatches nothing").toEqual([]);
    // Astra 1 (r4): the production ledger itself fails to write (its directory is gone). The owner record the given-back start tried to
    // write is never visible: the routine turn's record stays the newest, in memory and after a restart
    _resetAutomationAncestryForTest();
    const ledgerDir = join(DATA_DIR, "ancestry-write-fails");
    mkdirSync(ledgerDir, { recursive: true });
    configureAutomationAncestryFile(join(ledgerDir, "automation-ancestry.json"));
    recordAutomationAncestry(bot.threadId, true);
    rmSync(ledgerDir, { recursive: true, force: true });
    const diskRuns = new IndependentThreadRuns<never>();
    const diskPhases: string[] = [];
    const diskFailing: Record<string, unknown> = admittedContext(store, bot, diskRuns, {
      giveBack: (failed: { threadId: string; generation: string }, _error: unknown, phase: string) => { diskPhases.push(phase); diskRuns.release(failed); },
    });
    vm.createContext(diskFailing);
    vm.runInContext(js, diskFailing);
    await (diskFailing.section as Function)(structuredClone(bot), "fixture turn", { origin: "desktop", userMessage: { id: "source" } }, true).catch(() => {});
    await new Promise(resolve => setTimeout(resolve, 0));
    expect.soft(diskPhases, "a failed ledger write gives the run back").toEqual(["setup"]);
    expect.soft(diskFailing.dispatched, "a failed ledger write dispatches nothing").toEqual([]);
    expect.soft(threadAutomationAncestry(bot.threadId), "the failed owner record is not visible after give-back").toBe(true);
    mkdirSync(ledgerDir, { recursive: true });
    recordAutomationAncestry("other-thread", false);
    _resetAutomationAncestryForTest();
    configureAutomationAncestryFile(join(ledgerDir, "automation-ancestry.json"));
    expect.soft(threadAutomationAncestry(bot.threadId), "nor after a restart reloads the ledger").toBe(true);
    _resetAutomationAncestryForTest();
  });
  it.each([true, false])("simultaneous starts preserve the admitted audience (first owner=%s)", async firstOwner => {
    const js = admittedRegion();
    const { store, bot } = world();
    const directRuns = new IndependentThreadRuns<typeof bot>();
    const admit = vi.spyOn(directRuns, "admit");
    const audience = new Map<string, boolean>();
    const writes = vi.spyOn(audience, "set");
    // PHONEAUD (Fable H1): the automation-ancestry record follows the same rule, written once, by the admitted start only
    _resetAutomationAncestryForTest();
    const ancestryWrites = vi.fn(recordAutomationAncestry);
    const releases: Array<() => void> = [];
    const context: Record<string, unknown> = admittedContext(store, bot, directRuns, {
      spendKeyForSelection: () => "fixture-key",
      spendGate: { admitStart: () => new Promise(resolve => { releases.push(() => resolve({ ok: true })); }) },
      ownerSurfacesByThread: audience, recordAutomationAncestry: ancestryWrites,
    });
    vm.createContext(context);
    vm.runInContext(js, context);
    const start = context.section as (routingBot: typeof bot, text: string, opts: object, surfaces: boolean) => Promise<unknown>;
    const run = (surfaces: boolean) => start(structuredClone(bot), "fixture turn", { origin: "desktop", notOwnerAudience: !surfaces, automationAncestry: !surfaces, userMessage: { id: "source" } }, surfaces);
    const first = run(firstOwner), second = run(!firstOwner);
    expect(releases).toHaveLength(2);
    // No yield between these resolutions: both contenders resume together.
    releases.forEach(release => release());
    const results = await Promise.allSettled([first, second]);
    expect(results[0].status, results[0].status === "rejected" ? String(results[0].reason?.stack ?? results[0].reason) : undefined).toBe("fulfilled");
    expect(results[1]).toMatchObject({ status: "rejected", reason: { code: "thread_busy" } });
    expect(admit).toHaveBeenCalledOnce();
    expect(directRuns.forBot(bot.id)).toHaveLength(1);
    expect(directRuns.get(bot.threadId)).toBe((results[0] as PromiseFulfilledResult<unknown>).value);
    expect(writes).toHaveBeenCalledExactlyOnceWith(bot.threadId, firstOwner);
    expect(audience.get(bot.threadId)).toBe(firstOwner);
    // the refused contender carried the opposite ancestry; it never reached the record
    expect(ancestryWrites).toHaveBeenCalledExactlyOnceWith(bot.threadId, !firstOwner);
    expect(threadAutomationAncestry(bot.threadId)).toBe(!firstOwner);
    _resetAutomationAncestryForTest();
  });

  it("an explicit not-owner start decides its owner-only surfaces, and a refused start leaves the running turn's audience alone", () => {
    const source = readFileSync(join(ROOT, "server", "index.ts"), "utf8");
    const start = source.indexOf("async function startTurnAdmitting(");
    expect(start).toBeGreaterThan(-1);
    // the function up to admission: every write and refusal checked below must sit before the run is admitted
    const admit = source.indexOf("directRuns.admit(", start);
    expect(admit).toBeGreaterThan(start);
    const body = source.slice(start, admit);
    const whole = source.slice(start, source.indexOf("\nasync function ", start + 10) > 0 ? source.indexOf("\nasync function ", start + 10) : undefined);
    const surfaces = /const surfacesForOwner=([\s\S]*?);\n/.exec(body)?.[1] ?? "";
    expect(surfaces).toMatch(/&&opts\?\.notOwnerAudience!==true/);
    // About me and the notebook read that same value
    expect(whole).toMatch(/standingContextParts\(bot, \{[^}]*ownerAudience: surfacesForOwner/);
    // the session a turn resumes is keyed on the explicit bit too
    // (f6e18476c9 moved that key into directSessionAudience; the start hands it its own opts)
    expect(whole).toMatch(/directSessionAudience\(bot, threadId, opts, turnSender\)/);
    expect(whole).toContain("const turnSender = userMessage.senderSubject ?? storedSender(store, threadId, opts?.continuationCardId)\n    ?? (turnUserKind === \"SYNTHETIC\" || opts?.askerWake ? opts?.senderSubject : undefined);");
    const keyFrom = source.indexOf("function directSessionAudience(");
    expect(keyFrom).toBeGreaterThan(-1);
    expect(source.slice(keyFrom, source.indexOf("\n}\n", keyFrom))).toMatch(/turnSessionAudience\([\s\S]{0,200}opts\?\.notOwnerAudience === true/);
    // the per-thread record is written once, after the busy and thread-limit refusals
    const writes = [...body.matchAll(/ownerSurfacesByThread\.set\(threadId,surfacesForOwner\)/g)].map(match => match.index!);
    expect(writes).toHaveLength(1);
    const busy = body.indexOf("this thread or its group is already working");
    const limit = body.indexOf("this bot is already working on three threads");
    expect(busy).toBeGreaterThan(-1);
    expect(limit).toBeGreaterThan(-1);
    expect(writes[0]).toBeGreaterThan(busy);
    expect(writes[0]).toBeGreaterThan(limit);
    // and nothing from the busy refusal through admission can wait (an await would let another start in between)
    expect(body.slice(busy)).not.toMatch(/\bawait\b/);
    // Cooperative replay starts after both the claim and the visible busy mark. A wait API must not settle a starting turn as idle.
    const claimAt = whole.indexOf("directRuns.admit(");
    const busyAt = whole.indexOf('store.setTaskActivity(bot.id, threadId, "working")');
    const replayAt = whole.indexOf("const replayInputs = await");
    expect(busyAt).toBeGreaterThan(claimAt);
    expect(replayAt).toBeGreaterThan(busyAt);
    expect(whole.slice(claimAt, busyAt)).not.toMatch(/\bawait\b/);
    // with that value false the standing context carries no About me
    saveAboutMe("ABOUT_ME_CANARY I run a candle shop");
    const bot = { id: "b1", name: "B" } as Parameters<typeof standingContextParts>[0];
    expect(JSON.stringify(standingContextParts(bot, { ownerAudience: false, fileTools: false }))).not.toContain("ABOUT_ME_CANARY");
  });
});
