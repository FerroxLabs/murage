// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 0.1.60 audit A-01: a bot's ordinary work in its own folder must never stop
// a backup. Bots run commands in DATA_DIR/workspaces/<bot>/threads/<thread>;
// `npm install`, `python3 -m venv`, `pnpm install`, `git clone --local` and
// timestamped file names are routine there. Each used to pause every backup
// (UNSAFE_SNAPSHOT_ENTRY, NONPORTABLE_SNAPSHOT_PATH,
// BACKUP_SELECTED_COMPONENT_UNAVAILABLE, SNAPSHOT_LIMIT_EXCEEDED).
//
// Policy, backup AND restore:
//  - shortcuts (symlinks) stored as shortcuts, never followed, restored as shortcuts;
//  - a file with several names (hard links) stored once, each extra name restored as a copy;
//  - names another system can't hold stored under a safe spelling, restored under the real name;
//  - rebuildable folders (node_modules, virtual environments, caches) left out and listed;
//  - items past the file limit, or unreadable, left out and listed; the backup completes.
import { denyFixtureRead } from "./testing/platform-fixtures.ts";
import { randomUUID, createHash } from "node:crypto";
import { createServer } from "node:net";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readlinkSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, toNamespacedPath } from "node:path";
import { expect, it } from "vitest";
import { withOfflineInstallation } from "./installation-database-snapshot.ts";
import { stageInstallationStateWhileOwned } from "./installation-state-snapshot.ts";
import { inventoryFidelity } from "./installation-fidelity-snapshot.ts";
import { writeEncryptedInstallationBackup, restoreEncryptedInstallationNew } from "./installation-encrypted-backup.ts";
import { reviewInstallation } from "./installation-activation.ts";
import { validateInstallationArchiveManifest, writeInstallationArchive } from "./installation-archive.ts";
import { restoreInstallation } from "./installation-restore.ts";
import { backupFixture, testAgeKeys, optionalBackupAgeUnavailable } from "./testing/backup-fixture.ts";
import { removeTempDirSync } from "./testing/cleanup.ts";
import { exclOps } from "./engine-fs.ts";
import { builtAddonPath, useRealExclusion } from "./testing/engine-exclusion-fake.ts";

const selection = { scope: "application-data", credentialPolicy: "preserve-in-encrypted-fidelity" } as const;
const has = (tool: string, args: string[] = ["--version"]) => spawnSync(tool, args, { windowsHide: true, stdio: "ignore" }).status === 0;
const deskOf = (data: string) => join(data, "workspaces", "bot", "threads", "thread");

async function stageAndInventory(data: string, parent: string, options: { maxFiles?: number } = {}) {
  return withOfflineInstallation(data, async installation => {
    const stage = await stageInstallationStateWhileOwned(installation, parent, options);
    try {
      await inventoryFidelity(installation, stage, selection, options);
      // The same check every archive's contents list gets when it is written.
      validateInstallationArchiveManifest({ ...stage.manifest, format: "murage.installation" }, options);
      return stage.manifest;
    }
    finally { removeTempDirSync(stage.directory); }
  });
}

const artefacts: Record<string, (desk: string) => void | Promise<() => Promise<void>>> = {
  "npm install (node_modules/.bin link)": desk => {
    mkdirSync(join(desk, "site", "node_modules", "typescript", "bin"), { recursive: true });
    writeFileSync(join(desk, "site", "node_modules", "typescript", "bin", "tsc"), "#!/usr/bin/env node\n");
    mkdirSync(join(desk, "site", "node_modules", ".bin"), { recursive: true });
    symlinkSync("../typescript/bin/tsc", join(desk, "site", "node_modules", ".bin", "tsc"));
  },
  "python3 -m venv (bin/python link)": desk => {
    mkdirSync(join(desk, ".venv", "bin"), { recursive: true });
    symlinkSync("/usr/bin/python3", join(desk, ".venv", "bin", "python"));
  },
  "pnpm install / git clone --local (hard link)": desk => {
    writeFileSync(join(desk, "store-file.js"), "module.exports = 1;\n");
    linkSync(join(desk, "store-file.js"), join(desk, "linked-file.js"));
  },
  "report with a time in its name (colon)": desk => { writeFileSync(join(desk, "report 2026-09-26 10:30.md"), "# Report\n"); },
  "shortcut to a file outside the data folder": desk => { symlinkSync("/etc/hosts", join(desk, "hosts-link")); },
  "Windows device name and trailing dot": desk => { writeFileSync(toNamespacedPath(join(desk, "aux.txt")), "a"); writeFileSync(toNamespacedPath(join(desk, "notes.")), "n"); },
  "an empty folder with a colon in its name": desk => { mkdirSync(join(desk, "run 10:30")); mkdirSync(join(desk, "run 11:00", "empty"), { recursive: true }); },
  "a socket or pipe left by a tool": async desk => {
    if (process.platform !== "win32") {
      execFileSync("mkfifo", [join(desk, "tool.pipe")], { windowsHide: true });
      return async () => {};
    }
    // Windows pipes live in the pipe namespace, not as directory entries. Keep one open while backing up real work.
    writeFileSync(join(desk, "tool-output.txt"), "kept\n");
    const server = createServer();
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(`\\\\.\\pipe\\murage-backup-${randomUUID()}`, () => { server.removeListener("error", reject); resolve(); });
    });
    return () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  },
};

