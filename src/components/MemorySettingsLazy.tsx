// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Memory settings (with the upgrade detail, the people and review lists) are opened by a tap, so the first paint does not carry them:
// they load the first time one is shown (src/first-paint.test.ts, the 670 KiB budget).
import { Suspense, type ComponentProps } from "react";
import { LazyBoundary, LOAD_FAILURE, retryableLazy } from "./LazyBoundary";
import { LazyFallback } from "./LazyFallback";

const Loaded = retryableLazy(() => import("./MemorySettings").then((module) => ({ default: module.MemorySettings })));

export function MemorySettings(props: ComponentProps<typeof Loaded.Component>) {
  return <LazyBoundary inline onRetry={Loaded.retry} {...LOAD_FAILURE}>
    <Suspense fallback={<LazyFallback pane />}><Loaded.Component {...props} /></Suspense>
  </LazyBoundary>;
}
