import fs from "node:fs";
import path from "node:path";

export const API_KEY_MASK = "••••••••";
export const DEFAULT_CONTEXT_WINDOW = 1_048_576;
export const DEFAULT_INPUT_MODALITIES = Object.freeze(["text", "image"]);
export const DEFAULT_REASONING_LEVELS = Object.freeze([
  "none",
  "low",
  "high",
  "xhigh",
  "max",
]);
export const REASONING_LEVELS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
];
export const MODEL_CAPABILITIES = [
  "chat",
  "image_generation",
  "image_edit",
  "responses_image_tool",
];
export const PROVIDER_API_FORMATS = Object.freeze([
  "responses",
  "chat",
  "anthropic",
  "auto",
]);

const DEFAULT_SETTINGS = {
  host: "127.0.0.2",
  port: 8920,
  maxBodyBytes: 25 * 1024 * 1024,
  captureBytes: 4 * 1024 * 1024,
  adminToken: "",
};

function nowIso() {
  return new Date().toISOString();
}

export function normalizeBaseUrl(value) {
  return String(value || "")
    .trim()
    .replace(/\/+$/, "")
    .replace(/\/(responses|chat\/completions)$/i, "");
}

function sanitizeProviderId(value) {
  const id = String(value || "").trim();
  if (!/^[a-zA-Z0-9._-]{1,80}$/.test(id)) {
    throw new Error(
      "Provider ID must use 1-80 letters, digits, dots, underscores or hyphens.",
    );
  }
  return id;
}

function normalizeModel(input, providerId) {
  const upstreamId = String(input?.upstreamId || input?.model || "").trim();
  if (!upstreamId) {
    throw new Error("Model upstream ID is required.");
  }

  const routeId = String(
    input?.routeId || input?.id || `${providerId}/${upstreamId}`,
  ).trim();
  if (!/^[A-Za-z0-9._:/-]{1,160}$/.test(routeId)) {
    throw new Error(
      "Model route ID must use 1-160 letters, digits, dots, underscores, colons, slashes or hyphens.",
    );
  }

  const contextWindow = Number(
    input?.contextWindow || input?.context_window || DEFAULT_CONTEXT_WINDOW,
  );
  if (!Number.isFinite(contextWindow) || contextWindow < 1_024) {
    throw new Error("Model context window must be at least 1024.");
  }

  const inputModalities = Array.isArray(input?.inputModalities)
    ? input.inputModalities.filter((item) =>
        ["text", "image", "audio"].includes(item),
      )
    : [...DEFAULT_INPUT_MODALITIES];

  const requestedLevels = Array.isArray(input?.reasoningLevels)
    ? input.reasoningLevels
    : DEFAULT_REASONING_LEVELS;
  const reasoningLevels = [
    ...new Set(
      requestedLevels.filter((level) => REASONING_LEVELS.includes(level)),
    ),
  ];
  if (!reasoningLevels.length) reasoningLevels.push(...DEFAULT_REASONING_LEVELS);
  const defaultReasoningLevel = reasoningLevels.includes(
    input?.defaultReasoningLevel,
  )
    ? input.defaultReasoningLevel
    : reasoningLevels.includes("high")
      ? "high"
      : reasoningLevels[0];
  const legacyImageModel =
    /(^|[-_/])(gpt-image|dall-e|dalle|image|flux|diffusion|sdxl)/i.test(
      upstreamId,
    );
  const requestedCapabilities = Array.isArray(input?.capabilities)
    ? input.capabilities
    : legacyImageModel
      ? ["image_generation", "image_edit"]
      : ["chat"];
  const capabilities = [
    ...new Set(
      requestedCapabilities.filter((item) =>
        MODEL_CAPABILITIES.includes(item),
      ),
    ),
  ];
  if (!capabilities.length) capabilities.push("chat");

  return {
    routeId,
    upstreamId,
    displayName: String(input?.displayName || upstreamId).trim(),
    description: String(input?.description || "").trim(),
    contextWindow,
    inputModalities: inputModalities.length
      ? inputModalities
      : [...DEFAULT_INPUT_MODALITIES],
    enabled: input?.enabled !== false,
    supportsParallelToolCalls: input?.supportsParallelToolCalls !== false,
    reasoningLevels,
    defaultReasoningLevel,
    capabilities,
  };
}

function normalizeProvider(input) {
  const id = sanitizeProviderId(input?.id);
  const baseUrl = normalizeBaseUrl(input?.baseUrl);
  if (!/^https?:\/\//i.test(baseUrl)) {
    throw new Error("Provider base URL must start with http:// or https://.");
  }

  const apiFormat = PROVIDER_API_FORMATS.includes(input?.apiFormat)
    ? input.apiFormat
    : "responses";
  const authType = ["none", "bearer", "raw", "x-api-key"].includes(
    input?.authType,
  )
    ? input.authType
    : "bearer";
  const models = Array.isArray(input?.models)
    ? input.models.map((model) => normalizeModel(model, id))
    : [];

  return {
    id,
    name: String(input?.name || id).trim(),
    baseUrl,
    apiFormat,
    authType,
    apiKey: String(input?.apiKey || "").trim(),
    apiKeySource:
      input?.apiKeySource && typeof input.apiKeySource === "object"
        ? {
            type: String(input.apiKeySource.type || ""),
            providerId: String(input.apiKeySource.providerId || ""),
            env: String(input.apiKeySource.env || ""),
          }
        : null,
    enabled: input?.enabled !== false,
    models,
    createdAt: input?.createdAt || nowIso(),
    updatedAt: nowIso(),
  };
}

