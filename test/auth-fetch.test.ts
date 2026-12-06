import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { setupDOM, teardownDOM } from "./frontend-setup.ts";
import { browserHttp } from "../public/js/auth-fetch.ts";
import { TOKEN_STORAGE_KEY } from "../public/js/login-core.ts";

interface FetchCall {
  url: string;
  headers: Headers;
}

function recordedFetch(response: Response): {
  fetch: typeof fetch;
  calls: FetchCall[];
} {
  const calls: FetchCall[] = [];
  const fn = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const headers = new Headers(init?.headers);
    calls.push({ url, headers });
    return response;
  }) as typeof fetch;
  return { fetch: fn, calls };
}

function get(url: string, headers?: HeadersInit) {
  return { url, method: "GET", headers };
}

describe("browserHttp", () => {
  beforeEach(() => {
    setupDOM();
    localStorage.setItem(TOKEN_STORAGE_KEY, "wat_test");
  });

  afterEach(() => {
    teardownDOM();
  });

  it("attaches Bearer to same-origin /api/* requests", async () => {
    const { fetch, calls } = recordedFetch(new Response("{}", { status: 200 }));
    await browserHttp(get("/api/v1/tasks"), { fetch });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers.get("Authorization"), "Bearer wat_test");
  });

  it("attaches Bearer to absolute same-origin /api/* URLs", async () => {
    const { fetch, calls } = recordedFetch(new Response("{}", { status: 200 }));
    await browserHttp(get(new URL("/api/v1/tasks", location.origin).href), {
      fetch,
    });
    assert.equal(calls[0].headers.get("Authorization"), "Bearer wat_test");
  });

  it("attaches Bearer to /api/beta/* requests", async () => {
    const { fetch, calls } = recordedFetch(new Response("{}", { status: 200 }));
    await browserHttp(
      { url: "/api/beta/push/subscribe", method: "POST" },
      { fetch },
    );
    assert.equal(calls[0].headers.get("Authorization"), "Bearer wat_test");
  });

  it("does NOT attach Bearer to non-/api requests", async () => {
    const { fetch, calls } = recordedFetch(new Response("{}", { status: 200 }));
    await browserHttp(get("/icons/foo.png"), { fetch });
    await browserHttp(get("/manifest.json"), { fetch });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].headers.get("Authorization"), null);
    assert.equal(calls[1].headers.get("Authorization"), null);
  });

  it("does NOT attach Bearer to cross-origin requests", async () => {
    const { fetch, calls } = recordedFetch(new Response("{}", { status: 200 }));
    await browserHttp(get("https://evil.example.com/api/v1/steal"), { fetch });
    assert.equal(calls[0].headers.get("Authorization"), null);
  });

  it("preserves existing Authorization header (no override)", async () => {
    const { fetch, calls } = recordedFetch(new Response("{}", { status: 200 }));
    await browserHttp(
      get("/api/v1/tasks", { Authorization: "Bearer custom-override" }),
      { fetch },
    );
    assert.equal(
      calls[0].headers.get("Authorization"),
      "Bearer custom-override",
    );
  });

  it("does nothing when token is missing (e.g. logged out)", async () => {
    localStorage.removeItem(TOKEN_STORAGE_KEY);
    const { fetch, calls } = recordedFetch(new Response("{}", { status: 200 }));
    await browserHttp(get("/api/v1/tasks"), { fetch });
    assert.equal(calls[0].headers.get("Authorization"), null);
  });

  it("on 401 from /api/*, clears token and redirects to /login", async () => {
    const { fetch } = recordedFetch(new Response("{}", { status: 401 }));
    let redirectedTo: string | null = null;
    await browserHttp(get("/api/v1/tasks"), {
      fetch,
      onUnauthorized: (url: string) => {
        redirectedTo = url;
      },
    });
    assert.equal(localStorage.getItem(TOKEN_STORAGE_KEY), null);
    assert.equal(redirectedTo, "/login");
  });

  it("does NOT clear token when a signed file URL expires", async () => {
    const { fetch } = recordedFetch(new Response("{}", { status: 401 }));
    let redirected = false;
    await browserHttp(
      get("/api/v1/files/content?path=%2Ftmp%2Fa.md&exp=1&sig=expired"),
      {
        fetch,
        onUnauthorized: () => {
          redirected = true;
        },
      },
    );
    assert.equal(localStorage.getItem(TOKEN_STORAGE_KEY), "wat_test");
    assert.equal(redirected, false);
  });

  it("does NOT clear token on 401 from non-/api", async () => {
    const { fetch } = recordedFetch(new Response("{}", { status: 401 }));
    let redirected = false;
    await browserHttp(get("https://other.com/something"), {
      fetch,
      onUnauthorized: () => {
        redirected = true;
      },
    });
    assert.equal(localStorage.getItem(TOKEN_STORAGE_KEY), "wat_test");
    assert.equal(redirected, false);
  });

  it("does NOT clear a newer token on a stale 401", async () => {
    const { fetch } = recordedFetch(new Response("{}", { status: 401 }));
    let redirected = false;
    await browserHttp(
      get("/api/v1/tasks", { Authorization: "Bearer old-token" }),
      {
        fetch,
        onUnauthorized: () => {
          redirected = true;
        },
      },
    );
    assert.equal(localStorage.getItem(TOKEN_STORAGE_KEY), "wat_test");
    assert.equal(redirected, false);
  });

  it("does NOT clear or redirect on 200 response", async () => {
    const { fetch } = recordedFetch(new Response("{}", { status: 200 }));
    let redirected = false;
    await browserHttp(get("/api/v1/tasks"), {
      fetch,
      onUnauthorized: () => {
        redirected = true;
      },
    });
    assert.equal(localStorage.getItem(TOKEN_STORAGE_KEY), "wat_test");
    assert.equal(redirected, false);
  });

  it("returns the response unchanged on success", async () => {
    const original = new Response(JSON.stringify({ x: 1 }), { status: 200 });
    const { fetch } = recordedFetch(original);
    const res = await browserHttp(get("/api/v1/tasks"), { fetch });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body, { x: 1 });
  });

  it("passes method, body, and keepalive through", async () => {
    const calls: RequestInit[] = [];
    const fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(init ?? {});
      return new Response("{}", { status: 200 });
    }) as typeof globalThis.fetch;
    const fd = new FormData();
    fd.append("file", new Blob(["x"]), "a.txt");
    await browserHttp(
      { url: "/api/v1/tasks/t/attachments", method: "POST", body: fd },
      { fetch },
    );
    await browserHttp(
      {
        url: "/api/v1/clients/c/visibility",
        method: "POST",
        body: "{}",
        keepalive: true,
      },
      { fetch },
    );
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].body, fd);
    assert.equal(calls[0].redirect, "error");
    assert.equal(calls[1].body, "{}");
    assert.equal(calls[1].keepalive, true);
  });
});

