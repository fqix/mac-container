import * as assert from 'assert';
import {execFileSync} from 'child_process';

import type {ContainerSummary} from '../../src/models/types';
import {
  alwaysPulled,
  apiHost,
  CLUSTER_LABEL,
  controlPlaneName,
  ENDPOINT_LABEL,
  imageImportArgs,
  isClusterNode,
  joinArgs,
  kindnetManifestPath,
  kubeadmConfig,
  memoryMib,
  networkGateway,
  nextWorkerIndex,
  NODE_BOOT_SCRIPT,
  nodeRunArgs,
  pickApiPort,
  pruneArgs,
  readyNodeCount,
  restartableClusters,
  rewriteKubeconfig,
  ROLE_LABEL,
  splitEndpoint,
  usedHostPorts,
  VERSION_LABEL,
  workerName,
} from '../../src/services/restartableCluster';
import {DEFAULT_NODE_IMAGE as NODE_IMAGE} from '../../src/services/nodeImages';

function container(
  id: string,
  state: string,
  labels: Record<string, string> = {},
  extra: Partial<ContainerSummary> = {},
): ContainerSummary {
  return {
    id,
    image: NODE_IMAGE,
    state: state as ContainerSummary['state'],
    command: '/bin/sh',
    networks: ['default'],
    ports: [],
    publishedPorts: [],
    mounts: [],
    labels,
    builder: false,
    ...extra,
  };
}

const node = (
  cluster: string,
  id: string,
  role: string,
  state: string,
  extra: Partial<ContainerSummary> = {},
  labels: Record<string, string> = {},
) =>
  container(
    id,
    state,
    {[CLUSTER_LABEL]: cluster, [ROLE_LABEL]: role, ...labels},
    extra,
  );

