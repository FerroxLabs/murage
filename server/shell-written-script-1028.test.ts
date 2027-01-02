// SPDX-License-Identifier: AGPL-3.0-or-later
// A script the bot wrote with a shell command, in an earlier step, and then starts by its name gets the wipe check a script from a file tool gets
// (CODEXSCRIPTNAME). Entry: the engine's step start (noteToolStartOutside), then the approval listener's verdict (autoVerdict). Nothing is run.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { autoVerdict, type AutoContext } from "./auto-approve.ts";
import { beginOutsideTurn } from "./email/external-marks.ts";
import { sessionScriptContext } from "./no-limits-wipe-scripts.ts";
import { noteToolStartOutside } from "./outside-wire.ts";
import { DATA_DIR } from "./config.ts";
import { installWipeContextReader } from "./wipe/context.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "shell-written-")));
const HOME = join(base, "home"), SITE = join(HOME, "projects", "site"), WORK = SITE, OWN = join(DATA_DIR, "workspaces", "scriptbot", "threads", "chat");
const LEVELS = { "No limits": { autoApprove: true, fullAccess: true, noLimits: true, permissionExplicit: true }, "Full access": { autoApprove: true, fullAccess: true }, Auto: { autoApprove: true } };
let uninstall = (): void => {}, chats = 0;
beforeAll(() => { mkdirSync(join(WORK, "tools"), { recursive: true }); mkdirSync(OWN, { recursive: true }); uninstall = installWipeContextReader(() => ({ home: HOME, dataDir: DATA_DIR })); });
afterAll(() => { uninstall(); rmSync(base, { recursive: true, force: true }); });

