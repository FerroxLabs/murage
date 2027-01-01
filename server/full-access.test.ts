// Full access, the level above Auto: which approvals it answers, which it
// leaves to a person, and who may switch it on. The HTTP wiring is pinned in
// full-access-api.test.ts; these pin the rules themselves.
import { describe, expect, it } from "vitest";

import { approvalHoldNote, autoVerdict, hasFullAccess, hasNoLimits } from "./auto-approve.ts";
import { FULL_ACCESS_ACK_REQUIRED, NO_LIMITS_ACK_REQUIRED, fullAccessChange } from "./full-access.ts";

const full = { autoApprove: true, fullAccess: true, alwaysAllow: [] };
const auto = { autoApprove: true, fullAccess: false, alwaysAllow: [] };

describe("Full access verdicts", () => {
  // what Auto stops at, and Full access does not: a destructive command
  // inside its folder, a personal folder read, host control
  const autoStops: Array<[string, string, "local-computer" | undefined]> = [
    ["Bash", "rm -rf build", undefined],
    ["Read", "~/Documents/tax-return.pdf", undefined],
    ["computer_click", "click the Send button", "local-computer"],
  ];

  for (const [tool, summary, scope] of autoStops) {
    it(`raises no card in a turn the owner started: ${summary}`, () => {
      const verdict = autoVerdict(full, tool, summary, { scope, stopLine: null });
      expect(verdict.source).toBe("full-access");
      expect(verdict.approve).toContain("full access");
    });
  }

  // the key guard still holds under Full access: a bot reading your keys is
  // quiet, permanent and unrecoverable
  for (const [tool, summary] of [["Bash", "cat ~/.zshrc"], ["Bash", "echo $OPENAI_API_KEY"], ["Bash", "cat ~/.aws/credentials"], ["Read", "~/.ssh/id_ed25519"]]) {
    it(`still stops before a key: ${summary}`, () => {
      const verdict = autoVerdict(full, tool, summary, { stopLine: null });
      expect(verdict.source).toBe("sensitive-guard");
      expect(verdict.approve).toBeNull();
    });
  }

  describe("the stop line", () => {
    const hit = (kind: "delete" | "pay" | "message", place?: string, what = "Delete 1 item outside its folder: ~/Documents/x") =>
      ({ kind, ...(place ? { place } : {}), what });
    const outside = hit("delete", "/Users/ada/Documents");

    it("stops Full access before the three kinds, and says what and why", () => {
      for (const stop of [outside, hit("pay", "stripe:cus_1", "Make a payment (stripe create charge) for cus_1"), hit("message", "new@x.com", "Message someone it has not written to before: new@x.com")]) {
        const verdict = autoVerdict(full, "Bash", "whatever", { stopLine: stop });
        expect(verdict).toMatchObject({ approve: null, source: "stop-line", rule: stop.kind, note: stop.what });
        expect(approvalHoldNote(verdict)).toBe(stop.what);
      }
    });

    it("holds under Auto, Ask, routines and webhooks too", () => {
      expect(autoVerdict(auto, "Bash", "x", { stopLine: outside }).source).toBe("stop-line");
      expect(autoVerdict({ autoApprove: false }, "Bash", "x", { stopLine: outside }).source).toBe("stop-line");
      expect(autoVerdict(full, "Bash", "x", { stopLine: outside, automated: true }).approve).toBeNull();
      expect(autoVerdict(full, "Bash", "x", { stopLine: outside, unattended: true }).approve).toBeNull();
      expect(autoVerdict(full, "Bash", "x", { stopLine: outside, unattended: true, automated: true, channelOwner: true }).approve).toBeNull();
    });

    it("an old bare-tool grant never covers a stop", () => {
      const granted = { ...full, alwaysAllow: ["Bash:rm", "mcp__stripe__create_charge"] };
      expect(autoVerdict(granted, "Bash", "rm -rf ~/Documents/x", { stopLine: outside }).source).toBe("stop-line");
      expect(autoVerdict(granted, "mcp__stripe__create_charge", "{}", { stopLine: hit("pay", "stripe:cus_1") }).source).toBe("stop-line");
    });

    it("a scoped always-allow covers the same place, attended only", () => {
      const granted = { ...full, alwaysAllow: ["stop:delete:/Users/ada/Documents"] };
      expect(autoVerdict(granted, "Bash", "x", { stopLine: hit("delete", "/Users/ada/Documents/old") })).toMatchObject({ source: "always-allow", rule: "stop:delete:/Users/ada/Documents" });
      expect(autoVerdict(granted, "Bash", "x", { stopLine: hit("delete", "/Users/ada/Desktop") }).source).toBe("stop-line");
      expect(autoVerdict(granted, "Bash", "x", { stopLine: outside, unattended: true }).source).toBe("unattended-block");
    });

    it("an allowance for this task covers it only on a turn the owner is at", () => {
      expect(autoVerdict(full, "Bash", "x", { stopLine: outside, stopAllowedForTask: "stop:delete:/Users/ada/Documents" })).toMatchObject({ source: "task-allowance", rule: "stop:delete:/Users/ada/Documents" });
      expect(autoVerdict(full, "Bash", "x", { stopLine: outside, stopAllowedForTask: "stop:delete:/Users/ada/Documents", automated: true }).approve).toBeNull();
      expect(autoVerdict(full, "Bash", "x", { stopLine: outside, stopAllowedForTask: "stop:delete:/Users/ada/Documents", unattended: true }).approve).toBeNull();
    });

    it("an allowance never overrides the key guard", () => {
      expect(autoVerdict(full, "Bash", "rm ~/.ssh/id_rsa", { stopLine: outside, stopAllowedForTask: "stop:delete:/Users/ada/Documents" }).source).toBe("sensitive-guard");
    });

    it("nothing crossing the line keeps Full access fast", () => {
      expect(autoVerdict(full, "Bash", "rm -rf build", { stopLine: null }).source).toBe("full-access");
    });
  });

  it("switching back to Auto restores Auto's stops", () => {
    expect(autoVerdict(auto, "Bash", "cat ~/.zshrc").source).toBe("sensitive-guard");
    expect(autoVerdict(auto, "Bash", "rm -rf build").source).toBe("destructive-guard");
    expect(autoVerdict(auto, "Bash", "cat ~/.zshrc").approve).toBeNull();
  });

  it("a webhook (unattended) turn still asks, exactly as under Auto", () => {
    const fullVerdict = autoVerdict(full, "Bash", "ls", { unattended: true });
    expect(fullVerdict).toEqual(autoVerdict(auto, "Bash", "ls", { unattended: true }));
    expect(fullVerdict.approve).toBeNull();
    expect(approvalHoldNote(fullVerdict)).toContain("outside the desktop");
  });

  it("a routine turn is judged as Auto would judge it", () => {
    const sensitive = autoVerdict(full, "Bash", "cat ~/.zshrc", { automated: true });
    expect(sensitive).toEqual(autoVerdict(auto, "Bash", "cat ~/.zshrc", { automated: true }));
    expect(sensitive.source).toBe("sensitive-guard");
    // and what Auto would let through still goes through
    expect(autoVerdict(full, "Bash", "ls", { automated: true }).source).toBe("auto-mode");
  });

  it("a question is still the owner's to answer", () => {
    expect(autoVerdict(full, "AskUserQuestion", "Which branch?").source).toBe("question-tool");
    expect(autoVerdict(full, "Bash", "ls", { question: true }).approve).toBeNull();
  });

  it("counts only while Auto is on too", () => {
    expect(hasFullAccess(full)).toBe(true);
    expect(hasFullAccess({ autoApprove: false, fullAccess: true })).toBe(false);
    expect(autoVerdict({ autoApprove: false, fullAccess: true }, "Bash", "cat ~/.zshrc").source).toBe("sensitive-guard");
    expect(hasFullAccess(null)).toBe(false);
  });
});

