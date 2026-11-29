import type { Context } from "@buzz/author";
import {
  AcpHarnessRuntime,
  DEFAULT_CONFIG,
  type HarnessRuntime,
  type ProviderConfig,
  readConfig,
} from "./core/acp-runtime";
import {
  type DetectionReport,
  type HarnessProviderId,
  detectAllProviders,
  readCachedHarnessIds,
  writeCachedHarnessIds,
} from "./core/detect";
import { MuseHybridRuntime } from "./core/muse-exec-runtime";
import { createHarnessUi } from "./ui/harness-ui";
import { createIcons } from "./ui/icons";
import {
  type ProviderHub,
  createProvidersSettingsCard,
} from "./ui/settings-card";

export const inject = ["react", "agents", "host", "settingsCards"] as const;

const HARNESS_META: Record<
  HarnessProviderId,
  Readonly<{ title: string; description: string }>
> = {
  opencode: {
    title: "OpenCode",
    description:
      "Local OpenCode CLI agent over ACP using your configured OpenCode subscriptions and providers.",
  },
  antigravity: {
    title: "Antigravity",
    description:
      "Local Google Antigravity CLI (`agy acp`) agent using your Antigravity subscription.",
  },
  muse: {
    title: "Muse",
    description:
      "Local Meta Muse Code agent (`muse-acp` or `muse exec`) using your Muse subscription.",
  },
};

