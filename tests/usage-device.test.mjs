import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { UsageStore } from "../src/usage-store.mjs";

test("records per-device aggregates and a separate detailed log", (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-device-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const store = new UsageStore({ dataDir });
  const device = {
    id: "key:key-phone",
    name: "phone",
    ip: "192.168.1.145",
    userAgent: "Android Chrome",
    credentialMasked: "sk-cx-…1234",
    via: "api-key",
    logEnabled: true,
  };
  store.touchDevice(device);
  store.record(
    {
      kind: "inference",
      routeId: "deepseek-flash",
      model: "deepseek-flash",
      providerId: "deepseek",
      providerName: "DeepSeek",
      status: 200,
      latencyMs: 120,
      tokens: {
        inputTokens: 100,
        outputTokens: 25,
        totalTokens: 125,
        cachedTokens: 60,
      },
    },
    { device },
  );

  const snapshot = store.deviceSummary(10);
  assert.equal(snapshot.devices.length, 1);
  assert.equal(snapshot.devices[0].requests, 1);
  assert.equal(snapshot.devices[0].totalTokens, 125);
  assert.equal(snapshot.devices[0].cacheHitRate, 60);
  assert.equal(snapshot.devices[0].providers[0].providerId, "deepseek");
  assert.equal(snapshot.devices[0].models[0].routeId, "deepseek-flash");
  assert.equal(snapshot.recentDeviceLogs.length, 1);
  assert.equal(store.entries[0].device.name, "phone");
  assert.equal(
    fs.readFileSync(store.deviceLogPath, "utf8").trim().split(/\r?\n/).length,
    1,
  );

  const reloaded = new UsageStore({ dataDir });
  assert.equal(reloaded.deviceSummary(10).devices[0].cacheHitRate, 60);
  assert.equal(reloaded.deviceLog({ deviceId: device.id }).length, 1);
});

test("device logging can be disabled while aggregate device statistics continue", (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-device-off-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const store = new UsageStore({ dataDir });
  const device = {
    id: "key:key-tablet",
    name: "tablet",
    ip: "192.168.1.146",
    userAgent: "Android",
    credentialMasked: "sk-cx-…5678",
    via: "api-key",
    logEnabled: false,
  };
  store.record(
    {
      kind: "inference",
      routeId: "wild/gpt-6.1-sol",
      model: "gpt-6.1-sol",
      providerId: "wild",
      providerName: "WildAI",
      status: 200,
      tokens: {
        inputTokens: 80,
        outputTokens: 20,
        totalTokens: 100,
        cachedTokens: 20,
      },
    },
    { device },
  );

  assert.equal(store.entries.length, 1);
  assert.equal(store.entries[0].device, undefined);
  assert.equal(fs.existsSync(store.deviceLogPath), false);
  assert.equal(store.deviceSummary(10).recentDeviceLogs.length, 0);
  const aggregate = store.deviceSummary().devices[0];
  assert.equal(aggregate.requests, 1);
  assert.equal(aggregate.totalTokens, 100);
  assert.equal(aggregate.cacheHitRate, 25);
  assert.equal(aggregate.providers[0].providerId, "wild");
});

