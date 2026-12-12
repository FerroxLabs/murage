// SPDX-License-Identifier: AGPL-3.0-or-later
// The cloudflared a Cloud home image actually installs (/usr/local/libexec/murage-cloudflared, the home's only tunnel
// client) must carry Cloudflare's 2026.11 security fixes (2026.11.0 VULN-170057: Access bypass with matrix parameters;
// 2026.11.2 TUN-11396: golang.org/x/net and x/crypto) and be the same release the desktop app stages. The image build
// needs a root Ubuntu builder, so this runs build-image.sh's own lines, taken verbatim from the script: the x86_64 case
// arm, the per-architecture digest table and the download -> sha256sum -c -> install block. Only two things are swapped:
// curl serves the official release asset from an offline fixture (and refuses any other URL), and install writes under
// a temp root instead of /. Then the installed executable is asked for its own version.
// Nightly/fixture-only: needs a linux-x64 host and MURAGE_CLOUDFLARED_FIXTURE_RELEASES=<dir>/<version>/cloudflared-linux-amd64
// holding the official assets (GitHub release digests), at least the pinned version.
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { removeTempDirSync } from "../testing/cleanup.ts";
import { CLOUDFLARED_VERSION } from "../../scripts/prepare-cloudflared.mjs";

const repo = (name: string) => fileURLToPath(new URL(`../../${name}`, import.meta.url));
const fixtures = process.env.MURAGE_CLOUDFLARED_FIXTURE_RELEASES;
const SECURITY_FLOOR = [2026, 11, 0];
// Engine sweep target (MAIN-RULING :18161 (4)): never install a release older than 2026.12.0.
const RELEASE_FLOOR = [2026, 12, 0];
const atLeast = (version: number[], floor: number[]) => {
  for (let i = 0; i < floor.length; i++) if (version[i] !== floor[i]) return version[i] > floor[i];
  return true;
};
const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) removeTempDirSync(dir);
});

// Verbatim slices of the real script; each must exist exactly once.
function slice(build: string, pattern: RegExp, what: string) {
  const all = [...build.matchAll(new RegExp(pattern.source, `${pattern.flags.replace("g", "")}g`))];
  if (all.length !== 1) throw new Error(`build-image.sh: expected one ${what}, found ${all.length}`);
  return all[0][0];
}

// curl -fsSL URL -o DEST: only an official cloudflared release asset URL is served, from <fixtures>/<version>/<asset>.
const CURL = `#!/bin/bash
url= out=
while (($#)); do case $1 in -o) out=$2; shift 2 ;; -*) shift ;; *) url=$1; shift ;; esac; done
printf '%s\\n' "$url" >> "$CURL_LOG"
re='^https://github\\.com/cloudflare/cloudflared/releases/download/([0-9.]+)/(cloudflared-linux-(amd64|arm64))$'
[[ $url =~ $re ]] || { echo "curl shim: no fixture for $url" >&2; exit 22; }
src=$FIXTURES/\${BASH_REMATCH[1]}/\${BASH_REMATCH[2]}
[[ -f $src && -n $out ]] || { echo "curl shim: missing $src" >&2; exit 22; }
cp "$src" "$out"
`;
// install [-d] [-o U] [-g G] [-m MODE] ... : same modes, owner flags dropped, absolute destinations under $DESTROOT.
const INSTALL = `install() {
  local dir= mode= args=()
  while (($#)); do case $1 in -d) dir=1; shift ;; -o|-g) shift 2 ;; -m) mode=$2; shift 2 ;; *) args+=("$1"); shift ;; esac; done
  if [[ -n $dir ]]; then for d in "\${args[@]}"; do mkdir -p "$DESTROOT$d"; [[ -z $mode ]] || chmod "$mode" "$DESTROOT$d"; done; return; fi
  local dest=\${args[-1]}; [[ $dest = /* ]] && dest=$DESTROOT$dest
  command install \${mode:+-m "$mode"} "\${args[@]:0:\${#args[@]}-1}" "$dest"
}
`;

describe.skipIf(!fixtures || `${process.platform}-${process.arch}` !== "linux-x64")("Cloud home image cloudflared", () => {
  it("build-image.sh downloads, verifies and installs a cloudflared at or above the 2026.11 security floor, the desktop pin", () => {
    const build = readFileSync(repo("deploy/cloud-home/build-image.sh"), "utf8");
    const arm = slice(build, /^ {2}x86_64\) [^\n]* ;;$/m, "x86_64 case arm").replace(/^ {2}x86_64\) | ;;$/g, "");
    const table = slice(build, /^declare -A cloudflared_sha256_by_arch=\([^\n]*\)$/m, "cloudflared digest table");
    const block = slice(build, /^cloudflared_version=[^\n]*\n[\s\S]*?\n\S[^\n]*\/usr\/local\/libexec\/murage-cloudflared$/m, "cloudflared install block");

    const work = mkdtempSync(join(tmpdir(), "murage-image-cloudflared-"));
    temps.push(work);
    const bin = join(work, "bin");
    const stage = join(work, "stage");
    const destroot = join(work, "root");
    spawnSync("mkdir", ["-p", bin, stage, destroot]);
    writeFileSync(join(bin, "curl"), CURL);
    chmodSync(join(bin, "curl"), 0o755);
    const script = ["set -euo pipefail", "machine=x86_64", `stage=${JSON.stringify(stage)}`, arm, table, INSTALL, block, ""].join("\n");
    writeFileSync(join(work, "segment.sh"), script);
    const ran = spawnSync("bash", [join(work, "segment.sh")], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, FIXTURES: fixtures, DESTROOT: destroot, CURL_LOG: join(work, "curl.log") },
      timeout: 60_000,
    });
    const urls = readFileSync(join(work, "curl.log"), "utf8");
    expect(ran.status, `build-image.sh cloudflared block failed (download or digest check): ${ran.stderr}`).toBe(0);
    expect(urls.trim().split("\n")).toEqual([expect.stringMatching(/^https:\/\/github\.com\/cloudflare\/cloudflared\/releases\/download\/[0-9.]+\/cloudflared-linux-amd64$/)]);

    const installed = join(destroot, "usr/local/libexec/murage-cloudflared");
    const probe = spawnSync(installed, ["--version"], { encoding: "utf8", timeout: 10_000 });
    const reported = /cloudflared version (\d+)\.(\d+)\.(\d+) /.exec(`${probe.stdout}`)?.slice(1).map(Number) ?? [];
    expect(reported.length === 3 && atLeast(reported, SECURITY_FLOOR), `image cloudflared said: ${probe.stdout}${probe.stderr}${probe.error ?? ""}`).toBe(true);
    expect(atLeast(reported, RELEASE_FLOOR), `image cloudflared ${reported.join(".")} is older than ${RELEASE_FLOOR.join(".")}`).toBe(true);
    expect(reported.join("."), "the image and the desktop app ship the same cloudflared").toBe(CLOUDFLARED_VERSION);
  }, 90_000);
});
