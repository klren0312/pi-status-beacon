/**
 * Wire protocol between the pi extension (PC) and the PaperS3 firmware.
 *
 * Downstream (PC -> board): binary frames, 16-byte header + zlib payload.
 *   0..4   magic "P3S1"
 *   4      msgType: 0x01 = FRAME, 0x02 = PING
 *   5      flags:   bit0 = force full refresh
 *   6..8   seq (uint16 LE, wraps)
 *   8..12  rawLen (uint32 LE) - uncompressed payload size
 *   12..16 crc32 of the uncompressed payload (uint32 LE)
 *
 * FRAME payload: 4-bit grayscale bitmap, 960*540/2 bytes. Two pixels per
 * byte, high nibble is the left pixel. Nibble 0 = black, 15 = white.
 *
 * Upstream (board -> PC): WebSocket text frames with a small JSON object:
 *   { type: "hello" | "status" | "reqframe", ... }
 */
import { crc32 as zlibCrc32Maybe, deflateSync } from "node:zlib";

export const PROTOCOL_VERSION = 1;
export const FRAME_WIDTH = 960;
export const FRAME_HEIGHT = 540;
export const FRAME_BYTES = (FRAME_WIDTH * FRAME_HEIGHT) / 2;

export const MSG_FRAME = 0x01;
export const MSG_PING = 0x02;

export const FLAG_FULL_REFRESH = 0x01;

const MAGIC = [0x50, 0x33, 0x53, 0x31]; // "P3S1"
export const HEADER_SIZE = 16;

// zlib.crc32 exists since Node 20.15; keep a table fallback so the extension
// also runs on older Node versions bundled with pi.
const zlibCrc32: ((data: Uint8Array) => number) | undefined =
	typeof zlibCrc32Maybe === "function" ? (zlibCrc32Maybe as (data: Uint8Array) => number) : undefined;

const CRC_TABLE = (() => {
	const table = new Uint32Array(256);
	for (let n = 0; n < 256; n++) {
		let c = n;
		for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
		table[n] = c >>> 0;
	}
	return table;
})();

export function crc32(data: Uint8Array): number {
	if (typeof zlibCrc32 === "function") return zlibCrc32(data) >>> 0;
	let c = 0xffffffff;
	for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
	return (c ^ 0xffffffff) >>> 0;
}

export interface WireHeader {
	msgType: number;
	flags: number;
	seq: number;
	rawLen: number;
	crc: number;
}

export function decodeHeader(buf: Uint8Array): WireHeader | null {
	if (buf.length < HEADER_SIZE) return null;
	for (let i = 0; i < 4; i++) {
		if (buf[i] !== MAGIC[i]) return null;
	}
	return {
		msgType: buf[4],
		flags: buf[5],
		seq: buf[6] | (buf[7] << 8),
		rawLen: buf[8] | (buf[9] << 8) | (buf[10] << 16) | (buf[11] << 24),
		crc: buf[12] | (buf[13] << 8) | (buf[14] << 16) | (buf[15] << 24),
	};
}

export function encodeFrame(gray: Uint8Array, seq: number, forceFull: boolean): Buffer {
	if (gray.length !== FRAME_BYTES) {
		throw new Error(`frame buffer must be ${FRAME_BYTES} bytes, got ${gray.length}`);
	}
	const compressed = deflateSync(gray, { level: 6 });
	const header = Buffer.alloc(HEADER_SIZE);
	for (let i = 0; i < 4; i++) header[i] = MAGIC[i];
	header[4] = MSG_FRAME;
	header[5] = forceFull ? FLAG_FULL_REFRESH : 0;
	header.writeUInt16LE(seq & 0xffff, 6);
	header.writeUInt32LE(gray.length >>> 0, 8);
	header.writeUInt32LE(crc32(gray) >>> 0, 12);
	return Buffer.concat([header, compressed]);
}

// ---------------------------------------------------------------------------
// Transport chunking. arduinoWebSockets disconnects on WebSocket messages
// larger than 15 KB (WEBSOCKETS_MAX_DATA_SIZE), so every frame message is
// split into chunk messages the board reassembles.
//
//   0..4   magic "P3C1"
//   4      reserved (0)
//   5      reserved (0)
//   6..8   chunkIndex (uint16 LE)
//   8..10  chunkCount (uint16 LE)
//   10..14 totalLen of the reassembled message (uint32 LE)
//   14..   payload slice [chunkIndex * CHUNK_PAYLOAD, ...)
// ---------------------------------------------------------------------------

export const CHUNK_PAYLOAD = 11 * 1024;
const CHUNK_HEADER_SIZE = 14;
const CHUNK_MAGIC = Buffer.from("P3C1", "ascii");
export const MAX_WIRE_FRAME = 512 * 1024;

export function chunkMessage(message: Buffer): Buffer[] {
	const chunkCount = Math.ceil(message.length / CHUNK_PAYLOAD);
	const chunks: Buffer[] = [];
	for (let i = 0; i < chunkCount; i++) {
		const slice = message.subarray(i * CHUNK_PAYLOAD, (i + 1) * CHUNK_PAYLOAD);
		const header = Buffer.alloc(CHUNK_HEADER_SIZE);
		CHUNK_MAGIC.copy(header, 0);
		header.writeUInt16LE(i, 6);
		header.writeUInt16LE(chunkCount, 8);
		header.writeUInt32LE(message.length >>> 0, 10);
		chunks.push(Buffer.concat([header, slice]));
	}
	return chunks;
}

export interface ChunkAssembler {
	/** Feed one chunk; returns the complete message when the last chunk arrives. */
	push(data: Uint8Array): Buffer | null;
	reset(): void;
}

export function createChunkAssembler(): ChunkAssembler {
	let buf: Buffer | null = null;
	let total = 0;
	let count = 0;
	let expectedIndex = 0;
	let received = 0;
	return {
		push(data: Uint8Array): Buffer | null {
			if (data.length < CHUNK_HEADER_SIZE) return null;
			for (let i = 0; i < 4; i++) {
				if (data[i] !== CHUNK_MAGIC[i]) {
					this.reset();
					return null;
				}
			}
			const chunkIndex = data[6] | (data[7] << 8);
			const chunkCount = data[8] | (data[9] << 8);
			const totalLen = data[10] | (data[11] << 8) | (data[12] << 16) | (data[13] << 24);
			if (totalLen === 0 || totalLen > MAX_WIRE_FRAME || chunkCount === 0 || chunkIndex >= chunkCount) {
				this.reset();
				return null;
			}
			if (chunkIndex === 0) {
				total = totalLen;
				count = chunkCount;
				received = 0;
				expectedIndex = 0;
				buf = Buffer.alloc(totalLen);
			} else if (chunkIndex !== expectedIndex || totalLen !== total || chunkCount !== count || buf === null) {
				this.reset();
				return null;
			}
			const payload = data.subarray(CHUNK_HEADER_SIZE);
			const offset = chunkIndex * CHUNK_PAYLOAD;
			if (offset + payload.length > total) {
				this.reset();
				return null;
			}
			payload.copy(buf!, offset); // eslint-disable-line @typescript-eslint/no-non-null-assertion
			received += payload.length;
			expectedIndex++;
			if (expectedIndex === count && received === total) {
				const done = buf!;
				buf = null;
				return done;
			}
			return null;
		},
		reset(): void {
			buf = null;
			total = 0;
			count = 0;
			expectedIndex = 0;
			received = 0;
		},
	};
}
