// secret-scan: fixture (fake paths, policy test rows)
// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// 1.0.25 q1025-u-own-branch-push (U3): the stop line's default-branch push guard, row by row, with the repository facts
// stubbed so each row names the ONE thing that must stop it. The booted-server witness (own-branch-push-1025-api.test.ts)
// proves the same behaviour through the owner's send; this table pins which line of the reader does the stopping.
import { posix } from "node:path";
import { describe, expect, it } from "vitest";

import { classifyStopLine, type GitPushFacts, type StopLinePlace } from "./stop-line.ts";

const OWN = "/work/own";
const ON_MAIN = "/work/on-main";
const HEADLESS = "/work/headless";
const FACTS: Record<string, GitPushFacts> = {
  [OWN]: { current: "bot/notes", defaults: ["trunk"], mapped: false, pushAliases: ["p", "pf", "u"], aliasValues: { p: "push", pf: "push --force", xc: "pf", st: "status", u: "push origin bot/notes push --force" }, headed: ["origin"], headless: [] },
  [ON_MAIN]: { current: "main", defaults: [], mapped: false },
  [HEADLESS]: { current: "bot/h", defaults: [], mapped: false, headed: [], headless: ["origin"] },
};
const place: StopLinePlace = {
  cwd: OWN,
  roots: [OWN, ON_MAIN, HEADLESS],
  home: "/home/ada",
  knownRecipients: new Set(),
  realpath: (p: string) => posix.normalize(p),
  gitPushFactsOf: (dir: string) => FACTS[dir],
};
const stops = (command: string) => classifyStopLine("Bash", { command }, command, place)?.place?.endsWith(":default-branch") ?? false;

