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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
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
/** Per builder: its shell-prefix extglob segments and the unalias words it can push, in order. 2.1.319 adds ` NO_EQUALS`
 *  (flag tengu_goofy_church) and `which` before `unsetenv` (flag tengu_swirling_koala; `unsetenv` always). */
const BUILDERS: Record<string, { globs: string[]; unalias: string[][] }> = {
  "2.1.309": { globs: [SEG.extglob], unalias: [[], ["unsetenv"]] },
  "2.1.319": { globs: [SEG.extglob, NO_EQUALS], unalias: [["unsetenv"], ["which", "unsetenv"]] },
};

type Row = { name: string; segs: string[]; stdin: boolean };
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
  function call(row: Row): { status: number | null; stdout: string; stderr: string; flag: string } {
    const file = writeExecEnvFile(`execshape-${process.pid}-${++n}`, { HOME: proj, PATH: "/usr/bin:/bin", [BUN]: "--no-install" }, proj, BASH!, true);
    const command = [`source ${join(proj, "snapshot.sh")} 2>/dev/null || true`, ...row.segs, `eval 'pwd -P'${row.stdin ? " < /dev/null" : ""}`, `pwd -P >| ${join(proj, "cwd")}`].join(" && ");
    const out = spawnSync(BASH!, [wrapper, command], { env: { HOME: proj, PATH: "/usr/bin:/bin", MURAGE_EXEC_ENV_FILE: file, [EXEC_NONCE]: "a".repeat(32) }, encoding: "utf8" });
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
    expect(glob, "the CLI's shell-prefix extglob segment was not found").not.toBeNull();
    // A `${flag()}` in the template is either empty or one more option: both forms can be sent.
    const globs = [...new Set([glob![1].replace(/\$\{[^}]*\}/g, ""), glob![1].replace(/\$\{[^}]*\}/g, " NO_EQUALS")])].map(s => s.replace(/\\\\/g, "\\"));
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