export function createDefaultConfig() {
  return {
    version: 1,
    settings: { ...DEFAULT_SETTINGS },
    providers: [
      {
        id: "deepseek",
        name: "DeepSeek",
        baseUrl: "https://api.deepseek.com/v1",
        apiFormat: "responses",
        authType: "bearer",
        apiKey: "",
        apiKeySource: { type: "codex-config", providerId: "deepseek" },
        enabled: true,
        models: [
          {
            routeId: "deepseek-flash",
            upstreamId: "deepseek-flash",
            displayName: "DeepSeek-Flash",
            description: "DeepSeek Flash through the local router.",
            contextWindow: DEFAULT_CONTEXT_WINDOW,
            inputModalities: [...DEFAULT_INPUT_MODALITIES],
            enabled: true,
            supportsParallelToolCalls: true,
            reasoningLevels: [...DEFAULT_REASONING_LEVELS],
            defaultReasoningLevel: "high",
            capabilities: ["chat"],
          },
          {
            routeId: "deepseek-v4-pro",
            upstreamId: "deepseek-v4-pro",
            displayName: "DeepSeek-V4-Pro",
            description: "DeepSeek V4 Pro through the local router.",
            contextWindow: DEFAULT_CONTEXT_WINDOW,
            inputModalities: [...DEFAULT_INPUT_MODALITIES],
            enabled: true,
            supportsParallelToolCalls: true,
            reasoningLevels: [...DEFAULT_REASONING_LEVELS],
            defaultReasoningLevel: "high",
            capabilities: ["chat"],
          },
        ],
        createdAt: nowIso(),
        updatedAt: nowIso(),
      },
      {
        id: "qwen4",
        name: "本地Qwen4",
        baseUrl: "http://127.0.0.1:8890/v1",
        apiFormat: "responses",
        authType: "none",
        apiKey: "",
        apiKeySource: null,
        enabled: true,
        models: [
          {
            routeId: "qwen4-35b-a3b-basalt",
            upstreamId: "qwen4-35b-a3b-basalt",
            displayName: "Qwen4-35B-A3B (Local)",
            description: "Local Qwen4 served by Basalt.",
            contextWindow: DEFAULT_CONTEXT_WINDOW,
            inputModalities: [...DEFAULT_INPUT_MODALITIES],
            enabled: true,
            supportsParallelToolCalls: true,
            reasoningLevels: [...DEFAULT_REASONING_LEVELS],
            defaultReasoningLevel: "high",
            capabilities: ["chat"],
          },
        ],
        createdAt: nowIso(),
        updatedAt: nowIso(),
      },
    ],
    updatedAt: nowIso(),
  };
}

function normalizeLoadedConfig(input) {
  const providers = Array.isArray(input?.providers)
    ? input.providers.map(normalizeProvider)
    : [];
  return {
    version: 1,
    settings: { ...DEFAULT_SETTINGS, ...(input?.settings || {}) },
    providers,
    updatedAt: input?.updatedAt || nowIso(),
  };
}

function clone(value) {
  return structuredClone(value);
}

export class ConfigStore {
  constructor({
    configPath,
    initialConfig = createDefaultConfig(),
  }) {
    this.configPath = configPath;
    this.config = this.loadOrCreate(initialConfig);
  }

  loadOrCreate(initialConfig) {
    fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
    if (fs.existsSync(this.configPath)) {
      try {
        return normalizeLoadedConfig(
          JSON.parse(fs.readFileSync(this.configPath, "utf8")),
        );
      } catch (error) {
        throw new Error(
          `Could not read router config ${this.configPath}: ${error.message}`,
        );
      }
    }

    const config = normalizeLoadedConfig(initialConfig);
    this.write(config);
    return config;
  }

  write(config = this.config) {
    const text = `${JSON.stringify(config, null, 2)}\n`;
    const temporary = `${this.configPath}.${process.pid}.tmp`;
    if (fs.existsSync(this.configPath)) {
      try {
        fs.copyFileSync(this.configPath, `${this.configPath}.prev`);
      } catch {
        // The atomic replacement below still protects against partial writes.
      }
    }
    fs.writeFileSync(temporary, text, { encoding: "utf8", mode: 0o600 });
    fs.renameSync(temporary, this.configPath);
    try {
      fs.chmodSync(this.configPath, 0o600);
    } catch {
      // Windows ACLs are managed by the user profile.
    }
  }

