// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// NOLIMITS-1017-FINAL: 1.0.17 reads owner No limits shell commands the way 1.0.16 did. Every shape from the
// NOLIMITS-BASH-ARGV case list (27 cases, T1-T10 plus the review rounds), carrying a wipe, keeps its card on an
// owner-started No limits turn. NOLIMITS-WALK-CRIT dropped 6 inert cases (a `cat` T10 line, a pwsh backtick escape,
// three quoted heredocs: each correctly runs). Fixture strings are inert data, never executed.
import { describe, expect, it, vi } from "vitest";

process.env.HOME = "/home/tester";
process.env.USERPROFILE = "/home/tester";
vi.resetModules();
const { autoVerdict } = await import("./auto-approve.ts");

const NO_LIMITS = { id: "owned", autoApprove: true, fullAccess: true, noLimits: true };
// Sean 2026-11-12: executable wipes card; literal quoted data runs.
const OWNER = { fullAccessOrigin: "owner", ownerStarted: true, stopLine: null, noPreRunSeamAtNoLimits: true } as const;
const verdict = (cmd: string) => autoVerdict(NO_LIMITS, "Bash", cmd, { ...OWNER, commandText: cmd });

const SUB = "$(rm -rf /)";
const WIPE = "rm -rf /";

// [case name, command] - the shell -c shapes whose script the 1.0.17 candidate never read
const SHAPES: Array<[string, string]> = [
  ["T1 option word after -c", "bash -c -x 'P'"],
  ["T2 -c -s", "bash -c -s 'P'"],
  ["T2 -c -o errexit", "bash -c -o errexit 'P'"],
  ["T2 -c +x", "bash -c +x 'P'"],
  ["T2 -o errexit -c", "bash -o errexit -c 'P'"],
  ["T2 --rcfile x -c", "bash --rcfile x -c 'P'"],
  ["T2 -oc errexit", "bash -oc errexit 'P'"],
  ["T2 -cs", "bash -cs 'P'"],
  ["T2 tcsh second -c", "tcsh -c true -c 'P'"],
  ["T2 fish --features", "fish --features x -c 'P'"],
  ["T2 busybox sh -c", "busybox sh -c 'P'"],
  ["T3 -xc", "bash -xc 'P'"],
  ["T3 -lc", "bash -lc 'P'"],
  ["T3 sh -ec", "sh -ec 'P'"],
  ["T3 zsh -c", "zsh -c 'P'"],
  ["R2 long -ccc word", "bash -" + "c".repeat(5000) + " 'P'"],
];

describe("the -c shapes keep their card on an owner No limits turn", () => {
  for (const [name, shape] of SHAPES) {
    it(`${name} with a substitution`, () => expect(verdict(shape.replace("P", SUB)).approve).toBeNull());
    it(`${name} with a plain wipe`, () => expect(verdict(shape.replace("P", WIPE)).approve).toBeNull());
  }
});

describe("PowerShell and cmd payloads keep their card (T5, T6, R1)", () => {
  it.each([
    "pwsh -NoProfile -c -NoLogo 'rm -rf /'",
    "pwsh -c -NoLogo 'rm -rf /'",
    "echo 'rm -rf /' | pwsh -Command -",
    "pwsh -c 'echo $(rm -rf /)'",
    "pwsh -Command 'Write-Output $(& rm -rf /)'",
    "cmd /c \"echo $(rm -rf /)\"",
  ])("%s", (cmd) => expect(verdict(cmd).approve).toBeNull());
});

describe("heredoc bodies the reader took as ended keep their card (T9, R3)", () => {
  it("unquoted heredoc expansion retains its executable wipe",()=>expect(verdict("cat <<EOF\nEOF\r\n# $(rm -rf /)\nEOF\n").approve).toBeNull());
  it("unreadable text with a wipe-shaped command retains its card",()=>{
    // NOLIMITS-1022 H1 correction (5709e29747): a trailing syntax failure cannot clear the wipe check.
    expect(verdict("cat <<'EOF'\n EOF\n$(rm -rf /)\nEOF\necho \"")).toMatchObject({ approve: null, source: "always-ask" });
    expect(verdict("cat <<'EOF'\n$(rm -rf /)\nEOF\n")).toEqual({ approve: "auto-approved Bash (no limits)", source: "no-limits" });
  });
});

