// A fake "this computer" driver descriptor for harness fixtures, written the
// way the real app publishes it on each platform, so the harness's own
// readCuaConnection (server/local-computer.ts) mounts it through the real
// path rather than a test-only one.
//
//   darwin: the legacy descriptor (mode/status/socketPath/mcpCommand/mcpArgs/
//           mcpEnv), as Electron's macOS cua-driver connection writes it.
//   linux:  the supervised descriptor Electron's electron/cua-linux.cjs
//           publishes, passing the full runtime validation: a private
//           descriptor, an executable driver with its recorded file identity,
//           a live private daemon socket and live owner/daemon processes. That
//           descriptor's MCP env is an exact key set, so the fixture's own
//           variables are baked into the driver script instead.
//   win32:  the supervised descriptor electron publishes there, passing the real
//           decoder and the real hash check before every driver start. The
//           stand-in is a script at the driver's own path (started by
//           windows-script-programs.mjs); the only thing the fixture tells the
//           server is where the resources folder is and the stand-in's hash.
//
// The returned source runs inside the harness child's instrumentation, before
// server/index.ts loads. It needs `fs`, `path` and `dataDir` (the realpath of
// the fixture's throwaway data dir) in scope, and top-level await. Everything
// it writes stays under that data dir.
export function fakeHostDescriptorSource({ driverSource, driverEnv, windows = false, previousWindows = false, packagedWindows = false }: {
  /** Exercise the Windows descriptor and broker with a script on a POSIX host. */
  windows?: boolean;
  previousWindows?: boolean;
  packagedWindows?: boolean;
  /** ESM source of the fake MCP driver; it reads its settings from process.env. */
  driverSource: string;
  /** Settings the driver reads. Values may be JS expressions over `dataDir`/`path`. */
  driverEnv: Record<string, string>;
}): string {
  const envObject = `{ ${Object.entries(driverEnv).map(([key, expression]) => `${JSON.stringify(key)}: ${expression}`).join(", ")} }`;
  return `
{
  const net = await import('node:net');
  const { randomUUID } = await import('node:crypto');
  const driverEnv = ${envObject};
  const driverSource = ${JSON.stringify(driverSource)};
  if (!${windows} && process.platform === 'linux') {
    const driverDir = path.join(dataDir, 'fake-cua-driver');
    // The fixture re-runs this on every restart, so it must find its own
    // earlier files and replace them, as Electron republishes on relaunch.
    fs.mkdirSync(driverDir, { recursive: true, mode: 0o700 });
    const driver = path.join(driverDir, 'fake-host-driver.mjs');
    fs.writeFileSync(driver, '#!' + process.execPath + String.fromCharCode(10)
      + 'Object.assign(process.env, ' + JSON.stringify(driverEnv) + ');' + String.fromCharCode(10) + driverSource);
    fs.chmodSync(driver, 0o755);
    const socketDir = path.join(dataDir, 'cua');
    fs.mkdirSync(socketDir, { recursive: true, mode: 0o700 });
    fs.chmodSync(socketDir, 0o700);
    const socketPath = path.join(socketDir, 'd.sock');
    // The previous process's socket file outlives it.
    fs.rmSync(socketPath, { force: true });
    const daemon = net.createServer(socket => socket.destroy());
    await new Promise((resolve, reject) => { daemon.once('error', reject); daemon.listen(socketPath, resolve); });
    daemon.unref();
    fs.chmodSync(socketPath, 0o600);
    const stat = fs.statSync(driver, { bigint: true });
    const fileIdentity = Object.fromEntries(['dev', 'ino', 'uid', 'gid', 'mode', 'size', 'mtimeNs', 'ctimeNs'].map(key => [key, String(stat[key])]));
    fs.writeFileSync(path.join(dataDir, 'cua-connection.json'), JSON.stringify({
      schemaVersion: 1, mode: 'linux-x11-supervised', platform: 'linux', session: 'x11', enabled: true, status: 'ready',
      ownerPid: process.pid, generation: randomUUID().replace(/-/g, "").slice(0, 12),
      driver: { path: driver, version: '0.84.1', source: 'path', manifestSchema: '1', fileIdentity },
      daemon: { socketPath, pid: process.pid, contractVersion: '0.9.0', toolsListSchemaVersion: '1', capabilityVersion: '1', mcpProtocolVersion: '2025-06-18' },
      mcp: { command: driver, args: ['mcp', '--embedded', '--socket', socketPath], env: { CUA_DRIVER_EMBEDDED: '1', CUA_DRIVER_HOST_BUNDLE_ID: 'com.murage.app', CUA_DRIVER_RS_UPDATE_CHECK: 'false', CUA_DRIVER_RS_TELEMETRY_ENABLED: 'false' } },
      toolNames: ['click', 'get_window_state', 'list_apps', 'type_text'], doctorWarnings: [],
    }), { mode: 0o600 });
  } else if (${windows} || process.platform === 'win32') {
    const { createHash } = await import('node:crypto');
    const { registerHooks } = await import('node:module');
    const { pathToFileURL } = await import('node:url');
    const resources = path.join(dataDir, 'fake-cua-resources');
    const driver = path.join(resources, '${previousWindows ? "cua-previous-win32-x64" : "cua-win32-x64"}', 'cua-driver.exe');
    fs.mkdirSync(path.dirname(driver), { recursive: true });
    const script = path.join(resources, 'fake-host-driver.mjs');
    fs.writeFileSync(script, 'Object.assign(process.env, ' + JSON.stringify(driverEnv) + ');' + String.fromCharCode(10) + driverSource);
    const bytes = '#!' + process.execPath + String.fromCharCode(10) + 'import(' + JSON.stringify(pathToFileURL(script).href) + ');' + String.fromCharCode(10);
    fs.writeFileSync(driver, bytes, { mode: 0o755 });
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (${packagedWindows}) {
      fs.mkdirSync(path.join(resources, 'app.asar'));
      fs.writeFileSync(path.join(resources, 'app.asar', 'package.json'), JSON.stringify({ murageCuaDriverSha256: sha256 }));
    }
    registerHooks({ load(url, context, nextLoad) {
      const name = url.split('?')[0];
      const edits = name.endsWith('/shared/cua-driver-windows-pins.mjs') ? [${packagedWindows} ? /(driver: )[^;,]+/ : /(WINDOWS_DRIVER_SHA256 = |driver: )[^;,]+/g, '$1' + JSON.stringify(sha256)]
        : name.endsWith('/server/local-computer.ts') ? ['resourcesPath = process.env.MURAGE_RESOURCES_PATH,', 'resourcesPath = ' + JSON.stringify(resources) + ',']
        : undefined;
      if (!edits) return nextLoad(url, context);
      const source = fs.readFileSync(new URL(name), 'utf8');
      let patched = source.replace(edits[0], edits[1]);
      if (${packagedWindows} && name.endsWith('/shared/cua-driver-windows-pins.mjs')) {
        patched = patched.replaceAll('process.resourcesPath', JSON.stringify(resources));
      }
      if (${windows} && name.endsWith('/server/local-computer.ts')) {
        patched = patched.replace('platform = process.platform,', "platform = 'win32',").replaceAll('winPath.join(', 'join(');
      }
      if (patched === source) throw new Error('Fake screen driver anchor changed: ' + name);
      return { format: name.endsWith('.ts') ? 'module-typescript' : 'module', shortCircuit: true, source: patched };
    } });
    const { WINDOWS_DRIVER_VERSION, WINDOWS_DRIVER_CONTRACT_VERSION, WINDOWS_PREVIOUS } = await import(pathToFileURL(path.join(process.cwd(), 'shared', 'cua-driver-windows-pins.mjs')).href);
    const stat = fs.statSync(driver, { bigint: true });
    const pipe = ${JSON.stringify("\\\\.\\pipe\\murage-cua-")} + process.pid + '-' + randomUUID().replace(/-/g, '').slice(0, 12);
    fs.writeFileSync(path.join(dataDir, 'cua-connection.json'), JSON.stringify({
      schemaVersion: 1, mode: 'windows-supervised', platform: 'win32', status: 'ready', generation: randomUUID().replace(/-/g, '').slice(0, 12),
      driver: { path: driver, version: ${previousWindows} ? WINDOWS_PREVIOUS.version : WINDOWS_DRIVER_VERSION, source: 'bundled', sha256, fileIdentity: Object.fromEntries(['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].map(key => [key, String(stat[key])])) },
      daemon: { pipe, pid: process.pid, contractVersion: ${previousWindows} ? WINDOWS_PREVIOUS.contractVersion : WINDOWS_DRIVER_CONTRACT_VERSION, toolsListSchemaVersion: '1', capabilityVersion: '1', mcpProtocolVersion: '2025-06-18' },
      mcp: { command: driver, args: ['mcp', '--embedded', '--socket', pipe], env: { CUA_DRIVER_EMBEDDED: '1', CUA_DRIVER_HOST_BUNDLE_ID: 'com.murage.app', CUA_DRIVER_RS_TELEMETRY_ENABLED: 'false', CUA_DRIVER_RS_UPDATE_CHECK: 'false', DO_NOT_TRACK: '1' } },
    }));
  } else {
    // A ready descriptor names the driver itself and its MCP subcommand, so the
    // fake driver is an executable script rather than an argument to node.
    const driver = path.join(dataDir, 'fake-host-driver.mjs');
    fs.writeFileSync(driver, '#!' + process.execPath + String.fromCharCode(10) + driverSource);
    fs.chmodSync(driver, 0o755);
    fs.writeFileSync(path.join(dataDir, 'cua-connection.json'), JSON.stringify({ mode: 'embedded', status: 'ready', generation: randomUUID().replace(/-/g, '').slice(0, 12), socketPath: path.join(dataDir, 'cua.sock'), mcpCommand: driver, mcpArgs: ['mcp'], mcpEnv: { ...driverEnv, CUA_DRIVER_RS_TELEMETRY_ENABLED: '0', CUA_DRIVER_RS_UPDATE_CHECK: 'false' } }));
  }
}
`;
}
