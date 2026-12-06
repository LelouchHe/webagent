import { test, expect, type Page } from "playwright/test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { currentTaskId, expectConnectionStatus } from "./helpers.ts";
import { pickFreePort, readRunToken, specDataRoot } from "./run-context.ts";
import {
  seedSpecAuth,
  startSpecServer,
  stopSpecServer,
  type SpecServer,
} from "./spawn-server.ts";

const E2E_TOKEN = readRunToken();
const MOCK_AGENT_CMD = "node --experimental-strip-types test/e2e/mock-agent.ts";

async function writeCustomConfig(
  configPath: string,
  opts: {
    dataDir: string;
    defaultCwd: string;
    defaultAgent: string;
    agents: readonly string[];
    hosts?: Record<string, string>;
  },
): Promise<void> {
  const lines = [
    `port = ${pickFreePort()}`,
    `data_dir = ${JSON.stringify(opts.dataDir)}`,
    `default_cwd = ${JSON.stringify(opts.defaultCwd)}`,
    `public_dir = "dist-dev"`,
    `default_agent = ${JSON.stringify(opts.defaultAgent)}`,
    "",
  ];
  for (const id of opts.agents) {
    lines.push(`[agents.${id}]`, `cmd = ${JSON.stringify(MOCK_AGENT_CMD)}`, "");
  }
  lines.push(
    "[limits]",
    "bash_output = 1048576",
    "image_upload = 10485760",
    "",
  );
  if (opts.hosts) {
    for (const [alias, url] of Object.entries(opts.hosts)) {
      lines.push(
        `[hosts.${alias}]`,
        `url = ${JSON.stringify(url)}`,
        `token = ${JSON.stringify(E2E_TOKEN)}`,
        "",
      );
    }
  }
  await writeFile(configPath, lines.join("\n"));
}

async function gotoOriginConnected(page: Page, url: string): Promise<void> {
  await page.goto(url);
  await expectConnectionStatus(page, "connected", { timeout: 15_000 });
  await expect(page.locator("#input")).toBeEnabled();
}

async function submitCommand(page: Page, text: string): Promise<void> {
  const input = page.locator("#input");
  await input.fill(text);
  await input.press("Enter");
}

