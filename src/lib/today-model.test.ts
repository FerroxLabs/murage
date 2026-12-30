// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Today's scenarios (UX 1.0.13, lane L2A): the greeting by hour, the tag order
// (engine first, then health, needs, month, clients, apps, quiet hours), the
// first-run Today (one tag only), and the routine rows.
import { describe, expect, it } from "vitest";
import { formatClock } from "@/lib/clock-format";
import type { Routine, RoutineRun } from "@/lib/routines";
import { doneToday, engineState, engineNotice, engineTag, finishedInBackground, greetingFor, healthEngine, lastResult, leadLine, needsTag, plainReason, primaryEngine, routinesRanToday, routinesToday, todayEngine, todayModel, type TodayInput } from "./today-model";

const at = (h: number, m = 0) => new Date(2026, 9, 30, h, m).getTime();
const base = (over: Partial<TodayInput> = {}): TodayInput => ({
  now: new Date(at(9, 30)),
  ownerName: "Sean",
  firstRun: false,
  connectivity: "online",
  engine: { id: "claude", label: "Claude", state: "ready", line: "" },
  flux: "ok",
  needsCount: 3,
  health: { level: "ok", line: "" },
  monthTag: null,
  clientsTag: null,
  appsConnected: 4,
  quiet: { active: false, until: null },
  routines: [],
  runs: [],
  botNames: { nova: "Nova", max: "Max" },
  ...over,
});
const texts = (input: TodayInput) => todayModel(input).tags.map((tag) => tag.text);

describe("Today greeting", () => {
  it("greets by the hour, with the owner's name when there is one", () => {
    expect(greetingFor(new Date(at(8)), "Sean")).toBe("Good morning, Sean.");
    expect(greetingFor(new Date(at(12)), "Sean")).toBe("Good afternoon, Sean.");
    expect(greetingFor(new Date(at(17, 59)), "Sean")).toBe("Good afternoon, Sean.");
    expect(greetingFor(new Date(at(18)), "Sean")).toBe("Good evening, Sean.");
    expect(greetingFor(new Date(at(7)), "  ")).toBe("Good morning.");
  });
});

describe("Today status tags", () => {
  it("puts the engine first, then needs, then apps (the mockup's everyday Today)", () => {
    expect(texts(base())).toEqual(["Claude signed in", "3 things need you", "4 apps connected"]);
  });

  it("says Flux allowance used up ahead of everything, even offline", () => {
    expect(texts(base({ flux: "allowance-used-up", connectivity: "offline" }))[0]).toBe("Flux Router: allowance used up");
  });

  it("says offline in place of the engine when there is no internet", () => {
    const tags = todayModel(base({ connectivity: "offline" })).tags;
    expect(tags[0]).toMatchObject({ key: "engine", tone: "warn", text: "Offline · bots on this computer keep working" });
  });

  it("says a signed-out engine in red, and does not repeat it as a health tag", () => {
    const tags = todayModel(base({ engine: { id: "claude", label: "Claude", state: "signed-out", line: "" }, health: { level: "act", line: "Claude is signed out" } })).tags;
    expect(tags[0]).toMatchObject({ tone: "bad", text: "Claude is signed out", action: "engines" });
    expect(tags.filter((tag) => tag.key === "health")).toHaveLength(0);
  });

  it("adds a health tag after the engine when the owner must act on something else", () => {
    expect(texts(base({ health: { level: "act", line: "The last backup did not finish" } }))).toEqual(["Claude signed in", "The last backup did not finish", "3 things need you", "4 apps connected"]);
  });

  it("counts needs in plain words, one and none included, and leaves the tag out while the count is unknown", () => {
    expect(texts(base({ needsCount: 1 }))).toContain("1 thing needs you");
    expect(texts(base({ needsCount: 0 }))).toContain("Nothing needs you");
    expect(todayModel(base({ needsCount: undefined })).tags.some((tag) => tag.key === "needs")).toBe(false);
  });

  it("places the month and clients tags after needs and before apps, then quiet hours last", () => {
    const tags = texts(base({
      monthTag: { key: "month", tone: "warn", text: "80% of your $30 monthly limit" },
      clientsTag: { key: "clients", tone: "info", text: "2 clients need you" },
      quiet: { active: true, until: "07:00" },
    }));
    expect(tags).toEqual(["Claude signed in", "3 things need you", "80% of your $30 monthly limit", "2 clients need you", "4 apps connected", "Quiet hours until 07:00"]);
  });

  it("leaves apps out when none are connected or the count is not known", () => {
    expect(texts(base({ appsConnected: 0 })).some((text) => text.includes("connected"))).toBe(false);
    expect(texts(base({ appsConnected: null })).some((text) => text.includes("connected"))).toBe(false);
    expect(texts(base({ appsConnected: 1 }))).toContain("1 app connected");
  });

  it("shows exactly one tag, Getting set up, during first run (FIRSTRUN 1.2)", () => {
    const model = todayModel(base({ firstRun: true, flux: "allowance-used-up", needsCount: 5 }));
    expect(model.firstRun).toBe(true);
    expect(model.tags.map((tag) => tag.text)).toEqual(["Getting set up"]);
    expect(model.routinesToday).toEqual([]);
  });

  it("never uses an em dash or the word safe in a tag", () => {
    const all = [
      ...texts(base()), ...texts(base({ flux: "allowance-used-up" })), ...texts(base({ connectivity: "offline" })),
      ...texts(base({ flux: "key-problem" })), ...texts(base({ engine: { id: "x", label: "Codex", state: "off", line: "" } })),
    ];
    for (const text of all) {
      expect(text).not.toMatch(/—/);
      expect(text.toLowerCase()).not.toMatch(/\bsafe\b/);
    }
  });
});

