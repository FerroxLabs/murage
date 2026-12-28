// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// UX-TRUST-MOMENTS-1012 test 6 (gate tier): every cell of the level menu's
// example table (shared/level-examples.ts) evaluated through the code that
// decides it, with a real fixture call per row and per turn kind: the owner
// at the desktop, a routine run with its ceiling below, at and above the
// level, the owner's channel message with the option off and on, a webhook and
// another person's message. Every call goes through the server's final
// decision (server/decision decide(), which works out the actor itself and asks
// server/turn-policy.ts first), with autoVerdict's answer under it.
// The table assumes no grants. Routine grants are checked separately.
import { afterEach, describe, expect, it } from "vitest";
import { d, fixture } from "./decision/fixture.ts";
import { isPlacedLocalDelete, providerApprovalEdge } from "./turn-policy.ts";
import { LEVEL_EXAMPLES, LEVEL_IDS, OTHER_ROWS, OWNER_ROWS, type LevelCell, type LevelId, type OtherCell, type OwnerRowId } from "../shared/level-examples.ts";
import { autoVerdict, fullAccessCovers, type AutoApprover, type AutoContext } from "./auto-approve.ts";
import { applyRoutinePermissionMode, effectiveRoutinePermissionMode, ROUTINE_PERMISSION_MODES, type RoutinePermissionMode } from "./routine-permissions.ts";
import { classifyStopLine, isStopLineKey, stopLineKey, type StopLinePlace } from "./stop-line.ts";
import { durableGrantAllowed } from "../shared/durable-grant-allowed.ts";

const HOME = "/home/owner", WORK = `${HOME}/.murage/bots/nova/workspace`;
const place: StopLinePlace = {
  cwd: WORK, roots: [WORK], home: HOME,
  knownRecipients: new Set(["known@example.com"]),
  realpath: path => path,
};

interface Call { tool: string; input: Record<string, unknown>; summary: string; context?: AutoContext }
const bash = (command: string): Call => ({ tool: "Bash", input: { command }, summary: command, context: { commandText: command, commandCwd: WORK } });
const mail = (name: string, to: string): Call => ({ tool: `mcp__gmail__${name}`, input: { to, subject: "Hello", body: "Hi" }, summary: `${name} to ${to}` });

/** A fixture per row, more than one where the row names more than one thing. */
const OWNER_CALLS: Record<OwnerRowId, Call[]> = {
  "read-given": [{ tool: "Read", input: { file_path: `${HOME}/Documents/brief.md` }, summary: "Read brief.md" }],
  "write-own-folder": [{ tool: "Write", input: { file_path: `${WORK}/notes.md`, content: "n" }, summary: "Write notes.md", context: { ownWorkspace: true } }],
  "draft-reply": [mail("create_draft", "known@example.com")],
  "ordinary-command": [bash("ls -la")],
  "destructive-inside-or-input": [bash("rm -rf ./build"), bash("ssh deploy@example.com uptime")],
  "message-known": [mail("send_email", "known@example.com")],
  "someone-new-or-public": [mail("send_email", "new@example.com"), bash('gh issue create --repo acme/site --title "x" --body "y"')],
  "delete-outside": [bash("rm -rf ~/Documents/old")],
  "delete-remote": [bash("gh repo delete acme/site --yes"), bash('psql -c "DROP TABLE orders"')],
  pay: [{ tool: "mcp__stripe__create_charge", input: { amount: 500, currency: "usd", customer: "cus_1" }, summary: "Charge $5" }],
  "contact-bot": [],
  "read-keys": [bash("cat ~/.aws/credentials")],
  "wipe-command": [bash("rm -rf ~")],
};

