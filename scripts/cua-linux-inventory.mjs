import { readFileSync } from "node:fs";
import path from "node:path";

// The reviewed contents of the packaged Linux Cua Driver, said once: generate-cua-sbom.mjs refuses to write any other
// inventory, and verify-linux-package.mjs refuses to release one. A new driver changes these lines, by hand, after a review.
export const EXPECTED_REGISTRY_UNION_COUNT = 362;
export const EXPECTED_CURSOR_THEME_ONLY = Object.freeze([
  "bumpalo@3.20.2",
  "typed-path@0.12.3",
  "zip@9.0.5",
  "zlib-rs@0.6.6",
  "zopfli@0.8.3",
]);
export const EXPECTED_MPL_COMPONENTS = Object.freeze([
  "option-ext@0.2.0",
  "uniffi@0.31.0",
  "uniffi_core@0.31.0",
  "uniffi_internal_macros@0.31.0",
  "uniffi_macros@0.31.0",
  "uniffi_meta@0.31.0",
  "uniffi_pipeline@0.31.0",
]);
// Cua's own packages, with their versions from the upstream Cargo.lock. Three belong to libs/cua, which has its own version.
export const TRYCUA_COMPONENTS = Object.freeze([
  Object.freeze({ name: "cua-agent-setup", version: "0.33.5", source: "libs/cua/crates" }),
  Object.freeze({ name: "cua-cursor-motion", version: "0.84.1", source: "libs/cua-driver/rust/crates" }),
  Object.freeze({ name: "cua-driver", version: "0.84.1", source: "libs/cua-driver/rust/crates" }),
  Object.freeze({ name: "cua-driver-contract", version: "0.84.1", source: "libs/cua-driver/rust/crates" }),
  Object.freeze({ name: "cua-driver-core", version: "0.84.1", source: "libs/cua-driver/rust/crates" }),
  Object.freeze({ name: "cua-driver-sdk", version: "0.84.1", source: "libs/cua-driver/rust/crates" }),
  Object.freeze({ name: "cua-home", version: "0.33.5", source: "libs/cua/crates" }),
  Object.freeze({ name: "cua-telemetry", version: "0.33.5", source: "libs/cua/crates" }),
  Object.freeze({ name: "cursor-overlay", version: "0.84.1", source: "libs/cua-driver/rust/crates" }),
  Object.freeze({ name: "cursor-theme-cli", version: "0.84.1", source: "libs/cua-driver/rust/crates" }),
  Object.freeze({ name: "platform-linux", version: "0.84.1", source: "libs/cua-driver/rust/crates" }),
]);

function fail(message) {
  throw new Error(`[verify-linux-package] ${message}`);
}

