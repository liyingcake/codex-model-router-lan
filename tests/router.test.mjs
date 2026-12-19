import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import {
  createDefaultConfig,
  DEFAULT_INPUT_MODALITIES,
  DEFAULT_REASONING_LEVELS,
} from "../src/config-store.mjs";
import { createRouterServer } from "../router.mjs";

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

function close(server) {
  return new Promise((resolve) => server.close(resolve));
}

async function responseJson(req, res, provider, body, options = {}) {
  const data = {
    id: `resp_${provider}`,
    object: "response",
    model: body.model,
    output: [
      {
        type: "message",
        content: [{ type: "output_text", text: `${provider.toUpperCase()}_OK` }],
      },
    ],
    usage: {
      input_tokens: 11,
      output_tokens: 7,
      total_tokens: 18,
    },
  };
  const text = JSON.stringify(data);
  res.writeHead(options.status || 200, {
    "content-type": "application/json",
    "content-length": Buffer.byteLength(text),
  });
  res.end(text);
}

async function createFixture(t, upstreamHandler = responseJson) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "router-console-"));
  const requests = [];

  const createUpstream = (provider) =>
    http.createServer(async (req, res) => {
      if (req.method === "GET" && req.url === "/v1/models") {
        const text = JSON.stringify({
          object: "list",
          data: [
            { id: `${provider}-one`, context_window: 131072 },
            { id: `${provider}-two`, context_window: 65536 },
          ],
        });
        res.writeHead(200, {
          "content-type": "application/json",
          "content-length": Buffer.byteLength(text),
        });
        res.end(text);
        return;
      }

      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const rawBody = Buffer.concat(chunks);
      const contentType = String(req.headers["content-type"] || "");
      const body = contentType.includes("application/json")
        ? JSON.parse(rawBody.toString("utf8"))
        : rawBody;
      requests.push({
        provider,
        url: req.url,
        headers: req.headers,
        body,
        rawBody,
      });
      await upstreamHandler(req, res, provider, body, rawBody);
    });

  const deepseek = createUpstream("deepseek");
  const qwen = createUpstream("qwen");
  const deepseekUrl = await listen(deepseek);
  const qwenUrl = await listen(qwen);

  const initialConfig = createDefaultConfig();
  initialConfig.settings.port = 0;
  initialConfig.providers[0].baseUrl = `${deepseekUrl}/v1`;
  initialConfig.providers[0].apiKey = "test-deepseek-key";
  initialConfig.providers[0].apiKeySource = null;
  initialConfig.providers[1].baseUrl = `${qwenUrl}/v1`;

  const server = createRouterServer({
    rootDir: tempDir,
    dataDir: path.join(tempDir, "data"),
    catalogPath: path.join(tempDir, "models.router.json"),
    publicDir: path.resolve("public"),
    sourceModelsPath: path.join(tempDir, "missing-models.json"),
    initialConfig,
    port: 0,
  });
  const baseUrl = await listen(server);

  t.after(async () => {
    server.routerContext.events.close();
    server.closeAllConnections();
    deepseek.closeAllConnections();
    qwen.closeAllConnections();
    await Promise.all([close(server), close(deepseek), close(qwen)]);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  return {
    server,
    baseUrl,
    tempDir,
    requests,
    deepseekUrl,
    qwenUrl,
  };
}

test("serves the WebUI, control state and all three default models", async (t) => {
  const fixture = await createFixture(t);

  const page = await fetch(`${fixture.baseUrl}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Codex Router/);

  const script = await fetch(`${fixture.baseUrl}/app.js`);
  assert.equal(script.status, 200);
  assert.match(script.headers.get("content-type"), /javascript/);

  const state = await (await fetch(`${fixture.baseUrl}/api/state`)).json();
  assert.equal(state.ok, true);
  assert.equal(state.version, "1.2.1");
  assert.deepEqual(
    state.models.map((model) => model.routeId),
    [
      "deepseek-flash",
      "deepseek-v4-pro",
      "qwen4-35b-a3b-basalt",
    ],
  );

  const catalog = JSON.parse(
    fs.readFileSync(path.join(fixture.tempDir, "models.router.json"), "utf8"),
  );
  assert.deepEqual(
    catalog.models.map((model) => model.slug),
    [
      "deepseek-flash",
      "deepseek-v4-pro",
      "qwen4-35b-a3b-basalt",
    ],
  );
});

test("defaults new routes to 1M, text+image input and five reasoning levels", async (t) => {
  const fixture = await createFixture(t);
  const state = await (await fetch(`${fixture.baseUrl}/api/state`)).json();
  assert.ok(state.models.length > 0);
  for (const model of state.models) {
    assert.equal(model.contextWindow, 1_048_576, model.routeId);
    assert.deepEqual(model.inputModalities, ["text", "image"], model.routeId);
    assert.deepEqual(
      model.reasoningLevels,
      ["none", "low", "high", "xhigh", "max"],
      model.routeId,
    );
    assert.equal(model.defaultReasoningLevel, "high", model.routeId);
  }
  assert.deepEqual(DEFAULT_INPUT_MODALITIES, ["text", "image"]);
  assert.deepEqual(DEFAULT_REASONING_LEVELS, [
    "none",
    "low",
    "high",
    "xhigh",
    "max",
  ]);

  const catalog = JSON.parse(
    fs.readFileSync(path.join(fixture.tempDir, "models.router.json"), "utf8"),
  );
  for (const model of catalog.models) {
    assert.equal(model.context_window, 1_048_576, model.slug);
    assert.equal(model.max_context_window, 1_048_576, model.slug);
    assert.equal(
      model.auto_compact_token_limit,
      Math.floor(1_048_576 * 0.9),
      model.slug,
    );
  }

  const created = await fetch(
    `${fixture.baseUrl}/api/providers/deepseek/models`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        upstreamId: "deepseek-one",
        routeId: "deepseek/default-context",
        displayName: "Default Context",
      }),
    },
  );
  assert.equal(created.status, 201);
  const added = await created.json();
  assert.equal(added.model.contextWindow, 1_048_576);
  assert.deepEqual(added.model.inputModalities, ["text", "image"]);
  assert.deepEqual(added.model.reasoningLevels, [
    "none",
    "low",
    "high",
    "xhigh",
    "max",
  ]);
  assert.equal(added.model.defaultReasoningLevel, "high");

  const updatedCatalog = JSON.parse(
    fs.readFileSync(path.join(fixture.tempDir, "models.router.json"), "utf8"),
  );
  const catalogEntry = updatedCatalog.models.find(
    (model) => model.slug === "deepseek/default-context",
  );
  assert.deepEqual(catalogEntry.input_modalities, ["text", "image"]);
  assert.deepEqual(
    catalogEntry.supported_reasoning_levels.map((item) => item.effort),
    ["none", "low", "high", "xhigh", "max"],
  );
  assert.equal(catalogEntry.default_reasoning_level, "high");

  const explicit = await fetch(
    `${fixture.baseUrl}/api/providers/deepseek/models`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        upstreamId: "deepseek-two",
        routeId: "deepseek/explicit-settings",
        displayName: "Explicit Settings",
        contextWindow: 131072,
        inputModalities: ["text"],
        reasoningLevels: ["low", "high"],
        defaultReasoningLevel: "low",
      }),
    },
  );
  assert.equal(explicit.status, 201);
  const explicitModel = (await explicit.json()).model;
  assert.equal(explicitModel.contextWindow, 131072);
  assert.deepEqual(explicitModel.inputModalities, ["text"]);
  assert.deepEqual(explicitModel.reasoningLevels, ["low", "high"]);
  assert.equal(explicitModel.defaultReasoningLevel, "low");

  const script = await (await fetch(`${fixture.baseUrl}/app.js`)).text();
  assert.match(script, /ONE_MILLION_CONTEXT = 1_048_576/);
  assert.match(
    script,
    /DEFAULT_NEW_MODEL_INPUT_MODALITIES = "text,image"/,
  );
  assert.match(script, /DEFAULT_NEW_MODEL_REASONING_LEVELS = \[/);
  assert.match(script, /context-mode-1m/);
  assert.match(script, /614_400/);
  assert.match(script, /600K 模式/);
  assert.match(script, /512K 模式/);
  const stylesheet = await (await fetch(`${fixture.baseUrl}/style.css`)).text();
  assert.match(
    stylesheet,
    /\.context-mode-1m\s*\{[^}]*color:\s*var\(--orange\);[^}]*text-decoration:\s*underline;/,
  );
  assert.match(
    stylesheet,
    /\.context-mode-600k[^{}]*\{[^}]*color:\s*var\(--orange\);[^}]*text-decoration:\s*underline;/,
  );
  const page = await (await fetch(`${fixture.baseUrl}/`)).text();
  assert.match(page, /id="model-context-window"[^>]*value="1048576"/);
  assert.match(page, /<option value="text,image" selected>/);
  for (const level of ["none", "low", "high", "xhigh", "max"]) {
    assert.match(page, new RegExp(`<option value="${level}" selected>`));
  }
});

test("exposes and saves LAN route visibility through the control API", async (t) => {
  const fixture = await createFixture(t);
  const initial = await (
    await fetch(`${fixture.baseUrl}/api/lan/status`)
  ).json();
  assert.equal(initial.configured.visibleRouteIds, null);

  const selected = ["deepseek-flash", "qwen4-35b-a3b-basalt"];
  const savedResponse = await fetch(`${fixture.baseUrl}/api/lan/settings`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ visibleRouteIds: selected }),
  });
  assert.equal(savedResponse.status, 200);
  const saved = await savedResponse.json();
  assert.deepEqual(saved.configured.visibleRouteIds, selected);

  const after = await (
    await fetch(`${fixture.baseUrl}/api/lan/status`)
  ).json();
  assert.deepEqual(after.configured.visibleRouteIds, selected);
  assert.deepEqual(
    (await (await fetch(`${fixture.baseUrl}/api/state`)).json()).models.map(
      (model) => model.routeId,
    ),
    ["deepseek-flash", "deepseek-v4-pro", "qwen4-35b-a3b-basalt"],
  );

  const emptyResponse = await fetch(`${fixture.baseUrl}/api/lan/settings`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ visibleRouteIds: [] }),
  });
  assert.deepEqual(
    (await emptyResponse.json()).configured.visibleRouteIds,
    [],
  );
  const allResponse = await fetch(`${fixture.baseUrl}/api/lan/settings`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ visibleRouteIds: null }),
  });
  assert.equal((await allResponse.json()).configured.visibleRouteIds, null);
});

test("routes providers with isolated credentials and records tokens/traffic", async (t) => {
  const fixture = await createFixture(t);

  const deepseekResponse = await fetch(`${fixture.baseUrl}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "deepseek-v4-pro",
      input: "hello",
      stream: false,
    }),
  });
  assert.equal(deepseekResponse.status, 200);
  assert.equal((await deepseekResponse.json()).model, "deepseek-v4-pro");

  const qwenResponse = await fetch(`${fixture.baseUrl}/v1/responses`, {
    method: "POST",
    headers: {
      authorization: "Bearer client-key-must-not-leak",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: "qwen4-35b-a3b-basalt",
      input: "hello",
      stream: false,
    }),
  });
  assert.equal(qwenResponse.status, 200);

  assert.equal(fixture.requests[0].provider, "deepseek");
  assert.equal(
    fixture.requests[0].headers.authorization,
    "Bearer test-deepseek-key",
  );
  assert.equal(fixture.requests[1].provider, "qwen");
  assert.equal(fixture.requests[1].headers.authorization, undefined);

  const state = await (await fetch(`${fixture.baseUrl}/api/state`)).json();
  assert.equal(state.stats.totals.requests, 2);
  assert.equal(state.stats.totals.totalTokens, 36);
  assert.equal(state.stats.totals.inputTokens, 22);
  assert.equal(state.stats.totals.outputTokens, 14);
  assert.ok(state.stats.totals.trafficBytes > 0);
});

