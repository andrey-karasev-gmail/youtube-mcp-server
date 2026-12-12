import { spawn } from "node:child_process";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { Config } from "./config.js";

export type Quality = "best" | "1080p" | "720p" | "480p" | "audio";

const STDERR_TAIL_CHARS = 2000;

export class DownloadError extends Error {}

const YOUTUBE_HOSTS = new Set([
  "youtube.com",
  "www.youtube.com",
  "m.youtube.com",
  "music.youtube.com",
  "youtu.be",
  "www.youtu.be",
]);

/** Only YouTube URLs are accepted; anything else is rejected before yt-dlp runs. */
export function validateYouTubeUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new DownloadError(`Not a valid URL: ${raw}`);
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new DownloadError(`Only http(s) YouTube URLs are accepted, got protocol ${url.protocol}`);
  }
  const host = url.hostname.toLowerCase();
  if (!YOUTUBE_HOSTS.has(host) && !host.endsWith(".youtube.com")) {
    throw new DownloadError(
      `Only YouTube URLs are accepted (youtube.com, youtu.be, music.youtube.com); got host ${host}`,
    );
  }
  return url.toString();
}

interface VideoInfo {
  title: string;
  durationSec: number | null;
}

function formatSelector(quality: Quality, maxSizeMb: number | undefined): string {
  const size = maxSizeMb !== undefined ? `[filesize<${Math.floor(maxSizeMb)}M]` : "";
  switch (quality) {
    case "audio":
      return `ba${size}/b${size}`;
    case "best":
      return `bv*${size}+ba${size}/b${size}`;
    default: {
      const height = quality.replace("p", "");
      // Prefer mp4 video + m4a audio (clean merge, plays everywhere),
      // fall back to any container at or under the height cap.
      return (
        `bv*[height<=${height}][ext=mp4]${size}+ba[ext=m4a]${size}` +
        `/bv*[height<=${height}]${size}+ba${size}` +
        `/b[height<=${height}]${size}/b${size}`
      );
    }
  }
}

interface RunResult {
  stdout: string;
  stderrTail: string;
}

function runYtDlp(
  config: Config,
  args: string[],
  timeoutMs: number,
  onStdoutLine?: (line: string) => void,
): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(config.ytDlpPath, args, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stdoutTail = "";
    let stderr = "";
    let settled = false;

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 5000).unref();
      reject(new DownloadError(`yt-dlp timed out after ${Math.round(timeoutMs / 1000)}s and was killed`));
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      stdout += text;
      // --dump-single-json can be large but bounded; guard against runaway output.
      if (stdout.length > 32 * 1024 * 1024) child.kill("SIGKILL");
      if (onStdoutLine) {
        stdoutTail += text;
        let newline = stdoutTail.indexOf("\n");
        while (newline !== -1) {
          const line = stdoutTail.slice(0, newline).replace(/\r$/, "");
          stdoutTail = stdoutTail.slice(newline + 1);
          if (line.length > 0) {
            try {
              onStdoutLine(line);
            } catch {
              // Progress reporting must never break the download.
            }
          }
          newline = stdoutTail.indexOf("\n");
        }
        // A single line should never grow unboundedly.
        if (stdoutTail.length > 64 * 1024) stdoutTail = stdoutTail.slice(-1024);
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-STDERR_TAIL_CHARS * 2);
    });
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        new DownloadError(
          `Could not run yt-dlp (${config.ytDlpPath}): ${err.message}. ` +
            `Install yt-dlp or set YT_DLP_PATH.`,
        ),
      );
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const stderrTail = stderr.trim().slice(-STDERR_TAIL_CHARS);
      if (code === 0) {
        resolve({ stdout, stderrTail });
      } else {
        reject(new DownloadError(`yt-dlp exited with code ${code}${stderrTail ? `: ${stderrTail}` : ""}`));
      }
    });
  });
}

async function fetchInfo(config: Config, url: string): Promise<VideoInfo> {
  const { stdout } = await runYtDlp(
    config,
    ["--dump-single-json", "--no-playlist", "--js-runtimes", config.jsRuntime, "--no-warnings", url],
    config.downloadTimeoutMs,
  );
  let parsed: { title?: unknown; duration?: unknown };
  try {
    parsed = JSON.parse(stdout) as { title?: unknown; duration?: unknown };
  } catch {
    throw new DownloadError("yt-dlp returned unparseable metadata JSON");
  }
  return {
    title: typeof parsed.title === "string" && parsed.title.length > 0 ? parsed.title : "youtube-video",
    durationSec: typeof parsed.duration === "number" ? Math.round(parsed.duration) : null,
  };
}

export interface DownloadOutcome {
  title: string;
  durationSec: number | null;
  /** Absolute path of the produced file inside the download dir (not yet renamed). */
  filePath: string;
  sizeBytes: number;
}

export type ProgressPhase = "metadata" | "downloading" | "merging" | "done";

