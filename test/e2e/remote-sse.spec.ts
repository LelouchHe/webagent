import { test, expect, type Page } from "playwright/test";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  currentTaskId,
  expectConnectionStatus,
  sendPrompt,
} from "./helpers.ts";
import { readRunToken, specDataRoot } from "./run-context.ts";
import {
  seedSpecAuth,
  startSpecServer,
  stopSpecServer,
  writeSpecConfig,
  type SpecServer,
} from "./spawn-server.ts";

const E2E_TOKEN = readRunToken();

async function gotoOriginConnected(page: Page, url: string): Promise<void> {
  await page.goto(url);
  await expectConnectionStatus(page, "connected", { timeout: 15_000 });
  await expect(page.locator("#input")).toBeEnabled();
}

async function apiJson<T = unknown>(
  origin: string,
  path: string,
  opts?: { method?: string; body?: unknown },
): Promise<{ status: number; body: T }> {
  const res = await fetch(`${origin}${path}`, {
    method: opts?.method ?? "GET",
    headers: {
      Authorization: `Bearer ${E2E_TOKEN}`,
      ...(opts?.body !== undefined
        ? { "Content-Type": "application/json" }
        : {}),
    },
    body: opts?.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const body = (await res.json()) as T;
  return { status: res.status, body };
}

async function submitCommand(page: Page, text: string): Promise<void> {
  const input = page.locator("#input");
  await input.fill(text);
  await input.press("Enter");
}

function hostBlock(alias: string, url: string): string[] {
  return [
    `[hosts.${alias}]`,
    `url = ${JSON.stringify(url)}`,
    `token = ${JSON.stringify(E2E_TOKEN)}`,
    "",
  ];
}

test("remote task live streaming, permission approval, @ navigation, bare + and /new, and owner restart recovery", async ({
  page,
}) => {
  const root = specDataRoot("remote-sse-live");
  const hubDir = join(root, "hub");
  const ownerDir = join(root, "owner");
  const hubCwd = join(root, "hub-cwd");
  const ownerCwd = join(root, "owner-cwd");
  const hubConfig = join(root, "hub.toml");
  const ownerConfig = join(root, "owner.toml");
  let hub: SpecServer | null = null;
  let owner: SpecServer | null = null;

  try {
    await mkdir(hubDir, { recursive: true });
    await mkdir(ownerDir, { recursive: true });
    await mkdir(hubCwd, { recursive: true });
    await mkdir(ownerCwd, { recursive: true });

    seedSpecAuth(ownerDir, E2E_TOKEN);
    writeSpecConfig(ownerConfig, { dataDir: ownerDir, defaultCwd: ownerCwd });
    owner = await startSpecServer(ownerConfig);

    seedSpecAuth(hubDir, E2E_TOKEN);
    writeSpecConfig(hubConfig, {
      dataDir: hubDir,
      defaultCwd: hubCwd,
      extra: hostBlock("owner", owner.origin),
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

    // Get hub root id and create a remote child R1 on owner
    const listResp = await apiJson<Array<{ id: string; isRoot?: boolean }>>(
      hub.origin,
      "/api/v1/tasks",
    );
    const hubRoot = listResp.body.find((t) => t.isRoot);
    expect(hubRoot).toBeTruthy();

    const createR1 = await apiJson<{ taskId?: string; id?: string }>(
      hub.origin,
      "/api/v1/tasks",
      {
        method: "POST",
        body: {
          parentId: hubRoot!.id,
          host: "owner",
          agentId: "mock",
          title: "RemoteR1",
          cwd: ownerCwd,
        },
      },
    );
    expect(createR1.status, JSON.stringify(createR1.body)).toBe(201);
    const r1Id = createR1.body.taskId ?? createR1.body.id!;

    // 1) Open hub -> @ shows R1 placeholder -> navigate via @RemoteR1
    await gotoOriginConnected(page, `${hub.origin}/`);
    await page.locator("#input").fill("@");
    await expect(page.locator("#slash-menu")).toContainText("RemoteR1");
    await submitCommand(page, "@RemoteR1");
    await expect.poll(() => currentTaskId(page)).toBe(r1Id);
    // Wait for deferred remote task materialization on owner to finish so prompt doesn't hit creatingTasks 409
    await expect
      .poll(async () => {
        const d = await apiJson<{ configOptions: unknown[] }>(
          owner!.origin,
          `/api/v1/tasks/${encodeURIComponent(r1Id)}`,
        );
        return d.body.configOptions.length;
      })
      .toBeGreaterThan(0);

    // 2) Live streaming output renders once on hub browser
    await sendPrompt(page, "hello remote stream");
    await expect(page.locator(".msg.assistant")).toHaveCount(1);
    await expect(page.locator(".msg.assistant").last()).toContainText(
      "Echo: hello remote stream",
    );

    // 3) Interactive permission approval renders once and completes turn
    await sendPrompt(page, "E2E_PERMISSION approve remotely");
    const permission = page.locator(".permission");
    await expect(permission).toHaveCount(1);
    await expect(permission.last()).toContainText("Sensitive command");
    await permission.last().getByRole("button", { name: "Allow" }).click();
    await expect(page.locator(".msg.assistant")).toHaveCount(2);
    await expect(page.locator(".msg.assistant").last()).toContainText(
      "Permission granted",
    );

    // 4) Bare + on remote task creates a child on owner (no hub cwd probe)
    await submitCommand(page, "+OwnerSub");
    await expect
      .poll(async () => {
        const d = await apiJson<{
          children: Array<{ id: string; title: string | null }>;
        }>(owner!.origin, `/api/v1/tasks/${encodeURIComponent(r1Id)}`);
        return d.body.children.some((c) => c.title === "OwnerSub");
      })
      .toBe(true);

    const r1Detail = await apiJson<{
      children: Array<{ id: string; title: string | null }>;
    }>(owner.origin, `/api/v1/tasks/${encodeURIComponent(r1Id)}`);
    const ownerSubId = r1Detail.body.children.find(
      (c) => c.title === "OwnerSub",
    )!.id;

    // 5) @ on remote task shows OwnerSub; navigate to it, then @.. back to R1, then @.. back to hub root
    await page.locator("#input").fill("@");
    await expect(page.locator("#slash-menu")).toContainText("OwnerSub");
    await submitCommand(page, "@OwnerSub");
    await expect.poll(() => currentTaskId(page)).toBe(ownerSubId);

    await submitCommand(page, "@..");
    await expect.poll(() => currentTaskId(page)).toBe(r1Id);

    // Bare /new on remote task creates a child on owner and switches to it
    await submitCommand(page, "/new");
    await expect
      .poll(async () => {
        const current = await currentTaskId(page);
        return current !== null && current !== r1Id && current !== ownerSubId;
      })
      .toBe(true);
    const newOwnerChildId = await currentTaskId(page);
    const checkOwner = await apiJson<{ id: string; parentId: string | null }>(
      owner.origin,
      `/api/v1/tasks/${encodeURIComponent(newOwnerChildId!)}`,
    );
    expect(checkOwner.status).toBe(200);
    expect(checkOwner.body.parentId).toBe(r1Id);

    // Sibling navigation via @../OwnerSub from the newly created owner child
    await submitCommand(page, "@../OwnerSub");
    await expect.poll(() => currentTaskId(page)).toBe(ownerSubId);

    // Browse the remote parent, then navigate to its parent without switching twice.
    const input = page.locator("#input");
    await input.fill("@..");
    await expect(
      page.locator("#slash-menu").getByText("..", { exact: true }),
    ).toBeVisible();
    await input.press("ArrowDown");
    await input.press("Tab");
    await expect(input).toHaveValue("@../..");
    expect(await currentTaskId(page)).toBe(ownerSubId);
    await input.press("Enter");
    await expect.poll(() => currentTaskId(page)).toBe(hubRoot!.id);

    // 6) URL hash opens remote task directly (fresh page load), then owner restart (SQLite kept) recovers open page
    await page.goto("about:blank");
    await gotoOriginConnected(page, `${hub.origin}/#${r1Id}`);
    await expect.poll(() => currentTaskId(page)).toBe(r1Id);
    await expect(page.locator(".msg.assistant")).toHaveCount(2);

    // Arm a barrier at the real reconnect GET /snapshot point: after the
    // snapshot cut is computed on owner, fire an ephemeral task_title_updated
    // before fulfilling the snapshot response to prove post-snapshot ordering.
    let snapshotBarrierFired = false;
    const snapshotPattern = `**/api/v1/tasks/${r1Id}/snapshot*`;
    await page.route(snapshotPattern, async (route) => {
      const response = await route.fetch();
      if (!snapshotBarrierFired && owner) {
        snapshotBarrierFired = true;
        const rename = await apiJson(
          owner.origin,
          `/api/v1/tasks/${encodeURIComponent(r1Id)}/title`,
          { method: "PUT", body: { value: "R1AfterSnapshot" } },
        );
        expect(rename.status).toBe(200);
      }
      await route.fulfill({ response });
    });

    const ownerPort = owner.port;
    await stopSpecServer(owner);
    owner = null;

    writeSpecConfig(ownerConfig, {
      dataDir: ownerDir,
      defaultCwd: ownerCwd,
      port: ownerPort,
    });
    owner = await startSpecServer(ownerConfig);

    // Wait for hub upstream reconnect -> browser reconnect -> real snapshot barrier -> post-snapshot ephemeral applied
    await expect
      .poll(() => snapshotBarrierFired, { timeout: 15_000 })
      .toBe(true);
    await expectConnectionStatus(page, "connected", { timeout: 15_000 });
    await expect.poll(() => currentTaskId(page)).toBe(r1Id);
    await expect(page).toHaveTitle("R1AfterSnapshot", {
      timeout: 10_000,
    });
    await page.unroute(snapshotPattern);

    await sendPrompt(page, "after owner restart");
    await expect(page.locator(".msg.assistant").last()).toContainText(
      "Echo: after owner restart",
      { timeout: 15_000 },
    );
    await expect(page.locator(".msg.assistant")).toHaveCount(3);
  } finally {
    if (hub) await stopSpecServer(hub);
    if (owner) await stopSpecServer(owner);
    await rm(root, { recursive: true, force: true });
  }
});

test("chain hub -> owner -> owner2 streams live output to hub browser and supports @.. back up the chain", async ({
  page,
}) => {
  const root = specDataRoot("remote-sse-chain");
  const hubDir = join(root, "hub");
  const ownerDir = join(root, "owner");
  const owner2Dir = join(root, "owner2");
  const workDir = join(root, "work");
  const hubConfig = join(root, "hub.toml");
  const ownerConfig = join(root, "owner.toml");
  const owner2Config = join(root, "owner2.toml");
  let hub: SpecServer | null = null;
  let owner: SpecServer | null = null;
  let owner2: SpecServer | null = null;

  try {
    await mkdir(hubDir, { recursive: true });
    await mkdir(ownerDir, { recursive: true });
    await mkdir(owner2Dir, { recursive: true });
    await mkdir(workDir, { recursive: true });

    seedSpecAuth(owner2Dir, E2E_TOKEN);
    writeSpecConfig(owner2Config, { dataDir: owner2Dir, defaultCwd: workDir });
    owner2 = await startSpecServer(owner2Config);

    seedSpecAuth(ownerDir, E2E_TOKEN);
    writeSpecConfig(ownerConfig, {
      dataDir: ownerDir,
      defaultCwd: workDir,
      extra: hostBlock("owner2", owner2.origin),
    });
    owner = await startSpecServer(ownerConfig);

    seedSpecAuth(hubDir, E2E_TOKEN);
    writeSpecConfig(hubConfig, {
      dataDir: hubDir,
      defaultCwd: workDir,
      extra: hostBlock("owner", owner.origin),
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

    const hubList = await apiJson<Array<{ id: string; isRoot?: boolean }>>(
      hub.origin,
      "/api/v1/tasks",
    );
    const hubRootId = hubList.body.find((t) => t.isRoot)!.id;

    // Create R1 on owner under hub root
    const createR1 = await apiJson<{ taskId?: string; id?: string }>(
      hub.origin,
      "/api/v1/tasks",
      {
        method: "POST",
        body: {
          parentId: hubRootId,
          host: "owner",
          agentId: "mock",
          title: "ChainR1",
          cwd: workDir,
        },
      },
    );
    expect(createR1.status, JSON.stringify(createR1.body)).toBe(201);
    const r1Id = createR1.body.taskId ?? createR1.body.id!;

    // Create R2 on owner2 under R1 (via owner)
    const createR2 = await apiJson<{ taskId?: string; id?: string }>(
      owner.origin,
      "/api/v1/tasks",
      {
        method: "POST",
        body: {
          parentId: r1Id,
          host: "owner2",
          agentId: "mock",
          title: "ChainR2",
          cwd: workDir,
        },
      },
    );
    expect(createR2.status, JSON.stringify(createR2.body)).toBe(201);
    const r2Id = createR2.body.taskId ?? createR2.body.id!;

    // Open R2 on hub via URL hash -> send prompt -> live output from owner2 appears once
    await gotoOriginConnected(page, `${hub.origin}/#${r2Id}`);
    await expect.poll(() => currentTaskId(page)).toBe(r2Id);
    await expect
      .poll(async () => {
        const d = await apiJson<{ configOptions: unknown[] }>(
          owner2!.origin,
          `/api/v1/tasks/${encodeURIComponent(r2Id)}`,
        );
        return d.body.configOptions.length;
      })
      .toBeGreaterThan(0);

    await sendPrompt(page, "hello across two hops");
    await expect(page.locator(".msg.assistant")).toHaveCount(1);
    await expect(page.locator(".msg.assistant").last()).toContainText(
      "Echo: hello across two hops",
    );

    // @.. from R2 navigates to R1 on owner, then @.. from R1 navigates to hub root
    await submitCommand(page, "@..");
    await expect.poll(() => currentTaskId(page)).toBe(r1Id);

    await submitCommand(page, "@..");
    await expect.poll(() => currentTaskId(page)).toBe(hubRootId);
  } finally {
    if (hub) await stopSpecServer(hub);
    if (owner) await stopSpecServer(owner);
    if (owner2) await stopSpecServer(owner2);
    await rm(root, { recursive: true, force: true });
  }
});
