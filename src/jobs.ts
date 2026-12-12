import type { ProgressEvent } from "./ytdlp.js";

export type JobState = "queued" | "downloading" | "merging" | "done" | "error";

export interface DownloadJob {
  id: string;
  url: string;
  title: string | null;
  state: JobState;
  /** 0-100, monotonic non-decreasing; null until first byte progress. */
  percent: number | null;
  downloadedBytes: number | null;
  totalBytes: number | null;
  error: string | null;
  createdAt: string;
  updatedAt: string;
}

const MAX_RETAINED_JOBS = 100;

/**
 * In-memory registry of download jobs. A job is created before the download
 * enters the queue and survives client disconnects: the download runs to
 * completion server-side whether or not the requesting client is still
 * connected, and its state stays queryable via download_status /
 * list_downloads. Finished jobs become normal stored downloads (meta.json);
 * errored jobs keep their error here for the process lifetime (bounded by
 * MAX_RETAINED_JOBS, oldest finished evicted first).
 */
export class JobRegistry {
  private jobs = new Map<string, DownloadJob>();

  create(id: string, url: string): DownloadJob {
    const now = new Date().toISOString();
    const job: DownloadJob = {
      id,
      url,
      title: null,
      state: "queued",
      percent: null,
      downloadedBytes: null,
      totalBytes: null,
      error: null,
      createdAt: now,
      updatedAt: now,
    };
    this.jobs.set(id, job);
    this.prune();
    return job;
  }

  get(id: string): DownloadJob | undefined {
    return this.jobs.get(id);
  }

  /** Jobs still queued or running, oldest first. */
  active(): DownloadJob[] {
    return [...this.jobs.values()].filter(
      (job) => job.state === "queued" || job.state === "downloading" || job.state === "merging",
    );
  }

  /** Fold a yt-dlp progress event into the job. Percent never decreases. */
  applyProgress(job: DownloadJob, event: ProgressEvent): void {
    if (event.title) job.title = event.title;
    if (event.phase === "merging") {
      job.state = "merging";
    } else if (event.phase === "downloading" || event.phase === "metadata") {
      if (job.state === "queued") job.state = "downloading";
    }
    if (event.downloadedBytes !== null) job.downloadedBytes = event.downloadedBytes;
    if (event.totalBytes !== null) job.totalBytes = event.totalBytes;
    if (event.percent !== null) {
      const clamped = Math.max(0, Math.min(100, event.percent));
      job.percent = job.percent === null ? clamped : Math.max(job.percent, clamped);
    }
    job.updatedAt = new Date().toISOString();
  }

  markDone(job: DownloadJob, title: string): void {
    job.state = "done";
    job.title = title;
    job.percent = 100;
    job.updatedAt = new Date().toISOString();
    this.prune();
  }

  markError(job: DownloadJob, error: string): void {
    job.state = "error";
    job.error = error;
    job.updatedAt = new Date().toISOString();
    this.prune();
  }

  private prune(): void {
    if (this.jobs.size <= MAX_RETAINED_JOBS) return;
    for (const job of this.jobs.values()) {
      if (this.jobs.size <= MAX_RETAINED_JOBS) break;
      if (job.state === "done" || job.state === "error") this.jobs.delete(job.id);
    }
  }
}