test("discovers, saves and routes a new custom provider model", async (t) => {
  const fixture = await createFixture(t);

  const created = await fetch(`${fixture.baseUrl}/api/providers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: "custom",
      name: "Custom Provider",
      baseUrl: `${fixture.deepseekUrl}/v1`,
      apiFormat: "responses",
      authType: "bearer",
      apiKey: "custom-secret",
      enabled: true,
      models: [],
    }),
  });
  assert.equal(created.status, 201);

  const discovered = await (
    await fetch(`${fixture.baseUrl}/api/providers/custom/discover`, {
      method: "POST",
    })
  ).json();
  assert.equal(discovered.count, 2);
  assert.deepEqual(
    discovered.models.map((model) => model.id),
    ["deepseek-one", "deepseek-two"],
  );

  const added = await fetch(`${fixture.baseUrl}/api/providers/custom/models`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      upstreamId: "deepseek-one",
      routeId: "custom/one",
      displayName: "Custom One",
      contextWindow: 131072,
      inputModalities: ["text"],
    }),
  });
  assert.equal(added.status, 201);

  const routed = await fetch(`${fixture.baseUrl}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "custom/one",
      input: "hello",
      stream: false,
    }),
  });
  assert.equal(routed.status, 200);
  const upstreamCall = fixture.requests.at(-1);
  assert.equal(upstreamCall.provider, "deepseek");
  assert.equal(upstreamCall.body.model, "deepseek-one");

  const persisted = JSON.parse(
    fs.readFileSync(
      path.join(fixture.tempDir, "data", "config.json"),
      "utf8",
    ),
  );
  assert.equal(
    persisted.providers.find((provider) => provider.id === "custom").apiKey,
    "custom-secret",
  );
});

