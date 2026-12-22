// Kubernetes clusters of `container cluster` and restartable clusters (src/services/restartableCluster.ts), browsed
// like Lens: Nodes, Workloads, Config, Network, Storage, Namespaces, Events, Helm, Access Control and Custom Resources
// under each cluster. Cluster and node containers come from the container CLI, Helm from the helm CLI, the rest from
// kubectl with an extension-owned kubeconfig.

import * as vscode from 'vscode';

import type {ContainerCli} from '../services/cli';
import {isClusterUnsupported} from '../services/cluster';
import {listAllClusters} from '../services/restartableCluster';
import {
  K8S_KINDS,
  K8sGroup,
  K8sItem,
  K8sKind,
  K8sLevel,
  K8sNodeInfo,
  parseK8sList,
  parseK8sNodes,
} from '../services/k8s';
import {
  HelmChart,
  HelmRelease,
  HelmRepo,
  isNoReposError,
  parseHelmCharts,
  parseHelmReleases,
  parseHelmRepos,
} from '../services/helm';
import type {PortForward, PortForwards} from '../services/portForward';
import {
  CustomKind,
  groupCustomKinds,
  isCustomKind,
  parseCrds,
  summarizeCustom,
} from '../services/k8sCustom';
import type {ServiceMonitor} from '../services/state';
import type {ClusterNode, ClusterSummary} from '../models/types';
import {describeError, relativeTime} from '../utils/i18n';
import {HelmAccess, HelmMissingError} from '../ui/helm';
import {K8sAccess, KubectlMissingError} from '../ui/kubectl';
import {ResourceNode, ResourceProvider, TreeNode} from './base';

/** A node of a cluster: a container named after the node, which `container ls` does not list */
export interface ClusterNodeRef {
  cluster: string;
  /** Kubernetes version of the cluster, for a matching kubectl download */
  version?: string;
  node: ClusterNode;
  /** The Kubernetes Node of the same name, when kubectl could read it */
  k8s?: K8sNodeInfo;
}

export type ClusterNodeTreeNode = ResourceNode<ClusterNodeRef>;

/** A Kubernetes object in the tree */
export interface K8sRef {
  cluster: string;
  version?: string;
  item: K8sItem;
}

export type K8sItemTreeNode = ResourceNode<K8sRef>;

/** A Helm release in the tree */
export interface HelmReleaseRef {
  cluster: string;
  release: HelmRelease;
}

export type HelmReleaseTreeNode = ResourceNode<HelmReleaseRef>;

/** A chart of a Helm repository in the tree */
export interface HelmChartRef {
  cluster: string;
  chart: HelmChart;
}

export type HelmChartTreeNode = ResourceNode<HelmChartRef>;

export type PortForwardTreeNode = ResourceNode<PortForward>;

type Section = 'nodes' | K8sGroup | 'helm';

/** Sections of a running cluster, in Lens's order */
const SECTIONS: Section[] = [
  'nodes',
  'workloads',
  'config',
  'network',
  'storage',
  'namespaces',
  'events',
  'helm',
  'access',
  'custom',
];

export class SectionNode extends vscode.TreeItem {
  constructor(
    readonly cluster: ClusterSummary,
    readonly section: Section,
  ) {
    super(sectionLabel(section), vscode.TreeItemCollapsibleState.Collapsed);
    this.id = `cluster:${cluster.name}:${section}`;
    this.contextValue = `k8s.section.${section}`;
    this.iconPath = new vscode.ThemeIcon(SECTION_ICONS[section]);
  }
}

export class KindNode extends vscode.TreeItem {
  constructor(
    readonly cluster: ClusterSummary,
    readonly kind: K8sKind,
  ) {
    super(kind.label, vscode.TreeItemCollapsibleState.Collapsed);
    this.id = `cluster:${cluster.name}:kind:${kind.resource}`;
    this.contextValue = 'k8s.kind';
    this.iconPath = new vscode.ThemeIcon(kind.icon);
  }
}

/** An API group of custom resources, e.g. trainer.kubeflow.org, holding the kinds its definitions add */
export class ApiGroupNode extends vscode.TreeItem {
  constructor(
    readonly cluster: ClusterSummary,
    readonly apiGroup: string,
    readonly kinds: CustomKind[],
  ) {
    super(apiGroup, vscode.TreeItemCollapsibleState.Collapsed);
    this.id = `cluster:${cluster.name}:apiGroup:${apiGroup}`;
    this.contextValue = 'k8s.apiGroup';
    this.iconPath = new vscode.ThemeIcon('symbol-namespace');
  }
}

