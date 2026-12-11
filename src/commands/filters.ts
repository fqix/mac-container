// The filter of the Containers, Images and Volumes views, from their title bars. VS Code's own find in a tree
// (⌥⌘F) only matches the labels of the rows; this one also matches images, labels, compose projects and the
// containers using a volume, and is remembered per workspace.

import * as vscode from 'vscode';

import type {ResourceProvider} from '../views/base';
import {type CommandContext, register} from './common';

/** workspaceState keys */
const FILTERS_KEY = 'views.filters';
const RUNNING_ONLY_KEY = 'views.runningOnly';

const FILTERED_VIEWS = ['containers', 'images', 'volumes'] as const;
type FilteredView = (typeof FILTERED_VIEWS)[number];

export function registerFilterCommands(
  ctx: CommandContext,
  treeViews: Record<FilteredView, vscode.TreeView<unknown>>,
): void {
  const state = ctx.extension.workspaceState;
  const saved = () =>
    state.get<Partial<Record<FilteredView, string>>>(FILTERS_KEY, {});
  const {containers} = ctx.views;

  for (const key of FILTERED_VIEWS) {
    const provider = ctx.views[key] as ResourceProvider<unknown>;
    const view = treeViews[key];

    // The title bar shows what narrows the view, and offers to clear it
    const show = () => {
      const parts = [
        key === 'containers' && containers.runningOnly
          ? vscode.l10n.t('Running only')
          : undefined,
        provider.filter
          ? vscode.l10n.t('Filter: {0}', provider.filter)
          : undefined,
      ].filter(Boolean);
      view.description = parts.length ? parts.join(' · ') : undefined;
      void vscode.commands.executeCommand(
        'setContext',
        `appleContainer.${key}.filtered`,
        !!provider.filter,
      );
    };
    ctx.extension.subscriptions.push(provider.onDidChangeFilter(show));

    const apply = async (text: string) => {
      provider.setFilter(text);
      await state.update(FILTERS_KEY, {...saved(), [key]: provider.filter});
    };

    register(ctx, `appleContainer.${key}.filter`, async () => {
      const text = await vscode.window.showInputBox({
        title: vscode.l10n.t('Filter'),
        prompt: vscode.l10n.t(
          'Show what contains all of these words, e.g. part of a name, image or label. Empty shows everything.',
        ),
        value: provider.filter,
        ignoreFocusOut: true,
      });
      if (text !== undefined) {
        await apply(text);
      }
    });
    register(ctx, `appleContainer.${key}.clearFilter`, () => apply(''));

    const initial = saved()[key];
    if (initial) {
      provider.setFilter(initial);
    } else {
      show();
    }
  }

  const setRunningOnly = async (on: boolean) => {
    containers.setRunningOnly(on);
    await vscode.commands.executeCommand(
      'setContext',
      'appleContainer.containers.runningOnly',
      on,
    );
    await state.update(RUNNING_ONLY_KEY, on);
  };
  register(ctx, 'appleContainer.containers.showRunningOnly', () =>
    setRunningOnly(true),
  );
  register(ctx, 'appleContainer.containers.showAll', () =>
    setRunningOnly(false),
  );
  if (state.get<boolean>(RUNNING_ONLY_KEY, false)) {
    void setRunningOnly(true);
  }
}
