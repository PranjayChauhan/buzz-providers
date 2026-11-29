import type { Context, PluginUi } from "@buzz/author";
import type {
  DetectedProvider,
  DetectionReport,
  ProviderReadiness,
} from "../core/detect";

export interface ProviderHub {
  snapshot(): Readonly<{
    scanning: boolean;
    report: DetectionReport | undefined;
    error: string | undefined;
  }>;
  subscribe(listener: () => void): () => void;
  refresh(): Promise<void>;
}

function badgeMeta(p: DetectedProvider): { label: string; color: string } {
  const status: ProviderReadiness = p.readiness;
  if (status === "ready") {
    return {
      label:
        p.managedBy === "buzz-builtin"
          ? "Ready · Buzz built-in"
          : "Ready · Subscription active",
      color: "var(--status-success, #22c55e)",
    };
  }
  if (status === "needs-login") {
    return {
      label: "Installed · Sign in required",
      color: "var(--status-warning, #f59e0b)",
    };
  }
  if (status === "desktop-only") {
    return {
      label: "Desktop found · CLI missing",
      color: "var(--status-warning, #f59e0b)",
    };
  }
  return {
    label: "Not installed",
    color: "var(--text-subtle, #888)",
  };
}

export function createProvidersSettingsCard(ctx: Context, hub: ProviderHub) {
  const React = ctx.react;
  const h = React.createElement;

  return function LocalProvidersSettings() {
    const ui: PluginUi | undefined = ctx.reflect.get("ui");
    const [state, setState] = React.useState(() => hub.snapshot());
    const [copiedId, setCopiedId] = React.useState<string | null>(null);

    React.useEffect(() => {
      setState(hub.snapshot());
      return hub.subscribe(() => setState(hub.snapshot()));
    }, []);

    const copyText = async (id: string, text: string) => {
      try {
        if (ctx.host.writeClipboardText) {
          await ctx.host.writeClipboardText(text);
        } else if (typeof navigator !== "undefined" && navigator.clipboard) {
          await navigator.clipboard.writeText(text);
        }
        setCopiedId(id);
        setTimeout(() => {
          setCopiedId((prev) => (prev === id ? null : prev));
        }, 2000);
      } catch {
        // Ignore clipboard errors
      }
    };

    const redetectButton = ui
      ? h(
          ui.Button,
          {
            variant: "prominent",
            size: "sm",
            loading: state.scanning,
            disabled: state.scanning,
            onClick: () => void hub.refresh(),
          },
          state.scanning ? "Scanning..." : "Re-detect providers",
        )
      : h(
          "button",
          {
            type: "button",
            disabled: state.scanning,
            onClick: () => void hub.refresh(),
          },
          state.scanning ? "Scanning..." : "Re-detect providers",
        );

    const providers = state.report?.providers ?? [];

    return h(
      "div",
      {
        style: {
          display: "flex",
          flexDirection: "column",
          gap: "var(--space-3, 12px)",
        },
      },
      h(
        "div",
        {
          style: {
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "12px",
            flexWrap: "wrap",
          },
        },
        h(
          "div",
          null,
          h("h2", { style: { margin: 0 } }, "Local AI Providers"),
          h(
            "p",
            { style: { margin: "4px 0 0", opacity: 0.78, fontSize: "0.9em" } },
            "Automatically detects installed CLIs and connects their existing local subscriptions. OpenCode, Antigravity, and Muse register as Buzz harnesses when found; Claude and Codex defer to Buzz's built-in harnesses.",
          ),
        ),
        redetectButton,
      ),
      state.error &&
        h(
          "p",
          { style: { margin: 0, color: "var(--status-danger, #ef4444)" } },
          state.error,
        ),
      state.report &&
        h(
          "p",
          { style: { margin: 0, fontSize: "0.82em", opacity: 0.65 } },
          `Last scan: ${new Date(state.report.checkedAt).toLocaleTimeString()}`,
        ),
      h(
        "div",
        {
          style: {
            display: "flex",
            flexDirection: "column",
            gap: "var(--space-2, 8px)",
          },
        },
        providers.length === 0
          ? h(
              "div",
              { className: "ui-card", style: { padding: "14px" } },
              state.scanning
                ? "Scanning PC for OpenCode, Antigravity, Muse, Claude, and Codex..."
                : "Click Re-detect providers to scan this computer.",
            )
          : providers.map((p) => {
              const badge = badgeMeta(p);
              const cmdToCopy =
                p.readiness === "needs-login"
                  ? p.loginCommand
                  : p.readiness === "not-installed" ||
                      p.readiness === "desktop-only"
                    ? p.installHint
                    : "";
              const actionLabel =
                copiedId === p.id
                  ? "Copied!"
                  : p.readiness === "needs-login"
                    ? `Copy: ${p.loginCommand}`
                    : p.readiness === "not-installed" ||
                        p.readiness === "desktop-only"
                      ? "Copy install step"
                      : "";

              return h(
                "div",
                {
                  key: p.id,
                  className: "ui-card",
                  style: {
                    padding: "12px 14px",
                    display: "flex",
                    flexDirection: "column",
                    gap: "6px",
                  },
                },
                h(
                  "div",
                  {
                    style: {
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: "10px",
                      flexWrap: "wrap",
                    },
                  },
                  h(
                    "div",
                    {
                      style: {
                        display: "flex",
                        alignItems: "center",
                        gap: "8px",
                        flexWrap: "wrap",
                      },
                    },
                    h("strong", null, p.name),
                    p.version &&
                      h(
                        "span",
                        { style: { fontSize: "0.82em", opacity: 0.7 } },
                        `v${p.version}`,
                      ),
                    p.transport &&
                      p.installed &&
                      h(
                        "span",
                        {
                          style: {
                            fontSize: "0.75em",
                            padding: "2px 6px",
                            borderRadius: "999px",
                            border:
                              "1px solid var(--border-standard, rgba(128,128,128,0.3))",
                            opacity: 0.8,
                          },
                        },
                        p.transport.toUpperCase(),
                      ),
                  ),
                  h(
                    "span",
                    {
                      style: {
                        fontSize: "0.82em",
                        fontWeight: 500,
                        color: badge.color,
                      },
                    },
                    badge.label,
                  ),
                ),
                h(
                  "p",
                  { style: { margin: 0, fontSize: "0.88em", opacity: 0.85 } },
                  p.detail,
                ),
                p.modelCount !== undefined &&
                  p.modelCount > 0 &&
                  h(
                    "p",
                    { style: { margin: 0, fontSize: "0.82em", opacity: 0.75 } },
                    `${p.modelCount} models available${p.defaultModel ? ` · default: ${p.defaultModel}` : ""}`,
                  ),
                p.cliPath &&
                  h(
                    "code",
                    {
                      style: {
                        fontSize: "0.78em",
                        opacity: 0.65,
                        wordBreak: "break-all",
                      },
                    },
                    p.cliPath,
                  ),
                cmdToCopy &&
                  h(
                    "div",
                    {
                      style: {
                        display: "flex",
                        alignItems: "center",
                        gap: "8px",
                        marginTop: "2px",
                        flexWrap: "wrap",
                      },
                    },
                    h(
                      "code",
                      { style: { fontSize: "0.82em", opacity: 0.9 } },
                      cmdToCopy,
                    ),
                    ui
                      ? h(
                          ui.Button,
                          {
                            size: "sm",
                            variant: "subtle",
                            onClick: () => void copyText(p.id, cmdToCopy),
                          },
                          actionLabel,
                        )
                      : h(
                          "button",
                          {
                            type: "button",
                            onClick: () => void copyText(p.id, cmdToCopy),
                          },
                          actionLabel,
                        ),
                  ),
              );
            }),
      ),
    );
  };
}
