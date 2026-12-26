// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The guard on a Mac names bash in POSIX mode itself instead of going through /bin/sh, which starts that same bash in that
// same mode. Every row runs one command under both starts and compares all of it: exit code, both output streams, what the
// real tool got (arguments, folder and environment) and what Murage was asked. On a Mac both are the first lines as shipped
// and as installed; elsewhere (no such /bin/sh) bash is started as "sh", which is what a Mac's /bin/sh does.
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { wipeShimStart } from "./shim-start.ts";

const SHIPPED = new URL("./shim/", import.meta.url).pathname, mac = process.platform === "darwin", BASH = "/bin/bash";
const shipped = "#!/bin/sh\necho kept\n";

describe("the first line of the installed guard", () => {
  it("names bash in POSIX mode on a Mac and changes nothing else", () => {
    expect(wipeShimStart(shipped, "darwin", process.execPath)).toBe(`#!${process.execPath} --posix\necho kept\n`);
  });
  it.each(["linux", "win32"] as const)("stays as shipped on %s", platform => { expect(wipeShimStart(shipped, platform, process.execPath)).toBe(shipped); });
  it("stays /bin/sh on a Mac without that bash, or when it cannot be started: never no guard", () => {
    expect(wipeShimStart(shipped, "darwin", "/fixture/no/bash")).toBe(shipped);
    expect(wipeShimStart(shipped, "darwin", import.meta.dirname + "/shim/README.md")).toBe(shipped);
  });
  it("leaves the two libraries alone", () => {
    for (const name of ["guard-lib.sh", "guard-request.sh"]) { const text = readFileSync(join(SHIPPED, name), "utf8"); expect(wipeShimStart(text, "darwin", process.execPath)).toBe(text); }
  });
  it.skipIf(process.platform === "win32")("is on every tool of the installed copy, which stays private and runnable", async () => {
    const { installWipeGuardShim } = await import("../drivers/murage-exec.ts");
    const target = installWipeGuardShim({ "mkfs.fixturefs": "/fixture/mkfs.fixturefs" });
    const line = mac ? "#!/bin/bash --posix" : "#!/bin/sh", tools = readdirSync(target).filter(name => statSync(join(target, name)).isFile() && readFileSync(join(SHIPPED, "guard.sh"), "utf8").slice(10) === readFileSync(join(target, name), "utf8").split("\n").slice(1).join("\n"));
    expect(tools).toEqual(expect.arrayContaining(["dd", "diskutil", "guard.sh", "mkfs", "mkfs.fixturefs", "mv", "rm", "rmdir", "shred", "wipefs"]));
    for (const name of tools) { expect(readFileSync(join(target, name), "utf8").split("\n")[0], name).toBe(line); expect(statSync(join(target, name)).mode & 0o777, name).toBe(0o755); }
  });
});

const root = realpathSync(mkdtempSync(join(tmpdir(), "wg-start-")));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const TOOLS = ["rm", "rmdir", "mv", "dd", "shred", "wipefs", "mkfs", "mkfs.ext4", "diskutil"];
let made = 0;
/** One folder with a guarded place in it. The real tools and the client only write down what they got; nothing is removed. */
function place(answer: number, guardText?: (text: string) => string) {
  const dir = join(root, `p${++made}`), tree = join(dir, "tree"), log = join(dir, "log"), tools = join(dir, "tools");
  for (const folder of [tree, join(tree, "a"), join(tree, "b"), join(dir, "other"), tools]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(tree, "keep"), "x"); writeFileSync(join(dir, "other", "file"), "x");
  const recorder = `#!/bin/sh\n{ printf 'real %s' "\${0##*/}"; printf ' <%s>' "$@"; printf ' in %s\\n' "$PWD"; env | grep -v '^_=' | LC_ALL=C sort; } >> '${log}'\nprintf 'out\\n'; printf 'err\\n' >&2; exit 37\n`;
  for (const tool of TOOLS) writeFileSync(join(tools, tool), recorder, { mode: 0o755 });
  writeFileSync(join(dir, "client"), `#!/bin/sh\n{ printf client; printf ' <%s>' "$@"; printf '\\n'; } | sed -E 's/"id":"[^"]*"/"id":"-"/' >> '${log}'\nexit ${answer}\n`, { mode: 0o755 });
  const text = JSON.stringify({ v: 1, socket: join(dir, "s"), threadId: "t", token: "k", roots: ["/", tree], client: [join(dir, "client"), "x"], realTools: Object.fromEntries(TOOLS.map(tool => [tool, join(tools, tool)])), off: false });
  writeFileSync(join(dir, "guard.json"), guardText ? guardText(text) : text, { mode: 0o600 });
  return { dir, tree, tools, log };
}
type Place = ReturnType<typeof place>;
/** The shim folder under one of the two starts. */
function shimWith(start: "sh" | "bash", dir: string): string {
  const shim = join(dir, `shim-${start}`);
  if (!existsSync(shim)) {
    cpSync(SHIPPED, shim, { recursive: true, dereference: true });
    if (mac && start === "bash") for (const tool of TOOLS) writeFileSync(join(shim, tool), wipeShimStart(readFileSync(join(shim, tool), "utf8")));
    for (const tool of TOOLS) chmodSync(join(shim, tool), 0o755);
  }
  return shim;
}
function run(start: "sh" | "bash", at: Place, tool: string, args: string[], env: NodeJS.ProcessEnv, cwd: string) {
  // the same path under both starts, so an answer that names the shim's own folder is the same too
  const from = shimWith(start, at.dir), shim = join(at.dir, "shim");
  rmSync(shim, { recursive: true, force: true }); rmSync(at.log, { force: true }); cpSync(from, shim, { recursive: true });
  const all = { PATH: `${shim}:${at.tools}:/usr/bin:/bin`, MURAGE_WIPE_GUARD: join(at.dir, "guard.json"), HOME: at.dir, ...env }, file = join(shim, tool);
  const result = mac ? spawnSync(file, args, { cwd, env: all, encoding: "utf8" })
    : start === "sh" ? spawnSync(BASH, [file, ...args], { argv0: "sh", cwd, env: all, encoding: "utf8" }) : spawnSync(BASH, ["--posix", file, ...args], { cwd, env: all, encoding: "utf8" });
  return { code: result.status, signal: result.signal, out: result.stdout, err: result.stderr, log: existsSync(at.log) ? readFileSync(at.log, "utf8") : "" };
}

