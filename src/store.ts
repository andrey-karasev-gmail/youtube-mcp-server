import { randomBytes } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import type { Config } from "./config.js";

export interface DownloadMeta {
  id: string;
  title: string;
  source_url: string;
  filename: string;
  size_bytes: number;
  duration_sec: number | null;
  quality: string;
  mime_type: string;
  created_at: string;
  expires_at: string;
}

/** IDs are 12 chars of base64url (9 random bytes). Anything else is not ours. */
export const ID_PATTERN = /^[A-Za-z0-9_-]{12}$/;

const MIME_BY_EXT: Record<string, string> = {
  ".mp4": "video/mp4",
  ".m4v": "video/mp4",
  ".webm": "video/webm",
  ".mkv": "video/x-matroska",
  ".mov": "video/quicktime",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".opus": "audio/opus",
  ".ogg": "audio/ogg",
  ".wav": "audio/wav",
};

export function mimeTypeFor(filename: string): string {
  return MIME_BY_EXT[path.extname(filename).toLowerCase()] ?? "application/octet-stream";
}

export function newDownloadId(): string {
  return randomBytes(9).toString("base64url");
}

export function downloadDir(config: Config, id: string): string {
  return path.join(config.filesDir, id);
}

export function downloadUrl(config: Config, meta: Pick<DownloadMeta, "id" | "filename">): string {
  return `${config.publicBaseUrl}/files/${meta.id}/${encodeURIComponent(meta.filename)}`;
}

/** Turn a video title into a safe, readable filename (keeps Unicode letters). */
export function sanitizeFilename(title: string, ext: string): string {
  const cleaned = title
    .replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\.+/, "")
    .slice(0, 150)
    .trim();
  const base = cleaned.length > 0 ? cleaned : "youtube-video";
  const cleanExt = ext.startsWith(".") ? ext : `.${ext}`;
  return `${base}${cleanExt}`;
}

export async function writeMeta(config: Config, meta: DownloadMeta): Promise<void> {
  const dir = downloadDir(config, meta.id);
  await fs.mkdir(dir, { recursive: true });
  await fs.writeFile(path.join(dir, "meta.json"), JSON.stringify(meta, null, 2) + "\n", "utf8");
}

export async function readMeta(config: Config, id: string): Promise<DownloadMeta | null> {
  if (!ID_PATTERN.test(id)) return null;
  try {
    const raw = await fs.readFile(path.join(downloadDir(config, id), "meta.json"), "utf8");
    const meta = JSON.parse(raw) as DownloadMeta;
    if (meta.id !== id || typeof meta.filename !== "string") return null;
    return meta;
  } catch {
    return null;
  }
}

export async function listDownloads(config: Config): Promise<DownloadMeta[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(config.filesDir);
  } catch {
    return [];
  }
  const metas: DownloadMeta[] = [];
  for (const entry of entries) {
    if (!ID_PATTERN.test(entry)) continue;
    const meta = await readMeta(config, entry);
    if (meta) metas.push(meta);
  }
  metas.sort((a, b) => b.created_at.localeCompare(a.created_at));
  return metas;
}

export async function deleteDownload(config: Config, id: string): Promise<boolean> {
  if (!ID_PATTERN.test(id)) return false;
  const dir = downloadDir(config, id);
  // Belt and braces: the resolved dir must be a direct child of FILES_DIR.
  if (path.dirname(path.resolve(dir)) !== path.resolve(config.filesDir)) return false;
  try {
    await fs.rm(dir, { recursive: true, force: false });
    return true;
  } catch {
    return false;
  }
}

/** Delete every download whose expiry has passed. Returns how many were removed. */
export async function sweepExpired(config: Config, now: Date = new Date()): Promise<number> {
  const metas = await listDownloads(config);
  let removed = 0;
  for (const meta of metas) {
    if (new Date(meta.expires_at).getTime() <= now.getTime()) {
      if (await deleteDownload(config, meta.id)) removed += 1;
    }
  }
  return removed;
}

/**
 * Evict oldest downloads (by created_at) until total stored size is at or
 * under STORAGE_CAP_MB. `protectId` (a just-finished download) is never
 * evicted by this call; if it alone exceeds the cap it stays until TTL or a
 * later sweep. Returns how many downloads were removed.
 */
export async function enforceStorageCap(config: Config, protectId?: string): Promise<number> {
  const metas = await listDownloads(config);
  let total = metas.reduce((sum, meta) => sum + meta.size_bytes, 0);
  if (total <= config.storageCapBytes) return 0;
  const oldestFirst = [...metas].sort((a, b) => a.created_at.localeCompare(b.created_at));
  let removed = 0;
  for (const meta of oldestFirst) {
    if (total <= config.storageCapBytes) break;
    if (meta.id === protectId) continue;
    if (await deleteDownload(config, meta.id)) {
      total -= meta.size_bytes;
      removed += 1;
    }
  }
  return removed;
}
