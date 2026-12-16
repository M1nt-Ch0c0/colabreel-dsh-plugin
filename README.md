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

- **Bridge sessions** use the host’s chosen DSH preset. Opening a conversation from ColabReel adds the Studio context, workflow and generation tools, and both prompt-writing skills to that session. The plugin records the session identity under `$DSH_HOME/colabreel-sessions/` and restores its tools on resume. Chats opened directly in DSH keep their own tools. For a conversation created with the older ColabReel preset, send its next message from the workbench to migrate its existing history to the host mode.
- **Prompt writing in chat**: ColabReel sends storyboard, image and H3 requests to the selected native session. Reference images accompany the user message. For a rewrite requested during a conversation, the assistant reads the writing materials, then submits its own text for the proposal card.
- **Reverse Bridge (`colabreel-bridge`)**: Connects to `ws(s)://<backend>/api/workflows/agent/dsh/bridge` with first-frame token handshake (retried if `hello_ack` does not arrive within 15 s), heartbeat watchdog, exponential-backoff reconnect, multimodal `/llm` completion, streaming turns, and cancellable Studio tool calls. A stalled socket is dropped and reconnected immediately instead of waiting for its close handshake.
- **Turn limits**: ColabReel stops a turn after a period with no host activity, and also enforces an absolute cap. `timeout_seconds` is set slightly beyond that cap, so it only acts as a backstop. When the plugin itself hits that cap it cancels the DSH agent with `{ kind: 'hook', reason: 'colabreel-turn-timeout' }`. DSH only records the cancel causes `user`, `parent`, `hook` and `disposed`. Any other cause is saved as `turn/end reason:null` and the session history stops loading.
- **Settings UI (`client.js`)**: Zero-dependency settings panel for Desktop & Web DSH.

### Answering questions in the workbench

In a paired chat, the assistant can ask for a choice, several choices, or a written answer. Submitting or skipping a question continues the same DSH turn. The normal turn timeout pauses while a question is open. Stopping the turn or disconnecting the host closes the question. Native DSH chats, approvals, and plan reviews use the host interface.

Interactive forms require a ColabReel server that sends `interactive_questions: true` on foreground turns. Background writing and older servers use text clarifications. Updating both components and reloading the plugin enables the forms. Studio resumes its own archived sessions when possible and reports an archive or block that still prevents a turn from continuing.

## Contributing

Pull requests targeting `main` must pass `Plugin tests` and `PR policy` (enforced by [main branch ruleset](.github/rulesets/main-pr-policy.json)). Please fill in both required sections from the [PR template](.github/pull_request_template.md):

- **对工具的影响**：说明本次改动对 `studio_*` 工具名称、schema、参数、行为或提示词/技能的影响（无影响时明确写明“无工具变更”及原因）。
- **关联 ColabReel 仓提交**：附上对应的 `M1nt-Ch0c0/ColabReel` commit 或 PR 链接（如 `https://github.com/M1nt-Ch0c0/ColabReel/commit/<sha>`、`.../pull/<num>` 或 `M1nt-Ch0c0/ColabReel#<num>`）。

