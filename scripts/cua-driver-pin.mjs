// The official CUA Driver release archive Murage ships on macOS. Its own file, so a job that only
// downloads it (scripts/mac-build-inputs.mjs) does not run scripts/prepare-cua.mjs.
// Provenance and the version check: scripts/prepare-cua.mjs.
const version = "0.84.1";
const file = "cua-driver-rs-0.84.1-darwin-universal-binary.tar.gz";
export const CUA_DRIVER_RELEASE = Object.freeze({
  version,
  file,
  url: `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${version}/${file}`,
  sha256: "51da6089c180b22dece979ccb0c18601b3b5943835b7332ffaf562a5be12cf64",
});
