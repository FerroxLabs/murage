// The Windows driver pins Murage runs (DESIGN 1022-cua-windows D1, D5, D6). Owner: the Windows builder lane
// (build-1022-cua-windows). The release record is scripts/cua-driver-0.73.7-windows-provenance.json; a test pins
// these constants equal to it, so a pin bump moves both.
export const WINDOWS_DRIVER_VERSION = "0.73.7";
export const WINDOWS_DRIVER_CONTRACT_VERSION = "0.9.0";
export const WINDOWS_DRIVER_SHA256 = "343d6e7667e2851e3c914c43bbdc9589220c9369e686665595c49f868e185042";
export const WINDOWS_CURSOR_SHA256 = "ba595af1c7659664806e1f2fcd39518eea0cac88675852c81059f9e93a568131";
