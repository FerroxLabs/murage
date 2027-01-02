// Types for the named differences (server/testing/backup-proof-rules.mjs).
import type { OwnerData } from "./backup-proof-data.mjs";
export function unexplained(found: string[], before: OwnerData, after: OwnerData, phase: string, gaps?: Set<string>): string[];
