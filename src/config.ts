import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface PiDisplayConfig {
	enabled: boolean;
	host: string;
	port: number;
	/** Minimum time between two pushed frames. */
	minIntervalMs: number;
	/** Refresh interval while idle (0 = never refresh while idle). */
	idleHeartbeatMs: number;
	fontFile?: string;
	monoFontFile?: string;
}

const DEFAULTS: PiDisplayConfig = {
	enabled: true,
	host: "0.0.0.0",
	port: 8787,
	minIntervalMs: 5000,
	idleHeartbeatMs: 0,
};

/** defaults <- config.json next to the extension <- PIDISPLAY_* environment variables */
export function loadConfig(extDir: string): PiDisplayConfig {
	const cfg: PiDisplayConfig = { ...DEFAULTS };
	try {
		const raw = JSON.parse(readFileSync(join(extDir, "config.json"), "utf8")) as Partial<PiDisplayConfig>;
		Object.assign(cfg, raw);
	} catch {
		// no config file is fine
	}
	const env = process.env;
	if (env.PIDISPLAY_PORT) cfg.port = Number.parseInt(env.PIDISPLAY_PORT, 10);
	if (env.PIDISPLAY_HOST) cfg.host = env.PIDISPLAY_HOST;
	if (env.PIDISPLAY_MIN_INTERVAL_MS) cfg.minIntervalMs = Number.parseInt(env.PIDISPLAY_MIN_INTERVAL_MS, 10);
	if (env.PIDISPLAY_FONT) cfg.fontFile = env.PIDISPLAY_FONT;
	if (env.PIDISPLAY_MONO_FONT) cfg.monoFontFile = env.PIDISPLAY_MONO_FONT;
	if (env.PIDISPLAY_DISABLE) cfg.enabled = false;
	for (const key of ["port", "minIntervalMs", "idleHeartbeatMs"] as const) {
		if (!Number.isFinite(cfg[key]) || cfg[key] < 0) cfg[key] = DEFAULTS[key];
	}
	return cfg;
}