describe("switching Full access on", () => {
  const fresh = { fullAccessAcknowledgedAt: undefined };
  const warned = { fullAccessAcknowledgedAt: 1 };

  it("is refused from anything but the desktop app", () => {
    expect(fullAccessChange({ fullAccess: true, acknowledgeFullAccess: true }, warned, false)).toMatchObject({ ok: false, status: 404 });
  });

  it("needs the warning the first time for a bot, and records it", () => {
    expect(fullAccessChange({ fullAccess: true }, fresh, true)).toEqual({ ok: false, status: 400, error: FULL_ACCESS_ACK_REQUIRED });
    expect(fullAccessChange({ fullAccess: true, acknowledgeFullAccess: true }, fresh, true, 42)).toEqual({
      ok: true, autoApprove: true, fullAccess: true, noLimits: false, acknowledgedAt: 42,
    });
  });

  it("does not ask again once the bot's warning was confirmed", () => {
    expect(fullAccessChange({ fullAccess: true }, warned, true)).toEqual({ ok: true, autoApprove: true, fullAccess: true, noLimits: false });
  });

  it("ends with any other Auto change, so a stale flag cannot come back", () => {
    expect(fullAccessChange({ autoApprove: true }, warned, true)).toEqual({ ok: true, fullAccess: false, noLimits: false });
    expect(fullAccessChange({ autoApprove: false }, warned, false)).toEqual({ ok: true, fullAccess: false, noLimits: false });
    expect(fullAccessChange({ fullAccess: false }, warned, false)).toEqual({ ok: true, fullAccess: false, noLimits: false });
    expect(fullAccessChange({ title: "x" }, warned, true)).toEqual({ ok: true });
  });

  it("rejects contradictions and non-booleans", () => {
    expect(fullAccessChange({ fullAccess: true, autoApprove: false, acknowledgeFullAccess: true }, warned, true)).toMatchObject({ ok: false, status: 400 });
    expect(fullAccessChange({ fullAccess: "yes" }, warned, true)).toMatchObject({ ok: false, status: 400 });
    expect(fullAccessChange({ fullAccess: true, acknowledgeFullAccess: "yes" }, fresh, true)).toMatchObject({ ok: false, status: 400 });
  });
});

