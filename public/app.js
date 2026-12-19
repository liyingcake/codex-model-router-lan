const $ = (selector, root = document) => root.querySelector(selector);
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const ONE_MILLION_CONTEXT = 1_048_576;
const DEFAULT_NEW_MODEL_INPUT_MODALITIES = "text,image";
const DEFAULT_NEW_MODEL_REASONING_LEVELS = [
  "none",
  "low",
  "high",
  "xhigh",
  "max",
];
const CONTEXT_MODE_LABELS = new Map([
  [ONE_MILLION_CONTEXT, { label: "1M 模式", className: "context-mode-1m" }],
  [614_400, { label: "600K 模式", className: "context-mode-600k" }],
  [524_288, { label: "512K 模式", className: "context-mode-512k" }],
]);

const elements = {
  status: $("#service-status"),
  baseUrl: $("#base-url"),
  runtimeMeta: $("#runtime-meta"),
  providerCount: $("#provider-count"),
  providerGrid: $("#provider-grid"),
  requestBody: $("#request-table-body"),
  terminal: $("#terminal"),
  toast: $("#toast"),
  providerDialog: $("#provider-dialog"),
  providerForm: $("#provider-form"),
  modelDialog: $("#model-dialog"),
  modelForm: $("#model-form"),
  discoveryDialog: $("#discovery-dialog"),
  testDialog: $("#test-dialog"),
  testOutput: $("#test-output"),
};

let state;
let lanState;
let externalUi = null;
let selectedDeviceLog = "";
let deviceLogEntries = [];
let deviceLogRecorded = true;
let pausedLogs = false;
let toastTimer;
let lanRouteOptionsSignature = "";

function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function formatNumber(value) {
  return new Intl.NumberFormat("zh-CN").format(Number(value || 0));
}

function formatCompact(value) {
  return new Intl.NumberFormat("zh-CN", {
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(Number(value || 0));
}

function isOneMillionContext(value) {
  return Number(value) === ONE_MILLION_CONTEXT;
}

function contextModeFor(value) {
  return CONTEXT_MODE_LABELS.get(Number(value)) || null;
}

function contextModeMarkup(contextWindow) {
  const mode = contextModeFor(contextWindow);
  return mode
    ? `<span class="${mode.className}" title="上下文窗口 ${formatNumber(
        contextWindow,
      )} tokens">${mode.label}</span>`
    : `${formatCompact(contextWindow)} tokens`;
}

function updateContextModeHint() {
  const badge = $("#model-context-1m-badge");
  if (!badge) return;
  const mode = contextModeFor($("#model-context-window").value);
  badge.hidden = !mode;
  if (mode) {
    badge.className = mode.className;
    badge.textContent = mode.label;
  }
}

function formatBytes(bytes) {
  const value = Number(bytes || 0);
  if (value < 1024) return `${value} B`;
  if (value < 1024 ** 2) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 ** 3) return `${(value / 1024 ** 2).toFixed(1)} MB`;
  return `${(value / 1024 ** 3).toFixed(2)} GB`;
}

function formatTime(value) {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "—";
  return date.toLocaleTimeString("zh-CN", { hour12: false });
}

function formatTokenDetail(tokens) {
  if (!tokens) return "—";
  return `${formatNumber(tokens.inputTokens)} / ${formatNumber(
    tokens.outputTokens,
  )} / ${formatNumber(tokens.cachedTokens)}`;
}

function showToast(message) {
  clearTimeout(toastTimer);
  elements.toast.textContent = message;
  elements.toast.classList.add("show");
  toastTimer = setTimeout(() => elements.toast.classList.remove("show"), 2400);
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      ...(options.body ? { "content-type": "application/json" } : {}),
      ...(options.headers || {}),
    },
  });
  const type = response.headers.get("content-type") || "";
  const payload = type.includes("application/json")
    ? await response.json()
    : await response.text();
  if (!response.ok) {
    if (response.status === 401 && externalUi?.external) {
      location.replace("/lan/login");
    }
    throw new Error(
      payload?.error?.message ||
        payload?.error ||
        `HTTP ${response.status}`,
    );
  }
  return payload;
}

async function copyText(value) {
  try {
    await navigator.clipboard.writeText(value);
  } catch {
    const input = document.createElement("textarea");
    input.value = value;
    input.style.position = "fixed";
    input.style.opacity = "0";
    document.body.appendChild(input);
    input.select();
    document.execCommand("copy");
    input.remove();
  }
}

function lanRouteInputs() {
  return $$("#lan-route-options input[data-lan-route-id]");
}

function updateLanRouteSelectionSummary() {
  const inputs = lanRouteInputs();
  const summary = $("#lan-routes-summary");
  if (!summary) return;
  const selected = inputs.filter((input) => input.checked).length;
  if (!inputs.length) {
    summary.textContent = "暂无可选路由";
  } else if (selected === inputs.length) {
    summary.textContent = `全部展示（${inputs.length} 条，含以后新增）`;
  } else if (selected === 0) {
    summary.textContent = "不展示任何路由链路";
  } else {
    summary.textContent = `仅展示所选 ${selected} / ${inputs.length} 条`;
  }
}

