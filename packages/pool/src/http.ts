import { createServer, type Server, type ServerResponse } from "node:http";
import { POOL_LIMITS } from "@motion-carried/core";
import type { Pool } from "./handlers.js";
import { FIXED } from "./limits.js";

/** Answer 413 and close the connection: whatever body was announced or sent is never buffered. */
function refuseLarge(req: import("node:http").IncomingMessage, res: ServerResponse): void {
  res.writeHead(413, { "content-type": "application/json", connection: "close" });
  res.end(
    JSON.stringify({
      error: {
        code: "too_large",
        message: `A request may be at most ${POOL_LIMITS.bodyBytes} bytes.`,
      },
    }),
    () => req.destroy(),
  );
}

const bad = (res: ServerResponse, status: number, text: string): void => {
  if (res.headersSent) {
    res.destroy();
    return;
  }
  res.writeHead(status, { "content-type": "application/json", connection: "close" });
  res.end(JSON.stringify({ error: { code: "bad_request", message: text } }));
};

/**
 * Mount the pool on Node's built-in http server. Whatever a client sends, one bad request ends
 * with an answer for that request and the server keeps serving. The URL is built from the request
 * path alone: the Host header is never used, so a malformed one cannot break anything.
 */
export function listen(
  pool: Pool,
  opts: { readonly port: number; readonly host?: string },
): Promise<{ readonly server: Server; readonly url: string }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    // A request that announces a body above the limit is refused before any of it is read, even
    // when the client then sends nothing at all.
    if (Number(req.headers["content-length"] ?? 0) > POOL_LIMITS.bodyBytes) {
      refuseLarge(req, res);
      return;
    }
    req.on("data", (c: Buffer) => {
      if (tooLarge) return;
      size += c.length;
      if (size > POOL_LIMITS.bodyBytes) {
        tooLarge = true;
        chunks.length = 0;
        // Stop reading at once and close the connection: the rest of the body is never buffered.
        refuseLarge(req, res);
        return;
      }
      chunks.push(c);
    });
    req.on("error", () => res.destroy());
    req.on("end", () => {
      if (tooLarge) return;
      let request: Request;
      try {
        const init: RequestInit = {
          method: req.method ?? "GET",
          headers: Object.fromEntries(
            Object.entries(req.headers).flatMap(([k, v]) =>
              typeof v === "string" ? [[k, v]] : [],
            ),
          ),
        };
        if (req.method === "POST" || req.method === "DELETE") init.body = Buffer.concat(chunks);
        // The request target is a path (origin form): joined to the host as text, so one that
        // starts with two slashes stays a path and is not read as another host's address.
        const target = req.url ?? "/";
        if (!target.startsWith("/")) throw new Error("not a path");
        request = new Request(new URL(`http://pool.invalid${target}`), init);
      } catch {
        bad(res, 400, "That request cannot be read.");
        return;
      }
      pool
        .handle(request, {
          ...(req.socket.remoteAddress ? { ip: req.socket.remoteAddress } : {}),
        })
        .then(async (r) => {
          const text = await r.text();
          res.writeHead(r.status, Object.fromEntries(r.headers.entries()));
          res.end(text);
        })
        .catch((e: unknown) => {
          // The caller sees one plain sentence; the operator needs the cause. Never the request
          // body or headers: they may hold signatures or a webhook URL.
          const top =
            e instanceof Error
              ? `${e.name}: ${e.message} ${e.stack?.split("\n")[1]?.trim() ?? ""}`
              : String(e);
          console.error(
            `pool 500 on ${request.method} ${new URL(request.url).pathname}: ${top.trim()}`,
          );
          bad(res, 500, "The pool failed on its side.");
        });
    });
  });
  // Node's own defaults wait five minutes for a request; a pool behind an edge never needs that.
  server.requestTimeout = FIXED.requestTimeoutSeconds * 1000;
  server.headersTimeout = FIXED.headersTimeoutSeconds * 1000;
  server.on("clientError", (_e, socket) => {
    if (socket.writable) socket.end("HTTP/1.1 400 Bad Request\r\nconnection: close\r\n\r\n");
    else socket.destroy();
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(opts.port, opts.host ?? "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : opts.port;
      resolve({ server, url: `http://${opts.host ?? "127.0.0.1"}:${port}` });
    });
  });
}

/**
 * Stop accepting connections and let requests in flight finish. Idle keep-alive connections are
 * closed at once (`close` alone waits for them), and any that are still open after a few seconds
 * are cut, so a stop under load ends on its own before the host's kill.
 */
export function stopListening(server: Server, graceMs = 5000): Promise<void> {
  return new Promise((resolve) => {
    const cut = setTimeout(() => server.closeAllConnections(), graceMs);
    cut.unref();
    server.close(() => {
      clearTimeout(cut);
      resolve();
    });
    server.closeIdleConnections();
  });
}
