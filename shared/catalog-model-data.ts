// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later

// Keep JSON import attributes on static imports so Node and Vite both handle them inside the lazy chunk.
export { default as knownModels } from "./known-models.json" with { type: "json" };
export { default as shippedModels } from "./shipped-models.json" with { type: "json" };
