import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { authenticateLanRequest } from "./lan-auth.mjs";
import {
  buildLanDeviceContext,
  encodeDeviceContext,
  LAN_DEVICE_HEADER,
} from "./lan-device.mjs";
import {
  LAN_GATEWAY_VERSION,
  LanConfigStore,
} from "./lan-config.mjs";
import { createLanDiscoveryResponder } from "./lan-discovery.mjs";
import {
  buildExpiredSessionCookie,
  buildSessionCookie,
  LAN_SESSION_COOKIE,
  LanSessionStore,
  parseCookies,
} from "./lan-sessions.mjs";

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PUBLIC_DIR = path.resolve(MODULE_DIR, "..", "public");

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

const PRIVATE_REQUEST_HEADERS = new Set([
  "authorization",
  "x-api-key",
  "api-key",
  "x-admin-token",
  "cookie",
  "proxy-connection",
  "expect",
  LAN_DEVICE_HEADER,
]);

const INFERENCE_ROUTES = new Map([
  ["GET /v1/models", { kind: "proxy" }],
  ["POST /v1/responses", { kind: "proxy" }],
  ["POST /v1/chat/completions", { kind: "proxy" }],
  ["POST /v1/messages", { kind: "proxy" }],
  ["POST /v1/images/generations", { kind: "proxy" }],
  ["POST /v1/images/edits", { kind: "proxy" }],
  ["GET /lan/models.json", { kind: "catalog" }],
]);

const STATIC_ROUTES = new Map([
  ["/app.js", { file: "app.js", type: "text/javascript; charset=utf-8" }],
  ["/style.css", { file: "style.css", type: "text/css; charset=utf-8" }],
]);

const READ_ONLY_API_GET = new Set([
  "/api/state",
  "/api/logs",
  "/api/events",
  "/api/export",
  "/api/lan/status",
  "/api/device-log",
]);

function json(res, statusCode, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
    ...extraHeaders,
  });
  res.end(body);
}

function requestPath(req) {
  return new URL(req.url || "/", "http://lan-gateway.invalid");
}

function filteredRequestHeaders(headers, target) {
  const connectionTokens = new Set(
    String(headers.connection || "")
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  );
  const result = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (
      value === undefined ||
      HOP_BY_HOP_HEADERS.has(lower) ||
      PRIVATE_REQUEST_HEADERS.has(lower) ||
      connectionTokens.has(lower) ||
      lower === "host"
    ) {
      continue;
    }
    result[lower] = value;
  }
  result.host = target.host;
  return result;
}

function filteredResponseHeaders(headers) {
  const connectionTokens = new Set(
    String(headers.connection || "")
      .split(",")
      .map((item) => item.trim().toLowerCase())
      .filter(Boolean),
  );
  const result = {};
  for (const [name, value] of Object.entries(headers)) {
    const lower = name.toLowerCase();
    if (
      value === undefined ||
      HOP_BY_HOP_HEADERS.has(lower) ||
      lower.startsWith("access-control-") ||
      lower === "set-cookie" ||
      connectionTokens.has(lower)
    ) {
      continue;
    }
    result[lower] = value;
  }
  return result;
}

