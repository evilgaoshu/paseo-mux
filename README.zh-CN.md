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

[核心优势](#核心优势) · [界面实拍](#界面实拍) · [支持的 Agent 与后端](#支持的-agent-与后端) · [Mux 与内置 Agent 对比](#选择-mux-还是-paseo-内置-agent) · [安全机制](#安全设计) · [安装](#安装) · [架构](#架构)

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

默认同时接入三大后端并自动跨后端去重（优先级 `herdr-core > Rex > tmux`）。统一纳管**本地**面板与**远程 `herdr-core` / `Rex` 主机**（支持跨主机附着 Chat），SSH 或脚本拉起的历史会话也能直接接管。

</td>
<td width="33%" valign="top">

### 2. 主流 CLI Agent 全覆盖
**`Claude Code` · `Codex` · `Antigravity (agy)` · `Pi` · `Generic / 其他`**

为 Claude Code、Codex、Antigravity、Pi 提供原生适配器（完整 JSONL 时间线、工具调用、上下文/配额遥测、标注授权范围的终端审批卡、Pi 实时模型与思考控制），并通过 **Generic (Mux)** 发现白名单内的通用终端 Agent（`omp`、`opencode`、`gemini`、`aider`），提供仅附着的屏幕采样会话。

</td>
<td width="33%" valign="top">

### 3. 同时支持 `Chat` 与 `Terminal`
**完整对话界面 + 实时终端双模式**

既不是纯终端镜像，也不止于聊天封装：每个 Agent 面板都能以 **Paseo Chat** 打开（已识别会话时载入历史记录，并在支持的适配器上提供图片/文件、运行中 Steer、Stop 与审批；Generic 为屏幕采样），`herdr-core` 与 `tmux` 面板还支持随时一键切回**实时 Terminal**（含普通 Shell/编辑器面板），桌面端与手机端共同操控同一个进程。*（Rex 块由 Rex GUI 托管，不提供 CLI 终端 attach。）*

</td>
</tr>
</table>

---

## 界面实拍

以下均为 `paseo-mux` 在 Paseo 中的真实运行截图。

### 1. Mux 总览界面 —— 一屏掌控所有 Agent 与 Terminal

从 Paseo 侧边栏、命令中心或任意 Mux 聊天的输入框 **Mux** 胶囊进入总览页。每个 Agent 行都提供 **Chat**（进入或按需自动附着完整对话），`tmux` 与 `herdr-core` 行还提供 **Terminal**（进入实时终端）；普通 `tmux` / `herdr-core` Shell 面板则直接作为 Paseo 终端打开。

![Paseo 桌面端 Mux 总览真实运行截图：包含 Needs you 提示横幅、Status 筛选、Antigravity/Claude Code/Codex 列表以及 Chat 和 Terminal 按钮](docs/images/showcase-desktop-mux.png)

### 2. 完整 Agent Chat —— 原生时间线、工具调用与运行中 Steer

点击任意 Agent 行的 **Chat** 即可将运行在终端面板中的 Agent 作为 Paseo 对话打开：在识别到对应会话后载入原生历史记录与工具调用（Codex/Pi/Generic 边界见[下文](#选择-mux-还是-paseo-内置-agent)），并支持可点击代码行链接、标注授权范围的审批卡片（`[Allow once]` / `[Trust folder]` / `[Deny]`）、图片/文件发送、运行中 **Steer**、**Stop**（`Esc`）与上下文/配额遥测。输入框旁还提供直达底层面板的 **Terminal** 胶囊，并在 Paseo 原生底部选择器中直接显示当前会话的模型与思考强度。

![Paseo 桌面端附着到实时 Claude Code tmux 面板后的真实 Agent Chat 截图，含工具调用、结构化回复及底部 Mux 胶囊](docs/images/showcase-desktop-chat.png)

### 3. 实时 Terminal —— 同一进程，随时切回原生终端

点击行尾的 **Terminal** 按钮、聊天输入框旁的 **Terminal** 胶囊或右侧终端标签页，即可在 Paseo 内直连**同一个正在运行的 `tmux` / `herdr-core` 面板**。关闭终端标签页仅会 detach，不会终止后台面板或 Agent 进程。*（Rex 块没有交互式 CLI attach 命令，如需直接操作终端请在 Rex 应用内打开。）*

![Paseo 桌面端实时 Terminal 标签页附着到同一个 Claude Code tmux 面板的真实截图，展示与 Chat 中完全同步的 Claude Code TUI 输出](docs/images/showcase-desktop-terminal.png)

### 4. 移动端随时响应 —— 手机端总览与对话

在手机上随时查看各面板状态、处理阻塞中的权限审批、继续与桌面或远程主机上的 Agent 对话；未读 **Finished** 状态绿点在桌面端与手机端实时同步。

![Paseo 手机端 Mux 总览页与附着后的 Claude Code Chat 真实双机截图](docs/images/showcase-mobile.png)

---

## Chat 与 Terminal 能力

| 场景 | 在 Paseo 中可直接完成的操作 |
|---|---|
| **完整 Agent Chat** | 一键附着到正在运行的终端 Agent（在识别到会话时加载历史对话；Generic 仅提供屏幕采样），或通过 **+ New** 启动新会话。在支持的适配器上读取原生时间线与工具调用，发送文本/图片/文件、运行中 **Steer** 干预、**Stop**（`Esc` 或 Pi Companion 中止）、标注授权范围的终端审批卡片（`[Allow once]` / `[Trust folder]` / `[Deny]`；无法识别或无单次/信任选项时仅提供 `[Deny]`）、上下文/配额遥测，以及 Pi 模型与思考级别实时切换。 |
| **实时 Terminal** | 随时点击行尾或输入框旁的 **Terminal** 切回 Agent 所在的 `tmux` / `herdr-core` 真实终端，或在 **Terminals** 标签下直接打开普通 Shell、编辑器和构建面板。关闭 Paseo 终端标签只会断开 attach 客户端，后台面板与 Agent 继续运行；Mux 绝不会向普通 Shell 注入按键。*（Rex 块由 GUI 托管，不支持 CLI 终端 attach。）* |
| **多主机与多后端聚合** | 同屏汇总 `herdr-core`、`Rex`、`tmux` 面板，支持按 **Project**（默认，本机与已匹配主机优先）、**Host**、**Agent**、**Backend** 或 **Activity** 分组与排序；顶部单行按 **Status**（`Needs you`、`Finished`、`Working`、`Idle`、`Terminals`）快速筛选，并可通过 **Filter** 弹窗按 **Host**（`local` 与远程 `herdr-core` / `Rex` 主机，支持跨主机附着 Chat）及 **Backend** 精细过滤。 |
| **桌面与手机状态同步** | 卡在确认弹窗的 Agent 会在顶部 **Needs you** 横幅高亮提示，并在侧边栏与工作区行显示状态角标及可选原生通知；你在后台未查看时完成的回复会打上绿色 **Finished** 未读圆点，由 Daemon 持久化并在桌面端与手机端实时同步。 |

---

## 支持的 Agent 与后端

| Provider | 时间线来源 | Chat 输入与停止 | 附加能力 |
|---|---|---|---|
| **Claude Code (Mux)** | 本地 JSONL 会话记录 | 通过面板输入文本、图片、文件及运行中 Steer；`Esc` 停止 | 上下文与配额遥测、`/` 命令、标注授权范围的审批卡片（`Allow once` / `Trust folder` / `Deny`） |
| **Codex (Mux)** | 本地 rollout JSONL | 通过面板输入文本、图片、文件及运行中 Steer；`Esc` 停止 | 上下文与配额遥测、`/` 命令、标注授权范围的审批卡片（`Allow once` / `Trust folder` / `Deny`） |
| **Antigravity (Mux)** | 本地 `agy` 会话记录 | 通过面板输入文本、图片、文件及运行中 Steer；`Esc` 停止 | 手动刷新配额、`/` 命令、标注授权范围的审批卡片（`Allow once` / `Trust folder` / `Deny`） |
| **Pi (Mux)** | Pi 会话文件 | Pi Input Companion UDS；未安装时回退到后端输入（尽力而为的可见屏幕草稿检测 + `Esc` 停止） | 安装 Companion 后支持实时模型/思考深度控制与原生中止 |
| **Generic (Mux)** | 终端可见屏幕采样 | 面板输入；`Esc` 停止 | 仅附着发现白名单通用 CLI（`omp`、`opencode`、`gemini`、`aider`）；不支持启动、重启或审批卡片 |

**支持的后端：** `herdr-core`（基于 Unix Socket 的 JSON-RPC 2.0，支持本地与远程主机，支持 Chat + 实时 Terminal） · **[Rex](https://superlogical.ai/rex)**（仅连接模式 CLI + NDJSON 事件流，支持本地与远程主机，仅支持 Chat，无 CLI 终端 attach） · **tmux**（CLI + 共享 `/proc` 扫描 + 可选精确绑定 Hook，支持 Chat + 实时 Terminal）。

---

## 选择 Mux 还是 Paseo 内置 Agent？

Paseo 本身可以作为子进程托管运行 Claude Code、Codex、Antigravity、Pi 等 Agent（仅限 Chat）。**Mux** 面向终端原生工作流：Agent 继续运行在你自己的终端面板里，而 Paseo 为同一个进程同时提供 **Chat 对话** 与 **实时 Terminal** 两种交互入口。

![Paseo 内置 Agent 与 paseo-mux（Chat + Terminal 双控）工作流对比](docs/images/workflow-comparison.svg)

<details>
<summary><strong>展开逐项功能对比表</strong></summary>

| 对比维度 | Paseo 内置 Agent | 通过 Mux |
|---|---|---|
| **由谁启动** | Paseo Daemon 在新建聊天时拉起 | 你在 `herdr-core`、Rex 或 `tmux` 中启动（或在 Mux 页点 **+ New**） |
| **终端是否同时可用** | 否，仅存在于 Paseo 中 | 是：原生终端、Paseo Chat 与（`herdr-core`/`tmux`）Paseo Terminal 共享同一进程，随时切换 |
| **外部启动的 Agent** | 不可见 | 自动发现并可附着（SSH、脚本、已有 tmux 会话）。识别到会话后即可载入历史记录：Claude Code 与 Antigravity 可稳定载入；Pi 需要 Companion（或 `--session`/Hook）；部分外部启动的 Codex 会话在识别到会话 ID 前无法载入历史（如未加 `--no-daemon` 的后台守护模式，见[排查说明](docs/TROUBLESHOOTING.md#codex-replies-are-hidden-in-this-chat)）；Generic 仅做屏幕采样 |
| **对话时间线** | 由 Agent API 流式输出 | 在识别到会话后读取 Agent 自身本地记录，包含工具调用（Generic 为屏幕采样） |
| **输入与停止** | 通过 Agent API | 经安全校验写入面板；Stop 发送 `Esc`（Pi 优先通过 Companion，否则降级后端回退 + `Esc`） |
| **权限审批** | Paseo 内置权限提示 | 将终端原生确认弹窗转为标注范围的卡片（`[Allow once]` / `[Trust folder]` / `[Deny]`；无法识别或无单次/信任选项时仅提供 `[Deny]`） |
| **模型 / 模式 / 思考** | 在 Paseo Profile 中配置 | 在终端内设置（Pi 支持在 Paseo 内实时调整模型与思考级别） |
| **全局总览** | Paseo Workspaces | **Mux** 总览页：跨后端、跨主机聚合全部面板，含分组排序、状态筛选、搜索与快捷键 |

</details>

如果任务完全在 Paseo 内发起并结束，使用**内置 Agent** 即可；如果你习惯在终端多路复用器中工作，并希望在桌面或手机上随时通过 **Chat** 或 **Terminal** 查看、审批和干预同一个 Agent，请使用 **Mux**。

---

## 安全设计

向运行中的终端发送输入必须有严格防护。`paseo-mux` 在每一步都会校验进程身份、屏幕状态与投递结果：

![四阶段安全流水线：身份校验、发送前守卫、校验后投递、安全审批](docs/images/safety-pipeline.svg)

> [!IMPORTANT]
> **已知后端差异说明：** 在 `tmux` 与 `Rex` 上，发送前会保留 ANSI 颜色属性以区分暗色占位提示与真实草稿，并在两者上均执行「粘贴 → 校验屏幕哈希 → 受保护回车」；而在 `herdr-core` 上，`terminal.read` 会剥离 ANSI 颜色，因此无法区分单行草稿与占位提示（多行草稿、Bash 模式与打开的补全菜单仍会被拦截）。`herdr-core`/`Rex` 下发送过程中若同时在终端打字仍可能交错。附件仅支持图片、文件与文本。

---

## 安装

**前置条件：** [Paseo](https://paseo.sh) `>= 0.20.0`（App 需 `>= 0.20.0` 以启用输入框胶囊与阅读中未读抑制；Daemon 最低 `>= 0.19.0`，并开启 **Settings → Plugins → Enable plugins**）、Daemon 宿主机已安装 Node（`^22.13.0 || >=24.3.0`），以及 `herdr-core`、`rex` 或 `tmux` 中的至少一个。*（插件以当前用户身份非沙盒运行。）*

### 1. 安装插件

```bash
paseo plugin install git:evilgaoshu/paseo-mux:plugin
```

### 2. 关闭 Paseo 自带的用量轮询

Paseo Daemon 自带的用量轮询会读取 Agent 的 OAuth 凭证，请在 `~/.paseo/config.json` 中关闭（关闭前 Mux 界面会持续提示）：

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

- **按面板精确绑定会话记录（推荐用于同目录运行多个 Agent 的场景）：**
  ```bash
  node plugin/scripts/install-tmux-hooks.mjs --optional
  ```
- **使用 Pi？** 运行在 `herdr-core`、`Rex` 和 `tmux` 中的 Pi 面板默认即可通过降级后端回退收发消息（附带尽力而为的可见屏幕草稿检测与 `Esc` 停止）；如需自动发现会话文件、精确草稿/弹窗防护、原生 Companion 中止以及实时模型与思考深度控制，可在侧边栏打开 **Mux**（或进入 **Settings → Plugins → Mux**）手动点击 **Install companion**，插件绝不会自动静默安装。

<details>
<summary><strong>更新与彻底卸载</strong></summary>

```bash
# 更新到最新版本
paseo plugin update paseo-mux

# 卸载插件并自动清理其安装的 Hook、缓存与 Pi Companion
paseo plugin remove paseo-mux
# 或单独执行清理脚本：
node plugin/scripts/uninstall-hooks.mjs
```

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
| **[USAGE.md](docs/USAGE.md)** | Mux 界面详解、Chat 与 Terminal 使用、远程主机（`herdr-core` 与 `Rex`）、只读冻结原因、设置项及 `agent.metadata.mux` 编排契约 |
| **[TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md)** | 常见提示排查、连接故障处理与 Pi Companion 配置 |
| **[ARCHITECTURE.md](docs/ARCHITECTURE.md)** | 贡献者地图、模块边界、回合生命周期与投递错误码 |
| **[AGENTS.md](AGENTS.md)** | 供编码 Agent 阅读的开发命令、硬性约束与安全不变量 |
| **[Issues](https://github.com/evilgaoshu/paseo-mux/issues)** | 反馈问题时请附上 `paseo plugin logs paseo-mux` 日志 |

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
node scripts/record-rex-fixtures.mjs --allow-mutating --diff   # 重新录制并对比 Rex golden fixtures
node scripts/capture-tui-fixtures.mjs --diff                   # 在隔离 tmux 中重新抓取真实 Agent TUI fixtures
```

Linux CI 会运行以上除 fixture 脚本外的全部测试。macOS CI（`ci-macos.yml`，arm64，不是合并门禁）运行单元测试、tmux、Rex、herdr-core 冒烟测试以及 daemon 端到端门禁。

</details>

---

## 致谢

本项目最初 fork 自 [frdminc/paseo4herdr](https://github.com/frdminc/paseo4herdr)（其本身 fork 自最早将 Herdr 中 OMP Agent 引入 Paseo 的 [sdananjay/paseo-herdr](https://github.com/sdananjay/paseo-herdr)）。采用 MIT 协议开源，原始版权声明保留于 [LICENSE](LICENSE)。
