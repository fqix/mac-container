// Opens a folder in a dev container described by devcontainer.json: the bundled devcontainers/cli creates it
// with Apple container (through the docker shim) and the folder is entered over Remote-SSH

import {existsSync, watch, type FSWatcher} from 'fs';
import {mkdir, readFile, realpath, writeFile} from 'fs/promises';
import * as os from 'os';
import * as path from 'path';

import * as vscode from 'vscode';

import type {ContainerSummary} from '../models/types';
import {
  type ContainerExtensions,
  devContainerName,
  extensionsToInstall,
  findConfigFiles,
  hash,
  LABEL_CONFIG_FILE,
  LABEL_LOCAL_FOLDER,
  localFolderOf,
  parseConfig,
  wantExtensions,
} from '../services/devcontainer';
import {
  cliEnv,
  type DevContainerCliPaths,
  devContainerLogFile,
  type DevContainerTarget,
  PENDING_ACTION_FILE,
  pendingActionFor,
  prepareDockerWrapper,
  readConfiguration,
  requiredCpus,
  runDefaults,
  satisfiesExtension,
  splitExtensionId,
  upArgs,
} from '../services/devcontainerCli';
import {containerOfAuthority} from '../services/remoteSsh';
import {parseEnvOutput, resolveContainerEnv} from '../utils/env';
import {describeError, showError} from '../utils/i18n';
import {StepTerminal} from '../ui/stepTerminal';
import {optionsArgument} from '../utils/args';
import {CommandContext, isLocal, register} from './common';
import {openContainerOverSsh} from './remoteSsh';
import {readPendingAction, writePendingAction} from './remoteWindow';

/** workspaceState key */
const PROMPT_DISMISSED_KEY = 'devcontainer.promptDismissed';
/** globalState key: configuration hash per container id, recorded when the container was created or opened */
const CONFIG_HASHES_KEY = 'devcontainer.configHashes';
/**
 * File in the global storage folder with the extensions to install per container id. A file rather than globalState:
 * it is written by this window and read by the Remote-SSH window that opens right after.
 */
const EXTENSIONS_FILE = 'devcontainer-extensions.json';

export interface DevContainerOptions {
  /** Delete the existing container (and rebuild its image) first */
  rebuild?: boolean;
  /** Build the image without the build cache (with rebuild) */
  noCache?: boolean;
  /** Open the container in this window, as when a dev container window rebuilds itself */
  reuseWindow?: boolean;
}

export function registerDevContainerCommands(ctx: CommandContext): void {
  register(
    ctx,
    'appleContainer.devcontainer.open',
    // From the explorer and the editor title the second argument is the selection, not options
    async (uri?: vscode.Uri, second?: unknown) => {
      const configFile = await resolveConfigFile(uri);
      if (configFile) {
        await openDevContainer(
          ctx,
          configFile,
          optionsArgument<DevContainerOptions>(second, [
            'rebuild',
            'noCache',
            'reuseWindow',
          ]) ?? {},
        );
      }
    },
  );

  register(
    ctx,
    'appleContainer.devcontainer.rebuild',
    async (uri?: vscode.Uri) => {
      const configFile = await resolveConfigFile(uri);
      if (configFile) {
        await openDevContainer(ctx, configFile, {rebuild: true});
      }
    },
  );

  // A dev container window that asked to be rebuilt reopened this folder locally; otherwise offer to open it
  void runPendingAction(ctx).then(async ran => {
    if (!ran) {
      await offerToOpen(ctx);
    }
  });
  // When this window was already open on the folder, VS Code focuses it instead of reopening the folder, so the
  // request is picked up as it is written
  ctx.extension.subscriptions.push(
    watchPendingAction(ctx.extension, () => void runPendingAction(ctx)),
  );
}

/** Calls onChange whenever the pending action file in global storage is written */
function watchPendingAction(
  extension: vscode.ExtensionContext,
  onChange: () => void,
): vscode.Disposable {
  const dir = extension.globalStorageUri.fsPath;
  let watcher: FSWatcher | undefined;
  let disposed = false;
  void mkdir(dir, {recursive: true})
    .then(() => {
      if (!disposed) {
        watcher = watch(dir, (_event, file) => {
          if (file === PENDING_ACTION_FILE) {
            onChange();
          }
        });
        watcher.on('error', () => undefined);
      }
    })
    .catch(() => undefined);
  return {
    dispose: () => {
      disposed = true;
      watcher?.close();
    },
  };
}

/** Pending actions may be read by the activation and the watcher at once; only one runs */
let runningPendingAction = false;

