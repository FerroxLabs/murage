// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// At Auto a script the bot wrote itself is read before it runs. Mac path spelling can identify that file, but a pending link cannot
// supply the bytes of a different file. Each row goes through the whole auto-approve verdict. Nothing here is run.
import fs, { mkdirSync, mkdtempSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { autoVerdict } from "./auto-approve.ts";
import { noLimitsProtectedWrite } from "./no-limits-protected.ts";
import { newContext, walkScript, type Visitor } from "./shell/walk.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";

const LEVELS = { Auto: { autoApprove: true }, "Full access": { autoApprove: true, fullAccess: true }, "No limits": { autoApprove: true, fullAccess: true, noLimits: true, permissionExplicit: true } };
type Level = keyof typeof LEVELS;
const VISITOR = { command: () => null, redirect: () => null } as unknown as Visitor<never>;
const top = mkdtempSync(join(process.platform === "win32" ? tmpdir() : "/tmp", "Murage-Capitals-"));
const real = realpathSync.native(top);
afterAll(() => removeTempDirSync(top));

function verdict(cmd: string, cwd: string, edited: string[], level: Level = "Auto") {
  const sessionEdits = new Set(edited);
  const out = autoVerdict({ id: "owned", ...LEVELS[level] } as never, "Bash", cmd, {
    ownerStarted: true, fullAccessOrigin: "owner", stopLine: null, outsideRead: null, commandText: cmd, commandCwd: cwd, workFolder: cwd,
    promptFacts: { cwd, home: homedir() }, readOnlyHooks: { cwd, sessionEdits }, unseen: { sessionEdits },
  } as never) as { approve: unknown; rule?: string };
  return out.approve ? "runs" : out.rule;
}
const script = (name: string, text: string) => { const dir = join(real, "Shop"); mkdirSync(dir, { recursive: true }); const file = join(dir, name); writeFileSync(file, text); return { dir, file }; };

it.skipIf(process.platform === "win32")("a script the bot wrote runs without a card in a folder with capitals", () => {
  const { dir, file } = script("Job.sh", "echo hi\n");
  expect(verdict("bash ./Job.sh", dir, [file])).toBe("runs");
  const py = script("Job.py", "print('hi')\n");
  expect(verdict("python3 Job.py", py.dir, [py.file])).toBe("runs");
});
it.skipIf(process.platform === "win32")("its bytes are what is judged: one that deletes the home folder asks by that name", () => {
  const { dir, file } = script("Clean.sh", "rm -rf ~\n");
  expect(verdict("bash ./Clean.sh", dir, [file])).toBe("delete-home");
});
it.skipIf(process.platform === "win32")("an unwritten script asks, and case aliases use the same script contents", () => {
  const { dir, file } = script("Other.sh", "echo hi\n");
  expect(verdict("bash ./Other.sh", dir, [])).toBe("unreadable");
  const otherCase = join(dir, "other.sh");
  const identity = (path: string) => {
    const { dev, ino } = fs.statSync(path, { bigint: true });
    return { dev, ino };
  };
  if (!fs.existsSync(otherCase)) {
    expect(verdict("bash ./Other.sh", dir, [otherCase])).toBe("unreadable");
    const expected = process.platform === "darwin" ? "unreadable" : "runs";
    expect(verdict("bash ./Other.sh", dir, [file, otherCase])).toBe(expected);
    writeFileSync(otherCase, "echo another fixture\n", { flag: "wx" });
    expect(identity(otherCase)).not.toEqual(identity(file));
    expect(verdict("bash ./Other.sh", dir, [file, otherCase])).toBe(expected);
    return;
  }
  expect(identity(otherCase)).toEqual(identity(file));
  expect(verdict("bash ./Other.sh", dir, [otherCase])).toBe("runs");
  expect(verdict("bash ./Other.sh", dir, [file, otherCase])).toBe("runs");

  writeFileSync(file, "rm -rf ~\n");
  for (const command of ["bash ./Other.sh", "bash ./other.sh"]) {
    for (const edits of [[file], [otherCase], [file, otherCase]]) {
      expect(verdict(command, dir, edits), command).toBe("delete-home");
    }
  }
});
/** Runs `run` under Windows path rules. */
function onWindows<T>(run: () => T): T {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try { return run(); } finally { Object.defineProperty(process, "platform", platform); }
}
/** Runs `run` as on a Mac: on Linux the platform name is changed and the test folder's disk answers to any capitals with its own spelling. */
function onMac<T>(run: () => T): T {
  if (process.platform === "darwin" || process.platform === "win32") return run();
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const { lstatSync, statSync, openSync } = fs, native = realpathSync.native;
  const spelled = (path: unknown) => {
    if (typeof path !== "string" || !`${path.toLowerCase()}/`.startsWith(`${real.toLowerCase()}/`)) return path;
    let at = real;
    for (const part of path.slice(real.length).split("/").filter(Boolean)) {
      let names: string[] = [];
      try { names = readdirSync(at); } catch { /* absent, or a file */ }
      at = join(at, names.includes(part) ? part : names.find(name => name.toLowerCase() === part.toLowerCase()) ?? part);
    }
    return at;
  };
  const spelling = (call: unknown) => (path: unknown, ...rest: unknown[]) => (call as (...args: unknown[]) => unknown)(spelled(path), ...rest);
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  Object.assign(fs, { lstatSync: spelling(lstatSync), statSync: spelling(statSync), openSync: spelling(openSync) });
  realpathSync.native = spelling(native) as typeof native;
  syncBuiltinESMExports();
  try { return run(); } finally {
    Object.assign(fs, { lstatSync, statSync, openSync });
    realpathSync.native = native;
    syncBuiltinESMExports();
    Object.defineProperty(process, "platform", platform);
  }
}
it.skipIf(process.platform === "win32")("a Mac: a script in a folder with capitals asks when the same command puts a link in its place", () => {
  const { dir, file } = script("Linked.sh", "echo original\n");
  script("target.sh", "echo target\n");
  script("Aside.sh", "echo aside\n");
  onMac(() => {
    for (const run of ["bash Linked.sh", "source Linked.sh", ". ./Linked.sh"]) {
      expect(verdict(run, dir, [file]), run).toBe("runs");
      expect(verdict(`ln -sf target.sh Aside.sh && ${run}`, dir, [file]), run).toBe("runs");
      expect(verdict(`ln -sf target.sh Linked.sh && ${run}`, dir, [file]), run).toBe("unreadable");
      expect(verdict(`ln -sf target.sh linked.sh && ${run}`, dir, [file]), run).toBe("unreadable");
    }
  });
});
it.skipIf(process.platform === "win32")("a Mac: a link made earlier in the text never clears the question about the name it takes, as ln may have failed there", () => {
  const { dir, file } = script("good.sh", "echo hi\n");
  const py = script("good.py", "print('hi')\n");
  script("New.sh", "echo not read\n");
  script("New.py", "print('not read')\n");
  const edited = [file, py.file];
  onMac(() => {
    for (const run of ["source New.sh", ". ./New.sh", "bash New.sh", "sh ./New.sh", "bash < New.sh", "cat New.sh | bash", "bash new.sh", `bash ${dir}/New.sh`, "env bash New.sh", "cp New.sh Two.sh; bash Two.sh"]) {
      for (const link of ["ln -s good.sh New.sh", "ln -sf good.sh New.sh", `ln -s ${file} ${dir}/New.sh`, "ln -s good.sh A.sh; ln -s A.sh New.sh", "ln -s good.sh A.sh; mv A.sh New.sh"])
        expect.soft(verdict(`${link}; ${run}`, dir, edited), `${link}; ${run}`).toBe("unreadable");
      // what the text itself wrote there is known, whichever name it is run by
      expect.soft(verdict(`printf 'echo hi' > good.sh; ln -s good.sh New.sh; ${run}`, dir, edited), `written; ${run}`).toBe("runs");
    }
    expect.soft(verdict("ln -s good.py New.py; python3 New.py", dir, edited)).toBe("unreadable");
    // a program started by its path asks only for what its bytes do, with or without a link
    expect.soft(verdict("ln -s good.sh New.sh; ./New.sh", dir, edited)).toBe("runs");
    for (const run of ["bash good.sh", "ln -s notes.txt Notes; bash good.sh"]) expect.soft(verdict(run, dir, edited), run).toBe("runs");
  });
});
it.skipIf(process.platform === "win32").each(Object.keys(LEVELS) as Level[])("a Mac, %s: a link over an existing script never takes away the card for what the linked script, or the rest of the command, does", level => {
  const { dir, file } = script("good.sh", "echo hi\n");
  const wipe = script("wipe.sh", "echo start\nrm -rf ~\n");
  script("New.sh", "echo not read\n");
  script("Two.sh", "echo not read\n");
  const edited = [file, wipe.file], asked = level === "Auto" ? "unreadable" : "runs";
  onMac(() => {
    for (const run of ["bash New.sh", "sh ./New.sh", "bash < New.sh", "cat New.sh | bash", "env bash New.sh", "cat New.sh > Copy.sh; bash Copy.sh", "cat < New.sh > Copy.sh; bash Copy.sh"]) {
      // a linked script that does no harm asks at Auto; Full access and No limits run it
      expect.soft(verdict(`ln -sf good.sh New.sh && ${run}`, dir, edited, level), run).toBe(asked);
      expect.soft(verdict(`ln -sf good.sh New.sh; ${run}; rm -rf ~`, dir, edited, level), `${run}, then a delete`).toBe("delete-home");
      if (level === "No limits") continue; // No limits has its own wipe check, which reads no links
      expect.soft(verdict(`ln -sf wipe.sh New.sh && ${run}`, dir, edited, level), run).toBe("delete-home");
      expect.soft(verdict(`ln -sf good.sh New.sh; ${run}; ln -sf wipe.sh Two.sh; bash Two.sh`, dir, edited, level), `${run}, then a linked delete`).toBe("delete-home");
      if (level === "Auto") expect.soft(verdict(`ln -sf good.sh New.sh; ${run}; rm -rf /etc/x`, dir, edited, level), `${run}, then a system folder`).toBe("protected-path");
    }
    // the copy was made while the name still led to the delete
    if (level !== "No limits") expect.soft(verdict("ln -sf wipe.sh New.sh; cat New.sh > Copy.sh; ln -sf good.sh New.sh; bash Copy.sh", dir, edited, level), "copied before the next link").toBe("delete-home");
    // a copy or a renamed file is no link
    for (const run of ["cp good.sh Two.sh", "mv good.sh Two.sh"]) expect.soft(verdict(`bash good.sh; ${run}; bash Two.sh`, dir, edited, level), run).toBe("runs");
  });
});
it.skipIf(process.platform === "win32")("a Mac: running the bot's own script first does not clear the question about a name linked to it", () => {
  const { dir, file } = script("good.sh", "echo hi\n");
  script("New.sh", "echo not read\n");
  onMac(() => {
    for (const run of ["bash good.sh; ln -s good.sh New.sh; bash New.sh", "ln -s good.sh New.sh; ./good.sh; bash New.sh", "bash good.sh; ln good.sh New.sh; bash New.sh", "ln good.sh New.sh; ./good.sh; bash New.sh"])
      expect.soft(verdict(run, dir, [file]), run).toBe("unreadable");
  });
});
it.skipIf(process.platform === "win32")("a Mac: in a folder without capitals only the name spelled with capitals asks, as before", () => {
  const low = join(realpathSync.native("/tmp"), `murage-lower-${process.pid}`);
  mkdirSync(low);
  try {
    const file = join(low, "good.sh");
    writeFileSync(file, "echo hi\n");
    onMac(() => {
      for (const link of ["ln -s good.sh New.sh", "ln -s good.sh A.sh; ln -s A.sh New.sh"]) expect.soft(verdict(`${link}; source New.sh`, low, [file]), link).toBe("unreadable");
      for (const run of ["source new.sh", "bash new.sh", "bash good.sh"]) expect.soft(verdict(`ln -s good.sh new.sh; ${run}`, low, [file]), run).toBe("runs");
    });
  } finally { removeTempDirSync(low); }
});
it("Windows and drive letters: links made earlier in the text are looked up by the path as written, as in 1.0.26", () => {
  const { dir } = script("Child.sh", "echo fixture\n");
  const named = (cwd: string) => walkScript("ln -s target.txt Alias && cat Alias", newContext(cwd), {
    ...VISITOR,
    command: command => command.name === "cat" ? command.operands[0]?.[0] ?? null : null,
  });
  expect.soft(() => onWindows(() => walkScript("ln -s . Alias && sort -o Alias/Child.sh Child.sh", newContext(dir), VISITOR))).not.toThrow();
  expect.soft(onWindows(() => named(dir))).toMatchObject({ kind: "literal", text: "Alias" });
  if (process.platform !== "darwin") expect.soft(named("C:/Work")).toMatchObject({ kind: "literal", text: "Alias" });
});
it.skipIf(process.platform === "win32")("a Mac: in a folder without capitals a link made earlier in the text is seen by the writes and reads after it, as in 1.0.26", () => {
  const low = join(realpathSync.native("/tmp"), `murage-links-${process.pid}`);
  mkdirSync(low);
  try {
    writeFileSync(join(low, "child.sh"), "echo fixture\n");
    writeFileSync(join(low, "target.txt"), "fixture\n");
    expect.soft(() => onMac(() => walkScript("ln -s . alias && sort -o alias/child.sh child.sh", newContext(low), VISITOR))).toThrow("value-path");
    const operand = onMac(() => walkScript("ln -s target.txt alias && cat alias", newContext(low), {
      ...VISITOR,
      command: command => command.name === "cat" ? command.operands[0]?.[0] ?? null : null,
    }));
    expect.soft(operand).toMatchObject({ kind: "literal", text: `${low}/target.txt` });
    const write = (text: string) => onMac(() => noLimitsProtectedWrite(text, { commandCwd: low, workFolder: low, promptFacts: { cwd: low, home: homedir() } } as never, undefined, true)?.rule ?? null);
    expect.soft(write("ln -s target.txt alias && touch alias")).toBe(null);
    expect.soft(write("ln -s .git alias && touch alias/config")).toBe("protected-path");
    // the link's own folder decides what its relative target names
    for (const folder of [".git", "deep", "sub"]) mkdirSync(join(low, folder));
    symlinkSync("../.git", join(low, "deep", "gate"));
    expect.soft(write("ln -s ../deep/gate sub/alias && touch sub/alias/config")).toBe("protected-path");
  } finally { removeTempDirSync(low); }
});
