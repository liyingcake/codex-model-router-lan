import fs from "node:fs";
import path from "node:path";

export const LAN_GATEWAY_VERSION = "1.2.1";

function integerInRange(value, fallback, min, max) {
  const number = Number(value);
  return Number.isInteger(number) && number >= min && number <= max
    ? number
    : fallback;
}

function normalizeUpstreamUrl(value) {
  const url = new URL(String(value || "http://127.0.0.1:8920"));
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new Error("LAN gateway upstreamUrl must use http:// or https://.");
  }
  if (
    url.hostname !== "localhost" &&
    url.hostname !== "::1" &&
    !/^127(?:\.\d{1,3}){3}$/.test(url.hostname)
  ) {
    throw new Error(
      "LAN gateway upstreamUrl must point to the local router loopback address.",
    );
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(
      "LAN gateway upstreamUrl must not contain credentials, a query or a fragment.",
    );
  }
  return url.href.replace(/\/+$/, "");
}

export function defaultLanConfig(rootDir) {
  return {
    version: 1,
    host: "0.0.0.0",
    port: 8895,
    upstreamUrl: "http://127.0.0.1:8920",
    auth: {
      mode: "required",
      keys: [],
    },
    discovery: {
      enabled: true,
      port: 8896,
    },
    autoStart: true,
    webui: {
      enabled: true,
      access: "readonly",
      sessionTtlSeconds: 12 * 60 * 60,
      visibleRouteIds: null,
    },
    deviceLogging: {
      enabled: true,
    },
    catalogPath: path.resolve(rootDir, "models.router.json"),
  };
}

function resolveCatalogPath(input, rootDir, defaults) {
  const raw = String(input?.catalogPath || "").trim();
  if (!raw) return defaults.catalogPath;
  const configured = path.resolve(rootDir || process.cwd(), raw);
  // The 1.2.x gateway used to default to the sibling 1.1 catalog, and copies
  // of the config kept that absolute path after moving to another machine.
  if (/[\\/]codex-model-router1\.1[\\/]models\.router\.json$/i.test(configured)) {
    return defaults.catalogPath;
  }
  // A moved workspace leaves a stale absolute catalog path behind. The
  // gateway's own root catalog is the source of truth in that case.
  if (
    path.basename(configured).toLowerCase() === "models.router.json" &&
    !fs.existsSync(configured)
  ) {
    return defaults.catalogPath;
  }
  return configured;
}

function normalizeVisibleRouteIds(value) {
  if (!Array.isArray(value)) return null;
  const seen = new Set();
  const routeIds = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const routeId = item.trim();
    if (
      !routeId ||
      routeId.length > 160 ||
      !/^[A-Za-z0-9._:/-]+$/.test(routeId) ||
      seen.has(routeId)
    ) {
      continue;
    }
    seen.add(routeId);
    routeIds.push(routeId);
  }
  return routeIds;
}

export function normalizeLanConfig(input, { rootDir } = {}) {
  const defaults = defaultLanConfig(rootDir || process.cwd());
  const mode = input?.auth?.mode === "none" ? "none" : "required";
  const keys = Array.isArray(input?.auth?.keys)
    ? input.auth.keys
        .filter(
          (key) =>
            key &&
            typeof key.id === "string" &&
            /^[a-f0-9]{64}$/i.test(String(key.secretHash || "")),
        )
        .map((key) => ({
          id: key.id,
          label: String(key.label || "unnamed").trim().slice(0, 64) || "unnamed",
          masked: String(key.masked || "sk-cx-…"),
          secretHash: String(key.secretHash).toLowerCase(),
          enabled: key.enabled !== false,
          createdAt: key.createdAt || new Date().toISOString(),
        }))
    : [];
  const catalogPath = resolveCatalogPath(input, rootDir, defaults);

  const webuiEnabled = input?.webui?.enabled !== false;
  const webuiAccess =
    input?.webui?.access === "full" ? "full" : "readonly";

  return {
    version: 1,
    host: String(input?.host || defaults.host).trim(),
    port: integerInRange(input?.port, defaults.port, 1, 65535),
    upstreamUrl: normalizeUpstreamUrl(input?.upstreamUrl),
    auth: { mode, keys },
    discovery: {
      enabled: input?.discovery?.enabled !== false,
      port: integerInRange(input?.discovery?.port, defaults.discovery.port, 1, 65535),
    },
    autoStart: input?.autoStart !== false,
    webui: {
      enabled: webuiEnabled,
      access: webuiAccess,
      sessionTtlSeconds: integerInRange(
        input?.webui?.sessionTtlSeconds,
        defaults.webui.sessionTtlSeconds,
        300,
        7 * 24 * 60 * 60,
      ),
      visibleRouteIds: normalizeVisibleRouteIds(
        input?.webui?.visibleRouteIds,
      ),
    },
    deviceLogging: {
      enabled: input?.deviceLogging?.enabled !== false,
    },
    catalogPath,
  };
}

export function writeLanConfig(filePath, config) {
  const text = `${JSON.stringify(config, null, 2)}\n`;
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.tmp`;
  if (fs.existsSync(filePath)) {
    try {
      fs.copyFileSync(filePath, `${filePath}.prev`);
    } catch {
      // The atomic rename below still protects the active config.
    }
  }
  fs.writeFileSync(temporary, text, { encoding: "utf8", mode: 0o600 });
  fs.renameSync(temporary, filePath);
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    // Windows ACLs are managed by the user profile.
  }
}

export function loadLanConfig(filePath, { rootDir, create = true } = {}) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  if (!fs.existsSync(filePath)) {
    const config = normalizeLanConfig(defaultLanConfig(rootDir), { rootDir });
    if (create) writeLanConfig(filePath, config);
    return config;
  }
  return normalizeLanConfig(
    JSON.parse(fs.readFileSync(filePath, "utf8")),
    { rootDir },
  );
}

export class LanConfigStore {
  constructor({ filePath, rootDir }) {
    this.filePath = filePath;
    this.rootDir = rootDir;
    this.signature = "";
    this.config = this.loadInitial();
  }

  loadInitial() {
    const config = loadLanConfig(this.filePath, {
      rootDir: this.rootDir,
      create: true,
    });
    this.captureSignature();
    return config;
  }

  captureSignature() {
    try {
      const stat = fs.statSync(this.filePath);
      this.signature = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      this.signature = "";
    }
  }

  get() {
    try {
      const stat = fs.statSync(this.filePath);
      const signature = `${stat.mtimeMs}:${stat.size}`;
      if (signature !== this.signature) {
        const config = loadLanConfig(this.filePath, {
          rootDir: this.rootDir,
          create: false,
        });
        this.config = config;
        this.signature = signature;
      }
    } catch {
      // Keep serving the last valid configuration while an edit is incomplete.
    }
    return this.config;
  }
}
