// Restartable Kubernetes clusters: kind-style clusters whose nodes are plain `container run` containers created by the
// extension, so they can be stopped and started again (container 1.7.1's `container cluster` has no start / stop and
// hides its node containers from `container start`). No vscode dependency.
//
// How they survive restarts, where every node gets a new IP address:
// - The control plane's API port is published on the default network's gateway (the Mac), and every node reaches the
//   API server as <cluster>-api, which its boot script points at its default gateway. The gateway stays the same, so
//   no node needs to learn the control plane's new address.
// - etcd and the API server bind to the control plane's own address: its boot script rewrites the old address in the
//   kubeadm-generated files and regenerates the API server certificate when it changed, as the cluster plugin does.

import * as net from 'net';
import * as path from 'path';

import type {ContainerCli} from './cli';
import type {
  ClusterNode,
  ClusterSummary,
  ContainerSummary,
} from '../models/types';

/** Label of every node container: the cluster name */
export const CLUSTER_LABEL = 'apple-container-tools.cluster';
/** Label of every node container: control-plane or worker */
export const ROLE_LABEL = 'apple-container-tools.cluster.role';
/** Label of the control plane: host address and port of the API server, e.g. 192.168.64.1:6550 */
export const ENDPOINT_LABEL = 'apple-container-tools.cluster.endpoint';
/** Label of the control plane: Kubernetes version, e.g. v1.35.5 */
export const VERSION_LABEL = 'apple-container-tools.cluster.kubernetes-version';

export const CONTROL_PLANE = 'control-plane';
export const WORKER = 'worker';

/** Must match POD_SUBNET of the kindnet manifest */
export const POD_SUBNET = '10.244.0.0/16';
/** The preflight checks `container cluster` skips too (ClusterHelper.ignorePreflightErrors) */
export const PREFLIGHT_IGNORE =
  'Swap,SystemVerification,FileContent--proc-sys-net-bridge-bridge-nf-call-iptables';
export const CRI_SOCKET = 'unix:///run/containerd/containerd.sock';
/** Where the node keeps its kubeadm configuration; the boot script regenerates the certificate from it */
export const KUBEADM_CONFIG = '/etc/kubernetes/kubeadm-config.yaml';
/**
 * kind's default storage in the node image: local-path-provisioner and the default StorageClass `standard`, whose
 * volumes live on the node's disk under /var/local-path-provisioner, so they survive restarts
 */
export const STORAGE_MANIFEST = '/kind/manifests/default-storage.yaml';
/** kubectl inside the control plane, with the admin kubeconfig kubeadm wrote */
export const NODE_KUBECTL = [
  'kubectl',
  '--kubeconfig',
  '/etc/kubernetes/admin.conf',
];
/** First API port tried on the host; `container cluster` starts at 6443 and counts up */
export const FIRST_API_PORT = 6550;

export interface NodeSize {
  cpus: number;
  /** As `container run --memory` takes it, e.g. 4g */
  memory: string;
}

/** kubeadm refuses to set up a control plane with less (preflight checks NumCPU and Mem, 1700 MB) */
export const MIN_CONTROL_PLANE = {cpus: 2, memoryMib: 2048};

export const DEFAULT_SIZES: Record<'controlPlane' | 'worker', NodeSize> = {
  controlPlane: {cpus: 2, memory: '4g'},
  worker: {cpus: 2, memory: '2g'},
};

export const controlPlaneName = (cluster: string) => `${cluster}-control-plane`;
export const workerName = (cluster: string, index: number) =>
  `${cluster}-worker-${index}`;
/** Index of the next worker of `cluster`: past every one there is, so a removed worker's name is not in the way */
export function nextWorkerIndex(
  cluster: string,
  containerIds: string[],
): number {
  const prefix = workerName(cluster, 0).slice(0, -1);
  const used = containerIds
    .filter(id => id.startsWith(prefix))
    .map(id => id.slice(prefix.length))
    .filter(index => /^\d+$/.test(index))
    .map(Number);
  return Math.max(0, ...used) + 1;
}

/** MiB of a memory size such as 4g or 1536M; undefined for anything else. The unit is required */
export function memoryMib(size: string): number | undefined {
  const match = /^([1-9]\d*)([mgt])$/i.exec(size.trim());
  return match
    ? Number(match[1]) *
        {m: 1, g: 1024, t: 1024 * 1024}[
          match[2].toLowerCase() as 'm' | 'g' | 't'
        ]
    : undefined;
}

export const apiHost = (cluster: string) => `${cluster}-api`;

