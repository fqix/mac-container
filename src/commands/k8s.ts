// Kubernetes objects of a cluster: create and apply, YAML (view and edit), describe, delete, pod and workload logs,
// shell and attach, port forwarding, rollout restart and scale, node cordon and drain, CronJob trigger, suspend and
// resume, service account kubeconfigs, and the namespace the view lists (via kubectl)

import * as vscode from 'vscode';

import {kindOf} from '../services/k8s';
import {customTemplate, isCustomKind} from '../services/k8sCustom';
import {
  hasTemplate,
  k8sTemplate,
  TEMPLATE_RESOURCES,
  TemplateResource,
} from '../services/k8sTemplates';
import type {K8sPort} from '../services/k8s';
import type {PortForward} from '../services/portForward';
import {kubectlArgs, serviceAccountKubeconfig} from '../services/kubectl';
import {openTerminal} from '../ui/terminal';
import {KindNode, SectionNode} from '../views/clusters';
import type {
  ClusterNodeTreeNode,
  K8sItemTreeNode,
  K8sRef,
  PortForwardTreeNode,
} from '../views/clusters';
import {ask, CommandContext, confirm, register, withProgress} from './common';
import {logTail} from './containers';

/** What a command acts on: a Kubernetes object row, or a cluster node row (its Kubernetes Node) */
interface Target {
  cluster: string;
  version?: string;
  resource: string;
  name: string;
  namespace?: string;
  containers?: string[];
  /** Workloads: label selector of their pods */
  selector?: string;
  ports?: K8sPort[];
}

function targetOf(
  node: K8sItemTreeNode | ClusterNodeTreeNode | undefined,
): Target | undefined {
  if (!node) {
    return undefined;
  }
  const resource = node.resource as K8sRef | ClusterNodeTreeNode['resource'];
  if ('item' in resource) {
    return {
      cluster: resource.cluster,
      version: resource.version,
      resource: resource.item.resource,
      name: resource.item.name,
      namespace: resource.item.namespace,
      containers: resource.item.containers,
      selector: resource.item.selector,
      ports: resource.item.ports,
    };
  }
  return {
    cluster: resource.cluster,
    version: resource.version,
    resource: 'nodes',
    name: resource.node.name,
  };
}

const namespaceArgs = (target: Target) =>
  target.namespace ? ['--namespace', target.namespace] : [];

/** `kind/name` in the namespace, for titles and confirmations */
const display = (target: Target) =>
  `${kindOf(target.resource)?.label ?? target.resource}/${target.namespace ? `${target.namespace}/` : ''}${target.name}`;

