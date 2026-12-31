import { readFileSync } from "node:fs";
import { join } from "node:path";

const DRAG_FIXED_SHA256 = "38a563b039dd761facc2efac829a4b2747ce3c6c4eebc7675049133de0fed330";
export const WINDOWS_DRIVER_UNSIGNED = Object.freeze({
  bytes: 30_276_608, checksum: 0,
  sha256: DRAG_FIXED_SHA256,
});

// Electron main and its utility process read their own packaged pin, never a descriptor or sidecar.
function signedDriverPin(resources) {
  try {
    const { murageCuaDriverSha256: pin } = JSON.parse(readFileSync(join(resources, "app.asar", "package.json"), "utf8"));
    if (typeof pin === "string" && /^[a-f0-9]{64}$/.test(pin)) return pin;
  } catch { /* Missing metadata disables this driver without preventing app startup. */ }
  return "";
}

export const WINDOWS_DRIVER_VERSION = "0.87.0";
export const WINDOWS_DRIVER_CONTRACT_VERSION = "0.12.0";
export const WINDOWS_DRIVER_SHA256 = process.resourcesPath ? signedDriverPin(process.resourcesPath) :
  "4b90fd6bd42090d3fe168d0f9831f43144c51302d6c60ddf6b0054be649f9d57";
// The upstream development binary also reports 0.87.0 but can drop Explorer files early.
export const WINDOWS_DRIVER_HAS_DRAG_FIX = Boolean(process.resourcesPath && WINDOWS_DRIVER_SHA256)
  && WINDOWS_DRIVER_VERSION === "0.87.0" && WINDOWS_DRIVER_UNSIGNED.sha256 === DRAG_FIXED_SHA256;
export const WINDOWS_PREVIOUS = Object.freeze({
  version: "0.73.7",
  contractVersion: "0.9.0",
  driver: "343d6e7667e2851e3c914c43bbdc9589220c9369e686665595c49f868e185042",
  cursor: "ba595af1c7659664806e1f2fcd39518eea0cac88675852c81059f9e93a568131",
});
