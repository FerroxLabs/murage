import { hostConsentState } from "./host-computer-consent.ts";
import { describe, expect, it } from "vitest";
import { autoMountsLocalComputer, botUsesHostComputer, shouldMountLocalComputer } from "./local-routing.ts";

describe("local computer routing", () => {
  // Flipped by MAIN-RULING n4:13486 B: Linux Auto reaches the desktop as on macOS, behind the same warning and one-time card.
  it("lets Linux Auto reach the user's desktop, never with a provider that cannot ask approvals, never off the three desktops", () => {
    expect(shouldMountLocalComputer({ requested: undefined, hostPlatform: "linux", providerSupportsLocal: true })).toBe(true);
    expect(shouldMountLocalComputer({ requested: undefined, hostPlatform: "linux", providerSupportsLocal: false })).toBe(false);
    expect(shouldMountLocalComputer({ requested: undefined, hostPlatform: "freebsd", providerSupportsLocal: true })).toBe(false);
    for (const requested of ["cloud", "off"] as const) expect(shouldMountLocalComputer({ requested, hostPlatform: "linux", providerSupportsLocal: true })).toBe(false);
  });

  it("requires an explicit local selection and an approval-capable provider on Linux", () => {
    expect(
      shouldMountLocalComputer({
        requested: "local",
        hostPlatform: "linux",
        providerSupportsLocal: true,
      }),
    ).toBe(true);
    expect(
      shouldMountLocalComputer({
        requested: "local",
        hostPlatform: "linux",
        providerSupportsLocal: false,
      }),
    ).toBe(false);
  });

  it("preserves the established macOS Auto fallback", () => {
    expect(
      shouldMountLocalComputer({
        requested: undefined,
        hostPlatform: "darwin",
        providerSupportsLocal: true,
      }),
    ).toBe(true);
  });

  it("never mounts the local desktop for explicit cloud/off or on an unsupported host", () => {
    for (const requested of ["cloud", "off"] as const) {
      expect(
        shouldMountLocalComputer({
          requested,
          hostPlatform: "darwin",
          providerSupportsLocal: true,
        }),
      ).toBe(false);
    }
  });
});

// DESIGN 1022-cua-windows R9 / W-C1 (D7). The win32 "local" cells above used to pin false: there was no Windows
// driver. D7 makes an explicit "This computer" mount on win32 (Linux parity); Auto joins it per MAIN-RULING n4:13486 B.
describe("W-C1 win32 server routing", () => {
  it("Auto on win32 mounts the host (flipped by MAIN-RULING n4:13486 B)", () => {
    expect(shouldMountLocalComputer({ requested: undefined, hostPlatform: "win32", providerSupportsLocal: true })).toBe(true);
  });
  it("an explicit This computer on win32 mounts the host", () => {
    expect(shouldMountLocalComputer({ requested: "local", hostPlatform: "win32", providerSupportsLocal: true })).toBe(true);
  });
  it("an explicit This computer on win32 with a provider that cannot ask approvals mounts nothing", () => {
    expect(shouldMountLocalComputer({ requested: "local", hostPlatform: "win32", providerSupportsLocal: false })).toBe(false);
  });
  it("botUsesHostComputer(local, win32) is true", () => {
    expect(botUsesHostComputer("local", "win32")).toBe(true);
  });
  it("hostConsentState asks an Auto bot on win32 (flipped by MAIN-RULING n4:13486 B); an explicit This computer is never asked", () => {
    expect(hostConsentState({ computer: undefined, hostComputerConsent: undefined } as never, "win32")).toBe("ask");
    expect(hostConsentState({ computer: "local", hostComputerConsent: undefined } as never, "win32")).toBe("not-needed");
  });
});

describe("autoMountsLocalComputer (the one Auto-consent rule for both PATCH routes)", () => {
  it("treats a bot that never chose a computer as this Mac, like an explicit local", () => {
    expect(autoMountsLocalComputer(undefined, "darwin")).toBe(true);
    expect(autoMountsLocalComputer("local", "darwin")).toBe(true);
    expect(autoMountsLocalComputer("local", "linux")).toBe(true);
  });

  it("never mounts the desktop for a default destination off the three desktops, or for any other destination", () => {
    // Flipped by MAIN-RULING n4:13486 B: Linux and Windows Auto now owe the same acknowledgement as macOS.
    expect(autoMountsLocalComputer(undefined, "linux")).toBe(true);
    expect(autoMountsLocalComputer(undefined, "win32")).toBe(true);
    expect(autoMountsLocalComputer(undefined, "freebsd")).toBe(false);
    for (const computer of ["cloud", "vm", "browser", "off"] as const) {
      expect(autoMountsLocalComputer(computer, "darwin"), computer).toBe(false);
      expect(autoMountsLocalComputer(computer, "linux"), computer).toBe(false);
    }
  });
});

describe("botUsesHostComputer (the one \"is this bot on my desktop?\" rule)", () => {
  // The panic sweep and the host RPC gate both ask this, and they used to
  // spell it out separately: the gate folded `undefined` in, the sweep did
  // not, and the sweep missed every bot that never chose a computer — the
  // default for every bot an owner creates. One function now answers both.
  it("counts the unassigned default as this machine on macOS, exactly as the gate always did", () => {
    expect(botUsesHostComputer(undefined, "darwin")).toBe(true);
    expect(botUsesHostComputer("local", "darwin")).toBe(true);
    expect(botUsesHostComputer("local", "linux")).toBe(true);
  });

  it("sweeps Auto bots on Linux and Windows too (MAIN-RULING n4:13486 B), and none on a platform where Auto never reaches the desktop", () => {
    expect(botUsesHostComputer(undefined, "linux")).toBe(true);
    expect(botUsesHostComputer(undefined, "win32")).toBe(true);
    expect(botUsesHostComputer(undefined, "freebsd")).toBe(false);
  });

  it("never counts a destination that is not the person's own machine", () => {
    for (const computer of ["cloud", "vm", "browser", "off"] as const) {
      expect(botUsesHostComputer(computer, "darwin"), computer).toBe(false);
      expect(botUsesHostComputer(computer, "linux"), computer).toBe(false);
    }
  });

  it("is the same implementation the Auto acknowledgement uses, so the two cannot drift", () => {
    expect(autoMountsLocalComputer).toBe(botUsesHostComputer);
  });
});
