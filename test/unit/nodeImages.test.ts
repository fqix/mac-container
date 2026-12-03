import * as assert from 'assert';

import {
  DEFAULT_NODE_IMAGE,
  fetchKindRelease,
  imageKubernetesVersion,
  isSupportedKubernetesVersion,
  looksLikeImageReference,
  parseKindRelease,
} from '../../src/services/nodeImages';

const digest = (n: number) => `sha256:${String(n).padStart(64, '0')}`;

// The shape of kind's release notes (v0.33.0)
const BODY = [
  'The default node image is now  `kindest/node:v1.37.0@' + digest(1) + '`.',
  '',
  'Images pre-built for this release:',
  '* v1.37.0: `kindest/node:v1.37.0@' + digest(1) + '`',
  '* v1.35.8: `kindest/node:v1.35.8@' + digest(3) + '`',
  '* v1.36.4: `kindest/node:v1.36.4@' + digest(2) + '`',
  '* v1.30.13: `kindest/node:v1.30.13@' + digest(4) + '`',
  '* broken: `kindest/node:v1.34.11@sha256:short`',
].join('\r\n');

describe('nodeImages', () => {
  it('reads the Kubernetes version from a node image reference', () => {
    assert.strictEqual(imageKubernetesVersion(DEFAULT_NODE_IMAGE), 'v1.35.5');
    assert.strictEqual(
      imageKubernetesVersion('kindest/node:v1.34.0'),
      'v1.34.0',
    );
    assert.strictEqual(
      imageKubernetesVersion('kindest/node:latest'),
      undefined,
    );
  });

  it('tells image references from typed version filters', () => {
    for (const text of [
      'kindest/node:v1.34.0',
      'my.registry:5000/node',
      'node@sha256:abc',
      'node:v1.34.0',
    ]) {
      assert.ok(looksLikeImageReference(text), text);
    }
    for (const text of ['', '1.34', 'v1.34.11', 'kindest node:v1']) {
      assert.ok(!looksLikeImageReference(text), text);
    }
  });

  it('supports Kubernetes v1.31 and later', () => {
    for (const version of ['v1.31.0', 'v1.35.5', '1.37.0', 'v1.36.0-rc.1']) {
      assert.ok(isSupportedKubernetesVersion(version), version);
    }
    for (const version of ['v1.30.13', 'v1.28.15', ' v1.9.0 ']) {
      assert.ok(!isSupportedKubernetesVersion(version), version);
    }
    // Not a version: left to kubeadm
    assert.ok(isSupportedKubernetesVersion('latest'));
  });

  it('lists the supported images of a kind release, newest first', () => {
    assert.deepStrictEqual(
      parseKindRelease({tag_name: 'v0.33.0', body: BODY}),
      {
        tag: 'v0.33.0',
        images: [
          {
            version: 'v1.37.0',
            image: `docker.io/kindest/node:v1.37.0@${digest(1)}`,
          },
          {
            version: 'v1.36.4',
            image: `docker.io/kindest/node:v1.36.4@${digest(2)}`,
          },
          {
            version: 'v1.35.8',
            image: `docker.io/kindest/node:v1.35.8@${digest(3)}`,
          },
        ],
      },
    );
    assert.throws(() => parseKindRelease({message: 'API rate limit exceeded'}));
  });

  it('fetches the latest kind release from GitHub', async () => {
    const requests: {url: string; init?: RequestInit}[] = [];
    const ok = (async (url: string, init?: RequestInit) => {
      requests.push({url, init});
      return new Response(JSON.stringify({tag_name: 'v0.33.0', body: BODY}));
    }) as unknown as typeof fetch;
    const release = await fetchKindRelease(1000, ok);
    assert.strictEqual(release.images.length, 3);
    assert.strictEqual(
      requests[0].url,
      'https://api.github.com/repos/kubernetes-sigs/kind/releases/latest',
    );
    // GitHub rejects requests without a User-Agent
    assert.ok(
      (requests[0].init?.headers as Record<string, string>)['User-Agent'],
    );
    const failing = (async () =>
      new Response('', {status: 403})) as unknown as typeof fetch;
    await assert.rejects(fetchKindRelease(1000, failing), /HTTP 403/);
  });
});
