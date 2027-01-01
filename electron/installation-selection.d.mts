// SPDX-License-Identifier: AGPL-3.0-or-later
export interface SeparateInstallationPlan {
  readonly id: string;
  readonly userData: string;
  readonly requested: string;
  readonly originalRoot: string;
  readonly storage: string;
  readonly selector: string;
  readonly container: string;
  readonly dataDirectory: string;
  readonly previous: string | null;
}

export interface AllocatedSeparateInstallation extends SeparateInstallationPlan {
  readonly containerIdentity: { dev: string; ino: string };
}

export function planSeparateInstallation(userData: string, requestedRoot: string, originalRoot: string): SeparateInstallationPlan;
export function allocateSeparateInstallation(plan: SeparateInstallationPlan): AllocatedSeparateInstallation;
export function discardSeparateInstallation(allocated: AllocatedSeparateInstallation): "removed" | "pending" | "kept";
export function publishInstallationSelection(allocated: AllocatedSeparateInstallation, result: unknown): { dataDirectory: string; originalRoot: string };
export function beginRestoreOpening(host: { userData: string; dataDirectory: string; requestedRoot?: string }): (() => void) | undefined;
export function resolveInstallationSelection(userData: string, requestedRoot: string): {
  interrupted?(root: string, language: string, show: (message: string) => void): void;
} & (
  | { dataDirectory: string; selected: false }
  | { dataDirectory: string; selected: true; originalRoot: string });
export function retireUndoneInstallationSelection(userData: string, requestedRoot: string, dataDirectory: string, undoneReceipt?: string): boolean | "kept";
