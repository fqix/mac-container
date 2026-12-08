// Accessing and archiving named volumes (`container volume`). No vscode dependency.
//
// In Apple container 1.7.1 each volume is an ext4 disk image attached exclusively to one running VM at a time
// (Virtualization.framework rejects attaching an in-use volume to a second container). Therefore:
// - When a running container already mounts the volume, operations run inside that container at its mount destination
//   with `container exec --uid 0`.
// - Otherwise, a short-lived helper container mounts the volume at /volume and exits on its own after a few idle
//   seconds (with `--rm`), so it never blocks a user container for long or leaks if the editor quits abruptly.

import {spawn} from 'child_process';
import {createReadStream, createWriteStream} from 'fs';
import {mkdir, rename, rm} from 'fs/promises';
import * as path from 'path';
import {pipeline} from 'stream/promises';
import {createGunzip, createGzip} from 'zlib';

import {CliError, CliNotFoundError} from './cli';
import {
  type ContainerSummary,
  type ImageSummary,
  VOLUME_HELPER_LABEL,
} from '../models/types';

export {VOLUME_HELPER_LABEL};
export const HELPER_MOUNT_PATH = '/volume';
export const DEFAULT_HELPER_IMAGE = 'docker.io/library/alpine:latest';
export const HELPER_LEASE_FILE = '/tmp/.active';

/**
 * Starts every script run on a helper container: a background loop touches HELPER_LEASE_FILE every 2 seconds for as
 * long as the script's process lives ($$ stays the same when the script ends in `exec`), so the watchdog keeps the
 * helper for the whole operation, however long an export or import takes. The loop ends with the process, also when
 * the `container exec` client is killed: a reader then sees the end of stdin, and a writer's remaining output is
 * drained (checked against container 1.7.1), so the helper still exits on its own.
 *
 * The loop is started from a subshell that exits at once, so it is not a child of the script's process: BusyBox tar
 * waits for all of its children after extracting, and would wait forever for a loop that waits for tar.
 */
export const HELPER_LEASE_SNIPPET = [
  `touch ${HELPER_LEASE_FILE} 2>/dev/null`,
  `( ( while kill -0 $$ 2>/dev/null; do touch ${HELPER_LEASE_FILE} 2>/dev/null; sleep 2; done ) </dev/null >/dev/null 2>&1 & )`,
].join('\n');

/** The lease snippet when positional parameter `n` is 1 (the target is a helper container) */
function leaseWhen(n: number): string {
  return `if [ "$${n}" = 1 ]; then\n${HELPER_LEASE_SNIPPET}\nfi`;
}

/** Exits once no exec has touched HELPER_LEASE_FILE during a 5-second window; `--rm` then removes the container */
export const HELPER_WATCHDOG_SCRIPT = [
  `touch ${HELPER_LEASE_FILE}`,
  `while [ -f ${HELPER_LEASE_FILE} ]; do`,
  `  rm -f ${HELPER_LEASE_FILE}`,
  '  sleep 5',
  'done',
].join('\n');

/** Streams a tar archive of $1 to stdout, omitting only the top-level ext4 lost+found directory. $2 = 1 holds the helper lease. */
export const EXPORT_VOLUME_SCRIPT = [
  leaseWhen(2),
  'cd -- "$1" || exit 1',
  'set --',
  'for f in * .[!.]* ..?*; do',
  '  [ -e "$f" ] || [ -L "$f" ] || continue',
  '  [ "$f" = "lost+found" ] && continue',
  '  set -- "$@" "./$f"',
  'done',
  'if [ "$#" -eq 0 ]; then',
  '  exec dd if=/dev/zero bs=1024 count=1 2>/dev/null',
  'fi',
  'exec tar -cf - "$@"',
].join('\n');

/** Extracts a tar archive from stdin into $1; $2 = 1 clears existing entries first (keeping ext4 lost+found). $3 = 1 holds the helper lease. */
export const IMPORT_VOLUME_SCRIPT = [
  leaseWhen(3),
  'if [ "$2" = 1 ]; then',
  '  cd -- "$1" || exit 1',
  '  for f in * .[!.]* ..?*; do',
  '    [ -e "$f" ] || [ -L "$f" ] || continue',
  '    [ "$f" = "lost+found" ] && continue',
  '    rm -rf -- "$f" || exit 1',
  '  done',
  'fi',
  'exec tar -xpf - -C "$1"',
].join('\n');