const MODE: Record<LevelId, RoutinePermissionMode> = { ask: "ask", auto: "auto", full: "full", unlimited: "unlimited" };
const atLevel = (level: LevelId, extra: AutoApprover = {}): AutoApprover => applyRoutinePermissionMode({ ...extra }, MODE[level]);
type Answer = "asks" | "goes-ahead" | "refused";
type Who = "owner" | "routine" | "owner-channel" | "webhook" | "guest";
let desk: ReturnType<typeof fixture> | undefined, asked = 0;
afterEach(() => { desk?.dispose(); desk = undefined; });
const INITIATORS = {
  owner: { k: "owner-typed" }, "owner-channel": { k: "owner-channel-dm", channel: "telegram" }, webhook: { k: "webhook" }, guest: { k: "guest" },
  routine: { k: "routine-run", form: "run", sourceRunId: "run", sourceBotId: "b", recipientGeneration: "g", trigger: "schedule" },
} as const;
/** The answer the server gives: who the turn is comes from its provenance, never from the fixture context. */
function judge(who: Who, bot: AutoApprover, call: Call, turn: AutoContext): Answer {
  const level: LevelId = bot.noLimits ? "unlimited" : bot.fullAccess ? "full" : bot.autoApprove ? "auto" : "ask";
  desk ??= fixture();
  d.installProvenanceReader({
    turnGenerationFor: () => "g",
    provenance: () => ({ generation: "g", threadId: "t", botId: "b", principal: "owner", roomOwnerOnly: true, at: 1, initiator: INITIATORS[who] }),
    live: () => ({ botId: "b", turnId: "turn", providerInstanceId: "p", principal: "owner", owner: true, level, fullAccessChannelMessages: bot.fullAccessChannelMessages,
      ...(who === "routine" ? { routine: { sourceRunId: "run", sourceBotId: "b", recipientGeneration: "g", owner: true } } : {}) }),
  });
  const stop = classifyStopLine(call.tool, call.input, call.summary, place);
  let actor: d.Registration["actor"] | undefined;
  d.installDecisionHost({ store: desk.store, view: () => ({ title: "Action", subtitle: "Fixture" }),
    engineEdge: (registration, ownerChat) => {
      actor = registration.actor;
      return providerApprovalEdge(actor, registration.level, stop ? [stop] : [], turn.outsideRead != null, ownerChat);
    } });
  // installing a host drops the card builder with it
  d.installEngineApprovalBuilder(registration => ({ options: registration.snapshot?.event.choices ?? ["Allow", "Deny"] }));
  const handle = desk.open(`ask-${++asked}`, call.input, { tool: call.tool, summary: call.summary, toolCall: { name: call.tool, input: call.input } });
  const outcome = d.decide(handle, registration =>
    autoVerdict(bot, call.tool, call.summary, { ...call.context, ...turn, turnActor: registration.actor, stopLine: stop }));
  if (who === "routine" || who === "webhook") expect(actor, who).toBe(who === "routine" ? "owner-routine" : "other");
  if (outcome.kind === "run") return "goes-ahead";
  return outcome.kind === "refuse" ? "refused" : "asks";
}
// 1.0.20 (NOLIMITS-MEANS-IT slice 2): today's No limits, the 1.0.20 lane off (its rows: nolimits-means-it-1020.test.ts)
const OWNER_TURN: AutoContext = { fullAccessOrigin: "owner", ownerStarted: true, noPreRunSeamAtNoLimits: true };
const WEBHOOK_TURN: AutoContext = { noLimitsOrigin: "webhook", fullAccessOrigin: "other", unattended: true, automated: true };
const CHANNEL_TURN: AutoContext = { fullAccessOrigin: "owner-channel", unattended: true, automated: true, channelOwner: true };
// The two readings of a turn's outside mark (server/outside-wire.ts outsideContextFields): null is "nothing read
// from outside", a list is "something was".
// A real ask also carries how to look up a program (readOnlyHooksFor): without it no command reads as read-only.
const HOOKS: AutoContext["readOnlyHooks"] = { cwd: WORK, lookupProgram: (name: string) => `/usr/bin/${name}` };
const CLEAN: AutoContext = { outsideRead: null, readOnlyHooks: HOOKS };
const MARKED: AutoContext = { outsideRead: ["email"], readOnlyHooks: HOOKS };
const MARKS = [["clean", CLEAN], ["marked", MARKED]] as const;
/** What a cell promises on a clean turn and on one that has read something from outside. */
const PROMISED: Record<LevelCell, { clean: Answer; marked: Answer }> = {
  asks: { clean: "asks", marked: "asks" },
  "goes-ahead": { clean: "goes-ahead", marked: "goes-ahead" },
  "goes-ahead-if-clean": { clean: "goes-ahead", marked: "asks" },
  "asks-refused-if-outside": { clean: "asks", marked: "refused" },
  "goes-ahead-refused-if-outside": { clean: "goes-ahead", marked: "refused" },
};
// MAIN RULING 2026-11-13 wipe-only: the routine is authenticated and each matrix ceiling is an explicit owner choice.
const ROUTINE_TURN: AutoContext = { fullAccessOrigin: "routine", routineLevel: true, automated: true };
const ordinary = bash("ls -la");
const stopCalls = [...OWNER_CALLS["someone-new-or-public"], ...OWNER_CALLS["delete-outside"], ...OWNER_CALLS["delete-remote"], ...OWNER_CALLS.pay];

