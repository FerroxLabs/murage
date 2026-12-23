// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Wall-clock guards for "this stays linear" tests. A pattern that is really
// quadratic is slow on every run, while a loaded CI runner (or a laptop doing
// something else) stalls one run now and then. Taking the fastest of a few
// runs keeps the first and ignores the second. A passing check stops after
// its first run, so the usual cost is one run.

/** The fastest of up to `tries` runs of `work`, stopping early once one run is under `limitMs`. */
export function fastestOfMs(work: () => unknown, limitMs: number, tries = 3): number {
  let best = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < tries && best >= limitMs; attempt++) {
    const started = performance.now();
    work();
    best = Math.min(best, performance.now() - started);
  }
  return best;
}

/**
 * fastestOfMs for a measurement whose statistic is a maximum (the longest slice of a sliced job, the longest hold of the loop):
 * up to `tries` runs of `measure`, stopping once one run's `score` is under `limitMs`, and the run with the lowest score. A slice
 * that really does too much work is over the limit in every run; a host stall (a hosted runner's CPU steal or disk flush) lands in
 * one. Every run is returned, so the log shows what each one measured.
 */
export async function fastestRunOf<T>(measure: () => T | Promise<T>, score: (run: T) => number, limitMs: number, tries = 3): Promise<{ best: T; runs: T[] }> {
  const runs: T[] = [];
  let best: T | undefined;
  for (let attempt = 0; attempt < tries && (best === undefined || score(best) >= limitMs); attempt++) {
    const run = await measure();
    runs.push(run);
    if (best === undefined || score(run) < score(best)) best = run;
  }
  return { best: best as T, runs };
}

/** The fastest of exactly `runs` runs of `work`: for comparing two sizes of the same work, where both sides need the same treatment. */
export function bestOfMs(work: () => unknown, runs = 5): number {
  let best = Number.POSITIVE_INFINITY;
  for (let attempt = 0; attempt < runs; attempt++) {
    const started = performance.now();
    work();
    best = Math.min(best, performance.now() - started);
  }
  return best;
}

/**
 * The one hosted-runner rule for a wall-clock budget (MAIN-RULING q1025-nightlyfix4 :14418, from msearch-r6's (B) switch): GitHub-hosted
 * runners share their cores and disk, so a per-OS slice, hold or stall limit measured for dedicated hardware is recorded there, not enforced
 * (2e0308598f nightly 47120629316: r8 slice 106.2 ms against 50 on hosted Ubuntu, with the code under it unchanged since FINAL2). Dedicated
 * and local runs enforce it. Only the budget goes through here: every other assertion of a test runs on every runner, and a linear-cost
 * guard (fastestOfMs over a hostile input) keeps enforcing, since per-push CI on hosted runners is the only place it runs.
 */
export function enforceBudget(recorded: string, enforce: () => void): void {
  if (process.env.RUNNER_ENVIRONMENT === "github-hosted") { console.log(`PERF RECORDED (hosted runner, not enforced): ${recorded}`); return; }
  enforce();
}
