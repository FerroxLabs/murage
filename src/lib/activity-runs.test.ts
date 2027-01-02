import { describe, expect, it } from "vitest";

import { groupTranscript, isStep, itemKeyHolding, liveStepsId, type StepsItem } from "./activity-runs";
import type { Message } from "@/state/store";
import { STOPPED_MID_DESKTOP_ACTION } from "../../shared/host-stop";
import { browserUnavailableActivityName } from "../../shared/browser-unavailable";
import { imagesLeftOutActivityName } from "../../shared/images-left-out";
import { imagesNotSentActivityName } from "../../shared/turn-image-note";
import { folderTrustWithheldName } from "../../shared/folder-trust";
import { TURN_STOPPED_NOTE } from "../../server/turn-outcome";
import { backupNotStartedLine } from "../../server/limit-backup-gate";

const owner = (id: string, at: number, extra: Partial<Message> = {}): Message => ({ id, at, role: "user", kind: "text", text: "go", ...extra });
const step = (id: string, at: number, extra: Partial<Message> = {}): Message => ({ id, at, role: "bot", kind: "activity", turnId: "T", tool: { name: "Read", ok: true }, ...extra });
const say = (id: string, at: number, text: string, extra: Partial<Message> = {}): Message => ({ id, at, role: "bot", kind: "text", text, turnId: "T", ...extra });
const answer = (id: string, at: number, extra: Partial<Message> = {}): Message => say(id, at, "Done.\n\nAll of it.", { turnTerminal: true, ...extra });
const shape = (messages: Message[], options = {}) => groupTranscript(messages, options).map((item) => (item.kind === "message" ? item.message.id : `[${item.messages.map((m) => m.id).join(" ")}]`));
const stepsOf = (messages: Message[], options = {}) => groupTranscript(messages, options).filter((item): item is StepsItem => item.kind === "steps");
const LONG = `${"A longer thought the bot wrote on the way. ".repeat(6)}`;

