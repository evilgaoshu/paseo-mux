# Mux

在桌面端或手机端使用 Paseo，与运行在 `herdr-core`、**Rex (Experimental)** 和 `tmux` 面板中的 Claude Code、Codex、Antigravity（`agy`）和 Pi 进行对话。每个 Agent 都会继续在各自的终端面板中运行，同时 Paseo 为你提供附着式对话，并在支持终端附着的后端上提供连接到同一进程的实时终端标签页。

**Rex (Experimental)** 功能可用，但覆盖面和稳定性低于 `herdr-core` 和 `tmux`。Rex 是受支持的后端，覆盖核心场景（Agent 发现与状态、Chat、发送消息、审批与 Stop、**+ New** 与关闭、断线恢复）。

## 工作原理

该插件新增了一个 **Mux** 总览界面以及四个 Agent 提供方（**Claude Code (Mux)**、**Codex (Mux)**、**Antigravity (Mux)** 和 **Pi (Mux)**）。在默认的 Auto 后端模式下，插件会同时连接所有检测到的终端后端（`herdr-core`、**Rex (Experimental)** 和 `tmux`），对跨多个后端发现的同一面板自动去重（优先级为 `herdr-core` 高于 Rex 高于 `tmux`），且绝不会启动或停止任何后端守护进程。

对于 Claude Code、Codex、Antigravity 和 Pi，Mux 会持续追踪每个 Agent 的本地会话记录来构建 Paseo 对话时间线，并将提示词、图片、文件、运行中 Steer 和停止指令投递回实时面板。在 `herdr-core` 和 `tmux` 上，你还可以将任意 Agent 面板或普通 Shell 面板作为实时 Paseo 终端打开；关闭终端标签页仅会断开查看端。

## 环境要求与配置

适用于满足以下条件的 macOS 和 Linux 主机：

- Paseo `>= 0.20.0`（Daemon `>= 0.19.0`，App `>= 0.20.0` 以支持输入框胶囊与阅读中未读抑制）并已启用插件功能。
- Daemon 宿主机已安装 Node `^22.13.0 || >=24.3.0`。
- 至少有一个正在运行或可用的终端多路复用器后端（`herdr-core`、`rex` 或 `tmux`）。