function setLanRouteSelection(check) {
  for (const input of lanRouteInputs()) {
    input.checked = typeof check === "function" ? check(input.checked) : check;
  }
  updateLanRouteSelectionSummary();
}

function renderLanRouteOptions() {
  const container = $("#lan-route-options");
  if (!container || !lanState) return;
  const routes = (state?.providers || []).flatMap((provider) =>
    (provider.models || []).map((model) => ({
      routeId: model.routeId,
      displayName: model.displayName || model.routeId,
      providerName: provider.name || provider.id,
      enabled: model.enabled !== false,
    })),
  );
  const visible = lanState.configured?.visibleRouteIds;
  const visibleKey = Array.isArray(visible) ? visible.join("\u001f") : "*";
  const routesKey = routes
    .map(
      (route) =>
        `${route.routeId}\u001e${route.displayName}\u001e${route.providerName}\u001e${route.enabled ? "1" : "0"}`,
    )
    .join("\u001d");
  const signature = `${routesKey}\u001c${visibleKey}`;
  if (signature === lanRouteOptionsSignature) return;
  lanRouteOptionsSignature = signature;
  container.innerHTML = routes.length
    ? routes
        .map(
          (route) => `<label class="lan-route-option">
            <input type="checkbox" data-lan-route-id="${escapeHtml(route.routeId)}" />
            <span class="lan-route-option-text">
              <strong>${escapeHtml(route.displayName)}</strong>
              <code>${escapeHtml(route.providerName)} · ${escapeHtml(route.routeId)}</code>
            </span>
            <span class="badge ${route.enabled ? "good" : "warn"}">${route.enabled ? "ON" : "OFF"}</span>
          </label>`,
        )
        .join("")
    : '<span class="muted">尚无可展示的路由链路。</span>';
  const allowed = Array.isArray(visible) ? new Set(visible) : null;
  for (const input of lanRouteInputs()) {
    input.checked = allowed === null || allowed.has(input.dataset.lanRouteId);
  }
  updateLanRouteSelectionSummary();
}

function renderLan() {
  if (!lanState) return;
  const pill = $("#lan-status-pill");
  const running = lanState.running;
  pill.className = `status-pill ${running ? "online" : "offline"}`;
  $("#lan-status-text").textContent = running
    ? lanState.managed
      ? "联网入口运行中"
      : "联网入口运行中 · 独立进程"
    : "联网入口已停止";
  const urls = lanState.urls || [];
  const preferred = urls[0];
  const webEnabled = lanState.configured.webuiEnabled;
  $("#lan-webui-url").textContent = webEnabled && preferred
    ? preferred.webui
    : "外连 WebUI 已关闭";
  $("#lan-api-url").textContent = preferred?.api || "未找到局域网 IPv4 地址";
  $("#lan-auto-start").checked = lanState.configured.autoStart;
  $("#lan-auth-mode").value = lanState.configured.authMode;
  $("#lan-webui-access").value = webEnabled
    ? lanState.configured.webuiAccess
    : "off";
  $("#lan-device-log-enabled").value = lanState.configured.deviceLoggingEnabled
    ? "on"
    : "off";
  $("#lan-start-button").disabled = running;
  $("#lan-stop-button").disabled = !running || !lanState.managed;
  $("#lan-restart-button").disabled = false;
  $("#lan-message").textContent = lanState.lastError
    ? `最近错误：${lanState.lastError}`
    : running
      ? `发现端口 UDP ${lanState.configured.discoveryPort} · ${lanState.keys.length} 把 Key · ${lanState.configured.host}:${lanState.configured.port}`
      : `自动启动：${lanState.configured.autoStart ? "开启" : "关闭"} · 本机核心 8920 不受影响`;
  const keyList = $("#lan-key-list");
  keyList.innerHTML = lanState.keys.length
    ? lanState.keys
        .map(
          (key) => `<div class="lan-key-item">
            <span><strong>${escapeHtml(key.label)}</strong> · <code>${escapeHtml(key.masked)}</code></span>
            <button class="mini-button danger" data-revoke-lan-key="${escapeHtml(key.id)}">撤销</button>
          </div>`,
        )
        .join("")
    : '<div class="muted">尚未创建外连 Key。鉴权开启时，外连推理和 WebUI 均无法通过。</div>';
  renderLanRouteOptions();
}

async function refreshLan() {
  try {
    lanState = await api("/api/lan/status");
    renderLan();
    if (state) {
      renderProviders();
      renderStatus();
    }
  } catch (error) {
    $("#lan-status-pill").className = "status-pill offline";
    $("#lan-status-text").textContent = "读取失败";
    $("#lan-message").textContent = error.message;
  }
}

