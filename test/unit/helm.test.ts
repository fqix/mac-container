import * as assert from 'assert';

import {
  chartVersions,
  helmArgs,
  helmTime,
  isReleaseName,
  parseChartRef,
  parseHelmCharts,
  parseHelmHistory,
  parseHelmReleases,
  parseHelmRepos,
  releaseLevel,
} from '../../src/services/helm';

describe('helm', () => {
  it('targets the cluster with --kube-context, not kubectl’s --context', () => {
    assert.deepStrictEqual(
      helmArgs({kubeconfig: '/k/dev.yaml', context: 'dev'}, ['list']),
      ['--kubeconfig', '/k/dev.yaml', '--kube-context', 'dev', 'list'],
    );
  });

  it('reads Go and RFC 3339 times', () => {
    assert.strictEqual(
      helmTime('2025-01-02 03:04:05.123456789 +0800 CST'),
      '2025-01-01T19:04:05.123Z',
    );
    assert.strictEqual(
      helmTime('2025-01-02 03:04:05 +0000 UTC'),
      '2025-01-02T03:04:05.000Z',
    );
    assert.strictEqual(
      helmTime('2025-01-02T03:04:05.5+02:00'),
      '2025-01-02T01:04:05.500Z',
    );
    assert.strictEqual(helmTime('soon'), undefined);
    assert.strictEqual(helmTime(undefined), undefined);
  });

  it('lists releases with their health', () => {
    const releases = parseHelmReleases(
      JSON.stringify([
        {
          name: 'web',
          namespace: 'b',
          revision: '3',
          updated: '2025-01-02 03:04:05.1 +0000 UTC',
          status: 'deployed',
          chart: 'nginx-15.1.0',
          app_version: '1.25.3',
        },
        {
          name: 'db',
          namespace: 'a',
          revision: '1',
          status: 'failed',
          chart: 'pg-1.0.0',
        },
        {
          name: 'q',
          namespace: 'b',
          revision: '2',
          status: 'pending-upgrade',
          chart: 'q-0.1.0',
        },
      ]),
    );
    assert.deepStrictEqual(
      releases.map(r => `${r.namespace}/${r.name}:${r.level}`),
      ['a/db:error', 'b/q:warn', 'b/web:ok'],
    );
    assert.strictEqual(releases[2].revision, 3);
    assert.strictEqual(releases[2].appVersion, '1.25.3');
    assert.strictEqual(releases[2].updated, '2025-01-02T03:04:05.100Z');
    assert.deepStrictEqual(parseHelmReleases(''), []);
    assert.strictEqual(releaseLevel('superseded'), 'none');
    assert.strictEqual(releaseLevel('uninstalling'), 'warn');
  });

  it('orders the history newest first', () => {
    const history = parseHelmHistory(
      JSON.stringify([
        {
          revision: 1,
          status: 'superseded',
          chart: 'nginx-1.0.0',
          description: 'Install complete',
        },
        {
          revision: 2,
          status: 'deployed',
          chart: 'nginx-1.1.0',
          description: 'Upgrade complete',
        },
      ]),
    );
    assert.deepStrictEqual(
      history.map(r => r.revision),
      [2, 1],
    );
    assert.strictEqual(history[1].description, 'Install complete');
  });

  it('lists repositories and the charts of one repository', () => {
    assert.deepStrictEqual(
      parseHelmRepos(
        JSON.stringify([
          {name: 'z', url: 'https://z'},
          {name: 'a', url: 'https://a'},
        ]),
      ).map(r => r.name),
      ['a', 'z'],
    );
    const charts = parseHelmCharts(
      JSON.stringify([
        {
          name: 'bitnami/redis',
          version: '1.0.0',
          app_version: '7',
          description: 'Redis',
        },
        {name: 'other/bitnami-thing', version: '1'},
        {name: 'bitnami/nginx', version: '2.0.0'},
      ]),
      'bitnami',
    );
    assert.deepStrictEqual(
      charts.map(c => c.name),
      ['bitnami/nginx', 'bitnami/redis'],
    );
  });

  it('splits the chart column into name and version', () => {
    assert.deepStrictEqual(parseChartRef('ingress-nginx-4.11.3'), {
      name: 'ingress-nginx',
      version: '4.11.3',
    });
    assert.deepStrictEqual(parseChartRef('my-app-1.0.0-rc.1'), {
      name: 'my-app',
      version: '1.0.0-rc.1',
    });
    assert.deepStrictEqual(parseChartRef('x-v2.0.0+build'), {
      name: 'x',
      version: 'v2.0.0+build',
    });
    assert.strictEqual(parseChartRef('no-version'), undefined);
  });

  it('keeps only the versions of exactly that chart', () => {
    const versions = chartVersions(
      JSON.stringify([
        {name: 'bitnami/nginx', version: '2.0.0'},
        {name: 'bitnami/nginx-ingress-controller', version: '1.0.0'},
        {name: 'other/nginx', version: '1.0.0'},
      ]),
      'nginx',
    );
    assert.deepStrictEqual(
      versions.map(v => `${v.name}@${v.version}`),
      ['bitnami/nginx@2.0.0', 'other/nginx@1.0.0'],
    );
  });

  it('accepts the release names helm accepts', () => {
    for (const ok of ['web', 'my-app.v2', 'a1']) {
      assert.ok(isReleaseName(ok), ok);
    }
    for (const bad of ['', 'Web', '-a', 'a-', 'a_b', 'x'.repeat(54)]) {
      assert.ok(!isReleaseName(bad), bad);
    }
  });
});