设置命令与配置示例请参阅[仓库 README](https://github.com/evilgaoshu/paseo-mux#install)。

### 关闭 Paseo 自带的用量轮询

Paseo Daemon 自带的用量轮询会读取 Agent 的 OAuth 凭证。使用个人订阅时，请在 `$PASEO_HOME/config.json`（默认 `~/.paseo/config.json`）中将 `daemon.usage.enabled` 设为 `false`，然后重启 Paseo Daemon。在关闭之前，Mux 会显示一条提示横幅，并提供可选的 **Disable usage polling**（关闭用量轮询）操作；点击后会先备份现有配置文件，再仅更新该配置项。

### 可选会话 Hook

可选会话 Hook 可提升同目录多 Agent 场景下的面板与会话绑定准确度，启用 Claude Code 生命周期与同步审批 Hook，并添加 Claude `statusLine` 配额辅助脚本（已有自定义命令型 `statusLine` 时会串联在它前面，原命令照常运行，输入输出不变，移除时恢复原样）。Mux 绝不会自动安装或修改 Hook。在 **Mux** 界面点击 **Hooks**，或前往 **Settings → Plugins → Mux → Session hooks**，点击 **Install hooks**，确认所有将创建或修改的完整文件列表后，再点击 **Confirm install**。每个 Agent 所在行还有单独的 **Install**、**Update** 和 **Remove** 按钮，只列出并修改该 Agent 的文件。支持安装 Hook 的目标包括 Claude Code（`>= 1.0.62`）、Codex、Antigravity（`agy >= 1.5.22`）和 Pi。所有 Hook 脚本均为内置打包或本地生成，不会从网络下载任何内容。

### 可选 Pi Input Companion

Pi 面板开箱即用，默认运行在降级后端回退模式（基于可见屏幕的草稿检测与 `Esc` 停止），不具备精确草稿或弹窗防护、原生中止以及实时模型与思考控制。如需上述能力，可将内置的 Pi Input Companion 扩展安装到 `~/.pi/agent/extensions`（或 `$PI_CODING_AGENT_DIR/extensions`）。Mux 绝不会自动安装该扩展：请在 **Settings → Plugins → Mux → Pi input companion** 中点击 **Install**（或在 **Mux** 界面的本地 Pi 行点击 **Enable input** 或 **⋯** 后再点击 **Install**；更新时在同一位置点击 **Update**，或在总览横幅显示时点击 **Update companion**），随后在 Pi 中重新加载或重启。如果不存在 Pi 配置目录，或目标路径解析到 `~/.omp` 目录内，安装将被拒绝；若目标位置已存在非托管文件，除非你在面板详情或设置中显式确认 **Replace**（或在总览横幅点击 **Replace file** 后再确认 **Replace**），否则不会覆盖。

## 核心能力与设置

- **Mux 总览界面**：汇总所有活跃后端与主机上的实时面板，支持按项目、状态、主机、Agent、后端或活跃度分组与排序，提供行内状态筛选（**Needs you**、**Finished**、**Working**、**Idle**、**Terminals**）、搜索、主机与后端过滤、面向阻塞 Agent 的 **Needs you** 提示横幅、跨设备同步的 **Finished** 未读标记，以及用于启动本地 Agent、恢复已保存会话（**Session**）或打开终端的 **+ New**（Paseo 的 **Import session** 也会按目录列出已保存的本地 Mux 会话）。点击任意行可打开 **Chat**，或在 `herdr-core` 和 `tmux` 上打开 **Terminal**。
- **专用提供方**：**Claude Code (Mux)**、**Codex (Mux)** 和 **Antigravity (Mux)** 支持原生时间线、工具调用、图片与文件附件、运行中 Steer、停止（Stop）、斜杠命令、上下文与配额遥测、标注授权范围的审批卡片、输入框选择器旁的只读终端后端标签（窄屏/手机上显示为 **Backend** 行）以及在启动会话时选择权限模式（对于启动时指定了权限模式且处于空闲的本地 **Claude Code (Mux)** 会话，以及已发送首条消息且处于空闲的本地 **Codex (Mux)** 会话，之后也可在 Paseo 中切换，但不能切换到 Bypass 或 Full Access；其他运行中会话的权限模式变更仍在终端内完成）；**Claude Code (Mux)** 和 **Antigravity (Mux)** 还在本地面板上提供关联的只读子 Agent 时间线（支持历史回放、实时流式更新、并行与嵌套子 Agent 及多轮恢复）；**Claude Code (Mux)** 在本地面板的排队消息弹窗中提供 **Send now** 按钮；**Claude Code (Mux)** 和 **Codex (Mux)** 可从会话记录实时显示当前权限模式变化，在本地面板会话记录了 `/goal` 时显示目标状态胶囊（**Goal active**、**Goal paused**、**Goal blocked** 或 **Goal limit reached**）与 **Clear goal**，并支持在本地面板空闲时进行会话级实时切换模型（思考级别仍在终端内调整）。**Pi (Mux)** 可读取 Pi 会话文件，并在加载 Pi Input Companion 后额外提供实时模型与思考控制以及原生中止。
- **其他 CLI Agent**：`omp`、`opencode`、`gemini` 和 `aider` 面板作为普通终端列出，不支持 Chat。
- **设置项**：在 **Settings → Plugins → Mux** 中，可配置 **Backends**（**Backend mode**、**Default launch backend**、自定义 `herdr-core` Socket 路径和 Rex 可执行文件路径）、**Remote host aliases**（远程主机别名）、已启用的 **Agents**、**Timeline**（**Compact tool & thinking activity**）、**Notifications**（**Native notifications**）、**Approvals**（**Hook approval wait (seconds)**）、**Session hooks**、**Pi input companion**，以及 **Diagnostics**（**Health check** / **Run check** 以及脱敏报告 **Bug report info** / **Copy diagnostics**）。

## 审批与安全

由于 Mux 会向实时终端输入内容，它在每次写入前都会重新校验实时前台进程身份，并拒绝向普通 Shell 输入提示词。

- **标注授权范围的终端审批卡片**：阻塞中的终端确认弹窗会以 Paseo 审批卡片的形式呈现，并标明精确的授权范围（单次授权以 **Allow once** 为主按钮；当屏幕弹窗完整可见、未截断且可安全导航时，还会为已识别的会话级与持久级选项提供明确的次级按钮；持久化工作区信任弹窗保持 **Trust folder**，拒绝为 **Deny**）。如果终端弹窗无法识别、被截断、内容不完整，或未提供单次允许或工作区信任选项，卡片将隐藏 Allow 按钮（只要任何可操作选项或命令会被截短，就会抑制全部非单次按钮）。在屏幕按键路径上确认审批时，会在按下回车前通过逐键受保护的方向键导航再次校验实时弹窗、选项列表、精确高亮选项以及实时前台进程身份。
- **提问卡片**：Claude Code 的 `AskUserQuestion` 提问与 Antigravity（`agy`）的提问都会以 Paseo 提问卡片呈现，并对总览摘要与时间线记录进行文本脱敏（绝不会误显示为 **Allow once** / **Deny** 审批卡片）。当 Claude Code 的单问题单选提问完整可见、可安全导航并与本地活跃会话记录唯一匹配时，可直接从 Paseo 通过同样的实时校验、逐键受保护方向键导航与回车确认作答。本地面板的多问题提问可逐题作答，最后由单独的卡片提交或取消；Claude Code 的多选、被截断及自由输入类提问，以及全部 Antigravity 提问卡片均保持严格只读且不发送任何终端按键，请在终端内作答。
- **同步 Hook 审批（Claude Code `>= 2.1.332`）**：安装可选 Hook 后，本地面板默认启用同步 `PermissionRequest` Hook 决策，且仅限 `Bash`、`Edit`、`Write` 和 `NotebookEdit` 工具。Hook 响应本身仅发出单次允许（绝不修改持久权限配置，也不改写工具输入）；当主线程 Hook 卡片匹配到实时可见、未截断且可安全导航的终端弹窗时，已识别的会话级与持久级次级操作会先释放 Hook 再经由经校验的屏幕按键路径完成（子 Agent 及未匹配弹窗的 Hook 卡片保持仅单次允许）。Hook 仅在有人正在查看绑定对话时等待（可通过 **Settings → Plugins → Mux → Approvals → Hook approval wait (seconds)** 配置，默认 30 秒，范围 5 至 120 秒，设为 0 可关闭；子 Agent 上限为 10 秒），并在发生任何错误、超时、连接断开、工具输入过大（超过 8 KiB）或遇到不支持的工具（如 `AskUserQuestion`、`ExitPlanMode` 或 MCP 与技能工具）时失效关闭并回退到终端弹窗。当 Hook 审批正在等待时，点击停止会发送带中断标志的 Hook 拒绝，一旦写入便不再向终端发送任何按键。已完成决策的时间线记录会显示投递通道（**via hook** 或 **via screen**）与确认状态（**Awaiting confirmation**、**Confirmed**、**Unconfirmed** 或 **Not applied**）。

## 数据、权限与本地访问

- **数据流向**：插件自身不发起任何出站网络请求，也不读取凭证文件、API 密钥、OAuth 令牌或系统钥匙串。你发送的提示词、图片和文件会投递给面板中运行的 Agent，由该 Agent 发送到其自身配置的服务提供商，效果与你在终端中直接输入相同。插件在本地保存状态并不代表 Agent 本身的网络流量停留在宿主机内。
- **读取内容**：
  - 从 `herdr-core` 本地 Unix Socket（及其本地 `terminals.json`）、仅连接模式的 `rex` CLI 输出、本地 `tmux`、Linux 上的 `/proc` 以及 macOS 上的 `/bin/ps` 和 `/usr/sbin/lsof` 读取工作区、面板和进程元数据。
  - 读取本地 Agent 会话记录、模型与配置元数据、命令与技能以及锁文件，路径包括 `~/.claude`（或 `$CLAUDE_CONFIG_DIR`）、`~/.codex`（或 `$CODEX_HOME`，包含 Codex rollout 速率限制数据）、`~/.gemini/antigravity-cli`（或 `$AGY_DATA_DIR`，以及用于 Antigravity Hook 的 `~/.gemini/config` 或 `$ANTIGRAVITY_CLI_CONFIG_DIR` 和用于技能的 `~/.gemini/config/skills`）和 `~/.pi/agent`（或 `$PI_CODING_AGENT_DIR` 与 `$PI_CODING_AGENT_SESSION_DIR`），此外还读取项目本地的命令、技能、工作流和 Pi 设置目录（`.claude`、`.agents`、`.agent`、`.pi`）以及用于工作区目录补全建议的文件夹列表。
  - 读取位于 `${XDG_STATE_HOME:-~/.local/state}/paseo-mux` 下的插件自身状态与 Hook 映射文件。
  - 从 `$PASEO_HOME/config.json`（默认 `~/.paseo/config.json`）仅读取 `daemon.usage.enabled` 和 `paseo-mux` 插件配置项。
- **写入与删除内容**：
  - 位于 `${XDG_STATE_HOME:-~/.local/state}/paseo-mux` 下的运行时状态（目录权限 `0700`，文件权限 `0600`）：粘贴的图片附件（24 小时 TTL 后自动清理）、手动刷新的 Antigravity 配额缓存（`agy-quota.json`）、Claude `statusLine` 配额缓存（`claude-quota.json`）、已完成未读状态（`finished-unseen.json`）、面板到会话映射（`{tmux,hc,rex}-sessions/`）、Claude 生命周期 Hook 事件（`{tmux,hc,rex}-events/`，30 分钟 TTL 自动清理，并在权限请求解决后立即删除相关载荷），以及权限为 `0600` 的本地 Unix Hook 决策 Socket（`hook/s`，当主路径超过 100 字节时回退至 `/tmp/pmx-hk-<uid>-<hash8>/s`）。
  - 在你显式点击 **Disable usage polling** 时：将现有合法的 `$PASEO_HOME/config.json` 备份为 `config.json.paseo-mux-backup-<timestamp>`，并原子性地仅将 `daemon.usage.enabled` 设为 `false`（若文件不存在则创建权限为 `0600` 的最小配置文件；若文件内容不是合法 JSON 或不是普通文件，则拒绝操作且不写入）。
  - 仅在用户显式操作后写入：位于 `~/.claude`（包含 `statusLine` 辅助脚本，会串联在自定义命令型 `statusLine` 前面）、`~/.codex`、`~/.gemini/config` 和 `~/.pi/agent/extensions` 下的可选会话 Hook 脚本与 Hook 配置项（需经过列出文件的两步确认），以及位于 `~/.pi/agent/extensions/paseo-mux-pi-input.ts` 的可选 Pi Input Companion（需显式点击安装或更新，替换非托管文件时需两步确认；Pi 运行期间会在 `$XDG_RUNTIME_DIR` 或临时目录下打开一个权限为 `0600` 的本地 Unix Socket）。
  - **移除与卸载**：点击 **Remove hooks** 并 **Confirm remove** 会移除受托管的 Hook 脚本、受托管的 Hook 与 `statusLine` 配置项、Hook 状态目录和 `claude-quota.json`，同时保留自定义 Hook，恢复自定义 `statusLine` 设置，并保留 Pi Input Companion、附件、`agy-quota.json`、`finished-unseen.json` 和 `$PASEO_HOME/config.json`。从 Paseo 卸载该插件时，会自动移除上述受托管 Hook 与配置、经标记校验的 Pi Input Companion 以及 `${XDG_STATE_HOME:-~/.local/state}/paseo-mux` 下的插件状态文件（含回退 Hook Socket 目录），同时保持 `$PASEO_HOME/config.json`、配置备份、自定义 Hook 和非托管文件原封不动。
- **执行的命令**：本地 `tmux` 命令、仅连接模式的 `rex` 命令（`--autostart=false`、`REX_AUTOSTART=0`）、本地 CLI 版本检查（`paseo`、`herdr-core`、`rex`、`tmux` 以及已启用的 Agent CLI）、macOS 上的 `/bin/ps` 和 `/usr/sbin/lsof`、通过 `herdr-core` 本地 Unix Socket 发送的请求，以及你在面板内触发的 Agent 启动或重启命令。当 Paseo 请求 Antigravity 模型目录时会按需运行 `agy models`；仅当你显式执行 `/refresh-quota` 或在命令中心点击 **Refresh Antigravity quota** 时才会运行 `agy -p /usage --output-format json`（绝不在后台自动轮询）。安装可选 Hook 后，Claude Code、Codex 和 Antigravity 会执行已安装的 POSIX `/bin/sh` 和 `python3` Hook 脚本，Pi 则会加载其已安装的 TypeScript Hook 扩展。
- **日志与诊断**：Mux 不单独写入日志文件。单行结构化 `[paseo-mux:<subsystem>]` 条目会输出至 Paseo Daemon 日志（设置 `PASEO_MUX_DEBUG=1` 可开启调试日志），并对提示词、命令、会话记录和敏感信息进行脱敏处理。**Copy diagnostics** 会导出一份基于白名单的脱敏 JSON 摘要，并将主目录路径缩写为 `~`。

## 已知限制

- **会话变更时只读冻结**：当已绑定 Agent 的原生会话在对话打开期间发生切换、分支、重启或离开原面板，或者会话记录过大或不安全时，对应的 Paseo 对话会变为只读状态。请在输入框上方点击 **Open current chat**（本地活跃面板），或从 **Mux** 重新打开当前会话。若重新打开一个 Agent 已退出或原终端已切到另一段对话的本地对话，发送消息时可在新面板中恢复该已保存会话。
- **`herdr-core` 草稿防护**：`herdr-core` 在读取屏幕时会剥离 ANSI 样式，因此 Mux 会额外以只读方式查看一次屏幕，区分单行残留草稿与灰色提示，只有确定是草稿时才拒绝发送。Agent 正在工作时不做这次查看，Agent 界面不使用颜色时无法区分，检查之后再输入的内容仍可能混入（多行草稿与已打开的菜单始终会被拦截）。
- **Rex (Experimental)**：仅支持 Chat，在 Paseo 内不提供交互式终端附着；采用仅连接模式，绝不自动启动。
- **Codex 守护模式**：在 `tmux` 或 Rex 中手动启动且连接到共享后台守护进程的 Codex 会话（或携带跳过审批标志启动的会话）无法上报会话 ID，从而导致 Chat 中隐藏回复；请通过 **+ New** 启动（会自动附加 `--no-daemon`），或手动使用 `codex --no-daemon` 启动。
- **远程面板**：附着到远程 `herdr-core` 面板的交互式对话，要求该远程主机已安装包含 `paseo-mux` 插件的 Paseo，并通过精确主机名或 **Remote host aliases** 完成匹配。对话随后在该主机上运行，附件、提问和审批与那里的本地对话一样可用。无法从本地 Daemon 启动或重启远程面板。**Rex (Experimental)** 仅列出本地面板。
- **未安装 Companion 时的 Pi**：回退到降级后端投递模式，不具备精确草稿与弹窗防护、原生中止以及实时模型与思考控制。在 `tmux` 和 Rex 中若未安装 Companion 或可选会话 Hook，Pi 无法上报会话文件，对话会显示提示并隐藏历史与回复，直到安装 Companion、执行 `/reload`（或重启 Pi）并从 **Mux** 重新打开。带 `--no-session` 启动的 Pi 不会保存任何会话，请不带该参数重启。
- **附件**：仅支持本地面板，涵盖图片（PNG、JPEG、WEBP、GIF，单张上限 10 MiB，每次提示词最多 8 张）、上传文件以及结构化文本附件（单个上限 128 KiB）。
- **子 Agent 时间线**：仅支持本地 **Claude Code (Mux)** 与 **Antigravity (Mux)** 面板；子会话严格只读（零终端写入），且设有每父会话最多 32 个子 Agent、每个子 Agent 最多 200 条时间线项或 2 MiB 的上限。
