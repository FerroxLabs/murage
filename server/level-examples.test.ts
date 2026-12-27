// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// UX-TRUST-MOMENTS-1012 test 6 (gate tier): every cell of the level menu's
// example table (shared/level-examples.ts) evaluated through the code that
// decides it, with a real fixture call per row and per turn kind: the owner
// at the desktop, a routine run with its ceiling below, at and above the
// level, the owner's channel message with the option off and on, and a
// webhook. Every call is for a turn with no saved grant and no task allowance.
import { describe, expect, it } from "vitest";
import { LEVEL_EXAMPLES, LEVEL_IDS, OTHER_ROWS, OWNER_ROWS, type LevelCell, type LevelId, type OwnerRowId } from "../shared/level-examples.ts";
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
const judge = (bot: AutoApprover, call: Call, turn: AutoContext): "asks" | "goes-ahead" => {
  const stopLine = classifyStopLine(call.tool, call.input, call.summary, place);
  return autoVerdict(bot, call.tool, call.summary, { ...call.context, ...turn, stopLine }).approve ? "goes-ahead" : "asks";
};
// 1.0.20 (NOLIMITS-MEANS-IT slice 2): today's No limits, the 1.0.20 lane off (its rows: nolimits-means-it-1020.test.ts)
const OWNER_TURN: AutoContext = { fullAccessOrigin: "owner", ownerStarted: true, noPreRunSeamAtNoLimits: true };
const WEBHOOK_TURN: AutoContext = { noLimitsOrigin: "webhook", fullAccessOrigin: "other", unattended: true, automated: true };
const CHANNEL_TURN: AutoContext = { fullAccessOrigin: "owner-channel", unattended: true, automated: true, channelOwner: true };
// The two readings of a turn's outside mark (server/outside-wire.ts outsideContextFields): null is "nothing read
// from outside", a list is "something was". The actor is what the server's registry states for the owner and for
// the owner's routine (server/decision/implementation.ts).
// A real ask also carries how to look up a program (readOnlyHooksFor): without it no command reads as read-only.
const HOOKS: AutoContext["readOnlyHooks"] = { cwd: WORK, lookupProgram: (name: string) => `/usr/bin/${name}` };
const CLEAN: AutoContext = { turnActor: "owner", outsideRead: null, readOnlyHooks: HOOKS };
const MARKED: AutoContext = { turnActor: "owner", outsideRead: ["email"], readOnlyHooks: HOOKS };
/** What a cell promises on a clean turn and on one that has read something from outside. */
const promised = (cell: LevelCell) => cell === "goes-ahead-if-clean" ? { clean: "goes-ahead", marked: "asks" } : { clean: cell, marked: cell };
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
      for (const call of OWNER_CALLS[row.id]) for (const [mark, turn] of [["clean", CLEAN], ["marked", MARKED]] as const)
        expect(judge(atLevel(level), call, { ...OWNER_TURN, ...turn }), `${mark}: ${call.summary}`).toBe(promised(row.cells[level])[mark]);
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
function checkFullCleanNote(row: (typeof OTHER_ROWS)[number], note: (typeof OTHER_ROWS)[number]["notes"][number], bot: AutoApprover, turn: AutoContext, applies: boolean) {
  expect(row.notes.includes(note)).toBe(applies);
  for (const call of FULL_CLEAN.local) {
    expect(judge(bot, call, { ...turn, ...CLEAN }), call.summary).toBe(applies ? "goes-ahead" : "asks");
    expect(judge(bot, call, { ...turn, ...MARKED }), call.summary).toBe("asks");
  }
  for (const call of FULL_CLEAN.kept) for (const mark of [CLEAN, MARKED]) expect(judge(bot, call, { ...turn, ...mark }), call.summary).toBe("asks");
}

