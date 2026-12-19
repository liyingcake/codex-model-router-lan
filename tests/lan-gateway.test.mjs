import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  API_KEY_PREFIX,
  authenticateLanRequest,
  createLanKeyRecord,
} from "../src/lan-auth.mjs";
import { defaultLanConfig, normalizeLanConfig } from "../src/lan-config.mjs";
import {
  buildLanDiscoveryPayload,
  findLanAddressForPeer,
} from "../src/lan-discovery.mjs";
import {
  decodeDeviceContext,
  LAN_DEVICE_HEADER,
} from "../src/lan-device.mjs";
import { createLanGatewayServer } from "../src/lan-gateway.mjs";

function listen(server, host = "127.0.0.1", port = 0) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      resolve(`http://${host}:${server.address().port}`);
    });
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

async function createFixture(
  t,
  { authMode = "required", upstreamHandler, webuiAccess = "readonly" } = {},
) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "lan-gateway-"));
  const catalogPath = path.join(tempDir, "models.json");
  fs.writeFileSync(catalogPath, '{"models":[{"slug":"demo-model"}]}\n');
  const upstreamRequests = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const rawBody = Buffer.concat(chunks);
    upstreamRequests.push({
      method: req.method,
      url: req.url,
      headers: req.headers,
      rawBody,
    });
    if (upstreamHandler) {
      await upstreamHandler(req, res, rawBody);
      return;
    }
    const body = JSON.stringify({
      object: "list",
      path: req.url,
      receivedAuthorization: req.headers.authorization || null,
    });
    res.writeHead(200, {
      "content-type": "application/json",
      "content-length": Buffer.byteLength(body),
    });
    res.end(body);
  });
  const upstreamUrl = await listen(upstream);
  const created = createLanKeyRecord("test-device");
  const config = normalizeLanConfig(
    {
      host: "127.0.0.1",
      port: 8895,
      upstreamUrl,
      auth: {
        mode: authMode,
        keys: [created.record],
      },
      discovery: { enabled: false, port: 8896 },
      autoStart: false,
      webui: { enabled: true, access: webuiAccess, sessionTtlSeconds: 3600 },
      catalogPath,
    },
    { rootDir: tempDir },
  );
  const gateway = createLanGatewayServer({
    rootDir: tempDir,
    publicDir: path.resolve("public"),
    getConfig: () => config,
  });
  const gatewayUrl = await listen(gateway);

  t.after(async () => {
    await close(gateway);
    await close(upstream);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });
  return {
    gatewayUrl,
    token: created.token,
    config,
    upstreamRequests,
    catalogPath,
  };
}

test("requires a valid bearer token or API key by default", async (t) => {
  const fixture = await createFixture(t);

  const missing = await fetch(`${fixture.gatewayUrl}/v1/models`);
  assert.equal(missing.status, 401);
  assert.match(missing.headers.get("www-authenticate") || "", /^Bearer /);
  assert.equal(fixture.upstreamRequests.length, 0);

  const wrong = await fetch(`${fixture.gatewayUrl}/v1/models`, {
    headers: { authorization: "Bearer sk-invalid" },
  });
  assert.equal(wrong.status, 401);

  const bearer = await fetch(`${fixture.gatewayUrl}/v1/models`, {
    headers: {
      authorization: `Bearer ${fixture.token}`,
      cookie: "private=value",
      "x-admin-token": "admin-value",
      [LAN_DEVICE_HEADER]: "spoofed-device-must-be-removed",
    },
  });
  assert.equal(bearer.status, 200);
  assert.equal((await bearer.json()).receivedAuthorization, null);

  const xApiKey = await fetch(`${fixture.gatewayUrl}/v1/models`, {
    headers: { "x-api-key": fixture.token },
  });
  assert.equal(xApiKey.status, 200);

  const apiKey = await fetch(`${fixture.gatewayUrl}/v1/models`, {
    headers: { "api-key": fixture.token },
  });
  assert.equal(apiKey.status, 200);

  assert.equal(fixture.upstreamRequests.length, 3);
  for (const request of fixture.upstreamRequests) {
    assert.equal(request.headers.authorization, undefined);
    assert.equal(request.headers["x-api-key"], undefined);
    assert.equal(request.headers.cookie, undefined);
    assert.equal(request.headers["x-admin-token"], undefined);
    const device = decodeDeviceContext(request.headers[LAN_DEVICE_HEADER]);
    assert.equal(device.id, `key:${fixture.config.auth.keys[0].id}`);
    assert.equal(device.name, "test-device");
    assert.equal(device.ip, "127.0.0.1");
    assert.equal(device.logEnabled, true);
  }
});

