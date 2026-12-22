import * as vscode from 'vscode';

import {ContainerCli} from './services/cli';
import type {CommandContext} from './commands/common';
import {register} from './commands/common';
import {type AutoStart, registerAutoStartCommands} from './commands/autoStart';
import {registerBuilderCommands} from './commands/builder';
import {registerComposeCommands} from './commands/compose';
import {registerClusterCommands} from './commands/clusters';
import {registerContainerCommands} from './commands/containers';
import {registerHelmCommands} from './commands/helm';
import {registerK8sCommands} from './commands/k8s';
import {registerMachineCommands} from './commands/machines';
import {
  installDevContainerExtensions,
  registerDevContainerCommands,
} from './commands/devcontainer';
import {registerDevContainerTemplateCommands} from './commands/devcontainerTemplates';
import {registerExitWatch} from './commands/exitWatch';
import {registerEditorLenses} from './commands/editorLenses';
import {registerFileCommands} from './commands/files';
import {registerFilterCommands} from './commands/filters';
import {registerRemoteSshCommands} from './commands/remoteSsh';
import {registerRemoteWindowCommands} from './commands/remoteWindow';
import {registerImageCommands} from './commands/images';
import {registerNetworkCommands} from './commands/networks';
import {registerPortAndMountCommands} from './commands/ports';
import {registerRegistryCommands} from './commands/registries';
import {registerSystemCommands} from './commands/system';
import {registerVolumeCommands} from './commands/volumes';
import {
  CONTAINER_FS_SCHEME,
  ContainerFileSystem,
} from './ui/containerFileSystem';
import {VOLUME_FS_SCHEME, VolumeFileSystem} from './ui/volumeFileSystem';
import {DOCUMENT_SCHEME, ReadonlyDocumentProvider} from './ui/documents';
import {BuildFormPanel} from './panels/buildFormPanel';
import {ContainerFormPanel} from './panels/containerFormPanel';
import {findConfigFiles} from './services/devcontainer';
import {expectedStops, ExitTracker} from './services/exitWatch';
import {ServiceMonitor} from './services/state';
import {showError} from './utils/i18n';
import {StatsPanel} from './panels/statsPanel';
import {SystemPanel} from './panels/systemPanel';
import {PortForwards} from './services/portForward';
import {HelmAccess} from './ui/helm';
import {K8S_FS_SCHEME, K8sFileSystem} from './ui/k8sFileSystem';
import {K8sAccess} from './ui/kubectl';
import {ServiceStatusBar} from './ui/statusBar';
import type {ResourceProvider} from './views/base';
import {ClustersProvider} from './views/clusters';
import {ContainersProvider} from './views/containers';
import {ImagesProvider} from './views/images';
import {MachinesProvider} from './views/machines';
import {NetworksProvider} from './views/networks';
import {RegistriesProvider} from './views/registries';
import {VolumesProvider} from './views/volumes';

/** Returned from activate() so e2e tests can reach the providers and the CLI */
export interface ExtensionApi {
  cli: ContainerCli;
  monitor: ServiceMonitor;
  views: CommandContext['views'];
  /** kubectl for the clusters, e.g. for the demo's Kubernetes resources */
  k8s: K8sAccess;
  /** Global storage folder, e.g. for the dev container logs */
  storagePath: string;
  /** The containers that start with the workspace; `run` is what opening the workspace does */
  autoStart: AutoStart;
}

