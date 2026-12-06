import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, realpath, rename, unlink } from "node:fs/promises";
import { extname, join } from "node:path";
import type { IncomingMessage, ServerResponse } from "node:http";
import busboy from "busboy";
import { signAttachmentUrl, verifyAttachmentSig } from "../auth.ts";
import {
  buildContentDisposition,
  classifyKind,
  isInlineMime,
  mimeToExt,
  normalizeDisplayName,
  sniffMime,
} from "../attachments.ts";
import { HTTP_STATUS } from "../http-status.ts";
import { readImageInfo } from "../image-info.ts";
import { errorMessage } from "../types.ts";
import { ATTACHMENT_UPLOAD_ROUTE_RE } from "./ops-adapter.ts";
import {
  json,
  MIME,
  type RequestHandlerDeps,
  type RouteContext,
  type RouteDispatchResult,
} from "./shared.ts";

const SAFE_ID = /^[a-zA-Z0-9_-]+$/;

async function handleAttachmentUpload(
  req: IncomingMessage,
  res: ServerResponse,
  taskId: string,
  deps: RequestHandlerDeps,
): Promise<void> {
  const { attachments, dataDir, limits } = deps;
  const fileUploadLimit = limits.file_upload ?? 52_428_800;
  if (!attachments.hasTask(taskId)) {
    json(res, HTTP_STATUS.NOT_FOUND, { error: "Task not found" });
    return;
  }
  const dir = join(dataDir, "tasks", taskId, "attachments");
  await mkdir(dir, { recursive: true });

  const uploadId = randomUUID();
  let tmpPath: string | null = null;
  let finalPath: string | null = null;
  let bytesWritten = 0;
  let fileMime = "";
  let fileExt = "bin";
  let displayName: string | null = null;
  let kind: "image" | "file" = "file";
  let limit = Math.max(limits.image_upload, fileUploadLimit);
  let limitExceeded = false;
  let sawFile = false;
  let aborted = false;
  let writeError: Error | null = null;
  let resolved = false;
  let writeDone: Promise<void> = Promise.resolve();

  const respond = (status: number, body: Record<string, unknown>): void => {
    if (resolved) return;
    resolved = true;
    json(res, status, body);
  };

  const cleanupTmp = async (): Promise<void> => {
    if (tmpPath) {
      await unlink(tmpPath).catch(() => {});
      tmpPath = null;
    }
  };

  return new Promise<void>((resolveOuter) => {
    const finish = async (
      status: number,
      body: Record<string, unknown>,
    ): Promise<void> => {
      respond(status, body);
      resolveOuter();
    };

    let bb: ReturnType<typeof busboy>;
    try {
      bb = busboy({
        headers: req.headers,
        defParamCharset: "utf8",
        limits: {
          files: 1,
          fields: 16,
          fieldNameSize: 100,
          fieldSize: 1024,
        },
      });
    } catch {
      void finish(HTTP_STATUS.BAD_REQUEST, { error: "Invalid multipart" });
      return;
    }

    bb.on("file", (fieldName, stream, info) => {
      if (sawFile) {
        stream.resume();
        return;
      }
      sawFile = true;
      if (fieldName !== "file") {
        stream.resume();
        void finish(HTTP_STATUS.BAD_REQUEST, {
          error: "Unexpected field name",
        });
        return;
      }
      fileMime = (info.mimeType || "application/octet-stream").toLowerCase();
      kind = classifyKind(fileMime);
      limit = kind === "image" ? limits.image_upload : fileUploadLimit;
      fileExt = mimeToExt(fileMime);
      displayName = info.filename ? normalizeDisplayName(info.filename) : null;
      displayName ??= kind === "image" ? "image" : "file";
      tmpPath = join(dir, `${uploadId}.${fileExt}.tmp`);
      finalPath = join(dir, `${uploadId}.${fileExt}`);
      const ws = createWriteStream(tmpPath);
      writeDone = new Promise<void>((resolveWs) => {
        ws.on("close", () => {
          resolveWs();
        });
      });
      stream.on("data", (chunk: Buffer) => {
        bytesWritten += chunk.length;
        if (bytesWritten > limit && !limitExceeded) {
          limitExceeded = true;
          stream.unpipe(ws);
          ws.destroy();
          stream.resume();
          req.unpipe(bb);
          req.resume();
          void (async () => {
            await writeDone;
            await cleanupTmp();
            await finish(HTTP_STATUS.PAYLOAD_TOO_LARGE, {
              error: "Upload too large",
            });
          })();
        }
      });
      stream.on("error", (err: Error) => {
        writeError = err;
      });
      ws.on("error", (err: Error) => {
        writeError = err;
      });
      stream.pipe(ws);
    });

    bb.on("error", (err: unknown) => {
      writeError = err instanceof Error ? err : new Error(String(err));
    });

    req.on("aborted", () => {
      aborted = true;
    });

    bb.on("close", () => {
      void (async () => {
        try {
          await writeDone;
          if (aborted) {
            await cleanupTmp();
            await finish(HTTP_STATUS.BAD_REQUEST, { error: "Upload aborted" });
            return;
          }
          if (limitExceeded) {
            await cleanupTmp();
            await finish(HTTP_STATUS.PAYLOAD_TOO_LARGE, {
              error: "Upload too large",
            });
            return;
          }
          if (writeError) {
            await cleanupTmp();
            await finish(HTTP_STATUS.INTERNAL_SERVER_ERROR, {
              error: "Upload failed",
            });
            return;
          }
          if (!sawFile || !tmpPath || !finalPath || !displayName) {
            await cleanupTmp();
            await finish(HTTP_STATUS.BAD_REQUEST, {
              error: "Missing file part",
            });
            return;
          }
          const head = await readFile(tmpPath).catch(() => Buffer.alloc(0));
          const headSlice = head.subarray(0, 4096);
          const sniffed = await sniffMime(headSlice);
          if (sniffed !== fileMime) {
            fileMime = sniffed;
            kind = classifyKind(fileMime);
            const newExt = mimeToExt(fileMime);
            if (newExt !== fileExt) {
              fileExt = newExt;
              const newTmp = join(dir, `${uploadId}.${fileExt}.tmp`);
              if (newTmp !== tmpPath) {
                await rename(tmpPath, newTmp);
                tmpPath = newTmp;
              }
              finalPath = join(dir, `${uploadId}.${fileExt}`);
            }
          }
          const imageInfo = kind === "image" ? readImageInfo(head) : null;
          await rename(tmpPath, finalPath);
          const rp = await realpath(finalPath);
          const row = attachments.insertAttachment({
            id: uploadId,
            taskId,
            kind,
            name: displayName,
            mime: fileMime,
            size: bytesWritten,
            realpath: rp,
            width: imageInfo?.width ?? null,
            height: imageInfo?.height ?? null,
          });
          const fileName = `${row.id}.${fileExt}`;
          const basePath = `/api/v1/tasks/${taskId}/attachments/${fileName}`;
          const fileUrl = `${basePath}?${signAttachmentUrl(basePath, deps.attachmentSecret, 3600)}`;
          await finish(HTTP_STATUS.OK, {
            attachmentId: row.id,
            displayName: row.name,
            mimeType: row.mime,
            size: row.size,
            width: row.width,
            height: row.height,
            kind: row.kind,
            path: `tasks/${taskId}/attachments/${fileName}`,
            url: fileUrl,
          });
        } catch (err) {
          await cleanupTmp();
          await finish(HTTP_STATUS.INTERNAL_SERVER_ERROR, {
            error: errorMessage(err),
          });
        }
      })();
    });

    req.pipe(bb);
  });
}

