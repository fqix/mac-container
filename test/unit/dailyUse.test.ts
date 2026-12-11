import * as assert from 'assert';

import type {ContainerSummary} from '../../src/models/types';
import {autoStartPlan, withAutoStart} from '../../src/services/autoStart';
import {EMPTY_SETTINGS} from '../../src/services/containerSettings';
import {
  addExpected,
  expectedStops,
  ExitTracker,
  isExpected,
} from '../../src/services/exitWatch';
import {
  hasEnvValues,
  lastRunPreset,
  normalizePreset,
  presetNames,
  readPresets,
} from '../../src/services/runPresets';
import {VOLUME_HELPER_LABEL} from '../../src/services/volumeFs';
import {matchesFilter} from '../../src/utils/filter';

function container(
  id: string,
  overrides: Partial<ContainerSummary> = {},
): ContainerSummary {
  return {
    id,
    image: 'docker.io/library/ubuntu:latest',
    state: 'running',
    command: 'sleep',
    networks: [],
    ports: [],
    publishedPorts: [],
    mounts: [],
    labels: {},
    builder: false,
    ...overrides,
  };
}

describe('exit notifications', () => {
  it('reads the containers a command stops from its arguments', () => {
    assert.deepStrictEqual(expectedStops(['stop', 'web', 'db']), ['web', 'db']);
    assert.deepStrictEqual(expectedStops(['delete', '--force', 'web']), [
      'web',
    ]);
    assert.deepStrictEqual(expectedStops(['kill', 'web']), ['web']);
    assert.strictEqual(expectedStops(['stop', '--all']), 'all');
    assert.strictEqual(expectedStops(['system', 'stop']), 'all');
    // Commands that stop nothing
    assert.strictEqual(expectedStops(['start', 'web']), undefined);
    assert.strictEqual(expectedStops(['system', 'start']), undefined);
    assert.strictEqual(expectedStops(['volume', 'delete', 'data']), undefined);
    assert.strictEqual(expectedStops(['image', 'delete', 'web']), undefined);
  });

  it('reports a container that stops or goes away, but not on the first poll', () => {
    const tracker = new ExitTracker();
    assert.deepStrictEqual(
      tracker.observe([container('web'), container('job')]),
      [],
    );
    const events = tracker.observe([container('web', {state: 'stopped'})]);
    assert.deepStrictEqual(
      events.map(e => [e.container.id, e.removed]),
      [
        ['web', false],
        ['job', true],
      ],
    );
    // Reported once; a container that was never seen running is not reported either
    assert.deepStrictEqual(
      tracker.observe([
        container('web', {state: 'stopped'}),
        container('old', {state: 'stopped'}),
      ]),
      [],
    );
  });

  it('leaves out the stops the extension asked for, for a while', () => {
    const tracker = new ExitTracker();
    tracker.observe([container('web'), container('db')], 0);
    tracker.expect(['web'], 1_000);
    assert.deepStrictEqual(
      tracker
        .observe([container('web', {state: 'stopped'}), container('db')], 5_000)
        .map(e => e.container.id),
      [],
    );
    // Started again and stopped on its own long after: reported
    tracker.observe([container('web'), container('db')], 10_000);
    assert.deepStrictEqual(
      tracker
        .observe(
          [container('web', {state: 'stopped'}), container('db')],
          10 * 60_000,
        )
        .map(e => e.container.id),
      ['web'],
    );
    // `system stop` and `stop --all` expect every container
    tracker.observe([container('web'), container('db')], 11 * 60_000);
    tracker.expect('all', 11 * 60_000);
    assert.deepStrictEqual(tracker.observe([], 11 * 60_000 + 5_000), []);
  });

  it('ignores the builder and volume helpers, and takes stock again after a reset', () => {
    const tracker = new ExitTracker();
    tracker.observe([
      container('buildkit', {builder: true}),
      container('helper', {labels: {[VOLUME_HELPER_LABEL]: 'data'}}),
      container('web'),
    ]);
    assert.deepStrictEqual(
      tracker.observe([container('web')]).map(e => e.container.id),
      [],
    );
    // The service stopped: its containers did not stop on their own
    tracker.reset();
    assert.deepStrictEqual(tracker.observe([]), []);
    assert.deepStrictEqual(tracker.observe([container('web')]), []);
  });
});

describe('expected stops shared between windows', () => {
  it('tells the other windows which stops were asked for, until they expire', () => {
    const minute = 60_000;
    let shared = addExpected(undefined, ['web'], 0);
    assert.ok(isExpected(shared, 'web', minute));
    assert.ok(!isExpected(shared, 'db', minute));
    assert.ok(!isExpected(shared, 'web', 3 * minute));
    // Expired entries go when the file is written again
    shared = addExpected(shared, ['db'], 5 * minute);
    assert.deepStrictEqual(Object.keys(shared.ids), ['db']);
    // `system stop` expects everything
    shared = addExpected(shared, 'all', 5 * minute);
    assert.ok(isExpected(shared, 'anything', 6 * minute));
    assert.ok(!isExpected(shared, 'anything', 8 * minute));
    // Whatever the file holds, it is read without throwing
    for (const broken of [
      undefined,
      null,
      'text',
      [],
      {ids: 'x'},
      {ids: {a: 'b'}},
    ]) {
      assert.ok(!isExpected(broken, 'web', 0));
      assert.deepStrictEqual(addExpected(broken, [], 0), {all: 0, ids: {}});
    }
  });

  it('passes every expected stop on', () => {
    const tracker = new ExitTracker();
    const told: unknown[] = [];
    tracker.onExpect = ids => told.push(ids);
    tracker.expect(['web']);
    tracker.expect('all');
    assert.deepStrictEqual(told, [['web'], 'all']);
  });
});

