import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { syncCodexCatalog } from "./src/catalog.mjs";
import {
  ConfigStore,
  createDefaultConfig,
} from "./src/config-store.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));
const configPath = path.join(root, "data", "config.json");
const catalogPath = path.join(root, "models.router.json");
const sourceModelsPath = path.join(
  process.env.USERPROFILE || os.homedir(),
  ".codex",
  "models.json",
);

const store = new ConfigStore({
  configPath,
  initialConfig: createDefaultConfig(),
});
const catalog = syncCodexCatalog({
  store,
  outputPath: catalogPath,
  sourceModelsPath,
});

process.stdout.write(
  `Wrote ${catalog.models.length} models to ${catalogPath}\n${catalog.models
    .map((model) => `- ${model.slug}`)
    .join("\n")}\n`,
);
