import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { pathToFileURL } from "node:url";

const VERSION = "0.1.0";
const DEFAULT_MAX_BODY_BYTES = 25 * 1024 * 1024;

export const DEFAULT_MODELS = [
  {
    id: "deepseek-flash",
    displayName: "DeepSeek-Flash",
    provider: "deepseek",
    upstreamModel: "deepseek-flash",
    contextWindow: 1_048_576,
    inputModalities: ["text", "image"],
  },
  {
    id: "deepseek-v4-pro",
    displayName: "DeepSeek-V4-Pro",
    provider: "deepseek",
    upstreamModel: "deepseek-v4-pro",
    contextWindow: 1_048_576,
    inputModalities: ["text"],
  },
  {
    id: "qwen4-35b-a3b-basalt",
    displayName: "Qwen4-35B-A3B (Local)",
    provider: "qwen",
    upstreamModel: "qwen4-35b-a3b-basalt",
    contextWindow: 524_288,
    inputModalities: ["text", "image"],
  },
];

function normalizeBaseUrl(value) {
  return String(value || "").trim().replace(/\/+$/, "");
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

function readRequestBody(req, limitBytes) {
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

function parseBearerToken(configText, providerId) {
  const marker = `[model_providers.${providerId}]`;
  const markerIndex = configText.indexOf(marker);
  if (markerIndex < 0) return undefined;

  const contentStart = configText.indexOf("\n", markerIndex);
  if (contentStart < 0) return undefined;

  const remaining = configText.slice(contentStart + 1);
  const nextTable = remaining.search(/^\s*\[/m);
  const section =
    nextTable >= 0 ? remaining.slice(0, nextTable) : remaining;
  return section.match(
    /^\s*experimental_bearer_token\s*=\s*["']([^"']+)["']\s*$/m,
  )?.[1];
}

export function loadDeepSeekApiKey({
  env = process.env,
  codexConfigPath = path.join(
    env.USERPROFILE || os.homedir(),
    ".codex",
    "config.toml",
  ),
} = {}) {
  if (env.DEEPSEEK_API_KEY?.trim()) {
    return env.DEEPSEEK_API_KEY.trim();
  }

  if (env.DEEPSEEK_API_KEY_FILE) {
    try {
      const fileValue = fs.readFileSync(env.DEEPSEEK_API_KEY_FILE, "utf8").trim();
      if (fileValue) return fileValue;
    } catch {
      // The health endpoint will report that DeepSeek is not configured.
    }
  }

  try {
    return parseBearerToken(
      fs.readFileSync(codexConfigPath, "utf8"),
      "deepseek",
    );
  } catch {
    return undefined;
  }
}

function copyRequestHeaders(req) {
  const headers = {};
  const allowed = [
    "accept",
    "content-type",
    "openai-beta",
    "openai-organization",
    "openai-project",
    "originator",
    "session_id",
    "conversation_id",
    "user-agent",
  ];

  for (const name of allowed) {
    if (req.headers[name]) headers[name] = req.headers[name];
  }
  return headers;
}

function copyResponseHeaders(upstream) {
  const headers = {};
  const allowed = [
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

  for (const name of allowed) {
    const value = upstream.headers.get(name);
    if (value) headers[name] = value;
  }
  return headers;
}

function getModelDefinition(modelId, models) {
  return models.find((model) => model.id === modelId);
}

function getProviderConfig(model, config) {
  if (model.provider === "deepseek") {
    return {
      name: "deepseek",
      baseUrl: config.deepseekBaseUrl,
      apiKey: config.deepseekApiKey,
    };
  }

  if (model.provider === "qwen") {
    return {
      name: "qwen",
      baseUrl: config.qwenBaseUrl,
      apiKey: undefined,
    };
  }

  throw new Error(`Unknown model provider: ${model.provider}`);
}

function publicModel(model, created) {
  return {
    id: model.id,
    object: "model",
    created,
    owned_by: model.provider,
    display_name: model.displayName,
    meta: {
      n_ctx: model.contextWindow,
      input_modalities: model.inputModalities,
    },
  };
}

function logRequest(entry) {
  process.stdout.write(`${JSON.stringify(entry)}\n`);
}

export function createRouterServer(options = {}) {
  const env = options.env || process.env;
  const config = {
    host: options.host || env.ROUTER_HOST || "127.0.0.1",
    port: Number(options.port ?? env.ROUTER_PORT ?? 8891),
    deepseekBaseUrl: normalizeBaseUrl(
      options.deepseekBaseUrl ||
        env.DEEPSEEK_BASE_URL ||
        "https://api.deepseek.com/v1",
    ),
    qwenBaseUrl: normalizeBaseUrl(
      options.qwenBaseUrl ||
        env.QWEN_BASE_URL ||
        "http://127.0.0.1:8890/v1",
    ),
    deepseekApiKey:
      options.deepseekApiKey ??
      loadDeepSeekApiKey({
        env,
        codexConfigPath: options.codexConfigPath,
      }),
    models: options.models || DEFAULT_MODELS,
    maxBodyBytes: options.maxBodyBytes || DEFAULT_MAX_BODY_BYTES,
  };

  const createdAt = Math.floor(Date.now() / 1000);
  const startedAt = Date.now();

  const server = http.createServer(async (req, res) => {
    const requestStartedAt = Date.now();
    const requestUrl = new URL(req.url || "/", `http://${config.host}`);
    const pathname = requestUrl.pathname;

    res.setHeader("access-control-allow-origin", "*");
    res.setHeader(
      "access-control-allow-headers",
      "authorization, content-type, openai-beta",
    );
    res.setHeader(
      "access-control-allow-methods",
      "GET, POST, OPTIONS",
    );

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === "GET" && pathname === "/healthz") {
      sendJson(res, 200, {
        ok: true,
        service: "codex-model-router",
        version: VERSION,
        uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
        deepseekConfigured: Boolean(config.deepseekApiKey),
        deepseekBaseUrl: config.deepseekBaseUrl,
        qwenBaseUrl: config.qwenBaseUrl,
        models: config.models.map((model) => ({
          id: model.id,
          provider: model.provider,
        })),
      });
      return;
    }

    if (req.method === "GET" && pathname === "/v1/models") {
      const data = config.models.map((model) => publicModel(model, createdAt));
      sendJson(res, 200, { object: "list", data, models: data });
      return;
    }

    const supportedPostPaths = new Set([
      "/v1/responses",
      "/v1/chat/completions",
    ]);

    if (req.method === "POST" && supportedPostPaths.has(pathname)) {
      let bodyBuffer;
      try {
        bodyBuffer = await readRequestBody(req, config.maxBodyBytes);
      } catch (error) {
        if (!res.headersSent) {
          sendJson(res, 413, {
            error: {
              type: "request_too_large",
              message: error.message,
            },
          });
        }
        return;
      }

      let payload;
      try {
        payload = JSON.parse(bodyBuffer.toString("utf8"));
      } catch {
        sendJson(res, 400, {
          error: {
            type: "invalid_request_error",
            message: "Request body must be valid JSON.",
          },
        });
        return;
      }

      const modelId = payload?.model;
      const model = getModelDefinition(modelId, config.models);
      if (!model) {
        sendJson(res, 400, {
          error: {
            type: "invalid_request_error",
            message: `Unknown model '${modelId}'.`,
            supported_models: config.models.map((item) => item.id),
          },
        });
        return;
      }

      const provider = getProviderConfig(model, config);
      if (provider.name === "deepseek" && !provider.apiKey) {
        sendJson(res, 503, {
          error: {
            type: "router_upstream_error",
            message:
              "DeepSeek API key is not configured. Set DEEPSEEK_API_KEY or add it to ~/.codex/config.toml.",
          },
        });
        return;
      }

      if (model.upstreamModel !== modelId) {
        payload.model = model.upstreamModel;
        bodyBuffer = Buffer.from(JSON.stringify(payload));
      }

      const headers = copyRequestHeaders(req);
      headers["content-type"] = "application/json";
      headers["user-agent"] = `codex-model-router/${VERSION}`;
      if (provider.apiKey) {
        headers.authorization = `Bearer ${provider.apiKey}`;
      }

      const upstreamPath = pathname.endsWith("/responses")
        ? "/responses"
        : "/chat/completions";
      const upstreamUrl = `${provider.baseUrl}${upstreamPath}`;
      const abortController = new AbortController();

      res.on("close", () => {
        if (!res.writableEnded) abortController.abort();
      });

      let upstream;
      try {
        upstream = await fetch(upstreamUrl, {
          method: "POST",
          headers,
          body: bodyBuffer,
          signal: abortController.signal,
        });
      } catch (error) {
        if (!res.headersSent && !abortController.signal.aborted) {
          sendJson(res, 502, {
            error: {
              type: "router_upstream_error",
              message: `Could not reach ${provider.name}: ${error.message}`,
            },
          });
        }
        logRequest({
          time: new Date().toISOString(),
          model: modelId,
          provider: provider.name,
          status: 502,
          latency_ms: Date.now() - requestStartedAt,
          error: error.name,
        });
        return;
      }

      res.writeHead(upstream.status, copyResponseHeaders(upstream));

      try {
        if (upstream.body) {
          await pipeline(Readable.fromWeb(upstream.body), res);
        } else {
          res.end();
        }
      } catch (error) {
        if (!abortController.signal.aborted) {
          process.stderr.write(
            `[router] response stream failed: ${error.message}\n`,
          );
        }
      } finally {
        logRequest({
          time: new Date().toISOString(),
          model: modelId,
          provider: provider.name,
          status: upstream.status,
          stream: Boolean(payload.stream),
          latency_ms: Date.now() - requestStartedAt,
        });
      }
      return;
    }

    if (pathname === "/v1/responses" || pathname === "/v1/chat/completions") {
      sendJson(res, 405, {
        error: {
          type: "method_not_allowed",
          message: "Use POST for this endpoint.",
        },
      });
      return;
    }

    sendJson(res, 404, {
      error: {
        type: "not_found",
        message: `No route for ${req.method} ${pathname}.`,
      },
    });
  });

  server.requestTimeout = 0;
  server.headersTimeout = 65_000;
  server.keepAliveTimeout = 5_000;
  server.routerConfig = config;
  return server;
}

export function startRouter(options = {}) {
  const server = createRouterServer(options);
  const { host, port, deepseekApiKey, models } = server.routerConfig;

  server.listen(port, host, () => {
    const address = server.address();
    process.stdout.write(
      `${JSON.stringify({
        time: new Date().toISOString(),
        event: "router_started",
        address: `http://${address.address}:${address.port}`,
        deepseekConfigured: Boolean(deepseekApiKey),
        models: models.map((model) => model.id),
      })}\n`,
    );
  });

  const shutdown = (signal) => {
    process.stdout.write(
      `${JSON.stringify({
        time: new Date().toISOString(),
        event: "shutdown",
        signal,
      })}\n`,
    );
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