test("allows unauthenticated mode only when explicitly configured", async (t) => {
  const fixture = await createFixture(t, { authMode: "none" });
  const response = await fetch(`${fixture.gatewayUrl}/v1/models`);
  assert.equal(response.status, 200);
  assert.equal((await response.json()).path, "/v1/models");
});

test("only exposes the inference, catalog and minimal health routes", async (t) => {
  const fixture = await createFixture(t);
  const headers = { authorization: `Bearer ${fixture.token}` };

  for (const [method, route] of [
    ["GET", "/healthz"],
    ["OPTIONS", "/v1/responses"],
    ["GET", "/v1/responses/extra"],
    ["GET", "/v1/messages"],
  ]) {
    const response = await fetch(`${fixture.gatewayUrl}${route}`, {
      method,
      headers,
    });
    assert.equal(response.status, 404, `${method} ${route}`);
  }

  const health = await fetch(`${fixture.gatewayUrl}/lan/healthz`);
  assert.equal(health.status, 200);
  const healthBody = await health.json();
  assert.equal(healthBody.service, "codex-router-lan-gateway");
  assert.equal(healthBody.authRequired, true);
  assert.deepEqual(Object.keys(healthBody).sort(), [
    "authRequired",
    "deviceLoggingEnabled",
    "discoveryEnabled",
    "ok",
    "service",
    "version",
    "webuiAccess",
    "webuiEnabled",
  ]);

  const catalogWithoutKey = await fetch(
    `${fixture.gatewayUrl}/lan/models.json`,
  );
  assert.equal(catalogWithoutKey.status, 401);
  const catalog = await fetch(`${fixture.gatewayUrl}/lan/models.json`, {
    headers,
  });
  assert.equal(catalog.status, 200);
  assert.deepEqual(await catalog.json(), {
    models: [{ slug: "demo-model" }],
  });
  assert.equal(fixture.upstreamRequests.length, 0);
});

test("defaults the LAN catalog to this router's catalog and migrates legacy 1.1 paths", async (t) => {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "lan-catalog-"));
  const catalogPath = path.join(rootDir, "models.router.json");
  const catalogBody = {
    models: [{ slug: "demo-model", context_window: 1_048_576 }],
  };
  fs.writeFileSync(catalogPath, `${JSON.stringify(catalogBody)}\n`);
  const baseInput = {
    host: "127.0.0.1",
    port: 8895,
    upstreamUrl: "http://127.0.0.1:1",
    auth: { mode: "none" },
    discovery: { enabled: false, port: 8896 },
    autoStart: false,
  };
  assert.equal(defaultLanConfig(rootDir).catalogPath, catalogPath);
  const legacySibling = path.resolve(
    rootDir,
    "..",
    "codex-model-router1.1",
    "models.router.json",
  );
  const fromLegacy = normalizeLanConfig(
    { ...baseInput, catalogPath: legacySibling },
    { rootDir },
  );
  assert.equal(fromLegacy.catalogPath, catalogPath);
  const fromMovedMachine = normalizeLanConfig(
    {
      ...baseInput,
      catalogPath: "C:\\old-machine\\codex-model-router1.2-lan\\models.router.json",
    },
    { rootDir },
  );
  assert.equal(fromMovedMachine.catalogPath, catalogPath);

  const gateway = createLanGatewayServer({
    rootDir,
    publicDir: path.resolve("public"),
    getConfig: () => fromLegacy,
  });
  const gatewayUrl = await listen(gateway);
  t.after(async () => {
    await close(gateway);
    fs.rmSync(rootDir, { recursive: true, force: true });
  });
  const response = await fetch(`${gatewayUrl}/lan/models.json`);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), catalogBody);
});