async function detectExternalUi() {
  try {
    const response = await fetch("/lan/session", { credentials: "same-origin" });
    if (!response.ok) return;
    externalUi = await response.json();
    $("#lan-remote-bar").hidden = false;
    $("#lan-remote-mode").textContent = externalUi.readOnly
      ? "只读模式 · 可在主机本地控制台切换为完整控制"
      : "完整控制模式 · 修改会直接作用于主路由器";
    if (externalUi.readOnly) document.body.classList.add("external-readonly");
  } catch {
    // The core loopback console does not expose /lan/session.
  }
}

async function runLanAction(action) {
  const button = $(`#lan-${action}-button`);
  setBusy(button, true);
  try {
    lanState = await api(`/api/lan/${action}`, { method: "POST" });
    renderLan();
    showToast(
      action === "start"
        ? "局域网联网入口已启动"
        : action === "stop"
          ? "局域网联网入口已停止"
          : "局域网联网入口已重启",
    );
  } catch (error) {
    showToast(error.message);
    await refreshLan();
  } finally {
    setBusy(button, false);
  }
}

function setBusy(element, busy) {
  element?.classList.toggle("loading", busy);
}

function externalVisibleRouteIds() {
  if (!externalUi?.external) return null;
  const visible = lanState?.configured?.visibleRouteIds;
  return Array.isArray(visible) ? visible : null;
}

function visibleProvidersForLan() {
  const providers = state?.providers || [];
  const visible = externalVisibleRouteIds();
  if (visible === null) return providers;
  const allowed = new Set(visible);
  return providers
    .map((provider) => ({
      ...provider,
      models: (provider.models || []).filter((model) =>
        allowed.has(model.routeId),
      ),
    }))
    .filter((provider) => provider.models.length > 0);
}

function visibleModelCountForLan() {
  const models = state?.models || [];
  const visible = externalVisibleRouteIds();
  if (visible === null) return models.length;
  const allowed = new Set(visible);
  return models.filter((model) => allowed.has(model.routeId)).length;
}

function renderStatus() {
  elements.status.className = "status-pill online";
  elements.status.innerHTML = '<span class="status-dot"></span><span>运行中</span>';
  elements.baseUrl.textContent = state.baseUrl;
  elements.runtimeMeta.textContent = `v${state.version} · 已运行 ${Math.floor(
    state.uptimeSeconds / 60,
  )} 分钟 · ${visibleModelCountForLan()} 个模型`;
}

function renderStats() {
  const today = state.stats.today;
  const total = state.stats.totals;
  $("#stat-requests").textContent = formatNumber(today.requests);
  $("#stat-success").textContent = `成功率 ${
    today.requests ? Math.round((today.successes / today.requests) * 100) : 0
  }%`;
  $("#stat-tokens").textContent = formatCompact(today.totalTokens);
  $("#stat-token-detail").textContent = `输入 ${formatCompact(
    today.inputTokens,
  )} · 输出 ${formatCompact(today.outputTokens)}`;
  $("#stat-traffic").textContent = formatBytes(today.trafficBytes);
  $("#stat-traffic-detail").textContent = `请求 ${formatBytes(
    today.requestBytes,
  )} · 响应 ${formatBytes(today.responseBytes)}`;
  $("#stat-latency").textContent = `${formatNumber(today.averageLatencyMs)} ms`;
  $("#stat-total").textContent = `累计 ${formatNumber(total.requests)} 次请求`;
}

function protocolBadge(apiFormat) {
  if (apiFormat === "chat") return "CHAT";
  if (apiFormat === "anthropic") return "ANTHROPIC";
  if (apiFormat === "auto") return "AUTO";
  return "RESPONSES";
}

function clientSupportBadge(apiFormat) {
  if (apiFormat === "auto") return "CODEX + CHAT + CLAUDE";
  if (apiFormat === "anthropic") return "ANTHROPIC CLIENT";
  if (apiFormat === "responses") return "CODEX";
  return "CHAT CLIENT";
}

