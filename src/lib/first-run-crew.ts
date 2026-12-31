// "HELP ME RUN MY BUSINESS", AND THE CREW IT REALLY INSTALLS.
//
// The result screen for that job says "Installed and running", so something
// has to have installed. This is the three-call dance the starter profile
// card already does — catalog, review, import — reduced to the one profile
// the first run offers, and returning the reading `businessResult` needs.
//
// WHY IT TAKES ITS REQUEST FUNCTION. Exactly like `connectApp`: a test can
// drive the whole path without a server, and the module holds no knowledge of
// how requests are made. What it holds is the ORDER, which is the part with a
// rule in it: the importer refuses anything that was not reviewed first, so
// the review hash and the archive hash have to come from a preview of the
// same selection that is then imported.
//
// A REPEAT IS A SUCCESS, NOT A FAILURE. The route answers 409 for a package
// that was already imported, and a person who pressed the job twice, or came
// back to a workspace that already has the crew, must see their crew rather
// than an error about hashes. The catalogue reading is true either way,
// because it is read from the shipped package rather than from what happened.

import type { FirstRunCrewReading } from "./first-run-flow.ts";

/** The one starter profile the first run offers. */
export const FIRST_RUN_CREW_PROFILE = "starter-solo-business";

/** The catalogue row, as `listStarterProfiles` publishes one. */
export interface StarterProfileRow {
  id: string;
  agents: readonly { key: string; name: string }[];
  routines: readonly {
    key: string;
    name: string;
    time: string;
    weekdays: readonly number[];
    durationMinutes: number;
    enabledAfterInstall: boolean;
  }[];
}

export type CrewRequest = (path: string, init?: { method?: string; body?: string }) => Promise<any>;

/**
 * The catalogue row as the result screen reads it.
 *
 * One routine, because the package holds one and the screen says "one
 * review". A package that grew a second would show the first and the screen
 * would be wrong about the rest, so this is written to take the first and the
 * business-crew test reads the shipped file to keep that honest.
 */
export function crewReading(profile: StarterProfileRow): FirstRunCrewReading {
  const routine = profile.routines[0];
  return {
    agents: profile.agents.map((agent) => ({ key: agent.key, name: agent.name })),
    routine: routine
      ? {
          name: routine.name,
          time: routine.time,
          weekdays: routine.weekdays,
          durationMinutes: routine.durationMinutes,
          enabledAfterInstall: routine.enabledAfterInstall,
        }
      : null,
  };
}

function post(request: CrewRequest, body: Record<string, unknown>): Promise<any> {
  return request("/api/starter-profiles", { method: "POST", body: JSON.stringify(body) });
}

/** Whether the refusal means "you already have this", which is the one
 *  refusal that is really a yes. */
function alreadyInstalled(cause: unknown): boolean {
  return (cause as { status?: number })?.status === 409;
}

export async function installFirstRunCrew(request: CrewRequest): Promise<FirstRunCrewReading> {
  const catalog = await post(request, { action: "catalog" });
  const rows = (catalog?.profiles ?? []) as StarterProfileRow[];
  const profile = rows.find((row) => row.id === FIRST_RUN_CREW_PROFILE);
  if (!profile) throw new Error("That crew is not available on this computer.");
  const reading = crewReading(profile);

  // EVERY SOLO BUSINESS AGENT, THROUGH THE SAME ROUTE THE HIRE CARD USES (FIRSTRUN-1019 1.11). The server ENSURES the
  // agents exist: ones already hired are skipped, the routine travels with the agent that owns it, and a zero-agent
  // import never happens. A repeat is therefore a plain success and nothing is installed twice.
  try {
    await request("/api/setup/hire", {
      method: "POST",
      body: JSON.stringify({ agents: profile.agents.map((agent) => ({ profileId: FIRST_RUN_CREW_PROFILE, key: agent.key })) }),
    });
  } catch (cause) {
    if (!alreadyInstalled(cause)) throw cause;
  }
  return reading;
}

/** One row of `GET /api/routines`, narrowed to what the switch needs. */
interface FirstRunRoutineRow {
  id: string;
  enabled: boolean;
}

/** The routine that is the crew's review: the last one of that name. A repeat
 *  install answers 409 with no import result, so the list is what tells. */
export function firstRunReview<T extends { name: string }>(rows: readonly T[], name: string): T | undefined {
  return rows.filter(row => row?.name === name.trim()).at(-1);
}

/**
 * "SWITCH THE MONDAY REVIEW ON", AND IT REALLY SWITCHES IT ON.
 *
 * THE DEFECT THIS EXISTS FOR. The button's handler was
 * `onSwitchOn={() => setReviewTaken(true)}`: a state flag and nothing else.
 * No request left the machine, the routine stayed exactly as the importer
 * wrote it (`enabled: false`, and the package schema pins
 * `enabledAfterInstall` to the literal false), and the screen then printed
 * "On. It runs on Monday." The business job is the one job with no
 * prerequisites, so it is the likeliest thing a new person presses, and this
 * was the first claim in the flow that the person could go and check and find
 * wrong.
 *
 * WHY IT TAKES THE ID. Names repeat and change. The card finds its review once
 * (`firstRunReview`) and shows that one and who pays for it, so the switch is
 * for that id alone, never for whatever carries the name by then.
 *
 * `shown` is who pays and when, as the card said it: the server switches on
 * only that (server/index.ts routineAsShown).
 *
 * WHY IT VERIFIES THE ANSWER. `PATCH /api/routines/:id` is desktop-gated and
 * answers 404 to anything else, and `routines.update` returns null for an id
 * it does not hold. Reading `enabled` back off the answer is what separates
 * "the switch is on" from "a request was sent", which is the whole bug.
 */
export async function enableFirstRunReview(request: CrewRequest, id: string, shown?: object): Promise<void> {
  const listed = await request("/api/routines");
  const rows = (listed?.routines ?? []) as readonly FirstRunRoutineRow[];
  const found = rows.find((row) => row.id === id);
  if (!found) throw new Error("That review is not on this computer, so there was nothing to switch on.");
  if (found.enabled === true) return;
  const answer = await request(`/api/routines/${found.id}`, {
    method: "PATCH",
    body: JSON.stringify({ enabled: true, ...(shown ? { shown } : {}) }),
  });
  if (answer?.routine?.enabled !== true) throw new Error("That review did not switch on. Try it again whenever you are ready.");
}
