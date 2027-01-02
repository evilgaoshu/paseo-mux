<div align="center">

<img src="plugin/assets/icon.png" alt="paseo-mux icon" width="84" height="84" />

# paseo-mux

**编码 Agent 照常跑在 tmux 里，用 Paseo 在电脑或手机上和它对话。**

一款 [Paseo](https://paseo.sh) 插件（界面名称 **Mux**），支持运行在 **tmux**、**herdr-core** 或 **[Rex](https://superlogical.ai/rex)** 面板中的 Claude Code、Codex、Antigravity（`agy`）和 [Pi](https://github.com/earendil-works/pi)。

[English](README.md) · **简体中文**

[![Paseo](https://img.shields.io/badge/Paseo-%E2%89%A5%200.20.0-3B4A44?style=flat-square)](https://paseo.sh)
[![CI](https://img.shields.io/github/actions/workflow/status/evilgaoshu/paseo-mux/ci.yml?branch=main&label=CI&style=flat-square)](https://github.com/evilgaoshu/paseo-mux/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-MIT-3B4A44?style=flat-square)](LICENSE)

[安装](#安装) · [界面截图](#界面截图) · [支持范围](#支持范围) · [Mux 还是内置 Agent](#选择-mux-还是-paseo-内置-agent) · [已知限制](#已知限制) · [文档](#文档)

</div>

![终端面板通过 Mux 接入 Paseo 桌面端与手机端的 Chat 与 Terminal](docs/images/hero-banner.svg)

## 为什么用 Mux

- **直接接管正在运行的 Agent。** 在终端里、通过 SSH 或脚本启动的 Agent 都会出现在 Paseo 中。Mux 直接连接正在运行的进程，不会另起一个。
- **Chat 和终端操作同一个进程。** 在 Chat 里看完整历史、发消息和文件、中途 Steer 或 Stop；想看真实终端时，随时打开。
- **用手机处理。** 离开电脑也能看到哪个 Agent 在等你，批准或拒绝请求，接着往下聊。
- **一屏看全部。** 所有后端的面板（包括远程 `herdr-core` 主机）都在一个界面里，**Needs you** 和 **Finished** 一目了然。
- **纯本地。** 插件自身不发起任何网络请求，也不读取凭证。

## 安装

在运行 Agent 的机器上需要：[Paseo](https://paseo.sh) `>= 0.20.0`、Node `^22.13.0 || >=24.3.0`，以及 `tmux`、`herdr-core`、`rex` 中的任意一个。

**1. 安装插件**

```bash
paseo daemon config set pluginsEnabled true          # 插件默认关闭；插件以你的用户身份运行，没有沙盒
paseo plugin install evilgaoshu/paseo-mux
paseo daemon config set daemon.usage.enabled false   # 建议关闭：Paseo 自带的用量轮询会读取 Agent CLI 的 OAuth 凭证
paseo daemon restart
```

**2. 像平时一样在面板里启动 Agent**（已经有在运行的可跳过）

```bash
tmux new -s work
claude               # 或 agy、pi、codex --no-daemon
```

在 `tmux` 和 Rex 中，有两种 Agent 需要多做一步，Chat 里才会显示回复：Codex 启动时要加 `--no-daemon`（[原因](docs/TROUBLESHOOTING.md#codex-replies-are-hidden-in-this-chat)），Pi 要先安装 [Pi Input Companion](#可选增强)。用 Mux 的 **+ New** 启动 Codex 时会自动加上这个参数。

**3. 打开 Mux：** 在 Paseo 侧边栏点击 **Mux**，再点击 Agent 所在行的 **Chat**。要在手机上使用，先用 `paseo daemon pair` 配对。

> [!WARNING]
> **不要把 Paseo Daemon 暴露到网络上。** 能连上它的人就能向你的终端输入内容，并以你的身份执行命令。请保持默认的 `127.0.0.1`，不要绑定到 `0.0.0.0`，也不要把端口转发到公网。远程使用请通过 `paseo daemon pair`、SSH 隧道或 VPN。

> [!TIP]
> 想让编码 Agent 帮你安装？让它阅读 [docs/INSTALL-FOR-AGENTS.md](docs/INSTALL-FOR-AGENTS.md)。

<details>
<summary><strong>更新、卸载或从 git 安装</strong></summary>

```bash
paseo plugin update paseo-mux     # 更新到最新的审核版本
paseo plugin remove paseo-mux     # 同时清理它安装的 Hook、缓存和 Pi Companion
```

上面的安装命令使用 [Paseo 插件仓库](https://paseo.sh/plugins/evilgaoshu/paseo-mux) 审核过的版本，并锁定到对应的 commit。如果要从 git 安装，请固定到某个发布 tag；不加 `--ref` 时，Paseo 会安装 `main` 分支当前的代码：

```bash
paseo plugin install git:evilgaoshu/paseo-mux:plugin --ref v0.6.6
paseo plugin update paseo-mux --ref v0.6.6     # 将 git 安装切换到另一个 tag
```

</details>

## 界面截图

| 一屏查看所有 Agent 和终端 | 在手机上使用 |
|:---:|:---:|
| ![Paseo 桌面端的 Mux 总览：herdr-core 与 tmux 中的 Agent、Needs you 横幅以及 Chat 和 Terminal 按钮](plugin/assets/showcase-desktop-mux.png) | ![手机上的 Mux 总览和已附着的 Claude Code 对话](plugin/assets/showcase-mobile.png) |
| **和正在运行的 Agent 对话** | **同一个 Agent 的实时终端** |
| ![附着到 Claude Code tmux 面板的 Paseo 对话，包含工具调用和回复](plugin/assets/showcase-desktop-chat.png) | ![附着到同一个 Claude Code tmux 面板的实时终端标签页](plugin/assets/showcase-desktop-terminal.png) |

## 支持范围

四种 Agent 都支持带工具调用的完整历史、从 Paseo **+ New** 启动、发送文件、运行中 Steer 和 Stop。区别如下：

| | Claude Code | Codex | Antigravity | Pi |
|---|:---:|:---:|:---:|:---:|
| 图片与文件 | ✅ | ✅ | ✅ | 以文件路径发送 |
| 审批卡片 | ✅ | ✅ | ✅ | 在终端处理 |
| 提问卡片 | 单选题和多选题 | 在终端处理 | 只读 | 在终端处理 |
| 子 Agent 时间线 | ✅ 本地 | ❌ | ✅ 本地 | ❌ |
| 实时切换模型 | ✅ 本地 | ✅ 本地 | ❌ | 🧩 本地 |
| 实时切换思考强度 | ❌ | ❌ | ❌ | 🧩 本地 |
| 实时切换权限模式 | ✅ 本地 | ✅ 本地 | ❌ | — |
| 套餐配额 | 🪝 | ✅ | 手动刷新 | ❌ |

🪝 需要会话 Hook · 🧩 需要 Pi Input Companion（两者都是[可选增强](#可选增强)） · `omp`、`opencode`、`gemini`、`aider` 作为终端列出，不支持 Chat

| | `tmux` | `herdr-core` | Rex（Experimental） |
|---|:---:|:---:|:---:|
| Chat、审批、Stop、**+ New** | ✅ | ✅ | ✅ |
| 在 Paseo 中打开实时终端 | ✅ | ✅ | ❌ |
| 远程主机 | ❌ | ✅ | ❌ |

Mux 会同时使用检测到的所有后端，从不启动或停止它们。**Experimental** 表示可以使用，但覆盖范围较窄、稳定性较低。

## 选择 Mux 还是 Paseo 内置 Agent？

内置 Agent 运行在 Paseo 里；Mux 则把 Paseo 接到你终端里的 Agent 上。两者可以同时使用。

| 适合用内置 Agent | 适合用 Mux |
|---|---|
| 任务从头到尾都在 Paseo 里完成 | 平时在 `tmux`、`herdr-core` 或 Rex 里工作，想在手机上继续操作同一个 Agent |
| 需要逐字输出、对话回退、可交互子 Agent，或让 Agent 使用 Paseo 自带工具 | 想让 Chat **和**真实终端操作同一个进程 |
| 经常在对话中途切换模型、思考强度或权限模式 | 想接管通过 SSH、脚本或在打开 Paseo 之前启动的 Agent |

<details>
<summary><strong>完整功能对比</strong></summary>

![Paseo 内置 Agent 与 Mux（Chat + Terminal）的工作流对比](docs/images/workflow-comparison.svg)

✅ 支持 · 🟡 部分支持，见说明 · 🪝 需要安装可选的[会话 Hook](#可选增强) · ❌ 不支持

| | 内&#8288;置 | Mux | 说明 |
|---|:---:|:---:|---|
| **Agent 运行在哪里** | | | |
| Chat 与你自己的终端操作同一个进程 | ❌ | ✅ | |
| 附着到正在运行的 Agent | ❌ | ✅ | 内置可以导入已保存的会话，但会另起一个新进程；Mux 可通过 **+ New** → **Session**、Paseo 的 **Import session** 或在重新打开的对话中发送消息，在新面板中恢复已保存的会话 |
| 在 Paseo 中打开 Agent 的实时终端 | ❌ | 🟡 | 支持 `tmux` 和 `herdr-core`；Rex 仅支持 Chat |
| 从 Paseo 启动新 Agent | ✅ | ✅ | Mux 使用 **+ New** |
| **对话** | | | |
| 历史记录、工具调用、diff、计划 | ✅ | ✅ | Mux 读取 Agent 自己的会话记录 |
| 回复逐字输出 | ✅ | ❌ | Mux 在 Agent 写入记录后按条显示 |
| 图片与文件 | ✅ | 🟡 | Mux：仅限本地面板；Pi 收到的是文件路径 |
| 斜杠命令与 Stop | ✅ | ✅ | |
| 运行中 Steer | 🟡 | ✅ | 内置 Antigravity 需等当前回合结束后再发送 |
| 回退对话 | 🟡 | ❌ | 内置：Claude Code、Codex、Pi；使用 Mux 时在终端里回退 |
| 子 Agent 列表 | 🟡 | 🟡 | 内置：Claude Code、Codex、Antigravity；Mux：本地 Claude Code 与 Antigravity（只读） |
| **控制** | | | |
| 启动时选择模型、思考强度和权限模式 | ✅ | ✅ | Pi 没有权限模式 |
| 对话中途切换模型 | ✅ | 🟡 | Mux：本地 Claude Code（对话仍有缓存时需在终端里确认）与 Codex；本地 Pi 需安装 [Companion](#可选增强) |
| 对话中途切换思考强度 | ✅ | 🟡 | Mux：本地 Pi 需安装 Companion |
| 对话中途切换权限模式 | ✅ | 🟡 | Mux：启动时指定了权限模式的本地 Claude Code，以及已发送首条消息的本地 Codex，仅限空闲时；不能切换到 Bypass 或 Full Access |
| 在 Paseo 中批准或拒绝 | ✅ | ✅ | Mux：Claude Code、Codex、Antigravity，通过终端自身的弹窗完成 |
| 审批时不向终端发送按键 | ✅ | 🪝 | Mux：仅 Claude Code |
| 回答 Agent 的提问 | ✅ | 🟡 | Mux：Claude Code 中完整可见的单选题和多选题；Antigravity 显示只读提问卡片（在终端中回答） |
| Paseo 自带工具及由 Paseo 添加的 MCP 服务器 | ✅ | ❌ | 使用 Mux 时，Agent 使用自己的 MCP 配置 |
| **用量与总览** | | | |
| 上下文用量 | ✅ | ✅ | |
| 套餐配额 | ✅ | 🟡 | Mux：Codex 自动显示，Antigravity 手动刷新，Claude Code 🪝。内置轮询会读取 CLI 凭证，建议[关闭](#安装) |
| 一屏查看所有面板、后端和主机 | ❌ | ✅ | 分组、筛选、**Needs you**、**Finished** |

<sub>依据 Paseo 0.23.2 与本仓库当前 `main` 核对。</sub>

</details>

## 可选增强

Claude Code、Codex 和 Antigravity 的对话不依赖这些。Pi 在 `tmux` 和 Rex 中需要 Companion（或会话 Hook）才能显示回复。两者都不会自动安装。

| 可选项 | 适合的情况 | 安装方法 |
|---|---|---|
| **会话 Hook** | 在同一目录运行多个 Agent，或需要 Claude Code 配额和不模拟按键的审批（[Hook 的作用](docs/USAGE.md#session-hooks-optional)） | **Mux → Hooks → Install hooks → Confirm install**，然后重启正在运行的 Agent |
| **Pi Input Companion** | 使用 Pi，并希望在 `tmux` 或 Rex 中看到历史、实时切换模型和思考强度，以及获得精确的草稿保护 | 在 **Mux** 的本地 Pi 行点击 **Enable input**（或 **⋯**）→ **Install**，再到 Pi 中执行 `/reload` |

## 安全设计

Mux 会向运行中的终端输入内容，所以写入前都会先检查：

- **确认进程。** 每次写入前都重新核对当前进程，拒绝把消息输入到普通 Shell。
- **不会悄悄重发。** 只有确定什么都没写入时才报告未发送；结果不明确时会如实提示，并且不重试。
- **不会盲目批准。** 每张卡片只对应一个请求；弹窗有变化、显示不完整或无法识别时，不会批准。

## 已知限制

主要有：回复按条显示，不是逐字输出；Rex 不能在 Paseo 中打开实时终端；附件不能发送到远程面板；部分 Codex 和 Pi 会话在 Mux 识别到会话之前不显示回复。

<details>
<summary><strong>全部限制与处理方法</strong></summary>

| 范围 | 限制 | 处理方法 |
|---|---|---|
| **`herdr-core`** | 只有能和灰色提示区分开时，才会拦截残留的单行草稿；Agent 正在工作或界面不使用颜色时无法拦截。检查之后再输入的内容仍可能和消息混在一起 | 先清空草稿。[详情](docs/USAGE.md#limits) |
| **Rex**（Experimental） | 不能在 Paseo 中打开实时终端；Mux 不会启动 Rex；发送过程中在终端打字，内容可能混在一起 | 在 Rex 应用中使用终端。[详情](docs/TROUBLESHOOTING.md#terminal--open-in-terminal-is-missing) |
| **`tmux`** | 未安装 Hook 时，同一目录下的多个 Agent 可能匹配到错误的会话 | [安装 Hook](#可选增强)。[详情](docs/TROUBLESHOOTING.md#session-hook-missing-or-outdated) |
| **Claude Code** | 显示不完整和自由输入的提问、包含多选题的多问题提问，以及远程面板上的多选和多问题提问，在 Paseo 中只读 | 在终端中回答 |
| **Codex** | Codex 在 `tmux` 或 Rex 中使用共享守护进程、带 `--yolo` / `-a never` 启动，或运行在远程主机上时，在 Mux 识别到会话 ID 之前不会显示回复 | 使用 **+ New** 或 `codex --no-daemon`。[详情](docs/TROUBLESHOOTING.md#codex-replies-are-hidden-in-this-chat) |
| **Antigravity** | 提问界面在 Paseo 中显示为只读提问卡片（无 `Allow once` 或 `Deny`）；只在你要求时刷新配额；Hook 需要 `agy >= 1.5.22`，旧版本可能冻结子 Agent；子 Agent 时间线仅限本地且只读（每父会话最多 32 个、每个 200 条 / 2 MiB），`Esc` 不会取消运行中的子 Agent | 在终端中回答提问；配额用 `/refresh-quota` 或命令中心的 **Refresh Antigravity quota** |
| **Pi** | 在 `tmux` 或 Rex 中未安装 Companion（或会话 Hook）、带 `--no-session` 启动或位于远程面板时：对话中会隐藏历史与回复（消息仍会在 Pi 中运行），且只做基本草稿检查并用 `Esc` 停止 | [安装 Companion](#可选增强)、执行 `/reload` 并从 Mux 重新打开（若带 `--no-session` 启动，请不带该参数重启 Pi）。[详情](docs/TROUBLESHOOTING.md#pi-history-and-replies-are-hidden-in-this-chat) |
| **审批** | 弹窗显示不完整、无法识别或没有单次允许选项时，不提供 Allow；如果屏幕先发生变化，则不发送任何按键 | 在终端中处理，或点击 **Deny**。[详情](docs/TROUBLESHOOTING.md#allow-or-deny-was-refused) |
| **附件** | 仅支持图片、文件和文本，且不能发送到远程面板 | 其他资源以文件路径形式发送 |
| **远程面板**（`herdr-core`） | 对话要求远程主机也运行装有本插件的 Paseo；不能从本机 **+ New** 或重启；首次载入历史约需 5 秒 | 使用 **Map host**。[详情](docs/USAGE.md#remote-hosts-herdr-core) |

</details>

## 文档

- **[使用说明](docs/USAGE.md)**：Mux 界面、对话、远程主机、设置、Hook
- **[故障排查](docs/TROUBLESHOOTING.md)**：各种提示的含义与处理方法
- **[架构](docs/ARCHITECTURE.md)** 与 **[AGENTS.md](AGENTS.md)**：面向贡献者及其编码 Agent
- **[更新日志](CHANGELOG.md)**
- **[反馈问题](https://github.com/evilgaoshu/paseo-mux/issues)**：请附上 `paseo plugin logs paseo-mux` 的输出和 **Settings → Plugins → Mux → Diagnostics → Copy diagnostics** 的内容

参与开发：`cd plugin && npm ci && npm run lint && npm run typecheck && npm test`。冒烟测试和端到端测试见 [AGENTS.md](AGENTS.md#commands)。

## 致谢

本项目最初 fork 自 [frdminc/paseo4herdr](https://github.com/frdminc/paseo4herdr)（其本身 fork 自最早将 Herdr 中 OMP Agent 引入 Paseo 的 [sdananjay/paseo-herdr](https://github.com/sdananjay/paseo-herdr)）。采用 MIT 协议开源，原始版权声明保留于 [LICENSE](LICENSE)。

感谢提交 issue 和 PR 帮助改进本项目的贡献者：[@spellyaohui](https://github.com/spellyaohui)。