test("supports an authorization header without the Bearer prefix", async (t) => {
  const fixture = await createFixture(t);
  await fetch(`${fixture.baseUrl}/api/providers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: "raw-auth",
      name: "Raw Auth",
      baseUrl: `${fixture.deepseekUrl}/v1`,
      apiFormat: "responses",
      authType: "raw",
      apiKey: "raw-secret",
      enabled: true,
      models: [
        {
          upstreamId: "deepseek-flash",
          routeId: "raw-auth/model",
          displayName: "Raw Auth Model",
          contextWindow: 131072,
          inputModalities: ["text"],
        },
      ],
    }),
  });

  const response = await fetch(`${fixture.baseUrl}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "raw-auth/model", input: "hello" }),
  });
  assert.equal(response.status, 200);
  assert.equal(
    fixture.requests.at(-1).headers.authorization,
    "raw-secret",
  );
});

test("persists model reasoning levels in state and the Codex catalog", async (t) => {
  const fixture = await createFixture(t);
  const levels = ["low", "medium", "high", "xhigh", "max", "ultra"];

  await fetch(`${fixture.baseUrl}/api/providers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: "reasoning",
      name: "Reasoning Provider",
      baseUrl: `${fixture.deepseekUrl}/v1`,
      apiFormat: "responses",
      authType: "bearer",
      apiKey: "test-key",
      enabled: true,
      models: [
        {
          upstreamId: "gpt-test",
          routeId: "reasoning/gpt-test",
          displayName: "GPT Test",
          contextWindow: 272000,
          inputModalities: ["text"],
          reasoningLevels: levels,
          defaultReasoningLevel: "medium",
        },
      ],
    }),
  });

  const state = await (await fetch(`${fixture.baseUrl}/api/state`)).json();
  const model = state.models.find(
    (item) => item.routeId === "reasoning/gpt-test",
  );
  assert.deepEqual(model.reasoningLevels, levels);
  assert.equal(model.defaultReasoningLevel, "medium");

  const catalog = JSON.parse(
    fs.readFileSync(path.join(fixture.tempDir, "models.router.json"), "utf8"),
  );
  const entry = catalog.models.find(
    (item) => item.slug === "reasoning/gpt-test",
  );
  assert.deepEqual(
    entry.supported_reasoning_levels.map((item) => item.effort),
    levels,
  );
  assert.equal(entry.default_reasoning_level, "medium");
});

test("runs a provider model test and returns usage metadata", async (t) => {
  const fixture = await createFixture(t);

  const result = await (
    await fetch(`${fixture.baseUrl}/api/providers/qwen4/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ routeId: "qwen4-35b-a3b-basalt" }),
    })
  ).json();

  assert.equal(result.ok, true);
  assert.equal(result.status, 200);
  assert.equal(result.tokens.totalTokens, 18);
  assert.match(result.preview, /QWEN_OK/);
});

test("streams SSE and reads usage from response.completed", async (t) => {
  const fixture = await createFixture(t, async (req, res, provider, body) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(
      'data: {"type":"response.created","response":{"id":"resp_stream"}}\n\n',
    );
    res.end(
      `data: {"type":"response.completed","response":{"model":"${body.model}","usage":{"input_tokens":20,"output_tokens":30,"total_tokens":50}}}\n\n`,
    );
  });

  const response = await fetch(`${fixture.baseUrl}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "deepseek-flash",
      input: "hello",
      stream: true,
    }),
  });
  const text = await response.text();

  assert.equal(response.status, 200);
  assert.match(response.headers.get("content-type"), /text\/event-stream/);
  assert.match(text, /response.completed/);

  const state = await (await fetch(`${fixture.baseUrl}/api/state`)).json();
  assert.equal(state.stats.totals.totalTokens, 50);
  assert.equal(state.stats.recent.at(-1).stream, true);
});

test("routes image generations to a model with image_generation capability", async (t) => {
  const fixture = await createFixture(
    t,
    async (req, res, provider, body) => {
      const payload = JSON.stringify({
        created: 123,
        data: [{ b64_json: "aW1hZ2UtYnl0ZXM=" }],
        usage: {
          input_tokens: 12,
          output_tokens: 34,
          total_tokens: 46,
        },
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(payload);
    },
  );

  await fetch(`${fixture.baseUrl}/api/providers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: "images",
      name: "Image Provider",
      baseUrl: `${fixture.deepseekUrl}/v1`,
      apiFormat: "responses",
      authType: "bearer",
      apiKey: "image-key",
      enabled: true,
      models: [
        {
          upstreamId: "gpt-image-test",
          routeId: "images/gpt-image-test",
          displayName: "GPT Image Test",
          contextWindow: 128000,
          inputModalities: ["text"],
          capabilities: ["image_generation", "image_edit"],
        },
      ],
    }),
  });

  const response = await fetch(`${fixture.baseUrl}/v1/images/generations`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "images/gpt-image-test",
      prompt: "a red circle",
      size: "1024x1024",
    }),
  });
  const result = await response.json();

  assert.equal(response.status, 200);
  assert.equal(result.data[0].b64_json, "aW1hZ2UtYnl0ZXM=");
  assert.equal(fixture.requests.at(-1).url, "/v1/images/generations");
  assert.equal(fixture.requests.at(-1).body.model, "gpt-image-test");
  assert.equal(fixture.requests.at(-1).headers.authorization, "Bearer image-key");

  const state = await (await fetch(`${fixture.baseUrl}/api/state`)).json();
  assert.equal(state.stats.recent.at(-1).kind, "image_generation");
  assert.equal(state.stats.recent.at(-1).tokens.totalTokens, 46);
});

