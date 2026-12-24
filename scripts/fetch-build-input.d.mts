// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
export interface BuildInputPin { sha256: string; bytes: number; urls: string[] }
export const BUILD_INPUTS: Record<string, BuildInputPin>;
export function buildInputUrls(url: string, sha256: string, pins?: Record<string, BuildInputPin>): string[];
export function fetchBuildInput(url: string, options: {
  sha256: string; bytes?: number; maxBytes?: number; fetchImpl?: typeof fetch;
  timeoutMs?: number; pins?: Record<string, BuildInputPin>;
  sleep?: (ms: number) => Promise<unknown>; log?: (message: string) => void;
}): Promise<Response>;
export class FinalDownloadError extends Error {}
export function requireOkResponse(response: Response): Promise<void>;
export function downloadWithRetry<T>(input: string, sources: string[], attempt: (source: string) => Promise<T>, options?: {
  sleep?: (ms: number) => Promise<unknown>; log?: (message: string) => void;
}): Promise<T>;
