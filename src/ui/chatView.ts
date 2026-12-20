import * as vscode from "vscode";
import { randomBytes } from "node:crypto";
import { CSS } from "./styles";
import type { ExtToWebview, WebviewToExt } from "./protocol";

/** Hosts the chat editor tab. After "ready", ProjectChats sends a fresh state. */
export class ChatViewProvider {
  static readonly viewType = "multiModelChat.chat";

  private view?: vscode.WebviewPanel;
  private ready = false;
  private handler: (msg: WebviewToExt) => void = () => {};
  private visibilityHandler: (visible: boolean) => void = () => {};

  constructor(private readonly extensionUri: vscode.Uri) {}

  onMessage(handler: (msg: WebviewToExt) => void): void {
    this.handler = handler;
  }

  /** Called when the view is shown or hidden (also when it is closed). */
  onVisibility(handler: (visible: boolean) => void): void {
    this.visibilityHandler = handler;
  }

  post(msg: ExtToWebview): void {
    if (this.view && this.ready) void this.view.webview.postMessage(msg);
  }

  dispose(): void {
    this.view?.dispose();
  }

  open(): void {
    if (this.view) {
      this.view.reveal(this.view.viewColumn);
      return;
    }
    const view = vscode.window.createWebviewPanel(
      "duo.chats", "Duo Chat", vscode.ViewColumn.Active,
      { retainContextWhenHidden: true },
    );
    this.view = view;
    this.ready = false;
    const distUri = vscode.Uri.joinPath(this.extensionUri, "dist");
    view.webview.options = { enableScripts: true, localResourceRoots: [distUri] };
    view.webview.html = this.html(view.webview, vscode.Uri.joinPath(distUri, "webview.js"));
    view.webview.onDidReceiveMessage((msg: WebviewToExt) => {
      if (msg.type === "ready") this.ready = true;
      this.handler(msg);
    });
    view.onDidChangeViewState(() => this.visibilityHandler(view.visible));
    view.onDidDispose(() => {
      this.view = undefined;
      this.ready = false;
      this.visibilityHandler(false);
    });
    this.visibilityHandler(view.visible);
  }

  private html(webview: vscode.Webview, script: vscode.Uri): string {
    const nonce = randomBytes(16).toString("base64");
    const csp = `default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';`;
    return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<style nonce="${nonce}">${CSS}</style></head>
<body><div id="app"></div>
<script nonce="${nonce}" src="${webview.asWebviewUri(script)}"></script></body></html>`;
  }
}
