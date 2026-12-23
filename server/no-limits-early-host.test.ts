import {expect,it} from 'vitest';
import {autoHostDeclined,noLimitsSkipsHostConsent} from './host-computer-consent.ts';
// The Computer destination is the capability switch; an explicit stored Declined is a no that No limits does not override on any OS
// (MAIN-RULING n4:13841 M2 "a stored no is a no", reversing this row's earlier 'Declined cannot remove a No limits host mount').
it('EARLY-HOST stored Declined removes a No limits host mount on every OS',()=>{
 const denied={hostComputerConsent:'declined' as const};
 expect(autoHostDeclined(denied)).toBe(true);
 expect(noLimitsSkipsHostConsent(denied)).toBe(false);
 expect(autoHostDeclined({...denied,computer:'off'})).toBe(false);
});
// MAIN-RULING n4:17581 (q1025-cut7, reverses n4:13486 B): No limits is the consent to use this computer on every OS, so an Auto bot
// never asked ("ask") or allowed is mounted and its card is skipped.
it('EARLY-HOST No limits mounts an unasked Auto bot on every OS',()=>{
 for (const hostComputerConsent of ['ask','allowed',undefined] as const) {
  expect(autoHostDeclined({hostComputerConsent}),String(hostComputerConsent)).toBe(false);
  expect(noLimitsSkipsHostConsent({hostComputerConsent}),String(hostComputerConsent)).toBe(true);
 }
 expect(autoHostDeclined({hostComputerConsent:'ask',computer:'local'})).toBe(false);
});
