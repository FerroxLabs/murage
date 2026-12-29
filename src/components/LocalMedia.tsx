// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { Suspense, type ComponentProps } from "react";
import { mediaHintForPath } from "@/lib/composer-attachments";
import { LazyBoundary, retryableLazy } from "./LazyBoundary";

const Player = retryableLazy(() => import("./MediaPlayer").then(module => ({ default: module.LocalMedia })));

export function LocalMedia(props: ComponentProps<typeof Player.Component>) {
  if (!props.scope || !mediaHintForPath(props.path)) return <>{props.fallback}</>;
  return <LazyBoundary inline onRetry={Player.retry} frame={alert => <>{props.fallback}{alert}</>}>
    <Suspense fallback={props.fallback}><Player.Component {...props} /></Suspense>
  </LazyBoundary>;
}
