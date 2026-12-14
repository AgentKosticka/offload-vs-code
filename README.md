# Offload for VS Code

Press **Ctrl+P**, type **`>Offload`**, and choose **Build**, **Test**, or **Clean**. The matching Offload command runs from the project root in VS Code's integrated terminal. No task configuration is required.

## Installation

Download the VSIX from the [latest release](https://github.com/AgentKosticka/offload-vs-code/releases/latest). In VS Code, run **Extensions: Install from VSIX…** from the Command Palette and select the downloaded file.

## Setup

1. Install the [Offload CLI](https://github.com/AgentKosticka/Offload) on the Linux machine where the workspace is open. Use a build with `offload --discover` for project detection.
2. Configure a server with `offload setup` and install a project extension, for example `offload extension install cmake`. **Offload: Install Extension…** opens the CLI's installer when no actions match.
3. Open and trust the project folder. Save changes before running. In multi-root workspaces, Offload uses the active file's folder or asks which folder to use.

VS Code looks for `offload` on PATH and in `~/.local/bin`. To select a different binary, set **Offload: Executable Path** in user settings. Older CLI builds can still launch Build, Test and Clean when an extension is installed.

## Project actions

The palette shows **Build**, **Test**, **Clean** and **Run** when the project supports them. The CLI handles detection, project permissions, SSH, output and artifacts.

- **Run Action…** lists every matching action, including custom actions. If two extensions provide the same action, choose the extension by name.
- **Plan Action…** previews what Offload would run and sync.
- **Run Action with Inputs…** lets you override extension inputs for one run.
- **More Commands…** lists the CLI's built-in commands. Choose **Custom Command…** for extra flags or a raw worker command like `--image node:24 -- npm test`. Quotes group arguments. The extension passes them directly to the CLI without a shell.

VS Code requires fixed Command Palette titles. All discovered actions also appear as named Offload tasks under **Tasks: Run Task**. For a one-step keyboard shortcut to any custom action, bind `offload.runAction` with its exact name as the argument in `keybindings.json`.

```json
{ "key": "ctrl+alt+v", "command": "offload.runAction", "args": "verify-all" }
```

Discovery is local and read-only. Running an action can upload your saved project files. Use **Plan Action…** to review a project first. Offload prompts for any required approvals in the terminal.

## Development

Open this folder in VS Code and press **F5** to launch an Extension Development Host. The extension has no runtime dependencies or compilation step. Use `npm test` to run the tests and `npm run package` with Node.js 22+ to build the VSIX. Install it with **Extensions: Install from VSIX…**.
