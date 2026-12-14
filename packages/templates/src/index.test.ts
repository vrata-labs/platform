import test from "node:test";
import assert from "node:assert/strict";

import { getCurrentTemplateVersion, getTemplateDefinition, getTemplateVersion, listTemplateDefinitions } from "./registry.js";

test("versioned registry lookups return defensive clones isolated from legacy mutations", () => {
  const firstDefinition = getTemplateDefinition("meeting-room-basic");
  const firstList = listTemplateDefinitions();
  const firstCurrent = getCurrentTemplateVersion("meeting-room-basic");
  const firstVersion = getTemplateVersion("meeting-room-basic", "0.1.0");
  assert.ok(firstDefinition);
  assert.ok(firstCurrent);
  assert.ok(firstVersion);

  const legacySlots = [...firstDefinition.assetSlots];
  try {
    firstDefinition.assetSlots.push("legacy-mutation");
    firstList[0]?.assetSlots.push("spoofed-slot");
    firstCurrent.assetSlots.push("spoofed-slot");
    firstVersion.assetSlots.push("spoofed-slot");

    assert.deepEqual(listTemplateDefinitions()[0]?.assetSlots, ["logo", "hero-screen"]);
    assert.deepEqual(getCurrentTemplateVersion("meeting-room-basic")?.assetSlots, ["logo", "hero-screen"]);
    assert.deepEqual(getTemplateVersion("meeting-room-basic", "0.1.0")?.assetSlots, ["logo", "hero-screen"]);
    assert.equal(getTemplateVersion("meeting-room-basic", "0.2.0"), undefined);
  } finally {
    firstDefinition.assetSlots.splice(0, firstDefinition.assetSlots.length, ...legacySlots);
  }
});