function providerCard(provider) {
  const models = provider.models || [];
  const codexCompatible =
    provider.apiFormat === "responses" || provider.apiFormat === "auto";
  const modelRows = models.length
    ? models
        .map(
          (model) => `
          <div class="model-row">
            <div>
              <div class="model-name">
                ${escapeHtml(model.displayName)}
                <span class="badge ${model.enabled ? "good" : "warn"}">${
                  model.enabled ? "ON" : "OFF"
                }</span>
              </div>
              <div class="model-id">${escapeHtml(model.routeId)} ← ${escapeHtml(
                model.upstreamId,
              )} · ${contextModeMarkup(model.contextWindow)} · ${
                model.reasoningLevels?.join(" / ") || "high"
              }</div>
              <div class="model-id">能力：${escapeHtml(
                (model.capabilities || ["chat"]).join(" · "),
              )}</div>
            </div>
            <div class="model-actions">
              <button class="mini-button" data-action="test" data-provider-id="${escapeHtml(
                provider.id,
              )}" data-route-id="${escapeHtml(model.routeId)}">测试</button>
              <button class="mini-button" data-action="edit-model" data-provider-id="${escapeHtml(
                provider.id,
              )}" data-route-id="${escapeHtml(model.routeId)}">编辑</button>
              <button class="mini-button danger" data-action="delete-model" data-provider-id="${escapeHtml(
                provider.id,
              )}" data-route-id="${escapeHtml(model.routeId)}">删除</button>
            </div>
          </div>`,
        )
        .join("")
    : '<div class="empty-state">尚未配置模型。可以手动添加或从供应商发现。</div>';

  return `
    <article class="panel provider-card">
      <div class="provider-head">
        <div class="provider-title">
          <div class="provider-avatar">${escapeHtml(
            provider.name.slice(0, 2).toUpperCase(),
          )}</div>
          <div>
            <h3>${escapeHtml(provider.name)}</h3>
            <code>${escapeHtml(provider.id)}</code>
          </div>
        </div>
        <div class="provider-badges">
          <span class="badge ${provider.enabled ? "good" : "warn"}">${
            provider.enabled ? "ENABLED" : "DISABLED"
          }</span>
          <span class="badge">${protocolBadge(provider.apiFormat)}</span>
          <span class="badge ${codexCompatible ? "good" : ""}">${
            clientSupportBadge(provider.apiFormat)
          }</span>
        </div>
      </div>
      <div class="provider-url">${escapeHtml(provider.baseUrl)}</div>
      <div class="provider-actions">
        <button class="mini-button" data-action="edit" data-provider-id="${escapeHtml(
          provider.id,
        )}">编辑连接</button>
        <button class="mini-button" data-action="discover" data-provider-id="${escapeHtml(
          provider.id,
        )}">发现模型</button>
        <button class="mini-button" data-action="add-model" data-provider-id="${escapeHtml(
          provider.id,
        )}">＋ 添加模型</button>
        <button class="mini-button danger" data-action="delete-provider" data-provider-id="${escapeHtml(
          provider.id,
        )}">删除供应商</button>
      </div>
      <div class="model-list">${modelRows}</div>
    </article>`;
}

function renderProviders() {
  const providers = visibleProvidersForLan();
  elements.providerCount.textContent = `${providers.length} 家供应商 · ${visibleModelCountForLan()} 个路由`;
  elements.providerGrid.innerHTML = providers.length
    ? providers.map(providerCard).join("")
    : `<article class="panel empty-state">${
        externalUi?.external
          ? "局域网入口当前未展示任何路由链路，请在「局域网联网入口」设置中勾选要展示的路由链路。"
          : "还没有供应商，点击右上角添加。"
      }</article>`;
}

function renderRequests() {
  const rows = state.stats.recent || [];
  elements.requestBody.innerHTML = rows.length
    ? [...rows]
        .reverse()
        .map((entry) => {
          const statusClass =
            entry.status >= 200 && entry.status < 300
              ? "status-ok"
              : "status-error";
          return `<tr>
            <td>${formatTime(entry.time)}</td>
            <td>${escapeHtml(entry.device?.name || "—")}</td>
            <td><code>${escapeHtml(entry.routeId || entry.model || "—")}</code></td>
            <td>${escapeHtml(entry.providerName || entry.providerId || "—")}</td>
            <td class="${statusClass}">${entry.status || "—"}</td>
            <td>${formatTokenDetail(entry.tokens)}</td>
            <td>${formatNumber(entry.latencyMs)} ms</td>
          </tr>`;
        })
        .join("")
    : '<tr><td colspan="7" class="empty-state">还没有请求记录</td></tr>';
}

