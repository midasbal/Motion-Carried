import { createServer, type Server } from "node:http";
import { POOL_LIMITS } from "@motion-carried/core";
import type { Pool } from "./handlers.js";

/** Mount the pool on Node's built-in http server. */
export function listen(
  pool: Pool,
  opts: { readonly port: number; readonly host?: string },
): Promise<{ readonly server: Server; readonly url: string }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > POOL_LIMITS.bodyBytes) tooLarge = true;
      else chunks.push(c);
    });
    req.on("error", () => res.destroy());
    req.on("end", () => {
      const host = req.headers.host ?? "localhost";
      const init: RequestInit = {
        method: req.method ?? "GET",
        headers: Object.fromEntries(
          Object.entries(req.headers).flatMap(([k, v]) => (typeof v === "string" ? [[k, v]] : [])),
        ),
      };
      if (req.method === "POST")
        init.body = tooLarge ? "x".repeat(POOL_LIMITS.bodyBytes + 1) : Buffer.concat(chunks);
      pool
        .handle(new Request(`http://${host}${req.url ?? "/"}`, init), {
          ...(req.socket.remoteAddress ? { ip: req.socket.remoteAddress } : {}),
        })
        .then(async (r) => {
          const text = await r.text();
          res.writeHead(r.status, Object.fromEntries(r.headers.entries()));
          res.end(text);
        })
        .catch(() => {
          res.writeHead(500);
          res.end();
        });
    });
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