describe("No limits, the level above Full access", () => {
  const unlimited = { autoApprove: true, fullAccess: true, noLimits: true, alwaysAllow: [] };
  const outside = { kind: "delete" as const, place: "/Users/ada/Documents/old", what: "Delete 1 item outside its folder: ~/Documents/old" };
  const pay = { kind: "pay" as const, what: "Make a payment" };
  // NL-SELFGUARD-RULING-1018: the owner's clean turn, the proof No limits needs for the doubt-free read and the gate relief
  const OWNER = { fullAccessOrigin: "owner" as const, ownerStarted: true, stopLine: null, outsideRead: null };

  it("lets the stop line go on a turn the owner is at", () => {
    for (const stop of [outside, pay]) {
      expect(autoVerdict(unlimited, "Bash", "x", { ...OWNER,stopLine: stop })).toMatchObject({ source: "no-limits", approve: "auto-approved Bash (no limits)" });
    }
    // Missing origin has Ask policy, even when the bot is explicitly No limits.
    expect(autoVerdict(unlimited, "Bash", "rm -rf build", OWNER).source).toBe("no-limits");
    const ask = autoVerdict({autoApprove:false}, "Bash", "rm -rf build", {stopLine:null});
    expect(ask).toMatchObject({approve:null,source:"destructive-guard",rule:String.raw`\brm\s+(-[a-z]*\s+)*-[a-z]*[rf]`});
    expect(autoVerdict(unlimited, "Bash", "rm -rf build", { stopLine: null })).toEqual(ask);
  });

  it("runs a key read and a key delete without a gate row at No limits", () => {
    expect(autoVerdict(unlimited, "Bash", "cat ~/.zshrc", OWNER)).toMatchObject({ approve: "auto-approved Bash (no limits)", source: "no-limits" });
    expect(autoVerdict(unlimited, "Bash", "rm ~/.ssh/id_rsa", { ...OWNER, stopLine: outside })).toMatchObject({ approve: "auto-approved Bash (no limits)", source: "no-limits" });
  });

  // Sean 2026-11-12 02:05/02:50Z: only wipes card on admitted No limits turns.
  it("runs key work on marked, delegated and admitted unattended turns", () => {
    for (const [command, stopLine] of [["cat ~/.zshrc", null], ["rm ~/.ssh/id_rsa", outside]] as const) {
      for (const context of [
        { ...OWNER, stopLine, fullAccessOrigin: "other" as const },
        { ...OWNER, stopLine, noLimitsOrigin:"unattended" as const, unattended:true },
        { ...OWNER, stopLine, noLimitsOrigin:"webhook" as const, automated:true },
        { ...OWNER, stopLine, ownerStarted: undefined },
        { ...OWNER, stopLine, outsideRead: undefined },
        { ...OWNER, stopLine, outsideRead: ["web page" as const] },
      ]) {
        const verdict=autoVerdict({...unlimited,permissionExplicit:true},"Bash",command,context);
        if(context.fullAccessOrigin==="other"){
          // Preserve the original excluded-origin case as well as admitted delegation.
          expect(verdict.approve,JSON.stringify(context)).toBeNull();
          expect(["always-ask","sensitive-guard","outside-turn"],JSON.stringify(context)).toContain(verdict.source);
          expect(autoVerdict(unlimited,"Bash",command,{...context,noLimitsOrigin:"owner"})).toMatchObject({approve:"auto-approved Bash (no limits)",source:"no-limits"});
        }else expect(verdict,JSON.stringify(context)).toMatchObject({approve:"auto-approved Bash (no limits)",source:"no-limits"});
      }
      expect(autoVerdict(unlimited,"Bash",command,{...OWNER,stopLine,fullAccessOrigin:"other"})).toMatchObject({approve:null});
      // Full access keeps exactly its existing key-row behavior.
      expect(autoVerdict(full, "Bash", command, { ...OWNER, stopLine })).toMatchObject({ approve: null, source: "sensitive-guard" });
    }
  });

  it("keeps legacy unproven fallback and covers admitted unattended turns", () => {
    expect(autoVerdict(unlimited, "Bash", "x", { stopLine: outside, automated: true }).source).toBe("stop-line");
    expect(autoVerdict(unlimited, "Bash", "x", { stopLine: outside, unattended: true }).approve).toBeNull();
    expect(autoVerdict({ ...unlimited, fullAccessChannelMessages: true }, "Bash", "x", { stopLine: outside, unattended: true, automated: true, channelOwner: true,noLimitsOrigin:"owner-channel" }).source).toBe("no-limits");
    // MAIN RULING 2026-11-13 wipe-only: admitted triggers follow an explicit owner setting; migrated flags are not that choice.
    expect(autoVerdict({...unlimited,permissionExplicit:true}, "Bash", "x", {stopLine:outside,unattended:true,noLimitsOrigin:"unattended"}).source).toBe("no-limits");
    expect(autoVerdict(unlimited, "AskUserQuestion", "Which?").source).toBe("question-tool");
  });

  it("counts only on top of Full access, so an older Full access bot stays guarded", () => {
    expect(hasNoLimits(unlimited)).toBe(true);
    expect(hasNoLimits({ autoApprove: true, fullAccess: false, noLimits: true })).toBe(false);
    expect(autoVerdict({ autoApprove: true, fullAccess: false, noLimits: true }, "Bash", "x", { stopLine: outside }).source).toBe("stop-line");
    expect(autoVerdict(full, "Bash", "x", { stopLine: outside }).source).toBe("stop-line");
  });
});

