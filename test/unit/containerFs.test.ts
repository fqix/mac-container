import * as assert from 'assert';
import {spawnSync} from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  DELETE_SCRIPT,
  FS_EXIT,
  fsErrorKind,
  LIST_SCRIPT,
  MKDIR_SCRIPT,
  parseFsListing,
  parseFsStat,
  READ_SCRIPT,
  RENAME_SCRIPT,
  WRITE_SCRIPT,
} from '../../src/services/containerFs';

/** Runs a script with this Mac's sh, as `container exec <id> sh -c` does in the container */
function sh(script: string, args: string[], input?: Buffer) {
  const r = spawnSync('/bin/sh', ['-c', script, 'sh', ...args], {input});
  return {code: r.status, out: r.stdout};
}

describe('container file system', () => {
  describe('parsers', () => {
    it('reads the listing records, links as what they point to, directories first', () => {
      assert.deepStrictEqual(
        parseFsListing(
          'f/b.txt\0d/src\0dl/link\0ol/broken\0f/with\nnewline\0o/fifo\0',
        ),
        [
          {name: 'link', type: 'directory', symlink: true},
          {name: 'src', type: 'directory', symlink: false},
          {name: 'b.txt', type: 'file', symlink: false},
          {name: 'broken', type: 'other', symlink: true},
          {name: 'fifo', type: 'other', symlink: false},
          {name: 'with\nnewline', type: 'file', symlink: false},
        ],
      );
      assert.deepStrictEqual(parseFsListing(''), []);
    });

    it('reads the type from the mode bits, and the link and write flags', () => {
      assert.deepStrictEqual(parseFsStat('81a4 12 1700000000 0 1\n'), {
        type: 'file',
        symlink: false,
        size: 12,
        mtimeMs: 1700000000000,
        writable: true,
      });
      assert.strictEqual(parseFsStat('41ed 4096 1 1 0')?.type, 'directory');
      assert.strictEqual(parseFsStat('41ed 4096 1 1 0')?.symlink, true);
      // A broken link reports the link itself
      assert.strictEqual(parseFsStat('a1ff 5 1 1 0')?.type, 'other');
      assert.strictEqual(parseFsStat('stat: not found'), undefined);
    });

    it('maps exit codes and stderr to file system errors', () => {
      assert.strictEqual(fsErrorKind(FS_EXIT.notFound, ''), 'notFound');
      assert.strictEqual(fsErrorKind(FS_EXIT.exists, ''), 'exists');
      assert.strictEqual(fsErrorKind(FS_EXIT.isDirectory, ''), 'isDirectory');
      assert.strictEqual(fsErrorKind(FS_EXIT.notDirectory, ''), 'notDirectory');
      assert.strictEqual(
        fsErrorKind(1, "sh: can't create /etc/x: Permission denied"),
        'noPermissions',
      );
      assert.strictEqual(
        fsErrorKind(1, 'Error: get failed: container web not found'),
        'unavailable',
      );
      assert.strictEqual(fsErrorKind(1, 'rmdir: Directory not empty'), 'other');
    });
  });

  describe('scripts', () => {
    let dir: string;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'container-fs-'));
    });
    afterEach(() => fs.rmSync(dir, {recursive: true, force: true}));
    const at = (name: string) => path.join(dir, name);

    it('lists hidden files and names with spaces, and reports a missing or non-directory path', () => {
      fs.mkdirSync(at('sub dir'));
      fs.writeFileSync(at('.hidden'), '');
      fs.writeFileSync(at('a file'), '');
      fs.symlinkSync(at('sub dir'), at('link'));
      fs.symlinkSync(at('nope'), at('broken'));
      const {code, out} = sh(LIST_SCRIPT, [dir]);
      assert.strictEqual(code, 0);
      assert.deepStrictEqual(
        parseFsListing(out.toString()).map(
          e => `${e.type}${e.symlink ? '@' : ''} ${e.name}`,
        ),
        [
          'directory@ link',
          'directory sub dir',
          'file .hidden',
          'file a file',
          'other@ broken',
        ],
      );
      assert.strictEqual(sh(LIST_SCRIPT, [at('nope')]).code, FS_EXIT.notFound);
      assert.strictEqual(
        sh(LIST_SCRIPT, [at('a file')]).code,
        FS_EXIT.notDirectory,
      );
    });

    it('writes binary content in place, keeping the mode, and honours create and overwrite', () => {
      const file = at('data.bin');
      const content = Buffer.from([0, 1, 2, 255, 10, 13, 0]);
      assert.strictEqual(
        sh(WRITE_SCRIPT, [file, '0', '1'], content).code,
        FS_EXIT.notFound,
      );
      assert.strictEqual(sh(WRITE_SCRIPT, [file, '1', '0'], content).code, 0);
      assert.deepStrictEqual(fs.readFileSync(file), content);
      fs.chmodSync(file, 0o640);
      assert.strictEqual(
        sh(WRITE_SCRIPT, [file, '1', '0'], Buffer.from('x')).code,
        FS_EXIT.exists,
      );
      assert.strictEqual(
        sh(WRITE_SCRIPT, [file, '0', '1'], Buffer.from('new')).code,
        0,
      );
      assert.strictEqual(fs.readFileSync(file, 'utf8'), 'new');
      assert.strictEqual(fs.statSync(file).mode & 0o777, 0o640);
      assert.strictEqual(
        sh(WRITE_SCRIPT, [at('missing/x'), '1', '1'], Buffer.from('x')).code,
        FS_EXIT.notFound,
      );
      assert.strictEqual(
        sh(WRITE_SCRIPT, [dir, '1', '1'], Buffer.from('x')).code,
        FS_EXIT.isDirectory,
      );
      assert.deepStrictEqual(sh(READ_SCRIPT, [file]).out.toString(), 'new');
      assert.strictEqual(sh(READ_SCRIPT, [dir]).code, FS_EXIT.isDirectory);
      assert.strictEqual(sh(READ_SCRIPT, [at('nope')]).code, FS_EXIT.notFound);
    });

    it('creates, renames and deletes, refusing to replace without overwrite', () => {
      assert.strictEqual(sh(MKDIR_SCRIPT, [at('d')]).code, 0);
      assert.strictEqual(sh(MKDIR_SCRIPT, [at('d')]).code, FS_EXIT.exists);
      assert.strictEqual(sh(MKDIR_SCRIPT, [at('x/y')]).code, FS_EXIT.notFound);
      fs.writeFileSync(at('d/a'), 'a');
      fs.mkdirSync(at('e'));
      assert.strictEqual(
        sh(RENAME_SCRIPT, [at('d'), at('e'), '0']).code,
        FS_EXIT.exists,
      );
      // Replacing a directory does not move the old one inside it
      assert.strictEqual(sh(RENAME_SCRIPT, [at('d'), at('e'), '1']).code, 0);
      assert.deepStrictEqual(fs.readdirSync(at('e')), ['a']);
      assert.notStrictEqual(sh(DELETE_SCRIPT, [at('e'), '0']).code, 0);
      assert.strictEqual(sh(DELETE_SCRIPT, [at('e'), '1']).code, 0);
      assert.ok(!fs.existsSync(at('e')));
      assert.strictEqual(
        sh(DELETE_SCRIPT, [at('e'), '1']).code,
        FS_EXIT.notFound,
      );
    });
  });
});