test("preserves multipart image edits and rewrites the model alias", async (t) => {
  const fixture = await createFixture(
    t,
    async (req, res, provider, body) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data: [{ b64_json: "ZWRpdGVk" }] }));
    },
  );

  await fetch(`${fixture.baseUrl}/api/providers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id: "images",
      name: "Image Provider",
      baseUrl: `${fixture.deepseekUrl}/v1`,
      apiFormat: "responses",
      authType: "bearer",
      apiKey: "image-key",
      enabled: true,
      models: [
        {
          upstreamId: "gpt-image-test",
          routeId: "images/gpt-image-test",
          displayName: "GPT Image Test",
          contextWindow: 128000,
          inputModalities: ["text"],
          capabilities: ["image_generation", "image_edit"],
        },
      ],
    }),
  });

  const form = new FormData();
  form.append("model", "images/gpt-image-test");
  form.append("prompt", "make it blue");
  form.append(
    "image",
    new Blob([Buffer.from([1, 2, 3, 4])], { type: "image/png" }),
    "input.png",
  );
  const response = await fetch(`${fixture.baseUrl}/v1/images/edits`, {
    method: "POST",
    body: form,
  });
  const result = await response.json();

  assert.equal(response.status, 200);
  assert.equal(result.data[0].b64_json, "ZWRpdGVk");
  const upstream = fixture.requests.at(-1);
  assert.equal(upstream.url, "/v1/images/edits");
  assert.match(upstream.headers["content-type"], /multipart\/form-data/);
  const forwarded = upstream.rawBody.toString("utf8");
  assert.match(forwarded, /gpt-image-test/);
  assert.doesNotMatch(forwarded, /images\/gpt-image-test/);
  assert.match(forwarded, /make it blue/);
});

test("passes the Responses image_generation tool through unchanged", async (t) => {
  const fixture = await createFixture(t, async (req, res, provider, body) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "resp_image_tool",
        object: "response",
        model: body.model,
        output: [
          {
            type: "image_generation_call",
            status: "completed",
            result: "aW1hZ2U=",
          },
        ],
      }),
    );
  });

  const response = await fetch(`${fixture.baseUrl}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "deepseek-flash",
      input: "draw a circle",
      tools: [{ type: "image_generation", quality: "low" }],
    }),
  });
  const result = await response.json();
  assert.equal(response.status, 200);
  assert.equal(result.output[0].type, "image_generation_call");
  assert.deepEqual(fixture.requests.at(-1).body.tools, [
    { type: "image_generation", quality: "low" },
  ]);
});

test("rejects an unknown model without contacting an upstream", async (t) => {
  const fixture = await createFixture(t);
  const response = await fetch(`${fixture.baseUrl}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "missing", input: "hello" }),
  });
  const body = await response.json();
  assert.equal(response.status, 400);
  assert.equal(body.error.type, "invalid_request_error");
  assert.equal(fixture.requests.length, 0);
});

test("injects the real goals namespace for local Qwen active-goal turns", async (t) => {
  const fixture = await createFixture(t);
  const goalMarker =
    '<codex_internal_context source="goal">\nContinue working toward the active thread goal.';
  const response = await fetch(`${fixture.baseUrl}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "qwen4-35b-a3b-basalt",
      stream: false,
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: goalMarker }],
        },
      ],
      tools: [
        {
          type: "function",
          name: "exec_command",
          parameters: { type: "object", properties: {} },
        },
      ],
    }),
  });

  assert.equal(response.status, 200);
  const forwarded = fixture.requests.at(-1).body;
  const goals = forwarded.tools.find(
    (tool) => tool.type === "namespace" && tool.name === "goals",
  );
  assert.ok(goals, "goals namespace should be eagerly loaded");
  const updateGoal = goals.tools.find((tool) => tool.name === "update_goal");
  assert.ok(updateGoal);
  assert.deepEqual(updateGoal.parameters.properties.status.enum, [
    "complete",
    "blocked",
    "paused",
  ]);

  const usageLines = fs
    .readFileSync(path.join(fixture.tempDir, "data", "usage.jsonl"), "utf8")
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  const meta = usageLines.findLast((entry) => entry.kind === "inference").compat;
  assert.equal(meta.localQwen, true);
  assert.equal(meta.goalContext.active, true);
  assert.equal(meta.goalToolsInjected, true);
  assert.ok(meta.toolsAfter.includes("namespace:goals[get_goal,update_goal]"));
  assert.doesNotMatch(JSON.stringify(meta), /Continue working/);
});

test("does not duplicate goals and respects paused or non-Qwen turns", async (t) => {
  const fixture = await createFixture(t);
  const existingGoals = {
    type: "namespace",
    name: "goals",
    description: "Existing schema",
    tools: [
      {
        type: "function",
        name: "update_goal",
        parameters: { type: "object", properties: {} },
      },
    ],
  };
  const send = (model, text, tools = []) =>
    fetch(`${fixture.baseUrl}/v1/responses`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model,
        stream: false,
        input: [
          {
            type: "message",
            role: "user",
            content: [{ type: "input_text", text }],
          },
        ],
        tools,
      }),
    });

  await send(
    "qwen4-35b-a3b-basalt",
    '<codex_internal_context source="goal">Continue working toward the active thread goal.',
    [existingGoals],
  );
  let forwarded = fixture.requests.at(-1).body;
  assert.equal(
    forwarded.tools.filter(
      (tool) => tool.type === "namespace" && tool.name === "goals",
    ).length,
    1,
  );
  assert.equal(forwarded.tools[0].description, "Existing schema");

  await send(
    "qwen4-35b-a3b-basalt",
    '<codex_internal_context source="user_goal">User set goal status: "paused".',
  );
  forwarded = fixture.requests.at(-1).body;
  assert.deepEqual(forwarded.tools, []);

  await send(
    "deepseek-flash",
    '<codex_internal_context source="goal">Continue working toward the active thread goal.',
  );
  forwarded = fixture.requests.at(-1).body;
  assert.deepEqual(forwarded.tools, []);
});