/** Runs what the Remote-SSH window of a dev container asked for before it switched to this local folder */
async function runPendingAction(ctx: CommandContext): Promise<boolean> {
  if (runningPendingAction) {
    return false;
  }
  runningPendingAction = true;
  try {
    const local = (vscode.workspace.workspaceFolders ?? []).find(
      f => f.uri.scheme === 'file',
    )?.uri.fsPath;
    const requested = await readPendingAction(ctx.extension);
    // The container label and the window may spell the folder differently (symlinks such as /tmp)
    const canonical = (p: string) => realpath(p).catch(() => p);
    const pending = pendingActionFor(
      requested && {
        ...requested,
        workspaceFolder: await canonical(requested.workspaceFolder),
      },
      local && (await canonical(local)),
      Date.now(),
    );
    if (!pending || !requested) {
      return false;
    }
    // Taken before running, so a reload of this window does not rebuild again
    await writePendingAction(ctx.extension, undefined);
    ctx.start();
    try {
      await openDevContainer(ctx, requested.configFile, {
        rebuild: true,
        noCache: pending.action === 'rebuildNoCache',
        reuseWindow: true,
      });
    } catch (error) {
      showError(error);
    }
    return true;
  } finally {
    runningPendingAction = false;
  }
}

async function readExtensionsFile(
  extension: vscode.ExtensionContext,
): Promise<Record<string, ContainerExtensions>> {
  try {
    return JSON.parse(
      await readFile(
        path.join(extension.globalStorageUri.fsPath, EXTENSIONS_FILE),
        'utf8',
      ),
    );
  } catch {
    return {};
  }
}

async function writeExtensionsFile(
  extension: vscode.ExtensionContext,
  data: Record<string, ContainerExtensions>,
): Promise<void> {
  const dir = extension.globalStorageUri.fsPath;
  await mkdir(dir, {recursive: true});
  await writeFile(
    path.join(dir, EXTENSIONS_FILE),
    JSON.stringify(data, null, 2),
  );
}

/**
 * In the Remote-SSH window of a dev container: installs the customizations.vscode.extensions recorded when it was opened.
 * The extension runs on the UI side, so it is active in that window too; this is all it does there.
 * installExtension picks the server from the extension kind, so workspace extensions go into the container.
 * VS Code and Cursor install from their own marketplace.
 */
export async function installDevContainerExtensions(
  extension: vscode.ExtensionContext,
): Promise<void> {
  const authority = vscode.workspace.workspaceFolders?.[0]?.uri.authority;
  if (vscode.env.remoteName !== 'ssh-remote' || !authority) {
    return;
  }
  const data = await readExtensionsFile(extension);
  const id = containerOfAuthority(authority, Object.keys(data));
  // A pinned version ("publisher.name@1.2.3") counts as present only at that version
  const missing = extensionsToInstall(id ? data[id] : undefined).filter(
    ext =>
      !satisfiesExtension(
        ext,
        vscode.extensions.getExtension(splitExtensionId(ext)[0])?.packageJSON
          .version,
      ),
  );
  if (!id || !missing.length) {
    return;
  }
  // Recorded before installing so a second window on the same container does not install them again
  await writeExtensionsFile(extension, {
    ...data,
    [id]: {...data[id], installed: [...data[id].installed, ...missing]},
  });

  const failed: string[] = [];
  // In the status bar: installExtension shows a notification for each extension itself
  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Window,
      title: vscode.l10n.t('Installing dev container extensions'),
    },
    async progress => {
      for (const [index, ext] of missing.entries()) {
        progress.report({message: `${ext} (${index + 1}/${missing.length})`});
        try {
          await vscode.commands.executeCommand(
            'workbench.extensions.installExtension',
            ext,
            {donotSync: true},
          );
        } catch (error) {
          failed.push(`${ext}: ${describeError(error)}`);
        }
      }
    },
  );
  const installed = missing.length - failed.length;
  if (failed.length) {
    const message = vscode.l10n.t(
      'Some extensions from devcontainer.json could not be installed: {0}',
      failed.join('; '),
    );
    // Modal when the window reloads next, which would dismiss a notification before it is read
    if (installed) {
      await vscode.window.showWarningMessage(message, {modal: true});
    } else {
      void vscode.window.showWarningMessage(message);
    }
  }
  // Reload so the new extensions start; not reached when every extension was already installed
  if (installed) {
    await vscode.commands.executeCommand('workbench.action.reloadWindow');
  }
}