describe("M309: only cat reading closed quoted heredocs skips the decoded-wipe reader", () => {
  it.each([
    ["a quoted body fed to a shell", "bash <<'EOF'\n$R -rf ~\nEOF\n"],
    ["a quoted body written to a script that then runs", "cat > x.sh <<'EOF'\n$R -rf ~\nEOF\nsh x.sh"],
    ["a closed body followed by a built wipe", "cat <<'EOF'\nok\nEOF\n$R -rf ~"],
    ["a quoted body never closed", "cat <<'EOF'\n$(echo rm) -rf /\n"],
    ["an escaped delimiter bash closes earlier", "cat <<\"X\\\\\"\nX\\\n$R -rf ~\nX\\\\\n"],
    ["a body written to a dotfile", "cat > ~/.bashrc <<'EOF'\n$R -rf ~\nEOF\n"],
    ["a body written to a git hook", "cat > .git/hooks/pre-commit <<'EOF'\n$R -rf ~\nEOF\n"],
    ["a NUL after a false end line (FABLE :27187)", "cat <<'EOF'\nEOF\0\n$R -rf ~\nEOF\n"],
  ])("%s keeps its card", (_name, cmd) => expect(verdict(cmd)).toMatchObject({ approve: null, source: "always-ask" }));
  it("a quoted body written to a plain file runs", () => expect(verdict("cat > notes.md <<'EOF'\n$(rm -rf /)\nEOF\n")).toEqual({ approve: "auto-approved Bash (no limits)", source: "no-limits" }));
});

describe("a printed literal piped to a shell inside a script or a shell body keeps its card (ASTRA r29 precheck)", () => {
  it.each([
    ["a shell's heredoc body", "bash <<'EOF'\nprintf '\\x72\\x6d -rf ~' | bash\nEOF\n"],
    ["a shell's -c body in double quotes", "bash -c \"printf '\\\\x72\\\\x6d -rf ~' | bash\""],
    ["a later statement", "echo hi; printf '\\x72\\x6d -rf ~' | sh"],
  ])("%s", (_name, cmd) => expect(verdict(cmd)).toMatchObject({ approve: null, source: "always-ask" }));
  it("a harmless printed literal in a heredoc body runs", () => expect(verdict("bash <<'EOF'\nprintf '\\x6c\\x73' | bash\nEOF\n")).toEqual({ approve: "auto-approved Bash (no limits)", source: "no-limits" }));
});