/**
 * Creates directory $1 inside a mounted volume and extracts a tar stream from stdin into it. $2 = 1 holds the helper
 * lease. -o leaves the files to the extracting user (root): the archive was made on the Mac, whose uid (501) means
 * nothing in the volume. Restoring a volume archive keeps owners instead (IMPORT_VOLUME_SCRIPT).
 */
export const UPLOAD_VOLUME_SCRIPT = [
  leaseWhen(2),
  'mkdir -p -- "$1" || exit 1',
  'exec tar -xopf - -C "$1"',
].join('\n');

/** Streams directory $1 ($3 = 1) as tar or file $1 ($3 = 0) raw to stdout. $2 = 1 holds the helper lease. */
export const DOWNLOAD_VOLUME_SCRIPT = [
  leaseWhen(2),
  '[ -e "$1" ] || [ -L "$1" ] || exit 3',
  'if [ "$3" = 1 ]; then',
  '  exec tar -cf - -C "$1" .',
  'fi',
  'exec cat -- "$1"',
].join('\n');

export interface VolumeAccessTarget {
  containerId: string;
  mountPath: string;
  readOnly: boolean;
  helper: boolean;
}

export interface VolumeConsumer {
  id: string;
  destination: string;
  running: boolean;
  readOnly: boolean;
}

export function isVolumeHelper(container: ContainerSummary): boolean {
  return Boolean(container.labels[VOLUME_HELPER_LABEL]);
}

/** Non-helper, non-builder containers mounting `volumeName`, running ones first */
export function volumeConsumers(
  volumeName: string,
  containers: readonly ContainerSummary[],
): VolumeConsumer[] {
  const result: VolumeConsumer[] = [];
  for (const c of containers) {
    if (c.builder || isVolumeHelper(c)) {
      continue;
    }
    for (const m of c.mounts) {
      if (m.kind === 'volume' && m.source === volumeName) {
        result.push({
          id: c.id,
          destination: m.destination,
          running: c.state === 'running',
          readOnly: m.readOnly,
        });
      }
    }
  }
  return result.sort(
    (a, b) => Number(b.running) - Number(a.running) || a.id.localeCompare(b.id),
  );
}

/**
 * Finds an already-running container with `volumeName` mounted: prefers a writable user container, then a read-only
 * user container, then an existing running helper container for that volume.
 */
export function findRunningVolumeTarget(
  volumeName: string,
  containers: readonly ContainerSummary[],
): VolumeAccessTarget | undefined {
  let readOnlyTarget: VolumeAccessTarget | undefined;
  for (const c of containers) {
    if (c.state !== 'running' || c.builder || isVolumeHelper(c)) {
      continue;
    }
    for (const m of c.mounts) {
      if (m.kind === 'volume' && m.source === volumeName) {
        const candidate: VolumeAccessTarget = {
          containerId: c.id,
          mountPath: m.destination,
          readOnly: m.readOnly,
          helper: false,
        };
        if (!m.readOnly) {
          return candidate;
        }
        readOnlyTarget ??= candidate;
      }
    }
  }
  if (readOnlyTarget) {
    return readOnlyTarget;
  }
  const helper = containers.find(
    c => c.state === 'running' && c.labels[VOLUME_HELPER_LABEL] === volumeName,
  );
  if (helper) {
    return {
      containerId: helper.id,
      mountPath: HELPER_MOUNT_PATH,
      readOnly: false,
      helper: true,
    };
  }
  return undefined;
}

const HELPER_IMAGE_PREFERENCES: RegExp[] = [
  /(?:^|\/)alpine:latest$/,
  /(?:^|\/)alpine:[^<]+$/,
  /(?:^|\/)busybox:latest$/,
  /(?:^|\/)busybox:[^<]+$/,
  /(?:^|\/)ubuntu:latest$/,
  /(?:^|\/)ubuntu:[^<]+$/,
  /(?:^|\/)debian:[^<]+$/,
  /(?:^|\/)(?:fedora|node|python|golang):[^<]+$/,
  /^mcr\.microsoft\.com\/devcontainers\/.+:[^<]+$/,
];

/**
 * Picks a local image guaranteed to have POSIX `sh`, `stat`, `cat` and `tar`, preferring small base images so the
 * helper boots fast and needs no network pull; falls back to `alpine:latest` when none is cached locally.
 */
