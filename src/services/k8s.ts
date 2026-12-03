// Kubernetes resources shown under a cluster, grouped like Lens, and the one-line status of each object. No vscode
// dependency.

export type K8sGroup =
  | 'workloads'
  | 'config'
  | 'network'
  | 'storage'
  | 'namespaces'
  | 'events'
  | 'access'
  | 'custom';

export interface K8sKind {
  /** kubectl resource name, also the id used in context values */
  resource: string;
  /** Display name (Kubernetes kinds are not translated) */
  label: string;
  group: K8sGroup;
  namespaced: boolean;
  /** codicon */
  icon: string;
  /**
   * Served only by some clusters (an add-on, or an API that is not GA in every supported Kubernetes version): listed
   * only when `kubectl api-resources -o name` names `resource`, which is then <plural>.<group>
   */
  optional?: boolean;
}

export const K8S_GROUPS: K8sGroup[] = [
  'workloads',
  'config',
  'network',
  'storage',
  'namespaces',
  'events',
  'access',
  'custom',
];

export const K8S_KINDS: K8sKind[] = [
  {
    resource: 'pods',
    label: 'Pods',
    group: 'workloads',
    namespaced: true,
    icon: 'symbol-method',
  },
  {
    resource: 'deployments',
    label: 'Deployments',
    group: 'workloads',
    namespaced: true,
    icon: 'layers',
  },
  {
    resource: 'daemonsets',
    label: 'DaemonSets',
    group: 'workloads',
    namespaced: true,
    icon: 'layers',
  },
  {
    resource: 'statefulsets',
    label: 'StatefulSets',
    group: 'workloads',
    namespaced: true,
    icon: 'layers',
  },
  {
    resource: 'replicasets',
    label: 'ReplicaSets',
    group: 'workloads',
    namespaced: true,
    icon: 'layers',
  },
  {
    resource: 'replicationcontrollers',
    label: 'ReplicationControllers',
    group: 'workloads',
    namespaced: true,
    icon: 'layers',
  },
  {
    resource: 'jobs',
    label: 'Jobs',
    group: 'workloads',
    namespaced: true,
    icon: 'checklist',
  },
  {
    resource: 'cronjobs',
    label: 'CronJobs',
    group: 'workloads',
    namespaced: true,
    icon: 'watch',
  },
  {
    resource: 'configmaps',
    label: 'ConfigMaps',
    group: 'config',
    namespaced: true,
    icon: 'file-code',
  },
  {
    resource: 'secrets',
    label: 'Secrets',
    group: 'config',
    namespaced: true,
    icon: 'key',
  },
  {
    resource: 'resourcequotas',
    label: 'ResourceQuotas',
    group: 'config',
    namespaced: true,
    icon: 'dashboard',
  },
  {
    resource: 'limitranges',
    label: 'LimitRanges',
    group: 'config',
    namespaced: true,
    icon: 'symbol-ruler',
  },
  {
    resource: 'horizontalpodautoscalers',
    label: 'HorizontalPodAutoscalers',
    group: 'config',
    namespaced: true,
    icon: 'arrow-both',
  },
  {
    resource: 'verticalpodautoscalers.autoscaling.k8s.io',
    label: 'VerticalPodAutoscalers',
    group: 'config',
    namespaced: true,
    icon: 'arrow-both',
    optional: true,
  },
  {
    resource: 'poddisruptionbudgets',
    label: 'PodDisruptionBudgets',
    group: 'config',
    namespaced: true,
    icon: 'shield',
  },
  {
    resource: 'priorityclasses',
    label: 'PriorityClasses',
    group: 'config',
    namespaced: false,
    icon: 'list-ordered',
  },
  {
    resource: 'runtimeclasses',
    label: 'RuntimeClasses',
    group: 'config',
    namespaced: false,
    icon: 'vm',
  },
  {
    resource: 'leases',
    label: 'Leases',
    group: 'config',
    namespaced: true,
    icon: 'lock',
  },
  {
    resource: 'mutatingwebhookconfigurations',
    label: 'MutatingWebhookConfigurations',
    group: 'config',
    namespaced: false,
    icon: 'radio-tower',
  },
  {
    resource: 'validatingwebhookconfigurations',
    label: 'ValidatingWebhookConfigurations',
    group: 'config',
    namespaced: false,
    icon: 'radio-tower',
  },
  {
    resource: 'validatingadmissionpolicies.admissionregistration.k8s.io',
    label: 'ValidatingAdmissionPolicies',
    group: 'config',
    namespaced: false,
    icon: 'law',
    optional: true,
  },
  {
    resource: 'validatingadmissionpolicybindings.admissionregistration.k8s.io',
    label: 'ValidatingAdmissionPolicyBindings',
    group: 'config',
    namespaced: false,
    icon: 'link',
    optional: true,
  },
  {
    resource: 'mutatingadmissionpolicies.admissionregistration.k8s.io',
    label: 'MutatingAdmissionPolicies',
    group: 'config',
    namespaced: false,
    icon: 'law',
    optional: true,
  },
  {
    resource: 'mutatingadmissionpolicybindings.admissionregistration.k8s.io',
    label: 'MutatingAdmissionPolicyBindings',
    group: 'config',
    namespaced: false,
    icon: 'link',
    optional: true,
  },
  {
    resource: 'services',
    label: 'Services',
    group: 'network',
    namespaced: true,
    icon: 'plug',
  },
  {
    resource: 'ingresses',
    label: 'Ingresses',
    group: 'network',
    namespaced: true,
    icon: 'globe',
  },
  {
    resource: 'endpoints',
    label: 'Endpoints',
    group: 'network',
    namespaced: true,
    icon: 'debug-disconnect',
  },
  {
    resource: 'endpointslices',
    label: 'EndpointSlices',
    group: 'network',
    namespaced: true,
    icon: 'debug-disconnect',
  },
  {
    resource: 'ingressclasses',
    label: 'IngressClasses',
    group: 'network',
    namespaced: false,
    icon: 'globe',
  },
  {
    resource: 'networkpolicies',
    label: 'NetworkPolicies',
    group: 'network',
    namespaced: true,
    icon: 'shield',
  },
  {
    resource: 'persistentvolumeclaims',
    label: 'PersistentVolumeClaims',
    group: 'storage',
    namespaced: true,
    icon: 'database',
  },
  {
    resource: 'persistentvolumes',
    label: 'PersistentVolumes',
    group: 'storage',
    namespaced: false,
    icon: 'database',
  },
  {
    resource: 'storageclasses',
    label: 'StorageClasses',
    group: 'storage',
    namespaced: false,
    icon: 'server',
  },
  {
    resource: 'namespaces',
    label: 'Namespaces',
    group: 'namespaces',
    namespaced: false,
    icon: 'symbol-namespace',
  },
  {
    resource: 'events',
    label: 'Events',
    group: 'events',
    namespaced: true,
    icon: 'bell',
  },
  {
    resource: 'serviceaccounts',
    label: 'ServiceAccounts',
    group: 'access',
    namespaced: true,
    icon: 'account',
  },
  {
    resource: 'clusterroles',
    label: 'ClusterRoles',
    group: 'access',
    namespaced: false,
    icon: 'organization',
  },
  {
    resource: 'roles',
    label: 'Roles',
    group: 'access',
    namespaced: true,
    icon: 'organization',
  },
  {
    resource: 'clusterrolebindings',
    label: 'ClusterRoleBindings',
    group: 'access',
    namespaced: false,
    icon: 'link',
  },
  {
    resource: 'rolebindings',
    label: 'RoleBindings',
    group: 'access',
    namespaced: true,
    icon: 'link',
  },
  // The custom section lists the definitions, then the kinds they add (src/services/k8sCustom.ts)
  {
    resource: 'customresourcedefinitions',
    label: 'CustomResourceDefinitions',
    group: 'custom',
    namespaced: false,
    icon: 'symbol-structure',
  },
];

