// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// q1027-capyaml (SITEQA-1220 1a and 9): the bot's self-knowledge (shared/capabilities/*.yaml, served as CAPABILITY_ENTRIES)
// must say what the code does. Each row runs the code path the record describes, then reads the record the help search and the
// no-agents facts block serve.
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { describe, expect, it } from "vitest";
import { CAPABILITY_ENTRIES } from "../shared/capability-db.ts";
import { capabilityFactLine } from "../shared/capability-facts.ts";
import { autoVerdict, type AutoContext } from "./auto-approve.ts";
import { providerApprovalEdge } from "./turn-policy.ts";
import { classifyLevel } from "./browser-levels.ts";
import { BuiltinFloorGate } from "./browser-floor-builtin.ts";
import { builtinFloorLift } from "./browser-floor-lift.ts";
import { fixture } from "./decision/fixture.ts";
import { markTurnOutside } from "./email/external-marks.ts";
import { useOutsideStoreFixture } from "./testing/outside-store-fixture.ts";
import { projectUpdateCopyPlaces } from "./project-update-copy.ts";
import { HELP_INDEX } from "../shared/help-index.ts";
import { classifyStopLine, type StopHit } from "./stop-line.ts";
import { OpenAICompatDriver } from "./drivers/openai-compat.ts";

useOutsideStoreFixture();
const entry = (id: string) => {
  const found = CAPABILITY_ENTRIES.find((one) => one.id === `cap:${id}`);
  if (!found) throw new Error(`no capability record ${id}`);
  return found;
};
const flat = (text: string) => text.replace(/\s+/g, " ");

const NO_LIMITS = { autoApprove: true, fullAccess: true, noLimits: true, permissionExplicit: true };
// Automatic is stored as Full access (server/automatic-default.ts)
const AUTOMATIC = { autoApprove: true, fullAccess: true, permissionExplicit: true };
const HOME = "/home/fixture";
const CWD = `${HOME}/Documents/x`;
const PAY: StopHit = { kind: "pay", place: "stripe:acme", what: "Pays acme" };
const SEND: StopHit = { kind: "message", place: "new@example.test", what: "Emails new@example.test" };
const ownerTurn = (extra: Partial<AutoContext> = {}): AutoContext => ({
  fullAccessOrigin: "owner", turnActor: "owner", ownerStarted: true, outsideRead: null, commandCwd: CWD,
  promptFacts: { cwd: CWD, home: HOME }, unseen: { platform: "posix" }, ...extra,
} as AutoContext);

