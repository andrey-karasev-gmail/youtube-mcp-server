import path from "node:path";

export interface Config {
  port: number;
  filesDir: string;
  publicBaseUrl: string;
  /** Optional bearer token. Unset/empty = token-optional mode (see auth.ts). */
  httpToken: string | undefined;
  ytDlpPath: string;
  /** Passed to yt-dlp --ffmpeg-location when set (ffmpeg may not be on PATH). */
  ffmpegLocation: string | undefined;
  /**
   * Passed to yt-dlp --js-runtimes. YouTube needs a JS runtime since
   * yt-dlp 2025.11.12. Accepts yt-dlp's "runtime[:path]" form, e.g.
   * "node:/home/andrey-karasev/.nvm/versions/node/v24.16.0/bin/node"
   * when node is not on the service PATH.
   */
  jsRuntime: string;
  fileTtlDays: number;
  embedMaxBytes: number;
  /** Hard cap on total stored bytes; oldest downloads are evicted first. */
  storageCapBytes: number;
  /**
   * Per-download yt-dlp timeout. Long videos on a home connection can take
   * far longer than 10 minutes (a 32-min 720p stream hit that cap on
   * 2026-12-12 and was discarded); default 60 min, env DOWNLOAD_TIMEOUT_MIN.
   */
  downloadTimeoutMs: number;
}

function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Environment variable ${name} must be a non-negative number, got: ${raw}`);
  }
  return value;
}

export function loadConfig(): Config {
  const token = process.env.MCP_HTTP_TOKEN?.trim();
  const ffmpegLocation = process.env.FFMPEG_LOCATION?.trim();
  return {
    port: envNumber("PORT", 3203),
    filesDir: path.resolve(process.env.FILES_DIR?.trim() || "./files"),
    publicBaseUrl: (process.env.PUBLIC_BASE_URL?.trim() || "https://youtube.web4w3.com").replace(/\/+$/, ""),
    httpToken: token ? token : undefined,
    ytDlpPath: process.env.YT_DLP_PATH?.trim() || "yt-dlp",
    ffmpegLocation: ffmpegLocation ? ffmpegLocation : undefined,
    jsRuntime: process.env.JS_RUNTIME?.trim() || "node",
    fileTtlDays: envNumber("FILE_TTL_DAYS", 7),
    embedMaxBytes: Math.floor(envNumber("EMBED_MAX_MB", 25) * 1024 * 1024),
    storageCapBytes: Math.floor(envNumber("STORAGE_CAP_MB", 5120) * 1024 * 1024),
    downloadTimeoutMs: Math.floor(envNumber("DOWNLOAD_TIMEOUT_MIN", 60) * 60 * 1000),
  };
}
