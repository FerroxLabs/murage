// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// H64: "Speaking speed" on the voice settings card. One choice for the owner on this computer (src/lib/tts/speaking-speed.ts).
import { useState } from "react";
import { setSpeakingSpeed, speakingSpeed, type SpeakingSpeed } from "@/lib/tts/speaking-speed";

const CHOICES: Array<[SpeakingSpeed, string]> = [["slower", "Slower"], ["normal", "Normal"], ["faster", "Faster"]];

export function SpeakingSpeedRow() {
  const [speed, setSpeed] = useState<SpeakingSpeed>(speakingSpeed);
  return (
    <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-[13px]">
      <span id="speaking-speed-label" className="text-ink">Speaking speed</span>
      <div role="radiogroup" aria-labelledby="speaking-speed-label" className="flex gap-1">
        {CHOICES.map(([value, label]) => (
          <button
            key={value} type="button" role="radio" aria-checked={speed === value} data-speaking-speed={value}
            onClick={() => { setSpeakingSpeed(value); setSpeed(value); }}
            className={`rounded-lg border px-3 py-1.5 ${speed === value ? "border-focus bg-control text-ink" : "border-hairline/40 text-ink-secondary hover:bg-control"}`}
          >
            {label}
          </button>
        ))}
      </div>
    </div>
  );
}
