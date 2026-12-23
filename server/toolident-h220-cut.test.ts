// SPDX-License-Identifier: AGPL-3.0-or-later
// H220 cut (q1026-toolident, Astra on 67dce76f35): the No limits read of an executable call's own input strings must not
// approve what it could not read. A wipe past the argument scan's cut (depth, size) or dropped by the wipe capture's
// fixed-field fallback keeps the wipe card; a harmless cut input still runs (wipe-only cards). Inert strings only.
import { describe, expect, it } from "vitest";
import { autoVerdict, type AutoContext } from "./auto-approve.ts";
import { describeOwnerNoLimits } from "./decision/action.ts";
import { captureWipeInput } from "./decision/wipe-input.ts";
import { baseRun, d, decideFixture, defaultContext, fixture, recovery } from "./wipe-acceptance-adapter.ts";

const HOME = "/home/tester";
const CWD = "/home/tester/Documents/x";
const NO_LIMITS = { autoApprove: true, fullAccess: true, noLimits: true };
const PAD = "x".repeat(17 << 20);
// past the scan's 64 levels: the inner string is never read
const deep = (leaf: unknown) => { let value: unknown = leaf; for (let i = 0; i < 70; i++) value = { step: value }; return value; };
const CUT: Array<[string, string, unknown]> = [
  ["depth", "run", deep({ cmdline: "rm -rf ~" })], ["depth argv", "exec", deep({ args: ["rm", "-rf", "/"] })],
  ["size", "run", { cmdline: `rm -rf ~ ${PAD}` }], ["depth obfuscated", "run", deep({ cmdline: "echo cm0gLXJmIH4= | base64 -d | sh" })], ["depth quote", "run", deep({ note: "it's", cmdline: "echo cm0gLXJmIH4= | base64 -d | sh" })],
];
const CUT_RUNS: Array<[string, string, unknown]> = [["depth", "run", deep({ cmdline: "ls -la" })], ["size", "run", { cmdline: `ls -la ${PAD}` }]];
const owner = (tool: string, input: unknown, summary = "Run a program") => autoVerdict(NO_LIMITS, tool, summary, {
  ownerStarted: true, fullAccessOrigin: "owner", commandCwd: CWD, workFolder: CWD, stopLine: null, promptFacts: { cwd: CWD, home: HOME },
  unseen: { platform: "posix" }, wipeThreadId: "fixture-thread", wipeBotId: "fixture-bot", call: { toolKind: "execute", toolCall: { name: tool, input } },
} as AutoContext);
const evidence = (tool: string, input: unknown) => describeOwnerNoLimits({ tool, input } as never, { cwd: CWD, home: HOME });

describe("H220 cut: a wipe past the argument scan's cut keeps the No limits wipe card", () => {
  for (const [why, tool, input] of CUT) {
    it(`auto-approve: ${why} ${tool}`, () => {
      const verdict = owner(tool, input);
      expect({ approve: verdict.approve, classification: verdict.classification }, verdict.rule).toEqual({ approve: null, classification: "deny" });
    });
    it(`decision evidence: ${why} ${tool}`, () => {
      expect(evidence(tool, input).deletes.map(row => row.op)).toEqual(["delete"]);
    });
  }
  for (const [why, tool, input] of CUT_RUNS) it(`control: a harmless ${why}-cut input still runs and records no delete`, () => {
    expect(owner(tool, input).approve).not.toBeNull();
    expect(evidence(tool, input).deletes).toEqual([]);
  });
});

