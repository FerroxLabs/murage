// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Skeleton: grey shapes in the layout of what is coming, with the same boxes, so nothing jumps when it arrives.
import "./look.css";

/** Three pixels above and below, so a bar and its margins are as tall as the line of words it stands for. */
const Bar = ({ width, height = 14 }: { width: string; height?: number }) => <span className="lk-skel" style={{ width, height, marginBlock: 3 }} />;

export interface SkeletonProps {
  shape: "answer" | "rows" | "tiles";
  /** What is loading, spoken once. */
  label: string;
  /** Rows or tiles to draw. */
  count?: number;
}

export function Skeleton({ shape, label, count = 3 }: SkeletonProps) {
  return (
    <div role="status">
      <span className="sr-only">{label}</span>
      {shape === "answer" ? (
        <div aria-hidden="true" className="lk-answer">
          <span className="lk-mark lk-skel" style={{ borderRadius: "50%" }} />
          <div className="lk-answer-main"><Bar width="min(320px, 80%)" height={22} /><span className="lk-answer-text"><Bar width="160px" /></span></div>
        </div>
      ) : (
        <div aria-hidden="true" className="lk-rows" data-tiles={shape === "tiles" ? "" : undefined}>
          {Array.from({ length: count }, (_, i) => (
            <div key={i} className="lk-item" data-lead="">
              <div className="lk-row"><span className="lk-lead lk-skel" style={{ borderRadius: "50%" }} /><div className="lk-row-main"><Bar width={`${70 - (i % 3) * 12}%`} /></div></div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
