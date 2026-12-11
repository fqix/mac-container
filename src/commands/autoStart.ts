// "Start with This Workspace": the containers a workspace needs are started when it opens.

import * as vscode from 'vscode';

import {
  AUTO_START_KEY,
  autoStartPlan,
  withAutoStart,
} from '../services/autoStart';
import {describeError} from '../utils/i18n';
import type {ContainerNode} from '../views/containers';
import {type CommandContext, register, selection} from './common';

export interface AutoStart {
  /** Ids of the containers that start with this workspace */
  ids(): string[];
  /** Starts them, once per window: when the workspace opens */
  run(): Promise<void>;
}

export function registerAutoStartCommands(ctx: CommandContext): AutoStart {
  const state = ctx.extension.workspaceState;
  const ids = () => state.get<string[]>(AUTO_START_KEY, []);
  ctx.views.containers.autoStart = () => new Set(ids());

  const set = async (
    node: ContainerNode | undefined,
    nodes: ContainerNode[] | undefined,
    on: boolean,
  ) => {
    const targets = selection(node, nodes)
      .filter(c => !c.builder)
      .map(c => c.id);
    if (!targets.length) {
      return;
    }
    await state.update(AUTO_START_KEY, withAutoStart(ids(), targets, on));
    ctx.views.containers.refresh();
    void vscode.window.showInformationMessage(
      on
        ? vscode.l10n.t(
            '{0} will start when this workspace opens.',
            targets.join(', '),
          )
        : vscode.l10n.t(
            '{0} no longer starts with this workspace.',
            targets.join(', '),
          ),
    );
  };

  register(
    ctx,
    'appleContainer.container.autoStart.enable',
    (node?: ContainerNode, nodes?: ContainerNode[]) => set(node, nodes, true),
  );
  register(
    ctx,
    'appleContainer.container.autoStart.disable',
    (node?: ContainerNode, nodes?: ContainerNode[]) => set(node, nodes, false),
  );

  const run = async () => {
    const listed = ids();
    if (!listed.length) {
      return;
    }
    let service = await ctx.monitor.check();
    if (service.kind === 'stopped') {
      // Starting the service is the user's call: the first start may ask to install a kernel
      const startService = vscode.l10n.t('Start Service');
      const answer = await vscode.window.showInformationMessage(
        vscode.l10n.t(
          'This workspace starts {0} when it opens, but the container service is not running.',
          listed.join(', '),
        ),
        startService,
      );
      if (answer !== startService) {
        return;
      }
      await vscode.commands.executeCommand('appleContainer.system.start');
      service = await ctx.monitor.check();
    }
    if (service.kind !== 'running') {
      return;
    }
    const plan = autoStartPlan(listed, await ctx.cli.listContainers());
    if (plan.missing.length) {
      await state.update(
        AUTO_START_KEY,
        withAutoStart(listed, plan.missing, false),
      );
    }
    if (!plan.start.length) {
      return;
    }
    // A volume attaches to one VM at a time: a helper still browsing one would make the start fail
    await ctx.volumeFiles.release(
      plan.start.flatMap(c =>
        c.mounts.filter(m => m.kind === 'volume').map(m => m.source),
      ),
    );
    const started: string[] = [];
    const failed: string[] = [];
    for (const container of plan.start) {
      try {
        await ctx.cli.run(['start', container.id]);
        started.push(container.id);
      } catch (error) {
        failed.push(`${container.id}: ${describeError(error)}`);
      }
    }
    if (started.length) {
      vscode.window.setStatusBarMessage(
        vscode.l10n.t('Started {0} for this workspace.', started.join(', ')),
        8_000,
      );
    }
    if (failed.length) {
      void vscode.window.showWarningMessage(
        vscode.l10n.t(
          'Could not start the containers of this workspace: {0}',
          failed.join('; '),
        ),
      );
    }
    await ctx.refreshAll();
  };

  return {ids, run};
}
