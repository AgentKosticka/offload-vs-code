'use strict';

const { execFile } = require('node:child_process');
const { promises: fs, constants } = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const exec = require('node:util').promisify(execFile);

async function findCLI(configured) {
  const name = configured.trim() || 'offload';
  const file = name.startsWith('~/') ? path.join(os.homedir(), name.slice(2)) : name;
  const dirs = (process.env.PATH || '').split(path.delimiter).filter(dir => path.isAbsolute(dir));
  if (file === 'offload') dirs.push(path.join(os.homedir(), '.local', 'bin'));

  for (const candidate of path.isAbsolute(file) ? [file] : dirs.map(dir => path.join(dir, file))) {
    try {
      await fs.access(candidate, constants.X_OK);
      if ((await fs.stat(candidate)).isFile()) return candidate;
    } catch {
      // Continue searching PATH.
    }
  }
  throw new Error('Cannot find the Offload CLI. Install it or set offload.executablePath.');
}

async function discover(executable, cwd) {
  // A flag is safe to probe on older clients, where an unknown verb could submit a job.
  const options = { cwd, timeout: 10000, maxBuffer: 2 * 1024 * 1024 };
  const flags = ['--json', '--non-interactive'];
  let stdout;
  try {
    ({ stdout } = await exec(executable, [...flags, '--discover'], options));
  } catch (error) {
    if (error.code !== 2 || !error.stderr?.includes('flag provided but not defined: -discover')) {
      throw new Error(error.stderr?.split('\n')[0] || error.message);
    }
    const result = await exec(executable, [...flags, 'extension', 'list'], options);
    const installed = JSON.parse(result.stdout) || [];
    return {
      installed, commands: [],
      extensions: installed.length ? [{ name: '', actions: ['build', 'test', 'clean'] }] : [],
      warnings: ['Update the Offload CLI to discover project actions and built-in commands.']
    };
  }
  const data = JSON.parse(stdout);
  if (data.version !== 1 || !Array.isArray(data.commands) || !Array.isArray(data.extensions)) {
    throw new Error('Unsupported Offload discovery response. Check the CLI version.');
  }
  return data;
}

function actionsFor(data) {
  const items = data.extensions.flatMap(ext => ext.actions.map(action => ({
    action,
    extension: ext.name,
    inputs: ext.inputs || {},
    label: action[0].toUpperCase() + action.slice(1),
    description: ext.name ? `${ext.name}  ·  ${action}` : action
  })));
  const seen = new Set();
  const ambiguous = new Set();
  for (const { action } of items) {
    if (seen.has(action)) ambiguous.add(action);
    seen.add(action);
  }
  for (const item of items) {
    item.args = [item.action];
    if (ambiguous.has(item.action)) {
      item.args.push('--extension', item.extension);
      item.label += ` (${item.extension})`;
    }
  }
  return items.sort((a, b) => a.label.localeCompare(b.label));
}

// Only used for the optional custom command. No shell expansion or evaluation.
function splitArgs(line) {
  const args = [];
  let arg = '', quote = '', started = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '\\' && quote !== "'") {
      if (++i === line.length) throw new Error('Complete the trailing escape.');
      if (quote && !['"', '\\'].includes(line[i])) arg += '\\';
      arg += line[i];
    } else if (ch === quote) {
      quote = '';
    } else if (!quote && (ch === '"' || ch === "'")) {
      quote = ch;
    } else if (!quote && /\s/.test(ch)) {
      if (started) args.push(arg);
      arg = '';
      started = false;
      continue;
    } else {
      arg += ch;
    }
    started = true;
  }
  if (quote) throw new Error('Close the quoted argument.');
  if (started) args.push(arg);
  if (args[0] === 'offload') args.shift();
  if (!args[0]) throw new Error('Enter an Offload command.');
  return args;
}

const localCommands = new Set([
  'permissions', 'setup', 'server', 'config', 'extension', 'init', 'version',
  'doctor', 'jobs', 'cancel', 'fetch', 'cache', 'workspace', 'plan'
]);

const valueFlags = new Set([
  '--server', '--image', '--extension', '--output-dir', '--cpus',
  '--memory', '--timeout', '--output', '--input', '--name'
]);

function supportsPTY(data) {
  return Array.isArray(data?.capabilities) && data.capabilities.includes('pty');
}

function isStreamingCommand(args) {
  if (!Array.isArray(args) || !args.length) return false;
  let hasRaw = false;
  let firstPositional = null;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      hasRaw = true;
      break;
    }
    if (arg === '--help' || arg === '-h' || arg === '--detach' || arg === '--json' ||
        arg === '--quiet' || arg === '--local' || arg === '--ui' || arg.startsWith('--ui=')) {
      return false;
    }
    if (arg.startsWith('-')) {
      const flagName = arg.split('=')[0];
      if (!arg.includes('=') && valueFlags.has(flagName)) i++;
      continue;
    }
    if (firstPositional === null) firstPositional = arg;
  }
  if (hasRaw) return true;
  if (!firstPositional) return false;
  return firstPositional === 'logs' || !localCommands.has(firstPositional);
}

async function managePermissions(window, executable, cwd, execute = exec) {
  async function run(...args) {
    try {
      const { stdout } = await execute(executable,
        ['--json', '--non-interactive', 'permissions', ...args], { cwd });
      return JSON.parse(stdout);
    } catch (error) {
      throw new Error(error.stderr?.trim() || error.message);
    }
  }
  const grants = await run('list');
  if (!grants.length) {
    return window.showInformationMessage(`No saved Offload approvals for ${cwd}.`);
  }
  const items = grants.map(({ name, detail }) => ({
    label: name, detail, args: ['revoke', name]
  }));
  items.push({ label: 'Reset all project approvals', detail: cwd, args: ['reset'] });
  const selected = await window.showQuickPick(items, {
    title: 'Offload: Manage Permissions', placeHolder: `Choose an approval to revoke in ${cwd}`,
    matchOnDetail: true
  });
  if (!selected) return;
  const reset = selected.args[0] === 'reset';
  const action = reset ? 'Reset All' : 'Revoke';
  const summary = reset ? grants.map(g => g.name + ' — ' + g.detail).join('\n') : selected.detail;
  const answer = await window.showWarningMessage(
    reset ? 'Reset all Offload approvals for this project?' : `Revoke ${selected.label}?`,
    { modal: true, detail: `${cwd}\n\n${summary}\n\nOffload will undo managed setup edits where safe. Future builds will ask again. Installed extensions and caches will remain.` },
    action
  );
  if (answer !== action) return;
  const result = await run(...selected.args, '--yes');
  const message = `Revoked ${result.revoked} Offload approval(s) for ${cwd}.`;
  if (result.warnings.length) {
    return window.showWarningMessage(message, { modal: true, detail: result.warnings.join('\n') });
  }
  return window.showInformationMessage(message);
}

function backendArgs(location, data) {
  if (!location) return [];
  if (!location.startsWith('remote:') || !data.servers?.includes(location.slice(7))) {
    throw new Error('Saved worker unavailable. Run Offload: Select Worker.');
  }
  return ['--server', location.slice(7)];
}

module.exports = { backendArgs, managePermissions, findCLI, discover, actionsFor, splitArgs, supportsPTY, isStreamingCommand };
