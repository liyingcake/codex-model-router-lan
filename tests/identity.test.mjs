import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const rootDir = path.resolve(".");

test("keeps the Codex provider identity versionless and separate from the WebUI version", () => {
  const identity = JSON.parse(
    fs.readFileSync(path.join(rootDir, "router-identity.json"), "utf8"),
  );
  assert.equal(identity.providerId, "codex_router_console");
  assert.equal(identity.providerName, "Codex Router Console");
  assert.equal(identity.catalogCompHash, "codex-model-router");
  assert.doesNotMatch(identity.providerName, /\b\d+(?:\.\d+)*\b/);
  assert.doesNotMatch(identity.catalogCompHash, /\b\d+(?:\.\d+)*\b/);

  const packageJson = JSON.parse(
    fs.readFileSync(path.join(rootDir, "package.json"), "utf8"),
  );
  const page = fs.readFileSync(path.join(rootDir, "public", "index.html"), "utf8");
  assert.equal(packageJson.version, "1.2.1");
  assert.match(page, /Codex Router <span>1\.2\.1 LAN<\/span>/);
});

test("configuration generators use the stable identity instead of a release name", () => {
  const generator = fs.readFileSync(
    path.join(rootDir, "enable-global-router.ps1"),
    "utf8",
  );
  assert.match(generator, /router-identity\.json/);
  assert.match(generator, /\$providerName/);
  assert.doesNotMatch(generator, /Codex Router Console 1\./);

  const template = fs.readFileSync(
    path.join(rootDir, "qwen-router.config.toml"),
    "utf8",
  );
  assert.match(template, /^name = "Codex Router Console"$/m);
  assert.doesNotMatch(template, /^name = "Codex Router Console [^"]+"$/m);
  assert.match(
    template,
    /codex-model-router1\.2-lan\/models\.router\.json/,
  );

  const catalogSource = fs.readFileSync(
    path.join(rootDir, "src", "catalog.mjs"),
    "utf8",
  );
  assert.match(catalogSource, /comp_hash: ROUTER_IDENTITY\.catalogCompHash/);
  assert.doesNotMatch(catalogSource, /codex-model-router-1\.2-lan/);
});