function serveCatalog(req, res, config) {
  const catalogPath = path.resolve(config.catalogPath);
  try {
    const stat = fs.statSync(catalogPath);
    if (!stat.isFile()) throw new Error("not a file");
    res.writeHead(200, {
      "content-type": "application/json; charset=utf-8",
      "content-length": stat.size,
      "cache-control": "no-cache",
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    fs.createReadStream(catalogPath).pipe(res);
  } catch {
    json(res, 503, {
      error: {
        type: "catalog_unavailable",
        message: "The router model catalog is not available on this host.",
      },
    });
  }
}

function servePublicFile(res, publicDir, fileName, contentType) {
  const filePath = path.resolve(publicDir, fileName);
  const safeRoot = `${path.resolve(publicDir)}${path.sep}`;
  if (!filePath.startsWith(safeRoot)) {
    json(res, 403, { error: { type: "forbidden", message: "Forbidden." } });
    return;
  }
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new Error("not a file");
    res.writeHead(200, {
      "content-type": contentType,
      "content-length": stat.size,
      "cache-control": "no-cache",
      "x-content-type-options": "nosniff",
    });
    fs.createReadStream(filePath).pipe(res);
  } catch {
    json(res, 404, { error: { type: "not_found", message: "File not found." } });
  }
}

function cookieValue(req, name) {
  return parseCookies(req.headers.cookie || "")[name] || "";
}

function authenticateWebUi(req, config, sessions) {
  const keyAuth = authenticateLanRequest(req.headers, config.auth);
  if (keyAuth.ok) return { ...keyAuth, via: config.auth.mode === "none" ? "none" : "api-key" };
  const sessionToken = cookieValue(req, LAN_SESSION_COOKIE);
  const session = sessions.resolve(sessionToken, config);
  if (session) {
    return {
      ok: true,
      mode: "required",
      via: "session",
      keyId: session.keyId,
      sessionToken,
    };
  }
  return { ok: false };
}

function isSameOrigin(req) {
  if (!req.headers.origin) return true;
  try {
    return new URL(req.headers.origin).host === req.headers.host;
  } catch {
    return false;
  }
}

async function readJsonBody(req, limitBytes = 16 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limitBytes) throw new Error("Request body is too large.");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

function uiAccessPayload(config) {
  return {
    external: true,
    authenticated: true,
    authRequired: config.auth.mode === "required",
    webuiEnabled: config.webui.enabled,
    access: config.webui.access,
    readOnly: config.webui.access !== "full",
  };
}

function isReadOnlyAllowed(method, pathname) {
  return method === "GET" && READ_ONLY_API_GET.has(pathname);
}

function proxyRequest(req, res, config, device) {
  const target = new URL(config.upstreamUrl);
  const transport = target.protocol === "https:" ? https : http;
  const headers = filteredRequestHeaders(req.headers, target);
  if (device) headers[LAN_DEVICE_HEADER] = encodeDeviceContext(device);
  const upstreamReq = transport.request({
    protocol: target.protocol,
    hostname: target.hostname,
    port: target.port || (target.protocol === "https:" ? 443 : 80),
    method: req.method,
    path: req.url,
    headers,
  });

  let failed = false;
  const fail = (statusCode, message) => {
    if (failed) return;
    failed = true;
    if (!res.headersSent) {
      json(res, statusCode, {
        error: { type: "lan_gateway_error", message },
      });
    } else if (!res.destroyed) {
      res.destroy();
    }
  };

  upstreamReq.once("response", (upstreamRes) => {
    if (res.destroyed) {
      upstreamRes.destroy();
      return;
    }
    res.writeHead(
      upstreamRes.statusCode || 502,
      filteredResponseHeaders(upstreamRes.headers),
    );
    upstreamRes.once("error", () =>
      fail(502, "The local router response stream was interrupted."),
    );
    upstreamRes.pipe(res);
  });
  upstreamReq.once("error", () =>
    fail(502, "The LAN gateway could not reach the local router."),
  );
  req.once("aborted", () => upstreamReq.destroy());
  res.once("close", () => {
    if (!res.writableEnded) upstreamReq.destroy();
  });
  req.pipe(upstreamReq);
}

export function createLanGatewayServer({
  rootDir = process.cwd(),
  configPath = path.join(rootDir, "data", "lan-gateway.json"),
  configStore,
  getConfig,
  publicDir = path.join(rootDir, "public"),
  sessionStore,
} = {}) {
  const store =
    configStore || new LanConfigStore({ filePath: configPath, rootDir });
  const configGetter = getConfig || (() => store.get());
  const sessions = sessionStore || new LanSessionStore();

  return http.createServer(async (req, res) => {
    const config = configGetter();
    const url = requestPath(req);
    const methodAndPath = `${req.method} ${url.pathname}`;

    if (methodAndPath === "GET /lan/healthz") {
      json(res, 200, {
        ok: true,
        service: "codex-router-lan-gateway",
        version: LAN_GATEWAY_VERSION,
        authRequired: config.auth.mode === "required",
        discoveryEnabled: config.discovery.enabled,
        webuiEnabled: config.webui.enabled,
        webuiAccess: config.webui.enabled ? config.webui.access : "off",
        deviceLoggingEnabled: config.deviceLogging.enabled,
      });
      return;
    }

    if (methodAndPath === "POST /lan/session") {
      if (!config.webui.enabled) {
        json(res, 404, { error: { type: "not_found", message: "WebUI is disabled." } });
        return;
      }
      try {
        const body = await readJsonBody(req);
        const apiKey = String(body.apiKey || "").trim();
        const auth = authenticateLanRequest(
          apiKey ? { authorization: `Bearer ${apiKey}` } : {},
          config.auth,
        );
        if (!auth.ok) {
          json(res, 401, {
            error: { type: "authentication_error", message: "API Key 无效，无法进入外连 WebUI。" },
          });
          return;
        }
        if (config.auth.mode === "required") {
          const token = sessions.create(
            auth.keyId,
            config.webui.sessionTtlSeconds,
          );
          json(
            res,
            200,
            uiAccessPayload(config),
            {
              "set-cookie": buildSessionCookie(
                token,
                config.webui.sessionTtlSeconds,
              ),
            },
          );
        } else {
          json(res, 200, uiAccessPayload(config));
        }
      } catch (error) {
        json(res, 400, { error: { type: "invalid_request", message: error.message } });
      }
      return;
    }

    if (methodAndPath === "POST /lan/logout") {
      sessions.delete(cookieValue(req, LAN_SESSION_COOKIE));
      json(res, 200, { ok: true }, { "set-cookie": buildExpiredSessionCookie() });
      return;
    }

    if (methodAndPath === "GET /lan/session") {
      const auth = authenticateWebUi(req, config, sessions);
      if (!auth.ok || !config.webui.enabled) {
        json(res, 401, { error: { type: "authentication_error", message: "Login required." } });
        return;
      }
      json(res, 200, { ...uiAccessPayload(config), via: auth.via });
      return;
    }

    const inferenceRoute = INFERENCE_ROUTES.get(methodAndPath);
    if (inferenceRoute) {
      const auth = authenticateLanRequest(req.headers, config.auth);
      if (!auth.ok) {
        json(
          res,
          401,
          {
            error: {
              type: "authentication_error",
              message:
                "A valid API key is required. Use Authorization: Bearer <key> or x-api-key: <key>.",
            },
          },
          { "www-authenticate": 'Bearer realm="codex-router-lan"' },
        );
        return;
      }
      if (inferenceRoute.kind === "catalog") {
        serveCatalog(req, res, config);
        return;
      }
      const device = buildLanDeviceContext({
        remoteAddress: req.socket.remoteAddress,
        userAgent: req.headers["user-agent"],
        auth: { ...auth, via: "api-key" },
        config,
      });
      proxyRequest(req, res, config, device);
      return;
    }

    const staticRoute = STATIC_ROUTES.get(url.pathname);
    if (req.method === "GET" && staticRoute && config.webui.enabled) {
      servePublicFile(res, publicDir, staticRoute.file, staticRoute.type);
      return;
    }

    if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/lan/login")) {
      if (!config.webui.enabled) {
        json(res, 404, { error: { type: "not_found", message: "External WebUI is disabled." } });
        return;
      }
      const auth = authenticateWebUi(req, config, sessions);
      if (url.pathname === "/" && auth.ok) {
        servePublicFile(res, publicDir, "index.html", "text/html; charset=utf-8");
      } else {
        servePublicFile(res, publicDir, "lan-login.html", "text/html; charset=utf-8");
      }
      return;
    }

    if (url.pathname.startsWith("/api/") && config.webui.enabled) {
      const auth = authenticateWebUi(req, config, sessions);
      if (!auth.ok) {
        json(res, 401, { error: { type: "authentication_error", message: "Login required." } });
        return;
      }
      if (auth.via === "session" && !["GET", "HEAD"].includes(req.method) && !isSameOrigin(req)) {
        json(res, 403, { error: { type: "origin_rejected", message: "Cross-origin control request rejected." } });
        return;
      }
      if (config.webui.access !== "full" && !isReadOnlyAllowed(req.method, url.pathname)) {
        json(res, 403, {
          error: {
            type: "read_only",
            message: "外连 WebUI 当前为只读模式；请在主机本地控制台切换为完整控制模式。",
          },
        });
        return;
      }
      const device = buildLanDeviceContext({
        remoteAddress: req.socket.remoteAddress,
        userAgent: req.headers["user-agent"],
        auth,
        config,
      });
      proxyRequest(req, res, config, device);
      return;
    }

    json(res, 404, {
      error: { type: "not_found", message: "LAN gateway route not found." },
    });
  });
}

