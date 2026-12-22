// Actions above the code (CodeLens) of Dockerfiles, compose files and Kubernetes manifests; each runs the command the
// menus have. VS Code's own editor.codeLens setting hides them.

import * as vscode from 'vscode';

import {
  composeLensLine,
  dockerfileLensLine,
  manifestLensLine,
} from '../services/editorLenses';
import type {CommandContext} from './common';
import {DOCKERFILE_GLOB} from './images';

const COMPOSE_GLOB =
  '**/{compose,docker-compose,compose.*,docker-compose.*}.{yml,yaml}';

/** Shows `actions` (title and command) on the line `find` picks; the commands get the document's URI */
function provider(
  find: (text: string) => number | undefined,
  actions: () => [string, string][],
  onDidChangeCodeLenses?: vscode.Event<void>,
): vscode.CodeLensProvider {
  return {
    onDidChangeCodeLenses,
    provideCodeLenses: document => {
      const line = find(document.getText());
      if (line === undefined) {
        return [];
      }
      const range = new vscode.Range(line, 0, line, 0);
      return actions().map(
        ([title, command]) =>
          new vscode.CodeLens(range, {
            title,
            command,
            arguments: [document.uri],
          }),
      );
    },
  };
}

export function registerEditorLenses(ctx: CommandContext): void {
  const clusterChanged = new vscode.EventEmitter<void>();
  // Local files only: the CLI cannot read others. New Resource... drafts are untitled
  ctx.extension.subscriptions.push(
    clusterChanged,
    ctx.views.clusters.onDidChangeCluster(() => clusterChanged.fire()),
    vscode.languages.registerCodeLensProvider(
      {scheme: 'file', pattern: DOCKERFILE_GLOB},
      provider(dockerfileLensLine, () => [
        [
          `$(tools) ${vscode.l10n.t('Build Image...')}`,
          'appleContainer.image.build',
        ],
      ]),
    ),
    vscode.languages.registerCodeLensProvider(
      {scheme: 'file', pattern: COMPOSE_GLOB},
      provider(composeLensLine, () => [
        [`$(play) ${vscode.l10n.t('Compose Up')}`, 'appleContainer.compose.up'],
        [
          `$(debug-stop) ${vscode.l10n.t('Compose Down (Stop)')}`,
          'appleContainer.compose.down',
        ],
      ]),
    ),
    vscode.languages.registerCodeLensProvider(
      [
        {scheme: 'file', language: 'yaml'},
        {scheme: 'untitled', language: 'yaml'},
      ],
      provider(
        manifestLensLine,
        () =>
          ctx.views.clusters.current
            ? [
                [
                  `$(cloud-upload) ${vscode.l10n.t('Apply to Cluster')}`,
                  'appleContainer.k8s.apply',
                ],
              ]
            : [],
        clusterChanged.event,
      ),
    ),
  );
}
