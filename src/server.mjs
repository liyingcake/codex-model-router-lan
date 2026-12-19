import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

import { syncCodexCatalog } from "./catalog.mjs";
import {
  ConfigStore,
  API_KEY_MASK,
  createDefaultConfig,
} from "./config-store.mjs";
import { EventBus } from "./event-bus.mjs";
import { fetchUpstream } from "./http-client.mjs";
import { createLanController } from "./lan-controller.mjs";
import {
  decodeDeviceContext,
  LAN_DEVICE_HEADER,
} from "./lan-device.mjs";
import {
  createCaptureTransform,
  extractPreview,
  extractUsage,
} from "./response-utils.mjs";
import {
  createToolSearchResponseTransform,
  prepareResponsesPayload,
} from "./responses-compat.mjs";
import {
  buildAuthHeaders,
  resolveProviderApiKey,
} from "./secret-resolver.mjs";
import { UsageStore } from "./usage-store.mjs";

const VERSION = "1.2.1";
const DEFAULT_ANTHROPIC_VERSION = "2023-06-01";
const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(MODULE_DIR, "..");

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const REQUEST_HEADER_ALLOWLIST = [
  "accept",
  "content-type",
  "openai-beta",
  "openai-organization",
  "openai-project",
  "anthropic-version",
  "anthropic-beta",
  "anthropic-dangerous-direct-browser-access",
  "originator",
  "session_id",
  "conversation_id",
  "user-agent",
];

const RESPONSE_HEADER_ALLOWLIST = [
  "cache-control",
  "content-type",
  "openai-beta",
  "openai-organization",
  "openai-processing-ms",
  "openai-version",
  "request-id",
  "retry-after",
  "x-request-id",
];

function nowIso() {
  return new Date().toISOString();
}

function formatBytesForLog(value) {
  const bytes = Number(value || 0);
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  res.end(body);
}

function sendError(res, statusCode, message, details = {}) {
  sendJson(res, statusCode, {
    error: {
      type: "router_admin_error",
      message,
      ...details,
    },
  });
}

function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error(`Request body exceeds ${limitBytes} bytes`));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
    req.on("aborted", () => reject(new Error("Client aborted request")));
  });
}

async function readJsonBody(req, limitBytes) {
  const buffer = await readBody(req, limitBytes);
  if (!buffer.length) return {};
  return JSON.parse(buffer.toString("utf8"));
}

function copyRequestHeaders(req) {
  const headers = {};
  for (const name of REQUEST_HEADER_ALLOWLIST) {
    if (req.headers[name]) headers[name] = req.headers[name];
  }
  return headers;
}

function copyResponseHeaders(upstream) {
  const headers = {};
  for (const name of RESPONSE_HEADER_ALLOWLIST) {
    const value = upstream.headers.get(name);
    if (value) headers[name] = value;
  }
  return headers;
}

function publicModel(model, created) {
  return {
    id: model.routeId,
    object: "model",
    created,
    owned_by: model.providerName,
    provider_id: model.providerId,
    display_name: model.displayName,
    codex_compatible:
      model.providerApiFormat === "responses" ||
      model.providerApiFormat === "auto",
    meta: {
      n_ctx: model.contextWindow,
      input_modalities: model.inputModalities,
    },
  };
}

function endpointForFormat(format) {
  if (format === "chat") return "/chat/completions";
  if (format === "anthropic") return "/messages";
  return "/responses";
}

function formatForEndpoint(pathname) {
  const suffix = String(pathname || "").replace(/^\/v1/, "");
  if (suffix === "/chat/completions") return "chat";
  if (suffix === "/responses") return "responses";
  if (suffix === "/messages") return "anthropic";
  return null;
}

function parseDiscoveredModels(payload) {
  const candidates = Array.isArray(payload?.data)
    ? payload.data
    : Array.isArray(payload?.models)
      ? payload.models
      : Array.isArray(payload)
        ? payload
        : [];

  const seen = new Set();
  const result = [];
  for (const item of candidates) {
    const id = typeof item === "string" ? item : item?.id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    result.push({
      id,
      ownedBy:
        (typeof item === "object" &&
          (item.owned_by || item.ownedBy || item.owned)) ||
        "",
      contextWindow:
        Number(
          typeof item === "object"
            ? item.context_window ||
                item.contextWindow ||
                item.meta?.n_ctx ||
                item.max_model_len
            : 0,
        ) || 0,
      metadata: typeof item === "object" ? item : {},
    });
  }
  return result;
}

function extractMultipartModelField(body, contentType) {
  const boundaryMatch = String(contentType || "").match(
    /boundary=(?:"([^"]+)"|([^;]+))/i,
  );
  const boundary = boundaryMatch?.[1] || boundaryMatch?.[2];
  if (!boundary) return null;

  const delimiter = Buffer.from(`--${boundary}`);
  let cursor = body.indexOf(delimiter);
  while (cursor >= 0) {
    let partStart = cursor + delimiter.length;
    if (body.subarray(partStart, partStart + 2).toString() === "--") break;
    if (body.subarray(partStart, partStart + 2).toString() === "\r\n") {
      partStart += 2;
    }

    const nextDelimiter = body.indexOf(delimiter, partStart);
    if (nextDelimiter < 0) break;
    let partEnd = nextDelimiter;
    if (body.subarray(partEnd - 2, partEnd).toString() === "\r\n") {
      partEnd -= 2;
    }

    const headersEnd = body.indexOf("\r\n\r\n", partStart);
    if (headersEnd >= 0 && headersEnd < partEnd) {
      const headers = body
        .subarray(partStart, headersEnd)
        .toString("latin1");
      const disposition = headers.match(/content-disposition:\s*form-data;?([^\r\n]*)/i)?.[1];
      if (disposition && /\bname=(?:"model"|model)(?:;|$)/i.test(disposition)) {
        const valueStart = headersEnd + 4;
        return {
          value: body.subarray(valueStart, partEnd).toString("utf8").trim(),
          valueStart,
          valueEnd: partEnd,
        };
      }
    }
    cursor = nextDelimiter;
  }
  return null;
}