test("normalizes the LAN route visibility selection", () => {
  const rootDir = path.resolve(".");
  assert.equal(defaultLanConfig(rootDir).webui.visibleRouteIds, null);
  assert.equal(
    normalizeLanConfig({}, { rootDir }).webui.visibleRouteIds,
    null,
  );
  assert.deepEqual(
    normalizeLanConfig(
      {
        webui: {
          visibleRouteIds: [
            "deepseek-flash",
            "deepseek-flash",
            " qwen4/one ",
            "bad id",
            42,
            "",
          ],
        },
      },
      { rootDir },
    ).webui.visibleRouteIds,
    ["deepseek-flash", "qwen4/one"],
  );
  assert.deepEqual(
    normalizeLanConfig(
      { webui: { visibleRouteIds: [] } },
      { rootDir },
    ).webui.visibleRouteIds,
    [],
  );
  assert.equal(
    normalizeLanConfig(
      { webui: { visibleRouteIds: "deepseek-flash" } },
      { rootDir },
    ).webui.visibleRouteIds,
    null,
  );
});

test("logs into the external WebUI and enforces read-only API access", async (t) => {
  const fixture = await createFixture(t);
  const login = await fetch(`${fixture.gatewayUrl}/lan/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ apiKey: fixture.token }),
  });
  assert.equal(login.status, 200);
  const cookie = (login.headers.get("set-cookie") || "").split(";")[0];
  assert.match(cookie, /^codex_router_lan_session=/);
  assert.match(login.headers.get("set-cookie") || "", /HttpOnly/);
  assert.match(login.headers.get("set-cookie") || "", /SameSite=Strict/);

  const page = await fetch(`${fixture.gatewayUrl}/`, {
    headers: { cookie },
  });
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Codex Router/);

  const session = await (await fetch(`${fixture.gatewayUrl}/lan/session`, {
    headers: { cookie },
  })).json();
  assert.equal(session.external, true);
  assert.equal(session.readOnly, true);

  const state = await fetch(`${fixture.gatewayUrl}/api/state`, {
    headers: { cookie },
  });
  assert.equal(state.status, 200);
  assert.equal((await state.json()).path, "/api/state");

  const deniedWrite = await fetch(`${fixture.gatewayUrl}/api/providers`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json", origin: fixture.gatewayUrl },
    body: "{}",
  });
  assert.equal(deniedWrite.status, 403);
  assert.equal((await deniedWrite.json()).error.type, "read_only");

  const inferenceWithCookieOnly = await fetch(`${fixture.gatewayUrl}/v1/models`, {
    headers: { cookie },
  });
  assert.equal(inferenceWithCookieOnly.status, 401);

  const invalidLogin = await fetch(`${fixture.gatewayUrl}/lan/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ apiKey: "sk-cx-invalid" }),
  });
  assert.equal(invalidLogin.status, 401);
});

test("full external WebUI forwards same-origin writes but rejects cross-origin cookie writes", async (t) => {
  const fixture = await createFixture(t, { webuiAccess: "full" });
  const login = await fetch(`${fixture.gatewayUrl}/lan/session`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ apiKey: fixture.token }),
  });
  const cookie = (login.headers.get("set-cookie") || "").split(";")[0];

  const allowed = await fetch(`${fixture.gatewayUrl}/api/providers`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json", origin: fixture.gatewayUrl },
    body: "{}",
  });
  assert.equal(allowed.status, 200);

  const crossOrigin = await fetch(`${fixture.gatewayUrl}/api/providers`, {
    method: "POST",
    headers: { cookie, "content-type": "application/json", origin: "http://evil.invalid" },
    body: "{}",
  });
  assert.equal(crossOrigin.status, 403);
  assert.equal((await crossOrigin.json()).error.type, "origin_rejected");
});

