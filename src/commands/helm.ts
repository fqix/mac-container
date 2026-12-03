// Helm releases and charts of a cluster, like Lens's Helm section: release values, manifest, notes and history,
// rollback, upgrade and uninstall; installing charts from the repositories helm knows, and adding, updating and
// removing those repositories (via the helm CLI)

import * as vscode from 'vscode';

import {
  chartVersions,
  HelmChart,
  isReleaseName,
  parseChartRef,
  parseHelmHistory,
} from '../services/helm';
import {relativeTime} from '../utils/i18n';
import type {
  HelmChartTreeNode,
  HelmReleaseTreeNode,
  HelmRepoNode,
} from '../views/clusters';
import {ask, CommandContext, confirm, register, withProgress} from './common';

/** What an untitled values editor installs or upgrades when Install / Upgrade is run on it */
interface Draft {
  mode: 'install' | 'upgrade';
  cluster: string;
  release: string;
  namespace: string;
  /** <repo>/<chart> */
  chart: string;
  version: string;
}

const DRAFT_CONTEXT = 'appleContainer.helmDraft';
/** helm install and upgrade return once the objects are created (no --wait), so this is generous */
const DEPLOY_TIMEOUT_MS = 5 * 60_000;

const releaseArgs = (node: HelmReleaseTreeNode) => [
  node.resource.release.name,
  '--namespace',
  node.resource.release.namespace,
];

const releaseName = (node: HelmReleaseTreeNode) =>
  `${node.resource.release.namespace}/${node.resource.release.name}`;

