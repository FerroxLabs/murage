// WHAT IS ALREADY HERE, AS ROWS.
//
// Step two of the guided first run is a REPORT: the Chief looked around this
// computer while the person typed their name, and this is what it found. The
// words are in first-run-copy.ts with the rest of the flow's copy; the shape
// of the list is here, as a pure function of the setup view, so it can be
// executed by a test rather than read out of a component's markup.
//
// THE RULE. Everything RUNNABLE gets a row, and nothing else is listed.
// The approved simulation collapsed the rest behind "and N more on this
// computer"; since 1.0.14 first run shows Fuigo and Flux only and never names
// an engine nobody is signed in to (FUIGO-FIRST-SIGNIN-PLACEMENT, MurageMain
// 11-02). Those engines stay in Settings and in Needs you once a bot runs on
// one.
//
// Runnable is not "available", and the difference is the whole release.
// Murage SHIPS the Fuigo binary, so `fuigo --version` always answers and an
// instance on a bare machine reports itself available with an empty
// catalogue. `runnable()` on the server adds the term that matters, a
// non-empty default model, and `view.agents` is already filtered by it. So
// this module never re-decides what can think: it reads the two lists the
// server already separated and arranges them.
//
// `view.signedOutAgents` is read nowhere here, on purpose: see THE RULE.

import { FIRST_RUN_COPY } from "@/lib/first-run-copy";
import type { SetupAgentReading, SetupView } from "../../shared/setup";

/**
 * The shapes a row can take.
 *
 * `local` is an engine pointed at a model on this machine: the server decodes
 * its default as `host::model` and hands over both halves, which is also what
 * lets the row be titled the way its owner names it rather than by the
 * connection type Murage reaches it through.
 *
 * `cloud` is a remote engine that can answer right now.
 */
export type FirstRunEngineIcon = "local" | "cloud" | null;

export interface FirstRunEngineRow {
  /** The instance id, as `/api/instances` reports it. Keys the row. */
  id: string;
  icon: FirstRunEngineIcon;
  /** The engine as the PERSON names it. */
  title: string;
  /** One line, and it is a fact about this engine rather than a sales line. */
  detail: string;
  /** The right-hand tag. */
  tag: string;
}

export interface FirstRunDetection {
  /** One row per remote engine or local model and host. */
  rows: FirstRunEngineRow[];
}

const copy = FIRST_RUN_COPY.agents.detect;

/**
 * An engine named the way its owner names it.
 *
 * A local model is named by the MODEL and the server it runs on, never by the
 * connection type: "OpenAI-compatible (OpenRouter / Groq)" is an engine id and
 * two cloud vendors, said to somebody whose model is on their own hard disk,
 * and it was the Chief's opening line once. Anyone who installed a local model
 * will recognise the model at a glance, and naming the host is what makes the
 * claim checkable: they can go and look.
 */
export function engineRowTitle(agent: SetupAgentReading): string {
  const model = agent.localModel?.model.trim() ?? "";
  if (!model) return agent.name;
  const host = agent.localModel?.host.trim() ?? "";
  return host ? `${model} on ${host}` : model;
}

/**
 * One runnable engine, as a row.
 *
 * THE TAG SAYS "using this now" ON ONE ROW AT MOST, AND ONLY WHEN IT CAN
 * PROVE IT. The view carries `chiefInstanceId` (1.0.12), so the row whose id
 * is the Chief's own engine says so and every other runnable row says the
 * thing that is true of all of them. With two local models on the machine,
 * exactly one is tagged, and with no Chief engine none is.
 */
function runnableRow(agent: SetupAgentReading, chiefInstanceId: string): FirstRunEngineRow {
  // The one row the Chief is on, proven by the view (§1.4). Every other
  // runnable row is ready when wanted.
  const tag = chiefInstanceId && agent.id === chiefInstanceId ? copy.usingTag : copy.readyTag;
  if (agent.localModel) {
    const { place } = agent.localModel;
    const icon = place === "here" ? "local" : place === "elsewhere" ? "cloud" : null;
    return { id: agent.id, icon, title: engineRowTitle(agent), detail: place === "here" ? copy.localDetail : "", tag };
  }
  return {
    id: agent.id,
    icon: "cloud",
    title: engineRowTitle(agent),
    // The engine Murage ships is not something the person did, and saying
    // "signed in on your own account" about it would be the Chief taking
    // credit for an account that does not exist. `installed` is exactly the
    // field that separates the two sentences.
    detail: agent.installed ? copy.cloudDetail : copy.bundledDetail,
    tag,
  };
}

/**
 * The detection report for this machine.
 *
 * Reads the view and nothing else. A view that has not arrived yet produces an
 * empty report rather than a guess, which is the same rule the cards follow:
 * unknown is not empty, and a card that guessed would be a card that is wrong
 * on half the machines it ships to.
 */
export function firstRunDetection(view: SetupView | null | undefined): FirstRunDetection {
  const chief = view?.chiefInstanceId ?? "";
  const rows: FirstRunEngineRow[] = [];
  const localRows = new Map<string, number>();
  for (const agent of view?.agents ?? []) {
    const local = agent.id === chief ? view?.chiefLocalModel : agent.localModel;
    const row = runnableRow({ ...agent, localModel: local }, chief);
    if (local) {
      // Two engines can expose the same local model. Keep the Chief's tag regardless of discovery order.
      const key = JSON.stringify([local.host.trim(), local.model.trim()]);
      const index = localRows.get(key);
      if (index !== undefined) {
        if (row.id === chief) rows[index] = row;
        continue;
      }
      localRows.set(key, rows.length);
    }
    rows.push(row);
  }
  return { rows };
}
