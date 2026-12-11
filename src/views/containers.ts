import * as path from 'path';

import * as vscode from 'vscode';

import type {ContainerCli} from '../services/cli';
import {ComposeProject, groupByComposeProject} from '../services/compose';
import type {FsEntry} from '../services/containerFs';
import {isClusterNode} from '../services/restartableCluster';
import {isVolumeHelper} from '../services/volumeFs';
import {
  containerFileUri,
  type ContainerFileSystem,
} from '../ui/containerFileSystem';
import {describeError, relativeTime} from '../utils/i18n';
import {formatBytes, formatPort, shortImageName} from '../utils/parse';
import {
  containerPortUrl,
  type ListeningPort,
  LISTENING_PORTS_SCRIPT,
  parseListeningPorts,
} from '../utils/ports';
import type {ServiceMonitor} from '../services/state';
import type {
  ContainerMount,
  ContainerSummary,
  PortMapping,
} from '../models/types';
import {ResourceNode, ResourceProvider, TreeNode} from './base';

export type ContainerNode = ResourceNode<ContainerSummary>;

/** A container-compose project grouping its containers */
export class ComposeProjectNode extends vscode.TreeItem {
  constructor(readonly project: ComposeProject) {
    super(project.name, vscode.TreeItemCollapsibleState.Expanded);
    const running = project.containers.filter(
      c => c.state === 'running',
    ).length;
    this.id = `compose:${project.name}`;
    this.contextValue = 'composeProject';
    this.iconPath = new vscode.ThemeIcon(
      'layers',
      running ? new vscode.ThemeColor('testing.iconPassed') : undefined,
    );
    this.description = vscode.l10n.t(
      '{0}/{1} running',
      running,
      project.containers.length,
    );
    this.tooltip = vscode.l10n.t('container-compose project {0}', project.name);
  }
}

/** The "Volumes" / "Ports" folder under a container */
export class ContainerSectionNode extends vscode.TreeItem {
  constructor(
    readonly container: ContainerSummary,
    readonly section: 'volumes' | 'ports',
  ) {
    super(
      section === 'volumes' ? vscode.l10n.t('Volumes') : vscode.l10n.t('Ports'),
      vscode.TreeItemCollapsibleState.Collapsed,
    );
    this.id = `container:${container.id}/${section}`;
    this.contextValue = `container.${section}`;
    this.iconPath = new vscode.ThemeIcon(
      section === 'volumes' ? 'database' : 'plug',
    );
    // Listening ports are only known once the section is expanded, so a running container's Ports show no count
    const count =
      section === 'volumes'
        ? container.mounts.length
        : container.publishedPorts.length;
    this.description = count ? String(count) : undefined;
  }
}

/** The "Files" section of a running container: its root directory, browsed through the apple-container scheme */
export class ContainerFilesNode extends vscode.TreeItem {
  constructor(readonly container: ContainerSummary) {
    super(vscode.l10n.t('Files'), vscode.TreeItemCollapsibleState.Collapsed);
    this.id = `container:${container.id}/files`;
    this.contextValue = 'containerFile.directory';
    this.iconPath = new vscode.ThemeIcon('files');
    this.description = '/';
  }

  get path(): string {
    return '/';
  }
}

/** A file or directory under Files; a file opens in an editor and saves back into the container */
export class ContainerFileNode extends vscode.TreeItem {
  constructor(
    readonly container: ContainerSummary,
    readonly path: string,
    entry: FsEntry,
  ) {
    const directory = entry.type === 'directory';
    super(
      entry.name,
      directory
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None,
    );
    const uri = containerFileUri(container.id, path);
    this.id = `container:${container.id}/files${path}`;
    this.resourceUri = uri;
    // With resourceUri set, these take the icons of the file icon theme
    this.iconPath = directory ? vscode.ThemeIcon.Folder : vscode.ThemeIcon.File;
    this.contextValue = directory
      ? 'containerFile.directory'
      : 'containerFile.file';
    this.tooltip = path;
    if (entry.symlink) {
      this.description = '↪';
    }
    if (!directory && entry.type === 'file') {
      this.command = {
        command: 'vscode.open',
        title: vscode.l10n.t('Open'),
        arguments: [uri],
      };
    }
  }
}

