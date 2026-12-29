import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { compareVersions } from "./linux-floor.mjs";

const read = path => readFileSync(new URL("../apps/mobile/" + path, import.meta.url), "utf8");
const { android, ios } = JSON.parse(read("contract/store-versions.json"));
const gradle = read("android/app/build.gradle");
const project = read("ios/App/App.xcodeproj/project.pbxproj");

it.each([
  ["versionCode", android.versionCode, gradle, /^\s*versionCode\s+(\d+)\s*$/gm, 1],
  ["versionName", android.versionName, gradle, /^\s*versionName\s+"(\d+(?:\.\d+){1,2})"\s*$/gm, 1],
  ["MARKETING_VERSION", ios.MARKETING_VERSION, project, /^\s*MARKETING_VERSION = (\d+(?:\.\d+){1,2});\s*$/gm, 8],
  ["CURRENT_PROJECT_VERSION", ios.CURRENT_PROJECT_VERSION, project, /^\s*CURRENT_PROJECT_VERSION = (\d+);\s*$/gm, 8],
])("%s never falls below the live store floor %s", (key, floor, source, pattern, count) => {
  const values = Array.from(source.matchAll(pattern), match => match[1]);
  expect(values).toHaveLength(count);
  if (source === project) {
    expect(new Set(values), key + " must match across iOS build configurations").toEqual(new Set([values[0]]));
  }
  for (const value of values) {
    expect(compareVersions(value, String(floor)), key + " " + value).toBeGreaterThanOrEqual(0);
  }
});

it("assigns the development team to every automatically signed iOS configuration", () => {
  const automaticConfigurations = [...project.matchAll(/^\t{3}buildSettings = \{\n([\s\S]*?)^\t{3}\};/gm)]
    .map(([, settings]) => settings)
    .filter(settings => /^\s*CODE_SIGN_STYLE = Automatic;$/m.test(settings));
  expect(automaticConfigurations.map(settings => settings.match(/^\s*DEVELOPMENT_TEAM = (\w+);$/m)?.[1]))
    .toEqual(Array(8).fill("PX6SP9GPWJ"));
});