describe("the engine Today names", () => {
  const engines = [
    { instanceId: "codex", displayName: "Codex", snapshot: { state: "available" as const, authenticated: true } },
    { instanceId: "claude", displayName: "Claude", snapshot: { state: "available" as const, authenticated: false } },
  ];
  it("is the one most bots use, signed in or not", () => {
    expect(primaryEngine(engines, ["claude", "claude", "codex"])).toMatchObject({ id: "claude", state: "signed-out" });
  });
  it("falls back to the first ready engine, then the first at all", () => {
    expect(primaryEngine(engines, [])).toMatchObject({ id: "codex", state: "ready" });
    expect(primaryEngine([engines[1]!], [])).toMatchObject({ id: "claude" });
    expect(primaryEngine([], ["claude"])).toBeNull();
  });
  it("reads switched off, missing and signed out in that order", () => {
    expect(engineState({ instanceId: "a", displayName: "A", enabled: false, snapshot: { state: "unavailable" } })).toBe("off");
    expect(engineState({ instanceId: "a", displayName: "A", snapshot: { state: "unavailable" } })).toBe("missing");
    expect(engineState({ instanceId: "a", displayName: "A", snapshot: { state: "available", authenticated: false } })).toBe("signed-out");
    // Fuigo's own signed-out flag is not a problem while /api/engine-health is loading or failed, as on the server.
    expect(engineState({ instanceId: "fuigo", displayName: "Fuigo", driverKind: "fuigoAgent", snapshot: { state: "available", authenticated: false } })).toBe("ready");
    expect(primaryEngine([{ instanceId: "fuigo", displayName: "Fuigo", driverKind: "fuigoAgent", snapshot: { state: "available", authenticated: false } }], ["fuigo"])).toMatchObject({ id: "fuigo", state: "ready" });
    expect(engineState({ instanceId: "a", displayName: "A", snapshot: { state: "available" } })).toBe("ready");
  });
  it("keeps an unanswered Codex version out of missing engines", () => {
    expect(engineState({ instanceId: "codex", displayName: "Codex", snapshot: { state: "unavailable", authUnverified: true } })).toBe("checking");
  });
  it("reads a sign-in check that did not answer as checking, and Today never says signed in for it", () => {
    expect(engineState({ instanceId: "a", displayName: "A", snapshot: { state: "available", authUnverified: true } })).toBe("checking");
    const tags = texts(base({ engine: { id: "codex", label: "Codex", state: "checking", line: "" } }));
    expect(tags[0]).toBe("Checking Codex sign-in");
    expect(tags.some((tag) => /signed in/i.test(tag))).toBe(false);
  });
});

