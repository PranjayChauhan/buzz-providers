import type { Context } from "@buzz/author";
import {
  DEFAULT_CONFIG,
  type OpenCodeConfig,
  OpenCodeRuntime,
  readConfig,
} from "./runtime";
import { createOpenCodeUi } from "./ui";

export const inject = ["react", "agents", "host"] as const;

export function apply(ctx: Context): void {
  if (!ctx.host.spawn || !ctx.host.serveMcp) {
    return;
  }

  const runtime = new OpenCodeRuntime(ctx.agents, ctx.host);
  ctx.effect(() => () => {
    void runtime.dispose();
  });

  const { OpenCodeIcon, CreateModel, Create, SettingsTab, ActivityTab } =
    createOpenCodeUi(ctx, runtime);

  ctx.agents.register<OpenCodeConfig>({
    id: "opencode",
    title: "OpenCode",
    description:
      "Local OpenCode CLI agent over ACP with Buzz tools via loopback HTTP MCP.",
    icon: OpenCodeIcon,
    supportsGuardedWake: true,
    resumes: true,
    notes: true,
    conversationFolders: true,
    conversationSections: true,
    timeoutMs: 10 * 60_000,
    defaults: () => ({ config: DEFAULT_CONFIG }),
    adopt: (carry, saved) => ({
      ...readConfig(saved),
      ...(carry.instructions !== undefined && {
        instructions: carry.instructions,
      }),
      ...(carry.workspace !== undefined && { workspace: carry.workspace }),
      ...(carry.sessionScope !== undefined && {
        scope:
          carry.sessionScope === "channel" || carry.sessionScope === "community"
            ? carry.sessionScope
            : "thread",
      }),
    }),
    carry: (saved) => {
      const cfg = readConfig(saved);
      return {
        ...(cfg.instructions.trim() && { instructions: cfg.instructions }),
        ...(cfg.workspace !== DEFAULT_CONFIG.workspace && {
          workspace: cfg.workspace,
        }),
        ...(cfg.scope !== DEFAULT_CONFIG.scope && { sessionScope: cfg.scope }),
      };
    },
    readModelSettings: (saved) => {
      const cfg = readConfig(saved);
      return {
        model: cfg.model
          ? { source: "configured", value: cfg.model }
          : { source: "default" },
        effort: cfg.effort
          ? { source: "configured", value: cfg.effort }
          : { source: "default" },
      };
    },
    summary: (agent) => {
      const cfg = readConfig(agent.config);
      return [cfg.model || "Default model", cfg.effort].filter(Boolean).join(" · ");
    },
    CreateModel,
    Create,
    tabs: [
      {
        id: "settings",
        title: "Settings",
        role: "settings",
        component: SettingsTab,
      },
      {
        id: "activity",
        title: "Activity",
        role: "activity",
        component: ActivityTab,
      },
    ],
    models: (agent) => runtime.models(agent),
    sessions: {
      list: (key) => runtime.listSessions(key),
      subscribe: (listener) => runtime.subscribe(listener),
    },
    sessionControls: {
      scope: (agent) => readConfig(agent.config).scope,
      state: (agent, place) => runtime.sessionState(agent, place),
      run: (agent, place, action) => runtime.controlSession(agent, place, action),
      subscribe: (listener) => runtime.subscribe(listener),
    },
    retire: (pubkey) => runtime.retire(pubkey),
    readFile: (agent, path, signal) => {
      signal.throwIfAborted();
      return runtime.readWorkspaceFile(agent, path);
    },
    run: (delivery) => runtime.run(delivery),
    runOnce: (turn) => runtime.runOnce(turn),
  });
}