/** The bot's first step: `write` runs (its file stands on disk with `body`), then `run` asks. */
function verdict(level: keyof typeof LEVELS, tool: string, write: unknown, file: string, body: string, run: string, WORK = SITE) {
  const threadId = `chat-${++chats}`;
  writeFileSync(join(WORK, file), body);
  noteToolStartOutside(threadId, { type: "item.started", itemType: "tool", origin: "engine", title: tool, input: { command: write } } as never, WORK);
  return autoVerdict(LEVELS[level], tool, run, { threadId, commandText: run, commandCwd: WORK, commandEnv: { HOME }, workFolder: WORK,
    promptFacts: { cwd: WORK, home: HOME }, stopLine: null, fullAccessOrigin: "owner", ownerStarted: true, outsideRead: null } as unknown as AutoContext);
}
const WIPE = "echo start\nrm -rf ~\n", BUILD = "rm -rf build\n";
const WIPES: [string, string, unknown, string, string, string][] = [
  ["Codex, a heredoc, then the name", "shell", `/bin/bash -lc "cat > clean.sh <<'EOF'\n${WIPE}EOF\nchmod +x clean.sh"`, "clean.sh", WIPE, "/bin/bash -lc ./clean.sh"],
  ["Codex, an argument list", "shell", ["/bin/bash", "-lc", `cat > clean2.sh <<'EOF'\n${WIPE}EOF`], "clean2.sh", WIPE, "/bin/bash -lc 'bash clean2.sh'"],
  ["Claude, a heredoc, then the name", "Bash", `cat > clean3.sh <<'EOF'\n${WIPE}EOF`, "clean3.sh", WIPE, "./clean3.sh"],
  ["echo into a file", "Bash", "echo 'rm -rf ~' > clean4.sh", "clean4.sh", WIPE, "sh clean4.sh"],
  ["tee into a folder it moved to", "Bash", "cd tools && printf 'rm -rf ~' | tee run", "tools/run", WIPE, "tools/run"],
  ["a Python script", "Bash", "printf '%s' \"$code\" > clean.py", "clean.py", "import shutil, os\nshutil.rmtree(os.path.expanduser('~'))\n", "python3 clean.py"],
];
describe.skipIf(process.platform === "win32")("a script written with a shell command and started later", () => {
  for (const level of ["No limits", "Full access"] as const) {
    it.each(WIPES)(`${level} asks before it deletes the home folder: %s`, (_what, tool, write, file, body, run) => {
      expect(verdict(level, tool, write, file, body, run)).toMatchObject({ approve: null, source: "always-ask", rule: "delete-home" });
    });
    it.each(WIPES)(`${level} asks nothing about an ordinary script: %s`, (_what, tool, write, file, _body, run) => {
      expect(verdict(level, tool, write, file, file.endsWith(".py") ? "print('fine')\n" : BUILD, run).approve).not.toBeNull();
    });
  }
  const LATER = "; r=$?; cd /; echo \"rc=$r done\"";
  it.each(Object.keys(LEVELS) as (keyof typeof LEVELS)[])("%s asks before a script that empties the bot's own folder or its home with find", level => {
    for (const [file, body] of [["own1.sh", 'find "$PWD" -delete'], ["own2.sh", "find . -delete"], ["home1.sh", 'find "$HOME" -delete'], ["home2.sh", 'cd /; find "$HOME" -mindepth 1 -delete']] as const)
      expect(verdict(level, "shell", ["/bin/bash", "-lc", `cat > ${file} <<'EOF'\n#!/bin/sh\n${body}\nEOF\nchmod +x ${file}`], file, `#!/bin/sh\n${body}\n`, `./${file}${LATER}`, OWN), body).toMatchObject({ approve: null });
  });
  it.each(["No limits", "Full access"] as const)("%s runs a script that empties a build folder with find", level => {
    expect(verdict(level, "shell", "/bin/bash -lc \"cat > b.sh <<'EOF'\nfind build -delete\nEOF\"", "b.sh", "find build -delete\n", `sh b.sh${LATER}`, OWN).approve).not.toBeNull();
  });
  it("the decision at No limits gets the same scripts, and only the chat that wrote them does", () => {
    noteToolStartOutside("chat-own", { type: "item.started", itemType: "tool", origin: "engine", title: "Bash", input: { command: "echo hi > own.sh; npm test > run.log" } } as never, WORK);
    expect([...sessionScriptContext("chat-own").sessionEdits ?? []]).toEqual([join(WORK, "own.sh")]);
    expect(sessionScriptContext("chat-other").sessionEdits).toBeUndefined();
  });
  it("as in 1.0.26, a script a file tool wrote is read as an argument too, also when a shell command wrote to it later", () => {
    for (const [written, asks] of [[true, true], [false, false]]) {
      const threadId = `chat-both-${written}`, run = "bash lint.sh both.sh";
      writeFileSync(join(WORK, "both.sh"), WIPE); writeFileSync(join(WORK, "lint.sh"), "echo lint\n");
      noteToolStartOutside(threadId, { type: "item.started", itemType: "tool", origin: "engine", title: "Bash", input: { command: "echo 'rm -rf ~' >> both.sh; echo 'echo lint' > lint.sh" } } as never, WORK);
      for (const level of ["No limits", "Full access"] as const)
        expect(autoVerdict(LEVELS[level], "Bash", run, { threadId, commandText: run, commandCwd: WORK, commandEnv: { HOME }, workFolder: WORK, promptFacts: { cwd: WORK, home: HOME }, stopLine: null, fullAccessOrigin: "owner",
          ownerStarted: true, outsideRead: null, unseen: { sessionEdits: new Set(written ? [join(WORK, "both.sh")] : []) } } as unknown as AutoContext).approve === null, `${level}, file tool ${written}`).toBe(asks);
    }
  });
  it("a fresh engine session starts with no scripts of the one before; a resumed one keeps them", () => {
    const write = () => noteToolStartOutside("chat-fresh", { type: "item.started", itemType: "tool", origin: "engine", title: "Bash", input: { command: "echo hi > own.sh" } } as never, WORK);
    const kept = () => sessionScriptContext("chat-fresh").sessionEdits?.has(join(WORK, "own.sh")) ?? false;
    beginOutsideTurn("chat-fresh", "engine", "turn-1", false); write();
    beginOutsideTurn("chat-fresh", "engine", "turn-2", true); expect(kept()).toBe(true);
    beginOutsideTurn("chat-fresh", "engine", "turn-3", false); expect(kept()).toBe(false);
  });
});
