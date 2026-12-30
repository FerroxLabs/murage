// Types for the parts of the backup proof worker that TypeScript tests use (server/testing/backup-proof.mjs).
export function observeSwitch(target: string, hit: (name: string) => void, refusedMoves?: string[]): () => void;