// A colon cannot be in a Windows file name: mkdir refuses it, and a file
// write makes an alternate data stream on "report 2026-09-26 10" instead.
// POSIX filesystem FIFOs have no Windows directory entry equivalent; Windows
// named pipes live in the pipe namespace. These exact POSIX filename/kernel
// rows stay on POSIX. Reserved names and trailing dots use native namespaced
// paths above and run on Windows too.
const posixEntries = new Set(["report with a time in its name (colon)", "an empty folder with a colon in its name"]);

for (const [name, make] of Object.entries(artefacts)) {
  it.skipIf(process.platform === "win32" && posixEntries.has(name))(`backs up a bot folder after: ${name}`, async () => {
    const f = backupFixture();
    const desk = deskOf(f.data);
    mkdirSync(desk, { recursive: true });
    let cleanup: void | (() => Promise<void>) = undefined;
    try {
      cleanup = await make(desk);
      const manifest = await stageAndInventory(f.data, f.parent);
      if (name === "a socket or pipe left by a tool") {
        if (process.platform === "win32") expect(manifest.files.map(file => file.path)).toContain("workspaces/bot/threads/thread/tool-output.txt");
        else expect(manifest.skipped).toContainEqual({ path: "workspaces/bot/threads/thread/tool.pipe", reason: "special" });
      }
    } finally {
      try { if (cleanup) await cleanup(); } finally { f.db.close(); removeTempDirSync(f.parent); }
    }
  });
}

it.runIf(process.platform === "win32")("backs up native Windows names and empty folders without losing file bytes", async () => {
  const f = backupFixture(), desk = deskOf(f.data);
  mkdirSync(join(desk, "run 10-30", "empty"), { recursive: true });
  writeFileSync(join(desk, "report 2026-09-26 10-30.md"), "# Report\n");
  writeFileSync(join(desk, "aux-report.txt"), "native Windows fixture");
  try {
    const manifest = await stageAndInventory(f.data, f.parent);
    expect(manifest.files.map(file => file.path)).toEqual(expect.arrayContaining([
      "workspaces/bot/threads/thread/report 2026-09-26 10-30.md", "workspaces/bot/threads/thread/aux-report.txt",
    ]));
    expect(manifest.files.find(file => file.path.endsWith("/report 2026-09-26 10-30.md"))?.sha256).toBe(createHash("sha256").update("# Report\n").digest("hex"));
    expect(manifest.skipped ?? []).toEqual([]);
  } finally { f.db.close(); removeTempDirSync(f.parent); }
});

