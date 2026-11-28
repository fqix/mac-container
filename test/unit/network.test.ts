import * as assert from 'assert';

import {networkCreateArgs, parseLabels} from '../../src/services/network';
import {parseNetworks} from '../../src/utils/parse';

describe('network create', () => {
  it('passes the subnets, host-only mode and labels', () => {
    assert.deepStrictEqual(
      networkCreateArgs({
        name: 'backend',
        subnet: '192.168.100.0/24',
        subnetV6: 'fd00:100::/64',
        internal: true,
        labels: ['team=web', 'env=dev'],
      }),
      [
        'network',
        'create',
        '--subnet',
        '192.168.100.0/24',
        '--subnet-v6',
        'fd00:100::/64',
        '--internal',
        '--label',
        'team=web',
        '--label',
        'env=dev',
        'backend',
      ],
    );
    assert.deepStrictEqual(networkCreateArgs({name: 'n'}), [
      'network',
      'create',
      'n',
    ]);
  });

  it('reads labels typed with spaces or commas', () => {
    assert.deepStrictEqual(parseLabels('team=web, env=dev'), [
      'team=web',
      'env=dev',
    ]);
    assert.deepStrictEqual(parseLabels(''), []);
    assert.deepStrictEqual(parseLabels('a.b/c=1 empty='), [
      'a.b/c=1',
      'empty=',
    ]);
    assert.strictEqual(parseLabels('team'), undefined);
    assert.strictEqual(parseLabels('=x'), undefined);
  });

  it('reads the mode and the user labels of a network', () => {
    // As `network list --format json` printed it for `--internal --label purpose=e2e` (container 1.7.1)
    const [network] = parseNetworks([
      {
        configuration: {
          ipv6Subnet: 'fd00:211::/64',
          labels: {
            purpose: 'e2e',
            'com.apple.container.resource.role': 'builtin',
          },
          mode: 'hostOnly',
          name: 'n',
        },
        id: 'n',
        status: {ipv4Subnet: '192.168.211.0/24', ipv6Subnet: 'fd00:211::1/64'},
      },
    ]);
    assert.strictEqual(network.mode, 'hostOnly');
    assert.deepStrictEqual(network.labels, {purpose: 'e2e'});
    assert.ok(network.builtin);
  });
});
