// Stands in for the `vscode` module when the extension is bundled for the panel check.
const noop = () => {}
module.exports = {
  workspace: { getConfiguration: () => ({ get: (_k, d) => d }), fs: {}, onDidChangeConfiguration: noop, onDidSaveTextDocument: noop, openTextDocument: noop },
  window: { activeTextEditor: undefined, createWebviewPanel: noop, showErrorMessage: noop, showInformationMessage: noop, showWarningMessage: noop },
  commands: { executeCommand: noop, registerCommand: noop },
  env: { openExternal: noop },
  Uri: { file: (p) => ({ fsPath: p }), parse: (p) => ({ fsPath: p }) },
  ViewColumn: { One: 1, Beside: -2 },
  TextEditorRevealType: { InCenter: 2 },
}
