// `kubectl port-forward` processes the extension keeps running, like Lens's Port Forwarding list. No vscode
// dependency.

import {spawn, type ChildProcess} from 'child_process';
import {EventEmitter} from 'events';

import {kubectlArgs, type KubeTarget} from './kubectl';

export interface PortForwardSpec {
  cluster: string;
  /** pods or services */
  resource: 'pods' | 'services';
  namespace: string;
  name: string;
  remotePort: number;
  /** Name of the remote port, e.g. https, for the browser URL */
  portName?: string;
  /** Local port to listen on; undefined lets kubectl pick a free one */
  localPort?: number;
}

export interface PortForward extends PortForwardSpec {
  id: string;
  /** The port kubectl listens on */
  localPort: number;
}

/** The local port of kubectl's `Forwarding from 127.0.0.1:54321 -> 80` line */
export function parseForwardingLine(line: string): number | undefined {
  const match =
    /^Forwarding from (?:127\.0\.0\.1|\[::1\]|[^\s]+):(\d+) ->/.exec(
      line.trim(),
    );
  return match ? Number(match[1]) : undefined;
}

/** `kubectl port-forward` arguments for `spec`; an empty local part picks a free port */
export function portForwardArgs(spec: PortForwardSpec): string[] {
  const kind = spec.resource === 'services' ? 'service' : 'pod';
  return [
    'port-forward',
    '--namespace',
    spec.namespace,
    `${kind}/${spec.name}`,
    `${spec.localPort ?? ''}:${spec.remotePort}`,
  ];
}

const START_TIMEOUT_MS = 20_000;

/**
 * Running port forwards. Emits `change` when one starts or ends, and `exit` with the forward and kubectl's last
 * error output when one ends without being stopped.
 */
export class PortForwards extends EventEmitter {
  private readonly running = new Map<
    string,
    {forward: PortForward; child: ChildProcess}
  >();
  private next = 1;

  get all(): PortForward[] {
    return [...this.running.values()].map(r => r.forward);
  }

  of(cluster: string): PortForward[] {
    return this.all.filter(f => f.cluster === cluster);
  }

  /** Starts kubectl and resolves once it listens, with the port it listens on */
  start(
    kubectl: string,
    target: KubeTarget,
    spec: PortForwardSpec,
  ): Promise<PortForward> {
    const child = spawn(kubectl, kubectlArgs(target, portForwardArgs(spec)), {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const id = String(this.next++);
    let stderr = '';
    let started: PortForward | undefined;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill();
        reject(new Error(stderr.trim() || 'kubectl port-forward timed out'));
      }, START_TIMEOUT_MS);
      let pending = '';
      child.stdout?.setEncoding('utf8').on('data', (chunk: string) => {
        if (started) {
          return;
        }
        pending += chunk;
        const lines = pending.split('\n');
        pending = lines.pop() ?? '';
        for (const line of lines) {
          const port = parseForwardingLine(line);
          if (port !== undefined) {
            clearTimeout(timer);
            started = {...spec, id, localPort: port};
            this.running.set(id, {forward: started, child});
            this.emit('change');
            resolve(started);
            return;
          }
        }
      });
      child.stderr?.setEncoding('utf8').on('data', (chunk: string) => {
        // Keep the tail only: a long-running forward logs every connection error
        stderr = (stderr + chunk).slice(-4000);
      });
      child.on('error', error => {
        clearTimeout(timer);
        if (!started) {
          reject(error);
        }
      });
      child.on('exit', () => {
        clearTimeout(timer);
        if (!started) {
          reject(
            new Error(stderr.trim() || 'kubectl port-forward exited early'),
          );
          return;
        }
        if (this.running.delete(id)) {
          this.emit('exit', started, stderr.trim());
          this.emit('change');
        }
      });
    });
  }

  stop(id: string): void {
    const entry = this.running.get(id);
    if (!entry) {
      return;
    }
    // Deleted first, so its exit is not reported as a failure
    this.running.delete(id);
    entry.child.kill();
    this.emit('change');
  }

  stopAll(cluster?: string): void {
    for (const forward of this.all) {
      if (!cluster || forward.cluster === cluster) {
        this.stop(forward.id);
      }
    }
  }
}