test("removes incompatible agent_message items before calling local Qwen", async (t) => {
  const fixture = await createFixture(t);
  const response = await fetch(`${fixture.baseUrl}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "qwen4-35b-a3b-basalt",
      stream: false,
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "continue the conversation" }],
        },
        {
          type: "agent_message",
          author: "/root",
          recipient: "/root",
          content: [
            {
              type: "encrypted_content",
              encrypted_content: "test",
            },
          ],
        },
      ],
    }),
  });

  assert.equal(response.status, 200);
  const forwarded = fixture.requests.at(-1).body;
  assert.equal(forwarded.input.length, 1);
  assert.equal(
    forwarded.input.some((item) => item.type === "agent_message"),
    false,
  );
  const usageLines = fs
    .readFileSync(path.join(fixture.tempDir, "data", "usage.jsonl"), "utf8")
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  const meta = usageLines.findLast((entry) => entry.kind === "inference").compat;
  assert.equal(meta.strippedAgentMessages, 1);
});

test("adapts tool_search for local Qwen and converts native tool-search history", async (t) => {
  const fixture = await createFixture(t);
  const response = await fetch(`${fixture.baseUrl}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "qwen4-35b-a3b-basalt",
      stream: false,
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: "find tool_search" }],
        },
        {
          type: "tool_search_call",
          call_id: "call_search",
          arguments: { query: "goals update_goal" },
        },
        {
          type: "tool_search_output",
          call_id: "call_search",
          tools: [],
        },
      ],
      tools: [
        {
          type: "tool_search",
          execution: "client",
          description: "Search deferred tools.",
          parameters: {
            type: "object",
            properties: { query: { type: "string" } },
            required: ["query"],
          },
        },
        {
          type: "function",
          name: "exec_command",
          parameters: { type: "object", properties: {} },
        },
      ],
    }),
  });

  assert.equal(response.status, 200);
  const forwarded = fixture.requests.at(-1).body;
  assert.equal(
    forwarded.tools.some((tool) => tool.type === "tool_search"),
    false,
  );
  const adapted = forwarded.tools.find(
    (tool) => tool.type === "function" && tool.name === "tool_search",
  );
  assert.ok(adapted);
  assert.equal(adapted.execution, undefined);
  assert.match(adapted.description, /deferred/i);
  assert.equal(forwarded.input.length, 3);
  assert.equal(forwarded.input[1].type, "function_call");
  assert.equal(forwarded.input[1].name, "tool_search");
  assert.equal(forwarded.input[1].call_id, "call_search");
  assert.equal(forwarded.input[1].arguments, '{"query":"goals update_goal"}');
  assert.equal(forwarded.input[2].type, "function_call_output");
  assert.equal(forwarded.input[2].call_id, "call_search");
  assert.equal(forwarded.input[2].output, '{"tools":[]}');
  assert.equal(
    forwarded.input.some((item) =>
      ["tool_search_call", "tool_search_output"].includes(item.type),
    ),
    false,
  );

  const usageLines = fs
    .readFileSync(path.join(fixture.tempDir, "data", "usage.jsonl"), "utf8")
    .trim()
    .split(/\r?\n/)
    .map((line) => JSON.parse(line));
  const meta = usageLines.findLast((entry) => entry.kind === "inference").compat;
  assert.equal(meta.adaptedToolSearch, true);
  assert.equal(meta.convertedToolSearchItems, 2);
  assert.ok(meta.toolsAfter.includes("function:tool_search"));
});

test("rewrites Qwen tool_search SSE into Codex-native tool_search_call events", async (t) => {
  const fixture = await createFixture(t, async (req, res, provider, body) => {
    const callId = "call_qwen_search";
    const itemId = "fc_qwen_search";
    const events = [
      {
        type: "response.output_item.added",
        sequence_number: 2,
        output_index: 0,
        item: {
          id: itemId,
          type: "function_call",
          status: "in_progress",
          call_id: callId,
          name: "tool_search",
          arguments: "",
        },
      },
      {
        type: "response.function_call_arguments.delta",
        sequence_number: 3,
        item_id: itemId,
        output_index: 0,
        delta: '{"query":"goals"}',
      },
      {
        type: "response.function_call_arguments.done",
        sequence_number: 4,
        item_id: itemId,
        output_index: 0,
        name: "tool_search",
        arguments: '{"query":"goals"}',
      },
      {
        type: "response.output_item.done",
        sequence_number: 5,
        output_index: 0,
        item: {
          id: itemId,
          type: "function_call",
          status: "completed",
          call_id: callId,
          name: "tool_search",
          arguments: '{"query":"goals"}',
        },
      },
      {
        type: "response.completed",
        sequence_number: 6,
        response: {
          id: "resp_qwen_search",
          object: "response",
          status: "completed",
          output: [
            {
              id: itemId,
              type: "function_call",
              status: "completed",
              call_id: callId,
              name: "tool_search",
              arguments: '{"query":"goals"}',
            },
          ],
          tools: body.tools,
          usage: {
            input_tokens: 10,
            output_tokens: 5,
            total_tokens: 15,
          },
        },
      },
    ];
    res.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of events) {
      res.write(`event: ${event.type}\n`);
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    }
    res.end();
  });
  const specialTool = {
    type: "tool_search",
    execution: "client",
    description: "Search deferred tools.",
    parameters: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
  };
  const response = await fetch(`${fixture.baseUrl}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "qwen4-35b-a3b-basalt",
      stream: true,
      input: "call tool_search",
      tools: [specialTool],
    }),
  });

  assert.equal(response.status, 200);
  const text = await response.text();
  const events = text
    .split(/\r?\n/)
    .filter((line) => line.startsWith("data:"))
    .map((line) => JSON.parse(line.slice(5).trim()));
  assert.deepEqual(
    events.map((event) => event.type),
    [
      "response.output_item.added",
      "response.output_item.done",
      "response.completed",
    ],
  );
  assert.equal(events[0].item.type, "tool_search_call");
  assert.equal(events[0].item.execution, "client");
  assert.deepEqual(events[0].item.arguments, {});
  assert.equal(events[1].item.type, "tool_search_call");
  assert.equal(events[1].item.status, "completed");
  assert.deepEqual(events[1].item.arguments, { query: "goals" });
  assert.equal(events[2].response.output[0].type, "tool_search_call");
  assert.deepEqual(events[2].response.tools, [specialTool]);
  assert.match(text, /event: response.output_item.done/);
  assert.doesNotMatch(text, /response\.function_call_arguments/);

  const forwarded = fixture.requests.at(-1).body;
  assert.equal(forwarded.tools[0].type, "function");
  assert.equal(forwarded.tools[0].name, "tool_search");
});

async function addProtocolProvider(
  fixture,
  {
    id,
    apiFormat,
    authType = "bearer",
    apiKey = "protocol-test-secret",
  },
) {
  return fetch(`${fixture.baseUrl}/api/providers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      id,
      name: `Provider ${id}`,
      baseUrl: `${fixture.deepseekUrl}/v1`,
      apiFormat,
      authType,
      apiKey,
      enabled: true,
      models: [
        {
          upstreamId: "auto-model",
          routeId: `${id}/model`,
          displayName: "Protocol Test Model",
          contextWindow: 131072,
          inputModalities: ["text"],
        },
      ],
    }),
  });
}

