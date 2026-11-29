# Buzz Providers

Standalone external plugins for [Buzz](https://github.com/block/buzz-app) built strictly against the public API v1 plugin contract (zero imports from Buzz's internal `src/`).

## Included Plugins

### OpenCode (`dist/opencode`)
Runs local **OpenCode** (`opencode acp`) as a Buzz agent harness:
- Cross-platform process launch (`opencode acp` on macOS/Linux/PATH, with automatic Windows `cmd.exe /c opencode acp` fallback for npm shims)
- Dynamic model & thinking-effort discovery from OpenCode ACP `configOptions`
- Buzz tools wired over loopback Streamable HTTP MCP (`ctx.host.serveMcp`)
- Persistent conversation sessions (`ctx.agents.storage`) with thread, channel, and community scopes
- Stop/cancellation support (`session/cancel`) and automatic permission handling

## Install in Buzz

### Option 1: Install directly from Git in Buzz
1. Open **Buzz → Settings → Plugins → Manage plugins → Add → Git**.
2. Paste this repository URL (`https://github.com/PranjayChauhan/buzz-providers`) and branch `main`.
3. Choose **OpenCode** (`dist/opencode`), click **Install**, and toggle it **Enabled**.

### Option 2: Install from local folder
1. Clone this repository.
2. In **Buzz → Settings → Plugins → Manage plugins → Add → Browse**, select `dist/opencode`.
3. Install and enable **OpenCode**.

### Creating an OpenCode agent
1. Open **Agents → Create agent**.
2. Switch from **Automatic** to **Custom**.
3. Open **Harness** and select **OpenCode**.

## Development

```bash
pnpm install
pnpm typecheck
pnpm build
```

The built self-contained API v1 plugin is emitted to `dist/opencode/` (`manifest.json`, `plugin.js`, `README.md`).