  getSettings() {
    return clone(this.config.settings);
  }

  getProvider(providerId) {
    return this.config.providers.find((provider) => provider.id === providerId);
  }

  getProviderInternal(providerId) {
    return clone(this.getProvider(providerId));
  }

  getProvidersPublic() {
    return this.config.providers.map((provider) => ({
      ...provider,
      apiKey: provider.apiKey ? API_KEY_MASK : "",
      apiKeyConfigured: Boolean(
        provider.apiKey ||
          provider.apiKeySource?.providerId ||
          provider.apiKeySource?.env,
      ),
      models: provider.models.map((model) => ({ ...model })),
    }));
  }

  getModels() {
    const models = [];
    for (const provider of this.config.providers) {
      if (!provider.enabled) continue;
      for (const model of provider.models) {
        if (!model.enabled) continue;
        models.push({
          ...model,
          providerId: provider.id,
          providerName: provider.name,
          providerApiFormat: provider.apiFormat,
        });
      }
    }
    return models;
  }

  resolveModel(routeId) {
    const models = this.getModels();
    const byRoute = models.find((model) => model.routeId === routeId);
    if (byRoute) {
      return {
        provider: this.getProvider(byRoute.providerId),
        model: byRoute,
      };
    }

    const byUpstream = models.filter(
      (model) => model.upstreamId === routeId,
    );
    if (byUpstream.length === 1) {
      return {
        provider: this.getProvider(byUpstream[0].providerId),
        model: byUpstream[0],
      };
    }
    if (byUpstream.length > 1) {
      throw new Error(
        `Model '${routeId}' is ambiguous. Use one of: ${byUpstream
          .map((model) => model.routeId)
          .join(", ")}`,
      );
    }
    return null;
  }

  assertUniqueRouteId(routeId, ignoreProviderId = null, ignoreRouteId = null) {
    for (const provider of this.config.providers) {
      for (const model of provider.models) {
        const sameModel =
          provider.id === ignoreProviderId && model.routeId === ignoreRouteId;
        if (!sameModel && model.routeId === routeId) {
          throw new Error(`Model route ID already exists: ${routeId}`);
        }
      }
    }
  }

  addProvider(input) {
    if (this.getProvider(input?.id)) {
      throw new Error(`Provider already exists: ${input?.id}`);
    }
    const provider = normalizeProvider(input);
    for (const model of provider.models) {
      this.assertUniqueRouteId(model.routeId);
    }
    this.config.providers.push(provider);
    this.touch();
    return clone(provider);
  }

  updateProvider(providerId, input) {
    const existing = this.getProvider(providerId);
    if (!existing) throw new Error(`Provider not found: ${providerId}`);

    const merged = {
      ...existing,
      ...input,
      id: providerId,
      models: existing.models,
      createdAt: existing.createdAt,
    };

    if (
      !input?.apiKey ||
      input.apiKey === API_KEY_MASK
    ) {
      merged.apiKey = existing.apiKey;
    }
    if (input?.clearApiKey === true) {
      merged.apiKey = "";
      merged.apiKeySource = null;
    }

    const provider = normalizeProvider(merged);
    const index = this.config.providers.findIndex(
      (item) => item.id === providerId,
    );
    this.config.providers[index] = provider;
    this.touch();
    return clone(provider);
  }

  deleteProvider(providerId) {
    const index = this.config.providers.findIndex(
      (provider) => provider.id === providerId,
    );
    if (index < 0) throw new Error(`Provider not found: ${providerId}`);
    const [removed] = this.config.providers.splice(index, 1);
    this.touch();
    return clone(removed);
  }

  upsertModel(providerId, input, originalRouteId = null) {
    const provider = this.getProvider(providerId);
    if (!provider) throw new Error(`Provider not found: ${providerId}`);
    const model = normalizeModel(input, providerId);

    this.assertUniqueRouteId(
      model.routeId,
      originalRouteId ? providerId : null,
      originalRouteId,
    );

    const index = originalRouteId
      ? provider.models.findIndex(
          (item) => item.routeId === originalRouteId,
        )
      : provider.models.findIndex((item) => item.routeId === model.routeId);

    if (index >= 0) {
      provider.models[index] = {
        ...provider.models[index],
        ...model,
      };
    } else {
      provider.models.push(model);
    }
    provider.updatedAt = nowIso();
    this.touch();
    return clone(model);
  }

  deleteModel(providerId, routeId) {
    const provider = this.getProvider(providerId);
    if (!provider) throw new Error(`Provider not found: ${providerId}`);
    const index = provider.models.findIndex(
      (model) => model.routeId === routeId,
    );
    if (index < 0) throw new Error(`Model not found: ${routeId}`);
    const [removed] = provider.models.splice(index, 1);
    provider.updatedAt = nowIso();
    this.touch();
    return clone(removed);
  }

  touch() {
    this.config.updatedAt = nowIso();
    this.write();
  }
}
