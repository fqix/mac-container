// Browsing and editing the files of a running container through `container exec`: the sh scripts, their output
// parsers and how their exit codes map to file system errors. No vscode dependency.
//
// Every script takes its paths as positional parameters ("$1"...), so names with spaces or quotes need no escaping, and
// reports the common failures with its own exit code (container exec passes it through).

/** Exit codes of the scripts below */
export const FS_EXIT = {
  notFound: 3,
  exists: 4,
  isDirectory: 5,
  notDirectory: 6,
} as const;

export type FsEntryType = 'file' | 'directory' | 'other';

export interface FsEntry {
  name: string;
  type: FsEntryType;
  /** A symbolic link; type is what it points to ('other' when the link is broken) */
  symlink: boolean;
}

export interface FsStat {
  type: FsEntryType;
  symlink: boolean;
  size: number;
  mtimeMs: number;
  /** Whether the exec user may write it */
  writable: boolean;
}

/**
 * Lists directory $1 as NUL-terminated "<type>/<name>" records: d, f or o (other), with l appended for a symbolic
 * link. Links count as what they point to, so a link to a directory can be expanded.
 */
export const LIST_SCRIPT = [
  `[ -e "$1" ] || exit ${FS_EXIT.notFound}`,
  `[ -d "$1" ] || exit ${FS_EXIT.notDirectory}`,
  'cd -- "$1" || exit 1',
  'for f in * .[!.]* ..?*; do',
  '  [ -e "$f" ] || [ -L "$f" ] || continue',
  '  if [ -d "$f" ]; then t=d; elif [ -f "$f" ]; then t=f; else t=o; fi',
  '  [ -L "$f" ] && t="${t}l"',
  '  printf \'%s/%s\\0\' "$t" "$f"',
  'done',
].join('\n');

/** "<hex mode> <size> <mtime seconds> <symlink 0|1> <writable 0|1>" of $1, following links that resolve */
export const STAT_SCRIPT = [
  'if [ -e "$1" ]; then s=$(stat -L -c \'%f %s %Y\' -- "$1") || exit 1',
  'elif [ -L "$1" ]; then s=$(stat -c \'%f %s %Y\' -- "$1") || exit 1',
  `else exit ${FS_EXIT.notFound}; fi`,
  'l=0; [ -L "$1" ] && l=1',
  'w=0; [ -w "$1" ] && w=1',
  'echo "$s $l $w"',
].join('\n');

export const READ_SCRIPT = [
  `[ -e "$1" ] || exit ${FS_EXIT.notFound}`,
  `[ -d "$1" ] && exit ${FS_EXIT.isDirectory}`,
  'exec cat -- "$1"',
].join('\n');

/**
 * Writes stdin to $1 in place, so an existing file keeps its owner and mode. $2 = 1 allows creating it, $3 = 1
 * replacing it, as in FileSystemProvider.writeFile.
 */
export const WRITE_SCRIPT = [
  'if [ -e "$1" ]; then',
  `  [ -d "$1" ] && exit ${FS_EXIT.isDirectory}`,
  `  [ "$3" = 1 ] || exit ${FS_EXIT.exists}`,
  'else',
  `  [ "$2" = 1 ] || exit ${FS_EXIT.notFound}`,
  `  [ -d "$(dirname -- "$1")" ] || exit ${FS_EXIT.notFound}`,
  'fi',
  'exec cat > "$1"',
].join('\n');

/** Deletes $1; a directory only when $2 = 1 (recursive) or it is empty */
export const DELETE_SCRIPT = [
  `[ -e "$1" ] || [ -L "$1" ] || exit ${FS_EXIT.notFound}`,
  'if [ -d "$1" ] && [ ! -L "$1" ]; then',
  '  if [ "$2" = 1 ]; then rm -rf -- "$1"; else rmdir -- "$1"; fi',
  'else rm -f -- "$1"; fi',
].join('\n');

/** Renames $1 to $2, replacing an existing $2 only when $3 = 1 */
export const RENAME_SCRIPT = [
  `[ -e "$1" ] || [ -L "$1" ] || exit ${FS_EXIT.notFound}`,
  `[ -d "$(dirname -- "$2")" ] || exit ${FS_EXIT.notFound}`,
  'if [ -e "$2" ] || [ -L "$2" ]; then',
  `  [ "$3" = 1 ] || exit ${FS_EXIT.exists}`,
  // mv would move a directory into an existing directory of the same name instead of replacing it
  '  rm -rf -- "$2" || exit 1',
  'fi',
  'mv -- "$1" "$2"',
].join('\n');

export const MKDIR_SCRIPT = [
  `[ -e "$1" ] || [ -L "$1" ] && exit ${FS_EXIT.exists}`,
  `[ -d "$(dirname -- "$1")" ] || exit ${FS_EXIT.notFound}`,
  'mkdir -- "$1"',
].join('\n');

/** Parses LIST_SCRIPT output: directories first, then by name */
export function parseFsListing(output: string): FsEntry[] {
  const entries: FsEntry[] = [];
  for (const record of output.split('\0')) {
    const slash = record.indexOf('/');
    if (slash < 1) {
      continue;
    }
    const kind = record.slice(0, slash);
    const name = record.slice(slash + 1);
    if (!name || name === '.' || name === '..') {
      continue;
    }
    entries.push({
      name,
      type: kind.startsWith('d')
        ? 'directory'
        : kind.startsWith('f')
          ? 'file'
          : 'other',
      symlink: kind.endsWith('l'),
    });
  }
  return entries.sort(
    (a, b) =>
      Number(b.type === 'directory') - Number(a.type === 'directory') ||
      a.name.localeCompare(b.name),
  );
}

/** Parses STAT_SCRIPT output; undefined when it is not one */
export function parseFsStat(output: string): FsStat | undefined {
  const fields = output.trim().split(/\s+/);
  if (fields.length !== 5) {
    return undefined;
  }
  const [mode, size, mtime, link, writable] = fields;
  const bits = parseInt(mode, 16);
  if (Number.isNaN(bits)) {
    return undefined;
  }
  // S_IFMT: 0x4000 directory, 0x8000 regular file; a broken link reports the link itself (0xa000)
  const format = bits & 0xf000;
  return {
    type:
      format === 0x4000 ? 'directory' : format === 0x8000 ? 'file' : 'other',
    symlink: link === '1',
    size: Number(size) || 0,
    mtimeMs: (Number(mtime) || 0) * 1000,
    writable: writable === '1',
  };
}

export type FsErrorKind =
  | 'notFound'
  | 'exists'
  | 'isDirectory'
  | 'notDirectory'
  | 'noPermissions'
  | 'unavailable'
  | 'other';

/** What a failed script means, from its exit code and stderr */
export function fsErrorKind(
  exitCode: number | string | undefined,
  stderr: string,
): FsErrorKind {
  switch (exitCode) {
    case FS_EXIT.notFound:
      return 'notFound';
    case FS_EXIT.exists:
      return 'exists';
    case FS_EXIT.isDirectory:
      return 'isDirectory';
    case FS_EXIT.notDirectory:
      return 'notDirectory';
  }
  if (
    /permission denied|operation not permitted|read-only file system/i.test(
      stderr,
    )
  ) {
    return 'noPermissions';
  }
  // A stopped or deleted container, or one without sh
  if (
    /not running|not found|no such container|executable file not found|no such file or directory: .*sh/i.test(
      stderr,
    )
  ) {
    return 'unavailable';
  }
  return 'other';
}
