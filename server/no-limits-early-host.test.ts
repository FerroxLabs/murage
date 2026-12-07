import {expect,it} from 'vitest';
import {autoHostDeclined} from './host-computer-consent.ts';
// The Computer destination is the capability switch; an explicit stored Declined is a no that No limits does not override on any OS
// (MAIN-RULING n4:13841 M2 "a stored no is a no", reversing this row's earlier 'Declined cannot remove a No limits host mount').
it('EARLY-HOST stored Declined removes a No limits host mount on every OS',()=>{
 const denied={hostComputerConsent:'declined' as const,autoApprove:true,fullAccess:true,noLimits:true,permissionExplicit:true};
 for (const os of ['darwin','linux','win32'] as const) expect(autoHostDeclined(denied,'owner',os),os).toBe(true);
 expect(autoHostDeclined({...denied,noLimits:false},'owner')).toBe(true);
 expect(autoHostDeclined(denied,'unproven')).toBe(true);
 expect(autoHostDeclined({...denied,computer:'off'},'owner')).toBe(false);
});
// MAIN-RULING n4:13486 B: on Windows and Linux an Auto bot never asked ("ask") is not mounted under No limits; macOS is unchanged.
it('EARLY-HOST No limits mounts an unasked Auto bot on macOS only',()=>{
 const unasked={hostComputerConsent:'ask' as const,autoApprove:true,fullAccess:true,noLimits:true,permissionExplicit:true};
 expect(autoHostDeclined(unasked,'owner','darwin')).toBe(false);
 expect(autoHostDeclined(unasked,'owner','linux')).toBe(true);
 expect(autoHostDeclined({...unasked,hostComputerConsent:'allowed'},'owner','linux')).toBe(false);
 expect(autoHostDeclined({...unasked,computer:'local'},'owner','linux')).toBe(false);
});
