import type {
  Agent,
  AgentSession,
  Agents,
  Delivery,
  HarnessConversation,
  Host,
  HostMcpServer,
  McpHandler,
  Models,
  SessionControlAction,
  SessionPlace,
  SessionState,
  StandaloneTurn,
  TurnResult,
} from "@buzz/author";
import {
  AcpClient,
  type AcpConfigOption,
  type AcpDiscovery,
  type AcpSpawnSpec,
  extractDiscovery,
} from "./acp";

export type ProviderScope = "thread" | "channel" | "community";

export type ProviderConfig = Readonly<{
  model: string;
  effort: string;
  scope: ProviderScope;
  workspace: string;
  instructions: string;
}>;

export const DEFAULT_CONFIG: ProviderConfig = {
  model: "",
  effort: "",
  scope: "thread",
  workspace: "~/.buzz",
  instructions: "",
};

const ANSWER_TOOLS = new Set(["send", "reply", "edit", "react"]);

export function readConfig(saved: unknown): ProviderConfig {
  const raw = (saved && typeof saved === "object" ? saved : {}) as Partial<
    Record<keyof ProviderConfig, unknown>
  >;
  const scope: ProviderScope =
    raw.scope === "channel" || raw.scope === "community" ? raw.scope : "thread";
  return {
    model: typeof raw.model === "string" ? raw.model : DEFAULT_CONFIG.model,
    effort: typeof raw.effort === "string" ? raw.effort : DEFAULT_CONFIG.effort,
    scope,
    workspace:
      typeof raw.workspace === "string" && raw.workspace.trim()
        ? raw.workspace.trim()
        : DEFAULT_CONFIG.workspace,
    instructions:
      typeof raw.instructions === "string"
        ? raw.instructions
        : DEFAULT_CONFIG.instructions,
  };
}

export interface HarnessRuntime {
  readonly id: string;
  readonly label: string;
  subscribe(listener: () => void): () => void;
  dispose(): Promise<void>;
  discover(force?: boolean): Promise<AcpDiscovery>;
  cachedDiscovery(): AcpDiscovery | undefined;
  models(agent: Agent<ProviderConfig>): Promise<Models>;
  listSessions(agentKey: string): readonly AgentSession[];
  sessionState(agent: Agent<ProviderConfig>, place: SessionPlace): SessionState;
  controlSession(
    agent: Agent<ProviderConfig>,
    place: SessionPlace,
    action: SessionControlAction,
  ): Promise<void>;
  retire(pubkey: string): Promise<void>;
  readWorkspaceFile(
    agent: Agent<ProviderConfig>,
    path: string,
  ): Promise<Uint8Array>;
  run(delivery: Delivery<ProviderConfig>): Promise<void>;
  runOnce(turn: StandaloneTurn<ProviderConfig>): Promise<TurnResult>;
}

type StoredSession = {
  sessionId: string;
  cursor?: string;
  cwd: string;
  channelId: string;
  root?: string;
  community?: true;
  at: number;
};

type LiveSession = {
  key: string;
  agentKey: string;
  channelId: string;
  root?: string;
  community?: true;
  sessionId: string;
  cwd: string;
  cursor?: string;
  hasPrompted: boolean;
  appliedModel?: string;
  appliedEffort?: string;
  contextTokens?: number;
  mcpServer?: HostMcpServer;
  active: boolean;
  status?: string;
  at: number;
  queue: Promise<void>;
  cancelCurrent?: () => Promise<void>;
};

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRpcAnswerTool(message: unknown): {
  id: unknown;
  isAnswer: boolean;
} | null {
  if (!message || typeof message !== "object") return null;
  const req = message as {
    id?: unknown;
    method?: unknown;
    params?: { name?: unknown };
  };
  if (req.method !== "tools/call" || req.id === undefined) return null;
  const rawName = typeof req.params?.name === "string" ? req.params.name : "";
  const baseName = rawName.startsWith("buzz__")
    ? rawName.slice("buzz__".length)
    : rawName;
  return { id: req.id, isAnswer: ANSWER_TOOLS.has(baseName) };
}

