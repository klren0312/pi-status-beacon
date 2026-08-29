/**
 * Renders the dashboard state into a 960x540 4-bit grayscale frame.
 * Pure grayscale colors only - the e-ink panel shows 16 gray levels.
 */
import { createCanvas, GlobalFonts, type SKRSContext2D } from "@napi-rs/canvas";
import { FRAME_BYTES, FRAME_HEIGHT, FRAME_WIDTH } from "./protocol.ts";
import {
	formatClock,
	formatCost,
	formatDuration,
	formatTokens,
	type DashboardState,
} from "./state.ts";

const INK = "#000000";
const SECONDARY = "#333333";
const MUTED = "#777777";
const LINE = "#bbbbbb";
const FILL = "#f0f0f0";

const FONT_CANDIDATES = [
	"C:\\Windows\\Fonts\\msyh.ttc", // 微软雅黑
	"C:\\Windows\\Fonts\\simhei.ttf", // 黑体
	"C:\\Windows\\Fonts\\Deng.ttf", // 等线
	"/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
	"/System/Library/Fonts/PingFang.ttc",
	"sans-serif",
];
const MONO_CANDIDATES = [
	"C:\\Windows\\Fonts\\consola.ttf",
	"C:\\Windows\\Fonts\\lucon.ttf",
	"/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
	"/System/Library/Fonts/Menlo.ttc",
];

export interface FontOptions {
	fontFile?: string;
	monoFontFile?: string;
}

let fontCache: { main: string; mono: string; warned: boolean } | null = null;

function registerFirst(alias: string, candidates: (string | undefined)[]): string {
	for (const path of candidates) {
		if (!path) continue;
		try {
			if (GlobalFonts.registerFromPath(path, alias)) return path;
		} catch {
			// try next candidate
		}
	}
	return "sans-serif";
}

function ensureFonts(opts?: FontOptions): { main: string; mono: string; warned: boolean } {
	if (fontCache) return fontCache;
	const main = registerFirst("p3main", [opts?.fontFile, ...FONT_CANDIDATES]);
	const mono =
		main !== "sans-serif" && main !== opts?.fontFile
			? registerFirst("p3mono", [opts?.monoFontFile, ...MONO_CANDIDATES])
			: registerFirst("p3mono", [opts?.monoFontFile, ...MONO_CANDIDATES]);
	fontCache = { main: "p3main", mono: "p3mono", warned: main === "sans-serif" };
	return fontCache;
}

function font(family: string, size: number, bold = false): string {
	return `${bold ? "bold " : ""}${size}px ${family}`;
}

function ellipsize(ctx: SKRSContext2D, text: string, maxW: number): string {
	if (ctx.measureText(text).width <= maxW) return text;
	let lo = 0;
	let hi = text.length;
	while (lo < hi) {
		const mid = (lo + hi) >> 1;
		if (ctx.measureText(`${text.slice(0, mid)}...`).width <= maxW) lo = mid + 1;
		else hi = mid;
	}
	return `${text.slice(0, Math.max(0, lo - 1))}...`;
}

function isCjk(ch: string): boolean {
	const c = ch.codePointAt(0) ?? 0;
	return (
		(c >= 0x2e80 && c <= 0x9fff) ||
		(c >= 0xf900 && c <= 0xfaff) ||
		(c >= 0xff00 && c <= 0xffef) ||
		(c >= 0x3000 && c <= 0x303f)
	);
}

/** CJK-aware word wrap: CJK chars may break anywhere, latin runs break at spaces. */
function wrapText(
	ctx: SKRSContext2D,
	text: string,
	maxW: number,
	maxLines: number,
): { lines: string[]; truncated: boolean } {
	const lines: string[] = [];
	for (const paragraph of text.split("\n")) {
		if (lines.length >= maxLines) break;
		let line = "";
		let lastSpace = -1;
		for (const ch of paragraph) {
			if (ctx.measureText(line + ch).width <= maxW) {
				line += ch;
				if (ch === " ") lastSpace = line.length - 1;
				continue;
			}
			if (!isCjk(ch) && lastSpace > 0) {
				lines.push(line.slice(0, lastSpace));
				line = line.slice(lastSpace + 1) + ch;
			} else {
				lines.push(line);
				line = ch;
			}
			lastSpace = -1;
			if (lines.length >= maxLines) break;
		}
		if (lines.length >= maxLines) break;
		if (line) lines.push(line);
	}
	const consumed = lines.join("\n").length;
	return { lines, truncated: consumed < text.length };
}

