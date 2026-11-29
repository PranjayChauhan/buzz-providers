import type * as React from "react";
import type { AgentType, Context, PluginUi } from "@buzz/author";

type OpenCodeAgentType = AgentType<OpenCodeConfig>;
type AgentCreateProps<C> = React.ComponentProps<
  NonNullable<AgentType<C>["Create"]>
>;
type AgentViewProps<C> = React.ComponentProps<
  NonNullable<AgentType<C>["tabs"]>[number]["component"]
>;
import {
  DEFAULT_CONFIG,
  type OpenCodeConfig,
  type OpenCodeRuntime,
  type OpenCodeScope,
  readConfig,
} from "./runtime";

const SCOPE_OPTIONS: readonly { value: OpenCodeScope; label: string }[] = [
  { value: "thread", label: "One conversation per thread" },
  { value: "channel", label: "One conversation per channel" },
  { value: "community", label: "One conversation per community" },
];

function groupModels(
  models: readonly { id: string; label: string }[],
): Map<string, { id: string; label: string }[]> {
  const groups = new Map<string, { id: string; label: string }[]>();
  for (const m of models) {
    const slash = m.id.indexOf("/");
    const group = slash > 0 ? m.id.slice(0, slash) : "Other";
    let list = groups.get(group);
    if (!list) {
      list = [];
      groups.set(group, list);
    }
    list.push(m);
  }
  return groups;
}