it("leaves rebuildable folders out and lists them; keeps real work", async () => {
  const f = backupFixture();
  const desk = deskOf(f.data);
  for (const folder of ["site/node_modules/left-pad", ".venv/lib", "src/__pycache__", "app/.next/cache", "crate/target/debug"]) mkdirSync(join(desk, folder), { recursive: true });
  writeFileSync(join(desk, "site", "node_modules", "left-pad", "index.js"), "x");
  writeFileSync(join(desk, "site", "package.json"), JSON.stringify({ dependencies: { "left-pad": "1" } }));
  writeFileSync(join(desk, ".venv", "pyvenv.cfg"), "home = /bin\n");
  for (const folder of ["app/.next", "src/__pycache__"]) writeFileSync(join(desk, folder, "CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n");
  writeFileSync(join(desk, "crate", "target", "CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n");
  mkdirSync(join(desk, "env-by-another-name"), { recursive: true }); writeFileSync(join(desk, "env-by-another-name", "pyvenv.cfg"), "home = /usr/bin\n");
  writeFileSync(join(desk, "src", "main.py"), "print(1)\n");
  try {
    const manifest = await stageAndInventory(f.data, f.parent);
    const skipped = (manifest.skipped ?? []).filter(item => item.reason === "rebuildable").map(item => item.path.replace("workspaces/bot/threads/thread/", "")).sort();
    expect(skipped).toEqual([".venv", "app/.next", "crate/target", "env-by-another-name", "site/node_modules", "src/__pycache__"]);
    expect(manifest.files.map(file => file.path)).toContain("workspaces/bot/threads/thread/src/main.py");
    expect(manifest.files.some(file => file.path.includes("node_modules"))).toBe(false);
  } finally { f.db.close(); removeTempDirSync(f.parent); }
});

it("a Python environment: every file its installer did not write comes back from the backup, only what the packages list as theirs stays out", async () => {
  const f = backupFixture(), desk = deskOf(f.data), root = join(f.data, "workspaces", "bot");
  const put = (path: string, text: string) => { mkdirSync(join(path, ".."), { recursive: true }); writeFileSync(path, text); };
  const sum = (text: string) => createHash("sha256").update(text).digest("base64url");
  const theirs: string[] = [], work: Record<string, string> = {};
  // what pip and uv leave: each package lists its files with their sums in its own RECORD, commands in bin/ (Scripts\\ on Windows) included
  const environment = (at: string, site = join("lib", "python3.12", "site-packages"), bin = "bin") => {
    put(join(at, "pyvenv.cfg"), "home = /usr/bin\n"); put(join(at, bin, "activate"), "x");
    const up = "../".repeat(site.split(/[\\/]/).length), files: Record<string, string> = {
      "requests/api.py": `# api ${at}\n`, "requests/edited.py": "as installed\n", "requests/a, b.txt": "comma\n", "requests-2.31.0.dist-info/METADATA": "Name: requests\n", [`${up}${bin}/httpx`]: `#!${join(at, bin, "python3.12")}\n` };
    for (const [name, text] of Object.entries(files)) put(join(at, site, name), text);
    put(join(at, site, "requests-2.31.0.dist-info", "RECORD"), Object.entries(files).map(([name, text]) => `${name.includes(",") ? `"${name}"` : name},sha256=${sum(text)},${text.length}`).join("\r\n") + "\r\nrequests-2.31.0.dist-info/RECORD,,\r\n");
    theirs.push(...Object.keys(files).filter(name => name !== "requests/edited.py").map(name => join(at, site, name)), join(at, site, "requests-2.31.0.dist-info", "RECORD"));
    // the owner's: changed after the install, put beside the packages, a script that runs the environment's own python, a name pip might have
    for (const [name, text] of Object.entries({ [join(site, "requests", "edited.py")]: "changed here\n", [join(site, "mine.py")]: "my module\n", [join(bin, "pipeline.py")]: `#!${join(at, bin, "python")}\nprint(1)\n`, [join(bin, "pip-report.py")]: "mine too\n" })) { put(join(at, name), text); work[join(at, name)] = text; }
  };
  for (const at of [desk, root, join(desk, "tool"), join(desk, "env")]) environment(at);
  environment(join(desk, "windows"), join("Lib", "site-packages"), "Scripts");
  // virtualenv and uv also mark the environment as a cache
  for (const at of [desk, join(desk, "tool"), join(desk, "env")]) put(join(at, "CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n");
  Object.assign(work, {
    [join(desk, "report.py")]: "print(1)\n", [join(desk, "data", "sales.csv")]: "a,b\n", [join(desk, "lib", "helpers.py")]: "h\n", [join(desk, "bin", "deploy.sh")]: "#!/bin/sh\n",
    [join(root, "MEMORY.md")]: "# Memory\n", [join(desk, "tool", "main.py")]: "m\n",
    // an environment whose packages have no list: nothing tells its files from the owner's
    [join(desk, "unlisted", "pyvenv.cfg")]: "home = /usr/bin\n", [join(desk, "unlisted", "bin", "pipeline.py")]: "p\n", [join(desk, "unlisted", "lib", "python3.12", "site-packages", "own", "own.py")]: "o\n",
    // a file of the owner's that only shares the marker's name
    [join(desk, "archive", "CACHEDIR.TAG")]: "my own list of folders\n", [join(desk, "archive", "letter.txt")]: "Dear\n",
  });
  for (const [path, text] of Object.entries(work)) put(path, text);
  try {
    f.db.close();
    const archive = join(f.parent, "backup.zip"), restored = join(f.parent, "restored");
    const { sha256 } = await writeInstallationArchive(f.data, archive);
    await restoreInstallation(restored, archive, sha256, { requireNew: true });
    const back = (path: string) => join(restored, path.slice(f.data.length));
    expect(Object.keys(work).filter(path => !existsSync(back(path)) || readFileSync(back(path), "utf8") !== work[path])).toEqual([]);
    expect(theirs.filter(path => existsSync(back(path)))).toEqual([]);
  } finally { removeTempDirSync(f.parent); }
});

it("past the file limit, items in owner folders are left out and listed; the backup completes", async () => {
  const f = backupFixture();
  const desk = join(deskOf(f.data), "photos");
  mkdirSync(desk, { recursive: true });
  for (let index = 0; index < 40; index++) writeFileSync(join(desk, `p${String(index).padStart(2, "0")}.jpg`), String(index));
  try {
    const manifest = await stageAndInventory(f.data, f.parent, { maxFiles: 25 });
    expect(manifest.files.length + (manifest.links?.length ?? 0) + (manifest.copies?.length ?? 0)).toBeLessThanOrEqual(25);
    expect(manifest.skippedCount).toBeGreaterThan(15);
    expect(manifest.skipped?.every(item => item.reason === "file-limit")).toBe(true);
    // Murage's own records are never the ones left out.
    for (const record of ["bots.json", "config.json", "groups.json", "messages.db"]) expect(manifest.files.map(file => file.path)).toContain(record);
  } finally { f.db.close(); removeTempDirSync(f.parent); }
});

it.skipIf(process.getuid?.() === 0)("an unreadable file in a bot's folder is left out and listed, not a failure", async () => {
  const f = backupFixture();
  const desk = deskOf(f.data);
  mkdirSync(desk, { recursive: true });
  const file = join(desk, "locked.txt");
  writeFileSync(file, "private fixture");
  let releaseRead = () => {}, restoreAddon = () => {};
  try {
    if (process.platform === "win32") {
      const addon = builtAddonPath() ?? process.env.MURAGE_TEST_NATIVE_ADDON;
      expect(addon, "native Windows exclusion fixture").toBeTruthy();
      restoreAddon = useRealExclusion(addon!);
      const held = exclOps.openFile(file, "exclusive");
      expect(held, "fixture file is held with share-none").not.toBeNull();
      releaseRead = () => held!.close();
    } else releaseRead = denyFixtureRead(file);
    expect(() => readFileSync(file)).toThrow();
    const manifest = await stageAndInventory(f.data, f.parent);
    expect(manifest.skipped).toContainEqual({ path: "workspaces/bot/threads/thread/locked.txt", reason: "unreadable" });
  } finally { releaseRead(); restoreAddon(); f.db.close(); removeTempDirSync(f.parent); }
});

// NTFS forbids control characters in filenames; the ordinary-name row above covers Windows unreadability.
it.skipIf(process.platform === "win32" || process.getuid?.() === 0)("an unreadable file whose name holds a line break is listed printably", async () => {
  const f = backupFixture();
  const desk = deskOf(f.data);
  mkdirSync(desk, { recursive: true });
  writeFileSync(join(desk, "odd\nname.txt"), "x"); chmodSync(join(desk, "odd\nname.txt"), 0o000);
  try {
    const manifest = await stageAndInventory(f.data, f.parent);
    expect(manifest.skipped).toContainEqual({ path: "workspaces/bot/threads/thread/odd?name.txt", reason: "unreadable" });
  } finally { chmodSync(join(desk, "odd\nname.txt"), 0o600); f.db.close(); removeTempDirSync(f.parent); }
});

it("a refusal about Murage's own records names the file", async () => {
  const f = backupFixture();
  writeFileSync(join(f.data, "routines.json"), "{not json");
  try {
    const error = await stageAndInventory(f.data, f.parent).then(() => null, (caught: { code?: string; path?: string }) => caught);
    expect({ code: error?.code, path: error?.path }).toEqual({ code: "INVALID_JSON_COMPONENT", path: "routines.json" });
  } finally { f.db.close(); removeTempDirSync(f.parent); }
});

// The real thing: tools a bot runs, then Back up now, restore into a new
// folder, the restored copy passes review, and it backs up again.
it.skipIf(optionalBackupAgeUnavailable())("round trip: a used bot folder backs up, restores with links, copies and real names, and backs up again", async () => {
  const f = backupFixture(), keys = testAgeKeys();
  const desk = deskOf(f.data);
  mkdirSync(join(desk, "site", "lib"), { recursive: true });
  writeFileSync(join(desk, "site", "lib", "index.js"), "module.exports = 42;\n");
  writeFileSync(join(desk, "site", "package.json"), JSON.stringify({ name: "site", version: "1.0.0", dependencies: { dep: "1" } }));
  // A shortcut the bot made, relative and inside its folder.
  symlinkSync("lib/index.js", join(desk, "site", "main.js"));
  symlinkSync("lib", join(desk, "site", "lib-dir"));
  // A shortcut pointing outside the data folder is stored, not followed.
  symlinkSync("/etc/hosts", join(desk, "hosts-link"));
  // Two names, one file.
  mkdirSync(join(desk, "store"));
  writeFileSync(join(desk, "store", "a.js"), "shared contents\n");
  linkSync(join(desk, "store", "a.js"), join(desk, "store", "b.js"));
  // Names another system can't hold.
  writeFileSync(join(desk, "report 2026-09-26 10:30.md"), "# Report\n");
  mkdirSync(join(desk, "run 10:30"));
  writeFileSync(join(desk, "run 10:30", "out.txt"), "inside a renamed folder\n");
  writeFileSync(join(desk, "aux.txt"), "device name\n");
  // Rebuildable, left out.
  mkdirSync(join(desk, "site", "node_modules", "dep"), { recursive: true });
  writeFileSync(join(desk, "site", "node_modules", "dep", "index.js"), "x");
  // Real tools where this computer has them.
  if (has("python3")) execFileSync("python3", ["-m", "venv", "--without-pip", join(desk, "pyenv")], { windowsHide: true, stdio: "ignore" });
  if (has("git")) {
    execFileSync("git", ["init", "-q", join(desk, "origin")], { windowsHide: true, stdio: "ignore" });
    writeFileSync(join(desk, "origin", "README.md"), "hello\n");
    execFileSync("git", ["-C", join(desk, "origin"), "add", "."], { windowsHide: true, stdio: "ignore" });
    execFileSync("git", ["-C", join(desk, "origin"), "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "one"], { windowsHide: true, stdio: "ignore" });
    execFileSync("git", ["clone", "-q", "--local", join(desk, "origin"), join(desk, "clone")], { windowsHide: true, stdio: "ignore" });
  }
  try {
    const first = join(f.parent, "first.age");
    const saved = await writeEncryptedInstallationBackup(f.data, first, { ...keys, selection });
    const listed = (saved as { skipped?: { items: Array<{ path: string; reason: string }> } }).skipped?.items.map(item => item.path) ?? [];
    expect(listed).toContain("workspaces/bot/threads/thread/site/node_modules");
    if (has("python3")) expect(listed).toContain("workspaces/bot/threads/thread/pyenv");
    const restored = join(f.parent, "restored");
    await restoreEncryptedInstallationNew(restored, first, saved.sha256, keys);
    const back = deskOf(restored);
    expect(readlinkSync(join(back, "site", "main.js"))).toBe("lib/index.js");
    expect(readFileSync(join(back, "site", "main.js"), "utf8")).toBe("module.exports = 42;\n");
    expect(readlinkSync(join(back, "site", "lib-dir"))).toBe("lib");
    // A shortcut leading out of the data folder is not re-created (Kimi audit #2).
    expect(() => readlinkSync(join(back, "hosts-link"))).toThrow();
    expect(readFileSync(join(back, "store", "b.js"), "utf8")).toBe("shared contents\n");
    expect(lstatSync(join(back, "store", "b.js")).nlink).toBe(1);
    expect(readFileSync(join(back, "report 2026-09-26 10:30.md"), "utf8")).toBe("# Report\n");
    expect(readFileSync(join(back, "run 10:30", "out.txt"), "utf8")).toBe("inside a renamed folder\n");
    expect(readFileSync(join(back, "aux.txt"), "utf8")).toBe("device name\n");
    expect(existsSync(join(back, "site", "node_modules"))).toBe(false);
    if (has("git")) {
      expect(execFileSync("git", ["-C", join(back, "clone"), "log", "--format=%s"], { windowsHide: true, encoding: "utf8" }).trim()).toBe("one");
      expect(statSync(join(back, "clone", "README.md")).isFile()).toBe(true);
    }
    // The restored copy passes review, and backs up again.
    expect(reviewInstallation(restored).status).toBe("ready-for-review");
    await writeEncryptedInstallationBackup(restored, join(f.parent, "second.age"), { ...keys, selection });
    expect(readdirSync(f.parent)).toContain("second.age");
  } finally { f.db.close(); removeTempDirSync(f.parent); }
}, 120_000);

// 0.1.60 audit W-A2: the stage holds only Murage's projected records and the
// database; owner files are hashed and later streamed from where they are,
// so a backup folder on a USB stick needs room only for the encrypted file.
it("the stage copies no owner file, and refuses one that changed after it was hashed", async () => {
  const f = backupFixture();
  const desk = deskOf(f.data);
  mkdirSync(desk, { recursive: true });
  writeFileSync(join(desk, "notes.md"), "first\n");
  try {
    await withOfflineInstallation(f.data, async installation => {
      const stage = await stageInstallationStateWhileOwned(installation, f.parent);
      try {
        const staged = readdirSync(join(stage.directory, "state")).sort();
        expect(staged).toEqual(["bots.json", "config.json", "groups.json", "messages.db"]);
        const stored = "workspaces/bot/threads/thread/notes.md";
        stage.openFile(stored).destroy();
        writeFileSync(join(desk, "notes.md"), "changed after hashing\n");
        expect(() => stage.openFile(stored)).toThrow(expect.objectContaining({ code: "SOURCE_CHANGED", path: "workspaces/bot/threads/thread/notes.md" }));
      } finally { removeTempDirSync(stage.directory); }
    });
  } finally { f.db.close(); removeTempDirSync(f.parent); }
});

it.each([false, true])("keeps notes in venv beside 51 caches and is complete only when nothing of the owner's is left out, outside shortcut=%s", async outside => {
  const { backupLeftOut, incompleteBackup } = await import("../shared/backup-skipped.mjs");
  const { skippedSummary } = await import("./backup-skipped-summary.ts");
  const f = backupFixture(), project = join(f.data, "workspaces", "bot", "project");
  try {
    for (let i = 0; i < 51; i++) {
      const cache = join(project, "part" + i, "__pycache__");
      mkdirSync(cache, { recursive: true });
      writeFileSync(join(cache, "CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n");
    }
    mkdirSync(join(project, "venv"));
    writeFileSync(join(project, "venv", "notes.md"), "my own notes");
    if (outside) symlinkSync(f.parent, join(project, "z-outside"));
    f.db.close();
    const saved = await writeInstallationArchive(f.data, join(f.parent, "archive.zip"));
    const { skipped } = skippedSummary(saved.manifest);
    const target = join(f.parent, "restored");
    await restoreInstallation(target, saved.path, saved.sha256, { requireNew: true });
    const notes = join(target, "workspaces", "bot", "project", "venv", "notes.md");
    expect(existsSync(notes) && readFileSync(notes, "utf8")).toBe("my own notes");
    expect(skipped.count).toBe(outside ? 52 : 51);
    expect(backupLeftOut(skipped)?.calm).toBe(!outside);
    if (outside) expect(incompleteBackup(skipped)).toMatch(/not complete.*1 item.*z-outside/);
    else expect(incompleteBackup(skipped)).toBeNull();
  } finally { removeTempDirSync(f.parent); }
});

it("restores original work under every conventional tool folder name", async () => {
  const f = backupFixture(), desk = deskOf(f.data);
  const names = ["node_modules", ".pnpm-store", ".yarn-cache", ".npm", ".venv", "venv", "__pycache__", ".mypy_cache", ".pytest_cache", ".ruff_cache",
    ".tox", ".nox", ".next", ".nuxt", ".svelte-kit", ".turbo", ".parcel-cache", ".vite", ".angular", ".gradle"];
  try {
    for (const name of names) {
      mkdirSync(join(desk, name), { recursive: true });
      writeFileSync(join(desk, name, "notes.md"), name);
    }
    writeFileSync(join(desk, "package.json"), "{}");
    writeFileSync(join(desk, ".venv", "pyvenv.cfg"), "home = /bin\n");
    writeFileSync(join(desk, ".gradle", "CACHEDIR.TAG"), "notes");
    f.db.close();
    const saved = await writeInstallationArchive(f.data, join(f.parent, "archive.zip"));
    const target = join(f.parent, "restored");
    await restoreInstallation(target, saved.path, saved.sha256, { requireNew: true });
    expect(names.filter(name => {
      const file = join(deskOf(target), name, "notes.md");
      return !existsSync(file) || readFileSync(file, "utf8") !== name;
    })).toEqual([]);
  } finally { removeTempDirSync(f.parent); }
});

for (const encrypted of [true, false]) {
  it.skipIf(encrypted && optionalBackupAgeUnavailable())(`shows recorded omissions before restoring ${encrypted ? "encrypted" : "ZIP"} backups`, async () => {
    const { installationRecoveryCommand } = await import("./installation-recovery-command.ts");
    const { recoveryDesktopSummary } = await import("../electron/installation-recovery-protocol.mjs");
    const { createInstallationRecoveryController } = await import(new URL("../electron/installation-recovery-controller.mjs", import.meta.url).href);
    const vm = await import("node:vm");
    const f = backupFixture(), cache = join(deskOf(f.data), "tool-cache");
    try {
      mkdirSync(cache, { recursive: true });
      writeFileSync(join(cache, "CACHEDIR.TAG"), "Signature: 8a477f597d28d172789f06886806bc55\n");
      f.db.close();
      const archive = join(f.parent, encrypted ? "backup.age" : "backup.zip");
      const keys = encrypted ? testAgeKeys() : null;
      const identity = { readIdentity: async () => keys!.identity };
      if (keys) await writeEncryptedInstallationBackup(f.data, archive, { ...keys, selection });
      else await writeInstallationArchive(f.data, archive);
      const choose = async () => ({ path: archive, name: "backup" });
      const controller = createInstallationRecoveryController({
        isTrustedSender: () => true, isAvailable: () => true, encryptedAvailable: () => true,
        chooseEncryptedBackup: choose, chooseBackup: choose, chooseRecoveryIdentity: async () => identity,
        planSeparate: () => ({ dataDirectory: join(f.parent, "new") }),
        run: async (operation: string, args: { archive: string }) => {
          const options = keys ? ["--age-tool", keys.ageExecutable] : [];
          const result = await installationRecoveryCommand([operation, "--archive", args.archive, ...options], identity);
          return recoveryDesktopSummary(recoveryDesktopSummary(result));
        },
      });
      const state = await controller.handle({}, { action: encrypted ? "choose-encrypted-backup" : "choose-backup" });
      expect(state.error).toBeNull();
      const elements = new Map<string, { dataset: object, textContent?: string }>();
      const document = { documentElement: { dataset: {} }, querySelectorAll: () => [], getElementById(id: string) {
        if (!elements.has(id)) elements.set(id, { dataset: {} });
        return elements.get(id);
      } };
      const context = vm.createContext({ document, window: { murageRecovery: { action: async () => state } } });
      for (const script of ["messages", "renderer"]) vm.runInContext(readFileSync(join("electron", "recovery", script + ".js"), "utf8"), context);
      await new Promise(resolve => setImmediate(resolve));
      const summary = elements.get("backup-summary")?.textContent;
      expect(summary).toContain(encrypted ? "Encrypted backup" : "Older unencrypted recovery file");
      expect(summary).toContain("threads/thread/tool-cache");
      expect(summary).toContain("Fixture's folder");
      expect(summary).not.toContain(f.data);
      expect(existsSync(join(f.parent, "new"))).toBe(false);
    } finally { removeTempDirSync(f.parent); }
  });
}