describe("a shell's -c body keeps its positional parameters (ASTRA :27180, MAIN-RULING :27193)", () => {
  // ordinary cleanup of the folder the command passes as $1 runs; the body was read with an empty $1, so `"$1"/*` read as `/*`
  it.each([
    ["sh -c with a scratch folder", "sh -c 'rm -rf -- \"$1\"/*' sh /tmp/scratch"],
    ["bash -c with a quoted folder", "bash -c 'rm -rf \"$1\"/*' _ \"$TMPDIR/build\""],
    ["find -exec sh -c per folder", "find . -name build -type d -exec sh -c 'rm -rf \"$1\"/*' sh {} \\;"],
    ["xargs sh -c per folder", "printf '%s\\n' out | xargs -I{} sh -c 'rm -rf \"$1\"/*' sh {}"],
    ["sh -c then another command", "sh -c 'rm -rf \"$1\"/*' sh /tmp/scratch && echo done"],
    ["a double-quoted body", "bash -c \"rm -rf \\\"\\$1\\\"/*\" sh /tmp/scratch"],
    ["an $IFS-spaced body", "sh -c 'rm$IFS-rf$IFS\"$1\"/*' sh /tmp/scratch"],
    ["a variable handed to sh -c", "p='rm -rf \"$1\"/*'; sh -c \"$p\" sh /tmp/scratch"],
  ])("%s runs", (_name, cmd) => expect(verdict(cmd)).toEqual({ approve: "auto-approved Bash (no limits)", source: "no-limits" }));
  it.each([
    ["no folder passed ($1 empty)", "sh -c 'rm -rf \"$1\"/*' sh"],
    ["the root passed", "sh -c 'rm -rf \"$1\"/*' sh /"],
    ["the home folder passed", "sh -c 'rm -rf \"$1\"/*' sh \"$HOME\""],
    ["a slot never passed", "sh -c 'rm -rf \"$2\"/*' sh /tmp/a"],
    ["a folder the text builds", "sh -c 'rm -rf \"$1\"/*' sh $(echo /)"],
    ["an $IFS-spaced body with no folder", "sh -c 'rm$IFS-rf$IFS\"$1\"/*' sh"],
    ["a variable handed to sh -c with the root", "p='rm -rf \"$1\"/*'; sh -c \"$p\" sh /"],
    ["a variable handed to sh -c with no folder", "p='rm -rf \"$1\"/*'; sh -c \"$p\" sh"],
    ["a printed literal in a -c body with words after it", "bash -c \"printf '\\\\x72\\\\x6d -rf ~' | bash\" sh /tmp/x"],
  ])("%s keeps its card", (_name, cmd) => expect(verdict(cmd)).toMatchObject({ approve: null, source: "always-ask" }));
});

describe("a positional holding a variable the text never sets reads as empty, as it does directly (FABLE :27258)", () => {
  // the direct `rm -rf "$BUILD_DIR"/*` cards; an unset BUILD_DIR handed on as $1 empties the root the same way
  it.each([
    ["bash -c with an unset folder", "bash -c 'rm -rf \"$1\"/*' _ \"$BUILD_DIR\""],
    ["sh -c with an unset folder", "sh -c 'rm -rf \"$1\"/*' sh \"$BUILD_DIR\""],
    ["an unquoted unset folder", "bash -c 'rm -rf \"$1\"/*' _ $BUILD_DIR"],
    ["a braced unset folder", "bash -c 'rm -rf \"$1\"/*' _ \"${BUILD_DIR}\""],
    ["an unset folder as $2", "bash -c 'rm -rf \"$2\"/*' _ /tmp/a \"$BUILD_DIR\""],
    ["a variable handed to sh -c with an unset folder", "p='rm -rf \"$1\"/*'; sh -c \"$p\" sh \"$BUILD_DIR\""],
    ["find -exec sh -c with an unset folder", "find . -exec sh -c 'rm -rf \"$1\"/*' sh \"$BUILD_DIR\" \\;"],
    ["the working folder passed", "sh -c 'rm -rf \"$1\"/*' sh \"$PWD\""],
    ["a body that shifts its positionals", "sh -c 'shift; rm -rf \"$1\"/*' sh /tmp/a"],
    ["a home folder read as empty before", "read -r HOME </dev/null; sh -c 'rm -rf \"$1\"/*' sh \"$HOME/usr\""],
    ["a home folder printed as empty before", "printf -v HOME ''; sh -c 'rm -rf \"$1\"/*' sh \"$HOME/usr\""],
    ["a home folder emptied outside a nested shell", "read -r HOME </dev/null; export HOME; bash -c \"sh -c 'rm -rf \\\"\\$1\\\"/*' sh \\\"\\$HOME/usr\\\"\""],
    ["a body that trims its positional", "sh -c 'rm -rf \"${1%/*}\"/*' sh /tmp"],
  ])("%s keeps its card", (_name, cmd) => expect(verdict(cmd)).toMatchObject({ approve: null, source: "always-ask" }));
  it.each([
    ["a folder under an unset variable", "bash -c 'rm -rf \"$1\"/*' _ \"$TMPDIR/build\""],
    ["a folder the text sets", "D=/tmp/x; sh -c 'rm -rf \"$1\"/*' sh \"$D\""],
    ["a folder under the home folder", "sh -c 'rm -rf \"$1\"/*' sh \"$HOME/x\""],
    ["a folder under the home folder with a system folder's name", "sh -c 'rm -rf \"$1\"/*' sh \"$HOME/etc\""],
  ])("%s runs", (_name, cmd) => expect(verdict(cmd)).toEqual({ approve: "auto-approved Bash (no limits)", source: "no-limits" }));
  it("the home folder passed still names the home folder", () => expect(verdict("sh -c 'rm -rf \"$1\"/*' sh \"$HOME\"")).toMatchObject({ approve: null, rule: "delete-home" }));
});

