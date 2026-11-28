// `container network create` arguments (container 1.7.1). No vscode dependency.

export interface NetworkCreateOptions {
  name: string;
  /** e.g. 192.168.100.0/24; empty lets the CLI pick one */
  subnet?: string;
  /** e.g. fd00:100::/64; empty lets the CLI pick one */
  subnetV6?: string;
  /** Host-only (`--internal`, mode hostOnly): only this Mac and the containers on the network, no outside access */
  internal?: boolean;
  /** KEY=VALUE */
  labels?: string[];
}

export function networkCreateArgs(options: NetworkCreateOptions): string[] {
  return [
    'network',
    'create',
    ...(options.subnet ? ['--subnet', options.subnet] : []),
    ...(options.subnetV6 ? ['--subnet-v6', options.subnetV6] : []),
    ...(options.internal ? ['--internal'] : []),
    ...(options.labels ?? []).flatMap(label => ['--label', label]),
    options.name,
  ];
}

/**
 * Labels typed as `KEY=VALUE` separated by commas or spaces; undefined when one of them is not KEY=VALUE. The values
 * themselves cannot contain commas or spaces this way.
 */
export function parseLabels(text: string): string[] | undefined {
  const labels = text.split(/[\s,]+/).filter(Boolean);
  return labels.every(label => /^[A-Za-z0-9][A-Za-z0-9_.\/-]*=\S*$/.test(label))
    ? labels
    : undefined;
}
