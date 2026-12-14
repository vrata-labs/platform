import assert from "node:assert/strict";
import { test } from "node:test";
import { Ray } from "three";
import type { SceneEffects } from "../scene-effects.js";
import { createSceneSwitchRuntime } from "./scene-switch-runtime.js";

test("guest targeting requires current permission for the exact published scene and switch", () => {
  const sent: unknown[] = [];
  const picked: unknown[] = [];
  const effects = {
    applySwitchState() {},
    pickSwitch(_ray: Ray, _max: number, effectId?: string) { picked.push(effectId); }
  } as unknown as SceneEffects;
  const runtime = createSceneSwitchRuntime({ canActivate: () => true, role: () => "guest", send: command => sent.push(command) });
  runtime.bind(effects, "v1");
  runtime.update({ versionId: "v1", switches: [{ id: "hearth", enabled: false }, { id: "other", enabled: true }] });
  runtime.pick(new Ray(), 3);
  runtime.updateGuestAccess({ versionId: "v2", effectId: "hearth" });
  runtime.pick(new Ray(), 3);
  runtime.activate("hearth", 100);
  runtime.updateGuestAccess({ versionId: "v1", effectId: "hearth" });
  runtime.pick(new Ray(), 3);
  runtime.activate("other", 101);
  runtime.activate("hearth", 102);
  runtime.updateGuestAccess();
  runtime.pick(new Ray(), 3);
  runtime.activate("hearth", 500);
  assert.deepEqual(picked, ["hearth"]);
  assert.deepEqual(sent, [{ versionId: "v1", effectId: "hearth", enabled: true }]);
});
