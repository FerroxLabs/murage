// EVERY WORD OF THE GUIDED FIRST RUN, IN ONE PLACE.
//
// The first run is a conversation with the Chief of Staff, in the Chief's own
// thread. Each step arrives as a message carrying a setup card, and the card
// on the wire says only WHICH card it is (shared/setup-card.ts). The words
// live here: data, no JSX, no components, no React. One file the product
// owner can read end to end, and one file a test can walk string by string.
//
// THE RULES THIS FILE IS HELD TO, all of them enforced by
// first-run-copy.test.ts rather than by good intentions:
//
//   No em dash. Not one. A full stop, a comma, or "and".
//   Never sell on price. No money words, no figures about money at all.
//   Never name the connected-app broker. Use "Connected apps", named by
//     example: Gmail, Slack, Notion, GitHub.
//   Never a model count. "All the latest models" is the claim.
//   Flux Router leads with routing, then the apps, then pictures,
//     transcription and voice. A row may mention speaking only when it says
//     which half of speech it is (you talk, or the bot talks back) or is
//     marked "Coming soon".
//   Never describe a capability as a limit. Sending email is graduated
//     trust: you approve, I send, and you can raise how much I do on my own.
//   Never promise a grant the approval system cannot key. A remembered
//     approval is keyed by the WHOLE tool name (`approvalKey`,
//     server/auto-approve.ts) and every connected-app call, read or write,
//     Gmail or Slack, arrives through one wrapper tool (server/composio.ts).
//     So "once you trust me with a kind of email" was a key that cannot
//     exist, and it shipped for as long as it did because a test required
//     that exact sentence.
//   No school framing. Nobody is being taught a lesson.
//
// Three sentences is the ceiling for a card body, which is why most bodies
// here are two short fields rather than one long paragraph: the renderer sets
// them as separate lines and a person reads them as separate thoughts.

/** Where a person gets a Flux Router key. Mirrors FLUX_SIGNUP_URL in
 *  src/components/FluxRouterConnection.tsx, imported by the card itself so
 *  there is one URL and not two. */
// Explicit extension because this file is NO LONGER RENDERER-ONLY, and two
// separate server tests now read it: one ties the email promise to what
// `approvalKey` can actually key, the other drives the business result against
// the real starter package. tsconfig.server.json resolves NodeNext, which
// requires the extension. server/index.ts already writes its shared imports
// this way, and the renderer build does not care either way.
import { hireCopy, type SetupCardVariant } from "../../shared/setup-card.ts";
import type { FirstRunJobId } from "./first-run-jobs.ts";

export const TAILSCALE_DOWNLOAD_URL = "https://tailscale.com/download";

/** One connectable account, with the reason it is worth connecting said in a
 *  few words. The reason is the whole row: "Gmail" on its own is a logo, and
 *  "so I can read your mail and draft the replies" is an offer. */
export interface FirstRunAppRow {
  slug: string;
  label: string;
  why: string;
}

/**
 * One thing the Flux Router key turns on.
 *
 * EVERY ROW IS TRACEABLE TO THE FILE THAT STOPS WORKING WITHOUT THE KEY, and
 * that is the test for adding a seventh, not "does the key appear in this
 * file". Smart routing is server/flux-routing.ts. The apps are the hard block
 * kept as `connectedAppsBlock`. The models are the flux-* catalogue. Pictures
 * are server/avatar-image.ts. Transcription is server/voice/flux-voice.ts.
 *
 * Routines, teams and memory are NOT Flux features and have never been. Memory
 * is built into Murage: any enabled engine carrying `extractMemory` is
 * eligible. Routines contain zero Flux references. That mistake has been made
 * five times and each time it read as a feature list written by somebody who
 * had not opened the code.
 */
export interface FirstRunFluxFeature {
  id: string;
  title: string;
  body: string;
  /**
   * Whether this row works TODAY.
   *
   * A row that is not live carries the "Coming soon" pill and a dashed tick,
   * and it is the only kind of row allowed to describe speaking out loud. The
   * owner's ruling: "voice mode is coming so you can have it as coming soon
   * and then we flick it over when it's available."
   */
  state: "live" | "coming-soon";
  /**
   * Set on a live row that mentions speech, naming WHICH half of speech is
   * true of it. `transcription` is you talking and Murage typing, which the
   * Flux key does at POST /v1/audio/transcriptions (server/voice/flux-voice.ts).
   * `synthesis` is the bot talking back, which it does at POST
   * /v1/audio/speech (server/tts/flux-speech.ts), for calls and replies read
   * out loud.
   */
  speech?: "transcription" | "synthesis";
}

/** One thing the closing card can offer to do. `say` is the sentence that
 *  goes into the conversation when it is pressed, in the person's voice,
 *  because the answer to "what would you like to do" is them asking. */
export interface FirstRunOffer {
  label: string;
  say: string;
}

/**
 * One of the Chief's five jobs, as words.
 *
 * `id` is a wire identifier and is the join to `FIRST_RUN_JOB_SHAPES` in
 * src/lib/first-run-jobs.ts, which says what each one needs and what box it
 * opens. Two lists rather than one because the words belong in this file,
 * where the house rules are checked over them, and the behaviour does not.
 * first-run-jobs.test.ts pins the two together so neither can grow a row the
 * other does not have.
 */
export interface FirstRunJobRowCopy {
  id: "brief" | "day" | "notes" | "research" | "business";
  title: string;
  sub: string;
}

/** One step of the Tailscale walkthrough, which happens in the chat and not
 *  in a settings pane. `action` is the button under it. */
export interface FirstRunWalkStep {
  label: string;
  detail: string;
  action: string;
}

/**
 * A line across the page with the step's name on it.
 *
 * The first run is one long thread and it read as one: card, card, card, with
 * nothing to say where one thing ended and the next began. The owner asked
 * for "almost like a title to act as a separator", which is the right
 * instinct twice over. It gives the eye somewhere to stop on a page that
 * scrolls, and it tells somebody who has come back to the thread tomorrow
 * what part of it they are looking at.
 *
 * Only the card that OPENS a step carries one, so a step with a report and an
 * ask in it gets one heading rather than two. Keyed by variant rather than by
 * step for exactly that reason: the opener is a specific card, not just the
 * first one that happens to arrive.
 *
 * Named for what happens, not what it is called internally. Nobody is being
 * walked through "the flux step".
 */
export const FIRST_RUN_STEP_HEADINGS: Partial<Record<SetupCardVariant, string>> = {
  // THE APPROVED FLOW'S TOP BARS, WORD FOR WORD.
  //
  // The simulation puts a top bar above each step and the build spec quotes
  // all three: "Welcome", "Looking around", "Flux Router". In this build the
  // first run is a thread rather than a stack of full screens, so the separator
  // rule IS the top bar: it is the one thing on the page that says which part
  // of the conversation you are in. Same words, so a person who saw the
  // simulation and a person who runs the app are looking at the same flow.
  //
  // `bare-needs-key` moved with its step. It used to say "What is already
  // here", which is the detection step's bar, and it is the FLUX step's second
  // opening on a machine where detection never ran. A separator naming a step
  // the person was never shown is a separator that lies about where they are.
  welcome: "Welcome",
  found: "Looking around",
  bare: "Looking around",
  "bare-needs-key": "Flux Router",
  "signed-out": "Looking around",
  key: "Flux Router",
  apps: "Where your work lives",
  "sample-brief": "Your mornings",
  "more-routines": "A couple more",
};

export function stepHeadingFor(variant: SetupCardVariant): string | null {
  return FIRST_RUN_STEP_HEADINGS[variant] ?? null;
}

/**
 * What each ticked job says to the Chief when it is set up (FIRSTRUN-1019 1.12, Astra r2 NEW-3). One explicit map, so
 * every id has an ask. The first ticked job runs through its own flow; every other one is sent as an ordinary message in
 * the Chief's thread, automatically, one at a time. `brief` is always first so it is never sent, and still has its line.
 */
export const FIRST_RUN_JOB_ASK: Readonly<Record<FirstRunJobId, string>> = {
  brief: "Brief me every morning.",
  day: "Organise my day for me.",
  notes: "Help me make sense of some notes.",
  research: "Look into something for me.",
  business: "Help me run my business.",
};

