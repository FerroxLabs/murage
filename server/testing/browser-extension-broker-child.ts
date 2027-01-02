import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { dataDirLeasePaths } from '../../electron/data-dir-lease.mjs';
import { startBrowserExtensionBroker } from '../browser-extension-broker.ts';

const [, , stateDir, gate, phase] = process.argv;
if (gate) {
  const { leasePath } = dataDirLeasePaths(stateDir);
  const unlink = fs.unlinkSync;
  const rename = fs.renameSync;
  let parked = false;
  let refused = false;
  function pause() {
    if (parked) return;
    parked = true;
    fs.writeFileSync(join(gate, 'entered'), '');
    const deadline = Date.now() + 30_000;
    const signal = new Int32Array(new SharedArrayBuffer(4));
    while (!fs.existsSync(join(gate, 'release'))) {
      if (Date.now() >= deadline) throw Error('fixture_gate_timeout');
      Atomics.wait(signal, 0, 0, 10);
    }
  }
  fs.unlinkSync = path => {
    unlink(path);
    if (path === leasePath) pause();
  };
  fs.renameSync = (from, to) => {
    if (to === leasePath && phase === 'before') pause();
    if (to === leasePath && phase === 'refused' && !refused) {
      refused = true;
      pause();
      throw Object.assign(Error('fixture_record_open'), { code: 'EPERM' });
    }
    rename(from, to);
    if (to === leasePath && phase === 'after') pause();
  };
  syncBuiltinESMExports();
}

try {
  const broker = await startBrowserExtensionBroker({stateDir,configAlias:'native-host.json'});
  process.send?.({ready:true});
  process.on('message', async message => {if(message==='close'){await broker.close();process.exit(0);}});
} catch(error) {
  const failure = error as NodeJS.ErrnoException;
  process.send?.({code: failure.code ?? (failure.message === 'browser_helper_repair_required' ? failure.message : 'START_FAILED')});
  process.exitCode=1;process.disconnect?.();
}
