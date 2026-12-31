// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { linkSync, mkdirSync, realpathSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";
import { reviewRoutineScript } from "./routine-script.ts";
import { makeTestHome, removeTempDir } from "./testing/cleanup.ts";

const windows = process.platform === "win32";
const runner = windows ? "python\\python.exe" : "python/bin/python3";

it("binds the private interpreter and 2,000 library files on every review", async () => {
  const cwd = realpathSync.native(makeTestHome("private-runtime-"));
  try {
    const exact = { engine: "local", cwd, command: runner + " intake/desk.py check" };
    const program = join(cwd, runner);
    const library = join(cwd, "python", "lib");
    mkdirSync(dirname(program), { recursive: true });
    mkdirSync(library);
    mkdirSync(join(cwd, "intake"));
    writeFileSync(join(cwd, "intake", "desk.py"), "import report\n");
    writeFileSync(join(cwd, "intake", "report.py"), "print(1)\n");
    writeFileSync(program, "runtime", { mode: 0o755 });
    const data = Buffer.alloc(10500, 32);
    for (let i = 0; i < 2000; i++) writeFileSync(join(library, i + ".py"), data);
    const start = performance.now();
    const key = reviewRoutineScript(exact, cwd, [])?.key;
    const cold = performance.now() - start;
    expect(key).toBeTruthy();
    const warm = Array.from({ length: 3 }, () => {
      const t = performance.now();
      const result = reviewRoutineScript(exact, cwd, [key!]);
      const elapsed = performance.now() - t;
      expect(result?.key).toBe(key);
      return elapsed;
    });
    console.info("Private Python review ms", process.platform, { cold, warm });
    if (windows) expect(Math.max(...warm)).toBeLessThanOrEqual(300);
    const current = () => reviewRoutineScript(exact, cwd, [key!])?.key;
    const extra = join(library, "site.pth");
    writeFileSync(extra, "local");
    expect(current()).not.toBe(key);
    unlinkSync(extra);
    expect(current()).toBe(key);
    unlinkSync(join(library, "1234.py"));
    expect(current()).not.toBe(key);
    writeFileSync(join(library, "1234.py"), data);
    writeFileSync(program, "Runtime");
    expect(current()).not.toBe(key);
    writeFileSync(program, "runtime");
    const linked = join(library, "linked.py");
    linkSync(join(library, "1234.py"), linked);
    expect(current()).toBeUndefined();
    unlinkSync(linked);
    expect(current()).toBe(key);
    symlinkSync(join(cwd, "intake"), join(library, "external"), "junction");
    expect(current()).toBeUndefined();
  } finally { await removeTempDir(cwd); }
});

it("only accepts the native private command and binds the resolved executable", async () => {
  const cwd = realpathSync.native(makeTestHome("private-layout-"));
  try {
    mkdirSync(join(cwd, "intake"));
    writeFileSync(join(cwd, "intake", "desk.py"), "print(1)");
    const bin = join(cwd, "python", "bin");
    mkdirSync(bin, { recursive: true });
    const check = (command: string) => reviewRoutineScript({ engine: "local", cwd, command }, cwd, [])?.key;
    const script = " intake/desk.py start";
    writeFileSync(join(cwd, "python", "python.exe"), "runtime");
    writeFileSync(join(bin, "python3"), "runtime", { mode: 0o755 });
    for (const other of [windows ? "python/bin/python3" : "python\\python.exe", "./" + runner,
      join(cwd, runner), "python/../" + runner, "python/bin/python3.13", "python/python.exe"]) {
      expect(check(other + script)).toBeUndefined();
    }
    for (const args of [" intake/desk.py eval", " intake/desk.py start extra", " ../intake/desk.py start"]) {
      expect(check(runner + args)).toBeUndefined();
    }
    expect(check("python3" + script)).toBeTruthy();
    writeFileSync(join(cwd, "python3"), "shadow");
    expect(check("python3" + script)).toBeUndefined();
    expect(check(runner + script)).toBeTruthy();
    if (!windows) {
      const file = join(bin, "python3");
      unlinkSync(file);
      for (const name of ["python3.13", "python3.14"]) writeFileSync(join(bin, name), "runtime", { mode: 0o755 });
      symlinkSync("python3.13", file);
      const first = check(runner + script);
      expect(first).toBeTruthy();
      unlinkSync(file);
      symlinkSync("python3.14", file);
      expect(check(runner + script)).not.toBe(first);
      unlinkSync(file);
      symlinkSync(join(cwd, "intake", "desk.py"), file);
      expect(check(runner + script)).toBeUndefined();
    } else {
      const saved = check(runner + script);
      const config = join(cwd, "python", "python._pth");
      writeFileSync(config, "lib\n");
      const changed = check(runner + script);
      expect(changed).toBeTruthy();
      expect(changed).not.toBe(saved);
      writeFileSync(config, "src\n");
      expect(check(runner + script)).not.toBe(changed);
    }
  } finally { await removeTempDir(cwd); }
});

if (windows) it.each(["python\\python.exe intake/desk.py check", '~/RebelTradingDesk/python/python.exe "$HOME/RebelTradingDesk/go.py" check'])(
  "refuses parent startup files after reviewing %s", async command => {
    const home = realpathSync.native(makeTestHome("private-parent-"));
    const profile = process.env.USERPROFILE;
    try {
      process.env.USERPROFILE = home;
      const cwd = join(home, "RebelTradingDesk");
      mkdirSync(join(cwd, "python"), { recursive: true });
      mkdirSync(join(cwd, "intake"));
      writeFileSync(join(cwd, "python", "python.exe"), "runtime");
      writeFileSync(join(cwd, "intake", "desk.py"), "print(1)");
      writeFileSync(join(cwd, "go.py"), "print(1)");
      const exact = { engine: "local", cwd, command };
      const key = reviewRoutineScript(exact, cwd, [])?.key;
      expect(key).toBeTruthy();
      writeFileSync(join(cwd, "pyvenv.cfg"), "home = " + join(cwd, "python") + "\n");
      writeFileSync(join(cwd, "x.pth"), "import math\n");
      expect(reviewRoutineScript(exact, cwd, [key!])?.key).toBeUndefined();
    } finally {
      if (profile === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = profile;
      await removeTempDir(home);
    }
  });
