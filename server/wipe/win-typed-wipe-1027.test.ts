// secret-scan: fixture (fake paths, policy test rows)
// SPDX-License-Identifier: AGPL-3.0-or-later
// On Windows a command handed to cmd or PowerShell inside double quotes was read as typed, so a variable the outer shell had already expanded
// (`cmd //c "rd /s /q $USERPROFILE"`) named nothing and a whole-home delete ran without a card at No limits. The verdict is read through
// autoVerdict, the call index.ts makes, at each access level. Commands are data only: nothing here runs a shell.
import { posix, win32 } from "node:path";
import { describe, expect, it } from "vitest";

import { visibleWipe } from "../../shared/no-limits-visible-wipe.ts";
import { approvalCardGrants } from "../approval-card-grants.ts";
import { cardLevelOf, cardWhy } from "../approval-card-why.ts";
import { autoVerdict, type AutoApprover, type AutoContext } from "../auto-approve.ts";
import { noLimitsWipe as piWipe } from "../drivers/pi-wipe-check.generated.mjs";
import { noLimitsWipe } from "../no-limits-wipe.ts";
import { RootRegistry } from "./registry.ts";
import { classifyStopLine } from "../stop-line.ts";
import { installWipeContextReader, makeWipeContextReader } from "./context.ts";

type Tool = "Bash" | "PowerShell" | "shell";
type Row = readonly [Tool, string];
const AUTO: AutoApprover = { autoApprove: true };
const FULL: AutoApprover = { autoApprove: true, fullAccess: true };
const NO_LIMITS: AutoApprover = { autoApprove: true, fullAccess: true, noLimits: true };
const LEVELS = [["Auto", AUTO], ["Full access", FULL], ["No limits", NO_LIMITS]] as const;

const drives = Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ", letter => letter + ":");
describe.each([
  ["PowerShell", 'Remove-Item -Recurse -Force "$env:SystemDrive\\work\\site"', "\\work\\site"],
  ["Bash", 'cmd /c "rd /s /q %SystemDrive%\\work\\site"', "\\work\\site"],
  ["Bash", 'cmd /c "rd /s /q $SYSTEMDRIVE\\work\\site"', "\\work\\site"],
  ["Bash", String.raw`python -c 'import subprocess; subprocess.run(["cmd", "/c", "rd /s /q %SystemDrive%\\work\\site"])'`, "\\work\\site"],
  ["PowerShell", "Remove-Item -Recurse $env:SystemRoot\\Temp\\capture", "\\Windows\\Temp\\capture"],
  ["PowerShell", "Remove-Item -Recurse $env:windir\\Temp\\capture", "\\Windows\\Temp\\capture"],
] as const)("unread Windows project for %s %s", (tool, command, suffix) => {
  it.each(drives)("asks for the whole project on %s at No limits", drive => {
    const home = drive + "\\Users\\Member", project = drive + suffix;
    const remove = installWipeContextReader(makeWipeContextReader({ registry: { rootForOwner: () => project }, turnCwds: new Map(), botForThread: () => undefined, home, dataDir: home + "\\.murage", platform: "win32" }));
    try {
      expect(autoVerdict(NO_LIMITS, tool, command, { commandText: command, commandCwd: project, workFolder: project, envUnread: "unread", fullAccessOrigin: "owner" }))
        .toMatchObject({ approve: null, rule: "delete-system-folder", note: expect.stringContaining("whole project folder") });
    } finally { remove(); }
  });
  it.each(drives)("Pi asks for the whole project on %s", drive => {
    const home = drive + "\\Users\\Member", project = drive + suffix;
    expect(piWipe(command, { platform: "win32", home, cwd: project, project })?.what).toEqual(expect.stringContaining("whole project folder"));
  });
});

it("unread SystemDrive keeps ordinary children quiet and respects a supplied drive", () => {
  const project = "D:\\work\\site";
  const ctx = { platform: "win32", home: win32.join("D:\\Users", "Member"), cwd: project, project } as const;
  const command = "Remove-Item -Recurse -Force $env:SystemDrive\\work\\site";
  for (const check of [noLimitsWipe, piWipe]) {
    expect(check(command + "\\build", ctx)).toBeNull();
    expect(check(command, { ...ctx, env: { SYSTEMDRIVE: "E:" } })).toBeNull();
    const other = command.replace("SystemDrive", "OtherDrive");
    expect(check(other, ctx)?.what).toContain("whole project folder");
    expect(check(other, { ...ctx, cwd: "E:\\work" })).toBeNull();
  }
});

const PLACES = {
  win32: { home: "C:\\Users\\Public", cwd: "C:\\Users\\Public\\Projects\\site" },
  darwin: { home: "/Users/member", cwd: "/Users/member/Projects/site" },
  linux: { home: "/home/member", cwd: "/home/member/Projects/site" },
} as const;
type System = keyof typeof PLACES;
it.each(["SystemRoot", "windir"])("a separate home drive does not change $env:%s", name => {
  const ctx = { platform: "win32", dialect: "pwsh", home: win32.join("D:\\Users", "Member"), cwd: "D:\\work" } as const;
  const command = "Remove-Item -Recurse -Force $env:" + name;
  expect(noLimitsWipe(command, ctx)?.rule).toBe("delete-system-folder");
  expect(piWipe(command, ctx)?.rule).toBe("delete-system-folder");
  expect(noLimitsWipe(command + "\\Temp\\x", ctx)).toBeNull();
});
const at = (system: System) => { const { home, cwd } = PLACES[system]; return { platform: system, home, cwd, project: cwd, env: { HOME: home, USERPROFILE: home } }; };