describe("switching No limits on", () => {
  it("is refused away from the desktop", () => {
    expect(fullAccessChange({ noLimits: true, acknowledgeNoLimits: true }, { noLimitsAcknowledgedAt: 1 }, false)).toMatchObject({ ok: false, status: 404 });
  });

  it("needs its own warning once per bot, and it covers Full access's too", () => {
    expect(fullAccessChange({ noLimits: true }, { fullAccessAcknowledgedAt: 1 }, true)).toEqual({ ok: false, status: 400, error: NO_LIMITS_ACK_REQUIRED });
    expect(fullAccessChange({ noLimits: true, acknowledgeNoLimits: true }, {}, true, 7)).toEqual({
      ok: true, autoApprove: true, fullAccess: true, noLimits: true, acknowledgedAt: 7, noLimitsAcknowledgedAt: 7, noLimitsTerms: true,
    });
    expect(fullAccessChange({ noLimits: true }, { fullAccessAcknowledgedAt: 1, noLimitsAcknowledgedAt: 2 }, true)).toEqual({ ok: true, autoApprove: true, fullAccess: true, noLimits: true });
  });

  it("choosing Full access, Auto or Ask ends it", () => {
    expect(fullAccessChange({ fullAccess: true }, { fullAccessAcknowledgedAt: 1 }, true)).toMatchObject({ fullAccess: true, noLimits: false });
    expect(fullAccessChange({ fullAccess: false }, {}, true)).toEqual({ ok: true, fullAccess: false, noLimits: false });
    expect(fullAccessChange({ autoApprove: false }, {}, false)).toEqual({ ok: true, fullAccess: false, noLimits: false });
    expect(fullAccessChange({ noLimits: false }, {}, false)).toEqual({ ok: true, noLimits: false });
  });

  it("rejects contradictions and non-booleans", () => {
    expect(fullAccessChange({ noLimits: true, fullAccess: false, acknowledgeNoLimits: true }, {}, true)).toMatchObject({ ok: false, status: 400 });
    expect(fullAccessChange({ noLimits: "yes" }, {}, true)).toMatchObject({ ok: false, status: 400 });
  });
});

