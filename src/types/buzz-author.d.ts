// Type-only declarations for Buzz's public API v1 plugin contract (`@buzz/author`).
// Runtime capabilities are provided by the Buzz desktop host via injected `ctx`.
declare module "@buzz/author" {
  import type * as React from "react";

  export type McpHandler = (message: unknown) => Promise<unknown>;

  export type HostMcpServer = Readonly<{
    url: string;
    headers: readonly Readonly<{ name: string; value: string }>[];
    close(): Promise<void>;
    closed: Promise<void>;
  }>;

  export type HostProcessOptions = Readonly<{
    args?: readonly string[];
    cwd?: string;
    env?: Readonly<Record<string, string | null>>;
    onStdout?(data: string): void;
    onStderr?(data: string): void;
  }>;

  export type HostProcess = Readonly<{
    write(data: string): Promise<void>;
    end(data?: string): Promise<void>;
    kill(): Promise<void>;
    exited: Promise<number | null>;
  }>;

  export interface Host {
    runCommand(id: string, input?: string): Promise<string | null>;
    writeClipboardText?: (text: string) => Promise<void>;
    spawn?: (id: string, options?: HostProcessOptions) => Promise<HostProcess>;
    serveMcp?: (handler: McpHandler) => Promise<HostMcpServer>;
    readFile?: (
      path: string,
      options?: Readonly<{ cwd?: string }>,
    ) => Promise<Uint8Array>;
    resolveDirectory?: (
      path: string,
      options?: Readonly<{ create?: boolean }>,
    ) => Promise<string>;
  }

  export type PluginUi = Readonly<{
    Button: React.ComponentType<{
      children?: React.ReactNode;
      variant?: "prominent" | "subtle" | "ghost" | "destructive";
      size?: "sm" | "md";
      loading?: boolean;
      disabled?: boolean;
      type?: "button" | "submit" | "reset";
      onClick?: () => void;
    }>;
    Input: React.ComponentType<{
      value?: string;
      placeholder?: string;
      disabled?: boolean;
      onValueChange?: (value: string) => void;
    }>;
    Field: React.ComponentType<{
      label: React.ReactNode;
      description?: React.ReactNode;
      error?: React.ReactNode;
      children?: React.ReactNode;
    }>;
  }>;

  export type SettingsCard = {
    id: string;
    title: string;
    icon?: React.ComponentType<{ size?: number | string; className?: string }>;
    group?: string;
    component: React.ComponentType<{
      active(): boolean;
      community?: { id: string; name: string };
    }>;
  };

  export type SettingsCards = {
    register(card: SettingsCard): void;
  };

  export type HarnessScope = "thread" | "channel";

  export type HarnessConversation = Readonly<{
    key: string;
    channel: string;
    root?: string;
    sourceRoot?: string;
    topLevel: boolean;
    where: string;
  }>;

  export type HarnessPrompt = Readonly<{
    text: string;
    cursor: string;
    restore(): void;
  }>;

  export type AgentHandle = Readonly<{
    key: string;
    pubkey: string;
    relay: string;
    name: string;
    owner: string;
  }>;

  export type HarnessKit = Readonly<{
    conversation(
      delivery: Delivery,
      scope: HarnessScope,
    ): Promise<HarnessConversation | undefined>;
    systemPrompt(
      delivery: Delivery,
      options: Readonly<{
        scope: HarnessScope;
        cwd: string;
        instructions: string;
        tools?: boolean;
        conversation?: HarnessConversation;
      }>,
    ): Promise<string>;
    turnPrompt(
      delivery: Delivery,
      conversation: HarnessConversation,
      options?: Readonly<{ cursor?: string }>,
    ): Promise<HarnessPrompt>;
    standalonePrompt(agent: AgentHandle, text: string): string;
    tools(
      agent: AgentHandle,
      conversation?: HarnessConversation,
      options?: Readonly<{
        read?(path: string): Promise<Uint8Array>;
        contextTokens?(): number | undefined;
      }>,
    ): McpHandler;
    reply(
      agent: AgentHandle,
      conversation: HarnessConversation,
      text: string,
      options?: Readonly<{ notifyOwner?: boolean }>,
    ): Promise<void>;
  }>;

  export type Delivery<Config = unknown> = Readonly<{
    trigger: unknown;
    agent: AgentHandle;
    config: Config;
    model?: string;
    effort?: string;
    route?: () => Promise<
      Readonly<{ model?: string; effort?: string }> | undefined
    >;
    team?: string;
    signal: AbortSignal;
    workingUntil(done: PromiseLike<unknown>): void;
    step?(tool: string, target?: string, origin?: "buzz"): void;
    action?(eventId: string, observedAt?: number): void;
    ignored?(refusal?: unknown): void;
    acknowledged?(input?: Readonly<{ steering?: true }>): void;
    accepted?(): void;
    interruptible?(stop: () => Promise<void>): void;
    named?(title: string): void;
    current(): boolean;
  }>;

