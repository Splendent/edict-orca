import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Codex shows a blocking "Update available" menu at launch unless check_for_update_on_startup is false
// (https://developers.openai.com/codex/config-reference). Orca's worker-start passes no agent flags, so the
// user-level config is the only place to turn it off for Edict workers.
const KEY = 'check_for_update_on_startup';

export function codexConfigFile(env = process.env) {
  return path.join(env.CODEX_HOME || path.join(os.homedir(), '.codex'), 'config.toml');
}

// Sets the top-level key to false, keeping every other line. Returns what changed so callers can report it.
export function quietCodexStartup(file = codexConfigFile()) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const lines = text.split(/\r?\n/), eol = text.includes('\r\n') ? '\r\n' : '\n';
  const firstTable = lines.findIndex(line => /^\s*\[/.test(line));
  const top = firstTable < 0 ? lines.length : firstTable;
  const index = lines.slice(0, top).findIndex(line => new RegExp(`^\\s*${KEY}\\s*=`).test(line));
  if (index >= 0 && /=\s*false\s*(#.*)?$/.test(lines[index])) return { file, changed: false };
  const setting = `${KEY} = false # set by Edict: the launch update menu blocks unattended workers`;
  if (index >= 0) lines[index] = setting;
  else lines.splice(0, 0, setting);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, lines.join(eol));
  return { file, changed: true, previous: index >= 0 ? 'true' : 'unset' };
}
