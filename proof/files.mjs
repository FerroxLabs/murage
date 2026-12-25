// Puts the signed files of both versions in <temp>/proof/files/v<version>/ and holds each installer to the sha512 its own latest.yml names.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, copyFileSync, createReadStream, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const leg = { installer: "", feedfile: "", ring: "", sabotage: "none", ...JSON.parse(process.env.LEG) }, root = join(process.env.RUNNER_TEMP, "proof", "files");
for (const v of [leg.from, leg.to]) if (!/^\d+\.\d+\.\d+$/.test(v)) throw new Error(`not a version: ${v}`);
if (!["feed", "stub"].includes(leg.road)) throw new Error(`not a road: ${leg.road}`);
const get = (url, file, must = true) => {
  if (!/^https:\/\//.test(url)) throw new Error(`not an https URL: ${url}`);
  try { execFileSync("curl", ["-fsSL", "--retry", "5", "--retry-all-errors", "-o", file, "--", url], { stdio: "inherit" }); } catch (error) { if (must) throw error; console.log(`not there: ${url}`); }
};
const release = (v, name) => `https://github.com/FerroxLabs/murage-releases/releases/download/v${v}/${name}`;
async function version(v, from) {
  const dir = join(root, `v${v}`), setup = `Murage-${v}-setup.exe`; mkdirSync(dir, { recursive: true });
  if (from.startsWith("run:")) {   // the signed package of a release run, before it is published
    const id = from.slice(4), zip = join(root, "run.zip"), un = join(root, "run");
    if (!/^\d+$/.test(id)) throw new Error("run: needs a number");
    const list = JSON.parse(execFileSync("gh", ["api", `repos/${process.env.GITHUB_REPOSITORY}/actions/runs/${id}/artifacts?per_page=100`], { encoding: "utf8" }));
    const found = list.artifacts.find(a => a.name === "windows-release"); if (!found) throw new Error(`run ${id} has no windows-release`);
    const out = openSync(zip, "w"); execFileSync("gh", ["api", `repos/${process.env.GITHUB_REPOSITORY}/actions/artifacts/${found.id}/zip`], { stdio: ["ignore", out, "inherit"] }); closeSync(out);
    mkdirSync(un, { recursive: true }); execFileSync(join(process.env.SystemRoot, "System32", "tar.exe"), ["-xf", zip, "-C", un], { stdio: "inherit" });
    const all = readdirSync(un, { recursive: true }).map(String); console.log(`artifact holds:\n  ${all.join("\n  ")}`);
    for (const name of [setup, `${setup}.blockmap`, "latest.yml"]) { const at = all.find(p => p.split(/[\\/]/).pop() === name); if (at) copyFileSync(join(un, at), join(dir, name)); }
  } else {
    get(from || release(v, setup), join(dir, setup));
    get(from ? leg.feedfile : release(v, "latest.yml"), join(dir, "latest.yml"));
    get(from ? `${from}.blockmap` : release(v, `${setup}.blockmap`), join(dir, `${setup}.blockmap`), false);
  }
  for (const name of [setup, "latest.yml"]) if (!existsSync(join(dir, name))) throw new Error(`${v}: no ${name}`);
  const yml = readFileSync(join(dir, "latest.yml"), "utf8"), named = yml.match(/^version: (.+)$/m)?.[1].trim(), want = yml.match(/^sha512: (.+)$/m)?.[1].trim();
  const s512 = createHash("sha512"), s256 = createHash("sha256"); for await (const part of createReadStream(join(dir, setup))) { s512.update(part); s256.update(part); }
  const got = s512.digest("base64"); if (named !== v || got !== want) throw new Error(`${setup} is not the file its latest.yml names (version ${named}, sha512 ${got}, want ${want})`);
  console.log(`${setup} sha256 ${s256.digest("hex")} fits its latest.yml`);
}
await version(leg.from, "");
if (leg.sabotage === "mislabel") {   // the installed version's own setup, announced as the newer version: the app must offer it, load it and refuse it
  const old = join(root, `v${leg.from}`), dir = join(root, `v${leg.to}`), setup = `Murage-${leg.from}-setup.exe`; mkdirSync(dir, { recursive: true });
  copyFileSync(join(old, setup), join(dir, setup)); writeFileSync(join(dir, "latest.yml"), readFileSync(join(old, "latest.yml"), "utf8").replace(/^version: .+$/m, `version: ${leg.to}`)); console.log(`${setup} is announced as ${leg.to}`);
} else await version(leg.to, leg.road === "stub" ? leg.installer : "");
