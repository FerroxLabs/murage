// The parts of the backup proof that must hold on every system, without a backup.
import { linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { removeTempDirSync } from "./cleanup.ts";
import { observeSwitch } from "./backup-proof.mjs";
import { differences, ownerData } from "./backup-proof-data.mjs";
import { unexplained } from "./backup-proof-rules.mjs";
import { mustRestore, nightly, RELEASES, rows, steps } from "./backup-proof-plan.mjs";
import { counts, ownerLine } from "./backup-proof-report.mjs";

const cases = [["same", "clean", "whole"], ["same", "kill", "open"], ["empty", "clean", "whole"]];
const good = [{ row: "same", fault: "clean", step: "whole", outcome: "restored", gaps: [] }, { row: "same", fault: "kill", step: "open", outcome: "refused" }, { row: "empty", fault: "clean", step: "whole", outcome: "restored" }];

it("counts a restore, a refusal and a missing row separately, and calls only a restore proven", () => {
  expect(counts(cases, good)).toMatchObject({ restored: 2, refused: 1, notReached: 0, failed: 0 });
  expect(ownerLine(cases, good)).toEqual({ proven: true, line: "Backups work: 2 restored and compared, 1 refused, original whole, 0 not reached." });
  // a copy without a busy file is said, never counted as a proven restore
  const partly = [{ ...good[0], outcome: "restored without a file" }, ...good.slice(1)];
  expect(ownerLine(cases, partly).line).toBe("Backups work: 1 restored and compared, 1 refused, original whole, 0 not reached, 1 restored without a file that was in use, as the backup says.");
  // planned but never ended: a crash or the time limit
  const cut = [...good.slice(0, 2), { row: "empty", fault: "clean", step: "whole", outcome: "planned" }];
  expect(ownerLine(cases, cut)).toMatchObject({ proven: false, line: expect.stringContaining("1 restored and compared, 1 refused, original whole, 1 not reached") });
  expect(ownerLine(cases, cut).line, "never without a reason").toContain("ended before every row was done");
  expect(ownerLine(cases.slice(1, 2), good.slice(1, 2)).proven, "refusals alone prove no restore").toBe(false);
});

it("is not proven when files changed outside, a known gap is open, the time ran out or a clean restore was refused", () => {
  expect(ownerLine(cases, good, { outside: ["new x"] }).line).toContain("1 file changed outside the test folder");
  expect(ownerLine(cases, good, { failure: "NOT REACHED: no sources.\nmore words" }).line, "always one line").toMatch(/no sources\.$/);
  expect(ownerLine(cases, good, { stopped: "stopped after 30 minutes" }).proven).toBe(false);
  expect(ownerLine(cases, [{ ...good[0], gaps: ["ROW-1"] }, ...good.slice(1)]).line).toContain("ROW-1");
  expect(ownerLine(cases, [{ ...good[0], outcome: "refused", red: true }, ...good.slice(1)]).line).toContain("1 refused that should have been restored");
});

it("runs every trigger and every release in both directions each night, on every system", () => {
  for (const platform of ["win32", "darwin", "linux"]) {
    const list = nightly(platform), clean = list.filter(([, fault]) => fault === "clean").map(([row]) => row);
    expect(clean).toEqual(rows);
    expect(clean).toEqual(expect.arrayContaining(RELEASES.flatMap(version => [version, "to" + version])));
    for (const [row, , step] of list) if (step !== "whole") expect(steps(row)).toContain(step);
    for (const cut of ["original-renamed", "candidate-renamed"]) expect(list).toContainEqual(["same", "power", cut]);
    for (const row of clean) expect(mustRestore(row, "clean", "whole")).toBe(true);
    expect(new Set(list.map(String)).size).toBe(list.length);
  }
});

it("sees both folder moves before the journal records them, also when the app spells the path differently", () => {
  const root = mkdtempSync(join(tmpdir(), "murage-proof-kit-"));
  try {
    const real = join(root, "real"), spelled = join(root, "spelled");
    mkdirSync(join(real, "data"), { recursive: true });
    mkdirSync(join(real, "candidate"));
    symlinkSync(real, spelled, "junction");
    const seen: string[] = [], refused: string[] = [], stop = observeSwitch(join(spelled, "data"), (name: string) => seen.push(name), refused);
    try {
      const canonical = realpathSync(real), journal = join(canonical, "x.restore.json");
      const save = (phase: string) => { writeFileSync(journal + ".new", JSON.stringify({ phase })); renameSync(journal + ".new", journal); };
      writeFileSync(journal + ".pending", "{}"); linkSync(journal + ".pending", journal);
      renameSync(join(canonical, "data"), join(canonical, "previous")); save("original-moved");
      renameSync(join(canonical, "candidate"), join(canonical, "data")); save("candidate-installed");
      renameSync(journal, join(canonical, "x.receipt.json"));
      expect(() => renameSync(join(canonical, "gone"), join(canonical, "other"))).toThrow();
    } finally { stop(); }
    expect(["open", ...seen]).toEqual(steps("same"));
    expect(refused).toEqual(["ENOENT gone -> other"]);
  } finally { removeTempDirSync(root); }
});

it("names a lost row, a changed file, a lost bot field and an added workspace file, and explains none of them", () => {
  const root = mkdtempSync(join(tmpdir(), "murage-proof-kit-"));
  try {
    mkdirSync(join(root, "workspaces"));
    const write = (bots: unknown, note: string) => { writeFileSync(join(root, "bots.json"), JSON.stringify(bots)); writeFileSync(join(root, "workspaces", "note.md"), note); };
    const db = new DatabaseSync(join(root, "messages.db"));
    db.exec("CREATE TABLE memory_scope_bindings(id TEXT PRIMARY KEY, scope_id TEXT); INSERT INTO memory_scope_bindings VALUES('binding','scope'); CREATE TABLE messages(id TEXT); INSERT INTO messages VALUES('one'),('two')");
    write([{ id: "bot", name: "Desk", notifications: true }], "first");
    const before = ownerData(root);
    db.exec("DELETE FROM memory_scope_bindings; DELETE FROM messages WHERE id='one'");
    write([{ id: "bot", name: "Desk" }], "other"); writeFileSync(join(root, "workspaces", "extra.md"), "");
    const after = ownerData(root); db.close();
    for (const phase of ["restored", "restored and opened", "refused", "refused and opened"]) {
      const left = unexplained(differences(before, after), before, after, phase).join("\n");
      for (const line of ['lost messages.db > memory_scope_bindings > ["binding"]', "lost messages.db > messages > [1]", "lost bots.json > bot > notifications", "changed workspaces/note.md", "added workspaces/extra.md"]) expect(left).toContain(line);
    }
    // A rule about a permission or a key holds only for the value it speaks of.
    const only = (line: string, was: object, is: object, phase = "restored") => unexplained([line], was as never, is as never, phase);
    for (const [value, left] of [[false, 0], [true, 1]] as const) {
      expect(only("added bots.json > bot > autoApprove", {}, { "bots.json": { bot: { autoApprove: value } } })).toHaveLength(left);
      expect(only("added bots.json > bot > hostComputerConsent", {}, { "bots.json": { bot: { hostComputerConsent: value } } }, "restored and opened")).toHaveLength(left);
    }
    for (const [config, left] of [[{ apiKey: "x" }, 0], [{ apiKey: "x", profile: "sales" }, 1]] as const)
      expect(only("lost config.json > instances > desk > config", { "config.json": { instances: { desk: { config } } } }, {})).toHaveLength(left);
    for (const line of ['lost messages.db > inbox_item_state > ["owner-choice"]', "lost folder-trust.json", "lost messages.db > memory_deny_object > [1]"]) expect(only(line, {}, {}, "refused and opened")).toEqual([line]);
    const blocked = (forgot: string) => ({ "messages.db": { memory_deny_object: { '["record","kept",0,1]': { kind: "record", id: "kept" } }, memory_tombstones: { one: { target_type: "record", target_id: forgot } } } });
    for (const [forgot, left] of [["kept", 0], ["other", 1]] as const) expect(only('added messages.db > memory_deny_object > ["record","kept",0,1]', {}, blocked(forgot))).toHaveLength(left);
    // A known fault is collected, never quietly explained.
    const gaps = new Set<string>();
    expect(unexplained(["lost config.json > settingsDefaultMode"], { "config.json": { settingsDefaultMode: "simple" } }, {}, "restored", gaps)).toEqual([]);
    expect([...gaps]).toEqual(["RESTOREMODE-1029"]);
    expect(unexplained(["lost config.json > settingsDefaultMode"], { "config.json": { settingsDefaultMode: "simple" } }, {}, "refused")).toHaveLength(1);
  } finally { removeTempDirSync(root); }
});
