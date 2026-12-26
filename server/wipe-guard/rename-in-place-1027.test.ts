// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// A rename inside one folder removes nothing from it. Both readers of a move, the shim and the turn's callback, against
// made-up folders. The shim runs with a client that always refuses, so every question it asks shows as a refusal.
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { removeTempDirSync } from "../testing/cleanup.ts";
import type { GuardFile } from "./guard-file.ts";
import { startWipeGuardTurn } from "./server.ts";

const SHIM = fileURLToPath(new URL("./shim/mv", import.meta.url));
const parents: string[] = [];
afterEach(() => { for (const path of parents.splice(0)) removeTempDirSync(path); });
/** project: one folder "only" with a file in it. away: another project. link: project by another name. */
function fixture() {
  const parent = mkdtempSync(join(tmpdir(), "wg-move-")); parents.push(parent);
  const project = join(parent, "project"), away = join(parent, "away");
  mkdirSync(join(project, "only"), { recursive: true }); mkdirSync(away);
  writeFileSync(join(project, "only", "keep.txt"), "keep");
  symlinkSync(project, join(parent, "link"));
  return { parent, project, away };
}

// Where it runs, its arguments (with $P for the parent folder), whether it is a wipe.
const rows: Array<[string, string, string[], boolean]> = [
  ["renamed", "project", ["only", "other"], false],
  ["renamed with a slash", "project", ["only/", "other/"], false],
  // the real mv runs here, and a Mac's has no -T
  ["renamed with options", "project", ["-fv", ...(process.platform === "darwin" ? [] : ["-T"]), "--", "only", "./other"], false],
  ["renamed by full names", "away", ["$P/project/only", "$P/project/other"], false],
  ["renamed through another name of the folder", "away", ["$P/link/only", "$P/project/other"], false],
  ["moved out", "project", ["only", "../away/other"], true],
  ["moved out under the same name", "project", ["only", "$P/away/"], true],
  ["moved to the folder above", "project", ["only", ".."], true],
  ["moved out by option", "project", ["-t", "$P/away", "only"], true],
  ["moved out behind a name in the folder", "project", ["only", "only/../../other"], true],
  // "only" is a link to away here: the folder above it on disk is not the project.
  ["moved out behind a link in the folder", "project", ["only", "only/../other"], true],
  ["the project itself renamed", "away", ["$P/project", "$P/other"], true],
];
for (const [name, where, words, wipe] of rows) {
  const place = (parent: string) => {
    if (name.includes("behind a link")) {
      renameSync(join(parent, "project", "only", "keep.txt"), join(parent, "away", "keep.txt")); rmdirSync(join(parent, "project", "only"));
      symlinkSync(join(parent, "away"), join(parent, "project", "only"));
    }
    return { cwd: join(parent, where), argv: words.map(word => word.replace("$P", parent)) };
  };

  for (const shell of ["dash", "bash"]) it.skipIf(process.platform === "win32" || !existsSync(`/bin/${shell}`))(`shim under ${shell}: ${name} ${wipe ? "asks" : "runs without asking"}`, () => {
    const { parent, project, away } = fixture(), { cwd, argv } = place(parent);
    const guard = join(parent, "guard.json");
    writeFileSync(guard, JSON.stringify({ v: 1, socket: "s", threadId: "t", token: "k", roots: [project, away], client: ["/bin/false", "/x"], realTools: { mv: "/bin/mv" }, off: false }) + "\n");
    const run = spawnSync(`/bin/${shell}`, [SHIM, ...argv], { cwd, env: { PATH: process.env.PATH, MURAGE_WIPE_GUARD: guard }, encoding: "utf8" });
    expect(run.status, run.stderr).toBe(wipe ? 126 : 0);
    expect(existsSync(join(project, "only", "keep.txt"))).toBe(wipe);
    if (!wipe) expect(readFileSync(join(project, "other", "keep.txt"), "utf8")).toBe("keep");
  });

  it(`callback: ${name} ${wipe ? "asks" : "is allowed without a card"}`, async () => {
    const { parent, project, away } = fixture(), { cwd, argv } = place(parent);
    const askWipe = vi.fn(async () => "deny" as const);
    const guard = await startWipeGuardTurn({ directory: parent, threadId: "t", roots: [project, away], client: [process.execPath, process.execPath], realTools: {},
      context: { project, cwd: parent, home: join(parent, "home"), dataDir: join(parent, "data") }, isLive: () => true, askWipe });
    try {
      const { socket, token } = JSON.parse(readFileSync(guard.file, "utf8")) as GuardFile;
      const ask = (tool: string, args: string[]) => new Promise<string>((done, fail) => {
        const conn = connect(socket); let text = "";
        conn.once("error", fail); conn.setEncoding("utf8");
        conn.once("connect", () => conn.write(JSON.stringify({ v: 1, kind: "wipe-exec", id: randomUUID(), token, threadId: "t", tool, argv: args, cwd, targets: [] }) + "\n"));
        conn.on("data", chunk => { text += chunk; if (text.includes("\n")) { conn.destroy(); done((JSON.parse(text) as { decision: string }).decision); } });
      });
      expect(await ask("mv", argv)).toBe(wipe ? "deny" : "allow");
      expect(askWipe).toHaveBeenCalledTimes(wipe ? 1 : 0);
      if (words[0]!.startsWith("-")) return;
      // What PowerShell sends for the same move.
      expect(await ask("Move-Item", ["-Destination", argv[1]!, "-Path", argv[0]!])).toBe(wipe ? "deny" : "allow");
    } finally { await guard.end(); }
  });
}
