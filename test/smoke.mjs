// Smoke test: starts the built server against a stub yt-dlp and exercises
// MCP initialize/tools, auth guard, download+embed, file serving, traversal
// protection, size cap, storage cap eviction, token auth, SSE progress
// notifications, download_status, and disconnect resilience.
// Usage: npm run build && npm run smoke
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, "..");
const stub = path.join(here, "stub-yt-dlp.mjs");

let failures = 0;
function check(name, cond, extra = "") {
  console.log(`${cond ? "PASS" : "FAIL"}  ${name}${extra ? ` — ${extra}` : ""}`);
  if (!cond) failures += 1;
}

async function startServer(port, env) {
  const child = spawn("node", [path.join(root, "dist", "index.js")], {
    env: { ...process.env, PORT: String(port), YT_DLP_PATH: stub, ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let log = "";
  child.stdout.on("data", (d) => (log += d));
  child.stderr.on("data", (d) => (log += d));
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (r.ok) return { child, log: () => log };
    } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`server on ${port} did not start. Log:\n${log}`);
}

async function rpc(port, method, params, headers = {}, opts = {}) {
  const r = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: opts.signal,
  });
  const text = await r.text();
  // Responses are JSON, or SSE when the request carried a progressToken.
  // Parse both; notifications keep arrival order relative to the result.
  let json = null;
  const notifications = [];
  const contentType = r.headers.get("content-type") ?? "";
  if (contentType.includes("text/event-stream")) {
    for (const block of text.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .join("\n");
      if (!data) continue; // keep-alive comment frames
      let message;
      try { message = JSON.parse(data); } catch { continue; }
      if (message.method === "notifications/progress") notifications.push(message.params);
      else if (message.id === 1) json = message;
    }
  } else {
    try { json = JSON.parse(text); } catch {}
  }
  return { status: r.status, json, text, notifications, contentType };
}

const work = mkdtempSync(path.join(tmpdir(), "yt-mcp-smoke-"));
const filesDir = path.join(work, "files");
const argsFile = path.join(work, "stub-args.log");

