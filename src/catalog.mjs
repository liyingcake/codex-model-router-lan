import fs from "node:fs";
import path from "node:path";

const GENERIC_INSTRUCTIONS =
  "You are Codex, a coding agent. Work carefully in the user's workspace, use available tools when needed, and report verified results.";
const ROUTER_IDENTITY = JSON.parse(
  fs.readFileSync(new URL("../router-identity.json", import.meta.url), "utf8"),
);

const REASONING_DESCRIPTIONS = {
  none: "Disable additional reasoning",
  minimal: "Minimal additional reasoning",
  low: "Fast responses with lighter reasoning",
  medium: "Balanced speed and reasoning depth",
  high: "Greater reasoning depth for complex problems",
  xhigh: "Extra high reasoning depth",
  max: "Maximum reasoning depth for difficult problems",
  ultra: "Ultra reasoning depth",
};

function genericModelEntry(model, priority) {
  return {
    slug: model.routeId,
    display_name: model.displayName,
    description:
      model.description || `${model.displayName} through codex-model-router.`,
    default_reasoning_level: model.defaultReasoningLevel,
    supported_reasoning_levels: model.reasoningLevels.map((effort) => ({
      effort,
      description: REASONING_DESCRIPTIONS[effort] || effort,
    })),
    shell_type: "shell_command",
    visibility: "list",
    supported_in_api: true,
    priority,
    support_verbosity: false,
    default_verbosity: null,
    apply_patch_tool_type: "freeform",
    web_search_tool_type: "text",
    truncation_policy: { mode: "tokens", limit: 10_000 },
    supports_image_detail_original: model.inputModalities.includes("image"),
    context_window: model.contextWindow,
    max_context_window: model.contextWindow,
    effective_context_window_percent: 95,
    auto_compact_token_limit: Math.floor(model.contextWindow * 0.9),
    comp_hash: ROUTER_IDENTITY.catalogCompHash,
    default_reasoning_summary: "none",
    input_modalities: model.inputModalities,
    supports_search_tool: false,
    use_responses_lite: false,
    supports_parallel_tool_calls: model.supportsParallelToolCalls,
    multi_agent_version: "v2",
    supports_reasoning_summaries: true,
    model_messages: { instructions_template: GENERIC_INSTRUCTIONS },
    base_instructions: GENERIC_INSTRUCTIONS,
    experimental_supported_tools: [],
  };
}

function loadTemplates(sourceModelsPath) {
  try {
    const catalog = JSON.parse(fs.readFileSync(sourceModelsPath, "utf8"));
    return Array.isArray(catalog.models) ? catalog.models : [];
  } catch {
    return [];
  }
}

export function syncCodexCatalog({
  store,
  outputPath,
  sourceModelsPath,
}) {
  const templates = loadTemplates(sourceModelsPath);
  const models = store.getModels();
  const entries = models.map((model, index) => {
    const template =
      templates.find((item) => item.slug === model.routeId) ||
      templates.find((item) => item.slug === model.upstreamId) ||
      templates[0];
    const base = template
      ? structuredClone(template)
      : genericModelEntry(model, index + 1);
    const supportedTools = new Set(base.experimental_supported_tools || []);
    if (model.capabilities?.includes("responses_image_tool")) {
      supportedTools.add("image_generation");
    }

    return {
      ...base,
      slug: model.routeId,
      display_name: model.displayName,
      description:
        model.description ||
        `${model.displayName} via ${model.providerName}`,
      priority: index + 1,
      context_window: model.contextWindow,
      max_context_window: model.contextWindow,
      auto_compact_token_limit: Math.floor(model.contextWindow * 0.9),
      input_modalities: model.inputModalities,
      supports_parallel_tool_calls: model.supportsParallelToolCalls,
      experimental_supported_tools: [...supportedTools],
      default_reasoning_level: model.defaultReasoningLevel,
      supported_reasoning_levels: model.reasoningLevels.map((effort) => ({
        effort,
        description: REASONING_DESCRIPTIONS[effort] || effort,
      })),
      visibility: "list",
      supported_in_api: true,
    };
  });

  const catalog = { models: entries };
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  const temporary = `${outputPath}.${process.pid}.tmp`;
  fs.writeFileSync(
    temporary,
    `${JSON.stringify(catalog, null, 2)}\n`,
    "utf8",
  );
  fs.renameSync(temporary, outputPath);
  return catalog;
}