export function kindOf(resource: string): K8sKind | undefined {
  return K8S_KINDS.find(k => k.resource === resource);
}

/** ok: healthy, warn: progressing or degraded, error: failed, none: no health to show */
export type K8sLevel = 'ok' | 'warn' | 'error' | 'none';

export interface K8sItem {
  resource: string;
  name: string;
  namespace?: string;
  createdAt?: string;
  /** Short status, e.g. Running, 2/2, ClusterIP */
  status?: string;
  level: K8sLevel;
  /** Further columns, e.g. restarts, ports, keys */
  details: string[];
  /** Pods: container names, for logs and shell */
  containers?: string[];
  /** Workloads: the label selector of their pods (kubectl -l syntax), for their logs */
  selector?: string;
  /** Pods: container ports; Services: service ports. For port forwarding */
  ports?: K8sPort[];
  /** CronJobs and Jobs: spec.suspend */
  suspended?: boolean;
}

export interface K8sPort {
  port: number;
  name?: string;
  protocol: string;
}

type Json = Record<string, any>;

const list = (value: unknown): Json[] =>
  Array.isArray(value) ? (value as Json[]) : [];

const count = (value: unknown) => {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
};

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Ready / desired replicas of a Deployment, StatefulSet or ReplicaSet */
function replicas(
  ready: unknown,
  desired: unknown,
): Pick<K8sItem, 'status' | 'level'> {
  const r = count(ready);
  const d = count(desired);
  return {status: `${r}/${d}`, level: r >= d ? 'ok' : 'warn'};
}

