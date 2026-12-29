// The official CUA Driver release archive Murage ships on macOS. Its own file, so a job that only
// downloads it (scripts/mac-build-inputs.mjs) does not run scripts/prepare-cua.mjs.
// Provenance and the version check: scripts/prepare-cua.mjs.
const version = "0.87.0";
const file = `cua-driver-rs-${version}-darwin-universal-binary.tar.gz`;
export const CUA_DRIVER_RELEASE = Object.freeze({
  version,
  file,
  url: `https://github.com/trycua/cua/releases/download/cua-driver-rs-v${version}/${file}`,
  sha256: "e76bb4bda0a75246a23b89bf8145975d622545f9a0c79b6e00ef2eba7d34a24d",
});

export const PREVIOUS_CUA_RELEASE = Object.freeze({
  version: "0.73.7",
  file: "cua-driver-rs-0.73.7-darwin-universal-binary.tar.gz",
  url: "https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.73.7/cua-driver-rs-0.73.7-darwin-universal-binary.tar.gz",
  sha256: "5a20e20d1decb87a411edbc9bacc5da3496761abd09033a50fba56fe5876c9b9",
});
