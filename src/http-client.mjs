import http from "node:http";
import https from "node:https";
import tls from "node:tls";

class NodeHttpResponse {
  constructor(response) {
    this.status = response.statusCode || 0;
    this.ok = this.status >= 200 && this.status < 300;
    this.headers = new Headers();
    for (const [name, value] of Object.entries(response.headers)) {
      if (value !== undefined) {
        this.headers.set(name, Array.isArray(value) ? value.join(", ") : value);
      }
    }
    this.body = response;
  }

  async text() {
    const chunks = [];
    for await (const chunk of this.body) chunks.push(chunk);
    return Buffer.concat(chunks).toString("utf8");
  }
}

function shouldBypassProxy(hostname) {
  const host = hostname.toLowerCase();
  return (
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "::1" ||
    host.endsWith(".localhost") ||
    host.endsWith(".ccsw")
  );
}

function normalizedHeaders(input = {}) {
  const headers = {};
  const source =
    input instanceof Headers ? Object.fromEntries(input.entries()) : input;
  for (const [name, value] of Object.entries(source)) {
    if (value !== undefined && value !== null) headers[name] = String(value);
  }
  return headers;
}

function abortError(signal) {
  return signal?.reason instanceof Error
    ? signal.reason
    : new Error("Request aborted");
}

function connectTunnel({ proxy, targetHost, targetPort, signal, proxyHeaders }) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError(signal));
      return;
    }

    const request = http.request({
      hostname: proxy.hostname,
      port: proxy.port || 80,
      method: "CONNECT",
      path: `${targetHost}:${targetPort}`,
      headers: {
        host: `${targetHost}:${targetPort}`,
        ...proxyHeaders,
      },
    });

    const onAbort = () => {
      request.destroy(abortError(signal));
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    request.setTimeout(45_000, () => {
      request.destroy(new Error("Proxy CONNECT timeout"));
    });
    request.once("connect", (response, socket, head) => {
      signal?.removeEventListener("abort", onAbort);
      if (response.statusCode !== 200) {
        socket.destroy();
        reject(
          new Error(`Proxy CONNECT returned HTTP ${response.statusCode}`),
        );
        return;
      }
      if (head.length) socket.unshift(head);
      resolve(socket);
    });
    request.once("error", reject);
    request.end();
  });
}

async function requestThroughProxy(url, options, proxyUrl) {
  const proxy = proxyUrl instanceof URL ? proxyUrl : new URL(proxyUrl);
  const target = new URL(url);
  const headers = normalizedHeaders(options.headers);
  headers.host = target.host;

  const proxyHeaders = {};
  if (proxy.username || proxy.password) {
    const credentials = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(
      proxy.password,
    )}`;
    proxyHeaders["proxy-authorization"] =
      `Basic ${Buffer.from(credentials).toString("base64")}`;
  }

  if (target.protocol === "http:") {
    return new Promise((resolve, reject) => {
      const request = http.request(
        {
          hostname: proxy.hostname,
          port: proxy.port || 80,
          method: options.method || "GET",
          path: target.href,
          headers: {
            ...headers,
            ...proxyHeaders,
          },
        },
        (response) => resolve(new NodeHttpResponse(response)),
      );
      const onAbort = () => request.destroy(abortError(options.signal));
      options.signal?.addEventListener("abort", onAbort, { once: true });
      request.once("close", () => {
        options.signal?.removeEventListener("abort", onAbort);
      });
      request.once("error", reject);
      if (options.body) request.write(options.body);
      request.end();
    });
  }

  const tunnel = await connectTunnel({
    proxy,
    targetHost: target.hostname,
    targetPort: Number(target.port || 443),
    signal: options.signal,
    proxyHeaders,
  });

  const secureSocket = tls.connect({
    socket: tunnel,
    servername: target.hostname,
    rejectUnauthorized: true,
  });
  await new Promise((resolve, reject) => {
    secureSocket.once("secureConnect", resolve);
    secureSocket.once("error", reject);
  });

  const agent = new https.Agent({ keepAlive: false });
  agent.createConnection = () => secureSocket;

  return new Promise((resolve, reject) => {
    const request = https.request(
      target,
      {
        method: options.method || "GET",
        headers,
        agent,
      },
      (response) => resolve(new NodeHttpResponse(response)),
    );
    const onAbort = () => {
      request.destroy(abortError(options.signal));
      secureSocket.destroy();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    request.once("close", () => {
      options.signal?.removeEventListener("abort", onAbort);
    });
    request.once("error", reject);
    if (options.body) request.write(options.body);
    request.end();
  });
}

export function fetchUpstream(url, options = {}, proxyUrl = "") {
  if (!proxyUrl) return fetch(url, options);
  const target = new URL(url);
  if (shouldBypassProxy(target.hostname)) return fetch(url, options);
  return requestThroughProxy(url, options, proxyUrl);
}
