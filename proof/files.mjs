// Only the published Apple silicon ZIP entry is authoritative for this proof.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, createReadStream, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function hosted() {
  if (process.env.GITHUB_ACTIONS !== "true" || process.env.RUNNER_ENVIRONMENT !== "github-hosted" ||
      process.platform !== "darwin" || process.arch !== "arm64" || !process.env.RUNNER_TEMP)
    throw new Error("Only for a GitHub-hosted Apple silicon Mac");
}
export function parseLeg(input) {
  const leg = { ring: "", sabotage: "none", ...JSON.parse(input) };
  for (const v of [leg.from, leg.to]) if (typeof v !== "string" || !/^\d+\.\d+\.\d+$/.test(v)) throw new Error("invalid version");
  const delta = leg.to.split(".").map((n, i) => Number(n) - Number(leg.from.split(".")[i])).find(n => n);
  if (!(delta > 0)) throw new Error("expected a newer version");
  if (!["feed", "stub"].includes(leg.road)) throw new Error("invalid road");
  if (!["none", "withhold", "data", "mislabel"].includes(leg.sabotage)) throw new Error("invalid sabotage");
  if (["withhold", "mislabel"].includes(leg.sabotage) && leg.road !== "stub") throw new Error("this sabotage needs the stub road");
  if (!["", "internal"].includes(leg.ring) || (leg.ring && leg.road !== "feed")) throw new Error("invalid ring");
  return leg;
}
export const zip = v => `Murage-${v}-arm64.zip`;
export const release = (v, name) => `https://github.com/FerroxLabs/murage-releases/releases/download/v${v}/${name}`;
export function metadata(yml, v) {
  const rows = yml.replaceAll("\r", "").split(/^  - url: /m);
  const header = rows.shift(), entries = rows.filter(row => row.split("\n")[0] === zip(v));
  const sha512 = entries[0]?.match(/^    sha512: ([A-Za-z0-9+/]{86}==)$/m)?.[1];
  const size = Number(entries[0]?.match(/^    size: (\d+)$/m)?.[1]);
  if (header.match(/^version: (.+)$/m)?.[1] !== v || entries.length !== 1 || !sha512 || !Number.isSafeInteger(size) || size <= 0)
    throw new Error(`expected one ${zip(v)} with size and SHA-512 in latest-mac.yml for ${v}`);
  return { sha512, size };
}
export async function verify(file, want) {
  if (statSync(file).size !== want.size) throw new Error(`wrong size for ${file}`);
  const s512 = createHash("sha512"), s256 = createHash("sha256");
  for await (const part of createReadStream(file)) { s512.update(part); s256.update(part); }
  if (s512.digest("base64") !== want.sha512) throw new Error(`wrong SHA-512 for ${file}`);
  return s256.digest("hex");
}
async function download(root, v) {
  const dir = join(root, `v${v}`); mkdirSync(dir, { recursive: true });
  const get = name => execFileSync("curl", ["-fsSL", "--retry", "5", "--retry-all-errors", "-o", join(dir, name), "--", release(v, name)], { stdio: "inherit" });
  get("latest-mac.yml");
  const want = metadata(readFileSync(join(dir, "latest-mac.yml"), "utf8"), v);
  get(zip(v));
  console.log(`${zip(v)} matches latest-mac.yml, sha256 ${await verify(join(dir, zip(v)), want)}`);
}
if (import.meta.main) {
  hosted();
  const leg = parseLeg(process.env.LEG), root = join(process.env.RUNNER_TEMP, "proof", "files");
  await download(root, leg.from);
  if (leg.sabotage === "mislabel") {
    const old = join(root, `v${leg.from}`), dir = join(root, `v${leg.to}`); mkdirSync(dir, { recursive: true });
    copyFileSync(join(old, zip(leg.from)), join(dir, zip(leg.from)));
    writeFileSync(join(dir, "latest-mac.yml"), readFileSync(join(old, "latest-mac.yml"), "utf8").replace(/^version: .+$/m, `version: ${leg.to}`));
    console.log(`${zip(leg.from)} announced as ${leg.to} on loopback`);
  } else await download(root, leg.to);
}
