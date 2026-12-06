import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { request as httpRequest } from "node:http";
import { connect } from "node:net";
import { describe, it } from "node:test";
import {
  apiRequest,
  createAddressingNode,
} from "./remote-addressing-helpers.ts";

const RELAY_TEST_BODY_LIMIT = 64 * 1024 * 1024;

function asObj(value: unknown): Record<string, unknown> {
  assert.equal(typeof value, "object");
  assert.ok(value !== null && !Array.isArray(value));
  return value as Record<string, unknown>;
}

function chunkedRequest(opts: {
  origin: string;
  path: string;
  method?: string;
  token: string;
  opId?: string;
  contentType?: string;
  body: Buffer;
  endInput?: boolean;
}): Promise<{
  status: number;
  body: string;
  connection: string | undefined;
  inputEnded: boolean;
}> {
  return new Promise((resolve, reject) => {
    let inputEnded = false;
    let settled = false;
    const req = httpRequest(
      new URL(opts.path, opts.origin),
      {
        method: opts.method ?? "POST",
        headers: {
          Authorization: `Bearer ${opts.token}`,
          ...(opts.opId ? { "X-Client-Op-Id": opts.opId } : {}),
          ...(opts.contentType ? { "Content-Type": opts.contentType } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          if (settled) return;
          settled = true;
          resolve({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            connection:
              typeof res.headers.connection === "string"
                ? res.headers.connection
                : undefined,
            inputEnded,
          });
        });
      },
    );
    const finishError = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    req.once("error", finishError);
    const split = Math.max(1, Math.floor(opts.body.length / 2));
    req.write(opts.body.subarray(0, split));
    req.write(opts.body.subarray(split));
    if (opts.endInput !== false) {
      inputEnded = true;
      req.end();
    }
    setTimeout(() => {
      finishError(new Error("chunked response did not complete"));
    }, 30_000).unref();
  });
}

