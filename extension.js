'use strict';

const vscode = require('vscode');
const { backendArgs, actionsFor, discover, findCLI, managePermissions, isStreamingCommand, supportsPTY } = require('./cli');
const { chooseAction, chooseCommand } = require('./picker');
const { createPseudoterminal } = require('./terminal');

let locations;
const locationKey = folder => 'backend.' + folder.uri.toString();
const shortcuts = ['build', 'test', 'clean', 'run'];

function folders() {
  const editor = vscode.window.activeTextEditor;
  const active = editor && vscode.workspace.getWorkspaceFolder(editor.document.uri);
  return active ? [active] : vscode.workspace.workspaceFolders || [];
}

function executable() {
  return findCLI(vscode.workspace.getConfiguration('offload').get('executablePath', 'offload'));
}

async function project(folder) {
  const cli = await executable();
  const data = await discover(cli, folder.uri.fsPath);
  const actions = actionsFor(data);
  const location = locations.get(locationKey(folder));
  for (const action of actions) action.args.push(...backendArgs(location, data));
  return { cli, folder, data, actions };
}

function taskFor({ cli, folder, data }, args, label, definition) {
  const execution = (supportsPTY(data) && isStreamingCommand(args))
    ? new vscode.CustomExecution(async () => {
      // VS Code can rerun a cached task after the folder worker changes.
      let currentArgs = args;
      if (definition.type === 'offload') {
        const current = await project(folder);
        const item = current.actions.find(a => a.action === definition.action && a.extension === definition.extension);
        if (!item) throw new Error('Offload action is no longer available.');
        currentArgs = item.args;
      }
      const writeEmitter = new vscode.EventEmitter();
      const closeEmitter = new vscode.EventEmitter();
      const pty = createPseudoterminal({
        cli,
        args: currentArgs,
        cwd: folder.uri.fsPath,
        label,
        write: text => writeEmitter.fire(text),
        close: code => {
          closeEmitter.fire(code);
          writeEmitter.dispose();
          closeEmitter.dispose();
        },
        onCompilerChoice: async (title, labels) => {
          const choice = await vscode.window.showQuickPick(
            labels.map((label, index) => ({ label, index })),
            { title: 'Choose a toolchain · Change later with --reselect-compiler', placeHolder: title, ignoreFocusOut: true }
          );
          return choice?.index;
        },
        onPrompt: async text => {
          const [title, ...details] = text.split('\n');
          const answer = await vscode.window.showWarningMessage(
            title, { modal: true, detail: details.join('\n').trim() }, 'Approve'
          );
          return answer === 'Approve';
        }
      });
      return {
        onDidWrite: writeEmitter.event,
        onDidClose: closeEmitter.event,
        open: dims => pty.open(dims),
        close: () => pty.close(),
        handleInput: input => pty.handleInput(input),
        setDimensions: dims => pty.setDimensions(dims)
      };
    })
    : new vscode.ProcessExecution(cli, args, { cwd: folder.uri.fsPath });

  const task = new vscode.Task(definition, folder, label, 'Offload', execution, []);
  task.presentationOptions = {
    reveal: vscode.TaskRevealKind.Always,
    panel: vscode.TaskPanelKind.Dedicated,
    close: false,
    focus: true
  };
  return task;
}

function actionTask(project, item, definition) {
  return taskFor(project, item.args, item.label, definition || {
    type: 'offload', action: item.action, extension: item.extension
  });
}

// Keep static palette entries in sync with the current project. A slower
// discovery for the previous editor must never override the new one.
let generation = 0;
async function refresh() {
  const current = ++generation;
  const lists = await Promise.all(folders().map(async folder => {
    try { return (await project(folder)).actions; } catch { return []; }
  }));
  if (current !== generation) return;
  const actions = lists.flat();
  const set = (key, value) => vscode.commands.executeCommand('setContext', 'offload.' + key, value);
  await Promise.all([
    ...shortcuts.map(name => set('action.' + name, actions.some(item => item.action === name))),
    set('hasActions', actions.length > 0),
    set('hasInputs', actions.some(item => Object.keys(item.inputs).length > 0))
  ]);
}