describe("Today's routines and Finished in the background", () => {
  const routine = (over: Partial<Routine>): Routine => ({ id: "r1", name: "Morning brief", prompt: "", target: "bot" as Routine["target"], botId: "nova", runOn: "local" as Routine["runOn"], enabled: true, schedule: {} as Routine["schedule"], durationMinutes: 5, nextRunAt: null, createdAt: 0, updatedAt: 0, ...over });
  const run = (over: Partial<RoutineRun>): RoutineRun => ({ id: "x1", routineId: "r1", routineName: "Morning brief", target: "bot" as RoutineRun["target"], botId: "nova", runOn: "local" as RoutineRun["runOn"], scheduledFor: at(8), status: "completed", manual: false, startedAt: at(8), finishedAt: at(8) + 40_000, ...over } as RoutineRun);
  const now = new Date(at(9, 30));

  it("lists what ran today with when and how long, one row per routine, then what is still to come", () => {
    const rows = routinesToday(
      [routine({ id: "r1" }), routine({ id: "r2", name: "Weekly digest", botId: "max", nextRunAt: at(17) }), routine({ id: "r3", name: "Tomorrow", nextRunAt: at(9) + 86_400_000 })],
      [run({ id: "a" }), run({ id: "b", startedAt: at(7), finishedAt: at(7) + 1000 })],
      { nova: "Nova", max: "Max" }, now,
    );
    expect(rows.map((row) => [row.line, row.meta, row.tone])).toEqual([
      ["Morning brief", `Nova · ran ${formatClock(at(8))} · took 40 s`, "ran"],
      ["Weekly digest", `Max · at ${formatClock(at(17))}`, "next"],
    ]);
  });

  it("marks a failed run as needing a look, and leaves yesterday out", () => {
    const rows = routinesToday([], [run({ status: "failed" }), run({ id: "old", routineId: "r9", scheduledFor: at(8) - 86_400_000, startedAt: at(8) - 86_400_000, finishedAt: at(8) - 86_400_000 })], { nova: "Nova" }, now);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ meta: "Nova · needs a look", tone: "bad" });
  });

  it("shows finished work by its first line, newest first, within a day", () => {
    const rows = finishedInBackground([
      run({ id: "a", output: "## 14 invoices filed in Drive\nmore", finishedAt: at(6, 30) }),
      run({ id: "b", output: "Morning brief sent to you", finishedAt: at(8, 2) }),
      run({ id: "c", output: "", finishedAt: at(9) }),
      run({ id: "d", output: "old", finishedAt: at(9) - 2 * 86_400_000 }),
    ], { nova: "Nova" }, now);
    expect(rows.map((row) => [row.line, row.meta])).toEqual([["Morning brief sent to you", `Nova · ${formatClock(at(8, 2))}`], ["14 invoices filed in Drive", `Nova · ${formatClock(at(6, 30))}`]]);
  });
});

describe("the engine the Health level reads (HEALTH-HEADLINE-FALLBACK)", () => {
  const row = (id: string, state: "ready" | "missing" | "signed-out" | "off" | "limit" | "checking", usedBy = 0) => ({ id, label: id, state, line: "", usedBy });
  it("never reads an engine nobody chose and no bot uses, so an unused missing engine cannot turn Health red", () => {
    expect(healthEngine([row("codex", "missing"), row("claude", "missing")], null)).toBeNull();
    expect(healthEngine([row("codex", "missing"), row("fuigo", "ready", 2)], null)).toMatchObject({ id: "fuigo", state: "ready" });
    expect(healthEngine([row("codex", "missing"), row("claude", "ready")], "claude")).toMatchObject({ id: "claude" });
  });
  it("reads the worst of the default and every engine a bot uses", () => {
    expect(healthEngine([row("claude", "ready"), row("codex", "signed-out", 1)], "claude")).toMatchObject({ id: "codex", state: "signed-out" });
    expect(healthEngine([row("claude", "missing"), row("codex", "ready", 3)], "claude")).toMatchObject({ id: "claude", state: "missing" });
    expect(healthEngine([row("claude", "limit", 1), row("codex", "off", 1)], "codex")).toMatchObject({ id: "codex" });
  });
  it("an older answer with no usedBy still reads the default", () => {
    expect(healthEngine([{ id: "claude", label: "Claude", state: "signed-out", line: "" }, { id: "codex", label: "Codex", state: "missing", line: "" }], "claude")).toMatchObject({ id: "claude" });
  });
});