export const FIRST_RUN_COPY = {
  /** Every setup step, on a phone or any screen that is not the computer.
   *  The checklist and its answers live on the computer only, so a phone that
   *  drew the step would draw controls that cannot work. */
  elsewhere: "Setup finishes on your computer. Open Murage there to carry on.",
  hello: {
    /**
     * STEP ONE, AND IT IS ASKED BEFORE DETECTION IS REPORTED.
     *
     * Not a UX preference. The owner ruled that this builds the list and is a
     * business requirement, so it goes first and the look around the machine
     * happens underneath it while they type. Every word here is the approved
     * flow's, and the two fields say what each one is FOR: a field with no
     * stated purpose is a field people skip, and this is the one step that
     * cannot afford that.
     *
     * THE DEFECT: THE STATED PURPOSE OF THE EMAIL WAS FALSE. The lead read
     * "Your email is how I reach you when you are away from this computer".
     * Nothing in `server/` consumes an owner email and nothing in the product
     * ever mails the person: the address is saved on the owner profile, it
     * identifies them to analytics, and it joins the list this step exists to
     * build (FirstRunHelloCard.tsx:88-89). The owner has separately ruled the
     * morning brief must never be emailed, so it was not a promise about
     * something coming either. What is left is the half of the sentence that
     * was always true, which is what the field is really for.
     */
    welcome: {
      // UX-FIRSTRUN-SCALE-1012 §1.3, Card 1, verbatim. The Chief speaks first,
      // then the card's own heading. The setup guide and the news are still
      // what the email is for (the site adds at once today; see server/news-signup.ts), said in the helper
      // under the field rather than in a paragraph above both fields.
      chief: "Hi. I am your Chief of Staff. Tell me what to call you and I will get the rest ready.",
      heading: "Hello",
      nameLabel: "Your name",
      namePlaceholder: "What should I call you?",
      emailLabel: "Your email (optional)",
      emailPlaceholder: "you@example.com",
      emailHelper: "For your setup guide and news. Nothing else.",
      /** Shown once the email box is left, or Continue or Enter is pressed, with an address that is not one. */
      emailInvalid: "That email address doesn't look right. Fix it, or clear the box to continue without one.",
      submit: "Continue",
      working: "Saving",
      skip: "Skip",
      detecting: "While you type, I am having a look around this computer to see what is already here.",
      /** The same footer once the look around has landed (§1.3): what was
       *  found, said in one line, so the wait explained itself and then
       *  answered. Built by `probeLine` from the setup view. */
      probe: {
        signedIn: (name: string) => `Found ${name}, signed in.`,
        local: (model: string) => `Found ${model} running on this computer.`,
        bundled: "Found the engine that came in the box.",
        many: (first: string, second: string) => `Found ${first} and ${second}. Details next.`,
      },
      /** How a bot learns, said once, in plain words. It promises a note only when something was kept (design 7 and 12a). */
      learnLine: "Tell any bot how you like replies, like shorter, warmer or in bullet points, and it starts right away. For anything bigger, it asks you with one tap.",
      failure: "That did not save. Try once more, or skip it and carry on.",
    },
  },
  agents: {
    /**
     * STEP TWO, THE REPORT, AND IT IS SKIPPED ON A MACHINE WITH NOTHING.
     *
     * One row per engine, and the row says three things: what it is, one fact
     * about it, and whether it can answer right now. The three details below
     * are the three shapes a row can take, and each one is a fact the setup
     * view can prove rather than a sentence about how good anything is.
     *
     * WHAT IS NOT HERE. The approved flow marks one row "using this", and this
     * build cannot prove which row that is: the engine the Chief is actually
     * on lives on `SetupLiveState.chiefInstanceId` and is not carried on the
     * view. On a machine with two local models that tag would be false on one
     * of them, and a false tag in the first minute is what the whole release
     * exists to stop. Every runnable engine gets the claim that is true of all
     * of them until there is a field that can prove the stronger one.
     */
    detect: {
      heading: "What is already here.",
      /** An engine pointed at a model on a loopback host (server/setup.ts
       *  localModelOf). It describes where the model runs and nothing more:
       *  1.0.12 makes no promise about where typed text goes (test:
       *  first-run-no-privacy-promise). */
      localDetail: "Runs on this computer.",
      /** A remote engine the person signed in to themselves. Not named by
       *  vendor: the reading knows the engine, not whose account it is on. */
      cloudDetail: "Signed in on your own account.",
      /** The engine Murage ships. It is not something they did, and claiming
       *  an account for it would be the Chief taking credit for one that does
       *  not exist. */
      bundledDetail: "It came in the box, and it is already running.",
      readyTag: "ready when you want it",
      /** §1.4: the one row the Chief is actually on. Proven by
       *  `view.chiefInstanceId`, never guessed, so at most one row says it. */
      usingTag: "using this now",
      /** §1.4 Variant A, the Chief's opening on a machine that had help. */
      foundChief: "You already had help on this computer. I found it and connected it. Nothing to install.",
      /** §1.4 Variant D, a named local model the Chief is on right now. */
      localChief: (model: string) => `Found ${model} running on this computer, and I am using it now.`,
      /** §1.4: the level, said once as an example rather than as a label.
       *  Shown only while the Chief really is on Ask. */
      askLevel: "I start on Ask: I read and draft on my own, and I ask before I send, buy or change anything outside my folder.",
      /**
       * THE HANDOVER TO THE FLUX SCREEN, AND IT IS THE HONEST VERSION.
       *
       * Not "you are all set", which is what a machine with a signed-in Claude
       * Code on it would hear as an ending. What was found can answer
       * questions; what it cannot do is reach the person's mail, their
       * calendar or their apps. Saying both halves is what makes the next
       * screen an offer rather than a pitch.
       */
      closing: "They answer to you in here now, and they still work exactly as they did on their own.",
      action: "Next",
      /** The one control on this card could not record that the report had
       *  been read. Said where it happened, and the button stays. */
      failure: "That did not go through. Press it again whenever you like.",
    },
    found: {
      second: "They answer to you in here now, and they still work exactly as they did on their own.",
    },
    bare: {
      body: "There was nothing else on this computer to connect, and there does not need to be.",
      second: "The one that came in the box is already running. It is what is talking to you now.",
    },
    /**
     * The bare machine before there is a key.
     *
     * Murage ships the engine. It does not ship a brain, and on a computer
     * with no key, no sign-in and no local model within reach there is
     * nothing behind it yet. The "bare" card above says the opposite, and on
     * this machine it would be the first thing the Chief ever said and it
     * would be false. Saying it plainly is also the honest lead-in, because
     * the fix is literally the next card.
     */
    "bare-needs-key": {
      body: "There was nothing else on this computer to connect, so it is you and me.",
      second: "I came with the engine but not yet with anything to think with. One key sorts that, and it is the next thing I will ask you for.",
    },
    /**
     * IT IS HERE AND NOBODY IS SIGNED IN TO IT.
     *
     * This card used not to exist, and the absence was a bug rather than a
     * gap. A signed-out engine still answers `--version` and still hands over
     * its model list, so it read as working, the "found" card above said we
     * had connected it, and the Chief was pointed at something that died on
     * the first thing it was ever asked to do.
     *
     * The register is set by who is reading. They installed Claude Code or
     * Codex themselves, so they are not the person who needs to be told what
     * it is. Say what is true, say what fixes it, do not explain.
     *
     * And no pressure: whatever is already running keeps running. An offer
     * that implies they are stuck until they comply is the school framing
     * this file bans.
     */
    "signed-out": {
      /** §1.4 Variant B, the Chief's line, verbatim. The rows below name it. */
      chief: "There is an AI tool on this computer that nobody is signed in to. Sign in and it is yours to use in here.",
      /** The sign-in block's own line: how long it takes, then the button. */
      signInLead: "Sign in takes a minute.",
      /** The ghost that moves on without signing in. */
      leave: "Leave it for now",
      second: "Sign in and it is yours to use in here, working exactly as it does on its own.",
      third: "Or leave it. What is already running carries on either way.",
      /**
       * THE SAME REASSURANCE ON A MACHINE WITH NOTHING RUNNING IS A LIE.
       *
       * `third` is written for somebody whose signed-out Codex sits beside a
       * working engine: leaving it costs them nothing because something else
       * is answering. On a machine whose ONLY engine is the signed-out one,
       * `view.agents` is empty, nothing is answering, and "what is already
       * running carries on either way" tells that person their assistant is
       * working when the next thing they ask it to do will fail. That is the
       * exact defect this whole card exists to end: a screen claiming a
       * capability the machine does not have.
       *
       * So the reading is `view.agents.length > 0`, the same one `canCarryOn`
       * in FirstRunFluxCard.tsx and `bare` in `FirstRunNoKeyCard` already
       * take, and this is what is said instead. It stays a no-pressure line
       * rather than becoming a demand, because the school framing is banned
       * here too; what it drops is the false comfort.
       */
      thirdBare: "There is nothing else running on this computer, so nothing carries on without it. Signing in is the one thing that puts me to work.",
      action: "Help me sign in",
      /** The sign-in finishes in another window, on its own time. A button
       *  that admits that beats a spinner that cannot know. */
      recheck: "I have done it",
      /** Everything on the list got signed in while the card was open. */
      done: "You are signed in now, and I have connected it.",
    },
  },
  flux: {
    /**
     * SHOW, THEN ASK.
     *
     * The words are deliberately small, because the card below them is doing
     * the talking. Three short lines and then the thing itself.
     *
     * It says plainly that the day is made up. A sample that let somebody
     * believe it was their real morning would be a lie they would catch
     * within seconds, and catching the assistant in one on its first day is
     * not recoverable.
     */
    "sample-brief": {
      body: "Here is what tomorrow morning could look like.",
      second: "The day in it is made up. The shape of it is real, and yours would be built from what you have just connected.",
      third: "Would you like one of these every morning?",
      frameTitle: "An example morning brief",
      /** The sheet is labelled so it reads as a thing that was handed over
       *  rather than as more of the same conversation. */
      sheetLabel: "An example brief",
      showAll: "Show the whole thing",
      showLess: "Show less",
    },
    key: {
      /**
       * THE SCREEN THE COMPANY MAKES ITS MONEY ON, AND IT GETS TWO OPENINGS.
       *
       * The heading is the owner's, exactly: "Get the right answer faster."
       * Not what it is, not what it costs, what it does for the person reading
       * it. NO PRICE FIGURE AND NO PLAN COMPARISON ANYWHERE ON THIS SCREEN,
       * which is a ruling and is also enforced twice over by the money rules
       * in first-run-copy.test.ts.
       */
      heading: "Get the right answer faster.",
      // Five sentences, on the card the whole release leads with, under a
      // rule that has said "three is the ceiling" since the file was written.
      // Nothing was asserting it. The words are unchanged; the two-word
      // sentences that were doing the work of one clause are now one clause.
      // §1.5: the lead under the heading IS the framing line, one per
      // machine (`fluxRecommendation`). This is the signed-in framing, kept
      // as `lead` so a caller with no view still reads a true sentence.
      lead:
        "Optional, and worth it. You are already up and running, and this adds all the latest AI models, with Flux Auto "
        + "sending each job to the best one, plus your apps, pictures and transcription on top.",
      /**
       * THE SECOND OPENING, ON A MACHINE WHERE DETECTION NEVER RAN.
       *
       * This screen has to do step two's job as well as its own, because step
       * two was skipped: there is no honest "here is what I found" for a
       * machine where nothing was found. So it says what was looked for, says
       * plainly that nothing turned up, and then asks for the one thing that
       * fixes it. The owner's framing, exactly.
       */
      headingBare: "Your bots need a brain first.",
      leadBare:
        "Murage came with an engine. It did not come with anything to think with, and there is nothing on "
        + "this computer I can use. One connection fixes that, and it is the same one your apps run through.",
      /** The card's own two corners. */
      cardTitle: "Flux Router",
      cardAccount: "Your account",
      /** The pill on a row that is not live yet. */
      comingSoon: "Coming soon",
      features: [
        {
          id: "routing",
          title: "Smart routing",
          body: "all the latest AI models, with Flux Auto sending each job to the best one",
          state: "live",
        },
        {
          id: "apps",
          title: "Connected apps",
          body: "Gmail, Slack, Notion, GitHub. Connect one once and it follows your key to any computer you sign in on",
          state: "live",
        },
        {
          id: "pictures",
          title: "Pictures",
          body: "make them right in the chat",
          state: "live",
        },
        {
          // TRUE TODAY, AND IT IS THE HALF OF SPEECH THIS KEY ACTUALLY DOES.
          // You talk, Murage types. POST /v1/audio/transcriptions, and nothing
          // else. Named "instead of type" rather than "talk to me" for exactly
          // that reason: the second one promises an answer out loud.
          id: "dictation",
          title: "Talk instead of type",
          body: "say it out loud, from your phone too",
          state: "live",
          speech: "transcription",
        },
      ] as readonly FirstRunFluxFeature[],
      keyCaveat: "Your key stays in this computer's keychain. It never appears in our conversation.",
      /** The way past, and it is a real answer rather than a postponement.
       *  Two versions, because a machine with a local model on it has
       *  somewhere to go and a blank one does not. */
      dismissLocal: "Not yet, start me on the local model",
      dismissCaveat: "You can turn it on later from any job that needs it.",
      /** §3.3, the screen that takes the key. The browser is already open on
       *  the sign-up page by the time this is read. */
      connectHeading: "Your browser is open on the sign-up page.",
      connectLead:
        "Make the account, copy the key it gives you, and bring it back here. Once, and then never again on "
        + "this computer.",
      connectSubmit: "Connect",
      connectCaveat: "It goes into this computer's keychain. The server never hands it back, and no bot ever sees it.",
      connectAgain: "Open the page again",
      connectCancel: "Cancel",
      /** The same screen inside the phone app, which opens no sign-up page. */
      connectHeadingInApp: "Connect Flux Router on your computer.",
      connectLeadInApp: "Open Murage on your computer to add your Flux Router key. This step finishes there.",

      // The three-sentence version of this card, `title`/`body`/`second`/
      // `third`, used to sit here, marked SUPERSEDED in the same commit that
      // stopped rendering it and kept alive by a test that asserted on it.
      // It is gone. What this card says is `heading`, `lead` and `features`,
      // and there is no second version of the claims for anybody to read,
      // edit or accidentally believe is the live one.

      /**
       * TWO PEOPLE ARE READING THIS CARD AND THEY ARE NOT IN THE SAME
       * SITUATION.
       *
       * Murage ships the engine, not the brain. Somebody on a clean machine
       * has nothing to think with until this key exists, and calling it
       * "recommended" to them is an understatement they will discover the
       * hard way one card later. Somebody who already had Claude Code or
       * Codex on the machine is working already, and telling THEM they need
       * this would be false, and the kind of false that reads as a sales
       * pitch.
       *
       * Same key, same card, and the honest sentence about it depends on
       * which of the two is reading. Chosen in the renderer from live
       * detection rather than by splitting the card in two, so there is
       * exactly one key card in the transcript however the machine's answer
       * changes while they are looking at it.
       */
      recommendation: "Recommended, because it is the one key that opens everything else.",
      /** Nothing on this machine can think yet. */
      recommendationBare: "This is the one that matters. I came with the engine and this is what gives it something to think with.",
      /**
       * They already have a working engine, so this is a genuine extra.
       *
       * IT SAID "pictures and voice", AND THE SPEECH TEST COULD NOT SEE IT.
       * That test named four fields by hand and this was not one of them, so
       * the exact false claim it was written to stop went on shipping one line
       * below the fields it guarded. Synthesis selects ElevenLabs or the
       * system voices; the Flux key configures neither. The test now walks
       * every string in this file instead of a hand-picked four.
       */
      recommendationBonus:
        "Optional, and worth it. You are already up and running, and this adds all the latest AI models, with Flux Auto "
        + "sending each job to the best one, plus your apps, pictures and transcription on top.",
      /** Visually hidden on the connect screen: the heading above it has
       *  already said what this is, and a second label would be a second
       *  reading of the same sentence. */
      fieldLabel: "Your Flux Router key",
      placeholder: "Paste your key here",
      /**
       * THE BUTTON SAYS WHAT HAPPENS, NOT WHAT IT DOES MECHANICALLY.
       *
       * It said "Save it". Both cross-research models, independently, attacked
       * that whole framing: the person does not want to save a key, they want
       * the thing the key turns on, and "save" describes our plumbing. The
       * headline above stays warm on purpose. The button is where a person
       * looks to find out what pressing it will do, so it is the one place
       * that has to be literal.
       *
       * The field still says paste, because pasting is still honestly what
       * they do next.
       */
      submit: "Connect Flux Router",
      working: "Connecting",
      signup: "I need a key",
      /** THE BROWSER SIGN-IN, the main way in the desktop app (1.0.27, the
       *  owner's picture of 25 December). Pasting a key is the small second
       *  way there, and stays the main one where no browser sign-in exists. */
      signin: "Sign in with Flux Router",
      signinHint: "Opens your browser. New here? Make your account there.",
      pasteInstead: "Paste a key instead",
      signinInstead: "Sign in instead",
      otherTool: "Use another AI tool",
      waitingHeading: "Finish in your browser",
      waitingLead: "Sign in there. Murage carries on by itself.",
      waiting: "Waiting for your browser…",
      signinCancel: "Cancel sign-in",
      unfinishedHeading: "Sign in to Flux Router",
      tryAgain: "Try again",
      signedIn: "Signed in. Flux Router is connected.",
      signedInKey: "Your key is locked away on this computer.",
      signedInNext: "Next, your first job.",
      dismiss: "Not now",
      saved: "Connected, and the key is locked away on this computer. It never appears in our conversation.",
      failure: "That key did not connect. Check it and try again, or carry on without it.",
      /** §1.9 offline: the card's footer once a button that needs the
       *  internet is pressed with no connection. The buttons stay. */
      offline: "This needs the internet. I will pick it up the moment you are connected.",
      /** §1.9 allowance used up (the `payment-required` block on this step). */
      allowanceHeading: "Flux Router has used its allowance for this month.",
      allowanceLead: "Raise it in Flux Router and I carry on at once.",
      allowanceOpen: "Open Flux Router",
      /** §1.9: another engine is signed in, so the first job can run there. */
      allowanceUseOther: (name: string) => `Use ${name} for now`,
      allowanceSwitched: (name: string) => `Flux Router is paused for now, so I am using ${name}. Your apps wait for Flux Router.`,
      /** §1.5 bare decline: the Chief line, and the card stays open. */
      notNowBare: "Noted. Then I do need something else to think with, or I am only a nice window.",
      /** §1.9 no engine at all: the jobs are visible and inactive behind this. */
      jobsWaiting: "These start the moment I have something to think with. Connect Flux Router above, or sign in to an AI tool you already have.",
    },
    "no-key": {
      body: "Noted. We carry on with what is on this machine, and that is plenty to be going on with.",
      second: "I will bring the key up again only when something you have asked me for actually needs it.",
      /**
       * THE SAME ANSWER FROM SOMEBODY WITH NOTHING MEANS SOMETHING ELSE.
       *
       * "We carry on with what is on this machine" is true and friendly when
       * there is something on the machine. On a bare install there is
       * nothing, and saying it would leave a person sitting in front of an
       * assistant that cannot think, believing they had chosen that.
       *
       * The engine takes any OpenAI-style endpoint with a key, which is most
       * of the industry, so this is not a dead end and must not read like
       * one. It names the two real ways on, and it does not invent an in-chat
       * flow that does not exist yet.
       */
      bodyBare: "Noted. Then I do need something else to think with, or I am only a nice window.",
      // "Any OpenAI-style service you already PAY for" was the one money
      // word left in the flow, on the one branch a blank machine reaches by
      // declining the key. The banned-word regex had every other spelling of
      // money and not that one. What matters about the service is that they
      // already have it, not what they hand over for it.
      secondBare: "Any OpenAI-style service you already use will do, and so will a model running on this computer. Add either one under Models in Settings and I will pick it up from there.",
    },
  },
  /**
   * STEP FOUR. The Chief asks one question and offers five answers.
   *
   * The five are jobs, not features. "Brief me every morning" is a thing
   * somebody wants; "connect your calendar" is a thing software wants, and
   * the whole re-cut is that the second one is only ever asked for by the
   * first. Every row carries what it still needs, recomputed live, so
   * nothing is offered that cannot run and nothing is hidden that could.
   *
   * The behaviour behind these words is in src/lib/first-run-jobs.ts, which
   * holds no readable strings of its own. The two lists are pinned together
   * by a test rather than by hoping.
   */
  chat: {
    jobs: {
      question: "What can I take off your plate",
      lead: "Tick everything that would help and I will set them all up. I start with the first one now, and I only ask for what each job needs, when it needs it.",
      /** A machine with nothing to think with. The jobs are still shown,
       *  because seeing what this would do for you is the reason to connect
       *  anything, but not one of them is claimed to be ready. */
      leadNoBrain: "Tick them anyway. I will show you exactly what each needs before anything happens.",
      /** Under the lead on a machine with nothing to think with. */
      waiting: "These start the moment I have something to think with. Connect Flux Router above, or sign in to an AI tool you already have.",
      tickAll: "Tick all 5",
      setUpNone: "Tick at least one",
      /** After the press, in the Chief's own words, before the first job's lines. */
      onIt: "On it.",
      settledPrefix: "Set up:",
      /** The other ticked jobs, said under the first job's result. */
      nextPrefix: "Next on your list:",
      /** One ask per job: what the Chief is told when that job is set up. */
      asks: FIRST_RUN_JOB_ASK,
      failed: "did not start.",
      tryAgain: "Try again",
      stop: "Stop",
      status: {
        connected: "Connected. Smart routing on, and your apps are a click away when a job needs them.",
        noBrain: "Nothing to think with yet, so every job below is waiting on one connection.",
        /**
         * THE ENGINE IS HERE AND NOBODY IS SIGNED IN TO IT.
         *
         * This line did not exist, and the machine it describes read as
         * `local` because `nothingToThinkWith` is false on it: an engine that
         * is present but signed out is not a blank machine. The Chief
         * therefore opened with "Running on what is already on this
         * computer" to somebody with nothing running at all. Two ways out of
         * it, because this person really has two: sign in to what they
         * already have, or connect a key.
         */
        signedOut: "Nothing on this computer is signed in yet, so every job below is waiting on a sign in or a connection.",
        /** Wrapped around the engine's real name. The name comes from the
         *  reading, never from a sample: a status line that named an engine
         *  this computer does not have would be the first thing the person
         *  read and the first thing that was wrong. */
        localPrefix: "Running on",
        localTail: "here on this computer.",
        /** A runnable engine whose name came back blank. It is running, so
         *  this still says so; what it cannot do is name it. A machine with
         *  NOTHING runnable never reaches here any more: see `signedOut`. */
        localUnnamed: "Running on what is already on this computer.",
      },
      rows: [
        {
          id: "brief",
          title: "Brief me every morning",
          sub: "Calendar, email and news in one page, every morning at 8.",
        },
        {
          id: "day",
          title: "Organise my day",
          sub: "Turns today's calendar and inbox into a short plan.",
        },
        {
          id: "notes",
          title: "Make sense of these notes",
          sub: "Paste or drop notes; get the decisions, the next steps and who owns them.",
        },
        {
          id: "research",
          title: "Look into something for me",
          sub: "A researched answer, in a few minutes.",
        },
        {
          id: "business",
          title: "Help me run my business",
          // A count claimed on a row that renders BEFORE anything is
          // installed, and with no package in front of it to read. The
          // crew screen counts because it has the reading; this row cannot,
          // so it stops claiming a number rather than claiming a stale one.
          sub: "Chasing, filing, replying. I set up a crew for it.",
        },
      ] as readonly FirstRunJobRowCopy[],
      /** What one missing thing is called out loud. Shared by the tag on a
       *  job row and the bold on a connect row, so the person reads the same
       *  name in both places. */
      needLabels: {
        flux: "Flux Router",
        gmail: "Gmail",
        googlecalendar: "Google Calendar",
      },
      tags: {
        /** §1.6: the first row's mark, because it is the job that runs again
         *  tomorrow without being asked. */
        recommended: "Recommended",
        /** §1.6: a tag appears only when a connection is missing, and it
         *  says what this job will ask for, in this job's own words. */
        day: "needs your calendar",
        business: "asks for the apps it needs as it goes",
        ready: "ready now",
        flux: "needs Flux Router",
        /** Followed by one need label. */
        connectOne: "connect",
        /** Follows a count, from two upwards. */
        countTail: "to connect",
      },
      /**
       * SAID ONLY WHEN THERE IS SOMETHING TO SAY.
       *
       * Searching on an unconfigured machine goes out anonymously and uses
       * no account of the person's, which is checked in first-run-jobs.ts
       * against the route rather than assumed, so the ordinary case has no
       * line at all. These three are the machines where somebody chose
       * otherwise before they got here, and a job that searched without
       * saying whose account it was searching on would be the thing that
       * check exists to prevent.
       */
      searchNotes: {
        "own-account": "Searching goes out through the search account you connected yourself.",
        unconfigured: "The search service picked for this computer has no key on it yet, so I will work from what you tell me and say where I am unsure.",
        off: "Web search is switched off on this computer, so I will answer from what you give me and say plainly what I could not check.",
      },
      /** The way out for somebody whose thing is not on the list. Goes
       *  straight to the notes box, which asks for nothing. */
      escape: "Or just tell me what is on today.",
      /**
       * BLANK MACHINE, NO KEY, AND THEY TYPED SOMETHING ANYWAY.
       *
       * There is nothing here to ask, and Murage does not offer to fetch a
       * model. So this keeps what they wrote and says so. It promises no
       * answer and starts no wait, because a box that spins forever tells
       * somebody something false no matter how carefully the words around it
       * are chosen.
       */
      kept: "I have that, and I am keeping it. The moment there is something here to think with, it is the first thing I pick up.",
    },
  },
  /**
   * STEP FIVE. The chosen job, from what it needs through to its result.
   *
   * `connect` is the front of it, and it is the standalone apps step's
   * replacement: the same two sign-ins, asked for by a job the person just
   * picked, with the reason on each row written for THAT job rather than in
   * general.
   */
  flow: {
    "do-it": {
      connect: {
        headingOne: "One thing, and then I can do it.",
        /** Follows a count, from two upwards. */
        headingManyTail: "things, and then I can do it.",
        /** §1.7, the Chief's line over everything the job needs. */
        lead: "On it. Everything this job needs is on one screen, and you can stop after any of it.",
        /**
         * The reason on each row, written for the job in hand.
         *
         * "You sign in on Google's own screen, and take it back there" is
         * the sentence that does the work: the person is about to be sent to
         * a browser and handed back, and being told that first is the
         * difference between a step and a surprise.
         *
         * THE SIMULATION PUT THAT SAME SENTENCE ON A SLACK ROW, where it is
         * simply untrue. Slack is not offered in 0.1.58 at all
         * (`SETUP_JOB_APPS`), so the wrong sentence is not here to be read;
         * if Slack ever comes back it comes back saying Slack's own screen.
         */
        reasons: {
          flux: "your apps run through it, and it picks the right model for this job",
          gmail: "so I can see what came in overnight and who is waiting. You sign in on Google's own screen, and take it back there.",
          googlecalendar: "so I know what is already fixed in your day. You sign in on Google's own screen, and take it back there.",
        },
        /** Offered only by a job that has a box, because a job with no box
         *  has nothing to type instead. */
        skipToInput: "Skip that and let me type it in instead",
        elsewhere: "Something else",
        /**
         * THE CONNECTOR STORE COULD NOT BE READ, WHICH IS NOT THE SAME AS
         * NOTHING BEING CONNECTED.
         *
         * The rows below stay conservative and ask for everything, because
         * claiming a connection we cannot see is how a job fails on the
         * person's first real request. What the SCREEN can do, and the tag on
         * a row cannot, is say which of the two this is.
         */
        unreadable: "I could not read your connected accounts just now, so some of these may already be on.",
        /** §1.9 apps unreadable, on the brief, which runs without them. */
        unreadableBrief: "Your connected apps cannot be read right now. The brief runs without them and tries again tomorrow.",
        /** §1.7: the connect buttons say what they connect. */
        connectLabels: {
          gmail: "Connect Gmail",
          googlecalendar: "Connect your calendar",
        },
      },
      /**
       * THE BOX. Three of them, one per job that asks for something.
       *
       * `placeholder` IS A PLACEHOLDER AND MUST STAY ONE. An earlier version
       * pre-filled the notes box with example text and it was caught in
       * review: text in the box is the person's, always, and a box that
       * arrives with words in it is a box somebody sends without noticing.
       */
      input: {
        day: {
          heading: "What is on today?",
          lead: "Meetings, deadlines, people you owe something to. Rough is fine, one per line.",
          placeholder: "9:30 standup\nboard pack due Thursday\ncall Rahul back about the lease",
          rows: 7,
        },
        notes: {
          heading: "Paste the notes.",
          lead: "Anything at all. Meeting scrawl, a wall of messages, half a plan.",
          placeholder: "paste anything here",
          rows: 7,
        },
        topic: {
          heading: "What should I look into?",
          lead: "One line is enough. I will tell you what I find and what I could not confirm.",
          placeholder: "whether we should move our billing to Stripe",
          rows: 3,
        },
        /** Said only when the job's accounts are all connected, so the
         *  person knows what they do not have to type out again. */
        calendarConnected: "Your calendar is connected, so add anything that is not already in it.",
        go: "Go on then",
        elsewhere: "Something else",
      },
      /**
       * THE THREE LINES WHILE IT WORKS.
       *
       * Every number in them is counted from what the person typed. The
       * fixed sentences are here; the counted ones are assembled in
       * first-run-flow.ts out of these pieces and the parsed items, and they
       * are checked against the house rules there.
       */
      working: {
        ready: "Ready.",
        businessShape: "Picking a shape that fits one person running the whole thing.",
        /**
         * THE SIMULATION SAID "THREE BOTS, TWO ROUTINES" AND THAT IS WRONG.
         *
         * `library/packages/starter-solo-business.json` holds two agents and
         * one routine. A first run that announced a third bot would be
         * describing a crew the person does not then have, on the one screen
         * whose whole job is showing them what they just got.
         *
         * The fix for that was "Two bots and one review", which is the same
         * mistake with today's number in it: this line is one of three shown
         * while the package installs, and `workingLines` is handed the job
         * and what the person typed, never the crew. So it names the crew
         * rather than counting one it cannot see. The counting happens on
         * the screen that follows, which does have the reading.
         */
        businessBuilt: "Your crew and one review, and no plumbing for you to do.",
        topicSourced: "Checking what I find, and flagging what I am not sure of.",
        /** Wrapped around the first words of what they typed, so they can
         *  see it is their topic and not a generic one. */
        topicPrefix: "Reading around",
        noneTimed: "None has a time on it.",
        timedTail: "a time on it.",
        thingOne: "thing.",
        thingMany: "things.",
        noneDue: "None of them carries a deadline I can see.",
        dueTail: "a deadline and no slot.",
        hasOne: "has",
        hasMany: "have",
      },
      /** The day and the brief share a result; only the header, the
       *  provenance and the morning offer differ. */
      day: {
        headerBrief: "Tomorrow morning",
        headerDay: "Today",
        fromLines: "From your",
        linesOne: "line",
        linesMany: "lines",
        /**
         * THE SOURCES THIS SCREEN DID NOT READ, NAMED AS SUCH.
         *
         * The provenance line used to read "From your 4 lines, plus your
         * calendar and your mail" whenever those two were connected, and not
         * one field on the screen came from either of them: the risk, Fixed
         * and "Someone is waiting" are all `parseLines` over what the person
         * typed. Naming a grant the screen never touched, on the release
         * whose whole rule is that nothing is claimed that was not read, is
         * the worst possible place to do it.
         *
         * Connecting them is also not nothing, so they are still named. They
         * are named as what they are: connected, and not read for this one.
         */
        notRead: "I have not read",
        plusCalendar: "your calendar",
        plusMail: "your mail",
        notReadTail: "for this one. Everything here comes from what you gave me.",
        riskEyebrow: "The one that will slip",
        /**
         * WHY THERE ARE TWO VERSIONS OF THE DEADLINE REASON.
         *
         * The approved wording was "It is the only thing you gave me with a
         * deadline and no time against it", which is a fine sentence right
         * up to the second such line, and then it is a claim about their day
         * that is simply untrue. The number is counted, like every other
         * number on this screen, and the sentence follows the count.
         */
        riskDueOnly: "It is the only thing you gave me with a deadline and no time against it.",
        riskDueFirstPrefix: "It is the first of",
        riskDueFirstTail: "things you gave me with a deadline and no time against it.",
        riskOwed: "Somebody is waiting on it and it has no time against it, so it loses to everything that has.",
        riskAdviceGap: "Put it in the first gap your fixed points leave open.",
        riskAdviceSlot: "Give it a slot before anything else claims one.",
        /** IT SAYS NOTHING IS AT RISK RATHER THAN MANUFACTURE ONE. An
         *  earlier version invented "or it moves to Wednesday" and was
         *  caught in audit. */
        calmEyebrow: "Nothing here is at risk",
        calmBody: "Everything you gave me either has a time on it or nobody waiting for it.",
        calmSecond: "Put a deadline or a person against any line and I will tell you which one goes first.",
        fixedHeading: "Fixed",
        fixedEmpty: "Nothing you gave me has a time against it.",
        waitingHeading: "Someone is waiting",
        waitingEmpty: "Nobody is waiting on anything you gave me.",
      },
      /**
       * THE MORNING OFFER, ON THE BRIEF RESULT AND NOWHERE ELSE.
       *
       * "It never goes to your inbox" is load-bearing. Murage reads their
       * mail; mailing them a summary of their mail is circular, and the
       * owner has ruled on it. The brief is delivered here, in the app.
       *
       * One button and one time, deliberately. The shipped card had a time
       * picker and then reported 07:00 back whatever was chosen, so there is
       * no second time to get wrong: the offer, the request and the
       * confirmation are all built from `FIRST_RUN_BRIEF_TIME`, which is the
       * server template's own default.
       */
      morning: {
        /** §1.7, the routine offer, one line and two buttons. */
        heading: "Would you like one of these every weekday at 8?",
        yes: "Yes, every weekday at 8",
        no: "Not now",
        /** "Morning brief saved. Next run tomorrow at 8:00 am." The day is
         *  worked out from today, because a Friday's next weekday is Monday. */
        savedPrefix: "Morning brief saved. Next run",
        bodyPrefix: "Built at",
        bodyTail: "on weekdays and waiting here when you open this computer. It never goes to your inbox.",
        /**
         * THE PART THE BUTTON WAS DOING WITHOUT SAYING SO.
         *
         * Pressing this schedules the routine AND runs it once, right then,
         * on the Chief's engine (server/index.ts, POST /api/setup/routine).
         * That is the right behaviour: a scheduled routine is a promise and a
         * routine that has run is proof, and somebody should see the thing
         * work before they are left alone with it.
         *
         * Nothing on the card said so. The heading asked about "every
         * morning", the body described 7:00 on weekdays, and the
         * confirmation said "Set." Anybody whose routing is metered pressed a
         * button labelled as scheduling and got a turn they had not agreed
         * to. So the card says it before it happens, and the confirmation
         * says it again while it is happening.
         *
         * NO FIGURE AND NO MENTION OF WHAT A TURN COSTS. Telling somebody
         * what they are about to spend is still selling on price, and the
         * rule is absolute. What they are owed is the fact.
         */
        bodyNow: "I will build the first one now so you can see what arrives.",
        buttonTail: ", weekdays",
        takenPrefix: "Set. Weekdays at",
        takenNow: "The first one is building now.",
        working: "Setting it up",
        failure: "That did not go through. Ask me again whenever you like.",
      },
      notes: {
        header: "What is in there",
        fromPrefix: "From the",
        fromTailOne: "line you pasted.",
        fromTailMany: "lines you pasted.",
        eyebrow: "Next steps, in the order I would take them",
        tagDue: "has a date",
        tagOwed: "owed",
        tagTimed: "timed",
        tagOpen: "open",
        empty: "There was nothing in there I could turn into a step. Give me a line with a person or a date in it.",
        caveat: "I ordered these by what has a date on it and who is waiting. Nothing else was in the notes, so nothing else is in the list.",
      },
      research: {
        /** Said under a real answer on a machine running on its own engine.
         *  Never on a machine with nothing: that machine never reaches this
         *  screen, because the job asks for the key first. */
        onLocal: "Running on the local model. Flux Router would put a bigger one on this, and it reads faster.",
      },
      /**
       * THE CREW, AND IT MATCHES THE PACKAGE OR IT IS WRONG.
       *
       * The names, the count, the schedule and the fact that it installs
       * switched off all come from `starter-solo-business.json` at render
       * time. Only the one-line descriptions are written here, keyed by the
       * package's own agent keys, so a renamed bot shows its new name and a
       * bot that disappears takes its description with it.
       */
      business: {
        header: "Your crew",
        lead: "Installed and running. Change any of it whenever you like.",
        /**
         * THE EYEBROW COUNTS, IT DOES NOT REMEMBER.
         *
         * `botsEyebrowMany` was the literal "Two bots", so a package that
         * grew a third would have put "Two bots" directly above three names,
         * on the one screen whose entire job is showing somebody what they
         * just got. The count now comes off the crew reading through
         * `botsEyebrowLine`; these are the noun it counts.
         */
        botsEyebrowOne: "One bot",
        botsEyebrowMany: "bots",
        roles: {
          "business-planner": "priorities, and what finished means",
          "draft-partner": "writes it, then reviews it",
        },
        reviewEyebrow: "One review, paused until you want it",
        reviewTail: "It arrives switched off so nothing starts behind your back.",
        minutesTail: "minutes.",
        offer: "Switch the Monday review on",
        offerWhy: "It works from what you tell it. Connect your calendar later and it reads that too.",
        offerTaken: "On. It runs on Monday.",
      },
      /** The way back to the Chief, on every result. Clears the job, the
       *  text and the parsed items; none of them was ever persisted. */
      again: "Take something else off my plate",
      /**
       * NO JOB IS CHOSEN, AND THE CARD IS STILL IN THE TRANSCRIPT.
       *
       * "Something else" puts the `chat` step back, which drops the recorded
       * job id, which is exactly what makes the Chief's question live again.
       * This card is below that question and has nothing of its own left to
       * show. It used to render THE EMPTY STRING: the person pressed the only
       * control on screen and landed on blank space.
       *
       * It points up rather than offering a second control, because the five
       * rows above it are the choice and two places to pick the same thing is
       * how a thread stops reading as a conversation.
       */
      noJob: "Nothing picked yet. The list is just above this one, and I will get on with whatever you choose.",
      /** The view has not come back yet, on a card that cannot say anything
       *  true until it has. Never a spinner with no words: a blank body is
       *  the defect this whole release is about. */
      waiting: "One moment while I catch up with this computer.",
      /**
       * A SCREEN THAT COULD NOT BE DRAWN, SAID OUT LOUD INSTEAD OF SHOWN AS
       * A BLANK.
       *
       * The screen builders return null when there is nothing to assemble,
       * which is the honest answer: a connect screen with nothing missing
       * and an input screen for a job with no box are both "there is nothing
       * here". What the card may not do with that null is draw a lead with
       * nothing under it, or draw nothing at all. `firstRunStage` makes the
       * case unreachable; this is what it would say if it ever were, and it
       * carries the way back like every other screen in the flow.
       */
      lost: "I have lost my place on that one. Pick something and I will start again.",
      /** Something in the step itself did not go through. Said where it
       *  happened, and whatever they were pressing stays pressable. */
      failure: "That did not go through. Try it again whenever you are ready.",
    },
  },
  apps: {
    apps: {
      title: "Where your work actually lives",
      body: "Connect the accounts your day runs through and I can do the work in them instead of talking about it.",
      second: "One click each, and one is enough to start.",
      rows: [
        { slug: "gmail", label: "Gmail", why: "so I can read your mail and draft the replies" },
        { slug: "googlecalendar", label: "Google Calendar", why: "so I know what your day already looks like" },
        { slug: "slack", label: "Slack", why: "so I can keep an eye on the rooms that matter" },
      ] as readonly FirstRunAppRow[],
      connect: "Connect",
      connecting: "Finish it in the window that just opened",
      /**
       * WHOSE CONNECTION IS IT.
       *
       * This said only "Connected", and on a machine where the owner had
       * connected nothing it read as a plain lie. It was not: connected apps
       * travel with the Flux Router key rather than with the computer, so a
       * key that has Gmail on it arrives with Gmail already working, on a
       * machine that has never seen it. Reported as "I have never connected
       * them on this machine, so that's bullshit", which is exactly the right
       * reaction to a word that claims something the machine did not do.
       *
       * Saying where it came from turns the same fact from a broken-looking
       * claim into the good news it actually is: you do this once, not once
       * per computer.
       */
      connected: "Connected",
      connectedElsewhere: "Connected, through your key",
      /** Said once above the rows when at least one of them arrived with the
       *  key, so the rows themselves stay short. */
      cameWithKey: "Some of these are already on, because they came with your Flux Router key. You connected them once and they work everywhere you sign in.",
      /**
       * GRADUATED TRUST, SAID AS THE SYSTEM CAN ACTUALLY KEEP IT.
       *
       * This promised "once you trust me with a kind of email, I can send
       * those myself". Nothing can deliver that. A remembered approval is
       * keyed by the whole tool name (`approvalKey`, server/auto-approve.ts)
       * and every connected-app call arrives through one wrapper tool, so
       * there is no key that separates sending mail from reading it, let
       * alone one kind of mail from another. What really exists is a level:
       * ask every time, or hand me more, and take it back whenever.
       */
      trust: "On email you stay in charge. You approve, I send. You can raise how much I do on my own later, and lower it again just as easily.",
      desktopOnly: "Connect this from Murage on your computer",
      dismiss: "Not now",
      failure: "That connection did not finish. Try it again whenever you are ready.",
    },
  },
  brief: {
    brief: {
      title: "Your morning brief",
      /**
       * SAID BEFORE IT HAPPENS, NOT AFTER.
       *
       * The first real brief reaches for mail and calendar, and nothing is
       * auto-approved on a fresh install, so it raises an approval card for
       * each one. Unwarned, that reads as the app breaking: the person set a
       * time and was immediately handed a stack of permission questions.
       *
       * Warned, it reads as the thing working exactly as promised, because
       * "you approve, I send" is the line this whole release is built on. The
       * same sentence also says it is not blocking them, which is the other
       * half of the complaint: they can carry on while it runs.
       */
      permission: "The first one will ask your permission as it reaches for each thing. Answer those whenever you like, it carries on in the background.",
      body: "Each morning I read everything that came in overnight and put one page on top: what needs you, what moved, and what you said you would do.",
      second: "Pick a time and it will be waiting before you sit down.",
      timeLabel: "What time?",
      weekdays: "Weekdays only",
      submit: "Set my morning brief",
      working: "Setting it up",
      dismiss: "Not now",
      failure: "The brief could not be set up. Try again in a moment.",
    },
    "brief-ran": {
      body: "I have just run it, so you can read the real thing rather than take my word for it.",
    },
  },
  routines: {
    "more-routines": {
      title: "Two more worth having",
      body: "Going by what is connected, these are the two I would start with.",
      rows: [
        {
          template: "triage",
          label: "Triage my inbox",
          why: "I sort the morning's mail and draft the replies. You approve, I send, and you can raise how much I do on my own whenever you like.",
        },
        {
          template: "watch",
          label: "Keep an eye on one thing",
          why: "Tell me what matters and I will tell you the moment it moves.",
          placeholder: "For example: anything from my accountant",
        },
      ],
      add: "Set it up",
      working: "Setting it up",
      added: "Running",
      dismiss: "That is enough for now",
      failure: "That one could not be set up. Try again in a moment.",
    },
    /** §1.8, Card 6: Done. Three rows, each one sentence and one button. */
    done: {
      chief: "That is you set up. Ask me for anything, or just tell me what is on today.",
      work: { title: "Put me to work", line: "Say what is on your plate and I start.", button: "Start" },
      hire: {
        title: "Hire your first teammate",
        line: "One sentence about the job. I set it up for your yes.",
        button: "Hire a bot",
        say: "I would like to hire a teammate and give them a job.",
      },
      phone: { title: "Reach me from your phone", line: "Scan this and you can reach me from your phone.", button: "Show the code" },
      phoneNeeds: {
        title: "Your phone needs one more thing",
        line: "Your phone cannot find this computer yet. I can set that up for you.",
        button: "Walk me through it",
      },
    },
    next: {
      title: "So, what shall we do?",
      body: "Anything here is a fine place to start, and none of it ties you to anything.",
      workLabel: "Put me to work",
      work: [
        { label: "Run my business", say: "Help me run my business." },
        { label: "Do some research", say: "I would like you to look into something for me." },
        { label: "Organise my day", say: "Organise my day for me." },
        { label: "Build and create", say: "I want to build something." },
      ] as readonly FirstRunOffer[],
      moreLabel: "Or something bigger",
      more: [
        { label: "Start a project", say: "I want to start a project." },
        { label: "Hire your first teammate", say: "I would like to hire a teammate and give them a job." },
        { label: "Put me in your pocket", say: "Put Murage on my phone." },
      ] as readonly FirstRunOffer[],
      hireWhy: "A teammate is a job, not a crowd. You say what the job is and they turn up and do it.",
    },
  },
  /**
   * The backups line on the closing card.
   *
   * It used to say backups were already running. They were not: turning them
   * on picks a folder and writes a recovery key, and Murage asks before doing
   * either. A first run that claimed it had done that would be lying in the
   * one place a person most needs to be able to believe it.
   *
   * So the default is chosen and the whole thing is one press, and the line
   * tells the truth about which of the two states this computer is in.
   */
  backups: {
    on: "Your backups are running quietly in the background. Nothing for you to do there.",
    /**
     * WHAT IS IN THE BACKUP, SAID AS WHAT IS IN THE BACKUP.
     *
     * This offered "a private copy of everything on this computer". It is
     * not. The capture is Murage's own installation data and nothing else:
     * server/installation-fidelity-snapshot.ts walks the data directory,
     * keeps a named set of application roots (bots, routines, messages,
     * channels, workspaces, attachments, skills, events) and excludes the
     * rest by name, credentials and models and logs and browser profiles
     * among them. Documents, applications and working folders were never in
     * it. Somebody who believed that sentence would find out on the day they
     * lost the laptop, which is the one day it must not be wrong.
     */
    offer: "One more thing worth a press. I can keep a private copy of your Murage: your bots, your routines, everything we have said and the work we have made in here, taken fresh every day.",
    offerSecond: "I will ask you where to keep it, write you a recovery key, and take the first one straight away.",
    turnOn: "Keep me backed up",
    working: "Setting your backups up",
    capturing: "Taking your first backup now. Murage closes and reopens its own window to do that, and comes back by itself.",
    cancelled: "Nothing was changed. Ask me again any time and we will do it then.",
    unfinished: "Your folder and your recovery key are saved. The daily run is not on yet, so ask me again and I will finish it.",
    failure: "That did not go through. Ask me again in a little while and we will try once more.",
    keptKey: "Keep the recovery key where only you can reach it. Without it a backup cannot be opened, not even by me.",
  },
  phone: {
    phone: {
      title: "Put me in your pocket",
      body: "Point your phone's camera at this and Murage opens on it, already signed in.",
      second: "Nothing to install, and it stays on your own private network.",
      codeLabel: "Or type this code",
      typedLead: "No camera? Open this address on the other device and type the code.",
      refresh: "Give me a new code",
      preparing: "Getting your code ready",
      failure: "The code could not be made. Try again in a moment.",
      dismiss: "Not now",
    },
    "phone-needs-tailscale": {
      title: "One small thing first",
      body: "Your phone and this computer need a private line between them, and the app that makes one is called Tailscale.",
      second: "It is not set up here yet. I will walk you through it right here, one step at a time.",
      steps: [
        {
          label: "Get Tailscale",
          detail: "I will open its download page for you, and you install it the way you would install anything.",
          action: "Open the download page",
        },
        {
          label: "Sign in on this computer",
          detail: "Open Tailscale and sign in. Any of the sign in choices it offers is fine.",
          action: "Done, I signed in",
        },
        {
          label: "Back to me",
          detail: "I will look again, and if it is ready your code appears right here in the chat.",
          action: "Check now",
        },
      ] as readonly FirstRunWalkStep[],
      checking: "Looking",
      stillMissing: "Still not seeing it. Give it a moment to settle after signing in, then check again.",
      dismiss: "Not now",
    },
  },
  /**
   * What the composer says when it catches a key on its way into the chat.
   *
   * People paste a key wherever the conversation is, and the conversation is
   * the only thing on screen. A key that reaches send is a key in the
   * transcript, on disk, and in the next prompt a model reads, so the
   * composer takes it out of the message before anything leaves the machine
   * and says so plainly rather than silently eating what they typed.
   */
  /** FIRSTRUN-1019 1.10: the card that hosts the notification chooser. The chooser draws its own words. */
  notify: {
    settled: "Notifications stay as they are. You can change them any time under Notify me.",
    failure: "That did not save. Try again.",
    retry: "Try again",
  },
  /** FIRSTRUN-1019 1.11: hire your first teammates. */
  hire: {
    heading: "Hire your first teammates",
    /** {chief} is the Chief's name. Three sentences, no money, no promise about where anything goes. */
    lead: "I am {chief}. I run the day and I always ask before the few things that need you, like deleting a lot or messaging someone new. These three cover what most people ask for first, and each one starts in Automatic.",
    greatFit: "Great fit",
    later: "Later, maybe",
    pickNone: "Pick at least one",
    hireFits: "Hire all 3 great fits",
    notNow: "Not now",
    bringingOne: "Bringing your teammate in",
    bringingMany: "Bringing your teammates in",
    notNowSettled: "Noted. You can hire anyone later from Your team",
    failure: "That did not work. Try again.",
    rows: {
      "business-planner": { name: "Business Planner", title: "Priorities and scope", line: "Turns your notes into a weekly plan with clear priorities." },
      "draft-partner": { name: "Draft Partner", title: "Drafts and review", line: "Writes first drafts of emails, posts and proposals for you to check." },
      "review-partner": { name: "Review Partner", title: "Evidence and gaps", line: "Checks the facts and spots the gaps before anything goes out." },
      "team-coordinator": { name: "Team Coordinator", title: "Scope and coordination", line: "Keeps bigger projects moving when the team grows." },
    },
  },
  /** FIRSTRUN-1019 1.14: Move from Grok Bot. */
  moveGrok: {
    heading: "Move from Grok Bot",
    body: "Bring your Bots here. Exports include skills and routines; the app roster includes names only.",
    found: "Grok Bot",
    move: "Move my bots",
    notNow: "Not now",
    moving: "Moving your bots",
    failure: "That did not work. Try again.",
    settled: "Your Grok Bot data stays where it is. You can move it later.",
    moved: "Your bots are here.",
    nothingMoved: "No bots were moved. Check that your Grok Bot export is still in Downloads, then try again.",
    movedSome: "Moved:",
  },
  pastedKey: {
    saved: "I caught that key before it reached our conversation and put it straight into secure storage. You are connected.",
    failed: "That looked like a key, so I kept it out of our conversation. It did not save though, so try it again on the key card.",
  },
  /** Said under a card that has been acted on, in place of a row of dead
   *  buttons. */
  settled: "Done",
} as const;

