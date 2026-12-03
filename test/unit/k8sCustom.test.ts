import * as assert from 'assert';

import {parseK8sList} from '../../src/services/k8s';
import {
  customTemplate,
  groupCustomKinds,
  isCustomKind,
  jsonPathValues,
  parseCrds,
  summarizeCustom,
} from '../../src/services/k8sCustom';

const crd = (
  group: string,
  kind: string,
  plural: string,
  scope: string,
  versions: Record<string, unknown>[],
) => ({
  metadata: {name: `${plural}.${group}`},
  spec: {group, names: {kind, plural}, scope, versions},
  status: {conditions: [{type: 'Established', status: 'True'}]},
});

const CRDS = {
  items: [
    crd('trainer.kubeflow.org', 'TrainJob', 'trainjobs', 'Namespaced', [
      {name: 'v1alpha1', served: true, storage: false},
      {
        name: 'v1',
        served: true,
        storage: true,
        additionalPrinterColumns: [
          {
            name: 'State',
            type: 'string',
            jsonPath: '.status.conditions[?(@.type=="Complete")].status',
          },
          {name: 'Wide', type: 'string', jsonPath: '.spec.x', priority: 1},
          {name: 'Age', type: 'date', jsonPath: '.metadata.creationTimestamp'},
        ],
      },
    ]),
    crd('cert-manager.io', 'ClusterIssuer', 'clusterissuers', 'Cluster', [
      {name: 'v1', served: true, storage: true},
    ]),
    crd('cert-manager.io', 'Certificate', 'certificates', 'Namespaced', [
      {name: 'v1', served: true, storage: true},
    ]),
    {metadata: {name: 'broken'}, spec: {group: 'x.io'}},
  ],
};

