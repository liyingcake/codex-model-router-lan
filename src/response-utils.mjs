import { Transform } from "node:stream";

export function createCaptureTransform(maxBytes) {
  const chunks = [];
  let capturedBytes = 0;
  let totalBytes = 0;

  const transform = new Transform({
    transform(chunk, encoding, callback) {
      totalBytes += chunk.length;
      if (capturedBytes < maxBytes) {
        const remaining = maxBytes - capturedBytes;
        const slice =
          chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        chunks.push(Buffer.from(slice));
        capturedBytes += slice.length;
      }
      callback(null, chunk);
    },
  });

  return {
    transform,
    getText() {
      return Buffer.concat(chunks).toString("utf8");
    },
    getBytes() {
      return totalBytes;
    },
    getCapturedBytes() {
      return capturedBytes;
    },
  };
}

function normalizeUsage(value) {
  if (!value || typeof value !== "object") return undefined;

  const rawInputTokens = Number(
    value.input_tokens ?? value.prompt_tokens ?? value.input ?? 0,
  );
  const cacheCreationTokens = Number(
    value.cache_creation_input_tokens ?? 0,
  );
  const cacheReadTokens = Number(value.cache_read_input_tokens ?? 0);
  // Anthropic reports uncached input_tokens separately from cache tokens.
  const inputTokens = Number.isFinite(rawInputTokens)
    ? rawInputTokens +
      (Number.isFinite(cacheCreationTokens) ? cacheCreationTokens : 0) +
      (Number.isFinite(cacheReadTokens) ? cacheReadTokens : 0)
    : rawInputTokens;
  const outputTokens = Number(
    value.output_tokens ?? value.completion_tokens ?? value.output ?? 0,
  );
  const totalTokens = Number(
    value.total_tokens ?? inputTokens + outputTokens,
  );
  const cachedTokens = Number(
    value.input_tokens_details?.cached_tokens ??
      value.prompt_tokens_details?.cached_tokens ??
      value.cache_read_input_tokens ??
      0,
  );

  if (
    !Number.isFinite(inputTokens) &&
    !Number.isFinite(outputTokens) &&
    !Number.isFinite(totalTokens)
  ) {
    return undefined;
  }

  return {
    inputTokens: Number.isFinite(inputTokens) ? inputTokens : 0,
    outputTokens: Number.isFinite(outputTokens) ? outputTokens : 0,
    totalTokens: Number.isFinite(totalTokens) ? totalTokens : 0,
    cachedTokens: Number.isFinite(cachedTokens) ? cachedTokens : 0,
  };
}

function mergeUsage(previous, next) {
  if (!previous) return next;
  if (!next) return previous;
  const inputTokens = Math.max(previous.inputTokens, next.inputTokens);
  const outputTokens = Math.max(previous.outputTokens, next.outputTokens);
  const cachedTokens = Math.max(previous.cachedTokens, next.cachedTokens);
  return {
    inputTokens,
    outputTokens,
    cachedTokens,
    totalTokens: Math.max(
      previous.totalTokens,
      next.totalTokens,
      inputTokens + outputTokens,
    ),
  };
}

function findUsageInObject(value, depth = 0) {
  if (!value || typeof value !== "object" || depth > 5) return undefined;

  const direct =
    normalizeUsage(value.usage) ||
    normalizeUsage(value.response?.usage) ||
    normalizeUsage(value.metrics?.usage);
  if (direct) return direct;

  for (const key of ["response", "result", "data", "message", "event"]) {
    const nested = findUsageInObject(value[key], depth + 1);
    if (nested) return nested;
  }
  return undefined;
}

export function extractUsage(text, contentType = "") {
  if (!text) return undefined;

  if (contentType.includes("text/event-stream") || text.includes("data:")) {
    let usage;
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        usage = mergeUsage(usage, findUsageInObject(JSON.parse(data)));
      } catch {
        // A partial trailing event is ignored.
      }
    }
    return usage;
  }

  try {
    return findUsageInObject(JSON.parse(text));
  } catch {
    return undefined;
  }
}

function textFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((item) => item?.text || item?.content || "")
    .filter(Boolean)
    .join("");
}

export function extractPreview(text, contentType = "") {
  if (!text) return "";
  if (contentType.includes("text/event-stream") || text.includes("data:")) {
    let preview = "";
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        const item = JSON.parse(data);
        const output = item.response?.output || item.output;
        if (Array.isArray(output)) {
          for (const entry of output) {
            const candidate = textFromContent(entry.content);
            if (candidate) preview = candidate;
          }
        }
        const delta =
          item.delta?.text ||
          item.delta?.content ||
          item.choices?.[0]?.delta?.content;
        if (delta) preview += delta;
      } catch {
        // Ignore partial events.
      }
    }
    return preview.slice(0, 2_000);
  }

  try {
    const data = JSON.parse(text);
    const output = data.output;
    if (Array.isArray(output)) {
      const combined = output
        .map((entry) => textFromContent(entry.content))
        .filter(Boolean)
        .join("");
      if (combined) return combined.slice(0, 2_000);
    }
    return String(
      data.choices?.[0]?.message?.content ||
        data.choices?.[0]?.text ||
        data.output_text ||
        "",
    ).slice(0, 2_000);
  } catch {
    return "";
  }
}
