import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

// Boot the configured entrypoints themselves. A fixture that re-exports only
// selected handlers can hide an export the Workers runtime refuses to load.
for (const [configName, expectedStatus] of [["wrangler.jsonc", 403], ["wrangler.beta.jsonc", 404]]) {
  test(`${configName} entrypoint boots and rejects an unrelated origin`, async t => {
    const root = new URL("../", import.meta.url);
    const config = JSON.parse(await readFile(new URL(configName, root), "utf8"));
    const compiled = await build({
      absWorkingDir: fileURLToPath(root),
      entryPoints: [config.main],
      bundle: true,
      format: "esm",
      write: false,
      external: ["node:crypto"],
    });
    const runtime = new Miniflare({
      modules: [{ type: "ESModule", path: "worker.mjs", contents: compiled.outputFiles[0].text }],
      compatibilityDate: "2026-05-22", // Supported by the repository's pinned local workerd.
      compatibilityFlags: config.compatibility_flags,
      cf: false,
      port: 0,
      inspectorPort: 0,
    });
    t.after(() => runtime.dispose());
    const response = await runtime.dispatchFetch("https://unrelated.example.test/");
    assert.equal(response.status, expectedStatus);
  });
}
