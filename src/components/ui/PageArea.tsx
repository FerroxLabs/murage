// Copyright 2026 Ferrox Labs
// SPDX-License-Identifier: AGPL-3.0-or-later
//
// The page area. It measures the room the page itself has, never the window, so opening the sidebar and making the
// window smaller are the same thing to it. It goes inside BoxShell's own parts, and the head stays out of the scroller:
//
//   <BoxHead><PageArea head><PageHead title="Health" /></PageArea></BoxHead>
//   <BoxBody><PageArea>…</PageArea></BoxBody>
import type { ReactNode } from "react";
import "./look.css";
import "./page-area.css";

export interface PageAreaProps {
  /** The part in BoxHead: the same edges, without the free zone at the foot. */
  head?: boolean;
  /** A page of one column: it stops at 1240 px instead of 1800. */
  narrow?: boolean;
  children: ReactNode;
}

/** Centres and caps the page, stacks its blocks, and keeps the last 64 px free so the pill never lies over words. */
export function PageArea({ head, narrow, children }: PageAreaProps) {
  return <div className="lk-page" data-head={head ? "" : undefined}><div className="lk-wrap lk-stack" data-narrow={narrow ? "" : undefined}>{children}</div></div>;
}

export interface PageHeadProps {
  title: string;
  /** For the page's own aria-labelledby. */
  id?: string;
  /** Before the title: the bot list button, Back. */
  before?: ReactNode;
  /** After the title: Refresh, Close, the page's one primary button. */
  children?: ReactNode;
}

export function PageHead({ title, id, before, children }: PageHeadProps) {
  return (
    <div className="lk-page-head">
      {before}
      <h1 id={id} className="lk-page-title">{title}</h1>
      {children && <div className="lk-page-acts">{children}</div>}
    </div>
  );
}

export interface ColumnsProps {
  /** What needs the person and what is running now. Leave it out (null) when there is nothing: the others share the width. */
  first?: ReactNode;
  second: ReactNode;
  third?: ReactNode;
  /** At two columns `third` sits under `first`; this lays it across both instead. */
  across?: boolean;
}

/** Stacks side by side, each as tall as its own content. A block keeps its column, so nothing jumps when a row arrives. */
export function Columns({ first, second, third, across }: ColumnsProps) {
  const has = (part: ReactNode) => part !== undefined && part !== null && part !== false;
  const count = [first, second, third].filter(has).length;
  return (
    <div className="lk-cols" data-n={count} data-first={has(first) ? "" : undefined} data-across={across ? "" : undefined}>
      {has(first) && <div key="first" className="lk-stack">{first}</div>}
      <div key="second" className="lk-stack">{second}</div>
      {has(third) && <div key="third" className="lk-stack" data-third="">{third}</div>}
    </div>
  );
}

/** Cards side by side, as many as fit, always filling the row. For plain rows use `<Rows tiles>`. */
export function Tiles({ children }: { children: ReactNode }) {
  return <div className="lk-tiles">{children}</div>;
}