/** What `kubectl get pods` shows in STATUS: a waiting or terminated reason wins over the phase */
function podStatus(pod: Json): Pick<K8sItem, 'status' | 'level' | 'details'> {
  const phase: string = pod.status?.phase ?? 'Unknown';
  const statuses = list(pod.status?.containerStatuses);
  const ready = statuses.filter(s => s.ready).length;
  const total = list(pod.spec?.containers).length || statuses.length;
  const restarts = statuses.reduce((sum, s) => sum + count(s.restartCount), 0);
  const reason =
    statuses.map(s => s.state?.waiting?.reason).find(Boolean) ??
    statuses
      .map(s => s.state?.terminated?.reason)
      .find(r => r && r !== 'Completed') ??
    (pod.metadata?.deletionTimestamp ? 'Terminating' : undefined) ??
    pod.status?.reason;
  const status = reason ?? phase;
  let level: K8sLevel;
  if (phase === 'Succeeded') {
    level = 'none';
  } else if (
    phase === 'Failed' ||
    /BackOff|Err|Error|OOMKilled|Invalid|Evicted/.test(status)
  ) {
    level = 'error';
  } else if (phase === 'Running' && !reason && ready === total) {
    level = 'ok';
  } else {
    level = 'warn';
  }
  return {
    status,
    level,
    details: [`${ready}/${total}`, plural(restarts, 'restart')],
  };
}

/**
 * A LabelSelector (matchLabels and matchExpressions) in `kubectl -l` syntax; undefined when it selects nothing or
 * everything, so a workload never shows the logs of every pod
 */
export function labelSelector(selector: unknown): string | undefined {
  const sel = (selector ?? {}) as Json;
  const parts = Object.entries((sel.matchLabels ?? {}) as Json).map(
    ([key, value]) => `${key}=${value}`,
  );
  for (const e of list(sel.matchExpressions)) {
    const values = list(e.values).map(String).join(',');
    switch (e.operator) {
      case 'In':
        parts.push(`${e.key} in (${values})`);
        break;
      case 'NotIn':
        parts.push(`${e.key} notin (${values})`);
        break;
      case 'Exists':
        parts.push(String(e.key));
        break;
      case 'DoesNotExist':
        parts.push(`!${e.key}`);
        break;
    }
  }
  return parts.length ? parts.join(',') : undefined;
}

