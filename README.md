# colabreel-dsh-plugin

DeepSeek Harness (`dsh`) plugin for **[ColabReel](https://github.com/M1nt-Ch0c0/ColabReel)**.

Connects your host DeepSeek Harness instance (Electron **DeepSeek Harness Desktop** or **`dsh web`**) to ColabReel over an authenticated reverse WebSocket bridge—preserving all your host models, credentials, plugins (including `dsh-purge-community`), MCP servers, and sessions.

## Installation

### Desktop Client (`DeepSeek Harness.app`)

1. Open **Plugins** in DeepSeek Harness and install `github:M1nt-Ch0c0/colabreel-dsh-plugin` (or via CLI):

```bash
dsh plugin --profile desktop add github:M1nt-Ch0c0/colabreel-dsh-plugin
```

2. Open **Settings → ColabReel** (or Plugin Settings → `colabreel-dsh-plugin`), paste your **ColabReel Backend URL** (e.g. `http://127.0.0.1:8787`) and **Pairing Token** from ColabReel Settings, then click **Save & Connect**.

### Web Profile (`dsh web`)

```bash
dsh plugin --profile web add github:M1nt-Ch0c0/colabreel-dsh-plugin
dsh web
```

Alternatively, set environment variables or configure in `$DSH_HOME/colabreel-bridge.json`:

- `COLABREEL_BACKEND_URL` (e.g. `http://127.0.0.1:8787`)
- `COLABREEL_BRIDGE_TOKEN`

## Provided Components

- **Preset (`colabreel`)**: Registers ColabReel's video/image creative partner persona, workflow/composer Studio tools, `studio_shot_timing`, skills (`h3-prompt-writing`, `image-prompt-writing`), and compaction.
- **Reverse Bridge (`colabreel-bridge`)**: Connects to `ws(s)://<backend>/api/workflows/agent/dsh/bridge` with first-frame token handshake, heartbeat watchdog, exponential-backoff reconnect, multimodal `/llm` completion, streaming turns with absolute deadlines, and Studio tool call tunneling.
- **Settings UI (`client.js`)**: Zero-dependency settings panel for Desktop & Web DSH.