export async function startLanGateway(options = {}) {
  const rootDir = options.rootDir || process.cwd();
  const configPath =
    options.configPath ||
    process.env.LAN_GATEWAY_CONFIG ||
    path.join(rootDir, "data", "lan-gateway.json");
  const configStore =
    options.configStore || new LanConfigStore({ filePath: configPath, rootDir });
  const config = configStore.get();
  const server = createLanGatewayServer({
    rootDir,
    configPath,
    configStore,
    publicDir: options.publicDir,
  });
  server.requestTimeout = 0;
  server.headersTimeout = 65_000;
  server.keepAliveTimeout = 5_000;
  const discovery =
    options.discovery === false
      ? null
      : createLanDiscoveryResponder({ getConfig: () => configStore.get() });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, resolve);
  });
  if (discovery) {
    try {
      await discovery.start();
    } catch (error) {
      await new Promise((resolve) => server.close(resolve));
      throw error;
    }
  }

  process.stdout.write(
    `${JSON.stringify({
      time: new Date().toISOString(),
      event: "lan_gateway_started",
      version: LAN_GATEWAY_VERSION,
      host: config.host,
      port: config.port,
      upstreamUrl: config.upstreamUrl,
      authMode: config.auth.mode,
      enabledKeyCount: config.auth.keys.filter((key) => key.enabled).length,
      discoveryPort: config.discovery.enabled ? config.discovery.port : null,
    })}\n`,
  );

  if (typeof process.send === "function") {
    process.send({
      type: "lan-gateway-ready",
      pid: process.pid,
      port: config.port,
    });
    process.on("message", (message) => {
      if (message?.type === "shutdown") shutdown("parent_request");
    });
    process.once("disconnect", () => shutdown("parent_disconnect"));
  }

  let shuttingDown = false;
  const shutdown = (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write(
      `${JSON.stringify({ time: new Date().toISOString(), event: "lan_gateway_shutdown", signal })}\n`,
    );
    Promise.resolve(discovery?.close())
      .then(() => new Promise((resolve) => server.close(resolve)))
      .then(() => process.exit(0));
    setTimeout(() => process.exit(1), 5_000).unref();
  };
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  return { server, discovery, configStore };
}