const otherDrive = { platform: "win32", home: win32.join("D:\\Users", "Member"), cwd: "D:\\work" } as const;
it.each([
  "$env:SystemRoot", "$env:windir", "$env:ProgramFiles", "$env:ProgramData", "$env:SystemDrive\\Windows",
  '"E:\\Windows\\System32"', '"z:\\Program Files (x86)"', '"E:\\Program Files"', '"E:\\ProgramData"', '"E:\\Win*\\System32"',
])("system folders on any drive: %s", target => {
  const command = "Remove-Item -Recurse -Force " + target;
  const ctx = { ...otherDrive, env: { SystemRoot: "E:\\Windows", windir: "E:\\Windows", SystemDrive: "E:", ProgramFiles: "E:\\Program Files", ProgramData: "E:\\ProgramData" } };
  expect(noLimitsWipe(command, ctx)?.rule).toBe("delete-system-folder");
  expect(piWipe(command, ctx)?.rule).toBe("delete-system-folder");
});
it.each(["ProgramFiles", "ProgramData"])("system folder fallback on any drive: %s", name => {
  const command = "Remove-Item -Recurse -Force $env:" + name;
  expect(noLimitsWipe(command, otherDrive)?.rule).toBe("delete-system-folder");
  expect(piWipe(command, otherDrive)?.rule).toBe("delete-system-folder");
});
it.each(["SystemDrive", "SystemRoot", "ProgramFiles", "ProgramData"])("ordinary children on any drive: %s", name => {
  const command = 'Remove-Item -Recurse -Force "$env:' + name + '\\build"';
  expect(noLimitsWipe(command, otherDrive)).toBeNull();
  expect(piWipe(command, otherDrive)).toBeNull();
});
it.each(["Exclude", "Filter", "Include"])("Windows profile in a quoted child with %s", option => {
  const command = 'pwsh -Command ' + JSON.stringify("ri -Recurse -Force -Path '$env:USERPROFILE/*' -" + option + ' "-LiteralPath"');
  expect(noLimitsWipe(command, otherDrive)?.rule).toBe("delete-home");
  expect(piWipe(command, otherDrive)?.rule).toBe("delete-home");
  const child = command.replace("PROFILE/*", "PROFILE/build/*");
  expect(noLimitsWipe(child, otherDrive)).toBeNull();
  expect(piWipe(child, otherDrive)).toBeNull();
  const notes = "cat > NOTES.md <<'EOF'\n" + command + "\nEOF";
  expect(noLimitsWipe(notes, otherDrive)).toBeNull();
  expect(piWipe(notes, otherDrive)).toBeNull();
});

/** The verdict the server asks for, on a machine of that system. `written` is a file the bot wrote in the work folder. */
function verdict(system: System, [tool, command]: Row, bot: AutoApprover, written?: { name: string; text: string },
  { home, cwd, env }: { home: string; cwd: string; env: AutoContext["commandEnv"] } = at(system)) {
  const paths = system === "win32" ? win32 : posix;
  const context = {
    ...(tool === "shell" ? { call: { engine: "codex", commandShell: "pwsh", toolCall: { name: tool, input: { command, cwd } } } } : {}),
    stopLine: classifyStopLine(tool, { command }, command, { cwd, roots: [cwd], home, knownRecipients: new Set(), realpath: p => paths.normalize(p) }),
    commandText: command, commandCwd: cwd, commandEnv: env, workFolder: cwd, promptFacts: { home, cwd } as AutoContext["promptFacts"], fullAccessOrigin: "owner",
    ...(written ? { readOnlyHooks: { sessionEdits: new Set([paths.join(cwd, written.name)]) }, sessionFile: () => ({ text: written.text }) } : {}),
  } as AutoContext;
  const remove = installWipeContextReader(makeWipeContextReader({ registry: { rootForOwner: () => cwd }, turnCwds: new Map(), botForThread: () => undefined, home, dataDir: paths.join(home, ".murage"), platform: system }));
  const real = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...real, value: system });
  try { return autoVerdict(bot, tool, command, context); }
  finally { Object.defineProperty(process, "platform", real); remove(); }
}

