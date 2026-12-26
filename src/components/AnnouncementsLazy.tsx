// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Announcements load right after the first paint: their cards and pictures stay out of the first screen, which has a
// fixed size budget. The host draws nothing until it has a notice, so the wait for the chunk shows the same nothing.
import { Suspense, type ComponentProps } from "react";

import { LazyBoundary, retryableLazy } from "@/components/LazyBoundary";

const Chunk = retryableLazy(() => import("./Announcements").then((module) => ({ default: module.AnnouncementsHost })));

export function LazyAnnouncementsHost(props: ComponentProps<typeof Chunk.Component>) {
  return (
    <LazyBoundary inline onRetry={Chunk.retry}>
      <Suspense fallback={null}>
        <Chunk.Component {...props} />
      </Suspense>
    </LazyBoundary>
  );
}