export function pickHelperImage(images: readonly ImageSummary[]): string {
  const usable = images.filter(
    i =>
      !i.reference.includes('<none>') &&
      !i.reference.includes('apple/containerization/vminit') &&
      !i.reference.includes('apple/container-builder-shim'),
  );
  for (const pattern of HELPER_IMAGE_PREFERENCES) {
    const match = usable.find(
      i => pattern.test(i.reference) || pattern.test(i.displayName),
    );
    if (match) {
      return match.reference;
    }
  }
  return DEFAULT_HELPER_IMAGE;
}

/** Valid container ID derived from the volume name and a short unique suffix */
export function volumeHelperName(volumeName: string, suffix: string): string {
  const clean =
    volumeName
      .toLowerCase()
      .replace(/[^a-z0-9_.-]+/g, '-')
      .replace(/^[^a-z0-9]+|[^a-z0-9]+$/g, '')
      .slice(0, 36) || 'vol';
  return `act-vol-${clean}-${suffix}`;
}

export function volumeHelperRunArgs(
  volumeName: string,
  helperId: string,
  image: string,
): string[] {
  return [
    'run',
    '--detach',
    '--rm',
    '--name',
    helperId,
    '--cpus',
    '1',
    '--memory',
    '256M',
    '--no-dns',
    '--uid',
    '0',
    '--entrypoint',
    'sh',
    '--label',
    `${VOLUME_HELPER_LABEL}=${volumeName}`,
    '-v',
    `${volumeName}:${HELPER_MOUNT_PATH}`,
    image,
    '-c',
    HELPER_WATCHDOG_SCRIPT,
  ];
}

/** Maps a path inside the volume (e.g. `/` or `/sub/file.txt`) to its path inside the target container */
export function volumeTargetPath(
  mountPath: string,
  relativePath: string,
): string {
  const base = path.posix.normalize(mountPath || '/');
  const rel = path.posix.normalize('/' + (relativePath || '/'));
  return rel === '/' ? base : path.posix.join(base, rel.slice(1));
}

export function isGzipArchive(filePath: string): boolean {
  return /\.(?:tar\.gz|tgz)$/i.test(filePath);
}

export function volumeArchiveFileName(volumeName: string): string {
  return `${volumeName.replace(/[^A-Za-z0-9._-]/g, '_')}.tar.gz`;
}

/**
 * Streams a volume's files out to a local `.tar` or `.tar.gz` / `.tgz` archive through a temporary sibling file so a
 * failed export never leaves a partial archive or truncates an existing backup.
 */
export async function exportVolumeArchive(
  executable: string,
  target: VolumeAccessTarget,
  outputPath: string,
): Promise<void> {
  const args = [
    'exec',
    '--uid',
    '0',
    target.containerId,
    'sh',
    '-c',
    EXPORT_VOLUME_SCRIPT,
    'sh',
    target.mountPath,
    target.helper ? '1' : '0',
  ];
  const tempPath = `${outputPath}.part-${process.pid}-${Date.now().toString(36)}`;
  const child = spawn(executable, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {...process.env, NO_COLOR: '1'},
  });

  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    if (stderr.length < 65_536) {
      stderr += chunk;
    }
  });

  const exited = new Promise<void>((resolve, reject) => {
    child.on('error', (err: NodeJS.ErrnoException) => {
      reject(err.code === 'ENOENT' ? new CliNotFoundError(executable) : err);
    });
    child.on('close', code => {
      if (code === 0) {
        resolve();
      } else {
        reject(new CliError(args, code ?? undefined, stderr));
      }
    });
  });

  try {
    const out = createWriteStream(tempPath);
    const streamTask = isGzipArchive(outputPath)
      ? pipeline(child.stdout, createGzip(), out)
      : pipeline(child.stdout, out);
    await Promise.all([streamTask, exited]);
    await rename(tempPath, outputPath);
  } catch (error) {
    child.kill();
    await rm(tempPath, {force: true}).catch(() => undefined);
    throw error;
  }
}

function isClosedPipe(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException)?.code;
  return code === 'EPIPE' || code === 'ERR_STREAM_PREMATURE_CLOSE';
}

/** A local archive that cannot be read to its end as tar (after gunzip for `.tar.gz` / `.tgz`) */
export class InvalidArchiveError extends Error {
  constructor(
    readonly archivePath: string,
    readonly reason: string,
  ) {
    super(`${archivePath} is not a readable tar archive: ${reason}`);
    this.name = 'InvalidArchiveError';
  }
}

/**
 * Reads a local archive to its end with the Mac's tar, without extracting it. Replacing a volume's files deletes
 * them before the archive is extracted, so a truncated download or a wrong file must be found first.
 */
