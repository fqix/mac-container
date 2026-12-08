// Messages between the system overview panel and its webview. No vscode dependency.

import {
  type ContainerSummary,
  type DiskUsage,
  type SystemStatus,
  VOLUME_HELPER_LABEL,
} from '../models/types';

export type DiskUsageKind = keyof DiskUsage;

export type SystemToWebview =
  | {type: 'loading'}
  | {
      type: 'update';
      status: SystemStatus;
      /** Missing while the service is stopped or when `system df` failed */
      usage?: DiskUsage;
      error?: string;
      /** Unix time in milliseconds */
      updatedAt: number;
    };

export type SystemFromWebview =
  | {type: 'ready'}
  | {type: 'refresh'}
  | {type: 'start'}
  | {type: 'prune'; kind: DiskUsageKind}
  /** Give the space of deleted files in running containers back to the Mac (`container clean`) */
  | {type: 'reclaim'}
  | {type: 'reveal'; path: string}
  | {type: 'showJson'};

/** Share of `part` in `whole` as 0..100; 0 when `whole` is empty */
export function percentOf(part: number, whole: number): number {
  return whole > 0 ? Math.min(100, Math.max(0, (part / whole) * 100)) : 0;
}

/**
 * Containers `container clean` can work on: it trims the root filesystem and writable block volumes of a running
 * container (RuntimeService.clean in container 1.7.1) and refuses a stopped one. The BuildKit builder is left alone.
 */
export function reclaimTargets(containers: ContainerSummary[]): string[] {
  return containers
    .filter(
      c =>
        c.state === 'running' && !c.builder && !c.labels?.[VOLUME_HELPER_LABEL],
    )
    .map(c => c.id);
}

/** Space that trimming can shrink: the containers' filesystems and the volumes */
export function trimmableBytes(usage: DiskUsage): number {
  return usage.containers.sizeBytes + usage.volumes.sizeBytes;
}
