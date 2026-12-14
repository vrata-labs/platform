import test from "node:test";
import assert from "node:assert/strict";

import {
  createRemoteBrowserObjectRuntime} from "./remote-browser-object.js";

function installFakeCanvasDocument(): () => void {
  const previousDocument = globalThis.document;
  const context = {
    createLinearGradient: () => ({ addColorStop: () => undefined }),
    drawImage: () => undefined,
    fillRect: () => undefined,
    fillText: () => undefined,
    getImageData: () => ({ data: new Uint8ClampedArray(16 * 16 * 4) })
  } as unknown as CanvasRenderingContext2D;
  const fakeDocument = {
    createElement: (tagName: string) => {
      if (tagName === "canvas") {
        return {
          width: 0,
          height: 0,
          getContext: () => context
        };
      }
      return {};
    },
    body: { appendChild: () => undefined }
  } as unknown as Document;
  Object.defineProperty(globalThis, "document", { configurable: true, value: fakeDocument });
  return () => {
    if (previousDocument) {
      Object.defineProperty(globalThis, "document", { configurable: true, value: previousDocument });
    } else {
      Reflect.deleteProperty(globalThis, "document");
    }
  };
}

function installDelayedImage(): { images: Array<HTMLImageElement>; restore: () => void } {
  const previousImage = globalThis.Image;
  const images: Array<HTMLImageElement> = [];
  class DelayedImage {
    onload: (() => void) | null = null;
    width = 1280;
    height = 720;
    set src(_value: string) {
      images.push(this as unknown as HTMLImageElement);
    }
  }
  Object.defineProperty(globalThis, "Image", { configurable: true, value: DelayedImage });
  return {
    images,
    restore: () => {
      if (previousImage) {
        Object.defineProperty(globalThis, "Image", { configurable: true, value: previousImage });
      } else {
        Reflect.deleteProperty(globalThis, "Image");
      }
    }
  };
}

function deliverFrame(runtime: ReturnType<typeof createRemoteBrowserObjectRuntime>, capturedAtMs: number): void {
  (runtime as unknown as {
    handleFrameMessage(payload: { type: string; dataUrl: string; width: number; height: number; capturedAtMs: number }): void;
  }).handleFrameMessage({
    type: "frame",
    dataUrl: `data:image/png;base64,frame-${capturedAtMs}`,
    width: 1280,
    height: 720,
    capturedAtMs
  });
}

function createTestRuntime(appliedTextures: unknown[]) {
  return createRemoteBrowserObjectRuntime({
    apiBaseUrl: "http://localhost:4000",
    roomId: "room-1",
    participantId: "host-1",
    surfaceId: "debug-main",
    widthPx: 1920,
    heightPx: 1080,
    getPermissions: () => [],
    getLatestObject: () => null,
    patchObject: async () => ({ accepted: true, permission: "remote-browser.input", role: "host" }),
    applyTexture: (texture) => { appliedTextures.push(texture); },
    onBlocked: () => undefined
  });
}

test("remote browser runtime ignores delayed frame decode after dispose", () => {
  const restoreDocument = installFakeCanvasDocument();
  const delayedImage = installDelayedImage();
  try {
    const appliedTextures: unknown[] = [];
    const runtime = createTestRuntime(appliedTextures);
    deliverFrame(runtime, 1000);
    assert.equal(delayedImage.images.length, 1);

    runtime.dispose();
    const appliedAfterDispose = appliedTextures.length;
    delayedImage.images[0]!.onload?.call(delayedImage.images[0]!, new Event("load"));

    assert.equal(appliedTextures.length, appliedAfterDispose);
    assert.equal(appliedTextures.includes(runtime.texture), false);
  } finally {
    delayedImage.restore();
    restoreDocument();
  }
});
