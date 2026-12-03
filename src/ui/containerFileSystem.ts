// apple-container://<container id>/<path>: the files of a running container as a FileSystemProvider, so the
// Containers view's Files section and the Explorer can open, edit and save them. Every operation is a sh script run
// with `container exec` as the container's own user (see services/containerFs.ts).

import * as path from 'path';

import * as vscode from 'vscode';

import {CliError, type ContainerCli} from '../services/cli';
import {
  DELETE_SCRIPT,
  fsErrorKind,
  type FsEntry,
  type FsEntryType,
  LIST_SCRIPT,
  MKDIR_SCRIPT,
  parseFsListing,
  parseFsStat,
  READ_SCRIPT,
  RENAME_SCRIPT,
  STAT_SCRIPT,
  WRITE_SCRIPT,
} from '../services/containerFs';
import {describeError} from '../utils/i18n';

export const CONTAINER_FS_SCHEME = 'apple-container';

/** Bursts of stat / readDirectory calls (Explorer, editor, the Files section) share one exec */
const CACHE_TTL_MS = 2_000;
const READ_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_TIMEOUT_MS = 30_000;
/** How long the container ids used to resolve a lowercased authority are reused */
const ID_CACHE_TTL_MS = 10_000;

export function containerFileUri(id: string, filePath: string): vscode.Uri {
  return vscode.Uri.from({
    scheme: CONTAINER_FS_SCHEME,
    authority: id,
    path: path.posix.normalize(filePath || '/'),
  });
}

function fileType(type: FsEntryType, symlink: boolean): vscode.FileType {
  const base =
    type === 'directory'
      ? vscode.FileType.Directory
      : type === 'file'
        ? vscode.FileType.File
        : vscode.FileType.Unknown;
  return symlink ? base | vscode.FileType.SymbolicLink : base;
}

