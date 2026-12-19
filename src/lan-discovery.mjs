import dgram from "node:dgram";
import os from "node:os";

import { LAN_GATEWAY_VERSION } from "./lan-config.mjs";

export const LAN_DISCOVERY_REQUEST = "CODEX_ROUTER_DISCOVER_V1";
export const LAN_DISCOVERY_PROTOCOL = "codex-router-lan-v1";

function ipv4ToInt(address) {
  const parts = String(address || "").split(".").map(Number);
  if (
    parts.length !== 4 ||
    parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)
  ) {
    return null;
  }
  return (
    (((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3]) >>>
    0
  );
}

export function findLanAddressForPeer(
  peerAddress,
  configHost = "0.0.0.0",
  interfaces = os.networkInterfaces(),
) {
  if (peerAddress === "127.0.0.1" || peerAddress === "::1") return "127.0.0.1";
  if (
    configHost &&
    !["0.0.0.0", "::", "127.0.0.1", "localhost"].includes(configHost)
  ) {
    return configHost;
  }

  const peer = ipv4ToInt(peerAddress);
  if (peer === null) return null;
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries || []) {
      if (entry.family !== "IPv4" || entry.internal) continue;
      const local = ipv4ToInt(entry.address);
      const mask = ipv4ToInt(entry.netmask);
      if (local === null || mask === null) continue;
      if ((peer & mask) === (local & mask)) return entry.address;
    }
  }
  return null;
}

export function buildLanDiscoveryPayload(config, address, hostname = os.hostname()) {
  const base = `http://${address}:${config.port}`;
  return {
    protocol: LAN_DISCOVERY_PROTOCOL,
    version: 1,
    gatewayVersion: LAN_GATEWAY_VERSION,
    service: "codex-router-lan-gateway",
    name: hostname,
    baseUrl: `${base}/v1`,
    webUrl: `${base}/`,
    modelsUrl: `${base}/v1/models`,
    catalogUrl: `${base}/lan/models.json`,
    healthUrl: `${base}/lan/healthz`,
    auth: {
      required: config.auth.mode === "required",
      schemes: ["Authorization: Bearer", "x-api-key"],
    },
    webui: {
      enabled: config.webui?.enabled !== false,
      access:
        config.webui?.enabled === false
          ? "off"
          : config.webui?.access === "full"
            ? "full"
            : "readonly",
    },
  };
}

export function createLanDiscoveryResponder({ getConfig, getHostname = os.hostname }) {
  let socket;
  let started = false;

  return {
    start() {
      const config = getConfig();
      if (!config.discovery.enabled) return Promise.resolve(false);
      socket = dgram.createSocket({ type: "udp4", reuseAddr: true });
      socket.on("message", (message, remote) => {
        if (message.length > 128) return;
        if (message.toString("utf8").trim() !== LAN_DISCOVERY_REQUEST) return;
        const current = getConfig();
        if (!current.discovery.enabled) return;
        const address = findLanAddressForPeer(remote.address, current.host);
        if (!address) return;
        const payload = Buffer.from(
          JSON.stringify(buildLanDiscoveryPayload(current, address, getHostname())),
          "utf8",
        );
        socket.send(payload, remote.port, remote.address);
      });
      return new Promise((resolve, reject) => {
        const onBindError = (error) => {
          try {
            socket.close();
          } catch {
            // The socket may already be closed by the bind failure.
          }
          reject(error);
        };
        socket.once("error", onBindError);
        socket.bind(config.discovery.port, "0.0.0.0", () => {
          socket.removeListener("error", onBindError);
          socket.on("error", () => {
            // Keep the HTTP gateway alive if discovery later fails.
          });
          started = true;
          resolve(true);
        });
      });
    },
    close() {
      if (!socket || !started) return Promise.resolve();
      started = false;
      return new Promise((resolve) => socket.close(resolve));
    },
  };
}

