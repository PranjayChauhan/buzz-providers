import type {
  Agent,
  AgentSession,
  Agents,
  Delivery,
  Host,
  HostProcess,
  Models,
  SessionControlAction,
  SessionPlace,
  SessionState,
  StandaloneTurn,
  TurnResult,
} from "@buzz/author";
import type { AcpDiscovery } from "./acp";
import {
  AcpHarnessRuntime,
  type HarnessRuntime,
  type ProviderConfig,
  readConfig,
} from "./acp-runtime";

const MUSE_MODELS = [
  { id: "muse-spark", label: "Muse Spark" },
  { id: "muse-wonder", label: "Muse Wonder" },
] as const;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function extractTextFromJsonLine(line: string): string {
  try {
    const obj = JSON.parse(line) as Record<string, unknown>;
    if (typeof obj.text === "string") return obj.text;
    if (typeof obj.delta === "string") return obj.delta;
    if (typeof obj.content === "string") return obj.content;
    if (typeof obj.result === "string") return obj.result;
    if (obj.message && typeof obj.message === "object") {
      const msg = obj.message as Record<string, unknown>;
      if (typeof msg.content === "string") return msg.content;
      if (Array.isArray(msg.content)) {
        return msg.content
          .map((c) =>
            c && typeof c === "object" && typeof (c as { text?: unknown }).text === "string"
              ? (c as { text: string }).text
              : "",
          )
          .join("");
      }
    }
    return "";
  } catch {
    return line;
  }
}

/**
 * Muse Code runtime: uses `muse-acp` over full ACP when installed, and
 * automatically falls back to native `muse exec --json` when only `muse` CLI
 * is present on the PC.
 */
export class MuseHybridRuntime implements HarnessRuntime {
  readonly id = "muse";
  readonly label = "Muse";
  private readonly acpRuntime: AcpHarnessRuntime;
  private readonly activeTurns = new Map<
    string,
    {
      channelId: string;
      root?: string;
      at: number;
      status: string;
      kill?: () => Promise<void>;
    }
  >();
  private readonly listeners = new Set<() => void>();
  private mode: "acp" | "exec" = "exec";

  constructor(
    private readonly agents: Agents,
    private readonly host: Host,
  ) {
    this.acpRuntime = new AcpHarnessRuntime(
      "muse",
      {
        label: "Muse",
        processId: "muse-acp",
        windowsFallbackProcessId: "muse-acp-win",
      },
      agents,
      host,
    );
  }

  setMode(mode: "acp" | "exec"): void {
    this.mode = mode;
    this.emit();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    const offAcp = this.acpRuntime.subscribe(listener);
    return () => {
      this.listeners.delete(listener);
      offAcp();
    };
  }

  private emit(): void {
    for (const l of this.listeners) {
      try {
        l();
      } catch {
        // Ignore
      }
    }
  }

  async dispose(): Promise<void> {
    await this.acpRuntime.dispose();
    for (const turn of this.activeTurns.values()) {
      await turn.kill?.().catch(() => undefined);
    }
    this.activeTurns.clear();
  }

  async discover(force = false): Promise<AcpDiscovery> {
    if (this.mode === "acp") {
      try {
        return await this.acpRuntime.discover(force);
      } catch {
        // Fall back to static Muse CLI defaults
      }
    }
    return {
      defaultModel: "",
      models: MUSE_MODELS,
      efforts: [],
      defaultEffort: "",
    };
  }

  cachedDiscovery(): AcpDiscovery | undefined {
    if (this.mode === "acp") {
      return this.acpRuntime.cachedDiscovery();
    }
    return {
      defaultModel: "",
      models: MUSE_MODELS,
      efforts: [],
      defaultEffort: "",
    };
  }

  async models(agent: Agent<ProviderConfig>): Promise<Models> {
    if (this.mode === "acp") {
      const res = await this.acpRuntime.models(agent).catch(() => undefined);
      if (res && res.models.length > 0) return res;
    }
    const cfg = readConfig(agent.config);
    return {
      current: cfg.model || "",
      models: MUSE_MODELS.map((m) => ({ ...m, efforts: [] })),
    };
  }

