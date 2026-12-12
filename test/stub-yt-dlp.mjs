#!/usr/bin/env node
// Fake yt-dlp for smoke tests: no network, deterministic output.
// - `--dump-single-json` -> prints metadata JSON
// - download mode -> writes a file at the -o template path
// - URL containing "slow" -> emits YTDLP_PROGRESS lines (the server's
//   --progress-template format) over ~3 s, then a [Merger] line, then the file
// Size via STUB_SIZE_BYTES (default 2048). Args recorded to STUB_ARGS_FILE.
import { writeFileSync, appendFileSync } from "node:fs";

const args = process.argv.slice(2);
if (process.env.STUB_ARGS_FILE) {
  appendFileSync(process.env.STUB_ARGS_FILE, JSON.stringify(args) + "\n");
}
if (!args.includes("--js-runtimes") || !args.includes("--no-playlist")) {
  console.error("stub: missing --js-runtimes or --no-playlist");
  process.exit(3);
}
if (args.includes("--dump-single-json")) {
  // URL containing "emoji" -> non-ASCII title (Content-Disposition regression)
  const title = args.some((a) => a.includes("emoji"))
    ? "Коты 😹 и собаки 🐶"
    : "Stub Video: A/B Test?";
  console.log(JSON.stringify({ title, duration: 42, id: "stub123" }));
  process.exit(0);
}
const outIdx = args.indexOf("-o");
if (outIdx === -1) {
  console.error("stub: no -o template");
  process.exit(3);
}
const ext = args.includes("-x") ? "mp3" : "mp4";
const filePath = args[outIdx + 1].replace("%(ext)s", ext);
const size = Number(process.env.STUB_SIZE_BYTES || 2048);
const buf = Buffer.alloc(size);
for (let i = 0; i < size; i += 1) buf[i] = i % 251;

const url = args[args.length - 1] ?? "";
if (url.includes("slow")) {
  // Six progress lines, 500 ms apart: 0/20/40/60/80/100% of a fake 10 MB
  // total (the written file is still STUB_SIZE_BYTES; progress totals are
  // just what a real yt-dlp would report mid-download).
  const total = 10 * 1024 * 1024;
  const steps = [0, 0.2, 0.4, 0.6, 0.8, 1];
  let i = 0;
  const tick = () => {
    const frac = steps[i];
    const downloaded = Math.floor(total * frac);
    const eta = Math.max(0, Math.round((1 - frac) * 3));
    console.log(`YTDLP_PROGRESS ${downloaded} ${total} ${total} 3495253 ${eta}`);
    i += 1;
    if (i < steps.length) {
      setTimeout(tick, 500);
    } else {
      console.log('[Merger] Merging formats into "download.mp4"');
      setTimeout(() => {
        writeFileSync(filePath, buf);
        console.error(`[stub] wrote ${size} bytes to ${filePath}`);
      }, 300);
    }
  };
  tick();
} else {
  writeFileSync(filePath, buf);
  console.error(`[stub] wrote ${size} bytes to ${filePath}`);
}
