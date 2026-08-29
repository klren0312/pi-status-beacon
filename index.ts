/**
 * pi extension: sync agent status to an M5Stack PaperS3 e-ink display.
 *
 * - Collects session/model/tool/usage state from pi events
 * - Renders a 960x540 4-bit grayscale dashboard on the PC
 * - Serves it over WebSocket (board pulls, PC pushes) with throttled refreshes
 *
 * Config: config.json next to this file, env overrides PIDISPLAY_* (see src/config.ts).
 */
import type { AssistantMessage, Usage } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { loadConfig, type PiDisplayConfig } from "./src/config.ts";
import { encodeFrame } from "./src/protocol.ts";
import { renderDashboard } from "./src/render.ts";
import {
	buildJsonStatus,
	emptyDashboard,
	formatCost,
	formatTokens,
	toolSummary,
	type ActivityItem,
	type DashboardState,
} from "./src/state.ts";
import { startDisplayServer, type DisplayServer } from "./src/server.ts";

// jiti transpiles extensions to CJS, so __dirname is available at runtime.
declare const __dirname: string;

const MODULE_DIR: string = typeof __dirname === "string" ? __dirname : ".";

function usageOf(message: AssistantMessage): Usage {
	return message.usage ?? {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

function assistantText(message: AssistantMessage): string {
	const parts: string[] = [];
	for (const block of message.content) {
		if (block.type === "text" && block.text.trim()) parts.push(block.text.trim());
	}
	return parts.join("\n\n");
}

function modelLabel(model: { provider: string; id: string } | undefined): string | undefined {
	return model ? `${model.provider}/${model.id}` : undefined;
}

export default function piDisplay(pi: ExtensionAPI): void {
	const cfg: PiDisplayConfig = loadConfig(MODULE_DIR);
	if (!cfg.enabled) return;

	let state: DashboardState | null = null;
	let server: DisplayServer | null = null;
	let lastCtx: ExtensionContext | undefined;
	let lastPng: Buffer | undefined;
	let dirty = false;
	let pendingTimer: ReturnType<typeof setTimeout> | null = null;
	let lastSendAt = 0;
	let framesPushed = 0;
	let lastError: string | undefined;
	let disposed = false;

	// Deferred callbacks (WS events, timers, server startup) must not touch a
	// captured ctx after session replacement/reload - the runner throws on
	// stale ctx and the throw would be uncaught inside those callbacks.
	function withCtx(fn: (ctx: ExtensionContext) => void): void {
		const ctx = lastCtx;
		if (!ctx || disposed) return;
		try {
			fn(ctx);
		} catch {
			lastCtx = undefined; // stale ctx - drop it until the next event
		}
	}

	function isAssistant(msg: unknown): msg is AssistantMessage {
		return !!msg && (msg as { role?: string }).role === "assistant";
	}

	function markDirty(): void {
		dirty = true;
		void flush();
	}

	function scheduleFlush(delayMs: number): void {
		if (pendingTimer) return;
		pendingTimer = setTimeout(() => {
			pendingTimer = null;
			void flush();
		}, delayMs);
		pendingTimer.unref?.();
	}

	function flush(): Promise<void> {
		if (!dirty || !state || !server?.hasClient()) return Promise.resolve();
		const wait = cfg.minIntervalMs - (Date.now() - lastSendAt);
		if (wait > 0) {
			scheduleFlush(wait + 20);
			return Promise.resolve();
		}
		pushFrame(false);
		return Promise.resolve();
	}

	function pushFrame(forceFull: boolean): void {
		if (!state || !server) return;
		// two client formats: binary e-ink frames and JSON status text
		const wantFrame = server.hasFrameClient();
		const wantJson = server.hasJsonClient();
		if (!wantFrame && !wantJson) return;
		try {
			const usage = lastCtx?.getContextUsage();
			if (usage) {
				state.contextUsage = {
					tokens: usage.tokens,
					contextWindow: usage.contextWindow,
					percent: usage.percent,
				};
			}
			state.lastFrameAt = Date.now();
			state.frameSeq = (state.frameSeq + 1) & 0xffff;
			let sent = 0;
			if (wantFrame) {
				const { gray, png } = renderDashboard(state, cfg);
				lastPng = png;
				// full refresh only on explicit triggers (reconnect/touch/push command);
				// the board decides when it needs a ghosting-clearing full refresh
				sent += server.pushBinary(encodeFrame(gray, state.frameSeq, forceFull));
			}
			if (wantJson) {
				sent += server.pushText(buildJsonStatus(state));
			}
			if (sent > 0) {
				framesPushed++;
				dirty = false;
				lastSendAt = Date.now();
				lastError = undefined;
			}
			updateStatusLine();
		} catch (err) {
			lastError = err instanceof Error ? err.message : String(err);
			updateStatusLine();
		}
	}

	function updateStatusLine(): void {
		const parts = [`pi-display ${server?.hasClient() ? "设备已连接" : "无设备"}`];
		if (state) {
			parts.push(`${formatTokens(state.totals.output)} tok`, formatCost(state.totals.cost));
		}
		if (lastError) parts.push(`错误: ${lastError}`);
		withCtx((ctx) => ctx.ui.setStatus("papers3", parts.join(" · ")));
	}

	function pushActivity(item: ActivityItem): void {
		if (!state) return;
		state.activity.push(item);
		if (state.activity.length > 12) state.activity = state.activity.slice(-12);
	}

	function ensureServer(): void {
		if (server) return;
		startDisplayServer(cfg.port, cfg.host, {
			onClientChange: (connected, ip) => {
				if (state) {
					state.board.connected = connected;
					state.board.lastSeen = Date.now();
					if (connected) state.board.ip = ip;
				}
				if (connected) {
					// board (re)attached: push the current frame, but no forced
					// full refresh - the board diffs and refreshes on its own,
					// so a flapping connection must not keep flashing the panel
					lastSendAt = 0;
					dirty = true;
					pushFrame(false);
				} else {
					updateStatusLine();
				}
			},
			onBoardMessage: (msg, ip) => {
				if (!state) return;
				state.board.lastSeen = Date.now();
				state.board.ip = ip;
				if (msg.type === "hello" || msg.type === "status") {
					// board telemetry only - must NOT trigger a frame push,
					// otherwise board status -> frame -> status loops forever
					if (typeof msg.fw === "string") state.board.fw = msg.fw;
					if (typeof msg.rssi === "number") state.board.rssi = msg.rssi;
					if (typeof msg.battery === "number") state.board.battery = msg.battery;
					if (typeof msg.charging === "boolean") state.board.charging = msg.charging;
					if (typeof msg.freeHeapKb === "number") state.board.freeHeapKb = msg.freeHeapKb;
					if (typeof msg.lastFrameMs === "number") state.board.lastFrameMs = msg.lastFrameMs;
					if (msg.refreshes && typeof msg.refreshes === "object") {
						state.board.refreshes = msg.refreshes as { partial: number; full: number };
					}
					updateStatusLine();
				} else if (msg.type === "reqframe") {
					lastSendAt = 0;
					pushFrame(false);
				}
			},
			getPreviewPng: () => lastPng,
		})
			.then((s) => {
				if (disposed) {
					// session was replaced while the server was starting
					void s.close();
					return;
				}
				server = s;
				withCtx((ctx) => {
					ctx.ui.notify(`pi-display 服务已启动: ws://<本机IP>:${s.port}`, "info");
				});
				updateStatusLine();
				markDirty();
			})
			.catch((err) => {
				lastError = err instanceof Error ? err.message : String(err);
				withCtx((ctx) => {
					ctx.ui.notify(
						`pi-display 服务启动失败(端口 ${cfg.port} 被占用?另一个 pi 会话可能已在运行): ${lastError}`,
						"error",
					);
				});
			});
	}

	// ------------------------------------------------------------- lifecycle

	pi.on("session_start", (_event, ctx) => {
		lastCtx = ctx;
		disposed = false;
		const fresh = emptyDashboard(basename(ctx.cwd));
		// restore totals / name / model / last reply from the session file (resume/fork)
		for (const entry of ctx.sessionManager.getEntries()) {
			if (entry.type === "session_info" && typeof entry.name === "string") {
				fresh.sessionName = entry.name;
			} else if (entry.type === "message") {
				const msg = entry.message;
				if (isAssistant(msg)) {
					const u = usageOf(msg);
					fresh.totals.input += u.input || 0;
					fresh.totals.output += u.output || 0;
					fresh.totals.cacheRead += u.cacheRead || 0;
					fresh.totals.cacheWrite += u.cacheWrite || 0;
					fresh.totals.cost += u.cost?.total || 0;
					const text = assistantText(msg);
					if (text) fresh.lastAssistantText = text;
				} else if ((msg as { role?: string }).role === "user") {
					const content = (msg as { content?: unknown }).content;
					if (typeof content === "string") {
						fresh.promptPreview = content.split("\n")[0];
					} else if (Array.isArray(content)) {
						const first = content.find((b) => (b as { type?: string }).type === "text");
						if (first) {
							fresh.promptPreview = String((first as { text: string }).text).split("\n")[0];
						}
					}
				}
			}
		}
		if (ctx.model) fresh.model = modelLabel(ctx.model);
		if (ctx.thinkingLevel) fresh.thinkingLevel = String(ctx.thinkingLevel);
		const prev = state;
		fresh.board = prev?.board ?? fresh.board;
		state = fresh;
		ensureServer();
		markDirty();
	});

	pi.on("session_info_changed", (event) => {
		if (!state) return;
		state.sessionName = event.name;
		markDirty();
	});

	pi.on("model_select", (event) => {
		if (!state) return;
		state.model = modelLabel(event.model);
		markDirty();
	});

	pi.on("thinking_level_select", (_event, ctx) => {
		if (!state) return;
		state.thinkingLevel = ctx.thinkingLevel ? String(ctx.thinkingLevel) : undefined;
		markDirty();
	});

	pi.on("before_agent_start", (event) => {
		if (!state) return;
		state.status = "working";
		state.promptPreview = event.prompt.split("\n")[0].slice(0, 300);
		state.runStartMs = Date.now();
		state.runEndMs = undefined;
		state.runOutput = 0;
		state.turns = 0;
		state.tps = undefined;
		state.currentTool = undefined;
		markDirty();
	});

	pi.on("message_end", (event) => {
		if (!state || !isAssistant(event.message)) return;
		const msg = event.message;
		const u = usageOf(msg);
		state.totals.input += u.input || 0;
		state.totals.output += u.output || 0;
		state.totals.cacheRead += u.cacheRead || 0;
		state.totals.cacheWrite += u.cacheWrite || 0;
		state.totals.cost += u.cost?.total || 0;
		state.runOutput += u.output || 0;
		const text = assistantText(msg);
		if (text) state.lastAssistantText = text;
		if (msg.stopReason === "error" && msg.errorMessage) {
			pushActivity({ ts: Date.now(), label: "模型错误", detail: msg.errorMessage.slice(0, 120), state: "error" });
		}
		markDirty();
	});

	pi.on("turn_end", (event) => {
		if (!state) return;
		state.turns = event.turnIndex + 1;
		markDirty();
	});

	pi.on("tool_execution_start", (event) => {
		if (!state) return;
		const summary = toolSummary(event.toolName, event.args);
		state.currentTool = { id: event.toolCallId, name: event.toolName, summary, startMs: Date.now() };
		pushActivity({
			id: event.toolCallId,
			ts: Date.now(),
			label: event.toolName,
			detail: summary,
			state: "running",
		});
		markDirty();
	});

	pi.on("tool_execution_end", (event) => {
		if (!state) return;
		// parallel tools: match by toolCallId, fall back to the newest running item
		let target = [...state.activity].reverse().find((a) => a.state === "running" && a.id === event.toolCallId);
		if (!target) target = [...state.activity].reverse().find((a) => a.state === "running");
		if (target) target.state = event.isError ? "error" : "ok";
		if (state.currentTool?.id === event.toolCallId) state.currentTool = undefined;
		if (event.isError) {
			pushActivity({ ts: Date.now(), label: `${event.toolName} 失败`, state: "error" });
		}
		markDirty();
	});

	pi.on("agent_settled", (_event, ctx) => {
		if (!state) return;
		state.status = "idle";
		state.runEndMs = Date.now();
		if (state.runStartMs && state.runOutput > 0) {
			const elapsed = (state.runEndMs - state.runStartMs) / 1000;
			if (elapsed > 0.5) state.tps = state.runOutput / elapsed;
		}
		const usage = ctx.getContextUsage();
		if (usage) {
			state.contextUsage = {
				tokens: usage.tokens,
				contextWindow: usage.contextWindow,
				percent: usage.percent,
			};
		}
		markDirty();
	});

	pi.on("session_shutdown", () => {
		if (pendingTimer) {
			clearTimeout(pendingTimer);
			pendingTimer = null;
		}
		if (state && server?.hasClient()) {
			state.status = "idle";
			lastSendAt = 0;
			pushFrame(false);
		}
		// drop the ctx reference BEFORE closing the server: its close events
		// fire asynchronously and must not touch the (soon stale) ctx
		disposed = true;
		lastCtx = undefined;
		const s = server;
		server = null;
		state = null;
		void s?.close();
	});

	// ------------------------------------------------------------- command

	pi.registerCommand("pi-display", {
		description: "显示服务/设备状态 (push=强制全刷一帧)",
		handler: async (args, ctx) => {
			if (!ctx.hasUI) return;
			const arg = args.trim();
			if (arg === "push") {
				lastSendAt = 0;
				pushFrame(true);
				ctx.ui.notify(
					server?.hasClient() ? "已推送整帧(全刷)" : "板子未连接,无帧可推",
					server?.hasClient() ? "info" : "error",
				);
				return;
			}
			const lines = [
				`服务: ${server ? `${cfg.host}:${server.port}` : `启动失败 ${lastError ?? ""}`}`,
				`板子: ${server?.hasClient() ? `已连接 ${state?.board.ip ?? ""}` : "未连接"}`,
				`已推帧: ${framesPushed}`,
				`设备刷新: 局部 ${state?.board.refreshes?.partial ?? "-"} / 全刷 ${state?.board.refreshes?.full ?? "-"}(上帧耗时 ${state?.board.lastFrameMs ?? "-"}ms)`,
				`调试: http://localhost:${cfg.port}/preview.png`,
			];
			if (state) {
				lines.push(
					`会话: ${state.sessionName ?? "(未命名)"}`,
					`tokens ${formatTokens(state.totals.output)} · ${formatCost(state.totals.cost)}`,
				);
			}
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}

function basename(p: string): string {
	const norm = p.replace(/\\/g, "/");
	const idx = norm.lastIndexOf("/");
	return idx >= 0 ? norm.slice(idx + 1) : norm;
}
