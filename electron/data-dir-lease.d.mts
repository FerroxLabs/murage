// SPDX-License-Identifier: Apache-2.0
// Adapted from OpenMausBot v0.1.54; see data-dir-lease.mjs and LICENSE/NOTICE.
export interface DataDirLease {
  readonly ownerPid: number;
  readonly delegated: boolean;
  /** H98 SMALL: the boot the earlier owner's record this claim retired names (null: none; undefined: none named). */
  readonly earlierOwnerBoot: string | null | undefined;
  release(): boolean;
}
export interface ExitedServerChild {
  readonly pid: number;
  readonly code: number | null;
}
export interface OwnedDataDirLease extends DataDirLease {
  release(options?: { exitedChildren?: readonly ExitedServerChild[] }): boolean;
  readonly delegated: false;
  utilityServerLeaseEnvironment(): Readonly<Record<string, string>>;
}
export interface DelegatedDataDirLease extends DataDirLease {
  readonly delegated: true;
}
export declare class DataDirLeaseError extends Error {
  readonly name: "DataDirLeaseError";
  readonly code: string;
  constructor(code: string);
}
/** Use canonicalDataDir consistently for subsequent I/O when accepting raw
 * aliases; do not lexically re-normalize a symlink/../ path afterward. */
export declare function dataDirLeasePaths(dataDir: string, missingCode?: "RESTORE_DATA_FOLDER_MISSING"): Readonly<{
  canonicalDataDir: string;
  leasePath: string;
  childLeasePath: string;
}>;
export declare function acquireDataDirLease(dataDir: string): OwnedDataDirLease;
export declare function acquireBrowserStateLease(dataDir: string): OwnedDataDirLease;
export declare function acquireDataDirLeaseForProcess(
  dataDir: string,
  environment?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): OwnedDataDirLease | DelegatedDataDirLease;

/** The lock record the recovery page names when it cannot be read. */
export declare function unreadableLockFile(dataDir: string): string;
export declare function dataDirIdentity(canonical: string, platform?: NodeJS.Platform): string;
export declare function bootSession(): string | null;
export declare function uptimeMs(): number | null;
export declare function linuxProcStat(pid: number): [string, string] | null;
export declare function processIsAlive(pid: number): boolean;
export declare function probeProcessStartSync(pid: number): string | null;

export declare function currentDataDirLeaseEpoch(dataDir: string): string | null;

export declare function validProcessStart(value: unknown, platform?: NodeJS.Platform): boolean;
export declare function localHost(): string;
export declare function sameMachine(record: {host:string;boot?:string|null}, host?:string, boot?:string|null): boolean;
export declare function darwinProcessStart(pid: number): string | null;
export declare function pathsOnLocalVolume(targets: readonly string[], platform?: NodeJS.Platform): boolean;
export declare function foreignDataDirLeaseSetAsideAvailable(dataDir: string, options?: { localVolume?: (targets: readonly string[]) => boolean }): boolean;
export declare function setAsideForeignDataDirLease(dataDir: string, options?: { localVolume?: (targets: readonly string[]) => boolean; now?: () => number }): number;
export declare function validBoot(value:unknown): boolean;
export declare function validUptime(value:unknown): boolean;
export declare function provedOwnerReboot(owner: {boot?:string|null;uptime?:number|null}, boot?:string|null, uptimeValue?:number|null): boolean;
