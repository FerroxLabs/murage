// SPDX-License-Identifier: AGPL-3.0-or-later
// The home side of self-service (deploy/cloud-home/murage-commands): the real Python module against a modeled control plane
// (home-commands.fixture.py). restic, openssl, age and zstd run for real where the scenario needs them; the reset/undo
// round trip runs once on a plain directory and once on a loopback ext4 volume (root only: a privileged test container).
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { resticApplies, resticRealBin } from "./restic-real-bin.ts";
import { CloudSessions } from "../cloud-sessions.ts";
import { HomeExecutionGate } from "./b1b-execution.ts";
import { HOME_SERVER_ENV_KEYS, HOME_SERVER_OPTIONAL_ENV_KEYS, homeBootContract, homeServerEnvironment } from "./boot.ts";

const deploy = (name: string) => fileURLToPath(new URL(`../../deploy/cloud-home/${name}`, import.meta.url));
const fixture = fileURLToPath(new URL("./home-commands.fixture.py", import.meta.url));
const contract = fileURLToPath(new URL("../../shared/self-service-contract.json", import.meta.url));
const has = (tool: string) => spawnSync("sh", ["-c", `command -v ${tool}`], { windowsHide: true }).status === 0;
// ROUND 9 G: the restic witnesses run the pinned restic 0.16.4 and never skip on Linux x64; without it they fail (resticRealBin throws).
function pinnedRestic(): NodeJS.ProcessEnv {
  const bin = mkdtempSync(join(tmpdir(), "restic-pinned-"));
  symlinkSync(resticRealBin(), join(bin, "restic"));
  return { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` };
}
const root = process.getuid?.() === 0;
// Release signatures are Ed25519 over raw bytes (openssl pkeyutl -rawin): OpenSSL 3 has it, the LibreSSL that macOS ships as
// /usr/bin/openssl does not. The fixture signs and verifies with the real openssl where both the PATH's and /usr/bin's are OpenSSL 3
// and otherwise models the signature behind the same verify seam (its "immutable" and signer modes are reported in its result).

function scenario(name: string, env?: NodeJS.ProcessEnv): Record<string, unknown> {
  const result = spawnSync("python3", ["-I", fixture, deploy("murage-commands"), deploy("murage-backup"), deploy("backup-excludes.txt"), name, contract],
    { windowsHide: true, encoding: "utf8", timeout: 240_000, env: env ?? process.env });
  expect(result.stderr, `${name} stderr`).not.toMatch(/CHECK FAILED|Traceback/u);
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout.trim().split("\n").pop()!) as Record<string, unknown>;
}

describe("self-service command runner (home side)", () => {
  it("restart: runs once per command id, acknowledges done, never re-runs a replayed id", () => {
    expect(scenario("restart")).toMatchObject({ ok: true, restart: [["restart", "murage-home.service"], ["is-active", "--quiet", "murage-home.service"]] });
  });
  it("backup now (E4): one verified run through the nightly's own unit, run id = command id, ack done, one path-free owner-log entry", () => {
    expect(scenario("backup-now").ok).toBe(true);
  });
  it("backup now: a failed unit, no new complete snapshot, a stale stamp and a failing repository check are each reported failed with the verify result", () => {
    expect(scenario("backup-now-failures").ok).toBe(true);
  });
  it("backup now: one run at a time; a request during or before the end of a run joins it (same run id, no second start), a later one starts a new run", () => {
    expect(scenario("backup-now-join").ok).toBe(true);
  });
  it("backup now: a malformed or expired trigger starts nothing and is still on the owner log", () => {
    expect(scenario("backup-now-refusals").ok).toBe(true);
  });
  it("backup now: a refused request never stands in for a run, an interrupted trigger is still logged, an old snapshot never verifies a partial run", () => {
    expect(scenario("backup-now-review").ok).toBe(true);
  });
  it("backup now: a join entry never extends the window of a finished run, and a nightly that ended before the start is not reported as joined", () => {
    expect(scenario("backup-now-race").ok).toBe(true);
  });
  it("backup now: the Cloud's real payload {runId == command id, verify: true} is the only accepted shape; acks carry the verify word", () => {
    expect(scenario("backup-now-wire").ok).toBe(true);
  });
  it("backup now: no backup starts after its run deadline, and start-up recovery reports an interrupted run failed with verify not_run", () => {
    expect(scenario("backup-now-deadline-restart").ok).toBe(true);
  });
  it("backup now: a nightly that began and ended between the request stamp and the unit probe never verifies the request's own partial run", () => {
    expect(scenario("backup-now-probe-race").ok).toBe(true);
  });
  it("safe mode: one flagged start, failed when the home does not come back, cleared by a normal restart", () => {
    expect(scenario("safe-mode").ok).toBe(true);
  });
  it("refuses unknown commands, unknown fields and shell-shaped values without running anything", () => {
    expect(scenario("refusals").ok).toBe(true);
  });
  it("an interrupted command is reported failed and never re-run; a lost ack is re-sent without re-running", () => {
    expect(scenario("interrupted").ok).toBe(true);
  });
  const linux = process.platform === "linux"; // the start gate is SO_PEERCRED + pidfd (Linux); the home is a Linux role
  it.skipIf(!linux)("update (Lane G r3): installs the signed release into the idle slot, flips `current`, commits only after bounded app health with the inhibit held to the commit, keeps the previous slot sealed, never touches the image-pinned launchers; refuses downgrade, tamper, escape, digest mismatch, launcher list and ABI faults; rolls a dead or unhealthy candidate back to signed bytes", () => {
    expect(scenario("update").ok).toBe(true);
  }, 120_000);
  it.skipIf(!linux)("update: the command names one sequence (the rollout's target or the fleet's promoted one): that release installs, an installed target is done, any other release the channel serves is refused; the updater reports installed sequence, lastResult and Stuck on update-state", () => {
    expect(scenario("update-target").ok).toBe(true);
  });

  it.skipIf(!linux)("update: power lost at every phase leaves the installed slot's bytes untouched, boots run no unverified slot code without a grant, and start-up re-drives to done or failed (T-I5, T-H2b, T-S2)", () => {
    expect(scenario("update-cuts")).toMatchObject({ ok: true, cuts: ["installing", "installed", "flip", "verify", "granted"] });
  }, 120_000);
  it.skipIf(!linux)("update: the journal alone decides; every blocked kind is refused in every phase; a layout the phase does not allow or an unreadable journal is Stuck with the explicit stop and refused by the launcher (T-I1, T-I2a, T-S1, T-I4)", () => {
    expect(scenario("update-phases").ok).toBe(true);
  }, 120_000);
  it.skipIf(!linux)("update: a dead candidate with an unanswering restored release stays pending, is re-driven every loop, and after three counted rollback starts is Stuck: blocking, surfacing its reason, stopping the home, never auto-clearing (T-H2a, Q3)", () => {
    expect(scenario("update-pending").ok).toBe(true);
  }, 120_000);
  it.skipIf(!linux)("update: the start gate grants exactly once per counter write to the home unit's root launcher only; boots and restarts without a grant exit 79 gate_denied; the launcher's decision table holds cell by cell (T-G1, T-G2, T-G4)", () => {
    expect(scenario("gate").ok).toBe(true);
  }, 120_000);
  it.skipIf(!linux)("update: a boot inside flip/verify/rollback reaches the counted verify instead of a false Stuck; six corruption shapes inside the span are Stuck with the stop and no start, rename or grant; the stop precedes every flip back and repeats on resume; an idle home is never touched (T-S2, T-S3, T-W1, T-G5)", () => {
    expect(scenario("transition").ok).toBe(true);
  }, 120_000);
  it.skipIf(!linux)("update: the trust root is read only from its image path and must be intact; the floor is the signed live sequence; a corrupted stored signature makes the rollback Stuck; the idle-slot wipe re-derives its target under the drive lock (T-T1, T-T2, T-T3, T-D1)", () => {
    expect(scenario("trust").ok).toBe(true);
  }, 120_000);
  it.skipIf(!linux)("update: a forged state.json during verify changes nothing the updater decides (T-H4a)", () => {
    expect(scenario("forged").ok).toBe(true);
  });
  it.skipIf(!linux)("murage-home-launch: the seal walk refuses an unsealed file, a writable directory, a foreign owner and an escaping link; its digest is murage-commands'; exec_slot refuses uid 0 and non-slot paths; the supervisor is exec'd through the verified descriptor (T-P6, T-P2)", () => {
    expect(scenario("launcher").ok).toBe(true);
  });
  it("collect_logs: allowed diagnostic events only (free text, short private lines included, become a count), allow-listed units, chunked, sign-in directories never read (Astra SELFSERVICE2 #6)", () => {
    const result = scenario("logs");
    const lines = result.sampleLines as string[];
    expect(lines[0]).toBe("server started on port 8799");
    expect(lines.join("\n")).toContain("line omitted");
    expect(lines.join("\n")).not.toMatch(/diary|4321|prompt/u);
  });
  it("collect_logs: a real [ui-canary] journal line comes out verbatim through redaction and serialization; free text and unlisted codes are only counted", () => {
    expect(scenario("canary-logs").ok).toBe(true);
  });
  it.skipIf(!has("age") || !has("zstd"))("export: age-encrypted tar.zst at the contract path, no sign-ins, no secrets, key never in a file; the size limit and disk headroom hold during production; abandoned staging removed (Astra SELFSERVICE2 #7, P2)", () => {
    const names = scenario("export").exported as string[];
    expect(names).toContain("data/home/work/report.md");
    expect(names.some((n) => /\.claude|\.codex|\.grok|\.kimi-code|home\/secrets|Cookies|engine-homes\/[^/]+\/(bots\/[^/]+\/)?signin/u.test(n))).toBe(false);
  });
  it("accepts exactly the control plane's commands (shared contract); the export key is the age identity age itself accepts", () => {
    expect(scenario("contract")).toMatchObject({ ok: true, ...(has("age-keygen") ? { ageChecked: true } : {}) });
  });
  it("never starts a command after its run deadline, and never swaps data after it (Astra SELFSERVICE1 #8)", () => {
    expect(scenario("deadline").ok).toBe(true);
  });
  it("recovers an interrupted reset at start even when the control plane no longer lists it", () => {
    expect(scenario("startup-recovery").ok).toBe(true);
  });
  it("an interrupted data swap rolls back exactly (backup-only names too) at every rename, or finishes from the durable swap record even after staging is gone (Astra SELFSERVICE2 #3)", () => {
    expect(scenario("swap-recovery").ok).toBe(true);
  });
  it("a finished result the control plane did not acknowledge is re-sent on its own, without the command being listed (Astra SELFSERVICE2 #3)", () => {
    expect(scenario("unacked-retry").ok).toBe(true);
  });
  it("reset changes nothing unless writers are confirmed stopped, the pre-reset backup exits 0 with a verified snapshot, and the source nightly is complete (Astra SELFSERVICE2 #1)", () => {
    expect(scenario("reset-safety").ok).toBe(true);
  });
  it("sign-ins under folders the backup lacks are kept, parents recreated, never through a link (Astra SELFSERVICE2 P2)", () => {
    expect(scenario("carry").ok).toBe(true);
  });
  it("the home's devices, revocations and spent pair holds are never rolled back by a reset (Astra SELFSERVICE2 #2)", () => {
    expect(scenario("auth-state").ok).toBe(true);
  });
  it("reset and undo write restore_pending into the staged messages.db before the swap; nothing without a database; a cut swap leaves no marker (RESTORE-PARK T20, C3a)", () => {
    expect(scenario("park-marker").ok).toBe(true);
  });
  it("export upload parses the provisioner's sftp://user@host:23/restic and keeps the port (Astra SELFSERVICE2 #8)", () => {
    expect(scenario("upload").ok).toBe(true);
  });
  it("a sign-in carry that fails after the swap stays pending (never done), blocks data work, and completes later (Astra SELFSERVICE3 #2)", () => {
    expect(scenario("carry-pending").ok).toBe(true);
  });
  it("a reset after a bot has run moves and deletes its immutable workspace placeholders, freezes them again in place, finishes, and recovers idempotently from a crash mid-carry (Astra preaudit cloud-home H1)", () => {
    expect(scenario("placeholders")).toMatchObject({ ok: true, immutable: root ? expect.stringMatching(/real|emulated/u) : "emulated" });
  });
  it("a restored file where a sign-in's folder belongs refuses the reset before anything is swapped (Astra SELFSERVICE3 #2)", () => {
    expect(scenario("carry-blocked").ok).toBe(true);
  });
  it("no start of the home (recovery timer, boot or explicit) passes an unresolved reset; a late reboot mid-reset recovers correctly (Astra SELFSERVICE5 #1, #3c)", () => {
    expect(scenario("inhibit").ok).toBe(true);
  });
  it("the start inhibition is flushed (directory entry included) before writers stop, and terminal records before it is lifted: power cuts that lose unflushed changes never let the home start over an unresolved reset (Astra SELFSERVICE6 #1)", () => {
    expect(scenario("durability")).toMatchObject({ ok: true, durability: ["cut-at-stop", "cut-mid-reset", "cut-after-lift"] });
  });
  it.skipIf(!has("age") || !has("zstd"))("the export run deadline stops production independently of output (Astra SELFSERVICE3 #5)", () => {
    expect(scenario("export-deadline").ok).toBe(true);
  });
  it.skipIf(!resticApplies)("reset then undo round trip with real restic (sign-ins kept locally, snapshot kept 9 days from completion)", () => {
    expect(scenario("reset", pinnedRestic()).resetAcks).toEqual(["done", "done", "failed"]);
  }, 120_000);
  it.skipIf(!resticApplies)("ARB-BKIMG2 F6: a nightly's stage left by a crash is not in the pre-reset snapshot, so undo keeps the live rows", () => {
    expect(scenario("stale-stage", pinnedRestic())).toMatchObject({ ok: true, undoRows: [11, 11] });
  }, 120_000);
  it.skipIf(!resticApplies)("ds-restore1 end to end with real restic: backup, change a file and a chat, reset brings the night's back, undo the new ones; the own-server connection stays through both (I2), website logins do not come back (G2)", () => {
    expect(scenario("reset-own-server", pinnedRestic())).toMatchObject({ ok: true, ownServerAfterReset: true, ownServerAfterUndo: true });
  }, 120_000);
  it("restorehome1 D3: a reset to a nightly older than this image (sign-in tables without the columns added since) runs and carries every current column", () => {
    expect(scenario("reset-old-schema")).toMatchObject({ ok: true, oldSchemaReset: [["reset_from_backup", "done"]] });
  });
  it("restorehome1 D1: a pre-reset snapshot restic stored but the run could not verify has a keep record and is forgotten at keepUntil", () => {
    expect(scenario("reset-keep-orphan")).toMatchObject({ ok: true, orphanKeepRecord: true });
  });
  it("restorehome1 D2: a damaged keep record never stops the prune of the expired ones after it", () => {
    expect(scenario("prune-damaged")).toMatchObject({ ok: true, prunedPastDamaged: [["d".repeat(64)]] });
  });
  it.skipIf(!resticApplies)("restorehome2 (1): a pre-reset snapshot that is present but cannot be read back in full (a damaged older pack) fails the reset with nothing changed", () => {
    expect(scenario("reset-unreadable-pin", pinnedRestic())).toMatchObject({ ok: true, unreadablePin: [["reset_from_backup", "failed"]], liveKept: true });
  }, 120_000);
  it("restorehome2 (2): an exclusion list missing a required entry refuses the reset before anything is stopped or backed up", () => {
    expect(scenario("reset-excludes")).toMatchObject({ ok: true, excludesReset: [["reset_from_backup", "failed"]], excludesBackups: 0 });
  });
  it("restorehome2 (3): at every power cut point after the carry is recorded, every carry rename is already on the data volume", () => {
    expect(scenario("carry-power-cut")).toMatchObject({ ok: true, carryLostAtCut: [] });
  });
  it("restorehome2 (4a): a restored volume without this machine's marker is refused before the swap, nothing changed", () => {
    expect(scenario("reset-no-marker")).toMatchObject({ ok: true, noMarkerReset: [["reset_from_backup", "failed"]] });
  });
  it("restorehome2 (4b): a restored Cloud that never answers its health check is put back by itself and reported failed, also after a power cut at any step of the way back", () => {
    expect(scenario("reset-unhealthy")).toMatchObject({ ok: true, unhealthyReset: [["reset_from_backup", "failed"]] });
  });
  it("restorehome2 (5): a keep record with a missing or damaged date is kept with one log line, and the sweep goes on", () => {
    expect(scenario("prune-dates")).toMatchObject({ ok: true, datesKept: [true, true, true, true, false], datesLogLines: 4 });
  });
  it("arb-restorehome1 (1): the old files are deleted only after one plain look finds no path that is never in a backup left in them", () => {
    expect(scenario("arb-look")).toMatchObject({ ok: true, lookKeyCopies: 1 });
  });
  it("arb-restorehome1 (2): a temporary record left by a crash never holds the home and is removed at start", () => {
    expect(scenario("arb-tmp")).toMatchObject({ ok: true, tmpHolds: false, tmpLeft: [] });
  });
  it("arb-restorehome1 (3): the tunnel stays closed during the check and opens only after the result is recorded", () => {
    expect(scenario("arb-door").ok).toBe(true);
  });
  it("arb-restorehome1 (4): Reset runs Undo's own check on its pin and fails with nothing changed when Undo would refuse it", () => {
    expect(scenario("arb-pin")).toMatchObject({ ok: true, pinAcks: [["reset_from_backup", "failed"]] });
  });
  it("arb-restorehome1 (7): the check runs on the clock; a migration that reports progress is not a failure", () => {
    expect(scenario("arb-clock")).toMatchObject({ ok: true });
  });
  it("arb-restorehome1 (7, 8): room on the data volume is checked before anything stops; an unfinished check holds other commands", () => {
    expect(scenario("arb-room")).toMatchObject({ ok: true, roomAcks: [["reset_from_backup", "failed"]], checkingHolds: [["restart_service", "failed"]] });
  });
  it.skipIf(!root || !has("restic") || !has("losetup"))("reset then undo round trip on a loopback ext4 volume", () => {
    expect(scenario("reset-loop")).toMatchObject({ ok: true, resetAcks: ["done", "done", "failed"] });
  }, 120_000);
});

describe("safe mode in the app", () => {
  it("holds every channel and is off by default", () => {
    const db = new DatabaseSync(":memory:");
    try {
      new CloudSessions(db);
      expect(new HomeExecutionGate(db, () => true).channelsOpen("telegram")).toBe(true);
      const safe = new HomeExecutionGate(db, () => true, true);
      expect(safe.safeMode).toBe(true);
      expect(safe.open()).toBe(true);
      for (const channel of ["telegram", "slack", "discord"] as const) expect(safe.channelsOpen(channel)).toBe(false);
    } finally { db.close(); }
  });
  it("reaches the server only through the supervisor's allow-listed environment", () => {
    const contract = homeBootContract({ MURAGE_CLOUD_ROLE: "home", MURAGE_CLOUD_MACHINE_ID: "fixture-home", MURAGE_CLOUD_ADMIN_URL: "https://admin.murage.test",
      MURAGE_PUBLIC_ORIGIN: "https://home.murage.test", MURAGE_CLOUD_BOOTSTRAP_SECRET: "b".repeat(32), MURAGE_SITE_ORIGIN: "https://murage.test" })!;
    expect(homeServerEnvironment(contract, "UTC")).not.toHaveProperty("MURAGE_SAFE_MODE");
    const env = homeServerEnvironment(contract, "UTC", "8800", true);
    expect(env.MURAGE_SAFE_MODE).toBe("1");
    expect(Object.keys(env).sort()).toEqual([...HOME_SERVER_ENV_KEYS, ...HOME_SERVER_OPTIONAL_ENV_KEYS].sort());
  });
  it("routines, user add-ons and the start script honour it; the flag is consumed at start", () => {
    const index = readFileSync(fileURLToPath(new URL("../index.ts", import.meta.url)), "utf8");
    expect(index).toContain('process.env.MURAGE_SAFE_MODE === "1"');
    expect(index).toMatch(/automaticPaused: \(\) => [^\n]*homeExecutionGate\?\.safeMode === true/u);
    // MAIN RULING INT-CONFLICT-DEFAULT 4a52b5ca627 fa47405651f: the authenticated service level is now passed explicitly; the safe-mode ceiling stays.
    expect(index).toContain('ownServersAllowedFor(bot, serviceNoLimits(dispatchClaimId, threadId, bot.id)) && homeExecutionGate?.safeMode !== true');
    const start = readFileSync(deploy("start-home.sh"), "utf8");
    expect(start.indexOf("rm -f /run/murage-safe-mode")).toBeLessThan(start.indexOf("murage-enroll"));
    expect(start).toContain("export MURAGE_SAFE_MODE=1");
    // The flag reaches node only through the launcher's environment, built from scratch (LANE-G r3 sec. 7).
    const launcher = readFileSync(deploy("murage-home-launch.py"), "utf8");
    expect(launcher).toContain('safe_mode = os.environ.get("MURAGE_SAFE_MODE") == "1"');
    expect(launcher).toContain('env["MURAGE_SAFE_MODE"] = "1"');
  });
  it("the runner unit outlives the home unit it restarts", () => {
    const unit = readFileSync(deploy("murage-commands.service"), "utf8");
    expect(unit).not.toMatch(/PartOf=|BindsTo=/u);
    const image = readFileSync(deploy("build-image.sh"), "utf8");
    expect(image).toContain("systemctl enable murage-commands.service");
    expect(image).toContain("install -o root -g root -m 0755 deploy/cloud-home/murage-commands /usr/local/libexec/murage-commands");
  });
});

// ARB-IMG1024BK L2 (F3): murage-commands makes a sign-in table the restored database lacks from its checked-in AUTH_SCHEMA, never from
// sql read out of the live database. That schema must stay the tables as the server leaves them (columns, types, defaults, keys).
describe("the reset's sign-in schema", () => {
  it("is exactly what CloudSessions makes, for every carried table", () => {
    const code = `import importlib.machinery, importlib.util, json, sys
loader = importlib.machinery.SourceFileLoader("mc", sys.argv[1]); spec = importlib.util.spec_from_loader(loader.name, loader)
m = importlib.util.module_from_spec(spec); loader.exec_module(m)
print(json.dumps({"tables": list(m.AUTH_TABLES), "schema": m.AUTH_SCHEMA}))`;
    const run = spawnSync("python3", ["-I", "-c", code, deploy("murage-commands")], { encoding: "utf8" });
    expect(run.status, run.stderr).toBe(0);
    const { tables, schema } = JSON.parse(run.stdout) as { tables: string[]; schema: Record<string, string> };
    expect(Object.keys(schema).sort()).toEqual([...tables].sort());
    const server = new DatabaseSync(":memory:"); new CloudSessions(server);
    const checkedIn = new DatabaseSync(":memory:");
    for (const table of tables) checkedIn.exec(schema[table]);
    const columns = (db: DatabaseSync, table: string) => db.prepare(`PRAGMA table_info("${table}")`).all();
    for (const table of tables) expect(columns(checkedIn, table), table).toEqual(columns(server, table));
  });
});
