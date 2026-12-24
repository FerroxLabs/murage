// SPDX-License-Identifier: AGPL-3.0-or-later
// Vitest adapter of the WAL source transform: enforce "pre" so the raw TypeScript anchors run before Vite's own TypeScript transform.
import { transformWalSource, walTarget } from "./wal-transform.mjs";
import { fileURLToPath } from "node:url";

const checkout = fileURLToPath(new URL("../../", import.meta.url)).replaceAll("\\", "/");

export function walTransformPlugin() {
  return {
    name: "wal-source-transform",
    enforce: "pre",
    transform(code, id) {
      const target = walTarget(id);
      // Released inspector fixtures can contain the same paths with older anchor bytes.
      if (!target) return null;
      const clean = id.split("?")[0];
      const file = clean.startsWith("file://") ? fileURLToPath(clean) : clean;
      if (file.replaceAll("\\", "/") !== checkout + target) return null;
      return { code: transformWalSource(id, code), map: null };
    },
  };
}
