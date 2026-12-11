export const TRUST_V3_CASES: readonly string[];
export const TRUST_SOURCE_AREAS: readonly string[];
export const REQUIRED_CASES: readonly Readonly<{ clause: string; schema2Origin: string | null; validFixture: string; invalidFixture: string; test: string }>[];
export function checkTrustArtifactIdentity(row: unknown, folder: Map<string, Buffer>, expected: unknown): unknown;
/** observed.refusals from trust capture lines (TRUST-DESIGN-1024 REFUSALS); throws on an orphan `decided`, an open turn window, a second turn-end, a second process for the thread or a process of another ACP session. */
export function captureRefusals(lines: readonly Record<string, unknown>[], threadId: string, turnId: string, sessionId: string | undefined): number;
export function trustSeal(row: unknown, folder: Map<string, Buffer | null>): string;
export function checkTrustV3(row: unknown, folder: Map<string, Buffer>, expected: unknown): { os: string; murageSha: string; cases: number };