export function verifyCuaInventory(licenses, label) {
  const notices = readFileSync(path.join(licenses, "THIRD_PARTY_NOTICES.md"), "utf8");
  const html = readFileSync(path.join(licenses, "THIRD_PARTY_LICENSES.html"), "utf8");
  const sbom = JSON.parse(readFileSync(path.join(licenses, "SBOM.cdx.json"), "utf8"));
  const components = sbom.components ?? [];
  if (components.length !== EXPECTED_REGISTRY_UNION_COUNT + TRYCUA_COMPONENTS.length + 1) {
    fail(`${label} SBOM must contain ${EXPECTED_REGISTRY_UNION_COUNT} registry packages, ${TRYCUA_COMPONENTS.length} Cua packages, and Inter`);
  }
  const componentRefs = new Set();
  for (const component of components) {
    const reference = component["bom-ref"];
    if (typeof reference !== "string" || reference.length === 0) {
      fail(`${label} SBOM component has no bom-ref: ${component.name ?? "unknown"}`);
    }
    if (componentRefs.has(reference)) fail(`${label} SBOM repeats bom-ref ${reference}`);
    componentRefs.add(reference);
  }
  const registry = components.filter((component) => component.group === "crates.io");
  const trycua = components.filter((component) => component.group === "trycua");
  const fonts = components.filter((component) => component.group === "rsms");
  if (registry.length !== EXPECTED_REGISTRY_UNION_COUNT || trycua.length !== TRYCUA_COMPONENTS.length || fonts.length !== 1) {
    fail(`${label} SBOM component groups do not match the reviewed runtime graph`);
  }
  const trycuaPackages = trycua.map((component) => `${component.name}@${component.version}`).sort();
  if (JSON.stringify(trycuaPackages) !== JSON.stringify(TRYCUA_COMPONENTS.map(({ name, version }) => `${name}@${version}`).sort())) {
    fail(`${label} SBOM Cua workspace allowlist changed`);
  }
  for (const { name, version } of TRYCUA_COMPONENTS) {
    if (!notices.includes(`| ${name} | ${version} | MIT |`)) fail(`${label} notices are missing SBOM attribution for ${name}@${version}`);
  }
  if (fonts[0]?.name !== "Inter" || fonts[0]?.version !== "4.001") {
    fail(`${label} SBOM is missing the reviewed Inter font component`);
  }
  const registryIds = new Set();
  for (const component of registry) {
    // The CUA driver SBOM is produced by a downloaded upstream release, so it
    // still carries the pre-fork namespace. The rebrand renamed this reader and
    // left the producer alone, which is why this gate started failing. Accept
    // either name: ours for when we build the driver, theirs for the artifact
    // we actually ship today.
    const packageId = component.properties?.find(
      (property) =>
        property.name === "murage:cargo:package-id" ||
        property.name === "openmausbot:cargo:package-id",
    )?.value;
    if (typeof packageId !== "string" || !packageId.startsWith("registry+")) {
      fail(`${label} SBOM registry component has no exact Cargo package ID`);
    }
    if (registryIds.has(packageId)) fail(`${label} SBOM repeats ${packageId}`);
    registryIds.add(packageId);
    if (!component.hashes?.some((hash) => hash.alg === "SHA-256" && /^[a-f0-9]{64}$/.test(hash.content))) {
      fail(`${label} SBOM registry component has no Cargo.lock checksum: ${component.name}`);
    }
    if (!notices.includes(`| ${component.name.replaceAll("|", "\\|")} | ${component.version} |`)) {
      fail(`${label} notices are missing SBOM attribution for ${component.name}@${component.version}`);
    }
  }
  const attributed = new Set(
    [...html.matchAll(/<tr data-package-id="([^"]+)">/g)].map((match) => match[1]),
  );
  if (attributed.size !== EXPECTED_REGISTRY_UNION_COUNT) {
    fail(`${label} license report does not cover the reviewed ${EXPECTED_REGISTRY_UNION_COUNT} registry packages`);
  }
  for (const packageId of attributed) {
    if (!registryIds.has(packageId)) {
      fail(`${label} license report contains an unknown Cargo package: ${packageId}`);
    }
  }
  const mpls = components
    .filter((component) => JSON.stringify(component.licenses).includes("MPL-2.0"))
    .map((component) => `${component.name}@${component.version}`)
    .sort();
  if (JSON.stringify(mpls) !== JSON.stringify(EXPECTED_MPL_COMPONENTS)) {
    fail(`${label} MPL component set changed`);
  }
  const rootDependency = sbom.dependencies?.find(
    (dependency) => dependency.ref === "pkg:generic/cua-driver-linux-x64@0.84.1",
  );
  const rootReferences = rootDependency?.dependsOn;
  const uniqueRootReferences = new Set(rootReferences ?? []);
  if (
    !Array.isArray(rootReferences) ||
    rootReferences.length !== componentRefs.size ||
    uniqueRootReferences.size !== rootReferences.length ||
    [...uniqueRootReferences].some((reference) => !componentRefs.has(reference))
  ) {
    fail(`${label} SBOM root must reference every reviewed component`);
  }
  for (const expected of [
    "Mozilla Public License 2.0",
    "SIL Open Font License 1.1",
    ...EXPECTED_CURSOR_THEME_ONLY,
  ]) {
    if (!(html + notices.replaceAll(" | ", "@")).includes(expected)) {
      fail(`${label} compliance records are missing ${expected}`);
    }
  }
}