async function handleAttachmentGet(
  ctx: RouteContext,
  rawTaskId: string,
  rawFile: string,
): Promise<void> {
  const { res, url, deps } = ctx;
  const taskId = decodeURIComponent(rawTaskId);
  const file = decodeURIComponent(rawFile);
  const params = new URLSearchParams(url.split("?")[1] ?? "");
  const sig = params.get("sig") ?? "";
  const exp = params.get("exp") ?? "";
  const basePath = `/api/v1/tasks/${taskId}/attachments/${file}`;
  if (!verifyAttachmentSig(basePath, exp, sig, deps.attachmentSecret)) {
    res.writeHead(HTTP_STATUS.UNAUTHORIZED, {
      "Content-Type": "application/json",
    });
    res.end(JSON.stringify({ error: "Unauthorized" }));
    return;
  }
  const filePath = join(deps.dataDir, "tasks", taskId, "attachments", file);
  if (!filePath.startsWith(join(deps.dataDir, "tasks"))) {
    res.writeHead(HTTP_STATUS.FORBIDDEN);
    res.end("Forbidden");
    return;
  }
  const row = deps.attachments.getAttachmentByFile(taskId, file);
  try {
    const fileData = await readFile(filePath);
    const mime =
      row?.mime ?? (MIME[extname(filePath)] || "application/octet-stream");
    const headers: Record<string, string> = {
      "Content-Type": mime,
      "Cache-Control": "public, max-age=31536000, immutable",
      "X-Content-Type-Options": "nosniff",
    };
    if (row) {
      const disposition = isInlineMime(mime) ? "inline" : "attachment";
      headers["Content-Disposition"] = buildContentDisposition(
        disposition,
        row.name,
      );
    }
    res.writeHead(HTTP_STATUS.OK, headers);
    res.end(fileData);
  } catch {
    res.writeHead(HTTP_STATUS.NOT_FOUND, {
      "Content-Type": "application/json",
    });
    res.end(JSON.stringify({ error: "Not found" }));
  }
}

export function handleAttachmentRoutes(ctx: RouteContext): RouteDispatchResult {
  const { req, res, url, deps } = ctx;

  // --- Attachments (task-scoped) ---
  // POST /api/v1/tasks/:id/attachments
  const imgUploadMatch = url.match(ATTACHMENT_UPLOAD_ROUTE_RE);
  if (imgUploadMatch && req.method === "POST") {
    const taskId = decodeURIComponent(imgUploadMatch[1]);
    if (!SAFE_ID.test(taskId)) {
      json(res, HTTP_STATUS.BAD_REQUEST, { error: "Invalid task ID" });
      return true;
    }
    const ctype = req.headers["content-type"] ?? "";
    if (!ctype.toLowerCase().startsWith("multipart/form-data")) {
      json(res, HTTP_STATUS.BAD_REQUEST, {
        error: "Expected multipart/form-data",
      });
      return true;
    }
    return handleAttachmentUpload(req, res, taskId, deps);
  }

  // GET /api/v1/tasks/:id/attachments/:file
  const imgGetMatch = url.match(
    /^\/api\/v1\/tasks\/([^/]+)\/attachments\/([^/?]+)(\?.*)?$/,
  );
  if (imgGetMatch && req.method === "GET") {
    return handleAttachmentGet(ctx, imgGetMatch[1], imgGetMatch[2]);
  }

  return false;
}
