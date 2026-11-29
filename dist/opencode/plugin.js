//#region src/opencode/acp.ts
const REQUEST_TIMEOUT_MS = 6e4;
function errorMessage$1(error) {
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
function extractDiscovery(configOptions) {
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
		defaultModel: typeof modelOpt?.currentValue === "string" ? modelOpt.currentValue : "",
		models,
		efforts,
		defaultEffort: typeof effortOpt?.currentValue === "string" ? effortOpt.currentValue : ""
	};
}
var OpenCodeAcpClient = class OpenCodeAcpClient {
	proc;
	pending = /* @__PURE__ */ new Map();
	sessionListeners = /* @__PURE__ */ new Map();
	nextId = 1;
	stdoutBuffer = "";
	stderrBuffer = "";
	alive = true;
	constructor(proc) {
		this.proc = proc;
		proc.exited.then((code) => {
			this.alive = false;
			const tail = this.stderrBuffer.trim().split("\n").at(-1);
			const reason = new Error(tail || `OpenCode ACP exited (${code ?? "signal"})`);
			for (const call of this.pending.values()) {
				if (call.timer) clearTimeout(call.timer);
				call.reject(reason);
			}
			this.pending.clear();
			this.sessionListeners.clear();
		});
	}
	static async start(host, cwd) {
		if (!host.spawn) throw new Error("OpenCode requires the Buzz desktop app (host.spawn)");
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
			proc = await host.spawn("opencode", spawnOptions);
		} catch (primaryError) {
			try {
				proc = await host.spawn("opencode-win", spawnOptions);
			} catch {
				throw primaryError;
			}
		}
		client = new OpenCodeAcpClient(proc);
		for (const chunk of earlyStderr) client.handleStderr(chunk);
		for (const chunk of earlyStdout) client.handleStdout(chunk);
		try {
			await client.request("initialize", {
				protocolVersion: 1,
				clientCapabilities: {},
				clientInfo: {
					name: "buzz-opencode-plugin",
					version: "0.1.0"
				}
			}, REQUEST_TIMEOUT_MS);
		} catch (error) {
			await client.kill().catch(() => void 0);
			throw error;
		}
		return client;
	}
	get running() {
		return this.alive;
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
		const mcpServers = options.mcpServer ? [{
			type: "http",
			name: "buzz",
			url: options.mcpServer.url,
			headers: options.mcpServer.headers
		}] : [];
		const result = await this.request("session/new", {
			cwd: options.cwd,
			mcpServers
		}, REQUEST_TIMEOUT_MS);
		if (!result?.sessionId) throw new Error("OpenCode ACP did not return a sessionId");
		return {
			sessionId: result.sessionId,
			configOptions: Array.isArray(result.configOptions) ? result.configOptions : []
		};
	}
	async loadSession(options) {
		const mcpServers = options.mcpServer ? [{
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
		if (!this.alive) throw new Error("OpenCode ACP is not running");
		await this.proc.write(`${JSON.stringify({
			jsonrpc: "2.0",
			method,
			params
		})}\n`);
	}
	async request(method, params, timeoutMs) {
		if (!this.alive) throw new Error("OpenCode ACP is not running");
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
				reject(/* @__PURE__ */ new Error(`OpenCode ACP timed out on ${method}`));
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
				reject(/* @__PURE__ */ new Error(`OpenCode write failed: ${errorMessage$1(err)}`));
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
//#region src/opencode/runtime.ts
const DEFAULT_CONFIG = {
	model: "",
	effort: "",
	scope: "thread",
	workspace: "~/.buzz",
	instructions: ""
};
const STORAGE_PREFIX = "local.buzz-providers.opencode.sessions.v1:";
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
function errorMessage(error) {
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
var OpenCodeRuntime = class {
	agents;
	host;
	client;
	clientPromise;
	discovery;
	discoveryPromise;
	live = /* @__PURE__ */ new Map();
	listeners = /* @__PURE__ */ new Set();
	disposed = false;
	constructor(agents, host) {
		this.agents = agents;
		this.host = host;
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
		if (this.disposed) throw new Error("OpenCode plugin is unloading");
		if (this.client?.running) return this.client;
		if (this.clientPromise) return this.clientPromise;
		this.clientPromise = (async () => {
			const cwd = await this.resolveWorkspace(cwdHint);
			const client = await OpenCodeAcpClient.start(this.host, cwd);
			if (this.disposed) {
				await client.kill().catch(() => void 0);
				throw new Error("OpenCode plugin is unloading");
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
			const info = extractDiscovery(created.configOptions);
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
		return `${STORAGE_PREFIX}${sessionKey}`;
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
		const prefix = `${STORAGE_PREFIX}${agentKey}:`;
		for (const key of this.agents.storage.keys()) {
			if (!key.startsWith(prefix)) continue;
			const sKey = key.slice(42);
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
		if (configOptions.length > 0 && !this.discovery) this.discovery = extractDiscovery(configOptions);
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
			const msg = "OpenCode requires desktop MCP support (host.serveMcp)";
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
				tools: true,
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
			const message = `OpenCode failed: ${errorMessage(error)}`;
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
				tools: true
			});
			const standalone = this.agents.harness.standalonePrompt(turn.delivery.agent, promptText);
			await client.prompt(sessionId, `<buzz-system-prompt>\n${systemPrompt}\n</buzz-system-prompt>\n\n${standalone}`, turn.signal);
			return { ok: true };
		} catch (error) {
			return {
				ok: false,
				error: errorMessage(error)
			};
		} finally {
			if (client && sessionId) await client.closeSession(sessionId).catch(() => void 0);
			await mcpServer.close().catch(() => void 0);
		}
	}
};

//#endregion
//#region src/opencode/ui.ts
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
function createOpenCodeUi(ctx, runtime) {
	const React = ctx.react;
	const h = React.createElement;
	const OpenCodeIcon = React.forwardRef(function OpenCodeIcon(props, ref) {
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
		}, h("rect", {
			x: 3,
			y: 4,
			width: 18,
			height: 16,
			rx: 3
		}), h("path", { d: "M8 10l3 2-3 2" }), h("path", { d: "M13 14h3" }));
	});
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
			"aria-label": "OpenCode model",
			disabled,
			value: cfg.model,
			style: selectStyle,
			onChange: (e) => onChange({
				...cfg,
				model: e.target.value
			})
		}, h("option", { value: "" }, discovery?.defaultModel ? `Default (${discovery.defaultModel})` : loading ? "Loading OpenCode models..." : "Default (OpenCode configured)"), !currentInList && cfg.model && h("option", { value: cfg.model }, cfg.model), ...[...groups.entries()].map(([provider, items]) => h("optgroup", {
			key: provider,
			label: provider
		}, items.map((m) => h("option", {
			key: m.id,
			value: m.id
		}, m.label))))), h("button", {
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
			placeholder: "Optional instructions for this OpenCode agent...",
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
		} }, wrapField("Workspace", "Folder OpenCode runs in (defaults to ~/.buzz).", workspaceInput), wrapField("Session scope", "Controls how Buzz conversations map to OpenCode ACP sessions.", scopeSelect), wrapField("Instructions", "Added to this agent's system prompt.", instructionsInput));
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
		} }, "No OpenCode sessions yet. Mention this agent in a channel or DM to start one.") : sessions.map((s) => h("div", {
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
		OpenCodeIcon,
		CreateModel: ModelControl,
		Create: CreateFields,
		SettingsTab,
		ActivityTab
	};
}

//#endregion
//#region src/opencode/index.ts
const inject = [
	"react",
	"agents",
	"host"
];
function apply(ctx) {
	if (!ctx.host.spawn || !ctx.host.serveMcp) return;
	const runtime = new OpenCodeRuntime(ctx.agents, ctx.host);
	ctx.effect(() => () => {
		runtime.dispose();
	});
	const { OpenCodeIcon, CreateModel, Create, SettingsTab, ActivityTab } = createOpenCodeUi(ctx, runtime);
	ctx.agents.register({
		id: "opencode",
		title: "OpenCode",
		description: "Local OpenCode CLI agent over ACP with Buzz tools via loopback HTTP MCP.",
		icon: OpenCodeIcon,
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
}

//#endregion
export { apply, inject };