describe("Today slice 1.0.18: head and Done today", () => {
  const run = (over: Partial<RoutineRun>): RoutineRun => ({ id: "x1", routineId: "r1", routineName: "Morning brief", target: "bot" as RoutineRun["target"], botId: "nova", runOn: "local" as RoutineRun["runOn"], scheduledFor: at(8), status: "completed", manual: false, startedAt: at(8), finishedAt: at(8) + 40_000, ...over } as RoutineRun);
  const now = new Date(at(9, 30));

  it("reads Nothing needs you in the ok tone, and a count above 0 in info", () => {
    expect(needsTag(0)).toMatchObject({ tone: "ok", text: "Nothing needs you" });
    expect(needsTag(2)).toMatchObject({ tone: "info" });
    expect(needsTag(undefined)).toBeNull();
    expect(todayModel(base({ needsCount: 0 })).tags.find((tag) => tag.key === "needs")?.tone).toBe("ok");
  });

  it("the head's all-clear needs a fresh 0 count and no Worth a look line, as NeedsBlock does (H6)", () => {
    const tag = (count: number | undefined, needsState: TodayInput["needsState"]) => todayModel(base({ needsCount: count, needsState })).tags.find((t) => t.key === "needs");
    // a stale zero: the old-data warning, never green
    expect(tag(0, { stale: true, lines: 0, reads: true })).toMatchObject({ tone: "info", text: "Needs you, may be out of date" });
    // a stale count above 0: never green either
    expect(tag(2, { stale: true, lines: 2, reads: true })?.tone).not.toBe("ok");
    // unknown on a surface that reads Needs you: checking, not silence and not green
    expect(tag(undefined, { reads: true })).toMatchObject({ tone: "info", text: "Checking what needs you." });
    // the browser door has no read: no tag, as before
    expect(tag(undefined, { reads: false })).toBeUndefined();
    // 1.0.20 owner walk: "5 things need you" over a Needs you page reading "Needs you (0)". Worth a look lines are
    // not owed, so they never become the count. 1.0.27 (approved words): the tag says what the fresh 0 proves,
    // "Nothing to decide", and opens Needs you; the lines themselves have the card and its title (was "Worth a look").
    expect(tag(0, { stale: false, lines: 1, reads: true })).toMatchObject({ tone: "ok", text: "Nothing to decide" });
    expect(tag(0, { stale: false, lines: 3, reads: true })).toMatchObject({ tone: "ok", text: "Nothing to decide" });
    expect(tag(0, { stale: true, lines: 3, reads: true })).toMatchObject({ tone: "info", text: "Needs you, may be out of date" });
    expect(tag(0, { stale: false, lines: 5, reads: true })?.text).not.toMatch(/need you/);
    // the count above 0 keeps the badge truth
    expect(tag(4, { stale: false, lines: 1, reads: true })).toMatchObject({ tone: "info", text: "4 things need you" });
    // where the card itself is on the page, it says the count and the tag does not repeat it (1.0.27)
    expect(tag(4, { stale: false, lines: 1, reads: true, block: true })).toBeUndefined();
    expect(tag(4, { stale: true, lines: 1, reads: true, block: true })).toBeUndefined();
    expect(tag(0, { stale: true, lines: 0, reads: true, block: true })).toMatchObject({ tone: "info", text: "Needs you, may be out of date" });
    // only a fresh 0 with no line is the green all-clear
    expect(tag(0, { stale: false, lines: 0, reads: true })).toMatchObject({ tone: "ok", text: "Nothing needs you" });
  });

  it("puts Fuigo first when any visible bot runs on Fuigo, and says Flux connected only when it is", () => {
    const engines = [
      { instanceId: "claude", displayName: "Claude", snapshot: { state: "available" as const, authenticated: true } },
      { instanceId: "fuigo", displayName: "Fuigo", driverKind: "fuigoAgent", snapshot: { state: "available" as const, authenticated: false } },
    ];
    const most = primaryEngine(engines, ["claude", "claude", "fuigo"]);
    expect(most).toMatchObject({ id: "claude" });
    const engine = todayEngine(most, engines, ["claude", "claude", "fuigo"]);
    expect(engine).toMatchObject({ id: "fuigo", state: "ready", fuigo: true });
    const tags = todayModel(base({ engine, flux: "ok" })).tags;
    expect(tags[0]).toMatchObject({ key: "engine", tone: "ok", text: "Flux connected", action: "engines" });
    // A Fuigo that starts proves nothing about Flux: no Flux key, no word about it.
    expect(engineTag({ engine: engine!, flux: "none", connectivity: "online" })).toBeNull();
    // The server's own row keeps the server's state.
    expect(todayEngine({ id: "claude", label: "Claude", state: "ready", line: "" }, engines, ["fuigo"], [{ id: "fuigo", label: "Fuigo", state: "missing", line: "Not found" }])).toMatchObject({ id: "fuigo", state: "missing", fuigo: true });
    expect(engineTag({ engine: { id: "fuigo", label: "Fuigo", state: "missing", line: "", fuigo: true }, flux: "ok", connectivity: "online" })?.text).toBe("Fuigo is not on this computer");
    // No bot on Fuigo: the engine Today already named, untouched.
    expect(todayEngine(most, engines, ["claude"])).toBe(most);
    // Flux allowance still outranks it.
    expect(todayModel(base({ engine, flux: "allowance-used-up" })).tags[0]?.text).toBe("Flux Router: allowance used up");
  });

  it("builds the lead line from its parts, dropping every part at 0", () => {
    const input = { needs: 0, working: 0, ran: 0, failed: 0, quiet: false };
    expect(leadLine({ needs: 6, working: 4, ran: 18, failed: 2, quiet: true })).toEqual([
      { key: "ux.l2a.today.lead.need", params: { n: 6 } },
      { key: "ux.l2a.today.lead.working", params: { n: 4 } },
      { key: "ux.l2a.today.lead.ran", params: { n: 18 } },
      { key: "ux.l2a.today.lead.failed", params: { n: 2 } },
    ]);
    expect(leadLine({ ...input, needs: Number.NaN, working: -1, ran: 3 })).toEqual([{ key: "ux.l2a.today.lead.ran", params: { n: 3 } }]);
    expect(leadLine({ ...input, quiet: true })).toEqual([{ key: "ux.l2a.today.lead.quiet" }]);
    expect(leadLine(input)).toEqual([]);
    // a run that failed ran; one that was missed did not, and neither finished. Yesterday's are not today's.
    expect(routinesRanToday([run({ id: "a" }), run({ id: "b", routineId: "r2", status: "failed" }), run({ id: "m", routineId: "r3", status: "missed" }), run({ id: "s", status: "cancelled" }), run({ id: "c", finishedAt: at(8) - 86_400_000, scheduledFor: at(8) - 86_400_000 })], now)).toEqual({ ran: 2, failed: 2 });
  });

  it("an engine that stops the bots is a notice with a button; one that is only slow or offline stays a chip (1.0.27)", () => {
    const tags = (over: Partial<TodayInput>) => todayModel(base(over)).tags;
    const row = (state: "ready" | "signed-out" | "missing" | "limit") => ({ id: "claude", label: "Claude", state, line: "" });
    expect(engineNotice(tags({ engine: row("signed-out") }))?.text).toBe("Claude is signed out");
    expect(engineNotice(tags({ engine: row("missing") }))?.action).toBe("engines");
    expect(engineNotice(tags({ flux: "allowance-used-up" }))?.action).toBe("flux");
    for (const state of ["ready", "limit"] as const) expect(engineNotice(tags({ engine: row(state) }))).toBeNull();
    expect(engineNotice(tags({ connectivity: "offline" }))).toBeNull();
  });

  it("says a failure in plain words and keeps the raw text for Details (1.0.27)", () => {
    expect(plainReason("GET /feed failed: 429 Too Many Requests")).toEqual({ line: { key: "ux.l2a.today.look.busy" }, details: "GET /feed failed: 429 Too Many Requests" });
    for (const raw of ["TypeError: x is not a function", "exited with code 1", "{\"error\":\"nope\"}", "read ECONNRESET"]) {
      const { line, details } = plainReason(raw);
      expect(details, raw).toBe(raw);
      expect("raw" in line ? line.raw : line.key, raw).not.toContain(raw);
    }
    for (const words of ["Gmail is not authorized.", "Its bot was deleted.", "The review site did not answer."]) expect(plainReason(words)).toEqual({ line: { raw: words }, details: null });
  });

  it("a quiet day has the newest finished run from before today, and only a finished one (1.0.27)", () => {
    const day = 86_400_000;
    const runs = [run({ id: "old", finishedAt: at(9) - 3 * day }), run({ id: "yesterday", output: "Two invoices", finishedAt: at(9) - day }), run({ id: "bad", status: "failed", finishedAt: at(10) - day }), run({ id: "today", finishedAt: at(6) })];
    expect(lastResult(runs, { nova: "Nova" }, now)).toMatchObject({ runId: "yesterday", line: { raw: "Two invoices" } });
    expect(lastResult([run({ id: "today", finishedAt: at(6) })], {}, now)).toBeNull();
  });

  it("titles Done today by the routine name, failed and missed first with their error or the generic line", () => {
    const rows = doneToday([
      run({ id: "ok", routineName: "Morning brief", output: "## 14 invoices filed\nmore", finishedAt: at(9) }),
      run({ id: "bad", routineName: "Inbox sweep", status: "failed", error: "Gmail is not authorized.\nstack", finishedAt: at(7) }),
      run({ id: "miss", routineName: "Weekly digest", status: "missed", finishedAt: undefined, scheduledFor: at(6) }),
      run({ id: "quiet", routineName: "Tidy", output: "", finishedAt: at(8, 30) }),
      run({ id: "live", status: "running", finishedAt: undefined }),
      run({ id: "old", finishedAt: at(9) - 86_400_000 }),
    ], { nova: "Nova" }, now);
    expect(rows.map((row) => [row.title, row.status, row.line])).toEqual([
      ["Inbox sweep", "failed", { raw: "Gmail is not authorized." }],
      ["Weekly digest", "missed", { key: "ux.l2a.today.look.failedGeneric" }],
      ["Morning brief", "completed", { raw: "14 invoices filed" }],
      ["Tidy", "completed", null],
    ]);
    expect(rows[0]).toMatchObject({ tone: "bad", botName: "Nova", time: formatClock(at(7)) });
    expect(todayModel(base({ runs: [run({ id: "ok", output: "Done" })] })).done.map((row) => row.title)).toEqual(["Morning brief"]);
    expect(todayModel(base({ firstRun: true, runs: [run({})] })).done).toEqual([]);
  });

  it("a finished run is only a success when its record proves it (1.0.27: a green tick stood beside \"I couldn't run today's sweep\")", () => {
    const tone = (over: Partial<RoutineRun>) => doneToday([run(over)], {}, now)[0]?.tone;
    expect(tone({ output: "I couldn't run today's sweep" })).toBe("ran");
    expect(tone({ output: "All done, every review answered" }), "words prove nothing either way").toBe("ran");
    expect(tone({ status: "failed" })).toBe("bad");
    expect(tone({ status: "missed" })).toBe("bad");
    // a room goal's own recorded outcome, and a watch's finished check
    expect(tone({ target: "room-goal", goalStatus: "completed" })).toBe("ok");
    expect(tone({ watch: { watchId: "w", ownerBotId: "nova", source: {} as never, outcome: "unchanged" } })).toBe("ok");
    // posting a goal to the project chat is not the goal done
    expect(tone({ target: "room-goal", goalStatus: "completed", attention: "Posted to the project chat" })).toBe("ran");
    expect(doneToday([run({ status: "cancelled" })], {}, now)[0]).toMatchObject({ status: "cancelled", tone: "stopped" });
    // a watch check stopped while it read (cancelRun marks it abandoned) is a stop; one Murage set aside never started
    const watch = { watchId: "w", ownerBotId: "nova", source: {} as never, outcome: "abandoned" } as RoutineRun["watch"];
    expect(tone({ status: "cancelled", watch })).toBe("stopped");
    expect(tone({ status: "cancelled", watch, startedAt: undefined })).toBeUndefined();
    expect(doneToday([run({ status: "cancelled", output: "", error: "Its bot was deleted." })], {}, now)[0]?.line).toEqual({ raw: "Its bot was deleted." });
    // never started: nothing to report
    expect(doneToday([run({ status: "cancelled", startedAt: undefined })], {}, now)).toEqual([]);
    expect(finishedInBackground([run({ output: "x" })], {}, now)[0]?.tone).toBe("ran");
  });

  it("previews are plain text, without Markdown marks", () => {
    const line = (output: string) => doneToday([run({ output })], {}, now)[0]?.line;
    expect(line("**Desk refreshed, nothing needs you today.** The brief is right")).toEqual({ raw: "Desk refreshed, nothing needs you today. The brief is right" });
    expect(line("# **Morning** [brief](https://example.com)\nmore")).toEqual({ raw: "Morning brief" });
    expect(line("---\n\n**Bold that\nruns on** here")).toEqual({ raw: "Bold that" });
    expect(line("Result: **All clear\nfor today**")).toEqual({ raw: "Result: All clear" });
    expect(line("| --- | --- |\n| Name | **State** |")).toEqual({ raw: "Name · State" });
    expect(line("2 ** 3 = 8")).toEqual({ raw: "2 ** 3 = 8" });
    expect(line("2 * 3 * 4 = 24")).toEqual({ raw: "2 * 3 * 4 = 24" });
  });
});

it("DAYFIX13c the fallback health reading names Claude", () => {
  expect(primaryEngine([{ instanceId: "a", driverKind: "claudeAgent", displayName: "claudeAgent", snapshot: { state: "available" } }], [])?.label).toBe("Claude");
});
