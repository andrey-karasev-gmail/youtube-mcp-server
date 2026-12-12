#!/usr/bin/env node
import { createReadStream, promises as fs } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";
import { checkAuth, sendJson } from "./auth.js";
import { loadConfig, type Config } from "./config.js";
import {
  ID_PATTERN,
  deleteDownload,
  downloadDir,
  downloadUrl,
  enforceStorageCap,
  listDownloads,
  mimeTypeFor,
  newDownloadId,
  readMeta,
  sanitizeFilename,
  sweepExpired,
  writeMeta,
  type DownloadMeta,
} from "./store.js";
import { JobRegistry, type DownloadJob } from "./jobs.js";
import {
  DownloadError,
  DownloadQueue,
  downloadVideo,
  validateYouTubeUrl,
  type ProgressEvent,
  type Quality,
} from "./ytdlp.js";

const config = loadConfig();
const queue = new DownloadQueue();
const jobs = new JobRegistry();

async function readVersion(): Promise<string> {
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const raw = await fs.readFile(path.join(here, "..", "package.json"), "utf8");
    const pkg = JSON.parse(raw) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : "0.0.0";
  } catch {
    return "0.0.0";
  }
}
const VERSION = await readVersion();

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = units[0] as string;
  for (let i = 1; i < units.length && value >= 1024; i += 1) {
    value /= 1024;
    unit = units[i] as string;
  }
  return `${value.toFixed(1)} ${unit}`;
}