async function rawChunkedWithoutEof(opts: {
  origin: string;
  path: string;
  method?: string;
  token: string;
  opId?: string;
  contentType?: string;
  body: Buffer;
}): Promise<{
  status: number;
  body: string;
  connection: string | undefined;
}> {
  const url = new URL(opts.origin);
  const socket = connect(Number(url.port), url.hostname);
  socket.setMaxListeners(20);
  const responseChunks: Buffer[] = [];
  let responseReceived = false;
  let sent = 0;
  let resolveResponse!: () => void;
  const responseReady = new Promise<void>((resolve) => {
    resolveResponse = resolve;
  });
  socket.on("data", (chunk: Buffer) => {
    responseChunks.push(chunk);
    const raw = Buffer.concat(responseChunks).toString("utf8");
    const split = raw.indexOf("\r\n\r\n");
    if (split < 0) return;
    const head = raw.slice(0, split);
    const body = raw.slice(split + 4);
    const contentLength = /content-length:\s*(\d+)/i.exec(head);
    if (
      !responseReceived &&
      ((/transfer-encoding:\s*chunked/i.test(head) &&
        body.includes("\r\n0\r\n\r\n")) ||
        (contentLength !== null &&
          Buffer.byteLength(body) >= Number(contentLength[1])))
    ) {
      responseReceived = true;
      resolveResponse();
    }
  });
  const failure = new Promise<never>((_resolve, reject) => {
    socket.once("error", reject);
    socket.setTimeout(30_000, () => {
      reject(
        new Error(
          `raw chunked response did not complete (sent=${sent}, response=${Buffer.concat(responseChunks).toString("utf8")})`,
        ),
      );
      socket.destroy();
    });
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  socket.write(
    [
      `${opts.method ?? "POST"} ${opts.path} HTTP/1.1`,
      `Host: ${url.host}`,
      `Authorization: Bearer ${opts.token}`,
      ...(opts.opId ? [`X-Client-Op-Id: ${opts.opId}`] : []),
      ...(opts.contentType ? [`Content-Type: ${opts.contentType}`] : []),
      "Transfer-Encoding: chunked",
      "Connection: close",
      "",
      "",
    ].join("\r\n"),
  );
  const chunkSize = 1024 * 1024;
  for (let offset = 0; offset < opts.body.length && !socket.destroyed;) {
    const chunk = opts.body.subarray(offset, offset + chunkSize);
    const accepted = socket.write(
      Buffer.concat([
        Buffer.from(`${chunk.length.toString(16)}\r\n`),
        chunk,
        Buffer.from("\r\n"),
      ]),
    );
    offset += chunk.length;
    sent += chunk.length;
    if (!accepted) {
      await new Promise<void>((resolve) => {
        const done = () => {
          socket.off("drain", done);
          socket.off("close", done);
          resolve();
        };
        socket.once("drain", done);
        socket.once("close", done);
      });
    }
  }
  await Promise.race([responseReady, failure]);
  socket.destroy();
  const raw = Buffer.concat(responseChunks).toString("utf8");
  const split = raw.indexOf("\r\n\r\n");
  assert.notEqual(split, -1, raw);
  const head = raw.slice(0, split);
  const status = Number(head.split(" ")[1]);
  let body = raw.slice(split + 4);
  if (/transfer-encoding: chunked/i.test(head)) {
    const decoded: string[] = [];
    while (body.length > 0) {
      const lineEnd = body.indexOf("\r\n");
      if (lineEnd < 0) break;
      const size = Number.parseInt(body.slice(0, lineEnd), 16);
      if (!Number.isFinite(size) || size === 0) break;
      const start = lineEnd + 2;
      decoded.push(body.slice(start, start + size));
      body = body.slice(start + size + 2);
    }
    body = decoded.join("");
  }
  return {
    status,
    body,
    connection: /connection: close/i.test(head) ? "close" : undefined,
  };
}

function multipartFile(
  mime = "text/plain",
  content = Buffer.from("relay body"),
): { contentType: string; body: Buffer } {
  const boundary = "relay-boundary";
  const body = Buffer.concat([
    Buffer.from(
      `--${boundary}\r\n` +
        'Content-Disposition: form-data; name="file"; filename="note"\r\n' +
        `Content-Type: ${mime}\r\n\r\n`,
    ),
    content,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return {
    contentType: `multipart/form-data; boundary=${boundary}`,
    body,
  };
}

describe("bounded routed request bodies", () => {
  it("returns a real 413 over chunked input before EOF or owner access, while legal multipart passes [behavior proof]", async () => {
    const owner = await createAddressingNode({ name: "upload-owner" });
    const hub = await createAddressingNode({
      name: "upload-hub",
      peers: [{ alias: "owner", target: owner }],
    });
    try {
      const remote = await apiRequest(
        hub.origin,
        "POST",
        `/api/v1/tasks/${hub.store.rootTaskId}/create?host=owner`,
        {
          token: hub.userToken,
          body: { agentId: "mock", title: "Upload Target" },
        },
      );
      assert.equal(remote.status, 201);
      const taskId = String(asObj(remote.body).id);

      const ownerRequests: string[] = [];
      owner.setRequestInterceptor(async (req, _res, next) => {
        ownerRequests.push(req.url ?? "/");
        await next();
      });
      let transferEncoding: string | string[] | undefined;
      let waitForAbortRead = false;
      let abortBodyReadStarted!: () => void;
      const abortBodyRead = new Promise<void>((resolve) => {
        abortBodyReadStarted = resolve;
      });
      hub.setRequestInterceptor(async (req, _res, next) => {
        transferEncoding = req.headers["transfer-encoding"];
        if (waitForAbortRead) {
          req.once("data", () => {
            abortBodyReadStarted();
          });
        }
        await next();
      });

      const tooLarge = await rawChunkedWithoutEof({
        origin: hub.origin,
        path: `/api/v1/tasks/${taskId}/attachments`,
        token: hub.userToken,
        contentType: "multipart/form-data; boundary=relay-large",
        body: Buffer.alloc(RELAY_TEST_BODY_LIMIT + 1, 0x61),
      });
      assert.equal(tooLarge.status, 413, tooLarge.body);
      assert.equal(JSON.parse(tooLarge.body).code, "request_too_large");
      assert.equal(tooLarge.connection, "close");
      assert.equal(transferEncoding, "chunked");
      assert.equal(
        ownerRequests.filter((url) => url.includes("/attachments")).length,
        0,
      );

      const routedOpTooLarge = await rawChunkedWithoutEof({
        origin: hub.origin,
        path: `/api/v1/tasks/${taskId}/title`,
        method: "PUT",
        token: hub.userToken,
        opId: `op-too-large-${randomUUID()}`,
        contentType: "application/json",
        body: Buffer.alloc(RELAY_TEST_BODY_LIMIT + 1, 0x62),
      });
      assert.equal(routedOpTooLarge.status, 413);
      assert.equal(
        ownerRequests.filter((url) => url.includes("/title")).length,
        0,
      );
      const directTooLarge = await rawChunkedWithoutEof({
        origin: owner.origin,
        path: `/api/v1/tasks/${taskId}/title`,
        method: "PUT",
        token: owner.userToken,
        opId: `op-direct-too-large-${randomUUID()}`,
        contentType: "application/json",
        body: Buffer.alloc(RELAY_TEST_BODY_LIMIT + 1, 0x63),
      });
      assert.equal(directTooLarge.status, 413);
      assert.equal(
        ownerRequests.filter((url) => url.includes("/title")).length,
        1,
      );

      const boundaryAtLimit = await chunkedRequest({
        origin: hub.origin,
        path: `/api/v1/tasks/${taskId}/title`,
        method: "PUT",
        token: hub.userToken,
        contentType: "application/json",
        body: Buffer.alloc(RELAY_TEST_BODY_LIMIT),
      });
      assert.equal(boundaryAtLimit.status, 400);

      const ownerLimit = multipartFile("image/png", Buffer.alloc(2048));
      const ownerLimitResponse = await chunkedRequest({
        origin: hub.origin,
        path: `/api/v1/tasks/${taskId}/attachments`,
        token: hub.userToken,
        contentType: ownerLimit.contentType,
        body: ownerLimit.body,
      });
      assert.equal(ownerLimitResponse.status, 413);
      assert.equal(
        JSON.parse(ownerLimitResponse.body).error,
        "Upload too large",
      );
      const legalUploadsBefore = ownerRequests.filter((url) =>
        url.includes("/attachments"),
      ).length;

      const legal = multipartFile();
      const uploaded = await chunkedRequest({
        origin: hub.origin,
        path: `/api/v1/tasks/${taskId}/attachments`,
        token: hub.userToken,
        contentType: legal.contentType,
        body: legal.body,
      });
      assert.equal(uploaded.status, 200);
      assert.equal(
        ownerRequests.filter((url) => url.includes("/attachments")).length,
        legalUploadsBefore + 1,
      );

      waitForAbortRead = true;
      const aborted = new Promise<void>((resolve, reject) => {
        const req = httpRequest(
          new URL(`/api/v1/tasks/${taskId}/attachments`, hub.origin),
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${hub.userToken}`,
              "Content-Type": "multipart/form-data; boundary=relay-abort",
            },
          },
          (res) => {
            res.resume();
            res.on("close", () => {
              resolve();
            });
          },
        );
        req.once("error", () => {
          resolve();
        });
        req.write(Buffer.alloc(1024));
        void abortBodyRead.then(() => req.destroy());
        req.once("close", () => {
          resolve();
        });
        setTimeout(() => {
          reject(new Error("aborted request did not close"));
        }, 1_000).unref();
      });
      await aborted;
      assert.equal(
        ownerRequests.filter((url) => url.includes("/attachments")).length,
        legalUploadsBefore + 1,
      );
    } finally {
      await hub.close();
      await owner.close();
    }
  });
});
