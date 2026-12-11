// Containers that start when their workspace opens: container 1.7.1 has no restart policy (`run --restart`), so the
// extension keeps the list per workspace and starts them itself. No vscode dependency.

import type {ContainerSummary} from '../models/types';

/** workspaceState key: ids of the containers to start with this workspace */
export const AUTO_START_KEY = 'containers.autoStart';

export interface AutoStartPlan {
  /** Listed, existing and not running */
  start: ContainerSummary[];
  /** Listed but deleted since: dropped from the list */
  missing: string[];
}

export function autoStartPlan(
  ids: readonly string[],
  containers: readonly ContainerSummary[],
): AutoStartPlan {
  const byId = new Map(containers.map(c => [c.id, c]));
  const start: ContainerSummary[] = [];
  const missing: string[] = [];
  for (const id of new Set(ids)) {
    const container = byId.get(id);
    if (!container) {
      missing.push(id);
    } else if (container.state !== 'running') {
      start.push(container);
    }
  }
  return {start, missing};
}

/** The list with `targets` added or removed, in a stable order without duplicates */
export function withAutoStart(
  ids: readonly string[],
  targets: readonly string[],
  on: boolean,
): string[] {
  const next = new Set(ids);
  for (const id of targets) {
    if (on) {
      next.add(id);
    } else {
      next.delete(id);
    }
  }
  return [...next].sort((a, b) => a.localeCompare(b));
}
