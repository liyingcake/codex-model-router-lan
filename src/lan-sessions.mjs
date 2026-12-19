import crypto from "node:crypto";

export const LAN_SESSION_COOKIE = "codex_router_lan_session";

export function parseCookies(header) {
  const result = {};
  for (const part of String(header || "").split(";")) {
    const index = part.indexOf("=");
    if (index <= 0) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (name) result[name] = value;
  }
  return result;
}

export function buildSessionCookie(token, maxAgeSeconds) {
  return [
    `${LAN_SESSION_COOKIE}=${token}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Strict",
    `Max-Age=${maxAgeSeconds}`,
  ].join("; ");
}

export function buildExpiredSessionCookie() {
  return `${LAN_SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`;
}

export class LanSessionStore {
  constructor({ maxSessions = 256 } = {}) {
    this.maxSessions = maxSessions;
    this.sessions = new Map();
  }

  prune(now = Date.now()) {
    for (const [token, session] of this.sessions) {
      if (session.expiresAt <= now) this.sessions.delete(token);
    }
  }

  create(keyId, ttlSeconds, now = Date.now()) {
    this.prune(now);
    while (this.sessions.size >= this.maxSessions) {
      this.sessions.delete(this.sessions.keys().next().value);
    }
    const token = crypto.randomBytes(32).toString("base64url");
    this.sessions.set(token, {
      keyId,
      createdAt: now,
      expiresAt: now + ttlSeconds * 1000,
    });
    return token;
  }

  resolve(token, config, now = Date.now()) {
    if (!token) return null;
    const session = this.sessions.get(token);
    if (!session) return null;
    if (session.expiresAt <= now) {
      this.sessions.delete(token);
      return null;
    }
    if (config.auth.mode === "required") {
      const key = config.auth.keys.find(
        (entry) => entry.id === session.keyId && entry.enabled !== false,
      );
      if (!key) {
        this.sessions.delete(token);
        return null;
      }
    }
    return { ...session };
  }

  delete(token) {
    if (token) this.sessions.delete(token);
  }
}

