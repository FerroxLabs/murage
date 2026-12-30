// Which rows run, and the points each one passes. One list for every system.
import { BACKUP_WORKER_STEPS } from "../../shared/backup-progress.mjs";

export const RELEASES = ["24", "25", "26", "27"];
export const backupRows = ["first", "daily", "closed", "update"], hereRows = ["same", "empty"];
export const rows = [...backupRows, ...hereRows, ...RELEASES, ...RELEASES.map(version => "to" + version)];
export const faults = ["clean", "kill", "power", "full", "gone", "readonly", "change", "swap", "long", "clock", "race", "lock"];

/** The folder moves are points of their own on every system: Windows makes the same moves, only the spelling of the path differs. */
export function steps(row) {
  if (!backupRows.includes(row)) return ["open", "prepared", ...(row === "same" ? ["original-renamed"] : []),
    "original-moved", "candidate-renamed", "candidate-installed", "receipt"];
  return ["start", "references", "capture", ...BACKUP_WORKER_STEPS.flatMap(step =>
    step === "database-verify" ? [step, "source-recheck-2"] : [step]), "artifact-readback", "return"];
}

/** A fault that leaves a good copy, or comes before or after the work, must still end in a restore. Every other row may refuse. */
export const mustRestore = (row, fault, step) => ["clean", "long", "race"].includes(fault)
  || ["daily,kill,start", "daily,kill,references", "daily,kill,return", "closed,change,capture", "first,lock,capture", "same,kill,receipt"].includes([row, fault, step].join());

/** The nightly choice: every trigger and every release both ways, then the points where owner data is most at risk.
 * Ordered by weight, so a slow computer that runs out of time has done the important rows. */
export function nightly(platform) {
  const each = (names, fault, points) => names.flatMap(row => points.map(step => [row, fault, step]));
  const list = [
    ...each(rows, "clean", ["whole"]),
    ...each(["same"], "power", ["original-renamed", "original-moved", "candidate-renamed"]), ...each(["empty"], "power", ["candidate-renamed", "receipt"]),
    ...each(["same"], "kill", ["original-renamed", "candidate-renamed"]), ...each(["empty"], "kill", ["candidate-renamed"]),
    ...each(hereRows, "swap", ["open"]), ...each(hereRows, "change", ["open"]),
    ...each(["first"], "lock", ["capture", "encrypt"]), ...each(["same"], "lock", ["open"]),
    ...each(["first"], "power", ["database-copy", "publish"]), ...each(["update"], "kill", ["publish"]),
    ...each(["first"], "race", ["capture"]), ...each(["empty"], "race", ["prepared"]), ...each(["daily"], "clock", ["capture"]),
    ...each(["first", "same"], "long", ["whole"]),
  ];
  // One file at a time on Windows, where a folder in use cannot be moved away or made read-only by a mode.
  if (platform !== "win32") list.push(...each(hereRows, "kill", ["open", "prepared", "original-moved", "candidate-installed", "receipt"]),
    ...each(hereRows, "power", ["open", "prepared", "candidate-installed"]), ...each(["first", "closed"], "gone", ["capture", "publish"]),
    ...each(["empty"], "gone", ["prepared"]), ...each(["first"], "readonly", ["publish"]), ...each(["empty"], "readonly", ["prepared"]),
    ...each(["daily"], "kill", steps("daily")), ...each(["closed"], "change", ["capture", "encrypt"]));
  return list;
}

export function cases(env) {
  if (env.BACKUP_PROOF_CASES) return JSON.parse(env.BACKUP_PROOF_CASES);
  const selected = (name, available, standard) => {
    const values = env[name]?.split(",") ?? standard;
    if (!values.length || values.some(value => !available.includes(value))) throw Error("Unknown selection for " + name);
    return values;
  };
  const list = [];
  for (const row of selected("BACKUP_PROOF_ROWS", rows, env.BACKUP_PROOF_RELEASES ? rows : [...backupRows, ...hereRows]))
    for (const fault of selected("BACKUP_PROOF_FAULTS", faults, ["clean"])) {
      if (fault === "swap" && backupRows.includes(row)) continue; // There is no written number yet.
      const all = steps(row);
      const points = ["clean", "long"].includes(fault) ? ["whole"] : fault === "swap" ? ["open"]
        : (env.BACKUP_PROOF_STEPS?.split(",") ?? all).filter(step => all.includes(step));
      for (const step of points) list.push([row, fault, step]);
    }
  if (!list.length) throw Error("The selection holds no row");
  return list;
}