function roundRect(ctx: SKRSContext2D, x: number, y: number, w: number, h: number, r: number): void {
	ctx.beginPath();
	ctx.moveTo(x + r, y);
	ctx.lineTo(x + w - r, y);
	ctx.quadraticCurveTo(x + w, y, x + w, y + r);
	ctx.lineTo(x + w, y + h - r);
	ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
	ctx.lineTo(x + r, y + h);
	ctx.quadraticCurveTo(x, y + h, x, y + h - r);
	ctx.lineTo(x, y + r);
	ctx.quadraticCurveTo(x, y, x + r, y);
	ctx.closePath();
}

function hline(ctx: SKRSContext2D, x1: number, x2: number, y: number, color = LINE): void {
	ctx.strokeStyle = color;
	ctx.lineWidth = 1;
	ctx.beginPath();
	ctx.moveTo(x1, y + 0.5);
	ctx.lineTo(x2, y + 0.5);
	ctx.stroke();
}

export interface RenderedFrame {
	gray: Uint8Array;
	png: Buffer;
}

export function renderDashboard(
	state: DashboardState,
	fontOpts?: FontOptions,
): RenderedFrame {
	const fonts = ensureFonts(fontOpts);
	const now = Date.now();
	const canvas = createCanvas(FRAME_WIDTH, FRAME_HEIGHT);
	const ctx = canvas.getContext("2d");
	ctx.fillStyle = "#ffffff";
	ctx.fillRect(0, 0, FRAME_WIDTH, FRAME_HEIGHT);
	ctx.textBaseline = "alphabetic";

	drawTopBar(ctx, fonts, state, now);
	drawPromptLine(ctx, fonts, state);
	drawStatsRow(ctx, fonts, state);
	drawActivityColumn(ctx, fonts, state, now);
	drawReplyColumn(ctx, fonts, state);
	drawFooter(ctx, fonts, state);

	const gray = to4BitGray(ctx.getImageData(0, 0, FRAME_WIDTH, FRAME_HEIGHT));
	return { gray, png: canvas.toBuffer("image/png") };
}

// ---------------------------------------------------------------- top bar

function drawTopBar(ctx: SKRSContext2D, fonts: { main: string; mono: string }, state: DashboardState, now: number): void {
	const working = state.status === "working";
	// status chip
	const chipX = 16;
	const chipY = 14;
	const chipH = 34;
	ctx.font = font(fonts.main, 19, true);
	const chipText = working ? "工作中" : "空闲";
	const chipW = ctx.measureText(chipText).width + 44;
	if (working) {
		ctx.fillStyle = INK;
		roundRect(ctx, chipX, chipY, chipW, chipH, 8);
		ctx.fill();
		// spinner: orbiting dot
		const phase = state.frameSeq % 4;
		const cx = chipX + 16;
		const cy = chipY + chipH / 2;
		const angles = [0, Math.PI / 2, Math.PI, (3 * Math.PI) / 2];
		ctx.fillStyle = "#ffffff";
		ctx.beginPath();
		ctx.arc(cx + 6 * Math.cos(angles[phase]), cy + 6 * Math.sin(angles[phase]), 3, 0, Math.PI * 2);
		ctx.fill();
		ctx.fillStyle = "#ffffff";
	} else {
		ctx.strokeStyle = SECONDARY;
		ctx.lineWidth = 1.5;
		roundRect(ctx, chipX, chipY, chipW, chipH, 8);
		ctx.stroke();
		ctx.beginPath();
		ctx.arc(chipX + 16, chipY + chipH / 2, 5, 0, Math.PI * 2);
		ctx.stroke();
		ctx.fillStyle = INK;
	}
	ctx.font = font(fonts.main, 19, true);
	ctx.fillText(chipText, chipX + 30, chipY + 24);

	// session + project
	const titleX = chipX + chipW + 16;
	ctx.fillStyle = INK;
	ctx.font = font(fonts.main, 25, true);
	const title = state.sessionName ?? state.promptPreview ?? "(新会话)";
	ctx.fillText(ellipsize(ctx, title, 470 - titleX), titleX, 39);
	ctx.fillStyle = MUTED;
	ctx.font = font(fonts.mono, 14);
	ctx.fillText(state.projectDir, titleX, 60);

	// right: model / thinking / elapsed
	ctx.textAlign = "right";
	ctx.fillStyle = INK;
	ctx.font = font(fonts.main, 20, true);
	ctx.fillText(ellipsize(ctx, state.model ?? "-", 420), 944, 34);
	let right2 = "";
	if (state.thinkingLevel) right2 += `思考 ${state.thinkingLevel}`;
	if (working && state.runStartMs) {
		right2 += `${right2 ? " · " : ""}已运行 ${formatDuration(now - state.runStartMs)}`;
	} else if (!working && state.runEndMs) {
		right2 += `${right2 ? " · " : ""}空闲 ${formatDuration(now - state.runEndMs)}`;
	}
	ctx.fillStyle = SECONDARY;
	ctx.font = font(fonts.main, 15);
	ctx.fillText(right2, 944, 58);
	ctx.textAlign = "left";

	hline(ctx, 16, 944, 72);
}

