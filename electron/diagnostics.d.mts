// Types for the tests that read the desktop's diagnostics report from TypeScript (server/extra-protection-1026.test.ts).
export declare function readExtraProtection(options: { port: number | string; surfaceSecret: string | null | undefined; fetchImpl?: typeof fetch }): Promise<string | null>;
export declare function buildDiagnosticsReport(input?: {
  appInfo?: Record<string, unknown>;
  configSummary?: Record<string, unknown>;
  channelSummary?: Record<string, unknown>;
  sentinelSummary?: unknown;
  extraProtection?: string | null;
  desktopLogTail?: string;
  logTail?: string;
  now?: string;
  homeDir?: string;
}): string;
