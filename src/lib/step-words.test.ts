// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { StepsLine } from "../components/StepsLine";
import { describe, expect, it } from "vitest";
import en from "@/locales/lazy/steps/en.json";
import type { Message } from "@/state/store";
import { capital, plain, rowsOf, statusesOf, stepMs, stepOf, stepsCopy, STEPS_PACK_LOADERS, stepsIn, stepWords, summarise } from "./step-words";

const copy = stepsCopy();
let seq = 0;
const row = (name: string, tool: Record<string, unknown> = {}): Message => ({ id: `s${++seq}`, at: seq, role: "bot", kind: "activity", turnId: "T", tool: { name, ok: true, ...tool } }) as Message;
const many = (n: number, name: string, tool = {}) => Array.from({ length: n }, () => row(name, tool));
const done = { live: false, waiting: false };
const said = (message: Message, turn = done) => plain(stepWords(copy, stepOf(message), statusesOf([message], turn)[0]!));

describe("a step in plain words, from what the row holds", () => {
  it.each([
    ["Read", {}, "Read a file"], ["read_file", {}, "Read a file"], ["Read /work/brief.md", {}, "Read brief.md"], ["Read `notes.md`", {}, "Read notes.md"],
    ["Write", {}, "Wrote a file"], ["apply_patch", {}, "Edited a file"], ["Edit C:\\work\\plan.txt", {}, "Edited plan.txt"], ["LS", {}, "Looked in a folder"],
    ["Bash", {}, "Ran a command"], ["rm -rf build", { action: { name: "shell" } }, "Ran a command"],
    ["Grep", {}, "Searched files"], ["search_files", { summary: "net 45" }, "Searched files"], ["web_search", { summary: "contrast AA" }, "Searched the web for “contrast AA”"],
    ["WebFetch", {}, "Read a web page"], ["browser_click", {}, "Used the browser"], ["screenshot", {}, "Used the computer"], ["TodoWrite", {}, "Updated the plan"],
    ["mcp__murage__ask_bot", { spoken: "asking Wren" }, "Asked Wren"], ["Task", {}, "Asked a helper"],
    ["mcp__composio__COMPOSIO_MULTI_EXECUTE_TOOL", { spoken: "working in Gmail" }, "Used Gmail"], ["mcp__composio__COMPOSIO_MULTI_EXECUTE_TOOL", { spoken: "working in your connected apps" }, "Used an app"],
  ])("%s %j", (name, tool, words) => expect(said(row(name, tool))).toBe(words));

  it.each(["mcp__acme-crm__sync_ledger_v2", "FROBNICATE_X", "frobnicate", "Frobnicate the ledger.db now", "constructor", "Read the secret plan", "Read https://example.org/hook/abc.txt"])("never shows an unknown tool's name or its free words: %s", (name) => {
    expect(said(row(name))).toBe("Used a tool");
  });
  it("names no object for a step that typed something or whose words are masked", () => {
    for (const name of ["type_text", "browser_type", "mcp__agents__browser_fill", "press_key"]) {
      expect(said(row(name, { summary: "hunter2.secret" }))).toMatch(/^Used (?:the (?:computer|browser)|a tool)$/);
    }
    expect(said(row("web_search", { summary: "key «redacted»" }))).toBe("Searched the web");
    expect(said(row("Read «redacted».md"))).toBe("Used a tool");
  });
  it("says an email was sent only when the app confirmed that one send", () => {
    const send = (outcome: string) => row("COMPOSIO_MULTI_EXECUTE_TOOL", { spoken: "working in Gmail", action: { operations: [{ name: "GMAIL_SEND_EMAIL", outcome }] } });
    expect(said(send("completed"))).toBe("Sent an email");
    for (const outcome of ["opaque", "pending", "failed"]) expect(said(send(outcome))).toBe("Used Gmail");
  });
  it("never reads as done when it isn't", () => {
    expect(said(row("Bash", { ok: false }))).toBe("Tried to run a command");
    expect(said(row("Write", { ok: undefined, unrecorded: true }))).toBe("Started writing a file");
    expect(said(row("Write", { ok: undefined }))).toBe("Started writing a file");
    expect(said(row("Write", { ok: undefined }), { live: true, waiting: false })).toBe("Writing a file");
    expect(said(row("Delete", { ok: undefined }), { live: true, waiting: true })).toBe("Wants to delete a file");
  });
  it("reads what the server kept of a step, and says nothing about a part that is missing", () => {
    const kept = (name: string, step: Record<string, unknown>, tool = {}) => said(row(name, { step, ...tool }));
    expect(kept("Read", { kind: "read" })).toBe("Read a file");
    expect(kept("Grep", { kind: "search" }, { summary: "sk-secret" })).toBe("Searched files");
    expect(kept("Bash", { kind: "read" })).toBe("Read a file");
    expect(kept("Bash", { kind: "list" })).toBe("Looked in a folder");
    expect(kept("Bash", {})).toBe("Ran a command");
    // Codex titles a call with the command itself: what it read the command as still counts
    for (const [kind, words] of [["read", "Read a file"], ["list", "Looked in a folder"], ["search", "Searched files"], [undefined, "Ran a command"]]) expect(kept("sed -n 1,9p brief.md", { kind }, { action: { name: "shell" } })).toBe(words);
    // the engine's own title still names its file, as it did before 1.0.28; a name in the facts is nobody's to show
    expect(kept("Read /work/brief.md", { kind: "read" })).toBe("Read brief.md");
    for (const name of ["Read", "LS", "Grep", "Bash", "Edit"]) expect(kept(name, { kind: "read", file: "larkspur.md", folder: "larkspur" })).not.toContain("larkspur");
    const ending = (tool: Record<string, unknown>) => statusesOf([row("Bash", tool)], done)[0];
    expect(ending({ ok: false, step: {} })).toBe("didntWork");
    expect(ending({ ok: false })).toBe("didntWork");
    expect(ending({ ok: true, step: { ended: "failed" } })).toBe("failed");
    expect(stepMs({ ...row("Read", { step: { endedAt: 5_000 } }), at: 1_000 } as Message)).toBe(4_000);
    for (const endedAt of [undefined, 500]) expect(stepMs({ ...row("Read", { step: { endedAt } }), at: 1_000 } as Message)).toBeUndefined();
  });
  it("says a step didn't run only when the server stored that, never from the words of an answer", () => {
    const word = (tool: Record<string, unknown>) => statusesOf([row("Delete", tool)], done)[0];
    expect(word({ ok: false, step: { ended: "denied" } })).toBe("denied");
    expect(word({ ok: false, step: { ended: "blocked" } })).toBe("blocked");
    expect(word({ ok: false, step: { ended: "failed" } })).toBe("failed");
    expect(word({ ok: false, denied: true })).toBe("notRun");
    expect(word({ ok: false, denied: true, errorDetails: "exit 1" })).toBe("notRun");
    for (const errorDetails of ["Permission denied; the tool was not executed. Not on this machine", "The user denied this operation. Do not retry it", "The user doesn't want to proceed", "Access denied by the owner", "bash: ./x: Permission denied", undefined]) {
      expect(word({ ok: false, errorDetails }), errorDetails).toBe("didntWork");
      expect(word({ ok: true, errorDetails }), errorDetails).toBe("done");
    }
    expect(plain(stepWords(copy, stepOf(row("Delete")), "denied"))).toBe("Wanted to delete a file");
    expect(plain(stepWords(copy, stepOf(row("Delete")), "didntWork"))).toBe("Tried to delete a file");
  });
  it("a stored gate denial takes precedence over a stale failure only on the failed call", () => {
    const failed = { ok: false, step: { ended: "failed" } };
    const steps = [row("Write", { ...failed, denied: true }), row("Write", { ...failed, errorDetails: "Permission denied; the tool was not executed." }),
      row("Write", { ok: false, denied: true }), row("Write", { ...failed, denied: true, ok: true })];
    expect(statusesOf(steps, done)).toEqual(["blocked", "failed", "notRun", "failed"]);
    expect(summarise(copy, steps, done)).toMatchObject({ blocked: 1, failed: 2, notRun: 1 });
  });
  it("an unfinished change does not claim it never ran", () => {
    const change = row("Write", { ok: false, step: { ended: "unfinished" } });
    expect(rowsOf([change], done)).toMatchObject([{ status: "unfinished" }]);
    expect(said(change)).toBe("Started writing a file");
  });
  it("does not guess which of two open steps asked", () => {
    expect(statusesOf(many(2, "Read", { ok: undefined }), { live: true, waiting: true })).toEqual(["running", "running"]);
  });
});