function errorResult(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

function formatEta(etaSec: number): string {
  const total = Math.max(0, Math.round(etaSec));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

interface ToolExtra {
  _meta?: { progressToken?: string | number };
  sendNotification: (notification: {
    method: "notifications/progress";
    params: { progressToken: string | number; progress: number; total: number; message: string };
  }) => Promise<void>;
}

/**
 * Sends notifications/progress for one tool call when the client supplied a
 * progressToken. Throttled (phase change, or >=1% after >=500 ms, or any
 * update after >=2 s) and monotonic: progress never decreases and stays
 * below 100 until the download is actually done. Fire-and-forget — a dead
 * or slow client must never stall or break the download. The byte flow is
 * what keeps long downloads alive through Cloudflare Tunnel (HTTP 524 at
 * ~100 s of origin silence otherwise); the SDK's 15 s SSE keep-alive
 * comments cover gaps where yt-dlp itself is silent.
 */
class ProgressNotifier {
  private lastSentAt = 0;
  private lastPercent = -1;
  private lastPhase = "";

  constructor(private readonly extra: ToolExtra | undefined) {}

  get enabled(): boolean {
    return this.extra?._meta?.progressToken !== undefined;
  }

  notify(job: DownloadJob, event: ProgressEvent): void {
    if (!this.enabled) return;
    const percent =
      event.phase === "done" ? 100 : Math.min(99, Math.floor(job.percent ?? 0));
    const now = Date.now();
    const phaseChanged = event.phase !== this.lastPhase;
    const due =
      phaseChanged ||
      percent >= 100 ||
      (percent - this.lastPercent >= 1 && now - this.lastSentAt >= 500) ||
      now - this.lastSentAt >= 2000;
    if (!due || percent < this.lastPercent) return;
    this.lastSentAt = now;
    this.lastPercent = percent;
    this.lastPhase = event.phase;
    void this.extra
      ?.sendNotification({
        method: "notifications/progress",
        params: {
          progressToken: this.extra._meta?.progressToken as string | number,
          progress: percent,
          total: 100,
          message: this.message(job, event, percent),
        },
      })
      .catch(() => undefined);
  }

  private message(job: DownloadJob, event: ProgressEvent, percent: number): string {
    switch (event.phase) {
      case "metadata":
        return `Fetching metadata (job ${job.id})…`;
      case "merging":
        return "Merging audio and video…";
      case "done":
        return "Download complete";
      default: {
        const parts = [`Downloading ${percent}%`];
        if (event.downloadedBytes !== null) {
          parts.push(
            event.totalBytes !== null
              ? `(${formatBytes(event.downloadedBytes)} / ${formatBytes(event.totalBytes)}`
              : `(${formatBytes(event.downloadedBytes)}`,
          );
          const tail: string[] = [];
          if (event.speedBps !== null && event.speedBps > 0) tail.push(`${formatBytes(event.speedBps)}/s`);
          if (event.etaSec !== null) tail.push(`ETA ${formatEta(event.etaSec)}`);
          parts[parts.length - 1] += tail.length > 0 ? `, ${tail.join(", ")})` : ")";
        }
        return parts.join(" ");
      }
    }
  }
}

async function handleDownload(
  args: {
    url: string;
    quality?: Quality;
    max_size_mb?: number;
    embed?: boolean;
  },
  extra?: ToolExtra,
) {
  const quality: Quality = args.quality ?? "1080p";
  let url: string;
  try {
    url = validateYouTubeUrl(args.url);
  } catch (err) {
    return errorResult(err instanceof Error ? err.message : String(err));
  }

  // The job is registered before queueing and runs detached from this
  // request: if the client disconnects (or a proxy times the call out),
  // the download continues server-side and stays visible via
  // download_status / list_downloads. Nothing here listens to the
  // request's abort signal.
  const id = newDownloadId();
  const job = jobs.create(id, url);
  const notifier = new ProgressNotifier(extra);

  const jobPromise = queue.run(async () => {
    // Make room before accepting a new download (disk is tight on the host).
    await enforceStorageCap(config).catch(() => undefined);

    const dir = downloadDir(config, id);
    try {
      await fs.mkdir(dir, { recursive: true });
      const outcome = await downloadVideo(config, url, quality, args.max_size_mb, dir, (event) => {
        jobs.applyProgress(job, event);
        notifier.notify(job, event);
      });

      if (args.max_size_mb !== undefined && outcome.sizeBytes > args.max_size_mb * 1024 * 1024) {
        await deleteDownload(config, id);
        const message =
          `Downloaded file is ${formatBytes(outcome.sizeBytes)}, exceeding max_size_mb=${args.max_size_mb}. ` +
          `It was deleted. Retry with a lower quality or a larger max_size_mb.`;
        jobs.markError(job, message);
        return errorResult(message);
      }

      const ext = path.extname(outcome.filePath) || (quality === "audio" ? ".mp3" : ".mp4");
      const filename = sanitizeFilename(outcome.title, ext);
      const finalPath = path.join(dir, filename);
      await fs.rename(outcome.filePath, finalPath);

      const now = new Date();
      const meta: DownloadMeta = {
        id,
        title: outcome.title,
        source_url: url,
        filename,
        size_bytes: outcome.sizeBytes,
        duration_sec: outcome.durationSec,
        quality,
        mime_type: mimeTypeFor(filename),
        created_at: now.toISOString(),
        expires_at: new Date(now.getTime() + config.fileTtlDays * 24 * 60 * 60 * 1000).toISOString(),
      };
      await writeMeta(config, meta);
      // Evict older downloads if this one pushed us over the storage cap.
      await enforceStorageCap(config, id).catch(() => undefined);

      const urlOut = downloadUrl(config, meta);
      const structured = {
        id: meta.id,
        title: meta.title,
        download_url: urlOut,
        size_bytes: meta.size_bytes,
        duration_sec: meta.duration_sec,
        expires_at: meta.expires_at,
      };

      const lines = [
        `Downloaded "${meta.title}" (${formatBytes(meta.size_bytes)}${meta.duration_sec ? `, ${meta.duration_sec}s` : ""}, quality ${quality}).`,
        `Download link: ${urlOut}`,
        `Expires: ${meta.expires_at}`,
      ];
      const content: Array<
        | { type: "text"; text: string }
        | { type: "resource"; resource: { uri: string; mimeType: string; blob: string } }
      > = [];

      const embedWanted = args.embed !== false;
      if (embedWanted && meta.size_bytes <= config.embedMaxBytes) {
        const blob = (await fs.readFile(finalPath)).toString("base64");
        content.push({
          type: "resource",
          resource: { uri: urlOut, mimeType: meta.mime_type, blob },
        });
        lines.push("The file itself is attached as an embedded resource.");
      } else if (embedWanted) {
        lines.push(
          `File is ${formatBytes(meta.size_bytes)}, over the ${formatBytes(config.embedMaxBytes)} embed limit, ` +
            `so it is not attached as a payload — use the download link.`,
        );
      }
      content.unshift({ type: "text", text: lines.join("\n") });

      jobs.markDone(job, meta.title);
      notifier.notify(job, {
        phase: "done",
        percent: 100,
        downloadedBytes: meta.size_bytes,
        totalBytes: meta.size_bytes,
        speedBps: null,
        etaSec: null,
      });
      return { content, structuredContent: structured };
    } catch (err) {
      await deleteDownload(config, id).catch(() => undefined);
      const message =
        err instanceof DownloadError ? err.message : `Download failed: ${err instanceof Error ? err.message : String(err)}`;
      jobs.markError(job, message);
      return errorResult(message);
    }
  });

  // Await for the normal path; if the client is gone by the time this
  // settles, the SDK suppresses the response and the stored download (or
  // recorded error) remains available via download_status/list_downloads.
  return jobPromise;
}

function buildMcpServer(): McpServer {
  const server = new McpServer({ name: "youtube-mcp-server", version: VERSION });

  server.registerTool(
    "download_youtube",
    {
      title: "Download a YouTube video",
      description:
        "Download a YouTube video (ad-free, via yt-dlp) and return an HTTPS link to the stored file. " +
        "When the file is small enough (<= EMBED_MAX_MB, default 25 MB) and embed is not false, the file " +
        "itself is also returned as an embedded resource payload. Downloads run one at a time; a long " +
        "video can take minutes. Send _meta.progressToken to receive notifications/progress while it " +
        "downloads (also keeps the connection alive through proxies). If the call disconnects, the " +
        "download continues server-side — recover it via list_downloads / download_status. " +
        "Stored files expire after FILE_TTL_DAYS (default 7).",
      inputSchema: {
        url: z.string().describe("YouTube URL (youtube.com, youtu.be, or music.youtube.com)"),
        quality: z
          .enum(["best", "1080p", "720p", "480p", "audio"])
          .optional()
          .describe('Quality cap; "audio" extracts mp3. Default "1080p".'),
        max_size_mb: z
          .number()
          .positive()
          .optional()
          .describe("Reject (and delete) the download if the final file exceeds this many MB."),
        embed: z
          .boolean()
          .optional()
          .describe("Attach the file as an embedded resource when small enough. Default true."),
      },
      outputSchema: {
        id: z.string(),
        title: z.string(),
        download_url: z.string(),
        size_bytes: z.number(),
        duration_sec: z.number().nullable(),
        expires_at: z.string(),
      },
    },
    async (args, extra) => handleDownload(args, extra as ToolExtra),
  );

  server.registerTool(
    "download_status",
    {
      title: "Download job status",
      description:
        "Status of one download job by id: queued/downloading/merging with percent, done with the " +
        "download link, or error with the failure message. Use after a disconnected or timed-out " +
        "download_youtube call; ids of in-progress jobs appear in list_downloads.",
      inputSchema: { id: z.string().describe("Download id (12-character base64url)") },
      outputSchema: {
        id: z.string(),
        state: z.enum(["queued", "downloading", "merging", "done", "error", "unknown"]),
        percent: z.number().nullable(),
        title: z.string().nullable(),
        download_url: z.string().nullable(),
        size_bytes: z.number().nullable(),
        error: z.string().nullable(),
      },
    },
    async ({ id }) => {
      const job = jobs.get(id);
      const meta = await readMeta(config, id);
      // A stored file is ground truth for "done", even across restarts
      // (jobs are in-memory only).
      if (meta && (!job || job.state === "done")) {
        const structured = {
          id,
          state: "done" as const,
          percent: 100,
          title: meta.title,
          download_url: downloadUrl(config, meta),
          size_bytes: meta.size_bytes,
          error: null,
        };
        return {
          content: [
            { type: "text" as const, text: `Done: "${meta.title}" (${formatBytes(meta.size_bytes)})\n${structured.download_url}` },
          ],
          structuredContent: structured,
        };
      }
      if (!job) {
        const structured = {
          id,
          state: "unknown" as const,
          percent: null,
          title: null,
          download_url: null,
          size_bytes: null,
          error: null,
        };
        return {
          content: [{ type: "text" as const, text: `No download job or stored download with id ${id}.` }],
          structuredContent: structured,
        };
      }
      const structured = {
        id,
        state: job.state,
        percent: job.percent === null ? null : Math.floor(job.percent),
        title: job.title,
        download_url: meta ? downloadUrl(config, meta) : null,
        size_bytes: meta ? meta.size_bytes : null,
        error: job.error,
      };
      const percentText = structured.percent === null ? "" : ` ${structured.percent}%`;
      const titleText = job.title ? ` "${job.title}"` : "";
      const text =
        job.state === "error"
          ? `Error${titleText}: ${job.error}`
          : `${job.state}${percentText}${titleText}${structured.download_url ? `\n${structured.download_url}` : ""}`;
      return { content: [{ type: "text" as const, text }], structuredContent: structured };
    },
  );

  server.registerTool(
    "list_downloads",
    {
      title: "List stored downloads",
      description:
        "List stored downloads (newest first) plus any in-progress download jobs with state and percent.",
      inputSchema: {},
      outputSchema: {
        downloads: z.array(
          z.object({
            id: z.string(),
            title: z.string(),
            size_bytes: z.number(),
            created_at: z.string(),
            expires_at: z.string(),
            download_url: z.string(),
          }),
        ),
        active: z.array(
          z.object({
            id: z.string(),
            state: z.enum(["queued", "downloading", "merging"]),
            percent: z.number().nullable(),
            title: z.string().nullable(),
            url: z.string(),
          }),
        ),
      },
    },
    async () => {
      const metas = await listDownloads(config);
      const downloads = metas.map((meta) => ({
        id: meta.id,
        title: meta.title,
        size_bytes: meta.size_bytes,
        created_at: meta.created_at,
        expires_at: meta.expires_at,
        download_url: downloadUrl(config, meta),
      }));
      const active = jobs.active().map((job) => ({
        id: job.id,
        state: job.state as "queued" | "downloading" | "merging",
        percent: job.percent === null ? null : Math.floor(job.percent),
        title: job.title,
        url: job.url,
      }));
      const lines: string[] = [];
      if (active.length > 0) {
        lines.push("In progress:");
        for (const job of active) {
          lines.push(
            `  ${job.id}  ${job.state}${job.percent === null ? "" : ` ${job.percent}%`}` +
              `${job.title ? `  "${job.title}"` : ""}  ${job.url}`,
          );
        }
      }
      if (downloads.length === 0) {
        lines.push("No downloads stored.");
      } else {
        lines.push(
          ...downloads.map(
            (d) => `${d.id}  ${d.title}  (${formatBytes(d.size_bytes)}, expires ${d.expires_at})\n  ${d.download_url}`,
          ),
        );
      }
      return {
        content: [{ type: "text" as const, text: lines.join("\n") }],
        structuredContent: { downloads, active },
      };
    },
  );

  server.registerTool(
    "delete_download",
    {
      title: "Delete a stored download",
      description: "Delete a stored download (file + metadata) by id, as returned by download_youtube or list_downloads.",
      inputSchema: { id: z.string().describe("Download id (12-character base64url)") },
      outputSchema: { id: z.string(), deleted: z.boolean() },
    },
    async ({ id }) => {
      const deleted = await deleteDownload(config, id);
      return {
        content: [
          {
            type: "text" as const,
            text: deleted ? `Deleted download ${id}.` : `No download with id ${id}.`,
          },
        ],
        structuredContent: { id, deleted },
      };
    },
  );

  return server;
}

/** True when any JSON-RPC message in the body carries _meta.progressToken. */
function wantsProgress(body: unknown): boolean {
  const messages = Array.isArray(body) ? body : [body];
  return messages.some((message) => {
    if (typeof message !== "object" || message === null) return false;
    const params = (message as { params?: unknown }).params;
    if (typeof params !== "object" || params === null) return false;
    const meta = (params as { _meta?: unknown })._meta;
    if (typeof meta !== "object" || meta === null) return false;
    const token = (meta as { progressToken?: unknown }).progressToken;
    return typeof token === "string" || typeof token === "number";
  });
}

async function handleMcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let body: unknown;
  if (req.method === "POST") {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString("utf8");
    try {
      body = raw.length > 0 ? JSON.parse(raw) : undefined;
    } catch {
      sendJson(res, 400, { jsonrpc: "2.0", error: { code: -32700, message: "Parse error" }, id: null });
      return;
    }
  }
  // Stateless mode: a fresh server+transport per request. Requests carrying
  // a progressToken get an SSE response stream so notifications/progress
  // (plus the SDK's 15 s keep-alive comments) flow while a download runs —
  // that byte flow is what prevents Cloudflare Tunnel's ~100 s origin
  // timeout (HTTP 524) on long downloads. Requests without a token keep
  // plain JSON responses, exactly as before.
  const server = buildMcpServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: !wantsProgress(body),
  });
  res.on("close", () => {
    void transport.close();
    void server.close();
  });
  await server.connect(transport);
  await transport.handleRequest(req, res, body);
}

