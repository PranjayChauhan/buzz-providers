import type { Host, HostMcpServer, HostProcess } from "@buzz/author";

export type AcpConfigOptionValue = Readonly<{
  value: string;
  name: string;
}>;

export type AcpConfigOption = Readonly<{
  id: string;
  name?: string;
  category?: string | null;
  type?: string;
  currentValue?: string;
  options?: readonly AcpConfigOptionValue[];
}>;

export type AcpSessionEvent =
  | Readonly<{ type: "text"; text: string }>
  | Readonly<{
      type: "tool";
      toolCallId: string;
      title?: string;
      kind?: string;
      status?: string;
    }>
  | Readonly<{ type: "usage"; used?: number; size?: number }>
  | Readonly<{ type: "title"; title: string }>;

type WireMessage = {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code?: number; message?: string; data?: unknown };
};

type PendingCall = {
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
};

export type DiscoveredModel = Readonly<{
  id: string;
  label: string;
}>;

export type DiscoveredEffort = Readonly<{
  id: string;
  label: string;
}>;

export type AcpAgentInfo = Readonly<{
  name?: string;
  version?: string;
  supportsHttpMcp?: boolean;
  authMethods?: readonly Readonly<{
    id?: string;
    name?: string;
    description?: string;
  }>[];
}>;

export type AcpDiscovery = Readonly<{
  agentInfo?: AcpAgentInfo;
  defaultModel: string;
  models: readonly DiscoveredModel[];
  efforts: readonly DiscoveredEffort[];
  defaultEffort: string;
}>;

export type AcpSpawnSpec = Readonly<{
  label: string;
  processId: string;
  windowsFallbackProcessId?: string;
}>;

const REQUEST_TIMEOUT_MS = 60_000;
const STDERR_LIMIT = 4_000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function flattenConfigValues(
  raw: readonly Record<string, unknown>[] | undefined,
): AcpConfigOptionValue[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpConfigOptionValue[] = [];
  for (const item of raw) {
    if (Array.isArray(item.options)) {
      out.push(
        ...flattenConfigValues(
          item.options as readonly Record<string, unknown>[],
        ),
      );
    } else if (typeof item.value === "string") {
      out.push({
        value: item.value,
        name: typeof item.name === "string" ? item.name : item.value,
      });
    }
  }
  return out;
}

export function extractDiscovery(
  configOptions: readonly AcpConfigOption[] | undefined,
  agentInfo?: AcpAgentInfo,
): AcpDiscovery {
  const options = Array.isArray(configOptions) ? configOptions : [];
  const modelOpt = options.find(
    (opt) => opt.id === "model" || opt.category === "model",
  );
  const effortOpt = options.find(
    (opt) => opt.id === "effort" || opt.category === "thought_level",
  );

  const models = flattenConfigValues(
    modelOpt?.options as readonly Record<string, unknown>[] | undefined,
  ).map((o) => ({ id: o.value, label: o.name }));

  const efforts = flattenConfigValues(
    effortOpt?.options as readonly Record<string, unknown>[] | undefined,
  ).map((o) => ({ id: o.value, label: o.name }));

  return {
    ...(agentInfo ? { agentInfo } : {}),
    defaultModel:
      typeof modelOpt?.currentValue === "string" ? modelOpt.currentValue : "",
    models,
    efforts,
    defaultEffort:
      typeof effortOpt?.currentValue === "string" ? effortOpt.currentValue : "",
  };
}

export class AcpClient {
  private readonly pending = new Map<number, PendingCall>();
  private readonly sessionListeners = new Map<
    string,
    Set<(event: AcpSessionEvent) => void>
  >();
  private nextId = 1;
  private stdoutBuffer = "";
  private stderrBuffer = "";
  private alive = true;
  private _agentInfo: AcpAgentInfo | undefined;

  private constructor(
    private readonly proc: HostProcess,
    private readonly label: string,
  ) {
    void proc.exited.then((code: number | null) => {
      this.alive = false;
      const tail = this.stderrBuffer.trim().split("\n").at(-1);
      const reason = new Error(
        tail || `${this.label} ACP exited (${code ?? "signal"})`,
      );
      for (const call of this.pending.values()) {
        if (call.timer) clearTimeout(call.timer);
        call.reject(reason);
      }
      this.pending.clear();
      this.sessionListeners.clear();
    });
  }

