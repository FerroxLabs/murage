export type FluxLimitReading =
  | { state: "ok"; maxBudget: number | null; spend: number | null; validUntil: number }
  | { state: "refused" | "blocked" | "unknown" | "old" };
export interface FluxConnectionStatus {
  reading?: FluxLimitReading;
  configured: boolean; revision: string; conflict: boolean;
  choices: { id: string; label: string; enabled: boolean }[];
  /** The desktop found no unlocked keyring at launch (LINUX-NOKEYRING-ENV-KEY): no key can be saved, the panel says why. A reason, never a key. */
  saveBlocked?: "keyring";
  /** Deletes the owner made that Flux has not accepted and that need a Flux key other than the one saved now. Absent with none. */
  deletesWaiting?: number;
}
export type FluxConnectionMutation =
  | { action: "connect" | "replace"; revision: string; key: string }
  | { action: "select"; revision: string; connectionId: string }
  | { action: "disconnect"; revision: string };
export interface FluxConnectionTestResult { modelCount: number; error?: string }