test("auto protocol forwards each client endpoint to the matching upstream protocol", async (t) => {
  const fixture = await createFixture(t);
  const page = await (await fetch(`${fixture.baseUrl}/`)).text();
  const responsesOption = page.indexOf('<option value="responses">');
  const chatOption = page.indexOf('<option value="chat">');
  const anthropicOption = page.indexOf('<option value="anthropic">');
  const autoOption = page.indexOf('<option value="auto">');
  assert.ok(responsesOption > 0 && chatOption > responsesOption);
  assert.ok(anthropicOption > chatOption);
  assert.ok(autoOption > anthropicOption, "auto must be the last protocol option");

  const created = await addProtocolProvider(fixture, {
    id: "auto-provider",
    apiFormat: "auto",
  });
  assert.equal(created.status, 201);
  const createdBody = await created.json();
  assert.equal(createdBody.provider.apiFormat, "auto");

  const persisted = JSON.parse(
    fs.readFileSync(
      path.join(fixture.tempDir, "data", "config.json"),
      "utf8",
    ),
  );
  assert.equal(
    persisted.providers.find((provider) => provider.id === "auto-provider")
      .apiFormat,
    "auto",
  );
  const state = await (await fetch(`${fixture.baseUrl}/api/state`)).json();
  assert.equal(
    state.providers.find((provider) => provider.id === "auto-provider")
      .apiFormat,
    "auto",
  );
  const listed = (await (await fetch(`${fixture.baseUrl}/v1/models`)).json())
    .data.find((model) => model.id === "auto-provider/model");
  assert.equal(listed.codex_compatible, true);

  const responsesResponse = await fetch(`${fixture.baseUrl}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "auto-provider/model",
      input: "hello from responses",
      stream: false,
    }),
  });
  assert.equal(responsesResponse.status, 200);
  await responsesResponse.text();
  let forwarded = fixture.requests.at(-1);
  assert.equal(forwarded.url, "/v1/responses");
  assert.equal(forwarded.body.model, "auto-model");
  assert.equal(forwarded.body.input, "hello from responses");
  let lastUsage = fixture.server.routerContext.usage.recent(1).at(-1);
  assert.equal(lastUsage.apiFormat, "responses");
  assert.equal(lastUsage.providerApiFormat, "auto");

  const chatResponse = await fetch(
    `${fixture.baseUrl}/v1/chat/completions`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "auto-provider/model",
        messages: [{ role: "user", content: "hello from chat" }],
        stream: false,
      }),
    },
  );
  assert.equal(chatResponse.status, 200);
  await chatResponse.text();
  forwarded = fixture.requests.at(-1);
  assert.equal(forwarded.url, "/v1/chat/completions");
  assert.equal(forwarded.body.model, "auto-model");
  assert.deepEqual(forwarded.body.messages, [
    { role: "user", content: "hello from chat" },
  ]);
  assert.equal(forwarded.body.input, undefined);
  lastUsage = fixture.server.routerContext.usage.recent(1).at(-1);
  assert.equal(lastUsage.path, "/v1/chat/completions");
  assert.equal(lastUsage.apiFormat, "chat");
  assert.equal(lastUsage.providerApiFormat, "auto");

  const messagesResponse = await fetch(`${fixture.baseUrl}/v1/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: "auto-provider/model",
      max_tokens: 32,
      messages: [{ role: "user", content: "hello from messages" }],
    }),
  });
  assert.equal(messagesResponse.status, 200);
  await messagesResponse.text();
  forwarded = fixture.requests.at(-1);
  assert.equal(forwarded.url, "/v1/messages");
  assert.equal(forwarded.body.model, "auto-model");
  assert.equal(forwarded.body.max_tokens, 32);
  assert.deepEqual(forwarded.body.messages, [
    { role: "user", content: "hello from messages" },
  ]);
  lastUsage = fixture.server.routerContext.usage.recent(1).at(-1);
  assert.equal(lastUsage.path, "/v1/messages");
  assert.equal(lastUsage.apiFormat, "anthropic");
  assert.equal(lastUsage.providerApiFormat, "auto");
  assert.equal(fixture.requests.length, 3);

  const tested = await (
    await fetch(`${fixture.baseUrl}/api/providers/auto-provider/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ routeId: "auto-provider/model" }),
    })
  ).json();
  assert.equal(tested.ok, true);
  assert.equal(tested.apiFormat, "responses");
  assert.deepEqual(
    tested.attempts.map((attempt) => attempt.apiFormat),
    ["responses"],
  );
  assert.equal(fixture.requests.at(-1).url, "/v1/responses");
});

test("fixed protocol providers keep rejecting the mismatched endpoint", async (t) => {
  const fixture = await createFixture(t);
  const createdChat = await addProtocolProvider(fixture, {
    id: "fixed-chat",
    apiFormat: "chat",
  });
  assert.equal(createdChat.status, 201);

  const before = fixture.requests.length;
  const chatProviderOnResponses = await fetch(
    `${fixture.baseUrl}/v1/responses`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "fixed-chat/model",
        input: "wrong endpoint",
      }),
    },
  );
  assert.equal(chatProviderOnResponses.status, 409);
  const chatMismatch = await chatProviderOnResponses.json();
  assert.equal(chatMismatch.error.type, "provider_format_mismatch");
  assert.match(
    chatMismatch.error.message,
    /Chat Completions provider format/,
  );
  assert.equal(fixture.requests.length, before);

  const chatOk = await fetch(`${fixture.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "fixed-chat/model",
      messages: [{ role: "user", content: "hello" }],
    }),
  });
  assert.equal(chatOk.status, 200);
  await chatOk.text();
  assert.equal(fixture.requests.at(-1).url, "/v1/chat/completions");

  const responsesProviderOnChat = await fetch(
    `${fixture.baseUrl}/v1/chat/completions`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        model: "qwen4-35b-a3b-basalt",
        messages: [{ role: "user", content: "hello" }],
      }),
    },
  );
  assert.equal(responsesProviderOnChat.status, 409);
  const responsesMismatch = await responsesProviderOnChat.json();
  assert.equal(responsesMismatch.error.type, "provider_format_mismatch");
  assert.match(
    responsesMismatch.error.message,
    /Responses provider format/,
  );
});

