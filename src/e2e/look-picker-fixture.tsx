// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The page look-picker.human.spec.ts drives: the real ModelPicker over look-picker-store.tsx. ?skin=light, ?shape=phone|column|settings.
import { createRoot } from "react-dom/client";
import { ModelPicker } from "@/components/ModelPicker";
import { OPEN_MODEL_PICKER_EVENT } from "@/lib/local-models-view";
import { FixtureProvider, useStore } from "./look-picker-store";
import "@/styles.css";

const query = new URLSearchParams(location.search);
document.documentElement.dataset.skin = query.get("skin") ?? "dark";
function View() {
  const { bot } = useStore(), shape = query.get("shape");
  return <main className={`flex h-dvh flex-col bg-app p-5 text-ink${shape === "settings" ? " overflow-y-auto [&>*]:shrink-0" : ""}`} aria-label="Chat">
    <h1 className="sr-only">Model picker fixture</h1>
    {shape === "phone" && <button type="button" className="h-11 rounded-full border border-hairline px-4" onClick={() => window.dispatchEvent(new CustomEvent(OPEN_MODEL_PICKER_EVENT))}>Sable</button>}
    <div className={shape === "column" ? "w-full max-w-[520px]" : shape === "settings" ? "w-full max-w-[640px]" : "relative ml-auto"}><ModelPicker bot={bot as never} threadId={shape === "settings" ? undefined : "task"} payer hideTrigger={shape === "phone"} contained={shape === "column" || shape === "settings"} label={shape === "column" || shape === "settings" ? <span>Model</span> : undefined} /></div>
  </main>;
}
createRoot(document.getElementById("root")!).render(<FixtureProvider><View /></FixtureProvider>);