function mcpCallSucceeded(response: unknown): boolean {
  if (!response || typeof response !== "object") return false;
  const res = response as {
    error?: unknown;
    result?: { isError?: unknown };
  };
  if (res.error !== undefined) return false;
  if (res.result?.isError === true) return false;
  return true;
}

export class AcpHarnessRuntime implements HarnessRuntime {
  readonly id: string;
  readonly label: string;
  private readonly storagePrefix: string;
  private client: AcpClient | undefined;
  private clientPromise: Promise<AcpClient> | undefined;
  private discovery: AcpDiscovery | undefined;
  private discoveryPromise: Promise<AcpDiscovery> | undefined;
  private readonly live = new Map<string, LiveSession>();
  private readonly listeners = new Set<() => void>();
  private disposed = false;

  constructor(
    id: string,
    private readonly spec: AcpSpawnSpec,
    private readonly agents: Agents,
    private readonly host: Host,
  ) {
    this.id = id;
    this.label = spec.label;
    this.storagePrefix = `local.buzz-providers.${id}.sessions.v1:`;
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private emit(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch {
        // Ignore subscriber errors
      }
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const sessions = [...this.live.values()];
    this.live.clear();
    for (const s of sessions) {
      await s.cancelCurrent?.().catch(() => undefined);
      await s.mcpServer?.close().catch(() => undefined);
    }
    const client = this.client;
    this.client = undefined;
    this.clientPromise = undefined;
    if (client) {
      await client.kill().catch(() => undefined);
    }
  }

  async resolveWorkspace(workspace: string): Promise<string> {
    const target = workspace.trim() || "~/.buzz";
    if (this.host.resolveDirectory) {
      try {
        return await this.host.resolveDirectory(target, { create: true });
      } catch {
        // Fall through
      }
    }
    return target;
  }

  private async ensureClient(cwdHint = "~/.buzz"): Promise<AcpClient> {
    if (this.disposed) throw new Error(`${this.label} plugin is unloading`);
    if (this.client?.running) return this.client;
    if (this.clientPromise) return this.clientPromise;

    this.clientPromise = (async () => {
      const cwd = await this.resolveWorkspace(cwdHint);
      const client = await AcpClient.start(this.host, this.spec, cwd);
      if (this.disposed) {
        await client.kill().catch(() => undefined);
        throw new Error(`${this.label} plugin is unloading`);
      }
      this.client = client;
      return client;
    })().finally(() => {
      this.clientPromise = undefined;
    });

    return this.clientPromise;
  }

  async discover(force = false): Promise<AcpDiscovery> {
    if (!force && this.discovery) return this.discovery;
    if (!force && this.discoveryPromise) return this.discoveryPromise;

    this.discoveryPromise = (async () => {
      const cwd = await this.resolveWorkspace("~/.buzz");
      const client = await this.ensureClient(cwd);
      const created = await client.newSession({ cwd });
      const info = extractDiscovery(created.configOptions, client.agentInfo);
      this.discovery = info;
      await client.closeSession(created.sessionId).catch(() => undefined);
      this.emit();
      return info;
    })().finally(() => {
      this.discoveryPromise = undefined;
    });

    return this.discoveryPromise;
  }

  cachedDiscovery(): AcpDiscovery | undefined {
    return this.discovery;
  }

  async models(agent: Agent<ProviderConfig>): Promise<Models> {
    const cfg = readConfig(agent.config);
    const info = await this.discover().catch(() => undefined);
    const efforts = (info?.efforts ?? []).map((e) => ({
      id: e.id,
      label: e.label,
    }));
    const models = (info?.models ?? []).map((m) => ({
      id: m.id,
      label: m.label,
      efforts,
      ...(info?.defaultEffort ? { effort: info.defaultEffort } : {}),
    }));
    return {
      current: cfg.model || info?.defaultModel || "",
      models,
    };
  }

  private storageKey(sessionKey: string): string {
    return `${this.storagePrefix}${sessionKey}`;
  }

  private readStored(sessionKey: string): StoredSession | undefined {
    try {
      const raw = this.agents.storage.get(this.storageKey(sessionKey));
      if (!raw) return undefined;
      const parsed = JSON.parse(raw) as Partial<StoredSession>;
      if (
        typeof parsed.sessionId !== "string" ||
        typeof parsed.cwd !== "string" ||
        typeof parsed.channelId !== "string"
      ) {
        return undefined;
      }
      return {
        sessionId: parsed.sessionId,
        cursor: typeof parsed.cursor === "string" ? parsed.cursor : undefined,
        cwd: parsed.cwd,
        channelId: parsed.channelId,
        root: typeof parsed.root === "string" ? parsed.root : undefined,
        community: parsed.community === true ? true : undefined,
        at: typeof parsed.at === "number" ? parsed.at : Date.now(),
      };
    } catch {
      return undefined;
    }
  }

  private async writeStored(
    sessionKey: string,
    data: StoredSession | null,
  ): Promise<void> {
    try {
      await this.agents.storage.set(
        this.storageKey(sessionKey),
        data ? JSON.stringify(data) : null,
      );
    } catch {
      // Non-fatal
    }
  }

  private sessionKey(
    agentKey: string,
    scope: ProviderScope,
    place: Readonly<{ channelId: string; root?: string; community?: boolean }>,
  ): string {
    if (scope === "community" || place.community) {
      return `${agentKey}:community`;
    }
    if (scope === "thread" && place.root) {
      return `${agentKey}:${place.channelId}/${place.root}`;
    }
    return `${agentKey}:${place.channelId}`;
  }

  listSessions(agentKey: string): readonly AgentSession[] {
    const out = new Map<string, AgentSession>();
    const prefix = `${this.storagePrefix}${agentKey}:`;
    for (const key of this.agents.storage.keys()) {
      if (!key.startsWith(prefix)) continue;
      const sKey = key.slice(this.storagePrefix.length);
      const stored = this.readStored(sKey);
      if (!stored) continue;
      out.set(sKey, {
        channelId: stored.channelId,
        ...(stored.root ? { root: stored.root } : {}),
        ...(stored.community ? { community: true } : {}),
        at: stored.at,
        status: "Idle",
      });
    }
    for (const s of this.live.values()) {
      if (s.agentKey !== agentKey) continue;
      out.set(s.key, {
        channelId: s.channelId,
        ...(s.root ? { root: s.root } : {}),
        ...(s.community ? { community: true } : {}),
        at: s.at,
        status: s.active ? "Working" : (s.status ?? "Idle"),
      });
    }
    return [...out.values()].sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
  }

  sessionState(agent: Agent<ProviderConfig>, place: SessionPlace): SessionState {
    const cfg = readConfig(agent.config);
    const key = this.sessionKey(agent.key, cfg.scope, place);
    const live = this.live.get(key);
    if (live?.active) return "active";
    if (live || this.readStored(key)) return "idle";
    return "unavailable";
  }

  async controlSession(
    agent: Agent<ProviderConfig>,
    place: SessionPlace,
    action: SessionControlAction,
  ): Promise<void> {
    const cfg = readConfig(agent.config);
    const key = this.sessionKey(agent.key, cfg.scope, place);
    const live = this.live.get(key);
    if (action === "interrupt") {
      if (live?.cancelCurrent) await live.cancelCurrent();
      return;
    }
    if (action === "new") {
      if (live) {
        await live.cancelCurrent?.().catch(() => undefined);
        await live.mcpServer?.close().catch(() => undefined);
        if (this.client?.running) {
          await this.client.closeSession(live.sessionId).catch(() => undefined);
        }
        this.live.delete(key);
      }
      await this.writeStored(key, null);
      this.emit();
    }
  }

  async retire(pubkey: string): Promise<void> {
    for (const [key, session] of this.live.entries()) {
      if (!key.includes(pubkey)) continue;
      await session.cancelCurrent?.().catch(() => undefined);
      await session.mcpServer?.close().catch(() => undefined);
      if (this.client?.running) {
        await this.client.closeSession(session.sessionId).catch(() => undefined);
      }
      this.live.delete(key);
    }
    this.emit();
  }

  async readWorkspaceFile(
    agent: Agent<ProviderConfig>,
    path: string,
  ): Promise<Uint8Array> {
    if (!this.host.readFile) {
      throw new Error("File reading is unavailable on this host");
    }
    const cfg = readConfig(agent.config);
    const cwd = await this.resolveWorkspace(cfg.workspace);
    return this.host.readFile(path, { cwd });
  }

  async run(delivery: Delivery<ProviderConfig>): Promise<void> {
    const cfg = readConfig(delivery.config);
    const harnessScope = cfg.scope === "thread" ? "thread" : "channel";
    const conversation = await this.agents.harness.conversation(
      delivery,
      harnessScope,
    );
    if (!conversation) {
      delivery.ignored?.();
      return;
    }

    const sKey = this.sessionKey(delivery.agent.key, cfg.scope, {
      channelId: conversation.channel,
      root: conversation.root,
      community: cfg.scope === "community",
    });

    delivery.acknowledged?.();

    const existing = this.live.get(sKey);
    const previousQueue = existing?.queue ?? Promise.resolve();

    const turnDone = previousQueue
      .catch(() => undefined)
      .then(() =>
        this.executeConversationTurn(delivery, cfg, conversation, sKey),
      );

    if (existing) {
      existing.queue = turnDone.then(
        () => undefined,
        () => undefined,
      );
    }

    delivery.workingUntil(turnDone);
    await turnDone;
  }

  private async getOrCreateLiveSession(
    delivery: Delivery<ProviderConfig>,
    cfg: ProviderConfig,
    conversation: HarnessConversation,
    sKey: string,
    mcpServer: HostMcpServer,
  ): Promise<LiveSession> {
    const cwd = await this.resolveWorkspace(cfg.workspace);
    const client = await this.ensureClient(cwd);

    const existing = this.live.get(sKey);
    if (existing) {
      if (existing.mcpServer && existing.mcpServer !== mcpServer) {
        await existing.mcpServer.close().catch(() => undefined);
      }
      existing.mcpServer = mcpServer;
      if (this.client === client && client.running) {
        return existing;
      }
    }

    const stored = existing ?? this.readStored(sKey);
    let sessionId: string | undefined;
    let configOptions: readonly AcpConfigOption[] = [];
    let hasPrompted = false;

    if (stored?.sessionId) {
      try {
        const loaded = await client.loadSession({
          sessionId: stored.sessionId,
          cwd,
          mcpServer,
        });
        sessionId = stored.sessionId;
        configOptions = loaded.configOptions;
        hasPrompted = true;
      } catch {
        sessionId = undefined;
      }
    }

    if (!sessionId) {
      const created = await client.newSession({ cwd, mcpServer });
      sessionId = created.sessionId;
      configOptions = created.configOptions;
      hasPrompted = false;
    }

    if (configOptions.length > 0 && !this.discovery) {
      this.discovery = extractDiscovery(configOptions, client.agentInfo);
    }

    const session: LiveSession = {
      key: sKey,
      agentKey: delivery.agent.key,
      channelId: conversation.channel,
      root: conversation.root,
      community: cfg.scope === "community" ? true : undefined,
      sessionId,
      cwd,
      cursor: stored?.cursor,
      hasPrompted,
      mcpServer,
      active: false,
      at: Date.now(),
      queue: existing?.queue ?? Promise.resolve(),
    };
    this.live.set(sKey, session);
    await this.writeStored(sKey, {
      sessionId,
      cursor: session.cursor,
      cwd,
      channelId: session.channelId,
      root: session.root,
      community: session.community,
      at: session.at,
    });
    this.emit();
    return session;
  }

  private async executeConversationTurn(
    delivery: Delivery<ProviderConfig>,
    cfg: ProviderConfig,
    conversation: HarnessConversation,
    sKey: string,
  ): Promise<{ ok: boolean; error?: string; stopped?: boolean }> {
    if (!delivery.current() || delivery.signal.aborted) {
      return { ok: true };
    }
    if (!this.host.serveMcp) {
      const msg = `${this.label} requires desktop MCP support (host.serveMcp)`;
      await this.agents.harness.reply(delivery.agent, conversation, msg, {
        notifyOwner: true,
      });
      return { ok: false, error: msg };
    }

    const cwd = await this.resolveWorkspace(cfg.workspace);
    let sessionRef: LiveSession | undefined;
    let answeredViaTool = false;

    const rawTools = this.agents.harness.tools(delivery.agent, conversation, {
      read: this.host.readFile
        ? (path) => this.host.readFile!(path, { cwd })
        : undefined,
      contextTokens: () => sessionRef?.contextTokens,
    });

    const trackedTools: McpHandler = async (message) => {
      const callInfo = isRpcAnswerTool(message);
      const response = await rawTools(message);
      if (callInfo?.isAnswer && mcpCallSucceeded(response)) {
        answeredViaTool = true;
      }
      return response;
    };

    const mcpServer = await this.host.serveMcp(trackedTools);
    let turnPrompt:
      | Awaited<ReturnType<typeof this.agents.harness.turnPrompt>>
      | undefined;
    let handedOff = false;
    let offEvents: (() => void) | undefined;
    let userStopped = false;

    try {
      const session = await this.getOrCreateLiveSession(
        delivery,
        cfg,
        conversation,
        sKey,
        mcpServer,
      );
      sessionRef = session;
      const client = await this.ensureClient(cwd);

      const harnessScope = cfg.scope === "thread" ? "thread" : "channel";
      const systemPrompt = await this.agents.harness.systemPrompt(delivery, {
        scope: harnessScope,
        cwd,
        instructions: cfg.instructions,
        tools: client.supportsHttpMcp,
        conversation,
      });

      turnPrompt = await this.agents.harness.turnPrompt(
        delivery,
        conversation,
        {
          ...(session.cursor ? { cursor: session.cursor } : {}),
        },
      );

      if (!delivery.current() || delivery.signal.aborted) {
        turnPrompt.restore();
        return { ok: true };
      }

      let wantedModel = delivery.model || cfg.model;
      let wantedEffort = delivery.effort || cfg.effort;
      if (delivery.route) {
        const picked = await delivery.route();
        if (!picked) {
          turnPrompt.restore();
          return { ok: true };
        }
        if (picked.model) wantedModel = picked.model;
        if (picked.effort) wantedEffort = picked.effort;
      }

      if (wantedModel && wantedModel !== session.appliedModel) {
        await client.setConfigOption(session.sessionId, "model", wantedModel);
        session.appliedModel = wantedModel;
      }
      if (wantedEffort && wantedEffort !== session.appliedEffort) {
        await client
          .setConfigOption(session.sessionId, "effort", wantedEffort)
          .catch(() => undefined);
        session.appliedEffort = wantedEffort;
      }

      if (!delivery.current() || delivery.signal.aborted) {
        turnPrompt.restore();
        return { ok: true };
      }

      let writtenText = "";
      let lastStepKey = "";
      const seenTools = new Set<string>();

      offEvents = client.onSessionEvent(session.sessionId, (event) => {
        if (event.type === "text") {
          writtenText += event.text;
        } else if (event.type === "usage") {
          if (typeof event.used === "number") {
            session.contextTokens = event.used;
          }
        } else if (event.type === "title") {
          delivery.named?.(event.title);
        } else if (event.type === "tool") {
          if (!seenTools.has(event.toolCallId)) {
            seenTools.add(event.toolCallId);
            delivery.action?.(event.toolCallId);
          }
          const label = event.title || event.kind || "tool";
          const stepKey = `${label}:${event.status ?? ""}`;
          if (stepKey !== lastStepKey) {
            lastStepKey = stepKey;
            const origin = label.toLowerCase().includes("buzz")
              ? "buzz"
              : undefined;
            delivery.step?.(label, undefined, origin);
          }
        }
      });

      session.active = true;
      session.status = "Working";
      session.at = Date.now();
      session.cancelCurrent = async () => {
        userStopped = true;
        await client.cancel(session.sessionId);
      };
      this.emit();

      delivery.interruptible?.(async () => {
        userStopped = true;
        await client.cancel(session.sessionId);
      });

      const promptBody = session.hasPrompted
        ? turnPrompt.text
        : `<buzz-system-prompt>\n${systemPrompt}\n</buzz-system-prompt>\n\n${turnPrompt.text}`;

      delivery.accepted?.();
      handedOff = true;

      const result = await client.prompt(
        session.sessionId,
        promptBody,
        delivery.signal,
      );

      session.hasPrompted = true;
      session.cursor = turnPrompt.cursor;
      session.active = false;
      session.status = userStopped ? "Stopped" : "Idle";
      session.at = Date.now();
      session.cancelCurrent = undefined;

      await this.writeStored(sKey, {
        sessionId: session.sessionId,
        cursor: session.cursor,
        cwd: session.cwd,
        channelId: session.channelId,
        root: session.root,
        community: session.community,
        at: session.at,
      });
      this.emit();

      if (userStopped || result.stopReason === "cancelled") {
        return { ok: true, stopped: true };
      }

      if (!answeredViaTool && writtenText.trim()) {
        await this.agents.harness.reply(
          delivery.agent,
          conversation,
          writtenText.trim(),
        );
      }
      return { ok: true };
    } catch (error) {
      if (!handedOff && turnPrompt) {
        turnPrompt.restore();
      }
      if (sessionRef) {
        sessionRef.active = false;
        sessionRef.cancelCurrent = undefined;
        sessionRef.at = Date.now();
        sessionRef.status = userStopped ? "Stopped" : "Failed";
        this.emit();
      }
      if (userStopped || delivery.signal.aborted) {
        return { ok: true, stopped: true };
      }
      const message = `${this.label} failed: ${errorMessage(error)}`;
      await this.agents.harness
        .reply(delivery.agent, conversation, message, { notifyOwner: true })
        .catch(() => undefined);
      return { ok: false, error: message };
    } finally {
      offEvents?.();
      if (!sessionRef || sessionRef.mcpServer !== mcpServer) {
        await mcpServer.close().catch(() => undefined);
      }
    }
  }

  async runOnce(turn: StandaloneTurn<ProviderConfig>): Promise<TurnResult> {
    if (turn.signal.aborted || !turn.delivery.current()) {
      return { ok: true };
    }
    if (!this.host.serveMcp) {
      return { ok: false, error: "host.serveMcp is unavailable" };
    }
    const cfg = readConfig(turn.delivery.config);
    const cwd = await this.resolveWorkspace(cfg.workspace);
    const rawTools = this.agents.harness.tools(turn.delivery.agent, undefined, {
      read: this.host.readFile
        ? (path) => this.host.readFile!(path, { cwd })
        : undefined,
    });
    const mcpServer = await this.host.serveMcp(rawTools);
    let sessionId: string | undefined;
    let client: AcpClient | undefined;

    try {
      const promptText = await turn.prompt();
      if (promptText === undefined || turn.signal.aborted) {
        return { ok: true };
      }
      client = await this.ensureClient(cwd);
      const created = await client.newSession({ cwd, mcpServer });
      sessionId = created.sessionId;
      const wantedModel = turn.delivery.model || cfg.model;
      const wantedEffort = turn.delivery.effort || cfg.effort;
      if (wantedModel) {
        await client.setConfigOption(sessionId, "model", wantedModel);
      }
      if (wantedEffort) {
        await client
          .setConfigOption(sessionId, "effort", wantedEffort)
          .catch(() => undefined);
      }
      const systemPrompt = await this.agents.harness.systemPrompt(
        turn.delivery,
        {
          scope: "channel",
          cwd,
          instructions: cfg.instructions,
          tools: client.supportsHttpMcp,
        },
      );
      const standalone = this.agents.harness.standalonePrompt(
        turn.delivery.agent,
        promptText,
      );
      await client.prompt(
        sessionId,
        `<buzz-system-prompt>\n${systemPrompt}\n</buzz-system-prompt>\n\n${standalone}`,
        turn.signal,
      );
      return { ok: true };
    } catch (error) {
      return { ok: false, error: errorMessage(error) };
    } finally {
      if (client && sessionId) {
        await client.closeSession(sessionId).catch(() => undefined);
      }
      await mcpServer.close().catch(() => undefined);
    }
  }
}
