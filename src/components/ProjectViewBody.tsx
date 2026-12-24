// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
import { Suspense } from "react";
import type { Group, Bot } from "@/state/store";
import type { ProjectRead } from "@/lib/project-client";
import type { ProjectTab } from "@/lib/project-tab";
import { LazyBoundary, retryableLazy } from "./LazyBoundary";
import { LazyFallback } from "./LazyFallback";
const Files = retryableLazy(() => import("./ProjectFilesView"));
const Memory = retryableLazy(() => import("./ProjectMemoryView"));
/** A channel's Files and Memory views. A project has neither tab: its files and
 * memory live in the project page's Context panel and settings (ProjectPage.tsx). */
export function ProjectViewBody({ tab, group, members }: { tab: ProjectTab; group: Group; members: Bot[]; project?: ProjectRead | null }) {
  const view = tab === "files" ? Files : Memory;
  const body = tab === "files" ? <Files.Component group={group} members={members} /> : <Memory.Component group={group} />;
  return <LazyBoundary key={tab} inline onRetry={view.retry}><Suspense fallback={<LazyFallback pane />}>{body}</Suspense></LazyBoundary>;
}
