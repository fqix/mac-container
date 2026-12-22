// Restartable Kubernetes clusters (src/services/restartableCluster.ts): creating, starting, stopping and deleting
// them. Creating and starting run as a task terminal with one line per step, since they wait for the cluster.

import {existsSync} from 'fs';
import {mkdtemp, readFile, rm} from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import * as vscode from 'vscode';

import type {ClusterSummary} from '../models/types';
import type {ContainerCli} from '../services/cli';
import {
  alwaysPulled,
  CLUSTER_LABEL,
  controlPlaneName,
  CONTROL_PLANE,
  DEFAULT_SIZES,
  FIRST_API_PORT,
  imageImportArgs,
  LAST_API_PORT,
  joinArgs,
  KUBEADM_CONFIG,
  kindnetManifestPath,
  kubeadmConfig,
  networkGateway,
  NODE_KUBECTL,
  NODE_PREP_SCRIPT,
  nodeRunArgs,
  pickApiPort,
  PREFLIGHT_IGNORE,
  readyNodeCount,
  restartableClusters,
  STORAGE_MANIFEST,
  usedHostPorts,
  WORKER,
  workerName,
} from '../services/restartableCluster';
import {
  imageKubernetesVersion,
  isSupportedKubernetesVersion,
  MIN_KUBERNETES_MINOR,
} from '../services/nodeImages';
import {describeError} from '../utils/i18n';
import {formatElapsed} from '../utils/steps';
import {StepTerminal} from '../ui/stepTerminal';
import {CommandContext, register, withProgress} from './common';

const SECOND = 1000;
const POLL_MS = 3 * SECOND;
const REPORT_MS = 15 * SECOND;

/** Whether a CLI call succeeds; for readiness probes */
const succeeds = (cli: ContainerCli, args: string[]) =>
  cli.run(args, {timeoutMs: 30 * SECOND}).then(
    () => true,
    () => false,
  );

/** Polls `ready` until it is true, writing a waiting line every 15 s; stops when the user stops the task */
async function waitFor(
  terminal: StepTerminal,
  what: string,
  timeoutMs: number,
  ready: () => Promise<boolean>,
): Promise<void> {
  const started = Date.now();
  let reported = started;
  while (!(await ready())) {
    if (terminal.stopped) {
      throw new vscode.CancellationError();
    }
    const now = Date.now();
    if (now - started >= timeoutMs) {
      throw new Error(
        vscode.l10n.t(
          'Timed out after {0}: {1}',
          formatElapsed(timeoutMs),
          what,
        ),
      );
    }
    if (now - reported >= REPORT_MS) {
      terminal.writeLine(`   ${what} (${formatElapsed(now - started)})`);
      reported = now;
    }
    await new Promise(resolve => setTimeout(resolve, POLL_MS));
  }
}

/** containerd answers once systemd has booted the node */
const booted = (cli: ContainerCli, node: string) =>
  succeeds(cli, [
    'exec',
    node,
    'test',
    '-S',
    '/run/containerd/containerd.sock',
  ]);

/** Waits until the API server answers, every node is Ready and CoreDNS is Ready */
async function waitForCluster(
  cli: ContainerCli,
  terminal: StepTerminal,
  controlPlane: string,
  nodeCount: number,
): Promise<void> {
  const kubectl = ['exec', controlPlane, ...NODE_KUBECTL];
  await waitFor(
    terminal,
    vscode.l10n.t('Waiting for the API server'),
    240 * SECOND,
    () => succeeds(cli, [...kubectl, 'get', '--raw', '/readyz']),
  );
  await waitFor(
    terminal,
    vscode.l10n.t('Waiting for {0} nodes to be Ready', String(nodeCount)),
    300 * SECOND,
    async () => {
      try {
        const out = await cli.run([...kubectl, 'get', 'nodes', '--no-headers']);
        return readyNodeCount(out) >= nodeCount;
      } catch {
        return false;
      }
    },
  );
  await waitFor(
    terminal,
    vscode.l10n.t('Waiting for CoreDNS'),
    180 * SECOND,
    () =>
      succeeds(cli, [
        ...kubectl,
        '-n',
        'kube-system',
        'wait',
        '--for=condition=Ready',
        'pod',
        '-l',
        'k8s-app=kube-dns',
        '--timeout=5s',
      ]),
  );
}