test("auto protocol model test falls back to Chat Completions when Responses is unsupported", async (t) => {
  const fixture = await createFixture(
    t,
    async (req, res, provider, body) => {
      if (req.url === "/v1/responses") {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: { message: "responses endpoint is not supported" },
          }),
        );
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-test",
          object: "chat.completion",
          model: body.model,
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "ROUTER_TEST_OK" },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 9, completion_tokens: 3, total_tokens: 12 },
        }),
      );
    },
  );
  const created = await addProtocolProvider(fixture, {
    id: "auto-chat",
    apiFormat: "auto",
  });
  assert.equal(created.status, 201);

  const result = await (
    await fetch(`${fixture.baseUrl}/api/providers/auto-chat/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ routeId: "auto-chat/model" }),
    })
  ).json();
  assert.equal(result.ok, true);
  assert.equal(result.apiFormat, "chat");
  assert.equal(result.status, 200);
  assert.equal(result.tokens.totalTokens, 12);
  assert.deepEqual(
    result.attempts.map((attempt) => attempt.apiFormat),
    ["responses", "chat"],
  );
  assert.deepEqual(
    result.attempts.map((attempt) => attempt.status),
    [404, 200],
  );
  assert.deepEqual(
    result.attempts.map((attempt) => attempt.ok),
    [false, true],
  );
  assert.deepEqual(
    fixture.requests.map((request) => request.url),
    ["/v1/responses", "/v1/chat/completions"],
  );
  assert.match(
    JSON.stringify(fixture.requests.at(-1).body.messages),
    /ROUTER_TEST_OK/,
  );
});

test("provider protocol normalization accepts auto and keeps the legacy fallback", async (t) => {
  const fixture = await createFixture(t);
  const { store } = fixture.server.routerContext;
  const auto = store.addProvider({
    id: "auto-one",
    name: "Auto One",
    baseUrl: "http://127.0.0.1:1/v1",
    apiFormat: "auto",
  });
  assert.equal(auto.apiFormat, "auto");

  const unknown = store.addProvider({
    id: "unknown-one",
    name: "Unknown One",
    baseUrl: "http://127.0.0.1:1/v1",
    apiFormat: "something-else",
  });
  assert.equal(unknown.apiFormat, "responses");
  assert.equal(
    store.updateProvider("unknown-one", { apiFormat: "auto" }).apiFormat,
    "auto",
  );
});

test("auto protocol keeps Qwen Responses compatibility and leaves chat payloads untouched", async (t) => {
  const fixture = await createFixture(t);
  const updated = await fetch(`${fixture.baseUrl}/api/providers/qwen4`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ apiFormat: "auto" }),
  });
  assert.equal(updated.status, 200);
  assert.equal((await updated.json()).provider.apiFormat, "auto");

  const toolSearch = {
    type: "tool_search",
    execution: "client",
    description: "Search deferred tools.",
    parameters: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
  };
  let response = await fetch(`${fixture.baseUrl}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "qwen4-35b-a3b-basalt",
      stream: false,
      input: "find tool_search",
      tools: [toolSearch],
    }),
  });
  assert.equal(response.status, 200);
  await response.text();
  let forwarded = fixture.requests.at(-1);
  assert.equal(forwarded.url, "/v1/responses");
  assert.equal(
    forwarded.body.tools.some((tool) => tool.type === "tool_search"),
    false,
  );
  assert.ok(
    forwarded.body.tools.some(
      (tool) => tool.type === "function" && tool.name === "tool_search",
    ),
  );
  const lastUsage = fixture.server.routerContext.usage.recent(1).at(-1);
  assert.equal(lastUsage.apiFormat, "responses");
  assert.equal(lastUsage.compat.adaptedToolSearch, true);

  const chatBody = {
    model: "qwen4-35b-a3b-basalt",
    stream: false,
    messages: [{ role: "user", content: "plain chat" }],
    tools: [toolSearch],
  };
  response = await fetch(`${fixture.baseUrl}/v1/chat/completions`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(chatBody),
  });
  assert.equal(response.status, 200);
  await response.text();
  forwarded = fixture.requests.at(-1);
  assert.equal(forwarded.url, "/v1/chat/completions");
  assert.deepEqual(forwarded.body.tools, [toolSearch]);
  assert.deepEqual(forwarded.body.messages, chatBody.messages);
});