test("streams Responses traffic through without buffering", async (t) => {
  const fixture = await createFixture(t, {
    upstreamHandler(req, res, rawBody) {
      const body = JSON.parse(rawBody.toString("utf8"));
      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      res.write(`data: ${JSON.stringify({ model: body.model, part: 1 })}\n\n`);
      setTimeout(() => {
        res.end(`data: ${JSON.stringify({ model: body.model, part: 2 })}\n\n`);
      }, 35);
    },
  });
  const response = await fetch(`${fixture.gatewayUrl}/v1/responses`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${fixture.token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ model: "demo-model", input: "hello", stream: true }),
  });
  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  assert.equal(
    await response.text(),
    'data: {"model":"demo-model","part":1}\n\ndata: {"model":"demo-model","part":2}\n\n',
  );
  const upstream = fixture.upstreamRequests[0];
  assert.equal(upstream.url, "/v1/responses");
  assert.deepEqual(JSON.parse(upstream.rawBody.toString("utf8")), {
    model: "demo-model",
    input: "hello",
    stream: true,
  });
});

test("forwards Anthropic Messages traffic with x-api-key auth and protocol headers", async (t) => {
  const fixture = await createFixture(t);
  const body = {
    model: "demo-model",
    max_tokens: 16,
    stream: true,
    messages: [{ role: "user", content: "hello claude" }],
  };
  const response = await fetch(`${fixture.gatewayUrl}/v1/messages`, {
    method: "POST",
    headers: {
      "x-api-key": fixture.token,
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "prompt-caching-2024-07-31",
    },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
  await response.json();
  const upstream = fixture.upstreamRequests[0];
  assert.equal(upstream.url, "/v1/messages");
  assert.equal(upstream.headers["anthropic-version"], "2023-06-01");
  assert.equal(
    upstream.headers["anthropic-beta"],
    "prompt-caching-2024-07-31",
  );
  assert.equal(upstream.headers["x-api-key"], undefined);
  assert.equal(upstream.headers.authorization, undefined);
  assert.deepEqual(JSON.parse(upstream.rawBody.toString("utf8")), body);
});

test("created keys have an sk-style prefix and only hashes reach configuration", () => {
  const { token, record } = createLanKeyRecord("second-computer");
  assert.ok(token.startsWith(API_KEY_PREFIX));
  assert.ok(token.length > 40);
  assert.equal(JSON.stringify(record).includes(token), false);
  assert.match(record.secretHash, /^[a-f0-9]{64}$/);
  assert.equal(authenticateLanRequest({ authorization: `Bearer ${token}` }, {
    mode: "required",
    keys: [record],
  }).keyId, record.id);
});

test("discovery selects the local address on the sender's subnet", () => {
  const interfaces = {
    wifi: [
      {
        address: "192.168.1.84",
        netmask: "255.255.255.0",
        family: "IPv4",
        internal: false,
      },
    ],
    other: [
      {
        address: "10.20.0.4",
        netmask: "255.255.0.0",
        family: "IPv4",
        internal: false,
      },
    ],
  };
  assert.equal(
    findLanAddressForPeer("192.168.1.55", "0.0.0.0", interfaces),
    "192.168.1.84",
  );
  assert.equal(
    findLanAddressForPeer("10.20.9.8", "0.0.0.0", interfaces),
    "10.20.0.4",
  );
  assert.equal(
    findLanAddressForPeer("172.16.1.2", "0.0.0.0", interfaces),
    null,
  );
  const payload = buildLanDiscoveryPayload(
    {
      host: "0.0.0.0",
      port: 8895,
      auth: { mode: "required" },
    },
    "192.168.1.84",
    "router-host",
  );
  assert.equal(payload.baseUrl, "http://192.168.1.84:8895/v1");
  assert.equal(payload.catalogUrl, "http://192.168.1.84:8895/lan/models.json");
  assert.equal(payload.auth.required, true);
  assert.equal(JSON.stringify(payload).includes("secretHash"), false);
});