/**
 * The agents card on a machine that already had engines on it.
 *
 * Written as a function because the honest version of this sentence names
 * the real engines, and a card that said "I found your agents" without
 * naming them would be a card nobody could check. On a bare machine this is
 * never called: that is the "bare" variant, which says the opposite thing.
 */
export function foundAgentsLine(names: readonly string[]): string {
  const listed = joinNames(names);
  if (!listed) return "I have connected the engines that were already on this computer.";
  return `You already had ${listed} on this computer, so I have connected them.`;
}

/**
 * The machine with a model already running on it.
 *
 * WHAT THIS REPLACES. The person running llama.cpp or Ollama was told they
 * "already had OpenAI-compatible (OpenRouter / Groq)". That is an engine id
 * and two cloud vendors, said to somebody whose model is on their own hard
 * disk. It named the wrong thing and it named it wrongly.
 *
 * So the model is what gets said. Somebody who went and installed a local
 * model will recognise its name at a glance and will not recognise, or care
 * about, the connection type Murage reaches it through. Naming the server
 * too ("on Ollama") is what makes it checkable: they can go and look.
 *
 * `joinNames` is not reused here because these are not a list of peers, they
 * are one model in one place, and "Qwen3 and Ollama" would read as two
 * models.
 */
export function localModelLine(model: string, host: string): string {
  const named = model.trim();
  const where = host.trim();
  if (!named) return "You already have a local model running on this computer, so I have connected it.";
  if (!where) return `You already have ${named} running on this computer, so I have connected it.`;
  return `You already have ${named} running here on ${where}, so I have connected it.`;
}

