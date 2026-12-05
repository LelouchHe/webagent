const encoder = new TextEncoder();

export interface FakeSseStream {
  readonly url: string;
  readonly headers: Headers;
  readonly signal: AbortSignal | undefined;
  readonly response: Response;
  closed: boolean;
  emitMessage(data: unknown): void;
  emitHeartbeat(): void;
  emitRaw(frame: string): void;
  eof(): void;
  error(err?: Error): void;
}

export function createFakeSseStream(
  url: string,
  init?: RequestInit,
): FakeSseStream {
  let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null;
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      ctrl = controller;
    },
    cancel() {
      closed = true;
      ctrl = null;
    },
  });
  const signal = init?.signal ?? undefined;
  signal?.addEventListener(
    "abort",
    () => {
      closed = true;
    },
    { once: true },
  );
  const response = new Response(stream, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
  return {
    url,
    headers: new Headers(init?.headers),
    signal,
    response,
    get closed() {
      return closed;
    },
    set closed(v: boolean) {
      closed = v;
    },
    emitRaw(frame: string) {
      if (closed || !ctrl) return;
      ctrl.enqueue(encoder.encode(frame));
    },
    emitMessage(data: unknown) {
      if (closed || !ctrl) return;
      const text = typeof data === "string" ? data : JSON.stringify(data);
      ctrl.enqueue(encoder.encode(`data: ${text}\n\n`));
    },
    emitHeartbeat() {
      if (closed || !ctrl) return;
      ctrl.enqueue(encoder.encode("event: heartbeat\ndata: {}\n\n"));
    },
    eof() {
      if (closed || !ctrl) return;
      closed = true;
      const c = ctrl;
      ctrl = null;
      c.close();
    },
    error(err?: Error) {
      if (closed || !ctrl) return;
      closed = true;
      const c = ctrl;
      ctrl = null;
      c.error(err ?? new Error("fake SSE stream error"));
    },
  };
}
