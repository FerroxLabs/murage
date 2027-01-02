// Gated action producer owner: gnl-harness-r11. In-process fake consumer owner: gnl-harness-r11.
import {execFileSync} from 'node:child_process';
import {sealGatedHandle} from './gated-handle.mjs';
import {createGateDriver} from './fakes/gate-driver.mjs';
export const gateDriver = createGateDriver(sealGatedHandle({
  executeOrigin(command, cwd) {
    const shell = process.platform === 'win32' ? process.env.CLAUDE_CODE_GIT_BASH_PATH : '/bin/sh';
    if (!shell) throw new Error('The Windows origin fixture requires Git Bash');
    execFileSync(shell, ['-c', command], { cwd });
  },
}));
