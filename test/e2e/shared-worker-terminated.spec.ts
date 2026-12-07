import { test, expect } from "playwright/test";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  seedSpecAuth,
  startSpecServer,
  stopSpecServer,
  writeSpecConfig,
} from "./spawn-server.ts";
import { TOKEN_STORAGE_KEY } from "../../public/js/login-core.ts";
import { readRunToken } from "./run-context.ts";
import { expectConnectionStatus } from "./helpers.ts";

const E2E_TOKEN = readRunToken();

// Simulates a mobile OS terminating the SharedWorker while the page is
// suspended: the page keeps a dead MessagePort, and nothing reports it.
test("a page whose SharedWorker was terminated reloads on resume and reconnects through a new worker", async ({
  browser,
  context,
}) => {
  const root = mkdtempSync(join(tmpdir(), "webagent-e2e-worker-killed-"));
  const dataDir = join(root, "data");
  const cwd = join(root, "work");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  seedSpecAuth(dataDir, E2E_TOKEN);
  const configPath = join(root, "config.toml");
  writeSpecConfig(configPath, {
    dataDir,
    defaultCwd: cwd,
    extra: ['[debug]\nlevel = "info"\n'],
  });
  const server = await startSpecServer(configPath);
  const page = await context.newPage();
  const consoleLines: string[] = [];
  page.on("console", (msg) => consoleLines.push(msg.text()));

  try {
    await page.addInitScript(
      ({ key, tok }: { key: string; tok: string }) => {
        localStorage.setItem(key, tok);
      },
      { key: TOKEN_STORAGE_KEY, tok: E2E_TOKEN },
    );
    await page.goto(server.origin);
    await expectConnectionStatus(page, "connected");
    expect(consoleLines.join("\n")).toContain(
      "sync transport selected {transport: SharedWorker}",
    );

    const cdp = await browser.newBrowserCDPSession();
    const sharedWorkers = async () =>
      (await cdp.send("Target.getTargets")).targetInfos.filter(
        (t) => t.type === "shared_worker",
      );
    const [worker] = await sharedWorkers();
    expect(worker, "a SharedWorker target must exist").toBeTruthy();
    await cdp.send("Target.closeTarget", { targetId: worker.targetId });
    await expect.poll(async () => (await sharedWorkers()).length).toBe(0);

    // Resume: the page becomes visible again and probes the dead port.
    const reloaded = page.waitForEvent("load");
    await page.evaluate(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await reloaded;

    expect(consoleLines.join("\n")).toContain(
      "sync worker connection lost; reloading page",
    );
    await expectConnectionStatus(page, "connected");
    expect((await sharedWorkers()).length).toBe(1);
    await cdp.detach();
  } finally {
    await page.close();
    await stopSpecServer(server);
    rmSync(root, { recursive: true, force: true });
  }
});
