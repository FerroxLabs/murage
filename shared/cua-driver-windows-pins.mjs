// The Windows driver pins Murage runs (DESIGN 1022-cua-windows D1, D5, D6). Owner: the Windows builder lane
// (build-1022-cua-windows). The release record is scripts/cua-driver-0.84.1-windows-provenance.json; a test pins
// these constants equal to it, so a pin bump moves both.
export const WINDOWS_DRIVER_VERSION = "0.84.1";
export const WINDOWS_DRIVER_CONTRACT_VERSION = "0.9.0";
export const WINDOWS_DRIVER_SHA256 = "0501c7247fc07b95ff5c11fe507e807bf3feba3f4757b26e72ffa720b617d102";
export const WINDOWS_CURSOR_SHA256 = "7180d53f4a75677acc21606e1cb6d64ed5de8ce04e3fa8d2c1f0eae727bed429";
