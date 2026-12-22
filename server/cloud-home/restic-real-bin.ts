// SPDX-License-Identifier: AGPL-3.0-or-later
// The real restic the home image runs (0.16.4, the Ubuntu 24.04 package build), for the backup witnesses that must not use a fake.
// Owners: this helper and its witnesses = the cl-bkpage lineage; the binary in the test image and on CI runners = MAIN (ci.yml installs it).
// R34 (MC63): these witnesses never skip on Linux. A missing binary, or one whose bytes are not the pinned ones, makes them fail.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";

export const RESTIC_HOME_VERSION = "0.16.4";
/** SHA-256 of the pinned binary (Ubuntu 24.04 restic 0.16.4, amd64). */
export const RESTIC_HOME_SHA256 = ["9b3220dcd4b60ed28e65f4c82641a4411835f4edb8071646aa06b931f3ff092e"];
/** ROUND 11 A5: the fixed absolute paths tried when RESTIC_REAL_BIN is unset; never a restic found on PATH. */
export const RESTIC_DEFAULT_PATHS = ["/tools/bin/restic-0.16.4", "/usr/bin/restic"];

/** Only Linux x64 can run the pinned binary; elsewhere the witnesses do not apply. */
export const resticApplies = process.platform === "linux" && process.arch === "x64";

/** The real path of the pinned binary. Throws (the witness fails) when no candidate holds the pinned bytes.
 *  ROUND 11 A5: RESTIC_REAL_BIN, when set, is the only candidate: it must be absolute, resolve (a dangling link fails) and match the
 *  checksum, else this throws; it never falls back to another path or to PATH. Unset: the fixed absolute paths above, resolved. */
export function resticRealBin(env: NodeJS.ProcessEnv = process.env, defaults: string[] = RESTIC_DEFAULT_PATHS): string {
  const named = env.RESTIC_REAL_BIN;
  if (named !== undefined && named !== "") {
    if (!isAbsolute(named)) throw new Error(`RESTIC_REAL_BIN must be an absolute path; got ${JSON.stringify(named)}`);
    let real: string;
    try {
      real = realpathSync(named);
    } catch {
      throw new Error(`RESTIC_REAL_BIN does not resolve (missing or dangling): ${named}`);
    }
    const sum = sha256(real);
    // CI names the upstream Linux amd64 executable explicitly. Keep the default paths package-only.
    const upstream = "22d49f5309e1f846f728b512069de25584bf7163dc2ebcda872ff2ad642a1995";
    if (sum !== upstream && !RESTIC_HOME_SHA256.includes(sum)) throw new Error(`RESTIC_REAL_BIN ${named} is not restic ${RESTIC_HOME_VERSION} (sha256 ${sum})`);
    return real;
  }
  const seen: string[] = [];
  for (const path of defaults) {
    if (!isAbsolute(path) || !existsSync(path)) continue;
    const real = realpathSync(path);
    const sum = sha256(real);
    if (RESTIC_HOME_SHA256.includes(sum)) return real;
    seen.push(`${path} sha256 ${sum}`);
  }
  throw new Error(`restic ${RESTIC_HOME_VERSION} with the pinned checksum is required (RESTIC_REAL_BIN, ${defaults.join(" or ")}); found: ${seen.join(", ") || "none"}`);
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}
