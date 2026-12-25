// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A script stand-in started by its path behaves the same on every OS (windows-script-programs.mjs is what makes it start on Windows).
import { execFile, spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it } from "vitest";
import { removeTempDirSync } from "./cleanup.ts";
await import("./windows-script-programs.mjs" as string);

const root = mkdtempSync(join(tmpdir(), "script programs-"));
afterAll(() => removeTempDirSync(root));
const program = (name: string, text: string) => { const file = join(root, name); writeFileSync(file, text, { mode: 0o755 }); return file; };

function run(file: string, args: string[], input?: string): Promise<{ code: number | null; out: string }> {
  return new Promise((resolve, reject) => {
    // No pipe for a script that reads nothing: it can end before a write to it, which is an EPIPE.
    const child = spawn(file, args, { stdio: [input === undefined ? "ignore" : "pipe", "pipe", "inherit"], windowsHide: true });
    let out = "";
    child.stdout!.on("data", (bytes) => { out += bytes; });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, out }));
    child.stdin?.end(input);
  });
}

it("a node script started by its path gets its arguments and input, and its exit code comes back", async () => {
  const file = program("fake-engine", `#!${process.execPath}\nlet text = "";\nprocess.stdin.on("data", bytes => { text += bytes; }).on("end", () => { console.log(JSON.stringify([process.argv.slice(2), text])); process.exitCode = 7; });\n`);
  const result = await run(file, ["--version", "two words", 'a "quote"'], "from the app");
  expect({ code: result.code, said: JSON.parse(result.out) }).toEqual({ code: 7, said: [["--version", "two words", 'a "quote"'], "from the app"] });
});

it("a shell script started by its path does the same", async () => {
  const file = program("fake-shell", '#!/bin/sh\necho "$1|$2"\nexit 5\n');
  expect(await run(file, ["--version", "two words"])).toEqual({ code: 5, out: "--version|two words\n" });
});

it("execFile starts it too, a real program is started as it is, and a file that is not a program is still refused", async () => {
  const say = (file: string, args: string[]) => new Promise<string>((resolve) => { execFile(file, args, { windowsHide: true }, (error, out) => resolve(error && !out ? String((error as NodeJS.ErrnoException).code) : out.trim())); });
  expect(await say(program("fake-version", `#!${process.execPath}\nconsole.log("agent-browser 1");\n`), ["--version"])).toBe("agent-browser 1");
  expect(await say(process.execPath, ["-p", "6 * 7"])).toBe("42");
  expect(await say(join(root, "not-there"), [])).toBe("ENOENT");
});
