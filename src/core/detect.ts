import type { Agents, Host } from "@buzz/author";

export type ProviderId =
  | "opencode"
  | "antigravity"
  | "muse"
  | "claude"
  | "codex";

export type HarnessProviderId = "opencode" | "antigravity" | "muse";

export type ProviderReadiness =
  | "ready"
  | "needs-login"
  | "desktop-only"
  | "not-installed";

export type DetectedProvider = Readonly<{
  id: ProviderId;
  name: string;
  installed: boolean;
  cliPath: string | null;
  subscriptionReady: boolean;
  readiness: ProviderReadiness;
  managedBy: "plugin" | "buzz-builtin";
  buzzBuiltinActive?: boolean;
  registeredInBuzz?: boolean;
  transport?: "acp" | "cli" | "builtin";
  detail: string;
  loginCommand: string;
  installHint: string;
  version?: string;
  defaultModel?: string;
  modelCount?: number;
}>;

export type DetectionReport = Readonly<{
  os: "windows" | "unix" | "unknown";
  checkedAt: number;
  providers: readonly DetectedProvider[];
}>;

type RawProbe = {
  os?: "windows" | "unix";
  opencode?: { cli?: string | null; auth?: boolean };
  antigravity?: { cli?: string | null; desktop?: boolean; auth?: boolean };
  muse?: { cli?: string | null; acp?: string | null; auth?: boolean };
  claude?: { cli?: string | null; auth?: boolean };
  codex?: { cli?: string | null; auth?: boolean };
};

const CACHE_KEY = "local.buzz-providers.detected.v1";

function parseJson<T>(raw: string | null | undefined): T | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    // Some shells prepend warnings before JSON; try parsing from first `{`
    const idx = trimmed.indexOf("{");
    if (idx > 0) {
      try {
        return JSON.parse(trimmed.slice(idx)) as T;
      } catch {
        return undefined;
      }
    }
    return undefined;
  }
}

export function readCachedHarnessIds(agents: Agents): HarnessProviderId[] {
  try {
    const raw = agents.storage.get(CACHE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (id): id is HarnessProviderId =>
        id === "opencode" || id === "antigravity" || id === "muse",
    );
  } catch {
    return [];
  }
}

export async function writeCachedHarnessIds(
  agents: Agents,
  ids: readonly HarnessProviderId[],
): Promise<void> {
  try {
    await agents.storage.set(CACHE_KEY, JSON.stringify([...new Set(ids)]));
  } catch {
    // Non-fatal
  }
}

