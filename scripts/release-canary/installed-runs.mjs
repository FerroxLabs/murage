// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The verdict lines of the installed-app runs: MAC|WIN|LINUX PASS|FAIL <version> <first 12 of the commit> <any words>.
// Read by scripts/release-yes-page.mjs.
import { readFileSync } from "node:fs";

/** The lines of a list. "# words" is a comment; "#123 words" is not, it may name an open issue. */
export const rows = file => readFileSync(file, "utf8").split(/\r?\n/).filter(line => line.trim() && !/^#(?:\s|$)/.test(line));

/** The installed-app verdict per system: the last line for exactly this build decides, a line for another build proves nothing. */
export function installedRuns(file, build, version) {
  const lines = rows(file).map(line => /^(MAC|WIN|LINUX) (PASS|FAIL) (\S+) ([0-9a-f]{12})(?: (.*))?$/.exec(line) ?? (() => { throw new Error(`cannot read the line "${line.slice(0, 60)}"`); })());
  return [["MAC", "Mac"], ["WIN", "Windows"], ["LINUX", "Linux"]].map(([key, label]) => {
    const last = lines.filter(([, system, , tried, sha]) => system === key && tried === version && [build.commit, build.public].some(commit => commit?.startsWith(sha))).at(-1);
    return { label, verdict: last?.[2], words: last?.[5] };
  });
}