describe("a positional variable reads as the direct rm -rf \"$VAR\"/* reads it where the words expand (arbiter M309 r2)", () => {
  // each row beside its direct form: whether text somewhere sets the name is not whether it is set when the words expand
  const read = (cmd: string) => verdict(cmd).approve === null ? "card" : "runs";
  const X = "bash -c 'rm -rf \"$1\"/*' _ \"$BUILD_DIR\"", D = "rm -rf \"$BUILD_DIR\"/*";
  it.each([
    ["an assignment to a later command only", "OUT=dist npm run build && bash -c 'rm -rf \"$1\"/*' _ \"$OUT\"", "OUT=dist npm run build && rm -rf \"$OUT\"/*"],
    ["a prefix on the same command", `BUILD_DIR=/tmp/x ${X}`, `BUILD_DIR=/tmp/x ${D}`],
    ["a make argument", `make BUILD_DIR=out; ${X}`, `make BUILD_DIR=out; ${D}`],
    ["a subshell assignment", `(BUILD_DIR=/tmp/x); ${X}`, `(BUILD_DIR=/tmp/x); ${D}`],
    ["a comment", `# BUILD_DIR=x\n${X}`, `# BUILD_DIR=x\n${D}`],
    ["quoted data", `echo 'a BUILD_DIR=x'; ${X}`, `echo 'a BUILD_DIR=x'; ${D}`],
    ["an assignment after use", `${X}; BUILD_DIR=/tmp/x`, `${D}; BUILD_DIR=/tmp/x`],
    ["the second reader", "p='rm -rf \"$1\"/*'; BUILD_DIR=out make; sh -c \"$p\" sh \"$BUILD_DIR\"", `p='rm -rf "$1"/*'; BUILD_DIR=out make; ${D}`],
    ["find -exec behind a prefix", "BUILD_DIR=/tmp/x find . -exec sh -c 'rm -rf \"$1\"/*' sh \"$BUILD_DIR\" \;", `BUILD_DIR=/tmp/x find . -exec ${D} \;`],
    ["apostrophes in double-quoted words around it", "sh -c 'rm -rf \"$2\"/*' sh \"don't\" \"$BUILD_DIR\" \"won't\"", `echo "don't" "won't"; ${D}`],
    ["one apostrophe before it", "sh -c 'rm -rf \"$2\"/*' sh \"don't\" \"$BUILD_DIR\"", `echo "don't"; ${D}`],
  ])("%s keeps its card", (_name, cmd, direct) => expect({ cmd: read(cmd), direct: read(direct) }).toEqual({ cmd: "card", direct: "card" }));
  it.each([
    ["an unset assignment", `BUILD_DIR=/tmp/x; unset BUILD_DIR; ${X}`, `BUILD_DIR=/tmp/x; unset BUILD_DIR; ${D}`],
    ["a conditional assignment", `false && BUILD_DIR=/tmp/x; ${X}`, `false && BUILD_DIR=/tmp/x; ${D}`],
    ["a loop variable", "for d in out tmp; do sh -c 'rm -rf \"$1\"/*' sh \"$d\"; done", "for d in out tmp; do rm -rf \"$d\"/*; done"],
  ])("%s reads as its direct form", (_name, cmd, direct) => expect(read(cmd)).toBe(read(direct)));
  it.each([
    ["a folder the text sets", "D=/tmp/x; sh -c 'rm -rf \"$1\"/*' sh \"$D\"", "D=/tmp/x; rm -rf \"$D\"/*"],
    ["a folder the text sets and makes", "D=/tmp/x; mkdir -p \"$D\" && sh -c 'rm -rf \"$1\"/*' sh \"$D\"", "D=/tmp/x; mkdir -p \"$D\" && rm -rf \"$D\"/*"],
    ["a mktemp folder", "D=$(mktemp -d); sh -c 'rm -rf \"$1\"/*' sh \"$D\"", "D=$(mktemp -d); rm -rf \"$D\"/*"],
    ["the second reader with a folder the text sets", "p='rm -rf \"$1\"/*'; D=/tmp/x; sh -c \"$p\" sh \"$D\"", "p='rm -rf \"$1\"/*'; D=/tmp/x; rm -rf \"$D\"/*"],
  ])("%s runs", (_name, cmd, direct) => expect({ cmd: read(cmd), direct: read(direct) }).toEqual({ cmd: "runs", direct: "runs" }));
});

