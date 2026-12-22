# Changelog

## Unreleased

- The run and edit forms have an **Advanced** section: SSH agent forwarding, Rosetta, read-only root filesystem, init process, nested virtualization, capabilities, DNS servers and published sockets
- **Load into Cluster...** on an image copies it into every node of a running restartable cluster, like `kind load`, so pods can use locally built images without a registry
- Restartable clusters: choose the CPUs and memory of the nodes when creating one, **Add Worker...** to a running cluster, and **Remove Node...** to drain and delete a worker
- Actions above the code: **Build Image...** in Dockerfiles, **Compose Up** and **Compose Down** in compose files, **Apply to Cluster** in Kubernetes manifests

## 0.17.0

- Tested with `container` 1.8.0; the README now notes that 1.8.0 gives the space of deleted files back every hour by itself, so **Reclaim Disk Space** is for getting it back right away
- Restartable cluster nodes whose kernel cannot use the nftables backend switch to legacy iptables, as the nodes of `container cluster` do since container 1.8.0 (clusters created from this version on)
- The bundled Dev Containers CLI is updated to `@devcontainers/cli` 0.92.0

## 0.16.0

- **Save as Image...** commits a running or stopped container's filesystem changes to a new image (`container commit`), and **Export to tar...** exports a container's root filesystem as a tar archive (`container export`)
- Expand a volume in the **Volumes** view to browse, open, edit and save its files directly, or use **Open in Explorer** (also on a container's named volume mount) to add `apple-container-volume://<volume>/<path>` to the workspace; **Upload Files...** and **Download...** copy files and folders in and out. Uses a running container that already mounts the volume, or a short-lived helper container when none does
- **Export Archive...** and **Import Volume Archive...** back up and restore volumes as `.tar.gz`, `.tgz` or `.tar` archives, merging with or replacing existing files, or creating a new volume from an archive
- New extension icon: the container of the Activity Bar icon, in white on a teal to blue background, which stays readable at small sizes
- A container that stops on its own shows a notification with **View Logs** and **Start**; stops made through the extension are not reported, and `appleContainer.notifyOnExit` turns it off
- **Start with This Workspace** on a container starts it when the workspace opens, asking first when the service is not running
- **Filter...** in the Containers, Images and Volumes views narrows them by name, image, label, compose project or the containers using a volume; the Containers view can show running containers only
- The run form saves its settings as named presets, and starts from what the image was last run with
- **Get Started** walkthrough: install the CLI, start the service, run a container, open it over Remote-SSH and use a dev container

## 0.15.0

- The Kubernetes view gets the rest of Lens's sections: **Helm** (releases and the charts of your Helm repositories) and **Access Control** (ServiceAccounts, Roles, ClusterRoles and their bindings); Workloads adds ReplicationControllers, Config adds ResourceQuotas, LimitRanges, HorizontalPodAutoscalers, PodDisruptionBudgets, PriorityClasses, RuntimeClasses, Leases and webhook configurations, Network adds Endpoints, EndpointSlices, IngressClasses and NetworkPolicies. VerticalPodAutoscalers and admission policies are listed when the cluster serves them
- **Edit YAML** opens an object as an editable file; saving runs `kubectl replace`, which refuses to overwrite a newer change
- Helm releases: **View Values**, **View Manifest**, **View Notes**, **View History**, **Upgrade...** (pick a chart version, edit the values), **Roll Back...** and **Uninstall...**; charts: **Install...** with editable values; **Add Helm Repository...**, **Update Helm Repositories** and **Remove Repository...**. Uses the `helm` on `PATH` or `appleContainer.helmPath`
- **Forward Port...** on pods and services runs `kubectl port-forward`; the forwards are listed under Network > Port Forwarding, where they open in the browser or stop
- Nodes: **Cordon**, **Uncordon** and **Drain...**; CronJobs: **Trigger...**, **Suspend** and **Resume**; Jobs: **Suspend** and **Resume**; pods: **Attach** and **View Previous Logs**; **View Logs** on Deployments, StatefulSets, DaemonSets, ReplicaSets and Jobs follows the logs of all their pods; ServiceAccounts: **Create Kubeconfig...** with a token of the chosen lifetime
- Fix **Open in Remote-SSH** on a pod of a restartable cluster: its SSH host entry was dropped right after being written, so Remote-SSH could not resolve the host

## 0.14.0

- **Create Kubernetes Cluster...** can create a restartable cluster: its nodes are containers the extension creates, so **Start Cluster** and **Stop Cluster** work, also after the Mac restarts, which `container cluster` in container 1.7.1 does not support
- **Prune** in the Containers view keeps the stopped nodes of restartable clusters
- Restartable clusters get kind's local-path storage with the default StorageClass `standard`
- The Kubernetes view lists Custom Resources like Lens: the CustomResourceDefinitions, then the kinds they add by API group, with their Ready status and the columns `kubectl get` prints; **New Resource...** on a kind opens a manifest with its `apiVersion` and `kind`
- **Create Kubernetes Cluster...** asks for the Kubernetes version: the default node image, the images the latest kind release lists, or a typed node image reference
- **Files** under a running container in the Containers view browses its filesystem; files open in an editor and save back into the container. **Open Folder in Explorer...** adds a container folder to the workspace, where files can be created, renamed, deleted and dragged

## 0.13.0

- The extension is also available in Traditional Chinese, Japanese, Korean, German, French, Spanish, Italian, Brazilian Portuguese, Russian, Polish, Turkish and Czech, following the VS Code display language

## 0.12.0

- Editing a container keeps its masked and read-only paths (`--masked-path`, `--read-only-path`), which recreating it used to reset to the defaults
- Fix **Run...** in the Images view (inline button or context menu) starting a container right away with default settings instead of opening the run form
- **Reclaim Disk Space** on a running container, and **Reclaim Space** in System Overview for all of them, give the space of files deleted inside containers back to the Mac with `container clean`, and report how much `system df` shrank
- **Create Network...** also asks for an IPv6 subnet, NAT or host-only (`--internal`) mode and labels; the Networks view shows the mode as NAT or host-only and lists a network's labels
- The run and edit forms set the size of `/dev/shm` (`--shm-size`), which editing a container now keeps instead of resetting; the run form can delete the container when it stops (`--rm`) and use another init image (`--init-image`)

## 0.11.0

- **Add Dev Container Configuration...** can also install Kimi Code, MiMo Code and Qwen Code with their official install scripts, put on `PATH` for bash and zsh like the other agents
- **Add Dev Container Configuration...** lists every file of the folder the Template would write over (such as a `.devcontainer/Dockerfile`) before replacing them, and moves a root `.devcontainer.json` to the Trash so the folder keeps one configuration
- Coding agents whose install fails in `postCreateCommand` are named in the dev container log instead of passing silently, a later run adds the PATH line of a newly chosen agent, and generated files are writable even when the extension's own files are read-only
- Fix `there is no registered task type 'appleContainer'` when running image pulls, builds or dev container tasks: the extension now declares its task type

## 0.10.0

- **Machines** view for the machines of `container machine` (container 1.7.1), persistent Linux environments with your Mac user and home directory: **New Machine...** picks an image with `/sbin/init`, a name, CPUs, memory and the home mount; each machine has **Open Shell** / **Open Root Shell**, start, stop, restart, **Edit...** (applied on the next boot), **Set as Default**, logs, boot logs, delete and **Open in Remote-SSH**, which connects through `container machine run` and logs in as the machine's account. The view is hidden for a `container` without machines
- **Add Dev Container Configuration...** (Command Palette, a folder's context menu, or the button when no `devcontainer.json` is found) writes a `devcontainer.json` from an official [Dev Container Template](https://containers.dev/templates), asking for its options and Features. The 21 Templates Apple container can run ship with the extension and are applied without network access; those that need Docker Compose or a Docker daemon, and Features that need Docker or a GPU, are left out. Claude Code, Codex and opencode can be installed by `postCreateCommand` with their official install scripts and are put on `PATH` for bash and zsh. An existing configuration is only replaced after asking
- Fix **Build Image** from a Dockerfile's context menu in the explorer starting a build right away with default options instead of opening the build form

## 0.9.0

- The Images view groups tags under their repository, like `docker images`: `ubuntu` lists `22.04` and `latest`
- Images built reproducibly with their creation time set to 1970 (such as `ubuntu:latest`, Ubuntu 26.04) show the time from their `org.opencontainers.image.created` label or history instead of "57 years ago"

## 0.8.0

- **Show System Overview** (the status bar menu and the Command Palette, also under **Show Disk Usage**) opens a panel with the service version, host and paths, and the disk usage of images, containers and volumes with how much can be reclaimed and a **Prune** button for each, instead of raw JSON; **Show JSON** still opens the CLI output
- **Kubernetes Clusters**, in its own Activity Bar icon, for the clusters of `container cluster` (container 1.7.1). The view shows one cluster at a time, named in its title: **Switch Cluster...** picks another, and the title bar menu creates, deletes or inspects a cluster and writes or copies its context. Like Lens, each cluster lists its Nodes, Workloads, Config, Network, Storage, Namespaces and Events, with **View YAML**, **Describe** and **Delete...** on every object, logs, shell and **Open in Remote-SSH** for pods (sshd runs on the connection through `kubectl exec`, set up like a container's; the pod's container must run as root), restart and scale for workloads, and the node containers' own shell, logs and stats. **Switch Namespace...** limits the lists to one namespace; **New Resource...** opens a YAML template of a kind in that namespace, and **Apply to Cluster** in the editor title applies it, or any YAML file, with `kubectl apply`. Browsing runs `kubectl` (`appleContainer.kubectlPath`, else `PATH`; if there is none it offers to download the cluster's version from dl.k8s.io and checks its SHA-256) with a kubeconfig the extension keeps per cluster. `appleContainer.cluster.kubeconfig` picks the kubeconfig that create and delete update; the view is hidden for a `container` without clusters

## 0.7.1

- Tested with Apple `container` 1.7.1, which refuses more CPUs than the Mac has cores: a dev container whose `hostRequirements.cpus` asks for more gets all cores with a warning in its terminal instead of failing to start, and the run and edit form reports the limit before recreating the container

## 0.7.0

- Installing `openssh-server` and the other packages Remote-SSH needs shows the package manager's output in a terminal instead of a progress notification. A dev container shows its build and this preparation as steps of one terminal, each with its result and duration
- Dev container windows offer **Rebuild Container**, **Rebuild Container Without Cache**, **Reopen Folder Locally** and **Show Dev Container Log** in the Remote indicator menu and the Command Palette; a rebuild reopens the folder locally while the container is created again, then reconnects the same window
- **Ports** of a running container lists the TCP ports it listens on without publishing them, opened through the container IP without recreating it; ports listening only on loopback are flagged as unreachable from the Mac
- The BuildKit builder is listed among the containers again, with its own icon and the builder commands, instead of in a separate Builder view
- **Open in Remote-SSH** picks the folder by browsing the container as the login user, instead of typing its path
- Dev container extensions pinned to a version (`publisher.name@1.2.3`) are matched by their id: a later entry for the same extension replaces an earlier one instead of installing both, `-publisher.name` removes a pinned entry, and an installed extension counts as present only at the pinned version

## 0.6.0

- Remote windows, such as a dev container over Remote-SSH, no longer show the Apple Container views, commands and menus; the extension only installs the dev container's extensions there. It now activates in every window to do so reliably, and local windows show the status bar item and poll the service only once the extension is used
- Fix `Downloading VS Code Server failed - please install either curl or wget on the remote` when reconnecting to a container whose VS Code server is still running: containers without a working wget or curl (including BusyBox-only images such as Alpine) get GNU wget installed when they are opened over Remote-SSH

## 0.5.0

- Build images from a form with build arguments, secrets, labels, target stage, platforms (including multi-platform images), no cache, pull and SSH agent forwarding; the options are remembered per Dockerfile
- Show the BuildKit builder in its own Builder view with start, stop, restart, logs and delete, instead of among the containers
- Install the `customizations.vscode.extensions` of a dev container, including those of its features, when its Remote-SSH window connects, once per container; works in VS Code and Cursor

## 0.4.1

- Apply `hostRequirements.cpus` / `memory` to dev containers again; the Dev Containers CLI only checks them
- Give dev containers 4 GB of memory by default instead of the 1 GB Apple container default, configurable with `appleContainer.devcontainer.memory`
- Fix `Error fetching image details: No manifest found` when a dev container's base image is not stored locally: the Dev Containers CLI looked the image up for the macOS host platform and then pulled the whole image just to read its metadata; it now looks up `linux/arm64`

## 0.4.0

- Create dev containers with the bundled Dev Containers CLI (`@devcontainers/cli` 0.90.0) through a docker-compatible shim for Apple `container`: `devcontainer.json` features are now installed, and lifecycle commands, variables and image metadata follow the reference implementation. Nothing extra needs to be installed
- `runArgs` and features that use Docker-only options no longer fail the container start: unsupported options are dropped with a warning, and `--privileged` becomes `--cap-add ALL`
- `forwardPorts` are no longer published; Remote-SSH forwards ports it detects, and `appPort` is still published

## 0.3.0

- Open folders in dev containers from `devcontainer.json`: image or Dockerfile builds, workspace mount, mounts, `containerEnv` / `remoteEnv`, users, ports, CPUs and memory, `runArgs` and all lifecycle commands; containers are reused and rebuilt when the configuration changes
- Run and edit containers in a form with ports, mounts, environment variables (including `.env` import), networks, CPUs, memory, user and working directory
- Upload files and folders to running containers and download them, browsing the container filesystem
- Push images, and export or import them as OCI tar archives; loopback registries and `appleContainer.insecureRegistries` are reached over http
- Add the managed Remote-SSH hosts to the user's SSH config automatically
- Fix SSH sessions missing the container's environment variables (image `ENV`, `--env`)

## 0.2.0

- Open running containers as Remote-SSH workspaces through `container exec`, with automatic OpenSSH server installation and the container's user or an `appleContainer.sshUser` override
- Keep Remote-SSH host entries and keys in a dedicated directory, included from the user's SSH config
- Suggest Docker-style random container names and run optional shell scripts with `/bin/sh -c`, replacing the image's entrypoint when a script is provided
- Fix terminal tasks in windows with no workspace folder open, with end-to-end coverage for empty windows
- Organize extension source modules by responsibility

## 0.1.0

Initial release.

- Containers, Images, Networks, Volumes and Registries views for Apple `container`
- Container lifecycle: start, stop, restart, kill, delete, logs, boot logs, shell, inspect, prune
- Containers expand into Volumes and Ports when they have any; ports open in the browser
- container-compose projects grouped in the Containers view, with Compose Up / Down and group actions
- Edit published ports and mounts of a container (recreates it, optionally keeping its filesystem changes)
- Live stats charts (CPU, memory, network I/O, block I/O)
- Image pull, build (from Dockerfile / Containerfile), run, tag, delete, prune
- Registry login / logout with the password passed on stdin
- Status bar item for the container system service: start, stop, status, disk usage, logs
- English and Simplified Chinese
