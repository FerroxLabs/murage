# Cua Driver redistribution records

These files accompany the exact Cua Driver `0.73.7` Linux x64 runtime bundled by OpenMausBot. The upstream release archive omits its own license, the embedded Inter font license, a dependency notice, an SBOM, and artifact provenance, so they are preserved here and verified during packaging.

Trust anchor:

- upstream commit: `fb3fb6b9a05ac64c9a3775e226814aab2718a0c9`;
- archive: `cua-driver-rs-0.73.7-linux-x86_64-binary.tar.gz`;
- archive SHA-256: `dd1fe766084961b7b13117b87321d7fc501ace870eb2d50330ef94921ba1081e`;
- driver SHA-256: `e27a60e854946d242adb176f249929ba142d81dfbfeb434aee0248927b50cd25`;
- cursor-theme SHA-256: `6f4e6ca429c83a14c4ca8354566eb3a0bd8562339167779ef552977b895da574`;
- upstream `Cargo.lock` SHA-256: `c50545542c3af2bc87c2205c46fdf2f2b2384068842613bcd216641ab5d5cd73`;
- embedded Inter `4.001` SHA-256: `29160a80ff49ddcab2c97711247e08b1fab27a484a329ce8b813d820dc559031`.

`THIRD_PARTY_NOTICES.md`, `THIRD_PARTY_LICENSES.html`, and `SBOM.cdx.json` are generated from two root-scoped `cargo-about 0.8.4` JSON reports. Do not feed the virtual workspace's raw `cargo metadata` graph to the generator: Cargo unifies features enabled by unrelated workspace members, which overstates the two release binaries.

The official [`cargo-about-0.8.4-x86_64-unknown-linux-musl.tar.gz`](https://github.com/EmbarkStudios/cargo-about/releases/download/0.8.4/cargo-about-0.8.4-x86_64-unknown-linux-musl.tar.gz) archive used for the reviewed output has SHA-256 `c7381aa0cdc41fc0ee662cec8daa260da7817ad8ddea04cd4ddad425460adf14`. The 0.73.7 driver has path dependencies on `libs/cua/crates` (`cua-telemetry`, `cua-agent-setup`, `cua-home`), so the upstream checkout must include both `libs/cua-driver` and `libs/cua`. From the exact upstream checkout's `libs/cua-driver/rust` directory, run:

```bash
cargo-about generate \
  --locked \
  --target x86_64-unknown-linux-gnu \
  --manifest-path crates/cua-driver/Cargo.toml \
  --features portal-input \
  --config /path/to/OpenMausBot/third_party/cua-driver/about.toml \
  --format json \
  > cua-driver.cargo-about.json

cargo-about generate \
  --locked \
  --target x86_64-unknown-linux-gnu \
  --manifest-path crates/cursor-theme-cli/Cargo.toml \
  --config /path/to/OpenMausBot/third_party/cua-driver/about.toml \
  --format json \
  > cursor-theme.cargo-about.json

node /path/to/OpenMausBot/scripts/generate-cua-sbom.mjs \
  cua-driver.cargo-about.json \
  cursor-theme.cargo-about.json \
  Cargo.lock \
  /path/to/OpenMausBot/third_party/cua-driver
```

The generator fails unless the reports contain the reviewed root-scoped sets: 382 registry packages for the driver, 239 for the cursor-theme sidecar, and a 387-package union. The final CycloneDX inventory contains those 387 packages, eleven Cua workspace packages, and the embedded Inter font. The MPL-2.0 set is exactly seven packages (unchanged). Regeneration is expected to produce a reviewed diff; no release process accepts new native inputs automatically.

OpenMausBot ships only the CLI and cursor-theme sidecar. The Linux SDK `.so`, Node `.node`, ABI header, and GNOME helper are not included in Phase 5 because the current runtime does not load them and must not silently install a Shell extension.
The app's npm Cua SDK is used by the separate macOS integration and may have a different version; it is not loaded by this Linux CLI-spawn runtime.
