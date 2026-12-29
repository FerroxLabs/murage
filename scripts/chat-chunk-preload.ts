import { fileURLToPath } from "node:url";
import { normalizePath, type Plugin } from "vite";

export function chatChunkPreload(): Plugin {
  const cards = normalizePath(fileURLToPath(new URL("../src/components/LazyChatCards.tsx", import.meta.url)));
  const decorations = normalizePath(fileURLToPath(new URL("../src/components/MessageChip.tsx", import.meta.url)));
  const preloader = normalizePath(fileURLToPath(new URL("../src/lib/chat-chunk-preload.ts", import.meta.url)));
  const modules = new Set<string>();
  const files = new Set<string>();
  return {
    name: "murage-chat-chunk-preload",
    apply: "build",
    enforce: "pre",
    config: () => ({
      build: { modulePreload: { resolveDependencies(file, deps, { hostType }) {
        return hostType === "js" && files.has(file) && !deps.includes(file) ? [file, ...deps] : deps;
      } } },
    }),
    resolveId(id, importer) {
      if (id !== "\0vite/preload-helper.js") return;
      if (importer === cards) return preloader;
      if (importer === decorations) return "\0message-decoration-preload";
    },
    load(id) {
      // Neither Vite nor the card preloader may request a page reload for a missing decoration.
      if (id === "\0message-decoration-preload") return "export const __vitePreload = load => load()";
    },
    renderDynamicImport({ moduleId, targetModuleId }) {
      if (moduleId !== cards || !targetModuleId) return null;
      modules.add(targetModuleId);
      return { left: "__murageChatImport(() => import(", right: "))" };
    },
    renderChunk: {
      order: "pre",
      handler(code) {
        if (!code.includes("__murageChatImport")) return null;
        // Keep the literal for Vite's dependency analysis and Rollup's export selection around both imports.
        const patched = code.replace(/\(\)\s*=>\s*__murageChatImport\(\(\) => (import\((["'][^"']+["'])\))\)/g,
          "retryChatChunk => (retryChatChunk($2) ?? $1)");
        if (patched.includes("__murageChatImport")) this.error("Could not locate a chat chunk preload callback");
        return { code: patched, map: null };
      },
    },
    generateBundle: {
      order: "pre",
      handler(_options, bundle) {
        for (const chunk of Object.values(bundle)) {
          if (chunk.type === "chunk" && chunk.facadeModuleId && modules.has(chunk.facadeModuleId)) files.add(chunk.fileName);
        }
      },
    },
  };
}