async function runStep(
  terminal: StepTerminal,
  cli: ContainerCli,
  label: string,
  args: string[],
): Promise<void> {
  const code = await terminal.run(label, await cli.executable(), args);
  if (code !== 0) {
    throw new Error(
      vscode.l10n.t('exit code {0}', String(code ?? '?')) + `: ${label}`,
    );
  }
}

/** Starts a node container and waits until it booted */
async function startNode(
  cli: ContainerCli,
  terminal: StepTerminal,
  args: string[],
  node: string,
): Promise<void> {
  await cli.run(args, {timeoutMs: 300 * SECOND});
  await waitFor(
    terminal,
    vscode.l10n.t('Waiting for {0} to boot', node),
    240 * SECOND,
    () => booted(cli, node),
  );
}

const unsupportedVersion = (version: string) =>
  vscode.l10n.t(
    'Kubernetes {0} is not supported: restartable clusters need v1.{1} or later.',
    version,
    String(MIN_KUBERNETES_MINOR),
  );

/**
 * Creates restartable cluster `name` with `workers` worker nodes of node image `image` in a task terminal. Returns
 * whether it is ready; the nodes of a cluster that failed half way are kept, so its logs can be read, and are deleted
 * with the cluster.
 */
export async function createRestartableCluster(
  ctx: CommandContext,
  name: string,
  workers: number,
  image: string,
): Promise<boolean> {
  const tagVersion = imageKubernetesVersion(image);
  if (tagVersion && !isSupportedKubernetesVersion(tagVersion)) {
    void vscode.window.showErrorMessage(unsupportedVersion(tagVersion));
    return false;
  }
  const {cli} = ctx;
  const {installRoot} = await cli.systemStatus();
  const kindnet = installRoot ? kindnetManifestPath(installRoot) : undefined;
  if (!kindnet || !existsSync(kindnet)) {
    void vscode.window.showErrorMessage(
      vscode.l10n.t(
        'The kindnet manifest of the container cluster plugin was not found at {0}.',
        kindnet ?? 'libexec/container/plugins/cluster/resources/kindnet.yaml',
      ),
    );
    return false;
  }
  const manifest = await readFile(kindnet, 'utf8');
  const gateway = networkGateway(await cli.inspect('network', ['default']));
  if (!gateway) {
    void vscode.window.showErrorMessage(
      vscode.l10n.t('The gateway of the default network was not found.'),
    );
    return false;
  }
  const port = await pickApiPort(usedHostPorts(await cli.listContainers()));
  if (port === undefined) {
    void vscode.window.showErrorMessage(
      vscode.l10n.t(
        'No free port for the API server between {0} and {1}.',
        String(FIRST_API_PORT),
        String(LAST_API_PORT),
      ),
    );
    return false;
  }
  const endpoint = `${gateway}:${port}`;
  const controlPlane = controlPlaneName(name);
  // A cluster of the same name may have existed before, with other certificates
  ctx.k8s.kubeconfigs.invalidate(name);

  const terminal = await StepTerminal.start(
    vscode.l10n.t('Create cluster {0}', name),
  );
  try {
    await runStep(terminal, cli, vscode.l10n.t('Pull the node image'), [
      'image',
      'pull',
      image,
    ]);
    // The node label records the version, so the view shows it and kubectl downloads match; an image whose tag does
    // not name it is asked in a throwaway container
    let labelVersion = tagVersion;
    if (!labelVersion) {
      labelVersion = (
        await cli.run(
          [
            'run',
            '--rm',
            '--entrypoint',
            'kubeadm',
            image,
            'version',
            '-o',
            'short',
          ],
          {timeoutMs: 120 * SECOND},
        )
      ).trim();
      if (!isSupportedKubernetesVersion(labelVersion)) {
        throw new Error(unsupportedVersion(labelVersion));
      }
    }
    await terminal.step(
      vscode.l10n.t('Start the control plane {0}', controlPlane),
      async () => {
        await startNode(
          cli,
          terminal,
          nodeRunArgs({
            cluster: name,
            role: CONTROL_PLANE,
            ...DEFAULT_SIZES.controlPlane,
            endpoint,
            kubernetesVersion: labelVersion,
            image,
          }),
          controlPlane,
        );
        await cli.run(['exec', controlPlane, 'sh', '-c', NODE_PREP_SCRIPT], {
          timeoutMs: 120 * SECOND,
        });
      },
    );
    // The kubeadm configuration pins the node's own version: the image tag may not name it
    const version = (
      await cli.run(['exec', controlPlane, 'kubeadm', 'version', '-o', 'short'])
    ).trim();
    if (!isSupportedKubernetesVersion(version)) {
      throw new Error(unsupportedVersion(version));
    }
    const address = (await cli.listContainers()).find(
      c => c.id === controlPlane,
    )?.ipv4;
    if (!address) {
      throw new Error(vscode.l10n.t('{0} has no IP address.', controlPlane));
    }
    await cli.run(
      [
        'exec',
        '--interactive',
        controlPlane,
        'sh',
        '-c',
        `cat > ${KUBEADM_CONFIG}`,
      ],
      {
        input: kubeadmConfig({
          cluster: name,
          advertiseAddress: address,
          kubernetesVersion: version,
          endpoint,
        }),
      },
    );
    await runStep(
      terminal,
      cli,
      vscode.l10n.t('Initialize the control plane'),
      [
        'exec',
        controlPlane,
        'kubeadm',
        'init',
        '--config',
        KUBEADM_CONFIG,
        '--ignore-preflight-errors',
        PREFLIGHT_IGNORE,
      ],
    );
    await terminal.step(
      vscode.l10n.t('Install the kindnet network'),
      async () => {
        if (workers === 0) {
          // A single node runs the workloads too
          await cli.run([
            'exec',
            controlPlane,
            ...NODE_KUBECTL,
            'taint',
            'nodes',
            '--all',
            'node-role.kubernetes.io/control-plane-',
          ]);
        }
        await cli.run(
          [
            'exec',
            '--interactive',
            controlPlane,
            ...NODE_KUBECTL,
            'apply',
            '-f',
            '-',
          ],
          {input: manifest},
        );
      },
    );
    // kind's default storage: local-path-provisioner and the default StorageClass "standard", from the node image
    await terminal.step(
      vscode.l10n.t('Install the local-path storage'),
      async () => {
        if (
          await succeeds(cli, [
            'exec',
            controlPlane,
            'test',
            '-f',
            STORAGE_MANIFEST,
          ])
        ) {
          await cli.run([
            'exec',
            controlPlane,
            ...NODE_KUBECTL,
            'apply',
            '-f',
            STORAGE_MANIFEST,
          ]);
        } else {
          terminal.writeLine(
            `   ${vscode.l10n.t('The node image has no {0}: the cluster has no default StorageClass.', STORAGE_MANIFEST)}`,
          );
        }
      },
    );
    if (workers > 0) {
      const printed = await cli.run([
        'exec',
        controlPlane,
        'kubeadm',
        'token',
        'create',
        '--print-join-command',
      ]);
      const join = joinArgs(printed);
      if (!join) {
        throw new Error(
          vscode.l10n.t(
            'Unexpected output of kubeadm token create: {0}',
            printed.trim(),
          ),
        );
      }
      for (let index = 1; index <= workers; index++) {
        const worker = workerName(name, index);
        await terminal.step(vscode.l10n.t('Start {0}', worker), async () => {
          await startNode(
            cli,
            terminal,
            nodeRunArgs({
              cluster: name,
              role: WORKER,
              index,
              ...DEFAULT_SIZES.worker,
              image,
            }),
            worker,
          );
          await cli.run(['exec', worker, 'sh', '-c', NODE_PREP_SCRIPT], {
            timeoutMs: 120 * SECOND,
          });
        });
        await runStep(
          terminal,
          cli,
          vscode.l10n.t('Join {0} to the cluster', worker),
          ['exec', worker, ...join],
        );
      }
    }
    await terminal.step(vscode.l10n.t('Wait for the nodes and CoreDNS'), () =>
      waitForCluster(cli, terminal, controlPlane, workers + 1),
    );
    await ctx.k8s.kubeconfigs.target(name);
    terminal.writeLine(
      vscode.l10n.t(
        'Cluster {0} is ready. Its API server is at https://{1}.',
        name,
        endpoint,
      ),
    );
    terminal.end(true);
    return true;
  } catch (error) {
    if (!(error instanceof vscode.CancellationError)) {
      terminal.writeLine(describeError(error));
    }
    terminal.writeLine(
      vscode.l10n.t(
        'Cluster {0} was not created completely. Delete it before creating it again.',
        name,
      ),
    );
    terminal.end(false);
    return false;
  }
}

