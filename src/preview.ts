/** Renders a sample dashboard frame to preview.png and verifies the frame codec round-trip. */
import { writeFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { decodeHeader, encodeFrame, FRAME_BYTES } from "./protocol.ts";
import { renderDashboard } from "./render.ts";
import { emptyDashboard, toolSummary } from "./state.ts";

const state = emptyDashboard("D:\\Projects\\zcode");
state.sessionName = "PaperS3 墨水屏监控插件";
state.model = "anthropic/claude-sonnet-4-5";
state.thinkingLevel = "high";
state.status = "working";
state.promptPreview = "需要写一个pi的插件用来同步当前agent的数据到我的m5stack开发板上显示";
state.runStartMs = Date.now() - 184_000;
state.turns = 7;
state.currentTool = {
	name: "bash",
	summary: toolSummary("bash", { command: "npm run check 2>&1 | tail -20" }),
	startMs: Date.now() - 9_000,
};
const now = Date.now();
state.activity = [
	{ ts: now - 155_000, label: "read", detail: "pi/packages/coding-agent/docs/extensions.md", state: "ok" },
	{ ts: now - 131_000, label: "grep", detail: "getContextUsage packages/coding-agent/src", state: "ok" },
	{ ts: now - 98_000, label: "write", detail: "papers3-monitor/extension/src/protocol.ts", state: "ok" },
	{ ts: now - 62_000, label: "edit", detail: "papers3-monitor/extension/index.ts", state: "ok" },
	{ ts: now - 31_000, label: "bash", detail: "node src/preview.ts", state: "error" },
	{ ts: now - 9_000, label: "bash", detail: "npm run check 2>&1 | tail -20", state: "running" },
];
state.totals = { input: 1_234_567, output: 34_500, cacheRead: 890_000, cacheWrite: 210_000, cost: 0.4231 };
state.contextUsage = { tokens: 96_400, contextWindow: 200_000, percent: 48.2 };
state.tps = 41.7;
state.lastAssistantText =
	"扩展已经写好了:事件采集用 session_start / tool_execution_* / agent_settled 这几个钩子,tokens 和费用从 message_end 的 usage 累加,resume 时从 sessionManager 的 entries 里恢复累计值。渲染在 PC 端完成,960x540 的 4bit 灰度帧 zlib 压缩后一帧大约 40KB,板子收到直接上屏,固件不用管布局。下一步是烧固件,把 WiFi 和你的 PC IP 填进 secrets.h 就能跑起来了。";
state.board = {
	connected: true,
	ip: "192.168.1.42",
	rssi: -52,
	battery: 87,
	charging: false,
	refreshes: { partial: 12, full: 2 },
	lastFrameMs: 182,
};
state.lastFrameAt = Date.now();
state.frameSeq = 42;

const { gray, png } = renderDashboard(state);
writeFileSync("preview.png", png);

// codec round-trip check
const wire = encodeFrame(gray, 42, false);
const header = decodeHeader(wire);
if (!header) throw new Error("decodeHeader failed");
if (header.rawLen !== FRAME_BYTES) throw new Error(`rawLen mismatch: ${header.rawLen}`);
const restored = inflateSync(wire.subarray(16));
if (restored.length !== gray.length) throw new Error("length mismatch");
for (let i = 0; i < gray.length; i++) {
	if (restored[i] !== gray[i]) throw new Error(`payload mismatch at ${i}`);
}

console.log(`preview.png written (${png.length} bytes)`);
console.log(`gray frame: ${gray.length} bytes, wire: ${wire.length} bytes (${Math.round((wire.length / gray.length) * 100)}%)`);
console.log("codec round-trip: OK");