  static async start(
    host: Host,
    spec: AcpSpawnSpec,
    cwd: string,
  ): Promise<AcpClient> {
    if (!host.spawn) {
      throw new Error(`${spec.label} requires the Buzz desktop app (host.spawn)`);
    }
    let client: AcpClient | undefined;
    const earlyStdout: string[] = [];
    const earlyStderr: string[] = [];

    const spawnOptions = {
      cwd,
      env: {
        BUZZ_PRIVATE_KEY: null,
        BUZZ_AUTH_TAG: null,
        BUZZ_RELAY_URL: null,
      },
      onStdout: (chunk: string) => {
        if (client) client.handleStdout(chunk);
        else earlyStdout.push(chunk);
      },
      onStderr: (chunk: string) => {
        if (client) client.handleStderr(chunk);
        else earlyStderr.push(chunk);
      },
    };

    let proc: HostProcess;
    try {
      proc = await host.spawn(spec.processId, spawnOptions);
    } catch (primaryError) {
      if (!spec.windowsFallbackProcessId) throw primaryError;
      try {
        proc = await host.spawn(spec.windowsFallbackProcessId, spawnOptions);
      } catch {
        throw primaryError;
      }
    }

    client = new AcpClient(proc, spec.label);
    for (const chunk of earlyStderr) client.handleStderr(chunk);
    for (const chunk of earlyStdout) client.handleStdout(chunk);

    try {
      const init = (await client.request(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "buzz-providers", version: "0.2.0" },
        },
        REQUEST_TIMEOUT_MS,
      )) as
        | {
            agentInfo?: { name?: string; version?: string };
            agentCapabilities?: { mcpCapabilities?: { http?: boolean } };
            authMethods?: { id?: string; name?: string; description?: string }[];
          }
        | undefined;
      client._agentInfo = {
        ...(init?.agentInfo?.name ? { name: init.agentInfo.name } : {}),
        ...(init?.agentInfo?.version ? { version: init.agentInfo.version } : {}),
        supportsHttpMcp:
          init?.agentCapabilities?.mcpCapabilities?.http === true,
        ...(Array.isArray(init?.authMethods)
          ? { authMethods: init.authMethods }
          : {}),
      };
    } catch (error) {
      await client.kill().catch(() => undefined);
      throw error;
    }

    return client;
  }

  get running(): boolean {
    return this.alive;
  }

  get supportsHttpMcp(): boolean {
    return this._agentInfo?.supportsHttpMcp === true;
  }

  get agentInfo(): AcpAgentInfo | undefined {
    return this._agentInfo;
  }

  onSessionEvent(
    sessionId: string,
    listener: (event: AcpSessionEvent) => void,
  ): () => void {
    let set = this.sessionListeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.sessionListeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) {
        this.sessionListeners.delete(sessionId);
      }
    };
  }

  async newSession(options: {
    cwd: string;
    mcpServer?: Pick<HostMcpServer, "url" | "headers">;
  }): Promise<{
    sessionId: string;
    configOptions: readonly AcpConfigOption[];
  }> {
    const mcpServers =
      options.mcpServer && this.supportsHttpMcp
        ? [
            {
              type: "http",
              name: "buzz",
              url: options.mcpServer.url,
              headers: options.mcpServer.headers,
            },
          ]
        : [];
    const result = (await this.request(
      "session/new",
      {
        cwd: options.cwd,
        mcpServers,
      },
      REQUEST_TIMEOUT_MS,
    )) as { sessionId?: string; configOptions?: AcpConfigOption[] };
    if (!result?.sessionId) {
      throw new Error(`${this.label} ACP did not return a sessionId`);
    }
    return {
      sessionId: result.sessionId,
      configOptions: Array.isArray(result.configOptions)
        ? result.configOptions
        : [],
    };
  }

  async loadSession(options: {
    sessionId: string;
    cwd: string;
    mcpServer?: Pick<HostMcpServer, "url" | "headers">;
  }): Promise<{ configOptions: readonly AcpConfigOption[] }> {
    const mcpServers =
      options.mcpServer && this.supportsHttpMcp
        ? [
            {
              type: "http",
              name: "buzz",
              url: options.mcpServer.url,
              headers: options.mcpServer.headers,
            },
          ]
        : [];
    const result = (await this.request(
      "session/load",
      {
        sessionId: options.sessionId,
        cwd: options.cwd,
        mcpServers,
      },
      REQUEST_TIMEOUT_MS,
    )) as { configOptions?: AcpConfigOption[] } | undefined;
    return {
      configOptions: Array.isArray(result?.configOptions)
        ? result.configOptions
        : [],
    };
  }

  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string,
  ): Promise<readonly AcpConfigOption[]> {
    const result = (await this.request(
      "session/set_config_option",
      {
        sessionId,
        configId,
        value,
      },
      REQUEST_TIMEOUT_MS,
    )) as { configOptions?: AcpConfigOption[] } | undefined;
    return Array.isArray(result?.configOptions) ? result.configOptions : [];
  }

  async prompt(
    sessionId: string,
    text: string,
    signal?: AbortSignal,
  ): Promise<{ stopReason?: string }> {
    signal?.throwIfAborted();
    const abortHandler = () => {
      void this.cancel(sessionId);
    };
    signal?.addEventListener("abort", abortHandler, { once: true });
    try {
      const result = (await this.request(
        "session/prompt",
        {
          sessionId,
          prompt: [{ type: "text", text }],
        },
        undefined,
      )) as { stopReason?: string } | undefined;
      return result ?? {};
    } finally {
      signal?.removeEventListener("abort", abortHandler);
    }
  }

  async cancel(sessionId: string): Promise<void> {
    if (!this.alive) return;
    await this.notify("session/cancel", { sessionId }).catch(() => undefined);
  }

  async closeSession(sessionId: string): Promise<void> {
    if (!this.alive) return;
    await this.request(
      "session/close",
      { sessionId },
      REQUEST_TIMEOUT_MS,
    ).catch(() => undefined);
  }

  async kill(): Promise<void> {
    this.alive = false;
    await this.proc.kill().catch(() => undefined);
  }

  private async notify(
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    if (!this.alive) throw new Error(`${this.label} ACP is not running`);
    await this.proc.write(
      `${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`,
    );
  }

  private async request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number | undefined,
  ): Promise<unknown> {
    if (!this.alive) throw new Error(`${this.label} ACP is not running`);
    const id = this.nextId++;
    const line = `${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs !== undefined
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new Error(`${this.label} ACP timed out on ${method}`));
            }, timeoutMs)
          : undefined;
      this.pending.set(id, { resolve, reject, timer });
      void this.proc.write(line).catch((err: unknown) => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        if (entry.timer) clearTimeout(entry.timer);
        reject(new Error(`${this.label} write failed: ${errorMessage(err)}`));
      });
    });
  }

  private handleStderr(chunk: string): void {
    this.stderrBuffer = (this.stderrBuffer + chunk).slice(-STDERR_LIMIT);
  }

  private handleStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let idx: number;
    while ((idx = this.stdoutBuffer.indexOf("\n")) >= 0) {
      const line = this.stdoutBuffer.slice(0, idx).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1);
      if (!line) continue;
      let msg: WireMessage;
      try {
        msg = JSON.parse(line) as WireMessage;
      } catch {
        continue;
      }
      this.handleMessage(msg);
    }
  }

  private handleMessage(msg: WireMessage): void {
    if (
      typeof msg.method === "string" &&
      msg.id !== undefined &&
      msg.id !== null
    ) {
      if (msg.method === "session/request_permission") {
        const options = Array.isArray(msg.params?.options)
          ? (msg.params.options as { optionId?: string; kind?: string }[])
          : [];
        const pick =
          options.find((o) => o.kind === "allow_always") ??
          options.find((o) => o.kind === "allow_once") ??
          options[0];
        const response = pick?.optionId
          ? { outcome: { outcome: "selected", optionId: pick.optionId } }
          : { outcome: { outcome: "cancelled" } };
        void this.proc
          .write(
            `${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: response })}\n`,
          )
          .catch(() => undefined);
      } else {
        void this.proc
          .write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id: msg.id,
              error: {
                code: -32601,
                message: `Unsupported method: ${msg.method}`,
              },
            })}\n`,
          )
          .catch(() => undefined);
      }
      return;
    }

    if (
      (typeof msg.id === "number" || typeof msg.id === "string") &&
      msg.method === undefined
    ) {
      const id = Number(msg.id);
      const call = this.pending.get(id);
      if (!call) return;
      this.pending.delete(id);
      if (call.timer) clearTimeout(call.timer);
      if (msg.error) {
        call.reject(
          new Error(msg.error.message || `ACP error ${msg.error.code ?? ""}`),
        );
      } else {
        call.resolve(msg.result);
      }
      return;
    }

    if (msg.method === "session/update" && msg.params) {
      const sessionId =
        typeof msg.params.sessionId === "string" ? msg.params.sessionId : "";
      const update = msg.params.update as Record<string, unknown> | undefined;
      if (!sessionId || !update) return;
      const listeners = this.sessionListeners.get(sessionId);
      if (!listeners || listeners.size === 0) return;

      const kind = update.sessionUpdate;
      if (kind === "agent_message_chunk") {
        const content = update.content as Record<string, unknown> | undefined;
        if (content?.type === "text" && typeof content.text === "string") {
          for (const listener of listeners) {
            listener({ type: "text", text: content.text });
          }
        }
      } else if (kind === "tool_call" || kind === "tool_call_update") {
        const toolCallId =
          typeof update.toolCallId === "string"
            ? update.toolCallId
            : typeof update.id === "string"
              ? update.id
              : "";
        if (toolCallId) {
          for (const listener of listeners) {
            listener({
              type: "tool",
              toolCallId,
              title: typeof update.title === "string" ? update.title : undefined,
              kind: typeof update.kind === "string" ? update.kind : undefined,
              status:
                typeof update.status === "string" ? update.status : undefined,
            });
          }
        }
      } else if (kind === "usage_update") {
        for (const listener of listeners) {
          listener({
            type: "usage",
            used: typeof update.used === "number" ? update.used : undefined,
            size: typeof update.size === "number" ? update.size : undefined,
          });
        }
      } else if (kind === "session_info_update") {
        if (typeof update.title === "string" && update.title.trim()) {
          for (const listener of listeners) {
            listener({ type: "title", title: update.title.trim() });
          }
        }
      }
    }
  }
}
