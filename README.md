# colabreel

DeepSeek Harness (`dsh`) plugin for **[ColabReel](https://github.com/M1nt-Ch0c0/ColabReel)**.

Connects your host DeepSeek Harness instance (Electron **DeepSeek Harness Desktop** or **`dsh web`**) to ColabReel over an authenticated reverse WebSocket bridge—preserving all your host models, credentials, plugins (including `dsh-purge-community`), MCP servers, and sessions.

## Installation

### Desktop Client (`DeepSeek Harness.app`)

1. Open **Plugins** in DeepSeek Harness, click **Add Plugin**, and enter `colabreel` (or install via CLI):

```bash
dsh plugin --profile desktop add colabreel
```

2. Open **Settings → ColabReel** (or Plugin Settings → `colabreel`), paste your **ColabReel Backend URL** (e.g. `http://127.0.0.1:8787`) and **Pairing Token** from ColabReel Settings, then click **Save & Connect**.

### Web Profile (`dsh web`)

```bash
dsh plugin --profile web add colabreel
dsh web
```

Alternatively, set environment variables or configure in `$DSH_HOME/colabreel-bridge.json`:

- `COLABREEL_BACKEND_URL` (e.g. `http://127.0.0.1:8787`)
- `COLABREEL_BRIDGE_TOKEN`

### Verifying the connection

In ColabReel, open **Settings → 助手端连接与模型** and click **刷新状态**. A paired host appears as **已连接 · 桌面端** or **已连接 · 网页端**.

A profile that was running during installation can show the settings panel before it loads the plugin's API routes. If **Save & Connect** or **Test Connection** reports HTTP 404 or `Unexpected end of JSON input`, quit and reopen DeepSeek Harness Desktop, or restart the running `dsh web` process. Then open the plugin settings and retry.

## Provided Components

- **Bridge sessions** use the host’s chosen DSH preset. Opening a conversation from ColabReel syncs the authoritative Studio system prompt, tools (including per-tool bridge capability metadata), and skills delivered via `hello_ack`. The local fallback contains the generated tool schemas and a minimal system section. The Studio host owns all skill bodies. The plugin records the session identity under `$DSH_HOME/colabreel-sessions/` and restores its scope on resume. Chats opened directly in DSH keep their own tools. For a conversation created with the older ColabReel preset, send its next message from the workbench to migrate its existing history to the host mode.
- **Prompt writing in chat**: ColabReel sends storyboard, image and H3 requests to the selected native session. Reference images accompany the user message. For a rewrite requested during a conversation, the assistant reads the writing materials, then submits its own text for the proposal card.
- **Reverse Bridge (`colabreel-bridge`)**: Connects to `ws(s)://<backend>/api/workflows/agent/dsh/bridge` with first-frame token handshake (retried if `hello_ack` does not arrive within 15 s; `4401` auth failures stop reconnecting until reconfigured), heartbeat watchdog, exponential-backoff reconnect, disconnect grace-period turn resume (`active_req_ids` / `active_turns` and `active_host_turns` with bounded in-flight event buffering), permanent root `SessionObserver` projecting autonomous `/goal` continuation rounds, DSH Desktop/Web prompts, and standalone host commands (`host_turn` frames) on bridge-owned sessions, `/goal` inter-round stop pausing, multimodal `/llm` completion, rich streaming turns (`text_delta`, `thinking_delta`/`thinking`, `assistant_segment`, `tool_call`/`tool_result`, `plan`, `host_approval`, `heartbeat`), and cancellable Studio tool calls. A stalled socket is dropped and reconnected immediately instead of waiting for its close handshake.
- **Transcript catch-up (`session_sync`)**: Live turns, direct commands, observed `host_turn`s, and `fork` responses carry additive DSH provenance (`dsh_created_at`, `dsh_start_seq`, `dsh_end_seq`, `dsh_turn`) so online sessions need zero extra RPCs. After offline gaps, restarts, or host-only `/goal` runs, the read-only `sync_session` RPC observes bridge-owned sessions via `sessionQuery.observeSession(..., { projectionMode: 'none' })` with bounded `readEvents(fromSeq, cursor + 1)`, reuses the single `createTurnEventTranslator` pipeline (immune to `/compact`, `toolResultPruner`, and cold `TOOL_NOT_STARTED` closers), excludes open live turns so cursors never advance past in-flight work, caps responses to `<= 60` tail turns / `512 KiB` without raw tool args or base64 blobs, and rejects non-bridge DSH sessions with `403`.
- **Turn ownership** follows DSH's `agent/inbox/claimed` event. Studio's request ID is `colabreel:turn:<turn_id>`. The scoped system section and stage context come from the handshake and active turn respectively. Single-turn writing instructions and prior history use separate pre-step snapshots. Native skill invocations and the original human text remain separate in the transcript.
- **Tool calls** carry the session, bound turn and native call ID. Studio can deduplicate retries and reject calls from an expired turn. A targeted stop removes only that request from the queue. An explicit session-wide stop can still pause an armed goal.
- **Turn limits** are split between Studio's idle deadline and the plugin's absolute `timeout_seconds` backstop. Questions and host approvals pause both clocks. Heartbeats confirm connectivity. Only actual progress resets the idle deadline. A timeout uses a DSH-persistable hook cancellation cause.
- **Settings UI (`client.js`)**: Zero-dependency settings panel for Desktop & Web DSH.

### Answering questions in the workbench

In a paired chat, the assistant can ask for a choice, several choices, or a written answer. Submitting or skipping a question continues the same DSH turn. Interactive questions and `host_approval` banners also stream during autonomous `/goal` continuation rounds and DSH Desktop/Web turns on bridge-owned sessions while the bridge is connected, falling back to native DSH UI automatically when offline. Turn timeouts pause while a question or native host approval (`intent` / tool approval) is open, and host approvals emit `host_approval` status events to the workbench. Stopping the turn or disconnecting beyond the grace period closes the question cleanly. Native DSH chats, approvals, and plan reviews use the host interface.

Interactive forms require a ColabReel server that sends `interactive_questions: true` on foreground turns. Background writing and older servers use text clarifications. Updating both components and reloading the plugin enables the forms. Studio resumes its own archived sessions when possible and reports an archive or block that still prevents a turn from continuing.

## Contributing

Pull requests targeting `main` must pass `Plugin tests` and `PR policy` (enforced by [main branch ruleset](.github/rulesets/main-pr-policy.json)). Please fill in both required sections from the [PR template](.github/pull_request_template.md):

- **对工具的影响**：说明本次改动对 `studio_*` 工具名称、schema、参数、行为或提示词/技能的影响（无影响时明确写明“无工具变更”及原因）。
- **关联 ColabReel 仓提交**：附上对应的 `M1nt-Ch0c0/ColabReel` commit 或 PR 链接（如 `https://github.com/M1nt-Ch0c0/ColabReel/commit/<sha>`、`.../pull/<num>` 或 `M1nt-Ch0c0/ColabReel#<num>`）。