function replaceBufferRange(source, start, end, replacement) {
  return Buffer.concat([
    source.subarray(0, start),
    Buffer.from(replacement, "utf8"),
    source.subarray(end),
  ]);
}

function modelTestRequest(
  provider,
  model,
  reasoningEffort,
  format = provider.apiFormat,
) {
  if (format === "chat") {
    return {
      path: "/chat/completions",
      body: {
        model: model.upstreamId,
        messages: [
          {
            role: "user",
            content: "Reply with exactly ROUTER_TEST_OK.",
          },
        ],
        stream: false,
        max_tokens: 64,
        ...(reasoningEffort
          ? { reasoning_effort: reasoningEffort }
          : {}),
      },
    };
  }

  if (format === "anthropic") {
    return {
      path: "/messages",
      body: {
        model: model.upstreamId,
        max_tokens: 64,
        messages: [
          {
            role: "user",
            content: "Reply with exactly ROUTER_TEST_OK.",
          },
        ],
      },
    };
  }

  return {
    path: "/responses",
    body: {
      model: model.upstreamId,
      input: "Reply with exactly ROUTER_TEST_OK.",
      stream: false,
      max_output_tokens: 64,
      ...(reasoningEffort
        ? { reasoning: { effort: reasoningEffort } }
        : {}),
    },
  };
}

async function serveStatic(req, res, publicDir, pathname) {
  const relative =
    pathname === "/" || pathname === "/admin" || pathname === "/admin/"
      ? "index.html"
      : pathname.replace(/^\/+/, "");
  const filePath = path.resolve(publicDir, relative);
  const safeRoot = `${path.resolve(publicDir)}${path.sep}`;
  if (filePath !== path.resolve(publicDir, "index.html") && !filePath.startsWith(safeRoot)) {
    sendJson(res, 403, { error: "Forbidden path." });
    return;
  }

  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new Error("Not a file");
    const type = MIME_TYPES[path.extname(filePath).toLowerCase()] || "application/octet-stream";
    res.writeHead(200, {
      "content-type": type,
      "content-length": stat.size,
      "cache-control": "no-cache",
    });
    fs.createReadStream(filePath).pipe(res);
  } catch {
    if (req.method === "GET" && (pathname === "/" || pathname === "/admin")) {
      sendJson(res, 503, {
        error: "WebUI files are missing.",
        expected: publicDir,
      });
      return;
    }
    sendJson(res, 404, { error: "Not found." });
  }
}

