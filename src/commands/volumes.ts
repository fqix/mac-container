import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import * as vscode from 'vscode';

import {
  downloadFromVolumeTarget,
  exportVolumeArchive,
  importVolumeArchive,
  InvalidArchiveError,
  uploadToVolumeTarget,
  validateVolumeArchive,
  volumeArchiveFileName,
  volumeTargetPath,
} from '../services/volumeFs';
import {volumeFileUri} from '../ui/volumeFileSystem';
import {optionsArgument} from '../utils/args';
import {uniqueLocalPath} from '../utils/files';
import type {VolumeFileNode, VolumeNode} from '../views/volumes';
import {
  ask,
  CommandContext,
  confirm,
  isLocal,
  register,
  selection,
  showOutput,
  withProgress,
} from './common';

export interface VolumeUploadOptions {
  sources?: vscode.Uri[];
  destination?: string;
}

export interface VolumeDownloadOptions {
  source?: string;
  targetDirectory?: vscode.Uri;
}

export interface VolumeImportOptions {
  file?: vscode.Uri;
  volume?: string;
  replace?: boolean;
}

/** Adds a volume (or a subdirectory of one) to the workspace so the Explorer can browse and edit it */
export async function openVolumeInExplorer(
  volumeName: string,
  dir = '/',
): Promise<void> {
  const normalized = path.posix.normalize(dir || '/');
  const uri = volumeFileUri(volumeName, normalized);
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (!folders.some(f => f.uri.toString() === uri.toString())) {
    vscode.workspace.updateWorkspaceFolders(folders.length, 0, {
      uri,
      name:
        normalized === '/'
          ? `${volumeName} (volume)`
          : `${volumeName}: ${normalized}`,
    });
  }
  await vscode.commands.executeCommand('workbench.view.explorer');
}

