// End-to-end tests: drive the real commands against the real container service.
// Every resource created here uses a unique e2e- prefix and is removed afterwards.
// Prune commands are intentionally not exercised because they would touch the user's own resources.
import * as assert from 'assert';
import {execFile} from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {promisify} from 'util';

import * as vscode from 'vscode';

import {composeProjectName} from '../../src/services/compose';
import {recreateContainer} from '../../src/panels/containerFormPanel';
import {settingsFromConfig} from '../../src/services/containerSettings';
import {
  listAllClusters,
  NODE_KUBECTL,
} from '../../src/services/restartableCluster';
import type {ExtensionApi} from '../../src/extension';
import {parseJson} from '../../src/utils/parse';
import type {ResourceProvider, TreeNode} from '../../src/views/base';
import {ResourceNode} from '../../src/views/base';

const manifest = JSON.parse(
  fs.readFileSync(path.resolve(__dirname, '../../../package.json'), 'utf8'),
);
const EXTENSION_ID = `${manifest.publisher}.${manifest.name}`;
const IMAGE = 'docker.io/library/ubuntu:latest';
/** A machine boots the image's /sbin/init, which ubuntu:latest lacks; Alpine has BusyBox init */
const MACHINE_IMAGE = 'docker.io/library/alpine:latest';
const suffix = Date.now().toString(36);
const names = {
  container: `e2e-${suffix}`,
  volume: `e2e-vol-${suffix}`,
  network: `e2e-net-${suffix}`,
  tag: `e2e-tag-${suffix}:v1`,
  build: `e2e-build-${suffix}:latest`,
  project: `e2e-proj-${suffix}`,
  edit: `e2e-edit-${suffix}`,
  editVolume: `e2e-editvol-${suffix}`,
  ssh: `e2e-ssh-${suffix}`,
  sshBare: `e2e-sshbare-${suffix}`,
  registry: `e2e-registry-${suffix}`,
  files: `e2e-files-${suffix}`,
  ports: `e2e-ports-${suffix}`,
  machine: `e2e-machine-${suffix}`,
  cluster: `e2e-rc-${suffix}`,
  /** Single-node restartable clusters by the Kubernetes minor version picked: the newest and oldest kind lists */
  singleClusters: {
    'v1.37': `e2e-rc137-${suffix}`,
    'v1.34': `e2e-rc134-${suffix}`,
  } as Record<string, string>,
  ipgrab: `e2e-ipgrab-${suffix}`,
  pushed: `localhost:15095/e2e/ubuntu:${suffix}`,
  /** Exists in no registry, so a pod can only run it once it was loaded */
  loaded: `docker.io/library/e2e-load:${suffix}`,
  commitContainer: `e2e-commit-${suffix}`,
  committedImage: `e2e-committed-${suffix}:v1`,
  volumeFs: `e2e-VolFs-${suffix}`,
  volumeRestore: `e2e-volrestore-${suffix}`,
  volumeApp: `e2e-volapp-${suffix}`,
};

/** Containers named by the extension, removed in the after hook if a test fails half way */
const generatedNames: string[] = [];
const devContainers: string[] = [];

type Restore = () => void;
const restores: Restore[] = [];

/** Replaces a vscode.window function for the rest of the current test */
function stub<K extends keyof typeof vscode.window>(
  key: K,
  impl: (...args: any[]) => unknown,
): void {
  const target = vscode.window as any;
  const original = target[key];
  target[key] = impl;
  restores.push(() => {
    target[key] = original;
  });
}

/** The e2e host runs with --disable-extensions, so pretend Remote - SSH is installed */
function stubRemoteSshExtension(): void {
  const original = Object.getOwnPropertyDescriptor(vscode.extensions, 'all')!;
  const fake = {id: 'ms-vscode-remote.remote-ssh'} as vscode.Extension<unknown>;
  Object.defineProperty(vscode.extensions, 'all', {
    configurable: true,
    get: () => [...original.get!.call(vscode.extensions), fake],
  });
  restores.push(() =>
    Object.defineProperty(vscode.extensions, 'all', original),
  );
}

/** Records vscode.openFolder calls instead of opening a new window */
function captureOpenFolder(): vscode.Uri[] {
  const opened: vscode.Uri[] = [];
  const commands = vscode.commands as any;
  const original = commands.executeCommand;
  commands.executeCommand = (id: string, ...args: unknown[]) => {
    if (id === 'vscode.openFolder') {
      opened.push(args[0] as vscode.Uri);
      return Promise.resolve();
    }
    return original.call(vscode.commands, id, ...args);
  };
  restores.push(() => {
    commands.executeCommand = original;
  });
  return opened;
}

/**
 * Replaces createQuickPick with a scripted fake: each step waits until an item whose label contains the text shows up,
 * then accepts it. Returns a promise that resolves once all steps ran.
 */
function scriptQuickPick(...steps: string[]): Promise<void> {
  const target = vscode.window as any;
  const original = target.createQuickPick;
  let finished!: () => void;
  const done = new Promise<void>(resolve => (finished = resolve));
  target.createQuickPick = () => {
    const accept = new vscode.EventEmitter<void>();
    const hide = new vscode.EventEmitter<void>();
    const qp: any = {
      items: [],
      selectedItems: [],
      value: '',
      busy: false,
      onDidAccept: accept.event,
      onDidHide: hide.event,
      // Typing is not scripted; pickers that offer the typed value still subscribe
      onDidChangeValue: new vscode.EventEmitter<string>().event,
      show: () => undefined,
      dispose: () => undefined,
      hide: () => hide.fire(),
    };
    void (async () => {
      for (const step of steps) {
        const item = await waitFor(`quick pick item ${step}`, async () =>
          qp.busy
            ? undefined
            : qp.items.find((i: vscode.QuickPickItem) =>
                i.label.includes(step),
              ),
        );
        qp.selectedItems = [item];
        accept.fire();
        // Let the picker start loading the next directory before looking again
        await new Promise(r => setTimeout(r, 50));
      }
      finished();
    })();
    return qp;
  };
  restores.push(() => {
    target.createQuickPick = original;
  });
  return done;
}

/** Answers input boxes in order; fails the test if more are opened than expected */
function answerInputs(...answers: string[]): void {
  const queue = [...answers];
  stub('showInputBox', async (options?: vscode.InputBoxOptions) => {
    assert.ok(
      queue.length,
      `unexpected input box: ${options?.title ?? ''} ${options?.prompt ?? ''}`,
    );
    return queue.shift();
  });
}

/** Confirms every modal warning by picking its action button */
function confirmAll(): string[] {
  const seen: string[] = [];
  stub(
    'showWarningMessage',
    async (message: string, _options: unknown, action: string) => {
      seen.push(message);
      return action;
    },
  );
  return seen;
}

/** The extension's CodeLenses of a document */
async function ownLenses(uri: vscode.Uri): Promise<vscode.CodeLens[]> {
  const lenses = await vscode.commands.executeCommand<vscode.CodeLens[]>(
    'vscode.executeCodeLensProvider',
    uri,
    10,
  );
  return lenses.filter(l => l.command?.command.startsWith('appleContainer.'));
}

/** Resource nodes of a view; compose groups are expanded so their containers are included */
async function children<T>(
  provider: ResourceProvider<T>,
): Promise<ResourceNode<T>[]> {
  const result: ResourceNode<T>[] = [];
  for (const node of await provider.getChildren()) {
    if (
      node.contextValue === 'composeProject' ||
      node.contextValue === 'imageRepository'
    ) {
      result.push(...((await provider.getChildren(node)) as ResourceNode<T>[]));
    } else {
      // MessageNode carries an error instead of a resource
      assert.ok(
        'resource' in node,
        `view reported an error: ${String(node.label)}`,
      );
      result.push(node as ResourceNode<T>);
    }
  }
  return result;
}

/** Labels of the child nodes, e.g. the Volumes / Ports sections of a container */
async function childLabels<T>(
  provider: ResourceProvider<T>,
  node: TreeNode,
): Promise<string[]> {
  return (await provider.getChildren(node)).map(n => String(n.label));
}

function webviewTabOpen(viewType: string, title: string): boolean {
  return vscode.window.tabGroups.all
    .flatMap(g => g.tabs)
    .some(
      t =>
        t.input instanceof vscode.TabInputWebview &&
        t.input.viewType.endsWith(viewType) &&
        t.label === title,
    );
}

async function waitFor<T>(
  what: string,
  probe: () => Promise<T | undefined>,
  timeoutMs = 60_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise(r => setTimeout(r, 500));
  }
}

