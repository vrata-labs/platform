import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { readCanvasPixels } from "./canvas-readback.js";

function harness(t: TestContext, options: { alpha?: boolean; premultiplied?: boolean; width?: number; height?: number; pixels?: number[] } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let now = 0, id = 0, lost = false, status = 0, incomplete = false, failCopy = false;
  let silentFailure: "allocation" | "read" | "copy" | "copy-loss" | undefined;
  const errors = new Set<number>();
  t.mock.method(performance, "now", () => now);
  const names = ["READ_FRAMEBUFFER_BINDING", "DRAW_FRAMEBUFFER_BINDING", "TEXTURE_BINDING_2D", "PIXEL_UNPACK_BUFFER_BINDING", "PIXEL_PACK_BUFFER_BINDING",
    "PACK_ALIGNMENT", "PACK_ROW_LENGTH", "PACK_SKIP_PIXELS", "PACK_SKIP_ROWS", "SCISSOR_TEST", "TEXTURE_2D", "TEXTURE_MIN_FILTER", "TEXTURE_MAG_FILTER",
    "LINEAR", "NEAREST", "RGB8", "RGBA8", "RGB", "RGBA", "UNSIGNED_BYTE", "FRAMEBUFFER", "COLOR_ATTACHMENT0", "FRAMEBUFFER_COMPLETE",
    "PIXEL_PACK_BUFFER", "PIXEL_UNPACK_BUFFER", "STREAM_READ", "READ_FRAMEBUFFER", "DRAW_FRAMEBUFFER", "READ_BUFFER", "BACK", "COLOR_BUFFER_BIT",
    "SYNC_GPU_COMMANDS_COMPLETE", "ALREADY_SIGNALED", "CONDITION_SATISFIED", "TIMEOUT_EXPIRED", "WAIT_FAILED", "OUT_OF_MEMORY", "INVALID_OPERATION"] as const;
  const constants = Object.fromEntries(names.map((name, index) => [name, index + 1])) as Record<(typeof names)[number], number>;
  const states = new Map<number, unknown>();
  const calls: Array<{ type: string; args: unknown[] }> = [], allocated = new Set<object>();
  const record = (type: string, ...args: unknown[]) => { calls.push({ type, args }); };
  const create = (type: string) => { const resource = { type, id: ++id }; allocated.add(resource); record("create", resource); return resource; };
  const remove = (resource: object) => { assert.ok(allocated.delete(resource)); record("delete", resource); };
  const gl = {
    ...constants, NO_ERROR: 0, drawingBufferWidth: options.width ?? 2, drawingBufferHeight: options.height ?? 2,
    isContextLost: () => lost,
    getError: () => { record("get-error"); const error = errors.values().next().value ?? 0; errors.delete(error); return error; },
    getContextAttributes: () => ({ alpha: options.alpha ?? false, premultipliedAlpha: options.premultiplied ?? true }),
    getParameter: (key: number) => states.get(key),
    isEnabled: (key: number) => Boolean(states.get(key)),
    enable: (key: number) => states.set(key, true), disable: (key: number) => states.set(key, false),
    createTexture: () => create("texture"), createFramebuffer: () => create("framebuffer"), createBuffer: () => create("buffer"),
    deleteTexture: remove, deleteFramebuffer: remove, deleteBuffer: remove, deleteSync: remove,
    bindTexture: (_target: number, value: unknown) => states.set(constants.TEXTURE_BINDING_2D, value),
    bindBuffer: (target: number, value: unknown) => states.set(target === constants.PIXEL_PACK_BUFFER ? constants.PIXEL_PACK_BUFFER_BINDING : constants.PIXEL_UNPACK_BUFFER_BINDING, value),
    bindFramebuffer: (target: number, value: unknown) => {
      if (target !== constants.DRAW_FRAMEBUFFER) states.set(constants.READ_FRAMEBUFFER_BINDING, value);
      if (target !== constants.READ_FRAMEBUFFER) states.set(constants.DRAW_FRAMEBUFFER_BINDING, value);
    },
    texParameteri: () => {}, texImage2D: (...args: unknown[]) => record("texture-image", ...args), framebufferTexture2D: () => {},
    checkFramebufferStatus: () => incomplete ? -1 : constants.FRAMEBUFFER_COMPLETE,
    bufferData: (...args: unknown[]) => { record("buffer-data", ...args); if (silentFailure === "allocation") errors.add(constants.OUT_OF_MEMORY); },
    pixelStorei: (key: number, value: number) => states.set(key, value),
    readBuffer: (value: number) => states.set(constants.READ_BUFFER, value),
    blitFramebuffer: (...args: unknown[]) => record("blit", ...args),
    readPixels: (...args: unknown[]) => {
      record("read-pixels", ...args);
      if (silentFailure === "allocation" || silentFailure === "read") errors.add(constants.INVALID_OPERATION);
    },
    fenceSync: () => create("sync"), flush: () => record("flush"),
    clientWaitSync: (_sync: unknown, flags: number, timeout: number) => {
      assert.equal(flags, 0); assert.equal(timeout, 0); record("wait"); return status;
    },
    getBufferSubData: (_target: number, _offset: number, data: Uint8Array) => {
      assert.ok(status === constants.ALREADY_SIGNALED || status === constants.CONDITION_SATISFIED);
      record("copy"); if (failCopy) throw new Error("copy-failed");
      if (silentFailure === "copy-loss") { lost = true; return; }
      if (silentFailure) { if (silentFailure !== "read") errors.add(constants.INVALID_OPERATION); return; }
      data.set((options.pixels ?? [0, 0, 0, 255, 192, 64, 32, 255, 0, 0, 0, 255, 64, 128, 192, 255]).slice(0, data.length));
    }
  };
  for (const key of [constants.READ_FRAMEBUFFER_BINDING, constants.DRAW_FRAMEBUFFER_BINDING, constants.TEXTURE_BINDING_2D,
    constants.PIXEL_UNPACK_BUFFER_BINDING, constants.PIXEL_PACK_BUFFER_BINDING]) states.set(key, { foreign: key });
  for (const key of [constants.PACK_ALIGNMENT, constants.PACK_ROW_LENGTH, constants.PACK_SKIP_PIXELS, constants.PACK_SKIP_ROWS]) states.set(key, 4);
  states.set(constants.SCISSOR_TEST, true); states.set(constants.READ_BUFFER, constants.BACK);
  status = constants.TIMEOUT_EXPIRED;
  const canvas = { getContext(kind: string) { assert.equal(kind, "webgl2"); return gl; } } as unknown as HTMLCanvasElement;
  return { gl, canvas, states, calls, allocated,
    setLost() { lost = true; }, signal() { status = constants.CONDITION_SATISFIED; }, failWait() { status = constants.WAIT_FAILED; },
    incomplete() { incomplete = true; }, failCopy() { failCopy = true; },
    silentFailure(value: typeof silentFailure) { silentFailure = value; }, errors,
    async tick(ms = 16) { now += ms; t.mock.timers.tick(ms); for (let i = 0; i < 8; i++) await Promise.resolve(); }
  };
}

test("an unavailable or already lost WebGL context never starts a synchronous fallback", async t => {
  assert.equal(await readCanvasPixels({ getContext: () => null } as unknown as HTMLCanvasElement), null);
  const h = harness(t); h.setLost();
  assert.equal(await readCanvasPixels(h.canvas), null); assert.equal(h.allocated.size, 0); assert.deepEqual(h.calls, []);
});
