import { StringDecoder } from "node:string_decoder";
import { Transform } from "node:stream";

const GOALS_NAMESPACE = Object.freeze({
  type: "namespace",
  name: "goals",
  description: "Tools in the goals namespace.",
  tools: [
    {
      type: "function",
      name: "get_goal",
      description:
        "Get the current goal for this thread, including status, budgets, token and elapsed-time usage, and remaining token budget.",
      parameters: {
        type: "object",
        properties: {},
        additionalProperties: false,
      },
      strict: false,
    },
    {
      type: "function",
      name: "update_goal",
      description:
        "Update the existing goal. Set status to paused only at the user's explicit request. Set it to complete only when the objective has actually been achieved and no required work remains. Set it to blocked only after the same blocking condition has repeated for at least three consecutive goal turns and the agent is at an impasse. Do not mark a goal complete merely because a budget is nearly exhausted.",
      parameters: {
        type: "object",
        properties: {
          status: {
            type: "string",
            description:
              "Required. paused requires an explicit user request. complete requires verified achievement. blocked requires the same blocking condition across at least three consecutive goal turns.",
            enum: ["complete", "blocked", "paused"],
          },
        },
        required: ["status"],
        additionalProperties: false,
      },
      strict: false,
    },
  ],
});

function isLocalQwen({ routeId, providerId, upstreamId } = {}) {
  return (
    String(providerId || "").toLowerCase() === "qwen4" ||
    /(^|[/_.-])qwen/i.test(String(routeId || "")) ||
    /(^|[/_.-])qwen/i.test(String(upstreamId || ""))
  );
}

function inputText(item) {
  if (typeof item === "string") return item;
  if (!item || typeof item !== "object") return "";
  if (typeof item.text === "string") return item.text;
  if (typeof item.content === "string") return item.content;
  if (!Array.isArray(item.content)) return "";
  return item.content
    .map((part) => {
      if (typeof part === "string") return part;
      return typeof part?.text === "string" ? part.text : "";
    })
    .join("\n");
}

function goalStatusFromText(text) {
  if (
    /User set goal status:\s*"(?:paused|complete|blocked)"/i.test(text) ||
    /User cleared (?:the )?goal/i.test(text)
  ) {
    return "inactive";
  }
  if (
    /User set goal status:\s*"active"/i.test(text) ||
    /User set the goal:/i.test(text) ||
    /<external_goal_objective>/i.test(text) ||
    /Continue working toward the active thread goal/i.test(text)
  ) {
    return "active";
  }
  return null;
}

function goalStatusFromToolOutput(output) {
  let value = output;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      const match = value.match(
        /"goal"\s*:\s*\{[\s\S]*?"status"\s*:\s*"(active|complete|paused|blocked)"/,
      );
      if (!match) return null;
      return match[1] === "active" ? "active" : "inactive";
    }
  }
  const status = value?.goal?.status;
  if (typeof status !== "string") return null;
  return status === "active" ? "active" : "inactive";
}

export function detectGoalContext(payload) {
  const input = Array.isArray(payload?.input)
    ? payload.input
    : typeof payload?.input === "string"
      ? [payload.input]
      : [];
  let latest = null;
  let signal = "none";

  for (const item of input) {
    if (typeof item === "string") {
      const status = goalStatusFromText(item);
      if (status) {
        latest = status;
        signal = "text";
      }
      continue;
    }
    if (!item || typeof item !== "object") continue;

    if (item.type === "function_call_output") {
      const status = goalStatusFromToolOutput(item.output);
      if (status) {
        latest = status;
        signal = "tool_output";
      }
      continue;
    }

    if (
      item.type === "function_call" ||
      item.type === "reasoning" ||
      item.role === "assistant" ||
      item.role === "tool"
    ) {
      continue;
    }
    const status = goalStatusFromText(inputText(item));
    if (status) {
      latest = status;
      signal = "text";
    }
  }

  return {
    active: latest === "active",
    status: latest || "unknown",
    signal,
  };
}

function hasGoalsNamespace(tools) {
  return tools.some(
    (tool) =>
      tool?.type === "namespace" &&
      tool?.name === "goals" &&
      Array.isArray(tool.tools) &&
      tool.tools.some((entry) => entry?.name === "update_goal"),
  );
}

function adaptSpecialToolsForLocalQwen(tools) {
  let changed = false;
  const adapted = tools.map((tool) => {
    if (tool?.type !== "tool_search") return tool;
    changed = true;
    return {
      type: "function",
      name: "tool_search",
      description:
        tool.description ||
        "Search for deferred tools by query and return their callable schemas.",
      parameters: tool.parameters || {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "What capability or tool schema to search for.",
          },
          limit: {
            type: "integer",
            description: "Optional maximum number of tools to return.",
          },
        },
        required: ["query"],
        additionalProperties: false,
      },
      strict: false,
    };
  });
  return { tools: adapted, changed };
}