export class MountNode extends vscode.TreeItem {
  constructor(
    readonly container: ContainerSummary,
    readonly mount: ContainerMount,
  ) {
    super(mount.destination, vscode.TreeItemCollapsibleState.None);
    this.id = `container:${container.id}/volumes/${mount.destination}`;
    this.contextValue = `mount.${mount.kind}`;
    this.iconPath = new vscode.ThemeIcon(
      mount.kind === 'bind'
        ? 'folder'
        : mount.kind === 'volume'
          ? 'database'
          : 'file-symlink-directory',
    );
    this.description = [
      mount.source || mount.kind,
      mount.readOnly ? 'ro' : undefined,
    ]
      .filter(Boolean)
      .join(' · ');
    const md = new vscode.MarkdownString();
    md.appendMarkdown(
      `- ${vscode.l10n.t('Type')}: ${mountKindLabel(mount.kind)}\n`,
    );
    if (mount.source) {
      md.appendMarkdown(`- ${vscode.l10n.t('Source')}: `)
        .appendText(mount.source)
        .appendMarkdown('\n');
    }
    md.appendMarkdown(`- ${vscode.l10n.t('Destination')}: `)
      .appendText(mount.destination)
      .appendMarkdown('\n');
    if (mount.readOnly) {
      md.appendMarkdown(`- ${vscode.l10n.t('Read-only')}\n`);
    }
    this.tooltip = md;
  }
}

export class PortNode extends vscode.TreeItem {
  constructor(
    readonly container: ContainerSummary,
    readonly port: PortMapping,
  ) {
    super(formatPort(port), vscode.TreeItemCollapsibleState.None);
    this.id = `container:${container.id}/ports/${port.hostAddress}:${port.hostPort}/${port.proto}`;
    // Only TCP ports on a running container can be opened in a browser
    this.contextValue =
      container.state === 'running' && port.proto === 'tcp'
        ? 'port.tcp'
        : 'port';
    this.iconPath = new vscode.ThemeIcon('plug');
  }

  /** URL reachable from this Mac; 0.0.0.0 means every interface, so use localhost */
  get url(): string {
    const host =
      !this.port.hostAddress || this.port.hostAddress === '0.0.0.0'
        ? 'localhost'
        : this.port.hostAddress;
    return `http://${host.includes(':') ? `[${host}]` : host}:${this.port.hostPort}`;
  }
}

/** A port a process listens on in the container, reached through the container's IP without --publish */
export class ListeningPortNode extends vscode.TreeItem {
  constructor(
    readonly container: ContainerSummary,
    readonly port: ListeningPort,
  ) {
    super(`${port.port}/tcp`, vscode.TreeItemCollapsibleState.None);
    this.id = `container:${container.id}/listening/${port.port}`;
    const md = new vscode.MarkdownString();
    md.appendText(
      vscode.l10n.t('Listening on {0}', port.addresses.join(', ')),
    ).appendMarkdown('\n\n');
    if (port.reachable && container.ipv4) {
      this.contextValue = 'port.tcp';
      this.iconPath = new vscode.ThemeIcon('radio-tower');
      this.description = vscode.l10n.t('{0} (not published)', this.url);
      md.appendText(
        vscode.l10n.t(
          'Not published: reachable from this Mac through the container IP, not through localhost or from other devices.',
        ),
      );
    } else {
      this.contextValue = 'port.loopback';
      this.iconPath = new vscode.ThemeIcon(
        'warning',
        new vscode.ThemeColor('problemsWarningIcon.foreground'),
      );
      this.description = vscode.l10n.t('loopback only');
      md.appendText(
        vscode.l10n.t(
          'Only listens on a loopback address, so it cannot be reached from this Mac. Listen on 0.0.0.0 instead, or forward the port over Remote-SSH.',
        ),
      );
    }
    this.tooltip = md;
  }

