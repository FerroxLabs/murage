// E11 (2) / M09 (MAIN-RULING :19822 (3) on QUESTION :19574). Owners: the label and every memory gate = q1026-testcleanup; the M09 canary
// witness = q1026-logsweep1209; the kit that types the prefix (cdp-mac.py PREFIX) = q1026-testcleanup kit, seated by MAIN.
/** The one test label: an owner line the canary kit typed starts with this text. */
export const CANARY_TEST_PREFIX = "CANARY TEST (automated, not Sean): ";
export const isCanaryTestText = (text: unknown): boolean => typeof text === "string" && text.startsWith(CANARY_TEST_PREFIX);
/** A stored owner canary row: what makes a turn that shows, quotes or replies to it a test turn. Never a bot or tool row a test turn wrote
 * (FABLE :20290: the newest reply is in every next prompt, so counting it would keep the thread a test thread for good). */
export const isCanaryOwnerRow = (row: { role?: string; test?: boolean } | undefined): boolean => row?.role === "user" && row.test === true;
let testTurnProbe: (threadId: string) => boolean = () => false;
/** index.ts plugs in its running-turn lookup (ASTRA r6 pass 1): a bot or tool row written while the thread's running turn is a test turn
 * is a test row too, whatever its parent (a steered, drained or shown canary line leaves a plain owner row as the parent). */
export function setTestTurnProbe(probe: (threadId: string) => boolean): void { testTurnProbe = probe; }
export const testTurnRunning = (threadId: string): boolean => testTurnProbe(threadId);