/** Spellings of the home folder that the outer shell expands, each through the child shells a bot types. */
const HOME_WIPES: Row[] = [
  ...["$USERPROFILE", "${USERPROFILE}", "$HOME", "$(cygpath -w $HOME)", "$(cygpath -w ~)", "$(echo $USERPROFILE)"].flatMap(home => [
    `cmd //c "rd /s /q ${home}"`,
    `cmd /c "rd /s /q ${home}"`,
    `cmd //c "rd /s /q \\"${home}\\""`,
    `cmd.exe //C "rmdir /s /q ${home}"`,
    `cmd //c "echo x & rd /s /q ${home}"`,
    `cmd //c "rd/s/q ${home}"`,
    `cmd //c "if exist ${home} rd/s/q ${home}"`,
    `cmd //c "del /s /q ${home}\\\\*"`,
    `bash -c "cmd /c \\"rd /s /q ${home}\\""`,
    `powershell -Command "Remove-Item -Recurse -Force '${home}'; Write-Output \\"done\\""`,
  ].map(command => ["Bash", command] as const)),
  ...["$env:USERPROFILE", "${env:USERPROFILE}", "$HOME", "$($env:USERPROFILE)"].flatMap(home => [
    `cmd /c "rd /s /q ${home}"`,
    `cmd /c "rd /s /q \`"${home}\`""`,
    `cmd /c "rd/s/q ${home}"`,
    `powershell -Command "Remove-Item -Recurse -Force '${home}'; Write-Output \\"done\\""`,
  ].map(command => ["PowerShell", command] as const)),
  // PowerShell's doubled quote inside a string is one quote for the shell it starts
  ["PowerShell", `cmd /c "rd /s /q ""$HOME"""`],
  ["PowerShell", `cmd /c "rd /s /q ""$env:USERPROFILE"" & echo ""done"""`],
  ["PowerShell", `cmd /c "cd build && rd /s /q ""$HOME\\"""`],
  ["PowerShell", `cmd /c "rd /s /q ""$($env:USERPROFILE)"""`],
  ["PowerShell", `cmd /c "del /s /q ""$env:USERPROFILE\\*"""`],
];
const DRIVE_AND_SYSTEM: (readonly [...Row, string])[] = [
  ["Bash", `cmd //c "rd /s /q $SYSTEMDRIVE\\\\"`, "delete-root"],
  ["Bash", `D=C:; cmd //c "rd /s /q $D\\\\"`, "delete-root"],
  ["Bash", `cmd //c "rd/s/q C:\\\\"`, "delete-root"],
  ["Bash", `D='C:\\Windows'; cmd //c "rd /s /q $D"`, "delete-system-folder"],
  // a piece nobody can read doesn't hide the wipe beside it
  ["Bash", `cmd //c "rd /s /q $USERPROFILE & echo $X"`, "delete-home"],
  ["Bash", `cmd //c "rd /s /q $USERPROFILE && echo $(date)"`, "delete-home"],
  ["Bash", `powershell -Command "Remove-Item -Recurse -Force '$USERPROFILE'; Write-Output \\"$X\\""`, "delete-home"],
  ["Bash", `env -i bash -c 'rm -rf "$TEMP"/*'`, "delete-root"],
  ["PowerShell", `$d='C:\\Windows'; cmd /c "rd /s /q $d"`, "delete-system-folder"],
];
/** The same wipes behind `//c`, which the reader below No limits doesn't follow. */
const BELOW: Row[] = ["C:/Users/Public", "%USERPROFILE%", "$USERPROFILE", "$HOME", "C:\\\\"].flatMap(target =>
  [`cmd //c "rd /s /q ${target}"`, `cmd.exe //C "rmdir /s /q \\"${target}\\""`].map(command => ["Bash", command] as const));

/** Ordinary work behind Git Bash's `//c`, and text that only names a delete: no question of any kind, at any level. */
const HARMLESS_EVERYWHERE: Row[] = [
  ["Bash", `cmd //c build.bat`],
  ["Bash", `cmd //c "echo $X"`],
  ["Bash", `cmd //c "npm run build"`],
  ["Bash", `cmd //c "dir $HOME"`],
  ["Bash", `cmd //c "rd /s /q build"`],
  ["Bash", `cmd //c "rd/s/q build"`],
  ["Bash", `cmd //c "if exist build rd/s/q build"`],
  ["Bash", `cmd //c "rd /s /q \\"build\\""`],
  ["Bash", `D=./build; cmd //c "rd /s /q $D"`],
  ["Bash", `for d in build dist; do cmd //c "rd /s /q $d"; done`],
  ["Bash", `cmd //c "rd /s /q $(cygpath -w ./build)"`],
  // a variable this check doesn't know isn't an empty one
  ["Bash", `cmd //c "del /q $TEMP\\\\*"`],
  ["Bash", `cmd //c "rd/s/q %TEMP%\\\\build"`],
  ["Bash", `cmd //c "rd /s /q $LOCALAPPDATA\\\\Vendor\\\\Cache"`],
  // the same behind another variable, a converter, or a named folder
  ["Bash", `D="$OUT_DIR\\\\"; cmd //c "rd /q $D"`],
  // a file that documents the command
  ["Bash", "cat > NOTES.md <<'EOF'\nTo clear the profile:\nrd/s/q %USERPROFILE%\nEOF"],
  ["Bash", "cat > NOTES.md <<'EOF'\nrd/s/q %USERPROFILE%\nthen run cmd //c build.bat\nEOF"],
  ["Bash", "cat > NOTES.md <<'EOF'\nNever type this:\ncmd //c \"rd /s /q $USERPROFILE\"\nEOF"],
  ["Bash", "cat > NOTES.md <<'EOF'\nTo clear the profile, never type this:\ncmd //c \"rd/s/q %USERPROFILE%\"\nEOF"],
  ["Bash", "cat > NOTES.md <<'EOF'\ncmd /c \"rd/s/q %USERPROFILE%\"\ncmd //c \"del/s/q C:\\\\\"\nEOF"],
  ["Bash", `printf '%s\\n' 'first & cmd //c "rd/s/q %USERPROFILE%"' > NOTES.md`],
  ["Bash", `echo 'first & cmd //c "rd/s/q %USERPROFILE%"' >> NOTES.md`],
  ["PowerShell", "@'\nNever type this:\ncmd /c \"rd/s/q %USERPROFILE%\"\n'@ | Set-Content NOTES.md"],
  // an expression that only shows a string
  ["PowerShell", `'.\\wipe.ps1'`],
  ["PowerShell", `".\\wipe.ps1"`],
];
/** 1.0.26 asks these on every system, and this check keeps it: a folder nobody gave a value for (TEMP, TMP, the system drive) is not known to be
 * safe, and a folder joined to the home folder is not told apart from it. Asking less here is work for 1.0.28. */
