// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright 2026 Ferrox Labs
// Chat cards most conversations never show, loaded the first time one does
// (spec §6). Putting a site online and setting up the browser are each a
// card a bot raises now and then, and so is a connected app's sign-in; their code (the Netlify connect flow, the
// published-sites list, the browser checks) rides its own chunk instead of
// the first paint, the way other first-paint shells load their bodies.
import { Suspense, type ComponentProps, type ComponentType } from "react";
import { t } from "@/lib/i18n";
import { openFiles } from "@/lib/open-files";
import { useDesktopSurface } from "@/lib/use-surface";
import type { WorkspaceScopeRef } from "../../shared/workspace-files";
import { BotCallMessage } from "./BotCallMessage";
import { LazyFallback } from "./LazyFallback";
import { LazyBoundary, LOAD_FAILURE, retryableLazy } from "./LazyBoundary";
import type { FirstRunCard as FirstRunCardView } from "./FirstRunCard";
import type { PublishCard as PublishCardView } from "./PublishCard";
import type { McpSignInCard as McpSignInCardView } from "./McpSignInCard";
import type { McpEnableCard as McpEnableCardView } from "./McpEnableCard";
import type { RoomShareAsk as RoomShareAskView, RoomShareCard as RoomShareCardView } from "./RoomShareCard";

const FirstRun = retryableLazy(() => import("./FirstRunCard").then((module) => ({ default: module.FirstRunCard })));
const Publish = retryableLazy(() => import("./PublishCard").then((module) => ({ default: module.PublishCard })));
const McpSignIn = retryableLazy(() => import("./McpSignInCard").then((module) => ({ default: module.McpSignInCard })));
const McpEnable = retryableLazy(() => import("./McpEnableCard").then((module) => ({ default: module.McpEnableCard })));
const RoomShare = retryableLazy(() => import("./RoomShareCard").then((module) => ({ default: module.RoomShareCard })));
const RoomShareEntry = retryableLazy(() => import("./RoomShareCard").then((module) => ({ default: module.RoomShareAsk })));

export function PublishCard(props: ComponentProps<typeof PublishCardView>) {
  return <LazyBoundary inline retryInPlace onRetry={Publish.retry}><Suspense fallback={null}><Publish.Component {...props} /></Suspense></LazyBoundary>;
}

export function McpEnableCard(props: ComponentProps<typeof McpEnableCardView>) {
  return <LazyBoundary inline retryInPlace onRetry={McpEnable.retry}><Suspense fallback={null}><McpEnable.Component {...props} /></Suspense></LazyBoundary>;
}

export function McpSignInCard(props: ComponentProps<typeof McpSignInCardView>) {
  return <LazyBoundary inline retryInPlace onRetry={McpSignIn.retry}><Suspense fallback={null}><McpSignIn.Component {...props} /></Suspense></LazyBoundary>;
}

// CROSS-CHAT-READ-1019: a share request card, loaded the first time a room shows one
export function RoomShareCard(props: ComponentProps<typeof RoomShareCardView>) {
  return <LazyBoundary inline retryInPlace onRetry={RoomShare.retry}><Suspense fallback={null}><RoomShare.Component {...props} /></Suspense></LazyBoundary>;
}

// UI-SIDEBAR-PILLS-1222 4.4: the member's own picker, loaded the first time the paperclip menu's "Add from a private chat" opens it
export function RoomShareAsk(props: ComponentProps<typeof RoomShareAskView>) {
  return <LazyBoundary inline retryInPlace onRetry={RoomShareEntry.retry}><Suspense fallback={null}><RoomShareEntry.Component {...props} /></Suspense></LazyBoundary>;
}

// Guided setup loads with its first transcript card, including its job and app pickers.
export function FirstRunCard(props: ComponentProps<typeof FirstRunCardView>) {
  return <LazyBoundary inline retryInPlace onRetry={FirstRun.retry}><Suspense fallback={null}><FirstRun.Component {...props} /></Suspense></LazyBoundary>;
}

const OwnWrite = retryableLazy(() => import("./OwnWriteCard").then(module => ({ default: module.OwnWriteCard })));
export function OwnWriteCard(props: ComponentProps<typeof import("./OwnWriteCard").OwnWriteCard>) {
  return <LazyBoundary inline retryInPlace onRetry={OwnWrite.retry}><Suspense fallback={null}><OwnWrite.Component {...props} /></Suspense></LazyBoundary>;
}

function lazyCard<T extends ComponentType<any>>(load: () => Promise<{ default: T }>, fallbackText?: (props: ComponentProps<T>) => string | undefined, retryLabel?: string) {
  const Card = retryableLazy(load);
  return function ChatCard(props: ComponentProps<T>) {
    const card = <Suspense fallback={<LazyFallback pane />}><Card.Component {...props} /></Suspense>;
    return <LazyBoundary inline retryInPlace onRetry={Card.retry} retryLabel={retryLabel} errorLabel={fallbackText?.(props)}>{card}</LazyBoundary>;
  };
}

export const BotReviewSheet = lazyCard(() => import("./BotReviewSheet").then(module => ({ default: module.BotReviewSheet })));
export const StartConnectCard = lazyCard(() => import("./StartConnectCard"));
export const EngineChoice = lazyCard(() => import("./EngineChoice").then(module => ({ default: module.EngineChoice })));
export const ArtifactCards = lazyCard(() => import("./ArtifactCards").then(module => ({ default: module.ArtifactCards })));

export function FileBatchLink({ scope, summary }: { scope: WorkspaceScopeRef; summary?: string }) {
  const desktop = useDesktopSurface();
  return <span>{summary}{desktop === true && <>{" "}<button type="button"
    className="min-h-6 rounded px-1.5 text-[12px] text-accent underline focus-visible:outline-2 focus-visible:outline-focus"
    onClick={() => openFiles(scope)}>{t("workspacePane.files")}</button></>}</span>;
}

const BotCallActions = lazyCard(() => import("./BotCallCard").then(module => ({ default: module.BotCallActions })));
export function BotCallCard(props: ComponentProps<typeof BotCallActions>) {
  return <BotCallMessage message={props.message}><BotCallActions {...props} /></BotCallMessage>;
}
const browserLoadError = () => LOAD_FAILURE.errorLabel;
export const BrowserSetupCard = lazyCard(() => import("./BrowserSetupCard").then(module => ({ default: module.BrowserSetupCard })), browserLoadError, LOAD_FAILURE.retryLabel);
export const BrowserUnavailableRow = lazyCard(() => import("./BrowserUnavailableRow").then(module => ({ default: module.BrowserUnavailableRow })), browserLoadError, LOAD_FAILURE.retryLabel);
export const ConnectorCard = lazyCard(() => import("./ConnectorCard").then(module => ({ default: module.ConnectorCard })));
export const EmailSendCard = lazyCard(() => import("./EmailSendCard").then(module => ({ default: module.EmailSendCard })));
export const EmailTrustOfferCard = lazyCard(() => import("./EmailSendCard").then(module => ({ default: module.EmailTrustOfferCard })));
export const QuestionCard = lazyCard(() => import("./QuestionCard").then(module => ({ default: module.QuestionCard })));
export const SecretRequestCard = lazyCard(() => import("./SecretRequestCard").then(module => ({ default: module.SecretRequestCard })));
export const TriageCard = lazyCard(() => import("./TriageReview").then(module => ({ default: module.TriageCard })), ({ message }) => message.text);
export const WidgetMessage = lazyCard(() => import("./widget/WidgetMessage").then(module => ({ default: module.WidgetMessage })), ({ message }) => message.text);