/**
 * The agents card on a machine where an engine is installed and signed out.
 *
 * Names it, for the same reason `foundAgentsLine` names things: a sentence
 * about "an AI tool" that does not say which one is a sentence nobody can
 * check, and this person put it there themselves so they will recognise it
 * instantly.
 *
 * Says "you are not signed in", not "it is not working". Nothing is broken
 * and nothing was installed wrong. There is simply nobody signed in to it,
 * which is a true and unembarrassing thing to say to somebody who has done
 * nothing wrong.
 */
export function signedOutAgentsLine(names: readonly string[]): string {
  const listed = joinNames(names);
  if (!listed) return "There is an AI tool on this computer that nobody is signed in to.";
  // "signed in to it" reads as a mistake the moment there are two of them,
  // and two is the ordinary case on a developer's machine.
  const them = names.filter((name) => name.trim()).length > 1 ? "them" : "it";
  return `You have ${listed} on this computer, and nobody is signed in to ${them} yet.`;
}

/**
 * "One bot", "Two bots", "Three bots": the crew eyebrow, counted.
 *
 * Spelled out because the whole flow says numbers the way a person says
 * them, and spelled only as far as a crew plausibly goes; past that the
 * figure is better than a word nobody reads. Zero is "No bots" rather than
 * "Zero bots", and it exists because a package with no agents in it must
 * still leave words on the screen.
 */
