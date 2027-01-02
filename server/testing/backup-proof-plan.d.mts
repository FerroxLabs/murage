// Types for the row plan (server/testing/backup-proof-plan.mjs).
export type Planned = [row: string, fault: string, step: string];
export const RELEASES: string[];
export const rows: string[];
export function steps(row: string): string[];
export function nightly(platform: string): Planned[];
export function mustRestore(row: string, fault: string, step: string): boolean;