export function registerK8sCommands(ctx: CommandContext): void {
  const {k8s} = ctx;
  const changed = () => {
    ctx.views.clusters.clearCache();
    ctx.views.clusters.refresh();
  };
  const interactive = (target: Target) => ({
    interactive: true,
    version: target.version,
  });

  /** Container of the pod to attach to: the only one, or picked */
  const pickContainer = async (target: Target) => {
    const containers = target.containers ?? [];
    if (containers.length <= 1) {
      return containers[0];
    }
    return vscode.window.showQuickPick(containers, {
      title: display(target),
      placeHolder: vscode.l10n.t('Container'),
    });
  };

  /** A terminal running kubectl against the target's cluster, e.g. for logs or drain */
  const kubectlTerminal = async (
    target: Target,
    name: string,
    args: string[],
    icon: string,
  ) => {
    const {kubectl, target: kube} = await k8s.prepare(
      target.cluster,
      interactive(target),
    );
    openTerminal(name, kubectl, kubectlArgs(kube, args), icon);
  };

  /** The logs of every pod of a workload (its selector), each line prefixed with its pod and container, like Lens */
  const workloadLogs = async (target: Target) => {
    if (!target.selector) {
      void vscode.window.showWarningMessage(
        vscode.l10n.t('{0} has no pod selector.', display(target)),
      );
      return;
    }
    const tail = logTail();
    await kubectlTerminal(
      target,
      vscode.l10n.t('Logs: {0}', target.name),
      [
        'logs',
        '--follow',
        '--all-containers',
        '--prefix',
        // One stream per container of every pod; kubectl refuses to follow more than this many
        '--max-log-requests',
        '100',
        // With a selector kubectl shows 10 lines per pod unless told otherwise; -1 is all, like appleContainer.logTail 0
        '--tail',
        tail > 0 ? String(tail) : '-1',
        ...namespaceArgs(target),
        '--selector',
        target.selector,
      ],
      'output',
    );
  };

  /** `kubectl patch` of spec.suspend, for CronJobs and Jobs */
  const setSuspended = async (target: Target, suspend: boolean) => {
    await k8s.run(
      target.cluster,
      [
        'patch',
        target.resource,
        target.name,
        ...namespaceArgs(target),
        '--type',
        'merge',
        '--patch',
        JSON.stringify({spec: {suspend}}),
      ],
      interactive(target),
    );
    changed();
  };

  /** Untitled manifests opened by New Resource, and the cluster each was opened for */
  const drafts = new Map<string, string>();
  ctx.extension.subscriptions.push(
    vscode.workspace.onDidCloseTextDocument(doc =>
      drafts.delete(doc.uri.toString()),
    ),
  );

  register(ctx, 'appleContainer.k8s.switchNamespace', async () => {
    const view = ctx.views.clusters;
    if (!view.current) {
      return;
    }
    const current = view.namespace;
    const names = await withProgress(
      vscode.l10n.t('Reading namespaces...'),
      () => view.namespaces(),
    );
    const items = [
      {
        label: vscode.l10n.t('All Namespaces'),
        namespace: undefined as string | undefined,
      },
      ...names.map(name => ({label: name, namespace: name})),
    ].map(item => ({
      ...item,
      iconPath: new vscode.ThemeIcon(
        item.namespace === current ? 'check' : 'blank',
      ),
    }));
    const picked = await vscode.window.showQuickPick(items, {
      title: vscode.l10n.t('Switch Namespace'),
      placeHolder: view.current.name,
    });
    if (picked) {
      await view.selectNamespace(picked.namespace);
    }
  });

  register(
    ctx,
    'appleContainer.k8s.create',
    async (node?: KindNode | SectionNode) => {
      const cluster = ctx.views.clusters.current;
      if (!cluster) {
        return;
      }
      const namespace = ctx.views.clusters.namespace ?? 'default';
      // A custom kind's folder: apiVersion and kind of that kind
      const custom =
        node instanceof KindNode && isCustomKind(node.kind)
          ? node.kind
          : undefined;
      // From a kind folder (or the Namespaces section) that kind, else picked
      let resource: string | undefined =
        node instanceof KindNode
          ? node.kind.resource
          : node instanceof SectionNode && node.section === 'namespaces'
            ? 'namespaces'
            : undefined;
      if (!custom && (!resource || !hasTemplate(resource))) {
        const picked = await vscode.window.showQuickPick(
          [
            ...TEMPLATE_RESOURCES.map(r => ({
              label: kindOf(r)?.label ?? r,
              resource: r as TemplateResource | undefined,
            })),
            {label: vscode.l10n.t('Blank'), resource: undefined},
          ],
          {
            title: vscode.l10n.t('New Resource in {0}', cluster.name),
            placeHolder: vscode.l10n.t('Kind'),
          },
        );
        if (!picked) {
          return;
        }
        resource = picked.resource;
      }
      const content = custom
        ? customTemplate(custom, namespace)
        : resource && hasTemplate(resource)
          ? k8sTemplate(resource, namespace)
          : 'apiVersion: v1\nkind: \nmetadata:\n  name: \n';
      const doc = await vscode.workspace.openTextDocument({
        language: 'yaml',
        content,
      });
      drafts.set(doc.uri.toString(), cluster.name);
      await vscode.window.showTextDocument(doc);
      void vscode.window.showInformationMessage(
        vscode.l10n.t(
          'Edit the manifest, then use Apply to Cluster in the editor title to create it in {0}.',
          cluster.name,
        ),
      );
    },
  );

  register(ctx, 'appleContainer.k8s.apply', async (uri?: vscode.Uri) => {
    const doc = uri
      ? await vscode.workspace.openTextDocument(uri)
      : vscode.window.activeTextEditor?.document;
    if (!doc) {
      return;
    }
    const name =
      drafts.get(doc.uri.toString()) ?? ctx.views.clusters.current?.name;
    const cluster = ctx.views.clusters.clusters.find(c => c.name === name);
    if (!cluster) {
      void vscode.window.showWarningMessage(
        vscode.l10n.t('Select a cluster in the Kubernetes view first.'),
      );
      return;
    }
    const manifest = doc.getText();
    if (!manifest.trim()) {
      return;
    }
    const apply = vscode.l10n.t('Apply');
    const answer = await vscode.window.showWarningMessage(
      vscode.l10n.t('Apply {0} to cluster {1}?', doc.fileName, cluster.name),
      {
        modal: true,
        detail: vscode.l10n.t(
          'kubectl apply creates or updates the objects in the manifest.',
        ),
      },
      apply,
    );
    if (answer !== apply) {
      return;
    }
    const out = await withProgress(
      vscode.l10n.t('Applying to {0}...', cluster.name),
      () =>
        k8s.run(cluster.name, ['apply', '-f', '-'], {
          interactive: true,
          version: cluster.kubernetesVersion,
          input: manifest,
        }),
    );
    void vscode.window.showInformationMessage(
      out.trim().split('\n').slice(-3).join(' ') ||
        vscode.l10n.t('Applied to {0}.', cluster.name),
    );
    changed();
  });

  register(ctx, 'appleContainer.kubectl.download', async (version?: string) => {
    if (await k8s.ensure(version)) {
      changed();
    }
  });

  register(
    ctx,
    'appleContainer.k8s.yaml',
    async (node?: K8sItemTreeNode | ClusterNodeTreeNode) => {
      const target = targetOf(node);
      if (!target) {
        return;
      }
      await ctx.documents.open(
        `/k8s/${target.cluster}/${target.resource}/${target.namespace ?? '_'}/${target.name}.yaml`,
        () =>
          k8s.run(
            target.cluster,
            [
              'get',
              target.resource,
              target.name,
              ...namespaceArgs(target),
              '-o',
              'yaml',
            ],
            interactive(target),
          ),
        'yaml',
      );
    },
  );

  register(
    ctx,
    'appleContainer.k8s.describe',
    async (node?: K8sItemTreeNode | ClusterNodeTreeNode) => {
      const target = targetOf(node);
      if (!target) {
        return;
      }
      await ctx.documents.open(
        `/k8s/${target.cluster}/${target.resource}/${target.namespace ?? '_'}/${target.name}.describe`,
        () =>
          k8s.run(
            target.cluster,
            [
              'describe',
              target.resource,
              target.name,
              ...namespaceArgs(target),
            ],
            interactive(target),
          ),
        'plaintext',
      );
    },
  );

  register(ctx, 'appleContainer.k8s.delete', async (node?: K8sItemTreeNode) => {
    const target = targetOf(node);
    if (!target) {
      return;
    }
    if (
      !(await confirm(
        vscode.l10n.t('Delete {0}?', display(target)),
        vscode.l10n.t('Delete'),
        vscode.l10n.t('Cluster: {0}', target.cluster),
      ))
    ) {
      return;
    }
    await withProgress(vscode.l10n.t('Deleting {0}...', display(target)), () =>
      k8s.run(
        target.cluster,
        [
          'delete',
          target.resource,
          target.name,
          ...namespaceArgs(target),
          '--wait=false',
        ],
        interactive(target),
      ),
    );
    changed();
  });

  register(ctx, 'appleContainer.k8s.logs', async (node?: K8sItemTreeNode) => {
    const target = targetOf(node);
    if (!target) {
      return;
    }
    if (target.resource !== 'pods') {
      await workloadLogs(target);
      return;
    }
    const container = await pickContainer(target);
    if ((target.containers?.length ?? 0) > 1 && !container) {
      return;
    }
    const {kubectl, target: kube} = await k8s.prepare(
      target.cluster,
      interactive(target),
    );
    const tail = logTail();
    openTerminal(
      vscode.l10n.t(
        'Logs: {0}',
        container ? `${target.name}/${container}` : target.name,
      ),
      kubectl,
      kubectlArgs(kube, [
        'logs',
        '--follow',
        ...(tail > 0 ? ['--tail', String(tail)] : []),
        ...namespaceArgs(target),
        target.name,
        ...(container ? ['--container', container] : []),
      ]),
      'output',
    );
  });

  register(ctx, 'appleContainer.k8s.shell', async (node?: K8sItemTreeNode) => {
    const target = targetOf(node);
    if (!target) {
      return;
    }
    const container = await pickContainer(target);
    if ((target.containers?.length ?? 0) > 1 && !container) {
      return;
    }
    const {kubectl, target: kube} = await k8s.prepare(
      target.cluster,
      interactive(target),
    );
    // bash when the image has it, else sh
    openTerminal(
      `${container ? `${target.name}/${container}` : target.name}: shell`,
      kubectl,
      kubectlArgs(kube, [
        'exec',
        '--stdin',
        '--tty',
        ...namespaceArgs(target),
        target.name,
        ...(container ? ['--container', container] : []),
        '--',
        'sh',
        '-c',
        'command -v bash >/dev/null 2>&1 && exec bash || exec sh',
      ]),
      'terminal',
    );
  });

  register(
    ctx,
    'appleContainer.k8s.restart',
    async (node?: K8sItemTreeNode) => {
      const target = targetOf(node);
      if (!target) {
        return;
      }
      if (
        !(await confirm(
          vscode.l10n.t('Restart {0}?', display(target)),
          vscode.l10n.t('Restart'),
          vscode.l10n.t('Its pods are replaced one by one (rollout restart).'),
        ))
      ) {
        return;
      }
      await k8s.run(
        target.cluster,
        [
          'rollout',
          'restart',
          `${target.resource}/${target.name}`,
          ...namespaceArgs(target),
        ],
        interactive(target),
      );
      changed();
    },
  );

  register(ctx, 'appleContainer.k8s.scale', async (node?: K8sItemTreeNode) => {
    const target = targetOf(node);
    if (!target) {
      return;
    }
    const current = node?.resource.item.status?.split('/')[1];
    const replicas = await ask({
      title: vscode.l10n.t('Scale {0}', display(target)),
      prompt: vscode.l10n.t('Number of replicas'),
      value: current,
      validateInput: v =>
        /^\d+$/.test(v.trim()) && Number(v) <= 1000
          ? undefined
          : vscode.l10n.t('Enter a whole number from 0 to 1000'),
    });
    if (replicas === undefined) {
      return;
    }
    await k8s.run(
      target.cluster,
      [
        'scale',
        `${target.resource}/${target.name}`,
        ...namespaceArgs(target),
        `--replicas=${replicas}`,
      ],
      interactive(target),
    );
    changed();
  });
  register(
    ctx,
    'appleContainer.k8s.edit',
    async (node?: K8sItemTreeNode | ClusterNodeTreeNode) => {
      const target = targetOf(node);
      if (target) {
        await ctx.k8sFiles.open(target);
      }
    },
  );

  register(
    ctx,
    'appleContainer.k8s.previousLogs',
    async (node?: K8sItemTreeNode) => {
      const target = targetOf(node);
      if (!target) {
        return;
      }
      const container = await pickContainer(target);
      if ((target.containers?.length ?? 0) > 1 && !container) {
        return;
      }
      const shown = container ? `${target.name}/${container}` : target.name;
      await ctx.documents.open(
        `/k8s/${target.cluster}/pods/${target.namespace ?? '_'}/${shown}.previous.log`,
        () =>
          k8s.run(
            target.cluster,
            [
              'logs',
              '--previous',
              ...namespaceArgs(target),
              target.name,
              ...(container ? ['--container', container] : []),
            ],
            interactive(target),
          ),
        'log',
      );
    },
  );

  register(ctx, 'appleContainer.k8s.attach', async (node?: K8sItemTreeNode) => {
    const target = targetOf(node);
    if (!target) {
      return;
    }
    const container = await pickContainer(target);
    if ((target.containers?.length ?? 0) > 1 && !container) {
      return;
    }
    // Attaches to the container's main process, unlike Attach Shell, which starts a new shell
    await kubectlTerminal(
      target,
      `${container ? `${target.name}/${container}` : target.name}: attach`,
      [
        'attach',
        '--stdin',
        '--tty',
        ...namespaceArgs(target),
        target.name,
        ...(container ? ['--container', container] : []),
      ],
      'terminal',
    );
  });

  register(
    ctx,
    'appleContainer.k8s.portForward',
    async (node?: K8sItemTreeNode) => {
      const target = targetOf(node);
      if (
        !target ||
        !target.namespace ||
        (target.resource !== 'pods' && target.resource !== 'services')
      ) {
        return;
      }
      const ports = target.ports ?? [];
      let remote: number | undefined;
      let portName: string | undefined;
      if (ports.length === 1) {
        remote = ports[0].port;
        portName = ports[0].name;
      } else if (ports.length > 1) {
        const picked = await vscode.window.showQuickPick(
          ports.map(p => ({
            label: String(p.port),
            description: [p.name, p.protocol].filter(Boolean).join(' · '),
            port: p.port,
          })),
          {
            title: vscode.l10n.t('Forward a Port of {0}', display(target)),
            placeHolder: vscode.l10n.t('Port'),
          },
        );
        remote = picked?.port;
        portName = ports.find(p => p.port === remote)?.name;
      } else {
        const value = await ask({
          title: vscode.l10n.t('Forward a Port of {0}', display(target)),
          prompt: vscode.l10n.t('Port in the cluster'),
          validateInput: validPort,
        });
        remote = value ? Number(value) : undefined;
      }
      if (!remote) {
        return;
      }
      const local = await ask({
        title: vscode.l10n.t('Forward a Port of {0}', display(target)),
        prompt: vscode.l10n.t('Local port. Leave empty to use any free port.'),
        validateInput: v => (v.trim() ? validPort(v) : undefined),
      });
      if (local === undefined) {
        return;
      }
      const {kubectl, target: kube} = await k8s.prepare(
        target.cluster,
        interactive(target),
      );
      const forward = await withProgress(
        vscode.l10n.t('Forwarding a port of {0}...', display(target)),
        () =>
          ctx.forwards.start(kubectl, kube, {
            cluster: target.cluster,
            resource: target.resource as 'pods' | 'services',
            namespace: target.namespace!,
            name: target.name,
            remotePort: remote,
            portName,
            localPort: local.trim() ? Number(local) : undefined,
          }),
      );
      const open = vscode.l10n.t('Open in Browser');
      const answer = await vscode.window.showInformationMessage(
        vscode.l10n.t(
          'Forwarding localhost:{0} to {1} port {2}.',
          String(forward.localPort),
          display(target),
          String(remote),
        ),
        open,
      );
      if (answer === open) {
        await openForward(forward);
      }
    },
  );

  /** https for the usual TLS ports or a port named https, else http */
  const openForward = (forward: PortForward) => {
    const tls =
      [443, 8443].includes(forward.remotePort) ||
      /^https/i.test(forward.portName ?? '');
    return vscode.env.openExternal(
      vscode.Uri.parse(
        `${tls ? 'https' : 'http'}://localhost:${forward.localPort}`,
      ),
    );
  };

  register(
    ctx,
    'appleContainer.k8s.portForward.open',
    async (node?: PortForwardTreeNode) => {
      if (node) {
        await openForward(node.resource);
      }
    },
  );

  register(
    ctx,
    'appleContainer.k8s.portForward.copy',
    async (node?: PortForwardTreeNode) => {
      if (node) {
        await vscode.env.clipboard.writeText(
          `localhost:${node.resource.localPort}`,
        );
      }
    },
  );

  register(
    ctx,
    'appleContainer.k8s.portForward.stop',
    (node?: PortForwardTreeNode) => {
      if (node) {
        ctx.forwards.stop(node.resource.id);
      }
    },
  );

  // A forward ends when its pod goes away or the cluster stops
  const onForwardExit = (
    forward: {name: string; localPort: number},
    stderr: string,
  ) => {
    // kubectl's last error line says why, e.g. the pod was deleted
    const reason = stderr.split('\n').filter(Boolean).pop();
    const message = vscode.l10n.t(
      'Port forwarding of {0} on localhost:{1} stopped.',
      forward.name,
      String(forward.localPort),
    );
    void vscode.window.showWarningMessage(
      reason ? `${message} ${reason}` : message,
    );
  };
  ctx.forwards.on('exit', onForwardExit);
  ctx.extension.subscriptions.push({
    dispose: () => ctx.forwards.off('exit', onForwardExit),
  });

  register(
    ctx,
    'appleContainer.k8s.cordon',
    async (node?: ClusterNodeTreeNode) => {
      const target = targetOf(node);
      if (target) {
        await k8s.run(
          target.cluster,
          ['cordon', target.name],
          interactive(target),
        );
        changed();
      }
    },
  );

  register(
    ctx,
    'appleContainer.k8s.uncordon',
    async (node?: ClusterNodeTreeNode) => {
      const target = targetOf(node);
      if (target) {
        await k8s.run(
          target.cluster,
          ['uncordon', target.name],
          interactive(target),
        );
        changed();
      }
    },
  );

  register(
    ctx,
    'appleContainer.k8s.drain',
    async (node?: ClusterNodeTreeNode) => {
      const target = targetOf(node);
      if (!target) {
        return;
      }
      if (
        !(await confirm(
          vscode.l10n.t('Drain node {0}?', target.name),
          vscode.l10n.t('Drain'),
          vscode.l10n.t(
            'The node is cordoned and its pods are evicted, also pods with emptyDir data and pods no controller recreates; DaemonSet pods stay. Cluster: {0}',
            target.cluster,
          ),
        ))
      ) {
        return;
      }
      // In a terminal, as drain waits for every eviction and reports each pod
      await kubectlTerminal(
        target,
        vscode.l10n.t('Drain: {0}', target.name),
        [
          'drain',
          target.name,
          '--ignore-daemonsets',
          '--delete-emptydir-data',
          '--force',
        ],
        'server',
      );
      changed();
    },
  );

  register(
    ctx,
    'appleContainer.k8s.trigger',
    async (node?: K8sItemTreeNode) => {
      const target = targetOf(node);
      if (!target) {
        return;
      }
      const suffix = Math.random().toString(36).slice(2, 5).padEnd(3, '0');
      const job = await ask({
        title: vscode.l10n.t('Trigger {0}', display(target)),
        prompt: vscode.l10n.t('Name of the new Job'),
        value: `${target.name.slice(0, 63 - 11)}-manual-${suffix}`,
        validateInput: v =>
          /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(v.trim())
            ? undefined
            : vscode.l10n.t(
                'Use at most 63 lowercase letters, digits and hyphens, starting and ending with a letter or digit',
              ),
      });
      if (!job) {
        return;
      }
      await k8s.run(
        target.cluster,
        [
          'create',
          'job',
          job.trim(),
          `--from=cronjob/${target.name}`,
          ...namespaceArgs(target),
        ],
        interactive(target),
      );
      changed();
      void vscode.window.showInformationMessage(
        vscode.l10n.t('Job {0} was created.', job.trim()),
      );
    },
  );

  register(
    ctx,
    'appleContainer.k8s.suspend',
    async (node?: K8sItemTreeNode) => {
      const target = targetOf(node);
      if (target) {
        await setSuspended(target, true);
      }
    },
  );

  register(ctx, 'appleContainer.k8s.resume', async (node?: K8sItemTreeNode) => {
    const target = targetOf(node);
    if (target) {
      await setSuspended(target, false);
    }
  });

  register(
    ctx,
    'appleContainer.k8s.serviceAccountKubeconfig',
    async (node?: K8sItemTreeNode) => {
      const target = targetOf(node);
      if (!target?.namespace) {
        return;
      }
      const durations = ['1h', '24h', '168h', '720h'];
      const picked = await vscode.window.showQuickPick(
        durations.map(d => ({label: d})),
        {
          title: vscode.l10n.t('Kubeconfig for {0}', display(target)),
          placeHolder: vscode.l10n.t(
            'Token lifetime (the API server may shorten it)',
          ),
        },
      );
      if (!picked) {
        return;
      }
      const {token, config} = await withProgress(
        vscode.l10n.t('Requesting a token for {0}...', display(target)),
        async () => ({
          // TokenRequest: a bound token that expires, not a legacy token Secret
          token: (
            await k8s.run(
              target.cluster,
              [
                'create',
                'token',
                target.name,
                ...namespaceArgs(target),
                `--duration=${picked.label}`,
              ],
              interactive(target),
            )
          ).trim(),
          config: JSON.parse(
            await k8s.run(
              target.cluster,
              [
                'config',
                'view',
                '--raw',
                '--minify',
                '--flatten',
                '-o',
                'json',
              ],
              interactive(target),
            ),
          ),
        }),
      );
      const cluster = config?.clusters?.[0]?.cluster ?? {};
      const doc = await vscode.workspace.openTextDocument({
        language: 'yaml',
        content: serviceAccountKubeconfig({
          cluster: target.cluster,
          server: String(cluster.server ?? ''),
          certificateAuthorityData: cluster['certificate-authority-data'],
          namespace: target.namespace,
          account: target.name,
          token,
        }),
      });
      await vscode.window.showTextDocument(doc);
    },
  );
}

const validPort = (value: string) => {
  const n = Number(value.trim());
  return Number.isInteger(n) && n >= 1 && n <= 65535
    ? undefined
    : vscode.l10n.t('Enter a port from 1 to 65535');
};
