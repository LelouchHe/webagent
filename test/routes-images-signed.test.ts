import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Store } from "../src/store/index.ts";
import { storeAgentImage } from "../src/agent-image.ts";
import { createTestRequestHandler as createRequestHandler } from "./fixtures.ts";
import { AuthStore } from "../src/auth-store.ts";
import { signAttachmentUrl, verifyAttachmentSig } from "../src/auth.ts";

interface Resp {
  status: number;
  body: string;
  headers: http.IncomingHttpHeaders;
}

function req(
  port: number,
  method: string,
  path: string,
  headers?: Record<string, string>,
  body?: string | Buffer,
): Promise<Resp> {
  return new Promise((resolve, reject) => {
    const r = http.request(
      { hostname: "127.0.0.1", port, path, method, headers },
      (res) => {
        let data = "";
        res.on("data", (c: Buffer) => (data += c.toString()));
        res.on("end", () => {
          resolve({
            status: res.statusCode!,
            body: data,
            headers: res.headers,
          });
        });
      },
    );
    r.on("error", reject);
    if (body !== undefined) r.write(body);
    r.end();
  });
}

/**
 * Build a minimal `multipart/form-data` body with one file part. Returns
 * the body buffer and the matching Content-Type header. The caller wires
 * both into `req()` to upload via the new POST /attachments handler.
 */
