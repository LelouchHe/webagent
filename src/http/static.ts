import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import type { ServerResponse } from "node:http";
import { HTTP_STATUS } from "../http-status.ts";
import { MIME } from "./shared.ts";

/**
 * HTML entrypoints served by this app. Any new HTML page MUST be registered
 * here. Tests in `test/html-entrypoints.test.ts`, `test/csp.test.ts` and
 * `test/inline-assets.test.ts` rely on this list to enforce security
 * invariants (CSP header, no inline scripts/styles).
 */
export const HTML_ENTRYPOINTS = [
  { urlPath: "/", file: "index.html" },
  { urlPath: "/login", file: "login.html" },
  // Share viewer — served by share's own dispatcher at /s/:token
  // (see src/share/routes.ts → handleViewerHtml). The urlPath here is a
  // pseudo-path used only by the test invariants (CSP/inline checks); the
  // real route is /s/:token. Keep both views in sync if either changes.
  { urlPath: "/s", file: "share-viewer.html" },
] as const;

/**
 * Strict Content-Security-Policy for HTML responses.
 */
export const CSP_POLICY = [
  "default-src 'self'",
  "img-src 'self' data: blob:",
  "script-src 'self' 'wasm-unsafe-eval'",
  "style-src 'self'",
  "connect-src 'self'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

export async function handleStaticFile(
  res: ServerResponse,
  url: string,
  publicDir: string,
): Promise<void> {
  let staticPath = url.split("?")[0] ?? url;
  const htmlEntry = HTML_ENTRYPOINTS.find((e) => e.urlPath === staticPath);
  if (htmlEntry) staticPath = "/" + htmlEntry.file;
  const filePath = join(publicDir, staticPath);
  if (!filePath.startsWith(publicDir)) {
    res.writeHead(HTTP_STATUS.FORBIDDEN);
    res.end("Forbidden");
    return;
  }
  try {
    const data = await readFile(filePath);
    const ext = extname(filePath);
    const base = filePath.slice(filePath.lastIndexOf("/") + 1);
    const isHashedAsset = /\.[A-Za-z0-9_-]{8,}\.(js|css)$/.test(base);
    const isVendoredLib = staticPath.startsWith("/lib/");
    const cacheControl =
      isHashedAsset || isVendoredLib
        ? "public, max-age=31536000, immutable"
        : "no-cache";
    const headers: Record<string, string> = {
      "Content-Type": MIME[ext] ?? "application/octet-stream",
      "Cache-Control": cacheControl,
    };
    if (htmlEntry) headers["Content-Security-Policy"] = CSP_POLICY;
    res.writeHead(HTTP_STATUS.OK, headers);
    res.end(data);
  } catch {
    res.writeHead(HTTP_STATUS.NOT_FOUND);
    res.end("Not found");
  }
}