export function registerHelmCommands(ctx: CommandContext): void {
  const {helm} = ctx;
  const changed = () => {
    ctx.views.clusters.clearCache();
    ctx.views.clusters.refresh();
  };

  const drafts = new Map<string, Draft>();
  const updateDraftContext = () =>
    vscode.commands.executeCommand(
      'setContext',
      DRAFT_CONTEXT,
      drafts.has(vscode.window.activeTextEditor?.document.uri.toString() ?? ''),
    );
  ctx.extension.subscriptions.push(
    vscode.workspace.onDidCloseTextDocument(doc => {
      drafts.delete(doc.uri.toString());
      void updateDraftContext();
    }),
    vscode.window.onDidChangeActiveTextEditor(() => void updateDraftContext()),
  );

  /** Opens the values to install or upgrade with in an untitled editor; its title bar runs the deploy */
  const openDraft = async (draft: Draft, values: string) => {
    const header = [
      `# ${draft.mode === 'install' ? 'helm install' : 'helm upgrade'} ${draft.release} ${draft.chart} --version ${draft.version} --namespace ${draft.namespace}`,
      `# Cluster: ${draft.cluster}`,
      '',
    ].join('\n');
    const doc = await vscode.workspace.openTextDocument({
      language: 'yaml',
      content: header + (values.trim() === 'null' ? '{}\n' : values),
    });
    drafts.set(doc.uri.toString(), draft);
    await vscode.window.showTextDocument(doc);
    await updateDraftContext();
    void vscode.window.showInformationMessage(
      draft.mode === 'install'
        ? vscode.l10n.t(
            'Edit the values, then use Install / Upgrade in the editor title to install {0}.',
            draft.release,
          )
        : vscode.l10n.t(
            'Edit the values, then use Install / Upgrade in the editor title to upgrade {0}.',
            draft.release,
          ),
    );
  };

  const readOnly = (
    node: HelmReleaseTreeNode,
    what: 'values' | 'manifest' | 'notes',
    language: string,
  ) =>
    ctx.documents.open(
      `/helm/${node.resource.cluster}/${node.resource.release.namespace}/${node.resource.release.name}.${what}`,
      () =>
        helm.run(node.resource.cluster, [
          'get',
          what,
          ...releaseArgs(node),
          ...(what === 'values' ? ['--output', 'yaml'] : []),
        ]),
      language,
    );

  register(
    ctx,
    'appleContainer.helm.values',
    async (node?: HelmReleaseTreeNode) => {
      if (node) {
        await readOnly(node, 'values', 'yaml');
      }
    },
  );

  register(
    ctx,
    'appleContainer.helm.manifest',
    async (node?: HelmReleaseTreeNode) => {
      if (node) {
        await readOnly(node, 'manifest', 'yaml');
      }
    },
  );

  register(
    ctx,
    'appleContainer.helm.notes',
    async (node?: HelmReleaseTreeNode) => {
      if (node) {
        await readOnly(node, 'notes', 'markdown');
      }
    },
  );

  register(
    ctx,
    'appleContainer.helm.history',
    async (node?: HelmReleaseTreeNode) => {
      if (!node) {
        return;
      }
      await ctx.documents.open(
        `/helm/${node.resource.cluster}/${node.resource.release.namespace}/${node.resource.release.name}.history`,
        () =>
          helm.run(node.resource.cluster, ['history', ...releaseArgs(node)]),
        'plaintext',
      );
    },
  );

  register(
    ctx,
    'appleContainer.helm.rollback',
    async (node?: HelmReleaseTreeNode) => {
      if (!node) {
        return;
      }
      const {release, cluster} = node.resource;
      const history = parseHelmHistory(
        await withProgress(
          vscode.l10n.t('Reading the history of {0}...', releaseName(node)),
          () =>
            helm.run(cluster, [
              'history',
              ...releaseArgs(node),
              '--output',
              'json',
            ]),
        ),
      ).filter(r => r.revision !== release.revision);
      if (!history.length) {
        void vscode.window.showInformationMessage(
          vscode.l10n.t('{0} has no earlier revision.', releaseName(node)),
        );
        return;
      }
      const picked = await vscode.window.showQuickPick(
        history.map(r => ({
          label: String(r.revision),
          description: [
            r.chart,
            r.appVersion,
            r.status,
            relativeTime(r.updated),
          ]
            .filter(Boolean)
            .join(' · '),
          detail: r.description,
          revision: r.revision,
        })),
        {
          title: vscode.l10n.t('Roll Back {0}', releaseName(node)),
          placeHolder: vscode.l10n.t('Revision'),
        },
      );
      if (
        !picked ||
        !(await confirm(
          vscode.l10n.t(
            'Roll back {0} to revision {1}?',
            releaseName(node),
            picked.label,
          ),
          vscode.l10n.t('Roll Back'),
          vscode.l10n.t('Cluster: {0}', cluster),
        ))
      ) {
        return;
      }
      await withProgress(
        vscode.l10n.t('Rolling back {0}...', releaseName(node)),
        () =>
          helm.run(
            cluster,
            ['rollback', ...releaseArgs(node), String(picked.revision)],
            {timeoutMs: DEPLOY_TIMEOUT_MS},
          ),
      );
      changed();
    },
  );

  register(
    ctx,
    'appleContainer.helm.uninstall',
    async (node?: HelmReleaseTreeNode) => {
      if (
        !node ||
        !(await confirm(
          vscode.l10n.t('Uninstall {0}?', releaseName(node)),
          vscode.l10n.t('Uninstall'),
          vscode.l10n.t(
            'helm uninstall deletes the objects of the release and its history. Cluster: {0}',
            node.resource.cluster,
          ),
        ))
      ) {
        return;
      }
      await withProgress(
        vscode.l10n.t('Uninstalling {0}...', releaseName(node)),
        () =>
          helm.run(node.resource.cluster, ['uninstall', ...releaseArgs(node)], {
            timeoutMs: DEPLOY_TIMEOUT_MS,
          }),
      );
      changed();
    },
  );

  /** A version of chart `name` from the repositories (only `<repo>/<name>` when `only` is that), the current one marked */
  const pickChartVersion = async (
    name: string,
    title: string,
    current?: string,
    only?: string,
  ): Promise<HelmChart | undefined> => {
    const versions = chartVersions(
      await withProgress(
        vscode.l10n.t('Searching the Helm repositories for {0}...', name),
        () =>
          helm.local([
            'search',
            'repo',
            name,
            '--versions',
            '--output',
            'json',
          ]),
      ),
      name,
    ).filter(c => !only || c.name === only);
    if (!versions.length) {
      void vscode.window.showWarningMessage(
        vscode.l10n.t(
          'Chart {0} is in none of your Helm repositories. Add its repository first.',
          name,
        ),
      );
      return undefined;
    }
    const picked = await vscode.window.showQuickPick(
      versions.map(chart => ({
        label: chart.version,
        description: [
          chart.name,
          chart.appVersion,
          chart.version === current ? vscode.l10n.t('current') : undefined,
        ]
          .filter(Boolean)
          .join(' · '),
        chart,
      })),
      {title, placeHolder: vscode.l10n.t('Chart version')},
    );
    return picked?.chart;
  };

  register(
    ctx,
    'appleContainer.helm.upgrade',
    async (node?: HelmReleaseTreeNode) => {
      if (!node) {
        return;
      }
      const {release, cluster} = node.resource;
      const ref = parseChartRef(release.chart);
      if (!ref) {
        throw new Error(
          vscode.l10n.t('Cannot tell the chart of {0}.', releaseName(node)),
        );
      }
      const chart = await pickChartVersion(
        ref.name,
        vscode.l10n.t('Upgrade {0}', releaseName(node)),
        ref.version,
      );
      if (!chart) {
        return;
      }
      // The values the release was installed with, which the upgrade replaces
      const values = await helm.run(cluster, [
        'get',
        'values',
        ...releaseArgs(node),
        '--output',
        'yaml',
      ]);
      await openDraft(
        {
          mode: 'upgrade',
          cluster,
          release: release.name,
          namespace: release.namespace,
          chart: chart.name,
          version: chart.version,
        },
        values,
      );
    },
  );

  register(
    ctx,
    'appleContainer.helm.install',
    async (node?: HelmChartTreeNode) => {
      if (!node) {
        return;
      }
      const {cluster} = node.resource;
      const base = node.resource.chart.name.split('/').pop() ?? '';
      const chart = await pickChartVersion(
        base,
        vscode.l10n.t('Install {0}', node.resource.chart.name),
        undefined,
        node.resource.chart.name,
      );
      if (!chart) {
        return;
      }
      const release = await ask({
        title: vscode.l10n.t('Install {0}', chart.name),
        prompt: vscode.l10n.t('Release name'),
        value: base.slice(0, 53),
        validateInput: v =>
          isReleaseName(v.trim())
            ? undefined
            : vscode.l10n.t(
                'Use at most 53 lowercase letters, digits, hyphens and dots, starting and ending with a letter or digit',
              ),
      });
      if (!release) {
        return;
      }
      const namespace = await ask({
        title: vscode.l10n.t('Install {0}', chart.name),
        prompt: vscode.l10n.t('Namespace (created when missing)'),
        value: ctx.views.clusters.namespace ?? 'default',
        validateInput: v =>
          /^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$/.test(v.trim())
            ? undefined
            : vscode.l10n.t(
                'Use at most 63 lowercase letters, digits and hyphens, starting and ending with a letter or digit',
              ),
      });
      if (!namespace) {
        return;
      }
      const values = await withProgress(
        vscode.l10n.t('Reading the values of {0}...', chart.name),
        () =>
          helm.local([
            'show',
            'values',
            chart.name,
            '--version',
            chart.version,
          ]),
      );
      await openDraft(
        {
          mode: 'install',
          cluster,
          release: release.trim(),
          namespace: namespace.trim(),
          chart: chart.name,
          version: chart.version,
        },
        values,
      );
    },
  );

  register(ctx, 'appleContainer.helm.deploy', async (uri?: vscode.Uri) => {
    const doc = uri
      ? await vscode.workspace.openTextDocument(uri)
      : vscode.window.activeTextEditor?.document;
    const draft = doc && drafts.get(doc.uri.toString());
    if (!doc || !draft) {
      return;
    }
    const install = draft.mode === 'install';
    const action = install
      ? vscode.l10n.t('Install')
      : vscode.l10n.t('Upgrade');
    if (
      !(await confirm(
        install
          ? vscode.l10n.t(
              'Install {0} {1} as {2} in namespace {3}?',
              draft.chart,
              draft.version,
              draft.release,
              draft.namespace,
            )
          : vscode.l10n.t(
              'Upgrade {0} to {1} {2}?',
              `${draft.namespace}/${draft.release}`,
              draft.chart,
              draft.version,
            ),
        action,
        vscode.l10n.t('Cluster: {0}', draft.cluster),
      ))
    ) {
      return;
    }
    const out = await withProgress(
      install
        ? vscode.l10n.t('Installing {0}...', draft.release)
        : vscode.l10n.t('Upgrading {0}...', draft.release),
      () =>
        helm.run(
          draft.cluster,
          [
            install ? 'install' : 'upgrade',
            draft.release,
            draft.chart,
            '--version',
            draft.version,
            '--namespace',
            draft.namespace,
            ...(install ? ['--create-namespace'] : []),
            '--values',
            '-',
          ],
          {input: doc.getText(), timeoutMs: DEPLOY_TIMEOUT_MS},
        ),
    );
    changed();
    // helm prints the release status and the chart's notes
    await ctx.documents.open(
      `/helm/${draft.cluster}/${draft.namespace}/${draft.release}.${draft.mode}.log`,
      async () => out,
      'plaintext',
    );
  });

  register(ctx, 'appleContainer.helm.addRepo', async () => {
    const name = await ask({
      title: vscode.l10n.t('Add Helm Repository'),
      prompt: vscode.l10n.t('Repository name, e.g. bitnami'),
      validateInput: v =>
        /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(v.trim())
          ? undefined
          : vscode.l10n.t('Use letters, digits, dots, hyphens and underscores'),
    });
    if (!name) {
      return;
    }
    const url = await ask({
      title: vscode.l10n.t('Add Helm Repository'),
      prompt: vscode.l10n.t(
        'Repository URL, e.g. https://charts.bitnami.com/bitnami',
      ),
      validateInput: v =>
        /^(https?|oci):\/\/\S+$/.test(v.trim())
          ? undefined
          : vscode.l10n.t('Enter an http(s) URL'),
    });
    if (!url) {
      return;
    }
    await withProgress(
      vscode.l10n.t('Adding Helm repository {0}...', name),
      () =>
        helm.local(['repo', 'add', name.trim(), url.trim()], {
          timeoutMs: 2 * 60_000,
        }),
    );
    changed();
  });

  register(ctx, 'appleContainer.helm.updateRepos', async () => {
    await withProgress(vscode.l10n.t('Updating Helm repositories...'), () =>
      helm.local(['repo', 'update'], {timeoutMs: 5 * 60_000}),
    );
    changed();
  });

  register(
    ctx,
    'appleContainer.helm.removeRepo',
    async (node?: HelmRepoNode) => {
      if (
        !node ||
        !(await confirm(
          vscode.l10n.t('Remove Helm repository {0}?', node.repo.name),
          vscode.l10n.t('Remove'),
          vscode.l10n.t(
            'helm repo remove only forgets the repository; installed releases stay.',
          ),
        ))
      ) {
        return;
      }
      await helm.local(['repo', 'remove', node.repo.name]);
      changed();
    },
  );
}