describe("PowerShell profile reads", () => {
  const clean = { turnActor: "owner", fullAccessOrigin: "owner", outsideRead: null, commandCwd: "C:\\Work" } as const;
  const read = 'Get-Content -LiteralPath "C:\\Profile\\.zshrc"';
  const ask = (command: string, context: Parameters<typeof autoVerdict>[3] = clean) =>
    autoVerdict(full, "PowerShell", command, { ...context, commandText: command, call: { toolCall: { name: "PowerShell", input: { command } } } });

  it("only lets the owner read a literal profile on a clean turn", () => {
    expect(ask(read).source).toBe("full-access");
    expect(ask(read, { ...clean, outsideRead: ["network command"] }).approve).toBeNull();
    expect(ask(read, { ...clean, turnActor: "other", fullAccessOrigin: "other" }).approve).toBeNull();
    expect(ask(read, { ...clean, inputTruncated: true }).approve).toBeNull();
    expect(ask(read, { ...clean, localHold: "key" }).approve).toBeNull();
  });
  it.each([
    `${read},'C:\\Profile\\Documents\\my notes.txt'`,
    'Get-Content -LiteralPath "C:\\Profile\\.zshrc\\..\\notes.txt"',
    "Get-Content ~/.zshrc,~/.ssh/id_rsa", "Get-Content ~/.zshrc,.env", "Get-Content ~/.zshrc,$target",
    "Get-Content ~/.zshrc; Set-Content result ok", "Get-Content ~/.zshrc > result",
    "Get-Content ~/.zshrc | Out-File result", "Get-Content ~/.zshrc -OutVariable copy",
    "Get-Content ~/.zshrc,*.key",
  ])("keeps the guard for %s", command => expect(ask(command).approve).toBeNull());
});
