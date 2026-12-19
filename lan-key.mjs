#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createLanKeyRecord } from "./src/lan-auth.mjs";
import {
  loadLanConfig,
  normalizeLanConfig,
  writeLanConfig,
} from "./src/lan-config.mjs";

const rootDir = path.dirname(fileURLToPath(import.meta.url));
const configPath =
  process.env.LAN_GATEWAY_CONFIG ||
  path.join(rootDir, "data", "lan-gateway.json");

function usage() {
  return `Usage:
  node lan-key.mjs status
  node lan-key.mjs list
  node lan-key.mjs create <label> [--secret-file <path>] [--force]
  node lan-key.mjs revoke <key-id>
  node lan-key.mjs auth <required|none>

Commands:
  status   Show the LAN listener and authentication mode.
  list     List key IDs and masked prefixes. It never prints a full key.
  create   Create a key and print it once, or save it to --secret-file.
  revoke   Permanently remove a key.
  auth     Require API keys or explicitly allow unauthenticated LAN access.
`;
}

function print(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function safeConfig(config) {
  return {
    host: config.host,
    port: config.port,
    upstreamUrl: config.upstreamUrl,
    authMode: config.auth.mode,
    discovery: config.discovery,
    autoStart: config.autoStart,
    webui: config.webui,
    deviceLogging: config.deviceLogging,
    catalogPath: config.catalogPath,
    keys: config.auth.keys.map((key) => ({
      id: key.id,
      label: key.label,
      masked: key.masked,
      enabled: key.enabled,
      createdAt: key.createdAt,
    })),
  };
}

function main(argv) {
  const [command, ...args] = argv;
  if (!command || ["help", "--help", "-h"].includes(command)) {
    process.stdout.write(usage());
    return;
  }

  const config = loadLanConfig(configPath, { rootDir });

  if (command === "status") {
    print(safeConfig(config));
    return;
  }
  if (command === "list") {
    print({ authMode: config.auth.mode, keys: safeConfig(config).keys });
    return;
  }
  if (command === "create") {
    const label = args[0] && !args[0].startsWith("--") ? args[0] : "unnamed";
    const secretFileIndex = args.indexOf("--secret-file");
    const secretFile =
      secretFileIndex >= 0 ? args[secretFileIndex + 1] : undefined;
    if (secretFileIndex >= 0 && !secretFile) {
      throw new Error("--secret-file requires a path.");
    }
    const force = args.includes("--force");
    const created = createLanKeyRecord(label);
    config.auth.keys.push(created.record);
    const normalized = normalizeLanConfig(config, { rootDir });
    writeLanConfig(configPath, normalized);
    if (secretFile) {
      const outputPath = path.resolve(secretFile);
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
      fs.writeFileSync(outputPath, `${created.token}\n`, {
        encoding: "utf8",
        mode: 0o600,
        flag: force ? "w" : "wx",
      });
      try {
        fs.chmodSync(outputPath, 0o600);
      } catch {
        // Windows ACLs are managed by the user profile.
      }
    }
    print({
      ok: true,
      key: safeConfig(normalized).keys.find(
        (key) => key.id === created.record.id,
      ),
      token: secretFile ? undefined : created.token,
      tokenShownOnlyOnce: !secretFile,
      secretFile: secretFile ? path.resolve(secretFile) : undefined,
    });
    return;
  }
  if (command === "revoke") {
    const id = args[0];
    if (!id) throw new Error("revoke requires a key ID.");
    const before = config.auth.keys.length;
    config.auth.keys = config.auth.keys.filter((key) => key.id !== id);
    if (config.auth.keys.length === before) {
      throw new Error(`API key not found: ${id}`);
    }
    const normalized = normalizeLanConfig(config, { rootDir });
    writeLanConfig(configPath, normalized);
    print({ ok: true, revoked: id });
    return;
  }
  if (command === "auth") {
    const mode = args[0];
    if (!["required", "none"].includes(mode)) {
      throw new Error("auth requires either 'required' or 'none'.");
    }
    config.auth.mode = mode;
    const normalized = normalizeLanConfig(config, { rootDir });
    writeLanConfig(configPath, normalized);
    print({
      ok: true,
      authMode: normalized.auth.mode,
      enabledKeyCount: normalized.auth.keys.filter((key) => key.enabled).length,
    });
    return;
  }
  throw new Error(`Unknown command: ${command}`);
}

try {
  main(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}