export function createOpenCodeUi(ctx: Context, runtime: OpenCodeRuntime) {
  const React = ctx.react;
  const h = React.createElement;

  const OpenCodeIcon = React.forwardRef<
    SVGSVGElement,
    { size?: number | string; className?: string }
  >(function OpenCodeIcon(props, ref) {
    const size = props.size ?? 20;
    return h(
      "svg",
      {
        ref,
        width: size,
        height: size,
        viewBox: "0 0 24 24",
        fill: "none",
        stroke: "currentColor",
        strokeWidth: 1.8,
        strokeLinecap: "round",
        strokeLinejoin: "round",
        className: props.className,
        "aria-hidden": "true",
      },
      h("rect", { x: 3, y: 4, width: 18, height: 16, rx: 3 }),
      h("path", { d: "M8 10l3 2-3 2" }),
      h("path", { d: "M13 14h3" }),
    );
  }) as unknown as NonNullable<OpenCodeAgentType["icon"]>;

  function useDiscovery() {
    const [discovery, setDiscovery] = React.useState(() =>
      runtime.cachedDiscovery(),
    );
    const [loading, setLoading] = React.useState(!runtime.cachedDiscovery());
    const [error, setError] = React.useState("");

    const refresh = React.useCallback((force = false) => {
      setLoading(true);
      setError("");
      void runtime
        .discover(force)
        .then((next) => {
          setDiscovery(next);
          setLoading(false);
        })
        .catch((err: unknown) => {
          setError(err instanceof Error ? err.message : String(err));
          setLoading(false);
        });
    }, []);

    React.useEffect(() => {
      if (!runtime.cachedDiscovery()) {
        refresh(false);
      }
      return runtime.subscribe(() => {
        const latest = runtime.cachedDiscovery();
        if (latest) setDiscovery(latest);
      });
    }, [refresh]);

    return { discovery, loading, error, refresh };
  }

  const selectStyle: React.CSSProperties = {
    width: "100%",
    minWidth: "12rem",
    padding: "6px 10px",
    borderRadius: "var(--radius-control, 8px)",
    border: "1px solid var(--border-standard, rgba(128,128,128,0.3))",
    background: "var(--surface-control, transparent)",
    color: "inherit",
    fontSize: "inherit",
    fontFamily: "inherit",
  };

  const textareaStyle: React.CSSProperties = {
    width: "100%",
    minHeight: "5.5rem",
    padding: "8px 10px",
    borderRadius: "var(--radius-control, 8px)",
    border: "1px solid var(--border-standard, rgba(128,128,128,0.3))",
    background: "var(--surface-control, transparent)",
    color: "inherit",
    fontSize: "inherit",
    fontFamily: "inherit",
    resize: "vertical",
  };

  function ModelControl({
    config,
    disabled,
    showEffort,
    onChange,
  }: AgentCreateProps<OpenCodeConfig>) {
    const cfg = readConfig(config);
    const { discovery, loading, error, refresh } = useDiscovery();
    const models = discovery?.models ?? [];
    const efforts = discovery?.efforts ?? [];
    const groups = React.useMemo(() => groupModels(models), [models]);

    const currentInList =
      !cfg.model || models.some((m) => m.id === cfg.model);

    return h(
      "div",
      {
        style: {
          display: "flex",
          flexDirection: "column",
          gap: "6px",
          width: "100%",
        },
      },
      h(
        "div",
        { style: { display: "flex", gap: "6px", alignItems: "center" } },
        h(
          "select",
          {
            "aria-label": "OpenCode model",
            disabled,
            value: cfg.model,
            style: selectStyle,
            onChange: (e: React.ChangeEvent<HTMLSelectElement>) =>
              onChange({ ...cfg, model: e.target.value }),
          },
          h(
            "option",
            { value: "" },
            discovery?.defaultModel
              ? `Default (${discovery.defaultModel})`
              : loading
                ? "Loading OpenCode models..."
                : "Default (OpenCode configured)",
          ),
          !currentInList &&
            cfg.model &&
            h("option", { value: cfg.model }, cfg.model),
          ...[...groups.entries()].map(([provider, items]) =>
            h(
              "optgroup",
              { key: provider, label: provider },
              items.map((m) =>
                h("option", { key: m.id, value: m.id }, m.label),
              ),
            ),
          ),
        ),
        h(
          "button",
          {
            type: "button",
            disabled: disabled || loading,
            onClick: () => refresh(true),
            title: "Refresh OpenCode models",
            style: {
              padding: "6px 10px",
              borderRadius: "var(--radius-control, 8px)",
              border: "1px solid var(--border-standard, rgba(128,128,128,0.3))",
              background: "transparent",
              color: "inherit",
              cursor: disabled || loading ? "default" : "pointer",
              whiteSpace: "nowrap",
            },
          },
          loading ? "..." : "Refresh",
        ),
      ),
      showEffort !== false &&
        efforts.length > 0 &&
        h(
          "select",
          {
            "aria-label": "Thinking effort",
            disabled,
            value: cfg.effort,
            style: selectStyle,
            onChange: (e: React.ChangeEvent<HTMLSelectElement>) =>
              onChange({ ...cfg, effort: e.target.value }),
          },
          h("option", { value: "" }, "Default effort"),
          efforts.map((ef) =>
            h("option", { key: ef.id, value: ef.id }, ef.label),
          ),
        ),
      error &&
        h(
          "p",
          { style: { margin: 0, fontSize: "0.85em", opacity: 0.8 } },
          `Model discovery: ${error}`,
        ),
    );
  }

  function CreateFields({
    config,
    disabled,
    onChange,
  }: AgentCreateProps<OpenCodeConfig>) {
    const ui: PluginUi | undefined = ctx.reflect.get("ui");
    const cfg = readConfig(config);

    const workspaceInput = ui
      ? h(ui.Input, {
          value: cfg.workspace,
          disabled,
          placeholder: "~/.buzz",
          onValueChange: (workspace: string) => onChange({ ...cfg, workspace }),
        })
      : h("input", {
          type: "text",
          value: cfg.workspace,
          disabled,
          placeholder: "~/.buzz",
          style: selectStyle,
          onChange: (e: React.ChangeEvent<HTMLInputElement>) =>
            onChange({ ...cfg, workspace: e.target.value }),
        });

    const scopeSelect = h(
      "select",
      {
        "aria-label": "Session scope",
        value: cfg.scope,
        disabled,
        style: selectStyle,
        onChange: (e: React.ChangeEvent<HTMLSelectElement>) =>
          onChange({ ...cfg, scope: e.target.value as OpenCodeScope }),
      },
      SCOPE_OPTIONS.map((opt) =>
        h("option", { key: opt.value, value: opt.value }, opt.label),
      ),
    );

    const instructionsInput = h("textarea", {
      "aria-label": "Instructions",
      value: cfg.instructions,
      disabled,
      placeholder: "Optional instructions for this OpenCode agent...",
      style: textareaStyle,
      onChange: (e: React.ChangeEvent<HTMLTextAreaElement>) =>
        onChange({ ...cfg, instructions: e.target.value }),
    });

    const wrapField = (
      label: string,
      description: string,
      child: React.ReactNode,
    ) =>
      ui
        ? h(ui.Field, { label, description }, child)
        : h(
            "label",
            {
              style: {
                display: "flex",
                flexDirection: "column",
                gap: "4px",
              },
            },
            h("span", { style: { fontWeight: 500 } }, label),
            child,
            h(
              "span",
              { style: { fontSize: "0.85em", opacity: 0.75 } },
              description,
            ),
          );

    return h(
      "div",
      {
        style: {
          display: "flex",
          flexDirection: "column",
          gap: "var(--space-3, 12px)",
        },
      },
      wrapField(
        "Workspace",
        "Folder OpenCode runs in (defaults to ~/.buzz).",
        workspaceInput,
      ),
      wrapField(
        "Session scope",
        "Controls how Buzz conversations map to OpenCode ACP sessions.",
        scopeSelect,
      ),
      wrapField(
        "Instructions",
        "Added to this agent's system prompt.",
        instructionsInput,
      ),
    );
  }

  function SettingsTab(props: AgentViewProps<OpenCodeConfig>) {
    const ui: PluginUi | undefined = ctx.reflect.get("ui");
    const saved = React.useMemo(
      () => readConfig(props.agent.config),
      [props.agent.config],
    );
    const [draft, setDraft] = React.useState<OpenCodeConfig>(saved);
    const [saving, setSaving] = React.useState(false);
    const [status, setStatus] = React.useState("");

    React.useEffect(() => {
      setDraft(saved);
    }, [saved]);

    const dirty =
      draft.model !== saved.model ||
      draft.effort !== saved.effort ||
      draft.scope !== saved.scope ||
      draft.workspace !== saved.workspace ||
      draft.instructions !== saved.instructions;

    const save = async (event?: React.FormEvent) => {
      event?.preventDefault();
      if (saving) return;
      setSaving(true);
      setStatus("");
      try {
        await props.save({
          ...DEFAULT_CONFIG,
          ...draft,
          workspace: draft.workspace.trim() || DEFAULT_CONFIG.workspace,
        });
        setStatus("Saved.");
      } catch (err) {
        setStatus(err instanceof Error ? err.message : String(err));
      } finally {
        setSaving(false);
      }
    };

    const saveButton = ui
      ? h(
          ui.Button,
          {
            type: "submit",
            variant: "prominent",
            loading: saving,
            disabled: saving || !dirty,
          },
          "Save",
        )
      : h(
          "button",
          {
            type: "submit",
            disabled: saving || !dirty,
          },
          saving ? "Saving..." : "Save",
        );

    return h(
      "form",
      {
        onSubmit: save,
        style: {
          display: "flex",
          flexDirection: "column",
          gap: "var(--space-3, 12px)",
          padding: "var(--space-2, 8px) 0",
        },
      },
      props.settingsHost?.typeControl?.(dirty),
      props.settingsContent,
      h(
        "div",
        { style: { display: "flex", flexDirection: "column", gap: "6px" } },
        h("span", { style: { fontWeight: 500 } }, "Model & thinking"),
        h(ModelControl, {
          agent: props.agent,
          config: draft,
          disabled: saving,
          onChange: setDraft,
        }),
      ),
      h(CreateFields, {
        agent: props.agent,
        config: draft,
        disabled: saving,
        onChange: setDraft,
      }),
      h(
        "div",
        { style: { display: "flex", alignItems: "center", gap: "10px" } },
        saveButton,
        status &&
          h("span", { style: { fontSize: "0.9em", opacity: 0.85 } }, status),
      ),
    );
  }

  function ActivityTab(props: AgentViewProps<OpenCodeConfig>) {
    const [sessions, setSessions] = React.useState(() =>
      runtime.listSessions(props.agent.key),
    );

    React.useEffect(() => {
      setSessions(runtime.listSessions(props.agent.key));
      return runtime.subscribe(() => {
        setSessions(runtime.listSessions(props.agent.key));
      });
    }, [props.agent.key]);

    return h(
      "div",
      {
        style: {
          display: "flex",
          flexDirection: "column",
          gap: "var(--space-2, 8px)",
          padding: "var(--space-2, 8px) 0",
        },
      },
      sessions.length === 0
        ? h(
            "p",
            { style: { margin: 0, opacity: 0.75 } },
            "No OpenCode sessions yet. Mention this agent in a channel or DM to start one.",
          )
        : sessions.map((s) =>
            h(
              "div",
              {
                key: `${s.channelId}:${s.root ?? ""}:${s.community ? "c" : "t"}`,
                className: "ui-card",
                style: {
                  padding: "10px 12px",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: "12px",
                },
              },
              h(
                "div",
                null,
                h(
                  "div",
                  { style: { fontWeight: 500 } },
                  s.community
                    ? "Community session"
                    : `${s.channelId.slice(0, 8)}${s.root ? ` · thread ${s.root.slice(0, 8)}` : ""}`,
                ),
                s.at &&
                  h(
                    "div",
                    { style: { fontSize: "0.85em", opacity: 0.7 } },
                    new Date(s.at).toLocaleString(),
                  ),
              ),
              h(
                "span",
                { style: { fontSize: "0.85em", opacity: 0.85 } },
                s.status ?? "Idle",
              ),
            ),
          ),
    );
  }

  return {
    OpenCodeIcon,
    CreateModel: ModelControl,
    Create: CreateFields,
    SettingsTab,
    ActivityTab,
  };
}
