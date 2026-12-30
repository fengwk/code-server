const fs = require("node:fs")
const path = require("node:path")
const vscode = require("vscode")

exports.activate = (context) => {
  const root = path.dirname(vscode.workspace.workspaceFile.fsPath)
  const next = path.join(root, "next")
  const report = (file, data) => fs.appendFileSync(path.join(root, file), `${JSON.stringify(data)}\n`)
  const folders = () => (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath)
  report("activations.jsonl", {
    pid: process.pid,
    folders: folders(),
    storage: context.storageUri.fsPath,
    viewId: process.env.KK_STUDIO_IDE_VIEW_ID,
    epoch: process.env.KK_STUDIO_IDE_BINDING_EPOCH,
  })
  context.subscriptions.push(
    vscode.commands.registerCommand("managedDirectory.replace", () => {
      const subscription = vscode.workspace.onDidChangeWorkspaceFolders(({ added }) => {
        if (added.some((folder) => folder.uri.fsPath === next) && folders().length === 1 && folders()[0] === next) {
          subscription.dispose()
          const config = JSON.parse(fs.readFileSync(vscode.workspace.workspaceFile.fsPath, "utf8"))
          const persisted = config.folders.length === 1 && path.resolve(root, config.folders[0].path) === next
          report("directory-change.jsonl", { observed: next, persisted })
          void vscode.commands.executeCommand("workbench.action.reloadWindow")
        }
      })
      context.subscriptions.push(subscription)
      report("directory-change.jsonl", {
        accepted: vscode.workspace.updateWorkspaceFolders(0, folders().length, { uri: vscode.Uri.file(next) }),
      })
    }),
  )
}