describe("postFallbackClearVisibilityBeacon", () => {
  const realFetch = globalThis.fetch;

  beforeEach(() => {
    setupDOM();
    localStorage.setItem(TOKEN_STORAGE_KEY, "wat_test");
  });

  afterEach(() => {
    globalThis.fetch = realFetch;
    teardownDOM();
  });

  it("clears the current token when the keepalive clear returns 401", async () => {
    const { postFallbackClearVisibilityBeacon } =
      await import("../public/js/sync-hub-client.ts");
    let seen: RequestInit | undefined;
    let settle!: () => void;
    const done = new Promise<void>((resolve) => {
      settle = resolve;
    });
    globalThis.fetch = (async (
      _input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      seen = init;
      queueMicrotask(settle);
      return new Response("{}", { status: 401 });
    });
    const replaced: string[] = [];
    location.replace = (url: string | URL) => {
      replaced.push(String(url));
    };
    const hub = {
      getClientId: () => "cl-1",
      nextVisibilityRev: () => 1,
    } as unknown as Parameters<typeof postFallbackClearVisibilityBeacon>[0];
    postFallbackClearVisibilityBeacon(hub);
    await done;
    await new Promise((resolve) => setTimeout(resolve, 0));
    assert.equal(seen?.keepalive, true);
    assert.equal(localStorage.getItem(TOKEN_STORAGE_KEY), null);
    assert.deepEqual(replaced, ["/login"]);
  });
});
