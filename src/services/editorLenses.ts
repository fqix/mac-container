// Where the editor shows actions above the code of Dockerfiles, compose files and Kubernetes manifests. No vscode
// dependency.

/** Line of the first match of `pattern`, which must be anchored with ^ and have the m flag */
function lineOf(text: string, pattern: RegExp): number | undefined {
  const match = pattern.exec(text);
  return match ? text.slice(0, match.index).split('\n').length - 1 : undefined;
}

/** The first FROM of a Dockerfile */
export function dockerfileLensLine(text: string): number | undefined {
  return lineOf(text, /^[ \t]*FROM[ \t]+\S/im);
}

/** The top-level services of a compose file */
export function composeLensLine(text: string): number | undefined {
  return lineOf(text, /^services[ \t]*:/m);
}

/**
 * What only a Helm template has. Other double braces are plain text in valid manifests, e.g. in Prometheus rules
 * ({{ $labels.instance }}), Argo Workflows ({{inputs.parameters.name}}) and Grafana dashboards ({{pod}}).
 */
const HELM_TEMPLATE =
  /\{\{-?\s*(?:\/\*|[$(]*\.(?:Values|Release|Chart|Capabilities|Files|Template)\b|(?:include|template|tpl|define|block|if|else|with|range|end|toYaml|required|default|quote)\b)/;

/**
 * The first line of the first Kubernetes object `kubectl apply` can take: a YAML document with a top-level apiVersion
 * and kind. Helm templates are not YAML yet, and a kustomization is applied by directory, so neither counts.
 */
export function manifestLensLine(text: string): number | undefined {
  if (HELM_TEMPLATE.test(text)) {
    return undefined;
  }
  let start = 0;
  for (const document of text.split(/^---.*$/m)) {
    const apiVersion = /^apiVersion[ \t]*:[ \t]*["']?([^\s"'#]+)/m.exec(
      document,
    );
    const kind = /^kind[ \t]*:[ \t]*[^\s#]/m.exec(document);
    if (
      apiVersion &&
      kind &&
      !apiVersion[1].startsWith('kustomize.config.k8s.io/')
    ) {
      const first = Math.min(apiVersion.index, kind.index);
      return start + document.slice(0, first).split('\n').length - 1;
    }
    start += document.split('\n').length - 1;
  }
  return undefined;
}
