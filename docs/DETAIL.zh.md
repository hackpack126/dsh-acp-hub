# ACP Hub（委派与多引擎中枢）

在 DeepSeek Harness 内无缝接入 **Google Antigravity**、**DSH-ACP**、**MiniMax Code**、**OpenCode**、**Codex**、**Claude Code**、**CodeBuddy**、**Qoder**、**ZCode**、**Gemini CLI** 或任意自定义 ACP 智能体。

## 核心能力

- **与 DSH 原生界面深度融合**
  - **原生侧栏图标与状态徽章**：在 DSH 左侧会话列表中直接显示 ACP 引擎图标与实时状态（待审批 / 运行中 / 已完成 / 已出错 / 热连接）。
  - **主会话一键移交（ContextBridge）**：通过对话顶栏「移交 ACP」按钮、`/acp-handoff` 斜杠命令或 `handoff_to_acp` 工具，将当前 DSH 主会话的 6 槽上下文（近期对话、计划、任务状态、关键文件、工具结果）无缝移交给独立 ACP 会话继续推进。
  - **原生右侧栏 ACP 控制台**：在 ACP 会话中集中查看引擎状态、Antigravity 账号 5h/周额度（通过官方 `agy --print=/usage` 零 token 查询）、历史快照与文件 Diff；在 DSH 主会话中作为所有委派/移交 ACP 子任务的总控台，支持就地审批与一键跳转。
  - **每轮尾部快照变动卡**：每轮 ACP 执行完毕自动在回复底部展示本轮文件变更与快捷回滚入口，点击文件名直接联动 DSH 原生预览。
  - **SSE 实时推送与归档自动休眠**：通过 `/api/acp-hub.events` 流式同步状态与待审批请求；归档 ACP 会话时自动释放热连接子进程。

- **会话内流畅交互**
  - 支持同引擎热切换模型/思考档位，以及跨引擎自动交接上下文；
  - 运行中不锁输入框，支持提前打字并按 `Enter` 排队，本轮结束后自动续发；
  - 隐藏 Git Ref 快照（`refs/dsh-acp-hub/checkpoints/*`）不移动 HEAD、不污染分支，老轮次回滚支持「回滚并重建上下文（推荐）」与「仅回滚文件」二次确认。

## 常用命令与工具

- `/<agent> <任务>`：直接委派任务给指定 ACP 智能体
- `/acp-handoff [agentId] [补充说明]`：将当前 DSH 主会话上下文移交到独立 ACP 会话
- `/acp-stop <childId | all>`：停止正在运行的 ACP 子任务
- 内置工具：`delegate_acp`、`list_acp_agents`、`handoff_to_acp`、`acp_set_model`、`acp_hibernate`、`acp_checkpoints`、`acp_delete_session`
