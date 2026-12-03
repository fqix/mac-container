import * as vscode from 'vscode';

import {ContainerFormPanel} from '../panels/containerFormPanel';
import {StatsPanel} from '../panels/statsPanel';
import type {ContainerCli} from '../services/cli';
import {pruneArgs} from '../services/restartableCluster';
import {reclaimTargets, trimmableBytes} from '../services/systemOverview';
import {openCliTerminal} from '../ui/terminal';
import {describeError} from '../utils/i18n';
import {formatBytes} from '../utils/parse';
import type {ContainerSummary} from '../models/types';
import type {ContainerNode} from '../views/containers';
import {
  CommandContext,
  confirm,
  register,
  selection,
  showOutput,
  withProgress,
} from './common';

export function registerContainerCommands(ctx: CommandContext): void {
  const {cli} = ctx;
  const refresh = () => ctx.refreshAll();

  register(
    ctx,
    'appleContainer.container.start',
    async (node?: ContainerNode, nodes?: ContainerNode[]) => {
      const items = selection(node, nodes);
      await withProgress(
        vscode.l10n.t('Starting {0}...', names(items)),
        async () => {
          // start accepts a single container only
          for (const c of items) {
            await cli.run(['start', c.id]);
          }
        },
      );
      await refresh();
    },
  );

  register(
    ctx,
    'appleContainer.container.stop',
    async (node?: ContainerNode, nodes?: ContainerNode[]) => {
      const items = selection(node, nodes);
      await withProgress(vscode.l10n.t('Stopping {0}...', names(items)), () =>
        cli.run(['stop', ...items.map(c => c.id)]),
      );
      await refresh();
    },
  );

  register(
    ctx,
    'appleContainer.container.restart',
    async (node?: ContainerNode, nodes?: ContainerNode[]) => {
      const items = selection(node, nodes);
      await withProgress(
        vscode.l10n.t('Restarting {0}...', names(items)),
        async () => {
          await cli.run(['stop', ...items.map(c => c.id)]);
          for (const c of items) {
            await cli.run(['start', c.id]);
          }
        },
      );
      await refresh();
    },
  );

  register(
    ctx,
    'appleContainer.container.kill',
    async (node?: ContainerNode, nodes?: ContainerNode[]) => {
      const items = selection(node, nodes);
      if (
        !(await confirm(
          vscode.l10n.t('Kill {0}?', names(items)),
          vscode.l10n.t('Kill'),
        ))
      ) {
        return;
      }
      await cli.run(['kill', ...items.map(c => c.id)]);
      await refresh();
    },
  );

  register(
    ctx,
    'appleContainer.container.delete',
    async (node?: ContainerNode, nodes?: ContainerNode[]) => {
      const items = selection(node, nodes);
      if (!items.length) {
        return;
      }
      const running = items.filter(c => c.state === 'running');
      const detail = running.length
        ? vscode.l10n.t(
            'Running containers will be stopped first: {0}',
            names(running),
          )
        : undefined;
      if (
        !(await confirm(
          vscode.l10n.t('Delete {0}?', names(items)),
          vscode.l10n.t('Delete'),
          detail,
        ))
      ) {
        return;
      }
      const args = [
        'delete',
        ...(running.length ? ['--force'] : []),
        ...items.map(c => c.id),
      ];
      await withProgress(vscode.l10n.t('Deleting {0}...', names(items)), () =>
        cli.run(args),
      );
      await refresh();
    },
  );

  register(
    ctx,
    'appleContainer.container.logs',
    async (node?: ContainerNode) => {
      if (node) {
        await followLogs(cli, node.resource.id);
      }
    },
  );

  register(
    ctx,
    'appleContainer.container.bootLogs',
    async (node?: ContainerNode) => {
      if (node) {
        await openCliTerminal(
          cli,
          vscode.l10n.t('Boot Logs: {0}', node.resource.id),
          ['logs', '--boot', node.resource.id],
        );
      }
    },
  );

  register(
    ctx,
    'appleContainer.container.exec',
    async (node?: ContainerNode) => {
      if (node) {
        await openShell(cli, node.resource.id);
      }
    },
  );

  register(
    ctx,
    'appleContainer.container.inspect',
    async (node?: ContainerNode) => {
      if (node) {
        await ctx.documents.open(`/container/${node.resource.id}.json`, () =>
          cli.inspect('container', [node.resource.id]),
        );
      }
    },
  );

  register(
    ctx,
    'appleContainer.container.stats',
    (node?: ContainerNode, nodes?: ContainerNode[]) => {
      for (const c of selection(node, nodes)) {
        StatsPanel.show(ctx.extension.extensionUri, cli, c.id);
      }
    },
  );

  register(ctx, 'appleContainer.container.edit', (node?: ContainerNode) => {
    if (node) {
      ContainerFormPanel.showEdit(
        ctx.extension.extensionUri,
        cli,
        node.resource.id,
        refresh,
      );
    }
  });

  register(
    ctx,
    'appleContainer.container.copyId',
    async (node?: ContainerNode) => {
      if (node) {
        await vscode.env.clipboard.writeText(node.resource.id);
      }
    },
  );

  register(
    ctx,
    'appleContainer.container.copyIp',
    async (node?: ContainerNode) => {
      if (node?.resource.ipv4) {
        await vscode.env.clipboard.writeText(node.resource.ipv4);
      } else {
        void vscode.window.showWarningMessage(
          vscode.l10n.t('This container has no IP address.'),
        );
      }
    },
  );

  register(
    ctx,
    'appleContainer.container.reclaimSpace',
    // From the Containers view: the selected nodes; from System Overview: the ids of the running containers
    async (node?: ContainerNode | string[], nodes?: ContainerNode[]) => {
      const ids = Array.isArray(node)
        ? node.filter((id): id is string => typeof id === 'string')
        : reclaimTargets(selection(node, nodes));
      if (ids.length) {
        await reclaimSpace(ctx, ids);
      }
    },
  );

  register(ctx, 'appleContainer.container.prune', async () => {
    if (
      !(await confirm(
        vscode.l10n.t('Remove all stopped containers?'),
        vscode.l10n.t('Prune'),
      ))
    ) {
      return;
    }
    const out = await withProgress(
      vscode.l10n.t('Pruning containers...'),
      async () => {
        // Keeps the stopped nodes of restartable clusters
        const args = pruneArgs(await cli.listContainers());
        return args ? cli.run(args) : '';
      },
    );
    showOutput(out, vscode.l10n.t('Stopped containers removed.'));
    await refresh();
  });
}

