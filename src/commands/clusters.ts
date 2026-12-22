// Kubernetes clusters of `container cluster` (container 1.7.1) and their nodes, which are containers

import {existsSync} from 'fs';
import * as os from 'os';

import * as vscode from 'vscode';

import {StatsPanel} from '../panels/statsPanel';
import {
  clusterCreateArgs,
  clusterEnv,
  clusterShimPath,
  isValidClusterName,
  resolveKubeconfig,
} from '../services/cluster';
import {
  DEFAULT_NODE_IMAGE,
  fetchKindRelease,
  imageKubernetesVersion,
  looksLikeImageReference,
} from '../services/nodeImages';
import {
  listAllClusters,
  readRestartableKubeconfig,
} from '../services/restartableCluster';
import {describeError, relativeTime} from '../utils/i18n';
import {parseJson} from '../utils/parse';
import {runTask} from '../ui/terminal';
import type {ClusterNodeTreeNode} from '../views/clusters';
import {ask, CommandContext, confirm, register, withProgress} from './common';
import {followLogs, openShell} from './containers';
import {
  createRestartableCluster,
  deleteRestartableCluster,
  pickNodeSizes,
  registerRestartableClusterCommands,
} from './restartableCluster';

const configuredKubeconfig = () =>
  vscode.workspace
    .getConfiguration('appleContainer')
    .get<string>('cluster.kubeconfig', '');

/** The kubeconfig the CLI writes to and the environment that makes it do so */
function kubeconfigTarget(): {
  file: string;
  env: Record<string, string> | undefined;
} {
  const configured = configuredKubeconfig();
  return {
    file: resolveKubeconfig(
      configured,
      process.env.KUBECONFIG,
      os.homedir(),
      existsSync,
    ),
    env: clusterEnv(configured, os.homedir()),
  };
}

interface NodeImagePick extends vscode.QuickPickItem {
  image: string;
}

/**
 * The node image, by Kubernetes version: the CLI's default first, then the images the latest kind release lists,
 * fetched while the picker is open. Typing a reference offers it as the first item.
 */
async function pickNodeImage(title: string): Promise<string | undefined> {
  const defaultItem: NodeImagePick = {
    label: imageKubernetesVersion(DEFAULT_NODE_IMAGE) ?? DEFAULT_NODE_IMAGE,
    description: vscode.l10n.t('Default'),
    detail: DEFAULT_NODE_IMAGE,
    image: DEFAULT_NODE_IMAGE,
  };
  let listed: NodeImagePick[] = [defaultItem];
  const qp = vscode.window.createQuickPick<NodeImagePick>();
  qp.title = title;
  qp.placeholder = vscode.l10n.t(
    'Kubernetes version of the nodes; type a node image reference to use it',
  );
  qp.ignoreFocusOut = true;
  qp.matchOnDetail = true;
  qp.items = listed;
  qp.busy = true;
  let closed = false;
  const show = () => {
    const typed = qp.value.trim();
    // Typing a version such as 1.34 filters the list; only an image reference (repository/name:tag or @digest) is
    // offered as an item of its own
    qp.items =
      looksLikeImageReference(typed) &&
      !listed.some(i => i.label === typed || i.image === typed)
        ? [
            {
              label: typed,
              description: vscode.l10n.t('Pull and use this node image'),
              image: typed,
              alwaysShow: true,
            },
            ...listed,
          ]
        : listed;
  };
  qp.onDidChangeValue(show);
  void fetchKindRelease().then(
    release => {
      if (closed) {
        return;
      }
      listed = [
        defaultItem,
        ...release.images
          .filter(i => i.image !== DEFAULT_NODE_IMAGE)
          .map(i => ({
            label: i.version,
            description: `kind ${release.tag}`,
            detail: i.image,
            image: i.image,
          })),
      ];
      qp.busy = false;
      show();
    },
    error => {
      if (closed) {
        return;
      }
      qp.busy = false;
      qp.placeholder = vscode.l10n.t(
        'The kind releases could not be read ({0}): pick the default version or type a node image reference',
        describeError(error),
      );
    },
  );
  return new Promise(resolve => {
    let picked: string | undefined;
    qp.onDidAccept(() => {
      picked = qp.selectedItems[0]?.image;
      qp.hide();
    });
    qp.onDidHide(() => {
      closed = true;
      qp.dispose();
      resolve(picked);
    });
    qp.show();
  });
}

