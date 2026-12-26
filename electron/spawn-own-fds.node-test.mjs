// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// A child that can outlive the app holds none of the app's descriptors. Chromium holds its helper sockets without
// close-on-exec; here the test process itself is started holding such descriptors, and starts each child through the
// product's own entry point. What reached the child is read from /proc.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { safeWipeSync } from "../server/testing/safe-wipe.mjs";

const LINUX = { skip: process.platform !== "linux" };
const here = name => JSON.stringify(new URL(name, import.meta.url).href);

/** Runs `code` in a node that holds held.pak on descriptors 15 and 200 without close-on-exec. The child under test is
 * `program`, a script that writes what it holds; answers those lines, and what `code` printed. */
function launchFrom(code, { env = {}, name = "program" } = {}) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "murage-own-fds-")));
  try {
    const held = path.join(root, "held.pak"), out = path.join(root, "out.txt"), bin = path.join(root, "bin");
    mkdirSync(bin); writeFileSync(held, "x");
    const program = path.join(bin, name);
    writeFileSync(program, `#!/bin/sh\n{ echo "pid=$$"; echo "args=$*"; readlink /proc/$$/fd/* ; } > "${out}.tmp" 2>/dev/null; mv "${out}.tmp" "${out}"\n`);
    chmodSync(program, 0o755);
    const entry = path.join(root, "main.mjs");
    writeFileSync(entry, `import { existsSync } from "node:fs";
const program = ${JSON.stringify(program)}, root = ${JSON.stringify(root)}, bin = ${JSON.stringify(bin)};
const done = async () => { for (let i = 0; i < 200 && !existsSync(${JSON.stringify(out)}); i++) await new Promise(ok => setTimeout(ok, 50)); };
${code}
await done(); process.exit(0);\n`);
    const run = spawnSync("bash", ["-c", `exec 15<"$1" 200<"$1"; exec "$2" "$3"`, "main", held, process.execPath, entry], { encoding: "utf8", timeout: 30_000, env: { ...process.env, ...env, PATH: `${bin}:${process.env.PATH}` } });
    assert.ok(existsSync(out), `the program never ran: ${run.stderr}`);
    const lines = readFileSync(out, "utf8").split("\n");
    return { held: lines.filter(line => line === held).length, lines, stdout: run.stdout.trim() };
  } finally { safeWipeSync(root); }
}

const SITES = {
  "the background watcher": [`const { defaultSpawnWatcher } = await import(${here("./sentinel-host.mjs")});
    console.log(defaultSpawnWatcher({ executable: program, platform: "linux" })("/descriptor.json", "/cli.js"));`],
  "the phone bridge's daemon": [`const { createAndroidDeviceController } = await import(${here("./android-device.mjs")});
    void createAndroidDeviceController({ resolveBinary: () => program, probeServer: async () => false, run: async () => ({ stdout: "", stderr: "" }) }).status({ fresh: true });`, { name: "adb" }],
  "a sign-in in the owner's terminal": [`const { launchRecipeTerminal } = await import(${here("./engine-login-terminal.mjs")});
    await launchRecipeTerminal({ argv: ["/engine", "login"], accountEnv: {} }, { exists: file => file === program, env: { ...process.env, PATH: bin + ":" + process.env.PATH } });`, { name: "xterm" }],
  "the owner's own terminal": [`const { openBlankTerminal } = await import(${here("./terminal-launch.mjs")});
    await openBlankTerminal();`, { name: "x-terminal-emulator" }],
  "the updated app after an update": [`const { startUpdatedApp } = await import(${here("./spawn-own-fds.mjs")}).catch(() => ({}));
    const { createRequire } = await import("node:module");
    const { AppImageUpdater } = createRequire(${here("./updater.mjs")})("./vendor/electron-updater.cjs");
    const { writeFileSync, readFileSync, chmodSync } = await import("node:fs");
    writeFileSync(root + "/next", readFileSync(program)); chmodSync(root + "/next", 0o755); process.env.APPIMAGE = program;
    AppImageUpdater.prototype.doInstall.call({ installerPath: root + "/next", _logger: console, emit() {}, spawnLog: startUpdatedApp ?? AppImageUpdater.prototype.spawnLog }, { isForceRunAfter: true });`],
};
for (const [name, [code, options]] of Object.entries(SITES)) {
  test(`${name} holds nothing the app held`, LINUX, () => {
    const got = launchFrom(code, options);
    assert.equal(got.held, 0, `descriptors of the app reached it:\n${got.lines.join("\n")}`);
  });
}

test("the watcher is the started pid itself, with its flags and its message channel", LINUX, () => {
  const got = launchFrom(SITES["the background watcher"][0]);
  assert.ok(got.lines.includes(`pid=${got.stdout}`), `the pid Murage keeps (${got.stdout}) is not the watcher's:\n${got.lines.join("\n")}`);
  assert.ok(got.lines.includes("args=/cli.js /descriptor.json --watch --no-sandbox"), got.lines.join("\n"));
  assert.ok(got.lines.some(line => line.startsWith("socket:")), "the message channel is gone");
});

test("a program that is not there fails as before", LINUX, async () => {
  const { spawnOwnFds } = await import("./spawn-own-fds.mjs");
  for (const file of ["/nonexistent/program", "no-such-program-murage"]) {
    const code = await new Promise(ok => { spawnOwnFds(file, [], { stdio: "ignore" }).once("error", error => ok(error.code)).once("exit", ok); });
    assert.equal(code, "ENOENT");
  }
});

// main.mjs starts the rest (lock monitor, browser sign-in) with spawnInherited, and the phone tunnel uses its default.
test("the main process starts its children through the same start", () => {
  const read = name => readFileSync(fileURLToPath(new URL(name, import.meta.url)), "utf8");
  for (const file of ["./main.mjs", "./managed-companion-tunnel.mjs"]) assert.ok(read(file).includes('import { spawnOwnFds as spawn } from "./spawn-own-fds.mjs";'), file);
  assert.ok(read("./updater.mjs").includes("autoUpdater.spawnLog = startUpdatedApp;"));
});