function renderDevices() {
  const devices = state.devices?.devices || [];
  $("#device-count").textContent = `${devices.length} 台设备`;
  $("#device-list").innerHTML = devices.length
    ? devices
        .map((device) => {
          const providers = (device.providers || [])
            .map(
              (item) => `<div class="device-provider-row">
                <span>${escapeHtml(item.providerName || item.providerId)} · ${formatNumber(item.requests)} 次</span>
                <span>${formatCompact(item.totalTokens)} tok · 缓存 ${item.cacheHitRate}%</span>
              </div>`,
            )
            .join("");
          const models = (device.models || [])
            .map(
              (item) => `<div class="device-model-row">
                <span>${escapeHtml(item.routeId)} → ${escapeHtml(item.providerId)}</span>
                <span>${formatCompact(item.totalTokens)} tok</span>
              </div>`,
            )
            .join("");
          return `<article class="device-card">
            <div class="device-card-head">
              <div>
                <h3>${escapeHtml(device.name)}</h3>
                <div class="device-meta">${escapeHtml((device.ips || []).join(", ") || "无 IP")} · ${escapeHtml(device.credentialMasked || "未记录凭据")} · ${escapeHtml(device.lastVia || "")}</div>
                <div class="device-meta" title="${escapeHtml((device.userAgents || [])[0] || "")}">${escapeHtml(((device.userAgents || [])[0] || "无浏览器标识").slice(0, 92))}</div>
              </div>
              <span class="badge good">最近 ${formatTime(device.lastSeen)}</span>
            </div>
            <div class="device-metrics">
              <div><span>请求 / 成功</span><strong>${formatNumber(device.requests)} / ${formatNumber(device.successes)}</strong></div>
              <div><span>总 Tokens</span><strong>${formatCompact(device.totalTokens)}</strong></div>
              <div><span>输入 / 输出</span><strong>${formatCompact(device.inputTokens)} / ${formatCompact(device.outputTokens)}</strong></div>
              <div><span>缓存命中率</span><strong class="cache">${device.cacheHitRate}%</strong></div>
            </div>
            <div class="device-meta">输入 ${formatNumber(device.inputTokens)} · 输出 ${formatNumber(device.outputTokens)} · 缓存命中 ${formatNumber(device.cachedTokens)} · 错误 ${formatNumber(device.errors)}</div>
            <div class="device-breakdown">
              <div class="device-breakdown-title">按提供商</div>
              ${providers || '<div class="device-meta">尚无推理请求</div>'}
            </div>
            <div class="device-breakdown">
              <div class="device-breakdown-title">按模型与 Token</div>
              ${models || '<div class="device-meta">尚无推理请求</div>'}
            </div>
          </article>`;
        })
        .join("")
    : '<div class="empty-state">还没有设备访问记录。设备登录外连 WebUI 或使用 API Key 发起请求后会出现在这里。</div>';

  const select = $("#device-log-select");
  const current = selectedDeviceLog;
  select.innerHTML = `<option value="">全部设备</option>${devices
    .map(
      (device) =>
        `<option value="${escapeHtml(device.id)}">${escapeHtml(device.name)}</option>`,
    )
    .join("")}`;
  select.value = devices.some((device) => device.id === current) ? current : "";
  if (!devices.some((device) => device.id === current)) selectedDeviceLog = "";
}

function renderDeviceLog() {
  const rows = [...deviceLogEntries].reverse();
  $("#device-log-body").innerHTML = rows.length
    ? rows
        .map(
          (entry) => `<tr>
            <td>${formatTime(entry.time)}</td>
            <td>${escapeHtml(entry.device?.name || "—")}</td>
            <td><code>${escapeHtml(entry.routeId || entry.model || "—")}</code><br><span class="muted">${escapeHtml(entry.providerName || entry.providerId || "—")}</span></td>
            <td class="${entry.status >= 200 && entry.status < 300 ? "status-ok" : "status-error"}">${entry.status || "—"}</td>
            <td>${formatTokenDetail(entry.tokens)}</td>
            <td>${formatNumber(entry.latencyMs)} ms</td>
          </tr>`,
        )
        .join("")
    : '<tr><td colspan="6" class="empty-state">所选设备还没有详细请求日志</td></tr>';
  $("#device-log-note").textContent = deviceLogRecorded
    ? `显示最近 ${rows.length} 条；设备日志与总日志分别持久化，互不覆盖。`
    : "分设备详细日志已关闭：新请求只写入总日志，设备只更新累计次数、Token、缓存和提供商分布；已有设备日志保留。";
}

async function refreshDeviceLog() {
  try {
    const query = new URLSearchParams({ limit: "300" });
    if (selectedDeviceLog) query.set("deviceId", selectedDeviceLog);
    const result = await api(`/api/device-log?${query}`);
    deviceLogEntries = result.entries || [];
    deviceLogRecorded = result.recorded !== false;
    renderDeviceLog();
  } catch {
    deviceLogEntries = [];
    renderDeviceLog();
  }
}

function appendLog(event) {
  if (pausedLogs) return;
  const line = document.createElement("div");
  line.className = "log-line";
  line.innerHTML = `
    <span class="log-time">${formatTime(event.time)}</span>
    <span class="log-level ${escapeHtml(event.level || "info")}">${escapeHtml(
      (event.level || "info").toUpperCase(),
    )}</span>
    <span>${escapeHtml(event.message || "")}</span>`;
  elements.terminal.appendChild(line);
  while (elements.terminal.children.length > 500) {
    elements.terminal.firstElementChild.remove();
  }
  elements.terminal.scrollTop = elements.terminal.scrollHeight;
}

function renderLogs(logs) {
  elements.terminal.innerHTML = "";
  for (const event of logs) appendLog(event);
}

function renderAll() {
  renderStatus();
  renderStats();
  renderProviders();
  renderRequests();
  renderDevices();
  if (!elements.terminal.children.length) renderLogs(state.logs || []);
}

async function refreshState() {
  try {
    state = await api("/api/state");
    renderAll();
    renderLanRouteOptions();
    await refreshDeviceLog();
  } catch (error) {
    elements.status.className = "status-pill offline";
    elements.status.innerHTML =
      '<span class="status-dot"></span><span>离线</span>';
    elements.runtimeMeta.textContent = error.message;
  }
}