export function registerClusterCommands(ctx: CommandContext): void {
  const {cli} = ctx;
  const refresh = () => {
    ctx.views.clusters.clearCache();
    ctx.views.clusters.refresh();
  };
  registerRestartableClusterCommands(ctx);

  register(ctx, 'appleContainer.cluster.create', async () => {
    const title = vscode.l10n.t('Create Kubernetes Cluster');
    const restartableKind = {
      label: vscode.l10n.t('Restartable cluster'),
      detail: vscode.l10n.t(
        'Its nodes are containers this extension creates: stop and start the cluster, also after the Mac restarts.',
      ),
      clusterKind: 'restartable' as const,
    };
    const containerKind = {
      label: vscode.l10n.t('container cluster'),
      detail: vscode.l10n.t(
        'Created by `container cluster create`, which can share the local image store. container 1.8.0 cannot stop and start it.',
      ),
      clusterKind: 'container' as const,
    };
    const kind = await vscode.window.showQuickPick(
      [restartableKind, containerKind],
      {title, placeHolder: vscode.l10n.t('Kind of cluster')},
    );
    if (!kind) {
      return;
    }
    const existing = new Set(
      (await listAllClusters(cli)).map(cluster => cluster.name),
    );
    const name = await ask({
      title,
      prompt: vscode.l10n.t(
        'Cluster name, also the kubeconfig context and the prefix of the node containers',
      ),
      value: existing.has('cluster-dev') ? '' : 'cluster-dev',
      validateInput: value => {
        const trimmed = value.trim();
        if (!isValidClusterName(trimmed)) {
          return vscode.l10n.t(
            'Use lowercase letters, digits and hyphens, starting and ending with a letter or digit',
          );
        }
        return existing.has(trimmed)
          ? vscode.l10n.t('A cluster named {0} already exists', trimmed)
          : undefined;
      },
    });
    if (!name) {
      return;
    }
    const workerItems = [0, 1, 2, 3].map(count => ({
      label:
        count === 0
          ? vscode.l10n.t('Single node')
          : vscode.l10n.t('{0} worker(s)', String(count)),
      description:
        count === 0
          ? vscode.l10n.t('The control plane also runs workloads')
          : undefined,
      count,
    }));
    const workers = await vscode.window.showQuickPick(workerItems, {
      title,
      placeHolder: vscode.l10n.t('Worker nodes besides the control plane'),
    });
    if (!workers) {
      return;
    }
    const nodeImage = await pickNodeImage(title);
    if (!nodeImage) {
      return;
    }
    if (kind.clusterKind === 'restartable') {
      const sizes = await pickNodeSizes(
        title,
        workers.count ? ['controlPlane', 'worker'] : ['controlPlane'],
      );
      if (!sizes) {
        return;
      }
      if (
        await createRestartableCluster(
          ctx,
          name,
          workers.count,
          nodeImage,
          sizes,
        )
      ) {
        await ctx.views.clusters.select(name);
        void vscode.window.showInformationMessage(
          vscode.l10n.t(
            'Cluster {0} is ready. To use it with kubectl, write its kubeconfig from the Kubernetes view.',
            name,
          ),
        );
      }
      refresh();
      return;
    }
    // --shared-image-store fails right away when this build lacks cluster-shim (Homebrew's 1.7.1 and 1.8.0), so only offer it
    // when the helper is there
    const {installRoot} = await cli.systemStatus();
    let sharedImageStore = false;
    if (!installRoot || existsSync(clusterShimPath(installRoot))) {
      const shared = {
        label: vscode.l10n.t('Share the local image store'),
        detail: vscode.l10n.t(
          'Nodes can run images built or pulled with container without pushing them to a registry',
        ),
      };
      const options = await vscode.window.showQuickPick([shared], {
        title,
        canPickMany: true,
        placeHolder: vscode.l10n.t(
          'Options (press Enter to keep the defaults)',
        ),
      });
      if (!options) {
        return;
      }
      sharedImageStore = options.includes(shared);
    }
    const {file, env} = kubeconfigTarget();
    // A cluster of the same name may have existed before, with other certificates
    ctx.k8s.kubeconfigs.invalidate(name);
    const exitCode = await runTask(
      vscode.l10n.t('Create cluster {0}', name),
      await cli.executable(),
      clusterCreateArgs({
        name,
        workers: workers.count,
        sharedImageStore,
        nodeImage,
      }),
      undefined,
      env,
    );
    if (exitCode === 0) {
      await ctx.views.clusters.select(name);
    }
    refresh();
    if (exitCode === 0) {
      void vscode.window.showInformationMessage(
        vscode.l10n.t(
          'Cluster {0} is ready. Its context {0} was written to {1}.',
          name,
          file,
        ),
      );
    }
  });

  register(ctx, 'appleContainer.cluster.switch', async () => {
    const provider = ctx.views.clusters;
    // The view's last listing (sorted, kept fresh by polling); list only when the view has not listed yet
    const clusters = provider.clusters.length
      ? provider.clusters
      : await listAllClusters(cli);
    const items = clusters.map(cluster => ({
      label: cluster.name,
      description: [
        cluster.kind === 'restartable'
          ? vscode.l10n.t('Restartable cluster')
          : undefined,
        cluster.state,
        cluster.kubernetesVersion,
        vscode.l10n.t('{0} nodes', String(cluster.nodes.length)),
      ]
        .filter(Boolean)
        .join(' · '),
      detail: [
        relativeTime(cluster.createdAt),
        `${vscode.l10n.t('Shared image store')}: ${cluster.sharedImageStore ? vscode.l10n.t('Yes') : vscode.l10n.t('No')}`,
        cluster.cni ? `${vscode.l10n.t('CNI')}: ${cluster.cni}` : undefined,
      ]
        .filter(Boolean)
        .join(' · '),
      iconPath: new vscode.ThemeIcon(
        cluster.name === provider.current?.name ? 'check' : 'blank',
      ),
      cluster,
    }));
    const create = {
      label: `$(add) ${vscode.l10n.t('Create Kubernetes Cluster...')}`,
      description: '',
      cluster: undefined,
    };
    const picked = await vscode.window.showQuickPick([...items, create], {
      title: vscode.l10n.t('Switch Cluster'),
      placeHolder: vscode.l10n.t('Cluster to show'),
    });
    if (!picked) {
      return;
    }
    if (!picked.cluster) {
      await vscode.commands.executeCommand('appleContainer.cluster.create');
      return;
    }
    await provider.select(picked.cluster.name);
  });

  register(ctx, 'appleContainer.cluster.delete', async () => {
    const cluster = ctx.views.clusters.current;
    if (!cluster) {
      return;
    }
    const name = cluster.name;
    if (cluster.kind === 'restartable') {
      if (
        !(await confirm(
          vscode.l10n.t('Delete cluster {0}?', name),
          vscode.l10n.t('Delete'),
          vscode.l10n.t(
            'Its {0} node containers are deleted with everything in the cluster.',
            String(cluster.nodes.length),
          ),
        ))
      ) {
        return;
      }
      await deleteRestartableCluster(ctx, cluster);
      await ctx.k8s.kubeconfigs.remove(name);
      refresh();
      return;
    }
    const {file, env} = kubeconfigTarget();
    if (
      !(await confirm(
        vscode.l10n.t('Delete cluster {0}?', name),
        vscode.l10n.t('Delete'),
        vscode.l10n.t(
          'Its {0} node containers are deleted, and the context {1} is removed from {2}.',
          String(cluster.nodes.length),
          name,
          file,
        ),
      ))
    ) {
      return;
    }
    await withProgress(vscode.l10n.t('Deleting {0}...', name), () =>
      cli.run(['cluster', 'delete', '--name', name], {
        env,
        timeoutMs: 300_000,
      }),
    );
    await ctx.k8s.kubeconfigs.remove(name);
    refresh();
  });

  register(ctx, 'appleContainer.cluster.writeConfig', async () => {
    const cluster = ctx.views.clusters.current;
    const name = cluster?.name;
    if (!name) {
      return;
    }
    if (cluster.kind === 'restartable') {
      // A file of its own: merging into the user's kubeconfig is left to kubectl / KUBECONFIG
      const picked = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(`${os.homedir()}/.kube/${name}.kubeconfig`),
        title: vscode.l10n.t('Write Kubeconfig for {0}', name),
      });
      if (!picked) {
        return;
      }
      const content = await readRestartableKubeconfig(cli, name);
      if (content === undefined) {
        void vscode.window.showWarningMessage(
          vscode.l10n.t('The control plane of {0} was not found.', name),
        );
        refresh();
        return;
      }
      await vscode.workspace.fs.writeFile(picked, Buffer.from(content));
      void vscode.window.showInformationMessage(
        vscode.l10n.t('Context {0} was written to {1}.', name, picked.fsPath),
      );
      return;
    }
    const {file} = kubeconfigTarget();
    const toDefault = {
      label: vscode.l10n.t('Write to {0}', file),
      description: vscode.l10n.t('Merged; replaces the context {0}', name),
    };
    const toOther = {label: vscode.l10n.t('Save to Another File...')};
    const choice = await vscode.window.showQuickPick([toDefault, toOther], {
      title: vscode.l10n.t('Write Kubeconfig for {0}', name),
    });
    if (!choice) {
      return;
    }
    let target = file;
    if (choice === toOther) {
      const picked = await vscode.window.showSaveDialog({
        defaultUri: vscode.Uri.file(`${os.homedir()}/.kube/${name}.kubeconfig`),
        title: vscode.l10n.t('Write Kubeconfig for {0}', name),
      });
      if (!picked) {
        return;
      }
      target = picked.fsPath;
    }
    // Always explicit, so the file shown is the file written whatever KUBECONFIG says
    await cli.run([
      'cluster',
      'write-config',
      '--name',
      name,
      '--kubeconfig',
      target,
    ]);
    void vscode.window.showInformationMessage(
      vscode.l10n.t('Context {0} was written to {1}.', name, target),
    );
  });

  register(ctx, 'appleContainer.cluster.copyContext', async () => {
    const name = ctx.views.clusters.current?.name;
    if (name) {
      await vscode.env.clipboard.writeText(name);
    }
  });

  register(ctx, 'appleContainer.cluster.inspect', async () => {
    const cluster = ctx.views.clusters.current;
    const name = cluster?.name;
    if (!name) {
      return;
    }
    if (cluster.kind === 'restartable') {
      await ctx.documents.open(`/cluster/${name}.json`, async () =>
        JSON.stringify(
          (await listAllClusters(cli)).find(
            c => c.kind === 'restartable' && c.name === name,
          ) ?? null,
          null,
          2,
        ),
      );
      return;
    }
    // There is no `cluster inspect`; show this cluster's entry of the list output
    await ctx.documents.open(`/cluster/${name}.json`, async () => {
      const list = parseJson(
        await cli.run(['cluster', 'list', '--format', 'json']),
      );
      const entry = Array.isArray(list)
        ? list.find(
            item => item?.id === name || item?.configuration?.name === name,
          )
        : undefined;
      return JSON.stringify(entry ?? null, null, 2);
    });
  });

  register(
    ctx,
    'appleContainer.clusterNode.exec',
    async (node?: ClusterNodeTreeNode) => {
      if (node) {
        await openShell(cli, node.resource.node.name);
      }
    },
  );

  register(
    ctx,
    'appleContainer.clusterNode.logs',
    async (node?: ClusterNodeTreeNode) => {
      if (node) {
        await followLogs(cli, node.resource.node.name);
      }
    },
  );

  register(
    ctx,
    'appleContainer.clusterNode.stats',
    (node?: ClusterNodeTreeNode) => {
      if (node) {
        StatsPanel.show(
          ctx.extension.extensionUri,
          cli,
          node.resource.node.name,
        );
      }
    },
  );

  register(
    ctx,
    'appleContainer.clusterNode.inspect',
    async (node?: ClusterNodeTreeNode) => {
      if (node) {
        const name = node.resource.node.name;
        await ctx.documents.open(`/container/${name}.json`, () =>
          cli.inspect('container', [name]),
        );
      }
    },
  );

  register(
    ctx,
    'appleContainer.clusterNode.copyIp',
    async (node?: ClusterNodeTreeNode) => {
      const ip = node?.resource.node.addresses[0];
      if (ip) {
        await vscode.env.clipboard.writeText(ip.replace(/\/\d+$/, ''));
      } else {
        void vscode.window.showWarningMessage(
          vscode.l10n.t('This container has no IP address.'),
        );
      }
    },
  );
}
