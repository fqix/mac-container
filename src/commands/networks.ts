import * as vscode from 'vscode';

import {networkCreateArgs, parseLabels} from '../services/network';
import type {NetworkNode} from '../views/networks';
import {
  ask,
  CommandContext,
  confirm,
  register,
  selection,
  showOutput,
  withProgress,
} from './common';

export function registerNetworkCommands(ctx: CommandContext): void {
  const {cli} = ctx;

  register(ctx, 'appleContainer.network.create', async () => {
    const title = vscode.l10n.t('Create Network');
    const name = await ask({title, prompt: vscode.l10n.t('Network name')});
    if (!name) {
      return;
    }
    const subnet = await ask({
      title,
      prompt: vscode.l10n.t('IPv4 subnet (optional), e.g. 192.168.100.0/24'),
      allowEmpty: true,
    });
    if (subnet === undefined) {
      return;
    }
    const subnetV6 = await ask({
      title,
      prompt: vscode.l10n.t('IPv6 subnet (optional), e.g. fd00:100::/64'),
      allowEmpty: true,
    });
    if (subnetV6 === undefined) {
      return;
    }
    const mode = await vscode.window.showQuickPick(
      [
        {
          label: vscode.l10n.t('NAT'),
          description: vscode.l10n.t('default'),
          detail: vscode.l10n.t(
            'Containers on the network reach the internet through this Mac',
          ),
          internal: false,
        },
        {
          label: vscode.l10n.t('Host-only'),
          description: '--internal',
          detail: vscode.l10n.t(
            'Only this Mac and the containers on the network can reach each other, no internet',
          ),
          internal: true,
        },
      ],
      {title, placeHolder: vscode.l10n.t('Network mode'), ignoreFocusOut: true},
    );
    if (!mode) {
      return;
    }
    const labelText = await ask({
      title,
      prompt: vscode.l10n.t('Labels (optional), e.g. team=web env=dev'),
      allowEmpty: true,
      validateInput: v =>
        parseLabels(v)
          ? undefined
          : vscode.l10n.t('Use KEY=VALUE pairs separated by spaces or commas'),
    });
    if (labelText === undefined) {
      return;
    }
    await cli.run(
      networkCreateArgs({
        name,
        subnet,
        subnetV6,
        internal: mode.internal,
        labels: parseLabels(labelText),
      }),
    );
    ctx.views.networks.refresh();
  });

  register(
    ctx,
    'appleContainer.network.inspect',
    async (node?: NetworkNode) => {
      if (node) {
        await ctx.documents.open(`/network/${node.resource.id}.json`, () =>
          cli.inspect('network', [node.resource.id]),
        );
      }
    },
  );

  register(
    ctx,
    'appleContainer.network.delete',
    async (node?: NetworkNode, nodes?: NetworkNode[]) => {
      const items = selection(node, nodes).filter(n => !n.builtin);
      if (!items.length) {
        return;
      }
      const list = items.map(n => n.id).join(', ');
      if (
        !(await confirm(
          vscode.l10n.t('Delete network {0}?', list),
          vscode.l10n.t('Delete'),
        ))
      ) {
        return;
      }
      await withProgress(vscode.l10n.t('Deleting {0}...', list), () =>
        cli.run(['network', 'delete', ...items.map(n => n.id)]),
      );
      ctx.views.networks.refresh();
    },
  );

  register(ctx, 'appleContainer.network.prune', async () => {
    if (
      !(await confirm(
        vscode.l10n.t('Remove all networks with no connected containers?'),
        vscode.l10n.t('Prune'),
      ))
    ) {
      return;
    }
    const out = await cli.run(['network', 'prune']);
    showOutput(out, vscode.l10n.t('Unused networks removed.'));
    ctx.views.networks.refresh();
  });
}