  get url(): string {
    return containerPortUrl(this.container.ipv4 ?? '', this.port.port);
  }
}

/** How long listening ports are reused before the container is asked again */
const LISTENING_PORTS_TTL_MS = 15_000;

/**
 * How long a listing under Files is reused: polling redraws the whole view every few seconds, and each expanded
 * directory would otherwise run an exec every time. Changes made through the file system provider, and an explicit
 * refresh, clear it.
 */
const FILES_TTL_MS = 30_000;

export class ContainersProvider extends ResourceProvider<ContainerSummary> {
  private readonly filesCache = new Map<
    string,
    {at: number; entries: Promise<FsEntry[]>}
  >();
  /** Ids of the containers that start with this workspace (see commands/autoStart.ts) */
  autoStart: () => ReadonlySet<string> = () => new Set();
  private runningOnlyFlag = false;

  /** Hides the stopped containers */
  get runningOnly(): boolean {
    return this.runningOnlyFlag;
  }

  setRunningOnly(on: boolean): void {
    this.runningOnlyFlag = on;
    this.filterChanged();
  }

  override get filtered(): boolean {
    return this.runningOnlyFlag || super.filtered;
  }

  protected override accepts(c: ContainerSummary): boolean {
    return (!this.runningOnlyFlag || c.state === 'running') && super.accepts(c);
  }

  protected override searchText(c: ContainerSummary): (string | undefined)[] {
    return [
      c.id,
      c.image,
      c.state,
      c.ipv4,
      c.composeProject,
      c.composeService,
      ...Object.entries(c.labels).map(([key, value]) => `${key}=${value}`),
    ];
  }

  constructor(
    monitor: ServiceMonitor,
    private readonly cli: ContainerCli,
    private readonly files?: ContainerFileSystem,
  ) {
    super(monitor);
    // Redraw after a save, create or delete; with polling off nothing else would
    let pending: NodeJS.Timeout | undefined;
    files?.onDidChangeFile(() => {
      this.clearFilesCache();
      clearTimeout(pending);
      pending = setTimeout(() => this.refresh(), 300);
    });
  }

  /** Lists Files again on the next redraw */
  clearFilesCache(): void {
    this.filesCache.clear();
  }

  private async fileNodes(
    c: ContainerSummary,
    dir: string,
  ): Promise<TreeNode[]> {
    if (!this.files) {
      return [];
    }
    const key = `${c.id}@${c.startedAt ?? ''}:${dir}`;
    let cached = this.filesCache.get(key);
    if (!cached || Date.now() - cached.at >= FILES_TTL_MS) {
      cached = {
        at: Date.now(),
        entries: this.files.list(containerFileUri(c.id, dir)),
      };
      this.filesCache.set(key, cached);
    }
    try {
      return (await cached.entries).map(
        e => new ContainerFileNode(c, path.posix.join(dir, e.name), e),
      );
    } catch (error) {
      this.filesCache.delete(key);
      const node = new vscode.TreeItem(vscode.l10n.t('Cannot list {0}', dir));
      node.id = `container:${c.id}/files${dir}/error`;
      node.iconPath = new vscode.ThemeIcon('error');
      node.tooltip = describeError(error);
      return [node];
    }
  }

  protected async fetch(): Promise<ContainerSummary[]> {
    // Nodes of restartable clusters are shown in the Kubernetes view, as the CLI hides `container cluster` nodes;
    // short-lived volume helpers stay out of the Containers view too.
    const items = (await this.cli.listContainers()).filter(
      c => !isClusterNode(c) && !isVolumeHelper(c),
    );
    // Running containers first, then by ID
    return items.sort(
      (a, b) =>
        Number(b.state === 'running') - Number(a.state === 'running') ||
        a.id.localeCompare(b.id),
    );
  }

