#!/usr/bin/env node
// What is behind, printed at the start of every release train:
//   node scripts/libs-behind.mjs          only what is behind
//   node scripts/libs-behind.mjs --all    every row
// Reads package.json (the version pnpm-lock.yaml resolved) and the pinned
// binaries, and asks the npm, PyPI and GitHub public APIs for the newest
// release. It changes nothing and sends nothing but the package names. A
// release younger than three days is marked: pnpm refuses it
// (minimumReleaseAge) and so should a pin. GitHub limits calls without an
// account by address: with GH_TOKEN set, that token goes to api.github.com only.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";

const DAY = 86_400_000;
export const MIN_AGE_DAYS = 3;

/** Binaries pinned outside package.json: where the pin is, and who publishes it. */
export const PINNED = [
  { name: "cua-driver (this computer)", source: "server/local-computer.ts", pattern: /CUA_DRIVER_VERSION = "([^"]+)"/, npm: "@trycua/cua-driver" },
  { name: "cua-driver (container)", source: "server/container-computer.ts", pattern: /CUA_DRIVER_VERSION = "([^"]+)"/, pypi: "cua-driver" },
  { name: "cua-driver (cloud computer)", source: "server/remote-computer.ts", pattern: /REMOTE_CUA_VERSION = "([^"]+)"/, pypi: "cua-driver" },
  { name: "agent-browser", source: "server/browser-engine-release.ts", pattern: /AGENT_BROWSER_VERSION = "([^"]+)"/, npm: "agent-browser" },
  { name: "cloudflared", source: "scripts/prepare-cloudflared.mjs", pattern: /CLOUDFLARED_VERSION = "([^"]+)"/, github: "cloudflare/cloudflared" },
];

/** Kept back on purpose: what it waits for, printed beside the row that is behind. */
export const HELD = {
  jimp: "held for baileys: part of the WhatsApp runtime, and baileys accepts only jimp 1.x",
  "@trycua/cua-driver-previous": "held on purpose: the previous driver, kept beside the new one",
};

const parts = (version) => version.replace(/^v/, "").split(/[-+]/)[0].split(".").map(Number);
const stable = (version) => /^v?\d+(\.\d+)*$/.test(version);
/** Release order; a prerelease sorts before its release. */
export function compareVersions(a, b) {
  const x = parts(a), y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return Number(stable(a)) - Number(stable(b));
}

/** Every pin of this checkout: [{ name, current, npm | pypi | github }]. */
export function readPins(read) {
  const manifest = JSON.parse(read("package.json"));
  const locked = parse(read("pnpm-lock.yaml")).importers["."];
  const rows = [];
  for (const group of ["dependencies", "optionalDependencies", "devDependencies"]) {
    for (const name of Object.keys(manifest[group] ?? {})) {
      const version = locked[group]?.[name]?.version;
      if (!version) throw new Error(`${name} is in package.json but not in pnpm-lock.yaml`);
      // An npm: alias is locked as `package@version`: its releases are that package's, not the alias's.
      const [, npm = name, current] = /^(?:(@?[^@]+)@)?(.*)$/s.exec(version.replace(/\(.*$/s, ""));
      rows.push({ name, current, npm });
    }
  }
  for (const { name, source, pattern, ...where } of PINNED) {
    const current = pattern.exec(read(source))?.[1];
    if (!current) throw new Error(`${source} no longer names the version of ${name}`);
    rows.push({ name, current, ...where });
  }
  return rows;
}

/** The published stable releases, as [{ version, at }]. */
export async function published(row, getJson) {
  if (row.npm) {
    const body = await getJson(`https://registry.npmjs.org/${row.npm.replace("/", "%2f")}`);
    const latest = body["dist-tags"]?.latest;
    // Above `latest` is a release its own maintainers have not made current.
    return Object.keys(body.versions).filter((v) => stable(v) && !body.versions[v].deprecated && (!latest || compareVersions(v, latest) <= 0))
      .map((version) => ({ version, at: Date.parse(body.time?.[version]) }));
  }
  if (row.pypi) {
    const body = await getJson(`https://pypi.org/pypi/${row.pypi}/json`);
    return Object.entries(body.releases).filter(([version, files]) => stable(version) && files.length && !files.every((f) => f.yanked))
      .map(([version, files]) => ({ version, at: Date.parse(files[0].upload_time_iso_8601) }));
  }
  const body = await getJson(`https://api.github.com/repos/${row.github}/releases?per_page=50`);
  return body.filter((r) => !r.draft && !r.prerelease && stable(r.tag_name))
    .map((r) => ({ version: r.tag_name.replace(/^v/, ""), at: Date.parse(r.published_at) }));
}

export function judge(row, releases, now) {
  const sorted = [...releases].sort((a, b) => compareVersions(a.version, b.version));
  const newest = sorted.at(-1);
  if (!newest) return { ...row, error: "no stable release found" };
  const inMajor = sorted.filter((r) => parts(r.version)[0] === parts(row.current)[0]).at(-1);
  const known = Number.isFinite(newest.at);
  const age = known ? Math.floor((now - newest.at) / DAY) : null;
  return {
    ...row, newest: newest.version, age,
    behind: compareVersions(newest.version, row.current) > 0,
    // Set when the newest is a new major and the current one still moved.
    ...(inMajor && inMajor.version !== newest.version && compareVersions(inMajor.version, row.current) > 0 ? { sameMajor: inMajor.version } : {}),
    young: !known || now - newest.at < MIN_AGE_DAYS * DAY,
  };
}

export async function libsBehind({ read, getJson, now = Date.now() }) {
  return Promise.all(readPins(read).map(async (row) => {
    try { return judge(row, await published(row, getJson), now); }
    catch (error) { return { ...row, error: error instanceof Error ? error.message : String(error) }; }
  }));
}

export function format(rows, all = false) {
  const shown = rows.filter((row) => all || row.behind || row.error);
  const cells = [["name", "current", "newest", "age", "note"], ...shown.map((row) => row.error
    ? [row.name, row.current, "?", "?", row.error]
    : [row.name, row.current, row.newest, row.age === null ? "?" : `${row.age}d`, [
      row.behind && HELD[row.name], row.sameMajor && `same major: ${row.sameMajor}`, row.behind && row.young && (row.age === null
        ? `release time unknown, treat as younger than ${MIN_AGE_DAYS} days` : `younger than ${MIN_AGE_DAYS} days`)].filter(Boolean).join("; ")])];
  const widths = cells[0].map((_, i) => Math.max(...cells.map((row) => row[i].length)));
  const failed = rows.filter((row) => row.error).length;
  return [...cells.map((row) => row.map((cell, i) => cell.padEnd(widths[i])).join("  ").trimEnd()),
    `${rows.filter((row) => row.behind).length} of ${rows.length} behind${failed ? `, ${failed} could not be checked` : ""}`].join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = new URL("../", import.meta.url);
  const rows = await libsBehind({
    read: (path) => readFileSync(new URL(path, root), "utf8"),
    getJson: async (url) => {
      const token = new URL(url).host === "api.github.com" ? process.env.GH_TOKEN : undefined;
      const response = await fetch(url, { headers: { accept: "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, signal: AbortSignal.timeout(30_000) });
      if (!response.ok) throw new Error(`HTTP ${response.status} from ${new URL(url).host}`);
      return response.json();
    },
  });
  console.log(format(rows, process.argv.includes("--all")));
  // An unanswered row is not "up to date".
  if (rows.some((row) => row.error)) process.exitCode = 1;
}