const SPELLED = ["No", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"] as const;

export function botsEyebrowLine(count: number): string {
  const words = FIRST_RUN_COPY.flow["do-it"].business;
  const whole = Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
  if (whole === 1) return words.botsEyebrowOne;
  return `${SPELLED[whole] ?? String(whole)} ${words.botsEyebrowMany}`;
}

/** "Claude Code", "Claude Code and Codex", "Fuigo, Claude Code and Codex". Fuigo and Flux lead any list they are in
 * (Sean's copy rule); the other names keep their order. */
/** "Hire all 3" and friends: the primary button, worded from the ticks (FIRSTRUN-1019 1.11). */
export function hireButtonLabel(ticked: readonly string[], fits: readonly string[], all: readonly string[], names: Readonly<Record<string, string>>): string {
  if (ticked.length === 0) return FIRST_RUN_COPY.hire.pickNone;
  if (ticked.length === 1) return `Hire ${names[ticked[0]] ?? ticked[0]}`;
  if (ticked.length === all.length) return `Hire everyone (${ticked.length})`;
  const exactlyFits = ticked.length === fits.length && fits.every((key) => ticked.includes(key));
  return exactlyFits ? `Hire all ${ticked.length}` : `Hire these ${ticked.length}`;
}

/** The hire card's lead with the Chief's name in it. */
/** The Automatic clause shows only when the server's hire card kept it (SWEEP-1210 SC04). */
export function hireLead(chief: string, startsFull: boolean): string {
  return hireCopy(FIRST_RUN_COPY.hire.lead, startsFull).replace("{chief}", chief.trim() || "your Chief of Staff");
}

/** "Set up these 3", or the disabled "Tick at least one". */
export function setUpJobsLabel(count: number): string {
  return count <= 0 ? FIRST_RUN_COPY.chat.jobs.setUpNone : `Set up these ${count}`;
}

/** Today's line while the queue works: "Setting up 2 more: Organise my day, Make sense of these notes". */
export function settingUpMoreLine(titles: readonly string[]): string {
  return `Setting up ${titles.length} more: ${titles.join(", ")}`;
}

export function joinNames(names: readonly string[]): string {
  const trimmed = names.map((name) => name.trim()).filter(Boolean);
  const ours = (name: string) => /^(?:Fuigo|Flux)\b/.test(name);
  const clean = [...trimmed.filter(ours), ...trimmed.filter((name) => !ours(name))];
  if (clean.length === 0) return "";
  if (clean.length === 1) return clean[0];
  return `${clean.slice(0, -1).join(", ")} and ${clean[clean.length - 1]}`;
}

/**
 * A 24 hour time as a person says it out loud.
 *
 * "07:00" is how a time input speaks and "7:00 am" is how the owner's
 * mother reads a sentence, so every sentence in this flow that mentions a
 * time goes through here first.
 */
export function clockLabel(time: string): string {
  const match = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!match) return time.trim();
  const hours = Number(match[1]);
  const minutes = match[2];
  if (!Number.isInteger(hours) || hours < 0 || hours > 23) return time.trim();
  const suffix = hours < 12 ? "am" : "pm";
  const shown = hours % 12 === 0 ? 12 : hours % 12;
  return `${shown}:${minutes} ${suffix}`;
}

