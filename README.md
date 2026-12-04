# dsh-acp-hub

Observable ACP (Agent Client Protocol) delegation hub for **DeepSeek Harness** (`dsh` >= `0.2.2-rc.1`).

将 DeepSeek Harness 中的任务异步委派给本地任意外部 ACP 智能体（MiniMax Code、OpenCode、CodeBuddy、Codex、Claude Code、Qoder、Gemini CLI、ZCode 或自定义 CLI），实时流式镜像到原生 DSH 子会话，支持多轮按需续接、逐轮用量核算、会话级 MCP 联动注入与原生 MCP / Skills 真源透视。

---

## Features / 核心功能

- **Asynchronous ACP Delegation & Native Child Sessions**
  - Registers `delegate_acp`, `list_acp_agents`, per-agent direct tools & `/<agent>` slash commands, plus `/acp-stop` for cancellation.
  - Streams live reasoning, text, plans, and coalesced parallel/straggler tool calls into DSH `session-acp-*` logs that pass DSH `0.2.2+` format validation and cold restore cleanly.
  - Supports configurable per-agent session continuation (`allowResume`) with human follow-up inside the subagent pane or strict clean-slate isolation.
- **Per-Step Usage & Status Dock**
  - Projects `sessionStats`, `tokenUsage`, `contextPressure`, `contextBreakdown`, `subagent`, and `subagentTiming` for full activity/token/context-ring display inside ACP child panes.
  - Supports SQLite step-level attribution for MiniMax (`~/.minimax/v2/sqlite/runtime-state.sqlite`) and ZCode (`~/.zcode/cli/db/db.sqlite`), as well as standard ACP `usage_update` reporting.
- **Live Model, Reasoning Effort & Permission Mode Sync**
  - Probes each ACP agent's live `session/new` models, per-model reasoning efforts, and native permission modes, with a two-column provider/model cascading selector.
  - Collapses low-frequency command-line (`command` + `args` via POSIX shell tokenization), fixed `cwd`, and environment variables into a compact drawer while keeping daily toggles at the top.
- **Dynamic Session MCP Linkage & True-Source Inspector**
  - Merges active DSH host MCPs (from runtime Cordis `loader` and `cordis.patch.yml`) with each client's local MCP config (supports ZCode, MiniMax, CodeBuddy, OpenCode, Codex TOML, Claude Code, and Qoder), redacting credentials from UI APIs.
  - Automatically locks (`checked` + `disabled`) MCP servers already enabled in the target client and skips duplicate injection at `session/new` / `session/resume`, while letting you inject disabled or DSH-only MCPs per delegation session.
  - Inspects native MCP servers and local Skills side-by-side with read-only true-source jump actions (`open`, Finder reveal). Automatically detects optional local tools (`Magpie.app` and `Skills Hub` on `127.0.0.1:7799`) when installed on macOS.

---

## Turn settlement & fan-in / 结算与扇入

- **长报告落盘**：收尾文本超过 `spillThreshold`（默认 6000 字）时写入
  `$DSH_HOME/sessions/<group>/<childId>/acp-turns/turn-<N>-closing.md`，通知里只保留预览、路径和 `[truncated]` 标记。落盘在子会话自己的目录里，删除会话时随目录回收，也不会污染工作区的 Git checkpoint。
- **短回复兜底**：本轮跑过工具却只用一句话收尾时，自动附上一段 6 槽 ContextBridge 摘要（简单直答不会触发）。
- **本轮 diff 无竞态**：结算通知会等待本轮 checkpoint 最多 `checkpointWaitMs`（默认 1500ms）；超时则标注 `checkpointPending`，绝不把上一轮的旧 diff 当成本轮结果发出去。
- **并发写提醒**：同一工作区同时有多个子会话在跑时，通知里标注 diff 可能混入兄弟任务的改动。
- **`batchId` 扇入**：共享 `batchId` 的子任务在全部到达或窗口到期时，只唤醒主会话一次，以单条聚合通知给出各子任务的状态、diff 与结论。

```yaml
- id: acp-hub
  name: 'dsh-acp-hub'
  config:
    settlement:
      mode: enhanced        # legacy 复刻 v0.6.2 行为
      spillThreshold: 6000
      previewChars: 2000
      shortReplyChars: 240
      checkpointWaitMs: 1500
```

新增按需深拉工具 **`acp_inspect`**：一个 `childId` 即可取回运行态、待审批数量、该轮 diff、ContextBridge 摘要与落盘的完整报告，`sections` 可选 `status` / `diff` / `bridge` / `output`。

`delegate_acp` 新增可选参数：`contextMode: 'compact'`（把主会话的计划/任务状态/关键文件作为摘要注入子会话）、`batchId` 与 `batchWindowMs`。

## Supported ACP Agents / 支持的客户端预设

| Agent ID | Name | Default Command Line | Notes |
|---|---|---|---|
| `minimax` | MiniMax Code | `mcode acp` | Official ACP subcommand |
| `opencode` | OpenCode | `opencode acp` | Official ACP subcommand |
| `codebuddy` | CodeBuddy | `codebuddy --acp` | Official ACP flag |
| `codex` | Codex | `codex-acp` | Official ACP bridge |
| `claude` | Claude Code | `claude-agent-acp` | Official ACP bridge |
| `qoder` | Qoder | `qodercli --acp` | Official ACP flag |
| `gemini` | Gemini CLI | `gemini --acp` | Official ACP flag |
| `zcode` | ZCode | `zcode-acp` | Requires a local ACP adapter binary (`zcode-acp`) on `PATH` or `~/agentrelay/zcode-acp` |

You can also add any custom ACP-compatible command line directly from the **ACP Hub** settings panel.

---

## Installation / 安装

Install from GitHub using DeepSeek Harness CLI (`dsh`):

```sh
dsh plugin add github:hackpack126/dsh-acp-hub
```

Or add the repository URL in **DSH Settings → Plugins**. Restart DeepSeek Harness (or reload the desktop profile) after installing, then open **ACP Hub** from the sidebar panel list to add and enable agents.

> Note: User agent settings persist in `~/.dsh/acp-hub.json` (and automatically migrate from legacy `~/.dsh/acp-mirror.json` if present).

---

## Verification / 本地验证

```sh
npm install
npm run test:contract
```

`npm run test:contract` runs syntax checks (`node --check index.js && node --check client.js`) and executes `runHostContractSmokeTest()` covering DSH v4 parallel/straggler tool invariants, POSIX command-line round-trip parsing, multi-source YAML/JSON MCP discovery & credential redaction, ACP wire-format conversion, MiniMax SQLite normalization, decorative event resilience, and legacy config migration. It also runs `test/settlement-unit.mjs` (spill, bounded diff wait, stub fallback, batch fan-in), `test/settlement-bugs.mjs` (fan-in accounting, failure slots, window 0, cwd overlap/release), `test/inspect-smoke.mjs` (`acp_inspect` end to end against a seeded ledger), the activation and client smokes, and the regression suite.

---

## License

[MIT](./LICENSE)