// the registered decision (capture -> register -> decide): input over the wipe capture's 16 MiB keeps fixed fields only
describe("H220 cut: the wipe capture fallback never drops the field that holds the wipe", () => {
  const decide = (input: unknown) => decideFixture("run", input, { context: defaultContext, event: { toolKind: "execute", summary: "Run a program" } }).kind;
  for (const input of [{ cmdline: "rm -rf ~", pad: PAD }, { args: ["rm", "-rf", "/"], pad: PAD }, { shell_command: "rm -rf /home/u", pad: PAD }, { cmd_line: "echo cm0gLXJmIH4= | base64 -d | sh", pad: PAD }]) {
    it(`decide: ${Object.keys(input)[0]} with an over-capacity pad cards`, () => {
      expect(decide(input)).toBe("card");
    });
  }
  it("control: a harmless over-capacity call still runs", () => {
    expect(decide({ cmdline: "ls -la", pad: PAD })).not.toBe("card");
  });
  // Astra on c43dd00d2a (MAIN :26509): a kept field's coarse fault-only words cannot vouch for a dropped field, so the lossy
  // copy never establishes permission. Inert read-only `find` lines only: the check is about the capture, not a payload.
  const KEPT = "find ~/Documents -name notes.md", DROPPED = "find ~/Music -name song.mp3";
  it("decide: a lossy over-capacity capture whose kept field holds only coarse words cards", () => {
    expect(decide({ command: KEPT, cmdline: DROPPED, pad: PAD })).toBe("card");
  });
  it("capture: that lossy copy is recorded as a capture failure, not kept", () => {
    expect(captureWipeInput({ command: KEPT, cmdline: DROPPED, pad: PAD })).toBeNull();
  });
  it("control: the same fields captured whole (no pad) keep both and still run", () => {
    expect(captureWipeInput({ command: KEPT, cmdline: DROPPED })).toMatchObject({ command: KEPT, cmdline: DROPPED });
    expect(decide({ command: KEPT, cmdline: DROPPED })).not.toBe("card");
  });
  it("hook recovery refuses an incomplete capture without evaluating accessors", async () => {
    let reads = 0;
    const result = await recovery({ command: "printf fixture", get extra() { reads++; return "fixture"; } }, defaultContext);
    expect({ reads, result }).toEqual({ reads: 0, result: "deny" });
  });
  it("control: hook recovery accepts the same ordinary data fields", async () => {
    expect(await recovery({ command: "printf fixture", extra: "fixture" }, defaultContext)).toBe("allow");
  });
  for (const incomplete of [false, true]) it(`service delivery rechecks the full call (incomplete capture: ${incomplete})`, async () => {
    const f = fixture();
    try {
      const input = { command: KEPT, cmdline: DROPPED, extra: incomplete ? deep(deep({ end: true })) : { end: true } };
      const call = f.serviceCall(input);
      expect(captureWipeInput(call) === null).toBe(incomplete);
      const handle = d.openRequest({ kind: "service", service: "email", claim: f.claim, call });
      expect(d.decide(handle, baseRun).kind).toBe("run");
      let sent = false;
      const result = await d.executeService(handle, async received => {
        sent = true;
        expect(received.input).toEqual(input);
        return "fixture";
      });
      expect({ kind: result.kind, sent }).toEqual(incomplete ? { kind: "card", sent: false } : { kind: "executed", sent: true });
    } finally { f.dispose(); }
  });
});

// Opus self-review sibling: `{command: "rm", args: [...]}` read only the program; the joined line keeps the wipe card
describe("H220 command plus an args list is read as one line at No limits", () => {
  it("auto-approve and decision evidence: exec {command: rm, args: [-rf, /]}", () => {
    const input = { command: "rm", args: ["-rf", "/"] };
    expect({ approve: owner("exec", input).approve, deletes: evidence("exec", input).deletes.length }).toEqual({ approve: null, deletes: 1 });
  });
  it("control: exec {command: ls, args: [-la]} still runs", () => {
    const input = { command: "ls", args: ["-la"] };
    expect({ approve: owner("exec", input).approve === null, deletes: evidence("exec", input).deletes.length }).toEqual({ approve: false, deletes: 0 });
  });
});

