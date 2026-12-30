// Types for the counts and the owner's line (server/testing/backup-proof-report.mjs).
export interface ProofRow { row: string; fault: string; step: string; outcome: string; gaps?: string[]; red?: boolean }
export function counts(cases: string[][], rows: ProofRow[]): { restored: number; partly: number; refused: number; notReached: number; failed: number; red: number; gaps: string[]; settled: ProofRow[] };
export function ownerLine(cases: string[][], rows: ProofRow[], run?: { outside?: string[]; failure?: string; stopped?: string }): { proven: boolean; line: string };