/** The second line of the brief-ran card: it is below, and from tomorrow it
 *  arrives without being asked. */
export function briefRanLine(time: string): string {
  return `It is just below. From tomorrow it arrives on its own at ${clockLabel(time)}.`;
}

/**
 * The confirmation under the two name fields, once the profile really saved.
 *
 * "Thank you, Sean. I have got that." was a receipt, and it read like one:
 * correct, and written by a form. This is the first sentence a chief of staff
 * ever says to the person they work for, and the right register is somebody
 * pleased to be starting, not somebody filing a record.
 */
export function greetingLine(name: string): string {
  const clean = name.trim();
  return clean ? `Good to meet you, ${clean}. Right then.` : "Good to meet you. Right then.";
}

/**
 * What the Chief calls somebody who skipped the name field.
 *
 * The approved flow says skipping sets the name to "there", and the sentence
 * it is there for is the Chief's question a step later: "What can I take off
 * your plate, there?", which reads correctly and warmly.
 *
 * IT IS A RENDER FALLBACK AND IT WRITES NOTHING, AND IT HAS TO BE CALLED.
 * Nothing called it: `FirstRunJobsCard` passed `view.ownerName` straight to
 * `chiefQuestion`, so a skipped hello produced the bare "What can I take off
 * your plate?" and the word this function exists for reached no screen at
 * all. It is called at that one site now.
 *
 * The simulation sets its own `S.name`, which is a variable in a mock-up. The
 * obvious translation of that is to save "there" onto the owner profile when
 * the step is skipped, and that would be wrong twice over. It would put a word the person never typed into
 * the profile every other surface in the app reads from, and it would defeat
 * the greeting rule in the same spec: a skipped name DROPS the clause, so
 * `greetingLine` says "Good to meet you." and a stored "there" would make it
 * say "Good to meet you, there." Address and greeting want different things
 * from the same blank, which is only possible while the blank stays blank.
 *
 * So nothing is persisted, `live.ownerName` stays "" and `setupStepDone` keeps
 * treating the step as skipped rather than answered, and the only thing that
 * changes is the word on screen in the one sentence that needs one.
 */