/** Container ports of a pod, without duplicates */
function podPorts(spec: Json): K8sPort[] {
  const ports: K8sPort[] = [];
  for (const container of list(spec.containers)) {
    for (const p of list(container.ports)) {
      const port = count(p.containerPort);
      if (port > 0 && !ports.some(q => q.port === port)) {
        ports.push({
          port,
          name: p.name || undefined,
          protocol: p.protocol ?? 'TCP',
        });
      }
    }
  }
  return ports;
}

/** Used / hard of each resource of a ResourceQuota, e.g. `pods 3/10` */
function quotaUsage(status: Json): string[] {
  const hard = (status.hard ?? {}) as Json;
  const used = (status.used ?? {}) as Json;
  return Object.keys(hard)
    .sort()
    .map(key => `${key} ${used[key] ?? 0}/${hard[key]}`);
}

/** The status condition of `type` */
function condition(obj: Json, type: string): Json | undefined {
  return list(obj.status?.conditions).find(c => c.type === type);
}

const refName = (ref: Json | undefined) =>
  ref?.kind ? `${ref.kind}/${ref.name ?? ''}` : undefined;

function servicePorts(spec: Json): string {
  return list(spec.ports)
    .map(
      p =>
        `${p.port}${p.nodePort ? `:${p.nodePort}` : ''}/${p.protocol ?? 'TCP'}`,
    )
    .join(', ');
}

