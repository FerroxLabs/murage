import type { WorkspaceNativeScope } from "../shared/workspace-files.ts";

type NativeFileInput = { scope: WorkspaceNativeScope; relativePath: string };

export function fetchWorkspaceNativeFile(origin: string, proof: string | undefined, input: NativeFileInput): Promise<unknown>;

export function createWorkspaceFileActionHandler(deps: {
  window(): unknown;
  origin(): string | null | undefined;
  authorize(input: NativeFileInput): Promise<unknown>;
  confirmBrowserOpen(input: { event: unknown; relativePath: string }): Promise<boolean>;
  openPath(path: string): Promise<string>;
  revealPath(path: string): void;
}): (event: unknown, scope: WorkspaceNativeScope, relativePath: string, action: "open" | "reveal") => Promise<void>;
