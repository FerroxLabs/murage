// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// Chat cards most conversations never show, loaded the first time one does
// (spec §6). Putting a site online and setting up the browser are each a
// card a bot raises now and then, and so is a connected app's sign-in; their code (the Netlify connect flow, the
// published-sites list, the browser checks) rides its own chunk instead of
// the first paint, the way other first-paint shells load their bodies.
import { Suspense, type ComponentProps } from "react";
import { LazyBoundary, retryableLazy } from "./LazyBoundary";
import type { FirstRunCard as FirstRunCardView } from "./FirstRunCard";
import type { PublishCard as PublishCardView } from "./PublishCard";
import type { BrowserSetupCard as BrowserSetupCardView } from "./BrowserSetupCard";
import type { McpSignInCard as McpSignInCardView } from "./McpSignInCard";
import type { McpEnableCard as McpEnableCardView } from "./McpEnableCard";
import type { RoomShareAsk as RoomShareAskView, RoomShareCard as RoomShareCardView } from "./RoomShareCard";

const FirstRun = retryableLazy(() => import("./FirstRunCard").then((module) => ({ default: module.FirstRunCard })));
const Publish = retryableLazy(() => import("./PublishCard").then((module) => ({ default: module.PublishCard })));
const McpSignIn = retryableLazy(() => import("./McpSignInCard").then((module) => ({ default: module.McpSignInCard })));
const McpEnable = retryableLazy(() => import("./McpEnableCard").then((module) => ({ default: module.McpEnableCard })));
const RoomShare = retryableLazy(() => import("./RoomShareCard").then((module) => ({ default: module.RoomShareCard })));
const RoomShareEntry = retryableLazy(() => import("./RoomShareCard").then((module) => ({ default: module.RoomShareAsk })));
const BrowserSetup = retryableLazy(() => import("./BrowserSetupCard").then((module) => ({ default: module.BrowserSetupCard })));

export function PublishCard(props: ComponentProps<typeof PublishCardView>) {
  return <LazyBoundary inline onRetry={Publish.retry}><Suspense fallback={null}><Publish.Component {...props} /></Suspense></LazyBoundary>;
}

export function BrowserSetupCard(props: ComponentProps<typeof BrowserSetupCardView>) {
  return <LazyBoundary inline onRetry={BrowserSetup.retry}><Suspense fallback={null}><BrowserSetup.Component {...props} /></Suspense></LazyBoundary>;
}

export function McpEnableCard(props: ComponentProps<typeof McpEnableCardView>) {
  return <LazyBoundary inline onRetry={McpEnable.retry}><Suspense fallback={null}><McpEnable.Component {...props} /></Suspense></LazyBoundary>;
}

export function McpSignInCard(props: ComponentProps<typeof McpSignInCardView>) {
  return <LazyBoundary inline onRetry={McpSignIn.retry}><Suspense fallback={null}><McpSignIn.Component {...props} /></Suspense></LazyBoundary>;
}

// CROSS-CHAT-READ-1019: a share request card and the composer entry, loaded the first time a room shows one
export function RoomShareCard(props: ComponentProps<typeof RoomShareCardView>) {
  return <LazyBoundary inline onRetry={RoomShare.retry}><Suspense fallback={null}><RoomShare.Component {...props} /></Suspense></LazyBoundary>;
}

export function RoomShareAsk(props: ComponentProps<typeof RoomShareAskView>) {
  return <LazyBoundary inline onRetry={RoomShareEntry.retry}><Suspense fallback={null}><RoomShareEntry.Component {...props} /></Suspense></LazyBoundary>;
}

// Guided setup loads with its first transcript card, including its job and app pickers.
export function FirstRunCard(props: ComponentProps<typeof FirstRunCardView>) {
  return <LazyBoundary inline onRetry={FirstRun.retry}><Suspense fallback={null}><FirstRun.Component {...props} /></Suspense></LazyBoundary>;
}

const OwnWrite = retryableLazy(() => import("./OwnWriteCard").then(module => ({ default: module.OwnWriteCard })));
export function OwnWriteCard(props: ComponentProps<typeof import("./OwnWriteCard").OwnWriteCard>) {
  return <LazyBoundary inline onRetry={OwnWrite.retry}><Suspense fallback={null}><OwnWrite.Component {...props} /></Suspense></LazyBoundary>;
}