/** Once per workspace: offer to open a local folder that has a devcontainer.json */
async function offerToOpen(ctx: CommandContext): Promise<void> {
  const state = ctx.extension.workspaceState;
  if (state.get<boolean>(PROMPT_DISMISSED_KEY)) {
    return;
  }
  // In a remote window (e.g. already inside the dev container) the folder is not on this Mac
  const folders = (vscode.workspace.workspaceFolders ?? []).filter(
    f => f.uri.scheme === 'file',
  );
  if (!folders.some(f => findConfigFiles(f.uri.fsPath).length)) {
    return;
  }
  const open = vscode.l10n.t('Open in Dev Container');
  const never = vscode.l10n.t("Don't Show Again");
  const answer = await vscode.window.showInformationMessage(
    vscode.l10n.t(
      'This folder has a dev container configuration. Open it in a container with Apple container?',
    ),
    open,
    never,
  );
  if (answer === open) {
    await vscode.commands.executeCommand('appleContainer.devcontainer.open');
  } else if (answer === never) {
    await state.update(PROMPT_DISMISSED_KEY, true);
  }
}

/** The clicked devcontainer.json, or one found in the workspace folders (asking when there are several) */
async function resolveConfigFile(
  uri?: vscode.Uri,
): Promise<string | undefined> {
  if (uri instanceof vscode.Uri) {
    return isLocal(uri) ? uri.fsPath : undefined;
  }
  const folders = (vscode.workspace.workspaceFolders ?? []).filter(
    f => f.uri.scheme === 'file',
  );
  const files = folders.flatMap(f => findConfigFiles(f.uri.fsPath));
  if (!files.length) {
    const add = vscode.l10n.t('Add Dev Container Configuration...');
    void vscode.window
      .showWarningMessage(
        vscode.l10n.t(
          'No devcontainer.json was found. Add .devcontainer/devcontainer.json to a local workspace folder.',
        ),
        add,
      )
      .then(answer =>
        answer === add
          ? vscode.commands.executeCommand(
              'appleContainer.devcontainer.addConfig',
            )
          : undefined,
      );
    return undefined;
  }
  if (files.length === 1) {
    return files[0];
  }
  const picked = await vscode.window.showQuickPick(
    files.map(file => ({
      label: vscode.workspace.asRelativePath(file),
      description: localFolderOf(file),
      file,
    })),
    {title: vscode.l10n.t('Select a dev container configuration')},
  );
  return picked?.file;
}

/** Hash of the configuration and its Dockerfile, to notice changes since the container was created */
async function configurationHash(
  configFile: string,
  configText: string,
  config: Record<string, any>,
): Promise<string> {
  const dockerfile: string | undefined =
    config.build?.dockerfile ?? config.dockerFile;
  const dockerfilePath = dockerfile
    ? path.resolve(path.dirname(configFile), dockerfile)
    : undefined;
  const dockerfileText =
    dockerfilePath && existsSync(dockerfilePath)
      ? await readFile(dockerfilePath, 'utf8')
      : '';
  return hash(configText, dockerfileText);
}

/** The container devcontainers/cli created for this configuration, found by the labels it sets */
async function findDevContainer(
  ctx: CommandContext,
  target: DevContainerTarget,
): Promise<ContainerSummary | undefined> {
  return (await ctx.cli.listContainers()).find(
    c =>
      c.labels[LABEL_LOCAL_FOLDER] === target.workspaceFolder &&
      c.labels[LABEL_CONFIG_FILE] === target.configFile,
  );
}

async function cliPaths(ctx: CommandContext): Promise<DevContainerCliPaths> {
  const dist = vscode.Uri.joinPath(ctx.extension.extensionUri, 'dist').fsPath;
  const node = process.execPath;
  return {
    node,
    script: path.join(dist, 'devcontainer-cli', 'run.js'),
    dockerPath: await prepareDockerWrapper(
      ctx.extension.globalStorageUri.fsPath,
      node,
      path.join(dist, 'docker-shim.js'),
    ),
    containerCli: await ctx.cli.executable(),
  };
}

/**
 * Creates or reuses the container for the configuration with devcontainers/cli, which also installs features and
 * runs the lifecycle commands, then opens the workspace folder over Remote-SSH. Resolves false when it stopped early.
 */
