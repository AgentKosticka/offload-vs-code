'use strict';

const { window, QuickPickItemKind } = require('vscode');
const { splitArgs } = require('./cli');

async function chooseInputs(item) {
  const args = [];
  const keys = Object.keys(item.inputs);
  const selected = await window.showQuickPick(keys, {
    title: `Offload: ${item.label}`,
    placeHolder: 'Select inputs to override for this run',
    canPickMany: true
  });
  if (!selected) return;

  for (const key of selected) {
    const input = item.inputs[key];
    const title = `Offload: ${item.label} · ${key}`;
    const choices = input.choices || (input.type === 'boolean' ? ['true', 'false'] : undefined);
    const value = choices
      ? await window.showQuickPick(choices, { title, placeHolder: `Choose ${key}` })
      : await window.showInputBox({ title, value: input.default, prompt: `Enter ${key} (${input.type})` });
    if (value === undefined) return;
    args.push('--input', `${key}=${value}`);
  }
  return args;
}

async function chooseAction(items, mode, action) {
  const matches = items.filter(item => (!action || item.action === action) &&
    (mode !== 'inputs' || Object.keys(item.inputs).length));
  if (!matches.length) {
    window.showInformationMessage('No matching Offload action. Check the project root and installed Offload extensions.');
    return;
  }
  const titles = { run: 'Run Action', plan: 'Plan Action', inputs: 'Run Action with Inputs' };
  const item = (action && matches.length === 1) ? matches[0] : await window.showQuickPick(matches, {
    title: `Offload: ${titles[mode]}`, placeHolder: 'Choose a project action', matchOnDescription: true
  });
  if (!item) return;
  const inputs = mode === 'inputs' ? await chooseInputs(item) : [];
  if (!inputs) return;
  return { ...item, args: [...(mode === 'plan' ? ['plan'] : []), ...item.args, ...inputs] };
}

async function customArgs() {
  const line = await window.showInputBox({
    title: 'Offload: Custom Command',
    prompt: 'Enter the arguments after offload. Quotes group words into a single argument.',
    placeHolder: '--image node:24 -- npm test',
    validateInput(value) {
      try { splitArgs(value); } catch (error) { return error.message; }
    }
  });
  if (line !== undefined) return splitArgs(line);
}

async function chooseCommand(data) {
  const commands = data.commands.map(command => ({
    ...command, label: command.args.join(' '), detail: command.usage
  }));
  const item = await window.showQuickPick([
    { label: 'Custom Command…', description: 'Any CLI arguments, options or raw worker command' },
    { label: 'jobs --watch', args: ['jobs', '--watch'], description: 'Monitor jobs and follow logs' },
    { label: '--help', args: ['--help'], description: 'Show CLI options' },
    { label: 'CLI commands', kind: QuickPickItemKind.Separator },
    ...commands
  ], { title: 'Offload: More Commands', placeHolder: 'Search CLI commands', matchOnDescription: true });
  if (!item) return;
  if (!item.args) return customArgs();

  const args = [...item.args];
  for (const param of item.required || []) {
    const choices = param.includes('|') ? param.split('|') :
      (args[0] === 'extension' && param === 'NAME' && data.installed.length ? data.installed : undefined);
    const title = `offload ${item.usage}`;
    const value = choices
      ? await window.showQuickPick(choices, { title, placeHolder: param })
      : await window.showInputBox({
        title, placeHolder: param,
        validateInput: input => input.trim() && !input.trim().startsWith('-') ? undefined : `Enter ${param}`
      });
    if (value === undefined) return;
    args.push(value.trim());
  }
  if (['cache prune', 'workspace remove', 'extension publish', 'extension remove', 'server remove'].includes(item.label)) {
    const answer = await window.showWarningMessage(`Run offload ${args.join(' ')}?`, { modal: true }, 'Run');
    if (answer !== 'Run') return;
  }
  return args;
}

module.exports = { chooseAction, chooseCommand };
