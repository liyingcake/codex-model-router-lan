import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function parseTomlProviderToken(configText, providerId) {
  const marker = `[model_providers.${providerId}]`;
  const markerIndex = configText.indexOf(marker);
  if (markerIndex < 0) return undefined;

  const contentStart = configText.indexOf("\n", markerIndex);
  if (contentStart < 0) return undefined;

  const remaining = configText.slice(contentStart + 1);
  const nextTable = remaining.search(/^\s*\[/m);
  const section =
    nextTable >= 0 ? remaining.slice(0, nextTable) : remaining;
  return section.match(
    /^\s*experimental_bearer_token\s*=\s*["']([^"']+)["']\s*$/m,
  )?.[1];
}

export function resolveProviderApiKey(
  provider,
  {
    env = process.env,
    codexConfigPath = path.join(
      env.USERPROFILE || os.homedir(),
      ".codex",
      "config.toml",
    ),
  } = {},
) {
  if (provider?.apiKey) return provider.apiKey;

  const source = provider?.apiKeySource;
  if (!source) return undefined;

  if (source.type === "env" && source.env && env[source.env]) {
    return env[source.env].trim();
  }

  if (source.type === "codex-config" && source.providerId) {
    try {
      return parseTomlProviderToken(
        fs.readFileSync(codexConfigPath, "utf8"),
        source.providerId,
      );
    } catch {
      return undefined;
    }
  }

  return undefined;
}

export function buildAuthHeaders(provider, apiKey) {
  if (provider.authType === "none" || !apiKey) return {};
  if (provider.authType === "raw") {
    return { authorization: apiKey };
  }
  if (provider.authType === "x-api-key") {
    return { "x-api-key": apiKey };
  }
  return { authorization: `Bearer ${apiKey}` };
}