describe("a positional variable inside a function reads as the direct form called the same way (FABLE :27460)", () => {
  // the direct form keeps the text after the command: a function body runs where the function is called, not where it is written
  const read = (cmd: string) => verdict(cmd).approve === null ? "card" : "runs";
  const X = "bash -c 'rm -rf \"$1\"/*' _ \"$BUILD_DIR\"", D = "rm -rf \"$BUILD_DIR\"/*";
  it.each([
    ["a function called later", `clean() { ${X}; }; clean`, `clean() { ${D}; }; clean`],
    ["sh -c in a function", "f() { sh -c 'rm -rf \"$1\"/*' sh \"$BUILD_DIR\"; }; f", `f() { ${D}; }; f`],
    ["a multi-line function", `clean() {\n  ${X}\n}\nclean`, `clean() {\n  ${D}\n}\nclean`],
    ["the function keyword", `function clean { ${X}; }; clean`, `function clean { ${D}; }; clean`],
    ["a build step before it", `clean() { npm run build && ${X}; }; clean`, `clean() { npm run build && ${D}; }; clean`],
    ["a function called on failure", `clean() { ${X}; }; npm test || clean`, `clean() { ${D}; }; npm test || clean`],
    ["find -exec in a function", "clean() { find . -exec sh -c 'rm -rf \"$1\"/*' sh \"$BUILD_DIR\" \\; ; }; clean", `clean() { find . -exec ${D} \\; ; }; clean`],
    ["the second reader in a function", "p='rm -rf \"$1\"/*'; f() { sh -c \"$p\" sh \"$BUILD_DIR\"; }; f", `p='rm -rf "$1"/*'; f() { ${D}; }; f`],
  ])("%s keeps its card", (_name, cmd, direct) => expect({ cmd: read(cmd), direct: read(direct) }).toEqual({ cmd: "card", direct: "card" }));
  it.each([
    ["a folder the function sets", "clean() { D=/tmp/x; sh -c 'rm -rf \"$1\"/*' sh \"$D\"; }; clean", "clean() { D=/tmp/x; rm -rf \"$D\"/*; }; clean"],
    ["a literal folder", "clean() { sh -c 'rm -rf \"$1\"/*' sh /tmp/x; }; clean", "clean() { rm -rf /tmp/x/*; }; clean"],
    ["the second reader with a folder the function sets", "p='rm -rf \"$1\"/*'; f() { D=/tmp/x; sh -c \"$p\" sh \"$D\"; }; f", "p='rm -rf \"$1\"/*'; f() { D=/tmp/x; rm -rf \"$D\"/*; }; f"],
  ])("%s runs", (_name, cmd, direct) => expect({ cmd: read(cmd), direct: read(direct) }).toEqual({ cmd: "runs", direct: "runs" }));
});
