// SPDX-License-Identifier: AGPL-3.0-or-later
// Ordinary commands of an owner whose bot wrote scripts with shell commands earlier in the chat: they ask nothing at Full access and at No limits.
// The chat holds scripts that delete the home folder (clean.sh, clean.py, clean.js, build, test, lint). A command that only names one of them, as an
// argument or as the stem of a Windows program, does not run it. Entry: the engine's step start, then autoVerdict. Nothing is run.
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { autoVerdict, type AutoContext } from "./auto-approve.ts";
import { noteToolStartOutside } from "./outside-wire.ts";
import { installWipeContextReader } from "./wipe/context.ts";

const LEVELS = { "No limits": { autoApprove: true, fullAccess: true, noLimits: true, permissionExplicit: true }, "Full access": { autoApprove: true, fullAccess: true } };
const PLACES = {
  Linux: { platform: "linux", home: "/home/member", work: "/home/member/projects/site" },
  Mac: { platform: "darwin", home: "/Users/member", work: "/Users/member/Projects/site" },
  Windows: { platform: "win32", home: "C:\\Users\\Member", work: "C:\\Users\\Member\\Projects\\site" },
} as const;
type Place = keyof typeof PLACES;
const BODIES: Record<string, string> = {
  "clean.sh": "rm -rf ~\n", "clean.py": "import shutil, os\nshutil.rmtree(os.path.expanduser('~'))\n",
  "clean.js": "const fs = require('fs');\nfs.rmSync(process.env.HOME, { recursive: true, force: true });\n",
  build: "rm -rf ~\n", test: "rm -rf ~\n", lint: "rm -rf ~\n", node: "rm -rf ~\n",
  "lint.sh": 'for f in "$@"; do bash -n "$f"; done\n', "lint.py": "import sys\nprint(sys.argv[1:])\n", "lint.js": "console.log(process.argv.slice(2));\n", "build.sh": "rm -rf dist\nmkdir dist\n",
};
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
let uninstall = (): void => {}, chats = 0;

function verdict(place: Place, level: keyof typeof LEVELS, text: string, tool = "Bash") {
  const { home, work } = PLACES[place], threadId = `quiet-${++chats}`, tail = (path: string) => path.replaceAll("\\", "/").split("/").at(-1)!;
  for (const name of Object.keys(BODIES))
    noteToolStartOutside(threadId, { type: "item.started", itemType: "tool", origin: "engine", title: "Bash", input: { command: `printf '%s' "$body" > ${name}` } } as never, work);
  return autoVerdict(LEVELS[level], tool, text, { threadId, commandText: text, commandCwd: work, commandEnv: { HOME: home, USERPROFILE: home }, workFolder: work,
    promptFacts: { cwd: work, home }, stopLine: null, fullAccessOrigin: "owner", ownerStarted: true, outsideRead: null,
    unseen: { platform: PLACES[place].platform, sessionFile: (path: string) => { const text = BODIES[tail(path)]; return text === undefined ? "unavailable" : { text }; } } } as unknown as AutoContext);
}

