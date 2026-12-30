// secret-scan: fixture
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 execshape: the W5 shape list covers every Bash command form the Claude Code builders it names can send through
// the shell prefix. Claude Code 2.1.319 pushes `{ \builtin unalias -- 'which'; ... }` before the `unsetenv` one, a shape
// 2.1.309 never sent: the thread's first Bash was refused `reason=unlisted shape=698364985` (1.0.24 and 1.0.25 Mac logs).
// Each row runs the REAL installed wrapper with bash, as the CLI's CLAUDE_CODE_SHELL_PREFIX is run, on the exact command
// string the builder produces (segment texts copied from buildExecCommand). The contract rows tie the versions named in the
// list's header to this table; the real-binary row reads the builder of the CLI the engine gate names
// (MURAGE_GATE_CLAUDE_BIN) and fails when its form is not listed.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { EXEC_NONCE, SHAPES_SOURCE, execFlagPath, installMurageExec, writeExecEnvFile } from "./murage-exec.ts";

const BASH = process.platform === "win32" ? null : existsSync("/bin/bash") ? "/bin/bash" : null;
const BUN = "__CLAUDE_CC_BUN_OPTIONS";

// buildExecCommand segments, in push order. P = a plain path (the builder's quoting leaves it bare), Q = one it quotes.
const SEG = {
  temp: (v: string) => `export TEMP=${v} TMP=${v}`,
  tmpdir: (v: string) => `{ [ -n "\${TMPDIR:-}" ] || export TMPDIR=${v}; }`,
  path: (v: string) => `export PATH="\${PATH:+$PATH:}"${v}`,
  bun: `{ \\builtin test -n "\${${BUN}-}" && \\builtin export BUN_OPTIONS="$${BUN}" && \\builtin unset -v ${BUN} || { \\builtin printf '%s\\n' 'Claude Code did not run this command: it could not set BUN_OPTIONS, which turns off automatic package installs in Bun. A read-only BUN_OPTIONS, or a CLAUDE_CODE_SHELL_PREFIX that drops the environment, can cause this.' >&2; \\builtin exit 126; }; }`,
  extglob: "{ shopt -u extglob || setopt NO_EXTENDED_GLOB NO_BARE_GLOB_QUAL; } >/dev/null 2>&1 || true",
  unalias: (word: string) => `{ \\builtin unalias -- '${word}'; \\builtin unset -f -- '${word}'; } >/dev/null 2>&1 || true`,
};
const NO_EQUALS = SEG.extglob.replace("NO_BARE_GLOB_QUAL;", "NO_BARE_GLOB_QUAL NO_EQUALS;");
const BUILTIN = String.raw`{ \builtin shopt -u extglob || \builtin setopt NO_EXTENDED_GLOB NO_BARE_GLOB_QUAL NO_BRACE_CCL NO_MAGIC_EQUAL_SUBST; } >/dev/null 2>&1 || true`;
const EQUALS = BUILTIN.replace("SUBST;", "SUBST NO_EQUALS;");
const RC_QUOTES = EQUALS.replace("NO_EQUALS", "NO_RC_QUOTES NO_EQUALS");
const FAILGLOB = RC_QUOTES.replace("extglob ", "extglob failglob ");
const FAILGLOB_NO_RC = EQUALS.replace("extglob ", "extglob failglob ");
const aliases = [["unsetenv"], ["which", "unsetenv"]];
/** Per builder: its shell-prefix extglob segments and the unalias words it can push, in order. 2.1.319 adds ` NO_EQUALS`
 *  (flag tengu_goofy_church) and `which` before `unsetenv` (flag tengu_swirling_koala; `unsetenv` always). */
const BUILDERS: Record<string, { globs: string[]; unalias: string[][] }> = {
  "2.1.309": { globs: [SEG.extglob], unalias: [[], ["unsetenv"]] },
  "2.1.319": { globs: [SEG.extglob, NO_EQUALS], unalias: aliases },
  "2.1.323": { globs: [BUILTIN, EQUALS], unalias: aliases },
  "2.1.332": { globs: [RC_QUOTES], unalias: aliases },
  "2.1.358": { globs: [FAILGLOB, FAILGLOB_NO_RC], unalias: aliases },
};

