import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { SseManager } from "../src/sse-manager.ts";
import type { Store } from "../src/store/index.ts";
import { stripRawOutputImageData } from "../src/tool-result-image.ts";
import type { ToolContentItem } from "../src/types.ts";
import {
  attachmentOf,
  createToolResultImageHarness,
  disposeToolResultImageHarness,
  png,
  textOf,
  type ToolResultImageHarness,
} from "./tool-result-images-harness.ts";

/**
 * The live SSE frame is `rawOutput`'s only egress: `saveEvent` omits the field,
 * so SQLite, `GET /events`, the MCP history tools and share pages never see it.
 * An agent that repeats the tool's content inside `rawOutput` would still put
 * the image's base64 on the wire, so the frame itself is what this asserts.
 */
describe("tool-result images: the live frame", () => {
  let harness: ToolResultImageHarness;
  let frames: string[];

  /** A harness writing real SSE frames into `frames`. */
  function createHarness(
    extra: Partial<Parameters<typeof createToolResultImageHarness>[0]> = {},
  ): ToolResultImageHarness {
    const sse = new SseManager();
    sse.add({
      id: "frame-client",
      source: "tasks",
      res: {
        writableEnded: false,
        write(data: string) {
          frames.push(data);
          return true;
        },
        on() {},
      },
    } as unknown as Parameters<SseManager["add"]>[0]);
    return createToolResultImageHarness({ sseManager: sse, ...extra });
  }

  /**
   * The harness store with one attachments-table call broken: a throw, the way
   * an unavailable table behaves.
   */
  function storeWith(fail: {
    countAttachments?: boolean;
    insertAttachment?: (call: number) => boolean;
  }): (store: Store) => Store {
    return (real) => {
      let inserts = 0;
      return new Proxy(real, {
        get(target, prop) {
          if (prop === "countAttachments" && fail.countAttachments) {
            return () => {
              throw new Error("attachments table unavailable");
            };
          }
          if (prop === "insertAttachment" && fail.insertAttachment) {
            const decide = fail.insertAttachment;
            return (...args: unknown[]) => {
              inserts++;
              if (decide(inserts)) {
                throw new Error("attachments table unavailable");
              }
              return (
                target.insertAttachment as (...rest: unknown[]) => unknown
              )(...args);
            };
          }
          const value = Reflect.get(target, prop, target) as unknown;
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
    };
  }

  beforeEach(() => {
    frames = [];
    harness = createHarness();
  });

  afterEach(() => {
    disposeToolResultImageHarness(harness);
  });

  it("never carries an image payload the update repeats in rawOutput", () => {
    const bytes = png(256);
    const base64 = bytes.toString("base64");

    harness.toolCall("t1", "Screenshot");
    harness.emit({
      type: "tool_call_update",
      taskId: "t1",
      id: "t1",
      status: "completed",
      content: [
        { type: "content", content: { type: "text", text: "done" } },
        { type: "image", mimeType: "image/png", data: base64 },
      ],
      rawOutput: {
        progress: 100,
        result: {
          output: [
            { type: "content", content: { type: "text", text: "done" } },
            { type: "image", mimeType: "image/png", data: base64 },
          ],
          note: "kept as received",
        },
        attempts: [1, 2, 3],
      },
    });

    const frame = frames.join("");
    // Prove this is a real SSE write, not an empty capture.
    assert.match(frame, /(?:^|\n)data: \{/);
    assert.equal(
      frame.includes(base64),
      false,
      "the wire frame must not carry the image's base64",
    );

    const parsedFrames = frames.map(
      (chunk) =>
        JSON.parse(chunk.replace(/^data: /, "").trim()) as Record<
          string,
          unknown
        >,
    );
    const feedFrame = parsedFrames.find(
      (parsed) =>
        parsed.feed === "t1" &&
        (parsed.data as { type?: string } | undefined)?.type ===
          "tool_call_update",
    ) as
      | {
          data: { type: string; data: string };
        }
      | undefined;
    assert.ok(feedFrame);
    assert.equal(feedFrame.data.type, "tool_call_update");
    const updateFrame = {
      ...(JSON.parse(feedFrame.data.data) as {
        content: ToolContentItem[];
      }),
      type: feedFrame.data.type,
    };
    const rawOutputFrame = parsedFrames.find(
      (parsed) => parsed.type === "tool_call_raw_output",
    ) as { rawOutput?: Record<string, unknown> } | undefined;
    assert.ok(
      rawOutputFrame,
      "the rawOutput bypass frame must reach the client",
    );
    assert.equal(attachmentOf(updateFrame.content[1])?.kind, "image");
    assert.equal("data" in (updateFrame.content[1] as object), false);
    assert.equal(
      "rawOutput" in updateFrame,
      false,
      "persisted feed data must not contain rawOutput",
    );
    // `rawOutput` keeps its shape and every field, minus the payload.
    assert.deepEqual(rawOutputFrame.rawOutput, {
      progress: 100,
      result: {
        output: [
          { type: "content", content: { type: "text", text: "done" } },
          { type: "image", mimeType: "image/png", data: "" },
        ],
        note: "kept as received",
      },
      attempts: [1, 2, 3],
    });
  });

  it("clears an image payload nested inside an image block's metadata", () => {
    const bytes = png(256);
    const base64 = bytes.toString("base64");

    harness.toolCall("t1", "Screenshot");
    harness.emit({
      type: "tool_call_update",
      taskId: "t1",
      id: "t1",
      status: "completed",
      rawOutput: {
        type: "image",
        mimeType: "image/png",
        data: base64,
        // ACP image blocks may carry metadata, and that metadata can hold
        // another image block. `data` on the outer block is not the only
        // payload in this subtree.
        _meta: {
          content: [{ type: "image", mimeType: "image/png", data: base64 }],
          label: "kept",
        },
      },
    });

    const frame = frames.join("");
    assert.equal(frame.includes(base64), false);

    const rawOutputFrame = frames
      .map((chunk) => chunk.replace(/^data: /, "").trim())
      .map((chunk) => JSON.parse(chunk) as Record<string, unknown>)
      .find((parsed) => parsed.type === "tool_call_raw_output");
    assert.ok(
      rawOutputFrame,
      "the rawOutput bypass frame must reach the client",
    );
    const payload = rawOutputFrame as {
      rawOutput: {
        type: string;
        mimeType: string;
        data: string;
        _meta: { content: Array<Record<string, unknown>>; label: string };
      };
    };
    assert.deepEqual(payload.rawOutput, {
      type: "image",
      mimeType: "image/png",
      data: "",
      _meta: {
        content: [{ type: "image", mimeType: "image/png", data: "" }],
        label: "kept",
      },
    });
  });

  it("drops a wrapper's _meta instead of storing or leaking its image", () => {
    const base64 = png(256).toString("base64");

    harness.toolCall("t1", "Screenshot");
    harness.emit({
      type: "tool_call_update",
      taskId: "t1",
      id: "t1",
      status: "completed",
      content: [
        {
          type: "content",
          content: {
            type: "text",
            text: "kept",
            // Implementation-specific metadata: dropped, never read.
            _meta: {
              nested: { type: "image", mimeType: "image/png", data: base64 },
            },
          },
        },
      ] as unknown as ToolContentItem[],
    });

    assert.equal(harness.store.countAttachments("t1", "image"), 0);
    const content = harness.storedContent();
    assert.equal(textOf(content), "kept");
    const inner = (content[0] as { content?: Record<string, unknown> }).content;
    assert.equal(Object.hasOwn(inner!, "_meta"), false);

    const stored = JSON.stringify(harness.store.getEvents("t1"));
    assert.equal(stored.includes(base64), false, "SQLite must not hold it");

    const frame = frames.join("");
    assert.match(frame, /(?:^|\n)data: \{/);
    assert.equal(frame.includes(base64), false, "the frame must not carry it");
  });

  it("persists nothing from annotations, a block's other extension slot", () => {
    const base64 = png(128).toString("base64");

    harness.toolCall("t1", "Screenshot");
    harness.emit({
      type: "tool_call_update",
      taskId: "t1",
      id: "t1",
      status: "completed",
      content: [
        {
          type: "content",
          content: {
            type: "text",
            text: "kept",
            annotations: {
              audience: ["user"],
              _meta: {
                nested: { type: "image", mimeType: "image/png", data: base64 },
              },
            },
          },
        },
      ] as unknown as ToolContentItem[],
    });

    assert.equal(
      harness.store
        .getEvents("t1")
        .filter((row) => row.type === "tool_call_update").length,
      1,
    );
    const frame = frames.join("");
    assert.match(frame, /(?:^|\n)data: \{/);

    // The item is rebuilt from the fields the card reads, so the extension slot
    // never reaches storage or the wire.
    assert.deepEqual(harness.storedContent(), [
      { type: "content", content: { type: "text", text: "kept" } },
    ]);
    assert.equal(
      JSON.stringify(harness.store.getEvents("t1")).includes(base64),
      false,
      "SQLite must not hold the payload",
    );
    assert.equal(frame.includes(base64), false, "the frame must not carry it");
  });

  it("drops an item whose shape hides an image, so no payload survives", () => {
    const base64 = png(256).toString("base64");

    harness.toolCall("t1", "Screenshot");
    harness.emit({
      type: "tool_call_update",
      taskId: "t1",
      id: "t1",
      status: "completed",
      content: [
        {
          type: "content",
          // An array under `content` is not the protocol's single block, so no
          // reader renders it.
          content: [
            { type: "text", text: "kept" },
            { type: "image", mimeType: "image/png", data: base64 },
          ],
        },
      ] as unknown as ToolContentItem[],
    });

    // The event is still the record: it is stored and broadcast.
    assert.equal(
      harness.store
        .getEvents("t1")
        .filter((row) => row.type === "tool_call_update").length,
      1,
    );
    const frame = frames.join("");
    assert.match(frame, /(?:^|\n)data: \{/);

    // Nothing renders that item, so nothing persists it; `content` stays [].
    assert.equal(harness.store.countAttachments("t1", "image"), 0);
    assert.deepEqual(harness.storedContent(), []);
    assert.equal(
      JSON.stringify(harness.store.getEvents("t1")).includes(base64),
      false,
      "SQLite must not hold the payload",
    );
    assert.equal(frame.includes(base64), false, "the frame must not carry it");
  });

  it("degrades to a placeholder when the attachments table is unavailable", () => {
    // `countAttachments` is the first attachments-table touch: its failure must
    // not hand the content back, and degrading is a placeholder.
    disposeToolResultImageHarness(harness);
    harness = createHarness({
      decorateStore: storeWith({ countAttachments: true }),
    });
    const first = png(128).toString("base64");
    const second = png(192).toString("base64");

    harness.toolCall("t1", "Screenshots");
    harness.emit({
      type: "tool_call_update",
      taskId: "t1",
      id: "t1",
      status: "completed",
      content: [
        { type: "image", mimeType: "image/png", data: first },
        { type: "image", mimeType: "image/png", data: second },
      ],
    });

    // The event is the record: it is stored and broadcast, not lost.
    const rows = harness.store.getEvents("t1");
    assert.equal(
      rows.filter((row) => row.type === "tool_call_update").length,
      1,
    );
    const frame = frames.join("");
    assert.match(frame, /(?:^|\n)data: \{/);

    // The count only names new files, so both pictures are still stored.
    const content = harness.storedContent();
    assert.equal(attachmentOf(content[0])?.kind, "image");
    assert.equal(attachmentOf(content[1])?.kind, "image");

    // Neither the row nor the frame carries a payload.
    const stored = JSON.stringify(rows);
    for (const payload of [first, second]) {
      assert.equal(stored.includes(payload), false, "SQLite must stay clean");
      assert.equal(frame.includes(payload), false, "the frame must stay clean");
    }
  });

  it("stores the siblings and degrades only the block whose write failed", () => {
    disposeToolResultImageHarness(harness);
    harness = createHarness({
      decorateStore: storeWith({ insertAttachment: (call) => call === 2 }),
    });
    const first = png(128).toString("base64");
    const second = png(192).toString("base64");

    harness.toolCall("t1", "Screenshots");
    harness.emit({
      type: "tool_call_update",
      taskId: "t1",
      id: "t1",
      status: "completed",
      content: [
        { type: "image", mimeType: "image/png", data: first },
        { type: "image", mimeType: "image/png", data: second },
      ],
    });

    const content = harness.storedContent();
    // The first picture is a descriptor, the failed one a visible placeholder.
    assert.equal(attachmentOf(content[0])?.kind, "image");
    assert.equal(textOf(content), "[image omitted: could not be stored]");

    const stored = JSON.stringify(harness.store.getEvents("t1"));
    const frame = frames.join("");
    assert.match(frame, /(?:^|\n)data: \{/);
    for (const payload of [first, second]) {
      assert.equal(stored.includes(payload), false, "SQLite must stay clean");
      assert.equal(frame.includes(payload), false, "the frame must stay clean");
    }
  });
});

describe("rawOutput cloning", () => {
  it("keeps a __proto__ field as an own property", () => {
    // `JSON.parse` creates own data properties, `__proto__` included. A clone
    // through a plain `{}` would run the prototype setter and drop the field.
    const value = JSON.parse(
      '{"__proto__":{"note":"kept"},"text":"kept","data":"not an image"}',
    ) as Record<string, unknown>;
    const stripped = stripRawOutputImageData(value) as Record<string, unknown>;

    assert.equal(Object.hasOwn(stripped, "__proto__"), true);
    assert.equal(JSON.stringify(stripped), JSON.stringify(value));
    assert.match(JSON.stringify(stripped), /"__proto__":\{"note":"kept"\}/);
    assert.match(JSON.stringify(stripped), /"data":"not an image"/);
  });
});
