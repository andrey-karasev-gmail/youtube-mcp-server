import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Config } from "./config.js";

/**
 * Token-optional auth, same pattern as the other @web4w3 MCP servers:
 *
 * - MCP_HTTP_TOKEN set: every request must carry `Authorization: Bearer <token>`,
 *   compared in constant time; mismatch/missing -> 401.
 * - MCP_HTTP_TOKEN unset: no token check (Cloudflare Access Managed OAuth is the
 *   auth layer at the edge), but the server binds 127.0.0.1 only and rejects
 *   requests that look like they bypassed the tunnel: any Origin header, or a
 *   non-loopback Host header -> 403. The tunnel ingress rewrites Host to
 *   127.0.0.1:<port>, so legitimate proxied requests pass.
 */
export function checkAuth(req: IncomingMessage, config: Config): { ok: true } | { ok: false; status: number; error: string } {
  if (config.httpToken !== undefined) {
    const header = req.headers.authorization ?? "";
    const presented = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
    if (!constantTimeEqual(presented, config.httpToken)) {
      return { ok: false, status: 401, error: "unauthorized" };
    }
    return { ok: true };
  }

  if (req.headers.origin !== undefined) {
    return { ok: false, status: 403, error: "forbidden: Origin header not allowed" };
  }
  const host = (req.headers.host ?? "").toLowerCase();
  if (!isLoopbackHost(host)) {
    return { ok: false, status: 403, error: "forbidden: non-loopback Host header" };
  }
  return { ok: true };
}

function constantTimeEqual(a: string, b: string): boolean {
  // Hash both sides so timingSafeEqual always sees equal-length buffers and
  // the comparison leaks neither length nor prefix information.
  const digestA = createHash("sha256").update(a).digest();
  const digestB = createHash("sha256").update(b).digest();
  return timingSafeEqual(digestA, digestB);
}

function isLoopbackHost(host: string): boolean {
  // Strip the port. IPv6 loopback arrives as "[::1]" or "[::1]:3203".
  let hostname = host;
  if (hostname.startsWith("[")) {
    const end = hostname.indexOf("]");
    hostname = end === -1 ? hostname : hostname.slice(1, end);
  } else {
    hostname = hostname.split(":")[0] ?? "";
  }
  return hostname === "127.0.0.1" || hostname === "localhost" || hostname === "::1";
}

export function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(payload),
  });
  res.end(payload);
}
