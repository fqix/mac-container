// Node images of Kubernetes clusters: the kindest/node images the latest kind release lists in its release notes,
// pinned by digest as kind asks. No vscode dependency.

/** The node image `container cluster create` 1.7.1 uses (ClusterHelper.nodeImage) */
export const DEFAULT_NODE_IMAGE =
  'docker.io/kindest/node:v1.35.5@sha256:ce977ae6d65918d0b58a5f8b5e940429c2ce42fa3a5619ec2bbc60b949c0ac95';

const REPOSITORY = 'docker.io/kindest/node';
const LATEST_RELEASE_URL =
  'https://api.github.com/repos/kubernetes-sigs/kind/releases/latest';

/**
 * Oldest Kubernetes minor version offered: the extension's kubeadm configuration is kubeadm.k8s.io/v1beta4, which
 * kubeadm reads since v1.31.
 */
export const MIN_KUBERNETES_MINOR = 31;

export interface NodeImage {
  /** e.g. v1.35.5 */
  version: string;
  /** Reference pinned by digest */
  image: string;
}

export interface KindRelease {
  /** kind version, e.g. v0.33.0 */
  tag: string;
  images: NodeImage[];
}

/** Whether typed text names an image (it has a repository path, a tag or a digest) rather than a version filter */
export function looksLikeImageReference(text: string): boolean {
  return /^[^\s]+$/.test(text) && /[/:@]/.test(text);
}

/** Kubernetes version of a node image reference, e.g. v1.35.5 */
export function imageKubernetesVersion(image: string): string | undefined {
  return /:(v\d+\.\d+\.\d+)(?:@|$)/.exec(image)?.[1];
}

/** [major, minor, patch] of a version such as v1.35.5 or v1.35.5-rc.1, ignoring what follows the patch */
function versionParts(version: string): number[] | undefined {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  return match ? match.slice(1).map(Number) : undefined;
}

/** Whether the extension's kubeadm configuration works with Kubernetes `version`; true when it is not a version */
export function isSupportedKubernetesVersion(version: string): boolean {
  const parts = versionParts(version);
  return (
    !parts ||
    parts[0] > 1 ||
    (parts[0] === 1 && parts[1] >= MIN_KUBERNETES_MINOR)
  );
}

/**
 * The supported node images a kind release lists, newest version first, from the GitHub release JSON. The release
 * notes name each image as `kindest/node:vX.Y.Z@sha256:<digest>`.
 */
export function parseKindRelease(release: unknown): KindRelease {
  const {tag_name: tag, body} = (release ?? {}) as {
    tag_name?: unknown;
    body?: unknown;
  };
  if (typeof tag !== 'string' || typeof body !== 'string') {
    throw new Error('unexpected GitHub release response');
  }
  const found = new Map<string, NodeImage>();
  for (const match of body.matchAll(
    /kindest\/node:(v\d+\.\d+\.\d+)@(sha256:[0-9a-f]{64})/g,
  )) {
    const [, version, digest] = match;
    if (isSupportedKubernetesVersion(version) && !found.has(version)) {
      found.set(version, {
        version,
        image: `${REPOSITORY}:${version}@${digest}`,
      });
    }
  }
  const images = [...found.values()].sort((a, b) => {
    const [x, y] = [versionParts(a.version)!, versionParts(b.version)!];
    return y[0] - x[0] || y[1] - x[1] || y[2] - x[2];
  });
  return {tag, images};
}

/** The node images of the latest kind release; rejects when GitHub cannot be reached within `timeoutMs` */
export async function fetchKindRelease(
  timeoutMs = 10_000,
  fetchImpl: typeof fetch = fetch,
): Promise<KindRelease> {
  const response = await fetchImpl(LATEST_RELEASE_URL, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'apple-container-tools',
    },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    throw new Error(`GitHub: HTTP ${response.status}`);
  }
  return parseKindRelease(await response.json());
}
