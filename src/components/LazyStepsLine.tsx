// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The steps line loads with the first one a chat shows, so none of it (words, card, icons) rides the first paint. While it loads
// the row keeps the line's height, so nothing jumps.
import { Suspense, type ComponentProps } from "react";
import { LazyBoundary, retryableLazy } from "./LazyBoundary";
import type { StepsLineProps } from "./StepsLine";

const Line = retryableLazy(() => import("./StepsLine").then((module) => ({ default: module.StepsLine })));

export function LazyStepsLine(props: StepsLineProps) {
  return (
    <LazyBoundary inline retryInPlace onRetry={Line.retry}>
      <Suspense fallback={<div className="h-7 max-md:h-11" aria-hidden="true" />}><Line.Component {...props} /></Suspense>
    </LazyBoundary>
  );
}

const Jump = retryableLazy(() => import("./QuestionNav").then((module) => ({ default: module.JumpToQuestion })));
export function JumpToQuestion(props: ComponentProps<typeof import("./QuestionNav").JumpToQuestion>) {
  return <LazyBoundary inline retryInPlace onRetry={Jump.retry}><Suspense fallback={null}><Jump.Component {...props} /></Suspense></LazyBoundary>;
}
const Waiting = retryableLazy(() => import("./QuestionNav").then((module) => ({ default: module.ApprovalWaitingRow })));
export function ApprovalWaitingRow(props: ComponentProps<typeof import("./QuestionNav").ApprovalWaitingRow>) {
  return <LazyBoundary inline retryInPlace onRetry={Waiting.retry}><Suspense fallback={<div className="h-14" aria-hidden="true" />}><Waiting.Component {...props} /></Suspense></LazyBoundary>;
}
