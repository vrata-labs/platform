import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve, dirname } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";

const root = fileURLToPath(new URL("../", import.meta.url));
// Execute the actual test helpers without launching browsers or importing service entry points.
function loadHelper(relative, overrides = {}, append = "", globals = {}) {
  const filename = resolve(root, relative), module = { exports: {} };
  const localRequire = name => {
    if (Object.hasOwn(overrides, name)) return overrides[name];
    if (name.startsWith("./") || name.startsWith("../")) {
      const source = resolve(dirname(filename), name.replace(/\.(?:js|ts)$/, "") + ".ts");
      // Identity and plugins each own a different ./contracts.js.
      return loadHelper(source, dirname(source) === dirname(filename) ? overrides : {}, "", globals);
    }
    return createRequire(filename)(name);
  };
  // ESM imports are hoisted even when the source places them below a constant;
  // preserve that behavior when executing a source module as CommonJS here.
  const source = ts.createSourceFile(filename, readFileSync(filename, "utf8"), ts.ScriptTarget.ES2022, true);
  const imports = source.statements.filter(ts.isImportDeclaration), body = source.statements.filter(statement => !ts.isImportDeclaration(statement));
  const text = [...imports, ...body].map(statement => statement.getFullText(source)).join("\n");
  const output = ts.transpileModule(text + append, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 }
  }).outputText;
  // Keep the real SDK's plain-object checks in the same realm, without leaking
  // a module's variables. Browser callbacks still run only in Playwright.
  const bindings = { exports: module.exports, module, require: localRequire,
    URL, Buffer, console, process, Error, AggregateError, performance, structuredClone, ...globals };
  vm.compileFunction(output, Object.keys(bindings), { filename })(...Object.values(bindings));
  return module.exports;
}
test("public-demo stale write projects the read DTO into valid PUT fields and reaches real CAS without changing state", async () => {
  const { staleBindingUpdate } = loadHelper("tests/e2e/public-demo-plugins.ts", {
    "./plugin-author-scenarios": {}, "./plugin-author-ui": {}, "./room-plugin-fixture": {},
    "./meeting-tools-acceptance": {}, "./room-state-observation": {}
  }, "\nexport { staleBindingUpdate };\n");
  const contracts = loadHelper("apps/api/src/plugins/contracts.ts");
  const policy = loadHelper("apps/api/src/plugins/policy.ts");
  const deps = { "./contracts.js": contracts, "./policy.js": policy };
  const { parseRoomPluginBindingHttpBody } = loadHelper("apps/api/src/plugins/http-dto.ts", deps);
  const { createRoomPluginStorage } = loadHelper("apps/api/src/plugins/storage.ts", deps);
  const readBinding = { bindingId: "22222222-2222-4222-8222-222222222222", pluginId: "external.demo", generation: 2, bindingRevision: 2,
    packageId: "11111111-1111-4111-8111-111111111111", version: "1.0.1", artifactSha256: "a".repeat(64), enabled: true,
    config: { greeting: "Public demo" }, approvedCapabilities: ["status.set", "seating.cancelPendingOwnClaim"] };
  const bytes = value => Buffer.from(JSON.stringify(value));
  const beforeRead = JSON.stringify(readBinding);
  assert.throws(() => parseRoomPluginBindingHttpBody(bytes({ ...readBinding, expectedRevision: 1,
    config: { greeting: "stale" }, approvedCapabilities: ["status.set"] })), error => error.code === "plugin_invalid_binding");
  const body = staleBindingUpdate(readBinding);
  const parsed = parseRoomPluginBindingHttpBody(bytes(body));
  assert.equal(parsed.expectedRevision, 1);
  assert.equal(parsed.input.packageId, readBinding.packageId);
  assert.equal(parsed.input.config.greeting, "stale");
  for (const field of ["bindingId", "pluginId", "generation", "bindingRevision"]) {
    assert.throws(() => parseRoomPluginBindingHttpBody(bytes({ ...body, [field]: readBinding[field] })),
      error => error.code === "plugin_invalid_binding", `read-only ${field} must not sneak back into the stale probe`);
  }
  let transactions = 0;
  const state = { revision: 2, deleting: false }, beforeState = JSON.stringify(state);
  const storage = createRoomPluginStorage({ async transaction(_scope, operation) {
    transactions++;
    return operation({ state, getPackage() { assert.fail("stale CAS must fail before package mutation"); } });
  } });
  await assert.rejects(storage.putBinding({ tenantId: "owned", roomId: "owned" }, readBinding.pluginId, parsed.input, parsed.expectedRevision),
    error => error.code === "plugin_revision_conflict");
  assert.equal(transactions, 1, "the corrected request really reaches CAS, not the parser's 400 path");
  assert.equal(JSON.stringify(state), beforeState);
  assert.equal(JSON.stringify(readBinding), beforeRead);
});

// The VM/network/page boundaries are controlled; cancellation and sticky failure
// come from the actual Controller/SeatAdapter, including real empty refresh.
