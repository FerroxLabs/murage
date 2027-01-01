// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { chmodSync, cpSync, linkSync, mkdirSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { reviewRoutineScript } from "./routine-script.ts";
import { makeTestHome, removeTempDir } from "./testing/cleanup.ts";

// A privileged Windows test account can list a folder even with a deny ACL.
const unreadable = vi.hoisted(() => { vi.resetModules(); return { folder: "" }; });
vi.mock("node:fs", async importOriginal => {
  const fs = await importOriginal<typeof import("node:fs")>();
  return { ...fs, readdirSync(...args: Parameters<typeof fs.readdirSync>) {
    if (unreadable.folder && args[0] === unreadable.folder) throw Object.assign(new Error("Cannot list folder"), { code: "EPERM" });
    return fs.readdirSync(...args);
  } };
});

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await removeTempDir(root); });
function project(files: Record<string, string>) {
  const cwd = realpathSync.native(makeTestHome("murage-script-"));
  roots.push(cwd);
  const put = (file: string, text: string) => { mkdirSync(dirname(join(cwd, file)), { recursive: true }); writeFileSync(join(cwd, file), text); };
  for (const [file, text] of Object.entries(files)) put(file, text);
  const review = (grants: string[] = []) => reviewRoutineScript({ engine: "codex", cwd, command: "python3 intake/desk.py start" }, cwd, grants);
  return { cwd, put, review };
}

it.each([
  ["a changed imported file", "import helper", "intake/helper.py"],
  ["a changed file of an imported package", "from lib import x", "intake/lib/x.py"],
  ["a file two imports away", "import helper", "intake/deep/part.py"],
  ["a new file named like a library", "import csv", "intake/re.py"],
  ["a new package named like a library", "import csv", "intake/json/__init__.py"],
])("%s needs a new review", (_name, source, file) => {
  const { put, review } = project({ "intake/desk.py": source, "intake/helper.py": "from deep import part", "intake/lib/__init__.py": "", "intake/lib/x.py": "a = 1", "intake/deep/__init__.py": "", "intake/deep/part.py": "a = 1" });
  const saved = review()!.key!;
  expect(review([saved])!.key).toBe(saved);
  put(file, "a = 2");
  expect(review([saved])).toMatchObject({ reason: "scriptChanged" });
  expect(review([saved])!.key).not.toBe(saved);
});

it("the routine's data, other folders and Python's own cache leave the saved command alone", () => {
  const { put, review } = project({ "intake/desk.py": "import json, os\nfrom os import path" });
  const saved = review()!.key!;
  for (const file of ["inbox/mail-list.json", "journal/2026-01/a.md", "run-state.json", "tools/other.py", "intake/unused/x.py", "intake/__pycache__/helper.cpython-312.pyc"]) {
    put(file, "x");
    expect(review()!.key, file).toBe(saved);
  }
});

it.each(["import importlib", "import sys\nsys.path.insert(0, '..')", "from sys import (argv,\n path)", "exec(open('x').read())", "import subprocess", "from os import system", "# coding: utf-7"])(
  "a script that can load files from elsewhere is asked for each time (%s)", source => {
    const { review } = project({ "intake/desk.py": source });
    expect(review()).toMatchObject({ reason: "scriptMissing", onceKey: expect.any(String) });
    expect(review()!.key).toBeUndefined();
  });

it("a linked package cannot be saved", () => {
  const { cwd, put, review } = project({ "intake/desk.py": "import shared" });
  put("other/__init__.py", "a = 1");
  symlinkSync(join(cwd, "other"), join(cwd, "intake", "shared"), "junction");
  expect(review()!.key).toBeUndefined();
});

