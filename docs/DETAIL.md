# ACP Hub

Connect **Google Antigravity**, **DSH-ACP**, **MiniMax Code**, **OpenCode**, **Codex**, **Claude Code**, **CodeBuddy**, **Qoder**, **ZCode**, and **Gemini CLI** directly inside DeepSeek Harness.

## Highlights

- **Seamless DSH Integration**
  - **Native Sidebar Decorations**: Displays the active ACP engine icon and live status/warm-connection pills directly on `session-acp-*` rows in the DSH sidebar.
  - **One-Click Main Session Handoff**: Transfer any DSH main session to an external ACP session via the top header **移交 ACP** button, `/acp-handoff`, or the `handoff_to_acp` tool — carrying a deterministic 6-slot `ContextBridge` without leaking chain-of-thought.
  - **Right Sidebar ACP Console**: Dedicated native right-sidebar tab for live session control, Antigravity 5h/weekly account quota (via official `agy --print=/usage`, zero tokens), per-turn Git checkpoints, and parent-session child task supervision (including inline approvals).
  - **Per-Turn Checkpoint Cards**: Surfaces workspace file changes at the bottom of each completed ACP turn with clickable file preview and safe two-step rollback.
  - **Real-Time SSE Sync & Archive Cleanup**: Streams status, approvals, and warm-process transitions over `/api/acp-hub.events` and automatically hibernates warm ACP processes when a session is archived.

- **In-Session Multi-Engine Workflow**
  - Hot-switch models and reasoning effort inside an active ACP session, or switch engines mid-conversation with incremental `ContextBridge` handoff.
  - Keep typing while a turn is running: press `Enter` to queue your next follow-up for automatic dispatch as soon as the current turn completes.
  - Hidden Git ref checkpoints (`refs/dsh-acp-hub/checkpoints/*`) snapshot workspace state before and after each turn without touching `HEAD` or branches.

## Commands & Tools

- `/<agent> <task>` — Delegate directly to an enabled ACP agent
- `/acp-handoff [agent] [prompt]` — Hand off the current DSH session into a new standalone ACP session
- `/acp-stop <childId | all>` — Cancel active ACP runs
- Tools: `delegate_acp`, `list_acp_agents`, `handoff_to_acp`, `acp_set_model`, `acp_hibernate`, `acp_checkpoints`, `acp_delete_session`
