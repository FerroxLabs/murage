// The Windows driver pins Murage runs (DESIGN 1022-cua-windows D1, D5, D6). Owner: the Windows builder lane
// (build-1022-cua-windows). The release record is scripts/cua-driver-0.87.0-windows-provenance.json; a test pins
// these constants equal to it, so a pin bump moves both.
export const WINDOWS_DRIVER_VERSION = "0.87.0";
export const WINDOWS_DRIVER_CONTRACT_VERSION = "0.12.0";
export const WINDOWS_DRIVER_SHA256 = "4b90fd6bd42090d3fe168d0f9831f43144c51302d6c60ddf6b0054be649f9d57";
export const WINDOWS_PREVIOUS = Object.freeze({
  version: "0.73.7",
  contractVersion: "0.9.0",
  driver: "343d6e7667e2851e3c914c43bbdc9589220c9369e686665595c49f868e185042",
  cursor: "ba595af1c7659664806e1f2fcd39518eea0cac88675852c81059f9e93a568131",
});
