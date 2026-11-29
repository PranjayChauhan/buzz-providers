//#region src/core/acp.ts
const REQUEST_TIMEOUT_MS = 6e4;
function errorMessage$2(error) {
	return error instanceof Error ? error.message : String(error);
}
function flattenConfigValues(raw) {
	if (!Array.isArray(raw)) return [];
	const out = [];
	for (const item of raw) if (Array.isArray(item.options)) out.push(...flattenConfigValues(item.options));
	else if (typeof item.value === "string") out.push({
		value: item.value,
		name: typeof item.name === "string" ? item.name : item.value
	});
	return out;
}
function extractDiscovery(configOptions, agentInfo) {
	const options = Array.isArray(configOptions) ? configOptions : [];
	const modelOpt = options.find((opt) => opt.id === "model" || opt.category === "model");
	const effortOpt = options.find((opt) => opt.id === "effort" || opt.category === "thought_level");
	const models = flattenConfigValues(modelOpt?.options).map((o) => ({
		id: o.value,
		label: o.name
	}));
	const efforts = flattenConfigValues(effortOpt?.options).map((o) => ({
		id: o.value,
		label: o.name
	}));
	return {
		...agentInfo ? { agentInfo } : {},
		defaultModel: typeof modelOpt?.currentValue === "string" ? modelOpt.currentValue : "",
		models,
		efforts,
		defaultEffort: typeof effortOpt?.currentValue === "string" ? effortOpt.currentValue : ""
	};
}
var AcpClient = class AcpClient {
	proc;
	label;
	pending = /* @__PURE__ */ new Map();
	sessionListeners = /* @__PURE__ */ new Map();
	nextId = 1;
	stdoutBuffer = "";
	stderrBuffer = "";
	alive = true;
	_agentInfo;
	constructor(proc, label) {
		this.proc = proc;
		this.label = label;
		proc.exited.then((code) => {
			this.alive = false;
			const tail = this.stderrBuffer.trim().split("\n").at(-1);
			const reason = new Error(tail || `${this.label} ACP exited (${code ?? "signal"})`);
			for (const call of this.pending.values()) {
				if (call.timer) clearTimeout(call.timer);
				call.reject(reason);
			}
			this.pending.clear();
			this.sessionListeners.clear();
		});
	}
	static async start(host, spec, cwd) {
		if (!host.spawn) throw new Error(`${spec.label} requires the Buzz desktop app (host.spawn)`);
		let client;
		const earlyStdout = [];
		const earlyStderr = [];
		const spawnOptions = {
			cwd,
			env: {
				BUZZ_PRIVATE_KEY: null,
				BUZZ_AUTH_TAG: null,
				BUZZ_RELAY_URL: null
			},
			onStdout: (chunk) => {
				if (client) client.handleStdout(chunk);
				else earlyStdout.push(chunk);
			},
			onStderr: (chunk) => {
				if (client) client.handleStderr(chunk);
				else earlyStderr.push(chunk);
			}
		};
		let proc;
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
			const init = await client.request("initialize", {
				protocolVersion: 1,
				clientCapabilities: {},
				clientInfo: {
					name: "buzz-providers",
					version: "0.2.0"
				}
			}, REQUEST_TIMEOUT_MS);
			client._agentInfo = {
				...init?.agentInfo?.name ? { name: init.agentInfo.name } : {},
				...init?.agentInfo?.version ? { version: init.agentInfo.version } : {},
				supportsHttpMcp: init?.agentCapabilities?.mcpCapabilities?.http === true,
				...Array.isArray(init?.authMethods) ? { authMethods: init.authMethods } : {}
			};
		} catch (error) {
			await client.kill().catch(() => void 0);
			throw error;
		}
		return client;
	}
	get running() {
		return this.alive;
	}
	get supportsHttpMcp() {
		return this._agentInfo?.supportsHttpMcp === true;
	}
	get agentInfo() {
		return this._agentInfo;
	}
	onSessionEvent(sessionId, listener) {
		let set = this.sessionListeners.get(sessionId);
		if (!set) {
			set = /* @__PURE__ */ new Set();
			this.sessionListeners.set(sessionId, set);
		}
		set.add(listener);
		return () => {
			set?.delete(listener);
			if (set && set.size === 0) this.sessionListeners.delete(sessionId);
		};
	}
	async newSession(options) {
		const mcpServers = options.mcpServer && this.supportsHttpMcp ? [{
			type: "http",
			name: "buzz",
			url: options.mcpServer.url,
			headers: options.mcpServer.headers
		}] : [];
		const result = await this.request("session/new", {
			cwd: options.cwd,
			mcpServers
		}, REQUEST_TIMEOUT_MS);
		if (!result?.sessionId) throw new Error(`${this.label} ACP did not return a sessionId`);
		return {
			sessionId: result.sessionId,
			configOptions: Array.isArray(result.configOptions) ? result.configOptions : []
		};
	}
	async loadSession(options) {
		const mcpServers = options.mcpServer && this.supportsHttpMcp ? [{
			type: "http",
			name: "buzz",
			url: options.mcpServer.url,
			headers: options.mcpServer.headers
		}] : [];
		const result = await this.request("session/load", {
			sessionId: options.sessionId,
			cwd: options.cwd,
			mcpServers
		}, REQUEST_TIMEOUT_MS);
		return { configOptions: Array.isArray(result?.configOptions) ? result.configOptions : [] };
	}
	async setConfigOption(sessionId, configId, value) {
		const result = await this.request("session/set_config_option", {
			sessionId,
			configId,
			value
		}, REQUEST_TIMEOUT_MS);
		return Array.isArray(result?.configOptions) ? result.configOptions : [];
	}
	async prompt(sessionId, text, signal) {
		signal?.throwIfAborted();
		const abortHandler = () => {
			this.cancel(sessionId);
		};
		signal?.addEventListener("abort", abortHandler, { once: true });
		try {
			return await this.request("session/prompt", {
				sessionId,
				prompt: [{
					type: "text",
					text
				}]
			}, void 0) ?? {};
		} finally {
			signal?.removeEventListener("abort", abortHandler);
		}
	}
	async cancel(sessionId) {
		if (!this.alive) return;
		await this.notify("session/cancel", { sessionId }).catch(() => void 0);
	}
	async closeSession(sessionId) {
		if (!this.alive) return;
		await this.request("session/close", { sessionId }, REQUEST_TIMEOUT_MS).catch(() => void 0);
	}
	async kill() {
		this.alive = false;
		await this.proc.kill().catch(() => void 0);
	}
	async notify(method, params) {
		if (!this.alive) throw new Error(`${this.label} ACP is not running`);
		await this.proc.write(`${JSON.stringify({
			jsonrpc: "2.0",
			method,
			params
		})}\n`);
	}
	async request(method, params, timeoutMs) {
		if (!this.alive) throw new Error(`${this.label} ACP is not running`);
		const id = this.nextId++;
		const line = `${JSON.stringify({
			jsonrpc: "2.0",
			id,
			method,
			params
		})}\n`;
		return new Promise((resolve, reject) => {
			const timer = timeoutMs !== void 0 ? setTimeout(() => {
				this.pending.delete(id);
				reject(/* @__PURE__ */ new Error(`${this.label} ACP timed out on ${method}`));
			}, timeoutMs) : void 0;
			this.pending.set(id, {
				resolve,
				reject,
				timer
			});
			this.proc.write(line).catch((err) => {
				const entry = this.pending.get(id);
				if (!entry) return;
				this.pending.delete(id);
				if (entry.timer) clearTimeout(entry.timer);
				reject(/* @__PURE__ */ new Error(`${this.label} write failed: ${errorMessage$2(err)}`));
			});
		});
	}
	handleStderr(chunk) {
		this.stderrBuffer = (this.stderrBuffer + chunk).slice(-4e3);
	}
	handleStdout(chunk) {
		this.stdoutBuffer += chunk;
		let idx;
		while ((idx = this.stdoutBuffer.indexOf("\n")) >= 0) {
			const line = this.stdoutBuffer.slice(0, idx).trim();
			this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1);
			if (!line) continue;
			let msg;
			try {
				msg = JSON.parse(line);
			} catch {
				continue;
			}
			this.handleMessage(msg);
		}
	}
	handleMessage(msg) {
		if (typeof msg.method === "string" && msg.id !== void 0 && msg.id !== null) {
			if (msg.method === "session/request_permission") {
				const options = Array.isArray(msg.params?.options) ? msg.params.options : [];
				const pick = options.find((o) => o.kind === "allow_always") ?? options.find((o) => o.kind === "allow_once") ?? options[0];
				const response = pick?.optionId ? { outcome: {
					outcome: "selected",
					optionId: pick.optionId
				} } : { outcome: { outcome: "cancelled" } };
				this.proc.write(`${JSON.stringify({
					jsonrpc: "2.0",
					id: msg.id,
					result: response
				})}\n`).catch(() => void 0);
			} else this.proc.write(`${JSON.stringify({
				jsonrpc: "2.0",
				id: msg.id,
				error: {
					code: -32601,
					message: `Unsupported method: ${msg.method}`
				}
			})}\n`).catch(() => void 0);
			return;
		}
		if ((typeof msg.id === "number" || typeof msg.id === "string") && msg.method === void 0) {
			const id = Number(msg.id);
			const call = this.pending.get(id);
			if (!call) return;
			this.pending.delete(id);
			if (call.timer) clearTimeout(call.timer);
			if (msg.error) call.reject(new Error(msg.error.message || `ACP error ${msg.error.code ?? ""}`));
			else call.resolve(msg.result);
			return;
		}
		if (msg.method === "session/update" && msg.params) {
			const sessionId = typeof msg.params.sessionId === "string" ? msg.params.sessionId : "";
			const update = msg.params.update;
			if (!sessionId || !update) return;
			const listeners = this.sessionListeners.get(sessionId);
			if (!listeners || listeners.size === 0) return;
			const kind = update.sessionUpdate;
			if (kind === "agent_message_chunk") {
				const content = update.content;
				if (content?.type === "text" && typeof content.text === "string") for (const listener of listeners) listener({
					type: "text",
					text: content.text
				});
			} else if (kind === "tool_call" || kind === "tool_call_update") {
				const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : typeof update.id === "string" ? update.id : "";
				if (toolCallId) for (const listener of listeners) listener({
					type: "tool",
					toolCallId,
					title: typeof update.title === "string" ? update.title : void 0,
					kind: typeof update.kind === "string" ? update.kind : void 0,
					status: typeof update.status === "string" ? update.status : void 0
				});
			} else if (kind === "usage_update") for (const listener of listeners) listener({
				type: "usage",
				used: typeof update.used === "number" ? update.used : void 0,
				size: typeof update.size === "number" ? update.size : void 0
			});
			else if (kind === "session_info_update") {
				if (typeof update.title === "string" && update.title.trim()) for (const listener of listeners) listener({
					type: "title",
					title: update.title.trim()
				});
			}
		}
	}
};