/** The kindnet manifest the installed cluster plugin applies, so the extension does not ship its own copy */
export function kindnetManifestPath(installRoot: string): string {
  return path.join(
    installRoot,
    'libexec',
    'container',
    'plugins',
    'cluster',
    'resources',
    'kindnet.yaml',
  );
}

/**
 * Runs as the node container's command on every boot, then execs /sbin/init (systemd), like the cluster plugin's node
 * entrypoint. Expects MC_ROLE and MC_API_HOST in the environment.
 * - Re-applies the network settings a reboot loses (sysctls, TCP MSS clamping for the 1280 MTU). Like the cluster
 *   plugin of container 1.8.0 (LinuxNodeProvisioner.iptablesSetupScript), a node whose kernel cannot use the nftables
 *   backend switches iptables and ip6tables to their legacy variants first, which Kubernetes then uses as well.
 * - Points MC_API_HOST at the default gateway, also in kubelet's per-pod copies of /etc/hosts (hostNetwork pods such
 *   as kube-proxy get a copy when the pod is created and keep it across node restarts).
 * - On the control plane, rewrites the previous node address and regenerates the API server certificate.
 */
export const NODE_BOOT_SCRIPT = `set -e
log() { echo "restartable-cluster: $1" >&2; }
mount --make-rshared /
sysctl -w net.ipv4.ip_forward=1 >/dev/null 2>&1 || true
sysctl -w net.bridge.bridge-nf-call-iptables=1 >/dev/null 2>&1 || true
sysctl -w net.bridge.bridge-nf-call-ip6tables=1 >/dev/null 2>&1 || true
if ! /usr/sbin/iptables-nft -t mangle -S >/dev/null 2>&1; then
  log "nftables is not usable, switching to legacy iptables"
  /usr/bin/update-alternatives --set iptables /usr/sbin/iptables-legacy
  /usr/bin/update-alternatives --set ip6tables /usr/sbin/ip6tables-legacy
fi
for chain in OUTPUT FORWARD; do
  /usr/sbin/iptables -t mangle -C $chain -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --set-mss 1220 2>/dev/null ||
    /usr/sbin/iptables -t mangle -A $chain -p tcp --tcp-flags SYN,RST SYN -j TCPMSS --set-mss 1220
done
IFACE=$(ip -4 route show default 2>/dev/null | awk '{for (i=1;i<=NF;i++) if ($i=="dev") print $(i+1)}' | head -1)
GATEWAY=$(ip -4 route show default 2>/dev/null | awk '{print $3}' | head -1)
CURRENT_IP=$(ip -4 -o addr show dev "$IFACE" | awk '{print $4}' | head -1 | cut -d/ -f1)
if [ -n "$GATEWAY" ]; then
  for f in /etc/hosts /var/lib/kubelet/pods/*/etc-hosts; do
    [ -f "$f" ] || continue
    [ "$f" = /etc/hosts ] || grep -q " $MC_API_HOST\\$" "$f" || continue
    grep -q "^$GATEWAY $MC_API_HOST\\$" "$f" && continue
    grep -v " $MC_API_HOST\\$" "$f" > /tmp/hosts.new || true
    echo "$GATEWAY $MC_API_HOST" >> /tmp/hosts.new
    cat /tmp/hosts.new > "$f"
  done
fi
MARKER=/etc/.restartable-cluster-last-ip
OLD_IP=""
[ -f "$MARKER" ] && OLD_IP=$(cat "$MARKER")
if [ "$MC_ROLE" = control-plane ] && [ -n "$OLD_IP" ] && [ -n "$CURRENT_IP" ] && [ "$OLD_IP" != "$CURRENT_IP" ] && [ -f /etc/kubernetes/pki/apiserver.crt ]; then
  log "node address changed ($OLD_IP -> $CURRENT_IP), updating the control plane"
  OLD_RE=$(printf '%s' "$OLD_IP" | sed 's/\\./\\\\./g')
  for f in ${KUBEADM_CONFIG} /etc/kubernetes/manifests/*.yaml /etc/kubernetes/*.conf /root/.kube/config /var/lib/kubelet/kubeadm-flags.env; do
    [ -f "$f" ] && sed -i "s#\\b\${OLD_RE}\\b#\${CURRENT_IP}#g" "$f"
  done
  rm -f /etc/kubernetes/pki/apiserver.crt /etc/kubernetes/pki/apiserver.key
  kubeadm init phase certs apiserver --config ${KUBEADM_CONFIG}
fi
[ -n "$CURRENT_IP" ] && echo "$CURRENT_IP" > "$MARKER"
exec "$@"
`;