export function firstRunAddress(name: string | null | undefined): string {
  return (name ?? "").trim() || "there";
}

/**
 * The detection report's opening line.
 *
 * It says the looking around happened WHILE THEY TYPED, because it did: the
 * hello card says so as they are filling it in, and a report that then claimed
 * to have gone away and looked would be describing a wait that never happened.
 *
 * A SKIPPED NAME DROPS THE CLAUSE RATHER THAN FILLING IT. "Good to meet you,
 * there. I had a look around" is a sentence nobody writes, and the whole
 * comma clause is what goes, not the greeting. This is the one place where
 * `firstRunAddress` would be wrong, which is why the two are separate
 * functions and neither calls the other.
 */
export function lookedAroundLine(name: string | null | undefined): string {
  return `${meetingGreeting(name)} I had a look around this computer while you typed.`;
}

/**
 * The same opening on a machine where nothing was found.
 *
 * It is the Flux screen's, not detection's, because detection never ran: a
 * machine with nothing to think with skips step two entirely, so this screen
 * owes the person the report as well as the offer. Saying what was looked FOR
 * is what makes the next sentence an explanation rather than a sales pitch.
 *
 * "found nothing I can think with" and not "found nothing". A bare machine
 * usually has plenty on it, including the engine in the box, which reports
 * itself available with an empty catalogue. What it has none of is something
 * to think with, and that distinction is the whole release.
 */