/** Releases or Charts under the Helm section */
export class HelmFolderNode extends vscode.TreeItem {
  constructor(
    readonly cluster: ClusterSummary,
    readonly folder: 'releases' | 'charts',
  ) {
    super(
      folder === 'releases'
        ? vscode.l10n.t('Releases')
        : vscode.l10n.t('Charts'),
      vscode.TreeItemCollapsibleState.Collapsed,
    );
    this.id = `cluster:${cluster.name}:helm:${folder}`;
    this.contextValue = `helm.${folder}`;
    this.iconPath = new vscode.ThemeIcon(
      folder === 'releases' ? 'rocket' : 'package',
    );
  }
}

/** A Helm repository, holding its charts */
export class HelmRepoNode extends vscode.TreeItem {
  constructor(
    readonly cluster: ClusterSummary,
    readonly repo: HelmRepo,
  ) {
    super(repo.name, vscode.TreeItemCollapsibleState.Collapsed);
    this.id = `cluster:${cluster.name}:helm:repo:${repo.name}`;
    this.contextValue = 'helm.repo';
    this.description = repo.url;
    this.tooltip = repo.url;
    this.iconPath = new vscode.ThemeIcon('repo');
  }
}

/** Port Forwarding under Network: the forwards the extension runs for the cluster */
export class PortForwardsNode extends vscode.TreeItem {
  constructor(readonly cluster: ClusterSummary) {
    super(
      vscode.l10n.t('Port Forwarding'),
      vscode.TreeItemCollapsibleState.Collapsed,
    );
    this.id = `cluster:${cluster.name}:portForwards`;
    this.contextValue = 'k8s.portForwards';
    this.iconPath = new vscode.ThemeIcon('plug');
  }
}

/** An informational row, e.g. a kubectl error or the offer to download kubectl */
class InfoNode extends vscode.TreeItem {
  constructor(message: string, icon: string, command?: vscode.Command) {
    super(message, vscode.TreeItemCollapsibleState.None);
    this.iconPath = new vscode.ThemeIcon(icon);
    this.tooltip = message;
    this.command = command;
  }
}

const SECTION_ICONS: Record<Section, string> = {
  nodes: 'server',
  workloads: 'layers',
  config: 'settings-gear',
  network: 'globe',
  storage: 'database',
  namespaces: 'symbol-namespace',
  events: 'bell',
  helm: 'package',
  access: 'shield',
  custom: 'symbol-class',
};

function sectionLabel(section: Section): string {
  switch (section) {
    case 'nodes':
      return vscode.l10n.t('Nodes');
    case 'workloads':
      return vscode.l10n.t('Workloads');
    case 'config':
      return vscode.l10n.t('Config');
    case 'network':
      return vscode.l10n.t('Network');
    case 'storage':
      return vscode.l10n.t('Storage');
    case 'namespaces':
      return vscode.l10n.t('Namespaces');
    case 'events':
      return vscode.l10n.t('Events');
    case 'helm':
      return vscode.l10n.t('Helm');
    case 'access':
      return vscode.l10n.t('Access Control');
    case 'custom':
      return vscode.l10n.t('Custom Resources');
  }
}

const LEVEL_COLORS: Record<K8sLevel, string | undefined> = {
  ok: 'testing.iconPassed',
  warn: 'problemsWarningIcon.foreground',
  error: 'problemsErrorIcon.foreground',
  none: undefined,
};

const running = (state: string | undefined) => state === 'running';

/** globalState key of the cluster the view shows */
const SELECTED_KEY = 'appleContainer.cluster.selected';
/** globalState key of the namespace shown per cluster; a missing entry shows all namespaces */
const NAMESPACES_KEY = 'appleContainer.cluster.namespaces';

/** kubectl lists are reused this long, so polling the view does not run kubectl for every open folder each time */
const CACHE_MS = 10_000;

export class ClustersProvider extends ResourceProvider<ClusterSummary> {
  private readonly cache = new Map<
    string,
    {time: number; value: Promise<unknown>}
  >();
  private listed: ClusterSummary[] = [];
  /** Set by rootNodes, to tell whether the last root listing reached it */
  private listedNow = false;
  private shown: ClusterSummary | undefined;
  private readonly shownEmitter = new vscode.EventEmitter<
    ClusterSummary | undefined
  >();
  /** Fires when the shown cluster, or its state, changes; the view title shows it */
  readonly onDidChangeCluster = this.shownEmitter.event;