export async function validateVolumeArchive(inputPath: string): Promise<void> {
  const hostTar = spawn('tar', ['-tf', '-'], {
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  hostTar.stdin.on('error', () => {});
  let stderr = '';
  hostTar.stderr.setEncoding('utf8');
  hostTar.stderr.on('data', (chunk: string) => {
    if (stderr.length < 65_536) {
      stderr += chunk;
    }
  });
  const exited = new Promise<number | null>((resolve, reject) => {
    hostTar.on('error', reject);
    hostTar.on('close', resolve);
  });
  exited.catch(() => undefined);
  try {
    const source = createReadStream(inputPath);
    try {
      await (isGzipArchive(inputPath)
        ? pipeline(source, createGunzip(), hostTar.stdin)
        : pipeline(source, hostTar.stdin));
    } catch (streamError) {
      if (!isClosedPipe(streamError)) {
        throw streamError;
      }
    }
    const code = await exited;
    if (code !== 0) {
      throw new Error(
        stderr.trim().split('\n').pop() || `tar exited with code ${code}`,
      );
    }
  } catch (error) {
    hostTar.kill();
    throw new InvalidArchiveError(
      inputPath,
      error instanceof Error ? error.message : String(error),
    );
  }
}

/**
 * Streams a local `.tar`, `.tar.gz` or `.tgz` archive into a volume, optionally clearing existing entries first.
 * Gunzip runs in Node on the Mac so minimal container images without `gzip` still restore compressed archives.
 */
export async function importVolumeArchive(
  executable: string,
  target: VolumeAccessTarget,
  inputPath: string,
  options: {replace?: boolean} = {},
): Promise<void> {
  const args = [
    'exec',
    '-i',
    '--uid',
    '0',
    target.containerId,
    'sh',
    '-c',
    IMPORT_VOLUME_SCRIPT,
    'sh',
    target.mountPath,
    options.replace ? '1' : '0',
    target.helper ? '1' : '0',
  ];
  const child = spawn(executable, args, {
    stdio: ['pipe', 'ignore', 'pipe'],
    env: {...process.env, NO_COLOR: '1'},
  });

  // If tar fails early on a bad archive it closes stdin; let the exit code or decompression error tell why
  child.stdin.on('error', () => {});

  let stderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    if (stderr.length < 65_536) {
      stderr += chunk;
    }
  });

  const exited = new Promise<void>((resolve, reject) => {
    child.on('error', (err: NodeJS.ErrnoException) => {
      reject(err.code === 'ENOENT' ? new CliNotFoundError(executable) : err);
    });
    child.on('close', code => {
      if (code === 0) {
        resolve();
      } else {
        reject(new CliError(args, code ?? undefined, stderr));
      }
    });
  });

  try {
    const source = createReadStream(inputPath);
    const streamTask = isGzipArchive(inputPath)
      ? pipeline(source, createGunzip(), child.stdin)
      : pipeline(source, child.stdin);
    // Avoid an unhandled rejection on `exited` if gunzip fails first and we kill the child
    exited.catch(() => undefined);
    try {
      await streamTask;
    } catch (streamError) {
      // tar closed its stdin before the end of the stream: its exit code tells whether it failed (CliError) or had
      // simply read all it needed
      if (!isClosedPipe(streamError)) {
        throw streamError;
      }
    }
    await exited;
  } catch (error) {
    child.kill();
    throw error;
  }
}

/**
 * Copies local files and folders into `containerDir` of a mounted volume by streaming tar into `container exec`.
 * (`container copy` in container 1.7.1 writes to the container rootfs rather than mounted block volumes.)
 */