describe('start with the workspace', () => {
  it('starts the listed containers that are not running and drops deleted ones', () => {
    const plan = autoStartPlan(
      ['db', 'web', 'gone', 'db'],
      [
        container('db', {state: 'stopped'}),
        container('web'),
        container('other', {state: 'stopped'}),
      ],
    );
    assert.deepStrictEqual(
      plan.start.map(c => c.id),
      ['db'],
    );
    assert.deepStrictEqual(plan.missing, ['gone']);
  });

  it('adds and removes containers without duplicates', () => {
    assert.deepStrictEqual(withAutoStart(['web'], ['db', 'web'], true), [
      'db',
      'web',
    ]);
    assert.deepStrictEqual(withAutoStart(['db', 'web'], ['web', 'x'], false), [
      'db',
    ]);
  });
});

describe('view filter', () => {
  it('needs every word in some field, ignoring case', () => {
    const fields = ['web-1', 'docker.io/library/NGINX:latest', 'running'];
    assert.ok(matchesFilter(fields, ''));
    assert.ok(matchesFilter(fields, 'nginx'));
    assert.ok(matchesFilter(fields, '  Nginx  RUNNING '));
    assert.ok(!matchesFilter(fields, 'nginx stopped'));
    // A word does not span two fields
    assert.ok(!matchesFilter(['web', 'db'], 'webdb'));
    assert.ok(matchesFilter(['a', undefined, 'team=web'], 'team=web'));
  });
});

describe('run presets', () => {
  it('completes stored presets and drops what is not one', () => {
    assert.strictEqual(normalizePreset(undefined), undefined);
    assert.strictEqual(normalizePreset({command: 'x'}), undefined);
    assert.deepStrictEqual(
      normalizePreset({
        command: 'sleep 1',
        // An older version without shmSize, and a value of the wrong type
        settings: {env: ['A=1'], cpus: '2', memory: 4, ports: 'none'},
        run: {autoRemove: true},
      }),
      {
        command: 'sleep 1',
        settings: {...EMPTY_SETTINGS, env: ['A=1'], cpus: '2'},
        run: {autoRemove: true, initImage: ''},
      },
    );
    const store = readPresets({
      web: {settings: {}},
      api: {settings: {env: ['TOKEN']}},
      broken: 'text',
      ' ': {settings: {}},
    });
    assert.deepStrictEqual(presetNames(store), ['api', 'web']);
    assert.deepStrictEqual(readPresets(undefined), {});
    assert.deepStrictEqual(readPresets(['a']), {});
  });

  it('drops port rows that were left empty, which are stored as null', () => {
    const preset = normalizePreset({
      settings: {
        ports: [
          {
            hostAddress: '0.0.0.0',
            hostPort: 8080,
            containerPort: 80,
            proto: 'tcp',
          },
          {
            hostAddress: '0.0.0.0',
            hostPort: null,
            containerPort: null,
            proto: 'tcp',
          },
          'junk',
        ],
        mounts: [null, {kind: 'volume', source: 'data', destination: '/data'}],
        env: ['A=1', 7],
      },
    })!;
    assert.deepStrictEqual(preset.settings.ports, [
      {hostAddress: '0.0.0.0', hostPort: 8080, containerPort: 80, proto: 'tcp'},
    ]);
    assert.strictEqual(preset.settings.mounts.length, 1);
    assert.deepStrictEqual(preset.settings.env, ['A=1']);
  });

  it('remembers a run without the values of its environment variables', () => {
    const used = normalizePreset({
      command: 'serve',
      settings: {env: ['API_TOKEN=secret', 'HOME', 'MODE=prod'], cpus: '2'},
      run: {autoRemove: true},
    })!;
    const remembered = lastRunPreset(used);
    assert.deepStrictEqual(remembered.settings.env, ['HOME']);
    assert.strictEqual(remembered.settings.cpus, '2');
    assert.strictEqual(remembered.command, 'serve');
    assert.ok(remembered.run.autoRemove);
    // The preset itself is not changed
    assert.strictEqual(used.settings.env.length, 3);
  });

  it('knows when a preset stores environment variable values', () => {
    const preset = (env: string[]) => normalizePreset({settings: {env}})!;
    // A bare name takes its value from the Mac when the container runs
    assert.ok(!hasEnvValues(preset(['TOKEN'])));
    assert.ok(hasEnvValues(preset(['TOKEN', 'A=1'])));
  });
});
