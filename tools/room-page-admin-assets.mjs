import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";

if (!process.argv.includes("--verify")) throw new Error("usage: node tools/room-page-admin-assets.mjs --verify");

const root = resolve(import.meta.dirname, "..");
const dist = resolve(root, "apps/runtime-web/dist");
const jsPath = resolve(dist, "room-page-admin-v1.js");
const cssPath = resolve(dist, "room-page-admin-v1.css");
const [js, css, dockerfile] = await Promise.all([
  readFile(jsPath, "utf8"),
  readFile(cssPath, "utf8"),
  readFile(resolve(root, "apps/api/Dockerfile"), "utf8")
]);

assert(js.includes("mount"), "The embeddable module must export mount");
assert(!/url\(\s*["']?\//.test(css), "Embedded CSS must not assume the site root");
const imports = [...js.matchAll(/(?:\bfrom\s*|\bimport\s*\()\s*["']([^"']+)["']/g)].map(match => match[1]);
for (const specifier of imports) {
  assert(specifier.startsWith("./") || specifier.startsWith("../"), `External embed import is not pinned: ${specifier}`);
  assert(existsSync(resolve(dirname(jsPath), specifier)), `Embed import is missing from the artifact: ${specifier}`);
}
assert(dockerfile.includes("COPY --from=build /app/apps/runtime-web/dist ./apps/runtime-web/dist"),
  "The API image must contain the complete versioned room-page artifact");
assert(dockerfile.includes("RUN node tools/room-page-admin-assets.mjs --verify"),
  "The API image build must verify the room-page artifact");
console.log("room-page-admin-v1.js and room-page-admin-v1.css are self-contained and included in the API image");
