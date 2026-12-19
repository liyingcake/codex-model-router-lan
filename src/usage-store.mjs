import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

function emptyAggregate() {
  return {
    requests: 0,
    successes: 0,
    errors: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
    requestBytes: 0,
    responseBytes: 0,
    latencyMs: 0,
    tokensTrackedRequests: 0,
  };
}

function cacheHitRate(value) {
  return value.inputTokens > 0
    ? Number(((value.cachedTokens / value.inputTokens) * 100).toFixed(2))
    : 0;
}

function finalizedDevice(device) {
  return {
    ...device,
    ...finalizeAggregate(device),
    cacheHitRate: cacheHitRate(device),
    providers: Object.values(device.providers).map((entry) => ({
      ...entry,
      ...finalizeAggregate(entry),
      cacheHitRate: cacheHitRate(entry),
    })),
    models: Object.values(device.models).map((entry) => ({
      ...entry,
      ...finalizeAggregate(entry),
      cacheHitRate: cacheHitRate(entry),
    })),
  };
}

function addToAggregate(target, entry) {
  target.requests += 1;
  if (entry.status >= 200 && entry.status < 300) target.successes += 1;
  else target.errors += 1;
  target.inputTokens += Number(entry.tokens?.inputTokens || 0);
  target.outputTokens += Number(entry.tokens?.outputTokens || 0);
  target.totalTokens += Number(entry.tokens?.totalTokens || 0);
  target.cachedTokens += Number(entry.tokens?.cachedTokens || 0);
  target.requestBytes += Number(entry.requestBytes || 0);
  target.responseBytes += Number(entry.responseBytes || 0);
  target.latencyMs += Number(entry.latencyMs || 0);
  if (entry.tokens) target.tokensTrackedRequests += 1;
}

function finalizeAggregate(value) {
  return {
    ...value,
    trafficBytes: value.requestBytes + value.responseBytes,
    averageLatencyMs: value.requests
      ? Math.round(value.latencyMs / value.requests)
      : 0,
  };
}

