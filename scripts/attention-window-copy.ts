import { fileURLToPath } from "node:url";
import { normalizePath, type Plugin } from "vite";

const COPY = "?attention-copy";
const path = (file: string) => normalizePath(fileURLToPath(new URL(`../${file}`, import.meta.url)));
const ICONS = "/node_modules/lucide-react/";

/**
 * Builds the bot face and the icons twice: in the app's main file, and again for the floating windows and the
 * pill. A module two pages share becomes a file of its own, and small files compress worse: sharing these cost
 * the first screen of every phone 3 KiB (scripts/check-bundle-budget.mjs). These windows load from disk.
 * Other packages and the language store stay shared, so a window still has one React and one language.
 */
export function attentionWindowCopy(): Plugin {
  const windows = [path("src/float/"), path("src/pill/")];
  const face = path("src/components/Avatar.tsx");
  const language = path("src/lib/i18n.ts");
  const app = [path("src/"), path("shared/")];
  const starts = (id: string) => id === face || id.includes(ICONS);
  const follows = (id: string) => id !== language && (id.includes(ICONS) || app.some((dir) => id.startsWith(dir)));
  return {
    name: "murage-attention-window-copy",
    apply: "build",
    enforce: "pre",
    async resolveId(source, importer, options) {
      const copied = importer?.endsWith(COPY);
      if (!importer || (!copied && !windows.some((dir) => importer.startsWith(dir)))) return null;
      const found = await this.resolve(source, copied ? importer.slice(0, -COPY.length) : importer, { ...options, skipSelf: true });
      return found && !found.external && (copied ? follows : starts)(found.id) ? { ...found, id: found.id + COPY } : found;
    },
  };
}
