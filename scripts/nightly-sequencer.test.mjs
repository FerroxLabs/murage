// nightly.yml runs `vitest run --config vitest.nightly.config.ts --shard=N/3 --tags-filter=nightly`. On nightly 48701325525
// Windows shard 2/3 was cancelled at its 120-minute limit: 67 minutes of it went on importing 2,105 files that hold no nightly test,
// only for --tags-filter to skip them (1.8 s each). This resolves the shards the way that command does (the nightly config's own
// file globs and its sequencer's shard step) and checks that the shards carry the nightly files and not the rest of the suite.
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const checkout = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// Files with nightly tests, named here rather than found by the sequencer's own rule: the twelve that ran tagged tests in Windows
// shard 2/3 of nightly 48701325525, and the files that tag their tests only on Windows through windowsNightly.
const KNOWN_NIGHTLY = [
  "server/memory/revoke-marker.test.ts", "server/pm-sends-102-r18.test.ts", "server/memory/upgrade-fix-r8.test.ts",
  "server/memory/msearch-r6.test.ts", "server/memory/owner-tail.test.ts", "server/room-turn-engine-api.test.ts",
  "server/memory/reset-loop.test.ts", "server/memory/pip-run-sliced.test.ts", "server/inbox.perf.test.ts",
  "server/memory/recall-fix-h-modern420.test.ts", "server/p3-store-scale.test.ts", "server/cowork-playbook-delivery.test.ts",
  "server/branch-store.test.ts", "server/memory/first-start-work.test.ts", "server/memory/revoke-budget.test.ts",
  "server/pm-sends-102-r17.test.ts", "server/transcript-scale.test.ts",
];

const RESOLVE = `
import { relative } from "node:path";
import { createVitest } from "vitest/node";
const shards = [];
for (const index of [1, 2, 3]) {
  const vitest = await createVitest("test", { config: "vitest.nightly.config.ts", shard: index + "/3", watch: false, reporters: [] });
  try {
    const specs = await vitest.globTestSpecifications();
    const sequencer = new vitest.config.sequence.sequencer(vitest);
    const files = await sequencer.shard(Array.from(specs));
    shards.push({ globbed: specs.length, files: files.map(spec => relative(vitest.config.root, spec.moduleId).replaceAll("\\\\", "/")) });
  } finally { await vitest.close(); }
}
console.log("SHARDS " + JSON.stringify(shards));
`;

it("the nightly shards carry every nightly file and leave out the files that hold no nightly test", () => {
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", RESOLVE], { cwd: checkout, encoding: "utf8", timeout: 240000 });
  const line = run.stdout.split("\n").find(text => text.startsWith("SHARDS "));
  expect(line, `${run.stderr}\n${run.stdout}`).toBeTruthy();
  const shards = JSON.parse(line.slice("SHARDS ".length));
  const all = shards.flatMap(shard => shard.files);
  expect(new Set(all).size, "a file landed in two shards").toBe(all.length);
  expect(KNOWN_NIGHTLY.filter(file => !all.includes(file)), "a nightly file is in no shard").toEqual([]);
  // The whole suite is several thousand files; the nightly candidates are under a hundred.
  expect(shards[0].globbed).toBeGreaterThan(1000);
  expect(shards.map(shard => shard.files.length > 60), "a shard still imports files that hold no nightly test").toEqual([false, false, false]);
}, 300000);