export function activate(
  context: vscode.ExtensionContext,
): ExtensionApi | undefined {
  // A remote window (e.g. a dev container over Remote-SSH) runs this UI extension too. package.json hides its views
  // and commands there (!remoteName); what is left is installing a dev container's extensions and its window commands.
  if (vscode.env.remoteName) {
    void installDevContainerExtensions(context);
    // Rebuild, reopen locally and the creation log, shown only in a dev container's window
    registerRemoteWindowCommands(context);
    return undefined;
  }

  // Apple container only runs on Apple silicon Macs
  if (process.platform !== 'darwin' || process.arch !== 'arm64') {
    void vscode.window.showWarningMessage(
      vscode.l10n.t('Apple Container requires a Mac with Apple silicon.'),
    );
    return undefined;
  }

  const config = () => vscode.workspace.getConfiguration('appleContainer');
  const cli = new ContainerCli(() => config().get<string>('path', 'container'));
  const monitor = new ServiceMonitor(cli);
  // Containers that stop on their own are reported; the stops the extension runs itself are expected
  const exits = new ExitTracker();
  cli.onRun = args => {
    const stops = expectedStops(args);
    if (stops) {
      exits.expect(stops);
    }
  };
  const documents = new ReadonlyDocumentProvider();
  const k8s = new K8sAccess(cli, context.globalStorageUri.fsPath);
  const helm = new HelmAccess(k8s);
  // kubectl port-forward processes, ended with the window
  const forwards = new PortForwards();
  // apple-container://<id>/<path>: the files of running containers, for the Files section and the Explorer
  const files = new ContainerFileSystem(cli);
  // apple-container-volume://<volume>/<path>: the files of named volumes, for the Volumes view and the Explorer
  const volumeFiles = new VolumeFileSystem(cli);

  const views = {
    containers: new ContainersProvider(monitor, cli, files),
    images: new ImagesProvider(monitor, cli),
    machines: new MachinesProvider(monitor, cli),
    networks: new NetworksProvider(monitor, cli),
    volumes: new VolumesProvider(monitor, cli, volumeFiles),
    registries: new RegistriesProvider(monitor, cli),
    clusters: new ClustersProvider(
      monitor,
      cli,
      k8s,
      helm,
      forwards,
      context.globalState,
    ),
  };
  // apple-container-k8s:/<cluster>/<resource>/<namespace>/<name>.yaml: Kubernetes objects to edit and save back
  const k8sFiles = new K8sFileSystem(k8s, () => {
    views.clusters.clearCache();
    views.clusters.refresh();
  });
  const treeViews: [vscode.TreeView<unknown>, ResourceProvider<unknown>][] =
    Object.entries(views).map(([key, provider]) => {
      const p = provider as ResourceProvider<unknown>;
      // Containers nest compose groups, containers and their sections; Volumes expand into their files. The clusters
      // view leaves its title bar to the cluster name and the switchers.
      const showCollapseAll = key === 'containers' || key === 'volumes';
      return [
        vscode.window.createTreeView(`appleContainer.${key}`, {
          treeDataProvider: p,
          canSelectMany: true,
          showCollapseAll,
        }),
        p,
      ];
    });

  // The clusters view lists one cluster at a time; its title shows which, and the title bar switches it
  const clusterView = treeViews.find(
    ([, provider]) =>
      provider === (views.clusters as ResourceProvider<unknown>),
  )?.[0];
  context.subscriptions.push(
    views.clusters.onDidChangeCluster(cluster => {
      if (clusterView) {
        // The view is alone in its container, so VS Code titles it "<container>: <view>" ("Kubernetes: dev"), or
        // just "Kubernetes" while both names match (no cluster)
        clusterView.title = cluster?.name ?? 'Kubernetes';
        clusterView.description = cluster
          ? [
              cluster.state,
              cluster.kubernetesVersion,
              views.clusters.namespace ?? vscode.l10n.t('All Namespaces'),
            ]
              .filter(Boolean)
              .join(' · ')
          : undefined;
      }
    }),
  );

  const refreshAll = async () => {
    // An explicit refresh reads the clusters again instead of reusing kubectl output
    views.clusters.clearCache();
    files.clearCache();
    views.containers.clearFilesCache();
    volumeFiles.clearCache();
    views.volumes.clearFilesCache();
    await monitor.check();
    for (const [, provider] of treeViews) {
      provider.refresh();
    }
  };

  context.subscriptions.push(
    {dispose: () => StatsPanel.disposeAll()},
    {dispose: () => SystemPanel.disposeAll()},
    {dispose: () => ContainerFormPanel.disposeAll()},
    {dispose: () => BuildFormPanel.disposeAll()},
    monitor,
    documents,
    vscode.workspace.registerTextDocumentContentProvider(
      DOCUMENT_SCHEME,
      documents,
    ),
    files,
    vscode.workspace.registerFileSystemProvider(CONTAINER_FS_SCHEME, files, {
      isCaseSensitive: true,
    }),
    volumeFiles,
    vscode.workspace.registerFileSystemProvider(VOLUME_FS_SCHEME, volumeFiles, {
      isCaseSensitive: true,
    }),
    k8sFiles,
    vscode.workspace.registerFileSystemProvider(K8S_FS_SCHEME, k8sFiles, {
      isCaseSensitive: true,
    }),
    {dispose: () => forwards.stopAll()},
    ...treeViews.flatMap(([view, provider]) => [view, provider]),
    // Service started or stopped: every view switches between its content and the welcome message
    monitor.onDidChangeKind(() => treeViews.forEach(([, p]) => p.refresh())),
  );

  // onStartupFinished activates every local window, so the status bar item and polling wait until the window uses
  // the extension: a view is shown, a command runs, or the workspace has a devcontainer.json
  let started = false;
  const start = () => {
    if (started) {
      return;
    }
    started = true;
    context.subscriptions.push(new ServiceStatusBar(monitor));
    startPolling();
    void monitor.check();
  };

  const ctx: CommandContext = {
    extension: context,
    cli,
    monitor,
    documents,
    k8s,
    helm,
    forwards,
    k8sFiles,
    volumeFiles,
    exits,
    views,
    refreshAll,
    start,
  };
  register(ctx, 'appleContainer.refresh', refreshAll);
  register(ctx, 'appleContainer.getStarted', () =>
    vscode.commands.executeCommand(
      'workbench.action.openWalkthrough',
      `${context.extension.id}#appleContainer.getStarted`,
      false,
    ),
  );
  registerContainerCommands(ctx);
  registerRemoteSshCommands(ctx);
  registerFileCommands(ctx);
  registerDevContainerCommands(ctx);
  registerDevContainerTemplateCommands(ctx);
  registerComposeCommands(ctx);
  registerPortAndMountCommands(ctx);
  registerImageCommands(ctx);
  registerMachineCommands(ctx);
  registerBuilderCommands(ctx);
  registerNetworkCommands(ctx);
  registerVolumeCommands(ctx);
  registerRegistryCommands(ctx);
  registerClusterCommands(ctx);
  registerK8sCommands(ctx);
  registerHelmCommands(ctx);
  registerSystemCommands(ctx);
  registerEditorLenses(ctx);
  const watchExits = registerExitWatch(ctx);
  const viewOf = (key: keyof typeof views) =>
    treeViews[Object.keys(views).indexOf(key)][0];
  registerFilterCommands(ctx, {
    containers: viewOf('containers'),
    images: viewOf('images'),
    volumes: viewOf('volumes'),
  });
  const autoStart = registerAutoStartCommands(ctx);

  // Poll only the visible views so a hidden sidebar costs nothing beyond the status check
  let timer: NodeJS.Timeout | undefined;
  const startPolling = () => {
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
    const seconds = config().get<number>('refreshInterval', 5);
    if (seconds <= 0) {
      return;
    }
    timer = setInterval(async () => {
      const before = monitor.state.kind;
      const state = await monitor.check();
      if (state.kind !== 'running' || before !== 'running') {
        // Nothing runs while the service is down, and its containers do not stop on their own when it stops
        exits.reset();
        return;
      }
      // Also with the views hidden: that is when a stopped container goes unnoticed
      void watchExits();
      for (const [view, provider] of treeViews) {
        if (view.visible) {
          provider.refresh();
        }
      }
    }, seconds * 1000);
  };
  context.subscriptions.push(
    {dispose: () => timer && clearInterval(timer)},
    vscode.workspace.onDidChangeConfiguration(e => {
      if (!started) {
        return;
      }
      if (e.affectsConfiguration('appleContainer.path')) {
        cli.reset();
        void refreshAll();
      }
      if (e.affectsConfiguration('appleContainer.refreshInterval')) {
        startPolling();
      }
    }),
    ...treeViews.map(([view]) =>
      view.onDidChangeVisibility(e => e.visible && start()),
    ),
  );

  const folders = (vscode.workspace.workspaceFolders ?? []).filter(
    f => f.uri.scheme === 'file',
  );
  if (
    treeViews.some(([view]) => view.visible) ||
    folders.some(f => findConfigFiles(f.uri.fsPath).length) ||
    autoStart.ids().length
  ) {
    start();
  }
  // The containers this workspace needs ("Start with This Workspace")
  void autoStart.run().catch(showError);
  return {
    cli,
    monitor,
    views,
    k8s,
    storagePath: context.globalStorageUri.fsPath,
    autoStart,
  };
}

export function deactivate(): void {}
