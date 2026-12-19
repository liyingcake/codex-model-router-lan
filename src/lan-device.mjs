import crypto from "node:crypto";

export const LAN_DEVICE_HEADER = "x-codex-lan-device";

function cleanText(value, limit) {
  return String(value || "")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, limit);
}

function normalizedIp(value) {
  return String(value || "")
    .replace(/^::ffff:/i, "")
    .replace(/^::1$/, "127.0.0.1")
    .slice(0, 64);
}

function friendlyUserAgent(userAgent) {
  if (/iphone/i.test(userAgent)) return "iPhone";
  if (/ipad/i.test(userAgent)) return "iPad";
  if (/android/i.test(userAgent)) return "Android";
  if (/windows/i.test(userAgent)) return "Windows";
  if (/macintosh|mac os x/i.test(userAgent)) return "macOS";
  return "未知客户端";
}

export function buildLanDeviceContext({
  remoteAddress,
  userAgent,
  auth,
  config,
}) {
  const ip = normalizedIp(remoteAddress);
  const ua = cleanText(userAgent, 320);
  const keyId = auth?.keyId || null;
  const key = keyId
    ? (config.auth?.keys || []).find((entry) => entry.id === keyId)
    : null;
  let id;
  let name;
  if (key) {
    id = `key:${key.id}`;
    name = key.label;
  } else {
    const digest = crypto
      .createHash("sha256")
      .update(`${ip}\n${ua}`, "utf8")
      .digest("hex")
      .slice(0, 16);
    id = `visitor:${digest}`;
    name = `${friendlyUserAgent(ua)} · ${ip}`;
  }
  return {
    id,
    name: cleanText(name, 64) || id,
    ip,
    userAgent: ua,
    credentialMasked: key?.masked || (config.auth?.mode === "none" ? "免鉴权" : ""),
    via: cleanText(auth?.via || "api-key", 24),
    logEnabled: config.deviceLogging?.enabled !== false,
  };
}

export function encodeDeviceContext(device) {
  return Buffer.from(JSON.stringify(device), "utf8").toString("base64url");
}

export function decodeDeviceContext(value) {
  if (typeof value !== "string" || value.length > 4096) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (!parsed || typeof parsed !== "object") return null;
    const id = cleanText(parsed.id, 120);
    if (!id) return null;
    return {
      id,
      name: cleanText(parsed.name, 64) || id,
      ip: normalizedIp(parsed.ip),
      userAgent: cleanText(parsed.userAgent, 320),
      credentialMasked: cleanText(parsed.credentialMasked, 80),
      via: cleanText(parsed.via, 24),
      logEnabled: parsed.logEnabled === true,
    };
  } catch {
    return null;
  }
}