/** Starts the stopped nodes of `cluster`, control plane first, and waits until it is usable */
async function startCluster(
  ctx: CommandContext,
  cluster: ClusterSummary,
): Promise<void> {
  const {cli} = ctx;
  const controlPlane = controlPlaneName(cluster.name);
  const terminal = await StepTerminal.start(
    vscode.l10n.t('Start cluster {0}', cluster.name),
  );
  try {
    const nodes = [...cluster.nodes].sort(
      (a, b) =>
        Number(b.name === controlPlane) - Number(a.name === controlPlane),
    );
    await terminal.step(vscode.l10n.t('Start the nodes'), async () => {
      for (const node of nodes) {
        if (node.status !== 'running') {
          await cli.run(['start', node.name], {timeoutMs: 300 * SECOND});
          terminal.writeLine(`   ${vscode.l10n.t('Started {0}', node.name)}`);
        }
      }
      for (const node of nodes) {
        await waitFor(
          terminal,
          vscode.l10n.t('Waiting for {0} to boot', node.name),
          240 * SECOND,
          () => booted(cli, node.name),
        );
      }
    });
    await terminal.step(
      vscode.l10n.t('Wait for the API server, the nodes and CoreDNS'),
      () => waitForCluster(cli, terminal, controlPlane, nodes.length),
    );
    terminal.writeLine(vscode.l10n.t('Cluster {0} is running.', cluster.name));
    terminal.end(true);
  } catch (error) {
    if (!(error instanceof vscode.CancellationError)) {
      terminal.writeLine(describeError(error));
    }
    terminal.end(false);
  } finally {
    ctx.views.clusters.clearCache();
    ctx.views.clusters.refresh();
  }
}

