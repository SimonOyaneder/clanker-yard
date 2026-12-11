import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { extname, join } from "node:path";
import type { Devices } from "../devices/devices";

const SESSION_PATH = "/web-session";
const COOKIE = "__Host-clanker-web";
const MONTH = 30 * 24 * 60 * 60;
const ASSET = /^\/assets\/[a-zA-Z0-9._-]+$/;
const INSTALL_ASSETS = new Set(["/manifest.webmanifest", "/icon-192.png", "/icon-512.png"]);
const MIME: Record<string, string> = {
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".woff2": "font/woff2",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

export function createWeb(dir: string, publicUrl: URL, devices: Devices) {
  function sameOrigin(req: IncomingMessage): boolean {
    return req.headers.host === publicUrl.host && req.headers.origin === publicUrl.origin;
  }

  return {
    /** La cookie equivale a una llave de dispositivo aprobada, solo para el RPC web del mismo origen. */
    authenticate(req: IncomingMessage, path: string): boolean {
      if (!path.startsWith("/rpc/") || req.headers.host !== publicUrl.host || req.headers["x-clanker-origin"] !== "ui") return false;
      if (req.method !== "GET" && !sameOrigin(req)) return false;
      const cookie = req.headers.cookie?.split(/;\s*/).find((value) => value.startsWith(`${COOKIE}=`));
      return cookie !== undefined && devices.authenticate(cookie.slice(COOKIE.length + 1))?.scope === "app";
    },

    async serve(req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
      if (path === SESSION_PATH) {
        if (req.method !== "POST") {
          res.writeHead(405, { allow: "POST" }).end();
        } else if (!sameOrigin(req)) {
          res.writeHead(403).end();
        } else {
          const key = req.headers.authorization?.match(/^Bearer ([a-zA-Z0-9_-]{43})$/)?.[1];
          if (!key || devices.authenticate(key)?.scope !== "app") {
            res.writeHead(401).end();
          } else {
            res.writeHead(204, {
              "cache-control": "no-store",
              "set-cookie": `${COOKIE}=${key}; Path=/; Max-Age=${MONTH}; Secure; HttpOnly; SameSite=Strict`,
            }).end();
          }
        }
        return true;
      }

      const index = path === "/";
      const installAsset = INSTALL_ASSETS.has(path);
      if (!index && !installAsset && !path.startsWith("/assets/")) return false;
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, { allow: "GET, HEAD" }).end();
        return true;
      }
      const mime = index ? "text/html; charset=utf-8" : MIME[extname(path)];
      if (!mime || (!index && !installAsset && !ASSET.test(path))) {
        res.writeHead(404).end();
        return true;
      }
      try {
        const body = await readFile(join(dir, index ? "index.html" : path.slice(1)));
        res.writeHead(200, {
          "content-type": mime,
          "content-length": body.byteLength,
          "cache-control": index ? "no-store" : installAsset ? "no-cache" : "public, max-age=31536000, immutable",
          "x-content-type-options": "nosniff",
          "referrer-policy": "no-referrer",
          ...(index && {
            "content-security-policy": "default-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: https:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
          }),
        }).end(req.method === "HEAD" ? undefined : body);
      } catch (error) {
        const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
        if (!missing) console.error(error);
        res.writeHead(missing ? 404 : 500).end();
      }
      return true;
    },
  };
}