describe('Apple Container e2e', function () {
  let api: ExtensionApi;

  before(async () => {
    const extension = vscode.extensions.getExtension<ExtensionApi | undefined>(
      EXTENSION_ID,
    );
    assert.ok(extension, `${EXTENSION_ID} is not loaded`);
    const exported = await extension.activate();
    assert.ok(
      exported,
      'activate() returned no API (not an Apple silicon Mac?)',
    );
    api = exported;
    const state = await api.monitor.check();
    assert.strictEqual(
      state.kind,
      'running',
      'the container system service must be running for e2e tests',
    );
    // Make sure the base image is present without depending on the pull command
    const images = await api.cli.listImages();
    if (!images.some(i => i.reference === IMAGE)) {
      await api.cli.run(['image', 'pull', IMAGE], {timeoutMs: 10 * 60_000});
    }
  });

  // Commands report failures through showErrorMessage instead of throwing, so surface them here
  let errors: string[] = [];
  beforeEach(() => {
    errors = [];
    stub('showErrorMessage', async (message: string) => {
      errors.push(message);
      return undefined;
    });
  });

  afterEach(() => {
    while (restores.length) {
      restores.pop()!();
    }
    assert.deepStrictEqual(errors, [], 'commands reported errors');
  });

  after(async () => {
    // Best-effort cleanup in case a test failed half way
    const ignore = () => undefined;
    await api?.cli
      .run([
        'delete',
        '--force',
        ...generatedNames,
        ...devContainers,
        names.files,
        `${names.files}-Fs`,
        `${names.files}-fs2`,
        names.ports,
        names.ssh,
        names.sshBare,
        names.container,
        `${names.container}-run`,
        `${names.container}-rm`,
        `${names.container}-keep`,
        `${names.container}-exits`,
        `${names.project}-web`,
        `${names.project}-worker`,
        names.edit,
        names.commitContainer,
        names.volumeApp,
      ])
      .catch(ignore);
    // One by one: `volume delete` of several deletes none of them when one does not exist, as after a run of only
    // some of the tests (E2E_GREP)
    for (const volume of [
      names.editVolume,
      names.volumeFs,
      names.volumeRestore,
    ]) {
      await api?.cli.run(['volume', 'delete', volume]).catch(ignore);
    }
    const snapshots = (await api?.cli.listImages().catch(() => [])) ?? [];
    for (const image of snapshots.filter(i =>
      i.reference.includes(`${names.edit}-snapshot`),
    )) {
      await api.cli.run(['image', 'delete', image.reference]).catch(ignore);
    }
    await api?.cli.run(['volume', 'delete', names.volume]).catch(ignore);
    await api?.cli.run(['network', 'delete', names.network]).catch(ignore);
    await api?.cli
      .run(['image', 'delete', names.tag, names.build, names.committedImage])
      .catch(ignore);
    await api?.cli.run(['image', 'delete', names.pushed]).catch(ignore);
    await api?.cli.run(['image', 'delete', names.loaded]).catch(ignore);
    await api?.cli.run(['delete', '--force', names.registry]).catch(ignore);
    await api?.cli.run(['machine', 'delete', names.machine]).catch(ignore);
    await api?.cli
      .run([
        'delete',
        '--force',
        names.ipgrab,
        `${names.cluster}-control-plane`,
        `${names.cluster}-worker-1`,
        `${names.cluster}-worker-2`,
        ...Object.values(names.singleClusters).map(
          cluster => `${cluster}-control-plane`,
        ),
      ])
      .catch(ignore);
  });

  it('registers every command declared in package.json', async () => {
    const pkg = JSON.parse(
      fs.readFileSync(path.resolve(__dirname, '../../../package.json'), 'utf8'),
    );
    const declared: string[] = pkg.contributes.commands.map(
      (c: {command: string}) => c.command,
    );
    const registered = new Set(await vscode.commands.getCommands(true));
    // The dev container window commands only exist in a remote window (src/commands/remoteWindow.ts)
    const remoteOnly = (c: string) => c.startsWith('appleContainer.remote.');
    assert.deepStrictEqual(
      declared.filter(c => !remoteOnly(c) && !registered.has(c)),
      [],
    );
    assert.deepStrictEqual(
      declared.filter(c => remoteOnly(c) && registered.has(c)),
      [],
    );
  });

  it('lists the built-in network and existing images', async () => {
    const networks = await children(api.views.networks);
    const builtin = networks.find(n => n.resource.id === 'default');
    assert.ok(builtin, 'default network missing');
    assert.strictEqual(builtin.contextValue, 'network.builtin');

    const images = await children(api.views.images);
    assert.ok(images.some(n => n.resource.reference === IMAGE));
  });

  it('opens the run form for an image', async () => {
    const image = (await children(api.views.images)).find(
      n => n.resource.reference === IMAGE,
    )!;
    await vscode.commands.executeCommand('appleContainer.image.run', image);
    await waitFor(
      'run tab',
      async () =>
        webviewTabOpen('appleContainer.run', 'Run: ubuntu:latest')
          ? true
          : undefined,
      10_000,
    );
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  it('runs a container with every form setting', async () => {
    const image = (await children(api.views.images)).find(
      n => n.resource.reference === IMAGE,
    )!;
    await vscode.commands.executeCommand('appleContainer.image.run', image, {
      name: `${names.container}-run`,
      command: 'exec sleep 3600',
      settings: {
        ports: [
          {
            hostAddress: '0.0.0.0',
            hostPort: 18099,
            containerPort: 80,
            proto: 'tcp',
          },
        ],
        env: ['E2E_A=1', 'E2E_B=two words'],
        cpus: '2',
        memory: '640M',
        shmSize: '96M',
        user: 'nobody',
        workdir: '/tmp',
      },
    });
    const id = `${names.container}-run`;
    const created = (await api.cli.listContainers()).find(c => c.id === id);
    assert.ok(created, 'container was not created');
    assert.strictEqual(created.state, 'running');
    assert.deepStrictEqual(created.ports, ['18099->80/tcp']);
    assert.strictEqual(created.cpus, 2);
    assert.strictEqual(created.memoryBytes, 640 * 1024 * 1024);
    assert.strictEqual(created.user, 'nobody');
    assert.strictEqual(created.workdir, '/tmp');
    const exec = (script: string) =>
      api.cli.run(['exec', id, 'sh', '-c', script]).then(o => o.trim());
    assert.strictEqual(await exec('echo "$E2E_A|$E2E_B"'), '1|two words');
    assert.strictEqual(await exec('id -un; pwd'), 'nobody\n/tmp');
    assert.match(await exec('df -h /dev/shm | tail -1'), /\b96M\b/);
    await api.cli.run(['delete', '--force', id]);
  });

  it('runs a container that deletes itself when it stops, with an explicit init image', async () => {
    const image = (await children(api.views.images)).find(
      n => n.resource.reference === IMAGE,
    )!;
    const id = `${names.container}-rm`;
    // The system's own vminit image, from `container system property list`
    const vminit = /image = "([^"]+vminit[^"]*)"/.exec(
      await api.cli.run(['system', 'property', 'list']),
    )?.[1];
    assert.ok(vminit, 'no vminit image in the system properties');
    await vscode.commands.executeCommand('appleContainer.image.run', image, {
      name: id,
      command: 'exec sleep 3600',
      run: {autoRemove: true, initImage: vminit},
    });
    assert.ok((await api.cli.listContainers()).some(c => c.id === id));
    await api.cli.run(['stop', id]);
    await waitFor('the --rm container to be deleted', async () =>
      (await api.cli.listContainers()).some(c => c.id === id)
        ? undefined
        : true,
    );
  });

  it('opens the run form, not a container, when Run comes from the Images view', async () => {
    const image = (await children(api.views.images)).find(
      n => n.resource.reference === IMAGE,
    )!;
    const before = (await api.cli.listContainers()).length;
    // A tree view passes the clicked node and the selection
    await vscode.commands.executeCommand('appleContainer.image.run', image, [
      image,
    ]);
    await waitFor('run form', async () =>
      webviewTabOpen('appleContainer.run', 'Run: ubuntu:latest')
        ? true
        : undefined,
    );
    assert.strictEqual((await api.cli.listContainers()).length, before);
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  });

  it('gives the space of deleted files back with Reclaim Disk Space', async function () {
    this.timeout(5 * 60_000);
    const id = `${names.container}-clean`;
    generatedNames.push(id);
    await api.cli.run(
      ['run', '--detach', '--name', id, IMAGE, 'sleep', '600'],
      {
        timeoutMs: 120_000,
      },
    );
    await api.cli.run(
      [
        'exec',
        id,
        'sh',
        '-c',
        'dd if=/dev/urandom of=/big bs=1M count=512 status=none && sync && rm /big && sync',
      ],
      {timeoutMs: 120_000},
    );
    const node = await waitFor('running container', async () =>
      (await children(api.views.containers)).find(
        n => n.resource.id === id && n.contextValue === 'container.running',
      ),
    );
    const usage = async () => (await api.cli.systemDf()).containers.sizeBytes;
    const before = await usage();
    const messages: string[] = [];
    stub('showInformationMessage', async (message: string) => {
      messages.push(message);
      return undefined;
    });
    await vscode.commands.executeCommand(
      'appleContainer.container.reclaimSpace',
      node,
      [node],
    );
    // About 512 MiB came back; allow for what the container wrote meanwhile
    assert.ok(
      before - (await usage()) > 400 * 1024 ** 2,
      `reclaimed only ${before - (await usage())} bytes`,
    );
    assert.match(
      messages.join('\n'),
      new RegExp(`Reclaimed about .+ from ${id}`),
    );
    await api.cli.run(['delete', '--force', id]);
  });

  it('runs a custom script in a container with a generated name', async () => {
    const image = (await children(api.views.images)).find(
      n => n.resource.reference === IMAGE,
    )!;
    const before = new Set((await api.cli.listContainers()).map(c => c.id));
    // Empty name: the extension generates a Docker-style one instead of the CLI's UUID
    await vscode.commands.executeCommand('appleContainer.image.run', image, {
      command: 'echo scripted > /tmp/out && exec sleep 3600',
    });
    const created = (await api.cli.listContainers()).filter(
      c => !before.has(c.id),
    );
    assert.strictEqual(created.length, 1, 'expected one new container');
    const [container] = created;
    generatedNames.push(container.id);
    assert.match(container.id, /^[a-z]+_[a-z]+\d*$/);
    assert.strictEqual(
      container.state,
      'running',
      'the script keeps the container running',
    );
    assert.strictEqual(
      (await api.cli.run(['exec', container.id, 'cat', '/tmp/out'])).trim(),
      'scripted',
    );
    await api.cli.run(['delete', '--force', container.id]);
  });

  it('uploads and downloads files and folders', async () => {
    const workspace = vscode.workspace.workspaceFolders![0].uri.fsPath;
    const local = fs.mkdtempSync(path.join(workspace, 'files-'));
    fs.writeFileSync(path.join(local, 'note.txt'), 'hello');
    fs.mkdirSync(path.join(local, 'dir', 'sub'), {recursive: true});
    fs.writeFileSync(path.join(local, 'dir', 'sub', 'deep.txt'), 'deep');
    await api.cli.run(
      [
        'run',
        '--detach',
        '--name',
        names.files,
        '--workdir',
        '/srv',
        IMAGE,
        'sleep',
        '3600',
      ],
      {timeoutMs: 120_000},
    );
    const node = await waitFor('files container', async () =>
      (await children(api.views.containers)).find(
        n =>
          n.resource.id === names.files &&
          n.contextValue === 'container.running',
      ),
    );
    assert.strictEqual(node.resource.workdir, '/srv');

    // Upload a file and a folder into a directory that does not exist yet
    await vscode.commands.executeCommand(
      'appleContainer.container.upload',
      node,
      {
        sources: [
          vscode.Uri.file(path.join(local, 'note.txt')),
          vscode.Uri.file(path.join(local, 'dir')),
        ],
        destination: '/srv/in',
      },
    );
    const exec = (...args: string[]) =>
      api.cli.run(['exec', names.files, ...args]).then(o => o.trim());
    assert.strictEqual(await exec('cat', '/srv/in/note.txt'), 'hello');
    assert.strictEqual(await exec('cat', '/srv/in/dir/sub/deep.txt'), 'deep');

    // Download the folder twice: the second copy must not overwrite the first
    const out = vscode.Uri.file(fs.mkdtempSync(path.join(workspace, 'out-')));
    await vscode.commands.executeCommand(
      'appleContainer.container.download',
      node,
      {source: '/srv/in/dir', targetDirectory: out},
    );
    await vscode.commands.executeCommand(
      'appleContainer.container.download',
      node,
      {source: '/srv/in/dir', targetDirectory: out},
    );
    assert.strictEqual(
      fs.readFileSync(path.join(out.fsPath, 'dir', 'sub', 'deep.txt'), 'utf8'),
      'deep',
    );
    assert.strictEqual(
      fs.readFileSync(
        path.join(out.fsPath, 'dir (1)', 'sub', 'deep.txt'),
        'utf8',
      ),
      'deep',
    );

    // Browse the container: from the remembered /srv/in go up twice to /, into etc, pick the hostname file
    const browsed = scriptQuickPick('..', '..', 'etc', 'hostname');
    await vscode.commands.executeCommand(
      'appleContainer.container.download',
      node,
      {targetDirectory: out},
    );
    await browsed;
    assert.strictEqual(
      fs.readFileSync(path.join(out.fsPath, 'hostname'), 'utf8').trim(),
      names.files,
    );

    await api.cli.run(['delete', '--force', names.files]);
    fs.rmSync(local, {recursive: true, force: true});
    fs.rmSync(out.fsPath, {recursive: true, force: true});
  });

  it('browses and edits container files through the apple-container scheme', async () => {
    // Uppercase letters: VS Code lowercases a URI authority it parses from a string
    const id = `${names.files}-Fs`;
    const other = `${names.files}-fs2`;
    await api.cli.run(
      ['run', '--detach', '--name', id, IMAGE, 'sleep', '3600'],
      {
        timeoutMs: 120_000,
      },
    );
    const exec = (script: string) =>
      api.cli.run(['exec', id, 'sh', '-c', script]).then(o => o.trim());
    await exec(
      'mkdir -p "/srv/a dir" && printf old > /srv/conf && chmod 640 /srv/conf && ln -s "/srv/a dir" /srv/link',
    );
    const uri = (p: string) => vscode.Uri.parse(`apple-container://${id}${p}`);
    const wfs = vscode.workspace.fs;

    // Listing: links count as what they point to
    assert.deepStrictEqual(
      (await wfs.readDirectory(uri('/srv'))).sort(),
      [
        ['a dir', vscode.FileType.Directory],
        ['conf', vscode.FileType.File],
        ['link', vscode.FileType.Directory | vscode.FileType.SymbolicLink],
      ].sort(),
    );
    const stat = await wfs.stat(uri('/srv/conf'));
    assert.strictEqual(stat.type, vscode.FileType.File);
    assert.strictEqual(stat.size, 3);

    // Overwriting keeps the owner and mode; binary content survives the round trip
    await wfs.writeFile(uri('/srv/conf'), Buffer.from('new'));
    assert.strictEqual(
      await exec('cat /srv/conf; stat -c " %a" /srv/conf'),
      'new 640',
    );
    const binary = Buffer.from(
      Array.from({length: 70_000}, (_, i) => (i * 7) % 256),
    );
    await wfs.writeFile(uri('/srv/a dir/data.bin'), binary);
    assert.deepStrictEqual(
      Buffer.from(await wfs.readFile(uri('/srv/link/data.bin'))),
      binary,
    );

    // Create, rename and delete
    await wfs.createDirectory(uri('/srv/made'));
    await wfs.rename(uri('/srv/a dir/data.bin'), uri('/srv/made/moved.bin'));
    assert.strictEqual(await exec('ls /srv/made'), 'moved.bin');
    await assert.rejects(
      Promise.resolve(wfs.rename(uri('/srv/conf'), uri('/srv/made/moved.bin'))),
      (e: vscode.FileSystemError) => e.code === 'FileExists',
    );
    await wfs.delete(uri('/srv/made'), {recursive: true});
    await assert.rejects(
      Promise.resolve(wfs.stat(uri('/srv/made'))),
      (e: vscode.FileSystemError) => e.code === 'FileNotFound',
    );

    // The Files section of the container in the view, and editing a file through an editor
    api.views.containers.clearFilesCache();
    const node = await waitFor('fs container', async () =>
      (await children(api.views.containers)).find(
        n => n.resource.id === id && n.contextValue === 'container.running',
      ),
    );
    const sections = await api.views.containers.getChildren(node);
    const filesNode = sections.find(
      n => n.contextValue === 'containerFile.directory',
    );
    assert.ok(filesNode, 'no Files section');
    const srv = (await api.views.containers.getChildren(filesNode)).find(
      n => n.label === 'srv',
    );
    assert.ok(srv, 'no srv in Files');
    const entries = await api.views.containers.getChildren(srv);
    assert.deepStrictEqual(
      entries.map(n => [n.label, n.contextValue]),
      [
        ['a dir', 'containerFile.directory'],
        ['link', 'containerFile.directory'],
        ['conf', 'containerFile.file'],
      ],
    );
    const conf = entries[2];
    assert.strictEqual(conf.command?.command, 'vscode.open');
    const doc = await vscode.workspace.openTextDocument(
      conf.command!.arguments![0] as vscode.Uri,
    );
    assert.strictEqual(doc.getText(), 'new');
    const edit = new vscode.WorkspaceEdit();
    edit.insert(doc.uri, new vscode.Position(0, 3), ' edited');
    await vscode.workspace.applyEdit(edit);
    assert.ok(await doc.save(), 'save failed');
    assert.strictEqual(await exec('cat /srv/conf'), 'new edited');
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');

    // The lowercased authority of a restored URI still finds the container
    assert.ok(
      (
        await wfs.readDirectory(
          vscode.Uri.parse(`apple-container://${id.toLowerCase()}/srv`),
        )
      ).some(([name]) => name === 'conf'),
    );

    // Moving to another container copies, then deletes the source
    await api.cli.run(
      ['run', '--detach', '--name', other, IMAGE, 'sleep', '3600'],
      {timeoutMs: 120_000},
    );
    const otherUri = (p: string) =>
      vscode.Uri.parse(`apple-container://${other}${p}`);
    await wfs.rename(uri('/srv/a dir'), otherUri('/tmp/moved dir'));
    await wfs.rename(uri('/srv/conf'), otherUri('/tmp/moved dir/conf'));
    assert.strictEqual(
      await api.cli
        .run(['exec', other, 'cat', '/tmp/moved dir/conf'])
        .then(o => o.trim()),
      'new edited',
    );
    assert.strictEqual(await exec('ls /srv'), 'link');
    await api.cli.run(['delete', '--force', other]);

    // A deleted container has no files to read (a path not read before, so no cached stat answers)
    await api.cli.run(['delete', '--force', id]);
    await assert.rejects(
      Promise.resolve(wfs.stat(uri('/etc/hostname'))),
      (e: vscode.FileSystemError) => e.code === 'Unavailable',
    );
  });

  it('commits a container to an image and exports its filesystem', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-commit-export-'));
    try {
      await api.cli.run(
        [
          'run',
          '--detach',
          '--name',
          names.commitContainer,
          IMAGE,
          'sh',
          '-c',
          'printf committed-ok > /e2e-committed.txt && exec sleep 3600',
        ],
        {timeoutMs: 120_000},
      );
      const node = await waitFor('commit container', async () =>
        (await children(api.views.containers)).find(
          n =>
            n.resource.id === names.commitContainer &&
            n.contextValue === 'container.running',
        ),
      );
      await waitFor('marker file', async () => {
        const out = await api.cli
          .run(['exec', names.commitContainer, 'cat', '/e2e-committed.txt'])
          .catch(() => '');
        return out.trim() === 'committed-ok' ? true : undefined;
      });

      await vscode.commands.executeCommand(
        'appleContainer.container.commit',
        node,
        names.committedImage,
      );
      const committed = await waitFor('committed image', async () =>
        (await children(api.views.images)).find(
          n => n.resource.displayName === names.committedImage,
        ),
      );
      const check = await api.cli.run([
        'run',
        '--rm',
        '--entrypoint',
        'cat',
        committed.resource.reference,
        '/e2e-committed.txt',
      ]);
      assert.strictEqual(check.trim(), 'committed-ok');

      await api.cli.run(['stop', names.commitContainer]);
      const archive = path.join(tmp, 'exported.tar');
      await vscode.commands.executeCommand(
        'appleContainer.container.export',
        node,
        vscode.Uri.file(archive),
      );
      const {stdout} = await promisify(execFile)('tar', ['-tf', archive]);
      assert.ok(
        stdout
          .split('\n')
          .some(line => line.replace(/^\.\//, '') === 'e2e-committed.txt'),
      );
    } finally {
      await api.cli
        .run(['delete', '--force', names.commitContainer])
        .catch(() => undefined);
      await api.cli
        .run(['image', 'delete', names.committedImage])
        .catch(() => undefined);
      fs.rmSync(tmp, {recursive: true, force: true});
    }
  });

  it('browses, edits, uploads, downloads, backs up and restores volumes', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-volfs-'));
    try {
      await api.cli.run(['volume', 'create', names.volumeFs]);
      await api.cli.run(['volume', 'create', names.volumeRestore]);
      api.views.volumes.refresh();

      const wfs = vscode.workspace.fs;
      const uri = (vol: string, p: string) =>
        vscode.Uri.parse(`apple-container-volume://${vol}${p}`);

      // Unmounted volume: goes through a short-lived helper container hidden from the Containers view
      await wfs.writeFile(
        uri(names.volumeFs, '/note.txt'),
        Buffer.from('unmounted'),
      );
      assert.strictEqual(
        Buffer.from(
          await wfs.readFile(
            vscode.Uri.parse(
              `apple-container-volume://${names.volumeFs.toLowerCase()}/note.txt`,
            ),
          ),
        ).toString(),
        'unmounted',
      );
      const visibleContainers = await children(api.views.containers);
      assert.ok(
        !visibleContainers.some(n => n.resource.id.startsWith('act-vol-')),
        'volume helper container should not appear in the Containers view',
      );

      // Upload into the unmounted volume, expand it in the Volumes view, edit via editor, and download
      const uploadedSrc = path.join(tmp, 'up.txt');
      fs.writeFileSync(uploadedSrc, 'from-mac');
      const volNode = await waitFor('volume node', async () =>
        (await children(api.views.volumes)).find(
          n => n.resource.name === names.volumeFs,
        ),
      );
      await vscode.commands.executeCommand(
        'appleContainer.volume.upload',
        volNode,
        {sources: [vscode.Uri.file(uploadedSrc)], destination: '/uploads'},
      );
      api.views.volumes.clearFilesCache();
      const rootEntries = await api.views.volumes.getChildren(volNode);
      const noteItem = rootEntries.find(e => e.label === 'note.txt');
      const uploadsDir = rootEntries.find(e => e.label === 'uploads');
      assert.ok(noteItem, 'note.txt missing in expanded volume');
      assert.ok(uploadsDir, 'uploads folder missing in expanded volume');

      const doc = await vscode.workspace.openTextDocument(
        noteItem.command!.arguments![0] as vscode.Uri,
      );
      assert.strictEqual(doc.getText(), 'unmounted');
      const edit = new vscode.WorkspaceEdit();
      edit.insert(
        doc.uri,
        new vscode.Position(0, doc.getText().length),
        '+saved',
      );
      await vscode.workspace.applyEdit(edit);
      assert.ok(await doc.save());
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');

      const uploadChildren = await api.views.volumes.getChildren(uploadsDir);
      const upItem = uploadChildren.find(e => e.label === 'up.txt');
      assert.ok(upItem, 'up.txt missing in uploads folder');
      const downloadOut = path.join(tmp, 'dl');
      fs.mkdirSync(downloadOut);
      await vscode.commands.executeCommand(
        'appleContainer.volumeFile.download',
        upItem,
        {targetDirectory: vscode.Uri.file(downloadOut)},
      );
      assert.strictEqual(
        fs.readFileSync(path.join(downloadOut, 'up.txt'), 'utf8'),
        'from-mac',
      );

      // Starting a container that mounts the volume releases the helper automatically without attachment conflict
      const imageNode = (await children(api.views.images)).find(
        n => n.resource.reference === IMAGE,
      )!;
      await vscode.commands.executeCommand(
        'appleContainer.image.run',
        imageNode,
        {
          name: names.volumeApp,
          command: 'sleep 3600',
          settings: {
            mounts: [
              {
                kind: 'volume',
                source: names.volumeFs,
                destination: '/data',
                readOnly: false,
              },
            ],
          },
        },
      );
      await waitFor('volumeApp running', async () =>
        (await children(api.views.containers)).find(
          n =>
            n.resource.id === names.volumeApp &&
            n.contextValue === 'container.running',
        ),
      );

      // Mounted volume: edits go directly through the running container
      await wfs.writeFile(
        uri(names.volumeFs, '/live.txt'),
        Buffer.from('in-running'),
      );
      assert.strictEqual(
        (
          await api.cli.run(['exec', names.volumeApp, 'cat', '/data/live.txt'])
        ).trim(),
        'in-running',
      );

      // Export compressed backup and restore into a second volume (merge, then replace)
      const archive = path.join(tmp, 'vol-backup.tar.gz');
      await vscode.commands.executeCommand(
        'appleContainer.volume.export',
        volNode,
        vscode.Uri.file(archive),
      );
      assert.ok(fs.existsSync(archive));

      const restoreNode = await waitFor('restore volume node', async () =>
        (await children(api.views.volumes)).find(
          n => n.resource.name === names.volumeRestore,
        ),
      );
      await wfs.writeFile(
        uri(names.volumeRestore, '/extra.txt'),
        Buffer.from('keep-on-merge'),
      );
      await vscode.commands.executeCommand(
        'appleContainer.volume.import',
        restoreNode,
        {file: vscode.Uri.file(archive), replace: false},
      );
      assert.strictEqual(
        Buffer.from(
          await wfs.readFile(uri(names.volumeRestore, '/note.txt')),
        ).toString(),
        'unmounted+saved',
      );
      assert.strictEqual(
        Buffer.from(
          await wfs.readFile(uri(names.volumeRestore, '/extra.txt')),
        ).toString(),
        'keep-on-merge',
      );

      await vscode.commands.executeCommand(
        'appleContainer.volume.import',
        restoreNode,
        {file: vscode.Uri.file(archive), replace: true},
      );
      assert.strictEqual(
        Buffer.from(
          await wfs.readFile(uri(names.volumeRestore, '/live.txt')),
        ).toString(),
        'in-running',
      );
      await assert.rejects(
        Promise.resolve(wfs.stat(uri(names.volumeRestore, '/extra.txt'))),
        (e: vscode.FileSystemError) => e.code === 'FileNotFound',
      );
    } finally {
      await api.cli
        .run(['delete', '--force', names.volumeApp])
        .catch(() => undefined);
      // Release any helper for volumeRestore before deleting the volumes
      await Promise.resolve(
        vscode.commands.executeCommand('appleContainer.refresh'),
      ).catch(() => undefined);
      confirmAll();
      for (const volName of [names.volumeFs, names.volumeRestore]) {
        const node = (await children(api.views.volumes)).find(
          n => n.resource.name === volName,
        );
        if (node) {
          await vscode.commands.executeCommand(
            'appleContainer.volume.delete',
            node,
          );
        } else {
          await api.cli
            .run(['volume', 'delete', volName])
            .catch(() => undefined);
        }
      }
      fs.rmSync(tmp, {recursive: true, force: true});
    }
  });

  it('filters the Containers view, starts a container with the workspace and reports one that stops on its own', async function () {
    this.timeout(4 * 60_000);
    const keep = `${names.container}-keep`;
    const exits = `${names.container}-exits`;
    await api.cli.run(
      ['run', '--detach', '--name', keep, IMAGE, 'sleep', '3600'],
      {timeoutMs: 120_000},
    );
    const find = async (id: string) =>
      (await children(api.views.containers)).find(n => n.resource.id === id);
    const shown = async () =>
      (await api.views.containers.getChildren()).map(n => String(n.label));
    await waitFor('container to run', async () =>
      (await find(keep))?.contextValue === 'container.running'
        ? true
        : undefined,
    );

    // Filter: every word must match, here the name and the state
    answerInputs(`${keep} RUNNING`);
    await vscode.commands.executeCommand('appleContainer.containers.filter');
    assert.deepStrictEqual(await shown(), [keep]);
    assert.strictEqual(api.views.containers.filter, `${keep} RUNNING`);
    answerInputs('no-such-container-anywhere');
    await vscode.commands.executeCommand('appleContainer.containers.filter');
    assert.deepStrictEqual(await shown(), ['Nothing matches the filter.']);
    await vscode.commands.executeCommand(
      'appleContainer.containers.clearFilter',
    );
    assert.ok(await find(keep));

    // Running only hides it once it is stopped
    await vscode.commands.executeCommand(
      'appleContainer.container.stop',
      await find(keep),
    );
    assert.strictEqual((await find(keep))?.contextValue, 'container.stopped');
    await vscode.commands.executeCommand(
      'appleContainer.containers.showRunningOnly',
    );
    assert.ok(!(await shown()).includes(keep));
    await vscode.commands.executeCommand('appleContainer.containers.showAll');

    // Start with the workspace: marked in the view, and started by what opening the workspace runs
    await vscode.commands.executeCommand(
      'appleContainer.container.autoStart.enable',
      await find(keep),
    );
    let node = await find(keep);
    assert.strictEqual(node?.contextValue, 'container.stopped.auto');
    assert.match(String(node?.description), /starts with the workspace/);
    assert.deepStrictEqual(api.autoStart.ids(), [keep]);
    await api.autoStart.run();
    node = await find(keep);
    assert.strictEqual(node?.contextValue, 'container.running.auto');
    await vscode.commands.executeCommand(
      'appleContainer.container.autoStart.disable',
      node,
    );
    assert.strictEqual((await find(keep))?.contextValue, 'container.running');
    assert.deepStrictEqual(api.autoStart.ids(), []);

    // A container that ends on its own is reported; one stopped through the extension is not
    const settings = vscode.workspace.getConfiguration('appleContainer');
    await settings.update(
      'notifyOnExit',
      true,
      vscode.ConfigurationTarget.Global,
    );
    try {
      const warnings: string[] = [];
      stub('showWarningMessage', async (message: string) => {
        warnings.push(message);
        return undefined;
      });
      await api.cli.run(
        ['run', '--detach', '--name', exits, IMAGE, 'sleep', '15'],
        {timeoutMs: 120_000},
      );
      await waitFor(
        'the notification of the stopped container',
        async () =>
          warnings.includes(`Container ${exits} stopped.`) ? true : undefined,
        90_000,
      );
      await vscode.commands.executeCommand(
        'appleContainer.container.stop',
        await find(keep),
      );
      // Two polls later nothing was said about it
      await new Promise(r => setTimeout(r, 12_000));
      assert.deepStrictEqual(
        warnings.filter(m => m.includes(keep)),
        [],
      );
    } finally {
      await settings.update(
        'notifyOnExit',
        false,
        vscode.ConfigurationTarget.Global,
      );
    }
    await api.cli.run(['delete', '--force', keep, exits]);

    // The walkthrough opens
    await vscode.commands.executeCommand('appleContainer.getStarted');
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  it('stops, starts, inspects and deletes a container', async () => {
    await api.cli.run(
      ['run', '--detach', '--name', names.container, IMAGE, 'sleep', '3600'],
      {timeoutMs: 120_000},
    );
    const findContainer = async () =>
      (await children(api.views.containers)).find(
        n => n.resource.id === names.container,
      );
    let node = await waitFor('container to run', async () => {
      const n = await findContainer();
      return n?.contextValue === 'container.running' ? n : undefined;
    });
    assert.ok(
      node.resource.ipv4,
      'running container should have an IP address',
    );

    await vscode.commands.executeCommand('appleContainer.container.stop', node);
    node = await waitFor('container to stop', async () => {
      const n = await findContainer();
      return n?.contextValue === 'container.stopped' ? n : undefined;
    });

    await vscode.commands.executeCommand(
      'appleContainer.container.start',
      node,
    );
    node = await waitFor('container to start again', async () => {
      const n = await findContainer();
      return n?.contextValue === 'container.running' ? n : undefined;
    });

    // Inspect opens a read-only JSON document
    await vscode.commands.executeCommand(
      'appleContainer.container.inspect',
      node,
    );
    const doc = vscode.window.activeTextEditor?.document;
    assert.ok(doc, 'inspect did not open a document');
    // Not apple-container, the container file system's scheme
    assert.strictEqual(doc.uri.scheme, 'apple-container-doc');
    assert.strictEqual(doc.languageId, 'json');
    assert.strictEqual(
      JSON.parse(doc.getText())[0].configuration.id,
      names.container,
    );
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');

    await vscode.commands.executeCommand(
      'appleContainer.container.copyId',
      node,
    );
    assert.strictEqual(await vscode.env.clipboard.readText(), names.container);

    const prompts = confirmAll();
    await vscode.commands.executeCommand(
      'appleContainer.container.delete',
      node,
    );
    assert.strictEqual(prompts.length, 1, 'delete must ask for confirmation');
    await waitFor('container to be deleted', async () =>
      (await findContainer()) ? undefined : true,
    );
  });

  it('groups compose containers and shows Volumes only when present', async () => {
    const label = (service: string) => [
      '--label',
      `com.docker.compose.project=${names.project}`,
      '--label',
      `com.docker.compose.service=${service}`,
    ];
    await api.cli.run(['volume', 'create', names.editVolume]);
    await api.cli.run(
      [
        'run',
        '--detach',
        '--name',
        `${names.project}-web`,
        ...label('web'),
        '--publish',
        '18097:80',
        '--volume',
        `${names.editVolume}:/data`,
        IMAGE,
        'sleep',
        '3600',
      ],
      {timeoutMs: 120_000},
    );
    await api.cli.run(
      [
        'run',
        '--detach',
        '--name',
        `${names.project}-worker`,
        ...label('worker'),
        IMAGE,
        'sleep',
        '3600',
      ],
      {timeoutMs: 120_000},
    );

    const roots = await api.views.containers.getChildren();
    const group = roots.find(n => n.id === `compose:${names.project}`);
    assert.ok(group, 'compose group missing');
    assert.strictEqual(group.contextValue, 'composeProject');
    assert.ok(
      !roots.some(n => n.id === `container:${names.project}-web`),
      'compose container also listed at the top level',
    );

    const members = await api.views.containers.getChildren(group);
    assert.deepStrictEqual(
      members.map(n => n.label),
      [`${names.project}-web`, `${names.project}-worker`],
    );
    assert.strictEqual(members[0].contextValue, 'container.running.compose');

    const [web, worker] = members;
    assert.deepStrictEqual(await childLabels(api.views.containers, web), [
      'Volumes',
      'Ports',
      'Files',
    ]);
    // A running container always has Ports, for the ports it listens on without publishing them, and Files
    assert.strictEqual(
      worker.collapsibleState,
      vscode.TreeItemCollapsibleState.Collapsed,
    );
    assert.deepStrictEqual(await childLabels(api.views.containers, worker), [
      'Ports',
      'Files',
    ]);
    const [workerPorts] = await api.views.containers.getChildren(worker);
    // Nothing published or listening: a note instead of an empty section
    assert.deepStrictEqual(
      await childLabels(api.views.containers, workerPorts),
      ['No published or listening ports'],
    );

    const [volumes, ports] = await api.views.containers.getChildren(web);
    const [mount] = await api.views.containers.getChildren(volumes);
    assert.strictEqual(mount.label, '/data');
    assert.strictEqual(mount.contextValue, 'mount.volume');
    const [port] = await api.views.containers.getChildren(ports);
    assert.strictEqual(port.label, '18097->80/tcp');
    await vscode.commands.executeCommand('appleContainer.port.copyUrl', port);
    assert.strictEqual(
      await vscode.env.clipboard.readText(),
      'http://localhost:18097',
    );

    // Group actions
    await vscode.commands.executeCommand('appleContainer.compose.stop', group);
    let refreshed = (await api.views.containers.getChildren()).find(
      n => n.id === `compose:${names.project}`,
    )!;
    assert.ok(
      String(refreshed.description).startsWith('0/2'),
      `unexpected ${refreshed.description}`,
    );
    await vscode.commands.executeCommand(
      'appleContainer.compose.start',
      refreshed,
    );
    refreshed = (await api.views.containers.getChildren()).find(
      n => n.id === `compose:${names.project}`,
    )!;
    assert.ok(
      String(refreshed.description).startsWith('2/2'),
      `unexpected ${refreshed.description}`,
    );

    const prompts = confirmAll();
    await vscode.commands.executeCommand(
      'appleContainer.compose.delete',
      refreshed,
    );
    assert.strictEqual(prompts.length, 1);
    assert.ok(
      !(await api.views.containers.getChildren()).some(
        n => n.id === `compose:${names.project}`,
      ),
    );
  });

  it('lists ports a container listens on without publishing them, reached through its IP', async () => {
    // One port on every interface and one on loopback only, none published. The servers use BusyBox nc, which
    // Ubuntu (IMAGE) does not have, so this container runs Alpine.
    const http = (port: number, address = '') =>
      `while true; do printf 'HTTP/1.0 200 OK\\r\\n\\r\\nport-${port}\\r\\n' | nc -l ${address}-p ${port}; done`;
    await api.cli.run(
      [
        'run',
        '--detach',
        '--name',
        names.ports,
        'docker.io/library/alpine:latest',
        'sh',
        '-c',
        `${http(18098)} & ${http(18099, '-s 127.0.0.1 ')} & wait`,
      ],
      {timeoutMs: 5 * 60_000},
    );
    const node = await waitFor('ports container', async () =>
      (await children(api.views.containers)).find(
        n => n.resource.id === names.ports && n.resource.ipv4,
      ),
    );
    const [ports] = await api.views.containers.getChildren(node);
    assert.strictEqual(ports.label, 'Ports');
    const listening = await waitFor('listening ports', async () => {
      const items = await api.views.containers.getChildren(ports);
      return items.length === 2 ? items : undefined;
    });
    const ip = node.resource.ipv4!;
    const [open, loopback] = listening;
    assert.strictEqual(open.label, '18098/tcp');
    assert.strictEqual(open.contextValue, 'port.tcp');
    await vscode.commands.executeCommand('appleContainer.port.copyUrl', open);
    const url = await vscode.env.clipboard.readText();
    assert.strictEqual(url, `http://${ip}:18098`);
    const response = await fetch(url);
    assert.strictEqual((await response.text()).trim(), 'port-18098');

    // Not reachable from the Mac, so it cannot be opened or copied
    assert.strictEqual(loopback.label, '18099/tcp');
    assert.strictEqual(loopback.contextValue, 'port.loopback');
    await api.cli.run(['delete', '--force', names.ports]);
  });

  it('runs compose up and down for a workspace compose file', async function () {
    if (
      !fs.existsSync('/opt/homebrew/bin/container-compose') &&
      !fs.existsSync('/usr/local/bin/container-compose')
    ) {
      this.skip();
    }
    const file = vscode.Uri.joinPath(
      vscode.workspace.workspaceFolders![0].uri,
      'compose.yml',
    );
    const project = composeProjectName(
      new TextDecoder().decode(await vscode.workspace.fs.readFile(file)),
      file.path,
    );
    const doc = await vscode.workspace.openTextDocument(file);
    const edit = new vscode.WorkspaceEdit();
    edit.insert(file, doc.lineAt(doc.lineCount - 1).range.end, '\n# edited');
    await vscode.workspace.applyEdit(edit);
    assert.ok(doc.isDirty);
    await vscode.commands.executeCommand('appleContainer.compose.up', file);
    const group = await waitFor('compose project to appear', async () =>
      (await api.views.containers.getChildren()).find(
        n => n.id === `compose:${project}`,
      ),
    );
    assert.deepStrictEqual(
      (await api.views.containers.getChildren(group)).map(n => n.contextValue),
      ['container.running.compose'],
    );
    // Unsaved edits were saved first, since container-compose reads the file from disk
    assert.ok(!doc.isDirty);
    assert.match(fs.readFileSync(file.fsPath, 'utf8'), /# edited$/);

    confirmAll();
    await vscode.commands.executeCommand('appleContainer.compose.down', group);
    // container-compose 1.2.0 `down` stops the containers but does not remove them
    const stopped = await waitFor('compose containers to stop', async () => {
      const g = (await api.views.containers.getChildren()).find(
        n => n.id === `compose:${project}`,
      );
      return g && String(g.description).startsWith('0/') ? g : undefined;
    });
    await vscode.commands.executeCommand(
      'appleContainer.compose.delete',
      stopped,
    );
    assert.ok(
      !(await api.views.containers.getChildren()).some(
        n => n.id === `compose:${project}`,
      ),
    );
  });

  it('opens the stats chart and the edit form as webviews', async () => {
    await api.cli.run(
      [
        'run',
        '--detach',
        '--name',
        names.edit,
        '--publish',
        '18098:80',
        // Not in the form: recreating must keep it (it used to be dropped)
        '--masked-path',
        '/etc/hostname',
        IMAGE,
        'sleep',
        '3600',
      ],
      {timeoutMs: 120_000},
    );
    const node = await waitFor('edit container', async () =>
      (await children(api.views.containers)).find(
        n => n.resource.id === names.edit,
      ),
    );
    assert.strictEqual(node.contextValue, 'container.running');

    await vscode.commands.executeCommand(
      'appleContainer.container.stats',
      node,
    );
    await waitFor(
      'stats tab',
      async () =>
        webviewTabOpen('appleContainer.stats', `Stats: ${names.edit}`)
          ? true
          : undefined,
      10_000,
    );

    await vscode.commands.executeCommand('appleContainer.container.edit', node);
    await waitFor(
      'edit tab',
      async () =>
        webviewTabOpen('appleContainer.edit', `Edit: ${names.edit}`)
          ? true
          : undefined,
      10_000,
    );
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  it('recreates a container with new settings, keeping its filesystem changes', async () => {
    const inspect = async () =>
      (parseJson(await api.cli.inspect('container', [names.edit])) as any[])[0];
    await api.cli.run([
      'exec',
      names.edit,
      'sh',
      '-c',
      'echo kept > /marker.txt',
    ]);
    const before = await inspect();
    const current = settingsFromConfig(before.configuration, [], []);

    const editSocket = path.join(os.tmpdir(), `${names.edit}.sock`);
    const snapshot = await recreateContainer(
      api.cli,
      before,
      {
        ...current,
        ports: [
          {
            hostAddress: '127.0.0.1',
            hostPort: 18096,
            containerPort: 8080,
            proto: 'tcp',
          },
        ],
        mounts: [
          {
            kind: 'volume',
            source: names.editVolume,
            destination: '/data',
            readOnly: false,
          },
        ],
        env: [...current.env, 'E2E_MODE=edited'],
        cpus: '2',
        memory: '768M',
        workdir: '/tmp',
        useInit: true,
        capAdd: ['NET_ADMIN'],
        dns: ['1.1.1.1'],
        sockets: [`${editSocket}:/tmp/e2e.sock`],
      },
      true,
    );
    assert.ok(snapshot?.startsWith(`${names.edit}-snapshot:`));

    const after = await inspect();
    assert.strictEqual(after.status.state, 'running');
    assert.deepStrictEqual(
      after.configuration.publishedPorts.map(
        (p: any) => `${p.hostAddress}:${p.hostPort}->${p.containerPort}`,
      ),
      ['127.0.0.1:18096->8080'],
    );
    assert.deepStrictEqual(
      after.configuration.mounts.map((m: any) => [
        m.destination,
        m.type.volume?.name,
      ]),
      [['/data', names.editVolume]],
    );
    // Settings the form does not show survive the recreate
    assert.deepStrictEqual(
      after.configuration.maskedPaths,
      before.configuration.maskedPaths,
    );
    assert.ok(after.configuration.maskedPaths.includes('/etc/hostname'));
    // Command and arguments survive the recreate
    assert.strictEqual(after.configuration.initProcess.executable, 'sleep');
    assert.deepStrictEqual(after.configuration.initProcess.arguments, ['3600']);
    const marker = await api.cli.run([
      'exec',
      names.edit,
      'cat',
      '/marker.txt',
    ]);
    assert.strictEqual(marker.trim(), 'kept');
    // The other form fields took effect
    assert.ok(
      after.configuration.initProcess.environment.includes('E2E_MODE=edited'),
    );
    assert.strictEqual(after.configuration.resources.cpus, 2);
    // The advanced ones too, and the form reads them back
    const advanced = settingsFromConfig(after.configuration, [], []);
    assert.deepStrictEqual(
      [advanced.useInit, advanced.ssh, advanced.dns, advanced.sockets],
      [true, false, ['1.1.1.1'], [`${editSocket}:/tmp/e2e.sock`]],
    );
    assert.match(advanced.capAdd.join(), /NET_ADMIN$/);
    assert.match(
      await api.cli.run(['exec', names.edit, 'cat', '/etc/resolv.conf']),
      /nameserver 1\.1\.1\.1/,
    );
    assert.strictEqual(
      after.configuration.resources.memoryInBytes,
      768 * 1024 * 1024,
    );
    assert.strictEqual(
      (await api.cli.run(['exec', names.edit, 'pwd'])).trim(),
      '/tmp',
    );
  });

  it('restores the original container when recreating fails', async () => {
    const before = (
      parseJson(await api.cli.inspect('container', [names.edit])) as any[]
    )[0];
    await assert.rejects(
      recreateContainer(
        api.cli,
        before,
        {
          ...settingsFromConfig(before.configuration, [], []),
          mounts: [
            {
              kind: 'bind',
              source: `/nonexistent/${suffix}`,
              destination: '/broken',
              readOnly: false,
            },
          ],
        },
        false,
      ),
      /restored/,
    );
    const after = (
      parseJson(await api.cli.inspect('container', [names.edit])) as any[]
    )[0];
    assert.strictEqual(after.status.state, 'running');
    assert.deepStrictEqual(
      after.configuration.publishedPorts,
      before.configuration.publishedPorts,
    );
    await api.cli.run(['delete', '--force', names.edit]);
  });

  it('opens a container over Remote-SSH and logs in as the detected user', async function () {
    const sshDir = process.env.APPLE_CONTAINER_SSH_DIR;
    const userSshConfig = process.env.E2E_USER_SSH_CONFIG;
    if (!sshDir || !userSshConfig) {
      this.skip();
    }
    this.timeout(10 * 60_000);
    const hostConfig = path.join(sshDir, 'config');
    const alias = `apple-container.${names.ssh}`;
    const ssh = async (command: string) =>
      (
        await promisify(execFile)(
          '/usr/bin/ssh',
          ['-F', userSshConfig, '-o', 'BatchMode=yes', alias, command],
          {timeout: 60_000},
        )
      ).stdout.trim();
    stubRemoteSshExtension();
    const opened = captureOpenFolder();
    const messages: string[] = [];
    stub('showErrorMessage', async (message: string) => {
      messages.push(message);
      return undefined;
    });
    stub('showWarningMessage', async (message: string) => {
      messages.push(message);
      return undefined;
    });

    // uid 1001 has no passwd entry yet (Ubuntu images own 1000 as ubuntu); the extension must map it to a name once the user exists
    await api.cli.run(
      [
        'run',
        '--detach',
        '--name',
        names.ssh,
        '--user',
        '1001',
        IMAGE,
        'sleep',
        '3600',
      ],
      {timeoutMs: 120_000},
    );
    const node = await waitFor('ssh container', async () =>
      (await children(api.views.containers)).find(
        n =>
          n.resource.id === names.ssh && n.contextValue === 'container.running',
      ),
    );
    assert.strictEqual(node.resource.user, '1001');

    await api.cli.run([
      'exec',
      '-u',
      '0',
      names.ssh,
      'useradd',
      '--create-home',
      '--uid',
      '1001',
      'dev',
    ]);
    const hasSshd = () =>
      api.cli.run(['exec', names.ssh, 'test', '-x', '/usr/sbin/sshd']).then(
        () => true,
        () => false,
      );
    assert.ok(!(await hasSshd()), 'ubuntu should not ship sshd');

    stub(
      'showInputBox',
      async (options: vscode.InputBoxOptions) => options.value,
    );

    // 1. No sshd or Include: install sshd, prepend the Include and open the user's home in one command.
    // The folder is picked by browsing the container as the login user; every open accepts the start folder.
    const browsed = scriptQuickPick('Open this folder');
    const unrelated = 'Host example\n  HostName example.com\n';
    const included = `Include "${hostConfig}"\n${unrelated}`;
    fs.writeFileSync(userSshConfig, unrelated);
    await vscode.commands.executeCommand(
      'appleContainer.container.openRemoteSsh',
      node,
    );
    await browsed;
    assert.ok(await hasSshd(), 'openssh-server was not installed');
    assert.deepStrictEqual(messages, []);
    assert.strictEqual(opened.length, 1);
    assert.strictEqual(fs.readFileSync(userSshConfig, 'utf8'), included);
    assert.match(
      fs.readFileSync(hostConfig, 'utf8'),
      new RegExp(`^Host ${alias.replace(/\./g, '\\.')}$`, 'm'),
    );
    assert.strictEqual(opened[0].scheme, 'vscode-remote');
    assert.strictEqual(opened[0].authority, `ssh-remote+${alias}`);
    assert.strictEqual(opened[0].path, '/home/dev');
    assert.strictEqual(await ssh('id -un; echo $HOME'), 'dev\n/home/dev');

    // 2. Reopening preserves the complete user config, without adding a duplicate Include
    await vscode.commands.executeCommand(
      'appleContainer.container.openRemoteSsh',
      node,
    );
    assert.deepStrictEqual(messages, []);
    assert.strictEqual(opened.length, 2);
    assert.strictEqual(opened[1].path, '/home/dev');
    assert.strictEqual(fs.readFileSync(userSshConfig, 'utf8'), included);
    assert.strictEqual(await ssh('id -un'), 'dev');

    // 3. A missing custom SSH config is created automatically inside the test's temporary directory
    fs.unlinkSync(userSshConfig);
    await vscode.commands.executeCommand(
      'appleContainer.container.openRemoteSsh',
      node,
    );
    assert.deepStrictEqual(messages, []);
    assert.strictEqual(opened.length, 3);
    assert.strictEqual(opened[2].path, '/home/dev');
    assert.strictEqual(
      fs.readFileSync(userSshConfig, 'utf8'),
      `Include "${hostConfig}"\n`,
    );
    assert.strictEqual(await ssh('id -un'), 'dev');

    // 4. The sshUser setting overrides the detected user
    const config = vscode.workspace.getConfiguration('appleContainer');
    await config.update('sshUser', 'root', vscode.ConfigurationTarget.Global);
    try {
      await vscode.commands.executeCommand(
        'appleContainer.container.openRemoteSsh',
        node,
      );
      assert.deepStrictEqual(messages, []);
      assert.strictEqual(opened.length, 4);
      assert.strictEqual(opened[3]?.path, '/root');
      assert.strictEqual(await ssh('id -un'), 'root');
    } finally {
      await config.update(
        'sshUser',
        undefined,
        vscode.ConfigurationTarget.Global,
      );
    }
    await api.cli.run(['delete', '--force', names.ssh]);
  });

  it('opens a folder in a dev container from devcontainer.json and runs its lifecycle', async function () {
    const sshDir = process.env.APPLE_CONTAINER_SSH_DIR;
    if (!sshDir) {
      this.skip();
    }
    this.timeout(10 * 60_000);
    const folder = path.join(
      vscode.workspace.workspaceFolders![0].uri.fsPath,
      `devc-${suffix}`,
    );
    const configFile = path.join(folder, '.devcontainer', 'devcontainer.json');
    fs.mkdirSync(path.dirname(configFile), {recursive: true});
    fs.writeFileSync(path.join(folder, 'README.md'), 'mounted');
    const config = (name: string) => `{
      // JSON with comments, as written by hand
      "name": "${name}",
      "image": "${IMAGE}",
      "containerEnv": { "E2E_FROM": "\${localWorkspaceFolderBasename}" },
      "remoteEnv": { "E2E_REMOTE": "\${containerEnv:E2E_FROM}-remote" },
      // Installed by devcontainers/cli into an image built on top of the base image
      "features": { "ghcr.io/devcontainers/features/common-utils:2": { "installZsh": false, "username": "none" } },
      // Docker-only options are dropped (or downgraded) by the docker shim instead of failing the run
      "runArgs": ["--privileged", "--ipc=host"],
      "appPort": ["127.0.0.1:18093:18093"],
      // Applied by the extension through the shim: devcontainers/cli only checks them
      "hostRequirements": { "cpus": 2, "memory": "6gb" },
      "initializeCommand": "touch initialized",
      "onCreateCommand": "echo create >> /tmp/lifecycle",
      "postCreateCommand": ["sh", "-c", "echo post-create >> /tmp/lifecycle"],
      "postStartCommand": { "a": "echo start >> /tmp/lifecycle", "b": "touch /tmp/start-b" },
      "postAttachCommand": "echo attach >> /tmp/lifecycle",
    }`;
    fs.writeFileSync(configFile, config('E2E Dev'));
    stubRemoteSshExtension();
    const opened = captureOpenFolder();
    const prompts = confirmAll();

    const open = () =>
      vscode.commands.executeCommand(
        'appleContainer.devcontainer.open',
        vscode.Uri.file(configFile),
      );
    const find = async () =>
      (await api.cli.listContainers()).find(
        c => c.labels['devcontainer.local_folder'] === folder,
      );
    const exec = async (id: string, script: string) =>
      (await api.cli.run(['exec', id, 'sh', '-c', script])).trim();

    // 1. First open creates the container and runs the create, start and attach commands
    await open();
    const created = await find();
    assert.ok(created, 'dev container not created');
    devContainers.push(created.id);
    assert.strictEqual(created.state, 'running');
    assert.strictEqual(created.labels['devcontainer.config_file'], configFile);
    assert.deepStrictEqual(created.ports, ['127.0.0.1:18093->18093/tcp']);
    assert.match(created.image, /vsc-devc-.*-features/);
    assert.strictEqual(created.cpus, 2);
    assert.strictEqual(created.memoryBytes, 6 * 1024 ** 3);
    // The common-utils feature ran: plain Ubuntu has no curl
    assert.match(await exec(created.id, 'command -v curl'), /\/curl$/);
    assert.strictEqual(opened.length, 1);
    assert.strictEqual(
      opened[0].authority,
      `ssh-remote+apple-container.${created.id}`,
    );
    assert.strictEqual(opened[0].path, `/workspaces/devc-${suffix}`);
    assert.ok(
      fs.existsSync(path.join(folder, 'initialized')),
      'initializeCommand did not run on the host',
    );
    assert.strictEqual(
      await exec(created.id, `cat /workspaces/devc-${suffix}/README.md`),
      'mounted',
    );
    assert.strictEqual(
      await exec(created.id, 'echo $E2E_FROM'),
      `devc-${suffix}`,
    );
    // The CLI output is kept for Show Dev Container Log in the container's window
    const log = fs.readFileSync(
      path.join(api.storagePath, 'logs', `${created.id}.log`),
      'utf8',
    );
    assert.match(log, /Container started/);
    assert.match(log, /postCreateCommand/);
    assert.strictEqual(
      await exec(
        created.id,
        'cat /tmp/lifecycle; test -f /tmp/start-b && echo b',
      ),
      'create\npost-create\nstart\nattach\nb',
    );
    // SSH sessions (not only login shells) see containerEnv and the resolved remoteEnv, as the VS Code server needs
    const ssh = await promisify(execFile)(
      '/usr/bin/ssh',
      [
        '-F',
        path.join(sshDir, 'config'),
        '-o',
        'BatchMode=yes',
        `apple-container.${created.id}`,
        'echo "$E2E_FROM $E2E_REMOTE"',
      ],
      {timeout: 60_000},
    );
    assert.strictEqual(
      ssh.stdout.trim(),
      `devc-${suffix} devc-${suffix}-remote`,
    );

    // 2. Opening again reuses the running container: only postAttach runs
    await open();
    assert.strictEqual((await find())?.id, created.id);
    assert.strictEqual(
      await exec(created.id, 'cat /tmp/lifecycle'),
      'create\npost-create\nstart\nattach\nattach',
    );

    // 3. A stopped container is started again, which runs postStart
    await api.cli.run(['stop', created.id], {timeoutMs: 120_000});
    await open();
    assert.strictEqual((await find())?.state, 'running');
    assert.strictEqual(
      await exec(created.id, 'cat /tmp/lifecycle'),
      'create\npost-create\nstart\nattach\nattach\nstart\nattach',
    );
    assert.deepStrictEqual(prompts, []);

    // 4. A changed configuration offers a rebuild; confirming recreates the container from scratch
    fs.writeFileSync(configFile, config('E2E Dev renamed'));
    await open();
    assert.strictEqual(prompts.length, 1, 'expected the rebuild prompt');
    assert.strictEqual(
      await exec(created.id, 'cat /tmp/lifecycle'),
      'create\npost-create\nstart\nattach',
    );
    assert.strictEqual(opened.length, 4);

    await api.cli.run(['delete', '--force', created.id]);
    // The image with the features installed is generated per folder, so it goes too
    await api.cli
      .run(['image', 'delete', created.image])
      .catch(() => undefined);
    fs.rmSync(folder, {recursive: true, force: true});
  });

  it('builds the dev container image from a Dockerfile', async function () {
    if (process.env.E2E_SKIP_BUILD) {
      this.skip();
    }
    this.timeout(15 * 60_000);
    const folder = path.join(
      vscode.workspace.workspaceFolders![0].uri.fsPath,
      `devcb-${suffix}`,
    );
    const dir = path.join(folder, '.devcontainer');
    fs.mkdirSync(dir, {recursive: true});
    fs.writeFileSync(
      path.join(dir, 'Dockerfile'),
      `FROM ${IMAGE}\nARG GREETING\nRUN echo "$GREETING" > /built\n`,
    );
    fs.writeFileSync(
      path.join(dir, 'devcontainer.json'),
      '{ "build": { "dockerfile": "Dockerfile", "args": { "GREETING": "from-build" } } }',
    );
    stubRemoteSshExtension();
    const opened = captureOpenFolder();

    await vscode.commands.executeCommand(
      'appleContainer.devcontainer.open',
      vscode.Uri.file(path.join(dir, 'devcontainer.json')),
    );
    const container = (await api.cli.listContainers()).find(
      c => c.labels['devcontainer.local_folder'] === folder,
    );
    assert.ok(container, 'dev container not created');
    devContainers.push(container.id);
    assert.match(container.image, /vsc-devcb-[^:]+:latest$/);
    // No hostRequirements: appleContainer.devcontainer.memory (4G) instead of the 1 GB Apple container default
    assert.strictEqual(container.memoryBytes, 4 * 1024 ** 3);
    assert.strictEqual(
      (await api.cli.run(['exec', container.id, 'cat', '/built'])).trim(),
      'from-build',
    );
    assert.strictEqual(opened[0]?.path, `/workspaces/devcb-${suffix}`);

    await api.cli.run(['delete', '--force', container.id]);
    await api.cli
      .run(['image', 'delete', container.image])
      .catch(() => undefined);
    fs.rmSync(folder, {recursive: true, force: true});
  });

  it('explains how to install sshd when the image has no package manager', async function () {
    this.timeout(5 * 60_000);
    stubRemoteSshExtension();
    const opened = captureOpenFolder();
    const messages: string[] = [];
    stub('showErrorMessage', async (message: string) => {
      messages.push(message);
      return undefined;
    });
    // busybox has a shell but no package manager
    await api.cli.run(
      [
        'run',
        '--detach',
        '--name',
        names.sshBare,
        'docker.io/library/busybox:latest',
        'sleep',
        '3600',
      ],
      {timeoutMs: 5 * 60_000},
    );
    const node = await waitFor('busybox container', async () =>
      (await children(api.views.containers)).find(
        n =>
          n.resource.id === names.sshBare &&
          n.contextValue === 'container.running',
      ),
    );
    await vscode.commands.executeCommand(
      'appleContainer.container.openRemoteSsh',
      node,
    );
    assert.strictEqual(messages.length, 1, JSON.stringify(messages));
    assert.ok(messages[0].includes('openssh-server'), messages[0]);
    assert.strictEqual(opened.length, 0);
    await api.cli.run(['delete', '--force', names.sshBare]);
  });

  it('does not delete when the confirmation is dismissed', async () => {
    answerInputs(names.volume, '');
    await vscode.commands.executeCommand('appleContainer.volume.create');
    const volume = (await children(api.views.volumes)).find(
      n => n.resource.name === names.volume,
    );
    assert.ok(volume, 'volume was not created');

    stub('showWarningMessage', async () => undefined);
    await vscode.commands.executeCommand(
      'appleContainer.volume.delete',
      volume,
    );
    assert.ok(
      (await api.cli.listVolumes()).some(v => v.name === names.volume),
      'volume deleted without confirmation',
    );
  });

  it('creates, edits, restarts, opens over Remote-SSH and deletes a machine', async function () {
    // container before 1.7 has no machines
    if (
      !(await api.cli.listMachines().then(
        () => true,
        () => false,
      ))
    ) {
      this.skip();
    }
    this.timeout(10 * 60_000);
    if (
      !(await api.cli.listImages()).some(i => i.reference === MACHINE_IMAGE)
    ) {
      await api.cli.run(['image', 'pull', MACHINE_IMAGE], {
        timeoutMs: 5 * 60_000,
      });
    }
    const machineNode = (status: string) =>
      waitFor(`machine ${status}`, async () =>
        (await children(api.views.machines)).find(
          n => n.resource.id === names.machine && n.resource.status === status,
        ),
      );

    // New Machine: image, name, CPUs, memory, no home mount (the test machine keeps out of the real home directory),
    // and not the default, which would change the user's `container machine run`
    const picked = scriptQuickPick('alpine:latest');
    answerInputs(names.machine, '2', '1G');
    const pickMount = (mount: string) =>
      stub(
        'showQuickPick',
        async (items: readonly (string | {description?: string})[]) =>
          typeof items[0] === 'string'
            ? items[1]
            : items.find(i => typeof i !== 'string' && i.description === mount),
      );
    pickMount('none');
    stub('showInformationMessage', async () => undefined);
    await vscode.commands.executeCommand('appleContainer.machine.create');
    await picked;
    let node = await machineNode('running');
    assert.strictEqual(node.resource.cpus, 2);
    assert.strictEqual(node.resource.memoryBytes, 1024 ** 3);
    assert.match(node.contextValue ?? '', /^machine\.running/);
    const created = await api.cli.inspectMachine(names.machine);
    assert.strictEqual(created?.homeMount, 'none');
    assert.strictEqual(created?.image, MACHINE_IMAGE);

    // Edit: new CPUs and memory apply after the offered restart
    answerInputs('3', '1536M');
    pickMount('none');
    stub(
      'showInformationMessage',
      async (_message: string, ...items: string[]) =>
        items.find(i => i === 'Restart'),
    );
    await vscode.commands.executeCommand('appleContainer.machine.edit', node);
    const edited = await api.cli.inspectMachine(names.machine);
    assert.strictEqual(edited?.status, 'running');
    assert.strictEqual(edited?.cpus, 3);
    assert.strictEqual(edited?.memoryBytes, 1536 * 1024 ** 2);
    assert.notStrictEqual(edited?.containerId, created?.containerId);

    // Stop and start
    await vscode.commands.executeCommand('appleContainer.machine.stop', node);
    node = await machineNode('stopped');
    assert.match(node.contextValue ?? '', /^machine\.stopped/);
    await vscode.commands.executeCommand('appleContainer.machine.start', node);
    node = await machineNode('running');

    // Remote-SSH: Alpine has no sshd, so it is installed with apk; the login user is the machine's account
    const sshDir = process.env.APPLE_CONTAINER_SSH_DIR;
    const userSshConfig = process.env.E2E_USER_SSH_CONFIG;
    if (sshDir && userSshConfig) {
      const alias = `machine.${names.machine}`;
      stubRemoteSshExtension();
      const opened = captureOpenFolder();
      stub(
        'showInputBox',
        async (options: vscode.InputBoxOptions) => options.value,
      );
      const browsed = scriptQuickPick('Open this folder');
      await vscode.commands.executeCommand(
        'appleContainer.machine.openRemoteSsh',
        node,
      );
      await browsed;
      assert.strictEqual(opened.length, 1);
      assert.strictEqual(opened[0].authority, `ssh-remote+${alias}`);
      assert.strictEqual(opened[0].path, edited?.home);
      assert.match(
        fs.readFileSync(path.join(sshDir, 'config'), 'utf8'),
        new RegExp(`^Host ${alias.replace(/\./g, '\\.')}$`, 'm'),
      );
      const {stdout} = await promisify(execFile)(
        '/usr/bin/ssh',
        [
          '-F',
          userSshConfig,
          '-o',
          'BatchMode=yes',
          alias,
          'id -un; echo $HOME',
        ],
        {timeout: 60_000},
      );
      assert.strictEqual(
        stdout.trim(),
        `${edited?.username ?? os.userInfo().username}\n${edited?.home}`,
      );
    }

    confirmAll();
    await vscode.commands.executeCommand('appleContainer.machine.delete', node);
    assert.ok(
      !(await api.cli.listMachines()).some(m => m.id === names.machine),
    );
  });

  it('adds a devcontainer.json from a Template with a Feature', async function () {
    // The Templates are bundled, so this needs no network
    this.timeout(60_000);
    const folder = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'e2e-template-')),
    );
    try {
      await vscode.commands.executeCommand(
        'appleContainer.devcontainer.addConfig',
        vscode.Uri.file(folder),
        {
          template: 'ghcr.io/devcontainers/templates/ubuntu',
          features: ['ghcr.io/devcontainers/features/github-cli'],
          agents: ['claude'],
        },
      );
      const config = path.join(folder, '.devcontainer', 'devcontainer.json');
      assert.ok(fs.existsSync(config), 'devcontainer.json was not written');
      const text = fs.readFileSync(config, 'utf8');
      assert.match(text, /"image": "mcr\.microsoft\.com\/devcontainers\/base:/);
      assert.match(text, /ghcr\.io\/devcontainers\/features\/github-cli:\d+/);
      assert.match(
        text,
        /"postCreateCommand": "failed=; script=\$\(curl -fsSL https:\/\/claude\.ai\/install\.sh\)/,
      );
      // The optional dependabot file is left out
      assert.ok(!fs.existsSync(path.join(folder, '.github')));

      // From the explorer the second argument is the selection: it must open the prompts, not fail
      fs.rmSync(path.join(folder, '.devcontainer'), {recursive: true});
      stub('showQuickPick', async () => undefined);
      await vscode.commands.executeCommand(
        'appleContainer.devcontainer.addConfig',
        vscode.Uri.file(folder),
        [vscode.Uri.file(folder)],
      );
      assert.ok(!fs.existsSync(config));
    } finally {
      fs.rmSync(folder, {recursive: true, force: true});
    }
  });

  it('creates and deletes a volume with a size', async () => {
    await api.cli
      .run(['volume', 'delete', names.volume])
      .catch(() => undefined);
    answerInputs(names.volume, '1G');
    await vscode.commands.executeCommand('appleContainer.volume.create');
    const volume = (await children(api.views.volumes)).find(
      n => n.resource.name === names.volume,
    );
    assert.ok(volume, 'volume was not created');
    assert.strictEqual(volume.resource.sizeBytes, 1024 ** 3);

    confirmAll();
    await vscode.commands.executeCommand(
      'appleContainer.volume.delete',
      volume,
    );
    assert.ok(
      !(await api.cli.listVolumes()).some(v => v.name === names.volume),
    );
  });

  it('creates and deletes a network', async () => {
    // Name, IPv4 subnet (left empty), IPv6 subnet, then labels; host-only mode in the picker
    answerInputs(names.network, '', 'fd00:e2e::/64', 'purpose=e2e,team=tools');
    stub('showQuickPick', async (items: readonly {internal?: boolean}[]) =>
      items.find(i => i.internal),
    );
    await vscode.commands.executeCommand('appleContainer.network.create');
    const network = (await children(api.views.networks)).find(
      n => n.resource.id === names.network,
    );
    assert.ok(network, 'network was not created');
    assert.strictEqual(network.contextValue, 'network');
    assert.strictEqual(network.resource.mode, 'hostOnly');
    assert.deepStrictEqual(network.resource.labels, {
      purpose: 'e2e',
      team: 'tools',
    });
    assert.match(network.resource.ipv6Subnet ?? '', /^fd00:e2e::/);

    confirmAll();
    await vscode.commands.executeCommand(
      'appleContainer.network.delete',
      network,
    );
    assert.ok(
      !(await api.cli.listNetworks()).some(n => n.id === names.network),
    );
  });

  it('never deletes the built-in network', async () => {
    const builtin = (await children(api.views.networks)).find(
      n => n.resource.id === 'default',
    )!;
    const prompts = confirmAll();
    await vscode.commands.executeCommand(
      'appleContainer.network.delete',
      builtin,
    );
    assert.strictEqual(prompts.length, 0);
    assert.ok((await api.cli.listNetworks()).some(n => n.id === 'default'));
  });

  it('tags and deletes an image', async () => {
    const image = (await children(api.views.images)).find(
      n => n.resource.reference === IMAGE,
    )!;
    answerInputs(names.tag);
    await vscode.commands.executeCommand('appleContainer.image.tag', image);
    const tagged = await waitFor('tagged image', async () =>
      (await children(api.views.images)).find(n =>
        n.resource.displayName.endsWith(names.tag),
      ),
    );

    confirmAll();
    await vscode.commands.executeCommand('appleContainer.image.delete', tagged);
    assert.ok(
      !(await api.cli.listImages()).some(i => i.reference.endsWith(names.tag)),
    );
    // The source image must survive deleting the tag
    assert.ok((await api.cli.listImages()).some(i => i.reference === IMAGE));
  });

  it('pushes to a local registry, then exports and imports the image as a tar archive', async function () {
    this.timeout(10 * 60_000);
    await api.cli.run(
      [
        'run',
        '--detach',
        '--name',
        names.registry,
        '--publish',
        '127.0.0.1:15095:5000',
        'docker.io/library/registry:2',
      ],
      {
        timeoutMs: 5 * 60_000,
      },
    );
    await waitFor('registry to listen', () =>
      fetch('http://127.0.0.1:15095/v2/').then(
        r => (r.ok ? true : undefined),
        () => undefined,
      ),
    );

    // Push under a new name: the extension tags first, and uses http for the loopback registry
    const image = (await children(api.views.images)).find(
      n => n.resource.reference === IMAGE,
    )!;
    answerInputs(names.pushed);
    await vscode.commands.executeCommand('appleContainer.image.push', image);
    const tags = (await (
      await fetch('http://127.0.0.1:15095/v2/e2e/ubuntu/tags/list')
    ).json()) as {tags: string[]};
    assert.deepStrictEqual(tags.tags, [suffix]);

    const archive = path.join(
      vscode.workspace.workspaceFolders![0].uri.fsPath,
      `${suffix}.tar`,
    );
    const pushedNode = (await children(api.views.images)).find(
      n => n.resource.reference === names.pushed,
    )!;
    assert.ok(pushedNode, 'pushed tag missing locally');
    stub('showSaveDialog', async () => vscode.Uri.file(archive));
    await vscode.commands.executeCommand(
      'appleContainer.image.save',
      pushedNode,
    );
    assert.ok(fs.statSync(archive).size > 0, 'archive is empty');

    await api.cli.run(['image', 'delete', names.pushed]);
    stub('showOpenDialog', async () => [vscode.Uri.file(archive)]);
    await vscode.commands.executeCommand('appleContainer.image.load');
    assert.ok(
      (await children(api.views.images)).some(
        n => n.resource.reference === names.pushed,
      ),
      'image not imported',
    );

    await api.cli.run(['image', 'delete', names.pushed]);
    await api.cli.run(['delete', '--force', names.registry]);
    fs.rmSync(archive);
  });

  it('opens the build form for a Dockerfile picked in the explorer', async () => {
    const dockerfile = vscode.Uri.joinPath(
      vscode.workspace.workspaceFolders![0].uri,
      'Dockerfile',
    );
    const running = vscode.tasks.taskExecutions.length;
    // The explorer passes the selection as the second argument
    await vscode.commands.executeCommand(
      'appleContainer.image.build',
      dockerfile,
      [dockerfile],
    );
    await waitFor('build form', async () =>
      webviewTabOpen('appleContainer.build', 'Build: Dockerfile')
        ? true
        : undefined,
    );
    // Nothing was built without the form
    assert.strictEqual(vscode.tasks.taskExecutions.length, running);
    await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
  });

  it('shows actions above the code of a Dockerfile and a compose file', async () => {
    const folder = vscode.workspace.workspaceFolders![0].uri;
    for (const [name, line, commands] of [
      ['Dockerfile', /^FROM/, ['appleContainer.image.build']],
      [
        'compose.yml',
        /^services:/,
        ['appleContainer.compose.up', 'appleContainer.compose.down'],
      ],
    ] as const) {
      const uri = vscode.Uri.joinPath(folder, name);
      const doc = await vscode.workspace.openTextDocument(uri);
      const lenses = await ownLenses(uri);
      assert.deepStrictEqual(
        lenses.map(l => l.command?.command),
        commands,
      );
      assert.match(doc.lineAt(lenses[0].range.start.line).text, line);
      assert.strictEqual(String(lenses[0].command?.arguments?.[0]), `${uri}`);
    }
  });

  it('builds an image from the workspace Dockerfile', async function () {
    if (process.env.E2E_SKIP_BUILD) {
      this.skip();
    }
    this.timeout(15 * 60_000);
    const workspace = vscode.workspace.workspaceFolders![0].uri;
    const dockerfile = vscode.Uri.joinPath(workspace, 'Dockerfile');
    // runE2E writes the secret next to the workspace folder
    const token = path.join(path.dirname(workspace.fsPath), 'token');
    await vscode.commands.executeCommand(
      'appleContainer.image.build',
      dockerfile,
      {
        tag: names.build,
        target: 'base',
        buildArgs: ['GREETING=from-form'],
        secrets: [`id=token,src=${token}`],
        labels: ['e2e=build'],
      },
    );
    const built = (await api.cli.listImages()).find(i =>
      i.reference.endsWith(names.build),
    );
    assert.ok(built, 'built image not found');
    const [inspected] = JSON.parse(
      await api.cli.inspect('image', [names.build]),
    );
    assert.match(JSON.stringify(inspected), /"e2e":"build"/, 'label not set');
    const cat = (file: string) =>
      api.cli
        .run(
          [
            'run',
            '--rm',
            names.build,
            'sh',
            '-c',
            `cat ${file} 2>/dev/null || echo missing`,
          ],
          {timeoutMs: 120_000},
        )
        .then(o => o.trim());
    assert.strictEqual(await cat('/greeting.txt'), 'from-form');
    assert.strictEqual(await cat('/secret.txt'), 'e2e-secret');
    assert.strictEqual(
      await cat('/final.txt'),
      'missing',
      'built past the target stage',
    );
  });

  it('shows the builder among the containers with the builder commands', async function () {
    if (process.env.E2E_SKIP_BUILD) {
      this.skip();
    }
    this.timeout(5 * 60_000);
    // Any build leaves the builder running; start it in case this test runs alone
    await vscode.commands.executeCommand('appleContainer.builder.start');
    const builderNode = async (state: string) =>
      (await children(api.views.containers)).find(
        n => n.resource?.builder && n.contextValue === `builder.${state}`,
      );
    await waitFor('running builder', () => builderNode('running'));

    await vscode.commands.executeCommand('appleContainer.builder.stop');
    await waitFor('stopped builder', () => builderNode('stopped'));
    await vscode.commands.executeCommand('appleContainer.builder.start');
    await waitFor('restarted builder', () => builderNode('running'));
  });

  it('shows registry logins without errors', async () => {
    const registries = await children(api.views.registries);
    for (const node of registries) {
      assert.strictEqual(node.contextValue, 'registry');
      assert.ok(node.resource.hostname);
    }
  });

  it('opens system status and disk usage in one overview panel', async () => {
    const overviewTabs = () =>
      vscode.window.tabGroups.all
        .flatMap(g => g.tabs)
        .filter(
          t =>
            t.input instanceof vscode.TabInputWebview &&
            t.input.viewType.endsWith('appleContainer.system'),
        );
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await vscode.commands.executeCommand('appleContainer.system.status');
    // The tab shows up after the command returns
    await waitFor('System Overview panel', async () =>
      webviewTabOpen('appleContainer.system', 'System Overview')
        ? true
        : undefined,
    );
    // Disk usage is the same panel, revealed rather than opened twice
    await vscode.commands.executeCommand('appleContainer.system.df');
    // A second panel's tab would also show up only after the command returns
    await new Promise(resolve => setTimeout(resolve, 1000));
    assert.strictEqual(overviewTabs().length, 1);
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  });

  it('creates, stops, starts and deletes a restartable cluster', async function () {
    this.timeout(20 * 60_000);
    const name = names.cluster;
    const controlPlane = `${name}-control-plane`;
    const nodeNames = [controlPlane, `${name}-worker-1`];
    const kubectl = ['exec', controlPlane, ...NODE_KUBECTL];
    const readyNodes = async () => {
      try {
        const out = await api.cli.run([
          ...kubectl,
          'get',
          'nodes',
          '--no-headers',
        ]);
        return out.split('\n').filter(l => /\sReady\s/.test(l)).length;
      } catch {
        return 0;
      }
    };
    const cluster = async () =>
      (await listAllClusters(api.cli)).find(
        c => c.kind === 'restartable' && c.name === name,
      );
    const show = async () => {
      await api.views.clusters.select(name);
      await api.views.clusters.getChildren();
      assert.strictEqual(api.views.clusters.current?.name, name);
    };
    const controlPlaneIp = async () =>
      (await api.cli.listContainers()).find(c => c.id === controlPlane)?.ipv4;

    // Create: kind, name, one worker, the default Kubernetes version
    answerInputs(name);
    const picked = scriptQuickPick('v1.35.5');
    stub(
      'showQuickPick',
      async (
        items: readonly {
          clusterKind?: string;
          count?: number;
          custom?: boolean;
        }[],
      ) =>
        items.find(i => i.clusterKind === 'restartable') ??
        items.find(i => i.count === 1) ??
        items.find(i => i.custom === false),
    );
    stub('showInformationMessage', async () => undefined);
    await vscode.commands.executeCommand('appleContainer.cluster.create');
    await picked;
    const created = await cluster();
    assert.ok(created, 'cluster not listed');
    assert.strictEqual(created.state, 'running');
    assert.deepStrictEqual(
      created.nodes.map(n => n.name),
      nodeNames,
    );
    assert.match(created.endpoint ?? '', /^\d+\.\d+\.\d+\.\d+:\d+$/);
    assert.strictEqual(await readyNodes(), 2);
    // Its nodes are not plain containers in the Containers view
    const shownIds = (await children(api.views.containers)).map(
      n => n.resource.id,
    );
    assert.ok(!shownIds.some(id => nodeNames.includes(id)));
    // From the Mac through the gateway, with the kubeconfig the extension writes, when kubectl is there
    if (await api.k8s.find()) {
      const nodes = (await api.k8s.json(name, ['get', 'nodes'])) as {
        items: unknown[];
      };
      assert.strictEqual(nodes.items.length, 2);
    }

    // With a cluster shown, a manifest offers to be applied
    await show();
    const manifest = await vscode.workspace.openTextDocument({
      language: 'yaml',
      content: '# a comment\napiVersion: v1\nkind: ConfigMap\n',
    });
    const [lens] = await ownLenses(manifest.uri);
    assert.strictEqual(lens?.command?.command, 'appleContainer.k8s.apply');
    assert.strictEqual(lens.range.start.line, 1);

    // A local image loaded into the nodes runs without a registry; the pod runs on the worker
    await api.cli.run(['image', 'tag', IMAGE, names.loaded]);
    stub('showQuickPick', async (items: readonly {label: string}[]) =>
      items.find(i => i.label === name),
    );
    await vscode.commands.executeCommand(
      'appleContainer.image.loadIntoCluster',
      {
        resource: {reference: names.loaded},
      },
    );
    for (const node of nodeNames) {
      const images = await api.cli.run(['exec', node, 'crictl', 'images']);
      assert.ok(images.includes('docker.io/library/e2e-load'), node);
    }
    await api.cli.run([
      ...kubectl,
      'run',
      'e2e-loaded',
      `--image=${names.loaded.replace('docker.io/library/', '')}`,
      '--image-pull-policy=Never',
      '--restart=Never',
      '--command',
      '--',
      'sleep',
      '3600',
    ]);
    await api.cli.run(
      [
        ...kubectl,
        'wait',
        '--for=condition=Ready',
        'pod/e2e-loaded',
        '--timeout=120s',
      ],
      {timeoutMs: 150_000},
    );

    // Add a smaller second worker, run a pod there, and remove it again: the pod moves to the first worker
    await show();
    const second = `${name}-worker-2`;
    stub('showQuickPick', async (items: readonly {custom?: boolean}[]) =>
      items.find(i => i.custom),
    );
    answerInputs('1', '1G');
    await vscode.commands.executeCommand('appleContainer.cluster.addWorker');
    assert.strictEqual(await readyNodes(), 3);
    const [added] = parseJson(
      await api.cli.inspect('container', [second]),
    ) as any[];
    assert.strictEqual(added.configuration.resources.cpus, 1);
    assert.strictEqual(
      added.configuration.resources.memoryInBytes,
      1024 * 1024 * 1024,
    );
    await api.cli.run([
      ...kubectl,
      'create',
      'deployment',
      'e2e-move',
      `--image=${names.loaded.replace('docker.io/library/', '')}`,
      '--',
      'sleep',
      '3600',
    ]);
    await show();
    const workerNode = async (id: string) => {
      const [section] = await api.views.clusters.getChildren();
      const node = (await api.views.clusters.getChildren(section)).find(
        n => n.label === id,
      );
      assert.ok(node, `${id} not shown`);
      return node;
    };
    assert.match(
      String((await workerNode(second)).contextValue),
      /^clusterNode\.running\.schedulable\.worker$/,
    );
    assert.match(
      String((await workerNode(controlPlane)).contextValue),
      /^clusterNode\.running\.schedulable$/,
    );
    confirmAll();
    await vscode.commands.executeCommand(
      'appleContainer.clusterNode.remove',
      await workerNode(second),
    );
    assert.ok(!(await api.cli.listContainers()).some(c => c.id === second));
    assert.strictEqual(await readyNodes(), 2);
    assert.ok(
      !(await api.cli.run([...kubectl, 'get', 'nodes'])).includes(second),
    );
    // The image is on the first worker only
    await api.cli.run(
      [
        ...kubectl,
        'rollout',
        'status',
        'deployment/e2e-move',
        '--timeout=120s',
      ],
      {timeoutMs: 150_000},
    );

    // A removal that got no further than deleting the Node can be tried again
    answerInputs('1', '1G');
    await vscode.commands.executeCommand('appleContainer.cluster.addWorker');
    await api.cli.run([...kubectl, 'delete', 'node', second]);
    await show();
    await vscode.commands.executeCommand(
      'appleContainer.clusterNode.remove',
      await workerNode(second),
    );
    assert.ok(!(await api.cli.listContainers()).some(c => c.id === second));

    // Stop, take the control plane's address, start: the cluster comes back on new addresses
    await show();
    const before = await controlPlaneIp();
    await vscode.commands.executeCommand('appleContainer.cluster.stop');
    assert.strictEqual((await cluster())?.state, 'stopped');
    await api.cli.run([
      'run',
      '--detach',
      '--name',
      names.ipgrab,
      IMAGE,
      'sleep',
      '3600',
    ]);
    await show();
    await vscode.commands.executeCommand('appleContainer.cluster.start');
    assert.strictEqual((await cluster())?.state, 'running');
    assert.notStrictEqual(await controlPlaneIp(), before);
    assert.strictEqual(await readyNodes(), 2);

    // A plain `container stop` / `container start` of the control plane, the worker left running
    await api.cli.run(['stop', controlPlane], {timeoutMs: 120_000});
    await api.cli.run(['start', controlPlane], {timeoutMs: 300_000});
    await waitFor(
      'nodes Ready after a plain restart',
      async () => ((await readyNodes()) === 2 ? true : undefined),
      5 * 60_000,
    );
    // Pods on the worker reach the API server through the kubernetes Service
    await waitFor(
      'kube-proxy on the worker',
      async () => {
        const out = await api.cli
          .run([
            ...kubectl,
            '-n',
            'kube-system',
            'get',
            'pods',
            '-l',
            'k8s-app=kube-proxy',
            '--field-selector',
            `spec.nodeName=${name}-worker-1`,
            '-o',
            'jsonpath={.items[0].status.containerStatuses[0].ready}',
          ])
          .catch(() => '');
        return out === 'true' ? true : undefined;
      },
      3 * 60_000,
    );

    // Delete
    await show();
    confirmAll();
    await vscode.commands.executeCommand('appleContainer.cluster.delete');
    assert.strictEqual(await cluster(), undefined);
    const left = (await api.cli.listContainers()).filter(c =>
      nodeNames.includes(c.id),
    );
    assert.deepStrictEqual(left, []);
  });

  for (const [minor, name] of Object.entries(names.singleClusters)) {
    it(`creates, stops and starts a single-node restartable cluster of Kubernetes ${minor}`, async function () {
      this.timeout(15 * 60_000);
      const controlPlane = `${name}-control-plane`;
      const kubectl = ['exec', controlPlane, ...NODE_KUBECTL];
      // Reads a manifest from stdin, which container exec only passes with --interactive
      const kubectlStdin = [
        'exec',
        '--interactive',
        controlPlane,
        ...NODE_KUBECTL,
      ];
      const cluster = async () =>
        (await listAllClusters(api.cli)).find(
          c => c.kind === 'restartable' && c.name === name,
        );
      const show = async () => {
        await api.views.clusters.select(name);
        await api.views.clusters.getChildren();
      };
      // The image of the minor version the latest kind release lists
      answerInputs(name);
      const picked = scriptQuickPick(`${minor}.`);
      stub(
        'showQuickPick',
        async (
          items: readonly {
            clusterKind?: string;
            count?: number;
            custom?: boolean;
          }[],
        ) =>
          items.find(i => i.clusterKind === 'restartable') ??
          items.find(i => i.count === 0) ??
          items.find(i => i.custom === false),
      );
      stub('showInformationMessage', async () => undefined);
      await vscode.commands.executeCommand('appleContainer.cluster.create');
      await picked;
      const created = await cluster();
      assert.strictEqual(created?.state, 'running');
      assert.deepStrictEqual(
        created.nodes.map(n => n.name),
        [controlPlane],
      );
      assert.ok(
        created.kubernetesVersion?.startsWith(`${minor}.`),
        created.kubernetesVersion,
      );
      const kubelet = await api.cli.run([
        ...kubectl,
        'get',
        'nodes',
        '-o',
        'jsonpath={.items[0].status.nodeInfo.kubeletVersion}',
      ]);
      assert.ok(kubelet.startsWith(`${minor}.`), kubelet);
      // A pod with a volume of the default StorageClass (local-path), on the only node: the control-plane taint is
      // removed
      const podWithVolume = (pod: string, command: string) =>
        api.cli.run([...kubectlStdin, 'apply', '-f', '-'], {
          input: JSON.stringify({
            apiVersion: 'v1',
            kind: 'Pod',
            metadata: {name: pod},
            spec: {
              restartPolicy: 'Never',
              containers: [
                {
                  name: 'main',
                  image: IMAGE,
                  command: ['sh', '-c', command],
                  volumeMounts: [{name: 'data', mountPath: '/data'}],
                },
              ],
              volumes: [
                {name: 'data', persistentVolumeClaim: {claimName: 'e2e-pvc'}},
              ],
            },
          }),
        });
      const podRunning = (pod: string) =>
        waitFor(
          `pod ${pod} running`,
          async () => {
            const phase = await api.cli
              .run([
                ...kubectl,
                'get',
                'pod',
                pod,
                '-o',
                'jsonpath={.status.phase}',
              ])
              .catch(() => '');
            return phase === 'Running' ? true : undefined;
          },
          5 * 60_000,
        );
      await api.cli.run([...kubectlStdin, 'apply', '-f', '-'], {
        input: JSON.stringify({
          apiVersion: 'v1',
          kind: 'PersistentVolumeClaim',
          metadata: {name: 'e2e-pvc'},
          spec: {
            accessModes: ['ReadWriteOnce'],
            resources: {requests: {storage: '64Mi'}},
          },
        }),
      });
      await podWithVolume('e2e-pod', 'echo kept > /data/file; sleep 3600');
      await podRunning('e2e-pod');
      assert.strictEqual(
        await api.cli.run([
          ...kubectl,
          'get',
          'pvc',
          'e2e-pvc',
          '-o',
          'jsonpath={.spec.storageClassName}/{.status.phase}',
        ]),
        'standard/Bound',
      );

      // Stop and start again: a new pod reads what the first one wrote
      await show();
      await vscode.commands.executeCommand('appleContainer.cluster.stop');
      assert.strictEqual((await cluster())?.state, 'stopped');
      await show();
      await vscode.commands.executeCommand('appleContainer.cluster.start');
      assert.strictEqual((await cluster())?.state, 'running');
      await api.cli.run([...kubectl, 'delete', 'pod', 'e2e-pod']);
      await podWithVolume('e2e-pod2', 'sleep 3600');
      await podRunning('e2e-pod2');
      assert.strictEqual(
        (
          await api.cli.run([
            ...kubectl,
            'exec',
            'e2e-pod2',
            '--',
            'cat',
            '/data/file',
          ])
        ).trim(),
        'kept',
      );

      // Custom resources: a definition, then an object of its kind with its printer column, browsed with kubectl
      // from the Mac
      const hasKubectl = !!(await api.k8s.find());
      if (hasKubectl) {
        await api.cli.run([...kubectlStdin, 'apply', '-f', '-'], {
          input: JSON.stringify({
            apiVersion: 'apiextensions.k8s.io/v1',
            kind: 'CustomResourceDefinition',
            metadata: {name: 'widgets.e2e.example.com'},
            spec: {
              group: 'e2e.example.com',
              names: {kind: 'Widget', plural: 'widgets'},
              scope: 'Namespaced',
              versions: [
                {
                  name: 'v1',
                  served: true,
                  storage: true,
                  schema: {
                    openAPIV3Schema: {
                      type: 'object',
                      'x-kubernetes-preserve-unknown-fields': true,
                    },
                  },
                  additionalPrinterColumns: [
                    {name: 'Size', type: 'integer', jsonPath: '.spec.size'},
                  ],
                },
              ],
            },
          }),
        });
        await api.cli.run([
          ...kubectl,
          'wait',
          '--for=condition=Established',
          'crd/widgets.e2e.example.com',
          '--timeout=60s',
        ]);
        await api.cli.run([...kubectlStdin, 'apply', '-f', '-'], {
          input: JSON.stringify({
            apiVersion: 'e2e.example.com/v1',
            kind: 'Widget',
            metadata: {name: 'w1', namespace: 'default'},
            spec: {size: 3},
            status: {phase: 'Running'},
          }),
        });
        const view = api.views.clusters;
        view.clearCache();
        await show();
        const child = async (parent: TreeNode | undefined, label: string) => {
          const found = (await view.getChildren(parent)).find(
            n => n.label === label,
          );
          assert.ok(found, `${label} not shown`);
          return found;
        };
        const custom = await child(undefined, 'Custom Resources');
        const definitions = await child(custom, 'CustomResourceDefinitions');
        assert.ok(
          (await view.getChildren(definitions)).some(
            n => n.label === 'widgets.e2e.example.com',
          ),
        );
        const widgets = await child(
          await child(custom, 'e2e.example.com'),
          'Widget',
        );
        const w1 = await child(widgets, 'w1');
        assert.strictEqual(w1.contextValue, 'k8s.item.widgets.e2e.example.com');
        assert.match(String(w1.description), /Running · Size: 3/);
        await vscode.commands.executeCommand('appleContainer.k8s.describe', w1);
        assert.match(
          vscode.window.activeTextEditor?.document.getText() ?? '',
          /Kind:\s+Widget/,
        );
        await vscode.commands.executeCommand(
          'workbench.action.closeAllEditors',
        );
      }

      await show();
      confirmAll();
      await vscode.commands.executeCommand('appleContainer.cluster.delete');
      assert.ok(
        !(await api.cli.listContainers()).some(c => c.id === controlPlane),
      );
      if (!hasKubectl) {
        // Reported as pending rather than passed: the Custom Resources part needs kubectl on the Mac
        this.skip();
      }
    });
  }

  it('reports a missing CLI through the welcome view state', async () => {
    const config = vscode.workspace.getConfiguration('appleContainer');
    await config.update(
      'path',
      '/nonexistent/container',
      vscode.ConfigurationTarget.Global,
    );
    try {
      const state = await waitFor('cliMissing state', async () => {
        const s = await api.monitor.check();
        return s.kind === 'cliMissing' ? s : undefined;
      });
      assert.strictEqual(state.kind, 'cliMissing');
      assert.deepStrictEqual(await api.views.containers.getChildren(), []);
    } finally {
      await config.update('path', undefined, vscode.ConfigurationTarget.Global);
    }
    await waitFor('running state', async () =>
      (await api.monitor.check()).kind === 'running' ? true : undefined,
    );
  });
});
