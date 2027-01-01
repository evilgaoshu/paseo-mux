<div align="center">

<img src="plugin/assets/icon.png" alt="paseo-mux icon" width="84" height="84" />

# paseo-mux

**在桌面端和手机端，同时通过完整 Chat 对话与实时 Terminal 控制你的终端多路复用器 Agent。**

一款 [Paseo](https://paseo.sh) 插件（界面名称 **Mux**），让运行在 **herdr-core**、**[Rex](https://superlogical.ai/rex)** 或 **tmux** 面板中的 Claude Code、Codex、Antigravity（`agy`）、[Pi](https://github.com/earendil-works/pi) 以及普通终端无缝接入 Paseo。

[English](README.md) · **简体中文**

[![Backends](https://img.shields.io/badge/Backends-tmux%20%C2%B7%20herdr--core%20%C2%B7%20Rex-20744A?style=flat-square)](#支持的-agent-与后端)
[![Agents](https://img.shields.io/badge/Agents-Claude%20Code%20%C2%B7%20Codex%20%C2%B7%20agy%20%C2%B7%20Pi-4CC38A?style=flat-square)](#支持的-agent-与后端)
[![Modes](https://img.shields.io/badge/Modes-Chat%20%2B%20Terminal-2F664B?style=flat-square)](#核心优势)
[![Paseo](https://img.shields.io/badge/Paseo-%E2%89%A5%200.20.0-3B4A44?style=flat-square)](https://paseo.sh)
[![CI](https://img.shields.io/github/actions/workflow/status/evilgaoshu/paseo-mux/ci.yml?branch=main&label=CI&style=flat-square)](https://github.com/evilgaoshu/paseo-mux/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-MIT-3B4A44?style=flat-square)](LICENSE)

[核心优势](#核心优势) · [界面实拍](#界面实拍) · [支持的 Agent 与后端](#支持的-agent-与后端) · [Mux 与内置 Agent 对比](#选择-mux-还是-paseo-内置-agent) · [Hook](#需要-hook-的功能) · [安全机制](#安全设计) · [已知限制](#已知限制) · [安装](#安装) · [架构](#架构)

</div>

<br />

![paseo-mux 概念横幅：终端多路复用器面板通过 Mux 桥接到 Paseo 桌面端与手机端的 Chat 与 Terminal](docs/images/hero-banner.svg)

> [!NOTE]
> **纯本地运行 · 零后台厂商 API 请求。** `paseo-mux` 默认同时汇聚所有可用后端（`Backend mode: Auto`），从不自动启停任何后端，也不会主动发起外部网络请求。

---

## 核心优势

<table>
<tr>
<td width="33%" valign="top">

### 1. 三大终端后端一网打尽
**`tmux` · `herdr-core` · `Rex`**

默认同时接入三大后端并自动跨后端去重（优先级 `herdr-core > Rex > tmux`）。统一纳管**本地**面板与**远程 `herdr-core` 主机**（支持跨主机附着 Chat），SSH 或脚本拉起的历史会话也能直接接管。

</td>
<td width="33%" valign="top">

### 2. 主流 CLI Agent 全覆盖
**`Claude Code` · `Codex` · `Antigravity (agy)` · `Pi`**

为 Claude Code、Codex、Antigravity 与 Pi 提供原生适配器，支持完整 JSONL 时间线、工具调用、代码 diff、上下文/配额遥测、标注授权范围的终端审批卡、Claude Code 与 Codex 本地会话级实时切换模型以及 Pi 实时模型/思考控制。其他 CLI Agent（`omp`、`opencode`、`gemini`、`aider`）作为普通终端列出。

</td>
<td width="33%" valign="top">

### 3. 同时支持 `Chat` 与 `Terminal`
**完整对话界面 + 实时终端双模式**

既不是纯终端镜像，也不止于聊天封装：既可以将 Agent 面板作为完整的 **Paseo Chat** 打开（历史记录、图片/文件、运行中 Steer、Stop 与权限审批），也能随时切回**实时 Terminal**（含普通 Shell、编辑器与构建面板），桌面端与手机端共同操控同一个进程。各后端与适配器的能力边界见[已知限制](#已知限制)。

</td>
</tr>
</table>

---

## 界面实拍

以下均为 `paseo-mux` 在 Paseo 中的真实运行截图。

### 1. Mux 总览界面 —— 一屏掌控所有 Agent 与 Terminal

从 Paseo 侧边栏、命令中心或任意 Mux 聊天的输入框 **Mux** 胶囊进入总览页。每个 Agent 行都提供 **Chat**（进入或按需自动附着完整对话），支持终端附着的后端还提供 **Terminal**（进入实时终端）；普通 Shell 面板则直接作为 Paseo 终端打开。

![Paseo 桌面端 Mux 总览真实运行截图：包含 herdr-core 与 tmux 后端、Needs you 提示横幅、状态筛选、Claude Code/Codex/Antigravity/Pi、普通 Shell 以及 Chat 和 Terminal 按钮](plugin/assets/showcase-desktop-mux.png)

### 2. 完整 Agent Chat —— 原生时间线、工具调用与运行中 Steer

点击任意 Agent 行的 **Chat** 即可将运行在终端面板中的 Agent 作为 Paseo 对话打开，提供原生对话历史与工具调用、可点击代码行链接、标注授权范围的审批卡片（`[Allow once]` / `[Trust folder]` / `[Deny]`）、图片/文件发送、运行中 **Steer**、**Stop**（`Esc`）与上下文/配额遥测（各适配器边界见[已知限制](#已知限制)）。输入框旁还提供直达底层面板的 **Terminal** 胶囊（Claude Code 有后台任务运行时显示为 `Terminal · 2 shells` 或 `Terminal · 4 background tasks`；该数量也出现在行的 Details 中，只读，取自终端底部栏），在本地 Claude Code 或 Codex 会话记录了 `/goal` 时显示目标状态胶囊（**Goal active**、**Goal paused**、**Goal blocked** 或 **Goal limit reached**，可查看目标条件与最近一次检查，并可 **Clear goal**），在选择器旁显示面板所属的终端后端，并在 Paseo 原生底部选择器中直接显示当前会话的模型、思考强度以及（Claude Code、Codex 与 Antigravity 的）权限模式。

![Paseo 桌面端附着到实时 Claude Code tmux 面板后的真实 Agent Chat 截图：含展开的文件读取工具调用、结构化回复、Mux 与 Terminal 胶囊及底部后端与选择器栏](plugin/assets/showcase-desktop-chat.png)

### 3. 实时 Terminal —— 同一进程，随时切回原生终端

点击行尾的 **Terminal** 按钮、聊天输入框旁的 **Terminal** 胶囊或右侧终端标签页，即可在 Paseo 内直连**同一个正在运行的 `tmux` / `herdr-core` 面板**。关闭终端标签页仅会 detach，不会终止后台面板或 Agent 进程。

![Paseo 桌面端实时 Terminal 标签页附着到同一个 Claude Code tmux 面板的真实截图：在实时 xterm 终端中展示完全一致的提问、文件读取与回复](plugin/assets/showcase-desktop-terminal.png)

### 4. 移动端随时响应 —— 手机端总览与对话

在手机上随时查看各面板状态、处理阻塞中的权限审批、继续与桌面或远程主机上的 Agent 对话；未读 **Finished** 状态绿点在桌面端与手机端实时同步。

![Paseo 手机端真实双机并排截图：左侧为包含四个 Agent 与普通 Shell 的精简 Mux 总览页，右侧为附着后的 Claude Code Chat 对话页](plugin/assets/showcase-mobile.png)

---

## 支持的 Agent 与后端

### Agent

| | Claude Code | Codex | Antigravity | Pi |
|---|:---:|:---:|:---:|:---:|
| 完整会话记录与工具调用 | ✅ | ✅ | ✅ | ✅ |
| 从 Paseo **+ New** 启动 | ✅ | ✅ | ✅ | ✅ |
| 图片与文件 | ✅ | ✅ | ✅ | 以文件路径发送 |
| 运行中 Steer | ✅ | ✅ | ✅ | ✅ |
| Stop | ✅ | ✅ | ✅ | ✅ |
| 审批卡片 | ✅ | ✅ | ✅ | 在终端处理 |
| 提问卡片 | 单选题 | 在终端处理 | 只读 | 在终端处理 |
| 子 Agent 时间线 | ✅ 本地 | ❌ | ✅ 本地 | ❌ |
| 实时切换模型 | ✅ 本地 | ✅ 本地 | ❌ | 🧩 本地 |
| 实时切换思考强度 | ❌ | ❌ | ❌ | 🧩 本地 |
| 实时切换权限模式 | ✅ 本地 | ✅ 本地 | ❌ | — |
| 套餐配额 | 🪝 | ✅ | 手动刷新 | ❌ |

🪝 需要[会话 Hook](#需要-hook-的功能) · 🧩 需要 [Pi Input Companion](#pi-input-companion) · 其他 CLI Agent（`omp`、`opencode`、`gemini`、`aider`）作为普通终端列出，不支持 Chat

### 后端

| | `tmux` | `herdr-core` | [Rex](https://superlogical.ai/rex)（Experimental） |
|---|:---:|:---:|:---:|
| Chat、审批、Stop、**+ New** | ✅ | ✅ | ✅ |
| 在 Paseo 中打开实时终端 | ✅ | ✅ | ❌ |
| 远程主机 | ❌ | ✅ | ❌ |
| 发送前拦截终端里残留的单行草稿 | ✅ | ✅ [（有限制）](#已知限制) | ✅ |

> **Experimental** 表示可以使用，但覆盖范围较窄、稳定性较低。**Rex** 的核心场景受支持，相关 bug 会修复。

---

## 选择 Mux 还是 Paseo 内置 Agent？

Paseo 本身就能运行 Claude Code、Codex、Antigravity 和 Pi，进程由 Paseo 启动和管理。**Mux** 则把 Paseo 接到你终端面板里正在运行的 Agent 上。

![Paseo 内置 Agent 与 paseo-mux（Chat + Terminal 双控）工作流对比](docs/images/workflow-comparison.svg)

| 适合用内置 Agent | 适合用 Mux |
|---|---|
| 任务从头到尾都在 Paseo 里完成 | 平时在 `tmux`、`herdr-core` 或 Rex 里工作，想在手机上继续操作同一个 Agent |
| 需要逐字输出、对话回退、可交互子 Agent，或让 Agent 使用 Paseo 自带工具 | 想让 Chat **和**真实终端操作同一个进程 |
| 经常在对话中途切换模型、思考强度或权限模式 | 想接管通过 SSH、脚本或在打开 Paseo 之前启动的 Agent |

两者可以同时使用。

### 功能对比

✅ 支持 · 🟡 部分支持，见说明 · 🪝 需要安装可选的[会话 Hook](#需要-hook-的功能) · ❌ 不支持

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
| 对话中途切换模型 | ✅ | 🟡 | Mux：本地 Claude Code（对话仍有缓存时需在终端里确认）与 Codex；本地 Pi 需安装 [Companion](#pi-input-companion) |
| 对话中途切换思考强度 | ✅ | 🟡 | Mux：本地 Pi 需安装 Companion |
| 对话中途切换权限模式 | ✅ | 🟡 | Mux：启动时指定了权限模式的本地 Claude Code，以及已发送首条消息的本地 Codex，仅限空闲时；不能切换到 Bypass 或 Full Access |
| 在 Paseo 中批准或拒绝 | ✅ | ✅ | Mux：Claude Code、Codex、Antigravity，通过终端自身的弹窗完成 |
| 审批时不向终端发送按键 | ✅ | 🪝 | Mux：仅 Claude Code |
| 回答 Agent 的提问 | ✅ | 🟡 | Mux：Claude Code 中完整可见的单选题；Antigravity 显示只读提问卡片（在终端中回答） |
| Paseo 自带工具及由 Paseo 添加的 MCP 服务器 | ✅ | ❌ | 使用 Mux 时，Agent 使用自己的 MCP 配置 |
| **用量与总览** | | | |
| 上下文用量 | ✅ | ✅ | |
| 套餐配额 | ✅ | 🟡 | Mux：Codex 自动显示，Antigravity 手动刷新，Claude Code 🪝。内置轮询会读取 CLI 凭证，建议[关闭](#2-关闭-paseo-自带的用量轮询) |
| 一屏查看所有面板、后端和主机 | ❌ | ✅ | 分组、筛选、**Needs you**、**Finished** |

<sub>依据 Paseo 0.23.2 与本仓库当前 `main` 核对。</sub>

---

## 需要 Hook 的功能

**核心功能都不需要 Hook。** 发现 Agent、对话、发送消息、Stop、审批卡片、**+ New** 和实时终端，安装插件后即可使用。Hook 让会话匹配更准确，并为 Claude Code 增加几项功能：

| 安装 Hook 后 | 适用 Agent | 未安装时 |
|---|---|---|
| 同一目录运行多个 Agent 时，每个面板也能对应到准确的会话记录 | Claude Code `>= 1.0.62`、Codex、Antigravity `>= 1.5.22`、Pi | 按进程和目录匹配，可能有歧义 |
| 显示 5 小时与每周配额 | Claude Code（Pro、Max 或 Ultra 订阅） | 不显示 |
| 审批卡片显示完整的 `Bash` 命令 | Claude Code `>= 2.1.75` | 只显示终端屏幕上可见的部分 |
| 审批结果直接发给 Claude，不模拟按键 | Claude Code `>= 2.1.332`，限 `Bash`、`Edit`、`Write`、`NotebookEdit` | 在终端弹窗中发送经过校验的按键 |
| 显示 Hook 审批是否生效（**Confirmed** / **Unconfirmed** / **Not applied**） | Claude Code `>= 2.1.332` | 不显示 |

**安装方法：** 依次点击 **Mux → Hooks → Install hooks → Confirm install**，然后重启正在运行的 Agent。Mux 会先列出所有要改动的文件，保留你自己的 Hook 和 `statusLine`，也不会自动修改 Hook。点击 **Remove hooks** 即可移除。也可以在某个 Agent 所在行单独安装、更新或移除它的 Hook。详见[可选会话 Hook](docs/USAGE.md#session-hooks-optional)。

### Pi Input Companion

Pi 使用的是单独的扩展，不是 Hook。不安装也能对话；安装后还可以实时切换模型和思考强度、原生中止、自动发现会话，并获得精确的草稿与弹窗保护。在 **Mux** 的本地 Pi 行点击 **Enable input**（或 **⋯**）再点击 **Install**，或在 **Settings → Plugins → Mux → Pi input companion** 点击 **Install**，再到 Pi 中执行 `/reload` 即可。

---

## 安全设计

向运行中的终端发送输入必须有严格防护。`paseo-mux` 在每一步都会校验进程身份、屏幕状态与投递结果：

![四阶段安全流水线：身份校验、发送前守卫、校验后投递、安全审批](docs/images/safety-pipeline.svg)

各后端投递差异、草稿拦截边界与审批卡片回退规则见[已知限制](#已知限制)。

---

## 已知限制

| 范围 | 限制 | 处理方法 |
|---|---|---|
| **`herdr-core`** | 只有能和灰色提示区分开时，才会拦截残留的单行草稿；Agent 正在工作或界面不使用颜色时无法拦截。检查之后再输入的内容仍可能和消息混在一起 | 先清空草稿。[详情](docs/USAGE.md#limits) |
| **Rex**（Experimental） | 不能在 Paseo 中打开实时终端；Mux 不会启动 Rex；发送过程中在终端打字，内容可能混在一起 | 在 Rex 应用中使用终端。[详情](docs/TROUBLESHOOTING.md#terminal--open-in-terminal-is-missing) |
| **`tmux`** | 未安装 Hook 时，同一目录下的多个 Agent 可能匹配到错误的会话 | [安装 Hook](#需要-hook-的功能)。[详情](docs/TROUBLESHOOTING.md#session-hook-missing-or-outdated) |
| **Claude Code** | 多选、显示不完整和自由输入的提问，以及远程面板上的多问题提问，在 Paseo 中只读 | 在终端中回答 |
| **Codex** | Codex 在 `tmux` 或 Rex 中使用共享守护进程、带 `--yolo` / `-a never` 启动，或运行在远程主机上时，在 Mux 识别到会话 ID 之前不会显示回复 | 使用 **+ New** 或 `codex --no-daemon`。[详情](docs/TROUBLESHOOTING.md#codex-replies-are-hidden-in-this-chat) |
| **Antigravity** | 提问界面在 Paseo 中显示为只读提问卡片（无 `Allow once` 或 `Deny`）；只在你要求时刷新配额；Hook 需要 `agy >= 1.5.22`，旧版本可能冻结子 Agent；子 Agent 时间线仅限本地且只读（每父会话最多 32 个、每个 200 条 / 2 MiB），`Esc` 不会取消运行中的子 Agent | 在终端中回答提问；配额用 `/refresh-quota` 或命令中心的 **Refresh Antigravity quota** |
| **Pi** | 在 `tmux` 或 Rex 中未安装 Companion（或会话 Hook）、带 `--no-session` 启动或位于远程面板时：对话中会隐藏历史与回复（消息仍会在 Pi 中运行），且只做基本草稿检查并用 `Esc` 停止 | [安装 Companion](#pi-input-companion)、执行 `/reload` 并从 Mux 重新打开（若带 `--no-session` 启动，请不带该参数重启 Pi）。[详情](docs/TROUBLESHOOTING.md#pi-history-and-replies-are-hidden-in-this-chat) |
| **审批** | 弹窗显示不完整、无法识别或没有单次允许选项时，不提供 Allow；如果屏幕先发生变化，则不发送任何按键 | 在终端中处理，或点击 **Deny**。[详情](docs/TROUBLESHOOTING.md#allow-or-deny-was-refused) |
| **附件** | 仅支持图片、文件和文本，且不能发送到远程面板 | 其他资源以文件路径形式发送 |
| **远程面板**（`herdr-core`） | 对话要求远程主机也运行装有本插件的 Paseo；不能从本机 **+ New** 或重启；首次载入历史约需 5 秒 | 使用 **Map host**。[详情](docs/USAGE.md#remote-hosts-herdr-core) |

---

## 安装

**前置条件**（*插件以当前用户身份非沙盒运行*）：
- [Paseo](https://paseo.sh) `>= 0.20.0`（App 需 `>= 0.20.0` 以启用输入框胶囊与阅读中未读抑制；Daemon 最低 `>= 0.19.0`），并开启 **Settings → Plugins → Enable plugins**（或运行 `paseo daemon config set pluginsEnabled true` 后执行 `paseo daemon restart`）
- Daemon 宿主机已安装 Node `^22.13.0 || >=24.3.0`
- 已安装 `herdr-core`、`rex` 或 `tmux` 中的至少一个

> [!WARNING]
> **不要把 Paseo Daemon 暴露到网络上。** Mux 会向你的终端输入内容并代你回答审批，因此任何能连上你 Paseo Daemon 的人都能以你的身份执行命令。请保持 Daemon 默认的 `127.0.0.1` 监听地址，不要绑定到 `0.0.0.0` 或公网 IP，也不要把端口转发到公网。需要从手机或其他电脑使用时，请用 `paseo daemon pair` 配对，或通过你自己掌控的私有网络（如 SSH 隧道、VPN）连接。

> [!TIP]
> **想让编码 Agent 帮你安装？** 让它阅读 [docs/INSTALL-FOR-AGENTS.md](docs/INSTALL-FOR-AGENTS.md)。里面有逐步的命令和检查项，并列出了哪些改动必须先征得你的同意。

### 1. 安装插件

```bash
paseo plugin install evilgaoshu/paseo-mux
```

这会安装 [Paseo 插件仓库](https://paseo.sh/plugins/evilgaoshu/paseo-mux) 审核过的版本，并锁定到对应的 commit。也可以从 git 安装，这时用 `--ref` 固定到某个发布 tag；不加时 Paseo 会安装 `main` 分支当前的代码：

```bash
paseo plugin install git:evilgaoshu/paseo-mux:plugin --ref v0.6.5
```

### 2. 关闭 Paseo 自带的用量轮询

> [!IMPORTANT]
> Paseo Daemon 自带的用量轮询会读取 Agent CLI 的 OAuth 凭证，请关闭它。关闭之前，Mux 界面会一直显示提示，并提供 **Disable usage polling** 按钮：点击后先备份 `config.json`，再只修改这一项配置。

```bash
paseo daemon config set daemon.usage.enabled false
paseo daemon restart
```

也可以直接在 `~/.paseo/config.json` 中设置，然后重启 Daemon：

```json
{
  "daemon": {
    "usage": {
      "enabled": false
    }
  }
}
```

### 3. 可选配置

| 可选项 | 适合的情况 | 安装方法 |
|---|---|---|
| **会话 Hook** | 在同一目录运行多个 Agent，或需要 Claude Code 配额和直接审批（[完整列表](#需要-hook-的功能)） | **Mux → Hooks → Install hooks → Confirm install**，然后重启正在运行的 Agent |
| **Pi Input Companion** | 使用 Pi（[作用](#pi-input-companion)） | 在 **Mux** 的本地 Pi 行点击 **Enable input**（或 **⋯**）→ **Install**，或在 **Settings → Plugins → Mux → Pi input companion** 点击 **Install**，再到 Pi 中执行 `/reload` |

两者都不会自动安装。直接审批最多等待 30 秒，并且只在有人查看该对话时等待；可在 **Settings → Plugins → Mux → Approvals → Hook approval wait (seconds)** 中调整，设为 `0` 则关闭。

<details>
<summary><strong>更新与彻底卸载</strong></summary>

```bash
# 检查并应用可用更新（从插件仓库安装的会更新到最新审核版本）
paseo plugin update paseo-mux
# 将 git 安装切换到另一个发布 tag（从插件仓库安装的不支持 --ref）
paseo plugin update paseo-mux --ref v0.6.5

# 卸载插件并自动清理其安装的 Hook、缓存与 Pi Companion
paseo plugin remove paseo-mux
```

如果只想移除可选会话 Hook 同时保留插件，请在 Paseo 中打开 **Mux → Hooks** 或 **Settings → Plugins → Mux → Session hooks** 并点击 **Remove hooks**。

</details>

---

## 架构

![paseo-mux 分层架构图：Paseo 客户端、服务端核心、Composite PaneBackend 与各后端](docs/images/architecture-diagram.svg)

- **中立核心（`plugin/server/`）** — 与具体 Agent 解耦的绑定校验、`TurnTracker`、幂等消息投递、TUI 审批解析与单飞（single-flight）快照缓存。
- **Agent 适配器（`plugin/server/harness/`）** — 独立封装 `claude`、`codex`、`agy` 与 `pi`。
- **复合后端（`plugin/server/backend/`）** — 统一驱动 `herdr-core`、`Rex`、`tmux`，按前缀（`hc:`、`rex:`、`tmux:`）路由并确定性去重。

---

## 文档

| 文档 | 内容说明 |
|---|---|
| **[USAGE.md](docs/USAGE.md)** | Mux 界面详解、Chat 与 Terminal 使用、远程 `herdr-core` 主机、只读冻结原因、设置项及 `agent.metadata.mux` 编排契约 |
| **[TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md)** | 常见提示排查、连接故障处理与 Pi Companion 配置 |
| **[INSTALL-FOR-AGENTS.md](docs/INSTALL-FOR-AGENTS.md)** | 给编码 Agent 看的逐步安装说明，含安全规则与检查项 |
| **[ARCHITECTURE.md](docs/ARCHITECTURE.md)** | 贡献者地图、模块边界、回合生命周期与投递错误码 |
| **[AGENTS.md](AGENTS.md)** | 供编码 Agent 阅读的开发命令、硬性约束与安全不变量 |
| **[Issues](https://github.com/evilgaoshu/paseo-mux/issues)** | 反馈问题时请附上 `paseo plugin logs paseo-mux` 日志（可在 Daemon 环境变量设置 `PASEO_MUX_DEBUG=1` 开启调试日志）以及 **Settings → Plugins → Mux → Diagnostics → Copy diagnostics** 脱敏报告 |

---

## 开发与测试

```bash
cd plugin && npm ci && npm run lint && npm run typecheck && npm test
```

> 修改 `plugin/harness-extension/pi.ts` 后，请运行 `npm run sync:companion-source`。

<details>
<summary><strong>真实后端冒烟测试与 Golden Fixture 维护</strong></summary>

在 `plugin/` 目录下执行：

```bash
npm run test:tmux-smoke                                # 真实 tmux 集成冒烟测试
npm run test:herdr-core-smoke                          # 真实 herdr-core 冒烟测试（无 PATH 时自动跳过）
npm run test:rex-smoke                                 # 在独立的 `rex server run` 上跑真实 Rex 冒烟测试（无 PATH 时自动跳过）
npm run test:e2e:daemon                                # 隔离 paseo daemon + 真实 tmux / herdr-core / Rex 端到端门禁
npm run test:e2e:frontend                              # 隔离 paseo daemon + Playwright Chromium 桌面/移动端端到端门禁
npm run test:e2e:fake-model                            # 真实 Claude Code 对接本地假模型（零 token）
npm run test:e2e:real-cli                              # 真实 CLI 启动与控制面金丝雀 + TUI fixture 对比（零 token）
node ../scripts/record-rex-fixtures.mjs --allow-mutating --diff   # 重新录制并对比 Rex golden fixtures
node ../scripts/capture-tui-fixtures.mjs --diff                   # 在隔离 tmux 中重新抓取真实 Agent TUI fixtures
```

Linux CI 会运行以上除 fixture 脚本外的全部测试。macOS CI（`ci-macos.yml`，arm64，不是合并门禁）运行单元测试、tmux、Rex、herdr-core 冒烟测试以及 daemon 端到端门禁。

</details>

---

## 致谢

本项目最初 fork 自 [frdminc/paseo4herdr](https://github.com/frdminc/paseo4herdr)（其本身 fork 自最早将 Herdr 中 OMP Agent 引入 Paseo 的 [sdananjay/paseo-herdr](https://github.com/sdananjay/paseo-herdr)）。采用 MIT 协议开源，原始版权声明保留于 [LICENSE](LICENSE)。

感谢提交 issue 和 PR 帮助改进本项目的贡献者：[@spellyaohui](https://github.com/spellyaohui)。