function localDay(timestamp) {
  const date = new Date(timestamp);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export class UsageStore {
  constructor({ dataDir, maxRecent = 1_000 }) {
    this.dataDir = dataDir;
    this.filePath = path.join(dataDir, "usage.jsonl");
    this.devicePath = path.join(dataDir, "devices.json");
    this.deviceLogPath = path.join(dataDir, "device-usage.jsonl");
    this.maxRecent = maxRecent;
    this.entries = [];
    this.deviceEntries = [];
    this.deviceState = { version: 1, updatedAt: null, devices: {} };
    fs.mkdirSync(dataDir, { recursive: true });
    this.load();
    this.loadDevices();
  }

  load() {
    if (!fs.existsSync(this.filePath)) return;
    const lines = fs.readFileSync(this.filePath, "utf8").split(/\r?\n/);
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        this.entries.push(JSON.parse(line));
      } catch {
        // Ignore a damaged final line.
      }
    }
  }

  loadDevices() {
    try {
      if (fs.existsSync(this.devicePath)) {
        const loaded = JSON.parse(fs.readFileSync(this.devicePath, "utf8"));
        if (loaded?.devices && typeof loaded.devices === "object") {
          this.deviceState = loaded;
        }
      }
    } catch {
      // A damaged device snapshot must not prevent the router from starting.
    }
    if (!fs.existsSync(this.deviceLogPath)) return;
    try {
      const lines = fs
        .readFileSync(this.deviceLogPath, "utf8")
        .split(/\r?\n/)
        .filter(Boolean);
      for (const line of lines.slice(-20_000)) {
        try {
          this.deviceEntries.push(JSON.parse(line));
        } catch {
          // Ignore a damaged device log line.
        }
      }
    } catch {
      // Device statistics remain available even if the detailed log is unreadable.
    }
  }

  writeDeviceState() {
    this.deviceState.version = 1;
    this.deviceState.updatedAt = new Date().toISOString();
    const temporary = `${this.devicePath}.${process.pid}.tmp`;
    fs.writeFileSync(
      temporary,
      `${JSON.stringify(this.deviceState, null, 2)}\n`,
      { encoding: "utf8", mode: 0o600 },
    );
    fs.renameSync(temporary, this.devicePath);
  }

  ensureDevice(device) {
    const now = new Date().toISOString();
    let current = this.deviceState.devices[device.id];
    if (!current) {
      current = {
        id: device.id,
        name: device.name || device.id,
        firstSeen: now,
        lastSeen: now,
        ips: [],
        userAgents: [],
        credentialMasked: device.credentialMasked || "",
        lastVia: device.via || "",
        ...emptyAggregate(),
        providers: {},
        models: {},
      };
      this.deviceState.devices[device.id] = current;
    }
    current.name = device.name || current.name;
    current.lastSeen = now;
    current.credentialMasked =
      device.credentialMasked || current.credentialMasked;
    current.lastVia = device.via || current.lastVia;
    if (device.ip && !current.ips.includes(device.ip)) {
      current.ips.push(device.ip);
      current.ips = current.ips.slice(-12);
    }
    if (device.userAgent && !current.userAgents.includes(device.userAgent)) {
      current.userAgents.push(device.userAgent);
      current.userAgents = current.userAgents.slice(-6);
    }
    return current;
  }

  touchDevice(device) {
    if (!device?.id) return;
    this.ensureDevice(device);
    this.writeDeviceState();
  }

  addDeviceUsage(device, entry) {
    const current = this.ensureDevice(device);
    addToAggregate(current, entry);
    const providerKey = entry.providerId || "unknown";
    current.providers[providerKey] ||= {
      providerId: providerKey,
      providerName: entry.providerName || providerKey,
      ...emptyAggregate(),
    };
    addToAggregate(current.providers[providerKey], entry);
    const modelKey = entry.routeId || entry.model || "unknown";
    current.models[modelKey] ||= {
      routeId: modelKey,
      upstreamModel: entry.model || "",
      providerId: providerKey,
      ...emptyAggregate(),
    };
    addToAggregate(current.models[modelKey], entry);
  }

  publicDevice(device) {
    return {
      id: device.id,
      name: device.name,
      ip: device.ip,
      credentialMasked: device.credentialMasked,
      via: device.via,
    };
  }

  record(input, { device } = {}) {
    const attributable = Boolean(device?.id);
    const entry = {
      id: crypto.randomUUID(),
      time: new Date().toISOString(),
      kind: "inference",
      stream: false,
      status: 0,
      latencyMs: 0,
      requestBytes: 0,
      responseBytes: 0,
      ...input,
    };
    if (attributable) {
      this.addDeviceUsage(device, entry);
      this.writeDeviceState();
      if (device.logEnabled === true) {
        entry.device = this.publicDevice(device);
        const deviceEntry = { ...entry };
        this.deviceEntries.push(deviceEntry);
        fs.appendFileSync(
          this.deviceLogPath,
          `${JSON.stringify(deviceEntry)}\n`,
          "utf8",
        );
        if (this.deviceEntries.length > 20_000) {
          this.deviceEntries.splice(
            0,
            this.deviceEntries.length - 20_000,
          );
        }
      }
    }
    this.entries.push(entry);
    fs.appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, "utf8");
    if (this.entries.length > 100_000) {
      this.entries.splice(0, this.entries.length - 100_000);
    }
    return entry;
  }

  deviceSummary(limit = 0) {
    return {
      devices: Object.values(this.deviceState.devices)
        .map(finalizedDevice)
        .sort((a, b) => String(b.lastSeen).localeCompare(String(a.lastSeen))),
      recentDeviceLogs:
        Number(limit) > 0
          ? this.deviceEntries.slice(
              -Math.max(1, Math.min(Number(limit) || 1, 5_000)),
            )
          : [],
      storedDeviceLogs: this.deviceEntries.length,
    };
  }

  deviceLog({ deviceId = "", limit = 300 } = {}) {
    const count = Math.max(1, Math.min(Number(limit) || 300, 1_000));
    const entries = deviceId
      ? this.deviceEntries.filter((entry) => entry.device?.id === deviceId)
      : this.deviceEntries;
    return entries.slice(-count);
  }

  recent(limit = 100) {
    return this.entries.slice(-Math.max(1, Math.min(limit, 500)));
  }

  summary() {
    const totals = emptyAggregate();
    const today = emptyAggregate();
    const byProvider = {};
    const byModel = {};
    const currentDay = localDay(new Date());

    for (const entry of this.entries) {
      addToAggregate(totals, entry);
      if (localDay(entry.time) === currentDay) addToAggregate(today, entry);

      const providerKey = entry.providerId || "unknown";
      byProvider[providerKey] ||= {
        providerId: providerKey,
        providerName: entry.providerName || providerKey,
        ...emptyAggregate(),
      };
      addToAggregate(byProvider[providerKey], entry);

      const modelKey = entry.routeId || entry.model || "unknown";
      byModel[modelKey] ||= {
        routeId: modelKey,
        providerId: providerKey,
        ...emptyAggregate(),
      };
      addToAggregate(byModel[modelKey], entry);
    }

    return {
      totals: finalizeAggregate(totals),
      today: finalizeAggregate(today),
      byProvider: Object.values(byProvider).map(finalizeAggregate),
      byModel: Object.values(byModel).map(finalizeAggregate),
      recent: this.recent(100),
    };
  }
}