// ---------------------------------------------------------------- prompt

function drawPromptLine(ctx: SKRSContext2D, fonts: { main: string; mono: string }, state: DashboardState): void {
	const y = 80;
	const h = 30;
	ctx.fillStyle = FILL;
	roundRect(ctx, 16, y, 928, h, 6);
	ctx.fill();
	ctx.fillStyle = SECONDARY;
	ctx.font = font(fonts.main, 16);
	const prompt = state.promptPreview?.replace(/\s+/g, " ").trim();
	ctx.fillText(
		prompt ? `▸ ${ellipsize(ctx, prompt, 860)}` : "▸ (等待第一条指令)",
		28,
		y + 21,
	);
}

// ---------------------------------------------------------------- stats

function drawStatsRow(ctx: SKRSContext2D, fonts: { main: string; mono: string }, state: DashboardState): void {
	const top = 124;
	const cells: Array<{ label: string; value: string; sub?: string }> = [
		{ label: "输入 TOKENS", value: formatTokens(state.totals.input) },
		{ label: "输出 TOKENS", value: formatTokens(state.totals.output), sub: `缓存 R ${formatTokens(state.totals.cacheRead)} / W ${formatTokens(state.totals.cacheWrite)}` },
		{ label: "速度", value: state.tps != null ? `${state.tps.toFixed(1)} tok/s` : "-" },
		{ label: "费用", value: formatCost(state.totals.cost) },
		{ label: "轮次", value: `${state.turns}`, sub: `共 ${state.activity.length} 项活动` },
	];
	const cellW = 928 / 6;
	for (let i = 0; i < cells.length; i++) {
		const c = cells[i];
		const x = 16 + i * cellW;
		ctx.fillStyle = MUTED;
		ctx.font = font(fonts.main, 13);
		ctx.fillText(c.label, x, top);
		ctx.fillStyle = INK;
		ctx.font = font(fonts.main, 28, true);
		ctx.fillText(c.value, x, top + 36);
		if (c.sub) {
			ctx.fillStyle = MUTED;
			ctx.font = font(fonts.mono, 12);
			ctx.fillText(ellipsize(ctx, c.sub, cellW - 14), x, top + 56);
		}
	}
	// context usage cell with bar
	const x = 16 + 5 * cellW;
	ctx.fillStyle = MUTED;
	ctx.font = font(fonts.main, 13);
	ctx.fillText("CONTEXT", x, top);
	const percent = state.contextUsage?.percent;
	ctx.fillStyle = INK;
	ctx.font = font(fonts.main, 28, true);
	ctx.fillText(percent != null ? `${Math.round(percent)}%` : "-", x, top + 36);
	const barW = cellW - 20;
	ctx.strokeStyle = LINE;
	ctx.lineWidth = 1;
	ctx.strokeRect(x + 0.5, top + 48.5, barW, 8);
	if (percent != null) {
		ctx.fillStyle = INK;
		ctx.fillRect(x + 2, top + 50, Math.max(0, Math.min(1, percent / 100)) * (barW - 3), 5);
	}

	hline(ctx, 16, 944, 196);
}

