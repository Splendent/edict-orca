import { pathToFileURL } from 'node:url';

export function fakeOrcaEnv(file) {
  // Windows cannot execute a shebang script. Preload the fixture only in the fake Orca child.
  const env = { ORCA_CLI_COMMAND: file };
  if (process.platform === 'win32') {
    const bootstrap = `import path from 'node:path';
      if (['agent','terminal','worktree','orchestration','status'].includes(path.basename(process.argv[1] || ''))) {
        process.argv[1] = path.basename(process.argv[1]);
        process.argv.splice(1,0,'fake-orca');
        await import(${JSON.stringify(pathToFileURL(file).href)});
        process.exit(process.exitCode || 0);
      }`;
    env.ORCA_CLI_COMMAND = process.execPath;
    env.NODE_OPTIONS = '--import=data:text/javascript;base64,' + Buffer.from(bootstrap).toString('base64');
  }
  return env;
}
