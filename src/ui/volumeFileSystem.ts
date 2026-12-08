// apple-container-volume://<volume>/<path>: the files of a named volume as a FileSystemProvider, so the Volumes
// view and the Explorer can browse, open, edit and save them. Operations run as root inside a running container that
// already mounts the volume, or inside a short-lived helper container when none does (see services/volumeFs.ts).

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
import {
  findRunningVolumeTarget,
  HELPER_MOUNT_PATH,
  HELPER_LEASE_SNIPPET,
  isVolumeHelper,
  pickHelperImage,
  VOLUME_HELPER_LABEL,
  type VolumeAccessTarget,
  volumeHelperName,
  volumeHelperRunArgs,
  volumeTargetPath,
} from '../services/volumeFs';
import {describeError} from '../utils/i18n';

export const VOLUME_FS_SCHEME = 'apple-container-volume';

/** Bursts of stat / readDirectory calls (Explorer, editor, the Volumes view) share one exec */
const CACHE_TTL_MS = 2_000;
const READ_TIMEOUT_MS = 5 * 60_000;
const DEFAULT_TIMEOUT_MS = 30_000;
/** How long volume names used to resolve a lowercased URI authority are reused */
const NAME_CACHE_TTL_MS = 10_000;

export function volumeFileUri(
  volumeName: string,
  filePath: string,
): vscode.Uri {
  return vscode.Uri.from({
    scheme: VOLUME_FS_SCHEME,
    authority: volumeName,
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

export class VolumeFileSystem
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
  /** Known helper container IDs by volume name, so they can be stopped right away before a user container starts */
  private readonly helpers = new Map<string, string>();
  /** Serializes concurrent helper startups for the same volume */
  private readonly starting = new Map<string, Promise<VolumeAccessTarget>>();
  private names: {at: number; value: Promise<string[]>} | undefined;

  constructor(private readonly cli: ContainerCli) {}

  dispose(): void {
    this.emitter.dispose();
    // Only the helpers this window started or used: another window may be working through its own
    const ids = [...this.helpers.values()];
    this.helpers.clear();
    if (ids.length) {
      void this.cli.run(['delete', '--force', ...ids]).catch(() => undefined);
    }
  }

  /** Nothing to watch: changes made in containers show on the next refresh */
  watch(): vscode.Disposable {
    return new vscode.Disposable(() => {});
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    const {out, readOnly} = await this.cached(`stat:${uri}`, async () => {
      let targetReadOnly = false;
      const buf = await this.sh(
        uri,
        STAT_SCRIPT,
        target => {
          targetReadOnly = target.readOnly;
          return [volumeTargetPath(target.mountPath, uri.path)];
        },
        {writable: false},
      );
      return {out: buf, readOnly: targetReadOnly};
    });
    const stat = parseFsStat(out.toString());
    if (!stat) {
      throw vscode.FileSystemError.Unavailable(uri);
    }
    return {
      type: fileType(stat.type, stat.symlink),
      size: stat.size,
      ctime: stat.mtimeMs,
      mtime: stat.mtimeMs,
      permissions:
        stat.writable && !readOnly ? undefined : vscode.FilePermission.Readonly,
    };
  }

  async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
    return (await this.list(uri)).map(e => [
      e.name,
      fileType(e.type, e.symlink),
    ]);
  }

  /** readDirectory with the entries' types as the scripts report them, for the Volumes view */
  async list(uri: vscode.Uri): Promise<FsEntry[]> {
    const out = await this.cached(`list:${uri}`, () =>
      this.sh(
        uri,
        LIST_SCRIPT,
        target => [volumeTargetPath(target.mountPath, uri.path)],
        {writable: false},
      ),
    );
    return parseFsListing(out.toString());
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    return this.sh(
      uri,
      READ_SCRIPT,
      target => [volumeTargetPath(target.mountPath, uri.path)],
      {writable: false, timeoutMs: READ_TIMEOUT_MS},
    );
  }

  async writeFile(
    uri: vscode.Uri,
    content: Uint8Array,
    options: {create: boolean; overwrite: boolean},
  ): Promise<void> {
    await this.sh(
      uri,
      WRITE_SCRIPT,
      target => [
        volumeTargetPath(target.mountPath, uri.path),
        options.create ? '1' : '0',
        options.overwrite ? '1' : '0',
      ],
      {writable: true, input: content, timeoutMs: READ_TIMEOUT_MS},
    );
    this.changed(uri, vscode.FileChangeType.Changed);
  }

  async createDirectory(uri: vscode.Uri): Promise<void> {
    await this.sh(
      uri,
      MKDIR_SCRIPT,
      target => [volumeTargetPath(target.mountPath, uri.path)],
      {writable: true},
    );
    this.changed(uri, vscode.FileChangeType.Created);
  }

  async delete(uri: vscode.Uri, options: {recursive: boolean}): Promise<void> {
    if (path.posix.normalize(uri.path) === '/') {
      throw vscode.FileSystemError.NoPermissions(
        vscode.l10n.t('Cannot delete the root of a volume.'),
      );
    }
    await this.sh(
      uri,
      DELETE_SCRIPT,
      target => [
        volumeTargetPath(target.mountPath, uri.path),
        options.recursive ? '1' : '0',
      ],
      {writable: true},
    );
    this.changed(uri, vscode.FileChangeType.Deleted);
  }

  async rename(
    oldUri: vscode.Uri,
    newUri: vscode.Uri,
    options: {overwrite: boolean},
  ): Promise<void> {
    if ((await this.volumeName(oldUri)) !== (await this.volumeName(newUri))) {
      if (!options.overwrite && (await this.exists(newUri))) {
        throw vscode.FileSystemError.FileExists(newUri);
      }
      await this.copyAcross(oldUri, newUri);
      await this.delete(oldUri, {recursive: true});
      return;
    }
    await this.sh(
      oldUri,
      RENAME_SCRIPT,
      target => [
        volumeTargetPath(target.mountPath, oldUri.path),
        volumeTargetPath(target.mountPath, newUri.path),
        options.overwrite ? '1' : '0',
      ],
      {writable: true},
    );
    this.changed(oldUri, vscode.FileChangeType.Deleted);
    this.changed(newUri, vscode.FileChangeType.Created);
  }

  /** Forgets every listing, e.g. for an explicit refresh of the views or after an upload / archive import */
  clearCache(): void {
    this.cache.clear();
    this.names = undefined;
  }

  /**
   * Runs `fn` against a live container mounting `volumeName` (either a running user container or a short-lived helper).
   * Retries once if a helper container's idle timer expired right as `fn` started.
   */
  async withAccess<T>(
    volumeName: string,
    options: {writable?: boolean},
    fn: (target: VolumeAccessTarget) => Promise<T>,
  ): Promise<T> {
    const target = await this.acquireTarget(
      volumeName,
      Boolean(options.writable),
    );
    try {
      return await fn(target);
    } catch (error) {
      if (
        target.helper &&
        error instanceof CliError &&
        fsErrorKind(error.exitCode, error.stderr) === 'unavailable'
      ) {
        this.helpers.delete(volumeName);
        const fresh = await this.acquireTarget(
          volumeName,
          Boolean(options.writable),
        );
        return await fn(fresh);
      }
      throw error;
    }
  }

  /**
   * Stops any short-lived helper containers for `volumes` (or all volume helpers when omitted) right away so starting a
   * user container or deleting a volume never collides with a helper's block-device attachment. This includes helpers
   * of other windows: the container about to start needs the volume, whoever is browsing it.
   */
  async release(volumes?: Iterable<string>): Promise<void> {
    const filter = volumes ? new Set(volumes) : undefined;
    const ids = new Set<string>();
    for (const [vol, id] of this.helpers) {
      if (!filter || filter.has(vol)) {
        ids.add(id);
        this.helpers.delete(vol);
      }
    }
    const listed = await this.cli.listContainers().catch(() => []);
    for (const c of listed) {
      if (!isVolumeHelper(c)) {
        continue;
      }
      const vol = c.labels[VOLUME_HELPER_LABEL];
      if (!filter || (vol && filter.has(vol))) {
        ids.add(c.id);
      }
    }
    if (ids.size) {
      await this.cli.run(['delete', '--force', ...ids]).catch(() => undefined);
    }
  }

  private async acquireTarget(
    volumeName: string,
    writable: boolean,
  ): Promise<VolumeAccessTarget> {
    const existing = findRunningVolumeTarget(
      volumeName,
      await this.cli.listContainers(),
    );
    if (existing) {
      if (writable && existing.readOnly) {
        throw new ReadOnlyVolumeMountError(volumeName, existing.containerId);
      }
      if (existing.helper) {
        this.helpers.set(volumeName, existing.containerId);
      }
      return existing;
    }

    let pending = this.starting.get(volumeName);
    if (!pending) {
      pending = this.startHelper(volumeName).finally(() => {
        this.starting.delete(volumeName);
      });
      this.starting.set(volumeName, pending);
    }
    const target = await pending;
    if (writable && target.readOnly) {
      throw new ReadOnlyVolumeMountError(volumeName, target.containerId);
    }
    return target;
  }

  private async startHelper(volumeName: string): Promise<VolumeAccessTarget> {
    const rechecked = findRunningVolumeTarget(
      volumeName,
      await this.cli.listContainers(),
    );
    if (rechecked) {
      return rechecked;
    }
    const image = pickHelperImage(await this.cli.listImages());
    const helperId = volumeHelperName(
      volumeName,
      Math.random().toString(36).slice(2, 8),
    );
    await this.cli.run(volumeHelperRunArgs(volumeName, helperId, image), {
      timeoutMs: 5 * 60_000,
    });
    this.helpers.set(volumeName, helperId);
    return {
      containerId: helperId,
      mountPath: HELPER_MOUNT_PATH,
      readOnly: false,
      helper: true,
    };
  }

  /**
   * VS Code lowercases the authority when serializing a URI (restored workspace folders or editor tabs), while volume
   * names may contain uppercase letters; match a lowercased authority against `volume list` case-insensitively.
   */
  async volumeName(uri: vscode.Uri): Promise<string> {
    const authority = uri.authority;
    if (authority !== authority.toLowerCase()) {
      return authority;
    }
    if (!this.names || Date.now() - this.names.at >= NAME_CACHE_TTL_MS) {
      this.names = {
        at: Date.now(),
        value: this.cli.listVolumes().then(
          vs => vs.map(v => v.name),
          () => [],
        ),
      };
    }
    const names = await this.names.value;
    return (
      names.find(n => n === authority) ??
      names.find(n => n.toLowerCase() === authority) ??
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

  private cached<T>(key: string, read: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_TTL_MS) {
      return hit.value as Promise<T>;
    }
    const entry = {at: Date.now(), value: read()};
    this.cache.set(key, entry);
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
    buildArgs: (target: VolumeAccessTarget) => string[],
    options: {writable: boolean; input?: Uint8Array; timeoutMs?: number},
  ): Promise<Buffer> {
    const volume = await this.volumeName(uri);
    try {
      return await this.withAccess(
        volume,
        {writable: options.writable},
        target => {
          const fullScript = target.helper
            ? `${HELPER_LEASE_SNIPPET}\n${script}`
            : script;
          return this.cli.runBuffer(
            [
              'exec',
              ...(options.input ? ['-i'] : []),
              '--uid',
              '0',
              target.containerId,
              'sh',
              '-c',
              fullScript,
              'sh',
              ...buildArgs(target),
            ],
            {
              input: options.input,
              timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
            },
          );
        },
      );
    } catch (error) {
      throw toFileSystemError(error, uri);
    }
  }
}

export class ReadOnlyVolumeMountError extends Error {
  constructor(
    readonly volumeName: string,
    readonly containerId: string,
  ) {
    super(
      vscode.l10n.t(
        'Volume {0} is mounted read-only in running container {1}.',
        volumeName,
        containerId,
      ),
    );
    this.name = 'ReadOnlyVolumeMountError';
  }
}

function toFileSystemError(error: unknown, uri: vscode.Uri): Error {
  if (error instanceof ReadOnlyVolumeMountError) {
    return vscode.FileSystemError.NoPermissions(error.message);
  }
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