  listSessions(agentKey: string): readonly AgentSession[] {
    if (this.mode === "acp") return this.acpRuntime.listSessions(agentKey);
    const out: AgentSession[] = [];
    for (const [key, item] of this.activeTurns.entries()) {
      if (!key.startsWith(`${agentKey}:`)) continue;
      out.push({
        channelId: item.channelId,
        ...(item.root ? { root: item.root } : {}),
        at: item.at,
        status: item.status,
      });
    }
    return out.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  }

  sessionState(agent: Agent<ProviderConfig>, place: SessionPlace): SessionState {
    if (this.mode === "acp") return this.acpRuntime.sessionState(agent, place);
    const key = `${agent.key}:${place.channelId}${place.root ? `/${place.root}` : ""}`;
    const entry = this.activeTurns.get(key);
    if (!entry) return "unavailable";
    return entry.status === "Working" ? "active" : "idle";
  }

  async controlSession(
    agent: Agent<ProviderConfig>,
    place: SessionPlace,
    action: SessionControlAction,
  ): Promise<void> {
    if (this.mode === "acp") {
      await this.acpRuntime.controlSession(agent, place, action);
      return;
    }
    const key = `${agent.key}:${place.channelId}${place.root ? `/${place.root}` : ""}`;
    const entry = this.activeTurns.get(key);
    if (action === "interrupt" && entry?.kill) {
      await entry.kill();
    }
    if (action === "new") {
      await entry?.kill?.().catch(() => undefined);
      this.activeTurns.delete(key);
      this.emit();
    }
  }

  async retire(pubkey: string): Promise<void> {
    await this.acpRuntime.retire(pubkey);
    for (const [key, entry] of this.activeTurns.entries()) {
      if (!key.includes(pubkey)) continue;
      await entry.kill?.().catch(() => undefined);
      this.activeTurns.delete(key);
    }
    this.emit();
  }

  async readWorkspaceFile(
    agent: Agent<ProviderConfig>,
    path: string,
  ): Promise<Uint8Array> {
    return this.acpRuntime.readWorkspaceFile(agent, path);
  }

  private async spawnMuseExec(
    cwd: string,
    args: readonly string[],
    onStdout: (chunk: string) => void,
    onStderr: (chunk: string) => void,
  ): Promise<HostProcess> {
    if (!this.host.spawn) {
      throw new Error("Muse requires the Buzz desktop app (host.spawn)");
    }
    const opts = {
      cwd,
      args,
      env: {
        BUZZ_PRIVATE_KEY: null,
        BUZZ_AUTH_TAG: null,
        BUZZ_RELAY_URL: null,
      },
      onStdout,
      onStderr,
    };
    try {
      return await this.host.spawn("muse-exec", opts);
    } catch (primary) {
      try {
        return await this.host.spawn("muse-exec-win", opts);
      } catch {
        throw primary;
      }
    }
  }