function summarize(
  resource: string,
  obj: Json,
): Omit<K8sItem, 'resource' | 'name' | 'namespace' | 'createdAt'> {
  const spec = (obj.spec ?? {}) as Json;
  const status = (obj.status ?? {}) as Json;
  switch (resource) {
    case 'pods':
      return {
        ...podStatus(obj),
        containers: list(spec.containers).map(c => String(c.name)),
        ports: podPorts(spec),
      };
    case 'deployments':
      return {
        ...replicas(status.readyReplicas, spec.replicas ?? 1),
        details: [`${count(status.updatedReplicas)} up-to-date`],
        selector: labelSelector(spec.selector),
      };
    case 'statefulsets':
    case 'replicasets':
      return {
        ...replicas(status.readyReplicas, spec.replicas ?? 1),
        details: [],
        selector: labelSelector(spec.selector),
      };
    case 'replicationcontrollers':
      return {
        ...replicas(status.readyReplicas, spec.replicas ?? 1),
        details: [],
        // A ReplicationController's selector is a plain label map
        selector: labelSelector({matchLabels: spec.selector}),
      };
    case 'daemonsets':
      return {
        ...replicas(status.numberReady, status.desiredNumberScheduled),
        details: [],
        selector: labelSelector(spec.selector),
      };
    case 'jobs': {
      const failed = count(status.failed);
      const succeeded = count(status.succeeded);
      const completions = count(spec.completions ?? 1);
      const done = succeeded >= completions;
      return {
        status: `${succeeded}/${completions}`,
        level: done ? 'ok' : failed > 0 ? 'error' : 'warn',
        details: [
          spec.suspend && !done ? 'Suspended' : undefined,
          failed ? plural(failed, 'failure') : undefined,
        ].filter((d): d is string => !!d),
        selector: labelSelector(spec.selector),
        suspended: !!spec.suspend,
      };
    }
    case 'cronjobs':
      return {
        status: spec.suspend ? 'Suspended' : spec.schedule,
        level: 'none',
        details: spec.suspend
          ? [spec.schedule]
          : [plural(list(status.active).length, 'active job')],
        suspended: !!spec.suspend,
      };
    case 'configmaps':
      return {
        level: 'none',
        details: [
          plural(Object.keys({...obj.data, ...obj.binaryData}).length, 'key'),
        ],
      };
    case 'secrets':
      return {
        status: obj.type,
        level: 'none',
        details: [plural(Object.keys(obj.data ?? {}).length, 'key')],
      };
    case 'services':
      return {
        status: spec.type,
        level: 'none',
        details: [spec.clusterIP, servicePorts(spec)].filter(Boolean),
        ports: list(spec.ports)
          .filter(p => count(p.port) > 0)
          .map(p => ({
            port: count(p.port),
            name: p.name || undefined,
            protocol: p.protocol ?? 'TCP',
          })),
      };
    case 'ingresses':
      return {
        status: spec.ingressClassName,
        level: 'none',
        details: [
          list(spec.rules)
            .map(r => r.host ?? '*')
            .join(', '),
        ].filter(Boolean),
      };
    case 'endpoints': {
      const addresses = list(obj.subsets).flatMap(subset =>
        list(subset.addresses).flatMap(a =>
          list(subset.ports).length
            ? list(subset.ports).map(p => `${a.ip}:${p.port}`)
            : [String(a.ip)],
        ),
      );
      const notReady = list(obj.subsets).reduce(
        (sum, subset) => sum + list(subset.notReadyAddresses).length,
        0,
      );
      return {
        level: 'none',
        details: [
          addresses.slice(0, 3).join(', ') +
            (addresses.length > 3 ? ` +${addresses.length - 3}` : ''),
          notReady ? `${notReady} not ready` : '',
        ].filter(Boolean),
      };
    }
    case 'endpointslices': {
      const endpoints = list(obj.endpoints);
      const ready = endpoints.filter(e => e.conditions?.ready !== false).length;
      return {
        status: obj.addressType,
        level: 'none',
        details: [
          `${ready}/${endpoints.length} ready`,
          list(obj.ports)
            .map(p => `${p.port}/${p.protocol ?? 'TCP'}`)
            .join(', '),
        ].filter(Boolean),
      };
    }
    case 'ingressclasses':
      return {
        status:
          obj.metadata?.annotations?.[
            'ingressclass.kubernetes.io/is-default-class'
          ] === 'true'
            ? 'default'
            : undefined,
        level: 'none',
        details: [spec.controller].filter(Boolean),
      };
    case 'networkpolicies':
      return {
        level: 'none',
        details: [
          list(spec.policyTypes).join(', '),
          labelSelector(spec.podSelector) ?? 'all pods',
        ].filter(Boolean),
      };
    case 'resourcequotas':
      return {level: 'none', details: quotaUsage(status)};
    case 'limitranges':
      return {
        level: 'none',
        details: [
          list(spec.limits)
            .map(l => l.type)
            .filter(Boolean)
            .join(', '),
        ].filter(Boolean),
      };
    case 'horizontalpodautoscalers': {
      const active = condition(obj, 'ScalingActive');
      const able = condition(obj, 'AbleToScale');
      return {
        status: `${count(status.currentReplicas)}/${count(status.desiredReplicas)}`,
        level:
          active?.status === 'False' || able?.status === 'False'
            ? 'warn'
            : 'none',
        details: [
          refName(spec.scaleTargetRef),
          `min ${spec.minReplicas ?? 1}`,
          `max ${spec.maxReplicas}`,
        ].filter((d): d is string => !!d),
      };
    }
    case 'verticalpodautoscalers.autoscaling.k8s.io': {
      const provided = condition(obj, 'RecommendationProvided');
      return {
        status: spec.updatePolicy?.updateMode ?? 'Auto',
        level: provided?.status === 'True' ? 'ok' : 'warn',
        details: [refName(spec.targetRef)].filter((d): d is string => !!d),
      };
    }
    case 'poddisruptionbudgets':
      return {
        status: `${count(status.currentHealthy)}/${count(status.desiredHealthy)}`,
        level:
          count(status.currentHealthy) >= count(status.desiredHealthy)
            ? 'ok'
            : 'warn',
        details: [
          spec.minAvailable !== undefined
            ? `min available ${spec.minAvailable}`
            : spec.maxUnavailable !== undefined
              ? `max unavailable ${spec.maxUnavailable}`
              : undefined,
          plural(count(status.disruptionsAllowed), 'allowed disruption'),
        ].filter((d): d is string => !!d),
      };
    case 'priorityclasses':
      return {
        status: obj.globalDefault ? 'default' : undefined,
        level: 'none',
        details: [String(obj.value ?? 0), obj.preemptionPolicy].filter(Boolean),
      };
    case 'runtimeclasses':
      return {level: 'none', details: [obj.handler].filter(Boolean)};
    case 'leases':
      return {
        level: 'none',
        details: [spec.holderIdentity].filter(Boolean),
      };
    case 'mutatingwebhookconfigurations':
    case 'validatingwebhookconfigurations':
      return {
        level: 'none',
        details: [plural(list(obj.webhooks).length, 'webhook')],
      };
    case 'validatingadmissionpolicies.admissionregistration.k8s.io':
      return {
        status: spec.failurePolicy,
        level: 'none',
        details: [plural(list(spec.validations).length, 'validation')],
      };
    case 'mutatingadmissionpolicies.admissionregistration.k8s.io':
      return {
        status: spec.failurePolicy,
        level: 'none',
        details: [plural(list(spec.mutations).length, 'mutation')],
      };
    case 'validatingadmissionpolicybindings.admissionregistration.k8s.io':
    case 'mutatingadmissionpolicybindings.admissionregistration.k8s.io':
      return {
        level: 'none',
        details: [spec.policyName, list(spec.validationActions).join(', ')]
          .filter(Boolean)
          .map(String),
      };
    case 'serviceaccounts':
      return {level: 'none', details: []};
    case 'clusterroles':
    case 'roles':
      return {
        level: 'none',
        details: [
          obj.aggregationRule
            ? 'aggregated'
            : plural(list(obj.rules).length, 'rule'),
        ],
      };
    case 'clusterrolebindings':
    case 'rolebindings': {
      const subjects = list(obj.subjects).map(s =>
        s.kind === 'ServiceAccount' && s.namespace
          ? `${s.kind}/${s.namespace}/${s.name}`
          : `${s.kind}/${s.name}`,
      );
      return {
        status: refName(obj.roleRef),
        level: 'none',
        details: [
          subjects.slice(0, 2).join(', ') +
            (subjects.length > 2 ? ` +${subjects.length - 2}` : ''),
        ].filter(Boolean),
      };
    }
    case 'persistentvolumeclaims':
      return {
        status: status.phase,
        level:
          status.phase === 'Bound'
            ? 'ok'
            : status.phase === 'Lost'
              ? 'error'
              : 'warn',
        details: [
          status.capacity?.storage ?? spec.resources?.requests?.storage,
          spec.storageClassName,
        ].filter(Boolean),
      };
    case 'persistentvolumes':
      return {
        status: status.phase,
        level:
          status.phase === 'Failed'
            ? 'error'
            : status.phase === 'Released'
              ? 'warn'
              : 'ok',
        details: [
          spec.capacity?.storage,
          spec.claimRef
            ? `${spec.claimRef.namespace}/${spec.claimRef.name}`
            : undefined,
        ].filter(Boolean),
      };
    case 'storageclasses':
      return {
        status:
          obj.metadata?.annotations?.[
            'storageclass.kubernetes.io/is-default-class'
          ] === 'true'
            ? 'default'
            : undefined,
        level: 'none',
        details: [obj.provisioner].filter(Boolean),
      };
    case 'namespaces':
      return {
        status: status.phase,
        level: status.phase === 'Active' ? 'ok' : 'warn',
        details: [],
      };
    case 'events': {
      const object = obj.involvedObject ?? obj.regarding ?? {};
      return {
        status: obj.reason,
        level: obj.type === 'Warning' ? 'warn' : 'none',
        details: [
          `${object.kind ?? ''}/${object.name ?? ''}`,
          obj.count > 1 ? `×${obj.count}` : undefined,
          obj.message ?? obj.note,
        ].filter(Boolean),
      };
    }
    case 'customresourcedefinitions': {
      const established = list(status.conditions).find(
        c => c.type === 'Established',
      );
      return {
        status: spec.scope,
        level: established?.status === 'True' ? 'ok' : 'warn',
        details: [
          spec.group,
          list(spec.versions)
            .filter(v => v.served)
            .map(v => v.name)
            .join(', '),
        ].filter(Boolean),
      };
    }
    default:
      return {level: 'none', details: []};
  }
}