async function handleFileDownload(
  req: IncomingMessage,
  res: ServerResponse,
  id: string,
  filename: string,
): Promise<void> {
  const notFound = () => sendJson(res, 404, { error: "not found" });
  if (!ID_PATTERN.test(id)) return notFound();
  const meta = await readMeta(config, id);
  // The filename must match the metadata exactly — no directory guessing,
  // no traversal, no serving meta.json or temp files.
  if (!meta || meta.filename !== filename) return notFound();

  const filePath = path.resolve(downloadDir(config, id), meta.filename);
  if (!filePath.startsWith(path.resolve(config.filesDir) + path.sep)) return notFound();

  let size: number;
  try {
    size = (await fs.stat(filePath)).size;
  } catch {
    return notFound();
  }

  const headers: Record<string, string> = {
    "Content-Type": meta.mime_type,
    // Plain filename= must be ASCII-only or Node throws ERR_INVALID_CHAR on
    // emoji/Cyrillic titles; filename* carries the real UTF-8 name (RFC 5987).
    "Content-Disposition":
      `attachment; filename="${meta.filename.replace(/[^\x20-\x7E]/g, "_").replace(/["\\]/g, "_")}"; ` +
      `filename*=UTF-8''${encodeURIComponent(meta.filename)}`,
    "Accept-Ranges": "bytes",
  };

  const range = req.headers.range;
  const rangeMatch = typeof range === "string" ? /^bytes=(\d*)-(\d*)$/.exec(range.trim()) : null;
  if (rangeMatch && (rangeMatch[1] !== "" || rangeMatch[2] !== "")) {
    let start: number;
    let end: number;
    if (rangeMatch[1] === "") {
      // Suffix range: last N bytes.
      const suffix = Number(rangeMatch[2]);
      start = Math.max(0, size - suffix);
      end = size - 1;
    } else {
      start = Number(rangeMatch[1]);
      end = rangeMatch[2] === "" ? size - 1 : Math.min(Number(rangeMatch[2]), size - 1);
    }
    if (start > end || start >= size) {
      res.writeHead(416, { "Content-Range": `bytes */${size}` });
      res.end();
      return;
    }
    res.writeHead(206, {
      ...headers,
      "Content-Range": `bytes ${start}-${end}/${size}`,
      "Content-Length": String(end - start + 1),
    });
    if (req.method === "HEAD") { res.end(); return; }
    createReadStream(filePath, { start, end }).pipe(res);
    return;
  }

  res.writeHead(200, { ...headers, "Content-Length": String(size) });
  if (req.method === "HEAD") { res.end(); return; }
  createReadStream(filePath).pipe(res);
}