export function createRouterServer(options = {}) {
  const rootDir = options.rootDir || DEFAULT_ROOT;
  const dataDir = options.dataDir || path.join(rootDir, "data");
  const configPath = options.configPath || path.join(dataDir, "config.json");
  const catalogPath =
    options.catalogPath || path.join(rootDir, "models.router.json");
  const publicDir = options.publicDir || path.join(rootDir, "public");
  const sourceModelsPath =
    options.sourceModelsPath ||
    path.join(
      process.env.USERPROFILE || os.homedir(),
      ".codex",
      "models.json",
    );
  const codexConfigPath =
    options.codexConfigPath ||
    path.join(
      process.env.USERPROFILE || os.homedir(),
      ".codex",
      "config.toml",
    );

  const store = new ConfigStore({
    configPath,
    initialConfig: options.initialConfig || createDefaultConfig(),
  });
  const usage = new UsageStore({ dataDir });
  const events = new EventBus();
  const lanController =
    options.lanController ||
    createLanController({
      rootDir,
      configPath:
        options.lanConfigPath || path.join(dataDir, "lan-gateway.json"),
    });
  const startedAt = Date.now();
  const createdAt = Math.floor(startedAt / 1000);

  syncCodexCatalog({ store, outputPath: catalogPath, sourceModelsPath });

  const settings = store.getSettings();
  const host = options.host || process.env.ROUTER_HOST || settings.host;
  const port = Number(
    options.port ?? process.env.ROUTER_PORT ?? settings.port ?? 8920,
  );
  const maxBodyBytes =
    options.maxBodyBytes || Number(settings.maxBodyBytes || 25 * 1024 * 1024);
  const imageMaxBodyBytes =
    options.imageMaxBodyBytes ||
    Number(process.env.IMAGE_MAX_BODY_BYTES || 100 * 1024 * 1024);
  const captureBytes =
    options.captureBytes || Number(settings.captureBytes || 4 * 1024 * 1024);
  const proxyUrl =
    options.proxyUrl || process.env.ROUTER_PROXY_URL || "";

  function refreshCatalog() {
    return syncCodexCatalog({
      store,
      outputPath: catalogPath,
      sourceModelsPath,
    });
  }

  function providerKey(provider) {
    return resolveProviderApiKey(provider, {
      env: options.env || process.env,
      codexConfigPath,
    });
  }

  function providerHeaders(provider) {
    return {
      "content-type": "application/json",
      "user-agent": `codex-model-router/${VERSION}`,
      ...buildAuthHeaders(provider, providerKey(provider)),
    };
  }

  function statePayload() {
    return {
      ok: true,
      service: "codex-model-router",
      version: VERSION,
      console: true,
      startedAt: new Date(startedAt).toISOString(),
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
      host,
      port,
      baseUrl: `http://${host}:${port}/v1`,
      controlUrl: `http://${host}:${port}/`,
      catalogPath,
      configPath,
      settings: {
        maxBodyBytes,
        imageMaxBodyBytes,
        captureBytes,
        adminTokenConfigured: Boolean(settings.adminToken),
        upstreamProxyConfigured: Boolean(proxyUrl),
      },
      providers: store.getProvidersPublic(),
      models: store.getModels(),
      stats: usage.summary(),
      devices: usage.deviceSummary(),
      logs: events.getRecent(250),
    };
  }

  function recordAdminFailure(pathname, status, error) {
    const entry = usage.record({
      kind: "admin",
      routeId: "-",
      model: "-",
      providerId: "admin",
      providerName: "Control",
      method: "POST",
      path: pathname,
      status,
      latencyMs: 0,
      requestBytes: 0,
      responseBytes: 0,
      error,
    });
    events.log("error", `${pathname}: ${error}`, { requestId: entry.id });
    return entry;
  }

  async function handleDiscovery(req, res, providerId) {
    const provider = store.getProviderInternal(providerId);
    if (!provider) return sendError(res, 404, `Provider not found: ${providerId}`);

    const started = Date.now();
    let response;
    try {
      response = await fetchUpstream(`${provider.baseUrl}/models`, {
        method: "GET",
        headers: providerHeaders(provider),
        signal: AbortSignal.timeout(25_000),
      }, proxyUrl);
    } catch (error) {
      recordAdminFailure(
        req.url || "/api/discover",
        502,
        `Discovery failed: ${error.message}`,
      );
      return sendError(res, 502, `Could not reach ${provider.name}: ${error.message}`);
    }

    const text = await response.text();
    let payload;
    try {
      payload = JSON.parse(text);
    } catch {
      payload = text;
    }
    const models = parseDiscoveredModels(payload);
    const entry = usage.record({
      kind: "discovery",
      routeId: "-",
      model: "-",
      providerId: provider.id,
      providerName: provider.name,
      method: "GET",
      path: `/admin/providers/${provider.id}/discover`,
      status: response.status,
      latencyMs: Date.now() - started,
      requestBytes: 0,
      responseBytes: Buffer.byteLength(text),
      tokens: undefined,
      error: response.ok ? null : text.slice(0, 500),
    });

    events.log(
      response.ok ? "info" : "error",
      `模型发现 ${provider.name}: ${models.length} 个模型`,
      { requestId: entry.id, providerId: provider.id },
    );

    if (!response.ok) {
      return sendError(
        res,
        response.status,
        `Provider returned HTTP ${response.status}`,
        { detail: text.slice(0, 1_000) },
      );
    }
    return sendJson(res, 200, {
      ok: true,
      providerId: provider.id,
      models,
      count: models.length,
    });
  }

  async function handleTest(req, res, providerId) {
    const provider = store.getProviderInternal(providerId);
    if (!provider) return sendError(res, 404, `Provider not found: ${providerId}`);

    const body = await readJsonBody(req, maxBodyBytes);
    const routeId = body.routeId || provider.models[0]?.routeId;
    const model = provider.models.find((item) => item.routeId === routeId);
    if (!model) return sendError(res, 400, `Model not found: ${routeId}`);

    const reasoningEffort = body.reasoningEffort
      ? String(body.reasoningEffort)
      : model.defaultReasoningLevel;
    if (
      reasoningEffort &&
      !model.reasoningLevels.includes(reasoningEffort)
    ) {
      return sendError(
        res,
        400,
        `Reasoning effort '${reasoningEffort}' is not enabled for ${model.routeId}.`,
      );
    }

    const formats =
      provider.apiFormat === "auto"
        ? ["responses", "chat", "anthropic"]
        : [provider.apiFormat];
    const attempts = [];
    let chosen = null;
    let transportError = null;

    for (const format of formats) {
      const test = modelTestRequest(provider, model, reasoningEffort, format);
      const requestText = JSON.stringify(test.body);
      const headers = providerHeaders(provider);
      if (format === "anthropic" && !headers["anthropic-version"]) {
        headers["anthropic-version"] = DEFAULT_ANTHROPIC_VERSION;
      }
      const started = Date.now();

      let response;
      try {
        response = await fetchUpstream(`${provider.baseUrl}${test.path}`, {
          method: "POST",
          headers,
          body: requestText,
          signal: AbortSignal.timeout(75_000),
        }, proxyUrl);
      } catch (error) {
        transportError = error;
        continue;
      }

      const responseText = await response.text();
      const contentType = response.headers.get("content-type") || "";
      const tokens = extractUsage(responseText, contentType);
      const latencyMs = Date.now() - started;
      const entry = usage.record({
        kind: "test",
        routeId: model.routeId,
        model: model.upstreamId,
        providerId: provider.id,
        providerName: provider.name,
        method: "POST",
        path: `/admin/providers/${provider.id}/test`,
        status: response.status,
        latencyMs,
        requestBytes: Buffer.byteLength(requestText),
        responseBytes: Buffer.byteLength(responseText),
        stream: false,
        tokens,
        apiFormat: format,
        error: response.ok ? null : responseText.slice(0, 500),
      });
      events.log(
        response.ok ? "success" : "error",
        `${provider.name} / ${model.routeId} 测试 ${response.status}${
          provider.apiFormat === "auto" ? ` (${format})` : ""
        }`,
        {
          requestId: entry.id,
          providerId: provider.id,
          routeId: model.routeId,
          latencyMs,
          reasoningEffort,
          tokens,
          apiFormat: format,
        },
      );

      const result = {
        ok: response.ok,
        status: response.status,
        providerId: provider.id,
        routeId: model.routeId,
        upstreamId: model.upstreamId,
        apiFormat: format,
        latencyMs,
        tokens,
        preview: extractPreview(responseText, contentType),
        error: response.ok ? null : responseText.slice(0, 1_500),
      };
      attempts.push({
        apiFormat: format,
        ok: result.ok,
        status: result.status,
        latencyMs: result.latencyMs,
        error: result.error,
      });
      if (result.ok) {
        chosen = result;
        break;
      }
      chosen ||= result;
    }

    if (!chosen) {
      const message = transportError?.message || "no response";
      recordAdminFailure(
        `/admin/providers/${provider.id}/test`,
        502,
        `Provider test failed: ${message}`,
      );
      return sendError(res, 502, `Could not reach ${provider.name}: ${message}`);
    }

    return sendJson(res, 200, {
      ...chosen,
      ...(provider.apiFormat === "auto" ? { attempts } : {}),
    });
  }

  async function handleAdmin(req, res, pathname) {
    if (req.method === "GET" && pathname === "/api/device-log") {
      const url = new URL(req.url || "/", `http://${host}`);
      return sendJson(res, 200, {
        entries: usage.deviceLog({
          deviceId: url.searchParams.get("deviceId") || "",
          limit: Number(url.searchParams.get("limit") || 300),
        }),
        recorded: lanController.status
          ? (await lanController.status()).configured.deviceLoggingEnabled
          : true,
      });
    }

    if (req.method === "GET" && pathname === "/api/lan/status") {
      return sendJson(res, 200, await lanController.status());
    }
    if (req.method === "POST" && pathname === "/api/lan/start") {
      try {
        return sendJson(res, 200, await lanController.start());
      } catch (error) {
        return sendError(res, 500, error.message);
      }
    }
    if (req.method === "POST" && pathname === "/api/lan/stop") {
      try {
        return sendJson(res, 200, await lanController.stop());
      } catch (error) {
        return sendError(res, 409, error.message);
      }
    }
    if (req.method === "POST" && pathname === "/api/lan/restart") {
      try {
        return sendJson(res, 200, await lanController.restart());
      } catch (error) {
        return sendError(res, 500, error.message);
      }
    }
    if (req.method === "PUT" && pathname === "/api/lan/settings") {
      try {
        const body = await readJsonBody(req, maxBodyBytes);
        lanController.updateSettings(body);
        let result = await lanController.status();
        if (body.autoStart === true && !result.running) {
          result = await lanController.start();
        }
        events.log("success", "LAN 联网设置已更新");
        return sendJson(res, 200, result);
      } catch (error) {
        return sendError(res, 400, error.message);
      }
    }
    if (req.method === "POST" && pathname === "/api/lan/keys") {
      try {
        const body = await readJsonBody(req, maxBodyBytes);
        const created = lanController.createKey(body.label || "external-device");
        events.log("success", `已创建外连 Key ${created.key.masked}`, {
          keyId: created.key.id,
        });
        return sendJson(res, 201, created);
      } catch (error) {
        return sendError(res, 400, error.message);
      }
    }
    const lanKeyRoute = pathname.match(/^\/api\/lan\/keys\/([^/]+)$/);
    if (req.method === "DELETE" && lanKeyRoute) {
      try {
        lanController.revokeKey(decodeURIComponent(lanKeyRoute[1]));
        return sendJson(res, 200, { ok: true });
      } catch (error) {
        return sendError(res, 404, error.message);
      }
    }

    if (req.method === "GET" && pathname === "/api/state") {
      return sendJson(res, 200, statePayload());
    }

    if (req.method === "GET" && pathname === "/api/logs") {
      const url = new URL(req.url || "/", `http://${host}`);
      const limit = Number(url.searchParams.get("limit") || 250);
      return sendJson(res, 200, { logs: events.getRecent(limit) });
    }

    if (req.method === "GET" && pathname === "/api/events") {
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      });
      events.subscribe(res);
      req.on("close", () => events.unsubscribe(res));
      return;
    }

    if (req.method === "GET" && pathname === "/api/export") {
      return sendJson(res, 200, {
        version: 1,
        settings: statePayload().settings,
        providers: store.getProvidersPublic(),
        models: store.getModels(),
        exportedAt: nowIso(),
      });
    }

    if (req.method === "POST" && pathname === "/api/providers") {
      const body = await readJsonBody(req, maxBodyBytes);
      try {
        const provider = store.addProvider(body);
        refreshCatalog();
        events.log("success", `已添加供应商 ${provider.name}`, {
          providerId: provider.id,
        });
        return sendJson(res, 201, {
          ok: true,
          provider: store
            .getProvidersPublic()
            .find((item) => item.id === provider.id),
          models: store.getModels(),
        });
      } catch (error) {
        return sendError(res, 400, error.message);
      }
    }

    const providerRoute = pathname.match(/^\/api\/providers\/([^/]+)$/);
    if (providerRoute) {
      const providerId = decodeURIComponent(providerRoute[1]);
      if (req.method === "PUT") {
        const body = await readJsonBody(req, maxBodyBytes);
        try {
          const provider = store.updateProvider(providerId, body);
          refreshCatalog();
          events.log("success", `已更新供应商 ${provider.name}`, {
            providerId: provider.id,
          });
          return sendJson(res, 200, {
            ok: true,
            provider: store
              .getProvidersPublic()
              .find((item) => item.id === provider.id),
            models: store.getModels(),
          });
        } catch (error) {
          return sendError(res, 400, error.message);
        }
      }
      if (req.method === "DELETE") {
        try {
          const provider = store.deleteProvider(providerId);
          refreshCatalog();
          events.log("warn", `已删除供应商 ${provider.name}`, {
            providerId: provider.id,
          });
          return sendJson(res, 200, { ok: true, deleted: provider.id });
        } catch (error) {
          return sendError(res, 400, error.message);
        }
      }
    }

    const discoverRoute = pathname.match(
      /^\/api\/providers\/([^/]+)\/discover$/,
    );
    if (req.method === "POST" && discoverRoute) {
      return handleDiscovery(
        req,
        res,
        decodeURIComponent(discoverRoute[1]),
      );
    }

    const testRoute = pathname.match(/^\/api\/providers\/([^/]+)\/test$/);
    if (req.method === "POST" && testRoute) {
      return handleTest(req, res, decodeURIComponent(testRoute[1]));
    }

    const modelsRoute = pathname.match(
      /^\/api\/providers\/([^/]+)\/models(?:\/([^/]+))?$/,
    );
    if (modelsRoute) {
      const providerId = decodeURIComponent(modelsRoute[1]);
      const routeId = modelsRoute[2]
        ? decodeURIComponent(modelsRoute[2])
        : null;
      if (req.method === "POST" && !routeId) {
        const body = await readJsonBody(req, maxBodyBytes);
        try {
          const model = store.upsertModel(providerId, body);
          refreshCatalog();
          events.log("success", `已添加模型 ${model.routeId}`, {
            providerId,
            routeId: model.routeId,
          });
          return sendJson(res, 201, { ok: true, model });
        } catch (error) {
          return sendError(res, 400, error.message);
        }
      }
      if (req.method === "PUT" && routeId) {
        const body = await readJsonBody(req, maxBodyBytes);
        try {
          const model = store.upsertModel(providerId, body, routeId);
          refreshCatalog();
          events.log("success", `已更新模型 ${model.routeId}`, {
            providerId,
            routeId: model.routeId,
          });
          return sendJson(res, 200, { ok: true, model });
        } catch (error) {
          return sendError(res, 400, error.message);
        }
      }
      if (req.method === "DELETE" && routeId) {
        try {
          const model = store.deleteModel(providerId, routeId);
          refreshCatalog();
          events.log("warn", `已删除模型 ${model.routeId}`, {
            providerId,
            routeId,
          });
          return sendJson(res, 200, { ok: true, deleted: routeId });
        } catch (error) {
          return sendError(res, 400, error.message);
        }
      }
    }

    return sendError(res, 404, `Unknown control API route: ${pathname}`);
  }

  async function handleProxy(req, res, pathname) {
    const device = decodeDeviceContext(req.headers[LAN_DEVICE_HEADER]);
    let bodyBuffer;
    try {
      bodyBuffer = await readBody(req, maxBodyBytes);
    } catch (error) {
      return sendJson(res, 413, {
        error: { type: "request_too_large", message: error.message },
      });
    }

    let payload;
    try {
      payload = JSON.parse(bodyBuffer.toString("utf8"));
    } catch {
      return sendJson(res, 400, {
        error: {
          type: "invalid_request_error",
          message: "Request body must be valid JSON.",
        },
      });
    }

    const routeId = payload?.model;
    let resolved;
    try {
      resolved = store.resolveModel(routeId);
    } catch (error) {
      return sendJson(res, 400, {
        error: { type: "invalid_request_error", message: error.message },
      });
    }
    if (!resolved) {
      return sendJson(res, 400, {
        error: {
          type: "invalid_request_error",
          message: `Unknown model '${routeId}'.`,
          supported_models: store.getModels().map((model) => model.routeId),
        },
      });
    }

    const { provider, model } = resolved;
    if (!provider.enabled) {
      return sendJson(res, 503, {
        error: { type: "provider_disabled", message: `${provider.name} is disabled.` },
      });
    }

    const requestFormat = formatForEndpoint(pathname);
    const effectiveFormat =
      provider.apiFormat === "auto" ? requestFormat : provider.apiFormat;
    const requiredPath = endpointForFormat(effectiveFormat);
    if (pathname.replace(/^\/v1/, "") !== requiredPath) {
      const formatLabel =
        provider.apiFormat === "anthropic"
          ? "Anthropic Messages"
          : provider.apiFormat === "responses"
            ? "Responses"
            : "Chat Completions";
      return sendJson(res, 409, {
        error: {
          type: "provider_format_mismatch",
          message:
            provider.apiFormat === "chat"
              ? `Model ${model.routeId} uses the Chat Completions provider format. Call /v1/chat/completions, or configure this provider as Responses format for Codex.`
              : `Model ${model.routeId} uses the ${formatLabel} provider format. Call /v1${requiredPath}.`,
        },
      });
    }

    const apiKey = providerKey(provider);
    if (
      (provider.authType === "bearer" || provider.authType === "x-api-key") &&
      !apiKey
    ) {
      return sendJson(res, 503, {
        error: {
          type: "provider_auth_missing",
          message: `${provider.name} has no API key configured.`,
        },
      });
    }

    const prepared = prepareResponsesPayload(payload, {
      routeId: model.routeId,
      providerId: provider.id,
      upstreamId: model.upstreamId,
      apiFormat: effectiveFormat,
    });
    payload = prepared.payload;
    const compat = prepared.meta;

    payload.model = model.upstreamId;
    bodyBuffer = Buffer.from(JSON.stringify(payload));
    const requestId = crypto.randomUUID();
    const requestStarted = Date.now();
    const headers = copyRequestHeaders(req);
    headers["content-type"] = "application/json";
    headers["user-agent"] = `codex-model-router/${VERSION}`;
    if (effectiveFormat === "anthropic" && !headers["anthropic-version"]) {
      headers["anthropic-version"] = DEFAULT_ANTHROPIC_VERSION;
    }
    Object.assign(headers, buildAuthHeaders(provider, apiKey));

    events.log("info", `${model.routeId} → ${provider.name}`, {
      requestId,
      routeId: model.routeId,
      providerId: provider.id,
      stream: Boolean(payload.stream),
      apiFormat: effectiveFormat,
    });

    const abortController = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) abortController.abort();
    });

    let upstream;
    try {
      upstream = await fetchUpstream(
        `${provider.baseUrl}${endpointForFormat(effectiveFormat)}`,
        {
          method: "POST",
          headers,
          body: bodyBuffer,
          signal: abortController.signal,
        },
        proxyUrl,
      );
    } catch (error) {
      const latencyMs = Date.now() - requestStarted;
      usage.record({
        requestId,
        kind: "inference",
        routeId: model.routeId,
        model: model.upstreamId,
        providerId: provider.id,
        providerName: provider.name,
        method: "POST",
        path: pathname,
        status: 502,
        latencyMs,
        requestBytes: bodyBuffer.length,
        responseBytes: 0,
        stream: Boolean(payload.stream),
        apiFormat: effectiveFormat,
        error: error.message,
      }, { device });
      events.log("error", `${model.routeId} → ${provider.name}: ${error.message}`, {
        requestId,
        routeId: model.routeId,
        providerId: provider.id,
        apiFormat: effectiveFormat,
      });
      if (!res.headersSent) {
        return sendJson(res, 502, {
          error: {
            type: "router_upstream_error",
            message: `Could not reach ${provider.name}: ${error.message}`,
          },
        });
      }
      return;
    }

    res.writeHead(upstream.status, copyResponseHeaders(upstream));
    const capture = createCaptureTransform(captureBytes);
    const contentType = upstream.headers.get("content-type") || "";
    const responseTransform = compat.adaptedToolSearch
      ? createToolSearchResponseTransform({
          eventStream: contentType.includes("text/event-stream"),
          specialTools: prepared.context.specialTools,
        })
      : null;
    let streamError;
    try {
      if (upstream.body) {
        const source =
          upstream.body instanceof Readable
            ? upstream.body
            : Readable.fromWeb(upstream.body);
        const transforms = responseTransform
          ? [capture.transform, responseTransform, res]
          : [capture.transform, res];
        await pipeline(
          source,
          ...transforms,
        );
      } else {
        res.end();
      }
    } catch (error) {
      streamError = error;
      if (!abortController.signal.aborted) {
        events.log("error", `${model.routeId} 响应流中断: ${error.message}`, {
          requestId,
          routeId: model.routeId,
          providerId: provider.id,
        });
      }
    }

    const responseText = capture.getText();
    const tokens = extractUsage(responseText, contentType);
    const latencyMs = Date.now() - requestStarted;
    const finalStatus = streamError && upstream.status < 400 ? 499 : upstream.status;
    const entry = usage.record({
      requestId,
      kind: "inference",
      routeId: model.routeId,
      model: model.upstreamId,
      providerId: provider.id,
      providerName: provider.name,
      method: "POST",
      path: pathname,
      status: finalStatus,
      latencyMs,
      requestBytes: bodyBuffer.length,
      responseBytes: capture.getBytes(),
      stream: Boolean(payload.stream),
      tokens,
      apiFormat: effectiveFormat,
      providerApiFormat: provider.apiFormat,
      error: streamError?.message || null,
      compat,
      responseId:
        extractPreview(responseText, contentType).slice(0, 0) || undefined,
    }, { device });

    events.log(
      finalStatus >= 200 && finalStatus < 300 ? "success" : "error",
      `${model.routeId} ${finalStatus} · ${latencyMs}ms · ${
        tokens?.totalTokens ?? "未上报"
      } tokens`,
      {
        requestId,
        usageId: entry.id,
        routeId: model.routeId,
        providerId: provider.id,
        status: finalStatus,
        latencyMs,
        tokens,
        responseBytes: capture.getBytes(),
        apiFormat: effectiveFormat,
        providerApiFormat: provider.apiFormat,
      },
    );
  }

  async function handleImageProxy(req, res, pathname) {
    const device = decodeDeviceContext(req.headers[LAN_DEVICE_HEADER]);
    let inputBuffer;
    try {
      inputBuffer = await readBody(req, imageMaxBodyBytes);
    } catch (error) {
      return sendJson(res, 413, {
        error: { type: "request_too_large", message: error.message },
      });
    }

    const isEdit = pathname === "/v1/images/edits";
    const contentType = String(req.headers["content-type"] || "");
    let modelId;
    let payload;
    let multipartModel;

    if (isEdit) {
      if (!contentType.toLowerCase().startsWith("multipart/form-data")) {
        return sendJson(res, 415, {
          error: {
            type: "unsupported_media_type",
            message: "Image edits require multipart/form-data.",
          },
        });
      }
      multipartModel = extractMultipartModelField(inputBuffer, contentType);
      modelId =
        multipartModel?.value ||
        new URL(req.url || "/", `http://${host}`).searchParams.get("model");
    } else {
      try {
        payload = JSON.parse(inputBuffer.toString("utf8"));
        modelId = payload?.model;
      } catch {
        return sendJson(res, 400, {
          error: {
            type: "invalid_request_error",
            message: "Image generation requests require a JSON body with a model.",
          },
        });
      }
    }

    if (!modelId) {
      return sendJson(res, 400, {
        error: {
          type: "invalid_request_error",
          message: isEdit
            ? "Multipart field 'model' is required."
            : "Field 'model' is required.",
        },
      });
    }

    let resolved;
    try {
      resolved = store.resolveModel(modelId);
    } catch (error) {
      return sendJson(res, 400, {
        error: { type: "invalid_request_error", message: error.message },
      });
    }
    if (!resolved) {
      return sendJson(res, 400, {
        error: {
          type: "invalid_request_error",
          message: `Unknown image model '${modelId}'.`,
          supported_models: store
            .getModels()
            .filter((model) =>
              model.capabilities?.some((item) =>
                item.startsWith("image_"),
              ),
            )
            .map((model) => model.routeId),
        },
      });
    }

    const { provider, model } = resolved;
    const requiredCapability = isEdit ? "image_edit" : "image_generation";
    if (!model.capabilities?.includes(requiredCapability)) {
      return sendJson(res, 400, {
        error: {
          type: "model_capability_missing",
          message: `${model.routeId} does not declare ${requiredCapability}. Enable it in the model editor first.`,
        },
      });
    }

    const apiKey = providerKey(provider);
    if (
      (provider.authType === "bearer" || provider.authType === "x-api-key") &&
      !apiKey
    ) {
      return sendJson(res, 503, {
        error: {
          type: "provider_auth_missing",
          message: `${provider.name} has no API key configured.`,
        },
      });
    }

    let requestBody = inputBuffer;
    if (isEdit) {
      if (multipartModel && multipartModel.value !== model.upstreamId) {
        requestBody = replaceBufferRange(
          inputBuffer,
          multipartModel.valueStart,
          multipartModel.valueEnd,
          model.upstreamId,
        );
      }
    } else {
      payload.model = model.upstreamId;
      requestBody = Buffer.from(JSON.stringify(payload));
    }

    const headers = copyRequestHeaders(req);
    headers["user-agent"] = `codex-model-router/${VERSION}`;
    Object.assign(headers, buildAuthHeaders(provider, apiKey));
    const upstreamPath = isEdit ? "/images/edits" : "/images/generations";
    const requestId = crypto.randomUUID();
    const requestStarted = Date.now();

    events.log(
      "info",
      `${isEdit ? "图片编辑" : "图片生成"} ${model.routeId} → ${provider.name}`,
      { requestId, routeId: model.routeId, providerId: provider.id },
    );

    const abortController = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) abortController.abort();
    });

    let upstream;
    try {
      upstream = await fetchUpstream(
        `${provider.baseUrl}${upstreamPath}`,
        {
          method: "POST",
          headers,
          body: requestBody,
          signal: abortController.signal,
        },
        proxyUrl,
      );
    } catch (error) {
      const latencyMs = Date.now() - requestStarted;
      usage.record({
        requestId,
        kind: isEdit ? "image_edit" : "image_generation",
        routeId: model.routeId,
        model: model.upstreamId,
        providerId: provider.id,
        providerName: provider.name,
        method: "POST",
        path: pathname,
        status: 502,
        latencyMs,
        requestBytes: requestBody.length,
        responseBytes: 0,
        error: error.message,
      }, { device });
      events.log("error", `${model.routeId} 图片请求失败：${error.message}`, {
        requestId,
        routeId: model.routeId,
        providerId: provider.id,
      });
      if (!res.headersSent) {
        sendJson(res, 502, {
          error: {
            type: "router_upstream_error",
            message: `Could not reach ${provider.name}: ${error.message}`,
          },
        });
      }
      return;
    }

    res.writeHead(upstream.status, copyResponseHeaders(upstream));
    const capture = createCaptureTransform(captureBytes);
    let streamError;
    try {
      if (upstream.body) {
        await pipeline(
          upstream.body instanceof Readable
            ? upstream.body
            : Readable.fromWeb(upstream.body),
          capture.transform,
          res,
        );
      } else {
        res.end();
      }
    } catch (error) {
      streamError = error;
    }

    const responseText = capture.getText();
    const responseType = upstream.headers.get("content-type") || "";
    const tokens = extractUsage(responseText, responseType);
    const latencyMs = Date.now() - requestStarted;
    const finalStatus = streamError && upstream.status < 400 ? 499 : upstream.status;
    const entry = usage.record({
      requestId,
      kind: isEdit ? "image_edit" : "image_generation",
      routeId: model.routeId,
      model: model.upstreamId,
      providerId: provider.id,
      providerName: provider.name,
      method: "POST",
      path: pathname,
      status: finalStatus,
      latencyMs,
      requestBytes: requestBody.length,
      responseBytes: capture.getBytes(),
      tokens,
      error: streamError?.message || null,
    }, { device });
    events.log(
      finalStatus >= 200 && finalStatus < 300 ? "success" : "error",
      `${isEdit ? "图片编辑" : "图片生成"} ${model.routeId} ${finalStatus} · ${latencyMs}ms · ${formatBytesForLog(capture.getBytes())}`,
      {
        requestId,
        usageId: entry.id,
        routeId: model.routeId,
        providerId: provider.id,
        status: finalStatus,
        latencyMs,
        tokens,
        responseBytes: capture.getBytes(),
      },
    );
  }

  const server = http.createServer(async (req, res) => {
    res.setHeader("access-control-allow-origin", "*");
    res.setHeader(
      "access-control-allow-headers",
      "authorization, content-type, openai-beta, x-admin-token, x-api-key, anthropic-version, anthropic-beta, anthropic-dangerous-direct-browser-access",
    );
    res.setHeader("access-control-allow-methods", "GET, POST, PUT, DELETE, OPTIONS");

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || "/", `http://${host}:${port}`);
    const pathname = url.pathname;

    try {
      if (pathname.startsWith("/api/")) {
        const device = decodeDeviceContext(req.headers[LAN_DEVICE_HEADER]);
        if (device) usage.touchDevice(device);
        await handleAdmin(req, res, pathname);
        return;
      }

      if (req.method === "GET" && pathname === "/healthz") {
        return sendJson(res, 200, statePayload());
      }

      if (req.method === "GET" && pathname === "/v1/models") {
        const data = store
          .getModels()
          .map((model) => publicModel(model, createdAt));
        return sendJson(res, 200, { object: "list", data, models: data });
      }

      if (
        req.method === "POST" &&
        (pathname === "/v1/responses" ||
          pathname === "/v1/chat/completions" ||
          pathname === "/v1/messages")
      ) {
        await handleProxy(req, res, pathname);
        return;
      }

      if (
        req.method === "POST" &&
        (pathname === "/v1/images/generations" ||
          pathname === "/v1/images/edits")
      ) {
        await handleImageProxy(req, res, pathname);
        return;
      }

      if (
        pathname === "/v1/responses" ||
        pathname === "/v1/chat/completions" ||
        pathname === "/v1/messages" ||
        pathname === "/v1/images/generations" ||
        pathname === "/v1/images/edits"
      ) {
        return sendJson(res, 405, {
          error: { type: "method_not_allowed", message: "Use POST." },
        });
      }

      if (req.method === "GET") {
        await serveStatic(req, res, publicDir, pathname);
        return;
      }

      return sendJson(res, 404, { error: "Not found." });
    } catch (error) {
      events.log("error", `Unhandled request error: ${error.message}`);
      if (!res.headersSent) {
        sendJson(res, 500, {
          error: { type: "router_internal_error", message: error.message },
        });
      } else {
        res.end();
      }
    }
  });

  server.requestTimeout = 0;
  server.headersTimeout = 65_000;
  server.keepAliveTimeout = 5_000;
  server.routerContext = {
    store,
    usage,
    events,
    settings,
    catalogPath,
    configPath,
    publicDir,
    syncCatalog: refreshCatalog,
    lanController,
  };
  return server;
}

