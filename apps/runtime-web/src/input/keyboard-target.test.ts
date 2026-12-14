import assert from "node:assert/strict";
import test from "node:test";
import { clearRuntimeKeyboardState, collectRuntimeKeyboardSample } from "./keyboard-target.js";
import { resolveDesktopTouchInputIntents } from "./input-intents.js";

const target = (ui: boolean) => ({ closest: () => ui ? {} : null }) as unknown as EventTarget;
const intent = (keys: Record<string, boolean>) => resolveDesktopTouchInputIntents({ keys, touchActive: false, touchVector: { x: 0, z: 0 } });

test("held scene keys stay released through focus handoff and auto-repeat", () => {
  const keys: Record<string, boolean> = {};
  const scene = { code: "KeyW", target: target(false) };
  assert.equal(collectRuntimeKeyboardSample(keys, scene, true), true);
  assert.notEqual(intent(keys).move.z, 0);
  assert.equal(collectRuntimeKeyboardSample(keys, { ...scene, repeat: true }, true), true);
  clearRuntimeKeyboardState(keys);
  for (const code of ["KeyW", "ShiftLeft", "ArrowUp", "Tab", "Escape"]) {
    assert.equal(collectRuntimeKeyboardSample(keys, { code, target: target(true) }, true), false);
    assert.equal(collectRuntimeKeyboardSample(keys, { code, target: target(false), repeat: true }, true), false);
  }
  assert.equal(collectRuntimeKeyboardSample(keys, scene, false), false);
  assert.deepEqual(intent(keys).move, { x: 0, z: 0 });
  assert.equal(collectRuntimeKeyboardSample(keys, scene, true), true);
  assert.notEqual(intent(keys).move.z, 0);
  assert.equal(collectRuntimeKeyboardSample(keys, { code: "Escape", target: target(false), defaultPrevented: true }, true), false);
});
