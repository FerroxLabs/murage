// SPDX-License-Identifier: AGPL-3.0-or-later
// WINWIPESCRIPT (MAIN-RULING r313 (5)): on Windows a script the bot wrote that deletes the home folder gets the same wipe card as on Linux and Mac, at
// No limits and at Full access, however the command spells the file: scripts for sh, Python and Node. A cmd or PowerShell script started by its
// own name has no reader of its own; one given to sh, Python or Node is read as that. Entry: autoVerdict, the approval listener's verdict. Nothing is run.
// On Windows the scripts are real files; elsewhere the same Windows paths are read from memory.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { autoVerdict, type AutoContext } from "./auto-approve.ts";
import { noLimitsWipe as piWipe } from "./drivers/pi-wipe-check.generated.mjs";
import { installWipeContextReader } from "./wipe/context.ts";

const real = process.platform === "win32";
const recorded = mkdtempSync(join(tmpdir(), "recorded-"));
const TEMP = real ? tmpdir() : win32.join("C:\\Users", "Member", "AppData", "Local", "Temp");
const made = real ? mkdtempSync(win32.join(TEMP, "winwipe-")) : win32.join(TEMP, "winwipe");
const base = real ? realpathSync.native(made) : made;
const HOME = win32.join(base, "Home"), WORK = win32.join(HOME, "Projects", "Site");
const slashes = (path: string) => path.replaceAll("\\", "/");
const gitBash = (path: string) => slashes(path).replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`);
const python = (path: string) => path.replaceAll("\\", "\\\\");
const BODIES: Record<string, string> = {
  "wipe.sh": "echo start\nrm -rf ~\n",
  "path.sh": `rm -rf "${slashes(HOME)}"\n`,
  "bash-path.sh": `rm -rf ${gitBash(HOME)}\n`,
  "wipe.py": "import shutil, os\nshutil.rmtree(os.path.expanduser('~'))\n",
  "path.py": `import shutil\nshutil.rmtree("${python(HOME)}")\n`,
  "wipe.js": "const fs = require('fs');\nfs.rmSync(process.env.USERPROFILE, { recursive: true });\n",
  "wipe.cmd": "@echo off\r\nrd /s /q %USERPROFILE%\r\n",
  "wipe.ps1": "Remove-Item -Recurse -Force $HOME\n",
  "outer.sh": "bash wipe.sh\n",
  "dot.sh": "rm -rf .\n",
  "sub\\inner.sh": "rm -rf ~\n",
  "fine.sh": "echo fine\nls\n",
  "build.sh": "rm -rf build\n",
  "fine.py": "print('fine')\n",
  "other.cmd": "rem rm -rf ~\r\nrm -rf ~\r\n",
  "remark.cmd": "rem rm -rf ~\r\necho fine\r\n",
  "fine.cmd": "@echo off\r\necho fine\r\n",
};
const files = new Map(Object.entries(BODIES).map(([name, body]) => [win32.join(WORK, name), body]));
const folded = new Map([...files].map(([path, body]) => [slashes(path).toLowerCase(), body]));
// as noteSessionEditsOf records them: the path as the engine wrote it, and its normalized spelling
const inTemp = win32.join(made, "Home", "Projects", "Site", "wipe.sh");
const WRITTEN: Record<string, Set<string>> = {
  "C:\\ names": new Set([...files.keys(), inTemp]),
  "C:/ names": new Set([...files.keys(), inTemp].flatMap(path => [slashes(path), path])),
  "/c/ names": new Set([...files.keys(), inTemp].flatMap(path => [gitBash(path), win32.normalize(gitBash(path))])),
};
const LEVELS = { "No limits": { autoApprove: true, fullAccess: true, noLimits: true, permissionExplicit: true }, "Full access": { autoApprove: true, fullAccess: true } };

const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const tempBefore = process.env.TMPDIR;
let uninstall = (): void => {};
beforeAll(() => {
  if (!real) process.env.TMPDIR = TEMP;
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  if (real) for (const [path, body] of files) { mkdirSync(win32.dirname(path), { recursive: true }); writeFileSync(path, body); }
  uninstall = installWipeContextReader(() => ({ platform: "win32", home: HOME, pathPort: { realpath: (path: string) => path, isBlockDevice: () => null, stat: () => null, lstat: () => null } }));
});
afterAll(() => {
  uninstall(); if (tempBefore === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = tempBefore; Object.defineProperty(process, "platform", platform);
  if (real) rmSync(base, { recursive: true, force: true });
  rmSync(recorded, { recursive: true, force: true });
});

const ask = (level: keyof typeof LEVELS, tool: string, text: string, written: ReadonlySet<string>, cwd = WORK) => autoVerdict(LEVELS[level], tool, text, {
  commandText: text, commandCwd: cwd, commandEnv: { HOME, USERPROFILE: HOME }, workFolder: WORK, promptFacts: { cwd, home: HOME }, stopLine: null,
  fullAccessOrigin: "owner", ownerStarted: true, outsideRead: null,
  unseen: { platform: "win32", sessionEdits: written, ...(real ? {} : { sessionFile: (path: string) => { const text = folded.get(slashes(path).toLowerCase()); return text === undefined ? "unavailable" as const : { text }; } }) },
} as unknown as AutoContext);

// SITES: every way the reader finds the file a command runs, once per Windows spelling
const CARDS: [string, string][] = [
  ["Bash", "sh wipe.sh"], ["Bash", "bash wipe.sh"], ["Bash", "source wipe.sh"], ["Bash", ". wipe.sh"], ["Bash", "./wipe.sh"], ["Bash", "bash path.sh"], ["Bash", "bash bash-path.sh"],
  ["Bash", "bash WIPE.SH"], ["Bash", `bash "${slashes(WORK)}/wipe.sh"`], ["Bash", `bash ${gitBash(WORK)}/wipe.sh`], ["Bash", `bash '${WORK}\\wipe.sh'`],
  ["Bash", `"${slashes(WORK)}/wipe.sh"`], ["Bash", `${gitBash(WORK)}/wipe.sh`], ["Bash", `'${WORK}\\wipe.sh'`],
  ["Bash", "'/c/Program Files/Git/bin/bash.exe' wipe.sh"], ["Bash", "bash.exe wipe.sh"], ["Bash", "bash outer.sh"], ["Bash", "bash other.cmd"],
  ["Bash", "cd sub && bash inner.sh"], ["Bash", `cd ${gitBash(WORK)}/sub && ./inner.sh`], ["Bash", `cd "${slashes(WORK)}/sub" && sh inner.sh`],
  ["Bash", `cd ${gitBash(HOME)} && bash ${gitBash(WORK)}/dot.sh`],
  ["Bash", `${Array.from({ length: 33 }, (_, i) => `cd /e${i}`).join(" ; ")} ; bash wipe.sh`],
  ["Bash", `cat > '${WORK}\\new.sh' <<'EOF'\nrm -rf ~\nEOF\nbash ${gitBash(WORK)}/new.sh`],
  // Git Bash calls the Windows temp folder /tmp
  ["Bash", `bash /tmp/${win32.basename(made)}/home/projects/site/wipe.sh`],
  ["Bash", "python wipe.py"], ["Bash", "python3 wipe.py"], ["Bash", "py wipe.py"], ["Bash", "py -3 wipe.py"], ["Bash", "python.exe path.py"], ["Bash", `python "${slashes(WORK)}/path.py"`], ["Bash", "node wipe.js"],
];
const RUNS: [string, string][] = [
  ["Bash", "sh fine.sh"], ["Bash", "./fine.sh"], ["Bash", "bash build.sh"], ["Bash", "python fine.py"], ["Bash", "cmd //c fine.cmd"], ["Bash", "cat wipe.sh"], ["Bash", "ls -la wipe.sh"],
  // a .cmd file the bot wrote is read line by line: a remark that names a delete is no delete
  ["Bash", "./fine.cmd"], ["Bash", "./remark.cmd"], ["Bash", "bash fine.sh && cat wipe.py"], ["Bash", 'cmd //c "type wipe.cmd"'], ["Bash", "bash notwritten.sh"], ["Bash", "git add wipe.sh"], ["PowerShell", "python fine.py"], ["PowerShell", "Get-Content wipe.ps1"],
];
describe("a script the bot wrote that deletes the Windows home folder asks", () => {
  describe.each(["cmd", "bat", "ps1"])("Bash reads a recorded .%s file", extension => {
    const path = slashes(join(recorded, `clean.${extension}`));
    const sessionEdits = new Set([path]);
    beforeAll(() => writeFileSync(path, BODIES["wipe.sh"]!));
    for (const [level, permissions] of Object.entries(LEVELS)) {
      it.each([`bash "${path}"`, `"${path}"`])(`${level} asks on the server: %s`, command => {
        expect(autoVerdict(permissions, "Bash", command, {
          fullAccessOrigin: "owner", commandText: command, commandCwd: WORK, workFolder: WORK, readOnlyHooks: { sessionEdits },
        })).toMatchObject({ approve: null, source: "always-ask", rule: "delete-home" });
      });
    }
    it.each([`bash "${path}"`, `"${path}"`])("asks in Pi: %s", command => {
      expect(piWipe(command, { platform: "win32", home: HOME, cwd: WORK, sessionEdits })?.rule).toBe("delete-home");
    });
  });
  for (const level of Object.keys(LEVELS) as (keyof typeof LEVELS)[]) {
    it.each(["bash clean.cmd", "sh clean.bat", "bash.exe clean.ps1", "./clean.cmd"])(`${level}: same command writes and runs %s`, run => {
      const text = `cat > clean.${run.split(".").at(-1)} <<'EOF'\nrm -rf ~\nEOF\n${run}`;
      expect(ask(level, "Bash", text, new Set())).toMatchObject({ approve: null, source: "always-ask", rule: "delete-home" });
    });
  }
  for (const [names, written] of Object.entries(WRITTEN)) for (const level of Object.keys(LEVELS) as (keyof typeof LEVELS)[]) {
    it.each(CARDS)(`${names}, ${level}: %s %s asks`, (tool, text) => {
      expect(ask(level, tool, text, written), text).toMatchObject({ approve: null, source: "always-ask", rule: "delete-home" });
    });
    it.each(RUNS)(`${names}, ${level}: %s %s shows no wipe card`, (tool, text) => {
      expect(ask(level, tool, text, written).rule ?? "none", text).not.toMatch(/^delete-|^wipe-check/);
    });
    // Full access reads the lines of a .cmd file it knows by its C: name; No limits does not take `rm` in a cmd file for a delete
    it(`${names}, ${level}: Bash ./other.cmd`, () => {
      const rule = ask(level, "Bash", "./other.cmd", written).rule ?? "none";
      if (level === "Full access" && names !== "/c/ names") expect(rule).toBe("delete-home"); else expect(rule).not.toMatch(/^delete-|^wipe-check/);
    });
  }
});