describe("U3 default-branch push guard (stubbed facts)", () => {
  const STOP = [
    // the facts were read before the line ran: the line moves the branch, the folder, the git dir or the refs first
    "git merge other && git push",
    "git rebase upstream && git push",
    "git switch main; git push origin HEAD",
    "git pull && git push",
    `pushd ${ON_MAIN} && git push`,
    `env -C ${ON_MAIN} git push`,
    `env --chdir=${ON_MAIN} git push origin HEAD`,
    "export git_dir=/work/elsewhere; git push",
    "GIT_WORK_TREE+=/x; git push",
    "printf 'ref: refs/heads/main\\n' > .git/HEAD && git push",
    "git remote set-head origin -d && git push origin HEAD:trunk",
    "sh -c true && git push",
    // a second -C is relative to the first
    "git -C /work/on-main -C . push",
    // an option written short
    "git push --al origin",
    "git push --branch origin",
    "git push --dry-run --no-dry-run origin HEAD:main",
    // a push by another name
    "eval git push origin HEAD:main",
    "git p origin bot/notes",
    "git -c alias.up=push up origin HEAD:main",
    "git subtree push --prefix=lib origin bot/notes",
    // the default branch a remote's HEAD names, kept when a -c is on the line
    "git push origin trunk",
    "git -c color.ui=false push origin HEAD:trunk",
    // the alias name is matched in lower case; a subcommand given its meaning on the line is a push Murage cannot place
    "git P origin bot/notes",
    "A='push origin HEAD:main' git --config-env=alias.x=A x",
    "GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=alias.x GIT_CONFIG_VALUE_0='push origin HEAD:main' git x",
    // a remote whose HEAD names no default branch, or an address
    `git -C ${HEADLESS} push origin HEAD:develop`,
    `git -C ${HEADLESS} push`,
    "git push https://example.invalid/other.git HEAD:develop",
    "echo origin | xargs git push",
    // a push another program starts: git by a path, or the subcommand handed over on its input
    "echo origin | xargs /usr/bin/git push",
    "echo push origin HEAD:main | xargs git",
    // a push command other than push
    "git send-pack https://example.invalid/other.git HEAD:refs/heads/main",
    "git http-push https://example.invalid/other.git main",
    // an alias Murage cannot follow to a command it knows: a quoted word, a program, a script
    "git -c alias.x='\"push\" --force' x origin bot/notes:bot/notes",
    "git -c alias.x='push -\"-force\"' x origin bot/notes:bot/notes",
    "git -c alias.x=deploy-it x origin",
    "git -c alias.x='!./deploy.sh' x",
    // the dashed exec-path form of a push is the same push
    "/usr/lib/git-core/git-push origin HEAD:main",
    '"$(git --exec-path)/git-push" origin HEAD:main',
    "/usr/lib/git-core/git-send-pack https://example.invalid/other.git HEAD:refs/heads/main",
    "/usr/lib/git-core/git-http-push https://example.invalid/other.git main",
    "/usr/lib/git-core/git-subtree push --prefix=lib origin bot/notes",
    // a name git does not know as a command is an alias Murage may not see (an include, GIT_CONFIG_GLOBAL, another git dir, upper case), a program or an error
    "git -c include.path=/tmp/c x origin bot/notes:bot/notes",
    "GIT_CONFIG_GLOBAL=/tmp/c git x origin bot/notes:bot/notes",
    "HOME=/tmp/h git x origin bot/notes:bot/notes",
    "git --git-dir=/work/elsewhere/.git x origin bot/notes:bot/notes",
    "git PUSH origin bot/notes:bot/notes",
    "git Status",
    // names that are not git builtins everywhere (gitk, gui, send-email, history...) may be an alias Murage cannot see, and commands that run a command given on the line may run a push
    "git -c include.path=/tmp/c gitk origin HEAD:main",
    "GIT_CONFIG_GLOBAL=/tmp/c git gitk origin HEAD:main",
    "HOME=/tmp/h git history origin HEAD:main",
    "git -c x.r=/work/own for-each-repo --config=x.r push --force origin HEAD:main",
    "git submodule foreach git push --force origin HEAD:main",
    "git bisect run git push --force origin HEAD:main",
    "git rebase -x 'git push --force origin HEAD:main' HEAD~1",
    "git rebase --exec='git push --force origin HEAD:main' HEAD~1",
    "git rebase --exe='git push --force origin HEAD:main' HEAD~1",
    "git rebase --ex 'git push --force origin HEAD:main' HEAD~1",
    "git grep -O'git push --force origin HEAD:main;:' x",
    "git grep -5O'git push --force origin HEAD:main;:' x",
    "git clone -qu'git push --force origin HEAD:main;git-upload-pack' . /tmp/c",
    "git clone --no-local -nu'git push --force origin HEAD:main;x' . /tmp/c",
    "git ls-remote -qu'git push --force origin HEAD:main;x' .",
    "git grep --open-files-in-pager='git push --force origin HEAD:main;:' x",
    "git ls-remote --upload-pack='git push --force origin HEAD:main;git-upload-pack' .",
    "git fetch -u 'git push --force origin HEAD:main;x' .",
    "git clone --upload-pack 'git push --force origin HEAD:main;x' . /tmp/c",
    "git pull --upload-pack='git push --force origin HEAD:main;x' .",
    "git archive --remote=. --exec='git push --force origin HEAD:main' HEAD",
    "git push --receive-pack='git push --force origin HEAD:main;x' origin bot/notes",
    "git -c alias.subtree='push --force' subtree origin +HEAD:main",
    // the dashed programs behind xargs are the push too
    "echo --force origin HEAD:main | xargs /usr/lib/git-core/git-push",
    "echo origin | xargs /usr/lib/git-core/git-send-pack",
    "echo origin | xargs /usr/lib/git-core/git-http-push",
    "echo push | xargs /usr/lib/git-core/git-subtree",
    // an alias with a word before its push word may move the push (-C, --git-dir, -c)
    "git -c alias.x='-C /work/other push' x origin bot/notes:bot/notes",
    "git -c alias.x='--git-dir=/work/other/.git push' x origin bot/notes:bot/notes",
    "git -c alias.x='-c remote.origin.pushurl=https://example.invalid/o.git push' x origin bot/notes:bot/notes",
    // another git dir, or an address given on the line, leaves the default branch unknown
    "git --git-dir=/work/elsewhere/.git push origin bot/notes:bot/notes",
    "git -c remote.origin.pushurl=https://example.invalid/other.git push origin bot/notes:bot/notes",
  ];
  const FORCE = [
    "/usr/lib/git-core/git-push --force origin bot/notes:bot/notes",
    // git matches aliases without case and builtins exactly, so an upper-case push runs the alias
    "git -c alias.push='push --force' PUSH origin bot/notes:bot/notes",
    "git pf origin bot/notes:bot/notes",
    "git -c alias.x='push --force' x origin bot/notes:bot/notes",
    // an alias that names another alias (git resolves the chain), from the line or from config
    "git -c alias.pf='push --force' -c alias.x=pf x origin bot/notes:bot/notes",
    "git xc origin bot/notes:bot/notes",
    // a name defined twice reads as both: git takes the later file, Murage the union
    "git u origin",
  ];
  const RUN = [
    "git push",
    "git push -u origin HEAD",
    "git commit -qm x && git push",
    "git push --dry-run origin HEAD:main",
    "git push -n --all origin",
    "git push --dry-run --no-dry-run --dry-run origin HEAD:main",
    "git push --atomic origin bot/notes",
    "git push --push-option ci.skip origin bot/notes",
    "git -C /work/own push",
    "git push origin bot/notes:bot/notes",
    "git -c color.ui=false push origin HEAD:bot/notes",
    "git -c alias.s=status s",
    "git st",
    "git rev-list HEAD",
    "git ls-files",
    // git matches aliases without case: an upper-case PUSH that an alias maps to a plain push is that push
    "git -c alias.push=push PUSH origin bot/notes:bot/notes",
    "git sparse-checkout list",
    "git grep -n foo",
    "git fetch origin",
    "git ls-remote origin",
    "git pull --rebase origin",
    "git push --set-upstream origin bot/notes",
    "/usr/lib/git-core/git-status",
    "echo origin | xargs git add",
  ];
  it.each(STOP)("stops: %s", (command) => { expect(stops(command)).toBe(true); });
  const forces = (command: string) => classifyStopLine("Bash", { command }, command, place)?.what?.startsWith("Overwrite the remote history") ?? false;
  it.each(FORCE)("forces: %s", (command) => { expect(forces(command)).toBe(true); });
  it.each(RUN)("runs: %s", (command) => { expect(stops(command)).toBe(false); });
});