describe('k8sCustom', () => {
  it('reads the kinds of custom resource definitions', () => {
    const kinds = parseCrds(CRDS);
    assert.deepStrictEqual(
      kinds.map(k => [k.resource, k.kind, k.namespaced, k.storageVersion]),
      [
        ['certificates.cert-manager.io', 'Certificate', true, 'v1'],
        ['clusterissuers.cert-manager.io', 'ClusterIssuer', false, 'v1'],
        ['trainjobs.trainer.kubeflow.org', 'TrainJob', true, 'v1'],
      ],
    );
    const trainJob = kinds[2];
    assert.ok(isCustomKind(trainJob));
    // priority 1 columns are -o wide only
    assert.deepStrictEqual(
      trainJob.columns.v1.map(c => c.name),
      ['State', 'Age'],
    );
    assert.deepStrictEqual(trainJob.columns.v1alpha1, []);
    assert.deepStrictEqual(
      groupCustomKinds(kinds).map(([group, ks]) => [group, ks.length]),
      [
        ['cert-manager.io', 2],
        ['trainer.kubeflow.org', 1],
      ],
    );
  });

  it('lists the definitions themselves', () => {
    const [definition] = parseK8sList('customresourcedefinitions', {
      items: [CRDS.items[0]],
    });
    assert.strictEqual(definition.name, 'trainjobs.trainer.kubeflow.org');
    assert.strictEqual(definition.status, 'Namespaced');
    assert.strictEqual(definition.level, 'ok');
    assert.deepStrictEqual(definition.details, [
      'trainer.kubeflow.org',
      'v1alpha1, v1',
    ]);
  });

  it('evaluates the JSONPath subset of printer columns', () => {
    const obj = {
      spec: {replicas: 2, ports: [{port: 80}, {port: 443}]},
      status: {
        conditions: [
          {type: 'Ready', status: 'True', nested: {kind: 'a'}},
          {type: 'Synced', status: 'False', nested: {kind: 'b'}},
        ],
      },
    };
    assert.deepStrictEqual(jsonPathValues(obj, '.spec.replicas'), [2]);
    assert.deepStrictEqual(jsonPathValues(obj, '{.spec.ports[1].port}'), [443]);
    assert.deepStrictEqual(
      jsonPathValues(obj, '$.spec.ports[*].port'),
      [80, 443],
    );
    assert.deepStrictEqual(
      jsonPathValues(obj, `.status.conditions[?(@.type=='Synced')].status`),
      ['False'],
    );
    assert.deepStrictEqual(
      jsonPathValues(obj, '.status.conditions[?(@.nested.kind=="a")].type'),
      ['Ready'],
    );
    assert.deepStrictEqual(jsonPathValues(obj, '.spec.missing.deeper'), []);
    assert.deepStrictEqual(jsonPathValues(obj, '.spec.ports[5]'), []);
    // Outside the subset
    assert.deepStrictEqual(jsonPathValues(obj, '.spec.ports[0:1]'), []);
  });

  it('summarizes a custom resource by its Ready condition or phase and its columns', () => {
    const trainJob = parseCrds(CRDS)[2];
    const summary = summarizeCustom(trainJob, {
      apiVersion: 'trainer.kubeflow.org/v1',
      metadata: {creationTimestamp: '2026-01-01T00:00:00Z'},
      status: {
        conditions: [
          {type: 'Ready', status: 'False', reason: 'Pending'},
          {type: 'Complete', status: 'False'},
        ],
      },
    });
    assert.deepStrictEqual(summary, {
      status: 'Pending',
      level: 'warn',
      details: ['State: False'],
    });
    assert.deepStrictEqual(
      summarizeCustom(trainJob, {
        apiVersion: 'trainer.kubeflow.org/v1',
        status: {phase: 'Failed'},
      }),
      {status: 'Failed', level: 'error', details: []},
    );
    assert.deepStrictEqual(
      summarizeCustom(trainJob, {apiVersion: 'trainer.kubeflow.org/v1'}),
      {level: 'none', details: []},
    );
    // Through parseK8sList, as the view lists them
    const [item] = parseK8sList(
      trainJob.resource,
      {
        items: [
          {
            apiVersion: 'trainer.kubeflow.org/v1',
            metadata: {name: 'mnist', namespace: 'ml'},
            status: {conditions: [{type: 'Ready', status: 'True'}]},
          },
        ],
      },
      200,
      obj => summarizeCustom(trainJob, obj),
    );
    assert.deepStrictEqual(
      [item.resource, item.namespace, item.status, item.level],
      ['trainjobs.trainer.kubeflow.org', 'ml', 'Ready', 'ok'],
    );
  });

  it('formats date columns and leaves out the age in any spelling', () => {
    const [certificate] = parseCrds({
      items: [
        crd('cert-manager.io', 'Certificate', 'certificates', 'Namespaced', [
          {
            name: 'v1',
            served: true,
            storage: true,
            additionalPrinterColumns: [
              {
                name: 'Age',
                type: 'date',
                jsonPath: '{.metadata.creationTimestamp}',
              },
              {
                name: 'Age2',
                type: 'date',
                jsonPath: '$.metadata.creationTimestamp',
              },
              {name: 'Expires', type: 'date', jsonPath: '.status.notAfter'},
            ],
          },
        ]),
      ],
    });
    const obj = {
      apiVersion: 'cert-manager.io/v1',
      metadata: {creationTimestamp: '2026-01-01T00:00:00Z'},
      status: {notAfter: '2027-01-01T00:00:00Z'},
    };
    assert.deepStrictEqual(
      summarizeCustom(certificate, obj, iso => `age of ${iso}`).details,
      ['Expires: age of 2027-01-01T00:00:00Z'],
    );
    // Without a formatter the time is shown as it is
    assert.deepStrictEqual(summarizeCustom(certificate, obj).details, [
      'Expires: 2027-01-01T00:00:00Z',
    ]);
  });

  it('writes a manifest of a custom kind', () => {
    const [certificate, clusterIssuer] = parseCrds(CRDS);
    assert.strictEqual(
      customTemplate(certificate, 'dev'),
      'apiVersion: cert-manager.io/v1\nkind: Certificate\nmetadata:\n  name: \n  namespace: dev\nspec: {}\n',
    );
    assert.ok(!customTemplate(clusterIssuer, 'dev').includes('namespace'));
  });
});