type Row = { name: string; segs: string[]; stdin: boolean; group?: boolean; winPwd?: boolean; snapshot?: string };
function rows(extglob: string, unaliasSets: string[][], dirs: { p: string; q: string }): Row[] {
  const out: Row[] = [];
  const opt = (label: string, make: (v: string) => string) => [[label + "-", null], [label + "P", make(dirs.p)], [label + "Q", make(`'${dirs.q}'`)]] as const;
  for (const [t, temp] of opt("temp", SEG.temp))
    for (const [d, tmp] of opt("tmpdir", SEG.tmpdir))
      for (const [p, path] of opt("path", SEG.path))
        for (const bun of [false, true])
          for (const words of unaliasSets)
            for (const stdin of [true, false]) {
              const segs = [temp, tmp, path, bun ? SEG.bun : null, extglob, ...words.map(SEG.unalias)].filter((s): s is string => s !== null);
              out.push({ name: `${t} ${d} ${p} bun${bun ? "+" : "-"} unalias[${words.join(",")}] stdin${stdin ? "+" : "-"}`, segs, stdin });
            }
  return out;
}

describe.skipIf(!BASH)("1.0.25 execshape: Claude Code builder forms run through the real wrapper", () => {
  let proj: string;
  let wrapper: string;
  let n = 0;
  beforeAll(() => {
    proj = realpathSync.native(mkdtempSync(join(tmpdir(), "execshape-")));
    mkdirSync(join(proj, "a b"));
    wrapper = installMurageExec();
  });
  afterAll(() => rmSync(proj, { recursive: true, force: true }));

  /** One Bash tool call: the snapshot `source` the CLI puts first, the builder segments, `eval '<pwd -P>'`, the cwd file. */
  function call(row: Row, env = {}, commandText = "pwd -P", noLimits = false, inherited = {}): { status: number | null; stdout: string; stderr: string; flag: string } {
    const file = writeExecEnvFile(`execshape-${process.pid}-${++n}`, { HOME: proj, PATH: "/usr/bin:/bin", [BUN]: "--no-install", ...env }, proj, BASH!, !noLimits);
    const evaluate = `eval '${commandText}'${row.stdin ? " < /dev/null" : ""}`;
    const pwd = `pwd -P >| ${join(proj, "cwd")}`;
    const command = [`source ${row.snapshot ?? join(proj, "snapshot.sh")} 2>/dev/null || true`, ...row.segs,
      row.group ? `{ ${evaluate}; }` : evaluate,
      row.winPwd ? `{ case \${PWD-} in /?|/?/*|//*) false;; esac && pwd -PW 2>/dev/null >| ${join(proj, "cwd")} || ${pwd}; }` : pwd].join(" && ");
    const out = spawnSync(BASH!, [noLimits ? installMurageExec(true) : wrapper, command], { env: { HOME: proj, PATH: "/usr/bin:/bin", MURAGE_EXEC_ENV_FILE: file, [EXEC_NONCE]: "a".repeat(32), ...inherited }, encoding: "utf8" });
    const flag = existsSync(execFlagPath(file)) ? readFileSync(execFlagPath(file), "utf8") : "";
    return { status: out.status, stdout: out.stdout.trim(), stderr: out.stderr.trim(), flag };
  }
  const dirs = () => ({ p: proj, q: join(proj, "a b") });

  for (const [version, { globs, unalias }] of Object.entries(BUILDERS)) {
    it(`${version}: every builder form (TEMP x TMPDIR x PATH x BUN x setopt x unalias x stdin) runs in the turn folder, never refused`, () => {
      const table = globs.flatMap(glob => rows(glob, unalias, dirs()));
      const results = table.map(row => ({ name: row.name, ...call(row) }));
      const bad = results.filter(r => r.status !== 0 || r.flag !== "" || r.stdout !== proj);
      expect(bad.map(r => `${r.name}: status=${r.status} ${r.flag.trim()} ${r.stderr.slice(0, 120)}`)).toEqual([]);
      expect(results.length).toBe(54 * globs.length * unalias.length * 2);
    });
  }

  it("the 1.0.24/1.0.25 Mac refusal (2.1.319, `which` + `unsetenv`, stdin from /dev/null) runs and leaves no flag", () => {
    const row: Row = { name: "mac", segs: [SEG.extglob, SEG.unalias("which"), SEG.unalias("unsetenv")], stdin: true };
    const result = call(row);
    expect({ status: result.status, flag: result.flag, stdout: result.stdout }).toEqual({ status: 0, flag: "", stdout: proj });
  });

  // The executable path, its -f probe and PATH must all name the same Claude guard.
  const guard = (dir: string) => "{ { \\builtin test -x DIR/rm && PATH=\"/bin:${PATH-}\" DIR/rm -f >/dev/null && \\builtin test -x /bin/sh && \\builtin export PATH=DIR\"${PATH:+:$PATH}\" && \\builtin shopt -s checkhash; } 2>/dev/null || :; }".replaceAll("DIR", dir);
  it.each(["plain", "with spaces"])("Mac 2.1.358 rm guard (%s) runs in the turn folder", name => {
    const dir = join(proj, name, "rm-guard", "a".repeat(32));
    const seg = guard(dir);
    const setup = name === "plain" ? seg : seg.replaceAll(dir + "/rm ", "'" + dir + "/rm' ").replace("PATH=" + dir, "PATH='" + dir + "'");
    const result = call({ name: "mac", segs: [FAILGLOB, ...aliases[1]!.map(SEG.unalias), setup], stdin: true }, { CLAUDE_CONFIG_DIR: join(proj, name) });
    expect(result).toEqual({ status: 0, stdout: proj, stderr: "", flag: "" });
  });
  it.each(["'\"'\"'", "'\\''"])("a settings folder with an apostrophe (%s) keeps the snapshot out and checks the guard", escape => {
    const root = join(proj, "owner's settings");
    mkdirSync(root, { recursive: true });
    const snapshot = join(root, "snapshot.sh");
    writeFileSync(snapshot, "exit 17\n");
    const quote = (path: string) => "'" + path.replaceAll("'", escape) + "'";
    const dir = join(root, "rm-guard", "a".repeat(32));
    const setup = guard(dir).replaceAll(dir + "/rm ", quote(dir + "/rm") + " ").replace("PATH=" + dir, "PATH=" + quote(dir));
    const row = { name: "mac", snapshot: quote(snapshot), segs: [FAILGLOB, ...aliases[1]!.map(SEG.unalias), setup], stdin: true };
    expect(call(row, { CLAUDE_CONFIG_DIR: root })).toEqual({ status: 0, stdout: proj, stderr: "", flag: "" });
    expect(call(row, { CLAUDE_CONFIG_DIR: proj }).status).toBe(126);
  });
  it("a different executable cannot take the place of the rm probe", () => {
    const setup = guard(join(proj, ".claude/rm-guard", "a".repeat(32))).replace(/ [^ ]+ -f >/, " /bin/true -f >");
    const result = call({ name: "wrong", segs: [FAILGLOB, ...aliases[1]!.map(SEG.unalias), setup], stdin: true });
    expect([result.status, result.stdout]).toEqual([126, ""]);
  });
  // The Mac's grep reads GREP_OPTIONS from the environment, a current GNU grep does not: this one does on every computer.
  it.each(["-v", "--color=always"])("a search option from the owner's shell (%s) does not change which form counts as listed", option => {
    const inherited = { GREP_OPTIONS: option, "BASH_FUNC_grep%%": '() { command grep $GREP_OPTIONS "$@"; }' };
    const listed = [FAILGLOB, ...aliases[1]!.map(SEG.unalias)];
    const altered = [FAILGLOB, ...aliases[1]!.map(SEG.unalias), "{ \\builtin true; }"]; // only the shape list refuses this one
    expect(call({ name: "listed", segs: listed, stdin: true }, {}, "pwd -P", false, inherited)).toEqual({ status: 0, stdout: proj, stderr: "", flag: "" });
    const refused = call({ name: "altered", segs: altered, stdin: true }, {}, "pwd -P", false, inherited);
    expect([refused.status, refused.stdout]).toEqual([126, ""]);
  });
  it("Claude's rm guard cannot get ahead of Murage's wipe check", () => {
    const dir = join(proj, ".claude/rm-guard", "b".repeat(32)), shim = join(proj, "shim");
    mkdirSync(dir, { recursive: true });
    mkdirSync(shim);
    for (const [folder, text] of [[dir, "other"], [shim, "checked"]]) {
      writeFileSync(join(folder, "rm"), `#!/bin/bash
[ "$1" = -f ] || echo ${text}
`, { mode: 0o755 });
    }
    const result = call({ name: "guard", segs: [FAILGLOB, ...aliases[1]!.map(SEG.unalias), guard(dir)], stdin: true },
      { MURAGE_WIPE_GUARD: join(proj, "guard"), PATH: shim + ":/usr/bin:/bin" }, "rm example", true);
    expect([result.status, result.stdout]).toEqual([0, "checked"]);
  });

  const library = "{ 'eval' 'case \":${LD_LIBRARY_PATH:-/}:\" in *[:\\;[:cntrl:]][!/]*) __cc_lib_rest=\"${LD_LIBRARY_PATH}:\"; __cc_lib_kept=; __cc_lib_drop=; while :; do case \"$__cc_lib_rest\" in '\"'\"''\"'\"') break;; esac; __cc_lib_size=${#__cc_lib_rest}; __cc_lib_entry=\"${__cc_lib_rest%%[:;[:cntrl:]]*}\"; __cc_lib_rest=\"${__cc_lib_rest#\"$__cc_lib_entry\"?}\"; case $((${#__cc_lib_rest} < __cc_lib_size)) in 0*) __cc_lib_drop=1; break;; esac; case \"$__cc_lib_entry\" in /*|'\"'\"'$ORIGIN'\"'\"'|'\"'\"'$ORIGIN/'\"'\"'*|'\"'\"'${ORIGIN}'\"'\"'|'\"'\"'${ORIGIN}/'\"'\"'*) __cc_lib_kept=\"${__cc_lib_kept:+${__cc_lib_kept}:}$__cc_lib_entry\";; *) __cc_lib_drop=1;; esac; done; case \"$__cc_lib_drop\" in '\"'\"''\"'\"') ;; *) ( LD_LIBRARY_PATH= ) 2>/dev/null && LD_LIBRARY_PATH=\"${__cc_lib_kept:-/dev/null/none}\";; esac; unset -v __cc_lib_rest __cc_lib_kept __cc_lib_entry __cc_lib_size __cc_lib_drop;; esac' 2>/dev/null || :; }";
  it.each([library, library.replaceAll("[:cntrl:]", "")])("Linux library setup runs before the approved command %#", setup => {
    const result = call({ name: "linux", segs: [FAILGLOB, ...aliases[1]!.map(SEG.unalias), setup], stdin: true });
    expect(result).toEqual({ status: 0, stdout: proj, stderr: "", flag: "" });
  });

  it("a change inside the quoted Linux setup cannot change folder or start the command", () => {
    const result = call({ name: "unknown", segs: [FAILGLOB, ...aliases[1]!.map(SEG.unalias), library.replace("case ", "cd /; case ")], stdin: true });
    expect([result.status, result.stdout, result.flag]).toEqual([126, "", expect.stringContaining("reason=unlisted")]);
  });

  it.each([false, true])("Git Bash with a grouped eval and native cwd=%s runs once in the turn folder", winPwd => {
    const result = call({ name: "git", segs: [SEG.temp("'/c/Example Folder'"), FAILGLOB, ...aliases[1]!.map(SEG.unalias)], stdin: true, group: true, winPwd });
    expect(result).toEqual({ status: 0, stdout: proj, stderr: "", flag: "" });
  });

  it("contract: every Claude Code version the list header names has its builder forms in this table, and no other", () => {
    const header = SHAPES_SOURCE.split("\n").filter(line => line.startsWith("#")).join("\n");
    expect([...new Set(header.match(/\b2\.\d+\.\d+\b/g) ?? [])].sort()).toEqual(Object.keys(BUILDERS).sort());
  });

  it("contract: an unlisted form is still refused (the floor is not loosened)", () => {
    const row: Row = { name: "three", segs: [SEG.extglob, SEG.unalias("which"), SEG.unalias("unsetenv"), SEG.unalias("which")], stdin: true };
    const result = call(row);
    expect({ status: result.status, flag: result.flag.replace(/shape=\d+/, "shape=N") }).toEqual({ status: 126, flag: "reason=unlisted shape=N\n" });
  });

  // Engine gate: the CLI it names (e.g. MURAGE_GATE_CLAUDE_BIN=<2.1.319 install>) must not send an unlisted form.
  const cli = process.env.MURAGE_GATE_CLAUDE_BIN;
  it.skipIf(!cli)("contract (real CLI): the gate CLI's builder forms are all listed", () => {
    const text = readFileSync(cli!, "latin1");
    const glob = /CLAUDE_CODE_SHELL_PREFIX\)return["`](\{[^"`]*extglob[^"`]*)["`]/.exec(text);
    // Native builds pool the literal fragments separately from the bytecode.
    const pooled = text.includes(String.raw`{ \builtin shopt -u extglob failglob`) && text.includes(String.raw` || \builtin setopt NO_EXTENDED_GLOB NO_BARE_GLOB_QUAL NO_BRACE_CCL NO_MAGIC_EQUAL_SUBST `) && text.includes("NO_RC_QUOTES NO_EQUALS") && text.includes("NO_EQUALS; } >/dev/null 2>&1 || true");
    expect(Boolean(glob || pooled), "the CLI's shell-prefix extglob segment was not found").toBe(true);
    // A `${flag()}` in the template is either empty or one more option: both forms can be sent.
    const globs = pooled ? [FAILGLOB, FAILGLOB_NO_RC] : [...new Set([glob![1].replace(/\$\{[^}]*\}/g, ""), glob![1].replace(/\$\{[^}]*\}/g, " NO_EQUALS")])].map(s => s.replace(/\\\\/g, "\\"));
    // Unalias words: literal `unalias -- '<w>'` segments and the builder's word list (`["unsetenv",...]`).
    const words = new Set<string>();
    for (const m of text.matchAll(/unalias -- '([a-z]+)'/g)) words.add(m[1]);
    for (const m of text.matchAll(/=\[((?:"[a-z]+",)*"unsetenv"(?:,"[a-z]+")*)\];function/g)) for (const w of m[1].match(/[a-z]+/g)!) words.add(w);
    const ordered = [...words].sort((a, b) => (a === "unsetenv" ? 1 : b === "unsetenv" ? -1 : a.localeCompare(b)));
    expect(ordered, "the CLI's unalias words were not found").toContain("unsetenv");
    const sets = ordered.map((_, i) => ordered.slice(i));
    const bad: string[] = [];
    for (const g of globs)
      for (const row of rows(g, sets, dirs())) {
        const r = call(row);
        if (r.status !== 0 || r.flag !== "") bad.push(`${row.name} [${g.slice(0, 40)}]: status=${r.status} ${r.flag.trim()}`);
      }
    expect(bad).toEqual([]);
  });
});