export async function uploadToVolumeTarget(
  executable: string,
  target: VolumeAccessTarget,
  sourcePaths: readonly string[],
  containerDir: string,
): Promise<void> {
  for (const sourcePath of sourcePaths) {
    const hostTarArgs = [
      '-cf',
      '-',
      '-C',
      path.dirname(sourcePath),
      path.basename(sourcePath),
    ];
    const execArgs = [
      'exec',
      '-i',
      '--uid',
      '0',
      target.containerId,
      'sh',
      '-c',
      UPLOAD_VOLUME_SCRIPT,
      'sh',
      containerDir,
      target.helper ? '1' : '0',
    ];
    const hostTar = spawn('tar', hostTarArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      // Suppress macOS AppleDouble `._*` metadata entries when archiving on the Mac
      env: {...process.env, COPYFILE_DISABLE: '1'},
    });
    const child = spawn(executable, execArgs, {
      stdio: ['pipe', 'ignore', 'pipe'],
      env: {...process.env, NO_COLOR: '1'},
    });
    child.stdin.on('error', () => {});

    let tarStderr = '';
    hostTar.stderr.setEncoding('utf8');
    hostTar.stderr.on('data', (chunk: string) => {
      if (tarStderr.length < 65_536) {
        tarStderr += chunk;
      }
    });

    let execStderr = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (execStderr.length < 65_536) {
        execStderr += chunk;
      }
    });

    const tarExited = new Promise<void>((resolve, reject) => {
      hostTar.on('error', reject);
      hostTar.on('close', code =>
        code === 0
          ? resolve()
          : reject(
              new Error(tarStderr.trim() || `tar exited with code ${code}`),
            ),
      );
    });
    const execExited = new Promise<void>((resolve, reject) => {
      child.on('error', (err: NodeJS.ErrnoException) => {
        reject(err.code === 'ENOENT' ? new CliNotFoundError(executable) : err);
      });
      child.on('close', code =>
        code === 0
          ? resolve()
          : reject(new CliError(execArgs, code ?? undefined, execStderr)),
      );
    });
    tarExited.catch(() => undefined);
    execExited.catch(() => undefined);

    try {
      try {
        await pipeline(hostTar.stdout, child.stdin);
      } catch (streamError) {
        // As in importVolumeArchive: the exit codes decide
        if (!isClosedPipe(streamError)) {
          throw streamError;
        }
        await execExited;
      }
      await Promise.all([tarExited, execExited]);
    } catch (error) {
      hostTar.kill();
      child.kill();
      throw error;
    }
  }
}

/**
 * Copies a file or directory out of a mounted volume to `localTarget` on the Mac by streaming through `container exec`.
 */
export async function downloadFromVolumeTarget(
  executable: string,
  target: VolumeAccessTarget,
  containerPath: string,
  localTarget: string,
  isDirectory: boolean,
): Promise<void> {
  const execArgs = [
    'exec',
    '--uid',
    '0',
    target.containerId,
    'sh',
    '-c',
    DOWNLOAD_VOLUME_SCRIPT,
    'sh',
    containerPath,
    target.helper ? '1' : '0',
    isDirectory ? '1' : '0',
  ];
  const child = spawn(executable, execArgs, {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {...process.env, NO_COLOR: '1'},
  });

  let execStderr = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    if (execStderr.length < 65_536) {
      execStderr += chunk;
    }
  });

  const execExited = new Promise<void>((resolve, reject) => {
    child.on('error', (err: NodeJS.ErrnoException) => {
      reject(err.code === 'ENOENT' ? new CliNotFoundError(executable) : err);
    });
    child.on('close', code =>
      code === 0
        ? resolve()
        : reject(new CliError(execArgs, code ?? undefined, execStderr)),
    );
  });
  execExited.catch(() => undefined);

  if (!isDirectory) {
    const tempPath = `${localTarget}.part-${process.pid}-${Date.now().toString(36)}`;
    try {
      await Promise.all([
        pipeline(child.stdout, createWriteStream(tempPath)),
        execExited,
      ]);
      await rename(tempPath, localTarget);
    } catch (error) {
      child.kill();
      await rm(tempPath, {force: true}).catch(() => undefined);
      throw error;
    }
    return;
  }

  await mkdir(localTarget, {recursive: true});
  const hostTar = spawn('tar', ['-xpf', '-', '-C', localTarget], {
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  hostTar.stdin.on('error', () => {});
  let tarStderr = '';
  hostTar.stderr.setEncoding('utf8');
  hostTar.stderr.on('data', (chunk: string) => {
    if (tarStderr.length < 65_536) {
      tarStderr += chunk;
    }
  });
  const tarExited = new Promise<void>((resolve, reject) => {
    hostTar.on('error', reject);
    hostTar.on('close', code =>
      code === 0
        ? resolve()
        : reject(new Error(tarStderr.trim() || `tar exited with code ${code}`)),
    );
  });
  tarExited.catch(() => undefined);

  try {
    await Promise.all([
      pipeline(child.stdout, hostTar.stdin),
      execExited,
      tarExited,
    ]);
  } catch (error) {
    child.kill();
    hostTar.kill();
    await rm(localTarget, {recursive: true, force: true}).catch(
      () => undefined,
    );
    throw error;
  }
}