export type Summarizer = (
  obj: Json,
) => Omit<K8sItem, 'resource' | 'name' | 'namespace' | 'createdAt'>;

/** When an event last happened; events are listed newest first */
function eventTime(obj: Json): string {
  return (
    obj.lastTimestamp ??
    obj.eventTime ??
    obj.series?.lastObservedTime ??
    obj.metadata?.creationTimestamp ??
    ''
  );
}

/**
 * Maps `kubectl get <resource> -o json` into tree items, sorted by namespace and name (events: newest first).
 * `summarizer` replaces the built-in status of known kinds, e.g. for custom resources.
 */
export function parseK8sList(
  resource: string,
  data: unknown,
  limit = 200,
  summarizer: Summarizer = obj => summarize(resource, obj),
): K8sItem[] {
  const items = list((data as Json | undefined)?.items).map(obj => ({
    obj,
    item: {
      resource,
      name: String(obj.metadata?.name ?? ''),
      namespace: obj.metadata?.namespace,
      createdAt:
        resource === 'events'
          ? eventTime(obj) || undefined
          : obj.metadata?.creationTimestamp,
      ...summarizer(obj),
    } as K8sItem,
  }));
  if (resource === 'events') {
    // Timestamps mix seconds and microseconds, so compare them as dates
    const time = (obj: Json) => Date.parse(eventTime(obj)) || 0;
    items.sort((a, b) => time(b.obj) - time(a.obj));
  } else {
    items.sort(
      (a, b) =>
        (a.item.namespace ?? '').localeCompare(b.item.namespace ?? '') ||
        a.item.name.localeCompare(b.item.name),
    );
  }
  return items.slice(0, limit).map(i => i.item);
}

