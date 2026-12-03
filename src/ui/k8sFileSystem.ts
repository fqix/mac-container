// apple-container-k8s:/<cluster>/<resource>/<namespace or _>/<name>.yaml: a Kubernetes object as an editable YAML
// file, like Lens's Edit. Reading runs `kubectl get -o yaml` (without managedFields); saving runs `kubectl replace`,
// whose metadata.resourceVersion makes the API server refuse a save over a newer change.

import * as vscode from 'vscode';

import type {K8sAccess} from './kubectl';

export const K8S_FS_SCHEME = 'apple-container-k8s';

export interface K8sObjectRef {
  cluster: string;
  version?: string;
  resource: string;
  namespace?: string;
  name: string;
}

export function k8sObjectUri(ref: K8sObjectRef): vscode.Uri {
  return vscode.Uri.from({
    scheme: K8S_FS_SCHEME,
    path: `/${ref.cluster}/${ref.resource}/${ref.namespace ?? '_'}/${ref.name}.yaml`,
  });
}

function refOf(uri: vscode.Uri): K8sObjectRef {
  const parts = uri.path.split('/').filter(Boolean);
  if (parts.length !== 4 || !parts[3].endsWith('.yaml')) {
    throw vscode.FileSystemError.FileNotFound(uri);
  }
  const [cluster, resource, namespace, file] = parts;
  return {
    cluster,
    resource,
    namespace: namespace === '_' ? undefined : namespace,
    name: file.slice(0, -'.yaml'.length),
  };
}

export class K8sFileSystem
  implements vscode.FileSystemProvider, vscode.Disposable
{
  private readonly emitter = new vscode.EventEmitter<
    vscode.FileChangeEvent[]
  >();
  readonly onDidChangeFile = this.emitter.event;
  /** Last read or write time and size per file, so a save is followed by a reload with the new resourceVersion */
  private readonly stats = new Map<string, {mtime: number; size: number}>();
  /** Cluster versions by name, for a kubectl download that matches the cluster */
  private readonly versions = new Map<string, string | undefined>();

  constructor(
    private readonly k8s: K8sAccess,
    private readonly changed: () => void,
  ) {}

  dispose(): void {
    this.emitter.dispose();
  }

  /** Opens `ref` for editing */
  async open(ref: K8sObjectRef): Promise<void> {
    this.versions.set(ref.cluster, ref.version);
    const uri = k8sObjectUri(ref);
    // Reopening reads the object again instead of showing a stale copy
    this.stats.set(uri.toString(), {mtime: Date.now(), size: 0});
    this.emitter.fire([{type: vscode.FileChangeType.Changed, uri}]);
    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.languages.setTextDocumentLanguage(doc, 'yaml');
    await vscode.window.showTextDocument(doc, {preview: false});
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => {});
  }

  stat(uri: vscode.Uri): vscode.FileStat {
    refOf(uri);
    const known = this.stats.get(uri.toString());
    return {
      type: vscode.FileType.File,
      ctime: 0,
      mtime: known?.mtime ?? Date.now(),
      size: known?.size ?? 0,
    };
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    const ref = refOf(uri);
    const yaml = await this.k8s.run(
      ref.cluster,
      [
        'get',
        ref.resource,
        ref.name,
        ...(ref.namespace ? ['--namespace', ref.namespace] : []),
        '-o',
        'yaml',
      ],
      {interactive: true, version: this.versions.get(ref.cluster)},
    );
    const data = Buffer.from(yaml, 'utf8');
    const known = this.stats.get(uri.toString());
    this.stats.set(uri.toString(), {
      mtime: known?.mtime ?? Date.now(),
      size: data.length,
    });
    return data;
  }

  async writeFile(uri: vscode.Uri, content: Uint8Array): Promise<void> {
    const ref = refOf(uri);
    const manifest = Buffer.from(content).toString('utf8');
    try {
      await this.k8s.run(ref.cluster, ['replace', '-f', '-'], {
        interactive: true,
        version: this.versions.get(ref.cluster),
        input: manifest,
      });
    } catch (error) {
      // Shown by the editor as the reason the save failed; the edits stay in the editor
      throw vscode.FileSystemError.Unavailable(
        error instanceof Error ? error.message : String(error),
      );
    }
    const key = uri.toString();
    this.stats.set(key, {mtime: Date.now(), size: content.length});
    this.changed();
    // A later change makes the saved editor read the object again, with the resourceVersion of this save
    setTimeout(() => {
      this.stats.set(key, {
        mtime: Date.now() + 1,
        size: this.stats.get(key)?.size ?? 0,
      });
      this.emitter.fire([{type: vscode.FileChangeType.Changed, uri}]);
    }, 300);
  }

  readDirectory(): [string, vscode.FileType][] {
    return [];
  }

  createDirectory(uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(uri);
  }

  delete(uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(uri);
  }

  rename(uri: vscode.Uri): void {
    throw vscode.FileSystemError.NoPermissions(uri);
  }
}
