import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';

import {
  K8S_GROUPS,
  K8S_KINDS,
  kindOf,
  labelSelector,
  parseK8sList,
  parseK8sNodes,
} from '../../src/services/k8s';

// Trimmed `kubectl get <resource> -A -o json` of a 1.7.1 `container cluster` (Kubernetes v1.35.5)
const fixture = (name: string) =>
  JSON.parse(
    fs.readFileSync(
      path.resolve(__dirname, '../../../test/fixtures', name),
      'utf8',
    ),
  );

const pod = (status: object, spec: object = {containers: [{name: 'app'}]}) => ({
  items: [{metadata: {name: 'p', namespace: 'default'}, spec, status}],
});

describe('k8s', () => {
  it('puts every kind in a group shown under the cluster', () => {
    for (const kind of K8S_KINDS) {
      assert.ok(K8S_GROUPS.includes(kind.group), kind.resource);
    }
    assert.strictEqual(kindOf('pods')?.label, 'Pods');
    assert.strictEqual(kindOf('nope'), undefined);
  });

  it('summarizes pods like kubectl get pods', () => {
    const items = parseK8sList('pods', fixture('k8s-pods.json'));
    assert.strictEqual(items.length, 10);
    const coredns = items.find(i => i.name.startsWith('coredns-'))!;
    assert.strictEqual(coredns.namespace, 'kube-system');
    assert.strictEqual(coredns.status, 'Running');
    assert.strictEqual(coredns.level, 'ok');
    assert.deepStrictEqual(coredns.details, ['1/1', '0 restarts']);
    assert.deepStrictEqual(coredns.containers, ['coredns']);
    // Sorted by namespace, then name
    const keys = items.map(i => `${i.namespace}/${i.name}`);
    assert.deepStrictEqual(keys, [...keys].sort());
  });

  it('shows the waiting reason and its severity', () => {
    const [crash] = parseK8sList(
      'pods',
      pod({
        phase: 'Running',
        containerStatuses: [
          {
            name: 'app',
            ready: false,
            restartCount: 4,
            state: {waiting: {reason: 'CrashLoopBackOff'}},
          },
        ],
      }),
    );
    assert.strictEqual(crash.status, 'CrashLoopBackOff');
    assert.strictEqual(crash.level, 'error');
    assert.deepStrictEqual(crash.details, ['0/1', '4 restarts']);

    const [pending] = parseK8sList('pods', pod({phase: 'Pending'}));
    assert.strictEqual(pending.status, 'Pending');
    assert.strictEqual(pending.level, 'warn');

    const [done] = parseK8sList(
      'pods',
      pod({
        phase: 'Succeeded',
        containerStatuses: [
          {
            name: 'app',
            ready: false,
            restartCount: 0,
            state: {terminated: {reason: 'Completed'}},
          },
        ],
      }),
    );
    assert.strictEqual(done.status, 'Succeeded');
    assert.strictEqual(done.level, 'none');
  });

  it('summarizes deployments, services and jobs', () => {
    const [coredns] = parseK8sList(
      'deployments',
      fixture('k8s-deployments.json'),
    );
    assert.strictEqual(coredns.status, '2/2');
    assert.strictEqual(coredns.level, 'ok');

    const services = parseK8sList('services', fixture('k8s-services.json'));
    const dns = services.find(s => s.name === 'kube-dns')!;
    assert.strictEqual(dns.status, 'ClusterIP');
    assert.match(dns.details[1], /53\/UDP/);

    const [job] = parseK8sList('jobs', {
      items: [
        {
          metadata: {name: 'j'},
          spec: {completions: 2},
          status: {succeeded: 1, failed: 1},
        },
      ],
    });
    assert.strictEqual(job.status, '1/2');
    assert.strictEqual(job.level, 'error');
  });

  it('lists events newest first, mixing second and microsecond times', () => {
    const events = parseK8sList('events', fixture('k8s-events.json'));
    assert.strictEqual(events[0].status, 'Starting');
    const times = events.map(e => Date.parse(e.createdAt!));
    assert.deepStrictEqual(
      times,
      [...times].sort((a, b) => b - a),
    );
    assert.ok(events.every(e => e.level === 'none'));
    assert.strictEqual(events[0].details[0], 'Node/e2e-cluster-worker-1');
    assert.strictEqual(
      parseK8sList('events', {items: [{type: 'Warning', reason: 'BackOff'}]})[0]
        .level,
      'warn',
    );
  });

  it('caps long lists', () => {
    const items = Array.from({length: 5}, (_, i) => ({
      metadata: {name: `cm${i}`, namespace: 'n'},
      data: {a: '1'},
    }));
    const listed = parseK8sList('configmaps', {items}, 3);
    assert.strictEqual(listed.length, 3);
    assert.deepStrictEqual(listed[0].details, ['1 key']);
  });

  it('reads node readiness and roles', () => {
    const nodes = parseK8sNodes(fixture('k8s-nodes.json'));
    const control = nodes.find(n => n.name === 'e2e-cluster')!;
    assert.strictEqual(control.ready, true);
    assert.strictEqual(control.status, 'Ready');
    assert.deepStrictEqual(control.roles, ['control-plane']);
    assert.strictEqual(control.kubeletVersion, 'v1.35.5');
    const [cordoned] = parseK8sNodes({
      items: [
        {
          metadata: {name: 'n'},
          spec: {unschedulable: true},
          status: {conditions: [{type: 'Ready', status: 'False'}]},
        },
      ],
    });
    assert.strictEqual(cordoned.status, 'NotReady,SchedulingDisabled');
    assert.strictEqual(cordoned.unschedulable, true);
    assert.strictEqual(control.unschedulable, false);
    assert.deepStrictEqual(parseK8sNodes(undefined), []);
  });

  it('names optional kinds with their API group, as kubectl api-resources -o name lists them', () => {
    const optional = K8S_KINDS.filter(k => k.optional);
    assert.ok(optional.length > 0);
    for (const kind of optional) {
      assert.match(kind.resource, /^[a-z]+\.[a-z0-9.-]+$/, kind.resource);
    }
    // Lens's Access Control section
    assert.deepStrictEqual(
      K8S_KINDS.filter(k => k.group === 'access').map(k => k.resource),
      [
        'serviceaccounts',
        'clusterroles',
        'roles',
        'clusterrolebindings',
        'rolebindings',
      ],
    );
    assert.deepStrictEqual(
      K8S_KINDS.map(k => k.resource).filter(
        (r, i, all) => all.indexOf(r) !== i,
      ),
      [],
    );
  });

  it('writes label selectors in kubectl -l syntax', () => {
    assert.strictEqual(
      labelSelector({
        matchLabels: {app: 'web', tier: 'front'},
        matchExpressions: [
          {key: 'env', operator: 'In', values: ['a', 'b']},
          {key: 'skip', operator: 'NotIn', values: ['x']},
          {key: 'has', operator: 'Exists'},
          {key: 'not', operator: 'DoesNotExist'},
        ],
      }),
      'app=web,tier=front,env in (a,b),skip notin (x),has,!not',
    );
    // An empty selector would select every pod
    assert.strictEqual(labelSelector({}), undefined);
    assert.strictEqual(labelSelector(undefined), undefined);
  });

  it('keeps the pod selector of workloads for their logs', () => {
    const [deployment] = parseK8sList('deployments', {
      items: [
        {
          metadata: {name: 'web', namespace: 'n'},
          spec: {replicas: 1, selector: {matchLabels: {app: 'web'}}},
          status: {readyReplicas: 1},
        },
      ],
    });
    assert.strictEqual(deployment.selector, 'app=web');
    const [rc] = parseK8sList('replicationcontrollers', {
      items: [
        {
          metadata: {name: 'rc', namespace: 'n'},
          spec: {replicas: 2, selector: {app: 'old'}},
          status: {readyReplicas: 1},
        },
      ],
    });
    assert.strictEqual(rc.selector, 'app=old');
    assert.strictEqual(rc.status, '1/2');
    assert.strictEqual(rc.level, 'warn');
  });

  it('keeps the ports of pods and services for port forwarding', () => {
    const [p] = parseK8sList(
      'pods',
      pod(
        {phase: 'Running'},
        {
          containers: [
            {name: 'a', ports: [{containerPort: 80, name: 'http'}]},
            {
              name: 'b',
              ports: [
                {containerPort: 80},
                {containerPort: 53, protocol: 'UDP'},
              ],
            },
          ],
        },
      ),
    );
    assert.deepStrictEqual(p.ports, [
      {port: 80, name: 'http', protocol: 'TCP'},
      {port: 53, name: undefined, protocol: 'UDP'},
    ]);
    const services = parseK8sList('services', fixture('k8s-services.json'));
    assert.ok(services.every(s => Array.isArray(s.ports)));
  });

  it('marks suspended CronJobs and Jobs', () => {
    const [cron] = parseK8sList('cronjobs', {
      items: [
        {metadata: {name: 'c'}, spec: {schedule: '* * * * *', suspend: true}},
      ],
    });
    assert.strictEqual(cron.suspended, true);
    assert.strictEqual(cron.status, 'Suspended');
    const [job] = parseK8sList('jobs', {
      items: [
        {
          metadata: {name: 'j'},
          spec: {
            completions: 1,
            suspend: true,
            selector: {matchLabels: {'controller-uid': 'u'}},
          },
          status: {},
        },
      ],
    });
    assert.strictEqual(job.suspended, true);
    assert.deepStrictEqual(job.details, ['Suspended']);
    assert.strictEqual(job.selector, 'controller-uid=u');
  });

  it('summarizes the Config, Network and Access Control kinds', () => {
    const one = (resource: string, obj: object) =>
      parseK8sList(resource, {
        items: [{metadata: {name: 'x', namespace: 'n'}, ...obj}],
      })[0];
    assert.deepStrictEqual(
      one('resourcequotas', {
        status: {hard: {pods: '10', cpu: '2'}, used: {pods: '3'}},
      }).details,
      ['cpu 0/2', 'pods 3/10'],
    );
    const hpa = one('horizontalpodautoscalers', {
      spec: {scaleTargetRef: {kind: 'Deployment', name: 'web'}, maxReplicas: 5},
      status: {
        currentReplicas: 2,
        desiredReplicas: 3,
        conditions: [{type: 'ScalingActive', status: 'False'}],
      },
    });
    assert.strictEqual(hpa.status, '2/3');
    assert.strictEqual(hpa.level, 'warn');
    assert.deepStrictEqual(hpa.details, ['Deployment/web', 'min 1', 'max 5']);
    const pdb = one('poddisruptionbudgets', {
      spec: {minAvailable: 1},
      status: {currentHealthy: 2, desiredHealthy: 1, disruptionsAllowed: 1},
    });
    assert.strictEqual(pdb.level, 'ok');
    assert.deepStrictEqual(pdb.details, [
      'min available 1',
      '1 allowed disruption',
    ]);
    assert.deepStrictEqual(
      one('endpoints', {
        subsets: [
          {
            addresses: [{ip: '10.0.0.1'}, {ip: '10.0.0.2'}],
            ports: [{port: 80}],
            notReadyAddresses: [{ip: '10.0.0.3'}],
          },
        ],
      }).details,
      ['10.0.0.1:80, 10.0.0.2:80', '1 not ready'],
    );
    assert.deepStrictEqual(
      one('endpointslices', {
        addressType: 'IPv4',
        endpoints: [{conditions: {ready: true}}, {conditions: {ready: false}}],
        ports: [{port: 443, protocol: 'TCP'}],
      }).details,
      ['1/2 ready', '443/TCP'],
    );
    assert.deepStrictEqual(
      one('networkpolicies', {
        spec: {policyTypes: ['Ingress'], podSelector: {}},
      }).details,
      ['Ingress', 'all pods'],
    );
    assert.deepStrictEqual(one('clusterroles', {rules: [{}, {}]}).details, [
      '2 rules',
    ]);
    assert.deepStrictEqual(one('clusterroles', {aggregationRule: {}}).details, [
      'aggregated',
    ]);
    const binding = one('rolebindings', {
      roleRef: {kind: 'ClusterRole', name: 'view'},
      subjects: [
        {kind: 'ServiceAccount', name: 'sa', namespace: 'n'},
        {kind: 'User', name: 'u'},
        {kind: 'Group', name: 'g'},
      ],
    });
    assert.strictEqual(binding.status, 'ClusterRole/view');
    assert.deepStrictEqual(binding.details, ['ServiceAccount/n/sa, User/u +1']);
    assert.deepStrictEqual(
      one('mutatingwebhookconfigurations', {webhooks: [{}]}).details,
      ['1 webhook'],
    );
    assert.strictEqual(
      one('priorityclasses', {value: 1000, globalDefault: true}).status,
      'default',
    );
  });
});
