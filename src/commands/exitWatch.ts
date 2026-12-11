// Tells the user when a container stopped on its own (appleContainer.notifyOnExit), with its logs and a restart
// one click away.

import {mkdir, readFile, writeFile} from 'fs/promises';
import * as path from 'path';

import * as vscode from 'vscode';

import {addExpected, type ExitEvent, isExpected} from '../services/exitWatch';
import type {CommandContext} from './common';

/** More stops than this in one poll are reported together: a stopped compose project is one event for the user */
const MAX_SEPARATE = 3;

/**
 * Returns the poll: it reads the containers, and reports those that stopped since the last poll without the extension
 * asking for it. Failures are left to the views, which show them.
 */
export function registerExitWatch(ctx: CommandContext): () => Promise<void> {
  const enabled = () =>
    vscode.workspace
      .getConfiguration('appleContainer')
      .get<boolean>('notifyOnExit', true);

  const notify = async ({container, removed}: ExitEvent) => {
    if (removed) {
      void vscode.window.showInformationMessage(
        vscode.l10n.t('Container {0} stopped and was removed.', container.id),
      );
      return;
    }
    const logs = vscode.l10n.t('View Logs');
    const start = vscode.l10n.t('Start');
    const answer = await vscode.window.showWarningMessage(
      vscode.l10n.t('Container {0} stopped.', container.id),
      logs,
      start,
    );
    // The commands of the Containers view take its nodes, of which they read the container
    if (answer === logs) {
      await vscode.commands.executeCommand('appleContainer.container.logs', {
        resource: container,
      });
    } else if (answer === start) {
      await vscode.commands.executeCommand('appleContainer.container.start', {
        resource: container,
      });
    }
  };

  // The stops this window asks for, for the other windows: each of them polls on its own
  const storage = ctx.extension.globalStorageUri.fsPath;
  const sharedFile = path.join(storage, 'expected-stops.json');
  const readShared = async (): Promise<unknown> => {
    try {
      return JSON.parse(await readFile(sharedFile, 'utf8'));
    } catch {
      return undefined;
    }
  };
  let writing: Promise<void> = Promise.resolve();
  ctx.exits.onExpect = ids => {
    // One write after the other; a failure only means another window may report the stop
    writing = writing
      .then(async () => {
        await mkdir(storage, {recursive: true});
        await writeFile(
          sharedFile,
          JSON.stringify(addExpected(await readShared(), ids, Date.now())),
        );
      })
      .catch(() => undefined);
  };

  let polling = false;
  return async () => {
    if (!enabled()) {
      // Turned on again, the next poll only takes stock
      ctx.exits.reset();
      return;
    }
    // A slow `container list` must not pile up polls
    if (polling) {
      return;
    }
    polling = true;
    try {
      let events = ctx.exits.observe(await ctx.cli.listContainers());
      if (events.length) {
        const shared = await readShared();
        events = events.filter(
          e => !isExpected(shared, e.container.id, Date.now()),
        );
      }
      if (!events.length) {
        return;
      }
      if (events.length > MAX_SEPARATE) {
        void vscode.window.showWarningMessage(
          vscode.l10n.t(
            '{0} containers stopped: {1}',
            events.length,
            events.map(e => e.container.id).join(', '),
          ),
        );
      } else {
        for (const event of events) {
          void notify(event);
        }
      }
      ctx.views.containers.refresh();
    } catch {
      // The service went away between the status check and the list
    } finally {
      polling = false;
    }
  };
}
