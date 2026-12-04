// The Windows driver pins Murage runs (DESIGN 1022-cua-windows D1, D5, D6). Owner: the Windows builder lane
// (build-1022-cua-windows). The release record is scripts/cua-driver-0.69.2-windows-provenance.json; a test pins
// these constants equal to it, so a pin bump moves both.
export const WINDOWS_DRIVER_VERSION = "0.69.2";
export const WINDOWS_DRIVER_CONTRACT_VERSION = "0.9.0";
export const WINDOWS_DRIVER_SHA256 = "47546a4e3f8b3919f4bdbb896082274006fbc8be9ba35dca85a2d841018a72bd";
export const WINDOWS_CURSOR_SHA256 = "361f23833f99500ae430dd873b55bd08e8b0e5cd041bf983f97ef86b6ff17bdd";
