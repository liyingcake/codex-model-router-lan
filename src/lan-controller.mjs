import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { createLanKeyRecord } from "./lan-auth.mjs";
import {
  LAN_GATEWAY_VERSION,
  LanConfigStore,
  normalizeLanConfig,
  writeLanConfig,
} from "./lan-config.mjs";

async function probeGateway(port, timeoutMs = 900) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/lan/healthz`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const payload = await response.json();
    return payload?.service === "codex-router-lan-gateway" ? payload : null;
  } catch {
    return null;
  }
}

function isPrivateIpv4(address) {
  const octets = address.split(".").map(Number);
  return (
    octets[0] === 10 ||
    (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
    (octets[0] === 192 && octets[1] === 168)
  );
}

export function lanAddressCandidates(interfaces = os.networkInterfaces()) {
  const candidates = [];
  for (const [name, entries] of Object.entries(interfaces)) {
    for (const entry of entries || []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      if (entry.address.startsWith("169.254.")) continue;
      let score = 0;
      if (/wlan|wi-?fi|wireless/i.test(name)) score += 30;
      if (isPrivateIpv4(entry.address)) score += 10;
      if (/vethernet.*wsl|radmin|tailscale/i.test(name)) score -= 5;
      candidates.push({ interface: name, address: entry.address, score });
    }
  }
  return candidates
    .sort((a, b) => b.score - a.score || a.interface.localeCompare(b.interface))
    .map(({ interface: name, address }) => ({ interface: name, address }));
}

export function createLanController({
  rootDir,
  configPath = path.join(rootDir, "data", "lan-gateway.json"),
  nodePath = process.execPath,
} = {}) {
  const store = new LanConfigStore({ filePath: configPath, rootDir });
  const scriptPath = path.join(rootDir, "lan-gateway.mjs");
  let child = null;
  let startPromise = null;
  let lastError = null;
  let autoStartAttempted = false;

  function childAlive() {
    return Boolean(child && child.exitCode === null && !child.killed);
  }

  async function status() {
    const config = store.get();
    const health = await probeGateway(config.port);
    const managed = Boolean(health && childAlive());
    const urls = lanAddressCandidates().map((entry) => ({
      ...entry,
      api: `http://${entry.address}:${config.port}/v1`,
      webui: `http://${entry.address}:${config.port}/`,
    }));
    return {
      ok: true,
      service: "codex-router-lan-integration",
      gatewayVersion: health?.version || LAN_GATEWAY_VERSION,
      running: Boolean(health),
      healthy: Boolean(health),
      managed,
      pid: managed ? child.pid : null,
      lastError,
      configured: {
        host: config.host,
        port: config.port,
        upstreamUrl: config.upstreamUrl,
        autoStart: config.autoStart,
        authMode: config.auth.mode,
        discoveryEnabled: config.discovery.enabled,
        discoveryPort: config.discovery.port,
        webuiEnabled: config.webui.enabled,
        webuiAccess: config.webui.access,
        visibleRouteIds:
          config.webui.visibleRouteIds === null
            ? null
            : [...config.webui.visibleRouteIds],
        deviceLoggingEnabled: config.deviceLogging.enabled,
      },
      urls,
      keys: config.auth.keys.map((key) => ({
        id: key.id,
        label: key.label,
        masked: key.masked,
        enabled: key.enabled,
        createdAt: key.createdAt,
      })),
    };
  }

  async function start() {
    if (startPromise) return startPromise;
    const config = store.get();
    if (await probeGateway(config.port)) {
      lastError = null;
      return status();
    }
    if (childAlive()) return status();

    startPromise = new Promise((resolve, reject) => {
      const stdoutFd = fs.openSync(
        path.join(rootDir, "lan-gateway.stdout.log"),
        "a",
      );
      const stderrFd = fs.openSync(
        path.join(rootDir, "lan-gateway.stderr.log"),
        "a",
      );
      const spawned = spawn(nodePath, [scriptPath], {
        cwd: rootDir,
        env: {
          ...process.env,
          LAN_GATEWAY_CONFIG: configPath,
          LAN_GATEWAY_MANAGED: "1",
        },
        stdio: ["ignore", stdoutFd, stderrFd, "ipc"],
        windowsHide: true,
      });
      fs.closeSync(stdoutFd);
      fs.closeSync(stderrFd);
      child = spawned;
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) {
          lastError = error.message;
          reject(error);
        } else {
          lastError = null;
          resolve();
        }
      };
      const timer = setTimeout(
        () => finish(new Error("LAN gateway startup timed out.")),
        12_000,
      );
      spawned.on("message", (message) => {
        if (message?.type === "lan-gateway-ready") finish();
      });
      spawned.once("error", (error) => finish(error));
      spawned.once("exit", (code, signal) => {
        if (child === spawned) child = null;
        if (!settled) {
          const exitError = new Error(
            `LAN gateway exited during startup (code=${code}, signal=${signal || "none"}).`,
          );
          lastError = exitError.message;
          finish(exitError);
        }
      });
    }).finally(() => {
      startPromise = null;
    });

    await startPromise;
    return status();
  }

  async function stop() {
    if (startPromise) {
      try {
        await startPromise;
      } catch {
        // A failed startup leaves nothing to stop.
      }
    }
    const config = store.get();
    if (!childAlive()) {
      if (await probeGateway(config.port)) {
        throw new Error(
          "LAN gateway is running as an independent process. Use stop-lan-gateway.cmd to stop it first.",
        );
      }
      return status();
    }
    const stopping = child;
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (childAlive()) stopping.kill();
        resolve();
      }, 5_000);
      stopping.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        stopping.send({ type: "shutdown" });
      } catch {
        stopping.kill();
      }
    });
    if (child === stopping) child = null;
    return status();
  }

  async function restart() {
    await stop();
    return start();
  }

  function updateSettings(input = {}) {
    const current = store.get();
    if (typeof input.autoStart === "boolean") {
      current.autoStart = input.autoStart;
    }
    if (input.authMode && ["required", "none"].includes(input.authMode)) {
      current.auth.mode = input.authMode;
    }
    if (typeof input.webuiEnabled === "boolean") {
      current.webui.enabled = input.webuiEnabled;
    }
    if (input.webuiAccess && ["readonly", "full"].includes(input.webuiAccess)) {
      current.webui.access = input.webuiAccess;
    }
    if (typeof input.deviceLogEnabled === "boolean") {
      current.deviceLogging.enabled = input.deviceLogEnabled;
    }
    if (
      input.visibleRouteIds === null ||
      Array.isArray(input.visibleRouteIds)
    ) {
      current.webui.visibleRouteIds = input.visibleRouteIds;
    }
    const normalized = normalizeLanConfig(current, { rootDir });
    writeLanConfig(configPath, normalized);
    return normalized;
  }

  function createKey(label) {
    const current = store.get();
    const created = createLanKeyRecord(label);
    current.auth.keys.push(created.record);
    writeLanConfig(
      configPath,
      normalizeLanConfig(current, { rootDir }),
    );
    return {
      token: created.token,
      key: {
        id: created.record.id,
        label: created.record.label,
        masked: created.record.masked,
        enabled: true,
        createdAt: created.record.createdAt,
      },
    };
  }

  function revokeKey(id) {
    const current = store.get();
    const before = current.auth.keys.length;
    current.auth.keys = current.auth.keys.filter((key) => key.id !== id);
    if (current.auth.keys.length === before) {
      throw new Error(`API key not found: ${id}`);
    }
    writeLanConfig(
      configPath,
      normalizeLanConfig(current, { rootDir }),
    );
    return true;
  }

  async function autoStart() {
    if (autoStartAttempted) return status();
    autoStartAttempted = true;
    const config = store.get();
    if (!config.autoStart) return status();
    try {
      await start();
    } catch {
      // status().lastError and logs expose the failure without stopping the core.
    }
    return status();
  }

  return {
    status,
    start,
    stop,
    restart,
    autoStart,
    updateSettings,
    createKey,
    revokeKey,
  };
}
