/** WebSocket server the PaperS3 board connects to, plus small HTTP debug endpoints. */
import { createSocket, type Socket as UdpSocket } from "node:dgram";
import { createServer, type Server } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { chunkMessage } from "./protocol.ts";

// UDP auto-discovery: the board broadcasts "P3D1?" to this port and gets
// "P3D1!<wsPort>" back (unicast, from the reply's source address the board
// learns this machine's LAN IP). Same port number as the TCP WS server.
const DISCOVERY_MAGIC = "P3D1";

export interface BoardMessage {
	type: "hello" | "status" | "reqframe";
	[key: string]: unknown;
}

export interface DisplayServerEvents {
	/** Board sent a JSON message (hello / status / reqframe). */
	onBoardMessage?: (msg: BoardMessage, ip: string) => void;
	/** A board connected / the last board disconnected. */
	onClientChange?: (connected: boolean, ip: string) => void;
	/** PNG of the frame that is currently being pushed (for /preview.png). */
	getPreviewPng?: () => Buffer | undefined;
}

export interface DisplayServer {
	port: number;
	close(): Promise<void>;
	/** Send a frame message (auto-chunked) to frame-mode clients. Returns client count. */
	pushBinary(buf: Buffer): number;
	/** Send a JSON status payload to json-mode clients. Returns client count. */
	pushText(text: string): number;
	hasClient(): boolean;
	hasFrameClient(): boolean;
	hasJsonClient(): boolean;
	clientCount(): number;
}

interface BoardStatusPayload {
	fw?: string;
	rssi?: number;
	battery?: number;
	charging?: boolean;
	freeHeapKb?: number;
	refreshes?: { partial: number; full: number };
	lastFrameMs?: number;
}

export function parseBoardMessage(data: string): BoardMessage | null {
	try {
		const obj = JSON.parse(data) as Record<string, unknown>;
		if (obj && typeof obj.type === "string") return obj as BoardMessage;
	} catch {
		// ignore malformed
	}
	return null;
}

export function startDisplayServer(
	port: number,
	host: string,
	events: DisplayServerEvents,
): Promise<DisplayServer> {
	const clients = new Set<WebSocket>();
	const httpServer: Server = createServer((req, res) => {
		const url = req.url ?? "/";
		if (url === "/health") {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ok: true, clients: clients.size, port }));
			return;
		}
		if (url === "/preview.png") {
			const png = events.getPreviewPng?.();
			if (png) {
				res.writeHead(200, { "content-type": "image/png" });
				res.end(png);
			} else {
				res.writeHead(404);
				res.end("no frame yet");
			}
			return;
		}
		res.writeHead(404);
		res.end();
	});

	const wss = new WebSocketServer({ server: httpServer, path: "/ws" });

	let discovery: UdpSocket | null = null;
	try {
		discovery = createSocket({ type: "udp4", reuseAddr: true });
		discovery.on("message", (data, rinfo) => {
			if (data.subarray(0, 4).toString("latin1") !== DISCOVERY_MAGIC) return;
			discovery?.send(Buffer.from(`${DISCOVERY_MAGIC}!${port}`, "latin1"), rinfo.port, rinfo.address);
		});
		// discovery is best-effort: the display server works without it
		discovery.on("error", () => {});
		discovery.bind(port);
	} catch {
		discovery = null;
	}
	// per-client push format: "frame" (binary e-ink frames) or "json" (status text)
	const jsonClients = new Set<WebSocket>();
	wss.on("connection", (ws, req) => {
		const ip = req.socket.remoteAddress ?? "?";
		clients.add(ws);
		events.onClientChange?.(true, ip);
		ws.on("message", (data, isBinary) => {
			if (isBinary) return;
			const msg = parseBoardMessage(data.toString());
			if (!msg) return;
			// {"type":"hello","fmt":"json"} opts this client into JSON status pushes
			if ((msg.type === "hello" || msg.type === "mode") && msg.fmt === "json") {
				jsonClients.add(ws);
			} else if ((msg.type === "hello" || msg.type === "mode") && msg.fmt === "frame") {
				jsonClients.delete(ws);
			}
			events.onBoardMessage?.(msg, ip);
		});
		ws.on("close", () => {
			clients.delete(ws);
			jsonClients.delete(ws);
			if (clients.size === 0) events.onClientChange?.(false, ip);
		});
		ws.on("error", () => ws.close());
	});

	const heartbeat = setInterval(() => {
		for (const ws of clients) {
			if (ws.readyState === ws.OPEN) ws.ping();
			else ws.terminate();
		}
	}, 20000);
	heartbeat.unref?.();

	return new Promise((resolve, reject) => {
		httpServer.once("error", reject);
		httpServer.listen(port, host, () => {
			resolve({
				port: (httpServer.address() as { port: number }).port,
			pushBinary(buf: Buffer): number {
				let n = 0;
				const chunks = chunkMessage(buf);
				for (const ws of clients) {
					if (ws.readyState === ws.OPEN && !jsonClients.has(ws)) {
						for (const chunk of chunks) ws.send(chunk);
						n++;
					}
				}
				return n;
			},
			pushText(text: string): number {
				let n = 0;
				for (const ws of jsonClients) {
					if (ws.readyState === ws.OPEN) {
						ws.send(text);
						n++;
					}
				}
				return n;
			},
			hasClient(): boolean {
				return clients.size > 0;
			},
			hasFrameClient(): boolean {
				for (const ws of clients) {
					if (ws.readyState === ws.OPEN && !jsonClients.has(ws)) return true;
				}
				return false;
			},
			hasJsonClient(): boolean {
				for (const ws of jsonClients) {
					if (ws.readyState === ws.OPEN) return true;
				}
				return false;
			},
			clientCount(): number {
				return clients.size;
			},
				async close() {
					clearInterval(heartbeat);
					for (const ws of clients) ws.close();
					discovery?.close();
					await new Promise<void>((done) => httpServer.close(() => done()));
				},
			});
		});
	});
}
