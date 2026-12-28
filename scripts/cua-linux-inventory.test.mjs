// The release check for the packaged Linux Cua Driver's licence records, run on the records this repository ships: a driver bump that
// changes them without changing the reviewed list fails here, not first in the release workflow.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { removeTempDirSync } from "../server/testing/cleanup.ts";
import { verifyCuaInventory } from "./cua-linux-inventory.mjs";
import { LICENSE_FILES } from "./cua-linux-release.mjs";

const SHIPPED = path.join(import.meta.dirname, "..", "third_party", "cua-driver");
const cleanups = [];
afterEach(() => { for (const dir of cleanups.splice(0)) removeTempDirSync(dir); });

/** The shipped records with one file changed. */
function records(name, change) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "murage-cua-inventory-"));
  cleanups.push(dir);
  for (const file of LICENSE_FILES) fs.copyFileSync(path.join(SHIPPED, file), path.join(dir, file));
  const text = fs.readFileSync(path.join(dir, name), "utf8");
  const changed = change(text);
  expect(changed).not.toBe(text);
  fs.writeFileSync(path.join(dir, name), changed);
  return dir;
}
const sbom = (change) => (text) => { const value = JSON.parse(text); change(value); return JSON.stringify(value); };
const component = (value, name) => value.components.find((entry) => entry.name === name);

it("accepts the shipped records", () => {
  expect(() => verifyCuaInventory(SHIPPED, "repository")).not.toThrow();
});

// The versions and folders in the upstream Cargo.lock and source tree at the released commit: these three come from libs/cua, not from the driver's own workspace.
it.each(["cua-agent-setup", "cua-home", "cua-telemetry"])("names %s by its own version and source folder", (name) => {
  const value = JSON.parse(fs.readFileSync(path.join(SHIPPED, "SBOM.cdx.json"), "utf8"));
  const reference = `pkg:cargo/${name}@0.33.5`;
  expect(component(value, name)).toMatchObject({ version: "0.33.5", "bom-ref": reference, purl: reference });
  expect(component(value, name).externalReferences[0].url).toMatch(new RegExp(`/libs/cua/crates/${name}$`));
  expect(value.dependencies[0].dependsOn).toContain(reference);
  expect(fs.readFileSync(path.join(SHIPPED, "THIRD_PARTY_NOTICES.md"), "utf8")).toContain(`| ${name} | 0.33.5 | MIT |`);
});

it.each([
  ["a package missing from the SBOM", "SBOM.cdx.json", sbom((value) => { value.components.splice(value.components.indexOf(component(value, "zopfli")), 1); }), "SBOM must contain 362 registry packages, 11 Cua packages, and Inter"],
  ["a package too many in the SBOM", "SBOM.cdx.json", sbom((value) => { value.components.push({ ...component(value, "zopfli"), name: "extra", "bom-ref": "extra" }); }), "SBOM must contain 362 registry packages"],
  ["another version than the notices name", "SBOM.cdx.json", sbom((value) => { component(value, "zip").version = "8.6.0"; }), "notices are missing SBOM attribution for zip@8.6.0"],
  ["a package without its checksum", "SBOM.cdx.json", sbom((value) => { component(value, "zip").hashes = []; }), "no Cargo.lock checksum: zip"],
  ["another Cua package", "SBOM.cdx.json", sbom((value) => { component(value, "cua-home").name = "cua-other"; }), "Cua workspace allowlist changed"],
  ["a Cua package under another version", "SBOM.cdx.json", sbom((value) => { component(value, "cua-home").version = "0.84.1"; }), "Cua workspace allowlist changed"],
  ["a Cua package whose notice names another version", "THIRD_PARTY_NOTICES.md", (text) => text.replace(/\| cua-home \| [\d.]+ \|/, "| cua-home | 0.0.1 |"), "notices are missing SBOM attribution for cua-home"],
  ["a package newly under the MPL", "SBOM.cdx.json", sbom((value) => { component(value, "zip").licenses = [{ license: { id: "MPL-2.0" } }]; }), "MPL component set changed"],
  ["the SBOM of another driver version", "SBOM.cdx.json", (text) => text.replaceAll("cua-driver-linux-x64@0.84.1", "cua-driver-linux-x64@0.73.7"), "SBOM root must reference every reviewed component"],
  ["a package missing from the licence report", "THIRD_PARTY_LICENSES.html", (text) => text.replace(/<tr data-package-id="[^"]+">/, "<tr>"), "does not cover the reviewed 362 registry packages"],
])("refuses %s", (_what, file, change, reason) => {
  expect(() => verifyCuaInventory(records(file, change), "test")).toThrow(reason);
});
