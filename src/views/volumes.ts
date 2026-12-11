import * as path from 'path';

import * as vscode from 'vscode';

import type {ContainerCli} from '../services/cli';
import type {FsEntry} from '../services/containerFs';
import {volumeConsumers, type VolumeConsumer} from '../services/volumeFs';
import {volumeFileUri, type VolumeFileSystem} from '../ui/volumeFileSystem';
import {describeError, relativeTime} from '../utils/i18n';
import {formatBytes} from '../utils/parse';
import type {ServiceMonitor} from '../services/state';
import type {VolumeSummary} from '../models/types';
import {ResourceNode, ResourceProvider, TreeNode} from './base';

export type VolumeNode = ResourceNode<VolumeSummary>;

/** A file or directory inside a named volume; clicking a file opens it in an editor and saves back into the volume */
export class VolumeFileNode extends vscode.TreeItem {
  constructor(
    readonly volume: VolumeSummary,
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
    const uri = volumeFileUri(volume.name, path);
    this.id = `volume:${volume.name}/files${path}`;
    this.resourceUri = uri;
    this.iconPath = directory ? vscode.ThemeIcon.Folder : vscode.ThemeIcon.File;
    this.contextValue = directory ? 'volumeFile.directory' : 'volumeFile.file';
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

/** Reuse expanded directory listings across polling ticks so an idle expanded volume does not keep its helper alive */
const FILES_TTL_MS = 30_000;

export class VolumesProvider extends ResourceProvider<VolumeSummary> {
  private consumers = new Map<string, VolumeConsumer[]>();
  private readonly filesCache = new Map<
    string,
    {at: number; entries: Promise<FsEntry[]>}
  >();

  constructor(
    monitor: ServiceMonitor,
    private readonly cli: ContainerCli,
    private readonly files?: VolumeFileSystem,
  ) {
    super(monitor);
    let pending: NodeJS.Timeout | undefined;
    files?.onDidChangeFile(() => {
      this.clearFilesCache();
      clearTimeout(pending);
      pending = setTimeout(() => this.refresh(), 300);
    });
  }

  /** Lists volume directories again on the next redraw */
  clearFilesCache(): void {
    this.filesCache.clear();
  }

  /** Also by the containers that mount the volume */
  protected override searchText(v: VolumeSummary): (string | undefined)[] {
    return [
      v.name,
      v.driver,
      v.format,
      ...(this.consumers.get(v.name) ?? []).map(c => c.id),
    ];
  }

  protected async fetch(): Promise<VolumeSummary[]> {
    const [volumes, containers] = await Promise.all([
      this.cli.listVolumes(),
      this.cli.listContainers().catch(() => []),
    ]);
    const sorted = volumes.sort((a, b) => a.name.localeCompare(b.name));
    this.consumers = new Map(
      sorted.map(v => [v.name, volumeConsumers(v.name, containers)]),
    );
    return sorted;
  }

  protected override async childNodes(element: TreeNode): Promise<TreeNode[]> {
    if (element instanceof ResourceNode) {
      return this.fileNodes(element.resource as VolumeSummary, '/');
    }
    if (element instanceof VolumeFileNode) {
      return this.fileNodes(element.volume, element.path);
    }
    return [];
  }

  private async fileNodes(
    volume: VolumeSummary,
    dir: string,
  ): Promise<TreeNode[]> {
    if (!this.files) {
      return [];
    }
    const key = `${volume.name}:${dir}`;
    let cached = this.filesCache.get(key);
    if (!cached || Date.now() - cached.at >= FILES_TTL_MS) {
      cached = {
        at: Date.now(),
        entries: this.files.list(volumeFileUri(volume.name, dir)),
      };
      this.filesCache.set(key, cached);
    }
    try {
      const entries = await cached.entries;
      if (!entries.length) {
        const empty = new vscode.TreeItem(vscode.l10n.t('Empty'));
        empty.id = `volume:${volume.name}/files${dir}/empty`;
        empty.iconPath = new vscode.ThemeIcon('info');
        return [empty];
      }
      return entries.map(
        e => new VolumeFileNode(volume, path.posix.join(dir, e.name), e),
      );
    } catch (error) {
      this.filesCache.delete(key);
      const node = new vscode.TreeItem(vscode.l10n.t('Cannot list {0}', dir));
      node.id = `volume:${volume.name}/files${dir}/error`;
      node.iconPath = new vscode.ThemeIcon('error');
      node.tooltip = describeError(error);
      return [node];
    }
  }

  protected toNode(volume: VolumeSummary): VolumeNode {
    const node = new ResourceNode(volume, volume.name);
    node.collapsibleState = this.files
      ? vscode.TreeItemCollapsibleState.Collapsed
      : vscode.TreeItemCollapsibleState.None;
    node.id = `volume:${volume.name}`;
    node.contextValue = 'volume';
    const mounts = this.consumers.get(volume.name) ?? [];
    const active = mounts.find(m => m.running);
    node.iconPath = new vscode.ThemeIcon(
      'database',
      active ? new vscode.ThemeColor('testing.iconPassed') : undefined,
    );
    // sizeInBytes is the volume capacity, not the space used
    node.description = [
      volume.format,
      active ? `${active.id}:${active.destination}` : undefined,
      relativeTime(volume.createdAt),
    ]
      .filter(Boolean)
      .join(' · ');
    const md = new vscode.MarkdownString();
    md.appendMarkdown('**').appendText(volume.name).appendMarkdown('**\n\n');
    const rows: [string, string | undefined][] = [
      [vscode.l10n.t('Driver'), volume.driver],
      [vscode.l10n.t('Format'), volume.format],
      [vscode.l10n.t('Capacity'), formatBytes(volume.sizeBytes)],
      [
        vscode.l10n.t('Mounted by'),
        mounts.length
          ? mounts
              .map(
                m =>
                  `${m.id}:${m.destination}${m.readOnly ? ' (ro)' : ''}${m.running ? '' : ` (${vscode.l10n.t('Stopped')})`}`,
              )
              .join(', ')
          : undefined,
      ],
      [vscode.l10n.t('Source'), volume.source],
    ];
    for (const [k, v] of rows) {
      if (v) {
        md.appendMarkdown(`- ${k}: `).appendText(v).appendMarkdown('\n');
      }
    }
    node.tooltip = md;
    return node;
  }
}