describe("one steps item per turn", () => {
  it("holds every step of the turn, whatever its outcome, right above the answer", () => {
    const rows = [owner("u", 0), step("a", 1), step("b", 2, { tool: { name: "Bash", ok: false } }), step("c", 3, { tool: { name: "Grep" } }), answer("z", 9)];
    expect(shape(rows)).toEqual(["u", "[a b c]", "z"]);
  });
  it("puts a one-line note between two steps into the item and keeps its place there", () => {
    expect(shape([owner("u", 0), step("a", 1), say("n", 2, "Comparing dark and light."), step("b", 3), answer("z", 9)])).toEqual(["u", "[a n b]", "z"]);
  });
  it.each([false, true])("keeps the first chat reply through each new row (hasMore=%s)", (hasMore) => {
    const prompt = owner("u", 1_000);
    const rows = [
      say("first", 2_000, "I will look it up."),
      step("a", 3_000),
      say("n", 4_000, "Checking another source."),
      step("b", 5_000),
      answer("z", 9_000),
    ];
    const expected = [["first"], ["first", "[a]"], ["first", "[a]", "n"], ["first", "[a n b]"], ["first", "[a n b]", "z"]];
    for (const [i, visible] of expected.entries()) {
      const current = rows.slice(0, i + 1);
      const loaded = hasMore ? current : [prompt, ...current];
      expect(shape(loaded, { hasMore }), `after ${rows[i]!.id}`).toEqual(hasMore ? visible : ["u", ...visible]);
      expect(itemKeyHolding(groupTranscript(loaded, { hasMore }), "first")).toBe("first");
    }

    // On reopen the mounted window can still exclude the prompt after it has loaded.
    const reloaded = [prompt, ...rows.map(row => ({ ...row }))];
    expect(shape(reloaded)).toEqual(["u", ...expected.at(-1)!]);
    expect(shape(rows, { transcript: reloaded, hasMore })).toEqual(expected.at(-1));
    const mounted = groupTranscript(rows, { transcript: reloaded, hasMore });
    expect(itemKeyHolding(mounted, "first")).toBe("first");
    expect(itemKeyHolding(mounted, "n")).toBe("steps:T:");
    expect(mounted[1]).toMatchObject({ at: 5_000, complete: true, elapsedMs: 8_000 });
    expect(stepsOf(rows, { hasMore: true })[0]?.elapsedMs).toBeUndefined();
    expect(stepsOf(rows)[0]?.elapsedMs).toBe(7_000);
  });
  it("keeps both opening replies as two members' turns grow in a room", () => {
    const left = { from: { botId: "left", name: "Left" } as Message["from"] };
    const right = { from: { botId: "right", name: "Right" } as Message["from"] };
    const rows = [
      say("l0", 1, "I will check one source.", left),
      step("l1", 2, left),
      say("r0", 3, "I will check another.", right),
      say("ln", 4, "Checking the date.", left),
      step("r1", 5, right),
      say("rn", 6, "Checking the title.", right),
      step("l2", 7, left),
      step("r2", 8, right),
      answer("lz", 9, left),
      answer("rz", 10, right),
    ];
    const expected = [
      ["l0"],
      ["l0", "[l1]"],
      ["l0", "[l1]", "r0"],
      ["l0", "[l1]", "r0", "ln"],
      ["l0", "[l1]", "r0", "ln", "[r1]"],
      ["l0", "[l1]", "r0", "ln", "[r1]", "rn"],
      ["l0", "r0", "[r1]", "rn", "[l1 ln l2]"],
      ["l0", "r0", "[l1 ln l2]", "[r1 rn r2]"],
      ["l0", "r0", "[l1 ln l2]", "[r1 rn r2]", "lz"],
      ["l0", "r0", "[l1 ln l2]", "[r1 rn r2]", "lz", "rz"],
    ];
    for (const [i, visible] of expected.entries()) {
      expect(shape(rows.slice(0, i + 1)), `after ${rows[i]!.id}`).toEqual(visible);
    }
  });
  it("keeps a longer text, a list or a hand-over as its own bubble above the one item", () => {
    for (const said of [say("n", 2, LONG), say("n", 2, "One\nTwo"), say("n", 2, "Here", { attachments: [{ kind: "image", path: "x" }] } as Partial<Message>), say("n", 2, "Here", { widget: {} } as unknown as Partial<Message>)]) {
      expect(shape([owner("u", 0), step("a", 1), said, step("b", 3), answer("z", 9)])).toEqual(["u", "n", "[a b]", "z"]);
    }
  });
  it("never hides the last thing the bot said: a line with no step after it is a bubble", () => {
    expect(shape([owner("u", 0), step("a", 1), say("n", 2, "I could not go on.")])).toEqual(["u", "[a]", "n"]);
    expect(shape([owner("u", 0), say("n", 1, "Hello."), answer("z", 2)])).toEqual(["u", "n", "z"]);
  });
  it("never joins two turns or two members of a room", () => {
    const from = (botId: string) => ({ botId, name: botId }) as Message["from"];
    expect(shape([step("a", 1), answer("y", 2), step("b", 3, { turnId: "U" }), answer("z", 4, { turnId: "U" })])).toEqual(["[a]", "y", "[b]", "z"]);
    expect(shape([step("a", 1, { from: from("m") }), step("b", 2, { from: from("w") }), step("c", 3, { from: from("m") })])).toEqual(["[b]", "[a c]"]);
  });
  it("groups rows stored without a turn by stretch, bot, engine and day", () => {
    const old = (id: string, at: number, extra: Partial<Message> = {}) => step(id, at, { turnId: undefined, ...extra });
    expect(shape([old("a", 1), old("b", 2), say("n", 3, "Hi", { turnId: undefined }), old("c", 4), old("d", 5)])).toEqual(["[a b]", "n", "[c d]"]);
    const day = new Date(2026, 1, 3, 23, 59).getTime();
    expect(shape([old("a", day), old("b", day + 120_000)])).toEqual(["[a]", "[b]"]);
    expect(shape([old("a", 1, { engine: { instanceId: "x" } as Message["engine"] }), old("b", 2, { engine: { instanceId: "y" } as Message["engine"] })])).toEqual(["[a]", "[b]"]);
  });
  it("finds the item that holds a step or a note", () => {
    const items = groupTranscript([owner("u", 0), step("a", 1), say("n", 2, "On it."), step("b", 3), answer("z", 9)]);
    expect(itemKeyHolding(items, "n")).toBe("steps:T:");
    expect(itemKeyHolding(items, "z")).toBe("z");
    expect(itemKeyHolding(items, "gone")).toBeNull();
  });
});

