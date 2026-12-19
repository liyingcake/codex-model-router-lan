import crypto from "node:crypto";

export const API_KEY_PREFIX = "sk-cx-";

export function generateLanApiKey() {
  return `${API_KEY_PREFIX}${crypto.randomBytes(32).toString("base64url")}`;
}

export function hashLanApiKey(value) {
  return crypto
    .createHash("sha256")
    .update(String(value || ""), "utf8")
    .digest("hex");
}

export function maskLanApiKey(value) {
  const text = String(value || "");
  if (text.length <= 12) return "sk-cx-…";
  return `${text.slice(0, 10)}…${text.slice(-4)}`;
}

export function createLanKeyRecord(label) {
  const token = generateLanApiKey();
  const now = new Date().toISOString();
  return {
    token,
    record: {
      id: `key-${crypto.randomBytes(6).toString("hex")}`,
      label: String(label || "unnamed").trim().slice(0, 64) || "unnamed",
      masked: maskLanApiKey(token),
      secretHash: hashLanApiKey(token),
      enabled: true,
      createdAt: now,
    },
  };
}

function credentialsFromHeaders(headers = {}) {
  const candidates = [];
  const authorization = headers.authorization;
  if (typeof authorization === "string") {
    const match = authorization.trim().match(/^Bearer\s+(.+)$/i);
    if (match?.[1]) candidates.push(match[1].trim());
  }

  for (const name of ["x-api-key", "api-key"]) {
    const value = headers[name];
    if (typeof value === "string" && value.trim()) {
      candidates.push(value.trim());
    }
  }

  return [...new Set(candidates)];
}

function hashesMatch(candidate, storedHash) {
  if (!/^[a-f0-9]{64}$/i.test(String(storedHash || ""))) return false;
  const actual = Buffer.from(hashLanApiKey(candidate), "hex");
  const expected = Buffer.from(storedHash, "hex");
  return (
    actual.length === expected.length &&
    crypto.timingSafeEqual(actual, expected)
  );
}

export function authenticateLanRequest(headers, auth) {
  if (auth?.mode !== "required") {
    return { ok: true, mode: "none" };
  }

  const candidates = credentialsFromHeaders(headers);
  if (!candidates.length) {
    return { ok: false, reason: "missing_credentials" };
  }

  for (const key of auth.keys || []) {
    if (!key || key.enabled === false) continue;
    if (candidates.some((candidate) => hashesMatch(candidate, key.secretHash))) {
      return { ok: true, mode: "required", keyId: key.id };
    }
  }

  return { ok: false, reason: "invalid_credentials" };
}