function multipartFile(
  fieldName: string,
  filename: string,
  mimeType: string,
  data: Buffer,
): { body: Buffer; contentType: string } {
  const boundary = `----test-${Math.random().toString(36).slice(2)}`;
  const head = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="${fieldName}"; filename="${filename}"\r\n` +
      `Content-Type: ${mimeType}\r\n\r\n`,
    "utf8",
  );
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`, "utf8");
  return {
    body: Buffer.concat([head, data, tail]),
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

describe("image signed URLs", () => {
  let store: Store;
  let authStore: AuthStore;
  let tmpDir: string;
  let server: http.Server;
  let port: number;
  let token: string;
  const attachmentSecret = Buffer.alloc(32, 7);

  before(async () => {
    tmpDir = mkdtempSync(join(tmpdir(), "webagent-img-sign-"));
    const publicDir = join(tmpDir, "public");
    mkdirSync(publicDir);
    writeFileSync(join(publicDir, "index.html"), "");

    store = new Store(tmpDir);
    authStore = new AuthStore(join(tmpDir, "auth.json"));
    await authStore.load();
    token = (await authStore.addToken("ui", "api")).token;

    // Create a task so we have a valid taskId for image upload
    store.createTask("sess1", tmpDir, "auto", "test-agent");

    const handler = createRequestHandler({
      store,
      authStore,
      attachmentSecret,
      publicDir,
      dataDir: tmpDir,
      limits: { bash_output: 1024, image_upload: 10 * 1024 * 1024 },
      sseManager: { broadcast: () => {} } as never,
      serverVersion: "test",
    });
    server = http.createServer(handler);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    port = (server.address() as { port: number }).port;
  });

  after(async () => {
    await authStore.close();
    store.close();
    await new Promise<void>((r) =>
      server.close(() => {
        r();
      }),
    );
    rmSync(tmpDir, { recursive: true, force: true });
  });

  // PNG bytes (raw — multipart now sends the binary directly, no base64).
  const PNG = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489" +
      "0000000d49444154789c63600000000200015c2dec700000000049454e44ae426082",
    "hex",
  );

  function uploadPng(filename = "tiny.png") {
    const { body, contentType } = multipartFile(
      "file",
      filename,
      "image/png",
      PNG,
    );
    return req(
      port,
      "POST",
      "/api/v1/tasks/sess1/attachments",
      {
        Authorization: `Bearer ${token}`,
        "Content-Type": contentType,
        "Content-Length": String(body.length),
      },
      body,
    );
  }

  it("upload returns signed URL with sig+exp", async () => {
    const r = await uploadPng();
    assert.equal(r.status, 200);
    const body = JSON.parse(r.body);
    assert.match(body.url, /\?exp=\d+&sig=[a-f0-9]+$/);
    assert.equal(typeof body.attachmentId, "string");
    assert.equal(body.kind, "image");
    assert.equal(body.mimeType, "image/png");
    assert.equal(body.displayName, "tiny.png");
  });

  it("GET image with valid sig succeeds (no Bearer needed)", async () => {
    const upload = await uploadPng();
    const url = JSON.parse(upload.body).url as string;

    // No Authorization — must succeed because sig+exp are present
    const r = await req(port, "GET", url);
    assert.equal(r.status, 200);
  });

  it("returns a JSON 404 for a signed attachment file that is gone", async () => {
    const path = "/api/v1/tasks/sess1/attachments/missing.png";
    const signed = await req(
      port,
      "GET",
      `${path}?${signAttachmentUrl(path, attachmentSecret, 60)}`,
    );
    assert.equal(signed.status, 404);
    assert.equal(signed.headers["content-type"], "application/json");
    assert.deepEqual(JSON.parse(signed.body), { error: "Not found" });
  });

  it("re-signs owner Root history against the derived task attachment path", async () => {
    const rootId = store.ensureRootTask(tmpDir).id;
    store.attachAgentSession(rootId, "test-agent", "root-agent-session");
    const oldPath = `/api/v1/tasks/${rootId}/attachments/history.png`;
    store.saveEvent(
      rootId,
      "assistant_message",
      { text: "historical image", imageUrl: `${oldPath}?exp=1&sig=deadbeef` },
      { from_ref: "agent" },
    );

    const response = await req(port, "GET", `/api/v1/tasks/${rootId}/events`, {
      Authorization: `Bearer ${token}`,
    });

    assert.equal(response.status, 200);
    const payload = JSON.parse(response.body) as {
      events: Array<{ data: { data: string } }>;
    };
    const eventData = JSON.parse(payload.events.at(-1)!.data.data) as {
      imageUrl: string;
    };
    const parsed = new URL(eventData.imageUrl, "http://localhost");
    assert.equal(
      parsed.pathname,
      `/api/v1/tasks/${rootId}/attachments/history.png`,
    );
    assert.match(parsed.search, /^\?exp=\d+&sig=[a-f0-9]+$/);
    assert.equal(
      verifyAttachmentSig(
        parsed.pathname,
        parsed.searchParams.get("exp") ?? "",
        parsed.searchParams.get("sig") ?? "",
        attachmentSecret,
      ),
      true,
    );
  });

  it("projects an image reference from outside the loaded history page", async () => {
    const stored = storeAgentImage({
      store,
      dataDir: tmpDir,
      taskId: "sess1",
      data: PNG.toString("base64"),
      index: 30,
      limitBytes: 10 * 1024 * 1024,
    });
    assert.ok("stored" in stored);
    const sourceUri = "file:///tmp/copilot-generated.png";
    store.saveEvent(
      "sess1",
      "tool_call_update",
      {
        id: "generated",
        status: "completed",
        content: [],
        recoveredCopilotImage: { sourceUri, attachment: stored.stored },
      },
      { from_ref: "agent" },
    );
    store.saveEvent(
      "sess1",
      "assistant_message",
      { text: `![generated](${sourceUri})` },
      { from_ref: "agent" },
    );

    const response = await req(
      port,
      "GET",
      "/api/v1/tasks/sess1/events?limit=1",
      { Authorization: `Bearer ${token}` },
    );
    assert.equal(response.status, 200);
    const payload = JSON.parse(response.body) as {
      events: unknown[];
      imageReferences: Array<{
        sourceUri: string;
        attachment: { path: string };
      }>;
    };
    assert.equal(payload.events.length, 1);
    assert.equal(payload.imageReferences.length, 1);
    assert.equal(payload.imageReferences[0].sourceUri, sourceUri);
    const url = new URL(
      payload.imageReferences[0].attachment.path,
      "http://localhost",
    );
    assert.match(url.search, /^\?exp=\d+&sig=[a-f0-9]+$/);
  });

  it("re-signs a stored agent image in history and serves it by that URL", async () => {
    // Stored exactly the way the event handler stores one.
    const stored = storeAgentImage({
      store,
      dataDir: tmpDir,
      taskId: "sess1",
      data: PNG.toString("base64"),
      index: 1,
      limitBytes: 10 * 1024 * 1024,
    });
    assert.ok("stored" in stored);
    store.saveEvent(
      "sess1",
      "agent_image",
      { attachment: stored.stored },
      { from_ref: "agent" },
    );
    // The stored path is unsigned: re-signing is an egress concern.
    assert.equal(stored.stored.path.includes("?"), false);

    const response = await req(port, "GET", "/api/v1/tasks/sess1/events", {
      Authorization: `Bearer ${token}`,
    });
    assert.equal(response.status, 200);
    const payload = JSON.parse(response.body) as {
      events: Array<{ data: { type: string; data: string } }>;
    };
    const row = payload.events.find(
      (event) => event.data.type === "agent_image",
    )?.data;
    assert.ok(row);
    assert.equal(
      row.data.includes(PNG.toString("base64")),
      false,
      "history must not carry the bytes",
    );
    const attachment = (
      JSON.parse(row.data) as { attachment: { path: string } }
    ).attachment;
    const parsed = new URL(attachment.path, "http://localhost");
    assert.match(parsed.search, /^\?exp=\d+&sig=[a-f0-9]+$/);
    assert.equal(
      verifyAttachmentSig(
        parsed.pathname,
        parsed.searchParams.get("exp") ?? "",
        parsed.searchParams.get("sig") ?? "",
        attachmentSecret,
      ),
      true,
    );
    // The signed URL in the history payload actually serves the image.
    const image = await req(port, "GET", `${parsed.pathname}${parsed.search}`);
    assert.equal(image.status, 200);
    assert.equal(image.headers["content-type"], "image/png");

    // Re-signing is an egress mutation only: the stored record keeps the
    // unsigned base path, so a second read signs it again rather than
    // accumulating query strings.
    const storedRow = store
      .getEvents("sess1")
      .find((event) => event.type === "agent_image");
    assert.ok(storedRow);
    const storedPath = (
      JSON.parse(storedRow.data) as { attachment: { path: string } }
    ).attachment.path;
    assert.equal(storedPath, stored.stored.path);
    assert.equal(storedPath.includes("?"), false);
  });

  it("GET image without sig returns 401", async () => {
    const r = await req(
      port,
      "GET",
      "/api/v1/tasks/sess1/attachments/anything.png",
    );
    assert.equal(r.status, 401);
  });

  it("GET image with tampered sig returns 401", async () => {
    const upload = await uploadPng();
    const url = JSON.parse(upload.body).url as string;
    // Flip last char of sig
    const tampered = url.replace(/.$/, (c) => (c === "0" ? "1" : "0"));
    const r = await req(port, "GET", tampered);
    assert.equal(r.status, 401);
  });

  it("GET image with expired sig returns 401", async () => {
    const upload = await uploadPng();
    const fileMatch = JSON.parse(upload.body).url.match(
      /\/attachments\/([^/?]+)\?/,
    );
    const fileName = fileMatch![1];
    const path = `/api/v1/tasks/sess1/attachments/${fileName}`;
    // Sign with negative TTL
    const expiredQs = signAttachmentUrl(path, attachmentSecret, -10);
    const r = await req(port, "GET", `${path}?${expiredQs}`);
    assert.equal(r.status, 401);
  });

  it("GET image with sig for different path is rejected", async () => {
    const upload = await uploadPng();
    const url = JSON.parse(upload.body).url as string;
    // Move sig to a different file path
    const qs = url.split("?")[1];
    const r = await req(
      port,
      "GET",
      `/api/v1/tasks/sess1/attachments/other.png?${qs}`,
    );
    assert.equal(r.status, 401);
  });
});