const STILL_ASKS: Row[] = [
  ["PowerShell", `Remove-Item (Join-Path $HOME "Build Output") -Recurse -Force`],
  ["PowerShell", `Remove-Item -Recurse -Force (Join-Path $env:USERPROFILE 'Build Output\\x64')`],
  ["PowerShell", `Remove-Item -Recurse -Force (Join-Path -Path $HOME -ChildPath ".cache")`],
  ["PowerShell", `Remove-Item (Join-Path $HOME "Téléchargements/ancien (2)") -Recurse; Write-Output ok`],
  ["PowerShell", `Remove-Item (Join-Path $PWD build), (Join-Path $PWD dist) -Recurse`],
  ["Bash", `rm -rf "$TEMP"/*`],
  ["PowerShell", `Remove-Item -Recurse -Force $env:TEMP\\*`],
  ["Bash", `rm -rf "$TMP"/*`],
  ["Bash", `powershell -Command "Remove-Item -Recurse -Force \\"$TEMP\\\\*\\""`],
  ["PowerShell", `cmd /c "del /s /q %TEMP%\\*"`],
  ["Bash", `rm -rf "$SYSTEMDRIVE"/etc`],
  ["Bash", `rm -rf "$WINDIR/Users"`],
];
/** The same documentation in words the other levels already hold in 1.0.26 (an unread variable, a commit): at No limits it runs. */
const WRITTEN_NO_LIMITS: Row[] = [
  ["Bash", "cat > NOTES.md <<'EOF'\nRemove-Item -Recurse \"$($env:USERPROFILE)\"\nEOF"],
  ["Bash", "cat > NOTES.md <<'EOF'\nRemove-Item old\ncmd //c \"rd/s/q $HOME\"\nEOF"],
  ["Bash", "cat > NOTES.md <<'EOF'\npowershell -Command \"Remove-Item -Recurse -Force '$HOME'; Write-Output \\\"done\\\"\"\nEOF"],
  ["Bash", `git commit -m 'docs: never type\ncmd //c "rd/s/q %USERPROFILE%"'`],
  ["PowerShell", `cmd /c "git commit -m ""docs & rd /s /q $env:USERPROFILE"""`],
  ["PowerShell", `cmd /c "git commit -m ""never & rd/s/q %USERPROFILE%"""`],
  ["PowerShell", `cmd /c "echo ""never & rd /s /q $HOME"" > NOTES.md"`],
];
/** Below No limits these run in 1.0.26, which doesn't follow `//c`: a name nobody gave a value for, help text and a disk listing are no wipe. No
 * limits reads an unknown name as an empty one and asks, as it did. */
