// One wrong line per condition of the process check; each must turn its own row red with an AssertionError.
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { expect, it } from "vitest";
const D = "server/drivers/", env = { ...process.env, FORCE_COLOR: "0" };
for (const key of Object.keys(env)) if (key.startsWith("VITEST")) delete env[key];
const F = `${D}process-tree-win32.test.ts`, W = `${D}claude-s2-process-witness.ts`, R = `${D}process-tree.ts`, T = `${D}win-process-table.ts`;
const M = [
  ["number-only", W, " && (!then || !now || then.has(now))", "", "number names a"],
  ["number-only-own", W, "if (leftover(at)) return", "if (report.prior.has(at)) return", "own helper got an"],
  ["left-alive", W, "(!then || !now || then.has(now))", "(!then || !now)", "the earlier helper itself is alive"],
  ["holder-unread", W, "(!then || !now || then.has(now))", "(!then || then.has(now))", "who holds the number now"],
  ["then-unknown", W, "(!then || !now || then.has(now))", "(!now || then?.has(now))", "was not recorded"],
  ["first-holder", W, "new Set([...before ?? [], ...own])", "new Set(own)", "every holder of a number"],
  ["unknown-holder", W, "if (own && (before || !earlier.pids.has(pid)))", "if (own)", "every holder of a number"],
  ["order-unread", R, "row && row.start && row.seq !== null ?", "row && row.start ?", "who holds the number now"],
  ["limit-3", W, "S2_SHIM_WRAPPER_MAX_WINDOWS = 5", "S2_SHIM_WRAPPER_MAX_WINDOWS = 3", "as it is"],
  ["limit-6", W, "S2_SHIM_WRAPPER_MAX_WINDOWS = 5", "S2_SHIM_WRAPPER_MAX_WINDOWS = 6", "five wrappers are the limit"],
  ["limit-elsewhere", W, 'process.platform === "win32" ? S2_SHIM_WRAPPER_MAX_WINDOWS : S2_SHIM_WRAPPER_MAX', "S2_SHIM_WRAPPER_MAX_WINDOWS", "five wrappers are the limit"],
  ["not-asked", R, "members, nativeProcessList);", "members);", "as it is"],
  ["gap-number", T, "row.ppid > 0 && !now.has(row.ppid)", "!now.has(row.ppid)", "parent number is zero"],
  ["gap-runs", T, " && !now.has(row.ppid)", "", "parent runs"],
  ["gap-young", T, "!now.has(row.ppid) && sameLife(row.pid)", "!now.has(row.ppid)", "too young to be proven"],
  ["other-job", T, 'job.has(entry.pid) && entry.exe !== ""', 'entry.exe !== ""', "wrapper with the same"],
  ["ended", T, 'job.has(entry.pid) && entry.exe !== ""', "job.has(entry.pid)", "a member that has ended"],
  ["unread-line", T, 'job.has(entry.pid) && entry.exe !== ""', 'job.has(entry.pid) && entry.exe !== "" && !!entry.argv', "command line is unread"],
  ["unread-program", T, "!entry.exe || !entry.argv", "!entry.argv", "program is unread"],
  ["shell-life", T, "entry.pid === row.pid && entry.seq === row.seq", "entry.pid === row.pid", "shell.*number changed hands"],
  ["no-command", T, 'shell?.argv!.at(-2) !== "-c" || ', '!shell || ', "was not given a command"],
  ["not-bash", T, String.raw` || !/[\\/]bash\.exe$/i.test(shell.exe!)`, "", "both programs are PowerShell"],
  ["not-murage", T, 'MURAGE_EXEC.test(entry.argv!.at(-2) ?? "") && ', "entry.pid !== row.pid && ", "the wrapper is not Murage"],
  ["other-text", T, " && entry.argv!.at(-1) === shell.argv!.at(-1)", "", "given another command"],
  ["two-wrappers", T, "own && wrappers.length === 1", "own", "a second wrapper has"],
  ["wrapper-unproven", T, "out.get(own.pid) && own.seq ===", "own.seq ===", "own parent is not prov"],
  ["wrapper-life", T, "own.seq === now.get(own.pid)?.seq && ", "", "wrapper.*number changed hands"],
  ["wrapper-later", T, " && own.seq! < row.seq!", "", "started after the shell"],
  ["other-bash", T, "own.exe!.toLowerCase() === shell.exe!.toLowerCase()", "true", "runs another Bash"],
  ["two-shells", T, "if (joins.filter((join) => join.wrapper === wrapper).length === 1) out.set", "out.set", "a second shell has"],
  ["not-in-job", W, " && (!members || members.has(pid))", "", "program outside the eng"],
  ["in-job", W, "(!members || members.has(pid))", "!members", "program in the eng"],
];
it("every wrong line turns its row red", () => {
  const failures = [];
  for (const [id, path, from, to, row] of M) {
    const source = readFileSync(path, "utf8");
    if (source.split(from).length !== 2) {
      failures.push(`${id}: mutation site missing or ambiguous`);
      continue;
    }

    let result;
    try {
      writeFileSync(path, source.replace(from, () => to));
      result = spawnSync(process.execPath, ["node_modules/vitest/vitest.mjs", "run", F, "-t", row, "--reporter=json"], {
        env, encoding: "utf8", maxBuffer: 8 * 1024 ** 2, timeout: 60_000,
      });
    } finally {
      writeFileSync(path, source);
    }

    const json = result.stdout?.split(/\r?\n/).find((line) => line.startsWith('{"numTotalTestSuites":'));
    const selected = json ? JSON.parse(json).testResults.flatMap((suite) => suite.assertionResults)
      .filter((assertion) => ["passed", "failed"].includes(assertion.status)) : [];
    const [assertion] = selected;
    const message = (assertion?.failureMessages ?? []).join("\n");
    const location = /process-tree-win32\.test\.ts:(\d+)/.exec(message)?.[1];
    if (result.status !== 1 || selected.length !== 1 || assertion.status !== "failed" ||
        !/^AssertionError:/.test(message) || !location) {
      failures.push(`${id}: ${result.error?.message ?? assertion?.status ?? "no selected row"} (${selected.length} selected, exit ${result.status})`);
      continue;
    }
    process.stdout.write(`MUT ${id}\t${assertion.title}\tAssertionError\t${F}:${location}\n`);
  }
  expect(failures, failures.join("\n")).toEqual([]);
}, 2_100_000);