describe("bots.automatic-mode says what No limits does", () => {
  it("describes wipe approvals, ordinary folder deletes and No limits sends", () => {
    // auto-approve.ts noLimitsOnlyVerdict: the owner's own turn at No limits gets no stop-line card for a payment or a send
    expect(autoVerdict(NO_LIMITS, "mcp__stripe__create_charge", "pay acme", ownerTurn({ stopLine: PAY })).approve).toBeTruthy();
    expect(autoVerdict(NO_LIMITS, "mcp__gmail__send", "email new@example.test", ownerTurn({ stopLine: SEND })).approve).toBeTruthy();
    const wipe = autoVerdict(NO_LIMITS, "Bash", "rm -rf ~", ownerTurn({ commandText: "rm -rf ~", stopLine: null }));
    expect(wipe.approve).toBeNull();
    expect(wipe.source).toBe("always-ask");
    // the wipe check asks at Full access too; an ordinary folder delete runs at Full access and No limits
    const homeWipe = ownerTurn({ commandText: "rm -rf ~", stopLine: null });
    expect(autoVerdict(AUTOMATIC, "Bash", "rm -rf ~", homeWipe).approve).toBeNull();
    const folder = `${HOME}/Documents/old`;
    const ordinary = () => ownerTurn({ commandText: `rm -rf ${folder}`, stopLine: { kind: "delete", place: folder, what: `Deletes ${folder}` } });
    expect(autoVerdict(AUTOMATIC, "Bash", `rm -rf ${folder}`, ordinary()).approve).toBeTruthy();
    expect(autoVerdict(NO_LIMITS, "Bash", `rm -rf ${folder}`, ordinary()).approve).toBeTruthy();
    // turn-policy.ts providerApprovalEdge: the owner's chat send goes; outside pushes and a routine's new-recipient send are refused
    expect(providerApprovalEdge("owner", "unlimited", [SEND], false, true)?.kind).toBe("note");
    // MAIN-RULING 2026-12-09: in the owner chat the send goes even after an outside read; outside the owner chat it is refused
    expect(providerApprovalEdge("owner", "unlimited", [SEND], true, true)?.kind).toBe("note");
    expect(providerApprovalEdge("owner", "unlimited", [SEND], true, false)?.kind).toBe("refuse");
    expect(providerApprovalEdge("owner", "unlimited", [PAY], false)).toBeUndefined();
    expect(providerApprovalEdge("owner", "unlimited", [PAY], true)?.kind).toBe("refuse");
    expect(providerApprovalEdge("other", "unlimited", [SEND], false)?.kind).toBe("refuse");
    expect(providerApprovalEdge("owner-routine", "unlimited", [SEND], false)?.kind).toBe("refuse");

    const record = entry("bots.automatic-mode");
    const answer = flat(record.answer);
    expect.soft(answer).toContain("At every level, Murage normally asks before a wipe it recognizes, such as deleting your home folder, a system folder or a whole disk, but it can miss some.");
    expect.soft(answer).toContain("To be asked more often, click the arrow next to the level under the message box and choose Ask first.");
    expect(answer).not.toMatch(/whole folder|only deleting a lot at once asks/i);
    expect(answer).toContain("An email you ask for can go to someone new without a card.");
    expect(answer).toContain("At No limits, actions can run without asking. The wipe check pauses only for signs of a wipe.");
    expect(answer).not.toContain("or public sends are refused");
    expect(capabilityFactLine(record)).toContain(answer);
  });

  it("says a payment after an outside read or for someone else is refused at every level, not asked about", () => {
    for (const level of ["ask", "auto", "full", "unlimited"] as const) {
      expect(providerApprovalEdge("owner", level, [PAY], true)?.kind, level).toBe("refuse");
      expect(providerApprovalEdge("other", level, [PAY], false)?.kind, level).toBe("refuse");
    }
    // the owner's own clean payment is not refused: below No limits the stop line asks
    expect(providerApprovalEdge("owner", "full", [PAY], false)).toBeUndefined();
    expect(autoVerdict(AUTOMATIC, "mcp__stripe__create_charge", "pay acme", ownerTurn({ stopLine: PAY })).approve).toBeNull();

    // the stop line judges connected tools; Murage's own browser has its own pay stop (the row below)
    const place = { cwd: CWD, roots: [CWD], home: HOME, knownRecipients: new Set<string>(), realpath: (path: string) => path };
    expect(classifyStopLine("mcp__stripe__create_charge", { amount: 5 }, "charge acme", place)?.kind).toBe("pay");
    expect(classifyStopLine("mcp__browser__buy", { element: "Pay now" }, "buy", place)).toBeNull();

    const record = entry("bots.automatic-mode");
    const answer = flat(record.answer);
    expect(answer).toContain("All levels refuse recognized payments after outside reads or if someone else asks.");
    expect(answer).toContain("Below No limits it asks before other payments, messaging someone new or public posts.");
    expect(answer).not.toMatch(/At No limits Murage refuses payments/);
    expect(capabilityFactLine(record)).toContain(answer);
    const guide = flat(readFileSync(new URL("../docs/automatic-mode.md", import.meta.url), "utf8"));
    expect(guide).toContain("At every level Murage refuses a payment it can recognize after the bot reads outside content");
    expect(guide).toContain("- Any other payment");
    expect(guide).not.toMatch(/- Spending money|At No limits Murage refuses a payment/);
  });

  it("says the bot hands over a final pay button in Murage's browser, except on the owner's own No limits turn with nothing outside read", async () => {
    const press = async (gate: BuiltinFloorGate) => {
      gate.remember({ url: "https://shop.example/checkout", title: "Checkout", elements: [{ ref: "b1", role: "button", name: "Pay $42.00" }] });
      return gate.check("click", { ref: "b1" });
    };
    // every turn but the owner's own No limits turn: the owner presses it (Automatic, and someone else's turn)
    expect(await press(new BuiltinFloorGate(false, undefined, true))).toMatch(/^YOUR TURN:/);
    expect(await press(new BuiltinFloorGate())).toMatch(/^YOUR TURN:/);
    // at No limits only the server's own answer for this step lifts it; an outside read answers no
    expect(await press(new BuiltinFloorGate(true, async () => false, true))).toMatch(/^YOUR TURN:/);
    expect(await press(new BuiltinFloorGate(true, async () => true, true))).toBeNull();

    // that answer is the turn's live policy and its outside marks (index.ts asks builtinFloorLift per step)
    const turn = { threadId: "t", generation: "g", botId: "b" };
    fixture("ask", { k: "owner-typed" });
    expect(builtinFloorLift(turn)).toBe(false);
    fixture("unlimited", { k: "owner-typed" });
    expect(builtinFloorLift(turn)).toBe(true);
    markTurnOutside("t", "web page");
    expect(builtinFloorLift(turn)).toBe(false);

    const answer = flat(entry("bots.automatic-mode").answer);
    expect(answer).toContain("Murage's browser hands you final pay buttons it recognizes, except on your No limits turn before any outside read.");
    const guide = flat(readFileSync(new URL("../docs/automatic-mode.md", import.meta.url), "utf8"));
    expect(guide).toContain("In Murage's browser, your bot hands you a final pay button it recognizes, so you press it yourself. The exception is your own No limits turn when nothing outside was read.");
    for (const text of [answer, guide]) expect(text).not.toMatch(/browser purchases|isn't recognized as a payment/);
  });

  it("the Automatic mode guide explains when deleting a folder asks", () => {
    const guide = flat(readFileSync(new URL("../docs/automatic-mode.md", import.meta.url), "utf8"));
    expect.soft(guide).toContain("At every level, Murage normally asks before a wipe it recognizes, such as deleting your home folder, a system folder or a whole disk, but it can miss some.");
    expect.soft(guide).toContain("To be asked more often, click the arrow next to the level under the message box and choose Ask first.");
    expect(guide).toContain("An ordinary folder can be deleted without asking at Full access and No limits.");
    expect(guide).not.toContain("a whole folder or drive");
    expect(guide).toContain("At No limits, actions can run without asking. The wipe check pauses only for signs of a wipe, such as erasing a disk or your home folder.");
  });
});

describe("engines.openai-compatible-tools says the built-in browser is there", () => {
  it("the OpenAI-compatible driver declares the built-in browser and the record no longer denies it", async () => {
    const live = await OpenAICompatDriver.create({
      instanceId: "compat-browser", displayName: "Compat", enabled: true,
      config: { url: "https://example.test/v1", apiKeyEnv: "TEST_KEY" }, environment: { TEST_KEY: "fixture" },
    } as never);
    expect(live.adapter.capabilities.browserMcp).toBe(true);

    const record = entry("engines.openai-compatible-tools");
    expect(flat(record.limits)).not.toMatch(/no built-in browser/i);
    expect(flat(record.answer)).toContain("Murage's built-in browser");
    // index.ts mounts it for directOwnerAudience and roomOwnerAudience alike
    const where = "in chats and rooms where you're the only person";
    expect(flat(record.limits)).toContain(where);
    const browser = entry("apps.own-browser");
    expect(browser.engines).toContain("openai-compatible");
    expect(capabilityFactLine(browser)).toContain(`OpenAI-compatible engines can use it ${where}`);
    expect(flat(readFileSync(new URL("../docs/custom-engines.md", import.meta.url), "utf8"))).toContain(where);
    expect(flat(record.limits)).toContain("Draft-only bots and text-only models run without tools");
  });
});

it("Help explains which files a bot can attach to a web page and when it asks", () => {
  const upload = classifyLevel({
    operation: "upload", facts: { operation: "upload", tag: "input", type: "file" },
    floor: null, category: "normal", mode: "task", routine: false,
    grants: { l1: true, l2: true }, siteAllowedAlways: true,
  });
  expect(upload.needsCard).toBe(true);
  const files = CAPABILITY_ENTRIES.find(one => one.capability === "apps.browser-upload");
  expect(files ? capabilityFactLine(files) : "").toContain("from its own folder or a folder you gave it");
  expect(files?.answer).toContain("Below No limits, it asks you first.");
  expect(files?.limits).toContain("keys and sign-in files it recognizes");
});

describe("the Forget help names the one copy that is safe to delete", () => {
  it("names every place of the project update's copy and no other", () => {
    const text = flat(HELP_INDEX.find((one) => one.id === "features/memory-and-learning#old-project-safety-copies")?.text ?? "");
    const [copy, ...sides] = projectUpdateCopyPlaces("/data").map((place) => basename(place));
    expect(text).toContain(`backups/${copy}`);
    for (const side of sides) expect(text).toContain(side.slice(copy!.length));
    expect(text).not.toMatch(/-rescue-|memcore|messages\.pre|memory-index/);
  });
});
