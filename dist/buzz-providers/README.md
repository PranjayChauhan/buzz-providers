# Buzz Providers

Auto-detecting external Buzz plugin that checks your computer for **OpenCode**, **Antigravity**, **Muse**, **Claude**, and **Codex**, inspects their local subscription status, and automatically configures detected harnesses in Buzz.

## How It Works

- **OpenCode (`opencode acp`)** — Automatically registered when `opencode` is found on `PATH`. Uses your existing OpenCode auth/subscriptions and discovers all available models & thinking efforts over ACP.
- **Antigravity (`agy acp`)** — Automatically registered when `agy` is found on `PATH`. Uses your Google Antigravity subscription over ACP.
- **Muse (`muse-acp` or `muse exec`)** — Automatically registered when `muse-acp` or `muse` is found on `PATH`. Uses your Meta Muse Code subscription.
- **Claude & Codex** — Detected and shown in **Settings → Plugins → Local Providers** with live subscription sign-in status, while deferring harness execution to Buzz's native built-in Claude and Codex plugins (no duplicate harnesses).

## Setup

1. Open **Buzz → Settings → Plugins → Local Providers** to view all 5 providers and their subscription status.
2. If a provider shows **Sign in required**, click **Copy** and run the login command in your terminal, then click **Re-detect providers**.
3. Go to **Agents → Create agent → Custom → Harness** to create an agent with any detected provider.
