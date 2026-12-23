// SPDX-License-Identifier: AGPL-3.0-or-later
/** Copy for the later paired Cloud client flows. */
export const cloudCopy = {
  pairedDeviceRequired: "Open this on a device you've paired with your Cloud.",
  phoneCredential: "Finish this on your computer.",
  claudeFluxOnHome: "On your Cloud, Claude models on Flux run through Fuigo.",
  /** The Cloud window's banner (B3 WP4). Plain: what is wrong, and what happens to changes. */
  homeUnreachable: "Your Cloud home isn't reachable",
  homeUnreachableDetail: "Settings changes won't save until it's back. Anything you type in chat is kept.",
  /** clouddiskdesk P1 (placeholder, RED-WAITING-SEAN): where a silent home's owner can see what is going on. Equal to main's COPY.myCloudPointer. */
  myCloudPointer: "If it stays this way, My Cloud on the Murage site shows what is going on.",
  switchComputer: "This computer",
  /** BUYCONNECT G2: the Cloud entry is named for the product, the same words the welcome mail uses. */
  switchCloudHome: "Murage Cloud",
  /** Door410: the control plane answered 410 use_connect (this app is too old to connect); main sends exactly this line. */
  updateToReconnect: "Update Murage to reconnect Cloud.",
  /** G2: the two ways in for a computer that is not connected: one for a Cloud bought on the site, one to buy it here. */
  connectMyCloud: "Connect my Cloud",
  getMurageCloud: "Get Murage Cloud",
  /** G4: a Connect started from Get Murage Cloud or Connect my Cloud waits for the purchase and the setup. */
  connectWaitingForCloud: "Finish on the Murage site. This computer connects by itself as soon as your Cloud is ready.",
  /** G8: the hand-over by hand sits behind this, off the main path. */
  havingTrouble: "Having trouble?",
  /** G12 */
  managePlan: "Manage plan",
  billingNotOpened: "Your browser did not open. Try again, or open murage.ai in your browser and go to Billing.",
  pairSignIn: "Sign in to your Murage account on this computer first, then come back here.",
  pairNoHomes: "You don't have a Cloud home yet.",
  pairOpen: "Open",
  pairPaired: "Connected",
  pairHomeNotReady: "Not ready yet",
  /** Door v2: Connect from the browser (the Connect button and its line are cloudConnect.connect / .notConnected). */
  connectPending: "Finish in your browser. This window carries on by itself.",
  connectCountdown: "Time left",
  connectCancel: "Cancel",
  connectAgain: "Connect again",
  connectOpen: "Open",
  connectDisconnect: "Disconnect this computer",
  connectBrowserNote: "Sign in on the Murage page that opens, then press the button there.",
  /** This build cannot verify a Cloud home yet (no pinned control-plane key): the panel says so instead of offering Connect. */
  cloudNotOpen: "Murage Cloud is not open yet. Connect will be here as soon as it is.",
  linkExpired: "This link has expired. Press Connect again.",
  notConnectLink: "That is not a Murage connect link.",
  reconnecting: "Reconnecting to your Cloud home",
  holdRequired: "Start adding this computer on My Cloud. It can connect after the 72-hour check.",
  computerConnected: "This home already has a computer connected. Use Murage on that computer, or open Murage in your browser.",
  disconnected: "This computer was disconnected from your Cloud home. Connect it again.",
  ownerCredentialCaveat: "Murage's code never reads your sign-in files. If the Murage server itself were compromised, it could reach them.",
  /** The Cloud home door: another tab of this home holds the browser's key store open. */
  doorTabOpen: "Another Murage tab for this home is open. Close it, then try again.",
  doorTryAgain: "Try again",
} as const;