async function invoke(mode, action) {
  const roots = folders();
  if (!roots.length) {
    vscode.window.showErrorMessage('Open a project folder to run Offload.');
    return;
  }
  const folder = roots.length === 1 ? roots[0] :
    await vscode.window.showWorkspaceFolderPick({ placeHolder: 'Choose a project for Offload' });
  if (!folder) return;
  try {
    if (mode === 'backend') {
      const data = await discover(await executable(), folder.uri.fsPath);
      const choice = await vscode.window.showQuickPick([
        { label: 'Default worker', description: data.defaultServer, value: undefined },
        ...(data.servers || []).map(name => ({ label: name, description: 'Remote', value: 'remote:' + name }))
      ], { title: 'Remote worker for ' + folder.name, placeHolder: 'Applies to build, test and clean' });
      if (!choice) return;
      await locations.update(locationKey(folder), choice.value);
      return refresh();
    }
    if (mode === 'permissions') {
      await managePermissions(vscode.window, await executable(), folder.uri.fsPath);
      return refresh();
    }
    const p = await project(folder);
    if (p.data.warnings?.length && !action) vscode.window.showWarningMessage(p.data.warnings.join('\n'));
    let task;
    if (mode === 'commands' || mode === 'install') {
      const args = mode === 'install' ? ['extension', 'install'] : await chooseCommand(p.data);
      if (!args) return;
      task = taskFor(p, args, args[0], { type: 'offload-cli', command: args[0] });
    } else {
      const item = await chooseAction(p.actions, mode, action);
      if (!item) return;
      task = mode === 'run' ? actionTask(p, item) :
        taskFor(p, item.args, item.label, { type: 'offload-cli', command: mode, action: item.action });
    }
    await vscode.tasks.executeTask(task);
  } catch (error) {
    const choice = await vscode.window.showErrorMessage('Offload: ' + error.message, 'Set CLI Path');
    if (choice) await vscode.commands.executeCommand('workbench.action.openSettings', 'offload.executablePath');
  }
}

function activate(context) {
  locations = context.workspaceState;
  const add = (...items) => context.subscriptions.push(...items);
  const register = (id, handler) => add(vscode.commands.registerCommand('offload.' + id, handler));
  for (const action of shortcuts) register(action, () => invoke('run', action));
  register('runAction', name => invoke('run', typeof name === 'string' ? name : undefined));
  for (const mode of ['backend', 'plan', 'inputs', 'commands', 'install', 'permissions']) register(mode, () => invoke(mode));

  // Task names, unlike Command Palette titles, can be supplied at runtime.
  add(vscode.tasks.registerTaskProvider('offload', {
    async provideTasks() {
      const tasks = [];
      for (const folder of vscode.workspace.workspaceFolders || []) {
        try {
          const p = await project(folder);
          tasks.push(...p.actions.map(item => actionTask(p, item)));
        } catch { /* Missing CLI is reported on explicit command invocation. */ }
      }
      return tasks;
    },
    async resolveTask(task) {
      if (!task.scope?.uri) return;
      const p = await project(task.scope);
      const { action, extension } = task.definition;
      const item = p.actions.find(a => a.action === action && a.extension === extension);
      if (item) return actionTask(p, item, task.definition);
    }
  }));

  add(vscode.workspace.onDidChangeWorkspaceFolders(refresh),
    vscode.workspace.onDidChangeConfiguration(e => { if (e.affectsConfiguration('offload')) refresh(); }),
    vscode.window.onDidChangeWindowState(e => { if (e.focused) refresh(); }),
    vscode.window.onDidChangeActiveTextEditor(() => {
      if (vscode.workspace.workspaceFolders?.length > 1) refresh();
    }),
    vscode.tasks.onDidEndTaskProcess(({ execution }) => {
      if (execution.task.definition.type === 'offload-cli') refresh();
    }),
    vscode.workspace.onDidSaveTextDocument(doc => {
      if (doc.uri.path.endsWith('/offload.yaml')) refresh();
    }));
  return refresh();
}

module.exports = { activate };