/** Stops the workers, then the control plane, so the API server sees the workers go */
async function stopCluster(
  ctx: CommandContext,
  cluster: ClusterSummary,
): Promise<void> {
  const controlPlane = controlPlaneName(cluster.name);
  const running = cluster.nodes.filter(n => n.status === 'running');
  const order = [
    ...running.filter(n => n.name !== controlPlane),
    ...running.filter(n => n.name === controlPlane),
  ];
  try {
    await withProgress(
      vscode.l10n.t('Stopping {0}...', cluster.name),
      async () => {
        for (const node of order) {
          await ctx.cli.run(['stop', node.name], {timeoutMs: 120 * SECOND});
        }
      },
    );
  } finally {
    ctx.views.clusters.clearCache();
    ctx.views.clusters.refresh();
  }
}

/** Deletes the node containers of `cluster`, running or not, as they are now (the view's listing may be stale) */
export async function deleteRestartableCluster(
  ctx: CommandContext,
  cluster: ClusterSummary,
): Promise<void> {
  await withProgress(
    vscode.l10n.t('Deleting {0}...', cluster.name),
    async () => {
      const nodes = (await ctx.cli.listContainers())
        .filter(c => c.labels[CLUSTER_LABEL] === cluster.name)
        .map(c => c.id);
      if (nodes.length) {
        await ctx.cli.run(['delete', '--force', ...nodes], {
          timeoutMs: 300 * SECOND,
        });
      }
    },
  );
}

