import * as assert from 'assert';
import {spawnSync} from 'child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'fs';
import * as os from 'os';
import * as path from 'path';

import type {ContainerSummary, ImageSummary} from '../../src/models/types';
import {CliError} from '../../src/services/cli';
import {
  DEFAULT_HELPER_IMAGE,
  DOWNLOAD_VOLUME_SCRIPT,
  EXPORT_VOLUME_SCRIPT,
  exportVolumeArchive,
  findRunningVolumeTarget,
  HELPER_LEASE_FILE,
  HELPER_LEASE_SNIPPET,
  HELPER_MOUNT_PATH,
  HELPER_WATCHDOG_SCRIPT,
  IMPORT_VOLUME_SCRIPT,
  importVolumeArchive,
  InvalidArchiveError,
  isGzipArchive,
  isVolumeHelper,
  pickHelperImage,
  UPLOAD_VOLUME_SCRIPT,
  validateVolumeArchive,
  VOLUME_HELPER_LABEL,
  volumeArchiveFileName,
  volumeConsumers,
  volumeHelperName,
  volumeHelperRunArgs,
  volumeTargetPath,
} from '../../src/services/volumeFs';

function container(
  id: string,
  overrides: Partial<ContainerSummary> = {},
): ContainerSummary {
  return {
    id,
    image: 'alpine:latest',
    state: 'running',
    command: 'sh',
    networks: [],
    ports: [],
    publishedPorts: [],
    mounts: [],
    labels: {},
    builder: false,
    ...overrides,
  };
}

function image(reference: string, displayName = reference): ImageSummary {
  return {
    reference,
    displayName,
    digest: 'sha256:1234',
    sizeBytes: 100,
    platforms: ['linux/arm64'],
  };
}

