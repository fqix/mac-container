<div align="center">

<img src="resources/icon.png" width="96" alt="Apple Container Tools 图标">

# Apple Container Tools

**在 VS Code 和 Cursor 中管理 [Apple `container`](https://github.com/apple/container)（macOS 原生 Linux 容器）。**

[![VS Code Marketplace](https://img.shields.io/badge/VS%20Code%20Marketplace-install-007ACC?logo=visualstudiocode&logoColor=white)](https://marketplace.visualstudio.com/items?itemName=fqix.apple-container-tools)
[![Open VSX](https://img.shields.io/open-vsx/v/fqix/apple-container-tools?label=Open%20VSX&color=a60ee5)](https://open-vsx.org/extension/fqix/apple-container-tools)
[![CI](https://img.shields.io/github/actions/workflow/status/fqix/mac-container/ci.yml?branch=main&label=CI)](https://github.com/fqix/mac-container/actions/workflows/ci.yml)
[![Platform](https://img.shields.io/badge/platform-macOS%20Apple%20silicon-lightgrey?logo=apple)](#环境要求)
[![License: MIT](https://img.shields.io/github/license/fqix/mac-container)](LICENSE)

[安装](#安装) · [功能](#功能) · [Kubernetes](#kubernetes-集群) · [Remote-SSH](#remote-ssh) · [开发容器](#开发容器) · [设置](#设置) · [English](README.md) | 简体中文

![按 compose 项目分组的容器及其卷和端口](docs/media/overview.gif)

</div>

## 亮点

- 🧭 **一个侧边栏** 管理容器、镜像、网络、卷、镜像仓库、container-compose 项目和 `container` 服务。
- ☸️ **Kubernetes 集群**：像 Lens 一样浏览 `container cluster` 创建的集群，或可停止、可启动的可重启集群。
- 🐧 **Machine**：管理 `container machine` 创建的持久 Linux 环境，使用你在 Mac 上的用户和主目录。
- 🖥️ **把容器、Machine 和 Pod 作为远程工作区打开**：通过 Remote-SSH 连接，不需要端口映射，也不需要常驻 SSH 服务。
- 📦 **不依赖 Docker 的 `devcontainer.json`**，支持 features 和生命周期命令。
- 📝 用 **表单** 运行、编辑容器和构建镜像。
- 🌐 **14 种界面语言**，跟随 VS Code 显示语言：英文、简体中文、繁体中文、日语、韩语、德语、法语、西班牙语、意大利语、巴西葡萄牙语、俄语、波兰语、土耳其语、捷克语，与微软官方扩展一致。

## 环境要求

| | |
|---|---|
| 硬件 | 搭载 Apple 芯片的 Mac |
| macOS | 26 或更高，与 apple/container 的要求一致 |
| `container` CLI | [apple/container](https://github.com/apple/container/releases)，已在 1.8.0 上测试 |
| 编辑器 | VS Code 1.90 及以上，或 Cursor |
| 可选 | [container-compose](https://github.com/mcrich23/container-compose)；Remote - SSH 扩展；`kubectl`（缺少时可下载） |

## 安装

- **VS Code**：[Marketplace](https://marketplace.visualstudio.com/items?itemName=fqix.apple-container-tools)，或在快速打开（`⌘P`）中执行 `ext install fqix.apple-container-tools`。
- **Cursor 及其他 Open VSX 编辑器**：[Open VSX](https://open-vsx.org/extension/fqix/apple-container-tools)。
- **VSIX**：从 [GitHub Releases](https://github.com/fqix/mac-container/releases) 下载后执行 `code --install-extension apple-container-tools-darwin-arm64-0.18.0.vsix`

安装后打开活动栏中的 **Apple Container**；服务未运行时可在视图或状态栏中启动。命令面板里的 **Apple Container: 快速上手** 会带你走完最初几步。

## 功能

### 容器

- 启动、停止、重启、强制终止、删除和清理；**打开 Shell**、**查看日志**、**上传文件...** / **下载...**、**保存为镜像...**（`container commit`）和 **导出为 tar...**（`container export`）。
- **随此工作区启动**：标记工作区需要的容器，打开工作区时自动启动（Apple `container` 没有重启策略）。服务没有运行时会先询问，不会直接启动服务。
- 容器自行停止时弹出通知，可以直接 **查看日志** 或 **启动**。通过扩展执行的停止不会提醒，`appleContainer.notifyOnExit` 可以关闭通知。通知依赖轮询，`appleContainer.refreshInterval` 设为 `0` 时不会有。`container` 1.8.0 不提供退出码，所以分不出正常退出和崩溃。
- 容器、镜像、卷三个视图标题栏里的 **筛选...** 可以按名称、镜像、标签、compose 项目过滤，卷还可以按挂载它的容器过滤。容器视图另外可以只显示运行中的容器。筛选条件按工作区记住。
- 展开容器可看到 **卷** 和 **端口**，包括容器内在监听但未发布的端口。
- 运行中容器的 **文件**：在视图里浏览容器的文件系统，点击文件即可编辑，保存后直接写回容器。**在资源管理器中打开文件夹...** 把容器里的目录加入工作区（`apple-container://<id>/<path>`），可以新建、重命名、删除和拖拽文件。所有操作都以容器自身的用户通过 `container exec` 原地完成，编辑后的文件保留原有的属主和权限；镜像里需要有 `sh`，超过 64 MB 的文件请改用下载。
- **回收磁盘空间** 把运行中容器里已删除文件占用的空间还给 Mac（`container clean`，对容器的文件系统和可写卷执行 trim）；container 1.8.0 每小时也会对所有运行中的容器自动做一次（更早的版本不会），这里用于立刻回收。**系统概览** 可以对所有运行中的容器一起回收。
- **查看资源用量** 显示 CPU、内存、网络和磁盘的实时图表。

  ![实时资源用量图表](docs/media/stats.gif)

- **编辑...** 修改端口、挂载、环境变量、网络、CPU、内存、共享内存（`/dev/shm`）和用户。Apple `container` 不能直接修改已有容器，所以会重建；**保留改动并重建** 会先打快照。

  ![编辑端口与挂载](docs/media/edit.gif)

### 镜像及其他

- 镜像：拉取、打标签、推送、删除、清理、导出 / 导入 OCI 归档；**构建镜像...** 和 **运行...** 打开表单。运行表单还可以设置容器停止后自动删除（`--rm`），以及使用其他 init 镜像（`--init-image`）。其中的 **高级** 部分（编辑时也有）可以转发 SSH agent，启用 Rosetta、只读根文件系统、init 进程或嵌套虚拟化，并设置 capability、DNS 服务器和发布的 socket。表单的设置可以存成命名预设，所有工作区共用；再次运行同一个镜像时，表单会带上上次用的设置。
- 卷：展开卷即可浏览、编辑并保存其中的文件，**在资源管理器中打开**（`apple-container-volume://<volume>/<path>`，在容器的命名卷挂载项上也可用），上传、下载文件，以及导出或导入 `.tar.gz` / `.tar` 归档（**导出归档...** / **导入卷归档...**）。优先复用已挂载该卷的运行中容器，没有时使用空闲自动退出的临时辅助容器。
- 网络（NAT 或仅主机，可设 IPv6 子网和标签）、镜像仓库登录，以及 BuildKit 构建器。
- container-compose 项目自动分组，可整体启动、停止、删除，或 **Compose 启动** / **Compose 停止**。
- 代码上方的快捷操作：构建 Dockerfile，启动或停止 compose 文件，把 Kubernetes 清单应用到当前显示的集群。可用 `editor.codeLens` 隐藏。
- 状态栏可启动或停止服务，并打开 **系统概览**（版本、路径、磁盘占用，可直接清理）。

### Machine

`container machine`（container 1.8.0）创建的 machine 是一个持久的 Linux 环境：启动镜像自带的 `/sbin/init`，账户与你的 Mac 用户一致，Mac 主目录挂载到相同路径。**Machine** 视图列出所有 machine。

- **新建 Machine...** 依次选择镜像（必须带有 `/sbin/init`，例如 `alpine:latest`；输入镜像引用可直接拉取）、名称、CPU、内存和主目录挂载方式。
- **打开 Shell** / **以 root 打开 Shell** 打开登录 shell；终端所在文件夹在主目录下时，从同一路径开始。已停止的 machine 会先启动。
- 启动、停止、重启、**编辑...**（CPU、内存、主目录挂载，下次启动生效）、**设为默认**、日志、启动日志和删除。

### Kubernetes 集群

用 `container cluster`（container 1.8.0）创建的集群和可重启集群在 Activity Bar 上有单独的图标。

**创建 Kubernetes 集群...** 提供两种集群：

- **可重启集群**：节点是扩展创建的容器（`<name>-control-plane`、`<name>-worker-<n>`），标题栏的 **启动集群**、**停止集群** 可用，Mac 重启后也能再启动；直接 `container start` 节点也可以。API server 只发布在默认网络的网关上（`192.168.64.1:6550` 起），局域网访问不到。和 kind 一样会安装 local-path-provisioner 和默认 StorageClass `standard`，卷保存在节点磁盘上，重启后仍在。节点不在容器视图中显示，**Prune** 会保留已停止的节点；但在终端执行 `container prune` 会把它们删掉。不支持共享镜像存储；可在镜像上用 **加载到集群...** 把它复制到每个节点，Pod 不经过镜像仓库就能使用（`:latest` 镜像还要设置 `imagePullPolicy: IfNotPresent`）。节点会为每一层保存完整拷贝，大镜像会比较耗时、占磁盘。节点的 CPU 和内存在创建时选择；之后可以在“节点”上用 **添加 worker 节点...**、在 worker 上用 **移除节点...** 增减节点（移除时会先驱逐 Pod，并删除该节点上的 local-path 卷）。
- **container cluster**：即 `container cluster create`，可以共享本地镜像存储，但 container 1.8.0 无法停止和启动它。

两种集群都可以选择 Kubernetes 版本：默认是 `container cluster` 使用的 kindest/node 镜像（v1.35.5），也可以选择 kind 最新版本发布说明里列出的镜像（从 GitHub Release 读取，按 digest 固定）；还可以输入其他节点镜像引用，例如 v1.31 起的更早版本。

![浏览集群、切换命名空间并应用新建的 ConfigMap](docs/media/clusters.gif)

- 一次显示一个集群，名称在标题上；标题栏可 **切换集群...**、**切换命名空间...**，以及创建、删除集群或把 context 写入 kubeconfig。
- 和 Lens 一样分为节点、工作负载、配置、网络、存储、命名空间、事件、Helm、访问控制和自定义资源（先列出 CRD，再按 API group 列出它们添加的资源类型，显示 `kubectl get` 输出的列），可 **查看 YAML**、**编辑 YAML**（保存时执行 `kubectl replace`）、**Describe**、**删除...**。集群不提供的资源类型（如 VerticalPodAutoscaler）不显示。
- Pod：查看日志（包括上次运行的日志）、打开 Shell、Attach、**在 Remote-SSH 中打开**。工作负载：查看所有 Pod 的日志、重启、扩缩容；CronJob 可手动触发、暂停、恢复。节点：Cordon、Uncordon、Drain。ServiceAccount：生成带 Token 的 kubeconfig。
- Pod 和 Service 可 **端口转发...**；运行中的转发列在 网络 > 端口转发 下。
- Helm（使用 `PATH` 中的 `helm`）：Release 可查看 values、manifest、notes 和历史，可升级、回滚、卸载；可从已添加的 Helm 仓库安装 Chart，安装前可编辑 values。
- **新建资源...** 打开 YAML 模板，编辑器标题栏的 **应用到集群** 应用它（或任意 YAML 文件）。
- 通过 `kubectl` 访问（缺少时询问后从 dl.k8s.io 下载），使用扩展自己维护的 kubeconfig，不改动 `~/.kube/config`。

## Remote-SSH

右键运行中的容器、Machine 或 Pod → **在 Remote-SSH 中打开**，选择要打开的文件夹。新窗口经 `container exec` 连接（Machine 为 `container machine run`，会先启动已停止的 machine；Pod 为 `kubectl exec`），不需要端口或 IP 路由。Machine 以它自己的账户登录，与你的 Mac 用户一致。

- 缺少的 `openssh-server`、`bash`、`wget` 会用镜像自带的包管理器安装（需要访问外网）；Pod 的容器需以 root 运行。
- `~/.ssh/config` 只多一行 `Include ~/.ssh/apple-container/config`；主机条目和密钥对放在 `~/.ssh/apple-container/`。

## 开发容器

**在开发容器中打开文件夹** 用内置的 [Dev Containers CLI](https://github.com/devcontainers/cli) 按 `devcontainer.json` 创建容器，再通过 Remote-SSH 打开。下次打开会复用容器，配置有改动时询问是否重建；窗口的远程菜单提供 **重建容器** 和 **在本地重新打开文件夹**。

还没有配置？**添加 Dev Container 配置...**（命令面板或文件夹右键菜单）用官方 [Dev Container 模板](https://containers.dev/templates) 生成配置，可选择模板选项和 Feature。模板随插件打包，离线也能用；需要 Docker Compose 或 Docker 守护进程的模板，以及需要 Docker 或 GPU 的 Feature，不会列出。还可以选择用官方安装脚本在 `postCreateCommand` 里安装 Claude Code、Codex、opencode、Kimi Code、MiMo Code 或 Qwen Code，并把它们加入 bash 和 zsh 的 `PATH`。

| 配置项 | 支持情况 |
|---|---|
| `image`、`build`、`features`、挂载、环境变量、用户、生命周期命令 | ✅ |
| `appPort`、`capAdd`、`init`、`overrideCommand`、`hostRequirements` | ✅ |
| `customizations.vscode.extensions` | ✅ 窗口连上后安装 |
| `forwardPorts` | ⚠️ 由 Remote-SSH 转发，不发布 |
| `runArgs`、`privileged` | ⚠️ 见[已知限制](#已知限制) |
| `securityOpt`、`dockerComposeFile` | ❌ |

## 已知限制

Apple `container` 的每个容器都是独立的轻量虚拟机，而不是共享 Docker daemon 的进程（基于 1.8.0 核实）。`devcontainer.json` 中没有对应能力的 Docker 选项会被丢弃并给出警告。

| Docker 选项 | Apple `container` 中 |
|---|---|
| `--privileged` | 转为 `--cap-add ALL`。 |
| `--ipc`、`--pid`、`--userns`、`--cgroupns`、`--network host` | 不支持：没有共享的宿主内核。 |
| `--device`、`--gpus`、挂载 `/dev`、`/proc`、`/sys` | 不支持：宿主是 macOS。 |
| `--security-opt`、`--add-host`、`--hostname`、Docker Compose、Docker-in-Docker | 不支持。 |

每个容器的内存是固定的（默认 1 GB），开发容器使用 `appleContainer.devcontainer.memory`。

## 设置

| 设置项 | 默认值 | 说明 |
|---|---|---|
| `appleContainer.path` | `container` | `container` CLI，也会在 `/opt/homebrew/bin`、`/usr/local/bin` 中查找 |
| `appleContainer.composePath` | `container-compose` | `container-compose` CLI |
| `appleContainer.kubectlPath` | | 浏览集群用的 `kubectl`；留空时使用 `PATH` 中的，再用下载的 |
| `appleContainer.helmPath` | | Helm 分组用的 `helm`；留空时使用 `PATH` 中的 |
| `appleContainer.cluster.kubeconfig` | | 创建、删除集群时更新的 kubeconfig；留空时用 `KUBECONFIG`，否则 `~/.kube/config` |
| `appleContainer.insecureRegistries` | `[]` | 使用 http 访问的镜像仓库 |
| `appleContainer.refreshInterval` | `5` | 视图可见时的刷新间隔（秒），`0` 关闭 |
| `appleContainer.statsInterval` | `2` | 资源用量图表的采样间隔（秒） |
| `appleContainer.execShell` | `/bin/sh` | **打开 Shell** 使用的 shell |
| `appleContainer.logTail` | `200` | 日志先显示的行数，`0` 表示全部 |
| `appleContainer.notifyOnExit` | `true` | 容器自行停止时弹出通知 |
| `appleContainer.sshUser` | | **在 Remote-SSH 中打开** 的登录用户；留空使用容器自身的用户 |
| `appleContainer.devcontainer.memory` | `4G` | 开发容器的内存，`hostRequirements.memory` 更大时以它为准 |

## 常见问题

<details>
<summary><b>工作区在远程（SSH、Dev Containers、WSL）时能用吗？</b></summary>

可以。插件运行在本地 UI 端，管理的始终是这台 Mac 上的容器。构建镜像和 Compose 需要本机上的文件。
</details>

<details>
<summary><b>Remote-SSH 卡在下载 VS Code Server。</b></summary>

容器无法访问外网时，开启 `remote.SSH.localServerDownload`，改为在 Mac 上下载后复制进容器。
</details>

<details>
<summary><b><code>Compose 停止</code> 后容器还在。</b></summary>

`container-compose down`（1.2.0）只停止、不删除容器。需要删除时在项目上用 **删除全部容器**。
</details>

## 参与贡献

欢迎提交 Issue 和 Pull Request，见 [CONTRIBUTING.md](CONTRIBUTING.md) 和 [CHANGELOG](CHANGELOG.md)。本插件基于 [apple/container](https://github.com/apple/container)、[container-compose](https://github.com/mcrich23/container-compose) 和 [Dev Containers CLI](https://github.com/devcontainers/cli)。

## 许可证

[MIT](LICENSE)
