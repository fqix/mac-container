// Custom resources: the kinds CustomResourceDefinitions add (apiextensions.k8s.io/v1), their one-line status and the
// columns `kubectl get` prints for them. No vscode dependency.

import type {K8sItem, K8sKind, K8sLevel} from './k8s';

/** A column `kubectl get` prints for a custom resource (spec.versions[].additionalPrinterColumns) */
export interface PrinterColumn {
  name: string;
  jsonPath: string;
  type: string;
}

/** A kind a CustomResourceDefinition adds; `resource` is <plural>.<group>, which never clashes with built-in kinds */
export interface CustomKind extends K8sKind {
  /** API group, e.g. trainer.kubeflow.org */
  apiGroup: string;
  /** Kind, e.g. TrainJob */
  kind: string;
  /** The version objects are stored in, for new manifests */
  storageVersion: string;
  /** Printer columns by version name */
  columns: Record<string, PrinterColumn[]>;
}

export const isCustomKind = (kind: K8sKind): kind is CustomKind =>
  'apiGroup' in kind;

type Json = Record<string, any>;

const list = (value: unknown): Json[] =>
  Array.isArray(value) ? (value as Json[]) : [];

/** The kinds of `kubectl get customresourcedefinitions -o json`, sorted by API group and kind */
export function parseCrds(data: unknown): CustomKind[] {
  const kinds: CustomKind[] = [];
  for (const crd of list((data as Json | undefined)?.items)) {
    const spec = (crd.spec ?? {}) as Json;
    const plural = spec.names?.plural;
    const kind = spec.names?.kind;
    if (typeof spec.group !== 'string' || !plural || !kind) {
      continue;
    }
    const versions = list(spec.versions);
    const storage =
      versions.find(v => v.storage) ?? versions.find(v => v.served);
    kinds.push({
      resource: `${plural}.${spec.group}`,
      label: String(kind),
      group: 'custom',
      namespaced: spec.scope === 'Namespaced',
      icon: 'symbol-class',
      apiGroup: spec.group,
      kind: String(kind),
      storageVersion: String(storage?.name ?? 'v1'),
      columns: Object.fromEntries(
        versions.map(v => [
          String(v.name),
          list(v.additionalPrinterColumns)
            // kubectl get shows priority 0 columns only, without -o wide
            .filter(c => c.name && c.jsonPath && !(Number(c.priority) > 0))
            .map(c => ({
              name: String(c.name),
              jsonPath: String(c.jsonPath),
              type: String(c.type ?? 'string'),
            })),
        ]),
      ),
    });
  }
  return kinds.sort(
    (a, b) =>
      a.apiGroup.localeCompare(b.apiGroup) || a.kind.localeCompare(b.kind),
  );
}

/** Kinds by API group, groups sorted */
export function groupCustomKinds(
  kinds: CustomKind[],
): [string, CustomKind[]][] {
  const groups = new Map<string, CustomKind[]>();
  for (const kind of kinds) {
    groups.set(kind.apiGroup, [...(groups.get(kind.apiGroup) ?? []), kind]);
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
}

type Step =
  | {field: string}
  | {index: number}
  | {filter: {path: string[]; value: string}}
  | {all: true};

/** A JSONPath without the template braces and root `$` kubectl also accepts: {.a.b} and $.a.b are .a.b */
function normalizePath(path: string): string {
  const inner = path.trim().replace(/^\{(.*)\}$/, '$1');
  return inner.startsWith('$') ? inner.slice(1) : inner;
}

/**
 * Parses the JSONPath subset printer columns use: `.a.b`, `[0]`, `[*]` and `[?(@.type=="Ready")]` (also with a dotted
 * path in the filter and single quotes). Returns undefined for anything else, e.g. functions or slices.
 */
function parsePath(path: string): Step[] | undefined {
  let rest = normalizePath(path);
  const steps: Step[] = [];
  while (rest) {
    let match: RegExpExecArray | null;
    if ((match = /^\.([A-Za-z0-9_-]+)/.exec(rest))) {
      steps.push({field: match[1]});
    } else if ((match = /^\[(\d+)\]/.exec(rest))) {
      steps.push({index: Number(match[1])});
    } else if ((match = /^\[\*\]/.exec(rest))) {
      steps.push({all: true});
    } else if (
      (match =
        /^\[\?\(@((?:\.[A-Za-z0-9_-]+)+)\s*==\s*(?:"([^"]*)"|'([^']*)')\)\]/.exec(
          rest,
        ))
    ) {
      steps.push({
        filter: {
          path: match[1].slice(1).split('.'),
          value: match[2] ?? match[3],
        },
      });
    } else {
      return undefined;
    }
    rest = rest.slice(match[0].length);
  }
  return steps;
}

/** The values `path` selects in `obj`; [] when it selects nothing or is not in the supported subset */
export function jsonPathValues(obj: unknown, path: string): unknown[] {
  const steps = parsePath(path);
  if (!steps) {
    return [];
  }
  let values: unknown[] = [obj];
  for (const step of steps) {
    const next: unknown[] = [];
    for (const value of values) {
      if ('field' in step) {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          const child = (value as Json)[step.field];
          if (child !== undefined) {
            next.push(child);
          }
        }
      } else if ('index' in step) {
        if (Array.isArray(value) && step.index < value.length) {
          next.push(value[step.index]);
        }
      } else if ('all' in step) {
        if (Array.isArray(value)) {
          next.push(...value);
        }
      } else if (Array.isArray(value)) {
        next.push(
          ...value.filter(element => {
            let current: unknown = element;
            for (const field of step.filter.path) {
              current =
                current && typeof current === 'object'
                  ? (current as Json)[field]
                  : undefined;
            }
            return String(current) === step.filter.value;
          }),
        );
      }
    }
    values = next;
  }
  return values;
}