  protected override rootNodes(items: ContainerSummary[]): TreeNode[] {
    const {projects, standalone} = groupByComposeProject(items);
    return [
      ...projects.map(p => new ComposeProjectNode(p)),
      ...standalone.map(c => this.toNode(c)),
    ];
  }

  protected override async childNodes(element: TreeNode): Promise<TreeNode[]> {
    if (element instanceof ComposeProjectNode) {
      return element.project.containers.map(c => this.toNode(c));
    }
    if (element instanceof ResourceNode) {
      const c = element.resource as ContainerSummary;
      // Sections only appear when they have entries; a running container may have listening ports
      const sections: TreeNode[] = [];
      if (c.mounts.length) {
        sections.push(new ContainerSectionNode(c, 'volumes'));
      }
      if (hasPortsSection(c)) {
        sections.push(new ContainerSectionNode(c, 'ports'));
      }
      if (hasFilesSection(c)) {
        sections.push(new ContainerFilesNode(c));
      }
      return sections;
    }
    if (element instanceof ContainerFilesNode) {
      return this.fileNodes(element.container, '/');
    }
    if (element instanceof ContainerFileNode) {
      return this.fileNodes(element.container, element.path);
    }
    if (element instanceof ContainerSectionNode) {
      const c = element.container;
      if (element.section === 'volumes') {
        return c.mounts.map(m => new MountNode(c, m));
      }
      const published = new Set(
        c.publishedPorts
          .filter(p => p.proto === 'tcp')
          .map(p => p.containerPort),
      );
      const listening = (await this.listeningPorts(c)).filter(
        p => !published.has(p.port),
      );
      const ports = [
        ...c.publishedPorts.map(p => new PortNode(c, p)),
        ...listening.map(p => new ListeningPortNode(c, p)),
      ];
      if (!ports.length) {
        // The section is shown for every running container, before its listening ports are known
        const none = new vscode.TreeItem(
          vscode.l10n.t('No published or listening ports'),
        );
        none.id = `container:${c.id}/ports/none`;
        none.iconPath = new vscode.ThemeIcon('info');
        return [none];
      }
      return ports;
    }
    return [];
  }

  /** Listening ports read recently, per container run; polling refreshes expanded sections every few seconds */
  private readonly listeningCache = new Map<
    string,
    {at: number; ports: Promise<ListeningPort[]>}
  >();

  /** Read when the Ports section is expanded; images without a shell or cat just show no listening ports */
  private listeningPorts(c: ContainerSummary): Promise<ListeningPort[]> {
    if (c.state !== 'running') {
      return Promise.resolve([]);
    }
    const key = `${c.id}@${c.startedAt ?? ''}`;
    const cached = this.listeningCache.get(key);
    if (cached && Date.now() - cached.at < LISTENING_PORTS_TTL_MS) {
      return cached.ports;
    }
    const ports = this.cli
      .run(['exec', c.id, 'sh', '-c', LISTENING_PORTS_SCRIPT], {
        timeoutMs: 5_000,
      })
      .then(parseListeningPorts, () => []);
    // Entries of other runs and of removed containers go when the cache is written
    for (const [k, v] of this.listeningCache) {
      if (Date.now() - v.at >= LISTENING_PORTS_TTL_MS) {
        this.listeningCache.delete(k);
      }
    }
    this.listeningCache.set(key, {at: Date.now(), ports});
    return ports;
  }