/**
 * One-time node setup after the first boot, kept on the node's disk: the native snapshotter (overlayfs does not work
 * on the node's root filesystem), no createContainer hook, and the pause image tag the node's kubeadm expects (the
 * image preloads the sandbox image containerd uses, e.g. pause:3.10, while kubeadm 1.35 checks for pause:3.10.1). From the
 * cluster plugin's node preparation (LinuxNodeProvisioner.nodePrepScript); the network part is in the boot script.
 */
export const NODE_PREP_SCRIPT = `set -e
mkdir -p /etc/containerd/conf.d
cat > /etc/containerd/conf.d/native-snapshotter.toml <<'EOF'
[plugins.'io.containerd.cri.v1.images']
  snapshotter = "native"
EOF
if [ -f /etc/containerd/cri-base.json ]; then
  jq 'del(.hooks.createContainer)' /etc/containerd/cri-base.json > /tmp/cri-base.json && mv /tmp/cri-base.json /etc/containerd/cri-base.json
fi
systemctl restart containerd
WANT=$(kubeadm config images list --kubernetes-version "$(kubeadm version -o short)" 2>/dev/null | grep '/pause:' | head -1)
HAVE=$(ctr -n k8s.io images ls -q | grep '^registry.k8s.io/pause:' | head -1)
if [ -n "$WANT" ] && [ -n "$HAVE" ] && ! ctr -n k8s.io images ls -q | grep -qx "$WANT"; then
  ctr -n k8s.io images tag "$HAVE" "$WANT" >/dev/null 2>&1 || true
fi
`;

export interface NodeRunOptions {
  cluster: string;
  role: typeof CONTROL_PLANE | typeof WORKER;
  index?: number;
  cpus: number;
  memory: string;
  /** Control plane only: <gateway>:<port> the API server is published on */
  endpoint?: string;
  /** Control plane only: recorded in a label */
  kubernetesVersion?: string;
  /** Node image reference, the same on every node of a cluster */
  image: string;
}

export function nodeName(options: NodeRunOptions): string {
  return options.role === CONTROL_PLANE
    ? controlPlaneName(options.cluster)
    : workerName(options.cluster, options.index ?? 1);
}

/** `container run` arguments of a node: the container configuration the cluster plugin uses (LinuxNodeProvisioner) */
export function nodeRunArgs(options: NodeRunOptions): string[] {
  const labels = [
    `${CLUSTER_LABEL}=${options.cluster}`,
    `${ROLE_LABEL}=${options.role}`,
  ];
  const publish: string[] = [];
  if (options.role === CONTROL_PLANE) {
    if (!options.endpoint) {
      throw new Error('the control plane needs an API endpoint');
    }
    labels.push(`${ENDPOINT_LABEL}=${options.endpoint}`);
    if (options.kubernetesVersion) {
      labels.push(`${VERSION_LABEL}=${options.kubernetesVersion}`);
    }
    // Published on the gateway only: reachable from the Mac and the nodes, not from the network
    publish.push('--publish', `${options.endpoint}:6443`);
  }
  return [
    'run',
    '--detach',
    '--name',
    nodeName(options),
    '--cap-add',
    'ALL',
    '--rosetta',
    '--masked-path',
    'NONE',
    '--read-only-path',
    'NONE',
    '--cpus',
    String(options.cpus),
    '--memory',
    options.memory,
    ...labels.flatMap(label => ['--label', label]),
    '--env',
    `MC_ROLE=${options.role}`,
    '--env',
    `MC_API_HOST=${apiHost(options.cluster)}`,
    ...publish,
    '--entrypoint',
    '/bin/sh',
    options.image,
    '-c',
    NODE_BOOT_SCRIPT,
    'sh',
    '/sbin/init',
  ];
}

export interface KubeadmOptions {
  cluster: string;
  advertiseAddress: string;
  kubernetesVersion: string;
  /** <gateway>:<port> */
  endpoint: string;
}

/**
 * kubeadm configuration of the control plane. controlPlaneEndpoint is <cluster>-api:<host port>, so every kubeconfig
 * kubeadm writes reaches the API server through the gateway. The version is pinned to the node's kubeadm: without it
 * kubeadm first looks up the latest release online and waits for that to time out.
 */
