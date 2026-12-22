// Rebuilds `container run` / `container create` arguments from a container's inspect configuration,
// with edited settings. Apple container cannot change these on an existing container, so editing
// means deleting the container and creating it again. No vscode dependency.
// Field layout follows ContainerConfiguration / ProcessConfiguration of apple/container 1.7.1.

import {
  AUTO_REMOVE_LABEL,
  type ContainerSettings,
  INIT_IMAGE_LABEL,
  settingsArgs,
} from './containerSettings';

type Json = Record<string, any>;

export interface RecreateOptions {
  /** `run --detach` for a running container, `create` for a stopped one */
  start: boolean;
  /** Image to create from; defaults to the container's own image (a snapshot when keeping changes) */
  image?: string;
}

/** RLIMIT_NOFILE -> nofile */
function ulimitName(limit: string): string {
  return limit.replace(/^RLIMIT_/i, '').toLowerCase();
}

/**
 * Everything in ContainerSettings, the settings the form shows, comes from `settings`;
 * what the form does not show is carried over from the configuration unchanged.
 */
export function buildRecreateArgs(
  config: Json,
  settings: ContainerSettings,
  options: RecreateOptions,
): string[] {
  const args: string[] = options.start ? ['run', '--detach'] : ['create'];
  args.push('--name', config.id);
  args.push(...settingsArgs(settings));

  const init: Json = config.initProcess ?? {};
  for (const limit of init.rlimits ?? []) {
    args.push(
      '--ulimit',
      `${ulimitName(limit.limit)}=${limit.soft}:${limit.hard}`,
    );
  }
  if (init.terminal) {
    args.push('--tty', '--interactive');
  }
  const dns: Json = config.dns;
  if (dns === null) {
    // Name servers added in the form turn DNS on again
    if (!settings.dns.length) {
      args.push('--no-dns');
    }
  } else if (dns) {
    if (dns.domain) {
      args.push('--dns-domain', dns.domain);
    }
    for (const search of dns.searchDomains ?? []) {
      args.push('--dns-search', search);
    }
    for (const option of dns.options ?? []) {
      args.push('--dns-option', option);
    }
  }
  for (const [key, value] of Object.entries<string>(config.labels ?? {})) {
    args.push('--label', `${key}=${value}`);
  }
  // Recorded by the run form: inspect shows neither flag
  const labels: Json = config.labels ?? {};
  if (labels[AUTO_REMOVE_LABEL] === 'true') {
    args.push('--rm');
  }
  if (
    typeof labels[INIT_IMAGE_LABEL] === 'string' &&
    labels[INIT_IMAGE_LABEL]
  ) {
    args.push('--init-image', labels[INIT_IMAGE_LABEL]);
  }
  // The configuration keeps the final list: the runtime defaults plus additions, [] after NONE, or nothing for the
  // defaults (Parser.maskedPaths / readonlyPaths in container 1.7.1). NONE first, then every path, rebuilds the same
  // list. stopSignal comes from the image again, and `container run` has no flag for sysctls.
  const pathOverrides: [string, string][] = [
    ['maskedPaths', '--masked-path'],
    ['readonlyPaths', '--read-only-path'],
  ];
  for (const [key, flag] of pathOverrides) {
    const paths: unknown = config[key];
    if (Array.isArray(paths)) {
      args.push(flag, 'NONE');
      for (const path of paths) {
        if (typeof path === 'string') {
          args.push(flag, path);
        }
      }
    }
  }
  const platform: Json | undefined = config.platform;
  if (platform?.os && platform.architecture) {
    args.push(
      '--platform',
      [platform.os, platform.architecture, platform.variant]
        .filter(Boolean)
        .join('/'),
    );
  }

  // initProcess holds the resolved entrypoint + command, so pin both to keep the process identical
  if (init.executable) {
    args.push('--entrypoint', init.executable);
  }
  args.push(options.image ?? config.image?.reference);
  args.push(...(init.arguments ?? []));
  return args;
}