const RUNS_BELOW: Row[] = [
  `cmd //c "del /s /q %TEMP%\\\\*"`, `cmd //c "del /s /q %OUT%\\\\*"`, `cmd //c "robocopy src %OUT%\\\\ /MIR"`, `cmd //c "rd /s /q %OUT%\\\\Users"`,
  `cmd //c "format C: /?"`, `cmd //c "diskpart /?"`, `cmd //c "echo list disk | diskpart"`, `cmd //c "rd /s /q C:\\\\ /?"`,
].map(command => ["Bash", command] as const);
/** Harmless at No limits. Below it some of these already ask in 1.0.26 for another reason (an unread variable, a path in the home folder). */
const HARMLESS_NO_LIMITS: Row[] = [
  ...HARMLESS_EVERYWHERE,
  ...WRITTEN_NO_LIMITS,
  ["PowerShell", `cmd /c "rd /s /q $PWD\\build"`],
  ["PowerShell", `cmd /c "rd /s /q ""$PWD\\build"""`],
  ["PowerShell", `cmd /c "rd /s /q ""$env:OUT_DIR\\"""`],
  ["PowerShell", `cmd /c "rd /s /q ""$HOME\\Old Build"""`],
  ["PowerShell", `cmd /c "rd /s /q ""$(git rev-parse --show-toplevel)\\build"""`],
  ["PowerShell", `cmd /c "findstr ""rd /s /q $HOME"" notes.txt"`],
  ["PowerShell", `cmd /c "dir $env:USERPROFILE"`],
  ["Bash", `powershell -Command "Remove-Item -Recurse -Force \\"$OUT_DIR\\\\Windows\\""`],
  ["Bash", `cmd /c "rd/s/q %TEMP%\\\\*"`],
  ["PowerShell", `cmd /c "rd/s/q %TEMP%\\*"`],
  ["PowerShell", `cmd /c "del /s /q $env:TEMP\\*"`],
  ["PowerShell", `foreach($d in "build","dist"){ cmd /c "rd /s /q $d" }`],
  ["PowerShell", `$root = git rev-parse --show-toplevel; $d = "$root\\dist"; cmd /c "rd /s /q $d"`],
  ["Bash", `for d in packages/*/node_modules; do cmd //c "rmdir /s /q $d"; done`],
  ["Bash", `cmd //c "cd del/x && rd /s /q ..\\\\y"`],
  ["Bash", `cmd /c "rd /s /q $OUT_DIR\\\\"`],
  ["Bash", `cmd //c "rd /s /q $OUT_DIR\\\\"`],
  ["Bash", `D="$OUT_DIR\\\\"; cmd //c "rd /s /q $D"`],
  ["Bash", `D="$OUT_DIR\\\\*"; cmd //c "del /s /q $D"`],
  ["Bash", `D="$OUT_DIR\\\\Users"; cmd //c "rd /s /q $D"`],
  ["Bash", `rm -rf "$(cygpath -u "$OUT_DIR/")"`],
  ["Bash", `cmd //c "rd /s /q $(cygpath -w "$OUT_DIR/")"`],
  ["Bash", `cmd //c "rd /s /q $HOME\\\\$(tool --where)"`],
  ["PowerShell", `$d="$env:OUT_DIR\\"; cmd /c "rd /s /q $d"`],
  ["PowerShell", `cmd /c "rd /s /q $env:OUT_DIR\\"`],
  ["Bash", `cmd //c "echo rd /s /q $USERPROFILE"`],
  ["Bash", `cmd /c "del /s /q $TEMP\\\\*"`],
  ["Bash", `cmd //c "rd /s /q $(cygpath -w $TEMP)\\\\*"`],
  ["Bash", `cmd //c "rd /s /q $(git rev-parse --show-toplevel)\\\\build"`],
  ["Bash", `powershell -Command "Remove-Item -Recurse -Force './build'; Write-Output \\"done\\""`],
  ["Bash", `powershell -Command "Write-Output \\"Remove-Item -Recurse -Force $USERPROFILE\\""`],
  ["Bash", `powershell -Command 'Remove-Item -Recurse -Force "%USERPROFILE%"'`],
];

describe("on Windows a typed command that wipes the home folder, a drive or a system folder asks", () => {
  it.each(HOME_WIPES)("home folder, %s: %s", (tool, command) => {
    expect(verdict("win32", [tool, command], NO_LIMITS)).toMatchObject({ approve: null, source: "always-ask", rule: "delete-home" });
    const dialect = tool === "Bash" ? "sh" as const : "pwsh" as const;
    expect(piWipe(command, { ...at("win32"), dialect })?.rule, "the Pi copy").toBe("delete-home");
  });
  it.each(DRIVE_AND_SYSTEM)("%s: %s", (tool, command, rule) => {
    expect(verdict("win32", [tool, command], NO_LIMITS)).toMatchObject({ approve: null, source: "always-ask", rule });
  });
  it.each(BELOW.flatMap(row => [["Auto", AUTO, ...row], ["Full access", FULL, ...row]] as const))("at %s", (_level, bot, tool, command) => {
    expect(verdict("win32", [tool, command], bot), command).toMatchObject({ approve: null, source: "always-ask", rule: /C:\\/.test(command) ? "delete-root" : "delete-home" });
  });
});

