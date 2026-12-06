import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import { setupDOM, teardownDOM, resetState } from "./frontend-setup.ts";
import { createFakeSseStream, type FakeSseStream } from "./fake-sse-stream.ts";
import { setLogLevel, setLogRenderer } from "../public/js/log.ts";

let state: any;
let dom: any;
let connection: any;
let resetTaskUI: (options?: { preserveNavigationTarget?: boolean }) => void;
let timeoutCalls: number[];
let timeoutFns: (() => void)[];
let timeoutDueAt: number[];
let clearedTimeouts: Set<number>;
let firedTimeouts: Set<number>;
let fakeTimerNow: number;
let nextTimeoutId: number;
let originalSetTimeout: typeof globalThis.setTimeout;
let originalClearTimeout: typeof globalThis.clearTimeout;

class MockEventSource {
  static instances: MockEventSource[] = [];
  readonly stream: FakeSseStream;
  readonly response: Response;

  constructor(url: string, init?: RequestInit) {
    this.stream = createFakeSseStream(url, init);
    this.response = this.stream.response;
    MockEventSource.instances.push(this);
  }

  close(): void {
    this.stream.eof();
  }
}

type MockResponse = {
  ok: boolean;
  status: number;
  json: () => Promise<unknown>;
  text: () => Promise<string>;
};

function mockResponse(data: unknown): MockResponse {
  const body = JSON.stringify(data);
  return {
    ok: true,
    status: 200,
    json: async () => data,
    text: async () => body,
  };
}

function taskResponse() {
  return {
    id: "live-task",
    rootTaskId: "6f1c2e9a-0d4b-4c8e-9a51-3b7f2d8e4c10",
    cwd: "/tmp",
    title: null,
    configOptions: [],
    busyKind: null,
  };
}

function setFetch(): void {
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    if (url === "/api/v1/events/stream?source=tasks") {
      return new MockEventSource(url, init).response;
    }
    if (url === "/api/v1/agents") {
      return mockResponse({
        rootTaskId: "6f1c2e9a-0d4b-4c8e-9a51-3b7f2d8e4c10",
        agents: [],
        configOptions: [],
      });
    }
    if (url.split("?")[0].endsWith("/snapshot")) {
      return mockResponse({
        version: 1,
        seq: 0,
        task: { id: "live-task", lastEventSeq: 0 },
        runtime: { busy: null },
      });
    }
    if (url.split("?")[0] === "/api/v1/tasks/live-task") {
      return mockResponse(taskResponse());
    }
    return mockResponse([]);
  }) as unknown as typeof fetch;
}

function advanceTimersBy(ms: number): void {
  const end = fakeTimerNow + ms;
  for (;;) {
    let nextIndex = -1;
    let nextDue = Infinity;
    for (let i = 0; i < timeoutFns.length; i++) {
      const id = i + 1;
      if (
        clearedTimeouts.has(id) ||
        firedTimeouts.has(id) ||
        timeoutDueAt[i] > end ||
        timeoutDueAt[i] >= nextDue
      ) {
        continue;
      }
      nextIndex = i;
      nextDue = timeoutDueAt[i];
    }
    if (nextIndex < 0) break;
    firedTimeouts.add(nextIndex + 1);
    fakeTimerNow = nextDue;
    timeoutFns[nextIndex]();
  }
  fakeTimerNow = end;
}

async function flush(n = 100): Promise<void> {
  for (let i = 0; i < n; i++) await Promise.resolve();
}

before(async () => {
  originalSetTimeout = globalThis.setTimeout;
  originalClearTimeout = globalThis.clearTimeout;
  setupDOM();
  const stateMod = await import("../public/js/state.ts");
  state = stateMod.state;
  dom = stateMod.dom;
  resetTaskUI = stateMod.resetTaskUI;
  connection = await import("../public/js/connection.ts");
  const render = await import("../public/js/render.ts");
  setLogRenderer(render.addSystem);
});

after(() => {
  globalThis.setTimeout = originalSetTimeout;
  globalThis.clearTimeout = originalClearTimeout;
  teardownDOM();
});

beforeEach(() => {
  resetState(state, dom);
  setLogLevel("off");
  timeoutCalls = [];
  timeoutFns = [];
  timeoutDueAt = [];
  clearedTimeouts = new Set();
  firedTimeouts = new Set();
  fakeTimerNow = 0;
  nextTimeoutId = 1;
  MockEventSource.instances.length = 0;
  history.replaceState(null, "", "/");
  globalThis.setTimeout = ((fn: () => void, ms?: number) => {
    const id = nextTimeoutId++;
    timeoutFns.push(fn);
    timeoutCalls.push(ms ?? 0);
    timeoutDueAt.push(fakeTimerNow + (ms ?? 0));
    return id as unknown as NodeJS.Timeout;
  }) as typeof setTimeout;
  globalThis.clearTimeout = ((handle: NodeJS.Timeout | number) => {
    clearedTimeouts.add(Number(handle));
  }) as typeof clearTimeout;
});

