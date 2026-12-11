// Base TreeDataProvider shared by the four resource views

import * as vscode from 'vscode';

import {matchesFilter} from '../utils/filter';
import {describeError} from '../utils/i18n';
import type {ServiceMonitor} from '../services/state';

export class ResourceNode<T> extends vscode.TreeItem {
  constructor(
    readonly resource: T,
    label: string,
  ) {
    super(label, vscode.TreeItemCollapsibleState.None);
  }
}

class MessageNode extends vscode.TreeItem {
  constructor(message: string) {
    super(message, vscode.TreeItemCollapsibleState.None);
    this.iconPath = new vscode.ThemeIcon(
      'error',
      new vscode.ThemeColor('errorForeground'),
    );
    this.tooltip = message;
  }
}

/** Shown when the view has resources, but its filter leaves none: an empty view would show the welcome content */
class NoMatchNode extends vscode.TreeItem {
  constructor() {
    super(
      vscode.l10n.t('Nothing matches the filter.'),
      vscode.TreeItemCollapsibleState.None,
    );
    this.iconPath = new vscode.ThemeIcon('filter');
  }
}

export type TreeNode = vscode.TreeItem;

export abstract class ResourceProvider<T>
  implements vscode.TreeDataProvider<TreeNode>, vscode.Disposable
{
  private readonly emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private readonly filterEmitter = new vscode.EventEmitter<void>();
  /** Fires when the filter of the view changes, for its title bar */
  readonly onDidChangeFilter = this.filterEmitter.event;
  private filterText = '';

  constructor(protected readonly monitor: ServiceMonitor) {}

  protected abstract fetch(): Promise<T[]>;
  /** One row per resource; views whose rows are not the resources override rootNodes instead */
  protected toNode?(resource: T): ResourceNode<T>;

  /** Top-level nodes; views that group resources override this */
  protected rootNodes(items: T[]): TreeNode[] {
    return this.toNode ? items.map(r => this.toNode!(r)) : [];
  }

  /** Children of an expandable node; flat views have none */
  protected childNodes(_element: TreeNode): TreeNode[] | Promise<TreeNode[]> {
    return [];
  }

  refresh(): void {
    this.emitter.fire();
  }

  /** What the text filter is matched against; only views that define it can be filtered */
  protected searchText?(resource: T): (string | undefined)[];

  /** Words that the resources shown must all contain; empty shows everything */
  get filter(): string {
    return this.filterText;
  }

  setFilter(text: string): void {
    this.filterText = text.trim();
    this.filterChanged();
  }

  /** Whether the view shows only part of its resources */
  get filtered(): boolean {
    return !!this.filterText;
  }

  protected filterChanged(): void {
    this.filterEmitter.fire();
    this.refresh();
  }

  protected accepts(resource: T): boolean {
    return (
      !this.filterText ||
      !this.searchText ||
      matchesFilter(this.searchText(resource), this.filterText)
    );
  }

  getTreeItem(element: TreeNode): vscode.TreeItem {
    return element;
  }

  async getChildren(element?: TreeNode): Promise<TreeNode[]> {
    if (element) {
      return this.childNodes(element);
    }
    const state =
      this.monitor.state.kind === 'unknown'
        ? await this.monitor.check()
        : this.monitor.state;
    // An empty result shows viewsWelcome (CLI missing / service stopped)
    if (state.kind === 'cliMissing' || state.kind === 'stopped') {
      return [];
    }
    if (state.kind === 'error') {
      return [new MessageNode(state.message)];
    }
    try {
      const all = await this.fetch();
      const shown = this.filtered ? all.filter(r => this.accepts(r)) : all;
      if (all.length && !shown.length) {
        return [new NoMatchNode()];
      }
      return this.rootNodes(shown);
    } catch (error) {
      return [new MessageNode(describeError(error))];
    }
  }

  dispose(): void {
    this.emitter.dispose();
    this.filterEmitter.dispose();
  }
}