describe('volumeFs', () => {
  it('identifies helper containers and lists non-helper consumers sorted by state', () => {
    const helper = container('act-vol-data-123', {
      labels: {[VOLUME_HELPER_LABEL]: 'data'},
      mounts: [
        {
          kind: 'volume',
          source: 'data',
          destination: '/volume',
          readOnly: false,
        },
      ],
    });
    const stoppedApp = container('old-app', {
      state: 'stopped',
      mounts: [
        {
          kind: 'volume',
          source: 'data',
          destination: '/var/data',
          readOnly: false,
        },
      ],
    });
    const runningApp = container('api', {
      state: 'running',
      mounts: [
        {
          kind: 'volume',
          source: 'data',
          destination: '/srv/data',
          readOnly: true,
        },
      ],
    });
    assert.strictEqual(isVolumeHelper(helper), true);
    assert.strictEqual(isVolumeHelper(runningApp), false);
    assert.deepStrictEqual(
      volumeConsumers('data', [helper, stoppedApp, runningApp]),
      [
        {id: 'api', destination: '/srv/data', running: true, readOnly: true},
        {
          id: 'old-app',
          destination: '/var/data',
          running: false,
          readOnly: false,
        },
      ],
    );
  });

  it('prefers writable running containers over read-only ones and helpers', () => {
    const ro = container('reader', {
      mounts: [
        {kind: 'volume', source: 'data', destination: '/ro', readOnly: true},
      ],
    });
    const rw = container('writer', {
      mounts: [
        {kind: 'volume', source: 'data', destination: '/rw', readOnly: false},
      ],
    });
    const helper = container('act-vol-data-abc', {
      labels: {[VOLUME_HELPER_LABEL]: 'data'},
    });
    const stopped = container('stopped-writer', {
      state: 'stopped',
      mounts: [
        {kind: 'volume', source: 'data', destination: '/rw', readOnly: false},
      ],
    });

    assert.deepStrictEqual(findRunningVolumeTarget('data', [ro, rw, helper]), {
      containerId: 'writer',
      mountPath: '/rw',
      readOnly: false,
      helper: false,
    });
    assert.deepStrictEqual(findRunningVolumeTarget('data', [ro, helper]), {
      containerId: 'reader',
      mountPath: '/ro',
      readOnly: true,
      helper: false,
    });
    assert.deepStrictEqual(findRunningVolumeTarget('data', [stopped, helper]), {
      containerId: 'act-vol-data-abc',
      mountPath: HELPER_MOUNT_PATH,
      readOnly: false,
      helper: true,
    });
    assert.strictEqual(findRunningVolumeTarget('data', [stopped]), undefined);
  });

  it('picks a lightweight local POSIX image and skips internal or untagged images', () => {
    const vminit = image('ghcr.io/apple/containerization/vminit:0.54.0');
    const builder = image(
      'ghcr.io/apple/container-builder-shim/builder:0.13.3',
    );
    const untagged = image('docker.io/library/alpine:<none>', 'alpine:<none>');
    const ubuntu = image('docker.io/library/ubuntu:24.04', 'ubuntu:24.04');
    const alpine = image('docker.io/library/alpine:latest', 'alpine:latest');

    assert.strictEqual(
      pickHelperImage([vminit, builder, untagged]),
      DEFAULT_HELPER_IMAGE,
    );
    assert.strictEqual(
      pickHelperImage([vminit, ubuntu]),
      'docker.io/library/ubuntu:24.04',
    );
    assert.strictEqual(
      pickHelperImage([ubuntu, alpine]),
      'docker.io/library/alpine:latest',
    );
  });

  it('builds sanitized helper container names and run arguments', () => {
    const name = volumeHelperName('My_Volume!With@Chars', 'ab12');
    assert.strictEqual(name, 'act-vol-my_volume-with-chars-ab12');
    const args = volumeHelperRunArgs('MyVol', name, 'alpine:latest');
    assert.ok(args.includes('--rm'));
    assert.ok(args.includes('--no-dns'));
    assert.ok(args.includes(`${VOLUME_HELPER_LABEL}=MyVol`));
    assert.ok(args.includes(`MyVol:${HELPER_MOUNT_PATH}`));
  });

  it('joins volume target paths without escaping the mount root', () => {
    assert.strictEqual(volumeTargetPath('/data', '/'), '/data');
    assert.strictEqual(volumeTargetPath('/data', ''), '/data');
    assert.strictEqual(
      volumeTargetPath('/data', '/sub/a.txt'),
      '/data/sub/a.txt',
    );
    assert.strictEqual(
      volumeTargetPath('/data', '../../etc/passwd'),
      '/data/etc/passwd',
    );
  });

  it('detects compressed archive extensions and formats archive names', () => {
    assert.strictEqual(isGzipArchive('/tmp/vol.tar.gz'), true);
    assert.strictEqual(isGzipArchive('/tmp/vol.TGZ'), true);
    assert.strictEqual(isGzipArchive('/tmp/vol.tar'), false);
    assert.strictEqual(volumeArchiveFileName('my/vol:1'), 'my_vol_1.tar.gz');
  });

  it('streams compressed and uncompressed volume archives with merge, replace and atomic rollback', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'act-volfs-test-'));
    try {
      // Fake `container` executable that runs `exec [-i] --uid 0 <id> sh -c <script> sh ...` locally
      const fakeCli = path.join(tmp, 'fake-container');
      writeFileSync(
        fakeCli,
        [
          '#!/bin/sh',
          'shift # exec',
          '[ "$1" = "-i" ] && shift',
          'shift; shift # --uid 0',
          'cid="$1"; shift',
          '[ "$cid" = "fail" ] && { echo "boom" >&2; exit 2; }',
          'exec "$@"',
        ].join('\n'),
      );
      chmodSync(fakeCli, 0o755);

      const srcVol = path.join(tmp, 'src');
      mkdirSync(path.join(srcVol, 'lost+found'), {recursive: true});
      mkdirSync(path.join(srcVol, 'nested', 'lost+found'), {recursive: true});
      writeFileSync(path.join(srcVol, 'lost+found', 'ignore.txt'), 'skip');
      writeFileSync(
        path.join(srcVol, 'nested', 'lost+found', 'keep.txt'),
        'nested',
      );
      writeFileSync(path.join(srcVol, '.secret'), 'top-dot');
      writeFileSync(path.join(srcVol, 'hello.txt'), 'v1');

      const archive = path.join(tmp, 'backup.tar.gz');
      await exportVolumeArchive(
        fakeCli,
        {containerId: 'ok', mountPath: srcVol, readOnly: false, helper: false},
        archive,
      );
      assert.ok(existsSync(archive));

      // A failing export must keep an existing backup file intact
      const sentinel = readFileSync(archive);
      await assert.rejects(
        exportVolumeArchive(
          fakeCli,
          {
            containerId: 'fail',
            mountPath: srcVol,
            readOnly: false,
            helper: false,
          },
          archive,
        ),
        (err: unknown) => err instanceof CliError,
      );
      assert.deepStrictEqual(readFileSync(archive), sentinel);

      // Merge into a destination volume keeps extra files; Replace removes them while keeping root lost+found
      const dstVol = path.join(tmp, 'dst');
      mkdirSync(path.join(dstVol, 'lost+found'), {recursive: true});
      writeFileSync(path.join(dstVol, 'extra.txt'), 'stay');
      writeFileSync(path.join(dstVol, 'hello.txt'), 'old');

      await importVolumeArchive(
        fakeCli,
        {containerId: 'ok', mountPath: dstVol, readOnly: false, helper: false},
        archive,
        {replace: false},
      );
      assert.strictEqual(
        readFileSync(path.join(dstVol, 'hello.txt'), 'utf8'),
        'v1',
      );
      assert.strictEqual(
        readFileSync(path.join(dstVol, 'extra.txt'), 'utf8'),
        'stay',
      );
      assert.strictEqual(
        readFileSync(path.join(dstVol, '.secret'), 'utf8'),
        'top-dot',
      );
      assert.strictEqual(
        readFileSync(
          path.join(dstVol, 'nested', 'lost+found', 'keep.txt'),
          'utf8',
        ),
        'nested',
      );
      assert.strictEqual(
        existsSync(path.join(dstVol, 'lost+found', 'ignore.txt')),
        false,
      );

      await importVolumeArchive(
        fakeCli,
        {containerId: 'ok', mountPath: dstVol, readOnly: false, helper: false},
        archive,
        {replace: true},
      );
      assert.strictEqual(existsSync(path.join(dstVol, 'extra.txt')), false);
      assert.strictEqual(existsSync(path.join(dstVol, 'lost+found')), true);
      assert.strictEqual(
        readFileSync(path.join(dstVol, 'hello.txt'), 'utf8'),
        'v1',
      );

      // An empty volume (only ext4 lost+found) exports a valid empty archive that clears on replace
      const emptyVol = path.join(tmp, 'empty');
      mkdirSync(path.join(emptyVol, 'lost+found'), {recursive: true});
      const emptyArchive = path.join(tmp, 'empty.tar');
      await exportVolumeArchive(
        fakeCli,
        {
          containerId: 'ok',
          mountPath: emptyVol,
          readOnly: false,
          helper: false,
        },
        emptyArchive,
      );
      await importVolumeArchive(
        fakeCli,
        {containerId: 'ok', mountPath: dstVol, readOnly: false, helper: false},
        emptyArchive,
        {replace: true},
      );
      assert.strictEqual(existsSync(path.join(dstVol, 'hello.txt')), false);
      assert.strictEqual(existsSync(path.join(dstVol, 'lost+found')), true);
    } finally {
      rmSync(tmp, {recursive: true, force: true});
    }
  });

  it('holds the helper lease for the whole script and keeps the scripts valid sh', () => {
    for (const script of [
      HELPER_LEASE_SNIPPET,
      HELPER_WATCHDOG_SCRIPT,
      EXPORT_VOLUME_SCRIPT,
      IMPORT_VOLUME_SCRIPT,
      UPLOAD_VOLUME_SCRIPT,
      DOWNLOAD_VOLUME_SCRIPT,
    ]) {
      const check = spawnSync('/bin/sh', ['-n', '-c', script]);
      assert.strictEqual(check.status, 0, check.stderr.toString());
    }
    // Not a single touch at the start, which let the watchdog stop a helper 10 seconds into a long export
    assert.match(HELPER_LEASE_SNIPPET, /while kill -0 \$\$ .*sleep 2; done/);
    // Started from a subshell that exits at once, so the loop is no child of the script's process: BusyBox tar waits
    // for its children after extracting, and an upload or import through an Alpine helper would never end
    assert.match(HELPER_LEASE_SNIPPET, /^\( \( while .* & \)$/m);
    for (const script of [
      EXPORT_VOLUME_SCRIPT,
      IMPORT_VOLUME_SCRIPT,
      UPLOAD_VOLUME_SCRIPT,
      DOWNLOAD_VOLUME_SCRIPT,
    ]) {
      assert.ok(script.includes(HELPER_LEASE_SNIPPET));
    }
    // Uploads come from the Mac, whose owner must not be restored in the volume; a volume archive keeps its owners
    assert.match(UPLOAD_VOLUME_SCRIPT, /tar -xopf - /);
    assert.match(IMPORT_VOLUME_SCRIPT, /tar -xpf - /);
  });

  it('runs a script with the lease loop in the background, which ends with the script', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'act-volfs-lease-'));
    try {
      writeFileSync(path.join(tmp, 'a.txt'), 'data');
      // $2 = 1: the lease loop starts, stays out of stdout and does not keep the process's pipes open
      const run = spawnSync(
        '/bin/sh',
        ['-c', DOWNLOAD_VOLUME_SCRIPT, 'sh', path.join(tmp, 'a.txt'), '1', '0'],
        {timeout: 10_000},
      );
      assert.strictEqual(run.status, 0, run.stderr.toString());
      assert.strictEqual(run.stdout.toString(), 'data');
      assert.ok(existsSync(HELPER_LEASE_FILE));
    } finally {
      rmSync(HELPER_LEASE_FILE, {force: true});
      rmSync(tmp, {recursive: true, force: true});
    }
  });

  it('finds truncated or foreign files before an archive replaces a volume', async () => {
    const tmp = mkdtempSync(path.join(os.tmpdir(), 'act-volfs-validate-'));
    try {
      const src = path.join(tmp, 'src');
      mkdirSync(src);
      writeFileSync(path.join(src, 'big.bin'), Buffer.alloc(200_000, 7));
      writeFileSync(path.join(src, 'a.txt'), 'data');
      const tar = path.join(tmp, 'ok.tar');
      const gz = path.join(tmp, 'ok.tar.gz');
      for (const [flags, file] of [
        ['-cf', tar],
        ['-czf', gz],
      ]) {
        const made = spawnSync('tar', [flags, file, '-C', src, '.']);
        assert.strictEqual(made.status, 0, made.stderr.toString());
      }
      await validateVolumeArchive(tar);
      await validateVolumeArchive(gz);
      // An empty volume exports as zero blocks
      const empty = path.join(tmp, 'empty.tar');
      writeFileSync(empty, Buffer.alloc(1024));
      await validateVolumeArchive(empty);

      const cut = (file: string, name: string) => {
        const data = readFileSync(file);
        const target = path.join(tmp, name);
        writeFileSync(target, data.subarray(0, Math.floor(data.length / 2)));
        return target;
      };
      const junk = path.join(tmp, 'junk.tar');
      writeFileSync(junk, 'not an archive, just text\n'.repeat(100));
      for (const bad of [
        cut(tar, 'cut.tar'),
        cut(gz, 'cut.tar.gz'),
        junk,
        path.join(tmp, 'missing.tar'),
      ]) {
        await assert.rejects(
          validateVolumeArchive(bad),
          (err: unknown) =>
            err instanceof InvalidArchiveError && err.reason.length > 0,
          bad,
        );
      }
    } finally {
      rmSync(tmp, {recursive: true, force: true});
    }
  });
});