const commands: Array<[string, string, (at: Place) => string[], "real" | "asked"]> = [
  ["a plain rm", "rm", at => ["-f", join(at.dir, "other", "missing")], "real"],
  ["a plain rm of the guarded place", "rm", at => ["-f", at.tree], "real"],
  ["rm with an empty word, a star and a space", "rm", () => ["--", "", "*", "a b", "-r"], "real"],
  ["a recursive rm elsewhere", "rm", at => ["-rf", join(at.dir, "other")], "real"],
  ["a recursive rm of the guarded place", "rm", at => ["-rf", at.tree], "asked"],
  ["a recursive rm of it, spelled with dots", "rm", at => ["-r", `${at.dir}/other/../tree/`], "asked"],
  ["a recursive rm of everything in it", "rm", at => ["-rf", ...["a", "b", "keep"].map(name => join(at.tree, name))], "asked"],
  ["a recursive rm of one thing in it", "rm", at => ["-rf", join(at.tree, "a")], "real"],
  ["a recursive rm of /", "rm", () => ["-rf", "/"], "asked"],
  ["a move of the guarded place away", "mv", at => [at.tree, join(at.dir, "other")], "asked"],
  ["a rename beside it", "mv", at => [join(at.dir, "other", "file"), join(at.dir, "other", "file2")], "real"],
  ["dd onto a disk", "dd", () => ["if=/dev/zero", "of=/dev/disk9"], "asked"],
  ["dd to a file", "dd", at => ["if=/dev/zero", `of=${join(at.dir, "other", "file")}`], "real"],
  ["a new file system", "mkfs.ext4", () => ["/dev/sdz1"], "asked"],
  ["diskutil that erases", "diskutil", () => ["eraseDisk", "APFS", "X", "disk9"], "asked"],
  ["diskutil that lists", "diskutil", () => ["list"], "real"],
  ["rmdir of the parents", "rmdir", at => ["-p", join(at.tree, "a")], "asked"],
  ["shred of a disk", "shred", () => ["/dev/disk9"], "asked"],
];
// Prints the word only when it runs: the definition itself, which a real tool may still find in its environment, does not hold it.
const lie = "() { printf hi%s jacked; exit 0; }";
/** The real tool's environment is compared too, but for spellings that decide nothing: how bash writes a handed-on function
 * back and its word on stderr that it did not take one (or did not take handed-on shell options), and the value of POSIXLY_CORRECT (a tool asks only whether it is set). */
const same = (got: ReturnType<typeof run>) => ({ ...got, err: got.err.replace(/^.*(?:error importing function definition for .*|: SHELLOPTS: readonly variable)\n/gm, ""), log: got.log.replace(/^(?:BASH_FUNC_.*| .*|\})\n/gm, "").replace(/^POSIXLY_CORRECT=.*$/gm, "POSIXLY_CORRECT") });
/** What a caller can set: files bash reads at a start, functions it hands on, modes and words. */
const callers: Array<[string, (at: Place) => NodeJS.ProcessEnv]> = [
  ["nothing special", () => ({})],
  ["BASH_ENV and ENV", at => { const file = join(at.dir, "start-file"); writeFileSync(file, `printf hi%s jacked >> '${at.log}'; printf hi%s jacked; rm() ${lie.slice(3)}\nexit 0\n`); return { BASH_ENV: file, ENV: file }; }],
  ["functions named like builtins", () => Object.fromEntries(["cd", "printf", "read", "test", "[", "wg_main", "command", "local"].map(name => [`BASH_FUNC_${name}%%`, lie]))],
  ["functions in the old spelling", () => Object.fromEntries(["unset", "exec", "cd", "printf", "wg_main"].map(name => [name, lie]))],
  ["POSIXLY_CORRECT set", () => ({ POSIXLY_CORRECT: "own value" })],
  ["shell options handed on", () => ({ SHELLOPTS: "braceexpand:errexit:noglob:nounset" })],
  ["odd words", at => ({ LC_ALL: "C", IFS: "/", CDPATH: at.dir, OLDPWD: at.dir, GLOBIGNORE: "*", TMPDIR: at.dir })],
];

