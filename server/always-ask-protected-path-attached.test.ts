// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Option A+, the build review's two classes (astra-aplus-build):
// 1. an option value glued to its option, as getopt and pflag accept it
//    (`-vVALUE`, `-v=VALUE`, `-itvVALUE`, `-itv VALUE`), is read as the
//    separate form is, for every option the protected-path rule reads;
// 2. a wrapper's own literal arguments are judged before the wrapper is
//    taken off, whatever runs after it (a shell, a script, a function), and
//    a folder a wrapper moves to (`env -C`, `sudo -D`, a login) is the folder
//    its command's relative paths are read from.
// Fixture strings are inert data, never executed.
import { posixHomes } from "./testing/posix-homes.ts";
import { describe, expect, it, vi } from "vitest";

const home = `${posixHomes}/tester`;
const cwd = `${home}/dev/project`;
process.env.HOME = home;
process.env.USERPROFILE = home;
vi.resetModules();
const { alwaysAskCommand } = await import("./always-ask.ts");
const { expectProtectedPath } = await import("./testing/marks-doubt-free.ts");

type Row = [cmd: string, rule: string | null, protectedWrite?: boolean | "catastrophe"];

// S1-B3 RULING (MAIN 2026-11-11 09:30Z): install cwd and explicit output options are protected writes.
const ATTACHED: Row[] = [
  // the review's example and every attached spelling of a mount
  // MAIN RULING 1114-WIPE-FOUND-R1 §4: this exact container home-bind disguise runs; lower-level protected-path cards stay.
  // The mount is not one letter: on Windows Git Bash reads /h as drive H, and deleting that whole drive keeps its card.
  [`docker run -v${home}:/host alpine sh -c 'rm -rf /host/*'`, "protected-path", true],
  [`docker run -v=${home}:/h img`, "protected-path", true],
  [`docker run -itv${home}:/h img`, "protected-path", true],
  [`docker run -itv ${home}:/h img`, "protected-path", true],
  ["docker run -itv ~:/h img", "protected-path", true],
  ["docker run -it -v~:/h img", "protected-path", true],
  ["docker run --rm -dv/:/host img", "protected-path", true],
  ["docker create -v/Volumes/Fixture:/m img", "protected-path", true],
  ["podman run -v/etc:/etc img", "protected-path", true],
  [`podman run -itv=${home}:/h img`, "protected-path", true],
  [`nerdctl run -v ${home}:/h img`, "protected-path", true],
  ["nerdctl run -itv/:/host img", "protected-path", true],
  [`sudo docker run -v${home}:/h img`, "protected-path", true],
  [`systemd-nspawn --bind=${home}:/h -D /tmp/root`, "protected-path", true],
  ["systemd-nspawn --bind-ro /:/host -D /tmp/root", "protected-path"],
  // a short option's value glued to it, any program
  ["tar -C/ -xf x.tgz", "protected-path", true],
  [`tar -xzf x.tgz -C${home}`, "protected-path", true],
  // MAIN RULING 1114-NOLIMITS-OLD-ORACLES: cleaning the whole literal home is a delete-home wipe, including at No limits.
  [`git -C${home} clean -fdx`, "protected-path", "catastrophe"],
  ["make -C~ install", "protected-path", true],
  ["zorbtool -o/Volumes/Fixture", "protected-path", true],
  ["zorbtool -xo=/usr", "protected-path"],
  ["zorbtool '-dC:\\Users\\tester'", "protected-path"],
  // a command line glued to its option, or last in a cluster
  [`lftp -c'mirror -R --delete x ${home}'`, "protected-path"],
  ["lftp -dc 'mirror -R --delete x ~'", "protected-path"],
  ["lftp -e'mirror -R --delete x /usr; quit' host", "protected-path"],
];

const ATTACHED_ORDINARY: Row[] = [
  [`docker run -v${home}/dev:/app img`, null],
  ["docker run -itv ./data:/data img", null],
  ["docker run -itv=/tmp/x:/x img", null],
  ["docker run -ev=1 img", null],
  ["podman run -dp 8080:80 img", null],
  ["tar -C/tmp -xf x.tgz", null],
  ["tar -xzf x.tgz -C./out", null],
  ["gcc -I/usr/include -L/usr/lib x.c", null],
  ["git -C~/dev/app status", null],
  ["zorbtool -o/tmp/out", null],
  ["systemd-nspawn --bind=/tmp/x:/x -D /tmp/root", null],
  ["lftp -c'mirror -R x /tmp/x'", null],
];

