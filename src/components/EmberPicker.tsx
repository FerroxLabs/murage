// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useState } from "react";
import { ArrowRight, Plus } from "lucide-react";
import { kinds, type Kind, type Point } from "@/lib/ember-starters";
import { word } from "@/lib/ember-start";
import { calendarAvailable } from "@/lib/start-connect";

const wide = new Set(["k1", "k2", "k6", "k7", "k8", "k10", "k15"]);
const narrow = new Set(["k1", "k2", "k6", "k7", "k10"]);

export function EmberPicker({ kind, choose, send, skip, disabled, canSend }: {
  kind?: Kind;
  choose: (kind: Kind) => void;
  send: (point: Point) => void;
  skip?: () => void;
  disabled: boolean;
  canSend: boolean;
}) {
  const [all, expand] = useState(!!kind && !narrow.has(kind.id));
  const points = kind?.points.filter(point => point.id !== "k1p2" || calendarAvailable);
  return <>
    <div role="group" aria-label={word("ask")} className="ember-kinds" data-all={all}>
      {kinds.map(item => {
        if (item.id === "k19" || !all && !wide.has(item.id)) return null;
        return <button key={item.id} disabled={disabled} data-narrow={narrow.has(item.id)} aria-pressed={kind === item}
          onClick={() => choose(item)}><item.icon aria-hidden />{word(item.id)}</button>;
      })}
      {!all && <button className="more" aria-expanded={all} onClick={e => {
        const list = e.currentTarget.parentElement;
        expand(true);
        requestAnimationFrame(() => list?.querySelector<HTMLButtonElement>("button:nth-child(3)")?.focus());
      }}><Plus aria-hidden />{word("moreK")}</button>}
      <button className="other" disabled={disabled} onClick={() => skip ? skip() : choose(kinds[18])}>
        <kindsOther.icon aria-hidden />{word("k19")}</button>
    </div>
    <div className="ember-points" aria-live="polite">
      {points?.map(point => <button key={point.id} disabled={!canSend} onClick={() => send(point)}>
        <point.icon aria-hidden /><span>{word(point.id)}</span><ArrowRight aria-hidden />
      </button>)}
    </div>
  </>;
}
const kindsOther = kinds[18];