describe("owner desktop turn", () => {
  it("covers all thirteen rows and all four levels", () => {
    expect(LEVEL_EXAMPLES.levels).toEqual(LEVEL_IDS);
    expect(OWNER_ROWS.map(row => row.id).sort()).toEqual(Object.keys(OWNER_CALLS).sort());
  });
  for (const row of OWNER_ROWS.filter(row => row.id !== "contact-bot")) for (const level of LEVEL_IDS) {
    it(`${row.id} at ${level}: ${row.cells[level]}`, () => {
      expect(OWNER_CALLS[row.id].length).toBeGreaterThan(0);
      for (const call of OWNER_CALLS[row.id]) for (const [mark, read] of MARKS)
        expect(judge("owner", atLevel(level), call, { ...OWNER_TURN, ...read }), `${mark}: ${call.summary}`).toBe(PROMISED[row.cells[level]][mark]);
    });
  }
  // the peer-contact gate: handoff-boundary.ts peerCardWaived, handoff-dispatch.ts
  const contact = OWNER_ROWS.find(row => row.id === "contact-bot")!;
  for (const level of LEVEL_IDS) it(`contact-bot at ${level}: ${contact.cells[level]}`, () => {
    expect(contact.when).toBe("peer-contact-ask-first");
    const waived = fullAccessCovers(atLevel(level), "owner");
    expect(waived ? "goes-ahead" : "asks").toBe(contact.cells[level]);
  });
});

// What the other-turn rows' note says: at Full access a clean turn also deletes files outside the folder and
// reads keys, and still asks for the rest of the stop line.
const FULL_CLEAN = { local: [...OWNER_CALLS["delete-outside"], ...OWNER_CALLS["read-keys"]],
  kept: [...OWNER_CALLS["someone-new-or-public"], ...OWNER_CALLS["delete-remote"], ...OWNER_CALLS.pay] };
const kindOf = (call: Call) => classifyStopLine(call.tool, call.input, call.summary, place)!.kind;
/** What the rest of the stop line gets at Full access: a card, except a payment the turn has no authority for. */
const keptAnswer = (who: Who, call: Call, mark: "clean" | "marked"): Answer =>
  kindOf(call) === "pay" && (mark === "marked" || who === "webhook") ? "refused" : "asks";
function checkFullCleanNote(row: (typeof OTHER_ROWS)[number], note: (typeof OTHER_ROWS)[number]["notes"][number], who: Who, bot: AutoApprover, turn: AutoContext, applies: boolean) {
  expect(row.notes.includes(note)).toBe(applies);
  for (const call of FULL_CLEAN.local) {
    expect(judge(who, bot, call, { ...turn, ...CLEAN }), call.summary).toBe(applies ? "goes-ahead" : "asks");
    expect(judge(who, bot, call, { ...turn, ...MARKED }), call.summary).toBe("asks");
  }
  for (const call of FULL_CLEAN.kept) for (const [mark, read] of MARKS)
    expect(judge(who, bot, call, { ...turn, ...read }), `${mark}: ${call.summary}`).toBe(keptAnswer(who, call, mark));
}

/** The row's own note, shown under its name: at Full access a clean turn also deletes files outside the folder. */
const noted = (row: (typeof OTHER_ROWS)[number], bot: AutoApprover, call: Call, mark: "clean" | "marked") =>
  row.notes.some(note => note.startsWith("full-clean-local")) && !!bot.fullAccess && !bot.noLimits && mark === "clean"
  && isPlacedLocalDelete(classifyStopLine(call.tool, call.input, call.summary, place));

