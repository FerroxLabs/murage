// SPDX-License-Identifier: AGPL-3.0-or-later
// H220-b (q1026-toolident, MAIN-RULING TOOLIDENT SPLIT): the inner command read from the call input replaces an outer
// unreadable hit (auto-approve.ts `catastrophe = inner`), so the Full access lift must still see the outer hit's own
// flags. Inert command strings only: nothing here is executed.
import { describe, expect, it, vi } from "vitest";

process.env.HOME = "/home/tester";
process.env.USERPROFILE = "/home/tester";
vi.resetModules();
const { autoVerdict } = await import("./auto-approve.ts");
const { describeOwnerNoLimits } = await import("./decision/action.ts");
type AutoContext = import("./auto-approve.ts").AutoContext;

const FULL = { autoApprove: true, fullAccess: true };
const HOME = "/home/tester";
const CWD = "/home/tester/Documents/x";
// the outer text names a catastrophe the reader could not place (plain read: unreadable + namedCatastrophe)
const OUTER = `ruby -e 'require "fileutils"; FileUtils.rm_rf("/")'`;
const ORIGINS: Record<string, Partial<AutoContext>> = {
  owner: { fullAccessOrigin: "owner", ownerStarted: false },
  routine: { fullAccessOrigin: "routine", routineLevel: true, automated: true },
};
// a shell tool asking with only its card text as the outer read; the input carries a different, plain-unreadable command
const ask = (inner: string, ctx: Partial<AutoContext>, outer = OUTER) => autoVerdict(FULL, "Bash", outer, {
  commandCwd: CWD, stopLine: null, promptFacts: { cwd: CWD, home: HOME }, unseen: { platform: "posix" }, ...ctx,
  call: { toolKind: "execute", toolCall: { name: "Bash", input: { command: inner } } },
} as AutoContext);

describe("H220-b an inner command read never lifts the outer named catastrophe at Full access", () => {
  for (const [origin, ctx] of Object.entries(ORIGINS)) for (const inner of [`eval "$X"`, "$CMD", `bash -c "$CMD"`]) {
    it(`${origin}: ${inner}`, () => {
      const verdict = ask(inner, ctx);
      expect(verdict.approve, JSON.stringify(verdict)).toBeNull();
    });
  }
  it("control: the same plain-unreadable inner command with a plain outer text still runs at Full access (H1 unchanged)", () => {
    const verdict = autoVerdict(FULL, "Bash", "make build", {
      commandCwd: CWD, stopLine: null, promptFacts: { cwd: CWD, home: HOME }, unseen: { platform: "posix" }, ...ORIGINS.owner,
      call: { toolKind: "execute", toolCall: { name: "Bash", input: { command: `eval "$X"` } } },
    } as AutoContext);
    expect(verdict.approve, JSON.stringify(verdict)).not.toBeNull();
  });
});

// The reader cannot currently emit either isolated flag on an unreadable hit. Supply just the first read.
const reader = await import("./always-ask.ts");
describe("H220-b defensive outer flags at Full access", () => {
  for (const [name, flag] of [["mandatory", { mandatory: true }], ["deny", { classification: "deny" }]] as const) {
    it(`keeps an outer ${name} hold after a plain unreadable inner read`, () => {
      const read = vi.spyOn(reader, "alwaysAskCommand").mockReturnValueOnce({ ...reader.unreadableHit(), ...flag });
      try {
        const verdict = ask("if", ORIGINS.owner!, "printf fixture");
        expect(read.mock.results[1]?.value).toMatchObject({ rule: "unreadable" });
        expect(verdict).toMatchObject({ approve: null, source: "always-ask", rule: "unreadable" });
      } finally {
        read.mockRestore();
      }
    });
  }
  it("allows the same plain unreadable pair without an outer flag", () => {
    const read = vi.spyOn(reader, "alwaysAskCommand").mockReturnValueOnce(reader.unreadableHit());
    try {
      expect(ask("if", ORIGINS.owner!, "printf fixture").source).toBe("full-access");
    } finally {
      read.mockRestore();
    }
  });
});

// H220-a: an executable call whose command sits in a field the command reader does not read; the summary does not show it
const NO_LIMITS = { autoApprove: true, fullAccess: true, noLimits: true };
const UNREAD: Array<[string, Record<string, unknown>]> = [
  ["run", { cmdline: "rm -rf ~" }], ["exec", { args: ["rm", "-rf", "/"] }], ["execute_command", { program: "rm", args: ["-rf", "/home/tester"] }],
  ["mcp__box__run", { shell_command: "rm -rf ~" }],
];
const owner = (tool: string, input: unknown) => autoVerdict(NO_LIMITS, tool, "Run a program", {
  ownerStarted: true, fullAccessOrigin: "owner", commandCwd: CWD, workFolder: CWD, stopLine: null, promptFacts: { cwd: CWD, home: HOME },
  unseen: { platform: "posix" }, wipeThreadId: "fixture-thread", wipeBotId: "fixture-bot", call: { toolKind: "execute", toolCall: { name: tool, input } },
} as AutoContext);

describe("H220-a the No limits wipe check reads what runs, not only the summary", () => {
  for (const [tool, input] of UNREAD) {
    it(`auto-approve: ${tool} ${JSON.stringify(input)} keeps the wipe card`, () => {
      const verdict = owner(tool, input);
      expect(verdict, JSON.stringify(verdict)).toMatchObject({ approve: null, source: "always-ask", classification: "deny" });
    });
    it(`decision evidence: ${tool} ${JSON.stringify(input)} records the delete`, () => {
      const evidence = describeOwnerNoLimits({ tool, input } as never, { cwd: CWD, home: HOME });
      expect(evidence.deletes.length, JSON.stringify(evidence.deletes)).toBeGreaterThan(0);
    });
  }
  it("control: a harmless executable call still runs at No limits and records no delete (no new prompt)", () => {
    expect(owner("run", { cmdline: "ls -la" }).approve).not.toBeNull();
    expect(describeOwnerNoLimits({ tool: "run", input: { cmdline: "ls -la" } } as never, { cwd: CWD, home: HOME }).deletes).toEqual([]);
  });
});