// 1.0.14 (Sable, 11-02): a voice note the bot sent mid-turn sat inside the closed row, so the owner never saw or heard it. A row
// that carries a file is something the bot handed over: it stays in the reply, in a chat and in a room.
describe("groupTranscript keeps what the bot handed over out of the fold", () => {
  const ARTIFACT = "0f1e2d3c-4b5a-4968-8776-655443322110";
  const cases: Array<[string, Partial<Message>]> = [
    ["a voice note", { text: "Morning, boss.", artifactIds: [ARTIFACT] }],
    ["a register_file saved-file card", { text: "Saved file: report.pdf", artifactIds: [ARTIFACT] }],
    ["an output card for files and images", { text: "Saved 2 files", artifactIds: [ARTIFACT, "1f1e2d3c-4b5a-4968-8776-655443322110"] }],
    ["a line Murage wrote", { text: "This request was stopped.", murageLine: true } as Partial<Message>],
  ];
  const nova = { from: { botId: "m", name: "Nova" } as Message["from"] };
  for (const [name, extra] of cases) for (const [where, by] of [["a chat", {}], ["a room", nova]] as const) {
    it(`${name} in ${where} stays visible between the steps around it, and only the steps fold`, () => {
      const rows = [owner("u", 0), step("s1", 1, by), say("d", 2, extra.text!, { ...extra, ...by }), step("s2", 3, by), say("n", 4, "Sent.", by), answer("z", 9, by)];
      expect(shape(rows)).toEqual(["u", "d", "[s1 s2]", "n", "z"]);
    });
  }
  it("a turn whose only earlier rows are deliverables makes no fold at all", () => {
    expect(shape([owner("u", 0), say("d", 1, "Morning, boss.", { artifactIds: [ARTIFACT] }), answer("z", 2)])).toEqual(["u", "d", "z"]);
  });
});

describe("rows that are not steps keep their own place", () => {
  it.each([
    ["the person's own Stop", { name: TURN_STOPPED_NOTE, ok: true }],
    ["a Stop during a desktop action", { name: STOPPED_MID_DESKTOP_ACTION, ok: true }],
    ["a turn without its browser", { name: browserUnavailableActivityName("port-in-use"), ok: true }],
    ["images the model cannot see", { name: imagesLeftOutActivityName(2), ok: true }],
    ["images left out of the turn", { name: imagesNotSentActivityName({ sent: 3, overCount: 1, tooLarge: 0 }), ok: true }],
    ["withheld folder settings", { name: folderTrustWithheldName(["CLAUDE.md"]), ok: true }],
    ["a failed turn", { name: "error: provider 502", ok: false }],
    ["a backup that could not start", { name: backupNotStartedLine("Backup"), ok: false }],
    ["a notice of the engine", { name: "Some tools were left out", ok: true, notice: true }],
    ["the engine starting", { name: "Preparing Codex...", ok: true }],
    ["a hand-off", { name: "Handed to Wren", ok: true, handoff: { id: "h", state: "done", to: "Wren" } }],
    ["a done-when line", { name: "ask_bot", ok: true, doneWhen: "the draft is in" }],
    ["an image record", { name: "Made an image", ok: true, imageRecord: { summary: "a cube", prompt: "a cube" } }],
  ])("%s", (_name, tool) => {
    const rows = [step("a", 1), step("x", 2, { tool: tool as Message["tool"] }), step("b", 3)];
    expect(isStep(rows[1]!)).toBe(false);
    expect(shape(rows)).toEqual(["x", "[a b]"]);
  });
  it("a bot to bot chip and a line Murage wrote", () => {
    expect(isStep(step("c", 1, { comm: { groupId: "g", withBotId: "w", withName: "Wren", withColor: "blue" } }))).toBe(false);
    expect(isStep(step("c", 1, { murageLine: true } as Partial<Message>))).toBe(false);
    expect(isStep(step("c", 1, { actorKind: "murage" }))).toBe(false);
  });
});