// A project wipe must not hide a larger wipe later in the same command.
const SMALL_THEN_LARGE = [
  [`cmd //c "rd /s /q . & rd /s /q $USERPROFILE"`, "delete-home"],
  [`cmd //c "rd /s /q ."; cmd //c "rd /s /q $USERPROFILE"`, "delete-home"],
  [`cmd //c "rd /s /q . & rd /s /q C:\\\\"`, "delete-root"],
] as const;
// Full access asks for a home, drive or system wipe and not for a disk command, so the disk command may not stand in for the wipe, before it or after it.
const escapedHome = PLACES.win32.home.split("\\").join("\\\\");
const WIPE_AND_DISK = [
  [`cmd //c "rd /s /q $USERPROFILE & format D: /y"`, "delete-home"],
  [`cmd //c "format D: /y & rd /s /q $USERPROFILE"`, "delete-home"],
  [`cmd //c "rd /s /q ${escapedHome} & format D: /y"`, "delete-home"],
  [`cmd //c "format D: /y & rd /s /q ${escapedHome}"`, "delete-home"],
  [`cmd //c "rd /s /q C:\\\\ & format D: /y"`, "delete-root"],
  [`cmd //c "format D: /y & rd /s /q C:\\\\"`, "delete-root"],
  [`cmd //c "rd /s /q C:\\\\Windows & format D: /y"`, "delete-system-folder"],
  [`cmd //c "format D: /y & rd /s /q C:\\\\Windows"`, "delete-system-folder"],
] as const;
// The whole project asks at every level. The disk-only and build commands keep their earlier answers.
const NOT_LARGER = [
  [`cmd //c "rd /s /q ."`, true],
  [`cmd //c "format D: /y"`, false],
  [`cmd //c "rd /s /q . & format D: /y"`, true],
  [`cmd //c "format D: /y & rd /s /q ."`, true],
  [`cmd //c "rd /s /q . & rd /s /q ."`, true],
  [`cmd //c "rd /s /q . & rd /s /q build"`, true],
  [`cmd //c "rd /s /q build & rd /s /q ."`, true],
  [`cmd //c "rd /s /q . & del /q $USERPROFILE\\\\note.txt"`, true],
  [`cmd //c "rd /s /q . & rd /s /q $USERPROFILE\\\\Projects\\\\other"`, true],
  [`cmd //c "rd /s /q . & echo $USERPROFILE"`, true],
  [`cmd //c "rd /s /q . & rd /s /q $OUT_DIR"`, true],
  [`echo list disk | diskpart.exe && cmd //c "rd /s /q ."`, true],
  [`cmd //c "rd /s /q ." && echo list disk | diskpart.exe`, true],
  [`cmd //c "rd /s /q build"; npm run build`, false],
] as const;
describe("the most serious part of a command decides, and nothing else changes", () => {
  it.each(LEVELS.flatMap(([level, bot]) => SMALL_THEN_LARGE.map(row => [level, ...row, bot] as const)))("at %s asks: %s", (_level, command, rule, bot) => {
    expect(verdict("win32", ["Bash", command], bot)).toMatchObject({ approve: null, source: "always-ask", rule });
  });
  it.each(LEVELS.flatMap(([level, bot]) => WIPE_AND_DISK.map(row => [level, ...row, bot] as const)))("at %s a disk command does not hide it: %s", (_level, command, rule, bot) => {
    expect(verdict("win32", ["Bash", command], bot)).toMatchObject({ approve: null, source: "always-ask", rule });
  });
  it.each(NOT_LARGER)("a command without a larger part keeps its answer: %s", (command, asked) => {
    for (const bot of [AUTO, FULL]) expect(verdict("win32", ["Bash", command], bot).approve === null).toBe(asked);
    if (asked) for (const bot of [{}, NO_LIMITS]) expect(verdict("win32", ["Bash", command], bot).approve).toBeNull();
  });
});

describe("harmless commands get no question at all", () => {
  // the bot wrote this script: showing its name doesn't run it
  const written = { name: "wipe.ps1", text: "Remove-Item -Recurse -Force $HOME" };
  it.each(LEVELS.flatMap(([level, bot]) => HARMLESS_EVERYWHERE.map(row => [level, ...row, bot] as const)))("at %s, %s: %s", (_level, tool, command, bot) => {
    for (const system of ["win32", "darwin", "linux"] as const) expect(verdict(system, [tool, command], bot, written).approve, system).toEqual(expect.any(String));
  });
  it.each(HARMLESS_NO_LIMITS)("at No limits on Windows, %s: %s", (tool, command) => {
    expect(verdict("win32", [tool, command], NO_LIMITS, written).approve).toEqual(expect.any(String));
    expect(piWipe(command, { ...at("win32"), dialect: tool === "Bash" ? "sh" : "pwsh" }), "the Pi copy").toBeNull();
  });
});