export class ContainerFileSystem
  implements vscode.FileSystemProvider, vscode.Disposable
{
  private readonly emitter = new vscode.EventEmitter<
    vscode.FileChangeEvent[]
  >();
  readonly onDidChangeFile = this.emitter.event;
  private readonly cache = new Map<
    string,
    {at: number; value: Promise<unknown>}
  >();

  constructor(private readonly cli: ContainerCli) {}

  dispose(): void {
    this.emitter.dispose();
  }

  /** Nothing to watch: changes made in the container itself show on the next refresh */
  watch(): vscode.Disposable {
    return new vscode.Disposable(() => {});
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    const out = await this.cached(`stat:${uri}`, () =>
      this.sh(uri, STAT_SCRIPT, [uri.path]),
    );
    const stat = parseFsStat(out.toString());
    if (!stat) {
      throw vscode.FileSystemError.Unavailable(uri);
    }
    return {
      type: fileType(stat.type, stat.symlink),
      size: stat.size,
      ctime: stat.mtimeMs,
      mtime: stat.mtimeMs,
      permissions: stat.writable ? undefined : vscode.FilePermission.Readonly,
    };
  }

  async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
    return (await this.list(uri)).map(e => [
      e.name,
      fileType(e.type, e.symlink),
    ]);
  }

  /** readDirectory with the entries' types as the scripts report them, for the Files section */
  async list(uri: vscode.Uri): Promise<FsEntry[]> {
    const out = await this.cached(`list:${uri}`, () =>
      this.sh(uri, LIST_SCRIPT, [uri.path]),
    );
    return parseFsListing(out.toString());
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    return this.sh(uri, READ_SCRIPT, [uri.path], {timeoutMs: READ_TIMEOUT_MS});
  }

  async writeFile(
    uri: vscode.Uri,
    content: Uint8Array,
    options: {create: boolean; overwrite: boolean},
  ): Promise<void> {
    await this.sh(
      uri,
      WRITE_SCRIPT,
      [uri.path, options.create ? '1' : '0', options.overwrite ? '1' : '0'],
      {input: content, timeoutMs: READ_TIMEOUT_MS},
    );
    // Changed also covers a new file: the Explorer picks it up from its parent's event
    this.changed(uri, vscode.FileChangeType.Changed);
  }

  async createDirectory(uri: vscode.Uri): Promise<void> {
    await this.sh(uri, MKDIR_SCRIPT, [uri.path]);
    this.changed(uri, vscode.FileChangeType.Created);
  }

  async delete(uri: vscode.Uri, options: {recursive: boolean}): Promise<void> {
    await this.sh(uri, DELETE_SCRIPT, [
      uri.path,
      options.recursive ? '1' : '0',
    ]);
    this.changed(uri, vscode.FileChangeType.Deleted);
  }

  async rename(
    oldUri: vscode.Uri,
    newUri: vscode.Uri,
    options: {overwrite: boolean},
  ): Promise<void> {
    if ((await this.containerId(oldUri)) !== (await this.containerId(newUri))) {
      // VS Code only falls back to copy and delete between providers, so a move between containers is done here
      if (!options.overwrite && (await this.exists(newUri))) {
        throw vscode.FileSystemError.FileExists(newUri);
      }
      await this.copyAcross(oldUri, newUri);
      await this.delete(oldUri, {recursive: true});
      return;
    }
    await this.sh(oldUri, RENAME_SCRIPT, [
      oldUri.path,
      newUri.path,
      options.overwrite ? '1' : '0',
    ]);
    this.changed(oldUri, vscode.FileChangeType.Deleted);
    this.changed(newUri, vscode.FileChangeType.Created);
  }

  /** Forgets every listing, e.g. for an explicit refresh of the views */
  clearCache(): void {
    this.cache.clear();
  }

  private ids: {at: number; value: Promise<string[]>} | undefined;

  /**
   * The container of a URI. VS Code lowercases the authority when it turns a URI into a string (a restored workspace
   * folder or editor), but container names may have uppercase letters, so a lowercased authority is matched
   * against the containers case-insensitively.
   */
  private async containerId(uri: vscode.Uri): Promise<string> {
    const authority = uri.authority;
    if (authority !== authority.toLowerCase()) {
      return authority;
    }
    if (!this.ids || Date.now() - this.ids.at >= ID_CACHE_TTL_MS) {
      this.ids = {
        at: Date.now(),
        value: this.cli.listContainers().then(
          cs => cs.map(c => c.id),
          () => [],
        ),
      };
    }
    const ids = await this.ids.value;
    return (
      ids.find(id => id === authority) ??
      ids.find(id => id.toLowerCase() === authority) ??
      authority
    );
  }

  private async copyAcross(from: vscode.Uri, to: vscode.Uri): Promise<void> {
    if ((await this.stat(from)).type & vscode.FileType.Directory) {
      if (!(await this.exists(to))) {
        await this.createDirectory(to);
      }
      for (const [name] of await this.readDirectory(from)) {
        await this.copyAcross(
          from.with({path: path.posix.join(from.path, name)}),
          to.with({path: path.posix.join(to.path, name)}),
        );
      }
    } else {
      await this.writeFile(to, await this.readFile(from), {
        create: true,
        overwrite: true,
      });
    }
  }

  private async exists(uri: vscode.Uri): Promise<boolean> {
    try {
      await this.stat(uri);
      return true;
    } catch {
      return false;
    }
  }

  private changed(uri: vscode.Uri, type: vscode.FileChangeType): void {
    // The entry and its parent's listing are stale now
    const parent = uri.with({path: path.posix.dirname(uri.path)});
    for (const key of [
      `stat:${uri}`,
      `list:${uri}`,
      `stat:${parent}`,
      `list:${parent}`,
    ]) {
      this.cache.delete(key);
    }
    if (type === vscode.FileChangeType.Deleted) {
      // Anything below a deleted directory is gone too
      const prefix = uri.toString().replace(/\/?$/, '/');
      for (const key of [...this.cache.keys()]) {
        if (key.slice(key.indexOf(':') + 1).startsWith(prefix)) {
          this.cache.delete(key);
        }
      }
    }
    this.emitter.fire([
      {type, uri},
      {type: vscode.FileChangeType.Changed, uri: parent},
    ]);
  }

  private cached(key: string, read: () => Promise<Buffer>): Promise<Buffer> {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
      return hit.value as Promise<Buffer>;
    }
    const entry = {at: Date.now(), value: read()};
    this.cache.set(key, entry);
    // A failure is not kept: the next call tries again (unless a newer read has taken its place)
    entry.value.catch(() => {
      if (this.cache.get(key) === entry) {
        this.cache.delete(key);
      }
    });
    return entry.value;
  }

  private async sh(
    uri: vscode.Uri,
    script: string,
    args: string[],
    options: {input?: Uint8Array; timeoutMs?: number} = {},
  ): Promise<Buffer> {
    const id = await this.containerId(uri);
    try {
      return await this.cli.runBuffer(
        [
          'exec',
          ...(options.input ? ['-i'] : []),
          id,
          'sh',
          '-c',
          script,
          'sh',
          ...args,
        ],
        {
          input: options.input,
          timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        },
      );
    } catch (error) {
      throw toFileSystemError(error, uri);
    }
  }
}

function toFileSystemError(error: unknown, uri: vscode.Uri): Error {
  if (!(error instanceof CliError)) {
    return error instanceof Error ? error : new Error(String(error));
  }
  if (error.exitCode === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
    return vscode.FileSystemError.Unavailable(
      vscode.l10n.t('{0} is larger than 64 MB. Download it instead.', uri.path),
    );
  }
  switch (fsErrorKind(error.exitCode, error.stderr)) {
    case 'notFound':
      return vscode.FileSystemError.FileNotFound(uri);
    case 'exists':
      return vscode.FileSystemError.FileExists(uri);
    case 'isDirectory':
      return vscode.FileSystemError.FileIsADirectory(uri);
    case 'notDirectory':
      return vscode.FileSystemError.FileNotADirectory(uri);
    case 'noPermissions':
      return vscode.FileSystemError.NoPermissions(describeError(error));
    case 'unavailable':
      return vscode.FileSystemError.Unavailable(describeError(error));
    default:
      return new Error(describeError(error));
  }
}
