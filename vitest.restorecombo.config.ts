import { defineConfig } from "vitest/config";

// Own config: tests/restorecombo holds witnesses handed to the restore-carry build (MAIN-RULING :33146). They sit outside the base include
// list and outside the CI tiers until that build wires them in. Run: pnpm exec vitest run --config vitest.restorecombo.config.ts
export default defineConfig({ test: { include: ["tests/restorecombo/**/*.test.ts"], environment: "node", setupFiles: ["server/testing/setup.ts"], testTimeout: 45_000, hookTimeout: 30_000 } });