describe("the line", () => {
  const line = (rows: Message[], turn = done, options = {}) => summarise(copy, rows, turn, options);
  it("names up to three kinds in run order, the ones that changed something always, and a total only when they don't cover it", () => {
    const rows = [row("LS"), ...many(15, "Read"), ...many(2, "Bash"), row("Grep"), row("Write")];
    expect(line(rows)).toMatchObject({ text: "Read 15 files, ran 2 commands, wrote a file", showTotal: true, total: 20 });
    expect(line([row("Read"), row("Edit")])).toMatchObject({ text: "Read a file, edited a file", showTotal: false });
    expect(line(rows, done, { narrow: true })).toMatchObject({ text: "Read 15 files, wrote a file", showTotal: false });
  });
  it("counts what failed or didn't finish beside the words, never in them", () => {
    expect(line([...many(4, "Read"), row("Bash", { ok: false }), row("Edit", { ok: undefined })])).toMatchObject({ text: "Read 4 files", didntWork: 1, failed: 0, unfinished: 1, showTotal: false });
    expect(line(many(2, "Bash", { ok: false }))).toMatchObject({ text: "Tried 2 steps", didntWork: 2 });
    expect(line([row("Bash", { ok: false })])).toMatchObject({ text: "Tried to run a command", didntWork: 1 });
  });
  it("says the last two kinds while the turn runs", () => {
    expect(line([row("LS"), ...many(6, "Read"), row("Bash", { ok: undefined })], { live: true, waiting: false }).text).toBe("Reading 6 files, running a command");
  });
  it("claims no total for a turn that is only partly loaded", () => {
    expect(line(many(40, "Read"), done, { complete: false })).toMatchObject({ text: "At least 40 steps", failed: 0, unfinished: 0 });
    expect(line(many(2, "Read", { ok: undefined }), done, { complete: false })).toMatchObject({ text: "At least 2 steps", unfinished: 2 });
  });
});