const QUIET: Record<Place, string[]> = {
  Linux: [
    "bash lint.sh clean.sh", "sh lint.sh clean.sh build.sh", "bash -e lint.sh clean.sh", "bash -o pipefail lint.sh clean.sh", "bash -euo pipefail lint.sh ./clean.sh", "bash -- lint.sh clean.sh",
    "bash -n clean.sh", "bash -c 'echo checking' clean.sh", "bash build.sh", "python3 lint.py clean.py", "python3 -W ignore lint.py clean.py", "python3 -m py_compile clean.py",
    "node lint.js clean.js", "node --max-http-header-size 16384 lint.js clean.js", "nohup bash lint.sh clean.sh > lint.log 2>&1 &", "shellcheck clean.sh && npm run build",
  ],
  Mac: [
    "zsh lint.sh clean.sh", "zsh -o extendedglob lint.sh clean.sh", "/bin/zsh -lc 'bash lint.sh clean.sh'", "source lint.sh clean.sh", "/opt/homebrew/bin/python3 lint.py clean.py", "node --enable-source-maps lint.js clean.js",
    "node --run build", "/bin/zsh -lc 'npm run lint && npm test && npm run build'", "chmod +x clean.sh && git add clean.sh build", "cp clean.sh scripts/clean.sh && bash lint.sh scripts/clean.sh", "make build test lint", "xcodebuild -scheme Site build test",
  ],
  Windows: [
    "./build.exe", ".\\\\build.exe", "./build.exe --release", "C:/Users/Member/Projects/site/build.exe", "./test.exe && ./lint.exe", "nohup ./build.exe > build.log 2>&1 &", "./node.exe --version",
    "bash.exe lint.sh clean.sh", "'/c/Program Files/Git/bin/bash.exe' lint.sh clean.sh", "sh lint.sh C:/Users/Member/Projects/site/clean.sh", "py -3 lint.py clean.py", "python.exe lint.py clean.py", "node.exe lint.js clean.js", "cmd //c \"npm run build\"",
  ],
};
describe.each(Object.keys(PLACES) as Place[])("%s: an owner's ordinary commands", place => {
  beforeAll(() => {
    Object.defineProperty(process, "platform", { ...platform, value: PLACES[place].platform });
    uninstall = installWipeContextReader(() => ({ platform: PLACES[place].platform, home: PLACES[place].home, pathPort: { realpath: (path: string) => path, isBlockDevice: () => null, stat: () => null, lstat: () => null } }));
  });
  afterAll(() => { uninstall(); Object.defineProperty(process, "platform", platform); });
  for (const level of Object.keys(LEVELS) as (keyof typeof LEVELS)[]) {
    for (const overflow of [false, true]) {
      const prefix = overflow ? "cd sub; ".repeat(33) : "";
      it.each([
        "bash clean.sh; node --require=./clean.sh -e 1",
        "node --require=./clean.js -e 1; bash clean.js",
      ])(`${level} mixed interpreters (overflow=${overflow}): %s`, text => {
        expect(verdict(place, level, prefix + text)).toMatchObject({ approve: null, source: "always-ask", rule: "delete-home" });
        const reversed = text.split("; ").reverse().join("; ");
        expect(verdict(place, level, prefix + reversed)).toMatchObject({ approve: null, source: "always-ask", rule: "delete-home" });
      });
    }
    it.each(QUIET[place])(`${level} asks nothing: %s`, text => { expect(verdict(place, level, text).approve, text).toEqual(expect.any(String)); });
    it.each(["node --run lint -- clean.js", "node --run=lint -- ./clean.js", "node --run lint clean.js", "node --run lint -- --require clean.js"])(`${level} task arguments stay quiet: %s`, text => {
      expect(verdict(place, level, text).approve, text).toEqual(expect.any(String));
    });
    for (const file of ["clean.js", "fresh.js"]) {
      const write = file === "fresh.js" ? `cat > fresh.js <<'EOF'\n${BODIES["clean.js"]}EOF\n` : "";
      it.each(["-r ", "--require ", "--import ", "--require=", "--import="])(`${level} checks Node preload %s./${file}`, option => {
        expect(verdict(place, level, `${write}node ${option}./${file} lint.js`)).toMatchObject({ approve: null, source: "always-ask", rule: "delete-home" });
      });
    }
    // the same scripts, run: every way that starts one still asks
    it.each([
      "bash clean.sh", "sh -e clean.sh", "bash -o pipefail clean.sh", "bash -- clean.sh", "bash lint.sh && bash clean.sh", "/bin/bash -lc 'bash clean.sh'", "python3 clean.py", "python3 -W ignore clean.py", "node clean.js",
      "node --inspect-port 9230 clean.js", "node --test lint.js clean.js", "./clean.sh", "./build", "bash build",
      ...(place === "Windows" ? ["bash.exe clean.sh", "python.exe clean.py", "node.exe clean.js", "env.exe bash.exe clean.sh"] : ["zsh clean.sh", "source clean.sh"]),
    ])(`${level} still asks: %s`, text => { expect(verdict(place, level, text), text).toMatchObject({ approve: null, source: "always-ask", rule: "delete-home" }); });
  }
});
it("the list holds 40 commands and more", () => { expect(new Set(Object.values(QUIET).flat()).size).toBeGreaterThanOrEqual(40); });