function openProviderDialog(provider = null) {
  $("#provider-dialog-title").textContent = provider ? "编辑供应商" : "添加供应商";
  $("#provider-original-id").value = provider?.id || "";
  $("#provider-id").value = provider?.id || "";
  $("#provider-id").disabled = Boolean(provider);
  $("#provider-name").value = provider?.name || "";
  $("#provider-base-url").value = provider?.baseUrl || "";
  $("#provider-api-format").value = provider?.apiFormat || "responses";
  $("#provider-auth-type").value = provider?.authType || "bearer";
  $("#provider-api-key").value = "";
  $("#provider-api-key").placeholder = provider?.apiKeyConfigured
    ? "已配置，留空保持不变"
    : "输入 API Key";
  $("#provider-enabled").checked = provider?.enabled !== false;
  $("#provider-clear-key").checked = false;
  elements.providerDialog.showModal();
}

function providerById(id) {
  return state.providers.find((provider) => provider.id === id);
}

function openModelDialog(providerId, model = null) {
  const provider = providerById(providerId);
  $("#model-dialog-title").textContent = model ? "编辑模型" : "添加模型";
  $("#model-provider-id").value = providerId;
  $("#model-original-route-id").value = model?.routeId || "";
  $("#model-upstream-id").value = model?.upstreamId || "";
  $("#model-route-id").value =
    model?.routeId || (provider ? `${provider.id}/` : "");
  $("#model-display-name").value = model?.displayName || "";
  $("#model-context-window").value =
    model?.contextWindow || ONE_MILLION_CONTEXT;
  updateContextModeHint();
  $("#model-input-modalities").value = model
    ? model.inputModalities?.includes("image")
      ? "text,image"
      : "text"
    : DEFAULT_NEW_MODEL_INPUT_MODALITIES;
  const levels =
    model?.reasoningLevels || DEFAULT_NEW_MODEL_REASONING_LEVELS;
  for (const option of $("#model-reasoning-levels").options) {
    option.selected = levels.includes(option.value);
  }
  updateReasoningDefaultOptions(model?.defaultReasoningLevel || "high");
  const capabilities = model?.capabilities || ["chat"];
  for (const capability of [
    "chat",
    "image_generation",
    "image_edit",
    "responses_image_tool",
  ]) {
    $(`#cap-${capability.replaceAll("_", "-")}`).checked =
      capabilities.includes(capability);
  }
  $("#model-enabled").checked = model?.enabled !== false;
  $("#model-description").value = model?.description || "";
  elements.modelDialog.showModal();
}

function updateReasoningDefaultOptions(preferred = "high") {
  const selected = [
    ...$("#model-reasoning-levels").selectedOptions,
  ].map((option) => option.value);
  const defaultSelect = $("#model-default-reasoning");
  defaultSelect.innerHTML = selected
    .map(
      (level) =>
        `<option value="${escapeHtml(level)}">${escapeHtml(level)}</option>`,
    )
    .join("");
  if (selected.includes(preferred)) defaultSelect.value = preferred;
  else if (selected.includes("high")) defaultSelect.value = "high";
  else if (selected.length) defaultSelect.value = selected[0];
}

async function discoverModels(providerId) {
  const provider = providerById(providerId);
  if (!provider) return;
  elements.discoveryDialog.dataset.providerId = providerId;
  $("#discovery-title").textContent = `发现模型 · ${provider.name}`;
  $("#discovery-summary").textContent = "正在请求供应商 /models…";
  $("#discovery-list").innerHTML = '<div class="empty-state">加载中…</div>';
  elements.discoveryDialog.showModal();

  try {
    const result = await api(`/api/providers/${encodeURIComponent(providerId)}/discover`, {
      method: "POST",
    });
    $("#discovery-summary").textContent = `发现 ${result.count} 个模型；点击添加后可调整路由 ID。`;
    $("#discovery-list").innerHTML = result.models.length
      ? result.models
          .map(
            (model) => `
            <div class="discovery-item">
              <div>
                <code>${escapeHtml(model.id)}</code>
                <div class="model-id">${
                  model.contextWindow
                    ? `供应商自报 ${formatCompact(model.contextWindow)} tokens · `
                    : ""
                }新增路由默认 ${contextModeMarkup(ONE_MILLION_CONTEXT)}</div>
              </div>
              <button class="mini-button" data-discovered-id="${escapeHtml(
                model.id,
              )}">添加</button>
            </div>`,
          )
          .join("")
      : '<div class="empty-state">供应商没有返回模型。</div>';
  } catch (error) {
    $("#discovery-summary").textContent = error.message;
    $("#discovery-list").innerHTML = "";
  }
}

async function runModelTest(providerId, routeId) {
  elements.testDialog.showModal();
  elements.testOutput.textContent = "测试中，请稍候…";
  try {
    const result = await api(`/api/providers/${encodeURIComponent(providerId)}/test`, {
      method: "POST",
      body: JSON.stringify({ routeId }),
    });
    elements.testOutput.textContent = JSON.stringify(result, null, 2);
    await refreshState();
  } catch (error) {
    elements.testOutput.textContent = `测试失败：${error.message}`;
  }
}

