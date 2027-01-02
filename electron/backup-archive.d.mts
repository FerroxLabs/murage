export function archiveDigest(path:string,bytes:number,destination?:string):string;
export function runArchiveWorker(task:{path:string;bytes:number;destination?:string},signal?:AbortSignal):Promise<string>;
export function sweepScratch(directory:string,keep?:string):void;
