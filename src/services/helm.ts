// Helm releases and charts of a cluster, like Lens's Helm section: arguments for the helm CLI and its JSON output
// mapped for the tree. No vscode dependency.

import type {K8sLevel} from './k8s';
import {runProcess, type KubeTarget} from './kubectl';

/** A release as `helm list -o json` prints it */
export interface HelmRelease {
  name: string;
  namespace: string;
  revision: number;
  /** ISO time, when helm's time could be read */
  updated?: string;
  status: string;
  /** Chart name and version, e.g. nginx-15.1.0 */
  chart: string;
  appVersion?: string;
  level: K8sLevel;
}

/** A revision of a release, from `helm history -o json` */
export interface HelmRevision {
  revision: number;
  updated?: string;
  status: string;
  chart: string;
  appVersion?: string;
  description?: string;
}

export interface HelmRepo {
  name: string;
  url: string;
}

/** A chart of a repository, from `helm search repo -o json` */
export interface HelmChart {
  /** <repo>/<chart> */
  name: string;
  version: string;
  appVersion?: string;
  description?: string;
}

type Json = Record<string, any>;

const list = (value: unknown): Json[] =>
  Array.isArray(value) ? (value as Json[]) : [];

const parse = (text: string): unknown => (text.trim() ? JSON.parse(text) : []);

/** The cluster arguments of every helm call: helm takes --kube-context, not kubectl's --context */
export function helmArgs(target: KubeTarget, args: string[]): string[] {
  return [
    '--kubeconfig',
    target.kubeconfig,
    '--kube-context',
    target.context,
    ...args,
  ];
}

/** Runs helm with execFile (no shell); errors name the command without the kubeconfig arguments */
export function runHelm(
  executable: string,
  target: KubeTarget,
  args: string[],
  options: {timeoutMs?: number; input?: string} = {},
): Promise<string> {
  return runProcess(executable, helmArgs(target, args), {
    ...options,
    shown: args,
    program: 'helm',
  });
}

/**
 * helm prints times as Go's time.String(), e.g. `2025-01-02 03:04:05.123456 +0800 CST`; JSON output of newer
 * versions uses RFC 3339. Returns an ISO time, or undefined when neither.
 */
export function helmTime(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value) {
    return undefined;
  }
  const go =
    /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(\.\d+)? ([+-])(\d{2})(\d{2})\b/.exec(
      value,
    );
  const iso = go
    ? `${go[1]}T${go[2]}${(go[3] ?? '').slice(0, 4)}${go[4]}${go[5]}:${go[6]}`
    : value;
  return Number.isNaN(Date.parse(iso))
    ? undefined
    : new Date(iso).toISOString();
}

/** deployed: ok, failed: error, pending-* or uninstalling: warn, superseded or uninstalled: none */
export function releaseLevel(status: string): K8sLevel {
  if (status === 'deployed') {
    return 'ok';
  }
  if (status === 'failed') {
    return 'error';
  }
  if (status.startsWith('pending') || status === 'uninstalling') {
    return 'warn';
  }
  return 'none';
}

/** `helm list -o json`, sorted by namespace and name */
export function parseHelmReleases(text: string): HelmRelease[] {
  return list(parse(text))
    .map(r => {
      const status = String(r.status ?? 'unknown');
      return {
        name: String(r.name ?? ''),
        namespace: String(r.namespace ?? ''),
        revision: Number(r.revision) || 0,
        updated: helmTime(r.updated),
        status,
        chart: String(r.chart ?? ''),
        appVersion: r.app_version ? String(r.app_version) : undefined,
        level: releaseLevel(status),
      };
    })
    .sort(
      (a, b) =>
        a.namespace.localeCompare(b.namespace) || a.name.localeCompare(b.name),
    );
}

/** `helm history -o json`, newest revision first */
export function parseHelmHistory(text: string): HelmRevision[] {
  return list(parse(text))
    .map(r => ({
      revision: Number(r.revision) || 0,
      updated: helmTime(r.updated),
      status: String(r.status ?? 'unknown'),
      chart: String(r.chart ?? ''),
      appVersion: r.app_version ? String(r.app_version) : undefined,
      description: r.description ? String(r.description) : undefined,
    }))
    .sort((a, b) => b.revision - a.revision);
}

/** `helm repo list -o json`; helm fails with "no repositories to show" when there are none */
export function parseHelmRepos(text: string): HelmRepo[] {
  return list(parse(text))
    .map(r => ({name: String(r.name ?? ''), url: String(r.url ?? '')}))
    .filter(r => r.name)
    .sort((a, b) => a.name.localeCompare(b.name));
}

export const isNoReposError = (error: unknown): boolean =>
  error instanceof Error && /no repositories/i.test(error.message);

/** `helm search repo <repo>/ -o json`: the charts of `repo` only, sorted by name */
export function parseHelmCharts(text: string, repo: string): HelmChart[] {
  return list(parse(text))
    .map(c => ({
      name: String(c.name ?? ''),
      version: String(c.version ?? ''),
      appVersion: c.app_version ? String(c.app_version) : undefined,
      description: c.description ? String(c.description) : undefined,
    }))
    .filter(c => c.name.startsWith(`${repo}/`))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** A release name helm accepts: a DNS-1123 subdomain of at most 53 characters */
export function isReleaseName(name: string): boolean {
  return (
    name.length <= 53 &&
    /^[a-z0-9]([-a-z0-9]*[a-z0-9])?(\.[a-z0-9]([-a-z0-9]*[a-z0-9])?)*$/.test(
      name,
    )
  );
}

/**
 * Chart name and version of a release's `chart` column, e.g. `ingress-nginx-4.11.3` or `app-1.0.0-rc.1`: helm joins
 * them with a hyphen, so the version starts at the first hyphen followed by a semantic version
 */
export function parseChartRef(
  chart: string,
): {name: string; version: string} | undefined {
  const match = /^(.+?)-(v?\d+\.\d+\.\d+(?:[-+].*)?)$/.exec(chart);
  return match ? {name: match[1], version: match[2]} : undefined;
}

/** The versions of chart `name` in every repository, from `helm search repo <name> --versions -o json` */
export function chartVersions(text: string, name: string): HelmChart[] {
  return list(parse(text))
    .map(c => ({
      name: String(c.name ?? ''),
      version: String(c.version ?? ''),
      appVersion: c.app_version ? String(c.app_version) : undefined,
      description: c.description ? String(c.description) : undefined,
    }))
    .filter(c => c.name.endsWith(`/${name}`));
}