it.each([
  ["site.addsitedir", "import site\nsite.addsitedir('vendor')\nimport helper"],
  ["a loader reached through another library", "import shutil\nshutil.os.system('x')"],
  ["a private name of a library", "import random\nrandom._os.system('x')"],
  ["sys under another name", "import sys as s\ns.path.append('vendor')"],
  ["sys passed on", "import sys\nwhere = sys\nwhere.path.append('vendor')"],
  ["sys split over two lines", "import sys\nsys\\\n.path.append('vendor')"],
  ["everything from os", "from os import *\nsystem('x')"],
  ["one name among many from os", "from os import (path,\n  system as go)\ngo('x')"],
  ["exec under another name", "run = exec\nrun('import x')"],
  ["getattr", "import shutil\ngetattr(shutil, 'os')"],
  ["a computed getattr", "import shutil\ngetattr(shutil, 'o' + 's')"],
  ["Python's own tables", "print(__builtins__)"],
  ["a second import on one line", "import json; import vendored"],
  ["an import after a colon", "try: import vendored\nexcept ImportError: pass"],
  ["an import below a comment that ends in a backslash", "# note \\\nimport vendored"],
  ["a split import", "from vendored . api import json"],
  ["an installed package", "import requests"],
  ["saved objects", "import pickle"],
  ["a part of a library that loads by name", "import logging.config"],
])("a script that loads code by %s is asked for each time", (_name, source) => {
  const { review } = project({ "intake/desk.py": source, "vendor/helper.py": "a = 1" });
  const saved = review()!;
  expect(saved.key).toBeUndefined();
  expect(saved.onceKey).toEqual(expect.any(String));
});

it("an ordinary script can still be saved", () => {
  const { review } = project({ "intake/desk.py": [
    "from __future__ import annotations", "import argparse, json, os, sys", "import datetime as dt", "import urllib.request",
    "from decimal import Decimal, ROUND_FLOOR  # money", "from pathlib import Path", "from os.path import join as j", "from collections import (", "    Counter,", "    defaultdict,", ")",
    "try:", "    import fcntl", "except ImportError:", "    import msvcrt", "import helper", "from lib.x import a",
    "def años(st):", "    return getattr(st, \"st_file_attributes\", 0)", "PAT = re.compile('x')",
    "if __name__ == \"__main__\":", "    print(os.path.join(os.getcwd(), 'x'), os.environ.get('HOME'), file=sys.stderr)", "    sys.exit(0)",
  ].join("\n"), "intake/helper.py": "import csv", "intake/lib/__init__.py": "", "intake/lib/x.py": "a = 1" });
  expect(review()!.key).toEqual(expect.any(String));
});

// Python takes an installed package before a folder of the same name that has no __init__.py.
it.each([
  ["import requests", "api.py"],
  ["from requests.api import get", "api.py"],
  ["import requests", "data.json"],
  ["import requests", "__init__.txt"],
])("a plain folder does not vouch for a package of the same name (%s, %s)", (source, file) => {
  const { put, review } = project({ "intake/desk.py": source, ["intake/requests/" + file]: "a = 1" });
  const asked = review()!;
  expect(asked.key).toBeUndefined();
  expect(asked.onceKey).toEqual(expect.any(String));
  put("intake/requests/api.py", "a = 2");
  expect(review()!.onceKey).not.toBe(asked.onceKey);
  put("intake/requests/__init__.py", "");
  expect(review()!.key).toEqual(expect.any(String));
});