/** The running restartable cluster to load images into: the only one, or picked */
async function pickRunningCluster(
  cli: ContainerCli,
): Promise<ClusterSummary | undefined> {
  const clusters = restartableClusters(await cli.listContainers()).filter(
    cluster => cluster.state === 'running',
  );
  if (!clusters.length) {
    void vscode.window.showInformationMessage(
      vscode.l10n.t(
        'No restartable cluster is running. Create or start one in the Kubernetes view first.',
      ),
    );
    return undefined;
  }
  if (clusters.length === 1) {
    return clusters[0];
  }
  const picked = await vscode.window.showQuickPick(
    clusters.map(cluster => ({
      label: cluster.name,
      description: cluster.kubernetesVersion,
      cluster,
    })),
    {title: vscode.l10n.t('Load Images into Cluster')},
  );
  return picked?.cluster;
}

/**
 * Loads local images into every node of a running restartable cluster, like `kind load`: exported once, then
 * imported by all nodes at the same time, since unpacking a large image takes a node over a minute.
 */
export async function loadImagesIntoCluster(
  ctx: CommandContext,
  references: string[],
): Promise<void> {
  const {cli} = ctx;
  const cluster = await pickRunningCluster(cli);
  if (!cluster) {
    return;
  }
  const names = references.join(', ');
  const terminal = await StepTerminal.start(
    vscode.l10n.t('Load {0} into {1}', names, cluster.name),
  );
  let directory: string | undefined;
  try {
    directory = await mkdtemp(path.join(os.tmpdir(), 'apple-container-load-'));
    const archive = path.join(directory, 'images.tar');
    await runStep(terminal, cli, vscode.l10n.t('Export {0}', names), [
      'image',
      'save',
      '--platform',
      'linux/arm64',
      '--output',
      archive,
      ...references,
    ]);
    const results = await Promise.allSettled(
      cluster.nodes.map(node =>
        terminal.step(vscode.l10n.t('Import into {0}', node.name), () =>
          cli.run(imageImportArgs(node.name), {
            inputFile: archive,
            signal: terminal.signal,
            timeoutMs: 3600 * SECOND,
          }),
        ),
      ),
    );
    const failed = results.find(result => result.status === 'rejected');
    if (failed) {
      throw failed.reason;
    }
    const latest = references.filter(alwaysPulled);
    const done = vscode.l10n.t('Loaded {0} into {1}.', names, cluster.name);
    const message = latest.length
      ? `${done} ${vscode.l10n.t(
          'Pods using {0} need imagePullPolicy: IfNotPresent, or Kubernetes pulls the image from its registry.',
          latest.join(', '),
        )}`
      : done;
    terminal.writeLine(message);
    terminal.end(true);
    void vscode.window.showInformationMessage(message);
  } catch (error) {
    if (!(error instanceof vscode.CancellationError)) {
      terminal.writeLine(describeError(error));
    }
    terminal.end(false);
  } finally {
    if (directory) {
      await rm(directory, {recursive: true, force: true});
    }
  }
}

export function registerRestartableClusterCommands(ctx: CommandContext): void {
  const shown = () => {
    const cluster = ctx.views.clusters.current;
    return cluster?.kind === 'restartable' ? cluster : undefined;
  };
  register(ctx, 'appleContainer.cluster.start', async () => {
    const cluster = shown();
    if (cluster) {
      await startCluster(ctx, cluster);
    }
  });
  register(ctx, 'appleContainer.cluster.stop', async () => {
    const cluster = shown();
    if (cluster) {
      await stopCluster(ctx, cluster);
    }
  });
}