/**
 * Gives the space of files deleted inside running containers back to the Mac with `container clean`, which trims their
 * filesystems and writable volumes; without it the disk images keep their size. Reports how much `system df` shrank.
 */
export async function reclaimSpace(
  ctx: CommandContext,
  ids: string[],
): Promise<void> {
  const list = ids.join(', ');
  const before = trimmableBytes(await ctx.cli.systemDf());
  // One `container clean` for all: when one fails (it stopped meanwhile) the others were still trimmed, so the
  // space is reported anyway and the failure after it
  let failure: unknown;
  await withProgress(
    vscode.l10n.t('Reclaiming disk space of {0}...', list),
    () =>
      ctx.cli
        .run(['clean', ...ids], {timeoutMs: 10 * 60_000})
        .catch(error => (failure = error)),
  );
  // From `system df`, so other containers writing meanwhile blur the number
  const freed = before - trimmableBytes(await ctx.cli.systemDf());
  void vscode.window.showInformationMessage(
    freed > 0
      ? vscode.l10n.t('Reclaimed about {0} from {1}.', formatBytes(freed), list)
      : vscode.l10n.t(
          'Trimmed {0}; the disk usage did not shrink, so there was little or nothing to give back.',
          list,
        ),
  );
  if (failure) {
    void vscode.window.showWarningMessage(
      vscode.l10n.t(
        'Some containers could not give space back: {0}',
        describeError(failure),
      ),
    );
  }
}

/** appleContainer.logTail: lines of log history to show first; 0 shows all */
export function logTail(): number {
  return vscode.workspace
    .getConfiguration('appleContainer')
    .get<number>('logTail', 200);
}

/** `container logs --follow` in a terminal, starting with the last appleContainer.logTail lines */
export async function followLogs(cli: ContainerCli, id: string): Promise<void> {
  const tail = logTail();
  await openCliTerminal(cli, vscode.l10n.t('Logs: {0}', id), [
    'logs',
    '--follow',
    ...(tail > 0 ? ['-n', String(tail)] : []),
    id,
  ]);
}

/** An interactive appleContainer.execShell in the container */
export async function openShell(cli: ContainerCli, id: string): Promise<void> {
  const shell = vscode.workspace
    .getConfiguration('appleContainer')
    .get<string>('execShell', '/bin/sh');
  await openCliTerminal(cli, `${id}: ${shell}`, [
    'exec',
    '--interactive',
    '--tty',
    id,
    shell,
  ]);
}

function names(items: ContainerSummary[]): string {
  return items.map(c => c.id).join(', ');
}
