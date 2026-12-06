import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { Store } from "../src/store/index.ts";
import { projectStoredEvents } from "../src/event-egress.ts";
import { SseManager, type SseClient } from "../src/sse-manager.ts";
import type { AgentEvent } from "../src/types.ts";

const SECRET = Buffer.alloc(32, 0x42);

function makeFakeClient(id: string) {
  const chunks: string[] = [];
  const res = {
    writableEnded: false,
    write(s: string) {
      chunks.push(s);
      return true;
    },
    on() {},
  } as unknown as SseClient["res"];
  const client: SseClient = { id, res, source: "tasks" };
  return { client, chunks };
}

function readSseEvents(chunks: string[]): Array<Record<string, unknown>> {
  return chunks
    .join("")
    .split("\n\n")
    .filter((block) => block.startsWith("data: "))
    .map(
      (block) =>
        JSON.parse(block.replace(/^data: /, "")) as Record<string, unknown>,
    );
}

describe("permission_request.rawInput egress invariant", () => {
  it("preserves attachment-shaped URLs and snake_case keys in DB, GET /events, and SSE while re-signing display URLs", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "webagent-rawinput-"));
    const store = new Store(tmpDir);
    try {
      store.createTask("s1", "/tmp/work", "auto", "test-agent");

      const rawInput = {
        file_url: "/api/v1/tasks/s1/attachments/secret.png?exp=100&sig=stale",
        nested_payload: {
          raw_command: "curl /api/v1/tasks/s1/attachments/other.png",
          snake_case_flag: true,
        },
      };
      const permissionPayload = {
        requestId: "perm-1",
        taskId: "s1",
        title: "Inspect /api/v1/tasks/s1/attachments/display.png?exp=1&sig=old",
        options: [
          { optionId: "allow", name: "Allow", kind: "allow_once" as const },
        ],
        rawInput,
      };
      const userMessagePayload = {
        text: "Look at /api/v1/tasks/s1/attachments/photo.png?exp=1&sig=old",
      };

      const permRow = store.saveEvent(
        "s1",
        "permission_request",
        permissionPayload,
        { from_ref: "agent" },
      );
      const msgRow = store.saveEvent("s1", "user_message", userMessagePayload, {
        from_ref: "user",
      });

      // 1. Raw DB bytes remain completely untouched.
      const dbRows = store.getEvents("s1");
      const dbPerm = dbRows.find((r) => r.seq === permRow.seq)!;
      assert.equal(dbPerm.data, JSON.stringify(permissionPayload));

      // 2. GET /events projection preserves permission_request.rawInput verbatim
      //    while re-signing normal display attachment URLs.
      const projected = projectStoredEvents(dbRows, {
        store,
        attachmentSecret: SECRET,
      });
      const projPerm = projected.find((r) => r.seq === permRow.seq)!;
      const projPermData = JSON.parse(projPerm.data) as {
        title: string;
        rawInput: typeof rawInput;
      };
      assert.deepEqual(
        projPermData.rawInput,
        rawInput,
        "GET /events must never rewrite permission_request.rawInput",
      );
      assert.match(
        projPermData.title,
        /\/api\/v1\/tasks\/s1\/attachments\/display\.png\?exp=\d+&sig=[a-f0-9]+/,
        "permission_request display title attachment URL should still be re-signed",
      );
      assert.notEqual(
        projPermData.title,
        permissionPayload.title,
        "stale signature in display title must be refreshed",
      );

      const projMsg = projected.find((r) => r.seq === msgRow.seq)!;
      const projMsgData = JSON.parse(projMsg.data) as { text: string };
      assert.match(
        projMsgData.text,
        /\/api\/v1\/tasks\/s1\/attachments\/photo\.png\?exp=\d+&sig=[a-f0-9]+/,
      );
      assert.notEqual(projMsgData.text, userMessagePayload.text);

      // 3. Live SSE broadcast preserves permission_request.rawInput verbatim
      //    while re-signing display attachment URLs.
      const sse = new SseManager();
      sse.setAttachmentSecret(SECRET);
      const { client, chunks } = makeFakeClient("cl-1");
      sse.add(client);

      const livePerm: AgentEvent = {
        type: "permission_request",
        ...permissionPayload,
      };
      const liveMsg: AgentEvent = {
        type: "user_message",
        taskId: "s1",
        text: userMessagePayload.text,
      };
      sse.broadcast(livePerm);
      sse.broadcast(liveMsg);

      const emitted = readSseEvents(chunks);
      assert.equal(emitted.length, 2);
      const ssePerm = emitted[0] as {
        title: string;
        rawInput: typeof rawInput;
      };
      assert.deepEqual(
        ssePerm.rawInput,
        rawInput,
        "SSE must never rewrite permission_request.rawInput",
      );
      assert.match(
        ssePerm.title,
        /\/api\/v1\/tasks\/s1\/attachments\/display\.png\?exp=\d+&sig=[a-f0-9]+/,
      );
      assert.notEqual(ssePerm.title, permissionPayload.title);

      const sseMsg = emitted[1] as { text: string };
      assert.match(
        sseMsg.text,
        /\/api\/v1\/tasks\/s1\/attachments\/photo\.png\?exp=\d+&sig=[a-f0-9]+/,
      );
      assert.notEqual(sseMsg.text, userMessagePayload.text);
    } finally {
      store.close();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