export function registerVolumeCommands(ctx: CommandContext): void {
  const {cli} = ctx;

  const refreshVolumes = () => {
    ctx.volumeFiles.clearCache();
    ctx.views.volumes.clearFilesCache();
    ctx.views.volumes.refresh();
  };

  const createVolume = async (): Promise<string | undefined> => {
    const name = await ask({
      title: vscode.l10n.t('Create Volume'),
      prompt: vscode.l10n.t('Volume name'),
    });
    if (!name) {
      return undefined;
    }
    const size = await ask({
      title: vscode.l10n.t('Create Volume'),
      prompt: vscode.l10n.t('Size (optional), e.g. 10G'),
      allowEmpty: true,
      validateInput: v =>
        !v.trim() || /^\d+[KMGTP]?$/i.test(v.trim())
          ? undefined
          : vscode.l10n.t(
              'Use a number with an optional K, M, G, T or P suffix',
            ),
    });
    if (size === undefined) {
      return undefined;
    }
    await cli.run(['volume', 'create', ...(size ? ['-s', size] : []), name]);
    ctx.views.volumes.refresh();
    return name;
  };

  register(ctx, 'appleContainer.volume.create', async () => {
    await createVolume();
  });

  register(ctx, 'appleContainer.volume.inspect', async (node?: VolumeNode) => {
    if (node) {
      await ctx.documents.open(`/volume/${node.resource.name}.json`, () =>
        cli.inspect('volume', [node.resource.name]),
      );
    }
  });

  register(
    ctx,
    'appleContainer.volume.openFolder',
    async (node?: VolumeNode) => {
      const volumeName =
        node?.resource.name ??
        (await pickVolume(
          ctx,
          vscode.l10n.t('Select a volume to open in Explorer'),
        ));
      if (volumeName) {
        await openVolumeInExplorer(volumeName, '/');
      }
    },
  );

  register(
    ctx,
    'appleContainer.volumeFile.openFolder',
    async (node?: VolumeFileNode) => {
      if (node) {
        await openVolumeInExplorer(node.volume.name, node.path);
      }
    },
  );

  const uploadToVolume = async (
    volumeName: string,
    destination: string,
    options: VolumeUploadOptions = {},
  ) => {
    const sources =
      options.sources ??
      (await vscode.window.showOpenDialog({
        title: vscode.l10n.t('Upload to Volume {0}', volumeName),
        canSelectFiles: true,
        canSelectFolders: true,
        canSelectMany: true,
        openLabel: vscode.l10n.t('Upload'),
      }));
    if (!sources?.length || !sources.every(isLocal)) {
      return;
    }
    const targetDir = path.posix.normalize(options.destination ?? destination);
    const names = sources.map(s => path.basename(s.fsPath)).join(', ');
    await withProgress(
      vscode.l10n.t(
        'Uploading {0} to volume {1}:{2}...',
        names,
        volumeName,
        targetDir,
      ),
      async () => {
        const executable = await cli.executable();
        await ctx.volumeFiles.withAccess(volumeName, {writable: true}, target =>
          uploadToVolumeTarget(
            executable,
            target,
            sources.map(s => s.fsPath),
            volumeTargetPath(target.mountPath, targetDir),
          ),
        );
      },
    );
    refreshVolumes();
    void vscode.window.showInformationMessage(
      vscode.l10n.t(
        'Uploaded {0} to volume {1}:{2}.',
        names,
        volumeName,
        targetDir,
      ),
    );
  };

  register(
    ctx,
    'appleContainer.volume.upload',
    async (node?: VolumeNode, second?: unknown) => {
      const direct = optionsArgument<VolumeUploadOptions>(second, [
        'sources',
        'destination',
      ]);
      const volumeName =
        node?.resource.name ??
        (await pickVolume(ctx, vscode.l10n.t('Select a volume to upload to')));
      if (volumeName) {
        await uploadToVolume(volumeName, '/', direct);
      }
    },
  );

  register(
    ctx,
    'appleContainer.volumeFile.upload',
    async (node?: VolumeFileNode, second?: unknown) => {
      const direct = optionsArgument<VolumeUploadOptions>(second, [
        'sources',
        'destination',
      ]);
      if (node) {
        await uploadToVolume(node.volume.name, node.path, direct);
      }
    },
  );

  register(
    ctx,
    'appleContainer.volumeFile.download',
    async (node?: VolumeFileNode, second?: unknown) => {
      if (!node) {
        return;
      }
      const direct = optionsArgument<VolumeDownloadOptions>(second, [
        'source',
        'targetDirectory',
      ]);
      const source = path.posix.normalize(direct?.source ?? node.path);
      const baseName = path.posix.basename(source) || node.volume.name;
      const targetDirectory =
        direct?.targetDirectory ??
        (
          await vscode.window.showOpenDialog({
            title: vscode.l10n.t('Save {0} to', baseName),
            canSelectFiles: false,
            canSelectFolders: true,
            openLabel: vscode.l10n.t('Save Here'),
          })
        )?.[0];
      if (!targetDirectory || !isLocal(targetDirectory)) {
        return;
      }
      const localTarget = uniqueLocalPath(
        targetDirectory.fsPath,
        baseName,
        fs.existsSync,
      );
      await withProgress(
        vscode.l10n.t(
          'Downloading volume {0}:{1}...',
          node.volume.name,
          source,
        ),
        async () => {
          const stat = await ctx.volumeFiles.stat(
            volumeFileUri(node.volume.name, source),
          );
          const isDirectory = Boolean(stat.type & vscode.FileType.Directory);
          const executable = await cli.executable();
          await ctx.volumeFiles.withAccess(
            node.volume.name,
            {writable: false},
            target =>
              downloadFromVolumeTarget(
                executable,
                target,
                volumeTargetPath(target.mountPath, source),
                localTarget,
                isDirectory,
              ),
          );
        },
      );
      const reveal = vscode.l10n.t('Reveal in Finder');
      void vscode.window
        .showInformationMessage(
          vscode.l10n.t('Downloaded to {0}.', localTarget),
          reveal,
        )
        .then(answer => {
          if (answer === reveal) {
            void vscode.commands.executeCommand(
              'revealFileInOS',
              vscode.Uri.file(localTarget),
            );
          }
        });
    },
  );

  // Exports a volume's contents to a .tar.gz / .tgz / .tar archive; second Uri skips the dialog in tests
  register(
    ctx,
    'appleContainer.volume.export',
    async (node?: VolumeNode, second?: unknown) => {
      const direct = second instanceof vscode.Uri ? second : undefined;
      const volumeName =
        node?.resource.name ??
        (await pickVolume(ctx, vscode.l10n.t('Select a volume to export')));
      if (!volumeName) {
        return;
      }
      const file =
        direct ??
        (await vscode.window.showSaveDialog({
          title: vscode.l10n.t('Export Volume {0}', volumeName),
          defaultUri: vscode.Uri.file(
            path.join(os.homedir(), volumeArchiveFileName(volumeName)),
          ),
          filters: {
            [vscode.l10n.t('Compressed tar archive')]: ['gz', 'tgz'],
            [vscode.l10n.t('Tar archive')]: ['tar'],
          },
        }));
      if (!file || !isLocal(file)) {
        return;
      }
      await withProgress(
        vscode.l10n.t('Exporting volume {0}...', volumeName),
        async () => {
          const executable = await cli.executable();
          await ctx.volumeFiles.withAccess(
            volumeName,
            {writable: false},
            target => exportVolumeArchive(executable, target, file.fsPath),
          );
        },
      );
      const reveal = vscode.l10n.t('Reveal in Finder');
      void vscode.window
        .showInformationMessage(
          vscode.l10n.t('Exported to {0}.', file.fsPath),
          reveal,
        )
        .then(answer => {
          if (answer === reveal) {
            void vscode.commands.executeCommand('revealFileInOS', file);
          }
        });
    },
  );

  // Restores / imports a .tar.gz, .tgz or .tar archive into an existing or newly created volume
  register(
    ctx,
    'appleContainer.volume.import',
    async (node?: VolumeNode | vscode.Uri, second?: unknown) => {
      const clickedArchive = node instanceof vscode.Uri ? node : undefined;
      const volumeNode = node instanceof vscode.Uri ? undefined : node;
      const direct = optionsArgument<VolumeImportOptions>(second, [
        'file',
        'volume',
        'replace',
      ]);
      let volumeName = direct?.volume ?? volumeNode?.resource.name;
      let freshlyCreated = false;
      if (!volumeName) {
        const picked = await pickOrCreateVolume(ctx, createVolume);
        if (!picked) {
          return;
        }
        volumeName = picked.name;
        freshlyCreated = picked.created;
      }
      const file =
        direct?.file ??
        clickedArchive ??
        (
          await vscode.window.showOpenDialog({
            title: vscode.l10n.t('Import Archive into Volume {0}', volumeName),
            canSelectMany: false,
            defaultUri: vscode.Uri.file(os.homedir()),
            filters: {
              [vscode.l10n.t('Volume archive')]: ['gz', 'tgz', 'tar'],
            },
          })
        )?.[0];
      if (!file || !isLocal(file)) {
        return;
      }

      let replace = direct?.replace ?? false;
      if (direct?.replace === undefined && !freshlyCreated) {
        const mergeItem = {
          label: vscode.l10n.t('Merge with existing files'),
          detail: vscode.l10n.t(
            'Keep files not in the archive and overwrite files with the same path',
          ),
          replace: false,
        };
        const replaceItem = {
          label: vscode.l10n.t('Replace existing files'),
          detail: vscode.l10n.t(
            'Delete all current files in the volume before extracting the archive',
          ),
          replace: true,
        };
        const mode = await vscode.window.showQuickPick(
          [mergeItem, replaceItem],
          {
            title: vscode.l10n.t('Import Archive into Volume {0}', volumeName),
          },
        );
        if (!mode) {
          return;
        }
        replace = mode.replace;
      }

      const archiveName = path.basename(file.fsPath);
      await withProgress(
        vscode.l10n.t(
          'Importing {0} into volume {1}...',
          archiveName,
          volumeName,
        ),
        async () => {
          if (replace) {
            // Replacing deletes the volume's files before extracting: read the archive to its end first, and before
            // a helper container is started, which would not wait for a long check
            try {
              await validateVolumeArchive(file.fsPath);
            } catch (error) {
              if (error instanceof InvalidArchiveError) {
                throw new Error(
                  vscode.l10n.t(
                    '{0} cannot be read as a tar archive, so volume {1} was left unchanged: {2}',
                    archiveName,
                    volumeName,
                    error.reason,
                  ),
                );
              }
              throw error;
            }
          }
          const executable = await cli.executable();
          await ctx.volumeFiles.withAccess(
            volumeName,
            {writable: true},
            target =>
              importVolumeArchive(executable, target, file.fsPath, {replace}),
          );
        },
      );
      refreshVolumes();
      ctx.views.containers.clearFilesCache();
      ctx.views.containers.refresh();
      void vscode.window.showInformationMessage(
        vscode.l10n.t('Imported {0} into volume {1}.', archiveName, volumeName),
      );
    },
  );

  register(
    ctx,
    'appleContainer.volume.delete',
    async (node?: VolumeNode, nodes?: VolumeNode[]) => {
      const items = selection(node, nodes);
      if (!items.length) {
        return;
      }
      const list = items.map(v => v.name).join(', ');
      if (
        !(await confirm(
          vscode.l10n.t('Delete volume {0}?', list),
          vscode.l10n.t('Delete'),
          vscode.l10n.t('All data in the volume will be permanently lost.'),
        ))
      ) {
        return;
      }
      await withProgress(vscode.l10n.t('Deleting {0}...', list), async () => {
        await ctx.volumeFiles.release(items.map(v => v.name));
        await cli.run(['volume', 'delete', ...items.map(v => v.name)]);
      });
      refreshVolumes();
    },
  );

  register(ctx, 'appleContainer.volume.prune', async () => {
    if (
      !(await confirm(
        vscode.l10n.t('Remove all volumes not used by any container?'),
        vscode.l10n.t('Prune'),
        vscode.l10n.t('All data in the volume will be permanently lost.'),
      ))
    ) {
      return;
    }
    await ctx.volumeFiles.release();
    const out = await cli.run(['volume', 'prune']);
    showOutput(out, vscode.l10n.t('Unused volumes removed.'));
    refreshVolumes();
  });
}

