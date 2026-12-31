import { beforeEach } from "vitest";
import { FLUX_VOICE_MOVES } from "./flux-speech.ts";

/** Restore the shipped catalogue after each test that changes its proof marks. */
export function useOriginalVoices() {
  beforeEach(() => {
    const saved = FLUX_VOICE_MOVES.map(row => row.proven);
    return () => { FLUX_VOICE_MOVES.forEach((row, i) => { row.proven = saved[i]; }); };
  });
}
