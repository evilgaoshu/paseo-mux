<div align="center">

<img src="plugin/assets/icon.png" alt="paseo-mux icon" width="84" height="84" />

# paseo-mux

**在桌面端和手机端，同时通过完整 Chat 对话与实时 Terminal 控制你的终端多路复用器 Agent。**

一款 [Paseo](https://paseo.sh) 插件（界面名称 **Mux**），让运行在 **herdr-core**、**[Rex](https://superlogical.ai/rex)** 或 **tmux** 面板中的 Claude Code、Codex、Antigravity（`agy`）、[Pi](https://github.com/earendil-works/pi)、通用终端 Agent 以及普通终端无缝接入 Paseo。

[English](README.md) · **简体中文**

[![Backends](https://img.shields.io/badge/Backends-tmux%20%C2%B7%20herdr--core%20%C2%B7%20Rex-20744A?style=flat-square)](#支持的-agent-与后端)
[![Agents](https://img.shields.io/badge/Agents-Claude%20Code%20%C2%B7%20Codex%20%C2%B7%20agy%20%C2%B7%20Pi%20%C2%B7%20More-4CC38A?style=flat-square)](#支持的-agent-与后端)
[![Modes](https://img.shields.io/badge/Modes-Chat%20%2B%20Terminal-2F664B?style=flat-square)](#核心优势)
[![Paseo](https://img.shields.io/badge/Paseo-%E2%89%A5%200.20.0-3B4A44?style=flat-square)](https://paseo.sh)
[![CI](https://img.shields.io/github/actions/workflow/status/evilgaoshu/paseo-mux/ci.yml?branch=main&label=CI&style=flat-square)](https://github.com/evilgaoshu/paseo-mux/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-MIT-3B4A44?style=flat-square)](LICENSE)

[核心优势](#核心优势) · [界面实拍](#界面实拍) · [支持的 Agent 与后端](#支持的-agent-与后端) · [Mux 与内置 Agent 对比](#选择-mux-还是-paseo-内置-agent) · [安全机制](#安全设计) · [已知限制](#已知限制) · [安装](#安装) · [架构](#架构)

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
**`Claude Code` · `Codex` · `Antigravity (agy)` · `Pi` · `Generic / 其他`**

为 Claude Code、Codex、Antigravity 与 Pi 提供原生适配器，支持完整 JSONL 时间线、工具调用、代码 diff、上下文/配额遥测、标注授权范围的终端审批卡、Codex 本地会话级实时切换模型以及 Pi 实时模型/思考控制；同时通过 **Generic (Mux · Experimental)** 发现其他白名单 CLI Agent（`omp`、`opencode`、`gemini`、`aider`）。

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

![Paseo 桌面端 Mux 总览真实运行截图：包含 Needs you 提示横幅、Status 筛选、Antigravity/Claude Code/Codex 列表以及 Chat 和 Terminal 按钮](plugin/assets/showcase-desktop-mux.png)

### 2. 完整 Agent Chat —— 原生时间线、工具调用与运行中 Steer

点击任意 Agent 行的 **Chat** 即可将运行在终端面板中的 Agent 作为 Paseo 对话打开，提供原生对话历史与工具调用、可点击代码行链接、标注授权范围的审批卡片（`[Allow once]` / `[Trust folder]` / `[Deny]`）、图片/文件发送、运行中 **Steer**、**Stop**（`Esc`）与上下文/配额遥测（各适配器边界见[已知限制](#已知限制)）。输入框旁还提供直达底层面板的 **Terminal** 胶囊，并在 Paseo 原生底部选择器中直接显示当前会话的模型、思考强度以及（Claude Code、Codex 与 Antigravity 的）权限模式。

![Paseo 桌面端附着到实时 Claude Code tmux 面板后的真实 Agent Chat 截图，含工具调用、结构化回复及底部 Mux 胶囊](plugin/assets/showcase-desktop-chat.png)

### 3. 实时 Terminal —— 同一进程，随时切回原生终端

点击行尾的 **Terminal** 按钮、聊天输入框旁的 **Terminal** 胶囊或右侧终端标签页，即可在 Paseo 内直连**同一个正在运行的 `tmux` / `herdr-core` 面板**。关闭终端标签页仅会 detach，不会终止后台面板或 Agent 进程。

![Paseo 桌面端实时 Terminal 标签页附着到同一个 Claude Code tmux 面板的真实截图，展示与 Chat 中完全同步的 Claude Code TUI 输出](plugin/assets/showcase-desktop-terminal.png)

### 4. 移动端随时响应 —— 手机端总览与对话

在手机上随时查看各面板状态、处理阻塞中的权限审批、继续与桌面或远程主机上的 Agent 对话；未读 **Finished** 状态绿点在桌面端与手机端实时同步。

![Paseo 手机端 Mux 总览页与附着后的 Claude Code Chat 真实双机截图](plugin/assets/showcase-mobile.png)

---

## Chat 与 Terminal 能力

| 场景 | 在 Paseo 中可直接完成的操作 |
|---|---|
| **完整 Agent Chat** | 一键附着到正在运行的终端 Agent 并载入历史对话，或通过 **+ New** 启动新会话。支持读取原生时间线与工具调用、发送文本/图片/文件、运行中 **Steer** 干预、**Stop**（`Esc` 或 Pi Companion 中止）、标注授权范围的终端审批卡片（`[Allow once]` / `[Trust folder]` / `[Deny]`）、上下文/配额遥测、本地 Codex 实时切换模型，以及 Pi 模型与思考级别实时切换。 |
| **实时 Terminal** | 随时点击行尾或输入框旁的 **Terminal** 切回 Agent 所在的 `tmux` / `herdr-core` 真实终端，或在 **Terminals** 标签下直接打开普通 Shell、编辑器和构建面板。关闭 Paseo 终端标签只会断开 attach 客户端，后台面板与 Agent 继续运行；Mux 绝不会向普通 Shell 注入按键。 |
| **多主机与多后端聚合** | 同屏汇总 `herdr-core`、`Rex`（**Experimental**）、`tmux` 面板，支持按 **Project**（桌面端默认，本机与已匹配主机优先）、**Status**（移动端/紧凑视图默认）、**Host**、**Agent**、**Backend** 或 **Activity** 分组与排序；顶部单行按 **Status**（`Needs you`、`Finished`、`Working`、`Idle`、`Terminals`）快速筛选，并可通过 **Filter** 弹窗按 **Host**（`local` 与远程 `herdr-core` / `Rex` 主机，支持跨主机附着 Chat）及 **Backend** 精细过滤。 |
| **桌面与手机状态同步** | 卡在确认弹窗的 Agent 会在顶部 **Needs you** 横幅高亮提示，并在侧边栏与工作区行显示状态角标及可选原生通知；你在后台未查看时完成的回复会打上绿色 **Finished** 未读圆点，由 Daemon 持久化并在桌面端与手机端实时同步。 |

---

## 支持的 Agent 与后端

| Provider | 时间线来源 | Chat 输入与停止 | 附加能力 |
|---|---|---|---|
| **Claude Code (Mux)** | 本地 JSONL 会话记录 | 通过面板输入文本、图片、文件及运行中 Steer；`Esc` 停止（同步 Hook 审批等待期间改为 Hook 中断） | 上下文与配额遥测、`/` 命令、只读子 Agent 时间线（实时与历史回放，支持嵌套）、标注授权范围的审批卡片（`Allow once` / `Trust folder` / `Deny`），`>= 2.1.332` 安装可选 Hook 后支持同步 Hook 审批 |
| **Codex (Mux)** | 本地 rollout JSONL | 通过面板输入文本、图片、文件及运行中 Steer；`Esc` 停止 | 本地会话级实时切换模型、上下文与配额遥测、`/` 命令、标注授权范围的审批卡片（`Allow once` / `Trust folder` / `Deny`） |
| **Antigravity (Mux)** | 本地 `agy` 会话记录 | 通过面板输入文本、图片、文件及运行中 Steer；`Esc` 停止 | 只读子 Agent 时间线（实时与历史回放，支持嵌套）、手动刷新配额、`/` 命令、标注授权范围的审批卡片（`Allow once` / `Trust folder` / `Deny`） |
| **Pi (Mux)** | Pi 会话文件 | Pi Input Companion UDS（或后端回退 + `Esc` 停止） | 安装 Companion 后支持实时模型/思考深度控制与原生中止 |
| **Generic (Mux · Experimental)** | 终端可见屏幕采样 | 面板输入；`Esc` 停止 | 仅附着发现白名单通用 CLI（`omp`、`opencode`、`gemini`、`aider`） |

**支持的后端：** `herdr-core`（基于 Unix Socket 的 JSON-RPC 2.0，支持本地与远程主机，Chat + 实时 Terminal） · **[Rex](https://superlogical.ai/rex)**（**Experimental** —— 仅连接模式 CLI（轮询），仅限本地，Chat） · **tmux**（CLI + 共享 `/proc` 扫描 + 可选精确绑定 Hook，Chat + 实时 Terminal）。

> **Experimental**（**Rex** 与 **Generic**）表示功能可用，但覆盖面和稳定性低于 `tmux` / `herdr-core` 与 Claude Code / Codex / Antigravity（`agy`） / Pi，接口或行为可能变化。**Rex** 是受支持的后端，覆盖核心场景（Agent 发现与状态、Chat、发送消息、审批与 Stop、`+ New` 与关闭、断线恢复），这些场景中的 bug 会修复。**Generic** 仅尽力支持，且已功能冻结（仅修复安全问题）。详见[已知限制](#已知限制)。

---

## 选择 Mux 还是 Paseo 内置 Agent？

Paseo 本身可以作为子进程托管运行 Claude Code、Codex、Antigravity、Pi 等 Agent（仅限 Chat）。**Mux** 面向终端原生工作流：Agent 继续运行在你自己的终端面板里，而 Paseo 为同一个进程同时提供 **Chat 对话** 与 **实时 Terminal** 两种交互入口。

![Paseo 内置 Agent 与 paseo-mux（Chat + Terminal 双控）工作流对比](docs/images/workflow-comparison.svg)

<details>
<summary><strong>展开逐项功能对比表</strong></summary>

| 对比维度 | Paseo 内置 Agent | 通过 Mux |
|---|---|---|
| **由谁启动** | Paseo Daemon 在新建聊天时拉起 | 你在 `herdr-core`、Rex 或 `tmux` 中启动（或在 Mux 页点 **+ New**） |
| **终端是否同时可用** | 否，仅存在于 Paseo 中 | 是：原生终端、Paseo Chat 与 Paseo Terminal（`herdr-core` / `tmux`）共享同一进程，随时切换 |
| **外部启动的 Agent** | 不可见 | 自动发现并可附着（SSH、脚本、已有复用器会话），识别到会话后载入历史记录（Codex、Pi 与 Generic 边界见[已知限制](#已知限制)） |
| **对话时间线** | 由 Agent API 流式输出 | 读取 Agent 自身本地会话记录，包含工具调用 |
| **输入与停止** | 通过 Agent API | 经安全校验投递至面板；Stop 发送 `Esc`（Pi 安装 Companion 后经其收发与中止） |
| **权限审批** | Paseo 内置权限提示 | 将终端原生确认弹窗转为标注授权范围的卡片（`[Allow once]` / `[Trust folder]` / `[Deny]`） |
| **模型 / 模式 / 思考** | 在 Paseo Profile 中配置 | 在终端内设置（本地 Codex 支持在 Paseo 内实时切换模型；Pi 安装 Companion 后支持实时调整模型与思考级别） |
| **全局总览** | Paseo Workspaces | **Mux** 总览页：跨后端、跨主机聚合全部面板，含分组排序、状态筛选、搜索与快捷键 |

</details>

如果任务完全在 Paseo 内发起并结束，使用**内置 Agent** 即可；如果你习惯在终端多路复用器中工作，并希望在桌面或手机上随时通过 **Chat** 或 **Terminal** 查看、审批和干预同一个 Agent，请使用 **Mux**。

---

## 安全设计

向运行中的终端发送输入必须有严格防护。`paseo-mux` 在每一步都会校验进程身份、屏幕状态与投递结果：

![四阶段安全流水线：身份校验、发送前守卫、校验后投递、安全审批](docs/images/safety-pipeline.svg)

各后端投递差异、草稿拦截边界与审批卡片回退规则见[已知限制](#已知限制)。

---

## 已知限制

| 后端 / 适配器 | 限制说明 | 原因 | 应对方式 / 详情 |
|---|---|---|---|
| **`herdr-core`** | 发送前无法拦截单行终端草稿（多行草稿、Bash 模式与打开的补全菜单仍会被拦截）；提示词通过单步后端调用发送，不会在粘贴与回车之间重校验屏幕哈希，发送过程中同时在终端打字可能交错。 | `herdr-core` 的 `terminal.read` 会剥离 ANSI 颜色属性，无法区分单行草稿与暗色占位提示；投递走 `herdr-core` 单步接口，而非 `tmux` 与 `Rex` 的两步粘贴 + 哈希校验流程。 | 发送前先在终端清理单行草稿，并避免发送中同时打字。见[消息被 Paseo 拒绝](docs/TROUBLESHOOTING.md#messages-from-paseo-are-refused)与[限制说明](docs/USAGE.md#limits)。 |
| **`Rex`**（**Experimental**） | 仅支持 Chat，Paseo 内不提供 **Terminal** / **Open in terminal** 附着；仅连接模式（绝不自动启动）。虽通过 ANSI 颜色拦截残留草稿并在回车前校验粘贴文本的屏幕哈希，但发送过程中在终端打字仍可能交错。 | Rex 块由 GUI 托管，不提供交互式 CLI attach 命令；Mux 始终使用 `--autostart=false` 探测且无法在发送期间锁定并发键盘输入。 | 直接操作终端请使用 Rex 应用，并确保 Rex 服务已运行。见[缺少 Terminal / Open in terminal](docs/TROUBLESHOOTING.md#terminal--open-in-terminal-is-missing)与[无法连接终端后端](docs/TROUBLESHOOTING.md#no-terminal-backend-is-reachable)。 |
| **`tmux`** | 未安装可选会话 Hook 时，同目录多 Agent 只能按进程与目录匹配；未加 `--no-daemon` 的守护模式 Codex 在 `tmux` 中无法上报会话 ID。 | 缺少会话 Hook 时同目录多实例存在歧义；`tmux` 不会设置 `OSC7577_TOKEN` 或捕获守护模式 Codex 的 OSC 7577 序列。 | 可在 **Mux → Hooks** 或 **Settings → Plugins → Mux → Session hooks**（**Install hooks**）安装以启用精确绑定；通过 **+ New** 或 `codex --no-daemon` 启动 Codex。见[会话 Hook 缺失或过期](docs/TROUBLESHOOTING.md#session-hook-missing-or-outdated)与[Codex 回复未显示](docs/TROUBLESHOOTING.md#codex-replies-are-hidden-in-this-chat)。 |
| **`Claude Code`** | 载入历史记录需先识别会话（未装 Hook 时同目录多 Agent 可能有歧义）；模型、模式与思考级别需在终端内设置；多问题、多选、被截断及自由输入（`Type something else`）类型的 `AskUserQuestion` 提问在 Paseo 中保持只读。 | Mux 读取本地 JSONL 记录而不接管其 TUI 选项控制；仅当单问题单选的 `AskUserQuestion` 弹窗完整可见、可安全导航且与本地会话记录唯一匹配时，才允许从 Paseo 通过逐键受保护的方向键与回车作答。 | 可通过 **Mux → Hooks** 或 **Settings → Plugins → Mux → Session hooks**（**Install hooks**）安装可选会话 Hook，解决同目录多 Agent 绑定并注册按版本门控的 Claude Code 生命周期 Hook。在 Claude Code `>= 2.1.332` 上，安装 Hook 后同步 `PermissionRequest` 审批（`Bash`、`Edit`、`Write`、`NotebookEdit`）**默认开启**，仅在有人正在查看绑定聊天时等待（子 Agent 上限 10 秒），可在 **Settings → Plugins → Mux → Approvals → Hook approval wait (seconds)** 调整或设为 `0` 关闭；实验性的 **Hook-first status detection (Experimental)**（`preferHookStatus`，默认关闭）位于 **Settings → Plugins → Mux → Experimental**。在终端内切换模型/模式或回答多问题与自由输入提问。见[可选会话 Hook](docs/USAGE.md#session-hooks-optional)。 |
| **`Codex`** | 部分外部启动的会话在识别到会话 ID 前缺少历史记录且隐藏回复（典型场景：在 `tmux` 或 `Rex` 中未加 `--no-daemon` 的守护模式、带 `--yolo` / `-a never` 等跳过审批标志，或远程 `herdr-core`）。思考强度与权限模式需在终端内设置（本地面板空闲时支持在 Paseo 内会话级实时切换模型，不修改 `config.toml`）。 | 开启 `daemon_auto_start` 后，共享后台守护进程持有 rollout JSONL 与文件锁而非前台 TUI 进程；Mux 绝不按目录或时间戳猜测会话文件。 | 通过 **+ New** 启动（自动附带 `--no-daemon`）、手动使用 `codex --no-daemon` / `codex resume <id>`，或在本地 `herdr-core` 中运行标准 `codex`。见[Codex 回复未显示](docs/TROUBLESHOOTING.md#codex-replies-are-hidden-in-this-chat)。 |
| **`Antigravity (agy)`** | 不会在后台自动轮询配额；模型与模式需在终端内设置；可选会话 Hook 需要 `agy >= 1.5.22`；子 Agent 时间线为只读、仅限本地且设有上限（每父会话 32 个、每个子 Agent 200 条 / 2 MiB），且 `Esc` 仅中断父会话而不会取消运行中的子 Agent。 | `paseo-mux` 自身不发起后台厂商 API 请求（仅在用户显式触发时调用 CLI 刷新 `agy` 配额），更旧版本的 `agy` 在安装 Hook 后可能冻结子 Agent，且 `agy` 的子 Agent 独立于父会话 `Esc` 运行。 | 通过 `/refresh-quota`、命令中心或 `Mod+Shift+U` 手动刷新配额；在 `agy >= 1.5.22` 上安装可选 Hook（`~/.gemini/config/hooks.json` 使用平铺 `SessionStart`/`PreInvocation` 处理器数组及快速退出预过滤）。见[Providers](docs/USAGE.md#providers)、[可选会话 Hook](docs/USAGE.md#session-hooks-optional)与[快捷键](docs/USAGE.md#keyboard-shortcuts)。 |
| **`Pi`** | 未安装可选 Pi Input Companion（或远程面板）时，Pi 运行在降级后端回退模式：不自动发现会话文件（除非带 `--session` 或安装了会话 Hook），仅提供尽力而为的可见屏幕草稿检测与 `Esc` 停止，且无精确草稿/弹窗防护、原生中止或实时模型/思考控制。审批弹窗保留在终端内处理。 | 自动会话发现、精确草稿/弹窗守卫、原生中止与实时模型/思考切换依赖本地 Pi Companion Unix Socket，插件绝不会静默安装。 | 在 **Mux** 中点击 **Install companion**（或在 **Settings → Plugins → Mux → Pi input companion** 中点击 **Install**），随后在 Pi 内执行 `/reload` 或重启。见[Agent 只读或降级](docs/TROUBLESHOOTING.md#agent-is-read-only)与[Pi Input Companion](docs/TROUBLESHOOTING.md#pi-input-companion)。 |
| **`Generic (Mux · Experimental)`** | 仅做可见屏幕采样（无原生时间线与历史记录）；仅附着发现白名单 CLI（`omp`、`opencode`、`gemini`、`aider`）；不支持 `+ New` 启动、重启、图片/文件、运行中 Steer 或审批卡片。 | 通用 CLI 无专用日志解析器与 TUI 协议适配器，Mux 仅在打开时及每回合结束时至多采样一次屏幕。 | 需要持续输出、审批或交互控制时请打开该面板的 **Terminal**。见[Generic (Experimental) 屏幕采样](docs/USAGE.md#generic-experimental-screen-samples)。 |
| **权限审批（全部）** | 终端弹窗无法识别、顶部被截断、卡片预览被截短或没有单次允许/信任目录选项时，卡片回退为仅提供 **`[Deny]`**（隐藏 Allow）。已识别的会话级与持久级选项仅在完整弹窗、警告提示和全部可操作选项文本都未经截断地放入卡片时才作为次级按钮提供（否则自动抑制）。发送按键前若屏幕、弹窗或进程发生变化，Allow 会被拒绝且零按键发送。在 Claude Code 同步 Hook 路径中，Hook 协议本身仍仅发出单次允许（`behavior: "allow"`）；当主线程 Hook 卡片匹配到实时可见、未截断的终端弹窗时，也可提供已识别的会话级/持久级次级按钮，点击后先释放 Hook 再经由受保护屏幕按键路径完成，子 Agent 或未匹配弹窗的 Hook 卡片则保持仅单次允许；不支持的工具（含 `AskUserQuestion`、`ExitPlanMode`、MCP/技能工具）、超大输入（> 8 KiB）、超时、断连或无人正在查看聊天时均会平滑回退到终端弹窗。 | 安全不变量：Mux 保持 **`Allow once`** 为主按钮（工作区信任弹窗保持 **`Trust folder`**），在回车前通过实时进程身份（`processInstanceId`）、屏幕哈希与逐键受保护方向键导航校验精确的 `(index, label, scope)` 高亮项，并在发出首个按键后严格锁存为 `uncertain`；已决策记录会标注选项范围、投递通道（`via hook` / `via screen`）与确认状态（`Awaiting confirmation` / `Confirmed` / `Unconfirmed` / `Not applied`）。 | 请直接在终端内查看并操作，或点击 **Deny**。见[Allow 或 Deny 被拒绝](docs/TROUBLESHOOTING.md#allow-or-deny-was-refused)。 |
| **附件类型（全部）** | 仅支持图片、文件与文本（图片/文件支持 Claude Code、Codex 与 Antigravity），不支持其他附件类型。 | 消息经由终端 TUI 投递，终端仅接受文本、粘贴图片或文件路径。 | 其他资源请以本地文件路径形式传入。见[限制说明](docs/USAGE.md#limits)。 |
| **远程面板（`herdr-core`）** | 跨主机附着 Chat 要求远程主机已运行安装 `paseo-mux` 的 Paseo Daemon，并通过显式别名或精确区分大小写的主机标签匹配。无法从本地 Daemon 重启或启动（`+ New`）远程面板（经 `herdr-core` 实时校验后支持关闭远程面板；Rex (Experimental) 仅列出本地面板），且首次跨主机附着的历史记录约需 5 秒显示。 | 本地 Daemon 不猜测远程主机，也不执行远程重启或启动；首次跨主机附着时 Paseo 多主机客户端无法直接调用 `mux.chat.ready`，远端 Daemon 会在 5 秒回退延迟后回放历史。 | 使用 **Map host** / **Remote host aliases** 映射主机，并在对应主机的 Paseo 中重启或启动远程面板（`herdr-core` 的 **Open in terminal** 无需远程 Daemon）。见[远程主机 Chat 无法附着](docs/TROUBLESHOOTING.md#remote-host-chats-cant-attach)与[远程主机说明](docs/USAGE.md#remote-hosts-herdr-core)。 |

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
paseo plugin install git:evilgaoshu/paseo-mux:plugin --ref v0.5.0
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

- **按面板精确绑定会话记录与 Claude Code 生命周期 Hook（推荐用于同目录运行多个 Agent 的场景）：**
  可在 Mux 界面的 **Hooks** 按钮或 **Settings → Plugins → Mux → Session hooks** 中点击 **Install hooks** → **Confirm install**（卸载点击 **Remove hooks** → **Confirm remove**）——覆盖 Claude Code（`>= 1.0.62`）、Codex、Antigravity（`agy >= 1.5.22`）与 Pi。写入或删除前会列出所有将创建、更新、修改或删除的文件并要求显式确认，插件绝不会自动修改 Hook。在 Claude Code `>= 2.1.332` 上，这会同时注册同步 `PermissionRequest` 审批 Hook（**默认开启**，`hookApprovalWaitSeconds = 30`，仅在有人正在查看绑定聊天时等待，子 Agent 上限 10 秒；可在 **Settings → Plugins → Mux → Approvals → Hook approval wait (seconds)** 调整或设为 `0` 关闭，异常或超时时失效关闭并回退到终端弹窗）。实验性的 **Hook-first status detection (Experimental)**（`preferHookStatus`，默认关闭）可在检查 **Settings → Plugins → Mux → Diagnostics → Run check** 中的 **Hook status comparison** 后于 **Settings → Plugins → Mux → Experimental** 中开启。详见[可选会话 Hook](docs/USAGE.md#session-hooks-optional)。
- **使用 Pi？** Pi 默认即可通过后端回退收发消息；如需自动发现会话文件、精确草稿/弹窗防护、原生中止与实时模型/思考控制，可在 **Mux** 中点击 **Install companion**（或在 **Settings → Plugins → Mux → Pi input companion** 中点击 **Install**；插件绝不会自动静默安装）。

<details>
<summary><strong>更新与彻底卸载</strong></summary>

```bash
# 检查并应用可用更新（从插件仓库安装的会更新到最新审核版本）
paseo plugin update paseo-mux
# 将 git 安装切换到另一个发布 tag（从插件仓库安装的不支持 --ref）
paseo plugin update paseo-mux --ref v0.5.0

# 卸载插件并自动清理其安装的 Hook、缓存与 Pi Companion
paseo plugin remove paseo-mux
```

如果只想移除可选会话 Hook 同时保留插件，请在 Paseo 中打开 **Mux → Hooks** 或 **Settings → Plugins → Mux → Session hooks** 并点击 **Remove hooks**。

</details>

---

## 架构

![paseo-mux 分层架构图：Paseo 客户端、服务端核心、Composite PaneBackend 与各后端](docs/images/architecture-diagram.svg)

- **中立核心（`plugin/server/`）** — 与具体 Agent 解耦的绑定校验、`TurnTracker`、幂等消息投递、TUI 审批解析与单飞（single-flight）快照缓存。
- **Agent 适配器（`plugin/server/harness/`）** — 独立封装 `claude`、`codex`、`agy`、`pi` 与 `generic`。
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
cd plugin && npm install --legacy-peer-deps && npm run typecheck && npm test
```

> 修改 `plugin/harness-extension/pi.ts` 后，请运行 `npm run sync:companion-source`。

<details>
<summary><strong>真实后端冒烟测试与 Golden Fixture 维护</strong></summary>

在 `plugin/` 目录下执行：

```bash
npm run test:tmux-smoke                                # 真实 tmux 集成冒烟测试
npm run test:herdr-core-smoke                          # 真实 herdr-core 冒烟测试（无 PATH 时自动跳过）
npm run test:rex-smoke                                 # 在独立的 `rex server run` 上跑真实 Rex 冒烟测试（无 PATH 时自动跳过）
npm run test:e2e:daemon                                # 隔离 paseo daemon + 真实 tmux 端到端门禁（无 paseo/tmux 时自动跳过）
node ../scripts/record-rex-fixtures.mjs --allow-mutating --diff   # 重新录制并对比 Rex golden fixtures
node ../scripts/capture-tui-fixtures.mjs --diff                   # 在隔离 tmux 中重新抓取真实 Agent TUI fixtures
```

Linux CI 会运行以上除 fixture 脚本外的全部测试。macOS CI（`ci-macos.yml`，arm64，不是合并门禁）运行单元测试、tmux、Rex、herdr-core 冒烟测试以及 daemon 端到端门禁。

</details>

---

## 致谢

本项目最初 fork 自 [frdminc/paseo4herdr](https://github.com/frdminc/paseo4herdr)（其本身 fork 自最早将 Herdr 中 OMP Agent 引入 Paseo 的 [sdananjay/paseo-herdr](https://github.com/sdananjay/paseo-herdr)）。采用 MIT 协议开源，原始版权声明保留于 [LICENSE](LICENSE)。
