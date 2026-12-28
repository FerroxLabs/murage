import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { compareVersions, format, HELD, judge, libsBehind, PINNED, published, readPins } from "./libs-behind.mjs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const now = Date.parse("2026-06-10T12:00:00Z");
const daysAgo = (days) => now - days * 86_400_000;

it("reads every package.json entry and every pinned binary of this checkout", () => {
  const pins = readPins(read), manifest = JSON.parse(read("package.json"));
  for (const name of Object.keys({ ...manifest.dependencies, ...manifest.devDependencies })) expect(pins.map((p) => p.name)).toContain(name);
  for (const { name } of PINNED) expect(pins.find((p) => p.name === name)?.current).toMatch(/^\d+\.\d+\.\d+$/);
  expect(pins.filter((p) => !/^\d+\.\d+\.\d+/.test(p.current))).toEqual([]);
  // an npm: alias is asked for under the name of the package it stands for
  expect(pins.find((p) => p.name === "@trycua/cua-driver-previous")).toEqual({ name: "@trycua/cua-driver-previous", current: "0.73.7", npm: "@trycua/cua-driver" });
});

it("orders releases by number, a prerelease before its release", () => {
  expect(["1.10.0", "1.9.0", "1.10.0-rc.1", "2026.12.2"].sort(compareVersions)).toEqual(["1.9.0", "1.10.0-rc.1", "1.10.0", "2026.12.2"]);
});

it("names the newest release, its age, the newest of our major and one that is too young", () => {
  const row = judge({ name: "x", current: "1.2.0" }, [{ version: "2.0.0", at: daysAgo(1) }, { version: "1.4.0", at: daysAgo(40) }, { version: "1.2.0", at: daysAgo(90) }], now);
  expect(row).toMatchObject({ newest: "2.0.0", age: 1, behind: true, sameMajor: "1.4.0", young: true });
  expect(judge({ name: "x", current: "1.4.0" }, [{ version: "1.4.0", at: daysAgo(40) }], now)).toMatchObject({ behind: false, age: 40 });
});

it("asks each registry, skips prereleases, withdrawn and not-yet-latest versions, and reports a failed answer", async () => {
  const files = {
    "package.json": JSON.stringify({ dependencies: { "@a/lib": "^1.0.0" }, devDependencies: { gone: "1.0.0" } }),
    "pnpm-lock.yaml": "importers:\n  .:\n    dependencies:\n      '@a/lib':\n        specifier: ^1.0.0\n        version: 1.0.0(peer@2.0.0)\n    devDependencies:\n      gone:\n        specifier: 1.0.0\n        version: 1.0.0\n",
  };
  const answers = {
    "https://registry.npmjs.org/@a%2flib": { "dist-tags": { latest: "1.2.0" }, time: { "1.1.0": "2026-05-01T00:00:00Z", "1.2.0": "2026-06-01T00:00:00Z" },
      versions: { "1.1.0": {}, "1.2.0": {}, "1.3.0": {}, "2.0.0-beta.1": {} } },
    "https://pypi.org/pypi/cua-driver/json": { releases: { "99.0.0": [{ upload_time_iso_8601: "2026-06-09T12:00:00Z", yanked: false }], "99.1.0": [{ upload_time_iso_8601: "2026-06-09T12:00:00Z", yanked: true }] } },
  };
  const release = (tag_name, extra = {}) => ({ tag_name, published_at: "2026-06-01T12:00:00Z", ...extra });
  const getJson = async (url) => {
    if (url.startsWith("https://api.github.com/")) return [release("v9999.2.0", { prerelease: true }), release("v9999.1.0"), release("nightly-1")];
    if (!answers[url]) throw new Error("HTTP 404");
    return answers[url];
  };
  const rows = await libsBehind({ read: (path) => files[path] ?? read(path), getJson, now });
  const by = (name) => rows.find((row) => row.name === name);
  expect(by("@a/lib")).toMatchObject({ current: "1.0.0", newest: "1.2.0", age: 9, behind: true });
  expect(by("cua-driver (container)")).toMatchObject({ newest: "99.0.0", young: true });
  expect(by("cloudflared")).toMatchObject({ newest: "9999.1.0", age: 9 });
  expect(by("gone").error).toBe("HTTP 404");
  const text = format(rows);
  expect(text).toMatch(/^@a\/lib +1\.0\.0 +1\.2\.0 +9d$/m);
  expect(text).toMatch(/^gone +1\.0\.0 +\? +\? +HTTP 404$/m);
  expect(text).toContain("could not be checked");
});

it("counts a release with no release time as young, never as old enough", async () => {
  for (const at of [Number.NaN, undefined]) {
    const row = judge({ name: "x", current: "1.0.0" }, [{ version: "1.1.0", at }], now);
    expect(row).toMatchObject({ behind: true, young: true, age: null });
    expect(format([row])).toMatch(/^x +1\.0\.0 +1\.1\.0 +\? +release time unknown, treat as younger than 3 days$/m);
  }
});

it("still names the newest release when npm sends no release times at all", async () => {
  const answer = { "dist-tags": { latest: "1.1.0" }, versions: { "1.0.0": {}, "1.1.0": {} } };
  const row = { name: "x", current: "1.0.0", npm: "x" };
  expect(judge(row, await published(row, async () => answer), now)).toMatchObject({ newest: "1.1.0", behind: true, young: true, age: null });
});

it("says why the WhatsApp picture library is held back, and that the WhatsApp library itself is not", async () => {
  const getJson = async (url) => {
    if (url.startsWith("https://api.github.com/")) return [];
    const current = /\/(baileys|jimp)$/.test(url) ? "99.0.0" : "1.0.0";
    return { "dist-tags": { latest: current }, versions: { [current]: {} }, time: { [current]: "2026-06-01T00:00:00Z" }, releases: {} };
  };
  const files = { "package.json": read("package.json"), "pnpm-lock.yaml": read("pnpm-lock.yaml") };
  const rows = await libsBehind({ read: (path) => files[path] ?? read(path), getJson, now });
  const text = format(rows.filter((row) => row.name === "baileys" || row.name === "jimp"));
  expect(text).toMatch(/^baileys +7\.3\.0 +99\.0\.0 +9d$/m);
  expect(text).toMatch(/^jimp +1\.6\.1 +99\.0\.0 +9d +held for baileys: /m);
  expect(Object.keys(HELD)).toEqual(["jimp", "@trycua/cua-driver-previous"]);
  // the hold is true only while the locked WhatsApp library asks for jimp 1.x
  expect(files["pnpm-lock.yaml"]).toMatch(/\n  baileys@7\.3\.0:\n(?: {4}.*\n)*? {6}jimp: \^1\.6\.1\n/);
});