export function kubeadmConfig(options: KubeadmOptions): string {
  const [gateway, port] = splitEndpoint(options.endpoint);
  return `apiVersion: kubeadm.k8s.io/v1beta4
kind: InitConfiguration
localAPIEndpoint:
  advertiseAddress: ${options.advertiseAddress}
  bindPort: 6443
nodeRegistration:
  criSocket: ${CRI_SOCKET}
---
apiVersion: kubeadm.k8s.io/v1beta4
kind: ClusterConfiguration
kubernetesVersion: ${options.kubernetesVersion}
controlPlaneEndpoint: ${apiHost(options.cluster)}:${port}
networking:
  podSubnet: ${POD_SUBNET}
apiServer:
  certSANs:
  - 127.0.0.1
  - ${apiHost(options.cluster)}
  - ${gateway}
---
apiVersion: kubelet.config.k8s.io/v1beta1
kind: KubeletConfiguration
cgroupDriver: systemd
failSwapOn: false
`;
}

export function splitEndpoint(endpoint: string): [string, string] {
  const at = endpoint.lastIndexOf(':');
  return [endpoint.slice(0, at), endpoint.slice(at + 1)];
}

/** `kubeadm join` arguments from the command `kubeadm token create --print-join-command` prints */
export function joinArgs(printed: string): string[] | undefined {
  const args = printed.trim().split(/\s+/);
  if (args[0] !== 'kubeadm' || args[1] !== 'join') {
    return undefined;
  }
  return [
    ...args,
    '--ignore-preflight-errors',
    PREFLIGHT_IGNORE,
    '--cri-socket',
    CRI_SOCKET,
  ];
}

/**
 * `container` arguments that load an image archive (`container image save`), read from stdin, into the containerd of
 * `node`. --local: ctr's default transfer API refuses a snapshotter it has no unpack configuration for ("no unpack
 * platforms defined"). The snapshotter is the one NODE_PREP_SCRIPT sets for the kubelet.
 */
export function imageImportArgs(node: string): string[] {
  return [
    'exec',
    '--interactive',
    node,
    'ctr',
    '--namespace',
    'k8s.io',
    'images',
    'import',
    '--local',
    '--snapshotter',
    'native',
    '-',
  ];
}

/** Whether Kubernetes pulls the image on every start unless told otherwise: tagged latest, or without tag and digest */
export function alwaysPulled(reference: string): boolean {
  const name = reference.slice(reference.lastIndexOf('/') + 1);
  return !name.includes('@') && (!name.includes(':') || /:latest$/.test(name));
}

/**
 * The admin kubeconfig of the control plane, pointed at the published API port and with its cluster, user and context
 * named after the cluster (the context name is what the views and kubectl commands use).
 */
export function rewriteKubeconfig(
  adminConf: string,
  cluster: string,
  endpoint: string,
): string {
  return adminConf
    .replace(/^(\s*server:\s*)https:\/\/\S+$/m, `$1https://${endpoint}`)
    .replace(/^(\s*-?\s*name:\s*)kubernetes-admin@kubernetes$/m, `$1${cluster}`)
    .replace(/^(current-context:\s*)\S+$/m, `$1${cluster}`)
    .replace(/^(\s*-?\s*name:\s*)kubernetes(-admin)?$/gm, `$1${cluster}`)
    .replace(/^(\s*cluster:\s*)kubernetes$/m, `$1${cluster}`)
    .replace(/^(\s*user:\s*)kubernetes-admin$/m, `$1${cluster}`);
}

/** Whether `container` is a node of a restartable cluster; these are not shown or offered as plain containers */
export function isClusterNode(container: ContainerSummary): boolean {
  return !!container.labels[CLUSTER_LABEL];
}

/**
 * What pruning stopped containers runs: `container prune` would also remove the stopped nodes of restartable clusters
 * and it has no filter, so while any is stopped, the other stopped containers are deleted by ID instead.
 */
export function pruneArgs(
  containers: ContainerSummary[],
): string[] | undefined {
  // Only `stopped`, like `container prune` (ContainerPrune: status .stopped); a stopping container is left alone
  const stopped = containers.filter(c => c.state === 'stopped');
  if (!stopped.some(isClusterNode)) {
    return ['prune'];
  }
  const ids = stopped.filter(c => !isClusterNode(c)).map(c => c.id);
  return ids.length ? ['delete', ...ids] : undefined;
}

const ROLE_ORDER = (role: string | undefined) =>
  role === CONTROL_PLANE ? 0 : 1;

/**
 * The restartable clusters among `containers`, in the shape of `container cluster list`: running when every node
 * runs, degraded when some do, stopped otherwise (ClusterService.resources in container 1.7.1).
 */