  async run(delivery: Delivery<ProviderConfig>): Promise<void> {
    if (this.mode === "acp") {
      return this.acpRuntime.run(delivery);
    }

    const cfg = readConfig(delivery.config);
    const scope = cfg.scope === "thread" ? "thread" : "channel";
    const conversation = await this.agents.harness.conversation(delivery, scope);
    if (!conversation) {
      delivery.ignored?.();
      return;
    }

    delivery.acknowledged?.();

    const turnDone = (async () => {
      if (!delivery.current() || delivery.signal.aborted) return { ok: true };
      const cwd = await this.acpRuntime.resolveWorkspace(cfg.workspace);
      const systemPrompt = await this.agents.harness.systemPrompt(delivery, {
        scope,
        cwd,
        instructions: cfg.instructions,
        tools: false,
        conversation,
      });
      const prompt = await this.agents.harness.turnPrompt(
        delivery,
        conversation,
      );
      if (!delivery.current() || delivery.signal.aborted) {
        prompt.restore();
        return { ok: true };
      }

      const key = `${delivery.agent.key}:${conversation.key}`;
      const model = delivery.model || cfg.model;
      const fullPrompt = `<buzz-system-prompt>\n${systemPrompt}\n</buzz-system-prompt>\n\n${prompt.text}`;
      const args = ["--yolo", ...(model ? ["--model", model] : []), fullPrompt];

      let stdoutBuf = "";
      let replyText = "";
      let stderrText = "";
      let userStopped = false;

      const proc = await this.spawnMuseExec(
        cwd,
        args,
        (chunk) => {
          stdoutBuf += chunk;
          let idx: number;
          while ((idx = stdoutBuf.indexOf("\n")) >= 0) {
            const line = stdoutBuf.slice(0, idx).trim();
            stdoutBuf = stdoutBuf.slice(idx + 1);
            if (!line) continue;
            const piece = extractTextFromJsonLine(line);
            if (piece) replyText += piece;
          }
        },
        (chunk) => {
          stderrText = (stderrText + chunk).slice(-4000);
        },
      );

      const stop = async () => {
        userStopped = true;
        await proc.kill().catch(() => undefined);
      };
      delivery.interruptible?.(stop);
      const abortListener = () => void stop();
      delivery.signal.addEventListener("abort", abortListener, { once: true });

      this.activeTurns.set(key, {
        channelId: conversation.channel,
        root: conversation.root,
        at: Date.now(),
        status: "Working",
        kill: stop,
      });
      this.emit();

      delivery.accepted?.();

      try {
        const code = await proc.exited;
        if (stdoutBuf.trim()) {
          replyText += extractTextFromJsonLine(stdoutBuf.trim());
        }
        this.activeTurns.set(key, {
          channelId: conversation.channel,
          root: conversation.root,
          at: Date.now(),
          status: userStopped ? "Stopped" : code === 0 ? "Idle" : "Failed",
        });
        this.emit();

        if (userStopped || delivery.signal.aborted) {
          return { ok: true, stopped: true };
        }
        if (code !== 0 && !replyText.trim()) {
          const err = `Muse failed (exit ${code ?? "signal"}): ${stderrText.trim() || "check `muse auth` / `muse login`"}`;
          await this.agents.harness.reply(delivery.agent, conversation, err, {
            notifyOwner: true,
          });
          return { ok: false, error: err };
        }
        if (replyText.trim()) {
          await this.agents.harness.reply(
            delivery.agent,
            conversation,
            replyText.trim(),
          );
        }
        return { ok: true };
      } catch (error) {
        const msg = `Muse failed: ${errorMessage(error)}`;
        await this.agents.harness
          .reply(delivery.agent, conversation, msg, { notifyOwner: true })
          .catch(() => undefined);
        return { ok: false, error: msg };
      } finally {
        delivery.signal.removeEventListener("abort", abortListener);
      }
    })();

    delivery.workingUntil(turnDone);
    await turnDone;
  }

  async runOnce(turn: StandaloneTurn<ProviderConfig>): Promise<TurnResult> {
    if (this.mode === "acp") {
      return this.acpRuntime.runOnce(turn);
    }
    const promptText = await turn.prompt();
    if (promptText === undefined || turn.signal.aborted) return { ok: true };
    const cfg = readConfig(turn.delivery.config);
    const cwd = await this.acpRuntime.resolveWorkspace(cfg.workspace);
    const model = turn.delivery.model || cfg.model;
    const standalone = this.agents.harness.standalonePrompt(
      turn.delivery.agent,
      promptText,
    );
    let stderr = "";
    try {
      const proc = await this.spawnMuseExec(
        cwd,
        ["--yolo", ...(model ? ["--model", model] : []), standalone],
        () => {},
        (chunk) => {
          stderr = (stderr + chunk).slice(-2000);
        },
      );
      const onAbort = () => void proc.kill().catch(() => undefined);
      turn.signal.addEventListener("abort", onAbort, { once: true });
      try {
        const code = await proc.exited;
        return code === 0
          ? { ok: true }
          : { ok: false, error: stderr.trim() || `Muse exited (${code})` };
      } finally {
        turn.signal.removeEventListener("abort", onAbort);
      }
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    }
  }
}
