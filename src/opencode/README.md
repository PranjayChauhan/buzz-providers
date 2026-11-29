# OpenCode for Buzz

External Buzz plugin that runs local **OpenCode** (`opencode acp`) as a Buzz agent harness using only the public Buzz plugin API (`apiVersion: 1`).

## Prerequisites

- [OpenCode CLI](https://opencode.ai) installed and available on `PATH` (`opencode --version`).
- At least one provider/model configured in OpenCode (`opencode models`).

## Install in Buzz

### From Git (recommended)
1. Open **Buzz → Settings → Plugins → Manage plugins → Add → Git**.
2. Enter this repository URL and branch `main`.
3. Select **OpenCode** (`dist/opencode`), install, and toggle it **Enabled**.

### From a local folder
1. Open **Buzz → Settings → Plugins → Manage plugins → Add → Browse** (Add from folder).
2. Select the `dist/opencode` folder.
3. Install **OpenCode** and toggle it **Enabled**.

## Create an OpenCode Agent

1. Go to **Agents → Create agent**.
2. Switch AI setup from **Automatic** to **Custom**.
3. Under **Harness**, select **OpenCode** (Local).
4. Choose a model (or leave on OpenCode's default), name your agent, and click **Create agent**.
