/** Integration test: fake PaperS3 client. Verifies UDP discovery + chunked transport + frame decode. */
import { createSocket } from "node:dgram";
import { inflateSync } from "node:zlib";
import { WebSocket } from "ws";
import {
	createChunkAssembler,
	decodeHeader,
	encodeFrame,
	FRAME_BYTES,
} from "./protocol.ts";
import { startDisplayServer } from "./server.ts";
import { buildJsonStatus, emptyDashboard, toolSummary } from "./state.ts";
import { renderDashboard } from "./render.ts";

const PORT = 8791;

function probeDiscovery(port: number): Promise<string> {
	return new Promise((resolve, reject) => {
		const sock = createSocket({ type: "udp4" });
		const timer = setTimeout(() => {
			sock.close();
			reject(new Error("discovery: no reply within 2s"));
		}, 2000);
		sock.on("message", (msg, rinfo) => {
			const text = msg.toString("latin1");
			if (text.startsWith("P3D1!")) {
				clearTimeout(timer);
				sock.close();
				resolve(`${rinfo.address}:${text.slice(4)}`);
			}
		});
		sock.send(Buffer.from("P3D1?", "latin1"), port, "127.0.0.1");
	});
}

const state = emptyDashboard("D:\\test");
state.status = "working";
state.sessionName = "集成测试-多分块传输验证";
state.model = "test/model";
state.thinkingLevel = "high";
state.promptPreview = "验证 P3C1 分块重组逻辑,内容要足够丰富让压缩后超过一个 chunk";
state.runStartMs = Date.now() - 90_000;
state.turns = 5;
state.currentTool = { name: "bash", summary: toolSummary("bash", { command: "npm run check 2>&1 | tail -20" }), startMs: Date.now() - 8_000 };
state.totals = { input: 800_000, output: 21_000, cacheRead: 500_000, cacheWrite: 90_000, cost: 0.2131 };
state.contextUsage = { tokens: 51_200, contextWindow: 200_000, percent: 25.6 };
state.lastAssistantText = `这是一段用于撑大帧体积的正文。渲染器会把这段文字排进右列阅读区,字符量足够多时,整帧 zlib 压缩后会超过单个传输分块的上限(11KB),从而在传输层被拆成多个 P3C1 分块。板子端固件按 chunkIndex 顺序重组,校验 totalLen 与 chunkCount,拼出完整的 P3S1 帧后再做 zlib 解压与 CRC32 校验,最后差分上屏。`.repeat(3);
state.board.connected = true;

const { gray } = renderDashboard(state);
const wire = encodeFrame(gray, 7, false);

const server = await startDisplayServer(PORT, "127.0.0.1", {
	onClientChange: (connected) => console.log(`client change: ${connected}`),
	onBoardMessage: (msg) => console.log(`board msg: ${JSON.stringify(msg)}`),
	getPreviewPng: () => undefined,
});
console.log(`server listening on ${server.port}`);

const discovered = await probeDiscovery(PORT);
console.log(`discovery OK: ${discovered}`);
if (!discovered.endsWith(`!${server.port}`)) throw new Error("discovery: wrong port in reply");

const ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
const assembler = createChunkAssembler();
let frames = 0;
let chunksSeen = 0;

ws.on("open", () => {
	ws.send(JSON.stringify({ type: "hello", fw: "test", rssi: -50, battery: 90 }));
	server.pushBinary(wire);
});

	ws.on("message", (data, isBinary) => {
		if (!isBinary) {
			console.log(`unexpected text on frame client: ${data.toString()}`);
			return;
		}
		chunksSeen++;
		const message = assembler.push(data as Buffer);
		if (!message) return;

		const header = decodeHeader(message);
		if (!header) throw new Error("bad header");
		const payload = inflateSync(message.subarray(16));
		if (payload.length !== header.rawLen) throw new Error("length mismatch");
		if (!payload.equals(Buffer.from(gray))) throw new Error("payload mismatch");
		frames++;
		console.log(
			`frame OK: seq=${header.seq} rawLen=${header.rawLen} chunks=${chunksSeen} wire=${message.length} bytes`,
		);
		ws.send(JSON.stringify({ type: "reqframe" }));

		// JSON-mode client: opts in via hello, must receive text status only
		const ws2 = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
		ws2.on("open", () => {
			ws2.send(JSON.stringify({ type: "hello", fmt: "json" }));
			setTimeout(() => server.pushText(buildJsonStatus(state)), 50);
		});
		ws2.on("message", (data2, isBinary2) => {
			if (isBinary2) throw new Error("json client must not receive binary");
			const obj = JSON.parse(data2.toString()) as { status: string; model: string };
			if (obj.status !== "working" || obj.model !== "test/model") {
				throw new Error("json payload mismatch");
			}
			console.log(`json client OK: status=${obj.status} model=${obj.model}`);
			setTimeout(async () => {
				ws.close();
				ws2.close();
				if (frames !== 1) throw new Error(`expected 1 frame, got ${frames}`);
				if (chunksSeen < 2) throw new Error("expected chunked transport");
				await server.close();
				console.log("board-sim: ALL OK");
			}, 200);
		});
	});

ws.on("error", (err) => {
	throw err;
});