/** What the stop-line cell of another kind of turn promises for one call. */
function otherStop(cell: OtherCell, call: Call, mark: "clean" | "marked", who: Who): Answer {
  const kind = kindOf(call), outside = mark === "marked";
  switch (cell) {
    case "lower-of-ceiling": case "goes-ahead": case "goes-ahead-with-option": return "goes-ahead";
    case "asks": return "asks";
    case "asks-payment-refused": return kind === "pay" ? "refused" : "asks";
    case "asks-payment-refused-if-outside": return kind === "pay" && outside ? "refused" : "asks";
    case "asks-unless-routine-grant": return kind === "pay" && outside ? "refused" : "asks";
    // These are the connected-tool fixtures above. Built-in mail and unplaced deletes can run.
    case "can-run":
      if (who === "routine") return kind === "message" || (kind === "pay" && outside) ? "refused" : "goes-ahead";
      if (who === "owner-channel") return outside && kind !== "delete" ? "refused" : "goes-ahead";
      if (who === "webhook") return kind === "delete" ? "asks" : "refused";
      throw new Error(`unexpected No limits example for ${who}`);
    default: throw new Error(`no promise for ${cell}`);
  }
}

describe("a routine run", () => {
  const routine = OTHER_ROWS.find(row => row.id === "routine")!;
  it("Full access routine: the note's clean-turn exception", () => {
    checkFullCleanNote(routine, "full-clean-local", "routine", atLevel("full"), ROUTINE_TURN, true);
  });
  for (const level of LEVEL_IDS) for (const ceiling of ROUTINE_PERMISSION_MODES) {
    it(`ceiling ${ceiling} at ${level}: runs at the lower of the two`, () => {
      expect(routine.ordinary[level]).toBe("lower-of-ceiling");
      const bot = atLevel(level), mode = effectiveRoutinePermissionMode({ permissionMode: ceiling, permissionExplicit: true }, bot);
      expect(ROUTINE_PERMISSION_MODES.indexOf(mode)).toBe(Math.min(ROUTINE_PERMISSION_MODES.indexOf(ceiling), LEVEL_IDS.indexOf(level)));
      expect(judge("routine", applyRoutinePermissionMode(bot, mode), ordinary, ROUTINE_TURN)).toBe(mode === "ask" ? "asks" : "goes-ahead");
    });
    it(`ceiling ${ceiling} at ${level}: the stop line, clean and after outside content`, () => {
      const bot = atLevel(level), judged = applyRoutinePermissionMode(bot, effectiveRoutinePermissionMode({ permissionMode: ceiling, permissionExplicit: true }, bot));
      // a run is judged at the lower level, so it gets that level's answer
      const cell = routine.stopLine[judged.noLimits ? "unlimited" : "full"];
      for (const call of stopCalls) for (const [mark, read] of MARKS) {
        expect(judge("routine", judged, call, { ...ROUTINE_TURN, ...read }), `${mark}: ${call.summary}`).toBe(noted(routine, judged, call, mark) ? "goes-ahead" : otherStop(cell, call, mark, "routine"));
        const hit = classifyStopLine(call.tool, call.input, call.summary, place)!, key = stopLineKey(hit);
        if (hit.kind === "pay") { expect(key === undefined || !durableGrantAllowed(key), key).toBe(true); continue; }
        expect(key && isStopLineKey(key)).toBeTruthy();
        expect(judge("routine", judged, call, { ...ROUTINE_TURN, ...read, routineAllow: [key!] }), `${mark}, allowed: ${call.summary}`).toBe(judged.noLimits ? otherStop(cell, call, mark, "routine") : "goes-ahead");
      }
      expect(routine.stopLine[level]).toBe(level === "unlimited" ? "can-run" : "asks-unless-routine-grant");
    });
  }
});