test("contract-15: cross-host /new, +, /clear, completion, validation, status bar, and two-stage neighbor addressing", async ({
  page,
}) => {
  const root = specDataRoot("remote-create-ui");
  const hubDir = join(root, "hub");
  const peerDir = join(root, "peer");
  const leafDir = join(root, "leaf");
  const hubCwd = join(root, "hub-cwd");
  const peerCwd = join(root, "peer-cwd");
  const peerAltCwd = join(root, "peer-only-dir");
  const peerSubDir = join(peerCwd, "peer-sub");
  const leafCwd = join(root, "leaf-cwd");
  const leafSubDir = join(leafCwd, "leaf-sub");
  const sameFileName = "same owner # file.txt";

  let hub: SpecServer | null = null;
  let peer: SpecServer | null = null;
  let leaf: SpecServer | null = null;

  try {
    await Promise.all([
      mkdir(hubDir, { recursive: true }),
      mkdir(peerDir, { recursive: true }),
      mkdir(leafDir, { recursive: true }),
      mkdir(hubCwd, { recursive: true }),
      mkdir(peerSubDir, { recursive: true }),
      mkdir(peerAltCwd, { recursive: true }),
      mkdir(leafSubDir, { recursive: true }),
    ]);
    await Promise.all([
      writeFile(join(hubCwd, sameFileName), "hub file bytes"),
      writeFile(join(peerCwd, sameFileName), "peer owner file bytes"),
    ]);

    // 1. Start leaf (peer2): only has `leaf-agent`
    seedSpecAuth(leafDir, E2E_TOKEN);
    const leafConfig = join(root, "leaf.toml");
    await writeCustomConfig(leafConfig, {
      dataDir: leafDir,
      defaultCwd: leafCwd,
      defaultAgent: "leaf-agent",
      agents: ["leaf-agent"],
    });
    leaf = await startSpecServer(leafConfig);

    // 2. Start peer (R1): has `pi` (default) and `peer-alt`, plus neighbor `leaf` -> peer2
    seedSpecAuth(peerDir, E2E_TOKEN);
    const peerConfig = join(root, "peer.toml");
    await writeCustomConfig(peerConfig, {
      dataDir: peerDir,
      defaultCwd: peerCwd,
      defaultAgent: "pi",
      agents: ["pi", "peer-alt"],
      hosts: { leaf: leaf.origin },
    });
    peer = await startSpecServer(peerConfig);

    // 3. Start hub: has `copilot` (default) and `pi`, plus neighbor `peer` -> peer
    seedSpecAuth(hubDir, E2E_TOKEN);
    const hubConfig = join(root, "hub.toml");
    await writeCustomConfig(hubConfig, {
      dataDir: hubDir,
      defaultCwd: hubCwd,
      defaultAgent: "copilot",
      agents: ["copilot", "pi"],
      hosts: { peer: peer.origin },
    });
    hub = await startSpecServer(hubConfig);

    await page.context().addInitScript(
      ({ key, value }) => {
        try {
          localStorage.setItem(key, value);
        } catch {}
      },
      { key: "wa_token", value: E2E_TOKEN },
    );

    // Record `/api/v1/files/{list,info}` requests so we assert which host
    // served each read and each preflight.
    const fileListUrls: string[] = [];
    const fileInfoUrls: string[] = [];
    const fileContentUrls: string[] = [];
    page.on("request", (req) => {
      if (req.url().includes("/api/v1/files/list")) {
        fileListUrls.push(req.url());
      }
      if (req.url().includes("/api/v1/files/info")) {
        fileInfoUrls.push(req.url());
      }
      if (req.url().includes("/api/v1/files/content")) {
        fileContentUrls.push(req.url());
      }
    });

    await gotoOriginConnected(page, hub.origin);
    const hubRootId = await currentTaskId(page);
    expect(hubRootId).toBeTruthy();

    // A. `copilot@peer` warns immediately in menu that peer has no `copilot`
    await page.locator("#input").fill("/new copilot@");
    await expect(page.locator("#slash-menu")).toContainText("peer", {
      timeout: 10_000,
    });
    await expect(page.locator("#slash-menu")).toContainText("no copilot", {
      timeout: 10_000,
    });

    // Submitting `copilot@peer:` is blocked before create
    await submitCommand(page, "/new copilot@peer:");
    await expect(page.locator("#messages")).toContainText(
      'host "peer" has no agent "copilot"',
    );
    expect(await currentTaskId(page)).toBe(hubRootId);

    // B. `/clear pi@peer:` is rejected before submit with hint to use `/new`
    await submitCommand(page, "/clear pi@peer:");
    await expect(page.locator("#messages")).toContainText("/new agent@host:");
    expect(await currentTaskId(page)).toBe(hubRootId);

    // C. `+ worker pi@peer:` creates on peer WITHOUT switching away from hubRootId
    await submitCommand(page, `+ worker pi@peer:${peerCwd}`);
    await expect(page.locator("#messages")).toContainText("worker", {
      timeout: 15_000,
    });
    expect(await currentTaskId(page)).toBe(hubRootId);
    // Verify the child was actually placed on `peer` (not locally on `hub`)
    const hubRootDetailRes = await fetch(
      `${hub.origin}/api/v1/tasks/${hubRootId}`,
      { headers: { Authorization: `Bearer ${E2E_TOKEN}` } },
    );
    const hubRootDetail = (await hubRootDetailRes.json()) as {
      children?: Array<{
        id: string;
        title: string | null;
        host?: string | null;
      }>;
    };
    const workerEdge = hubRootDetail.children?.find(
      (c) => c.title === "worker",
    );
    expect(workerEdge).toBeTruthy();
    expect(workerEdge?.host).toBe("peer");
    const peerWorkerRes = await fetch(
      `${peer.origin}/api/v1/tasks/${workerEdge!.id}`,
      { headers: { Authorization: `Bearer ${E2E_TOKEN}` } },
    );
    expect(peerWorkerRes.status).toBe(200);
    const peerWorker = (await peerWorkerRes.json()) as {
      id: string;
      title: string | null;
      agentId: string | null;
      cwd: string;
    };
    expect(peerWorker.title).toBe("worker");
    expect(peerWorker.agentId).toBe("pi");
    expect(peerWorker.cwd).toBe(peerCwd);

    // D0. Same-agent parent->remote child: create local `pi` task on hub, then `/new pi@peer:`
    //     Status bar must STILL write `pi@peer:` even though parent also runs `pi`.
    await submitCommand(page, `/new pi:${hubCwd}`);
    await expect
      .poll(() => currentTaskId(page), { timeout: 15_000 })
      .not.toBe(hubRootId);
    const hubPiParentId = await currentTaskId(page);
    await submitCommand(page, `/new pi@peer:${peerCwd}`);
    await expect
      .poll(() => currentTaskId(page), { timeout: 15_000 })
      .not.toBe(hubPiParentId);
    await expect(page.locator("#status-bar .status-cwd")).toContainText(
      `pi@peer:`,
      { timeout: 10_000 },
    );
    await expect(page.locator("#status-bar .status-cwd")).toHaveAttribute(
      "title",
      "This task runs on pi@peer",
    );

    // Return to hubRootId (`@..` to hubPiParentId, then `@..` to hubRootId) and test `/new @peer:`
    await submitCommand(page, "@..");
    await expect
      .poll(() => currentTaskId(page), { timeout: 10_000 })
      .toBe(hubPiParentId);
    await submitCommand(page, "@..");
    await expect
      .poll(() => currentTaskId(page), { timeout: 10_000 })
      .toBe(hubRootId);
    await expect(page.locator("#input")).toBeEnabled();

    // D. `/new @peer:` uses peer's default agent (`pi`), creates & opens R1, status bar writes `pi@peer:...`
    await submitCommand(page, `/new @peer:${peerCwd}`);
    await expect
      .poll(() => currentTaskId(page), { timeout: 15_000 })
      .not.toBe(hubRootId);
    const r1Id = await currentTaskId(page);
    expect(r1Id).toBeTruthy();
    await expect(page.locator("#status-bar .status-cwd")).toContainText(
      `pi@peer:`,
      { timeout: 10_000 },
    );

    // E. On remote task R1, `/new ` live directory completion comes from peer (shows `peer-sub`)
    fileListUrls.length = 0;
    await page.locator("#input").fill("/new peer-s");
    await expect(page.locator("#slash-menu")).toContainText("peer-sub", {
      timeout: 10_000,
    });
    expect(
      fileListUrls.some((u) => {
        const sp = new URL(u).searchParams;
        return sp.get("at") === r1Id && sp.get("host") === null;
      }),
    ).toBe(true);
    await page.locator("#input").fill("");

    await submitCommand(page, `/view ${sameFileName}`);
    await expect
      .poll(() =>
        fileInfoUrls.some((url) => {
          const params = new URL(url).searchParams;
          return (
            params.get("at") === r1Id &&
            params.get("path") === join(peerCwd, sameFileName)
          );
        }),
      )
      .toBe(true);
    await expect
      .poll(() =>
        fileContentUrls.some((url) => {
          const params = new URL(url).searchParams;
          return (
            params.get("at") === r1Id &&
            params.get("path") === join(peerCwd, sameFileName)
          );
        }),
      )
      .toBe(true);
    await expect(page.locator("#file-viewer")).toBeVisible();
    await expect(page.locator("#file-viewer-content")).toContainText(
      "peer owner file bytes",
      { timeout: 10_000 },
    );
    await expect(page.locator("#file-viewer-content")).not.toContainText(
      "hub file bytes",
    );
    await page.locator("#file-viewer-close").click();

    // F. On remote task R1, `/clear peer-alt:` uses owner-only agent and keeps same task id
    await submitCommand(page, "/clear peer-alt:");
    await expect(page.locator("#status-bar .status-cwd")).toContainText(
      `peer-alt@peer:`,
      { timeout: 15_000 },
    );
    expect(await currentTaskId(page)).toBe(r1Id);

    // G. On remote task R1, pure-path `/clear /owner-only` succeeds and keeps same task id;
    // its preflight is addressed to R1's owner, not the hub.
    fileInfoUrls.length = 0;
    await submitCommand(page, `/clear ${peerAltCwd}`);
    await expect(page.locator("#status-bar .status-cwd")).toContainText(
      "peer-only-dir",
      { timeout: 15_000 },
    );
    expect(await currentTaskId(page)).toBe(r1Id);
    expect(
      fileInfoUrls.some((u) => {
        const sp = new URL(u).searchParams;
        return (
          sp.get("path") === peerAltCwd &&
          sp.get("at") === r1Id &&
          sp.get("host") === null
        );
      }),
    ).toBe(true);

    // H. True two-stage addressing from R1: `leaf` exists on `peer` but NOT on `hub`!
    fileListUrls.length = 0;
    await page.locator("#input").fill(`/new @leaf:${leafCwd}/leaf-s`);
    await expect(page.locator("#slash-menu")).toContainText("leaf-sub", {
      timeout: 10_000,
    });
    expect(
      fileListUrls.some((u) => {
        const sp = new URL(u).searchParams;
        return sp.get("at") === r1Id && sp.get("host") === "leaf";
      }),
    ).toBe(true);
    await submitCommand(page, `/new @leaf:${leafCwd}`);
    await expect
      .poll(() => currentTaskId(page), { timeout: 15_000 })
      .not.toBe(r1Id);
    const r2Id = await currentTaskId(page);
    expect(r2Id).toBeTruthy();
    await expect(page.locator("#status-bar .status-cwd")).toContainText(
      `leaf-agent@leaf:`,
      { timeout: 10_000 },
    );
  } finally {
    if (hub) await stopSpecServer(hub);
    if (peer) await stopSpecServer(peer);
    if (leaf) await stopSpecServer(leaf);
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
});