//#endregion
//#region src/core/acp-runtime.ts
const DEFAULT_CONFIG = {
	model: "",
	effort: "",
	scope: "thread",
	workspace: "~/.buzz",
	instructions: ""
};
const ANSWER_TOOLS = /* @__PURE__ */ new Set([
	"send",
	"reply",
	"edit",
	"react"
]);
function readConfig(saved) {
	const raw = saved && typeof saved === "object" ? saved : {};
	const scope = raw.scope === "channel" || raw.scope === "community" ? raw.scope : "thread";
	return {
		model: typeof raw.model === "string" ? raw.model : DEFAULT_CONFIG.model,
		effort: typeof raw.effort === "string" ? raw.effort : DEFAULT_CONFIG.effort,
		scope,
		workspace: typeof raw.workspace === "string" && raw.workspace.trim() ? raw.workspace.trim() : DEFAULT_CONFIG.workspace,
		instructions: typeof raw.instructions === "string" ? raw.instructions : DEFAULT_CONFIG.instructions
	};
}
function errorMessage$1(error) {
	return error instanceof Error ? error.message : String(error);
}
function isRpcAnswerTool(message) {
	if (!message || typeof message !== "object") return null;
	const req = message;
	if (req.method !== "tools/call" || req.id === void 0) return null;
	const rawName = typeof req.params?.name === "string" ? req.params.name : "";
	const baseName = rawName.startsWith("buzz__") ? rawName.slice(6) : rawName;
	return {
		id: req.id,
		isAnswer: ANSWER_TOOLS.has(baseName)
	};
}
function mcpCallSucceeded(response) {
	if (!response || typeof response !== "object") return false;
	const res = response;
	if (res.error !== void 0) return false;
	if (res.result?.isError === true) return false;
	return true;
}
var AcpHarnessRuntime = class {
	spec;
	agents;
	host;
	id;
	label;
	storagePrefix;
	client;
	clientPromise;
	discovery;
	discoveryPromise;
	live = /* @__PURE__ */ new Map();
	listeners = /* @__PURE__ */ new Set();
	disposed = false;
	constructor(id, spec, agents, host) {
		this.spec = spec;
		this.agents = agents;
		this.host = host;
		this.id = id;
		this.label = spec.label;
		this.storagePrefix = `local.buzz-providers.${id}.sessions.v1:`;
	}
	subscribe(listener) {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}
	emit() {
		for (const listener of this.listeners) try {
			listener();
		} catch {}
	}
	async dispose() {
		this.disposed = true;
		const sessions = [...this.live.values()];
		this.live.clear();
		for (const s of sessions) {
			await s.cancelCurrent?.().catch(() => void 0);
			await s.mcpServer?.close().catch(() => void 0);
		}
		const client = this.client;
		this.client = void 0;
		this.clientPromise = void 0;
		if (client) await client.kill().catch(() => void 0);
	}
	async resolveWorkspace(workspace) {
		const target = workspace.trim() || "~/.buzz";
		if (this.host.resolveDirectory) try {
			return await this.host.resolveDirectory(target, { create: true });
		} catch {}
		return target;
	}
	async ensureClient(cwdHint = "~/.buzz") {
		if (this.disposed) throw new Error(`${this.label} plugin is unloading`);
		if (this.client?.running) return this.client;
		if (this.clientPromise) return this.clientPromise;
		this.clientPromise = (async () => {
			const cwd = await this.resolveWorkspace(cwdHint);
			const client = await AcpClient.start(this.host, this.spec, cwd);
			if (this.disposed) {
				await client.kill().catch(() => void 0);
				throw new Error(`${this.label} plugin is unloading`);
			}
			this.client = client;
			return client;
		})().finally(() => {
			this.clientPromise = void 0;
		});
		return this.clientPromise;
	}
	async discover(force = false) {
		if (!force && this.discovery) return this.discovery;
		if (!force && this.discoveryPromise) return this.discoveryPromise;
		this.discoveryPromise = (async () => {
			const cwd = await this.resolveWorkspace("~/.buzz");
			const client = await this.ensureClient(cwd);
			const created = await client.newSession({ cwd });
			const info = extractDiscovery(created.configOptions, client.agentInfo);
			this.discovery = info;
			await client.closeSession(created.sessionId).catch(() => void 0);
			this.emit();
			return info;
		})().finally(() => {
			this.discoveryPromise = void 0;
		});
		return this.discoveryPromise;
	}
	cachedDiscovery() {
		return this.discovery;
	}
	async models(agent) {
		const cfg = readConfig(agent.config);
		const info = await this.discover().catch(() => void 0);
		const efforts = (info?.efforts ?? []).map((e) => ({
			id: e.id,
			label: e.label
		}));
		const models = (info?.models ?? []).map((m) => ({
			id: m.id,
			label: m.label,
			efforts,
			...info?.defaultEffort ? { effort: info.defaultEffort } : {}
		}));
		return {
			current: cfg.model || info?.defaultModel || "",
			models
		};
	}
	storageKey(sessionKey) {
		return `${this.storagePrefix}${sessionKey}`;
	}
	readStored(sessionKey) {
		try {
			const raw = this.agents.storage.get(this.storageKey(sessionKey));
			if (!raw) return void 0;
			const parsed = JSON.parse(raw);
			if (typeof parsed.sessionId !== "string" || typeof parsed.cwd !== "string" || typeof parsed.channelId !== "string") return;
			return {
				sessionId: parsed.sessionId,
				cursor: typeof parsed.cursor === "string" ? parsed.cursor : void 0,
				cwd: parsed.cwd,
				channelId: parsed.channelId,
				root: typeof parsed.root === "string" ? parsed.root : void 0,
				community: parsed.community === true ? true : void 0,
				at: typeof parsed.at === "number" ? parsed.at : Date.now()
			};
		} catch {
			return;
		}
	}
	async writeStored(sessionKey, data) {
		try {
			await this.agents.storage.set(this.storageKey(sessionKey), data ? JSON.stringify(data) : null);
		} catch {}
	}
	sessionKey(agentKey, scope, place) {
		if (scope === "community" || place.community) return `${agentKey}:community`;
		if (scope === "thread" && place.root) return `${agentKey}:${place.channelId}/${place.root}`;
		return `${agentKey}:${place.channelId}`;
	}
	listSessions(agentKey) {
		const out = /* @__PURE__ */ new Map();
		const prefix = `${this.storagePrefix}${agentKey}:`;
		for (const key of this.agents.storage.keys()) {
			if (!key.startsWith(prefix)) continue;
			const sKey = key.slice(this.storagePrefix.length);
			const stored = this.readStored(sKey);
			if (!stored) continue;
			out.set(sKey, {
				channelId: stored.channelId,
				...stored.root ? { root: stored.root } : {},
				...stored.community ? { community: true } : {},
				at: stored.at,
				status: "Idle"
			});
		}
		for (const s of this.live.values()) {
			if (s.agentKey !== agentKey) continue;
			out.set(s.key, {
				channelId: s.channelId,
				...s.root ? { root: s.root } : {},
				...s.community ? { community: true } : {},
				at: s.at,
				status: s.active ? "Working" : s.status ?? "Idle"
			});
		}
		return [...out.values()].sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
	}
	sessionState(agent, place) {
		const cfg = readConfig(agent.config);
		const key = this.sessionKey(agent.key, cfg.scope, place);
		const live = this.live.get(key);
		if (live?.active) return "active";
		if (live || this.readStored(key)) return "idle";
		return "unavailable";
	}
	async controlSession(agent, place, action) {
		const cfg = readConfig(agent.config);
		const key = this.sessionKey(agent.key, cfg.scope, place);
		const live = this.live.get(key);
		if (action === "interrupt") {
			if (live?.cancelCurrent) await live.cancelCurrent();
			return;
		}
		if (action === "new") {
			if (live) {
				await live.cancelCurrent?.().catch(() => void 0);
				await live.mcpServer?.close().catch(() => void 0);
				if (this.client?.running) await this.client.closeSession(live.sessionId).catch(() => void 0);
				this.live.delete(key);
			}
			await this.writeStored(key, null);
			this.emit();
		}
	}
	async retire(pubkey) {
		for (const [key, session] of this.live.entries()) {
			if (!key.includes(pubkey)) continue;
			await session.cancelCurrent?.().catch(() => void 0);
			await session.mcpServer?.close().catch(() => void 0);
			if (this.client?.running) await this.client.closeSession(session.sessionId).catch(() => void 0);
			this.live.delete(key);
		}
		this.emit();
	}
	async readWorkspaceFile(agent, path) {
		if (!this.host.readFile) throw new Error("File reading is unavailable on this host");
		const cfg = readConfig(agent.config);
		const cwd = await this.resolveWorkspace(cfg.workspace);
		return this.host.readFile(path, { cwd });
	}
	async run(delivery) {
		const cfg = readConfig(delivery.config);
		const harnessScope = cfg.scope === "thread" ? "thread" : "channel";
		const conversation = await this.agents.harness.conversation(delivery, harnessScope);
		if (!conversation) {
			delivery.ignored?.();
			return;
		}
		const sKey = this.sessionKey(delivery.agent.key, cfg.scope, {
			channelId: conversation.channel,
			root: conversation.root,
			community: cfg.scope === "community"
		});
		delivery.acknowledged?.();
		const existing = this.live.get(sKey);
		const turnDone = (existing?.queue ?? Promise.resolve()).catch(() => void 0).then(() => this.executeConversationTurn(delivery, cfg, conversation, sKey));
		if (existing) existing.queue = turnDone.then(() => void 0, () => void 0);
		delivery.workingUntil(turnDone);
		await turnDone;
	}
	async getOrCreateLiveSession(delivery, cfg, conversation, sKey, mcpServer) {
		const cwd = await this.resolveWorkspace(cfg.workspace);
		const client = await this.ensureClient(cwd);
		const existing = this.live.get(sKey);
		if (existing) {
			if (existing.mcpServer && existing.mcpServer !== mcpServer) await existing.mcpServer.close().catch(() => void 0);
			existing.mcpServer = mcpServer;
			if (this.client === client && client.running) return existing;
		}
		const stored = existing ?? this.readStored(sKey);
		let sessionId;
		let configOptions = [];
		let hasPrompted = false;
		if (stored?.sessionId) try {
			const loaded = await client.loadSession({
				sessionId: stored.sessionId,
				cwd,
				mcpServer
			});
			sessionId = stored.sessionId;
			configOptions = loaded.configOptions;
			hasPrompted = true;
		} catch {
			sessionId = void 0;
		}
		if (!sessionId) {
			const created = await client.newSession({
				cwd,
				mcpServer
			});
			sessionId = created.sessionId;
			configOptions = created.configOptions;
			hasPrompted = false;
		}
		if (configOptions.length > 0 && !this.discovery) this.discovery = extractDiscovery(configOptions, client.agentInfo);
		const session = {
			key: sKey,
			agentKey: delivery.agent.key,
			channelId: conversation.channel,
			root: conversation.root,
			community: cfg.scope === "community" ? true : void 0,
			sessionId,
			cwd,
			cursor: stored?.cursor,
			hasPrompted,
			mcpServer,
			active: false,
			at: Date.now(),
			queue: existing?.queue ?? Promise.resolve()
		};
		this.live.set(sKey, session);
		await this.writeStored(sKey, {
			sessionId,
			cursor: session.cursor,
			cwd,
			channelId: session.channelId,
			root: session.root,
			community: session.community,
			at: session.at
		});
		this.emit();
		return session;
	}
	async executeConversationTurn(delivery, cfg, conversation, sKey) {
		if (!delivery.current() || delivery.signal.aborted) return { ok: true };
		if (!this.host.serveMcp) {
			const msg = `${this.label} requires desktop MCP support (host.serveMcp)`;
			await this.agents.harness.reply(delivery.agent, conversation, msg, { notifyOwner: true });
			return {
				ok: false,
				error: msg
			};
		}
		const cwd = await this.resolveWorkspace(cfg.workspace);
		let sessionRef;
		let answeredViaTool = false;
		const rawTools = this.agents.harness.tools(delivery.agent, conversation, {
			read: this.host.readFile ? (path) => this.host.readFile(path, { cwd }) : void 0,
			contextTokens: () => sessionRef?.contextTokens
		});
		const trackedTools = async (message) => {
			const callInfo = isRpcAnswerTool(message);
			const response = await rawTools(message);
			if (callInfo?.isAnswer && mcpCallSucceeded(response)) answeredViaTool = true;
			return response;
		};
		const mcpServer = await this.host.serveMcp(trackedTools);
		let turnPrompt;
		let handedOff = false;
		let offEvents;
		let userStopped = false;
		try {
			const session = await this.getOrCreateLiveSession(delivery, cfg, conversation, sKey, mcpServer);
			sessionRef = session;
			const client = await this.ensureClient(cwd);
			const harnessScope = cfg.scope === "thread" ? "thread" : "channel";
			const systemPrompt = await this.agents.harness.systemPrompt(delivery, {
				scope: harnessScope,
				cwd,
				instructions: cfg.instructions,
				tools: client.supportsHttpMcp,
				conversation
			});
			turnPrompt = await this.agents.harness.turnPrompt(delivery, conversation, { ...session.cursor ? { cursor: session.cursor } : {} });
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
				await client.setConfigOption(session.sessionId, "effort", wantedEffort).catch(() => void 0);
				session.appliedEffort = wantedEffort;
			}
			if (!delivery.current() || delivery.signal.aborted) {
				turnPrompt.restore();
				return { ok: true };
			}
			let writtenText = "";
			let lastStepKey = "";
			const seenTools = /* @__PURE__ */ new Set();
			offEvents = client.onSessionEvent(session.sessionId, (event) => {
				if (event.type === "text") writtenText += event.text;
				else if (event.type === "usage") {
					if (typeof event.used === "number") session.contextTokens = event.used;
				} else if (event.type === "title") delivery.named?.(event.title);
				else if (event.type === "tool") {
					if (!seenTools.has(event.toolCallId)) {
						seenTools.add(event.toolCallId);
						delivery.action?.(event.toolCallId);
					}
					const label = event.title || event.kind || "tool";
					const stepKey = `${label}:${event.status ?? ""}`;
					if (stepKey !== lastStepKey) {
						lastStepKey = stepKey;
						const origin = label.toLowerCase().includes("buzz") ? "buzz" : void 0;
						delivery.step?.(label, void 0, origin);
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
			const promptBody = session.hasPrompted ? turnPrompt.text : `<buzz-system-prompt>\n${systemPrompt}\n</buzz-system-prompt>\n\n${turnPrompt.text}`;
			delivery.accepted?.();
			handedOff = true;
			const result = await client.prompt(session.sessionId, promptBody, delivery.signal);
			session.hasPrompted = true;
			session.cursor = turnPrompt.cursor;
			session.active = false;
			session.status = userStopped ? "Stopped" : "Idle";
			session.at = Date.now();
			session.cancelCurrent = void 0;
			await this.writeStored(sKey, {
				sessionId: session.sessionId,
				cursor: session.cursor,
				cwd: session.cwd,
				channelId: session.channelId,
				root: session.root,
				community: session.community,
				at: session.at
			});
			this.emit();
			if (userStopped || result.stopReason === "cancelled") return {
				ok: true,
				stopped: true
			};
			if (!answeredViaTool && writtenText.trim()) await this.agents.harness.reply(delivery.agent, conversation, writtenText.trim());
			return { ok: true };
		} catch (error) {
			if (!handedOff && turnPrompt) turnPrompt.restore();
			if (sessionRef) {
				sessionRef.active = false;
				sessionRef.cancelCurrent = void 0;
				sessionRef.at = Date.now();
				sessionRef.status = userStopped ? "Stopped" : "Failed";
				this.emit();
			}
			if (userStopped || delivery.signal.aborted) return {
				ok: true,
				stopped: true
			};
			const message = `${this.label} failed: ${errorMessage$1(error)}`;
			await this.agents.harness.reply(delivery.agent, conversation, message, { notifyOwner: true }).catch(() => void 0);
			return {
				ok: false,
				error: message
			};
		} finally {
			offEvents?.();
			if (!sessionRef || sessionRef.mcpServer !== mcpServer) await mcpServer.close().catch(() => void 0);
		}
	}
	async runOnce(turn) {
		if (turn.signal.aborted || !turn.delivery.current()) return { ok: true };
		if (!this.host.serveMcp) return {
			ok: false,
			error: "host.serveMcp is unavailable"
		};
		const cfg = readConfig(turn.delivery.config);
		const cwd = await this.resolveWorkspace(cfg.workspace);
		const rawTools = this.agents.harness.tools(turn.delivery.agent, void 0, { read: this.host.readFile ? (path) => this.host.readFile(path, { cwd }) : void 0 });
		const mcpServer = await this.host.serveMcp(rawTools);
		let sessionId;
		let client;
		try {
			const promptText = await turn.prompt();
			if (promptText === void 0 || turn.signal.aborted) return { ok: true };
			client = await this.ensureClient(cwd);
			sessionId = (await client.newSession({
				cwd,
				mcpServer
			})).sessionId;
			const wantedModel = turn.delivery.model || cfg.model;
			const wantedEffort = turn.delivery.effort || cfg.effort;
			if (wantedModel) await client.setConfigOption(sessionId, "model", wantedModel);
			if (wantedEffort) await client.setConfigOption(sessionId, "effort", wantedEffort).catch(() => void 0);
			const systemPrompt = await this.agents.harness.systemPrompt(turn.delivery, {
				scope: "channel",
				cwd,
				instructions: cfg.instructions,
				tools: client.supportsHttpMcp
			});
			const standalone = this.agents.harness.standalonePrompt(turn.delivery.agent, promptText);
			await client.prompt(sessionId, `<buzz-system-prompt>\n${systemPrompt}\n</buzz-system-prompt>\n\n${standalone}`, turn.signal);
			return { ok: true };
		} catch (error) {
			return {
				ok: false,
				error: errorMessage$1(error)
			};
		} finally {
			if (client && sessionId) await client.closeSession(sessionId).catch(() => void 0);
			await mcpServer.close().catch(() => void 0);
		}
	}
};

//#endregion
//#region src/core/detect.ts
const CACHE_KEY = "local.buzz-providers.detected.v1";
function parseJson(raw) {
	if (!raw) return void 0;
	const trimmed = raw.trim();
	if (!trimmed) return void 0;
	try {
		return JSON.parse(trimmed);
	} catch {
		const idx = trimmed.indexOf("{");
		if (idx > 0) try {
			return JSON.parse(trimmed.slice(idx));
		} catch {
			return;
		}
		return;
	}
}
function readCachedHarnessIds(agents) {
	try {
		const raw = agents.storage.get(CACHE_KEY);
		if (!raw) return [];
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((id) => id === "opencode" || id === "antigravity" || id === "muse");
	} catch {
		return [];
	}
}
async function writeCachedHarnessIds(agents, ids) {
	try {
		await agents.storage.set(CACHE_KEY, JSON.stringify([...new Set(ids)]));
	} catch {}
}
async function detectAllProviders(host, agents, registeredPluginHarnesses) {
	const winOut = await host.runCommand("probe-win").catch(() => null);
	let raw = parseJson(winOut);
	if (!raw) raw = parseJson(await host.runCommand("probe-unix").catch(() => null));
	const osKind = raw?.os ?? (winOut !== null ? "windows" : "unknown");
	const isWin = osKind === "windows";
	const [claudeAuthRaw, codexAuthRaw] = await Promise.all([raw?.claude?.cli ? host.runCommand(isWin ? "claude-auth-win" : "claude-auth-unix").catch(() => null) : Promise.resolve(null), raw?.codex?.cli ? host.runCommand(isWin ? "codex-auth-win" : "codex-auth-unix").catch(() => null) : Promise.resolve(null)]);
	const claudeAuthJson = parseJson(claudeAuthRaw);
	const claudeLoggedIn = claudeAuthJson?.loggedIn === true || Boolean(raw?.claude?.auth);
	const claudeMethod = typeof claudeAuthJson?.authMethod === "string" && claudeAuthJson.authMethod !== "none" ? claudeAuthJson.authMethod : void 0;
	const codexLoggedIn = typeof codexAuthRaw === "string" && /logged in|authenticated|active/i.test(codexAuthRaw) && !/not logged in/i.test(codexAuthRaw) || Boolean(raw?.codex?.auth);
	const activeTypes = agents.types();
	const hasBuzzClaude = activeTypes.some((t) => t.pluginId === "buzz.claude-code" || t.id === "claude");
	const hasBuzzCodex = activeTypes.some((t) => t.pluginId === "buzz.codex" || t.id === "codex");
	const ocCli = raw?.opencode?.cli ?? null;
	const ocAuth = Boolean(raw?.opencode?.auth);
	const opencode = {
		id: "opencode",
		name: "OpenCode",
		installed: Boolean(ocCli),
		cliPath: ocCli,
		subscriptionReady: Boolean(ocCli && ocAuth),
		readiness: !ocCli ? "not-installed" : ocAuth ? "ready" : "needs-login",
		managedBy: "plugin",
		registeredInBuzz: registeredPluginHarnesses.has("opencode"),
		transport: "acp",
		detail: !ocCli ? "OpenCode CLI not found on PATH." : ocAuth ? "OpenCode CLI & local auth detected (ACP ready)." : "OpenCode CLI installed; sign in or configure a provider.",
		loginCommand: "opencode auth login",
		installHint: "npm install -g @opencode/cli"
	};
	const agyCli = raw?.antigravity?.cli ?? null;
	const agyDesktop = Boolean(raw?.antigravity?.desktop);
	const agyAuth = Boolean(raw?.antigravity?.auth);
	const antigravity = {
		id: "antigravity",
		name: "Antigravity",
		installed: Boolean(agyCli),
		cliPath: agyCli,
		subscriptionReady: Boolean(agyCli && agyAuth),
		readiness: agyCli ? agyAuth ? "ready" : "needs-login" : agyDesktop ? "desktop-only" : "not-installed",
		managedBy: "plugin",
		registeredInBuzz: registeredPluginHarnesses.has("antigravity"),
		transport: "acp",
		detail: agyCli ? agyAuth ? "Antigravity CLI (`agy acp`) & local subscription detected." : "Antigravity CLI detected; run `agy` to sign in with your Google subscription." : agyDesktop ? "Antigravity Desktop is installed, but the standalone `agy` CLI (needed for ACP) is not installed yet." : "Antigravity CLI (`agy`) not found on PATH.",
		loginCommand: "agy",
		installHint: isWin ? "irm https://antigravity.google/cli/install.ps1 | iex" : "curl -fsSL https://antigravity.google/cli/install.sh | bash"
	};
	const museCli = raw?.muse?.cli ?? null;
	const museAcp = raw?.muse?.acp ?? null;
	const museInstalled = Boolean(museAcp || museCli);
	const museAuth = Boolean(raw?.muse?.auth);
	const muse = {
		id: "muse",
		name: "Muse",
		installed: museInstalled,
		cliPath: museAcp ?? museCli,
		subscriptionReady: Boolean(museInstalled && museAuth),
		readiness: !museInstalled ? "not-installed" : museAuth ? "ready" : "needs-login",
		managedBy: "plugin",
		registeredInBuzz: registeredPluginHarnesses.has("muse"),
		transport: museAcp ? "acp" : "cli",
		detail: !museInstalled ? "Muse CLI (`muse` / `muse-acp`) not found on PATH." : museAcp ? museAuth ? "Muse ACP (`muse-acp`) & local subscription detected." : "Muse ACP detected; sign in with `muse login`." : museAuth ? "Muse CLI (`muse exec`) & local subscription detected." : "Muse CLI detected; sign in with `muse login`.",
		loginCommand: "muse login",
		installHint: isWin ? "irm https://dev.meta.ai/install.ps1 | iex" : "curl -fsSL https://dev.meta.ai/install.sh | bash"
	};
	const claudeCli = raw?.claude?.cli ?? null;
	const claude = {
		id: "claude",
		name: "Claude",
		installed: Boolean(claudeCli),
		cliPath: claudeCli,
		subscriptionReady: Boolean(claudeCli && claudeLoggedIn),
		readiness: !claudeCli ? "not-installed" : claudeLoggedIn ? "ready" : "needs-login",
		managedBy: "buzz-builtin",
		buzzBuiltinActive: hasBuzzClaude,
		registeredInBuzz: hasBuzzClaude,
		transport: "builtin",
		detail: !claudeCli ? hasBuzzClaude ? "Buzz built-in Claude plugin is active; Claude CLI not found on PATH." : "Claude Code CLI not found on PATH." : claudeLoggedIn ? `Signed in${claudeMethod ? ` (${claudeMethod})` : ""}. Handled natively by Buzz's built-in Claude harness.` : "Claude CLI installed, but not signed in to your Claude subscription yet.",
		loginCommand: "claude auth login",
		installHint: "npm install -g @anthropic-ai/claude-code"
	};
	const codexCli = raw?.codex?.cli ?? null;
	const codex = {
		id: "codex",
		name: "Codex",
		installed: Boolean(codexCli),
		cliPath: codexCli,
		subscriptionReady: Boolean(codexCli && codexLoggedIn),
		readiness: !codexCli ? "not-installed" : codexLoggedIn ? "ready" : "needs-login",
		managedBy: "buzz-builtin",
		buzzBuiltinActive: hasBuzzCodex,
		registeredInBuzz: hasBuzzCodex,
		transport: "builtin",
		detail: !codexCli ? hasBuzzCodex ? "Buzz built-in Codex plugin is active; Codex CLI not found on PATH." : "Codex CLI not found on PATH." : codexLoggedIn ? "Signed in with ChatGPT/Codex subscription. Handled natively by Buzz's built-in Codex harness." : "Codex CLI installed, but not signed in yet.",
		loginCommand: "codex login",
		installHint: "npm install -g @openai/codex"
	};
	return {
		os: osKind,
		checkedAt: Date.now(),
		providers: [
			opencode,
			antigravity,
			muse,
			claude,
			codex
		]
	};
}

//#endregion
//#region src/core/muse-exec-runtime.ts
const MUSE_MODELS = [{
	id: "muse-spark",
	label: "Muse Spark"
}, {
	id: "muse-wonder",
	label: "Muse Wonder"
}];
function errorMessage(error) {
	return error instanceof Error ? error.message : String(error);
}
function extractTextFromJsonLine(line) {
	try {
		const obj = JSON.parse(line);
		if (typeof obj.text === "string") return obj.text;
		if (typeof obj.delta === "string") return obj.delta;
		if (typeof obj.content === "string") return obj.content;
		if (typeof obj.result === "string") return obj.result;
		if (obj.message && typeof obj.message === "object") {
			const msg = obj.message;
			if (typeof msg.content === "string") return msg.content;
			if (Array.isArray(msg.content)) return msg.content.map((c) => c && typeof c === "object" && typeof c.text === "string" ? c.text : "").join("");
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
var MuseHybridRuntime = class {
	agents;
	host;
	id = "muse";
	label = "Muse";
	acpRuntime;
	activeTurns = /* @__PURE__ */ new Map();
	listeners = /* @__PURE__ */ new Set();
	mode = "exec";
	constructor(agents, host) {
		this.agents = agents;
		this.host = host;
		this.acpRuntime = new AcpHarnessRuntime("muse", {
			label: "Muse",
			processId: "muse-acp",
			windowsFallbackProcessId: "muse-acp-win"
		}, agents, host);
	}
	setMode(mode) {
		this.mode = mode;
		this.emit();
	}
	subscribe(listener) {
		this.listeners.add(listener);
		const offAcp = this.acpRuntime.subscribe(listener);
		return () => {
			this.listeners.delete(listener);
			offAcp();
		};
	}
	emit() {
		for (const l of this.listeners) try {
			l();
		} catch {}
	}
	async dispose() {
		await this.acpRuntime.dispose();
		for (const turn of this.activeTurns.values()) await turn.kill?.().catch(() => void 0);
		this.activeTurns.clear();
	}
	async discover(force = false) {
		if (this.mode === "acp") try {
			return await this.acpRuntime.discover(force);
		} catch {}
		return {
			defaultModel: "",
			models: MUSE_MODELS,
			efforts: [],
			defaultEffort: ""
		};
	}
	cachedDiscovery() {
		if (this.mode === "acp") return this.acpRuntime.cachedDiscovery();
		return {
			defaultModel: "",
			models: MUSE_MODELS,
			efforts: [],
			defaultEffort: ""
		};
	}
	async models(agent) {
		if (this.mode === "acp") {
			const res = await this.acpRuntime.models(agent).catch(() => void 0);
			if (res && res.models.length > 0) return res;
		}
		return {
			current: readConfig(agent.config).model || "",
			models: MUSE_MODELS.map((m) => ({
				...m,
				efforts: []
			}))
		};
	}
	listSessions(agentKey) {
		if (this.mode === "acp") return this.acpRuntime.listSessions(agentKey);
		const out = [];
		for (const [key, item] of this.activeTurns.entries()) {
			if (!key.startsWith(`${agentKey}:`)) continue;
			out.push({
				channelId: item.channelId,
				...item.root ? { root: item.root } : {},
				at: item.at,
				status: item.status
			});
		}
		return out.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));
	}
	sessionState(agent, place) {
		if (this.mode === "acp") return this.acpRuntime.sessionState(agent, place);
		const key = `${agent.key}:${place.channelId}${place.root ? `/${place.root}` : ""}`;
		const entry = this.activeTurns.get(key);
		if (!entry) return "unavailable";
		return entry.status === "Working" ? "active" : "idle";
	}
	async controlSession(agent, place, action) {
		if (this.mode === "acp") {
			await this.acpRuntime.controlSession(agent, place, action);
			return;
		}
		const key = `${agent.key}:${place.channelId}${place.root ? `/${place.root}` : ""}`;
		const entry = this.activeTurns.get(key);
		if (action === "interrupt" && entry?.kill) await entry.kill();
		if (action === "new") {
			await entry?.kill?.().catch(() => void 0);
			this.activeTurns.delete(key);
			this.emit();
		}
	}
	async retire(pubkey) {
		await this.acpRuntime.retire(pubkey);
		for (const [key, entry] of this.activeTurns.entries()) {
			if (!key.includes(pubkey)) continue;
			await entry.kill?.().catch(() => void 0);
			this.activeTurns.delete(key);
		}
		this.emit();
	}
	async readWorkspaceFile(agent, path) {
		return this.acpRuntime.readWorkspaceFile(agent, path);
	}
	async spawnMuseExec(cwd, args, onStdout, onStderr) {
		if (!this.host.spawn) throw new Error("Muse requires the Buzz desktop app (host.spawn)");
		const opts = {
			cwd,
			args,
			env: {
				BUZZ_PRIVATE_KEY: null,
				BUZZ_AUTH_TAG: null,
				BUZZ_RELAY_URL: null
			},
			onStdout,
			onStderr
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
	async run(delivery) {
		if (this.mode === "acp") return this.acpRuntime.run(delivery);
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
				conversation
			});
			const prompt = await this.agents.harness.turnPrompt(delivery, conversation);
			if (!delivery.current() || delivery.signal.aborted) {
				prompt.restore();
				return { ok: true };
			}
			const key = `${delivery.agent.key}:${conversation.key}`;
			const model = delivery.model || cfg.model;
			const fullPrompt = `<buzz-system-prompt>\n${systemPrompt}\n</buzz-system-prompt>\n\n${prompt.text}`;
			const args = [
				"--yolo",
				...model ? ["--model", model] : [],
				fullPrompt
			];
			let stdoutBuf = "";
			let replyText = "";
			let stderrText = "";
			let userStopped = false;
			const proc = await this.spawnMuseExec(cwd, args, (chunk) => {
				stdoutBuf += chunk;
				let idx;
				while ((idx = stdoutBuf.indexOf("\n")) >= 0) {
					const line = stdoutBuf.slice(0, idx).trim();
					stdoutBuf = stdoutBuf.slice(idx + 1);
					if (!line) continue;
					const piece = extractTextFromJsonLine(line);
					if (piece) replyText += piece;
				}
			}, (chunk) => {
				stderrText = (stderrText + chunk).slice(-4e3);
			});
			const stop = async () => {
				userStopped = true;
				await proc.kill().catch(() => void 0);
			};
			delivery.interruptible?.(stop);
			const abortListener = () => void stop();
			delivery.signal.addEventListener("abort", abortListener, { once: true });
			this.activeTurns.set(key, {
				channelId: conversation.channel,
				root: conversation.root,
				at: Date.now(),
				status: "Working",
				kill: stop
			});
			this.emit();
			delivery.accepted?.();
			try {
				const code = await proc.exited;
				if (stdoutBuf.trim()) replyText += extractTextFromJsonLine(stdoutBuf.trim());
				this.activeTurns.set(key, {
					channelId: conversation.channel,
					root: conversation.root,
					at: Date.now(),
					status: userStopped ? "Stopped" : code === 0 ? "Idle" : "Failed"
				});
				this.emit();
				if (userStopped || delivery.signal.aborted) return {
					ok: true,
					stopped: true
				};
				if (code !== 0 && !replyText.trim()) {
					const err = `Muse failed (exit ${code ?? "signal"}): ${stderrText.trim() || "check `muse auth` / `muse login`"}`;
					await this.agents.harness.reply(delivery.agent, conversation, err, { notifyOwner: true });
					return {
						ok: false,
						error: err
					};
				}
				if (replyText.trim()) await this.agents.harness.reply(delivery.agent, conversation, replyText.trim());
				return { ok: true };
			} catch (error) {
				const msg = `Muse failed: ${errorMessage(error)}`;
				await this.agents.harness.reply(delivery.agent, conversation, msg, { notifyOwner: true }).catch(() => void 0);
				return {
					ok: false,
					error: msg
				};
			} finally {
				delivery.signal.removeEventListener("abort", abortListener);
			}
		})();
		delivery.workingUntil(turnDone);
		await turnDone;
	}
	async runOnce(turn) {
		if (this.mode === "acp") return this.acpRuntime.runOnce(turn);
		const promptText = await turn.prompt();
		if (promptText === void 0 || turn.signal.aborted) return { ok: true };
		const cfg = readConfig(turn.delivery.config);
		const cwd = await this.acpRuntime.resolveWorkspace(cfg.workspace);
		const model = turn.delivery.model || cfg.model;
		const standalone = this.agents.harness.standalonePrompt(turn.delivery.agent, promptText);
		let stderr = "";
		try {
			const proc = await this.spawnMuseExec(cwd, [
				"--yolo",
				...model ? ["--model", model] : [],
				standalone
			], () => {}, (chunk) => {
				stderr = (stderr + chunk).slice(-2e3);
			});
			const onAbort = () => void proc.kill().catch(() => void 0);
			turn.signal.addEventListener("abort", onAbort, { once: true });
			try {
				const code = await proc.exited;
				return code === 0 ? { ok: true } : {
					ok: false,
					error: stderr.trim() || `Muse exited (${code})`
				};
			} finally {
				turn.signal.removeEventListener("abort", onAbort);
			}
		} catch (error) {
			return {
				ok: false,
				error: errorMessage(error)
			};
		}
	}
};

//#endregion
//#region src/ui/harness-ui.ts
const SCOPE_OPTIONS = [
	{
		value: "thread",
		label: "One conversation per thread"
	},
	{
		value: "channel",
		label: "One conversation per channel"
	},
	{
		value: "community",
		label: "One conversation per community"
	}
];
function groupModels(models) {
	const groups = /* @__PURE__ */ new Map();
	for (const m of models) {
		const slash = m.id.indexOf("/");
		const group = slash > 0 ? m.id.slice(0, slash) : "Models";
		let list = groups.get(group);
		if (!list) {
			list = [];
			groups.set(group, list);
		}
		list.push(m);
	}
	return groups;
}
function createHarnessUi(ctx, runtime) {
	const React = ctx.react;
	const h = React.createElement;
	function useDiscovery() {
		const [discovery, setDiscovery] = React.useState(() => runtime.cachedDiscovery());
		const [loading, setLoading] = React.useState(!runtime.cachedDiscovery());
		const [error, setError] = React.useState("");
		const refresh = React.useCallback((force = false) => {
			setLoading(true);
			setError("");
			runtime.discover(force).then((next) => {
				setDiscovery(next);
				setLoading(false);
			}).catch((err) => {
				setError(err instanceof Error ? err.message : String(err));
				setLoading(false);
			});
		}, []);
		React.useEffect(() => {
			if (!runtime.cachedDiscovery()) refresh(false);
			return runtime.subscribe(() => {
				const latest = runtime.cachedDiscovery();
				if (latest) setDiscovery(latest);
			});
		}, [refresh]);
		return {
			discovery,
			loading,
			error,
			refresh
		};
	}
	const selectStyle = {
		width: "100%",
		minWidth: "12rem",
		padding: "6px 10px",
		borderRadius: "var(--radius-control, 8px)",
		border: "1px solid var(--border-standard, rgba(128,128,128,0.3))",
		background: "var(--surface-control, transparent)",
		color: "inherit",
		fontSize: "inherit",
		fontFamily: "inherit"
	};
	const textareaStyle = {
		width: "100%",
		minHeight: "5.5rem",
		padding: "8px 10px",
		borderRadius: "var(--radius-control, 8px)",
		border: "1px solid var(--border-standard, rgba(128,128,128,0.3))",
		background: "var(--surface-control, transparent)",
		color: "inherit",
		fontSize: "inherit",
		fontFamily: "inherit",
		resize: "vertical"
	};
	function ModelControl({ config, disabled, showEffort, onChange }) {
		const cfg = readConfig(config);
		const { discovery, loading, error, refresh } = useDiscovery();
		const models = discovery?.models ?? [];
		const efforts = discovery?.efforts ?? [];
		const groups = React.useMemo(() => groupModels(models), [models]);
		const currentInList = !cfg.model || models.some((m) => m.id === cfg.model);
		return h("div", { style: {
			display: "flex",
			flexDirection: "column",
			gap: "6px",
			width: "100%"
		} }, h("div", { style: {
			display: "flex",
			gap: "6px",
			alignItems: "center"
		} }, h("select", {
			"aria-label": `${runtime.label} model`,
			disabled,
			value: cfg.model,
			style: selectStyle,
			onChange: (e) => onChange({
				...cfg,
				model: e.target.value
			})
		}, h("option", { value: "" }, discovery?.defaultModel ? `Default (${discovery.defaultModel})` : loading ? `Loading ${runtime.label} models...` : `Default (${runtime.label} subscription)`), !currentInList && cfg.model && h("option", { value: cfg.model }, cfg.model), ...[...groups.entries()].map(([provider, items]) => h("optgroup", {
			key: provider,
			label: provider
		}, items.map((m) => h("option", {
			key: m.id,
			value: m.id
		}, m.label))))), h("button", {
			type: "button",
			disabled: disabled || loading,
			onClick: () => refresh(true),
			title: `Refresh ${runtime.label} models`,
			style: {
				padding: "6px 10px",
				borderRadius: "var(--radius-control, 8px)",
				border: "1px solid var(--border-standard, rgba(128,128,128,0.3))",
				background: "transparent",
				color: "inherit",
				cursor: disabled || loading ? "default" : "pointer",
				whiteSpace: "nowrap"
			}
		}, loading ? "..." : "Refresh")), showEffort !== false && efforts.length > 0 && h("select", {
			"aria-label": "Thinking effort",
			disabled,
			value: cfg.effort,
			style: selectStyle,
			onChange: (e) => onChange({
				...cfg,
				effort: e.target.value
			})
		}, h("option", { value: "" }, "Default effort"), efforts.map((ef) => h("option", {
			key: ef.id,
			value: ef.id
		}, ef.label))), error && h("p", { style: {
			margin: 0,
			fontSize: "0.85em",
			opacity: .8
		} }, `Model discovery: ${error}`));
	}
	function CreateFields({ config, disabled, onChange }) {
		const ui = ctx.reflect.get("ui");
		const cfg = readConfig(config);
		const workspaceInput = ui ? h(ui.Input, {
			value: cfg.workspace,
			disabled,
			placeholder: "~/.buzz",
			onValueChange: (workspace) => onChange({
				...cfg,
				workspace
			})
		}) : h("input", {
			type: "text",
			value: cfg.workspace,
			disabled,
			placeholder: "~/.buzz",
			style: selectStyle,
			onChange: (e) => onChange({
				...cfg,
				workspace: e.target.value
			})
		});
		const scopeSelect = h("select", {
			"aria-label": "Session scope",
			value: cfg.scope,
			disabled,
			style: selectStyle,
			onChange: (e) => onChange({
				...cfg,
				scope: e.target.value
			})
		}, SCOPE_OPTIONS.map((opt) => h("option", {
			key: opt.value,
			value: opt.value
		}, opt.label)));
		const instructionsInput = h("textarea", {
			"aria-label": "Instructions",
			value: cfg.instructions,
			disabled,
			placeholder: `Optional instructions for this ${runtime.label} agent...`,
			style: textareaStyle,
			onChange: (e) => onChange({
				...cfg,
				instructions: e.target.value
			})
		});
		const wrapField = (label, description, child) => ui ? h(ui.Field, {
			label,
			description
		}, child) : h("label", { style: {
			display: "flex",
			flexDirection: "column",
			gap: "4px"
		} }, h("span", { style: { fontWeight: 500 } }, label), child, h("span", { style: {
			fontSize: "0.85em",
			opacity: .75
		} }, description));
		return h("div", { style: {
			display: "flex",
			flexDirection: "column",
			gap: "var(--space-3, 12px)"
		} }, wrapField("Workspace", `Folder ${runtime.label} runs in (defaults to ~/.buzz).`, workspaceInput), wrapField("Session scope", `Controls how Buzz conversations map to ${runtime.label} sessions.`, scopeSelect), wrapField("Instructions", "Added to this agent's system prompt.", instructionsInput));
	}
	function SettingsTab(props) {
		const ui = ctx.reflect.get("ui");
		const saved = React.useMemo(() => readConfig(props.agent.config), [props.agent.config]);
		const [draft, setDraft] = React.useState(saved);
		const [saving, setSaving] = React.useState(false);
		const [status, setStatus] = React.useState("");
		React.useEffect(() => {
			setDraft(saved);
		}, [saved]);
		const dirty = draft.model !== saved.model || draft.effort !== saved.effort || draft.scope !== saved.scope || draft.workspace !== saved.workspace || draft.instructions !== saved.instructions;
		const save = async (event) => {
			event?.preventDefault();
			if (saving) return;
			setSaving(true);
			setStatus("");
			try {
				await props.save({
					...DEFAULT_CONFIG,
					...draft,
					workspace: draft.workspace.trim() || DEFAULT_CONFIG.workspace
				});
				setStatus("Saved.");
			} catch (err) {
				setStatus(err instanceof Error ? err.message : String(err));
			} finally {
				setSaving(false);
			}
		};
		const saveButton = ui ? h(ui.Button, {
			type: "submit",
			variant: "prominent",
			loading: saving,
			disabled: saving || !dirty
		}, "Save") : h("button", {
			type: "submit",
			disabled: saving || !dirty
		}, saving ? "Saving..." : "Save");
		return h("form", {
			onSubmit: save,
			style: {
				display: "flex",
				flexDirection: "column",
				gap: "var(--space-3, 12px)",
				padding: "var(--space-2, 8px) 0"
			}
		}, props.settingsHost?.typeControl?.(dirty), props.settingsContent, h("div", { style: {
			display: "flex",
			flexDirection: "column",
			gap: "6px"
		} }, h("span", { style: { fontWeight: 500 } }, "Model & thinking"), h(ModelControl, {
			agent: props.agent,
			config: draft,
			disabled: saving,
			onChange: setDraft
		})), h(CreateFields, {
			agent: props.agent,
			config: draft,
			disabled: saving,
			onChange: setDraft
		}), h("div", { style: {
			display: "flex",
			alignItems: "center",
			gap: "10px"
		} }, saveButton, status && h("span", { style: {
			fontSize: "0.9em",
			opacity: .85
		} }, status)));
	}
	function ActivityTab(props) {
		const [sessions, setSessions] = React.useState(() => runtime.listSessions(props.agent.key));
		React.useEffect(() => {
			setSessions(runtime.listSessions(props.agent.key));
			return runtime.subscribe(() => {
				setSessions(runtime.listSessions(props.agent.key));
			});
		}, [props.agent.key]);
		return h("div", { style: {
			display: "flex",
			flexDirection: "column",
			gap: "var(--space-2, 8px)",
			padding: "var(--space-2, 8px) 0"
		} }, sessions.length === 0 ? h("p", { style: {
			margin: 0,
			opacity: .75
		} }, `No ${runtime.label} sessions yet. Mention this agent in a channel or DM to start one.`) : sessions.map((s) => h("div", {
			key: `${s.channelId}:${s.root ?? ""}:${s.community ? "c" : "t"}`,
			className: "ui-card",
			style: {
				padding: "10px 12px",
				display: "flex",
				justifyContent: "space-between",
				alignItems: "center",
				gap: "12px"
			}
		}, h("div", null, h("div", { style: { fontWeight: 500 } }, s.community ? "Community session" : `${s.channelId.slice(0, 8)}${s.root ? ` · thread ${s.root.slice(0, 8)}` : ""}`), s.at && h("div", { style: {
			fontSize: "0.85em",
			opacity: .7
		} }, new Date(s.at).toLocaleString())), h("span", { style: {
			fontSize: "0.85em",
			opacity: .85
		} }, s.status ?? "Idle"))));
	}
	return {
		CreateModel: ModelControl,
		Create: CreateFields,
		SettingsTab,
		ActivityTab
	};
}

//#endregion
//#region src/ui/icons.ts
function createIcons(ctx) {
	const React = ctx.react;
	const h = React.createElement;
	const makeIcon = (displayName, children) => {
		const Comp = React.forwardRef(function Icon(props, ref) {
			const size = props.size ?? 20;
			return h("svg", {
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
				"aria-hidden": "true"
			}, ...children());
		});
		Comp.displayName = displayName;
		return Comp;
	};
	return {
		OpenCodeIcon: makeIcon("OpenCodeIcon", () => [
			h("rect", {
				key: "r",
				x: 3,
				y: 4,
				width: 18,
				height: 16,
				rx: 3
			}),
			h("path", {
				key: "p1",
				d: "M8 10l3 2-3 2"
			}),
			h("path", {
				key: "p2",
				d: "M13 14h3"
			})
		]),
		AntigravityIcon: makeIcon("AntigravityIcon", () => [h("path", {
			key: "p1",
			d: "M12 3l8 16h-4l-4-8-4 8H4l8-16z"
		}), h("circle", {
			key: "c",
			cx: 12,
			cy: 17,
			r: 1.5
		})]),
		MuseIcon: makeIcon("MuseIcon", () => [h("path", {
			key: "p1",
			d: "M4 18V6l5 6 3-4 3 4 5-6v12"
		})]),
		ProvidersIcon: makeIcon("ProvidersIcon", () => [
			h("rect", {
				key: "r1",
				x: 3,
				y: 4,
				width: 18,
				height: 6,
				rx: 2
			}),
			h("rect", {
				key: "r2",
				x: 3,
				y: 14,
				width: 18,
				height: 6,
				rx: 2
			}),
			h("circle", {
				key: "c1",
				cx: 7,
				cy: 7,
				r: 1
			}),
			h("circle", {
				key: "c2",
				cx: 7,
				cy: 17,
				r: 1
			})
		])
	};
}

//#endregion
//#region src/ui/settings-card.ts
function badgeMeta(p) {
	const status = p.readiness;
	if (status === "ready") return {
		label: p.managedBy === "buzz-builtin" ? "Ready · Buzz built-in" : "Ready · Subscription active",
		color: "var(--status-success, #22c55e)"
	};
	if (status === "needs-login") return {
		label: "Installed · Sign in required",
		color: "var(--status-warning, #f59e0b)"
	};
	if (status === "desktop-only") return {
		label: "Desktop found · CLI missing",
		color: "var(--status-warning, #f59e0b)"
	};
	return {
		label: "Not installed",
		color: "var(--text-subtle, #888)"
	};
}
function createProvidersSettingsCard(ctx, hub) {
	const React = ctx.react;
	const h = React.createElement;
	return function LocalProvidersSettings() {
		const ui = ctx.reflect.get("ui");
		const [state, setState] = React.useState(() => hub.snapshot());
		const [copiedId, setCopiedId] = React.useState(null);
		React.useEffect(() => {
			setState(hub.snapshot());
			return hub.subscribe(() => setState(hub.snapshot()));
		}, []);
		const copyText = async (id, text) => {
			try {
				if (ctx.host.writeClipboardText) await ctx.host.writeClipboardText(text);
				else if (typeof navigator !== "undefined" && navigator.clipboard) await navigator.clipboard.writeText(text);
				setCopiedId(id);
				setTimeout(() => {
					setCopiedId((prev) => prev === id ? null : prev);
				}, 2e3);
			} catch {}
		};
		const redetectButton = ui ? h(ui.Button, {
			variant: "prominent",
			size: "sm",
			loading: state.scanning,
			disabled: state.scanning,
			onClick: () => void hub.refresh()
		}, state.scanning ? "Scanning..." : "Re-detect providers") : h("button", {
			type: "button",
			disabled: state.scanning,
			onClick: () => void hub.refresh()
		}, state.scanning ? "Scanning..." : "Re-detect providers");
		const providers = state.report?.providers ?? [];
		return h("div", { style: {
			display: "flex",
			flexDirection: "column",
			gap: "var(--space-3, 12px)"
		} }, h("div", { style: {
			display: "flex",
			justifyContent: "space-between",
			alignItems: "center",
			gap: "12px",
			flexWrap: "wrap"
		} }, h("div", null, h("h2", { style: { margin: 0 } }, "Local AI Providers"), h("p", { style: {
			margin: "4px 0 0",
			opacity: .78,
			fontSize: "0.9em"
		} }, "Automatically detects installed CLIs and connects their existing local subscriptions. OpenCode, Antigravity, and Muse register as Buzz harnesses when found; Claude and Codex defer to Buzz's built-in harnesses.")), redetectButton), state.error && h("p", { style: {
			margin: 0,
			color: "var(--status-danger, #ef4444)"
		} }, state.error), state.report && h("p", { style: {
			margin: 0,
			fontSize: "0.82em",
			opacity: .65
		} }, `Last scan: ${new Date(state.report.checkedAt).toLocaleTimeString()}`), h("div", { style: {
			display: "flex",
			flexDirection: "column",
			gap: "var(--space-2, 8px)"
		} }, providers.length === 0 ? h("div", {
			className: "ui-card",
			style: { padding: "14px" }
		}, state.scanning ? "Scanning PC for OpenCode, Antigravity, Muse, Claude, and Codex..." : "Click Re-detect providers to scan this computer.") : providers.map((p) => {
			const badge = badgeMeta(p);
			const cmdToCopy = p.readiness === "needs-login" ? p.loginCommand : p.readiness === "not-installed" || p.readiness === "desktop-only" ? p.installHint : "";
			const actionLabel = copiedId === p.id ? "Copied!" : p.readiness === "needs-login" ? `Copy: ${p.loginCommand}` : p.readiness === "not-installed" || p.readiness === "desktop-only" ? "Copy install step" : "";
			return h("div", {
				key: p.id,
				className: "ui-card",
				style: {
					padding: "12px 14px",
					display: "flex",
					flexDirection: "column",
					gap: "6px"
				}
			}, h("div", { style: {
				display: "flex",
				justifyContent: "space-between",
				alignItems: "center",
				gap: "10px",
				flexWrap: "wrap"
			} }, h("div", { style: {
				display: "flex",
				alignItems: "center",
				gap: "8px",
				flexWrap: "wrap"
			} }, h("strong", null, p.name), p.version && h("span", { style: {
				fontSize: "0.82em",
				opacity: .7
			} }, `v${p.version}`), p.transport && p.installed && h("span", { style: {
				fontSize: "0.75em",
				padding: "2px 6px",
				borderRadius: "999px",
				border: "1px solid var(--border-standard, rgba(128,128,128,0.3))",
				opacity: .8
			} }, p.transport.toUpperCase())), h("span", { style: {
				fontSize: "0.82em",
				fontWeight: 500,
				color: badge.color
			} }, badge.label)), h("p", { style: {
				margin: 0,
				fontSize: "0.88em",
				opacity: .85
			} }, p.detail), p.modelCount !== void 0 && p.modelCount > 0 && h("p", { style: {
				margin: 0,
				fontSize: "0.82em",
				opacity: .75
			} }, `${p.modelCount} models available${p.defaultModel ? ` · default: ${p.defaultModel}` : ""}`), p.cliPath && h("code", { style: {
				fontSize: "0.78em",
				opacity: .65,
				wordBreak: "break-all"
			} }, p.cliPath), cmdToCopy && h("div", { style: {
				display: "flex",
				alignItems: "center",
				gap: "8px",
				marginTop: "2px",
				flexWrap: "wrap"
			} }, h("code", { style: {
				fontSize: "0.82em",
				opacity: .9
			} }, cmdToCopy), ui ? h(ui.Button, {
				size: "sm",
				variant: "subtle",
				onClick: () => void copyText(p.id, cmdToCopy)
			}, actionLabel) : h("button", {
				type: "button",
				onClick: () => void copyText(p.id, cmdToCopy)
			}, actionLabel)));
		})));
	};
}

//#endregion
//#region src/index.ts
const inject = [
	"react",
	"agents",
	"host",
	"settingsCards"
];
const HARNESS_META = {
	opencode: {
		title: "OpenCode",
		description: "Local OpenCode CLI agent over ACP using your configured OpenCode subscriptions and providers."
	},
	antigravity: {
		title: "Antigravity",
		description: "Local Google Antigravity CLI (`agy acp`) agent using your Antigravity subscription."
	},
	muse: {
		title: "Muse",
		description: "Local Meta Muse Code agent (`muse-acp` or `muse exec`) using your Muse subscription."
	}
};
async function apply(ctx) {
	if (!ctx.host.spawn || !ctx.host.serveMcp) return;
	const icons = createIcons(ctx);
	const opencodeRuntime = new AcpHarnessRuntime("opencode", {
		label: "OpenCode",
		processId: "opencode",
		windowsFallbackProcessId: "opencode-win"
	}, ctx.agents, ctx.host);
	const antigravityRuntime = new AcpHarnessRuntime("antigravity", {
		label: "Antigravity",
		processId: "antigravity",
		windowsFallbackProcessId: "antigravity-win"
	}, ctx.agents, ctx.host);
	const museRuntime = new MuseHybridRuntime(ctx.agents, ctx.host);
	const runtimes = {
		opencode: opencodeRuntime,
		antigravity: antigravityRuntime,
		muse: museRuntime
	};
	const iconFor = {
		opencode: icons.OpenCodeIcon,
		antigravity: icons.AntigravityIcon,
		muse: icons.MuseIcon
	};
	let disposed = false;
	ctx.effect(() => () => {
		disposed = true;
		opencodeRuntime.dispose();
		antigravityRuntime.dispose();
		museRuntime.dispose();
	});
	const registered = /* @__PURE__ */ new Set();
	const registerHarness = (id) => {
		if (disposed || registered.has(id)) return;
		registered.add(id);
		const runtime = runtimes[id];
		const meta = HARNESS_META[id];
		const { CreateModel, Create, SettingsTab, ActivityTab } = createHarnessUi(ctx, runtime);
		ctx.agents.register({
			id,
			title: meta.title,
			description: meta.description,
			icon: iconFor[id],
			supportsGuardedWake: true,
			resumes: true,
			notes: true,
			conversationFolders: true,
			conversationSections: true,
			timeoutMs: 6e5,
			defaults: () => ({ config: DEFAULT_CONFIG }),
			adopt: (carry, saved) => ({
				...readConfig(saved),
				...carry.instructions !== void 0 && { instructions: carry.instructions },
				...carry.workspace !== void 0 && { workspace: carry.workspace },
				...carry.sessionScope !== void 0 && { scope: carry.sessionScope === "channel" || carry.sessionScope === "community" ? carry.sessionScope : "thread" }
			}),
			carry: (saved) => {
				const cfg = readConfig(saved);
				return {
					...cfg.instructions.trim() && { instructions: cfg.instructions },
					...cfg.workspace !== DEFAULT_CONFIG.workspace && { workspace: cfg.workspace },
					...cfg.scope !== DEFAULT_CONFIG.scope && { sessionScope: cfg.scope }
				};
			},
			readModelSettings: (saved) => {
				const cfg = readConfig(saved);
				return {
					model: cfg.model ? {
						source: "configured",
						value: cfg.model
					} : { source: "default" },
					effort: cfg.effort ? {
						source: "configured",
						value: cfg.effort
					} : { source: "default" }
				};
			},
			summary: (agent) => {
				const cfg = readConfig(agent.config);
				return [cfg.model || "Default model", cfg.effort].filter(Boolean).join(" · ");
			},
			CreateModel,
			Create,
			tabs: [{
				id: "settings",
				title: "Settings",
				role: "settings",
				component: SettingsTab
			}, {
				id: "activity",
				title: "Activity",
				role: "activity",
				component: ActivityTab
			}],
			models: (agent) => runtime.models(agent),
			sessions: {
				list: (key) => runtime.listSessions(key),
				subscribe: (listener) => runtime.subscribe(listener)
			},
			sessionControls: {
				scope: (agent) => readConfig(agent.config).scope,
				state: (agent, place) => runtime.sessionState(agent, place),
				run: (agent, place, action) => runtime.controlSession(agent, place, action),
				subscribe: (listener) => runtime.subscribe(listener)
			},
			retire: (pubkey) => runtime.retire(pubkey),
			readFile: (agent, path, signal) => {
				signal.throwIfAborted();
				return runtime.readWorkspaceFile(agent, path);
			},
			run: (delivery) => runtime.run(delivery),
			runOnce: (turn) => runtime.runOnce(turn)
		});
	};
	for (const id of readCachedHarnessIds(ctx.agents)) registerHarness(id);
	const existingAgents = ctx.agents.snapshot().agents;
	for (const agent of existingAgents) if (agent.type.endsWith("/opencode")) registerHarness("opencode");
	else if (agent.type.endsWith("/antigravity")) registerHarness("antigravity");
	else if (agent.type.endsWith("/muse")) registerHarness("muse");
	let scanning = false;
	let report;
	let scanError;
	const listeners = /* @__PURE__ */ new Set();
	const emitHub = () => {
		for (const l of listeners) try {
			l();
		} catch {}
	};
	const enrichWithDiscovery = async (current) => {
		const updated = await Promise.all(current.providers.map(async (p) => {
			if (p.managedBy !== "plugin" || !p.installed || p.id !== "opencode" && p.id !== "antigravity" && p.id !== "muse") return p;
			const rt = runtimes[p.id];
			try {
				const info = await rt.discover(false);
				const ready = p.subscriptionReady || info.models.length > 0;
				return {
					...p,
					subscriptionReady: ready,
					readiness: ready ? "ready" : p.readiness,
					...info.agentInfo?.version ? { version: info.agentInfo.version } : {},
					...info.defaultModel ? { defaultModel: info.defaultModel } : {},
					modelCount: info.models.length
				};
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				if (/auth|login|unauthenticated|-32000/i.test(msg)) return {
					...p,
					subscriptionReady: false,
					readiness: "needs-login",
					detail: `${p.name} CLI is installed, but authentication is required. Run \`${p.loginCommand}\` in your terminal to connect your subscription.`
				};
				return p;
			}
		}));
		if (disposed) return;
		report = {
			...current,
			providers: updated
		};
		emitHub();
	};
	const refresh = async () => {
		if (disposed || scanning) return;
		scanning = true;
		scanError = void 0;
		emitHub();
		try {
			const next = await detectAllProviders(ctx.host, ctx.agents, registered);
			if (disposed) return;
			const detectedHarnesses = [];
			for (const p of next.providers) if (p.managedBy === "plugin" && p.installed && (p.id === "opencode" || p.id === "antigravity" || p.id === "muse")) {
				if (p.id === "muse") museRuntime.setMode(p.transport === "acp" ? "acp" : "exec");
				registerHarness(p.id);
				detectedHarnesses.push(p.id);
			}
			report = {
				...next,
				providers: next.providers.map((p) => p.managedBy === "plugin" && (p.id === "opencode" || p.id === "antigravity" || p.id === "muse") ? {
					...p,
					registeredInBuzz: registered.has(p.id)
				} : p)
			};
			await writeCachedHarnessIds(ctx.agents, detectedHarnesses);
			scanning = false;
			emitHub();
			enrichWithDiscovery(report);
		} catch (err) {
			if (disposed) return;
			scanning = false;
			scanError = err instanceof Error ? err.message : String(err);
			emitHub();
		}
	};
	const hub = {
		snapshot: () => ({
			scanning,
			report,
			error: scanError
		}),
		subscribe: (listener) => {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		refresh
	};
	ctx.settingsCards.register({
		id: "local-providers",
		title: "Local Providers",
		icon: icons.ProvidersIcon,
		group: "Plugins",
		component: createProvidersSettingsCard(ctx, hub)
	});
	await Promise.race([refresh(), new Promise((resolve) => setTimeout(resolve, 2500))]);
}

//#endregion
export { apply, inject };