  export type StandaloneTurn<Config = unknown> = Readonly<{
    delivery: Delivery<Config>;
    key: string;
    signal: AbortSignal;
    prompt(): Promise<string | undefined>;
  }>;

  export type TurnResult = Readonly<{ ok: boolean; error?: string }>;

  export type AgentSession = Readonly<{
    channelId: string;
    root?: string;
    community?: true;
    at?: number;
    status?: string;
  }>;

  export type AgentSessions = Readonly<{
    list(agent: string): readonly AgentSession[];
    subscribe(listener: () => void): () => void;
  }>;

  export type AgentModelSetting = Readonly<
    | { source: "configured"; value: string }
    | { source: "default" | "recommended" | "unavailable" }
  >;

  export type AgentModelSettings = Readonly<{
    model: AgentModelSetting;
    effort: AgentModelSetting;
    provider?: AgentModelSetting;
  }>;

  export type Agent<Config = unknown> = Readonly<{
    key: string;
    pubkey: string;
    name: string;
    type: string;
    owner: string;
    relay: string;
    config: Config;
  }>;

  export type AgentCreateProps<Config = unknown> = {
    agent?: Agent<Config>;
    showEffort?: boolean;
    config: Config;
    onChange(config: Config, options?: { suggested?: boolean }): void;
    disabled: boolean;
  };

  export type AgentViewProps<Config = unknown> = {
    agent: Agent<Config>;
    save(config: Config): Promise<void>;
    settingsHost?: Readonly<{
      typeControl?: (dirty: boolean, action?: React.ReactNode) => React.ReactNode;
    }>;
    settingsContent?: React.ReactNode;
  };

  export type AgentTab<Config = unknown> = Readonly<{
    id: string;
    title: string;
    role?: "settings" | "activity";
    component: React.ComponentType<AgentViewProps<Config>>;
  }>;

  export type SessionPlace = Readonly<{
    channelId: string;
    root?: string;
    community?: true;
    isolated?: true;
  }>;

  export type SessionState = "idle" | "active" | "compacting" | "unavailable";
  export type SessionControlAction = "compact" | "new" | "interrupt";

  export type Models = Readonly<{
    current: string;
    models: readonly Readonly<{
      id: string;
      label: string;
      efforts: readonly Readonly<{ id: string; label: string }>[];
      effort?: string;
    }>[];
  }>;

  export type Carry = Readonly<{
    instructions?: string;
    workspace?: string;
    sessionScope?: "thread" | "channel" | "community";
  }>;

  export type RegisteredAgentType = Readonly<{
    key: string;
    id: string;
    title: string;
    pluginId: string;
  }>;

  export type AgentType<Config = unknown> = {
    id: string;
    title: string;
    description?: string;
    icon?: React.ComponentType<{ size?: number | string; className?: string }>;
    supportsGuardedWake?: true;
    resumes?: boolean;
    notes?: true;
    conversationFolders?: true;
    conversationSections?: true;
    timeoutMs?: number;
    defaults(): Readonly<{ config: Config }>;
    adopt?(carry: Carry, config: Config): Config;
    carry?(config: Config): Carry;
    readModelSettings?(config: Config): AgentModelSettings;
    summary?(agent: Agent<Config>): string;
    Create?: React.ComponentType<AgentCreateProps<Config>>;
    CreateModel?: React.ComponentType<AgentCreateProps<Config>>;
    tabs?: readonly AgentTab<Config>[];
    models?(agent: Agent<Config>): Models | Promise<Models>;
    sessions?: AgentSessions;
    sessionControls?: {
      scope(agent: Agent<Config>): "thread" | "channel" | "community";
      state(agent: Agent<Config>, place: SessionPlace): SessionState;
      run(
        agent: Agent<Config>,
        place: SessionPlace,
        action: SessionControlAction,
      ): Promise<void>;
      subscribe(listener: () => void): () => void;
    };
    retire?(pubkey: string): Promise<void>;
    readFile?(
      agent: Agent<Config>,
      path: string,
      signal: AbortSignal,
    ): Promise<Uint8Array>;
    run?(delivery: Delivery<Config>): void | Promise<void>;
    runOnce?(turn: StandaloneTurn<Config>): Promise<TurnResult>;
  };

  export type AgentStore = Readonly<{
    keys(): readonly string[];
    get(key: string): string | null;
    set(key: string, value: string | null): Promise<void>;
  }>;

  export type AgentsSnapshot = Readonly<{
    status: string;
    agents: readonly Agent[];
    running: readonly Agent[];
  }>;

  export type Agents = {
    register<Config>(type: AgentType<Config>): void;
    types(): readonly RegisteredAgentType[];
    snapshot(): AgentsSnapshot;
    subscribe(listener: () => void): () => void;
    readonly harness: HarnessKit;
    readonly storage: AgentStore;
  };

  export type Context = {
    react: typeof React;
    agents: Agents;
    host: Host;
    settingsCards: SettingsCards;
    effect(callback: () => void | (() => void)): () => void;
    reflect: {
      get(name: "ui"): PluginUi | undefined;
      get(name: string): unknown;
    };
  };
}
