// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The Images card's setup and library tabs (Settings > Search, images and dictation, 1.0.19 page 7).
import { Suspense, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { sw } from "@/lib/settings-words";
import { settingsSectionLabel } from "@/lib/settings-sections";
import { ImageSettings } from "./ImageSettings";
import { SetRow } from "./settings/SettingRows";
import { LazyBoundary, retryableLazy } from "./LazyBoundary";

// The same chunk ImageSettings opens behind its button elsewhere.
const ImageLibrary = retryableLazy(() => import("./ImageLibrary"));

export function ImagesSettings() {
  const [tab, setTab] = useState<"setup" | "library">("setup");
  const tabs = [
    { id: "setup" as const, label: t("settings.images.setup") },
    { id: "library" as const, label: t("settings.images.library") },
  ];
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
    event.preventDefault();
    const next = tab === "setup" ? "library" : "setup";
    setTab(next);
    document.getElementById(`images-tab-${next}`)?.focus();
  };
  return (
    <>
      {tab === "setup" && <div id="images-panel-setup" role="tabpanel" aria-labelledby="images-tab-setup"><ImageSettings showLibrary={false} /></div>}
      <SetRow title={t("settings.images.library")} actions={
        <div role="tablist" aria-label={settingsSectionLabel("images")} onKeyDown={onKeyDown} className="flex gap-1 rounded-lg bg-control/50 p-1 self-start">
        {tabs.map(({ id, label }) => (
          <button
            key={id}
            id={`images-tab-${id}`}
            type="button"
            role="tab"
            aria-selected={tab === id}
            aria-controls={tab === id ? `images-panel-${id}` : undefined}
            tabIndex={tab === id ? 0 : -1}
            onClick={() => setTab(id)}
            className={cn(
              "min-h-9 rounded-md px-3.5 text-[13px] max-md:min-h-11 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus",
              tab === id ? "bg-panel font-medium text-ink shadow-sm" : "text-ink-secondary hover:text-ink",
            )}
          >
            {label}
          </button>
        ))}
      </div>
      } />
      {tab === "library" && <div id="images-panel-library" role="tabpanel" aria-labelledby="images-tab-library" className="min-w-0 rounded-xl bg-card p-4">
        <LazyBoundary inline onRetry={ImageLibrary.retry}>
          <Suspense fallback={<p role="status" className="text-[12px] text-ink-secondary">{sw("imageLibrary.busy")}</p>}>
            <ImageLibrary.Component />
          </Suspense>
        </LazyBoundary>
      </div>}
    </>
  );
}
