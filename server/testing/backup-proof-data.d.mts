// Types for the owner data comparison (server/testing/backup-proof-data.mjs).
export type OwnerData = Record<string, unknown>;
export function ownerData(root: string): OwnerData;
export function differences(before: unknown, after: unknown, path?: string[], out?: string[]): string[];