describe("what may be claimed about the turn", () => {
  it("counts the time from the owner's message to the answer", () => {
    expect(stepsOf([owner("u", 1_000), step("a", 5_000), answer("z", 30_000)])[0]!.elapsedMs).toBe(29_000);
  });
  it("never counts back past another turn, a reply or a stop to an older message", () => {
    const before = [[owner("u", 0), answer("y", 10, { turnId: "S" })], [owner("u", 0), step("s", 10, { turnId: undefined, tool: { name: TURN_STOPPED_NOTE, ok: true } })]];
    for (const rows of before) expect(stepsOf([...rows, step("a", 5_000), answer("z", 30_000)])[0]!.elapsedMs).toBe(25_000);
  });
  it("still counts from the owner message that started the turn, across rows that belong to no turn", () => {
    const notice: Message = { id: "n1", at: 11_000, role: "bot", kind: "options", card: { title: "Allow?", options: ["Allow", "Deny"], requestId: "r1" } } as Message;
    expect(stepsOf([owner("u-ask", 10_000), notice, step("a", 12_000), answer("z", 20_000)])[0]!.elapsedMs).toBe(10_000);
  });
  // GROK-STOPPED F5: a host-stop notice closed the owner's turn; a later background turn never counts the idle gap.
  it("never counts back past a host-stop notice to the owner message before it", () => {
    const stop: Message = { id: "n-stop", at: 20_000, role: "bot", kind: "activity", tool: { name: "stopped: a request went unanswered", ok: false } };
    expect(stepsOf([owner("u-ask", 10_000), stop, step("a", 40_000_000), answer("z", 40_010_000)])[0]!.elapsedMs).toBe(10_000);
  });
  it("gives no time when nothing says when the last step ended", () => {
    expect(stepsOf([owner("u", 0), step("a", 5_000)])[0]!.elapsedMs).toBeUndefined();
  });
  it("claims no total and no time while older rows of the turn are not loaded", () => {
    const rows = [step("a", 1), step("b", 2), answer("z", 9)];
    expect(stepsOf(rows, { hasMore: true })[0]).toMatchObject({ complete: false });
    expect(stepsOf(rows, { hasMore: true })[0]!.elapsedMs).toBeUndefined();
    expect(stepsOf([owner("u", 0), ...rows], { hasMore: true })[0]).toMatchObject({ complete: true });
    expect(stepsOf(rows)[0]).toMatchObject({ complete: true });
  });
  it("counts the whole turn when only its tail is mounted, and still stands in the window", () => {
    const rows = [owner("u", 0), ...Array.from({ length: 300 }, (_, i) => step(`s${i}`, i + 1)), answer("z", 900)];
    for (const visible of [rows.slice(-20), rows.slice(50, 100)]) {
      const [item, ...others] = stepsOf(visible, { transcript: rows });
      expect(others).toEqual([]);
      expect(item!.messages).toHaveLength(300);
    }
  });
});

describe("a step beside an answered approval", () => {
  it("carries no claim of a refusal, whatever the card was answered and whatever words the failed step holds", () => {
    const card = (answered: string): Message => ({ id: "c", at: 3, role: "bot", kind: "options", turnId: "T", card: { requestId: "c", title: "Approval needed", options: [], tool: "Bash", answered } as unknown as Message["card"] });
    const rows = [step("a", 1, { tool: { name: "Bash", ok: false, errorDetails: "The user doesn't want to proceed" } }), step("b", 2, { tool: { name: "Bash", ok: false } })];
    const plain = stepsOf(rows)[0]!;
    for (const answered of ["deny", "Denied", "expired", "unavailable", "allow"]) {
      const item = stepsOf([...rows, card(answered)])[0]!;
      expect(item.messages).toEqual(rows);
      expect(Object.keys(item).sort()).toEqual(Object.keys(plain).sort());
      for (const guess of ["refused", "unsure"]) expect(item).not.toHaveProperty(guess);
    }
  });
});

describe("the turn that runs now", () => {
  const live = [owner("u", 0), answer("y", 1, { turnId: "S" }), owner("v", 2), step("a", 3, { tool: { name: "Read" } })];
  it("is the newest turn with a step and no answer", () => {
    expect(liveStepsId(live, {}, true)).toBe("steps:T:");
    expect(liveStepsId(live, { turnId: "T" }, true)).toBe("steps:T:");
    expect(liveStepsId([...live, owner("w", 4, { steered: true })], {}, true)).toBe("steps:T:");
  });
  it("is none when nothing runs, the turn ended, or the new turn has no step yet", () => {
    expect(liveStepsId(live, {}, false)).toBeUndefined();
    expect(liveStepsId(live, { turnId: "T", ended: true }, true)).toBeUndefined();
    expect(liveStepsId([...live, answer("z", 5), owner("w", 6)], {}, true)).toBeUndefined();
    expect(liveStepsId(live, { turnId: "NEW" }, true)).toBeUndefined();
  });
});

it("DAYFIX12a Codex reconnect counts share one row in the same turn and keep the final error", () => {
  const count = (n: number) => step(String(n), n, { tool: { name: "error: Reconnecting... " + n + "/5", ok: false } });
  const denied = step("login", 6, { tool: { name: "error: Sign in to Codex", ok: false } });
  expect(shape([count(1), count(2)])).toEqual(["2"]);
  expect(shape([count(1), count(2), count(3), count(4), count(5), denied, { ...count(1), id: "next", turnId: "U" }])).toEqual(["5", "login", "next"]);
});