elements.providerGrid.addEventListener("click", async (event) => {
  const button = event.target.closest("[data-action]");
  if (!button) return;
  const action = button.dataset.action;
  const providerId = button.dataset.providerId;
  const routeId = button.dataset.routeId;
  const provider = providerById(providerId);
  const model = provider?.models.find((item) => item.routeId === routeId);

  if (action === "edit") openProviderDialog(provider);
  if (action === "add-model") openModelDialog(providerId);
  if (action === "edit-model") openModelDialog(providerId, model);
  if (action === "discover") await discoverModels(providerId);
  if (action === "test") await runModelTest(providerId, routeId);

  if (action === "delete-model") {
    if (!confirm(`删除模型路由 ${routeId}？`)) return;
    try {
      await api(
        `/api/providers/${encodeURIComponent(providerId)}/models/${encodeURIComponent(routeId)}`,
        { method: "DELETE" },
      );
      showToast("模型已删除");
      await refreshState();
    } catch (error) {
      showToast(error.message);
    }
  }

  if (action === "delete-provider") {
    if (!confirm(`删除供应商 ${provider?.name || providerId} 及其全部模型？`)) return;
    try {
      await api(`/api/providers/${encodeURIComponent(providerId)}`, {
        method: "DELETE",
      });
      showToast("供应商已删除");
      await refreshState();
    } catch (error) {
      showToast(error.message);
    }
  }
});

elements.providerForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (event.submitter?.value === "cancel") {
    elements.providerDialog.close();
    return;
  }
  const originalId = $("#provider-original-id").value;
  const payload = {
    id: $("#provider-id").value.trim(),
    name: $("#provider-name").value.trim(),
    baseUrl: $("#provider-base-url").value.trim(),
    apiFormat: $("#provider-api-format").value,
    authType: $("#provider-auth-type").value,
    apiKey: $("#provider-api-key").value.trim(),
    enabled: $("#provider-enabled").checked,
    clearApiKey: $("#provider-clear-key").checked,
  };
  try {
    await api(originalId ? `/api/providers/${encodeURIComponent(originalId)}` : "/api/providers", {
      method: originalId ? "PUT" : "POST",
      body: JSON.stringify(payload),
    });
    elements.providerDialog.close();
    showToast(originalId ? "供应商已更新" : "供应商已添加");
    await refreshState();
  } catch (error) {
    showToast(error.message);
  }
});

$("#model-upstream-id").addEventListener("input", (event) => {
  const routeInput = $("#model-route-id");
  const original = $("#model-original-route-id").value;
  if (original) return;
  const providerId = $("#model-provider-id").value;
  routeInput.value = event.target.value ? `${providerId}/${event.target.value}` : `${providerId}/`;
});

$("#model-reasoning-levels").addEventListener("change", () => {
  updateReasoningDefaultOptions($("#model-default-reasoning").value);
});
$("#model-context-window").addEventListener("input", updateContextModeHint);

elements.modelForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (event.submitter?.value === "cancel") {
    elements.modelDialog.close();
    return;
  }
  const providerId = $("#model-provider-id").value;
  const originalRouteId = $("#model-original-route-id").value;
  const payload = {
    upstreamId: $("#model-upstream-id").value.trim(),
    routeId: $("#model-route-id").value.trim(),
    displayName: $("#model-display-name").value.trim(),
    contextWindow: Number($("#model-context-window").value),
    inputModalities: $("#model-input-modalities").value.split(","),
    enabled: $("#model-enabled").checked,
    description: $("#model-description").value.trim(),
    reasoningLevels: [
      ...$("#model-reasoning-levels").selectedOptions,
    ].map((option) => option.value),
    defaultReasoningLevel: $("#model-default-reasoning").value || "high",
    capabilities: [
      "chat",
      "image_generation",
      "image_edit",
      "responses_image_tool",
    ].filter((capability) =>
      $(`#cap-${capability.replaceAll("_", "-")}`).checked,
    ),
  };
  try {
    const path = originalRouteId
      ? `/api/providers/${encodeURIComponent(providerId)}/models/${encodeURIComponent(originalRouteId)}`
      : `/api/providers/${encodeURIComponent(providerId)}/models`;
    await api(path, {
      method: originalRouteId ? "PUT" : "POST",
      body: JSON.stringify(payload),
    });
    elements.modelDialog.close();
    showToast(originalRouteId ? "模型已更新" : "模型已添加");
    await refreshState();
  } catch (error) {
    showToast(error.message);
  }
});

$("#discovery-list").addEventListener("click", (event) => {
  const button = event.target.closest("[data-discovered-id]");
  if (!button) return;
  const providerKey = elements.discoveryDialog.dataset.providerId || "";
  const id = button.dataset.discoveredId;
  elements.discoveryDialog.close();
  openModelDialog(providerKey);
  $("#model-upstream-id").value = id;
  $("#model-route-id").value = `${providerKey}/${id}`;
  $("#model-display-name").value = id;
  $("#model-context-window").value = ONE_MILLION_CONTEXT;
  updateContextModeHint();
});

for (const id of ["close-discovery", "close-discovery-button"]) {
  $(`#${id}`).addEventListener("click", () => elements.discoveryDialog.close());
}
for (const id of ["close-test", "close-test-button"]) {
  $(`#${id}`).addEventListener("click", () => elements.testDialog.close());
}