export function foundNothingLine(name: string | null | undefined): string {
  return `${meetingGreeting(name)} I looked around this computer while you typed and found nothing I can think with.`;
}

/** "Good to meet you, Sean." or, when the name was skipped, the greeting with
 *  the whole comma clause gone rather than "there" poured into it. */
function meetingGreeting(name: string | null | undefined): string {
  const clean = (name ?? "").trim();
  return clean ? `Good to meet you, ${clean}.` : "Good to meet you.";
}

/** The brief card's button, once a time is chosen. A button that repeats the
 *  choice back is a button nobody has to think about. */
export function briefButtonLabel(time: string): string {
  return `Set my brief for ${clockLabel(time)}`;
}

/** The time the first-run brief runs. §1.6 to §1.8 say "every morning at 8"
 *  on the row, the offer and the confirmation, so the request says 08:00 too
 *  (POST /api/setup/routine takes the time it is sent). */
export const FIRST_RUN_BRIEF_TIME = "08:00";

const WEEKDAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"] as const;

/**
 * "Morning brief saved. Next run tomorrow at 8:00 am." (§1.7)
 *
 * The routine runs on weekdays at `time`, so the line names the run the
 * scheduler will really make: "today" before the hour on a weekday,
 * "tomorrow" when that is a weekday, otherwise the weekday by name. `now` is the
 * owner's own clock, the same one the routine is scheduled against.
 */
export function briefSavedLine(time: string, now: Date): string {
  const words = FIRST_RUN_COPY.flow["do-it"].morning;
  // The same walk the scheduler takes (server/routines.ts, next daily
  // occurrence): the first weekday whose run time is still ahead of `now`, so
  // a Friday save at 07:00 says "today", not Monday.
  const [hour, minute] = time.split(":").map(Number);
  let ahead = 1;
  for (let offset = 0; offset <= 7; offset++) {
    const at = new Date(now);
    at.setDate(at.getDate() + offset);
    at.setHours(hour, minute, 0, 0);
    const day = at.getDay();
    if (at.getTime() > now.getTime() && day >= 1 && day <= 5) {
      ahead = offset;
      break;
    }
  }
  const when = ahead === 0 ? "today" : ahead === 1 ? "tomorrow" : WEEKDAY_NAMES[(now.getDay() + ahead) % 7];
  return `${words.savedPrefix} ${when} at ${clockLabel(time)}.`;
}

/**
 * The hello card's footer once the look around has landed (§1.3).
 *
 * Built from the setup view's own readings, so it can only name what was
 * really found. Null while there is nothing to report, and the "while you
 * type" line stays. An engine nobody is signed in to is never named here:
 * first run shows Fuigo and Flux only (FUIGO-FIRST-SIGNIN-PLACEMENT, 1.0.14).
 */
export function probeLine(view: {
  agents: readonly { name: string; installed: boolean; localModel?: { model: string } }[];
  signedOutAgents: readonly { name: string }[];
} | null | undefined): string | null {
  if (!view) return null;
  const words = FIRST_RUN_COPY.hello.welcome.probe;
  const local = view.agents.find((agent) => agent.localModel?.model.trim());
  const signedIn = view.agents.filter((agent) => agent.installed && !agent.localModel);
  const found: string[] = [
    ...signedIn.map((agent) => agent.name.trim()).filter(Boolean),
    ...(local ? ["a local model"] : []),
  ];
  if (found.length > 1) return words.many(found[0], found[1]);
  if (signedIn.length === 1 && signedIn[0].name.trim()) return words.signedIn(signedIn[0].name.trim());
  if (local?.localModel) return words.local(local.localModel.model.trim());
  if (view.agents.some((agent) => !agent.installed)) return words.bundled;
  return null;
}