// ---------- Server A: token-optional mode ----------
const A = 13203;
const a = await startServer(A, {
  FILES_DIR: filesDir,
  PUBLIC_BASE_URL: "https://youtube.web4w3.com",
  STUB_ARGS_FILE: argsFile,
  FFMPEG_LOCATION: "/home/andrey-karasev/bin",
  JS_RUNTIME: "node:/home/andrey-karasev/.nvm/versions/node/v24.16.0/bin/node",
});
try {
  const health = await (await fetch(`http://127.0.0.1:${A}/healthz`)).json();
  check("healthz", health.ok === true && health.version === "0.1.0", JSON.stringify(health));

  const init = await rpc(A, "initialize", {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "smoke", version: "0" },
  });
  check("initialize", init.status === 200 && init.json?.result?.serverInfo?.name === "youtube-mcp-server",
    init.json?.result?.serverInfo?.name);

  const tools = await rpc(A, "tools/list", {});
  const names = (tools.json?.result?.tools ?? []).map((t) => t.name).sort();
  check("tools/list", JSON.stringify(names) === JSON.stringify(
    ["delete_download", "download_status", "download_youtube", "list_downloads"]),
    names.join(","));

  const empty = await rpc(A, "tools/call", { name: "list_downloads", arguments: {} });
  check("list_downloads empty", empty.json?.result?.structuredContent?.downloads?.length === 0);

  // Auth guard: Origin header -> 403; non-loopback Host -> 403
  const origin = await rpc(A, "tools/list", {}, { Origin: "https://evil.example" });
  check("Origin header -> 403", origin.status === 403, `status ${origin.status}`);
  // fetch() will not override Host; use a raw request for this check.
  const { request } = await import("node:http");
  const hostStatus = await new Promise((resolve) => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
    const req = request(
      { host: "127.0.0.1", port: A, path: "/mcp", method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
                   Host: "evil.example", "Content-Length": Buffer.byteLength(body) } },
      (res) => { res.resume(); res.on("end", () => resolve(res.statusCode)); },
    );
    req.end(body);
  });
  check("non-loopback Host -> 403", hostStatus === 403, `status ${hostStatus}`);

  // URL validation
  const bad = await rpc(A, "tools/call", {
    name: "download_youtube",
    arguments: { url: "https://vimeo.com/12345" },
  });
  check("non-YouTube URL rejected", bad.json?.result?.isError === true,
    bad.json?.result?.content?.[0]?.text?.slice(0, 80));

  // Happy-path download with embed
  const dl = await rpc(A, "tools/call", {
    name: "download_youtube",
    arguments: { url: "https://www.youtube.com/watch?v=stub123" },
  });
  const sc = dl.json?.result?.structuredContent;
  check("download_youtube structuredContent",
    !!sc && /^[A-Za-z0-9_-]{12}$/.test(sc.id) && sc.size_bytes === 2048 && sc.duration_sec === 42,
    JSON.stringify(sc));
  check("download_url shape",
    sc?.download_url?.startsWith(`https://youtube.web4w3.com/files/${sc.id}/`) &&
    sc.download_url.endsWith(".mp4"), sc?.download_url);
  const resource = (dl.json?.result?.content ?? []).find((c) => c.type === "resource");
  const blobOk = resource && Buffer.from(resource.resource.blob, "base64").length === 2048 &&
    resource.resource.mimeType === "video/mp4";
  check("embedded resource payload", !!blobOk, resource?.resource?.mimeType);

  // yt-dlp invocation args: js runtime path + ffmpeg location passed through
  const stubArgs = readFileSync(argsFile, "utf8");
  check("JS_RUNTIME passed to yt-dlp", stubArgs.includes("node:/home/andrey-karasev/.nvm/versions/node/v24.16.0/bin/node"));
  check("FFMPEG_LOCATION passed to yt-dlp", stubArgs.includes("--ffmpeg-location") && stubArgs.includes("/home/andrey-karasev/bin"));

  // File serving: full + range
  const filePath = new URL(sc.download_url).pathname;
  const fileRes = await fetch(`http://127.0.0.1:${A}${filePath}`);
  const fileBuf = Buffer.from(await fileRes.arrayBuffer());
  check("GET /files/... 200 + bytes", fileRes.status === 200 && fileBuf.length === 2048 &&
    fileBuf[100] === 100 % 251, `status ${fileRes.status}`);
  check("Content-Disposition attachment",
    (fileRes.headers.get("content-disposition") ?? "").startsWith("attachment"));

  // Non-ASCII filename: header must not throw ERR_INVALID_CHAR (emoji titles)
  const emojiDl = await rpc(A, "tools/call", {
    name: "download_youtube",
    arguments: { url: "https://www.youtube.com/watch?v=emoji1", embed: false },
  });
  const emojiSc = emojiDl.json?.result?.structuredContent;
  const emojiRes = await fetch(`http://127.0.0.1:${A}${new URL(emojiSc.download_url).pathname}`);
  await emojiRes.arrayBuffer();
  check("emoji filename GET 200 + RFC5987 disposition",
    emojiRes.status === 200 &&
    (emojiRes.headers.get("content-disposition") ?? "").includes("filename*=UTF-8''"),
    `status ${emojiRes.status} ${emojiRes.headers.get("content-disposition")}`);
  await rpc(A, "tools/call", { name: "delete_download", arguments: { id: emojiSc.id } });
  const rangeRes = await fetch(`http://127.0.0.1:${A}${filePath}`, { headers: { Range: "bytes=10-19" } });
  const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
  check("Range request 206", rangeRes.status === 206 && rangeBuf.length === 10 && rangeBuf[0] === 10,
    `status ${rangeRes.status}`);

  // Traversal / guessing attempts -> 404
  for (const p of [
    "/files/..%2f..%2fetc/passwd",
    `/files/${sc.id}/meta.json`,
    `/files/${sc.id}/wrong-name.mp4`,
    "/files/not-an-id/x.mp4",
    "/files/%2e%2e/%2e%2e/package.json",
  ]) {
    const r = await fetch(`http://127.0.0.1:${A}${p}`);
    check(`traversal 404: ${p}`, r.status === 404, `status ${r.status}`);
  }

  // max_size_mb exceeded -> error + cleanup
  const tooBig = await rpc(A, "tools/call", {
    name: "download_youtube",
    arguments: { url: "https://youtu.be/stub123", max_size_mb: 0.001 },
  });
  check("max_size_mb exceeded -> error", tooBig.json?.result?.isError === true,
    tooBig.json?.result?.content?.[0]?.text?.slice(0, 80));
  const after = await rpc(A, "tools/call", { name: "list_downloads", arguments: {} });
  check("oversized download not stored", after.json?.result?.structuredContent?.downloads?.length === 1);

  // Audio quality -> mp3
  const audio = await rpc(A, "tools/call", {
    name: "download_youtube",
    arguments: { url: "https://music.youtube.com/watch?v=stub123", quality: "audio", embed: false },
  });
  const asc = audio.json?.result?.structuredContent;
  check("audio download -> .mp3, no embed when embed=false",
    asc?.download_url?.endsWith(".mp3") &&
    !(audio.json?.result?.content ?? []).some((c) => c.type === "resource"), asc?.download_url);

  // delete_download
  const del = await rpc(A, "tools/call", { name: "delete_download", arguments: { id: asc.id } });
  check("delete_download", del.json?.result?.structuredContent?.deleted === true &&
    !existsSync(path.join(filesDir, asc.id)));

  // --- Progress streaming (SSE) + job status + disconnect resilience ---
  // No progressToken -> plain JSON response, as before.
  const plain = await rpc(A, "tools/call", { name: "list_downloads", arguments: {} });
  check("no progressToken -> JSON response",
    plain.contentType.includes("application/json") && plain.notifications.length === 0,
    plain.contentType);

  // Slow download with progressToken -> notifications before the result.
  const slow = await rpc(A, "tools/call", {
    name: "download_youtube",
    arguments: { url: "https://youtu.be/slow-progress" },
    _meta: { progressToken: "smoke-progress-1" },
  });
  const slowSc = slow.json?.result?.structuredContent;
  const percents = slow.notifications.map((n) => n.progress);
  check("progress: SSE response with notifications",
    slow.contentType.includes("text/event-stream") && slow.notifications.length >= 3,
    `${slow.notifications.length} notifications, ${slow.contentType}`);
  check("progress: token echoed, total=100",
    slow.notifications.every((n) => n.progressToken === "smoke-progress-1" && n.total === 100));
  check("progress: monotonic, ends at 100",
    percents.every((p, i) => i === 0 || p >= percents[i - 1]) && percents[percents.length - 1] === 100,
    percents.join(","));
  check("progress: messages present",
    slow.notifications.every((n) => typeof n.message === "string" && n.message.length > 0),
    slow.notifications.map((n) => n.message).join(" | ").slice(0, 160));
  check("progress: final result shape unchanged",
    !!slowSc && slowSc.size_bytes === 2048 && slowSc.download_url.includes(`/files/${slowSc.id}/`),
    JSON.stringify(slowSc));

  // download_status after completion + unknown id.
  const statusDone = await rpc(A, "tools/call",
    { name: "download_status", arguments: { id: slowSc.id } });
  check("download_status done",
    statusDone.json?.result?.structuredContent?.state === "done" &&
    statusDone.json?.result?.structuredContent?.percent === 100 &&
    statusDone.json?.result?.structuredContent?.download_url === slowSc.download_url,
    JSON.stringify(statusDone.json?.result?.structuredContent));
  const statusUnknown = await rpc(A, "tools/call",
    { name: "download_status", arguments: { id: "AAAAAAAAAAAA" } });
  check("download_status unknown id",
    statusUnknown.json?.result?.structuredContent?.state === "unknown");

  // In-progress visibility: start a slow download, poll while it runs.
  const inFlight = rpc(A, "tools/call", {
    name: "download_youtube",
    arguments: { url: "https://youtu.be/slow-inflight" },
    _meta: { progressToken: "smoke-progress-2" },
  });
  let activeJob = null;
  for (let i = 0; i < 40 && !activeJob; i += 1) {
    const list = await rpc(A, "tools/call", { name: "list_downloads", arguments: {} });
    activeJob = (list.json?.result?.structuredContent?.active ?? [])[0] ?? null;
    if (!activeJob) await new Promise((r) => setTimeout(r, 150));
  }
  check("list_downloads shows in-progress job",
    !!activeJob && ["queued", "downloading", "merging"].includes(activeJob.state),
    JSON.stringify(activeJob));
  const statusMid = await rpc(A, "tools/call",
    { name: "download_status", arguments: { id: activeJob.id } });
  const mid = statusMid.json?.result?.structuredContent;
  check("download_status during download",
    ["queued", "downloading", "merging"].includes(mid?.state) &&
    (mid.percent === null || (mid.percent >= 0 && mid.percent <= 100)),
    JSON.stringify(mid));
  const inFlightResult = await inFlight;
  check("in-flight download completes normally",
    inFlightResult.json?.result?.structuredContent?.id === activeJob.id);

  // Disconnect resilience: abort the client request mid-download; the job
  // must continue server-side and land as a stored download.
  const abort = new AbortController();
  const doomed = rpc(A, "tools/call", {
    name: "download_youtube",
    arguments: { url: "https://youtu.be/slow-disconnect" },
    _meta: { progressToken: "smoke-progress-3" },
  }, {}, { signal: abort.signal }).catch(() => null);
  let doomedJob = null;
  for (let i = 0; i < 40 && !doomedJob; i += 1) {
    const list = await rpc(A, "tools/call", { name: "list_downloads", arguments: {} });
    doomedJob = (list.json?.result?.structuredContent?.active ?? [])[0] ?? null;
    if (!doomedJob) await new Promise((r) => setTimeout(r, 150));
  }
  abort.abort();
  await doomed;
  let recovered = null;
  for (let i = 0; i < 60; i += 1) {
    const st = await rpc(A, "tools/call",
      { name: "download_status", arguments: { id: doomedJob.id } });
    recovered = st.json?.result?.structuredContent;
    if (recovered?.state === "done" || recovered?.state === "error") break;
    await new Promise((r) => setTimeout(r, 250));
  }
  check("disconnect: job completes server-side",
    recovered?.state === "done" && !!recovered.download_url &&
    existsSync(path.join(filesDir, doomedJob.id)),
    JSON.stringify(recovered));
  const finalList = await rpc(A, "tools/call", { name: "list_downloads", arguments: {} });
  check("disconnect: file listed, nothing left active",
    (finalList.json?.result?.structuredContent?.downloads ?? []).some((d) => d.id === doomedJob.id) &&
    (finalList.json?.result?.structuredContent?.active ?? []).length === 0);
} finally {
  a.child.kill("SIGTERM");
}