export async function detectAllProviders(
  host: Host,
  agents: Agents,
  registeredPluginHarnesses: ReadonlySet<HarnessProviderId>,
): Promise<DetectionReport> {
  // Run platform probe (fast: ~0.2-1.1s). Try Windows PowerShell and Unix sh.
  const winOut = await host.runCommand("probe-win").catch(() => null);
  let raw = parseJson<RawProbe>(winOut);
  if (!raw) {
    const unixOut = await host.runCommand("probe-unix").catch(() => null);
    raw = parseJson<RawProbe>(unixOut);
  }

  const osKind = raw?.os ?? (winOut !== null ? "windows" : "unknown");
  const isWin = osKind === "windows";

  // Check subscription login status for Claude & Codex in parallel when installed
  const [claudeAuthRaw, codexAuthRaw] = await Promise.all([
    raw?.claude?.cli
      ? host
          .runCommand(isWin ? "claude-auth-win" : "claude-auth-unix")
          .catch(() => null)
      : Promise.resolve(null),
    raw?.codex?.cli
      ? host
          .runCommand(isWin ? "codex-auth-win" : "codex-auth-unix")
          .catch(() => null)
      : Promise.resolve(null),
  ]);

  const claudeAuthJson = parseJson<{
    loggedIn?: boolean;
    authMethod?: string;
  }>(claudeAuthRaw);
  const claudeLoggedIn =
    claudeAuthJson?.loggedIn === true || Boolean(raw?.claude?.auth);
  const claudeMethod =
    typeof claudeAuthJson?.authMethod === "string" &&
    claudeAuthJson.authMethod !== "none"
      ? claudeAuthJson.authMethod
      : undefined;

  const codexLoggedIn =
    (typeof codexAuthRaw === "string" &&
      /logged in|authenticated|active/i.test(codexAuthRaw) &&
      !/not logged in/i.test(codexAuthRaw)) ||
    Boolean(raw?.codex?.auth);

  const activeTypes = agents.types();
  const hasBuzzClaude = activeTypes.some(
    (t) => t.pluginId === "buzz.claude-code" || t.id === "claude",
  );
  const hasBuzzCodex = activeTypes.some(
    (t) => t.pluginId === "buzz.codex" || t.id === "codex",
  );

  // OpenCode
  const ocCli = raw?.opencode?.cli ?? null;
  const ocAuth = Boolean(raw?.opencode?.auth);
  const opencode: DetectedProvider = {
    id: "opencode",
    name: "OpenCode",
    installed: Boolean(ocCli),
    cliPath: ocCli,
    subscriptionReady: Boolean(ocCli && ocAuth),
    readiness: !ocCli ? "not-installed" : ocAuth ? "ready" : "needs-login",
    managedBy: "plugin",
    registeredInBuzz: registeredPluginHarnesses.has("opencode"),
    transport: "acp",
    detail: !ocCli
      ? "OpenCode CLI not found on PATH."
      : ocAuth
        ? "OpenCode CLI & local auth detected (ACP ready)."
        : "OpenCode CLI installed; sign in or configure a provider.",
    loginCommand: "opencode auth login",
    installHint: "npm install -g @opencode/cli",
  };

  // Antigravity
  const agyCli = raw?.antigravity?.cli ?? null;
  const agyDesktop = Boolean(raw?.antigravity?.desktop);
  const agyAuth = Boolean(raw?.antigravity?.auth);
  const antigravity: DetectedProvider = {
    id: "antigravity",
    name: "Antigravity",
    installed: Boolean(agyCli),
    cliPath: agyCli,
    subscriptionReady: Boolean(agyCli && agyAuth),
    readiness: agyCli
      ? agyAuth
        ? "ready"
        : "needs-login"
      : agyDesktop
        ? "desktop-only"
        : "not-installed",
    managedBy: "plugin",
    registeredInBuzz: registeredPluginHarnesses.has("antigravity"),
    transport: "acp",
    detail: agyCli
      ? agyAuth
        ? "Antigravity CLI (`agy acp`) & local subscription detected."
        : "Antigravity CLI detected; run `agy` to sign in with your Google subscription."
      : agyDesktop
        ? "Antigravity Desktop is installed, but the standalone `agy` CLI (needed for ACP) is not installed yet."
        : "Antigravity CLI (`agy`) not found on PATH.",
    loginCommand: "agy",
    installHint: isWin
      ? "irm https://antigravity.google/cli/install.ps1 | iex"
      : "curl -fsSL https://antigravity.google/cli/install.sh | bash",
  };

  // Muse Code
  const museCli = raw?.muse?.cli ?? null;
  const museAcp = raw?.muse?.acp ?? null;
  const museInstalled = Boolean(museAcp || museCli);
  const museAuth = Boolean(raw?.muse?.auth);
  const muse: DetectedProvider = {
    id: "muse",
    name: "Muse",
    installed: museInstalled,
    cliPath: museAcp ?? museCli,
    subscriptionReady: Boolean(museInstalled && museAuth),
    readiness: !museInstalled
      ? "not-installed"
      : museAuth
        ? "ready"
        : "needs-login",
    managedBy: "plugin",
    registeredInBuzz: registeredPluginHarnesses.has("muse"),
    transport: museAcp ? "acp" : "cli",
    detail: !museInstalled
      ? "Muse CLI (`muse` / `muse-acp`) not found on PATH."
      : museAcp
        ? museAuth
          ? "Muse ACP (`muse-acp`) & local subscription detected."
          : "Muse ACP detected; sign in with `muse login`."
        : museAuth
          ? "Muse CLI (`muse exec`) & local subscription detected."
          : "Muse CLI detected; sign in with `muse login`.",
    loginCommand: "muse login",
    installHint: isWin
      ? "irm https://dev.meta.ai/install.ps1 | iex"
      : "curl -fsSL https://dev.meta.ai/install.sh | bash",
  };

  // Claude (handled by Buzz built-in)
  const claudeCli = raw?.claude?.cli ?? null;
  const claude: DetectedProvider = {
    id: "claude",
    name: "Claude",
    installed: Boolean(claudeCli),
    cliPath: claudeCli,
    subscriptionReady: Boolean(claudeCli && claudeLoggedIn),
    readiness: !claudeCli
      ? "not-installed"
      : claudeLoggedIn
        ? "ready"
        : "needs-login",
    managedBy: "buzz-builtin",
    buzzBuiltinActive: hasBuzzClaude,
    registeredInBuzz: hasBuzzClaude,
    transport: "builtin",
    detail: !claudeCli
      ? hasBuzzClaude
        ? "Buzz built-in Claude plugin is active; Claude CLI not found on PATH."
        : "Claude Code CLI not found on PATH."
      : claudeLoggedIn
        ? `Signed in${claudeMethod ? ` (${claudeMethod})` : ""}. Handled natively by Buzz's built-in Claude harness.`
        : "Claude CLI installed, but not signed in to your Claude subscription yet.",
    loginCommand: "claude auth login",
    installHint: "npm install -g @anthropic-ai/claude-code",
  };

  // Codex (handled by Buzz built-in)
  const codexCli = raw?.codex?.cli ?? null;
  const codex: DetectedProvider = {
    id: "codex",
    name: "Codex",
    installed: Boolean(codexCli),
    cliPath: codexCli,
    subscriptionReady: Boolean(codexCli && codexLoggedIn),
    readiness: !codexCli
      ? "not-installed"
      : codexLoggedIn
        ? "ready"
        : "needs-login",
    managedBy: "buzz-builtin",
    buzzBuiltinActive: hasBuzzCodex,
    registeredInBuzz: hasBuzzCodex,
    transport: "builtin",
    detail: !codexCli
      ? hasBuzzCodex
        ? "Buzz built-in Codex plugin is active; Codex CLI not found on PATH."
        : "Codex CLI not found on PATH."
      : codexLoggedIn
        ? "Signed in with ChatGPT/Codex subscription. Handled natively by Buzz's built-in Codex harness."
        : "Codex CLI installed, but not signed in yet.",
    loginCommand: "codex login",
    installHint: "npm install -g @openai/codex",
  };

  return {
    os: osKind,
    checkedAt: Date.now(),
    providers: [opencode, antigravity, muse, claude, codex],
  };
}