export async function openDevContainer(
  ctx: CommandContext,
  configFile: string,
  options: DevContainerOptions,
): Promise<boolean> {
  const configText = await readFile(configFile, 'utf8');
  const config = parseConfig(configText, configFile);
  if (config.dockerComposeFile) {
    throw new Error(
      vscode.l10n.t(
        'Docker Compose dev containers (dockerComposeFile) are not supported by Apple container.',
      ),
    );
  }
  const target: DevContainerTarget = {
    workspaceFolder: localFolderOf(configFile),
    configFile,
  };
  const name: string = config.name ?? path.basename(target.workspaceFolder);
  const configHash = await configurationHash(configFile, configText, config);
  const hashes = ctx.extension.globalState.get<Record<string, string>>(
    CONFIG_HASHES_KEY,
    {},
  );

  const existing = await findDevContainer(ctx, target);
  let rebuild = options.rebuild ?? false;
  if (
    existing &&
    !rebuild &&
    hashes[existing.id] !== undefined &&
    hashes[existing.id] !== configHash
  ) {
    const rebuildNow = vscode.l10n.t('Rebuild');
    const keep = vscode.l10n.t('Use Existing Container');
    const answer = await vscode.window.showWarningMessage(
      vscode.l10n.t(
        'The dev container configuration of {0} changed since the container was created.',
        name,
      ),
      {
        modal: true,
        detail: vscode.l10n.t(
          'Rebuilding deletes the container {0} and creates it again. Files outside the workspace folder and mounts are lost.',
          existing.id,
        ),
      },
      rebuildNow,
      keep,
    );
    if (answer === undefined) {
      return false;
    }
    rebuild = answer === rebuildNow;
  }

  const paths = await cliPaths(ctx);
  const defaultMemory = vscode.workspace
    .getConfiguration('appleContainer')
    .get<string>('devcontainer.memory', '4G');
  // One terminal shows the whole job as steps: the CLI log (image builds, features, lifecycle commands and shim
  // warnings), then the Remote-SSH preparation (installing openssh-server and friends)
  const terminal = await StepTerminal.start(
    vscode.l10n.t('Dev Container: {0}', name),
  );
  let ok = false;
  try {
    ok = await createAndOpen(terminal);
    return ok;
  } catch (error) {
    // Stopped by the user in the terminal
    if (error instanceof vscode.CancellationError) {
      return false;
    }
    throw error;
  } finally {
    terminal.end(ok);
  }

  async function createAndOpen(terminal: StepTerminal): Promise<boolean> {
    if (rebuild && existing) {
      // The Dev Containers CLI removes it through the docker shim, a process of its own
      ctx.exits.expect([existing.id]);
    }
    // A volume is attached to one VM at a time: a helper still browsing a volume the dev container mounts would
    // make its creation fail
    await ctx.volumeFiles.release();
    const hostCpus = os.cpus().length;
    const cpus = requiredCpus(config.hostRequirements);
    if (cpus !== undefined && cpus > hostCpus) {
      terminal.writeLine(
        `⚠️ ${vscode.l10n.t(
          'hostRequirements.cpus asks for {0} CPUs, but this Mac has {1} cores; the dev container gets {1}.',
          String(cpus),
          String(hostCpus),
        )}`,
      );
    }
    const code = await terminal.run(
      rebuild
        ? vscode.l10n.t('Rebuild the dev container')
        : vscode.l10n.t('Create or start the dev container'),
      paths.node,
      upArgs(paths, target, {
        removeExisting: rebuild && !!existing,
        buildNoCache: rebuild && options.noCache,
      }),
      {
        cwd: target.workspaceFolder,
        env: cliEnv(
          paths,
          runDefaults(config.hostRequirements, defaultMemory, hostCpus),
        ),
        // Shown by Show Dev Container Log in the container's window; the shim names the container this way
        logFile: devContainerLogFile(
          ctx.extension.globalStorageUri.fsPath,
          devContainerName(target.workspaceFolder, target.configFile),
        ),
      },
    );
    await ctx.refreshAll();
    if (code !== 0) {
      throw new Error(
        vscode.l10n.t(
          'Starting the dev container failed (exit {0}). See the task output.',
          String(code),
        ),
      );
    }
    const container = await findDevContainer(ctx, target);
    if (!container) {
      throw new Error(
        vscode.l10n.t(
          'The dev container for {0} was not found after it started.',
          name,
        ),
      );
    }
    await ctx.extension.globalState.update(CONFIG_HASHES_KEY, {
      ...hashes,
      [container.id]: configHash,
    });

    const resolved = await readConfiguration(paths, target);
    // Entries of deleted containers are dropped
    const existingIds = new Set(
      (await ctx.cli.listContainers()).map(c => c.id),
    );
    const extensions = Object.fromEntries(
      Object.entries(await readExtensionsFile(ctx.extension)).filter(([id]) =>
        existingIds.has(id),
      ),
    );
    await writeExtensionsFile(ctx.extension, {
      ...extensions,
      [container.id]: wantExtensions(
        extensions[container.id],
        container.createdAt,
        resolved.extensions,
      ),
    });
    // remoteEnv may refer to the container's variables and can change without a rebuild, so it is resolved on every open
    const remoteEnv = resolveContainerEnv(
      resolved.remoteEnv,
      parseEnvOutput(await ctx.cli.run(['exec', container.id, 'env'])),
    );
    return openContainerOverSsh(
      ctx,
      {id: container.id, user: container.user},
      {
        user: resolved.remoteUser ?? resolved.containerUser,
        folder: resolved.workspaceFolder,
        remoteEnv,
        reuseWindow: options.reuseWindow,
        terminal,
      },
    );
  }
}
