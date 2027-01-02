// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
// r3.5 R2 PROCESS WITNESS (S04 item 5; owner: q1024-warmmcp-fable; flag flip G1-G5 = MAIN). Before a kept mounted CLI is given
// another turn, ONE OS listing must show, for every mount, that the shim (the pid it reported in the hello authenticated with THIS
// generation's ticket) is alive and reaches the kept CLI through at most S2_SHIM_WRAPPER_MAX wrapper processes, that no process
// is on two mounts' chains, and that no shim or wrapper recorded by an earlier generation of the same CLI is alive anywhere
// (the relay lists each generation's chains when its shims authenticate, so a leftover no longer below the CLI is still known).
// The chain form is r3.5's rule for a CLI that starts stdio servers through a wrapper: Murage's default shell mode makes the CLI
// do exactly that (CLAUDE_CODE_SHELL_PREFIX), so a strict direct-parent rule would send every turn cold.
// No start-time estimate is used. A kept mounted CLI is parked only when nothing it started is alive (settle, claude.ts) and the
// barrier refuses anything started since (before the reconnect), so every process on a chain was started by this generation.
// Any miss, or no listing, sends the turn cold.
import { listedLife, processParents } from "./process-tree.ts";

export interface S2ShimReport {
  /** mount name -> the pid its shim reported on the live connection authenticated with this generation's ticket */
  shims: ReadonlyMap<string, number>;
  /** every shim pid, and every wrapper pid between a shim and the CLI, recorded by earlier generations of the same kept process */
  prior: ReadonlySet<number>;
  /** Windows: which process held such a pid then (processLife). A pid that now names another process is not a leftover: the OS gave the
   * number out again. No entry = not known, and the pid alone counts. */
  priorLives?: ReadonlyMap<number, ReadonlySet<string>>;
  /** false when an earlier generation's processes could not be listed in full: nothing is proven */
  priorKnown: boolean;
}
type Holders = { pids: ReadonlySet<number>; lives: ReadonlyMap<number, ReadonlySet<string>> };
/** Who held the recorded pids, once `next` joins `earlier`. A pid with one holder that is not known has no entry. */
export function priorLives(earlier: Holders, next: Holders): Map<number, ReadonlySet<string>> {
  const out = new Map(earlier.lives);
  for (const pid of next.pids) {
    const own = next.lives.get(pid), before = out.get(pid);
    if (own && (before || !earlier.pids.has(pid))) out.set(pid, new Set([...before ?? [], ...own])); else out.delete(pid);
  }
  return out;
}
export type S2ProcessMiss = "no-listing" | "prior-unknown" | "no-pid" | "old-pid" | "shared-pid" | "not-descendant" | "prior-alive" | "proxy-pid" | "job-unread" | "job-extra";
/** r3.5 B8 (e): what the permission proxy said about itself on the broker, against the child the relay started for that mount. */
export interface S2ProxyReport { reported: () => number | undefined; child: number | undefined; }
/** Pure rule for B8 (e): the proxy's own report must name exactly the relay's recorded child. A missing report (none on this
 * generation's connection: a stale one is not kept), a report naming another process (swapped) or no recorded child is a miss. */
export const s2ProxyMiss = (reported: number | undefined, child: number | undefined): boolean => !child || reported !== child;
/** The proxy connects to the broker on its own socket, so its report may land just after the mount answered: a short bounded wait. */
export const S2_PROXY_HELLO_WAIT_MS = 1_000;
/** Wrapper processes allowed between a shim and the CLI. MAIN's G1 run on the real CLI reports the real depth; lower this to it. */
export const S2_SHIM_WRAPPER_MAX = 3;
/** The same on Windows, where Git Bash is a launcher with a shell below it: launcher, shell, wrapper, the command's shell, Murage's launcher. */
export const S2_SHIM_WRAPPER_MAX_WINDOWS = 5;

/** Pure rule. `parents` is the one listing (pid -> parent pid of every live process); null when the OS gave no answer. `used`
 * receives every process on a mount's chain. `members` (Windows): the engine's job, read while the listing was. Every recorded process
 * was in that job, and none ever leaves one alive: a recorded pid that is no longer in it names another process now, also when Windows
 * does not let us read which (a service, another user's program). */
export function s2ProcessMiss(cli: number, names: readonly string[], report: S2ShimReport, parents: ReadonlyMap<number, number> | null,
  wrapperMax = S2_SHIM_WRAPPER_MAX, used = new Set<number>(), members: ReadonlySet<number> | null = null): S2ProcessMiss | null {
  if (!parents) return "no-listing";
  if (!report.priorKnown) return "prior-unknown";
  const leftover = (pid: number): boolean => {
    const then = report.priorLives?.get(pid), now = listedLife(parents, pid);
    return report.prior.has(pid) && (!members || members.has(pid)) && (!then || !now || then.has(now));
  };
  for (const name of names) {
    const pid = report.shims.get(name);
    if (!pid) return "no-pid";
    let at = pid;
    for (let wrappers = 0; ; wrappers++) {
      if (leftover(at)) return "old-pid";
      if (used.has(at)) return "shared-pid";
      used.add(at);
      const parent = parents.get(at);
      if (parent === cli) break;
      if (parent === undefined || wrappers >= wrapperMax) return "not-descendant";
      at = parent;
    }
  }
  for (const pid of report.prior) if (parents.has(pid) && leftover(pid)) return "prior-alive";
  return null;
}

/** True only when the rule holds on one listing taken now. One log line (reason only: no pid, name or path) on a miss.
 * `unexplained` (engine-job.ts) is read last, just before the prompt: the chains prove what should run, it finds what should not. */
export async function claudeS2ProcessWitness(cli: number | undefined, names: readonly string[], report: S2ShimReport, proxy?: S2ProxyReport,
  jobMembers?: () => number[] | null, unexplained?: (explained: ReadonlySet<number>) => Promise<number[] | null>): Promise<boolean> {
  if (!cli) return false;
  const chains = new Set<number>();
  let members: ReadonlySet<number> | null = null;
  const readMembers = jobMembers && (() => { const pids = jobMembers(); members = pids && new Set(pids); return pids; });
  const parents = await processParents(readMembers && { cli, members: readMembers }).catch(() => null);
  let miss = s2ProcessMiss(cli, names, report, parents, process.platform === "win32" ? S2_SHIM_WRAPPER_MAX_WINDOWS : S2_SHIM_WRAPPER_MAX, chains, members);
  if (!miss && proxy) {
    const until = Date.now() + S2_PROXY_HELLO_WAIT_MS;
    while (proxy.child && proxy.reported() === undefined && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 20));
    if (s2ProxyMiss(proxy.reported(), proxy.child)) miss = "proxy-pid";
  }
  if (!miss && unexplained) {
    const extra = await unexplained(chains).catch(() => null);
    if (!extra) miss = "job-unread";
    else if (extra.length) miss = "job-extra";
  }
  if (miss) console.info(`claude s2r off reason=process-witness miss=${miss}`);
  return !miss;
}
