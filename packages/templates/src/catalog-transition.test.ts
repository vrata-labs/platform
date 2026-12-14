import assert from "node:assert/strict";
import test from "node:test";
import { expectedReferenceCatalog, planReferenceCatalogTransition } from "./catalog-transition.js";

test("catalog transitions reject partial activation, unexpected versions and unaccounted active templates", () => {
  for (const corrupt of [
    expectedReferenceCatalog("wave2").slice(1),
    expectedReferenceCatalog("wave2").map((value, index) => index === 0 ? { ...value, currentVersion: "2.0.0" } : value),
    [...expectedReferenceCatalog("wave2"), { templateId: "custom", currentVersion: "0.1.0", status: "active" as const }]
  ]) assert.throws(() => planReferenceCatalogTransition(corrupt, "active"), /template_catalog_state_mismatch/);
  const catalog = [...expectedReferenceCatalog("wave2"), { templateId: "custom", currentVersion: "0.1.0", status: "deprecated" as const }];
  assert.equal(planReferenceCatalogTransition(catalog, "active").some(value => value.templateId === "custom"), false);
});