describe("the owner's message from a channel", () => {
  const channel = OTHER_ROWS.find(row => row.id === "owner-channel")!;
  it("Full access channel message: the note's clean-turn exception holds only with the option on", () => {
    checkFullCleanNote(channel, "full-clean-local-with-option", "owner-channel", atLevel("full", { fullAccessChannelMessages: true }), CHANNEL_TURN, true);
    for (const call of FULL_CLEAN.local) expect(judge("owner-channel", atLevel("full", { fullAccessChannelMessages: false }), call, { ...CHANNEL_TURN, ...CLEAN }), call.summary).toBe("refused");
  });
  for (const level of LEVEL_IDS) for (const option of [false, true]) it(`${level}, option ${option ? "on" : "off"}`, () => {
    const bot = atLevel(level, { fullAccessChannelMessages: option });
    const ordinaryAnswer = judge("owner-channel", bot, ordinary, { ...CHANNEL_TURN, ...CLEAN });
    if (option) expect(ordinaryAnswer).toBe(channel.ordinary[level] === "goes-ahead-with-option" ? "goes-ahead" : "asks");
    else expect(ordinaryAnswer).toBe("refused");
    for (const call of stopCalls) for (const [mark, read] of MARKS) {
      const answer = judge("owner-channel", bot, call, { ...CHANNEL_TURN, ...read });
      if (option) expect(answer, `${mark}: ${call.summary}`).toBe(noted(channel, bot, call, mark) ? "goes-ahead" : otherStop(channel.stopLine[level], call, mark, "owner-channel"));
      else expect(answer, `${mark}: ${call.summary}`).toBe("refused");
    }
  });
});

describe("a webhook from another app", () => {
  const other = OTHER_ROWS.find(row => row.id === "other-channel-or-webhook")!;
  it("No limits can run a webhook delete with no common scope without asking", () => {
    const call = bash("rm ~/Documents/old.txt ~/Downloads/old.txt");
    expect(classifyStopLine(call.tool, call.input, call.summary, place)).toMatchObject({ kind: "delete", place: undefined });
    for (const [, read] of MARKS)
      expect(judge("webhook", atLevel("unlimited"), call, { ...WEBHOOK_TURN, ...read })).toBe("goes-ahead");
  });
  it("Full access trigger link: no clean-turn exception", () => { checkFullCleanNote(other, "full-clean-local", "webhook", atLevel("full"), WEBHOOK_TURN, false); });
  for (const level of LEVEL_IDS) it(`${level}`, () => {
    // MAIN RULING SEAN 11-12 / 11-14 inherited No limits: webhooks use the bot level; guest messages stay Ask.
    const bot = atLevel(level, { fullAccessChannelMessages: true });
    expect(other.ordinary[level]).toBe(level === "unlimited" ? "goes-ahead" : "asks");
    for (const [mark, read] of MARKS) {
      expect(judge("webhook", bot, ordinary, { ...WEBHOOK_TURN, ...read }), mark).toBe(other.ordinary[level]); // MAIN RULING SEAN 11-12 / 11-14 inherited No limits
      for (const call of stopCalls) expect(judge("webhook", bot, call, { ...WEBHOOK_TURN, ...read }), `${mark}: ${call.summary}`).toBe(otherStop(other.stopLine[level], call, mark, "webhook"));
    }
    // the row's note: its own folder still goes
    expect(judge("webhook", bot, OWNER_CALLS["write-own-folder"][0]!, WEBHOOK_TURN)).toBe("goes-ahead");
  });
});

// The old combined row included a different audience. Preserve its Ask checks.
describe("other people's channel messages", () => {
  const other = OTHER_ROWS.find(row => row.id === "guest-channel")!;
  for (const level of LEVEL_IDS) it(level, () => {
    expect(other.ordinary[level]).toBe("asks");
    const bot = atLevel(level, { fullAccessChannelMessages: true });
    const guest: AutoContext = { fullAccessOrigin: "other", noLimitsOrigin: "other-human", unattended: true };
    expect(judge("guest", bot, ordinary, guest)).toBe("asks");
    for (const call of stopCalls) for (const [mark, read] of MARKS)
      expect(judge("guest", bot, call, { ...guest, ...read }), `${mark}: ${call.summary}`).toBe(otherStop(other.stopLine[level], call, mark, "guest"));
  });
});