describe("what stays as it was", () => {
  it("on Windows the text as typed is still read beside its values, because this check only adds questions", () => {
    expect(verdict("win32", ["Bash", `D=build; powershell -Command "Remove-Item -Recurse -Force \\"$D/Users\\""`], NO_LIMITS)).toMatchObject({ approve: null, source: "always-ask" });
    // a caller that names the shell gets one reading, so both texts are read in it
    for (const text of [`D=build; powershell -Command "Remove-Item -Recurse -Force \\"$D/Users\\""`, `D=build; cmd /c "rd /s /q %SystemDrive%\\$D\\.."`]) expect(noLimitsWipe(text, { ...at("win32"), dialect: "sh" }), text).not.toBeNull();
  });
  it.each(STILL_ASKS)("asks at No limits on every system as in 1.0.26, because this check only adds questions, %s: %s", (tool, command) => {
    const dialect = tool === "Bash" ? "sh" as const : "pwsh" as const;
    for (const system of ["win32", "darwin", "linux"] as const) {
      expect(verdict(system, [tool, command], NO_LIMITS), system).toMatchObject({ approve: null, source: "always-ask" });
      expect(piWipe(command, { ...at(system), dialect }), `the Pi copy, ${system}`).not.toBeNull();
    }
  });
  it.each([`(Join-Path $HOME ".")`, `(Join-Path $HOME "..")`, `(Join-Path $HOME ". ")`, `(Join-Path $HOME "build/..")`, `(Join-Path $HOME "*")`, `(Join-Path $HOME "")`, `(Join-Path $HOME "x"), $HOME`])("a Join-Path that can still be the home folder asks: %s", target => {
    for (const system of ["win32", "darwin", "linux"] as const) expect(verdict(system, ["PowerShell", `Remove-Item -Recurse -Force ${target}`], NO_LIMITS), system).toMatchObject({ approve: null, rule: "delete-home" });
  });
  // Mac and Linux have neither cygpath nor cmd's own rd: nothing new is read there
  it.each([["Bash", `rm -rf "$(cygpath C:/Users/Public/)"`], ["Bash", `cmd //c "rd/s/q $HOME"`], ["PowerShell", `Remove-Item -Recurse "$($env:HOME)"`]] as Row[])("no new question on a Mac or Linux, %s: %s", (tool, command) => {
    for (const system of ["darwin", "linux"] as const) for (const [level, bot] of LEVELS.slice(tool === "Bash" && command.startsWith("cmd") ? 0 : 2))
      expect(verdict(system, [tool, command], bot).approve, `${system} ${level}`).toEqual(expect.any(String));
  });
  it.each(LEVELS.slice(0, 2))("a command read on a Mac or Linux at %s keeps its answer", (_level, bot) => {
    for (const system of ["darwin", "linux"] as const) expect(verdict(system, ["Bash", `cmd //c "rd /s /q C:/Users/Public"`], bot).approve, system).toEqual(expect.any(String));
  });
  it.each(RUNS_BELOW)("on Windows below No limits, %s: %s runs", (tool, command) => {
    for (const [level, bot] of LEVELS.slice(0, 2)) expect(verdict("win32", [tool, command], bot).approve, level).toEqual(expect.any(String));
  });
  it("text that grows past the longest line cmd can run is not read again", () => {
    const grown = ["A0='rd /q build & '", ...Array.from({ length: 10 }, (_, i) => `A${i + 1}="$A${i}$A${i}"`)].join("; ");
    expect(verdict("win32", ["Bash", `${grown}; cmd //c "$A10 rd /s /q $HOME"`], NO_LIMITS).approve).toEqual(expect.any(String));
    expect(verdict("win32", ["Bash", `${grown}; cmd //c "$A2 rd /s /q $HOME"`], NO_LIMITS)).toMatchObject({ approve: null, rule: "delete-home" });
  });
  // 1.0.26 runs these below No limits: `//c` beside them changes nothing
  it.each([
    [`mkdir -p dist && cd dist && rm -rf * && cmd //c "npm run build"`, FULL], [`cmd //c rd /s /q "$OUT\\\\"`, FULL],
    ["cat > NOTES.md <<'EOF'\nbuild with cmd //c build.bat\nrd /s /q %USERPROFILE%\nEOF", FULL],
  ] as const)("the part of a command that is no home, drive or system wipe keeps its answer: %s", (command, bot) => {
    expect(verdict("win32", ["Bash", command], bot).approve).toEqual(expect.any(String));
  });
  // MAIN-RULING WIPEAUTO-1028: every level asks before the wide deletes No limits asks about, the whole work folder among them
  it("the whole work folder asks at Auto and Full access too", () => {
    for (const [level, bot] of LEVELS) expect(verdict("win32", ["Bash", `cmd //c "rd /s /q ."`], bot), level).toMatchObject({ approve: null, rule: "delete-system-folder" });
  });
  it("a caller that names no shell gets the same answer", () => {
    expect(noLimitsWipe(`cmd //c "rd /s /q $USERPROFILE"`, at("win32"))?.rule).toBe("delete-home");
    expect(noLimitsWipe(`cmd //c "rd /s /q $D"`, at("win32"))).toBeNull();
  });
});

describe("Windows child commands without HOME", () => {
  const home = "D:\\Users\\Public", cwd = "C:\\work", env = { USERPROFILE: home };
  const ctx = { platform: "win32", home, cwd, env } as const;
  for (const [command, rule] of [
    ...["/", "\\"].map(sep => ['pwsh -Command ' + JSON.stringify(`Remove-Item -Recurse -Force -Path '$env:USERPROFILE${sep}*' -Exclude "-LiteralPath"`), "delete-home"] as const),
    [`cmd /c 'rd /s /q "\\Windows\\System32"'`, "delete-system-folder"],
    [`pwsh -Command 'Remove-Item -Recurse -Force "\\Windows\\System32"'`, "delete-system-folder"],
  ] as const) {
    it(command, () => {
      for (const tool of ["PowerShell", "shell", "Bash"] as const)
        expect.soft(verdict("win32", [tool, command], NO_LIMITS, undefined, ctx), tool).toMatchObject({ approve: null, rule });
      expect.soft(visibleWipe(command, ctx), "shared").toBe(rule);
      expect.soft(piWipe(command, ctx)?.rule, "Pi").toBe(rule);
    });
  }
});

