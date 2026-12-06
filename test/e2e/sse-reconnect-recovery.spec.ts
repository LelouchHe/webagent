import { test, expect } from "playwright/test";
import {
  createNewTask,
  currentTaskId,
  expectConnectionStatus,
  gotoConnected,
  sendPrompt,
} from "./helpers.ts";

test("SSE reconnect keeps the same task without duplicating history", async ({
  page,
}) => {
  await page.addInitScript(() => {
    delete (window as any).SharedWorker;
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await nativeFetch(input, init);
      const url = String(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
      );
      if (
        !url.includes("/api/v1/events/stream?source=tasks") ||
        !response.body
      ) {
        return response;
      }
      const reader = response.body.getReader();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          (window as any).__interruptTaskStream = () => {
            void reader.cancel();
            controller.close();
          };
          const pump = async () => {
            for (;;) {
              const chunk = await reader.read();
              if (chunk.done) {
                controller.close();
                return;
              }
              controller.enqueue(chunk.value);
            }
          };
          void pump().catch(() => controller.close());
        },
        cancel() {
          return reader.cancel();
        },
      });
      return new Response(body, response);
    };
  });

  await gotoConnected(page);
  await createNewTask(page);

  await sendPrompt(page, "survive a reconnect");
  await expect(page.locator(".msg.assistant").last()).toContainText(
    "Echo: survive a reconnect",
  );

  const taskId = await currentTaskId(page);

  // End the current fetch response as an unexpected EOF.
  await page.evaluate(() => {
    (window as any).__interruptTaskStream();
  });

  await expectConnectionStatus(page, "disconnected");
  await expectConnectionStatus(page, "connected", { timeout: 15_000 });
  await expect.poll(() => currentTaskId(page)).toBe(taskId);
  await expect(page.locator(".msg.user")).toHaveCount(1);
  await expect(page.locator(".msg.user").last()).toHaveText(
    "survive a reconnect",
  );
  await expect(page.locator(".msg.assistant").last()).toContainText(
    "Echo: survive a reconnect",
  );
});

test("SSE reconnect recovers a reply completed while the stream was down", async ({
  page,
}) => {
  await page.addInitScript(() => {
    delete (window as any).SharedWorker;
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await nativeFetch(input, init);
      const url = String(
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url,
      );
      if (
        !url.includes("/api/v1/events/stream?source=tasks") ||
        !response.body
      ) {
        return response;
      }
      const reader = response.body.getReader();
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          (window as any).__interruptTaskStream = () => {
            void reader.cancel();
            controller.close();
          };
          const pump = async () => {
            for (;;) {
              const chunk = await reader.read();
              if (chunk.done) {
                controller.close();
                return;
              }
              controller.enqueue(chunk.value);
            }
          };
          void pump().catch(() => controller.close());
        },
        cancel() {
          return reader.cancel();
        },
      });
      return new Response(body, response);
    };
  });

  await gotoConnected(page);
  await createNewTask(page);

  await sendPrompt(page, "completed during reconnect");
  await page.evaluate(() => {
    (window as any).__interruptTaskStream();
  });
  await expectConnectionStatus(page, "disconnected");

  await expectConnectionStatus(page, "connected", { timeout: 15_000 });
  await expect(page.locator(".msg.assistant").last()).toContainText(
    "Echo: completed during reconnect",
    { timeout: 15_000 },
  );
});