async function pickVolume(
  ctx: CommandContext,
  title: string,
): Promise<string | undefined> {
  const volumes = await ctx.cli.listVolumes();
  if (!volumes.length) {
    void vscode.window.showWarningMessage(vscode.l10n.t('No volumes.'));
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(
    volumes.map(v => ({
      label: v.name,
      description: v.format,
    })),
    {title},
  );
  return picked?.label;
}

async function pickOrCreateVolume(
  ctx: CommandContext,
  createVolume: () => Promise<string | undefined>,
): Promise<{name: string; created: boolean} | undefined> {
  const volumes = await ctx.cli.listVolumes();
  if (!volumes.length) {
    const created = await createVolume();
    return created ? {name: created, created: true} : undefined;
  }
  const createItem = {
    label: `$(add) ${vscode.l10n.t('Create New Volume...')}`,
    create: true as const,
  };
  const picked = await vscode.window.showQuickPick(
    [
      createItem,
      ...volumes.map(v => ({
        label: v.name,
        description: v.format,
        create: false as const,
      })),
    ],
    {title: vscode.l10n.t('Select a volume to import into')},
  );
  if (!picked) {
    return undefined;
  }
  if (picked.create) {
    const created = await createVolume();
    return created ? {name: created, created: true} : undefined;
  }
  return {name: picked.label, created: false};
}