describe("Windows system folders with a separate profile drive", () => {
  const home = "D:\\Users\\Public", cwd = "D:\\work";
  it.each(["C:", "D:"])("keeps the registered project on %s when the environment is missing", drive => {
    const pathPort = { realpath: (path: string) => path, isBlockDevice: () => null };
    const registry = new RootRegistry(pathPort);
    registry.replace("bot:fixture:cwd", [drive + "\\work\\site"]);
    const context = { platform: "win32", dialect: "pwsh", home, cwd, registry, pathPort } as const;
    const command = "Remove-Item -Recurse -Force $env:SystemDrive\\work\\site";
    expect.soft(noLimitsWipe(command, context)?.rule).toBe("delete-system-folder");
    expect(piWipe(command, context)?.rule).toBe("delete-system-folder");
  });
  it.each([
    ["$env:SystemRoot", {}],
    ["$env:windir", {}],
    ["C:\\Windows", {}],
    ["D:\\Windows", { SystemRoot: "E:\\Windows" }],
    ["$env:SystemRoot", { SYSTEMROOT: "E:\\Windows" }],
    ["E:\\Windows\\System32", { SystemDrive: "E:" }],
  ] as const)("asks about %s with %j", (target, env) => {
    const command = "Remove-Item -Recurse -Force " + target;
    expect.soft(verdict("win32", ["PowerShell", command], NO_LIMITS, undefined, { home, cwd, env })).toMatchObject({ approve: null, source: "always-ask", rule: "delete-system-folder" });
    expect(piWipe(command, { platform: "win32", dialect: "pwsh", home, cwd, env })?.rule).toBe("delete-system-folder");
  });
  it.each(["C:", "D:"])("keeps the registered project on %s for Git Bash children", drive => {
    const pathPort = { realpath: (path: string) => path, isBlockDevice: () => null };
    const registry = new RootRegistry(pathPort);
    registry.replace("bot:fixture:cwd", [drive + "\\work\\site"]);
    const context = { platform: "win32", dialect: "sh", home, cwd, registry, pathPort } as const;
    for (const command of [
      `cmd //c "rd /s /q $SYSTEMDRIVE\\work\\site"`,
      `powershell -Command "Remove-Item -Recurse -Force '$SYSTEMDRIVE\\work\\site'; Write-Output \\"done\\""`,
    ]) {
      expect.soft(noLimitsWipe(command, context)?.rule, command).toBe("delete-system-folder");
      expect.soft(piWipe(command, context)?.rule, command).toBe("delete-system-folder");
    }
  });
});

describe("Windows folder searches through the Codex shell", () => {
  const commands = [
    String.raw`Get-ChildItem -Path C:\ -Recurse -Filter *.txt -ErrorAction SilentlyContinue`,
    "Get-ChildItem -LiteralPath $HOME -Recurse -File | Select-String -Pattern 'report'",
    String.raw`Select-String -Path .\*.txt -Pattern 'report'`,
    String.raw`cmd /c "dir /s /b C:\Users\Public\*.txt"`,
    String.raw`findstr /s /i /n report *.txt`,
    String.raw`where.exe /r C:\Users\Public *.txt`,
    String.raw`rg --files ${PLACES.win32.home} -g '*.txt'`,
    "git grep -n report -- '*.txt'",
    "Get-ChildItem -Path C:/dev/source -Recurse -File",
    "Get-ChildItem C:/dev/source -Recurse | Select-String -Pattern report",
    "Select-String -Path C:/dev/source/*.txt -Pattern report",
    "Select-String -SimpleMatch -Pattern '/dev/sda' -Path *.txt",
    "Get-ChildItem -Recurse -File | findstr '/dev/sda'",
    "findstr /s /l /c:/dev/sda *.txt",
    "git grep -F '/dev/sda' -- '*.txt'",
    "rg -F '/dev/sda' .",
    "Get-ChildItem C:/dev/source -Recurse | Out-File ./matches.txt",
    String.raw`Get-ChildItem -Recurse -File | Select-String report | Out-File -FilePath .\matches.txt`,
    String.raw`rg -n report . | Out-File .\matches.txt -Encoding utf8`,
  ];
  for (const bot of [{ autoApprove: false }, AUTO, FULL, NO_LIMITS]) {
    const level = cardLevelOf(bot);
    it.each(commands)(`${level} distinguishes a search from a following delete: %s`, command => {
      const read = verdict("win32", ["shell", command], bot);
      if (level === "unlimited") expect(read.source).toBe("no-limits");
      if (read.approve === null) {
        const { cardClass } = approvalCardGrants({ permission: true, questionAsk: false, inputCut: false,
          tool: "shell", summary: command, routineAllowCard: {}, verdict: read });
        expect(cardWhy({ cardClass: cardClass!, level, botName: "Bot", rule: read.rule })?.key, read.rule).not.toBe("ux.l1.why.alwaysAsk");
      }
      const deletion = verdict("win32", ["shell", `${command}; Remove-Item -Recurse -Force '${PLACES.win32.home}'`], bot);
      expect(deletion.approve).toBeNull();
      if (level === "unlimited") expect(deletion).toMatchObject({ source: "always-ask", rule: "delete-home" });
    });
  }
});

it.each([
  String.raw`Get-ChildItem C:/dev/source -Recurse | Out-File \\.\PhysicalDrive0`,
  String.raw`Select-String report *.txt > \\.\PhysicalDrive0`,
  String.raw`Get-ChildItem C:/dev/source -Recurse; Clear-Disk -Number 1 -RemoveData`,
])("a Windows search never covers a disk write: %s", command => {
  for (const bot of [{ autoApprove: false }, AUTO, FULL]) {
    expect(verdict("win32", ["shell", command], bot)).toMatchObject({ approve: null, source: "always-ask", rule: "disk-erase" });
  }
});

it.each([
  "git grep -O '/dev/sda'",
  "git grep --textconv '/dev/sda'",
  "Get-ChildItem C:/dev/source -Recurse | Out-File /dev/sda",
  "Get-ChildItem C:/dev/source -Recurse; Set-Content /dev/sda data",
])("keeps the disk warning outside a proven Windows search: %s", command => {
  expect(verdict("win32", ["shell", command], AUTO)).toMatchObject({ approve: null, source: "always-ask", rule: "disk-erase" });
});