  protected toNode(c: ContainerSummary): ContainerNode {
    const running = c.state === 'running';
    const node = new ResourceNode(c, c.id);
    node.id = `container:${c.id}`;
    node.collapsibleState =
      c.mounts.length || hasPortsSection(c) || hasFilesSection(c)
        ? vscode.TreeItemCollapsibleState.Collapsed
        : vscode.TreeItemCollapsibleState.None;
    // Compose-managed containers get a suffix: they are edited through their compose file, not recreated here.
    // The BuildKit builder gets the builder commands (`container builder ...`) instead of the container ones.
    // `.auto` comes last: the container starts with this workspace, and the menu offers to stop that.
    const auto = !c.builder && this.autoStart().has(c.id);
    node.contextValue = c.builder
      ? `builder.${running ? 'running' : 'stopped'}`
      : `container.${running ? 'running' : 'stopped'}${c.composeProject ? '.compose' : ''}${auto ? '.auto' : ''}`;
    const passed = new vscode.ThemeColor('testing.iconPassed');
    node.iconPath = c.builder
      ? new vscode.ThemeIcon('tools', running ? passed : undefined)
      : running
        ? new vscode.ThemeIcon('vm-running', passed)
        : new vscode.ThemeIcon('vm-outline');
    const parts = [
      c.builder
        ? vscode.l10n.t('Builder')
        : (c.composeService ?? shortImageName(c.image)),
    ];
    if (running && c.ipv4) {
      parts.push(c.ipv4);
    }
    parts.push(
      running
        ? vscode.l10n.t('Started {0}', relativeTime(c.startedAt))
        : stateLabel(c.state),
    );
    if (auto) {
      parts.push(vscode.l10n.t('starts with the workspace'));
    }
    node.description = parts.join(' · ');

    const md = new vscode.MarkdownString(undefined, true);
    md.appendMarkdown(`**${c.id}** — ${stateLabel(c.state)}\n\n`);
    const rows: [string, string | undefined][] = [
      [vscode.l10n.t('Image'), c.image],
      [vscode.l10n.t('Command'), c.command],
      [
        vscode.l10n.t('Compose Project'),
        c.composeProject && `${c.composeProject} / ${c.composeService ?? ''}`,
      ],
      [vscode.l10n.t('IP Address'), c.ipv4],
      [vscode.l10n.t('Networks'), c.networks.join(', ')],
      [vscode.l10n.t('Ports'), c.ports.join(', ')],
      [
        vscode.l10n.t('Resources'),
        c.cpus
          ? vscode.l10n.t(
              '{0} CPUs, {1} memory',
              c.cpus,
              formatBytes(c.memoryBytes),
            )
          : undefined,
      ],
      [vscode.l10n.t('Platform'), c.platform],
      [
        vscode.l10n.t('Created'),
        c.createdAt
          ? `${new Date(c.createdAt).toLocaleString(vscode.env.language)} (${relativeTime(c.createdAt)})`
          : undefined,
      ],
    ];
    for (const [k, v] of rows) {
      if (v) {
        md.appendMarkdown(`- ${k}: `).appendText(v).appendMarkdown('\n');
      }
    }
    if (c.builder) {
      md.appendMarkdown('\n').appendText(
        vscode.l10n.t(
          'Builds use the CPUs and memory of the build.cpus / build.memory system properties.',
        ),
      );
    }
    node.tooltip = md;
    return node;
  }
}

/** Published ports, or a running container that may listen on ports reachable through its IP */
function hasPortsSection(c: ContainerSummary): boolean {
  return c.publishedPorts.length > 0 || (c.state === 'running' && !c.builder);
}

/** Files are read with exec, so only a running container has them; the builder is not browsed */
function hasFilesSection(c: ContainerSummary): boolean {
  return c.state === 'running' && !c.builder;
}

export function stateLabel(state: string): string {
  switch (state) {
    case 'running':
      return vscode.l10n.t('Running');
    case 'stopped':
      return vscode.l10n.t('Stopped');
    case 'stopping':
      return vscode.l10n.t('Stopping');
    default:
      return state;
  }
}

function mountKindLabel(kind: string): string {
  switch (kind) {
    case 'volume':
      return vscode.l10n.t('Named volume');
    case 'bind':
      return vscode.l10n.t('Bind mount');
    default:
      return kind;
  }
}