describe("a routine run", () => {
  const routine = OTHER_ROWS.find(row => row.id === "routine")!;
  it("Full access routine: the note's clean-turn exception", () => {
    checkFullCleanNote(routine, "full-clean-local", atLevel("full"), { ...ROUTINE_TURN, turnActor: "owner-routine" }, true);
  });
  for (const level of LEVEL_IDS) for (const ceiling of ROUTINE_PERMISSION_MODES) {
    it(`ceiling ${ceiling} at ${level}: runs at the lower of the two`, () => {
      expect(routine.ordinary[level]).toBe("lower-of-ceiling");
      const bot = atLevel(level), mode = effectiveRoutinePermissionMode({ permissionMode: ceiling, permissionExplicit: true }, bot);
      expect(ROUTINE_PERMISSION_MODES.indexOf(mode)).toBe(Math.min(ROUTINE_PERMISSION_MODES.indexOf(ceiling), LEVEL_IDS.indexOf(level)));
      expect(judge(applyRoutinePermissionMode(bot, mode), ordinary, ROUTINE_TURN)).toBe(mode === "ask" ? "asks" : "goes-ahead");
    });
    it(`ceiling ${ceiling} at ${level}: the stop line asks unless allowed for the routine, never for a payment`, () => {
      // MAIN RULING 2026-11-13 wipe-only: a routine's non-wipe stop line is lifted only at an effective No limits level.
      expect(routine.stopLine[level]).toBe(level === "unlimited" ? "lower-of-ceiling" : "asks-unless-routine-grant");
      const bot = atLevel(level), judged = applyRoutinePermissionMode(bot, effectiveRoutinePermissionMode({ permissionMode: ceiling, permissionExplicit: true }, bot));
      for (const call of stopCalls) {
        expect(judge(judged, call, ROUTINE_TURN), call.summary).toBe(judged.noLimits ? "goes-ahead" : "asks");
        const hit = classifyStopLine(call.tool, call.input, call.summary, place)!, key = stopLineKey(hit);
        if (hit.kind === "pay") { expect(key === undefined || !durableGrantAllowed(key), key).toBe(true); continue; }
        expect(key && isStopLineKey(key)).toBeTruthy();
        expect(judge(judged, call, { ...ROUTINE_TURN, routineAllow: [key!] }), call.summary).toBe("goes-ahead");
      }
    });
  }
});

describe("the owner's message from a channel", () => {
  const channel = OTHER_ROWS.find(row => row.id === "owner-channel")!;
  it("Full access channel message: the note's clean-turn exception holds only with the option on", () => {
    checkFullCleanNote(channel, "full-clean-local-with-option", atLevel("full", { fullAccessChannelMessages: true }), CHANNEL_TURN, true);
    for (const call of FULL_CLEAN.local) expect(judge(atLevel("full", { fullAccessChannelMessages: false }), call, { ...CHANNEL_TURN, ...CLEAN }), call.summary).toBe("asks");
  });
  for (const level of LEVEL_IDS) for (const option of [false, true]) it(`${level}, option ${option ? "on" : "off"}`, () => {
    const bot = atLevel(level, { fullAccessChannelMessages: option });
    const cell = (value: string): LevelCell => value === "goes-ahead-with-option" && option ? "goes-ahead" : "asks";
    expect(judge(bot, ordinary, CHANNEL_TURN)).toBe(cell(channel.ordinary[level]));
    for (const call of stopCalls) expect(judge(bot, call, CHANNEL_TURN), call.summary).toBe(cell(channel.stopLine[level]));
  });
});

describe("a webhook from another app", () => {
  const other = OTHER_ROWS.find(row => row.id === "other-channel-or-webhook")!;
  it("Full access trigger link: no clean-turn exception", () => { checkFullCleanNote(other, "full-clean-local", atLevel("full"), { ...WEBHOOK_TURN, turnActor: "other" }, false); });
  for (const level of LEVEL_IDS) it(`${level}`, () => {
    // MAIN RULING SEAN 11-12 / 11-14 inherited No limits: webhooks use the bot level; guest messages stay Ask.
    const expected = level === "unlimited" ? "goes-ahead" : "asks";
    expect([other.ordinary[level], other.stopLine[level]]).toEqual([expected, expected]);
    const bot = atLevel(level, { fullAccessChannelMessages: true });
    expect(judge(bot, ordinary, WEBHOOK_TURN)).toBe(expected); // MAIN RULING SEAN 11-12 / 11-14 inherited No limits
    for (const call of stopCalls) expect(judge(bot, call, WEBHOOK_TURN), call.summary).toBe(expected); // MAIN RULING SEAN 11-12 / 11-14 inherited No limits
    // the row's note: its own folder still goes
    expect(judge(bot, OWNER_CALLS["write-own-folder"][0]!, WEBHOOK_TURN)).toBe("goes-ahead");
  });
});

// The old combined row included a different audience. Preserve its Ask checks.
describe("other people's channel messages", () => {
  const other = OTHER_ROWS.find(row => row.id === "guest-channel")!;
  for (const level of LEVEL_IDS) it(level, () => {
    expect([other.ordinary[level], other.stopLine[level]]).toEqual(["asks", "asks"]);
    const bot = atLevel(level, { fullAccessChannelMessages: true });
    const guest: AutoContext = { fullAccessOrigin: "other", noLimitsOrigin: "other-human", unattended: true };
    expect(judge(bot, ordinary, guest)).toBe("asks");
    for (const call of stopCalls) expect(judge(bot, call, guest), call.summary).toBe("asks");
  });
});