// ---------------------------------------------------------------- activity

function drawActivityColumn(
	ctx: SKRSContext2D,
	fonts: { main: string; mono: string },
	state: DashboardState,
	now: number,
): void {
	const x = 16;
	const w = 452;
	ctx.fillStyle = MUTED;
	ctx.font = font(fonts.main, 15, true);
	ctx.fillText("实时活动", x, 222);

	// current tool box
	const boxY = 232;
	const boxH = 92;
	ctx.strokeStyle = LINE;
	ctx.lineWidth = 1.5;
	roundRect(ctx, x, boxY, w, boxH, 8);
	ctx.stroke();

	if (state.currentTool) {
		const t = state.currentTool;
		ctx.fillStyle = INK;
		ctx.font = font(fonts.mono, 15, true);
		const nameW = ctx.measureText(t.name).width + 20;
		roundRect(ctx, x + 12, boxY + 10, nameW, 24, 4);
		ctx.fill();
		ctx.fillStyle = "#ffffff";
		ctx.fillText(t.name, x + 22, boxY + 27);
		ctx.fillStyle = MUTED;
		ctx.font = font(fonts.mono, 13);
		ctx.fillText(`${formatDuration(now - t.startMs)}`, x + w - 12 - ctx.measureText(`${formatDuration(now - t.startMs)}`).width, boxY + 27);
		ctx.fillStyle = SECONDARY;
		ctx.font = font(fonts.mono, 15);
		const { lines, truncated } = wrapText(ctx, t.summary, w - 24, 3);
		lines.forEach((line, i) => ctx.fillText(line, x + 12, boxY + 50 + i * 20));
		if (truncated) {
			ctx.fillStyle = MUTED;
			ctx.fillText("...", x + 12, boxY + 50 + Math.min(3, lines.length) * 20);
		}
	} else if (state.status === "working") {
		ctx.fillStyle = SECONDARY;
		ctx.font = font(fonts.main, 18);
		ctx.fillText("模型思考中...", x + 14, boxY + 38);
		ctx.fillStyle = MUTED;
		ctx.font = font(fonts.main, 14);
		const elapsed = state.runStartMs ? `已运行 ${formatDuration(now - state.runStartMs)}` : "";
		ctx.fillText(elapsed, x + 14, boxY + 64);
	} else {
		ctx.fillStyle = SECONDARY;
		ctx.font = font(fonts.main, 16);
		const last = state.activity.length > 0 ? state.activity[state.activity.length - 1] : undefined;
		ctx.fillText(last ? `上次: ${last.label} ${last.state === "error" ? "失败" : "完成"}` : "尚无活动", x + 14, boxY + 36);
		ctx.fillStyle = MUTED;
		ctx.font = font(fonts.main, 14);
		const bits: string[] = [];
		if (state.tps != null) bits.push(`${state.tps.toFixed(1)} tok/s`);
		bits.push(`${state.turns} 轮`);
		ctx.fillText(bits.join(" · "), x + 14, boxY + 64);
	}

	// recent events
	ctx.fillStyle = MUTED;
	ctx.font = font(fonts.main, 15, true);
	ctx.fillText("最近事件", x, 352);
	const rows = state.activity.slice(-6);
	const rowH = 24;
	let y = 364;
	for (const item of rows) {
		if (y + rowH > 496) break;
		ctx.fillStyle = MUTED;
		ctx.font = font(fonts.mono, 13);
		ctx.fillText(formatClock(item.ts), x, y + 15);
		const iconX = x + 78;
		if (item.state === "ok") {
			ctx.strokeStyle = INK;
			ctx.lineWidth = 2;
			ctx.beginPath();
			ctx.moveTo(iconX, y + 13);
			ctx.lineTo(iconX + 4, y + 17);
			ctx.lineTo(iconX + 11, y + 6);
			ctx.stroke();
		} else if (item.state === "error") {
			ctx.strokeStyle = INK;
			ctx.lineWidth = 2;
			ctx.beginPath();
			ctx.moveTo(iconX, y + 6);
			ctx.lineTo(iconX + 10, y + 16);
			ctx.moveTo(iconX + 10, y + 6);
			ctx.lineTo(iconX, y + 16);
			ctx.stroke();
		} else {
			ctx.strokeStyle = MUTED;
			ctx.lineWidth = 1.5;
			ctx.beginPath();
			ctx.arc(iconX + 5, y + 11, 5, 0, Math.PI * 2);
			ctx.stroke();
		}
		const textX = x + 100;
		ctx.fillStyle = item.state === "error" ? INK : SECONDARY;
		ctx.font = font(fonts.mono, 14, item.state === "error");
		const label = item.detail ? `${item.label}  ${item.detail}` : item.label;
		ctx.fillText(ellipsize(ctx, label, w - 100), textX, y + 16);
		y += rowH;
	}
}

