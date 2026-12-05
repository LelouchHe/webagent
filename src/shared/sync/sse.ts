export interface SseFrame {
  event: string | undefined;
  id: string | undefined;
  data: string | undefined;
  raw: string;
}

const FRAME_BOUNDARY = /\r?\n\r?\n/;

export async function* readSseFrames(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<SseFrame> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  const cancel = (): Promise<void> => reader.cancel().catch(() => undefined);
  const onAbort = (): void => {
    void cancel();
  };
  signal.addEventListener("abort", onAbort, { once: true });
  let buffer = "";
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      // The signal may have aborted during the read.
      // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition
      if (done || signal.aborted) return;
      buffer += decoder.decode(value, { stream: true });
      for (
        let boundary = FRAME_BOUNDARY.exec(buffer);
        boundary;
        boundary = FRAME_BOUNDARY.exec(buffer)
      ) {
        const end = boundary.index + boundary[0].length;
        const raw = buffer.slice(0, end);
        const lines = buffer.slice(0, boundary.index).split(/\r?\n/);
        buffer = buffer.slice(end);
        let event: string | undefined;
        let id: string | undefined;
        const data: string[] = [];
        for (const line of lines) {
          if (line.startsWith("event:")) event = line.slice(6).trim();
          else if (line.startsWith("id:")) id = line.slice(3).replace(/^ /, "");
          else if (line.startsWith("data:"))
            data.push(line.slice(5).replace(/^ /, ""));
        }
        yield {
          event,
          id,
          data: data.length ? data.join("\n") : undefined,
          raw,
        };
        // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- the consumer can abort between frames
        if (signal.aborted) return;
      }
    }
  } finally {
    signal.removeEventListener("abort", onAbort);
    await cancel();
    reader.releaseLock();
  }
}
