// Read-only documents: inspect results, the raw system overview JSON and dev container logs are shown as virtual documents

import * as vscode from 'vscode';

/**
 * Not apple-container: that scheme is the container file system (src/ui/containerFileSystem.ts), and a file system
 * provider takes precedence over a content provider of the same scheme
 */
export const DOCUMENT_SCHEME = 'apple-container-doc';

type Loader = () => Promise<string>;

export class ReadonlyDocumentProvider
  implements vscode.TextDocumentContentProvider, vscode.Disposable
{
  private readonly loaders = new Map<string, Loader>();
  private readonly emitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.emitter.event;

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const loader = this.loaders.get(uri.toString());
    return loader ? loader() : '';
  }

  /** Opens (or refreshes an already open) document; reopening the same path reloads its content */
  async open(path: string, loader: Loader, language = 'json'): Promise<void> {
    const uri = vscode.Uri.from({scheme: DOCUMENT_SCHEME, path});
    this.loaders.set(uri.toString(), loader);
    this.emitter.fire(uri);
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.languages.setTextDocumentLanguage(doc, language);
    await vscode.window.showTextDocument(doc, {preview: true});
  }

  dispose(): void {
    this.emitter.dispose();
  }
}

/** Saves `uri` if it is open with unsaved changes: the CLI reads files from disk */
export async function saveIfOpen(uri: vscode.Uri): Promise<void> {
  const open = vscode.workspace.textDocuments.find(
    doc => doc.isDirty && doc.uri.toString() === uri.toString(),
  );
  await open?.save();
}
