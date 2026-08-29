/** Dashboard state shared by the event collector, the renderer and the preview tool. */

export interface ActivityItem {
	/** toolCallId, so end events can be matched back to the start event. */
	id?: string;
	ts: number;
	label: string;
	detail?: string;
	state: "running" | "ok" | "error";
}

export interface BoardInfo {
	connected: boolean;
	lastSeen?: number;
	ip?: string;
	fw?: string;
	rssi?: number;
	battery?: number;
	charging?: boolean;
	freeHeapKb?: number;
	refreshes?: { partial: number; full: number };
	lastFrameMs?: number;
}

export interface Totals {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
}

export interface DashboardState {
	projectDir: string;
	sessionName?: string;
	model?: string;
	thinkingLevel?: string;
	status: "idle" | "working";
	/** First line of the current / last user prompt. */
	promptPreview?: string;
	runStartMs?: number;
	runEndMs?: number;
	/** Assistant output tokens of the current run (for tok/s). */
	runOutput: number;
	turns: number;
	tps?: number;
	currentTool?: { id?: string; name: string; summary: string; startMs: number };
	/** Newest last, capped by the collector. */
	activity: ActivityItem[];
	totals: Totals;
	contextUsage?: { tokens: number | null; contextWindow: number; percent: number | null };
	lastAssistantText?: string;
	board: BoardInfo;
	lastFrameAt?: number;
	frameSeq: number;
}

export function emptyDashboard(projectDir: string): DashboardState {
	return {
		projectDir,
		status: "idle",
		runOutput: 0,
		turns: 0,
		activity: [],
		totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 },
		board: { connected: false },
		frameSeq: 0,
	};
}

/** Short, human-readable summary of a tool call for the activity feed. */
export function toolSummary(name: string, args: unknown): string {
	const a = (args ?? {}) as Record<string, unknown>;
	const pick = (...keys: string[]): string | undefined => {
		for (const key of keys) {
			const v = a[key];
			if (typeof v === "string" && v.length > 0) return v;
		}
		return undefined;
	};
	const raw =
		pick("command", "path", "pattern", "query", "url", "skill", "name") ??
		JSON.stringify(a) === "{}"
			? name
			: JSON.stringify(a);
	const flat = raw.replace(/\s+/g, " ").trim();
	return flat.length > 160 ? `${flat.slice(0, 157)}...` : flat;
}

export function formatTokens(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
	return `${Math.round(n)}`;
}

export function formatCost(n: number): string {
	if (n >= 1) return `$${n.toFixed(2)}`;
	if (n >= 0.01) return `$${n.toFixed(3)}`;
	return `$${n.toFixed(4)}`;
}

export function formatDuration(ms: number): string {
	const s = Math.max(0, Math.floor(ms / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	if (m < 60) return `${m}m${String(s % 60).padStart(2, "0")}s`;
	const h = Math.floor(m / 60);
	return `${h}h${String(m % 60).padStart(2, "0")}m`;
}

export function formatClock(ts: number): string {
	const d = new Date(ts);
	const p = (n: number) => String(n).padStart(2, "0");
	return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

// ---------------------------------------------------------------------------
// JSON status payload for small clients (e.g. Cardputer TFT): ASCII-only so
// devices without CJK fonts can render every field.
// ---------------------------------------------------------------------------

/** Collapse to printable ASCII, whitespace-normalized, length-capped. */
export function toAscii(s: string | undefined, maxLen: number): string {
	if (!s) return "";
	let out = "";
	for (const ch of s) {
		const c = ch.codePointAt(0) ?? 0;
		if (c >= 32 && c <= 126) out += ch;
		else if (c === 10 || c === 13 || c === 9) out += " ";
		if (out.length >= maxLen) break;
	}
	return out.replace(/\s+/g, " ").trim().slice(0, maxLen);
}

export function buildJsonStatus(state: DashboardState): string {
	return JSON.stringify({
		v: 1,
		status: state.status,
		session: toAscii(state.sessionName ?? state.promptPreview, 60),
		model: toAscii(state.model, 40),
		think: toAscii(state.thinkingLevel, 8),
		in: state.totals.input,
		out: state.totals.output,
		cost: Number(state.totals.cost.toFixed(4)),
		ctx: state.contextUsage?.percent ?? null,
		tps: state.tps != null ? Number(state.tps.toFixed(1)) : null,
		turns: state.turns,
		tool: state.currentTool
			? { n: toAscii(state.currentTool.name, 20), d: toAscii(state.currentTool.summary, 90) }
			: null,
		act: state.activity.slice(-5).map((a) => ({
			s: a.state === "ok" ? 1 : a.state === "error" ? 2 : 0,
			l: toAscii(a.label, 16),
			d: toAscii(a.detail, 70),
		})),
		reply: toAscii(state.lastAssistantText, 400),
	});
}
