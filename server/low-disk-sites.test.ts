// SPDX-License-Identifier: AGPL-3.0-or-later
// _small/lowdisk-sites-DESIGN.md rev1 SITE ROWS (D2-D5; FABLE n4:16210 High, MAIN-RULING n4:16227 (5)): a start write that meets low disk inside a
// caller that swallows the error still turns the start read-only. The real start cannot make these lines the first failing write on one volume (r5
// probe1.log), so each row drives its site through the production function in a fresh process (testing/low-disk-site-driver.ts) after the start's
// own startMode + bootBusyExit, on the real /strict tmpfs filled to 0 bytes: real SQLITE_FULL and ENOSPC, no stub. The rest of the chain is on the
// real path: R0f/R0d (read-only start serves read-only), R0c/W4 (74, next start read-only).
// BASE RED (v6a 667b31e785): A3 on S-EXEC, S-STMT, S-REC (the write is swallowed, the process stays writable). S-AFTER is a guard, green on base.
import { spawnSync } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const onStrictMount = (() => { try { return readFileSync("/proc/mounts", "utf8").split("\n").some(line => line.split(" ")[1] === "/strict"); } catch { return false; } })();

function drive(row: string): Record<string, unknown> {
  const dir = join("/strict", "sites", row);
  rmSync(dir, { recursive: true, force: true });
  const run = spawnSync(process.execPath, [join(SERVER_DIR, "testing", "low-disk-site-driver.ts"), row, dir], {
    cwd: join(SERVER_DIR, ".."), encoding: "utf8", timeout: 60_000,
    env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: join(dir, "home"), USERPROFILE: join(dir, "home") },
  });
  rmSync(dir, { recursive: true, force: true });
  const line = run.stdout.split("\n").find(text => text.startsWith("SITE-RESULT "));
  return line ? { ...JSON.parse(line.slice("SITE-RESULT ".length)), out: "" } : { out: `${run.stdout}\n${run.stderr}`.slice(-3000) };
}

describe.skipIf(!onStrictMount)("DESIGN 6 site rows: a swallowed low-disk start write still turns the start read-only", () => {
  for (const [row, reached] of [["S-EXEC", "low-disk"], ["S-STMT", "low-disk"], ["S-REC", "logged-ENOSPC"]] as const) {
    it(`${row} in the start window`, { timeout: 90_000 }, () => {
      const r = drive(row);
      expect({ mode: r.mode, readOnlyBefore: r.readOnlyBefore, out: r.out }).toEqual({ mode: "normal", readOnlyBefore: false, out: "" }); // A1 setup
      expect(r.reached, JSON.stringify(r)).toBe(reached); // A2 the site's write met the full disk
      expect(r.readOnly, JSON.stringify(r)).toBe(true); // A3 THE RECEIPT LINE
      expect({ reason: r.reason, diskLow: r.diskLow, admission: r.admission }).toEqual({ reason: "start-write", diskLow: "read-only", admission: "DiskFloorRefusal" }); // A4
    });
  }
  it("S-AFTER (guard) the same three writes after the window closed leave the process writable", { timeout: 90_000 }, () => {
    const r = drive("S-AFTER");
    expect({ mode: r.mode, readOnlyBefore: r.readOnlyBefore, out: r.out }).toEqual({ mode: "normal", readOnlyBefore: false, out: "" }); // A1 setup
    expect(r.reached, JSON.stringify(r)).toBe("logged-ENOSPC,low-disk,low-disk"); // A2
    expect(r.readOnly, JSON.stringify(r)).toBe(false); // A3 THE RECEIPT LINE
  });
});
