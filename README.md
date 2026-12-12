# @web4w3/youtube-mcp-server

MCP server that downloads a YouTube video ad-free (via [yt-dlp](https://github.com/yt-dlp/yt-dlp))
and returns an HTTPS link to the stored file. When the file is small enough, the file
itself is also returned in the tool result as an embedded resource payload.

Designed to run on a home Ubuntu host behind a Cloudflare Tunnel, with the MCP endpoint
and the file downloads on the **same subdomain**, both protected by Cloudflare Access
Managed OAuth at the edge:

- `https://youtube.web4w3.com/mcp` — MCP Streamable HTTP endpoint
- `https://youtube.web4w3.com/files/<id>/<filename>` — file download

## Tools

### `download_youtube`

| Input | Type | Notes |
|---|---|---|
| `url` | string, required | YouTube URL (`youtube.com`, `youtu.be`, `music.youtube.com`). Other hosts are rejected. |
| `quality` | `"best" \| "1080p" \| "720p" \| "480p" \| "audio"` | Default `"1080p"`. `"audio"` extracts mp3. Video prefers mp4+m4a merged via ffmpeg. |
| `max_size_mb` | number | If the final file exceeds this, it is deleted and an error is returned. |
| `embed` | boolean | Default `true`. Attach the file as an embedded resource when it is ≤ `EMBED_MAX_MB`. |

Returns structured content `{ id, title, download_url, size_bytes, duration_sec, expires_at }`,
a text summary, and — when embedded — a `resource` content item
`{ uri: download_url, mimeType, blob: <base64> }`. If the file is too big to embed,
the text says so and the link still works.

Downloads run one at a time (queued); each has a 10-minute timeout. Playlists are not
downloaded (`--no-playlist`).

### Progress streaming and disconnects

A long download behind Cloudflare Tunnel used to die client-side with HTTP 524:
the tunnel gives up after ~100 s of origin silence, while the server kept
downloading and the file landed anyway. Two mechanisms fix that:

- **Progress notifications.** Send `_meta.progressToken` with the `tools/call`
  and the response becomes an SSE stream carrying `notifications/progress`
  (0–100, throttled, monotonic) driven by real yt-dlp progress — metadata,
  downloading with bytes/speed/ETA, merging, done. The byte flow (plus the
  SDK's 15 s SSE keep-alive comments) keeps the connection alive through the
  tunnel. Without a progressToken the response is plain JSON, as before.
- **Async jobs.** Every download is a job, registered before it enters the
  queue and detached from the requesting connection. If the client
  disconnects or a proxy times the call out, the download continues
  server-side and finishes as a normal stored download.

### `download_status`

`{ id }` — job state (`queued` / `downloading` / `merging` / `done` / `error` /
`unknown`), percent, title, and when done the download URL and size; on error,
the failure message. Jobs are in-memory (errored jobs stay queryable for the
process lifetime); a stored file still reports `done` after a restart.

### `list_downloads`

All stored downloads, newest first: id, title, size, created/expires, download URL —
plus `active`: in-progress jobs with id, state, percent, title, and source URL.
That is how a disconnected caller finds the job id to poll with `download_status`.

### `delete_download`

`{ id }` — removes the file and its metadata.

## Storage

Files live under `FILES_DIR/<id>/<filename>` with a `meta.json` sidecar
(title, source URL, size, duration, created, expires). `<id>` is 12 chars of base64url.

- **TTL:** downloads expire after `FILE_TTL_DAYS` (default 7); an hourly sweep deletes them.
- **Storage cap:** when total stored size exceeds `STORAGE_CAP_MB` (default 5120),
  oldest downloads are evicted first — during the sweep, before accepting a new
  download, and after a download that pushed the total over the cap.

> Host note (Dec 2026): the Ubuntu host's disk is ~95% full with ~12 GB free.
> The 5 GB default cap is deliberate; do not raise it without freeing disk first.

File serving (`GET /files/:id/:filename`) requires the filename to match the metadata
exactly (no traversal, no guessing, `meta.json` is never served), and supports
`Range` requests and `HEAD`.

## Auth

Same token-optional pattern as the other `@web4w3` MCP servers:

- `MCP_HTTP_TOKEN` **set**: every request needs `Authorization: Bearer <token>`
  (constant-time compare, 401 on mismatch).
- `MCP_HTTP_TOKEN` **unset**: no token check — Cloudflare Access Managed OAuth is the
  auth layer. The server binds `127.0.0.1` only and rejects any request with an
  `Origin` header or a non-loopback `Host` header (403), so only the tunnel
  (which rewrites Host to `127.0.0.1:3203`) and local callers get through.

`GET /healthz` returns `{ ok: true, version }` without the auth guard (liveness only;
Access still protects it from the internet).

## Environment

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3203` | Listen port on 127.0.0.1 |
| `FILES_DIR` | `./files` | Where downloads are stored |
| `PUBLIC_BASE_URL` | `https://youtube.web4w3.com` | Base for generated download links |
| `MCP_HTTP_TOKEN` | *(unset)* | Optional bearer token (see Auth) |
| `YT_DLP_PATH` | `yt-dlp` | yt-dlp binary |
| `FFMPEG_LOCATION` | *(unset)* | Passed to yt-dlp `--ffmpeg-location` when ffmpeg is not on PATH |
| `JS_RUNTIME` | `node` | Passed to yt-dlp `--js-runtimes` (required for YouTube since yt-dlp 2025.11.12). Accepts `runtime:path` form |
| `FILE_TTL_DAYS` | `7` | Days before a download expires |
| `EMBED_MAX_MB` | `25` | Max file size returned as embedded payload |
| `STORAGE_CAP_MB` | `5120` | Total storage cap; oldest evicted first |

## Run

Requirements: Node ≥ 22, yt-dlp (with yt-dlp-ejs), ffmpeg.

```bash
npm install
npm run build
PORT=3203 FILES_DIR=./files node dist/index.js
# or, once published: npx @web4w3/youtube-mcp-server
```

Smoke test (stub yt-dlp, no network):

```bash
npm run build && npm run smoke
```

## Deployment sketch (Ubuntu host)

systemd user service — note the full `PATH`: on this host node lives under nvm,
yt-dlp in `~/.local/bin`, and ffmpeg in `~/bin`, none of which are on a service's
default PATH.

```ini
# ~/.config/systemd/user/youtube-mcp-server.service
[Unit]
Description=YouTube MCP server
After=network.target

[Service]
ExecStart=/home/andrey-karasev/.nvm/versions/node/v24.16.0/bin/node /home/andrey-karasev/.nvm/versions/node/v24.16.0/lib/node_modules/@web4w3/youtube-mcp-server/dist/index.js
WorkingDirectory=/home/andrey-karasev/youtube-mcp-server
Environment=PATH=/home/andrey-karasev/.nvm/versions/node/v24.16.0/bin:/home/andrey-karasev/.local/bin:/home/andrey-karasev/bin:/usr/local/bin:/usr/bin:/bin
Environment=PORT=3203
Environment=FILES_DIR=/home/andrey-karasev/youtube-mcp-server/files
Environment=PUBLIC_BASE_URL=https://youtube.web4w3.com
Environment=YT_DLP_PATH=/home/andrey-karasev/.local/bin/yt-dlp
Environment=FFMPEG_LOCATION=/home/andrey-karasev/bin
Environment=JS_RUNTIME=node:/home/andrey-karasev/.nvm/versions/node/v24.16.0/bin/node
# MCP_HTTP_TOKEN deliberately unset: Cloudflare Access is the auth layer.
Restart=on-failure

[Install]
WantedBy=default.target
```

Cloudflare Tunnel ingress (same tunnel as the other MCP servers):

- Hostname: `youtube.web4w3.com`, path: *(empty — both `/mcp` and `/files/...` must pass)*
- Service URL: `http://127.0.0.1:3203`
- **HTTP Host Header: `127.0.0.1:3203`** — required, or the server 403s every
  request as non-loopback Host.

Cloudflare Access: one application for the whole hostname `youtube.web4w3.com`
(covering `/mcp` and `/files/...`), same allow policy as the other MCP apps,
Managed OAuth enabled with the client's callback in Allowed redirect URIs
(Muse: `https://agent.meta.ai/api/hatch/oauth/callback`). A file link then opens
only where the user is signed in to Access — it is not publicly shareable.

## Publishing

Tag-triggered (`.github/workflows/publish.yml`): push a `v*` tag and CI publishes
to npm with provenance via OIDC trusted publishing. The npm trusted publisher must
be configured for this repo + `publish.yml` with "Allow npm publish" before the
first tag. `package.json` carries the `repository` field provenance verification
requires, and a `files` allowlist (`dist`, `README.md`) so tarballs stay clean.