export async function apply(ctx: Context): Promise<void> {
  if (!ctx.host.spawn || !ctx.host.serveMcp) {
    return;
  }

  const icons = createIcons(ctx);

  const opencodeRuntime = new AcpHarnessRuntime(
    "opencode",
    {
      label: "OpenCode",
      processId: "opencode",
      windowsFallbackProcessId: "opencode-win",
    },
    ctx.agents,
    ctx.host,
  );

  const antigravityRuntime = new AcpHarnessRuntime(
    "antigravity",
    {
      label: "Antigravity",
      processId: "antigravity",
      windowsFallbackProcessId: "antigravity-win",
    },
    ctx.agents,
    ctx.host,
  );

  const museRuntime = new MuseHybridRuntime(ctx.agents, ctx.host);

  const runtimes: Record<HarnessProviderId, HarnessRuntime> = {
    opencode: opencodeRuntime,
    antigravity: antigravityRuntime,
    muse: museRuntime,
  };

  const iconFor: Record<HarnessProviderId, typeof icons.OpenCodeIcon> = {
    opencode: icons.OpenCodeIcon,
    antigravity: icons.AntigravityIcon,
    muse: icons.MuseIcon,
  };

  let disposed = false;
  ctx.effect(() => () => {
    disposed = true;
    void opencodeRuntime.dispose();
    void antigravityRuntime.dispose();
    void museRuntime.dispose();
  });

  const registered = new Set<HarnessProviderId>();

  const registerHarness = (id: HarnessProviderId) => {
    if (disposed || registered.has(id)) return;
    registered.add(id);

    const runtime = runtimes[id];
    const meta = HARNESS_META[id];
    const { CreateModel, Create, SettingsTab, ActivityTab } = createHarnessUi(
      ctx,
      runtime,
    );

    ctx.agents.register<ProviderConfig>({
      id,
      title: meta.title,
      description: meta.description,
      icon: iconFor[id],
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
            carry.sessionScope === "channel" ||
            carry.sessionScope === "community"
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
          ...(cfg.scope !== DEFAULT_CONFIG.scope && {
            sessionScope: cfg.scope,
          }),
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
        return [cfg.model || "Default model", cfg.effort]
          .filter(Boolean)
          .join(" · ");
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
        run: (agent, place, action) =>
          runtime.controlSession(agent, place, action),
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
  };

  // Register any previously detected harnesses or ones that already have saved agents synchronously.
  for (const id of readCachedHarnessIds(ctx.agents)) {
    registerHarness(id);
  }
  const existingAgents = ctx.agents.snapshot().agents;
  for (const agent of existingAgents) {
    if (agent.type.endsWith("/opencode")) registerHarness("opencode");
    else if (agent.type.endsWith("/antigravity")) registerHarness("antigravity");
    else if (agent.type.endsWith("/muse")) registerHarness("muse");
  }

  let scanning = false;
  let report: DetectionReport | undefined;
  let scanError: string | undefined;
  const listeners = new Set<() => void>();
  const emitHub = () => {
    for (const l of listeners) {
      try {
        l();
      } catch {
        // Ignore
      }
    }
  };

  const enrichWithDiscovery = async (current: DetectionReport) => {
    const updated = await Promise.all(
      current.providers.map(async (p) => {
        if (
          p.managedBy !== "plugin" ||
          !p.installed ||
          (p.id !== "opencode" && p.id !== "antigravity" && p.id !== "muse")
        ) {
          return p;
        }
        const rt = runtimes[p.id];
        try {
          const info = await rt.discover(false);
          const ready = p.subscriptionReady || info.models.length > 0;
          return {
            ...p,
            subscriptionReady: ready,
            readiness: ready ? ("ready" as const) : p.readiness,
            ...(info.agentInfo?.version ? { version: info.agentInfo.version } : {}),
            ...(info.defaultModel ? { defaultModel: info.defaultModel } : {}),
            modelCount: info.models.length,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          if (/auth|login|unauthenticated|-32000/i.test(msg)) {
            return {
              ...p,
              subscriptionReady: false,
              readiness: "needs-login" as const,
              detail: `${p.name} CLI is installed, but authentication is required. Run \`${p.loginCommand}\` in your terminal to connect your subscription.`,
            };
          }
          return p;
        }
      }),
    );
    if (disposed) return;
    report = { ...current, providers: updated };
    emitHub();
  };

  const refresh = async () => {
    if (disposed || scanning) return;
    scanning = true;
    scanError = undefined;
    emitHub();

    try {
      const next = await detectAllProviders(ctx.host, ctx.agents, registered);
      if (disposed) return;

      const detectedHarnesses: HarnessProviderId[] = [];
      for (const p of next.providers) {
        if (
          p.managedBy === "plugin" &&
          p.installed &&
          (p.id === "opencode" || p.id === "antigravity" || p.id === "muse")
        ) {
          if (p.id === "muse") {
            museRuntime.setMode(p.transport === "acp" ? "acp" : "exec");
          }
          registerHarness(p.id);
          detectedHarnesses.push(p.id);
        }
      }

      report = {
        ...next,
        providers: next.providers.map((p) =>
          p.managedBy === "plugin" &&
          (p.id === "opencode" || p.id === "antigravity" || p.id === "muse")
            ? { ...p, registeredInBuzz: registered.has(p.id) }
            : p,
        ),
      };
      await writeCachedHarnessIds(ctx.agents, detectedHarnesses);
      scanning = false;
      emitHub();

      // Enrich ready ACP providers with model counts & default model in background
      void enrichWithDiscovery(report);
    } catch (err) {
      if (disposed) return;
      scanning = false;
      scanError = err instanceof Error ? err.message : String(err);
      emitHub();
    }
  };

  const hub: ProviderHub = {
    snapshot: () => ({ scanning, report, error: scanError }),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refresh,
  };

  ctx.settingsCards.register({
    id: "local-providers",
    title: "Local Providers",
    icon: icons.ProvidersIcon,
    group: "Plugins",
    component: createProvidersSettingsCard(ctx, hub),
  });

  // Wait briefly (max 2.5s) on initial startup so detected harnesses appear immediately in Create Agent,
  // while guaranteeing apply() always finishes well under Buzz's 10s activation budget.
  await Promise.race([
    refresh(),
    new Promise<void>((resolve) => setTimeout(resolve, 2_500)),
  ]);
}
