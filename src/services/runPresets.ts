// Named presets of the run form, and the settings last used per image. No vscode dependency.
//
// Both are kept as plain JSON by the editor (globalState / workspaceState), so what is read back may come from an
// older version of the extension, or be anything at all: normalizePreset makes it a complete preset.

import {
  type ContainerSettings,
  EMPTY_SETTINGS,
  type RunOnlyOptions,
} from './containerSettings';

/** globalState key: presets by name, shared by all workspaces */
export const PRESETS_KEY = 'run.presets';
/** workspaceState key: the preset last run, per image reference */
export const LAST_RUN_KEY = 'run.last';

/** What the run form holds, without the image and the container name */
export interface RunPreset {
  command: string;
  settings: ContainerSettings;
  run: RunOnlyOptions;
}

export type PresetStore = Record<string, RunPreset>;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/** A complete preset from stored data; undefined when it is not a preset at all */
export function normalizePreset(value: unknown): RunPreset | undefined {
  if (!isRecord(value) || !isRecord(value.settings)) {
    return undefined;
  }
  const stored = value.settings;
  const settings = {...EMPTY_SETTINGS};
  for (const key of Object.keys(
    EMPTY_SETTINGS,
  ) as (keyof ContainerSettings)[]) {
    const empty = EMPTY_SETTINGS[key];
    const candidate = stored[key];
    // Lists stay lists, texts texts and switches switches, whatever was stored
    if (
      Array.isArray(empty)
        ? Array.isArray(candidate)
        : typeof candidate === typeof empty
    ) {
      (settings as Record<string, unknown>)[key] = candidate;
    }
  }
  // A port row left empty in the form has NaN ports, which are stored as null: such a row is not a setting
  settings.ports = settings.ports.filter(
    port =>
      isRecord(port) &&
      Number.isInteger(port.hostPort) &&
      Number.isInteger(port.containerPort),
  );
  settings.mounts = settings.mounts.filter(isRecord);
  for (const key of [
    'env',
    'networks',
    'capAdd',
    'capDrop',
    'dns',
    'sockets',
  ] as const) {
    settings[key] = settings[key].filter(entry => typeof entry === 'string');
  }
  const run = isRecord(value.run) ? value.run : {};
  return {
    command: typeof value.command === 'string' ? value.command : '',
    settings,
    run: {
      autoRemove: run.autoRemove === true,
      initImage: typeof run.initImage === 'string' ? run.initImage : '',
    },
  };
}

/**
 * What is remembered of a run for the next run of the same image. Unlike a preset, nobody asked for it to be kept,
 * so environment variables with a value (`KEY=VALUE`), which may be a token typed for this one run, are left out;
 * a bare `KEY` takes its value from the Mac and is kept.
 */
export function lastRunPreset(preset: RunPreset): RunPreset {
  return {
    ...preset,
    settings: {
      ...preset.settings,
      env: preset.settings.env.filter(entry => !entry.includes('=')),
    },
  };
}

/** The usable presets of stored data */
export function readPresets(value: unknown): PresetStore {
  const store: PresetStore = {};
  if (isRecord(value)) {
    for (const [name, raw] of Object.entries(value)) {
      const preset = normalizePreset(raw);
      if (preset && name.trim()) {
        store[name] = preset;
      }
    }
  }
  return store;
}

export function presetNames(store: PresetStore): string[] {
  return Object.keys(store).sort((a, b) => a.localeCompare(b));
}

/** Whether a preset holds environment variables with values, which are stored as plain text */
export function hasEnvValues(preset: RunPreset): boolean {
  return preset.settings.env.some(entry => entry.includes('='));
}
