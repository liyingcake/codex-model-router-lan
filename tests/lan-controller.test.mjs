import assert from "node:assert/strict";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createLanKeyRecord } from "../src/lan-auth.mjs";
import { normalizeLanConfig, writeLanConfig } from "../src/lan-config.mjs";
import { createLanController } from "../src/lan-controller.mjs";

function freeTcpPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

test("controller starts, updates, stops and restarts the real gateway process", async (t) => {
  const rootDir = path.resolve(".");
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "lan-controller-"));
  const configPath = path.join(tempDir, "lan-gateway.json");
  const port = await freeTcpPort();
  const discoveryPort = await freeTcpPort();
  const created = createLanKeyRecord("controller-test");
  const config = normalizeLanConfig(
    {
      host: "127.0.0.1",
      port,
      upstreamUrl: "http://127.0.0.1:1",
      auth: { mode: "required", keys: [created.record] },
      discovery: { enabled: true, port: discoveryPort },
      autoStart: false,
      webui: { enabled: true, access: "readonly", sessionTtlSeconds: 600 },
      catalogPath: path.join(tempDir, "missing-catalog.json"),
    },
    { rootDir },
  );
  writeLanConfig(configPath, config);
  const controller = createLanController({ rootDir, configPath });
  t.after(async () => {
    try {
      await controller.stop();
    } catch {
      // The assertions below already report the lifecycle failure.
    }
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const started = await controller.start();
  assert.equal(started.running, true);
  assert.equal(started.healthy, true);
  assert.equal(started.managed, true);
  assert.ok(started.pid > 0);
  const health = await (await fetch(`http://127.0.0.1:${port}/lan/healthz`)).json();
  assert.equal(health.service, "codex-router-lan-gateway");
  assert.equal(health.authRequired, true);

  controller.updateSettings({
    authMode: "none",
    webuiAccess: "full",
    autoStart: true,
    visibleRouteIds: ["deepseek-flash", "qwen4-35b-a3b-basalt"],
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  const updated = await controller.status();
  assert.equal(updated.configured.authMode, "none");
  assert.equal(updated.configured.webuiAccess, "full");
  assert.equal(updated.configured.autoStart, true);
  assert.deepEqual(updated.configured.visibleRouteIds, [
    "deepseek-flash",
    "qwen4-35b-a3b-basalt",
  ]);
  const persisted = JSON.parse(fs.readFileSync(configPath, "utf8"));
  assert.deepEqual(persisted.webui.visibleRouteIds, [
    "deepseek-flash",
    "qwen4-35b-a3b-basalt",
  ]);
  const noAuthModels = await fetch(`http://127.0.0.1:${port}/v1/models`);
  assert.equal(noAuthModels.status, 502);

  const stopped = await controller.stop();
  assert.equal(stopped.running, false);
  const restarted = await controller.restart();
  assert.equal(restarted.running, true);
  assert.equal(restarted.managed, true);
  assert.deepEqual(restarted.configured.visibleRouteIds, [
    "deepseek-flash",
    "qwen4-35b-a3b-basalt",
  ]);
  controller.updateSettings({ visibleRouteIds: null });
  assert.equal((await controller.status()).configured.visibleRouteIds, null);
  controller.updateSettings({ visibleRouteIds: [] });
  assert.deepEqual((await controller.status()).configured.visibleRouteIds, []);
});
