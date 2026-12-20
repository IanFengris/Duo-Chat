import * as vscode from "vscode";
import { ProjectChats } from "./chat/projectChats";
import { ClaudeProvider } from "./providers/claude";
import { CodexProvider } from "./providers/codex";
import type { WebviewToExt } from "./ui/protocol";
import { ChatViewProvider } from "./ui/chatView";

export function activate(ctx: vscode.ExtensionContext): void {
  const cwd = vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd();
  const view = new ChatViewProvider(ctx.extensionUri);
  const chats = new ProjectChats(view, { claude: new ClaudeProvider(), codex: new CodexProvider() }, cwd, ctx.storageUri?.fsPath);

  const handle = (message: WebviewToExt): void => {
    try {
      const fail = (e: unknown) => void vscode.window.showErrorMessage(`Duo Chat: ${e}`);
      if (message.type === "deleteChat") return void confirmDelete(message.id).catch(fail);
      if (message.type === "openFile") return void openFile(message.path, message.line).catch(fail);
      chats.handle(message);
    } catch (e) {
      void vscode.window.showErrorMessage(`Duo Chat: ${e}`);
      if (message.type !== "ready") chats.handle({ type: "ready" });
    }
  };

  async function confirmDelete(id: string): Promise<void> {
    const title = chats.chatTitle(id);
    if (title === undefined) return;
    const choice = await vscode.window.showWarningMessage(
      `Delete chat "${title}"?`, { modal: true, detail: "Its history is removed permanently. Running answers are stopped." }, "Delete",
    );
    if (choice === "Delete") chats.handle({ type: "deleteChat", id });
  }

  async function openFile(p: string, line?: number): Promise<void> {
    const file = chats.resolveFile(p);
    if (!file) return void vscode.window.showWarningMessage(`Duo Chat: file not found: ${p}`);
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    const pos = line && line > 0 ? new vscode.Position(Math.min(line - 1, doc.lineCount - 1), 0) : undefined;
    await vscode.window.showTextDocument(doc, {
      preview: true, viewColumn: vscode.ViewColumn.Active,
      ...(pos && { selection: new vscode.Range(pos, pos) }),
    });
  }

  view.onMessage(handle);
  view.onVisibility((visible) => chats.setVisible(visible));

  ctx.subscriptions.push(
    view,
    vscode.window.registerTreeDataProvider<never>(ChatViewProvider.viewType, {
      getChildren: () => [],
      getTreeItem: item => item,
    }),
    vscode.commands.registerCommand("duo.openChats", () => view.open()),
    vscode.commands.registerCommand("duo.stop", () => chats.stopActive()),
    vscode.commands.registerCommand("duo.clear", () => handle({ type: "newChat" })),
    vscode.commands.registerCommand("duo.refreshLimits", () => handle({ type: "refreshLimits" })),
    chats,
  );
}

export function deactivate(): void {}