describe("the rows", () => {
  const shape = (rows: Message[]) => rowsOf(rows, done).map((one) => (one.kind === "note" ? "note" : one.kind === "fold" ? `${plain(stepWords(copy, one.step, "done", one.rows.length))}` : plain(stepWords(copy, one.step, one.status))));
  it("fold four of a kind, or two that read the same, and nothing that failed", () => {
    expect(shape(["a", "b", "c", "d"].map((f) => row(`Read ${f}.md`)))).toEqual(["Read 4 files"]);
    expect(shape(["a", "b", "c"].map((f) => row(`Read ${f}.md`)))).toEqual(["Read a.md", "Read b.md", "Read c.md"]);
    expect(shape([row("Bash"), row("Bash"), row("Bash", { ok: false }), row("Bash")])).toEqual(["Ran 2 commands", "Tried to run a command", "Ran a command"]);
  });
  it("a note stands between and splits a fold; no step is lost", () => {
    const rows = [...many(4, "Read"), { id: "n", at: 1, role: "bot", kind: "text", text: "On it." } as Message, ...many(5, "Read")];
    expect(shape(rows)).toEqual(["Read 4 files", "note", "Read 5 files"]);
    expect(rowsOf(rows, done).reduce((sum, one) => sum + stepsIn(one), 0)).toBe(9);
  });
});

describe("the languages", () => {
  it.each(Object.keys(STEPS_PACK_LOADERS))("%s has every word, five parts per kind, and reads whole", async (code) => {
    const pack = await STEPS_PACK_LOADERS[code]!();
    for (const [key, text] of Object.entries(en)) {
      const other = pack[key as keyof typeof en]!;
      expect(other, key).toBeTruthy();
      if (key.startsWith("steps.kind.")) expect(other.split("|"), key).toHaveLength(text.split("|").length);
      expect(other, key).not.toMatch(/—/);
    }
    const local = stepsCopy(pack);
    for (const name of ["Read", "Bash", "Grep", "Edit", "nothing-known"]) for (const n of [1, 3]) expect(plain(stepWords(local, stepOf(row(name)), "done", n)), name).not.toMatch(/[{}|]|undefined| {2}/);
  });
  it("starts a sentence in any script", () => { expect(capital("élan")).toBe("Élan"); expect(capital("読む")).toBe("読む"); expect(capital("")).toBe(""); });
});

describe("the failure count after a corrected tool call", () => {
  const timer = "phone_timer_set";
  const refused = () => row(timer, { ok: false, step: { ended: "failed", invalidArgs: true } });
  const success = (name = timer) => row(name, { step: { ended: "done" } });
  const render = (messages: Message[]) => renderToStaticMarkup(createElement(StepsLine, {
    item: { kind: "steps", id: "run", at: 1, turnId: "T", messages, complete: true },
    threadId: "chat", botName: "Coin", live: false, waiting: false, toolCalls: true,
  }));

  it("a corrected refusal stays in the details without a failed count", () => {
    const html = render([refused(), success()]);
    expect(html).not.toContain("1 failed");
    expect(html).toContain('data-status="notRun"');
    expect(html).toContain('data-status="done"');
  });

  it("a refusal still counts without a later success of the same tool in the same turn", () => {
    for (const messages of [[refused(), success("phone_alarm_set")], [success(), refused()],
      [refused(), { ...success(), turnId: "another" }], [refused(), row(timer, { ok: undefined })]]) {
      expect(render(messages)).toContain("1 failed");
    }
  });

  it("a real failure and an unknown result still count after success", () => {
    const real = row(timer, { ok: false, step: { ended: "failed" }, summary: "invalid_args" });
    const unknown = row(timer, { ok: false });
    expect(render([real, success()])).toContain("1 failed");
    expect(summarise(copy, [refused(), real, unknown, success()], done)).toMatchObject({ failed: 1, didntWork: 1, total: 4 });
  });
});