// Whether an answer can be saved must not change what Run once is bound to.
const many = Object.fromEntries(Array.from({ length: 300 }, (_, index) => ["intake/lib/part" + index + ".py", "a = 1"]));
const lib = { "intake/lib/__init__.py": "", "intake/lib/x.py": "a = 1", "intake/lib/inner/__init__.py": "", "intake/lib/inner/y.py": "a = 1" };
it.each<[string, Record<string, string>, string]>([
  ["a package next to a refused library", { "intake/desk.py": "import pickle\nfrom lib import x", ...lib }, "intake/lib/x.py"],
  ["a package next to an unknown library", { "intake/desk.py": "import requests\nfrom lib import x", ...lib }, "intake/lib/x.py"],
  ["a nested package", { "intake/desk.py": "import pickle\nfrom lib.inner import y", ...lib }, "intake/lib/inner/y.py"],
  ["a new file in a nested package", { "intake/desk.py": "import pickle\nfrom lib.inner import y", ...lib }, "intake/lib/inner/json.py"],
  ["a plain folder named by a helper", { "intake/desk.py": "import pickle, helper", "intake/helper.py": "from parts import x", "intake/parts/x.py": "a = 1" }, "intake/parts/x.py"],
  ["a code folder it names in the project folder", { "intake/desk.py": "import site\nsite.addsitedir('vendor')\nimport parts", "vendor/parts.py": "a = 1" }, "vendor/parts.py"],
  ["another script it starts", { "intake/desk.py": "import subprocess\nsubprocess.run(['python3', 'other.py'])", "other.py": "a = 1" }, "other.py"],
  ["a folder with a hyphen in its name", { "intake/desk.py": "import sys\nsys.path.append('intake/my-lib')\nimport parts", "intake/my-lib/parts.py": "a = 1" }, "intake/my-lib/parts.py"],
  ["the last of too many files", { "intake/desk.py": "from lib import z", ...lib, ...many, "intake/lib/z.py": "a = 1" }, "intake/lib/z.py"],
  ["any one of too many files", { "intake/desk.py": "from lib import z", ...lib, ...many }, "intake/lib/part150.py"],
  ["a file too big to read", { "intake/desk.py": "import big", "intake/big.py": "#".repeat(2 * 1024 * 1024 + 1) }, "intake/big.py"],
  ["a plain folder only a file too big to read can name", { "intake/desk.py": "import big", "intake/big.py": "#".repeat(2 * 1024 * 1024 + 1), "intake/parts/x.py": "a = 1" }, "intake/parts/x.py"],
  ["a script too big to read", { "intake/desk.py": "#".repeat(131073) }, "intake/desk.py"],
  ["a package beside a script too big to read", { "intake/desk.py": "#".repeat(131073), ...lib }, "intake/lib/x.py"],
  ["a script that is not there yet", { "intake/other.txt": "" }, "intake/desk.py"],
])("Run once is refused after a change to %s", async (_name, files, changed) => {
  const { put, review } = project(files);
  const asked = review()!;
  expect(asked.key).toBeUndefined();
  expect(asked.onceKey).toEqual(expect.any(String));
  put("inbox/mail-list.json", "x");
  expect(review()!.onceKey).toBe(asked.onceKey);
  // File times move in steps of a few milliseconds.
  await new Promise(resolve => setTimeout(resolve, 20));
  put(changed, (files[changed] ?? "").replace("1", "2").replace(/^#/, " ") || "a = 2");
  expect(review()!.onceKey).not.toBe(asked.onceKey);
});

it.each(["folder", "file"])("Run once follows a linked %s", async kind => {
  const { cwd, put, review } = project({ "intake/desk.py": "from lib import x", "shared/__init__.py": "", "shared/x.py": "a = 1" });
  if (kind === "folder") symlinkSync(join(cwd, "shared"), join(cwd, "intake", "lib"), "junction");
  else { mkdirSync(join(cwd, "intake", "lib")); put("intake/lib/__init__.py", ""); linkSync(join(cwd, "shared", "x.py"), join(cwd, "intake", "lib", "x.py")); }
  // A folder that leads back to itself ends there.
  symlinkSync(join(cwd, "shared"), join(cwd, "shared", "again"), "junction");
  const asked = review()!;
  expect(asked.key).toBeUndefined();
  expect(asked.onceKey).toEqual(expect.any(String));
  expect(review()!.onceKey).toBe(asked.onceKey);
  await new Promise(resolve => setTimeout(resolve, 20));
  put("shared/x.py", "a = 2");
  expect(review()!.onceKey).not.toBe(asked.onceKey);
});

it("a folder with too many files to list never matches an earlier Run once", () => {
  const { cwd, review } = project({ "intake/desk.py": "from lib import x", "intake/lib/__init__.py": "" });
  for (let index = 0; index <= 50_000; index++) writeFileSync(join(cwd, "intake", "lib", "d" + index), "");
  const asked = review()!;
  expect(asked).toMatchObject({ unlisted: true, onceKey: expect.any(String) });
  expect(asked.key).toBeUndefined();
  expect(review()!.onceKey).not.toBe(asked.onceKey);
});

it.each([
  ["is replaced by a link out of the project", "intake", "outside"],
  ["is replaced by a link inside the project", "intake", "inside"],
  ["is a link that now leads elsewhere", "link", "outside"],
] as const)("Run once is refused when the script's folder %s, with the same files in it", (_name, before, after) => {
  const { cwd, review } = project({ "intake/desk.py": "print(1)" });
  const outside = project({}).cwd, folder = join(cwd, "intake");
  if (before === "link") { renameSync(folder, join(outside, "first")); symlinkSync(join(outside, "first"), folder, "junction"); }
  const asked = review()!, shown = asked.key ?? asked.onceKey;
  expect(shown).toEqual(expect.any(String));
  expect(review()).toEqual(asked);
  const copy = join(after === "inside" ? cwd : outside, "copy");
  cpSync(folder, copy, { recursive: true, dereference: true });
  if (before === "link") unlinkSync(folder); else renameSync(folder, join(outside, "old"));
  symlinkSync(copy, folder, "junction");
  const now = review()!;
  expect(now.key).toBeUndefined();
  expect(now.onceKey).toEqual(expect.any(String));
  expect(now.onceKey).not.toBe(shown);
  expect(review()!.onceKey).toBe(now.onceKey);
});

it.each([
  ["the script's folder", { "intake/desk.py": "import json" }, "intake"],
  ["the project folder", { "intake/desk.py": "import site\nsite.addsitedir('vendor')", "vendor/parts.py": "a = 1" }, "."],
])("%s can't be listed, so no answer is saved and Run once is refused after that changes", async (_name, files, name) => {
  const { cwd, put, review } = project(files as Record<string, string>);
  const listed = review()!, folder = join(cwd, name);
  const list = (allow: boolean) => {
    if (process.platform === "win32") unreadable.folder = allow ? "" : folder;
    else chmodSync(folder, allow ? 0o755 : 0o311);
  };
  list(false);
  try {
    const now = review()!;
    expect(now.key).toBeUndefined();
    expect(now.onceKey).toEqual(expect.any(String));
    expect(now.onceKey).not.toBe(listed.key ?? listed.onceKey);
    expect(review()!.onceKey).toBe(now.onceKey);
    await new Promise(resolve => setTimeout(resolve, 20));
    put(join(name, "added.py"), "a = 1");
    expect(review()!.onceKey).not.toBe(now.onceKey);
  } finally { list(true); }
});

// Windows lets only an administrator link a single file. There the folder tests above use a junction.
if (process.platform !== "win32") it.each(["script", "folder"])("Run once is refused when a linked script keeps its text but its %s lies elsewhere", moved => {
  const { cwd, review } = project({ "intake/desk.py": "print(1)" });
  const outside = project({ "first/desk.py": "print(1)", "second/desk.py": "print(1)" }).cwd;
  const script = join(cwd, "intake", "desk.py");
  const link = (to: string) => { unlinkSync(script); symlinkSync(join(outside, to, "desk.py"), script); };
  link("first");
  const shown = review()!.onceKey;
  expect(shown).toEqual(expect.any(String));
  expect(review()!.onceKey).toBe(shown);
  if (moved === "script") link("second");
  else { renameSync(join(cwd, "intake"), join(outside, "intake")); symlinkSync(join(outside, "intake"), join(cwd, "intake"), "junction"); }
  expect(review()!.onceKey).toEqual(expect.any(String));
  expect(review()!.onceKey).not.toBe(shown);
});