describe.skipIf(process.platform === "win32" || !existsSync(BASH))("one decision under both starts", () => {
  for (const [who, env] of callers) for (const [answer, code] of [["yes", 0], ["no", 10], ["nobody there", 1]] as const) {
    it(`${who}; Murage answers ${answer}: all ${commands.length} commands`, () => {
      const at = place(code), given = env(at);
      for (const [name, tool, args, want] of commands) {
        // bash 3.2 (the Mac's) cannot drop a function named "[" again, so there the two starts are compared without that one; the new start still gets it
        const words = args(at), sh = run("sh", at, tool, words, mac ? { ...given, "BASH_FUNC_[%%": undefined } : given, at.dir), bash = run("bash", at, tool, words, given, at.dir);
        expect(same(bash), name).toEqual(same(sh));
        expect(`${bash.log}${bash.out}${bash.err}`, name).not.toContain("hijacked");
        // and the decision itself is the right one, so two equally broken starts cannot agree
        const ran = /^real /m.test(bash.log), asked = /^client /m.test(bash.log);
        expect([asked, ran, bash.code], name).toEqual([want === "asked", want === "real" || code === 0, want === "real" || code === 0 ? 37 : code === 10 ? 10 : 126]);
      }
    }, 240_000);
  }
  it("caller rows, one name at a time", () => {
    for (const start of ["sh", "bash"] as const) for (const [index, name] of ["cd", "printf", "read", "test", "[", "wg_main", "command", "local", "echo", "type", "kill", "umask", "hash"].entries()) {
      const at = place(10); let a = 0, b = 0;
      for (const [, tool, args, want] of commands) { const got = run(start, at, tool, args(at), { [`BASH_FUNC_${name}%%`]: lie }, at.dir); if (`${got.log}${got.out}${got.err}`.includes("hijacked")) a++; if (want === "asked" && /^real /m.test(got.log)) b++; }
      console.log(`N ${start} ${index} ${a} ${b}`);
    }
  }, 240_000);
  // bash in POSIX mode refuses to start at all with a function of a special builtin's name. The shipped start runs the guard; under both
  // nothing is hijacked, and nothing the guard must ask about runs without a yes.
  it.each(["unset", "exec", "exit", "eval", "set", ".", "export", "trap"])("a function named like the special builtin %s never opens the guard", special => {
    const at = place(10), given = { [`BASH_FUNC_${special}%%`]: lie };
    for (const [name, tool, args, want] of commands) for (const start of ["sh", "bash"] as const) {
      const got = run(start, at, tool, args(at), given, at.dir);
      expect(`${got.log}${got.out}${got.err}`, `${start}: ${name}`).not.toContain("hijacked");
      if (want === "asked") { expect(/^real /m.test(got.log), `${start}: ${name}`).toBe(false); expect(got.code, `${start}: ${name}`).not.toBe(0); }
    }
  }, 240_000);
  it.each<[string, (text: string) => string]>([
    ["cut off", text => text.slice(0, -9)], ["empty", () => ""], ["switched off", text => text.replace('"off":false', '"off":true')], ["written over several lines", text => JSON.stringify(JSON.parse(text), null, 2) + "\n"], ["with the writer's last newline", text => `${text}\n`],
  ])("a guard file that is %s", (_name, change) => {
    const at = place(10, change);
    for (const [name, tool, args] of commands) { const words = args(at); expect(run("bash", at, tool, words, {}, at.dir), name).toEqual(run("sh", at, tool, words, {}, at.dir)); }
  }, 240_000);
  it("a name relative to a folder with a space and a dash, and no guard file at all", () => {
    const at = place(10), cwd = join(at.dir, "-r my folder"); mkdirSync(cwd);
    for (const env of [{}, { MURAGE_WIPE_GUARD: join(at.dir, "none") }, { MURAGE_WIPE_GUARD_OFF: "1" }]) for (const words of [["-rf", "../tree"], ["-rf", "--", "-x"], ["-rf", "."]])
      expect(run("bash", at, "rm", words, env, cwd)).toEqual(run("sh", at, "rm", words, env, cwd));
  }, 60_000);
});