$("#add-provider-button").addEventListener("click", () => openProviderDialog());
$("#refresh-button").addEventListener("click", () => refreshState());
$("#copy-endpoint").addEventListener("click", async () => {
  await navigator.clipboard.writeText(state.baseUrl);
  showToast("API 地址已复制");
});
$("#pause-logs").addEventListener("change", (event) => {
  pausedLogs = event.target.checked;
});
$("#clear-logs").addEventListener("click", () => {
  elements.terminal.innerHTML = "";
});

for (const action of ["start", "stop", "restart"]) {
  $(`#lan-${action}-button`).addEventListener("click", () => runLanAction(action));
}

$("#lan-route-select-all").addEventListener("click", () =>
  setLanRouteSelection(true),
);
$("#lan-route-clear-all").addEventListener("click", () =>
  setLanRouteSelection(false),
);
$("#lan-route-invert").addEventListener("click", () =>
  setLanRouteSelection((checked) => !checked),
);
$("#lan-route-options").addEventListener("change", (event) => {
  if (event.target.matches("input[data-lan-route-id]")) {
    updateLanRouteSelectionSummary();
  }
});

$("#lan-save-settings").addEventListener("click", async (event) => {
  const access = $("#lan-webui-access").value;
  const payload = {
    autoStart: $("#lan-auto-start").checked,
    authMode: $("#lan-auth-mode").value,
    webuiEnabled: access !== "off",
    webuiAccess: access === "full" ? "full" : "readonly",
    deviceLogEnabled: $("#lan-device-log-enabled").value === "on",
  };
  const routeInputs = lanRouteInputs();
  if (routeInputs.length) {
    payload.visibleRouteIds = routeInputs.every((input) => input.checked)
      ? null
      : routeInputs
          .filter((input) => input.checked)
          .map((input) => input.dataset.lanRouteId);
  }
  setBusy(event.currentTarget, true);
  try {
    lanState = await api("/api/lan/settings", {
      method: "PUT",
      body: JSON.stringify(payload),
    });
    renderLan();
    if (state) {
      renderProviders();
      renderStatus();
    }
    await refreshDeviceLog();
    showToast("联网设置已保存并热生效");
  } catch (error) {
    showToast(error.message);
  } finally {
    setBusy(event.currentTarget, false);
  }
});

$("#lan-create-key").addEventListener("click", async (event) => {
  const label = $("#lan-key-label").value.trim() || "external-device";
  setBusy(event.currentTarget, true);
  try {
    const result = await api("/api/lan/keys", {
      method: "POST",
      body: JSON.stringify({ label }),
    });
    $("#lan-key-secret").textContent = result.token;
    $("#lan-key-dialog").showModal();
    $("#lan-key-label").value = "";
    await refreshLan();
  } catch (error) {
    showToast(error.message);
  } finally {
    setBusy(event.currentTarget, false);
  }
});

$("#lan-key-list").addEventListener("click", async (event) => {
  const button = event.target.closest("[data-revoke-lan-key]");
  if (!button) return;
  if (!confirm("撤销后，使用该 Key 的推理客户端和已登录的外连 WebUI 会立即失效。继续？")) return;
  try {
    await api(`/api/lan/keys/${encodeURIComponent(button.dataset.revokeLanKey)}`, {
      method: "DELETE",
    });
    await refreshLan();
    showToast("外连 Key 已撤销");
  } catch (error) {
    showToast(error.message);
  }
});

for (const id of ["close-lan-key", "close-lan-key-button"]) {
  $(`#${id}`).addEventListener("click", () => {
    $("#lan-key-secret").textContent = "";
    $("#lan-key-dialog").close();
  });
}
$("#copy-lan-key").addEventListener("click", async () => {
  await copyText($("#lan-key-secret").textContent);
  showToast("外连 Key 已复制");
});
$("#lan-logout-button").addEventListener("click", async () => {
  await fetch("/lan/logout", { method: "POST", credentials: "same-origin" });
  location.replace("/");
});
$("#device-log-select").addEventListener("change", async (event) => {
  selectedDeviceLog = event.target.value;
  await refreshDeviceLog();
});

function connectEvents() {
  const source = new EventSource("/api/events");
  source.addEventListener("connected", () => {
    elements.status.className = "status-pill online";
    elements.status.innerHTML = '<span class="status-dot"></span><span>实时连接</span>';
  });
  source.addEventListener("log", (event) => {
    try {
      appendLog(JSON.parse(event.data));
    } catch {
      // Ignore malformed event data.
    }
  });
  source.onerror = () => {
    elements.status.className = "status-pill offline";
    elements.status.innerHTML = '<span class="status-dot"></span><span>重连中</span>';
  };
}

async function initialize() {
  await detectExternalUi();
  await Promise.all([refreshState(), refreshLan()]);
  connectEvents();
}

initialize();
setInterval(() => {
  if (state) refreshState();
  refreshLan();
}, 10_000);
