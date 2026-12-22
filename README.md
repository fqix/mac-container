<div align="center">

<img src="resources/icon.png" width="96" alt="Apple Container Tools icon">

# Apple Container Tools

**Manage [Apple `container`](https://github.com/apple/container), native Linux containers on macOS, from VS Code and Cursor.**

[![VS Code Marketplace](https://img.shields.io/badge/VS%20Code%20Marketplace-install-007ACC?logo=visualstudiocode&logoColor=white)](https://marketplace.visualstudio.com/items?itemName=fqix.apple-container-tools)
[![Open VSX](https://img.shields.io/open-vsx/v/fqix/apple-container-tools?label=Open%20VSX&color=a60ee5)](https://open-vsx.org/extension/fqix/apple-container-tools)
[![CI](https://img.shields.io/github/actions/workflow/status/fqix/mac-container/ci.yml?branch=main&label=CI)](https://github.com/fqix/mac-container/actions/workflows/ci.yml)
[![Platform](https://img.shields.io/badge/platform-macOS%20Apple%20silicon-lightgrey?logo=apple)](#requirements)
[![License: MIT](https://img.shields.io/github/license/fqix/mac-container)](LICENSE)

[Install](#installation) · [Features](#features) · [Kubernetes](#kubernetes-clusters) · [Remote-SSH](#remote-ssh) · [Dev containers](#dev-containers) · [Settings](#settings) · English | [简体中文](README.zh-CN.md)

![Containers grouped by compose project, with their volumes and ports](docs/media/overview.gif)

</div>

## Highlights

- 🧭 **One sidebar** for containers, images, networks, volumes, registries, container-compose projects and the `container` service.
- ☸️ **Kubernetes clusters** of `container cluster`, or restartable ones that can be stopped and started, browsed like Lens.
- 🐧 **Machines** of `container machine`: persistent Linux environments with your Mac user and home directory.
- 🖥️ **Containers, machines and pods as remote workspaces** over Remote-SSH, with no published port or running SSH daemon.
- 📦 **`devcontainer.json` without Docker**, features and lifecycle commands included.
- 📝 **Forms** to run, edit and build containers and images.
- 🌐 **14 languages**, following the VS Code display language: English, Simplified and Traditional Chinese, Japanese, Korean, German, French, Spanish, Italian, Brazilian Portuguese, Russian, Polish, Turkish and Czech, the same set as Microsoft's own extensions.

## Requirements

| | |
|---|---|
| Hardware | Mac with Apple silicon |
| macOS | 26 or later, as apple/container requires |
| `container` CLI | [apple/container](https://github.com/apple/container/releases), tested with 1.8.0 |
| Editor | VS Code 1.90 or later, or Cursor |
| Optional | [container-compose](https://github.com/mcrich23/container-compose); the Remote - SSH extension; `kubectl` (downloaded on request) |

## Installation

- **VS Code**: [Marketplace](https://marketplace.visualstudio.com/items?itemName=fqix.apple-container-tools), or `ext install fqix.apple-container-tools` in Quick Open (`⌘P`).
- **Cursor and other Open VSX editors**: [Open VSX](https://open-vsx.org/extension/fqix/apple-container-tools).
- **VSIX** from [GitHub Releases](https://github.com/fqix/mac-container/releases): `code --install-extension apple-container-tools-darwin-arm64-0.17.0.vsix`

Then open **Apple Container** in the activity bar; if the service is stopped, start it from there or the status bar. **Apple Container: Get Started** in the Command Palette walks through the first steps.

## Features

### Containers

- Start, stop, restart, kill, delete and prune; **Attach Shell**, **View Logs**, **Upload Files...** / **Download...**, **Save as Image...** (`container commit`) and **Export to tar...** (`container export`).
- **Start with This Workspace** marks the containers a workspace needs: they start when it opens, since Apple `container` has no restart policy. If the service is not running, you are asked before it is started.
- A container that stops on its own shows a notification with **View Logs** and **Start**. Stops made through the extension are not reported, and `appleContainer.notifyOnExit` turns the notifications off. They rely on polling, so there are none with `appleContainer.refreshInterval` set to `0`. `container` 1.8.0 reports no exit code, so a clean exit and a crash look the same.
- **Filter...** in the title bar of the Containers, Images and Volumes views narrows them by name, image, label, compose project or, for volumes, the containers that mount them. The Containers view can also show running containers only. Filters are remembered per workspace.
- Expand a container for its **Volumes** and **Ports**, including ports it listens on without publishing them.
- **Files** of a running container: browse its filesystem in the view, click a file to edit it and save it back into the container. **Open Folder in Explorer...** adds a container folder to the workspace (`apple-container://<id>/<path>`), where you can create, rename, delete and drag files. Everything runs through `container exec` as the container's own user, in place, so edited files keep their owner and mode; the image needs `sh`, and files over 64 MB are downloaded instead.
- **Reclaim Disk Space** gives the space of files deleted inside a running container back to the Mac (`container clean`, which trims its filesystem and writable volumes); container 1.8.0 also does this for every running container once an hour (earlier versions never do), so this is for getting the space back right away. **System Overview** does it for all running containers.
- **Show Stats** for live CPU, memory, network and disk charts.

  ![Live stats charts](docs/media/stats.gif)

- **Edit...** changes ports, mounts, environment, networks, CPUs, memory, shared memory (`/dev/shm`) and user. Apple `container` cannot change these in place, so the container is recreated; **Keep Changes and Recreate** snapshots it first.

  ![Editing ports and mounts](docs/media/edit.gif)

### Images and more

- Images: pull, tag, push, delete, prune, export / import OCI archives; **Build Image...** and **Run...** open forms. The run form can also delete the container when it stops (`--rm`) and use another init image (`--init-image`); its **Advanced** section, also when editing, forwards the SSH agent, turns on Rosetta, a read-only root filesystem, an init process or nested virtualization, and sets capabilities, DNS servers and published sockets. Its settings can be saved as named presets shared by all workspaces, and the form starts from what the image was last run with.
- Volumes: expand a volume to browse, edit and save its files, **Open in Explorer** (`apple-container-volume://<volume>/<path>`, also on a container's volume mount), upload and download files, and back up or restore `.tar.gz` / `.tar` archives (**Export Archive...** / **Import Volume Archive...**). Uses a running container that mounts the volume, or a short-lived helper container when none does.
- Networks (NAT or host-only, with IPv6 subnets and labels), registry logins, and the BuildKit builder.
- container-compose projects are grouped, with start, stop, delete and **Compose Up** / **Compose Down**.
- Actions above the code: build a Dockerfile, bring a compose file up or down, apply a Kubernetes manifest to the shown cluster. `editor.codeLens` hides them.
- The status bar starts or stops the service and opens the **System Overview** (versions, paths, disk usage with prune).

### Machines

A machine of `container machine` (container 1.8.0) is a persistent Linux environment that boots the image's `/sbin/init`, with an account matching your Mac user and your Mac home directory mounted at the same path. The **Machines** view lists them.

- **New Machine...** picks an image (it must have `/sbin/init`, such as `alpine:latest`; type a reference to pull it), a name, CPUs, memory and how the home directory is mounted.
- **Open Shell** / **Open Root Shell** open a login shell, in the terminal's folder when it is under your home directory; a stopped machine boots first.
- Start, stop, restart, **Edit...** (CPUs, memory, home mount; applied on the next boot), **Set as Default**, logs, boot logs and delete.

### Kubernetes clusters

Clusters created with `container cluster` (container 1.8.0) and restartable clusters have their own Activity Bar icon.

**Create Kubernetes Cluster...** offers two kinds:

- **Restartable cluster**: its nodes are containers the extension creates (`<name>-control-plane`, `<name>-worker-<n>`), so **Start Cluster** and **Stop Cluster** in the title bar work, also after the Mac restarts; a plain `container start` of its nodes works too. The API server is published on the default network's gateway only (`192.168.64.1:6550` and up), not on the network. Like kind, it installs local-path-provisioner with the default StorageClass `standard`; volumes live on the node's disk and survive restarts. The nodes are left out of the Containers view, and **Prune** keeps stopped ones; `container prune` in a terminal would delete them. It has no shared image store; **Load into Cluster...** on an image copies it into every node, so pods can run it without a registry (`:latest` images also need `imagePullPolicy: IfNotPresent`). Nodes keep a full copy of every layer, so large images take time and disk space. The CPUs and memory of the nodes are chosen when creating it; **Add Worker...** on Nodes and **Remove Node...** on a worker change their number later (removing drains the worker and deletes its local-path volumes).
- **container cluster**: `container cluster create`, which can share the local image store but cannot be stopped and started with container 1.8.0.

Both ask for the Kubernetes version: the kindest/node image `container cluster` uses by default (v1.35.5), or one of the images the latest kind release lists (read from its GitHub release notes, pinned by digest); type another node image reference to use that, e.g. an older version from v1.31 on.

![Browsing a cluster, switching namespace and applying a new ConfigMap](docs/media/clusters.gif)

- One cluster at a time, named in the title: **Switch Cluster...**, **Switch Namespace...**, and create, delete or write a cluster's kubeconfig context from the title bar.
- Like Lens: Nodes, Workloads, Config, Network, Storage, Namespaces, Events, Helm, Access Control and Custom Resources (the definitions, then their kinds by API group, with the columns `kubectl get` prints), with **View YAML**, **Edit YAML** (saving runs `kubectl replace`), **Describe** and **Delete...**. Kinds the cluster does not serve, such as VerticalPodAutoscalers, are left out.
- Pods: logs (also of the previous container), shell, attach and **Open in Remote-SSH**. Workloads: logs of all their pods, restart and scale; CronJobs trigger, suspend and resume. Nodes: cordon, uncordon and drain. ServiceAccounts: a kubeconfig with a token.
- **Forward Port...** on pods and services; running forwards are listed under Network > Port Forwarding.
- Helm (with the `helm` on `PATH`): releases with their values, manifest, notes and history, upgrade, roll back and uninstall; charts of your Helm repositories to install with editable values.
- **New Resource...** opens a YAML template; **Apply to Cluster** in the editor title applies it, or any YAML file.
- Runs `kubectl` (offered for download from dl.k8s.io when missing) with a kubeconfig the extension keeps itself; `~/.kube/config` is left alone.

## Remote-SSH

Right-click a running container, a machine or a pod → **Open in Remote-SSH** and pick a folder. The window connects through `container exec` (`container machine run` for machines, which boots a stopped one; `kubectl exec` for pods), so no port or IP route is needed. A machine logs in as its own account, which matches your Mac user.

- Missing `openssh-server`, `bash` or `wget` is installed with the image's package manager (needs network access); a pod's container must run as root.
- `~/.ssh/config` gets one `Include ~/.ssh/apple-container/config` line; host entries and the key pair stay in `~/.ssh/apple-container/`.

## Dev containers

**Open Folder in Dev Container** creates the container from `devcontainer.json` with the bundled [Dev Containers CLI](https://github.com/devcontainers/cli) and opens it over Remote-SSH. The next open reuses it and asks to rebuild when the configuration changed; the window's Remote menu offers **Rebuild Container** and **Reopen Folder Locally**.

No configuration yet? **Add Dev Container Configuration...** (Command Palette or a folder's context menu) writes one from an official [Dev Container Template](https://containers.dev/templates) with its options and Features. The Templates ship with the extension, so this works offline; those that need Docker Compose or a Docker daemon, and Features that need Docker or a GPU, are left out. It can also install Claude Code, Codex, opencode, Kimi Code, MiMo Code or Qwen Code with their official install scripts in `postCreateCommand`, and put them on `PATH` for bash and zsh.

| Property | Support |
|---|---|
| `image`, `build`, `features`, mounts, env, users, lifecycle commands | ✅ |
| `appPort`, `capAdd`, `init`, `overrideCommand`, `hostRequirements` | ✅ |
| `customizations.vscode.extensions` | ✅ installed when the window connects |
| `forwardPorts` | ⚠️ forwarded by Remote-SSH, not published |
| `runArgs`, `privileged` | ⚠️ see [Limitations](#limitations) |
| `securityOpt`, `dockerComposeFile` | ❌ |

## Limitations

Each Apple `container` container is its own lightweight VM, not a process on a shared Docker daemon (checked against 1.8.0). Docker options without an equivalent are dropped with a warning in `devcontainer.json`.

| Docker option | In Apple `container` |
|---|---|
| `--privileged` | Becomes `--cap-add ALL`. |
| `--ipc`, `--pid`, `--userns`, `--cgroupns`, `--network host` | Not available: no shared host kernel. |
| `--device`, `--gpus`, mounts of `/dev`, `/proc`, `/sys` | Not available: the host is macOS. |
| `--security-opt`, `--add-host`, `--hostname`, Docker Compose, Docker-in-Docker | Not available. |

Memory is fixed per container (1 GB by default); dev containers get `appleContainer.devcontainer.memory`.

## Settings

| Setting | Default | Description |
|---|---|---|
| `appleContainer.path` | `container` | `container` CLI; also looked up in `/opt/homebrew/bin` and `/usr/local/bin`. |
| `appleContainer.composePath` | `container-compose` | `container-compose` CLI. |
| `appleContainer.kubectlPath` | | `kubectl` for clusters; empty uses `PATH`, then a downloaded one. |
| `appleContainer.helmPath` | | `helm` for the Helm section; empty uses `PATH`. |
| `appleContainer.cluster.kubeconfig` | | Kubeconfig that cluster create and delete update; empty: `KUBECONFIG`, else `~/.kube/config`. |
| `appleContainer.insecureRegistries` | `[]` | Registries reached over plain http. |
| `appleContainer.refreshInterval` | `5` | Refresh interval in seconds while a view is visible; `0` disables it. |
| `appleContainer.statsInterval` | `2` | Sampling interval of the stats charts in seconds. |
| `appleContainer.execShell` | `/bin/sh` | Shell started by **Attach Shell**. |
| `appleContainer.logTail` | `200` | Log lines shown first; `0` shows everything. |
| `appleContainer.notifyOnExit` | `true` | Notify when a container stops on its own. |
| `appleContainer.sshUser` | | User for **Open in Remote-SSH**; empty uses the container's own user. |
| `appleContainer.devcontainer.memory` | `4G` | Memory for dev containers, or `hostRequirements.memory` when larger. |

## FAQ

<details>
<summary><b>Does it work when my workspace is remote (SSH, Dev Containers, WSL)?</b></summary>

Yes. The extension runs on the local UI side and manages the containers of your Mac. Building images and Compose need files on this Mac.
</details>

<details>
<summary><b>Remote-SSH hangs while downloading the VS Code server.</b></summary>

Without internet access in the container, enable `remote.SSH.localServerDownload` so the server is downloaded on the Mac and copied in.
</details>

<details>
<summary><b><code>Compose Down</code> left the containers behind.</b></summary>

`container-compose down` (1.2.0) stops but does not remove them. Use **Delete All Containers** on the project.
</details>

## Contributing

Issues and pull requests are welcome; see [CONTRIBUTING.md](CONTRIBUTING.md) and the [CHANGELOG](CHANGELOG.md). Built on [apple/container](https://github.com/apple/container), [container-compose](https://github.com/mcrich23/container-compose) and the [Dev Containers CLI](https://github.com/devcontainers/cli).

## License

[MIT](LICENSE)