// ---------- Server B: token mode + tiny embed cap + storage cap ----------
const B = 13204;
const filesDirB = path.join(work, "files-b");
const b = await startServer(B, {
  FILES_DIR: filesDirB,
  MCP_HTTP_TOKEN: "smoke-test-token",
  EMBED_MAX_MB: "0.001",
  STORAGE_CAP_MB: "0.003", // ~3 KB: second 2 KB download evicts the first
});
try {
  const noTok = await rpc(B, "tools/list", {});
  check("token mode: no token -> 401", noTok.status === 401, `status ${noTok.status}`);
  const wrongTok = await rpc(B, "tools/list", {}, { Authorization: "Bearer wrong" });
  check("token mode: wrong token -> 401", wrongTok.status === 401, `status ${wrongTok.status}`);
  const auth = { Authorization: "Bearer smoke-test-token" };
  const okTok = await rpc(B, "tools/list", {}, auth);
  check("token mode: right token -> 200", okTok.status === 200, `status ${okTok.status}`);

  const dl1 = await rpc(B, "tools/call",
    { name: "download_youtube", arguments: { url: "https://youtu.be/one" } }, auth);
  const sc1 = dl1.json?.result?.structuredContent;
  const hasResource = (dl1.json?.result?.content ?? []).some((c) => c.type === "resource");
  const text1 = dl1.json?.result?.content?.[0]?.text ?? "";
  check("embed skipped over EMBED_MAX_MB, explained in text",
    !!sc1 && !hasResource && /embed limit/.test(text1), text1.split("\n").pop());

  const dl2 = await rpc(B, "tools/call",
    { name: "download_youtube", arguments: { url: "https://youtu.be/two" } }, auth);
  const sc2 = dl2.json?.result?.structuredContent;
  const list = await rpc(B, "tools/call", { name: "list_downloads", arguments: {} }, auth);
  const ids = (list.json?.result?.structuredContent?.downloads ?? []).map((d) => d.id);
  check("storage cap evicts oldest",
    ids.length === 1 && ids[0] === sc2.id && !existsSync(path.join(filesDirB, sc1.id)),
    `remaining: ${ids.join(",")}`);
} finally {
  b.child.kill("SIGTERM");
}

rmSync(work, { recursive: true, force: true });
console.log(failures === 0 ? "\nALL CHECKS PASSED" : `\n${failures} CHECK(S) FAILED`);
process.exit(failures === 0 ? 0 : 1);