  constructor(
    monitor: ServiceMonitor,
    private readonly cli: ContainerCli,
    private readonly k8s: K8sAccess,
    private readonly helm: HelmAccess,
    private readonly forwards: PortForwards,
    private readonly state: vscode.Memento,
  ) {
    super(monitor);
    const onForwards = () => this.refresh();
    forwards.on('change', onForwards);
    this.disposeForwards = () => forwards.off('change', onForwards);
    k8s.kubeconfigs.kindOf = name =>
      this.listed.find(cluster => cluster.name === name)?.kind;
  }

  private readonly disposeForwards: () => void;

  override dispose(): void {
    this.disposeForwards();
    this.shownEmitter.dispose();
    super.dispose();
  }

  /** Drops cached kubectl output, e.g. for an explicit refresh or after a change */
  clearCache(): void {
    this.cache.clear();
  }

  private cached<T>(key: string, load: () => Promise<T>): Promise<T> {
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.time < CACHE_MS) {
      return hit.value as Promise<T>;
    }
    const value = load();
    this.cache.set(key, {time: Date.now(), value});
    // Failures are not cached; a newer load that replaced this one stays
    value.catch(() => {
      if (this.cache.get(key)?.value === value) {
        this.cache.delete(key);
      }
    });
    return value;
  }

  protected async fetch(): Promise<ClusterSummary[]> {
    try {
      return await listAllClusters(this.cli);
    } catch (error) {
      // A CLI without the cluster subcommand hides the view (package.json `when`)
      if (isClusterUnsupported(error)) {
        await vscode.commands.executeCommand(
          'setContext',
          'appleContainer.clustersUnsupported',
          true,
        );
        return [];
      }
      throw error;
    }
  }

  /** The cluster the view shows; the tree lists its sections, not the clusters */
  get current(): ClusterSummary | undefined {
    return this.shown;
  }

  /** All clusters of the last listing, for the switcher */
  get clusters(): ClusterSummary[] {
    return this.listed;
  }

  /** Shows `name` from now on, also in later sessions */
  async select(name: string): Promise<void> {
    await this.state.update(SELECTED_KEY, name);
    this.refresh();
  }

  /** Namespace the namespaced kinds are listed in for the shown cluster; undefined lists all namespaces */
  get namespace(): string | undefined {
    const name = this.shown?.name;
    return name
      ? this.state.get<Record<string, string>>(NAMESPACES_KEY, {})[name]
      : undefined;
  }

  /** Lists `namespace` (all namespaces when undefined) of the shown cluster from now on */
  async selectNamespace(namespace: string | undefined): Promise<void> {
    const name = this.shown?.name;
    if (!name) {
      return;
    }
    const all = {...this.state.get<Record<string, string>>(NAMESPACES_KEY, {})};
    if (namespace) {
      all[name] = namespace;
    } else {
      delete all[name];
    }
    await this.state.update(NAMESPACES_KEY, all);
    this.shownEmitter.fire(this.shown);
    this.clearCache();
    this.refresh();
  }

  /** Namespace names of the shown cluster, for the namespace switcher */
  async namespaces(): Promise<string[]> {
    const cluster = this.shown;
    if (!cluster) {
      return [];
    }
    const items = parseK8sList(
      'namespaces',
      await this.k8s.json(cluster.name, ['get', 'namespaces'], {
        interactive: true,
        version: cluster.kubernetesVersion,
      }),
    );
    return items.map(item => item.name);
  }

  override async getChildren(element?: TreeNode): Promise<TreeNode[]> {
    if (element) {
      return super.getChildren(element);
    }
    this.listedNow = false;
    const nodes = await super.getChildren();
    // The base skipped rootNodes (service stopped, CLI missing or a listing error): no cluster is shown, so the title
    // and the title bar actions do not act on a stale one
    if (!this.listedNow) {
      this.listed = [];
      this.setShown(undefined);
    }
    return nodes;
  }

  protected override rootNodes(clusters: ClusterSummary[]): TreeNode[] {
    this.listedNow = true;
    this.listed = clusters;
    const selected = this.state.get<string>(SELECTED_KEY);
    const cluster = clusters.find(c => c.name === selected) ?? clusters[0];
    this.setShown(cluster);
    if (!cluster) {
      // Empty: viewsWelcome offers to create one
      return [];
    }
    // Without a running cluster there is no API server, only its node containers
    const sections: Section[] = running(cluster.state) ? SECTIONS : ['nodes'];
    return sections.map(section => new SectionNode(cluster, section));
  }

  private setShown(cluster: ClusterSummary | undefined): void {
    const key = (c: ClusterSummary | undefined) =>
      c
        ? `${c.kind}|${c.name}|${c.state}|${c.kubernetesVersion}|${c.nodes.length}`
        : '';
    if (key(cluster) === key(this.shown)) {
      return;
    }
    this.shown = cluster;
    void vscode.commands.executeCommand(
      'setContext',
      'appleContainer.hasCluster',
      !!cluster,
    );
    // Start / Stop are offered for restartable clusters only, by state
    void vscode.commands.executeCommand(
      'setContext',
      'appleContainer.clusterKind',
      cluster?.kind,
    );
    void vscode.commands.executeCommand(
      'setContext',
      'appleContainer.clusterState',
      cluster?.state,
    );
    this.shownEmitter.fire(cluster);
  }

  protected override async childNodes(element: TreeNode): Promise<TreeNode[]> {
    if (element instanceof SectionNode) {
      const {cluster, section} = element;
      if (section === 'nodes') {
        return this.nodeItems(cluster);
      }
      if (section === 'helm') {
        return [
          new HelmFolderNode(cluster, 'releases'),
          new HelmFolderNode(cluster, 'charts'),
        ];
      }
      const kinds = await this.served(
        cluster,
        K8S_KINDS.filter(k => k.group === section),
      );
      if (section === 'custom') {
        return this.customNodes(cluster, kinds);
      }
      // Namespaces and Events have a single kind, listed directly like Lens does
      if (kinds.length === 1) {
        return this.kindItems(cluster, kinds[0]);
      }
      const nodes: TreeNode[] = kinds.map(kind => new KindNode(cluster, kind));
      return section === 'network'
        ? [...nodes, new PortForwardsNode(cluster)]
        : nodes;
    }
    if (element instanceof HelmFolderNode) {
      return element.folder === 'releases'
        ? this.releaseItems(element.cluster)
        : this.repoNodes(element.cluster);
    }
    if (element instanceof HelmRepoNode) {
      return this.chartItems(element.cluster, element.repo);
    }
    if (element instanceof PortForwardsNode) {
      const forwards = this.forwards.of(element.cluster.name);
      return forwards.length
        ? forwards.map(forward => this.forwardItem(forward))
        : [new InfoNode(vscode.l10n.t('None'), 'info')];
    }
    if (element instanceof ApiGroupNode) {
      return element.kinds.map(kind => new KindNode(element.cluster, kind));
    }
    if (element instanceof KindNode) {
      return this.kindItems(element.cluster, element.kind);
    }
    return [];
  }

  /**
   * `kinds` without the optional ones the cluster does not serve. When `kubectl api-resources` fails (it also fails
   * when one aggregated API is down), every kind is kept and an unserved one shows its error when expanded.
   */
  private async served(
    cluster: ClusterSummary,
    kinds: K8sKind[],
  ): Promise<K8sKind[]> {
    if (!kinds.some(kind => kind.optional)) {
      return kinds;
    }
    let names: Set<string>;
    try {
      names = await this.cached(
        `${cluster.name}/api-resources`,
        async () =>
          new Set(
            (await this.k8s.run(cluster.name, ['api-resources', '-o', 'name']))
              .split('\n')
              .map(line => line.trim())
              .filter(Boolean),
          ),
      );
    } catch {
      return kinds;
    }
    return kinds.filter(kind => !kind.optional || names.has(kind.resource));
  }

  /** Releases in the selected namespace (all namespaces when none) */
  private async releaseItems(cluster: ClusterSummary): Promise<TreeNode[]> {
    const namespace = this.namespace;
    try {
      const releases = await this.cached(
        `${cluster.name}/helm/releases/${namespace ?? '*'}`,
        async () =>
          parseHelmReleases(
            await this.helm.run(cluster.name, [
              'list',
              // Every state but uninstalled, like Lens; helm 4 has no --all, and helm 3 lists deployed and failed
              // releases only without a state flag
              '--deployed',
              '--failed',
              '--pending',
              '--superseded',
              '--uninstalling',
              ...(namespace
                ? ['--namespace', namespace]
                : ['--all-namespaces']),
              '--output',
              'json',
            ]),
          ),
      );
      if (!releases.length) {
        return [new InfoNode(vscode.l10n.t('None'), 'info')];
      }
      return releases.map(release => this.releaseItem(cluster, release));
    } catch (error) {
      return [this.problemNode(cluster, error)];
    }
  }

  private releaseItem(
    cluster: ClusterSummary,
    release: HelmRelease,
  ): HelmReleaseTreeNode {
    const node = new ResourceNode<HelmReleaseRef>(
      {cluster: cluster.name, release},
      release.name,
    );
    node.id = `cluster:${cluster.name}:helm:release:${release.namespace}/${release.name}`;
    node.contextValue = 'helm.release';
    const color = LEVEL_COLORS[release.level];
    node.iconPath = new vscode.ThemeIcon(
      'rocket',
      color ? new vscode.ThemeColor(color) : undefined,
    );
    node.description = [
      this.namespace ? undefined : release.namespace,
      release.status,
      release.chart,
      `rev ${release.revision}`,
      relativeTime(release.updated),
    ]
      .filter(Boolean)
      .join(' · ');
    const md = new vscode.MarkdownString();
    md.appendMarkdown('**').appendText(release.name).appendMarkdown('**\n\n');
    const rows: [string, string | undefined][] = [
      [vscode.l10n.t('Namespace'), release.namespace],
      [vscode.l10n.t('Status'), release.status],
      [vscode.l10n.t('Chart'), release.chart],
      [vscode.l10n.t('App Version'), release.appVersion],
      [vscode.l10n.t('Revision'), String(release.revision)],
      [vscode.l10n.t('Updated'), relativeTime(release.updated)],
    ];
    for (const [k, v] of rows) {
      if (v) {
        md.appendMarkdown(`- ${k}: `).appendText(v).appendMarkdown('\n');
      }
    }
    node.tooltip = md;
    return node;
  }

  private async repoNodes(cluster: ClusterSummary): Promise<TreeNode[]> {
    try {
      const repos = await this.cached('helm/repos', async () => {
        try {
          return parseHelmRepos(
            await this.helm.local(['repo', 'list', '-o', 'json']),
          );
        } catch (error) {
          if (isNoReposError(error)) {
            return [];
          }
          throw error;
        }
      });
      if (!repos.length) {
        return [
          new InfoNode(
            vscode.l10n.t('No Helm repositories. Click to add one.'),
            'add',
            {
              title: vscode.l10n.t('Add Helm Repository'),
              command: 'appleContainer.helm.addRepo',
            },
          ),
        ];
      }
      return repos.map(repo => new HelmRepoNode(cluster, repo));
    } catch (error) {
      return [this.problemNode(cluster, error)];
    }
  }

  private async chartItems(
    cluster: ClusterSummary,
    repo: HelmRepo,
  ): Promise<TreeNode[]> {
    try {
      const charts = await this.cached(`helm/charts/${repo.name}`, async () =>
        parseHelmCharts(
          await this.helm.local([
            'search',
            'repo',
            `${repo.name}/`,
            '-o',
            'json',
          ]),
          repo.name,
        ),
      );
      if (!charts.length) {
        // Also what a repository shows before `helm repo update` downloads its index
        return [
          new InfoNode(
            vscode.l10n.t(
              'No charts found. Click to update the Helm repositories.',
            ),
            'refresh',
            {
              title: vscode.l10n.t('Update Helm Repositories'),
              command: 'appleContainer.helm.updateRepos',
            },
          ),
        ];
      }
      return charts.map(chart => {
        const node = new ResourceNode<HelmChartRef>(
          {cluster: cluster.name, chart},
          chart.name.slice(repo.name.length + 1),
        );
        node.id = `cluster:${cluster.name}:helm:chart:${chart.name}`;
        node.contextValue = 'helm.chart';
        node.iconPath = new vscode.ThemeIcon('package');
        node.description = [chart.version, chart.appVersion]
          .filter(Boolean)
          .join(' · ');
        node.tooltip = [chart.name, chart.description]
          .filter(Boolean)
          .join('\n\n');
        return node;
      });
    } catch (error) {
      return [this.problemNode(cluster, error)];
    }
  }

  private forwardItem(forward: PortForward): PortForwardTreeNode {
    const kind = forward.resource === 'services' ? 'svc' : 'pod';
    const node = new ResourceNode<PortForward>(
      forward,
      `${kind}/${forward.name}:${forward.remotePort}`,
    );
    node.id = `portForward:${forward.id}`;
    node.contextValue = 'k8s.portForward';
    node.iconPath = new vscode.ThemeIcon(
      'plug',
      new vscode.ThemeColor('testing.iconPassed'),
    );
    node.description = `${this.namespace ? '' : `${forward.namespace} · `}localhost:${forward.localPort}`;
    node.tooltip = `http://localhost:${forward.localPort} → ${forward.namespace}/${kind}/${forward.name}:${forward.remotePort}`;
    return node;
  }

  /** The definitions, then one folder per API group of the kinds they add, like Lens's Custom Resources */
  private async customNodes(
    cluster: ClusterSummary,
    builtIn: K8sKind[],
  ): Promise<TreeNode[]> {
    const definitions = builtIn.map(kind => new KindNode(cluster, kind));
    try {
      const kinds = await this.cached(`${cluster.name}/crds`, async () =>
        parseCrds(
          await this.k8s.json(cluster.name, [
            'get',
            'customresourcedefinitions',
          ]),
        ),
      );
      return [
        ...definitions,
        ...groupCustomKinds(kinds).map(
          ([apiGroup, groupKinds]) =>
            new ApiGroupNode(cluster, apiGroup, groupKinds),
        ),
      ];
    } catch (error) {
      return [...definitions, this.problemNode(cluster, error)];
    }
  }

  private async nodeItems(cluster: ClusterSummary): Promise<TreeNode[]> {
    let k8sNodes: K8sNodeInfo[] = [];
    let problem: TreeNode | undefined;
    if (running(cluster.state)) {
      try {
        k8sNodes = await this.cached(`${cluster.name}/nodes`, async () =>
          parseK8sNodes(await this.k8s.json(cluster.name, ['get', 'nodes'])),
        );
      } catch (error) {
        problem = this.problemNode(cluster, error);
      }
    }
    const items = cluster.nodes.map(node =>
      this.nodeItem(
        cluster,
        node,
        k8sNodes.find(n => n.name === node.name),
      ),
    );
    return problem ? [...items, problem] : items;
  }

  private async kindItems(
    cluster: ClusterSummary,
    kind: K8sKind,
  ): Promise<TreeNode[]> {
    const namespace = kind.namespaced ? this.namespace : undefined;
    const scope = !kind.namespaced
      ? []
      : namespace
        ? ['--namespace', namespace]
        : ['--all-namespaces'];
    try {
      const items = await this.cached(
        `${cluster.name}/${kind.resource}/${namespace ?? '*'}`,
        async () =>
          parseK8sList(
            kind.resource,
            await this.k8s.json(cluster.name, ['get', kind.resource, ...scope]),
            undefined,
            isCustomKind(kind)
              ? obj => summarizeCustom(kind, obj, relativeTime)
              : undefined,
          ),
      );
      if (!items.length) {
        return [new InfoNode(vscode.l10n.t('None'), 'info')];
      }
      return items.map(item => this.itemNode(cluster, kind, item));
    } catch (error) {
      return [this.problemNode(cluster, error)];
    }
  }

  private problemNode(cluster: ClusterSummary, error: unknown): TreeNode {
    if (error instanceof HelmMissingError) {
      return new InfoNode(
        vscode.l10n.t(
          'Helm was not found. Install it (brew install helm) or click to set its path.',
        ),
        'warning',
        {
          title: vscode.l10n.t('Settings'),
          command: 'workbench.action.openSettings',
          arguments: ['appleContainer.helmPath'],
        },
      );
    }
    if (error instanceof KubectlMissingError) {
      return new InfoNode(
        vscode.l10n.t('kubectl was not found. Click to download it.'),
        'cloud-download',
        {
          title: vscode.l10n.t('Download kubectl'),
          command: 'appleContainer.kubectl.download',
          arguments: [cluster.kubernetesVersion],
        },
      );
    }
    const node = new InfoNode(describeError(error), 'error');
    node.iconPath = new vscode.ThemeIcon(
      'error',
      new vscode.ThemeColor('errorForeground'),
    );
    return node;
  }

  private itemNode(
    cluster: ClusterSummary,
    kind: K8sKind,
    item: K8sItem,
  ): K8sItemTreeNode {
    const isEvent = kind.resource === 'events';
    // With one namespace selected, repeating it on every row is noise
    const namespace = this.namespace ? undefined : item.namespace;
    // Events are read by reason and object, like Lens does; their own names are generated
    const node = new ResourceNode<K8sRef>(
      {cluster: cluster.name, version: cluster.kubernetesVersion, item},
      isEvent
        ? `${item.status ?? ''} ${item.details[0] ?? ''}`.trim()
        : item.name,
    );
    node.id = `cluster:${cluster.name}:${kind.resource}:${item.namespace ?? ''}/${item.name}`;
    // Suspend or Resume is offered by state
    node.contextValue = `k8s.item.${kind.resource}${item.suspended ? '.suspended' : ''}`;
    const color = LEVEL_COLORS[item.level];
    node.iconPath = new vscode.ThemeIcon(
      kind.icon,
      color ? new vscode.ThemeColor(color) : undefined,
    );
    node.description = (
      isEvent
        ? [namespace, ...item.details.slice(1), relativeTime(item.createdAt)]
        : [
            namespace,
            item.status,
            ...item.details.slice(0, 2),
            relativeTime(item.createdAt),
          ]
    )
      .filter(Boolean)
      .join(' · ');
    const md = new vscode.MarkdownString();
    md.appendMarkdown('**').appendText(item.name).appendMarkdown('**\n\n');
    const rows: [string, string | undefined][] = [
      [vscode.l10n.t('Kind'), kind.label],
      [vscode.l10n.t('Namespace'), item.namespace],
      [vscode.l10n.t('Status'), item.status],
      [vscode.l10n.t('Created'), relativeTime(item.createdAt)],
    ];
    for (const [k, v] of rows) {
      if (v) {
        md.appendMarkdown(`- ${k}: `).appendText(v).appendMarkdown('\n');
      }
    }
    for (const detail of item.details) {
      md.appendMarkdown('- ').appendText(detail).appendMarkdown('\n');
    }
    node.tooltip = md;
    return node;
  }

  private nodeItem(
    cluster: ClusterSummary,
    node: ClusterNode,
    k8s: K8sNodeInfo | undefined,
  ): ClusterNodeTreeNode {
    const item = new ResourceNode<ClusterNodeRef>(
      {cluster: cluster.name, version: cluster.kubernetesVersion, node, k8s},
      node.name,
    );
    item.id = `cluster:${cluster.name}:node:${node.name}`;
    // Only a running node can be exec'd into or sampled; Cordon or Uncordon is offered by its Kubernetes Node
    item.contextValue = !running(node.status)
      ? 'clusterNode'
      : k8s
        ? `clusterNode.running.${k8s.unschedulable ? 'cordoned' : 'schedulable'}`
        : 'clusterNode.running';
    // Only a restartable cluster can lose a node, and never its control plane
    if (
      cluster.kind === 'restartable' &&
      !node.roles.includes('control-plane')
    ) {
      item.contextValue += '.worker';
    }
    const healthy = running(node.status) && (k8s ? k8s.ready : true);
    item.iconPath = new vscode.ThemeIcon(
      node.roles.includes('control-plane') ? 'server-process' : 'server',
      new vscode.ThemeColor(
        healthy
          ? 'testing.iconPassed'
          : running(node.status)
            ? 'problemsWarningIcon.foreground'
            : 'disabledForeground',
      ),
    );
    item.description = [
      running(node.status)
        ? k8s?.status
        : (node.status ?? vscode.l10n.t('unknown')),
      node.roles.join(', '),
      node.addresses[0],
      node.ports.join(', '),
      k8s?.kubeletVersion,
    ]
      .filter(Boolean)
      .join(' · ');
    const md = new vscode.MarkdownString();
    md.appendMarkdown('**').appendText(node.name).appendMarkdown('**\n\n');
    const rows: [string, string | undefined][] = [
      [vscode.l10n.t('Roles'), node.roles.join(', ')],
      [vscode.l10n.t('State'), node.status],
      [vscode.l10n.t('Kubernetes'), k8s?.status],
      [vscode.l10n.t('Kubelet'), k8s?.kubeletVersion],
      [vscode.l10n.t('Addresses'), node.addresses.join(', ')],
      [vscode.l10n.t('Ports'), node.ports.join(', ')],
    ];
    for (const [k, v] of rows) {
      if (v) {
        md.appendMarkdown(`- ${k}: `).appendText(v).appendMarkdown('\n');
      }
    }
    item.tooltip = md;
    return item;
  }
}
