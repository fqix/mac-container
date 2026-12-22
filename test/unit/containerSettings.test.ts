import * as assert from 'assert';
import {mkdtemp, rm, writeFile} from 'fs/promises';
import * as net from 'net';
import * as path from 'path';

import {
  AUTO_REMOVE_LABEL,
  buildRunArgs,
  EMPTY_SETTINGS,
  INIT_IMAGE_LABEL,
  mergeEnv,
  occupiedSocketPaths,
  parseDotEnv,
  settingsFromConfig,
  sizeSpec,
  validateSettings,
} from '../../src/services/containerSettings';
import {buildRecreateArgs} from '../../src/services/recreate';

describe('container settings', () => {
  it('edits the advanced settings a container was created with', () => {
    const config = {
      id: 'web',
      image: {reference: 'alpine'},
      initProcess: {executable: 'sh', arguments: []},
      ssh: true,
      readOnly: true,
      capAdd: ['CAP_NET_ADMIN'],
      dns: {nameservers: ['1.1.1.1'], domain: 'lan', searchDomains: ['a.lan']},
      publishedSockets: [
        {hostPath: {path: '/tmp/a.sock'}, containerPath: '/run/a.sock'},
      ],
    };
    const settings = settingsFromConfig(config, [], []);
    assert.deepStrictEqual(
      [
        settings.ssh,
        settings.readOnly,
        settings.rosetta,
        settings.capAdd,
        settings.dns,
        settings.sockets,
      ],
      [
        true,
        true,
        false,
        ['CAP_NET_ADMIN'],
        ['1.1.1.1'],
        ['/tmp/a.sock:/run/a.sock'],
      ],
    );
    const count = (args: string[], flag: string) =>
      args.filter(a => a === flag).length;
    // Unchanged: each flag once, and the parts of DNS the form does not show
    const same = buildRecreateArgs(config, settings, {start: true});
    for (const flag of [
      '--ssh',
      '--read-only',
      '--cap-add',
      '--dns',
      '--dns-domain',
      '--dns-search',
      '--publish-socket',
    ]) {
      assert.strictEqual(count(same, flag), 1, flag);
    }
    // Turned off in the form
    const off = buildRecreateArgs(
      config,
      {
        ...settings,
        ssh: false,
        readOnly: false,
        capAdd: [],
        dns: [],
        sockets: [],
      },
      {start: true},
    );
    for (const flag of [
      '--ssh',
      '--read-only',
      '--cap-add',
      '--dns',
      '--publish-socket',
    ]) {
      assert.strictEqual(count(off, flag), 0, flag);
    }
    // --no-dns stays until name servers are added
    const noDns = {...config, dns: null};
    const none = settingsFromConfig(noDns, [], []);
    assert.strictEqual(
      count(buildRecreateArgs(noDns, none, {start: true}), '--no-dns'),
      1,
    );
    const added = buildRecreateArgs(
      noDns,
      {...none, dns: ['9.9.9.9']},
      {start: true},
    );
    assert.strictEqual(count(added, '--no-dns'), 0);
    assert.strictEqual(count(added, '--dns'), 1);
  });

  it('finds files a published socket would replace', async () => {
    // A short path: a socket's is limited to 104 bytes
    const dir = await mkdtemp('/tmp/act-');
    const file = path.join(dir, 'notes.txt');
    const socket = path.join(dir, 'old.sock');
    await writeFile(file, 'keep');
    const server = net.createServer();
    await new Promise<void>(resolve => server.listen(socket, resolve));
    try {
      assert.deepStrictEqual(
        await occupiedSocketPaths([
          `${file}:/run/a.sock`,
          `${socket}:/run/b.sock`,
          `${dir}/new.sock:/run/c.sock`,
          `${dir}:/run/d.sock`,
        ]),
        [file, dir],
      );
    } finally {
      server.close();
      await rm(dir, {recursive: true, force: true});
    }
  });

  it('checks capabilities, DNS servers and published sockets', () => {
    const reasons = (patch: Partial<typeof EMPTY_SETTINGS>) =>
      validateSettings({...EMPTY_SETTINGS, ...patch}).map(p => p.reason);
    assert.deepStrictEqual(
      reasons({
        capAdd: ['ALL', 'cap_net_raw'],
        dns: ['1.1.1.1', '::1'],
        sockets: ['/tmp/a b.sock:/run/a.sock'],
      }),
      [],
    );
    assert.deepStrictEqual(reasons({capDrop: ['NET-RAW']}), ['capability']);
    assert.deepStrictEqual(reasons({dns: ['dns.example']}), ['dns']);
    for (const socket of ['/a', 'a:/b', '/a:b', '/a:/b:/c']) {
      assert.deepStrictEqual(reasons({sockets: [socket]}), ['socket'], socket);
    }
  });

  it('builds run arguments for every form field', () => {
    const args = buildRunArgs({
      image: 'alpine',
      name: 'web',
      command: 'echo hi && sleep 1',
      settings: {
        ports: [
          {
            hostAddress: '127.0.0.1',
            hostPort: 8080,
            containerPort: 80,
            proto: 'tcp',
          },
        ],
        mounts: [
          {
            kind: 'volume',
            source: 'data',
            destination: '/data',
            readOnly: true,
          },
        ],
        env: ['A=1', 'B'],
        networks: ['backend'],
        cpus: '2',
        memory: '512M',
        shmSize: '256M',
        user: '1000:1000',
        workdir: '/app',
        ssh: true,
        rosetta: true,
        readOnly: true,
        useInit: true,
        virtualization: true,
        capAdd: ['NET_ADMIN', 'CAP_SYS_PTRACE'],
        capDrop: ['MKNOD'],
        dns: ['1.1.1.1', '2606:4700:4700::1111'],
        sockets: ['/tmp/a.sock:/run/a.sock'],
      },
      run: {autoRemove: true, initImage: ' registry.local/vminit:1 '},
    });
    assert.deepStrictEqual(args, [
      'run',
      '--detach',
      '--name',
      'web',
      '--rm',
      '--label',
      'apple-container-tools.run.auto-remove=true',
      '--init-image',
      'registry.local/vminit:1',
      '--label',
      'apple-container-tools.run.init-image=registry.local/vminit:1',
      '--env',
      'A=1',
      '--env',
      'B',
      '--workdir',
      '/app',
      '--user',
      '1000:1000',
      '--cpus',
      '2',
      '--memory',
      '512M',
      '--shm-size',
      '256M',
      '--network',
      'backend',
      '--publish',
      '127.0.0.1:8080:80/tcp',
      '--volume',
      'data:/data:ro',
      '--ssh',
      '--rosetta',
      '--read-only',
      '--init',
      '--virtualization',
      '--cap-add',
      'NET_ADMIN',
      '--cap-add',
      'CAP_SYS_PTRACE',
      '--cap-drop',
      'MKNOD',
      '--dns',
      '1.1.1.1',
      '--dns',
      '2606:4700:4700::1111',
      '--publish-socket',
      '/tmp/a.sock:/run/a.sock',
      '--entrypoint',
      '/bin/sh',
      'alpine',
      '-c',
      'echo hi && sleep 1',
    ]);
    assert.deepStrictEqual(
      buildRunArgs({
        image: 'alpine',
        name: '',
        command: '',
        settings: EMPTY_SETTINGS,
      }),
      ['run', '--detach', 'alpine'],
    );
  });

  it('reads the editable settings back from an inspect configuration', () => {
    const config = {
      id: 'c',
      image: {reference: 'alpine'},
      initProcess: {
        environment: ['PATH=/bin'],
        workingDirectory: '/srv',
        user: {id: {uid: 1000, gid: 100}},
        executable: 'sleep',
        arguments: ['9'],
      },
      resources: {cpus: 2, memoryInBytes: 2 * 1024 ** 3},
      networks: [{network: 'default'}, {network: 'backend'}],
      shmSize: 128 * 1024 ** 2,
    };
    const settings = settingsFromConfig(config, [], []);
    assert.deepStrictEqual(settings, {
      ...EMPTY_SETTINGS,
      ports: [],
      mounts: [],
      env: ['PATH=/bin'],
      networks: ['default', 'backend'],
      cpus: '2',
      memory: '2048M',
      shmSize: '128M',
      user: '1000:100',
      workdir: '/srv',
    });
    // Editing keeps /dev/shm: recreating used to drop --shm-size
    assert.ok(
      buildRecreateArgs(config, settings, {start: true})
        .join(' ')
        .includes('--shm-size 128M'),
    );
    // Unchanged settings recreate the same process
    const args = buildRecreateArgs(config, settings, {start: true});
    assert.deepStrictEqual(args.slice(-4), [
      '--entrypoint',
      'sleep',
      'alpine',
      '9',
    ]);
    assert.ok(args.join(' ').includes('--user 1000:100'));
    // Edited settings replace the originals
    const edited = buildRecreateArgs(
      config,
      {...settings, env: ['PATH=/bin', 'DEBUG=1'], memory: '1G', networks: []},
      {start: true},
    );
    const pairs = (flag: string) =>
      edited.flatMap((a, i) => (a === flag ? [edited[i + 1]] : []));
    assert.deepStrictEqual(pairs('--env'), ['PATH=/bin', 'DEBUG=1']);
    assert.deepStrictEqual(pairs('--memory'), ['1G']);
    assert.deepStrictEqual(pairs('--network'), []);
  });

  it('keeps masked and read-only paths when recreating a container', () => {
    const base = {
      id: 'c',
      image: {reference: 'ubuntu'},
      initProcess: {executable: 'sleep', arguments: ['9']},
    };
    const flags = (config: Record<string, unknown>) => {
      const args = buildRecreateArgs(
        config,
        settingsFromConfig(config, [], []),
        {
          start: true,
        },
      );
      const values = (flag: string) =>
        args.flatMap((a, i) => (a === flag ? [args[i + 1]] : []));
      return {
        masked: values('--masked-path'),
        readOnly: values('--read-only-path'),
      };
    };
    // As inspect shows them (container 1.7.1): absent for the defaults
    assert.deepStrictEqual(flags(base), {masked: [], readOnly: []});
    // The defaults plus an addition: NONE, then the whole list, rebuilds it exactly
    assert.deepStrictEqual(
      flags({
        ...base,
        maskedPaths: ['/proc/kcore', '/etc/hostname'],
        readonlyPaths: ['/proc/sys', '/opt'],
      }),
      {
        masked: ['NONE', '/proc/kcore', '/etc/hostname'],
        readOnly: ['NONE', '/proc/sys', '/opt'],
      },
    );
    // After NONE: an empty list
    assert.deepStrictEqual(
      flags({...base, maskedPaths: [], readonlyPaths: []}),
      {
        masked: ['NONE'],
        readOnly: ['NONE'],
      },
    );
  });

  it('keeps --rm and --init-image from the run form when recreating', () => {
    // buildRunArgs records them as labels, which inspect shows and recreating keeps
    const config = {
      id: 'c',
      image: {reference: 'ubuntu'},
      initProcess: {executable: 'sleep', arguments: ['9']},
      labels: {
        [AUTO_REMOVE_LABEL]: 'true',
        [INIT_IMAGE_LABEL]: 'registry.local/vminit:1',
      },
    };
    const args = buildRecreateArgs(config, settingsFromConfig(config, [], []), {
      start: false,
    });
    assert.strictEqual(args[0], 'create');
    assert.ok(args.includes('--rm'));
    assert.strictEqual(
      args[args.indexOf('--init-image') + 1],
      'registry.local/vminit:1',
    );
    // A container without them gets neither
    const plain = buildRecreateArgs(
      {...config, labels: {}},
      settingsFromConfig(config, [], []),
      {start: true},
    );
    assert.ok(!plain.includes('--rm') && !plain.includes('--init-image'));
  });

  it('writes shared memory sizes back as --shm-size takes them', () => {
    assert.strictEqual(sizeSpec(64 * 1024 ** 2), '64M');
    assert.strictEqual(sizeSpec(65536 * 1024 + 4096), '65540K');
    assert.strictEqual(sizeSpec(undefined), '');
    assert.strictEqual(sizeSpec(0), '');
    const problems = (shmSize: string) =>
      validateSettings({...EMPTY_SETTINGS, shmSize}).map(p => p.reason);
    assert.deepStrictEqual(problems('64M'), []);
    assert.deepStrictEqual(problems('1g'), []);
    // A bare number or an unknown unit is refused
    assert.deepStrictEqual(problems('64'), ['shmSize']);
    assert.deepStrictEqual(problems('12x'), ['shmSize']);
  });

  it('parses .env files', () => {
    const text = [
      '# comment',
      '',
      'export TOKEN=abc',
      'URL="http://x/?a=1#frag"',
      "SINGLE='keep $HOME'",
      'MULTI="line1\\nline2"',
      'PLAIN=value # trailing comment',
      'EMPTY=',
      'not a pair',
    ].join('\r\n');
    assert.deepStrictEqual(parseDotEnv(text), [
      'TOKEN=abc',
      'URL=http://x/?a=1#frag',
      'SINGLE=keep $HOME',
      'MULTI=line1\nline2',
      'PLAIN=value',
      'EMPTY=',
    ]);
  });

  it('merges environment entries by key', () => {
    assert.deepStrictEqual(mergeEnv(['A=1', 'B=2'], ['B=3', 'C=4']), [
      'A=1',
      'B=3',
      'C=4',
    ]);
  });

  it('validates names, environment, resources and the working directory', () => {
    const problems = validateSettings(
      {
        ...EMPTY_SETTINGS,
        env: ['GOOD=1', '1BAD=2', 'BARE'],
        cpus: '0',
        memory: '1.5G',
        workdir: 'relative',
      },
      '-bad',
      10,
    );
    assert.deepStrictEqual(
      problems.map(p => `${p.section}[${p.index}] ${p.reason}`),
      [
        'name[0] name',
        'env[1] envName',
        'resources[0] cpus',
        'resources[1] memory',
        'process[0] workdir',
      ],
    );
    assert.deepStrictEqual(
      validateSettings(
        {...EMPTY_SETTINGS, cpus: '10', memory: '2g', workdir: '/app'},
        '',
        10,
      ),
      [],
    );
    // container run refuses more CPUs than the host has cores
    assert.deepStrictEqual(
      validateSettings({...EMPTY_SETTINGS, cpus: '11'}, undefined, 10).map(
        p => p.reason,
      ),
      ['cpus'],
    );
  });
});
