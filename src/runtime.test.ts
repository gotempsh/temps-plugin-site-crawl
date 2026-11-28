// SPDX-FileCopyrightText: 2024-2026 Temps Contributors
// SPDX-License-Identifier: MIT OR Apache-2.0
import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import WebSocket from "ws";
import { PLUGIN_HELLO_PATH, serviceAuthSecret } from "@temps-sdk/plugin";

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() =>
        typeof address === "object" && address
          ? resolve(address.port)
          : reject(new Error("no port")),
      );
    });
  });
}

// The plugin is started the way its container starts it: no arguments, the
// port and the deployment token in the environment.
test("service handshake, authentication, report API and embedded UI", async () => {
  const dir = mkdtempSync(join(tmpdir(), "site-crawl-runtime-"));
  const port = await freePort();
  const token = "dt_fixture";
  const secret = serviceAuthSecret(token);
  const child = spawn("bun", ["run", join(import.meta.dir, "index.ts")], {
    stdio: ["ignore", "ignore", "pipe"],
    env: {
      ...process.env,
      PORT: String(port),
      TEMPS_API_TOKEN: token,
      TEMPS_PLUGIN_DATA_DIR: join(dir, "data"),
    },
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + chunk.toString()).slice(-8192);
  });
  let channel: WebSocket | undefined;
  const headers = (role: string) => ({
    "x-temps-auth-signature": secret,
    "x-temps-request-id": crypto.randomUUID(),
    "x-temps-user-id": "1",
    "x-temps-user-email": "admin@example.test",
    "x-temps-user-role": role,
  });
  const get = (path: string, extra: RequestInit = {}) =>
    fetch(`http://127.0.0.1:${port}${path}`, extra);
  try {
    let health: Response | undefined;
    for (let i = 0; i < 200; i++) {
      health = await get("/health").catch(() => undefined);
      if (health?.ok) break;
      if (child.exitCode !== null)
        throw new Error(`Plugin exited at startup: ${stderr}`);
      await Bun.sleep(25);
    }
    expect(health?.status).toBe(200);
    // Only the Temps instance that deployed the service is given the manifest.
    expect((await get(PLUGIN_HELLO_PATH)).status).toBe(401);
    const hello = (await (
      await get(PLUGIN_HELLO_PATH, {
        headers: { "x-temps-auth-signature": secret },
      })
    ).json()) as {
      protocol_version: number;
      has_ui: boolean;
      manifest: { name: string; host_permissions: string[] };
    };
    expect(hello.protocol_version).toBe(2);
    expect(hello.has_ui).toBe(true);
    expect(hello.manifest.name).toBe("site-crawl");
    expect(hello.manifest.host_permissions).toContain("events_read");
    expect((await get("/_temps/channel")).status).toBe(401);
    channel = new WebSocket(`ws://127.0.0.1:${port}/_temps/channel`, {
      headers: { "x-temps-auth-signature": secret },
    });
    await new Promise<void>((resolve, reject) => {
      channel!.once("open", resolve);
      channel!.once("error", reject);
    });
    channel.on("message", (raw) => {
      const request = JSON.parse(raw.toString());
      channel!.send(
        JSON.stringify({
          type: "response",
          id: request.id,
          outcome: {
            ok: {
              method: request.call.method,
              result: { permissions: ["events_read"] },
            },
          },
        }),
      );
    });
    let response: Response | undefined;
    for (let i = 0; i < 100; i++) {
      response = await get("/api/reports", { headers: headers("admin") });
      if (response.status !== 503) break;
      await Bun.sleep(10);
    }
    expect(response?.status).toBe(200);
    expect(await response!.json()).toEqual([]);
    expect(
      (await get("/api/reports", { headers: { "x-temps-user-role": "admin" } }))
        .status,
    ).toBe(401);
    expect(
      (
        await get("/api/reports", {
          headers: { ...headers("admin"), "x-temps-auth-signature": "wrong" },
        })
      ).status,
    ).toBe(401);
    expect(
      (await get("/api/reports", { headers: headers("reader") })).status,
    ).toBe(403);
    expect(
      (await get("/api/reports", { headers: headers("platform_admin") }))
        .status,
    ).toBe(200);
    const ui = await get("/ui/", { headers: headers("admin") });
    expect(ui.status).toBe(200);
    expect(await ui.text()).toContain("Site Crawl");
    const created = await get("/api/reports", {
      method: "POST",
      headers: headers("admin"),
      body: JSON.stringify({ url: "http://127.0.0.1/", maxPages: 1 }),
    });
    expect(created.status).toBe(202);
    const { id } = (await created.json()) as { id: string };
    let report;
    for (let i = 0; i < 100; i++) {
      report = (await (
        await get(`/api/reports/${id}`, { headers: headers("admin") })
      ).json()) as { state: string; error: string };
      if (report.state !== "running") break;
      await Bun.sleep(10);
    }
    expect(report?.state).toBe("failed");
    expect(report?.error).toContain("private, local, or reserved");
    const automation = await get("/api/automation", {
      headers: headers("admin"),
    });
    expect(automation.status).toBe(200);
    expect(
      ((await automation.json()) as { access: { configured: boolean } }).access
        .configured,
    ).toBe(true);
    const deployment = {
      id: "deployment-test",
      event_type: "deployment.succeeded",
      timestamp: new Date().toISOString(),
      project_id: 1,
      data: {
        deployment_id: 42,
        environment_id: 1,
        environment_name: "production",
        url: "http://127.0.0.1/",
      },
    };
    expect(
      (
        await get("/_events", {
          method: "POST",
          headers: headers("admin"),
          body: JSON.stringify(deployment),
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await get("/_events", {
          method: "POST",
          headers: headers("admin"),
          body: JSON.stringify(deployment),
        })
      ).status,
    ).toBe(200);
    let automatic:
      { state: string; trigger?: { deploymentId: number } } | undefined;
    for (let i = 0; i < 140; i++) {
      const reports = (await (
        await get("/api/reports", { headers: headers("admin") })
      ).json()) as { state: string; trigger?: { deploymentId: number } }[];
      automatic = reports.find((r) => r.trigger?.deploymentId === 42);
      if (automatic?.state === "failed") {
        expect(reports).toHaveLength(2);
        break;
      }
      await Bun.sleep(50);
    }
    expect(automatic?.state).toBe("failed");
    expect(automatic?.trigger?.deploymentId).toBe(42);
  } finally {
    channel?.close();
    child.kill("SIGTERM");
    await Promise.race([
      new Promise((resolve) => child.once("exit", resolve)),
      Bun.sleep(2000),
    ]);
    if (child.exitCode === null) child.kill("SIGKILL");
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);