export function startRouter(options = {}) {
  const server = createRouterServer(options);
  const lanController = server.routerContext.lanController;
  const { settings } = server.routerContext;
  const host = options.host || process.env.ROUTER_HOST || settings.host;
  const port = Number(
    options.port ?? process.env.ROUTER_PORT ?? settings.port ?? 8920,
  );

  server.listen(port, host, () => {
    const address = server.address();
    const url = `http://${address.address}:${address.port}`;
    process.stdout.write(
      `${JSON.stringify({
        time: nowIso(),
        event: "router_started",
        version: VERSION,
        address: url,
        controlUrl: `${url}/`,
        configPath: server.routerContext.configPath,
        catalogPath: server.routerContext.catalogPath,
        models: server.routerContext.store
          .getModels()
          .map((model) => model.routeId),
      })}\n`,
    );
    Promise.resolve(lanController.autoStart()).catch((error) => {
      process.stderr.write(
        `${JSON.stringify({
          time: nowIso(),
          event: "lan_autostart_error",
          message: error.message,
        })}\n`,
      );
    });
  });

  server.on("error", (error) => {
    process.stderr.write(
      `${JSON.stringify({
        time: nowIso(),
        event: "server_error",
        code: error.code,
        message: error.message,
      })}\n`,
    );
    process.exitCode = 1;
  });

  const shutdown = (signal) => {
    process.stdout.write(
      `${JSON.stringify({ time: nowIso(), event: "shutdown", signal })}\n`,
    );
    server.routerContext.events.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(1), 5_000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  return server;
}

const entryPath = process.argv[1]
  ? pathToFileURL(path.resolve(process.argv[1])).href
  : "";
if (import.meta.url === entryPath) {
  startRouter();
}