export interface ProgressEvent {
  phase: ProgressPhase;
  /** 0-100 when known (per stream; video and audio reset), else null. */
  percent: number | null;
  downloadedBytes: number | null;
  totalBytes: number | null;
  speedBps: number | null;
  etaSec: number | null;
  /** Set on the event emitted right after metadata is known. */
  title?: string;
}

export type ProgressCallback = (event: ProgressEvent) => void;

/**
 * Marker prefix for --progress-template lines, so progress is parseable
 * without depending on yt-dlp's human-readable progress format:
 *   YTDLP_PROGRESS <downloaded> <total> <total_estimate> <speed> <eta>
 * Missing values render as "NA".
 */
const PROGRESS_TEMPLATE =
  "download:YTDLP_PROGRESS %(progress.downloaded_bytes)s %(progress.total_bytes)s " +
  "%(progress.total_bytes_estimate)s %(progress.speed)s %(progress.eta)s";

function parseProgressNumber(raw: string | undefined): number | null {
  if (raw === undefined || raw === "NA" || raw === "None") return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

/** Parse one yt-dlp stdout line into a progress event, or null. */
function parseProgressLine(line: string): ProgressEvent | null {
  if (line.startsWith("YTDLP_PROGRESS ")) {
    const parts = line.split(/\s+/);
    const downloadedBytes = parseProgressNumber(parts[1]);
    const totalBytes = parseProgressNumber(parts[2]) ?? parseProgressNumber(parts[3]);
    const percent =
      downloadedBytes !== null && totalBytes !== null && totalBytes > 0
        ? Math.min(100, (downloadedBytes / totalBytes) * 100)
        : null;
    return {
      phase: "downloading",
      percent,
      downloadedBytes,
      totalBytes,
      speedBps: parseProgressNumber(parts[4]),
      etaSec: parseProgressNumber(parts[5]),
    };
  }
  // Post-processing phases yt-dlp announces on stdout.
  if (/^\[(Merger|ExtractAudio|VideoConvertor|Fixup)/.test(line)) {
    return { phase: "merging", percent: null, downloadedBytes: null, totalBytes: null, speedBps: null, etaSec: null };
  }
  return null;
}

/**
 * Download one video into `dir` (created by caller). The produced file is left
 * with yt-dlp's temp name; the caller renames it to the sanitized title.
 * `onProgress` receives metadata/downloading/merging events parsed from
 * yt-dlp stdout; it is never allowed to break the download.
 */
export async function downloadVideo(
  config: Config,
  url: string,
  quality: Quality,
  maxSizeMb: number | undefined,
  dir: string,
  onProgress?: ProgressCallback,
): Promise<DownloadOutcome> {
  const emit = (event: ProgressEvent) => {
    try {
      onProgress?.(event);
    } catch {
      // Progress reporting must never break the download.
    }
  };
  emit({ phase: "metadata", percent: null, downloadedBytes: null, totalBytes: null, speedBps: null, etaSec: null });
  const info = await fetchInfo(config, url);
  emit({
    phase: "downloading",
    percent: 0,
    downloadedBytes: 0,
    totalBytes: null,
    speedBps: null,
    etaSec: null,
    title: info.title,
  });

  const baseArgs = [
    "--no-playlist",
    "--js-runtimes",
    config.jsRuntime,
    "--no-warnings",
    "--progress",
    "--newline",
    "--progress-template",
    PROGRESS_TEMPLATE,
    "-o",
    path.join(dir, "download.%(ext)s"),
  ];
  if (config.ffmpegLocation !== undefined) {
    baseArgs.push("--ffmpeg-location", config.ffmpegLocation);
  }
  if (quality === "audio") {
    baseArgs.push("-x", "--audio-format", "mp3");
  } else {
    baseArgs.push("--merge-output-format", "mp4");
  }

  const attempt = async (withSizeFilter: boolean): Promise<void> => {
    const format = formatSelector(quality, withSizeFilter ? maxSizeMb : undefined);
    await runYtDlp(config, [...baseArgs, "-f", format, url], config.downloadTimeoutMs, (line) => {
      const event = parseProgressLine(line);
      if (event) emit(event);
    });
  };

  try {
    await attempt(true);
  } catch (err) {
    // A filesize filter can reject every format when YouTube does not report
    // sizes. Retry once uncapped; the caller verifies the final size and
    // deletes the file if it exceeds max_size_mb.
    if (maxSizeMb === undefined) throw err;
    await attempt(false);
  }

  const entries = await fs.readdir(dir);
  const produced = entries.filter((name) => name.startsWith("download."));
  if (produced.length !== 1) {
    throw new DownloadError(
      `yt-dlp finished but produced ${produced.length} files (${entries.join(", ") || "none"})`,
    );
  }
  const filePath = path.join(dir, produced[0] as string);
  const stat = await fs.stat(filePath);
  return { title: info.title, durationSec: info.durationSec, filePath, sizeBytes: stat.size };
}

/** Serializes downloads: one yt-dlp at a time, in arrival order. */
export class DownloadQueue {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    const result = this.tail.then(task, task);
    // Keep the chain alive without leaking rejections into the next task.
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