test("anthropic messages provider forwards /v1/messages with x-api-key auth and protocol headers", async (t) => {
  const fixture = await createFixture(t, async (req, res, provider, body) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: body.model,
        content: [{ type: "text", text: "CLAUDE_OK" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 12, output_tokens: 5 },
      }),
    );
  });
  const created = await addProtocolProvider(fixture, {
    id: "claude-am",
    apiFormat: "anthropic",
    authType: "x-api-key",
    apiKey: "anthropic-test-secret",
  });
  assert.equal(created.status, 201);
  const createdJson = await created.json();
  assert.equal(createdJson.provider.apiFormat, "anthropic");
  assert.equal(createdJson.provider.authType, "x-api-key");

  const page = await (await fetch(`${fixture.baseUrl}/`)).text();
  assert.match(
    page,
    /<option value="anthropic">Anthropic Messages \(\/v1\/messages\)<\/option>/,
  );
  assert.match(page, /<option value="x-api-key">/);

  const requestBody = {
    model: "claude-am/model",
    max_tokens: 32,
    messages: [{ role: "user", content: "hello claude" }],
  };
  let response = await fetch(`${fixture.baseUrl}/v1/messages`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "anthropic-version": "2023-06-01",
      "anthropic-beta": "prompt-caching-2024-07-31",
    },
    body: JSON.stringify(requestBody),
  });
  assert.equal(response.status, 200);
  assert.match(await response.text(), /CLAUDE_OK/);
  let forwarded = fixture.requests.at(-1);
  assert.equal(forwarded.url, "/v1/messages");
  assert.equal(forwarded.body.model, "auto-model");
  assert.equal(forwarded.body.max_tokens, 32);
  assert.deepEqual(forwarded.body.messages, requestBody.messages);
  assert.equal(forwarded.headers["x-api-key"], "anthropic-test-secret");
  assert.equal(forwarded.headers.authorization, undefined);
  assert.equal(forwarded.headers["anthropic-version"], "2023-06-01");
  assert.equal(
    forwarded.headers["anthropic-beta"],
    "prompt-caching-2024-07-31",
  );
  let usageEntry = fixture.server.routerContext.usage.recent(1).at(-1);
  assert.equal(usageEntry.apiFormat, "anthropic");
  assert.equal(usageEntry.tokens.inputTokens, 12);
  assert.equal(usageEntry.tokens.outputTokens, 5);
  assert.equal(usageEntry.tokens.totalTokens, 17);

  // A missing anthropic-version is filled with the stable default.
  response = await fetch(`${fixture.baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(requestBody),
  });
  assert.equal(response.status, 200);
  await response.text();
  forwarded = fixture.requests.at(-1);
  assert.equal(forwarded.headers["anthropic-version"], "2023-06-01");

  const before = fixture.requests.length;
  const mismatch = await fetch(`${fixture.baseUrl}/v1/responses`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "claude-am/model", input: "wrong endpoint" }),
  });
  assert.equal(mismatch.status, 409);
  const mismatchBody = await mismatch.json();
  assert.equal(mismatchBody.error.type, "provider_format_mismatch");
  assert.match(
    mismatchBody.error.message,
    /Anthropic Messages provider format/,
  );
  assert.match(mismatchBody.error.message, /\/v1\/messages/);
  assert.equal(fixture.requests.length, before);

  const listed = (await (await fetch(`${fixture.baseUrl}/v1/models`)).json())
    .data.find((model) => model.id === "claude-am/model");
  assert.equal(listed.codex_compatible, false);
});

test("auto protocol model test can fall back to Anthropic Messages as the third format", async (t) => {
  const fixture = await createFixture(t, async (req, res, provider, body) => {
    if (req.url !== "/v1/messages") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: "unsupported endpoint" } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "msg_test",
        type: "message",
        role: "assistant",
        model: body.model,
        content: [{ type: "text", text: "ROUTER_TEST_OK" }],
        stop_reason: "end_turn",
        usage: { input_tokens: 11, output_tokens: 4 },
      }),
    );
  });
  const created = await addProtocolProvider(fixture, {
    id: "auto-am",
    apiFormat: "auto",
  });
  assert.equal(created.status, 201);

  const result = await (
    await fetch(`${fixture.baseUrl}/api/providers/auto-am/test`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ routeId: "auto-am/model" }),
    })
  ).json();
  assert.equal(result.ok, true);
  assert.equal(result.apiFormat, "anthropic");
  assert.equal(result.status, 200);
  assert.equal(result.tokens.totalTokens, 15);
  assert.deepEqual(
    result.attempts.map((attempt) => attempt.apiFormat),
    ["responses", "chat", "anthropic"],
  );
  assert.deepEqual(
    result.attempts.map((attempt) => attempt.status),
    [404, 404, 200],
  );
  assert.deepEqual(
    fixture.requests.map((request) => request.url),
    ["/v1/responses", "/v1/chat/completions", "/v1/messages"],
  );
  const sent = fixture.requests.at(-1);
  assert.equal(sent.headers["anthropic-version"], "2023-06-01");
  assert.equal(sent.headers.authorization, "Bearer protocol-test-secret");
  assert.equal(sent.body.max_tokens, 64);
  assert.match(JSON.stringify(sent.body.messages), /ROUTER_TEST_OK/);
});

test("merges Anthropic Messages streaming usage and cache tokens", async (t) => {
  const fixture = await createFixture(t, async (req, res, provider, body) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write(
      `event: message_start\ndata: ${JSON.stringify({
        type: "message_start",
        message: {
          id: "msg_stream",
          type: "message",
          role: "assistant",
          model: body.model,
          content: [],
          usage: {
            input_tokens: 20,
            cache_creation_input_tokens: 5,
            cache_read_input_tokens: 10,
            output_tokens: 1,
          },
        },
      })}\n\n`,
    );
    res.write(
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "hi" },
      })}\n\n`,
    );
    res.end(
      `event: message_delta\ndata: ${JSON.stringify({
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 7 },
      })}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n`,
    );
  });
  const created = await addProtocolProvider(fixture, {
    id: "claude-stream",
    apiFormat: "anthropic",
    authType: "x-api-key",
    apiKey: "anthropic-stream-secret",
  });
  assert.equal(created.status, 201);

  const response = await fetch(`${fixture.baseUrl}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      model: "claude-stream/model",
      max_tokens: 32,
      stream: true,
      messages: [{ role: "user", content: "stream please" }],
    }),
  });
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.match(text, /event: message_start/);
  assert.match(text, /event: message_stop/);
  assert.equal(response.headers.get("content-type"), "text/event-stream");

  const entry = fixture.server.routerContext.usage.recent(1).at(-1);
  assert.equal(entry.apiFormat, "anthropic");
  assert.equal(entry.stream, true);
  assert.deepEqual(entry.tokens, {
    inputTokens: 35,
    outputTokens: 7,
    totalTokens: 42,
    cachedTokens: 10,
  });
});
