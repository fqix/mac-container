// helm for the Helm section of a cluster: the appleContainer.helmPath setting, else helm on PATH / Homebrew. It is
// not downloaded; without it the section offers how to install it.

import * as vscode from 'vscode';

import {resolveCliPath} from '../services/cli';
import {runHelm} from '../services/helm';
import {KubectlError, runProcess} from '../services/kubectl';
import {isConnectionError, type K8sAccess} from './kubectl';

/** Thrown when no helm executable is found */
export class HelmMissingError extends Error {
  constructor() {
    super(vscode.l10n.t('Helm was not found.'));
    this.name = 'HelmMissingError';
  }
}

export class HelmAccess {
  private found: {configured: string; file: string} | undefined;

  constructor(private readonly k8s: K8sAccess) {}

  async find(): Promise<string | undefined> {
    const configured = vscode.workspace
      .getConfiguration('appleContainer')
      .get<string>('helmPath', '')
      .trim();
    if (this.found?.configured === configured) {
      return this.found.file;
    }
    const file =
      (configured ? await resolveCliPath(configured) : undefined) ??
      (await resolveCliPath('helm'));
    this.found = file ? {configured, file} : undefined;
    return file;
  }

  /** helm and the cluster's kubeconfig, for a terminal or task */
  async prepare(cluster: string) {
    const helm = await this.find();
    if (!helm) {
      throw new HelmMissingError();
    }
    return {helm, target: await this.k8s.kubeconfigs.target(cluster)};
  }

  async run(
    cluster: string,
    args: string[],
    options: {timeoutMs?: number; input?: string} = {},
  ): Promise<string> {
    const {helm, target} = await this.prepare(cluster);
    try {
      return await runHelm(helm, target, args, options);
    } catch (error) {
      // The cluster may have been recreated with new certificates: write its kubeconfig again next time
      if (isConnectionError(error)) {
        this.k8s.kubeconfigs.invalidate(cluster);
      }
      this.forgetMissing(error);
      throw error;
    }
  }

  /** helm commands that do not talk to a cluster, e.g. `repo add` or `search repo` */
  async local(
    args: string[],
    options: {timeoutMs?: number} = {},
  ): Promise<string> {
    const helm = await this.find();
    if (!helm) {
      throw new HelmMissingError();
    }
    try {
      return await runProcess(helm, args, {
        ...options,
        program: 'helm',
      });
    } catch (error) {
      this.forgetMissing(error);
      throw error;
    }
  }

  /** helm was removed since it was found: look it up again next time */
  private forgetMissing(error: unknown): void {
    if (error instanceof KubectlError && error.exitCode === 'ENOENT') {
      this.found = undefined;
    }
  }
}
