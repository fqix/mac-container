import * as assert from 'assert';
import {readdirSync, readFileSync, statSync} from 'fs';
import * as path from 'path';

import {TASK_TYPE} from '../../src/utils/steps';

// Compiled to out/test/unit, so the manifest is three levels up
const manifest = JSON.parse(
  readFileSync(path.join(__dirname, '..', '..', '..', 'package.json'), 'utf8'),
);
const {commands, menus, views} = manifest.contributes;

/**
 * A remote window only installs dev container extensions and offers the dev container window commands, so nothing
 * else of the extension may show there
 */
const localOnly = (when: string | undefined) =>
  when === 'false' ||
  when === '!remoteName' ||
  !!when?.startsWith('!remoteName && (');

/** The commands of a dev container's own Remote-SSH window (src/commands/remoteWindow.ts) */
const REMOTE_WINDOW_WHEN =
  'remoteName == ssh-remote && appleContainer.inDevContainer';
const remoteWindowCommand = (command: string) =>
  command.startsWith('appleContainer.remote.');

describe('manifest', () => {
  it('activates in remote windows, which have no views or commands to activate it', () => {
    assert.ok(manifest.activationEvents.includes('onStartupFinished'));
  });

  it('hides every view in remote windows', () => {
    for (const view of Object.values<{id: string; when?: string}[]>(
      views,
    ).flat()) {
      assert.ok(localOnly(view.when), `${view.id}: ${view.when}`);
    }
  });

  it('hides every command from the command palette in remote windows', () => {
    const palette = new Map<string, string | undefined>(
      menus.commandPalette.map((e: {command: string; when?: string}) => [
        e.command,
        e.when,
      ]),
    );
    for (const {command} of commands) {
      const when = palette.get(command);
      assert.ok(
        remoteWindowCommand(command)
          ? when === REMOTE_WINDOW_WHEN
          : localOnly(when),
        `${command}: ${when}`,
      );
    }
  });

  it('offers the dev container window commands in the remote indicator menu, only in such a window', () => {
    const items: {command: string; when?: string; group: string}[] =
      menus['statusBar/remoteIndicator'];
    assert.deepStrictEqual(
      items.map(i => i.command).sort(),
      commands
        .map((c: {command: string}) => c.command)
        .filter(remoteWindowCommand)
        .sort(),
    );
    for (const item of items) {
      assert.strictEqual(item.when, REMOTE_WINDOW_WHEN, item.command);
      // Format VS Code requires for this menu, or it drops the entry
      assert.match(item.group, /^remote_\d\d_[a-z][a-z0-9+.-]*_.+$/);
    }
  });

  it('hides the explorer and editor menu items in remote windows', () => {
    for (const key of ['explorer/context', 'editor/title/context']) {
      for (const item of menus[key]) {
        assert.ok(localOnly(item.when), `${key} ${item.command}: ${item.when}`);
      }
    }
  });

  it('declares the task type the extension runs its tasks with', () => {
    // VS Code refuses a task whose type no extension declares ("there is no registered task type")
    const declared = (manifest.contributes.taskDefinitions ?? []).map(
      (d: {type: string}) => d.type,
    );
    assert.ok(
      declared.includes(TASK_TYPE),
      `${TASK_TYPE} is not in taskDefinitions`,
    );
    // Every task uses that constant: a task type written out somewhere else would not be checked here
    const src = path.join(__dirname, '..', '..', '..', 'src');
    const literal: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const file = path.join(dir, name);
        if (statSync(file).isDirectory()) {
          walk(file);
        } else if (
          file.endsWith('.ts') &&
          /new vscode\.Task\(\s*\{\s*type:\s*['"`]/.test(
            readFileSync(file, 'utf8'),
          )
        ) {
          literal.push(path.relative(src, file));
        }
      }
    };
    walk(src);
    assert.deepStrictEqual(literal, []);
  });

  it('hides the walkthrough in remote windows and ships what its steps show and run', () => {
    const root = path.join(__dirname, '..', '..', '..');
    const nls = JSON.parse(
      readFileSync(path.join(root, 'package.nls.json'), 'utf8'),
    );
    const ignore = readFileSync(path.join(root, '.vscodeignore'), 'utf8');
    const known = new Set(commands.map((c: {command: string}) => c.command));
    for (const walkthrough of manifest.contributes.walkthroughs) {
      assert.ok(localOnly(walkthrough.when), walkthrough.id);
      for (const step of walkthrough.steps) {
        // .vscodeignore is an allowlist: an illustration outside it would be missing from the VSIX
        const media: string = step.media.svg;
        assert.ok(statSync(path.join(root, media)).isFile(), media);
        assert.ok(
          ignore.includes(`!${path.dirname(media)}/**`),
          `${media} is not packaged`,
        );
        const description: string = nls[step.description.slice(1, -1)];
        const links = [...description.matchAll(/\]\(command:([^)?]+)/g)];
        for (const [, command] of links) {
          assert.ok(known.has(command), `${step.id}: ${command}`);
        }
      }
    }
  });

  it('keeps the container menus on a container that starts with the workspace', () => {
    // Its context value ends in .auto; a pattern that ends in $ must allow for it
    // The patterns a command's menu entries match the context value with; other conditions are left out
    const when = (command: string): RegExp[] =>
      menus['view/item/context']
        .filter((e: {command: string}) => e.command === command)
        .map((e: {when: string}) => /viewItem =~ \/(.+)\/$/.exec(e.when)?.[1])
        .filter((source: string | undefined) => source !== undefined)
        .map((source: string) => new RegExp(source));
    const shows = (command: string, value: string) =>
      when(command).some(pattern => pattern.test(value));
    for (const state of ['running', 'stopped']) {
      const plain = `container.${state}`;
      for (const {command} of commands) {
        if (!when(command).length || command.includes('.autoStart.')) {
          continue;
        }
        assert.strictEqual(
          shows(command, `${plain}.auto`),
          shows(command, plain),
          command,
        );
        assert.strictEqual(
          shows(command, `${plain}.compose.auto`),
          shows(command, `${plain}.compose`),
          command,
        );
      }
      // Exactly one of the two toggles shows
      for (const value of [plain, `${plain}.compose`]) {
        assert.ok(shows('appleContainer.container.autoStart.enable', value));
        assert.ok(!shows('appleContainer.container.autoStart.disable', value));
        assert.ok(
          !shows('appleContainer.container.autoStart.enable', `${value}.auto`),
        );
        assert.ok(
          shows('appleContainer.container.autoStart.disable', `${value}.auto`),
        );
      }
    }
    // Not on the builder
    assert.ok(
      !shows('appleContainer.container.autoStart.enable', 'builder.running'),
    );
  });
});
