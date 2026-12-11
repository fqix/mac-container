// Notices containers that stop on their own: compares the running containers of consecutive polls and leaves out the
// stops the extension itself asked for. No vscode dependency.
//
// container 1.7.1 reports no exit code (`container inspect` only has the state), so a clean exit and a crash look the
// same here.

import type {ContainerSummary} from '../models/types';
import {isClusterNode} from './restartableCluster';
import {isVolumeHelper} from './volumeFs';

export interface ExitEvent {
  /** The container as it was last seen running */
  container: ContainerSummary;
  /** Gone from the list, e.g. started with --rm, instead of stopped */
  removed: boolean;
}

/** How long a stop the extension asked for stays expected: stopping waits for the container's own timeout */
const EXPECTED_TTL_MS = 2 * 60_000;

/**
 * The containers a `container` command stops, from its arguments: their ids, 'all' for every container, or undefined
 * for a command that stops none. Values of options (`--signal KILL`) pass as ids, which only expects too much.
 */
export function expectedStops(
  args: readonly string[],
): string[] | 'all' | undefined {
  const [command, ...rest] = args;
  if (command === 'system' && rest[0] === 'stop') {
    return 'all';
  }
  if (!['stop', 'kill', 'delete', 'rm'].includes(command)) {
    return undefined;
  }
  if (rest.includes('--all') || rest.includes('-a')) {
    return 'all';
  }
  return rest.filter(arg => !arg.startsWith('-'));
}

/** Containers whose stop is worth a notification: not the builder, cluster nodes or volume helpers */
function watched(c: ContainerSummary): boolean {
  return (
    c.state === 'running' &&
    !c.builder &&
    !isClusterNode(c) &&
    !isVolumeHelper(c)
  );
}

/**
 * The stops the windows of the editor expect, shared in a file: every window polls for itself, and a container
 * stopped from one window would look like one that stopped on its own to the others.
 */
export interface SharedExpectations {
  /** Until when every stop is expected (ms since the epoch); 0 for never */
  all: number;
  /** Until when the stop of a container is expected, by id */
  ids: Record<string, number>;
}

/** The shared expectations with `ids` added and the expired ones dropped; `shared` is whatever the file held */
export function addExpected(
  shared: unknown,
  ids: readonly string[] | 'all',
  now: number,
): SharedExpectations {
  const current = readExpected(shared);
  const next: SharedExpectations = {
    all: current.all > now ? current.all : 0,
    ids: Object.fromEntries(
      Object.entries(current.ids).filter(([, until]) => until > now),
    ),
  };
  if (ids === 'all') {
    next.all = now + EXPECTED_TTL_MS;
  } else {
    for (const id of ids) {
      next.ids[id] = now + EXPECTED_TTL_MS;
    }
  }
  return next;
}

/** Whether some window expects the container `id` to stop */
export function isExpected(shared: unknown, id: string, now: number): boolean {
  const current = readExpected(shared);
  return current.all > now || (current.ids[id] ?? 0) > now;
}

function readExpected(shared: unknown): SharedExpectations {
  const value = (
    shared && typeof shared === 'object' ? shared : {}
  ) as Partial<SharedExpectations>;
  const ids: Record<string, number> = {};
  if (value.ids && typeof value.ids === 'object') {
    for (const [id, until] of Object.entries(value.ids)) {
      if (typeof until === 'number') {
        ids[id] = until;
      }
    }
  }
  return {all: typeof value.all === 'number' ? value.all : 0, ids};
}

export class ExitTracker {
  /** Called with every expected stop, to tell the other windows */
  onExpect: ((ids: readonly string[] | 'all') => void) | undefined;
  /** Running containers of the last poll, by id */
  private running: Map<string, ContainerSummary> | undefined;
  private readonly expected = new Map<string, number>();
  private allExpectedUntil = 0;

  /** Forgets what was running, e.g. when the service stops: the next poll only takes stock */
  reset(): void {
    this.running = undefined;
  }

  /** The extension is about to stop these containers */
  expect(ids: readonly string[] | 'all', now = Date.now()): void {
    this.onExpect?.(ids);
    if (ids === 'all') {
      this.allExpectedUntil = now + EXPECTED_TTL_MS;
      return;
    }
    for (const id of ids) {
      this.expected.set(id, now + EXPECTED_TTL_MS);
    }
  }

  /** Takes the current containers and returns those that stopped or went away since the last call, unexpectedly */
  observe(
    containers: readonly ContainerSummary[],
    now = Date.now(),
  ): ExitEvent[] {
    const byId = new Map(containers.map(c => [c.id, c]));
    const events: ExitEvent[] = [];
    if (this.running) {
      for (const [id, before] of this.running) {
        const current = byId.get(id);
        if (current?.state === 'running') {
          continue;
        }
        const until = this.expected.get(id) ?? 0;
        if (now < until || now < this.allExpectedUntil) {
          continue;
        }
        events.push({container: before, removed: !current});
      }
    }
    this.running = new Map(
      containers.filter(watched).map(c => [c.id, c] as const),
    );
    for (const [id, until] of this.expected) {
      // Kept while the container still runs, so a slow stop stays expected until it shows
      if (now >= until && !this.running.has(id)) {
        this.expected.delete(id);
      }
    }
    return events;
  }
}
