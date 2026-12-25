// Throwaway: the seconds of the Intel engine's first start on an Apple machine, of a second start, of a copy, and of the Apple engine.
import { spawnSync } from "node:child_process";
import { copyFileSync, readFileSync } from "node:fs";
import { loadavg, cpus } from "node:os";
const time = (label, file) => { const at = Date.now(), r = spawnSync(file, ["--version"], { encoding: "utf8", timeout: 240_000 }); console.log(`MEASURE ${label} ${((Date.now() - at) / 1000).toFixed(1)} s status=${r.status} signal=${r.signal} out=${`${r.stdout}`.trim().slice(0, 60)} load=${loadavg()[0].toFixed(1)} cpus=${cpus().length}`); };
const [arm, intel] = process.argv.slice(2);
time("arm64-first", arm); time("x64-first", intel); time("x64-second", intel);
copyFileSync(intel, `${intel}-copy`); time("x64-copy", `${intel}-copy`);
