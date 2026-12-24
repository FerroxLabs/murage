// Types for the test-only Vite plugin (server/testing/wal-transform-vite.mjs).
import type { Plugin } from "vite";
export function walTransformPlugin(): Pick<Plugin, "name" | "enforce"> & {
  transform(code: string, id: string): { code: string; map: null } | null;
};