// ---------------------------------------------------------------- reply

function drawReplyColumn(ctx: SKRSContext2D, fonts: { main: string; mono: string }, state: DashboardState): void {
	const x = 486;
	const w = 458;
	vline(ctx, 470, 196, 504);
	ctx.fillStyle = MUTED;
	ctx.font = font(fonts.main, 15, true);
	ctx.fillText("最新回复", x, 222);

	const body = state.lastAssistantText?.trim();
	if (!body) {
		ctx.fillStyle = MUTED;
		ctx.font = font(fonts.main, 15);
		ctx.fillText("(尚无回复)", x, 250);
		return;
	}
	ctx.fillStyle = INK;
	ctx.font = font(fonts.main, 19);
	const maxLines = 9;
	const { lines, truncated } = wrapText(ctx, body, w, maxLines);
	lines.forEach((line, i) => ctx.fillText(line, x, 252 + i * 27));
	if (truncated) {
		ctx.fillStyle = MUTED;
		ctx.font = font(fonts.main, 13);
		ctx.fillText(`...(全文 ${body.length} 字,已截断)`, x, 252 + lines.length * 27 + 4);
	}
}

function vline(ctx: SKRSContext2D, x: number, y1: number, y2: number): void {
	ctx.strokeStyle = LINE;
	ctx.lineWidth = 1;
	ctx.beginPath();
	ctx.moveTo(x + 0.5, y1);
	ctx.lineTo(x + 0.5, y2);
	ctx.stroke();
}

// ---------------------------------------------------------------- footer

function drawFooter(ctx: SKRSContext2D, fonts: { main: string; mono: string }, state: DashboardState): void {
	hline(ctx, 16, 944, 508);
	const b = state.board;
	ctx.fillStyle = MUTED;
	ctx.font = font(fonts.main, 14);
	let left: string;
	if (b.connected) {
		const bits = ["PaperS3 已连接"];
		if (b.rssi != null) bits.push(`RSSI ${b.rssi}dBm`);
		if (b.battery != null && b.battery >= 0) {
			bits.push(`电量 ${Math.round(b.battery)}%${b.charging ? " 充电中" : ""}`);
		}
		left = bits.join(" · ");
	} else {
		left = "PaperS3 未连接 (板子连到本机 ws://<本机IP>:8787)";
	}
	ctx.fillText(left, 16, 530);
	ctx.textAlign = "right";
	ctx.fillStyle = MUTED;
	ctx.font = font(fonts.mono, 14);
	ctx.fillText(`更新 ${formatClock(state.lastFrameAt ?? Date.now())} · #${state.frameSeq}`, 944, 530);
	ctx.textAlign = "left";
}

// ---------------------------------------------------------------- conversion

function to4BitGray(img: ImageData): Uint8Array {
	const data = img.data;
	const out = new Uint8Array(FRAME_BYTES);
	for (let i = 0, p = 0; p < FRAME_BYTES; i += 8, p++) {
		const g1 = (data[i] * 2126 + data[i + 1] * 7152 + data[i + 2] * 722) / 10000;
		const g2 = (data[i + 4] * 2126 + data[i + 5] * 7152 + data[i + 6] * 722) / 10000;
		out[p] = ((g1 >> 4) << 4) | (g2 >> 4);
	}
	return out;
}