describe('restartableCluster', () => {
  it('names nodes and the API host after the cluster', () => {
    assert.strictEqual(controlPlaneName('dev'), 'dev-control-plane');
    assert.strictEqual(workerName('dev', 2), 'dev-worker-2');
    assert.strictEqual(apiHost('dev'), 'dev-api');
  });

  it('runs the control plane like the cluster plugin, published on the gateway', () => {
    const args = nodeRunArgs({
      cluster: 'dev',
      role: 'control-plane',
      cpus: 2,
      memory: '4g',
      endpoint: '192.168.64.1:6550',
      kubernetesVersion: 'v1.35.5',
      image: NODE_IMAGE,
    });
    const value = (flag: string) => args[args.indexOf(flag) + 1];
    assert.deepStrictEqual(args.slice(0, 4), [
      'run',
      '--detach',
      '--name',
      'dev-control-plane',
    ]);
    assert.strictEqual(value('--cap-add'), 'ALL');
    assert.ok(args.includes('--rosetta'));
    assert.strictEqual(value('--masked-path'), 'NONE');
    assert.strictEqual(value('--read-only-path'), 'NONE');
    assert.strictEqual(value('--publish'), '192.168.64.1:6550:6443');
    assert.strictEqual(value('--entrypoint'), '/bin/sh');
    const labels = args.filter((_, i) => args[i - 1] === '--label');
    assert.deepStrictEqual(labels, [
      `${CLUSTER_LABEL}=dev`,
      `${ROLE_LABEL}=control-plane`,
      `${ENDPOINT_LABEL}=192.168.64.1:6550`,
      `${VERSION_LABEL}=v1.35.5`,
    ]);
    const env = args.filter((_, i) => args[i - 1] === '--env');
    assert.deepStrictEqual(env, [
      'MC_ROLE=control-plane',
      'MC_API_HOST=dev-api',
    ]);
    // The image, then the boot script with systemd as its "$@"
    const image = args.indexOf(NODE_IMAGE);
    assert.deepStrictEqual(args.slice(image + 1), [
      '-c',
      NODE_BOOT_SCRIPT,
      'sh',
      '/sbin/init',
    ]);
  });

  it('runs workers without a published port', () => {
    const args = nodeRunArgs({
      cluster: 'dev',
      role: 'worker',
      index: 3,
      cpus: 1,
      memory: '2g',
      image: 'kindest/node:v1.34.0',
    });
    assert.strictEqual(args[args.indexOf('--name') + 1], 'dev-worker-3');
    assert.strictEqual(args[args.indexOf('-c') - 1], 'kindest/node:v1.34.0');
    assert.ok(!args.includes('--publish'));
    assert.throws(() =>
      nodeRunArgs({
        cluster: 'dev',
        role: 'control-plane',
        cpus: 1,
        memory: '1g',
        image: NODE_IMAGE,
      }),
    );
  });

  it('boots through the gateway and repairs the control plane address', () => {
    assert.match(NODE_BOOT_SCRIPT, /GATEWAY=\$\(ip -4 route show default/);
    assert.match(NODE_BOOT_SCRIPT, /\/var\/lib\/kubelet\/pods\/\*\/etc-hosts/);
    assert.match(
      NODE_BOOT_SCRIPT,
      /sed -i "s#\\b\$\{OLD_RE\}\\b#\$\{CURRENT_IP\}#g"/,
    );
    assert.match(
      NODE_BOOT_SCRIPT,
      /kubeadm init phase certs apiserver --config \/etc\/kubernetes\/kubeadm-config\.yaml/,
    );
    assert.match(NODE_BOOT_SCRIPT, /exec "\$@"\n$/);
  });

  it('falls back to legacy iptables before the MSS rules', () => {
    const probe = NODE_BOOT_SCRIPT.indexOf(
      'if ! /usr/sbin/iptables-nft -t mangle -S',
    );
    const rules = NODE_BOOT_SCRIPT.indexOf('/usr/sbin/iptables -t mangle -C');
    assert.ok(probe >= 0 && probe < rules);
    assert.match(
      NODE_BOOT_SCRIPT,
      /update-alternatives --set iptables \/usr\/sbin\/iptables-legacy\n.*update-alternatives --set ip6tables \/usr\/sbin\/ip6tables-legacy\n/,
    );
    execFileSync('sh', ['-n', '-c', NODE_BOOT_SCRIPT]);
  });

  it('writes a kubeadm configuration with the API host as endpoint', () => {
    const config = kubeadmConfig({
      cluster: 'dev',
      advertiseAddress: '192.168.64.12',
      kubernetesVersion: 'v1.35.5',
      endpoint: '192.168.64.1:6550',
    });
    assert.match(config, /advertiseAddress: 192\.168\.64\.12\n/);
    assert.match(config, /kubernetesVersion: v1\.35\.5\n/);
    assert.match(config, /controlPlaneEndpoint: dev-api:6550\n/);
    assert.match(
      config,
      /certSANs:\n {2}- 127\.0\.0\.1\n {2}- dev-api\n {2}- 192\.168\.64\.1\n/,
    );
    assert.match(config, /podSubnet: 10\.244\.0\.0\/16/);
  });

  it('splits endpoints', () => {
    assert.deepStrictEqual(splitEndpoint('192.168.64.1:6550'), [
      '192.168.64.1',
      '6550',
    ]);
  });

  it('numbers a new worker past every one there is', () => {
    assert.strictEqual(nextWorkerIndex('dev', ['dev-control-plane']), 1);
    assert.strictEqual(
      nextWorkerIndex('dev', [
        'dev-worker-1',
        'dev-worker-10',
        // Other clusters and containers
        'dev-worker-x-worker-30',
        'dev-2-worker-40',
        'dev-worker-50a',
      ]),
      11,
    );
  });

  it('reads memory sizes, which need a unit', () => {
    assert.strictEqual(memoryMib('4g'), 4096);
    assert.strictEqual(memoryMib(' 1536M '), 1536);
    for (const size of ['', '4', '0g', '1.5g', '4gb', '-1g']) {
      assert.strictEqual(memoryMib(size), undefined, size);
    }
  });

  it('imports images from stdin with the snapshotter of the kubelet', () => {
    const args = imageImportArgs('dev-worker-1');
    assert.deepStrictEqual(args.slice(0, 4), [
      'exec',
      '--interactive',
      'dev-worker-1',
      'ctr',
    ]);
    assert.ok(args.includes('--local'));
    assert.strictEqual(args[args.indexOf('--snapshotter') + 1], 'native');
    assert.strictEqual(args[args.length - 1], '-');
  });

  it('knows which images Kubernetes pulls on every start', () => {
    for (const reference of ['app', 'app:latest', 'localhost:5000/team/app']) {
      assert.ok(alwaysPulled(reference), reference);
    }
    for (const reference of [
      'app:v1',
      'localhost:5000/app:latest-arm',
      'app@sha256:abc',
      'app:latest@sha256:abc',
    ]) {
      assert.ok(!alwaysPulled(reference), reference);
    }
  });

  it('adds the preflight and CRI flags to the printed join command', () => {
    const args = joinArgs(
      'kubeadm join dev-api:6550 --token abc.def --discovery-token-ca-cert-hash sha256:0123 \n',
    );
    assert.ok(args);
    assert.deepStrictEqual(args.slice(0, 7), [
      'kubeadm',
      'join',
      'dev-api:6550',
      '--token',
      'abc.def',
      '--discovery-token-ca-cert-hash',
      'sha256:0123',
    ]);
    assert.ok(args.includes('--ignore-preflight-errors'));
    assert.strictEqual(
      args[args.indexOf('--cri-socket') + 1],
      'unix:///run/containerd/containerd.sock',
    );
    assert.strictEqual(joinArgs('error: something'), undefined);
  });

  it('points the admin kubeconfig at the published port and names it after the cluster', () => {
    const admin = `apiVersion: v1
clusters:
- cluster:
    certificate-authority-data: Q0E=
    server: https://dev-api:6550
  name: kubernetes
contexts:
- context:
    cluster: kubernetes
    user: kubernetes-admin
  name: kubernetes-admin@kubernetes
current-context: kubernetes-admin@kubernetes
kind: Config
preferences: {}
users:
- name: kubernetes-admin
  user:
    client-certificate-data: Q0VSVA==
    client-key-data: S0VZ
`;
    assert.strictEqual(
      rewriteKubeconfig(admin, 'dev', '192.168.64.1:6550'),
      `apiVersion: v1
clusters:
- cluster:
    certificate-authority-data: Q0E=
    server: https://192.168.64.1:6550
  name: dev
contexts:
- context:
    cluster: dev
    user: dev
  name: dev
current-context: dev
kind: Config
preferences: {}
users:
- name: dev
  user:
    client-certificate-data: Q0VSVA==
    client-key-data: S0VZ
`,
    );
  });

  it('groups labelled containers into clusters with their state', () => {
    const containers = [
      container('web', 'running'),
      node('dev', 'dev-worker-10', 'worker', 'running', {
        ipv4: '192.168.64.14',
      }),
      node('dev', 'dev-worker-2', 'worker', 'stopped'),
      node(
        'dev',
        'dev-control-plane',
        'control-plane',
        'running',
        {
          ipv4: '192.168.64.12',
          createdAt: '2026-12-02T11:00:00Z',
          publishedPorts: [
            {
              hostAddress: '192.168.64.1',
              hostPort: 6550,
              containerPort: 6443,
              proto: 'tcp',
            },
          ],
        },
        {
          [ENDPOINT_LABEL]: '192.168.64.1:6550',
          [VERSION_LABEL]: 'v1.35.5',
        },
      ),
      node('alpha', 'alpha-control-plane', 'control-plane', 'stopped'),
    ];
    const clusters = restartableClusters(containers);
    assert.deepStrictEqual(
      clusters.map(c => [c.name, c.state]),
      [
        ['alpha', 'stopped'],
        ['dev', 'degraded'],
      ],
    );
    const dev = clusters[1];
    assert.strictEqual(dev.kind, 'restartable');
    assert.strictEqual(dev.endpoint, '192.168.64.1:6550');
    assert.strictEqual(dev.kubernetesVersion, 'v1.35.5');
    assert.strictEqual(dev.createdAt, '2026-12-02T11:00:00Z');
    // Control plane first, then workers in numeric order
    assert.deepStrictEqual(
      dev.nodes.map(n => [n.name, n.roles[0], n.status, n.addresses[0]]),
      [
        ['dev-control-plane', 'control-plane', 'running', '192.168.64.12'],
        ['dev-worker-2', 'worker', 'stopped', undefined],
        ['dev-worker-10', 'worker', 'running', '192.168.64.14'],
      ],
    );
    assert.deepStrictEqual(dev.nodes[0].ports, ['192.168.64.1:6550->6443']);
    assert.ok(isClusterNode(containers[1]));
    assert.ok(!isClusterNode(containers[0]));
    assert.deepStrictEqual(
      restartableClusters([
        node('x', 'x-control-plane', 'control-plane', 'running'),
      ])[0].state,
      'running',
    );
  });

  it('picks the first API port nothing uses', async () => {
    const used = usedHostPorts([
      container(
        'a',
        'stopped',
        {},
        {
          publishedPorts: [
            {
              hostAddress: '0.0.0.0',
              hostPort: 6550,
              containerPort: 80,
              proto: 'tcp',
            },
          ],
        },
      ),
    ]);
    assert.deepStrictEqual([...used], [6550]);
    const port = await pickApiPort(used, async p => p !== 6551);
    assert.strictEqual(port, 6552);
    assert.strictEqual(
      await pickApiPort(new Set(), async () => false),
      undefined,
    );
  });

  it('finds the kindnet manifest of the installed plugin', () => {
    assert.strictEqual(
      kindnetManifestPath('/opt/homebrew/Cellar/container/1.7.1_3'),
      '/opt/homebrew/Cellar/container/1.7.1_3/libexec/container/plugins/cluster/resources/kindnet.yaml',
    );
  });

  it('reads the gateway of the default network', () => {
    const inspect = JSON.stringify([
      {
        id: 'default',
        status: {ipv4Gateway: '192.168.64.1', ipv4Subnet: '192.168.64.0/24'},
      },
    ]);
    assert.strictEqual(networkGateway(inspect), '192.168.64.1');
    assert.strictEqual(networkGateway('[{"status": {}}]'), undefined);
  });

  it('prunes around the stopped nodes of restartable clusters', () => {
    const web = container('web', 'stopped');
    const db = container('db', 'running');
    const cp = node('dev', 'dev-control-plane', 'control-plane', 'stopped');
    // No stopped node: the CLI's own prune
    assert.deepStrictEqual(pruneArgs([web, db]), ['prune']);
    assert.deepStrictEqual(pruneArgs([web, db, {...cp, state: 'running'}]), [
      'prune',
    ]);
    // A stopped node: delete the other stopped containers by ID, or nothing
    assert.deepStrictEqual(pruneArgs([web, db, cp]), ['delete', 'web']);
    assert.strictEqual(pruneArgs([db, cp]), undefined);
    // Only stopped containers, as `container prune`: not one that is still stopping
    const stopping = container('job', 'stopping');
    assert.deepStrictEqual(pruneArgs([web, stopping, cp]), ['delete', 'web']);
    assert.deepStrictEqual(pruneArgs([stopping, {...cp, state: 'stopping'}]), [
      'prune',
    ]);
  });

  it('counts Ready nodes', () => {
    const out = `dev-control-plane   Ready      control-plane   5m   v1.35.5
dev-worker-1        NotReady   <none>          4m   v1.35.5
dev-worker-2        Ready      <none>          4m   v1.35.5
dev-worker-3        Ready,SchedulingDisabled   <none>   4m   v1.35.5
dev-worker-4        NotReady,SchedulingDisabled   <none>   4m   v1.35.5
`;
    assert.strictEqual(readyNodeCount(out), 3);
    assert.strictEqual(readyNodeCount(''), 0);
  });
});