/** A Kubernetes Node as `kubectl get nodes` shows it */
export interface K8sNodeInfo {
  name: string;
  ready: boolean;
  /** Ready / NotReady / SchedulingDisabled etc. */
  status: string;
  roles: string[];
  kubeletVersion?: string;
  /** Cordoned: spec.unschedulable */
  unschedulable: boolean;
}

export function parseK8sNodes(data: unknown): K8sNodeInfo[] {
  return list((data as Json | undefined)?.items).map(node => {
    const ready = list(node.status?.conditions).find(c => c.type === 'Ready');
    const isReady = ready?.status === 'True';
    const status = [
      isReady ? 'Ready' : 'NotReady',
      node.spec?.unschedulable ? 'SchedulingDisabled' : undefined,
    ]
      .filter(Boolean)
      .join(',');
    const roles = Object.keys(node.metadata?.labels ?? {})
      .filter(l => l.startsWith('node-role.kubernetes.io/'))
      .map(l => l.slice('node-role.kubernetes.io/'.length))
      .filter(Boolean);
    return {
      name: String(node.metadata?.name ?? ''),
      ready: isReady,
      status,
      roles,
      kubeletVersion: node.status?.nodeInfo?.kubeletVersion,
      unschedulable: !!node.spec?.unschedulable,
    };
  });
}
