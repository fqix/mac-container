import * as assert from 'assert';
import {chmod, mkdtemp, rm, writeFile} from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import {
  parseForwardingLine,
  portForwardArgs,
  PortForwards,
} from '../../src/services/portForward';

const target = {kubeconfig: '/k/dev.yaml', context: 'dev'};

describe('portForward', () => {
  let dir: string;

  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'pf-test-'));
  });

  after(async () => {
    await rm(dir, {recursive: true, force: true});
  });

  /** A stand-in for kubectl that runs `script` with sh */
  const fake = async (name: string, script: string) => {
    const file = path.join(dir, name);
    await writeFile(file, `#!/bin/sh\n${script}\n`);
    await chmod(file, 0o755);
    return file;
  };

  it('reads the local port kubectl listens on', () => {
    assert.strictEqual(
      parseForwardingLine('Forwarding from 127.0.0.1:54321 -> 80'),
      54321,
    );
    assert.strictEqual(
      parseForwardingLine('Forwarding from [::1]:8080 -> 80'),
      8080,
    );
    assert.strictEqual(
      parseForwardingLine('Handling connection for 8080'),
      undefined,
    );
  });

  it('forwards to pods and services, with any free local port by default', () => {
    assert.deepStrictEqual(
      portForwardArgs({
        cluster: 'dev',
        resource: 'services',
        namespace: 'n',
        name: 'web',
        remotePort: 80,
      }),
      ['port-forward', '--namespace', 'n', 'service/web', ':80'],
    );
    assert.deepStrictEqual(
      portForwardArgs({
        cluster: 'dev',
        resource: 'pods',
        namespace: 'n',
        name: 'p',
        remotePort: 80,
        localPort: 8080,
      })[3],
      'pod/p',
    );
  });

  it('resolves once kubectl listens and forgets a stopped forward', async () => {
    const kubectl = await fake(
      'listening',
      'echo "Forwarding from 127.0.0.1:43210 -> 80"\necho "Forwarding from [::1]:43210 -> 80"\nexec sleep 30',
    );
    const forwards = new PortForwards();
    let changes = 0;
    forwards.on('change', () => changes++);
    let exits = 0;
    forwards.on('exit', () => exits++);
    const forward = await forwards.start(kubectl, target, {
      cluster: 'dev',
      resource: 'pods',
      namespace: 'n',
      name: 'p',
      remotePort: 80,
    });
    assert.strictEqual(forward.localPort, 43210);
    assert.deepStrictEqual(forwards.of('dev'), [forward]);
    assert.deepStrictEqual(forwards.of('other'), []);
    forwards.stop(forward.id);
    assert.deepStrictEqual(forwards.all, []);
    await new Promise(resolve => setTimeout(resolve, 100));
    assert.strictEqual(changes, 2);
    // Stopped on purpose: not reported as a failure
    assert.strictEqual(exits, 0);
  });

  it('rejects with kubectl’s error when it exits before listening', async () => {
    const kubectl = await fake(
      'failing',
      'echo "error: services \\"nope\\" not found" >&2\nexit 1',
    );
    await assert.rejects(
      new PortForwards().start(kubectl, target, {
        cluster: 'dev',
        resource: 'services',
        namespace: 'n',
        name: 'nope',
        remotePort: 80,
      }),
      /services "nope" not found/,
    );
  });

  it('reports a forward that ends on its own', async () => {
    const kubectl = await fake(
      'ending',
      'echo "Forwarding from 127.0.0.1:43211 -> 80"\nsleep 0.2\necho "lost connection to pod" >&2\nexit 1',
    );
    const forwards = new PortForwards();
    const ended = new Promise<string>(resolve =>
      forwards.on('exit', (_forward, stderr: string) => resolve(stderr)),
    );
    await forwards.start(kubectl, target, {
      cluster: 'dev',
      resource: 'pods',
      namespace: 'n',
      name: 'p',
      remotePort: 80,
    });
    assert.strictEqual(await ended, 'lost connection to pod');
    assert.deepStrictEqual(forwards.all, []);
  });
});