/**
 * A printer column's value as text, as `kubectl get` joins several values; `date` columns go through `formatDate`
 * (kubectl prints them as an age)
 */
function columnText(
  obj: Json,
  column: PrinterColumn,
  formatDate: (iso: string) => string,
): string | undefined {
  const values = jsonPathValues(obj, column.jsonPath).filter(
    v => v !== null && v !== '',
  );
  if (!values.length) {
    return undefined;
  }
  return values
    .map(v =>
      typeof v === 'object'
        ? JSON.stringify(v)
        : column.type === 'date'
          ? formatDate(String(v)) || String(v)
          : String(v),
    )
    .join(',');
}

/** Health of a custom resource: its Ready condition, else a phase-like status field */
function health(obj: Json): Pick<K8sItem, 'status' | 'level'> {
  const ready = list(obj.status?.conditions).find(c => c.type === 'Ready');
  if (ready) {
    return {
      status: ready.status === 'True' ? 'Ready' : (ready.reason ?? 'NotReady'),
      level: ready.status === 'True' ? 'ok' : 'warn',
    };
  }
  const phase = obj.status?.phase ?? obj.status?.state;
  if (typeof phase !== 'string' || !phase) {
    return {level: 'none'};
  }
  const level: K8sLevel = /fail|error|invalid/i.test(phase)
    ? 'error'
    : /^(running|ready|active|bound|succeeded|complete(d)?|healthy|available)$/i.test(
          phase,
        )
      ? 'ok'
      : 'warn';
  return {status: phase, level};
}

/**
 * Status and the printer columns of a custom resource; the age column is left out, rows show it already.
 * `formatDate` turns the ISO time of a `date` column into text, e.g. a relative time.
 */
export function summarizeCustom(
  kind: CustomKind,
  obj: Json,
  formatDate: (iso: string) => string = iso => iso,
): Pick<K8sItem, 'status' | 'level' | 'details'> {
  const version = String(obj.apiVersion ?? '')
    .split('/')
    .pop();
  const columns = (version ? kind.columns[version] : undefined) ?? [];
  const details = columns
    .filter(c => normalizePath(c.jsonPath) !== '.metadata.creationTimestamp')
    .map(c => {
      const text = columnText(obj, c, formatDate);
      return text === undefined ? undefined : `${c.name}: ${text}`;
    })
    .filter((d): d is string => !!d);
  return {...health(obj), details};
}

/** A manifest for a new object of `kind` */
export function customTemplate(kind: CustomKind, namespace: string): string {
  return [
    `apiVersion: ${kind.apiGroup}/${kind.storageVersion}`,
    `kind: ${kind.kind}`,
    'metadata:',
    '  name: ',
    ...(kind.namespaced ? [`  namespace: ${namespace}`] : []),
    'spec: {}',
    '',
  ].join('\n');
}