const httpServer = createServer((req, res) => {
  void (async () => {
    try {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const pathname = url.pathname;

      if (pathname === "/healthz" && req.method === "GET") {
        // Deliberately unguarded: returns only liveness + version, and the
        // edge (Cloudflare Access) still protects it from the internet.
        sendJson(res, 200, { ok: true, version: VERSION });
        return;
      }

      const auth = checkAuth(req, config);
      if (!auth.ok) {
        sendJson(res, auth.status, { error: auth.error });
        return;
      }

      if (pathname === "/mcp") {
        if (req.method === "POST" || req.method === "GET" || req.method === "DELETE") {
          await handleMcp(req, res);
        } else {
          sendJson(res, 405, { error: "method not allowed" });
        }
        return;
      }

      const fileMatch = /^\/files\/([^/]+)\/(.+)$/.exec(pathname);
      if (fileMatch && (req.method === "GET" || req.method === "HEAD")) {
        let filename: string;
        try {
          filename = decodeURIComponent(fileMatch[2] as string);
        } catch {
          sendJson(res, 404, { error: "not found" });
          return;
        }
        await handleFileDownload(req, res, fileMatch[1] as string, filename);
        return;
      }

      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      console.error("request failed:", err);
      if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
      else res.end();
    }
  })();
});

await fs.mkdir(config.filesDir, { recursive: true });

// TTL + storage-cap sweep at startup, then hourly.
const sweep = async () => {
  try {
    const expired = await sweepExpired(config);
    const evicted = await enforceStorageCap(config);
    if (expired > 0 || evicted > 0) {
      console.log(`sweep: removed ${expired} expired, ${evicted} over-cap downloads`);
    }
  } catch (err) {
    console.error("sweep failed:", err);
  }
};
await sweep();
setInterval(() => void sweep(), 60 * 60 * 1000).unref();

httpServer.listen(config.port, "127.0.0.1", () => {
  console.log(
    `youtube-mcp-server ${VERSION} listening on http://127.0.0.1:${config.port} ` +
      `(files: ${config.filesDir}, public base: ${config.publicBaseUrl}, ` +
      `auth: ${config.httpToken ? "bearer token" : "token-optional (edge OAuth)"})`,
  );
});