function parseToolArguments(value) {
  if (value && typeof value === "object") return value;
  if (typeof value !== "string" || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function nativeToolSearchItem(item, status, args = {}) {
  return {
    type: "tool_search_call",
    id: item.id,
    call_id: item.call_id,
    execution: "client",
    status,
    arguments: args,
  };
}

function restoreNativeToolSearchTools(response, specialTools) {
  if (
    !response ||
    typeof response !== "object" ||
    !Array.isArray(response.tools) ||
    !specialTools.length
  ) {
    return response;
  }
  let index = 0;
  return {
    ...response,
    tools: response.tools.map((tool) => {
      if (tool?.type === "function" && tool.name === "tool_search") {
        const original = specialTools[index] || specialTools[0];
        index += 1;
        return original || tool;
      }
      return tool;
    }),
  };
}

function rewriteToolSearchEvent(event, state, specialTools) {
  if (!event || typeof event !== "object") return [event];
  const type = event.type;
  if (type === "response.output_item.added") {
    if (event.item?.type === "function_call" && event.item.name === "tool_search") {
      if (event.item.id) state.toolSearchItemIds.add(event.item.id);
      return [
        {
          ...event,
          item: nativeToolSearchItem(event.item, "in_progress"),
        },
      ];
    }
    return [event];
  }
  if (
    type === "response.function_call_arguments.delta" ||
    type === "response.function_call_arguments.done"
  ) {
    if (state.toolSearchItemIds.has(event.item_id)) return [];
    return [event];
  }
  if (type === "response.output_item.done") {
    if (event.item?.type === "function_call" && event.item.name === "tool_search") {
      if (event.item.id) state.toolSearchItemIds.add(event.item.id);
      return [
        {
          ...event,
          item: nativeToolSearchItem(
            event.item,
            "completed",
            parseToolArguments(event.item.arguments),
          ),
        },
      ];
    }
    return [event];
  }
  if (
    (type === "response.completed" ||
      type === "response.incomplete" ||
      type === "response.failed") &&
    event.response
  ) {
    let response = event.response;
    if (type === "response.completed" && Array.isArray(response.output)) {
      response = {
        ...response,
        output: response.output.map((item) =>
          item?.type === "function_call" && item.name === "tool_search"
            ? nativeToolSearchItem(
                item,
                "completed",
                parseToolArguments(item.arguments),
              )
            : item,
        ),
      };
    }
    response = restoreNativeToolSearchTools(response, specialTools);
    return [{ ...event, response }];
  }
  if (
    event.response &&
    typeof event.response === "object" &&
    /^response\.(created|in_progress|queued)$/.test(type || "")
  ) {
    return [
      {
        ...event,
        response: restoreNativeToolSearchTools(event.response, specialTools),
      },
    ];
  }
  return [event];
}

export function rewriteToolSearchResponseObject(
  response,
  specialTools = [],
) {
  const state = { toolSearchItemIds: new Set() };
  if (Array.isArray(response?.output)) {
    const events = rewriteToolSearchEvent(
      { type: "response.completed", response },
      state,
      specialTools,
    );
    return events[0].response;
  }
  return restoreNativeToolSearchTools(response, specialTools);
}

export function createToolSearchResponseTransform({
  eventStream = true,
  specialTools = [],
} = {}) {
  const state = { toolSearchItemIds: new Set() };
  const decoder = new StringDecoder("utf8");
  const rawChunks = [];
  let pending = "";
  let pendingEvent = null;

  function processLine(line) {
    if (line.startsWith("event:")) {
      pendingEvent = line;
      return null;
    }
    const prefix = pendingEvent ? `${pendingEvent}\n` : "";
    pendingEvent = null;
    if (!line.startsWith("data:")) return `${prefix}${line}`;
    const data = line.slice(5).trim();
    if (!data || data === "[DONE]") return `${prefix}${line}`;
    let event;
    try {
      event = JSON.parse(data);
    } catch {
      return `${prefix}${line}`;
    }
    const rewritten = rewriteToolSearchEvent(event, state, specialTools);
    if (!rewritten.length) return null;
    return (
      prefix +
      rewritten.map((entry) => `data: ${JSON.stringify(entry)}`).join("\n")
    );
  }

  return new Transform({
    transform(chunk, encoding, callback) {
      if (!eventStream) {
        rawChunks.push(Buffer.from(chunk));
        callback();
        return;
      }
      pending += decoder.write(chunk);
      const lines = [];
      let newline;
      while ((newline = pending.indexOf("\n")) >= 0) {
        const line = pending.slice(0, newline).replace(/\r$/, "");
        pending = pending.slice(newline + 1);
        const rewritten = processLine(line);
        if (rewritten !== null) lines.push(`${rewritten}\n`);
      }
      callback(null, lines.join(""));
    },
    flush(callback) {
      if (!eventStream) {
        try {
          const response = JSON.parse(Buffer.concat(rawChunks).toString("utf8"));
          const rewritten = rewriteToolSearchResponseObject(
            response,
            specialTools,
          );
          callback(null, JSON.stringify(rewritten));
        } catch (error) {
          callback(error);
        }
        return;
      }
      pending += decoder.end();
      if (!pending && !pendingEvent) {
        callback();
        return;
      }
      let output = "";
      if (pending) {
        const rewritten = processLine(pending.replace(/\r$/, ""));
        if (rewritten !== null) output += `${rewritten}\n`;
      }
      if (pendingEvent) output += `${pendingEvent}\n`;
      callback(null, output);
    },
  });
}

export function summarizeTools(tools) {
  if (!Array.isArray(tools)) return [];
  const names = [];
  for (const tool of tools) {
    if (!tool || typeof tool !== "object") continue;
    if (tool.type === "namespace") {
      const children = Array.isArray(tool.tools)
        ? tool.tools
            .map((entry) => entry?.name)
            .filter(Boolean)
            .sort()
            .join(",")
        : "";
      names.push(`namespace:${tool.name || "?"}[${children}]`);
    } else {
      const shape =
        tool.type === "function"
          ? ""
          : `[${Object.keys(tool).sort().join(",")}]`;
      names.push(`${tool.type || "unknown"}:${tool.name || "?"}${shape}`);
    }
  }
  return names;
}

export function prepareResponsesPayload(
  payload,
  { routeId, providerId, upstreamId, apiFormat } = {},
) {
  const localQwen =
    apiFormat === "responses" &&
    isLocalQwen({
      routeId: routeId || payload?.model,
      providerId,
      upstreamId,
    });
  const originalTools = Array.isArray(payload?.tools) ? payload.tools : [];
  const goalContext = detectGoalContext(payload);
  const meta = {
    localQwen,
    goalContext,
    toolsBefore: summarizeTools(originalTools),
    goalToolsInjected: false,
    strippedAgentMessages: 0,
    convertedToolSearchItems: 0,
    adaptedToolSearch: false,
  };
  const context = {
    specialTools: originalTools.filter((tool) => tool?.type === "tool_search"),
  };

  if (!localQwen || !payload || typeof payload !== "object") {
    return { payload, meta, context };
  }

  let changed = false;
  let next = payload;
  if (Array.isArray(payload.input)) {
    let strippedAgentMessages = 0;
    let convertedToolSearchItems = 0;
    const normalizedInput = [];
    for (const item of payload.input) {
      if (item?.type === "agent_message") {
        strippedAgentMessages += 1;
        continue;
      }
      if (item?.type === "tool_search_call") {
        normalizedInput.push({
          type: "function_call",
          id: item.id,
          status: "completed",
          call_id: item.call_id,
          name: "tool_search",
          arguments: JSON.stringify(item.arguments || {}),
        });
        convertedToolSearchItems += 1;
        continue;
      }
      if (item?.type === "tool_search_output") {
        normalizedInput.push({
          type: "function_call_output",
          call_id: item.call_id,
          output: JSON.stringify({ tools: item.tools || [] }),
        });
        convertedToolSearchItems += 1;
        continue;
      }
      normalizedInput.push(item);
    }
    if (strippedAgentMessages || convertedToolSearchItems) {
      next = { ...next, input: normalizedInput };
      meta.strippedAgentMessages = strippedAgentMessages;
      meta.convertedToolSearchItems = convertedToolSearchItems;
      changed = true;
    }
  }

  const adaptedTools = adaptSpecialToolsForLocalQwen(originalTools);
  if (adaptedTools.changed) {
    next = {
      ...next,
      tools: adaptedTools.tools,
    };
    meta.adaptedToolSearch = true;
    changed = true;
  }

  const currentTools = adaptedTools.tools;
  if (goalContext.active && !hasGoalsNamespace(currentTools)) {
    next = {
      ...next,
      tools: [...currentTools, GOALS_NAMESPACE],
    };
    meta.goalToolsInjected = true;
    changed = true;
  }

  meta.toolsAfter = summarizeTools(next.tools);
  meta.changed = changed;
  return { payload: next, meta, context };
}

export const __test = {
  GOALS_NAMESPACE,
};