export function restartableClusters(
  containers: ContainerSummary[],
): ClusterSummary[] {
  const byCluster = new Map<string, ContainerSummary[]>();
  for (const container of containers) {
    const cluster = container.labels[CLUSTER_LABEL];
    if (cluster) {
      byCluster.set(cluster, [...(byCluster.get(cluster) ?? []), container]);
    }
  }
  return [...byCluster.entries()]
    .map(([name, members]) => {
      members.sort(
        (a, b) =>
          ROLE_ORDER(a.labels[ROLE_LABEL]) - ROLE_ORDER(b.labels[ROLE_LABEL]) ||
          a.id.localeCompare(b.id, undefined, {numeric: true}),
      );
      const controlPlane = members.find(
        m => m.labels[ROLE_LABEL] === CONTROL_PLANE,
      );
      const nodes: ClusterNode[] = members.map(member => ({
        name: member.id,
        roles: [member.labels[ROLE_LABEL] ?? WORKER],
        status: member.state,
        addresses: member.ipv4 ? [member.ipv4] : [],
        ports: member.publishedPorts.map(
          p => `${p.hostAddress}:${p.hostPort}->${p.containerPort}`,
        ),
      }));
      const up = members.filter(m => m.state === 'running').length;
      return {
        name,
        kind: 'restartable' as const,
        state:
          up === 0 ? 'stopped' : up === members.length ? 'running' : 'degraded',
        kubernetesVersion: controlPlane?.labels[VERSION_LABEL],
        createdAt: controlPlane?.createdAt,
        sharedImageStore: false,
        cni: 'kindnet',
        endpoint: controlPlane?.labels[ENDPOINT_LABEL],
        nodes,
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** Host ports published by any container, running or not (a stopped container gets its ports back on start) */
export function usedHostPorts(containers: ContainerSummary[]): Set<number> {
  return new Set(
    containers.flatMap(c => c.publishedPorts.map(p => p.hostPort)),
  );
}

/** Whether nothing on the Mac listens on `port` (any address) */
export function isPortFree(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen({port, host: '0.0.0.0', exclusive: true}, () =>
      server.close(() => resolve(true)),
    );
  });
}

/** Last API port tried */
export const LAST_API_PORT = FIRST_API_PORT + 99;

/** The first API port from FIRST_API_PORT that no container publishes and nothing listens on; undefined if none */
export async function pickApiPort(
  used: Set<number>,
  free: (port: number) => Promise<boolean> = isPortFree,
): Promise<number | undefined> {
  for (let port = FIRST_API_PORT; port <= LAST_API_PORT; port++) {
    if (!used.has(port) && (await free(port))) {
      return port;
    }
  }
  return undefined;
}

/** Both kinds of clusters, by name: `container cluster list` and the restartable clusters among the containers */
export async function listAllClusters(
  cli: ContainerCli,
): Promise<ClusterSummary[]> {
  const [official, containers] = await Promise.all([
    cli.listClusters(),
    cli.listContainers(),
  ]);
  return [...official, ...restartableClusters(containers)].sort((a, b) =>
    a.name.localeCompare(b.name),
  );
}

/**
 * The kubeconfig of restartable cluster `cluster` for the Mac (see rewriteKubeconfig), or undefined when there is no
 * such cluster. Its control plane must be running.
 */
export async function readRestartableKubeconfig(
  cli: ContainerCli,
  cluster: string,
): Promise<string | undefined> {
  const controlPlane = (await cli.listContainers()).find(
    c =>
      c.labels[CLUSTER_LABEL] === cluster &&
      c.labels[ROLE_LABEL] === CONTROL_PLANE,
  );
  const endpoint = controlPlane?.labels[ENDPOINT_LABEL];
  if (!controlPlane || !endpoint) {
    return undefined;
  }
  const adminConf = await cli.run([
    'exec',
    controlPlane.id,
    'cat',
    '/etc/kubernetes/admin.conf',
  ]);
  return rewriteKubeconfig(adminConf, cluster, endpoint);
}

/** The IPv4 gateway of a network from `container network inspect` output: the Mac's address as the nodes see it */
export function networkGateway(inspectOutput: string): string | undefined {
  const [network] = JSON.parse(inspectOutput) as {
    status?: {ipv4Gateway?: string};
  }[];
  return network?.status?.ipv4Gateway || undefined;
}

/** Number of Ready nodes in `kubectl get nodes --no-headers` output */
export function readyNodeCount(output: string): number {
  // A cordoned node is `Ready,SchedulingDisabled`
  return output
    .split('\n')
    .filter(line =>
      (line.trim().split(/\s+/)[1] ?? '').split(',').includes('Ready'),
    ).length;
}