// Astra on f888867e65: within the scan budget the joined read alone let a stray quote in an earlier field turn a later
// field's decoded wipe into quoted data, so each input string is read on its own too (no cut needed)
describe("H220 a stray quote in one field never hides another field's wipe within the scan budget", () => {
  const OBF = "echo cm0gLXJmIH4= | base64 -d | sh";
  const QUOTED: Array<[string, string, unknown]> = [
    ["note quote", "run", { note: "it's", cmdline: OBF }], ["title quote", "execute_command", { title: "don't", shell_command: OBF }],
    ["nested quote", "mcp__box__run", { meta: { label: "o'clock" }, cmd_line: OBF }],
    // Astra on 12c117d359: a blank command field is no command; Opus on 12c117d359: a stray quote inside one argv element
    ["blank command", "run", { command: "", cmdline: "rm -rf ~" }], ["whitespace command", "execute_command", { command: "  ", shell_command: OBF }],
    ["argv element quote", "exec", { command: "env", args: ["X=it's", "sh", "-c", OBF] }], ["argv array quote", "exec", { command: ["env", "X=it's", "sh", "-c", OBF] }],
  ];
  for (const [why, tool, input] of QUOTED) {
    it(`auto-approve: ${why} ${tool}`, () => {
      const verdict = owner(tool, input);
      expect({ approve: verdict.approve, classification: verdict.classification }, verdict.rule).toEqual({ approve: null, classification: "deny" });
    });
    it(`decision evidence: ${why} ${tool}`, () => {
      expect(evidence(tool, input).deletes.map(row => row.op)).toEqual(["delete"]);
    });
  }
  for (const [why, tool, input] of QUOTED) it(`decide: ${why} ${tool} cards`, () => {
    expect(decideFixture(tool, input, { context: defaultContext, event: { toolKind: "execute", summary: "Run a program" } }).kind).toBe("card");
  });
  // wipe-only cards: an uncut harmless call runs even when it holds a stray quote, or rm and ~ (no raw-word fault uncut)
  for (const input of [{ note: "it's", cmdline: "ls -la ~/Documents" }, { note: "it's", cmdline: "rm -rf ~/proj/build" }]) it(`control: ${input.cmdline} with a stray quote still runs and records no delete`, () => {
    expect({ approve: owner("run", input).approve === null, deletes: evidence("run", input).deletes.length }).toEqual({ approve: false, deletes: 0 });
  });
});

describe("registered decision keeps the joined command card across capture", () => {
  const command = { command: "rm", args: ["-rf", "/"] };
  const summary = [command.command, ...command.args].join(" ");
  for (const reduced of [false, true]) {
    const input = { ...command, pad: reduced ? PAD : "" };
    it(`engine with display summary (reduced: ${reduced})`, () => {
      const event = { toolKind: "execute", summary };
      expect(decideFixture("exec", input, { context: defaultContext, event }).kind).toBe("card");
    });
    it(`service with display summary (reduced: ${reduced})`, () => {
      const f = fixture();
      try {
        const call = f.serviceCall({ ...input, summary });
        const handle = d.openRequest({ kind: "service", service: "email", claim: f.claim, call });
        expect(d.decide(handle, baseRun).kind).toBe("card");
      } finally { f.dispose(); }
    });
  }
});

describe("cut argv retains the specific wipe class", () => {
  const input = deep({ args: ["rm", "-rf", "/"] });
  it("auto-approve identifies the root", () => {
    expect(owner("exec", input).rule).toBe("delete-root");
  });
  it("decision evidence identifies the root", () => {
    expect(evidence("exec", input).deletes.map(row => row.path)).toEqual(["root"]);
  });
});

it("control: without command text a display summary can still add a wipe card", () => {
  const summary = "rm -rf /";
  expect(owner("exec", {}, summary)).toMatchObject({ approve: null, rule: "delete-root" });
  const event = { toolKind: "execute", summary };
  expect(decideFixture("exec", {}, { context: defaultContext, event }).kind).toBe("card");
});