describe("sync worker liveness on resume", () => {
  const LIVENESS_TIMEOUT_MS = 2_000;
  let originalSharedWorker: PropertyDescriptor | undefined;
  let originalReload: PropertyDescriptor | undefined;
  let reloadCount: number;

  class FakeWorkerPort {
    onmessage: ((event: MessageEvent) => void) | null = null;
    readonly messages: any[] = [];
    autoAck = false;

    postMessage(message: any): void {
      this.messages.push(message);
      if (message.type === "check_liveness" && this.autoAck) {
        this.emit({
          type: "liveness_ack",
          probeId: message.probeId,
        });
      }
    }

    start(): void {}
    close(): void {}

    emit(data: unknown): void {
      this.onmessage?.({ data } as MessageEvent);
    }
  }

  class FakeSharedWorker {
    static instances: FakeSharedWorker[] = [];
    readonly port = new FakeWorkerPort();

    constructor(_url: string | URL, _options?: WorkerOptions) {
      FakeSharedWorker.instances.push(this);
    }

    onerror: ((event: ErrorEvent) => void) | null = null;
  }

  beforeEach(() => {
    originalSharedWorker = Object.getOwnPropertyDescriptor(
      globalThis,
      "SharedWorker",
    );
    originalReload = Object.getOwnPropertyDescriptor(
      globalThis.location,
      "reload",
    );
    reloadCount = 0;
    FakeSharedWorker.instances = [];
    Object.defineProperty(globalThis.location, "reload", {
      configurable: true,
      value: () => {
        reloadCount += 1;
      },
    });
    Object.defineProperty(globalThis, "SharedWorker", {
      configurable: true,
      writable: true,
      value: FakeSharedWorker,
    });
    const meta = document.createElement("meta");
    meta.name = "webagent-sync-worker";
    meta.content = "/js/sync-worker.test.js";
    document.head.appendChild(meta);
  });

  afterEach(() => {
    if (originalReload) {
      Object.defineProperty(globalThis.location, "reload", originalReload);
    } else {
      Reflect.deleteProperty(globalThis.location, "reload");
    }
    if (originalSharedWorker) {
      Object.defineProperty(globalThis, "SharedWorker", originalSharedWorker);
    } else {
      Reflect.deleteProperty(globalThis, "SharedWorker");
    }
    document.querySelector('meta[name="webagent-sync-worker"]')?.remove();
  });

  async function connectThroughFakeWorker(): Promise<FakeWorkerPort> {
    history.replaceState(null, "", "/#live-task");
    state.taskId = "live-task";
    setFetch();
    connection.connect();
    const worker = FakeSharedWorker.instances.at(-1);
    assert.ok(worker, "expected SharedWorker construction");
    worker.port.emit({ type: "ready" });
    await flush();
    assert.ok(
      worker.port.messages.some((message) => message.type === "hello"),
      "ready must advance to the worker handshake",
    );
    return worker.port;
  }

  function resumePage(): void {
    Object.defineProperty(document, "hidden", {
      configurable: true,
      value: true,
    });
    document.dispatchEvent(
      new (globalThis.window as any).Event("visibilitychange"),
    );
    Object.defineProperty(document, "hidden", {
      configurable: true,
      value: false,
    });
    document.dispatchEvent(
      new (globalThis.window as any).Event("visibilitychange"),
    );
  }

  function livenessMessages(port: FakeWorkerPort): any[] {
    return port.messages.filter((message) => message.type === "check_liveness");
  }

  it("reloads after a ready worker silently drops the resume probe", async () => {
    const port = await connectThroughFakeWorker();
    resumePage();

    assert.equal(livenessMessages(port).length, 1);
    advanceTimersBy(LIVENESS_TIMEOUT_MS);

    assert.equal(reloadCount, 1);
  });

  it("does not reload when the current numbered probe is acknowledged", async () => {
    const port = await connectThroughFakeWorker();
    port.autoAck = true;
    resumePage();

    advanceTimersBy(LIVENESS_TIMEOUT_MS);

    assert.equal(reloadCount, 0);
    assert.equal(livenessMessages(port).length, 1);
  });

  it("keeps the probe valid across an SSE disconnect", async () => {
    const port = await connectThroughFakeWorker();
    resumePage();
    const probe = livenessMessages(port).at(-1);
    assert.ok(probe);

    port.emit({ type: "disconnected", authGen: 1 });
    port.emit({ type: "liveness_ack", probeId: probe.probeId });
    advanceTimersBy(LIVENESS_TIMEOUT_MS);

    assert.equal(reloadCount, 0);
  });

  it("ignores suspended messages and an older probe reply", async () => {
    const port = await connectThroughFakeWorker();
    resumePage();
    const oldProbe = livenessMessages(port).at(-1);
    assert.ok(oldProbe);

    Object.defineProperty(document, "hidden", {
      configurable: true,
      value: true,
    });
    document.dispatchEvent(
      new (globalThis.window as any).Event("visibilitychange"),
    );
    Object.defineProperty(document, "hidden", {
      configurable: true,
      value: false,
    });
    document.dispatchEvent(
      new (globalThis.window as any).Event("visibilitychange"),
    );
    const currentProbe = livenessMessages(port).at(-1);
    assert.ok(currentProbe);
    assert.notEqual(currentProbe.probeId, oldProbe.probeId);

    port.emit({
      type: "connection_status",
      status: "connecting",
      authGen: 1,
    });
    port.emit({ type: "liveness_ack", probeId: oldProbe.probeId });
    advanceTimersBy(LIVENESS_TIMEOUT_MS);

    assert.equal(reloadCount, 1);
  });

  for (const [label, install] of [
    [
      "composer text",
      () => {
        dom.input.value = "unsent draft";
      },
    ],
    [
      "pending attachments",
      () => {
        state.pendingAttachments.push({
          kind: "file",
          file: new File(["x"], "draft.txt", { type: "text/plain" }),
          mimeType: "text/plain",
          name: "draft.txt",
        });
      },
    ],
    [
      "a submitted send awaiting completion",
      () => {
        state.sentMessageOpId = "pending-send";
      },
    ],
  ] as const) {
    it(`shows one notice instead of reloading with ${label}`, async () => {
      await connectThroughFakeWorker();
      install();
      resumePage();
      advanceTimersBy(LIVENESS_TIMEOUT_MS);

      assert.equal(reloadCount, 0);
      const notices = [...dom.messages.querySelectorAll(".system-msg")].filter(
        (element) =>
          element.textContent?.includes("sync worker connection is lost"),
      );
      assert.equal(notices.length, 1);
      assert.match(notices[0].textContent ?? "", /refresh/i);
    });
  }

  it("does not reload when a task switch makes pending state unknowable", async () => {
    await connectThroughFakeWorker();
    state.taskSwitchGen = 1;
    resumePage();
    advanceTimersBy(LIVENESS_TIMEOUT_MS);

    assert.equal(reloadCount, 0);
    assert.match(
      dom.messages.textContent ?? "",
      /sync worker connection is lost.*refresh/i,
    );
    resetTaskUI();
    await flush();
    assert.equal(
      (dom.messages.textContent ?? "").match(/sync worker connection is lost/g)
        ?.length,
      1,
    );
  });

  it("does not duplicate the notice when warning logs render inline", async () => {
    setLogLevel("warn");
    await connectThroughFakeWorker();
    dom.input.value = "unsent draft";
    resumePage();
    advanceTimersBy(LIVENESS_TIMEOUT_MS);
    resumePage();
    advanceTimersBy(LIVENESS_TIMEOUT_MS);

    const notices = [...dom.messages.querySelectorAll(".system-msg")].filter(
      (element) =>
        /sync worker connection (?:is )?lost/i.test(element.textContent ?? ""),
    );
    assert.equal(notices.length, 1);
  });

  it("cancels the deadline when the page becomes hidden", async () => {
    await connectThroughFakeWorker();
    resumePage();
    const probeIndex = timeoutCalls.lastIndexOf(LIVENESS_TIMEOUT_MS);
    assert.ok(probeIndex >= 0);

    Object.defineProperty(document, "hidden", {
      configurable: true,
      value: true,
    });
    document.dispatchEvent(
      new (globalThis.window as any).Event("visibilitychange"),
    );
    advanceTimersBy(LIVENESS_TIMEOUT_MS);

    assert.ok(clearedTimeouts.has(probeIndex + 1));
    assert.equal(reloadCount, 0);
    assert.equal(
      dom.messages.textContent?.includes("sync worker connection is lost"),
      false,
    );
  });

  it("does not reload with the in-tab fallback", async () => {
    Reflect.deleteProperty(globalThis, "SharedWorker");
    setFetch();

    connection.connect();
    await flush();
    resumePage();
    advanceTimersBy(LIVENESS_TIMEOUT_MS);

    assert.equal(reloadCount, 0);
  });

  it("logs the transport after server config enables info logging", async () => {
    const port = await connectThroughFakeWorker();
    port.emit({
      type: "connected",
      clientId: "client-transport",
      pendingCount: 0,
      authGen: 1,
      reconnected: false,
      debugLevel: "info",
    });
    await flush();

    assert.match(
      dom.messages.textContent ?? "",
      /sync transport selected.*SharedWorker/,
    );
  });
});
