# Buzz Providers

A single unified external plugin for [Buzz](https://github.com/block/buzz-app) that **auto-detects local AI coding CLIs on your PC** and automatically configures them with their existing subscriptions — using only Buzz's public API v1 plugin contract (zero imports from Buzz internals).

## Supported Providers

| Provider | Detection | Harness in Buzz | Subscription Auth |
| --- | --- | --- | --- |
| **OpenCode** | `opencode` on `PATH` | Auto-registered via `opencode acp` | Uses local OpenCode auth/subscriptions (`opencode auth login`) |
| **Antigravity** | `agy` on `PATH` (+ detects Desktop app) | Auto-registered via `agy acp` | Uses local Antigravity subscription (`agy login`) |
| **Muse** | `muse-acp` or `muse` on `PATH` | Auto-registered via `muse-acp` (ACP) or `muse exec --json` | Uses local Meta Muse Code subscription (`muse login`) |
| **Claude** | `claude` on `PATH` + `claude auth status` | Defers to Buzz's native built-in Claude harness | Shows live subscription status in **Settings → Local Providers** |
| **Codex** | `codex` on `PATH` + `codex login status` | Defers to Buzz's native built-in Codex harness | Shows live subscription status in **Settings → Local Providers** |

## Install in Buzz

### Option 1: Install directly from GitHub in Buzz
1. Open **Buzz → Settings → Plugins → Manage plugins → Add → Git**.
2. Enter:
   - **Repository:** `https://github.com/PranjayChauhan/buzz-providers`
   - **Branch:** `main`
3. Select **Buzz Providers** (`dist/buzz-providers`), click **Install**, and toggle it **Enabled**.

### Option 2: Install from local folder
1. Clone this repository.
2. Open **Buzz → Settings → Plugins → Manage plugins → Add → Browse** (Add from folder).
3. Select `dist/buzz-providers`, install, and toggle it **Enabled**.

## Usage

1. Open **Settings → Plugins → Local Providers** to see every detected CLI, its subscription status, available models, and copyable sign-in/install commands.
2. After installing or signing into a new CLI (e.g. `agy login`, `muse login`, `opencode auth login`), click **Re-detect providers** — newly detected harnesses appear immediately without restarting Buzz.
3. Go to **Agents → Create agent**, switch from **Automatic** to **Custom**, and choose **OpenCode**, **Antigravity**, or **Muse** under **Harness**.

## Development

```bash
pnpm install
pnpm typecheck
pnpm build
```

The self-contained API v1 bundle is written to `dist/buzz-providers/` (`manifest.json`, `plugin.js`, `README.md`).