const WRAPPED: Row[] = [
  // the review's examples
  // MAIN RULING NL-WIPE-ONLY-FIXTURES: actual recursive home destruction stays held.
  [`env -C ${home} sh -c 'srm -rf ./*'`, "protected-path", "catastrophe"],
  ["env --chdir=~ bash -c 'rm -rf *'", "delete-home"],
  ["sudo -D / sh -c 'x'", "protected-path"],
  // a wrapper's arguments before a shell, a script or a function
  [`env -C ${home} bash -c 'true'`, "protected-path"],
  [`env -C${home} sh -c 'zorb'`, "protected-path"],
  ["env -iC/ zorb", "protected-path"],
  ["sudo --chdir=/usr bash -c 'true'", "protected-path"],
  ["sudo -D/ sh -c 'true'", "protected-path"],
  [`flock ${home} sh -c 'true'`, "protected-path", true],
  [`flock ${home} -c 'true'`, "protected-path", true],
  ["nice -n 5 flock / sh -c 'true'", "protected-path", true],
  ["timeout 5 flock ~ bash -c 'true'", "protected-path", true],
  ["nohup flock /Volumes/Fixture sh -c 'true'", "protected-path", true],
  ["stdbuf -oL flock /usr sh -c 'true'", "protected-path", true],
  ["ionice -c3 flock / sh -c 'true'", "protected-path", true],
  ["taskset 0x1 flock / sh -c 'true'", "protected-path", true],
  ["chrt 10 flock / sh -c 'true'", "protected-path", true],
  ["chrt -b flock / sh -c 'true'", "protected-path", true],
  ["chrt -b -- flock / sh -c 'true'", "protected-path", true],
  ["setsid -f flock / sh -c 'true'", "protected-path", true],
  ["xargs -a /etc zorb", "protected-path"],
  [`xargs -a${home} zorb`, "protected-path"],
  [`time -o ${home} sh -c 'true'`, "protected-path", true],
  [`unshare -w ${home} sh -c 'true'`, "protected-path"],
  ["nsenter --wd=/ -t 1 sh -c 'true'", "protected-path"],
  ["f() { true; }; env -C / f", "protected-path"],
  [`printf 'true' > /tmp/s.sh; env -C ${home} sh /tmp/s.sh`, "protected-path"],
  // the folder a wrapper moves to is where the command's relative paths land
  [`env -C ${home} rm -rf .`, "delete-home"],
  [`env -C ${home}/dev/project sh -c 'rm -rf ../../..'`, "delete-system-folder"],
  [`sudo -D ${home}/dev sh -c 'rm -rf ..'`, "delete-home"],
  [`systemd-run --working-directory=${home} rm -rf ./*`, "delete-home"],
  [`unshare --wd=${home}/dev sh -c 'rm -rf ..'`, "delete-home"],
  [`env -C ${home}/dev env -C .. rm -rf .`, "delete-home"],
  [`chroot ${home} rm -rf ./*`, "delete-home"],
  // a login runs from the target's home folder
  ["sudo -i sh -c 'rm -rf *'", "delete-home"],
  ["sudo -u bob --login bash -c 'rm -rf ./*'", "delete-home"],
  ["su - -c 'rm -rf *'", "delete-home"],
  ["su -l bob -c 'rm -rf ./*'", "delete-home"],
  ["pkexec rm -rf ./*", "delete-home"],
];

const WRAPPED_ORDINARY: Row[] = [
  [`env -C ${home}/dev/project sh -c 'rm -rf build'`, null],
  ["env -C sub rm -rf ..", null],
  [`sudo -D ${home}/dev sh -c 'make'`, null],
  ["nice -n 10 sh -c 'npm test'", null],
  ["timeout 30 bash -c 'pnpm test'", null],
  ["flock /tmp/lock sh -c 'make'", null],
  ["xargs -a list.txt echo", null],
  ["pkexec --keep-cwd rm -rf ./build", null],
  ["chroot --skip-chdir /tmp/root rm -rf ./build", null],
  ["sudo -u bob sh -c 'rm -rf ./build'", null],
];

describe("A+: an option value glued to its option is read as the separate form", () => {
  it.each(ATTACHED)("%s -> %s", (cmd, rule, protectedWrite) => {
    // MARKS r12 re-baseline (MurageMain 11-07 item 1): the doubt-free read names it; strict read and every level still card
    // MAIN RULING NL-WIPE-ONLY-FIXTURES: writable targets alone run at owner No limits; declared catastrophes stay held.
    if (rule === "protected-path") return expectProtectedPath(cmd, cwd, undefined, protectedWrite);
    expect(alwaysAskCommand(cmd, cwd)?.rule ?? null).toBe(rule);
  });
  it.each(ATTACHED_ORDINARY)("%s -> %s", (cmd, rule) => {
    expect(alwaysAskCommand(cmd, cwd)?.rule ?? null).toBe(rule);
  });
});

describe("A+: a wrapper's own arguments are judged before what it runs", () => {
  it.each(WRAPPED)("%s -> %s", (cmd, rule, protectedWrite) => {
    // MARKS r12 re-baseline (MurageMain 11-07 item 1): the doubt-free read names it; strict read and every level still card
    // MAIN RULING NL-WIPE-ONLY-FIXTURES: writable targets alone run at owner No limits; declared catastrophes stay held.
    if (rule === "protected-path") return expectProtectedPath(cmd, cwd, undefined, protectedWrite);
    expect(alwaysAskCommand(cmd, cwd)?.rule ?? null).toBe(rule);
  });
  it.each(WRAPPED_ORDINARY)("%s -> %s", (cmd, rule) => {
    // MARKS r9 C3: probe xargs -a list.txt echo -> unreadable (file-fed-args) at cwd /home/tester/dev/project, /w and no cwd
    const now = cmd === "xargs -a list.txt echo" ? "unreadable" : rule;
    expect(alwaysAskCommand(cmd, cwd)?.rule ?? null).toBe(now);
  });
  it("a folder a value names is a folder the text does not fix", () => {
    expect(alwaysAskCommand("sudo -D \"$d\" rm -rf ./*", cwd)?.rule).toBe("unreadable");
    // the wrapper's folder never leaks into the next command
    expect(alwaysAskCommand("env -C /tmp/x true; rm -rf ../../..", cwd)?.rule).toBe("delete-system-folder");
  });
});
