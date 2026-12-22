import * as assert from 'assert';

import {
  composeLensLine,
  dockerfileLensLine,
  manifestLensLine,
} from '../../src/services/editorLenses';

describe('editorLenses', () => {
  it('finds the first FROM of a Dockerfile', () => {
    assert.strictEqual(
      dockerfileLensLine(
        '# syntax=docker/dockerfile:1\r\nARG V=1\r\nfrom a:$V AS b\r\nFROM b\r\n',
      ),
      2,
    );
    assert.strictEqual(dockerfileLensLine('# FROM alpine\nRUN x\n'), undefined);
    assert.strictEqual(dockerfileLensLine(''), undefined);
  });

  it('finds the top-level services of a compose file', () => {
    assert.strictEqual(composeLensLine('name: app\n\nservices:\n  a: {}\n'), 2);
    assert.strictEqual(
      composeLensLine('x:\n  services:\n    a: {}\n'),
      undefined,
    );
  });

  it('finds the first Kubernetes object of a manifest', () => {
    const pod = 'apiVersion: v1\nkind: Pod\nmetadata:\n  name: a\n';
    assert.strictEqual(manifestLensLine(pod), 0);
    assert.strictEqual(manifestLensLine(`# license\n---\n# a pod\n${pod}`), 3);
    assert.strictEqual(manifestLensLine(`a: 1\n---\n${pod}---\n${pod}`), 2);
    assert.strictEqual(
      manifestLensLine('kind: "Pod"\r\napiVersion: "v1"\r\n'),
      0,
    );
  });

  it('takes manifests with double braces that are not Helm templates', () => {
    for (const value of [
      '{{ $labels.instance }} is down',
      '{{inputs.parameters.name}}',
      '{{pod}}',
      '{{ .Name }}',
    ]) {
      const text = `apiVersion: v1\nkind: X\nmetadata:\n  a: "${value}"\n`;
      assert.strictEqual(manifestLensLine(text), 0, value);
    }
  });

  it('leaves out YAML that kubectl apply cannot take', () => {
    for (const text of [
      '',
      'kind: Pod\n',
      'apiVersion: v1\nkind:\n',
      // Of two different documents
      'apiVersion: v1\n---\nkind: Pod\n',
      // Nested, as in a CI file
      'job:\n  apiVersion: v1\n  kind: Pod\n',
      'apiVersion: v1\nkind: Pod\nmetadata:\n  name: {{ .Release.Name }}\n',
      '{{- if $.Values.on }}\napiVersion: v1\nkind: Pod\n{{- end }}\n',
      'apiVersion: v1\nkind: Pod\nspec:\n  {{- toYaml .x | nindent 2 }}\n',
      'apiVersion: kustomize.config.k8s.io/v1beta1\nkind: Kustomization\n',
    ]) {
      assert.strictEqual(manifestLensLine(text), undefined, text);
    }
  });
});
