export const STAGE_MARKER_FILE:".murage-runtime-stage";
export const STAGE_MARKER:"murage-runtime-stage";
export const LICENCE_FILE:RegExp;
export const SNAPSHOT_AUDITED_VERSION:string;
export const SNAPSHOT_ALLOWLIST:ReadonlySet<string>;
export const MAX_COPIES_PER_PACKAGE:number;
export const MAX_RELATIVE_PATH:number;
export function isPrunableDocFile(name:string,directory?:string):boolean;
export function copyFilter(source:string):(path:string) => boolean;
/** The directory of the installed package `name` as Node resolves it from `from`. */
export function packageRoot(name:string,from:string):string;
export function lookupStaged(name:string,fromDir:string,modules:string):string|null;
export function wipeStagedTree(distRoot:string,within:string):void;
export interface StagedPackageRecord {
  name:string;
  version:string;
  license:unknown;
  /** Relative to distRoot, "/" separated. */
  path:string;
}
export interface PackageJson {
  name:string;
  version:string;
  license?:unknown;
  [key:string]:unknown;
}
export function createHoistedStager(options:{
  distRoot:string;
  excluded?:(name:string) => boolean;
  licenseFor?:(pkg:PackageJson,id:string) => unknown;
  maxCopies?:number;
  maxPath?:number;
}):{
  stage(name:string,from:string,requesterDest?:string|null):string;
  records():StagedPackageRecord[];
  modules:string;
};
