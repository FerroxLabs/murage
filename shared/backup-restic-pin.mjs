// Pinned restic 0.20.0 release assets, one per shipped desktop target.
// Every archiveSha256 is the line for that asset in the release's SHA256SUMS,
// whose signature (SHA256SUMS.asc) verifies against the restic maintainer key
// CF8F 18F2 8445 7597 3F79  D4E1 91A6 868B D3F7 A907. originalSha256 is the
// executable inside that archive. payloadSha256 (macOS only) is the Mach-O
// payload with its code signature normalised away (normalizedAgePayloadHash),
// which is what survives the release job's own Developer ID signature.
// Metadata selection is not runtime authority: the attestation reads the pin
// for the running platform and arch only.
export const RESTIC_VERSION="0.20.0";
export const RESTIC_LICENSE_SHA256="6f08a01a9fab5b24e139a09f15cc24a73087c7bc09e3bacf099fdf2d767bf897";
export const RESTIC_PINS=Object.freeze({
  "darwin-arm64":Object.freeze({platform:"darwin",arch:"arm64",format:"bz2",executable:"restic",stagingDirectory:"backup-restic",
    url:"https://github.com/restic/restic/releases/download/v0.20.0/restic_0.20.0_darwin_arm64.bz2",
    archiveSha256:"0962c515acd9fb6937a658e9d8505200f72a6a0c6a2d334c0290b8002377dfb7",
    originalSha256:"9263cc41641f056b32a09ac133974bed8359d3310d2f42f9e9e46b19760d80bf",
    payloadSha256:"56c6f79edf969e685c913540e08756704c097081c69bc2623cbcb8e50beb848c"}),
  "darwin-x64":Object.freeze({platform:"darwin",arch:"x64",format:"bz2",executable:"restic",stagingDirectory:"backup-restic",
    url:"https://github.com/restic/restic/releases/download/v0.20.0/restic_0.20.0_darwin_amd64.bz2",
    archiveSha256:"21f0070ef2bc6f3da2e33c070628e3e026e5237ba5fcddb1f9e0e8cabdd809d5",
    originalSha256:"cfa2b8cba3f554fcb70c216fcd2fd39fe62dfbd3927f8daa1cea816f8e3202ed",
    payloadSha256:"1f8adb0c732cd632919e516656b34b60c32d2c31266c1791a5d7eafbdd8c764b"}),
  "linux-x64":Object.freeze({platform:"linux",arch:"x64",format:"bz2",executable:"restic",stagingDirectory:"backup-restic-linux",
    url:"https://github.com/restic/restic/releases/download/v0.20.0/restic_0.20.0_linux_amd64.bz2",
    archiveSha256:"0ccd9fa7885074a24603b051e01bf9bd8b5e45d6a1791e9d9887e9e9372107f7",
    originalSha256:"c109579d3a1a4d26094bef5400ac5645fceb1043414c05f51b8fb48272001c72"}),
  // Source provenance: copied raw, then afterPack checks Windows trust and
  // emits per-build post-sign pins if it appends a production signature.
  "win32-x64":Object.freeze({platform:"win32",arch:"x64",format:"zip",executable:"restic.exe",member:"restic_0.20.0_windows_amd64.exe",stagingDirectory:"backup-tools/win32-x64",
    url:"https://github.com/restic/restic/releases/download/v0.20.0/restic_0.20.0_windows_amd64.zip",
    archiveSha256:"bba9061c3dce081701ab353ec8cb73a78be73b71a538aad560f2d1067602b7fe",
    originalSha256:"2683eb2b061f11568b9132ac0242f183ba4b3a0ed7630f1186a57e889c82a0e2"}),
});
export function resticPinForTarget(platform,arch){return Object.values(RESTIC_PINS).find(pin=>pin.platform===platform&&pin.arch===arch)??null;}
// Kept for existing callers: the darwin-arm64 values.
export const RESTIC_ORIGINAL_SHA256=RESTIC_PINS["darwin-arm64"].originalSha256;
export const RESTIC_PAYLOAD_SHA256=RESTIC_PINS["darwin-arm64"].payloadSha256;
export const RESTIC_ARCHIVE_SHA256=RESTIC_PINS["darwin-arm64"].archiveSha256;
export const RESTIC_ARCHIVE_URL=RESTIC_PINS["darwin-arm64"].url;
