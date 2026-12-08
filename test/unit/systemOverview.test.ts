import * as assert from 'assert';

import {
  percentOf,
  reclaimTargets,
  trimmableBytes,
} from '../../src/services/systemOverview';
import {VOLUME_HELPER_LABEL} from '../../src/services/volumeFs';
import type {ContainerSummary, DiskUsage} from '../../src/models/types';

describe('systemOverview', () => {
  it('computes a clamped percentage', () => {
    assert.strictEqual(percentOf(1, 4), 25);
    assert.strictEqual(percentOf(5, 0), 0);
    assert.strictEqual(percentOf(8, 4), 100);
    assert.strictEqual(percentOf(-1, 4), 0);
  });

  it('reclaims space only in running containers, not the builder or volume helpers', () => {
    const c = (
      id: string,
      state: string,
      builder = false,
      labels: Record<string, string> = {},
    ) => ({id, state, builder, labels}) as ContainerSummary;
    assert.deepStrictEqual(
      reclaimTargets([
        c('web', 'running'),
        c('old', 'stopped'),
        c('buildkit', 'running', true),
        c('act-vol-data-1', 'running', false, {[VOLUME_HELPER_LABEL]: 'data'}),
      ]),
      ['web'],
    );
    const entry = (sizeBytes: number) => ({
      total: 1,
      active: 1,
      sizeBytes,
      reclaimableBytes: 0,
    });
    const usage: DiskUsage = {
      images: entry(1000),
      containers: entry(20),
      volumes: entry(3),
    };
    // Images are not trimmed
    assert.strictEqual(trimmableBytes(usage), 23);
  });
});
